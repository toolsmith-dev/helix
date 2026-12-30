pub mod container;
pub mod delegate;
pub mod fleet_update;
pub mod git_sync;
pub mod mcp;
pub mod peer;
pub mod project_sync;
pub mod remote_session;
pub mod ssh;
pub mod sync;
pub mod tokens;
pub mod ws_mcp;

pub use container::{
    build_run_args, parse_mapped_port, sanitize_container_name, ActiveWorkerContainer,
    CliContainerRuntime, ContainerLaunchRequest, ContainerProfileConfig, ContainerRuntime,
    StartedContainer, DEFAULT_CONTAINER_PORT, DEFAULT_CONTAINER_RUNTIME,
};
pub use delegate::{
    default_remote_working_dir, delegate_remote_task, delegate_remote_task_with_context,
    delegate_remote_task_with_transports, DelegateRemoteTaskInput, DelegateRemoteTaskResult,
    RemoteDelegationSnapshot, RemoteDelegationTracker, WorkerDelegationContext,
};
pub use fleet_update::{
    check_fleet_updates, check_fleet_updates_with_timing, check_node_eligibility,
    clamp_max_concurrency, run_fleet_update, run_fleet_update_with_timing, FleetNodeStage,
    FleetNodeUpdateOutcome, FleetNodeUpdateStatus, FleetUpdateProgressEvent, FleetUpdateRequest,
    FleetUpdateRunResult, FleetUpdateTargetScope, FleetUpdateTiming, WorkerServerUpdateSummary,
    DEFAULT_FLEET_MAX_CONCURRENCY, FLEET_UPDATE_PROGRESS_EVENT, MAX_FLEET_MAX_CONCURRENCY,
    MIN_FLEET_MAX_CONCURRENCY,
};
pub use mcp::WorkerMcpServer;
pub use git_sync::{
    create_detached_worktree, create_git_bundle, create_git_bundle_bytes, delete_local_ref,
    delete_remote_branch, fetch_git_bundle, fetch_remote_branch, push_ephemeral_branch,
    remove_worktree, resolve_commit_sha, resolve_repo_root, snapshot_working_tree, GitSnapshot,
};
pub use peer::{
    parse_worker_binding_policy, resolve_effective_permission_mode,
    resolve_remote_task_binding_on_worker, resolve_run_working_dir, PeerWorkerManager,
    RemoteSyncSpec, RemoteTaskAccepted, RemoteTaskSpec, WorkerBindingResolvedPayload,
    WorkerResolvedAgent, WorkerResolvedModel, WorkerTaskBindingResolution,
};
pub use remote_session::{
    handoff_session_worker, send_remote_bound_prompt, send_remote_bound_prompt_with_timing,
    CreateSessionWorkerOptions, HandoffSessionWorkerInput, RemoteFollowupTiming, RemotePtyManager,
    ResolvedPeerEndpoint,
};
pub use ssh::{
    allocate_local_loopback_port, build_ssh_launch_args, build_ssh_remote_launch_command,
    build_ssh_tunnel_args, poll_ssh_health, shell_single_quote, CliSshTransport, SshHealthInfo,
    SshTransport, SshTunnelHandle, SshTunnelManager, SshWorkerConfig, DEFAULT_SSH_BINARY,
    DEFAULT_SSH_REMOTE_BINARY, DEFAULT_SSH_REMOTE_PORT,
};
pub use sync::{
    apply_worker_settings_sync_payload, build_worker_settings_sync_payload,
    get_synced_default_agent_preferences, push_settings_to_worker_node,
    sanitize_synced_config_options, WorkerDefaultAgentPreferences, WorkerSettingsSyncOptions,
    WorkerSettingsSyncPayload, WorkerSettingsSyncResult, WorkerSyncedFeatureFlags,
    SYNCED_DEFAULT_AGENT_PREFS_KEY, WORKER_SETTINGS_SYNC_SCHEMA_VERSION,
};
pub use tokens::TaskTokenRegistry;
pub use ws_mcp::WsMcpBridge;
