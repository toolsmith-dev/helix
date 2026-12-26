use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use helix_core::db::init_memory_db;
use helix_core::service::{
    create_project, create_session, media_metadata_for_path, parse_http_byte_range,
    read_media_source_range_chunk, read_workspace_file_at, resolve_session_workspace_media_source,
    MediaRangeResponse, WorkspaceMediaSource,
};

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
fn detects_all_supported_video_and_audio_extensions() {
    let expected = [
        ("clip.mp4", Some(("video", "video/mp4"))),
        ("CLIP.MP4", Some(("video", "video/mp4"))),
        ("demo.webm", Some(("video", "video/webm"))),
        ("capture.mov", Some(("video", "video/quicktime"))),
        ("movie.m4v", Some(("video", "video/x-m4v"))),
        ("stream.ogv", Some(("video", "video/ogg"))),
        ("recording.mkv", Some(("video", "video/x-matroska"))),
        ("track.mp3", Some(("audio", "audio/mpeg"))),
        ("sound.wav", Some(("audio", "audio/wav"))),
        ("voice.ogg", Some(("audio", "audio/ogg"))),
        ("memo.m4a", Some(("audio", "audio/mp4"))),
        ("lossless.flac", Some(("audio", "audio/flac"))),
        ("readme.md", None),
        ("photo.png", None),
        ("archive.zip", None),
        ("noext", None),
    ];

    for (filename, want) in expected {
        assert_eq!(
            media_metadata_for_path(Path::new(filename)),
            want,
            "unexpected metadata for {}",
            filename
        );
    }
}

#[test]
fn read_workspace_file_at_returns_media_metadata_without_reading_large_payload() {
    let root = unique_temp_dir("helix-media-meta");
    let video_path = root.join("large_demo.mp4");
    // Create a 2 MB sparse/zeroed video file (> 512 KB text limit)
    let file = std::fs::File::create(&video_path).expect("create video file");
    let size: u64 = 2 * 1024 * 1024;
    file.set_len(size).expect("set video file length");
    drop(file);

    let audio_path = root.join("sub").join("voice.mp3");
    std::fs::create_dir_all(audio_path.parent().unwrap()).unwrap();
    std::fs::write(&audio_path, b"ID3\x04\x00fake-mp3-bytes").unwrap();

    let video_res = read_workspace_file_at(root.to_str().unwrap(), "large_demo.mp4")
        .expect("read video metadata");
    assert_eq!(video_res.media_kind.as_deref(), Some("video"));
    assert_eq!(video_res.mime_type.as_deref(), Some("video/mp4"));
    assert_eq!(video_res.size_bytes, size);
    assert!(video_res.content.is_empty());
    assert!(!video_res.truncated);
    assert!(video_res.is_binary);
    assert!(video_res.image_data_url.is_none());

    let audio_res = read_workspace_file_at(root.to_str().unwrap(), "sub/voice.mp3")
        .expect("read audio metadata");
    assert_eq!(audio_res.media_kind.as_deref(), Some("audio"));
    assert_eq!(audio_res.mime_type.as_deref(), Some("audio/mpeg"));
    assert_eq!(audio_res.size_bytes, 19);
    assert!(audio_res.content.is_empty());
    assert!(!audio_res.truncated);
    assert!(audio_res.is_binary);

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn media_resolution_enforces_workspace_path_containment() {
    let parent = unique_temp_dir("helix-media-contain");
    let workspace = parent.join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let outside_file = parent.join("escape.mp4");
    std::fs::write(&outside_file, b"SECRET_VIDEO_BYTES").unwrap();

    let inside_file = workspace.join("ok.mp4");
    std::fs::write(&inside_file, b"ALLOWED_VIDEO_BYTES").unwrap();

    // Direct `read_workspace_file_at` rejects both relative traversal and outside absolute path
    let err_rel = read_workspace_file_at(workspace.to_str().unwrap(), "../escape.mp4")
        .expect_err("relative traversal must be rejected");
    assert!(err_rel.contains("outside the workspace directory"), "got: {}", err_rel);

    let err_abs = read_workspace_file_at(
        workspace.to_str().unwrap(),
        outside_file.to_str().unwrap(),
    )
    .expect_err("absolute outside path must be rejected");
    assert!(err_abs.contains("outside the workspace directory"), "got: {}", err_abs);

    // Session media resolver enforces the same containment
    let db = init_memory_db().await.expect("init db");
    let project = create_project(
        &db,
        "Media Proj".to_string(),
        String::new(),
        String::new(),
        workspace.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id), "Media Sess".to_string(), None)
        .await
        .expect("create session");

    let err_stream_rel = resolve_session_workspace_media_source(
        &db,
        None,
        session.id.clone(),
        "../escape.mp4".to_string(),
    )
    .await
    .expect_err("stream traversal must be rejected");
    assert!(
        err_stream_rel.contains("outside the workspace directory"),
        "got: {}",
        err_stream_rel
    );

    let err_stream_abs = resolve_session_workspace_media_source(
        &db,
        None,
        session.id.clone(),
        outside_file.to_string_lossy().to_string(),
    )
    .await
    .expect_err("stream absolute outside path must be rejected");
    assert!(
        err_stream_abs.contains("outside the workspace directory"),
        "got: {}",
        err_stream_abs
    );

    let ok_src = resolve_session_workspace_media_source(
        &db,
        None,
        session.id.clone(),
        "ok.mp4".to_string(),
    )
    .await
    .expect("resolve inside file");
    match ok_src {
        WorkspaceMediaSource::LocalFile {
            size_bytes,
            mime_type,
            ..
        } => {
            assert_eq!(size_bytes, 19);
            assert_eq!(mime_type, "video/mp4");
        }
        WorkspaceMediaSource::InMemory { .. } => panic!("expected LocalFile source"),
    }

    let _ = std::fs::remove_dir_all(&parent);
}

#[test]
fn parses_http_byte_ranges_per_rfc_9110() {
    // Explicit range
    assert_eq!(parse_http_byte_range("bytes=0-99", 200), Ok(Some((0, 99))));
    // Open-ended range
    assert_eq!(parse_http_byte_range("bytes=50-", 200), Ok(Some((50, 199))));
    // Suffix range
    assert_eq!(parse_http_byte_range("bytes=-20", 200), Ok(Some((180, 199))));
    // Suffix larger than total clamps to 0
    assert_eq!(parse_http_byte_range("bytes=-500", 200), Ok(Some((0, 199))));
    // End past EOF clamps to total - 1
    assert_eq!(parse_http_byte_range("bytes=150-999", 200), Ok(Some((150, 199))));
    // Case-insensitive unit
    assert_eq!(parse_http_byte_range("BYTES=0-0", 1), Ok(Some((0, 0))));

    // Unsatisfiable / malformed ranges
    assert_eq!(parse_http_byte_range("bytes=200-", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=250-300", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=100-50", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=0-0", 0), Err(()));
    assert_eq!(parse_http_byte_range("bytes=-0", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=-", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=abc-def", 200), Err(()));
    assert_eq!(parse_http_byte_range("bytes=0-10, 20-30", 200), Err(()));

    // Non-bytes range unit is ignored per RFC
    assert_eq!(parse_http_byte_range("items=0-5", 200), Ok(None));
    assert_eq!(parse_http_byte_range("invalidheader", 200), Ok(None));
}

#[tokio::test]
async fn read_media_source_range_chunk_serves_exact_slices_and_caps_open_ranges() {
    let dir = unique_temp_dir("helix-media-chunks");
    let file_path = dir.join("sample.webm");
    let payload: Vec<u8> = (0u8..100).collect();
    std::fs::write(&file_path, &payload).unwrap();

    let source = WorkspaceMediaSource::LocalFile {
        path: file_path.clone(),
        size_bytes: payload.len() as u64,
        mime_type: "video/webm".to_string(),
    };

    // Full read (no Range header)
    let full = read_media_source_range_chunk(&source, None, Some(16))
        .await
        .expect("full read");
    assert_eq!(
        full,
        MediaRangeResponse::Full {
            bytes: payload.clone(),
            total_size: 100,
            mime_type: "video/webm".to_string(),
        }
    );

    // Explicit partial range
    let partial = read_media_source_range_chunk(&source, Some("bytes=10-25"), Some(8))
        .await
        .expect("partial read");
    assert_eq!(
        partial,
        MediaRangeResponse::Partial {
            bytes: payload[10..=25].to_vec(),
            start: 10,
            end: 25,
            total_size: 100,
            mime_type: "video/webm".to_string(),
        }
    );

    // Open-ended range capped by max_open_chunk_bytes
    let capped = read_media_source_range_chunk(&source, Some("bytes=20-"), Some(16))
        .await
        .expect("open capped read");
    assert_eq!(
        capped,
        MediaRangeResponse::Partial {
            bytes: payload[20..=35].to_vec(),
            start: 20,
            end: 35,
            total_size: 100,
            mime_type: "video/webm".to_string(),
        }
    );

    // Suffix range
    let suffix = read_media_source_range_chunk(&source, Some("bytes=-10"), Some(16))
        .await
        .expect("suffix read");
    assert_eq!(
        suffix,
        MediaRangeResponse::Partial {
            bytes: payload[90..=99].to_vec(),
            start: 90,
            end: 99,
            total_size: 100,
            mime_type: "video/webm".to_string(),
        }
    );

    // Unsatisfiable range -> 416
    let unsat = read_media_source_range_chunk(&source, Some("bytes=500-"), Some(16))
        .await
        .expect("unsatisfiable response");
    assert_eq!(
        unsat,
        MediaRangeResponse::RangeNotSatisfiable {
            total_size: 100,
            mime_type: "video/webm".to_string(),
        }
    );

    let _ = std::fs::remove_dir_all(&dir);
}
