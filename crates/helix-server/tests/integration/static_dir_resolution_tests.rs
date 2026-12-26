use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use helix_server::resolve_static_dir;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "helix_static_dir_test_{}_{}_{}_{}",
        name,
        std::process::id(),
        nanos,
        seq
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn explicit_static_dir_takes_precedence() {
    let root = unique_temp_dir("explicit");
    let exe_dist = root.join("bin").join("dist");
    fs::create_dir_all(&exe_dist).unwrap();
    fs::write(exe_dist.join("index.html"), "<html></html>").unwrap();

    let exe_path = root.join("bin").join("helix-server");
    let explicit = root.join("custom-web");
    let resolved = resolve_static_dir(
        Some(explicit.clone()),
        Some(exe_path.as_path()),
        Some(root.as_path()),
    );
    assert_eq!(resolved, Some(explicit));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn sibling_dist_next_to_executable_is_auto_detected() {
    let root = unique_temp_dir("sibling");
    let bin_dir = root.join("bundle");
    let exe_dist = bin_dir.join("dist");
    fs::create_dir_all(&exe_dist).unwrap();
    fs::write(exe_dist.join("index.html"), "<html></html>").unwrap();

    let cwd_dir = root.join("other_cwd");
    fs::create_dir_all(&cwd_dir).unwrap();

    let exe_path = bin_dir.join("helix-server");
    let resolved = resolve_static_dir(None, Some(exe_path.as_path()), Some(cwd_dir.as_path()));
    assert_eq!(resolved, Some(exe_dist));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn cwd_dist_is_used_when_executable_has_no_sibling_dist() {
    let root = unique_temp_dir("cwd");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&bin_dir).unwrap();

    let cwd_dir = root.join("repo");
    let cwd_dist = cwd_dir.join("dist");
    fs::create_dir_all(&cwd_dist).unwrap();
    fs::write(cwd_dist.join("index.html"), "<html></html>").unwrap();

    let exe_path = bin_dir.join("helix-server");
    let resolved = resolve_static_dir(None, Some(exe_path.as_path()), Some(cwd_dir.as_path()));
    assert_eq!(resolved, Some(cwd_dist));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn returns_none_when_no_dist_contains_index_html() {
    let root = unique_temp_dir("missing");
    let bin_dir = root.join("bin");
    fs::create_dir_all(bin_dir.join("dist")).unwrap();

    let exe_path = bin_dir.join("helix-server");
    let resolved = resolve_static_dir(
        Some(PathBuf::new()),
        Some(exe_path.as_path()),
        Some(root.as_path()),
    );
    assert_eq!(resolved, None);

    let _ = fs::remove_dir_all(&root);
}
