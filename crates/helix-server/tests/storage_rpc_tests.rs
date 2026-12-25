use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Duration, Utc};
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::{init_db_at, Db};
use helix_core::secrets::SecretStore;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

struct TempTestDir {
    path: PathBuf,
}

impl TempTestDir {
    fn new(prefix: &str) -> Self {
        let unique = format!(
            "helix-storage-rpc-{}-{}-{}",
            prefix,
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

async fn start_file_backed_test_server(
    prefix: &str,
) -> (TempTestDir, String, String, Db, Arc<AcpSessionManager>) {
    let dir = TempTestDir::new(prefix);
    let db_path = dir.path.join("helix-test.db");
    let db = init_db_at(&db_path).await.expect("init file db");
    let secret_store =
        SecretStore::init_from_keyfile_dir(&dir.path).expect("init secret store");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(secret_store),
        dir.path.clone(),
    ));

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
            "deviceId": "storage-test-device",
            "deviceName": "Storage Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (dir, base_url, token, db, acp_manager)
}

async fn rpc_raw(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> reqwest::Response {
    client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "storage-test-device")
        .json(&args)
        .send()
        .await
        .unwrap()
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let resp = rpc_raw(client, base_url, token, cmd, args).await;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap();
    assert!(
        status.is_success(),
        "RPC {} failed ({}): {}",
        cmd,
        status,
        body
    );
    body
}

async fn seed_session_with_messages(
    db: &Db,
    session_id: &str,
    days_ago: i64,
    tool_output: &str,
    diff_text: &str,
) {
    let ts = (Utc::now() - Duration::days(days_ago)).to_rfc3339();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, created_at, updated_at)
         VALUES (?, NULL, ?, NULL, ?, ?)",
    )
    .bind(session_id)
    .bind(format!("Session {}", session_id))
    .bind(&ts)
    .bind(&ts)
    .execute(db)
    .await
    .unwrap();

    let tool_json = json!({
        "toolCallId": format!("tc-{}", session_id),
        "title": "Run build",
        "kind": "execute",
        "status": "completed",
        "rawInput": { "cmd": "cargo test" },
        "rawOutput": tool_output,
        "content": [tool_output],
        "locations": [{ "path": "src/main.rs", "line": 10 }]
    })
    .to_string();

    let changes_json = json!([
        {
            "path": "src/lib.rs",
            "status": "modified",
            "additions": 12,
            "deletions": 3,
            "diff": diff_text
        }
    ])
    .to_string();

    for (suffix, role, content) in [
        ("u", "user", "Please run tests".to_string()),
        ("t", "tool", tool_json),
        ("c", "changes", changes_json),
    ] {
        sqlx::query(
            "INSERT INTO messages (id, session_id, role, content, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(format!("msg-{}-{}", session_id, suffix))
        .bind(session_id)
        .bind(role)
        .bind(content)
        .bind(&ts)
        .execute(db)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn storage_rpc_requires_authentication() {
    let (_dir, base_url, _token, _db, _acp) = start_file_backed_test_server("auth").await;
    let client = reqwest::Client::new();

    for cmd in [
        "get_storage_stats",
        "preview_storage_cleanup",
        "run_storage_cleanup",
        "compact_database",
        "get_storage_retention_config",
        "update_storage_retention_config",
    ] {
        let resp = client
            .post(format!("{}/api/rpc/{}", base_url, cmd))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::UNAUTHORIZED,
            "expected 401 for unauthenticated {}",
            cmd
        );
    }
}

#[tokio::test]
async fn storage_retention_config_rpc_get_update_and_validation() {
    let (_dir, base_url, token, _db, _acp) = start_file_backed_test_server("retention").await;
    let client = reqwest::Client::new();

    // Default config
    let cfg = rpc(
        &client,
        &base_url,
        &token,
        "get_storage_retention_config",
        json!({}),
    )
    .await;
    assert_eq!(cfg["enabled"], true);
    assert_eq!(cfg["retentionDays"], 30);

    // Update config
    let updated = rpc(
        &client,
        &base_url,
        &token,
        "update_storage_retention_config",
        json!({
            "enabled": false,
            "retentionDays": 14
        }),
    )
    .await;
    assert_eq!(updated["enabled"], false);
    assert_eq!(updated["retentionDays"], 14);

    // Reload and verify persistence
    let reloaded = rpc(
        &client,
        &base_url,
        &token,
        "get_storage_retention_config",
        json!({}),
    )
    .await;
    assert_eq!(reloaded["enabled"], false);
    assert_eq!(reloaded["retentionDays"], 14);

    // Missing required parameter returns 400
    let bad = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_storage_retention_config",
        json!({ "enabled": true }),
    )
    .await;
    assert_eq!(bad.status(), reqwest::StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn storage_stats_preview_cleanup_and_compact_rpc_flow() {
    let (_dir, base_url, token, db, _acp) = start_file_backed_test_server("cleanup").await;
    let client = reqwest::Client::new();

    let heavy_tool_output = "X".repeat(16 * 1024);
    let heavy_diff = format!("@@ -1,1 +1,500 @@\n+{}", "Y".repeat(16 * 1024));

    seed_session_with_messages(&db, "old-sess", 45, &heavy_tool_output, &heavy_diff).await;
    seed_session_with_messages(&db, "recent-sess", 2, &heavy_tool_output, &heavy_diff).await;

    // 1. Inspect storage stats
    let stats = rpc(&client, &base_url, &token, "get_storage_stats", json!({})).await;
    assert!(stats["dbPath"].as_str().unwrap().contains("helix-test.db"));
    assert!(stats["dbBytes"].as_u64().unwrap() > 0);
    assert!(stats["totalDbBytes"].as_u64().unwrap() >= stats["dbBytes"].as_u64().unwrap());
    assert!(stats["pageSize"].as_u64().unwrap() > 0);
    assert_eq!(stats["totalSessions"], 2);
    assert_eq!(stats["totalMessages"], 6);
    assert_eq!(stats["breakdown"]["tool"]["rowCount"], 2);
    assert_eq!(stats["breakdown"]["tool"]["prunedCount"], 0);
    assert_eq!(stats["breakdown"]["changes"]["rowCount"], 2);
    assert_eq!(stats["breakdown"]["changes"]["prunedCount"], 0);
    assert_eq!(stats["breakdown"]["chat"]["rowCount"], 2);
    assert!(stats["attachments"].is_object());
    assert!(stats["totalBytes"].as_u64().unwrap() > 0);

    // 2. Preview prune_tool_payloads for >30 days
    let preview_tool = rpc(
        &client,
        &base_url,
        &token,
        "preview_storage_cleanup",
        json!({
            "request": {
                "operation": "prune_tool_payloads",
                "olderThanDays": 30
            }
        }),
    )
    .await;
    assert_eq!(preview_tool["operation"], "prune_tool_payloads");
    assert_eq!(preview_tool["affectedSessions"], 1);
    assert_eq!(preview_tool["affectedMessages"], 1);
    assert!(preview_tool["estimatedReclaimableBytes"].as_u64().unwrap() > 10_000);

    // 3. Execute prune_tool_payloads for >30 days
    let run_tool = rpc(
        &client,
        &base_url,
        &token,
        "run_storage_cleanup",
        json!({
            "request": {
                "operation": "prune_tool_payloads",
                "olderThanDays": 30
            }
        }),
    )
    .await;
    assert_eq!(run_tool["operation"], "prune_tool_payloads");
    assert_eq!(run_tool["affectedSessions"], 1);
    assert_eq!(run_tool["affectedMessages"], 1);
    assert_eq!(run_tool["compacted"], true);
    assert!(run_tool["reclaimedBytes"].as_u64().unwrap() > 10_000);

    // Verify tool message in old-sess was pruned while preserving lightweight metadata
    let old_msgs = rpc(
        &client,
        &base_url,
        &token,
        "list_messages_for_session",
        json!({ "sessionId": "old-sess" }),
    )
    .await;
    let tool_msg = old_msgs
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "tool")
        .unwrap();
    let tool_payload: Value = serde_json::from_str(tool_msg["content"].as_str().unwrap()).unwrap();
    assert_eq!(tool_payload["pruned"], true);
    assert_eq!(tool_payload["toolCallId"], "tc-old-sess");
    assert_eq!(tool_payload["title"], "Run build");

    // 4. Execute prune_diff_payloads for >30 days
    let run_diff = rpc(
        &client,
        &base_url,
        &token,
        "run_storage_cleanup",
        json!({
            "request": {
                "operation": "prune_diff_payloads",
                "olderThanDays": 30
            }
        }),
    )
    .await;
    assert_eq!(run_diff["operation"], "prune_diff_payloads");
    assert_eq!(run_diff["affectedMessages"], 1);
    assert_eq!(run_diff["compacted"], true);

    // Verify diff message was pruned while preserving path & +/- stats
    let old_msgs_after = rpc(
        &client,
        &base_url,
        &token,
        "list_messages_for_session",
        json!({ "sessionId": "old-sess" }),
    )
    .await;
    let changes_msg = old_msgs_after
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "changes")
        .unwrap();
    let changes_payload: Value =
        serde_json::from_str(changes_msg["content"].as_str().unwrap()).unwrap();
    assert_eq!(changes_payload[0]["path"], "src/lib.rs");
    assert_eq!(changes_payload[0]["additions"], 12);
    assert_eq!(changes_payload[0]["deletions"], 3);
    assert_eq!(changes_payload[0]["pruned"], true);
    assert_eq!(changes_payload[0]["diffOmittedReason"], "pruned");

    // 5. Compact database explicitly
    let compact = rpc(&client, &base_url, &token, "compact_database", json!({})).await;
    assert_eq!(compact["operation"], "compact_database");
    assert_eq!(compact["compacted"], true);
    assert!(compact["dbBytesBefore"].as_u64().unwrap() > 0);
    assert!(compact["dbBytesAfter"].as_u64().unwrap() > 0);

    // 6. Delete old sessions (>30 days)
    let del_res = rpc(
        &client,
        &base_url,
        &token,
        "run_storage_cleanup",
        json!({
            "request": {
                "operation": "delete_old_sessions",
                "olderThanDays": 30
            }
        }),
    )
    .await;
    assert_eq!(del_res["operation"], "delete_old_sessions");
    assert_eq!(del_res["affectedSessions"], 1);
    assert_eq!(del_res["compacted"], true);

    let final_stats = rpc(&client, &base_url, &token, "get_storage_stats", json!({})).await;
    assert_eq!(final_stats["totalSessions"], 1);
    assert_eq!(final_stats["totalMessages"], 3);

    // 7. Missing request wrapper returns 400
    let bad_preview = rpc_raw(
        &client,
        &base_url,
        &token,
        "preview_storage_cleanup",
        json!({}),
    )
    .await;
    assert_eq!(bad_preview.status(), reqwest::StatusCode::BAD_REQUEST);
}
