use std::sync::Arc;

use chrono::{TimeDelta, Utc};
use serde_json::{json, Value};
use sqlx::query;
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String, helix_core::db::Db, Arc<AcpSessionManager>) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db.clone(), Arc::clone(&acp_manager));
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
    (base_url, token, db, acp_manager)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "rpc {} failed with status {}",
        cmd,
        resp.status()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn test_captain_internal_log_rpc_pagination_and_lazy_fetch() {
    let (base_url, token, db, _acp) = start_test_server().await;
    let client = reqwest::Client::new();

    let proj = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "RPC Perf Project",
            "description": "",
            "instructions": "",
            "workingDir": "/tmp/rpc-perf"
        }),
    )
    .await;
    let project_id = proj["id"].as_str().unwrap().to_string();

    let sess = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Captain RPC Thread",
            "sessionKind": "captain"
        }),
    )
    .await;
    let session_id = sess["id"].as_str().unwrap().to_string();

    let base_ts = Utc::now() - TimeDelta::seconds(60);
    let large_tool = json!({
        "name": "captain_delegate_to_project",
        "status": "completed",
        "output": "a".repeat(25_000),
    })
    .to_string();

    let rows = vec![
        ("rpc-vis-1", "assistant", "Visible reply".to_string(), "visible", base_ts),
        ("rpc-int-1", "thought", "Step 1".to_string(), "internal", base_ts + TimeDelta::seconds(5)),
        ("rpc-int-2", "system", "Wakeup".to_string(), "internal", base_ts + TimeDelta::seconds(10)),
        ("rpc-int-3", "tool", large_tool.clone(), "internal", base_ts + TimeDelta::seconds(15)),
    ];
    for (id, role, content, vis, ts) in rows {
        query(
            "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at)
             VALUES (?, ?, ?, ?, '[]', ?, ?)",
        )
        .bind(id)
        .bind(&session_id)
        .bind(role)
        .bind(content)
        .bind(vis)
        .bind(ts)
        .execute(&db)
        .await
        .unwrap();
    }

    // Fetch first page (limit 2, maxContentBytes 512)
    let page1 = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_internal_messages",
        json!({
            "sessionId": session_id,
            "limit": 2,
            "maxContentBytes": 512
        }),
    )
    .await;

    assert_eq!(page1["totalCount"], json!(3));
    assert_eq!(page1["hasMore"], json!(true));
    let items1 = page1["items"].as_array().unwrap();
    assert_eq!(items1.len(), 2);
    assert_eq!(items1[0]["id"], json!("rpc-int-2"));
    assert_eq!(items1[1]["id"], json!("rpc-int-3"));
    assert_eq!(items1[1]["contentTruncated"], json!(true));
    assert_eq!(
        items1[1]["summary"],
        json!("captain_delegate_to_project (completed)")
    );
    assert_eq!(items1[1]["content"].as_str().unwrap().len(), 512);

    // Fetch second page using returned cursors
    let page2 = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_internal_messages",
        json!({
            "sessionId": session_id,
            "limit": 2,
            "beforeCreatedAt": page1["nextBeforeCreatedAt"],
            "beforeId": page1["nextBeforeId"]
        }),
    )
    .await;
    assert_eq!(page2["hasMore"], json!(false));
    let items2 = page2["items"].as_array().unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0]["id"], json!("rpc-int-1"));

    // Fetch full content for truncated message via get_captain_internal_message
    let full = rpc(
        &client,
        &base_url,
        &token,
        "get_captain_internal_message",
        json!({
            "sessionId": session_id,
            "messageId": "rpc-int-3"
        }),
    )
    .await;
    assert_eq!(full["id"], json!("rpc-int-3"));
    assert_eq!(full["content"].as_str().unwrap().len(), large_tool.len());
}
