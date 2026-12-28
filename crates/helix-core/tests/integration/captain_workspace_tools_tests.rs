use std::sync::Arc;

use serde_json::json;

use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::notifications::{create_notification, CreateNotificationInput};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker_nodes::{create_worker_node, UpsertWorkerNodeInput};

async fn create_linux_worker(db: &helix_core::db::Db) -> helix_core::worker_nodes::WorkerNode {
    let secret_store = SecretStore::ephemeral();
    let mut node = create_worker_node(
        db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Remote Worker".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://10.0.0.42:4177".to_string(),
            auth_token: Some("tok-linux".to_string()),
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker");
    sqlx::query("UPDATE worker_nodes SET os = 'linux' WHERE id = ?")
        .bind(&node.id)
        .execute(db)
        .await
        .expect("set os");
    node.os = Some("linux".to_string());
    node
}

#[tokio::test]
async fn captain_can_query_and_triage_inbox_and_notifications() {
    let db = init_memory_db().await.expect("init db");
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

    let target_sess = service::create_session(&db, None, "PR #59 Review".to_string(), None)
        .await
        .expect("create target session");

    let notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: None,
            session_id: Some(target_sess.id.clone()),
            kind: Some("agent".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Build failed on PR #59".to_string(),
            body: Some("Check CI logs".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .expect("create notification");

    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    let inbox_args = json!({});
    let inbox = call_workspace_tool(&ctx, "app_get_inbox", inbox_args.as_object().unwrap())
        .await
        .expect("app_get_inbox");
    assert_eq!(inbox["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(inbox["notifications"][0]["id"], notif.id);

    // Snooze + unsnooze
    let snooze_args = json!({
        "action": "snooze",
        "sessionId": target_sess.id,
        "snoozeMinutes": 30
    });
    let snoozed = call_workspace_tool(&ctx, "app_manage_inbox", snooze_args.as_object().unwrap())
        .await
        .expect("snooze");
    assert_eq!(snoozed["ok"], true);

    let unsnooze_args = json!({ "action": "unsnooze", "sessionId": target_sess.id });
    let unsnoozed =
        call_workspace_tool(&ctx, "app_manage_inbox", unsnooze_args.as_object().unwrap())
            .await
            .expect("unsnooze");
    assert_eq!(unsnoozed["ok"], true);

    // Mark notification read + dismiss
    let read_args = json!({ "action": "mark_notification_read", "notificationId": notif.id });
    let read_res = call_workspace_tool(&ctx, "app_manage_inbox", read_args.as_object().unwrap())
        .await
        .expect("mark read");
    assert_eq!(read_res["ok"], true);

    let dismiss_args = json!({ "action": "dismiss_all_notifications" });
    let dismiss_res =
        call_workspace_tool(&ctx, "app_manage_inbox", dismiss_args.as_object().unwrap())
            .await
            .expect("dismiss all");
    assert_eq!(dismiss_res["ok"], true);
}

#[tokio::test]
async fn captain_can_manage_automations_task_queue_presets_sessions_usage_and_sync() {
    let db = init_memory_db().await.expect("init db");
    let linux = create_linux_worker(&db).await;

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

    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. Automations CRUD with remote worker target
    let create_auto = json!({
        "action": "create",
        "name": "Nightly Linux CI Check",
        "prompt": "Run full test suite and report regressions",
        "cronExpression": "0 2 * * *",
        "executionMode": "teamwork",
        "targetNodeId": "Linux Remote Worker"
    });
    let created_auto =
        call_workspace_tool(&ctx, "app_manage_automation", create_auto.as_object().unwrap())
            .await
            .expect("create automation");
    let auto_id = created_auto["automation"]["id"].as_str().unwrap().to_string();
    assert_eq!(created_auto["automation"]["targetNodeId"], linux.id);
    assert_eq!(
        created_auto["automation"]["renderMarkdown"],
        true,
        "app_manage_automation (agent/MCP path) must flag prompts for markdown"
    );

    let list_auto_args = json!({ "automationId": auto_id });
    let listed_auto =
        call_workspace_tool(&ctx, "app_list_automations", list_auto_args.as_object().unwrap())
            .await
            .expect("list automations");
    assert_eq!(listed_auto["automations"].as_array().unwrap().len(), 1);

    let toggle_args = json!({ "action": "toggle", "automationId": auto_id, "enabled": false });
    let toggled =
        call_workspace_tool(&ctx, "app_manage_automation", toggle_args.as_object().unwrap())
            .await
            .expect("toggle automation");
    assert_eq!(toggled["automation"]["enabled"], false);

    let del_auto = json!({ "action": "delete", "automationId": auto_id });
    call_workspace_tool(&ctx, "app_manage_automation", del_auto.as_object().unwrap())
        .await
        .expect("delete automation");

    // 2. Task queue global pause / resume
    let pause_q = json!({ "action": "pause_all" });
    let pause_res =
        call_workspace_tool(&ctx, "app_manage_task_queue", pause_q.as_object().unwrap())
            .await
            .expect("pause queue");
    assert_eq!(pause_res["paused"], true);

    let resume_q = json!({ "action": "resume_all" });
    let resume_res =
        call_workspace_tool(&ctx, "app_manage_task_queue", resume_q.as_object().unwrap())
            .await
            .expect("resume queue");
    assert_eq!(resume_res["paused"], false);

    // 3. Session search, pin, tag, fork
    let s1 = service::create_session(&db, None, "OAuth Migration Plan".to_string(), None)
        .await
        .expect("s1");
    service::create_message(
        &db,
        s1.id.clone(),
        "user".to_string(),
        "Let's migrate OAuth PKCE flow cleanly.".to_string(),
        None,
    )
    .await
    .expect("msg");

    let search_args = json!({ "query": "OAuth" });
    let search_res =
        call_workspace_tool(&ctx, "app_search_sessions", search_args.as_object().unwrap())
            .await
            .expect("search sessions");
    assert!(!search_res["hits"].as_array().unwrap().is_empty());

    let pin_args = json!({ "action": "pin", "sessionId": s1.id });
    let pin_res = call_workspace_tool(&ctx, "app_manage_session", pin_args.as_object().unwrap())
        .await
        .expect("pin");
    assert_eq!(pin_res["pinned"], true);

    let tag_args = json!({ "action": "add_tag", "sessionId": s1.id, "tagName": "release-v2" });
    let tag_res = call_workspace_tool(&ctx, "app_manage_session", tag_args.as_object().unwrap())
        .await
        .expect("add_tag");
    assert_eq!(tag_res["tags"].as_array().unwrap().len(), 1);

    let fork_args = json!({ "action": "fork", "sessionId": s1.id });
    let fork_res = call_workspace_tool(&ctx, "app_manage_session", fork_args.as_object().unwrap())
        .await
        .expect("fork");
    assert!(fork_res["forkedSession"]["id"].as_str().is_some());

    // 4. Usage & Quotas
    let usage_args = json!({ "timeframe": "7d", "includeQuotas": false });
    let usage_res =
        call_workspace_tool(&ctx, "app_get_usage_and_quotas", usage_args.as_object().unwrap())
            .await
            .expect("usage");
    assert!(usage_res["usage"].is_object());

    // 5. Team Presets with per-role remote worker node
    let create_preset = json!({
        "action": "create",
        "name": "PR Fix + Linux QA",
        "roles": [
            { "role": "implementer", "label": "Implementer" },
            { "role": "linux_qa", "label": "Linux QA", "targetNodeId": "Linux Remote Worker" }
        ]
    });
    let preset_res = call_workspace_tool(
        &ctx,
        "app_manage_team_preset",
        create_preset.as_object().unwrap(),
    )
    .await
    .expect("create preset");
    let preset_id = preset_res["preset"]["id"].as_str().unwrap().to_string();

    let list_presets_args = json!({});
    let listed_presets = call_workspace_tool(
        &ctx,
        "app_list_team_presets",
        list_presets_args.as_object().unwrap(),
    )
    .await
    .expect("list presets");
    assert!(listed_presets["presets"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == preset_id));

    let del_preset = json!({ "action": "delete", "presetId": preset_id });
    call_workspace_tool(&ctx, "app_manage_team_preset", del_preset.as_object().unwrap())
        .await
        .expect("delete preset");

    // 6. Remote project sync mappings
    let sync_args = json!({ "action": "list_mappings" });
    let sync_res =
        call_workspace_tool(&ctx, "app_sync_project_worker", sync_args.as_object().unwrap())
            .await
            .expect("list_mappings");
    assert!(sync_res["mappings"].is_array());
}
