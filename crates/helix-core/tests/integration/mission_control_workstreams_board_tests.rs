use std::sync::Arc;

use chrono::Utc;
use helix_core::captain::{
    dismiss_captain_workstream, extract_pr_url, list_all_workstreams, list_captain_workstreams,
    set_captain_workstream_status, CaptainWorkstreamState,
};
use helix_core::db::init_memory_db;
use helix_core::models::{
    UpdateProjectMetadataInput, SESSION_KIND_CAPTAIN, WORKSTREAM_STATUS_MERGED,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::source_control::{upsert_session_source_control_link, SourceControlProviderKind};
use std::sync::Mutex as StdMutex;

fn make_active_turn_entry() -> ActiveTurnEntry {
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

async fn create_captain_child(
    db: &helix_core::db::Db,
    project_id: Option<String>,
    parent_id: &str,
    title: &str,
    branch: Option<&str>,
) -> helix_core::models::Session {
    let child = service::create_session(db, project_id, title.to_string(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(parent_id)
        .bind(branch)
        .bind(&child.id)
        .execute(db)
        .await
        .unwrap();
    service::get_session(db, child.id).await.unwrap()
}

async fn insert_teamwork_run_and_tasks(
    db: &helix_core::db::Db,
    run_id: &str,
    session_id: &str,
    run_status: &str,
    tasks: &[(&str, &str, Option<&str>, Option<&str>)],
) {
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES (?, ?, 'Deliver feature', ?, '{}', ?, ?)",
    )
    .bind(run_id)
    .bind(session_id)
    .bind(run_status)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();

    for (idx, (task_key, status, worker_sid, result_summary)) in tasks.iter().enumerate() {
        let task_id = format!("{}-{}", run_id, task_key);
        sqlx::query(
            "INSERT INTO teamwork_tasks
             (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
              depends_on_json, status, use_worktree, worker_session_id, result_summary, position, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', '', 'implementer', '[]', ?, 0, ?, ?, ?, ?, ?)",
        )
        .bind(&task_id)
        .bind(run_id)
        .bind(task_key)
        .bind(format!("Task {}", task_key))
        .bind(status)
        .bind(worker_sid)
        .bind(result_summary)
        .bind(idx as i64)
        .bind(&now)
        .bind(&now)
        .execute(db)
        .await
        .unwrap();
    }
}

#[test]
fn extract_pr_url_handles_github_gitlab_bitbucket_ado_and_ignores_issues() {
    assert_eq!(
        extract_pr_url("Opened https://github.com/toolsmith-dev/helix/pull/83."),
        Some("https://github.com/toolsmith-dev/helix/pull/83".to_string())
    );
    assert_eq!(
        extract_pr_url("See [PR #83](https://github.com/toolsmith-dev/helix/pull/83) for details."),
        Some("https://github.com/toolsmith-dev/helix/pull/83".to_string())
    );
    assert_eq!(
        extract_pr_url("MR ready: https://gitlab.com/acme/group/app/-/merge_requests/42!"),
        Some("https://gitlab.com/acme/group/app/-/merge_requests/42".to_string())
    );
    assert_eq!(
        extract_pr_url("Review https://bitbucket.org/acme/app/pull-requests/17/overview"),
        Some("https://bitbucket.org/acme/app/pull-requests/17/overview".to_string())
    );
    assert_eq!(
        extract_pr_url("ADO: https://dev.azure.com/acme/web/_git/app/pullrequest/99,"),
        Some("https://dev.azure.com/acme/web/_git/app/pullrequest/99".to_string())
    );
    assert_eq!(
        extract_pr_url(
            "Fixes https://github.com/acme/app/issues/83 in https://github.com/acme/app/pull/91."
        ),
        Some("https://github.com/acme/app/pull/91".to_string())
    );
    assert_eq!(
        extract_pr_url("Only issue https://github.com/acme/app/issues/83 and https://github.com/acme/app/pulls"),
        None
    );
    assert_eq!(extract_pr_url("No links here"), None);
}

#[tokio::test]
async fn list_all_workstreams_aggregates_across_projects_and_includes_dismissed_and_merged() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let proj_a = service::create_project(
        &db,
        "Alpha".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/alpha".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    service::update_project_metadata(
        &db,
        &acp,
        None,
        proj_a.id.clone(),
        UpdateProjectMetadataInput {
            accent_color: Some(Some("#3b82f6".to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let proj_b = service::create_project(
        &db,
        "Beta".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/beta".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    service::update_project_metadata(
        &db,
        &acp,
        None,
        proj_b.id.clone(),
        UpdateProjectMetadataInput {
            accent_color: Some(Some("#10b981".to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Two Captain parents (one project-scoped, one global) + one standard parent (must be ignored)
    let captain_a = service::create_session_with_worker_and_kind(
        &db,
        Some(proj_a.id.clone()),
        "Captain Alpha".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let captain_global = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain Global".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let std_parent = service::create_session(
        &db,
        Some(proj_a.id.clone()),
        "Regular Parent".to_string(),
        None,
    )
    .await
    .unwrap();

    let ws_running = create_captain_child(
        &db,
        Some(proj_a.id.clone()),
        &captain_a.id,
        "Running Feature",
        Some("feat/running"),
    )
    .await;
    {
        let mut turns = acp.active_turns.lock().unwrap();
        turns.insert(ws_running.id.clone(), make_active_turn_entry());
    }

    let ws_merged = create_captain_child(
        &db,
        Some(proj_a.id.clone()),
        &captain_a.id,
        "Merged Feature",
        Some("feat/merged"),
    )
    .await;
    set_captain_workstream_status(&db, &acp, None, &ws_merged.id, Some(WORKSTREAM_STATUS_MERGED))
        .await
        .unwrap();

    let ws_dismissed = create_captain_child(
        &db,
        Some(proj_b.id.clone()),
        &captain_global.id,
        "Dismissed Feature",
        Some("feat/dismissed"),
    )
    .await;
    service::create_message(
        &db,
        ws_dismissed.id.clone(),
        "assistant".to_string(),
        "Completed and ready to land.".to_string(),
        None,
    )
    .await
    .unwrap();
    dismiss_captain_workstream(&db, &acp, None, &ws_dismissed.id)
        .await
        .unwrap();

    let ws_standalone = create_captain_child(
        &db,
        None,
        &captain_global.id,
        "Standalone Research",
        None,
    )
    .await;

    // Non-Captain child should NOT appear in list_all_workstreams
    let _non_captain_child = create_captain_child(
        &db,
        Some(proj_a.id.clone()),
        &std_parent.id,
        "Not a Captain Workstream",
        None,
    )
    .await;

    // 1. All workstreams (including dismissed)
    let all = list_all_workstreams(&db, &acp, None, true).await.unwrap();
    assert_eq!(all.len(), 4);

    let running_item = all.iter().find(|w| w.session_id == ws_running.id).unwrap();
    assert_eq!(running_item.project_id.as_deref(), Some(proj_a.id.as_str()));
    assert_eq!(running_item.project_name.as_deref(), Some("Alpha"));
    assert_eq!(running_item.project_accent_color.as_deref(), Some("#3b82f6"));
    assert_eq!(
        running_item.parent_session_id.as_deref(),
        Some(captain_a.id.as_str())
    );
    assert_eq!(running_item.worktree_branch.as_deref(), Some("feat/running"));
    assert_eq!(running_item.state, CaptainWorkstreamState::Running);
    assert!(running_item.is_running);
    assert!(running_item.dismissed_at.is_none());

    let merged_item = all.iter().find(|w| w.session_id == ws_merged.id).unwrap();
    assert_eq!(merged_item.state, CaptainWorkstreamState::Merged);
    assert_eq!(merged_item.workstream_status.as_deref(), Some("merged"));
    assert!(merged_item.dismissed_at.is_none());

    let dismissed_item = all
        .iter()
        .find(|w| w.session_id == ws_dismissed.id)
        .unwrap();
    assert_eq!(dismissed_item.project_id.as_deref(), Some(proj_b.id.as_str()));
    assert_eq!(dismissed_item.project_name.as_deref(), Some("Beta"));
    assert_eq!(
        dismissed_item.project_accent_color.as_deref(),
        Some("#10b981")
    );
    assert_eq!(
        dismissed_item.parent_session_id.as_deref(),
        Some(captain_global.id.as_str())
    );
    assert_eq!(dismissed_item.state, CaptainWorkstreamState::Ready);
    assert!(dismissed_item.dismissed_at.is_some());

    let standalone_item = all
        .iter()
        .find(|w| w.session_id == ws_standalone.id)
        .unwrap();
    assert!(standalone_item.project_id.is_none());
    assert!(standalone_item.project_accent_color.is_none());
    assert_eq!(standalone_item.state, CaptainWorkstreamState::Idle);

    // 2. Excluding dismissed
    let active_only = list_all_workstreams(&db, &acp, None, false).await.unwrap();
    assert_eq!(active_only.len(), 3);
    assert!(!active_only.iter().any(|w| w.session_id == ws_dismissed.id));

    // 3. Filtering by project_id
    let alpha_only = list_all_workstreams(&db, &acp, Some(&proj_a.id), true)
        .await
        .unwrap();
    assert_eq!(alpha_only.len(), 2);
    assert!(alpha_only
        .iter()
        .all(|w| w.project_id.as_deref() == Some(proj_a.id.as_str())));

    // 4. Backward-compatibility: list_captain_workstreams still returns enriched fields
    let cap_a_ws = list_captain_workstreams(&db, &acp, &captain_a.id)
        .await
        .unwrap();
    assert_eq!(cap_a_ws.len(), 2);
    assert!(cap_a_ws
        .iter()
        .all(|w| w.project_accent_color.as_deref() == Some("#3b82f6")));
}

#[tokio::test]
async fn list_all_workstreams_aggregates_teamwork_progress_and_pr_urls() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let proj = service::create_project(
        &db,
        "Helix".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/helix".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(proj.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Workstream 1: Teamwork run with 2/4 completed tasks + PR URL in task result_summary
    let ws_tw = create_captain_child(
        &db,
        Some(proj.id.clone()),
        &captain.id,
        "Teamwork Kanban",
        Some("feat/issue-83"),
    )
    .await;
    insert_teamwork_run_and_tasks(
        &db,
        "run-1",
        &ws_tw.id,
        "running",
        &[
            ("T1", "completed", None, Some("Backend done")),
            (
                "T2",
                "completed",
                None,
                Some("Opened PR https://github.com/toolsmith-dev/helix/pull/183."),
            ),
            ("T3", "running", None, None),
            ("T4", "pending", None, None),
        ],
    )
    .await;

    // Workstream 2: Source control PR link takes priority over PR URL in assistant message
    let ws_sc = create_captain_child(
        &db,
        Some(proj.id.clone()),
        &captain.id,
        "Linked PR Workstream",
        Some("feat/linked-pr"),
    )
    .await;
    upsert_session_source_control_link(
        &db,
        &ws_sc.id,
        "pull_request",
        SourceControlProviderKind::Github,
        "github.com",
        "toolsmith-dev/helix",
        "200",
        "Linked PR",
        "https://github.com/toolsmith-dev/helix/pull/200",
        "open",
        "created",
    )
    .await
    .unwrap();
    service::create_message(
        &db,
        ws_sc.id.clone(),
        "assistant".to_string(),
        "Mentioned older PR https://github.com/toolsmith-dev/helix/pull/100".to_string(),
        None,
    )
    .await
    .unwrap();

    // Workstream 3: PR URL parsed from assistant message beyond the 240-char preview truncation
    let ws_msg = create_captain_child(
        &db,
        Some(proj.id.clone()),
        &captain.id,
        "Message PR Workstream",
        Some("feat/msg-pr"),
    )
    .await;
    let long_body = format!(
        "{} Ready for review: [PR #205](https://github.com/toolsmith-dev/helix/pull/205).",
        "Implemented all changes cleanly. ".repeat(12)
    );
    service::create_message(
        &db,
        ws_msg.id.clone(),
        "assistant".to_string(),
        long_body,
        None,
    )
    .await
    .unwrap();

    // Workstream 4: PR URL attached via queued_tasks.pr_url
    let ws_qt = create_captain_child(
        &db,
        Some(proj.id.clone()),
        &captain.id,
        "Queued Task PR Workstream",
        Some("feat/qt-pr"),
    )
    .await;
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO queued_tasks
         (id, project_id, title, prompt, status, priority, session_id, pr_url, created_at, updated_at)
         VALUES ('qt-1', ?, 'Queued PR', 'Do it', 'needs_review', 0, ?, 'https://github.com/toolsmith-dev/helix/pull/210', ?, ?)",
    )
    .bind(&proj.id)
    .bind(&ws_qt.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let all = list_all_workstreams(&db, &acp, None, true).await.unwrap();
    assert_eq!(all.len(), 4);

    let tw_item = all.iter().find(|w| w.session_id == ws_tw.id).unwrap();
    assert_eq!(tw_item.state, CaptainWorkstreamState::Running);
    assert_eq!(tw_item.teamwork_run_id.as_deref(), Some("run-1"));
    assert_eq!(tw_item.teamwork_run_status.as_deref(), Some("running"));
    assert_eq!(tw_item.teamwork_completed_tasks, Some(2));
    assert_eq!(tw_item.teamwork_total_tasks, Some(4));
    assert_eq!(
        tw_item.pr_url.as_deref(),
        Some("https://github.com/toolsmith-dev/helix/pull/183")
    );

    let sc_item = all.iter().find(|w| w.session_id == ws_sc.id).unwrap();
    assert!(sc_item.teamwork_run_id.is_none());
    assert!(sc_item.teamwork_completed_tasks.is_none());
    assert!(sc_item.teamwork_total_tasks.is_none());
    assert_eq!(
        sc_item.pr_url.as_deref(),
        Some("https://github.com/toolsmith-dev/helix/pull/200")
    );

    let msg_item = all.iter().find(|w| w.session_id == ws_msg.id).unwrap();
    assert_eq!(
        msg_item.pr_url.as_deref(),
        Some("https://github.com/toolsmith-dev/helix/pull/205")
    );

    let qt_item = all.iter().find(|w| w.session_id == ws_qt.id).unwrap();
    assert_eq!(
        qt_item.pr_url.as_deref(),
        Some("https://github.com/toolsmith-dev/helix/pull/210")
    );
}
