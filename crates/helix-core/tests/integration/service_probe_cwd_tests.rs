use std::fs;
use std::path::{Path, PathBuf};

use helix_core::service;
use helix_core::worker::peer::expand_tilde;
use uuid::Uuid;

struct DirCleanup(PathBuf);

impl DirCleanup {
    fn temp(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn existing(path: PathBuf) -> Self {
        Self(path)
    }
}

impl Drop for DirCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn resolve_probe_cwd_keeps_existing_directory_unchanged() {
    let tmp = DirCleanup::temp("helix-probe-cwd-existing");
    let dir = tmp.0.to_string_lossy().to_string();

    assert_eq!(service::resolve_probe_cwd(Some(&dir)), dir);
    assert_eq!(
        service::resolve_probe_cwd(Some(&format!("  {}  ", dir))),
        dir
    );
}

#[test]
fn resolve_probe_cwd_expands_tilde_to_existing_home_directory() {
    let home = expand_tilde("~");
    assert!(
        home != "~",
        "test requires HOME or USERPROFILE to resolve the home directory"
    );
    let home_path = PathBuf::from(&home);
    assert!(home_path.is_dir(), "home directory '{}' must exist", home);

    let leaf = format!(".helix-probe-cwd-test-{}", Uuid::new_v4().simple());
    let dir = home_path.join(&leaf);
    fs::create_dir_all(&dir).expect("create probe test dir under home");
    let _guard = DirCleanup::existing(dir.clone());

    let expected = dir.to_string_lossy().to_string();
    assert_eq!(
        service::resolve_probe_cwd(Some(&format!("~/{}", leaf))),
        expected
    );
    assert_eq!(
        service::resolve_probe_cwd(Some(&format!("~\\{}", leaf))),
        expected
    );
    assert_eq!(service::resolve_probe_cwd(Some("~")), home);
}

#[test]
fn resolve_probe_cwd_falls_back_when_requested_path_is_missing() {
    let tmp = DirCleanup::temp("helix-probe-cwd-missing");
    let missing = tmp.0.join("nested").join("missing-workspace");
    assert!(!missing.exists());
    let missing_str = missing.to_string_lossy().to_string();

    let resolved = service::resolve_probe_cwd(Some(&missing_str));
    assert_ne!(resolved, missing_str);
    assert!(
        Path::new(&resolved).is_dir(),
        "resolved probe cwd must exist: {}",
        resolved
    );
    assert!(
        !missing.exists(),
        "probe cwd resolution must not create directories"
    );

    let cwd = std::env::current_dir().expect("current dir");
    if cwd.is_dir() {
        assert_eq!(resolved, cwd.to_string_lossy());
    }
    assert_eq!(service::resolve_probe_cwd(None), resolved);
    assert_eq!(service::resolve_probe_cwd(Some("   ")), resolved);
}

#[test]
fn resolve_probe_cwd_does_not_mangle_windows_style_paths() {
    let windows_path = format!(
        r"C:\Users\helix-probe-missing-{}\workspace",
        Uuid::new_v4().simple()
    );
    assert!(!Path::new(&windows_path).is_dir());

    let resolved = service::resolve_probe_cwd(Some(&windows_path));
    assert_ne!(resolved, windows_path);
    assert!(
        Path::new(&resolved).is_dir(),
        "resolved probe cwd must exist: {}",
        resolved
    );
    assert!(
        !resolved.contains("helix-probe-missing-"),
        "windows-style missing path must not leak into resolved cwd: {}",
        resolved
    );
    assert_eq!(expand_tilde(&windows_path), windows_path);
}
