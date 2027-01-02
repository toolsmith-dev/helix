use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use serde_json::json;
use tokio::sync::oneshot;

use helix_core::captain::{
    build_captain_live_workspace_state, count_active_captain_children, list_captain_workstreams,
    CaptainWorkstreamState,
};
use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{self, AcpSessionManager, PendingPermission};

async fn insert_teamwork_run(
    db: &helix_core::db::Db,
    run_id: &str,
    session_id: &str,
    status: &str,
) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at)
         VALUES (?, ?, NULL, 'Goal', ?, '{}', ?, NULL, ?, ?)",
    )
    .bind(run_id)
    .bind(session_id)
    .bind(status)
    .bind(now)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .unwrap();
}

async fn insert_teamwork_task(
    db: &helix_core::db::Db,
    task_id: &str,
    run_id: &str,
    task_key: &str,
    status: &str,
    worker_session_id: Option<&str>,
) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, assigned_role, status, worker_session_id, created_at, updated_at)
         VALUES (?, ?, ?, 'Task', 'Desc', 'engineer', ?, ?, ?, ?)",
    )
    .bind(task_id)
    .bind(run_id)
    .bind(task_key)
    .bind(status)
    .bind(worker_session_id)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .unwrap();
}

async fn insert_pending_permission(
    acp: &AcpSessionManager,
    req_id: &str,
    session_id: &str,
    project_id: Option<&str>,
) {
    let (tx, _rx) = oneshot::channel();
    let mut perms = acp.pending_permissions.lock().await;
    perms.insert(
        req_id.to_string(),
        PendingPermission {
            session_id: session_id.to_string(),
            project_id: project_id.map(str::to_string),
            tool_name: "bash".to_string(),
            tx,
            event_payload: json!({
                "requestId": req_id,
                "sessionId": session_id,
                "title": "Run shell command"
            }),
            created_at: Utc::now(),
        },
    );
}

async fn insert_pending_question(db: &helix_core::db::Db, session_id: &str, question: &str) {
    let payload = json!({
        "toolCallId": "q-1",
        "name": "ask_question",
        "title": "ask_question",
        "status": "in_progress",
        "rawInput": {
            "questions": [{
                "question": question,
                "header": "Confirm"
            }]
        }
    });
    service::create_message(
        db,
        session_id.to_string(),
        "tool".to_string(),
        payload.to_string(),
        None,
    )
    .await
    .unwrap();
}

async fn create_child_session(
    db: &helix_core::db::Db,
    project_id: &str,
    captain_id: &str,
    title: &str,
) -> helix_core::models::Session {
    let sess = service::create_session_with_worker_and_kind(
        db,
        Some(project_id.to_string()),
        title.to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(captain_id)
        .bind(&sess.id)
        .execute(db)
        .await
        .unwrap();
    sess
}

#[tokio::test]
async fn list_captain_workstreams_derives_teamwork_states_and_metadata_without_active_turn() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "TeamworkStatusProj".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/tw-status".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Running Teamwork run (2 of 5 tasks completed, no active ACP turn on child session)
    let ws_running = create_child_session(&db, &project.id, &captain.id, "TW Running").await;
    insert_teamwork_run(&db, "run-running", &ws_running.id, "running").await;
    insert_teamwork_task(&db, "t-r1", "run-running", "T1", "completed", None).await;
    insert_teamwork_task(&db, "t-r2", "run-running", "T2", "completed", None).await;
    insert_teamwork_task(&db, "t-r3", "run-running", "T3", "in_progress", None).await;
    insert_teamwork_task(&db, "t-r4", "run-running", "T4", "pending", None).await;
    insert_teamwork_task(&db, "t-r5", "run-running", "T5", "pending", None).await;

    // 2. Planning Teamwork run (0 tasks yet)
    let ws_planning = create_child_session(&db, &project.id, &captain.id, "TW Planning").await;
    insert_teamwork_run(&db, "run-planning", &ws_planning.id, "planning").await;

    // 3. Synthesizing Teamwork run (3 of 3 tasks completed)
    let ws_synth = create_child_session(&db, &project.id, &captain.id, "TW Synthesizing").await;
    insert_teamwork_run(&db, "run-synth", &ws_synth.id, "synthesizing").await;
    insert_teamwork_task(&db, "t-s1", "run-synth", "T1", "completed", None).await;
    insert_teamwork_task(&db, "t-s2", "run-synth", "T2", "completed", None).await;
    insert_teamwork_task(&db, "t-s3", "run-synth", "T3", "completed", None).await;

    // 4. Awaiting approval Teamwork run (plan ready for user approval, 0 of 4 completed)
    let ws_approval =
        create_child_session(&db, &project.id, &captain.id, "TW Awaiting Approval").await;
    insert_teamwork_run(&db, "run-approval", &ws_approval.id, "awaiting_approval").await;
    for i in 1..=4 {
        insert_teamwork_task(
            &db,
            &format!("t-a{}", i),
            "run-approval",
            &format!("T{}", i),
            "pending",
            None,
        )
        .await;
    }

    // 5. Failed Teamwork run (1 of 3 completed)
    let ws_failed = create_child_session(&db, &project.id, &captain.id, "TW Failed").await;
    insert_teamwork_run(&db, "run-failed", &ws_failed.id, "failed").await;
    insert_teamwork_task(&db, "t-f1", "run-failed", "T1", "completed", None).await;
    insert_teamwork_task(&db, "t-f2", "run-failed", "T2", "failed", None).await;
    insert_teamwork_task(&db, "t-f3", "run-failed", "T3", "pending", None).await;

    // 6. Blocked Teamwork run
    let ws_blocked = create_child_session(&db, &project.id, &captain.id, "TW Blocked").await;
    insert_teamwork_run(&db, "run-blocked", &ws_blocked.id, "blocked").await;

    // 7. Plain idle workstream without Teamwork
    let ws_idle = create_child_session(&db, &project.id, &captain.id, "Plain Idle").await;

    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = workstreams
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();

    // Running
    let r = &by_id[&ws_running.id];
    assert_eq!(r.state, CaptainWorkstreamState::Running);
    assert!(r.is_running);
    assert_eq!(r.teamwork_status.as_deref(), Some("running"));
    assert_eq!(r.teamwork_completed_tasks, Some(2));
    assert_eq!(r.teamwork_total_tasks, Some(5));

    // Verify camelCase JSON serialization for Teamwork metadata
    let r_json = serde_json::to_value(r).unwrap();
    assert_eq!(r_json["teamworkStatus"], "running");
    assert_eq!(r_json["teamworkCompletedTasks"], 2);
    assert_eq!(r_json["teamworkTotalTasks"], 5);

    // Planning
    let p = &by_id[&ws_planning.id];
    assert_eq!(p.state, CaptainWorkstreamState::Running);
    assert!(p.is_running);
    assert_eq!(p.teamwork_status.as_deref(), Some("planning"));
    assert_eq!(p.teamwork_completed_tasks, Some(0));
    assert_eq!(p.teamwork_total_tasks, Some(0));

    // Synthesizing
    let s = &by_id[&ws_synth.id];
    assert_eq!(s.state, CaptainWorkstreamState::Running);
    assert!(s.is_running);
    assert_eq!(s.teamwork_status.as_deref(), Some("synthesizing"));
    assert_eq!(s.teamwork_completed_tasks, Some(3));
    assert_eq!(s.teamwork_total_tasks, Some(3));

    // Awaiting approval -> NeedsYou (not Idle or Ready)
    let a = &by_id[&ws_approval.id];
    assert_eq!(a.state, CaptainWorkstreamState::NeedsYou);
    assert!(!a.is_running);
    assert_eq!(a.teamwork_status.as_deref(), Some("awaiting_approval"));
    assert_eq!(a.teamwork_completed_tasks, Some(0));
    assert_eq!(a.teamwork_total_tasks, Some(4));

    // Failed
    let f = &by_id[&ws_failed.id];
    assert_eq!(f.state, CaptainWorkstreamState::Failed);
    assert!(!f.is_running);
    assert_eq!(f.teamwork_status.as_deref(), Some("failed"));
    assert_eq!(f.teamwork_completed_tasks, Some(1));
    assert_eq!(f.teamwork_total_tasks, Some(3));

    // Blocked
    let b = &by_id[&ws_blocked.id];
    assert_eq!(b.state, CaptainWorkstreamState::Failed);
    assert!(!b.is_running);
    assert_eq!(b.teamwork_status.as_deref(), Some("blocked"));

    // Non-Teamwork idle workstream omits Teamwork metadata in JSON
    let idle = &by_id[&ws_idle.id];
    assert_eq!(idle.state, CaptainWorkstreamState::Idle);
    assert!(!idle.is_running);
    assert_eq!(idle.teamwork_status, None);
    assert_eq!(idle.teamwork_completed_tasks, None);
    assert_eq!(idle.teamwork_total_tasks, None);
    let idle_json = serde_json::to_value(idle).unwrap();
    let idle_obj = idle_json.as_object().unwrap();
    assert!(!idle_obj.contains_key("teamworkStatus"));
    assert!(!idle_obj.contains_key("teamworkCompletedTasks"));
    assert!(!idle_obj.contains_key("teamworkTotalTasks"));

    // Active child counter counts planning + running + synthesizing = 3
    let active_count = count_active_captain_children(&db, &acp, &captain.id).await;
    assert_eq!(active_count, 3);
}

#[tokio::test]
async fn build_captain_live_workspace_state_reflects_teamwork_statuses_and_worker_attention() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "WorkspaceStateTW".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/ws-state-tw".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Running Teamwork child (no active ACP turn on child)
    let ws_running = create_child_session(&db, &project.id, &captain.id, "Running TW").await;
    insert_teamwork_run(&db, "run-ws-running", &ws_running.id, "running").await;
    insert_teamwork_task(&db, "tw-1", "run-ws-running", "T1", "completed", None).await;
    insert_teamwork_task(&db, "tw-2", "run-ws-running", "T2", "in_progress", None).await;

    // 2. Planning Teamwork child
    let ws_planning = create_child_session(&db, &project.id, &captain.id, "Planning TW").await;
    insert_teamwork_run(&db, "run-ws-planning", &ws_planning.id, "planning").await;

    // 3. Awaiting approval Teamwork child
    let ws_approval = create_child_session(&db, &project.id, &captain.id, "Approval TW").await;
    insert_teamwork_run(&db, "run-ws-approval", &ws_approval.id, "awaiting_approval").await;

    // 4. Failed Teamwork child
    let ws_failed = create_child_session(&db, &project.id, &captain.id, "Failed TW").await;
    insert_teamwork_run(&db, "run-ws-failed", &ws_failed.id, "failed").await;

    // 5. Running Teamwork child whose worker session has a pending permission
    let ws_worker_perm =
        create_child_session(&db, &project.id, &captain.id, "Worker Perm TW").await;
    let worker_perm_sess = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Worker Perm".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    insert_teamwork_run(&db, "run-ws-wperm", &ws_worker_perm.id, "running").await;
    insert_teamwork_task(
        &db,
        "tw-wp1",
        "run-ws-wperm",
        "T1",
        "in_progress",
        Some(&worker_perm_sess.id),
    )
    .await;
    insert_pending_permission(&acp, "req-wp-1", &worker_perm_sess.id, Some(&project.id)).await;

    // 6. Running Teamwork child whose worker session has a pending question
    let ws_worker_q = create_child_session(&db, &project.id, &captain.id, "Worker Q TW").await;
    let worker_q_sess = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Worker Q".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    insert_teamwork_run(&db, "run-ws-wq", &ws_worker_q.id, "running").await;
    insert_teamwork_task(
        &db,
        "tw-wq1",
        "run-ws-wq",
        "T1",
        "in_progress",
        Some(&worker_q_sess.id),
    )
    .await;
    insert_pending_question(&db, &worker_q_sess.id, "Proceed with migration?").await;

    let state = build_captain_live_workspace_state(&db, &captain, Some(&acp)).await;

    // Running TW must report status=running, NOT status=idle
    assert!(
        state.contains(&format!(
            "- Running TW (id={}, status=running, project=WorkspaceStateTW, teamwork=running (1/2 done, runId=run-ws-running))",
            ws_running.id
        )),
        "expected Running TW to have status=running:\n{}",
        state
    );

    // Planning TW must report status=running
    assert!(
        state.contains(&format!(
            "- Planning TW (id={}, status=running, project=WorkspaceStateTW, teamwork=planning (0/0 done, runId=run-ws-planning))",
            ws_planning.id
        )),
        "expected Planning TW to have status=running:\n{}",
        state
    );

    // Awaiting approval TW must report status=needs_approval + pending attention line
    assert!(
        state.contains(&format!(
            "- Approval TW (id={}, status=needs_approval, project=WorkspaceStateTW, teamwork=awaiting_approval (0/0 done, runId=run-ws-approval))",
            ws_approval.id
        )),
        "expected Approval TW to have status=needs_approval:\n{}",
        state
    );
    assert!(
        state.contains(&format!(
            "- Approval TW ({}) waiting for teamwork plan approval",
            ws_approval.id
        )),
        "expected pending attention line for awaiting_approval:\n{}",
        state
    );

    // Failed TW must report status=failed
    assert!(
        state.contains(&format!(
            "- Failed TW (id={}, status=failed, project=WorkspaceStateTW, teamwork=failed (0/0 done, runId=run-ws-failed))",
            ws_failed.id
        )),
        "expected Failed TW to have status=failed:\n{}",
        state
    );

    // Worker pending permission propagates to child workstream status=needs_approval + attention
    assert!(
        state.contains(&format!(
            "- Worker Perm TW (id={}, status=needs_approval,",
            ws_worker_perm.id
        )),
        "expected Worker Perm TW to have status=needs_approval:\n{}",
        state
    );
    assert!(
        state.contains(&format!(
            "- Worker Perm TW ({}) waiting for permission approval",
            ws_worker_perm.id
        )),
        "expected pending attention line for worker permission:\n{}",
        state
    );

    // Worker pending question propagates to child workstream status=awaiting_answer + attention
    assert!(
        state.contains(&format!(
            "- Worker Q TW (id={}, status=awaiting_answer,",
            ws_worker_q.id
        )),
        "expected Worker Q TW to have status=awaiting_answer:\n{}",
        state
    );
    assert!(
        state.contains(&format!(
            "- Worker Q TW ({}) asked a question",
            ws_worker_q.id
        )),
        "expected pending attention line for worker question:\n{}",
        state
    );
}

#[tokio::test]
async fn list_captain_workstreams_exposes_latest_teamwork_workflow_slug() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "WorkflowLabelProj".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/workflow-label".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let ws_plain = create_child_session(&db, &project.id, &captain.id, "Plain Teamwork").await;
    insert_teamwork_run(&db, "run-plain", &ws_plain.id, "running").await;

    let ws_workflow = create_child_session(&db, &project.id, &captain.id, "Workflow Run").await;
    insert_teamwork_run(&db, "run-workflow", &ws_workflow.id, "running").await;
    sqlx::query("UPDATE teamwork_runs SET workflow_id = ?, workflow_slug = ? WHERE id = ?")
        .bind("wf-uuid-1")
        .bind("feature-ship")
        .bind("run-workflow")
        .execute(&db)
        .await
        .unwrap();

    let ws_workflow_id_only =
        create_child_session(&db, &project.id, &captain.id, "Workflow ID Only").await;
    insert_teamwork_run(&db, "run-workflow-id", &ws_workflow_id_only.id, "running").await;
    sqlx::query("UPDATE teamwork_runs SET workflow_id = ? WHERE id = ?")
        .bind("wf-uuid-2")
        .bind("run-workflow-id")
        .execute(&db)
        .await
        .unwrap();

    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = workstreams
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();

    assert_eq!(by_id[&ws_plain.id].teamwork_workflow_slug, None);
    assert_eq!(
        by_id[&ws_workflow.id].teamwork_workflow_slug.as_deref(),
        Some("feature-ship")
    );
    assert_eq!(
        by_id[&ws_workflow_id_only.id]
            .teamwork_workflow_slug
            .as_deref(),
        Some("wf-uuid-2")
    );

    let plain_json = serde_json::to_value(&by_id[&ws_plain.id]).unwrap();
    assert!(
        !plain_json
            .as_object()
            .unwrap()
            .contains_key("teamworkWorkflowSlug")
    );

    let workflow_json = serde_json::to_value(&by_id[&ws_workflow.id]).unwrap();
    assert_eq!(workflow_json["teamworkWorkflowSlug"], "feature-ship");

    let mut legacy_json = workflow_json;
    legacy_json
        .as_object_mut()
        .unwrap()
        .remove("teamworkWorkflowSlug");
    let decoded: helix_core::captain::CaptainWorkstreamSummary =
        serde_json::from_value(legacy_json).expect("deserializes without teamworkWorkflowSlug");
    assert_eq!(decoded.teamwork_workflow_slug, None);
}
