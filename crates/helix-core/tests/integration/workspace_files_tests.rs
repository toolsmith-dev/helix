use std::fs;
use std::path::PathBuf;

use helix_core::service::{list_workspace_files, read_workspace_file_for_download_at};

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
