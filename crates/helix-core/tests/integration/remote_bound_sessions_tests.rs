use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use helix_core::db::init_memory_db;
use helix_core::models::{
    normalize_remote_sync_mode, REMOTE_SYNC_MODE_EXISTING_PATH, REMOTE_SYNC_MODE_GIT_BUNDLE,
    REMOTE_SYNC_MODE_NONE,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker::{CreateSessionWorkerOptions, HandoffSessionWorkerInput};
use helix_core::worker_nodes::{
    create_worker_node, list_project_node_mappings, UpsertWorkerNodeInput, SYNC_STRATEGY_NONE,
    WORKER_KIND_REMOTE_HELIX,
};
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .expect("git command failed");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_test_repo(dir: &Path) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Helix Test"]);
    run_git(dir, &["config", "user.email", "test@helix.local"]);
    fs::write(dir.join("README.md"), "# Test Repo\nline 2\n").unwrap();
    run_git(dir, &["add", "README.md"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[tokio::test]
async fn normalize_remote_sync_mode_validates_values() {
    assert_eq!(normalize_remote_sync_mode(None).unwrap(), None);
    assert_eq!(normalize_remote_sync_mode(Some("  ")).unwrap(), None);
    assert_eq!(
        normalize_remote_sync_mode(Some("existing_path")).unwrap(),
        Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string())
    );
    assert_eq!(
        normalize_remote_sync_mode(Some("git_bundle")).unwrap(),
        Some(REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())
    );
    assert_eq!(
        normalize_remote_sync_mode(Some("none")).unwrap(),
        Some(REMOTE_SYNC_MODE_NONE.to_string())
    );
    assert!(normalize_remote_sync_mode(Some("invalid_mode")).is_err());
}

#[tokio::test]
async fn migration_and_session_crud_persists_remote_bound_fields() {
    let db = init_memory_db().await.unwrap();
    let secrets = SecretStore::default();

    let node = create_worker_node(
        &db,
        &secrets,
        UpsertWorkerNodeInput {
            name: "Linux Build Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:19999".to_string(),
            auth_token: Some("tok-123".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "Demo Project".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/local-demo".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        Some(project.id.clone()),
        "Remote Feature Chat".to_string(),
        Some("remote-agent-1".to_string()),
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/srv/repos/demo".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(true),
        }),
    )
    .await
    .unwrap();

    assert_eq!(session.worker_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(session.remote_session_id, None);
    assert_eq!(session.remote_working_dir.as_deref(), Some("/srv/repos/demo"));
    assert_eq!(
        session.remote_sync_mode.as_deref(),
        Some(REMOTE_SYNC_MODE_EXISTING_PATH)
    );
    assert_eq!(
        session.remote_agent_connection_id.as_deref(),
        Some("remote-agent-1")
    );

    // Verify get_session & list_sessions_for_project return the same fields
    let fetched = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(fetched.worker_node_id, session.worker_node_id);
    assert_eq!(fetched.remote_working_dir, session.remote_working_dir);
    assert_eq!(fetched.remote_sync_mode, session.remote_sync_mode);

    let listed = service::list_sessions_for_project(&db, project.id.clone())
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].worker_node_id.as_deref(), Some(node.id.as_str()));

    // Verify project_node_mappings was saved with sync_strategy = "none"
    let mappings = list_project_node_mappings(&db, Some(&project.id), Some(&node.id))
        .await
        .unwrap();
    assert_eq!(mappings.len(), 1);
    assert_eq!(mappings[0].remote_working_dir, "/srv/repos/demo");
    assert_eq!(mappings[0].sync_strategy, SYNC_STRATEGY_NONE);
}

#[tokio::test]
async fn handoff_session_worker_switches_worker_and_preserves_context() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let secrets = &acp.secret_store;

    let worker_a = create_worker_node(
        &db,
        secrets,
        UpsertWorkerNodeInput {
            name: "Worker A".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:20001".to_string(),
            auth_token: Some("tok-a".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let worker_b = create_worker_node(
        &db,
        secrets,
        UpsertWorkerNodeInput {
            name: "Worker B".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:20002".to_string(),
            auth_token: Some("tok-b".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "Handoff Project".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/handoff".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(&db, Some(project.id.clone()), "Chat".to_string(), None)
        .await
        .unwrap();
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Please inspect main.rs".to_string(),
        None,
    )
    .await
    .unwrap();
    service::create_message(
        &db,
        session.id.clone(),
        "assistant".to_string(),
        "I inspected main.rs and found 3 functions.".to_string(),
        None,
    )
    .await
    .unwrap();

    // Hand off Local -> Worker A (existing_path)
    let handed_a = service::handoff_session_worker(
        &db,
        &acp,
        HandoffSessionWorkerInput {
            session_id: session.id.clone(),
            target_worker_node_id: Some(worker_a.id.clone()),
            remote_working_dir: Some("/opt/repos/handoff".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            agent_connection_id: None,
            context_mode: Some("recent".to_string()),
            save_project_mapping: Some(true),
        },
    )
    .await
    .unwrap();

    assert_eq!(handed_a.worker_node_id.as_deref(), Some(worker_a.id.as_str()));
    assert_eq!(handed_a.remote_session_id, None);
    assert_eq!(
        handed_a.remote_working_dir.as_deref(),
        Some("/opt/repos/handoff")
    );
    assert_eq!(
        handed_a.remote_sync_mode.as_deref(),
        Some(REMOTE_SYNC_MODE_EXISTING_PATH)
    );
    assert_eq!(handed_a.pending_context_mode.as_deref(), Some("recent"));
    let payload = handed_a.pending_context_payload.as_deref().unwrap_or("");
    assert!(payload.contains("Please inspect main.rs"));
    assert!(payload.contains("Local to Worker A"));

    let msgs = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    assert!(msgs.iter().any(|m| m.role == "handoff"));

    // Hand off Worker A -> Worker B (git_bundle)
    let handed_b = service::handoff_session_worker(
        &db,
        &acp,
        HandoffSessionWorkerInput {
            session_id: session.id.clone(),
            target_worker_node_id: Some(worker_b.id.clone()),
            remote_working_dir: None,
            remote_sync_mode: Some(REMOTE_SYNC_MODE_GIT_BUNDLE.to_string()),
            agent_connection_id: Some("agent-b".to_string()),
            context_mode: Some("fresh".to_string()),
            save_project_mapping: Some(false),
        },
    )
    .await
    .unwrap();

    assert_eq!(handed_b.worker_node_id.as_deref(), Some(worker_b.id.as_str()));
    assert_eq!(
        handed_b.remote_sync_mode.as_deref(),
        Some(REMOTE_SYNC_MODE_GIT_BUNDLE)
    );
    assert_eq!(
        handed_b.remote_agent_connection_id.as_deref(),
        Some("agent-b")
    );
    assert_eq!(handed_b.pending_context_payload, None);

    // Hand off Worker B -> Local
    let handed_local = service::handoff_session_worker(
        &db,
        &acp,
        HandoffSessionWorkerInput {
            session_id: session.id.clone(),
            target_worker_node_id: None,
            remote_working_dir: None,
            remote_sync_mode: None,
            agent_connection_id: None,
            context_mode: Some("recent".to_string()),
            save_project_mapping: None,
        },
    )
    .await
    .unwrap();

    assert_eq!(handed_local.worker_node_id, None);
    assert_eq!(handed_local.remote_session_id, None);
    assert_eq!(handed_local.remote_working_dir, None);
    assert_eq!(handed_local.remote_sync_mode, None);
}

#[tokio::test]
async fn get_session_git_diff_returns_modified_and_untracked_files_locally() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-local-diff");
    init_test_repo(tmp.path());

    fs::write(tmp.path().join("README.md"), "# Test Repo\nline 2 updated\n").unwrap();
    fs::write(tmp.path().join("new_file.txt"), "hello world\n").unwrap();

    let project = service::create_project(
        &db,
        "Diff Proj".to_string(),
        "".to_string(),
        "".to_string(),
        tmp.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(&db, Some(project.id), "Diff Session".to_string(), None)
        .await
        .unwrap();

    let changes = service::get_session_git_diff(&db, &acp, session.id)
        .await
        .unwrap();
    assert!(changes.iter().any(|c| c.path == "README.md" && c.status == "modified"));
    assert!(changes.iter().any(|c| c.path == "new_file.txt" && c.status == "added"));
}
