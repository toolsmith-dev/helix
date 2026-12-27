use helix_core::acp::protocol::PermissionOption;
use helix_core::captain::{
    build_captain_guardrail_reject_response, is_helix_mcp_tool, should_guardrail_block_captain_tool,
    CAPTAIN_TOOL_GUARDRAIL_MESSAGE,
};
use helix_core::service::{augment_stdio_args_for_session, OMP_CAPTAIN_READ_ONLY_TOOLS};

#[test]
fn captain_guardrail_blocks_mutating_and_execute_kinds() {
    for kind in ["edit", "write", "delete", "move", "execute", "EDIT", "Execute"] {
        assert!(
            should_guardrail_block_captain_tool(Some(kind), Some("custom_tool"), "custom_tool"),
            "expected kind `{kind}` to be blocked in Captain mode"
        );
    }
}

#[test]
fn captain_guardrail_blocks_mutating_and_shell_tool_names_without_kind() {
    let cases = [
        (Some("bash"), "$ npm test"),
        (Some("edit"), "edit"),
        (Some("write"), "write: src/math.js"),
        (Some("write_file"), "Write src/math.js"),
        (Some("edit_file"), "Edit src/math.js"),
        (Some("run_command"), "Run shell command"),
        (Some("ast_edit"), "AST edit"),
        (Some("apply_patch"), "Apply patch"),
        (None, "$ node --test"),
        (None, "write: src/math.test.js"),
        (None, "edit: src/math.js"),
    ];
    for (name, title) in cases {
        assert!(
            should_guardrail_block_captain_tool(None, name, title),
            "expected ({name:?}, {title:?}) to be blocked in Captain mode"
        );
        assert!(
            should_guardrail_block_captain_tool(Some("other"), name, title),
            "expected kind=other ({name:?}, {title:?}) to be blocked in Captain mode"
        );
    }
}

#[test]
fn captain_guardrail_allows_read_only_tools() {
    let cases = [
        (Some("read"), Some("read"), "read: src/math.js"),
        (Some("search"), Some("grep"), "grep: foo"),
        (Some("fetch"), Some("web_fetch"), "Fetch docs"),
        (Some("think"), Some("think"), "Thinking"),
        (None, Some("read_file"), "Read file"),
        (None, Some("grep"), "Grep"),
        (None, Some("list_dir"), "List directory"),
        (None, Some("find_by_name"), "Find files"),
    ];
    for (kind, name, title) in cases {
        assert!(
            !should_guardrail_block_captain_tool(kind, name, title),
            "expected read-only tool ({kind:?}, {name:?}, {title:?}) to be allowed"
        );
    }
}

#[test]
fn captain_guardrail_always_allows_helix_mcp_tools() {
    let cases = [
        (Some("other"), Some("captain_post_message"), "captain_post_message"),
        (Some("other"), Some("app_create_session"), "app_create_session"),
        (Some("other"), Some("app_start_teamwork"), "app_start_teamwork"),
        (
            Some("execute"),
            Some("mcp__helix_app_app_create_session"),
            "mcp__helix_app_app_create_session",
        ),
        (
            Some("execute"),
            Some("mcp__helix_memory__memory_retain"),
            "mcp__helix_memory__memory_retain",
        ),
        (Some("other"), Some("helix-app:captain_ask_user"), "captain_ask_user"),
        (Some("execute"), Some("memory_recall"), "memory_recall"),
        (Some("execute"), Some("pr_list"), "pr_list"),
        (Some("execute"), Some("notify_user"), "notify_user"),
    ];
    for (kind, name, title) in cases {
        assert!(
            is_helix_mcp_tool(name, title),
            "expected ({name:?}, {title:?}) to be classified as a Helix MCP tool"
        );
        assert!(
            !should_guardrail_block_captain_tool(kind, name, title),
            "expected Helix MCP tool ({kind:?}, {name:?}, {title:?}) to never be blocked"
        );
    }
}

#[test]
fn captain_guardrail_reject_response_picks_reject_option_and_includes_reason() {
    let options = vec![
        PermissionOption {
            option_id: "allow_once".to_string(),
            name: "Allow once".to_string(),
            kind: Some("allow_once".to_string()),
        },
        PermissionOption {
            option_id: "reject_once".to_string(),
            name: "Reject".to_string(),
            kind: Some("reject_once".to_string()),
        },
    ];
    let resp = build_captain_guardrail_reject_response(&options);
    assert_eq!(resp["outcome"]["outcome"], "selected");
    assert_eq!(resp["outcome"]["optionId"], "reject_once");
    assert_eq!(resp["_meta"]["reason"], CAPTAIN_TOOL_GUARDRAIL_MESSAGE);

    let fallback = build_captain_guardrail_reject_response(&[]);
    assert_eq!(fallback["outcome"]["outcome"], "cancelled");
    assert_eq!(fallback["_meta"]["reason"], CAPTAIN_TOOL_GUARDRAIL_MESSAGE);
}

#[test]
fn omp_captain_stdio_args_restrict_builtin_tools_to_read_only() {
    let captain_args = augment_stdio_args_for_session(
        "omp",
        vec!["acp".to_string()],
        None,
        true,
    );
    assert_eq!(
        captain_args,
        vec![
            "acp".to_string(),
            format!("--tools={}", OMP_CAPTAIN_READ_ONLY_TOOLS)
        ]
    );

    let win_captain_args = augment_stdio_args_for_session(
        r"C:\Users\dev\AppData\Local\omp\omp.exe",
        vec!["acp".to_string()],
        None,
        true,
    );
    assert!(win_captain_args.contains(&format!("--tools={}", OMP_CAPTAIN_READ_ONLY_TOOLS)));

    // Non-Captain sessions keep full OMP built-in tools
    let normal_args = augment_stdio_args_for_session(
        "omp",
        vec!["acp".to_string()],
        None,
        false,
    );
    assert_eq!(normal_args, vec!["acp".to_string()]);

    // Respect explicit user --tools or --no-tools overrides
    let explicit_tools = augment_stdio_args_for_session(
        "omp",
        vec!["acp".to_string(), "--tools=read".to_string()],
        None,
        true,
    );
    assert_eq!(
        explicit_tools,
        vec!["acp".to_string(), "--tools=read".to_string()]
    );

    let no_tools = augment_stdio_args_for_session(
        "omp",
        vec!["acp".to_string(), "--no-tools".to_string()],
        None,
        true,
    );
    assert_eq!(
        no_tools,
        vec!["acp".to_string(), "--no-tools".to_string()]
    );

    // Non-OMP agents are unaffected
    let claude_args = augment_stdio_args_for_session(
        "claude-agent-acp",
        vec![],
        None,
        true,
    );
    assert!(claude_args.is_empty());
}
