use std::sync::Arc;

use serde_json::{json, Map};
use uuid::Uuid;

use helix_core::app_control::mcp::validate_tool_params;
use helix_core::app_control::workspace::{handle_get_session_status, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{
    build_captain_live_workspace_state, build_captain_wakeup_prompt, extract_tail_summary,
    CaptainChildEventKind, CaptainPendingChildEvent,
};
use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::pending_messages::PendingMessageInput;
use helix_core::service::{self, AcpSessionManager};

#[tokio::test]
async fn app_get_session_status_is_compact_by_default_and_supports_opt_in_flags() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let app_control = AppControlManager::default();

    let project = service::create_project(
        &db,
        "Helix Perf".to_string(),
        "/tmp/helix-perf".to_string(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Perf Child".to_string(),
        None,
    )
    .await
    .expect("create session");

    // 1. User prompt
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Fix review latency and open a PR".to_string(),
        None,
    )
    .await
    .expect("create user msg");

    // 2. Verbose tool output message (~3 KB JSON payload)
    let huge_tool_output = json!({
        "title": "cargo test --workspace",
        "status": "completed",
        "output": "test ok\n".repeat(400),
    })
    .to_string();
    service::create_message(
        &db,
        session.id.clone(),
        "tool".to_string(),
        huge_tool_output,
        None,
    )
    .await
    .expect("create tool msg");

    // 3. Large git diff message (role = "changes")
    let huge_diff = format!(
        "diff --git a/crates/helix-core/src/captain.rs b/crates/helix-core/src/captain.rs\n{}",
        "+added line\n".repeat(500)
    );
    service::create_message(
        &db,
        session.id.clone(),
        "changes".to_string(),
        huge_diff,
        None,
    )
    .await
    .expect("create changes msg");

    // 4. Long assistant message (> 5,000 chars) with noisy prefix and PR URL conclusion
    let noisy_prefix = "Running tests and inspecting logs...\n".repeat(160);
    let final_conclusion = "All checks passed cleanly.\n\nOpened PR #420: https://github.com/toolsmith-dev/helix/pull/420";
    let long_assistant = format!("{}\n\n{}", noisy_prefix, final_conclusion);
    service::create_message(
        &db,
        session.id.clone(),
        "assistant".to_string(),
        long_assistant,
        None,
    )
    .await
    .expect("create assistant msg");

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(&session.id),
    };

    // Schema validator accepts new optional boolean params
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": session.id, "includeChanges": true, "includeToolOutputs": false })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": session.id, "includeChanges": "yes" })
    )
    .is_err());

    // Default call: compact!
    let mut default_args = Map::new();
    default_args.insert("sessionId".to_string(), json!(session.id));
    let default_res = handle_get_session_status(&ctx, &default_args)
        .await
        .expect("default status");

    assert_eq!(default_res["totalMessageCount"], 4);

    // lastAssistantMessage should preserve the tail/conclusion + PR URL and be <= 4000 chars
    let last_asst = default_res["lastAssistantMessage"]
        .as_str()
        .expect("lastAssistantMessage present");
    assert!(
        last_asst.chars().count() <= 4000,
        "expected lastAssistantMessage <= 4000 chars, got {}",
        last_asst.chars().count()
    );
    assert!(
        last_asst.contains("https://github.com/toolsmith-dev/helix/pull/420"),
        "expected PR URL in lastAssistantMessage: {}",
        last_asst
    );

    // recentMessages should omit role="changes" by default and compact role="tool"
    let default_recent = default_res["recentMessages"]
        .as_array()
        .expect("recentMessages array");
    assert_eq!(default_recent.len(), 3, "changes message should be omitted");
    assert!(
        default_recent.iter().all(|m| m["role"] != "changes"),
        "role=changes must not appear by default"
    );
    let compact_tool = default_recent
        .iter()
        .find(|m| m["role"] == "tool")
        .expect("tool message present");
    let compact_tool_content = compact_tool["content"].as_str().unwrap();
    assert_eq!(
        compact_tool_content,
        "[tool: cargo test --workspace (completed)]"
    );

    // Opt-in call: includeChanges=true, includeToolOutputs=true
    let mut full_args = Map::new();
    full_args.insert("sessionId".to_string(), json!(session.id));
    full_args.insert("includeChanges".to_string(), json!(true));
    full_args.insert("includeToolOutputs".to_string(), json!(true));
    let full_res = handle_get_session_status(&ctx, &full_args)
        .await
        .expect("full status");

    let full_recent = full_res["recentMessages"]
        .as_array()
        .expect("recentMessages array");
    assert_eq!(full_recent.len(), 4, "changes message should be included");
    assert!(
        full_recent.iter().any(|m| m["role"] == "changes"),
        "role=changes should appear when includeChanges=true"
    );
    let full_tool = full_recent
        .iter()
        .find(|m| m["role"] == "tool")
        .expect("tool message present");
    assert!(
        full_tool["content"].as_str().unwrap().len() > 500,
        "verbose tool payload should be included when includeToolOutputs=true"
    );
}

#[test]
fn extract_tail_summary_prefers_conclusion_and_preserves_pr_url_in_event_batch() {
    // 1. Long message starting with progress noise and ending with PR summary
    let opening = "Running tests...\nChecking workspace...\n".repeat(40);
    let conclusion = "Implemented compact status payloads and batched workspace_state queries.\n\nOpened PR #512: https://github.com/toolsmith-dev/helix/pull/512 (auto-merge enabled).";
    let full = format!("{}\n\n{}", opening, conclusion);

    let summary = extract_tail_summary(&full, 800);
    assert!(summary.chars().count() <= 800);
    assert!(
        summary.contains("https://github.com/toolsmith-dev/helix/pull/512"),
        "expected PR URL in tail summary: {}",
        summary
    );
    assert!(
        summary.contains("Implemented compact status payloads"),
        "expected final paragraph in tail summary: {}",
        summary
    );
    assert!(
        !summary.starts_with("Running tests..."),
        "should not start with opening progress noise: {}",
        summary
    );

    // 2. PR URL appeared earlier in the message before a huge trailing test table
    let earlier_pr = format!(
        "Created https://github.com/toolsmith-dev/helix/pull/513\n\n{}",
        "Detailed verification line item passed.\n".repeat(40)
    );
    let preserved = extract_tail_summary(&earlier_pr, 800);
    assert!(preserved.chars().count() <= 800);
    assert!(
        preserved.contains("https://github.com/toolsmith-dev/helix/pull/513"),
        "expected earlier PR URL to be preserved: {}",
        preserved
    );

    // 3. Captain Event Batch prompt includes the rich tail summary
    let batch_prompt = build_captain_wakeup_prompt(&[CaptainPendingChildEvent {
        captain_session_id: "cap-1".to_string(),
        child_session_id: "child-1".to_string(),
        child_title: "Optimize Captain".to_string(),
        project_id: Some("proj-1".to_string()),
        project_name: Some("helix".to_string()),
        worktree_branch: Some("perf/captain".to_string()),
        event_kind: CaptainChildEventKind::TurnCompleted,
        summary: Some(summary.clone()),
        timestamp: "2026-12-28T00:00:00Z".to_string(),
        requeue_on_loop_guard: false,
    }]);
    assert!(batch_prompt.contains("[Workspace Update] Captain Event Batch"));
    assert!(batch_prompt.contains("https://github.com/toolsmith-dev/helix/pull/512"));
}

#[tokio::test]
async fn workspace_state_batches_children_teamwork_and_project_captains_accurately() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let proj = service::create_project(
        &db,
        "Alpha".to_string(),
        "/tmp/alpha".to_string(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Workspace-wide Captain (project_id = None)
    let ws_captain_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, session_kind) VALUES (?, NULL, 'Workspace Captain', ?)",
    )
    .bind(&ws_captain_id)
    .bind(SESSION_KIND_CAPTAIN)
    .execute(&db)
    .await
    .expect("insert workspace captain");

    // Project Captain for Alpha
    let pc_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, session_kind) VALUES (?, ?, 'Alpha Captain', ?)",
    )
    .bind(&pc_id)
    .bind(&proj.id)
    .bind(SESSION_KIND_CAPTAIN)
    .execute(&db)
    .await
    .expect("insert project captain");

    // 14 direct children of Workspace Captain (verifying LIMIT 12 + batched teamwork/questions)
    let mut first_child_id = String::new();
    for i in 0..14 {
        let cid = Uuid::new_v4().to_string();
        if i == 0 {
            first_child_id = cid.clone();
        }
        sqlx::query(
            "INSERT INTO sessions (id, project_id, parent_session_id, title, session_kind) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&cid)
        .bind(&proj.id)
        .bind(&ws_captain_id)
        .bind(format!("Workstream {}", i))
        .bind("standard")
        .execute(&db)
        .await
        .expect("insert child");
    }

    // Add a pending question to first_child_id
    let q_msg = service::create_message(
        &db,
        first_child_id.clone(),
        "assistant".to_string(),
        "Should we deploy?".to_string(),
        None,
    )
    .await
    .expect("create q msg");
    sqlx::query(
        "INSERT INTO pending_session_questions (session_id, message_id, message_rowid, content, created_at) VALUES (?, ?, 1, 'Should we deploy?', CURRENT_TIMESTAMP)",
    )
    .bind(&first_child_id)
    .bind(&q_msg.id)
    .execute(&db)
    .await
    .expect("insert pending question");

    // Add a child with a pending question under Project Captain
    let pc_child_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, parent_session_id, title, session_kind) VALUES (?, ?, ?, 'PC Child', ?)",
    )
    .bind(&pc_child_id)
    .bind(&proj.id)
    .bind(&pc_id)
    .bind("standard")
    .execute(&db)
    .await
    .expect("insert pc child");
    let pc_q_msg = service::create_message(
        &db,
        pc_child_id.clone(),
        "assistant".to_string(),
        "Approve schema?".to_string(),
        None,
    )
    .await
    .expect("create pc q msg");
    sqlx::query(
        "INSERT INTO pending_session_questions (session_id, message_id, message_rowid, content, created_at) VALUES (?, ?, 2, 'Approve schema?', CURRENT_TIMESTAMP)",
    )
    .bind(&pc_child_id)
    .bind(&pc_q_msg.id)
    .execute(&db)
    .await
    .expect("insert pc child question");

    let ws_captain = service::get_session(&db, ws_captain_id.clone())
        .await
        .expect("get workspace captain");

    let state = build_captain_live_workspace_state(&db, &ws_captain, Some(&acp_manager)).await;
    assert!(state.starts_with("<workspace_state>\n"));
    assert!(state.ends_with("</workspace_state>\n\n"));
    // Should cap direct workstreams at 12
    let ws_section = state
        .split("Workstreams:\n")
        .nth(1)
        .expect("Workstreams section");
    let ws_count = ws_section
        .lines()
        .take_while(|l| l.starts_with("- "))
        .count();
    assert_eq!(ws_count, 12);
    // Project Captain summary should reflect pendingAttention=1 from its child question
    assert!(
        state.contains("pendingAttention=1"),
        "expected Project Captain pendingAttention=1 in workspace_state:\n{}",
        state
    );
}

#[tokio::test]
async fn waiting_user_turn_or_pending_user_message_defers_background_event_batch() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    acp_manager.captain_manager.set_wakeup_debounce_ms(10);

    let captain_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, session_kind) VALUES (?, NULL, 'Priority Captain', ?)",
    )
    .bind(&captain_id)
    .bind(SESSION_KIND_CAPTAIN)
    .execute(&db)
    .await
    .expect("insert captain");

    // 1. Mark an explicit user turn as waiting
    acp_manager
        .captain_manager
        .increment_waiting_user_turn(&captain_id);
    assert!(acp_manager.captain_manager.has_waiting_user_turn(&captain_id));

    // Enqueue a background child event while the user turn is waiting
    acp_manager.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(&acp_manager),
        None,
        CaptainPendingChildEvent {
            captain_session_id: captain_id.clone(),
            child_session_id: "child-bg-1".to_string(),
            child_title: "BG Worker".to_string(),
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::TurnCompleted,
            summary: Some("Done".to_string()),
            timestamp: "2026-12-28T00:00:00Z".to_string(),
            requeue_on_loop_guard: false,
        },
    );

    // Wait longer than debounce (10ms) — wakeup MUST remain deferred!
    tokio::time::sleep(std::time::Duration::from_millis(45)).await;
    assert!(
        acp_manager.captain_manager.has_pending_wakeups(&captain_id),
        "background event batch should remain deferred while explicit user turn is waiting"
    );

    // 2. Also verify queued pending user message defers background event batch
    acp_manager
        .captain_manager
        .decrement_waiting_user_turn(&captain_id);
    assert!(!acp_manager.captain_manager.has_waiting_user_turn(&captain_id));

    acp_manager.pending_messages.enqueue(
        &captain_id,
        PendingMessageInput {
            text: "User priority question".to_string(),
            ..Default::default()
        },
    );

    acp_manager.captain_manager.flush_deferred_wakeups_if_any(
        db.clone(),
        Arc::downgrade(&acp_manager),
        None,
        &captain_id,
    );
    tokio::time::sleep(std::time::Duration::from_millis(45)).await;
    assert!(
        acp_manager.captain_manager.has_pending_wakeups(&captain_id),
        "background event batch should remain deferred while pending user message is queued"
    );
}
