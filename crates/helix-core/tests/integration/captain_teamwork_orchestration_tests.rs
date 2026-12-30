use std::sync::Arc;

use chrono::Utc;
use serde_json::json;

use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{build_captain_live_workspace_state, build_captain_system_prompt};
use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::build_planner_prompt_with_nodes;
use helix_core::teamwork::executor::resolve_effective_target_node_id;
use helix_core::teamwork::{
    add_teamwork_note, apply_auto_generated_roles, apply_task_target_nodes_from_json,
    get_teamwork_run, list_teamwork_tasks, upsert_teamwork_tasks, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
};
use helix_core::worker_nodes::{create_worker_node, UpsertWorkerNodeInput};

async fn create_linux_worker(db: &helix_core::db::Db) -> helix_core::worker_nodes::WorkerNode {
    let secret_store = SecretStore::ephemeral();
    let mut node = create_worker_node(
        db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Remote Worker".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://10.0.0.42:4177".to_string(),
            auth_token: Some("tok-linux".to_string()),
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string(), "ci".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create linux worker node");
    sqlx::query("UPDATE worker_nodes SET os = 'linux' WHERE id = ?")
        .bind(&node.id)
        .execute(db)
        .await
        .expect("set linux os");
    node.os = Some("linux".to_string());
    node
}

async fn insert_teamwork_run(
    db: &helix_core::db::Db,
    session_id: &str,
    goal: &str,
    status: &str,
    cfg: &TeamworkRunConfig,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(cfg).expect("serialize cfg");
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(goal)
    .bind(status)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .expect("insert teamwork run");
    run_id
}

#[tokio::test]
async fn auto_team_planner_prompt_includes_remote_worker_nodes_and_target_node_instructions() {
    let db = init_memory_db().await.expect("init db");
    let linux = create_linux_worker(&db).await;

    let mut cfg = TeamworkRunConfig::default();
    cfg.auto_roles = true;

    let prompt = build_planner_prompt_with_nodes(
        "Fix PR #88 and test on the Linux remote worker",
        &cfg,
        &[linux.clone()],
    );

    assert!(
        prompt.contains("Available remote worker nodes"),
        "planner prompt should list available remote worker nodes:\n{}",
        prompt
    );
    assert!(prompt.contains("Linux Remote Worker"));
    assert!(prompt.contains(&linux.id));
    assert!(prompt.contains("os: `linux`"));
    assert!(prompt.contains("targetNodeId"));
    assert!(
        prompt.contains("For file-editing implementation tasks, default to isolated worktrees (`useWorktree: true`)")
            && prompt.contains("Leave `useWorktree: false` for read-only, QA/testing, or review tasks"),
        "auto-team planner prompt should default file-editing tasks to isolated worktrees:\n{}",
        prompt
    );

    // Preset-mode planner prompt shares the same worktree guidance.
    let mut preset_cfg = TeamworkRunConfig::default();
    preset_cfg.auto_roles = false;
    preset_cfg.roles = vec![
        helix_core::teamwork::TeamRoleConfig {
            role: "planner".to_string(),
            label: "Planner".to_string(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: "Plan".to_string(),
            enabled: true,
            target_node_id: None,
        },
        helix_core::teamwork::TeamRoleConfig {
            role: "implementer".to_string(),
            label: "Implementer".to_string(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: "Implement".to_string(),
            enabled: true,
            target_node_id: None,
        },
    ];
    let preset_prompt = build_planner_prompt_with_nodes("Build a feature", &preset_cfg, &[]);
    assert!(
        preset_prompt.contains("For file-editing implementation tasks, default to isolated worktrees (`useWorktree: true`)")
            && preset_prompt.contains("Leave `useWorktree: false` for read-only, QA/testing, or review tasks"),
        "preset-mode planner prompt should default file-editing tasks to isolated worktrees:\n{}",
        preset_prompt
    );
}

#[tokio::test]
async fn auto_roles_and_tasks_resolve_remote_worker_node_by_id_name_and_os() {
    let db = init_memory_db().await.expect("init db");
    let linux = create_linux_worker(&db).await;

    let sess = service::create_session(&db, None, "Teamwork PR #88".to_string(), None)
        .await
        .expect("create session");
    let mut cfg = TeamworkRunConfig::default();
    cfg.auto_roles = true;
    let run_id = insert_teamwork_run(
        &db,
        &sess.id,
        "Fix PR #88 and test on Linux",
        "planning",
        &cfg,
    )
    .await;

    let incoming_roles = vec![
        json!({
            "role": "implementer",
            "label": "Implementer",
            "instructions": "Fix the PR locally."
        }),
        json!({
            "role": "linux_tester",
            "label": "Linux Tester",
            "instructions": "Run the full test suite on the Linux remote worker.",
            "targetNodeId": "Linux Remote Worker"
        }),
    ];

    let updated_run = apply_auto_generated_roles(
        &db,
        None,
        &run_id,
        &incoming_roles,
        &["implementer".to_string(), "linux_tester".to_string()],
    )
    .await
    .expect("apply auto roles");

    let updated_cfg: TeamworkRunConfig =
        serde_json::from_str(&updated_run.config_json).expect("parse cfg");
    let tester_role = updated_cfg
        .roles
        .iter()
        .find(|r| r.role == "linux_tester")
        .expect("linux_tester role");
    assert_eq!(
        tester_role.target_node_id.as_deref(),
        Some(linux.id.as_str()),
        "role targetNodeId should resolve node name to canonical ID"
    );

    let tasks_input = vec![
        UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Fix PR #88".to_string(),
            description: "Apply fix".to_string(),
            acceptance_criteria: "Builds cleanly".to_string(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        },
        UpsertTeamworkTaskInput {
            task_key: "T2".to_string(),
            title: "Run Linux test suite".to_string(),
            description: "Verify on Linux".to_string(),
            acceptance_criteria: "All tests green".to_string(),
            assigned_role: "linux_tester".to_string(),
            agent_connection_id: None,
            depends_on: vec!["T1".to_string()],
            use_worktree: false,
        },
    ];
    upsert_teamwork_tasks(&db, None, run_id.clone(), tasks_input)
        .await
        .expect("upsert tasks");

    // Also test per-task targetNodeId override by OS ("linux")
    let raw_tasks_json = json!([
        { "taskKey": "T1", "targetNodeId": "local" },
        { "taskKey": "T2", "targetNodeId": "linux" }
    ]);
    apply_task_target_nodes_from_json(&db, None, &run_id, &raw_tasks_json)
        .await
        .expect("apply task target nodes");

    let saved_tasks = list_teamwork_tasks(&db, &run_id).await.expect("list tasks");
    let t1 = saved_tasks.iter().find(|t| t.task_key == "T1").unwrap();
    let t2 = saved_tasks.iter().find(|t| t.task_key == "T2").unwrap();
    assert_eq!(resolve_effective_target_node_id(t1, &updated_cfg), None);
    assert_eq!(
        resolve_effective_target_node_id(t2, &updated_cfg).as_deref(),
        Some(linux.id.as_str())
    );
}

#[tokio::test]
async fn captain_can_query_and_manage_teamwork_stages_roles_and_workers_via_app_control() {
    let db = init_memory_db().await.expect("init db");
    let linux = create_linux_worker(&db).await;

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

    let child = service::create_session(&db, None, "Teamwork: Fix PR #88".to_string(), None)
        .await
        .expect("create child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("link child to captain");

    let mut cfg = TeamworkRunConfig::default();
    cfg.auto_roles = true;
    let run_id = insert_teamwork_run(
        &db,
        &child.id,
        "Fix PR #88 and test on Linux",
        "running",
        &cfg,
    )
    .await;

    apply_auto_generated_roles(
        &db,
        None,
        &run_id,
        &[
            json!({ "role": "implementer", "label": "Implementer" }),
            json!({
                "role": "linux_tester",
                "label": "Linux Tester",
                "targetNodeId": linux.id
            }),
        ],
        &["implementer".to_string(), "linux_tester".to_string()],
    )
    .await
    .expect("apply roles");

    let saved = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".to_string(),
                title: "Implement fix".to_string(),
                description: "Fix bug".to_string(),
                acceptance_criteria: "Compiles".to_string(),
                assigned_role: "implementer".to_string(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".to_string(),
                title: "Test on Linux".to_string(),
                description: "Run tests".to_string(),
                acceptance_criteria: "Tests pass".to_string(),
                assigned_role: "linux_tester".to_string(),
                agent_connection_id: None,
                depends_on: vec!["T1".to_string()],
                use_worktree: false,
            },
        ],
    )
    .await
    .expect("upsert tasks");

    // Mark T1 completed and attach a worker session message to T2
    let t1 = saved.iter().find(|t| t.task_key == "T1").unwrap();
    let t2 = saved.iter().find(|t| t.task_key == "T2").unwrap();
    let t2_worker = service::create_session(&db, None, "Worker T2".to_string(), None)
        .await
        .expect("worker session");
    service::create_message(
        &db,
        t2_worker.id.clone(),
        "assistant".to_string(),
        "Running cargo test on Linux Remote Worker...".to_string(),
        None,
    )
    .await
    .expect("worker msg");
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', result_summary = 'Fixed PR #88' WHERE id = ?")
        .bind(&t1.id)
        .execute(&db)
        .await
        .expect("mark t1 completed");
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', worker_session_id = ? WHERE id = ?")
        .bind(&t2_worker.id)
        .bind(&t2.id)
        .execute(&db)
        .await
        .expect("mark t2 in_progress");

    add_teamwork_note(
        &db,
        None,
        run_id.clone(),
        None,
        "planner".to_string(),
        "Planner".to_string(),
        "note".to_string(),
        "Stage 1 finished; Linux verification running.".to_string(),
    )
    .await
    .expect("add note");

    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    // 1. Query Teamwork status (stages, roles, worker node names, notes, worker messages)
    let status_args = json!({
        "sessionId": child.id,
        "includeWorkerMessages": "T2"
    });
    let status_res = call_workspace_tool(
        &ctx,
        "app_get_teamwork_status",
        status_args.as_object().unwrap(),
    )
    .await
    .expect("app_get_teamwork_status");

    assert_eq!(status_res["run"]["id"], run_id);
    assert_eq!(status_res["summary"]["totalTasks"], 2);
    assert_eq!(status_res["summary"]["completed"], 1);
    assert_eq!(status_res["summary"]["inProgress"], 1);
    assert_eq!(status_res["summary"]["activeStage"], 2);

    let stages = status_res["stages"].as_array().expect("stages array");
    assert_eq!(stages.len(), 2);
    assert_eq!(stages[0]["stage"], 1);
    assert_eq!(stages[0]["tasks"][0]["taskKey"], "T1");
    assert_eq!(stages[1]["stage"], 2);
    assert_eq!(stages[1]["tasks"][0]["taskKey"], "T2");
    assert_eq!(stages[1]["tasks"][0]["targetNodeId"], linux.id);
    assert_eq!(
        stages[1]["tasks"][0]["targetNodeName"],
        "Linux Remote Worker"
    );
    assert!(status_res["workerMessages"]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .contains("Linux Remote Worker"));

    // 2. app_get_session_status also includes compact teamwork summary
    let sess_args = json!({ "sessionId": child.id });
    let sess_res = call_workspace_tool(
        &ctx,
        "app_get_session_status",
        sess_args.as_object().unwrap(),
    )
    .await
    .expect("app_get_session_status");
    assert_eq!(sess_res["teamwork"]["runId"], run_id);
    assert_eq!(sess_res["teamwork"]["completedTasks"], 1);
    assert_eq!(sess_res["teamwork"]["totalTasks"], 2);

    // 3. app_manage_teamwork: post_note, update_config, cancel
    let note_args = json!({
        "runId": run_id,
        "action": "post_note",
        "content": "Focus on integration tests too."
    });
    let note_res = call_workspace_tool(&ctx, "app_manage_teamwork", note_args.as_object().unwrap())
        .await
        .expect("post_note");
    assert_eq!(note_res["ok"], true);

    let cfg_args = json!({
        "runId": run_id,
        "action": "update_config",
        "maxParallelWorkers": 3
    });
    let cfg_res = call_workspace_tool(&ctx, "app_manage_teamwork", cfg_args.as_object().unwrap())
        .await
        .expect("update_config");
    assert_eq!(cfg_res["ok"], true);

    let cancel_args = json!({
        "runId": run_id,
        "action": "cancel",
        "reason": "User cancelled"
    });
    let cancel_res =
        call_workspace_tool(&ctx, "app_manage_teamwork", cancel_args.as_object().unwrap())
            .await
            .expect("cancel");
    assert_eq!(cancel_res["status"], "cancelled");

    let run_after = get_teamwork_run(&db, &run_id).await.expect("get run");
    assert_eq!(run_after.status, "cancelled");

    // 4. Captain live workspace state & system prompt include Teamwork + Remote workers
    let ws_state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;
    assert!(
        ws_state.contains("teamwork=cancelled (1/2 done"),
        "expected teamwork progress in workspace_state:\n{}",
        ws_state
    );
    assert!(
        ws_state.contains("Remote workers: Linux Remote Worker")
            && ws_state.contains(&linux.id)
            && ws_state.contains("os=linux"),
        "expected remote workers in workspace_state:\n{}",
        ws_state
    );

    let prompt = build_captain_system_prompt(&captain, None);
    assert!(prompt.contains("app_start_teamwork"));
    assert!(prompt.contains("app_get_teamwork_status"));
    assert!(prompt.contains("app_manage_teamwork"));
}

#[tokio::test]
async fn captain_can_create_normal_child_session_on_remote_worker() {
    let db = init_memory_db().await.expect("init db");
    let linux = create_linux_worker(&db).await;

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

    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = Arc::new(AppControlManager::default());
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(captain.id.as_str()),
    };

    let create_args = json!({
        "title": "Run tests on Linux",
        "workerNodeId": "Linux Remote Worker",
        "useWorktree": true
    });
    let res = call_workspace_tool(
        &ctx,
        "app_create_session",
        create_args.as_object().unwrap(),
    )
    .await
    .expect("app_create_session with remote worker");

    let created_id = res["session"]["id"].as_str().expect("session id");
    let fetched = service::get_session(&db, created_id.to_string())
        .await
        .expect("get created session");

    assert_eq!(fetched.parent_session_id.as_deref(), Some(captain.id.as_str()));
    assert_eq!(fetched.worker_node_id.as_deref(), Some(linux.id.as_str()));
    assert!(
        fetched.worktree_path.is_none(),
        "remote worker sessions should skip local git worktree creation"
    );
}

#[tokio::test]
async fn captain_execution_preference_block_formats_auto_and_preset_modes() {
    use helix_core::captain::{
        build_captain_execution_preference_block, build_captain_system_prompt,
        PromptExecutionPreference,
    };

    // Disabled preference produces empty block
    let disabled = PromptExecutionPreference::default();
    assert!(build_captain_execution_preference_block(&disabled).is_empty());

    // Enabled without preset -> Auto Team mode
    let auto_pref: PromptExecutionPreference =
        serde_json::from_value(json!({ "requestTeamwork": true })).expect("deserialize auto pref");
    let auto_block = build_captain_execution_preference_block(&auto_pref);
    assert!(auto_block.contains("<execution_preference>"));
    assert!(auto_block.contains("app_start_teamwork"));
    assert!(auto_block.contains("autoTeam: true"));
    assert!(auto_block.contains("</execution_preference>"));

    // Enabled with specific Team Preset -> exact presetId + autoTeam: false
    let preset_pref: PromptExecutionPreference = serde_json::from_value(json!({
        "requestTeamwork": true,
        "teamPresetId": "preset-fullstack-1",
        "teamPresetName": "Full-Stack Squad"
    }))
    .expect("deserialize preset pref");
    let preset_block = build_captain_execution_preference_block(&preset_pref);
    assert!(preset_block.contains("<execution_preference>"));
    assert!(preset_block.contains("Full-Stack Squad"));
    assert!(preset_block.contains("preset-fullstack-1"));
    assert!(preset_block.contains("autoTeam: false"));
    assert!(preset_block.contains("app_start_teamwork"));

    // Captain system prompt teaches Captain to honor <execution_preference>
    let db = init_memory_db().await.expect("init db");
    let dummy_session = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let sys_prompt = build_captain_system_prompt(&dummy_session, None);
    assert!(sys_prompt.contains("<execution_preference>"));
    assert!(sys_prompt.contains("presetId"));
    assert!(sys_prompt.contains("global delegation preference"));
}

#[tokio::test]
async fn captain_execution_preference_block_formats_global_delegation_preference() {
    use helix_core::captain::{
        build_captain_execution_preference_block, PromptExecutionPreference,
    };

    // Missing / auto / empty / unknown delegation preference produces no block.
    let auto_pref: PromptExecutionPreference =
        serde_json::from_value(json!({ "delegationPreference": "auto" })).expect("auto pref");
    assert!(build_captain_execution_preference_block(&auto_pref).is_empty());

    let invalid_pref: PromptExecutionPreference =
        serde_json::from_value(json!({ "delegationPreference": "bogus" })).expect("invalid pref");
    assert!(build_captain_execution_preference_block(&invalid_pref).is_empty());

    let empty_pref: PromptExecutionPreference =
        serde_json::from_value(json!({ "delegationPreference": "  " })).expect("empty pref");
    assert!(build_captain_execution_preference_block(&empty_pref).is_empty());

    // camelCase deserialization of standard mode produces a concise advisory block.
    let standard_pref: PromptExecutionPreference = serde_json::from_value(json!({
        "requestTeamwork": false,
        "delegationPreference": "standard"
    }))
    .expect("deserialize standard pref");
    let standard_block = build_captain_execution_preference_block(&standard_pref);
    assert!(standard_block.contains("<execution_preference>"));
    assert!(standard_block.contains("global Captain delegation preference is **standard child sessions**"));
    assert!(standard_block.contains("app_create_session"));
    assert!(standard_block.contains("captain_ask_user"));
    assert!(standard_block.contains("Quick standard session"));
    assert!(standard_block.contains("</execution_preference>"));
    assert!(!standard_block.contains("app_start_teamwork"));

    // camelCase deserialization of teamwork mode prefers Agent Teamwork for implementation work.
    let teamwork_pref: PromptExecutionPreference = serde_json::from_value(json!({
        "requestTeamwork": false,
        "delegationPreference": "teamwork"
    }))
    .expect("deserialize teamwork pref");
    let teamwork_block = build_captain_execution_preference_block(&teamwork_pref);
    assert!(teamwork_block.contains("<execution_preference>"));
    assert!(teamwork_block.contains("global Captain delegation preference is **Agent Teamwork**"));
    assert!(teamwork_block.contains("app_start_teamwork"));
    assert!(teamwork_block.contains("autoTeam: true"));
    assert!(teamwork_block.contains("autoTeam: false"));
    assert!(teamwork_block.contains("Simple Q&A or read-only investigations may still use a standard `app_create_session`"));
    assert!(teamwork_block.contains("captain_ask_user"));
    assert!(teamwork_block.contains("</execution_preference>"));

    // Composer Teamwork toggle / preset wins when both are present.
    let both_pref: PromptExecutionPreference = serde_json::from_value(json!({
        "requestTeamwork": true,
        "delegationPreference": "standard",
        "teamPresetId": "preset-fullstack-1",
        "teamPresetName": "Full-Stack Squad"
    }))
    .expect("deserialize combined pref");
    let both_block = build_captain_execution_preference_block(&both_pref);
    assert!(both_block.contains("explicitly enabled **Agent Teamwork**"));
    assert!(both_block.contains("Full-Stack Squad"));
    assert!(!both_block.contains("standard child sessions"));
}
