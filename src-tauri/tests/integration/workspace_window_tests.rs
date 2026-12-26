use helix_acp_harness_lib::commands::workspace_window_label;

#[test]
fn workspace_window_label_sanitizes_key() {
    assert_eq!(
        workspace_window_label("mission-control"),
        "workspace-mission-control"
    );
    assert_eq!(
        workspace_window_label("pr:p1/42"),
        "workspace-pr-p1-42"
    );
    assert_eq!(
        workspace_window_label("issue_123"),
        "workspace-issue_123"
    );
}
