use std::sync::{Arc, Mutex as StdMutex};

use chrono::{Duration as ChronoDuration, Utc};
use helix_core::activity::{get_project_activity_rollup, ProjectHealthState};
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::oneshot;

async fn make_project(db: &helix_core::db::Db, name: &str) -> helix_core::models::Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap()
}

fn make_active_turn() -> ActiveTurnEntry {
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

fn make_ask_question_json(question: &str) -> String {
    json!({
        "toolCallId": format!("call_{}", uuid::Uuid::new_v4()),
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({
            "questions": [{
                "question": question,
                "options": ["Yes", "No"]
            }]
        }).to_string()
    })
    .to_string()
}

#[tokio::test]
async fn active_teamwork_runs_in_planning_running_synthesizing_classify_as_busy_not_needs_you() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let now = Utc::now();

    let p_plan = make_project(&db, "TW Planning").await;
    let p_run = make_project(&db, "TW Running").await;
    let p_synth = make_project(&db, "TW Synthesizing").await;

    let s_plan = service::create_session(&db, Some(p_plan.id.clone()), "Plan Run".to_string(), None)
        .await
        .unwrap();
    let s_run = service::create_session(&db, Some(p_run.id.clone()), "Exec Run".to_string(), None)
        .await
        .unwrap();
    let s_run_child = service::create_session(
        &db,
        Some(p_run.id.clone()),
        "[T1] Implement backend".to_string(),
        None,
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&s_run.id)
        .bind(&s_run_child.id)
        .execute(&db)
        .await
        .unwrap();

    let s_synth =
        service::create_session(&db, Some(p_synth.id.clone()), "Synth Run".to_string(), None)
            .await
            .unwrap();

    // Seed a stale pre-run ask_question on s_run before the Teamwork run starts
    let pre_run_msg = service::create_message(
        &db,
        s_run.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Old question before teamwork started?"),
        None,
    )
    .await
    .unwrap();
    let earlier = now - ChronoDuration::minutes(5);
    query("UPDATE messages SET created_at = ? WHERE id = ?")
        .bind(earlier)
        .bind(&pre_run_msg.id)
        .execute(&db)
        .await
        .unwrap();

    // Planning run
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-plan', ?, 'Plan goal', 'planning', '{}', ?, ?)",
    )
    .bind(&s_plan.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Running run with an in_progress child task + a transient failed task that still has retries left
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-exec', ?, 'Exec goal', 'running', '{}', ?, ?)",
    )
    .bind(&s_run.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, worker_session_id, use_worktree, worktree_merged,
             retry_count, max_retries, position, created_at, updated_at)
         VALUES
            ('t-exec-1', 'run-exec', 'T1', 'Implement backend', '', '', 'backend_engineer',
             '[]', 'in_progress', ?, 0, 0, 0, 2, 0, ?, ?),
            ('t-exec-2', 'run-exec', 'T2', 'Transient retryable failure', '', '', 'qa_engineer',
             '[]', 'failed', NULL, 0, 0, 0, 2, 1, ?, ?)",
    )
    .bind(&s_run_child.id)
    .bind(now)
    .bind(now)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Active turn on the child worker session
    acp.active_turns
        .lock()
        .unwrap()
        .insert(s_run_child.id.clone(), make_active_turn());

    // Synthesizing run with a transient needs_rework task
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-synth', ?, 'Synth goal', 'synthesizing', '{}', ?, ?)",
    )
    .bind(&s_synth.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries,
             position, created_at, updated_at)
         VALUES ('t-synth-1', 'run-synth', 'T1', 'Transient rework', '', '', 'reviewer',
                 '[]', 'needs_rework', 0, 0, 0, 2, 0, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    let find = |pid: &str| rollup.iter().find(|s| s.project_id == pid).unwrap();

    for pid in [&p_plan.id, &p_run.id, &p_synth.id] {
        let summary = find(pid);
        assert_eq!(
            summary.health_state,
            ProjectHealthState::Busy,
            "actively running teamwork project {pid} should be Busy, not NeedsYou"
        );
        assert_eq!(summary.needs_attention_count, 0);
        assert_eq!(summary.blocked_teamwork_count, 0);
        assert_eq!(summary.pending_questions_count, 0);
        assert!(summary.running_sessions_count >= 1);
    }
}

#[tokio::test]
async fn active_teamwork_switches_to_needs_you_only_on_real_user_action_conditions() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let now = Utc::now();

    let proj = make_project(&db, "TW Real Attention").await;
    let parent_sess =
        service::create_session(&db, Some(proj.id.clone()), "Fix Issues".to_string(), None)
            .await
            .unwrap();
    let child_sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "[T1] Run migration".to_string(),
        None,
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&parent_sess.id)
        .bind(&child_sess.id)
        .execute(&db)
        .await
        .unwrap();

    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-1', ?, 'Fix issues', 'running', '{}', ?, ?)",
    )
    .bind(&parent_sess.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, worker_session_id, use_worktree, worktree_merged,
             retry_count, max_retries, position, created_at, updated_at)
         VALUES ('task-1', 'run-1', 'T1', 'Run migration', '', '', 'backend_engineer',
                 '[]', 'in_progress', ?, 0, 0, 0, 2, 0, ?, ?)",
    )
    .bind(&child_sess.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Baseline: actively running -> Busy
    let base = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(base[0].health_state, ProjectHealthState::Busy);
    assert_eq!(base[0].needs_attention_count, 0);

    // 1. Pending permission on child subtask -> NeedsYou (and flags both child and parent)
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "perm-child-1".to_string(),
        PendingPermission {
            session_id: child_sess.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({
                "requestId": "perm-child-1",
                "sessionId": child_sess.id,
            }),
            created_at: now,
            tx,
        },
    );
    let with_perm = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(with_perm[0].health_state, ProjectHealthState::NeedsYou);
    assert_eq!(with_perm[0].pending_permissions_count, 1);
    assert!(with_perm[0]
        .active_sessions
        .iter()
        .all(|s| s.has_pending_permission));

    acp.pending_permissions.lock().await.remove("perm-child-1");

    // 2. Exhausted-retry failed task -> NeedsYou
    query("UPDATE teamwork_tasks SET status = 'failed', retry_count = 2, max_retries = 2 WHERE id = 'task-1'")
        .execute(&db)
        .await
        .unwrap();
    let with_fail = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(with_fail[0].health_state, ProjectHealthState::NeedsYou);
    assert_eq!(with_fail[0].blocked_teamwork_count, 1);

    // 3. Reset task to in_progress, then child worker asks a question -> NeedsYou
    query("UPDATE teamwork_tasks SET status = 'in_progress', retry_count = 0 WHERE id = 'task-1'")
        .execute(&db)
        .await
        .unwrap();
    service::create_message(
        &db,
        child_sess.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Should we drop the legacy column?"),
        None,
    )
    .await
    .unwrap();
    let with_q = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(with_q[0].health_state, ProjectHealthState::NeedsYou);
    assert_eq!(with_q[0].pending_questions_count, 1);

    // Answer the question -> back to Busy
    service::create_message(
        &db,
        child_sess.id.clone(),
        "user".to_string(),
        "Yes, drop it".to_string(),
        None,
    )
    .await
    .unwrap();
    let after_q = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(after_q[0].health_state, ProjectHealthState::Busy);

    // 4. Manually paused Teamwork run with no blocked tasks -> Idle (not Busy)
    query("UPDATE teamwork_runs SET status = 'paused' WHERE id = 'run-1'")
        .execute(&db)
        .await
        .unwrap();
    let when_paused = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(when_paused[0].health_state, ProjectHealthState::Idle);
    assert_eq!(when_paused[0].running_sessions_count, 0);
}

#[tokio::test]
async fn active_sessions_expose_parent_child_teamwork_metadata_in_camel_case() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let now = Utc::now();

    let proj = make_project(&db, "Hierarchy Project").await;
    let parent_sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Implement Issues #52 & #44".to_string(),
        None,
    )
    .await
    .unwrap();
    let child_t1 = service::create_session(
        &db,
        Some(proj.id.clone()),
        "[T1] Backend fix".to_string(),
        None,
    )
    .await
    .unwrap();
    // Simulate a child worker whose sessions.parent_session_id was not set in DB
    // (metadata should still resolve parentSessionId from teamwork_runs.session_id)
    let child_t2 = service::create_session(
        &db,
        Some(proj.id.clone()),
        "[T2] Remote QA verification".to_string(),
        None,
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&parent_sess.id)
        .bind(&child_t1.id)
        .execute(&db)
        .await
        .unwrap();

    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-hier', ?, 'Ship both issues', 'running', '{}', ?, ?)",
    )
    .bind(&parent_sess.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, worker_session_id, use_worktree, worktree_merged,
             retry_count, max_retries, position, created_at, updated_at)
         VALUES
            ('tw-t1', 'run-hier', 'T1', 'Backend fix', '', '', 'backend_engineer',
             '[]', 'in_progress', ?, 0, 0, 0, 2, 0, ?, ?),
            ('tw-t2', 'run-hier', 'T2', 'Remote QA verification', '', '', 'qa_engineer',
             '[]', 'in_progress', ?, 0, 0, 0, 2, 1, ?, ?)",
    )
    .bind(&child_t1.id)
    .bind(now)
    .bind(now)
    .bind(&child_t2.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Only T1 is in local active_turns; T2 is in_progress in DB (e.g. remote worker)
    acp.active_turns
        .lock()
        .unwrap()
        .insert(child_t1.id.clone(), make_active_turn());

    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(rollup.len(), 1);
    let summary = &rollup[0];
    assert_eq!(summary.health_state, ProjectHealthState::Busy);
    assert_eq!(summary.active_sessions.len(), 3);

    // Parent Teamwork session is sorted first
    let parent_brief = &summary.active_sessions[0];
    assert_eq!(parent_brief.session_id, parent_sess.id);
    assert!(parent_brief.is_teamwork);
    assert_eq!(parent_brief.parent_session_id, None);
    assert_eq!(parent_brief.teamwork_run_id.as_deref(), Some("run-hier"));
    assert_eq!(parent_brief.teamwork_run_status.as_deref(), Some("running"));
    assert_eq!(parent_brief.teamwork_task_key, None);
    assert_eq!(parent_brief.teamwork_role, None);
    assert_eq!(parent_brief.teamwork_task_status, None);

    // Child T1
    let t1_brief = &summary.active_sessions[1];
    assert_eq!(t1_brief.session_id, child_t1.id);
    assert!(t1_brief.is_teamwork);
    assert_eq!(
        t1_brief.parent_session_id.as_deref(),
        Some(parent_sess.id.as_str())
    );
    assert_eq!(t1_brief.teamwork_run_id.as_deref(), Some("run-hier"));
    assert_eq!(t1_brief.teamwork_run_status.as_deref(), Some("running"));
    assert_eq!(t1_brief.teamwork_task_key.as_deref(), Some("T1"));
    assert_eq!(t1_brief.teamwork_role.as_deref(), Some("backend_engineer"));
    assert_eq!(t1_brief.teamwork_task_status.as_deref(), Some("in_progress"));

    // Child T2 (resolved parentSessionId even when sessions.parent_session_id was NULL)
    let t2_brief = &summary.active_sessions[2];
    assert_eq!(t2_brief.session_id, child_t2.id);
    assert!(t2_brief.is_teamwork);
    assert_eq!(
        t2_brief.parent_session_id.as_deref(),
        Some(parent_sess.id.as_str())
    );
    assert_eq!(t2_brief.teamwork_run_id.as_deref(), Some("run-hier"));
    assert_eq!(t2_brief.teamwork_task_key.as_deref(), Some("T2"));
    assert_eq!(t2_brief.teamwork_role.as_deref(), Some("qa_engineer"));
    assert_eq!(t2_brief.teamwork_task_status.as_deref(), Some("in_progress"));

    // Verify camelCase JSON serialization contract for frontend Mission Control
    let serialized: Value = serde_json::to_value(summary).unwrap();
    let json_t1 = &serialized["activeSessions"][1];
    assert_eq!(json_t1["sessionId"], child_t1.id);
    assert_eq!(json_t1["parentSessionId"], parent_sess.id);
    assert_eq!(json_t1["teamworkRunId"], "run-hier");
    assert_eq!(json_t1["teamworkRunStatus"], "running");
    assert_eq!(json_t1["teamworkTaskKey"], "T1");
    assert_eq!(json_t1["teamworkRole"], "backend_engineer");
    assert_eq!(json_t1["teamworkTaskStatus"], "in_progress");
    assert_eq!(json_t1["isTeamwork"], true);
}
