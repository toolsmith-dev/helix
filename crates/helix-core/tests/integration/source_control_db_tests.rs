use std::sync::Arc;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{create_project, create_session};
use helix_core::source_control::credentials::{CredentialResolver, CredentialScheme};
use helix_core::source_control::{
    delete_project_source_control, delete_session_source_control_link,
    delete_source_control_config, get_project_source_control, list_session_source_control_links,
    list_source_control_configs, upsert_project_source_control,
    upsert_session_source_control_link, upsert_source_control_config, SourceControlErrorKind,
    SourceControlProviderKind,
};

#[tokio::test]
async fn source_control_config_and_credential_resolution_with_secret_store() {
    let db = init_memory_db().await.expect("init memory db");
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets
        .create_secret(&db, "gh-pat", "ghp_secret_token_123", "GitHub PAT")
        .await
        .expect("create gh secret");
    secrets
        .create_secret(&db, "ado-pat", "ado_pat_xyz", "ADO PAT")
        .await
        .expect("create ado secret");

    let gh_cfg = upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "https://GitHub.com/",
        "secret",
        "{{secret:gh-pat}}",
        true,
    )
    .await
    .expect("upsert gh config");
    assert_eq!(gh_cfg.host, "github.com");
    assert_eq!(gh_cfg.auth_mode, "secret");

    let ado_cfg = upsert_source_control_config(
        &db,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "secret",
        "{{secret:ado-pat}}",
        true,
    )
    .await
    .expect("upsert ado config");
    assert_eq!(ado_cfg.host, "dev.azure.com");

    let all = list_source_control_configs(&db).await.expect("list configs");
    assert_eq!(all.len(), 2);

    let resolver = CredentialResolver::default();
    let gh_cred = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve gh cred");
    assert_eq!(gh_cred.token.as_str(), "ghp_secret_token_123");
    assert_eq!(gh_cred.scheme, CredentialScheme::Bearer);
    assert_eq!(gh_cred.source, "secret");

    let ado_cred = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::AzureDevops,
            "dev.azure.com",
        )
        .await
        .expect("resolve ado cred");
    assert_eq!(ado_cred.token.as_str(), "ado_pat_xyz");
    assert_eq!(ado_cred.scheme, CredentialScheme::BasicPat);
    assert_eq!(ado_cred.source, "secret");

    // Disabling host should return Unauthenticated
    upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "{{secret:gh-pat}}",
        false,
    )
    .await
    .expect("disable gh config");
    let err = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .err()
        .expect("disabled host should fail");
    assert_eq!(err.kind, SourceControlErrorKind::Unauthenticated);

    delete_source_control_config(&db, &gh_cfg.id)
        .await
        .expect("delete gh config");
    assert_eq!(list_source_control_configs(&db).await.unwrap().len(), 1);
}

#[tokio::test]
async fn project_binding_and_session_links_crud() {
    let db = init_memory_db().await.expect("init memory db");
    let project = create_project(
        &db,
        "Demo".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Work".to_string(), None)
        .await
        .expect("create session");

    let binding = upsert_project_source_control(
        &db,
        &project.id,
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "myorg/MyProj/my-repo",
        "myorg/MyProj",
        "main",
        false,
        true,
    )
    .await
    .expect("upsert project binding");
    assert_eq!(binding.repo_path, "myorg/MyProj/my-repo");
    assert_eq!(binding.issue_scope, "myorg/MyProj");
    assert!(!binding.auto_detected);

    let loaded = get_project_source_control(&db, &project.id)
        .await
        .expect("get binding")
        .expect("binding exists");
    assert_eq!(loaded.provider, "azure_devops");

    // Link a PR and an Issue, and verify upsert updates title/state on conflict
    let link = upsert_session_source_control_link(
        &db,
        &session.id,
        "pull_request",
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "myorg/MyProj/my-repo",
        "42",
        "Initial title",
        "https://dev.azure.com/myorg/MyProj/_git/my-repo/pullrequest/42",
        "open",
        "created",
    )
    .await
    .expect("link PR");

    let updated = upsert_session_source_control_link(
        &db,
        &session.id,
        "pull_request",
        SourceControlProviderKind::AzureDevops,
        "dev.azure.com",
        "myorg/MyProj/my-repo",
        "42",
        "Updated title",
        "",
        "merged",
        "created",
    )
    .await
    .expect("update PR link");
    assert_eq!(updated.id, link.id);
    assert_eq!(updated.title, "Updated title");
    assert_eq!(updated.state, "merged");
    assert!(!updated.url.is_empty());

    let links = list_session_source_control_links(&db, &session.id)
        .await
        .expect("list links");
    assert_eq!(links.len(), 1);

    delete_session_source_control_link(&db, &link.id)
        .await
        .expect("unlink");
    assert!(list_session_source_control_links(&db, &session.id)
        .await
        .unwrap()
        .is_empty());

    delete_project_source_control(&db, &project.id)
        .await
        .expect("delete binding");
    assert!(get_project_source_control(&db, &project.id)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn list_sessions_for_pull_request_and_linked_session_counts() {
    use helix_core::source_control::{
        count_linked_sessions_by_pr, count_linked_sessions_for_project,
        list_sessions_for_pull_request,
    };

    let db = init_memory_db().await.expect("init memory db");
    let p1 = create_project(
        &db,
        "Project One".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p2 = create_project(
        &db,
        "Project Two".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let s1 = create_session(&db, Some(p1.id.clone()), "S1".into(), None)
        .await
        .unwrap();
    let s2 = create_session(&db, Some(p1.id.clone()), "S2".into(), None)
        .await
        .unwrap();
    let s3 = create_session(&db, Some(p2.id.clone()), "S3".into(), None)
        .await
        .unwrap();

    // Link s1 and s2 to PR #5 in p1, plus an issue #5 link that must NOT be counted as a PR
    for sid in [&s1.id, &s2.id] {
        upsert_session_source_control_link(
            &db,
            sid,
            "pull_request",
            SourceControlProviderKind::Github,
            "github.com",
            "toolsmith-dev/helix",
            "5",
            "PR 5",
            "https://github.com/toolsmith-dev/helix/pull/5",
            "open",
            "checkout",
        )
        .await
        .unwrap();
    }
    upsert_session_source_control_link(
        &db,
        &s1.id,
        "issue",
        SourceControlProviderKind::Github,
        "github.com",
        "toolsmith-dev/helix",
        "5",
        "Issue 5",
        "https://github.com/toolsmith-dev/helix/issues/5",
        "open",
        "manual",
    )
    .await
    .unwrap();
    upsert_session_source_control_link(
        &db,
        &s3.id,
        "pull_request",
        SourceControlProviderKind::Github,
        "github.com",
        "other/repo",
        "5",
        "Other PR 5",
        "https://github.com/other/repo/pull/5",
        "open",
        "manual",
    )
    .await
    .unwrap();

    let p1_pr5 = list_sessions_for_pull_request(&db, &p1.id, 5).await.unwrap();
    assert_eq!(p1_pr5.len(), 2);
    assert!(p1_pr5.iter().any(|s| s.id == s1.id));
    assert!(p1_pr5.iter().any(|s| s.id == s2.id));

    let p2_pr5 = list_sessions_for_pull_request(&db, &p2.id, 5).await.unwrap();
    assert_eq!(p2_pr5.len(), 1);
    assert_eq!(p2_pr5[0].id, s3.id);

    let all_counts = count_linked_sessions_by_pr(&db).await.unwrap();
    assert_eq!(all_counts.get(&(p1.id.clone(), "5".to_string())), Some(&2));
    assert_eq!(all_counts.get(&(p2.id.clone(), "5".to_string())), Some(&1));

    let p1_counts = count_linked_sessions_for_project(&db, &p1.id).await.unwrap();
    assert_eq!(p1_counts.get("5"), Some(&2));
    assert_eq!(p1_counts.get("99"), None);
}
