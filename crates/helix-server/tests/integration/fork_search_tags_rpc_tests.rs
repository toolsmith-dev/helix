use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, std::sync::Arc<ServerState>) {
    let db = init_memory_db().await.expect("init memory db");
    let state = ServerState::new(db);
    let router = build_router(state.clone(), None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{}", addr), state)
}

async fn rpc_post(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    body: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "rpc-test-dev")
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "RPC {} failed ({}): {}",
        cmd,
        status,
        text
    );
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

#[tokio::test]
async fn fork_search_and_tags_rpcs_work_end_to_end() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "rpc-test-dev",
            "deviceName": "Test Browser"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // Create a session and two messages
    let session = rpc_post(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({ "projectId": null, "title": "Searchable Thread", "agentConnectionId": null }),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let _m1 = rpc_post(
        &client,
        &base_url,
        &token,
        "create_message",
        json!({ "sessionId": session_id, "role": "user", "content": "How does SQLite FTS5 work?", "attachments": null }),
    )
    .await;
    let m2 = rpc_post(
        &client,
        &base_url,
        &token,
        "create_message",
        json!({ "sessionId": session_id, "role": "assistant", "content": "FTS5 uses an inverted index with BM25 ranking.", "attachments": null }),
    )
    .await;
    let m2_id = m2["id"].as_str().unwrap().to_string();

    // Search via FTS5 RPC
    let hits = rpc_post(
        &client,
        &base_url,
        &token,
        "search_sessions",
        json!({ "query": "inverted index", "limit": 10 }),
    )
    .await;
    let hit_arr = hits.as_array().unwrap();
    assert_eq!(hit_arr.len(), 1);
    assert_eq!(hit_arr[0]["sessionId"].as_str(), Some(session_id.as_str()));
    assert_eq!(hit_arr[0]["messageId"].as_str(), Some(m2_id.as_str()));

    // Create & assign a conversation tag
    let tag = rpc_post(
        &client,
        &base_url,
        &token,
        "create_tag",
        json!({ "name": "Database", "color": "#10b981" }),
    )
    .await;
    let tag_id = tag["id"].as_str().unwrap().to_string();

    let assigned = rpc_post(
        &client,
        &base_url,
        &token,
        "add_tag_to_session",
        json!({ "sessionId": session_id, "tagId": tag_id }),
    )
    .await;
    assert_eq!(assigned.as_array().unwrap().len(), 1);

    // Fork the session at m2
    let fork_res = rpc_post(
        &client,
        &base_url,
        &token,
        "fork_session",
        json!({ "sessionId": session_id, "upToMessageId": m2_id, "title": null }),
    )
    .await;
    assert_eq!(fork_res["copiedMessageCount"].as_u64(), Some(2));
    assert_eq!(fork_res["usedNativeFork"].as_bool(), Some(false));
    let forked_id = fork_res["session"]["id"].as_str().unwrap().to_string();
    assert_ne!(forked_id, session_id);

    // Forked session inherits tags
    let forked_tags = rpc_post(
        &client,
        &base_url,
        &token,
        "list_tags_for_session",
        json!({ "sessionId": forked_id }),
    )
    .await;
    assert_eq!(forked_tags.as_array().unwrap().len(), 1);
}
