use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{create_project, create_session, AcpSessionManager};
use helix_core::source_control::{
    upsert_project_source_control, upsert_session_source_control_link, SourceControlProviderKind,
};
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String, helix_core::db::Db) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [11u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db.clone(), acp_manager);
    let code = state.auth.generate_pairing_code().await.code;

    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let base_url = format!("http://{}", addr);
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "issue-rpc-test-device",
            "deviceName": "IssueRpcTest"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, db)
}

async fn rpc_raw(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> (reqwest::StatusCode, Value) {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "issue-rpc-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
async fn issue_filter_preferences_and_aggregation_rpc_round_trip() {
    let (base_url, token, _db) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Initial view state is null and presets list is empty
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_issue_view_state",
        json!({ "scopeKey": "inbox" }),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    assert!(body.is_null());

    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_issue_filter_presets",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    assert_eq!(body.as_array().unwrap().len(), 0);

    // 2. Create preset
    let (status, created) = rpc_raw(
        &client,
        &base_url,
        &token,
        "create_issue_filter_preset",
        json!({
            "name": "My Bugs",
            "filters": {
                "queue": "assigned_to_me",
                "stateFilter": "open",
                "projectFilter": "all",
                "providerFilter": "github",
                "assigneeFilter": "me",
                "authorFilter": "all",
                "labelFilter": "bug",
                "typeFilter": "Bug",
                "search": "timeout",
                "sortMode": "updated",
                "groupMode": "project",
                "density": "compact"
            }
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        created
    );
    let preset_id = created["id"].as_str().expect("preset id").to_string();
    assert_eq!(created["name"], "My Bugs");
    assert_eq!(created["filters"]["queue"], "assigned_to_me");
    assert_eq!(created["filters"]["providerFilter"], "github");
    assert_eq!(created["filters"]["typeFilter"], "Bug");
    assert_eq!(created["filters"]["density"], "compact");

    // 3. Duplicate preset name rejected (case-insensitive)
    let (status, dup_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "create_issue_filter_preset",
        json!({
            "name": "my bugs",
            "filters": {}
        }),
    )
    .await;
    assert!(!status.is_success());
    assert!(dup_body["error"]
        .as_str()
        .unwrap_or("")
        .contains("already exists"));

    // 4. Update preset
    let (status, updated) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_issue_filter_preset",
        json!({
            "id": preset_id,
            "name": "Urgent Triage",
            "filters": {
                "queue": "unassigned",
                "stateFilter": "open",
                "density": "comfortable"
            }
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        updated
    );
    assert_eq!(updated["name"], "Urgent Triage");
    assert_eq!(updated["filters"]["queue"], "unassigned");

    // 5. Save & load view state referencing the preset
    let (status, saved_state) = rpc_raw(
        &client,
        &base_url,
        &token,
        "save_issue_view_state",
        json!({
            "scopeKey": "inbox",
            "filters": {
                "queue": "unassigned",
                "groupMode": "state"
            },
            "activePresetId": preset_id
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        saved_state
    );
    assert_eq!(saved_state["activePresetId"], preset_id);
    assert_eq!(saved_state["filters"]["groupMode"], "state");

    // 6. Delete preset -> activePresetId cleared on view state
    let (status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "delete_issue_filter_preset",
        json!({ "id": preset_id }),
    )
    .await;
    assert!(status.is_success());

    let (status, reloaded) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_issue_view_state",
        json!({ "scopeKey": "inbox" }),
    )
    .await;
    assert!(status.is_success());
    assert!(reloaded["activePresetId"].is_null());
}

#[tokio::test]
async fn cross_project_list_all_issues_and_sessions_rpc_round_trip() {
    let (base_url, token, db) = start_test_server().await;
    let client = reqwest::Client::new();

    let p_linked = create_project(
        &db,
        "Linked Proj".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p_unlinked = create_project(
        &db,
        "Unlinked Proj".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &p_linked.id,
        SourceControlProviderKind::Github,
        "github.example.invalid",
        "acme/app",
        "acme/app",
        "main",
        false,
        true,
    )
    .await
    .unwrap();

    let sess = create_session(&db, Some(p_linked.id.clone()), "Issue 99 work".into(), None)
        .await
        .unwrap();
    upsert_session_source_control_link(
        &db,
        &sess.id,
        "issue",
        SourceControlProviderKind::Github,
        "github.example.invalid",
        "acme/app",
        "99",
        "Test issue 99",
        "https://github.example.invalid/acme/app/issues/99",
        "open",
        "created",
    )
    .await
    .unwrap();

    let (status, sessions_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_sessions_for_issue",
        json!({
            "projectId": p_linked.id,
            "issueKey": "99"
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        sessions_body
    );
    let sessions_arr = sessions_body.as_array().unwrap();
    assert_eq!(sessions_arr.len(), 1);
    assert_eq!(sessions_arr[0]["id"], sess.id);

    let (status, agg_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_all_issues",
        json!({
            "filter": { "state": "open", "page": 1, "limitPerProject": 20 },
            "forceRefresh": true
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        agg_body
    );
    assert_eq!(agg_body["configuredProjectCount"], 1);
    assert_eq!(agg_body["page"], 1);
    assert_eq!(agg_body["hasMore"], false);
    assert_eq!(agg_body["unlinkedProjects"].as_array().unwrap().len(), 1);
    assert_eq!(agg_body["unlinkedProjects"][0]["projectId"], p_unlinked.id);
    // Linked project has no configured credentials -> reported in per-project errors
    assert_eq!(agg_body["errors"].as_array().unwrap().len(), 1);
    assert_eq!(agg_body["errors"][0]["projectId"], p_linked.id);
}
