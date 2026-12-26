use std::fs;
use std::process::Command;

use helix_core::git_ai::{
    build_commit_message_prompt, build_pr_draft_prompt, collect_branch_commits_and_diff,
    parse_generated_commit_message, parse_generated_pr_draft,
};
use helix_core::service::FileChangeEntry;

#[test]
fn builds_commit_message_prompt_and_parses_variants() {
    let changes = vec![FileChangeEntry {
        path: "src/auth.rs".to_string(),
        status: "modified".to_string(),
        added: 12,
        removed: 3,
        diff: "@@ -1,3 +1,5 @@\n-old\n+new\n".to_string(),
        pruned: None,
        diff_omitted_reason: None,
    }];

    let prompt = build_commit_message_prompt(&changes, None);
    assert!(prompt.contains("src/auth.rs (modified, +12 -3)"));
    assert!(prompt.contains("+new"));
    assert!(prompt.contains("Conventional Commits"));

    assert_eq!(
        parse_generated_commit_message(r#"{"message": "feat(auth): validate refresh token"}"#)
            .unwrap(),
        "feat(auth): validate refresh token"
    );
    assert_eq!(
        parse_generated_commit_message("```json\n{\"commitMessage\": \"fix: handle empty diff\"}\n```")
            .unwrap(),
        "fix: handle empty diff"
    );
    assert_eq!(
        parse_generated_commit_message("refactor(api): simplify retry loop").unwrap(),
        "refactor(api): simplify retry loop"
    );
    assert!(parse_generated_commit_message("   ").is_err());
}

#[test]
fn builds_pr_draft_prompt_and_parses_variants() {
    let commits = vec![
        "abc1234 feat(gitlab): add MR provider".to_string(),
        "def5678 test(gitlab): add mock API coverage".to_string(),
    ];
    let prompt = build_pr_draft_prompt(
        "feat/gitlab",
        "main",
        &commits,
        " 2 files changed, 120 insertions(+)",
        "+pub struct GitLabClient",
    );
    assert!(prompt.contains("Source branch: feat/gitlab"));
    assert!(prompt.contains("Target branch: main"));
    assert!(prompt.contains("abc1234 feat(gitlab): add MR provider"));
    assert!(prompt.contains("+pub struct GitLabClient"));

    let (title, body) = parse_generated_pr_draft(
        r###"{"title": "Add GitLab source control provider", "body": "## Summary\n- Support MRs and Issues"}"###,
    )
    .unwrap();
    assert_eq!(title, "Add GitLab source control provider");
    assert_eq!(body, "## Summary\n- Support MRs and Issues");

    let (fb_title, fb_body) =
        parse_generated_pr_draft("Title: Improve diff review\n\n## Summary\n- Faster rendering")
            .unwrap();
    assert_eq!(fb_title, "Improve diff review");
    assert_eq!(fb_body, "## Summary\n- Faster rendering");

    assert!(parse_generated_pr_draft("   ").is_err());
}

#[test]
fn collects_branch_commits_and_diff_from_git_repo() {
    let dir = std::env::temp_dir().join(format!("helix-git-ai-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    let run = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@helix.dev"]);
    run(&["config", "user.name", "Helix Test"]);

    fs::write(dir.join("README.md"), "# Helix\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "chore: initial commit"]);

    run(&["checkout", "-b", "feat/ai-commit"]);
    fs::write(dir.join("README.md"), "# Helix\n\nAI commit generation\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "feat: document AI commit generation"]);

    let (commits, stat, diff) =
        collect_branch_commits_and_diff(&dir.to_string_lossy(), "main", "feat/ai-commit");
    assert_eq!(commits.len(), 1);
    assert!(commits[0].contains("feat: document AI commit generation"));
    assert!(stat.contains("README.md"));
    assert!(diff.contains("+AI commit generation"));

    let _ = fs::remove_dir_all(&dir);
}
