use std::path::PathBuf;
use std::sync::Arc;

use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_db_at;
use helix_core::secrets::SecretStore;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

struct NonTempSandbox {
    path: PathBuf,
}

impl NonTempSandbox {
    fn new(prefix: &str) -> Self {
        // Place outside std::env::temp_dir() so the test exercises the
        // data_dir/desktop-screenshots allowlist rather than the temp-dir rule.
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("target")
            .join(format!(
                "helix-server-{prefix}-{}-{}",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ));
        std::fs::create_dir_all(&path).expect("create sandbox dir");
        Self { path }
    }
}

impl Drop for NonTempSandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

async fn start_peer_server(
    data_dir: PathBuf,
) -> (String, String) {
    let db_path = data_dir.join("helix-server.db");
    let db = init_db_at(&db_path).await.expect("init db");
    let secret_store = SecretStore::init_from_keyfile_dir(&data_dir).expect("init secret store");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(secret_store),
        data_dir,
    ));

    let state = ServerState::with_shared(db, acp_manager);
    let code = state.auth.generate_pairing_code().await.code;

    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let base_url = format!("http://{addr}");
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{base_url}/api/auth/pair"))
        .json(&json!({
            "code": code,
            "deviceId": "desktop-screenshot-test-device",
            "deviceName": "Desktop Screenshot Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token)
}

async fn rpc_raw(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> reqwest::Response {
    client
        .post(format!("{base_url}/api/rpc/{cmd}"))
        .header("Authorization", format!("Bearer {token}"))
        .header("X-Helix-Device-Id", "desktop-screenshot-test-device")
        .json(&args)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn peer_rpc_read_workspace_file_for_dir_allows_desktop_screenshots_and_blocks_outside() {
    let sandbox = NonTempSandbox::new("desktop-shot-rpc");
    let workspace = sandbox.path.join("workspace");
    let data_dir = sandbox.path.join("data");
    let outside_dir = sandbox.path.join("outside");
    let session_shots = data_dir
        .join("desktop-screenshots")
        .join("696eb591-28ab-41b7-bd2d-d97c18da59e3");
    let browser_shots = data_dir
        .join("browser-screenshots")
        .join("696eb591-28ab-41b7-bd2d-d97c18da59e3");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&session_shots).unwrap();
    std::fs::create_dir_all(&browser_shots).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let jpg_bytes: [u8; 4] = [0xFF, 0xD8, 0xFF, 0xE0];
    let desktop_png = session_shots.join("desktop-20261227T143405Z-b1c5cb69.png");
    let browser_jpg = browser_shots.join("browser-shot.jpg");
    let outside_png = outside_dir.join("outside.png");
    let data_root_png = data_dir.join("root-secret.png");

    std::fs::write(&desktop_png, &png_bytes).unwrap();
    std::fs::write(&browser_jpg, &jpg_bytes).unwrap();
    std::fs::write(&outside_png, &png_bytes).unwrap();
    std::fs::write(&data_root_png, &png_bytes).unwrap();

    let (base_url, token) = start_peer_server(data_dir.clone()).await;
    let client = reqwest::Client::new();

    // 1. Valid desktop screenshot PNG returns 200 with base64 imageDataUrl.
    let resp = rpc_raw(
        &client,
        &base_url,
        &token,
        "read_workspace_file_for_dir",
        json!({
            "dir": workspace.to_string_lossy(),
            "path": desktop_png.to_string_lossy(),
        }),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["isBinary"], Value::Bool(true));
    let data_url = body["imageDataUrl"].as_str().unwrap_or("");
    assert!(
        data_url.starts_with("data:image/png;base64,"),
        "expected PNG data URL, got: {data_url}"
    );

    // 2. Valid browser screenshot JPEG returns 200 with base64 imageDataUrl.
    let resp_jpg = rpc_raw(
        &client,
        &base_url,
        &token,
        "read_workspace_file_for_dir",
        json!({
            "dir": workspace.to_string_lossy(),
            "path": browser_jpg.to_string_lossy(),
        }),
    )
    .await;
    assert_eq!(resp_jpg.status(), StatusCode::OK);
    let body_jpg: Value = resp_jpg.json().await.unwrap();
    assert!(body_jpg["imageDataUrl"]
        .as_str()
        .unwrap_or("")
        .starts_with("data:image/jpeg;base64,"));

    // 3. Download RPC also succeeds for the desktop screenshot PNG.
    let resp_dl = rpc_raw(
        &client,
        &base_url,
        &token,
        "read_workspace_file_for_download_for_dir",
        json!({
            "dir": workspace.to_string_lossy(),
            "path": desktop_png.to_string_lossy(),
        }),
    )
    .await;
    assert_eq!(resp_dl.status(), StatusCode::OK);
    let body_dl: Value = resp_dl.json().await.unwrap();
    assert_eq!(body_dl["mimeType"], "image/png");

    // 4. Path traversal and arbitrary outside paths return HTTP 400.
    let forbidden_paths = [
        "../outside/outside.png".to_string(),
        outside_png.to_string_lossy().to_string(),
        data_root_png.to_string_lossy().to_string(),
        format!(
            "{}/../root-secret.png",
            data_dir.join("desktop-screenshots").to_string_lossy()
        ),
    ];
    for path in forbidden_paths {
        let bad = rpc_raw(
            &client,
            &base_url,
            &token,
            "read_workspace_file_for_dir",
            json!({
                "dir": workspace.to_string_lossy(),
                "path": path,
            }),
        )
        .await;
        assert_eq!(
            bad.status(),
            StatusCode::BAD_REQUEST,
            "expected HTTP 400 for {path}"
        );
        let text = bad.text().await.unwrap();
        assert!(
            text.contains("outside the workspace"),
            "expected outside-workspace error for {path}, got: {text}"
        );
    }
}
