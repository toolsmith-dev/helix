use helix_core::source_control::remote::{
    list_git_branches, parse_azure_issue_scope, parse_azure_repo_path, parse_github_repo_path,
    parse_remote_url,
};
use helix_core::source_control::SourceControlProviderKind;

#[test]
fn parses_github_https_and_ssh_remotes() {
    let https = parse_remote_url("https://github.com/octocat/hello-world.git", None)
        .expect("should parse github https");
    assert_eq!(https.provider, SourceControlProviderKind::Github);
    assert_eq!(https.host, "github.com");
    assert_eq!(https.repo_path, "octocat/hello-world");
    assert_eq!(https.issue_scope, "octocat/hello-world");

    let ssh = parse_remote_url("git@github.com:octocat/hello-world.git", None)
        .expect("should parse github ssh");
    assert_eq!(ssh.provider, SourceControlProviderKind::Github);
    assert_eq!(ssh.host, "github.com");
    assert_eq!(ssh.repo_path, "octocat/hello-world");

    let ghe = parse_remote_url("https://acme.ghe.com/team/service", None)
        .expect("should parse ghe.com");
    assert_eq!(ghe.provider, SourceControlProviderKind::Github);
    assert_eq!(ghe.host, "acme.ghe.com");
    assert_eq!(ghe.repo_path, "team/service");

    let custom_ghe = parse_remote_url(
        "git@git.corp.internal:platform/core.git",
        Some(SourceControlProviderKind::Github),
    )
    .expect("should parse hinted custom GHE");
    assert_eq!(custom_ghe.provider, SourceControlProviderKind::Github);
    assert_eq!(custom_ghe.host, "git.corp.internal");
    assert_eq!(custom_ghe.repo_path, "platform/core");
}

#[test]
fn parses_azure_devops_https_ssh_legacy_and_self_hosted_remotes() {
    let https = parse_remote_url(
        "https://dev.azure.com/myorg/My%20Project/_git/my-repo",
        None,
    )
    .expect("should parse ADO https");
    assert_eq!(https.provider, SourceControlProviderKind::AzureDevops);
    assert_eq!(https.host, "dev.azure.com");
    assert_eq!(https.repo_path, "myorg/My Project/my-repo");
    assert_eq!(https.issue_scope, "myorg/My Project");

    let ssh = parse_remote_url("git@ssh.dev.azure.com:v3/myorg/My%20Project/my-repo", None)
        .expect("should parse ADO ssh");
    assert_eq!(ssh.provider, SourceControlProviderKind::AzureDevops);
    assert_eq!(ssh.host, "dev.azure.com");
    assert_eq!(ssh.repo_path, "myorg/My Project/my-repo");
    assert_eq!(ssh.issue_scope, "myorg/My Project");

    let shorthand = parse_remote_url("https://dev.azure.com/myorg/_git/solo-repo", None)
        .expect("should parse ADO shorthand");
    assert_eq!(shorthand.repo_path, "myorg/solo-repo/solo-repo");
    assert_eq!(shorthand.issue_scope, "myorg/solo-repo");

    let legacy = parse_remote_url(
        "https://contoso.visualstudio.com/DefaultCollection/WebApp/_git/api",
        None,
    )
    .expect("should parse legacy visualstudio.com");
    assert_eq!(legacy.provider, SourceControlProviderKind::AzureDevops);
    assert_eq!(legacy.host, "dev.azure.com");
    assert_eq!(legacy.repo_path, "contoso/WebApp/api");
    assert_eq!(legacy.issue_scope, "contoso/WebApp");

    let self_hosted = parse_remote_url(
        "https://ado.corp.local/DefaultCollection/Payments/_git/ledger",
        None,
    )
    .expect("should parse self-hosted ADO Server");
    assert_eq!(self_hosted.provider, SourceControlProviderKind::AzureDevops);
    assert_eq!(self_hosted.host, "ado.corp.local");
    assert_eq!(self_hosted.repo_path, "DefaultCollection/Payments/ledger");
    assert_eq!(self_hosted.issue_scope, "DefaultCollection/Payments");
}

#[test]
fn parses_repo_path_and_issue_scope_helpers() {
    assert_eq!(
        parse_github_repo_path("octocat/hello.git"),
        Some(("octocat".to_string(), "hello".to_string()))
    );
    assert_eq!(parse_github_repo_path("invalid"), None);

    let coords = parse_azure_repo_path("dev.azure.com", "myorg/My Project/my-repo")
        .expect("should parse ADO coords");
    assert_eq!(coords.organization, "myorg");
    assert_eq!(coords.project, "My Project");
    assert_eq!(coords.repository, "my-repo");
    assert_eq!(coords.org_base_url(), "https://dev.azure.com/myorg");

    let (org_base, org, proj) =
        parse_azure_issue_scope("dev.azure.com", "myorg/My Project").expect("should parse scope");
    assert_eq!(org_base, "https://dev.azure.com/myorg");
    assert_eq!(org, "myorg");
    assert_eq!(proj, "My Project");

    // Legacy *.visualstudio.com + URL-encoded spaces (shorthand, DefaultCollection, 2-segment)
    let vs_shorthand = parse_remote_url(
        "https://timmysoft.visualstudio.com/_git/Test%20Helix%20Integrations",
        None,
    )
    .expect("should parse visualstudio.com shorthand with spaces");
    assert_eq!(vs_shorthand.provider, SourceControlProviderKind::AzureDevops);
    assert_eq!(vs_shorthand.host, "dev.azure.com");
    assert_eq!(
        vs_shorthand.repo_path,
        "timmysoft/Test Helix Integrations/Test Helix Integrations"
    );
    assert_eq!(
        vs_shorthand.issue_scope,
        "timmysoft/Test Helix Integrations"
    );

    let vs_coords_1 =
        parse_azure_repo_path("timmysoft.visualstudio.com", "_git/Test%20Helix%20Integrations")
            .expect("should parse 1-segment visualstudio.com shorthand");
    assert_eq!(vs_coords_1.organization, "timmysoft");
    assert_eq!(vs_coords_1.project, "Test Helix Integrations");
    assert_eq!(vs_coords_1.repository, "Test Helix Integrations");
    assert_eq!(vs_coords_1.org_base_url(), "https://timmysoft.visualstudio.com");

    let vs_coords_dc = parse_azure_repo_path(
        "timmysoft.visualstudio.com",
        "DefaultCollection/Test%20Helix%20Integrations/_git/Test%20Helix%20Integrations",
    )
    .expect("should parse DefaultCollection visualstudio.com path");
    assert_eq!(vs_coords_dc.organization, "timmysoft");
    assert_eq!(vs_coords_dc.project, "Test Helix Integrations");
    assert_eq!(vs_coords_dc.repository, "Test Helix Integrations");
}

#[test]
fn lists_local_git_branches_with_current_branch_first() {
    let tmp = std::env::temp_dir().join(format!("helix-branches-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();
    let dir = tmp.to_string_lossy().to_string();

    let run_git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            status.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&status.stderr)
        );
    };

    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    std::fs::write(tmp.join("README.md"), "hello").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "init"]);
    run_git(&["checkout", "-b", "feat/pr-branches"]);

    let res = list_git_branches(&dir);
    assert_eq!(res.current_branch.as_deref(), Some("feat/pr-branches"));
    assert_eq!(res.branches.first().map(String::as_str), Some("feat/pr-branches"));
    assert!(res.branches.contains(&"main".to_string()));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn checkout_branch_worktree_reuses_ff_updates_and_handles_fork_pr_ref() {
    use helix_core::source_control::remote::checkout_branch_worktree;

    let tmp = std::env::temp_dir().join(format!("helix-wt-test-{}", uuid::Uuid::new_v4()));
    let bare_dir = tmp.join("origin.git");
    let seed_dir = tmp.join("seed");
    let clone_dir = tmp.join("clone");
    std::fs::create_dir_all(&bare_dir).unwrap();
    std::fs::create_dir_all(&seed_dir).unwrap();

    let run_git = |dir: &std::path::Path, args: &[&str]| -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git -C {:?} {:?} failed: {}",
            dir,
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    run_git(&bare_dir, &["init", "--bare", "-b", "main"]);
    run_git(&seed_dir, &["init", "-b", "main"]);
    run_git(&seed_dir, &["config", "user.email", "test@example.com"]);
    run_git(&seed_dir, &["config", "user.name", "Test"]);
    run_git(
        &seed_dir,
        &["remote", "add", "origin", &bare_dir.to_string_lossy()],
    );
    std::fs::write(seed_dir.join("README.md"), "v1").unwrap();
    run_git(&seed_dir, &["add", "."]);
    run_git(&seed_dir, &["commit", "-m", "initial"]);
    run_git(&seed_dir, &["push", "-u", "origin", "main"]);

    // Create a PR branch and push it
    run_git(&seed_dir, &["checkout", "-b", "feat/demo"]);
    std::fs::write(seed_dir.join("feature.txt"), "commit-1").unwrap();
    run_git(&seed_dir, &["add", "."]);
    run_git(&seed_dir, &["commit", "-m", "feature commit 1"]);
    run_git(&seed_dir, &["push", "-u", "origin", "feat/demo"]);

    // Clone into working repo
    let clone_out = std::process::Command::new("git")
        .args([
            "clone",
            &bare_dir.to_string_lossy(),
            &clone_dir.to_string_lossy(),
        ])
        .output()
        .expect("git clone");
    assert!(clone_out.status.success());

    let clone_str = clone_dir.to_string_lossy().to_string();

    // 1. Initial checkout creates worktree on pr-42-feat-demo
    let (wt_path, branch) = checkout_branch_worktree(&clone_str, "feat/demo", 42).unwrap();
    assert_eq!(branch, "pr-42-feat-demo");
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&wt_path).join("feature.txt")).unwrap(),
        "commit-1"
    );

    // 2. Push commit-2 to origin/feat/demo; calling checkout again must fast-forward clean worktree
    // and return the actual worktree branch (pr-42-feat-demo, NOT raw feat/demo).
    std::fs::write(seed_dir.join("feature.txt"), "commit-2").unwrap();
    run_git(&seed_dir, &["add", "."]);
    run_git(&seed_dir, &["commit", "-m", "feature commit 2"]);
    run_git(&seed_dir, &["push", "origin", "feat/demo"]);

    let (wt_path2, branch2) = checkout_branch_worktree(&clone_str, "feat/demo", 42).unwrap();
    assert_eq!(wt_path2, wt_path);
    assert_eq!(branch2, "pr-42-feat-demo");
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&wt_path2).join("feature.txt")).unwrap(),
        "commit-2"
    );

    // 3. Dirty existing worktree must NOT be clobbered or fail on re-checkout
    std::fs::write(std::path::Path::new(&wt_path2).join("feature.txt"), "local-wip").unwrap();
    let (_, branch3) = checkout_branch_worktree(&clone_str, "feat/demo", 42).unwrap();
    assert_eq!(branch3, "pr-42-feat-demo");
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&wt_path2).join("feature.txt")).unwrap(),
        "local-wip"
    );

    // 4. Fork PR fallback: branch does not exist on origin, only refs/pull/99/head does
    run_git(&seed_dir, &["checkout", "-b", "fork-only-branch", "main"]);
    std::fs::write(seed_dir.join("fork.txt"), "from-fork").unwrap();
    run_git(&seed_dir, &["add", "."]);
    run_git(&seed_dir, &["commit", "-m", "fork commit"]);
    run_git(
        &seed_dir,
        &["push", "origin", "HEAD:refs/pull/99/head"],
    );

    let (fork_wt, fork_branch) =
        checkout_branch_worktree(&clone_str, "fork-only-branch", 99).unwrap();
    assert_eq!(fork_branch, "pr-99-fork-only-branch");
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&fork_wt).join("fork.txt")).unwrap(),
        "from-fork"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}
