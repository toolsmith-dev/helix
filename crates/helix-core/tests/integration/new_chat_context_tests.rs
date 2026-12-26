use std::process::Command;

use helix_core::db::init_memory_db;
use helix_core::service::{
    checkout_project_git_branch, create_agent_connection, create_project, create_session,
    update_session_agent, update_session_project, AcpSessionManager,
};

#[tokio::test]
async fn update_session_project_switches_project_and_respects_default_agent_flag() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let agent_b = create_agent_connection(
        &db,
        "Agent B".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let proj_a = create_project(
        &db,
        "Alpha".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        Some(agent_a.id.clone()),
        Some("{}".to_string()),
        Some("ask".to_string()),
    )
    .await
    .unwrap();

    let proj_b = create_project(
        &db,
        "Beta".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        Some(agent_b.id.clone()),
        Some("{}".to_string()),
        Some("ask".to_string()),
    )
    .await
    .unwrap();

    // Start as standalone Quick chat
    let session = create_session(&db, None, "Quick chat".to_string(), None)
        .await
        .unwrap();
    assert_eq!(session.project_id, None);
    assert_eq!(session.title, "Quick chat");

    // Switch to Alpha with apply_project_default_agent = true
    let moved_a = update_session_project(
        &db,
        &acp,
        session.id.clone(),
        Some(proj_a.id.clone()),
        true,
    )
    .await
    .unwrap();
    assert_eq!(moved_a.project_id.as_deref(), Some(proj_a.id.as_str()));
    assert_eq!(moved_a.title, "New chat");
    assert_eq!(
        moved_a.agent_connection_id.as_deref(),
        Some(agent_a.id.as_str())
    );

    // Manually pick Agent A, then switch to Beta with apply_project_default_agent = false
    update_session_agent(&db, &acp, session.id.clone(), Some(agent_a.id.clone()))
        .await
        .unwrap();
    let moved_b = update_session_project(
        &db,
        &acp,
        session.id.clone(),
        Some(proj_b.id.clone()),
        false,
    )
    .await
    .unwrap();
    assert_eq!(moved_b.project_id.as_deref(), Some(proj_b.id.as_str()));
    assert_eq!(
        moved_b.agent_connection_id.as_deref(),
        Some(agent_a.id.as_str())
    );

    // Switch back to Quick Chat (No Project)
    let standalone = update_session_project(&db, &acp, session.id.clone(), None, false)
        .await
        .unwrap();
    assert_eq!(standalone.project_id, None);
    assert_eq!(standalone.title, "Quick chat");

    // Non-existent project returns an error
    let err = update_session_project(
        &db,
        &acp,
        session.id.clone(),
        Some("does-not-exist".to_string()),
        true,
    )
    .await
    .unwrap_err();
    assert!(!err.is_empty());
}

#[tokio::test]
async fn checkout_project_git_branch_switches_branches_and_validates_input() {
    let db = init_memory_db().await.unwrap();
    let tmp = std::env::temp_dir().join(format!(
        "helix_checkout_branch_test_{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&tmp).unwrap();

    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&tmp)
            .args(args)
            .output()
            .expect("git must be installed");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test User"]);
    std::fs::write(tmp.join("README.md"), "hello\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "initial"]);
    run_git(&["branch", "feature/new-chat"]);

    let project = create_project(
        &db,
        "Repo".to_string(),
        "".to_string(),
        "".to_string(),
        tmp.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Valid checkout
    let updated = checkout_project_git_branch(
        &db,
        project.id.clone(),
        "feature/new-chat".to_string(),
    )
    .await
    .unwrap();
    assert_eq!(updated.current_branch.as_deref(), Some("feature/new-chat"));
    assert!(updated.branches.iter().any(|b| b == "main"));
    assert!(updated.branches.iter().any(|b| b == "feature/new-chat"));

    // Invalid flag-like branch name rejected
    assert!(
        checkout_project_git_branch(&db, project.id.clone(), "-b".to_string())
            .await
            .is_err()
    );

    // Non-existent branch returns git error
    assert!(
        checkout_project_git_branch(&db, project.id.clone(), "nonexistent-branch".to_string())
            .await
            .is_err()
    );

    let _ = std::fs::remove_dir_all(&tmp);
}
