use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::app_control::mcp::{validate_tool_params, AppControlMcpServer};
use helix_core::app_control::{save_app_control_config, AppControlConfig, AppControlManager};
use helix_core::captain::build_captain_system_prompt;
use helix_core::db::{init_memory_db, Db};
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::self_update::{
    normalize_version, reconcile_app_update_jobs, ApplyUpdateResult, BoxFuture, SelfUpdateProvider,
    ServerUpdateInfo, UpdateApplyContext,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const OLD_VERSION: &str = "0.1.148";
const NEW_VERSION: &str = "0.1.149";

struct MockUpdateProvider {
    current_version: Mutex<String>,
    latest_version: Mutex<String>,
    update_available: AtomicBool,
    self_update_supported: AtomicBool,
    target: &'static str,
    notes: Mutex<Option<String>>,
    pub_date: Mutex<Option<String>>,
    fail_check: Mutex<Option<String>>,
    fail_apply: Mutex<Option<String>>,
    block_apply: AtomicBool,
    apply_calls: AtomicUsize,
    check_calls: AtomicUsize,
    apply_started: Arc<tokio::sync::Notify>,
    allow_finish: Arc<tokio::sync::Notify>,
}

impl MockUpdateProvider {
    fn available() -> Arc<Self> {
        Arc::new(Self {
            current_version: Mutex::new(OLD_VERSION.to_string()),
            latest_version: Mutex::new(NEW_VERSION.to_string()),
            update_available: AtomicBool::new(true),
            self_update_supported: AtomicBool::new(true),
            target: "desktop",
            notes: Mutex::new(Some("Test release notes".to_string())),
            pub_date: Mutex::new(Some("2026-12-30T00:00:00Z".to_string())),
            fail_check: Mutex::new(None),
            fail_apply: Mutex::new(None),
            block_apply: AtomicBool::new(false),
            apply_calls: AtomicUsize::new(0),
            check_calls: AtomicUsize::new(0),
            apply_started: Arc::new(tokio::sync::Notify::new()),
            allow_finish: Arc::new(tokio::sync::Notify::new()),
        })
    }

    fn up_to_date() -> Arc<Self> {
        let mock = Self::available();
        *mock.current_version.lock().unwrap() = NEW_VERSION.to_string();
        mock.update_available.store(false, Ordering::SeqCst);
        mock
    }

    fn unsupported() -> Arc<Self> {
        let mock = Self::available();
        mock.self_update_supported.store(false, Ordering::SeqCst);
        mock.update_available.store(false, Ordering::SeqCst);
        mock
    }
}

impl SelfUpdateProvider for MockUpdateProvider {
    fn target_kind(&self) -> &'static str {
        self.target
    }

    fn current_version(&self) -> Option<String> {
        Some(self.current_version.lock().unwrap().clone())
    }

    fn supports_auto_update(&self) -> bool {
        false
    }

    fn installer_mechanism(&self) -> String {
        "mock-updater (test)".to_string()
    }

    fn check(&self) -> BoxFuture<'_, Result<ServerUpdateInfo, String>> {
        self.check_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if let Some(err) = self.fail_check.lock().unwrap().clone() {
                return Err(err);
            }
            let current = self.current_version.lock().unwrap().clone();
            let latest = self.latest_version.lock().unwrap().clone();
            let available = self.update_available.load(Ordering::SeqCst);
            Ok(ServerUpdateInfo {
                current_version: current,
                latest_version: latest,
                update_available: available,
                platform: "windows-x86_64".to_string(),
                download_url: if available {
                    Some("https://example.invalid/Helix_x64-setup.exe".to_string())
                } else {
                    None
                },
                sha256: None,
                notes: self.notes.lock().unwrap().clone(),
                pub_date: self.pub_date.lock().unwrap().clone(),
                self_update_supported: self.self_update_supported.load(Ordering::SeqCst),
                target: Some(self.target.to_string()),
            })
        })
    }

    fn apply(&self, ctx: UpdateApplyContext) -> BoxFuture<'_, Result<ApplyUpdateResult, String>> {
        self.apply_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if self.block_apply.load(Ordering::SeqCst) {
                self.apply_started.notify_one();
                self.allow_finish.notified().await;
            }
            if let Some(err) = self.fail_apply.lock().unwrap().clone() {
                ctx.emit_progress(json!({
                    "stage": "error",
                    "percent": null,
                    "version": NEW_VERSION,
                    "message": err,
                }));
                return Err(err);
            }
            if !self.update_available.load(Ordering::SeqCst) {
                return Err("Helix is already up to date.".to_string());
            }
            for (stage, percent, message) in [
                ("downloading", Some(0_u8), "Downloading Helix update..."),
                ("downloading", Some(50_u8), "Downloading Helix update..."),
                ("verifying", Some(100_u8), "Verifying update signature..."),
                ("installing", Some(100_u8), "Installing Helix update..."),
                ("restarting", Some(100_u8), "Restarting Helix..."),
            ] {
                ctx.emit_progress(json!({
                    "stage": stage,
                    "percent": percent,
                    "version": NEW_VERSION,
                    "message": message,
                }));
            }
            Ok(ApplyUpdateResult {
                updated: true,
                version: NEW_VERSION.to_string(),
                restarting: true,
                message: None,
            })
        })
    }
}

struct UpdateHarness {
    db: Db,
    acp: Arc<AcpSessionManager>,
    manager: Arc<AppControlManager>,
    srv: Arc<AppControlMcpServer>,
}

impl UpdateHarness {
    async fn start(mock: Option<Arc<MockUpdateProvider>>) -> Self {
        Self::start_with_config(mock, true, true).await
    }

    async fn start_with_config(
        mock: Option<Arc<MockUpdateProvider>>,
        enabled: bool,
        workspace_actions_enabled: bool,
    ) -> Self {
        let db = init_memory_db().await.expect("init db");
        save_app_control_config(
            &db,
            AppControlConfig {
                enabled,
                workspace_actions_enabled,
            },
        )
        .await
        .expect("save app control config");

        let acp = Arc::new(AcpSessionManager::default());
        let manager = Arc::new(AppControlManager::with_timeout(Duration::from_secs(5)));
        manager.set_update_idle_poll_interval(Duration::from_millis(30));
        manager.set_update_apply_timeout(Duration::from_secs(5));
        if let Some(ref mock) = mock {
            let provider: Arc<dyn SelfUpdateProvider> = mock.clone();
            manager.set_update_provider(provider).await;
        }

        let srv = AppControlMcpServer::start_with_acp(
            db.clone(),
            Arc::clone(&manager),
            Arc::downgrade(&acp),
            None,
        )
        .await
        .expect("start mcp with acp");

        Self {
            db,
            acp,
            manager,
            srv,
        }
    }

    async fn call_tool(&self, session_id: Option<&str>, name: &str, args: Value) -> Value {
        post_mcp(
            self.srv.port,
            self.srv.bearer_token(),
            session_id,
            json!({
                "jsonrpc": "2.0",
                "id": 100,
                "method": "tools/call",
                "params": {
                    "name": name,
                    "arguments": args
                }
            }),
        )
        .await
    }

    async fn list_tools(&self, session_id: Option<&str>) -> Vec<Value> {
        let resp = post_mcp(
            self.srv.port,
            self.srv.bearer_token(),
            session_id,
            json!({ "jsonrpc": "2.0", "id": 101, "method": "tools/list", "params": {} }),
        )
        .await;
        resp["result"]["tools"]
            .as_array()
            .expect("tools array")
            .clone()
    }

    async fn job_count(&self) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM app_update_jobs")
            .fetch_one(&self.db)
            .await
            .unwrap()
    }

    async fn add_project(&self, id: &str) {
        sqlx::query("INSERT INTO projects (id, name) VALUES (?, ?)")
            .bind(id)
            .bind(format!("Project {id}"))
            .execute(&self.db)
            .await
            .unwrap();
    }

    async fn add_session(&self, id: &str, title: &str, kind: &str) {
        sqlx::query("INSERT INTO sessions (id, project_id, title, session_kind) VALUES (?, NULL, ?, ?)")
            .bind(id)
            .bind(title)
            .bind(kind)
            .execute(&self.db)
            .await
            .unwrap();
    }

    fn start_active_turn(&self, session_id: &str) {
        let entry = ActiveTurnEntry {
            turn_id: 1,
            started_at_ms: 0,
            streaming_text: Arc::new(Mutex::new(String::new())),
            streaming_thought: Arc::new(Mutex::new(String::new())),
            tool_calls: Arc::new(Mutex::new(Vec::new())),
            plan: Arc::new(Mutex::new(Vec::new())),
            subagents: Arc::new(Mutex::new(Vec::new())),
            compactions: Arc::new(Mutex::new(Vec::new())),
        };
        self.acp
            .active_turns
            .lock()
            .unwrap()
            .insert(session_id.to_string(), entry);
    }

    fn clear_active_turns(&self) {
        self.acp.active_turns.lock().unwrap().clear();
    }

    async fn add_teamwork_run(&self, run_id: &str, session_id: &str, goal: &str) {
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
             VALUES (?, ?, ?, 'running', ?, ?)",
        )
        .bind(run_id)
        .bind(session_id)
        .bind(goal)
        .bind(&now)
        .bind(&now)
        .execute(&self.db)
        .await
        .unwrap();
    }

    async fn add_running_task(&self, task_id: &str, project_id: &str, title: &str) {
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO queued_tasks (id, project_id, title, prompt, status, created_at, updated_at)
             VALUES (?, ?, ?, 'do it', 'running', ?, ?)",
        )
        .bind(task_id)
        .bind(project_id)
        .bind(title)
        .bind(&now)
        .bind(&now)
        .execute(&self.db)
        .await
        .unwrap();
    }
}

async fn post_mcp(port: u16, token: &str, session_id: Option<&str>, body: Value) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let target = match session_id {
        Some(sid) => format!("/mcp?session_id={}", sid),
        None => "/mcp".to_string(),
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        port,
        token,
        body_str.len(),
        body_str
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8(resp).unwrap();
    let (_, json_body) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(json_body).expect("valid json-rpc response")
}

fn parse_ok(resp: &Value) -> Value {
    assert!(
        resp["result"].get("isError").is_none(),
        "expected tool success, got: {resp}"
    );
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    let payload: Value = serde_json::from_str(text).expect("tool json");
    assert_eq!(payload["ok"], true, "expected ok payload, got {payload}");
    payload["data"].clone()
}

fn parse_error(resp: &Value) -> Value {
    assert_eq!(
        resp["result"]["isError"], true,
        "expected tool error, got: {resp}"
    );
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("error json")
}

#[tokio::test]
async fn check_for_update_reports_info_without_side_effects() {
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;

    let data = parse_ok(&h.call_tool(None, "app_check_for_update", json!({})).await);
    assert_eq!(data["currentVersion"], OLD_VERSION);
    assert_eq!(data["latestVersion"], NEW_VERSION);
    assert_eq!(data["updateAvailable"], true);
    assert_eq!(data["selfUpdateSupported"], true);
    assert_eq!(data["target"], "desktop");
    assert_eq!(data["platform"], "windows-x86_64");
    assert_eq!(data["installerMechanism"], "mock-updater (test)");
    assert_eq!(data["releaseNotes"], "Test release notes");
    assert_eq!(data["releaseDate"], "2026-12-30T00:00:00Z");

    assert_eq!(mock.check_calls.load(Ordering::SeqCst), 1);
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0, "check must not create job rows");
}

#[tokio::test]
async fn check_and_install_report_unsupported_without_provider_or_capability() {
    // No provider registered at all (dev build / unsupported host).
    let h = UpdateHarness::start(None).await;
    let err = parse_error(&h.call_tool(None, "app_check_for_update", json!({})).await);
    assert_eq!(err["error"]["code"], "SELF_UPDATE_UNSUPPORTED");
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "SELF_UPDATE_UNSUPPORTED");
    assert_eq!(h.job_count().await, 0);

    // Provider present but reports self-update disabled (e.g. dev build).
    let mock = MockUpdateProvider::unsupported();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;
    let data = parse_ok(&h.call_tool(None, "app_check_for_update", json!({})).await);
    assert_eq!(data["selfUpdateSupported"], false);
    assert_eq!(data["updateAvailable"], false);

    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "SELF_UPDATE_UNSUPPORTED");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0);

    // Up-to-date host: check reports no update; dry run is informational; confirmed
    // install returns ALREADY_UP_TO_DATE without creating a job or calling apply.
    let up_mock = MockUpdateProvider::up_to_date();
    let h = UpdateHarness::start(Some(Arc::clone(&up_mock))).await;
    let check = parse_ok(&h.call_tool(None, "app_check_for_update", json!({})).await);
    assert_eq!(check["updateAvailable"], false);
    assert_eq!(check["selfUpdateSupported"], true);
    assert_eq!(check["currentVersion"], NEW_VERSION);
    assert_eq!(check["latestVersion"], NEW_VERSION);
    let dry = parse_ok(&h.call_tool(None, "app_install_update_and_restart", json!({})).await);
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["status"], "up_to_date");
    assert_eq!(dry["updateAvailable"], false);
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "ALREADY_UP_TO_DATE");
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true, "version": "0.9.9" }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "VERSION_MISMATCH");
    assert_eq!(up_mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0);
}

#[tokio::test]
async fn install_defaults_to_dry_run_and_lists_active_work() {
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;

    // Dry run with no active work: omitted confirm must not download/install.
    let data = parse_ok(
        &h.call_tool(None, "app_install_update_and_restart", json!({}))
            .await,
    );
    assert_eq!(data["dryRun"], true);
    assert_eq!(data["status"], "dry_run");
    assert_eq!(data["confirmed"], false);
    assert_eq!(data["updateAvailable"], true);
    assert_eq!(data["currentVersion"], OLD_VERSION);
    assert_eq!(data["targetVersion"], NEW_VERSION);
    assert_eq!(data["plan"]["runningVersion"], OLD_VERSION);
    assert_eq!(data["plan"]["targetVersion"], NEW_VERSION);
    assert_eq!(data["plan"]["target"], "desktop");
    assert_eq!(data["plan"]["installerMechanism"], "mock-updater (test)");
    assert_eq!(data["plan"]["wouldInterruptActiveWork"], false);
    assert_eq!(data["plan"]["wouldBlock"], false);
    assert_eq!(data["activeWork"]["runningSessions"], json!([]));
    assert_eq!(data["wouldBlock"], false);
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0, "dry run must not persist a job");

    // Add running session + Teamwork run + running task, then dry run again.
    h.add_project("proj-1").await;
    h.add_session("sess-run", "Active workstream", "standard").await;
    h.add_session("sess-tw", "Teamwork session", "standard").await;
    h.start_active_turn("sess-run");
    h.add_teamwork_run("tw-run-1", "sess-tw", "Ship the release").await;
    h.add_running_task("task-1", "proj-1", "Run tests").await;

    let data = parse_ok(&h.call_tool(None, "app_install_update_and_restart", json!({})).await);
    assert_eq!(data["dryRun"], true);
    assert_eq!(data["plan"]["wouldInterruptActiveWork"], true);
    assert_eq!(data["plan"]["wouldBlock"], true);
    assert_eq!(data["wouldBlock"], true);
    assert_eq!(data["plan"]["requiresForce"], true);
    let active = &data["activeWork"];
    assert_eq!(active["runningSessions"].as_array().unwrap().len(), 1);
    assert_eq!(active["runningSessions"][0]["id"], "sess-run");
    assert_eq!(active["runningSessions"][0]["title"], "Active workstream");
    assert_eq!(active["teamworkRuns"].as_array().unwrap().len(), 1);
    assert_eq!(active["teamworkRuns"][0]["id"], "tw-run-1");
    assert_eq!(active["teamworkRuns"][0]["title"], "Ship the release");
    assert_eq!(active["queuedTasks"].as_array().unwrap().len(), 1);
    assert_eq!(active["queuedTasks"][0]["id"], "task-1");
    assert!(
        data["plan"]["warning"]
            .as_str()
            .unwrap_or("")
            .contains("Active work would be interrupted")
    );
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0);
}

#[tokio::test]
async fn install_requires_confirm_rejects_version_mismatch_and_reports_old_to_new() {
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;

    // Explicit confirm:false stays a dry run.
    let data = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": false }),
        )
        .await,
    );
    assert_eq!(data["dryRun"], true);
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);

    // Mismatched version is rejected before creating a job.
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true, "version": "0.9.9" }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "VERSION_MISMATCH");
    assert!(err["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("0.9.9"));
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0);

    // Matching version (with leading v) installs and persists the job + log.
    let data = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true, "version": "v0.1.149" }),
        )
        .await,
    );
    assert_eq!(data["dryRun"], false);
    assert_eq!(data["confirmed"], true);
    assert_eq!(data["status"], "restarting");
    assert_eq!(data["previousVersion"], OLD_VERSION);
    assert_eq!(data["newVersion"], NEW_VERSION);
    assert_eq!(data["relaunchOutcome"], "requested");
    assert_eq!(data["target"], "desktop");
    assert_eq!(data["mechanism"], "mock-updater (test)");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 1);

    let job_id = data["jobId"].as_str().expect("jobId").to_string();
    assert_eq!(h.job_count().await, 1);

    // Log is persisted, ordered, and covers download → verify → install → restart.
    let log = data["log"].as_array().expect("log array");
    let stages: Vec<&str> = log
        .iter()
        .map(|e| e["stage"].as_str().unwrap_or(""))
        .collect();
    for expected in [
        "plan",
        "running",
        "downloading",
        "verifying",
        "installing",
        "restarting",
    ] {
        assert!(
            stages.contains(&expected),
            "missing stage {expected} in log: {stages:?}"
        );
    }
    let seqs: Vec<i64> = log.iter().map(|e| e["seq"].as_i64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]), "log seq must increase: {seqs:?}");

    // Same-process job is not reconciled away while the process is alive.
    let job_data = parse_ok(&h.call_tool(None, "app_get_update_job", json!({})).await);
    assert_eq!(job_data["found"], true);
    assert_eq!(job_data["job"]["id"], job_id);
    assert_eq!(job_data["job"]["status"], "restarting");

    // A second install while this process owns an active job is refused.
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "UPDATE_IN_PROGRESS");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn install_refuses_active_work_unless_forced_or_wait_for_idle() {
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;
    h.add_project("proj-1").await;
    h.add_session("sess-run", "Active workstream", "standard").await;
    h.start_active_turn("sess-run");

    // Refuses without force/waitForIdle and includes active work details.
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "ACTIVE_WORK");
    assert!(err["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("force:true"));
    assert_eq!(err["error"]["details"]["activeWork"]["runningSessions"][0]["id"], "sess-run");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.job_count().await, 0);

    // force:true proceeds and logs the warning.
    let data = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true, "force": true }),
        )
        .await,
    );
    assert_eq!(data["status"], "restarting");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 1);
    assert!(data["log"].as_array().unwrap().iter().any(|e| {
        e["level"] == "warning"
            && e["message"]
                .as_str()
                .unwrap_or("")
                .contains("force=true")
    }));

    // waitForIdle: queues the job, waits, then installs once active work drains.
    let mock2 = MockUpdateProvider::available();
    let h2 = UpdateHarness::start(Some(Arc::clone(&mock2))).await;
    h2.add_session("sess-run", "Active workstream", "standard").await;
    h2.start_active_turn("sess-run");

    let data = parse_ok(
        &h2.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true, "waitForIdle": true }),
        )
        .await,
    );
    assert_eq!(data["dryRun"], false);
    assert_eq!(data["status"], "waiting_for_idle");
    assert_eq!(mock2.apply_calls.load(Ordering::SeqCst), 0);
    assert!(data["message"]
        .as_str()
        .unwrap_or("")
        .contains("waiting for active work"));

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(mock2.apply_calls.load(Ordering::SeqCst), 0);
    let waiting = parse_ok(&h2.call_tool(None, "app_get_update_job", json!({})).await);
    assert_eq!(waiting["job"]["status"], "waiting_for_idle");

    // Active work drains -> background waiter installs automatically.
    h2.clear_active_turns();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let job = parse_ok(&h2.call_tool(None, "app_get_update_job", json!({})).await);
        if job["job"]["status"] == "restarting" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "waitForIdle job did not install after active work drained: {job}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(mock2.apply_calls.load(Ordering::SeqCst), 1);
    let done = parse_ok(&h2.call_tool(None, "app_get_update_job", json!({})).await);
    let stages: Vec<&str> = done["log"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["stage"].as_str().unwrap_or(""))
        .collect();
    assert!(stages.contains(&"waiting_for_idle"));
    assert!(stages.contains(&"downloading"));
    assert!(stages.contains(&"restarting"));
}

#[tokio::test]
async fn update_failures_mark_job_failed_and_keep_db_consistent() {
    // Provider check failure creates no job.
    let mock = MockUpdateProvider::available();
    *mock.fail_check.lock().unwrap() = Some("network unreachable".to_string());
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;
    let err = parse_error(&h.call_tool(None, "app_check_for_update", json!({})).await);
    assert_eq!(err["error"]["code"], "UPDATE_CHECK_FAILED");
    assert!(err["error"]["message"].as_str().unwrap_or("").contains("network unreachable"));
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "UPDATE_CHECK_FAILED");
    assert_eq!(h.job_count().await, 0);

    // Provider apply failure (e.g. checksum mismatch / installer error) persists failed job.
    *mock.fail_check.lock().unwrap() = None;
    *mock.fail_apply.lock().unwrap() =
        Some("SHA-256 checksum mismatch: expected aaa, got bbb".to_string());
    let err = parse_error(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "UPDATE_FAILED");
    assert!(err["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("checksum mismatch"));
    let job_id = err["error"]["details"]["jobId"].as_str().expect("jobId").to_string();
    assert_eq!(err["error"]["details"]["job"]["status"], "failed");
    assert_eq!(
        err["error"]["details"]["job"]["error"],
        "SHA-256 checksum mismatch: expected aaa, got bbb"
    );
    assert!(err["error"]["details"]["log"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["level"] == "error"));

    let row: (String, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT status, error, finished_at FROM app_update_jobs WHERE id = ?",
    )
    .bind(&job_id)
    .fetch_one(&h.db)
    .await
    .unwrap();
    assert_eq!(row.0, "failed");
    assert_eq!(row.1.as_deref(), Some("SHA-256 checksum mismatch: expected aaa, got bbb"));
    assert!(row.2.is_some(), "failed job must have finished_at");

    // Failure leaves no in-flight lock: a retry after the provider recovers succeeds.
    *mock.fail_apply.lock().unwrap() = None;
    let retry = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(retry["status"], "restarting");
    assert_eq!(mock.apply_calls.load(Ordering::SeqCst), 2);

    // Apply timeout fails cleanly (blocks until timeout, no hanging job).
    let slow_mock = MockUpdateProvider::available();
    slow_mock.block_apply.store(true, Ordering::SeqCst);
    let h2 = UpdateHarness::start(Some(Arc::clone(&slow_mock))).await;
    h2.manager.set_update_apply_timeout(Duration::from_millis(60));
    let err = parse_error(
        &h2.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(err["error"]["code"], "UPDATE_FAILED");
    assert!(err["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("timed out"));
    assert_eq!(err["error"]["details"]["job"]["status"], "failed");
    assert_eq!(
        err["error"]["details"]["job"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("timed out"),
        true
    );
}

#[tokio::test]
async fn persisted_job_reconciles_after_simulated_restart() {
    // Successful install -> status restarting.
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;
    let data = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    let job_id = data["jobId"].as_str().unwrap().to_string();
    assert_eq!(data["status"], "restarting");

    // Simulate relaunch into the new version: startup reconciliation completes the job.
    let reconciled = reconcile_app_update_jobs(&h.db, NEW_VERSION)
        .await
        .expect("reconcile");
    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].id, job_id);
    assert_eq!(reconciled[0].status, "completed");
    assert_eq!(reconciled[0].previous_version.as_deref(), Some(OLD_VERSION));
    assert_eq!(reconciled[0].new_version.as_deref(), Some(NEW_VERSION));
    assert_eq!(reconciled[0].relaunch_outcome.as_deref(), Some("verified"));
    assert!(reconciled[0].finished_at.is_some());

    // Queryable by id and by default after restart.
    let by_id = parse_ok(
        &h.call_tool(None, "app_get_update_job", json!({ "jobId": job_id }))
            .await,
    );
    assert_eq!(by_id["found"], true);
    assert_eq!(by_id["job"]["status"], "completed");
    assert_eq!(by_id["job"]["previousVersion"], OLD_VERSION);
    assert_eq!(by_id["job"]["newVersion"], NEW_VERSION);
    assert_eq!(by_id["job"]["relaunchOutcome"], "verified");
    let completed_entry = by_id["log"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["stage"] == "completed")
        .expect("completed log entry");
    let message = completed_entry["message"].as_str().unwrap_or("");
    assert!(
        message.contains(OLD_VERSION) && message.contains(NEW_VERSION),
        "expected old → new message, got: {message}"
    );

    let by_default = parse_ok(&h.call_tool(None, "app_get_update_job", json!({})).await);
    assert_eq!(by_default["job"]["id"], job_id);

    let no_log = parse_ok(
        &h.call_tool(
            None,
            "app_get_update_job",
            json!({ "jobId": job_id, "includeLog": false }),
        )
        .await,
    );
    assert_eq!(no_log["log"], json!([]));

    let missing = parse_error(
        &h.call_tool(None, "app_get_update_job", json!({ "jobId": "nope" })).await,
    );
    assert_eq!(missing["error"]["code"], "NOT_FOUND");

    let none = UpdateHarness::start(Some(MockUpdateProvider::available())).await;
    let empty = parse_ok(&none.call_tool(None, "app_get_update_job", json!({})).await);
    assert_eq!(empty["found"], false);
    assert_eq!(empty["job"], Value::Null);

    // Version unchanged after restart: job is interrupted with actionable error.
    let mock2 = MockUpdateProvider::available();
    let h2 = UpdateHarness::start(Some(Arc::clone(&mock2))).await;
    let data = parse_ok(
        &h2.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    let job_id2 = data["jobId"].as_str().unwrap().to_string();
    let reconciled = reconcile_app_update_jobs(&h2.db, OLD_VERSION)
        .await
        .expect("reconcile unchanged");
    assert_eq!(reconciled[0].status, "interrupted");
    assert_eq!(
        reconciled[0].relaunch_outcome.as_deref(),
        Some("version-unchanged")
    );
    assert!(reconciled[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("still running"));
    let log = helix_core::self_update::list_app_update_job_logs(&h2.db, &job_id2)
        .await
        .unwrap();
    assert!(log.iter().any(|e| e.stage == "error"));
}

#[tokio::test]
async fn restart_watchdog_marks_unrestarted_job_interrupted() {
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start(Some(Arc::clone(&mock))).await;
    h.manager
        .set_update_restart_verify_grace(Duration::from_millis(80));
    let data = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(data["status"], "restarting");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let job = parse_ok(&h.call_tool(None, "app_get_update_job", json!({})).await);
        if job["job"]["status"] == "interrupted" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "restart watchdog did not fire: {job}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let job = parse_ok(&h.call_tool(None, "app_get_update_job", json!({})).await);
    assert_eq!(job["job"]["relaunchOutcome"], "version-unchanged");
    assert!(job["job"]["error"]
        .as_str()
        .unwrap_or("")
        .contains("still running"));
    assert!(job["log"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["stage"] == "error"));

    // Interrupted job is not active, so a retry is allowed.
    let retry = parse_ok(
        &h.call_tool(
            None,
            "app_install_update_and_restart",
            json!({ "confirm": true }),
        )
        .await,
    );
    assert_eq!(retry["status"], "restarting");
}

#[tokio::test]
async fn tool_params_and_captain_exposure_and_prompt_guidance() {
    // Parameter validation.
    for valid in [
        json!({}),
        json!({ "confirm": true }),
        json!({ "confirm": true, "version": "0.1.149" }),
        json!({ "confirm": true, "force": true }),
        json!({ "confirm": true, "waitForIdle": true }),
    ] {
        assert!(
            validate_tool_params("app_install_update_and_restart", &valid).is_ok(),
            "expected valid params for {valid}"
        );
    }
    for invalid in [
        json!({ "extra": true }),
        json!({ "confirm": true, "force": true, "waitForIdle": true }),
        json!({ "confirm": true, "version": "" }),
        json!({ "confirm": true, "version": "not a version!" }),
        json!({ "confirm": "yes" }),
    ] {
        assert_eq!(
            validate_tool_params("app_install_update_and_restart", &invalid)
                .unwrap_err()
                .code,
            "INVALID_PARAMS",
            "expected INVALID_PARAMS for {invalid}"
        );
    }
    assert!(validate_tool_params("app_check_for_update", &json!({})).is_ok());
    assert_eq!(
        validate_tool_params("app_check_for_update", &json!({ "x": 1 }))
            .unwrap_err()
            .code,
        "INVALID_PARAMS"
    );
    assert!(validate_tool_params("app_get_update_job", &json!({})).is_ok());
    assert!(validate_tool_params("app_get_update_job", &json!({ "jobId": "j1", "includeLog": false })).is_ok());
    assert_eq!(
        validate_tool_params("app_get_update_job", &json!({ "bogus": true }))
            .unwrap_err()
            .code,
        "INVALID_PARAMS"
    );

    // Captain sessions get workspace tools even when global App Control is off.
    let mock = MockUpdateProvider::available();
    let h = UpdateHarness::start_with_config(Some(Arc::clone(&mock)), false, false).await;
    h.add_session("captain-1", "Captain", SESSION_KIND_CAPTAIN).await;

    let tools = h.list_tools(Some("captain-1")).await;
    let names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().unwrap_or(""))
        .collect();
    for expected in [
        "app_check_for_update",
        "app_install_update_and_restart",
        "app_get_update_job",
    ] {
        assert!(names.contains(&expected), "Captain missing tool {expected}: {names:?}");
    }

    let check = parse_ok(
        &h.call_tool(Some("captain-1"), "app_check_for_update", json!({}))
            .await,
    );
    assert_eq!(check["updateAvailable"], true);

    // Non-Captain calls remain blocked while App Control/workspace actions are disabled.
    let blocked = parse_error(
        &h.call_tool(None, "app_check_for_update", json!({})).await,
    );
    assert_eq!(blocked["error"]["code"], "APP_CONTROL_DISABLED");

    // Definitions exist in the workspace tool registry with the documented schema.
    let defs = helix_core::app_control::mcp::app_control_workspace_tool_definitions();
    let defs = defs.as_array().unwrap();
    let install = defs
        .iter()
        .find(|t| t["name"] == "app_install_update_and_restart")
        .expect("install tool definition");
    let props = install["inputSchema"]["properties"].as_object().unwrap();
    for key in ["confirm", "version", "force", "waitForIdle"] {
        assert!(props.contains_key(key), "install schema missing {key}");
    }
    assert!(defs.iter().any(|t| t["name"] == "app_check_for_update"));
    assert!(defs.iter().any(|t| t["name"] == "app_get_update_job"));
    assert!(helix_core::app_control::mcp::WORKSPACE_TOOL_NAMES.contains(&"app_check_for_update"));
    assert!(helix_core::app_control::mcp::WORKSPACE_TOOL_NAMES
        .contains(&"app_install_update_and_restart"));
    assert!(helix_core::app_control::mcp::WORKSPACE_TOOL_NAMES.contains(&"app_get_update_job"));

    // Captain system prompt documents the update tools + dry-run/confirmation flow.
    let captain_session = service::create_session_with_worker_and_kind(
        &h.db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain session");
    let prompt = build_captain_system_prompt(&captain_session, None);
    for needle in [
        "app_check_for_update",
        "app_install_update_and_restart",
        "app_get_update_job",
        "confirm: false",
        "waitForIdle: true",
    ] {
        assert!(
            prompt.contains(needle),
            "Captain prompt missing self-update guidance: {needle}"
        );
    }
}

#[test]
fn version_normalization_strips_leading_v() {
    assert_eq!(normalize_version("v0.1.149"), "0.1.149");
    assert_eq!(normalize_version(" V0.1.149 "), "0.1.149");
    assert_eq!(normalize_version("0.1.149"), "0.1.149");
}
