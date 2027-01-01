use std::sync::{Arc, Mutex as StdMutex};

use chrono::{Duration as ChronoDuration, Utc};
use serde_json::json;
use tokio::sync::oneshot;

use helix_core::captain::{
    auto_archive_completed_workstreams, set_captain_workstream_status, CaptainWorkstreamSummary,
};
use helix_core::captain_wakeups::{
    cancel_captain_wakeup_by_id, schedule_captain_wakeup_at,
};
use helix_core::db::{Db, init_memory_db};
use helix_core::models::{
    SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER, WORKSTREAM_STATUS_FAILED, WORKSTREAM_STATUS_MERGED,
    WORKSTREAM_STATUS_READY,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};
use helix_core::ui_preferences::UiSettings;
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};

struct Fixture {
    db: Db,
    acp: Arc<AcpSessionManager>,
    project_id: String,
    captain_id: String,
}

async fn setup_fixture() -> Fixture {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Helix".to_string(),
        String::new(),
        String::new(),
        "/tmp/helix-auto-archive".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    Fixture {
        db,
        acp,
        project_id: project.id,
        captain_id: captain.id,
    }
}

async fn create_child(
    fixture: &Fixture,
    title: &str,
    session_kind: Option<&str>,
) -> helix_core::models::Session {
    service::create_session_with_worker_kind_and_parent(
        &fixture.db,
        Some(fixture.project_id.clone()),
        title.to_string(),
        None,
        None,
        session_kind.map(str::to_string),
        Some(fixture.captain_id.clone()),
    )
    .await
    .expect("create child")
}

async fn set_completion_state(db: &Db, session_id: &str, state: Option<&str>) {
    sqlx::query("UPDATE sessions SET completion_state = ? WHERE id = ?")
        .bind(state)
        .bind(session_id)
        .execute(db)
        .await
        .expect("set completion_state");
}

fn active_turn_entry() -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    }
}

fn mark_active_turn(acp: &AcpSessionManager, session_id: &str) {
    acp.active_turns
        .lock()
        .unwrap()
        .insert(session_id.to_string(), active_turn_entry());
}

async fn insert_pending_permission(
    acp: &AcpSessionManager,
    request_id: &str,
    session_id: &str,
) {
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        request_id.to_string(),
        PendingPermission {
            session_id: session_id.to_string(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: json!({
                "requestId": request_id,
                "sessionId": session_id
            }),
            created_at: Utc::now(),
            tx,
        },
    );
}

async fn insert_pending_question(db: &Db, session_id: &str) {
    let message = service::create_message(
        db,
        session_id.to_string(),
        "assistant".to_string(),
        "Should we deploy?".to_string(),
        None,
    )
    .await
    .expect("create question message");
    sqlx::query(
        "INSERT OR IGNORE INTO pending_session_questions
         (message_id, session_id, content, created_at, message_rowid)
         VALUES (?, ?, ?, ?, 1)",
    )
    .bind(&message.id)
    .bind(session_id)
    .bind("Should we deploy?")
    .bind(Utc::now())
    .execute(db)
    .await
    .expect("insert pending question");
}

async fn schedule_wakeup(db: &Db, session_id: &str) -> String {
    let now = Utc::now();
    let wakeup = schedule_captain_wakeup_at(
        db,
        session_id,
        now,
        now + ChronoDuration::seconds(120),
        "Wait for CI checks".to_string(),
        Some("ci-watch".to_string()),
        None,
        Some(1),
    )
    .await
    .expect("schedule wakeup");
    wakeup.id
}

fn find_summary<'a>(
    summaries: &'a [CaptainWorkstreamSummary],
    session_id: &str,
) -> &'a CaptainWorkstreamSummary {
    summaries
        .iter()
        .find(|summary| summary.session_id == session_id)
        .unwrap_or_else(|| panic!("missing workstream summary for {session_id}"))
}

async fn assert_not_archived(fixture: &Fixture, summary: &CaptainWorkstreamSummary) {
    assert!(
        summary.dismissed_at.is_none(),
        "{} should stay active, got dismissed_at {:?}",
        summary.title,
        summary.dismissed_at
    );
    let session = service::get_session(&fixture.db, summary.session_id.clone())
        .await
        .expect("fetch session");
    assert!(
        session.workstream_dismissed_at.is_none(),
        "{} should not persist workstream_dismissed_at",
        summary.title
    );
}

async fn assert_archived(
    fixture: &Fixture,
    summary: &CaptainWorkstreamSummary,
) -> Option<chrono::DateTime<Utc>> {
    assert!(
        summary.dismissed_at.is_some(),
        "{} should be archived in the list response",
        summary.title
    );
    assert!(
        summary.completed_at.is_some(),
        "{} should have completed_at populated in the list response",
        summary.title
    );
    let session = service::get_session(&fixture.db, summary.session_id.clone())
        .await
        .expect("fetch session");
    assert!(
        session.workstream_dismissed_at.is_some(),
        "{} should persist workstream_dismissed_at",
        summary.title
    );
    session.workstream_dismissed_at
}

#[tokio::test]
async fn service_list_auto_archives_merged_helper_and_completed_idle_workstreams() {
    let fixture = setup_fixture().await;

    let ws_merged = create_child(&fixture, "Merged workstream", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &ws_merged.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");

    let helper_ready = create_child(&fixture, "Ready helper", Some(SESSION_KIND_HELPER)).await;
    service::create_message(
        &fixture.db,
        helper_ready.id.clone(),
        "assistant".to_string(),
        "Investigation finished.".to_string(),
        None,
    )
    .await
    .expect("helper reply");

    let helper_idle = create_child(&fixture, "Idle helper", Some(SESSION_KIND_HELPER)).await;

    let ws_completed_idle = create_child(&fixture, "Completed idle workstream", None).await;
    set_completion_state(&fixture.db, &ws_completed_idle.id, Some("completed")).await;

    let ws_ready = create_child(&fixture, "Ready non-helper workstream", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &ws_ready.id,
        Some(WORKSTREAM_STATUS_READY),
    )
    .await
    .expect("mark ready");
    set_completion_state(&fixture.db, &ws_ready.id, Some("completed")).await;

    let ws_cancelled_idle = create_child(&fixture, "Cancelled idle workstream", None).await;
    set_completion_state(&fixture.db, &ws_cancelled_idle.id, Some("cancelled")).await;

    let ws_idle_no_completion = create_child(&fixture, "Idle without completion", None).await;

    let summaries = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list workstreams");

    let merged_summary = find_summary(&summaries, &ws_merged.id);
    assert_archived(&fixture, merged_summary).await;
    assert_eq!(merged_summary.state, helix_core::captain::CaptainWorkstreamState::Merged);

    let helper_ready_summary = find_summary(&summaries, &helper_ready.id);
    assert_archived(&fixture, helper_ready_summary).await;
    assert!(helper_ready_summary.is_helper);
    assert_eq!(
        helper_ready_summary.state,
        helix_core::captain::CaptainWorkstreamState::Ready
    );

    let helper_idle_summary = find_summary(&summaries, &helper_idle.id);
    assert_archived(&fixture, helper_idle_summary).await;
    assert!(helper_idle_summary.is_helper);
    assert_eq!(
        helper_idle_summary.state,
        helix_core::captain::CaptainWorkstreamState::Idle
    );

    let completed_summary = find_summary(&summaries, &ws_completed_idle.id);
    assert_archived(&fixture, completed_summary).await;
    assert_eq!(completed_summary.completion_state.as_deref(), Some("completed"));
    assert_eq!(
        completed_summary.state,
        helix_core::captain::CaptainWorkstreamState::Idle
    );

    let ready_summary = find_summary(&summaries, &ws_ready.id);
    assert_not_archived(&fixture, ready_summary).await;
    assert_eq!(
        ready_summary.state,
        helix_core::captain::CaptainWorkstreamState::Ready
    );
    assert_eq!(ready_summary.completion_state.as_deref(), Some("completed"));

    let cancelled_summary = find_summary(&summaries, &ws_cancelled_idle.id);
    assert_not_archived(&fixture, cancelled_summary).await;
    assert_eq!(
        cancelled_summary.state,
        helix_core::captain::CaptainWorkstreamState::Idle
    );

    let no_completion_summary = find_summary(&summaries, &ws_idle_no_completion.id);
    assert_not_archived(&fixture, no_completion_summary).await;
    assert_eq!(no_completion_summary.completion_state, None);
}

#[tokio::test]
async fn helper_with_pending_wakeup_archives_on_next_list_after_wakeup_cancelled() {
    let fixture = setup_fixture().await;
    let helper = create_child(&fixture, "CI watcher helper", Some(SESSION_KIND_HELPER)).await;
    set_completion_state(&fixture.db, &helper.id, Some("completed")).await;
    let wakeup_id = schedule_wakeup(&fixture.db, &helper.id).await;

    let while_waiting = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list while wakeup pending");
    let waiting_summary = find_summary(&while_waiting, &helper.id);
    assert_eq!(waiting_summary.active_wakeup_count, Some(1));
    assert_not_archived(&fixture, waiting_summary).await;

    cancel_captain_wakeup_by_id(&fixture.db, &wakeup_id)
        .await
        .expect("cancel wakeup");

    let after_cancel = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list after wakeup cancelled");
    let archived_summary = find_summary(&after_cancel, &helper.id);
    assert_eq!(archived_summary.active_wakeup_count, None);
    assert_archived(&fixture, archived_summary).await;
}

#[tokio::test]
async fn service_list_all_workstreams_auto_archives_completed_workstreams() {
    let fixture = setup_fixture().await;
    let child = create_child(&fixture, "Completed idle child", None).await;
    set_completion_state(&fixture.db, &child.id, Some("completed")).await;

    let active_only = service::list_all_workstreams(
        &fixture.db,
        &fixture.acp,
        Some(fixture.project_id.clone()),
        Some(false),
    )
    .await
    .expect("list active workstreams");
    let active_only_summary = find_summary(&active_only, &child.id);
    let dismissed_at = assert_archived(&fixture, active_only_summary).await;
    assert_eq!(
        active_only_summary.completed_at.as_deref(),
        Some(active_only_summary.updated_at.as_str())
    );

    let all_after = service::list_all_workstreams(
        &fixture.db,
        &fixture.acp,
        Some(fixture.project_id.clone()),
        Some(true),
    )
    .await
    .expect("list all workstreams");
    let all_after_summary = find_summary(&all_after, &child.id);
    assert_archived(&fixture, all_after_summary).await;
    assert_eq!(
        service::get_session(&fixture.db, child.id.clone())
            .await
            .expect("fetch child")
            .workstream_dismissed_at,
        dismissed_at
    );

    let merged = create_child(&fixture, "Merged child", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");

    let after_merged = service::list_all_workstreams(
        &fixture.db,
        &fixture.acp,
        Some(fixture.project_id.clone()),
        Some(true),
    )
    .await
    .expect("list all workstreams with merged");
    assert_archived(&fixture, find_summary(&after_merged, &merged.id)).await;
}

#[tokio::test]
async fn auto_archive_function_updates_summaries_and_is_idempotent() {
    let fixture = setup_fixture().await;

    let merged = create_child(&fixture, "Merged child", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");

    let completed_idle = create_child(&fixture, "Completed idle child", None).await;
    set_completion_state(&fixture.db, &completed_idle.id, Some("completed")).await;

    let mut summaries =
        helix_core::captain::list_captain_workstreams(&fixture.db, &fixture.acp, &fixture.captain_id)
            .await
            .expect("raw list");
    for summary in &summaries {
        assert!(
            summary.dismissed_at.is_none(),
            "raw list must not auto-archive {}",
            summary.title
        );
        let session = service::get_session(&fixture.db, summary.session_id.clone())
            .await
            .expect("fetch session");
        assert!(session.workstream_dismissed_at.is_none());
    }

    let mut archived = auto_archive_completed_workstreams(&fixture.db, &mut summaries).await;
    archived.sort();
    let mut expected = vec![merged.id.clone(), completed_idle.id.clone()];
    expected.sort();
    assert_eq!(archived, expected);

    for summary in &summaries {
        assert!(summary.dismissed_at.is_some());
        assert_eq!(
            summary.completed_at.as_deref(),
            Some(summary.updated_at.as_str())
        );
    }
    let merged_summary = summaries
        .iter()
        .find(|summary| summary.session_id == merged.id)
        .expect("merged summary");
    let completed_summary = summaries
        .iter()
        .find(|summary| summary.session_id == completed_idle.id)
        .expect("completed summary");
    let merged_dismissed_at = assert_archived(&fixture, merged_summary).await;
    let completed_dismissed_at = assert_archived(&fixture, completed_summary).await;

    let second = auto_archive_completed_workstreams(&fixture.db, &mut summaries).await;
    assert!(second.is_empty(), "second auto-archive call must be a no-op");

    let listed = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("service list");
    let listed_completed = find_summary(&listed, &completed_idle.id);
    assert_eq!(
        listed_completed.dismissed_at.as_deref(),
        completed_dismissed_at.map(|dt| dt.to_rfc3339()).as_deref()
    );

    let _ = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("second service list");
    assert_eq!(
        service::get_session(&fixture.db, merged.id.clone())
            .await
            .expect("fetch merged")
            .workstream_dismissed_at,
        merged_dismissed_at
    );
    assert_eq!(
        service::get_session(&fixture.db, completed_idle.id.clone())
            .await
            .expect("fetch completed")
            .workstream_dismissed_at,
        completed_dismissed_at
    );
}

#[tokio::test]
async fn running_queued_pending_permission_question_and_wakeup_stay_active() {
    let fixture = setup_fixture().await;

    let merged_running = create_child(&fixture, "Merged but running", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged_running.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");
    mark_active_turn(&fixture.acp, &merged_running.id);

    let helper_running = create_child(&fixture, "Running helper", Some(SESSION_KIND_HELPER)).await;
    set_completion_state(&fixture.db, &helper_running.id, Some("completed")).await;
    mark_active_turn(&fixture.acp, &helper_running.id);

    let merged_permission = create_child(&fixture, "Merged pending permission", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged_permission.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");
    insert_pending_permission(&fixture.acp, "perm-auto-archive", &merged_permission.id).await;

    let merged_question = create_child(&fixture, "Merged pending question", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged_question.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");
    insert_pending_question(&fixture.db, &merged_question.id).await;

    let merged_wakeup = create_child(&fixture, "Merged with wakeup", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &merged_wakeup.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .expect("mark merged");
    schedule_wakeup(&fixture.db, &merged_wakeup.id).await;

    service::update_ui_settings(
        &fixture.db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 0,
            resource_guard_max_cpu_percent: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("update ui settings");

    let filler = create_child(&fixture, "Active filler workstream", None).await;
    mark_active_turn(&fixture.acp, &filler.id);

    let queued_completed = create_child(&fixture, "Queued completed workstream", None).await;
    set_completion_state(&fixture.db, &queued_completed.id, Some("completed")).await;
    let outcome = fixture
        .acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            fixture.db.clone(),
            Arc::clone(&fixture.acp),
            WorkstreamLaunchRequest {
                session_id: queued_completed.id.clone(),
                title: queued_completed.title.clone(),
                project_id: Some(fixture.project_id.clone()),
                project_name: Some("Helix".to_string()),
                parent_session_id: Some(fixture.captain_id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(fixture.captain_id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "queued work".to_string(),
                },
            },
        )
        .await
        .expect("submit or enqueue");
    assert!(
        matches!(outcome, SubmitWorkstreamOutcome::Queued(_)),
        "expected target workstream to be queued, got {:?}",
        outcome
    );

    let summaries = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list workstreams");

    let merged_running_summary = find_summary(&summaries, &merged_running.id);
    assert!(merged_running_summary.is_running);
    assert_not_archived(&fixture, merged_running_summary).await;

    let helper_running_summary = find_summary(&summaries, &helper_running.id);
    assert!(helper_running_summary.is_running);
    assert_not_archived(&fixture, helper_running_summary).await;

    let permission_summary = find_summary(&summaries, &merged_permission.id);
    assert!(permission_summary.has_pending_permission);
    assert_not_archived(&fixture, permission_summary).await;

    let question_summary = find_summary(&summaries, &merged_question.id);
    assert!(question_summary.has_pending_question);
    assert_not_archived(&fixture, question_summary).await;

    let wakeup_summary = find_summary(&summaries, &merged_wakeup.id);
    assert_eq!(wakeup_summary.active_wakeup_count, Some(1));
    assert_not_archived(&fixture, wakeup_summary).await;

    let queued_summary = find_summary(&summaries, &queued_completed.id);
    assert!(queued_summary.is_queued);
    assert_eq!(
        queued_summary.state,
        helix_core::captain::CaptainWorkstreamState::Idle
    );
    assert_not_archived(&fixture, queued_summary).await;
}

#[tokio::test]
async fn failed_and_project_captain_workstreams_stay_active() {
    let fixture = setup_fixture().await;

    let failed_workstream = create_child(&fixture, "Failed workstream", None).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &failed_workstream.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .expect("mark failed");
    set_completion_state(&fixture.db, &failed_workstream.id, Some("completed")).await;

    let failed_helper = create_child(&fixture, "Failed helper", Some(SESSION_KIND_HELPER)).await;
    set_captain_workstream_status(
        &fixture.db,
        &fixture.acp,
        None,
        &failed_helper.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .expect("mark helper failed");

    let project_captain =
        create_child(&fixture, "Project Captain", Some(SESSION_KIND_CAPTAIN)).await;
    set_completion_state(&fixture.db, &project_captain.id, Some("completed")).await;

    let summaries = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list workstreams");

    let failed_summary = find_summary(&summaries, &failed_workstream.id);
    assert_eq!(
        failed_summary.state,
        helix_core::captain::CaptainWorkstreamState::Failed
    );
    assert_not_archived(&fixture, failed_summary).await;

    let failed_helper_summary = find_summary(&summaries, &failed_helper.id);
    assert!(failed_helper_summary.is_helper);
    assert_eq!(
        failed_helper_summary.state,
        helix_core::captain::CaptainWorkstreamState::Failed
    );
    assert_not_archived(&fixture, failed_helper_summary).await;

    let project_captain_summary = find_summary(&summaries, &project_captain.id);
    assert!(project_captain_summary.is_project_captain);
    assert_eq!(
        project_captain_summary.state,
        helix_core::captain::CaptainWorkstreamState::Idle
    );
    assert_not_archived(&fixture, project_captain_summary).await;
}

#[tokio::test]
async fn helper_in_flight_in_governor_reports_running_and_is_not_auto_archived() {
    let fixture = setup_fixture().await;
    let helper = create_child(&fixture, "In-flight helper", Some(SESSION_KIND_HELPER)).await;
    set_completion_state(&fixture.db, &helper.id, Some("completed")).await;

    {
        let _guard = fixture
            .acp
            .workstream_governor
            .track_helper_in_flight(helper.id.clone());

        let summaries = service::list_captain_workstreams(
            &fixture.db,
            &fixture.acp,
            fixture.captain_id.clone(),
        )
        .await
        .expect("list workstreams while helper in flight");
        let summary = find_summary(&summaries, &helper.id);
        assert!(summary.is_helper);
        assert!(
            summary.is_running,
            "helper held in in_flight_helpers must report is_running"
        );
        assert_eq!(
            summary.state,
            helix_core::captain::CaptainWorkstreamState::Running
        );
        assert_not_archived(&fixture, summary).await;
    }

    let after = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list workstreams after helper completes");
    let archived = find_summary(&after, &helper.id);
    assert!(archived.is_helper);
    assert!(!archived.is_running);
    assert_archived(&fixture, archived).await;
}

#[tokio::test]
async fn running_and_queued_workstreams_with_stale_dismissal_surface_as_active() {
    let fixture = setup_fixture().await;

    let running = create_child(&fixture, "Running with stale dismissal", None).await;
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ?")
        .bind(Utc::now())
        .bind(&running.id)
        .execute(&fixture.db)
        .await
        .expect("set stale dismissal");
    mark_active_turn(&fixture.acp, &running.id);

    service::update_ui_settings(
        &fixture.db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 0,
            resource_guard_max_cpu_percent: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("update ui settings");

    let filler = create_child(&fixture, "Active filler workstream", None).await;
    mark_active_turn(&fixture.acp, &filler.id);

    let queued = create_child(&fixture, "Queued with stale dismissal", None).await;
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ?")
        .bind(Utc::now())
        .bind(&queued.id)
        .execute(&fixture.db)
        .await
        .expect("set stale dismissal on queued workstream");
    let outcome = fixture
        .acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            fixture.db.clone(),
            Arc::clone(&fixture.acp),
            WorkstreamLaunchRequest {
                session_id: queued.id.clone(),
                title: queued.title.clone(),
                project_id: Some(fixture.project_id.clone()),
                project_name: Some("Helix".to_string()),
                parent_session_id: Some(fixture.captain_id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(fixture.captain_id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "queued work".to_string(),
                },
            },
        )
        .await
        .expect("submit or enqueue");
    assert!(
        matches!(outcome, SubmitWorkstreamOutcome::Queued(_)),
        "expected target workstream to be queued, got {:?}",
        outcome
    );

    let summaries = service::list_captain_workstreams(
        &fixture.db,
        &fixture.acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("list workstreams");

    let running_summary = find_summary(&summaries, &running.id);
    assert!(running_summary.is_running);
    assert_eq!(
        running_summary.state,
        helix_core::captain::CaptainWorkstreamState::Running
    );
    assert_eq!(
        running_summary.dismissed_at, None,
        "running workstream must not expose stale persisted dismissal"
    );

    let queued_summary = find_summary(&summaries, &queued.id);
    assert!(queued_summary.is_queued);
    assert_eq!(
        queued_summary.dismissed_at, None,
        "queued workstream must not expose stale persisted dismissal"
    );
}

#[tokio::test]
async fn turn_start_clears_stale_workstream_dismissal() {
    let fixture = setup_fixture().await;
    let child = create_child(&fixture, "Stale dismissed workstream", None).await;
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ?")
        .bind(Utc::now())
        .bind(&child.id)
        .execute(&fixture.db)
        .await
        .expect("set stale dismissal");
    let before = service::get_session(&fixture.db, child.id.clone())
        .await
        .expect("fetch before turn start");
    assert!(before.workstream_dismissed_at.is_some());

    service::mark_session_turn_started_at(
        &fixture.acp,
        &fixture.db,
        &child.id,
        Utc::now(),
    )
    .await;

    let after = service::get_session(&fixture.db, child.id.clone())
        .await
        .expect("fetch after turn start");
    assert!(
        after.workstream_dismissed_at.is_none(),
        "registering an active turn must clear stale workstream dismissal"
    );
    assert_eq!(after.completion_state.as_deref(), Some("running"));
}
