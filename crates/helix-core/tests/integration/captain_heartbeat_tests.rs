use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{json, Value};

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::validate_tool_params;
use helix_core::captain::WakeupGateDecision;
use helix_core::captain_wakeups::{
    claim_due_captain_wakeups_with_acp, format_claimed_wakeup_summary, get_captain_wakeup,
    process_due_captain_wakeups_tick, schedule_captain_wakeup_at_with_check,
    ConditionalWakeupOptions, DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::models::{
    Session, CAPTAIN_WAKEUP_STATUS_PENDING, CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED,
    CAPTAIN_WAKEUP_WAKE_ON_EXIT_0, SESSION_KIND_CAPTAIN, SESSION_KIND_STANDARD,
};
use helix_core::service::{
    self, AcpSessionManager, ActiveTurnEntry, CachedAcpSession, PendingPermission,
};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};
use tokio::sync::oneshot;

fn active_turn_entry(started_at_ms: i64) -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 1,
        started_at_ms,
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    }
}

fn make_cached_session(transport: Arc<dyn Transport>, agent_id: &str) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-heartbeat".to_string(),
        agent_id: agent_id.to_string(),
        working_dir: "/tmp".to_string(),
        config_options: Vec::new(),
        context_sent: false,
        needs_context_reinjection: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: false,
        supports_session_resume: false,
        supports_session_fork: false,
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    }
}

struct MockTransport {
    prompts_received: StdMutex<Vec<String>>,
    closed: AtomicBool,
}

impl MockTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
        })
    }

    fn prompt_count(&self) -> usize {
        self.prompts_received.lock().unwrap().len()
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }

    fn extract_method(request: &str) -> String {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| {
                v.get("method")
                    .and_then(|m| m.as_str())
                    .map(ToString::to_string)
            })
            .unwrap_or_default()
    }

    fn extract_prompt_text(request: &str) -> String {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| {
                v.get("params")
                    .and_then(|p| p.get("prompt"))
                    .and_then(|arr| arr.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|block| block.get("text"))
                    .and_then(|t| t.as_str())
                    .map(ToString::to_string)
            })
            .unwrap_or_default()
    }
}

#[async_trait]
impl Transport for MockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        let method = Self::extract_method(&request);
        if method == "session/prompt" {
            self.prompts_received
                .lock()
                .unwrap()
                .push(Self::extract_prompt_text(&request));
        }
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } })
            .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

async fn setup_captain_and_child(
    db: &Db,
    name: &str,
) -> (Session, Session, String) {
    let agent = service::create_agent_connection(
        db,
        format!("{name} Agent"),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");
    let captain = service::create_session_with_worker_and_kind(
        db,
        None,
        format!("{name} Captain"),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let child = service::create_session_with_worker_kind_and_parent(
        db,
        None,
        format!("{name} Child"),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create child");
    (captain, child, agent.id)
}

#[allow(clippy::too_many_arguments)]
async fn schedule_heartbeat(
    db: &Db,
    captain_id: &str,
    now: DateTime<Utc>,
    interval_seconds: Option<i64>,
    stale_after_seconds: i64,
    cooldown_seconds: i64,
) -> helix_core::models::CaptainWakeup {
    schedule_captain_wakeup_at_with_check(
        db,
        captain_id,
        now,
        now,
        "Watch child liveness".to_string(),
        Some("heartbeat".to_string()),
        interval_seconds,
        None,
        ConditionalWakeupOptions {
            check_command: None,
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED.to_string()),
            max_checks: None,
            check_timeout_seconds: None,
            stale_after_seconds: Some(stale_after_seconds),
            cooldown_seconds: Some(cooldown_seconds),
        },
    )
    .await
    .expect("schedule heartbeat")
}

async fn wait_for_loop_guard_pause(acp: &AcpSessionManager, captain_id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if acp
            .captain_manager
            .get_live_state(captain_id, 0)
            .loop_guard_paused
        {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for loop guard to pause");
}

async fn wait_for_prompts(transport: &MockTransport, expected: usize) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if transport.prompt_count() >= expected {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        transport.prompt_count(),
        expected,
        "timed out waiting for {expected} wakeup prompt(s)"
    );
}

#[tokio::test]
async fn heartbeat_baseline_and_unchanged_checks_are_silent() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Silent").await;
    let t0 = Utc::now();

    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;
    assert_eq!(
        scheduled.interval_seconds,
        Some(5),
        "heartbeat keeps the configured interval"
    );
    assert_eq!(scheduled.fire_count, 0);
    assert!(scheduled.heartbeat_snapshot.is_none());

    // First check establishes the baseline snapshot without waking.
    let first = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("first heartbeat tick");
    assert!(
        first.is_empty(),
        "baseline heartbeat check must be silent, got {first:?}"
    );
    let after_first = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_first.fire_count, 0);
    assert_eq!(after_first.check_count, 1);
    assert!(after_first.heartbeat_snapshot.is_some());
    assert!(after_first.heartbeat_notified_key.is_none());
    assert_eq!(after_first.status, CAPTAIN_WAKEUP_STATUS_PENDING);

    // Unchanged child state on the next interval is silent and never increments
    // the wake counter or the autonomous-wakeup loop guard.
    let second = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0 + ChronoDuration::seconds(5))
        .await
        .expect("second heartbeat tick");
    assert!(
        second.is_empty(),
        "unchanged child fingerprint must not wake Captain, got {second:?}"
    );
    let after_second = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_second.fire_count, 0);
    assert_eq!(after_second.check_count, 2);
    assert_eq!(
        after_second.heartbeat_notified_key, None,
        "silent checks must not record a notified condition"
    );
    assert_eq!(
        acp.captain_manager
            .get_live_state(&captain.id, 0)
            .consecutive_wakeups,
        0,
        "unchanged heartbeat checks must not increment the loop guard counter"
    );
    assert!(
        after_second
            .heartbeat_snapshot
            .as_deref()
            .unwrap()
            .contains("pendingPermissionCount"),
        "sanity: snapshot is serialized fingerprint JSON"
    );
    let _ = child;
}

#[tokio::test]
async fn heartbeat_delta_triggers_wake_and_tracks_completion() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Delta").await;
    let t0 = Utc::now();

    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;
    let baseline = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // Child transitions idle -> running: fingerprint delta wakes Captain.
    acp.active_turns.lock().unwrap().insert(
        child.id.clone(),
        active_turn_entry(t0.timestamp_millis()),
    );
    let delta = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("delta tick");
    assert_eq!(delta.len(), 1, "child state delta must wake Captain");
    let claimed = &delta[0];
    let heartbeat = claimed
        .heartbeat
        .as_ref()
        .expect("heartbeat details present");
    assert!(
        heartbeat.conditions.contains(&"delta".to_string()),
        "conditions: {:?}",
        heartbeat.conditions
    );
    assert!(
        heartbeat
            .changed_children
            .iter()
            .any(|c| c.session_id == child.id
                && c.changes.iter().any(|change| change.contains("isRunning"))),
        "expected isRunning change for child, got {:?}",
        heartbeat.changed_children
    );
    assert_eq!(claimed.wakeup.fire_count, 1);
    assert!(claimed.wakeup.heartbeat_notified_at.is_some());

    // The loop guard treats active child work as work-active: allowed and reset.
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(1);
    let decision = acp
        .captain_manager
        .try_begin_autonomous_wakeup(&captain.id, true);
    assert!(
        matches!(decision, WakeupGateDecision::Allowed { consecutive_wakeups: 0 }),
        "active child heartbeat wake must not trip the guard, got {decision:?}"
    );

    // Child completes idle -> delta + completion condition wake once.
    acp.active_turns.lock().unwrap().remove(&child.id);
    service::record_session_completion(&acp, &db, &child.id, "completed", None, None).await;
    let completed = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("completion tick");
    assert_eq!(completed.len(), 1);
    let completed_hb = completed[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        completed_hb.conditions.contains(&"delta".to_string())
            && completed_hb.conditions.contains(&"completion".to_string()),
        "conditions: {:?}",
        completed_hb.conditions
    );
    assert_eq!(completed[0].wakeup.fire_count, 2);

    // Same state again: silent and no wake counter increment.
    let unchanged = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(15),
    )
    .await
    .expect("unchanged tick");
    assert!(unchanged.is_empty());
    let after = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after.fire_count, 2);
}

#[tokio::test]
async fn heartbeat_stale_running_child_wakes_and_cooldown_suppresses_repeats() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Stale").await;
    let t0 = Utc::now();

    // Child is running with its last progress 30s before t0.
    let started = t0 - ChronoDuration::seconds(30);
    sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(started)
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("set child updated_at");
    acp.active_turns.lock().unwrap().insert(
        child.id.clone(),
        active_turn_entry(started.timestamp_millis()),
    );

    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 60, 180).await;

    // Baseline: 30s idle is below the 60s stale threshold -> silent.
    let baseline = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // 91s of no progress > 60s threshold -> stale wake (no fingerprint delta).
    let stale = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(61),
    )
    .await
    .expect("stale tick");
    assert_eq!(stale.len(), 1, "stale running child must wake Captain");
    let hb = stale[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        hb.conditions.contains(&"stale_running".to_string()),
        "conditions: {:?}",
        hb.conditions
    );
    assert_eq!(hb.stale_children.len(), 1);
    assert_eq!(hb.stale_children[0].session_id, child.id);
    assert_eq!(stale[0].wakeup.fire_count, 1);
    let wake_summary = format_claimed_wakeup_summary(&stale[0]);
    assert!(
        wake_summary.contains(&child.id) && wake_summary.contains("stale"),
        "wake summary should name the stale child: {wake_summary}"
    );

    // Next tick: same unchanged stale condition is suppressed within cooldown.
    let suppressed = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(66),
    )
    .await
    .expect("suppressed tick");
    assert!(
        suppressed.is_empty(),
        "unchanged stale condition must be suppressed within cooldown"
    );
    let mid = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(mid.fire_count, 1);
    assert_eq!(mid.check_count, 3);

    // After the cooldown expires the still-stale child re-wakes once.
    let re_wake = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(242),
    )
    .await
    .expect("cooldown expiry tick");
    assert_eq!(
        re_wake.len(),
        1,
        "cooldown expiry should allow re-waking a still-stale child"
    );
    assert_eq!(re_wake[0].wakeup.fire_count, 2);
}

#[tokio::test]
async fn heartbeat_error_completion_wakes_and_suppresses_same_state() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Error").await;
    let t0 = Utc::now();

    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;
    let baseline = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    service::record_session_completion(
        &acp,
        &db,
        &child.id,
        "credits_exceeded",
        Some("AI credits balance is too low to continue"),
        Some("credits"),
    )
    .await;

    let error_tick = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("error tick");
    assert_eq!(error_tick.len(), 1, "error completion must wake Captain");
    let hb = error_tick[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        hb.conditions.contains(&"error".to_string())
            && hb.conditions.contains(&"completion".to_string()),
        "conditions: {:?}",
        hb.conditions
    );
    assert_eq!(hb.error_children.len(), 1);
    assert_eq!(hb.error_children[0].session_id, child.id);
    assert_eq!(hb.error_children[0].completion_state, "credits_exceeded");
    assert_eq!(hb.error_children[0].failure_category.as_deref(), Some("credits"));
    assert!(
        hb.summary.contains("credits_exceeded"),
        "summary: {}",
        hb.summary
    );
    assert_eq!(error_tick[0].wakeup.fire_count, 1);

    // Same error state again within cooldown: no repeat wake / no counter bump.
    let repeat = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("repeat tick");
    assert!(
        repeat.is_empty(),
        "unchanged error state must be suppressed within cooldown"
    );
    let after_repeat = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_repeat.fire_count, 1);

    // A distinct error state (new fingerprint) wakes immediately despite cooldown.
    service::record_session_completion(
        &acp,
        &db,
        &child.id,
        "quota_exceeded",
        Some("Quota exceeded for this plan"),
        Some("quota"),
    )
    .await;
    let distinct = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(15),
    )
    .await
    .expect("distinct error tick");
    assert_eq!(distinct.len(), 1, "distinct error state must wake");
    let hb2 = distinct[0].heartbeat.as_ref().expect("heartbeat details");
    assert_eq!(hb2.error_children[0].completion_state, "quota_exceeded");
    assert_eq!(distinct[0].wakeup.fire_count, 2);
}

#[tokio::test]
async fn heartbeat_loop_guard_interaction_with_active_children_and_idle_errors() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(1);
    let (captain, child, agent_id) = setup_captain_and_child(&db, "HB Guard").await;

    let transport = MockTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent_id),
    );

    let t0 = Utc::now();
    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;

    // Baseline: silent, no prompts, loop counter untouched.
    let baseline = process_due_captain_wakeups_tick(&db, &acp, None, t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(transport.prompt_count(), 0);
    assert_eq!(
        acp.captain_manager
            .get_live_state(&captain.id, 0)
            .consecutive_wakeups,
        0
    );

    // Active child delta triggers a heartbeat wake; active work resets/allows the guard.
    acp.active_turns.lock().unwrap().insert(
        child.id.clone(),
        active_turn_entry(t0.timestamp_millis()),
    );
    let delta_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("delta tick");
    assert_eq!(delta_tick.len(), 1);
    wait_for_prompts(&transport, 1).await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    let live_active = acp.captain_manager.get_live_state(&captain.id, 1);
    assert!(!live_active.loop_guard_paused);
    assert_eq!(live_active.consecutive_wakeups, 0);
    let after_delta = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_delta.fire_count, 1);

    // Unchanged heartbeat check: no prompt, no fire_count increment, no guard increment.
    let unchanged = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("unchanged tick");
    assert!(unchanged.is_empty());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(transport.prompt_count(), 1);
    let live_unchanged = acp.captain_manager.get_live_state(&captain.id, 1);
    assert_eq!(live_unchanged.consecutive_wakeups, 0);
    let after_unchanged = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_unchanged.fire_count, 1);

    // Now finish the child with an idle error. No active children remain, so
    // heartbeat wakes count against the loop guard cap (1) and pause after the cap.
    acp.active_turns.lock().unwrap().remove(&child.id);
    service::record_session_completion(
        &acp,
        &db,
        &child.id,
        "failed",
        Some("tool error"),
        Some("tool_error"),
    )
    .await;
    let err_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(15),
    )
    .await
    .expect("error tick");
    assert_eq!(err_tick.len(), 1);
    wait_for_prompts(&transport, 2).await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    let live_after_error = acp.captain_manager.get_live_state(&captain.id, 0);
    assert_eq!(live_after_error.consecutive_wakeups, 1);
    assert!(!live_after_error.loop_guard_paused);

    // A new distinct error state attempts a second idle autonomous wake, which the
    // loop guard caps at 1 even though the state changed.
    service::record_session_completion(
        &acp,
        &db,
        &child.id,
        "quota_exceeded",
        Some("Quota exceeded"),
        Some("quota"),
    )
    .await;
    let second_err_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(20),
    )
    .await
    .expect("second error tick");
    assert_eq!(second_err_tick.len(), 1);
    wait_for_prompts(&transport, 2).await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        transport.prompt_count(),
        2,
        "loop guard cap must stop the second idle heartbeat wake"
    );
    let live_paused = acp.captain_manager.get_live_state(&captain.id, 0);
    assert!(live_paused.loop_guard_paused);
}

#[tokio::test]
async fn heartbeat_permission_and_question_deltas_wake_captain() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Permissions").await;
    let t0 = Utc::now();

    // Create the question message before the baseline so only the
    // pending_session_questions row changes in the second delta.
    let question_msg = service::create_message(
        &db,
        child.id.clone(),
        "assistant".to_string(),
        "Should we deploy?".to_string(),
        None,
    )
    .await
    .expect("create question message");

    let _ = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;
    let baseline = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // Pending permission request appears on the child -> delta wake.
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "perm-1".to_string(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: json!({ "sessionId": child.id }),
            created_at: t0,
            tx,
        },
    );
    let perm_tick = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("permission tick");
    assert_eq!(perm_tick.len(), 1, "pending permission must wake Captain");
    let hb = perm_tick[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        hb.conditions.contains(&"delta".to_string()),
        "conditions: {:?}",
        hb.conditions
    );
    let perm_change = hb
        .changed_children
        .iter()
        .find(|c| c.session_id == child.id)
        .expect("child change present");
    assert!(
        perm_change
            .changes
            .iter()
            .any(|change| change == "pendingPermissionCount: 0 -> 1"),
        "changes: {:?}",
        perm_change.changes
    );
    assert!(
        perm_change
            .changes
            .iter()
            .all(|change| !change.contains("pendingQuestion")),
        "only pendingPermissionCount should change: {:?}",
        perm_change.changes
    );

    // Permission resolves and a pending question appears -> another delta wake.
    acp.pending_permissions.lock().await.remove("perm-1");
    sqlx::query(
        "INSERT OR IGNORE INTO pending_session_questions
         (message_id, session_id, content, created_at, message_rowid)
         VALUES (?, ?, ?, ?, 1)",
    )
    .bind(&question_msg.id)
    .bind(&child.id)
    .bind("Should we deploy?")
    .bind(t0 + ChronoDuration::seconds(6))
    .execute(&db)
    .await
    .expect("insert pending question");

    let question_tick = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("question tick");
    assert_eq!(question_tick.len(), 1, "pending question must wake Captain");
    let hb2 = question_tick[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        hb2.conditions.contains(&"delta".to_string()),
        "conditions: {:?}",
        hb2.conditions
    );
    let question_change = hb2
        .changed_children
        .iter()
        .find(|c| c.session_id == child.id)
        .expect("child change present");
    assert!(
        question_change
            .changes
            .iter()
            .any(|change| change == "pendingPermissionCount: 1 -> 0"),
        "changes: {:?}",
        question_change.changes
    );
    assert!(
        question_change
            .changes
            .iter()
            .any(|change| change == "pendingQuestion: false -> true"),
        "changes: {:?}",
        question_change.changes
    );
    assert_eq!(question_tick[0].wakeup.fire_count, 2);
}

#[tokio::test]
async fn heartbeat_default_stale_and_cooldown_thresholds_apply_at_execution() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (captain, child, _) = setup_captain_and_child(&db, "HB Defaults").await;
    let t0 = Utc::now();

    // Running child whose last activity is 10 minutes before t0.
    let started = t0 - ChronoDuration::seconds(600);
    sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(started)
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("set child updated_at");
    acp.active_turns.lock().unwrap().insert(
        child.id.clone(),
        active_turn_entry(started.timestamp_millis()),
    );

    // Omit staleAfterSeconds/cooldownSeconds so execution must apply defaults.
    let scheduled = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0,
        "Watch child liveness".to_string(),
        Some("heartbeat-defaults".to_string()),
        Some(5),
        None,
        ConditionalWakeupOptions {
            check_command: None,
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED.to_string()),
            max_checks: None,
            check_timeout_seconds: None,
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .expect("schedule heartbeat with defaults");
    assert_eq!(scheduled.stale_after_seconds, Some(1800));
    assert_eq!(scheduled.cooldown_seconds, Some(1800));

    // Also exercise the execution-time fallback used when the persisted
    // columns are NULL (e.g. rows predating explicit normalization).
    sqlx::query(
        "UPDATE captain_wakeups
         SET stale_after_seconds = NULL, cooldown_seconds = NULL
         WHERE id = ?",
    )
    .bind(&scheduled.id)
    .execute(&db)
    .await
    .expect("null heartbeat thresholds");

    // 10 minutes idle is below the default 30-minute stale threshold.
    let baseline = claim_due_captain_wakeups_with_acp(&db, Some(&acp), t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // 10m + 1201s = 1801s of no progress exceeds the default 1800s threshold.
    let stale_time = t0 + ChronoDuration::seconds(1201);
    let stale = claim_due_captain_wakeups_with_acp(&db, Some(&acp), stale_time)
        .await
        .expect("default stale tick");
    assert_eq!(stale.len(), 1, "default stale threshold must trigger");
    let hb = stale[0].heartbeat.as_ref().expect("heartbeat details");
    assert!(
        hb.conditions.contains(&"stale_running".to_string()),
        "conditions: {:?}",
        hb.conditions
    );
    assert_eq!(hb.stale_children[0].threshold_seconds, 1800);
    assert_eq!(hb.stale_children[0].idle_seconds, 1801);

    // 1799s after notification is still inside the default 1800s cooldown.
    let suppressed = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        stale_time + ChronoDuration::seconds(1799),
    )
    .await
    .expect("default cooldown tick");
    assert!(
        suppressed.is_empty(),
        "default cooldown must suppress unchanged stale state"
    );

    // 1810s later: cooldown elapsed and next interval due -> re-wake.
    let re_wake = claim_due_captain_wakeups_with_acp(
        &db,
        Some(&acp),
        stale_time + ChronoDuration::seconds(1810),
    )
    .await
    .expect("cooldown expiry tick");
    assert_eq!(re_wake.len(), 1);
    assert_eq!(re_wake[0].wakeup.fire_count, 2);
}

#[tokio::test]
async fn heartbeat_paused_guard_defers_claim_until_resume() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(1);
    let (captain, child, agent_id) = setup_captain_and_child(&db, "HB Paused").await;

    let transport = MockTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent_id),
    );

    let t0 = Utc::now();
    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;

    let baseline = process_due_captain_wakeups_tick(&db, &acp, None, t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // Trip the idle loop guard before the child state changes.
    assert!(matches!(
        acp.captain_manager
            .try_begin_autonomous_wakeup(&captain.id, false),
        WakeupGateDecision::Allowed {
            consecutive_wakeups: 1
        }
    ));
    assert!(matches!(
        acp.captain_manager
            .try_begin_autonomous_wakeup(&captain.id, false),
        WakeupGateDecision::LoopGuardTripped { cap: 1 }
    ));
    assert!(acp.captain_manager.is_loop_guard_paused(&captain.id));

    // Child starts running while the guard is paused.
    acp.active_turns.lock().unwrap().insert(
        child.id.clone(),
        active_turn_entry(t0.timestamp_millis()),
    );
    let paused_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("paused heartbeat tick");
    assert!(
        paused_tick.is_empty(),
        "paused guard must not claim heartbeat wakeups"
    );
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(transport.prompt_count(), 0);
    let after_paused = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_paused.fire_count, 0);
    assert_eq!(after_paused.check_count, 1);
    assert!(after_paused.heartbeat_notified_key.is_none());
    assert!(
        !after_paused
            .heartbeat_snapshot
            .as_deref()
            .unwrap()
            .contains("\"isRunning\":true"),
        "paused tick must not advance the persisted snapshot"
    );

    // Resume, then the next heartbeat tick claims and delivers the delta.
    let resumed = service::resume_captain_monitoring(None, &db, &acp, captain.id.clone())
        .await
        .expect("resume monitoring");
    assert!(!resumed.loop_guard_paused);
    assert_eq!(resumed.consecutive_wakeups, 0);

    let resumed_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("post-resume heartbeat tick");
    assert_eq!(
        resumed_tick.len(),
        1,
        "resumed guard must claim the deferred delta"
    );
    wait_for_prompts(&transport, 1).await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert!(
            prompts[0].contains("heartbeat=delta")
                && prompts[0].contains("isRunning: false -> true"),
            "delivered prompt should carry the deferred delta: {}",
            prompts[0]
        );
    }
    let after_resume = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_resume.fire_count, 1);
    let live = acp.captain_manager.get_live_state(&captain.id, 1);
    assert_eq!(live.consecutive_wakeups, 0);
}

#[tokio::test]
async fn heartbeat_loop_guard_trip_requeues_event_for_resume() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(1);
    let (captain, child, agent_id) = setup_captain_and_child(&db, "HB Trip Requeue").await;

    let transport = MockTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent_id),
    );

    let t0 = Utc::now();
    let scheduled = schedule_heartbeat(&db, &captain.id, t0, Some(5), 1800, 300).await;
    let baseline = process_due_captain_wakeups_tick(&db, &acp, None, t0)
        .await
        .expect("baseline tick");
    assert!(baseline.is_empty());

    // Consume the single idle autonomous wake budget.
    assert!(matches!(
        acp.captain_manager
            .try_begin_autonomous_wakeup(&captain.id, false),
        WakeupGateDecision::Allowed {
            consecutive_wakeups: 1
        }
    ));

    // Child completes with an error while idle; claiming this wake trips the guard.
    service::record_session_completion(
        &acp,
        &db,
        &child.id,
        "failed",
        Some("tool error"),
        Some("tool_error"),
    )
    .await;
    let err_tick = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .expect("error tick");
    assert_eq!(err_tick.len(), 1);
    wait_for_loop_guard_pause(&acp, &captain.id).await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        transport.prompt_count(),
        0,
        "tripped guard must not run the heartbeat wake yet"
    );
    assert!(
        acp.captain_manager.has_pending_wakeups(&captain.id),
        "tripped heartbeat event must be requeued, not dropped"
    );
    let after_claim = get_captain_wakeup(&db, &scheduled.id)
        .await
        .expect("load wakeup")
        .expect("wakeup exists");
    assert_eq!(after_claim.fire_count, 1);

    // Resume monitoring: the requeued heartbeat event is delivered immediately.
    let resumed = service::resume_captain_monitoring(None, &db, &acp, captain.id.clone())
        .await
        .expect("resume monitoring");
    assert!(!resumed.loop_guard_paused);
    assert_eq!(resumed.consecutive_wakeups, 0);
    wait_for_prompts(&transport, 1).await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert!(
            prompts[0].contains("heartbeat=delta+completion+error")
                && prompts[0].contains("completionState=failed"),
            "requeued prompt should preserve heartbeat details: {}",
            prompts[0]
        );
    }
    assert!(!acp.captain_manager.has_pending_wakeups(&captain.id));

    // Snapshot was committed on claim, so the next unchanged tick stays silent.
    let unchanged = process_due_captain_wakeups_tick(
        &db,
        &acp,
        None,
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .expect("unchanged tick");
    assert!(unchanged.is_empty());
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(transport.prompt_count(), 1);
}

#[tokio::test]
async fn heartbeat_validation_and_settings_interval_default() {
    let db = init_memory_db().await.expect("init db");
    let (captain, _child, _) = setup_captain_and_child(&db, "HB Validate").await;
    let t0 = Utc::now();

    // Validation accepts child_state_changed without checkCommand.
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Watch children",
            "wakeOn": "child_state_changed",
        })
    )
    .is_ok());
    // Rejects combining built-in heartbeat with checkCommand.
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Bad heartbeat",
            "wakeOn": "child_state_changed",
            "checkCommand": "echo hi",
        })
    )
    .is_err());
    // Rejects invalid stale/cooldown bounds and misuse with command wakeups.
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Bad stale",
            "wakeOn": "child_state_changed",
            "staleAfterSeconds": 5,
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Bad cooldown",
            "wakeOn": "child_state_changed",
            "cooldownSeconds": 999999,
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Misused stale",
            "checkCommand": "echo hi",
            "wakeOn": "exit_0",
            "staleAfterSeconds": 600,
        })
    )
    .is_err());

    // Direct scheduler validation mirrors the same rules.
    assert!(schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0,
        "Bad combo".to_string(),
        None,
        Some(60),
        None,
        ConditionalWakeupOptions {
            check_command: Some("echo hi".to_string()),
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED.to_string()),
            ..Default::default()
        },
    )
    .await
    .is_err());
    assert!(schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0,
        "Stale on command wakeup".to_string(),
        None,
        Some(60),
        None,
        ConditionalWakeupOptions {
            check_command: Some("echo hi".to_string()),
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            stale_after_seconds: Some(600),
            ..Default::default()
        },
    )
    .await
    .is_err());

    // Default heartbeat interval comes from UiSettings (default 300s).
    assert_eq!(UiSettings::default().captain_heartbeat_interval_seconds, 300);
    assert_eq!(DEFAULT_HEARTBEAT_INTERVAL_SECONDS, 300);
    let default_hb = schedule_heartbeat(&db, &captain.id, t0, None, 1800, 300).await;
    assert_eq!(default_hb.interval_seconds, Some(300));

    // Persisted setting overrides the default when intervalSeconds is omitted.
    let saved = save_ui_settings(
        &db,
        UiSettings {
            captain_heartbeat_interval_seconds: 600,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");
    assert_eq!(saved.captain_heartbeat_interval_seconds, 600);
    let configured_hb = schedule_heartbeat(&db, &captain.id, t0, None, 1800, 300).await;
    assert_eq!(configured_hb.interval_seconds, Some(600));

    // Out-of-range values clamp on save.
    let clamped_low = save_ui_settings(
        &db,
        UiSettings {
            captain_heartbeat_interval_seconds: 1,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings low");
    assert_eq!(clamped_low.captain_heartbeat_interval_seconds, 5);
    let clamped_high = save_ui_settings(
        &db,
        UiSettings {
            captain_heartbeat_interval_seconds: 999_999,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings high");
    assert_eq!(clamped_high.captain_heartbeat_interval_seconds, 86_400);
}
