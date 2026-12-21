use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::service::{create_session, AcpSessionManager};
use helix_core::teamwork::engine::{
    build_planner_prompt, handle_worker_rework_or_failure, start_teamwork_run,
};
use helix_core::teamwork::{
    build_team_generator_prompt_with_current, create_team_preset, default_team_roles,
    get_team_preset, get_teamwork_run_snapshot, list_team_presets, parse_generated_team_preset,
    update_team_preset, upsert_teamwork_tasks, validate_workflow_definition, StartTeamworkRunInput,
    TeamPresetInput, TeamRoleConfig, TeamWorkflowDefinition, TeamWorkflowEdge, TeamWorkflowMode,
    TeamWorkflowNode, TeamWorkflowPosition, TeamworkRunConfig, UpsertTeamworkTaskInput,
};
use serde_json::json;

fn sample_node(key: &str, role: &str, title: &str) -> TeamWorkflowNode {
    TeamWorkflowNode {
        node_key: key.to_string(),
        role: role.to_string(),
        title: title.to_string(),
        instructions: String::new(),
        acceptance_criteria: String::new(),
        use_worktree: false,
        agent_connection_id: None,
        config_options: HashMap::new(),
        target_node_id: None,
        rework_target_node_key: None,
        position: Some(TeamWorkflowPosition { x: 100.0, y: 100.0 }),
    }
}

fn sample_edge(source: &str, target: &str) -> TeamWorkflowEdge {
    TeamWorkflowEdge {
        id: format!("e-{}-{}", source, target),
        source: source.to_string(),
        target: target.to_string(),
    }
}

#[test]
fn workflow_dag_validation_rejects_invalid_graphs_and_accepts_valid() {
    let roles = default_team_roles(None);

    // Valid 3-step pipeline with explicit rework edge from S3 back to S1
    let mut s3 = sample_node("S3", "reviewer", "Review");
    s3.rework_target_node_key = Some("S1".to_string());
    let valid = TeamWorkflowDefinition {
        nodes: vec![
            sample_node("S1", "implementer", "Implement"),
            sample_node("S2", "tester", "Test"),
            s3,
        ],
        edges: vec![sample_edge("S1", "S2"), sample_edge("S2", "S3")],
    };
    assert!(validate_workflow_definition(&valid, &roles).is_ok());

    // Empty workflow
    let empty = TeamWorkflowDefinition::default();
    assert!(validate_workflow_definition(&empty, &roles).is_err());

    // Empty nodeKey
    let empty_key = TeamWorkflowDefinition {
        nodes: vec![sample_node("  ", "implementer", "Bad")],
        edges: vec![],
    };
    assert!(validate_workflow_definition(&empty_key, &roles).is_err());

    // Duplicate nodeKey
    let dup = TeamWorkflowDefinition {
        nodes: vec![
            sample_node("S1", "implementer", "A"),
            sample_node("S1", "tester", "B"),
        ],
        edges: vec![],
    };
    assert!(validate_workflow_definition(&dup, &roles).is_err());

    // Unknown role
    let bad_role = TeamWorkflowDefinition {
        nodes: vec![sample_node("S1", "wizard", "Magic")],
        edges: vec![],
    };
    assert!(validate_workflow_definition(&bad_role, &roles)
        .unwrap_err()
        .contains("unknown role"));

    // Unknown edge endpoint
    let missing_node = TeamWorkflowDefinition {
        nodes: vec![sample_node("S1", "implementer", "A")],
        edges: vec![sample_edge("S1", "S99")],
    };
    assert!(validate_workflow_definition(&missing_node, &roles).is_err());

    // Self-loop edge
    let self_loop = TeamWorkflowDefinition {
        nodes: vec![sample_node("S1", "implementer", "A")],
        edges: vec![sample_edge("S1", "S1")],
    };
    assert!(validate_workflow_definition(&self_loop, &roles).is_err());

    // Cycle: S1 -> S2 -> S3 -> S1
    let cycle = TeamWorkflowDefinition {
        nodes: vec![
            sample_node("S1", "implementer", "A"),
            sample_node("S2", "tester", "B"),
            sample_node("S3", "reviewer", "C"),
        ],
        edges: vec![
            sample_edge("S1", "S2"),
            sample_edge("S2", "S3"),
            sample_edge("S3", "S1"),
        ],
    };
    assert!(validate_workflow_definition(&cycle, &roles)
        .unwrap_err()
        .contains("cycle"));

    // Invalid reworkTargetNodeKey (missing node)
    let mut bad_rw_missing = sample_node("S2", "tester", "Test");
    bad_rw_missing.rework_target_node_key = Some("S99".to_string());
    let wf_bad_rw_missing = TeamWorkflowDefinition {
        nodes: vec![sample_node("S1", "implementer", "Impl"), bad_rw_missing],
        edges: vec![sample_edge("S1", "S2")],
    };
    assert!(validate_workflow_definition(&wf_bad_rw_missing, &roles).is_err());

    // Invalid reworkTargetNodeKey (self)
    let mut bad_rw_self = sample_node("S1", "implementer", "Impl");
    bad_rw_self.rework_target_node_key = Some("S1".to_string());
    let wf_bad_rw_self = TeamWorkflowDefinition {
        nodes: vec![bad_rw_self],
        edges: vec![],
    };
    assert!(validate_workflow_definition(&wf_bad_rw_self, &roles).is_err());

    // Invalid reworkTargetNodeKey (downstream node)
    let mut bad_rw_down = sample_node("S1", "implementer", "Impl");
    bad_rw_down.rework_target_node_key = Some("S2".to_string());
    let wf_bad_rw_down = TeamWorkflowDefinition {
        nodes: vec![bad_rw_down, sample_node("S2", "tester", "Test")],
        edges: vec![sample_edge("S1", "S2")],
    };
    assert!(validate_workflow_definition(&wf_bad_rw_down, &roles).is_err());
}

#[tokio::test]
async fn team_preset_persists_workflow_mode_and_dag_json() {
    let db = init_memory_db().await.unwrap();
    let roles = default_team_roles(None);

    let mut s2 = sample_node("S2", "tester", "Run tests");
    s2.rework_target_node_key = Some("S1".to_string());
    let wf = TeamWorkflowDefinition {
        nodes: vec![sample_node("S1", "implementer", "Build feature"), s2],
        edges: vec![sample_edge("S1", "S2")],
    };

    let created = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Direct Pipeline".into(),
            description: "Two-step direct pipeline".into(),
            project_id: None,
            roles: roles.clone(),
            max_parallel_workers: 2,
            max_retries: 5,
            auto_run_plan: false,
            auto_approve_workers: true,
            is_default: false,
            workflow_mode: TeamWorkflowMode::Direct,
            workflow: Some(wf.clone()),
        },
    )
    .await
    .unwrap();

    assert_eq!(created.workflow_mode, "direct");
    let loaded_wf: TeamWorkflowDefinition =
        serde_json::from_str(created.workflow_json.as_deref().unwrap()).unwrap();
    assert_eq!(loaded_wf, wf);

    // Fetch via get and list
    let fetched = get_team_preset(&db, &created.id).await.unwrap();
    assert_eq!(fetched.workflow_mode, "direct");
    assert!(fetched.workflow_json.is_some());

    let listed = list_team_presets(&db, None).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].workflow_mode, "direct");

    // Update to planner_hydrated
    let updated = update_team_preset(
        &db,
        created.id.clone(),
        TeamPresetInput {
            name: "Hydrated Pipeline".into(),
            description: "Planner-hydrated pipeline".into(),
            project_id: None,
            roles: roles.clone(),
            max_parallel_workers: 3,
            max_retries: 5,
            auto_run_plan: false,
            auto_approve_workers: true,
            is_default: false,
            workflow_mode: TeamWorkflowMode::PlannerHydrated,
            workflow: Some(wf.clone()),
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.workflow_mode, "planner_hydrated");

    // Creating a preset with a cyclic workflow should be rejected
    let cyclic = TeamWorkflowDefinition {
        nodes: vec![
            sample_node("S1", "implementer", "A"),
            sample_node("S2", "tester", "B"),
        ],
        edges: vec![sample_edge("S1", "S2"), sample_edge("S2", "S1")],
    };
    let err = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Broken".into(),
            description: "".into(),
            project_id: None,
            roles,
            max_parallel_workers: 2,
            max_retries: 3,
            auto_run_plan: false,
            auto_approve_workers: true,
            is_default: false,
            workflow_mode: TeamWorkflowMode::Direct,
            workflow: Some(cyclic),
        },
    )
    .await
    .unwrap_err();
    assert!(err.contains("cycle"));
}

#[tokio::test]
async fn direct_mode_skips_planner_and_instantiates_tasks_with_interpolation_and_overrides() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Direct Run Session".into(), None)
        .await
        .unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let roles = vec![
        TeamRoleConfig {
            role: "implementer".into(),
            label: "Implementer".into(),
            agent_connection_id: Some("role-agent-impl".into()),
            config_options: HashMap::from([
                ("model".into(), "role-model".into()),
                ("thinking".into(), "medium".into()),
            ]),
            instructions: "Implement cleanly".into(),
            enabled: true,
            target_node_id: Some("role-node-1".into()),
        },
        TeamRoleConfig {
            role: "tester".into(),
            label: "Tester".into(),
            agent_connection_id: Some("role-agent-test".into()),
            config_options: HashMap::from([("model".into(), "fast-model".into())]),
            instructions: "Verify everything".into(),
            enabled: true,
            target_node_id: None,
        },
    ];

    let mut s1 = sample_node("S1", "implementer", "Implement {{goal}}");
    s1.instructions = "Build {{goal}} with unit tests.".into();
    s1.acceptance_criteria = "{{goal}} compiles cleanly".into();
    s1.use_worktree = true;
    s1.agent_connection_id = Some("step-agent-override".into());
    s1.config_options = HashMap::from([("model".into(), "step-model-override".into())]);
    s1.target_node_id = Some("step-node-override".into());

    let mut s2 = sample_node("S2", "tester", "Verify implementation");
    s2.instructions = "Run the full test suite and report any issues.".into();
    s2.rework_target_node_key = Some("S1".into());

    let wf = TeamWorkflowDefinition {
        nodes: vec![s1, s2],
        edges: vec![sample_edge("S1", "S2")],
    };

    let run = start_teamwork_run(
        None,
        db.clone(),
        acp_manager,
        StartTeamworkRunInput {
            session_id: sess.id.clone(),
            goal_prompt: "OAuth2 PKCE login".into(),
            preset_id: None,
            roles: Some(roles),
            max_parallel_workers: Some(2),
            max_retries: Some(4),
            auto_run_plan: Some(false),
            auto_approve_workers: Some(true),
            auto_roles: false,
            inherited_config_options: None,
            workflow_mode: Some(TeamWorkflowMode::Direct),
            workflow: Some(wf),
        },
    )
    .await
    .unwrap();

    // Skipped planner phase -> immediately awaiting_approval since auto_run_plan=false
    assert_eq!(run.status, "awaiting_approval");

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .unwrap();
    assert_eq!(snap.tasks.len(), 2);

    let t1 = &snap.tasks[0];
    assert_eq!(t1.task_key, "S1");
    assert_eq!(t1.title, "Implement OAuth2 PKCE login");
    assert_eq!(t1.description, "Build OAuth2 PKCE login with unit tests.");
    assert_eq!(t1.acceptance_criteria, "OAuth2 PKCE login compiles cleanly");
    assert_eq!(t1.assigned_role, "implementer");
    assert!(t1.use_worktree);
    assert_eq!(
        t1.agent_connection_id.as_deref(),
        Some("step-agent-override")
    );
    assert_eq!(t1.target_node_id.as_deref(), Some("step-node-override"));
    let t1_opts: HashMap<String, String> = serde_json::from_str(&t1.config_options_json).unwrap();
    assert_eq!(
        t1_opts.get("model").map(String::as_str),
        Some("step-model-override")
    );
    assert_eq!(t1_opts.get("thinking").map(String::as_str), Some("medium"));
    assert_eq!(t1.depends_on_json, "[]");
    assert_eq!(t1.rework_target_task_key, None);

    let t2 = &snap.tasks[1];
    assert_eq!(t2.task_key, "S2");
    assert_eq!(t2.title, "Verify implementation");
    // No {{goal}} placeholder in S2 instructions -> goal context auto-appended
    assert!(t2.description.contains("Run the full test suite"));
    assert!(t2.description.contains("Goal:\nOAuth2 PKCE login"));
    assert_eq!(t2.agent_connection_id.as_deref(), Some("role-agent-test"));
    assert_eq!(t2.depends_on_json, "[\"S1\"]");
    assert_eq!(t2.rework_target_task_key.as_deref(), Some("S1"));
}

#[tokio::test]
async fn planner_hydrated_mode_constrains_prompt_and_locks_topology_on_upsert() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Hydrated Session".into(), None)
        .await
        .unwrap();

    let roles = default_team_roles(Some("default-agent".into()));
    let mut s1 = sample_node("S1", "implementer", "Implement core");
    s1.use_worktree = true;
    let mut s2 = sample_node("S2", "reviewer", "Review core");
    s2.rework_target_node_key = Some("S1".into());

    let wf = TeamWorkflowDefinition {
        nodes: vec![s1, s2],
        edges: vec![sample_edge("S1", "S2")],
    };

    let cfg = TeamworkRunConfig {
        roles,
        workflow_mode: TeamWorkflowMode::PlannerHydrated,
        workflow: Some(wf),
        ..Default::default()
    };

    // Prompt must constrain planner to exact keys and topology
    let prompt = build_planner_prompt("Add dark mode", &cfg);
    assert!(prompt.contains("Workflow-Hydrated"));
    assert!(prompt.contains("S1, S2"));
    assert!(prompt.contains("reworkTargetTaskKey: \"S1\""));

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&cfg).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Add dark mode', 'planning', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Unknown key S3 must be rejected
    let err_unknown = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "S3".into(),
            title: "Rogue task".into(),
            description: "Nope".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap_err();
    assert!(err_unknown.contains("unknown task key"));

    // Missing required step S2 on initial upsert must be rejected
    let err_missing = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "S1".into(),
            title: "Only S1".into(),
            description: "Partial".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap_err();
    assert!(err_missing.contains("missing required step"));

    // Planner attempts to alter role, depends_on, use_worktree, and drops rework_target_task_key:
    // upsert must preserve hydrated title/description while enforcing locked topology!
    let saved = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "S1".into(),
                title: "Implement dark mode tokens".into(),
                description: "Update CSS variables in index.css".into(),
                acceptance_criteria: "All panels adapt".into(),
                assigned_role: "tester".into(), // drift: should be locked to implementer
                agent_connection_id: None,
                depends_on: vec!["S2".into()], // drift: should be locked to []
                use_worktree: false,           // drift: should be locked to true
                rework_target_task_key: None,
            },
            UpsertTeamworkTaskInput {
                task_key: "S2".into(),
                title: "Review dark mode contrast".into(),
                description: "Check WCAG AA contrast".into(),
                acceptance_criteria: "Zero contrast regressions".into(),
                assigned_role: "implementer".into(), // drift: should be locked to reviewer
                agent_connection_id: None,
                depends_on: vec![], // drift: should be locked to ["S1"]
                use_worktree: true, // drift: should be locked to false
                rework_target_task_key: None, // drift: should be locked to Some("S1")
            },
        ],
    )
    .await
    .unwrap();

    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].task_key, "S1");
    assert_eq!(saved[0].title, "Implement dark mode tokens");
    assert_eq!(saved[0].assigned_role, "implementer");
    assert_eq!(saved[0].depends_on_json, "[]");
    assert!(saved[0].use_worktree);
    assert_eq!(saved[0].rework_target_task_key, None);

    assert_eq!(saved[1].task_key, "S2");
    assert_eq!(saved[1].title, "Review dark mode contrast");
    assert_eq!(saved[1].assigned_role, "reviewer");
    assert_eq!(saved[1].depends_on_json, "[\"S1\"]");
    assert!(!saved[1].use_worktree);
    assert_eq!(saved[1].rework_target_task_key.as_deref(), Some("S1"));
}

#[tokio::test]
async fn explicit_rework_target_routes_needs_rework_directly_to_configured_step() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Rework Routing Session".into(), None)
        .await
        .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Build pipeline', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Pipeline: S1 (architect) -> S2 (implementer) -> S3 (reviewer, rework_target_task_key = S1)
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "S1".into(),
                title: "Design spec".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "architect".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
                rework_target_task_key: None,
            },
            UpsertTeamworkTaskInput {
                task_key: "S2".into(),
                title: "Implement spec".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["S1".into()],
                use_worktree: false,
                rework_target_task_key: None,
            },
            UpsertTeamworkTaskInput {
                task_key: "S3".into(),
                title: "Review".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["S2".into()],
                use_worktree: false,
                rework_target_task_key: Some("S1".into()),
            },
        ],
    )
    .await
    .unwrap();

    // Mark S1 and S2 completed, S3 needs_rework WITHOUT worker targetTaskKey
    // (Default heuristic would have picked S2 because S2 is direct dep + implementer;
    // explicit rework_target_task_key must route directly to S1!)
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id IN (?, ?)")
        .bind(&tasks[0].id)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?",
    )
    .bind(json!({ "feedback": "Spec is missing error codes" }).to_string())
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();

    let scheduled = handle_worker_rework_or_failure(&db, None, &tasks[2].id)
        .await
        .unwrap();
    assert!(scheduled);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].task_key, "S1");
    assert_eq!(snap.tasks[0].status, "rework");
    assert_eq!(snap.tasks[0].retry_count, 1);
    assert_eq!(
        snap.tasks[0].rework_feedback.as_deref(),
        Some("Spec is missing error codes")
    );
    // Downstream S2 and S3 reset to pending
    assert_eq!(snap.tasks[1].status, "pending");
    assert_eq!(snap.tasks[2].status, "pending");
}

#[test]
fn ai_team_builder_prompt_and_parser_support_workflow_dag() {
    let prompt = build_team_generator_prompt_with_current(
        "Build a fixed 3-stage release verification pipeline",
        None,
        None,
        None,
    );
    assert!(prompt.contains("workflowMode"));
    assert!(prompt.contains("planner_hydrated"));
    assert!(prompt.contains("reworkTargetNodeKey"));

    let valid_reply = r#"```json
{
  "name": "Release Pipeline",
  "description": "Build, test, and review releases",
  "maxParallelWorkers": 2,
  "maxRetries": 5,
  "autoRunPlan": false,
  "autoApproveWorkers": true,
  "workflowMode": "planner_hydrated",
  "roles": [
    { "role": "planner", "label": "Planner", "instructions": "Hydrate steps" },
    { "role": "implementer", "label": "Implementer", "instructions": "Build" },
    { "role": "tester", "label": "Tester", "instructions": "Test" }
  ],
  "workflow": {
    "nodes": [
      { "nodeKey": "S1", "role": "implementer", "title": "Build", "instructions": "Build {{goal}}" },
      { "nodeKey": "S2", "role": "tester", "title": "Test", "reworkTargetNodeKey": "S1" }
    ],
    "edges": [
      { "source": "S1", "target": "S2" }
    ]
  }
}
```"#;

    let parsed = parse_generated_team_preset(valid_reply, Some("agent-1".into())).unwrap();
    assert_eq!(parsed.workflow_mode, TeamWorkflowMode::PlannerHydrated);
    let wf = parsed.workflow.expect("valid starter workflow should be parsed");
    assert_eq!(wf.nodes.len(), 2);
    assert_eq!(wf.edges.len(), 1);
    assert_eq!(wf.edges[0].id, "e-S1-S2");
    assert!(wf.nodes[0].position.is_some());

    // Invalid cyclic workflow in AI response gracefully degrades to dynamic + None
    let cyclic_reply = r#"```json
{
  "name": "Broken AI Pipeline",
  "workflowMode": "direct",
  "roles": [
    { "role": "planner", "label": "Planner", "instructions": "Plan" },
    { "role": "implementer", "label": "Implementer", "instructions": "Build" }
  ],
  "workflow": {
    "nodes": [
      { "nodeKey": "S1", "role": "implementer", "title": "A" },
      { "nodeKey": "S2", "role": "implementer", "title": "B" }
    ],
    "edges": [
      { "source": "S1", "target": "S2" },
      { "source": "S2", "target": "S1" }
    ]
  }
}
```"#;

    let degraded = parse_generated_team_preset(cyclic_reply, None).unwrap();
    assert_eq!(degraded.workflow_mode, TeamWorkflowMode::Dynamic);
    assert!(degraded.workflow.is_none());
}
