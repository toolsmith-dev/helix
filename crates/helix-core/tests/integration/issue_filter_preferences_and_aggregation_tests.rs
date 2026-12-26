use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use helix_core::db::init_memory_db;
use helix_core::models::IssueFilterState;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{
    create_issue_filter_preset, create_project, create_session, delete_issue_filter_preset,
    get_issue_view_state, list_issue_filter_presets, list_sessions_for_issue,
    save_issue_view_state, update_issue_filter_preset,
};
use helix_core::source_control::azure_devops::AzureDevOpsClient;
use helix_core::source_control::credentials::{CredentialScheme, ResolvedCredential};
use helix_core::source_control::github::GitHubClient;
use helix_core::source_control::gitlab::GitLabClient;
use helix_core::source_control::{
    upsert_project_source_control, upsert_session_source_control_link, upsert_source_control_config,
    CrossProjectIssueFilter, HttpResilience, IssueListFilter, IssueScope, IssueTracker,
    SourceControlCache, SourceControlManager, SourceControlProviderKind,
};

async fn spawn_mock_http_server(
    handler: impl Fn(String, String, String) -> (u16, Vec<(String, String)>, Value)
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
                let (status, extra_headers, resp_val) = h(method, target, body);
                let resp_body = resp_val.to_string();
                let reason = if status < 300 { "OK" } else { "Error" };
                let mut headers_str = String::new();
                for (k, v) in extra_headers {
                    headers_str.push_str(&format!("{}: {}\r\n", k, v));
                }
                let resp = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    reason,
                    headers_str,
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

#[test]
fn issue_filter_state_defaults_serde_and_sanitization() {
    let default_state = IssueFilterState::default();
    let json = serde_json::to_value(&default_state).expect("serialize default");
    assert_eq!(json["queue"], "all_open");
    assert_eq!(json["stateFilter"], "open");
    assert_eq!(json["projectFilter"], "all");
    assert_eq!(json["providerFilter"], "all");
    assert_eq!(json["assigneeFilter"], "all");
    assert_eq!(json["authorFilter"], "all");
    assert_eq!(json["labelFilter"], "all");
    assert_eq!(json["typeFilter"], "all");
    assert_eq!(json["search"], "");
    assert_eq!(json["sortMode"], "triage");
    assert_eq!(json["groupMode"], "triage");
    assert_eq!(json["density"], "comfortable");

    // Partial JSON deserializes missing fields using Default
    let partial: IssueFilterState =
        serde_json::from_str(r#"{"queue":"assigned_to_me","providerFilter":"gitlab","density":"compact"}"#)
            .expect("deserialize partial");
    assert_eq!(partial.queue, "assigned_to_me");
    assert_eq!(partial.provider_filter, "gitlab");
    assert_eq!(partial.density, "compact");
    assert_eq!(partial.state_filter, "open");
    assert_eq!(partial.sort_mode, "triage");

    // Invalid enum values and blank strings sanitize back to defaults
    let dirty = IssueFilterState {
        queue: "bogus".into(),
        state_filter: "archived".into(),
        project_filter: "   ".into(),
        provider_filter: "bitbucket".into(),
        assignee_filter: "".into(),
        author_filter: "  ".into(),
        label_filter: "".into(),
        type_filter: "  ".into(),
        search: "crash ".into(),
        sort_mode: "random".into(),
        group_mode: "repo".into(),
        density: "huge".into(),
    };
    let clean = dirty.sanitized();
    assert_eq!(clean.queue, "all_open");
    assert_eq!(clean.state_filter, "open");
    assert_eq!(clean.project_filter, "all");
    assert_eq!(clean.provider_filter, "all");
    assert_eq!(clean.assignee_filter, "all");
    assert_eq!(clean.author_filter, "all");
    assert_eq!(clean.label_filter, "all");
    assert_eq!(clean.type_filter, "all");
    assert_eq!(clean.search, "crash ");
    assert_eq!(clean.sort_mode, "triage");
    assert_eq!(clean.group_mode, "triage");
    assert_eq!(clean.density, "comfortable");
}

#[tokio::test]
async fn issue_filter_presets_crud_validation_and_sorting() {
    let db = init_memory_db().await.expect("init memory db");

    assert!(list_issue_filter_presets(&db).await.unwrap().is_empty());

    let err = create_issue_filter_preset(&db, "   ".into(), IssueFilterState::default())
        .await
        .expect_err("empty name should fail");
    assert!(err.contains("empty"));

    let too_long = "a".repeat(81);
    let err = create_issue_filter_preset(&db, too_long, IssueFilterState::default())
        .await
        .expect_err("over-length name should fail");
    assert!(err.contains("80"));

    let p_zebra = create_issue_filter_preset(
        &db,
        "  Zebra Bugs  ".into(),
        IssueFilterState {
            queue: "unassigned".into(),
            type_filter: "Bug".into(),
            density: "compact".into(),
            ..Default::default()
        },
    )
    .await
    .expect("create zebra");
    assert_eq!(p_zebra.name, "Zebra Bugs");
    assert_eq!(p_zebra.filters.queue, "unassigned");
    assert_eq!(p_zebra.filters.type_filter, "Bug");
    assert_eq!(p_zebra.filters.density, "compact");

    let p_alpha = create_issue_filter_preset(
        &db,
        "alpha triage".into(),
        IssueFilterState {
            queue: "assigned_to_me".into(),
            provider_filter: "azure_devops".into(),
            sort_mode: "updated".into(),
            group_mode: "project".into(),
            ..Default::default()
        },
    )
    .await
    .expect("create alpha");

    // Case-insensitive duplicate rejection on create
    let dup_err = create_issue_filter_preset(&db, "ALPHA TRIAGE".into(), IssueFilterState::default())
        .await
        .expect_err("duplicate name should fail");
    assert!(dup_err.contains("already exists"));

    // List ordered case-insensitively by name ASC
    let list = list_issue_filter_presets(&db).await.unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, p_alpha.id);
    assert_eq!(list[1].id, p_zebra.id);

    // Update preset name & filters (sanitizing invalid field)
    let updated = update_issue_filter_preset(
        &db,
        p_zebra.id.clone(),
        "Beta Bugs".into(),
        IssueFilterState {
            queue: "in_progress".into(),
            state_filter: "in_progress".into(),
            sort_mode: "invalid_sort".into(),
            ..Default::default()
        },
    )
    .await
    .expect("update preset");
    assert_eq!(updated.id, p_zebra.id);
    assert_eq!(updated.name, "Beta Bugs");
    assert_eq!(updated.filters.queue, "in_progress");
    assert_eq!(updated.filters.state_filter, "in_progress");
    assert_eq!(updated.filters.sort_mode, "triage");

    // Case-insensitive duplicate rejection on update
    let dup_update = update_issue_filter_preset(
        &db,
        p_zebra.id.clone(),
        "Alpha Triage".into(),
        IssueFilterState::default(),
    )
    .await
    .expect_err("duplicate name on update should fail");
    assert!(dup_update.contains("already exists"));

    // Update non-existent id fails cleanly
    let not_found = update_issue_filter_preset(
        &db,
        "non-existent-id".into(),
        "Valid Name".into(),
        IssueFilterState::default(),
    )
    .await
    .expect_err("missing preset should fail");
    assert!(not_found.contains("not found"));

    // Delete preset
    delete_issue_filter_preset(&db, p_alpha.id.clone())
        .await
        .expect("delete preset");
    let remaining = list_issue_filter_presets(&db).await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, p_zebra.id);
}

#[tokio::test]
async fn issue_view_state_scope_isolation_and_on_delete_set_null() {
    let db = init_memory_db().await.expect("init memory db");

    assert!(get_issue_view_state(&db, "inbox".into())
        .await
        .unwrap()
        .is_none());

    assert!(get_issue_view_state(&db, "   ".into()).await.is_err());
    assert!(
        save_issue_view_state(&db, "".into(), IssueFilterState::default(), None)
            .await
            .is_err()
    );

    let preset = create_issue_filter_preset(
        &db,
        "My Active Issues".into(),
        IssueFilterState {
            queue: "assigned_to_me".into(),
            state_filter: "open".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let saved_inbox = save_issue_view_state(
        &db,
        "inbox".into(),
        preset.filters.clone(),
        Some(preset.id.clone()),
    )
    .await
    .unwrap();
    assert_eq!(saved_inbox.scope_key, "inbox");
    assert_eq!(saved_inbox.active_preset_id.as_deref(), Some(preset.id.as_str()));
    assert_eq!(saved_inbox.filters.queue, "assigned_to_me");

    // Independent scope
    let saved_proj = save_issue_view_state(
        &db,
        "project:proj-1".into(),
        IssueFilterState {
            queue: "closed".into(),
            state_filter: "closed".into(),
            ..Default::default()
        },
        Some("non-existent-preset".into()),
    )
    .await
    .unwrap();
    assert_eq!(saved_proj.scope_key, "project:proj-1");
    assert!(saved_proj.active_preset_id.is_none());
    assert_eq!(saved_proj.filters.queue, "closed");

    // Deleting the referenced preset sets active_preset_id = NULL via FK ON DELETE SET NULL
    delete_issue_filter_preset(&db, preset.id.clone())
        .await
        .unwrap();
    let reloaded = get_issue_view_state(&db, "inbox".into())
        .await
        .unwrap()
        .expect("inbox state still exists");
    assert!(reloaded.active_preset_id.is_none());
    assert_eq!(reloaded.filters.queue, "assigned_to_me");
}

#[tokio::test]
async fn issue_summary_enrichment_across_github_ado_and_gitlab() {
    // 1. GitHub
    let gh_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path == "/user" {
            return (200, vec![], json!({ "login": "octocat" }));
        }
        if method == "GET" && path.starts_with("/repos/acme/app/issues?") {
            return (
                200,
                vec![],
                json!([
                    {
                        "number": 10,
                        "title": "Authored and assigned to viewer",
                        "html_url": "https://github.com/acme/app/issues/10",
                        "state": "open",
                        "user": { "login": "OctoCat" },
                        "assignees": [{ "login": "octocat" }],
                        "labels": [{ "name": "bug", "color": "d73a4a" }],
                        "comments": 2,
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-10T00:00:00Z"
                    },
                    {
                        "number": 11,
                        "title": "Someone else's unassigned issue",
                        "html_url": "https://github.com/acme/app/issues/11",
                        "state": "open",
                        "user": { "login": "bob" },
                        "assignees": [],
                        "labels": [],
                        "comments": 0,
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-09T00:00:00Z"
                    }
                ]),
            );
        }
        (404, vec![], json!({ "message": "not found" }))
    })
    .await;

    let gh = GitHubClient::new(reqwest::Client::new(), Some(gh_base));
    let gh_page = gh
        .list_issues(
            &IssueScope {
                host: "github.com".into(),
                scope: "acme/app".into(),
            },
            &dummy_cred(CredentialScheme::Bearer),
            &IssueListFilter::default(),
        )
        .await
        .expect("github list_issues");
    assert_eq!(gh_page.items.len(), 2);
    assert_eq!(gh_page.items[0].is_authored_by_viewer, Some(true));
    assert_eq!(gh_page.items[0].is_assigned_to_viewer, Some(true));
    assert_eq!(gh_page.items[1].is_authored_by_viewer, Some(false));
    assert_eq!(gh_page.items[1].is_assigned_to_viewer, Some(false));

    // 2. Azure DevOps
    let ado_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path.contains("/_apis/connectionData") {
            return (
                200,
                vec![],
                json!({
                    "authenticatedUser": {
                        "id": "ado-user-1",
                        "providerDisplayName": "Jane Doe",
                        "uniqueName": "jane@contoso.com"
                    }
                }),
            );
        }
        if method == "POST" && path.contains("/_apis/wit/wiql") {
            return (
                200,
                vec![],
                json!({
                    "workItems": [{ "id": 101 }, { "id": 102 }]
                }),
            );
        }
        if method == "POST" && path.contains("/_apis/wit/workitemsbatch") {
            return (
                200,
                vec![],
                json!({
                    "value": [
                        {
                            "id": 101,
                            "fields": {
                                "System.Title": "ADO item assigned to Jane",
                                "System.State": "Active",
                                "System.WorkItemType": "Bug",
                                "System.CreatedBy": {
                                    "id": "other-user",
                                    "displayName": "Bob Smith",
                                    "uniqueName": "bob@contoso.com"
                                },
                                "System.AssignedTo": {
                                    "id": "ado-user-1",
                                    "displayName": "Jane Doe",
                                    "uniqueName": "jane@contoso.com"
                                },
                                "System.CommentCount": 1,
                                "System.CreatedDate": "2026-12-01T00:00:00Z",
                                "System.ChangedDate": "2026-12-11T00:00:00Z"
                            }
                        },
                        {
                            "id": 102,
                            "fields": {
                                "System.Title": "ADO item authored by Jane",
                                "System.State": "New",
                                "System.WorkItemType": "Task",
                                "System.CreatedBy": "Jane Doe <jane@contoso.com>",
                                "System.CommentCount": 0,
                                "System.CreatedDate": "2026-12-02T00:00:00Z",
                                "System.ChangedDate": "2026-12-10T00:00:00Z"
                            }
                        }
                    ]
                }),
            );
        }
        (404, vec![], json!({ "message": "not found" }))
    })
    .await;

    let ado = AzureDevOpsClient::new(reqwest::Client::new(), Some(ado_base));
    let ado_page = ado
        .list_issues(
            &IssueScope {
                host: "dev.azure.com".into(),
                scope: "myorg/myproj".into(),
            },
            &dummy_cred(CredentialScheme::BasicPat),
            &IssueListFilter::default(),
        )
        .await
        .expect("ado list_issues");
    assert_eq!(ado_page.items.len(), 2);
    assert_eq!(ado_page.items[0].is_authored_by_viewer, Some(false));
    assert_eq!(ado_page.items[0].is_assigned_to_viewer, Some(true));
    assert_eq!(ado_page.items[0].state_category, "in_progress");
    assert_eq!(ado_page.items[1].is_authored_by_viewer, Some(true));
    assert_eq!(ado_page.items[1].is_assigned_to_viewer, Some(false));

    // 3. GitLab
    let gl_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path == "/user" {
            return (200, vec![], json!({ "username": "gl_alice" }));
        }
        if method == "GET" && path.contains("/projects/group%2Frepo/issues") {
            return (
                200,
                vec![],
                json!([
                    {
                        "iid": 5,
                        "title": "GitLab issue assigned to alice",
                        "web_url": "https://gitlab.com/group/repo/-/issues/5",
                        "state": "opened",
                        "author": { "username": "gl_alice" },
                        "assignees": [{ "username": "gl_alice" }],
                        "labels": ["backend"],
                        "user_notes_count": 3,
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-12T00:00:00Z"
                    },
                    {
                        "iid": 6,
                        "title": "GitLab issue by someone else",
                        "web_url": "https://gitlab.com/group/repo/-/issues/6",
                        "state": "opened",
                        "author": { "username": "other" },
                        "assignees": [],
                        "labels": [],
                        "user_notes_count": 0,
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-08T00:00:00Z"
                    }
                ]),
            );
        }
        (404, vec![], json!({ "message": "not found" }))
    })
    .await;

    let gl = GitLabClient::new(reqwest::Client::new(), Some(gl_base));
    let gl_page = gl
        .list_issues(
            &IssueScope {
                host: "gitlab.com".into(),
                scope: "group/repo".into(),
            },
            &dummy_cred(CredentialScheme::Bearer),
            &IssueListFilter::default(),
        )
        .await
        .expect("gitlab list_issues");
    assert_eq!(gl_page.items.len(), 2);
    assert_eq!(gl_page.items[0].is_authored_by_viewer, Some(true));
    assert_eq!(gl_page.items[0].is_assigned_to_viewer, Some(true));
    assert_eq!(gl_page.items[1].is_authored_by_viewer, Some(false));
    assert_eq!(gl_page.items[1].is_assigned_to_viewer, Some(false));
}

#[tokio::test]
async fn cross_project_list_all_issues_aggregation_errors_pagination_cache_and_linked_sessions() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = Arc::new(SecretStore::with_master_key(
        [7u8; 32],
        SecretKeySource::Ephemeral,
    ));
    secret_store
        .upsert_secret(&db, "gh_tok", "ghp_test", None)
        .await
        .unwrap();
    secret_store
        .upsert_secret(&db, "gl_tok", "glpat_test", None)
        .await
        .unwrap();
    secret_store
        .upsert_secret(&db, "ado_tok", "ado_test", None)
        .await
        .unwrap();

    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "gh_tok",
        true,
    )
    .await
    .unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Gitlab,
        "gitlab.com",
        "secret",
        "gl_tok",
        true,
    )
    .await
    .unwrap();
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "secret",
        "ado_tok",
        true,
    )
    .await
    .unwrap();

    let gh_calls = Arc::new(AtomicUsize::new(0));
    let gh_calls_clone = Arc::clone(&gh_calls);
    let gh_base = spawn_mock_http_server(move |method, path, _body| {
        if method == "GET" && path == "/user" {
            return (200, vec![], json!({ "login": "octocat" }));
        }
        if method == "GET" && path.starts_with("/repos/acme/good/issues?") {
            gh_calls_clone.fetch_add(1, Ordering::SeqCst);
            if path.contains("&page=2") {
                return (
                    200,
                    vec![],
                    json!([{
                        "number": 2,
                        "title": "GitHub page 2 issue",
                        "html_url": "https://github.com/acme/good/issues/2",
                        "state": "open",
                        "user": { "login": "bob" },
                        "assignees": [],
                        "labels": [],
                        "comments": 0,
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-05T00:00:00Z"
                    }]),
                );
            }
            return (
                200,
                vec![],
                json!([{
                    "number": 1,
                    "title": "GitHub page 1 issue",
                    "html_url": "https://github.com/acme/good/issues/1",
                    "state": "open",
                    "user": { "login": "octocat" },
                    "assignees": [{ "login": "octocat" }],
                    "labels": [{ "name": "priority", "color": "ff0000" }],
                    "comments": 4,
                    "created_at": "2026-12-01T00:00:00Z",
                    "updated_at": "2026-12-20T12:00:00Z"
                }]),
            );
        }
        if method == "GET" && path.starts_with("/repos/acme/broken/issues?") {
            return (403, vec![], json!({ "message": "Forbidden repo" }));
        }
        (404, vec![], json!({ "message": "not found" }))
    })
    .await;

    let gl_base = spawn_mock_http_server(|method, path, _body| {
        if method == "GET" && path == "/user" {
            return (200, vec![], json!({ "username": "gl_user" }));
        }
        if method == "GET" && path.contains("/projects/team%2Fapi/issues") {
            return (
                200,
                vec![("X-Next-Page".to_string(), "2".to_string())],
                json!([{
                    "iid": 42,
                    "title": "GitLab newest issue",
                    "web_url": "https://gitlab.com/team/api/-/issues/42",
                    "state": "opened",
                    "author": { "username": "gl_user" },
                    "assignees": [],
                    "labels": [],
                    "user_notes_count": 1,
                    "created_at": "2026-12-10T00:00:00Z",
                    "updated_at": "2026-12-21T08:00:00Z"
                }]),
            );
        }
        (404, vec![], json!({ "message": "not found" }))
    })
    .await;

    let ado_base = spawn_mock_http_server(|_method, _path, _body| {
        (404, vec![], json!({ "message": "not used" }))
    })
    .await;

    let p_gh = create_project(
        &db,
        "GH App".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p_broken = create_project(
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
    let p_gl = create_project(
        &db,
        "GL API".into(),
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
        "Unlinked Local".into(),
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
        "acme/good",
        "acme/good",
        "main",
        false,
        true,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &db,
        &p_broken.id,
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
    upsert_project_source_control(
        &db,
        &p_gl.id,
        SourceControlProviderKind::Gitlab,
        "gitlab.com",
        "team/api",
        "team/api",
        "main",
        false,
        true,
    )
    .await
    .unwrap();

    // Link two sessions to GH issue #1
    let s1 = create_session(&db, Some(p_gh.id.clone()), "Fix issue 1".into(), None)
        .await
        .unwrap();
    let s2 = create_session(&db, Some(p_gh.id.clone()), "Follow-up issue 1".into(), None)
        .await
        .unwrap();
    for s in [&s1, &s2] {
        upsert_session_source_control_link(
            &db,
            &s.id,
            "issue",
            SourceControlProviderKind::Github,
            "github.com",
            "acme/good",
            "1",
            "GitHub page 1 issue",
            "https://github.com/acme/good/issues/1",
            "open",
            "created",
        )
        .await
        .unwrap();
    }

    let linked_sessions = list_sessions_for_issue(&db, p_gh.id.clone(), "1".into())
        .await
        .unwrap();
    assert_eq!(linked_sessions.len(), 2);

    let manager = SourceControlManager::with_clients(
        GitHubClient::new(reqwest::Client::new(), Some(gh_base)),
        GitLabClient::new(reqwest::Client::new(), Some(gl_base)),
        AzureDevOpsClient::new(reqwest::Client::new(), Some(ado_base)),
        SourceControlCache::default(),
        HttpResilience::shared_default(),
    );

    // First call: populates cache, aggregates GH + GL, reports error for Broken GH, lists Unlinked Local
    let filter = CrossProjectIssueFilter {
        limit_per_project: Some(20),
        page: Some(1),
        ..Default::default()
    };
    let page1 = manager
        .list_all_issues_with_refresh(&db, &secret_store, &filter, false)
        .await
        .expect("list_all_issues page 1");

    assert_eq!(page1.configured_project_count, 3);
    assert_eq!(page1.page, 1);
    assert!(page1.has_more, "GitLab returned X-Next-Page=2 so has_more should be true");
    assert_eq!(page1.unlinked_projects.len(), 1);
    assert_eq!(page1.unlinked_projects[0].project_id, p_unlinked.id);
    assert_eq!(page1.errors.len(), 1);
    assert_eq!(page1.errors[0].project_id, p_broken.id);
    assert!(page1.errors[0].message.contains("Forbidden"));

    // Items sorted by updated_at DESC: GL #42 (Dec 21) before GH #1 (Dec 20)
    assert_eq!(page1.items.len(), 2);
    assert_eq!(page1.items[0].project_id, p_gl.id);
    assert_eq!(page1.items[0].issue.key, "42");
    assert_eq!(page1.items[0].issue.is_authored_by_viewer, Some(true));
    assert_eq!(page1.items[0].issue.is_assigned_to_viewer, Some(false));
    assert_eq!(page1.items[0].linked_session_count, 0);

    assert_eq!(page1.items[1].project_id, p_gh.id);
    assert_eq!(page1.items[1].issue.key, "1");
    assert_eq!(page1.items[1].issue.is_authored_by_viewer, Some(true));
    assert_eq!(page1.items[1].issue.is_assigned_to_viewer, Some(true));
    assert_eq!(page1.items[1].linked_session_count, 2);
    assert_eq!(page1.items[1].issue.linked_session_count, Some(2));

    assert_eq!(gh_calls.load(Ordering::SeqCst), 1);

    // Second call with force_refresh = false hits cache (no extra HTTP call)
    let cached = manager
        .list_all_issues_with_refresh(&db, &secret_store, &filter, false)
        .await
        .expect("cached list_all_issues");
    assert_eq!(cached.items.len(), 2);
    assert_eq!(gh_calls.load(Ordering::SeqCst), 1);

    // Manual refresh with force_refresh = true bypasses cache
    let refreshed = manager
        .list_all_issues_with_refresh(&db, &secret_store, &filter, true)
        .await
        .expect("force refreshed list_all_issues");
    assert_eq!(refreshed.items.len(), 2);
    assert_eq!(gh_calls.load(Ordering::SeqCst), 2);

    // Pagination + project_ids filter
    let page2 = manager
        .list_all_issues_with_refresh(
            &db,
            &secret_store,
            &CrossProjectIssueFilter {
                project_ids: Some(vec![p_gh.id.clone()]),
                page: Some(2),
                limit_per_project: Some(20),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("page 2 for GH only");
    assert_eq!(page2.page, 2);
    assert!(!page2.has_more);
    assert_eq!(page2.configured_project_count, 1);
    assert_eq!(page2.items.len(), 1);
    assert_eq!(page2.items[0].issue.key, "2");
    assert_eq!(page2.items[0].issue.title, "GitHub page 2 issue");

    // Per-project list_issues also populates linked_session_count
    let single_proj = manager
        .list_issues_with_refresh(&db, &secret_store, &p_gh.id, &IssueListFilter::default(), true)
        .await
        .expect("single project list_issues");
    assert_eq!(single_proj.items.len(), 1);
    assert_eq!(single_proj.items[0].linked_session_count, Some(2));
}
