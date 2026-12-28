use helix_core::service::{
    build_prompt_blocks_for_attachments, decode_base64, PromptAttachment,
    PromptAttachmentCapabilities,
};
use std::fs;

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn temp_uploads_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-attachments-test-{}-{}",
        name,
        uuid::Uuid::new_v4()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn decode_base64_handles_standard_whitespace_and_invalid() {
    assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
    assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
    assert_eq!(decode_base64("SGVs\nbG8s\r\nIHdvcmxkIQ==").unwrap(), b"Hello, world!");
    assert_eq!(decode_base64("AQID").unwrap(), vec![1, 2, 3]);
    assert!(decode_base64("abc").is_err());
    assert!(decode_base64("SGVsbG8!").is_err());
}

#[test]
fn image_uses_native_block_when_supported_and_stages_when_not() {
    let root = temp_uploads_dir("image");
    let att = PromptAttachment {
        kind: "image".to_string(),
        data: "AQID".to_string(),
        mime_type: "image/png".to_string(),
        name: Some("shot.png".to_string()),
        size: Some(3),
        ..Default::default()
    };

    let supported = build_prompt_blocks_for_attachments(
        "s1",
        "check".to_string(),
        Some(vec![att.clone()]),
        PromptAttachmentCapabilities {
            supports_images: true,
            supports_audio: false,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(supported.len(), 2);
    assert_eq!(supported[1].kind, "image");
    assert_eq!(supported[1].data.as_deref(), Some("AQID"));

    let unsupported = build_prompt_blocks_for_attachments(
        "s1",
        "check".to_string(),
        Some(vec![att]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(unsupported.len(), 2);
    assert_eq!(unsupported[1].kind, "text");
    let note = unsupported[1].text.as_deref().unwrap();
    assert!(note.contains("shot.png"));
    assert!(note.contains("saved at:"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn audio_uses_native_block_when_supported() {
    let root = temp_uploads_dir("audio");
    let att = PromptAttachment {
        kind: "file".to_string(),
        data: "AQID".to_string(),
        mime_type: "audio/mpeg".to_string(),
        name: Some("clip.mp3".to_string()),
        size: Some(3),
        ..Default::default()
    };

    let blocks = build_prompt_blocks_for_attachments(
        "s1",
        "listen".to_string(),
        Some(vec![att]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: true,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[1].kind, "audio");
    assert_eq!(blocks[1].mime_type.as_deref(), Some("audio/mpeg"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn text_file_inlines_as_fenced_text_or_embedded_resource() {
    let root = temp_uploads_dir("text");
    let content = "fn main() {\n    println!(\"hi\");\n}\n";
    let att = PromptAttachment {
        kind: "file".to_string(),
        data: encode_base64(content.as_bytes()),
        mime_type: "text/plain".to_string(),
        name: Some("main.rs".to_string()),
        size: Some(content.len() as u64),
        ..Default::default()
    };

    let inline_blocks = build_prompt_blocks_for_attachments(
        "s1",
        "review".to_string(),
        Some(vec![att.clone()]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(inline_blocks.len(), 2);
    assert_eq!(inline_blocks[1].kind, "text");
    let text = inline_blocks[1].text.as_deref().unwrap();
    assert!(text.contains("main.rs"));
    assert!(text.contains("```rs"));
    assert!(text.contains("println!(\"hi\")"));

    let resource_blocks = build_prompt_blocks_for_attachments(
        "s1",
        "review".to_string(),
        Some(vec![att]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: true,
        },
        &root,
    );
    assert_eq!(resource_blocks.len(), 2);
    assert_eq!(resource_blocks[1].kind, "resource");
    let res = resource_blocks[1].resource.as_ref().unwrap();
    assert!(res.uri.starts_with("file://"));
    assert_eq!(res.text.as_deref(), Some(content));
    assert!(res.blob.is_none());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn binary_file_stages_bytes_and_adds_blob_when_embedded_context_supported() {
    let root = temp_uploads_dir("binary");
    let pdf_bytes = b"%PDF-1.4\x00\x01\x02\x03binary";
    let b64 = encode_base64(pdf_bytes);
    let att = PromptAttachment {
        kind: "file".to_string(),
        data: b64.clone(),
        mime_type: "application/pdf".to_string(),
        name: Some("report.pdf".to_string()),
        size: Some(pdf_bytes.len() as u64),
        ..Default::default()
    };

    let blocks_no_ec = build_prompt_blocks_for_attachments(
        "s1",
        "summarize".to_string(),
        Some(vec![att.clone()]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(blocks_no_ec.len(), 2);
    assert_eq!(blocks_no_ec[1].kind, "text");
    assert!(blocks_no_ec[1]
        .text
        .as_deref()
        .unwrap()
        .contains("report.pdf"));

    // Verify staged file bytes on disk match original PDF bytes
    let session_dir = root.join("s1");
    let staged_files: Vec<_> = fs::read_dir(&session_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(staged_files.len(), 1);
    assert_eq!(fs::read(&staged_files[0]).unwrap(), pdf_bytes);

    let blocks_ec = build_prompt_blocks_for_attachments(
        "s1",
        "summarize".to_string(),
        Some(vec![att]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: true,
        },
        &root,
    );
    assert_eq!(blocks_ec.len(), 3);
    assert_eq!(blocks_ec[1].kind, "resource");
    assert_eq!(
        blocks_ec[1].resource.as_ref().unwrap().blob.as_deref(),
        Some(b64.as_str())
    );
    assert_eq!(blocks_ec[2].kind, "text");
    assert!(blocks_ec[2].text.as_deref().unwrap().contains("saved at:"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn path_traversal_filename_is_sanitized_inside_uploads_root() {
    let root = temp_uploads_dir("traversal");
    let att = PromptAttachment {
        kind: "file".to_string(),
        data: encode_base64(b"safe"),
        mime_type: "text/plain".to_string(),
        name: Some("../../evil.txt".to_string()),
        size: Some(4),
        ..Default::default()
    };

    let blocks = build_prompt_blocks_for_attachments(
        "../sess",
        "hi".to_string(),
        Some(vec![att]),
        PromptAttachmentCapabilities {
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
        },
        &root,
    );
    assert_eq!(blocks.len(), 2);
    let session_dir = root.join("sess");
    assert!(session_dir.exists());
    let entries: Vec<_> = fs::read_dir(&session_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries.len(), 1);
    assert!(entries[0].ends_with("evil.txt"));

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn disk_store_deduplicates_blobs_generates_thumbnails_and_cleans_up_on_delete() {
    use helix_core::attachments::{
        cleanup_attachments, get_storage_stats, read_attachment_bytes, save_attachment,
        AttachmentStore,
    };
    use helix_core::db::init_memory_db;
    use helix_core::secrets::SecretStore;
    use helix_core::service::{
        create_message_with_store, create_session, delete_session, AcpSessionManager,
    };
    use std::io::Cursor;
    use std::sync::Arc;

    // Create a real 640x480 PNG image in memory.
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_fn(640, 480, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        });
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .expect("encode PNG");
    }

    let data_dir = temp_uploads_dir("disk-store");
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(SecretStore::default()),
        data_dir.clone(),
    );
    let store: &AttachmentStore = &acp.attachment_store;

    let s1 = create_session(&db, None, "S1".to_string(), None)
        .await
        .unwrap();
    let s2 = create_session(&db, None, "S2".to_string(), None)
        .await
        .unwrap();

    // Save the same PNG to two different sessions -> deduplicated on disk, JPEG thumbnail generated.
    let rec1 = save_attachment(
        &db,
        store,
        Some(&s1.id),
        None,
        &png_bytes,
        "image/png",
        Some("screen.png"),
        Some("image"),
    )
    .await
    .unwrap();
    let rec2 = save_attachment(
        &db,
        store,
        Some(&s2.id),
        None,
        &png_bytes,
        "image/png",
        Some("screen-copy.png"),
        Some("image"),
    )
    .await
    .unwrap();

    assert_eq!(rec1.sha256, rec2.sha256);
    assert_eq!(rec1.width, Some(640));
    assert_eq!(rec1.height, Some(480));
    assert!(rec1.thumb_rel_path.is_some(), "expected JPEG thumbnail");

    let (thumb_bytes, thumb_mime, _, thumb_variant) =
        read_attachment_bytes(&db, store, &rec1.id, "thumb")
            .await
            .unwrap();
    assert_eq!(thumb_mime, "image/jpeg");
    assert_eq!(thumb_variant, "thumb");
    let thumb_img = image::load_from_memory(&thumb_bytes).unwrap();
    assert!(thumb_img.width() <= 360 && thumb_img.height() <= 360);

    let (full_bytes, full_mime, _, full_variant) =
        read_attachment_bytes(&db, store, &rec1.id, "full")
            .await
            .unwrap();
    assert_eq!(full_mime, "image/png");
    assert_eq!(full_variant, "full");
    assert_eq!(full_bytes, png_bytes);

    // create_message_with_store should persist inline base64 to disk and strip `data` from SQLite.
    let inline_b64 = encode_base64(&png_bytes);
    let msg = create_message_with_store(
        &db,
        &acp,
        s1.id.clone(),
        "user".to_string(),
        "Check this".to_string(),
        Some(vec![PromptAttachment {
            kind: "image".to_string(),
            data: inline_b64,
            mime_type: "image/png".to_string(),
            name: Some("inline.png".to_string()),
            size: Some(png_bytes.len() as u64),
            ..Default::default()
        }]),
    )
    .await
    .unwrap();
    assert!(
        !msg.attachments.contains("\"data\""),
        "SQLite message row should not contain inline base64 data: {}",
        msg.attachments
    );
    assert!(msg.attachments.contains("\"hasThumbnail\":true"));
    assert!(
        msg.metadata_json.is_none(),
        "human composer message via create_message_with_store must stay plain, got {:?}",
        msg.metadata_json
    );

    let stats = get_storage_stats(&db, store).await.unwrap();
    assert_eq!(stats.total_count, 3);
    assert_eq!(stats.unique_blob_count, 1);
    assert!(stats.total_blob_bytes > 0);
    assert!(stats.total_thumb_bytes > 0);

    // Deleting s1 leaves the shared blob on disk because s2 still references it.
    let blob_abs = store.resolve_path(&rec1.blob_rel_path).unwrap();
    let thumb_abs = store
        .resolve_path(rec1.thumb_rel_path.as_deref().unwrap())
        .unwrap();
    delete_session(&db, &acp, s1.id.clone()).await.unwrap();
    assert!(blob_abs.exists(), "shared blob must remain while s2 references it");

    // Deleting s2 removes the last reference -> blob & thumbnail deleted from disk.
    delete_session(&db, &acp, s2.id.clone()).await.unwrap();
    assert!(!blob_abs.exists(), "unreferenced blob should be deleted");
    assert!(!thumb_abs.exists(), "unreferenced thumbnail should be deleted");

    // Write an orphan file: default cleanup_attachments respects the grace period so freshly
    // written files aren't raced with in-flight uploads; zero-grace cleanup sweeps it.
    let orphan_path = store.root_dir().join("blobs").join("ff").join("orphan.bin");
    fs::create_dir_all(orphan_path.parent().unwrap()).unwrap();
    fs::write(&orphan_path, b"orphan-data").unwrap();
    let grace_cleanup = cleanup_attachments(&db, store, None).await.unwrap();
    assert_eq!(grace_cleanup.removed_blob_files, 0);
    assert!(orphan_path.exists(), "freshly written file should be protected by grace window");

    let cleanup = helix_core::attachments::cleanup_attachments_with_grace(
        &db,
        store,
        None,
        std::time::Duration::ZERO,
    )
    .await
    .unwrap();
    assert_eq!(cleanup.removed_blob_files, 1);
    assert!(cleanup.freed_bytes >= 11);
    assert!(!orphan_path.exists());

    let _ = fs::remove_dir_all(&data_dir);
}

#[test]
fn attachment_store_validation_svg_corrupt_oversized_and_path_traversal() {
    use helix_core::attachments::{AttachmentStore, MAX_ATTACHMENT_UPLOAD_BYTES};

    let root = temp_uploads_dir("store-validation");
    let store = AttachmentStore::new(root.clone());

    // Empty bytes rejected.
    assert!(store.store_bytes(b"", "text/plain", Some("empty.txt"), None).is_err());

    // Oversized (>25 MB) payload rejected.
    let oversized = vec![0u8; MAX_ATTACHMENT_UPLOAD_BYTES + 1];
    assert!(store
        .store_bytes(&oversized, "application/octet-stream", Some("big.bin"), None)
        .is_err());

    // SVG is stored as image without generating a raster thumbnail.
    let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>";
    let svg_info = store
        .store_bytes(svg, "image/svg+xml", Some("icon.svg"), Some("image"))
        .unwrap();
    assert_eq!(svg_info.kind, "image");
    assert!(svg_info.thumb_rel_path.is_none(), "SVG should not generate a JPEG thumbnail");
    assert!(store.resolve_path(&svg_info.blob_rel_path).unwrap().exists());

    // Corrupt image bytes fall back gracefully without failing upload.
    let corrupt_info = store
        .store_bytes(b"not-a-valid-png", "image/png", Some("bad.png"), Some("image"))
        .unwrap();
    assert_eq!(corrupt_info.kind, "image");
    assert!(corrupt_info.thumb_rel_path.is_none());
    assert!(corrupt_info.width.is_none());
    assert!(corrupt_info.height.is_none());

    // Path traversal and absolute paths rejected by resolve_path.
    assert!(store.resolve_path("../escape.txt").is_err());
    assert!(store.resolve_path("blobs/../../escape.txt").is_err());
    #[cfg(windows)]
    assert!(store.resolve_path("C:\\Windows\\system.ini").is_err());
    #[cfg(not(windows))]
    assert!(store.resolve_path("/etc/passwd").is_err());

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn independent_ref_counting_project_message_delete_and_empty_id_guard() {
    use helix_core::attachments::{
        cleanup_attachments_with_grace, save_attachment, AttachmentStore,
    };
    use helix_core::db::init_memory_db;
    use helix_core::secrets::SecretStore;
    use helix_core::service::{
        create_message_with_store, create_project, create_session, delete_message, delete_project,
        delete_session, AcpSessionManager,
    };
    use std::io::Cursor;
    use std::sync::Arc;

    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_fn(64, 64, |_, _| image::Rgba([10, 20, 30, 255]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();
    }

    let data_dir = temp_uploads_dir("refcount-delete");
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(SecretStore::default()),
        data_dir.clone(),
    );
    let store: &AttachmentStore = &acp.attachment_store;

    // 1. Same bytes uploaded with different extensions -> independent blob_rel_path & thumb_rel_path ref-counting.
    let s1 = create_session(&db, None, "S1".to_string(), None).await.unwrap();
    let s2 = create_session(&db, None, "S2".to_string(), None).await.unwrap();

    let rec_png = save_attachment(
        &db,
        store,
        Some(&s1.id),
        None,
        &png_bytes,
        "image/png",
        Some("photo.png"),
        Some("image"),
    )
    .await
    .unwrap();
    let rec_bin = save_attachment(
        &db,
        store,
        Some(&s2.id),
        None,
        &png_bytes,
        "application/octet-stream",
        Some("raw.bin"),
        Some("file"),
    )
    .await
    .unwrap();

    assert_eq!(rec_png.sha256, rec_bin.sha256);
    assert_ne!(rec_png.blob_rel_path, rec_bin.blob_rel_path);
    assert!(rec_png.thumb_rel_path.is_some());
    assert!(rec_bin.thumb_rel_path.is_none());

    let png_blob = store.resolve_path(&rec_png.blob_rel_path).unwrap();
    let png_thumb = store
        .resolve_path(rec_png.thumb_rel_path.as_deref().unwrap())
        .unwrap();
    let bin_blob = store.resolve_path(&rec_bin.blob_rel_path).unwrap();

    // Deleting s1 must remove the .png blob & its thumbnail even though s2 shares sha256 via .bin.
    delete_session(&db, &acp, s1.id.clone()).await.unwrap();
    assert!(!png_blob.exists(), ".png blob should be deleted when no row references it");
    assert!(!png_thumb.exists(), "thumbnail should be deleted when no row references it");
    assert!(bin_blob.exists(), ".bin blob must remain while s2 references it");

    delete_session(&db, &acp, s2.id.clone()).await.unwrap();
    assert!(!bin_blob.exists());

    // 2. delete_message cleans up linked attachment rows and disk blobs.
    let s_msg = create_session(&db, None, "S-msg".to_string(), None).await.unwrap();
    let msg = create_message_with_store(
        &db,
        &acp,
        s_msg.id.clone(),
        "user".to_string(),
        "with empty id".to_string(),
        Some(vec![PromptAttachment {
            // Empty id must be ignored so inline data is persisted instead of stripped.
            id: Some("   ".to_string()),
            kind: "file".to_string(),
            data: encode_base64(b"message-specific-payload"),
            mime_type: "text/plain".to_string(),
            name: Some("note.txt".to_string()),
            size: Some(24),
            ..Default::default()
        }]),
    )
    .await
    .unwrap();
    let parsed_atts: Vec<PromptAttachment> = serde_json::from_str(&msg.attachments).unwrap();
    assert_eq!(parsed_atts.len(), 1);
    let stored_att_id = parsed_atts[0].id.as_deref().expect("empty id should be replaced with stored id");
    assert!(!stored_att_id.trim().is_empty());
    let att_rec = helix_core::attachments::get_attachment(&db, stored_att_id)
        .await
        .unwrap()
        .unwrap();
    let msg_blob = store.resolve_path(&att_rec.blob_rel_path).unwrap();
    assert!(msg_blob.exists());

    delete_message(&db, &acp, msg.id.clone()).await.unwrap();
    assert!(
        helix_core::attachments::get_attachment(&db, stored_att_id)
            .await
            .unwrap()
            .is_none(),
        "attachment row should be deleted on delete_message"
    );
    assert!(!msg_blob.exists(), "attachment blob should be deleted on delete_message");

    // 3. delete_project cleans up attachments for all sessions in the project.
    let proj = create_project(
        &db,
        "P1".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sp = create_session(&db, Some(proj.id.clone()), "SP".to_string(), None)
        .await
        .unwrap();
    let proj_rec = save_attachment(
        &db,
        store,
        Some(&sp.id),
        None,
        b"project-scoped-file",
        "text/plain",
        Some("proj.txt"),
        Some("file"),
    )
    .await
    .unwrap();
    let proj_blob = store.resolve_path(&proj_rec.blob_rel_path).unwrap();
    assert!(proj_blob.exists());

    delete_project(&db, &acp, proj.id.clone()).await.unwrap();
    assert!(!proj_blob.exists(), "project session attachment blob should be deleted");
    assert!(helix_core::attachments::get_attachment(&db, &proj_rec.id)
        .await
        .unwrap()
        .is_none());

    // 4. cleanup_attachments prunes dangling rows whose session no longer exists.
    let dangling_rec = save_attachment(
        &db,
        store,
        Some("deleted-session-id"),
        None,
        b"dangling-file",
        "text/plain",
        Some("dangling.txt"),
        Some("file"),
    )
    .await
    .unwrap();
    let dangling_blob = store.resolve_path(&dangling_rec.blob_rel_path).unwrap();
    assert!(dangling_blob.exists());

    let cleaned = cleanup_attachments_with_grace(&db, store, None, std::time::Duration::ZERO)
        .await
        .unwrap();
    assert_eq!(cleaned.removed_db_rows, 1);
    assert_eq!(cleaned.removed_blob_files, 1);
    assert!(!dangling_blob.exists());

    let _ = fs::remove_dir_all(&data_dir);
}
