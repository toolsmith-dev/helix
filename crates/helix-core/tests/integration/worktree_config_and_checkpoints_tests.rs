use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    create_or_reuse_session_worktree_with_sink, create_project, create_session,
    create_session_worktree_with_sink, create_worktree_checkpoint, delete_session,
    get_worktree_config, list_worktree_checkpoints, preview_worktree_checkpoint_restore,
    remove_session_worktree, restore_worktree_checkpoint, run_worktree_setup_hooks,
    set_worktree_repo_trust, AcpSessionManager,
};
use helix_core::worktree::{
    apply_worktree_includes, load_worktree_config, parse_helix_yaml, parse_worktreeinclude,
    validate_include_pattern, validate_safe_relative_path, WorktreeIncludeMatcher,
};
use serde_json::Value;
use uuid::Uuid;

struct CapturingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl CapturingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn take_events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }
}

impl EventSink for CapturingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn git_ok(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_temp_git_repo(prefix: &str) -> TempDirGuard {
    let guard = TempDirGuard::new(prefix);
    git_ok(&guard.path, &["init"]);
    git_ok(&guard.path, &["config", "core.autocrlf", "false"]);
    git_ok(&guard.path, &["config", "user.email", "test@helix.local"]);
    git_ok(&guard.path, &["config", "user.name", "Helix Test"]);
    std::fs::write(guard.path.join("README.md"), "# Helix Test Repo\n").unwrap();
    std::fs::write(guard.path.join("tracked.txt"), "initial tracked content\n").unwrap();
    git_ok(&guard.path, &["add", "."]);
    git_ok(&guard.path, &["commit", "-m", "Initial commit"]);
    guard
}

#[test]
fn parse_worktreeinclude_and_glob_matching() {
    let raw = r#"
# Comment line
.env
*.local.env
!secret.local.env
certs/
config/**/*.json
/root-only.txt
"#;
    let patterns = parse_worktreeinclude(raw);
    assert_eq!(
        patterns,
        vec![
            ".env",
            "*.local.env",
            "!secret.local.env",
            "certs/",
            "config/**/*.json",
            "/root-only.txt",
        ]
    );

    let matcher = WorktreeIncludeMatcher::new(&patterns);
    assert!(matcher.rejected_patterns.is_empty());
    assert!(matcher.is_included(".env", false));
    assert!(matcher.is_included("nested/.env", false));
    assert!(matcher.is_included("app.local.env", false));
    assert!(!matcher.is_included("secret.local.env", false));
    assert!(matcher.is_included("certs", true));
    assert!(matcher.is_included("certs/dev.pem", false));
    assert!(matcher.is_included("config/a/b/settings.json", false));
    assert!(matcher.is_included("root-only.txt", false));
    assert!(!matcher.is_included("sub/root-only.txt", false));
}

#[test]
fn parse_helix_yaml_variants() {
    let yaml = r#"
# Repo worktree configuration
worktree:
  include:
    - ".env"
    - 'certs/**'
  setup:
    - echo "setting up"
    - echo "step 2"
  teardown: [echo "bye", echo "done"]
"#;
    let parsed = parse_helix_yaml(yaml, false).expect("parse .helix.yaml");
    assert_eq!(parsed.include, vec![".env", "certs/**"]);
    assert_eq!(
        parsed.setup,
        vec!["echo \"setting up\"", "echo \"step 2\""]
    );
    assert_eq!(parsed.teardown, vec!["echo \"bye\"", "echo \"done\""]);

    // `.helix/worktree.yaml` top-level shorthand
    let short_yaml = r#"
include: ".env.local"
setup: "echo hello"
teardown:
  - echo cleanup
"#;
    let parsed_short = parse_helix_yaml(short_yaml, true).expect("parse shorthand yaml");
    assert_eq!(parsed_short.include, vec![".env.local"]);
    assert_eq!(parsed_short.setup, vec!["echo hello"]);
    assert_eq!(parsed_short.teardown, vec!["echo cleanup"]);
}

#[test]
fn path_traversal_and_protected_paths_rejected() {
    assert!(validate_include_pattern("../outside.env").is_err());
    assert!(validate_include_pattern("sub/../../outside.env").is_err());
    assert!(validate_include_pattern(r"C:\Windows\win.ini").is_err());
    assert!(validate_include_pattern("//server/share/file").is_err());
    assert!(validate_include_pattern(".env").is_ok());
    assert!(validate_include_pattern("/.env.local").is_ok());

    assert!(validate_safe_relative_path("../escape").is_err());
    assert!(validate_safe_relative_path(".git/config").is_err());
    assert!(validate_safe_relative_path(".helix-worktrees/foo").is_err());
    assert!(validate_safe_relative_path("certs/dev.pem").is_ok());
}

#[tokio::test]
async fn worktreeinclude_copies_gitignored_files_and_blocks_traversal() {
    let repo = init_temp_git_repo("helix-wt-inc");
    let outside = TempDirGuard::new("helix-wt-outside");
    let outside_secret = outside.path.join("outside.secret");
    std::fs::write(&outside_secret, "TOP_SECRET=1\n").unwrap();

    // Configure .gitignore + .worktreeinclude + .helix.yaml
    std::fs::write(
        repo.path.join(".gitignore"),
        ".env\n.env.local\n*.log\ncerts/\nignored_dir/\nescape_link\n",
    )
    .unwrap();
    std::fs::write(
        repo.path.join(".worktreeinclude"),
        ".env\ncerts/\n!certs/skip.pem\n../outside.secret\n",
    )
    .unwrap();
    std::fs::write(
        repo.path.join(".helix.yaml"),
        "worktree:\n  include:\n    - .env.local\n    - escape_link\n",
    )
    .unwrap();
    git_ok(&repo.path, &["add", ".gitignore", ".worktreeinclude", ".helix.yaml"]);
    git_ok(&repo.path, &["commit", "-m", "Add worktree config"]);

    // Create gitignored files in primary working tree
    std::fs::write(repo.path.join(".env"), "API_KEY=dev123\n").unwrap();
    std::fs::write(repo.path.join(".env.local"), "LOCAL_FLAG=true\n").unwrap();
    std::fs::write(repo.path.join("debug.log"), "should not be copied\n").unwrap();
    std::fs::create_dir_all(repo.path.join("certs")).unwrap();
    std::fs::write(repo.path.join("certs/dev.pem"), "CERT_DATA\n").unwrap();
    std::fs::write(repo.path.join("certs/skip.pem"), "SKIP_ME\n").unwrap();

    // Best-effort create symlink pointing outside repo root (on Windows without dev mode this may fail, which is fine)
    let symlink_created = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_secret, repo.path.join("escape_link")).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(&outside_secret, repo.path.join("escape_link"))
                .is_ok()
        }
    };

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let project = create_project(
        &db,
        "Worktree Test".to_string(),
        String::new(),
        String::new(),
        repo.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "WT Session".to_string(), None)
        .await
        .expect("create session");

    let sink = CapturingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let updated = create_session_worktree_with_sink(
        Some(&sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        Some("feat/wt-copy".to_string()),
    )
    .await
    .expect("create session worktree");

    let wt_path = PathBuf::from(updated.worktree_path.expect("worktree_path set"));
    assert_eq!(
        std::fs::read_to_string(wt_path.join(".env")).unwrap(),
        "API_KEY=dev123\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_path.join(".env.local")).unwrap(),
        "LOCAL_FLAG=true\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_path.join("certs/dev.pem")).unwrap(),
        "CERT_DATA\n"
    );
    assert!(!wt_path.join("certs/skip.pem").exists());
    assert!(!wt_path.join("debug.log").exists());
    if symlink_created {
        assert!(
            !wt_path.join("escape_link").exists(),
            "Symlink pointing outside repo must NOT be copied"
        );
    }

    // Verify worktree-hook-event was emitted with copiedFiles and blockedPaths
    let events = sink.take_events();
    let include_evt = events
        .iter()
        .find(|(name, payload)| {
            name == "worktree-hook-event"
                && payload.get("phase").and_then(|v| v.as_str()) == Some("include")
        })
        .expect("expected worktree-hook-event for include phase");
    let copied = include_evt
        .1
        .get("copiedFiles")
        .and_then(|v| v.as_array())
        .expect("copiedFiles array");
    let copied_strs: Vec<&str> = copied.iter().filter_map(|v| v.as_str()).collect();
    assert!(copied_strs.contains(&".env"));
    assert!(copied_strs.contains(&".env.local"));
    assert!(copied_strs.contains(&"certs/dev.pem"));

    let blocked = include_evt
        .1
        .get("blockedPaths")
        .and_then(|v| v.as_array())
        .expect("blockedPaths array for ../outside.secret");
    assert!(blocked.iter().any(|b| {
        b.get("path").and_then(|v| v.as_str()) == Some("../outside.secret")
    }));

    // Direct apply_worktree_includes check on a fresh worktree via teamwork reuse path
    let session2 = create_session(&db, Some(project.id), "TW Session".to_string(), None)
        .await
        .expect("create session 2");
    let updated2 = create_or_reuse_session_worktree_with_sink(
        Some(&sink_dyn),
        &db,
        &acp,
        session2.id.clone(),
        Some("helix-tw-abc-t1".to_string()),
    )
    .await
    .expect("create teamwork worktree");
    let wt_path2 = PathBuf::from(updated2.worktree_path.expect("wt2"));
    assert!(wt_path2.join(".env").exists());

    // Direct load + apply idempotency (existing files skipped, not overwritten)
    let cfg = load_worktree_config(&repo.path).unwrap();
    let second_report = apply_worktree_includes(&repo.path, &wt_path2, &cfg).unwrap();
    assert!(second_report.copied_files.is_empty());
    assert!(second_report.skipped_files.iter().any(|f| f == ".env"));
}

#[tokio::test]
async fn worktree_hooks_require_trust_stream_logs_and_invalidate_on_change() {
    let repo = init_temp_git_repo("helix-wt-hooks");
    let teardown_marker_dir = TempDirGuard::new("helix-wt-teardown-marker");
    let teardown_marker = teardown_marker_dir.path.join("teardown_ran.txt");

    let teardown_marker_path = teardown_marker.to_string_lossy().to_string();
    let yaml = format!(
        "worktree:\n  setup:\n    - echo HELIX_SETUP_OK > setup_marker.txt\n    - echo setup_stream_line\n  teardown:\n    - echo HELIX_TEARDOWN_OK > \"{}\"\n",
        teardown_marker_path
    );
    std::fs::write(repo.path.join(".helix.yaml"), &yaml).unwrap();
    git_ok(&repo.path, &["add", ".helix.yaml"]);
    git_ok(&repo.path, &["commit", "-m", "Add hooks"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let project = create_project(
        &db,
        "Hooks Project".to_string(),
        String::new(),
        String::new(),
        repo.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id), "Hooks Session".to_string(), None)
        .await
        .expect("create session");

    let sink = CapturingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    // 1. Create worktree while untrusted -> setup hook MUST NOT run, awaiting_trust emitted
    let updated = create_session_worktree_with_sink(
        Some(&sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        Some("feat/hooks".to_string()),
    )
    .await
    .expect("create worktree");
    let wt_path = PathBuf::from(updated.worktree_path.clone().unwrap());
    assert!(
        !wt_path.join("setup_marker.txt").exists(),
        "Setup hook must not execute before repo trust approval"
    );

    let cfg_status = get_worktree_config(&db, Some(session.id.clone()), None)
        .await
        .expect("get_worktree_config");
    assert_eq!(cfg_status.trust_status, "untrusted");
    assert!(!cfg_status.trusted);
    assert_eq!(cfg_status.setup_commands.len(), 2);

    let events = sink.take_events();
    assert!(events.iter().any(|(name, payload)| {
        name == "worktree-hook-event"
            && payload.get("phase").and_then(|v| v.as_str()) == Some("setup")
            && payload.get("status").and_then(|v| v.as_str()) == Some("awaiting_trust")
    }));

    // 2. Approve trust and run setup hooks -> executes and streams output
    set_worktree_repo_trust(&db, None, Some(session.id.clone()), true, None)
        .await
        .expect("set trust");

    let cfg_trusted = get_worktree_config(&db, Some(session.id.clone()), None)
        .await
        .expect("get_worktree_config trusted");
    assert_eq!(cfg_trusted.trust_status, "trusted");
    assert!(cfg_trusted.trusted);

    let run_res = run_worktree_setup_hooks(Some(&sink_dyn), &db, &acp, session.id.clone())
        .await
        .expect("run setup hooks");
    assert_eq!(run_res.status, "completed");
    assert_eq!(run_res.exit_code, Some(0));
    assert!(wt_path.join("setup_marker.txt").exists());
    assert!(run_res
        .logs
        .iter()
        .any(|l| l.line.contains("setup_stream_line")));

    // 3. Modify .helix.yaml -> trust status becomes "changed" and hooks are blocked again
    let modified_yaml = format!(
        "worktree:\n  setup:\n    - echo MALICIOUS_EDIT > pwn.txt\n  teardown:\n    - echo HELIX_TEARDOWN_OK > \"{}\"\n",
        teardown_marker_path
    );
    std::fs::write(repo.path.join(".helix.yaml"), &modified_yaml).unwrap();

    let cfg_changed = get_worktree_config(&db, Some(session.id.clone()), None)
        .await
        .expect("get_worktree_config changed");
    assert_eq!(cfg_changed.trust_status, "changed");
    assert!(!cfg_changed.trusted);

    let blocked_res = run_worktree_setup_hooks(Some(&sink_dyn), &db, &acp, session.id.clone())
        .await
        .expect("run setup hooks after change");
    assert_eq!(blocked_res.status, "awaiting_trust");
    assert!(!wt_path.join("pwn.txt").exists());

    // 4. Re-approve and remove worktree -> teardown hook runs and worktree is removed
    set_worktree_repo_trust(&db, None, Some(session.id.clone()), true, None)
        .await
        .expect("re-approve trust");
    let removed = remove_session_worktree(Some(&sink_dyn), &db, &acp, session.id.clone(), Some(true))
        .await
        .expect("remove_session_worktree");
    assert!(removed.worktree_path.is_none());
    assert!(removed.worktree_branch.is_none());
    assert!(!wt_path.exists());
    assert!(
        teardown_marker.exists(),
        "Teardown hook should have executed before worktree removal"
    );
}

#[tokio::test]
async fn worktree_checkpoints_create_preview_restore_and_prune_on_delete() {
    let repo = init_temp_git_repo("helix-wt-cp");
    std::fs::write(repo.path.join(".gitignore"), ".env\n").unwrap();
    git_ok(&repo.path, &["add", ".gitignore"]);
    git_ok(&repo.path, &["commit", "-m", "Add gitignore"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let project = create_project(
        &db,
        "Checkpoint Project".to_string(),
        String::new(),
        String::new(),
        repo.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id), "CP Session".to_string(), None)
        .await
        .expect("create session");

    let wt_session = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("feat/checkpoints".to_string()),
    )
    .await
    .expect("create worktree");
    let wt_path = PathBuf::from(wt_session.worktree_path.unwrap());

    // Set up pre-turn state:
    // - gitignored .env (must survive restore untouched)
    // - modified tracked.txt
    // - untracked keep_me.txt
    std::fs::write(wt_path.join(".env"), "KEEP_IGNORED=yes\n").unwrap();
    std::fs::write(wt_path.join("tracked.txt"), "before turn edit\n").unwrap();
    std::fs::write(wt_path.join("keep_me.txt"), "untracked before turn\n").unwrap();

    let sink = CapturingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let cp = create_worktree_checkpoint(
        Some(&sink_dyn),
        &db,
        session.id.clone(),
        Some("msg-1".to_string()),
        Some("Refactor parser".to_string()),
    )
    .await
    .expect("create checkpoint");

    assert!(cp.git_ref.starts_with(&format!(
        "refs/helix/checkpoints/{}/",
        session.id
    )));
    assert_eq!(cp.message_id.as_deref(), Some("msg-1"));
    assert_eq!(cp.prompt_preview, "Refactor parser");

    // Verify ref exists in git
    let listed_refs = git_ok(&repo.path, &["for-each-ref", "--format=%(refname)", "refs/helix/checkpoints/"]);
    assert!(listed_refs.contains(&cp.git_ref));

    // Simulate agent mutating the worktree during the turn:
    // - modifies tracked.txt
    // - deletes README.md
    // - creates a new untracked file bad_agent_file.txt
    // - even makes a commit!
    std::fs::write(wt_path.join("tracked.txt"), "broken agent edit\n").unwrap();
    std::fs::remove_file(wt_path.join("README.md")).unwrap();
    std::fs::write(wt_path.join("bad_agent_file.txt"), "junk\n").unwrap();
    git_ok(&wt_path, &["add", "tracked.txt"]);
    git_ok(&wt_path, &["commit", "-m", "Agent mid-turn commit"]);

    // Preview restore
    let preview = preview_worktree_checkpoint_restore(&db, cp.id.clone())
        .await
        .expect("preview restore");
    assert!(preview.head_will_reset);
    assert!(preview
        .affected_files
        .iter()
        .any(|f| f.path == "tracked.txt" && f.action == "revert"));
    assert!(preview
        .affected_files
        .iter()
        .any(|f| f.path == "README.md" && f.action == "restore"));
    assert!(preview
        .affected_files
        .iter()
        .any(|f| f.path == "bad_agent_file.txt" && f.action == "delete"));

    // Restore checkpoint
    let restored = restore_worktree_checkpoint(Some(&sink_dyn), &db, cp.id.clone())
        .await
        .expect("restore checkpoint");
    assert!(restored.head_reset);
    assert!(restored.restored_files_count >= 3);

    // Verify exact restored state
    assert_eq!(
        std::fs::read_to_string(wt_path.join("tracked.txt")).unwrap(),
        "before turn edit\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_path.join("keep_me.txt")).unwrap(),
        "untracked before turn\n"
    );
    assert!(wt_path.join("README.md").exists());
    assert!(!wt_path.join("bad_agent_file.txt").exists());
    assert_eq!(
        std::fs::read_to_string(wt_path.join(".env")).unwrap(),
        "KEEP_IGNORED=yes\n",
        "Gitignored .env must be preserved across checkpoint restore"
    );

    // Verify checkpoint list
    let list = list_worktree_checkpoints(&db, session.id.clone())
        .await
        .expect("list checkpoints");
    assert_eq!(list.len(), 1);

    // Delete session -> checkpoints MUST be pruned from git and SQLite
    delete_session(&db, &acp, session.id.clone())
        .await
        .expect("delete session");

    let refs_after_delete = git_ok(
        &repo.path,
        &["for-each-ref", "--format=%(refname)", "refs/helix/checkpoints/"],
    );
    assert!(
        !refs_after_delete.contains(&cp.git_ref),
        "Checkpoint git ref should be pruned on session delete, found: {}",
        refs_after_delete
    );

    let list_after = list_worktree_checkpoints(&db, session.id.clone())
        .await
        .expect("list after delete");
    assert!(list_after.is_empty());
}
