use std::sync::Arc;

use chrono::{Duration, Utc};
use helix_core::db::init_memory_db;
use helix_core::service::{create_session, AcpSessionManager};
use helix_core::teamwork::engine::{
    cancel_teamwork_run, handle_worker_rework_or_failure, orchestrator_retry_teamwork_task,
    reconcile_interrupted_teamwork_runs, resume_teamwork_run, retry_teamwork_task,
    skip_teamwork_task,
};
use helix_core::teamwork::mcp::TeamworkMcpServer;
use helix_core::teamwork::remote_run::sync_remote_teamwork_snapshot;
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_run_snapshot, get_teamwork_task, upsert_teamwork_tasks,
    TeamworkRun, TeamworkRunConfig, TeamworkRunSnapshot, TeamworkRunStats, TeamworkTask,
    UpsertTeamworkTaskInput,
};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

async fn post_mcp(port: u16, token: &str, path: &str, payload: Value) -> Value {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{}", port))
        .await
        .unwrap();
    let body = payload.to_string();
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        path,
        token,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        if n == 0 || line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut buf = vec![0u8; content_length];
    reader.read_exact(&mut buf).await.unwrap();
    serde_json::from_slice(&buf).unwrap()
}

async fn insert_run(
    db: &helix_core::db::Db,
    session_id: &str,
    status: &str,
    started_at: Option<chrono::DateTime<Utc>>,
    completed_at: Option<chrono::DateTime<Utc>>,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at) VALUES (?, ?, 'Timing test', ?, ?, ?, ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(status)
    .bind(&cfg_json)
    .bind(started_at)
    .bind(completed_at)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
    run_id
}

#[test]
fn serde_backwards_compatibility_for_missing_wall_clock_fields() {
    let now = Utc::now();
    let legacy_run_json = json!({
        "id": "run-legacy",
        "session_id": "sess-1",
        "preset_id": null,
        "goal_prompt": "Legacy goal",
        "status": "completed",
        "config_json": "{}",
        "error": null,
        "created_at": now,
        "updated_at": now
    });
    let run: TeamworkRun = serde_json::from_value(legacy_run_json).unwrap();
    assert_eq!(run.started_at, None);
    assert_eq!(run.completed_at, None);

    let legacy_task_json = json!({
        "id": "task-legacy",
        "run_id": "run-legacy",
        "task_key": "T1",
        "title": "Legacy task",
        "description": "",
        "acceptance_criteria": "",
        "assigned_role": "implementer",
        "agent_connection_id": null,
        "depends_on_json": "[]",
        "status": "completed",
        "use_worktree": false,
        "worker_session_id": null,
        "worktree_branch": null,
        "worktree_merged": false,
        "retry_count": 0,
        "max_retries": 2,
        "result_summary": null,
        "rework_feedback": null,
        "position": 0,
        "created_at": now,
        "updated_at": now
    });
    let task: TeamworkTask = serde_json::from_value(legacy_task_json).unwrap();
    assert_eq!(task.started_at, None);
    assert_eq!(task.completed_at, None);
}

#[tokio::test]
async fn task_lifecycle_mcp_completion_rework_failure_and_skip_wall_clock_timing() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sess = create_session(&db, None, "Timing MCP".into(), None)
        .await
        .unwrap();
    let run_start = Utc::now() - Duration::minutes(5);
    let run_id = insert_run(&db, &sess.id, "running", Some(run_start), None).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Implement".into(),
                description: "Build feature".into(),
                acceptance_criteria: "Tests pass".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Review".into(),
                description: "Review feature".into(),
                acceptance_criteria: "Approved".into(),
                assigned_role: "reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Optional docs".into(),
                description: "Docs".into(),
                acceptance_criteria: "".into(),
                assigned_role: "writer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // Newly created pending tasks have no wall-clock timestamps
    for t in &tasks {
        assert_eq!(t.started_at, None);
        assert_eq!(t.completed_at, None);
    }

    let t1_id = tasks[0].id.clone();
    let t2_id = tasks[1].id.clone();
    let t3_id = tasks[2].id.clone();

    // Simulate T1 entering in_progress with an earlier started_at
    let t1_started = Utc::now() - Duration::seconds(90);
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', started_at = ? WHERE id = ?")
        .bind(&t1_started)
        .bind(&t1_id)
        .execute(&db)
        .await
        .unwrap();

    // Worker reports T1 completed via MCP
    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    let token = srv.bearer_token();
    let t1_path = format!("/mcp/run/{}/task/{}", run_id, t1_id);
    let resp = post_mcp(
        srv.port,
        token,
        &t1_path,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Implemented T1"
                }
            }
        }),
    )
    .await;
    assert!(resp.get("error").is_none());

    let t1_after = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_after.status, "completed");
    assert_eq!(t1_after.started_at, Some(t1_started));
    assert!(t1_after.completed_at.is_some());
    assert!(t1_after.completed_at.unwrap() >= t1_started);

    // T2 runs and reports needs_rework targeting T1
    let t2_started = Utc::now() - Duration::seconds(30);
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', started_at = ? WHERE id = ?")
        .bind(&t2_started)
        .bind(&t2_id)
        .execute(&db)
        .await
        .unwrap();

    let t2_path = format!("/mcp/run/{}/task/{}", run_id, t2_id);
    let resp = post_mcp(
        srv.port,
        token,
        &t2_path,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "needs_rework",
                    "targetTaskKey": "T1",
                    "summary": "Edge case missing",
                    "feedback": "Handle empty input"
                }
            }
        }),
    )
    .await;
    assert!(resp.get("error").is_none());

    let handled = handle_worker_rework_or_failure(&db, None, &t2_id)
        .await
        .unwrap();
    assert!(handled);

    // T1 is in rework with completed_at cleared and original started_at preserved
    let t1_rework = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_rework.status, "rework");
    assert_eq!(t1_rework.started_at, Some(t1_started));
    assert_eq!(t1_rework.completed_at, None);

    // Downstream T2 is reset to pending with completed_at cleared
    let t2_reset = get_teamwork_task(&db, &t2_id).await.unwrap();
    assert_eq!(t2_reset.status, "pending");
    assert_eq!(t2_reset.completed_at, None);

    // Skipping a never-started pending task sets completed_at while leaving started_at None
    let t3_skipped = skip_teamwork_task(None, db.clone(), acp_manager.clone(), t3_id.clone())
        .await
        .unwrap();
    assert_eq!(t3_skipped.status, "skipped");
    assert_eq!(t3_skipped.started_at, None);
    assert!(t3_skipped.completed_at.is_some());

    // Direct worker failure sets completed_at, then retry cap exhaustion moves to blocked with completed_at cleared
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', retry_count = max_retries WHERE id = ?")
        .bind(&t1_id)
        .execute(&db)
        .await
        .unwrap();
    let resp = post_mcp(
        srv.port,
        token,
        &t1_path,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "failed",
                    "summary": "Build failed"
                }
            }
        }),
    )
    .await;
    assert!(resp.get("error").is_none());

    let t1_failed = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_failed.status, "failed");
    assert!(t1_failed.completed_at.is_some());

    let handled_cap = handle_worker_rework_or_failure(&db, None, &t1_id)
        .await
        .unwrap();
    assert!(!handled_cap);
    let t1_blocked = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_blocked.status, "blocked");
    assert_eq!(t1_blocked.completed_at, None);
}

#[tokio::test]
async fn cancel_retry_orchestrator_retry_and_reconcile_keep_wall_clock_consistent() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sess = create_session(&db, None, "Cancel & Retry Timing".into(), None)
        .await
        .unwrap();
    let run_started = Utc::now() - Duration::minutes(2);
    let run_id = insert_run(&db, &sess.id, "running", Some(run_started), None).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Step 1".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Step 2".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();
    let t1_id = tasks[0].id.clone();
    let t2_id = tasks[1].id.clone();

    let t1_started = Utc::now() - Duration::seconds(45);
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', started_at = ? WHERE id = ?")
        .bind(&t1_started)
        .bind(&t1_id)
        .execute(&db)
        .await
        .unwrap();

    // Cancel run -> sets completed_at on run and on the in_progress task
    let cancelled = cancel_teamwork_run(None, db.clone(), acp_manager.clone(), run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.started_at, Some(run_started));
    assert!(cancelled.completed_at.is_some());

    let t1_after_cancel = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_after_cancel.status, "failed");
    assert_eq!(t1_after_cancel.started_at, Some(t1_started));
    assert!(t1_after_cancel.completed_at.is_some());

    // Simulate a completed run and completed downstream T2, then orchestrator_retry T1 with reset_downstream=true
    let done_at = Utc::now();
    sqlx::query("UPDATE teamwork_runs SET status = 'failed', completed_at = ? WHERE id = ?")
        .bind(&done_at)
        .bind(&run_id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', started_at = ?, completed_at = ? WHERE id = ?")
        .bind(&t1_started)
        .bind(&done_at)
        .bind(&t2_id)
        .execute(&db)
        .await
        .unwrap();

    let retried_t1 = orchestrator_retry_teamwork_task(
        None,
        db.clone(),
        acp_manager.clone(),
        t1_id.clone(),
        Some("Try again".into()),
        true,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(retried_t1.status, "pending");
    assert_eq!(retried_t1.started_at, Some(t1_started));
    assert_eq!(retried_t1.completed_at, None);

    let reset_t2 = get_teamwork_task(&db, &t2_id).await.unwrap();
    assert_eq!(reset_t2.status, "pending");
    assert_eq!(reset_t2.completed_at, None);

    // Run was moved back to running, so completed_at must be cleared while started_at is preserved
    let resumed_run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(resumed_run.status, "running");
    assert_eq!(resumed_run.started_at, Some(run_started));
    assert_eq!(resumed_run.completed_at, None);

    // Stop the background DAG loop before testing reconciliation on a separate interrupted run
    let _ = cancel_teamwork_run(None, db.clone(), acp_manager.clone(), run_id.clone()).await;

    // Reconcile interrupted run: resets in_progress task to pending with completed_at = None, keeps started_at
    let run2_started = Utc::now() - Duration::minutes(3);
    let run2_id = insert_run(&db, &sess.id, "running", Some(run2_started), None).await;
    let run2_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run2_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Interrupted step".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    let run2_t1_id = run2_tasks[0].id.clone();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', started_at = ?, completed_at = NULL WHERE id = ?")
        .bind(&t1_started)
        .bind(&run2_t1_id)
        .execute(&db)
        .await
        .unwrap();
    let summary = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .unwrap();
    assert_eq!(summary.runs_reconciled, 1);
    assert_eq!(summary.tasks_reset, 1);

    let reconciled_t1 = get_teamwork_task(&db, &run2_t1_id).await.unwrap();
    assert_eq!(reconciled_t1.status, "pending");
    assert_eq!(reconciled_t1.started_at, Some(t1_started));
    assert_eq!(reconciled_t1.completed_at, None);

    let reconciled_run = get_teamwork_run(&db, &run2_id).await.unwrap();
    assert_eq!(reconciled_run.status, "paused");
    assert_eq!(reconciled_run.started_at, Some(run2_started));
    assert_eq!(reconciled_run.completed_at, None);

    // Also verify retry_teamwork_task directly clears completed_at on a completed task
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', completed_at = ? WHERE id = ?")
        .bind(&done_at)
        .bind(&run2_t1_id)
        .execute(&db)
        .await
        .unwrap();
    let direct_retry = retry_teamwork_task(
        None,
        db.clone(),
        acp_manager.clone(),
        run2_t1_id.clone(),
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(direct_retry.status, "pending");
    assert_eq!(direct_retry.completed_at, None);
    assert_eq!(direct_retry.started_at, Some(t1_started));

    let _ = cancel_teamwork_run(None, db.clone(), acp_manager.clone(), run2_id).await;
}

#[tokio::test]
async fn remote_snapshot_sync_preserves_and_updates_wall_clock_timestamps() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sess = create_session(&db, None, "Remote Timing Session".into(), None)
        .await
        .unwrap();

    let now = Utc::now();
    let run_started = now - Duration::seconds(120);
    let task_started = now - Duration::seconds(100);
    let task_completed = now - Duration::seconds(40);

    let remote_run = TeamworkRun {
        id: "remote-run-1".into(),
        session_id: "remote-sess-1".into(),
        preset_id: None,
        goal_prompt: "Remote wall-clock sync".into(),
        status: "running".into(),
        config_json: "{}".into(),
        error: None,
        worker_node_id: None,
        remote_run_id: None,
        remote_session_id: None,
        integration_worktree_path: None,
        integration_branch: None,
        workflow_id: None,
        workflow_slug: None,
        workflow_version: None,
        workflow_inputs_json: None,
        execution_mode: "auto_dag".into(),
        started_at: Some(run_started),
        completed_at: None,
        created_at: run_started,
        updated_at: now,
    };
    let remote_task = TeamworkTask {
        id: "remote-task-1".into(),
        run_id: "remote-run-1".into(),
        task_key: "T1".into(),
        title: "Remote step".into(),
        description: "".into(),
        acceptance_criteria: "".into(),
        assigned_role: "implementer".into(),
        agent_connection_id: None,
        config_options_json: "{}".into(),
        depends_on_json: "[]".into(),
        status: "completed".into(),
        use_worktree: false,
        worker_session_id: Some("remote-worker-sess".into()),
        worktree_branch: None,
        worktree_merged: false,
        worktree_merge_error: None,
        retry_count: 0,
        max_retries: 2,
        result_summary: Some("Done".into()),
        rework_feedback: None,
        position: 0,
        target_node_id: None,
        remote_task_id: None,
        resolved_os: Some("linux".into()),
        node_kind: "agent".into(),
        node_config_json: None,
        outputs_json: None,
        output_schema_json: None,
        loop_group_id: None,
        loop_iteration: 0,
        loop_max_iterations: None,
        gate_payload_json: None,
        started_at: Some(task_started),
        completed_at: Some(task_completed),
        created_at: run_started,
        updated_at: task_completed,
        resolved_title: None,
        resolved_description: None,
        resolved_acceptance_criteria: None,
    };

    let snap1 = TeamworkRunSnapshot {
        run: remote_run.clone(),
        tasks: vec![remote_task.clone()],
        notes: vec![],
        stats: TeamworkRunStats::default(),
        artifacts: vec![],
    };

    let run_completed = now;
    let mut remote_run2 = remote_run;
    remote_run2.status = "completed".into();
    remote_run2.completed_at = Some(run_completed);
    let mut remote_task2 = remote_task;
    remote_task2.status = "rework".into();
    remote_task2.completed_at = None;

    let snap2 = TeamworkRunSnapshot {
        run: remote_run2,
        tasks: vec![remote_task2],
        notes: vec![],
        stats: TeamworkRunStats::default(),
        artifacts: vec![],
    };

    // Start a tiny mock peer server serving snap1 on request 1, snap2 on request 2
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peer_addr = listener.local_addr().unwrap();
    let body1 = serde_json::to_string(&snap1).unwrap();
    let body2 = serde_json::to_string(&snap2).unwrap();
    let server_handle = tokio::spawn(async move {
        let mut snapshots = vec![body1, body2].into_iter();
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut request_line = String::new();
            let n = reader.read_line(&mut request_line).await.unwrap();
            if n == 0 {
                continue;
            }
            let mut content_length = 0usize;
            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 || line.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        content_length = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            if content_length > 0 {
                let mut req_body = vec![0u8; content_length];
                let _ = reader.read_exact(&mut req_body).await;
            }
            let body = if request_line.contains("/api/rpc/get_teamwork_run_snapshot") {
                match snapshots.next() {
                    Some(b) => b,
                    None => break,
                }
            } else {
                "{}".to_string()
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();
            if snapshots.len() == 0 {
                break;
            }
        }
    });

    let node = create_worker_node(
        &db,
        &acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Worker".into(),
            kind: WORKER_KIND_REMOTE_HELIX.into(),
            url: format!("http://{}", peer_addr),
            auth_token: Some("test-peer-token".into()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Seed local mirrored stub row for the remote-native run
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, worker_node_id, remote_run_id, remote_session_id, created_at, updated_at) VALUES (?, ?, 'Remote wall-clock sync', 'planning', '{}', ?, 'remote-run-1', 'remote-sess-1', ?, ?)",
    )
    .bind("remote-run-1")
    .bind(&sess.id)
    .bind(&node.id)
    .bind(&run_started)
    .bind(&run_started)
    .execute(&db)
    .await
    .unwrap();

    let mirrored1 =
        sync_remote_teamwork_snapshot(None, &db, &acp_manager, "remote-run-1", false)
            .await
            .unwrap();
    assert_eq!(mirrored1.run.started_at, Some(run_started));
    assert_eq!(mirrored1.run.completed_at, None);
    assert_eq!(mirrored1.tasks[0].started_at, Some(task_started));
    assert_eq!(mirrored1.tasks[0].completed_at, Some(task_completed));

    // Read back from local SQLite snapshot to verify persistence across reconnects
    let persisted1 = get_teamwork_run_snapshot(&db, "remote-run-1".into())
        .await
        .unwrap();
    assert_eq!(persisted1.run.started_at, Some(run_started));
    assert_eq!(persisted1.run.completed_at, None);
    assert_eq!(persisted1.tasks[0].started_at, Some(task_started));
    assert_eq!(persisted1.tasks[0].completed_at, Some(task_completed));

    // Second sync: task enters rework (completed_at cleared) and run completes later
    sync_remote_teamwork_snapshot(None, &db, &acp_manager, "remote-run-1", false)
        .await
        .unwrap();

    let persisted2 = get_teamwork_run_snapshot(&db, "remote-run-1".into())
        .await
        .unwrap();
    assert_eq!(persisted2.run.started_at, Some(run_started));
    assert_eq!(persisted2.run.completed_at, Some(run_completed));
    assert_eq!(persisted2.tasks[0].started_at, Some(task_started));
    assert_eq!(persisted2.tasks[0].completed_at, None);

    server_handle.await.unwrap();
}

#[tokio::test]
async fn resume_from_paused_and_failed_preserves_started_at_and_clears_completed_at() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sess = create_session(&db, None, "Pause Resume Timing".into(), None)
        .await
        .unwrap();

    // 1. Paused run with a failed task and a blocked task -> resume resets tasks to pending,
    //    clears completed_at, preserves started_at, and moves run to running with completed_at = None.
    let run1_started = Utc::now() - Duration::minutes(4);
    let run1_id = insert_run(&db, &sess.id, "paused", Some(run1_started), None).await;
    let run1_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run1_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Failed step".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Blocked step".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();
    let t1_id = run1_tasks[0].id.clone();
    let t2_id = run1_tasks[1].id.clone();

    let t1_started = Utc::now() - Duration::seconds(120);
    let t1_failed_at = Utc::now() - Duration::seconds(60);
    let t2_started = Utc::now() - Duration::seconds(90);
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'failed', started_at = ?, completed_at = ? WHERE id = ?",
    )
    .bind(&t1_started)
    .bind(&t1_failed_at)
    .bind(&t1_id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'blocked', started_at = ?, completed_at = NULL WHERE id = ?",
    )
    .bind(&t2_started)
    .bind(&t2_id)
    .execute(&db)
    .await
    .unwrap();

    let resumed1 = resume_teamwork_run(None, db.clone(), acp_manager.clone(), run1_id.clone())
        .await
        .unwrap();
    assert_eq!(resumed1.status, "running");
    assert_eq!(resumed1.started_at, Some(run1_started));
    assert_eq!(resumed1.completed_at, None);

    let t1_after = get_teamwork_task(&db, &t1_id).await.unwrap();
    assert_eq!(t1_after.started_at, Some(t1_started));
    assert_eq!(t1_after.completed_at, None);

    let t2_after = get_teamwork_task(&db, &t2_id).await.unwrap();
    assert_eq!(t2_after.started_at, Some(t2_started));
    assert_eq!(t2_after.completed_at, None);

    let _ = cancel_teamwork_run(None, db.clone(), acp_manager.clone(), run1_id).await;

    // 2. Failed run with persisted completed_at -> resume clears run.completed_at while preserving started_at
    let run2_started = Utc::now() - Duration::minutes(6);
    let run2_failed_at = Utc::now() - Duration::minutes(1);
    let run2_id = insert_run(
        &db,
        &sess.id,
        "failed",
        Some(run2_started),
        Some(run2_failed_at),
    )
    .await;
    let run2_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run2_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Retryable step".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'failed', started_at = ?, completed_at = ? WHERE id = ?",
    )
    .bind(&t1_started)
    .bind(&run2_failed_at)
    .bind(&run2_tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let resumed2 = resume_teamwork_run(None, db.clone(), acp_manager.clone(), run2_id.clone())
        .await
        .unwrap();
    assert_eq!(resumed2.status, "running");
    assert_eq!(resumed2.started_at, Some(run2_started));
    assert_eq!(resumed2.completed_at, None);

    let _ = cancel_teamwork_run(None, db.clone(), acp_manager.clone(), run2_id).await;
}
