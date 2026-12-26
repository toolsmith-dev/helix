use helix_core::filesystem::{create_directory, list_filesystem_entries};
use std::path::PathBuf;

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-fs-test-{}-{}",
        label,
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

#[test]
fn list_filesystem_entries_filters_files_and_hidden_and_sorts() {
    let root = make_temp_dir("list");
    std::fs::create_dir(root.join("zeta")).unwrap();
    std::fs::create_dir(root.join("Alpha")).unwrap();
    std::fs::create_dir(root.join(".hidden_dir")).unwrap();
    std::fs::write(root.join("readme.md"), "hello").unwrap();
    std::fs::write(root.join(".env"), "SECRET=1").unwrap();

    // Directories only, hidden excluded
    let res = list_filesystem_entries(Some(root.to_string_lossy().to_string()), false, false)
        .expect("list dirs");
    assert_eq!(res.entries.len(), 2);
    assert_eq!(res.entries[0].name, "Alpha");
    assert!(res.entries[0].is_dir);
    assert_eq!(res.entries[1].name, "zeta");
    assert!(res.entries[1].is_dir);
    assert!(res.parent_path.is_some());
    assert!(!res.roots.is_empty());

    // Include files + hidden
    let res_all = list_filesystem_entries(Some(root.to_string_lossy().to_string()), true, true)
        .expect("list all");
    let names: Vec<&str> = res_all.entries.iter().map(|e| e.name.as_str()).collect();
    // Directories first (case-insensitive), then files (case-insensitive)
    assert_eq!(
        names,
        vec![".hidden_dir", "Alpha", "zeta", ".env", "readme.md"]
    );
    assert!(res_all.entries[0].is_dir);
    assert!(!res_all.entries[3].is_dir);
    assert!(!res_all.entries[4].is_dir);

    // Passing a file path opens its parent directory
    let file_path = root.join("readme.md");
    let from_file =
        list_filesystem_entries(Some(file_path.to_string_lossy().to_string()), false, false)
            .expect("list from file path");
    assert_eq!(from_file.current_path, res.current_path);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn list_filesystem_entries_errors_on_missing_directory() {
    let missing = std::env::temp_dir().join(format!("helix-missing-{}", uuid::Uuid::new_v4()));
    let err = list_filesystem_entries(Some(missing.to_string_lossy().to_string()), false, false)
        .unwrap_err();
    assert!(err.contains("Directory does not exist"));
}

#[test]
fn create_directory_validates_and_creates_folder() {
    let root = make_temp_dir("create");
    let root_str = root.to_string_lossy().to_string();

    let created = create_directory(root_str.clone(), "my-project".to_string()).expect("create dir");
    assert_eq!(created.name, "my-project");
    assert!(created.is_dir);
    assert!(PathBuf::from(&created.path).is_dir());

    // Duplicate fails
    let dup = create_directory(root_str.clone(), "my-project".to_string()).unwrap_err();
    assert!(dup.contains("already exists"));

    // Invalid names rejected
    assert!(create_directory(root_str.clone(), "   ".to_string()).is_err());
    assert!(create_directory(root_str.clone(), "..".to_string()).is_err());
    assert!(create_directory(root_str.clone(), "a/b".to_string()).is_err());
    assert!(create_directory(root_str, r"a\b".to_string()).is_err());

    let _ = std::fs::remove_dir_all(&root);
}
