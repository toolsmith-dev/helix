use std::collections::HashMap;

use helix_core::acp::omp::OMP_CAPTAIN_READ_ONLY_TOOLS;
use helix_core::acp::protocol::{
    ConfigOptionChoice, PermissionOption, SessionConfigOption, SessionNewResult,
};
use helix_core::captain::{
    build_captain_guardrail_reject_response, is_dangerous_captain_mode, is_helix_mcp_tool,
    is_helix_mcp_tool_call, is_helix_secrets_tool_call, plan_captain_mode_step_down,
    should_auto_approve_captain_helix_mcp_tool, should_guardrail_block_captain_tool,
    should_guardrail_block_captain_tool_call, CaptainModeStepDown, CAPTAIN_TOOL_GUARDRAIL_MESSAGE,
};
use helix_core::service::{
    augment_stdio_args_for_session, augment_stdio_env_for_session, JCODE_CAPTAIN_DISABLED_TOOLS,
};
use serde_json::json;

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

#[test]
fn captain_strips_global_bypass_flags_but_preserves_npx_launcher_and_non_captain() {
    let raw_args = vec![
        "acp".to_string(),
        "--yolo".to_string(),
        "-y".to_string(),
        "--dangerously-skip-permissions".to_string(),
        "--skip-permissions-unsafe".to_string(),
        "--trust-all-tools".to_string(),
        "--accept-all".to_string(),
        "--allow-all-tools".to_string(),
        "--auto".to_string(),
        "--auto=high".to_string(),
        "--model=sonnet".to_string(),
    ];

    let captain_args =
        augment_stdio_args_for_session("claude-agent-acp", raw_args.clone(), None, true);
    assert_eq!(
        captain_args,
        vec!["acp".to_string(), "--model=sonnet".to_string()]
    );

    // Non-Captain child workstreams are completely untouched
    let non_captain_args =
        augment_stdio_args_for_session("claude-agent-acp", raw_args.clone(), None, false);
    assert_eq!(non_captain_args, raw_args);

    // `npx -y <pkg>` must preserve npx's own `-y`, while stripping agent bypass flags after `<pkg>`
    let npx_args = vec![
        "-y".to_string(),
        "@agentclientprotocol/claude-agent-acp".to_string(),
        "--dangerously-skip-permissions".to_string(),
        "-y".to_string(),
        "--yolo".to_string(),
    ];
    let npx_captain_args = augment_stdio_args_for_session("npx", npx_args.clone(), None, true);
    assert_eq!(
        npx_captain_args,
        vec![
            "-y".to_string(),
            "@agentclientprotocol/claude-agent-acp".to_string(),
        ]
    );
    assert_eq!(
        augment_stdio_args_for_session("npx", npx_args.clone(), None, false),
        npx_args
    );
}

#[test]
fn jcode_captain_injects_disabled_tools_unless_overridden() {
    let captain_args = augment_stdio_args_for_session(
        "jcode",
        vec!["acp".to_string(), "--yolo".to_string()],
        None,
        true,
    );
    assert_eq!(
        captain_args,
        vec![
            "acp".to_string(),
            format!("--disabled-tools={}", JCODE_CAPTAIN_DISABLED_TOOLS),
        ]
    );

    // Windows executable path
    let win_args = augment_stdio_args_for_session(
        r"C:\tools\jcode.exe",
        vec!["acp".to_string()],
        None,
        true,
    );
    assert!(win_args.contains(&format!("--disabled-tools={}", JCODE_CAPTAIN_DISABLED_TOOLS)));

    // Respects explicit --disabled-tools or --tools
    let with_disabled = augment_stdio_args_for_session(
        "jcode",
        vec!["acp".to_string(), "--disabled-tools=bash".to_string()],
        None,
        true,
    );
    assert_eq!(
        with_disabled,
        vec!["acp".to_string(), "--disabled-tools=bash".to_string()]
    );

    let with_tools = augment_stdio_args_for_session(
        "jcode",
        vec!["acp".to_string(), "--tools=read,grep".to_string()],
        None,
        true,
    );
    assert_eq!(
        with_tools,
        vec!["acp".to_string(), "--tools=read,grep".to_string()]
    );

    // Non-Captain jcode session is untouched
    let normal_args = augment_stdio_args_for_session(
        "jcode",
        vec!["acp".to_string(), "--yolo".to_string()],
        None,
        false,
    );
    assert_eq!(
        normal_args,
        vec!["acp".to_string(), "--yolo".to_string()]
    );
}

#[test]
fn goose_captain_injects_goose_mode_approve_in_env() {
    let empty: HashMap<String, String> = HashMap::new();
    let captain_env = augment_stdio_env_for_session("goose", empty.clone(), true);
    assert_eq!(
        captain_env.get("GOOSE_MODE").map(String::as_str),
        Some("approve")
    );

    // Overrides non-approve GOOSE_MODE (e.g. `auto`) in Captain sessions
    let mut auto_env = HashMap::new();
    auto_env.insert("GOOSE_MODE".to_string(), "auto".to_string());
    auto_env.insert("KEEP_ME".to_string(), "1".to_string());
    let overridden = augment_stdio_env_for_session(r"C:\bin\goose.exe", auto_env.clone(), true);
    assert_eq!(
        overridden.get("GOOSE_MODE").map(String::as_str),
        Some("approve")
    );
    assert_eq!(overridden.get("KEEP_ME").map(String::as_str), Some("1"));

    // Leaves non-Captain goose sessions untouched
    let non_captain = augment_stdio_env_for_session("goose", auto_env.clone(), false);
    assert_eq!(
        non_captain.get("GOOSE_MODE").map(String::as_str),
        Some("auto")
    );

    // Leaves non-goose agents untouched even in Captain mode
    let claude_env = augment_stdio_env_for_session("claude-agent-acp", empty, true);
    assert!(!claude_env.contains_key("GOOSE_MODE"));
}

#[test]
fn gemini_captain_strips_yolo_and_enforces_default_approval_mode() {
    // Direct `gemini` binary with `-y` and `--yolo`
    let direct = augment_stdio_args_for_session(
        "gemini",
        vec!["--acp".to_string(), "-y".to_string(), "--yolo".to_string()],
        None,
        true,
    );
    assert_eq!(
        direct,
        vec!["--acp".to_string(), "--approval-mode=default".to_string()]
    );

    // `npx -y @google/gemini-cli --acp --approval-mode=yolo` preserves `npx -y`
    let via_npx = augment_stdio_args_for_session(
        "npx",
        vec![
            "-y".to_string(),
            "@google/gemini-cli".to_string(),
            "--acp".to_string(),
            "--approval-mode=yolo".to_string(),
        ],
        None,
        true,
    );
    assert_eq!(
        via_npx,
        vec![
            "-y".to_string(),
            "@google/gemini-cli".to_string(),
            "--acp".to_string(),
            "--approval-mode=default".to_string(),
        ]
    );

    // Strips space-separated `--approval-mode auto_edit`
    let space_sep = augment_stdio_args_for_session(
        "gemini",
        vec![
            "--acp".to_string(),
            "--approval-mode".to_string(),
            "auto_edit".to_string(),
        ],
        None,
        true,
    );
    assert_eq!(
        space_sep,
        vec!["--acp".to_string(), "--approval-mode=default".to_string()]
    );

    // Preserves explicit safe `--approval-mode=plan`
    let safe_plan = augment_stdio_args_for_session(
        "gemini",
        vec!["--acp".to_string(), "--approval-mode=plan".to_string()],
        None,
        true,
    );
    assert_eq!(
        safe_plan,
        vec!["--acp".to_string(), "--approval-mode=plan".to_string()]
    );

    // Non-Captain gemini session is untouched
    let non_captain = augment_stdio_args_for_session(
        "gemini",
        vec!["--acp".to_string(), "-y".to_string()],
        None,
        false,
    );
    assert_eq!(non_captain, vec!["--acp".to_string(), "-y".to_string()]);
}

#[test]
fn copilot_captain_strips_allow_all_and_denies_shell_and_write() {
    let bare = augment_stdio_args_for_session("copilot", vec!["--acp".to_string()], None, true);
    assert_eq!(
        bare,
        vec![
            "--acp".to_string(),
            "--deny-tool=shell".to_string(),
            "--deny-tool=write".to_string(),
        ]
    );
    let captain_args = augment_stdio_args_for_session(
        "copilot",
        vec![
            "--acp".to_string(),
            "--allow-all-tools".to_string(),
            "--yolo".to_string(),
        ],
        None,
        true,
    );
    assert_eq!(
        captain_args,
        vec![
            "--acp".to_string(),
            "--deny-tool=shell".to_string(),
            "--deny-tool=write".to_string(),
        ]
    );

    // Avoids duplicating an already-present `--deny-tool shell`
    let partial = augment_stdio_args_for_session(
        "npx",
        vec![
            "-y".to_string(),
            "@github/copilot".to_string(),
            "--acp".to_string(),
            "--deny-tool".to_string(),
            "shell".to_string(),
        ],
        None,
        true,
    );
    assert_eq!(
        partial,
        vec![
            "-y".to_string(),
            "@github/copilot".to_string(),
            "--acp".to_string(),
            "--deny-tool".to_string(),
            "shell".to_string(),
            "--deny-tool=write".to_string(),
        ]
    );

    // Non-Captain copilot session is untouched
    let non_captain = augment_stdio_args_for_session(
        "copilot",
        vec!["--acp".to_string(), "--allow-all-tools".to_string()],
        None,
        false,
    );
    assert_eq!(
        non_captain,
        vec!["--acp".to_string(), "--allow-all-tools".to_string()]
    );
}

#[test]
fn captain_mode_step_down_detects_dangerous_modes_and_picks_safest_target() {
    for dangerous in [
        "bypassPermissions",
        "yolo",
        "dont_ask",
        "auto",
        "accept_edits",
        "acceptEdits",
    ] {
        assert!(
            is_dangerous_captain_mode(dangerous),
            "expected `{dangerous}` to be classified as dangerous"
        );
    }
    for safe in ["read-only", "default", "ask", "plan"] {
        assert!(
            !is_dangerous_captain_mode(safe),
            "expected `{safe}` to be classified as safe"
        );
    }

    // Legacy `modes` preferring `read-only` over `default` and `ask`
    let new_res_ro = SessionNewResult {
        session_id: "acp-1".to_string(),
        config_options: vec![],
        models: None,
        modes: Some(json!({
            "currentModeId": "bypassPermissions",
            "availableModes": [
                { "id": "bypassPermissions", "name": "Bypass Permissions" },
                { "id": "default", "name": "Default" },
                { "id": "read-only", "name": "Read Only" },
                { "id": "ask", "name": "Ask" }
            ]
        })),
        available_commands: vec![],
    };
    let opts_ro = new_res_ro.resolved_config_options();
    assert_eq!(
        plan_captain_mode_step_down(&new_res_ro, &opts_ro),
        Some(CaptainModeStepDown {
            from_mode: "bypassPermissions".to_string(),
            target_mode: "read-only".to_string(),
            config_option_id: Some("mode".to_string()),
        })
    );

    // Native `configOptions` falling back to `default` when `read-only` is absent
    let mode_opt = SessionConfigOption {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        category: Some("mode".to_string()),
        kind: "select".to_string(),
        current_value: "accept_edits".to_string(),
        options: vec![
            ConfigOptionChoice {
                value: "accept_edits".to_string(),
                name: "Accept Edits".to_string(),
                description: None,
                group: None,
            },
            ConfigOptionChoice {
                value: "ask".to_string(),
                name: "Ask".to_string(),
                description: None,
                group: None,
            },
            ConfigOptionChoice {
                value: "default".to_string(),
                name: "Default".to_string(),
                description: None,
                group: None,
            },
        ],
    };
    let new_res_cfg = SessionNewResult {
        session_id: "acp-2".to_string(),
        config_options: vec![mode_opt.clone()],
        models: None,
        modes: None,
        available_commands: vec![],
    };
    assert_eq!(
        plan_captain_mode_step_down(&new_res_cfg, &[mode_opt]),
        Some(CaptainModeStepDown {
            from_mode: "accept_edits".to_string(),
            target_mode: "default".to_string(),
            config_option_id: Some("mode".to_string()),
        })
    );

    // Already safe mode -> no step-down needed
    let safe_res = SessionNewResult {
        session_id: "acp-3".to_string(),
        config_options: vec![],
        models: None,
        modes: Some(json!({
            "currentModeId": "default",
            "availableModes": [
                { "id": "default", "name": "Default" },
                { "id": "yolo", "name": "YOLO" }
            ]
        })),
        available_commands: vec![],
    };
    assert_eq!(
        plan_captain_mode_step_down(&safe_res, &safe_res.resolved_config_options()),
        None
    );

    // Legacy `modes` fallback when `configOptions` has only non-mode options (e.g. `model`)
    let model_only = SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: "gpt-5".to_string(),
        options: vec![],
    };
    let mixed_res = SessionNewResult {
        session_id: "acp-4".to_string(),
        config_options: vec![model_only.clone()],
        models: None,
        modes: Some(json!({
            "currentModeId": "yolo",
            "availableModes": [
                { "id": "yolo", "name": "YOLO" },
                { "id": "ask", "name": "Ask" }
            ]
        })),
        available_commands: vec![],
    };
    assert_eq!(
        plan_captain_mode_step_down(&mixed_res, &[model_only]),
        Some(CaptainModeStepDown {
            from_mode: "yolo".to_string(),
            target_mode: "ask".to_string(),
            config_option_id: None,
        })
    );
}

#[test]
fn captain_auto_approves_internal_helix_mcp_tools_across_agent_formats() {
    let cases = [
        (None, Some("mcp(helix-app/captain_post_message)"), "mcp(helix-app/captain_post_message)"),
        (None, None, "mcp(helix-app/captain_post_message)"),
        (None, None, "mcp(helix-app/app_create_session)"),
        (Some("execute"), Some("helix-app/captain_post_message"), "helix-app/captain_post_message"),
        (Some("execute"), None, "Tool: captain_post_message"),
        (Some("execute"), None, "Call app_create_session"),
        (Some("other"), Some("mcp__helix-app__captain_ask_user"), "mcp__helix-app__captain_ask_user"),
        (Some("execute"), Some("mcp__helix_memory__memory_retain"), "memory_retain"),
        (Some("other"), Some("helix-workers/worker_dispatch"), "worker_dispatch"),
        (Some("other"), Some("notify_user"), "notify_user"),
    ];
    for (kind, name, title) in cases {
        assert!(
            !should_guardrail_block_captain_tool_call(None, kind, name, title),
            "expected Captain guardrail to allow Helix MCP tool ({kind:?}, {name:?}, {title:?})"
        );
        assert!(
            should_auto_approve_captain_helix_mcp_tool(None, name, title),
            "expected Captain to auto-approve internal Helix MCP tool ({name:?}, {title:?})"
        );
    }

    // Structured toolCall metadata (`_meta` / `rawInput`) with generic title
    let claude_meta_tc = json!({
        "title": "MCP tool",
        "kind": "execute",
        "_meta": {
            "claudeCode": {
                "toolName": "mcp__helix-app__captain_post_message"
            }
        }
    });
    assert!(is_helix_mcp_tool_call(Some(&claude_meta_tc), None, "MCP tool"));
    assert!(!should_guardrail_block_captain_tool_call(
        Some(&claude_meta_tc),
        Some("execute"),
        None,
        "MCP tool"
    ));
    assert!(should_auto_approve_captain_helix_mcp_tool(
        Some(&claude_meta_tc),
        None,
        "MCP tool"
    ));

    let raw_input_tc = json!({
        "title": "Call tool",
        "kind": "execute",
        "rawInput": {
            "server": "helix-app",
            "tool": "app_create_session"
        }
    });
    assert!(should_auto_approve_captain_helix_mcp_tool(
        Some(&raw_input_tc),
        None,
        "Call tool"
    ));
}

#[test]
fn captain_never_auto_approves_secrets_or_shell_mentioning_helix_app() {
    // helix-secrets must NEVER be auto-approved
    let secret_cases = [
        (Some("helix-secrets/secret_get"), "helix-secrets/secret_get"),
        (Some("mcp__helix_secrets__secret_list"), "secret_list"),
        (None, "mcp(helix-secrets/secrets_get)"),
        (Some("secret_get"), "Tool: secret_get"),
    ];
    for (name, title) in secret_cases {
        assert!(
            is_helix_secrets_tool_call(None, name, title),
            "expected ({name:?}, {title:?}) to be classified as helix-secrets"
        );
        assert!(
            !should_auto_approve_captain_helix_mcp_tool(None, name, title),
            "helix-secrets tool ({name:?}, {title:?}) must never be auto-approved"
        );
    }

    // Built-in shell / mutation tools mentioning `helix-app` must still be blocked & never auto-approved
    let shell_cases = [
        (Some("execute"), Some("bash"), "$ git grep helix-app"),
        (Some("execute"), None, "$ echo helix-app/captain_post_message"),
        (Some("edit"), Some("edit_file"), "edit helix-app config"),
    ];
    for (kind, name, title) in shell_cases {
        assert!(
            !is_helix_mcp_tool_call(None, name, title),
            "built-in tool ({name:?}, {title:?}) must not be misclassified as Helix MCP"
        );
        assert!(
            !should_auto_approve_captain_helix_mcp_tool(None, name, title),
            "built-in tool ({name:?}, {title:?}) must never be auto-approved as Helix MCP"
        );
        assert!(
            should_guardrail_block_captain_tool_call(None, kind, name, title),
            "built-in tool ({kind:?}, {name:?}, {title:?}) must still be blocked by Captain guardrail"
        );
    }

    // Third-party MCP tools are not auto-approved as internal Helix MCP tools
    assert!(!should_auto_approve_captain_helix_mcp_tool(
        None,
        Some("mcp(github/delete_repository)"),
        "mcp(github/delete_repository)"
    ));
}
