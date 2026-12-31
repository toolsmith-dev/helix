use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use helix_core::events::EventHub;
use helix_server::updater::{
    current_platform_key, ServerSelfUpdateProvider, SelfUpdateProvider, UpdateApplyContext,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn build_test_archive(platform: &str) -> Vec<u8> {
    let bin_name = if cfg!(windows) {
        "helix-server.exe"
    } else {
        "helix-server"
    };
    let mut tgz_buf = Vec::new();
    {
        let enc = flate2::write::GzEncoder::new(&mut tgz_buf, flate2::Compression::default());
        let mut tar_builder = tar::Builder::new(enc);

        let bin_data = b"new-server-binary-v99";
        let mut h1 = tar::Header::new_gnu();
        h1.set_size(bin_data.len() as u64);
        h1.set_mode(0o755);
        h1.set_cksum();
        tar_builder
            .append_data(&mut h1, format!("helix-server-{platform}/{bin_name}"), &bin_data[..])
            .unwrap();

        let ui_data = b"new-ui-v99";
        let mut h2 = tar::Header::new_gnu();
        h2.set_size(ui_data.len() as u64);
        h2.set_mode(0o644);
        h2.set_cksum();
        tar_builder
            .append_data(&mut h2, format!("helix-server-{platform}/dist/index.html"), &ui_data[..])
            .unwrap();

        let enc = tar_builder.into_inner().unwrap();
        enc.finish().unwrap();
    }
    tgz_buf
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

async fn start_manifest_server(
    archive_bytes: Vec<u8>,
    manifest_sha256: String,
) -> (String, String) {
    let platform = current_platform_key();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let archive_url = format!("http://{addr}/archive.tar.gz");
    let manifest = json!({
        "version": "99.0.0",
        "pub_date": "2026-12-30T00:00:00Z",
        "notes": "Headless server test release",
        "platforms": {
            platform.clone(): {
                "url": archive_url,
                "sha256": manifest_sha256
            }
        }
    });
    let archive_for_route = archive_bytes.clone();
    let router = Router::new()
        .route(
            "/manifest.json",
            get(move || {
                let body = manifest.clone();
                async move { Json(body) }
            }),
        )
        .route(
            "/archive.tar.gz",
            get(move || {
                let bytes = archive_for_route.clone();
                async move { bytes }
            }),
        );
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}/manifest.json"), archive_url)
}

fn setup_target_dir(tag: &str) -> (PathBuf, PathBuf) {
    let tmp = std::env::temp_dir().join(format!(
        "helix-server-self-update-{tag}-{}",
        Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let dist = tmp.join("dist");
    std::fs::create_dir_all(&dist).unwrap();
    let bin_name = if cfg!(windows) {
        "helix-server.exe"
    } else {
        "helix-server"
    };
    let exe = tmp.join(bin_name);
    std::fs::write(&exe, b"old-server-binary").unwrap();
    std::fs::write(dist.join("index.html"), b"old-ui").unwrap();
    (exe, dist)
}

#[tokio::test]
async fn server_self_update_provider_checks_verifies_installs_and_signals_restart() {
    let platform = current_platform_key();
    let archive = build_test_archive(&platform);
    let good_sha = sha256_hex(&archive);
    let (manifest_url, _archive_url) = start_manifest_server(archive.clone(), good_sha).await;

    let (exe, dist) = setup_target_dir("success");
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let restart_tx = Arc::new(tokio::sync::Mutex::new(Some(tx)));
    let provider = ServerSelfUpdateProvider::new(
        Some(manifest_url),
        Some(dist.clone()),
        restart_tx,
        true,
    )
    .target_exe(Some(exe.clone()));
    assert_eq!(provider.target_kind(), "server");
    assert_eq!(
        provider.current_version().as_deref(),
        Some(env!("CARGO_PKG_VERSION"))
    );
    assert!(provider.supports_auto_update());
    assert!(provider.installer_mechanism().contains("helix-server"));

    // 1. Check reports the server target and availability.
    let info = provider.check().await.expect("check");
    assert_eq!(info.current_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(info.latest_version, "99.0.0");
    assert!(info.update_available);
    assert!(info.self_update_supported);
    assert_eq!(info.target.as_deref(), Some("server"));
    assert_eq!(info.platform, platform);
    assert_eq!(info.notes.as_deref(), Some("Headless server test release"));
    assert_eq!(info.pub_date.as_deref(), Some("2026-12-30T00:00:00Z"));
    // Nothing installed by a check.
    assert_eq!(std::fs::read(&exe).unwrap(), b"old-server-binary");
    assert_eq!(std::fs::read(dist.join("index.html")).unwrap(), b"old-ui");

    // 2. Apply downloads, verifies, replaces binary + dist, and emits progress.
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut events_rx = hub.subscribe();
    let observed: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let observed_clone = Arc::clone(&observed);
    let observer: helix_core::self_update::UpdateProgressObserver =
        Arc::new(move |payload: &Value| {
            observed_clone.lock().unwrap().push(payload.clone());
        });
    let ctx = UpdateApplyContext::new(hub.clone(), Arc::new(AtomicBool::new(false)))
        .with_progress_observer(observer);
    let result = provider.apply(ctx).await.expect("apply should succeed");
    assert!(result.updated);
    assert!(result.restarting);
    assert_eq!(result.version, "99.0.0");

    // Binary + static dist were replaced from the verified archive.
    assert_eq!(std::fs::read(&exe).unwrap(), b"new-server-binary-v99");
    assert_eq!(std::fs::read(dist.join("index.html")).unwrap(), b"new-ui-v99");

    // 3. Progress observer saw the stage sequence emitted by the provider.
    let payloads = observed.lock().unwrap().clone();
    let stages: Vec<String> = payloads
        .iter()
        .map(|p| p["stage"].as_str().unwrap_or("").to_string())
        .collect();
    for expected in ["downloading", "verifying", "installing", "restarting"] {
        assert!(
            stages.iter().any(|s| s == expected),
            "missing stage {expected} in {stages:?}"
        );
    }
    let mut hub_stages = Vec::new();
    while let Ok(raw) = events_rx.try_recv() {
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        if parsed["event"] == "server:update-progress" {
            hub_stages.push(parsed["payload"]["stage"].as_str().unwrap_or("").to_string());
        }
    }
    assert!(
        hub_stages.contains(&"restarting".to_string()),
        "expected server:update-progress events, got {hub_stages:?}"
    );

    // 4. Restart signal fires shortly after apply returns.
    let restart = tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .expect("restart signal timed out")
        .expect("restart channel closed");
    let _ = restart;

    let _ = std::fs::remove_dir_all(exe.parent().unwrap());
}

#[tokio::test]
async fn server_self_update_provider_rejects_checksum_mismatch_and_unsupported_hosts() {
    let platform = current_platform_key();
    let archive = build_test_archive(&platform);
    let (manifest_url, _) = start_manifest_server(archive, "0".repeat(64)).await;

    let (exe, dist) = setup_target_dir("badsha");
    let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();
    let restart_tx = Arc::new(tokio::sync::Mutex::new(Some(tx)));
    let provider = ServerSelfUpdateProvider::new(
        Some(manifest_url.clone()),
        Some(dist.clone()),
        restart_tx,
        true,
    )
    .target_exe(Some(exe.clone()));

    let hub = Arc::new(EventHub::with_default_capacity());
    let ctx = UpdateApplyContext::new(hub, Arc::new(AtomicBool::new(false)));
    let err = provider.apply(ctx).await.expect_err("bad checksum must fail");
    assert!(
        err.contains("checksum mismatch"),
        "expected checksum mismatch error, got: {err}"
    );
    // Binary/dist stay untouched and no restart is scheduled.
    assert_eq!(std::fs::read(&exe).unwrap(), b"old-server-binary");
    assert_eq!(std::fs::read(dist.join("index.html")).unwrap(), b"old-ui");
    assert!(rx.try_recv().is_err(), "failed update must not signal restart");

    // Unsupported host: check reports self-update unsupported and apply refuses.
    let (exe2, dist2) = setup_target_dir("unsupported");
    let unsupported = ServerSelfUpdateProvider::new(
        Some(manifest_url),
        Some(dist2.clone()),
        Arc::new(tokio::sync::Mutex::new(None)),
        false,
    )
    .target_exe(Some(exe2.clone()));
    let info = unsupported.check().await.expect("check");
    assert!(!info.self_update_supported);
    let hub = Arc::new(EventHub::with_default_capacity());
    let ctx = UpdateApplyContext::new(hub, Arc::new(AtomicBool::new(false)));
    let err = unsupported
        .apply(ctx)
        .await
        .expect_err("unsupported host must refuse");
    assert!(err.contains("not supported"), "got: {err}");
    assert_eq!(std::fs::read(&exe2).unwrap(), b"old-server-binary");
    assert_eq!(std::fs::read(dist2.join("index.html")).unwrap(), b"old-ui");

    let _ = std::fs::remove_dir_all(exe.parent().unwrap());
    let _ = std::fs::remove_dir_all(exe2.parent().unwrap());
}
