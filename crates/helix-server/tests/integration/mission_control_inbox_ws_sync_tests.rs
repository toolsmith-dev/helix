use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager, PendingPermission};
use helix_core::task_queue::{create_queued_task, CreateQueuedTaskInput, TASK_STATUS_NEEDS_REVIEW};
use helix_server::{build_router, ServerState};
use serde_json::{json, Value};
use sqlx::query;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_tungstenite::connect_async;

async fn rpc_call(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    command: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{base}/api/rpc/{command}"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "ws-sync-dev")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "RPC {command} failed ({status}): {text}"
    );
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

async fn collect_ws_events<S, E>(stream: &mut S, quiet_ms: u64) -> Vec<(String, Value)>
where
    S: futures::Stream<Item = Result<tokio_tungstenite::tungstenite::Message, E>> + Unpin,
    E: std::fmt::Debug,
{
    let mut out = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_millis(quiet_ms), stream.next()).await {
            Ok(Some(Ok(msg))) => {
                if let Ok(text) = msg.to_text() {
                    if let Ok(val) = serde_json::from_str::<Value>(text) {
                        if let Some(ev) = val.get("event").and_then(Value::as_str) {
                            let payload = val.get("payload").cloned().unwrap_or(Value::Null);
                            out.push((ev.to_string(), payload));
                        }
                    }
                }
            }
            _ => break,
        }
    }
    out
}

#[tokio::test]
async fn ws_broadcasts_live_sync_events_and_cancel_prompt_clears_ask_question() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let token = "test-mc-ws-sync-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "ws-sync-dev",
        "WS Sync Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "WS Sync Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "WS Sync Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let state = ServerState::with_shared(db.clone(), acp.clone());
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");
    let ws_url = format!("ws://{addr}/api/events?token={token}&deviceId=ws-sync-dev");
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // 1. Persisted unanswered ask_question + cancel_prompt RPC must clear it from Inbox and broadcast WS events.
    let q_json = json!({
        "toolCallId": "call_ws_q1",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({"questions": [{"question": "Deploy now?", "options": ["Yes", "No"]}]}).to_string()
    })
    .to_string();
    service::create_message(&db, session.id.clone(), "tool".to_string(), q_json, None)
        .await
        .unwrap();

    let inbox_before = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(
        inbox_before["actionNeeded"].as_array().unwrap().len(),
        1,
        "ask_question should appear in inbox before cancel_prompt"
    );

    let _ = collect_ws_events(&mut ws, 50).await;
    rpc_call(
        &client,
        &base,
        token,
        "cancel_prompt",
        json!({ "sessionId": session.id }),
    )
    .await;

    let cancel_evs = collect_ws_events(&mut ws, 200).await;
    assert!(
        cancel_evs.iter().any(|(ev, _)| ev == "inbox:updated"),
        "cancel_prompt clearing pending ask_question must broadcast inbox:updated, got {:?}",
        cancel_evs
    );
    assert!(
        cancel_evs
            .iter()
            .any(|(ev, _)| ev == "project:activity_updated"),
        "cancel_prompt clearing pending ask_question must broadcast project:activity_updated"
    );

    let inbox_after_cancel = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert!(
        inbox_after_cancel["actionNeeded"].as_array().unwrap().is_empty(),
        "cancel_prompt must clear pending ask_question from inbox"
    );

    // 2. Task queue needs_review -> retry_queued_task -> delete_queued_task WS broadcasts
    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "WS Task".to_string(),
            description: String::new(),
            prompt: "Do WS task".to_string(),
            priority: 1,
            execution_mode: "prompt".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();
    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&session.id)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    let _ = collect_ws_events(&mut ws, 50).await;
    rpc_call(
        &client,
        &base,
        token,
        "retry_queued_task",
        json!({ "id": task.id }),
    )
    .await;
    let retry_evs = collect_ws_events(&mut ws, 200).await;
    assert!(retry_evs.iter().any(|(ev, _)| ev == "task-queue-updated"));
    assert!(retry_evs.iter().any(|(ev, _)| ev == "inbox:updated"));
    assert!(retry_evs
        .iter()
        .any(|(ev, _)| ev == "project:activity_updated"));

    rpc_call(
        &client,
        &base,
        token,
        "delete_queued_task",
        json!({ "id": task.id }),
    )
    .await;
    let del_task_evs = collect_ws_events(&mut ws, 200).await;
    assert!(
        del_task_evs
            .iter()
            .any(|(ev, p)| ev == "task-queue-updated" && p["status"] == "deleted"),
        "delete_queued_task must broadcast task-queue-updated with status=deleted"
    );
    assert!(del_task_evs.iter().any(|(ev, _)| ev == "inbox:updated"));
    assert!(del_task_evs
        .iter()
        .any(|(ev, _)| ev == "project:activity_updated"));

    // 3. Project pause -> active WS broadcasts
    rpc_call(
        &client,
        &base,
        token,
        "set_project_lifecycle_status",
        json!({ "id": project.id, "lifecycleStatus": "paused" }),
    )
    .await;
    let pause_evs = collect_ws_events(&mut ws, 200).await;
    assert!(pause_evs.iter().any(|(ev, _)| ev == "inbox:updated"));
    assert!(pause_evs
        .iter()
        .any(|(ev, _)| ev == "project:activity_updated"));

    rpc_call(
        &client,
        &base,
        token,
        "set_project_lifecycle_status",
        json!({ "id": project.id, "lifecycleStatus": "active" }),
    )
    .await;
    let _ = collect_ws_events(&mut ws, 200).await;

    // 4. Snooze & unsnooze session WS broadcasts
    let snoozed_until = (Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
    rpc_call(
        &client,
        &base,
        token,
        "snooze_session",
        json!({ "sessionId": session.id, "snoozedUntil": snoozed_until }),
    )
    .await;
    let snooze_evs = collect_ws_events(&mut ws, 200).await;
    assert!(snooze_evs
        .iter()
        .any(|(ev, _)| ev == "session:snooze_updated"));
    assert!(snooze_evs.iter().any(|(ev, _)| ev == "inbox:updated"));

    rpc_call(
        &client,
        &base,
        token,
        "unsnooze_session",
        json!({ "sessionId": session.id }),
    )
    .await;
    let _ = collect_ws_events(&mut ws, 200).await;

    // 5. Delete session with pending permission -> clears everything & broadcasts WS events
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "req-ws-del".to_string(),
        PendingPermission {
            session_id: session.id.clone(),
            project_id: Some(project.id.clone()),
            tool_name: "run_command".to_string(),
            event_payload: json!({"requestId": "req-ws-del", "title": "Allow shell"}),
            created_at: Utc::now(),
            tx,
        },
    );
    rpc_call(
        &client,
        &base,
        token,
        "delete_session",
        json!({ "id": session.id }),
    )
    .await;
    let del_sess_evs = collect_ws_events(&mut ws, 200).await;
    assert!(del_sess_evs.iter().any(|(ev, _)| ev == "inbox:updated"));
    assert!(del_sess_evs
        .iter()
        .any(|(ev, _)| ev == "project:activity_updated"));

    let final_inbox = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert!(final_inbox["actionNeeded"].as_array().unwrap().is_empty());
    assert_eq!(final_inbox["totalBadgeCount"], 0);

    server.abort();
}
