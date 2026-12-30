use std::collections::HashMap;
use std::sync::Arc;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::models::{AgentConnection, SESSION_KIND_CAPTAIN};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::{
    create_team_preset, get_teamwork_run, merge_auto_generated_roles, TeamPresetInput,
    TeamRoleConfig, TeamworkRunConfig,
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
