use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::Duration;
use helix_core::mcp_proxy::{
    build_internal_mcp_descriptor_with_bearer, STDIO_PROXY_BEARER_ENV,
};
use helix_core::worker::{
    create_detached_worktree, create_git_bundle_bytes, delete_local_ref, delete_remote_branch,
    fetch_git_bundle, fetch_remote_branch, push_ephemeral_branch, remove_worktree,
    resolve_commit_sha, snapshot_working_tree, TaskTokenRegistry,
};
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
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
        .expect("git command failed to spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_test_repo(dir: &Path) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Test User"]);
    run_git(dir, &["config", "user.email", "test@example.com"]);
    fs::write(dir.join("base.txt"), "initial content\n").unwrap();
    run_git(dir, &["add", "base.txt"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[tokio::test]
async fn task_token_registry_mint_verify_scope_expire_and_revoke() {
    let reg = TaskTokenRegistry::new();

    let tok1 = reg.mint("run-1", "task-1", None).await;
    let tok2 = reg.mint("run-1", "task-2", None).await;
    let expired = reg
        .mint("run-1", "task-3", Some(Duration::seconds(-5)))
        .await;

    assert!(reg.verify_for_task(&tok1, "run-1", "task-1").await);
    assert!(!reg.verify_for_task(&tok1, "run-1", "task-2").await);
    assert!(!reg.verify_for_task(&tok1, "run-2", "task-1").await);
    assert!(reg.verify_for_run(&tok1, "run-1").await);
    assert!(!reg.verify_for_run(&tok1, "run-2").await);

    assert!(!reg.verify_for_task(&expired, "run-1", "task-3").await);
    assert!(!reg.verify_for_run(&expired, "run-1").await);

    assert!(reg.revoke(&tok1).await);
    assert!(!reg.verify_for_task(&tok1, "run-1", "task-1").await);
    assert!(!reg.revoke(&tok1).await);

    assert!(reg.verify_for_task(&tok2, "run-1", "task-2").await);
    assert_eq!(reg.revoke_for_task("run-1", "task-2").await, 1);
    assert!(!reg.verify_for_task(&tok2, "run-1", "task-2").await);

    let tok3 = reg.mint("run-9", "task-a", None).await;
    let tok4 = reg.mint("run-9", "task-b", None).await;
    assert_eq!(reg.revoke_for_run("run-9").await, 2);
    assert!(!reg.verify_for_run(&tok3, "run-9").await);
    assert!(!reg.verify_for_run(&tok4, "run-9").await);
}

#[test]
fn git_sync_dirty_snapshot_preserves_working_tree_and_captures_edits() {
    let tmp = TempDirGuard::new("helix-git-snap");
    init_test_repo(tmp.path());
    let dir_str = tmp.path().to_string_lossy().to_string();
    let head_before = resolve_commit_sha(&dir_str, "HEAD").unwrap();

    // Clean repo returns HEAD directly
    let clean_snap = snapshot_working_tree(&dir_str, None).unwrap();
    assert!(!clean_snap.is_ephemeral_snapshot);
    assert_eq!(clean_snap.commit_sha, head_before);
    assert!(clean_snap.snapshot_ref.is_none());

    // Dirty edits: modify tracked file and add untracked file
    fs::write(tmp.path().join("base.txt"), "modified dirty content\n").unwrap();
    fs::write(tmp.path().join("untracked.txt"), "brand new file\n").unwrap();

    let dirty_snap = snapshot_working_tree(&dir_str, None).unwrap();
    assert!(dirty_snap.is_ephemeral_snapshot);
    assert_ne!(dirty_snap.commit_sha, head_before);
    let snap_ref = dirty_snap.snapshot_ref.as_deref().expect("snapshot ref");

    // HEAD and working tree remain completely unchanged
    assert_eq!(resolve_commit_sha(&dir_str, "HEAD").unwrap(), head_before);
    let status = run_git(tmp.path(), &["status", "--porcelain"]);
    assert!(status.contains("base.txt"));
    assert!(status.contains("untracked.txt"));

    // Checking out snapshot in a detached worktree contains both edits
    let wt = create_detached_worktree(&dir_str, "snap-check", &dirty_snap.commit_sha).unwrap();
    assert_eq!(
        fs::read_to_string(wt.join("base.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "modified dirty content\n"
    );
    assert_eq!(
        fs::read_to_string(wt.join("untracked.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "brand new file\n"
    );

    remove_worktree(&dir_str, &wt).unwrap();
    assert!(!wt.exists());
    delete_local_ref(&dir_str, snap_ref).unwrap();
}

#[test]
fn git_sync_bundle_roundtrip_transfers_dirty_snapshot_between_repos() {
    let tmp = TempDirGuard::new("helix-git-bundle");
    let coord_dir = tmp.path().join("coord");
    let peer_dir = tmp.path().join("peer");
    fs::create_dir_all(&coord_dir).unwrap();
    init_test_repo(&coord_dir);

    run_git(
        tmp.path(),
        &[
            "clone",
            &coord_dir.to_string_lossy(),
            &peer_dir.to_string_lossy(),
        ],
    );

    // Dirty edit on coordinator only
    fs::write(coord_dir.join("feature.rs"), "pub fn works() -> bool { true }\n").unwrap();
    let coord_str = coord_dir.to_string_lossy().to_string();
    let peer_str = peer_dir.to_string_lossy().to_string();

    let snap = snapshot_working_tree(&coord_str, None).unwrap();
    let (sha, bundle_bytes) = create_git_bundle_bytes(&coord_str, &snap.commit_sha).unwrap();
    assert_eq!(sha, snap.commit_sha);
    assert!(!bundle_bytes.is_empty());

    let bundle_file = tmp.path().join("transfer.bundle");
    fs::write(&bundle_file, &bundle_bytes).unwrap();

    let fetched_sha = fetch_git_bundle(&peer_str, &bundle_file, Some(&sha)).unwrap();
    assert_eq!(fetched_sha, sha);

    let wt = create_detached_worktree(&peer_str, "peer-bundle-wt", &fetched_sha).unwrap();
    assert_eq!(
        fs::read_to_string(wt.join("feature.rs"))
            .unwrap()
            .replace("\r\n", "\n"),
        "pub fn works() -> bool { true }\n"
    );

    remove_worktree(&peer_str, &wt).unwrap();
    if let Some(ref_name) = snap.snapshot_ref {
        delete_local_ref(&coord_str, &ref_name).unwrap();
    }
}

#[test]
fn git_sync_fetch_bundle_initializes_empty_non_git_dir_and_creates_worktree() {
    let tmp = TempDirGuard::new("helix-git-bundle-empty");
    let coord_dir = tmp.path().join("coord");
    let empty_workspace = tmp.path().join("workspace");
    let missing_workspace = tmp.path().join("nested").join("workspace");
    fs::create_dir_all(&coord_dir).unwrap();
    fs::create_dir_all(&empty_workspace).unwrap();
    init_test_repo(&coord_dir);

    // Dirty edit on coordinator
    fs::write(coord_dir.join("container_test.txt"), "hello container\n").unwrap();
    let coord_str = coord_dir.to_string_lossy().to_string();

    let snap = snapshot_working_tree(&coord_str, None).unwrap();
    let (sha, bundle_bytes) = create_git_bundle_bytes(&coord_str, &snap.commit_sha).unwrap();
    let bundle_file = tmp.path().join("ephemeral.bundle");
    fs::write(&bundle_file, &bundle_bytes).unwrap();

    // 1. Existing empty non-git directory (matches Dockerfile.worker's /workspace)
    let empty_str = empty_workspace.to_string_lossy().to_string();
    let fetched_sha = fetch_git_bundle(&empty_str, &bundle_file, Some(&sha)).unwrap();
    assert_eq!(fetched_sha, sha);

    let wt = create_detached_worktree(&empty_str, "container-wt", &fetched_sha).unwrap();
    assert_eq!(
        fs::read_to_string(wt.join("base.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "initial content\n"
    );
    assert_eq!(
        fs::read_to_string(wt.join("container_test.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "hello container\n"
    );
    remove_worktree(&empty_str, &wt).unwrap();

    // 2. Not-yet-existing directory is created and initialized automatically
    let missing_str = missing_workspace.to_string_lossy().to_string();
    let fetched_sha2 = fetch_git_bundle(&missing_str, &bundle_file, Some(&sha)).unwrap();
    assert_eq!(fetched_sha2, sha);
    let wt2 = create_detached_worktree(&missing_str, "container-wt-2", &fetched_sha2).unwrap();
    assert_eq!(
        fs::read_to_string(wt2.join("container_test.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "hello container\n"
    );
    remove_worktree(&missing_str, &wt2).unwrap();

    if let Some(ref_name) = snap.snapshot_ref {
        delete_local_ref(&coord_str, &ref_name).unwrap();
    }
}

#[test]
fn git_sync_remote_ephemeral_branch_push_fetch_and_delete() {
    let tmp = TempDirGuard::new("helix-git-remote");
    let bare_dir = tmp.path().join("origin.git");
    let coord_dir = tmp.path().join("coord");
    let peer_dir = tmp.path().join("peer");
    fs::create_dir_all(&bare_dir).unwrap();
    run_git(&bare_dir, &["init", "--bare"]);

    fs::create_dir_all(&coord_dir).unwrap();
    init_test_repo(&coord_dir);
    run_git(
        &coord_dir,
        &["remote", "add", "origin", &bare_dir.to_string_lossy()],
    );
    run_git(&coord_dir, &["push", "-u", "origin", "HEAD"]);

    run_git(
        tmp.path(),
        &[
            "clone",
            &bare_dir.to_string_lossy(),
            &peer_dir.to_string_lossy(),
        ],
    );

    // Dirty edit on coordinator -> snapshot -> push ephemeral branch
    fs::write(coord_dir.join("remote_sync.txt"), "synced via git_remote\n").unwrap();
    let coord_str = coord_dir.to_string_lossy().to_string();
    let peer_str = peer_dir.to_string_lossy().to_string();

    let snap = snapshot_working_tree(&coord_str, None).unwrap();
    let branch = "helix-tw/ephemeral-test";
    let pushed_sha = push_ephemeral_branch(&coord_str, "origin", &snap.commit_sha, branch).unwrap();
    assert_eq!(pushed_sha, snap.commit_sha);

    let fetched_sha = fetch_remote_branch(&peer_str, "origin", branch).unwrap();
    assert_eq!(fetched_sha, pushed_sha);

    let wt = create_detached_worktree(&peer_str, "peer-remote-wt", &fetched_sha).unwrap();
    assert_eq!(
        fs::read_to_string(wt.join("remote_sync.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "synced via git_remote\n"
    );

    remove_worktree(&peer_str, &wt).unwrap();
    delete_remote_branch(&coord_str, "origin", branch).unwrap();
    if let Some(ref_name) = snap.snapshot_ref {
        delete_local_ref(&coord_str, &ref_name).unwrap();
    }
}

#[test]
fn mcp_proxy_descriptor_attaches_bearer_token_for_http_and_stdio() {
    let http_desc = build_internal_mcp_descriptor_with_bearer(
        "helix-teamwork",
        "http://192.168.1.10:7878/api/teamwork/mcp/run/r1/task/t1",
        Some("secret-tok"),
        true,
    );
    assert_eq!(http_desc["type"], "http");
    assert_eq!(http_desc["headers"][0]["name"], "Authorization");
    assert_eq!(http_desc["headers"][0]["value"], "Bearer secret-tok");

    let stdio_desc = build_internal_mcp_descriptor_with_bearer(
        "helix-teamwork",
        "http://192.168.1.10:7878/api/teamwork/mcp/run/r1/task/t1",
        Some("secret-tok"),
        false,
    );
    assert_eq!(stdio_desc["type"], "stdio");
    assert_eq!(stdio_desc["env"][0]["name"], STDIO_PROXY_BEARER_ENV);
    assert_eq!(stdio_desc["env"][0]["value"], "secret-tok");
}
