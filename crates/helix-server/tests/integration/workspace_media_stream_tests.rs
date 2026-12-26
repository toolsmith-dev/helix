use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use helix_server::{build_router, ServerState};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{}-{}-{}", prefix, std::process::id(), nanos));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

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

async fn pair_device(base_url: &str, state: &ServerState, device_id: &str) -> String {
    let code = state.auth.generate_pairing_code().await.code;
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": device_id,
            "deviceName": "Media Test Client"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    pair_resp["token"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn streams_workspace_media_with_auth_byte_ranges_and_path_containment() {
    let parent = unique_temp_dir("helix-server-media");
    let workspace = parent.join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let payload: Vec<u8> = (0u8..64).collect();
    std::fs::write(workspace.join("demo.mp4"), &payload).unwrap();
    std::fs::write(parent.join("secret.mp4"), b"OUTSIDE_SECRET").unwrap();

    let (base_url, state) = start_test_server().await;
    let token = pair_device(&base_url, &state, "dev-media-1").await;

    let project = create_project(
        &state.db,
        "Stream Proj".to_string(),
        String::new(),
        String::new(),
        workspace.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&state.db, Some(project.id), "Stream Sess".to_string(), None)
        .await
        .expect("create session");

    let client = reqwest::Client::new();
    let endpoint = format!(
        "{}/api/sessions/{}/workspace-file-stream",
        base_url, session.id
    );

    // 1. Unauthenticated request -> 401 Unauthorized
    let unauth = client
        .get(format!("{}?path=demo.mp4", endpoint))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. Authenticated via Bearer header -> 200 OK full stream
    let full_header = client
        .get(format!("{}?path=demo.mp4", endpoint))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-media-1")
        .send()
        .await
        .unwrap();
    assert_eq!(full_header.status(), StatusCode::OK);
    assert_eq!(
        full_header.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(
        full_header.headers().get("accept-ranges").unwrap(),
        "bytes"
    );
    assert_eq!(
        full_header.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert_eq!(full_header.bytes().await.unwrap().as_ref(), payload.as_slice());

    // 3. Authenticated via query params -> 200 OK full stream
    let full_query = client
        .get(format!(
            "{}?path=demo.mp4&token={}&deviceId=dev-media-1",
            endpoint, token
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(full_query.status(), StatusCode::OK);
    assert_eq!(
        full_query.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(full_query.bytes().await.unwrap().as_ref(), payload.as_slice());

    // 4. Initial Range: bytes=0-15 -> 206 Partial Content
    let range_start = client
        .get(format!(
            "{}?path=demo.mp4&token={}&deviceId=dev-media-1",
            endpoint, token
        ))
        .header("Range", "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(range_start.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_start.headers().get("content-range").unwrap(),
        "bytes 0-15/64"
    );
    assert_eq!(range_start.headers().get("content-length").unwrap(), "16");
    assert_eq!(range_start.bytes().await.unwrap().as_ref(), &payload[0..=15]);

    // 5. Middle Range: bytes=16-31 -> 206 Partial Content
    let range_mid = client
        .get(format!("{}?path=demo.mp4", endpoint))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-media-1")
        .header("Range", "bytes=16-31")
        .send()
        .await
        .unwrap();
    assert_eq!(range_mid.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_mid.headers().get("content-range").unwrap(),
        "bytes 16-31/64"
    );
    assert_eq!(range_mid.headers().get("content-length").unwrap(), "16");
    assert_eq!(range_mid.bytes().await.unwrap().as_ref(), &payload[16..=31]);

    // 6. Suffix Range: bytes=-10 -> 206 Partial Content
    let range_suffix = client
        .get(format!("{}?path=demo.mp4", endpoint))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-media-1")
        .header("Range", "bytes=-10")
        .send()
        .await
        .unwrap();
    assert_eq!(range_suffix.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_suffix.headers().get("content-range").unwrap(),
        "bytes 54-63/64"
    );
    assert_eq!(range_suffix.headers().get("content-length").unwrap(), "10");
    assert_eq!(range_suffix.bytes().await.unwrap().as_ref(), &payload[54..=63]);

    // 7. Unsatisfiable Range: bytes=999999- -> 416 Range Not Satisfiable
    let range_unsat = client
        .get(format!("{}?path=demo.mp4", endpoint))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-media-1")
        .header("Range", "bytes=999999-")
        .send()
        .await
        .unwrap();
    assert_eq!(range_unsat.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        range_unsat.headers().get("content-range").unwrap(),
        "bytes */64"
    );

    // 8. Path traversal -> 403 Forbidden (never leaks outside file)
    let traversal = client
        .get(format!("{}?path=../secret.mp4", endpoint))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-media-1")
        .send()
        .await
        .unwrap();
    assert_eq!(traversal.status(), StatusCode::FORBIDDEN);
    let body_text = traversal.text().await.unwrap();
    assert!(!body_text.contains("OUTSIDE_SECRET"));

    let _ = std::fs::remove_dir_all(&parent);
}
