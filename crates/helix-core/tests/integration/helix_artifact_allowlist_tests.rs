use std::fs;
use std::path::{Path, PathBuf};

use helix_core::service::{
    helix_artifact_dir_candidates_from, is_allowed_agent_artifact_path_with_artifact_dirs,
    is_allowed_copilot_session_image_path_with_roots,
    is_allowed_external_image_path_with_artifact_dirs, read_workspace_file_at_with_artifact_dirs,
    read_workspace_file_with_roots_and_extra_image_dirs,
    resolve_workspace_path_at_with_artifact_dirs,
    resolve_workspace_path_with_roots_and_extra_image_dirs,
};

struct NonTempTestDir {
    path: PathBuf,
}

impl NonTempTestDir {
    fn new(tag: &str) -> Self {
        // Place outside std::env::temp_dir() so tests prove Helix app-data
        // artifact allowlisting works independently of the temp-dir image rule.
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("target")
            .join(format!(
                "helix-test-artifact-allowlist-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
        fs::create_dir_all(&base).unwrap();
        Self { path: base }
    }
}

impl Drop for NonTempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn helix_artifact_dir_candidates_include_helix_app_dirs_and_safe_subdirs_never_roots() {
    let home = Path::new(r"C:\Users\alice");
    let xdg = Path::new(r"C:\xdg-data");
    let local = Path::new(r"C:\Users\alice\AppData\Local");
    let roaming = Path::new(r"C:\Users\alice\AppData\Roaming");

    let candidates =
        helix_artifact_dir_candidates_from(Some(home), Some(xdg), Some(local), Some(roaming));

    let bases = [
        xdg.to_path_buf(),
        home.join(".local").join("share"),
        home.join("Library").join("Application Support"),
        local.to_path_buf(),
        roaming.to_path_buf(),
    ];
    let app_dirs = ["Helix", "helix-server", "com.toolsmithdev.helix"];
    let subdirs = [
        "previews",
        "mockups",
        "research",
        "desktop-screenshots",
        "browser-screenshots",
    ];

    for base in &bases {
        for app_dir in &app_dirs {
            let root = base.join(app_dir);
            assert!(
                !candidates.contains(&root),
                "app-data root {} must never be allowlisted directly",
                root.display()
            );
            for sub in &subdirs {
                let expected = root.join(sub);
                assert!(
                    candidates.contains(&expected),
                    "expected safe artifact subdir {} to be allowlisted",
                    expected.display()
                );
            }
        }
    }

    assert!(helix_artifact_dir_candidates_from(None, None, None, None).is_empty());
}

#[test]
fn helix_appdata_artifact_subdirs_allow_and_reject_db_and_traversal() {
    let sandbox = NonTempTestDir::new("localappdata-helix");
    let workspace = sandbox.path.join("workspace");
    let fake_local_app_data = sandbox.path.join("AppData").join("Local");
    let helix_root = fake_local_app_data.join("Helix");
    let helix_server_root = fake_local_app_data.join("helix-server");
    let tauri_id_root = fake_local_app_data.join("com.toolsmithdev.helix");

    let previews_pr_dir = helix_root.join("previews").join("pr-395");
    let mockups_dir = helix_root.join("mockups");
    let research_dir = helix_root.join("research");
    let desktop_shots_dir = helix_root.join("desktop-screenshots");
    let browser_shots_dir = helix_root.join("browser-screenshots");
    let logs_dir = helix_root.join("logs");
    let server_previews_dir = helix_server_root.join("previews");
    let tauri_research_dir = tauri_id_root.join("research");

    for dir in [
        &workspace,
        &previews_pr_dir,
        &mockups_dir,
        &research_dir,
        &desktop_shots_dir,
        &browser_shots_dir,
        &logs_dir,
        &server_previews_dir,
        &tauri_research_dir,
    ] {
        fs::create_dir_all(dir).unwrap();
    }

    let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    // Allowed artifact files under %LOCALAPPDATA%\Helix\{previews,mockups,research,desktop-screenshots,browser-screenshots}
    let preview_png = previews_pr_dir.join("shot.png");
    let mockup_html = mockups_dir.join("index.html");
    let research_md = research_dir.join("design.md");
    let desktop_png = desktop_shots_dir.join("screen.png");
    let browser_png = browser_shots_dir.join("page.png");
    let server_preview_png = server_previews_dir.join("server-shot.png");
    let tauri_research_md = tauri_research_dir.join("notes.md");

    // Forbidden files under %LOCALAPPDATA%\Helix root and non-allowlisted subdirs
    let helix_db = helix_root.join("helix.db");
    let helix_secrets = helix_root.join("secrets.json");
    let helix_root_png = helix_root.join("root-only.png");
    let helix_log = logs_dir.join("app.log");

    fs::write(&preview_png, &png_bytes).unwrap();
    fs::write(&mockup_html, b"<html><body>Mockup</body></html>").unwrap();
    fs::write(&research_md, b"# Design Notes\n").unwrap();
    fs::write(&desktop_png, &png_bytes).unwrap();
    fs::write(&browser_png, &png_bytes).unwrap();
    fs::write(&server_preview_png, &png_bytes).unwrap();
    fs::write(&tauri_research_md, b"# Tauri Research\n").unwrap();

    fs::write(&helix_db, b"sqlite-secret-database").unwrap();
    fs::write(&helix_secrets, b"{\"api_key\":\"secret\"}").unwrap();
    fs::write(&helix_root_png, &png_bytes).unwrap();
    fs::write(&helix_log, b"sensitive log line").unwrap();

    let artifact_dirs =
        helix_artifact_dir_candidates_from(None, None, Some(&fake_local_app_data), None);

    // 1. %LOCALAPPDATA%\Helix\previews\pr-395\shot.png is allowed as both an external image and an artifact.
    let preview_canonical = fs::canonicalize(&preview_png).unwrap();
    assert!(is_allowed_external_image_path_with_artifact_dirs(
        &preview_canonical,
        &artifact_dirs,
        &[],
    ));
    assert!(is_allowed_agent_artifact_path_with_artifact_dirs(
        &preview_canonical,
        &artifact_dirs,
    ));

    let preview_content = read_workspace_file_at_with_artifact_dirs(
        &workspace.to_string_lossy(),
        &preview_png.to_string_lossy(),
        &artifact_dirs,
        &[],
    )
    .expect("Helix previews PNG should be readable");
    assert!(preview_content.is_binary);
    assert!(
        preview_content
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,"),
        "expected PNG data URL, got {:?}",
        preview_content.image_data_url
    );
    assert!(
        resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &preview_png.to_string_lossy(),
            false,
            &artifact_dirs,
            &[],
        )
        .is_ok()
    );

    // 2. %LOCALAPPDATA%\Helix\mockups\index.html is allowed as an artifact (and not as an image).
    let mockup_canonical = fs::canonicalize(&mockup_html).unwrap();
    assert!(!is_allowed_external_image_path_with_artifact_dirs(
        &mockup_canonical,
        &artifact_dirs,
        &[],
    ));
    assert!(is_allowed_agent_artifact_path_with_artifact_dirs(
        &mockup_canonical,
        &artifact_dirs,
    ));
    let mockup_content = read_workspace_file_at_with_artifact_dirs(
        &workspace.to_string_lossy(),
        &mockup_html.to_string_lossy(),
        &artifact_dirs,
        &[],
    )
    .expect("Helix mockups HTML should be readable");
    assert!(!mockup_content.is_binary);
    assert!(mockup_content.content.contains("Mockup"));
    assert!(
        resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &mockup_html.to_string_lossy(),
            false,
            &artifact_dirs,
            &[],
        )
        .is_ok()
    );

    // 3. %LOCALAPPDATA%\Helix\research\design.md is allowed as an artifact.
    let research_canonical = fs::canonicalize(&research_md).unwrap();
    assert!(is_allowed_agent_artifact_path_with_artifact_dirs(
        &research_canonical,
        &artifact_dirs,
    ));
    let research_content = read_workspace_file_at_with_artifact_dirs(
        &workspace.to_string_lossy(),
        &research_md.to_string_lossy(),
        &artifact_dirs,
        &[],
    )
    .expect("Helix research markdown should be readable");
    assert!(!research_content.is_binary);
    assert!(research_content.content.contains("# Design Notes"));
    assert!(
        resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &research_md.to_string_lossy(),
            false,
            &artifact_dirs,
            &[],
        )
        .is_ok()
    );

    // 4. desktop-screenshots, browser-screenshots, helix-server, and com.toolsmithdev.helix variants are allowed.
    for allowed in [
        &desktop_png,
        &browser_png,
        &server_preview_png,
        &tauri_research_md,
    ] {
        read_workspace_file_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &allowed.to_string_lossy(),
            &artifact_dirs,
            &[],
        )
        .unwrap_or_else(|err| {
            panic!(
                "expected allowed Helix artifact {} to succeed, got: {err}",
                allowed.display()
            )
        });
    }

    // 5. Security invariant: %LOCALAPPDATA%\Helix\helix.db, secrets, root PNGs, and logs are REJECTED.
    for forbidden in [&helix_db, &helix_secrets, &helix_root_png, &helix_log] {
        let canonical = fs::canonicalize(forbidden).unwrap();
        assert!(
            !is_allowed_external_image_path_with_artifact_dirs(&canonical, &artifact_dirs, &[]),
            "forbidden path {} must not pass external image allowlist",
            forbidden.display()
        );
        assert!(
            !is_allowed_agent_artifact_path_with_artifact_dirs(&canonical, &artifact_dirs),
            "forbidden path {} must not pass agent artifact allowlist",
            forbidden.display()
        );
        let read_err = read_workspace_file_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &forbidden.to_string_lossy(),
            &artifact_dirs,
            &[],
        )
        .unwrap_err();
        assert!(
            read_err.contains("outside the workspace"),
            "expected outside-workspace error for {}, got: {read_err}",
            forbidden.display()
        );
        let resolve_err = resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &forbidden.to_string_lossy(),
            false,
            &artifact_dirs,
            &[],
        )
        .unwrap_err();
        assert!(
            resolve_err.contains("outside the workspace"),
            "expected outside-workspace resolve error for {}, got: {resolve_err}",
            forbidden.display()
        );
    }

    // 6. Path traversal (previews\..\helix.db, previews/pr-395/../../helix.db, and re-entering) is REJECTED.
    let previews_dir = helix_root.join("previews");
    let traversal_cases = [
        previews_dir
            .join("..")
            .join("helix.db")
            .to_string_lossy()
            .to_string(),
        format!("{}/../helix.db", previews_dir.to_string_lossy()),
        previews_pr_dir
            .join("..")
            .join("..")
            .join("helix.db")
            .to_string_lossy()
            .to_string(),
        previews_pr_dir
            .join("..")
            .join("pr-395")
            .join("shot.png")
            .to_string_lossy()
            .to_string(),
    ];
    for req in &traversal_cases {
        let read_err = read_workspace_file_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            req,
            &artifact_dirs,
            &[],
        )
        .unwrap_err();
        assert!(
            read_err.contains("outside the workspace"),
            "expected traversal rejection for {req}, got: {read_err}"
        );
        let resolve_err = resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            req,
            false,
            &artifact_dirs,
            &[],
        )
        .unwrap_err();
        assert!(
            resolve_err.contains("outside the workspace"),
            "expected traversal resolve rejection for {req}, got: {resolve_err}"
        );
    }

    // 7. Symlink inside previews/ pointing to helix.db is REJECTED via canonicalize + starts_with.
    let symlink_path = previews_pr_dir.join("escaped-db.png");
    #[cfg(unix)]
    let symlink_created = std::os::unix::fs::symlink(&helix_db, &symlink_path).is_ok();
    #[cfg(windows)]
    let symlink_created = std::os::windows::fs::symlink_file(&helix_db, &symlink_path).is_ok();
    if symlink_created {
        let err = read_workspace_file_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &symlink_path.to_string_lossy(),
            &artifact_dirs,
            &[],
        )
        .unwrap_err();
        assert!(
            err.contains("outside the workspace"),
            "expected symlink escape rejection, got: {err}"
        );
    }
}

#[test]
fn copilot_session_state_images_are_allowed_and_other_files_are_rejected() {
    let sandbox = NonTempTestDir::new("copilot-images");
    let fake_home = sandbox.path.join("home");
    let copilot_home = fake_home.join(".copilot");
    let session_root = copilot_home
        .join("session-state")
        .join("c05d13fa-7f06-445c-a152-78bb3fdc45a3");
    let session_images = session_root.join("images");
    fs::create_dir_all(&session_images).unwrap();

    let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let generated_png = session_images.join("image-110e27b9825125a4.png");
    fs::write(&generated_png, &png_bytes).unwrap();

    let copilot_config = copilot_home.join("config.json");
    fs::write(&copilot_config, b"{\"token\":\"secret\"}").unwrap();
    let session_log = session_root.join("events.jsonl");
    fs::write(&session_log, b"{}").unwrap();
    let non_images_subdir_png = session_root.join("other").join("leak.png");
    fs::create_dir_all(non_images_subdir_png.parent().unwrap()).unwrap();
    fs::write(&non_images_subdir_png, &png_bytes).unwrap();
    let non_image_file = session_images.join("notes.txt");
    fs::write(&non_image_file, b"not an image").unwrap();

    let canonical_generated = fs::canonicalize(&generated_png).unwrap();
    assert!(
        is_allowed_copilot_session_image_path_with_roots(
            &canonical_generated,
            Some(&fake_home),
            None,
        ),
        "expected ~/.copilot/session-state/<id>/images/<file>.png to be allowed"
    );
    assert!(
        is_allowed_copilot_session_image_path_with_roots(
            &canonical_generated,
            None,
            Some(&copilot_home),
        ),
        "expected COPILOT_HOME override to be allowed"
    );
    assert!(
        !is_allowed_copilot_session_image_path_with_roots(
            &canonical_generated,
            Some(Path::new(r"C:\definitely-not-the-home")),
            None,
        ),
        "unrelated home must not allow the path"
    );

    for forbidden in [
        &copilot_config,
        &session_log,
        &non_images_subdir_png,
        &non_image_file,
    ] {
        let canonical = fs::canonicalize(forbidden).unwrap();
        assert!(
            !is_allowed_copilot_session_image_path_with_roots(
                &canonical,
                Some(&fake_home),
                None,
            ),
            "expected {} to be rejected by Copilot image allowlist",
            forbidden.display()
        );
    }

    // Read / resolve seam with the session images directory supplied as an
    // allowed extra image directory (the same mechanism used by session reads).
    let workspace = sandbox.path.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let extra_image_dirs = vec![session_images.clone()];

    let content = read_workspace_file_at_with_artifact_dirs(
        &workspace.to_string_lossy(),
        &generated_png.to_string_lossy(),
        &[],
        &extra_image_dirs,
    )
    .expect("generated Copilot PNG should be readable");
    assert!(
        content
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,"),
        "expected PNG data URL, got {:?}",
        content.image_data_url
    );
    assert!(
        resolve_workspace_path_at_with_artifact_dirs(
            &workspace.to_string_lossy(),
            &generated_png.to_string_lossy(),
            false,
            &[],
            &extra_image_dirs,
        )
        .is_ok()
    );

    // Unrelated out-of-workspace files stay blocked even with extra dirs configured.
    let outside_png = sandbox.path.join("outside.png");
    fs::write(&outside_png, &png_bytes).unwrap();
    let err = read_workspace_file_at_with_artifact_dirs(
        &workspace.to_string_lossy(),
        &outside_png.to_string_lossy(),
        &[],
        &extra_image_dirs,
    )
    .unwrap_err();
    assert!(
        err.contains("outside the workspace directory"),
        "expected containment error, got: {err}"
    );
}

#[test]
fn missing_file_error_is_not_masked_by_additional_root_outside_error() {
    let sandbox = NonTempTestDir::new("error-mask");
    let workspace = sandbox.path.join("a").join("b").join("workspace");
    let extra_root = sandbox.path.join("extra");
    let outside_file = sandbox.path.join("secret.png");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&extra_root).unwrap();
    fs::write(&outside_file, b"secret").unwrap();

    let extra_roots = vec![extra_root.to_string_lossy().to_string()];

    let read_err = read_workspace_file_with_roots_and_extra_image_dirs(
        &workspace.to_string_lossy(),
        None,
        &extra_roots,
        "../secret.png",
        &[],
    )
    .unwrap_err();
    assert!(
        read_err.starts_with("Failed to open '../secret.png'"),
        "expected real missing-file error, got: {read_err}"
    );
    assert!(
        !read_err.contains("outside the workspace directory"),
        "missing-file error must not be masked as containment error: {read_err}"
    );

    let resolve_err = resolve_workspace_path_with_roots_and_extra_image_dirs(
        &workspace.to_string_lossy(),
        None,
        &extra_roots,
        "../secret.png",
        false,
        &[],
    )
    .unwrap_err();
    assert!(
        resolve_err.starts_with("Failed to resolve '../secret.png'"),
        "expected real missing-file resolve error, got: {resolve_err}"
    );
    assert!(
        !resolve_err.contains("outside the workspace directory"),
        "missing-file resolve error must not be masked as containment error: {resolve_err}"
    );
}
