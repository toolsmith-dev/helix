use std::sync::Arc;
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
    create_worker_node, fetch_remote_worker_telemetry, get_worker_node, RemoteWorkerTelemetry,
    UpsertWorkerNodeInput, WorkerTelemetryCache, WORKER_KIND_REMOTE_HELIX,
};
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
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
async fn remote_worker_status_does_not_inherit_global_local_guard_thresholds() {
    let db = init_memory_db().await.expect("db");
    let acp = Arc::new(AcpSessionManager::default());

    let mut global = UiSettings::default();
    global.max_concurrent_local_workstreams = 3;
    global.resource_guard_max_ram_percent = 85;
    global.resource_guard_max_cpu_percent = 90;
    global.resource_guard_min_free_disk_gb = 10;
    save_ui_settings(&db, global, None).await.expect("save");

    let node = create_worker_node(
        &db,
        &acp.secret_store,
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

    let node_json = serde_json::to_value(&node).expect("serialize node");
    assert!(node_json.get("maxConcurrentWorkstreams").is_none());
    assert!(node_json.get("resourceGuardMaxRamPercent").is_none());
    assert!(node_json.get("resourceGuardMaxCpuPercent").is_none());
    assert!(node_json.get("resourceGuardMinFreeDiskGb").is_none());

    let statuses = service::get_worker_nodes_telemetry(&db, &acp, false)
        .await
        .expect("telemetry statuses");
    assert_eq!(statuses.len(), 1);
    let status_json = serde_json::to_value(&statuses[0]).expect("serialize status");
    assert!(status_json.get("effectiveMaxConcurrent").is_none());
    assert!(status_json.get("effectiveMaxRamPercent").is_none());
    assert!(status_json.get("effectiveMaxCpuPercent").is_none());
    assert!(status_json.get("effectiveMinFreeDiskGb").is_none());
}

#[tokio::test]
async fn remote_workstreams_admit_immediately_regardless_of_node_limits_and_local_cap() {
    let db = init_memory_db().await.expect("db");
    let acp = Arc::new(AcpSessionManager::default());
    let gib: u64 = 1024 * 1024 * 1024;

    let mut settings = UiSettings::default();
    settings.max_concurrent_local_workstreams = 1;
    settings.resource_guard_max_ram_percent = 85;
    settings.resource_guard_max_cpu_percent = 90;
    settings.resource_guard_min_free_disk_gb = 0;
    save_ui_settings(&db, settings, None).await.expect("settings");

    // Local host is at cap (one admitted local workstream) and high RAM/CPU pressure.
    acp.workstream_governor.set_metrics_override(Some(
        HostResourceMetrics::from_raw(98.0, 8, 16 * gib, 15 * gib, gib),
    ));

    let project = service::create_project(
        &db,
        "Demo".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("project");

    let local_active = service::create_session(
        &db,
        Some(project.id.clone()),
        "Active Local".to_string(),
        None,
    )
    .await
    .expect("local active");
    let local_first = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: local_active.id.clone(),
                title: local_active.title.clone(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "busy".to_string(),
                },
            },
        )
        .await
        .expect("submit local active");
    assert!(matches!(
        local_first,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: false
        }
    ));

    // Remote node reports severe resource pressure and a queued local worker workstream.
    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create node");
    acp.worker_telemetry.set(
        &node.id,
        sample_telemetry(98.0, 95.0, Some(1.5), 5, 3),
    );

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

    // Remote worker workstreams admit immediately: no per-node cap, disk/RAM/CPU guard, or
    // local cap/queue check applies.
    for (idx, sid) in remote_sids.iter().enumerate() {
        let out = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: sid.clone(),
                    title: format!("Remote Task {}", idx + 1),
                    project_id: Some(project.id.clone()),
                    project_name: Some(project.name.clone()),
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: Some(node.id.clone()),
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: format!("task {}", idx + 1),
                    },
                },
            )
            .await
            .expect("submit remote");
        assert!(
            matches!(
                out,
                SubmitWorkstreamOutcome::Admitted {
                    bypassed_governor: true
                }
            ),
            "remote worker workstream must bypass governor immediately, got {:?}",
            out
        );
    }

    assert_eq!(acp.workstream_governor.queued_count(), 0);
    assert!(service::list_queued_workstreams(&acp).is_empty());
    let in_flight = acp.workstream_governor.in_flight_session_ids();
    assert_eq!(in_flight.len(), 1);
    assert!(in_flight.contains(&local_active.id));
    for sid in &remote_sids {
        assert!(!in_flight.contains(sid), "remote session must not be tracked in-flight");
    }

    // Local workstreams remain governed by the local cap/pressure queue.
    let local_queued = service::create_session(
        &db,
        Some(project.id.clone()),
        "Queued Local".to_string(),
        None,
    )
    .await
    .expect("queued local");
    let local_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: local_queued.id.clone(),
                title: local_queued.title.clone(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "wait".to_string(),
                },
            },
        )
        .await
        .expect("submit local queued");
    assert!(matches!(local_out, SubmitWorkstreamOutcome::Queued(_)));
    assert_eq!(acp.workstream_governor.queued_count(), 1);

    // Draining back to calm resources only launches the local queue item.
    acp.workstream_governor.unmark_in_flight(&local_active.id);
    acp.workstream_governor.set_metrics_override(Some(
        HostResourceMetrics::from_raw(20.0, 8, 16 * gib, 4 * gib, 12 * gib),
    ));
    let drained = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained, 1);
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn captain_workspace_state_formats_remote_worker_telemetry_and_fallback() {
    let db = init_memory_db().await.expect("db");
    let acp = Arc::new(AcpSessionManager::default());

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
    let fallback = format_remote_worker_state_entry(&node, None, 0, 0);
    assert_eq!(
        fallback,
        format!("Linux (id={}, os=linux, kind=remote_helix)", node.id)
    );

    // 2. With live telemetry -> enriched format
    let mut tel = sample_telemetry(18.0, 26.0, Some(82.4), 1, 0);
    tel.ram_used_gb = 4.1;
    tel.ram_total_gb = 16.0;
    let enriched = format_remote_worker_state_entry(&node, Some(&tel), 1, 0);
    assert_eq!(
        enriched,
        format!(
            "Linux (id={}, os=linux, kind=remote_helix, CPU 18%, RAM 4.1/16.0 GB (26%), Disk 82.4 GB free, 1 active, 0 queued)",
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
            && state.contains("1 active, 0 queued")
            && !state.contains("1/3 active"),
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
