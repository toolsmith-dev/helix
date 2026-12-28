use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;

use helix_core::app_control::{AppControlConfig, AppControlManager};
use helix_core::captain::{
    build_captain_live_workspace_state, build_captain_system_prompt, build_captain_wakeup_prompt,
    handle_captain_ask_user, handle_captain_delegate_to_project, handle_captain_post_message,
    list_active_delegations_for_project_captain, list_captain_workstreams,
    reparent_active_captain_workstreams, rollup_project_captain_completion_if_needed,
    CaptainChildEventKind, CaptainTurnKind, CaptainWorkstreamState,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    CaptainDelegation, CAPTAIN_DELEGATION_STATUS_ACTIVE, CAPTAIN_DELEGATION_STATUS_COMPLETED,
    CAPTAIN_DELEGATION_STATUS_FAILED, CAPTAIN_DELEGATION_STATUS_SUPERSEDED, SESSION_KIND_CAPTAIN,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: Arc::clone(&events),
            }),
            events,
        )
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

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

async fn insert_pending_permission(
    acp: &AcpSessionManager,
    req_id: &str,
    session_id: &str,
    project_id: Option<&str>,
    parent_session_id: Option<&str>,
) {
    let (tx, _rx) = oneshot::channel();
    let mut payload = json!({
        "requestId": req_id,
        "sessionId": session_id,
        "title": "Run shell command"
    });
    if let Some(pid) = parent_session_id {
        payload["parentSessionId"] = json!(pid);
    }
    let mut perms = acp.pending_permissions.lock().await;
    perms.insert(
        req_id.to_string(),
        PendingPermission {
            session_id: session_id.to_string(),
            project_id: project_id.map(str::to_string),
            tool_name: "bash".to_string(),
            tx,
            event_payload: payload,
            created_at: Utc::now(),
        },
    );
}

async fn post_mcp(port: u16, token: &str, session_id: Option<&str>, body: Value) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let target = match session_id {
        Some(sid) => format!("/mcp?session_id={}", sid),
        None => "/mcp".to_string(),
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        port,
        token,
        body_str.len(),
        body_str
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8(resp).unwrap();
    let (_, json_body) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(json_body).expect("valid json-rpc response")
}

#[tokio::test]
async fn workspace_state_injects_project_captains_for_workspace_captain_only() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());

    let alpha = service::create_project(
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
    let beta = service::create_project(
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

    let workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let alpha_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Alpha Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let beta_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(beta.id.clone()),
        "Beta Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Give Alpha Captain 1 active child workstream and 2 pending attention items (1 question + 1 permission).
    let alpha_child = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Alpha Feature WS".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&alpha_captain.id)
        .bind(&alpha_child.id)
        .execute(&db)
        .await
        .unwrap();
    acp.active_turns
        .lock()
        .unwrap()
        .insert(alpha_child.id.clone(), make_active_turn_entry());

    // Pending question on Alpha Captain itself
    let ask_args = json!({
        "header": "Deploy target",
        "question": "Should we deploy Alpha to staging first?"
    });
    handle_captain_ask_user(&db, &acp, None, &alpha_captain.id, ask_args.as_object().unwrap())
        .await
        .unwrap();

    // Pending permission on Alpha Captain's child workstream
    insert_pending_permission(
        &acp,
        "perm-alpha-child",
        &alpha_child.id,
        Some(&alpha.id),
        Some(&alpha_captain.id),
    )
    .await;

    // Record an active delegation from Workspace Captain -> Alpha Captain
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO captain_delegations (
            id, workspace_captain_session_id, project_captain_session_id,
            project_id, title, goal, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind("del-alpha-1")
    .bind(&workspace_captain.id)
    .bind(&alpha_captain.id)
    .bind(&alpha.id)
    .bind("Ship auth")
    .bind("Implement OAuth flow in Alpha")
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Workspace-Wide Captain receives Project Captains section with full metadata.
    let ws_state = build_captain_live_workspace_state(&db, &workspace_captain, Some(&acp)).await;
    assert!(
        ws_state.contains("Project Captains:\n"),
        "expected Project Captains section in Workspace Captain <workspace_state>:\n{}",
        ws_state
    );

    let alpha_line = ws_state
        .lines()
        .find(|l| l.starts_with("- Alpha ("))
        .unwrap_or_else(|| panic!("expected Alpha line in workspace_state:\n{}", ws_state));
    assert!(alpha_line.contains(&format!("projectId={}", alpha.id)));
    assert!(alpha_line.contains(&format!("sessionId={}", alpha_captain.id)));
    assert!(alpha_line.contains("state="));
    assert!(alpha_line.contains("activeWorkstreams=1"));
    assert!(alpha_line.contains("pendingAttention=2"));
    assert!(alpha_line.contains("delegated=active"));

    let beta_line = ws_state
        .lines()
        .find(|l| l.starts_with("- Beta ("))
        .unwrap_or_else(|| panic!("expected Beta line in workspace_state:\n{}", ws_state));
    assert!(beta_line.contains(&format!("projectId={}", beta.id)));
    assert!(beta_line.contains(&format!("sessionId={}", beta_captain.id)));
    assert!(beta_line.contains("state=idle"));
    assert!(beta_line.contains("activeWorkstreams=0"));
    assert!(beta_line.contains("pendingAttention=0"));
    assert!(!beta_line.contains("delegated=active"));

    // Project Captain must NOT receive Project Captains section.
    let pc_state = build_captain_live_workspace_state(&db, &alpha_captain, Some(&acp)).await;
    assert!(
        !pc_state.contains("Project Captains:"),
        "Project Captain <workspace_state> must not list Project Captains:\n{}",
        pc_state
    );

    // System prompts reflect Workspace vs Project Captain delegation rules.
    let ws_prompt = build_captain_system_prompt(&workspace_captain, None);
    assert!(ws_prompt.contains("captain_delegate_to_project"));
    assert!(ws_prompt.contains("Project Captains:"));

    let pc_prompt = build_captain_system_prompt(&alpha_captain, Some(&alpha));
    assert!(pc_prompt.contains("[Workspace Captain Delegation]"));
    assert!(pc_prompt.contains("Do NOT call `captain_delegate_to_project`"));
}

#[tokio::test]
async fn delegate_to_project_creates_reuses_and_enforces_one_level_guard() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let alpha = service::create_project(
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
    let beta = service::create_project(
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

    let workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Lazily creates Project Captain for Alpha when none exists.
    let del1_args = json!({
        "projectId": alpha.id,
        "goal": "Audit API endpoints and add rate limiting.",
        "title": "API Rate Limiting",
        "focus": "Focus on auth and webhook routes"
    });
    let del1 = handle_captain_delegate_to_project(
        &db,
        &acp,
        Some(&sink_dyn),
        &workspace_captain.id,
        del1_args.as_object().unwrap(),
    )
    .await
    .expect("workspace captain delegation should succeed");

    assert_eq!(del1["created"], json!(true));
    assert_eq!(del1["status"], json!("dispatched"));
    assert_eq!(del1["projectId"], json!(alpha.id));
    assert_eq!(del1["projectName"], json!("Alpha"));
    assert_eq!(del1["workspaceCaptainSessionId"], json!(workspace_captain.id));
    let del1_id = del1["delegationId"].as_str().unwrap().to_string();
    let alpha_pc_id = del1["projectCaptainSessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Project Captain remains standalone (parent_session_id = NULL) in its project UI.
    let alpha_pc = service::get_session(&db, alpha_pc_id.clone())
        .await
        .unwrap();
    assert_eq!(alpha_pc.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(alpha_pc.project_id.as_deref(), Some(alpha.id.as_str()));
    assert!(
        alpha_pc.parent_session_id.is_none(),
        "delegated Project Captain must remain standalone with parent_session_id = NULL"
    );

    // Lazily creating a delegated Project Captain emits one created event for the
    // Workspace Captain's workstream list.
    {
        let evs = events.lock().unwrap();
        let created: Vec<_> = evs
            .iter()
            .filter(|(name, payload)| {
                name == "captain-child-event"
                    && payload["captainSessionId"] == json!(workspace_captain.id)
                    && payload["childSessionId"] == json!(alpha_pc_id)
                    && payload["eventKind"] == json!("created")
            })
            .collect();
        assert_eq!(
            created.len(),
            1,
            "expected one captain-child-event created for new delegated Project Captain"
        );
        assert_eq!(created[0].1["childTitle"], json!("Alpha Captain"));
        assert_eq!(created[0].1["projectId"], json!(alpha.id));
        assert_eq!(created[0].1["projectName"], json!("Alpha"));
    }

    // Delegation link is persisted as active.
    let row1: CaptainDelegation =
        sqlx::query_as("SELECT * FROM captain_delegations WHERE id = ?")
            .bind(&del1_id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(row1.workspace_captain_session_id, workspace_captain.id);
    assert_eq!(row1.project_captain_session_id, alpha_pc_id);
    assert_eq!(row1.project_id, alpha.id);
    assert_eq!(row1.title.as_deref(), Some("API Rate Limiting"));
    assert_eq!(row1.goal, "Audit API endpoints and add rate limiting.");
    assert_eq!(row1.status, CAPTAIN_DELEGATION_STATUS_ACTIVE);

    // Delegated prompt was persisted visibly in the Project Captain's thread.
    let pc_msgs = service::list_messages_for_session(&db, alpha_pc_id.clone())
        .await
        .unwrap();
    assert!(!pc_msgs.is_empty());
    let first_msg = &pc_msgs[0];
    assert_eq!(first_msg.role, "user");
    assert!(first_msg.content.contains("[Workspace Captain Delegation]"));
    assert!(first_msg.content.contains("Title: API Rate Limiting"));
    assert!(first_msg.content.contains("Focus: Focus on auth and webhook routes"));
    assert!(first_msg
        .content
        .contains("Audit API endpoints and add rate limiting."));
    let meta: Value =
        serde_json::from_str(first_msg.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(meta["delegatedByCaptainId"], json!(workspace_captain.id));
    assert_eq!(meta["delegationId"], json!(del1_id));
    assert_eq!(meta["renderMarkdown"], json!(true));

    // 2. Delegating again to Alpha by projectName + task alias reuses the existing Project Captain
    //    and supersedes the previous active delegation.
    let del2_args = json!({
        "projectName": "Alpha",
        "task": "Add Redis-backed sliding window limiter."
    });
    let del2 = handle_captain_delegate_to_project(
        &db,
        &acp,
        Some(&sink_dyn),
        &workspace_captain.id,
        del2_args.as_object().unwrap(),
    )
    .await
    .expect("re-delegation by projectName should succeed");
    assert_eq!(del2["created"], json!(false));
    assert_eq!(del2["projectCaptainSessionId"], json!(alpha_pc_id));
    let del2_id = del2["delegationId"].as_str().unwrap().to_string();
    assert_ne!(del1_id, del2_id);

    let row1_after: CaptainDelegation =
        sqlx::query_as("SELECT * FROM captain_delegations WHERE id = ?")
            .bind(&del1_id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(row1_after.status, CAPTAIN_DELEGATION_STATUS_SUPERSEDED);

    let row2: CaptainDelegation =
        sqlx::query_as("SELECT * FROM captain_delegations WHERE id = ?")
            .bind(&del2_id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(row2.status, CAPTAIN_DELEGATION_STATUS_ACTIVE);

    // Reusing a delegated Project Captain also emits exactly one created event so
    // the Workstreams drawer refreshes without event spam.
    {
        let evs = events.lock().unwrap();
        let created_for_alpha: Vec<_> = evs
            .iter()
            .filter(|(name, payload)| {
                name == "captain-child-event"
                    && payload["captainSessionId"] == json!(workspace_captain.id)
                    && payload["childSessionId"] == json!(alpha_pc_id)
                    && payload["eventKind"] == json!("created")
            })
            .collect();
        assert_eq!(created_for_alpha.len(), 2);
    }

    // 3. Pre-existing Project Captain on Beta is reused (created = false).
    let existing_beta_pc = service::create_session_with_worker_and_kind(
        &db,
        Some(beta.id.clone()),
        "Existing Beta Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let del_beta = handle_captain_delegate_to_project(
        &db,
        &acp,
        Some(&sink_dyn),
        &workspace_captain.id,
        json!({ "projectId": beta.id, "goal": "Verify Beta migrations" })
            .as_object()
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(del_beta["created"], json!(false));
    assert_eq!(del_beta["projectCaptainSessionId"], json!(existing_beta_pc.id));

    {
        let evs = events.lock().unwrap();
        let beta_created: Vec<_> = evs
            .iter()
            .filter(|(name, payload)| {
                name == "captain-child-event"
                    && payload["captainSessionId"] == json!(workspace_captain.id)
                    && payload["childSessionId"] == json!(existing_beta_pc.id)
                    && payload["eventKind"] == json!("created")
            })
            .collect();
        assert_eq!(beta_created.len(), 1);
        assert_eq!(beta_created[0].1["childTitle"], json!("Existing Beta Captain"));
        assert_eq!(beta_created[0].1["projectId"], json!(beta.id));
        assert_eq!(beta_created[0].1["projectName"], json!("Beta"));
    }

    // 4. Strict 1-level hierarchy guard: Project Captain calling captain_delegate_to_project
    //    is rejected with PERMISSION_DENIED and creates no delegation row.
    let err = handle_captain_delegate_to_project(
        &db,
        &acp,
        Some(&sink_dyn),
        &alpha_pc_id,
        json!({ "projectId": beta.id, "goal": "Lateral delegation attempt" })
            .as_object()
            .unwrap(),
    )
    .await
    .expect_err("Project Captain must not be allowed to delegate");
    assert_eq!(err.code, "PERMISSION_DENIED");
    assert!(
        err.message.contains("Workspace-Wide Captains"),
        "unexpected error message: {}",
        err.message
    );

    let illegal_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM captain_delegations WHERE workspace_captain_session_id = ?",
    )
    .bind(&alpha_pc_id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(illegal_count, 0);

    // 5. Standard (non-Captain) session is also rejected with PERMISSION_DENIED.
    let std_session = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Standard Session".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let std_err = handle_captain_delegate_to_project(
        &db,
        &acp,
        Some(&sink_dyn),
        &std_session.id,
        json!({ "projectId": beta.id, "goal": "Unauthorized delegation" })
            .as_object()
            .unwrap(),
    )
    .await
    .expect_err("standard session must not be allowed to delegate");
    assert_eq!(std_err.code, "PERMISSION_DENIED");

    // 6. Verify guard also works over the AppControlMcpServer JSON-RPC transport.
    helix_core::app_control::save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let app_ctrl_mgr = Arc::new(AppControlManager::default());
    let mcp_srv = helix_core::app_control::mcp::AppControlMcpServer::start_with_acp(
        db.clone(),
        app_ctrl_mgr,
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");

    let pc_mcp_resp = post_mcp(
        mcp_srv.port,
        mcp_srv.bearer_token(),
        Some(&alpha_pc_id),
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "captain_delegate_to_project",
                "arguments": {
                    "projectId": beta.id,
                    "goal": "Blocked via MCP"
                }
            }
        }),
    )
    .await;
    assert_eq!(pc_mcp_resp["result"]["isError"], json!(true));
    let err_text = pc_mcp_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(err_text.contains("PERMISSION_DENIED"));
}

#[tokio::test]
async fn upward_rollup_milestone_summary_alert_blocker_and_completion() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let alpha = service::create_project(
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

    let workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let alpha_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Alpha Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Helper to insert a fresh active delegation
    let insert_active_delegation = |id: &str| {
        let db = db.clone();
        let wc_id = workspace_captain.id.clone();
        let pc_id = alpha_captain.id.clone();
        let pid = alpha.id.clone();
        let id = id.to_string();
        async move {
            let now = Utc::now();
            sqlx::query(
                "INSERT INTO captain_delegations (
                    id, workspace_captain_session_id, project_captain_session_id,
                    project_id, title, goal, status, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(&wc_id)
            .bind(&pc_id)
            .bind(&pid)
            .bind("Auth rollout")
            .bind("Deliver auth rollout")
            .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
            .bind(now)
            .bind(now)
            .execute(&db)
            .await
            .unwrap();
        }
    };

    insert_active_delegation("del-rollup-1").await;

    // 1. Summary message rolls up as ProjectCaptainMilestone while keeping delegation active
    //    and keeping Project Captain's own thread intact.
    handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &alpha_captain.id,
        json!({
            "kind": "summary",
            "title": "Phase 1 Complete",
            "content": "Middleware implemented and unit tests green."
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();

    // Project Captain's own visible thread has the message.
    let pc_msgs = service::list_messages_for_session(&db, alpha_captain.id.clone())
        .await
        .unwrap();
    assert_eq!(pc_msgs.len(), 1);
    assert!(pc_msgs[0]
        .content
        .contains("Middleware implemented and unit tests green."));

    // Workspace Captain received pending wakeup event & captain-child-event.
    let pending = acp
        .captain_manager
        .peek_pending_wakeups(&workspace_captain.id);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].child_session_id, alpha_captain.id);
    assert_eq!(
        pending[0].event_kind,
        CaptainChildEventKind::ProjectCaptainMilestone
    );
    assert_eq!(pending[0].project_name.as_deref(), Some("Alpha"));

    let wakeup_prompt = build_captain_wakeup_prompt(&pending);
    assert!(wakeup_prompt.contains("[Workspace Update] Captain Event Batch"));
    assert!(wakeup_prompt.contains("projectCaptain=true"));
    assert!(wakeup_prompt.contains("project=Alpha"));
    assert!(wakeup_prompt.contains("project_captain_milestone"));
    assert!(wakeup_prompt.contains("[summary] Phase 1 Complete"));

    {
        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|(name, payload)| {
            name == "captain-child-event"
                && payload["captainSessionId"] == json!(workspace_captain.id)
                && payload["childSessionId"] == json!(alpha_captain.id)
                && payload["eventKind"] == json!("milestone")
        }));
    }

    // Delegation remains active after a summary update.
    let active_dels = list_active_delegations_for_project_captain(&db, &alpha_captain.id).await;
    assert_eq!(active_dels.len(), 1);
    assert_eq!(active_dels[0].id, "del-rollup-1");

    // 2. Blocker escalation via captain_ask_user rolls up as ProjectCaptainBlocker
    //    while preserving the interactive question in Project Captain's thread.
    handle_captain_ask_user(
        &db,
        &acp,
        Some(&sink_dyn),
        &alpha_captain.id,
        json!({
            "header": "Staging DB credentials",
            "question": "Need staging DB URL to run migration verification."
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();

    let pending_q_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&alpha_captain.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_q_count, 1);

    let pending_after_blocker = acp
        .captain_manager
        .peek_pending_wakeups(&workspace_captain.id);
    assert!(pending_after_blocker
        .iter()
        .any(|e| e.event_kind == CaptainChildEventKind::ProjectCaptainBlocker));
    let blocker_prompt = build_captain_wakeup_prompt(&pending_after_blocker);
    assert!(blocker_prompt.contains("projectCaptain=true"));
    assert!(blocker_prompt.contains("project_captain_blocker"));
    assert!(blocker_prompt.contains("[blocker] Staging DB credentials"));

    {
        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|(name, payload)| {
            name == "captain-child-event"
                && payload["captainSessionId"] == json!(workspace_captain.id)
                && payload["childSessionId"] == json!(alpha_captain.id)
                && payload["eventKind"] == json!("blocker")
        }));
    }

    // 3. Alert with workstreamStatus="failed" marks delegation failed.
    handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &alpha_captain.id,
        json!({
            "kind": "alert",
            "title": "Migration failed",
            "content": "Foreign key constraint conflict on legacy table.",
            "workstreamStatus": "failed"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();

    let del1_status: String =
        sqlx::query_scalar("SELECT status FROM captain_delegations WHERE id = ?")
            .bind("del-rollup-1")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(del1_status, CAPTAIN_DELEGATION_STATUS_FAILED);

    // 4. Milestone message marks a fresh active delegation completed.
    insert_active_delegation("del-rollup-2").await;
    handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &alpha_captain.id,
        json!({
            "kind": "milestone",
            "title": "PR #42 merged",
            "content": "Auth rollout complete and verified."
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();

    let del2_status: String =
        sqlx::query_scalar("SELECT status FROM captain_delegations WHERE id = ?")
            .bind("del-rollup-2")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(del2_status, CAPTAIN_DELEGATION_STATUS_COMPLETED);

    // 5. Silent completion rollup (rollup_project_captain_completion_if_needed):
    //    When rollup_emitted_in_turn is true, it is a no-op; when false, it marks completed and rolls up.
    insert_active_delegation("del-rollup-3").await;
    // Currently rollup_emitted_in_turn is true from step 4 -> should be no-op.
    rollup_project_captain_completion_if_needed(&db, &acp, Some(&sink_dyn), &alpha_captain.id)
        .await;
    let del3_still_active: String =
        sqlx::query_scalar("SELECT status FROM captain_delegations WHERE id = ?")
            .bind("del-rollup-3")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(del3_still_active, CAPTAIN_DELEGATION_STATUS_ACTIVE);

    // Begin a fresh turn (resets rollup_emitted_in_turn = false), then trigger completion rollup.
    acp.captain_manager.begin_turn(
        &alpha_captain.id,
        "turn-silent-done".to_string(),
        CaptainTurnKind::UserInitiated,
        0,
    );
    rollup_project_captain_completion_if_needed(&db, &acp, Some(&sink_dyn), &alpha_captain.id)
        .await;
    let del3_completed: String =
        sqlx::query_scalar("SELECT status FROM captain_delegations WHERE id = ?")
            .bind("del-rollup-3")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(del3_completed, CAPTAIN_DELEGATION_STATUS_COMPLETED);
}

#[tokio::test]
async fn list_captain_workstreams_surfaces_delegated_project_captains_and_rollover() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());

    let alpha = service::create_project(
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

    let workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Direct child workstream under Workspace Captain
    let direct_child = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Direct Cross-Repo Task".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&workspace_captain.id)
        .bind(&direct_child.id)
        .execute(&db)
        .await
        .unwrap();

    // Delegated Project Captain for Alpha
    let alpha_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Alpha Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let now = Utc::now();
    sqlx::query(
        "INSERT INTO captain_delegations (
            id, workspace_captain_session_id, project_captain_session_id,
            project_id, title, goal, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind("del-ws-list-1")
    .bind(&workspace_captain.id)
    .bind(&alpha_captain.id)
    .bind(&alpha.id)
    .bind("Alpha Refactor")
    .bind("Refactor storage layer")
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // Nested child workstreams under Alpha Captain: 1 running, 1 idle, 1 dismissed.
    let nested_running = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Nested Running WS".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let nested_idle = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Nested Idle WS".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let nested_dismissed = service::create_session_with_worker_and_kind(
        &db,
        Some(alpha.id.clone()),
        "Nested Dismissed WS".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    for sid in [&nested_running.id, &nested_idle.id, &nested_dismissed.id] {
        sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
            .bind(&alpha_captain.id)
            .bind(sid)
            .execute(&db)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(&nested_dismissed.id)
        .execute(&db)
        .await
        .unwrap();
    acp.active_turns
        .lock()
        .unwrap()
        .insert(nested_running.id.clone(), make_active_turn_entry());

    let list = list_captain_workstreams(&db, &acp, &workspace_captain.id)
        .await
        .unwrap();
    assert_eq!(list.len(), 2);

    let by_id: HashMap<String, _> = list
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();

    let direct_summary = &by_id[&direct_child.id];
    assert!(!direct_summary.is_project_captain);
    assert_eq!(direct_summary.nested_workstream_count, 0);
    assert_eq!(direct_summary.nested_active_workstream_count, 0);
    assert!(direct_summary.delegation_id.is_none());
    assert!(direct_summary.delegation_status.is_none());

    let pc_summary = &by_id[&alpha_captain.id];
    assert!(pc_summary.is_project_captain);
    assert_eq!(pc_summary.project_name.as_deref(), Some("Alpha"));
    assert_eq!(pc_summary.nested_workstream_count, 2);
    assert_eq!(pc_summary.nested_active_workstream_count, 1);
    assert!(pc_summary.is_running);
    assert_eq!(pc_summary.state, CaptainWorkstreamState::Running);
    assert_eq!(pc_summary.delegation_id.as_deref(), Some("del-ws-list-1"));
    assert_eq!(
        pc_summary.delegation_status.as_deref(),
        Some(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    );

    // Verify camelCase JSON serialization matches frontend CaptainWorkstreamSummary contract.
    let serialized = serde_json::to_value(pc_summary).unwrap();
    assert_eq!(serialized["isProjectCaptain"], json!(true));
    assert_eq!(serialized["nestedActiveWorkstreamCount"], json!(1));
    assert_eq!(serialized["nestedWorkstreamCount"], json!(2));
    assert_eq!(serialized["delegationId"], json!("del-ws-list-1"));
    assert_eq!(serialized["delegationStatus"], json!("active"));

    // Verify /new rollover carries active delegations over to the new Workspace Captain.
    let next_workspace_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain #2".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    reparent_active_captain_workstreams(&db, &acp, &workspace_captain.id, &next_workspace_captain.id)
        .await
        .unwrap();

    let rolled_over = list_captain_workstreams(&db, &acp, &next_workspace_captain.id)
        .await
        .unwrap();
    assert!(
        rolled_over
            .iter()
            .any(|w| w.session_id == alpha_captain.id && w.is_project_captain),
        "active delegation should carry over on Workspace Captain rollover"
    );
}
