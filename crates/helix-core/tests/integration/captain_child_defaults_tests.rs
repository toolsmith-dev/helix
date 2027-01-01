use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::models::{AgentConnection, SESSION_KIND_CAPTAIN};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    apply_role_agent_and_config, build_planner_failure_message, record_teamwork_planning_failure,
};
use helix_core::teamwork::{
    create_team_preset, get_teamwork_run, list_teamwork_notes, merge_auto_generated_roles,
    TeamPresetInput, TeamRoleConfig, TeamworkRunConfig,
};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};
use helix_core::worker_nodes::{
    create_worker_node, upsert_project_node_mapping, UpsertProjectNodeMappingInput,
    UpsertWorkerNodeInput, SYNC_STRATEGY_NONE, WORKER_KIND_REMOTE_HELIX,
};
use serde_json::{json, Value};

fn make_choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

fn make_catalog(models: &[&str], default_model: &str, thoughts: &[&str]) -> Vec<SessionConfigOption> {
    let mut opts = vec![
        SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: default_model.to_string(),
            options: models.iter().map(|m| make_choice(m, m)).collect(),
        },
        SessionConfigOption {
            id: "mode".to_string(),
            name: "Mode".to_string(),
            category: Some("mode".to_string()),
            kind: "select".to_string(),
            current_value: "default".to_string(),
            options: vec![
                make_choice("default", "Default"),
                make_choice("auto_edit", "Auto Edit"),
                make_choice("plan", "Plan"),
            ],
        },
    ];
    if !thoughts.is_empty() {
        opts.push(SessionConfigOption {
            id: "thought_level".to_string(),
            name: "Thought level".to_string(),
            category: Some("thought_level".to_string()),
            kind: "select".to_string(),
            current_value: thoughts[0].to_string(),
            options: thoughts.iter().map(|t| make_choice(t, t)).collect(),
        });
    }
    opts
}

async fn seed_agent(
    db: &helix_core::db::Db,
    acp_manager: &AcpSessionManager,
    name: &str,
    catalog: Vec<SessionConfigOption>,
) -> AgentConnection {
    let agent = service::create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create agent connection");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), catalog);
    agent
}

async fn seed_captain(
    db: &helix_core::db::Db,
    project_id: Option<String>,
    agent_id: Option<String>,
) -> helix_core::models::Session {
    service::create_session_with_worker_and_kind(
        db,
        project_id,
        "Captain".to_string(),
        agent_id,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain session")
}

async fn save_captain_child_defaults(
    db: &helix_core::db::Db,
    agent_id: Option<String>,
    options: HashMap<String, String>,
) {
    save_ui_settings(
        db,
        UiSettings {
            captain_default_child_agent_id: agent_id,
            captain_default_child_config_options: options,
            max_concurrent_local_workstreams: 8,
            resource_guard_max_ram_percent: 0,
            resource_guard_max_cpu_percent: 0,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save ui settings");
}

async fn init_no_fk_memory_db() -> helix_core::db::Db {
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(":memory:")
                .in_memory(true)
                .foreign_keys(false),
        )
        .await
        .expect("in-memory sqlite without FK enforcement");
    sqlx::migrate!("./migrations")
        .run(&db)
        .await
        .expect("run migrations");
    db
}

async fn insert_planner_run(
    db: &helix_core::db::Db,
    session_id: &str,
    agent_id: &str,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg = TeamworkRunConfig {
        roles: vec![TeamRoleConfig {
            role: "planner".to_string(),
            label: "Planner".to_string(),
            agent_connection_id: Some(agent_id.to_string()),
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::from([("model".to_string(), "gemini-4-neon".to_string())]),
            instructions: "Plan".to_string(),
            enabled: true,
            target_node_id: None,
        }],
        ..Default::default()
    };
    let cfg_json = serde_json::to_string(&cfg).expect("serialize teamwork cfg");
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at) VALUES (?, ?, NULL, ?, 'planning', ?, ?, NULL, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind("Investigate child agent inheritance")
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .expect("insert teamwork run");
    run_id
}

#[test]
fn ui_settings_captain_child_defaults_serde_and_sanitization() {
    let defaults = UiSettings::default();
    assert_eq!(defaults.captain_default_child_agent_id, None);
    assert!(defaults.captain_default_child_config_options.is_empty());

    let serialized = serde_json::to_value(&defaults).expect("serialize");
    assert!(serialized["captainDefaultChildAgentId"].is_null());
    assert_eq!(serialized["captainDefaultChildConfigOptions"], json!({}));

    let parsed: UiSettings = serde_json::from_str::<UiSettings>(
        r#"{
            "captainDefaultChildAgentId": "  agent-a  ",
            "captainDefaultChildConfigOptions": {
                " model ": " claude-sonnet-4 ",
                "thought_level": "high",
                "": "ignored",
                "mode": "   "
            }
        }"#,
    )
    .expect("deserialize")
    .sanitized();

    assert_eq!(
        parsed.captain_default_child_agent_id.as_deref(),
        Some("agent-a")
    );
    assert_eq!(parsed.captain_default_child_config_options.len(), 2);
    assert_eq!(
        parsed.captain_default_child_config_options.get("model").map(String::as_str),
        Some("claude-sonnet-4")
    );
    assert_eq!(
        parsed
            .captain_default_child_config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );

    let blank_agent = UiSettings {
        captain_default_child_agent_id: Some("   ".to_string()),
        ..Default::default()
    }
    .sanitized();
    assert_eq!(blank_agent.captain_default_child_agent_id, None);
}

#[tokio::test]
async fn captain_child_defaults_precedence_and_inherit_default() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let captain_agent = seed_agent(
        &db,
        &acp_manager,
        "Captain Agent",
        make_catalog(&["cap-default", "cap-fast"], "cap-default", &["low", "high"]),
    )
    .await;
    let worker_agent = seed_agent(
        &db,
        &acp_manager,
        "Worker Agent A",
        make_catalog(
            &["worker-a-default", "worker-a-pro", "worker-a-mini"],
            "worker-a-default",
            &["low", "medium", "high"],
        ),
    )
    .await;

    let captain = seed_captain(&db, None, Some(captain_agent.id.clone())).await;
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. Default setting (None / {}) inherits from Captain without injecting overrides.
    let inherit_args = json!({ "title": "Inherit Child" });
    let inherit_res = call_workspace_tool(&ctx, "app_create_session", inherit_args.as_object().unwrap())
        .await
        .expect("create inherit child");
    let inherit_sid = inherit_res["session"]["id"].as_str().unwrap().to_string();
    let inherit_session = service::get_session(&db, inherit_sid.clone()).await.unwrap();
    assert_eq!(
        inherit_session.agent_connection_id.as_deref(),
        Some(captain_agent.id.as_str())
    );
    assert!(
        service::get_session_config_overrides(&db, &acp_manager, &inherit_sid)
            .await
            .is_empty()
    );

    // 2. Save Settings -> Captain child default (Worker Agent A + model + thought_level).
    let mut saved_opts = HashMap::new();
    saved_opts.insert("model".to_string(), "worker-a-pro".to_string());
    saved_opts.insert("thought_level".to_string(), "low".to_string());
    saved_opts.insert("mode".to_string(), "auto_edit".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some(worker_agent.id.clone()),
            captain_default_child_config_options: saved_opts,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save ui settings");

    let default_args = json!({ "title": "Defaulted Child" });
    let default_res = call_workspace_tool(&ctx, "app_create_session", default_args.as_object().unwrap())
        .await
        .expect("create defaulted child");
    let default_sid = default_res["session"]["id"].as_str().unwrap().to_string();
    let default_session = service::get_session(&db, default_sid.clone()).await.unwrap();
    assert_eq!(
        default_session.agent_connection_id.as_deref(),
        Some(worker_agent.id.as_str())
    );
    assert_eq!(default_session.resolved_model.as_deref(), Some("worker-a-pro"));
    assert_eq!(default_session.resolved_mode.as_deref(), Some("auto_edit"));
    assert_eq!(default_session.resolved_thought_level.as_deref(), Some("low"));

    // 3. Explicit ad-hoc thoughtLevel overrides saved default while keeping saved model & mode.
    let override_args = json!({
        "title": "Overridden Child",
        "thoughtLevel": "high"
    });
    let override_res = call_workspace_tool(&ctx, "app_create_session", override_args.as_object().unwrap())
        .await
        .expect("create overridden child");
    let override_sid = override_res["session"]["id"].as_str().unwrap().to_string();
    let override_session = service::get_session(&db, override_sid).await.unwrap();
    assert_eq!(
        override_session.agent_connection_id.as_deref(),
        Some(worker_agent.id.as_str())
    );
    assert_eq!(override_session.resolved_model.as_deref(), Some("worker-a-pro"));
    assert_eq!(override_session.resolved_mode.as_deref(), Some("auto_edit"));
    assert_eq!(override_session.resolved_thought_level.as_deref(), Some("high"));
}

#[tokio::test]
async fn ad_hoc_agent_switch_without_model_does_not_leak_saved_config_options() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let agent_a = seed_agent(
        &db,
        &acp_manager,
        "Agent A",
        make_catalog(&["model-a-only", "shared-model"], "model-a-only", &["low", "high"]),
    )
    .await;
    let agent_b = seed_agent(
        &db,
        &acp_manager,
        "Agent B",
        make_catalog(&["model-b-default", "shared-model"], "model-b-default", &["low", "high"]),
    )
    .await;

    let captain = seed_captain(&db, None, Some(agent_a.id.clone())).await;

    let mut saved_opts = HashMap::new();
    saved_opts.insert("model".to_string(), "shared-model".to_string());
    saved_opts.insert("thought_level".to_string(), "high".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some(agent_a.id.clone()),
            captain_default_child_config_options: saved_opts,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save ui settings");

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // Captain explicitly switches to Agent B without specifying a model/thoughtLevel.
    let args = json!({
        "title": "Ad-hoc Agent B Child",
        "agentId": agent_b.id
    });
    let res = call_workspace_tool(&ctx, "app_create_session", args.as_object().unwrap())
        .await
        .expect("create child on agent B");
    let sid = res["session"]["id"].as_str().unwrap().to_string();
    let created = service::get_session(&db, sid.clone()).await.unwrap();
    assert_eq!(created.agent_connection_id.as_deref(), Some(agent_b.id.as_str()));
    let overrides = service::get_session_config_overrides(&db, &acp_manager, &sid).await;
    assert!(
        overrides.is_empty(),
        "Agent A's saved config options must not leak onto ad-hoc Agent B, got {:?}",
        overrides
    );
}

#[tokio::test]
async fn stale_saved_defaults_fall_back_cleanly_while_explicit_invalid_args_fail_strictly() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let captain_agent = seed_agent(
        &db,
        &acp_manager,
        "Captain Agent",
        make_catalog(&["valid-model"], "valid-model", &["low", "high"]),
    )
    .await;
    let captain = seed_captain(&db, None, Some(captain_agent.id.clone())).await;

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // Case 1: Saved default agent was deleted -> falls back cleanly to Inherit from Captain.
    let mut deleted_agent_opts = HashMap::new();
    deleted_agent_opts.insert("model".to_string(), "removed-model".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some("deleted-agent-id".to_string()),
            captain_default_child_config_options: deleted_agent_opts,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save stale agent setting");

    let res1 = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({ "title": "Stale Agent Fallback" }).as_object().unwrap(),
    )
    .await
    .expect("stale saved agent should fall back cleanly");
    let sid1 = res1["session"]["id"].as_str().unwrap().to_string();
    let s1 = service::get_session(&db, sid1.clone()).await.unwrap();
    assert_eq!(
        s1.agent_connection_id.as_deref(),
        Some(captain_agent.id.as_str())
    );
    assert!(service::get_session_config_overrides(&db, &acp_manager, &sid1)
        .await
        .is_empty());

    // Case 2: Saved default agent exists, but saved model is no longer in catalog (while thought_level is valid).
    let mut stale_model_opts = HashMap::new();
    stale_model_opts.insert("model".to_string(), "obsolete-model-v0".to_string());
    stale_model_opts.insert("thought_level".to_string(), "high".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some(captain_agent.id.clone()),
            captain_default_child_config_options: stale_model_opts,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save stale model setting");

    let res2 = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({ "title": "Stale Model Fallback" }).as_object().unwrap(),
    )
    .await
    .expect("stale saved model should warn & drop without failing spawn");
    let sid2 = res2["session"]["id"].as_str().unwrap().to_string();
    let s2 = service::get_session(&db, sid2.clone()).await.unwrap();
    let overrides2 = service::get_session_config_overrides(&db, &acp_manager, &sid2).await;
    assert!(!overrides2.contains_key("model"));
    assert_eq!(overrides2.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(s2.resolved_thought_level.as_deref(), Some("high"));

    // Case 3: Explicit ad-hoc invalid model remains a strict MCP error.
    let err = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({ "title": "Bad Explicit Model", "model": "nonexistent-model" })
            .as_object()
            .unwrap(),
    )
    .await
    .expect_err("explicit invalid model must fail strictly");
    assert!(
        err.message.to_lowercase().contains("invalid")
            || err.message.to_lowercase().contains("model"),
        "unexpected error message: {}",
        err.message
    );
}

#[tokio::test]
async fn remote_worker_does_not_inject_local_captain_default_and_prefers_mapping_or_explicit_agent() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let local_agent = seed_agent(
        &db,
        &acp_manager,
        "Local Default Agent",
        make_catalog(&["local-model"], "local-model", &["low"]),
    )
    .await;
    let project = service::create_project(
        &db,
        "Remote Proj".to_string(),
        String::new(),
        String::new(),
        "/tmp/local-proj".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let secret_store = SecretStore::ephemeral();
    let worker = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Remote Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://10.0.0.50:4177".to_string(),
            auth_token: Some("tok-linux".to_string()),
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
    .expect("create remote worker");

    let mut saved_opts = HashMap::new();
    saved_opts.insert("model".to_string(), "local-model".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some(local_agent.id.clone()),
            captain_default_child_config_options: saved_opts,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save local default");

    let captain = seed_captain(&db, Some(project.id.clone()), Some(local_agent.id.clone())).await;
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. Without project_node_mapping: local captainDefaultChildAgentId & local config options are NOT injected.
    let res_unmapped = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Remote Unmapped",
            "workerNodeId": worker.id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("remote create without mapping should succeed");
    let sid_unmapped = res_unmapped["session"]["id"].as_str().unwrap().to_string();
    let s_unmapped = service::get_session(&db, sid_unmapped.clone()).await.unwrap();
    assert_eq!(s_unmapped.worker_node_id.as_deref(), Some(worker.id.as_str()));
    assert_eq!(s_unmapped.agent_connection_id, None);
    assert_eq!(
        s_unmapped.remote_agent_connection_id, None,
        "must not inject local captainDefaultChildAgentId onto remote worker"
    );
    assert!(
        service::get_session_config_overrides(&db, &acp_manager, &sid_unmapped)
            .await
            .is_empty(),
        "must not inject local captainDefaultChildConfigOptions onto remote worker"
    );

    // 1b. An explicit coordinator-local agent id must not be forwarded to the remote target.
    let res_local_pin = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Remote Local Agent Pin",
            "workerNodeId": worker.id,
            "agentId": local_agent.id.clone()
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("remote create with coordinator-local agentId should succeed");
    let sid_local_pin = res_local_pin["session"]["id"].as_str().unwrap().to_string();
    let s_local_pin = service::get_session(&db, sid_local_pin.clone()).await.unwrap();
    assert_eq!(
        s_local_pin.remote_agent_connection_id, None,
        "must not forward coordinator-local agent UUID as remote_agent_connection_id"
    );

    // 2. With project_node_mappings.remote_agent_connection_id: prefer mapped remote agent.
    upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: worker.id.clone(),
            remote_working_dir: "/srv/remote-proj".to_string(),
            sync_strategy: SYNC_STRATEGY_NONE.to_string(),
            remote_agent_connection_id: Some("remote-mapped-agent".to_string()),
        },
    )
    .await
    .expect("upsert project node mapping");

    let res_mapped = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Remote Mapped",
            "workerNodeId": worker.id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("remote create with mapping");
    let sid_mapped = res_mapped["session"]["id"].as_str().unwrap().to_string();
    let s_mapped = service::get_session(&db, sid_mapped).await.unwrap();
    assert_eq!(
        s_mapped.remote_agent_connection_id.as_deref(),
        Some("remote-mapped-agent")
    );

    // 3. Explicit agentId overrides mapping (and does not fail against local catalog).
    let res_explicit = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Remote Explicit Agent",
            "workerNodeId": worker.id,
            "agentId": "remote-explicit-agent",
            "model": "remote-only-model"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("remote create with explicit remote agentId & model should not fail local catalog validation");
    let sid_explicit = res_explicit["session"]["id"].as_str().unwrap().to_string();
    let s_explicit = service::get_session(&db, sid_explicit.clone()).await.unwrap();
    assert_eq!(
        s_explicit.remote_agent_connection_id.as_deref(),
        Some("remote-explicit-agent")
    );
    let explicit_overrides =
        service::get_session_config_overrides(&db, &acp_manager, &sid_explicit).await;
    assert_eq!(
        explicit_overrides.get("model").map(String::as_str),
        Some("remote-only-model")
    );
}

#[tokio::test]
async fn teamwork_inherits_captain_child_defaults_for_host_planner_and_workers_and_respects_overrides() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let captain_agent = seed_agent(
        &db,
        &acp_manager,
        "Captain Agent",
        make_catalog(&["cap-model"], "cap-model", &["low"]),
    )
    .await;
    let child_agent = seed_agent(
        &db,
        &acp_manager,
        "Child Default Agent",
        make_catalog(&["child-model", "child-model-fast"], "child-model", &["low", "medium", "high"]),
    )
    .await;
    let specialist_agent = seed_agent(
        &db,
        &acp_manager,
        "Specialist Agent",
        make_catalog(&["spec-model"], "spec-model", &["low", "high"]),
    )
    .await;

    let mut saved_opts = HashMap::new();
    saved_opts.insert("model".to_string(), "child-model".to_string());
    saved_opts.insert("thought_level".to_string(), "medium".to_string());
    saved_opts.insert("mode".to_string(), "auto_edit".to_string());
    save_ui_settings(
        &db,
        UiSettings {
            captain_default_child_agent_id: Some(child_agent.id.clone()),
            captain_default_child_config_options: saved_opts,
            max_concurrent_local_workstreams: 8,
            resource_guard_max_ram_percent: 0,
            resource_guard_max_cpu_percent: 0,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save child defaults");

    let captain = seed_captain(&db, None, Some(captain_agent.id.clone())).await;
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. Auto Team Teamwork inherits Captain child defaults on host session, Planner role, and auto-generated workers.
    let auto_res = call_workspace_tool(
        &ctx,
        "app_start_teamwork",
        json!({
            "goal": "Implement feature X",
            "autoTeam": true,
            "thoughtLevel": "high"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("start auto teamwork");

    let host_sid = auto_res["sessionId"].as_str().unwrap().to_string();
    let run_id = auto_res["runId"].as_str().unwrap().to_string();
    let host_session = service::get_session(&db, host_sid).await.unwrap();
    assert_eq!(
        host_session.agent_connection_id.as_deref(),
        Some(child_agent.id.as_str())
    );
    assert_eq!(host_session.resolved_model.as_deref(), Some("child-model"));
    assert_eq!(host_session.resolved_mode.as_deref(), Some("auto_edit"));
    assert_eq!(host_session.resolved_thought_level.as_deref(), Some("high"));

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let mut cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    assert_eq!(
        cfg.inherited_config_options.get("model").map(String::as_str),
        Some("child-model")
    );
    assert_eq!(
        cfg.inherited_config_options.get("mode").map(String::as_str),
        Some("auto_edit")
    );
    assert_eq!(
        cfg.inherited_config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );

    let planner = cfg
        .roles
        .iter()
        .find(|r| r.role == "planner")
        .expect("planner role");
    assert_eq!(
        planner.agent_connection_id.as_deref(),
        Some(child_agent.id.as_str())
    );
    assert_eq!(
        planner.config_options.get("model").map(String::as_str),
        Some("child-model")
    );
    assert_eq!(
        planner.config_options.get("thought_level").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        planner.config_options.get("mode").map(String::as_str),
        Some("auto_edit")
    );

    // Auto-generated workers also inherit the resolved config options.
    let incoming_roles: Vec<Value> = vec![json!({
        "role": "implementer",
        "label": "Implementer",
        "instructions": "Build feature X"
    })];
    merge_auto_generated_roles(
        &mut cfg,
        &incoming_roles,
        &["implementer".to_string()],
        host_session.agent_connection_id.clone(),
    );
    let impl_role = cfg
        .roles
        .iter()
        .find(|r| r.role == "implementer")
        .expect("implementer role");
    assert_eq!(
        impl_role.agent_connection_id.as_deref(),
        Some(child_agent.id.as_str())
    );
    assert_eq!(
        impl_role.config_options.get("model").map(String::as_str),
        Some("child-model")
    );
    assert_eq!(
        impl_role
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );

    // 2. Explicit presetId overrides win and do not leak child_agent's model onto a role pinned to specialist_agent.
    let mut preset_model_opts = HashMap::new();
    preset_model_opts.insert("model".to_string(), "child-model-fast".to_string());
    let preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Custom Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![
                TeamRoleConfig {
                    role: "planner".to_string(),
                    label: "Planner".to_string(),
                    agent_connection_id: None,
                    agent_kind: None,
                    agent_name: None,
                    config_options: preset_model_opts,
                    instructions: "Plan".to_string(),
                    enabled: true,
                    target_node_id: None,
                },
                TeamRoleConfig {
                    role: "reviewer".to_string(),
                    label: "Reviewer".to_string(),
                    agent_connection_id: Some(specialist_agent.id.clone()),
                    agent_kind: None,
                    agent_name: None,
                    config_options: HashMap::new(),
                    instructions: "Review".to_string(),
                    enabled: true,
                    target_node_id: None,
                },
            ],
            max_parallel_workers: 2,
            max_retries: 3,
            auto_run_plan: true,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create preset");

    let preset_res = call_workspace_tool(
        &ctx,
        "app_start_teamwork",
        json!({
            "goal": "Run preset team",
            "autoTeam": false,
            "presetId": preset.id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("start preset teamwork");
    let preset_run_id = preset_res["runId"].as_str().unwrap().to_string();
    let preset_run = get_teamwork_run(&db, &preset_run_id).await.unwrap();
    let preset_cfg: TeamworkRunConfig = serde_json::from_str(&preset_run.config_json).unwrap();

    let preset_planner = preset_cfg
        .roles
        .iter()
        .find(|r| r.role == "planner")
        .unwrap();
    assert_eq!(
        preset_planner.config_options.get("model").map(String::as_str),
        Some("child-model-fast"),
        "preset model override must win over saved default"
    );
    assert_eq!(
        preset_planner
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("medium"),
        "unspecified option on matching-agent role inherits saved default"
    );

    let preset_reviewer = preset_cfg
        .roles
        .iter()
        .find(|r| r.role == "reviewer")
        .unwrap();
    assert_eq!(
        preset_reviewer.agent_connection_id.as_deref(),
        Some(specialist_agent.id.as_str())
    );
    assert!(
        preset_reviewer.config_options.is_empty(),
        "child_agent's saved options must not leak onto specialist_agent preset role"
    );
}

#[tokio::test]
async fn captain_child_inherits_captain_agent_over_project_default_for_session_and_teamwork() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let captain_agent = seed_agent(
        &db,
        &acp_manager,
        "OMP",
        make_catalog(&["omp-model", "omp-fast"], "omp-model", &["low", "high"]),
    )
    .await;
    let project_agent = seed_agent(
        &db,
        &acp_manager,
        "Antigravity",
        make_catalog(&["gemini-4-neon"], "gemini-4-neon", &["low"]),
    )
    .await;
    let project = service::create_project(
        &db,
        "Inherit Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/inherit-project".to_string(),
        Some(project_agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project with default agent");
    assert_eq!(
        project.default_agent_connection_id.as_deref(),
        Some(project_agent.id.as_str())
    );
    save_captain_child_defaults(&db, None, HashMap::new()).await;

    let captain = seed_captain(&db, Some(project.id.clone()), Some(captain_agent.id.clone())).await;
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. app_create_session child inherits Captain's agent (and model catalog), not project default.
    let create_res = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Inherited Child",
            "model": "omp-fast"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("create inherited child");
    let child_sid = create_res["session"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        create_res["session"]["agentConnectionId"].as_str(),
        Some(captain_agent.id.as_str()),
        "child must inherit Captain agent even when project has a default agent"
    );
    assert_eq!(
        create_res["session"]["resolvedModel"].as_str(),
        Some("omp-fast")
    );
    let child = service::get_session(&db, child_sid.clone()).await.unwrap();
    assert_eq!(
        child.agent_connection_id.as_deref(),
        Some(captain_agent.id.as_str())
    );
    assert_eq!(child.resolved_model.as_deref(), Some("omp-fast"));
    let overrides = service::get_session_config_overrides(&db, &acp_manager, &child_sid).await;
    assert_eq!(
        overrides.get("model").map(String::as_str),
        Some("omp-fast")
    );

    // 2. app_start_teamwork (new session) inherits Captain's agent, not project default.
    let teamwork_res = call_workspace_tool(
        &ctx,
        "app_start_teamwork",
        json!({
            "goal": "Investigate inheritance",
            "autoTeam": true,
            "model": "omp-model"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("start teamwork");
    assert_eq!(teamwork_res["queued"].as_bool(), Some(false));
    let teamwork_sid = teamwork_res["sessionId"].as_str().unwrap().to_string();
    let run_id = teamwork_res["runId"].as_str().unwrap().to_string();
    let teamwork_session = service::get_session(&db, teamwork_sid).await.unwrap();
    assert_eq!(
        teamwork_session.agent_connection_id.as_deref(),
        Some(captain_agent.id.as_str())
    );
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    let planner = cfg
        .roles
        .iter()
        .find(|r| r.role == "planner")
        .expect("planner role");
    assert_eq!(
        planner.agent_connection_id.as_deref(),
        Some(captain_agent.id.as_str())
    );
    assert_eq!(
        planner.config_options.get("model").map(String::as_str),
        Some("omp-model")
    );
}

#[tokio::test]
async fn captain_child_agent_precedence_settings_explicit_noncaptain_and_missing_fallback() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let captain_agent = seed_agent(
        &db,
        &acp_manager,
        "Captain Agent X",
        make_catalog(&["x-model"], "x-model", &["low"]),
    )
    .await;
    let project_agent = seed_agent(
        &db,
        &acp_manager,
        "Project Agent Y",
        make_catalog(&["y-model"], "y-model", &["low"]),
    )
    .await;
    let saved_agent = seed_agent(
        &db,
        &acp_manager,
        "Saved Child Agent Z",
        make_catalog(&["z-model"], "z-model", &["low"]),
    )
    .await;
    let explicit_agent = seed_agent(
        &db,
        &acp_manager,
        "Explicit Agent W",
        make_catalog(&["w-model"], "w-model", &["low"]),
    )
    .await;
    let missing_agent = seed_agent(
        &db,
        &acp_manager,
        "Deleted Agent M",
        make_catalog(&["m-model"], "m-model", &["low"]),
    )
    .await;

    let project = service::create_project(
        &db,
        "Precedence Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/precedence-project".to_string(),
        Some(project_agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = seed_captain(&db, Some(project.id.clone()), Some(captain_agent.id.clone())).await;
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // Saved captainDefaultChildAgentId Z wins over Captain X (and project default Y).
    let mut saved_opts = HashMap::new();
    saved_opts.insert("model".to_string(), "z-model".to_string());
    save_captain_child_defaults(&db, Some(saved_agent.id.clone()), saved_opts).await;

    let saved_res = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({ "title": "Saved Child" }).as_object().unwrap(),
    )
    .await
    .expect("create saved-default child");
    let saved_sid = saved_res["session"]["id"].as_str().unwrap().to_string();
    let saved_child = service::get_session(&db, saved_sid.clone()).await.unwrap();
    assert_eq!(
        saved_child.agent_connection_id.as_deref(),
        Some(saved_agent.id.as_str())
    );
    assert_eq!(saved_child.resolved_model.as_deref(), Some("z-model"));

    let teamwork_res = call_workspace_tool(
        &ctx,
        "app_start_teamwork",
        json!({
            "goal": "Run saved-default teamwork",
            "autoTeam": true
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("start teamwork with saved default");
    let teamwork_run_id = teamwork_res["runId"].as_str().unwrap().to_string();
    let teamwork_run = get_teamwork_run(&db, &teamwork_run_id).await.unwrap();
    let teamwork_cfg: TeamworkRunConfig =
        serde_json::from_str(&teamwork_run.config_json).unwrap();
    let planner = teamwork_cfg
        .roles
        .iter()
        .find(|r| r.role == "planner")
        .expect("planner role");
    assert_eq!(
        planner.agent_connection_id.as_deref(),
        Some(saved_agent.id.as_str())
    );
    assert_eq!(
        planner.config_options.get("model").map(String::as_str),
        Some("z-model")
    );

    // Explicit agentId W wins over saved setting and Captain X; saved Z config options must not leak.
    let explicit_res = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({
            "title": "Explicit Child",
            "agentId": explicit_agent.id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("create explicit-agent child");
    let explicit_sid = explicit_res["session"]["id"].as_str().unwrap().to_string();
    let explicit_child = service::get_session(&db, explicit_sid.clone()).await.unwrap();
    assert_eq!(
        explicit_child.agent_connection_id.as_deref(),
        Some(explicit_agent.id.as_str())
    );
    assert!(
        service::get_session_config_overrides(&db, &acp_manager, &explicit_sid)
            .await
            .is_empty(),
        "saved agent Z config options must not leak onto explicitly selected agent W"
    );

    // Non-Captain caller with project default Y gets Y (no settings/inherit).
    let non_captain = service::create_session_with_worker(
        &db,
        Some(project.id.clone()),
        "Non-Captain".to_string(),
        Some(captain_agent.id.clone()),
        None,
    )
    .await
    .expect("create non-captain session");
    let non_captain_ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(non_captain.id.as_str()),
    };
    let non_captain_res = call_workspace_tool(
        &non_captain_ctx,
        "app_create_session",
        json!({
            "title": "Non-Captain Child",
            "projectId": project.id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("create non-captain child");
    let non_captain_sid = non_captain_res["session"]["id"].as_str().unwrap().to_string();
    let non_captain_child = service::get_session(&db, non_captain_sid).await.unwrap();
    assert_eq!(
        non_captain_child.agent_connection_id.as_deref(),
        Some(project_agent.id.as_str())
    );

    // Captain whose agent connection was deleted falls back to project default Y without error.
    save_captain_child_defaults(&db, None, HashMap::new()).await;
    let deleted_captain =
        seed_captain(&db, Some(project.id.clone()), Some(missing_agent.id.clone())).await;
    service::delete_agent_connection(&db, &acp_manager, missing_agent.id.clone())
        .await
        .expect("delete captain agent connection");
    let deleted_ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(deleted_captain.id.as_str()),
    };
    let fallback_res = call_workspace_tool(
        &deleted_ctx,
        "app_create_session",
        json!({ "title": "Fallback Child" }).as_object().unwrap(),
    )
    .await
    .expect("missing Captain agent must fall back cleanly");
    let fallback_sid = fallback_res["session"]["id"].as_str().unwrap().to_string();
    let fallback_child = service::get_session(&db, fallback_sid).await.unwrap();
    assert_eq!(
        fallback_child.agent_connection_id.as_deref(),
        Some(project_agent.id.as_str())
    );
}

#[tokio::test]
async fn captain_with_dangling_agent_id_falls_back_to_project_default() {
    let db = init_no_fk_memory_db().await;
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());

    let project_agent = seed_agent(
        &db,
        &acp_manager,
        "Project Agent Y",
        make_catalog(&["y-model"], "y-model", &["low"]),
    )
    .await;
    let ghost_agent = seed_agent(
        &db,
        &acp_manager,
        "Deleted Captain Agent",
        make_catalog(&["ghost-model"], "ghost-model", &["low"]),
    )
    .await;
    let project = service::create_project(
        &db,
        "Dangling Agent Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/dangling-agent-project".to_string(),
        Some(project_agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    save_captain_child_defaults(&db, None, HashMap::new()).await;
    let captain = seed_captain(&db, Some(project.id.clone()), Some(ghost_agent.id.clone())).await;
    service::delete_agent_connection(&db, &acp_manager, ghost_agent.id.clone())
        .await
        .expect("delete captain agent connection");
    let reloaded_captain = service::get_session(&db, captain.id.clone()).await.unwrap();
    assert_eq!(
        reloaded_captain.agent_connection_id.as_deref(),
        Some(ghost_agent.id.as_str()),
        "fixture must leave a dangling agent id on the Captain session"
    );

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };
    let res = call_workspace_tool(
        &ctx,
        "app_create_session",
        json!({ "title": "Dangling Fallback Child" }).as_object().unwrap(),
    )
    .await
    .expect("dangling Captain agent must fall back cleanly");
    let child_sid = res["session"]["id"].as_str().unwrap().to_string();
    let child = service::get_session(&db, child_sid).await.unwrap();
    assert_eq!(
        child.agent_connection_id.as_deref(),
        Some(project_agent.id.as_str())
    );
}

#[tokio::test]
async fn planner_no_tasks_failure_surfaces_error_excerpt_and_planner_identity() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let planner_agent = seed_agent(
        &db,
        &acp_manager,
        "Antigravity",
        make_catalog(&["gemini-4-neon"], "gemini-4-neon", &["low"]),
    )
    .await;
    let planner_session = service::create_session_with_worker(
        &db,
        None,
        "Teamwork: Credits Test".to_string(),
        Some(planner_agent.id.clone()),
        None,
    )
    .await
    .expect("create planner session");
    sqlx::query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind("gemini-4-neon")
        .bind(&planner_session.id)
        .execute(&db)
        .await
        .expect("set resolved model");
    let run_id = insert_planner_run(&db, &planner_session.id, &planner_agent.id).await;

    service::create_message(
        &db,
        planner_session.id.clone(),
        "assistant".to_string(),
        "⚠ Your AI credits balance is too low to continue.\nPlease top up credits.".to_string(),
        None,
    )
    .await
    .expect("insert planner assistant message");

    let generic = "Planner did not produce any tasks on the teamwork board.";
    let msg = build_planner_failure_message(
        &db,
        &acp_manager,
        &run_id,
        &planner_session.id,
        generic,
        None,
    )
    .await;
    assert!(msg.starts_with(generic), "unexpected message: {msg}");
    assert!(msg.contains("Antigravity"), "missing planner agent name: {msg}");
    assert!(msg.contains("gemini-4-neon"), "missing planner model: {msg}");
    assert!(
        msg.contains("⚠ Your AI credits balance is too low to continue."),
        "missing planner error excerpt: {msg}"
    );
    assert!(!msg.contains('\n'), "failure message must be single-line: {msg}");

    record_teamwork_planning_failure(
        &db,
        None,
        &acp_manager,
        &run_id,
        &planner_session.id,
        &msg,
    )
    .await;
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run.status, "failed");
    assert_eq!(run.error.as_deref(), Some(msg.as_str()));
    let notes = list_teamwork_notes(&db, &run_id).await.unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].kind, "status");
    assert_eq!(notes[0].content, msg);
}

#[tokio::test]
async fn planner_no_tasks_failure_falls_back_generic_and_uses_bounded_sanitized_completion_error() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let planner_agent = seed_agent(
        &db,
        &acp_manager,
        "Planner Agent",
        make_catalog(&["gemini-4-neon"], "gemini-4-neon", &["low"]),
    )
    .await;
    let planner_session = service::create_session_with_worker(
        &db,
        None,
        "Teamwork: No Message".to_string(),
        Some(planner_agent.id.clone()),
        None,
    )
    .await
    .expect("create planner session");
    let run_id = insert_planner_run(&db, &planner_session.id, &planner_agent.id).await;

    // No assistant message and no completion error -> exact generic fallback.
    let generic = "Planner did not produce any tasks on the teamwork board.";
    let msg = build_planner_failure_message(
        &db,
        &acp_manager,
        &run_id,
        &planner_session.id,
        generic,
        None,
    )
    .await;
    assert_eq!(msg, generic);
    record_teamwork_planning_failure(
        &db,
        None,
        &acp_manager,
        &run_id,
        &planner_session.id,
        &msg,
    )
    .await;
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run.status, "failed");
    assert_eq!(run.error.as_deref(), Some(generic));
    let notes = list_teamwork_notes(&db, &run_id).await.unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].content, generic);

    // Completion error is used when no assistant message exists; bounded, single-line, secret-scrubbed.
    let long_error = format!("planner failed\nwith token sk-supersecret-123 {} trailing", "x".repeat(400));
    sqlx::query("UPDATE sessions SET completion_error = ? WHERE id = ?")
        .bind(&long_error)
        .bind(&planner_session.id)
        .execute(&db)
        .await
        .expect("set completion error");
    let msg = build_planner_failure_message(
        &db,
        &acp_manager,
        &run_id,
        &planner_session.id,
        generic,
        None,
    )
    .await;
    assert!(msg.starts_with(generic), "unexpected message: {msg}");
    assert!(msg.contains("planner failed with token"), "missing completion error excerpt: {msg}");
    assert!(msg.contains("[REDACTED]"), "secret-shaped token must be scrubbed: {msg}");
    assert!(!msg.contains("sk-supersecret-123"), "secret leaked: {msg}");
    assert!(!msg.contains('\n'), "failure message must be single-line: {msg}");
    let excerpt_start = msg.find("reported: \"").expect("reported suffix") + "reported: \"".len();
    let excerpt = &msg[excerpt_start..msg.len() - 1];
    assert!(
        excerpt.chars().count() <= 301,
        "excerpt should be bounded to ~300 chars, got {} chars",
        excerpt.chars().count()
    );
}

#[tokio::test]
async fn planner_role_agent_application_preserves_config_when_agent_unchanged() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let planner_agent = seed_agent(
        &db,
        &acp_manager,
        "Planner Agent",
        make_catalog(&["child-model"], "child-model", &["low", "high"]),
    )
    .await;
    let alternate_agent = seed_agent(
        &db,
        &acp_manager,
        "Alternate Planner Agent",
        make_catalog(&["alternate-model"], "alternate-model", &["low"]),
    )
    .await;

    let session = service::create_session_with_worker(
        &db,
        None,
        "Teamwork: Planner Config Guard".to_string(),
        Some(planner_agent.id.clone()),
        None,
    )
    .await
    .expect("create planner session");

    service::persist_session_resolved_config(
        &db,
        &session.id,
        &service::ResolvedSessionConfig {
            model: Some("child-model".to_string()),
            mode: Some("auto_edit".to_string()),
            thought_level: Some("high".to_string()),
            effort_level: None,
            context_mode: None,
        },
    )
    .await;
    let overrides = HashMap::from([
        ("model".to_string(), "child-model".to_string()),
        ("thought_level".to_string(), "high".to_string()),
    ]);
    service::persist_session_config_overrides(&db, &session.id, &overrides)
        .await
        .expect("persist config overrides");

    // Same planner agent id (with surrounding whitespace): agent application must
    // not call update_session_agent, so resolved config and overrides survive.
    let same_agent_role = TeamRoleConfig {
        role: "planner".to_string(),
        label: "Planner".to_string(),
        agent_connection_id: Some(format!("  {}  ", planner_agent.id)),
        agent_kind: None,
        agent_name: None,
        config_options: HashMap::new(),
        instructions: "Plan".to_string(),
        enabled: true,
        target_node_id: None,
    };
    apply_role_agent_and_config(
        None,
        &db,
        &acp_manager,
        &session.id,
        Some(&same_agent_role),
    )
    .await;

    let unchanged = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        unchanged.agent_connection_id.as_deref(),
        Some(planner_agent.id.as_str())
    );
    assert_eq!(unchanged.resolved_model.as_deref(), Some("child-model"));
    assert_eq!(unchanged.resolved_mode.as_deref(), Some("auto_edit"));
    assert_eq!(unchanged.resolved_thought_level.as_deref(), Some("high"));
    let unchanged_overrides =
        service::get_session_config_overrides(&db, &acp_manager, &session.id).await;
    assert_eq!(
        unchanged_overrides.get("model").map(String::as_str),
        Some("child-model")
    );
    assert_eq!(
        unchanged_overrides
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );

    // Different planner agent id: switch still happens and resets config as before.
    let different_agent_role = TeamRoleConfig {
        role: "planner".to_string(),
        label: "Planner".to_string(),
        agent_connection_id: Some(alternate_agent.id.clone()),
        ..same_agent_role
    };
    apply_role_agent_and_config(
        None,
        &db,
        &acp_manager,
        &session.id,
        Some(&different_agent_role),
    )
    .await;

    let switched = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        switched.agent_connection_id.as_deref(),
        Some(alternate_agent.id.as_str())
    );
    assert_eq!(switched.resolved_model, None);
    assert_eq!(switched.resolved_mode, None);
    assert_eq!(switched.resolved_thought_level, None);
    let switched_overrides =
        service::get_session_config_overrides(&db, &acp_manager, &session.id).await;
    assert!(switched_overrides.is_empty());
}
