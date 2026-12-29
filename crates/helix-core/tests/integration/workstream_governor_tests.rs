use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::activity::get_project_activity_rollup;
use helix_core::app_control::workspace::{handle_create_session, handle_start_teamwork, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{build_captain_live_workspace_state, list_captain_workstreams};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink};
use helix_core::host_resources::{get_host_resource_snapshot, HostResourceMetrics};
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::teamwork::TeamworkSessionBinding;
use helix_core::ui_preferences::UiSettings;
use helix_core::workstream_governor::{
    evaluate_local_admission, AdmissionDecision, QueueReason, QueuedWorkstreamKind,
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use serde_json::{json, Map, Value};

const GIB: u64 = 1024 * 1024 * 1024;

fn calm_metrics() -> HostResourceMetrics {
    HostResourceMetrics::from_raw(20.0, 8, 32 * GIB, 10 * GIB, 22 * GIB)
}

fn high_ram_metrics() -> HostResourceMetrics {
    HostResourceMetrics::from_raw(25.0, 8, 32 * GIB, 29 * GIB, 3 * GIB)
}

fn high_cpu_metrics() -> HostResourceMetrics {
    HostResourceMetrics::from_raw(95.0, 8, 32 * GIB, 10 * GIB, 22 * GIB)
}

fn mark_session_active_turn(acp_manager: &AcpSessionManager, session_id: &str) {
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
fn evaluate_local_admission_rules_and_non_starvation() {
    let settings = UiSettings {
        max_concurrent_local_workstreams: 3,
        resource_guard_max_ram_percent: 85,
        resource_guard_max_cpu_percent: 90,
        ..Default::default()
    };

    // Never starve the very first local workstream even under extreme RAM + CPU load
    let extreme = HostResourceMetrics::from_raw(99.0, 8, 32 * GIB, 31 * GIB, GIB);
    assert_eq!(
        evaluate_local_admission(0, &extreme, &settings),
        AdmissionDecision::Admit
    );

    // Below cap & healthy resources -> admit
    assert_eq!(
        evaluate_local_admission(2, &calm_metrics(), &settings),
        AdmissionDecision::Admit
    );

    // At concurrency cap -> queue with ConcurrencyLimit
    match evaluate_local_admission(3, &calm_metrics(), &settings) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::ConcurrencyLimit);
            assert!(detail.contains("3/3"), "unexpected detail: {}", detail);
        }
        other => panic!("expected ConcurrencyLimit queue, got {:?}", other),
    }

    // Active >= 1 and RAM pressure -> queue with RamPressure
    match evaluate_local_admission(1, &high_ram_metrics(), &settings) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::RamPressure);
            assert!(detail.contains("RAM"), "unexpected detail: {}", detail);
        }
        other => panic!("expected RamPressure queue, got {:?}", other),
    }

    // Active >= 1 and CPU pressure -> queue with CpuPressure
    match evaluate_local_admission(1, &high_cpu_metrics(), &settings) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::CpuPressure);
            assert!(detail.contains("CPU"), "unexpected detail: {}", detail);
        }
        other => panic!("expected CpuPressure queue, got {:?}", other),
    }

    // Both RAM and CPU pressure -> ResourcePressure
    match evaluate_local_admission(1, &extreme, &settings) {
        AdmissionDecision::Queue { reason, .. } => {
            assert_eq!(reason, QueueReason::ResourcePressure);
        }
        other => panic!("expected ResourcePressure queue, got {:?}", other),
    }

    // Disabled guards (0) do not queue on high RAM/CPU
    let disabled = UiSettings {
        max_concurrent_local_workstreams: 3,
        resource_guard_max_ram_percent: 0,
        resource_guard_max_cpu_percent: 0,
        ..Default::default()
    };
    assert_eq!(
        evaluate_local_admission(1, &extreme, &disabled),
        AdmissionDecision::Admit
    );
}

#[tokio::test]
async fn concurrency_cap_queues_excess_and_drains_fifo_on_completion() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 2,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
                // Keep simulated workstream briefly alive so we observe FIFO ordering cleanly
                tokio::time::sleep(Duration::from_millis(50)).await;
            })
        })));

    let mut sessions = Vec::new();
    for i in 1..=4 {
        let s = service::create_session(&db, None, format!("Workstream {}", i), None)
            .await
            .expect("create session");
        sessions.push(s);
    }

    // Submit 1 & 2 -> admitted immediately
    for s in &sessions[0..2] {
        let out = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: s.id.clone(),
                    title: s.title.clone(),
                    project_id: None,
                    project_name: None,
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: "run".to_string(),
                    },
                },
            )
            .await
            .expect("submit");
        assert!(matches!(
            out,
            SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: false
            }
        ));
    }

    // Submit 3 & 4 -> queued FIFO at positions 1 and 2
    for (idx, s) in sessions[2..4].iter().enumerate() {
        let out = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: s.id.clone(),
                    title: s.title.clone(),
                    project_id: None,
                    project_name: None,
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: "run".to_string(),
                    },
                },
            )
            .await
            .expect("submit");
        match out {
            SubmitWorkstreamOutcome::Queued(summary) => {
                assert_eq!(summary.position, idx + 1);
                assert_eq!(summary.reason, QueueReason::ConcurrencyLimit);
            }
            other => panic!("expected Queued, got {:?}", other),
        }
    }

    let snap = get_host_resource_snapshot(&db, Some(&acp)).await;
    assert_eq!(snap.active_local_workstreams, 2);
    assert_eq!(snap.queued_local_workstreams, 2);

    // Finish workstream 1 -> workstream 3 should drain FIFO first
    acp.workstream_governor.unmark_in_flight(&sessions[0].id);
    let drained_1 = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained_1, 1);

    // Remaining queue has only workstream 4 at position 1
    let remaining = acp.workstream_governor.list_queued();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].session_id, sessions[3].id);
    assert_eq!(remaining[0].position, 1);

    // Finish workstream 2 -> workstream 4 should drain next
    acp.workstream_governor.unmark_in_flight(&sessions[1].id);
    let drained_2 = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained_2, 1);
    assert_eq!(acp.workstream_governor.queued_count(), 0);

    // Wait briefly for spawned mock launchers to record
    tokio::time::sleep(Duration::from_millis(80)).await;
    let order = launched.lock().unwrap().clone();
    assert_eq!(order, vec![sessions[2].id.clone(), sessions[3].id.clone()]);
}

#[tokio::test]
async fn ram_pressure_queues_second_workstream_and_periodic_monitor_drains_when_pressure_drops() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_millis(25));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 4,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
            })
        })));

    let s1 = service::create_session(&db, None, "First".to_string(), None)
        .await
        .expect("s1");
    let s2 = service::create_session(&db, None, "Second".to_string(), None)
        .await
        .expect("s2");

    // First workstream is NEVER starved despite high RAM
    let out1 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: s1.id.clone(),
                title: s1.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "first".to_string(),
                },
            },
        )
        .await
        .expect("submit 1");
    assert!(matches!(out1, SubmitWorkstreamOutcome::Admitted { .. }));

    // Second workstream queues due to RAM pressure while first is active
    let out2 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: s2.id.clone(),
                title: s2.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "second".to_string(),
                },
            },
        )
        .await
        .expect("submit 2");
    match out2 {
        SubmitWorkstreamOutcome::Queued(q) => {
            assert_eq!(q.reason, QueueReason::RamPressure);
        }
        other => panic!("expected RamPressure queue, got {:?}", other),
    }

    // Lower RAM pressure while s1 is STILL active; periodic monitor must auto-drain s2!
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));

    let mut drained = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if launched.lock().unwrap().contains(&s2.id) {
            drained = true;
            break;
        }
    }
    assert!(drained, "periodic pressure monitor should have drained s2");
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn teamwork_internal_workers_and_remote_sessions_bypass_local_cap_without_deadlock() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let active = service::create_session(&db, None, "Active Local".to_string(), None)
        .await
        .expect("active");
    let cloud_agent = service::create_agent_connection(
        &db,
        "Cloud Agent".to_string(),
        "hermes-gateway".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("cloud agent");
    let remote = service::create_session(
        &db,
        None,
        "Remote Workstream".to_string(),
        Some(cloud_agent.id.clone()),
    )
    .await
    .expect("remote");
    let planner = service::create_session(&db, None, "Teamwork Planner".to_string(), None)
        .await
        .expect("planner");
    let worker_child = service::create_session(&db, None, "Teamwork Worker".to_string(), None)
        .await
        .expect("worker");

    // Fill the local cap (1/1)
    let first = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: active.id.clone(),
                title: active.title.clone(),
                project_id: None,
                project_name: None,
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
        .expect("submit active");
    assert!(matches!(first, SubmitWorkstreamOutcome::Admitted { .. }));

    // Cloud-agent session bypasses local cap even when the caller passes a local-looking target.
    mark_session_active_turn(&acp, &remote.id);
    let remote_res = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: remote.id.clone(),
                title: remote.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "remote".to_string(),
                },
            },
        )
        .await
        .expect("submit remote");
    assert!(matches!(
        remote_res,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));
    assert_eq!(
        get_host_resource_snapshot(&db, Some(&acp))
            .await
            .active_local_workstreams,
        1,
        "cloud-agent session must not count as an active local workstream"
    );
    assert!(!acp.workstream_governor.in_flight_session_ids().contains(&remote.id));

    // Register planner in teamwork_session_bindings -> internal worker spawn bypasses local cap
    acp.teamwork_session_bindings.lock().await.insert(
        planner.id.clone(),
        TeamworkSessionBinding::Planner {
            run_id: "run-deadlock-check".to_string(),
        },
    );
    let tw_res = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: worker_child.id.clone(),
                title: worker_child.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: Some(planner.id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(planner.id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "worker task".to_string(),
                },
            },
        )
        .await
        .expect("submit teamwork internal worker");
    assert!(matches!(
        tw_res,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn cloud_agent_create_session_with_prompt_bypasses_full_cap_and_ram_guard() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .expect("busy");
    mark_session_active_turn(&acp, &busy.id);

    let devin = service::create_agent_connection(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("devin agent");
    let hermes = service::create_agent_connection(
        &db,
        "Hermes Gateway".to_string(),
        "hermes-gateway".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("hermes agent");

    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: None,
    };

    let mut cloud_session_ids = Vec::new();
    for (agent_id, title) in [
        (devin.id.as_str(), "Devin Cloud Prompt"),
        (hermes.id.as_str(), "Hermes Prompt"),
    ] {
        let mut args = Map::new();
        args.insert("standalone".to_string(), json!(true));
        args.insert("title".to_string(), json!(title));
        args.insert("agentId".to_string(), json!(agent_id));
        args.insert("prompt".to_string(), json!("Do remote work"));
        let res = handle_create_session(&ctx, &args)
            .await
            .expect("handle_create_session");
        assert_eq!(
            res["queued"],
            json!(false),
            "cloud-agent prompt must not queue: {res}"
        );
        assert_eq!(res["promptDispatched"], json!(true));
        assert!(res.get("queueItemId").is_none());
        cloud_session_ids.push(res["session"]["id"].as_str().unwrap().to_string());
    }

    assert_eq!(service::list_queued_workstreams(&acp).len(), 0);
    assert_eq!(acp.workstream_governor.queued_count(), 0);
    assert!(acp.workstream_governor.in_flight_session_ids().is_empty());
    while let Ok(raw) = rx.try_recv() {
        assert!(
            !raw.contains("workstream-queue-updated"),
            "unexpected queue event: {raw}"
        );
        assert!(
            !raw.contains("\"eventKind\":\"queued\""),
            "unexpected queued child event: {raw}"
        );
    }

    let snap = get_host_resource_snapshot(&db, Some(&acp)).await;
    assert_eq!(snap.active_local_workstreams, 1);
    assert_eq!(snap.queued_local_workstreams, 0);
    assert!(
        snap.format_workspace_state_line()
            .contains("Local workstreams: 1/1 active, 0 queued"),
        "unexpected host resources line: {}",
        snap.format_workspace_state_line()
    );
    for sid in cloud_session_ids {
        assert!(
            !acp.workstream_governor.in_flight_session_ids().contains(&sid),
            "cloud session must not be tracked in-flight"
        );
    }
}

#[tokio::test]
async fn cloud_agent_start_teamwork_rejects_devin_cloud_without_queueing() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .expect("busy");
    mark_session_active_turn(&acp, &busy.id);

    let devin = service::create_agent_connection(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("devin agent");
    let session = service::create_session(
        &db,
        None,
        "Cloud Teamwork Session".to_string(),
        Some(devin.id.clone()),
    )
    .await
    .expect("cloud session");

    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: None,
    };

    let mut args = Map::new();
    args.insert("sessionId".to_string(), json!(session.id));
    args.insert("goal".to_string(), json!("Run remote teamwork"));
    args.insert("title".to_string(), json!("Cloud Teamwork"));
    args.insert("autoRunPlan".to_string(), json!(false));
    let err = handle_start_teamwork(&ctx, &args)
        .await
        .expect_err("devin-cloud must be rejected for Teamwork");
    assert!(
        err.message.contains("Cloud ACP transport (devin-cloud)"),
        "expected Cloud ACP rejection error, got: {:?}",
        err
    );
    assert_eq!(service::list_queued_workstreams(&acp).len(), 0);
    assert_eq!(acp.workstream_governor.queued_count(), 0);
    while let Ok(raw) = rx.try_recv() {
        assert!(
            !raw.contains("workstream-queue-updated"),
            "unexpected queue event: {raw}"
        );
    }
    let snap = get_host_resource_snapshot(&db, Some(&acp)).await;
    assert_eq!(snap.active_local_workstreams, 1);
    assert_eq!(snap.queued_local_workstreams, 0);
}

#[tokio::test]
async fn non_local_transport_start_teamwork_bypasses_full_cap_and_never_queues() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .expect("busy");
    mark_session_active_turn(&acp, &busy.id);

    let remote_ws = service::create_agent_connection(
        &db,
        "Remote WS Agent".to_string(),
        "websocket".to_string(),
        r#"{"url":"ws://127.0.0.1:9999"}"#.to_string(),
        None,
    )
    .await
    .expect("remote ws agent");
    let session = service::create_session(
        &db,
        None,
        "Remote Teamwork Session".to_string(),
        Some(remote_ws.id.clone()),
    )
    .await
    .expect("remote session");

    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: None,
    };

    let mut args = Map::new();
    args.insert("sessionId".to_string(), json!(session.id));
    args.insert("goal".to_string(), json!("Run remote teamwork"));
    args.insert("title".to_string(), json!("Remote Teamwork"));
    args.insert("autoRunPlan".to_string(), json!(false));
    let res = handle_start_teamwork(&ctx, &args)
        .await
        .expect("handle_start_teamwork");
    assert_eq!(res["ok"], json!(true));
    assert_eq!(res["queued"], json!(false), "remote teamwork must not queue: {res}");
    assert!(res["runId"].is_string());
    assert_eq!(res["status"], json!("planning"));
    assert_eq!(service::list_queued_workstreams(&acp).len(), 0);
    assert_eq!(acp.workstream_governor.queued_count(), 0);
    while let Ok(raw) = rx.try_recv() {
        assert!(
            !raw.contains("workstream-queue-updated"),
            "unexpected queue event: {raw}"
        );
    }
    let snap = get_host_resource_snapshot(&db, Some(&acp)).await;
    assert_eq!(snap.active_local_workstreams, 1);
    assert_eq!(snap.queued_local_workstreams, 0);
}

#[tokio::test]
async fn remote_and_cloud_sessions_bypass_before_non_empty_local_queue() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .expect("busy");
    mark_session_active_turn(&acp, &busy.id);
    let queued_local = service::create_session(&db, None, "Queued Local".to_string(), None)
        .await
        .expect("queued local");

    let queued_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: queued_local.id.clone(),
                title: queued_local.title.clone(),
                project_id: None,
                project_name: None,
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
        .expect("submit queued local");
    assert!(matches!(queued_out, SubmitWorkstreamOutcome::Queued(_)));
    assert_eq!(acp.workstream_governor.queued_count(), 1);

    // Remote worker target bypasses even while a local queue is non-empty.
    let node = helix_core::worker_nodes::create_worker_node(
        &db,
        &acp.secret_store,
        helix_core::worker_nodes::UpsertWorkerNodeInput {
            name: "Remote Box".to_string(),
            kind: helix_core::worker_nodes::WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("worker node");
    let remote_worker_session = service::create_session_with_worker(
        &db,
        None,
        "Remote Worker Workstream".to_string(),
        None,
        Some(helix_core::worker::CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/workspace".to_string()),
            remote_sync_mode: Some("existing_path".to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .expect("remote worker session");
    let remote_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: remote_worker_session.id.clone(),
                title: remote_worker_session.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: Some(node.id.clone()),
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "remote".to_string(),
                },
            },
        )
        .await
        .expect("submit remote worker");
    assert!(matches!(
        remote_out,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));

    // Cloud-agent session also bypasses behind a non-empty local queue.
    let cloud_agent = service::create_agent_connection(
        &db,
        "Cloud Agent".to_string(),
        "devin-cloud".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("cloud agent");
    let cloud_session = service::create_session(
        &db,
        None,
        "Cloud Workstream".to_string(),
        Some(cloud_agent.id.clone()),
    )
    .await
    .expect("cloud session");
    let cloud_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: cloud_session.id.clone(),
                title: cloud_session.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "cloud".to_string(),
                },
            },
        )
        .await
        .expect("submit cloud");
    assert!(matches!(
        cloud_out,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));
    assert_eq!(acp.workstream_governor.queued_count(), 1);
    assert_eq!(
        service::list_queued_workstreams(&acp)[0].session_id,
        queued_local.id
    );
}

#[tokio::test]
async fn force_start_cancel_and_visibility_in_captain_and_mission_control() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let project = service::create_project(
        &db,
        "Resource Queue Project".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("captain");

    let mut children = Vec::new();
    for i in 1..=3 {
        let s = service::create_session(
            &db,
            Some(project.id.clone()),
            format!("Child {}", i),
            None,
        )
        .await
        .expect("child");
        sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
            .bind(&captain.id)
            .bind(&s.id)
            .execute(&db)
            .await
            .expect("set parent");
        children.push(s);
    }

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
            })
        })));

    // Child 1 admitted and active
    let out1 = acp
        .workstream_governor
        .submit_or_enqueue(
            Some(sink.clone()),
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: children[0].id.clone(),
                title: children[0].title.clone(),
                project_id: Some(project.id.clone()),
                project_name: Some(project.name.clone()),
                parent_session_id: Some(captain.id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(captain.id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "c1".to_string(),
                },
            },
        )
        .await
        .expect("c1");
    assert!(matches!(out1, SubmitWorkstreamOutcome::Admitted { .. }));
    mark_session_active_turn(&acp, &children[0].id);

    // Child 2 & Child 3 queued
    for child in &children[1..3] {
        let out = acp
            .workstream_governor
            .submit_or_enqueue(
                Some(sink.clone()),
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: child.id.clone(),
                    title: child.title.clone(),
                    project_id: Some(project.id.clone()),
                    project_name: Some(project.name.clone()),
                    parent_session_id: Some(captain.id.clone()),
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: Some(captain.id.clone()),
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: "queued".to_string(),
                    },
                },
            )
            .await
            .expect("queued child");
        assert!(matches!(out, SubmitWorkstreamOutcome::Queued(_)));
    }

    // 1. Captain workstreams summary shows queued state + positions
    let ws = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .expect("list workstreams");
    let ws2 = ws.iter().find(|w| w.session_id == children[1].id).unwrap();
    let ws3 = ws.iter().find(|w| w.session_id == children[2].id).unwrap();
    assert!(ws2.is_queued);
    assert!(!ws2.is_running);
    assert_eq!(ws2.queue_position, Some(1));
    assert_eq!(ws2.queue_reason.as_deref(), Some("concurrency_limit"));
    assert!(ws3.is_queued);
    assert_eq!(ws3.queue_position, Some(2));

    // 2. Captain live <workspace_state> shows status=queued and 2 queued
    let state_str = build_captain_live_workspace_state(&db, &captain, Some(&acp)).await;
    assert!(
        state_str.contains("1/1 active, 2 queued"),
        "expected 1/1 active, 2 queued in workspace_state:\n{}",
        state_str
    );
    assert!(
        state_str.contains("status=queued"),
        "expected status=queued in workspace_state:\n{}",
        state_str
    );

    // 3. Mission Control rollup surfaces queued workstreams separately from running_sessions_count
    let rollup = get_project_activity_rollup(&db, &acp)
        .await
        .expect("rollup");
    let proj_summary = rollup.iter().find(|p| p.project_id == project.id).unwrap();
    assert_eq!(proj_summary.running_sessions_count, 1);
    assert_eq!(proj_summary.queued_workstreams_count, 2);
    assert!(proj_summary
        .active_sessions
        .iter()
        .any(|s| s.session_id == children[1].id && s.is_queued && s.queue_position == Some(1)));

    // 4. Force-start Child 3 out of order (bypasses cap)
    let force_res = service::force_start_queued_workstream(
        Some(sink.clone()),
        db.clone(),
        Arc::clone(&acp),
        children[2].id.clone(),
    )
    .await
    .expect("force start");
    assert_eq!(force_res.action, "force_started");
    assert_eq!(force_res.session_id, children[2].id);

    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(launched.lock().unwrap().as_slice(), &[children[2].id.clone()]);
    assert_eq!(acp.workstream_governor.queued_count(), 1);

    // 5. Cancel Child 2 via cancel_queued_workstream
    let cancel_res = service::cancel_queued_workstream(
        Some(sink.clone()),
        db.clone(),
        Arc::clone(&acp),
        children[1].id.clone(),
    )
    .await
    .expect("cancel");
    assert_eq!(cancel_res.action, "cancelled");
    assert_eq!(acp.workstream_governor.queued_count(), 0);

    // Verify workstream-queue-updated event was emitted
    let mut saw_queue_event = false;
    while let Ok(raw) = rx.try_recv() {
        if raw.contains("workstream-queue-updated") {
            saw_queue_event = true;
        }
    }
    assert!(saw_queue_event, "expected workstream-queue-updated event");
}

#[tokio::test]
async fn app_create_session_and_app_start_teamwork_queue_when_local_cap_full() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .expect("busy");
    mark_session_active_turn(&acp, &busy.id);

    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: None,
    };

    // 1. Local app_create_session with prompt -> queued!
    let mut create_args = Map::new();
    create_args.insert("standalone".to_string(), json!(true));
    create_args.insert("title".to_string(), json!("Queued Child Session"));
    create_args.insert("prompt".to_string(), json!("Do some work"));
    let create_res = handle_create_session(&ctx, &create_args)
        .await
        .expect("handle_create_session");
    assert_eq!(create_res["queued"], json!(true));
    assert_eq!(create_res["status"], json!("queued"));
    assert_eq!(create_res["promptDispatched"], json!(false));
    assert_eq!(create_res["queuePosition"], json!(1));
    let queued_session_id = create_res["session"]["id"].as_str().unwrap().to_string();

    // 2. Local app_start_teamwork -> queued!
    let mut tw_args = Map::new();
    tw_args.insert("goal".to_string(), json!("Build feature X"));
    tw_args.insert("title".to_string(), json!("Queued Teamwork Run"));
    let tw_res = handle_start_teamwork(&ctx, &tw_args)
        .await
        .expect("handle_start_teamwork");
    assert_eq!(tw_res["ok"], json!(true));
    assert_eq!(tw_res["queued"], json!(true));
    assert_eq!(tw_res["status"], json!("queued"));
    assert_eq!(tw_res["runId"], Value::Null);
    assert_eq!(tw_res["queuePosition"], json!(2));

    let queued = service::list_queued_workstreams(&acp);
    assert_eq!(queued.len(), 2);
    assert_eq!(queued[0].session_id, queued_session_id);
    assert_eq!(queued[0].kind, QueuedWorkstreamKind::Session);
    assert_eq!(queued[1].kind, QueuedWorkstreamKind::Teamwork);

    // 3. cancel_prompt_for_session cancels a queued session cleanly
    service::cancel_prompt_for_session(None, Some(&db), &acp, queued_session_id.clone())
        .await
        .expect("cancel queued session via cancel_prompt_for_session");
    assert_eq!(service::list_queued_workstreams(&acp).len(), 1);

    // 4. Local app_create_session WITHOUT a prompt is NOT queued even when cap is full
    let mut no_prompt_args = Map::new();
    no_prompt_args.insert("standalone".to_string(), json!(true));
    no_prompt_args.insert("title".to_string(), json!("Empty Session"));
    let no_prompt_res = handle_create_session(&ctx, &no_prompt_args)
        .await
        .expect("handle_create_session without prompt");
    assert_eq!(no_prompt_res["queued"], json!(false));
    assert_eq!(no_prompt_res["promptDispatched"], json!(false));
    assert_eq!(service::list_queued_workstreams(&acp).len(), 1);
}

#[tokio::test]
async fn cpu_and_combined_pressure_queue_second_workstream_and_drain_after_full_recovery() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let both_hot = HostResourceMetrics::from_raw(96.0, 8, 32 * GIB, 30 * GIB, 2 * GIB);
    acp.workstream_governor.set_metrics_override(Some(both_hot));
    acp.workstream_governor
        .set_poll_interval(Duration::from_millis(25));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 4,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
            })
        })));

    let s1 = service::create_session(&db, None, "First Under Pressure".to_string(), None)
        .await
        .expect("s1");
    let s2 = service::create_session(&db, None, "Second Under Pressure".to_string(), None)
        .await
        .expect("s2");

    // Very first workstream is admitted even under combined RAM + CPU pressure (non-starvation)
    let out1 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: s1.id.clone(),
                title: s1.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "first".to_string(),
                },
            },
        )
        .await
        .expect("submit 1");
    assert!(matches!(out1, SubmitWorkstreamOutcome::Admitted { .. }));

    // Second workstream queues with ResourcePressure (both RAM and CPU high)
    let out2 = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: s2.id.clone(),
                title: s2.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "second".to_string(),
                },
            },
        )
        .await
        .expect("submit 2");
    match out2 {
        SubmitWorkstreamOutcome::Queued(q) => {
            assert_eq!(q.reason, QueueReason::ResourcePressure);
        }
        other => panic!("expected ResourcePressure queue, got {:?}", other),
    }

    // Partial recovery: RAM drops, but CPU is still hot -> stays queued and updates reason to CpuPressure
    acp.workstream_governor
        .set_metrics_override(Some(high_cpu_metrics()));
    let drained_partial = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained_partial, 0);
    let still_queued = acp.workstream_governor.list_queued();
    assert_eq!(still_queued.len(), 1);
    assert_eq!(still_queued[0].reason, QueueReason::CpuPressure);

    // Full recovery: CPU drops -> periodic monitor drains s2 automatically
    acp.workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    let mut drained = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if launched.lock().unwrap().contains(&s2.id) {
            drained = true;
            break;
        }
    }
    assert!(drained, "periodic monitor should drain s2 after CPU drops");
    assert_eq!(acp.workstream_governor.queued_count(), 0);
}

#[tokio::test]
async fn chained_auto_fifo_drain_on_completion_and_capacity_increase() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
                tokio::time::sleep(Duration::from_millis(20)).await;
            })
        })));

    let mut sessions = Vec::new();
    for i in 1..=4 {
        sessions.push(
            service::create_session(&db, None, format!("Chained {}", i), None)
                .await
                .expect("create session"),
        );
    }

    // Admit s1, queue s2, s3, s4
    for (idx, s) in sessions.iter().enumerate() {
        let out = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: s.id.clone(),
                    title: s.title.clone(),
                    project_id: None,
                    project_name: None,
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: format!("task {}", idx),
                    },
                },
            )
            .await
            .expect("submit");
        if idx == 0 {
            assert!(matches!(out, SubmitWorkstreamOutcome::Admitted { .. }));
        } else {
            assert!(matches!(out, SubmitWorkstreamOutcome::Queued(_)));
        }
    }

    // Release s1 and trigger a single drain; each launched item's completion automatically chains the next!
    acp.workstream_governor.unmark_in_flight(&sessions[0].id);
    acp.workstream_governor
        .trigger_drain(None, db.clone(), Arc::clone(&acp));

    let expected = vec![
        sessions[1].id.clone(),
        sessions[2].id.clone(),
        sessions[3].id.clone(),
    ];
    let mut all_drained = false;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if *launched.lock().unwrap() == expected && acp.workstream_governor.queued_count() == 0 {
            all_drained = true;
            break;
        }
    }
    assert!(
        all_drained,
        "expected strict chained FIFO drain {:?}, got {:?}",
        expected,
        *launched.lock().unwrap()
    );
}

#[tokio::test]
async fn active_teamwork_run_fills_cap_for_new_workstreams_but_never_deadlocks_internal_workers() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    // Even under high RAM + CPU pressure, internal teamwork workers must not deadlock
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let tw_parent = service::create_session(&db, None, "Teamwork Run".to_string(), None)
        .await
        .expect("tw parent");
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) \
         VALUES (?, ?, ?, 'running', '{}', ?, ?)",
    )
    .bind("run-cap-1")
    .bind(&tw_parent.id)
    .bind("Ship feature")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert teamwork run");

    let unrelated = service::create_session(&db, None, "Unrelated Local".to_string(), None)
        .await
        .expect("unrelated");
    let worker_bound = service::create_session(&db, None, "Bound Worker".to_string(), None)
        .await
        .expect("worker bound");
    let worker_helper = service::create_session(&db, None, "Worker Helper".to_string(), None)
        .await
        .expect("worker helper");

    // Unrelated local workstream IS queued because the active Teamwork run occupies the 1/1 local slot
    let unrelated_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: unrelated.id.clone(),
                title: unrelated.title.clone(),
                project_id: None,
                project_name: None,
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
        .expect("submit unrelated");
    assert!(matches!(
        unrelated_out,
        SubmitWorkstreamOutcome::Queued(q) if q.reason == QueueReason::ConcurrencyLimit
    ));

    // Bound internal Teamwork worker bypasses governor directly (by session_id)
    acp.teamwork_session_bindings.lock().await.insert(
        worker_bound.id.clone(),
        TeamworkSessionBinding::Worker {
            run_id: "run-cap-1".to_string(),
            task_id: "task-1".to_string(),
            task_key: "T1".to_string(),
            role: "backend_engineer".to_string(),
            parent_session_id: tw_parent.id.clone(),
        },
    );
    let worker_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: worker_bound.id.clone(),
                title: worker_bound.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: Some(tw_parent.id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "execute T1".to_string(),
                },
            },
        )
        .await
        .expect("submit worker");
    assert!(matches!(
        worker_out,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));

    // Helper spawned by a bound Teamwork worker (via calling_session_id) also bypasses governor
    let helper_out = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: worker_helper.id.clone(),
                title: worker_helper.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: Some(worker_bound.id.clone()),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(worker_bound.id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "helper".to_string(),
                },
            },
        )
        .await
        .expect("submit worker helper");
    assert!(matches!(
        helper_out,
        SubmitWorkstreamOutcome::Admitted {
            bypassed_governor: true
        }
    ));
}

#[tokio::test]
async fn force_start_and_cancel_by_queue_id_error_cases_and_camel_case_payloads() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    // High RAM + CPU pressure AND cap = 1
    acp.workstream_governor
        .set_metrics_override(Some(high_ram_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id.clone());
            })
        })));

    let s1 = service::create_session(&db, None, "Active".to_string(), None)
        .await
        .expect("s1");
    let s2 = service::create_session(&db, None, "Queued A".to_string(), None)
        .await
        .expect("s2");
    let s3 = service::create_session(&db, None, "Queued B".to_string(), None)
        .await
        .expect("s3");
    let s4 = service::create_session(&db, None, "Queued C".to_string(), None)
        .await
        .expect("s4");

    // Admit s1, queue s2, s3, s4
    for s in [&s1, &s2, &s3, &s4] {
        let _ = acp
            .workstream_governor
            .submit_or_enqueue(
                None,
                db.clone(),
                Arc::clone(&acp),
                WorkstreamLaunchRequest {
                    session_id: s.id.clone(),
                    title: s.title.clone(),
                    project_id: None,
                    project_name: None,
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: QueuedWorkstreamPayload::SessionPrompt {
                        prompt: "work".to_string(),
                    },
                },
            )
            .await
            .expect("submit");
    }

    let queued = service::list_queued_workstreams(&acp);
    assert_eq!(queued.len(), 3);

    // Verify camelCase JSON contract for QueuedWorkstreamSummary
    let summary_json = serde_json::to_value(&queued[0]).expect("serialize summary");
    assert_eq!(summary_json["sessionId"], s2.id);
    assert_eq!(summary_json["kind"], "session");
    assert_eq!(summary_json["status"], "queued");
    assert_eq!(summary_json["reason"], "concurrency_limit");
    assert_eq!(summary_json["position"], 1);
    assert!(summary_json["reasonDetail"].is_string());
    assert!(summary_json["enqueuedAt"].is_string());

    // Error handling: empty & unknown IDs return Err
    assert!(service::force_start_queued_workstream(
        None,
        db.clone(),
        Arc::clone(&acp),
        "   ".to_string(),
    )
    .await
    .is_err());
    assert!(service::cancel_queued_workstream(
        None,
        db.clone(),
        Arc::clone(&acp),
        "nonexistent-id".to_string(),
    )
    .await
    .is_err());

    // Force-start s3 by its queue item ID (bypassing both cap AND RAM pressure)
    let s3_queue_id = queued[1].id.clone();
    let force_res = service::force_start_queued_workstream(
        None,
        db.clone(),
        Arc::clone(&acp),
        s3_queue_id.clone(),
    )
    .await
    .expect("force start by queue id");
    let force_json = serde_json::to_value(&force_res).expect("serialize action result");
    assert_eq!(force_json["queueItemId"], s3_queue_id);
    assert_eq!(force_json["sessionId"], s3.id);
    assert_eq!(force_json["action"], "force_started");
    assert_eq!(force_json["ok"], true);

    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(launched.lock().unwrap().as_slice(), &[s3.id.clone()]);

    // Cancel s2 by its queue item ID -> s4 shifts cleanly to FIFO position 1
    let s2_queue_id = queued[0].id.clone();
    let cancel_res = service::cancel_queued_workstream(
        None,
        db.clone(),
        Arc::clone(&acp),
        s2_queue_id.clone(),
    )
    .await
    .expect("cancel by queue id");
    assert_eq!(cancel_res.queue_item_id, s2_queue_id);
    assert_eq!(cancel_res.session_id, s2.id);
    assert_eq!(cancel_res.action, "cancelled");

    let remaining = service::list_queued_workstreams(&acp);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].session_id, s4.id);
    assert_eq!(remaining[0].position, 1);
}
