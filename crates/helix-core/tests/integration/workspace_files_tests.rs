use std::fs;
use std::path::PathBuf;

use helix_core::service::{
    list_workspace_files, read_workspace_file_for_dir_with_extra_image_dirs,
    read_workspace_file_for_download_at,
    read_workspace_file_for_download_for_dir_with_extra_image_dirs, AcpSessionManager,
};

fn temp_workspace(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-workspace-files-{tag}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn list_workspace_files_includes_hidden_and_deep_but_ignores_heavy_dirs() {
    let dir = temp_workspace("all");
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::create_dir_all(dir.join(".git")).unwrap();
    fs::create_dir_all(dir.join("node_modules").join("pkg")).unwrap();
    fs::create_dir_all(dir.join(".github").join("workflows")).unwrap();
    fs::create_dir_all(
        dir.join("deep")
            .join("a")
            .join("b")
            .join("c")
            .join("d")
            .join("e")
            .join("f"),
    )
    .unwrap();
    fs::create_dir_all(dir.join("many")).unwrap();

    fs::write(dir.join("README.md"), b"").unwrap();
    fs::write(dir.join("src").join("App.tsx"), b"").unwrap();
    fs::write(dir.join(".env"), b"").unwrap();
    fs::write(dir.join(".git").join("config"), b"").unwrap();
    fs::write(dir.join("node_modules").join("pkg").join("index.js"), b"").unwrap();
    fs::write(dir.join(".github").join("workflows").join("ci.yml"), b"").unwrap();
    fs::write(
        dir.join("deep")
            .join("a")
            .join("b")
            .join("c")
            .join("d")
            .join("e")
            .join("f")
            .join("leaf.txt"),
        b"",
    )
    .unwrap();
    for i in 0..45 {
        fs::write(dir.join("many").join(format!("file-{i:02}.txt")), b"").unwrap();
    }

    // Hidden/config files and deep paths are listed, but heavy VCS/build/dep
    // directories (.git, node_modules) are ignored.
    let all = list_workspace_files(&dir.to_string_lossy(), None, 500);
    assert_eq!(all.len(), 50);
    for expected in [
        "README.md",
        "src/App.tsx",
        ".env",
        ".github/workflows/ci.yml",
        "deep/a/b/c/d/e/f/leaf.txt",
        "many/file-00.txt",
        "many/file-44.txt",
    ] {
        assert!(all.contains(&expected.to_string()), "missing {expected}");
    }
    for unexpected in [".git/config", "node_modules/pkg/index.js"] {
        assert!(
            !all.contains(&unexpected.to_string()),
            "{unexpected} should be ignored"
        );
    }

    let app = list_workspace_files(&dir.to_string_lossy(), Some("APP"), 50);
    assert_eq!(app, vec!["src/App.tsx"]);

    let ignored = list_workspace_files(&dir.to_string_lossy(), Some("node_modules"), 50);
    assert_eq!(ignored, Vec::<String>::new());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn read_workspace_file_for_download_allows_files_over_old_25mb_cap() {
    let dir = temp_workspace("large-download");
    let size_bytes = 25 * 1024 * 1024 + 1;
    let file_path = dir.join("app-debug.apk");
    fs::write(&file_path, vec![0u8; size_bytes]).unwrap();

    let download = read_workspace_file_for_download_at(
        &dir.to_string_lossy(),
        "app-debug.apk",
    )
    .expect("files above the old 25 MB cap should download");
    assert_eq!(download.name, "app-debug.apk");
    assert_eq!(download.size_bytes, size_bytes as u64);
    assert_eq!(download.base64_data.len(), (size_bytes + 2) / 3 * 4);

    let _ = fs::remove_dir_all(&dir);
}

struct NonTempTestDir {
    path: PathBuf,
}

impl NonTempTestDir {
    fn new(tag: &str) -> Self {
        // Place outside std::env::temp_dir() so tests prove desktop-screenshots/
        // allowlisting works independently of the temp-dir image rule.
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("target")
            .join(format!(
                "helix-test-screenshots-{tag}-{}-{}",
                std::process::id(),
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
fn read_workspace_file_allows_desktop_and_browser_screenshots_and_rejects_traversal_and_outside() {
    let sandbox = NonTempTestDir::new("allow-preview");
    let workspace = sandbox.path.join("workspace");
    let data_dir = sandbox.path.join("helix-data");
    let outside_dir = sandbox.path.join("outside");
    let desktop_session_dir = data_dir
        .join("desktop-screenshots")
        .join("696eb591-28ab-41b7-bd2d-d97c18da59e3");
    let browser_session_dir = data_dir
        .join("browser-screenshots")
        .join("696eb591-28ab-41b7-bd2d-d97c18da59e3");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&desktop_session_dir).unwrap();
    fs::create_dir_all(&browser_session_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();

    let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let jpg_bytes: [u8; 4] = [0xFF, 0xD8, 0xFF, 0xE0];

    let desktop_png = desktop_session_dir.join("desktop-20261227T143405Z-b1c5cb69.png");
    let browser_jpg = browser_session_dir.join("viewport.jpg");
    let desktop_txt = desktop_session_dir.join("notes.txt");
    let data_dir_root_png = data_dir.join("unrelated.png");
    let data_dir_db = data_dir.join("helix-server.db");
    let outside_png = outside_dir.join("secret.png");
    let outside_txt = outside_dir.join("secret.txt");

    fs::write(&desktop_png, &png_bytes).unwrap();
    fs::write(&browser_jpg, &jpg_bytes).unwrap();
    fs::write(&desktop_txt, b"not an image").unwrap();
    fs::write(&data_dir_root_png, &png_bytes).unwrap();
    fs::write(&data_dir_db, b"sqlite-secret").unwrap();
    fs::write(&outside_png, &png_bytes).unwrap();
    fs::write(&outside_txt, b"outside-secret").unwrap();

    let secret_store =
        helix_core::secrets::SecretStore::init_from_keyfile_dir(&data_dir).unwrap();
    let acp_manager = AcpSessionManager::with_secret_store_and_data_dir(
        std::sync::Arc::new(secret_store),
        data_dir.clone(),
    );
    let extra_image_dirs = acp_manager.allowed_screenshot_image_dirs();

    // 1. Valid PNG under <data_dir>/desktop-screenshots/<session_id>/... succeeds.
    let desktop_res = read_workspace_file_for_dir_with_extra_image_dirs(
        &workspace.to_string_lossy(),
        &desktop_png.to_string_lossy(),
        &extra_image_dirs,
    )
    .expect("desktop screenshot PNG should be readable");
    assert!(desktop_res.is_binary);
    assert!(
        desktop_res
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,"),
        "expected PNG data URL, got {:?}",
        desktop_res.image_data_url
    );

    // 2. Valid JPEG under <data_dir>/browser-screenshots/<session_id>/... succeeds.
    let browser_res = read_workspace_file_for_dir_with_extra_image_dirs(
        &workspace.to_string_lossy(),
        &browser_jpg.to_string_lossy(),
        &extra_image_dirs,
    )
    .expect("browser screenshot JPEG should be readable");
    assert!(browser_res.is_binary);
    assert!(
        browser_res
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/jpeg;base64,"),
        "expected JPEG data URL, got {:?}",
        browser_res.image_data_url
    );

    // 3. Download endpoint also allows the desktop screenshot PNG.
    let dl = read_workspace_file_for_download_for_dir_with_extra_image_dirs(
        &workspace.to_string_lossy(),
        &desktop_png.to_string_lossy(),
        &extra_image_dirs,
    )
    .expect("desktop screenshot PNG should be downloadable");
    assert_eq!(dl.name, "desktop-20261227T143405Z-b1c5cb69.png");
    assert_eq!(dl.mime_type, "image/png");

    // 4. Non-image inside desktop-screenshots/ is rejected.
    let err_txt = read_workspace_file_for_dir_with_extra_image_dirs(
        &workspace.to_string_lossy(),
        &desktop_txt.to_string_lossy(),
        &extra_image_dirs,
    )
    .unwrap_err();
    assert!(err_txt.contains("outside the workspace"), "got: {err_txt}");

    // 5. Files in data_dir root (even PNGs or DB files) are rejected.
    for forbidden in [&data_dir_root_png, &data_dir_db, &outside_png, &outside_txt] {
        let err = read_workspace_file_for_dir_with_extra_image_dirs(
            &workspace.to_string_lossy(),
            &forbidden.to_string_lossy(),
            &extra_image_dirs,
        )
        .unwrap_err();
        assert!(
            err.contains("outside the workspace"),
            "expected outside error for {}, got: {err}",
            forbidden.display()
        );
    }

    // 6. Path traversal with `..` is rejected (both escaping and re-entering).
    let traversal_cases = [
        "../outside/secret.png".to_string(),
        "../outside/secret.txt".to_string(),
        format!(
            "{}/../unrelated.png",
            data_dir.join("desktop-screenshots").to_string_lossy()
        ),
        format!(
            "{}/../696eb591-28ab-41b7-bd2d-d97c18da59e3/desktop-20261227T143405Z-b1c5cb69.png",
            desktop_session_dir.to_string_lossy()
        ),
    ];
    for req in &traversal_cases {
        let err = read_workspace_file_for_dir_with_extra_image_dirs(
            &workspace.to_string_lossy(),
            req,
            &extra_image_dirs,
        )
        .unwrap_err();
        assert!(
            err.contains("outside the workspace"),
            "expected traversal rejection for {req}, got: {err}"
        );
    }

    // 7. Symlink inside desktop-screenshots/ pointing outside is rejected.
    let symlink_path = desktop_session_dir.join("escaped-link.png");
    #[cfg(unix)]
    let symlink_created = std::os::unix::fs::symlink(&outside_png, &symlink_path).is_ok();
    #[cfg(windows)]
    let symlink_created = std::os::windows::fs::symlink_file(&outside_png, &symlink_path).is_ok();
    if symlink_created {
        let err = read_workspace_file_for_dir_with_extra_image_dirs(
            &workspace.to_string_lossy(),
            &symlink_path.to_string_lossy(),
            &extra_image_dirs,
        )
        .unwrap_err();
        assert!(
            err.contains("outside the workspace"),
            "expected symlink escape rejection, got: {err}"
        );
    }
}
