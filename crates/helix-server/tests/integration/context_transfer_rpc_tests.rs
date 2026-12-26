use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db, acp_manager);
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
            "deviceId": "test-device",
            "deviceName": "Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token)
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
        .header("X-Helix-Device-Id", "test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body = resp.json().await.unwrap();
    (status, body)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let (status, body) = rpc_raw(client, base_url, token, cmd, args).await;
    assert!(
        status.is_success(),
        "RPC {} failed with {}: {}",
        cmd,
        status,
        body
    );
    body
}

#[tokio::test]
async fn context_transfer_rpc_endpoints_switch_and_summarize() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Create two agents and a session with messages
    let agent_a = rpc(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "Agent Alpha",
            "transport": "stdio",
            "config": "{}"
        }),
    )
    .await;
    let agent_a_id = agent_a["id"].as_str().unwrap().to_string();

    let agent_b = rpc(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "Agent Beta",
            "transport": "stdio",
            "config": "{}"
        }),
    )
    .await;
    let agent_b_id = agent_b["id"].as_str().unwrap().to_string();

    let session = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": null,
            "title": "RPC Handoff Session",
            "agentConnectionId": agent_a_id
        }),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();

    rpc(
        &client,
        &base_url,
        &token,
        "create_message",
        json!({
            "sessionId": session_id,
            "role": "user",
            "content": "Let's refactor the RPC layer"
        }),
    )
    .await;
    rpc(
        &client,
        &base_url,
        &token,
        "create_message",
        json!({
            "sessionId": session_id,
            "role": "assistant",
            "content": "Sure, I have reviewed the handlers."
        }),
    )
    .await;

    // 1. generate_session_handoff_summary returns 400 when no live ACP client is connected
    let (sum_status, sum_err) = rpc_raw(
        &client,
        &base_url,
        &token,
        "generate_session_handoff_summary",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(sum_status, reqwest::StatusCode::BAD_REQUEST);
    assert!(
        sum_err["error"]
            .as_str()
            .unwrap_or("")
            .contains("No active agent session"),
        "unexpected error: {}",
        sum_err
    );

    // 2. switch_session_context with invalid mode returns 400
    let (bad_status, bad_err) = rpc_raw(
        &client,
        &base_url,
        &token,
        "switch_session_context",
        json!({
            "sessionId": session_id,
            "targetAgentConnectionId": agent_b_id,
            "mode": "invalid_mode"
        }),
    )
    .await;
    assert_eq!(bad_status, reqwest::StatusCode::BAD_REQUEST);
    assert!(bad_err["error"].as_str().unwrap_or("").contains("invalid mode"));

    // 3. switch_session_context with compacted + summaryOverride succeeds and persists pending transfer + handoff divider
    let res = rpc(
        &client,
        &base_url,
        &token,
        "switch_session_context",
        json!({
            "sessionId": session_id,
            "targetAgentConnectionId": agent_b_id,
            "targetModelConfigId": "model",
            "targetModelValue": "gemini-2.5-pro",
            "mode": "compacted",
            "summaryOverride": "## Goal\nRefactor RPC layer."
        }),
    )
    .await;

    assert_eq!(res["usedNativeCompact"], false);
    assert_eq!(res["session"]["agent_connection_id"], agent_b_id);
    assert_eq!(res["session"]["pending_context_mode"], "compacted");
    assert_eq!(
        res["session"]["pending_context_payload"],
        "## Goal\nRefactor RPC layer."
    );
    assert_eq!(res["handoffMessage"]["role"], "handoff");

    let payload: Value =
        serde_json::from_str(res["handoffMessage"]["content"].as_str().unwrap()).unwrap();
    assert_eq!(payload["mode"], "compacted");
    assert_eq!(payload["fromAgentName"], "Agent Alpha");
    assert_eq!(payload["toAgentName"], "Agent Beta");
    assert_eq!(payload["toModel"], "gemini-2.5-pro");
    assert_eq!(payload["messageCount"], 2);
    assert_eq!(payload["summary"], "## Goal\nRefactor RPC layer.");

    // 4. Verify handoff divider is returned by list_messages_for_session
    let msgs = rpc(
        &client,
        &base_url,
        &token,
        "list_messages_for_session",
        json!({ "sessionId": session_id }),
    )
    .await;
    let msgs_arr = msgs.as_array().unwrap();
    assert!(msgs_arr.iter().any(|m| m["role"] == "handoff"));

    // 5. Switch back with fresh mode clears pending payload and sets pending_context_mode = "fresh"
    let fresh_res = rpc(
        &client,
        &base_url,
        &token,
        "switch_session_context",
        json!({
            "sessionId": session_id,
            "targetAgentConnectionId": agent_a_id,
            "mode": "fresh"
        }),
    )
    .await;
    assert_eq!(fresh_res["session"]["agent_connection_id"], agent_a_id);
    assert_eq!(fresh_res["session"]["pending_context_mode"], "fresh");
    assert!(fresh_res["session"]["pending_context_payload"].is_null());
}
