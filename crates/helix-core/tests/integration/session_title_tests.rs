use helix_core::service::{
    build_title_generation_prompt, can_auto_update_session_title, is_default_session_title,
    sanitize_generated_title, shorten_session_title, strip_prompt_metadata_for_title,
};

#[test]
fn detects_default_session_titles() {
    assert!(is_default_session_title("New chat"));
    assert!(is_default_session_title("New Chat"));
    assert!(is_default_session_title("  new chat  "));
    assert!(is_default_session_title("Quick chat"));
    assert!(is_default_session_title("Quick Chat"));
    assert!(is_default_session_title("Team session"));
    assert!(is_default_session_title("Team Session"));
    // Captain threads keep their explicit default names unless manually renamed by the user
    assert!(!is_default_session_title("Workspace Captain"));
    assert!(!is_default_session_title("Workspace Captain 2"));
    assert!(!is_default_session_title("helix-acp Captain"));
    assert!(!is_default_session_title("Health Captain"));
    assert!(!is_default_session_title("Audit Repository"));
}

#[test]
fn allows_auto_update_only_for_default_or_provisional_title() {
    assert!(can_auto_update_session_title("New chat", None));
    assert!(can_auto_update_session_title(
        "Audit this repository in parallel",
        Some("Audit this repository in parallel")
    ));
    assert!(!can_auto_update_session_title(
        "My Custom Name",
        Some("Audit this repository in parallel")
    ));
}

#[test]
fn strips_badge_comments_and_leading_slash_command_for_titles() {
    let raw = "<!--HELIX_CHAT_BADGES:{\"command\":{\"name\":\"swarm\"}}-->\n/swarm Audit this repository in parallel with 3 workers";
    assert_eq!(
        strip_prompt_metadata_for_title(raw),
        "Audit this repository in parallel with 3 workers"
    );
    assert_eq!(
        shorten_session_title(raw),
        "Audit this repository in parallel"
    );
}

#[test]
fn sanitizes_generated_titles_from_acp_replies() {
    assert_eq!(
        sanitize_generated_title("Title: \"Parallel Repository Audit.\"\nExtra explanation"),
        "Parallel Repository Audit"
    );
    assert_eq!(
        sanitize_generated_title("## `Fix Tab Focus Bug`"),
        "Fix Tab Focus Bug"
    );
    assert_eq!(
        sanitize_generated_title("Plan title: \"Voice Mode\""),
        "Voice Mode"
    );
}

#[test]
fn builds_title_generation_prompt_with_and_without_reply() {
    let without_reply = build_title_generation_prompt("/plan Add slash command pills", "");
    assert!(without_reply.contains("Add slash command pills"));
    assert!(!without_reply.contains("Assistant reply:"));

    let with_reply = build_title_generation_prompt(
        "/plan Add slash command pills",
        "Here is the implementation plan.",
    );
    assert!(with_reply.contains("Add slash command pills"));
    assert!(with_reply.contains("Assistant reply:"));
    assert!(with_reply.contains("Here is the implementation plan."));
}
