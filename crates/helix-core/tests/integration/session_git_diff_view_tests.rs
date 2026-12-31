use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use helix_core::db::{init_memory_db, Db};
use helix_core::models::{Project, Session};
use helix_core::service::{
    self, AcpSessionManager, SessionGitDiffScope, SessionGitDiffView,
};
use helix_core::source_control::{upsert_project_source_control, SourceControlProviderKind};
use uuid::Uuid;

struct TempDirGuard(PathBuf);

fn temp_root() -> PathBuf {
    ["TMPDIR", "TMP", "TEMP"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = temp_root().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .expect("git command failed");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_repo(dir: &Path, default_branch: &str) {
    run_git(dir, &["init", "-q", "-b", default_branch]);
    run_git(dir, &["config", "user.name", "Helix Test"]);
    run_git(dir, &["config", "user.email", "test@helix.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
}

fn write_file(dir: &Path, rel_path: &str, content: &str) {
    let full = dir.join(rel_path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(full, content).unwrap();
}

fn mark_executable(dir: &Path, rel_path: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let full = dir.join(rel_path);
        let mut permissions = fs::metadata(&full).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&full, permissions).unwrap();
    }
    #[cfg(not(unix))]
    {
        // Git for Windows ignores working-tree exec bits (`core.fileMode=false`), so record
        // the mode change in the index instead.
        run_git(dir, &["update-index", "--chmod=+x", rel_path]);
    }
}

fn commit_all(dir: &Path, message: &str) -> String {
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-q", "-m", message]);
    run_git(dir, &["rev-parse", "HEAD"])
}

async fn create_project_and_session(
    db: &Db,
    working_dir: &Path,
    title: &str,
) -> (Project, Session) {
    let project = service::create_project(
        db,
        "Diff Proj".to_string(),
        String::new(),
        String::new(),
        working_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(db, Some(project.id.clone()), title.to_string(), None)
        .await
        .unwrap();
    (project, session)
}

fn file_in<'a>(view: &'a SessionGitDiffView, path: &str) -> Option<&'a service::FileChangeEntry> {
    view.files.iter().find(|entry| entry.path == path)
}

#[tokio::test]
async fn branch_diff_includes_committed_uncommitted_untracked_and_ignores_new_base_commits() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-branch-diff");
    init_repo(tmp.path(), "main");

    write_file(tmp.path(), ".gitignore", "ignored.log\n");
    write_file(tmp.path(), "src/app.ts", "line1\nline2\n");
    write_file(tmp.path(), "keep.txt", "keep\n");
    write_file(tmp.path(), "old name.txt", "alpha\nbeta\ngamma\ndelta\n");
    write_file(tmp.path(), "delete-me.txt", "bye\n");
    let initial_sha = commit_all(tmp.path(), "initial");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/worktree-diff"]);
    write_file(tmp.path(), "src/app.ts", "line1\nline2\nline3\n");
    write_file(tmp.path(), "feature.txt", "feature file\n");
    run_git(tmp.path(), &["mv", "old name.txt", "new name.txt"]);
    write_file(
        tmp.path(),
        "new name.txt",
        "alpha\nbeta\ngamma\ndelta\nepsilon\n",
    );
    run_git(tmp.path(), &["rm", "-q", "delete-me.txt"]);
    write_file(tmp.path(), "assets/logo.bin", "PNG\0\0binary");
    commit_all(tmp.path(), "feature work");

    // Advance main after the branch point: these changes must not appear in the branch diff.
    run_git(tmp.path(), &["checkout", "-q", "main"]);
    write_file(tmp.path(), "main-only.txt", "unrelated main change\n");
    commit_all(tmp.path(), "main moves on");
    run_git(tmp.path(), &["checkout", "-q", "feat/worktree-diff"]);

    // Uncommitted working-tree changes (staged, unstaged, untracked, ignored, binary, oversized).
    write_file(tmp.path(), "src/app.ts", "line1\nline2\nline3\nline4\n");
    fs::remove_file(tmp.path().join("keep.txt")).unwrap();
    write_file(tmp.path(), "staged-new.txt", "staged\n");
    run_git(tmp.path(), &["add", "staged-new.txt"]);
    write_file(tmp.path(), "notes with spaces.md", "notes\n");
    write_file(tmp.path(), "docs/untracked file.txt", "docs\n");
    fs::write(tmp.path().join("blob.dat"), b"BIN\0DATA").unwrap();
    fs::write(tmp.path().join("large.log"), "x".repeat(256 * 1024 + 64)).unwrap();
    write_file(tmp.path(), "ignored.log", "ignored\n");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Branch diff").await;

    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert!(!view.has_worktree);
    assert_eq!(view.branch.as_deref(), Some("feat/worktree-diff"));
    assert_eq!(view.base_branch.as_deref(), Some("main"));
    assert_eq!(view.merge_base.as_deref(), Some(initial_sha.as_str()));

    let app = file_in(&view, "src/app.ts").expect("app.ts in branch diff");
    assert_eq!(app.status, "modified");
    assert_eq!(app.added, 2);
    assert_eq!(app.removed, 0);
    assert!(app.diff.contains("+line3"), "diff was {}", app.diff);
    assert!(app.diff.contains("+line4"), "diff was {}", app.diff);

    let feature = file_in(&view, "feature.txt").expect("committed feature file");
    assert_eq!(feature.status, "added");
    assert_eq!(feature.added, 1);

    let renamed = file_in(&view, "new name.txt").expect("renamed file");
    assert_eq!(renamed.status, "renamed");
    assert_eq!(renamed.added, 1);
    assert_eq!(renamed.removed, 0);
    assert!(renamed.diff.contains("+epsilon"));

    let deleted = file_in(&view, "delete-me.txt").expect("committed deletion");
    assert_eq!(deleted.status, "deleted");
    assert_eq!(deleted.removed, 1);
    assert!(deleted.diff.contains("-bye"));

    let deleted_keep = file_in(&view, "keep.txt").expect("uncommitted deletion");
    assert_eq!(deleted_keep.status, "deleted");
    assert_eq!(deleted_keep.removed, 1);

    let staged = file_in(&view, "staged-new.txt").expect("staged new file");
    assert_eq!(staged.status, "added");
    assert_eq!(staged.added, 1);

    let untracked_spaces =
        file_in(&view, "notes with spaces.md").expect("untracked file with spaces");
    assert_eq!(untracked_spaces.status, "added");

    let untracked_docs =
        file_in(&view, "docs/untracked file.txt").expect("untracked nested file with spaces");
    assert_eq!(untracked_docs.status, "added");

    let committed_binary = file_in(&view, "assets/logo.bin").expect("committed binary file");
    assert_eq!(committed_binary.status, "added");
    assert_eq!(committed_binary.diff, "");
    assert_eq!(
        committed_binary.diff_omitted_reason.as_deref(),
        Some("Binary file")
    );

    let untracked_binary = file_in(&view, "blob.dat").expect("untracked binary file");
    assert_eq!(untracked_binary.status, "added");
    assert_eq!(untracked_binary.diff, "");
    assert_eq!(
        untracked_binary.diff_omitted_reason.as_deref(),
        Some("Binary file")
    );

    let oversized = file_in(&view, "large.log").expect("oversized untracked file");
    assert_eq!(oversized.status, "added");
    assert_eq!(oversized.diff, "");
    assert_eq!(
        oversized.diff_omitted_reason.as_deref(),
        Some("File too large")
    );

    assert!(file_in(&view, "main-only.txt").is_none());
    assert!(file_in(&view, "ignored.log").is_none());

    // Working-tree-only scope keeps branch/base metadata for the UI toggle but excludes
    // changes already committed on the branch.
    let working_view = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("workingTree".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(working_view.scope, SessionGitDiffScope::WorkingTree);
    assert_eq!(working_view.branch.as_deref(), Some("feat/worktree-diff"));
    assert_eq!(working_view.base_branch.as_deref(), Some("main"));
    assert_eq!(
        working_view.merge_base.as_deref(),
        Some(initial_sha.as_str())
    );
    let app_working = file_in(&working_view, "src/app.ts").expect("uncommitted app.ts change");
    assert_eq!(app_working.added, 1);
    assert_eq!(app_working.removed, 0);
    assert!(file_in(&working_view, "keep.txt").is_some());
    assert!(file_in(&working_view, "staged-new.txt").is_some());
    assert!(file_in(&working_view, "notes with spaces.md").is_some());
    assert!(file_in(&working_view, "blob.dat").is_some());
    assert!(file_in(&working_view, "feature.txt").is_none());
    assert!(file_in(&working_view, "new name.txt").is_none());
    assert!(file_in(&working_view, "delete-me.txt").is_none());
    assert!(file_in(&working_view, "assets/logo.bin").is_none());

    let explicit_branch = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("branch".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(explicit_branch.scope, SessionGitDiffScope::Branch);
    assert_eq!(explicit_branch.files.len(), view.files.len());

    assert!(
        service::get_session_git_diff_view(&db, &acp, session.id, Some("bogus".to_string()))
            .await
            .is_err()
    );

    // Silence unused project warning while keeping the binding handy for clarity.
    assert_eq!(project.id, session.project_id.unwrap());
}

#[tokio::test]
async fn source_control_default_branch_binding_is_used_as_branch_base() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-base-binding-diff");
    init_repo(tmp.path(), "main");

    write_file(tmp.path(), "README.md", "base\n");
    commit_all(tmp.path(), "initial");

    run_git(tmp.path(), &["checkout", "-q", "-b", "develop"]);
    write_file(tmp.path(), "develop-only.txt", "develop\n");
    let develop_sha = commit_all(tmp.path(), "develop work");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feature/from-develop"]);
    write_file(tmp.path(), "feature.txt", "feature\n");
    commit_all(tmp.path(), "feature work");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Binding diff").await;
    upsert_project_source_control(
        &db,
        &project.id,
        SourceControlProviderKind::Github,
        "github.com",
        "owner/repo",
        "all",
        "develop",
        false,
        true,
    )
    .await
    .unwrap();

    let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.branch.as_deref(), Some("feature/from-develop"));
    assert_eq!(view.base_branch.as_deref(), Some("develop"));
    assert_eq!(view.merge_base.as_deref(), Some(develop_sha.as_str()));
    // Compared against develop (merge-base), not main: develop-only work is excluded.
    assert!(file_in(&view, "feature.txt").is_some());
    assert!(file_in(&view, "develop-only.txt").is_none());
    assert!(file_in(&view, "README.md").is_none());
}

#[tokio::test]
async fn worktree_session_auto_scope_includes_committed_branch_changes() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-worktree-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "README.md", "base\n");
    let initial_sha = commit_all(tmp.path(), "initial");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Worktree diff").await;
    let session = service::create_or_reuse_session_worktree(&db, &acp, session.id, None)
        .await
        .unwrap();
    let worktree_path = PathBuf::from(session.worktree_path.clone().expect("worktree path"));
    let worktree_branch = session.worktree_branch.clone().expect("worktree branch");
    assert_ne!(worktree_branch, "main");

    // Committed work on the worktree branch.
    fs::write(
        worktree_path.join("README.md"),
        "base\ncommitted change\n",
    )
    .unwrap();
    commit_all(&worktree_path, "committed in worktree");

    // Uncommitted + untracked work on top.
    fs::write(
        worktree_path.join("README.md"),
        "base\ncommitted change\nuncommitted\n",
    )
    .unwrap();
    write_file(&worktree_path, "untracked.txt", "untracked\n");

    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert!(view.has_worktree);
    assert_eq!(view.branch.as_deref(), Some(worktree_branch.as_str()));
    assert_eq!(view.base_branch.as_deref(), Some("main"));
    assert_eq!(view.merge_base.as_deref(), Some(initial_sha.as_str()));

    let readme = file_in(&view, "README.md").expect("README committed + uncommitted changes");
    assert_eq!(readme.status, "modified");
    assert_eq!(readme.added, 2);
    assert_eq!(readme.removed, 0);
    assert!(readme.diff.contains("+committed change"));
    assert!(readme.diff.contains("+uncommitted"));
    let untracked = file_in(&view, "untracked.txt").expect("untracked file");
    assert_eq!(untracked.status, "added");

    let working_view = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("workingTree".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(working_view.scope, SessionGitDiffScope::WorkingTree);
    assert!(working_view.has_worktree);
    let readme_working = file_in(&working_view, "README.md").expect("uncommitted README change");
    assert_eq!(readme_working.added, 1);
    assert_eq!(readme_working.removed, 0);
    assert!(readme_working.diff.contains("+uncommitted"));
    assert!(file_in(&working_view, "untracked.txt").is_some());

    // The main checkout must remain untouched by worktree-only commits.
    assert_eq!(run_git(tmp.path(), &["rev-parse", "HEAD"]), initial_sha);
    assert_eq!(project.id, session.project_id.unwrap());
}

#[tokio::test]
async fn session_on_default_branch_uses_working_tree_diff() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-main-branch-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "README.md", "base\n");
    commit_all(tmp.path(), "initial");

    let (_project, session) = create_project_and_session(&db, tmp.path(), "Main diff").await;

    write_file(tmp.path(), "README.md", "base\nwip\n");
    write_file(tmp.path(), "untracked.txt", "untracked\n");

    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::WorkingTree);
    assert_eq!(view.branch.as_deref(), Some("main"));
    assert_eq!(view.base_branch, None);
    assert_eq!(view.merge_base, None);
    assert!(file_in(&view, "README.md").is_some());
    assert!(file_in(&view, "untracked.txt").is_some());

    commit_all(tmp.path(), "commit on main");
    let clean_view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert_eq!(clean_view.scope, SessionGitDiffScope::WorkingTree);
    assert!(clean_view.files.is_empty());
}

#[tokio::test]
async fn detached_head_unborn_and_non_git_dirs_fall_back_gracefully() {
    // Detached HEAD: no branch name, so branch diff is unavailable; working tree still works.
    let detached = TempDirGuard::new("helix-detached-diff");
    init_repo(detached.path(), "main");
    write_file(detached.path(), "README.md", "base\n");
    let head = commit_all(detached.path(), "initial");
    run_git(detached.path(), &["checkout", "-q", "--detach", &head]);
    write_file(detached.path(), "README.md", "base\nchanged\n");
    write_file(detached.path(), "untracked.txt", "untracked\n");

    let detached_view = service::get_directory_git_diff_view(
        &detached.path_str(),
        SessionGitDiffScope::Auto,
        None,
        false,
        true,
    );
    assert_eq!(detached_view.scope, SessionGitDiffScope::WorkingTree);
    assert_eq!(detached_view.branch, None);
    assert_eq!(detached_view.base_branch, None);
    assert_eq!(detached_view.merge_base, None);
    assert!(file_in(&detached_view, "README.md").is_some());
    assert!(file_in(&detached_view, "untracked.txt").is_some());

    // Unborn HEAD: staged and untracked files are reported as additions without errors.
    let unborn = TempDirGuard::new("helix-unborn-diff");
    init_repo(unborn.path(), "main");
    write_file(unborn.path(), "staged.txt", "staged\n");
    run_git(unborn.path(), &["add", "staged.txt"]);
    write_file(unborn.path(), "untracked.txt", "untracked\n");

    let unborn_view = service::get_directory_git_diff_view(
        &unborn.path_str(),
        SessionGitDiffScope::Auto,
        None,
        false,
        true,
    );
    assert_eq!(unborn_view.scope, SessionGitDiffScope::WorkingTree);
    assert_eq!(unborn_view.branch.as_deref(), Some("main"));
    assert_eq!(unborn_view.base_branch, None);
    assert_eq!(unborn_view.merge_base, None);
    let staged = file_in(&unborn_view, "staged.txt").expect("staged file in unborn repo");
    assert_eq!(staged.status, "added");
    assert_eq!(staged.added, 1);
    let untracked = file_in(&unborn_view, "untracked.txt").expect("untracked file in unborn repo");
    assert_eq!(untracked.status, "added");

    // Non-git directory: empty working-tree view, no error.
    let plain = TempDirGuard::new("helix-nongit-diff");
    write_file(plain.path(), "file.txt", "hello\n");
    let plain_view = service::get_directory_git_diff_view(
        &plain.path_str(),
        SessionGitDiffScope::Branch,
        Some("main"),
        false,
        true,
    );
    assert_eq!(plain_view.scope, SessionGitDiffScope::WorkingTree);
    assert!(plain_view.files.is_empty());
    assert_eq!(plain_view.branch, None);
    assert_eq!(plain_view.base_branch, None);
    assert!(!plain_view.is_git);
}

#[test]
fn diff_scope_parsing_and_serialization_roundtrip() {
    assert_eq!(
        SessionGitDiffScope::parse(None).unwrap(),
        SessionGitDiffScope::Auto
    );
    assert_eq!(
        SessionGitDiffScope::parse(Some("")).unwrap(),
        SessionGitDiffScope::Auto
    );
    assert_eq!(
        SessionGitDiffScope::parse(Some("branch")).unwrap(),
        SessionGitDiffScope::Branch
    );
    assert_eq!(
        SessionGitDiffScope::parse(Some("working_tree")).unwrap(),
        SessionGitDiffScope::WorkingTree
    );
    assert_eq!(
        SessionGitDiffScope::parse(Some("workingTree")).unwrap(),
        SessionGitDiffScope::WorkingTree
    );
    assert!(SessionGitDiffScope::parse(Some("bogus")).is_err());
    assert_eq!(
        serde_json::to_string(&SessionGitDiffScope::WorkingTree).unwrap(),
        "\"workingTree\""
    );

    let view = SessionGitDiffView {
        scope: SessionGitDiffScope::Branch,
        branch: Some("feat/x".to_string()),
        base_branch: Some("main".to_string()),
        merge_base: Some("abc123".to_string()),
        has_worktree: true,
        is_git: true,
        file_meta: std::collections::BTreeMap::new(),
        worktrees: Vec::new(),
        files: Vec::new(),
    };
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["scope"], "branch");
    assert_eq!(json["branch"], "feat/x");
    assert_eq!(json["baseBranch"], "main");
    assert_eq!(json["mergeBase"], "abc123");
    assert_eq!(json["hasWorktree"], true);
    assert_eq!(json["isGit"], true);
    assert_eq!(json["files"], serde_json::json!([]));
    assert!(json.get("fileMeta").is_none());

    let mut meta_view = view.clone();
    meta_view.file_meta.insert(
        "new name.txt".to_string(),
        service::SessionGitFileMeta {
            old_path: Some("old name.txt".to_string()),
            committed: true,
            uncommitted: false,
        },
    );
    let meta_json = serde_json::to_value(&meta_view).unwrap();
    assert_eq!(
        meta_json["fileMeta"]["new name.txt"]["oldPath"],
        "old name.txt"
    );
    assert_eq!(meta_json["fileMeta"]["new name.txt"]["committed"], true);
    assert_eq!(meta_json["fileMeta"]["new name.txt"]["uncommitted"], false);
}

#[tokio::test]
async fn content_identical_rename_empty_files_and_mode_only_changes_are_reported() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-rename-empty-mode-diff");
    init_repo(tmp.path(), "main");

    write_file(tmp.path(), "old name.txt", "alpha\nbeta\ngamma\ndelta\n");
    write_file(tmp.path(), "mode.sh", "#!/bin/sh\necho mode\n");
    write_file(tmp.path(), "mode-uncommitted.sh", "#!/bin/sh\necho uncommitted\n");
    commit_all(tmp.path(), "base");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/meta-changes"]);
    run_git(tmp.path(), &["mv", "old name.txt", "new name.txt"]);
    write_file(tmp.path(), "empty-added.txt", "");
    mark_executable(tmp.path(), "mode.sh");
    commit_all(tmp.path(), "rename, empty files and mode change");

    write_file(tmp.path(), "empty-untracked.txt", "");
    mark_executable(tmp.path(), "mode-uncommitted.sh");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Meta diff").await;
    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.base_branch.as_deref(), Some("main"));

    let renamed = file_in(&view, "new name.txt").expect("content-identical rename");
    assert_eq!(renamed.status, "renamed");
    assert_eq!(renamed.added, 0);
    assert_eq!(renamed.removed, 0);
    assert_eq!(renamed.diff, "");
    assert!(renamed.diff_omitted_reason.is_none());
    let renamed_meta = view
        .file_meta
        .get("new name.txt")
        .expect("rename metadata");
    assert_eq!(renamed_meta.old_path.as_deref(), Some("old name.txt"));
    assert!(renamed_meta.committed);
    assert!(!renamed_meta.uncommitted);

    let empty_added = file_in(&view, "empty-added.txt").expect("empty committed add");
    assert_eq!(empty_added.status, "added");
    assert_eq!(empty_added.added, 0);
    assert_eq!(empty_added.removed, 0);
    assert_eq!(empty_added.diff, "");
    let empty_added_meta = view.file_meta.get("empty-added.txt").unwrap();
    assert!(empty_added_meta.committed);
    assert!(!empty_added_meta.uncommitted);

    let mode_only = file_in(&view, "mode.sh").expect("committed mode-only change");
    assert_eq!(mode_only.status, "modified");
    assert_eq!(mode_only.added, 0);
    assert_eq!(mode_only.removed, 0);
    assert_eq!(mode_only.diff, "");
    let mode_meta = view.file_meta.get("mode.sh").unwrap();
    assert!(mode_meta.committed);
    assert!(!mode_meta.uncommitted);

    let empty_untracked =
        file_in(&view, "empty-untracked.txt").expect("empty untracked add");
    assert_eq!(empty_untracked.status, "added");
    assert_eq!(empty_untracked.diff, "");
    let empty_untracked_meta = view.file_meta.get("empty-untracked.txt").unwrap();
    assert!(!empty_untracked_meta.committed);
    assert!(empty_untracked_meta.uncommitted);

    let mode_uncommitted =
        file_in(&view, "mode-uncommitted.sh").expect("uncommitted mode-only change");
    assert_eq!(mode_uncommitted.status, "modified");
    assert_eq!(mode_uncommitted.diff, "");
    let mode_uncommitted_meta = view.file_meta.get("mode-uncommitted.sh").unwrap();
    assert!(!mode_uncommitted_meta.committed);
    assert!(mode_uncommitted_meta.uncommitted);

    // Working-tree scope keeps base metadata but excludes committed-only entries.
    let working_view = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("workingTree".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(working_view.scope, SessionGitDiffScope::WorkingTree);
    assert!(file_in(&working_view, "new name.txt").is_none());
    assert!(file_in(&working_view, "empty-added.txt").is_none());
    assert!(file_in(&working_view, "mode.sh").is_none());
    assert!(file_in(&working_view, "empty-untracked.txt").is_some());
    let wt_mode = file_in(&working_view, "mode-uncommitted.sh").expect("uncommitted mode change");
    assert!(!working_view.file_meta.get("mode-uncommitted.sh").unwrap().committed);
    assert!(working_view.file_meta.get("mode-uncommitted.sh").unwrap().uncommitted);
    assert_eq!(wt_mode.status, "modified");
    assert_eq!(project.id, session.project_id.unwrap());
}

#[tokio::test]
async fn empty_deleted_files_are_reported_committed_and_uncommitted() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-empty-deleted-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "empty-committed-delete.txt", "");
    write_file(tmp.path(), "empty-working-delete.txt", "");
    write_file(tmp.path(), "base.txt", "base\n");
    commit_all(tmp.path(), "base");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/empty-deletes"]);
    run_git(tmp.path(), &["rm", "-q", "empty-committed-delete.txt"]);
    commit_all(tmp.path(), "delete empty file");
    fs::remove_file(tmp.path().join("empty-working-delete.txt")).unwrap();

    let (project, session) = create_project_and_session(&db, tmp.path(), "Empty delete diff").await;
    let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.base_branch.as_deref(), Some("main"));

    let committed = file_in(&view, "empty-committed-delete.txt")
        .expect("committed empty deletion");
    assert_eq!(committed.status, "deleted");
    assert_eq!(committed.added, 0);
    assert_eq!(committed.removed, 0);
    assert_eq!(committed.diff, "");
    let committed_meta = view.file_meta.get("empty-committed-delete.txt").unwrap();
    assert!(committed_meta.committed);
    assert!(!committed_meta.uncommitted);

    let uncommitted = file_in(&view, "empty-working-delete.txt")
        .expect("uncommitted empty deletion");
    assert_eq!(uncommitted.status, "deleted");
    assert_eq!(uncommitted.diff, "");
    let uncommitted_meta = view.file_meta.get("empty-working-delete.txt").unwrap();
    assert!(!uncommitted_meta.committed);
    assert!(uncommitted_meta.uncommitted);
    assert_eq!(project.id, session.project_id.unwrap());
}

#[tokio::test]
async fn git_rm_cached_with_untracked_file_at_same_path_is_not_reported_deleted() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-rm-cached-untracked-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "f.txt", "hello\n");
    write_file(tmp.path(), "base.txt", "base\n");
    commit_all(tmp.path(), "base");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/rm-cached"]);
    run_git(tmp.path(), &["rm", "-q", "--cached", "f.txt"]);
    // f.txt is still on disk as an untracked file.

    let (_project, session) = create_project_and_session(&db, tmp.path(), "rm cached diff").await;
    let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    let entry = file_in(&view, "f.txt").expect("f.txt should remain visible");
    assert_eq!(entry.status, "modified");
    assert_ne!(entry.status, "deleted");
    assert_eq!(entry.diff, "");
    assert!(entry.diff_omitted_reason.is_none());
    let meta = view.file_meta.get("f.txt").unwrap();
    assert!(!meta.committed);
    assert!(meta.uncommitted);
}

#[tokio::test]
async fn stale_local_main_does_not_leak_upstream_commits_into_branch_diff() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-stale-local-main-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "base.txt", "base\n");
    let base_sha = commit_all(tmp.path(), "base");

    // Advance a temporary branch, then expose that commit as origin/main while local main
    // remains stale at base_sha (common unpulled clone scenario).
    run_git(tmp.path(), &["checkout", "-q", "-b", "temp-upstream"]);
    write_file(tmp.path(), "upstream.txt", "upstream commit\n");
    let upstream_sha = commit_all(tmp.path(), "upstream work");
    run_git(tmp.path(), &["checkout", "-q", "main"]);
    run_git(tmp.path(), &["reset", "--hard", &base_sha]);
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/origin/main", &upstream_sha],
    );
    run_git(
        tmp.path(),
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/from-origin", &upstream_sha]);
    write_file(tmp.path(), "feature.txt", "feature work\n");
    let feature_sha = commit_all(tmp.path(), "feature work");
    assert_ne!(feature_sha, upstream_sha);

    let (_project, session) = create_project_and_session(&db, tmp.path(), "Stale main diff").await;
    let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.branch.as_deref(), Some("feat/from-origin"));
    assert_eq!(view.base_branch.as_deref(), Some("main"));
    assert_eq!(view.merge_base.as_deref(), Some(upstream_sha.as_str()));
    assert!(file_in(&view, "feature.txt").is_some());
    assert!(file_in(&view, "upstream.txt").is_none());
    assert!(file_in(&view, "base.txt").is_none());
}

#[tokio::test]
async fn full_ref_binding_and_override_also_select_newer_origin_merge_base() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-full-ref-binding-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "base.txt", "base\n");
    let base_sha = commit_all(tmp.path(), "base");

    // Local main is stale; origin/main has an extra upstream commit that must be excluded.
    run_git(tmp.path(), &["checkout", "-q", "-b", "temp-upstream"]);
    write_file(tmp.path(), "upstream.txt", "upstream commit\n");
    let upstream_sha = commit_all(tmp.path(), "upstream work");
    run_git(tmp.path(), &["checkout", "-q", "main"]);
    run_git(tmp.path(), &["reset", "--hard", &base_sha]);
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/origin/main", &upstream_sha],
    );
    run_git(
        tmp.path(),
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );
    run_git(
        tmp.path(),
        &["checkout", "-q", "-b", "feat/from-origin", &upstream_sha],
    );
    write_file(tmp.path(), "feature.txt", "feature work\n");
    commit_all(tmp.path(), "feature work");

    for full_ref in ["refs/heads/main", "refs/remotes/origin/main"] {
        let (project, session) =
            create_project_and_session(&db, tmp.path(), "Full ref binding diff").await;
        upsert_project_source_control(
            &db,
            &project.id,
            SourceControlProviderKind::Github,
            "github.com",
            "owner/repo",
            "all",
            full_ref,
            false,
            true,
        )
        .await
        .unwrap();

        let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
            .await
            .unwrap();
        assert_eq!(view.scope, SessionGitDiffScope::Branch, "binding {full_ref}");
        assert_eq!(view.base_branch.as_deref(), Some("main"), "binding {full_ref}");
        assert_eq!(
            view.merge_base.as_deref(),
            Some(upstream_sha.as_str()),
            "binding {full_ref}"
        );
        assert!(file_in(&view, "feature.txt").is_some(), "binding {full_ref}");
        assert!(file_in(&view, "upstream.txt").is_none(), "binding {full_ref}");
        assert!(file_in(&view, "base.txt").is_none(), "binding {full_ref}");
    }

    // The RPC/Tauri `baseBranch` override accepts full-ref representations too.
    let (_project, session) =
        create_project_and_session(&db, tmp.path(), "Full ref override diff").await;
    let override_view = service::get_session_git_diff_view_with_base(
        &db,
        &acp,
        session.id,
        None,
        Some("refs/heads/main".to_string()),
        true,
    )
    .await
    .unwrap();
    assert_eq!(override_view.base_branch.as_deref(), Some("main"));
    assert_eq!(
        override_view.merge_base.as_deref(),
        Some(upstream_sha.as_str())
    );
    assert!(file_in(&override_view, "feature.txt").is_some());
    assert!(file_in(&override_view, "upstream.txt").is_none());
}

#[tokio::test]
async fn explicit_full_refs_preserve_branch_names_starting_with_origin() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-origin-prefixed-branch-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "base.txt", "base\n");
    commit_all(tmp.path(), "base");

    // C1: local `foo` and remote-tracking `origin/foo` (plus stale remote-tracking
    // `origin/origin/foo` for the local branch literally named `origin/foo`).
    run_git(tmp.path(), &["checkout", "-q", "-b", "temp-c1"]);
    write_file(tmp.path(), "c1-only.txt", "c1\n");
    let c1_sha = commit_all(tmp.path(), "c1");
    run_git(tmp.path(), &["branch", "foo", &c1_sha]);
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/origin/foo", &c1_sha],
    );
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/origin/origin/foo", &c1_sha],
    );
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/upstream/main", &c1_sha],
    );
    run_git(tmp.path(), &["tag", "v1", &c1_sha]);

    // C2: local branch literally named `origin/foo`, which must not be collapsed to `foo`.
    run_git(tmp.path(), &["checkout", "-q", "-b", "temp-c2", &c1_sha]);
    write_file(tmp.path(), "c2-only.txt", "c2\n");
    let c2_sha = commit_all(tmp.path(), "c2");
    run_git(tmp.path(), &["branch", "origin/foo", &c2_sha]);

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/from-origin", &c2_sha]);
    write_file(tmp.path(), "feature.txt", "feature work\n");
    commit_all(tmp.path(), "feature work");

    let binding_cases = [
        // Explicit local branch `origin/foo` (at C2) and its matching remote-tracking
        // counterpart; must resolve C2 and exclude C2-only commits from the diff.
        ("refs/heads/origin/foo", "origin/foo", c2_sha.as_str(), false),
        (
            "refs/remotes/origin/origin/foo",
            "origin/foo",
            c2_sha.as_str(),
            false,
        ),
        // Explicit shorthand `origin/foo` still means remote `origin/foo` + local `foo`.
        ("origin/foo", "foo", c1_sha.as_str(), true),
        // Non-heads/non-origin full refs pass through untouched.
        (
            "refs/remotes/upstream/main",
            "refs/remotes/upstream/main",
            c1_sha.as_str(),
            true,
        ),
        ("refs/tags/v1", "refs/tags/v1", c1_sha.as_str(), true),
    ];

    for (binding, expected_base, expected_merge_base, expect_c2_changes) in binding_cases {
        let (project, session) =
            create_project_and_session(&db, tmp.path(), "Origin-prefixed binding diff").await;
        upsert_project_source_control(
            &db,
            &project.id,
            SourceControlProviderKind::Github,
            "github.com",
            "owner/repo",
            "all",
            binding,
            false,
            true,
        )
        .await
        .unwrap();

        let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
            .await
            .unwrap();
        assert_eq!(view.scope, SessionGitDiffScope::Branch, "binding {binding}");
        assert_eq!(
            view.base_branch.as_deref(),
            Some(expected_base),
            "binding {binding}"
        );
        assert_eq!(
            view.merge_base.as_deref(),
            Some(expected_merge_base),
            "binding {binding}"
        );
        assert!(
            file_in(&view, "feature.txt").is_some(),
            "binding {binding} must include feature work"
        );
        assert_eq!(
            file_in(&view, "c2-only.txt").is_some(),
            expect_c2_changes,
            "binding {binding} c2-only membership"
        );
        assert!(
            file_in(&view, "base.txt").is_none(),
            "binding {binding} must not include base file"
        );
    }

    // The baseBranch override path must preserve the same semantics.
    for override_ref in [
        "refs/heads/origin/foo",
        "refs/remotes/origin/origin/foo",
    ] {
        let (_project, session) =
            create_project_and_session(&db, tmp.path(), "Origin-prefixed override diff").await;
        let view = service::get_session_git_diff_view_with_base(
            &db,
            &acp,
            session.id,
            None,
            Some(override_ref.to_string()),
            true,
        )
        .await
        .unwrap();
        assert_eq!(view.scope, SessionGitDiffScope::Branch, "override {override_ref}");
        assert_eq!(
            view.base_branch.as_deref(),
            Some("origin/foo"),
            "override {override_ref}"
        );
        assert_eq!(
            view.merge_base.as_deref(),
            Some(c2_sha.as_str()),
            "override {override_ref}"
        );
        assert!(file_in(&view, "feature.txt").is_some(), "override {override_ref}");
        assert!(file_in(&view, "c2-only.txt").is_none(), "override {override_ref}");
    }
}

#[tokio::test]
async fn source_control_binding_lagging_remote_ref_uses_newer_origin_merge_base() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-binding-lag-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "base.txt", "base\n");
    let base_sha = commit_all(tmp.path(), "base");
    run_git(tmp.path(), &["branch", "release", &base_sha]);

    // A temporary branch holds the newer origin/release commit; local release stays stale.
    run_git(tmp.path(), &["checkout", "-q", "-b", "temp-release"]);
    write_file(tmp.path(), "release-only.txt", "release commit\n");
    let release_tip = commit_all(tmp.path(), "release work");
    run_git(
        tmp.path(),
        &["update-ref", "refs/remotes/origin/release", &release_tip],
    );

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/from-release", &release_tip]);
    write_file(tmp.path(), "feature.txt", "feature work\n");
    commit_all(tmp.path(), "feature work");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Binding lag diff").await;
    upsert_project_source_control(
        &db,
        &project.id,
        SourceControlProviderKind::Github,
        "github.com",
        "owner/repo",
        "all",
        "release",
        false,
        true,
    )
    .await
    .unwrap();

    let view = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.base_branch.as_deref(), Some("release"));
    assert_eq!(view.merge_base.as_deref(), Some(release_tip.as_str()));
    assert!(file_in(&view, "feature.txt").is_some());
    assert!(file_in(&view, "release-only.txt").is_none());
}

#[test]
fn working_tree_symlinks_render_link_target_instead_of_target_contents() {
    let tmp = TempDirGuard::new("helix-symlink-diff");
    init_repo(tmp.path(), "main");
    write_file(tmp.path(), "target.txt", "SECRET TARGET CONTENT\n");
    commit_all(tmp.path(), "base");

    let link_path = tmp.path().join("link.txt");
    #[cfg(unix)]
    let created = std::os::unix::fs::symlink("target.txt", &link_path).is_ok();
    #[cfg(windows)]
    let created = std::os::windows::fs::symlink_file("target.txt", &link_path).is_ok();
    #[cfg(not(any(unix, windows)))]
    let created = false;
    if !created {
        // Symlink creation can require elevated privileges / Developer Mode on Windows.
        return;
    }

    let view = service::get_directory_git_diff_view(
        &tmp.path_str(),
        SessionGitDiffScope::Auto,
        None,
        false,
        true,
    );
    let entry = file_in(&view, "link.txt").expect("untracked symlink entry");
    assert_eq!(entry.status, "added");
    assert!(entry.diff.contains("+target.txt"), "diff was {}", entry.diff);
    assert!(
        !entry.diff.contains("SECRET TARGET CONTENT"),
        "symlink target contents must not be read: {}",
        entry.diff
    );
}

#[test]
fn legacy_remote_diff_view_is_git_only_when_there_is_positive_evidence() {
    let unknown = service::legacy_remote_session_git_diff_view(
        SessionGitDiffScope::WorkingTree,
        None,
        Vec::new(),
        false,
    );
    assert!(!unknown.is_git);
    assert!(unknown.files.is_empty());

    let branch_only = service::legacy_remote_session_git_diff_view(
        SessionGitDiffScope::WorkingTree,
        Some("main".to_string()),
        Vec::new(),
        false,
    );
    assert!(branch_only.is_git);

    let files_only = service::legacy_remote_session_git_diff_view(
        SessionGitDiffScope::WorkingTree,
        None,
        vec![service::FileChangeEntry {
            path: "src/lib.rs".to_string(),
            status: "modified".to_string(),
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+fn x() {}".to_string(),
            pruned: None,
            diff_omitted_reason: None,
        }],
        false,
    );
    assert!(files_only.is_git);
    assert_eq!(files_only.files.len(), 1);
}

#[tokio::test]
async fn whitespace_only_working_tree_changes_are_hidden_by_default_and_visible_when_disabled() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-whitespace-working-tree-diff");
    init_repo(tmp.path(), "main");

    write_file(tmp.path(), "ws-only.txt", "alpha beta\nline2\n");
    write_file(
        tmp.path(),
        "mixed.txt",
        "a b\nreal\nc d\nkeep1\nkeep2\nkeep3\nkeep4\nreal2\nend\n",
    );
    write_file(tmp.path(), "real.txt", "before\n");
    commit_all(tmp.path(), "base");

    write_file(tmp.path(), "ws-only.txt", "alpha  beta\nline2 \n");
    write_file(
        tmp.path(),
        "mixed.txt",
        "a  b\nreal\nc  d\nkeep1\nkeep2\nkeep3\nkeep4\nreal2_2\nend\n",
    );
    write_file(tmp.path(), "real.txt", "after\n");
    // New/untracked files have no old side and must remain visible.
    write_file(tmp.path(), "untracked.txt", "   \t\n");

    let (project, session) = create_project_and_session(&db, tmp.path(), "Whitespace diff").await;

    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::WorkingTree);
    assert!(
        file_in(&view, "ws-only.txt").is_none(),
        "whitespace-only modified file should be omitted when ignore is on"
    );
    assert!(file_in(&view, "real.txt").is_some());

    let mixed = file_in(&view, "mixed.txt").expect("mixed file real hunk");
    assert_eq!(mixed.added, 1);
    assert_eq!(mixed.removed, 1);
    assert!(
        mixed.diff.contains("@@ -5,5 +5,5 @@"),
        "real hunk header should retain accurate old/new line numbers: {}",
        mixed.diff
    );
    assert!(mixed.diff.contains("-real2"), "diff was {}", mixed.diff);
    assert!(mixed.diff.contains("+real2_2"), "diff was {}", mixed.diff);
    assert!(
        !mixed.diff.contains("a  b") && !mixed.diff.contains("c  d"),
        "whitespace-only changes leaked into mixed diff: {}",
        mixed.diff
    );

    let untracked = file_in(&view, "untracked.txt").expect("new whitespace file stays visible");
    assert_eq!(untracked.status, "added");
    assert_eq!(untracked.added, 1);
    assert_eq!(untracked.removed, 0);
    assert!(untracked.diff.contains("+   \t"), "diff was {}", untracked.diff);

    // Disabling the option reproduces the unfiltered diff (including whitespace-only changes).
    let unfiltered = service::get_session_git_diff_view_with_base(
        &db,
        &acp,
        session.id,
        None,
        None,
        false,
    )
    .await
    .unwrap();
    let ws = file_in(&unfiltered, "ws-only.txt").expect("unfiltered whitespace file");
    assert_eq!(ws.status, "modified");
    assert_eq!(ws.added, 2);
    assert_eq!(ws.removed, 2);
    assert!(ws.diff.contains("-alpha beta"));
    assert!(ws.diff.contains("+alpha  beta"));
    assert!(ws.diff.contains("-line2"));
    assert!(ws.diff.contains("+line2 "));

    let mixed_unfiltered = file_in(&unfiltered, "mixed.txt").unwrap();
    assert!(mixed_unfiltered.diff.contains("-a b"));
    assert!(mixed_unfiltered.diff.contains("+a  b"));
    assert!(mixed_unfiltered.diff.contains("-real2"));
    assert!(mixed_unfiltered.diff.contains("+real2_2"));
    assert!(file_in(&unfiltered, "untracked.txt").is_some());
    assert_eq!(project.id, session.project_id.unwrap());
}

#[tokio::test]
async fn branch_diff_hides_whitespace_only_committed_changes_and_keeps_real_hunks() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-whitespace-branch-diff");
    init_repo(tmp.path(), "main");

    write_file(tmp.path(), "ws-only.txt", "one two\n");
    write_file(
        tmp.path(),
        "mixed.txt",
        "first\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\n",
    );
    let base_sha = commit_all(tmp.path(), "base");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/whitespace"]);
    write_file(tmp.path(), "ws-only.txt", "one   two\n");
    write_file(
        tmp.path(),
        "mixed.txt",
        "first \nsecond\nthird\nfourth\nfifth\nsixth\nseventh_changed\n",
    );
    write_file(tmp.path(), "real.txt", "real\n");
    let head_sha = commit_all(tmp.path(), "whitespace and real changes");

    let (_project, session) =
        create_project_and_session(&db, tmp.path(), "Branch whitespace diff").await;
    let view = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("branch".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(view.scope, SessionGitDiffScope::Branch);
    assert_eq!(view.branch.as_deref(), Some("feat/whitespace"));
    assert_eq!(view.base_branch.as_deref(), Some("main"));
    assert_eq!(view.merge_base.as_deref(), Some(base_sha.as_str()));

    assert!(
        file_in(&view, "ws-only.txt").is_none(),
        "committed whitespace-only change should be omitted when ignore is on"
    );
    let mixed = file_in(&view, "mixed.txt").expect("committed real change retained");
    assert_eq!(mixed.added, 1);
    assert_eq!(mixed.removed, 1);
    assert!(
        mixed.diff.contains("@@ -4,4 +4,4 @@"),
        "hunk header should be adjusted for the removed whitespace-only line: {}",
        mixed.diff
    );
    assert!(mixed.diff.contains("-seventh"), "diff was {}", mixed.diff);
    assert!(mixed.diff.contains("+seventh_changed"), "diff was {}", mixed.diff);
    assert!(
        !mixed.diff.contains("first "),
        "whitespace-only line change leaked: {}",
        mixed.diff
    );
    let real = file_in(&view, "real.txt").expect("added file");
    assert_eq!(real.status, "added");
    assert_eq!(run_git(tmp.path(), &["rev-parse", "HEAD"]), head_sha);

    // Working-tree scope shows no changes because everything is committed.
    let working_view = service::get_session_git_diff_view(
        &db,
        &acp,
        session.id.clone(),
        Some("workingTree".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(working_view.scope, SessionGitDiffScope::WorkingTree);
    assert!(working_view.files.is_empty());

    // Disabling the option includes the committed whitespace-only modification.
    let unfiltered = service::get_session_git_diff_view_with_base(
        &db,
        &acp,
        session.id,
        Some("branch".to_string()),
        None,
        false,
    )
    .await
    .unwrap();
    let ws = file_in(&unfiltered, "ws-only.txt").expect("whitespace diff visible when disabled");
    assert_eq!(ws.status, "modified");
    assert_eq!(ws.added, 1);
    assert_eq!(ws.removed, 1);
    assert!(ws.diff.contains("-one two"));
    assert!(ws.diff.contains("+one   two"));
}

#[tokio::test]
async fn get_session_git_file_diff_loads_large_skipped_file_and_caps_gigantic_files() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-large-file-diff");
    init_repo(tmp.path(), "main");

    let base_lines = (0..6000)
        .map(|i| format!("line-{:05}-abcdefghijklmnopqrstuvwxyz0123456789\n", i))
        .collect::<String>();
    assert!(base_lines.len() > 256 * 1024);
    assert!(base_lines.len() < 5 * 1024 * 1024);
    write_file(tmp.path(), "big.txt", &base_lines);
    commit_all(tmp.path(), "initial");

    run_git(tmp.path(), &["checkout", "-q", "-b", "feat/large-diff"]);
    let updated_lines = format!("{}added-tail-line\n", base_lines);
    write_file(tmp.path(), "big.txt", &updated_lines);
    // Also create a truly gigantic (> 5 MB) untracked file to verify the hard upper bound.
    let huge_content = "z".repeat(5 * 1024 * 1024 + 1024);
    write_file(tmp.path(), "gigantic.log", &huge_content);

    let (_project, session) = create_project_and_session(&db, tmp.path(), "Large diff").await;

    // Default multi-file view skips both oversized files.
    let view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    let skipped = file_in(&view, "big.txt").expect("big.txt listed in view");
    assert_eq!(skipped.diff, "");
    assert_eq!(
        skipped.diff_omitted_reason.as_deref(),
        Some("File too large")
    );
    let skipped_huge = file_in(&view, "gigantic.log").expect("gigantic.log listed in view");
    assert_eq!(
        skipped_huge.diff_omitted_reason.as_deref(),
        Some("File too large")
    );

    // On-demand single-file load returns the diff for big.txt (> 256 KB, < 5 MB).
    let loaded = service::get_session_git_file_diff(
        &db,
        &acp,
        session.id.clone(),
        "big.txt".to_string(),
        Some("branch".to_string()),
        true,
    )
    .await
    .unwrap()
    .expect("big.txt loaded on demand");
    assert_eq!(loaded.path, "big.txt");
    assert_eq!(loaded.status, "modified");
    assert_eq!(loaded.added, 1);
    assert_eq!(loaded.removed, 0);
    assert!(loaded.diff_omitted_reason.is_none());
    assert!(
        loaded.diff.contains("+added-tail-line"),
        "expected added tail line in diff, got len={}",
        loaded.diff.len()
    );

    // Gigantic file (> 5 MB) still respects the safe 5 MB upper bound.
    let huge_loaded = service::get_session_git_file_diff(
        &db,
        &acp,
        session.id,
        "gigantic.log".to_string(),
        Some("branch".to_string()),
        true,
    )
    .await
    .unwrap()
    .expect("gigantic.log entry returned");
    assert_eq!(huge_loaded.diff, "");
    assert_eq!(
        huge_loaded.diff_omitted_reason.as_deref(),
        Some("File too large (> 5 MB)")
    );
}

#[tokio::test]
async fn clean_integration_worktree_reports_dirty_active_task_worktree_scope() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let tmp = TempDirGuard::new("helix-task-worktree-diff");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_repo(&repo, "main");
    write_file(&repo, "src/app.ts", "line1\n");
    commit_all(&repo, "initial");

    let worktrees_dir = tmp.path().join("worktrees");
    fs::create_dir_all(&worktrees_dir).unwrap();
    let integration_wt = worktrees_dir.join("integration");
    let task_wt = worktrees_dir.join("task-fix-1");
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "helix/tw-test",
            integration_wt.to_str().unwrap(),
        ],
    );
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "helix/tw-test-fix-1",
            task_wt.to_str().unwrap(),
            "helix/tw-test",
        ],
    );

    // Integration worktree stays clean; the loop optimizer's task worktree has in-flight edits.
    write_file(&task_wt, "src/app.ts", "line1\nfixer line\n");
    write_file(&task_wt, "src/new.ts", "export const x = 1;\n");

    let (project, session) = create_project_and_session(&db, &repo, "Workflow run").await;
    let now = chrono::Utc::now();
    let now_str = now.to_rfc3339();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(integration_wt.to_string_lossy().to_string())
        .bind("helix/tw-test")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, integration_worktree_path, integration_branch, started_at, completed_at, created_at, updated_at) VALUES (?, ?, NULL, 'Fix loop', 'running', '{}', ?, ?, ?, NULL, ?, ?)",
    )
    .bind("run-task-wt")
    .bind(&session.id)
    .bind(integration_wt.to_string_lossy().to_string())
    .bind("helix/tw-test")
    .bind(&now_str)
    .bind(&now_str)
    .bind(&now_str)
    .execute(&db)
    .await
    .unwrap();
    let worker = service::create_session(
        &db,
        Some(project.id.clone()),
        "Fixer worker".to_string(),
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(task_wt.to_string_lossy().to_string())
        .bind("helix/tw-test-fix-1")
        .bind(&worker.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, status, use_worktree, worker_session_id, worktree_branch, worktree_merged, created_at, updated_at) VALUES (?, ?, ?, ?, 'in_progress', 1, ?, ?, 0, ?, ?)",
    )
    .bind("task-fix-1")
    .bind("run-task-wt")
    .bind("ux_review_loop")
    .bind("UX Review Loop")
    .bind(&worker.id)
    .bind("helix/tw-test-fix-1")
    .bind(&now_str)
    .bind(&now_str)
    .execute(&db)
    .await
    .unwrap();

    let integration_view = service::get_session_git_diff_view(&db, &acp, session.id.clone(), None)
        .await
        .unwrap();
    assert!(
        integration_view.files.is_empty(),
        "integration worktree should be clean, got: {:?}",
        integration_view.files
    );
    assert_eq!(
        integration_view.branch.as_deref(),
        Some("helix/tw-test")
    );
    assert_eq!(
        integration_view.worktrees.len(),
        1,
        "expected one active task worktree scope, got: {:?}",
        integration_view.worktrees
    );
    let scope = &integration_view.worktrees[0];
    assert_eq!(scope.task_id, "task-fix-1");
    assert_eq!(scope.task_key, "ux_review_loop");
    assert_eq!(scope.branch, "helix/tw-test-fix-1");
    assert!(scope.in_progress);
    assert_eq!(scope.changed_files, 2);
    assert_eq!(scope.worker_session_id.as_deref(), Some(worker.id.as_str()));

    // Selecting the task worktree surfaces its real diff.
    let task_view = service::get_session_worktree_git_diff_view_with_base(
        &db,
        &acp,
        session.id.clone(),
        "task-fix-1".to_string(),
        None,
        None,
        true,
    )
    .await
    .unwrap();
    assert_eq!(task_view.branch.as_deref(), Some("helix/tw-test-fix-1"));
    let changed = file_in(&task_view, "src/app.ts").expect("modified file in task worktree diff");
    assert!(changed.diff.contains("+fixer line"), "diff: {}", changed.diff);
    assert!(file_in(&task_view, "src/new.ts").is_some());
    assert_eq!(task_view.worktrees.len(), 1);

    // Working-tree scope resolves against the selected task worktree.
    let task_working_view = service::get_session_worktree_git_diff_view_with_base(
        &db,
        &acp,
        session.id.clone(),
        "task-fix-1".to_string(),
        Some("workingTree".to_string()),
        None,
        true,
    )
    .await
    .unwrap();
    assert_eq!(task_working_view.scope, SessionGitDiffScope::WorkingTree);
    assert_eq!(
        task_working_view.branch.as_deref(),
        Some("helix/tw-test-fix-1")
    );
    assert!(file_in(&task_working_view, "src/app.ts").is_some());

    // Selecting a single-file diff also resolves against the task worktree.
    let task_file = service::get_session_worktree_git_file_diff_with_base(
        &db,
        &acp,
        session.id.clone(),
        "task-fix-1".to_string(),
        "src/app.ts".to_string(),
        Some("workingTree".to_string()),
        None,
        true,
    )
    .await
    .unwrap()
    .expect("task worktree file diff");
    assert!(task_file.diff.contains("+fixer line"));

    // Completed/merged task worktrees are no longer advertised as active scopes.
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_merged = 1 WHERE id = ?")
        .bind("task-fix-1")
        .execute(&db)
        .await
        .unwrap();
    let after_merge = service::get_session_git_diff_view(&db, &acp, session.id, None)
        .await
        .unwrap();
    assert!(
        after_merge.worktrees.is_empty(),
        "completed/merged task worktree must not be listed, got: {:?}",
        after_merge.worktrees
    );
}
