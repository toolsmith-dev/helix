use std::path::{Path, PathBuf};

use super::git_cmd;

/// Outcome of a guarded automatic worktree cleanup attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SafeWorktreeCleanupOutcome {
    /// Worktree directory was removed and git metadata pruned.
    Removed { branch_deleted: bool },
    /// Skipped because the worktree has uncommitted or untracked changes.
    SkippedDirty,
    /// Skipped because the worktree branch has commits not merged into the target repo `HEAD`.
    SkippedUnmerged,
    /// Skipped because the worktree branch has local commits not pushed to its remote/upstream.
    SkippedUnpushed,
    /// Skipped because the target path resolves to the main repository itself.
    SkippedMainRepo,
    /// Worktree directory did not exist on disk (metadata was still pruned).
    NotFound { branch_deleted: bool },
}

/// Outcome of attempting to transparently re-attach a cleaned-up worktree on session resume.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeReattachOutcome {
    /// Existing worktree directory is already present on disk.
    AlreadyPresent { worktree_path: String },
    /// Worktree directory was re-created on the existing branch via `git worktree add <path> <branch>`.
    Reattached { worktree_path: String, branch: String },
    /// Branch no longer exists in git (e.g. merged & deleted) or cannot be attached; fall back to project dir.
    FallbackToProjectDir { project_dir: String },
}

/// Returns `true` if `worktree_path` does not exist or has no uncommitted/untracked changes.
pub fn is_worktree_clean(worktree_path: &str) -> bool {
    let trimmed = worktree_path.trim();
    if trimmed.is_empty() {
        return true;
    }
    let path = Path::new(trimmed);
    if !path.exists() {
        return true;
    }
    git_cmd(trimmed)
        .args(["status", "--porcelain"])
        .output()
        .map(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim().is_empty())
        .unwrap_or(false)
}

/// Best-effort non-destructive fetch of the primary remote (e.g. `origin`) so
/// remote default branch refs (`origin/main`, `origin/master`, `origin/HEAD`) reflect
/// externally merged PRs even when local `HEAD` has not been pulled yet.
pub fn fetch_remote_default_refs(repo_dir: &str) {
    let repo = repo_dir.trim();
    if repo.is_empty() || !Path::new(repo).exists() {
        return;
    }
    let remotes_out = match git_cmd(repo).args(["remote"]).output() {
        Ok(out) if out.status.success() => out,
        _ => return,
    };
    let remotes_str = String::from_utf8_lossy(&remotes_out.stdout);
    let remotes: Vec<&str> = remotes_str
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let Some(remote) = remotes
        .iter()
        .copied()
        .find(|r| *r == "origin")
        .or_else(|| remotes.first().copied())
    else {
        return;
    };

    let _ = git_cmd(repo)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(["fetch", "--prune", "--no-tags", remote])
        .output();
}

fn rev_parse_quiet(repo: &str, rev: &str) -> Option<String> {
    let out = git_cmd(repo)
        .args(["rev-parse", "--verify", "--quiet", rev])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

fn resolve_merge_target_refs(repo: &str) -> Vec<String> {
    let mut candidates: Vec<String> = vec!["HEAD".to_string()];

    // Check origin/HEAD symbolic ref first (most accurate remote default branch).
    if let Ok(out) = git_cmd(repo)
        .args(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
        .output()
    {
        if out.status.success() {
            let sym = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !sym.is_empty() {
                candidates.push(sym);
            }
        }
    }

    // Also check common remote default branch names if present.
    for fallback in ["refs/remotes/origin/main", "refs/remotes/origin/master"] {
        if rev_parse_quiet(repo, fallback).is_some() {
            candidates.push(fallback.to_string());
        }
    }

    let mut seen_shas = std::collections::HashSet::new();
    let mut unique_refs = Vec::new();
    for r in candidates {
        if let Some(sha) = rev_parse_quiet(repo, &r) {
            if seen_shas.insert(sha) {
                unique_refs.push(r);
            }
        }
    }
    unique_refs
}

fn is_branch_merged_into_ref(repo: &str, br: &str, target: &str) -> bool {
    // 1. Regular or fast-forward merge: branch tip is an ancestor of target.
    let is_ancestor = git_cmd(repo)
        .args(["merge-base", "--is-ancestor", br, target])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false);
    if is_ancestor {
        return true;
    }

    // 2. Rebase merge: every commit on `br` has an equivalent patch already in `target`.
    if let Ok(cherry_out) = git_cmd(repo).args(["cherry", target, br]).output() {
        if cherry_out.status.success() {
            let stdout = String::from_utf8_lossy(&cherry_out.stdout);
            let lines: Vec<&str> = stdout
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            if !lines.is_empty() && lines.iter().all(|l| l.starts_with("- ")) {
                return true;
            }
        }
    }

    // 3. Squash merge detection:
    //    (a) Verify branch actually changed the tree relative to merge-base.
    //    (b) Synthesize a dangling squash commit via `git commit-tree` and check `git cherry`.
    //    (c) Fallback: `git merge-tree --write-tree target br` producing identical tree to `target^{tree}`.
    let merge_base_out = match git_cmd(repo).args(["merge-base", target, br]).output() {
        Ok(out) if out.status.success() => out,
        _ => return false,
    };
    let merge_base = String::from_utf8_lossy(&merge_base_out.stdout)
        .trim()
        .to_string();
    if merge_base.is_empty() {
        return false;
    }

    // Guard against branches with zero tree diff relative to merge-base.
    let has_tree_diff = git_cmd(repo)
        .args(["diff", "--quiet", &merge_base, br])
        .output()
        .map(|out| !out.status.success())
        .unwrap_or(false);
    if !has_tree_diff {
        return false;
    }

    if let Some(br_tree) = rev_parse_quiet(repo, &format!("{}^{{tree}}", br)) {
        if let Ok(ct_out) = git_cmd(repo)
            .args(["commit-tree", &br_tree, "-p", &merge_base, "-m", "_"])
            .output()
        {
            if ct_out.status.success() {
                let dangling_sha = String::from_utf8_lossy(&ct_out.stdout).trim().to_string();
                if !dangling_sha.is_empty() {
                    if let Ok(cherry_out) =
                        git_cmd(repo).args(["cherry", target, &dangling_sha]).output()
                    {
                        if cherry_out.status.success() {
                            let stdout = String::from_utf8_lossy(&cherry_out.stdout);
                            if stdout.trim_start().starts_with("- ") {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(target_tree) = rev_parse_quiet(repo, &format!("{}^{{tree}}", target)) {
        if let Ok(mt_out) = git_cmd(repo)
            .args(["merge-tree", "--write-tree", target, br])
            .output()
        {
            if mt_out.status.success() {
                let merged_tree = String::from_utf8_lossy(&mt_out.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !merged_tree.is_empty() && merged_tree == target_tree {
                    return true;
                }
            }
        }
    }

    false
}

/// Returns `true` if `branch` is merged into `HEAD` or the remote default branch
/// (via regular merge, fast-forward, rebase merge, or squash merge).
pub fn is_branch_merged_into_target(repo_dir: &str, branch: &str) -> bool {
    let repo = repo_dir.trim();
    let br = branch.trim();
    if repo.is_empty() || br.is_empty() || !Path::new(repo).exists() {
        return false;
    }
    let targets = resolve_merge_target_refs(repo);
    targets
        .iter()
        .any(|target| is_branch_merged_into_ref(repo, br, target))
}

fn rev_list_count(repo: &str, args: &[&str]) -> Option<u64> {
    let mut cmd = git_cmd(repo);
    cmd.arg("rev-list").arg("--count");
    for a in args {
        cmd.arg(a);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<u64>()
        .ok()
}

fn repo_has_any_remote(repo: &str) -> bool {
    git_cmd(repo)
        .args(["remote"])
        .output()
        .map(|out| out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty())
        .unwrap_or(false)
}

fn resolve_remote_merge_target_refs(repo: &str) -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();

    // Check origin/HEAD symbolic ref first (most accurate remote default branch).
    if let Ok(out) = git_cmd(repo)
        .args(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
        .output()
    {
        if out.status.success() {
            let sym = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !sym.is_empty() {
                candidates.push(sym);
            }
        }
    }

    // Also check common remote default branch names if present.
    for fallback in ["refs/remotes/origin/main", "refs/remotes/origin/master"] {
        if rev_parse_quiet(repo, fallback).is_some() {
            candidates.push(fallback.to_string());
        }
    }

    let mut seen_shas = std::collections::HashSet::new();
    let mut unique_refs = Vec::new();
    for r in candidates {
        if let Some(sha) = rev_parse_quiet(repo, &r) {
            if seen_shas.insert(sha) {
                unique_refs.push(r);
            }
        }
    }
    unique_refs
}

fn is_branch_merged_into_remote_default(repo: &str, br: &str) -> bool {
    resolve_remote_merge_target_refs(repo)
        .iter()
        .any(|target| is_branch_merged_into_ref(repo, br, target))
}

/// Returns `true` if `branch` has local commits that have not been pushed to its upstream
/// tracking branch (or, if no upstream exists, not reachable from any remote / merge target).
pub fn has_unpushed_commits(repo_dir: &str, branch: &str) -> bool {
    let repo = repo_dir.trim();
    let br = branch.trim();
    if repo.is_empty() || br.is_empty() || !Path::new(repo).exists() {
        return false;
    }
    // Verify the local branch exists before checking its commits.
    if rev_parse_quiet(repo, &format!("refs/heads/{}", br)).is_none() {
        return false;
    }

    // 1. Check explicit upstream tracking ref (`<branch>@{upstream}`) or `refs/remotes/origin/<branch>`.
    let upstream_ref = git_cmd(repo)
        .args([
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            &format!("{}@{{upstream}}", br),
        ])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let candidate = format!("refs/remotes/origin/{}", br);
            rev_parse_quiet(repo, &candidate).map(|_| candidate)
        });

    if let Some(upstream) = upstream_ref {
        let range = format!("{}..{}", upstream, br);
        let ahead = rev_list_count(repo, &[&range]).unwrap_or(0);
        if ahead == 0 {
            return false;
        }
        // If those commits were already merged into the remote default branch, they are not unpushed.
        return !is_branch_merged_into_remote_default(repo, br);
    }

    // 2. No upstream tracking branch: if already merged into target (HEAD or remote default), safe.
    if is_branch_merged_into_target(repo, br) {
        return false;
    }

    // 3. If the repo has remotes, check if the branch has commits not reachable from any remote ref.
    if repo_has_any_remote(repo) {
        return rev_list_count(repo, &[br, "--not", "--remotes"]).unwrap_or(0) > 0;
    }

    // 4. Local-only repo (no remotes): check if the branch has commits ahead of HEAD.
    let range = format!("HEAD..{}", br);
    rev_list_count(repo, &[&range]).unwrap_or(0) > 0
}

/// Sanitizes a branch name into the `.helix-worktrees/<dir>` leaf directory name.
pub fn sanitize_worktree_dir_name(branch_name: &str) -> String {
    branch_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// Checks whether a local branch `refs/heads/<branch>` exists in `repo_dir`.
pub fn local_branch_exists(repo_dir: &str, branch: &str) -> bool {
    let repo = repo_dir.trim();
    let br = branch.trim();
    if repo.is_empty() || br.is_empty() || !Path::new(repo).exists() {
        return false;
    }
    rev_parse_quiet(repo, &format!("refs/heads/{}", br)).is_some()
}

/// Finds the existing worktree path where `branch` is currently checked out, if any.
fn find_checked_out_worktree_for_branch(repo_root: &str, branch: &str) -> Option<String> {
    let out = git_cmd(repo_root)
        .args(["worktree", "list", "--porcelain"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let target_ref = format!("refs/heads/{}", branch);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut current_wt: Option<String> = None;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            current_wt = None;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("worktree ") {
            current_wt = Some(rest.trim().to_string());
        } else if let Some(rest) = trimmed.strip_prefix("branch ") {
            if rest.trim() == target_ref {
                if let Some(wt) = current_wt.as_ref() {
                    if Path::new(wt).exists() {
                        return Some(wt.clone());
                    }
                }
            }
        }
    }
    None
}

/// Transparently re-attaches a cleaned-up worktree directory when resuming a session.
///
/// - If `preferred_worktree_path` already exists on disk, returns `AlreadyPresent`.
/// - If `branch` still exists locally (`refs/heads/<branch>`):
///   - If already checked out in another existing worktree (not the main repo), returns `AlreadyPresent`.
///   - If checked out in the main repo itself, returns `FallbackToProjectDir`.
///   - Otherwise runs `git worktree add <path> <branch>` and returns `Reattached`.
/// - If `branch` no longer exists (e.g., already merged & deleted), returns `FallbackToProjectDir`.
pub fn reattach_or_resolve_worktree(
    repo_dir: &str,
    preferred_worktree_path: Option<&str>,
    branch: &str,
) -> Result<WorktreeReattachOutcome, String> {
    if let Some(existing) = preferred_worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if Path::new(existing).exists() {
            return Ok(WorktreeReattachOutcome::AlreadyPresent {
                worktree_path: existing.to_string(),
            });
        }
    }

    let repo = repo_dir.trim();
    let br = branch.trim();
    if repo.is_empty() || br.is_empty() || !Path::new(repo).exists() {
        return Ok(WorktreeReattachOutcome::FallbackToProjectDir {
            project_dir: repo.to_string(),
        });
    }

    let root_out = match git_cmd(repo).args(["rev-parse", "--show-toplevel"]).output() {
        Ok(out) if out.status.success() => out,
        _ => {
            return Ok(WorktreeReattachOutcome::FallbackToProjectDir {
                project_dir: repo.to_string(),
            });
        }
    };
    let repo_root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();
    if repo_root.is_empty() {
        return Ok(WorktreeReattachOutcome::FallbackToProjectDir {
            project_dir: repo.to_string(),
        });
    }

    // Prune stale worktree admin entries before checking or re-attaching.
    let _ = git_cmd(&repo_root).args(["worktree", "prune"]).output();

    if !local_branch_exists(&repo_root, br) {
        return Ok(WorktreeReattachOutcome::FallbackToProjectDir {
            project_dir: repo.to_string(),
        });
    }

    if let Some(existing_wt) = find_checked_out_worktree_for_branch(&repo_root, br) {
        if paths_refer_to_same_dir(&repo_root, &existing_wt) {
            return Ok(WorktreeReattachOutcome::FallbackToProjectDir {
                project_dir: repo_root,
            });
        }
        return Ok(WorktreeReattachOutcome::AlreadyPresent {
            worktree_path: existing_wt,
        });
    }

    let target_path = if let Some(pref) = preferred_worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        PathBuf::from(pref)
    } else {
        let sanitized = sanitize_worktree_dir_name(br);
        Path::new(&repo_root)
            .join(".helix-worktrees")
            .join(if sanitized.is_empty() { "worktree" } else { &sanitized })
    };

    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create worktree parent directory: {}", e))?;
    }

    let target_str = target_path.to_string_lossy().to_string();
    let add_out = git_cmd(&repo_root)
        .args(["worktree", "add", &target_str, br])
        .output()
        .map_err(|e| format!("Failed to run git worktree add: {}", e))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git worktree add failed for branch '{}'", br)
        } else {
            stderr
        });
    }

    Ok(WorktreeReattachOutcome::Reattached {
        worktree_path: target_str,
        branch: br.to_string(),
    })
}

/// Resolves the main git repository root from a linked worktree path using
/// `git rev-parse --git-common-dir`. Returns `None` if `worktree_path` is not a git directory.
pub fn resolve_main_repo_root_from_worktree(worktree_path: &str) -> Option<String> {
    let trimmed = worktree_path.trim();
    if trimmed.is_empty() || !Path::new(trimmed).exists() {
        return None;
    }
    let out = git_cmd(trimmed)
        .args(["rev-parse", "--git-common-dir"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if raw.is_empty() {
        return None;
    }
    let common_dir = if Path::new(&raw).is_absolute() {
        PathBuf::from(&raw)
    } else {
        Path::new(trimmed).join(&raw)
    };
    let canonical_common = std::fs::canonicalize(&common_dir).unwrap_or(common_dir);
    // For a standard non-bare repo, `--git-common-dir` points to `<repo>/.git`.
    let root = if canonical_common
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(".git"))
    {
        canonical_common.parent()?.to_path_buf()
    } else {
        canonical_common
    };
    Some(root.to_string_lossy().to_string())
}

fn paths_refer_to_same_dir(a: &str, b: &str) -> bool {
    let pa = Path::new(a.trim());
    let pb = Path::new(b.trim());
    match (std::fs::canonicalize(pa), std::fs::canonicalize(pb)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a.trim().eq_ignore_ascii_case(b.trim()),
    }
}

fn try_safe_delete_branch(
    repo_dir: &str,
    branch: Option<&str>,
    allow_force_if_merged: bool,
) -> bool {
    let Some(br) = branch.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    // Never delete the currently checked-out branch in repo_dir.
    if let Ok(head_out) = git_cmd(repo_dir)
        .args(["symbolic-ref", "--short", "--quiet", "HEAD"])
        .output()
    {
        if head_out.status.success() && String::from_utf8_lossy(&head_out.stdout).trim() == br {
            return false;
        }
    }
    // Try `-d` first; if the branch was squash/rebase-merged or merged on remote `origin/main`
    // while local `HEAD` hasn't pulled yet, allow `-D` only when explicitly verified merged.
    if git_cmd(repo_dir)
        .args(["branch", "-d", br])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
    {
        return true;
    }
    if allow_force_if_merged && is_branch_merged_into_target(repo_dir, br) {
        return git_cmd(repo_dir)
            .args(["branch", "-D", br])
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false);
    }
    false
}

/// Removes a git worktree, prunes stale worktree metadata, and optionally safe-deletes
/// its local branch (`git branch -d`, which only succeeds if merged).
pub fn remove_worktree_and_prune(
    repo_dir: &str,
    worktree_path: &str,
    branch: Option<&str>,
    force: bool,
    delete_merged_branch: bool,
) -> Result<bool, String> {
    let repo = repo_dir.trim();
    let wt = worktree_path.trim();
    if repo.is_empty() || wt.is_empty() {
        return Ok(false);
    }
    if paths_refer_to_same_dir(repo, wt) {
        return Err("Refusing to remove the main repository directory as a worktree".to_string());
    }

    let wt_pb = Path::new(wt);
    if wt_pb.exists() {
        let mut cmd = git_cmd(repo);
        cmd.arg("worktree").arg("remove");
        if force {
            cmd.arg("--force");
        }
        cmd.arg(wt);
        let out = cmd
            .output()
            .map_err(|e| format!("Failed to run git worktree remove: {}", e))?;
        if !out.status.success() {
            if force && wt_pb.exists() {
                std::fs::remove_dir_all(wt_pb)
                    .map_err(|e| format!("Failed to remove worktree directory: {}", e))?;
            } else {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    "git worktree remove failed".to_string()
                } else {
                    stderr
                });
            }
        }
    }

    let _ = git_cmd(repo).args(["worktree", "prune"]).output();
    let branch_deleted = if delete_merged_branch {
        try_safe_delete_branch(repo, branch, false)
    } else {
        false
    };
    Ok(branch_deleted)
}

/// Safely cleans up a worktree only if it has no uncommitted changes and (when
/// `require_merged` is `true`) its branch is already merged into `repo_dir`'s `HEAD`.
pub fn cleanup_worktree_if_safe(
    repo_dir: &str,
    worktree_path: &str,
    branch: Option<&str>,
    require_merged: bool,
    delete_merged_branch: bool,
) -> Result<SafeWorktreeCleanupOutcome, String> {
    let repo = repo_dir.trim();
    let wt = worktree_path.trim();
    if repo.is_empty() || wt.is_empty() || !Path::new(repo).exists() {
        return Ok(SafeWorktreeCleanupOutcome::NotFound {
            branch_deleted: false,
        });
    }
    if paths_refer_to_same_dir(repo, wt) {
        return Ok(SafeWorktreeCleanupOutcome::SkippedMainRepo);
    }

    let wt_pb = Path::new(wt);
    if !wt_pb.exists() {
        let _ = git_cmd(repo).args(["worktree", "prune"]).output();
        let branch_deleted = if delete_merged_branch
            && branch
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|b| !require_merged || is_branch_merged_into_target(repo, b))
        {
            try_safe_delete_branch(repo, branch, require_merged)
        } else {
            false
        };
        return Ok(SafeWorktreeCleanupOutcome::NotFound { branch_deleted });
    }

    if !is_worktree_clean(wt) {
        return Ok(SafeWorktreeCleanupOutcome::SkippedDirty);
    }

    if let Some(br) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        if require_merged && !is_branch_merged_into_target(repo, br) {
            return Ok(SafeWorktreeCleanupOutcome::SkippedUnmerged);
        }
        if has_unpushed_commits(repo, br) {
            return Ok(SafeWorktreeCleanupOutcome::SkippedUnpushed);
        }
    }

    // Safe to pass `force = true` now that we verified the worktree is clean and merged,
    // which prevents git worktree lockfiles or Windows quirks from blocking removal.
    let mut branch_deleted = remove_worktree_and_prune(repo, wt, branch, true, delete_merged_branch)?;
    if !branch_deleted && delete_merged_branch && require_merged {
        branch_deleted = try_safe_delete_branch(repo, branch, true);
    }
    Ok(SafeWorktreeCleanupOutcome::Removed { branch_deleted })
}

/// Result of attempting to remove a Rust `target/` build artifact directory from a worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeTargetCleanupOutcome {
    /// `<worktree>/target` was removed.
    Removed { target_path: String },
    /// `<worktree>/target` did not exist or was not a directory.
    NotFound,
    /// Skipped for safety (e.g., symlink, git-tracked files in `target/`, main repo dir, or active session).
    SkippedUnsafe { reason: String },
}

/// Safely removes `<worktree>/target` (Rust build artifact directory) without ever touching
/// source files or uncommitted changes in the worktree.
///
/// Safety invariants:
/// - Refuses if `repo_dir` is provided and refers to the same directory as `worktree_path`.
/// - Verifies `<worktree>/target` exists and is a real directory (not a symlink).
/// - If `worktree_path` is a git worktree/repo, verifies `git ls-files -- target` is empty
///   so committed/tracked files are never deleted.
pub fn cleanup_worktree_target_dir(
    worktree_path: &str,
    repo_dir: Option<&str>,
) -> Result<WorktreeTargetCleanupOutcome, String> {
    let wt = worktree_path.trim();
    if wt.is_empty() {
        return Ok(WorktreeTargetCleanupOutcome::NotFound);
    }
    if let Some(repo) = repo_dir.map(str::trim).filter(|s| !s.is_empty()) {
        if paths_refer_to_same_dir(repo, wt) {
            return Ok(WorktreeTargetCleanupOutcome::SkippedUnsafe {
                reason: "Refusing to clean target/ in the main repository directory".to_string(),
            });
        }
    }

    let wt_path = Path::new(wt);
    if !wt_path.is_dir() {
        return Ok(WorktreeTargetCleanupOutcome::NotFound);
    }

    let target_dir = wt_path.join("target");
    let meta = match std::fs::symlink_metadata(&target_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(WorktreeTargetCleanupOutcome::NotFound);
        }
        Err(e) => {
            return Err(format!(
                "Failed to inspect worktree target directory '{}': {}",
                target_dir.display(),
                e
            ));
        }
    };

    if meta.file_type().is_symlink() {
        return Ok(WorktreeTargetCleanupOutcome::SkippedUnsafe {
            reason: "Refusing to remove symlinked target/ directory".to_string(),
        });
    }
    if !meta.is_dir() {
        return Ok(WorktreeTargetCleanupOutcome::NotFound);
    }

    // If this is a git worktree or repo, ensure `target/` has no tracked files.
    if wt_path.join(".git").exists() {
        if let Ok(out) = git_cmd(wt).args(["ls-files", "--", "target"]).output() {
            if out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty() {
                return Ok(WorktreeTargetCleanupOutcome::SkippedUnsafe {
                    reason: "Refusing to remove target/ because it contains git-tracked files"
                        .to_string(),
                });
            }
        }
    }

    std::fs::remove_dir_all(&target_dir).map_err(|e| {
        format!(
            "Failed to remove worktree target directory '{}': {}",
            target_dir.display(),
            e
        )
    })?;

    Ok(WorktreeTargetCleanupOutcome::Removed {
        target_path: target_dir.to_string_lossy().to_string(),
    })
}
