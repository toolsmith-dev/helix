use std::path::PathBuf;
use std::sync::Arc;

use helix_core::db::init_db_at;
use helix_core::secrets::SecretStore;
use helix_core::service::AcpSessionManager;
use helix_server::{
    bind_listener_and_record_runtime, build_router, display_server_base_url,
    generate_local_admin_token, read_runtime_info, render_qr_unicode, resolve_static_dir,
    service_mgr, updater, ServerState, LOCAL_ADMIN_HEADER,
};

fn arg_or_env(flag: &str, env_key: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    for i in 0..args.len() {
        if args[i] == flag {
            if let Some(val) = args.get(i + 1) {
                return Some(val.clone());
            }
        }
    }
    std::env::var(env_key).ok()
}

fn resolve_standard_data_dir() -> Option<PathBuf> {
    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("helix-server"));
        }
        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(home).join(".local").join("share").join("helix-server"));
        }
    }
    #[cfg(windows)]
    {
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(local_app).join("helix-server"));
        }
    }
    None
}

fn resolve_default_db_path() -> PathBuf {
    let cwd_db = PathBuf::from("helix-server.db");
    if cwd_db.exists() {
        return cwd_db;
    }
    if let Some(dir) = resolve_standard_data_dir() {
        return dir.join("helix-server.db");
    }
    cwd_db
}

fn has_flag(flags: &[&str]) -> bool {
    std::env::args().skip(1).any(|a| flags.iter().any(|f| a == *f))
}

fn resolve_data_dir_from_db(db_path: &std::path::Path) -> PathBuf {
    db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

async fn run_pair_cli(args: &[String]) -> Result<(), String> {
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!(
            "Generate a fresh one-time pairing code & QR code from a running helix-server\n\n\
             Usage: helix-server pair [OPTIONS]\n\n\
             Options:\n  \
               --url <URL>     Override public base URL (e.g. http://my-tailscale-host:7878)\n  \
               --port <PORT>   Override local server port\n  \
               --db <PATH>     Override SQLite database path (env: HELIX_DB)\n  \
               -h, --help      Print help"
        );
        return Ok(());
    }

    let db_override = args
        .windows(2)
        .find(|w| w[0] == "--db")
        .map(|w| PathBuf::from(&w[1]))
        .or_else(|| std::env::var("HELIX_DB").ok().map(PathBuf::from));

    let runtime = if let Some(db_path) = db_override {
        let data_dir = resolve_data_dir_from_db(&db_path);
        read_runtime_info(&data_dir)?
    } else {
        // Prefer standard user data dir (where background services write runtime.json),
        // falling back to current working directory for manual `./helix-server` runs.
        let mut candidates = Vec::new();
        if let Some(std_dir) = resolve_standard_data_dir() {
            candidates.push(std_dir);
        }
        if let Ok(cwd) = std::env::current_dir() {
            if !candidates.contains(&cwd) {
                candidates.push(cwd);
            }
        }
        let mut found = None;
        let mut last_err = None;
        for dir in candidates {
            match read_runtime_info(&dir) {
                Ok(info) => {
                    found = Some(info);
                    break;
                }
                Err(err) => {
                    if last_err.is_none() {
                        last_err = Some(err);
                    }
                }
            }
        }
        match found {
            Some(info) => info,
            None => {
                return Err(last_err.unwrap_or_else(|| {
                    "Could not locate running helix-server runtime.json. Is helix-server running?"
                        .to_string()
                }));
            }
        }
    };

    let port = args
        .windows(2)
        .find(|w| w[0] == "--port")
        .and_then(|w| w[1].parse::<u16>().ok())
        .unwrap_or(runtime.port);
    let base_url = args
        .windows(2)
        .find(|w| w[0] == "--url")
        .map(|w| w[1].trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| display_server_base_url(&runtime.host, port));

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;

    let resp = client
        .post(format!("http://127.0.0.1:{port}/api/auth/pairing-code"))
        .header(LOCAL_ADMIN_HEADER, &runtime.token)
        .json(&serde_json::json!({ "baseUrl": base_url }))
        .send()
        .await
        .map_err(|e| {
            format!(
                "Could not reach helix-server on http://127.0.0.1:{port} ({e}). \
                 Check `helix-server service status`."
            )
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Server returned HTTP {status}: {body}"));
    }

    let payload: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("failed to parse pairing response: {e}"))?;
    let code = payload["code"]
        .as_str()
        .ok_or_else(|| "pairing response missing code".to_string())?;
    let pairing_url = payload["pairingUrl"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("{base_url}/?pair={code}"));
    let expires_at = payload["expiresAt"].as_str().unwrap_or("");

    println!("============================================================");
    println!("Helix Server Pairing");
    println!("Server URL:    {}", base_url);
    if !expires_at.is_empty() {
        println!("Pairing code:  {}  (expires {})", code, expires_at);
    } else {
        println!("Pairing code:  {}", code);
    }
    println!("Pairing URL:   {}", pairing_url);
    if let Ok(qr) = render_qr_unicode(&pairing_url) {
        println!("\n{}", qr);
    }
    println!("How to connect:");
    println!("  • Browser / Phone:  Open the Pairing URL above or scan the QR code");
    println!("  • Helix Desktop:    Backends & Paired Devices -> Pair a remote Helix server");
    println!("                      Server URL: {}  |  Code: {}", base_url, code);
    println!("============================================================");
    Ok(())
}

#[tokio::main]
async fn main() {
    updater::cleanup_stale_old_binary();

    if helix_core::acp::auth_flow::maybe_run_browser_helper() {
        return;
    }
    if let Some(url) = helix_core::mcp_proxy::parse_stdio_proxy_arg() {
        let _ = helix_core::mcp_proxy::run_stdio_proxy_stdio(&url).await;
        return;
    }

    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(first) = raw_args.first().map(String::as_str) {
        if first == "service" {
            if let Err(err) = service_mgr::run_service_cli(&raw_args[1..]) {
                eprintln!("Error: {err}");
                std::process::exit(1);
            }
            return;
        }
        if first == "update" {
            if let Err(err) = updater::run_update_cli(&raw_args[1..]).await {
                eprintln!("Error: {err}");
                std::process::exit(1);
            }
            return;
        }
        if first == "pair" {
            if let Err(err) = run_pair_cli(&raw_args[1..]).await {
                eprintln!("Error: {err}");
                std::process::exit(1);
            }
            return;
        }
    }

    if has_flag(&["-h", "--help"]) {
        println!(
            "Helix ACP Server v{}\n\n\
             Usage:\n  \
               helix-server [OPTIONS]\n  \
               helix-server pair [--url <BASE_URL>]\n  \
               helix-server service <install|uninstall|status|restart|logs> [OPTIONS]\n  \
               helix-server update [--check]\n\n\
             Options:\n  \
               --host <ADDR>        Bind address (env: HELIX_HOST, default: 127.0.0.1)\n  \
               --port <PORT>        HTTP & WebSocket port (env: HELIX_PORT, default: 7878)\n  \
               --db <PATH>          SQLite database path (env: HELIX_DB, default: helix-server.db)\n  \
               --static-dir <DIR>   Web UI dist directory (env: HELIX_STATIC_DIR, auto-detects ./dist)\n  \
               --auto-update        Automatically install updates when idle (env: HELIX_AUTO_UPDATE=1)\n  \
               -V, --version        Print version\n  \
               -h, --help           Print help",
            env!("CARGO_PKG_VERSION")
        );
        return;
    }
    if has_flag(&["-V", "--version"]) {
        println!("helix-server {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let host = arg_or_env("--host", "HELIX_HOST").unwrap_or_else(|| "127.0.0.1".to_string());
    let port: u16 = arg_or_env("--port", "HELIX_PORT")
        .and_then(|p| p.parse().ok())
        .unwrap_or(7878);
    let db_path = arg_or_env("--db", "HELIX_DB")
        .map(PathBuf::from)
        .unwrap_or_else(resolve_default_db_path);
    let explicit_static_dir = arg_or_env("--static-dir", "HELIX_STATIC_DIR").map(PathBuf::from);
    let current_exe = std::env::current_exe().ok();
    let current_dir = std::env::current_dir().ok();
    let static_dir = resolve_static_dir(
        explicit_static_dir,
        current_exe.as_deref(),
        current_dir.as_deref(),
    );

    let db = init_db_at(&db_path)
        .await
        .expect("failed to initialize helix-server SQLite database");
    if let Err(e) =
        helix_core::teamwork::engine::reconcile_interrupted_teamwork_runs(&db, None).await
    {
        eprintln!(
            "[helix-server] Warning: failed to reconcile interrupted teamwork runs: {}",
            e
        );
    }
    if let Err(e) = helix_core::recovery::reconcile_interrupted_sessions(&db, None).await {
        eprintln!(
            "[helix-server] Warning: failed to reconcile interrupted sessions: {}",
            e
        );
    }

    if let Ok(worker_token) = std::env::var("HELIX_WORKER_TOKEN") {
        let trimmed = worker_token.trim();
        if !trimmed.is_empty() {
            let worker_device_id = std::env::var("HELIX_WORKER_DEVICE_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "helix-ephemeral-coordinator".to_string());
            let worker_scopes = std::env::var("HELIX_WORKER_SCOPES")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| helix_core::auth::SCOPE_RPC_FULL.to_string());
            helix_core::auth::seed_preauthorized_device_with_scopes(
                &db,
                &worker_device_id,
                "Helix Ephemeral Coordinator",
                trimmed,
                &worker_scopes,
            )
            .await
            .expect("failed to seed ephemeral worker auth token");
        }
    }
    let environment_id = helix_core::worker_nodes::get_or_create_environment_id(&db)
        .await
        .expect("failed to initialize server environment_id");
    let secret_store = SecretStore::init(db_path.parent())
        .expect("failed to initialize helix-server secret store");
    let secret_backend = secret_store.info().backend;
    let data_dir = resolve_data_dir_from_db(&db_path);
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(secret_store),
        data_dir.clone(),
    ));
    helix_core::service::load_captain_loop_guard_settings(&db, &acp_manager).await;
    acp_manager.start_idle_reaper();
    helix_core::storage::spawn_auto_retention_task(db.clone(), acp_manager.clone());
    tokio::task::spawn_blocking(|| {
        let _ = helix_core::acp::discovery::enriched_search_dirs();
    });
    let cli_auto_update = has_flag(&["--auto-update"])
        || matches!(
            std::env::var("HELIX_AUTO_UPDATE").ok().as_deref(),
            Some("1" | "true" | "yes" | "on")
        );
    let local_admin_token = generate_local_admin_token();
    let (restart_tx, restart_rx) = tokio::sync::oneshot::channel::<()>();
    let state = ServerState::with_standalone_options(
        db.clone(),
        acp_manager.clone(),
        static_dir.clone(),
        None,
        Some(restart_tx),
        Some(local_admin_token.clone()),
    );
    if let Err(err) =
        helix_core::self_update::reconcile_app_update_jobs(&db, env!("CARGO_PKG_VERSION")).await
    {
        eprintln!(
            "[helix-server] Warning: failed to reconcile pending update jobs: {err}"
        );
    }
    if !cfg!(debug_assertions) && state.is_self_update_supported() {
        acp_manager
            .app_control
            .set_update_provider(Arc::new(updater::ServerSelfUpdateProvider::new(
                None,
                static_dir.clone(),
                state.restart_tx.clone(),
                state.is_self_update_supported(),
            )))
            .await;
    }
    updater::spawn_auto_update_task(
        db.clone(),
        acp_manager.clone(),
        state.event_sink.clone(),
        state.restart_tx.clone(),
        static_dir.clone(),
        cli_auto_update,
    );
    helix_core::automations::spawn_automation_scheduler(
        db.clone(),
        acp_manager.clone(),
        Some(state.event_sink.clone()),
    );
    helix_core::task_queue::spawn_task_queue_runner(
        db.clone(),
        acp_manager.clone(),
        Some(state.event_sink.clone()),
    );
    helix_core::notifications::spawn_snooze_wake_watcher(
        db.clone(),
        acp_manager.clone(),
        Some(state.event_sink.clone()),
    );
    helix_core::captain_wakeups::spawn_captain_wakeup_scheduler(
        db.clone(),
        acp_manager.clone(),
        Some(state.event_sink.clone()),
    );
    acp_manager
        .captain_manager
        .start_event_watcher(
            db.clone(),
            acp_manager.clone(),
            state.events_tx.subscribe(),
            Some(state.event_sink.clone()),
        )
        .await;
    if let Err(e) = helix_core::captain::replay_pending_captain_events(
        &db,
        &acp_manager,
        Some(state.event_sink.clone()),
    )
    .await
    {
        eprintln!(
            "[helix-server] Warning: failed to replay pending Captain events: {}",
            e
        );
    }
    {
        let resume_db = db.clone();
        let resume_acp = acp_manager.clone();
        let resume_sink = state.event_sink.clone();
        tokio::spawn(async move {
            if let Err(e) = helix_core::recovery::maybe_auto_resume_interrupted_sessions(
                resume_db,
                resume_acp,
                Some(resume_sink),
            )
            .await
            {
                eprintln!(
                    "[helix-server] Warning: failed to auto-resume interrupted sessions: {}",
                    e
                );
            }
        });
    }
    {
        let conn_db = db;
        let conn_acp = acp_manager.clone();
        let conn_secrets = acp_manager.secret_store.clone();
        let conn_sink = state.event_sink.clone();
        helix_core::connectors::register_builtin_connectors(
            conn_db.clone(),
            &conn_acp,
            Some(conn_sink.clone()),
        )
        .await;
        conn_acp
            .connector_manager
            .start_event_listener(
                conn_db.clone(),
                state.events_tx.subscribe(),
                Some(conn_sink.clone()),
            )
            .await;
        let conn_mgr = conn_acp.connector_manager.clone();
        tokio::spawn(async move {
            conn_mgr
                .start_enabled_connectors(&conn_db, conn_secrets, Some(conn_sink))
                .await;
        });
    }

    let pairing = state.auth.generate_pairing_code().await;

    let (listener, bound_addr, runtime_info) =
        bind_listener_and_record_runtime(&host, port, &data_dir, &local_admin_token)
            .await
            .expect("failed to bind TCP listener");

    let base_url = display_server_base_url(&host, runtime_info.port);
    let pairing_url = format!("{}/?pair={}", base_url, pairing.code);
    println!("============================================================");
    println!("Helix ACP Server v{} ({} / {})", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH);
    println!("Environment:   {}", environment_id);
    println!("Listening on:  http://{} ({})", bound_addr, base_url);
    println!("Database:      {}", db_path.display());
    println!("Secrets key:   {}", secret_backend);
    let runtime_account = helix_core::acp::discovery::detect_runtime_account_info();
    if let Some(ref user) = runtime_account.os_user {
        if let Some(ref profile) = runtime_account.user_profile {
            println!("Running as:    {} ({})", user, profile);
        } else {
            println!("Running as:    {}", user);
        }
    }
    if runtime_account.running_as_system {
        eprintln!(
            "[helix-server] WARNING: Running as NT AUTHORITY\\SYSTEM (profile: {}). \
             Per-user CLI binaries (%LOCALAPPDATA%) and OAuth credentials (%USERPROFILE%) will not be visible. \
             Run the Windows Scheduled Task or service under your user account instead.",
            runtime_account
                .user_profile
                .as_deref()
                .unwrap_or("systemprofile")
        );
    }
    if let Some(dir) = &static_dir {
        println!("Web UI dir:    {}", dir.display());
    }
    if cli_auto_update {
        println!("Auto-update:   enabled (idle-only)");
    }
    println!("Pairing code:  {}  (expires at {})", pairing.code, pairing.expires_at.format("%H:%M:%S UTC"));
    println!("Pairing URL:   {}", pairing_url);
    if let Ok(qr) = render_qr_unicode(&pairing_url) {
        println!("\n{}", qr);
    }
    println!("============================================================");

    let router = build_router(state, static_dir);

    let restart_requested = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let restart_flag = restart_requested.clone();
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            let terminate = async {
                match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                    Ok(mut sig) => {
                        sig.recv().await;
                    }
                    Err(_) => std::future::pending::<()>().await,
                }
            };
            #[cfg(not(unix))]
            let terminate = std::future::pending::<()>();

            tokio::select! {
                _ = restart_rx => {
                    restart_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate => {}
            }
        })
        .await
        .expect("server error");

    let closed_acp = acp_manager.close_all().await;
    if closed_acp > 0 {
        println!(
            "[helix-server] Closed {} cached ACP session(s) on shutdown.",
            closed_acp
        );
    }

    if restart_requested.load(std::sync::atomic::Ordering::SeqCst) {
        let managed = std::env::var("HELIX_MANAGED_SERVICE").unwrap_or_default();
        if matches!(managed.as_str(), "systemd" | "launchd") {
            println!("Update installed; exiting so {managed} restarts helix-server.");
            return;
        }
        if let Ok(exe) = std::env::current_exe() {
            println!("Update installed; spawning updated binary {}...", exe.display());
            if let Err(err) = std::process::Command::new(&exe).args(&raw_args).spawn() {
                eprintln!("Failed to re-launch updated binary: {err}");
            }
        }
    }
}
