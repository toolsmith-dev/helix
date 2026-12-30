use helix_core::acp::transports::{
    default_posix_search_dirs, default_windows_search_dirs, enriched_process_path,
    expand_windows_env_vars, merge_path_dirs, resolve_command_in_dirs,
};
use std::ffi::OsStr;
use std::fs;
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-cmd-resolve-{}-{}",
        name,
        uuid::Uuid::new_v4()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn resolves_bare_command_to_cmd_shim_in_search_dirs() {
    let dir = temp_dir("cmd-shim");
    let shim = dir.join("opencode.cmd");
    fs::write(&shim, "@echo off\r\n").unwrap();

    let found = resolve_command_in_dirs("opencode", &[dir.clone()], &[".exe", ".cmd", ".bat"]);
    assert_eq!(found, Some(shim));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn prefers_exe_over_cmd_when_both_exist_in_same_dir() {
    let dir = temp_dir("prefer-exe");
    let exe = dir.join("opencode.exe");
    let cmd = dir.join("opencode.cmd");
    fs::write(&exe, b"MZ").unwrap();
    fs::write(&cmd, "@echo off\r\n").unwrap();

    let found = resolve_command_in_dirs("opencode", &[dir.clone()], &[".exe", ".cmd", ".bat"]);
    assert_eq!(found, Some(exe));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn resolves_path_without_extension_to_cmd_and_returns_none_when_missing() {
    let dir = temp_dir("path-no-ext");
    let shim = dir.join("opencode.cmd");
    fs::write(&shim, "@echo off\r\n").unwrap();

    let path_without_ext = dir.join("opencode").to_string_lossy().to_string();
    let found = resolve_command_in_dirs(&path_without_ext, &[], &[".exe", ".cmd"]);
    assert_eq!(found, Some(shim));

    let missing = resolve_command_in_dirs("nonexistent-bin", &[dir.clone()], &[".exe", ".cmd"]);
    assert_eq!(missing, None);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn resolves_bare_posix_command_without_extensions() {
    let dir = temp_dir("posix-bare");
    let bin = dir.join("opencode");
    fs::write(&bin, "#!/bin/sh\necho ok\n").unwrap();

    let found = resolve_command_in_dirs("opencode", &[dir.clone()], &[]);
    assert_eq!(found, Some(bin));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn default_posix_search_dirs_includes_homebrew_user_bins_and_latest_nvm() {
    let home = temp_dir("posix-home");
    let nvm_v9 = home.join(".nvm").join("versions").join("node").join("v9.9.0").join("bin");
    let nvm_v20 = home.join(".nvm").join("versions").join("node").join("v20.11.0").join("bin");
    let nvm_v22 = home.join(".nvm").join("versions").join("node").join("v22.5.0").join("bin");
    fs::create_dir_all(&nvm_v9).unwrap();
    fs::create_dir_all(&nvm_v20).unwrap();
    fs::create_dir_all(&nvm_v22).unwrap();

    let dirs = default_posix_search_dirs(Some(&home));
    assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
    assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
    assert!(dirs.contains(&PathBuf::from("/snap/bin")));
    assert!(dirs.contains(&home.join(".local").join("bin")));
    assert!(dirs.contains(&home.join(".cargo").join("bin")));
    assert!(dirs.contains(&home.join(".bun").join("bin")));
    assert!(dirs.contains(&home.join(".volta").join("bin")));
    assert!(dirs.contains(&home.join(".fnm").join("aliases").join("default").join("bin")));
    assert!(dirs.contains(&home.join(".opencode").join("bin")));
    assert!(dirs.contains(&nvm_v22));
    assert!(!dirs.contains(&nvm_v9));

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn expand_windows_env_vars_expands_known_and_preserves_unknown() {
    let expanded = expand_windows_env_vars(
        r"%SystemRoot%\system32;%USERPROFILE%\.volta\bin;%ProgramFiles%\nodejs;%UNKNOWN_TOKEN%\bin",
        |k| match k {
            "SystemRoot" => Some(r"C:\Windows".to_string()),
            "USERPROFILE" => Some(r"C:\Users\alice".to_string()),
            "ProgramFiles" => Some(r"C:\Program Files".to_string()),
            _ => None,
        },
    );
    assert_eq!(
        expanded,
        r"C:\Windows\system32;C:\Users\alice\.volta\bin;C:\Program Files\nodejs;%UNKNOWN_TOKEN%\bin"
    );
}

#[test]
fn default_windows_search_dirs_includes_common_node_and_runtime_locations() {
    let dirs = default_windows_search_dirs(|k| match k {
        "ProgramFiles" => Some(r"C:\Program Files".to_string()),
        "ProgramFiles(x86)" => Some(r"C:\Program Files (x86)".to_string()),
        "LOCALAPPDATA" => Some(r"C:\Users\alice\AppData\Local".to_string()),
        "APPDATA" => Some(r"C:\Users\alice\AppData\Roaming".to_string()),
        "NVM_SYMLINK" => Some(r"C:\nvm4w\nodejs".to_string()),
        "USERPROFILE" => Some(r"C:\Users\alice".to_string()),
        _ => None,
    });

    assert!(dirs.contains(&PathBuf::from(r"C:\Program Files\nodejs")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Program Files").join("Antigravity").join("bin")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Program Files (x86)").join("nodejs")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice\AppData\Local").join("Programs").join("nodejs")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice\AppData\Local").join("agy").join("bin")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice\AppData\Local").join("Programs").join("Antigravity").join("bin")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice\AppData\Roaming").join("npm")));
    assert!(dirs.contains(&PathBuf::from(r"C:\nvm4w\nodejs")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice").join(".volta").join("bin")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice").join("scoop").join("shims")));
    assert!(dirs.contains(&PathBuf::from(r"C:\Users\alice").join(".bun").join("bin")));
}

#[test]
fn merge_path_dirs_preserves_order_and_deduplicates() {
    let d1 = PathBuf::from("/custom/bin");
    let d2 = PathBuf::from("/usr/bin");
    let d3 = PathBuf::from("/opt/homebrew/bin");
    let existing = std::env::join_paths([&d1, &d2]).unwrap();

    let merged = merge_path_dirs(Some(OsStr::new(&existing)), &[d2.clone(), d3.clone()]);
    let parts: Vec<PathBuf> = std::env::split_paths(&merged).collect();
    assert_eq!(parts, vec![d1, d2, d3]);
}

#[test]
fn enriched_process_path_preserves_override_prefix() {
    let dir = temp_dir("override-path");
    let override_str = dir.to_string_lossy().to_string();
    let enriched = enriched_process_path(Some(&override_str)).expect("should return PATH");
    let parts: Vec<PathBuf> = std::env::split_paths(&enriched).collect();
    assert_eq!(parts.first(), Some(&dir));

    let _ = fs::remove_dir_all(&dir);
}
