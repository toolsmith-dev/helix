use helix_core::db::init_memory_db;
use helix_core::mcp_proxy::{
    build_internal_mcp_descriptor, build_internal_mcp_descriptor_with_bearer,
    run_stdio_proxy_io_with_token, STDIO_PROXY_BEARER_ENV, STDIO_PROXY_FLAG,
};
use helix_core::service::create_session;
use helix_core::teamwork::mcp::TeamworkMcpServer;
use helix_core::teamwork::{
    get_teamwork_run_snapshot, upsert_teamwork_tasks, TeamworkRun, UpsertTeamworkTaskInput,
};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[test]
fn build_internal_mcp_descriptor_uses_http_when_supported_and_stdio_proxy_otherwise() {
    let url = "http://127.0.0.1:45678/mcp/run/r1/planner";
    let http_desc = build_internal_mcp_descriptor("helix-teamwork", url, true);
    assert_eq!(http_desc["type"], "http");
    assert_eq!(http_desc["name"], "helix-teamwork");
    assert_eq!(http_desc["url"], url);

    let stdio_desc = build_internal_mcp_descriptor("helix-teamwork", url, false);
    assert_eq!(stdio_desc["type"], "stdio");
    assert_eq!(stdio_desc["name"], "helix-teamwork");
    assert!(!stdio_desc["command"].as_str().unwrap_or("").is_empty());
    let args = stdio_desc["args"].as_array().unwrap();
    assert_eq!(args.len(), 2);
    assert_eq!(args[0], STDIO_PROXY_FLAG);
    assert_eq!(args[1], url);

    let http_auth = build_internal_mcp_descriptor_with_bearer("helix-teamwork", url, Some("tok123"), true);
    assert_eq!(http_auth["headers"][0]["name"], "Authorization");
    assert_eq!(http_auth["headers"][0]["value"], "Bearer tok123");

    let stdio_auth = build_internal_mcp_descriptor_with_bearer("helix-teamwork", url, Some("tok123"), false);
    assert_eq!(stdio_auth["env"][0]["name"], STDIO_PROXY_BEARER_ENV);
    assert_eq!(stdio_auth["env"][0]["value"], "tok123");
}

#[tokio::test]
async fn run_stdio_proxy_io_bridges_teamwork_mcp_calls_over_stdio() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "ProxyTest".into(), None)
        .await
        .unwrap();

    let run_id = "run-proxy-1".to_string();
    let now = chrono::Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', '{}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind("Test proxy")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let _check: TeamworkRun = sqlx::query_as("SELECT * FROM teamwork_runs WHERE id = ?")
        .bind(&run_id)
        .fetch_one(&db)
        .await
        .unwrap();

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Build via stdio proxy".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    let task_id = tasks[0].id.clone();

    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    let bearer_token = srv.bearer_token().to_string();
    let worker_url = format!(
        "http://127.0.0.1:{}{}",
        srv.port,
        srv.url_for_worker(&run_id, &task_id)
            .trim_start_matches(&format!("http://127.0.0.1:{}", srv.port))
    );

    let (client_in, proxy_in) = tokio::io::duplex(8192);
    let (proxy_out, client_out) = tokio::io::duplex(8192);

    let proxy_handle = tokio::spawn(async move {
        run_stdio_proxy_io_with_token(&worker_url, Some(&bearer_token), proxy_in, proxy_out).await
    });

    let mut writer = client_in;
    let mut reader = BufReader::new(client_out).lines();

    let requests = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Completed via stdio MCP bridge"
                }
            }
        }),
    ];

    for req in &requests {
        writer
            .write_all(format!("{}\n", req).as_bytes())
            .await
            .unwrap();
    }
    writer.flush().await.unwrap();
    drop(writer);

    let line1: Value = serde_json::from_str(&reader.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(line1["id"], 1);
    assert_eq!(line1["result"]["serverInfo"]["name"], "helix-teamwork");

    // Notification (no id, HTTP 202) produces no output line; next line is id=2
    let line2: Value = serde_json::from_str(&reader.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(line2["id"], 2);
    let tools = line2["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "teamwork_report_task_result"));

    let line3: Value = serde_json::from_str(&reader.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(line3["id"], 3);
    assert!(line3["result"]["isError"].is_null());

    assert!(reader.next_line().await.unwrap().is_none());
    proxy_handle.await.unwrap().unwrap();

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].status, "completed");
    assert_eq!(
        snap.tasks[0].result_summary.as_deref(),
        Some("Completed via stdio MCP bridge")
    );
}
