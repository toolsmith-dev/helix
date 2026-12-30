use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use helix_core::app_control::workspace::{handle_start_teamwork, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::host_resources::HostResourceMetrics;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    reconcile_interrupted_teamwork_runs, start_teamwork_run,
};
use helix_core::teamwork::remote_run::{
    apply_container_fallback_role_targets, is_remote_native_run, is_remote_native_worker_kind,
};
use helix_core::teamwork::{
    apply_auto_generated_roles, get_teamwork_run, get_teamwork_task, list_teamwork_notes,
    upsert_teamwork_tasks, StartTeamworkRunInput, TeamRoleConfig, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
};
use helix_core::ui_preferences::UiSettings;
use helix_core::worker::CreateSessionWorkerOptions;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_CONTAINER_PROFILE,
    WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE,
};
use serde_json::{json, Map};
use sqlx::query;

#[test]
fn remote_native_worker_kind_classification_and_container_role_targeting() {
    assert!(is_remote_native_worker_kind(WORKER_KIND_REMOTE_HELIX));
    assert!(is_remote_native_worker_kind(WORKER_KIND_SSH_REMOTE));
    assert!(!is_remote_native_worker_kind(WORKER_KIND_CONTAINER_PROFILE));

    let mut cfg = TeamworkRunConfig {
        roles: vec![
            TeamRoleConfig {
                role: "planner".to_string(),
                label: "Planner".to_string(),
                agent_connection_id: None,
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::new(),
                instructions: String::new(),
                enabled: true,
                target_node_id: None,
            },
            TeamRoleConfig {
                role: "implementer".to_string(),
                label: "Implementer".to_string(),
                agent_connection_id: None,
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::new(),
                instructions: String::new(),
                enabled: true,
                target_node_id: None,
            },
            TeamRoleConfig {
                role: "tester".to_string(),
                label: "Tester".to_string(),
                agent_connection_id: None,
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::new(),
                instructions: String::new(),
                enabled: true,
                target_node_id: Some("explicit-node".to_string()),
            },
        ],
        ..Default::default()
    };

    apply_container_fallback_role_targets(&mut cfg, "container-node-1");

    assert_eq!(cfg.roles[0].target_node_id, None, "planner runs locally");
    assert_eq!(
        cfg.roles[1].target_node_id.as_deref(),
        Some("container-node-1"),
        "unset worker role should default to container node"
    );
    assert_eq!(
        cfg.roles[2].target_node_id.as_deref(),
        Some("explicit-node"),
        "explicit target_node_id should be preserved"
    );
}

#[tokio::test]
async fn container_profile_session_falls_back_to_local_teamwork_with_all_role_targets_defaulted() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let node = create_worker_node(
        &db,
        &acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Ephemeral Build Container".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            default_agent_connection_id: Some("remote-agent-1".to_string()),
            enabled: true,
            config_json: json!({
                "runtime": "docker",
                "image": "ghcr.io/toolsmith-dev/helix-worker:latest",
                "port": 7070,
                "workingDir": "/workspace"
            })
            .to_string(),
            ..Default::default()
        },
    )
    .await
    .expect("create container node");

    let session = service::create_session_with_worker(
        &db,
        None,
        "Container Teamwork Session".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/workspace".to_string()),
            remote_sync_mode: Some("git_bundle".to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .expect("create container-bound session");

    let run = start_teamwork_run(
        None,
        db.clone(),
        acp_manager.clone(),
        StartTeamworkRunInput {
            session_id: session.id.clone(),
            goal_prompt: "Run tests inside the container".to_string(),
            preset_id: None,
            roles: None,
            max_parallel_workers: Some(2),
            max_retries: Some(1),
            auto_run_plan: Some(false),
            auto_approve_workers: Some(true),
            auto_merge_worktrees: Some(false),
            auto_roles: false,
            inherited_config_options: None,
            render_markdown: false,
        },
    )
    .await
    .expect("start teamwork run with container fallback");

    // Must run locally (not remote-native)
    assert!(!is_remote_native_run(&run));
    assert!(run.remote_run_id.is_none());
    assert!(run.worker_node_id.is_none());

    // All non-planner roles must default their target_node_id to the bound container worker
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).expect("parse config");
    let worker_roles: Vec<&TeamRoleConfig> = cfg.roles.iter().filter(|r| r.role != "planner").collect();
    assert!(!worker_roles.is_empty());
    for role in worker_roles {
        assert_eq!(
            role.target_node_id.as_deref(),
            Some(node.id.as_str()),
            "role '{}' should default target_node_id to container node",
            role.role
        );
    }

    // Fallback status note should be recorded
    let notes = list_teamwork_notes(&db, &run.id).await.expect("list notes");
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains("running Teamwork coordinator locally")),
        "expected container fallback status note, got: {:?}",
        notes
    );

    // Auto-generated roles added later by Planner must also default target_node_id to container node
    let updated_run = apply_auto_generated_roles(
        &db,
        None,
        &run.id,
        &[json!({
            "role": "security_auditor",
            "label": "Security Auditor",
            "instructions": "Audit dependencies"
        })],
        &["security_auditor".to_string()],
    )
    .await
    .expect("apply auto roles");
    let updated_cfg: TeamworkRunConfig =
        serde_json::from_str(&updated_run.config_json).expect("parse updated config");
    let auditor = updated_cfg
        .roles
        .iter()
        .find(|r| r.role == "security_auditor")
        .expect("security_auditor role added");
    assert_eq!(
        auditor.target_node_id.as_deref(),
        Some(node.id.as_str()),
        "auto-generated worker role should inherit container node target"
    );
}

#[tokio::test]
async fn remote_worker_bound_teamwork_bypasses_local_governor_without_deadlock() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    let gib: u64 = 1024 * 1024 * 1024;
    acp.workstream_governor
        .set_metrics_override(Some(HostResourceMetrics::from_raw(
            99.0,
            8,
            32 * gib,
            30 * gib,
            2 * gib,
        )));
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
        .expect("busy local");
    {
        let mut map = acp.active_turns.lock().unwrap();
        map.insert(
            busy.id.clone(),
            service::ActiveTurnEntry {
                turn_id: 0,
                started_at_ms: 0,
                streaming_text: Arc::new(std::sync::Mutex::new(String::new())),
                streaming_thought: Arc::new(std::sync::Mutex::new(String::new())),
                tool_calls: Arc::new(std::sync::Mutex::new(Vec::new())),
                plan: Arc::new(std::sync::Mutex::new(Vec::new())),
                subagents: Arc::new(std::sync::Mutex::new(Vec::new())),
                compactions: Arc::new(std::sync::Mutex::new(Vec::new())),
            },
        );
    }

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Ephemeral Build Container".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            default_agent_connection_id: Some("remote-agent-1".to_string()),
            enabled: true,
            config_json: json!({
                "runtime": "docker",
                "image": "ghcr.io/toolsmith-dev/helix-worker:latest",
                "port": 7070,
                "workingDir": "/workspace"
            })
            .to_string(),
            ..Default::default()
        },
    )
    .await
    .expect("create container node");

    let session = service::create_session_with_worker(
        &db,
        None,
        "Container Teamwork Session".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/workspace".to_string()),
            remote_sync_mode: Some("git_bundle".to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .expect("create container-bound session");

    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: None,
    };
    let mut args = Map::new();
    args.insert("sessionId".to_string(), json!(session.id));
    args.insert("goal".to_string(), json!("Run container teamwork"));
    args.insert("title".to_string(), json!("Container Teamwork"));
    args.insert("autoRunPlan".to_string(), json!(false));

    let res = handle_start_teamwork(&ctx, &args)
        .await
        .expect("handle_start_teamwork");
    assert_eq!(res["ok"], json!(true));
    assert_eq!(
        res["queued"],
        json!(false),
        "remote-worker-bound teamwork must never queue: {res}"
    );
    assert!(res["runId"].is_string());
    assert_eq!(res["status"], json!("planning"));
    assert_eq!(acp.workstream_governor.queued_count(), 0);
    assert!(acp.workstream_governor.in_flight_session_ids().is_empty());

    let run_id = res["runId"].as_str().unwrap().to_string();
    let run = get_teamwork_run(&db, &run_id).await.expect("reload run");
    assert!(run.worker_node_id.is_none());
    assert!(!is_remote_native_run(&run));
}

#[tokio::test]
async fn reconcile_interrupted_teamwork_runs_skips_remote_native_runs() {
    let db = init_memory_db().await.expect("init memory db");

    let secret_store = helix_core::secrets::SecretStore::default();
    let peer_node = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create peer node");

    let session = service::create_session(&db, None, "Reconcile Session".to_string(), None)
        .await
        .expect("create session");

    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();

    // 1. Local active run
    let local_run_id = "run-local-active".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Local Goal', 'running', ?, ?, ?)",
    )
    .bind(&local_run_id)
    .bind(&session.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let local_tasks = upsert_teamwork_tasks(
        &db,
        None,
        local_run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Local Task".to_string(),
            description: String::new(),
            acceptance_criteria: String::new(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&local_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // 2. Remote-native active run
    let remote_run_id = "run-remote-native-active".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, worker_node_id, remote_run_id, remote_session_id, created_at, updated_at) VALUES (?, ?, 'Remote Goal', 'running', ?, ?, ?, 'remote-sess-1', ?, ?)",
    )
    .bind(&remote_run_id)
    .bind(&session.id)
    .bind(&cfg_json)
    .bind(&peer_node.id)
    .bind(&remote_run_id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let remote_tasks = upsert_teamwork_tasks(
        &db,
        None,
        remote_run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Remote Task".to_string(),
            description: String::new(),
            acceptance_criteria: String::new(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&remote_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let summary = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile");
    assert_eq!(summary.runs_reconciled, 1, "only local run should be reconciled");
    assert_eq!(summary.tasks_reset, 1, "only local task should be reset");

    let local_after = get_teamwork_run(&db, &local_run_id).await.unwrap();
    assert_eq!(local_after.status, "paused");
    let local_task_after = get_teamwork_task(&db, &local_tasks[0].id).await.unwrap();
    assert_eq!(local_task_after.status, "pending");

    let remote_after = get_teamwork_run(&db, &remote_run_id).await.unwrap();
    assert_eq!(
        remote_after.status, "running",
        "remote-native run must remain running across local restart"
    );
    let remote_task_after = get_teamwork_task(&db, &remote_tasks[0].id).await.unwrap();
    assert_eq!(
        remote_task_after.status, "in_progress",
        "remote-native task must remain in_progress across local restart"
    );
}
