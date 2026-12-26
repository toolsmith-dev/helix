use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::source_control::azure_devops::AzureDevOpsClient;
use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::github::GitHubClient;
use helix_core::source_control::mcp::SourceControlMcpServer;
use helix_core::source_control::{
    CreateIssueInput, CreatePullRequestInput, IssueListFilter, IssueScope, IssueTracker,
    MergeMethod, PullRequestListFilter, PullRequestProvider, RepoTarget, ReviewVerdict,
    SourceControlManager,
};

async fn spawn_mock_http_server(
    handler: impl Fn(String, String, String) -> (u16, Value) + Send + Sync + 'static,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let parts: Vec<&str> = req_line.split_whitespace().collect();
                if parts.len() < 2 {
                    return;
                }
                let method = parts[0].to_string();
                let target = parts[1].to_string();
                let mut content_len = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).await.unwrap_or(0);
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body_bytes = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut body_bytes).await;
                }
                let body = String::from_utf8_lossy(&body_bytes).to_string();
                let (status, resp_val) = h(method, target, body);
                let resp_body = resp_val.to_string();
                let reason = if status < 300 { "OK" } else { "Error" };
                let resp = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    reason,
                    resp_body.len(),
                    resp_body
                );
                let s = reader.into_inner();
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.flush().await;
            });
        }
    });

    format!("http://127.0.0.1:{}", port)
}

fn dummy_cred(scheme: CredentialScheme) -> ResolvedCredential {
    ResolvedCredential {
        token: Zeroizing::new("test-token".to_string()),
        scheme,
        source: "secret",
    }
}

#[tokio::test]
async fn github_provider_prs_and_issues_roundtrip() {
    let base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path == "/user" {
            return (200, json!({ "login": "octocat" }));
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls?") {
            return (
                200,
                json!([{
                    "number": 7,
                    "title": "Add PR support",
                    "html_url": "https://github.com/acme/app/pull/7",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/pr", "sha": "abc123" },
                    "base": { "ref": "main" },
                    "user": { "login": "octocat" },
                    "labels": [{ "name": "enhancement", "color": "0e8a16" }],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }]),
            );
        }
        if method == "GET" && path == "/repos/acme/app/pulls/7" {
            return (
                200,
                json!({
                    "number": 7,
                    "title": "Add PR support",
                    "body": "Implements GitHub & ADO",
                    "html_url": "https://github.com/acme/app/pull/7",
                    "state": "open",
                    "draft": false,
                    "mergeable": true,
                    "head": { "ref": "feat/pr", "sha": "abc123" },
                    "base": { "ref": "main" },
                    "user": { "login": "octocat" },
                    "requested_reviewers": [],
                    "labels": [],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/issues/7/comments") {
            return (
                200,
                json!([{
                    "id": 101,
                    "user": { "login": "reviewer" },
                    "body": "Looks great!",
                    "created_at": "2026-01-02T01:00:00Z",
                    "updated_at": "2026-01-02T01:00:00Z"
                }]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls/7/comments") {
            return (200, json!([]));
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls/7/reviews") {
            return (
                200,
                json!([{
                    "user": { "login": "reviewer" },
                    "state": "APPROVED"
                }]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/commits/abc123/check-runs") {
            return (
                200,
                json!({
                    "check_runs": [{
                        "name": "CI",
                        "status": "completed",
                        "conclusion": "success",
                        "html_url": "https://github.com/acme/app/runs/1"
                    }]
                }),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls/7/files") {
            return (
                200,
                json!([{
                    "filename": "src/lib.rs",
                    "status": "modified",
                    "additions": 10,
                    "deletions": 2,
                    "patch": "@@ -1,2 +1,10 @@\n+pub mod source_control;"
                }]),
            );
        }
        if method == "POST" && path == "/repos/acme/app/pulls" {
            return (
                201,
                json!({
                    "number": 8,
                    "title": "New PR",
                    "html_url": "https://github.com/acme/app/pull/8",
                    "state": "open",
                    "draft": true,
                    "head": { "ref": "feat/new" },
                    "base": { "ref": "main" },
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "POST" && path == "/repos/acme/app/issues/7/comments" {
            return (
                201,
                json!({
                    "id": 202,
                    "user": { "login": "octocat" },
                    "body": "Ship it",
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "POST" && path == "/repos/acme/app/pulls/7/reviews" {
            return (200, json!({ "id": 1 }));
        }
        if method == "PUT" && path == "/repos/acme/app/pulls/7/merge" {
            return (200, json!({ "merged": true }));
        }
        if method == "GET" && path.starts_with("/repos/acme/app/issues?") {
            return (
                200,
                json!([
                    {
                        "number": 7,
                        "title": "PR disguised as issue",
                        "pull_request": { "url": "..." },
                        "state": "open"
                    },
                    {
                        "number": 12,
                        "title": "Fix login bug",
                        "html_url": "https://github.com/acme/app/issues/12",
                        "state": "open",
                        "user": { "login": "alice" },
                        "assignees": [{ "login": "bob" }],
                        "labels": [{ "name": "bug", "color": "d73a4a" }],
                        "comments": 1,
                        "created_at": "2026-01-01T00:00:00Z",
                        "updated_at": "2026-01-02T00:00:00Z"
                    }
                ]),
            );
        }
        if method == "GET" && path == "/repos/acme/app/issues/12" {
            return (
                200,
                json!({
                    "number": 12,
                    "title": "Fix login bug",
                    "body": "Steps to reproduce",
                    "html_url": "https://github.com/acme/app/issues/12",
                    "state": "open",
                    "user": { "login": "alice" },
                    "assignees": [],
                    "labels": [],
                    "comments": 0,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/issues/12/comments") {
            return (200, json!([]));
        }
        if method == "POST" && path == "/repos/acme/app/issues" {
            return (
                201,
                json!({
                    "number": 13,
                    "title": "Created issue",
                    "html_url": "https://github.com/acme/app/issues/13",
                    "state": "open",
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "PATCH" && path == "/repos/acme/app/issues/12" {
            return (200, json!({ "number": 12, "state": "closed" }));
        }
        (404, json!({ "message": format!("unhandled {} {}", method, path) }))
    })
    .await;

    let client = GitHubClient::new(reqwest::Client::new(), Some(base));
    let cred = dummy_cred(CredentialScheme::Bearer);
    let target = RepoTarget {
        host: "github.com".to_string(),
        repo_path: "acme/app".to_string(),
    };
    let scope = IssueScope {
        host: "github.com".to_string(),
        scope: "acme/app".to_string(),
    };

    assert_eq!(client.probe_viewer("github.com", &cred).await.unwrap(), "octocat");

    let page = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].number, 7);

    let detail = client.get_pull_request(&target, &cred, 7).await.unwrap();
    assert_eq!(detail.summary.review_decision.as_deref(), Some("approved"));
    assert_eq!(detail.summary.checks_state.as_deref(), Some("passing"));
    assert_eq!(detail.comments.len(), 1);

    let diff = client.get_pull_request_diff(&target, &cred, 7).await.unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0].path, "src/lib.rs");

    let created = client
        .create_pull_request(
            &target,
            &cred,
            &CreatePullRequestInput {
                title: "New PR".to_string(),
                body: "desc".to_string(),
                head_branch: "feat/new".to_string(),
                base_branch: "main".to_string(),
                is_draft: Some(true),
            },
        )
        .await
        .unwrap();
    assert_eq!(created.number, 8);
    assert!(created.is_draft);

    let comment = client
        .comment_on_pull_request(&target, &cred, 7, "Ship it", None)
        .await
        .unwrap();
    assert_eq!(comment.id, "202");

    client
        .submit_review(&target, &cred, 7, ReviewVerdict::Approve, Some("LGTM"))
        .await
        .unwrap();
    client
        .merge_pull_request(&target, &cred, 7, MergeMethod::Squash, None)
        .await
        .unwrap();

    // Issues should exclude the PR item (#7)
    let issues = client
        .list_issues(&scope, &cred, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(issues.items.len(), 1);
    assert_eq!(issues.items[0].display_key, "#12");

    let issue_detail = client.get_issue(&scope, &cred, "12").await.unwrap();
    assert_eq!(issue_detail.body, "Steps to reproduce");
    assert_eq!(issue_detail.states.len(), 2);

    let created_issue = client
        .create_issue(
            &scope,
            &cred,
            &CreateIssueInput {
                title: "Created issue".to_string(),
                body: "details".to_string(),
                labels: Some(vec!["bug".to_string()]),
                work_item_type: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(created_issue.key, "13");

    client
        .update_issue_state(&scope, &cred, "12", "closed")
        .await
        .unwrap();
}

#[tokio::test]
async fn azure_devops_provider_prs_and_work_items_roundtrip() {
    let base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path.starts_with("/_apis/connectionData") {
            return (
                200,
                json!({
                    "authenticatedUser": {
                        "id": "user-guid-1",
                        "providerDisplayName": "Jane Doe"
                    }
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests?")
        {
            return (
                200,
                json!({
                    "value": [{
                        "pullRequestId": 55,
                        "title": "ADO Feature PR",
                        "status": "active",
                        "isDraft": false,
                        "sourceRefName": "refs/heads/feat/ado",
                        "targetRefName": "refs/heads/main",
                        "creationDate": "2026-01-01T00:00:00Z",
                        "createdBy": { "displayName": "Jane Doe", "uniqueName": "jane@corp.com" },
                        "reviewers": [{ "displayName": "Bob", "uniqueName": "bob@corp.com", "vote": 10 }]
                    }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55?")
        {
            return (
                200,
                json!({
                    "pullRequestId": 55,
                    "title": "ADO Feature PR",
                    "description": "Adds ADO support",
                    "status": "active",
                    "mergeStatus": "succeeded",
                    "sourceRefName": "refs/heads/feat/ado",
                    "targetRefName": "refs/heads/main",
                    "lastMergeSourceCommit": { "commitId": "deadbeef" },
                    "creationDate": "2026-01-01T00:00:00Z",
                    "createdBy": { "displayName": "Jane Doe", "uniqueName": "jane@corp.com" },
                    "reviewers": [{ "displayName": "Bob", "uniqueName": "bob@corp.com", "vote": 10 }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55/threads")
        {
            return (
                200,
                json!({
                    "value": [{
                        "id": 10,
                        "status": "active",
                        "threadContext": { "filePath": "/src/main.rs", "rightFileStart": { "line": 42 } },
                        "comments": [
                            { "id": 1, "commentType": "system", "content": "Policy updated" },
                            { "id": 2, "commentType": "text", "content": "Nit: rename var", "author": { "displayName": "Bob", "uniqueName": "bob@corp.com" }, "publishedDate": "2026-01-02T00:00:00Z" }
                        ]
                    }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55/statuses")
        {
            return (
                200,
                json!({
                    "value": [{
                        "state": "succeeded",
                        "description": "Build passed",
                        "context": { "name": "Azure Pipelines" }
                    }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55/iterations/1/changes")
        {
            return (
                200,
                json!({
                    "changeEntries": [{
                        "changeType": "edit",
                        "item": { "path": "/src/main.rs" }
                    }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55/iterations")
        {
            return (200, json!({ "value": [{ "id": 1 }] }));
        }
        if method == "PUT"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55/reviewers/user-guid-1")
        {
            return (200, json!({ "vote": 10 }));
        }
        if method == "PATCH"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/55?")
        {
            return (200, json!({ "status": "completed" }));
        }
        if method == "POST" && path.starts_with("/MyProj/_apis/wit/wiql") {
            return (200, json!({ "workItems": [{ "id": 1001 }] }));
        }
        if method == "POST" && path.starts_with("/_apis/wit/workitemsbatch") {
            return (
                200,
                json!({
                    "value": [{
                        "id": 1001,
                        "fields": {
                            "System.Title": "Fix billing timeout",
                            "System.State": "Active",
                            "System.WorkItemType": "Bug",
                            "System.Tags": "backend; urgent",
                            "System.CommentCount": 2,
                            "System.CreatedDate": "2026-01-01T00:00:00Z",
                            "System.ChangedDate": "2026-01-02T00:00:00Z"
                        }
                    }]
                }),
            );
        }
        if method == "GET" && path.starts_with("/MyProj/_apis/wit/workitems/1001?") {
            return (
                200,
                json!({
                    "id": 1001,
                    "fields": {
                        "System.Title": "Fix billing timeout",
                        "System.Description": "Timeouts under load",
                        "System.State": "Active",
                        "System.WorkItemType": "Bug",
                        "System.Tags": "backend",
                        "System.CreatedDate": "2026-01-01T00:00:00Z",
                        "System.ChangedDate": "2026-01-02T00:00:00Z"
                    },
                    "relations": [{
                        "rel": "ArtifactLink",
                        "url": "vstfs:///Git/PullRequestId/projguid%2Frepoguid%2F55",
                        "attributes": { "name": "Pull Request" }
                    }]
                }),
            );
        }
        if method == "GET" && path.starts_with("/MyProj/_apis/wit/workitems/1001/comments") {
            return (
                200,
                json!({
                    "comments": [{
                        "id": 5,
                        "text": "Investigating now",
                        "createdBy": { "displayName": "Jane Doe", "uniqueName": "jane@corp.com" },
                        "createdDate": "2026-01-02T00:00:00Z",
                        "modifiedDate": "2026-01-02T00:00:00Z"
                    }]
                }),
            );
        }
        if method == "GET" && path.starts_with("/MyProj/_apis/wit/workitemtypes/Bug/states") {
            return (
                200,
                json!({
                    "value": [
                        { "name": "New", "category": "Proposed" },
                        { "name": "Active", "category": "InProgress" },
                        { "name": "Resolved", "category": "Resolved" },
                        { "name": "Closed", "category": "Completed" }
                    ]
                }),
            );
        }
        if method == "PATCH" && path.starts_with("/MyProj/_apis/wit/workitems/1001?") {
            return (200, json!({ "id": 1001 }));
        }
        (404, json!({ "message": format!("unhandled {} {}", method, path) }))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = dummy_cred(CredentialScheme::BasicPat);
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "myorg/MyProj/my-repo".to_string(),
    };
    let scope = IssueScope {
        host: "dev.azure.com".to_string(),
        scope: "myorg/MyProj".to_string(),
    };

    assert_eq!(
        client
            .probe_viewer("dev.azure.com", Some("myorg"), &cred)
            .await
            .unwrap(),
        "Jane Doe"
    );

    let prs = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(prs.items.len(), 1);
    assert_eq!(prs.items[0].number, 55);
    assert_eq!(prs.items[0].head_branch, "feat/ado");

    let pr_detail = client.get_pull_request(&target, &cred, 55).await.unwrap();
    assert_eq!(pr_detail.comments.len(), 1); // system comment skipped
    assert_eq!(pr_detail.comments[0].file_path.as_deref(), Some("src/main.rs"));
    assert_eq!(pr_detail.checks.len(), 1);
    assert_eq!(pr_detail.summary.checks_state.as_deref(), Some("passing"));

    let diff = client.get_pull_request_diff(&target, &cred, 55).await.unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0].path, "src/main.rs");

    client
        .submit_review(&target, &cred, 55, ReviewVerdict::Approve, None)
        .await
        .unwrap();
    client
        .merge_pull_request(&target, &cred, 55, MergeMethod::Squash, Some("Merge PR 55"))
        .await
        .unwrap();

    let issues = client
        .list_issues(&scope, &cred, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(issues.items.len(), 1);
    assert_eq!(issues.items[0].display_key, "AB#1001");
    assert_eq!(issues.items[0].work_item_type.as_deref(), Some("Bug"));
    assert_eq!(issues.items[0].labels.len(), 2);

    let wi_detail = client.get_issue(&scope, &cred, "AB#1001").await.unwrap();
    assert_eq!(wi_detail.linked_pull_requests.len(), 1);
    assert_eq!(wi_detail.linked_pull_requests[0].number, 55);
    assert_eq!(wi_detail.states.len(), 4);
    assert_eq!(wi_detail.comments.len(), 1);

    client
        .update_issue_state(&scope, &cred, "1001", "Resolved")
        .await
        .unwrap();
}

#[tokio::test]
async fn source_control_mcp_server_lists_tools() {
    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    let mgr = Arc::new(SourceControlManager::default());
    let srv = SourceControlMcpServer::start(db, secrets, mgr)
        .await
        .expect("start mcp server");

    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", srv.bearer_token());

    // Verify 401/403/202 hardening and no CORS headers
    let unauth = http
        .post(srv.url())
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(unauth.headers().get("access-control-allow-origin").is_none());

    let origin_rej = http
        .post(srv.url())
        .header("Authorization", &auth)
        .header("Origin", "https://evil.example")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(origin_rej.status(), reqwest::StatusCode::FORBIDDEN);

    let notif = http
        .post(srv.url())
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);
    assert!(notif.text().await.unwrap().is_empty());

    let init_resp: Value = http
        .post(srv.url())
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        init_resp.pointer("/result/serverInfo/name").and_then(Value::as_str),
        Some("helix-source-control")
    );
    assert_eq!(
        init_resp.pointer("/result/serverInfo/version").and_then(Value::as_str),
        Some(env!("CARGO_PKG_VERSION"))
    );

    let tools_resp: Value = http
        .post(srv.url())
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tools = tools_resp
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .expect("tools array");
    assert!(tools.iter().any(|t| t["name"] == "pr_list"));
    assert!(tools.iter().any(|t| t["name"] == "issue_list"));
    assert!(tools.iter().any(|t| t["name"] == "pr_merge"));
    assert!(tools.iter().any(|t| t["name"] == "issue_set_state"));
}

#[tokio::test]
async fn list_all_pull_requests_combines_github_and_ado_with_partial_errors() {
    use helix_core::source_control::{
        upsert_project_source_control, upsert_source_control_config, CrossProjectPullRequestFilter,
        SourceControlProviderKind,
    };

    let gh_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path.starts_with("/repos/acme/alpha/pulls") {
            return (
                200,
                json!([{
                    "number": 12,
                    "title": "GitHub Feature",
                    "html_url": "https://github.com/acme/alpha/pull/12",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/gh", "sha": "aaa111" },
                    "base": { "ref": "main" },
                    "user": { "login": "octocat" },
                    "labels": [],
                    "created_at": "2026-02-01T10:00:00Z",
                    "updated_at": "2026-02-02T10:00:00Z"
                }]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/broken/pulls") {
            return (401, json!({ "message": "Bad credentials" }));
        }
        (404, json!({ "message": "not found" }))
    })
    .await;

    let ado_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET"
            && path.contains("/myproj/_apis/git/repositories/beta/pullrequests")
        {
            return (
                200,
                json!({
                    "value": [{
                        "pullRequestId": 44,
                        "title": "ADO Hotfix",
                        "status": "active",
                        "isDraft": true,
                        "sourceRefName": "refs/heads/fix/ado",
                        "targetRefName": "refs/heads/main",
                        "createdBy": { "uniqueName": "dev@corp.com", "displayName": "Dev User" },
                        "creationDate": "2026-02-03T12:00:00Z",
                        "closedDate": null
                    }]
                }),
            );
        }
        (404, json!({ "message": "not found" }))
    })
    .await;

    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets
        .upsert_secret(&db, "gh_pat", "tok_gh", None)
        .await
        .unwrap();
    secrets
        .upsert_secret(&db, "ado_pat", "tok_ado", None)
        .await
        .unwrap();

    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "gh_pat",
        true,
    )
    .await
    .unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "secret",
        "ado_pat",
        true,
    )
    .await
    .unwrap();

    let p_gh = helix_core::service::create_project(
        &db,
        "Alpha GH".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p_ado = helix_core::service::create_project(
        &db,
        "Beta ADO".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p_err = helix_core::service::create_project(
        &db,
        "Broken GH".into(),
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
        &p_gh.id,
        SourceControlProviderKind::Github,
        "github.com",
        "acme/alpha",
        "acme/alpha",
        "main",
        false,
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &p_ado.id,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "myorg/myproj/beta",
        "myorg/myproj",
        "main",
        false,
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &p_err.id,
        SourceControlProviderKind::Github,
        "github.com",
        "acme/broken",
        "acme/broken",
        "main",
        false,
        true,
    )
    .await
    .unwrap();

    let mgr = SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(gh_base)),
        helix_core::source_control::gitlab::GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), Some(ado_base)),
        helix_core::source_control::SourceControlCache::default(),
        helix_core::source_control::HttpResilience::shared_default(),
    );

    let page = mgr
        .list_all_pull_requests(
            &db,
            &secrets,
            &CrossProjectPullRequestFilter {
                state: Some("open".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    assert_eq!(page.configured_project_count, 3);
    assert_eq!(page.items.len(), 2);
    assert_eq!(page.errors.len(), 1);
    assert_eq!(page.errors[0].project_id, p_err.id);
    // Sorted by updated_at desc: ADO PR (2026-02-03) before GH PR (2026-02-02)
    assert_eq!(page.items[0].project_id, p_ado.id);
    assert_eq!(page.items[0].pr.number, 44);
    assert_eq!(page.items[1].project_id, p_gh.id);
    assert_eq!(page.items[1].pr.number, 12);

    // Provider filter
    let gh_only = mgr
        .list_all_pull_requests(
            &db,
            &secrets,
            &CrossProjectPullRequestFilter {
                provider: Some("github".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(gh_only.configured_project_count, 2);
    assert_eq!(gh_only.items.len(), 1);
    assert_eq!(gh_only.items[0].project_id, p_gh.id);
}

#[test]
fn parse_graphql_pr_node_extracts_triage_metadata_teams_checks_and_threads() {
    use helix_core::source_control::github::parse_graphql_pr_node;

    // Modeled after real toolsmith-dev/helix PR #5: Draft + Conflicts + Failing CI + Team reviewer + Threads
    let node = json!({
        "number": 5,
        "title": "Feat/voice live controller",
        "url": "https://github.com/toolsmith-dev/helix/pull/5",
        "state": "OPEN",
        "isDraft": true,
        "headRefName": "feat/voice-live-controller",
        "baseRefName": "main",
        "headRepository": { "nameWithOwner": "FreeWilly435/helix" },
        "author": { "login": "jodendaal", "name": "Justin", "avatarUrl": "https://avatars.example/j" },
        "labels": { "nodes": [{ "name": "voice", "color": "0e8a16" }] },
        "reviewDecision": "REVIEW_REQUIRED",
        "mergeable": "CONFLICTING",
        "mergeStateStatus": "DIRTY",
        "additions": 10505,
        "deletions": 24,
        "changedFiles": 34,
        "comments": { "totalCount": 2 },
        "reviewThreads": {
            "totalCount": 3,
            "nodes": [
                { "isResolved": false, "isOutdated": false },
                { "isResolved": true, "isOutdated": true },
                { "isResolved": false, "isOutdated": true }
            ]
        },
        "reviewRequests": {
            "nodes": [
                { "requestedReviewer": { "login": "alice", "name": "Alice", "avatarUrl": "https://avatars.example/a" } },
                { "requestedReviewer": { "name": "Core Team", "slug": "core-team", "combinedSlug": "toolsmith-dev/core-team" } },
                { "requestedReviewer": { "name": "Platform", "slug": "platform" } }
            ]
        },
        "commits": {
            "nodes": [{
                "commit": {
                    "statusCheckRollup": {
                        "state": "FAILURE",
                        "contexts": {
                            "totalCount": 6,
                            "nodes": [
                                { "status": "COMPLETED", "conclusion": "SUCCESS" },
                                { "status": "COMPLETED", "conclusion": "FAILURE" },
                                { "status": "COMPLETED", "conclusion": "CANCELLED" },
                                { "status": "COMPLETED", "conclusion": "SKIPPED" },
                                { "status": "IN_PROGRESS", "conclusion": null },
                                { "state": "SUCCESS" }
                            ]
                        }
                    }
                }
            }]
        },
        "createdAt": "2026-03-01T10:00:00Z",
        "updatedAt": "2026-03-02T12:00:00Z",
        "mergedAt": null
    });

    let pr = parse_graphql_pr_node(&node, Some("jodendaal")).expect("parsed PR #5");
    assert_eq!(pr.number, 5);
    assert!(pr.is_draft);
    assert_eq!(pr.state, "open");
    assert_eq!(pr.mergeable, Some(false));
    assert_eq!(pr.merge_state_status.as_deref(), Some("dirty"));
    assert_eq!(pr.review_decision.as_deref(), Some("pending"));
    assert_eq!(pr.checks_state.as_deref(), Some("failing"));
    assert_eq!(pr.checks_passing_count, Some(2));
    assert_eq!(pr.checks_failing_count, Some(2)); // FAILURE + CANCELLED
    assert_eq!(pr.checks_pending_count, Some(1)); // IN_PROGRESS
    assert_eq!(pr.unresolved_thread_count, Some(2));
    assert_eq!(pr.comment_count, Some(5)); // 2 issue comments + 3 review threads
    assert_eq!(pr.changed_files, Some(34));
    assert_eq!(pr.additions, Some(10505));
    assert_eq!(pr.deletions, Some(24));
    assert_eq!(pr.head_repo_full_name.as_deref(), Some("FreeWilly435/helix"));
    assert_eq!(pr.is_authored_by_viewer, Some(true));
    assert_eq!(pr.is_review_requested, Some(false));

    // Both User and Team reviewers must be preserved
    assert_eq!(pr.requested_reviewers.len(), 3);
    assert_eq!(pr.requested_reviewers[0].login, "alice");
    assert_eq!(pr.requested_reviewers[1].login, "toolsmith-dev/core-team");
    assert_eq!(pr.requested_reviewers[1].display_name.as_deref(), Some("Core Team"));
    assert_eq!(pr.requested_reviewers[2].login, "platform");

    // Viewer as requested reviewer
    let as_alice = parse_graphql_pr_node(&node, Some("alice")).expect("parsed for alice");
    assert_eq!(as_alice.is_authored_by_viewer, Some(false));
    assert_eq!(as_alice.is_review_requested, Some(true));

    // MERGEABLE + BLOCKED + null statusCheckRollup (like Helix PR #2 / #6)
    let blocked_node = json!({
        "number": 2,
        "title": "Blocked by policy",
        "url": "https://github.com/toolsmith-dev/helix/pull/2",
        "state": "OPEN",
        "isDraft": false,
        "headRefName": "feat/test",
        "baseRefName": "main",
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "BLOCKED",
        "commits": { "nodes": [{ "commit": { "statusCheckRollup": null } }] },
        "createdAt": "2026-03-01T10:00:00Z",
        "updatedAt": "2026-03-01T10:00:00Z"
    });
    let blocked = parse_graphql_pr_node(&blocked_node, None).expect("parsed blocked PR");
    assert_eq!(blocked.mergeable, Some(true));
    assert_eq!(blocked.merge_state_status.as_deref(), Some("blocked"));
    assert_eq!(blocked.checks_state, None);
    assert_eq!(blocked.checks_passing_count, None);
    assert_eq!(blocked.unresolved_thread_count, None);
}

#[tokio::test]
async fn github_graphql_cursor_pagination_detail_enrichment_and_actions() {
    use std::sync::Mutex;

    let seen_mutations: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_mutations_srv = Arc::clone(&seen_mutations);

    let base = spawn_mock_http_server(move |method, path, body| {
        if method == "POST" && path == "/graphql" {
            let req: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let query = req.get("query").and_then(Value::as_str).unwrap_or("");
            let vars = req.get("variables").cloned().unwrap_or(Value::Null);

            if query.contains("unresolveReviewThread") {
                seen_mutations_srv
                    .lock()
                    .unwrap()
                    .push(format!("unresolve:{}", vars["id"].as_str().unwrap_or("")));
                if vars["id"].as_str() == Some("BAD_THREAD") {
                    return (
                        200,
                        json!({
                            "data": { "unresolveReviewThread": null },
                            "errors": [{ "message": "Could not resolve to a node" }]
                        }),
                    );
                }
                return (
                    200,
                    json!({ "data": { "unresolveReviewThread": { "thread": { "id": vars["id"], "isResolved": false } } } }),
                );
            }
            if query.contains("resolveReviewThread") {
                seen_mutations_srv
                    .lock()
                    .unwrap()
                    .push(format!("resolve:{}", vars["id"].as_str().unwrap_or("")));
                return (
                    200,
                    json!({ "data": { "resolveReviewThread": { "thread": { "id": vars["id"], "isResolved": true } } } }),
                );
            }
            if query.contains("convertPullRequestToDraft") {
                seen_mutations_srv
                    .lock()
                    .unwrap()
                    .push(format!("draft:{}", vars["id"].as_str().unwrap_or("")));
                return (
                    200,
                    json!({ "data": { "convertPullRequestToDraft": { "pullRequest": { "number": 5, "isDraft": true } } } }),
                );
            }
            if query.contains("markPullRequestReadyForReview") {
                seen_mutations_srv
                    .lock()
                    .unwrap()
                    .push(format!("ready:{}", vars["id"].as_str().unwrap_or("")));
                return (
                    200,
                    json!({ "data": { "markPullRequestReadyForReview": { "pullRequest": { "number": 5, "isDraft": false } } } }),
                );
            }
            if query.contains("pullRequest(number: $number)") {
                return (
                    200,
                    json!({
                        "data": {
                            "viewer": { "login": "jodendaal" },
                            "repository": {
                                "pullRequest": {
                                    "reviewDecision": "REVIEW_REQUIRED",
                                    "mergeable": "MERGEABLE",
                                    "mergeStateStatus": "BLOCKED",
                                    "reviewRequests": {
                                        "nodes": [
                                            { "requestedReviewer": { "login": "jodendaal", "name": "Justin" } },
                                            { "requestedReviewer": { "name": "Core", "slug": "core", "combinedSlug": "acme/core" } }
                                        ]
                                    },
                                    "reviewThreads": {
                                        "totalCount": 2,
                                        "nodes": [
                                            {
                                                "id": "PRRT_open_1",
                                                "isResolved": false,
                                                "isOutdated": false,
                                                "comments": { "nodes": [{ "databaseId": 501 }] }
                                            },
                                            {
                                                "id": "PRRT_done_2",
                                                "isResolved": true,
                                                "isOutdated": true,
                                                "comments": { "nodes": [{ "databaseId": 502 }] }
                                            }
                                        ]
                                    }
                                }
                            }
                        }
                    }),
                );
            }
            if query.contains("search(query: $q") {
                return (
                    200,
                    json!({
                        "data": {
                            "viewer": { "login": "jodendaal" },
                            "search": {
                                "issueCount": 1,
                                "pageInfo": { "hasNextPage": false, "endCursor": null },
                                "nodes": [{
                                    "number": 9,
                                    "title": "Voice search match",
                                    "url": "https://github.com/acme/app/pull/9",
                                    "state": "OPEN",
                                    "isDraft": false,
                                    "headRefName": "feat/voice",
                                    "baseRefName": "main",
                                    "author": { "login": "alice" },
                                    "labels": { "nodes": [] },
                                    "reviewThreads": { "totalCount": 0, "nodes": [] },
                                    "reviewRequests": { "nodes": [] },
                                    "createdAt": "2026-03-01T00:00:00Z",
                                    "updatedAt": "2026-03-02T00:00:00Z"
                                }]
                            }
                        }
                    }),
                );
            }
            if query.contains("pullRequests(first: $limit") {
                let cursor = vars.get("cursor").and_then(Value::as_str);
                if cursor.is_none() {
                    return (
                        200,
                        json!({
                            "data": {
                                "viewer": { "login": "jodendaal" },
                                "repository": {
                                    "pullRequests": {
                                        "totalCount": 2,
                                        "pageInfo": { "hasNextPage": true, "endCursor": "CUR_PAGE_1" },
                                        "nodes": [{
                                            "number": 10,
                                            "title": "Page 1 PR",
                                            "url": "https://github.com/acme/app/pull/10",
                                            "state": "OPEN",
                                            "isDraft": false,
                                            "headRefName": "feat/p1",
                                            "baseRefName": "main",
                                            "mergeable": "MERGEABLE",
                                            "mergeStateStatus": "CLEAN",
                                            "reviewThreads": { "totalCount": 1, "nodes": [{ "isResolved": false, "isOutdated": false }] },
                                            "reviewRequests": { "nodes": [] },
                                            "createdAt": "2026-03-02T00:00:00Z",
                                            "updatedAt": "2026-03-02T00:00:00Z"
                                        }]
                                    }
                                }
                            }
                        }),
                    );
                } else if cursor == Some("CUR_PAGE_1") {
                    return (
                        200,
                        json!({
                            "data": {
                                "viewer": { "login": "jodendaal" },
                                "repository": {
                                    "pullRequests": {
                                        "totalCount": 2,
                                        "pageInfo": { "hasNextPage": false, "endCursor": "CUR_PAGE_2" },
                                        "nodes": [{
                                            "number": 8,
                                            "title": "Page 2 PR",
                                            "url": "https://github.com/acme/app/pull/8",
                                            "state": "OPEN",
                                            "isDraft": true,
                                            "headRefName": "feat/p2",
                                            "baseRefName": "main",
                                            "mergeable": "CONFLICTING",
                                            "mergeStateStatus": "DIRTY",
                                            "reviewThreads": { "totalCount": 0, "nodes": [] },
                                            "reviewRequests": { "nodes": [] },
                                            "createdAt": "2026-03-01T00:00:00Z",
                                            "updatedAt": "2026-03-01T00:00:00Z"
                                        }]
                                    }
                                }
                            }
                        }),
                    );
                }
            }
        }
        if method == "GET" && path == "/repos/acme/app/pulls/5" {
            return (
                200,
                json!({
                    "number": 5,
                    "node_id": "PR_kwDO_5",
                    "title": "Enriched PR",
                    "body": "Body text",
                    "html_url": "https://github.com/acme/app/pull/5",
                    "state": "open",
                    "draft": false,
                    "mergeable": null,
                    "head": { "ref": "feat/enriched", "sha": "sha555" },
                    "base": { "ref": "main" },
                    "user": { "login": "alice" },
                    "requested_reviewers": [],
                    "labels": [],
                    "created_at": "2026-03-01T00:00:00Z",
                    "updated_at": "2026-03-02T00:00:00Z"
                }),
            );
        }
        if method == "PATCH" && path == "/repos/acme/app/pulls/5" {
            let req: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let next_state = req["state"].as_str().unwrap_or("closed");
            return (
                200,
                json!({
                    "number": 5,
                    "title": "Enriched PR",
                    "html_url": "https://github.com/acme/app/pull/5",
                    "state": next_state,
                    "draft": false,
                    "head": { "ref": "feat/enriched" },
                    "base": { "ref": "main" },
                    "created_at": "2026-03-01T00:00:00Z",
                    "updated_at": "2026-03-02T01:00:00Z"
                }),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/issues/5/comments") {
            return (200, json!([]));
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls/5/comments") {
            return (
                200,
                json!([
                    {
                        "id": 501,
                        "user": { "login": "bob" },
                        "body": "Please fix nil check",
                        "path": "src/app.rs",
                        "line": 42,
                        "created_at": "2026-03-02T00:00:00Z",
                        "updated_at": "2026-03-02T00:00:00Z"
                    },
                    {
                        "id": 502,
                        "user": { "login": "carol" },
                        "body": "Old typo",
                        "path": "README.md",
                        "line": 3,
                        "created_at": "2026-03-02T00:05:00Z",
                        "updated_at": "2026-03-02T00:05:00Z"
                    }
                ]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/pulls/5/reviews") {
            return (
                200,
                json!([{
                    "id": 900,
                    "user": { "login": "bob" },
                    "state": "CHANGES_REQUESTED",
                    "body": "Needs nil guard before merge",
                    "submitted_at": "2026-03-02T00:10:00Z"
                }]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/commits/sha555/check-runs") {
            return (
                200,
                json!({
                    "check_runs": [
                        { "name": "CI", "status": "completed", "conclusion": "success" },
                        { "name": "Lint", "status": "completed", "conclusion": "failure" }
                    ]
                }),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/app/commits/sha555/status") {
            return (
                200,
                json!({
                    "statuses": [
                        { "context": "CI", "state": "success", "description": "dup ignored" },
                        { "context": "Deploy Preview", "state": "pending", "description": "building" }
                    ]
                }),
            );
        }
        (404, json!({ "message": format!("unhandled {} {}", method, path) }))
    })
    .await;

    let client = GitHubClient::new(reqwest::Client::new(), Some(base.clone()))
        .with_graphql_override(format!("{}/graphql", base));
    let cred = dummy_cred(CredentialScheme::Bearer);
    let target = RepoTarget {
        host: "github.com".to_string(),
        repo_path: "acme/app".to_string(),
    };

    // Cursor pagination stays on GraphQL for page 1 and page 2
    let p1 = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p1.items.len(), 1);
    assert_eq!(p1.items[0].number, 10);
    assert_eq!(p1.items[0].unresolved_thread_count, Some(1));
    assert_eq!(p1.items[0].merge_state_status.as_deref(), Some("clean"));
    assert!(p1.has_more);
    assert_eq!(p1.next_cursor.as_deref(), Some("CUR_PAGE_1"));
    assert_eq!(p1.total_count, Some(2));
    assert!(p1.capabilities.resolve_threads);

    let p2 = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                limit: Some(1),
                page: Some(2),
                cursor: p1.next_cursor.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p2.items.len(), 1);
    assert_eq!(p2.items[0].number, 8);
    assert_eq!(p2.items[0].merge_state_status.as_deref(), Some("dirty"));
    assert!(!p2.has_more);
    assert_eq!(p2.next_cursor, None);

    // Search + review_requested involvement via GraphQL search
    let searched = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                involvement: Some("review_requested".into()),
                search: Some("voice".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(searched.items.len(), 1);
    assert_eq!(searched.items[0].is_review_requested, Some(true));
    assert_eq!(searched.total_count, Some(1));

    // Enriched detail view with GraphQL review threads, mergeStateStatus, checks counts, and review bodies
    let detail = client.get_pull_request(&target, &cred, 5).await.unwrap();
    assert_eq!(detail.mergeable, Some(true));
    assert_eq!(detail.merge_state_status.as_deref(), Some("blocked"));
    assert_eq!(detail.unresolved_thread_count, Some(1));
    assert_eq!(detail.summary.review_decision.as_deref(), Some("pending"));
    assert_eq!(detail.summary.is_authored_by_viewer, Some(false));
    assert_eq!(detail.summary.is_review_requested, Some(true));
    assert_eq!(detail.checks.len(), 3); // CI + Lint + Deploy Preview (deduplicated)
    assert_eq!(detail.summary.checks_state.as_deref(), Some("failing"));
    assert_eq!(detail.summary.checks_passing_count, Some(1));
    assert_eq!(detail.summary.checks_failing_count, Some(1));
    assert_eq!(detail.summary.checks_pending_count, Some(1));

    let c1 = detail.comments.iter().find(|c| c.id == "501").expect("comment 501");
    assert_eq!(c1.thread_node_id.as_deref(), Some("PRRT_open_1"));
    assert_eq!(c1.is_resolved, Some(false));
    assert_eq!(c1.is_outdated, Some(false));

    let c2 = detail.comments.iter().find(|c| c.id == "502").expect("comment 502");
    assert_eq!(c2.thread_node_id.as_deref(), Some("PRRT_done_2"));
    assert_eq!(c2.is_resolved, Some(true));
    assert_eq!(c2.is_outdated, Some(true));

    assert!(detail
        .comments
        .iter()
        .any(|c| c.kind.as_deref() == Some("review_changes_requested")));

    // State update, draft toggle, and thread resolution mutations
    let closed = client
        .update_pull_request_state(&target, &cred, 5, "closed")
        .await
        .unwrap();
    assert_eq!(closed.state, "closed");
    assert!(client
        .update_pull_request_state(&target, &cred, 5, "invalid_state")
        .await
        .is_err());

    let _ = client
        .set_pull_request_draft(&target, &cred, 5, true)
        .await
        .unwrap();
    let _ = client
        .set_pull_request_draft(&target, &cred, 5, false)
        .await
        .unwrap();

    client
        .resolve_pull_request_thread(&target, &cred, 5, "PRRT_open_1", true)
        .await
        .unwrap();
    client
        .resolve_pull_request_thread(&target, &cred, 5, "PRRT_open_1", false)
        .await
        .unwrap();
    assert!(client
        .resolve_pull_request_thread(&target, &cred, 5, "", true)
        .await
        .is_err());
    assert!(client
        .resolve_pull_request_thread(&target, &cred, 5, "BAD_THREAD", false)
        .await
        .is_err());

    let mutations = seen_mutations.lock().unwrap().clone();
    assert!(mutations.contains(&"draft:PR_kwDO_5".to_string()));
    assert!(mutations.contains(&"ready:PR_kwDO_5".to_string()));
    assert!(mutations.contains(&"resolve:PRRT_open_1".to_string()));
    assert!(mutations.contains(&"unresolve:PRRT_open_1".to_string()));
}

#[tokio::test]
async fn azure_devops_viewer_flags_threads_pagination_and_actions() {
    use std::sync::Mutex;

    let patched_bodies: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let patched_srv = Arc::clone(&patched_bodies);

    let base = spawn_mock_http_server(move |method, path, body| {
        if method == "GET" && path.starts_with("/_apis/connectionData") {
            return (
                200,
                json!({
                    "authenticatedUser": {
                        "id": "viewer-guid-1",
                        "providerDisplayName": "Jane Doe",
                        "properties": { "Account": { "$value": "jane@corp.com" } }
                    }
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests?")
        {
            if path.contains("$skip=1") {
                return (
                    200,
                    json!({
                        "value": [{
                            "pullRequestId": 72,
                            "title": "Second page PR",
                            "status": "active",
                            "isDraft": true,
                            "mergeStatus": "conflicts",
                            "sourceRefName": "refs/heads/feat/page2",
                            "targetRefName": "refs/heads/main",
                            "creationDate": "2026-03-01T00:00:00Z",
                            "createdBy": { "id": "other-guid", "displayName": "Bob", "uniqueName": "bob@corp.com" },
                            "reviewers": [
                                { "id": "viewer-guid-1", "displayName": "Jane Doe", "uniqueName": "jane@corp.com", "vote": 0 }
                            ]
                        }]
                    }),
                );
            }
            return (
                200,
                json!({
                    "value": [{
                        "pullRequestId": 71,
                        "title": "My authored PR",
                        "status": "active",
                        "isDraft": false,
                        "mergeStatus": "succeeded",
                        "sourceRefName": "refs/heads/feat/page1",
                        "targetRefName": "refs/heads/main",
                        "creationDate": "2026-03-02T00:00:00Z",
                        "createdBy": { "id": "viewer-guid-1", "displayName": "Jane Doe", "uniqueName": "jane@corp.com" },
                        "reviewers": [
                            { "id": "other-guid", "displayName": "Bob", "uniqueName": "bob@corp.com", "vote": 10 }
                        ]
                    }]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/71?")
        {
            return (
                200,
                json!({
                    "pullRequestId": 71,
                    "title": "My authored PR",
                    "description": "Details",
                    "status": "active",
                    "isDraft": false,
                    "mergeStatus": "rejectedByPolicy",
                    "sourceRefName": "refs/heads/feat/page1",
                    "targetRefName": "refs/heads/main",
                    "creationDate": "2026-03-02T00:00:00Z",
                    "createdBy": { "id": "viewer-guid-1", "displayName": "Jane Doe", "uniqueName": "jane@corp.com" },
                    "reviewers": []
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/71/threads")
        {
            return (
                200,
                json!({
                    "value": [
                        {
                            "id": 101,
                            "status": "active",
                            "threadContext": { "filePath": "/src/lib.rs", "rightFileStart": { "line": 12 } },
                            "comments": [
                                { "id": 1, "commentType": "text", "content": "Unresolved comment", "author": { "displayName": "Bob", "uniqueName": "bob@corp.com" }, "publishedDate": "2026-03-02T01:00:00Z" }
                            ]
                        },
                        {
                            "id": 102,
                            "status": "fixed",
                            "threadContext": { "filePath": "/src/lib.rs", "rightFileStart": { "line": 20 } },
                            "comments": [
                                { "id": 2, "commentType": "text", "content": "Already resolved", "author": { "displayName": "Bob", "uniqueName": "bob@corp.com" }, "publishedDate": "2026-03-02T02:00:00Z" }
                            ]
                        },
                        {
                            "id": 103,
                            "status": "active",
                            "comments": [
                                { "id": 3, "commentType": "system", "content": "System policy notice" }
                            ]
                        }
                    ]
                }),
            );
        }
        if method == "GET"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/71/statuses")
        {
            return (
                200,
                json!({
                    "value": [
                        { "state": "succeeded", "context": { "name": "Build" } },
                        { "state": "failed", "context": { "name": "Tests" } }
                    ]
                }),
            );
        }
        if method == "PATCH"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/71/threads/101")
        {
            let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            patched_srv.lock().unwrap().push(("thread:101".into(), v));
            return (200, json!({ "id": 101, "status": "fixed" }));
        }
        if method == "PATCH"
            && path.starts_with("/MyProj/_apis/git/repositories/my-repo/pullrequests/71?")
        {
            let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            patched_srv.lock().unwrap().push(("pr:71".into(), v.clone()));
            let status = v.get("status").and_then(Value::as_str).unwrap_or("active");
            let is_draft = v.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
            return (
                200,
                json!({
                    "pullRequestId": 71,
                    "title": "My authored PR",
                    "status": status,
                    "isDraft": is_draft,
                    "sourceRefName": "refs/heads/feat/page1",
                    "targetRefName": "refs/heads/main",
                    "creationDate": "2026-03-02T00:00:00Z"
                }),
            );
        }
        (404, json!({ "message": format!("unhandled {} {}", method, path) }))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = dummy_cred(CredentialScheme::BasicPat);
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "myorg/MyProj/my-repo".to_string(),
    };

    // Page 1: viewer authored PR #71, cursor pagination enabled
    let p1 = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p1.items.len(), 1);
    assert_eq!(p1.items[0].number, 71);
    assert_eq!(p1.items[0].is_authored_by_viewer, Some(true));
    assert_eq!(p1.items[0].is_review_requested, Some(false));
    assert_eq!(p1.items[0].merge_state_status.as_deref(), Some("clean"));
    assert!(p1.has_more);
    assert_eq!(p1.next_cursor.as_deref(), Some("1"));
    assert!(p1.capabilities.resolve_threads);

    // Page 2 using cursor: viewer is pending reviewer on PR #72 (draft + conflicts)
    let p2 = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                limit: Some(2),
                cursor: p1.next_cursor.clone(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p2.items.len(), 1);
    assert_eq!(p2.items[0].number, 72);
    assert_eq!(p2.items[0].is_authored_by_viewer, Some(false));
    assert_eq!(p2.items[0].is_review_requested, Some(true));
    assert_eq!(p2.items[0].merge_state_status.as_deref(), Some("dirty"));
    assert!(!p2.has_more);
    assert_eq!(p2.next_cursor, None);

    // Detail view: unresolved thread count excludes resolved + system threads
    let detail = client.get_pull_request(&target, &cred, 71).await.unwrap();
    assert_eq!(detail.unresolved_thread_count, Some(1));
    assert_eq!(detail.summary.unresolved_thread_count, Some(1));
    assert_eq!(detail.merge_state_status.as_deref(), Some("blocked"));
    assert_eq!(detail.summary.checks_state.as_deref(), Some("failing"));
    assert_eq!(detail.summary.checks_passing_count, Some(1));
    assert_eq!(detail.summary.checks_failing_count, Some(1));
    assert_eq!(detail.comments.len(), 2);
    assert_eq!(detail.comments[0].thread_node_id.as_deref(), Some("101"));
    assert_eq!(detail.comments[0].is_resolved, Some(false));
    assert_eq!(detail.comments[1].thread_node_id.as_deref(), Some("102"));
    assert_eq!(detail.comments[1].is_resolved, Some(true));

    // Actions: state update, draft toggle, resolve/unresolve thread
    let closed = client
        .update_pull_request_state(&target, &cred, 71, "closed")
        .await
        .unwrap();
    assert_eq!(closed.state, "closed");
    let drafted = client
        .set_pull_request_draft(&target, &cred, 71, true)
        .await
        .unwrap();
    assert!(drafted.is_draft);

    client
        .resolve_pull_request_thread(&target, &cred, 71, "101", true)
        .await
        .unwrap();
    client
        .resolve_pull_request_thread(&target, &cred, 71, "101", false)
        .await
        .unwrap();

    let patches = patched_bodies.lock().unwrap();
    assert!(patches
        .iter()
        .any(|(k, v)| k == "thread:101" && v["status"] == "fixed"));
    assert!(patches
        .iter()
        .any(|(k, v)| k == "thread:101" && v["status"] == "active"));
}

#[tokio::test]
async fn manager_attaches_linked_sessions_and_unlinked_projects_across_single_and_all_lists() {
    use helix_core::service::{create_project, create_session};
    use helix_core::source_control::{
        upsert_project_source_control, upsert_session_source_control_link,
        upsert_source_control_config, CrossProjectPullRequestFilter, SourceControlProviderKind,
    };

    let gh_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path.starts_with("/repos/acme/linked/pulls") {
            return (
                200,
                json!([
                    {
                        "number": 15,
                        "title": "Has linked sessions",
                        "html_url": "https://github.com/acme/linked/pull/15",
                        "state": "open",
                        "draft": false,
                        "head": { "ref": "feat/linked" },
                        "base": { "ref": "main" },
                        "created_at": "2026-03-01T00:00:00Z",
                        "updated_at": "2026-03-02T00:00:00Z"
                    },
                    {
                        "number": 16,
                        "title": "No sessions",
                        "html_url": "https://github.com/acme/linked/pull/16",
                        "state": "open",
                        "draft": false,
                        "head": { "ref": "feat/plain" },
                        "base": { "ref": "main" },
                        "created_at": "2026-03-01T00:00:00Z",
                        "updated_at": "2026-03-01T12:00:00Z"
                    }
                ]),
            );
        }
        (404, json!({ "message": "not found" }))
    })
    .await;

    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets.upsert_secret(&db, "gh_pat", "tok", None).await.unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "gh_pat",
        true,
    )
    .await
    .unwrap();

    let p_linked = create_project(
        &db,
        "Linked Project".into(),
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
        "Unlinked Project".into(),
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
        "github.com",
        "acme/linked",
        "acme/linked",
        "main",
        false,
        true,
    )
    .await
    .unwrap();

    let s1 = create_session(&db, Some(p_linked.id.clone()), "PR 15 Fix".into(), None)
        .await
        .unwrap();
    let s2 = create_session(&db, Some(p_linked.id.clone()), "PR 15 Review".into(), None)
        .await
        .unwrap();
    for s in [&s1, &s2] {
        upsert_session_source_control_link(
            &db,
            &s.id,
            "pull_request",
            SourceControlProviderKind::Github,
            "github.com",
            "acme/linked",
            "15",
            "Has linked sessions",
            "https://github.com/acme/linked/pull/15",
            "open",
            "manual",
        )
        .await
        .unwrap();
    }

    let mgr = SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(gh_base)),
        helix_core::source_control::gitlab::GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), None),
        helix_core::source_control::SourceControlCache::default(),
        helix_core::source_control::HttpResilience::shared_default(),
    );

    // Single-project list_pull_requests attaches linked_session_count
    let single = mgr
        .list_pull_requests(&db, &secrets, &p_linked.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(single.items.len(), 2);
    assert_eq!(single.items[0].number, 15);
    assert_eq!(single.items[0].linked_session_count, Some(2));
    assert_eq!(single.items[1].number, 16);
    assert_eq!(single.items[1].linked_session_count, Some(0));

    // Cross-project list_all_pull_requests populates linked_projects, unlinked_projects, and linked_session_count
    let all = mgr
        .list_all_pull_requests(&db, &secrets, &CrossProjectPullRequestFilter::default())
        .await
        .unwrap();
    assert_eq!(all.linked_projects.len(), 1);
    assert_eq!(all.linked_projects[0].project_id, p_linked.id);
    assert_eq!(all.linked_projects[0].pr_count, 2);
    assert_eq!(all.unlinked_projects.len(), 1);
    assert_eq!(all.unlinked_projects[0].project_id, p_unlinked.id);
    let pr15 = all.items.iter().find(|i| i.pr.number == 15).expect("pr 15");
    assert_eq!(pr15.linked_session_count, 2);
    assert_eq!(pr15.pr.linked_session_count, Some(2));
}
