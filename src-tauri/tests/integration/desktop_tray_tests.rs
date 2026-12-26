use helix_acp_harness_lib::db::db_filename_for_build;
use helix_acp_harness_lib::{
    resolve_tray_menu_action, separator_indices_to_prune, should_hide_to_tray_on_close,
    should_remove_webview2_context_menu_item, TrayAction,
};

#[test]
fn main_window_hides_to_tray_on_close_while_other_windows_close() {
    assert!(should_hide_to_tray_on_close("main"));
    assert!(!should_hide_to_tray_on_close("browser-popout"));
    assert!(!should_hide_to_tray_on_close(""));
}

#[test]
fn resolves_tray_menu_actions() {
    assert_eq!(resolve_tray_menu_action("open"), Some(TrayAction::Open));
    assert_eq!(resolve_tray_menu_action("quit"), Some(TrayAction::Quit));
    assert_eq!(resolve_tray_menu_action("unknown"), None);
}

#[test]
fn uses_separate_sqlite_db_filename_in_debug_vs_release() {
    assert_eq!(db_filename_for_build(true), "helix-dev.db");
    assert_eq!(db_filename_for_build(false), "helix.db");
}

#[test]
fn filters_browser_chrome_items_from_webview2_context_menu_while_keeping_spellcheck_and_edit() {
    assert!(should_remove_webview2_context_menu_item("inspectElement"));
    assert!(should_remove_webview2_context_menu_item("moreTools"));
    assert!(should_remove_webview2_context_menu_item("other"));
    assert!(should_remove_webview2_context_menu_item("writingDirection"));
    assert!(should_remove_webview2_context_menu_item("print"));

    // Preserve spellcheck & standard text editing actions
    assert!(!should_remove_webview2_context_menu_item("spellCheckSuggestion"));
    assert!(!should_remove_webview2_context_menu_item("addToDictionary"));
    assert!(!should_remove_webview2_context_menu_item("emoji"));
    assert!(!should_remove_webview2_context_menu_item("undo"));
    assert!(!should_remove_webview2_context_menu_item("cut"));
    assert!(!should_remove_webview2_context_menu_item("copy"));
    assert!(!should_remove_webview2_context_menu_item("paste"));
    assert!(!should_remove_webview2_context_menu_item("pasteAndMatchStyle"));
    assert!(!should_remove_webview2_context_menu_item("selectAll"));
}

#[test]
fn prunes_leading_trailing_and_consecutive_separators() {
    // [sep, item, sep, sep, item, sep] -> prune indices 0, 3, 5
    assert_eq!(
        separator_indices_to_prune(&[true, false, true, true, false, true]),
        vec![0, 3, 5]
    );
    // All separators -> prune all
    assert_eq!(separator_indices_to_prune(&[true, true]), vec![0, 1]);
    // Clean menu -> prune none
    assert_eq!(
        separator_indices_to_prune(&[false, true, false]),
        Vec::<usize>::new()
    );
}

#[test]
fn extracts_origin_from_webview_urls() {
    use helix_acp_harness_lib::commands::extract_origin_from_url;

    assert_eq!(
        extract_origin_from_url("http://tauri.localhost/index.html?foo=1"),
        Some("http://tauri.localhost".to_string())
    );
    assert_eq!(
        extract_origin_from_url("http://localhost:1420/sessions/123"),
        Some("http://localhost:1420".to_string())
    );
    assert_eq!(
        extract_origin_from_url("https://helix.example.com"),
        Some("https://helix.example.com".to_string())
    );
    assert_eq!(extract_origin_from_url("not-a-url"), None);
}

#[test]
fn builds_safe_session_window_labels_and_closes_them_without_hiding_to_tray() {
    use helix_acp_harness_lib::commands::session_window_label;

    let label = session_window_label("abc-123_def");
    assert_eq!(label, "session-abc-123_def");
    assert!(!should_hide_to_tray_on_close(&label));

    assert_eq!(
        session_window_label("weird/id:with spaces"),
        "session-weird_id_with_spaces"
    );
}
