use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::captain::{build_captain_live_workspace_state, format_remote_worker_state_entry};
use helix_core::db::init_memory_db;
use helix_core::host_resources::HostResourceMetrics;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};
use helix_core::worker::delegate::WorkerDelegationContext;
use helix_core::worker_nodes::{
    create_worker_node, fetch_remote_worker_telemetry, get_worker_node, update_worker_node,
    RemoteWorkerTelemetry, ResourceGuardThresholds, UpsertWorkerNodeInput, WorkerTelemetryCache,
    WORKER_KIND_REMOTE_HELIX,
};
use helix_core::workstream_governor::{
    evaluate_remote_admission, AdmissionDecision, QueueReason, QueuedWorkstreamPayload,
    SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use serde_json::json;

fn sample_telemetry(
    cpu: f32,
    ram_pct: f32,
    disk_free_gb: Option<f64>,
    active: usize,
    queued: usize,
) -> RemoteWorkerTelemetry {
    let total_bytes: u64 = 16 * 1024 * 1024 * 1024;
    let used_bytes = ((total_bytes as f64) * (ram_pct as f64 / 100.0)).round() as u64;
    let avail_bytes = total_bytes.saturating_sub(used_bytes);
    RemoteWorkerTelemetry {
        cpu_usage_percent: cpu,
        cpu_cores: 8,
        ram_used_bytes: used_bytes,
        ram_available_bytes: avail_bytes,
        ram_total_bytes: total_bytes,
        ram_used_gb: ((used_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() / 10.0,
        ram_total_gb: 16.0,
        ram_used_percent: ram_pct,
        disk_free_gb,
        disk_total_gb: disk_free_gb.map(|_| 250.0),
        disk_mount: disk_free_gb.map(|_| "/".to_string()),
        disk_available_bytes: disk_free_gb.map(|g| (g * 1024.0 * 1024.0 * 1024.0).round() as u64),
        disk_total_bytes: disk_free_gb.map(|_| 250 * 1024 * 1024 * 1024),
        active_sessions: active,
        active_workstreams: active,
        queued_workstreams: queued,
        collected_at: "2026-12-27T14:50:00Z".to_string(),
    }
}

#[tokio::test]
async fn remote_worker_telemetry_serialization_and_older_worker_fallback() {
    let tel = sample_telemetry(18.0, 26.0, Some(82.4), 1, 0);
    let val = serde_json::to_value(&tel).expect("serialize telemetry");
    assert_eq!(val["cpuUsagePercent"], 18.0);
    assert_eq!(val["ramUsedPercent"], 26.0);
    assert_eq!(val["diskFreeGb"], 82.4);
    assert_eq!(val["diskMount"], "/");
    assert_eq!(val["activeWorkstreams"], 1);
    assert_eq!(val["queuedWorkstreams"], 0);
    assert_eq!(val["collectedAt"], "2026-12-27T14:50:00Z");

    let roundtrip: RemoteWorkerTelemetry =
        serde_json::from_value(val).expect("deserialize telemetry");
    assert_eq!(roundtrip, tel);

    // Spin up a tiny mock TCP server that returns HTTP 404 for /api/worker/telemetry
    // to simulate an older helix-server worker.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nNot Found")
                .await;
        }
    });

    let db = init_memory_db().await.expect("db");
    let secret_store = SecretStore::ephemeral();
    let node = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Legacy Linux".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", addr),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create node");

    let cache = WorkerTelemetryCache::new();
    let fetched = fetch_remote_worker_telemetry(
        &db,
        &secret_store,
        &node,
        Some(&cache),
        Duration::from_secs(3),
    )
    .await
    .expect("404 should gracefully return Ok(None)");
    assert!(fetched.is_none());
    assert!(cache.get(&node.id).is_none());

    let _ = server.await;
}

#[tokio::test]
async fn per_worker_guard_override_vs_global_default_inheritance() {
    let db = init_memory_db().await.expect("db");
    let secret_store = SecretStore::ephemeral();

    let mut global = UiSettings::default();
    global.max_concurrent_local_workstreams = 3;
    global.resource_guard_max_ram_percent = 85;
    global.resource_guard_max_cpu_percent = 90;
    global.resource_guard_min_free_disk_gb = 10;

    // 1. Node with no overrides inherits all global defaults.
    let node_default = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Default Linux".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9991".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create default node");
    let eff = node_default.effective_resource_guards(&global);
    assert_eq!(eff.max_concurrent_workstreams, 3);
    assert_eq!(eff.resource_guard_max_ram_percent, 85);
    assert_eq!(eff.resource_guard_max_cpu_percent, 90);
    assert_eq!(eff.resource_guard_min_free_disk_gb, 10);

    // 2. Node with partial overrides applies overrides and inherits unspecified fields.
    let updated = update_worker_node(
        &db,
        &secret_store,
        &node_default.id,
        UpsertWorkerNodeInput {
            name: "Beefy Linux".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9991".to_string(),
            enabled: true,
            max_concurrent_workstreams: Some(6),
            resource_guard_max_ram_percent: Some(75),
            resource_guard_max_cpu_percent: None,
            resource_guard_min_free_disk_gb: Some(25),
            ..Default::default()
        },
    )
    .await
    .expect("update node");
    let reloaded = get_worker_node(&db, &updated.id).await.expect("reload");
    let eff2 = reloaded.effective_resource_guards(&global);
    assert_eq!(eff2.max_concurrent_workstreams, 6);
    assert_eq!(eff2.resource_guard_max_ram_percent, 75);
    assert_eq!(eff2.resource_guard_max_cpu_percent, 90); // inherited
    assert_eq!(eff2.resource_guard_min_free_disk_gb, 25);
}

#[test]
fn evaluate_remote_admission_rules() {
    let thresholds = ResourceGuardThresholds {
        max_concurrent_workstreams: 3,
        resource_guard_max_ram_percent: 85,
        resource_guard_max_cpu_percent: 90,
        resource_guard_min_free_disk_gb: 10,
    };

    // active == 0 never starves on RAM/CPU alone
    let hot_cpu_ram = sample_telemetry(98.0, 95.0, Some(50.0), 0, 0);
    assert_eq!(
        evaluate_remote_admission("Linux VM", 0, Some(&hot_cpu_ram), &thresholds),
        AdmissionDecision::Admit
    );

    // Hard disk guard queues even when active == 0
    let low_disk = sample_telemetry(10.0, 20.0, Some(4.2), 0, 0);
    match evaluate_remote_admission("Linux VM", 0, Some(&low_disk), &thresholds) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::DiskPressure);
            assert!(detail.contains("Linux VM"));
            assert!(detail.contains("4.2 GB"));
        }
        other => panic!("expected DiskPressure, got {:?}", other),
    }

    // Concurrency limit reached
    let healthy = sample_telemetry(20.0, 30.0, Some(80.0), 3, 0);
    match evaluate_remote_admission("Linux VM", 3, Some(&healthy), &thresholds) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::ConcurrencyLimit);
            assert!(detail.contains("3/3"));
            assert!(detail.contains("Linux VM"));
        }
        other => panic!("expected ConcurrencyLimit, got {:?}", other),
    }

    // RAM pressure when active >= 1
    let ram_hot = sample_telemetry(20.0, 88.0, Some(80.0), 1, 0);
    match evaluate_remote_admission("Linux VM", 1, Some(&ram_hot), &thresholds) {
        AdmissionDecision::Queue { reason, .. } => assert_eq!(reason, QueueReason::RamPressure),
        other => panic!("expected RamPressure, got {:?}", other),
    }

    // CPU pressure when active >= 1
    let cpu_hot = sample_telemetry(92.0, 40.0, Some(80.0), 1, 0);
    match evaluate_remote_admission("Linux VM", 1, Some(&cpu_hot), &thresholds) {
        AdmissionDecision::Queue { reason, .. } => assert_eq!(reason, QueueReason::CpuPressure),
        other => panic!("expected CpuPressure, got {:?}", other),
    }

    // Combined RAM + CPU pressure -> ResourcePressure
    match evaluate_remote_admission("Linux VM", 1, Some(&hot_cpu_ram), &thresholds) {
        AdmissionDecision::Queue { reason, .. } => {
            assert_eq!(reason, QueueReason::ResourcePressure)
        }
        other => panic!("expected ResourcePressure, got {:?}", other),
    }

    // Graceful fallback when telemetry is None (older worker): still enforces concurrency cap
    assert_eq!(
        evaluate_remote_admission("Legacy Box", 2, None, &thresholds),
        AdmissionDecision::Admit
    );
    match evaluate_remote_admission("Legacy Box", 3, None, &thresholds) {
        AdmissionDecision::Queue { reason, .. } => {
            assert_eq!(reason, QueueReason::ConcurrencyLimit)
        }
        other => panic!("expected ConcurrencyLimit without telemetry, got {:?}", other),
    }
}

#[tokio::test]
async fn remote_workstream_fifo_queuing_and_draining_independent_of_local() {
    let db = init_memory_db().await.expect("db");
    let acp = Arc::new(AcpSessionManager::default());

    let mut settings = UiSettings::default();
    settings.max_concurrent_local_workstreams = 2;
    settings.resource_guard_max_ram_percent = 85;
    settings.resource_guard_max_cpu_percent = 90;
    settings.resource_guard_min_free_disk_gb = 0;
    save_ui_settings(&db, settings, None).await.expect("settings");

    // Local host healthy
    acp.workstream_governor.set_metrics_override(Some(
        HostResourceMetrics::from_raw(15.0, 8, 16 * 1024 * 1024 * 1024, 4 * 1024 * 1024 * 1024, 12 * 1024 * 1024 * 1024),
    ));

    // Create a remote worker node with max_concurrent_workstreams = 1
    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            enabled: true,
            max_concurrent_workstreams: Some(1),
            ..Default::default()
        },
    )
    .await
    .expect("create node");

    acp.workstream_governor
        .set_remote_telemetry_override(&node.id, Some(Some(sample_telemetry(15.0, 30.0, Some(80.0), 0, 0))));

    // Create 3 remote sessions + 1 local session in DB
    let project = service::create_project(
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
    .expect("project");

    let mut remote_sids = Vec::new();
    for i in 1..=3 {
        let s = service::create_session(
            &db,
            Some(project.id.clone()),
            format!("Remote Task {}", i),
            None,
        )
        .await
        .expect("session");
        sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
            .bind(&node.id)
            .bind(&s.id)
            .execute(&db)
            .await
            .expect("bind worker");
        remote_sids.push(s.id);
    }
    let local_session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Local Task".to_string(),
        None,
    )
    .await
    .expect("local session");

    let launched_order: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let launched_clone = Arc::clone(&launched_order);
    acp.workstream_governor.set_launch_override(Some(Arc::new(move |entry| {
        let log = Arc::clone(&launched_clone);
        Box::pin(async move {
            log.lock().unwrap().push(entry.session_id);
        })
    })));

    // 1st remote workstream is admitted immediately
    let out1 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: remote_sids[0].clone(),
                title: "Remote Task 1".to_string(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: true,
                worker_node_id: Some(node.id.clone()),
                worker_node_name: Some(node.name.clone()),
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "task 1".to_string(),
                },
            },
        )
        .await
        .expect("submit 1");
    assert!(matches!(
        out1,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: false
        }
    ));

    // 2nd and 3rd remote workstreams are queued FIFO with workerNodeId & workerNodeName
    let out2 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: remote_sids[1].clone(),
                title: "Remote Task 2".to_string(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: true,
                worker_node_id: Some(node.id.clone()),
                worker_node_name: Some(node.name.clone()),
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "task 2".to_string(),
                },
            },
        )
        .await
        .expect("submit 2");
    match out2 {
        SubmitWorkstreamOutcome::Queued(summary) => {
            assert_eq!(summary.position, 1);
            assert_eq!(summary.reason, QueueReason::ConcurrencyLimit);
            assert_eq!(summary.worker_node_id.as_deref(), Some(node.id.as_str()));
            assert_eq!(summary.worker_node_name.as_deref(), Some("Linux Worker"));
        }
        other => panic!("expected Queued, got {:?}", other),
    }

    let out3 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: remote_sids[2].clone(),
                title: "Remote Task 3".to_string(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: true,
                worker_node_id: Some(node.id.clone()),
                worker_node_name: Some(node.name.clone()),
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "task 3".to_string(),
                },
            },
        )
        .await
        .expect("submit 3");
    match out3 {
        SubmitWorkstreamOutcome::Queued(summary) => {
            assert_eq!(summary.position, 2);
            assert_eq!(summary.worker_node_id.as_deref(), Some(node.id.as_str()));
        }
        other => panic!("expected Queued, got {:?}", other),
    }

    // Local workstream is still admitted immediately despite remote queue being non-empty
    let out_local = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: local_session.id.clone(),
                title: "Local Task".to_string(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                worker_node_name: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "local".to_string(),
                },
            },
        )
        .await
        .expect("submit local");
    assert!(matches!(
        out_local,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: false
        }
    ));

    // Finish 1st remote workstream and drain -> 2nd launches first (FIFO), 3rd remains queued
    acp.workstream_governor.unmark_in_flight(&remote_sids[0]);
    let drained1 = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained1, 1);

    // Wait briefly for spawned mock launcher to finish & trigger drain of 3rd
    tokio::time::sleep(Duration::from_millis(80)).await;
    let launched = launched_order.lock().unwrap().clone();
    assert_eq!(launched, vec![remote_sids[1].clone(), remote_sids[2].clone()]);
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn captain_workspace_state_formats_remote_worker_telemetry_and_fallback() {
    let db = init_memory_db().await.expect("db");
    let acp = Arc::new(AcpSessionManager::default());
    let global = UiSettings::default();

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://100.64.0.12:7420".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create node");
    sqlx::query("UPDATE worker_nodes SET os = 'linux' WHERE id = ?")
        .bind(&node.id)
        .execute(&db)
        .await
        .expect("set os");
    let node = get_worker_node(&db, &node.id).await.expect("reload");

    // 1. Without telemetry -> clean fallback format
    let fallback = format_remote_worker_state_entry(&node, None, 0, 0, &global);
    assert_eq!(
        fallback,
        format!("Linux (id={}, os=linux, kind=remote_helix)", node.id)
    );

    // 2. With live telemetry -> enriched format
    let mut tel = sample_telemetry(18.0, 26.0, Some(82.4), 1, 0);
    tel.ram_used_gb = 4.1;
    tel.ram_total_gb = 16.0;
    let enriched = format_remote_worker_state_entry(&node, Some(&tel), 1, 0, &global);
    assert_eq!(
        enriched,
        format!(
            "Linux (id={}, os=linux, kind=remote_helix, CPU 18%, RAM 4.1/16.0 GB (26%), Disk 82.4 GB free, 1/3 active, 0 queued)",
            node.id
        )
    );

    // 3. End-to-end build_captain_workspace_state reads from acp.worker_telemetry cache
    acp.worker_telemetry.set(&node.id, tel.clone());
    let captain_session = service::create_session(&db, None, "Captain".to_string(), None)
        .await
        .expect("captain session");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain_session.id)
        .execute(&db)
        .await
        .expect("set captain kind");
    let captain_session = service::get_session(&db, captain_session.id)
        .await
        .expect("reload captain");

    let state = build_captain_live_workspace_state(&db, &captain_session, Some(acp.as_ref())).await;
    assert!(
        state.contains("Remote workers: Linux (")
            && state.contains("CPU 18%")
            && state.contains("RAM 4.1/16.0 GB (26%)")
            && state.contains("Disk 82.4 GB free")
            && state.contains("1/3 active, 0 queued"),
        "unexpected workspace_state:\n{}",
        state
    );

    // 4. helix-workers MCP worker_list_nodes includes telemetry from cache
    let ctx = WorkerDelegationContext::from(acp.as_ref());
    let rpc_resp = helix_core::worker::mcp::handle_rpc_request(
        &db,
        &ctx,
        None,
        Some(&captain_session.id),
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "worker_list_nodes",
                "arguments": {}
            }
        }),
    )
    .await
    .expect("mcp response");
    let text = rpc_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("mcp text");
    let parsed: serde_json::Value = serde_json::from_str(text).expect("parse mcp json");
    assert_eq!(parsed["count"], 1);
    assert_eq!(parsed["nodes"][0]["telemetry"]["cpuUsagePercent"], 18.0);
    assert_eq!(parsed["nodes"][0]["telemetry"]["diskFreeGb"], 82.4);
    assert_eq!(parsed["nodes"][0]["telemetry"]["activeWorkstreams"], 1);
}
