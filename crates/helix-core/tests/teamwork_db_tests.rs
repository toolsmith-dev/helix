use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{create_project, create_session};
use helix_core::teamwork::{
    add_teamwork_note, create_team_preset, default_team_roles, delete_team_preset,
    delete_teamwork_task, get_teamwork_run_snapshot, list_team_presets,
    list_teamwork_runs_for_session, parse_json_plan_fallback, update_team_preset,
    update_teamwork_task, upsert_teamwork_tasks, validate_task_dag, TeamPresetInput,
    TeamworkRunConfig, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use serde_json::Value;
use std::sync::{Arc, Mutex};

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().unwrap().push((event.to_string(), payload));
    }
}

#[tokio::test]
async fn team_presets_crud_and_project_scoping() {
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Team Proj".into(),
        "".into(),
        "".into(),
        ".".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let roles = default_team_roles(None);
    let global = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Default Quartet".into(),
            description: "Planner + Impl + Tester + Reviewer".into(),
            project_id: None,
            roles: roles.clone(),
            max_parallel_workers: 3,
            max_retries: 2,
            auto_run_plan: false,
            auto_approve_workers: false,
            is_default: true,
            workflow_mode: Default::default(),
            workflow: None,
        },
    )
    .await
    .unwrap();
    assert!(global.is_default);
    assert_eq!(global.max_parallel_workers, 3);

    let scoped = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Fast Duo".into(),
            description: "".into(),
            project_id: Some(proj.id.clone()),
            roles: roles[..2].to_vec(),
            max_parallel_workers: 2,
            max_retries: 1,
            auto_run_plan: true,
            auto_approve_workers: true,
            is_default: false,
            workflow_mode: Default::default(),
            workflow: None,
        },
    )
    .await
    .unwrap();

    let all_for_proj = list_team_presets(&db, Some(proj.id.clone())).await.unwrap();
    assert_eq!(all_for_proj.len(), 2);

    let updated = update_team_preset(
        &db,
        scoped.id.clone(),
        TeamPresetInput {
            name: "Fast Duo v2".into(),
            description: "Updated".into(),
            project_id: Some(proj.id.clone()),
            roles: roles[..2].to_vec(),
            max_parallel_workers: 4,
            max_retries: 1,
            auto_run_plan: true,
            auto_approve_workers: true,
            is_default: false,
            workflow_mode: Default::default(),
            workflow: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.name, "Fast Duo v2");
    assert_eq!(updated.max_parallel_workers, 4);

    delete_team_preset(&db, global.id).await.unwrap();
    let remaining = list_team_presets(&db, None).await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, scoped.id);
}

#[tokio::test]
async fn teamwork_tasks_notes_and_dag_validation() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Orch Session".into(), None)
        .await
        .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'planning', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind("Build feature X")
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let runs = list_teamwork_runs_for_session(&db, sess.id.clone())
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();

    let tasks = upsert_teamwork_tasks(
        &db,
        Some(&sink),
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Implement API".into(),
                description: "Add endpoint".into(),
                acceptance_criteria: "Unit test passes".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
                rework_target_task_key: None,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Test API".into(),
                description: "Run suite".into(),
                acceptance_criteria: "All green".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
                rework_target_task_key: None,
            },
        ],
    )
    .await
    .unwrap();
    assert_eq!(tasks.len(), 2);
    assert!(tasks[0].use_worktree);
    assert!(!tasks[1].use_worktree);

    let patched = update_teamwork_task(
        &db,
        Some(&sink),
        tasks[0].id.clone(),
        UpdateTeamworkTaskPatch {
            use_worktree: Some(false),
            title: Some("Implement API v2".into()),
            agent_connection_id: Some(Some("agent-2".into())),
            config_options: Some(std::collections::HashMap::from([(
                "model".to_string(),
                "gemini-4-neon".to_string(),
            )])),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!patched.use_worktree);
    assert_eq!(patched.title, "Implement API v2");
    assert_eq!(patched.agent_connection_id.as_deref(), Some("agent-2"));
    assert!(patched.config_options_json.contains("gemini-4-neon"));
    assert_eq!(patched.status, "pending");

    let note = add_teamwork_note(
        &db,
        Some(&sink),
        run_id.clone(),
        Some(tasks[0].id.clone()),
        "planner".into(),
        "Planner".into(),
        "handoff".into(),
        "Ready to start T1".into(),
    )
    .await
    .unwrap();
    assert_eq!(note.kind, "handoff");

    // Deleting T1 should clean T1 out of T2's depends_on_json
    delete_teamwork_task(&db, Some(&sink), tasks[0].id.clone())
        .await
        .unwrap();
    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks.len(), 1);
    assert_eq!(snap.tasks[0].depends_on_json, "[]");
    assert_eq!(snap.notes.len(), 1);

    let emitted = rec.take();
    assert!(emitted.iter().any(|(e, _)| e == "teamwork:task_updated"));
    assert!(emitted.iter().any(|(e, _)| e == "teamwork:note_added"));
}

#[test]
fn dag_validation_rejects_cycles_and_unknown_deps() {
    let cycle = vec![
        UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "A".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec!["T2".into()],
            use_worktree: false,
            rework_target_task_key: None,
        },
        UpsertTeamworkTaskInput {
            task_key: "T2".into(),
            title: "B".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "tester".into(),
            agent_connection_id: None,
            depends_on: vec!["T1".into()],
            use_worktree: false,
            rework_target_task_key: None,
        },
    ];
    let err = validate_task_dag(&cycle).unwrap_err();
    assert!(err.contains("cycle"));

    let unknown = vec![UpsertTeamworkTaskInput {
        task_key: "T1".into(),
        title: "A".into(),
        description: "".into(),
        acceptance_criteria: "".into(),
        assigned_role: "implementer".into(),
        agent_connection_id: None,
        depends_on: vec!["T99".into()],
        use_worktree: false,
        rework_target_task_key: None,
    }];
    assert!(validate_task_dag(&unknown).unwrap_err().contains("unknown"));
}

#[test]
fn json_plan_fallback_parses_fenced_block() {
    let reply = r#"
Here is the plan:

```json teamwork-plan
[
  {
    "taskKey": "T1",
    "title": "Add model",
    "description": "Create struct",
    "acceptanceCriteria": "Compiles",
    "assignedRole": "implementer",
    "dependsOn": [],
    "useWorktree": true
  },
  {
    "taskKey": "T2",
    "title": "Test model",
    "description": "Write unit tests",
    "acceptanceCriteria": "cargo test passes",
    "assignedRole": "tester",
    "dependsOn": ["T1"],
    "useWorktree": false
  }
]
```
"#;
    let parsed = parse_json_plan_fallback(reply).unwrap();
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].task_key, "T1");
    assert!(parsed[0].use_worktree);
    assert_eq!(parsed[1].depends_on, vec!["T1"]);
}

#[tokio::test]
async fn teamwork_run_snapshot_aggregates_per_task_and_planner_metrics() {
    let db = init_memory_db().await.unwrap();
    let parent = create_session(&db, None, "Parent".into(), None)
        .await
        .unwrap();
    let w1 = create_session(&db, None, "Worker 1".into(), None)
        .await
        .unwrap();
    let w2 = create_session(&db, None, "Worker 2".into(), None)
        .await
        .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Goal', 'completed', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&parent.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Task 1".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
                rework_target_task_key: None,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Task 2".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
                rework_target_task_key: None,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&w1.id)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&w2.id)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    let insert_metric = |sid: &str, inp: i64, out: i64, tot: i64, llm: i64, tool: i64| {
        let mid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO session_turn_metrics (id, session_id, steps, input_tokens, output_tokens, cached_read_tokens, total_tokens, llm_ms, tool_ms, created_at) VALUES (?, ?, 2, ?, ?, 0, ?, ?, ?, ?)",
        )
        .bind(mid)
        .bind(sid.to_string())
        .bind(inp)
        .bind(out)
        .bind(tot)
        .bind(llm)
        .bind(tool)
        .bind(now)
    };

    insert_metric(&parent.id, 1000, 200, 1200, 5000, 100).execute(&db).await.unwrap();
    insert_metric(&w1.id, 3000, 500, 3500, 8000, 1000).execute(&db).await.unwrap();
    insert_metric(&w2.id, 2000, 400, 2400, 6000, 500).execute(&db).await.unwrap();

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.stats.planner_tokens, 1200);
    assert_eq!(snap.stats.total_tokens, 7100);
    assert_eq!(snap.stats.total_llm_ms, 19000);
    assert_eq!(snap.stats.total_tool_ms, 1600);
    assert_eq!(snap.stats.by_task[&tasks[0].id].total_tokens, 3500);
    assert_eq!(snap.stats.by_task[&tasks[1].id].total_tokens, 2400);
}

#[tokio::test]
async fn delete_session_cascades_to_child_worker_sessions() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = helix_core::service::AcpSessionManager::default();
    let proj = create_project(
        &db,
        "Cascade Proj".into(),
        "".into(),
        "".into(),
        ".".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let parent = create_session(&db, Some(proj.id.clone()), "Parent Plan".into(), None)
        .await
        .unwrap();
    let child = create_session(&db, Some(proj.id.clone()), "[T1] Worker".into(), None)
        .await
        .unwrap();
    let unrelated = create_session(&db, Some(proj.id.clone()), "Other Chat".into(), None)
        .await
        .unwrap();

    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&parent.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    helix_core::service::delete_session(&db, &acp_manager, parent.id.clone())
        .await
        .unwrap();

    let remaining = helix_core::service::list_sessions_for_project(&db, proj.id)
        .await
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, unrelated.id);
}

#[tokio::test]
async fn snapshot_lists_teamwork_artifacts_and_workspace_reader_allows_them() {
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Artifact Proj".into(),
        "".into(),
        "".into(),
        ".".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, Some(proj.id.clone()), "Artifact Chat".into(), None)
        .await
        .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Generate reports', 'completed', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let artifacts_dir = helix_core::teamwork::engine::teamwork_run_artifacts_dir(&run_id);
    std::fs::create_dir_all(&artifacts_dir).unwrap();
    let report_path = artifacts_dir.join("summary-report.md");
    std::fs::write(&report_path, "# Summary Report\nAll checks passed.\n").unwrap();

    let snap = get_teamwork_run_snapshot(&db, run_id.clone())
        .await
        .unwrap();
    assert_eq!(snap.artifacts.len(), 1);
    assert_eq!(snap.artifacts[0].name, "summary-report.md");
    assert!(snap.artifacts[0].size_bytes > 0);

    let read_res = helix_core::service::read_workspace_file_at(
        ".",
        &report_path.to_string_lossy(),
    )
    .unwrap();
    assert!(read_res.content.contains("# Summary Report"));

    let _ = std::fs::remove_dir_all(&artifacts_dir);
}

#[tokio::test]
async fn list_active_sessions_reports_prompt_turns_and_running_teamwork() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = helix_core::service::AcpSessionManager::default();
    let sess_prompt = create_session(&db, None, "Prompt Chat".into(), None)
        .await
        .unwrap();
    let sess_tw_running = create_session(&db, None, "Team Running".into(), None)
        .await
        .unwrap();
    let sess_tw_done = create_session(&db, None, "Team Done".into(), None)
        .await
        .unwrap();

    // Insert active prompt turn
    {
        let entry = helix_core::service::ActiveTurnEntry {
            started_at_ms: 1700000000000,
            streaming_text: std::sync::Arc::new(std::sync::Mutex::new("hi".into())),
            streaming_thought: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
            tool_calls: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            plan: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            subagents: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            compactions: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        acp_manager
            .active_turns
            .lock()
            .unwrap()
            .insert(sess_prompt.id.clone(), entry);
    }

    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Run 1', 'running', ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&sess_tw_running.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Run 2', 'completed', ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&sess_tw_done.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let summary = helix_core::service::list_active_sessions(&db, &acp_manager)
        .await
        .unwrap();
    assert_eq!(summary.prompt_session_ids, vec![sess_prompt.id]);
    assert_eq!(summary.teamwork_session_ids, vec![sess_tw_running.id]);
}

#[tokio::test]
async fn list_teamwork_run_artifacts_filters_noise_dirs_and_temp_files() {
    let run_id = format!("filter-test-{}", uuid::Uuid::new_v4());
    let artifacts_dir = helix_core::teamwork::engine::teamwork_run_artifacts_dir(&run_id);
    std::fs::create_dir_all(&artifacts_dir).unwrap();

    // Kept deliverable files
    std::fs::write(artifacts_dir.join("summary-report.md"), "# Report").unwrap();
    std::fs::create_dir_all(artifacts_dir.join("capture")).unwrap();
    std::fs::write(
        artifacts_dir.join("capture").join("build-manifest.mjs"),
        "export {};",
    )
    .unwrap();
    std::fs::write(artifacts_dir.join("demo.db"), "sqlite").unwrap();

    // Ignored directories
    std::fs::create_dir_all(artifacts_dir.join("repo").join(".git")).unwrap();
    std::fs::write(artifacts_dir.join("repo").join(".git").join("HEAD"), "ref: main").unwrap();
    std::fs::write(artifacts_dir.join("repo").join(".git").join("config"), "[core]").unwrap();
    std::fs::create_dir_all(artifacts_dir.join("capture").join("node_modules").join("pkg")).unwrap();
    std::fs::write(
        artifacts_dir
            .join("capture")
            .join("node_modules")
            .join("pkg")
            .join("index.js"),
        "module.exports = {};",
    )
    .unwrap();
    std::fs::write(
        artifacts_dir
            .join("capture")
            .join("node_modules")
            .join(".package-lock.json"),
        "{}",
    )
    .unwrap();

    // Ignored files (SQLite sidecars, dotfiles, lockfiles, temp files)
    std::fs::write(artifacts_dir.join("demo.db-shm"), "shm").unwrap();
    std::fs::write(artifacts_dir.join("demo.db-wal"), "wal").unwrap();
    std::fs::write(artifacts_dir.join("demo.db-journal"), "journal").unwrap();
    std::fs::write(artifacts_dir.join(".DS_Store"), "ds").unwrap();
    std::fs::write(artifacts_dir.join("package-lock.json"), "{}").unwrap();
    std::fs::write(artifacts_dir.join("scratch.tmp"), "tmp").unwrap();

    let artifacts = helix_core::teamwork::list_teamwork_run_artifacts(&run_id);
    let names: Vec<String> = artifacts.into_iter().map(|a| a.name).collect();
    assert_eq!(
        names,
        vec![
            "capture/build-manifest.mjs".to_string(),
            "demo.db".to_string(),
            "summary-report.md".to_string(),
        ]
    );

    let _ = std::fs::remove_dir_all(&artifacts_dir);
}
