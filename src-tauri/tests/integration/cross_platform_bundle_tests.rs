use std::path::PathBuf;

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

#[test]
fn tauri_bundle_png_icons_are_valid_rgba() {
    let icons_dir = manifest_dir().join("icons");
    for name in ["32x32.png", "128x128.png", "128x128@2x.png", "icon.png"] {
        let path = icons_dir.join(name);
        let bytes = std::fs::read(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {}", path.display(), e));
        assert!(
            bytes.len() >= 26 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n",
            "{} is not a valid PNG file",
            name
        );
        let color_type = bytes[25];
        assert_eq!(
            color_type, 6,
            "{} must be 32-bit RGBA (color_type=6) for macOS/Linux Tauri bundling, got {}",
            name, color_type
        );
    }

    let icns = std::fs::read(icons_dir.join("icon.icns")).expect("icon.icns must exist");
    assert!(icns.len() >= 8 && &icns[0..4] == b"icns", "icon.icns must have valid icns header");

    let ico = std::fs::read(icons_dir.join("icon.ico")).expect("icon.ico must exist");
    assert!(ico.len() >= 6 && ico[0] == 0 && ico[1] == 0 && ico[2] == 1 && ico[3] == 0, "icon.ico must have valid ICO header");
}

#[test]
fn windows_only_snap_layout_capability_is_platform_scoped() {
    let cap_dir = manifest_dir().join("capabilities");
    let default_cap: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(cap_dir.join("default.json"))
            .expect("default.json capability must exist"),
    )
    .expect("default.json must be valid JSON");

    let default_perms = default_cap["permissions"]
        .as_array()
        .expect("default.json permissions must be an array");
    assert!(
        !default_perms
            .iter()
            .any(|p| p.as_str() == Some("snap-layout:default")),
        "default.json must not include Windows-only snap-layout:default"
    );

    let win_cap: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(cap_dir.join("windows.json"))
            .expect("windows.json capability must exist"),
    )
    .expect("windows.json must be valid JSON");

    let platforms = win_cap["platforms"]
        .as_array()
        .expect("windows.json must specify platforms");
    assert_eq!(platforms, &vec![serde_json::json!("windows")]);
    assert!(win_cap["permissions"]
        .as_array()
        .expect("windows.json permissions must be an array")
        .iter()
        .any(|p| p.as_str() == Some("snap-layout:default")));
}

#[test]
fn windows_only_crates_are_not_in_unconditional_dependencies() {
    let cargo_toml = std::fs::read_to_string(manifest_dir().join("Cargo.toml"))
        .expect("src-tauri/Cargo.toml must exist");

    let mut in_unconditional_deps = false;
    for raw_line in cargo_toml.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') {
            in_unconditional_deps = line == "[dependencies]";
            continue;
        }
        if in_unconditional_deps {
            for win_crate in ["tauri-plugin-snap-layout", "webview2-com", "windows-core"] {
                assert!(
                    !line.starts_with(win_crate),
                    "{} must be gated under [target.'cfg(target_os = \"windows\")'.dependencies]",
                    win_crate
                );
            }
        }
    }
}

#[test]
fn main_window_disables_native_drag_drop_for_html5_file_drop() {
    let conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir().join("tauri.conf.json"))
            .expect("src-tauri/tauri.conf.json must exist"),
    )
    .expect("tauri.conf.json must be valid JSON");

    let windows = conf["app"]["windows"]
        .as_array()
        .expect("app.windows must be an array");
    assert!(!windows.is_empty(), "app.windows must not be empty");
    assert_eq!(
        windows[0]["dragDropEnabled"],
        serde_json::json!(false),
        "main window must set dragDropEnabled=false so HTML5 drag-and-drop reaches the chat composer"
    );
}

#[test]
fn main_window_configures_bounded_webview2_cache_args() {
    let conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir().join("tauri.conf.json"))
            .expect("src-tauri/tauri.conf.json must exist"),
    )
    .expect("tauri.conf.json must be valid JSON");

    let windows = conf["app"]["windows"]
        .as_array()
        .expect("app.windows must be an array");
    assert!(!windows.is_empty(), "app.windows must not be empty");
    let args = windows[0]["additionalBrowserArgs"]
        .as_str()
        .expect("main window must configure additionalBrowserArgs for WebView2 cache bounds");
    assert!(
        args.contains("--disk-cache-size=67108864"),
        "additionalBrowserArgs must cap WebView2 disk cache size, got: {}",
        args
    );
    assert!(
        args.contains("--media-cache-size=33554432"),
        "additionalBrowserArgs must cap WebView2 media cache size, got: {}",
        args
    );
}

#[test]
fn default_capability_covers_main_session_and_workspace_windows() {
    let cap: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir().join("capabilities").join("default.json"))
            .expect("src-tauri/capabilities/default.json must exist"),
    )
    .expect("default.json must be valid JSON");

    let windows: Vec<&str> = cap["windows"]
        .as_array()
        .expect("capabilities.default.json windows must be an array")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();

    assert!(windows.contains(&"main"), "default capability must include main");
    assert!(
        windows.contains(&"session-*"),
        "default capability must include session-*"
    );
    assert!(
        windows.contains(&"workspace-*"),
        "default capability must include workspace-*"
    );
}
