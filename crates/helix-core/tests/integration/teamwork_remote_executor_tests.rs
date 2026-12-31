use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    bridge_peer_worker_event, build_peer_events_ws_url, handle_worker_rework_or_failure,
    resolve_effective_target_node_id, resolve_remote_agent_connection_id, PeerStreamBridgeState,
    RemoteHelixWorkerExecutor, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_run_stats, get_teamwork_task, update_teamwork_task, upsert_teamwork_tasks,
    TeamRoleConfig, TeamworkRun, TeamworkRunConfig, TeamworkTask, UpdateTeamworkTaskPatch,
    UpsertTeamworkTaskInput,
};
use helix_core::worker_nodes::{
    get_coordinator_advertise_url, set_coordinator_advertise_url, UpsertProjectNodeMappingInput,
    UpsertWorkerNodeInput,
};
use serde_json::{json, Value};
use sqlx::query;

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

async fn seed_run_and_task(
    db: &helix_core::db::Db,
    run_cfg: &TeamworkRunConfig,
    task_target_node_id: Option<String>,
) -> (String, TeamworkRun, TeamworkTask) {
    let project = service::create_project(
        db,
        "Remote Test Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(
        db,
        Some(project.id.clone()),
        "Coordinator Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(run_cfg).unwrap();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind("Verify cross-platform build")
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Run Linux tests".to_string(),
            description: "Run cargo test on Linux".to_string(),
            acceptance_criteria: "All tests pass".to_string(),
            assigned_role: "tester".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();

    let mut task = tasks[0].clone();
    if task_target_node_id.is_some() {
        task = update_teamwork_task(
            db,
            None,
            task.id.clone(),
            UpdateTeamworkTaskPatch {
                target_node_id: Some(task_target_node_id),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    let run = helix_core::teamwork::get_teamwork_run(db, &run_id)
        .await
        .unwrap();
    (project.id, run, task)
}

#[tokio::test]
async fn coordinator_advertise_url_roundtrip_and_validation() {
    let db = init_memory_db().await.unwrap();
    assert_eq!(get_coordinator_advertise_url(&db).await, None);

    let saved = set_coordinator_advertise_url(&db, Some("http://192.168.1.50:7420/".to_string()))
        .await
        .unwrap();
    assert_eq!(saved.as_deref(), Some("http://192.168.1.50:7420"));
    assert_eq!(
        get_coordinator_advertise_url(&db).await.as_deref(),
        Some("http://192.168.1.50:7420")
    );

    // Reject invalid scheme
    let err = set_coordinator_advertise_url(&db, Some("ftp://192.168.1.50:7420".to_string()))
        .await
        .unwrap_err();
    assert!(err.contains("http://"));

    // Clearing removes setting
    let cleared = set_coordinator_advertise_url(&db, Some("   ".to_string()))
        .await
        .unwrap();
    assert_eq!(cleared, None);
    assert_eq!(get_coordinator_advertise_url(&db).await, None);
}

#[tokio::test]
async fn resolve_effective_target_node_id_prefers_task_over_role() {
    let db = init_memory_db().await.unwrap();
    let cfg = TeamworkRunConfig {
        roles: vec![TeamRoleConfig {
            role: "tester".to_string(),
            label: "Tester".to_string(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: String::new(),
            enabled: true,
            target_node_id: Some("role-node".to_string()),
        }],
        ..Default::default()
    };

    let (_proj, _run, task) = seed_run_and_task(&db, &cfg, None).await;
    assert_eq!(
        resolve_effective_target_node_id(&task, &cfg).as_deref(),
        Some("role-node")
    );

    let updated = update_teamwork_task(
        &db,
        None,
        task.id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(Some("task-node".to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        resolve_effective_target_node_id(&updated, &cfg).as_deref(),
        Some("task-node")
    );

    // Clearing task override falls back to role default
    let cleared = update_teamwork_task(
        &db,
        None,
        task.id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(None),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        resolve_effective_target_node_id(&cleared, &cfg).as_deref(),
        Some("role-node")
    );
}

#[test]
fn build_peer_events_ws_url_converts_schemes_and_encodes_auth() {
    let ws = build_peer_events_ws_url(
        "http://192.168.1.189:7878/",
        Some("tok-123"),
        Some("dev-abc"),
    )
    .unwrap();
    assert_eq!(
        ws,
        "ws://192.168.1.189:7878/api/events?token=tok-123&deviceId=dev-abc"
    );

    let wss = build_peer_events_ws_url("https://worker.example.com", Some("t"), None).unwrap();
    assert_eq!(wss, "wss://worker.example.com/api/events?token=t");

    let err = build_peer_events_ws_url("ssh://host", None, None).unwrap_err();
    assert!(err.contains("Unsupported worker node URL scheme"));
}

#[tokio::test]
async fn bridge_peer_worker_event_emits_stream_and_stats_and_ignores_other_tasks() {
    let db = init_memory_db().await.unwrap();
    let cfg = TeamworkRunConfig::default();
    let (project_id, run, task) = seed_run_and_task(&db, &cfg, None).await;

    let child_session = service::create_session(
        &db,
        Some(project_id.clone()),
        "[T1] Mirror".to_string(),
        None,
    )
    .await
    .unwrap();
    query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&child_session.id)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();
    let mut state = PeerStreamBridgeState::default();

    // Unrelated remoteTaskId should be ignored
    let other_msg = json!({
        "event": "worker:chunk",
        "payload": { "remoteTaskId": "other-task", "kind": "text", "delta": "ignored" }
    })
    .to_string();
    assert!(!bridge_peer_worker_event(
        &db,
        Some(&sink),
        &run.id,
        &task.id,
        &task.task_key,
        "node-1",
        "rt-1",
        &child_session.id,
        Some(&project_id),
        &other_msg,
        &mut state,
    )
    .await);
    assert!(state.accumulated_text.is_empty());

    // Text chunk
    let chunk_msg = json!({
        "event": "worker:chunk",
        "payload": { "remoteTaskId": "rt-1", "kind": "text", "delta": "Hello remote" }
    })
    .to_string();
    assert!(!bridge_peer_worker_event(
        &db,
        Some(&sink),
        &run.id,
        &task.id,
        &task.task_key,
        "node-1",
        "rt-1",
        &child_session.id,
        Some(&project_id),
        &chunk_msg,
        &mut state,
    )
    .await);
    assert_eq!(state.accumulated_text, "Hello remote");

    // Tool call
    let tc_msg = json!({
        "event": "worker:tool_call",
        "payload": {
            "remoteTaskId": "rt-1",
            "toolCallId": "tc-1",
            "title": "Run cargo test",
            "name": "bash",
            "status": "completed"
        }
    })
    .to_string();
    assert!(!bridge_peer_worker_event(
        &db,
        Some(&sink),
        &run.id,
        &task.id,
        &task.task_key,
        "node-1",
        "rt-1",
        &child_session.id,
        Some(&project_id),
        &tc_msg,
        &mut state,
    )
    .await);

    // Stats update
    let stats_msg = json!({
        "event": "worker:stats",
        "payload": {
            "remoteTaskId": "rt-1",
            "usage": { "inputTokens": 120, "outputTokens": 45, "totalTokens": 165 },
            "steps": 2,
            "llmMs": 400,
            "toolMs": 100
        }
    })
    .to_string();
    assert!(!bridge_peer_worker_event(
        &db,
        Some(&sink),
        &run.id,
        &task.id,
        &task.task_key,
        "node-1",
        "rt-1",
        &child_session.id,
        Some(&project_id),
        &stats_msg,
        &mut state,
    )
    .await);

    // Finished
    let fin_msg = json!({
        "event": "worker:finished",
        "payload": { "remoteTaskId": "rt-1", "status": "completed", "durationMs": 500 }
    })
    .to_string();
    assert!(bridge_peer_worker_event(
        &db,
        Some(&sink),
        &run.id,
        &task.id,
        &task.task_key,
        "node-1",
        "rt-1",
        &child_session.id,
        Some(&project_id),
        &fin_msg,
        &mut state,
    )
    .await);
    assert!(state.finished);
    assert_eq!(state.finished_status.as_deref(), Some("completed"));

    let events = recorder.events();
    assert!(events.iter().any(|(e, _)| e == "teamwork:worker-stream"));
    assert!(events.iter().any(|(e, _)| e == "prompt-update"));
    assert!(events.iter().any(|(e, _)| e == "teamwork:stats_updated"));
    assert!(events.iter().any(|(e, _)| e == "teamwork:stats-updated"));

    let stats = get_teamwork_run_stats(&db, &run.id).await.unwrap();
    assert_eq!(stats.total_tokens, 165);
    assert_eq!(stats.total_steps, 2);
}

#[tokio::test]
async fn remote_executor_fails_cleanly_when_mapping_or_coordinator_url_missing_and_integrates_with_rework() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    // Bind and immediately drop a loopback port so the peer URL is guaranteed unreachable
    let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unreachable_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);

    let node = service::create_worker_node(
        &db,
        &acp_manager,
        UpsertWorkerNodeInput {
            name: "Linux Node".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://127.0.0.1:{}", unreachable_port),
            auth_token: Some("peer-secret".to_string()),
            device_id: Some("coord-dev".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let cfg = TeamworkRunConfig {
        max_retries: 1,
        ..Default::default()
    };
    let (project_id, run, task) = seed_run_and_task(&db, &cfg, Some(node.id.clone())).await;

    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());

    // 1. Without project_node_mappings, executor falls back to ~/helix-workspaces/<project>
    // and proceeds directly to peer health check (failing cleanly on unreachable peer).
    let outcome = exec
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run: run.clone(),
            cfg: cfg.clone(),
            task: task.clone(),
        })
        .await;
    assert_eq!(outcome.status, "failed");
    assert!(
        outcome
            .error
            .as_deref()
            .unwrap_or("")
            .contains("health endpoint"),
        "Expected fallback workspace to proceed to peer health check, got: {:?}",
        outcome.error
    );

    // 2. Add mapping; without Coordinator Advertise URL, executor proceeds to peer health check and fails cleanly on unreachable peer
    service::upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id,
            node_id: node.id.clone(),
            remote_working_dir: "/home/user/helix-acp".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    let outcome2 = exec
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run: run.clone(),
            cfg: cfg.clone(),
            task: task.clone(),
        })
        .await;
    assert_eq!(outcome2.status, "failed");
    assert!(
        outcome2
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Failed to reach peer"),
        "unexpected error: {:?}",
        outcome2.error
    );

    // Verify existing rework loop handles the failed remote task cleanly
    let failed_task = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(failed_task.status, "failed");
    let rescheduled = handle_worker_rework_or_failure(&db, None, &task.id)
        .await
        .unwrap();
    assert!(rescheduled);
    let after_rework = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(after_rework.status, "rework");
}

#[tokio::test]
async fn remote_executor_drop_guard_cleans_up_on_abort_and_cancel_trims_trailing_slashes() {
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{Mutex as AsyncMutex, Notify};

    struct TempDirGuard(PathBuf);
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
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
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-remote-abort-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let bare_dir = tmp_dir.join("origin.git");
    let coord_dir = tmp_dir.join("coord");
    std::fs::create_dir_all(&bare_dir).unwrap();
    std::fs::create_dir_all(&coord_dir).unwrap();
    let _guard = TempDirGuard(tmp_dir);

    run_git(&bare_dir, &["init", "--bare"]);
    run_git(&coord_dir, &["init"]);
    run_git(&coord_dir, &["config", "user.name", "Test User"]);
    run_git(&coord_dir, &["config", "user.email", "test@example.com"]);
    std::fs::write(coord_dir.join("base.txt"), "base\n").unwrap();
    run_git(&coord_dir, &["add", "base.txt"]);
    run_git(&coord_dir, &["commit", "-m", "init"]);
    run_git(
        &coord_dir,
        &["remote", "add", "origin", &bare_dir.to_string_lossy()],
    );
    run_git(&coord_dir, &["push", "-u", "origin", "HEAD"]);
    // Dirty working tree edit so snapshot_working_tree creates refs/helix-snapshots/<uuid>
    std::fs::write(coord_dir.join("dirty.txt"), "dirty edit\n").unwrap();

    // Minimal mock peer server: accepts /api/events WS, POST /api/worker/tasks, and POST .../cancel
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dispatched = Arc::new(Notify::new());
    let captured_token: Arc<AsyncMutex<Option<String>>> = Arc::new(AsyncMutex::new(None));
    let captured_cancel_line: Arc<AsyncMutex<Option<String>>> = Arc::new(AsyncMutex::new(None));

    let dispatched_srv = dispatched.clone();
    let token_srv = captured_token.clone();
    let cancel_srv = captured_cancel_line.clone();
    let server_task = tokio::spawn(async move {
        let mut ws_hold = Vec::new();
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut peek_buf = [0u8; 4096];
            let n = match stream.peek(&mut peek_buf).await {
                Ok(n) if n > 0 => n,
                _ => continue,
            };
            let head = String::from_utf8_lossy(&peek_buf[..n]);
            let first_line = head.lines().next().unwrap_or("").to_string();

            if first_line.starts_with("GET /api/events") {
                if let Ok(ws) = tokio_tungstenite::accept_async(stream).await {
                    ws_hold.push(ws);
                }
                continue;
            }

            // Read full HTTP request (headers + Content-Length body)
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let mut header_end = None;
            let mut content_len = 0usize;
            loop {
                let r = match stream.read(&mut tmp).await {
                    Ok(0) | Err(_) => break,
                    Ok(r) => r,
                };
                buf.extend_from_slice(&tmp[..r]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let headers_str = String::from_utf8_lossy(&buf[..pos]);
                        for line in headers_str.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_len {
                        break;
                    }
                }
            }

            if first_line.starts_with("GET /api/health") {
                let body = r#"{"status":"ok"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            } else if first_line.starts_with("POST /api/auth/ws-ticket") {
                let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes()).await;
            } else if first_line.starts_with("POST /api/worker/tasks ") {
                if let Some(end) = header_end {
                    if let Ok(body_json) = serde_json::from_slice::<Value>(&buf[end..]) {
                        if let Some(tok) = body_json
                            .get("coordinatorMcpToken")
                            .and_then(|v| v.as_str())
                        {
                            *token_srv.lock().await = Some(tok.to_string());
                        }
                    }
                }
                let body = r#"{"remoteTaskId":"rt-abort","status":"accepted"}"#;
                let resp = format!(
                    "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                dispatched_srv.notify_one();
            } else if first_line.starts_with("POST ") && first_line.contains("/cancel") {
                *cancel_srv.lock().await = Some(first_line);
                let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        }
        drop(ws_hold);
    });

    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    set_coordinator_advertise_url(&db, Some("http://127.0.0.1:7420".to_string()))
        .await
        .unwrap();

    // Intentionally include trailing slashes on node.url to verify cancel() trims them
    let node = service::create_worker_node(
        &db,
        &acp_manager,
        UpsertWorkerNodeInput {
            name: "Mock Linux Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://{}/", addr),
            auth_token: Some("peer-tok".to_string()),
            device_id: Some("coord-dev".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Seed project pointing to our git repo coord_dir
    let project = service::create_project(
        &db,
        "Abort Cleanup Project".to_string(),
        String::new(),
        String::new(),
        coord_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    service::upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/workspace".to_string(),
            sync_strategy: "git_remote".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Abort Test Session".to_string(),
        None,
    )
    .await
    .unwrap();
    let cfg = TeamworkRunConfig::default();
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind("Test abort cleanup")
    .bind(serde_json::to_string(&cfg).unwrap())
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Remote task".to_string(),
            description: "Desc".to_string(),
            acceptance_criteria: "AC".to_string(),
            assigned_role: "tester".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    let task = tasks[0].clone();
    let run = helix_core::teamwork::get_teamwork_run(&db, &run_id)
        .await
        .unwrap();

    let exec = Arc::new(RemoteHelixWorkerExecutor::new(node.id.clone()));
    let exec_for_spawn = exec.clone();
    let db_for_spawn = db.clone();
    let acp_for_spawn = acp_manager.clone();
    let handle = tokio::spawn(async move {
        exec_for_spawn
            .execute(WorkerExecContext {
                sink: None,
                db: db_for_spawn,
                acp_manager: acp_for_spawn,
                run,
                cfg,
                task,
            })
            .await
    });

    tokio::time::timeout(std::time::Duration::from_secs(60), dispatched.notified())
        .await
        .expect("expected POST /api/worker/tasks dispatch");

    // Verify resources exist while task is in-flight
    let minted_token = captured_token
        .lock()
        .await
        .clone()
        .expect("captured coordinatorMcpToken");
    assert!(
        acp_manager
            .task_tokens
            .verify_for_task(&minted_token, &run_id, &tasks[0].id)
            .await
    );
    assert!(!run_git(&coord_dir, &["for-each-ref", "refs/helix-snapshots"]).is_empty());
    assert!(!run_git(&bare_dir, &["for-each-ref", "refs/heads/helix-tw-*"]).is_empty());

    // Abort the running remote task (simulating retry_teamwork_task / skip_teamwork_task)
    handle.abort();
    let _ = handle.await;

    // Wait for Drop-spawned cleanup to finish
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let token_alive = acp_manager
            .task_tokens
            .verify_for_task(&minted_token, &run_id, &tasks[0].id)
            .await;
        let snap_refs = run_git(&coord_dir, &["for-each-ref", "refs/helix-snapshots"]);
        let remote_branches = run_git(&bare_dir, &["for-each-ref", "refs/heads/helix-tw-*"]);
        if !token_alive && snap_refs.is_empty() && remote_branches.is_empty() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Drop cleanup did not complete: token_alive={} snap_refs={:?} remote_branches={:?}",
            token_alive,
            snap_refs,
            remote_branches
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    // Verify cancel() trims trailing slash on node.url (no double slash in request path)
    let updated_task = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    let rt_id = updated_task.remote_task_id.expect("remote_task_id persisted");
    exec.cancel(&db, &acp_manager, &tasks[0].id).await.unwrap();
    let cancel_line = captured_cancel_line
        .lock()
        .await
        .clone()
        .expect("captured cancel HTTP request");
    assert_eq!(
        cancel_line,
        format!("POST /api/worker/tasks/{}/cancel HTTP/1.1", rt_id)
    );

    server_task.abort();
}

#[tokio::test]
async fn resolve_remote_agent_connection_id_follows_precedence() {
    let db = init_memory_db().await.unwrap();
    let role_with_agent = TeamRoleConfig {
        role: "tester".to_string(),
        label: "Tester".to_string(),
        agent_connection_id: Some("role-agent".to_string()),
        agent_kind: None,
        agent_name: None,
        config_options: HashMap::new(),
        instructions: String::new(),
        enabled: true,
        target_node_id: Some("node-1".to_string()),
    };
    let role_without_agent = TeamRoleConfig {
        agent_connection_id: None,
        ..role_with_agent.clone()
    };
    let cfg = TeamworkRunConfig {
        roles: vec![role_with_agent.clone()],
        ..Default::default()
    };

    let (_proj, _run, mut task) = seed_run_and_task(&db, &cfg, None).await;

    // 1. Task agent_connection_id wins over role, mapping, and node default.
    task.agent_connection_id = Some("  task-agent  ".to_string());
    assert_eq!(
        resolve_remote_agent_connection_id(
            &task,
            Some(&role_with_agent),
            Some("mapping-agent"),
            Some("node-default-agent"),
        )
        .as_deref(),
        Some("task-agent")
    );

    // 2. Empty/whitespace task agent falls back to role agent_connection_id.
    task.agent_connection_id = Some("   ".to_string());
    assert_eq!(
        resolve_remote_agent_connection_id(
            &task,
            Some(&role_with_agent),
            Some("mapping-agent"),
            Some("node-default-agent"),
        )
        .as_deref(),
        Some("role-agent")
    );

    // 3. Missing task and role agent falls back to mapping.remote_agent_connection_id.
    task.agent_connection_id = None;
    assert_eq!(
        resolve_remote_agent_connection_id(
            &task,
            Some(&role_without_agent),
            Some("mapping-agent"),
            Some("node-default-agent"),
        )
        .as_deref(),
        Some("mapping-agent")
    );

    // 4. Empty mapping agent falls back to node.default_agent_connection_id.
    assert_eq!(
        resolve_remote_agent_connection_id(
            &task,
            Some(&role_without_agent),
            Some("  "),
            Some("node-default-agent"),
        )
        .as_deref(),
        Some("node-default-agent")
    );

    // 5. All unset/blank returns None.
    assert_eq!(
        resolve_remote_agent_connection_id(&task, Some(&role_without_agent), None, Some("")),
        None
    );
}
