use std::collections::HashMap;
use std::process::Command;

use helix_core::acp::protocol::{
    extract_tool_locations, parse_session_update_notification, SessionUpdate,
};
use helix_core::service::{
    classify_tool_call_mutation, compute_turn_file_changes_scoped,
    normalize_touched_paths_for_snapshot, snapshot_workspace, ToolMutationClass,
    TurnFileChangeScope, TurnMutationTracker, WorkspaceSnapshot,
};
use serde_json::json;

fn temp_dir(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-turn-scope-{}-{}",
        prefix,
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn run_git(dir: &std::path::Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn classifies_read_only_file_mutating_and_broadly_mutating_tools() {
    // Explicit ACP tool kinds
    assert_eq!(
        classify_tool_call_mutation(Some("read"), Some("anything"), "Read"),
        ToolMutationClass::ReadOnly
    );
    assert_eq!(
        classify_tool_call_mutation(Some("search"), None, "Search"),
        ToolMutationClass::ReadOnly
    );
    assert_eq!(
        classify_tool_call_mutation(Some("fetch"), None, "Fetch URL"),
        ToolMutationClass::ReadOnly
    );
    assert_eq!(
        classify_tool_call_mutation(Some("think"), None, "Thinking"),
        ToolMutationClass::ReadOnly
    );
    assert_eq!(
        classify_tool_call_mutation(Some("edit"), Some("custom"), "Edit"),
        ToolMutationClass::FileMutating
    );
    assert_eq!(
        classify_tool_call_mutation(Some("write"), None, "Write"),
        ToolMutationClass::FileMutating
    );
    assert_eq!(
        classify_tool_call_mutation(Some("delete"), None, "Delete"),
        ToolMutationClass::FileMutating
    );
    assert_eq!(
        classify_tool_call_mutation(Some("move"), None, "Move"),
        ToolMutationClass::FileMutating
    );
    assert_eq!(
        classify_tool_call_mutation(Some("execute"), Some("bash"), "Run bash"),
        ToolMutationClass::BroadlyMutating
    );

    // Name-based classification when kind is None or "other"
    for ro in [
        "read_file",
        "fs/read_text_file",
        "grep",
        "glob",
        "list_dir",
        "find_by_name",
        "search_web",
        "ask_question",
        "get_session",
        "view_file",
    ] {
        assert_eq!(
            classify_tool_call_mutation(None, Some(ro), "Read edit_helper.rs"),
            ToolMutationClass::ReadOnly,
            "expected {ro} to be ReadOnly"
        );
    }

    for fm in [
        "edit_file",
        "write_file",
        "write_to_file",
        "fs/write_text_file",
        "delete_file",
        "move_file",
        "apply_patch",
        "replace_file_content",
        "str_replace_editor",
        "create_file",
    ] {
        assert_eq!(
            classify_tool_call_mutation(Some("other"), Some(fm), "Tool call"),
            ToolMutationClass::FileMutating,
            "expected {fm} to be FileMutating"
        );
    }

    for bm in [
        "bash",
        "powershell",
        "run_command",
        "run_shell_command",
        "terminal",
        "invoke_subagent",
        "unknown_opaque_tool",
    ] {
        assert_eq!(
            classify_tool_call_mutation(None, Some(bm), "Tool call"),
            ToolMutationClass::BroadlyMutating,
            "expected {bm} to be BroadlyMutating"
        );
    }

    // Title fallback when name is absent
    assert_eq!(
        classify_tool_call_mutation(None, None, "Edit src/main.rs"),
        ToolMutationClass::FileMutating
    );
    assert_eq!(
        classify_tool_call_mutation(None, None, "Read src/main.rs"),
        ToolMutationClass::ReadOnly
    );
    assert_eq!(
        classify_tool_call_mutation(None, None, "Run cargo test"),
        ToolMutationClass::BroadlyMutating
    );
}

#[test]
fn extracts_locations_from_acp_tool_call_payloads() {
    let notif = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-1",
                "kind": "edit",
                "name": "edit_file",
                "title": "Edit files",
                "locations": [
                    { "path": "/repo/src/from_loc.rs", "line": 12 },
                    { "uri": "file:///C:/dev/repo/src/from_uri.rs" }
                ],
                "content": [
                    { "type": "diff", "path": "src/from_diff.rs", "oldText": "a", "newText": "b" }
                ],
                "rawInput": {
                    "target_file": "src/from_raw_input.rs",
                    "paths": ["src/from_array.rs"],
                    "edits": [
                        { "filePath": "src/from_nested_edit.rs" }
                    ]
                }
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&notif) {
        Some(SessionUpdate::ToolCall {
            tool_call_id,
            locations,
            ..
        }) => {
            assert_eq!(tool_call_id, "tc-1");
            assert_eq!(
                locations,
                vec![
                    "/repo/src/from_loc.rs",
                    "C:/dev/repo/src/from_uri.rs",
                    "src/from_diff.rs",
                    "src/from_nested_edit.rs",
                    "src/from_array.rs",
                    "src/from_raw_input.rs",
                ]
            );
        }
        other => panic!("expected ToolCall, got {:?}", other),
    }

    // Also test apply_patch style rawInput text
    let patch_update = json!({
        "rawInput": {
            "input": "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-old\n+new\n*** Add File: src/b.rs\n+hello\n*** Delete File: src/c.rs\n*** End Patch"
        }
    });
    assert_eq!(
        extract_tool_locations(&patch_update),
        vec!["src/a.rs", "src/b.rs", "src/c.rs"]
    );
}

#[test]
fn tracker_merges_partial_tool_call_updates_and_scopes_properly() {
    // 1. Pure chat -> None
    let empty = TurnMutationTracker::default();
    assert_eq!(empty.file_change_scope(), TurnFileChangeScope::None);

    // 2. Read-only tools only -> None
    let mut ro = TurnMutationTracker::default();
    ro.record_tool_call(
        "tc-r1",
        Some("read"),
        Some("read_file"),
        "Read foo.rs",
        &["src/foo.rs".to_string()],
    );
    ro.record_tool_call("tc-r2", None, Some("ask_question"), "Ask user", &[]);
    assert_eq!(ro.file_change_scope(), TurnFileChangeScope::None);

    // 3. File-mutating tool + partial tool_call_update without kind/name/locations stays ScopedPaths
    let mut scoped = TurnMutationTracker::default();
    scoped.record_tool_call(
        "tc-read",
        Some("read"),
        Some("read_file"),
        "Read other.rs",
        &["src/other.rs".to_string()],
    );
    scoped.record_tool_call(
        "tc-edit",
        Some("edit"),
        Some("edit_file"),
        "Edit target.rs",
        &["src/target.rs".to_string()],
    );
    // Partial completion update omits kind, name, title, locations
    scoped.record_tool_call("tc-edit", None, None, "Tool call", &[]);
    // Client-side fs/write_text_file also scoped
    scoped.record_fs_write(Some("src/written.rs"));

    assert_eq!(
        scoped.file_change_scope(),
        TurnFileChangeScope::ScopedPaths(vec![
            "src/written.rs".to_string(),
            "src/target.rs".to_string(),
        ])
    );

    // 4. File-mutating tool with NO extractable paths falls back to FullWorkspace
    let mut no_path = TurnMutationTracker::default();
    no_path.record_tool_call("tc-patch", Some("edit"), Some("apply_patch"), "Apply patch", &[]);
    assert_eq!(
        no_path.file_change_scope(),
        TurnFileChangeScope::FullWorkspace
    );

    // 5. Shell / execute tool falls back to FullWorkspace
    let mut shell = TurnMutationTracker::default();
    shell.record_tool_call(
        "tc-edit",
        Some("edit"),
        Some("edit_file"),
        "Edit a.rs",
        &["src/a.rs".to_string()],
    );
    shell.record_tool_call("tc-sh", Some("execute"), Some("bash"), "Run tests", &[]);
    assert_eq!(
        shell.file_change_scope(),
        TurnFileChangeScope::FullWorkspace
    );
}

#[test]
fn normalizes_absolute_and_relative_paths_for_windows_and_posix() {
    let win_snapshot = WorkspaceSnapshot {
        is_git: true,
        repo_root: "C:/dev/my-repo".to_string(),
        working_dir: r"C:\dev\my-repo\packages\app".to_string(),
        head_commit: None,
        file_contents: HashMap::new(),
    };

    let win_normalized = normalize_touched_paths_for_snapshot(
        &[
            r"c:\dev\my-repo\packages\app\src\main.rs".to_string(),
            r"\\?\C:\dev\my-repo\README.md".to_string(),
            "file:///C:/dev/my-repo/packages/app/Cargo.toml".to_string(),
            r".\src\lib.rs".to_string(),
            r"..\shared\util.rs".to_string(),
            r"C:\other-repo\outside.rs".to_string(),
        ],
        &win_snapshot,
    );

    assert!(win_normalized.contains(&"packages/app/src/main.rs".to_string()));
    assert!(win_normalized.contains(&"README.md".to_string()));
    assert!(win_normalized.contains(&"packages/app/Cargo.toml".to_string()));
    assert!(win_normalized.contains(&"packages/app/src/lib.rs".to_string()));
    assert!(win_normalized.contains(&"packages/shared/util.rs".to_string()));
    assert!(!win_normalized.iter().any(|p| p.contains("outside.rs")));

    let posix_snapshot = WorkspaceSnapshot {
        is_git: true,
        repo_root: "/workspace/repo".to_string(),
        working_dir: "/workspace/repo/crates/core".to_string(),
        head_commit: None,
        file_contents: HashMap::new(),
    };

    let posix_normalized = normalize_touched_paths_for_snapshot(
        &[
            "/workspace/repo/crates/core/src/lib.rs".to_string(),
            "./src/service.rs".to_string(),
            "../server/src/main.rs".to_string(),
            "/tmp/unrelated.txt".to_string(),
        ],
        &posix_snapshot,
    );

    assert!(posix_normalized.contains(&"crates/core/src/lib.rs".to_string()));
    assert!(posix_normalized.contains(&"crates/core/src/service.rs".to_string()));
    assert!(posix_normalized.contains(&"crates/server/src/main.rs".to_string()));
    assert!(!posix_normalized.iter().any(|p| p.contains("unrelated.txt")));
}

#[test]
fn scoped_diff_ignores_concurrent_edits_in_plain_directory() {
    let dir = temp_dir("plain");
    let file_a = dir.join("session_a.txt");
    let file_b = dir.join("session_b.txt");
    let file_a_new = dir.join("session_a_new.txt");
    let file_b_new = dir.join("session_b_new.txt");

    std::fs::write(&file_a, "line 1\n").unwrap();
    std::fs::write(&file_b, "line 1\n").unwrap();

    let snapshot = snapshot_workspace(&dir.to_string_lossy()).expect("snapshot");

    // Simulate Session A editing file_a & creating file_a_new while Session B concurrently
    // edits file_b & creates file_b_new in the same working directory.
    std::fs::write(&file_a, "line 1\nsession a edit\n").unwrap();
    std::fs::write(&file_b, "line 1\nsession b edit\n").unwrap();
    std::fs::write(&file_a_new, "created by A\n").unwrap();
    std::fs::write(&file_b_new, "created by B\n").unwrap();

    // (a) Read-only turn ignores all concurrent edits
    let ro_changes = compute_turn_file_changes_scoped(&snapshot, &TurnFileChangeScope::None);
    assert!(ro_changes.is_empty());

    // (b) File-tool-only turn scopes strictly to Session A's touched paths
    let mut tracker = TurnMutationTracker::default();
    tracker.record_tool_call(
        "tc-1",
        Some("edit"),
        Some("edit_file"),
        "Edit session_a.txt",
        &[file_a.to_string_lossy().to_string()],
    );
    tracker.record_fs_write(Some("./session_a_new.txt"));
    let scoped_changes = compute_turn_file_changes_scoped(&snapshot, &tracker.file_change_scope());
    let scoped_paths: Vec<&str> = scoped_changes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(scoped_paths, vec!["session_a.txt", "session_a_new.txt"]);

    // (c) Shell/execute turn captures workspace-wide changes
    let mut shell_tracker = TurnMutationTracker::default();
    shell_tracker.record_tool_call("tc-sh", Some("execute"), Some("bash"), "Run script", &[]);
    let full_changes =
        compute_turn_file_changes_scoped(&snapshot, &shell_tracker.file_change_scope());
    let full_paths: Vec<&str> = full_changes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(
        full_paths,
        vec![
            "session_a.txt",
            "session_a_new.txt",
            "session_b.txt",
            "session_b_new.txt"
        ]
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn scoped_diff_handles_git_repo_and_subdirectory_working_dir() {
    let repo = temp_dir("git");
    run_git(&repo, &["init"]);
    run_git(&repo, &["config", "user.email", "test@example.com"]);
    run_git(&repo, &["config", "user.name", "Test User"]);

    let sub = repo.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    let file_a = sub.join("a.txt");
    let file_b = sub.join("b.txt");
    std::fs::write(&file_a, "initial a\n").unwrap();
    std::fs::write(&file_b, "initial b\n").unwrap();

    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "initial"]);

    // Snapshot taken from subdirectory `sub`
    let snapshot = snapshot_workspace(&sub.to_string_lossy()).expect("git snapshot");
    assert!(snapshot.is_git);

    // Both files change concurrently during the turn
    std::fs::write(&file_a, "initial a\nupdated by session A\n").unwrap();
    std::fs::write(&file_b, "initial b\nupdated by session B\n").unwrap();

    // Read-only turn produces zero changes
    assert!(
        compute_turn_file_changes_scoped(&snapshot, &TurnFileChangeScope::None).is_empty()
    );

    // Relative path `./a.txt` from `sub` resolves to `sub/a.txt` and excludes `sub/b.txt`
    let mut tracker = TurnMutationTracker::default();
    tracker.record_tool_call(
        "tc-edit-a",
        Some("edit"),
        Some("edit_file"),
        "Edit a.txt",
        &["./a.txt".to_string()],
    );
    let scoped = compute_turn_file_changes_scoped(&snapshot, &tracker.file_change_scope());
    let paths: Vec<&str> = scoped.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(paths, vec!["sub/a.txt"]);

    // Shell/broadly-mutating turn captures both `sub/a.txt` and `sub/b.txt`
    let mut broad_tracker = TurnMutationTracker::default();
    broad_tracker.record_broad_mutation();
    let full = compute_turn_file_changes_scoped(&snapshot, &broad_tracker.file_change_scope());
    let full_paths: Vec<&str> = full.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(full_paths, vec!["sub/a.txt", "sub/b.txt"]);

    let _ = std::fs::remove_dir_all(&repo);
}
