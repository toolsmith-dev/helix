use std::sync::Arc;

use chrono::{Duration as ChronoDuration, Utc};
use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager, PendingPermission};
use helix_server::{build_router, ServerState};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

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
        .header("X-Helix-Device-Id", "test-dev")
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

#[tokio::test]
async fn rpc_notifications_inbox_snooze_and_inline_resolution_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let token = "test-phase2-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let proj = service::create_project(
        &db,
        "Inbox RPC Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "RPC Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    let (perm_tx, perm_rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "rpc-perm-1".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "write_file".to_string(),
            event_payload: json!({
                "requestId": "rpc-perm-1",
                "sessionId": sess.id,
                "title": "Write config.toml",
                "toolName": "write_file",
                "options": [
                    { "optionId": "allow_once_opt", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "deny_opt", "name": "Deny", "kind": "reject_once" }
                ]
            }),
            created_at: chrono::Utc::now(),
            tx: perm_tx,
        },
    );

    let state = ServerState::with_shared(db, Arc::clone(&acp));
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. Create action_needed notification
    let created = rpc_call(
        &client,
        &base,
        token,
        "create_notification",
        json!({
            "input": {
                "projectId": proj.id,
                "sessionId": sess.id,
                "urgency": "action_needed",
                "title": "Review PR draft",
                "body": "Please check the changelog section"
            }
        }),
    )
    .await;
    let notif_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["urgency"], "action_needed");

    // 2. List notifications & get inbox summary
    let listed = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "filter": { "unreadOnly": true } }),
    )
    .await;
    assert_eq!(listed.as_array().unwrap().len(), 1);

    let inbox = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox["actionNeededCount"], 2); // pending permission + action_needed notification
    assert_eq!(inbox["unreadNotificationsCount"], 1);

    // 3. Resolve permission inline via resolve_permission_action
    rpc_call(
        &client,
        &base,
        token,
        "resolve_permission_action",
        json!({ "requestId": "rpc-perm-1", "decision": "allow_once" }),
    )
    .await;
    assert_eq!(perm_rx.await.unwrap().as_deref(), Some("allow_once_opt"));

    // 4. Snooze session -> action_needed notification hidden
    let snoozed_until = (Utc::now() + ChronoDuration::hours(1)).to_rfc3339();
    let snoozed = rpc_call(
        &client,
        &base,
        token,
        "snooze_session",
        json!({ "sessionId": sess.id, "snoozedUntil": snoozed_until }),
    )
    .await;
    assert!(snoozed["snoozed_until"].is_string());

    let inbox_snoozed = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_snoozed["actionNeededCount"], 0);
    assert_eq!(inbox_snoozed["snoozedSessionsCount"], 1);

    // 5. Unsnooze session -> notification resurfaces
    let unsnoozed = rpc_call(
        &client,
        &base,
        token,
        "unsnooze_session",
        json!({ "sessionId": sess.id }),
    )
    .await;
    assert!(unsnoozed["snoozed_until"].is_null());

    let action_items = rpc_call(
        &client,
        &base,
        token,
        "list_action_needed_items",
        json!({ "projectId": proj.id }),
    )
    .await;
    assert_eq!(action_items.as_array().unwrap().len(), 1);

    // 6. Mark read + dismiss notification
    let read_notif = rpc_call(
        &client,
        &base,
        token,
        "mark_notification_read",
        json!({ "id": notif_id }),
    )
    .await;
    assert!(read_notif["readAt"].is_string());

    let dismissed_notif = rpc_call(
        &client,
        &base,
        token,
        "dismiss_notification",
        json!({ "id": notif_id }),
    )
    .await;
    assert!(dismissed_notif["dismissedAt"].is_string());

    let inbox_final = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_final["actionNeededCount"], 0);
    assert_eq!(inbox_final["unreadNotificationsCount"], 0);

    server.abort();
}

async fn rpc_call_raw(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    command: &str,
    args: Value,
) -> (reqwest::StatusCode, String) {
    let resp = client
        .post(format!("{base}/api/rpc/{command}"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-dev")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    (status, text)
}

#[tokio::test]
async fn rpc_edge_cases_snooze_validation_bulk_actions_inline_answer_reply_and_cleanup() {
    let db = init_memory_db().await.unwrap();
    let token = "test-edge-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let proj = service::create_project(
        &db,
        "Edge RPC Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Edge Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db.clone(), Arc::clone(&acp));
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. snooze_session rejects past and invalid timestamps
    let past_ts = (Utc::now() - ChronoDuration::minutes(10)).to_rfc3339();
    let (status_past, body_past) = rpc_call_raw(
        &client,
        &base,
        token,
        "snooze_session",
        json!({ "sessionId": sess.id, "snoozedUntil": past_ts }),
    )
    .await;
    assert!(!status_past.is_success(), "Expected error for past snooze: {body_past}");

    let (status_invalid, _) = rpc_call_raw(
        &client,
        &base,
        token,
        "snooze_session",
        json!({ "sessionId": sess.id, "snoozedUntil": "not-a-timestamp" }),
    )
    .await;
    assert!(!status_invalid.is_success());

    // 2. list_notifications rejects invalid urgency
    let (status_bad_urg, _) = rpc_call_raw(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "filter": { "urgency": "bogus" } }),
    )
    .await;
    assert!(!status_bad_urg.is_success());

    // 3. Create notification, snooze session -> list_notifications excludes snoozed by default,
    //    includes with includeSnoozed=true, and bulk mark/dismiss skip snoozed notifications
    let notif = rpc_call(
        &client,
        &base,
        token,
        "create_notification",
        json!({
            "input": {
                "projectId": proj.id,
                "sessionId": sess.id,
                "urgency": "action_needed",
                "title": "Snoozed ping",
                "body": "Waiting"
            }
        }),
    )
    .await;
    let notif_id = notif["id"].as_str().unwrap().to_string();

    let future_ts = (Utc::now() + ChronoDuration::hours(2)).to_rfc3339();
    rpc_call(
        &client,
        &base,
        token,
        "snooze_session",
        json!({ "sessionId": sess.id, "snoozedUntil": future_ts }),
    )
    .await;

    let default_list = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "filter": { "unreadOnly": true } }),
    )
    .await;
    assert_eq!(default_list.as_array().unwrap().len(), 0);

    let snoozed_list = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "filter": { "unreadOnly": true, "includeSnoozed": true } }),
    )
    .await;
    assert_eq!(snoozed_list.as_array().unwrap().len(), 1);

    let marked = rpc_call(&client, &base, token, "mark_all_notifications_read", json!({})).await;
    assert_eq!(marked, 0);
    let dismissed = rpc_call(&client, &base, token, "dismiss_all_notifications", json!({})).await;
    assert_eq!(dismissed, 0);

    // 4. reply_to_notification unsnoozes the session and dismisses the notification
    let reply_res = rpc_call(
        &client,
        &base,
        token,
        "reply_to_notification",
        json!({ "notificationId": notif_id, "message": "Approved!" }),
    )
    .await;
    assert_eq!(reply_res["sessionId"], sess.id);
    assert!(reply_res["notification"]["dismissedAt"].is_string());

    let inbox_after_reply = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_after_reply["snoozedSessionsCount"], 0);
    assert_eq!(inbox_after_reply["actionNeededCount"], 0);

    // 5. answer_session_question answers a pending ask_question and clears it
    let ask_payload = json!({
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({
            "questions": [{
                "question": "Deploy to staging?",
                "options": ["Yes", "No"]
            }]
        }).to_string()
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), ask_payload, None)
        .await
        .unwrap();

    let inbox_with_q = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_with_q["actionNeededCount"], 1);

    let ans_res = rpc_call(
        &client,
        &base,
        token,
        "answer_session_question",
        json!({ "sessionId": sess.id, "answer": "Yes" }),
    )
    .await;
    assert_eq!(ans_res["answered"], true);

    let inbox_after_ans = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_after_ans["actionNeededCount"], 0);

    // 6. delete_session cleans up pending permission and action_needed notification
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "rpc-del-perm".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: None,
            tool_name: "run_shell".to_string(),
            event_payload: json!({ "requestId": "rpc-del-perm" }),
            created_at: Utc::now(),
            tx,
        },
    );
    rpc_call(
        &client,
        &base,
        token,
        "create_notification",
        json!({
            "input": {
                "projectId": proj.id,
                "sessionId": sess.id,
                "urgency": "action_needed",
                "title": "Before delete"
            }
        }),
    )
    .await;

    rpc_call(
        &client,
        &base,
        token,
        "delete_session",
        json!({ "id": sess.id }),
    )
    .await;

    let inbox_after_del = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_after_del["actionNeededCount"], 0);
    assert_eq!(inbox_after_del["unreadNotificationsCount"], 0);

    server.abort();
}

#[tokio::test]
async fn rpc_dismiss_restore_and_clear_inbox_action_items_sync() {
    let db = init_memory_db().await.unwrap();
    let token = "test-dismiss-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let proj = service::create_project(
        &db,
        "Dismiss Sync Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Sync Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let question_msg = service::create_message(
        &db,
        sess.id.clone(),
        "tool".to_string(),
        json!({
            "name": "ask_question",
            "status": "in_progress",
            "args": { "questions": [{ "question": "Ship release?" }] }
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();
    let item_id = format!("question:{}:{}", sess.id, question_msg.id);

    let acp = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db, Arc::clone(&acp));
    let mut rx = state.events_tx.subscribe();
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // Baseline inbox sees the pending question
    let initial = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(initial["actionNeededCount"], 1);
    assert_eq!(initial["totalBadgeCount"], 1);
    assert_eq!(initial["dismissedActionItemIds"], json!([]));

    // Dismiss via HTTP RPC
    let dismissed_ids = rpc_call(
        &client,
        &base,
        token,
        "dismiss_inbox_action_item",
        json!({ "itemId": item_id }),
    )
    .await;
    assert_eq!(dismissed_ids, json!([item_id]));

    // Verify inbox:updated broadcast reached event_hub
    let mut saw_inbox_updated = false;
    while let Ok(raw) = rx.try_recv() {
        let val: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        if val.get("event").and_then(Value::as_str) == Some("inbox:updated") {
            saw_inbox_updated = true;
        }
    }
    assert!(saw_inbox_updated, "expected inbox:updated broadcast");

    // Verify list_dismissed_inbox_action_items and get_inbox_summary
    let listed = rpc_call(
        &client,
        &base,
        token,
        "list_dismissed_inbox_action_items",
        json!({}),
    )
    .await;
    assert_eq!(listed, json!([item_id]));

    let after_dismiss = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(after_dismiss["actionNeededCount"], 0);
    assert_eq!(after_dismiss["totalBadgeCount"], 0);
    assert_eq!(after_dismiss["dismissedActionItemIds"], json!([item_id]));

    // Restore via HTTP RPC
    let after_restore_ids = rpc_call(
        &client,
        &base,
        token,
        "restore_inbox_action_item",
        json!({ "itemId": item_id }),
    )
    .await;
    assert_eq!(after_restore_ids, json!([]));

    let after_restore = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(after_restore["actionNeededCount"], 1);
    assert_eq!(after_restore["totalBadgeCount"], 1);

    // Dismiss again and clear
    rpc_call(
        &client,
        &base,
        token,
        "dismiss_inbox_action_item",
        json!({ "itemId": item_id }),
    )
    .await;
    let cleared = rpc_call(
        &client,
        &base,
        token,
        "clear_dismissed_inbox_action_items",
        json!({}),
    )
    .await;
    assert_eq!(cleared, json!(1));

    let after_clear = rpc_call(&client, &base, token, "get_inbox_summary", json!({})).await;
    assert_eq!(after_clear["actionNeededCount"], 1);
    assert_eq!(after_clear["dismissedActionItemIds"], json!([]));

    server.abort();
}

#[tokio::test]
async fn captain_acted_cards_and_notif_dismissal_sync_over_http_rpc() {
    let db = init_memory_db().await.unwrap();
    let token = "test-rpc-captain-acted-sync";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Mobile Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let proj = service::create_project(
        &db,
        "Mobile Sync Project".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(&db, Some(proj.id.clone()), "Captain".to_string(), None)
        .await
        .unwrap();

    let notif = helix_core::notifications::create_notification(
        &db,
        None,
        helix_core::notifications::CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "PR #888 ready".to_string(),
            body: Some("Ready to merge".to_string()),
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess.id,
                    "messageId": "msg-rpc-888"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db, Arc::clone(&acp));
    let mut rx = state.events_tx.subscribe();
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // Initially empty
    let initial = rpc_call(
        &client,
        &base,
        token,
        "list_acted_captain_cards",
        json!({ "sessionId": sess.id }),
    )
    .await;
    assert_eq!(initial, json!([]));

    // Desktop marks Captain card acted via HTTP RPC
    let marked = rpc_call(
        &client,
        &base,
        token,
        "mark_captain_card_acted",
        json!({
            "sessionId": sess.id,
            "messageId": "msg-rpc-888",
            "selectedLabel": "Approve & merge"
        }),
    )
    .await;
    assert_eq!(marked["sessionId"], sess.id);
    assert_eq!(marked["messageId"], "msg-rpc-888");
    assert_eq!(marked["selectedLabel"], "Approve & merge");

    // Verify captain-card-acted WebSocket event broadcast
    let mut saw_card_acted = false;
    while let Ok(raw) = rx.try_recv() {
        let val: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        if val.get("event").and_then(Value::as_str) == Some("captain-card-acted")
            && val["payload"]["messageId"] == "msg-rpc-888"
        {
            saw_card_acted = true;
        }
    }
    assert!(saw_card_acted, "expected captain-card-acted broadcast");

    // Mobile queries list_acted_captain_cards (both session-scoped and global) and sees the acted card
    let session_list = rpc_call(
        &client,
        &base,
        token,
        "list_acted_captain_cards",
        json!({ "sessionId": sess.id }),
    )
    .await;
    assert_eq!(session_list.as_array().unwrap().len(), 1);
    assert_eq!(session_list[0]["messageId"], "msg-rpc-888");
    assert_eq!(session_list[0]["selectedLabel"], "Approve & merge");

    let global_list = rpc_call(
        &client,
        &base,
        token,
        "list_acted_captain_cards",
        json!({}),
    )
    .await;
    assert_eq!(global_list.as_array().unwrap().len(), 1);

    // Linked notification was dismissed automatically
    let active_notifs = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "sessionId": sess.id, "includeDismissed": false }),
    )
    .await;
    assert_eq!(active_notifs, json!([]));

    // Also verify dismiss_inbox_action_item("notif:<id>") over RPC marks the underlying notification dismissed
    let notif2 = rpc_call(
        &client,
        &base,
        token,
        "create_notification",
        json!({
            "input": {
                "projectId": proj.id,
                "sessionId": sess.id,
                "kind": "captain_milestone",
                "urgency": "info",
                "title": "Build green",
                "body": "OK"
            }
        }),
    )
    .await;
    let notif2_id = notif2["id"].as_str().unwrap().to_string();
    assert_ne!(notif2_id, notif.id);

    rpc_call(
        &client,
        &base,
        token,
        "dismiss_inbox_action_item",
        json!({ "itemId": format!("notif:{notif2_id}") }),
    )
    .await;

    let active_after_dismiss = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "sessionId": sess.id, "includeDismissed": false }),
    )
    .await;
    assert_eq!(active_after_dismiss, json!([]));

    server.abort();
}
