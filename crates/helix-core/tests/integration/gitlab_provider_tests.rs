use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::gitlab::GitLabClient;
use helix_core::source_control::remote::{parse_gitlab_repo_path, parse_remote_url};
use helix_core::source_control::{
    CreateIssueInput, CreatePullRequestInput, IssueListFilter, IssueScope, IssueTracker,
    MergeMethod, PullRequestListFilter, PullRequestProvider, RepoTarget, ReviewVerdict,
    SourceControlProviderKind,
};

async fn spawn_mock_gitlab_server(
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

fn bearer_cred() -> ResolvedCredential {
    ResolvedCredential {
        token: Zeroizing::new("glpat-test-token".to_string()),
        scheme: CredentialScheme::Bearer,
        source: "secret",
    }
}

#[test]
fn parses_gitlab_cloud_self_hosted_and_nested_group_remotes() {
    let https = parse_remote_url("https://gitlab.com/acme/platform/helix.git", None).unwrap();
    assert_eq!(https.provider, SourceControlProviderKind::Gitlab);
    assert_eq!(https.host, "gitlab.com");
    assert_eq!(https.repo_path, "acme/platform/helix");
    assert_eq!(https.issue_scope, "acme/platform/helix");

    let ssh = parse_remote_url("git@gitlab.company.com:team/sub/service.git", None).unwrap();
    assert_eq!(ssh.provider, SourceControlProviderKind::Gitlab);
    assert_eq!(ssh.host, "gitlab.company.com");
    assert_eq!(ssh.repo_path, "team/sub/service");

    let hinted = parse_remote_url(
        "https://code.internal.local/org/app.git",
        Some(SourceControlProviderKind::Gitlab),
    )
    .unwrap();
    assert_eq!(hinted.provider, SourceControlProviderKind::Gitlab);
    assert_eq!(hinted.host, "code.internal.local");
    assert_eq!(hinted.repo_path, "org/app");

    assert_eq!(
        parse_gitlab_repo_path("/group/sub/repo.git/"),
        Some("group/sub/repo".to_string())
    );
}

#[tokio::test]
async fn gitlab_client_handles_mrs_diffs_discussions_approvals_merges_and_issues() {
    let base = spawn_mock_gitlab_server(|method, target, body| {
        if method == "GET" && target == "/user" {
            return (200, json!({ "id": 1, "username": "gl-alice", "name": "Alice" }));
        }
        if method == "GET" && target.starts_with("/projects/acme%2Fsub%2Fapp/merge_requests?") {
            return (
                200,
                json!([
                    {
                        "iid": 17,
                        "title": "feat: add gitlab support",
                        "web_url": "https://gitlab.com/acme/sub/app/-/merge_requests/17",
                        "state": "opened",
                        "draft": false,
                        "source_branch": "feat/gitlab",
                        "target_branch": "main",
                        "author": { "username": "gl-alice", "name": "Alice" },
                        "labels": ["backend"],
                        "detailed_merge_status": "mergeable",
                        "head_pipeline": { "id": 99, "status": "success", "web_url": "https://gitlab.com/p/99" },
                        "user_notes_count": 2,
                        "created_at": "2026-12-20T10:00:00Z",
                        "updated_at": "2026-12-21T10:00:00Z"
                    }
                ]),
            );
        }
        if method == "GET" && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17" {
            return (
                200,
                json!({
                    "iid": 17,
                    "title": "feat: add gitlab support",
                    "description": "Implements GitLab provider",
                    "web_url": "https://gitlab.com/acme/sub/app/-/merge_requests/17",
                    "state": "opened",
                    "draft": false,
                    "source_branch": "feat/gitlab",
                    "target_branch": "main",
                    "sha": "deadbeef",
                    "author": { "username": "gl-alice", "name": "Alice" },
                    "labels": ["backend"],
                    "detailed_merge_status": "mergeable",
                    "head_pipeline": { "id": 99, "status": "success", "web_url": "https://gitlab.com/p/99" },
                    "created_at": "2026-12-20T10:00:00Z",
                    "updated_at": "2026-12-21T10:00:00Z"
                }),
            );
        }
        if method == "GET" && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/approvals" {
            return (
                200,
                json!({
                    "approved_by": [{ "user": { "username": "bob", "name": "Bob" } }]
                }),
            );
        }
        if method == "GET" && target.starts_with("/projects/acme%2Fsub%2Fapp/merge_requests/17/discussions") {
            return (
                200,
                json!([
                    {
                        "id": "disc-1",
                        "notes": [
                            {
                                "id": 501,
                                "body": "Looks good, minor nit on naming",
                                "author": { "username": "bob", "name": "Bob" },
                                "system": false,
                                "resolvable": true,
                                "resolved": false,
                                "position": { "new_path": "src/lib.rs", "new_line": 42 },
                                "created_at": "2026-12-21T11:00:00Z",
                                "updated_at": "2026-12-21T11:00:00Z"
                            }
                        ]
                    }
                ]),
            );
        }
        if method == "GET" && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/changes" {
            return (
                200,
                json!({
                    "changes": [
                        {
                            "old_path": "src/lib.rs",
                            "new_path": "src/lib.rs",
                            "new_file": false,
                            "deleted_file": false,
                            "renamed_file": false,
                            "diff": "@@ -1,2 +1,3 @@\n-old\n+new1\n+new2\n"
                        }
                    ]
                }),
            );
        }
        if method == "POST" && target == "/projects/acme%2Fsub%2Fapp/merge_requests" {
            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            return (
                201,
                json!({
                    "iid": 18,
                    "title": parsed.get("title").and_then(Value::as_str).unwrap_or(""),
                    "web_url": "https://gitlab.com/acme/sub/app/-/merge_requests/18",
                    "state": "opened",
                    "draft": true,
                    "source_branch": "feat/draft",
                    "target_branch": "main",
                    "created_at": "2026-12-22T00:00:00Z",
                    "updated_at": "2026-12-22T00:00:00Z"
                }),
            );
        }
        if method == "POST"
            && (target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/notes"
                || target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/discussions/disc-1/notes")
        {
            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            return (
                201,
                json!({
                    "id": 777,
                    "body": parsed.get("body").and_then(Value::as_str).unwrap_or(""),
                    "author": { "username": "gl-alice" },
                    "created_at": "2026-12-22T00:00:00Z",
                    "updated_at": "2026-12-22T00:00:00Z"
                }),
            );
        }
        if method == "POST" && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/approve" {
            return (201, json!({ "approved": true }));
        }
        if method == "PUT" && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/merge" {
            return (200, json!({ "state": "merged" }));
        }
        if method == "PUT"
            && target == "/projects/acme%2Fsub%2Fapp/merge_requests/17/discussions/disc-1"
        {
            return (200, json!({ "id": "disc-1", "resolved": true }));
        }
        if method == "GET" && target.starts_with("/projects/acme%2Fsub%2Fapp/issues?") {
            return (
                200,
                json!([
                    {
                        "iid": 42,
                        "title": "Support self-hosted GitLab",
                        "web_url": "https://gitlab.com/acme/sub/app/-/issues/42",
                        "state": "opened",
                        "labels": ["enhancement"],
                        "user_notes_count": 1,
                        "created_at": "2026-12-20T00:00:00Z",
                        "updated_at": "2026-12-21T00:00:00Z"
                    }
                ]),
            );
        }
        if method == "GET" && target == "/projects/acme%2Fsub%2Fapp/issues/42" {
            return (
                200,
                json!({
                    "iid": 42,
                    "title": "Support self-hosted GitLab",
                    "description": "Allow custom GitLab hostnames",
                    "web_url": "https://gitlab.com/acme/sub/app/-/issues/42",
                    "state": "opened",
                    "labels": ["enhancement"],
                    "user_notes_count": 1,
                    "created_at": "2026-12-20T00:00:00Z",
                    "updated_at": "2026-12-21T00:00:00Z"
                }),
            );
        }
        if method == "GET" && target.starts_with("/projects/acme%2Fsub%2Fapp/issues/42/notes") {
            return (
                200,
                json!([
                    {
                        "id": 901,
                        "body": "Working on this now",
                        "system": false,
                        "author": { "username": "gl-alice" },
                        "created_at": "2026-12-21T00:00:00Z",
                        "updated_at": "2026-12-21T00:00:00Z"
                    }
                ]),
            );
        }
        if method == "GET" && target == "/projects/acme%2Fsub%2Fapp/issues/42/related_merge_requests"
        {
            return (
                200,
                json!([
                    { "iid": 17, "title": "feat: add gitlab support", "web_url": "https://gitlab.com/mr/17", "state": "opened" }
                ]),
            );
        }
        if method == "POST" && target == "/projects/acme%2Fsub%2Fapp/issues" {
            return (
                201,
                json!({
                    "iid": 43,
                    "title": "New GitLab issue",
                    "web_url": "https://gitlab.com/acme/sub/app/-/issues/43",
                    "state": "opened",
                    "labels": ["bug"],
                    "user_notes_count": 0,
                    "created_at": "2026-12-22T00:00:00Z",
                    "updated_at": "2026-12-22T00:00:00Z"
                }),
            );
        }
        if method == "POST" && target == "/projects/acme%2Fsub%2Fapp/issues/42/notes" {
            return (
                201,
                json!({
                    "id": 902,
                    "body": "Comment body",
                    "author": { "username": "gl-alice" },
                    "created_at": "2026-12-22T00:00:00Z",
                    "updated_at": "2026-12-22T00:00:00Z"
                }),
            );
        }
        if method == "PUT" && target == "/projects/acme%2Fsub%2Fapp/issues/42" {
            return (200, json!({ "iid": 42, "state": "closed" }));
        }
        (404, json!({ "message": format!("unhandled {} {}", method, target) }))
    })
    .await;

    let client = GitLabClient::new(reqwest::Client::new(), Some(base));
    let cred = bearer_cred();
    let target = RepoTarget {
        host: "gitlab.com".to_string(),
        repo_path: "acme/sub/app".to_string(),
    };

    assert_eq!(client.probe_viewer("gitlab.com", &cred).await.unwrap(), "gl-alice");

    let page = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].number, 17);
    assert_eq!(page.items[0].provider, SourceControlProviderKind::Gitlab);
    assert_eq!(page.items[0].checks_state.as_deref(), Some("passing"));

    let detail = client.get_pull_request(&target, &cred, 17).await.unwrap();
    assert_eq!(detail.body, "Implements GitLab provider");
    assert_eq!(detail.reviewers.len(), 1);
    assert_eq!(detail.reviewers[0].status, "approved");
    assert_eq!(detail.unresolved_thread_count, Some(1));
    assert_eq!(detail.comments.len(), 1);
    assert_eq!(detail.comments[0].file_path.as_deref(), Some("src/lib.rs"));

    let diff = client.get_pull_request_diff(&target, &cred, 17).await.unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0].added, 2);
    assert_eq!(diff[0].removed, 1);

    let created = client
        .create_pull_request(
            &target,
            &cred,
            &CreatePullRequestInput {
                title: "Add feature".to_string(),
                body: "Body".to_string(),
                head_branch: "feat/draft".to_string(),
                base_branch: "main".to_string(),
                is_draft: Some(true),
            },
        )
        .await
        .unwrap();
    assert_eq!(created.number, 18);
    assert!(created.title.starts_with("Draft:"));

    let reply = client
        .comment_on_pull_request(&target, &cred, 17, "Fixed!", Some("disc-1"))
        .await
        .unwrap();
    assert_eq!(reply.body, "Fixed!");

    client
        .submit_review(&target, &cred, 17, ReviewVerdict::Approve, Some("LGTM"))
        .await
        .unwrap();
    client
        .resolve_pull_request_thread(&target, &cred, 17, "disc-1", true)
        .await
        .unwrap();
    client
        .merge_pull_request(&target, &cred, 17, MergeMethod::Squash, Some("Squash msg"))
        .await
        .unwrap();

    // Issues
    let scope = IssueScope {
        host: "gitlab.com".to_string(),
        scope: "acme/sub/app".to_string(),
    };
    let issues = client
        .list_issues(&scope, &cred, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(issues.items.len(), 1);
    assert_eq!(issues.items[0].display_key, "#42");

    let issue_detail = client.get_issue(&scope, &cred, "42").await.unwrap();
    assert_eq!(issue_detail.comments.len(), 1);
    assert_eq!(issue_detail.linked_pull_requests.len(), 1);
    assert_eq!(issue_detail.linked_pull_requests[0].number, 17);

    let created_issue = client
        .create_issue(
            &scope,
            &cred,
            &CreateIssueInput {
                title: "New GitLab issue".to_string(),
                body: "Details".to_string(),
                labels: Some(vec!["bug".to_string()]),
                work_item_type: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(created_issue.key, "43");

    let comment = client
        .comment_on_issue(&scope, &cred, "42", "Comment body")
        .await
        .unwrap();
    assert_eq!(comment.body, "Comment body");

    client
        .update_issue_state(&scope, &cred, "42", "closed")
        .await
        .unwrap();
}
