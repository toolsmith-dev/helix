use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use helix_core::db::init_memory_db;
use helix_core::models::{validate_and_normalize_worktree_base_branch, Project};
use helix_core::secrets::SecretStore;
use helix_core::service::{
    create_project, create_session, create_session_worktree_with_sink, get_project,
    resolve_worktree_base_ref, update_project, update_project_worktree_base_branch,
    AcpSessionManager,
};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("helix-wt-base-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("failed to run git {:?}: {}", args, e));
    assert!(
        out.status.success(),
        "git {:?} in {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        dir,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn configure_git_identity(dir: &Path) {
    git(dir, &["config", "user.email", "test@helix.dev"]);
    git(dir, &["config", "user.name", "Helix Test"]);
}

fn init_bare_remote_with_branch(branch: &str, file_name: &str, content: &str) -> (TempDir, String) {
    let tmp = TempDir::new();
    let bare = tmp.path().join("remote.git");
    std::fs::create_dir_all(&bare).expect("create bare dir");
    git(&bare, &["init", "--bare"]);
    git(&bare, &["symbolic-ref", "HEAD", &format!("refs/heads/{}", branch)]);

    let seed = tmp.path().join("seed");
    std::fs::create_dir_all(&seed).expect("create seed dir");
    git(&seed, &["init", "-b", branch]);
    configure_git_identity(&seed);
    std::fs::write(seed.join(file_name), content).expect("write seed file");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", &format!("init {}", branch)]);
    let sha = git(&seed, &["rev-parse", "HEAD"]);
    git(&seed, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&seed, &["push", "-u", "origin", branch]);

    (tmp, sha)
}

#[tokio::test]
async fn project_worktree_base_branch_persists_normalizes_and_serializes_camel_case() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));

    let created = create_project(
        &db,
        "Base Branch Project".to_string(),
        "desc".to_string(),
        "inst".to_string(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    assert_eq!(created.worktree_base_branch, None);

    let json = serde_json::to_value(&created).expect("serialize project");
    assert!(json["worktreeBaseBranch"].is_null());
    let roundtrip: Project = serde_json::from_value(json).expect("deserialize project");
    assert_eq!(roundtrip.worktree_base_branch, None);

    // Trims surrounding whitespace and persists
    let updated = update_project_worktree_base_branch(
        &db,
        created.id.clone(),
        Some("  develop  ".to_string()),
    )
    .await
    .expect("set worktree_base_branch");
    assert_eq!(updated.worktree_base_branch.as_deref(), Some("develop"));
    assert_eq!(
        get_project(&db, created.id.clone())
            .await
            .expect("get project")
            .worktree_base_branch
            .as_deref(),
        Some("develop")
    );
    let updated_json = serde_json::to_value(&updated).expect("serialize updated");
    assert_eq!(
        updated_json["worktreeBaseBranch"],
        serde_json::json!("develop")
    );

    // Unrelated update_project preserves worktree_base_branch
    let renamed = update_project(
        &db,
        &acp,
        created.id.clone(),
        "Renamed".to_string(),
        "desc".to_string(),
        "inst".to_string(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("rename project");
    assert_eq!(renamed.worktree_base_branch.as_deref(), Some("develop"));

    // Empty / whitespace-only normalizes to None (Auto-detect)
    let cleared = update_project_worktree_base_branch(
        &db,
        created.id.clone(),
        Some("   \t  ".to_string()),
    )
    .await
    .expect("clear worktree_base_branch");
    assert_eq!(cleared.worktree_base_branch, None);
    let cleared_json = serde_json::to_value(&cleared).expect("serialize cleared");
    assert!(cleared_json["worktreeBaseBranch"].is_null());
}

#[tokio::test]
async fn session_worktree_auto_detects_origin_head_develop_even_from_stale_feature_branch() {
    let (tmp, _d1_sha) = init_bare_remote_with_branch("develop", "develop.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    // Clone into main working checkout (sets refs/remotes/origin/HEAD -> refs/remotes/origin/develop)
    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Switch local checkout to a stale feature branch with an unrelated commit
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale feature work\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale feature commit"]);

    // Advance origin/develop via the seed repo so quick-fetch is also exercised
    let seed = tmp.path().join("seed");
    std::fs::write(seed.join("d2.txt"), "latest develop\n").expect("write d2");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "develop commit 2"]);
    let d2_sha = git(&seed, &["rev-parse", "HEAD"]);
    git(&seed, &["push", "origin", "develop"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Develop Auto-Detect".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Test".to_string(), None)
        .await
        .expect("create session");

    let wt_session = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/auto-develop".to_string()),
    )
    .await
    .expect("create session worktree");

    let wt_path = Path::new(wt_session.worktree_path.as_deref().expect("worktree_path"));
    let wt_head = git(wt_path, &["rev-parse", "HEAD"]);
    assert_eq!(wt_head, d2_sha, "worktree should branch from fetched origin/develop");
    assert!(wt_path.join("develop.txt").exists());
    assert!(wt_path.join("d2.txt").exists());
    assert!(
        !wt_path.join("stale.txt").exists(),
        "worktree must not inherit commits from stale local feature branch"
    );
}

#[tokio::test]
async fn session_worktree_uses_explicit_project_worktree_base_branch_and_falls_back_if_missing() {
    let (tmp, main_sha) = init_bare_remote_with_branch("main", "main.txt", "main\n");
    let bare = tmp.path().join("remote.git");

    // Create a separate `release` branch on the remote
    let seed = tmp.path().join("seed");
    git(&seed, &["checkout", "-b", "release"]);
    std::fs::write(seed.join("release.txt"), "release v2\n").expect("write release");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "release commit"]);
    let release_sha = git(&seed, &["rev-parse", "HEAD"]);
    git(&seed, &["push", "origin", "release"]);

    // Clone locally and check out a stale feature branch
    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale commit"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Explicit Base Project".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Configure explicit base branch = "release"
    let project = update_project_worktree_base_branch(
        &db,
        project.id.clone(),
        Some("release".to_string()),
    )
    .await
    .expect("set worktree_base_branch");
    assert_eq!(project.worktree_base_branch.as_deref(), Some("release"));

    let s1 = create_session(&db, Some(project.id.clone()), "Release Task".to_string(), None)
        .await
        .expect("create session 1");
    let wt1 = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        s1.id.clone(),
        Some("helix/from-release".to_string()),
    )
    .await
    .expect("create release worktree");
    let wt1_path = Path::new(wt1.worktree_path.as_deref().expect("wt1 path"));
    assert_eq!(git(wt1_path, &["rev-parse", "HEAD"]), release_sha);
    assert!(wt1_path.join("release.txt").exists());
    assert!(!wt1_path.join("stale.txt").exists());

    // Configure nonexistent branch -> safely falls back to origin/HEAD (origin/main)
    let _ = update_project_worktree_base_branch(
        &db,
        project.id.clone(),
        Some("does-not-exist".to_string()),
    )
    .await
    .expect("set missing worktree_base_branch");

    let s2 = create_session(&db, Some(project.id.clone()), "Fallback Task".to_string(), None)
        .await
        .expect("create session 2");
    let wt2 = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        s2.id.clone(),
        Some("helix/from-fallback".to_string()),
    )
    .await
    .expect("create fallback worktree");
    let wt2_path = Path::new(wt2.worktree_path.as_deref().expect("wt2 path"));
    assert_eq!(git(wt2_path, &["rev-parse", "HEAD"]), main_sha);
    assert!(wt2_path.join("main.txt").exists());
    assert!(!wt2_path.join("stale.txt").exists());
}

#[tokio::test]
async fn session_worktree_falls_back_to_origin_main_and_origin_master_when_origin_head_unset() {
    // Case 1: origin/main with origin/HEAD unset
    let (tmp_main, main_sha) = init_bare_remote_with_branch("main", "main.txt", "main\n");
    let local_main = tmp_main.path().join("local");
    let out = Command::new("git")
        .args([
            "clone",
            tmp_main.path().join("remote.git").to_str().unwrap(),
            local_main.to_str().unwrap(),
        ])
        .output()
        .expect("clone main");
    assert!(out.status.success());
    configure_git_identity(&local_main);
    git(&local_main, &["remote", "set-head", "origin", "-d"]);
    git(&local_main, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_main.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_main, &["add", "."]);
    git(&local_main, &["commit", "-m", "stale"]);

    let resolved_main = resolve_worktree_base_ref(local_main.to_str().unwrap(), None);
    assert_eq!(resolved_main, "origin/main");

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let proj_main = create_project(
        &db,
        "Main Fallback".to_string(),
        String::new(),
        String::new(),
        local_main.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let sess_main = create_session(&db, Some(proj_main.id.clone()), "S".to_string(), None)
        .await
        .expect("create session");
    let wt_main = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        sess_main.id.clone(),
        Some("helix/fallback-main".to_string()),
    )
    .await
    .expect("create worktree");
    assert_eq!(
        git(Path::new(wt_main.worktree_path.as_deref().unwrap()), &["rev-parse", "HEAD"]),
        main_sha
    );

    // Case 2: origin/master with origin/HEAD unset
    let (tmp_master, master_sha) = init_bare_remote_with_branch("master", "master.txt", "master\n");
    let local_master = tmp_master.path().join("local");
    let out2 = Command::new("git")
        .args([
            "clone",
            tmp_master.path().join("remote.git").to_str().unwrap(),
            local_master.to_str().unwrap(),
        ])
        .output()
        .expect("clone master");
    assert!(out2.status.success());
    configure_git_identity(&local_master);
    git(&local_master, &["remote", "set-head", "origin", "-d"]);
    git(&local_master, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_master.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_master, &["add", "."]);
    git(&local_master, &["commit", "-m", "stale"]);

    let resolved_master = resolve_worktree_base_ref(local_master.to_str().unwrap(), None);
    assert_eq!(resolved_master, "origin/master");

    let proj_master = create_project(
        &db,
        "Master Fallback".to_string(),
        String::new(),
        String::new(),
        local_master.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project master");
    let sess_master = create_session(&db, Some(proj_master.id.clone()), "S".to_string(), None)
        .await
        .expect("create session master");
    let wt_master = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        sess_master.id.clone(),
        Some("helix/fallback-master".to_string()),
    )
    .await
    .expect("create worktree master");
    assert_eq!(
        git(Path::new(wt_master.worktree_path.as_deref().unwrap()), &["rev-parse", "HEAD"]),
        master_sha
    );
}

#[tokio::test]
async fn session_worktree_local_only_repo_falls_back_cleanly_to_local_head() {
    let tmp = TempDir::new();
    let repo = tmp.path().join("local-only");
    std::fs::create_dir_all(&repo).expect("mkdir");
    git(&repo, &["init", "-b", "custom-local"]);
    configure_git_identity(&repo);
    std::fs::write(repo.join("local.txt"), "hello local\n").expect("write");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "local init"]);
    let head_sha = git(&repo, &["rev-parse", "HEAD"]);

    assert_eq!(resolve_worktree_base_ref(repo.to_str().unwrap(), None), "HEAD");

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Local Only".to_string(),
        String::new(),
        String::new(),
        repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Local".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/local-branch".to_string()),
    )
    .await
    .expect("create worktree in local-only repo");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(git(wt_path, &["rev-parse", "HEAD"]), head_sha);
    assert!(wt_path.join("local.txt").exists());
}

#[tokio::test]
async fn worktree_base_branch_rejects_flag_injection_and_invalid_git_refs() {
    let db = init_memory_db().await.expect("init db");
    let project = create_project(
        &db,
        "Validation Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Valid values normalize cleanly
    assert_eq!(
        validate_and_normalize_worktree_base_branch(None).unwrap(),
        None
    );
    assert_eq!(
        validate_and_normalize_worktree_base_branch(Some("   ")).unwrap(),
        None
    );
    assert_eq!(
        validate_and_normalize_worktree_base_branch(Some("  origin/release/v2.0  ")).unwrap(),
        Some("origin/release/v2.0".to_string())
    );

    let invalid_inputs = [
        "--upload-pack=evil",
        "-f",
        "-c core.sshCommand=evil",
        "main branch",
        "main\tbranch",
        "main\n--flag",
        "../escape",
        "foo..bar",
        "foo@{0}",
        "foo.lock",
        "origin/foo.lock",
        "/main",
        "main/",
        ".hidden",
        "origin/.hidden",
        "trailing.",
        "a//b",
        "a\\b",
        "a~1",
        "a^1",
        "a:b",
        "a?b",
        "a*b",
        "a[0]",
        "@",
    ];

    for bad in invalid_inputs {
        assert!(
            validate_and_normalize_worktree_base_branch(Some(bad)).is_err(),
            "validator should reject invalid worktree_base_branch '{}'",
            bad
        );
        let res =
            update_project_worktree_base_branch(&db, project.id.clone(), Some(bad.to_string()))
                .await;
        assert!(
            res.is_err(),
            "update_project_worktree_base_branch should reject '{}'",
            bad
        );
    }

    // DB value remains untouched (None) after rejected updates
    assert_eq!(
        get_project(&db, project.id.clone())
            .await
            .expect("get project")
            .worktree_base_branch,
        None
    );
}

#[tokio::test]
async fn resolve_and_create_worktree_defensively_fall_back_on_corrupted_flag_injection_value() {
    let (tmp, main_sha) = init_bare_remote_with_branch("main", "main.txt", "main\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale commit"]);

    // Direct call to resolve_worktree_base_ref with flag-injection string falls back safely to origin/main
    for injected in ["--upload-pack=evil", "-f", "main branch", "../escape"] {
        assert_eq!(
            resolve_worktree_base_ref(local_repo.to_str().unwrap(), Some(injected)),
            "origin/main",
            "resolve_worktree_base_ref must ignore invalid '{}' and fall back to origin/main",
            injected
        );
    }

    // Simulate a corrupted DB row bypassing API validation
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Corrupted DB Row".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    sqlx::query("UPDATE projects SET worktree_base_branch = ? WHERE id = ?")
        .bind("--upload-pack=evil")
        .bind(&project.id)
        .execute(&db)
        .await
        .expect("inject corrupted db row");

    let session = create_session(&db, Some(project.id.clone()), "Defensive".to_string(), None)
        .await
        .expect("create session");
    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/defensive-fallback".to_string()),
    )
    .await
    .expect("worktree creation should fall back safely");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(git(wt_path, &["rev-parse", "HEAD"]), main_sha);
    assert!(wt_path.join("main.txt").exists());
    assert!(!wt_path.join("stale.txt").exists());
}

#[tokio::test]
async fn session_worktree_supports_explicit_remote_slash_branch_ref_end_to_end() {
    let (tmp, _main_sha) = init_bare_remote_with_branch("main", "main.txt", "main\n");
    let bare = tmp.path().join("remote.git");

    // Push a `release` branch on origin
    let seed = tmp.path().join("seed");
    git(&seed, &["checkout", "-b", "release"]);
    std::fs::write(seed.join("release.txt"), "release remote ref\n").expect("write release");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "release commit"]);
    let release_sha = git(&seed, &["rev-parse", "HEAD"]);
    git(&seed, &["push", "origin", "release"]);

    // Clone locally and check out a stale feature branch
    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale commit"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Remote Ref Project".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Configure explicit `<remote>/<branch>` form: "origin/release"
    let updated = update_project_worktree_base_branch(
        &db,
        project.id.clone(),
        Some("origin/release".to_string()),
    )
    .await
    .expect("set origin/release");
    assert_eq!(updated.worktree_base_branch.as_deref(), Some("origin/release"));

    let session = create_session(&db, Some(project.id.clone()), "Origin Release".to_string(), None)
        .await
        .expect("create session");
    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/from-origin-release".to_string()),
    )
    .await
    .expect("create worktree from origin/release");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(git(wt_path, &["rev-parse", "HEAD"]), release_sha);
    assert!(wt_path.join("release.txt").exists());
    assert!(!wt_path.join("stale.txt").exists());
}

#[tokio::test]
async fn session_worktree_fetch_updates_origin_ref_when_clone_fetch_refspec_mismatches() {
    let (tmp, initial_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Narrow the clone's default fetch refspec so `refs/heads/main` no longer maps to
    // `refs/remotes/origin/main`, and unset origin/HEAD to force the tier-3 origin/main path.
    git(
        &local_repo,
        &[
            "config",
            "remote.origin.fetch",
            "+refs/heads/unrelated:refs/remotes/origin/unrelated",
        ],
    );
    git(&local_repo, &["remote", "set-head", "origin", "-d"]);
    assert_eq!(
        git(&local_repo, &["rev-parse", "refs/remotes/origin/main"]),
        initial_sha
    );

    // Switch the local checkout to a stale feature branch with an unrelated commit.
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale commit"]);

    // Advance upstream main via the seed repo.
    let seed = tmp.path().join("seed");
    std::fs::write(seed.join("main2.txt"), "latest main\n").expect("write main2");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "main commit 2"]);
    let new_sha = git(&seed, &["rev-parse", "HEAD"]);
    git(&seed, &["push", "origin", "main"]);
    assert_ne!(new_sha, initial_sha);
    assert_ne!(
        git(&local_repo, &["rev-parse", "refs/remotes/origin/main"]),
        new_sha,
        "remote-tracking ref should be stale before the worktree fetch"
    );

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Mismatched Fetch Refspec".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Mismatch".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/mismatched-refspec".to_string()),
    )
    .await
    .expect("create session worktree");

    assert_eq!(
        git(&local_repo, &["rev-parse", "refs/remotes/origin/main"]),
        new_sha,
        "explicit refspec should update origin/main even with a mismatched fetch config"
    );
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(
        git(wt_path, &["rev-parse", "HEAD"]),
        new_sha,
        "worktree should branch from the fetched upstream commit"
    );
    assert!(wt_path.join("main2.txt").exists());
    assert!(!wt_path.join("stale.txt").exists());
}

#[tokio::test]
async fn session_worktree_failed_base_fetch_emits_console_warning_and_still_creates_worktree() {
    let (tmp, initial_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Unset origin/HEAD so tier 3 uses cached origin/main, then point origin at a
    // nonexistent repository so the fetch fails fast and deterministically.
    git(&local_repo, &["remote", "set-head", "origin", "-d"]);
    let missing_remote = tmp.path().join("missing-remote.git");
    let missing_remote_str = missing_remote.to_string_lossy().replace('\\', "/");
    git(
        &local_repo,
        &["remote", "set-url", "origin", &missing_remote_str],
    );

    // Local checkout is on a stale feature branch; worktree must still use cached origin/main.
    git(&local_repo, &["checkout", "-b", "feature/stale"]);
    std::fs::write(local_repo.join("stale.txt"), "stale\n").expect("write stale");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "stale commit"]);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Failed Base Fetch".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Failed Fetch".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/failed-fetch".to_string()),
    )
    .await
    .expect("worktree creation should succeed from cached ref despite failed fetch");

    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(git(wt_path, &["rev-parse", "HEAD"]), initial_sha);
    assert!(wt_path.join("main.txt").exists());
    assert!(!wt_path.join("stale.txt").exists());

    let logs = acp.session_console_logs.lock().expect("session console logs");
    let entries = logs.get(&session.id).expect("session console entries");
    let base_warnings: Vec<_> = entries
        .iter()
        .filter(|entry| entry.title.as_deref() == Some("worktree:base"))
        .collect();
    assert_eq!(
        base_warnings.len(),
        1,
        "expected exactly one worktree:base console warning: {:?}",
        entries
    );
    assert_eq!(base_warnings[0].source, "stderr");
    assert!(
        base_warnings[0]
            .text
            .contains("Could not fetch origin/main (timed out or failed)"),
        "warning should name the failed fetch: {}",
        base_warnings[0].text
    );
    assert!(
        base_warnings[0].text.contains("cached origin/main")
            && base_warnings[0].text.contains("may be stale"),
        "warning should describe the cached fallback: {}",
        base_warnings[0].text
    );
    assert_eq!(
        entries
            .iter()
            .filter(|entry| entry.text.contains("Could not fetch origin/main"))
            .count(),
        1,
        "console warning should not be duplicated"
    );
}

#[tokio::test]
async fn session_worktree_uses_local_main_when_local_main_is_strictly_ahead_of_origin() {
    let (tmp, origin_main_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Add an unpushed commit on local main (local is strictly ahead of origin/main).
    std::fs::write(local_repo.join("local-only.txt"), "unpushed local fix\n")
        .expect("write local-only file");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "local unpushed fix"]);
    let local_main_sha = git(&local_repo, &["rev-parse", "HEAD"]);
    assert_ne!(local_main_sha, origin_main_sha);
    assert_eq!(git(&local_repo, &["rev-parse", "origin/main"]), origin_main_sha);

    assert_eq!(
        resolve_worktree_base_ref(local_repo.to_str().unwrap(), None),
        "main",
        "ahead local main must win over stale origin/main"
    );

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Local Ahead Project".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Ahead".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/local-ahead".to_string()),
    )
    .await
    .expect("create session worktree");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(
        git(wt_path, &["rev-parse", "HEAD"]),
        local_main_sha,
        "worktree must include local unpushed commits"
    );
    assert!(wt_path.join("local-only.txt").exists());
}

#[tokio::test]
async fn resolve_worktree_base_ref_prefers_origin_when_local_main_is_behind_remote() {
    let (tmp, initial_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Advance origin/main from the seed repo; local main stays behind at initial_sha.
    let seed = tmp.path().join("seed");
    std::fs::write(seed.join("remote-only.txt"), "remote advance\n").expect("write remote file");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "remote advance"]);
    let remote_sha = git(&seed, &["rev-parse", "HEAD"]);
    assert_ne!(remote_sha, initial_sha);
    git(&seed, &["push", "origin", "main"]);
    assert_eq!(git(&local_repo, &["rev-parse", "HEAD"]), initial_sha);

    assert_eq!(
        resolve_worktree_base_ref(local_repo.to_str().unwrap(), None),
        "origin/main",
        "behind local main must keep preferring origin/main"
    );
    assert_eq!(git(&local_repo, &["rev-parse", "origin/main"]), remote_sha);
}

#[tokio::test]
async fn resolve_worktree_base_ref_prefers_origin_when_local_main_diverged_from_remote() {
    let (tmp, initial_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Local main gets its own commit.
    std::fs::write(local_repo.join("local-only.txt"), "local side\n").expect("write local file");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "local side commit"]);
    let local_sha = git(&local_repo, &["rev-parse", "HEAD"]);
    assert_ne!(local_sha, initial_sha);

    // Remote main gets a different commit on the same base.
    let seed = tmp.path().join("seed");
    std::fs::write(seed.join("remote-only.txt"), "remote side\n").expect("write remote file");
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "remote side commit"]);
    let remote_sha = git(&seed, &["rev-parse", "HEAD"]);
    assert_ne!(remote_sha, initial_sha);
    assert_ne!(remote_sha, local_sha);
    git(&seed, &["push", "origin", "main"]);

    assert_eq!(
        resolve_worktree_base_ref(local_repo.to_str().unwrap(), None),
        "origin/main",
        "diverged local main must keep preferring origin/main"
    );
    assert_eq!(git(&local_repo, &["rev-parse", "origin/main"]), remote_sha);
}

#[tokio::test]
async fn explicit_origin_main_base_branch_is_honored_when_local_main_is_ahead() {
    let (tmp, origin_main_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Unpushed local commit on main: local main is strictly ahead of origin/main.
    std::fs::write(local_repo.join("local-only.txt"), "unpushed local fix\n")
        .expect("write local-only file");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "local unpushed fix"]);
    assert_ne!(git(&local_repo, &["rev-parse", "HEAD"]), origin_main_sha);

    assert_eq!(
        resolve_worktree_base_ref(local_repo.to_str().unwrap(), Some("origin/main")),
        "origin/main",
        "explicit remote-prefixed base ref must not be overridden by ahead local branch"
    );

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Explicit Origin Main Project".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    update_project_worktree_base_branch(
        &db,
        project.id.clone(),
        Some("origin/main".to_string()),
    )
    .await
    .expect("set worktree_base_branch");
    let session = create_session(&db, Some(project.id.clone()), "Explicit".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/explicit-origin-main".to_string()),
    )
    .await
    .expect("create session worktree");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(
        git(wt_path, &["rev-parse", "HEAD"]),
        origin_main_sha,
        "explicit origin/main config must base the worktree on origin/main"
    );
    assert!(wt_path.join("main.txt").exists());
    assert!(!wt_path.join("local-only.txt").exists());
}

#[tokio::test]
async fn session_worktree_failed_base_fetch_with_local_main_ahead_branches_from_local_and_warns() {
    let (tmp, origin_main_sha) = init_bare_remote_with_branch("main", "main.txt", "v1\n");
    let bare = tmp.path().join("remote.git");

    let local_repo = tmp.path().join("local");
    let clone_out = Command::new("git")
        .args(["clone", bare.to_str().unwrap(), local_repo.to_str().unwrap()])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success(), "git clone failed");
    configure_git_identity(&local_repo);

    // Force tier 3 to use cached origin/main, then point origin at a nonexistent repo so the
    // fetch fails fast and deterministically.
    git(&local_repo, &["remote", "set-head", "origin", "-d"]);
    let missing_remote = tmp.path().join("missing-remote.git");
    let missing_remote_str = missing_remote.to_string_lossy().replace('\\', "/");
    git(
        &local_repo,
        &["remote", "set-url", "origin", &missing_remote_str],
    );

    std::fs::write(local_repo.join("local-only.txt"), "unpushed local fix\n")
        .expect("write local-only file");
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "local unpushed fix"]);
    let local_main_sha = git(&local_repo, &["rev-parse", "HEAD"]);
    assert_ne!(local_main_sha, origin_main_sha);
    assert_eq!(git(&local_repo, &["rev-parse", "origin/main"]), origin_main_sha);

    assert_eq!(
        resolve_worktree_base_ref(local_repo.to_str().unwrap(), None),
        "main",
        "ahead local branch should still win when fetch fails against cached origin/main"
    );

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let project = create_project(
        &db,
        "Failed Fetch Local Ahead".to_string(),
        String::new(),
        String::new(),
        local_repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(&db, Some(project.id.clone()), "Failed Ahead".to_string(), None)
        .await
        .expect("create session");

    let wt = create_session_worktree_with_sink(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some("helix/failed-fetch-ahead".to_string()),
    )
    .await
    .expect("worktree creation should succeed from local branch despite failed fetch");
    let wt_path = Path::new(wt.worktree_path.as_deref().expect("wt path"));
    assert_eq!(git(wt_path, &["rev-parse", "HEAD"]), local_main_sha);
    assert!(wt_path.join("local-only.txt").exists());

    let logs = acp.session_console_logs.lock().expect("session console logs");
    let entries = logs.get(&session.id).expect("session console entries");
    let base_warnings: Vec<_> = entries
        .iter()
        .filter(|entry| entry.title.as_deref() == Some("worktree:base"))
        .collect();
    assert_eq!(
        base_warnings.len(),
        1,
        "expected exactly one worktree:base console warning: {:?}",
        entries
    );
    assert_eq!(base_warnings[0].source, "stderr");
    assert!(
        base_warnings[0].text.contains(
            "Could not fetch origin/main (timed out or failed); branching from local branch 'main'"
        ),
        "warning should describe the failed fetch and local branch fallback: {}",
        base_warnings[0].text
    );
    assert!(
        !base_warnings[0].text.contains("cached"),
        "warning should not claim a cached remote ref was used: {}",
        base_warnings[0].text
    );
}
