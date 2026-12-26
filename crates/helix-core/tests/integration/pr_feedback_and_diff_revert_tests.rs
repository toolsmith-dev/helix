use std::process::Command;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{revert_git_file, revert_git_hunk, validate_repo_relative_path};
use helix_core::source_control::azure_devops::AzureDevOpsClient;
use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::github::GitHubClient;
use helix_core::source_control::gitlab::GitLabClient;
use helix_core::source_control::{
    extract_unresolved_review_threads, upsert_project_source_control,
    upsert_session_source_control_link, upsert_source_control_config, PullRequestActor,
    PullRequestCapabilities, PullRequestComment, PullRequestDetail, PullRequestProvider,
    PullRequestSummary, RepoTarget, SourceControlManager, SourceControlProviderKind,
};

enum MockBody {
    Json(Value),
    Text(String),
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
                let (content_type, payload) = match resp_body {
                    MockBody::Json(v) => ("application/json", v.to_string()),
                    MockBody::Text(t) => ("text/plain; charset=utf-8", t),
                };
                let reason = if status < 300 { "OK" } else { "Error" };
                let resp = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    reason,
                    content_type,
                    payload.len(),
                    payload
                );
                let s = reader.into_inner();
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.flush().await;
            });
        }
    });

    format!("http://127.0.0.1:{}", port)
}

fn test_cred(scheme: CredentialScheme) -> ResolvedCredential {
    ResolvedCredential {
        token: Zeroizing::new("test-token".to_string()),
        scheme,
        source: "secret",
    }
}

struct TempDirGuard {
    path: std::path::PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "helix-revert-{}-{}",
            prefix,
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn init_temp_git_repo(name: &str) -> TempDirGuard {
    let dir = TempDirGuard::new(name);
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init"]);
    run(&["config", "user.name", "Helix Test"]);
    run(&["config", "user.email", "helix@example.com"]);
    run(&["config", "core.autocrlf", "false"]);
    dir
}

#[tokio::test]
async fn github_check_feedback_fetches_failing_checks_annotations_and_logs() {
    let base = spawn_mock_server(|method, path, _body| {
        if method == "GET" && path == "/repos/acme/app/pulls/42" {
            return (
                200,
                MockBody::Json(json!({
                    "number": 42,
                    "title": "Refactor auth middleware",
                    "html_url": "https://github.com/acme/app/pull/42",
                    "head": { "ref": "feat/auth", "sha": "deadbeef42" }
                })),
            );
        }
        if method == "GET" && path == "/repos/acme/app/commits/deadbeef42/check-runs?per_page=100" {
            return (
                200,
                MockBody::Json(json!({
                    "check_runs": [
                        {
                            "id": 1001,
                            "name": "cargo test",
                            "status": "completed",
                            "conclusion": "failure",
                            "html_url": "https://github.com/acme/app/runs/1001",
                            "output": {
                                "title": "2 tests failed",
                                "summary": "auth_tests::rejects_expired_token failed"
                            }
                        },
                        {
                            "id": 1002,
                            "name": "clippy",
                            "status": "completed",
                            "conclusion": "success",
                            "html_url": "https://github.com/acme/app/runs/1002"
                        },
                        {
                            "id": 1003,
                            "name": "docs",
                            "status": "completed",
                            "conclusion": "skipped",
                            "html_url": "https://github.com/acme/app/runs/1003"
                        }
                    ]
                })),
            );
        }
        if method == "GET" && path == "/repos/acme/app/check-runs/1001/annotations?per_page=30" {
            return (
                200,
                MockBody::Json(json!([{
                    "path": "src/auth.rs",
                    "start_line": 88,
                    "annotation_level": "failure",
                    "message": "assertion `left == right` failed"
                }])),
            );
        }
        if method == "GET" && path == "/repos/acme/app/actions/jobs/1001/logs" {
            return (
                200,
                MockBody::Text(
                    "running 4 tests\ntest auth_tests::rejects_expired_token ... FAILED\nerror: test failed\n"
                        .to_string(),
                ),
            );
        }
        if method == "GET" && path == "/repos/acme/app/commits/deadbeef42/status" {
            return (
                200,
                MockBody::Json(json!({
                    "statuses": [
                        {
                            "context": "ci/lint",
                            "state": "error",
                            "description": "ESLint found 3 errors",
                            "target_url": "https://ci.example.com/builds/9"
                        },
                        {
                            "context": "cargo test",
                            "state": "failure",
                            "description": "duplicate should be skipped"
                        }
                    ]
                })),
            );
        }
        (404, MockBody::Json(json!({ "message": format!("unexpected {}", path) })))
    })
    .await;

    let client = GitHubClient::new(reqwest::Client::new(), Some(base));
    let target = RepoTarget {
        host: "github.com".to_string(),
        repo_path: "acme/app".to_string(),
    };

    let feedback = client
        .get_pull_request_check_feedback(&target, &test_cred(CredentialScheme::Bearer), 42)
        .await
        .unwrap();

    assert_eq!(feedback.pr_number, 42);
    assert_eq!(feedback.pr_title, "Refactor auth middleware");
    assert_eq!(feedback.head_branch, "feat/auth");
    assert_eq!(feedback.head_sha.as_deref(), Some("deadbeef42"));
    assert_eq!(feedback.total_checks, 4);
    assert_eq!(feedback.failing_count, 2);
    assert_eq!(feedback.failing_checks[0].name, "cargo test");
    assert!(feedback.failing_checks[0]
        .summary
        .as_deref()
        .unwrap()
        .contains("2 tests failed"));
    let log = feedback.failing_checks[0].log_excerpt.as_deref().unwrap();
    assert!(log.contains("src/auth.rs:88 [failure]: assertion `left == right` failed"));
    assert!(log.contains("test auth_tests::rejects_expired_token ... FAILED"));

    assert_eq!(feedback.failing_checks[1].name, "ci/lint");
    assert_eq!(
        feedback.failing_checks[1].summary.as_deref(),
        Some("ESLint found 3 errors")
    );
}

#[tokio::test]
async fn gitlab_check_feedback_fetches_failing_pipeline_jobs_and_traces() {
    let base = spawn_mock_server(|method, path, _body| {
        if method == "GET" && path == "/projects/acme%2Fapp/merge_requests/15" {
            return (
                200,
                MockBody::Json(json!({
                    "iid": 15,
                    "title": "Add GitLab CI feedback",
                    "web_url": "https://gitlab.com/acme/app/-/merge_requests/15",
                    "source_branch": "feat/gl-ci",
                    "sha": "glsha999",
                    "head_pipeline": {
                        "id": 777,
                        "status": "failed",
                        "web_url": "https://gitlab.com/acme/app/-/pipelines/777"
                    }
                })),
            );
        }
        if method == "GET" && path == "/projects/acme%2Fapp/pipelines/777/jobs?per_page=100" {
            return (
                200,
                MockBody::Json(json!([
                    {
                        "id": 501,
                        "name": "unit_tests",
                        "stage": "test",
                        "status": "failed",
                        "allow_failure": false,
                        "failure_reason": "script_failure",
                        "web_url": "https://gitlab.com/acme/app/-/jobs/501"
                    },
                    {
                        "id": 502,
                        "name": "optional_audit",
                        "stage": "security",
                        "status": "failed",
                        "allow_failure": true,
                        "web_url": "https://gitlab.com/acme/app/-/jobs/502"
                    },
                    {
                        "id": 503,
                        "name": "build",
                        "stage": "build",
                        "status": "success"
                    }
                ])),
            );
        }
        if method == "GET" && path == "/projects/acme%2Fapp/jobs/501/trace" {
            return (
                200,
                MockBody::Text("FAIL src/app.test.ts\nExpected 200, received 500\n".to_string()),
            );
        }
        (404, MockBody::Json(json!({ "message": format!("unexpected {}", path) })))
    })
    .await;

    let client = GitLabClient::new(reqwest::Client::new(), Some(base));
    let target = RepoTarget {
        host: "gitlab.com".to_string(),
        repo_path: "acme/app".to_string(),
    };

    let feedback = client
        .get_pull_request_check_feedback(&target, &test_cred(CredentialScheme::Bearer), 15)
        .await
        .unwrap();

    assert_eq!(feedback.pr_number, 15);
    assert_eq!(feedback.total_checks, 3);
    assert_eq!(feedback.failing_count, 1);
    assert_eq!(feedback.failing_checks[0].name, "unit_tests");
    assert_eq!(
        feedback.failing_checks[0].summary.as_deref(),
        Some("Stage 'test': script_failure")
    );
    assert!(feedback.failing_checks[0]
        .log_excerpt
        .as_deref()
        .unwrap()
        .contains("Expected 200, received 500"));
}

#[tokio::test]
async fn azure_devops_check_feedback_fetches_build_timeline_and_logs() {
    let base_holder: Arc<std::sync::Mutex<String>> = Arc::new(std::sync::Mutex::new(String::new()));
    let base_ref = Arc::clone(&base_holder);

    let base = spawn_mock_server(move |method, path, _body| {
        let base_url = base_ref.lock().unwrap().clone();
        if method == "GET"
            && path == "/proj/_apis/git/repositories/repo/pullrequests/9?api-version=7.1"
        {
            return (
                200,
                MockBody::Json(json!({
                    "pullRequestId": 9,
                    "title": "ADO pipeline fix",
                    "sourceRefName": "refs/heads/fix/ado",
                    "lastMergeSourceCommit": { "commitId": "ado123" }
                })),
            );
        }
        if method == "GET"
            && path == "/proj/_apis/git/repositories/repo/pullrequests/9/statuses?api-version=7.1"
        {
            return (
                200,
                MockBody::Json(json!({
                    "value": [{
                        "context": { "genre": "ci", "name": "policy-check" },
                        "state": "failed",
                        "description": "Code coverage below 80%",
                        "targetUrl": "https://dev.azure.com/org/proj/_build/results?buildId=301"
                    }]
                })),
            );
        }
        if method == "GET"
            && path == "/proj/_apis/git/repositories/repo/commits/ado123/statuses?api-version=7.1"
        {
            return (200, MockBody::Json(json!({ "value": [] })));
        }
        if method == "GET" && path.starts_with("/proj/_apis/build/builds?branchName=") {
            return (
                200,
                MockBody::Json(json!({
                    "value": [{
                        "id": 301,
                        "buildNumber": "20260401.1",
                        "result": "failed",
                        "definition": { "name": "PR Validation" },
                        "_links": { "web": { "href": "https://dev.azure.com/org/proj/_build/results?buildId=301" } }
                    }]
                })),
            );
        }
        if method == "GET" && path == "/proj/_apis/build/builds/301/timeline?api-version=7.1" {
            return (
                200,
                MockBody::Json(json!({
                    "records": [{
                        "name": "Run Cargo Test",
                        "result": "failed",
                        "issues": [{ "message": "Process completed with exit code 101" }],
                        "log": { "url": format!("{}/proj/_apis/build/builds/301/logs/12", base_url) }
                    }]
                })),
            );
        }
        if method == "GET" && path == "/proj/_apis/build/builds/301/logs/12" {
            return (
                200,
                MockBody::Text("error[E0425]: cannot find value `x` in this scope\n".to_string()),
            );
        }
        (404, MockBody::Json(json!({ "message": format!("unexpected {}", path) })))
    })
    .await;
    *base_holder.lock().unwrap() = base.clone();

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base));
    let target = RepoTarget {
        host: "dev.azure.com".to_string(),
        repo_path: "org/proj/repo".to_string(),
    };

    let feedback = client
        .get_pull_request_check_feedback(&target, &test_cred(CredentialScheme::BasicPat), 9)
        .await
        .unwrap();

    assert_eq!(feedback.pr_number, 9);
    assert_eq!(feedback.head_branch, "fix/ado");
    assert_eq!(feedback.failing_count, 1);
    assert_eq!(feedback.failing_checks[0].name, "PR Validation (20260401.1)");
    assert!(feedback.failing_checks[0]
        .summary
        .as_deref()
        .unwrap()
        .contains("[Run Cargo Test] Process completed with exit code 101"));
    assert!(feedback.failing_checks[0]
        .log_excerpt
        .as_deref()
        .unwrap()
        .contains("error[E0425]"));
}

#[test]
fn extract_unresolved_review_threads_groups_replies_and_filters_resolved() {
    let detail = PullRequestDetail {
        summary: PullRequestSummary {
            provider: SourceControlProviderKind::Github,
            number: 18,
            title: "Improve diff panel".to_string(),
            url: "https://github.com/acme/app/pull/18".to_string(),
            state: "open".to_string(),
            is_draft: false,
            head_branch: "feat/diff-panel".to_string(),
            base_branch: "main".to_string(),
            author: None,
            labels: vec![],
            checks_state: None,
            review_decision: None,
            requested_reviewers: vec![],
            is_authored_by_viewer: None,
            is_review_requested: None,
            comment_count: None,
            changed_files: None,
            additions: None,
            deletions: None,
            mergeable: None,
            merge_state_status: None,
            unresolved_thread_count: Some(1),
            checks_passing_count: None,
            checks_failing_count: None,
            checks_pending_count: None,
            linked_session_count: None,
            head_repo_full_name: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T01:00:00Z".to_string(),
        },
        body: String::new(),
        mergeable: Some(true),
        merge_state_status: Some("clean".to_string()),
        unresolved_thread_count: Some(1),
        head_sha: Some("abc".to_string()),
        reviewers: vec![],
        checks: vec![],
        comments: vec![
            // General PR comment (not a review thread)
            PullRequestComment {
                id: "1".to_string(),
                thread_id: None,
                thread_node_id: None,
                author: Some(PullRequestActor {
                    login: "bob".to_string(),
                    display_name: None,
                    avatar_url: None,
                }),
                body: "Looks good overall!".to_string(),
                file_path: None,
                line: None,
                is_resolved: None,
                is_outdated: None,
                kind: Some("comment".to_string()),
                created_at: "2026-01-01T00:01:00Z".to_string(),
                updated_at: "2026-01-01T00:01:00Z".to_string(),
            },
            // Resolved review thread (should be filtered out)
            PullRequestComment {
                id: "2".to_string(),
                thread_id: Some("t-resolved".to_string()),
                thread_node_id: Some("PRRT_resolved".to_string()),
                author: Some(PullRequestActor {
                    login: "alice".to_string(),
                    display_name: None,
                    avatar_url: None,
                }),
                body: "Fixed typo".to_string(),
                file_path: Some("src/lib.rs".to_string()),
                line: Some(10),
                is_resolved: Some(true),
                is_outdated: Some(false),
                kind: Some("review_comment".to_string()),
                created_at: "2026-01-01T00:02:00Z".to_string(),
                updated_at: "2026-01-01T00:02:00Z".to_string(),
            },
            // Unresolved thread reply (intentionally out of order to verify chronological sort)
            PullRequestComment {
                id: "4".to_string(),
                thread_id: Some("t-open".to_string()),
                thread_node_id: Some("PRRT_open".to_string()),
                author: Some(PullRequestActor {
                    login: "charlie".to_string(),
                    display_name: None,
                    avatar_url: None,
                }),
                body: "Good point, also check empty strings.".to_string(),
                file_path: Some("src/parser.rs".to_string()),
                line: Some(42),
                is_resolved: Some(false),
                is_outdated: Some(false),
                kind: Some("review_comment".to_string()),
                created_at: "2026-01-01T00:05:00Z".to_string(),
                updated_at: "2026-01-01T00:05:00Z".to_string(),
            },
            // Unresolved thread root
            PullRequestComment {
                id: "3".to_string(),
                thread_id: Some("t-open".to_string()),
                thread_node_id: Some("PRRT_open".to_string()),
                author: Some(PullRequestActor {
                    login: "alice".to_string(),
                    display_name: None,
                    avatar_url: None,
                }),
                body: "Please handle None gracefully here.".to_string(),
                file_path: Some("src/parser.rs".to_string()),
                line: Some(42),
                is_resolved: Some(false),
                is_outdated: Some(false),
                kind: Some("review_comment".to_string()),
                created_at: "2026-01-01T00:03:00Z".to_string(),
                updated_at: "2026-01-01T00:03:00Z".to_string(),
            },
        ],
        capabilities: PullRequestCapabilities {
            create: true,
            comment: true,
            review: true,
            merge: true,
            diff: true,
            checks: true,
            draft: true,
            resolve_threads: true,
        },
    };

    let res = extract_unresolved_review_threads(&detail);
    assert_eq!(res.pr_number, 18);
    assert_eq!(res.unresolved_count, 1);
    assert_eq!(res.threads.len(), 1);
    let t = &res.threads[0];
    assert_eq!(t.thread_id, "t-open");
    assert_eq!(t.thread_node_id.as_deref(), Some("PRRT_open"));
    assert_eq!(t.file_path.as_deref(), Some("src/parser.rs"));
    assert_eq!(t.line, Some(42));
    assert_eq!(t.author.as_ref().map(|a| a.login.as_str()), Some("alice"));
    assert_eq!(t.body, "Please handle None gracefully here.");
    assert_eq!(t.replies.len(), 1);
    assert_eq!(t.replies[0].body, "Good point, also check empty strings.");
}

#[tokio::test]
async fn source_control_manager_resolves_pr_from_session_link_and_branch() {
    let base = spawn_mock_server(|method, path, _body| {
        if method == "GET" && path.starts_with("/repos/acme/app/pulls?") {
            return (
                200,
                MockBody::Json(json!([{
                    "number": 55,
                    "title": "Branch PR",
                    "html_url": "https://github.com/acme/app/pull/55",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/from-branch", "sha": "sha55" },
                    "base": { "ref": "main" },
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                }])),
            );
        }
        (404, MockBody::Json(json!({ "message": "not found" })))
    })
    .await;

    let db = init_memory_db().await.unwrap();
    let secret_store = Arc::new(SecretStore::ephemeral());
    secret_store
        .upsert_secret(&db, "sc_gh_token", "ghp_test_token", None)
        .await
        .unwrap();

    // Insert project & session rows so foreign keys succeed
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO projects (id, name, working_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind("proj-1")
        .bind("Test Project")
        .bind(".")
        .bind(&now)
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO sessions (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind("sess-1")
        .bind("proj-1")
        .bind("PR Session")
        .bind(&now)
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "sc_gh_token",
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        "proj-1",
        SourceControlProviderKind::Github,
        "github.com",
        "acme/app",
        "acme/app",
        "main",
        false,
        true,
    )
    .await
    .unwrap();
    upsert_session_source_control_link(
        &db,
        "sess-1",
        "pull_request",
        SourceControlProviderKind::Github,
        "github.com",
        "acme/app",
        "99",
        "Linked PR",
        "https://github.com/acme/app/pull/99",
        "open",
        "manual",
    )
    .await
    .unwrap();

    let mut manager = SourceControlManager::default();
    manager.github = GitHubClient::new(reqwest::Client::new(), Some(base));

    // 1. Resolves from session link when number is None
    let from_session = manager
        .resolve_pull_request_number(&db, &secret_store, "proj-1", None, None, Some("sess-1"))
        .await
        .unwrap();
    assert_eq!(from_session, 99);

    // 2. Resolves from branch when no session link is passed
    let from_branch = manager
        .resolve_pull_request_number(
            &db,
            &secret_store,
            "proj-1",
            None,
            Some("feat/from-branch"),
            None,
        )
        .await
        .unwrap();
    assert_eq!(from_branch, 55);
}

#[test]
fn revert_git_file_restores_modified_deleted_staged_and_removes_untracked() {
    let repo = init_temp_git_repo("file");
    let root = repo.path();
    let root_str = root.to_str().unwrap();

    let tracked = root.join("src").join("main.rs");
    std::fs::create_dir_all(tracked.parent().unwrap()).unwrap();
    std::fs::write(&tracked, "fn main() {\n    println!(\"v1\");\n}\n").unwrap();

    assert!(Command::new("git")
        .args(["-C", root_str, "add", "."])
        .status()
        .unwrap()
        .success());
    assert!(Command::new("git")
        .args(["-C", root_str, "commit", "-m", "initial"])
        .status()
        .unwrap()
        .success());

    // 1. Modified + staged tracked file -> restored from HEAD
    std::fs::write(&tracked, "fn main() {\n    println!(\"v2\");\n}\n").unwrap();
    assert!(Command::new("git")
        .args(["-C", root_str, "add", "src/main.rs"])
        .status()
        .unwrap()
        .success());
    let res = revert_git_file(root_str, "src/main.rs").unwrap();
    assert_eq!(res.action, "restored_from_head");
    assert_eq!(
        std::fs::read_to_string(&tracked).unwrap(),
        "fn main() {\n    println!(\"v1\");\n}\n"
    );

    // 2. Deleted tracked file -> restored from HEAD
    std::fs::remove_file(&tracked).unwrap();
    let res = revert_git_file(root_str, "src/main.rs").unwrap();
    assert_eq!(res.action, "restored_from_head");
    assert!(tracked.exists());

    // 3. Untracked new file -> deleted
    let untracked = root.join("scratch.txt");
    std::fs::write(&untracked, "temporary").unwrap();
    let res = revert_git_file(root_str, "scratch.txt").unwrap();
    assert_eq!(res.action, "deleted_untracked");
    assert!(!untracked.exists());
}

#[test]
fn revert_git_hunk_reverts_only_target_hunk_and_preserves_other_hunks() {
    let repo = init_temp_git_repo("hunk");
    let root = repo.path();
    let root_str = root.to_str().unwrap();

    let file = root.join("notes.txt");
    let original = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n";
    std::fs::write(&file, original).unwrap();

    assert!(Command::new("git")
        .args(["-C", root_str, "add", "notes.txt"])
        .status()
        .unwrap()
        .success());
    assert!(Command::new("git")
        .args(["-C", root_str, "commit", "-m", "initial"])
        .status()
        .unwrap()
        .success());

    // Modify two separate regions (top and bottom)
    let modified =
        "line1-edited\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10-edited\n";
    std::fs::write(&file, modified).unwrap();

    // Revert ONLY the first hunk
    let first_hunk = "@@ -1,3 +1,3 @@\n-line1\n+line1-edited\n line2\n line3";
    let res = revert_git_hunk(root_str, "notes.txt", first_hunk).unwrap();
    assert_eq!(res.action, "reverted_hunk");

    let after = std::fs::read_to_string(&file).unwrap();
    assert_eq!(
        after,
        "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10-edited\n"
    );
}

#[test]
fn revert_path_validation_blocks_traversal_absolute_and_git_dir() {
    let repo = init_temp_git_repo("security");
    let canonical = std::fs::canonicalize(repo.path()).unwrap();
    let root_str = repo.path().to_str().unwrap();

    assert!(validate_repo_relative_path(&canonical, "../secret.txt").is_err());
    assert!(validate_repo_relative_path(&canonical, "a/../../secret.txt").is_err());
    assert!(validate_repo_relative_path(&canonical, "/etc/passwd").is_err());
    assert!(validate_repo_relative_path(&canonical, "C:\\Windows\\win.ini").is_err());
    assert!(validate_repo_relative_path(&canonical, ".git/config").is_err());
    assert!(validate_repo_relative_path(&canonical, ".GIT/HEAD").is_err());
    assert!(validate_repo_relative_path(&canonical, "bad\0path.rs").is_err());
    assert!(validate_repo_relative_path(&canonical, "   ").is_err());

    // Reject multi-file / multi-hunk patches
    let multi_hunk = "@@ -1,1 +1,1 @@\n-a\n+b\n@@ -10,1 +10,1 @@\n-c\n+d";
    assert!(revert_git_hunk(root_str, "notes.txt", multi_hunk).is_err());

    let multi_file = "diff --git a/a.txt b/a.txt\n@@ -1,1 +1,1 @@\n-a\n+b\ndiff --git a/b.txt b/b.txt\n@@ -1,1 +1,1 @@\n-c\n+d";
    assert!(revert_git_hunk(root_str, "a.txt", multi_file).is_err());
}
