use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use helix_core::db::init_memory_db;
use helix_core::host_resources::HostResourceMetrics;
use helix_core::models::REMOTE_SYNC_MODE_EXISTING_PATH;
use helix_core::service;
use helix_core::ui_preferences::UiSettings;
use helix_core::worker::{
    send_remote_bound_prompt_with_timing, CreateSessionWorkerOptions, RemoteFollowupTiming,
};
use helix_core::worker_nodes::{
    create_worker_node, RemoteWorkerTelemetry, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const GIB: u64 = 1024 * 1024 * 1024;

fn calm_metrics() -> HostResourceMetrics {
    HostResourceMetrics::from_raw(20.0, 4, 16 * GIB, 4 * GIB, 12 * GIB)
}

fn unique_id() -> String {
    static COUNTER: AtomicUsize = AtomicUsize::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{:x}-{}", nanos, n)
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, unique_id()));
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

fn fast_test_timing() -> RemoteFollowupTiming {
    RemoteFollowupTiming {
        dispatch_timeout: Duration::from_secs(20),
        dispatch_retry_delay: Duration::from_millis(50),
        status_poll_interval: Duration::from_millis(120),
        disconnected_poll_interval: Duration::from_millis(80),
        status_poll_http_timeout: Duration::from_secs(15),
        max_consecutive_poll_failures: 5,
        ws_reconnect_initial_delay: Duration::from_millis(80),
        ws_reconnect_max_delay: Duration::from_millis(250),
        ws_connect_timeout: Duration::from_secs(15),
        post_stop_grace: Duration::from_millis(150),
    }
}

/// Write a tiny cross-platform Node.js stdio mock ACP agent script.
///
/// Protocol:
/// - Responds to `initialize` and `session/new` immediately.
/// - On `session/prompt`, extracts the prompt text (trimmed) as `<tag>`, writes
///   `<gate_dir>/started-<tag>`, and waits until `<gate_dir>/release-<tag>` exists
///   (or `session/cancel` arrives), then emits `agent_message_chunk` and responds.
fn write_gated_stdio_mock_acp_script(dir: &Path) -> PathBuf {
    let script_path = dir.join("mock_acp_stdio.js");
    let script = r#"
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const gateDir = process.argv[2];
let sessionCounter = 1;
const cancelledSessions = new Set();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }

  const id = req.id;
  const method = req.method || '';
  const params = req.params || {};

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: 1, agentCapabilities: {} }
    });
  } else if (method === 'session/new') {
    const sid = 'mock-stdio-' + (sessionCounter++) + '-' + process.pid;
    send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: sid, configOptions: [] }
    });
  } else if (method === 'session/cancel') {
    if (params.sessionId) cancelledSessions.add(params.sessionId);
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} });
    }
  } else if (method === 'session/prompt') {
    const sid = params.sessionId || '';
    let text = '';
    if (Array.isArray(params.prompt)) {
      for (const p of params.prompt) {
        if (p && typeof p.text === 'string') text += p.text;
      }
    }
    const m = text.match(/\[\[GATE:([a-zA-Z0-9_-]+)\]\]/);
    const tag = m ? m[1] : (text.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'task');
    const startedFile = path.join(gateDir, 'started-' + tag);
    const releaseFile = path.join(gateDir, 'release-' + tag);
    try { fs.writeFileSync(startedFile, String(process.pid)); } catch {}

    const check = () => {
      if (cancelledSessions.has(sid)) {
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'cancelled' }
        });
        return;
      }
      if (fs.existsSync(releaseFile)) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Completed:' + tag }
            }
          }
        });
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn' }
        });
        return;
      }
      setTimeout(check, 25);
    };
    check();
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
"#;
    fs::write(&script_path, script).unwrap();
    script_path
}

async fn start_peer_worker_server(
    max_concurrent: u32,
    gate_dir: &Path,
    script_path: &Path,
) -> (
    Arc<ServerState>,
    String,
    String,
    String,
    oneshot::Sender<()>,
) {
    let db = init_memory_db().await.expect("peer db");
    let state = ServerState::new(db.clone());
    state
        .acp_manager
        .workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    state
        .acp_manager
        .workstream_governor
        .set_poll_interval(Duration::from_millis(50));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: max_concurrent,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("update worker ui settings");

    let agent_cfg = json!({
        "command": "node",
        "args": [
            script_path.to_string_lossy().to_string(),
            gate_dir.to_string_lossy().to_string(),
        ]
    })
    .to_string();
    let agent = service::create_agent_connection(
        &db,
        "Mock Local Stdio Agent".to_string(),
        "stdio".to_string(),
        agent_cfg,
        None,
    )
    .await
    .expect("create stdio agent");

    let pairing = state.auth.generate_pairing_code().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind worker");
    let addr = listener.local_addr().unwrap();
    let router = build_router(state.clone(), None);
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = start_server_on(listener, router, rx).await;
    });

    let base_url = format!("http://{}", addr);
    let client = reqwest::Client::new();
    let pair_json: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": pairing.code,
            "deviceId": "coord-queue-test",
            "deviceName": "Coordinator"
        }))
        .send()
        .await
        .expect("pair")
        .json()
        .await
        .expect("pair json");
    let token = pair_json["token"].as_str().expect("token").to_string();

    (state, base_url, token, agent.id, tx)
}

async fn fetch_worker_telemetry(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
) -> RemoteWorkerTelemetry {
    client
        .get(format!("{}/api/worker/telemetry", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "coord-queue-test")
        .send()
        .await
        .expect("get telemetry")
        .json::<RemoteWorkerTelemetry>()
        .await
        .expect("parse telemetry")
}

async fn wait_for_file(path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    path.exists()
}

async fn wait_for_telemetry<F>(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    timeout: Duration,
    predicate: F,
) -> RemoteWorkerTelemetry
where
    F: Fn(&RemoteWorkerTelemetry) -> bool,
{
    let deadline = Instant::now() + timeout;
    let mut last = fetch_worker_telemetry(client, base_url, token).await;
    while Instant::now() < deadline {
        if predicate(&last) {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(35)).await;
        last = fetch_worker_telemetry(client, base_url, token).await;
    }
    last
}

#[tokio::test]
async fn remote_worker_queues_excess_coordinator_dispatched_sessions_and_drains_fifo() {
    let tmp = TempDirGuard::new("helix-remote-queue-e2e");
    let gate_dir = tmp.path().join("gates");
    let work_dir = tmp.path().join("workspace");
    fs::create_dir_all(&gate_dir).unwrap();
    fs::create_dir_all(&work_dir).unwrap();
    let script_path = write_gated_stdio_mock_acp_script(tmp.path());

    // 1. Start a remote helix-server worker with max_concurrent_local_workstreams = 2.
    let (_worker_state, worker_url, worker_token, worker_agent_id, worker_shutdown) =
        start_peer_worker_server(2, &gate_dir, &script_path).await;

    // 2. Set up coordinator DB + AcpSessionManager with its own cap = 2.
    let coord_db = init_memory_db().await.expect("coord db");
    let coord_state = ServerState::new(coord_db.clone());
    coord_state
        .acp_manager
        .workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    service::update_ui_settings(
        &coord_db,
        UiSettings {
            max_concurrent_local_workstreams: 2,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("coord settings");

    let node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: worker_url.clone(),
            auth_token: Some(worker_token.clone()),
            device_id: Some("coord-queue-test".to_string()),
            default_agent_connection_id: Some(worker_agent_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker node");

    let coord_project = service::create_project(
        &coord_db,
        "Coord Project".to_string(),
        String::new(),
        String::new(),
        work_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create coord project");

    // 3. Create 3 remote-bound sessions on the coordinator targeting the remote worker.
    let mut remote_sessions = Vec::new();
    for i in 1..=3 {
        let s = service::create_session_with_worker(
            &coord_db,
            Some(coord_project.id.clone()),
            format!("Remote Task {}", i),
            None,
            Some(CreateSessionWorkerOptions {
                worker_node_id: Some(node.id.clone()),
                remote_working_dir: Some(work_dir.to_string_lossy().to_string()),
                remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
                save_project_mapping: None,
            }),
        )
        .await
        .expect("create remote session");
        remote_sessions.push(s);
    }

    // 4. Dispatch task_1 and task_2 concurrently so they fill the worker's 2 active slots,
    //    then dispatch task_3 while both are active so task_3 deterministically queues on the worker.
    let mut handles = Vec::new();
    for (idx, sess) in remote_sessions.iter().take(2).enumerate() {
        let tag = format!("[[GATE:task_{}]]", idx + 1);
        let db = coord_db.clone();
        let acp = coord_state.acp_manager.clone();
        let s = sess.clone();
        handles.push(tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                None,
                &db,
                &acp,
                s,
                tag,
                None,
                fast_test_timing(),
            )
            .await
        }));
    }

    assert!(
        wait_for_file(&gate_dir.join("started-task_1"), Duration::from_secs(60)).await,
        "task_1 should start on remote worker"
    );
    assert!(
        wait_for_file(&gate_dir.join("started-task_2"), Duration::from_secs(60)).await,
        "task_2 should start on remote worker"
    );

    {
        let db = coord_db.clone();
        let acp = coord_state.acp_manager.clone();
        let s = remote_sessions[2].clone();
        handles.push(tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                None,
                &db,
                &acp,
                s,
                "[[GATE:task_3]]".to_string(),
                None,
                fast_test_timing(),
            )
            .await
        }));
    }

    // 5. Verify worker telemetry reports activeWorkstreams == 2 and queuedWorkstreams == 1,
    //    and task_3 has NOT started yet.
    let http = reqwest::Client::new();
    let tel = wait_for_telemetry(
        &http,
        &worker_url,
        &worker_token,
        Duration::from_secs(30),
        |t| t.active_workstreams == 2 && t.queued_workstreams == 1,
    )
    .await;
    assert_eq!(
        tel.active_workstreams, 2,
        "worker should have 2 active workstreams, got {:?}",
        tel
    );
    assert_eq!(
        tel.queued_workstreams, 1,
        "worker should report 1 queued workstream, got {:?}",
        tel
    );
    assert!(
        !gate_dir.join("started-task_3").exists(),
        "task_3 must remain queued on the worker while 2 tasks are active"
    );

    // 6. Bidirectional pool isolation: coordinator's OWN local workstream pool is 100%
    //    unaffected by the remote worker's full queue.
    assert_eq!(
        coord_state.acp_manager.workstream_governor.queued_count(),
        0,
        "coordinator local queue must remain empty"
    );
    let local_session = service::create_session(
        &coord_db,
        Some(coord_project.id.clone()),
        "Coordinator Local Workstream".to_string(),
        None,
    )
    .await
    .expect("create local session");
    let local_submit = coord_state
        .acp_manager
        .workstream_governor
        .submit_or_enqueue(
            None,
            coord_db.clone(),
            coord_state.acp_manager.clone(),
            WorkstreamLaunchRequest {
                session_id: local_session.id.clone(),
                title: local_session.title.clone(),
                project_id: local_session.project_id.clone(),
                project_name: Some(coord_project.name.clone()),
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "local work".to_string(),
                },
            },
        )
        .await
        .expect("submit local");
    assert!(
        matches!(
            local_submit,
            SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: false
            }
        ),
        "coordinator local workstream must admit immediately despite remote worker queue, got {:?}",
        local_submit
    );
    coord_state
        .acp_manager
        .workstream_governor
        .unmark_in_flight(&local_session.id);

    // 7. Release task_1 -> worker must automatically drain FIFO and start task_3!
    fs::write(gate_dir.join("release-task_1"), "go").unwrap();
    assert!(
        wait_for_file(&gate_dir.join("started-task_3"), Duration::from_secs(60)).await,
        "task_3 should automatically drain from worker queue once task_1 finishes"
    );

    let tel_after_drain = wait_for_telemetry(
        &http,
        &worker_url,
        &worker_token,
        Duration::from_secs(30),
        |t| t.queued_workstreams == 0,
    )
    .await;
    assert_eq!(tel_after_drain.queued_workstreams, 0);

    // 8. Release task_2 and task_3 -> all 3 remote turns must complete cleanly on coordinator.
    fs::write(gate_dir.join("release-task_2"), "go").unwrap();
    fs::write(gate_dir.join("release-task_3"), "go").unwrap();

    for (idx, h) in handles.into_iter().enumerate() {
        let res = tokio::time::timeout(Duration::from_secs(60), h)
            .await
            .expect("join timeout")
            .expect("task panic");
        assert!(
            res.is_ok(),
            "remote session {} should complete cleanly, got {:?}",
            idx + 1,
            res
        );
        let msgs = service::list_messages_for_session(&coord_db, remote_sessions[idx].id.clone())
            .await
            .expect("list messages");
        let expected = format!("Completed:task_{}", idx + 1);
        assert!(
            msgs.iter()
                .any(|m| m.role == "assistant" && m.content.contains(&expected)),
            "session {} missing expected assistant reply '{}'; got {:?}",
            idx + 1,
            expected,
            msgs
        );
    }

    let _ = worker_shutdown.send(());
}

#[tokio::test]
async fn remote_worker_queues_dispatch_prompt_followups_and_cleans_up_cancelled_queued_turn() {
    let tmp = TempDirGuard::new("helix-remote-dispatch-queue");
    let gate_dir = tmp.path().join("gates");
    let work_dir = tmp.path().join("workspace");
    fs::create_dir_all(&gate_dir).unwrap();
    fs::create_dir_all(&work_dir).unwrap();
    let script_path = write_gated_stdio_mock_acp_script(tmp.path());

    // Worker with cap = 1 so the 2nd & 3rd concurrent dispatch_prompt calls queue on the worker.
    let (worker_state, worker_url, worker_token, worker_agent_id, worker_shutdown) =
        start_peer_worker_server(1, &gate_dir, &script_path).await;

    let worker_project = service::create_project(
        &worker_state.db,
        "Worker Project".to_string(),
        String::new(),
        String::new(),
        work_dir.to_string_lossy().to_string(),
        Some(worker_agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("worker project");

    // Pre-create 3 sessions on the worker so coordinator uses `dispatch_prompt` + `get_prompt_turn_status`.
    let mut worker_sessions = Vec::new();
    for i in 1..=3 {
        let ws = service::create_session(
            &worker_state.db,
            Some(worker_project.id.clone()),
            format!("Worker Session {}", i),
            Some(worker_agent_id.clone()),
        )
        .await
        .expect("worker session");
        worker_sessions.push(ws);
    }

    let coord_db = init_memory_db().await.expect("coord db");
    let coord_state = ServerState::new(coord_db.clone());
    let node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker Cap1".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: worker_url.clone(),
            auth_token: Some(worker_token.clone()),
            device_id: Some("coord-queue-test".to_string()),
            default_agent_connection_id: Some(worker_agent_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create node");

    let mut coord_sessions = Vec::new();
    for (idx, ws) in worker_sessions.iter().enumerate() {
        let mut cs = service::create_session_with_worker(
            &coord_db,
            None,
            format!("Coord Followup {}", idx + 1),
            None,
            Some(CreateSessionWorkerOptions {
                worker_node_id: Some(node.id.clone()),
                remote_working_dir: Some(work_dir.to_string_lossy().to_string()),
                remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
                save_project_mapping: None,
            }),
        )
        .await
        .expect("coord session");
        sqlx::query("UPDATE sessions SET remote_session_id = ? WHERE id = ?")
            .bind(&ws.id)
            .bind(&cs.id)
            .execute(&coord_db)
            .await
            .expect("bind remote_session_id");
        cs.remote_session_id = Some(ws.id.clone());
        coord_sessions.push(cs);
    }

    // 1. Dispatch follow_1 (admitted immediately).
    let h1 = {
        let db = coord_db.clone();
        let acp = coord_state.acp_manager.clone();
        let s = coord_sessions[0].clone();
        tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                None,
                &db,
                &acp,
                s,
                "[[GATE:follow_1]]".to_string(),
                None,
                fast_test_timing(),
            )
            .await
        })
    };
    assert!(
        wait_for_file(&gate_dir.join("started-follow_1"), Duration::from_secs(60)).await,
        "follow_1 should start on worker"
    );

    // 2. Dispatch follow_2 and follow_3 -> both must queue on the worker (queuedWorkstreams == 2).
    let h2 = {
        let db = coord_db.clone();
        let acp = coord_state.acp_manager.clone();
        let s = coord_sessions[1].clone();
        tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                None,
                &db,
                &acp,
                s,
                "[[GATE:follow_2]]".to_string(),
                None,
                fast_test_timing(),
            )
            .await
        })
    };
    let h3 = {
        let db = coord_db.clone();
        let acp = coord_state.acp_manager.clone();
        let s = coord_sessions[2].clone();
        tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                None,
                &db,
                &acp,
                s,
                "[[GATE:follow_3]]".to_string(),
                None,
                fast_test_timing(),
            )
            .await
        })
    };

    let http = reqwest::Client::new();
    let tel = wait_for_telemetry(
        &http,
        &worker_url,
        &worker_token,
        Duration::from_secs(30),
        |t| t.active_workstreams == 1 && t.queued_workstreams == 2,
    )
    .await;
    assert_eq!(tel.active_workstreams, 1);
    assert_eq!(tel.queued_workstreams, 2);

    // Let several status_poll_interval ticks (120ms) elapse while queued to prove
    // coordinator polling of `status: "queued"` never times out or fails.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!h2.is_finished(), "queued follow_2 must stay waiting cleanly");
    assert!(!h3.is_finished(), "queued follow_3 must stay waiting cleanly");

    // 3. Cancel queued follow_2 from coordinator -> worker removes it from queue and resolves cleanly.
    service::cancel_prompt_for_session(
        None,
        Some(&coord_db),
        &coord_state.acp_manager,
        coord_sessions[1].id.clone(),
    )
    .await
    .expect("cancel queued follow_2");

    let res2 = tokio::time::timeout(Duration::from_secs(60), h2)
        .await
        .expect("h2 join timeout")
        .expect("h2 panic");
    assert!(
        res2.is_ok(),
        "cancelled queued follow_2 should resolve cleanly without error, got {:?}",
        res2
    );

    let tel_after_cancel = wait_for_telemetry(
        &http,
        &worker_url,
        &worker_token,
        Duration::from_secs(30),
        |t| t.queued_workstreams == 1,
    )
    .await;
    assert_eq!(tel_after_cancel.queued_workstreams, 1);
    assert!(!gate_dir.join("started-follow_2").exists());

    // 4. Release follow_1 -> follow_3 drains automatically and completes cleanly!
    fs::write(gate_dir.join("release-follow_1"), "go").unwrap();
    assert!(
        wait_for_file(&gate_dir.join("started-follow_3"), Duration::from_secs(60)).await,
        "follow_3 should drain and start once follow_1 finishes"
    );
    fs::write(gate_dir.join("release-follow_3"), "go").unwrap();

    let res1 = tokio::time::timeout(Duration::from_secs(60), h1)
        .await
        .expect("h1 timeout")
        .expect("h1 panic");
    let res3 = tokio::time::timeout(Duration::from_secs(60), h3)
        .await
        .expect("h3 timeout")
        .expect("h3 panic");
    assert!(res1.is_ok(), "follow_1 failed: {:?}", res1);
    assert!(res3.is_ok(), "follow_3 failed: {:?}", res3);

    let msgs3 = service::list_messages_for_session(&coord_db, coord_sessions[2].id.clone())
        .await
        .expect("msgs3");
    assert!(
        msgs3
            .iter()
            .any(|m| m.role == "assistant" && m.content.contains("Completed:follow_3")),
        "follow_3 should stream completion back to coordinator; got {:?}",
        msgs3
    );

    let _ = worker_shutdown.send(());
}
