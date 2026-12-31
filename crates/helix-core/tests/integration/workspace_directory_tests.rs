use helix_core::db::init_memory_db;
use helix_core::service::{
    create_project, create_session, list_session_workspace_directory,
    list_workspace_directory_entries, list_workspace_files, read_workspace_file_at,
    resolve_workspace_path_at,
};
use std::path::PathBuf;

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn list_workspace_directory_entries_returns_all_subfolders_empty_and_ignored_dimmed() {
    let root = unique_temp_dir("helix-lazy-dir");
    // Create a large subfolder with >250 files to verify depth-1 listing is unaffected
    let big_dir = root.join("aaa_big");
    std::fs::create_dir_all(&big_dir).unwrap();
    for i in 0..260 {
        std::fs::write(big_dir.join(format!("f{:03}.txt", i)), "x").unwrap();
    }
    // Sibling folders including an empty folder and ignored folders
    std::fs::create_dir_all(root.join("zzz_empty")).unwrap();
    std::fs::create_dir_all(root.join("src/nested")).unwrap();
    std::fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
    std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    std::fs::write(root.join("node_modules/pkg/index.js"), "module.exports = 1;").unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join("README.md"), "# Hello").unwrap();

    let entries = list_workspace_directory_entries(root.to_str().unwrap(), None).unwrap();
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            ".git",
            "aaa_big",
            "node_modules",
            "src",
            "zzz_empty",
            "README.md"
        ]
    );

    let git = entries.iter().find(|e| e.name == ".git").unwrap();
    assert!(git.is_dir && git.is_ignored && !git.is_symlink);

    let nm = entries.iter().find(|e| e.name == "node_modules").unwrap();
    assert!(nm.is_dir && nm.is_ignored && !nm.is_symlink);

    let empty = entries.iter().find(|e| e.name == "zzz_empty").unwrap();
    assert!(empty.is_dir && !empty.is_ignored);

    // Expanding an ignored folder on demand works
    let nm_children =
        list_workspace_directory_entries(root.to_str().unwrap(), Some("node_modules")).unwrap();
    assert_eq!(nm_children.len(), 1);
    assert_eq!(nm_children[0].name, "pkg");
    assert_eq!(nm_children[0].path, "node_modules/pkg");
    assert!(nm_children[0].is_dir);

    // Expanding an empty folder returns empty vec
    let empty_children =
        list_workspace_directory_entries(root.to_str().unwrap(), Some("zzz_empty")).unwrap();
    assert!(empty_children.is_empty());

    // Expanding src returns nested dir + main.rs
    let src_children =
        list_workspace_directory_entries(root.to_str().unwrap(), Some("src")).unwrap();
    assert_eq!(src_children.len(), 2);
    assert_eq!(src_children[0].path, "src/nested");
    assert!(src_children[0].is_dir);
    assert_eq!(src_children[1].path, "src/main.rs");
    assert!(!src_children[1].is_dir);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn list_workspace_directory_entries_rejects_traversal_and_absolute_paths() {
    let root = unique_temp_dir("helix-lazy-traverse");
    std::fs::create_dir_all(root.join("sub")).unwrap();

    let err_parent = list_workspace_directory_entries(root.to_str().unwrap(), Some("../"))
        .expect_err("parent traversal must fail");
    assert!(err_parent.contains("outside the workspace directory"));

    let err_nested_parent =
        list_workspace_directory_entries(root.to_str().unwrap(), Some("sub/../../etc"))
            .expect_err("nested parent traversal must fail");
    assert!(err_nested_parent.contains("outside the workspace directory"));

    let err_abs = list_workspace_directory_entries(root.to_str().unwrap(), Some("/etc"))
        .expect_err("absolute path must fail");
    assert!(err_abs.contains("outside the workspace directory"));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn list_workspace_directory_entries_handles_symlinks_without_loops() {
    let parent = unique_temp_dir("helix-lazy-symlink");
    let workspace = parent.join("ws");
    let external = parent.join("external_lib");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&external).unwrap();
    std::fs::write(external.join("util.txt"), "hello from symlink").unwrap();

    let link_dir = workspace.join("linked_lib");
    let loop_link = workspace.join("self_loop");
    let broken_link = workspace.join("broken_link");

    let create_dir_symlink = |src: &PathBuf, dst: &PathBuf| -> std::io::Result<()> {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(src, dst)
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(src, dst)
        }
    };

    if let Err(e) = create_dir_symlink(&external, &link_dir) {
        if e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(1314) {
            // Windows without Developer Mode / admin privileges cannot create symlinks in tests.
            let _ = std::fs::remove_dir_all(&parent);
            return;
        }
        panic!("failed to create dir symlink: {}", e);
    }
    let _ = create_dir_symlink(&workspace, &loop_link);
    let _ = create_dir_symlink(&parent.join("does_not_exist"), &broken_link);

    let entries = list_workspace_directory_entries(workspace.to_str().unwrap(), None).unwrap();
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert!(names.contains(&"linked_lib"));
    assert!(names.contains(&"self_loop"));
    assert!(!names.contains(&"broken_link"), "broken symlinks should be skipped");

    let linked = entries.iter().find(|e| e.name == "linked_lib").unwrap();
    assert!(linked.is_dir);
    assert!(linked.is_symlink);

    // Expanding symlinked directory returns its children
    let linked_children =
        list_workspace_directory_entries(workspace.to_str().unwrap(), Some("linked_lib")).unwrap();
    assert_eq!(linked_children.len(), 1);
    assert_eq!(linked_children[0].path, "linked_lib/util.txt");
    assert!(!linked_children[0].is_dir);

    // Reading a file through the workspace symlink succeeds
    let content = read_workspace_file_at(workspace.to_str().unwrap(), "linked_lib/util.txt")
        .expect("reading file inside workspace symlink should succeed");
    assert_eq!(content.content, "hello from symlink");

    // Expanding self-referential symlink returns depth-1 entries immediately without hanging
    let loop_children =
        list_workspace_directory_entries(workspace.to_str().unwrap(), Some("self_loop")).unwrap();
    assert!(loop_children.iter().any(|e| e.name == "linked_lib"));

    let _ = std::fs::remove_dir_all(&parent);
}

#[test]
fn list_workspace_files_uses_bfs_so_shallow_sibling_files_are_not_starved() {
    let root = unique_temp_dir("helix-bfs-files");
    let deep = root.join("aaa_deep/lvl1/lvl2");
    std::fs::create_dir_all(&deep).unwrap();
    for i in 0..250 {
        std::fs::write(deep.join(format!("deep_{:03}.txt", i)), "x").unwrap();
    }
    std::fs::create_dir_all(root.join("zzz_top")).unwrap();
    std::fs::write(root.join("zzz_top/found.rs"), "fn ok() {}").unwrap();
    std::fs::write(root.join("root.md"), "# root").unwrap();

    let files = list_workspace_files(root.to_str().unwrap(), None, 50);
    assert!(files.contains(&"root.md".to_string()));
    assert!(
        files.contains(&"zzz_top/found.rs".to_string()),
        "BFS should visit depth-1 sibling folder before deep nested files; got {:?}",
        files
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn list_session_workspace_directory_reads_project_working_dir() {
    let root = unique_temp_dir("helix-sess-lazy-dir");
    std::fs::create_dir_all(root.join("app")).unwrap();
    std::fs::write(root.join("app/index.ts"), "export {};").unwrap();

    let db = init_memory_db().await.unwrap();
    let project = create_project(
        &db,
        "Lazy Dir Proj".to_string(),
        String::new(),
        String::new(),
        root.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = create_session(&db, Some(project.id), "Sess".to_string(), None)
        .await
        .unwrap();

    let root_entries = list_session_workspace_directory(&db, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(root_entries.len(), 1);
    assert_eq!(root_entries[0].name, "app");
    assert!(root_entries[0].is_dir);

    let app_entries =
        list_session_workspace_directory(&db, session.id.clone(), Some("app".to_string()))
            .await
            .unwrap();
    assert_eq!(app_entries.len(), 1);
    assert_eq!(app_entries[0].path, "app/index.ts");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn nested_relative_paths_resolve_via_suffix_fallback() {
    let root = unique_temp_dir("helix-relpath-nested");
    let review = root.join("deep/nested/review");
    std::fs::create_dir_all(&review).unwrap();
    std::fs::write(review.join("contact-sheet.md"), "sheet body").unwrap();
    std::fs::write(review.join("contact-sheet.png"), b"not-a-real-png").unwrap();
    let root_s = root.to_str().unwrap();

    for req in [
        "review/contact-sheet.md",
        "review\\contact-sheet.md",
        "./review/contact-sheet.md",
    ] {
        let content = read_workspace_file_at(root_s, req)
            .unwrap_or_else(|e| panic!("read '{}' failed: {}", req, e));
        assert_eq!(content.content, "sheet body");
        assert_eq!(content.relative_path, "deep/nested/review/contact-sheet.md");
    }

    let png = read_workspace_file_at(root_s, "review/contact-sheet.png")
        .expect("nested relative PNG path should resolve");
    assert_eq!(png.relative_path, "deep/nested/review/contact-sheet.png");
    assert!(png.image_data_url.is_some());

    let resolved = resolve_workspace_path_at(root_s, "review/contact-sheet.png", false).unwrap();
    assert_eq!(
        resolved,
        std::fs::canonicalize(review.join("contact-sheet.png")).unwrap()
    );
    let resolved_bs = resolve_workspace_path_at(root_s, "review\\contact-sheet.png", false).unwrap();
    assert_eq!(resolved_bs, resolved);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn nested_relative_path_prefers_shortest_then_exact_case() {
    let root = unique_temp_dir("helix-relpath-ambiguity");
    std::fs::create_dir_all(root.join("a/review")).unwrap();
    std::fs::create_dir_all(root.join("b/c/review")).unwrap();
    std::fs::write(root.join("a/review/contact-sheet.png"), b"short").unwrap();
    std::fs::write(root.join("b/c/review/contact-sheet.png"), b"long").unwrap();
    let root_s = root.to_str().unwrap();

    // Shortest relative path wins among suffix matches.
    let shortest = resolve_workspace_path_at(root_s, "review/contact-sheet.png", false).unwrap();
    assert_eq!(
        shortest,
        std::fs::canonicalize(root.join("a/review/contact-sheet.png")).unwrap()
    );

    // Bare filename fallback still works and also prefers the shortest path.
    let bare = resolve_workspace_path_at(root_s, "contact-sheet.png", false).unwrap();
    assert_eq!(
        bare,
        std::fs::canonicalize(root.join("a/review/contact-sheet.png")).unwrap()
    );

    // Same-length candidates: exact casing beats an earlier lexicographic wrong-case match.
    std::fs::remove_dir_all(root.join("a")).unwrap();
    std::fs::remove_dir_all(root.join("b")).unwrap();
    std::fs::create_dir_all(root.join("x/review")).unwrap();
    std::fs::create_dir_all(root.join("y/review")).unwrap();
    std::fs::write(root.join("x/review/Contact-Sheet.png"), b"wrong-case").unwrap();
    std::fs::write(root.join("y/review/contact-sheet.png"), b"exact-case").unwrap();
    let exact = resolve_workspace_path_at(root_s, "review/contact-sheet.png", false).unwrap();
    assert_eq!(
        exact,
        std::fs::canonicalize(root.join("y/review/contact-sheet.png")).unwrap()
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn relative_path_fallback_rejects_parent_traversal_and_missing_files() {
    let parent = unique_temp_dir("helix-relpath-traversal");
    let root = parent.join("ws");
    std::fs::create_dir_all(root.join("review")).unwrap();
    std::fs::write(parent.join("secret.txt"), "secret").unwrap();
    std::fs::write(root.join("review/note.txt"), "inside").unwrap();
    let root_s = root.to_str().unwrap();

    // Parent traversal to an existing outside file stays rejected.
    let err = read_workspace_file_at(root_s, "../secret.txt")
        .expect_err("parent traversal to existing file must fail");
    assert!(err.contains("outside the workspace directory"), "got: {}", err);
    let err = resolve_workspace_path_at(root_s, "../secret.txt", false)
        .expect_err("parent traversal to existing file must fail");
    assert!(err.contains("outside the workspace directory"), "got: {}", err);

    // Parent traversal must never trigger the suffix fallback, even when the
    // remainder of the path matches an in-workspace file.
    let err = read_workspace_file_at(root_s, "../review/note.txt")
        .expect_err("parent traversal must not fall back to workspace suffix match");
    assert!(err.contains("Failed to open '../review/note.txt'"), "got: {}", err);
    let err = resolve_workspace_path_at(root_s, "../review/note.txt", false)
        .expect_err("parent traversal must not fall back to workspace suffix match");
    assert!(err.contains("Failed to resolve '../review/note.txt'"), "got: {}", err);

    // Missing multi-segment relative paths still surface the open/resolve error.
    let err = read_workspace_file_at(root_s, "review/missing.png")
        .expect_err("missing relative path must fail");
    assert!(err.contains("Failed to open 'review/missing.png'"), "got: {}", err);
    let err = resolve_workspace_path_at(root_s, "review/missing.png", false)
        .expect_err("missing relative path must fail");
    assert!(err.contains("Failed to resolve 'review/missing.png'"), "got: {}", err);

    let _ = std::fs::remove_dir_all(&parent);
}
