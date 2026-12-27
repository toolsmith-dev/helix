use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service;
use helix_core::source_control::azure_devops::AzureDevOpsClient;
use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::github::GitHubClient;
use helix_core::source_control::gitlab::GitLabClient;
use helix_core::source_control::http_resilience::{
    compute_retry_delay, parse_rate_limit_headers, HttpResilience, RetryPolicy,
};
use helix_core::source_control::{
    upsert_project_source_control, upsert_source_control_config, CacheTtlConfig, CreateIssueInput,
    CreatePullRequestInput, CrossProjectPullRequestFilter, IssueListFilter, MergeMethod,
    PullRequestListFilter, PullRequestProvider, RepoTarget, ReviewVerdict, SourceControlCache,
    SourceControlErrorKind, SourceControlManager, SourceControlProviderKind,
};

struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl MockResponse {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: value.to_string(),
        }
    }

    fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    fn not_modified() -> Self {
        Self {
            status: 304,
            headers: Vec::new(),
            body: String::new(),
        }
    }
}

async fn spawn_mock_http_server(
    handler: impl Fn(String, String, HashMap<String, String>, String) -> MockResponse
        + Send
        + Sync
        + 'static,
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
                let mut headers = HashMap::new();
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).await.unwrap_or(0);
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        let key = k.trim().to_ascii_lowercase();
                        let val = v.trim().to_string();
                        if key == "content-length" {
                            content_len = val.parse().unwrap_or(0);
                        }
                        headers.insert(key, val);
                    }
                }
                let mut body_bytes = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut body_bytes).await;
                }
                let body = String::from_utf8_lossy(&body_bytes).to_string();
                let resp = h(method, target, headers, body);
                let reason = match resp.status {
                    200 => "OK",
                    201 => "Created",
                    304 => "Not Modified",
                    403 => "Forbidden",
                    429 => "Too Many Requests",
                    _ => "Error",
                };
                let mut raw = format!("HTTP/1.1 {} {}\r\n", resp.status, reason);
                for (k, v) in &resp.headers {
                    raw.push_str(&format!("{}: {}\r\n", k, v));
                }
                if resp.status != 304 {
                    raw.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
                }
                raw.push_str("Connection: close\r\n\r\n");
                if resp.status != 304 {
                    raw.push_str(&resp.body);
                }
                let s = reader.into_inner();
                let _ = s.write_all(raw.as_bytes()).await;
                let _ = s.flush().await;
            });
        }
    });

    format!("http://127.0.0.1:{}", port)
}

fn bearer_cred(token: &str) -> ResolvedCredential {
    ResolvedCredential {
        token: Zeroizing::new(token.to_string()),
        scheme: CredentialScheme::Bearer,
        source: "secret",
    }
}

fn fast_retry_resilience() -> Arc<HttpResilience> {
    Arc::new(HttpResilience::new(RetryPolicy {
        max_retries: 2,
        base_backoff: Duration::from_millis(10),
        max_retry_wait: Duration::from_secs(2),
    }))
}

#[test]
fn parses_github_gitlab_and_azure_devops_rate_limit_headers() {
    let now = 1_750_000_000i64;

    // GitHub headers
    let mut gh = HeaderMap::new();
    gh.insert("x-ratelimit-limit", HeaderValue::from_static("5000"));
    gh.insert("x-ratelimit-remaining", HeaderValue::from_static("42"));
    gh.insert(
        "x-ratelimit-reset",
        HeaderValue::from_static("1750000120"),
    );
    gh.insert("x-ratelimit-resource", HeaderValue::from_static("core"));
    gh.insert("retry-after", HeaderValue::from_static("15"));
    let parsed_gh = parse_rate_limit_headers(&gh, now);
    assert_eq!(parsed_gh.limit, Some(5000));
    assert_eq!(parsed_gh.remaining, Some(42));
    assert_eq!(parsed_gh.reset_unix, Some(1_750_000_120));
    assert!(parsed_gh.reset_at.is_some());
    assert_eq!(parsed_gh.resource.as_deref(), Some("core"));
    assert_eq!(parsed_gh.retry_after_secs, Some(15));

    // GitLab headers
    let mut gl = HeaderMap::new();
    gl.insert("ratelimit-limit", HeaderValue::from_static("2000"));
    gl.insert("ratelimit-remaining", HeaderValue::from_static("1998"));
    gl.insert("ratelimit-reset", HeaderValue::from_static("1750000060"));
    let parsed_gl = parse_rate_limit_headers(&gl, now);
    assert_eq!(parsed_gl.limit, Some(2000));
    assert_eq!(parsed_gl.remaining, Some(1998));
    assert_eq!(parsed_gl.reset_unix, Some(1_750_000_060));
    assert_eq!(parsed_gl.effective_retry_after_secs(now), Some(60));

    // Azure DevOps headers (including fractional x-ratelimit-delay)
    let mut ado = HeaderMap::new();
    ado.insert("x-ratelimit-limit", HeaderValue::from_static("200"));
    ado.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
    ado.insert("x-ratelimit-delay", HeaderValue::from_static("1.4"));
    let parsed_ado = parse_rate_limit_headers(&ado, now);
    assert_eq!(parsed_ado.limit, Some(200));
    assert_eq!(parsed_ado.remaining, Some(0));
    assert_eq!(parsed_ado.retry_after_secs, Some(2));
}

#[test]
fn compute_retry_delay_respects_headers_and_max_wait_cap() {
    let now = 1_750_000_000i64;
    let policy = RetryPolicy {
        max_retries: 2,
        base_backoff: Duration::from_millis(100),
        max_retry_wait: Duration::from_secs(5),
    };

    // Short retry-after -> allowed
    let mut headers = HeaderMap::new();
    headers.insert("retry-after", HeaderValue::from_static("2"));
    let parsed = parse_rate_limit_headers(&headers, now);
    assert_eq!(
        compute_retry_delay(0, &parsed, now, &policy),
        Some(Duration::from_secs(2))
    );

    // Retry-after exceeding max_retry_wait -> fail fast (None)
    let mut long_headers = HeaderMap::new();
    long_headers.insert("retry-after", HeaderValue::from_static("600"));
    let parsed_long = parse_rate_limit_headers(&long_headers, now);
    assert_eq!(compute_retry_delay(0, &parsed_long, now, &policy), None);

    // x-ratelimit-reset within cap -> allowed; beyond cap -> fail fast
    let mut reset_short = HeaderMap::new();
    reset_short.insert(
        "x-ratelimit-reset",
        HeaderValue::from_str(&(now + 3).to_string()).unwrap(),
    );
    let parsed_rs = parse_rate_limit_headers(&reset_short, now);
    assert_eq!(
        compute_retry_delay(0, &parsed_rs, now, &policy),
        Some(Duration::from_secs(3))
    );

    let mut reset_long = HeaderMap::new();
    reset_long.insert(
        "x-ratelimit-reset",
        HeaderValue::from_str(&(now + 300).to_string()).unwrap(),
    );
    let parsed_rl = parse_rate_limit_headers(&reset_long, now);
    assert_eq!(compute_retry_delay(0, &parsed_rl, now, &policy), None);

    // Exponential backoff when no headers present
    let empty = parse_rate_limit_headers(&HeaderMap::new(), now);
    assert_eq!(
        compute_retry_delay(0, &empty, now, &policy),
        Some(Duration::from_millis(100))
    );
    assert_eq!(
        compute_retry_delay(1, &empty, now, &policy),
        Some(Duration::from_millis(200))
    );
    // Retries exhausted
    assert_eq!(compute_retry_delay(2, &empty, now, &policy), None);
}

#[tokio::test]
async fn github_rest_etag_if_none_match_and_304_not_modified() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let base = spawn_mock_http_server(move |_method, _target, headers, _body| {
        let n = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 1 {
            assert!(!headers.contains_key("if-none-match"));
            MockResponse::json(
                200,
                json!([{
                    "number": 7,
                    "title": "ETag PR",
                    "html_url": "https://github.com/acme/app/pull/7",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/etag" },
                    "base": { "ref": "main" },
                    "user": { "login": "alice" },
                    "labels": [],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }]),
            )
            .with_header("ETag", "\"gh-etag-v1\"")
            .with_header("x-ratelimit-limit", "5000")
            .with_header("x-ratelimit-remaining", "4999")
        } else {
            assert_eq!(
                headers.get("if-none-match").map(String::as_str),
                Some("\"gh-etag-v1\"")
            );
            MockResponse::not_modified()
                .with_header("ETag", "\"gh-etag-v1\"")
                .with_header("x-ratelimit-limit", "5000")
                .with_header("x-ratelimit-remaining", "4999")
        }
    })
    .await;

    let resilience = fast_retry_resilience();
    let client =
        GitHubClient::new(reqwest::Client::new(), Some(base)).with_resilience(resilience.clone());
    let target = RepoTarget {
        host: "github.com".into(),
        repo_path: "acme/app".into(),
    };
    let cred = bearer_cred("ghp_test");

    let first = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].title, "ETag PR");

    let second = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].title, "ETag PR");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(resilience.etag_cache_len().await, 1);
}

#[tokio::test]
async fn gitlab_rest_etag_304_preserves_pagination_headers() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let base = spawn_mock_http_server(move |_method, _target, headers, _body| {
        let n = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 1 {
            MockResponse::json(
                200,
                json!([{
                    "iid": 12,
                    "title": "GitLab ETag MR",
                    "web_url": "https://gitlab.com/acme/app/-/merge_requests/12",
                    "state": "opened",
                    "draft": false,
                    "source_branch": "feat/gl",
                    "target_branch": "main",
                    "author": { "username": "bob", "name": "Bob" },
                    "labels": [],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }]),
            )
            .with_header("ETag", "W/\"gl-v1\"")
            .with_header("x-next-page", "2")
            .with_header("x-total", "42")
        } else {
            assert_eq!(
                headers.get("if-none-match").map(String::as_str),
                Some("W/\"gl-v1\"")
            );
            MockResponse::not_modified()
        }
    })
    .await;

    let client = GitLabClient::new(reqwest::Client::new(), Some(base))
        .with_resilience(fast_retry_resilience());
    let target = RepoTarget {
        host: "gitlab.com".into(),
        repo_path: "acme/app".into(),
    };
    let cred = bearer_cred("glpat-test");

    let first = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert!(first.has_more);
    assert_eq!(first.next_cursor.as_deref(), Some("2"));
    assert_eq!(first.total_count, Some(42));

    let second = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].title, "GitLab ETag MR");
    assert!(second.has_more);
    assert_eq!(second.next_cursor.as_deref(), Some("2"));
    assert_eq!(second.total_count, Some(42));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn azure_devops_etag_if_none_match_and_304_not_modified() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let base = spawn_mock_http_server(move |_method, target, headers, _body| {
        if target.contains("_apis/connectionData") {
            return MockResponse::json(
                200,
                json!({
                    "authenticatedUser": {
                        "id": "user-1",
                        "providerDisplayName": "Alice"
                    }
                }),
            )
            .with_header("ETag", "\"ado-conn-1\"");
        }
        let n = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 1 {
            MockResponse::json(
                200,
                json!({
                    "value": [{
                        "pullRequestId": 99,
                        "title": "ADO ETag PR",
                        "status": "active",
                        "isDraft": false,
                        "sourceRefName": "refs/heads/feat/ado",
                        "targetRefName": "refs/heads/main",
                        "creationDate": "2026-01-01T00:00:00Z"
                    }]
                }),
            )
            .with_header("ETag", "\"ado-prs-1\"")
        } else {
            assert_eq!(
                headers.get("if-none-match").map(String::as_str),
                Some("\"ado-prs-1\"")
            );
            MockResponse::not_modified()
        }
    })
    .await;

    let client = AzureDevOpsClient::new(reqwest::Client::new(), Some(base))
        .with_resilience(fast_retry_resilience());
    let target = RepoTarget {
        host: "dev.azure.com".into(),
        repo_path: "org/proj/repo".into(),
    };
    let cred = bearer_cred("ado-token");

    let first = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].number, 99);

    let second = client
        .list_pull_requests(&target, &cred, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].title, "ADO ETag PR");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn github_retries_on_429_and_403_rate_limit_and_fails_fast_when_wait_exceeds_cap() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let base = spawn_mock_http_server(move |_method, _target, _headers, _body| {
        let n = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        match n {
            1 => MockResponse::json(429, json!({ "message": "secondary rate limit" }))
                .with_header("retry-after", "0")
                .with_header("x-ratelimit-limit", "5000")
                .with_header("x-ratelimit-remaining", "0"),
            2 => MockResponse::json(403, json!({ "message": "API rate limit exceeded" }))
                .with_header("x-ratelimit-limit", "5000")
                .with_header("x-ratelimit-remaining", "0")
                .with_header("retry-after", "0"),
            3 => MockResponse::json(200, json!({ "login": "octocat" }))
                .with_header("x-ratelimit-limit", "5000")
                .with_header("x-ratelimit-remaining", "4950")
                .with_header(
                    "x-ratelimit-reset",
                    (Utc::now().timestamp() + 3600).to_string(),
                ),
            _ => MockResponse::json(429, json!({ "message": "long lockout" }))
                .with_header("retry-after", "3600")
                .with_header("x-ratelimit-limit", "5000")
                .with_header("x-ratelimit-remaining", "0"),
        }
    })
    .await;

    let resilience = fast_retry_resilience();
    let client =
        GitHubClient::new(reqwest::Client::new(), Some(base)).with_resilience(resilience.clone());
    let cred = bearer_cred("ghp_retry");

    // Attempts 1 (429) and 2 (403 rate limit) retry automatically and succeed on attempt 3
    let login = client.probe_viewer("github.com", &cred).await.unwrap();
    assert_eq!(login, "octocat");
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    let snapshots = resilience.list_rate_limit_budgets().await;
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0].provider, SourceControlProviderKind::Github);
    assert_eq!(snapshots[0].limit, Some(5000));
    assert_eq!(snapshots[0].remaining, Some(4950));
    assert!(!snapshots[0].is_rate_limited);

    // Attempt 4 returns retry-after: 3600 (> 2s cap) -> fails fast without sleeping 3600s
    let started = Instant::now();
    let err = client.probe_viewer("github.com", &cred).await.unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(err.kind, SourceControlErrorKind::RateLimited);
    assert_eq!(err.retry_after_secs, Some(3600));

    let after = resilience.list_rate_limit_budgets().await;
    assert!(after[0].is_rate_limited);
    assert_eq!(after[0].retry_after_secs, Some(3600));
}

#[tokio::test]
async fn gitlab_and_azure_devops_retry_on_429_and_track_rate_limit_budget() {
    let gl_calls = Arc::new(AtomicUsize::new(0));
    let gl_calls_srv = Arc::clone(&gl_calls);
    let gl_base = spawn_mock_http_server(move |_method, _target, _headers, _body| {
        let n = gl_calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 1 {
            MockResponse::json(429, json!({ "message": "Too many requests" }))
                .with_header("retry-after", "0")
                .with_header("ratelimit-limit", "2000")
                .with_header("ratelimit-remaining", "0")
        } else {
            MockResponse::json(200, json!({ "username": "gl-user" }))
                .with_header("ratelimit-limit", "2000")
                .with_header("ratelimit-remaining", "1999")
        }
    })
    .await;

    let ado_calls = Arc::new(AtomicUsize::new(0));
    let ado_calls_srv = Arc::clone(&ado_calls);
    let ado_base = spawn_mock_http_server(move |_method, _target, _headers, _body| {
        let n = ado_calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 1 {
            MockResponse::json(429, json!({ "message": "VS403463 rate limit" }))
                .with_header("x-ratelimit-delay", "0")
                .with_header("x-ratelimit-limit", "200")
                .with_header("x-ratelimit-remaining", "0")
        } else {
            MockResponse::json(
                200,
                json!({ "authenticatedUser": { "providerDisplayName": "ADO User" } }),
            )
            .with_header("x-ratelimit-limit", "200")
            .with_header("x-ratelimit-remaining", "195")
        }
    })
    .await;

    let resilience = fast_retry_resilience();
    let gl_client =
        GitLabClient::new(reqwest::Client::new(), Some(gl_base)).with_resilience(resilience.clone());
    let ado_client = AzureDevOpsClient::new(reqwest::Client::new(), Some(ado_base))
        .with_resilience(resilience.clone());

    let gl_user = gl_client
        .probe_viewer("gitlab.com", &bearer_cred("glpat"))
        .await
        .unwrap();
    assert_eq!(gl_user, "gl-user");
    assert_eq!(gl_calls.load(Ordering::SeqCst), 2);

    let ado_user = ado_client
        .probe_viewer("dev.azure.com", Some("org"), &bearer_cred("ado"))
        .await
        .unwrap();
    assert_eq!(ado_user, "ADO User");
    assert_eq!(ado_calls.load(Ordering::SeqCst), 2);

    let budgets = resilience.list_rate_limit_budgets().await;
    assert_eq!(budgets.len(), 2);
    let ado_budget = budgets
        .iter()
        .find(|b| b.provider == SourceControlProviderKind::AzureDevops)
        .unwrap();
    assert_eq!(ado_budget.limit, Some(200));
    assert_eq!(ado_budget.remaining, Some(195));
    let gl_budget = budgets
        .iter()
        .find(|b| b.provider == SourceControlProviderKind::Gitlab)
        .unwrap();
    assert_eq!(gl_budget.limit, Some(2000));
    assert_eq!(gl_budget.remaining, Some(1999));
}

#[tokio::test]
async fn manager_caches_reads_supports_force_refresh_swr_and_write_invalidation() {
    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    let project = service::create_project(
        &db,
        "CacheTest".into(),
        "".into(),
        "".into(),
        "/tmp/cache-test".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    secrets
        .upsert_secret(&db, "gh_token_cache", "ghp_cache_test", None)
        .await
        .unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "gh_token_cache",
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &project.id,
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

    let pr_list_calls = Arc::new(AtomicUsize::new(0));
    let pr_detail_calls = Arc::new(AtomicUsize::new(0));
    let pr_diff_calls = Arc::new(AtomicUsize::new(0));
    let issue_list_calls = Arc::new(AtomicUsize::new(0));
    let issue_detail_calls = Arc::new(AtomicUsize::new(0));

    let pr_list_srv = Arc::clone(&pr_list_calls);
    let pr_detail_srv = Arc::clone(&pr_detail_calls);
    let pr_diff_srv = Arc::clone(&pr_diff_calls);
    let issue_list_srv = Arc::clone(&issue_list_calls);
    let issue_detail_srv = Arc::clone(&issue_detail_calls);

    let base = spawn_mock_http_server(move |method, target, _headers, _body| {
        if method == "GET" && target.starts_with("/repos/acme/app/pulls?") {
            let n = pr_list_srv.fetch_add(1, Ordering::SeqCst) + 1;
            return MockResponse::json(
                200,
                json!([{
                    "number": 10,
                    "title": format!("PR v{}", n),
                    "html_url": "https://github.com/acme/app/pull/10",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/cache" },
                    "base": { "ref": "main" },
                    "user": { "login": "alice" },
                    "labels": [],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }]),
            );
        }
        if method == "GET" && target == "/repos/acme/app/pulls/10" {
            let n = pr_detail_srv.fetch_add(1, Ordering::SeqCst) + 1;
            return MockResponse::json(
                200,
                json!({
                    "number": 10,
                    "title": format!("Detail v{}", n),
                    "body": "Body",
                    "html_url": "https://github.com/acme/app/pull/10",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/cache", "sha": "abc123" },
                    "base": { "ref": "main" },
                    "user": { "login": "alice" },
                    "labels": [],
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }),
            );
        }
        if method == "GET" && target.starts_with("/repos/acme/app/pulls/10/files") {
            let n = pr_diff_srv.fetch_add(1, Ordering::SeqCst) + 1;
            return MockResponse::json(
                200,
                json!([{
                    "filename": format!("src/v{}.rs", n),
                    "status": "modified",
                    "additions": 3,
                    "deletions": 1,
                    "patch": "@@ -1 +1 @@\n-a\n+b"
                }]),
            );
        }
        if method == "GET" && target.starts_with("/repos/acme/app/issues?") {
            let n = issue_list_srv.fetch_add(1, Ordering::SeqCst) + 1;
            return MockResponse::json(
                200,
                json!([{
                    "number": 5,
                    "title": format!("Issue v{}", n),
                    "html_url": "https://github.com/acme/app/issues/5",
                    "state": "open",
                    "user": { "login": "alice" },
                    "assignees": [],
                    "labels": [],
                    "comments": 0,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-02T00:00:00Z"
                }]),
            );
        }
        if method == "GET" && target == "/repos/acme/app/issues/5" {
            let n = issue_detail_srv.fetch_add(1, Ordering::SeqCst) + 1;
            return MockResponse::json(
                200,
                json!({
                    "number": 5,
                    "title": format!("Issue Detail v{}", n),
                    "body": "Issue body",
                    "html_url": "https://github.com/acme/app/issues/5",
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
        if method == "POST" && target == "/repos/acme/app/issues/10/comments" {
            return MockResponse::json(
                201,
                json!({
                    "id": 999,
                    "body": "LGTM",
                    "user": { "login": "alice" },
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "POST" && target == "/repos/acme/app/pulls" {
            return MockResponse::json(
                201,
                json!({
                    "number": 11,
                    "title": "New PR",
                    "html_url": "https://github.com/acme/app/pull/11",
                    "state": "open",
                    "draft": false,
                    "head": { "ref": "feat/new" },
                    "base": { "ref": "main" },
                    "user": { "login": "alice" },
                    "labels": [],
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "POST" && target == "/repos/acme/app/issues" {
            return MockResponse::json(
                201,
                json!({
                    "number": 6,
                    "title": "New Issue",
                    "html_url": "https://github.com/acme/app/issues/6",
                    "state": "open",
                    "user": { "login": "alice" },
                    "assignees": [],
                    "labels": [],
                    "comments": 0,
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "POST" && target == "/repos/acme/app/issues/5/comments" {
            return MockResponse::json(
                201,
                json!({
                    "id": 1001,
                    "body": "Noted",
                    "user": { "login": "alice" },
                    "created_at": "2026-01-03T00:00:00Z",
                    "updated_at": "2026-01-03T00:00:00Z"
                }),
            );
        }
        if method == "PATCH" && target == "/repos/acme/app/issues/5" {
            return MockResponse::json(200, json!({ "number": 5, "state": "closed" }));
        }
        if method == "PUT" && target == "/repos/acme/app/pulls/10/merge" {
            return MockResponse::json(200, json!({ "merged": true }));
        }
        if method == "POST" && target == "/repos/acme/app/pulls/10/reviews" {
            return MockResponse::json(200, json!({ "id": 1 }));
        }
        // Empty arrays for secondary endpoints (comments, reviews, checks, status)
        MockResponse::json(200, json!([]))
    })
    .await;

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

    let mgr = SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(base)),
        GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), None),
        cache,
        fast_retry_resilience(),
    );

    // 1. PR list cache hit + force_refresh
    let p1 = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(p1.items[0].title, "PR v1");
    let p2 = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(p2.items[0].title, "PR v1");
    assert_eq!(pr_list_calls.load(Ordering::SeqCst), 1);

    let p3 = mgr
        .list_pull_requests_with_refresh(
            &db,
            &secrets,
            &project.id,
            &PullRequestListFilter::default(),
            true,
        )
        .await
        .unwrap();
    assert_eq!(p3.items[0].title, "PR v2");
    assert_eq!(pr_list_calls.load(Ordering::SeqCst), 2);

    // 2. Cross-project PR list cache hit
    let cp1 = mgr
        .list_all_pull_requests(&db, &secrets, &CrossProjectPullRequestFilter::default())
        .await
        .unwrap();
    assert_eq!(cp1.items[0].pr.title, "PR v3");
    let cp2 = mgr
        .list_all_pull_requests(&db, &secrets, &CrossProjectPullRequestFilter::default())
        .await
        .unwrap();
    assert_eq!(cp2.items[0].pr.title, "PR v3");
    assert_eq!(pr_list_calls.load(Ordering::SeqCst), 3);

    // 3. PR detail & diff cache hits
    let d1 = mgr
        .get_pull_request(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(d1.summary.title, "Detail v1");
    let d2 = mgr
        .get_pull_request(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(d2.summary.title, "Detail v1");
    assert_eq!(pr_detail_calls.load(Ordering::SeqCst), 1);

    let diff1 = mgr
        .get_pull_request_diff(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(diff1[0].path, "src/v1.rs");
    let diff2 = mgr
        .get_pull_request_diff(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(diff2[0].path, "src/v1.rs");
    assert_eq!(pr_diff_calls.load(Ordering::SeqCst), 1);

    // 4. Write invalidation on PR comment invalidates PR detail, diff, project PR list, and cross-project PR list
    mgr.comment_on_pull_request(&db, &secrets, &project.id, 10, "LGTM", None)
        .await
        .unwrap();
    let d3 = mgr
        .get_pull_request(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(d3.summary.title, "Detail v2");
    assert_eq!(pr_detail_calls.load(Ordering::SeqCst), 2);
    let p4 = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(p4.items[0].title, "PR v4");

    // 5. Create PR invalidates PR lists
    mgr.create_pull_request(
        &db,
        &secrets,
        &project.id,
        &CreatePullRequestInput {
            title: "New PR".into(),
            body: "".into(),
            head_branch: "feat/new".into(),
            base_branch: "main".into(),
            is_draft: Some(false),
        },
    )
    .await
    .unwrap();
    let p5 = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(p5.items[0].title, "PR v5");

    // 6. Submit review & merge invalidate PR caches
    mgr.submit_review(&db, &secrets, &project.id, 10, ReviewVerdict::Approve, None)
        .await
        .unwrap();
    let d4 = mgr
        .get_pull_request(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(d4.summary.title, "Detail v3");

    mgr.merge_pull_request(&db, &secrets, &project.id, 10, MergeMethod::Squash, None)
        .await
        .unwrap();
    let d5 = mgr
        .get_pull_request(&db, &secrets, &project.id, 10)
        .await
        .unwrap();
    assert_eq!(d5.summary.title, "Detail v4");

    // 7. Issue list & detail caching + write invalidation
    let il1 = mgr
        .list_issues(&db, &secrets, &project.id, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(il1.items[0].title, "Issue v1");
    let il2 = mgr
        .list_issues(&db, &secrets, &project.id, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(il2.items[0].title, "Issue v1");
    assert_eq!(issue_list_calls.load(Ordering::SeqCst), 1);

    let id1 = mgr.get_issue(&db, &secrets, &project.id, "5").await.unwrap();
    assert_eq!(id1.summary.title, "Issue Detail v1");
    let id2 = mgr.get_issue(&db, &secrets, &project.id, "5").await.unwrap();
    assert_eq!(id2.summary.title, "Issue Detail v1");
    assert_eq!(issue_detail_calls.load(Ordering::SeqCst), 1);

    mgr.comment_on_issue(&db, &secrets, &project.id, "5", "Noted")
        .await
        .unwrap();
    let id3 = mgr.get_issue(&db, &secrets, &project.id, "5").await.unwrap();
    assert_eq!(id3.summary.title, "Issue Detail v2");
    let il3 = mgr
        .list_issues(&db, &secrets, &project.id, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(il3.items[0].title, "Issue v2");

    mgr.create_issue(
        &db,
        &secrets,
        &project.id,
        &CreateIssueInput {
            title: "New Issue".into(),
            body: "Body".into(),
            labels: None,
            work_item_type: None,
        },
    )
    .await
    .unwrap();
    let il4 = mgr
        .list_issues(&db, &secrets, &project.id, &IssueListFilter::default())
        .await
        .unwrap();
    assert_eq!(il4.items[0].title, "Issue v3");

    mgr.update_issue_state(&db, &secrets, &project.id, "5", "closed")
        .await
        .unwrap();
    let id4 = mgr.get_issue(&db, &secrets, &project.id, "5").await.unwrap();
    assert_eq!(id4.summary.title, "Issue Detail v3");
}

#[tokio::test]
async fn manager_stale_while_revalidate_returns_immediately_and_deduplicates_background_refresh() {
    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    let project = service::create_project(
        &db,
        "SwrTest".into(),
        "".into(),
        "".into(),
        "/tmp/swr-test".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    secrets
        .upsert_secret(&db, "gh_token_swr", "ghp_swr_test", None)
        .await
        .unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "gh_token_swr",
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &project.id,
        SourceControlProviderKind::Github,
        "github.com",
        "acme/swr",
        "acme/swr",
        "main",
        false,
        true,
    )
    .await
    .unwrap();

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let base = spawn_mock_http_server(move |_method, _target, _headers, _body| {
        let n = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
        if n > 1 {
            // Slight delay on background refresh so concurrent callers hit the deduplication guard
            std::thread::sleep(Duration::from_millis(80));
        }
        MockResponse::json(
            200,
            json!([{
                "number": 1,
                "title": format!("SWR v{}", n),
                "html_url": "https://github.com/acme/swr/pull/1",
                "state": "open",
                "draft": false,
                "head": { "ref": "feat/swr" },
                "base": { "ref": "main" },
                "user": { "login": "alice" },
                "labels": [],
                "created_at": "2026-01-01T00:00:00Z",
                "updated_at": "2026-01-02T00:00:00Z"
            }]),
        )
    })
    .await;

    let cache = SourceControlCache::with_config(CacheTtlConfig {
        pr_list_fresh: Duration::from_millis(300),
        pr_list_stale: Duration::from_secs(5),
        ..CacheTtlConfig::default()
    });

    let mgr = Arc::new(SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(base)),
        GitLabClient::new(reqwest::Client::new(), None),
        AzureDevOpsClient::new(reqwest::Client::new(), None),
        cache,
        fast_retry_resilience(),
    ));

    // Initial cold fetch populates cache with "SWR v1"
    let initial = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(initial.items[0].title, "SWR v1");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // Wait past fresh_ttl (300ms) so entry enters the stale-while-revalidate window
    tokio::time::sleep(Duration::from_millis(340)).await;

    // Fire 3 concurrent reads: all 3 should return stale "SWR v1" immediately,
    // while triggering only ONE deduplicated background refresh.
    let filter = PullRequestListFilter::default();
    let (r1, r2, r3) = tokio::join!(
        mgr.list_pull_requests(&db, &secrets, &project.id, &filter),
        mgr.list_pull_requests(&db, &secrets, &project.id, &filter),
        mgr.list_pull_requests(&db, &secrets, &project.id, &filter),
    );
    assert_eq!(r1.unwrap().items[0].title, "SWR v1");
    assert_eq!(r2.unwrap().items[0].title, "SWR v1");
    assert_eq!(r3.unwrap().items[0].title, "SWR v1");

    // Wait for background refresh (~80ms) to finish while staying well inside the 300ms fresh_ttl
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    // Subsequent read serves the newly refreshed "SWR v2" from fresh cache without triggering a 3rd fetch
    let refreshed = mgr
        .list_pull_requests(&db, &secrets, &project.id, &PullRequestListFilter::default())
        .await
        .unwrap();
    assert_eq!(refreshed.items[0].title, "SWR v2");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
