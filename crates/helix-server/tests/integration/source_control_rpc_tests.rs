use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::{init_memory_db, Db};
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{create_project, create_session, AcpSessionManager};
use helix_core::source_control::{
    upsert_session_source_control_link, SourceControlProviderKind,
};
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String, Db) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [7u8; 32],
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
            "deviceId": "sc-test-device",
            "deviceName": "SourceControlTest"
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
        .header("X-Helix-Device-Id", "sc-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
async fn source_control_pr_rpc_endpoints_dispatch_and_validate_args() {
    let (base_url, token, db) = start_test_server().await;
    let client = reqwest::Client::new();

    let project = create_project(
        &db,
        "Helix Test".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = create_session(&db, Some(project.id.clone()), "PR #5 Work".into(), None)
        .await
        .unwrap();
    upsert_session_source_control_link(
        &db,
        &session.id,
        "pull_request",
        SourceControlProviderKind::Github,
        "github.com",
        "toolsmith-dev/helix",
        "5",
        "Feat/voice live controller",
        "https://github.com/toolsmith-dev/helix/pull/5",
        "open",
        "manual",
    )
    .await
    .unwrap();

    // list_sessions_for_pull_request returns linked session
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_sessions_for_pull_request",
        json!({ "projectId": project.id, "number": 5 }),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    let sessions = body.as_array().expect("sessions array");
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"], session.id);

    // list_all_pull_requests exposes unlinkedProjects for project without repo binding
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_all_pull_requests",
        json!({ "filter": { "state": "open" } }),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    assert_eq!(body["configuredProjectCount"], 0);
    let unlinked = body["unlinkedProjects"].as_array().expect("unlinkedProjects");
    assert_eq!(unlinked.len(), 1);
    assert_eq!(unlinked[0]["projectId"], project.id);

    // resolve_pull_request_thread validates required args (camelCase)
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "resolve_pull_request_thread",
        json!({ "projectId": project.id, "number": 5, "threadId": "PRRT_1" }),
    )
    .await;
    assert!(!status.is_success());
    assert!(body["error"].as_str().unwrap_or("").contains("resolved"));

    // Valid arg shape reaches source_control binding check (fails cleanly with no working dir)
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "resolve_pull_request_thread",
        json!({ "projectId": project.id, "number": 5, "threadId": "PRRT_1", "resolved": true }),
    )
    .await;
    assert!(!status.is_success());
    assert!(
        body["error"]
            .as_str()
            .unwrap_or("")
            .contains("working directory"),
        "expected binding/working-dir error, got: {}",
        body
    );

    // set_pull_request_draft validates isDraft boolean arg
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "set_pull_request_draft",
        json!({ "projectId": project.id, "number": 5 }),
    )
    .await;
    assert!(!status.is_success());
    assert!(body["error"].as_str().unwrap_or("").contains("isDraft"));

    // update_pull_request_state validates state arg
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_pull_request_state",
        json!({ "projectId": project.id, "number": 5 }),
    )
    .await;
    assert!(!status.is_success());
    assert!(body["error"].as_str().unwrap_or("").contains("state"));
}

#[tokio::test]
async fn source_control_rpc_supports_github_app_config_force_refresh_and_rate_limits() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    use helix_core::source_control::azure_devops::AzureDevOpsClient;
    use helix_core::source_control::github::GitHubClient;
    use helix_core::source_control::gitlab::GitLabClient;
    use helix_core::source_control::http_resilience::{HttpResilience, RetryPolicy};
    use helix_core::source_control::mcp::SourceControlMcpServer;
    use helix_core::source_control::{
        CacheTtlConfig, SourceControlCache, SourceControlManager,
    };

    // Spawn a lightweight mock GitHub REST server that increments version counters
    // and emits standard GitHub rate-limit headers.
    let pr_list_hits = Arc::new(AtomicUsize::new(0));
    let pr_detail_hits = Arc::new(AtomicUsize::new(0));
    let pr_diff_hits = Arc::new(AtomicUsize::new(0));
    let issue_list_hits = Arc::new(AtomicUsize::new(0));
    let issue_detail_hits = Arc::new(AtomicUsize::new(0));

    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_port = mock_listener.local_addr().unwrap().port();
    let mock_base = format!("http://127.0.0.1:{}", mock_port);

    {
        let pr_list_hits = Arc::clone(&pr_list_hits);
        let pr_detail_hits = Arc::clone(&pr_detail_hits);
        let pr_diff_hits = Arc::clone(&pr_diff_hits);
        let issue_list_hits = Arc::clone(&issue_list_hits);
        let issue_detail_hits = Arc::clone(&issue_detail_hits);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = mock_listener.accept().await else {
                    break;
                };
                let pr_list_hits = Arc::clone(&pr_list_hits);
                let pr_detail_hits = Arc::clone(&pr_detail_hits);
                let pr_diff_hits = Arc::clone(&pr_diff_hits);
                let issue_list_hits = Arc::clone(&issue_list_hits);
                let issue_detail_hits = Arc::clone(&issue_detail_hits);
                tokio::spawn(async move {
                    let mut reader = BufReader::new(&mut stream);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let target = req_line.split_whitespace().nth(1).unwrap_or("").to_string();
                    loop {
                        let mut line = String::new();
                        let n = reader.read_line(&mut line).await.unwrap_or(0);
                        if n == 0 || line == "\r\n" || line == "\n" {
                            break;
                        }
                    }

                    let body = if target.starts_with("/repos/acme/app/pulls?")
                        || target == "/repos/acme/app/pulls"
                    {
                        let n = pr_list_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        json!([{
                            "number": 10,
                            "title": format!("PR v{}", n),
                            "html_url": "https://github.com/acme/app/pull/10",
                            "state": "open",
                            "draft": false,
                            "head": { "ref": "feat/cache", "sha": "abc123" },
                            "base": { "ref": "main" },
                            "user": { "login": "alice" },
                            "labels": [],
                            "requested_reviewers": [],
                            "created_at": "2026-01-01T00:00:00Z",
                            "updated_at": "2026-01-02T00:00:00Z"
                        }])
                    } else if target == "/repos/acme/app/pulls/10" {
                        let n = pr_detail_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        json!({
                            "number": 10,
                            "title": format!("PR Detail v{}", n),
                            "body": "Body",
                            "html_url": "https://github.com/acme/app/pull/10",
                            "state": "open",
                            "draft": false,
                            "head": { "ref": "feat/cache", "sha": "abc123" },
                            "base": { "ref": "main" },
                            "user": { "login": "alice" },
                            "labels": [],
                            "requested_reviewers": [],
                            "created_at": "2026-01-01T00:00:00Z",
                            "updated_at": "2026-01-02T00:00:00Z"
                        })
                    } else if target.starts_with("/repos/acme/app/pulls/10/files") {
                        let n = pr_diff_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        json!([{
                            "filename": format!("src/v{}.rs", n),
                            "status": "modified",
                            "additions": n,
                            "deletions": 0,
                            "patch": "@@ -1 +1 @@\n-old\n+new"
                        }])
                    } else if target.starts_with("/repos/acme/app/issues?")
                        || target == "/repos/acme/app/issues"
                    {
                        let n = issue_list_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        json!([{
                            "number": 7,
                            "title": format!("Issue v{}", n),
                            "html_url": "https://github.com/acme/app/issues/7",
                            "state": "open",
                            "user": { "login": "alice" },
                            "assignees": [],
                            "labels": [],
                            "comments": 0,
                            "created_at": "2026-01-01T00:00:00Z",
                            "updated_at": "2026-01-02T00:00:00Z"
                        }])
                    } else if target == "/repos/acme/app/issues/7" {
                        let n = issue_detail_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        json!({
                            "number": 7,
                            "title": format!("Issue Detail v{}", n),
                            "body": "Issue body",
                            "html_url": "https://github.com/acme/app/issues/7",
                            "state": "open",
                            "user": { "login": "alice" },
                            "assignees": [],
                            "labels": [],
                            "comments": 0,
                            "created_at": "2026-01-01T00:00:00Z",
                            "updated_at": "2026-01-02T00:00:00Z"
                        })
                    } else {
                        json!([])
                    };

                    let payload = body.to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-RateLimit-Limit: 5000\r\nX-RateLimit-Remaining: 4987\r\nX-RateLimit-Reset: 1900000000\r\nX-RateLimit-Resource: core\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
    }

    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [9u8; 32],
        SecretKeySource::Ephemeral,
    ));
    store
        .create_secret(&db, "gh-test-pat", "ghp_test_token", "test")
        .await
        .unwrap();

    let cache = SourceControlCache::with_config(CacheTtlConfig {
        pr_list_fresh: Duration::from_secs(60),
        pr_list_stale: Duration::from_secs(60),
        cross_project_pr_list_fresh: Duration::from_secs(60),
        cross_project_pr_list_stale: Duration::from_secs(60),
        pr_detail_fresh: Duration::from_secs(60),
        pr_detail_stale: Duration::from_secs(60),
        pr_diff_fresh: Duration::from_secs(60),
        pr_diff_stale: Duration::from_secs(60),
        issue_list_fresh: Duration::from_secs(60),
        issue_list_stale: Duration::from_secs(60),
        cross_project_issue_list_fresh: Duration::from_secs(60),
        cross_project_issue_list_stale: Duration::from_secs(60),
        issue_detail_fresh: Duration::from_secs(60),
        issue_detail_stale: Duration::from_secs(60),
    });
    let resilience = Arc::new(HttpResilience::new(RetryPolicy {
        max_retries: 0,
        base_backoff: Duration::from_millis(1),
        max_retry_wait: Duration::from_secs(1),
    }));
    let sc_manager = Arc::new(SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(mock_base)),
        GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), None),
        cache,
        resilience,
    ));

    let mut acp = AcpSessionManager::with_secret_store(Arc::clone(&store));
    acp.source_control = Arc::clone(&sc_manager);
    let acp_manager = Arc::new(acp);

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
            "deviceId": "sc-test-device",
            "deviceName": "SourceControlTest"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // 1. GitHub App config fields round-trip via upsert_source_control_config & list_source_control_configs
    let (status, cfg) = rpc_raw(
        &client,
        &base_url,
        &token,
        "upsert_source_control_config",
        json!({
            "provider": "github",
            "host": "github.enterprise.local",
            "authMode": "github_app",
            "tokenRef": "GH_APP_PEM",
            "appId": "123456",
            "installationId": "987654",
            "enabled": true
        }),
    )
    .await;
    assert!(status.is_success(), "upsert github_app failed: {}", cfg);
    assert_eq!(cfg["authMode"], "github_app");
    assert_eq!(cfg["appId"], "123456");
    assert_eq!(cfg["installationId"], "987654");

    let (status, configs) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_source_control_configs",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    let gh_app_cfg = configs
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["host"] == "github.enterprise.local")
        .expect("saved github_app config in list");
    assert_eq!(gh_app_cfg["appId"], "123456");
    assert_eq!(gh_app_cfg["installationId"], "987654");

    // Non-GitHub provider rejects github_app auth mode
    let (status, err_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "upsert_source_control_config",
        json!({
            "provider": "gitlab",
            "host": "gitlab.com",
            "authMode": "github_app",
            "tokenRef": "GL_KEY",
            "appId": "1",
            "installationId": "2",
            "enabled": true
        }),
    )
    .await;
    assert!(!status.is_success());
    assert!(err_body["error"]
        .as_str()
        .unwrap_or("")
        .contains("github_app"));

    // Clean up github_app config
    let (status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "delete_source_control_config",
        json!({ "id": cfg["id"].as_str().unwrap() }),
    )
    .await;
    assert!(status.is_success());

    // Configure github.com secret auth + project binding for cache/forceRefresh/rate-limit checks
    let (status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "upsert_source_control_config",
        json!({
            "provider": "github",
            "host": "github.com",
            "authMode": "secret",
            "tokenRef": "{{secret:gh-test-pat}}",
            "enabled": true
        }),
    )
    .await;
    assert!(status.is_success());

    let project = create_project(
        &db,
        "Cached Repo".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let (status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_project_source_control",
        json!({
            "projectId": project.id,
            "provider": "github",
            "host": "github.com",
            "repoPath": "acme/app",
            "issueScope": "acme/app",
            "defaultBranch": "main",
            "enabled": true
        }),
    )
    .await;
    assert!(status.is_success());

    // Initially rate-limit snapshots are empty
    let (status, limits) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_source_control_rate_limits",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(limits.as_array().unwrap().len(), 0);

    // 2. list_pull_requests: cached read vs forceRefresh: true
    let (status, p1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_pull_requests",
        json!({ "projectId": project.id }),
    )
    .await;
    assert!(status.is_success(), "list_pull_requests failed: {}", p1);
    assert_eq!(p1["items"][0]["title"], "PR v1");

    let (status, p2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_pull_requests",
        json!({ "projectId": project.id, "forceRefresh": false }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(p2["items"][0]["title"], "PR v1");

    let (status, p3) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_pull_requests",
        json!({ "projectId": project.id, "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(p3["items"][0]["title"], "PR v2");

    // 3. list_all_pull_requests: cached read vs forceRefresh: true
    let (status, all1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_all_pull_requests",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(all1["items"][0]["pr"]["title"], "PR v3");

    let (status, all2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_all_pull_requests",
        json!({ "forceRefresh": false }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(all2["items"][0]["pr"]["title"], "PR v3");

    let (status, all3) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_all_pull_requests",
        json!({ "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(all3["items"][0]["pr"]["title"], "PR v4");

    // 4. get_pull_request & get_pull_request_diff: cached read vs forceRefresh: true
    let (status, d1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pull_request",
        json!({ "projectId": project.id, "number": 10 }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(d1["summary"]["title"], "PR Detail v1");

    let (status, d2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pull_request",
        json!({ "projectId": project.id, "number": 10 }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(d2["summary"]["title"], "PR Detail v1");

    let (status, d3) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pull_request",
        json!({ "projectId": project.id, "number": 10, "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(d3["summary"]["title"], "PR Detail v2");

    let (status, diff1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pull_request_diff",
        json!({ "projectId": project.id, "number": 10 }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(diff1[0]["path"], "src/v1.rs");

    let (status, diff2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pull_request_diff",
        json!({ "projectId": project.id, "number": 10, "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(diff2[0]["path"], "src/v2.rs");

    // 5. list_issues & get_issue: cached read vs forceRefresh: true
    let (status, il1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_issues",
        json!({ "projectId": project.id }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(il1["items"][0]["title"], "Issue v1");

    let (status, il2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_issues",
        json!({ "projectId": project.id }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(il2["items"][0]["title"], "Issue v1");

    let (status, il3) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_issues",
        json!({ "projectId": project.id, "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(il3["items"][0]["title"], "Issue v2");

    let (status, id1) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_issue",
        json!({ "projectId": project.id, "key": "7" }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(id1["summary"]["title"], "Issue Detail v1");

    let (status, id2) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_issue",
        json!({ "projectId": project.id, "key": "7", "forceRefresh": true }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(id2["summary"]["title"], "Issue Detail v2");

    // 6. list_source_control_rate_limits now returns the captured GitHub budget snapshot
    let (status, limits) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_source_control_rate_limits",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    let arr = limits.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["provider"], "github");
    assert_eq!(arr[0]["host"], "127.0.0.1");
    assert_eq!(arr[0]["resource"], "core");
    assert_eq!(arr[0]["limit"], 5000);
    assert_eq!(arr[0]["remaining"], 4987);
    assert_eq!(arr[0]["isRateLimited"], false);

    // 7. SourceControlMcpServer transparently shares SourceControlManager's cache
    let mcp = SourceControlMcpServer::start(
        db.clone(),
        Arc::clone(&store),
        Arc::clone(&sc_manager),
    )
    .await
    .unwrap();
    let hits_before_mcp = pr_list_hits.load(Ordering::SeqCst);
    let mcp_resp: Value = client
        .post(mcp.url_for_context(Some(&project.id), None))
        .header("Authorization", format!("Bearer {}", mcp.bearer_token()))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "pr_list",
                "arguments": {}
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        mcp_resp["result"]["isError"].is_null(),
        "unexpected MCP error: {}",
        mcp_resp
    );
    let text = mcp_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("PR v2"), "expected cached PR v2 in MCP output, got: {}", text);
    assert_eq!(
        pr_list_hits.load(Ordering::SeqCst),
        hits_before_mcp,
        "MCP pr_list should serve from shared SourceControlManager cache without an upstream call"
    );
}
