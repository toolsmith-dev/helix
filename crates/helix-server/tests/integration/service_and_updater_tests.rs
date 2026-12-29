use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use sha2::{Digest, Sha256};

use helix_core::db::init_db_at;
use helix_core::events::{EventHub, EventSink};
use helix_core::service::AcpSessionManager;
use helix_server::service_mgr::{
    is_systemd_user_bus_error, parse_effective_uid_from_proc_status, parse_passwd_home,
    render_launchd_plist, render_systemd_unit, render_windows_task_xml,
    resolve_system_service_identity, resolve_systemd_install_scope, resolve_systemd_manage_scope,
    resolve_systemd_user_bus_env, ServiceInstallOptions, SystemdScope,
};
use helix_server::updater::{
    current_platform_key, extract_and_install_archive, is_newer_version, verify_sha256,
    ApplyUpdateResult, BoxFuture, SelfUpdateProvider, ServerUpdateInfo, UpdateApplyContext,
};
use helix_server::{
    bind_listener_and_record_runtime, build_router, display_server_base_url,
    generate_local_admin_token, read_runtime_info, write_runtime_info, LocalRuntimeInfo,
    ServerState, LOCAL_ADMIN_HEADER,
};

#[test]
fn systemd_unit_renders_user_and_system_modes() {
    let opts = ServiceInstallOptions {
        exe_path: PathBuf::from("/opt/helix server/helix-server"),
        host: "0.0.0.0".to_string(),
        port: 7878,
        db_path: Some(PathBuf::from("/var/lib/helix/helix-server.db")),
        static_dir: None,
        auto_update: true,
        system_wide: false,
        ..Default::default()
    };

    let unit = render_systemd_unit(&opts);
    assert!(unit.contains("Restart=always"));
    assert!(unit.contains("Environment=HELIX_MANAGED_SERVICE=systemd"));
    assert!(unit.contains("\"/opt/helix server/helix-server\""));
    assert!(unit.contains("--auto-update"));
    assert!(unit.contains("WantedBy=default.target"));
    assert!(!unit.contains("User="));

    let mut sys_opts = opts.clone();
    sys_opts.system_wide = true;
    sys_opts.run_as_user = Some("helix".to_string());
    sys_opts.run_as_home = Some(PathBuf::from("/home/helix"));
    let sys_unit = render_systemd_unit(&sys_opts);
    assert!(sys_unit.contains("WantedBy=multi-user.target"));
    assert!(sys_unit.contains("User=helix\n"));
    assert!(sys_unit.contains("Environment=HOME=/home/helix\n"));
}

#[test]
fn systemd_scope_and_identity_helpers_work() {
    assert_eq!(
        parse_effective_uid_from_proc_status("Name:\thelix-server\nUid:\t1000\t0\t0\t0\n"),
        Some(0)
    );
    assert_eq!(
        parse_effective_uid_from_proc_status("Name:\thelix-server\nUid:\t1000\t1000\t1000\t1000\n"),
        Some(1000)
    );
    assert_eq!(parse_effective_uid_from_proc_status("Name:\thelix-server\n"), None);

    let passwd = "root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash\n";
    assert_eq!(parse_passwd_home(passwd, "ubuntu"), Some(PathBuf::from("/home/ubuntu")));
    assert_eq!(parse_passwd_home(passwd, "root"), Some(PathBuf::from("/root")));
    assert_eq!(parse_passwd_home(passwd, "missing"), None);

    assert_eq!(resolve_systemd_install_scope(false, false), SystemdScope::User);
    assert_eq!(resolve_systemd_install_scope(true, false), SystemdScope::System);
    assert_eq!(resolve_systemd_install_scope(false, true), SystemdScope::System);

    assert_eq!(
        resolve_systemd_manage_scope(false, false, false, true, true),
        SystemdScope::System
    );
    assert_eq!(
        resolve_systemd_manage_scope(false, false, true, true, false),
        SystemdScope::System
    );
    assert_eq!(
        resolve_systemd_manage_scope(false, false, true, true, true),
        SystemdScope::User
    );

    assert!(is_systemd_user_bus_error("Failed to connect to bus: No medium found"));
    assert!(!is_systemd_user_bus_error("Unit helix-server.service not found."));

    let env = resolve_systemd_user_bus_env(1000, None, None, true);
    assert_eq!(
        env,
        vec![
            ("XDG_RUNTIME_DIR", "/run/user/1000".to_string()),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus".to_string()),
        ]
    );
    assert!(resolve_systemd_user_bus_env(0, None, None, true).is_empty());
    assert!(resolve_systemd_user_bus_env(1000, None, None, false).is_empty());

    let (user, home) = resolve_system_service_identity(
        None,
        Some("ubuntu"),
        std::path::Path::new("/home/ubuntu/.local/share/helix-server/app/helix-server"),
        Some(std::path::Path::new("/root")),
        Some(passwd),
    );
    assert_eq!(user.as_deref(), Some("ubuntu"));
    assert_eq!(home, Some(PathBuf::from("/home/ubuntu")));

    let (root_user, root_home) = resolve_system_service_identity(
        Some("root"),
        Some("ubuntu"),
        std::path::Path::new("/usr/local/bin/helix-server"),
        Some(std::path::Path::new("/root")),
        Some(passwd),
    );
    assert_eq!(root_user, None);
    assert_eq!(root_home, Some(PathBuf::from("/root")));
}

#[test]
fn launchd_plist_renders_keepalive_and_logs() {
    let opts = ServiceInstallOptions {
        exe_path: PathBuf::from("/Users/test/.local/share/helix-server/app/helix-server"),
        host: "0.0.0.0".to_string(),
        port: 7878,
        db_path: None,
        static_dir: None,
        auto_update: true,
        system_wide: false,
        ..Default::default()
    };

    let plist = render_launchd_plist(&opts, &PathBuf::from("/Users/test/Library/Logs"));
    assert!(plist.contains("<string>com.toolsmith.helix-server</string>"));
    assert!(plist.contains("<key>RunAtLoad</key>"));
    assert!(plist.contains("<key>KeepAlive</key>"));
    assert!(plist.contains("<string>launchd</string>"));
    assert!(plist.contains("<string>--auto-update</string>"));
    assert!(plist.contains("helix-server.out.log"));
}

#[test]
fn windows_task_xml_renders_logon_trigger_and_args() {
    let opts = ServiceInstallOptions {
        exe_path: PathBuf::from(r"C:\Users\test\AppData\Local\helix-server\app\helix-server.exe"),
        host: "0.0.0.0".to_string(),
        port: 8080,
        db_path: None,
        static_dir: None,
        auto_update: true,
        system_wide: false,
        ..Default::default()
    };

    let xml = render_windows_task_xml(&opts);
    assert!(xml.contains("<LogonTrigger>"));
    assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
    assert!(xml.contains("helix-server.exe"));
    assert!(xml.contains("--port 8080 --auto-update"));
}

#[test]
fn semver_comparison_handles_versions_and_prereleases() {
    assert!(is_newer_version("0.1.71", "0.1.72"));
    assert!(is_newer_version("0.1.71", "v0.2.0"));
    assert!(is_newer_version("0.1.71", "1.0.0"));
    assert!(is_newer_version("0.1.71-beta.1", "0.1.71"));
    assert!(!is_newer_version("0.1.71", "0.1.71"));
    assert!(!is_newer_version("0.1.71", "0.1.70"));
    assert!(!is_newer_version("0.1.71", "0.1.71-beta.1"));
}

#[test]
fn sha256_verification_succeeds_and_rejects_mismatch() {
    let payload = b"helix-server-test-binary";
    let expected = hex::encode(Sha256::digest(payload));
    assert!(verify_sha256(payload, &expected).is_ok());
    assert!(verify_sha256(payload, &expected.to_uppercase()).is_ok());
    assert!(verify_sha256(payload, "0000000000000000").is_err());
}

#[test]
fn extract_and_install_replaces_binary_and_dist_from_zip() {
    let tmp = std::env::temp_dir().join(format!(
        "helix-updater-zip-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(tmp.join("dist")).unwrap();

    let bin_name = if cfg!(windows) {
        "helix-server.exe"
    } else {
        "helix-server"
    };
    let target_exe = tmp.join(bin_name);
    let target_dist = tmp.join("dist");
    std::fs::write(&target_exe, b"old-binary").unwrap();
    std::fs::write(target_dist.join("index.html"), b"old-ui").unwrap();

    // Build an in-memory zip archive matching release layout: helix-server-test/<bin> & dist/index.html
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zip_writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default();
        zip_writer
            .start_file(format!("helix-server-test/{bin_name}"), options)
            .unwrap();
        zip_writer.write_all(b"new-binary-v2").unwrap();
        zip_writer
            .start_file("helix-server-test/dist/index.html", options)
            .unwrap();
        zip_writer.write_all(b"new-ui-v2").unwrap();
        zip_writer.finish().unwrap();
    }
    let zip_bytes = cursor.into_inner();

    extract_and_install_archive(&zip_bytes, true, &target_exe, Some(&target_dist)).unwrap();

    assert_eq!(std::fs::read(&target_exe).unwrap(), b"new-binary-v2");
    assert_eq!(
        std::fs::read(target_dist.join("index.html")).unwrap(),
        b"new-ui-v2"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn extract_and_install_replaces_binary_and_dist_from_targz() {
    let tmp = std::env::temp_dir().join(format!(
        "helix-updater-tgz-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(tmp.join("dist")).unwrap();

    let bin_name = if cfg!(windows) {
        "helix-server.exe"
    } else {
        "helix-server"
    };
    let target_exe = tmp.join(bin_name);
    let target_dist = tmp.join("dist");
    std::fs::write(&target_exe, b"old-binary").unwrap();
    std::fs::write(target_dist.join("index.html"), b"old-ui").unwrap();

    let mut tgz_buf = Vec::new();
    {
        let enc = flate2::write::GzEncoder::new(&mut tgz_buf, flate2::Compression::default());
        let mut tar_builder = tar::Builder::new(enc);

        let bin_data = b"new-tgz-binary";
        let mut h1 = tar::Header::new_gnu();
        h1.set_size(bin_data.len() as u64);
        h1.set_mode(0o755);
        h1.set_cksum();
        tar_builder
            .append_data(&mut h1, format!("helix-server-linux-x64/{bin_name}"), &bin_data[..])
            .unwrap();

        let ui_data = b"new-tgz-ui";
        let mut h2 = tar::Header::new_gnu();
        h2.set_size(ui_data.len() as u64);
        h2.set_mode(0o644);
        h2.set_cksum();
        tar_builder
            .append_data(&mut h2, "helix-server-linux-x64/dist/index.html", &ui_data[..])
            .unwrap();

        let enc = tar_builder.into_inner().unwrap();
        enc.finish().unwrap();
    }

    extract_and_install_archive(&tgz_buf, false, &target_exe, Some(&target_dist)).unwrap();

    assert_eq!(std::fs::read(&target_exe).unwrap(), b"new-tgz-binary");
    assert_eq!(
        std::fs::read(target_dist.join("index.html")).unwrap(),
        b"new-tgz-ui"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn server_update_rpcs_check_manifest_and_persist_auto_update_config() {
    // 1. Start mock manifest server
    let platform = current_platform_key();
    let manifest_payload = json!({
        "version": "99.0.0",
        "pub_date": "2026-12-20T00:00:00Z",
        "notes": "Test release v99.0.0",
        "platforms": {
            platform.clone(): {
                "url": "https://example.invalid/helix-server.tar.gz",
                "sha256": "deadbeef"
            }
        }
    });
    let manifest_router = Router::new().route(
        "/helix-server-latest.json",
        get(move || {
            let body = manifest_payload.clone();
            async move { Json(body) }
        }),
    );
    let manifest_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let manifest_addr = manifest_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(manifest_listener, manifest_router).await;
    });
    let manifest_url = format!("http://{manifest_addr}/helix-server-latest.json");

    // 2. Start helix-server with self-update enabled pointing at mock manifest
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-updater-rpc-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();
    let (tx, _rx) = tokio::sync::oneshot::channel();
    let state = ServerState::with_self_update(
        db,
        Arc::new(AcpSessionManager::default()),
        None,
        Some(manifest_url),
        Some(tx),
    );
    let pairing = state.auth.generate_pairing_code().await;
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // Health reports selfUpdateSupported: true
    let health: serde_json::Value = client
        .get(format!("{base}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["selfUpdateSupported"], true);

    // Pair device
    let pair_resp: serde_json::Value = client
        .post(format!("{base}/api/auth/pair"))
        .json(&json!({
            "code": pairing.code,
            "deviceId": "dev-updater-test",
            "deviceName": "Updater Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // Check server update
    let check_resp: serde_json::Value = client
        .post(format!("{base}/api/rpc/check_server_update"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-updater-test")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check_resp["updateAvailable"], true);
    assert_eq!(check_resp["latestVersion"], "99.0.0");
    assert_eq!(check_resp["selfUpdateSupported"], true);

    // Default auto-update config
    let cfg_resp: serde_json::Value = client
        .post(format!("{base}/api/rpc/get_server_update_config"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-updater-test")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cfg_resp["autoUpdateEnabled"], false);
    assert_eq!(cfg_resp["checkIntervalMinutes"], 60);
    assert_eq!(cfg_resp["selfUpdateSupported"], true);

    // Update auto-update config (and verify clamping)
    let updated_cfg: serde_json::Value = client
        .post(format!("{base}/api/rpc/update_server_update_config"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-updater-test")
        .json(&json!({
            "autoUpdateEnabled": true,
            "checkIntervalMinutes": 5
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated_cfg["autoUpdateEnabled"], true);
    assert_eq!(updated_cfg["checkIntervalMinutes"], 10);
}

#[test]
fn runtime_info_round_trips_and_display_url_avoids_unspecified_bind() {
    let tmp = std::env::temp_dir().join(format!(
        "helix-runtime-info-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let info = LocalRuntimeInfo {
        host: "0.0.0.0".to_string(),
        port: 7878,
        token: generate_local_admin_token(),
    };
    assert_eq!(info.token.len(), 64);
    write_runtime_info(&tmp, &info).unwrap();
    let loaded = read_runtime_info(&tmp).unwrap();
    assert_eq!(loaded, info);

    let url = display_server_base_url("0.0.0.0", 7878);
    assert!(url.starts_with("http://"));
    assert!(url.ends_with(":7878"));
    assert!(!url.contains("0.0.0.0"));

    assert_eq!(
        display_server_base_url("192.168.1.50", 9000),
        "http://192.168.1.50:9000"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn local_admin_token_mints_pairing_code_and_rejects_invalid_token() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-local-pair-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();
    let admin_token = generate_local_admin_token();
    let state = ServerState::with_standalone_options(
        db,
        Arc::new(AcpSessionManager::default()),
        None,
        None,
        None,
        Some(admin_token.clone()),
    );
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let endpoint = format!("http://{addr}/api/auth/pairing-code");

    // Missing / wrong token is rejected
    let unauth = client
        .post(&endpoint)
        .header(LOCAL_ADMIN_HEADER, "wrong-token")
        .json(&json!({ "baseUrl": "http://192.168.1.42:7878" }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Valid local admin token succeeds and returns code + pairingUrl + qrSvg
    let ok = client
        .post(&endpoint)
        .header(LOCAL_ADMIN_HEADER, &admin_token)
        .json(&json!({ "baseUrl": "http://192.168.1.42:7878" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = ok.json().await.unwrap();
    let code = body["code"].as_str().unwrap();
    assert!(!code.is_empty());
    assert_eq!(
        body["pairingUrl"].as_str().unwrap(),
        format!("http://192.168.1.42:7878/?pair={code}")
    );
    assert!(body["qrSvg"].as_str().unwrap().contains("<svg"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bind_listener_with_port_zero_records_actual_ephemeral_port_in_runtime_json() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-ephemeral-bind-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let admin_token = generate_local_admin_token();

    let (listener, bound_addr, runtime) =
        bind_listener_and_record_runtime("127.0.0.1", 0, &tmp_dir, &admin_token)
            .await
            .expect("binding ephemeral port 0 should succeed");

    assert_ne!(bound_addr.port(), 0, "OS must assign a non-zero ephemeral port");
    assert_eq!(runtime.port, bound_addr.port());
    assert_eq!(runtime.host, "127.0.0.1");
    assert_eq!(runtime.token, admin_token);

    let persisted = read_runtime_info(&tmp_dir).expect("runtime.json should be persisted");
    assert_eq!(persisted, runtime);
    assert_eq!(
        display_server_base_url(&persisted.host, persisted.port),
        format!("http://127.0.0.1:{}", bound_addr.port())
    );

    drop(listener);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

struct MockDesktopUpdater {
    update_available: AtomicBool,
    fail_apply: AtomicBool,
    apply_calls: AtomicUsize,
    apply_started: Arc<tokio::sync::Notify>,
    allow_finish: Arc<tokio::sync::Notify>,
    last_ctx: tokio::sync::Mutex<Option<UpdateApplyContext>>,
}

impl MockDesktopUpdater {
    fn new(update_available: bool) -> Self {
        Self {
            update_available: AtomicBool::new(update_available),
            fail_apply: AtomicBool::new(false),
            apply_calls: AtomicUsize::new(0),
            apply_started: Arc::new(tokio::sync::Notify::new()),
            allow_finish: Arc::new(tokio::sync::Notify::new()),
            last_ctx: tokio::sync::Mutex::new(None),
        }
    }
}

impl SelfUpdateProvider for MockDesktopUpdater {
    fn target_kind(&self) -> &'static str {
        "desktop"
    }

    fn current_version(&self) -> Option<String> {
        Some("0.1.138".to_string())
    }

    fn supports_auto_update(&self) -> bool {
        false
    }

    fn check(&self) -> BoxFuture<'_, Result<ServerUpdateInfo, String>> {
        let available = self.update_available.load(Ordering::SeqCst);
        Box::pin(async move {
            Ok(ServerUpdateInfo {
                current_version: "0.1.138".to_string(),
                latest_version: if available {
                    "0.1.139".to_string()
                } else {
                    "0.1.138".to_string()
                },
                update_available: available,
                platform: "windows-x86_64".to_string(),
                download_url: if available {
                    Some("https://example.invalid/Helix_0.1.139_x64-setup.exe".to_string())
                } else {
                    None
                },
                sha256: None,
                notes: if available {
                    Some("Desktop remote update improvements".to_string())
                } else {
                    None
                },
                pub_date: if available {
                    Some("2026-12-29T00:00:00Z".to_string())
                } else {
                    None
                },
                self_update_supported: true,
                target: Some("desktop".to_string()),
            })
        })
    }

    fn apply(&self, ctx: UpdateApplyContext) -> BoxFuture<'_, Result<ApplyUpdateResult, String>> {
        let fail = self.fail_apply.load(Ordering::SeqCst);
        let available = self.update_available.load(Ordering::SeqCst);
        self.apply_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            *self.last_ctx.lock().await = Some(ctx.clone());
            self.apply_started.notify_one();
            self.allow_finish.notified().await;

            if fail {
                ctx.event_sink.emit(
                    "server:update-progress",
                    json!({
                        "stage": "error",
                        "percent": null,
                        "version": "0.1.139",
                        "message": "Simulated download error"
                    }),
                );
                return Err("Simulated download error".to_string());
            }

            if !available {
                return Err("Helix is already up to date.".to_string());
            }

            for (stage, pct, msg) in [
                ("downloading", Some(0_u8), "Downloading Helix update..."),
                ("downloading", Some(50_u8), "Downloading Helix update..."),
                ("installing", Some(100_u8), "Installing Helix update..."),
                ("restarting", Some(100_u8), "Restarting Helix..."),
            ] {
                ctx.event_sink.emit(
                    "server:update-progress",
                    json!({
                        "stage": stage,
                        "percent": pct,
                        "version": "0.1.139",
                        "message": msg,
                    }),
                );
            }

            Ok(ApplyUpdateResult {
                updated: true,
                version: "0.1.139".to_string(),
                restarting: true,
                message: None,
            })
        })
    }
}

#[tokio::test]
async fn health_and_update_rpcs_without_external_updater_report_unsupported_and_require_auth() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-no-ext-updater-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();
    let hub = Arc::new(EventHub::with_default_capacity());
    let sink: Arc<dyn EventSink> = hub.clone();
    let state = ServerState::with_shared_events(
        db,
        Arc::new(AcpSessionManager::default()),
        hub.sender(),
        sink,
    );
    let pairing = state.auth.generate_pairing_code().await;
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    let health: serde_json::Value = client
        .get(format!("{base}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["selfUpdateSupported"], false);

    // Unauthenticated RPC calls must be rejected
    let unauth_check = client
        .post(format!("{base}/api/rpc/check_server_update"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_check.status(), reqwest::StatusCode::UNAUTHORIZED);

    let unauth_apply = client
        .post(format!("{base}/api/rpc/apply_server_update"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_apply.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Pair device and verify authenticated apply_server_update rejects unsupported server
    let pair_resp: serde_json::Value = client
        .post(format!("{base}/api/auth/pair"))
        .json(&json!({
            "code": pairing.code,
            "deviceId": "dev-no-updater",
            "deviceName": "No Updater Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    let apply_resp = client
        .post(format!("{base}/api/rpc/apply_server_update"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-no-updater")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(apply_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let body: serde_json::Value = apply_resp.json().await.unwrap();
    assert!(
        body["error"]
            .as_str()
            .unwrap_or("")
            .contains("not supported"),
        "expected unsupported error, got: {body}"
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn external_updater_provider_supports_health_check_apply_events_and_concurrency_guard() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-ext-updater-test-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut events_rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let mock_provider = Arc::new(MockDesktopUpdater::new(false));
    let state = ServerState::with_external_updater(
        db,
        Arc::new(AcpSessionManager::default()),
        hub.sender(),
        sink,
        mock_provider.clone(),
    );
    let pairing = state.auth.generate_pairing_code().await;
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. /api/health reports selfUpdateSupported: true and desktop version/target
    let health: serde_json::Value = client
        .get(format!("{base}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["selfUpdateSupported"], true);
    assert_eq!(health["version"], "0.1.138");
    assert_eq!(health["updateTarget"], "desktop");

    // 2. Unauthenticated update RPCs remain rejected
    let unauth = client
        .post(format!("{base}/api/rpc/apply_server_update"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Pair device
    let pair_resp: serde_json::Value = client
        .post(format!("{base}/api/auth/pair"))
        .json(&json!({
            "code": pairing.code,
            "deviceId": "dev-ext-updater",
            "deviceName": "Mobile Phone"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // 3. get_server_update_config reports desktop target & autoUpdateSupported: false
    let cfg_resp: serde_json::Value = client
        .post(format!("{base}/api/rpc/get_server_update_config"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-ext-updater")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cfg_resp["selfUpdateSupported"], true);
    assert_eq!(cfg_resp["autoUpdateSupported"], false);
    assert_eq!(cfg_resp["autoUpdateEnabled"], false);
    assert_eq!(cfg_resp["target"], "desktop");

    // Enabling standalone idle auto-update on desktop returns a clear error
    let enable_auto = client
        .post(format!("{base}/api/rpc/update_server_update_config"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-ext-updater")
        .json(&json!({ "autoUpdateEnabled": true, "checkIntervalMinutes": 60 }))
        .send()
        .await
        .unwrap();
    assert_eq!(enable_auto.status(), reqwest::StatusCode::BAD_REQUEST);

    // 4. check_server_update when already up to date
    let up_to_date: serde_json::Value = client
        .post(format!("{base}/api/rpc/check_server_update"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-ext-updater")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(up_to_date["updateAvailable"], false);
    assert_eq!(up_to_date["currentVersion"], "0.1.138");
    assert_eq!(up_to_date["latestVersion"], "0.1.138");
    assert_eq!(up_to_date["selfUpdateSupported"], true);
    assert_eq!(up_to_date["target"], "desktop");

    // 5. check_server_update when update is available
    mock_provider.update_available.store(true, Ordering::SeqCst);
    let available: serde_json::Value = client
        .post(format!("{base}/api/rpc/check_server_update"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-ext-updater")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(available["updateAvailable"], true);
    assert_eq!(available["latestVersion"], "0.1.139");
    assert_eq!(available["notes"], "Desktop remote update improvements");
    assert_eq!(available["pubDate"], "2026-12-29T00:00:00Z");
    assert_eq!(available["selfUpdateSupported"], true);
    assert_eq!(available["target"], "desktop");

    // 6. Concurrent apply_server_update is rejected while first apply is in flight
    let client_clone = client.clone();
    let base_clone = base.clone();
    let token_clone = token.clone();
    let first_apply = tokio::spawn(async move {
        client_clone
            .post(format!("{base_clone}/api/rpc/apply_server_update"))
            .header("Authorization", format!("Bearer {token_clone}"))
            .header("X-Helix-Device-Id", "dev-ext-updater")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
    });

    mock_provider.apply_started.notified().await;

    let concurrent = client
        .post(format!("{base}/api/rpc/apply_server_update"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "dev-ext-updater")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(concurrent.status(), reqwest::StatusCode::BAD_REQUEST);
    let concurrent_body: serde_json::Value = concurrent.json().await.unwrap();
    assert!(
        concurrent_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("already in progress"),
        "expected concurrent guard error, got: {concurrent_body}"
    );
    assert_eq!(mock_provider.apply_calls.load(Ordering::SeqCst), 1);

    // Release first apply and check result + streamed progress events
    mock_provider.allow_finish.notify_one();
    let first_resp = first_apply.await.unwrap();
    assert_eq!(first_resp.status(), reqwest::StatusCode::OK);
    let first_body: serde_json::Value = first_resp.json().await.unwrap();
    assert_eq!(first_body["updated"], true);
    assert_eq!(first_body["version"], "0.1.139");
    assert_eq!(first_body["restarting"], true);

    let mut stages = Vec::new();
    while let Ok(raw) = events_rx.try_recv() {
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        if parsed["event"] == "server:update-progress" {
            stages.push((
                parsed["payload"]["stage"].as_str().unwrap_or("").to_string(),
                parsed["payload"]["percent"].as_u64(),
            ));
        }
    }
    assert_eq!(
        stages,
        vec![
            ("downloading".to_string(), Some(0)),
            ("downloading".to_string(), Some(50)),
            ("installing".to_string(), Some(100)),
            ("restarting".to_string(), Some(100)),
        ]
    );

    // 7. If deferred restart aborts (e.g. UAC cancel), mark_restart_aborted releases the lock
    // and a failed apply also releases the lock cleanly.
    if let Some(ctx) = mock_provider.last_ctx.lock().await.clone() {
        ctx.mark_restart_aborted();
    }
    mock_provider.fail_apply.store(true, Ordering::SeqCst);
    let client_retry = client.clone();
    let base_retry = base.clone();
    let token_retry = token.clone();
    let failed_apply = tokio::spawn(async move {
        client_retry
            .post(format!("{base_retry}/api/rpc/apply_server_update"))
            .header("Authorization", format!("Bearer {token_retry}"))
            .header("X-Helix-Device-Id", "dev-ext-updater")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
    });
    mock_provider.apply_started.notified().await;
    mock_provider.allow_finish.notify_one();
    let failed_resp = failed_apply.await.unwrap();
    assert_eq!(failed_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let failed_body: serde_json::Value = failed_resp.json().await.unwrap();
    assert_eq!(failed_body["error"], "Simulated download error");

    // Lock must be released after error so a subsequent attempt can proceed
    mock_provider.fail_apply.store(false, Ordering::SeqCst);
    let client_after = client.clone();
    let base_after = base.clone();
    let token_after = token.clone();
    let after_err_apply = tokio::spawn(async move {
        client_after
            .post(format!("{base_after}/api/rpc/apply_server_update"))
            .header("Authorization", format!("Bearer {token_after}"))
            .header("X-Helix-Device-Id", "dev-ext-updater")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
    });
    mock_provider.apply_started.notified().await;
    mock_provider.allow_finish.notify_one();
    let after_resp = after_err_apply.await.unwrap();
    assert_eq!(after_resp.status(), reqwest::StatusCode::OK);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
