use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use helix_core::captain::{dismiss_captain_workstream, set_captain_workstream_status};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    self, auto_cleanup_merged_sessions_for_project, cleanup_merged_worktrees, create_message,
    create_project, create_session, ensure_session_worktree_for_resume, get_session,
    list_worktree_storage_summary, AcpSessionManager,
};
use helix_core::ui_preferences::{
    UiSettings, DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES, DEFAULT_LOW_DISK_SPACE_WARNING_GB,
    MAX_LOW_DISK_SPACE_WARNING_GB, UI_PREFERENCES_UPDATED_EVENT, UI_SETTINGS_APP_SETTING_KEY,
};
use helix_core::worktree::{
    cleanup_worktree_if_safe, compute_low_disk_warning, has_unpushed_commits, local_branch_exists,
    reattach_or_resolve_worktree, remove_worktree_and_prune, sanitize_worktree_dir_name,
    SafeWorktreeCleanupOutcome, WorktreeReattachOutcome,
};

struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("failed to run git {:?}: {}", args, e));
    assert!(
        out.status.success(),
        "git {:?} failed in {:?}:\nstdout: {}\nstderr: {}",
        args,
        dir,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_temp_git_repo(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    run_git(&dir, &["init", "-b", "main"]);
    run_git(&dir, &["config", "user.email", "test@example.com"]);
    run_git(&dir, &["config", "user.name", "Test User"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("README.md"), "base\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

fn init_temp_git_repo_with_bare_origin(prefix: &str) -> (PathBuf, PathBuf) {
    let base = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
    let bare = base.join("origin.git");
    let local = base.join("local");
    std::fs::create_dir_all(&bare).unwrap();
    std::fs::create_dir_all(&local).unwrap();

    run_git(&bare, &["init", "--bare", "-b", "main"]);

    run_git(&local, &["init", "-b", "main"]);
    run_git(&local, &["config", "user.email", "test@example.com"]);
    run_git(&local, &["config", "user.name", "Test User"]);
    run_git(&local, &["config", "core.autocrlf", "false"]);
    std::fs::write(local.join("README.md"), "base\n").unwrap();
    run_git(&local, &["add", "."]);
    run_git(&local, &["commit", "-m", "initial commit"]);
    run_git(&local, &["remote", "add", "origin", bare.to_str().unwrap()]);
    run_git(&local, &["push", "-u", "origin", "main"]);
    run_git(&local, &["remote", "set-head", "origin", "main"]);

    (base, local)
}

fn add_worktree(repo_dir: &Path, branch: &str) -> PathBuf {
    let dir_name = sanitize_worktree_dir_name(branch);
    let wt_dir = repo_dir.join(".helix-worktrees").join(&dir_name);
    std::fs::create_dir_all(wt_dir.parent().unwrap()).unwrap();
    run_git(
        repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );
    wt_dir
}

#[tokio::test]
async fn ui_settings_worktree_cleanup_defaults_persistence_and_sanitization() {
    let defaults = UiSettings::default();
    assert_eq!(
        defaults.auto_cleanup_merged_worktrees,
        DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES
    );
    assert!(defaults.auto_cleanup_merged_worktrees);
    assert_eq!(
        defaults.low_disk_space_warning_gb,
        DEFAULT_LOW_DISK_SPACE_WARNING_GB
    );
    assert_eq!(defaults.low_disk_space_warning_gb, 15);

    let json = serde_json::to_value(&defaults).expect("serialize defaults");
    assert_eq!(json["autoCleanupMergedWorktrees"], true);
    assert_eq!(json["lowDiskSpaceWarningGb"], 15);

    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // Legacy partial JSON without the new fields falls back to defaults (true, 15).
    service::set_app_setting(
        &db,
        UI_SETTINGS_APP_SETTING_KEY,
        r#"{"compactMessages":true,"maxConcurrentLocalWorkstreams":4}"#,
    )
    .await
    .expect("seed legacy json");
    let loaded_legacy = service::get_ui_settings(&db).await;
    assert!(loaded_legacy.auto_cleanup_merged_worktrees);
    assert_eq!(loaded_legacy.low_disk_space_warning_gb, 15);
    assert!(loaded_legacy.compact_messages);

    // Custom values including 0 (= disabled) round-trip cleanly and emit camelCase event payload.
    let custom = UiSettings {
        auto_cleanup_merged_worktrees: false,
        low_disk_space_warning_gb: 0,
        ..Default::default()
    };
    let saved = service::update_ui_settings(&db, custom.clone(), Some(&sink))
        .await
        .expect("save custom worktree cleanup settings");
    assert!(!saved.auto_cleanup_merged_worktrees);
    assert_eq!(saved.low_disk_space_warning_gb, 0);
    assert_eq!(service::get_ui_settings(&db).await, custom);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(events[0].1["settings"]["autoCleanupMergedWorktrees"], false);
    assert_eq!(events[0].1["settings"]["lowDiskSpaceWarningGb"], 0);

    // Out-of-range lowDiskSpaceWarningGb clamps to MAX_LOW_DISK_SPACE_WARNING_GB (1000).
    let oversized = UiSettings {
        auto_cleanup_merged_worktrees: true,
        low_disk_space_warning_gb: 9999,
        ..Default::default()
    };
    let clamped = service::update_ui_settings(&db, oversized, None)
        .await
        .expect("save clamped warning threshold");
    assert_eq!(
        clamped.low_disk_space_warning_gb,
        MAX_LOW_DISK_SPACE_WARNING_GB
    );
    assert_eq!(
        service::get_ui_settings(&db)
            .await
            .low_disk_space_warning_gb,
        1000
    );
}

#[test]
fn cleanup_worktree_if_safe_guards_untracked_modified_unmerged_and_unpushed_commits() {
    let (base_dir, repo_dir) = init_temp_git_repo_with_bare_origin("helix-wt-guards");
    let repo_str = repo_dir.to_string_lossy().to_string();

    // 1. Untracked file -> SkippedDirty
    let untracked_branch = "feat/untracked-guard";
    let untracked_wt = add_worktree(&repo_dir, untracked_branch);
    std::fs::write(untracked_wt.join("scratch.txt"), "untracked\n").unwrap();
    let outcome = cleanup_worktree_if_safe(
        &repo_str,
        &untracked_wt.to_string_lossy(),
        Some(untracked_branch),
        false,
        true,
    )
    .unwrap();
    assert_eq!(outcome, SafeWorktreeCleanupOutcome::SkippedDirty);
    assert!(untracked_wt.exists());
    assert!(local_branch_exists(&repo_str, untracked_branch));

    // 2. Modified tracked file -> SkippedDirty
    let modified_branch = "feat/modified-guard";
    let modified_wt = add_worktree(&repo_dir, modified_branch);
    std::fs::write(modified_wt.join("README.md"), "modified tracked file\n").unwrap();
    let outcome = cleanup_worktree_if_safe(
        &repo_str,
        &modified_wt.to_string_lossy(),
        Some(modified_branch),
        false,
        true,
    )
    .unwrap();
    assert_eq!(outcome, SafeWorktreeCleanupOutcome::SkippedDirty);
    assert!(modified_wt.exists());
    assert!(local_branch_exists(&repo_str, modified_branch));

    // 3. Clean branch pushed to origin, then given an unpushed local commit -> SkippedUnpushed
    let unpushed_branch = "feat/unpushed-guard";
    let unpushed_wt = add_worktree(&repo_dir, unpushed_branch);
    std::fs::write(unpushed_wt.join("step1.txt"), "pushed\n").unwrap();
    run_git(&unpushed_wt, &["add", "."]);
    run_git(&unpushed_wt, &["commit", "-m", "step 1"]);
    run_git(&unpushed_wt, &["push", "-u", "origin", unpushed_branch]);
    assert!(
        !has_unpushed_commits(&repo_str, unpushed_branch),
        "branch matching upstream should have no unpushed commits"
    );

    // Add a local commit not pushed to origin
    std::fs::write(unpushed_wt.join("step2.txt"), "local only\n").unwrap();
    run_git(&unpushed_wt, &["add", "."]);
    run_git(&unpushed_wt, &["commit", "-m", "step 2 unpushed"]);
    assert!(
        has_unpushed_commits(&repo_str, unpushed_branch),
        "branch ahead of upstream must report unpushed commits"
    );

    // Even with require_merged = false, unpushed commits MUST block removal.
    let unpushed_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &unpushed_wt.to_string_lossy(),
        Some(unpushed_branch),
        false,
        true,
    )
    .unwrap();
    assert_eq!(unpushed_outcome, SafeWorktreeCleanupOutcome::SkippedUnpushed);
    assert!(unpushed_wt.exists());
    assert!(local_branch_exists(&repo_str, unpushed_branch));

    // With require_merged = true on the same unmerged branch -> SkippedUnmerged.
    let unmerged_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &unpushed_wt.to_string_lossy(),
        Some(unpushed_branch),
        true,
        true,
    )
    .unwrap();
    assert_eq!(unmerged_outcome, SafeWorktreeCleanupOutcome::SkippedUnmerged);
    assert!(unpushed_wt.exists());

    // 4. Merge into main & push main -> safe to remove and delete local branch.
    run_git(
        &repo_dir,
        &["merge", "--no-ff", unpushed_branch, "-m", "merge unpushed"],
    );
    run_git(&repo_dir, &["push", "origin", "main"]);
    assert!(
        !has_unpushed_commits(&repo_str, unpushed_branch),
        "commits merged into remote default branch are no longer unpushed"
    );

    let merged_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &unpushed_wt.to_string_lossy(),
        Some(unpushed_branch),
        true,
        true,
    )
    .unwrap();
    assert_eq!(
        merged_outcome,
        SafeWorktreeCleanupOutcome::Removed {
            branch_deleted: true
        }
    );
    assert!(!unpushed_wt.exists());
    assert!(!local_branch_exists(&repo_str, unpushed_branch));

    let _ = std::fs::remove_dir_all(&base_dir);
}

#[tokio::test]
async fn captain_status_merged_and_dismiss_auto_cleanup_preserves_history_and_respects_setting() {
    let repo_dir = init_temp_git_repo("helix-wt-captain");
    let repo_str = repo_dir.to_string_lossy().to_string();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let proj = create_project(
        &db,
        "Captain Cleanup Proj".into(),
        "".into(),
        "".into(),
        repo_str.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Prepare a clean merged worktree linked to a session with conversation messages.
    let merged_branch = "feat/captain-merged";
    let merged_wt = add_worktree(&repo_dir, merged_branch);
    std::fs::write(merged_wt.join("merged.txt"), "shipped\n").unwrap();
    run_git(&merged_wt, &["add", "."]);
    run_git(&merged_wt, &["commit", "-m", "ship feature"]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", merged_branch, "-m", "merge shipped"],
    );

    let sess_merged = create_session(&db, Some(proj.id.clone()), "Merged Workstream".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(merged_wt.to_string_lossy().to_string())
        .bind(merged_branch)
        .bind(&sess_merged.id)
        .execute(&db)
        .await
        .unwrap();
    create_message(
        &db,
        sess_merged.id.clone(),
        "user".into(),
        "Please implement feature X".into(),
        None,
    )
    .await
    .unwrap();
    create_message(
        &db,
        sess_merged.id.clone(),
        "assistant".into(),
        "Feature X is implemented and merged.".into(),
        None,
    )
    .await
    .unwrap();

    // 1. When autoCleanupMergedWorktrees is disabled, transitioning to merged keeps the worktree.
    service::update_ui_settings(
        &db,
        UiSettings {
            auto_cleanup_merged_worktrees: false,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();

    let updated_disabled =
        set_captain_workstream_status(&db, &acp, None, &sess_merged.id, Some("merged"))
            .await
            .unwrap();
    assert!(
        merged_wt.exists(),
        "worktree must remain on disk when autoCleanupMergedWorktrees is false"
    );
    assert!(updated_disabled.worktree_path.is_some());

    // 2. Re-enable autoCleanupMergedWorktrees -> setting merged removes worktree & preserves history.
    service::update_ui_settings(
        &db,
        UiSettings {
            auto_cleanup_merged_worktrees: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();

    let updated_enabled =
        set_captain_workstream_status(&db, &acp, None, &sess_merged.id, Some("merged"))
            .await
            .unwrap();
    assert!(
        !merged_wt.exists(),
        "clean merged worktree should be auto-removed"
    );
    assert!(
        !local_branch_exists(&repo_str, merged_branch),
        "merged local branch should be safely deleted"
    );
    assert!(
        updated_enabled.worktree_path.is_none(),
        "session worktree_path should be cleared in SQLite"
    );
    assert_eq!(
        updated_enabled.worktree_branch.as_deref(),
        Some(merged_branch),
        "session worktree_branch metadata should be preserved"
    );

    // Full conversation history must remain intact in SQLite.
    let history: Vec<String> =
        sqlx::query_scalar("SELECT content FROM messages WHERE session_id = ? ORDER BY rowid ASC")
            .bind(&sess_merged.id)
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0], "Please implement feature X");
    assert_eq!(history[1], "Feature X is implemented and merged.");

    // 3. Dirty merged worktree MUST NOT be auto-removed on status=merged or dismiss.
    let dirty_branch = "feat/captain-dirty";
    let dirty_wt = add_worktree(&repo_dir, dirty_branch);
    std::fs::write(dirty_wt.join("dirty_committed.txt"), "ok\n").unwrap();
    run_git(&dirty_wt, &["add", "."]);
    run_git(&dirty_wt, &["commit", "-m", "commit dirty branch"]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", dirty_branch, "-m", "merge dirty branch"],
    );
    // Add uncommitted untracked file AFTER merge
    std::fs::write(dirty_wt.join("local_notes.txt"), "do not delete me\n").unwrap();

    let sess_dirty = create_session(&db, Some(proj.id.clone()), "Dirty Workstream".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(dirty_wt.to_string_lossy().to_string())
        .bind(dirty_branch)
        .bind(&sess_dirty.id)
        .execute(&db)
        .await
        .unwrap();

    let dirty_after_merge =
        set_captain_workstream_status(&db, &acp, None, &sess_dirty.id, Some("merged"))
            .await
            .unwrap();
    assert!(dirty_wt.exists(), "dirty worktree must NEVER be auto-removed");
    assert!(dirty_after_merge.worktree_path.is_some());

    let dirty_after_dismiss = dismiss_captain_workstream(&db, &acp, None, &sess_dirty.id)
        .await
        .unwrap();
    assert!(
        dirty_wt.exists(),
        "dirty worktree must NEVER be auto-removed on dismiss"
    );
    assert!(dirty_after_dismiss.worktree_path.is_some());

    // 4. Dismissing a clean merged worktree removes it and preserves history.
    let dismiss_branch = "feat/captain-dismiss-clean";
    let dismiss_wt = add_worktree(&repo_dir, dismiss_branch);
    std::fs::write(dismiss_wt.join("dismissed.txt"), "done\n").unwrap();
    run_git(&dismiss_wt, &["add", "."]);
    run_git(&dismiss_wt, &["commit", "-m", "dismissable work"]);
    run_git(
        &repo_dir,
        &[
            "merge",
            "--no-ff",
            dismiss_branch,
            "-m",
            "merge dismissable",
        ],
    );

    let sess_dismiss = create_session(
        &db,
        Some(proj.id.clone()),
        "Dismissable Workstream".into(),
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(dismiss_wt.to_string_lossy().to_string())
        .bind(dismiss_branch)
        .bind(&sess_dismiss.id)
        .execute(&db)
        .await
        .unwrap();
    create_message(
        &db,
        sess_dismiss.id.clone(),
        "user".into(),
        "Dismissed session history".into(),
        None,
    )
    .await
    .unwrap();

    let dismissed = dismiss_captain_workstream(&db, &acp, None, &sess_dismiss.id)
        .await
        .unwrap();
    assert!(!dismiss_wt.exists());
    assert!(!local_branch_exists(&repo_str, dismiss_branch));
    assert!(dismissed.worktree_path.is_none());
    let dismiss_msg_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE session_id = ?")
            .bind(&sess_dismiss.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(dismiss_msg_count, 1);

    // 5. Project-level auto_cleanup_merged_sessions_for_project cleans merged & skips dirty/unmerged.
    let pr_branch = "feat/pr-merged-batch";
    let pr_wt = add_worktree(&repo_dir, pr_branch);
    std::fs::write(pr_wt.join("pr.txt"), "pr merged\n").unwrap();
    run_git(&pr_wt, &["add", "."]);
    run_git(&pr_wt, &["commit", "-m", "pr commit"]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", pr_branch, "-m", "merge pr commit"],
    );

    let sess_pr = create_session(&db, Some(proj.id.clone()), "PR Merged".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(pr_wt.to_string_lossy().to_string())
        .bind(pr_branch)
        .bind(&sess_pr.id)
        .execute(&db)
        .await
        .unwrap();

    let cleaned_count = auto_cleanup_merged_sessions_for_project(&db, &acp, None, &proj.id)
        .await
        .unwrap();
    assert_eq!(cleaned_count, 1);
    assert!(!pr_wt.exists());
    assert!(dirty_wt.exists());
    let pr_after = get_session(&db, sess_pr.id.clone()).await.unwrap();
    assert!(pr_after.worktree_path.is_none());
    assert_eq!(pr_after.workstream_status.as_deref(), Some("merged"));

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn transparent_worktree_reattach_on_resume_and_fallback_when_branch_deleted() {
    let repo_dir = init_temp_git_repo("helix-wt-reattach");
    let repo_str = repo_dir.to_string_lossy().to_string();
    let db = init_memory_db().await.unwrap();

    let proj = create_project(
        &db,
        "Reattach Proj".into(),
        "".into(),
        "".into(),
        repo_str.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Case A: Branch still exists in git, but worktree directory was cleaned up.
    let branch_keep = "feat/resume-existing-branch";
    let wt_keep = add_worktree(&repo_dir, branch_keep);
    std::fs::write(wt_keep.join("resume_file.txt"), "preserved on branch\n").unwrap();
    run_git(&wt_keep, &["add", "."]);
    run_git(&wt_keep, &["commit", "-m", "branch work"]);

    // Remove worktree directory while preserving the branch ref.
    let branch_deleted = remove_worktree_and_prune(
        &repo_str,
        &wt_keep.to_string_lossy(),
        Some(branch_keep),
        true,
        false,
    )
    .unwrap();
    assert!(!branch_deleted);
    assert!(!wt_keep.exists());
    assert!(local_branch_exists(&repo_str, branch_keep));

    let mut sess_keep = create_session(&db, Some(proj.id.clone()), "Resume Branch".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = NULL, worktree_branch = ? WHERE id = ?")
        .bind(branch_keep)
        .bind(&sess_keep.id)
        .execute(&db)
        .await
        .unwrap();
    sess_keep = get_session(&db, sess_keep.id.clone()).await.unwrap();

    let resumed_cwd =
        ensure_session_worktree_for_resume(&db, &mut sess_keep, Some(&proj), "{}").await;
    let resumed_path = PathBuf::from(&resumed_cwd);
    assert!(
        resumed_path.exists(),
        "re-attached worktree directory should exist on disk"
    );
    assert_eq!(
        std::fs::read_to_string(resumed_path.join("resume_file.txt")).unwrap(),
        "preserved on branch\n"
    );
    assert_eq!(
        sess_keep.worktree_path.as_deref(),
        Some(resumed_cwd.as_str())
    );
    let persisted_keep = get_session(&db, sess_keep.id.clone()).await.unwrap();
    assert_eq!(
        persisted_keep.worktree_path.as_deref(),
        Some(resumed_cwd.as_str())
    );

    // Calling reattach_or_resolve_worktree when already present returns AlreadyPresent.
    let already =
        reattach_or_resolve_worktree(&repo_str, Some(&resumed_cwd), branch_keep).unwrap();
    assert_eq!(
        already,
        WorktreeReattachOutcome::AlreadyPresent {
            worktree_path: resumed_cwd.clone()
        }
    );

    // Case B: Branch was already merged and deleted -> clean fallback to project dir.
    let branch_gone = "feat/merged-and-deleted";
    let wt_gone = add_worktree(&repo_dir, branch_gone);
    std::fs::write(wt_gone.join("done.txt"), "done\n").unwrap();
    run_git(&wt_gone, &["add", "."]);
    run_git(&wt_gone, &["commit", "-m", "done"]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", branch_gone, "-m", "merge done"],
    );
    let cleaned = cleanup_worktree_if_safe(
        &repo_str,
        &wt_gone.to_string_lossy(),
        Some(branch_gone),
        true,
        true,
    )
    .unwrap();
    assert_eq!(
        cleaned,
        SafeWorktreeCleanupOutcome::Removed {
            branch_deleted: true
        }
    );
    assert!(!local_branch_exists(&repo_str, branch_gone));

    let mut sess_gone = create_session(&db, Some(proj.id.clone()), "Merged Branch".into(), None)
        .await
        .unwrap();
    // Simulate a stale worktree_path pointing to the deleted worktree directory.
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_gone.to_string_lossy().to_string())
        .bind(branch_gone)
        .bind(&sess_gone.id)
        .execute(&db)
        .await
        .unwrap();
    sess_gone = get_session(&db, sess_gone.id.clone()).await.unwrap();

    let fallback_cwd =
        ensure_session_worktree_for_resume(&db, &mut sess_gone, Some(&proj), "{}").await;
    assert_eq!(
        std::fs::canonicalize(&fallback_cwd).unwrap(),
        std::fs::canonicalize(&repo_dir).unwrap()
    );
    assert!(
        sess_gone.worktree_path.is_none(),
        "stale worktree_path should be cleared on fallback"
    );
    let persisted_gone = get_session(&db, sess_gone.id.clone()).await.unwrap();
    assert!(persisted_gone.worktree_path.is_none());

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn worktree_storage_summary_and_manual_cleanup_api_metrics_and_guards() {
    const GIB: u64 = 1024 * 1024 * 1024;

    // Unit-level verification of low-disk warning calculation.
    assert!(compute_low_disk_warning(Some(10 * GIB), 15));
    assert!(!compute_low_disk_warning(Some(15 * GIB), 15));
    assert!(!compute_low_disk_warning(Some(25 * GIB), 15));
    assert!(!compute_low_disk_warning(Some(1), 0)); // 0 disables warning
    assert!(!compute_low_disk_warning(None, 15));

    let repo_a = init_temp_git_repo("helix-wt-storage-a");
    let repo_b = init_temp_git_repo("helix-wt-storage-b");
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let proj_a = create_project(
        &db,
        "Alpha Project".into(),
        "".into(),
        "".into(),
        repo_a.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let _proj_b = create_project(
        &db,
        "Beta Project".into(),
        "".into(),
        "".into(),
        repo_b.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Proj A - 1: Clean merged worktree (4096-byte payload) linked to a session with history.
    let br_a_merged = "feat/a-clean-merged";
    let wt_a_merged = add_worktree(&repo_a, br_a_merged);
    std::fs::write(wt_a_merged.join("payload_a.bin"), vec![b'A'; 4096]).unwrap();
    run_git(&wt_a_merged, &["add", "."]);
    run_git(&wt_a_merged, &["commit", "-m", "a merged"]);
    run_git(
        &repo_a,
        &["merge", "--no-ff", br_a_merged, "-m", "merge a"],
    );

    let sess_a_merged = create_session(&db, Some(proj_a.id.clone()), "Alpha Merged".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_a_merged.to_string_lossy().to_string())
        .bind(br_a_merged)
        .bind(&sess_a_merged.id)
        .execute(&db)
        .await
        .unwrap();
    create_message(
        &db,
        sess_a_merged.id.clone(),
        "user".into(),
        "Keep this history after manual cleanup".into(),
        None,
    )
    .await
    .unwrap();

    // Proj A - 2: Dirty merged worktree (untracked 2048-byte file).
    let br_a_dirty = "feat/a-dirty-merged";
    let wt_a_dirty = add_worktree(&repo_a, br_a_dirty);
    std::fs::write(wt_a_dirty.join("committed.txt"), "ok\n").unwrap();
    run_git(&wt_a_dirty, &["add", "."]);
    run_git(&wt_a_dirty, &["commit", "-m", "a dirty base"]);
    run_git(
        &repo_a,
        &["merge", "--no-ff", br_a_dirty, "-m", "merge a dirty base"],
    );
    std::fs::write(wt_a_dirty.join("dirty.bin"), vec![b'D'; 2048]).unwrap();

    // Proj A - 3: Clean unmerged worktree (1024-byte payload).
    let br_a_unmerged = "feat/a-unmerged";
    let wt_a_unmerged = add_worktree(&repo_a, br_a_unmerged);
    std::fs::write(wt_a_unmerged.join("unmerged.bin"), vec![b'U'; 1024]).unwrap();
    run_git(&wt_a_unmerged, &["add", "."]);
    run_git(&wt_a_unmerged, &["commit", "-m", "a unmerged"]);

    // Proj B - 1: Clean merged worktree (3072-byte payload).
    let br_b_merged = "feat/b-clean-merged";
    let wt_b_merged = add_worktree(&repo_b, br_b_merged);
    std::fs::write(wt_b_merged.join("payload_b.bin"), vec![b'B'; 3072]).unwrap();
    run_git(&wt_b_merged, &["add", "."]);
    run_git(&wt_b_merged, &["commit", "-m", "b merged"]);
    run_git(
        &repo_b,
        &["merge", "--no-ff", br_b_merged, "-m", "merge b"],
    );

    // 1. Inspect storage summary
    let summary = list_worktree_storage_summary(&db).await.unwrap();
    assert_eq!(summary.worktree_count, 4);
    assert_eq!(summary.cleanable_count, 2);
    assert_eq!(summary.projects.len(), 2);
    assert_eq!(summary.low_disk_space_warning_gb, 15);
    assert!(
        summary.host_free_disk_bytes > 0,
        "host free disk space should be detected"
    );

    let sum_item_bytes: u64 = summary.worktrees.iter().map(|w| w.size_bytes).sum();
    assert_eq!(summary.total_size_bytes, sum_item_bytes);
    assert!(summary.total_size_bytes >= 4096 + 2048 + 1024 + 3072);

    let a_merged_item = summary
        .worktrees
        .iter()
        .find(|w| w.branch == br_a_merged)
        .expect("a_merged item");
    assert!(!a_merged_item.is_dirty);
    assert!(a_merged_item.is_merged);
    assert!(!a_merged_item.has_unpushed_commits);
    assert!(a_merged_item.can_clean);
    assert!(a_merged_item.size_bytes >= 4096);
    assert_eq!(
        a_merged_item.session_id.as_deref(),
        Some(sess_a_merged.id.as_str())
    );
    assert_eq!(a_merged_item.session_title.as_deref(), Some("Alpha Merged"));

    let a_dirty_item = summary
        .worktrees
        .iter()
        .find(|w| w.branch == br_a_dirty)
        .expect("a_dirty item");
    assert!(a_dirty_item.is_dirty);
    assert!(a_dirty_item.is_merged);
    assert!(!a_dirty_item.can_clean);

    let a_unmerged_item = summary
        .worktrees
        .iter()
        .find(|w| w.branch == br_a_unmerged)
        .expect("a_unmerged item");
    assert!(!a_unmerged_item.is_dirty);
    assert!(!a_unmerged_item.is_merged);
    assert!(!a_unmerged_item.can_clean);

    let b_merged_item = summary
        .worktrees
        .iter()
        .find(|w| w.branch == br_b_merged)
        .expect("b_merged item");
    assert!(b_merged_item.can_clean);
    assert_eq!(
        summary.cleanable_size_bytes,
        a_merged_item.size_bytes + b_merged_item.size_bytes
    );

    // 2. Scoped cleanup for Proj A only: removes a_merged, skips a_dirty & a_unmerged, leaves Proj B alone.
    let report_a = cleanup_merged_worktrees(
        &db,
        &acp,
        None,
        Some(proj_a.id.clone()),
        None,
        Some(false),
    )
    .await
    .unwrap();
    assert_eq!(report_a.removed_count, 1);
    assert_eq!(report_a.reclaimed_bytes, a_merged_item.size_bytes);
    assert!(
        report_a.skipped_dirty_count >= 1,
        "dirty worktree should be counted in skipped_dirty_count"
    );
    assert!(report_a.errors.is_empty());

    assert!(!wt_a_merged.exists());
    assert!(wt_a_dirty.exists());
    assert!(wt_a_unmerged.exists());
    assert!(wt_b_merged.exists());

    // Session record updated cleanly while preserving conversation messages.
    let sess_a_after = get_session(&db, sess_a_merged.id.clone()).await.unwrap();
    assert!(sess_a_after.worktree_path.is_none());
    let sess_a_msg_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE session_id = ?")
            .bind(&sess_a_merged.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(sess_a_msg_count, 1);

    // 3. Explicit unmerged/unpushed path without force -> skipped safely (not removed).
    let report_unmerged = cleanup_merged_worktrees(
        &db,
        &acp,
        None,
        None,
        Some(vec![wt_a_unmerged.to_string_lossy().to_string()]),
        Some(false),
    )
    .await
    .unwrap();
    assert_eq!(report_unmerged.removed_count, 0);
    assert_eq!(report_unmerged.reclaimed_bytes, 0);
    assert_eq!(report_unmerged.skipped_dirty_count, 1);
    assert!(wt_a_unmerged.exists());

    // 4. Explicit dirty path WITH force = true -> removed and bytes reclaimed.
    let report_force_dirty = cleanup_merged_worktrees(
        &db,
        &acp,
        None,
        None,
        Some(vec![wt_a_dirty.to_string_lossy().to_string()]),
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(report_force_dirty.removed_count, 1);
    assert_eq!(report_force_dirty.reclaimed_bytes, a_dirty_item.size_bytes);
    assert!(report_force_dirty.errors.is_empty());
    assert!(!wt_a_dirty.exists());

    // 5. Global cleanup with no filters -> cleans remaining clean merged worktree in Proj B.
    let report_global = cleanup_merged_worktrees(&db, &acp, None, None, None, None)
        .await
        .unwrap();
    assert_eq!(report_global.removed_count, 1);
    assert_eq!(report_global.reclaimed_bytes, b_merged_item.size_bytes);
    assert!(report_global.errors.is_empty());
    assert!(!wt_b_merged.exists());

    // Only the unmerged worktree remains.
    let final_summary = list_worktree_storage_summary(&db).await.unwrap();
    assert_eq!(final_summary.worktree_count, 1);
    assert_eq!(final_summary.cleanable_count, 0);
    assert_eq!(final_summary.worktrees[0].branch, br_a_unmerged);

    let _ = std::fs::remove_dir_all(&repo_a);
    let _ = std::fs::remove_dir_all(&repo_b);
}
