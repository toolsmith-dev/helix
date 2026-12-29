use std::sync::{Arc, Mutex};

use helix_core::activity::get_project_activity_summary;
use helix_core::captain::{
    build_captain_live_workspace_state, count_active_captain_children,
    enrich_child_permission_payload, list_all_workstreams, list_captain_plans,
    list_captain_workstreams, notify_captain_teamwork_run_event, resolve_captain_child_meta,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::host_resources::{count_active_local_workstreams, HostResourceMetrics};
use helix_core::models::{
    normalize_session_kind, SESSION_KIND_CAPTAIN, SESSION_KIND_PLANNING, SESSION_KIND_STANDARD,
    WORKSTREAM_STATUS_READY,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use serde_json::json;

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
fn normalize_session_kind_supports_standard_captain_and_planning() {
    assert_eq!(normalize_session_kind(None).unwrap(), SESSION_KIND_STANDARD);
    assert_eq!(
        normalize_session_kind(Some("")).unwrap(),
        SESSION_KIND_STANDARD
    );
    assert_eq!(
        normalize_session_kind(Some("standard")).unwrap(),
        SESSION_KIND_STANDARD
    );
    assert_eq!(
        normalize_session_kind(Some("captain")).unwrap(),
        SESSION_KIND_CAPTAIN
    );
    assert_eq!(
        normalize_session_kind(Some("planning")).unwrap(),
        SESSION_KIND_PLANNING
    );
    assert_eq!(
        normalize_session_kind(Some("  PLANNING  ")).unwrap(),
        SESSION_KIND_PLANNING
    );
    let err = normalize_session_kind(Some("unknown")).unwrap_err();
    assert!(
        err.contains("planning"),
        "expected error message to mention planning, got: {}",
        err
    );
}

#[tokio::test]
async fn create_list_and_delete_captain_planning_sessions() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Plan Target".to_string(),
        String::new(),
        String::new(),
        "/tmp/plan-target".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain_a = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain A".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain A");

    let captain_b = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Project Captain B".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain B");

    // Create two planning drafts under Captain A (no git worktree needed)
    let plan_1 = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Grill Me: Auth Flow".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain_a.id.clone()),
    )
    .await
    .expect("create plan 1");

    assert_eq!(plan_1.session_kind, SESSION_KIND_PLANNING);
    assert_eq!(plan_1.parent_session_id.as_deref(), Some(captain_a.id.as_str()));
    assert_eq!(plan_1.project_id.as_deref(), Some(project.id.as_str()));
    assert!(plan_1.worktree_path.is_none());
    assert!(plan_1.worktree_branch.is_none());

    let plan_2 = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Spec: Caching Layer".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain_a.id.clone()),
    )
    .await
    .expect("create plan 2");

    // Create a standard workstream child under Captain A and a planning draft under Captain B
    let workstream = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Implement Auth".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain_a.id.clone()),
    )
    .await
    .expect("create standard workstream");

    let plan_b = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Other Captain Plan".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain_b.id.clone()),
    )
    .await
    .expect("create plan B");

    let plans_a = list_captain_plans(&db, &captain_a.id)
        .await
        .expect("list plans A");
    assert_eq!(plans_a.len(), 2);
    let plan_a_ids: Vec<&str> = plans_a.iter().map(|s| s.id.as_str()).collect();
    assert!(plan_a_ids.contains(&plan_1.id.as_str()));
    assert!(plan_a_ids.contains(&plan_2.id.as_str()));
    assert!(!plan_a_ids.contains(&workstream.id.as_str()));
    assert!(!plan_a_ids.contains(&plan_b.id.as_str()));

    let plans_b = service::list_captain_plans(&db, captain_b.id.clone())
        .await
        .expect("list plans B");
    assert_eq!(plans_b.len(), 1);
    assert_eq!(plans_b[0].id, plan_b.id);

    // Deleting a planning draft works cleanly and removes it from list_captain_plans
    service::delete_session(&db, &acp, plan_1.id.clone())
        .await
        .expect("delete plan 1");

    let plans_a_after = list_captain_plans(&db, &captain_a.id)
        .await
        .expect("list plans A after delete");
    assert_eq!(plans_a_after.len(), 1);
    assert_eq!(plans_a_after[0].id, plan_2.id);
}

#[tokio::test]
async fn planning_sessions_are_isolated_from_workstreams_workspace_state_and_kanban() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Isolation Repo".to_string(),
        String::new(),
        String::new(),
        "/tmp/isolation-repo".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Isolation Repo".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Brainstorm Drawer".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create plan");

    let workstream = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Real Workstream".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create workstream");

    // Mark both as running + set workstream_status = ready on the planning session to test worst case
    mark_session_active(&acp, &plan.id);
    mark_session_active(&acp, &workstream.id);
    sqlx::query("UPDATE sessions SET workstream_status = ? WHERE id = ?")
        .bind(WORKSTREAM_STATUS_READY)
        .bind(&plan.id)
        .execute(&db)
        .await
        .expect("set workstream_status on plan");

    // 1. Excluded from list_captain_workstreams
    let ws_list = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .expect("list_captain_workstreams");
    assert_eq!(ws_list.len(), 1);
    assert_eq!(ws_list[0].session_id, workstream.id);

    // 2. Excluded from list_all_workstreams (with and without project filter)
    let all_ws = list_all_workstreams(&db, &acp, None, true)
        .await
        .expect("list_all_workstreams");
    assert_eq!(all_ws.len(), 1);
    assert_eq!(all_ws[0].session_id, workstream.id);

    let proj_ws = list_all_workstreams(&db, &acp, Some(&project.id), false)
        .await
        .expect("list_all_workstreams by project");
    assert_eq!(proj_ws.len(), 1);
    assert_eq!(proj_ws[0].session_id, workstream.id);

    // 3. Excluded from count_active_captain_children
    let active_children = count_active_captain_children(&db, &acp, &captain.id).await;
    assert_eq!(active_children, 1);

    // 4. Excluded from <workspace_state>
    let workspace_state = build_captain_live_workspace_state(&db, &captain, Some(&acp)).await;
    assert!(
        workspace_state.contains(&workstream.id),
        "expected real workstream in <workspace_state>: {}",
        workspace_state
    );
    assert!(
        !workspace_state.contains(&plan.id) && !workspace_state.contains("Brainstorm Drawer"),
        "planning session must NOT appear in <workspace_state>: {}",
        workspace_state
    );

    // 5. Excluded from Mission Control Kanban / project activity summary
    let proj_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .expect("get_project_activity_summary");
    assert!(
        proj_summary
            .active_sessions
            .iter()
            .all(|s| s.session_id != plan.id),
        "planning session must not appear in Mission Control active_sessions"
    );
    assert!(
        proj_summary
            .active_sessions
            .iter()
            .any(|s| s.session_id == workstream.id),
        "standard workstream should appear in active_sessions"
    );
    assert_eq!(proj_summary.running_sessions_count, 1);
    assert!(
        proj_summary
            .ready_workstreams
            .iter()
            .all(|w| w.session_id != plan.id),
        "planning session must not appear in Mission Control ready_workstreams"
    );
}

#[tokio::test]
async fn planning_sessions_are_exempt_from_local_concurrency_guard_and_governor() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    // Set max_concurrent_local_workstreams = 1 and calm host metrics
    let gib: u64 = 1024 * 1024 * 1024;
    acp.workstream_governor.set_metrics_override(Some(
        HostResourceMetrics::from_raw(15.0, 8, 32 * gib, 8 * gib, 24 * gib),
    ));
    save_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 95,
            resource_guard_max_cpu_percent: 95,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save ui settings");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Plan Draft".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create plan");

    let ws_1 = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Workstream 1".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create ws 1");

    // Mark planning session active: must NOT count toward active local workstreams
    mark_session_active(&acp, &plan.id);
    assert_eq!(count_active_local_workstreams(&db, Some(&acp)).await, 0);

    // Mark ws_1 active: now we are at the cap (1/1)
    mark_session_active(&acp, &ws_1.id);
    assert_eq!(count_active_local_workstreams(&db, Some(&acp)).await, 1);

    // Submitting a planning session to the governor while at 1/1 cap MUST bypass and admit immediately
    let outcome = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: plan.id.clone(),
                title: plan.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: Some(captain.id.clone()),
                calling_session_id: Some(captain.id.clone()),
                is_remote: false,
                worker_node_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "Let's brainstorm".to_string(),
                },
            },
        )
        .await
        .expect("submit planning session");

    assert!(
        matches!(
            outcome,
            SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: true
            }
        ),
        "planning session should bypass governor even when at cap, got: {:?}",
        outcome
    );
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn planning_sessions_never_trigger_captain_event_batch_rollup() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Grill Me Plan".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create plan");

    let workstream = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Normal Workstream".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create workstream");

    // 1. resolve_captain_child_meta returns None for planning sessions, Some for standard workstreams
    assert!(
        resolve_captain_child_meta(&db, &plan.id).await.is_none(),
        "planning session must not resolve as a Captain child workstream"
    );
    assert!(
        resolve_captain_child_meta(&db, &workstream.id)
            .await
            .is_some(),
        "standard child session should resolve as a Captain child workstream"
    );

    // 2. enrich_child_permission_payload does not attach parentSessionId for planning sessions
    let mut perm_payload = json!({ "requestId": "req-1", "sessionId": plan.id });
    assert!(
        enrich_child_permission_payload(&db, &plan.id, &mut perm_payload)
            .await
            .is_none()
    );
    assert!(perm_payload.get("parentSessionId").is_none());

    // 3. notify_captain_teamwork_run_event does not enqueue a wakeup for planning sessions
    notify_captain_teamwork_run_event(
        &db,
        &acp,
        None,
        &plan.id,
        "run-1",
        "completed",
        Some("done".to_string()),
    )
    .await;
    assert!(
        !acp.captain_manager.has_pending_wakeups(&captain.id),
        "planning session must never enqueue Captain wakeup events"
    );
}

#[tokio::test]
async fn list_project_workspace_files_lists_and_filters_target_project_files() {
    let db = init_memory_db().await.expect("init memory db");
    let temp_dir = std::env::temp_dir().join(format!(
        "helix-plan-project-files-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(temp_dir.join("src/auth")).expect("mkdir src/auth");
    std::fs::write(temp_dir.join("src/auth/login.ts"), "export {};").expect("write login.ts");
    std::fs::write(temp_dir.join("README.md"), "# Test").expect("write README.md");

    let project = service::create_project(
        &db,
        "Planner Target".to_string(),
        String::new(),
        String::new(),
        temp_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let all_files = service::list_project_workspace_files(&db, project.id.clone(), None)
        .await
        .expect("list all project files");
    assert!(all_files.iter().any(|p| p.ends_with("src/auth/login.ts")));
    assert!(all_files.iter().any(|p| p.ends_with("README.md")));

    let filtered = service::list_project_workspace_files(
        &db,
        project.id.clone(),
        Some("login".to_string()),
    )
    .await
    .expect("list filtered project files");
    assert_eq!(filtered.len(), 1);
    assert!(filtered[0].ends_with("src/auth/login.ts"));

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[derive(Default)]
struct RecordingEventSink {
    events: Arc<Mutex<Vec<(String, serde_json::Value)>>>,
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

#[test]
fn planning_sessions_qualify_for_auto_title_on_first_prompt_and_strip_starter_boilerplate() {
    // Auto-derived drawer titles qualify on first prompt
    for title in [
        "Grill Me: investigate maybe adding voice mode",
        "Spec: auth middleware refactor",
        "Brainstorm: plugin architecture",
        "Grill Me Draft",
        "Spec Draft",
        "Brainstorm Draft",
        "Planning Draft",
        "New Plan",
    ] {
        assert!(
            service::should_auto_title_session(SESSION_KIND_PLANNING, title, true),
            "expected planning title '{}' to qualify on first turn",
            title
        );
        assert!(
            !service::should_auto_title_session(SESSION_KIND_PLANNING, title, false),
            "expected planning title '{}' not to re-trigger on subsequent turns",
            title
        );
    }

    // User-supplied / custom planning titles never trigger auto-title
    assert!(!service::should_auto_title_session(
        SESSION_KIND_PLANNING,
        "Voice Mode",
        true
    ));
    assert!(!service::should_auto_title_session(
        SESSION_KIND_PLANNING,
        "Q3 Architecture Plan",
        true
    ));
    // Standard sessions with "Spec:" prefix are unaffected (not planning kind)
    assert!(!service::should_auto_title_session(
        SESSION_KIND_STANDARD,
        "Spec: auth middleware refactor",
        true
    ));

    // Topic-prefixed planning titles stay as immediate placeholder without extra DB write
    let (prov, should_persist) = service::initial_provisional_title_for_session(
        SESSION_KIND_PLANNING,
        "Grill Me: investigate maybe adding voice mode",
        "investigate maybe adding voice mode",
    );
    assert_eq!(
        prov.as_deref(),
        Some("Grill Me: investigate maybe adding voice mode")
    );
    assert!(!should_persist);

    // Bare draft titles derive a provisional snippet immediately
    let (bare_prov, bare_persist) = service::initial_provisional_title_for_session(
        SESSION_KIND_PLANNING,
        "Grill Me Draft",
        "investigate maybe adding voice mode",
    );
    assert_eq!(
        bare_prov.as_deref(),
        Some("investigate maybe adding voice mode")
    );
    assert!(bare_persist);

    // Starter-mode boilerplate & <planning_mode> system blocks are stripped before title generation
    let wrapped_prompt = "<planning_mode>\n### Mode: Grill Me\nAsk focused questions.\n</planning_mode>\n\ninvestigate maybe adding voice mode";
    assert_eq!(
        service::strip_prompt_metadata_for_title(wrapped_prompt),
        "investigate maybe adding voice mode"
    );
    let prefixed_prompt = "Draft Spec / Plan: investigate maybe adding voice mode";
    assert_eq!(
        service::strip_prompt_metadata_for_title(prefixed_prompt),
        "investigate maybe adding voice mode"
    );
    let title_prompt = service::build_title_generation_prompt(wrapped_prompt, "");
    assert!(title_prompt.contains("investigate maybe adding voice mode"));
    assert!(!title_prompt.contains("Mode: Grill Me"));
    assert!(!title_prompt.contains("<planning_mode>"));
}

#[tokio::test]
async fn planning_auto_generated_title_persists_emits_event_and_respects_manual_rename() {
    let db = init_memory_db().await.expect("init memory db");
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

    // 1) Auto-derived planning title is updated to concise generated title & emits session-updated
    let initial_title = "Grill Me: investigate maybe adding voice mode";
    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        initial_title.to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create planning session");

    let sink_inner = Arc::new(RecordingEventSink::default());
    let sink: Arc<dyn EventSink> = sink_inner.clone();
    let updated = service::apply_auto_generated_session_title(
        &db,
        Some(&sink),
        &plan.id,
        "\"Voice Mode.\"",
        Some(initial_title),
    )
    .await
    .expect("apply generated title")
    .expect("expected title update to apply");

    assert_eq!(updated.title, "Voice Mode");
    let persisted = service::get_session(&db, plan.id.clone())
        .await
        .expect("reload plan");
    assert_eq!(persisted.title, "Voice Mode");

    let events = sink_inner.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "session-updated");
    assert_eq!(events[0].1["id"], plan.id);
    assert_eq!(events[0].1["title"], "Voice Mode");

    // 2) Manually renamed planning session is NOT overwritten by late auto-title completion
    let plan_renamed = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Spec: investigate maybe adding voice mode".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create second planning session");

    service::update_session_title(
        &db,
        plan_renamed.id.clone(),
        "My Custom Voice Spec".to_string(),
    )
    .await
    .expect("manual rename");

    let sink_renamed_inner = Arc::new(RecordingEventSink::default());
    let sink_renamed: Arc<dyn EventSink> = sink_renamed_inner.clone();
    let skipped = service::apply_auto_generated_session_title(
        &db,
        Some(&sink_renamed),
        &plan_renamed.id,
        "Voice Mode",
        Some("Spec: investigate maybe adding voice mode"),
    )
    .await
    .expect("apply after manual rename");

    assert!(skipped.is_none(), "manual rename must never be overwritten");
    let reloaded_renamed = service::get_session(&db, plan_renamed.id.clone())
        .await
        .expect("reload renamed plan");
    assert_eq!(reloaded_renamed.title, "My Custom Voice Spec");
    assert!(
        sink_renamed_inner.events.lock().unwrap().is_empty(),
        "must not emit session-updated when auto-title is skipped"
    );
}
