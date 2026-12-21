use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, std::sync::Arc<ServerState>) {
    let db = init_memory_db().await.expect("init memory db");
    let state = ServerState::new(db);
    let router = build_router(state.clone(), None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{}", addr), state)
}

#[tokio::test]
async fn teamwork_presets_and_board_rpc_roundtrip() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "dev-1",
            "deviceName": "Desktop"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    let rpc = |cmd: &str, body: Value| {
        client
            .post(format!("{}/api/rpc/{}", base_url, cmd))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "dev-1")
            .json(&body)
    };

    let preset: Value = rpc(
        "create_team_preset",
        json!({
            "input": {
                "name": "RPC Team",
                "description": "Test preset",
                "roles": [
                    { "role": "planner", "label": "Planner", "instructions": "Plan" },
                    { "role": "implementer", "label": "Implementer", "instructions": "Build" }
                ],
                "maxParallelWorkers": 3,
                "maxRetries": 2,
                "autoRunPlan": false,
                "autoApproveWorkers": false,
                "isDefault": true
            }
        }),
    )
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(preset["name"], "RPC Team");

    let list: Value = rpc("list_team_presets", json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);

    let del_res = rpc("delete_team_preset", json!({ "id": preset["id"] }))
        .send()
        .await
        .unwrap();
    assert!(del_res.status().is_success());

    // Blank description should return an error
    let blank_gen = rpc(
        "generate_team_preset",
        json!({ "input": { "description": "   " } }),
    )
    .send()
    .await
    .unwrap();
    assert!(!blank_gen.status().is_success());

    // Non-blank description with no configured agent should return an informative error
    let no_agent_gen = rpc(
        "generate_team_preset",
        json!({ "input": { "description": "Build a 2D game" } }),
    )
    .send()
    .await
    .unwrap();
    assert!(!no_agent_gen.status().is_success());

    // refine_teamwork_plan rejects blank feedback or missing run
    let blank_refine = rpc(
        "refine_teamwork_plan",
        json!({ "runId": "missing-run", "feedback": "   " }),
    )
    .send()
    .await
    .unwrap();
    assert!(!blank_refine.status().is_success());

    let missing_refine = rpc(
        "refine_teamwork_plan",
        json!({ "runId": "missing-run", "feedback": "Split T2" }),
    )
    .send()
    .await
    .unwrap();
    assert!(!missing_refine.status().is_success());
}

async fn insert_rpc_test_run(
    db: &helix_core::db::Db,
    run_id: &str,
    session_id: &str,
    status: &str,
    error: Option<&str>,
) {
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&helix_core::teamwork::TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, error, created_at, updated_at) VALUES (?, ?, 'RPC Resume Goal', ?, ?, ?, ?, ?)",
    )
    .bind(run_id)
    .bind(session_id)
    .bind(status)
    .bind(&cfg_json)
    .bind(error)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
}

#[tokio::test]
async fn resume_teamwork_run_rpc_handles_errors_idempotency_and_recovery() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "dev-resume-1",
            "deviceName": "Desktop"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    let rpc = |cmd: &str, body: Value| {
        client
            .post(format!("{}/api/rpc/{}", base_url, cmd))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "dev-resume-1")
            .json(&body)
    };

    let sess = helix_core::service::create_session(&state.db, None, "RPC Resume".into(), None)
        .await
        .unwrap();

    // 1. Missing run returns error
    let missing_resp = rpc("resume_teamwork_run", json!({ "runId": "no-such-run" }))
        .send()
        .await
        .unwrap();
    assert!(!missing_resp.status().is_success());

    // 2. Terminal runs (completed / cancelled) return error
    insert_rpc_test_run(&state.db, "run-completed-rpc", &sess.id, "completed", None).await;
    let completed_resp = rpc("resume_teamwork_run", json!({ "runId": "run-completed-rpc" }))
        .send()
        .await
        .unwrap();
    assert!(!completed_resp.status().is_success());

    insert_rpc_test_run(&state.db, "run-cancelled-rpc", &sess.id, "cancelled", None).await;
    let cancelled_resp = rpc("resume_teamwork_run", json!({ "runId": "run-cancelled-rpc" }))
        .send()
        .await
        .unwrap();
    assert!(!cancelled_resp.status().is_success());

    // 3. Active notifier -> idempotent 200 OK
    insert_rpc_test_run(&state.db, "run-active-rpc", &sess.id, "running", None).await;
    state
        .acp_manager
        .teamwork_run_notifiers
        .lock()
        .await
        .insert(
            "run-active-rpc".to_string(),
            std::sync::Arc::new(tokio::sync::Notify::new()),
        );
    let active_resp = rpc("resume_teamwork_run", json!({ "runId": "run-active-rpc" }))
        .send()
        .await
        .unwrap();
    assert!(active_resp.status().is_success());
    let active_json: Value = active_resp.json().await.unwrap();
    assert_eq!(active_json["id"], "run-active-rpc");
    assert_eq!(active_json["status"], "running");

    // 4. Paused run whose tasks are all completed (interrupted synthesis) -> resumes & completes
    insert_rpc_test_run(
        &state.db,
        "run-synth-rpc",
        &sess.id,
        "paused",
        Some("Interrupted during final synthesis"),
    )
    .await;
    let synth_tasks = helix_core::teamwork::upsert_teamwork_tasks(
        &state.db,
        None,
        "run-synth-rpc".to_string(),
        vec![helix_core::teamwork::UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Build".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&synth_tasks[0].id)
        .execute(&state.db)
        .await
        .unwrap();

    let synth_resp = rpc("resume_teamwork_run", json!({ "runId": "run-synth-rpc" }))
        .send()
        .await
        .unwrap();
    assert!(synth_resp.status().is_success());
    let synth_json: Value = synth_resp.json().await.unwrap();
    assert_eq!(synth_json["status"], "running");
    assert!(synth_json["error"].is_null());

    // Wait for background synthesis loop to complete the run
    let mut final_status = String::new();
    for _ in 0..40 {
        let r = helix_core::teamwork::get_teamwork_run(&state.db, "run-synth-rpc")
            .await
            .unwrap();
        final_status = r.status;
        if final_status == "completed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(final_status, "completed");

    // 5. Orphaned running run with in_progress task -> resumes cleanly
    insert_rpc_test_run(&state.db, "run-orphan-rpc", &sess.id, "running", None).await;
    let orphan_tasks = helix_core::teamwork::upsert_teamwork_tasks(
        &state.db,
        None,
        "run-orphan-rpc".to_string(),
        vec![helix_core::teamwork::UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Orphaned".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&orphan_tasks[0].id)
        .execute(&state.db)
        .await
        .unwrap();

    let orphan_resp = rpc("resume_teamwork_run", json!({ "runId": "run-orphan-rpc" }))
        .send()
        .await
        .unwrap();
    assert!(orphan_resp.status().is_success());
    let orphan_json: Value = orphan_resp.json().await.unwrap();
    assert_eq!(orphan_json["status"], "running");
    assert!(orphan_json["error"].is_null());

    if let Some(tx) = state
        .acp_manager
        .teamwork_cancel_tokens
        .lock()
        .await
        .get("run-orphan-rpc")
    {
        let _ = tx.send(true);
    }
    if let Some(n) = state
        .acp_manager
        .teamwork_run_notifiers
        .lock()
        .await
        .get("run-orphan-rpc")
    {
        n.notify_waiters();
    }
}
