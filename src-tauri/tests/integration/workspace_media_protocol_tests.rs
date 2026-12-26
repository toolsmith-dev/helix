use std::time::{SystemTime, UNIX_EPOCH};

use helix_acp_harness_lib::media_protocol::{
    build_media_protocol_response, parse_media_protocol_uri, ParsedMediaRequest,
};
use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use tauri::http::{header, StatusCode};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{}-{}-{}", prefix, std::process::id(), nanos));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn parses_custom_protocol_uris_across_platforms() {
    // macOS / Linux scheme URI with URL-encoded spaces and subdirectories
    let unix_uri =
        "helix-media://localhost/sessions/sess-123/workspace-file-stream?path=videos%2Fdemo%20clip%20%2B%20v2.mp4";
    assert_eq!(
        parse_media_protocol_uri(unix_uri).expect("parse unix uri"),
        ParsedMediaRequest {
            session_id: "sess-123".to_string(),
            path: "videos/demo clip + v2.mp4".to_string(),
        }
    );

    // Windows http://<scheme>.localhost URI
    let win_uri =
        "http://helix-media.localhost/sessions/sess-456/workspace-file-stream?path=audio%2Ftrack.mp3";
    assert_eq!(
        parse_media_protocol_uri(win_uri).expect("parse windows uri"),
        ParsedMediaRequest {
            session_id: "sess-456".to_string(),
            path: "audio/track.mp3".to_string(),
        }
    );

    // Shorthand /sessions/{id}?path=...
    let short_uri = "/sessions/sess-789?path=clip.webm";
    assert_eq!(
        parse_media_protocol_uri(short_uri).expect("parse short uri"),
        ParsedMediaRequest {
            session_id: "sess-789".to_string(),
            path: "clip.webm".to_string(),
        }
    );

    // Missing path query param -> error
    assert!(parse_media_protocol_uri("helix-media://localhost/sessions/sess-123/workspace-file-stream").is_err());
    // Missing session segment -> error
    assert!(parse_media_protocol_uri("helix-media://localhost/unknown/path?path=a.mp4").is_err());
}

#[tokio::test]
async fn media_protocol_serves_200_206_chunking_416_and_rejects_traversal() {
    let parent = unique_temp_dir("helix-tauri-media-proto");
    let workspace = parent.join("ws");
    std::fs::create_dir_all(workspace.join("media files")).unwrap();

    let payload: Vec<u8> = (0u8..80).collect();
    std::fs::write(workspace.join("media files").join("my clip.mp4"), &payload).unwrap();
    std::fs::write(parent.join("outside.mp4"), b"SECRET").unwrap();

    let db = init_memory_db().await.expect("init db");
    let project = create_project(
        &db,
        "Proto Proj".to_string(),
        String::new(),
        String::new(),
        workspace.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id), "Proto Sess".to_string(), None)
        .await
        .expect("create session");

    let valid_uri = format!(
        "helix-media://localhost/sessions/{}/workspace-file-stream?path=media%20files%2Fmy%20clip.mp4",
        session.id
    );

    // 1. Full 200 OK response
    let full = build_media_protocol_response(&db, None, &valid_uri, None, Some(16)).await;
    assert_eq!(full.status(), StatusCode::OK);
    assert_eq!(full.headers().get(header::CONTENT_TYPE).unwrap(), "video/mp4");
    assert_eq!(full.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
    assert_eq!(full.headers().get(header::CONTENT_LENGTH).unwrap(), "80");
    assert_eq!(
        full.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
        "*"
    );
    assert_eq!(full.body().as_slice(), payload.as_slice());

    // 2. Open-ended 206 Partial Content chunking (capped to 16 bytes)
    let partial =
        build_media_protocol_response(&db, None, &valid_uri, Some("bytes=10-"), Some(16)).await;
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        partial.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes 10-25/80"
    );
    assert_eq!(partial.headers().get(header::CONTENT_LENGTH).unwrap(), "16");
    assert_eq!(partial.body().as_slice(), &payload[10..=25]);

    // 3. Unsatisfiable range -> 416
    let unsat =
        build_media_protocol_response(&db, None, &valid_uri, Some("bytes=1000-"), Some(16)).await;
    assert_eq!(unsat.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        unsat.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes */80"
    );

    // 4. Missing path query param -> 400
    let bad_uri = format!(
        "helix-media://localhost/sessions/{}/workspace-file-stream",
        session.id
    );
    let bad = build_media_protocol_response(&db, None, &bad_uri, None, Some(16)).await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    // 5. Path traversal -> 403 Forbidden
    let escape_uri = format!(
        "helix-media://localhost/sessions/{}/workspace-file-stream?path=..%2Foutside.mp4",
        session.id
    );
    let forbidden = build_media_protocol_response(&db, None, &escape_uri, None, Some(16)).await;
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    assert_ne!(forbidden.body().as_slice(), b"SECRET");

    let _ = std::fs::remove_dir_all(&parent);
}
