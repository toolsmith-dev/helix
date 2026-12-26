use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{
    create_project, create_session, read_session_workspace_file,
    read_session_workspace_file_for_download, resolve_session_workspace_media_source,
    resolve_session_workspace_path, save_session_workspace_file_to_dir, WorkspaceMediaSource,
};

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{}-{}-{}", prefix, std::process::id(), nanos));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[tokio::test]
async fn workspace_captain_can_open_preview_and_download_files_across_registered_projects_and_worktrees() {
    let base = unique_temp_dir("helix-issue115-captain");
    let project_a_dir = base.join("project-a");
    let project_b_dir = base.join("project-b");
    let child_worktree_dir = base.join("detached-worktree");
    let outside_dir = base.join("outside-secret");
    let download_dest = base.join("downloads");

    fs::create_dir_all(project_a_dir.join("src")).unwrap();
    fs::create_dir_all(&project_b_dir).unwrap();
    fs::create_dir_all(&child_worktree_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::create_dir_all(&download_dest).unwrap();

    let file_a = project_a_dir.join("src").join("lib.rs");
    fs::write(&file_a, "pub fn hello() -> &'static str { \"from-a\" }\n").unwrap();

    let video_b = project_b_dir.join("helix-captain-demo.mp4");
    let video_bytes = b"\x00\x00\x00\x18ftypmp42demo-video-bytes";
    fs::write(&video_b, video_bytes).unwrap();

    let worktree_file = child_worktree_dir.join("workstream-notes.md");
    fs::write(&worktree_file, "# Child Workstream Notes\n").unwrap();

    let outside_file = outside_dir.join("credentials.txt");
    fs::write(&outside_file, "TOP_SECRET_DO_NOT_EXPOSE").unwrap();

    let db = init_memory_db().await.expect("init memory db");

    let _proj_a = create_project(
        &db,
        "Project A".into(),
        String::new(),
        String::new(),
        project_a_dir.to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .await
    .expect("create project A");

    let _proj_b = create_project(
        &db,
        "Project B".into(),
        String::new(),
        String::new(),
        project_b_dir.to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .await
    .expect("create project B");

    // Create a Workspace Captain session (project_id = NULL, session_kind = "captain").
    let captain = create_session(&db, None, "Workspace Captain".into(), None)
        .await
        .expect("create workspace captain");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain.id)
        .execute(&db)
        .await
        .expect("set captain session_kind");

    // Create a child workstream session with a worktree outside the registered project directories.
    let child = create_session(&db, None, "Child Workstream".into(), None)
        .await
        .expect("create child session");
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_path = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(child_worktree_dir.to_string_lossy().as_ref())
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("link child worktree");

    // 1. Text file inside registered Project A
    let file_a_str = file_a.to_string_lossy().into_owned();
    let read_a = read_session_workspace_file(&db, captain.id.clone(), file_a_str.clone())
        .await
        .expect("Workspace Captain should read files inside registered Project A");
    assert!(read_a.content.contains("from-a"));
    assert_eq!(read_a.language, "rust");

    let resolved_a = resolve_session_workspace_path(&db, captain.id.clone(), file_a_str.clone())
        .await
        .expect("Workspace Captain should resolve files inside registered Project A");
    assert!(resolved_a.ends_with("lib.rs"));

    let dl_a =
        read_session_workspace_file_for_download(&db, captain.id.clone(), file_a_str.clone())
            .await
            .expect("Workspace Captain should download files inside registered Project A");
    assert_eq!(dl_a.name, "lib.rs");

    // 2. Video (.mp4) file inside registered Project B — both File Browser read and media stream
    let video_b_str = video_b.to_string_lossy().into_owned();
    let read_video = read_session_workspace_file(&db, captain.id.clone(), video_b_str.clone())
        .await
        .expect("Workspace Captain should open .mp4 inside registered Project B");
    assert_eq!(read_video.media_kind.as_deref(), Some("video"));
    assert_eq!(read_video.mime_type.as_deref(), Some("video/mp4"));

    let media_source =
        resolve_session_workspace_media_source(&db, None, captain.id.clone(), video_b_str.clone())
            .await
            .expect("Workspace Captain should stream .mp4 inside registered Project B");
    match media_source {
        WorkspaceMediaSource::LocalFile {
            mime_type,
            size_bytes,
            ..
        } => {
            assert_eq!(mime_type, "video/mp4");
            assert_eq!(size_bytes, video_bytes.len() as u64);
        }
        other => panic!("expected LocalFile media source, got {:?}", other),
    }

    let saved_video = save_session_workspace_file_to_dir(
        &db,
        captain.id.clone(),
        video_b_str.clone(),
        &download_dest,
    )
    .await
    .expect("Workspace Captain should save .mp4 inside registered Project B");
    assert_eq!(saved_video.file_name, "helix-captain-demo.mp4");
    assert!(PathBuf::from(&saved_video.saved_path).exists());

    // 3. File inside an active child workstream worktree
    let wt_file_str = worktree_file.to_string_lossy().into_owned();
    let read_wt = read_session_workspace_file(&db, captain.id.clone(), wt_file_str.clone())
        .await
        .expect("Workspace Captain should read files inside child workstream worktree");
    assert!(read_wt.content.contains("Child Workstream Notes"));

    let dl_wt =
        read_session_workspace_file_for_download(&db, captain.id.clone(), wt_file_str.clone())
            .await
            .expect("Workspace Captain should download files inside child workstream worktree");
    assert_eq!(dl_wt.name, "workstream-notes.md");

    // 4. Security check: paths outside all registered projects and child worktrees MUST be rejected
    let outside_str = outside_file.to_string_lossy().into_owned();

    let err_read = read_session_workspace_file(&db, captain.id.clone(), outside_str.clone())
        .await
        .expect_err("Workspace Captain must reject files outside all registered projects");
    assert!(
        err_read.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_read
    );

    let err_dl =
        read_session_workspace_file_for_download(&db, captain.id.clone(), outside_str.clone())
            .await
            .expect_err("Workspace Captain must reject downloading files outside registered projects");
    assert!(
        err_dl.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_dl
    );

    let err_media =
        resolve_session_workspace_media_source(&db, None, captain.id.clone(), outside_str.clone())
            .await
            .expect_err("Workspace Captain must reject streaming files outside registered projects");
    assert!(
        err_media.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_media
    );

    let err_save = save_session_workspace_file_to_dir(
        &db,
        captain.id.clone(),
        outside_str.clone(),
        &download_dest,
    )
    .await
    .expect_err("Workspace Captain must reject saving files outside registered projects");
    assert!(
        err_save.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_save
    );

    let err_resolve = resolve_session_workspace_path(&db, captain.id.clone(), outside_str)
        .await
        .expect_err("Workspace Captain must reject resolving files outside registered projects");
    assert!(
        err_resolve.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_resolve
    );

    // Path traversal from inside Project A to outside_dir MUST also be rejected
    let traversal_path = project_a_dir
        .join("..")
        .join("outside-secret")
        .join("credentials.txt")
        .to_string_lossy()
        .into_owned();
    let err_traversal = read_session_workspace_file(&db, captain.id.clone(), traversal_path)
        .await
        .expect_err("Workspace Captain must reject path traversal outside registered projects");
    assert!(
        err_traversal.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_traversal
    );

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn project_scoped_and_standard_sessions_still_reject_other_registered_projects() {
    let base = unique_temp_dir("helix-issue115-isolation");
    let project_a_dir = base.join("project-a");
    let project_b_dir = base.join("project-b");
    fs::create_dir_all(&project_a_dir).unwrap();
    fs::create_dir_all(&project_b_dir).unwrap();

    let file_a = project_a_dir.join("a.txt");
    let file_b = project_b_dir.join("b.txt");
    fs::write(&file_a, "project A content").unwrap();
    fs::write(&file_b, "project B secret").unwrap();

    let db = init_memory_db().await.expect("init memory db");

    let proj_a = create_project(
        &db,
        "Project A".into(),
        String::new(),
        String::new(),
        project_a_dir.to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .await
    .expect("create project A");

    let _proj_b = create_project(
        &db,
        "Project B".into(),
        String::new(),
        String::new(),
        project_b_dir.to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .await
    .expect("create project B");

    // 1. Standard session scoped to Project A
    let std_a = create_session(&db, Some(proj_a.id.clone()), "Std A".into(), None)
        .await
        .expect("create standard session A");

    let ok_a = read_session_workspace_file(
        &db,
        std_a.id.clone(),
        file_a.to_string_lossy().into_owned(),
    )
    .await
    .expect("project A session should read its own files");
    assert_eq!(ok_a.content, "project A content");

    let err_b = read_session_workspace_file(
        &db,
        std_a.id.clone(),
        file_b.to_string_lossy().into_owned(),
    )
    .await
    .expect_err("project A standard session must NOT read Project B files");
    assert!(
        err_b.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_b
    );

    let err_b_dl = read_session_workspace_file_for_download(
        &db,
        std_a.id.clone(),
        file_b.to_string_lossy().into_owned(),
    )
    .await
    .expect_err("project A standard session must NOT download Project B files");
    assert!(
        err_b_dl.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_b_dl
    );

    // 2. Project Captain scoped to Project A (project_id = Some(proj_a.id), session_kind = "captain")
    let proj_captain_a = create_session(&db, Some(proj_a.id.clone()), "Captain A".into(), None)
        .await
        .expect("create project captain A");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&proj_captain_a.id)
        .execute(&db)
        .await
        .expect("set project captain kind");

    let err_proj_captain_b = read_session_workspace_file(
        &db,
        proj_captain_a.id.clone(),
        file_b.to_string_lossy().into_owned(),
    )
    .await
    .expect_err("Project Captain scoped to Project A must NOT read Project B files");
    assert!(
        err_proj_captain_b.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_proj_captain_b
    );

    // 3. Standard non-captain session without a project (project_id = NULL, session_kind = "standard")
    let std_unscoped = create_session(&db, None, "Quick Chat".into(), None)
        .await
        .expect("create unscoped standard session");

    let err_unscoped_b = read_session_workspace_file(
        &db,
        std_unscoped.id.clone(),
        file_b.to_string_lossy().into_owned(),
    )
    .await
    .expect_err("standard unscoped session must NOT get Workspace Captain multi-project access");
    assert!(
        err_unscoped_b.contains("outside the workspace directory"),
        "unexpected error: {}",
        err_unscoped_b
    );

    let _ = fs::remove_dir_all(&base);
}
