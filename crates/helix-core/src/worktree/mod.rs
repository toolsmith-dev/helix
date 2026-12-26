pub mod checkpoints;
pub mod cleanup;
pub mod config;
pub mod copy;
pub mod hooks;
pub mod storage;

pub use checkpoints::{
    create_and_store_checkpoint, create_git_checkpoint, get_checkpoint,
    list_checkpoints_for_session, preview_checkpoint_restore, preview_git_checkpoint_restore,
    prune_checkpoints_for_sessions, prune_git_checkpoints_for_session, restore_checkpoint,
    restore_git_checkpoint, CheckpointAffectedFile, CheckpointRestorePreview,
    CheckpointRestoreResult, GitCheckpointSnapshot, WorktreeCheckpoint,
    WORKTREE_CHECKPOINT_CREATED_EVENT, WORKTREE_CHECKPOINT_RESTORED_EVENT,
};
pub use cleanup::{
    cleanup_worktree_if_safe, cleanup_worktree_target_dir, fetch_remote_default_refs,
    has_unpushed_commits, is_branch_merged_into_target, is_worktree_clean, local_branch_exists,
    reattach_or_resolve_worktree, remove_worktree_and_prune,
    resolve_main_repo_root_from_worktree, sanitize_worktree_dir_name, SafeWorktreeCleanupOutcome,
    WorktreeReattachOutcome, WorktreeTargetCleanupOutcome,
};
pub use storage::{
    cleanup_merged_worktrees, compute_dir_size_bytes, compute_low_disk_warning,
    detect_host_free_disk_bytes, list_worktree_storage_summary, ProjectWorktreeStorageSummary,
    WorktreeCleanupReport, WorktreeStorageItem, WorktreeStorageSummary,
};
pub use config::{
    compute_hooks_hash, load_worktree_config, parse_helix_yaml, parse_worktreeinclude,
    validate_include_pattern, WorktreeConfig, WorktreeIncludeMatcher, YamlWorktreeSection,
};
pub use copy::{
    apply_worktree_includes, validate_safe_relative_path, WorktreeBlockedPath, WorktreeCopyReport,
};
pub use hooks::{
    emit_worktree_hook_event, get_repo_trust_record, get_repo_trust_status,
    get_worktree_config_status, normalize_repo_root, run_worktree_hooks, set_repo_trust,
    WorktreeConfigStatus, WorktreeHookEvent, WorktreeHookLogLine, WorktreeHookRunResult,
    WorktreeRepoTrustRecord, WORKTREE_HOOK_EVENT,
};

pub(crate) fn git_cmd(dir: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(dir);
    if let Some(enriched_path) = crate::acp::transports::enriched_process_path(None) {
        cmd.env("PATH", enriched_path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}
