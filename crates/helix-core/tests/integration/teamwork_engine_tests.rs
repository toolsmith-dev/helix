use std::process::Command;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{create_project, create_session};
use helix_core::teamwork::engine::{
    handle_worker_rework_or_failure, merge_teamwork_task_worktree, select_ready_tasks,
};
use helix_core::teamwork::mcp::TeamworkMcpServer;
use helix_core::teamwork::{
    get_teamwork_run_snapshot, upsert_teamwork_tasks, validate_task_dag, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().unwrap().push((event.to_string(), payload));
    }
}

async fn post_mcp(port: u16, token: &str, path: &str, payload: Value) -> Value {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{}", port))
        .await
        .unwrap();
    let body = payload.to_string();
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        path,
        token,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        if n == 0 || line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut buf = vec![0u8; content_length];
    reader.read_exact(&mut buf).await.unwrap();
    serde_json::from_slice(&buf).unwrap()
}

async fn insert_test_run(db: &helix_core::db::Db, session_id: &str) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Build X', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
    run_id
}

#[tokio::test]
async fn teamwork_mcp_server_planner_and_worker_roundtrip() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "MCP Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    srv.set_event_sink(Some(sink)).await;

    let planner_path = format!("/mcp/run/{}/planner", run_id);
    let token = srv.bearer_token();

    // Verify 401/403/202 hardening
    let http = reqwest::Client::new();
    let planner_url = srv.url_for_planner(&run_id);
    assert_eq!(
        http.post(&planner_url)
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.post(&planner_url)
            .header("Authorization", format!("Bearer {}", token))
            .header("Origin", "https://evil.example")
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let notif = http
        .post(&planner_url)
        .header("Authorization", format!("Bearer {}", token))
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);
    assert!(notif.text().await.unwrap().is_empty());

    let init = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-teamwork");
    assert_eq!(init["result"]["serverInfo"]["version"], env!("CARGO_PKG_VERSION"));

    let tools = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let tool_names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(tool_names.contains(&"teamwork_upsert_tasks"));
    assert!(tool_names.contains(&"teamwork_get_board"));
    assert!(tool_names.contains(&"teamwork_retry_task"));
    assert!(tool_names.contains(&"teamwork_skip_task"));
    assert!(tool_names.contains(&"teamwork_cancel_run"));
    assert!(tool_names.contains(&"teamwork_update_run_config"));
    assert!(tool_names.contains(&"teamwork_get_worker_messages"));

    let upsert = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "teamwork_upsert_tasks",
                "arguments": {
                    "tasks": [
                        {
                            "taskKey": "T1",
                            "title": "Build feature",
                            "assignedRole": "implementer",
                            "dependsOn": [],
                            "useWorktree": true
                        },
                        {
                            "taskKey": "T2",
                            "title": "Verify feature",
                            "assignedRole": "tester",
                            "dependsOn": ["T1"],
                            "useWorktree": false
                        }
                    ]
                }
            }
        }),
    )
    .await;
    assert!(upsert["result"]["isError"].is_null());

    let snap = get_teamwork_run_snapshot(&db, run_id.clone()).await.unwrap();
    assert_eq!(snap.tasks.len(), 2);
    let t1_id = snap.tasks[0].id.clone();

    let worker_path = format!("/mcp/run/{}/task/{}", run_id, t1_id);
    let report = post_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Implemented cleanly"
                }
            }
        }),
    )
    .await;
    assert!(report["result"]["isError"].is_null());

    let note = post_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "teamwork_post_note",
                "arguments": {
                    "kind": "handoff",
                    "content": "Ready for T2"
                }
            }
        }),
    )
    .await;
    assert!(note["result"]["isError"].is_null());

    let snap2 = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap2.tasks[0].status, "completed");
    assert_eq!(
        snap2.tasks[0].result_summary.as_deref(),
        Some("Implemented cleanly")
    );
    assert_eq!(snap2.notes.len(), 1);

    // Mid-turn MCP result reporting must not emit `teamwork-task-updated` prematurely;
    // the orchestrator emits it once the worker's ACP turn actually finishes.
    let emitted_task_updates = rec
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|(ev, _)| ev == "teamwork-task-updated")
        .count();
    assert_eq!(emitted_task_updates, 0);
}

#[tokio::test]
async fn dag_scheduler_and_automatic_rework_loop_with_retry_cap() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Rework Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Implement".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Test".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // Initially only T1 is ready
    let ready0 = select_ready_tasks(&tasks, 3);
    assert_eq!(ready0.len(), 1);
    assert_eq!(ready0[0].task_key, "T1");

    // Mark T1 completed -> T2 becomes ready
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    let snap1 = get_teamwork_run_snapshot(&db, run_id.clone()).await.unwrap();
    let ready1 = select_ready_tasks(&snap1.tasks, 3);
    assert_eq!(ready1.len(), 1);
    assert_eq!(ready1[0].task_key, "T2");

    // T2 reports needs_rework -> T1 becomes 'rework' (retry 1/2), T2 resets to 'pending'
    let fb = json!({ "targetTaskKey": "T1", "feedback": "Missing edge case test" }).to_string();
    sqlx::query("UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?")
        .bind(&fb)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();
    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap2 = get_teamwork_run_snapshot(&db, run_id.clone()).await.unwrap();
    assert_eq!(snap2.tasks[0].status, "rework");
    assert_eq!(snap2.tasks[0].retry_count, 1);
    assert_eq!(
        snap2.tasks[0].rework_feedback.as_deref(),
        Some("Missing edge case test")
    );
    assert_eq!(snap2.tasks[1].status, "pending");

    // Exhaust retries on T1 (set retry_count = max_retries) -> T2 becomes blocked
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', retry_count = max_retries WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?")
        .bind(&fb)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();
    let rerouted2 = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(!rerouted2);

    let snap3 = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap3.tasks[1].status, "blocked");
}

#[tokio::test]
async fn merge_teamwork_task_worktree_merges_branch_into_repo() {
    let repo_dir = std::env::temp_dir().join(format!("helix-tw-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&repo_dir).unwrap();
    let repo_dir = repo_dir.as_path();

    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(repo_dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    std::fs::write(repo_dir.join("README.md"), "init\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "init"]);

    // Create a feature branch with a commit, then switch back to main/master
    let default_branch_out = Command::new("git")
        .current_dir(repo_dir)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .unwrap();
    let default_branch = String::from_utf8_lossy(&default_branch_out.stdout)
        .trim()
        .to_string();

    run_git(&["checkout", "-b", "helix-tw-feat"]);
    std::fs::write(repo_dir.join("feature.txt"), "hello\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "feat"]);
    run_git(&["checkout", &default_branch]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Git Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, Some(proj.id), "Merge Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id,
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Feat".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: true,
        }],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worktree_branch = 'helix-tw-feat' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let merged = merge_teamwork_task_worktree(None, &db, tasks[0].id.clone())
        .await
        .unwrap();
    assert!(merged.worktree_merged);
    assert!(repo_dir.join("feature.txt").exists());
    let _ = std::fs::remove_dir_all(repo_dir);
}

#[test]
fn build_team_generator_prompt_includes_description_project_and_planner_rule() {
    let prompt = helix_core::teamwork::build_team_generator_prompt(
        "I am building a 2D roguelike game in Godot",
        Some(("RogueQuest", "Top-down dungeon crawler")),
    );
    assert!(prompt.contains("I am building a 2D roguelike game in Godot"));
    assert!(prompt.contains("RogueQuest"));
    assert!(prompt.contains("Top-down dungeon crawler"));
    assert!(prompt.contains(r#""role": "planner""#));
}

#[test]
fn parse_generated_team_preset_handles_fenced_camel_case_game_pipeline() {
    let reply = r#"Here is your tailored game development team:
```json
{
  "name": "Godot Game Pipeline",
  "description": "End-to-end 2D game dev team",
  "maxParallelWorkers": 4,
  "maxRetries": 2,
  "autoRunPlan": false,
  "autoApproveWorkers": true,
  "roles": [
    {
      "role": "planner",
      "label": "Game Architect",
      "instructions": "Break game features into gameplay, UI, and QA tasks."
    },
    {
      "role": "gameplay_engineer",
      "label": "Gameplay Engineer",
      "instructions": "Implement core mechanics and physics."
    },
    {
      "role": "qa_playtester",
      "label": "QA Playtester",
      "instructions": "Verify mechanics and report regressions."
    }
  ]
}
```"#;

    let parsed = helix_core::teamwork::parse_generated_team_preset(reply, Some("agent-1".into()))
        .expect("should parse fenced JSON");

    assert_eq!(parsed.name, "Godot Game Pipeline");
    assert_eq!(parsed.description, "End-to-end 2D game dev team");
    assert_eq!(parsed.max_parallel_workers, 4);
    assert_eq!(parsed.max_retries, 2);
    assert!(!parsed.auto_run_plan);
    assert!(parsed.auto_approve_workers);
    assert_eq!(parsed.roles.len(), 3);
    assert_eq!(parsed.roles[0].role, "planner");
    assert_eq!(parsed.roles[0].agent_connection_id.as_deref(), Some("agent-1"));
    assert_eq!(parsed.roles[1].role, "gameplay_engineer");
    assert_eq!(parsed.roles[2].role, "qa_playtester");
    assert!(parsed.roles.iter().all(|r| r.enabled));
}

#[test]
fn parse_generated_team_preset_normalizes_snake_case_missing_planner_duplicates_and_clamps() {
    let raw = r#"Sure! {
        "name": "",
        "max_parallel_workers": 99,
        "max_retries": -3,
        "auto_run_plan": true,
        "roles": [
            { "role": "Gameplay Dev!", "label": "Gameplay Dev", "instructions": "Build loop" },
            { "role": "Gameplay Dev!", "label": "Gameplay Dev 2", "instructions": "Build AI" }
        ]
    }"#;

    let parsed = helix_core::teamwork::parse_generated_team_preset(raw, None)
        .expect("should normalize raw snake_case JSON");

    assert_eq!(parsed.name, "AI Generated Team");
    assert_eq!(parsed.max_parallel_workers, 8);
    assert_eq!(parsed.max_retries, -1);
    assert!(parsed.auto_run_plan);
    // Planner auto-prepended at index 0
    assert_eq!(parsed.roles.len(), 3);
    assert_eq!(parsed.roles[0].role, "planner");
    assert_eq!(parsed.roles[1].role, "gameplay_dev");
    assert_eq!(parsed.roles[2].role, "gameplay_dev_2");
}

#[test]
fn parse_generated_team_preset_rejects_invalid_or_workerless_json() {
    assert!(helix_core::teamwork::parse_generated_team_preset("no json here", None).is_err());

    let only_planner = r#"```json
    {
      "name": "Solo",
      "roles": [{ "role": "planner", "label": "Planner", "instructions": "Plan" }]
    }
    ```"#;
    assert!(helix_core::teamwork::parse_generated_team_preset(only_planner, None).is_err());
}

#[tokio::test]
async fn rework_reset_clears_downstream_result_summary_and_feedback() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Clear Stale Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Design".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "designer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Implement".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let fb = json!({ "targetTaskKey": "T1", "feedback": "Missing GLB assets" }).to_string();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', result_summary = 'Missing assets', rework_feedback = ? WHERE id = ?",
    )
    .bind(&fb)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[1].status, "pending");
    assert_eq!(snap.tasks[1].result_summary, None);
    assert_eq!(snap.tasks[1].rework_feedback, None);
}

#[tokio::test]
async fn rework_auto_links_reporting_task_dependency_on_target() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Rework Auto Link".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    // Intentionally omit dependsOn on T3 (the bug observed when planner omits dependsOn)
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Implement".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "QA".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "qa_reviewer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let fb = json!({ "targetTaskKey": "T2", "feedback": "Fix contrast" }).to_string();
    sqlx::query("UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?")
        .bind(&fb)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].status, "rework");
    assert_eq!(snap.tasks[1].status, "pending");
    let t3_deps: Vec<String> = serde_json::from_str(&snap.tasks[1].depends_on_json).unwrap();
    assert!(t3_deps.contains(&"T2".to_string()));

    let ready = helix_core::teamwork::engine::select_ready_tasks(&snap.tasks, 3);
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].task_key, "T2");
}

#[tokio::test]
async fn mcp_report_rejects_rework_target_that_would_create_dependency_cycle() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "MCP Cycle Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Diagnose".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Fix".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "qa_reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    let token = srv.bearer_token();
    let report_args = |target: &str, summary: &str| {
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "needs_rework",
                    "summary": summary,
                    "targetTaskKey": target,
                    "feedback": "Capture graphical evidence"
                }
            }
        })
    };

    // T2 targeting downstream T3 would make T2 depend on T3 while T3 depends on T2.
    let t2_path = format!("/mcp/run/{}/task/{}", run_id, tasks[1].id);
    let invalid = post_mcp(srv.port, token, &t2_path, report_args("T3", "Need verification")).await;
    assert_eq!(invalid["result"]["isError"], true);
    let msg = invalid["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(msg.contains("cycle"), "unexpected error: {msg}");

    let snap = get_teamwork_run_snapshot(&db, run_id.clone()).await.unwrap();
    assert_eq!(snap.tasks[1].status, "pending");
    let t2_deps: Vec<String> =
        serde_json::from_str(&snap.tasks[1].depends_on_json).unwrap();
    assert_eq!(t2_deps, vec!["T1"]);

    // Transitive downstream target (T1 -> T3 via T2) is rejected too.
    let t1_path = format!("/mcp/run/{}/task/{}", run_id, tasks[0].id);
    let transitive = post_mcp(srv.port, token, &t1_path, report_args("T3", "Need verify")).await;
    assert_eq!(transitive["result"]["isError"], true);
    assert!(transitive["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("cycle"));

    // Unknown target keys return a clear validation error.
    let unknown = post_mcp(srv.port, token, &t2_path, report_args("T99", "Typo")).await;
    assert_eq!(unknown["result"]["isError"], true);
    assert!(unknown["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("does not match any task"));

    // Upstream target (T3 -> T2) remains valid.
    let t3_path = format!("/mcp/run/{}/task/{}", run_id, tasks[2].id);
    let upstream = post_mcp(srv.port, token, &t3_path, report_args("T2", "Need fix")).await;
    assert!(upstream["result"]["isError"].is_null());
    let snap_upstream = get_teamwork_run_snapshot(&db, run_id.clone()).await.unwrap();
    assert_eq!(snap_upstream.tasks[2].status, "needs_rework");

    // Self target (T2 -> T2) remains valid for retrying the reporting task.
    let self_retry = post_mcp(srv.port, token, &t2_path, report_args("T2", "Retry self")).await;
    assert!(self_retry["result"]["isError"].is_null());
    let snap_self = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap_self.tasks[1].status, "needs_rework");
}

#[tokio::test]
async fn rework_auto_routing_ignores_target_that_would_create_dependency_cycle() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Rework Cycle Fallback".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Diagnose".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Fix".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "qa_reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Pre-existing target stored by older versions: T2 points at its downstream T3.
    let fb = json!({
        "targetTaskKey": "T3",
        "feedback": "Need graphical runtime screenshot evidence"
    })
    .to_string();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?",
    )
    .bind(&fb)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    // Falls back to the upstream T1 instead of adding T3 to T2's dependencies.
    assert_eq!(snap.tasks[0].status, "rework");
    assert_eq!(snap.tasks[0].retry_count, 1);
    assert_eq!(snap.tasks[1].status, "pending");
    let t2_deps: Vec<String> =
        serde_json::from_str(&snap.tasks[1].depends_on_json).unwrap();
    assert_eq!(t2_deps, vec!["T1"]);

    let inputs: Vec<UpsertTeamworkTaskInput> = snap
        .tasks
        .iter()
        .map(|t| UpsertTeamworkTaskInput {
            task_key: t.task_key.clone(),
            title: t.title.clone(),
            description: t.description.clone(),
            acceptance_criteria: t.acceptance_criteria.clone(),
            assigned_role: t.assigned_role.clone(),
            agent_connection_id: t.agent_connection_id.clone(),
            depends_on: serde_json::from_str(&t.depends_on_json).unwrap_or_default(),
            use_worktree: t.use_worktree,
        })
        .collect();
    validate_task_dag(&inputs).unwrap();

    let ready = helix_core::teamwork::engine::select_ready_tasks(&snap.tasks, 3);
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].task_key, "T1");
}

#[tokio::test]
async fn rework_auto_routing_self_target_preserves_rework_state() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Self Rework Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Diagnose".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Fix".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "qa_reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let fb = json!({ "targetTaskKey": "T2", "feedback": "Retry self" }).to_string();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?",
    )
    .bind(&fb)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[1].status, "rework");
    assert_eq!(snap.tasks[1].retry_count, 1);
    assert_eq!(
        snap.tasks[1].rework_feedback.as_deref(),
        Some("Retry self")
    );
    assert_eq!(snap.tasks[2].status, "pending");

    let ready = helix_core::teamwork::engine::select_ready_tasks(&snap.tasks, 3);
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].task_key, "T2");
}

#[tokio::test]
async fn rework_auto_routing_root_task_with_cyclic_target_retries_itself() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Root Rework Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Diagnose".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Fix".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "qa_reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // Root task T1 targeting its transitive downstream T3.
    let fb = json!({ "targetTaskKey": "T3", "feedback": "Need verification" }).to_string();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', rework_feedback = ? WHERE id = ?",
    )
    .bind(&fb)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &tasks[0].id)
        .await
        .unwrap();
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].status, "rework");
    assert_eq!(snap.tasks[0].retry_count, 1);
    assert_eq!(
        snap.tasks[0].rework_feedback.as_deref(),
        Some("Need verification")
    );
    assert!(serde_json::from_str::<Vec<String>>(&snap.tasks[0].depends_on_json)
        .unwrap()
        .is_empty());
    assert_eq!(snap.tasks[1].status, "pending");
    assert_eq!(snap.tasks[2].status, "pending");

    let ready = helix_core::teamwork::engine::select_ready_tasks(&snap.tasks, 3);
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].task_key, "T1");
}

#[tokio::test]
async fn teamwork_defaults_unlimited_retries_and_update_run_config() {
    let cfg = helix_core::teamwork::TeamworkRunConfig::default();
    assert_eq!(cfg.max_retries, 10);
    assert!(cfg.auto_approve_workers);

    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Run Config Update".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;
    upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Build".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();

    let acp = std::sync::Arc::new(helix_core::service::AcpSessionManager::default());
    let updated = helix_core::teamwork::engine::update_teamwork_run_config(
        None,
        db.clone(),
        acp,
        run_id.clone(),
        Some(-1),
        Some(5),
        None,
        None,
    )
    .await
    .unwrap();

    let parsed_cfg: helix_core::teamwork::TeamworkRunConfig =
        serde_json::from_str(&updated.config_json).unwrap();
    assert_eq!(parsed_cfg.max_retries, -1);
    assert_eq!(parsed_cfg.max_parallel_workers, 5);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].max_retries, -1);
}

#[test]
fn build_team_generator_prompt_with_current_includes_roles_and_preserves_bindings() {
    let mut cfg = helix_core::teamwork::TeamworkRunConfig {
        roles: vec![
            helix_core::teamwork::TeamRoleConfig {
                role: "planner".into(),
                label: "Planner".into(),
                agent_connection_id: Some("ag-1".into()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::from([(
                    "model".into(),
                    "gemini-4-neon".into(),
                )]),
                instructions: "Plan tasks".into(),
                enabled: true,
                target_node_id: None,
            },
            helix_core::teamwork::TeamRoleConfig {
                role: "implementer".into(),
                label: "Implementer".into(),
                agent_connection_id: Some("ag-2".into()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::from([(
                    "model".into(),
                    "claude-sonnet".into(),
                )]),
                instructions: "Implement code".into(),
                enabled: true,
                target_node_id: None,
            },
        ],
        max_parallel_workers: 2,
        max_retries: 10,
        auto_run_plan: false,
        auto_approve_workers: true,
        ..Default::default()
    };

    let prompt = helix_core::teamwork::build_team_generator_prompt_with_current(
        "Add a security reviewer role",
        Some(("Helix", "ACP workbench")),
        Some(&cfg),
        Some("Dev Squad"),
    );
    assert!(prompt.contains("Current team configuration:"));
    assert!(prompt.contains("Preset name: Dev Squad"));
    assert!(prompt.contains("role: `implementer`"));
    assert!(prompt.contains("maxParallelWorkers=2, maxRetries=10"));

    let mut generated = helix_core::teamwork::GeneratedTeamPreset {
        name: "Dev Squad + Security".into(),
        description: "Updated team".into(),
        roles: vec![
            helix_core::teamwork::TeamRoleConfig {
                role: "planner".into(),
                label: "Planner".into(),
                agent_connection_id: Some("ag-fallback".into()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::new(),
                instructions: "Plan tasks".into(),
                enabled: true,
                target_node_id: None,
            },
            helix_core::teamwork::TeamRoleConfig {
                role: "implementer".into(),
                label: "Implementer".into(),
                agent_connection_id: Some("ag-fallback".into()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::new(),
                instructions: "Implement code".into(),
                enabled: true,
                target_node_id: None,
            },
            helix_core::teamwork::TeamRoleConfig {
                role: "security_reviewer".into(),
                label: "Security Reviewer".into(),
                agent_connection_id: Some("ag-fallback".into()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::new(),
                instructions: "Audit security".into(),
                enabled: true,
                target_node_id: None,
            },
        ],
        max_parallel_workers: 2,
        max_retries: 10,
        auto_run_plan: false,
        auto_approve_workers: true,
        auto_merge_worktrees: true,
    };

    cfg.roles[0].instructions = "Plan".into();
    helix_core::teamwork::preserve_existing_role_bindings(&mut generated, Some(&cfg));
    assert_eq!(generated.roles[0].agent_connection_id.as_deref(), Some("ag-1"));
    assert_eq!(
        generated.roles[0].config_options.get("model").map(String::as_str),
        Some("gemini-4-neon")
    );
    assert_eq!(generated.roles[1].agent_connection_id.as_deref(), Some("ag-2"));
    assert_eq!(
        generated.roles[1].config_options.get("model").map(String::as_str),
        Some("claude-sonnet")
    );
    assert_eq!(
        generated.roles[2].agent_connection_id.as_deref(),
        Some("ag-fallback")
    );
}

#[tokio::test]
async fn retry_in_progress_task_updates_db_before_aborting_worker() {
    use std::collections::HashMap;
    use helix_core::service::AcpSessionManager;
    use helix_core::teamwork::engine::retry_teamwork_task;
    use helix_core::teamwork::{get_teamwork_task, TeamworkSessionBinding};

    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Retry Race Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Active task".into(),
            description: "Do work".into(),
            acceptance_criteria: String::new(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    let task = &tasks[0];

    let worker_sess = create_session(&db, None, "Old Worker".into(), None)
        .await
        .unwrap();
    let old_wsid = worker_sess.id.clone();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', retry_count = 2, worker_session_id = ? WHERE id = ?",
    )
    .bind(&old_wsid)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    acp.teamwork_session_bindings.lock().await.insert(
        old_wsid.clone(),
        TeamworkSessionBinding::Worker {
            run_id: run_id.clone(),
            task_id: task.id.clone(),
            task_key: task.task_key.clone(),
            role: task.assigned_role.clone(),
            parent_session_id: sess.id.clone(),
        },
    );
    let notify = Arc::new(tokio::sync::Notify::new());
    acp.teamwork_run_notifiers
        .lock()
        .await
        .insert(run_id.clone(), notify);

    let mut join_set: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    let abort_handle = join_set.spawn(async {
        std::future::pending::<()>().await;
    });
    acp.teamwork_task_abort_handles
        .lock()
        .await
        .insert(task.id.clone(), abort_handle);

    let db_check = db.clone();
    let task_id_check = task.id.clone();
    let observer = async move {
        let res = join_set.join_next().await.expect("join_set should yield");
        assert!(res.is_err(), "worker should be aborted");
        // The moment the abort is observed, the DB row MUST already be pending with the new model.
        let current = get_teamwork_task(&db_check, &task_id_check).await.unwrap();
        assert_eq!(current.status, "pending");
        assert_eq!(current.retry_count, 0);
        let opts: HashMap<String, String> =
            serde_json::from_str(&current.config_options_json).unwrap();
        assert_eq!(opts.get("model").map(String::as_str), Some("new-model"));
    };

    let retrier = retry_teamwork_task(
        None,
        db.clone(),
        acp.clone(),
        task.id.clone(),
        None,
        None,
        Some(HashMap::from([("model".to_string(), "new-model".to_string())])),
        None,
    );

    let ((), retry_res) = tokio::join!(observer, retrier);
    let updated = retry_res.unwrap();
    assert_eq!(updated.status, "pending");
    assert!(
        !acp
            .teamwork_session_bindings
            .lock()
            .await
            .contains_key(&old_wsid),
        "old worker session binding should be removed"
    );
}

#[tokio::test]
async fn retry_task_on_running_run_without_notifier_restarts_dag() {
    use std::collections::HashMap;
    use helix_core::service::AcpSessionManager;
    use helix_core::teamwork::engine::retry_teamwork_task;
    use helix_core::teamwork::{get_teamwork_run, get_teamwork_task};

    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Restart DAG Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Done prereq".into(),
                description: "Done".into(),
                acceptance_criteria: String::new(),
                assigned_role: "planner".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Target task".into(),
                description: "Work".into(),
                acceptance_criteria: String::new(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();
    let t1 = &tasks[0];
    let t2 = &tasks[1];

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&t1.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&t2.id)
        .execute(&db)
        .await
        .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    // Intentionally no entry in `teamwork_run_notifiers` for `run_id`.
    let retried = retry_teamwork_task(
        None,
        db.clone(),
        acp.clone(),
        t2.id.clone(),
        None,
        None,
        Some(HashMap::from([("model".to_string(), "new-model".to_string())])),
        None,
    )
    .await
    .unwrap();
    assert_eq!(retried.status, "pending");

    // The spawned `execute_teamwork_dag` should pick up T2 (not leave it stuck at pending).
    let mut picked_up = false;
    for _ in 0..50 {
        let task_now = get_teamwork_task(&db, &t2.id).await.unwrap();
        if task_now.status != "pending" {
            picked_up = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(picked_up, "T2 should be picked up by restarted DAG loop");

    let run_now = get_teamwork_run(&db, &run_id).await.unwrap();
    assert!(
        !run_now
            .error
            .as_deref()
            .is_some_and(|e| e.contains("dependency deadlock")),
        "retry must not deadlock; error: {:?}",
        run_now.error
    );
}

#[tokio::test]
async fn orchestrator_mcp_retry_skip_config_messages_and_cancel() {
    use helix_core::service::{create_message, AcpSessionManager};
    use helix_core::teamwork::{
        get_teamwork_run, get_teamwork_task, list_teamwork_notes, TeamworkRunConfig,
    };

    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Orchestrator MCP Test".into(), None)
        .await
        .unwrap();
    let run_id = insert_test_run(&db, &sess.id).await;

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Plan".into(),
                description: "Plan".into(),
                acceptance_criteria: String::new(),
                assigned_role: "planner".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "QA".into(),
                description: "Verify app".into(),
                acceptance_criteria: String::new(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Review".into(),
                description: "Review PR".into(),
                acceptance_criteria: String::new(),
                assigned_role: "reviewer".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();
    let t1 = &tasks[0];
    let t2 = &tasks[1];
    let t3 = &tasks[2];

    let worker_sess = create_session(&db, None, "T2 Worker".into(), None)
        .await
        .unwrap();
    create_message(
        &db,
        worker_sess.id.clone(),
        "assistant".into(),
        "Running QA suite now...".into(),
        None,
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&t1.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', worker_session_id = ? WHERE id = ?")
        .bind(&worker_sess.id)
        .bind(&t2.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&t3.id)
        .execute(&db)
        .await
        .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    let notify = Arc::new(tokio::sync::Notify::new());
    acp.teamwork_run_notifiers
        .lock()
        .await
        .insert(run_id.clone(), notify);

    let mut join_set: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    let abort_handle = join_set.spawn(async {
        std::future::pending::<()>().await;
    });
    acp.teamwork_task_abort_handles
        .lock()
        .await
        .insert(t2.id.clone(), abort_handle);

    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    srv.set_acp_manager(&acp).await;
    let planner_path = format!("/mcp/run/{}/planner", run_id);
    let worker_path = format!("/mcp/run/{}/task/{}", run_id, t2.id);
    let token = srv.bearer_token();

    // Worker tools/list must NOT include orchestrator tools
    let w_tools = post_mcp(
        srv.port,
        token,
        &worker_path,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let w_names: Vec<&str> = w_tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(!w_names.contains(&"teamwork_retry_task"));
    assert!(!w_names.contains(&"teamwork_cancel_run"));

    // Worker calling orchestrator tool must be rejected
    let w_retry = post_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "teamwork_retry_task", "arguments": { "taskKey": "T2" } }
        }),
    )
    .await;
    assert_eq!(w_retry["result"]["isError"], true);

    // 1) teamwork_get_worker_messages
    let msgs_resp = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "teamwork_get_worker_messages", "arguments": { "taskKey": "T2", "limit": 5 } }
        }),
    )
    .await;
    let msgs_text = msgs_resp["result"]["content"][0]["text"].as_str().unwrap();
    let msgs_val: Value = serde_json::from_str(msgs_text).unwrap();
    assert_eq!(msgs_val["taskKey"], "T2");
    assert_eq!(msgs_val["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        msgs_val["messages"][0]["content"],
        "Running QA suite now..."
    );

    // 2) teamwork_retry_task with feedback, model, and resetDownstream
    let retry_resp = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "teamwork_retry_task",
                "arguments": {
                    "taskKey": "T2",
                    "feedback": "Re-test mobile layout",
                    "model": "gemini-4-neon",
                    "resetDownstream": true
                }
            }
        }),
    )
    .await;
    let retry_text = retry_resp["result"]["content"][0]["text"].as_str().unwrap();
    let retry_val: Value = serde_json::from_str(retry_text).unwrap();
    assert_eq!(retry_val["ok"], true);
    assert_eq!(retry_val["status"], "pending");

    let join_res = join_set.join_next().await.unwrap();
    assert!(join_res.is_err(), "T2 worker should have been aborted");

    let t2_after = get_teamwork_task(&db, &t2.id).await.unwrap();
    assert_eq!(t2_after.status, "pending");
    assert_eq!(
        t2_after.rework_feedback.as_deref(),
        Some("Re-test mobile layout")
    );
    assert!(t2_after.config_options_json.contains("gemini-4-neon"));

    let t3_after = get_teamwork_task(&db, &t3.id).await.unwrap();
    assert_eq!(t3_after.status, "pending");

    let notes = list_teamwork_notes(&db, &run_id).await.unwrap();
    assert!(notes
        .iter()
        .any(|n| n.author_label == "Orchestrator" && n.content.contains("Re-test mobile layout")));

    // 3) teamwork_update_run_config
    let cfg_resp = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "teamwork_update_run_config",
                "arguments": { "maxParallelWorkers": 4 }
            }
        }),
    )
    .await;
    assert_ne!(cfg_resp["result"]["isError"], true);
    let run_cfg: TeamworkRunConfig =
        serde_json::from_str(&get_teamwork_run(&db, &run_id).await.unwrap().config_json).unwrap();
    assert_eq!(run_cfg.max_parallel_workers, 4);

    // 4) teamwork_skip_task
    let skip_resp = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "teamwork_skip_task",
                "arguments": { "taskKey": "T3", "reason": "Not needed" }
            }
        }),
    )
    .await;
    assert_ne!(skip_resp["result"]["isError"], true);
    assert_eq!(get_teamwork_task(&db, &t3.id).await.unwrap().status, "skipped");

    // 5) teamwork_cancel_run
    let cancel_resp = post_mcp(
        srv.port,
        token,
        &planner_path,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "teamwork_cancel_run",
                "arguments": { "reason": "User cancelled" }
            }
        }),
    )
    .await;
    assert_ne!(cancel_resp["result"]["isError"], true);
    assert_eq!(get_teamwork_run(&db, &run_id).await.unwrap().status, "cancelled");
}

#[tokio::test]
async fn validate_teamwork_agents_rejects_hermes_gateway_and_allows_stdio() {
    let db = init_memory_db().await.unwrap();
    let gw_agent = helix_core::service::create_agent_connection(
        &db,
        "Hermes Remote".into(),
        "hermes-gateway".into(),
        r#"{"url":"http://192.168.1.189:8080"}"#.into(),
        None,
    )
    .await
    .unwrap();
    let stdio_agent = helix_core::service::create_agent_connection(
        &db,
        "Claude Local".into(),
        "stdio".into(),
        r#"{"command":"claude"}"#.into(),
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, None, "Team Session".into(), Some(gw_agent.id.clone()))
        .await
        .unwrap();

    // Inheriting session default hermes-gateway agent fails
    let cfg_inherit = TeamworkRunConfig {
        roles: vec![helix_core::teamwork::TeamRoleConfig {
            role: "planner".into(),
            label: "Planner".into(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: String::new(),
            enabled: true,
            target_node_id: None,
        }],
        max_parallel_workers: 2,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: false,
        ..Default::default()
    };
    let err = helix_core::teamwork::engine::validate_teamwork_agents(&db, &sess.id, &cfg_inherit)
        .await
        .unwrap_err();
    assert!(
        err.contains("Cloud ACP transport") && err.contains("hermes-gateway"),
        "expected Cloud ACP rejection for hermes-gateway, got: {}",
        err
    );

    // Explicitly assigning devin-cloud agent also fails
    let devin_agent = helix_core::service::create_agent_connection(
        &db,
        "Devin Cloud".into(),
        "devin-cloud".into(),
        r#"{"apiKey":"test"}"#.into(),
        None,
    )
    .await
    .unwrap();
    let cfg_devin = TeamworkRunConfig {
        roles: vec![helix_core::teamwork::TeamRoleConfig {
            role: "planner".into(),
            label: "Planner".into(),
            agent_connection_id: Some(devin_agent.id.clone()),
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: String::new(),
            enabled: true,
            target_node_id: None,
        }],
        max_parallel_workers: 2,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: false,
        ..Default::default()
    };
    let devin_err =
        helix_core::teamwork::engine::validate_teamwork_agents(&db, &sess.id, &cfg_devin)
            .await
            .unwrap_err();
    assert!(
        devin_err.contains("Cloud ACP transport") && devin_err.contains("devin-cloud"),
        "expected Cloud ACP rejection for devin-cloud, got: {}",
        devin_err
    );

    // Explicitly assigning stdio agent succeeds
    let cfg_stdio = TeamworkRunConfig {
        roles: vec![helix_core::teamwork::TeamRoleConfig {
            role: "planner".into(),
            label: "Planner".into(),
            agent_connection_id: Some(stdio_agent.id.clone()),
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: String::new(),
            enabled: true,
            target_node_id: None,
        }],
        max_parallel_workers: 2,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: false,
        ..Default::default()
    };
    helix_core::teamwork::engine::validate_teamwork_agents(&db, &sess.id, &cfg_stdio)
        .await
        .expect("stdio agent should be allowed");
}

#[test]
fn auto_roles_planner_prompt_instructs_single_pass_role_and_dag_generation() {
    let cfg = TeamworkRunConfig {
        auto_roles: true,
        ..Default::default()
    };
    let prompt = helix_core::teamwork::engine::build_planner_prompt("implement", &cfg);
    assert!(prompt.contains("Auto Team"));
    assert!(prompt.contains("teamwork_upsert_tasks"));
    assert!(prompt.contains("roles"));
    assert!(prompt.contains("tasks"));
    assert!(prompt.contains("implement"));
}

#[test]
fn merge_auto_generated_roles_inherits_session_agent_and_config_and_synthesizes_missing_task_roles() {
    let mut cfg = TeamworkRunConfig {
        auto_roles: true,
        inherited_config_options: std::collections::HashMap::from([
            ("model".into(), "gemini-4-neon".into()),
            ("thinking".into(), "medium".into()),
        ]),
        roles: vec![helix_core::teamwork::TeamRoleConfig {
            role: "planner".into(),
            label: "Planner".into(),
            agent_connection_id: Some("sess-agent".into()),
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: "Plan".into(),
            enabled: true,
            target_node_id: None,
        }],
        ..Default::default()
    };

    let incoming = vec![
        serde_json::json!({
            "role": "backend_engineer",
            "label": "Backend Engineer",
            "instructions": "Build Rust APIs"
        }),
        serde_json::json!({
            "role": "frontend_engineer",
            "label": "Frontend Engineer",
            "instructions": "Build React UI"
        }),
    ];
    let task_roles = vec![
        "backend_engineer".to_string(),
        "frontend_engineer".to_string(),
        "qa_verifier".to_string(),
    ];

    let changed = helix_core::teamwork::merge_auto_generated_roles(
        &mut cfg,
        &incoming,
        &task_roles,
        Some("sess-agent".into()),
    );
    assert!(changed);
    assert_eq!(cfg.roles.len(), 4);
    assert_eq!(cfg.roles[0].role, "planner");
    assert_eq!(cfg.roles[1].role, "backend_engineer");
    assert_eq!(cfg.roles[1].agent_connection_id.as_deref(), Some("sess-agent"));
    assert_eq!(
        cfg.roles[1].config_options.get("model").map(String::as_str),
        Some("gemini-4-neon")
    );
    assert_eq!(cfg.roles[2].role, "frontend_engineer");
    // Synthesized role for task assignedRole not listed in incoming_roles
    assert_eq!(cfg.roles[3].role, "qa_verifier");
    assert_eq!(cfg.roles[3].label, "Qa Verifier");
    assert_eq!(cfg.roles[3].agent_connection_id.as_deref(), Some("sess-agent"));
    assert_eq!(
        cfg.roles[3].config_options.get("thinking").map(String::as_str),
        Some("medium")
    );
}

#[test]
fn parse_json_plan_with_roles_fallback_extracts_roles_and_tasks() {
    let reply = r#"Here is the plan:
```json teamwork-plan
{
  "roles": [
    { "role": "api_dev", "label": "API Developer", "instructions": "Implement endpoints" },
    { "role": "tester", "label": "Tester", "instructions": "Run tests" }
  ],
  "tasks": [
    { "taskKey": "T1", "title": "Build API", "assignedRole": "api_dev", "dependsOn": [] },
    { "taskKey": "T2", "title": "Verify API", "assignedRole": "tester", "dependsOn": ["T1"] }
  ]
}
```
"#;
    let (tasks, roles) =
        helix_core::teamwork::parse_json_plan_with_roles_fallback(reply).expect("should parse");
    assert_eq!(tasks.len(), 2);
    assert_eq!(tasks[0].assigned_role, "api_dev");
    assert_eq!(roles.len(), 2);
    assert_eq!(roles[0].get("role").and_then(|v| v.as_str()), Some("api_dev"));
}

#[tokio::test]
async fn update_teamwork_run_config_persists_edited_roles() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "AutoRolesSess".into(), None)
        .await
        .unwrap();

    let run_id = "run-edit-roles".to_string();
    let cfg = TeamworkRunConfig {
        auto_roles: true,
        ..Default::default()
    };
    let cfg_json = serde_json::to_string(&cfg).unwrap();
    let now = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'goal', 'awaiting_approval', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let acp = std::sync::Arc::new(helix_core::service::AcpSessionManager::default());
    let edited_roles = vec![
        helix_core::teamwork::TeamRoleConfig {
            role: "planner".into(),
            label: "Planner".into(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: Default::default(),
            instructions: "Plan".into(),
            enabled: true,
            target_node_id: None,
        },
        helix_core::teamwork::TeamRoleConfig {
            role: "rust_dev".into(),
            label: "Rust Dev".into(),
            agent_connection_id: Some("agent-1".into()),
            agent_kind: None,
            agent_name: None,
            config_options: std::collections::HashMap::from([("model".into(), "claude-sonnet".into())]),
            instructions: "Write idiomatic Rust".into(),
            enabled: true,
            target_node_id: None,
        },
    ];

    let updated = helix_core::teamwork::engine::update_teamwork_run_config(
        None,
        db.clone(),
        acp,
        run_id.clone(),
        None,
        None,
        Some(edited_roles.clone()),
        None,
    )
    .await
    .unwrap();

    let parsed: TeamworkRunConfig = serde_json::from_str(&updated.config_json).unwrap();
    assert_eq!(parsed.roles.len(), 2);
    assert_eq!(parsed.roles[1].role, "rust_dev");
    assert_eq!(parsed.roles[1].instructions, "Write idiomatic Rust");
}

#[tokio::test]
async fn start_teamwork_run_persists_goal_prompt_as_user_message_without_duplicates() {
    let db = init_memory_db().await.unwrap();
    let agent = helix_core::service::create_agent_connection(
        &db,
        "Local Agent".into(),
        "stdio".into(),
        r#"{"command":"echo"}"#.into(),
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, None, "Prompt Persistence".into(), Some(agent.id.clone()))
        .await
        .unwrap();
    let acp = std::sync::Arc::new(helix_core::service::AcpSessionManager::default());

    let run = helix_core::teamwork::engine::start_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        helix_core::teamwork::StartTeamworkRunInput {
            session_id: sess.id.clone(),
            goal_prompt: "  Build a Pomodoro timer\nwith sound alerts  ".into(),
            preset_id: None,
            roles: None,
            max_parallel_workers: Some(2),
            max_retries: Some(1),
            auto_run_plan: Some(false),
            auto_approve_workers: Some(true),
            auto_merge_worktrees: Some(true),
            auto_roles: false,
            inherited_config_options: None,
            render_markdown: true,
        },
    )
    .await
    .expect("start_teamwork_run should succeed");
    // Cancel immediately so background planner task doesn't interfere
    let _ = helix_core::teamwork::engine::cancel_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        run.id.clone(),
    )
    .await;

    let msgs = helix_core::service::list_messages_for_session(&db, sess.id.clone())
        .await
        .unwrap();
    let user_msgs: Vec<_> = msgs.iter().filter(|m| m.role == "user").collect();
    assert_eq!(user_msgs.len(), 1);
    assert_eq!(
        user_msgs[0].content,
        "Build a Pomodoro timer\nwith sound alerts"
    );
    let goal_meta: Value = serde_json::from_str(
        user_msgs[0]
            .metadata_json
            .as_deref()
            .expect("teamwork goal metadata_json"),
    )
    .unwrap();
    assert_eq!(goal_meta["renderMarkdown"], json!(true));

    // Automation / task-queue callers insert the user message beforehand;
    // starting a run with the exact same preceding user message must not duplicate it.
    let pre_sess = create_session(&db, None, "Pre-inserted Prompt".into(), Some(agent.id.clone()))
        .await
        .unwrap();
    helix_core::service::create_message(
        &db,
        pre_sess.id.clone(),
        "user".into(),
        "Run nightly audit".into(),
        None,
    )
    .await
    .unwrap();

    let run2 = helix_core::teamwork::engine::start_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        helix_core::teamwork::StartTeamworkRunInput {
            session_id: pre_sess.id.clone(),
            goal_prompt: "Run nightly audit".into(),
            preset_id: None,
            roles: None,
            max_parallel_workers: Some(2),
            max_retries: Some(1),
            auto_run_plan: Some(false),
            auto_approve_workers: Some(true),
            auto_merge_worktrees: Some(true),
            auto_roles: false,
            inherited_config_options: None,
            render_markdown: false,
        },
    )
    .await
    .expect("second start_teamwork_run should succeed");
    let _ = helix_core::teamwork::engine::cancel_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        run2.id.clone(),
    )
    .await;

    let pre_msgs = helix_core::service::list_messages_for_session(&db, pre_sess.id.clone())
        .await
        .unwrap();
    let pre_user_msgs: Vec<_> = pre_msgs.iter().filter(|m| m.role == "user").collect();
    assert_eq!(pre_user_msgs.len(), 1);
    assert_eq!(pre_user_msgs[0].content, "Run nightly audit");
    assert!(
        pre_user_msgs[0].metadata_json.is_none(),
        "pre-inserted plain prompt metadata must remain absent after dedupe"
    );

    // A human/default Teamwork run (render_markdown=false) inserts a plain goal message.
    let human_sess = create_session(
        &db,
        None,
        "Human Teamwork Goal".into(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let run3 = helix_core::teamwork::engine::start_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        helix_core::teamwork::StartTeamworkRunInput {
            session_id: human_sess.id.clone(),
            goal_prompt: "**Human** typed `goal`".into(),
            preset_id: None,
            roles: None,
            max_parallel_workers: Some(2),
            max_retries: Some(1),
            auto_run_plan: Some(false),
            auto_approve_workers: Some(true),
            auto_merge_worktrees: Some(true),
            auto_roles: false,
            inherited_config_options: None,
            render_markdown: false,
        },
    )
    .await
    .expect("human/default start_teamwork_run should succeed");
    let _ = helix_core::teamwork::engine::cancel_teamwork_run(
        None,
        db.clone(),
        acp.clone(),
        run3.id.clone(),
    )
    .await;
    let human_msgs = helix_core::service::list_messages_for_session(&db, human_sess.id.clone())
        .await
        .unwrap();
    let human_user_msgs: Vec<_> = human_msgs.iter().filter(|m| m.role == "user").collect();
    assert_eq!(human_user_msgs.len(), 1);
    assert_eq!(human_user_msgs[0].content, "**Human** typed `goal`");
    assert!(
        human_user_msgs[0].metadata_json.is_none(),
        "human/default Teamwork goal must not be flagged for markdown"
    );
}
