use std::sync::{Arc, Mutex};

use helix_core::app_control::mcp::validate_tool_params;
use helix_core::app_control::workspace::{handle_create_session, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{
    build_captain_system_prompt, list_captain_workstreams, resolve_captain_child_meta,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::host_resources::{
    count_active_local_helpers, count_active_local_workstreams, HostResourceMetrics,
};
use helix_core::models::{
    normalize_session_kind, SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER, SESSION_KIND_STANDARD,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
    MAX_CONCURRENT_LIGHTWEIGHT_HELPERS,
};
use serde_json::{json, Map, Value};

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut guard) = self.events.lock() {
            guard.push((event.to_string(), payload));
        }
    }
}

fn mark_session_active(acp_manager: &AcpSessionManager, session_id: &str) {
    let mut map = acp_manager.active_turns.lock().unwrap();
    map.insert(
        session_id.to_string(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 0,
            streaming_text: Arc::new(Mutex::new(String::new())),
            streaming_thought: Arc::new(Mutex::new(String::new())),
            tool_calls: Arc::new(Mutex::new(Vec::new())),
            plan: Arc::new(Mutex::new(Vec::new())),
            subagents: Arc::new(Mutex::new(Vec::new())),
            compactions: Arc::new(Mutex::new(Vec::new())),
        },
    );
}

#[test]
fn normalize_session_kind_supports_helper() {
    assert_eq!(
        normalize_session_kind(Some("helper")).unwrap(),
        SESSION_KIND_HELPER
    );
    assert_eq!(
        normalize_session_kind(Some("  HELPER  ")).unwrap(),
        SESSION_KIND_HELPER
    );
}

#[tokio::test]
async fn captain_system_prompt_enforces_thin_router_and_lightweight_helpers() {
    let db = init_memory_db().await.expect("init memory db");
    let captain_session = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let prompt = build_captain_system_prompt(&captain_session, None);
    assert!(
        prompt.contains("1–2 fast tool rounds max"),
        "expected thin-router tool-round budget in Captain prompt"
    );
    assert!(
        prompt.contains("Batch independent read/control tool calls in parallel"),
        "expected parallel tool batching guidance in Captain prompt"
    );
    assert!(
        prompt.contains("lightweight: true"),
        "expected lightweight helper guidance in Captain prompt"
    );
    assert!(
        prompt.contains("do NOT consume a local coding workstream slot"),
        "expected coding slot exemption note in Captain prompt"
    );
    assert!(
        prompt.contains("app_schedule_wakeup"),
        "expected child/helper app_schedule_wakeup delegation guidance in Captain prompt"
    );
    assert!(
        prompt.contains("poll every 30s"),
        "expected explicit anti-polling-loop delegation rule in Captain prompt"
    );
}

#[tokio::test]
async fn captain_system_prompt_includes_non_blocking_research_and_context_hygiene_for_both_scopes() {
    let db = init_memory_db().await.expect("init memory db");
    let project = service::create_project(
        &db,
        "Helix Repo".to_string(),
        String::new(),
        String::new(),
        "/tmp/helix-repo".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create workspace captain");

    let project_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Project Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create project captain");

    let ws_prompt = build_captain_system_prompt(&workspace_captain, None);
    let proj_prompt = build_captain_system_prompt(&project_captain, Some(&project));

    for (label, prompt) in [("workspace", &ws_prompt), ("project", &proj_prompt)] {
        assert!(
            prompt.contains("Non-Blocking Research & Context Hygiene"),
            "expected Non-Blocking Research & Context Hygiene rule in {label} Captain prompt"
        );
        assert!(
            prompt.contains("NEVER read repository source files"),
            "expected prohibition on reading repository source files directly in {label} Captain prompt"
        );
        assert!(
            prompt.contains("app_create_session` with `lightweight: true"),
            "expected lightweight helper delegation instruction in {label} Captain prompt"
        );
        assert!(
            prompt.contains("Reserve Captain's own `read_file` strictly for small direct artifacts"),
            "expected read_file artifact-only restriction in {label} Captain prompt"
        );
        assert!(
            prompt.contains("rather than spawning duplicate Project Captains"),
            "expected anti-duplicate Project Captain dispatch reminder in {label} Captain prompt"
        );
    }
}

#[test]
fn app_create_session_schema_validates_lightweight_flag() {
    let ok = validate_tool_params(
        "app_create_session",
        &json!({
            "title": "PR Triage Helper",
            "lightweight": true,
            "prompt": "Inspect open PRs"
        }),
    );
    assert!(ok.is_ok(), "expected lightweight=true to pass validation: {:?}", ok);

    let bad = validate_tool_params(
        "app_create_session",
        &json!({
            "title": "Bad Helper",
            "lightweight": "yes"
        }),
    );
    assert!(bad.is_err(), "expected non-boolean lightweight to fail validation");
}

#[tokio::test]
async fn app_create_session_lightweight_sets_helper_kind_and_skips_worktree() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Helper Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/helper-project".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Enable default_use_worktree on project to verify lightweight still forces useWorktree=false.
    sqlx::query("UPDATE projects SET default_use_worktree = 1 WHERE id = ?")
        .bind(&project.id)
        .execute(&db)
        .await
        .expect("set default_use_worktree");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Project Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let app_control = AppControlManager::with_timeout(std::time::Duration::from_secs(5));
    let sink: Arc<dyn EventSink> = Arc::new(RecordingEventSink::default());
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: Some(&captain.id),
    };

    let mut args = Map::new();
    args.insert("title".to_string(), json!("Quick Log Triage"));
    args.insert("lightweight".to_string(), json!(true));
    args.insert("useWorktree".to_string(), json!(true));

    let result = handle_create_session(&ctx, &args)
        .await
        .expect("create lightweight helper session");
    assert_eq!(result["lightweight"], json!(true));
    let session_id = result["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let created = service::get_session(&db, session_id.clone())
        .await
        .expect("fetch created helper");
    assert_eq!(created.session_kind, SESSION_KIND_HELPER);
    assert_eq!(created.parent_session_id.as_deref(), Some(captain.id.as_str()));
    assert!(
        created.worktree_path.is_none(),
        "lightweight helper must not create a worktree"
    );
    assert!(
        created.worktree_branch.is_none(),
        "lightweight helper must not create a worktree branch"
    );

    // Appears in Captain workstreams with is_helper=true while active/undismissed.
    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .expect("list workstreams");
    let ws = workstreams
        .iter()
        .find(|w| w.session_id == session_id)
        .expect("helper workstream present");
    assert!(ws.is_helper, "expected is_helper=true on workstream summary");
    assert!(ws.dismissed_at.is_none());

    // Helper still resolves Captain child metadata so completion wakes Captain.
    let meta = resolve_captain_child_meta(&db, &session_id)
        .await
        .expect("helper must resolve captain child meta");
    assert_eq!(meta.captain_session_id, captain.id);
    assert!(meta.is_helper);
}

#[tokio::test]
async fn lightweight_helpers_bypass_coding_workstream_cap_and_enforce_separate_helper_cap() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    // Configure strict local coding cap = 1.
    let mut settings = UiSettings::default();
    settings.max_concurrent_local_workstreams = 1;
    settings.resource_guard_max_ram_percent = 0;
    settings.resource_guard_max_cpu_percent = 0;
    settings.resource_guard_min_free_disk_gb = 0;
    save_ui_settings(&db, settings, None)
        .await
        .expect("save settings");
    acp.workstream_governor.set_metrics_override(Some(
        HostResourceMetrics::from_raw(10.0, 8, 16 * 1024 * 1024 * 1024, 4 * 1024 * 1024 * 1024, 12 * 1024 * 1024 * 1024),
    ));

    // Occupy the single coding workstream slot.
    let coding_1 = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Coding WS 1".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
    )
    .await
    .expect("create coding 1");
    mark_session_active(&acp, &coding_1.id);
    assert_eq!(count_active_local_workstreams(&db, Some(&acp)).await, 1);

    // A second standard coding workstream must be queued.
    let coding_2 = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Coding WS 2".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
    )
    .await
    .expect("create coding 2");
    let coding_2_outcome = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: coding_2.id.clone(),
                title: coding_2.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "build feature".to_string(),
                },
            },
        )
        .await
        .expect("submit coding 2");
    assert!(
        matches!(coding_2_outcome, SubmitWorkstreamOutcome::Queued(_)),
        "second coding workstream should be queued when coding cap=1"
    );

    // Lightweight helpers must be admitted immediately up to MAX_CONCURRENT_LIGHTWEIGHT_HELPERS,
    // without incrementing count_active_local_workstreams.
    for idx in 0..MAX_CONCURRENT_LIGHTWEIGHT_HELPERS {
        let helper = service::create_session_with_worker_and_kind(
            &db,
            None,
            format!("Helper {}", idx + 1),
            None,
            None,
            Some(SESSION_KIND_HELPER.to_string()),
        )
        .await
        .expect("create helper");
        let outcome = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: helper.id.clone(),
                    title: helper.title.clone(),
                    project_id: None,
                    project_name: None,
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: "inspect logs".to_string(),
                    },
                },
            )
            .await
            .expect("submit helper");
        assert!(
            matches!(
                outcome,
                SubmitWorkstreamOutcome::Admitted {
                    bypassed_governor: true
                }
            ),
            "helper {} should be admitted immediately",
            idx + 1
        );
    }

    assert_eq!(
        count_active_local_workstreams(&db, Some(&acp)).await,
        1,
        "lightweight helpers must not consume local coding workstream slots"
    );
    assert_eq!(
        count_active_local_helpers(&db, Some(&acp)).await,
        MAX_CONCURRENT_LIGHTWEIGHT_HELPERS
    );

    // One more helper beyond MAX_CONCURRENT_LIGHTWEIGHT_HELPERS should be rejected.
    let overflow_helper = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Overflow Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
    )
    .await
    .expect("create overflow helper");
    let overflow_err = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: overflow_helper.id.clone(),
                title: overflow_helper.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "one too many".to_string(),
                },
            },
        )
        .await
        .expect_err("expected helper cap error");
    assert!(
        overflow_err.contains("Lightweight helper concurrency limit reached"),
        "unexpected error: {}",
        overflow_err
    );
}

#[tokio::test]
async fn lightweight_helper_auto_archives_when_turn_completes() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let helper = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "PR Status Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create helper");
    assert!(helper.workstream_dismissed_at.is_none());

    let sink_impl = Arc::new(RecordingEventSink::default());
    let sink: Arc<dyn EventSink> = sink_impl.clone();

    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink),
            "prompt-update",
            &json!({
                "type": "stop",
                "session_id": helper.id,
                "stopReason": "end_turn"
            }),
        )
        .await;

    let updated = service::get_session(&db, helper.id.clone())
        .await
        .expect("fetch helper after completion");
    assert!(
        updated.workstream_dismissed_at.is_some(),
        "completed lightweight helper should be auto-archived out of Active Workstreams"
    );

    let events = sink_impl.events.lock().unwrap();
    assert!(
        events
            .iter()
            .any(|(name, payload)| name == "captain-child-event"
                && payload["childSessionId"] == json!(helper.id)
                && payload["eventKind"] == json!("completed")),
        "expected captain-child-event completion to still be emitted for helper"
    );
}

#[tokio::test]
async fn lightweight_helper_with_pending_wakeup_skips_auto_archive_until_wakeup_cleared() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let helper = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "CI Merge Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create helper");
    assert!(helper.workstream_dismissed_at.is_none());

    let sink_impl = Arc::new(RecordingEventSink::default());
    let sink: Arc<dyn EventSink> = sink_impl.clone();

    // Arm a pending wakeup on the helper session
    let wakeup = helix_core::captain_wakeups::schedule_captain_wakeup(
        &db,
        &helper.id,
        helix_core::captain_wakeups::ScheduleCaptainWakeupInput {
            delay_seconds: 60,
            reason: "Wait for PR CI checks to pass".to_string(),
            dedupe_key: Some("helper-ci-watch".to_string()),
            interval_seconds: Some(30),
            max_fires: Some(1),
            check_command: None,
            check_cwd: None,
            wake_on: None,
            max_checks: None,
            check_timeout_seconds: None,
            stale_after_seconds: None,
            cooldown_seconds: None,
            validate: None,
        },
    )
    .await
    .expect("schedule helper wakeup");

    // 1. Helper ends its turn cleanly while wakeup is pending:
    //    must NOT auto-archive and must NOT emit premature captain-child-event.
    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink),
            "prompt-update",
            &json!({
                "type": "stop",
                "session_id": helper.id,
                "stopReason": "end_turn"
            }),
        )
        .await;

    let still_active = service::get_session(&db, helper.id.clone())
        .await
        .expect("fetch helper while waiting");
    assert!(
        still_active.workstream_dismissed_at.is_none(),
        "helper with a pending wakeup must NOT be auto-archived on turn completion"
    );
    assert!(
        !sink_impl
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(name, payload)| name == "captain-child-event"
                && payload["childSessionId"] == json!(helper.id)),
        "helper with a pending wakeup must NOT emit premature captain-child-event"
    );

    // 2. Bulk clear_completed_captain_workstreams must also leave the waiting helper active.
    let dismissed_ids = helix_core::captain::clear_completed_captain_workstreams(
        &db,
        &acp,
        Some(&sink),
        &captain.id,
    )
    .await
    .expect("clear completed captain workstreams");
    assert!(
        !dismissed_ids.contains(&helper.id),
        "clear_completed_captain_workstreams must not archive a helper with a pending wakeup"
    );

    // 3. Errors while a wakeup is pending must still notify Captain immediately.
    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink),
            "prompt-update",
            &json!({
                "type": "error",
                "session_id": helper.id,
                "message": "gh cli auth failed"
            }),
        )
        .await;
    assert!(
        sink_impl
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(name, payload)| name == "captain-child-event"
                && payload["childSessionId"] == json!(helper.id)
                && payload["eventKind"] == json!("failed")),
        "errors on a helper with a pending wakeup must still notify Captain immediately"
    );

    // 4. Once the wakeup is cancelled/completed and the final turn finishes with 0 pending wakeups,
    //    the helper IS auto-archived and Captain IS notified of completion.
    let _ = helix_core::captain_wakeups::cancel_captain_wakeup(
        &db,
        &helper.id,
        Some(&wakeup.id),
        None,
    )
    .await
    .expect("cancel helper wakeup");
    sink_impl.events.lock().unwrap().clear();

    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink),
            "prompt-update",
            &json!({
                "type": "stop",
                "session_id": helper.id,
                "stopReason": "end_turn"
            }),
        )
        .await;

    let archived = service::get_session(&db, helper.id.clone())
        .await
        .expect("fetch helper after final turn");
    assert!(
        archived.workstream_dismissed_at.is_some(),
        "helper should auto-archive once its pending wakeup is cleared and final turn finishes"
    );
    assert!(
        sink_impl
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(name, payload)| name == "captain-child-event"
                && payload["childSessionId"] == json!(helper.id)
                && payload["eventKind"] == json!("completed")),
        "expected captain-child-event completion once helper finishes with 0 pending wakeups"
    );
}

#[tokio::test]
async fn late_helper_completion_stop_does_not_archive_active_or_in_flight_helper() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let active_helper = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Active Turn Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create active helper");
    let in_flight_helper = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "In-Flight Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create in-flight helper");

    mark_session_active(&acp, &active_helper.id);
    let in_flight_guard = acp
        .workstream_governor
        .track_helper_in_flight(in_flight_helper.id.clone());

    let sink: Arc<dyn EventSink> = Arc::new(RecordingEventSink::default());
    for helper in [&active_helper, &in_flight_helper] {
        acp.captain_manager
            .handle_hub_event(
                &db,
                &acp,
                Some(&sink),
                "prompt-update",
                &json!({
                    "type": "stop",
                    "session_id": helper.id,
                    "stopReason": "end_turn"
                }),
            )
            .await;

        let updated = service::get_session(&db, helper.id.clone())
            .await
            .expect("fetch helper after late stop");
        assert!(
            updated.workstream_dismissed_at.is_none(),
            "late stop event must not archive helper {} while it is live",
            helper.title
        );
    }

    acp.active_turns
        .lock()
        .unwrap()
        .remove(&active_helper.id);
    drop(in_flight_guard);

    for helper in [&active_helper, &in_flight_helper] {
        acp.captain_manager
            .handle_hub_event(
                &db,
                &acp,
                Some(&sink),
                "prompt-update",
                &json!({
                    "type": "stop",
                    "session_id": helper.id,
                    "stopReason": "end_turn"
                }),
            )
            .await;

        let updated = service::get_session(&db, helper.id.clone())
            .await
            .expect("fetch helper after final stop");
        assert!(
            updated.workstream_dismissed_at.is_some(),
            "helper {} should archive once it is no longer live",
            helper.title
        );
    }
}
