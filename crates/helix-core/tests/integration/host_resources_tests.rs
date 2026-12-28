use std::sync::{Arc, Mutex};

use helix_core::captain::{build_captain_live_workspace_state, build_captain_system_prompt};
use helix_core::db::{init_memory_db, Db};
use helix_core::host_resources::{
    count_active_local_workstreams, get_host_resource_snapshot, shared_sampler,
    HostResourceMetrics, HostResourceSnapshot,
};
use helix_core::models::{AgentConnection, SESSION_KIND_CAPTAIN};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::teamwork::TeamworkSessionBinding;
use helix_core::ui_preferences::UiSettings;
use helix_core::worker_nodes::{
    collect_local_worker_telemetry, create_worker_node, UpsertWorkerNodeInput,
};

async fn create_test_agent(
    db: &Db,
    name: &str,
    transport: &str,
    config: &str,
) -> AgentConnection {
    service::create_agent_connection(
        db,
        name.to_string(),
        transport.to_string(),
        config.to_string(),
        None,
    )
    .await
    .expect("create agent connection")
}

fn mark_session_active(acp_manager: &AcpSessionManager, session_id: &str) {
    let mut map = acp_manager.active_turns.lock().unwrap();
    map.insert(
        session_id.to_string(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 0,
            streaming_text: Arc::new(Mutex::new(String::new())),
            streaming_thought: Arc::new(Mutex::new(String::new())),
            tool_calls: Arc::new(Mutex::new(Vec::new())),
            plan: Arc::new(Mutex::new(Vec::new())),
            subagents: Arc::new(Mutex::new(Vec::new())),
            compactions: Arc::new(Mutex::new(Vec::new())),
        },
    );
}

#[test]
fn host_resource_snapshot_formatting_pressure_flags_and_camel_case_serde() {
    let gib: u64 = 1024 * 1024 * 1024;
    let metrics = HostResourceMetrics::from_raw(34.4, 8, 32 * gib, 12 * gib, 20 * gib);
    let settings = UiSettings {
        max_concurrent_local_workstreams: 4,
        resource_guard_max_ram_percent: 85,
        resource_guard_max_cpu_percent: 90,
        ..Default::default()
    };

    let snap = HostResourceSnapshot::from_metrics(metrics, 2, 1, &settings);
    assert!(!snap.ram_pressure);
    assert!(!snap.cpu_pressure);
    assert_eq!(snap.active_local_workstreams, 2);
    assert_eq!(snap.queued_local_workstreams, 1);
    assert_eq!(snap.max_concurrent_local_workstreams, 4);

    let line = snap.format_workspace_state_line();
    assert_eq!(
        line,
        "Host resources: CPU 34% | RAM 12.0/32.0 GB (20.0 GB avail, 38%) | Local workstreams: 2/4 active, 1 queued (guards: RAM<=85%, CPU<=90%)"
    );

    // camelCase JSON serialization check
    let json = serde_json::to_value(&snap).expect("serialize HostResourceSnapshot");
    assert_eq!(json["cpuCores"], 8);
    assert_eq!(json["activeLocalWorkstreams"], 2);
    assert_eq!(json["queuedLocalWorkstreams"], 1);
    assert_eq!(json["maxConcurrentLocalWorkstreams"], 4);
    assert_eq!(json["resourceGuardMaxRamPercent"], 85);
    assert_eq!(json["resourceGuardMaxCpuPercent"], 90);
    assert_eq!(json["ramPressure"], false);
    assert_eq!(json["cpuPressure"], false);
    assert!(json["sampledAt"].is_string());

    // Pressure active when thresholds are met/exceeded
    let hot_metrics = HostResourceMetrics::from_raw(94.0, 8, 32 * gib, 28 * gib, 4 * gib);
    let hot_snap = HostResourceSnapshot::from_metrics(hot_metrics.clone(), 2, 3, &settings);
    assert!(hot_snap.ram_pressure);
    assert!(hot_snap.cpu_pressure);
    let hot_line = hot_snap.format_workspace_state_line();
    assert!(
        hot_line.contains("CPU 94% [HIGH]") && hot_line.contains("[HIGH] | Local workstreams: 2/4 active, 3 queued"),
        "expected [HIGH] pressure markers in line: {}",
        hot_line
    );

    // Disabled guards (0) never trigger pressure and render as off
    let disabled_settings = UiSettings {
        max_concurrent_local_workstreams: 3,
        resource_guard_max_ram_percent: 0,
        resource_guard_max_cpu_percent: 0,
        ..Default::default()
    };
    let off_snap = HostResourceSnapshot::from_metrics(hot_metrics, 1, 0, &disabled_settings);
    assert!(!off_snap.ram_pressure);
    assert!(!off_snap.cpu_pressure);
    assert!(
        off_snap
            .format_workspace_state_line()
            .contains("(guards: RAM=off, CPU=off)"),
        "expected disabled guards label: {}",
        off_snap.format_workspace_state_line()
    );
}

#[test]
fn host_resource_sampler_returns_valid_host_telemetry() {
    let sample = shared_sampler().sample();
    assert!(sample.ram_total_bytes > 0, "expected non-zero total RAM");
    assert!(sample.cpu_cores > 0, "expected non-zero CPU cores");
    assert!(
        (0.0..=100.0).contains(&sample.cpu_usage_percent),
        "CPU percent out of range: {}",
        sample.cpu_usage_percent
    );
    assert!(
        (0.0..=100.0).contains(&sample.ram_used_percent),
        "RAM percent out of range: {}",
        sample.ram_used_percent
    );
}

#[tokio::test]
async fn count_active_local_workstreams_excludes_captain_remote_and_teamwork_workers() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let local_child = service::create_session(&db, None, "Local Workstream".to_string(), None)
        .await
        .expect("create local child");

    let worker_node = create_worker_node(
        &db,
        &SecretStore::ephemeral(),
        UpsertWorkerNodeInput {
            name: "Remote Linux".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://10.0.0.99:4177".to_string(),
            auth_token: Some("tok-test".to_string()),
            device_id: None,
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
    .expect("create worker node");

    let remote_child = service::create_session(&db, None, "Remote Workstream".to_string(), None)
        .await
        .expect("create remote child");
    sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(&worker_node.id)
        .bind(&remote_child.id)
        .execute(&db)
        .await
        .expect("mark remote child");

    let tw_worker = service::create_session(&db, None, "Teamwork Internal Worker".to_string(), None)
        .await
        .expect("create teamwork worker");

    mark_session_active(&acp_manager, &captain.id);
    mark_session_active(&acp_manager, &local_child.id);
    mark_session_active(&acp_manager, &remote_child.id);
    mark_session_active(&acp_manager, &tw_worker.id);

    acp_manager.teamwork_session_bindings.lock().await.insert(
        tw_worker.id.clone(),
        TeamworkSessionBinding::Worker {
            run_id: "run-1".to_string(),
            task_id: "task-1".to_string(),
            task_key: "T1".to_string(),
            role: "backend_engineer".to_string(),
            parent_session_id: captain.id.clone(),
        },
    );

    // Active remote/cloud agent sessions (Hermes gateway + Devin Cloud) and an active
    // cloud-agent Teamwork run must not count as local workstreams either.
    let hermes_agent = create_test_agent(&db, "Hermes", "hermes-gateway", "{}").await;
    let devin_agent = create_test_agent(&db, "Devin Cloud", "devin-cloud", "{}").await;
    let hermes_active =
        service::create_session(&db, None, "Hermes Active".to_string(), Some(hermes_agent.id.clone()))
            .await
            .expect("hermes session");
    let devin_active =
        service::create_session(&db, None, "Devin Active".to_string(), Some(devin_agent.id.clone()))
            .await
            .expect("devin session");
    let cloud_teamwork = service::create_session(
        &db,
        None,
        "Cloud Teamwork".to_string(),
        Some(hermes_agent.id.clone()),
    )
    .await
    .expect("cloud teamwork session");
    mark_session_active(&acp_manager, &hermes_active.id);
    mark_session_active(&acp_manager, &devin_active.id);
    acp_manager
        .workstream_governor
        .mark_in_flight(&devin_active.id);
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) \
         VALUES (?, ?, ?, 'running', '{}', ?, ?)",
    )
    .bind("run-cloud-teamwork")
    .bind(&cloud_teamwork.id)
    .bind("Cloud teamwork")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert cloud teamwork run");

    let count = count_active_local_workstreams(&db, Some(&acp_manager)).await;
    assert_eq!(count, 1, "only the standalone local workstream should count");
    assert_eq!(
        collect_local_worker_telemetry(&db, Some(&acp_manager))
            .await
            .active_workstreams,
        1,
        "worker telemetry active_workstreams must be local-only"
    );
}

#[tokio::test]
async fn canonical_remote_workstream_predicate_covers_transports_and_session_fields() {
    let db = init_memory_db().await.expect("init memory db");
    let cases = [
        ("devin-cloud", "{}", true),
        ("hermes-gateway", "{}", true),
        ("http", r#"{"url":"http://127.0.0.1:9"}"#, true),
        ("websocket", r#"{"url":"ws://127.0.0.1:9"}"#, true),
        (
            "stdio",
            r#"{"command":"ssh","args":["user@host","hermes","acp"]}"#,
            true,
        ),
        ("stdio", r#"{"command":"/usr/bin/ssh","args":[]}"#, true),
        ("stdio", r#"{"command":"agy","args":["acp"]}"#, false),
    ];

    for (idx, (transport, config, expected_remote)) in cases.iter().enumerate() {
        let agent = create_test_agent(
            &db,
            &format!("Agent {}", idx),
            transport,
            config,
        )
        .await;
        assert_eq!(
            service::is_remote_or_cloud_agent(&agent),
            *expected_remote,
            "unexpected agent classification for transport '{}'",
            transport
        );
        let session = service::create_session(
            &db,
            None,
            format!("Session {}", idx),
            Some(agent.id.clone()),
        )
        .await
        .expect("create session");
        assert_eq!(
            service::session_is_remote_workstream(&db, &session.id).await,
            *expected_remote,
            "unexpected session classification for transport '{}'",
            transport
        );
    }

    let local_agent = create_test_agent(&db, "Local", "stdio", r#"{"command":"agy","args":["acp"]}"#).await;
    let cloud_agent = create_test_agent(&db, "Devin", "devin-cloud", "{}").await;

    // A local agent session with remote_agent_connection_id set is remote/cloud-bound.
    let remote_agent_session = service::create_session(
        &db,
        None,
        "Local With Remote Agent".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("session");
    assert!(!service::session_is_remote_workstream(&db, &remote_agent_session.id).await);
    sqlx::query("UPDATE sessions SET remote_agent_connection_id = ? WHERE id = ?")
        .bind(&cloud_agent.id)
        .bind(&remote_agent_session.id)
        .execute(&db)
        .await
        .expect("set remote agent");
    assert!(service::session_is_remote_workstream(&db, &remote_agent_session.id).await);

    // A local agent session with a worker_node_id set is a remote-worker target.
    let node = create_worker_node(
        &db,
        &SecretStore::ephemeral(),
        UpsertWorkerNodeInput {
            name: "Remote Worker".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:9".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("worker node");
    let worker_session = service::create_session(
        &db,
        None,
        "Local With Worker Node".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("session");
    sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(&node.id)
        .bind(&worker_session.id)
        .execute(&db)
        .await
        .expect("set worker node");
    assert!(service::session_is_remote_workstream(&db, &worker_session.id).await);
    assert!(!service::is_local_workstream(
        Some(&node.id),
        None,
        None
    ));
    assert!(service::is_local_workstream(None, Some(&local_agent), None));
    assert!(!service::is_local_workstream(None, Some(&cloud_agent), None));
}

#[tokio::test]
async fn count_active_local_workstreams_excludes_remote_cloud_agents_and_remote_workers_in_host_resources_line() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 5,
            resource_guard_max_ram_percent: 80,
            resource_guard_max_cpu_percent: 88,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let local_agent =
        create_test_agent(&db, "Local", "stdio", r#"{"command":"agy","args":["acp"]}"#).await;
    let hermes_agent = create_test_agent(&db, "Hermes", "hermes-gateway", "{}").await;
    let devin_agent = create_test_agent(&db, "Devin", "devin-cloud", "{}").await;
    let http_agent = create_test_agent(&db, "HTTP", "http", r#"{"url":"http://127.0.0.1:9"}"#).await;
    let ws_agent = create_test_agent(&db, "WS", "websocket", r#"{"url":"ws://127.0.0.1:9"}"#).await;
    let ssh_agent =
        create_test_agent(&db, "SSH", "stdio", r#"{"command":"/usr/bin/ssh","args":[]}"#).await;

    let local_active = service::create_session(
        &db,
        None,
        "Local Active".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("local active");
    let local_teamwork = service::create_session(
        &db,
        None,
        "Local Teamwork".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("local teamwork");
    let hermes_active = service::create_session(
        &db,
        None,
        "Hermes Active".to_string(),
        Some(hermes_agent.id.clone()),
    )
    .await
    .expect("hermes active");
    let devin_active = service::create_session(
        &db,
        None,
        "Devin Active".to_string(),
        Some(devin_agent.id.clone()),
    )
    .await
    .expect("devin active");
    let http_active = service::create_session(
        &db,
        None,
        "HTTP Active".to_string(),
        Some(http_agent.id.clone()),
    )
    .await
    .expect("http active");
    let ws_active = service::create_session(
        &db,
        None,
        "WS Active".to_string(),
        Some(ws_agent.id.clone()),
    )
    .await
    .expect("ws active");
    let ssh_active = service::create_session(
        &db,
        None,
        "SSH Active".to_string(),
        Some(ssh_agent.id.clone()),
    )
    .await
    .expect("ssh active");
    let cloud_teamwork = service::create_session(
        &db,
        None,
        "Cloud Teamwork".to_string(),
        Some(devin_agent.id.clone()),
    )
    .await
    .expect("cloud teamwork");

    let worker_node = create_worker_node(
        &db,
        &acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Linux".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:9".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker node");
    let remote_worker_active = service::create_session(
        &db,
        None,
        "Remote Worker Active".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("remote worker active");
    sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(&worker_node.id)
        .bind(&remote_worker_active.id)
        .execute(&db)
        .await
        .expect("bind remote worker");

    for sid in [
        &local_active.id,
        &local_teamwork.id,
        &hermes_active.id,
        &devin_active.id,
        &http_active.id,
        &ws_active.id,
        &ssh_active.id,
        &cloud_teamwork.id,
        &remote_worker_active.id,
    ] {
        mark_session_active(&acp_manager, sid);
    }
    acp_manager
        .workstream_governor
        .mark_in_flight(&devin_active.id);
    acp_manager
        .workstream_governor
        .mark_in_flight(&cloud_teamwork.id);

    let now = chrono::Utc::now().to_rfc3339();
    for (run_id, session_id, status) in [
        ("run-local-tw", &local_teamwork.id, "running"),
        ("run-cloud-tw", &cloud_teamwork.id, "planning"),
        ("run-remote-tw", &remote_worker_active.id, "running"),
    ] {
        sqlx::query(
            "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) \
             VALUES (?, ?, ?, ?, '{}', ?, ?)",
        )
        .bind(run_id)
        .bind(session_id)
        .bind("Teamwork")
        .bind(status)
        .bind(&now)
        .bind(&now)
        .execute(&db)
        .await
        .expect("insert teamwork run");
    }

    assert_eq!(
        count_active_local_workstreams(&db, Some(&acp_manager)).await,
        2,
        "only the local session and local Teamwork run should count"
    );

    let snap = get_host_resource_snapshot(&db, Some(&acp_manager)).await;
    assert_eq!(snap.active_local_workstreams, 2);
    assert_eq!(snap.queued_local_workstreams, 0);
    let line = snap.format_workspace_state_line();
    assert!(
        line.contains("Local workstreams: 2/5 active, 0 queued"),
        "unexpected host resources line: {}",
        line
    );

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let ws_state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;
    assert!(
        ws_state.contains("Host resources: CPU ")
            && ws_state.contains("Local workstreams: 2/5 active, 0 queued"),
        "unexpected workspace_state:\n{}",
        ws_state
    );

    let telemetry = collect_local_worker_telemetry(&db, Some(&acp_manager)).await;
    assert_eq!(
        telemetry.active_workstreams, 2,
        "collect_local_worker_telemetry active_workstreams must be local-only"
    );
    assert_eq!(telemetry.queued_workstreams, 0);
}

#[tokio::test]
async fn captain_workspace_state_and_prompt_include_host_resources() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 5,
            resource_guard_max_ram_percent: 80,
            resource_guard_max_cpu_percent: 88,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    // Even with zero children/projects/workers, <workspace_state> includes Host resources
    let ws_state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;
    assert!(ws_state.starts_with("<workspace_state>\n"));
    assert!(ws_state.ends_with("</workspace_state>\n\n"));
    assert!(
        ws_state.contains("Host resources: CPU ")
            && ws_state.contains(" | Disk ")
            && ws_state.contains(
                "Local workstreams: 0/5 active, 0 queued (guards: RAM<=80%, CPU<=88%, Disk>=10GB)"
            ),
        "expected Host resources line in workspace_state:\n{}",
        ws_state
    );

    let snap = get_host_resource_snapshot(&db, Some(&acp_manager)).await;
    assert_eq!(snap.max_concurrent_local_workstreams, 5);
    assert_eq!(snap.resource_guard_max_ram_percent, 80);
    assert_eq!(snap.resource_guard_max_cpu_percent, 88);
    assert_eq!(snap.active_local_workstreams, 0);
    assert_eq!(snap.queued_local_workstreams, 0);

    let prompt = build_captain_system_prompt(&captain, None);
    assert!(prompt.contains("Host resources:"));
    assert!(prompt.contains("queued"));
    assert!(prompt.contains("Remote workers:"));
}

#[test]
fn host_resource_metrics_sanitizes_invalid_and_out_of_range_inputs() {
    let gib: u64 = 1024 * 1024 * 1024;

    // NaN CPU -> 0.0, used/avail > total clamped to total
    let nan_metrics = HostResourceMetrics::from_raw(f32::NAN, 4, 16 * gib, 20 * gib, 18 * gib);
    assert_eq!(nan_metrics.cpu_usage_percent, 0.0);
    assert_eq!(nan_metrics.ram_used_bytes, 16 * gib);
    assert_eq!(nan_metrics.ram_available_bytes, 16 * gib);
    assert_eq!(nan_metrics.ram_used_percent, 100.0);

    // Negative and >100 CPU clamped to 0..=100
    let neg_cpu = HostResourceMetrics::from_raw(-12.5, 4, 16 * gib, 4 * gib, 12 * gib);
    assert_eq!(neg_cpu.cpu_usage_percent, 0.0);
    let over_cpu = HostResourceMetrics::from_raw(145.7, 4, 16 * gib, 4 * gib, 12 * gib);
    assert_eq!(over_cpu.cpu_usage_percent, 100.0);

    // Zero total RAM does not divide by zero
    let zero_ram = HostResourceMetrics::from_raw(15.0, 2, 0, 0, 0);
    assert_eq!(zero_ram.ram_used_percent, 0.0);
    assert_eq!(zero_ram.ram_total_gb, 0.0);
}

#[test]
fn host_resource_snapshot_single_pressure_and_mixed_guard_formatting() {
    let gib: u64 = 1024 * 1024 * 1024;

    // RAM-only pressure (exact threshold 85% triggers pressure; CPU below 90%)
    let ram_hot = HostResourceMetrics::from_raw(42.0, 8, 20 * gib, 17 * gib, 3 * gib);
    let ram_only_settings = UiSettings {
        max_concurrent_local_workstreams: 3,
        resource_guard_max_ram_percent: 85,
        resource_guard_max_cpu_percent: 0,
        ..Default::default()
    };
    let ram_snap = HostResourceSnapshot::from_metrics(ram_hot, 1, 2, &ram_only_settings);
    assert!(ram_snap.ram_pressure);
    assert!(!ram_snap.cpu_pressure);
    let ram_line = ram_snap.format_workspace_state_line();
    assert!(
        ram_line.contains("CPU 42% |")
            && ram_line.contains("85%) [HIGH] |")
            && ram_line.contains("(guards: RAM<=85%, CPU=off)"),
        "unexpected RAM-only pressure line: {}",
        ram_line
    );

    // CPU-only pressure (exact threshold 90% triggers pressure; RAM guard disabled)
    let cpu_hot = HostResourceMetrics::from_raw(90.0, 8, 32 * gib, 8 * gib, 24 * gib);
    let cpu_only_settings = UiSettings {
        max_concurrent_local_workstreams: 6,
        resource_guard_max_ram_percent: 0,
        resource_guard_max_cpu_percent: 90,
        ..Default::default()
    };
    let cpu_snap = HostResourceSnapshot::from_metrics(cpu_hot, 2, 0, &cpu_only_settings);
    assert!(!cpu_snap.ram_pressure);
    assert!(cpu_snap.cpu_pressure);
    let cpu_line = cpu_snap.format_workspace_state_line();
    assert!(
        cpu_line.contains("CPU 90% [HIGH] |")
            && !cpu_line.contains("25%) [HIGH]")
            && cpu_line.contains("(guards: RAM=off, CPU<=90%)"),
        "unexpected CPU-only pressure line: {}",
        cpu_line
    );
}

#[tokio::test]
async fn count_active_local_workstreams_counts_active_local_teamwork_runs_without_double_counting()
{
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    let local_tw_session =
        service::create_session(&db, None, "Local Teamwork".to_string(), None)
            .await
            .expect("local tw session");
    let completed_tw_session =
        service::create_session(&db, None, "Completed Teamwork".to_string(), None)
            .await
            .expect("completed tw session");

    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) \
         VALUES (?, ?, ?, 'running', '{}', ?, ?)",
    )
    .bind("run-active-local")
    .bind(&local_tw_session.id)
    .bind("Do work")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert active teamwork run");

    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) \
         VALUES (?, ?, ?, 'completed', '{}', ?, ?)",
    )
    .bind("run-completed-local")
    .bind(&completed_tw_session.id)
    .bind("Finished")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert completed teamwork run");

    // Even if the active teamwork session is also in active_turns and in_flight, it counts once
    mark_session_active(&acp_manager, &local_tw_session.id);
    acp_manager
        .workstream_governor
        .mark_in_flight(&local_tw_session.id);

    assert_eq!(
        count_active_local_workstreams(&db, Some(&acp_manager)).await,
        1
    );
    assert_eq!(count_active_local_workstreams(&db, None).await, 1);
}
