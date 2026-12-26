use helix_acp_harness_lib::commands::{
    native_browser_webview_label, parse_native_browser_url, resolve_external_browser_target,
    session_window_label, ExternalBrowserTarget,
};
use helix_acp_harness_lib::native_browser::{
    needs_reparent, resolve_reparent_url, resolve_session_host_window_label,
    should_show_native_browser_bounds, MAIN_WINDOW_LABEL,
};

#[test]
fn sanitizes_session_id_for_native_browser_webview_label() {
    assert_eq!(
        native_browser_webview_label("sess-123_abc"),
        "helix-browser-sess-123_abc"
    );
    assert_eq!(
        native_browser_webview_label("bad/chars:here!"),
        "helix-browser-badcharshere"
    );
    assert_eq!(native_browser_webview_label("///"), "helix-browser-default");
    let long_id = "a".repeat(60);
    let label = native_browser_webview_label(&long_id);
    assert_eq!(label, format!("helix-browser-{}", "a".repeat(40)));
}

#[test]
fn parse_native_browser_url_allows_http_https_file_and_local_paths() {
    assert_eq!(
        parse_native_browser_url("https://example.com").unwrap().as_str(),
        "https://example.com/"
    );
    assert_eq!(
        parse_native_browser_url("http://127.0.0.1:8765/index.html")
            .unwrap()
            .as_str(),
        "http://127.0.0.1:8765/index.html"
    );
    assert_eq!(
        parse_native_browser_url("file:///C:/dev/report.html")
            .unwrap()
            .as_str(),
        "file:///C:/dev/report.html"
    );
    assert_eq!(
        parse_native_browser_url(r"C:\dev\my game.html")
            .unwrap()
            .as_str(),
        "file:///C:/dev/my%20game.html"
    );
    assert_eq!(parse_native_browser_url("").unwrap().as_str(), "about:blank");
    assert!(parse_native_browser_url("file:///").is_err());
    assert!(parse_native_browser_url("file://evil/share/index.html").is_err());
    assert!(parse_native_browser_url("javascript:alert(1)").is_err());
    assert!(parse_native_browser_url("ftp://example.com/a.html").is_err());
}

#[test]
fn resolve_external_browser_target_handles_web_urls_and_local_files() {
    assert_eq!(
        resolve_external_browser_target("https://example.com/game").unwrap(),
        ExternalBrowserTarget::Url("https://example.com/game".to_string())
    );
    #[cfg(windows)]
    {
        assert_eq!(
            resolve_external_browser_target(r#""C:\dev\flappbird2\index.html""#).unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from(
                r"C:\dev\flappbird2\index.html"
            ))
        );
        assert_eq!(
            resolve_external_browser_target("file:///C:/dev/my%20game/index.html").unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from(
                r"C:\dev\my game\index.html"
            ))
        );
        assert_eq!(
            resolve_external_browser_target(r"C:\dev\diagram.svg").unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from(r"C:\dev\diagram.svg"))
        );
        assert!(resolve_external_browser_target(r"C:\Windows\System32\calc.exe").is_err());
        assert!(resolve_external_browser_target(r"C:\dev\script.ps1").is_err());
        assert!(resolve_external_browser_target(r"C:\dev\run.bat").is_err());
        assert!(resolve_external_browser_target(r"C:\dev\flappbird2").is_err());
    }
    #[cfg(unix)]
    {
        assert_eq!(
            resolve_external_browser_target(r#""/tmp/flappbird2/index.html""#).unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from(
                "/tmp/flappbird2/index.html"
            ))
        );
        assert_eq!(
            resolve_external_browser_target("/tmp/my game/index.html").unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from("/tmp/my game/index.html"))
        );
        assert_eq!(
            resolve_external_browser_target("file:///tmp/my%20game/index.html").unwrap(),
            ExternalBrowserTarget::FilePath(std::path::PathBuf::from("/tmp/my game/index.html"))
        );
        assert!(resolve_external_browser_target("/usr/bin/sh").is_err());
        assert!(resolve_external_browser_target("/tmp/run.sh").is_err());
        assert!(resolve_external_browser_target("/tmp").is_err());
    }
    assert!(resolve_external_browser_target("file://evil/share/index.html").is_err());
    assert!(resolve_external_browser_target("file://evil/share/payload.exe").is_err());
    assert!(resolve_external_browser_target("").is_err());
    assert!(resolve_external_browser_target("javascript:alert(1)").is_err());
}

#[test]
fn resolve_session_host_window_label_prefers_detached_window_then_main() {
    let detached = session_window_label("sess-123");
    assert_eq!(detached, "session-sess-123");

    // Prefers detached session window when both exist
    let resolved = resolve_session_host_window_label("sess-123", |label| {
        label == detached || label == MAIN_WINDOW_LABEL
    });
    assert_eq!(resolved.as_deref(), Some("session-sess-123"));

    // Falls back to "main" when detached window is not present
    let fallback =
        resolve_session_host_window_label("sess-123", |label| label == MAIN_WINDOW_LABEL);
    assert_eq!(fallback.as_deref(), Some("main"));

    // Returns None when neither window exists
    let missing = resolve_session_host_window_label("sess-123", |_| false);
    assert_eq!(missing, None);

    // Sanitizes special characters to match session_window_label
    let sanitized_resolved = resolve_session_host_window_label("a/b:c", |label| {
        label == "session-a_b_c" || label == MAIN_WINDOW_LABEL
    });
    assert_eq!(sanitized_resolved.as_deref(), Some("session-a_b_c"));

    // Empty or whitespace-only session IDs fall back directly to "main"
    let empty_resolved = resolve_session_host_window_label("   ", |label| {
        label == "session-" || label == MAIN_WINDOW_LABEL
    });
    assert_eq!(empty_resolved.as_deref(), Some("main"));
}

#[test]
fn needs_reparent_detects_parent_window_changes() {
    assert!(!needs_reparent("main", "main"));
    assert!(!needs_reparent("session-abc", "session-abc"));
    assert!(needs_reparent("main", "session-abc"));
    assert!(needs_reparent("session-abc", "main"));
    assert!(needs_reparent("session-abc", "session-def"));
}

#[test]
fn resolve_reparent_url_preserves_existing_url_unless_explicit_target_given() {
    assert_eq!(
        resolve_reparent_url(Some("https://old.example.com"), Some("https://new.example.com")),
        "https://new.example.com"
    );
    assert_eq!(
        resolve_reparent_url(Some("https://old.example.com/page"), None),
        "https://old.example.com/page"
    );
    assert_eq!(
        resolve_reparent_url(Some("https://old.example.com/page"), Some("about:blank")),
        "https://old.example.com/page"
    );
    assert_eq!(
        resolve_reparent_url(Some("https://old.example.com/page"), Some("  ABOUT:BLANK  ")),
        "https://old.example.com/page"
    );
    assert_eq!(
        resolve_reparent_url(Some("https://old.example.com/page"), Some("   ")),
        "https://old.example.com/page"
    );
    assert_eq!(resolve_reparent_url(None, None), "about:blank");
    assert_eq!(
        resolve_reparent_url(Some("about:blank"), Some("")),
        "about:blank"
    );
}

#[test]
fn should_show_native_browser_bounds_enforces_visibility_and_min_dimensions() {
    assert!(should_show_native_browser_bounds(true, 2.0, 2.0));
    assert!(should_show_native_browser_bounds(true, 800.0, 600.0));
    assert!(!should_show_native_browser_bounds(false, 800.0, 600.0));
    assert!(!should_show_native_browser_bounds(true, 1.99, 600.0));
    assert!(!should_show_native_browser_bounds(true, 800.0, 1.99));
    assert!(!should_show_native_browser_bounds(true, 0.0, 0.0));
    assert!(!should_show_native_browser_bounds(true, -10.0, 400.0));
    assert!(!should_show_native_browser_bounds(true, f64::NAN, 400.0));
    assert!(!should_show_native_browser_bounds(true, 400.0, f64::INFINITY));
}
