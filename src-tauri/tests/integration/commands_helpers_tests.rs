use chrono::Utc;
use helix_acp_harness_lib::acp::protocol::PermissionOption;
use helix_acp_harness_lib::commands::{
    build_context, extract_working_dir, parse_default_config_options, pick_allow_option_id,
    shorten_session_title,
};
use helix_acp_harness_lib::models::{Project, Skill};

fn sample_project(instructions: &str, working_dir: &str) -> Project {
    let now = Utc::now();
    Project {
        id: "p1".to_string(),
        name: "Test".to_string(),
        description: "".to_string(),
        instructions: instructions.to_string(),
        working_dir: working_dir.to_string(),
        default_agent_connection_id: None,
        default_config_options: "{}".to_string(),
        permission_policy: "ask".to_string(),
        memory_provider: None,
        memory_bank_id: None,
        enabled_mcp_server_ids: "[]".to_string(),
        secrets_access_mode: None,
        default_use_worktree: None,
        worktree_base_branch: None,
        lifecycle_status: "active".to_string(),
        pinned: false,
        group_name: None,
        sort_order: 0,
        accent_color: None,
        created_at: now,
        updated_at: now,
    }
}

fn sample_skill(name: &str, content: &str) -> Skill {
    Skill {
        id: "sk1".to_string(),
        project_id: "p1".to_string(),
        name: name.to_string(),
        content: content.to_string(),
        created_at: Utc::now(),
    }
}

#[test]
fn build_context_formats_instructions_and_skills() {
    let empty_proj = sample_project("", "");
    assert_eq!(build_context(&empty_proj, &[]), "");

    let inst_proj = sample_project("Always write tests.", "");
    assert_eq!(
        build_context(&inst_proj, &[]),
        "[Instructions]\nAlways write tests.\n\n"
    );

    let skills = vec![
        sample_skill("Rust", "Use cargo test"),
        sample_skill("TS", "Use vitest"),
    ];
    let both = build_context(&inst_proj, &skills);
    assert!(both.contains("[Instructions]\nAlways write tests."));
    assert!(both.contains("[Skills]\nRust: Use cargo test\n\nTS: Use vitest\n\n"));
}

#[test]
fn extract_working_dir_prefers_project_then_agent_config_then_current_dir() {
    let proj_with_dir = sample_project("", "  C:\\dev\\my-project  ");
    assert_eq!(
        extract_working_dir(&proj_with_dir, r#"{"working_dir":"C:\\other"}"#),
        "C:\\dev\\my-project"
    );

    let proj_without_dir = sample_project("", "   ");
    assert_eq!(
        extract_working_dir(&proj_without_dir, r#"{"working_dir":"C:\\agent-dir"}"#),
        "C:\\agent-dir"
    );
    assert_eq!(
        extract_working_dir(&proj_without_dir, r#"{"cwd":"C:\\agent-cwd"}"#),
        "C:\\agent-cwd"
    );

    let fallback = extract_working_dir(&proj_without_dir, r#"{"command":"agy"}"#);
    assert!(!fallback.is_empty());
}

#[test]
fn parse_default_config_options_orders_model_first_and_skips_empty() {
    let parsed = parse_default_config_options(
        r#"{"thought_level":"medium","model":"gemini-4-neon","mode":" "}"#,
    );
    assert_eq!(
        parsed,
        vec![
            ("model".to_string(), "gemini-4-neon".to_string()),
            ("thought_level".to_string(), "medium".to_string()),
        ]
    );
    assert!(parse_default_config_options("not-json").is_empty());
}

#[test]
fn pick_allow_option_id_prefers_allow_kind_then_name() {
    let opts = vec![
        PermissionOption {
            option_id: "deny".to_string(),
            name: "Deny".to_string(),
            kind: Some("reject_once".to_string()),
        },
        PermissionOption {
            option_id: "allow_once".to_string(),
            name: "Allow".to_string(),
            kind: Some("allow_once".to_string()),
        },
    ];
    assert_eq!(pick_allow_option_id(&opts).as_deref(), Some("allow_once"));
    assert_eq!(pick_allow_option_id(&[]), None);
}

#[test]
fn shorten_session_title_caps_words_and_length() {
    assert_eq!(
        shorten_session_title("  \"Contents of Temp Live-Kill Folder Extra\"  "),
        "Contents of Temp Live-Kill Folder"
    );
    let capped = shorten_session_title(
        "abcdefghijklmnopqrstuvwxyz 0123456789 abcdefghijklmnopqrstuvwxyz",
    );
    assert_eq!(capped, "abcdefghijklmnopqrstuvwxyz 0123456789 abcd");
    assert_eq!(capped.chars().count(), 42);
    assert_eq!(
        shorten_session_title("hello\nsecond line ignored"),
        "hello"
    );
    assert_eq!(shorten_session_title("   "), "");
}

#[test]
fn is_default_session_title_matches_new_and_quick_chat() {
    assert!(helix_core::service::is_default_session_title("New chat"));
    assert!(helix_core::service::is_default_session_title("Quick chat"));
    assert!(!helix_core::service::is_default_session_title("Debug auth"));
}

#[test]
fn detect_executable_from_candidates_finds_existing_file() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-detect-test-{}",
        std::process::id()
    ));
    let _ = std::fs::create_dir_all(&tmp_dir);
    let existing = tmp_dir.join("DeepSeek Harness.exe");
    std::fs::write(&existing, b"stub").unwrap();
    let missing = tmp_dir.join("missing.exe");

    let found = helix_core::service::detect_executable_from_candidates(&[
        missing,
        existing.clone(),
    ]);
    assert_eq!(found, Some(existing.to_string_lossy().to_string()));

    let none_found = helix_core::service::detect_executable_from_candidates(&[
        tmp_dir.join("other-missing.exe"),
    ]);
    assert_eq!(none_found, None);

    // Ensure preset detection for "hermes" runs cleanly without panicking
    let _ = helix_core::service::detect_agent_executable("hermes");

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn list_workspace_files_includes_hidden_and_deep_but_excludes_ignored_dirs() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-workspace-files-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(tmp_dir.join("src")).unwrap();
    std::fs::create_dir_all(tmp_dir.join("node_modules").join("pkg")).unwrap();
    std::fs::create_dir_all(tmp_dir.join(".git")).unwrap();
    std::fs::create_dir_all(tmp_dir.join(".github").join("workflows")).unwrap();
    std::fs::create_dir_all(
        tmp_dir.join("deep").join("a").join("b").join("c").join("d").join("e").join("f"),
    )
    .unwrap();
    std::fs::create_dir_all(tmp_dir.join("many")).unwrap();

    std::fs::write(tmp_dir.join("src").join("App.tsx"), b"").unwrap();
    std::fs::write(tmp_dir.join("README.md"), b"").unwrap();
    std::fs::write(tmp_dir.join(".env"), b"").unwrap();
    std::fs::write(tmp_dir.join(".github").join("workflows").join("ci.yml"), b"").unwrap();
    std::fs::write(tmp_dir.join("node_modules").join("pkg").join("index.js"), b"").unwrap();
    std::fs::write(tmp_dir.join(".git").join("config"), b"").unwrap();
    std::fs::write(
        tmp_dir.join("deep").join("a").join("b").join("c").join("d").join("e").join("f").join("leaf.txt"),
        b"",
    )
    .unwrap();
    for i in 0..45 {
        std::fs::write(tmp_dir.join("many").join(format!("file-{i:02}.txt")), b"").unwrap();
    }

    // Hidden/config files and deep paths are listed, but heavy VCS/build/dep
    // directories (.git, node_modules) are ignored.
    let all = helix_core::service::list_workspace_files(&tmp_dir.to_string_lossy(), None, 500);
    assert_eq!(all.len(), 50);
    assert!(all.contains(&"README.md".to_string()));
    assert!(all.contains(&"src/App.tsx".to_string()));
    assert!(all.contains(&".env".to_string()));
    assert!(all.contains(&".github/workflows/ci.yml".to_string()));
    assert!(!all.contains(&"node_modules/pkg/index.js".to_string()));
    assert!(!all.contains(&".git/config".to_string()));
    assert!(all.contains(&"deep/a/b/c/d/e/f/leaf.txt".to_string()));
    assert!(all.contains(&"many/file-00.txt".to_string()));
    assert!(all.contains(&"many/file-44.txt".to_string()));

    let filtered = helix_core::service::list_workspace_files(&tmp_dir.to_string_lossy(), Some("app"), 50);
    assert_eq!(filtered, vec!["src/App.tsx"]);

    let ignored_filtered =
        helix_core::service::list_workspace_files(&tmp_dir.to_string_lossy(), Some("node_modules"), 50);
    assert_eq!(ignored_filtered, Vec::<String>::new());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn merge_default_config_options_lets_project_override_agent() {
    let agent_defaults = r#"{"model":"opus","reasoning_effort":"high"}"#;
    let project_defaults = r#"{"model":"sonnet","mode":"plan"}"#;

    let merged = helix_core::service::merge_default_config_options(
        agent_defaults,
        Some(project_defaults),
    );
    assert_eq!(
        merged,
        vec![
            ("model".to_string(), "sonnet".to_string()),
            ("mode".to_string(), "plan".to_string()),
            ("reasoning_effort".to_string(), "high".to_string()),
        ]
    );

    let agent_only = helix_core::service::merge_default_config_options(agent_defaults, None);
    assert_eq!(
        agent_only,
        vec![
            ("model".to_string(), "opus".to_string()),
            ("reasoning_effort".to_string(), "high".to_string()),
        ]
    );
}

#[test]
fn build_history_context_includes_prior_turns_and_skips_current_and_non_chat_roles() {
    let now = chrono::Utc::now();
    let mk = |role: &str, content: &str| helix_core::models::Message {
        id: "m".to_string(),
        session_id: "s1".to_string(),
        role: role.to_string(),
        content: content.to_string(),
        attachments: "[]".to_string(),
        visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.to_string(),
        metadata_json: None,
        created_at: now,
    };
    let msgs = vec![
        mk("user", "Hello"),
        mk("tool", r#"{"toolCallId":"1"}"#),
        mk("error", "old err"),
        mk("assistant", "Hi there"),
        mk("user", "Current question"),
    ];

    let ctx = helix_core::service::build_history_context(&msgs, "Current question");
    assert!(ctx.contains("User: Hello"));
    assert!(ctx.contains("Assistant: Hi there"));
    assert!(!ctx.contains("Current question"));
    assert!(!ctx.contains("toolCallId"));
    assert!(!ctx.contains("old err"));
    assert!(ctx.ends_with("[Current Message]\n"));
}

#[test]
fn augment_stdio_args_appends_dsh_desktop_patch_when_present() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-dsh-patch-test-{}",
        std::process::id()
    ));
    let _ = std::fs::create_dir_all(&tmp_dir);
    let patch_file = tmp_dir.join("cordis.patch.yml");
    std::fs::write(&patch_file, b"[]").unwrap();

    let base_args = vec!["--profile".to_string(), "acp".to_string()];

    // Appends --patch when command is a Windows or POSIX path to dsh and --patch is not present
    let augmented = helix_core::service::augment_stdio_args(
        "C:\\Tools\\dsh.cmd",
        base_args.clone(),
        Some(patch_file.clone()),
    );
    assert_eq!(
        augmented,
        vec![
            "--profile",
            "acp",
            "--patch",
            &patch_file.to_string_lossy().to_string(),
        ]
    );
    let augmented_posix = helix_core::service::augment_stdio_args(
        "/usr/local/bin/dsh",
        base_args.clone(),
        Some(patch_file.clone()),
    );
    assert_eq!(
        augmented_posix,
        vec![
            "--profile",
            "acp",
            "--patch",
            &patch_file.to_string_lossy().to_string(),
        ]
    );

    // Does not append when --patch is already specified
    let with_patch = vec![
        "--profile".to_string(),
        "acp".to_string(),
        "--patch".to_string(),
        "custom.yml".to_string(),
    ];
    let unchanged = helix_core::service::augment_stdio_args(
        "dsh.cmd",
        with_patch.clone(),
        Some(patch_file.clone()),
    );
    assert_eq!(unchanged, with_patch);

    // Does not append for non-dsh commands
    let other = helix_core::service::augment_stdio_args(
        "agy",
        vec!["acp".to_string()],
        Some(patch_file),
    );
    assert_eq!(other, vec!["acp"]);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn snapshot_and_compute_turn_file_changes_detects_added_and_modified_files() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-diff-snapshot-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let run_git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&tmp_dir)
            .args(args)
            .output()
            .expect("git command should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test User"]);

    std::fs::write(tmp_dir.join("tracked.txt"), "line1\nline2\nline3\n").unwrap();
    run_git(&["add", "tracked.txt"]);
    run_git(&["commit", "-m", "initial"]);

    let snap = helix_core::service::snapshot_workspace(tmp_dir.to_str().unwrap())
        .expect("should snapshot git workspace");

    // Modify tracked file and create a new untracked file
    std::fs::write(tmp_dir.join("tracked.txt"), "line1\nline2-edited\nline3\n").unwrap();
    std::fs::write(tmp_dir.join("new_file.txt"), "hello\nworld\n").unwrap();

    let changes = helix_core::service::compute_turn_file_changes(&snap);
    assert_eq!(changes.len(), 2);

    let tracked = changes.iter().find(|c| c.path == "tracked.txt").unwrap();
    assert_eq!(tracked.status, "modified");
    assert_eq!(tracked.added, 1);
    assert_eq!(tracked.removed, 1);
    assert!(tracked.diff.contains("-line2"));
    assert!(tracked.diff.contains("+line2-edited"));

    let added = changes.iter().find(|c| c.path == "new_file.txt").unwrap();
    assert_eq!(added.status, "added");
    assert_eq!(added.added, 2);
    assert_eq!(added.removed, 0);
    assert!(added.diff.contains("+hello"));
    assert!(added.diff.contains("+world"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn compute_turn_file_changes_captures_changes_committed_during_turn() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-diff-committed-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let run_git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&tmp_dir)
            .args(args)
            .output()
            .expect("git command should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test User"]);

    std::fs::write(tmp_dir.join("game.js"), "const speed = 1;\n").unwrap();
    run_git(&["add", "game.js"]);
    run_git(&["commit", "-m", "initial"]);

    let snap = helix_core::service::snapshot_workspace(tmp_dir.to_str().unwrap())
        .expect("should snapshot git workspace");

    // Agent modifies game.js, adds style.css, and commits during the turn
    std::fs::write(tmp_dir.join("game.js"), "const speed = 2;\nconst flash = true;\n").unwrap();
    std::fs::write(tmp_dir.join("style.css"), ".flash { border: 2px solid red; }\n").unwrap();
    run_git(&["add", "game.js", "style.css"]);
    run_git(&["commit", "-m", "Flash border"]);

    let changes = helix_core::service::compute_turn_file_changes(&snap);
    assert_eq!(changes.len(), 2);

    let game = changes.iter().find(|c| c.path == "game.js").unwrap();
    assert_eq!(game.status, "modified");
    assert_eq!(game.added, 2);
    assert_eq!(game.removed, 1);

    let style = changes.iter().find(|c| c.path == "style.css").unwrap();
    assert_eq!(style.status, "added");
    assert_eq!(style.added, 1);
    assert_eq!(style.removed, 0);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn compute_turn_file_changes_works_in_non_git_directory() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-diff-nongit-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    std::fs::write(tmp_dir.join("index.html"), "<h1>Pong</h1>\n").unwrap();

    let snap = helix_core::service::snapshot_workspace(tmp_dir.to_str().unwrap())
        .expect("should snapshot non-git workspace");
    assert!(!snap.is_git);

    std::fs::write(tmp_dir.join("index.html"), "<h1>PinPong</h1>\n<canvas></canvas>\n").unwrap();
    std::fs::write(tmp_dir.join("app.js"), "console.log('hi');\n").unwrap();

    let changes = helix_core::service::compute_turn_file_changes(&snap);
    assert_eq!(changes.len(), 2);

    let html = changes.iter().find(|c| c.path == "index.html").unwrap();
    assert_eq!(html.status, "modified");
    assert_eq!(html.added, 2);
    assert_eq!(html.removed, 1);

    let js = changes.iter().find(|c| c.path == "app.js").unwrap();
    assert_eq!(js.status, "added");
    assert_eq!(js.added, 1);
    assert_eq!(js.removed, 0);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn parse_subagent_transcript_jsonl_extracts_steps_and_status() {
    let running_jsonl = r#"
{"step_index":0,"type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-13T03:00:00Z","content":"<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>"}
{"step_index":1,"type":"USER_INPUT","status":"DONE","created_at":"2026-12-13T03:00:00Z","content":"Do work"}
{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-13T03:00:01Z","thinking":"Checking files","tool_calls":[{"name":"run_command","args":{"CommandLine":"echo hi"}}]}
{"step_index":3,"type":"GENERIC","status":"RUNNING","created_at":"2026-12-13T03:00:02Z","content":"Worker step 1"}
"#;
    let snap = helix_core::service::parse_subagent_transcript_jsonl("conv-1", running_jsonl);
    assert_eq!(snap.conversation_id, "conv-1");
    assert_eq!(snap.status, "running");
    assert_eq!(snap.entries.len(), 3);
    assert_eq!(snap.entries[0].kind, "thought");
    assert_eq!(snap.entries[1].kind, "tool");
    assert_eq!(snap.entries[1].title, "run_command");
    assert_eq!(snap.entries[2].kind, "output");
    assert_eq!(snap.entries[2].text, "Worker step 1");

    let done_jsonl = r#"
{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"2026-12-13T03:00:00Z","content":"Do work"}
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-13T03:00:05Z","content":"All finished"}
"#;
    let done_snap = helix_core::service::parse_subagent_transcript_jsonl("conv-1", done_jsonl);
    assert_eq!(done_snap.status, "done");
    assert_eq!(done_snap.entries.len(), 1);
    assert_eq!(done_snap.entries[0].kind, "response");
    assert_eq!(done_snap.entries[0].text, "All finished");
}

#[test]
fn create_git_worktree_and_commit_changes_work_end_to_end() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-worktree-commit-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let run_git = |dir: &std::path::Path, args: &[&str]| -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git command should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    run_git(&tmp_dir, &["init"]);
    run_git(&tmp_dir, &["config", "user.email", "test@example.com"]);
    run_git(&tmp_dir, &["config", "user.name", "Test User"]);
    std::fs::write(tmp_dir.join("README.md"), "# Helix\n").unwrap();
    run_git(&tmp_dir, &["add", "README.md"]);
    run_git(&tmp_dir, &["commit", "-m", "initial"]);

    let (wt_path, wt_branch) =
        helix_core::service::create_git_worktree(tmp_dir.to_str().unwrap(), "helix/worker-1")
            .expect("create_git_worktree should succeed");
    assert_eq!(wt_branch, "helix/worker-1");
    let wt = std::path::PathBuf::from(&wt_path);
    assert!(wt.is_dir());

    std::fs::write(wt.join("feature.txt"), "isolated work\n").unwrap();
    let sha = helix_core::service::git_commit_all(&wt_path, "Add feature in worktree")
        .expect("git_commit_all should succeed");
    assert!(!sha.is_empty());

    let wt_status = run_git(&wt, &["status", "--porcelain"]);
    assert!(wt_status.is_empty());
    assert!(!tmp_dir.join("feature.txt").exists());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn resolve_effective_mcp_server_ids_respects_session_project_and_default_precedence() {
    let now = Utc::now();
    let servers = vec![
        helix_core::models::McpServer {
            id: "m1".to_string(),
            name: "filesystem".to_string(),
            transport: "stdio".to_string(),
            config: r#"{"command":"npx","args":["-y","@mcp/fs"]}"#.to_string(),
            enabled_by_default: true,
            created_at: now,
            updated_at: now,
        },
        helix_core::models::McpServer {
            id: "m2".to_string(),
            name: "github".to_string(),
            transport: "stdio".to_string(),
            config: r#"{"command":"npx","args":["-y","@mcp/gh"]}"#.to_string(),
            enabled_by_default: false,
            created_at: now,
            updated_at: now,
        },
    ];

    // Quick chat (no project, no session override) uses enabled_by_default
    assert_eq!(
        helix_core::service::resolve_effective_mcp_server_ids(None, None, &servers),
        vec!["m1".to_string()]
    );

    // Project overrides defaults
    assert_eq!(
        helix_core::service::resolve_effective_mcp_server_ids(None, Some(r#"["m2"]"#), &servers),
        vec!["m2".to_string()]
    );

    // Session overrides project and filters out deleted server IDs
    assert_eq!(
        helix_core::service::resolve_effective_mcp_server_ids(
            Some(r#"["m1","deleted"]"#),
            Some(r#"["m2"]"#),
            &servers
        ),
        vec!["m1".to_string()]
    );
}

#[test]
fn build_acp_mcp_server_descriptor_formats_stdio_and_http() {
    let now = Utc::now();
    let stdio_srv = helix_core::models::McpServer {
        id: "m1".to_string(),
        name: "fs".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"npx","args":["-y","fs-mcp"],"env":{"TOKEN":"abc"}}"#.to_string(),
        enabled_by_default: false,
        created_at: now,
        updated_at: now,
    };
    let stdio_desc = helix_core::service::build_acp_mcp_server_descriptor(&stdio_srv)
        .expect("stdio descriptor should build");
    assert_eq!(stdio_desc["type"], "stdio");
    assert_eq!(stdio_desc["name"], "fs");
    assert_eq!(stdio_desc["command"], "npx");
    assert_eq!(stdio_desc["args"][1], "fs-mcp");
    assert_eq!(stdio_desc["env"][0]["name"], "TOKEN");
    assert_eq!(stdio_desc["env"][0]["value"], "abc");

    let http_srv = helix_core::models::McpServer {
        id: "m2".to_string(),
        name: "remote".to_string(),
        transport: "http".to_string(),
        config: r#"{"url":"http://127.0.0.1:3000/mcp","headers":{"Authorization":"Bearer x"}}"#
            .to_string(),
        enabled_by_default: true,
        created_at: now,
        updated_at: now,
    };
    let http_desc = helix_core::service::build_acp_mcp_server_descriptor(&http_srv)
        .expect("http descriptor should build");
    assert_eq!(http_desc["type"], "http");
    assert_eq!(http_desc["name"], "remote");
    assert_eq!(http_desc["url"], "http://127.0.0.1:3000/mcp");
    assert_eq!(http_desc["headers"][0]["name"], "Authorization");
    assert_eq!(http_desc["headers"][0]["value"], "Bearer x");
}

#[test]
fn read_workspace_file_at_reads_normalizes_detects_binary_and_blocks_traversal() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-read-ws-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(tmp_dir.join("src")).unwrap();

    std::fs::write(tmp_dir.join("src/app.ts"), "export const x = 42;\n").unwrap();
    std::fs::write(tmp_dir.join("README.md"), "# Hello\n").unwrap();
    std::fs::write(tmp_dir.join("bin.dat"), &[0u8, 1, 2, 3]).unwrap();

    let ts = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        "src/app.ts",
    )
    .expect("should read relative ts file");
    assert_eq!(ts.relative_path, "src/app.ts");
    assert_eq!(ts.language, "typescript");
    assert_eq!(ts.content, "export const x = 42;\n");
    assert!(!ts.is_binary);
    assert!(!ts.truncated);

    // Leading slash before drive letter on Windows (e.g. /C:/...)
    let abs_with_leading_slash = format!(
        "/{}",
        tmp_dir
            .join("README.md")
            .to_string_lossy()
            .replace('\\', "/")
    );
    let md = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        &abs_with_leading_slash,
    )
    .expect("should normalize leading slash on Windows absolute path");
    assert_eq!(md.relative_path, "README.md");
    assert_eq!(md.language, "markdown");

    let bin = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        "bin.dat",
    )
    .expect("should detect binary file");
    assert!(bin.is_binary);
    assert!(bin.content.is_empty());

    let outside = std::env::temp_dir().join("helix-outside-secret.txt");
    std::fs::write(&outside, "secret").unwrap();
    let err = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        outside.to_str().unwrap(),
    )
    .unwrap_err();
    assert!(err.contains("outside the workspace"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
    let _ = std::fs::remove_file(&outside);
}

#[test]
fn read_workspace_file_at_allows_agent_artifact_markdown_files() {
    let tmp_ws = std::env::temp_dir().join(format!("helix-ws-art-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_ws).unwrap();

    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .expect("home dir should exist");
    let artifact_dir = home
        .join(".gemini")
        .join(format!("helix-test-artifact-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&artifact_dir).unwrap();
    let plan_file = artifact_dir.join("implementation_plan.md");
    std::fs::write(&plan_file, "# Plan\nAll good.\n").unwrap();

    let res = helix_core::service::read_workspace_file_at(
        tmp_ws.to_str().unwrap(),
        plan_file.to_str().unwrap(),
    )
    .expect("should allow reading markdown artifact under ~/.gemini");
    assert_eq!(res.language, "markdown");
    assert_eq!(res.content, "# Plan\nAll good.\n");
    assert!(!res.is_binary);

    let resolved = helix_core::service::resolve_workspace_path_at(
        tmp_ws.to_str().unwrap(),
        plan_file.to_str().unwrap(),
        false,
    )
    .expect("should resolve markdown artifact under ~/.gemini");
    assert!(resolved.ends_with("implementation_plan.md"));

    let _ = std::fs::remove_dir_all(&tmp_ws);
    let _ = std::fs::remove_dir_all(&artifact_dir);
}

#[test]
fn read_workspace_file_at_supports_workspace_and_temp_images() {
    let tmp_dir = std::env::temp_dir().join(format!("helix-img-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let inside_png = tmp_dir.join("shot.png");
    std::fs::write(&inside_png, &png_bytes).unwrap();

    let inside_res = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        "shot.png",
    )
    .expect("should read workspace png");
    assert!(inside_res.is_binary);
    assert!(
        inside_res
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,")
    );

    let temp_png = std::env::temp_dir().join(format!("helix-ext-{}.png", uuid::Uuid::new_v4()));
    std::fs::write(&temp_png, &png_bytes).unwrap();
    let temp_res = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        temp_png.to_str().unwrap(),
    )
    .expect("should allow external png in temp dir");
    assert!(
        temp_res
            .image_data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,")
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
    let _ = std::fs::remove_file(&temp_png);
}

#[test]
fn read_workspace_file_at_resolves_bare_basename() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-basename-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let nested = tmp_dir.join("src").join("components");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(
        nested.join("SubagentPanel.tsx"),
        "export function SubagentPanel() {}\n",
    )
    .unwrap();

    let res = helix_core::service::read_workspace_file_at(
        tmp_dir.to_str().unwrap(),
        "SubagentPanel.tsx",
    )
    .expect("should resolve bare basename inside workspace");
    assert_eq!(res.relative_path, "src/components/SubagentPanel.tsx");
    assert!(res.content.contains("SubagentPanel"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn read_workspace_file_with_fallback_remaps_parent_repo_paths_into_worktree() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-worktree-fallback-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let parent_src = tmp_dir.join("src");
    let wt_dir = tmp_dir.join(".helix-worktrees").join("wt1");
    let wt_src = wt_dir.join("src");
    std::fs::create_dir_all(&parent_src).unwrap();
    std::fs::create_dir_all(&wt_src).unwrap();

    let parent_app = parent_src.join("App.tsx");
    let wt_app = wt_src.join("App.tsx");
    let parent_only = tmp_dir.join("local-only.md");
    std::fs::write(&parent_app, "parent\n").unwrap();
    std::fs::write(&wt_app, "worktree\n").unwrap();
    std::fs::write(&parent_only, "parent-only\n").unwrap();

    let remapped = helix_core::service::read_workspace_file_with_fallback(
        wt_dir.to_str().unwrap(),
        Some(tmp_dir.to_str().unwrap()),
        parent_app.to_str().unwrap(),
    )
    .expect("should remap parent repo path into active worktree");
    assert_eq!(remapped.content, "worktree\n");
    assert_eq!(remapped.relative_path, "src/App.tsx");

    let fallback = helix_core::service::read_workspace_file_with_fallback(
        wt_dir.to_str().unwrap(),
        Some(tmp_dir.to_str().unwrap()),
        parent_only.to_str().unwrap(),
    )
    .expect("should fall back to parent repo when file is absent in worktree");
    assert_eq!(fallback.content, "parent-only\n");

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn resolve_workspace_path_and_download_handle_files_dirs_binary_and_traversal() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-resolve-dl-test-{}",
        uuid::Uuid::new_v4()
    ));
    let sub_dir = tmp_dir.join("src");
    std::fs::create_dir_all(&sub_dir).unwrap();
    let ts_file = sub_dir.join("main.ts");
    std::fs::write(&ts_file, "export const x = 42;\n").unwrap();
    let bin_file = tmp_dir.join("icon.png");
    std::fs::write(&bin_file, &[0x89u8, 0x50, 0x4E, 0x47, 0x00, 0x01]).unwrap();

    // Resolves file and directory when allow_dir=true, rejects dir when allow_dir=false
    let resolved_file = helix_core::service::resolve_workspace_path_at(
        tmp_dir.to_str().unwrap(),
        "src/main.ts",
        false,
    )
    .expect("should resolve file");
    assert!(resolved_file.ends_with("main.ts"));

    let resolved_dir = helix_core::service::resolve_workspace_path_at(
        tmp_dir.to_str().unwrap(),
        "src",
        true,
    )
    .expect("should resolve directory when allow_dir=true");
    assert!(resolved_dir.ends_with("src"));

    assert!(helix_core::service::resolve_workspace_path_at(
        tmp_dir.to_str().unwrap(),
        "src",
        false,
    )
    .is_err());

    // Blocks traversal outside workspace
    assert!(helix_core::service::resolve_workspace_path_at(
        tmp_dir.to_str().unwrap(),
        "../outside.txt",
        true,
    )
    .is_err());

    // Download returns base64, name, mimeType, and sizeBytes for text & binary files
    let text_dl = helix_core::service::read_workspace_file_for_download_at(
        tmp_dir.to_str().unwrap(),
        "src/main.ts",
    )
    .expect("text download should succeed");
    assert_eq!(text_dl.name, "main.ts");
    assert_eq!(text_dl.mime_type, "text/plain;charset=utf-8");
    assert_eq!(text_dl.size_bytes, "export const x = 42;\n".len() as u64);
    assert!(!text_dl.base64_data.is_empty());

    let png_dl = helix_core::service::read_workspace_file_for_download_at(
        tmp_dir.to_str().unwrap(),
        "icon.png",
    )
    .expect("binary download should succeed");
    assert_eq!(png_dl.name, "icon.png");
    assert_eq!(png_dl.mime_type, "image/png");
    assert_eq!(png_dl.size_bytes, 6);
    assert!(!png_dl.base64_data.is_empty());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn copy_file_to_dir_unique_deduplicates_filenames_and_preserves_extensions() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-copy-unique-test-{}",
        uuid::Uuid::new_v4()
    ));
    let src_dir = tmp_dir.join("src");
    let dl_dir = tmp_dir.join("downloads");
    std::fs::create_dir_all(&src_dir).unwrap();

    let report = src_dir.join("report.pdf");
    std::fs::write(&report, b"pdf-1").unwrap();
    let makefile = src_dir.join("Makefile");
    std::fs::write(&makefile, b"all:\n\techo ok\n").unwrap();

    let first = helix_core::service::copy_file_to_dir_unique(&report, &dl_dir).unwrap();
    assert_eq!(first.file_name, "report.pdf");
    assert_eq!(first.size_bytes, 5);
    assert!(std::path::Path::new(&first.saved_path).exists());

    let second = helix_core::service::copy_file_to_dir_unique(&report, &dl_dir).unwrap();
    assert_eq!(second.file_name, "report (1).pdf");
    assert!(std::path::Path::new(&second.saved_path).exists());

    let mk1 = helix_core::service::copy_file_to_dir_unique(&makefile, &dl_dir).unwrap();
    assert_eq!(mk1.file_name, "Makefile");
    let mk2 = helix_core::service::copy_file_to_dir_unique(&makefile, &dl_dir).unwrap();
    assert_eq!(mk2.file_name, "Makefile (1)");

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn tauri_commands_use_arc_managed_acp_session_manager_state() {
    fn assert_command_signature<'a, F, Fut>(_f: F)
    where
        F: Fn(
            tauri::State<'a, helix_core::db::Db>,
            tauri::State<'a, std::sync::Arc<helix_core::service::AcpSessionManager>>,
            String,
        ) -> Fut,
        Fut: std::future::Future<Output = Result<(), String>> + 'a,
    {
    }

    fn assert_command_signature_with_app<'a, F, Fut>(_f: F)
    where
        F: Fn(
            tauri::AppHandle,
            tauri::State<'a, helix_core::db::Db>,
            tauri::State<'a, std::sync::Arc<helix_core::service::AcpSessionManager>>,
            String,
        ) -> Fut,
        Fut: std::future::Future<Output = Result<(), String>> + 'a,
    {
    }

    assert_command_signature_with_app(helix_acp_harness_lib::commands::delete_project);
    assert_command_signature_with_app(helix_acp_harness_lib::commands::delete_session);
    assert_command_signature(helix_acp_harness_lib::commands::delete_message);

    let commands_src = include_str!("../../src/commands.rs");
    assert!(
        !commands_src.contains("State<'_, AcpSessionManager>"),
        "All Tauri commands must extract State<'_, Arc<AcpSessionManager>> to match lib.rs managed state"
    );
}
