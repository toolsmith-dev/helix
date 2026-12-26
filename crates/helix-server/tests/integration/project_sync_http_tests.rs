use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use sqlx::{query, query_scalar};

use helix_core::auth::{seed_preauthorized_device_with_scopes, SCOPE_WORKER_EXEC};
use helix_core::db::init_memory_db;
use helix_core::worker::project_sync::{
    list_remote_worker_projects, preview_project_sync, pull_project_from_worker,
    push_project_to_worker, ProjectSyncDirection, ProjectSyncOptions, ProjectSyncRequest,
};
use helix_core::worker_nodes::{
    create_worker_node, list_project_node_mappings, UpsertWorkerNodeInput,
    WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("helix-psync-http-{}-{}", prefix, nanos));
    fs::create_dir_all(&dir).unwrap();
    dir
}

async fn spawn_test_server(
    state: Arc<ServerState>,
) -> (
    String,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state, None);
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, rx).await;
    });
    (format!("http://{}", addr), tx, handle)
}

#[tokio::test]
async fn end_to_end_bidirectional_project_push_and_pull_over_http() {
    let coord_db = init_memory_db().await.unwrap();
    let coord_state = ServerState::new(coord_db.clone());

    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());

    let exec_token = "tok-psync-exec";
    let exec_dev = "dev-psync-exec";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        exec_dev,
        "Coordinator",
        exec_token,
        SCOPE_WORKER_EXEC,
    )
    .await
    .unwrap();

    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;

    // Register remote worker node in coordinator DB
    let node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(exec_token.to_string()),
            device_id: Some(exec_dev.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let local_dir = temp_dir("local");
    let remote_dir = temp_dir("remote");
    fs::write(local_dir.join("index.txt"), b"v1 from local").unwrap();
    fs::create_dir_all(local_dir.join("nested")).unwrap();
    fs::write(local_dir.join("nested/data.json"), b"{\"ok\":true}").unwrap();

    let now = Utc::now();
    query(
        "INSERT INTO projects (id, name, description, instructions, working_dir, default_config_options, permission_policy, enabled_mcp_server_ids, created_at, updated_at) \
         VALUES ('proj-e2e', 'NoGit App', 'Test', 'Follow rules', ?, '{}', 'ask', '[]', ?, ?)",
    )
    .bind(local_dir.to_str().unwrap())
    .bind(now)
    .bind(now)
    .execute(&coord_db)
    .await
    .unwrap();

    query(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at) \
         VALUES ('sess-local-1', 'proj-e2e', 'Local Chat', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&coord_db)
    .await
    .unwrap();

    query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) \
         VALUES ('msg-local-1', 'sess-local-1', 'user', 'Initial prompt', '[]', ?)",
    )
    .bind(now)
    .execute(&coord_db)
    .await
    .unwrap();

    // 1. Preview Push
    let push_req = ProjectSyncRequest {
        project_id: "proj-e2e".to_string(),
        node_id: node.id.clone(),
        direction: ProjectSyncDirection::Push,
        remote_working_dir: Some(remote_dir.to_str().unwrap().to_string()),
        local_working_dir: None,
        options: ProjectSyncOptions::default(),
    };

    let preview = preview_project_sync(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        &coord_state.acp_manager.ssh_tunnels,
        push_req.clone(),
    )
    .await
    .unwrap();
    assert_eq!(preview.files_to_add.len(), 2);
    assert!(!preview.db_summary.project_exists_on_target);
    assert_eq!(preview.db_summary.session_count, 1);

    // 2. Execute Push
    let push_res = push_project_to_worker(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        &coord_state.acp_manager.ssh_tunnels,
        &coord_state.acp_manager.attachment_store,
        Some(&coord_state.event_sink),
        push_req,
    )
    .await
    .unwrap();
    assert!(push_res.ok);
    assert_eq!(push_res.files_transferred, 2);
    assert!(push_res.db_applied.project_created);
    assert_eq!(push_res.db_applied.sessions_inserted, 1);
    assert_eq!(push_res.db_applied.messages_inserted, 1);

    // Verify files landed on remote
    assert_eq!(
        fs::read_to_string(remote_dir.join("index.txt")).unwrap(),
        "v1 from local"
    );
    assert_eq!(
        fs::read_to_string(remote_dir.join("nested/data.json")).unwrap(),
        "{\"ok\":true}"
    );

    // Verify ProjectNodeMapping was saved
    let mappings = list_project_node_mappings(&coord_db, Some("proj-e2e"), None)
        .await
        .unwrap();
    assert_eq!(mappings.len(), 1);
    assert_eq!(mappings[0].node_id, node.id);

    // 3. List remote projects
    let remote_projects = list_remote_worker_projects(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        &coord_state.acp_manager.ssh_tunnels,
        &node.id,
    )
    .await
    .unwrap();
    assert_eq!(remote_projects.len(), 1);
    assert_eq!(remote_projects[0].id, "proj-e2e");
    assert_eq!(remote_projects[0].session_count, 1);

    // 4. Modify remote files & add a remote-only session, plus add a second local-only session
    fs::write(remote_dir.join("remote_added.txt"), b"from worker").unwrap();
    fs::write(remote_dir.join("index.txt"), b"v2 from worker").unwrap();

    query(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at) \
         VALUES ('sess-remote-2', 'proj-e2e', 'Remote Chat', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&peer_db)
    .await
    .unwrap();
    query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) \
         VALUES ('msg-remote-2', 'sess-remote-2', 'assistant', 'Worked remotely', '[]', ?)",
    )
    .bind(now)
    .execute(&peer_db)
    .await
    .unwrap();

    query(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at) \
         VALUES ('sess-local-only', 'proj-e2e', 'Local Only Chat', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&coord_db)
    .await
    .unwrap();

    // 5. Pull from Worker back to Coordinator (using saved mapping)
    let pull_res = pull_project_from_worker(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        &coord_state.acp_manager.ssh_tunnels,
        &coord_state.acp_manager.attachment_store,
        Some(&coord_state.event_sink),
        ProjectSyncRequest {
            project_id: "proj-e2e".to_string(),
            node_id: node.id.clone(),
            direction: ProjectSyncDirection::Pull,
            remote_working_dir: None,
            local_working_dir: None,
            options: ProjectSyncOptions::default(),
        },
    )
    .await
    .unwrap();
    assert!(pull_res.ok);
    assert_eq!(pull_res.files_transferred, 2); // remote_added.txt + updated index.txt
    assert_eq!(pull_res.db_applied.sessions_inserted, 1); // sess-remote-2
    assert_eq!(pull_res.db_applied.messages_inserted, 1);

    assert_eq!(
        fs::read_to_string(local_dir.join("index.txt")).unwrap(),
        "v2 from worker"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("remote_added.txt")).unwrap(),
        "from worker"
    );

    // Local-only session is preserved (total = 3: sess-local-1, sess-local-only, sess-remote-2)
    let coord_session_count: i64 =
        query_scalar("SELECT COUNT(*) FROM sessions WHERE project_id = 'proj-e2e'")
            .fetch_one(&coord_db)
            .await
            .unwrap();
    assert_eq!(coord_session_count, 3);

    let _ = peer_shutdown.send(());
    let _ = peer_handle.await;
    let _ = fs::remove_dir_all(&local_dir);
    let _ = fs::remove_dir_all(&remote_dir);
}
