use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::source_control::azure_devops::AzureDevOpsClient;
use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::github::GitHubClient;
use helix_core::source_control::{
    upsert_project_source_control, upsert_source_control_config, MergeMethod,
    PullRequestListFilter, PullRequestProvider, RepoTarget, ReviewVerdict, SourceControlManager,
    SourceControlProviderKind,
};

enum MockBody {
    Json(Value),
    Bytes(&'static str, Vec<u8>),
}

async fn spawn_mock_server(
    handler: impl Fn(String, String, String) -> (u16, MockBody) + Send + Sync + 'static,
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
                let (status, resp_body) = h(method, target, body);
                let (content_type, raw_bytes) = match resp_body {
                    MockBody::Json(v) => ("application/json", v.to_string().into_bytes()),
                    MockBody::Bytes(ct, b) => (ct, b),
                };
                let reason = if status < 300 { "OK" } else { "Error" };
                let header = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    status,
                    reason,
                    content_type,
                    raw_bytes.len()
                );
                let s = reader.into_inner();
                let _ = s.write_all(header.as_bytes()).await;
                let _ = s.write_all(&raw_bytes).await;
                let _ = s.flush().await;
            });
        }
    });

    format!("http://127.0.0.1:{}", port)
}

fn ado_cred() -> ResolvedCredential {
    ResolvedCredential {
        token: Zeroizing::new("test-ado-pat".to_string()),
        scheme: CredentialScheme::BasicPat,
        source: "secret",
    }
}

#[tokio::test]
async fn ado_connection_data_requires_7_1_preview_and_fixes_probe_and_submit_review() {
    let votes: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let votes_srv = Arc::clone(&votes);
    let comments: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let comments_srv = Arc::clone(&comments);

    let base = spawn_mock_server(move |method, path, body| {
        if method == "GET" && path.starts_with("/_apis/connectionData") {
            if !path.contains("api-version=7.1-preview") {
                return (
                    400,
                    MockBody::Json(json!({
                        "message": "The requested version \"7.1\" of the resource is under preview. The -preview flag must be supplied in the api-version for such requests. For example: \"7.1-preview\""
                    })),
                );
            }
            return (
                200,
                MockBody::Json(json!({
                    "authenticatedUser": {
                        "id": "87825321-529a-43a3-a0e4-217c44377739",
                        "providerDisplayName": "Justim Odendaal",
                        "properties": { "Account": { "$value": "justim@example.com" } }
                    }
                })),
            );
        }
        if method == "PUT"
            && path.starts_with(
                "/Test%20Helix%20Integrations/_apis/git/repositories/Test%20Helix%20Integrations/pullrequests/79/reviewers/87825321-529a-43a3-a0e4-217c44377739",
            )
        {
            let v: Value = serde_json::from_str(&body).unwrap();
            votes_srv.lock().unwrap().push(v["vote"].as_i64().unwrap());
            return (200, MockBody::Json(json!({ "vote": v["vote"] })));
        }
        if method == "POST"
            && path.starts_with(
                "/Test%20Helix%20Integrations/_apis/git/repositories/Test%20Helix%20Integrations/pullrequests/79/threads",
            )
        {
            let v: Value = serde_json::from_str(&body).unwrap();
            let content = v["comments"][0]["content"].as_str().unwrap().to_string();
            comments_srv.lock().unwrap().push(content.clone());
            return (
                200,
                MockBody::Json(json!({
                    "id": 190,
                    "comments": [{ "id": 1, "content": content }]
                })),
            );
        }
        (404, MockBody::Json(json!({ "message": format!("unhandled {} {}", method, path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "timmysoft/Test Helix Integrations/Test Helix Integrations".to_string(),
    };

    let viewer = client
        .probe_viewer("dev.azure.com", Some("timmysoft"), &cred)
        .await
        .expect("probe_viewer should use api-version=7.1-preview");
    assert_eq!(viewer, "Justim Odendaal");

    client
        .submit_review(&target, &cred, 79, ReviewVerdict::Comment, Some("Looks interesting"))
        .await
        .expect("Comment review should succeed");
    client
        .submit_review(&target, &cred, 79, ReviewVerdict::RequestChanges, None)
        .await
        .expect("RequestChanges review should succeed");
    client
        .submit_review(&target, &cred, 79, ReviewVerdict::Approve, Some("LGTM"))
        .await
        .expect("Approve review should succeed");

    assert_eq!(*votes.lock().unwrap(), vec![0, -5, 10]);
    assert_eq!(
        *comments.lock().unwrap(),
        vec!["Looks interesting".to_string(), "LGTM".to_string()]
    );
}

#[tokio::test]
async fn ado_test_connection_infers_org_from_db_and_resolves_visualstudio_credentials() {
    let seen_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_srv = Arc::clone(&seen_paths);

    let base = spawn_mock_server(move |method, path, _body| {
        seen_srv.lock().unwrap().push(format!("{} {}", method, path));
        if method == "GET" && path == "/_apis/connectionData?api-version=7.1-preview" {
            return (
                200,
                MockBody::Json(json!({
                    "authenticatedUser": {
                        "id": "user-1",
                        "providerDisplayName": "Test User"
                    }
                })),
            );
        }
        (401, MockBody::Json(json!({ "message": "Unauthorized" })))
    })
    .await;

    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets
        .upsert_secret(&db, "ado-pat-dev-azure-com", "dummy-pat-value", None)
        .await
        .unwrap();

    upsert_source_control_config(
        &db,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "secret",
        "{{secret:ado-pat-dev-azure-com}}",
        true,
    )
    .await
    .unwrap();

    let project = helix_core::service::create_project(
        &db,
        "Test Helix ADO".into(),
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
        &project.id,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "timmysoft/Test Helix Integrations/Test Helix Integrations",
        "timmysoft/Test Helix Integrations",
        "main",
        true,
        true,
    )
    .await
    .unwrap();

    let mgr = SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), None),
        helix_core::source_control::gitlab::GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), Some(base)),
        helix_core::source_control::SourceControlCache::default(),
        helix_core::source_control::HttpResilience::shared_default(),
    );

    // test_connection with organization_hint = None should succeed using inferred org + 7.1-preview
    let res = mgr
        .test_connection(
            &db,
            &secrets,
            SourceControlProviderKind::AzureDevops,
            "dev.azure.com",
            None,
        )
        .await;
    assert!(res.ok, "expected ok probe, got: {:?}", res);
    assert_eq!(res.account.as_deref(), Some("Test User"));

    // Legacy *.visualstudio.com host should fall back to dev.azure.com secret config
    let vs_cred = mgr
        .credentials
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::AzureDevops,
            "timmysoft.visualstudio.com",
        )
        .await
        .expect("visualstudio.com should resolve credential from dev.azure.com config");
    assert_eq!(vs_cred.source, "secret");
    assert_eq!(vs_cred.scheme, CredentialScheme::BasicPat);
}

#[tokio::test]
async fn ado_space_encoded_project_and_repo_names_prevent_double_encoding() {
    let seen_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_srv = Arc::clone(&seen_paths);

    let base = spawn_mock_server(move |method, path, _body| {
        seen_srv.lock().unwrap().push(path.clone());
        if method == "GET" && path.starts_with("/_apis/connectionData?api-version=7.1-preview") {
            return (
                200,
                MockBody::Json(json!({
                    "authenticatedUser": { "id": "viewer-1", "providerDisplayName": "Viewer" }
                })),
            );
        }
        if method == "GET"
            && path.starts_with(
                "/Test%20Helix%20Integrations/_apis/git/repositories/Test%20Helix%20Integrations/pullrequests?",
            )
        {
            return (200, MockBody::Json(json!({ "value": [] })));
        }
        (404, MockBody::Json(json!({ "message": format!("bad path: {}", path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();

    let targets = [
        RepoTarget {
            host: "dev.azure.com".to_string(),
            repo_path: "timmysoft/Test Helix Integrations/Test Helix Integrations".to_string(),
        },
        RepoTarget {
            host: "dev.azure.com".to_string(),
            repo_path: "timmysoft/Test%20Helix%20Integrations/Test%20Helix%20Integrations"
                .to_string(),
        },
        RepoTarget {
            host: "timmysoft.visualstudio.com".to_string(),
            repo_path: "_git/Test%20Helix%20Integrations".to_string(),
        },
    ];

    for target in &targets {
        let page = client
            .list_pull_requests(target, &cred, &PullRequestListFilter::default())
            .await
            .expect("list_pull_requests should succeed without double-encoding");
        assert!(page.items.is_empty());
    }

    let paths = seen_paths.lock().unwrap();
    assert!(paths.iter().all(|p| !p.contains("%2520")));
    assert!(
        paths
            .iter()
            .filter(|p| p.contains("/Test%20Helix%20Integrations/_apis/git/repositories/Test%20Helix%20Integrations/pullrequests"))
            .count()
            == 3
    );
}

#[tokio::test]
async fn ado_involvement_filters_require_viewer_identity_and_set_accurate_flags() {
    let fail_connection_data = Arc::new(AtomicUsize::new(0));
    let fail_srv = Arc::clone(&fail_connection_data);
    let seen_queries: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let queries_srv = Arc::clone(&seen_queries);

    let base = spawn_mock_server(move |method, path, _body| {
        if method == "GET" && path.starts_with("/_apis/connectionData?api-version=7.1-preview") {
            if fail_srv.load(Ordering::SeqCst) == 1 {
                return (400, MockBody::Json(json!({ "message": "connectionData failed" })));
            }
            return (
                200,
                MockBody::Json(json!({
                    "authenticatedUser": {
                        "id": "viewer-guid",
                        "providerDisplayName": "Viewer",
                        "properties": { "Account": { "$value": "viewer@corp.com" } }
                    }
                })),
            );
        }
        if method == "GET" && path.contains("/pullrequests?") {
            queries_srv.lock().unwrap().push(path.clone());
            if path.contains("searchCriteria.reviewerId=viewer-guid") {
                return (
                    200,
                    MockBody::Json(json!({
                        "value": [
                            {
                                "pullRequestId": 10,
                                "title": "Pending review for viewer",
                                "status": "active",
                                "sourceRefName": "refs/heads/a",
                                "targetRefName": "refs/heads/main",
                                "creationDate": "2026-01-01T00:00:00Z",
                                "createdBy": { "id": "other-guid", "displayName": "Other" },
                                "reviewers": [{ "id": "viewer-guid", "displayName": "Viewer", "vote": 0 }]
                            },
                            {
                                "pullRequestId": 11,
                                "title": "Already approved by viewer",
                                "status": "active",
                                "sourceRefName": "refs/heads/b",
                                "targetRefName": "refs/heads/main",
                                "creationDate": "2026-01-01T00:00:00Z",
                                "createdBy": { "id": "other-guid", "displayName": "Other" },
                                "reviewers": [{ "id": "viewer-guid", "displayName": "Viewer", "vote": 10 }]
                            }
                        ]
                    })),
                );
            }
            return (200, MockBody::Json(json!({ "value": [] })));
        }
        (404, MockBody::Json(json!({ "message": format!("unhandled {} {}", method, path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "org/proj/repo".to_string(),
    };

    // Happy path: review_requested passes searchCriteria.reviewerId and computes accurate flags
    let page = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                involvement: Some("review_requested".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items.len(), 2);
    assert_eq!(page.items[0].is_review_requested, Some(true));
    assert_eq!(page.items[1].is_review_requested, Some(false));

    // Failure path: if connectionData fails, involvement query MUST return Err instead of unfiltered PRs
    fail_connection_data.store(1, Ordering::SeqCst);
    let err = client
        .list_pull_requests(
            &target,
            &cred,
            &PullRequestListFilter {
                involvement: Some("review_requested".to_string()),
                ..Default::default()
            },
        )
        .await;
    assert!(
        err.is_err(),
        "involvement=review_requested must fail if viewer identity cannot be resolved"
    );
}

#[tokio::test]
async fn ado_diff_includes_deleted_files_skips_folders_and_computes_unified_diffs() {
    let base = spawn_mock_server(move |method, path, _body| {
        if method == "GET" && path.contains("/pullrequests/79/iterations?") {
            return (200, MockBody::Json(json!({ "value": [{ "id": 1 }, { "id": 2 }] })));
        }
        if method == "GET" && path.contains("/pullrequests/79/iterations/2/changes") {
            return (
                200,
                MockBody::Json(json!({
                    "changeEntries": [
                        {
                            "changeType": "add",
                            "item": { "path": "/src/nested", "isFolder": true, "gitObjectType": "tree" }
                        },
                        {
                            "changeType": "add",
                            "item": { "path": "/src/nested/new feature.ts", "objectId": "blob-add-1" }
                        },
                        {
                            "changeType": "edit",
                            "item": {
                                "path": "/src/app.ts",
                                "objectId": "blob-edit-new",
                                "originalObjectId": "blob-edit-old"
                            }
                        },
                        {
                            "changeType": "delete",
                            "originalPath": "/docs/old notes.md",
                            "item": {
                                "path": null,
                                "originalObjectId": "blob-del-old"
                            }
                        },
                        {
                            "changeType": "rename",
                            "originalPath": "/docs/before.md",
                            "item": {
                                "path": "/docs/renamed.md",
                                "objectId": "blob-same",
                                "originalObjectId": "blob-same"
                            }
                        },
                        {
                            "changeType": "add",
                            "item": {
                                "path": "/assets/logo.png",
                                "objectId": "blob-bin"
                            }
                        }
                    ]
                })),
            );
        }
        if method == "GET" && path.contains("/blobs/blob-add-1") {
            return (200, MockBody::Bytes("text/plain", b"export const x = 1;\nexport const y = 2;\n".to_vec()));
        }
        if method == "GET" && path.contains("/blobs/blob-edit-old") {
            return (200, MockBody::Bytes("text/plain", b"line 1\nold line 2\nline 3\n".to_vec()));
        }
        if method == "GET" && path.contains("/blobs/blob-edit-new") {
            return (200, MockBody::Bytes("text/plain", b"line 1\nnew line 2a\nnew line 2b\nline 3\n".to_vec()));
        }
        if method == "GET" && path.contains("/blobs/blob-del-old") {
            return (200, MockBody::Bytes("text/plain", b"# Old Notes\nTo be removed\n".to_vec()));
        }
        if method == "GET" && path.contains("/blobs/blob-same") {
            return (200, MockBody::Bytes("text/plain", b"same content\n".to_vec()));
        }
        if method == "GET" && path.contains("/blobs/blob-bin") {
            return (200, MockBody::Bytes("application/octet-stream", vec![0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]));
        }
        (404, MockBody::Json(json!({ "message": format!("unhandled {} {}", method, path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "timmysoft/Test Helix Integrations/Test Helix Integrations".to_string(),
    };

    let diff = client.get_pull_request_diff(&target, &cred, 79).await.unwrap();
    assert_eq!(diff.len(), 5, "folder skipped, deleted file preserved");

    let added = diff.iter().find(|f| f.path == "src/nested/new feature.ts").unwrap();
    assert_eq!(added.status, "added");
    assert_eq!(added.added, 2);
    assert_eq!(added.removed, 0);
    assert!(added.diff.contains("+export const x = 1;"));

    let edited = diff.iter().find(|f| f.path == "src/app.ts").unwrap();
    assert_eq!(edited.status, "modified");
    assert_eq!(edited.added, 2);
    assert_eq!(edited.removed, 1);
    assert!(edited.diff.contains("-old line 2"));
    assert!(edited.diff.contains("+new line 2a"));
    assert!(edited.diff.contains("+new line 2b"));

    let deleted = diff.iter().find(|f| f.path == "docs/old notes.md").unwrap();
    assert_eq!(deleted.status, "deleted");
    assert_eq!(deleted.added, 0);
    assert_eq!(deleted.removed, 2);
    assert!(deleted.diff.contains("-# Old Notes"));

    let renamed = diff.iter().find(|f| f.path == "docs/renamed.md").unwrap();
    assert_eq!(renamed.status, "renamed");
    assert_eq!(renamed.added, 0);
    assert_eq!(renamed.removed, 0);

    let binary = diff.iter().find(|f| f.path == "assets/logo.png").unwrap();
    assert_eq!(binary.pruned, Some(true));
    assert_eq!(binary.diff_omitted_reason.as_deref(), Some("Binary file"));
}

#[tokio::test]
async fn ado_get_pr_merges_commit_statuses_and_handles_draft_merge_state_and_thread_replies() {
    let base = spawn_mock_server(move |method, path, body| {
        if method == "GET" && path.starts_with("/_apis/connectionData?api-version=7.1-preview") {
            return (
                200,
                MockBody::Json(json!({
                    "authenticatedUser": { "id": "viewer-1", "providerDisplayName": "Viewer" }
                })),
            );
        }
        if method == "GET" && path.contains("/pullrequests/80?") {
            return (
                200,
                MockBody::Json(json!({
                    "pullRequestId": 80,
                    "title": "Draft PR with succeeded mergeStatus",
                    "description": "WIP",
                    "status": "active",
                    "isDraft": true,
                    "mergeStatus": "succeeded",
                    "sourceRefName": "refs/heads/feat/draft",
                    "targetRefName": "refs/heads/main",
                    "lastMergeSourceCommit": { "commitId": "head-sha-123" },
                    "creationDate": "2026-01-01T00:00:00Z",
                    "createdBy": { "id": "viewer-1", "displayName": "Viewer" },
                    "reviewers": []
                })),
            );
        }
        if method == "GET" && path.contains("/pullrequests/80/threads?") {
            return (200, MockBody::Json(json!({ "value": [] })));
        }
        if method == "GET" && path.contains("/pullrequests/80/statuses?") {
            return (
                200,
                MockBody::Json(json!({
                    "value": [
                        { "state": "succeeded", "description": "Build OK", "context": { "genre": "ci", "name": "e2e-build" } },
                        { "state": "pending", "description": "Old build", "context": { "genre": "ci", "name": "e2e-build" } },
                        { "state": "pending", "description": "Lint running", "context": { "genre": "ci", "name": "e2e-lint" } }
                    ]
                })),
            );
        }
        if method == "GET" && path.contains("/commits/head-sha-123/statuses?") {
            return (
                200,
                MockBody::Json(json!({
                    "value": [
                        { "state": "failed", "description": "Duplicate build", "context": { "genre": "ci", "name": "e2e-build" } },
                        { "state": "failed", "description": "Vuln found", "targetUrl": "https://ci.example/sec", "context": { "genre": "security", "name": "commit-security-scan" } }
                    ]
                })),
            );
        }
        if method == "POST" && path.contains("/pullrequests/80/threads/188/comments?") {
            let v: Value = serde_json::from_str(&body).unwrap();
            return (
                200,
                MockBody::Json(json!({
                    "id": 2,
                    "content": v["content"],
                    "publishedDate": "2026-01-02T00:00:00Z",
                    "lastUpdatedDate": "2026-01-02T00:00:00Z"
                })),
            );
        }
        if method == "GET" && path.contains("/pullrequests/80/threads/188?") {
            return (200, MockBody::Json(json!({ "id": 188, "status": "active" })));
        }
        if method == "POST" && path.contains("/pullrequests/80/threads/189/comments?") {
            let v: Value = serde_json::from_str(&body).unwrap();
            return (
                200,
                MockBody::Json(json!({
                    "id": 3,
                    "content": v["content"],
                    "publishedDate": "2026-01-02T00:00:00Z",
                    "lastUpdatedDate": "2026-01-02T00:00:00Z"
                })),
            );
        }
        if method == "GET" && path.contains("/pullrequests/80/threads/189?") {
            return (
                200,
                MockBody::Json(json!({
                    "id": 189,
                    "status": "fixed",
                    "threadContext": { "filePath": "/src/app.ts", "rightFileStart": { "line": 15 } }
                })),
            );
        }
        (404, MockBody::Json(json!({ "message": format!("unhandled {} {}", method, path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "timmysoft/Test Helix Integrations/Test Helix Integrations".to_string(),
    };

    let detail = client.get_pull_request(&target, &cred, 80).await.unwrap();
    // Draft PR with mergeStatus="succeeded" must report merge_state_status="draft"
    assert!(detail.summary.is_draft);
    assert_eq!(detail.merge_state_status.as_deref(), Some("draft"));
    assert_eq!(detail.summary.merge_state_status.as_deref(), Some("draft"));
    assert_eq!(detail.summary.is_authored_by_viewer, Some(true));

    // PR statuses + commit statuses merged & deduplicated
    assert_eq!(detail.checks.len(), 3);
    assert_eq!(detail.summary.checks_state.as_deref(), Some("failing"));
    assert_eq!(detail.summary.checks_passing_count, Some(1));
    assert_eq!(detail.summary.checks_pending_count, Some(1));
    assert_eq!(detail.summary.checks_failing_count, Some(1));
    assert!(detail
        .checks
        .iter()
        .any(|c| c.name == "commit-security-scan" && c.status == "failing"));

    // Reply to top-level thread -> kind = "comment"
    let top_reply = client
        .comment_on_pull_request(&target, &cred, 80, "Top-level reply", Some("188"))
        .await
        .unwrap();
    assert_eq!(top_reply.kind.as_deref(), Some("comment"));
    assert_eq!(top_reply.file_path, None);
    assert_eq!(top_reply.is_resolved, Some(false));

    // Reply to inline thread -> kind = "review_comment" + file_path/line
    let inline_reply = client
        .comment_on_pull_request(&target, &cred, 80, "Inline reply", Some("189"))
        .await
        .unwrap();
    assert_eq!(inline_reply.kind.as_deref(), Some("review_comment"));
    assert_eq!(inline_reply.file_path.as_deref(), Some("src/app.ts"));
    assert_eq!(inline_reply.line, Some(15));
    assert_eq!(inline_reply.is_resolved, Some(true));
}

#[tokio::test]
async fn ado_merge_polls_async_completion_and_surfaces_merge_conflict() {
    let poll_count = Arc::new(AtomicUsize::new(0));
    let poll_srv = Arc::clone(&poll_count);
    let strategies: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let strat_srv = Arc::clone(&strategies);

    let base = spawn_mock_server(move |method, path, body| {
        if method == "GET" && path.contains("/pullrequests/81?") {
            let n = poll_srv.fetch_add(1, Ordering::SeqCst);
            // Call 0: pre-merge fetch; Call 1: first poll (still active); Call 2+: completed
            let status = if n >= 2 { "completed" } else { "active" };
            return (
                200,
                MockBody::Json(json!({
                    "pullRequestId": 81,
                    "status": status,
                    "mergeStatus": "succeeded",
                    "lastMergeSourceCommit": { "commitId": "sha-81" }
                })),
            );
        }
        if method == "PATCH" && path.contains("/pullrequests/81?") {
            let v: Value = serde_json::from_str(&body).unwrap();
            let strat = v["completionOptions"]["mergeStrategy"]
                .as_str()
                .unwrap()
                .to_string();
            strat_srv.lock().unwrap().push(strat);
            // Simulate ADO returning active while async merge runs
            return (200, MockBody::Json(json!({ "pullRequestId": 81, "status": "active" })));
        }
        if method == "GET" && path.contains("/pullrequests/82?") {
            let n = poll_srv.fetch_add(1, Ordering::SeqCst);
            let merge_status = if n >= 4 { "conflicts" } else { "succeeded" };
            return (
                200,
                MockBody::Json(json!({
                    "pullRequestId": 82,
                    "status": "active",
                    "mergeStatus": merge_status,
                    "mergeFailureMessage": "Merge conflict in src/app.ts",
                    "lastMergeSourceCommit": { "commitId": "sha-82" }
                })),
            );
        }
        if method == "PATCH" && path.contains("/pullrequests/82?") {
            return (200, MockBody::Json(json!({ "pullRequestId": 82, "status": "active" })));
        }
        (404, MockBody::Json(json!({ "message": format!("unhandled {} {}", method, path) })))
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let cred = ado_cred();
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "org/proj/repo".to_string(),
    };

    client
        .merge_pull_request(&target, &cred, 81, MergeMethod::Squash, Some("Custom squash"))
        .await
        .expect("async merge should poll until completed");
    assert!(poll_count.load(Ordering::SeqCst) >= 3);
    assert_eq!(*strategies.lock().unwrap(), vec!["squash".to_string()]);

    let conflict_err = client
        .merge_pull_request(&target, &cred, 82, MergeMethod::Rebase, None)
        .await
        .expect_err("merge conflict during async completion should return error");
    assert!(conflict_err.message.contains("Merge conflict in src/app.ts"));
}
