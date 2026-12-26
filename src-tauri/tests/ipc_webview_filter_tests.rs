use helix_acp_harness_lib::commands::{
    is_helix_ui_webview_label, native_browser_webview_label, session_window_label,
    target_helix_ui_webview_labels, NATIVE_BROWSER_WEBVIEW_PREFIX,
};

#[test]
fn is_helix_ui_webview_label_excludes_native_browser_webviews() {
    assert_eq!(NATIVE_BROWSER_WEBVIEW_PREFIX, "helix-browser-");

    // Helix UI surfaces must receive backend IPC events
    assert!(is_helix_ui_webview_label("main"));
    assert!(is_helix_ui_webview_label(&session_window_label("sess-123")));
    assert!(is_helix_ui_webview_label("workspace-abc"));

    // External native browser child/popout webviews must be skipped
    assert!(!is_helix_ui_webview_label("helix-browser-popout"));
    assert!(!is_helix_ui_webview_label(&native_browser_webview_label(
        "sess-123"
    )));
    assert!(!is_helix_ui_webview_label(&native_browser_webview_label(
        ""
    )));
    assert!(!is_helix_ui_webview_label("helix-browser-custom"));
}

#[test]
fn target_helix_ui_webview_labels_filters_out_all_external_browser_webviews() {
    let browser_a = native_browser_webview_label("sess-alpha");
    let browser_b = native_browser_webview_label("sess-beta");
    let session_win = session_window_label("sess-alpha");

    let all_labels = [
        "main",
        browser_a.as_str(),
        session_win.as_str(),
        "helix-browser-popout",
        "workspace-1",
        browser_b.as_str(),
    ];

    let targets = target_helix_ui_webview_labels(all_labels);
    assert_eq!(targets, vec!["main", session_win.as_str(), "workspace-1"]);
}
