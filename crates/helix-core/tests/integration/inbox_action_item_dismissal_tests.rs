use std::sync::Arc;

use chrono::Utc;
use helix_core::activity::{
    clear_dismissed_inbox_action_items, dismiss_inbox_action_item, get_inbox_summary,
    get_project_activity_summary, list_acted_captain_cards, list_action_needed_items,
    list_dismissed_inbox_action_items, mark_captain_card_acted, restore_inbox_action_item,
    ActionNeededKind, ProjectHealthState, EVENT_CAPTAIN_CARD_ACTED, EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::app_control::workspace::{handle_get_inbox, handle_manage_inbox, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink};
use helix_core::notifications::{
    create_notification, dismiss_notification, get_notification, list_notifications,
    mark_notification_read, CreateNotificationInput, ListNotificationsFilter, EVENT_INBOX_UPDATED,
    EVENT_NOTIFICATION_UPDATED,
};
use helix_core::service::{self, AcpSessionManager, PendingPermission};
use helix_core::task_queue::{create_queued_task, CreateQueuedTaskInput, TASK_STATUS_NEEDS_REVIEW};
use serde_json::{json, Map, Value};
use sqlx::query;
use tokio::sync::oneshot;
use uuid::Uuid;

fn parse_hub_event(raw: &str) -> (String, Value) {
    let val: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let event = val
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = val.get("payload").cloned().unwrap_or(Value::Null);
    (event, payload)
}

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

fn json_map(val: Value) -> Map<String, Value> {
    match val {
        Value::Object(map) => map,
        _ => panic!("expected JSON object"),
    }
}

#[tokio::test]
async fn dismiss_action_item_persists_filters_inbox_and_emits_events() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Sync Inbox Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Captain Chat".to_string(), None)
        .await
        .unwrap();

    // 1. Pending permission
    let perm_req_id = format!("req-{}", Uuid::new_v4());
    let (tx, _rx_perm) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        perm_req_id.clone(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({
                "requestId": perm_req_id,
                "sessionId": sess.id,
                "title": "Allow run_shell",
                "options": [
                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                    { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                ]
            }),
            created_at: Utc::now(),
            tx,
        },
    );
    let perm_item_id = format!("perm:{}", perm_req_id);

    // 2. Pending question (ask_question tool message)
    let question_content = json!({
        "name": "ask_question",
        "status": "in_progress",
        "args": {
            "questions": [
                { "question": "Deploy to staging?" }
            ]
        }
    })
    .to_string();
    let question_msg = service::create_message(
        &db,
        sess.id.clone(),
        "tool".to_string(),
        question_content,
        None,
    )
    .await
    .unwrap();
    let question_item_id = format!("question:{}:{}", sess.id, question_msg.id);

    // 3. Task needing review
    let qt_input: CreateQueuedTaskInput = serde_json::from_value(json!({
        "projectId": proj.id,
        "title": "Verify PR diff",
        "prompt": "Review changes"
    }))
    .unwrap();
    let task = create_queued_task(&db, None, qt_input).await.unwrap();
    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();
    let task_item_id = format!("task_review:{}", task.id);

    // 4. Action-needed notification + 1 unread info notification
    let action_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("notify_user".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Need review sign-off".to_string(),
            body: Some("Ready to ship".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    let notif_item_id = format!("notif:{}", action_notif.id);

    let _info_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("completion".to_string()),
            urgency: Some("info".to_string()),
            title: "Background build finished".to_string(),
            body: Some("Green".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Baseline check
    let baseline = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(baseline.action_needed_count, 4);
    assert_eq!(baseline.action_needed.len(), 4);
    assert_eq!(baseline.total_badge_count, 5); // 4 action items + 1 unread info notification
    assert!(baseline.dismissed_action_item_ids.is_empty());

    let proj_baseline = get_project_activity_summary(&db, &acp, &proj.id)
        .await
        .unwrap();
    assert_eq!(proj_baseline.needs_attention_count, 4);
    assert_eq!(proj_baseline.health_state, ProjectHealthState::NeedsYou);

    // Drain any prior events
    while rx.try_recv().is_ok() {}

    // Empty item_id rejected
    assert!(
        dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), "   ")
            .await
            .is_err()
    );
    assert!(
        restore_inbox_action_item(&db, Some(&acp), Some(&sink), "")
            .await
            .is_err()
    );

    // Dismiss the pending question
    let dismissed = dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), &question_item_id)
        .await
        .unwrap();
    assert_eq!(dismissed, vec![question_item_id.clone()]);
    assert_eq!(
        list_dismissed_inbox_action_items(&db).await.unwrap(),
        vec![question_item_id.clone()]
    );

    // Verify inbox:updated and project:activity_updated events emitted
    let mut emitted_inbox_reasons = Vec::new();
    let mut saw_project_activity_event = false;
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_INBOX_UPDATED {
            if let Some(reason) = payload.get("reason").and_then(Value::as_str) {
                emitted_inbox_reasons.push(reason.to_string());
            }
        } else if event == EVENT_PROJECT_ACTIVITY_UPDATED {
            saw_project_activity_event = true;
        }
    }
    assert!(emitted_inbox_reasons.contains(&"action_item_dismissed".to_string()));
    assert!(saw_project_activity_event);

    // Verify get_inbox_summary + list_action_needed_items exclude dismissed item
    let after_one = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(after_one.action_needed_count, 3);
    assert_eq!(after_one.total_badge_count, 4);
    assert_eq!(after_one.dismissed_action_item_ids, vec![question_item_id.clone()]);
    assert!(!after_one
        .action_needed
        .iter()
        .any(|i| i.id == question_item_id));

    let list_filtered = list_action_needed_items(&db, &acp, Some(&proj.id))
        .await
        .unwrap();
    assert_eq!(list_filtered.len(), 3);
    assert!(!list_filtered.iter().any(|i| i.id == question_item_id));

    // Idempotent re-dismissal succeeds without duplicating
    let dismissed_again =
        dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), &question_item_id)
            .await
            .unwrap();
    assert_eq!(dismissed_again, vec![question_item_id.clone()]);

    // Dismiss the remaining 3 action items
    dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), &perm_item_id)
        .await
        .unwrap();
    dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), &task_item_id)
        .await
        .unwrap();
    dismiss_inbox_action_item(&db, Some(&acp), Some(&sink), &notif_item_id)
        .await
        .unwrap();

    let after_all = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(after_all.action_needed_count, 0);
    assert!(after_all.action_needed.is_empty());
    assert_eq!(after_all.total_badge_count, 1); // only unread info notification remains
    assert_eq!(after_all.dismissed_action_item_ids.len(), 4);

    let proj_after_all = get_project_activity_summary(&db, &acp, &proj.id)
        .await
        .unwrap();
    assert_eq!(proj_after_all.needs_attention_count, 0);
    assert_eq!(proj_after_all.pending_permissions_count, 0);
    assert_eq!(proj_after_all.needs_review_tasks_count, 0);
    assert_eq!(proj_after_all.pending_questions_count, 0);
    assert_eq!(proj_after_all.action_notifications_count, 0);
    assert_eq!(proj_after_all.health_state, ProjectHealthState::Idle);

    // Drain events before restore
    while rx.try_recv().is_ok() {}

    // Restore the pending question
    let after_restore_ids =
        restore_inbox_action_item(&db, Some(&acp), Some(&sink), &question_item_id)
            .await
            .unwrap();
    assert_eq!(after_restore_ids.len(), 3);
    assert!(!after_restore_ids.contains(&question_item_id));

    let mut restore_reasons = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_INBOX_UPDATED {
            if let Some(reason) = payload.get("reason").and_then(Value::as_str) {
                restore_reasons.push(reason.to_string());
            }
        }
    }
    assert!(restore_reasons.contains(&"action_item_restored".to_string()));

    let after_restore = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(after_restore.action_needed_count, 1);
    assert_eq!(after_restore.total_badge_count, 2);
    assert_eq!(after_restore.action_needed[0].id, question_item_id);
    assert_eq!(
        after_restore.action_needed[0].kind,
        ActionNeededKind::PendingQuestion
    );

    // Clear all remaining dismissals
    while rx.try_recv().is_ok() {}
    let cleared = clear_dismissed_inbox_action_items(&db, Some(&acp), Some(&sink))
        .await
        .unwrap();
    assert_eq!(cleared, 3);

    let mut clear_reasons = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_INBOX_UPDATED {
            if let Some(reason) = payload.get("reason").and_then(Value::as_str) {
                clear_reasons.push(reason.to_string());
            }
        }
    }
    assert!(clear_reasons.contains(&"action_items_dismissals_cleared".to_string()));

    let restored_all = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(restored_all.action_needed_count, 4);
    assert_eq!(restored_all.total_badge_count, 5);
    assert!(restored_all.dismissed_action_item_ids.is_empty());
}

#[tokio::test]
async fn app_control_inbox_tools_reflect_and_manage_dismissed_action_items() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let app_control = AppControlManager::default();
    let hub = Arc::new(EventHub::with_default_capacity());
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Captain Inbox Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Worker".to_string(), None)
        .await
        .unwrap();

    let question_content = json!({
        "name": "ask_question",
        "status": "in_progress",
        "args": { "questions": [{ "question": "Proceed with refactor?" }] }
    })
    .to_string();
    let question_msg = service::create_message(
        &db,
        sess.id.clone(),
        "tool".to_string(),
        question_content,
        None,
    )
    .await
    .unwrap();
    let item_id = format!("question:{}:{}", sess.id, question_msg.id);

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: Some(&sess.id),
    };

    // app_get_inbox sees the question initially
    let initial = handle_get_inbox(&ctx, &json_map(json!({}))).await.unwrap();
    assert_eq!(initial["summary"]["actionNeededCount"], 1);
    assert_eq!(initial["actionNeededItems"].as_array().unwrap().len(), 1);
    assert_eq!(
        initial["summary"]["dismissedActionItemIds"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // Dismiss via app_manage_inbox
    let dismiss_res = handle_manage_inbox(
        &ctx,
        &json_map(json!({
            "action": "dismiss_action_item",
            "itemId": item_id,
        })),
    )
    .await
    .unwrap();
    assert_eq!(dismiss_res["ok"], true);
    assert_eq!(dismiss_res["dismissedActionItemIds"], json!([item_id]));

    // app_get_inbox now excludes the dismissed item and reports dismissedActionItemIds
    let after_dismiss = handle_get_inbox(&ctx, &json_map(json!({}))).await.unwrap();
    assert_eq!(after_dismiss["summary"]["actionNeededCount"], 0);
    assert_eq!(after_dismiss["summary"]["totalBadgeCount"], 0);
    assert!(after_dismiss["actionNeededItems"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        after_dismiss["summary"]["dismissedActionItemIds"],
        json!([item_id])
    );

    // Restore via app_manage_inbox
    let restore_res = handle_manage_inbox(
        &ctx,
        &json_map(json!({
            "action": "restore_action_item",
            "itemId": item_id,
        })),
    )
    .await
    .unwrap();
    assert_eq!(restore_res["ok"], true);
    assert_eq!(restore_res["dismissedActionItemIds"], json!([]));

    let after_restore = handle_get_inbox(&ctx, &json_map(json!({}))).await.unwrap();
    assert_eq!(after_restore["summary"]["actionNeededCount"], 1);

    // Dismiss again, then clear via app_manage_inbox
    handle_manage_inbox(
        &ctx,
        &json_map(json!({
            "action": "dismiss_action_item",
            "itemId": item_id,
        })),
    )
    .await
    .unwrap();
    let clear_res = handle_manage_inbox(
        &ctx,
        &json_map(json!({
            "action": "clear_dismissed_action_items",
        })),
    )
    .await
    .unwrap();
    assert_eq!(clear_res["ok"], true);
    assert_eq!(clear_res["clearedCount"], 1);

    let after_clear = handle_get_inbox(&ctx, &json_map(json!({}))).await.unwrap();
    assert_eq!(after_clear["summary"]["actionNeededCount"], 1);
}

#[tokio::test]
async fn dismiss_inbox_action_item_for_notif_updates_notifications_table_and_restore_recovers() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Notif Sync Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Captain".to_string(), None)
        .await
        .unwrap();

    let info_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("info".to_string()),
            title: "Build completed".to_string(),
            body: Some("All checks passed".to_string()),
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess.id,
                    "messageId": "msg-info-notif-1"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();

    let action_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "PR #901 ready".to_string(),
            body: Some("Merge now?".to_string()),
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess.id,
                    "messageId": "msg-action-notif-1"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();

    while rx.try_recv().is_ok() {}

    // Dismissing "notif:<id>" updates both dismissed_inbox_action_items and notifications table
    dismiss_inbox_action_item(
        &db,
        Some(&acp),
        Some(&sink),
        &format!("notif:{}", info_notif.id),
    )
    .await
    .unwrap();
    dismiss_inbox_action_item(
        &db,
        Some(&acp),
        Some(&sink),
        &format!("notif:{}", action_notif.id),
    )
    .await
    .unwrap();

    let updated_info = get_notification(&db, &info_notif.id).await.unwrap();
    assert!(updated_info.dismissed_at.is_some());
    assert!(updated_info.read_at.is_some());

    let updated_action = get_notification(&db, &action_notif.id).await.unwrap();
    assert!(updated_action.dismissed_at.is_some());
    assert!(updated_action.read_at.is_some());

    // Active list_notifications excludes both dismissed notifications
    let active_notifs = list_notifications(
        &db,
        ListNotificationsFilter {
            include_dismissed: Some(false),
            include_snoozed: Some(true),
            session_id: Some(sess.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(active_notifs.is_empty());

    // notification:updated events were emitted for the synced dismissals
    let mut updated_notif_ids = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_NOTIFICATION_UPDATED {
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                updated_notif_ids.push(id.to_string());
            }
        }
    }
    assert!(updated_notif_ids.contains(&info_notif.id));
    assert!(updated_notif_ids.contains(&action_notif.id));

    // Both linked Captain cards were also recorded in captain_acted_cards
    let acted = list_acted_captain_cards(&db, Some(&sess.id)).await.unwrap();
    let acted_msg_ids: Vec<&str> = acted.iter().map(|r| r.message_id.as_str()).collect();
    assert!(acted_msg_ids.contains(&"msg-info-notif-1"));
    assert!(acted_msg_ids.contains(&"msg-action-notif-1"));

    // While dismissed, get_inbox_summary excludes the action_needed milestone notification
    let summary_dismissed = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_dismissed.action_needed_count, 0);

    // Restoring "notif:<id>" clears dismissed_at, deletes the linked captain_acted_cards row,
    // emits notification:updated, and restores the item to get_inbox_summary
    while rx.try_recv().is_ok() {}
    restore_inbox_action_item(
        &db,
        Some(&acp),
        Some(&sink),
        &format!("notif:{}", action_notif.id),
    )
    .await
    .unwrap();
    let restored_action = get_notification(&db, &action_notif.id).await.unwrap();
    assert!(restored_action.dismissed_at.is_none());

    let acted_after_restore = list_acted_captain_cards(&db, Some(&sess.id)).await.unwrap();
    let acted_ids_after_restore: Vec<&str> = acted_after_restore
        .iter()
        .map(|r| r.message_id.as_str())
        .collect();
    assert!(!acted_ids_after_restore.contains(&"msg-action-notif-1"));
    assert!(acted_ids_after_restore.contains(&"msg-info-notif-1"));

    let summary_restored = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_restored.action_needed_count, 1);
    assert_eq!(
        summary_restored.action_needed[0].id,
        format!("notif:{}", action_notif.id)
    );

    let mut restored_notif_events = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_NOTIFICATION_UPDATED {
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                restored_notif_events.push(id.to_string());
            }
        }
    }
    assert!(restored_notif_events.contains(&action_notif.id));

    // Re-dismiss action_notif, then clear_dismissed_inbox_action_items restores BOTH
    // notifications and clears BOTH captain_acted_cards entries cleanly
    dismiss_inbox_action_item(
        &db,
        Some(&acp),
        Some(&sink),
        &format!("notif:{}", action_notif.id),
    )
    .await
    .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    while rx.try_recv().is_ok() {}
    let cleared = clear_dismissed_inbox_action_items(&db, Some(&acp), Some(&sink))
        .await
        .unwrap();
    assert_eq!(cleared, 2);

    assert!(get_notification(&db, &info_notif.id)
        .await
        .unwrap()
        .dismissed_at
        .is_none());
    assert!(get_notification(&db, &action_notif.id)
        .await
        .unwrap()
        .dismissed_at
        .is_none());
    assert!(list_acted_captain_cards(&db, Some(&sess.id))
        .await
        .unwrap()
        .is_empty());

    let summary_after_clear = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_after_clear.action_needed_count, 1);
    assert_eq!(
        summary_after_clear.action_needed[0].id,
        format!("notif:{}", action_notif.id)
    );

    let mut cleared_notif_events = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_NOTIFICATION_UPDATED {
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                cleared_notif_events.push(id.to_string());
            }
        }
    }
    assert!(cleared_notif_events.contains(&info_notif.id));
    assert!(cleared_notif_events.contains(&action_notif.id));
}

#[tokio::test]
async fn captain_acted_cards_persist_sync_linked_notifications_and_hydrate_across_sessions() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Captain Cross-Device Sync").await;
    let sess_a = service::create_session(&db, Some(proj.id.clone()), "Captain A".to_string(), None)
        .await
        .unwrap();
    let sess_b = service::create_session(&db, Some(proj.id.clone()), "Captain B".to_string(), None)
        .await
        .unwrap();

    // Validation rejects empty IDs
    assert!(
        mark_captain_card_acted(&db, Some(&acp), Some(&sink), "  ", "m-1", None)
            .await
            .is_err()
    );
    assert!(
        mark_captain_card_acted(&db, Some(&acp), Some(&sink), &sess_a.id, "", None)
            .await
            .is_err()
    );

    // Create an open notification linked to msg-a-1
    let linked_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess_a.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "PR #905 ready".to_string(),
            body: Some("Ready to ship".to_string()),
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess_a.id,
                    "messageId": "msg-a-1"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();

    while rx.try_recv().is_ok() {}

    // Acting on msg-a-1 persists actedAt + selectedLabel, dismisses linked notification, and emits events
    let rec1 = mark_captain_card_acted(
        &db,
        Some(&acp),
        Some(&sink),
        &sess_a.id,
        "msg-a-1",
        Some("Approve & merge"),
    )
    .await
    .unwrap();
    assert_eq!(rec1.session_id, sess_a.id);
    assert_eq!(rec1.message_id, "msg-a-1");
    assert_eq!(rec1.selected_label.as_deref(), Some("Approve & merge"));
    assert!(rec1.acted_at > 0);

    // Re-marking with None preserves existing selected_label
    let rec1_again = mark_captain_card_acted(
        &db,
        Some(&acp),
        Some(&sink),
        &sess_a.id,
        "msg-a-1",
        None,
    )
    .await
    .unwrap();
    assert_eq!(rec1_again.selected_label.as_deref(), Some("Approve & merge"));

    // Linked notification is automatically dismissed in SQLite and excluded from inbox summary
    let refreshed_notif = get_notification(&db, &linked_notif.id).await.unwrap();
    assert!(refreshed_notif.dismissed_at.is_some());
    assert!(refreshed_notif.read_at.is_some());
    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 0);

    // Verify captain-card-acted and inbox:updated events were broadcast
    let mut saw_card_acted = false;
    let mut saw_inbox_updated = false;
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_CAPTAIN_CARD_ACTED
            && payload.get("messageId").and_then(Value::as_str) == Some("msg-a-1")
            && payload.get("selectedLabel").and_then(Value::as_str) == Some("Approve & merge")
        {
            saw_card_acted = true;
        }
        if event == EVENT_INBOX_UPDATED
            && payload.get("reason").and_then(Value::as_str) == Some("captain_card_acted")
        {
            saw_inbox_updated = true;
        }
    }
    assert!(saw_card_acted, "expected captain-card-acted event");
    assert!(saw_inbox_updated, "expected inbox:updated event");

    // Marking an info notification read records captain_acted_cards;
    // marking an action_needed notification read does NOT until dismissed.
    let info_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess_b.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("info".to_string()),
            title: "FYI update".to_string(),
            body: None,
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess_b.id,
                    "messageId": "msg-b-info"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();
    let action_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess_b.id.clone()),
            kind: Some("captain_milestone".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Needs approval".to_string(),
            body: None,
            action_payload_json: Some(
                json!({
                    "captainSessionId": sess_b.id,
                    "messageId": "msg-b-action"
                })
                .to_string(),
            ),
        },
    )
    .await
    .unwrap();

    mark_notification_read(&db, Some(&sink), &info_notif.id)
        .await
        .unwrap();
    mark_notification_read(&db, Some(&sink), &action_notif.id)
        .await
        .unwrap();

    let sess_b_acted_before = list_acted_captain_cards(&db, Some(&sess_b.id))
        .await
        .unwrap();
    assert_eq!(sess_b_acted_before.len(), 1);
    assert_eq!(sess_b_acted_before[0].message_id, "msg-b-info");

    dismiss_notification(&db, Some(&acp), Some(&sink), &action_notif.id)
        .await
        .unwrap();
    let sess_b_acted_after = list_acted_captain_cards(&db, Some(&sess_b.id))
        .await
        .unwrap();
    assert_eq!(sess_b_acted_after.len(), 2);

    // Global list_acted_captain_cards(None) returns records across both sessions
    let all_acted = list_acted_captain_cards(&db, None).await.unwrap();
    assert_eq!(all_acted.len(), 3);

    // Deleting sess_a cleans up its captain_acted_cards rows without leaving orphans
    // while preserving sess_b's records
    service::delete_session(&db, &acp, sess_a.id.clone())
        .await
        .unwrap();
    assert!(list_acted_captain_cards(&db, Some(&sess_a.id))
        .await
        .unwrap()
        .is_empty());
    let remaining_acted = list_acted_captain_cards(&db, None).await.unwrap();
    assert_eq!(remaining_acted.len(), 2);
    assert!(remaining_acted.iter().all(|r| r.session_id == sess_b.id));
}
