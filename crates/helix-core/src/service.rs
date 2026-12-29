use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use chrono::Utc;
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{query, query_as};
use tokio::sync::{oneshot, Mutex as TokioMutex};
use uuid::Uuid;

use crate::acp::client::AcpClient;
use crate::acp::protocol::{
    cap_live_tool_command, cap_live_tool_output, cap_live_tool_title, normalize_subagent_status,
    AcpListedSession, AvailableCommand, PermissionOption, PermissionRequestParams, PlanEntry,
    PromptContentBlock, SessionConfigOption, SessionUpdate, SubagentStateSnapshot,
};
use crate::acp::transports::{ServerRequestHandler, StderrCallback, TrafficLogger};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    AgentConnection, ContextTransferMode, ForkSessionResult, HandoffDividerPayload, Message,
    PermissionRule, Project, SecretMetadata, SecretStoreInfo, SecretSummary, Session,
    SessionSearchHit, SessionTagAssignment, Skill, Tag,
};

pub use crate::desktop::screen::{
    screen_get_status, screen_get_ws_url, screen_start, screen_stop,
};

pub struct PendingPermission {
    pub session_id: String,
    pub project_id: Option<String>,
    pub tool_name: String,
    pub event_payload: Value,
    pub created_at: chrono::DateTime<Utc>,
    pub tx: oneshot::Sender<Option<String>>,
}

pub const DEFAULT_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2 * 60);
pub const NO_RESUME_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
pub const DEFAULT_MAX_IDLE_ACP_SESSIONS: usize = 6;
pub const DEFAULT_SESSION_LOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);
pub const DEFAULT_CANCEL_GRACE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
pub const IDLE_REAPER_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);
pub const MAX_SESSION_CONSOLE_ENTRIES: usize = 500;
pub const MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES: usize = 64 * 1024;
pub const MAX_SESSION_ACP_LOGS: usize = 200;
pub const AGENT_CATALOG_TTL_MS: i64 = 15 * 60 * 1000;
const DEFAULT_AGENT_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const LIVE_TEXT_TRUNCATED_PREFIX: &str = "... [truncated]\n";
const LIVE_TEXT_TRUNCATED_SUFFIX: &str = "\n... [truncated]";
pub const MAX_LIVE_SUBAGENT_FIELD_BYTES: usize = 64 * 1024;
pub const MAX_LIVE_COMPACTION_FIELD_BYTES: usize = 64 * 1024;
pub const MAX_PLAN_ENTRIES: usize = 256;
pub const MAX_PLAN_ENTRY_CONTENT_BYTES: usize = 64 * 1024;
const MAX_PENDING_PERMISSION_STRING_BYTES: usize = 16 * 1024;
const MAX_PENDING_PERMISSION_CONTAINER_ITEMS: usize = 256;

#[derive(Debug, Clone)]
pub struct AgentCatalogMeta {
    pub fingerprint: String,
    pub fetched_at_ms: i64,
    pub probe_cwd: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct AgentCatalogRow {
    options_json: String,
    available_commands_json: String,
    supports_images: bool,
    supports_mcp_http: bool,
    probe_cwd: String,
    fingerprint: String,
    fetched_at_ms: i64,
}

#[derive(Debug, Clone)]
struct ProbedAgentCatalog {
    options: Vec<SessionConfigOption>,
    available_commands: Vec<AvailableCommand>,
    supports_images: bool,
    supports_mcp_http: bool,
}

#[derive(Clone)]
pub(crate) struct CatalogRefreshWaiter {
    sink: Option<Arc<dyn EventSink>>,
    session_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AgentGeneration {
    /// Incremented whenever the cached catalog for an agent is invalidated.
    catalog: u64,
    /// Incremented only when cached clients for an agent must be retired
    /// (runtime transport/config changes, deletes, or explicit invalidations).
    /// Name/default-config-only updates leave this unchanged so cached
    /// sessions keep running.
    client: u64,
}

fn current_agent_generation(
    generations: &HashMap<String, AgentGeneration>,
    agent_id: &str,
) -> AgentGeneration {
    generations.get(agent_id).copied().unwrap_or_default()
}

#[derive(Clone)]
struct AgentCatalogRuntime {
    secret_store: Arc<crate::secrets::SecretStore>,
    probed_options: Arc<TokioMutex<HashMap<String, Vec<SessionConfigOption>>>>,
    probed_mcp_http: Arc<TokioMutex<HashMap<String, bool>>>,
    probed_supports_images: Arc<TokioMutex<HashMap<String, bool>>>,
    probed_available_commands: Arc<TokioMutex<HashMap<String, Vec<AvailableCommand>>>>,
    probed_catalog_meta: Arc<TokioMutex<HashMap<String, AgentCatalogMeta>>>,
    agent_generations: Arc<TokioMutex<HashMap<String, AgentGeneration>>>,
    agent_probe_locks: Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
    catalog_refresh_inflight: Arc<TokioMutex<HashMap<String, Vec<CatalogRefreshWaiter>>>>,
    session_config_overrides: Arc<TokioMutex<HashMap<String, HashMap<String, String>>>>,
    session_config_override_locks: Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
}

#[derive(Clone)]
pub struct CachedAcpSession {
    pub agent_id: String,
    pub client: Arc<AcpClient>,
    pub acp_session_id: String,
    pub config_options: Vec<SessionConfigOption>,
    pub context_sent: bool,
    pub needs_context_reinjection: bool,
    pub supports_images: bool,
    pub supports_audio: bool,
    pub supports_embedded_context: bool,
    pub supports_session_list: bool,
    pub supports_session_load: bool,
    pub supports_session_resume: bool,
    pub supports_session_fork: bool,
    pub working_dir: String,
    pub last_activity: Arc<StdMutex<std::time::Instant>>,
}

impl CachedAcpSession {
    pub fn can_resume(&self) -> bool {
        self.supports_session_resume || self.supports_session_load
    }

    pub fn touch_activity(&self) {
        if let Ok(mut guard) = self.last_activity.lock() {
            *guard = std::time::Instant::now();
        }
    }

    pub fn last_activity_instant(&self) -> std::time::Instant {
        self.last_activity
            .lock()
            .map(|g| *g)
            .unwrap_or_else(|_| std::time::Instant::now())
    }
}

static NEXT_ACTIVE_TURN_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_active_turn_id() -> u64 {
    NEXT_ACTIVE_TURN_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone)]
pub struct ActiveTurnEntry {
    pub turn_id: u64,
    pub started_at_ms: i64,
    pub streaming_text: Arc<StdMutex<String>>,
    pub streaming_thought: Arc<StdMutex<String>>,
    pub tool_calls: Arc<StdMutex<Vec<PersistedToolCall>>>,
    pub plan: Arc<StdMutex<Vec<PlanEntry>>>,
    pub subagents: Arc<StdMutex<Vec<PersistedSubagent>>>,
    pub compactions: Arc<StdMutex<Vec<PersistedCompaction>>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionRecord {
    pub state: String,
    pub error: Option<String>,
    pub failure_category: Option<String>,
    pub recorded_at: String,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSessionConfig {
    pub model: Option<String>,
    pub mode: Option<String>,
    pub thought_level: Option<String>,
    pub effort_level: Option<String>,
    pub context_mode: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveState {
    pub session_id: String,
    pub is_running: bool,
    pub started_at_ms: i64,
    pub streaming_text: String,
    pub streaming_thought: String,
    pub tool_calls: Vec<PersistedToolCall>,
    pub plan: Vec<PlanEntry>,
    pub subagents: Vec<PersistedSubagent>,
    #[serde(default)]
    pub compactions: Vec<PersistedCompaction>,
    #[serde(default)]
    pub pending_permissions: Vec<Value>,
    #[serde(default)]
    pub console_entries: Vec<AcpConsoleEvent>,
    #[serde(default)]
    pub acp_logs: Vec<AcpLogEvent>,
    #[serde(default)]
    pub completion_state: Option<String>,
    #[serde(default)]
    pub completion_error: Option<String>,
    #[serde(default)]
    pub failure_category: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionsSummary {
    pub prompt_session_ids: Vec<String>,
    pub teamwork_session_ids: Vec<String>,
    #[serde(default)]
    pub task_session_ids: Vec<String>,
    #[serde(default)]
    pub pending_permission_session_ids: Vec<String>,
}

pub(crate) struct ActiveTurnGuard {
    active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    session_id: String,
    turn_id: u64,
    last_activity: Option<Arc<StdMutex<std::time::Instant>>>,
    sink: Option<Arc<dyn EventSink>>,
}

impl ActiveTurnGuard {
    /// Inserts `entry` as the active turn for `session_id` and emits an
    /// `app-control-changed` (`sessions`) event after releasing the map lock.
    /// Dropping the guard removes the entry (only if this guard still owns
    /// `turn_id`) and emits the matching finish event.
    pub(crate) fn register(
        active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
        session_id: String,
        turn_id: u64,
        entry: ActiveTurnEntry,
        last_activity: Option<Arc<StdMutex<std::time::Instant>>>,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Self {
        let inserted = if let Ok(mut active) = active_turns.lock() {
            active.insert(session_id.clone(), entry);
            true
        } else {
            false
        };
        if inserted {
            crate::app_control::workspace::emit_app_control_changed(sink.as_ref(), "sessions");
        }
        Self {
            active_turns,
            session_id,
            turn_id,
            last_activity,
            sink,
        }
    }
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        if let Some(last_activity) = &self.last_activity {
            if let Ok(mut guard) = last_activity.lock() {
                *guard = std::time::Instant::now();
            }
        }
        let removed = if let Ok(mut map) = self.active_turns.lock() {
            let should_remove = map
                .get(&self.session_id)
                .map(|entry| entry.turn_id == self.turn_id)
                .unwrap_or(false);
            if should_remove {
                map.remove(&self.session_id);
                true
            } else {
                false
            }
        } else {
            false
        };
        if removed {
            crate::app_control::workspace::emit_app_control_changed(self.sink.as_ref(), "sessions");
        }
    }
}

/// Test seam allowing integration tests to pause `ensure_acp_session` after
/// inserting a freshly opened client and before its post-insert commit.
#[derive(Clone)]
pub struct SessionOpenPostInsertGate {
    pub entered: Arc<tokio::sync::Notify>,
    pub release: Arc<tokio::sync::Notify>,
}

impl SessionOpenPostInsertGate {
    pub fn new() -> Self {
        Self {
            entered: Arc::new(tokio::sync::Notify::new()),
            release: Arc::new(tokio::sync::Notify::new()),
        }
    }
}

impl Default for SessionOpenPostInsertGate {
    fn default() -> Self {
        Self::new()
    }
}

pub struct AcpSessionManager {
    pub sessions: Arc<TokioMutex<HashMap<String, CachedAcpSession>>>,
    pub session_connect_locks: TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>,
    pub session_prompt_locks: TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>,
    pub agent_probe_locks: Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
    pub pending_permissions: Arc<TokioMutex<HashMap<String, PendingPermission>>>,
    pub probed_options: Arc<TokioMutex<HashMap<String, Vec<SessionConfigOption>>>>,
    pub probed_mcp_http: Arc<TokioMutex<HashMap<String, bool>>>,
    pub probed_supports_images: Arc<TokioMutex<HashMap<String, bool>>>,
    pub probed_available_commands: Arc<TokioMutex<HashMap<String, Vec<AvailableCommand>>>>,
    pub probed_catalog_meta: Arc<TokioMutex<HashMap<String, AgentCatalogMeta>>>,
    pub(crate) agent_generations: Arc<TokioMutex<HashMap<String, AgentGeneration>>>,
    #[doc(hidden)]
    pub session_open_post_insert_gate: Arc<TokioMutex<Option<Arc<SessionOpenPostInsertGate>>>>,
    #[doc(hidden)]
    pub idle_eviction_gate: Arc<TokioMutex<Option<Arc<SessionOpenPostInsertGate>>>>,
    pub(crate) catalog_refresh_inflight: Arc<TokioMutex<HashMap<String, Vec<CatalogRefreshWaiter>>>>,
    pub session_agent_ids: TokioMutex<HashMap<String, String>>,
    pub session_config_overrides: Arc<TokioMutex<HashMap<String, HashMap<String, String>>>>,
    pub session_config_override_locks: Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
    pub session_working_dir_overrides: TokioMutex<HashMap<String, String>>,
    pub session_headless_policies: Arc<TokioMutex<HashMap<String, HeadlessPermissionPolicy>>>,
    pub idle_timeout: std::time::Duration,
    pub no_resume_idle_timeout: std::time::Duration,
    pub max_idle_sessions: usize,
    pub session_load_timeout: std::time::Duration,
    pub cancel_grace_timeout: std::time::Duration,
    pub force_cancelled_turns: Arc<StdMutex<HashSet<String>>>,
    pub pre_prompt_cancels: Arc<StdMutex<HashSet<String>>>,
    pub session_allow_all: Arc<TokioMutex<HashSet<String>>>,
    pub session_allowed_tools: Arc<TokioMutex<HashMap<String, HashSet<String>>>>,
    pub session_completion_state: Arc<StdMutex<HashMap<String, CompletionRecord>>>,
    pub active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    pub session_console_logs: Arc<StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
    pub session_acp_logs: Arc<StdMutex<HashMap<String, VecDeque<AcpLogEvent>>>>,
    pub memory_mcp: TokioMutex<Option<Arc<crate::memory::mcp::MemoryMcpServer>>>,
    pub session_memory_versions: crate::memory::mcp::SessionMemoryVersionMap,
    pub browser_manager: Arc<crate::browser::BrowserManager>,
    pub browser_pool: Arc<crate::browser::BrowserManagerPool>,
    pub browser_mcp: TokioMutex<Option<Arc<crate::browser::mcp::BrowserMcpServer>>>,
    pub desktop_manager: Arc<crate::desktop::DesktopManager>,
    pub desktop_mcp: TokioMutex<Option<Arc<crate::desktop::mcp::DesktopMcpServer>>>,
    pub app_control: Arc<crate::app_control::AppControlManager>,
    pub app_control_mcp: TokioMutex<Option<Arc<crate::app_control::mcp::AppControlMcpServer>>>,
    /// Session IDs for which `ensure_acp_session` actually attached the
    /// helix-app MCP descriptor (HTTP or stdio proxy).
    pub session_helix_app_mcp: Arc<StdMutex<HashMap<String, bool>>>,
    pub terminal_manager: Arc<crate::terminal::TerminalManager>,
    pub pty_manager: Arc<crate::terminal::PtySessionManager>,
    pub teamwork_mcp: TokioMutex<Option<Arc<crate::teamwork::mcp::TeamworkMcpServer>>>,
    pub teamwork_session_bindings:
        Arc<TokioMutex<HashMap<String, crate::teamwork::TeamworkSessionBinding>>>,
    pub teamwork_cancel_tokens:
        Arc<TokioMutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
    pub teamwork_run_notifiers:
        Arc<TokioMutex<HashMap<String, Arc<tokio::sync::Notify>>>>,
    pub teamwork_task_abort_handles:
        Arc<TokioMutex<HashMap<String, tokio::task::AbortHandle>>>,
    pub remote_teamwork_bridges:
        Arc<TokioMutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
    pub secret_store: Arc<crate::secrets::SecretStore>,
    pub secrets_mcp: TokioMutex<Option<Arc<crate::secrets_mcp::SecretsMcpServer>>>,
    pub auth_manager: Arc<crate::acp::auth_flow::AgentAuthManager>,
    pub source_control: Arc<crate::source_control::SourceControlManager>,
    pub source_control_mcp:
        TokioMutex<Option<Arc<crate::source_control::mcp::SourceControlMcpServer>>>,
    pub voice_manager: Arc<crate::voice::VoiceManager>,
    pub attachment_store: Arc<crate::attachments::AttachmentStore>,
    pub task_tokens: Arc<crate::worker::tokens::TaskTokenRegistry>,
    pub active_worker_containers:
        Arc<TokioMutex<HashMap<String, crate::worker::ActiveWorkerContainer>>>,
    pub ssh_tunnels: Arc<crate::worker::SshTunnelManager>,
    pub remote_delegations: Arc<crate::worker::RemoteDelegationTracker>,
    pub remote_pty_manager: Arc<crate::worker::RemotePtyManager>,
    pub remote_session_cancels:
        Arc<TokioMutex<HashMap<String, crate::worker::remote_session::RemoteCancelTx>>>,
    pub worker_mcp: TokioMutex<Option<Arc<crate::worker::WorkerMcpServer>>>,
    pub mcp_oauth: Arc<crate::mcp_oauth::McpOAuthManager>,
    pub mcp_oauth_proxy: TokioMutex<Option<Arc<crate::mcp_oauth_proxy::McpOAuthProxyServer>>>,
    pub notifications_mcp:
        TokioMutex<Option<Arc<crate::notifications::mcp::NotificationsMcpServer>>>,
    pub wakeups_mcp: TokioMutex<Option<Arc<crate::wakeups_mcp::WakeupsMcpServer>>>,
    pub provider_quota: Arc<crate::provider_quota::ProviderQuotaService>,
    pub pending_messages: Arc<crate::pending_messages::PendingMessageStore>,
    pub connector_manager: Arc<crate::connectors::ConnectorManager>,
    pub captain_manager: Arc<crate::captain::CaptainManager>,
    pub workstream_governor: Arc<crate::workstream_governor::LocalWorkstreamGovernor>,
    pub worker_telemetry: Arc<crate::worker_nodes::WorkerTelemetryCache>,
    pub error_logger: Option<Arc<crate::error_log::PersistentErrorLogger>>,
}

impl Default for AcpSessionManager {
    fn default() -> Self {
        Self {
            sessions: Arc::new(TokioMutex::new(HashMap::new())),
            session_connect_locks: TokioMutex::new(HashMap::new()),
            session_prompt_locks: TokioMutex::new(HashMap::new()),
            agent_probe_locks: Arc::new(TokioMutex::new(HashMap::new())),
            pending_permissions: Arc::new(TokioMutex::new(HashMap::new())),
            probed_options: Arc::new(TokioMutex::new(HashMap::new())),
            probed_mcp_http: Arc::new(TokioMutex::new(HashMap::new())),
            probed_supports_images: Arc::new(TokioMutex::new(HashMap::new())),
            probed_available_commands: Arc::new(TokioMutex::new(HashMap::new())),
            probed_catalog_meta: Arc::new(TokioMutex::new(HashMap::new())),
            agent_generations: Arc::new(TokioMutex::new(HashMap::new())),
            session_open_post_insert_gate: Arc::new(TokioMutex::new(None)),
            idle_eviction_gate: Arc::new(TokioMutex::new(None)),
            catalog_refresh_inflight: Arc::new(TokioMutex::new(HashMap::new())),
            session_agent_ids: TokioMutex::new(HashMap::new()),
            session_config_overrides: Arc::new(TokioMutex::new(HashMap::new())),
            session_config_override_locks: Arc::new(TokioMutex::new(HashMap::new())),
            session_working_dir_overrides: TokioMutex::new(HashMap::new()),
            session_headless_policies: Arc::new(TokioMutex::new(HashMap::new())),
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
            no_resume_idle_timeout: NO_RESUME_IDLE_TIMEOUT,
            max_idle_sessions: DEFAULT_MAX_IDLE_ACP_SESSIONS,
            session_load_timeout: DEFAULT_SESSION_LOAD_TIMEOUT,
            cancel_grace_timeout: DEFAULT_CANCEL_GRACE_TIMEOUT,
            force_cancelled_turns: Arc::new(StdMutex::new(HashSet::new())),
            pre_prompt_cancels: Arc::new(StdMutex::new(HashSet::new())),
            session_allow_all: Arc::new(TokioMutex::new(HashSet::new())),
            session_allowed_tools: Arc::new(TokioMutex::new(HashMap::new())),
            session_completion_state: Arc::new(StdMutex::new(HashMap::new())),
            active_turns: Arc::new(StdMutex::new(HashMap::new())),
            session_console_logs: Arc::new(StdMutex::new(HashMap::new())),
            session_acp_logs: Arc::new(StdMutex::new(HashMap::new())),
            memory_mcp: TokioMutex::new(None),
            session_memory_versions: Arc::new(StdMutex::new(HashMap::new())),
            browser_manager: Arc::new(crate::browser::BrowserManager::default()),
            browser_pool: Arc::new(crate::browser::BrowserManagerPool::default()),
            browser_mcp: TokioMutex::new(None),
            desktop_manager: Arc::new(crate::desktop::DesktopManager::default()),
            desktop_mcp: TokioMutex::new(None),
            app_control: Arc::new(crate::app_control::AppControlManager::default()),
            app_control_mcp: TokioMutex::new(None),
            session_helix_app_mcp: Arc::new(StdMutex::new(HashMap::new())),
            terminal_manager: Arc::new(crate::terminal::TerminalManager::default()),
            pty_manager: Arc::new(crate::terminal::PtySessionManager::default()),
            teamwork_mcp: TokioMutex::new(None),
            teamwork_session_bindings: Arc::new(TokioMutex::new(HashMap::new())),
            teamwork_cancel_tokens: Arc::new(TokioMutex::new(HashMap::new())),
            teamwork_run_notifiers: Arc::new(TokioMutex::new(HashMap::new())),
            teamwork_task_abort_handles: Arc::new(TokioMutex::new(HashMap::new())),
            remote_teamwork_bridges: Arc::new(TokioMutex::new(HashMap::new())),
            secret_store: Arc::new(crate::secrets::SecretStore::default()),
            secrets_mcp: TokioMutex::new(None),
            auth_manager: Arc::new(crate::acp::auth_flow::AgentAuthManager::default()),
            source_control: Arc::new(crate::source_control::SourceControlManager::default()),
            source_control_mcp: TokioMutex::new(None),
            voice_manager: Arc::new(crate::voice::VoiceManager::default()),
            attachment_store: Arc::new(crate::attachments::AttachmentStore::default()),
            task_tokens: Arc::new(crate::worker::tokens::TaskTokenRegistry::default()),
            active_worker_containers: Arc::new(TokioMutex::new(HashMap::new())),
            ssh_tunnels: Arc::new(crate::worker::SshTunnelManager::default()),
            remote_delegations: Arc::new(crate::worker::RemoteDelegationTracker::default()),
            remote_pty_manager: Arc::new(crate::worker::RemotePtyManager::default()),
            remote_session_cancels: Arc::new(TokioMutex::new(HashMap::new())),
            worker_mcp: TokioMutex::new(None),
            mcp_oauth: Arc::new(crate::mcp_oauth::McpOAuthManager::default()),
            mcp_oauth_proxy: TokioMutex::new(None),
            notifications_mcp: TokioMutex::new(None),
            wakeups_mcp: TokioMutex::new(None),
            provider_quota: Arc::new(crate::provider_quota::ProviderQuotaService::default()),
            pending_messages: Arc::new(crate::pending_messages::PendingMessageStore::default()),
            connector_manager: Arc::new(crate::connectors::ConnectorManager::default()),
            captain_manager: Arc::new(crate::captain::CaptainManager::default()),
            workstream_governor: Arc::new(crate::workstream_governor::LocalWorkstreamGovernor::default()),
            worker_telemetry: Arc::new(crate::worker_nodes::WorkerTelemetryCache::new()),
            error_logger: None,
        }
    }
}

impl AcpSessionManager {
    pub fn with_secret_store(secret_store: Arc<crate::secrets::SecretStore>) -> Self {
        Self {
            secret_store,
            ..Self::default()
        }
    }

    pub fn with_secret_store_and_data_dir(
        secret_store: Arc<crate::secrets::SecretStore>,
        data_dir: std::path::PathBuf,
    ) -> Self {
        let attachment_store = Arc::new(crate::attachments::AttachmentStore::from_data_dir(
            &data_dir,
        ));
        let desktop_manager = Arc::new(crate::desktop::DesktopManager::from_data_dir(&data_dir));
        let error_logger = Some(Arc::new(
            crate::error_log::PersistentErrorLogger::from_data_dir(&data_dir),
        ));
        Self {
            secret_store,
            desktop_manager,
            voice_manager: Arc::new(crate::voice::VoiceManager::new(data_dir)),
            attachment_store,
            error_logger,
            ..Self::default()
        }
    }

    pub fn with_error_logger(
        mut self,
        logger: Arc<crate::error_log::PersistentErrorLogger>,
    ) -> Self {
        self.error_logger = Some(logger);
        self
    }

    pub fn with_desktop_manager(
        mut self,
        desktop_manager: Arc<crate::desktop::DesktopManager>,
    ) -> Self {
        self.desktop_manager = desktop_manager;
        self
    }

    /// Returns the runtime screenshot subdirectories (`desktop-screenshots` and
    /// sibling `browser-screenshots`) owned by this manager's data directory so
    /// read-only file preview/download endpoints can serve captured screenshots
    /// even when `--db` / `data_dir` is in a non-default location.
    pub fn allowed_screenshot_image_dirs(&self) -> Vec<std::path::PathBuf> {
        let mut dirs = Vec::new();
        let desktop_dir = self.desktop_manager.screenshot_dir().to_path_buf();
        if let Some(parent) = desktop_dir.parent() {
            dirs.push(parent.join("browser-screenshots"));
        }
        dirs.push(desktop_dir);
        dirs
    }

    pub fn error_log_path(&self) -> Option<&std::path::Path> {
        self.error_logger.as_deref().map(|l| l.log_path())
    }

    pub fn with_idle_timeouts(
        mut self,
        idle_timeout: std::time::Duration,
        no_resume_idle_timeout: std::time::Duration,
    ) -> Self {
        self.idle_timeout = idle_timeout;
        self.no_resume_idle_timeout = no_resume_idle_timeout;
        self
    }

    pub fn with_max_idle_sessions(mut self, max_idle_sessions: usize) -> Self {
        self.max_idle_sessions = max_idle_sessions;
        self
    }

    pub fn with_session_load_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.session_load_timeout = timeout;
        self
    }

    pub fn with_cancel_grace_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.cancel_grace_timeout = timeout;
        self
    }

    pub fn push_console_entry(&self, entry: AcpConsoleEvent) {
        record_console_entry(&self.session_console_logs, entry);
    }

    pub fn push_acp_log(&self, entry: AcpLogEvent) {
        record_acp_log(&self.session_acp_logs, normalize_acp_log_entry(entry));
    }

    pub fn record_completion_state(
        &self,
        session_id: &str,
        state: &str,
        error: Option<&str>,
        failure_category: Option<&str>,
    ) {
        let mut map = self.session_completion_state.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(
            session_id.to_string(),
            CompletionRecord {
                state: state.to_string(),
                error: error.map(|s| s.to_string()),
                failure_category: failure_category.map(|s| s.to_string()),
                recorded_at: Utc::now().to_rfc3339(),
            },
        );
    }

    pub fn get_completion_state(&self, session_id: &str) -> Option<CompletionRecord> {
        self.session_completion_state
            .lock()
            .ok()
            .and_then(|m| m.get(session_id).cloned())
    }

    pub async fn clear_completion_state(&self, db: &Db, session_id: &str) {
        if let Ok(mut map) = self.session_completion_state.lock() {
            map.remove(session_id);
        }
        let _ = query(
            "UPDATE sessions SET completion_state = NULL, completion_error = NULL, failure_category = NULL WHERE id = ?",
        )
        .bind(session_id)
        .execute(db)
        .await;
    }

    pub fn get_console_entries(&self, session_id: &str) -> Vec<AcpConsoleEvent> {
        self.session_console_logs
            .lock()
            .ok()
            .and_then(|map| map.get(session_id).map(|q| q.iter().cloned().collect()))
            .unwrap_or_default()
    }

    pub fn get_acp_logs(&self, session_id: &str) -> Vec<AcpLogEvent> {
        self.session_acp_logs
            .lock()
            .ok()
            .and_then(|map| map.get(session_id).map(|q| q.iter().cloned().collect()))
            .unwrap_or_default()
    }

    pub fn clear_session_logs(&self, session_id: &str) {
        self.clear_session_logs_scoped(session_id, None);
    }

    pub fn clear_session_logs_scoped(&self, session_id: &str, scope: Option<&str>) {
        let normalized = scope.map(|s| s.trim().to_ascii_lowercase());
        let clear_console = matches!(
            normalized.as_deref(),
            None | Some("") | Some("all") | Some("console")
        );
        let clear_acp = matches!(
            normalized.as_deref(),
            None | Some("") | Some("all") | Some("acp") | Some("log")
        );
        if clear_console {
            if let Ok(mut map) = self.session_console_logs.lock() {
                map.remove(session_id);
            }
        }
        if clear_acp {
            if let Ok(mut map) = self.session_acp_logs.lock() {
                map.remove(session_id);
            }
        }
    }

    pub fn record_session_memory_version(&self, session_id: &str, target_key: &str, version: u64) {
        if let Ok(mut map) = self.session_memory_versions.lock() {
            map.entry(session_id.to_string())
                .or_default()
                .insert(target_key.to_string(), version);
        }
    }

    pub fn last_seen_memory_version(&self, session_id: &str, target_key: &str) -> Option<u64> {
        self.session_memory_versions
            .lock()
            .ok()
            .and_then(|map| map.get(session_id).and_then(|m| m.get(target_key).copied()))
    }

    pub fn clear_session_memory_versions(&self, session_id: &str) {
        if let Ok(mut map) = self.session_memory_versions.lock() {
            map.remove(session_id);
        }
    }

    pub async fn clear_pending_permissions_for_sessions(&self, session_ids: &[String]) -> usize {
        if session_ids.is_empty() {
            return 0;
        }
        let target: HashSet<&str> = session_ids.iter().map(String::as_str).collect();
        let mut perms = self.pending_permissions.lock().await;
        let to_remove: Vec<String> = perms
            .iter()
            .filter(|(_, p)| {
                target.contains(p.session_id.as_str())
                    || p.event_payload
                        .get("parentSessionId")
                        .and_then(|v| v.as_str())
                        .is_some_and(|psid| target.contains(psid))
            })
            .map(|(k, _)| k.clone())
            .collect();
        let count = to_remove.len();
        for req_id in to_remove {
            if let Some(pending) = perms.remove(&req_id) {
                let _ = pending.tx.send(None);
            }
        }
        count
    }

    pub async fn clear_pending_permissions_for_project(
        &self,
        project_id: &str,
        session_ids: &[String],
    ) -> usize {
        let target_sessions: HashSet<&str> = session_ids.iter().map(String::as_str).collect();
        let mut perms = self.pending_permissions.lock().await;
        let to_remove: Vec<String> = perms
            .iter()
            .filter(|(_, p)| {
                p.project_id.as_deref() == Some(project_id)
                    || target_sessions.contains(p.session_id.as_str())
                    || p.event_payload
                        .get("parentSessionId")
                        .and_then(|v| v.as_str())
                        .is_some_and(|psid| target_sessions.contains(psid))
            })
            .map(|(k, _)| k.clone())
            .collect();
        let count = to_remove.len();
        for req_id in to_remove {
            if let Some(pending) = perms.remove(&req_id) {
                let _ = pending.tx.send(None);
            }
        }
        count
    }

    pub async fn agent_probe_lock(&self, agent_connection_id: &str) -> Arc<TokioMutex<()>> {
        let mut locks = self.agent_probe_locks.lock().await;
        locks
            .entry(agent_connection_id.to_string())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    }

    fn catalog_runtime(&self) -> AgentCatalogRuntime {
        AgentCatalogRuntime {
            secret_store: Arc::clone(&self.secret_store),
            probed_options: Arc::clone(&self.probed_options),
            probed_mcp_http: Arc::clone(&self.probed_mcp_http),
            probed_supports_images: Arc::clone(&self.probed_supports_images),
            probed_available_commands: Arc::clone(&self.probed_available_commands),
            probed_catalog_meta: Arc::clone(&self.probed_catalog_meta),
            agent_generations: Arc::clone(&self.agent_generations),
            agent_probe_locks: Arc::clone(&self.agent_probe_locks),
            catalog_refresh_inflight: Arc::clone(&self.catalog_refresh_inflight),
            session_config_overrides: Arc::clone(&self.session_config_overrides),
            session_config_override_locks: Arc::clone(&self.session_config_override_locks),
        }
    }

    /// Close and remove a single cached ACP session (if present), along with its
    /// browser pool entry and memory version tracking. Returns `true` if a cached
    /// ACP client was closed.
    pub async fn close_session_acp(&self, session_id: &str) -> bool {
        self.clear_session_memory_versions(session_id);
        if let Ok(mut attachments) = self.session_helix_app_mcp.lock() {
            attachments.remove(session_id);
        }
        self.browser_pool.close_session(session_id).await;
        self.desktop_manager.destroy_session_if_active(session_id).await;
        if let Some(cached) = self.sessions.lock().await.remove(session_id) {
            let _ = cached.client.close().await;
            return true;
        }
        false
    }

    /// Close and disconnect all cached ACP sessions (typically called on app or
    /// server shutdown so zero orphaned agent processes survive exit).
    pub async fn close_all(&self) -> usize {
        let drained: Vec<(String, CachedAcpSession)> = {
            let mut map = self.sessions.lock().await;
            map.drain().collect()
        };
        let count = drained.len();
        if let Ok(mut attachments) = self.session_helix_app_mcp.lock() {
            attachments.clear();
        }
        if count == 0 {
            self.desktop_manager.destroy_all_active().await;
            return 0;
        }
        let close_futs = drained.into_iter().map(|(session_id, cached)| async move {
            self.clear_session_memory_versions(&session_id);
            self.browser_pool.close_session(&session_id).await;
            self.desktop_manager.destroy_session_if_active(&session_id).await;
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                cached.client.close(),
            )
            .await;
        });
        futures::future::join_all(close_futs).await;
        self.desktop_manager.destroy_all_active().await;
        count
    }

    pub async fn evict_idle_sessions(&self) -> usize {
        self.evict_idle_sessions_at(std::time::Instant::now()).await
    }

    pub async fn evict_idle_sessions_at(&self, now: std::time::Instant) -> usize {
        // Test seam allowing tests to interleave invalidation during the idle
        // eviction performed by `ensure_acp_session`. Unset in production.
        let maybe_gate = self.idle_eviction_gate.lock().await.take();
        if let Some(gate) = maybe_gate {
            gate.entered.notify_one();
            gate.release.notified().await;
        }

        let mut protected_sessions = HashSet::<String>::new();

        if let Ok(active) = self.active_turns.lock() {
            protected_sessions.extend(active.keys().cloned());
        }

        protected_sessions.extend(self.captain_manager.protected_session_ids());

        {
            let perms = self.pending_permissions.lock().await;
            for p in perms.values() {
                if !p.session_id.is_empty() {
                    protected_sessions.insert(p.session_id.clone());
                }
                if let Some(parent_id) = p
                    .event_payload
                    .get("parentSessionId")
                    .and_then(|v| v.as_str())
                {
                    if !parent_id.is_empty() {
                        protected_sessions.insert(parent_id.to_string());
                    }
                }
            }
        }

        {
            let active_runs: HashSet<String> = self
                .teamwork_cancel_tokens
                .lock()
                .await
                .keys()
                .cloned()
                .collect();
            let bindings = self.teamwork_session_bindings.lock().await;
            for (session_id, binding) in bindings.iter() {
                match binding {
                    crate::teamwork::TeamworkSessionBinding::Planner { run_id }
                    | crate::teamwork::TeamworkSessionBinding::Worker { run_id, .. } => {
                        if active_runs.contains(run_id) {
                            protected_sessions.insert(session_id.clone());
                        }
                    }
                    crate::teamwork::TeamworkSessionBinding::RemoteWorker { .. } => {
                        protected_sessions.insert(session_id.clone());
                    }
                }
            }
        }

        let prompt_locks: HashMap<String, Arc<TokioMutex<()>>> =
            self.session_prompt_locks.lock().await.clone();
        let connect_locks: HashMap<String, Arc<TokioMutex<()>>> =
            self.session_connect_locks.lock().await.clone();

        let evicted: Vec<(String, CachedAcpSession)> = {
            let mut map = self.sessions.lock().await;
            let mut to_evict = Vec::new();
            let mut remaining_idle: Vec<(String, std::time::Instant)> = Vec::new();
            for (session_id, cached) in map.iter() {
                if protected_sessions.contains(session_id) {
                    continue;
                }
                if let Some(lock) = prompt_locks.get(session_id) {
                    if lock.try_lock().is_err() {
                        continue;
                    }
                }
                if let Some(lock) = connect_locks.get(session_id) {
                    if lock.try_lock().is_err() {
                        continue;
                    }
                }
                let last_activity = cached.last_activity_instant();
                let timeout = if cached.can_resume()
                    && !self.captain_manager.is_tracked_session(session_id)
                {
                    self.idle_timeout
                } else {
                    self.no_resume_idle_timeout
                };
                if now.saturating_duration_since(last_activity) >= timeout {
                    to_evict.push(session_id.clone());
                } else {
                    remaining_idle.push((session_id.clone(), last_activity));
                }
            }
            // Enforce the idle LRU eviction cap on remaining unprotected idle sessions
            // (oldest idle first). Actively running / protected sessions are never
            // included in `remaining_idle` and are never evicted.
            if remaining_idle.len() > self.max_idle_sessions {
                remaining_idle.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
                let excess = remaining_idle.len() - self.max_idle_sessions;
                for (sid, _) in remaining_idle.into_iter().take(excess) {
                    to_evict.push(sid);
                }
            }
            to_evict
                .into_iter()
                .filter_map(|sid| map.remove(&sid).map(|cached| (sid, cached)))
                .collect()
        };

        let count = evicted.len();
        for (session_id, cached) in evicted {
            self.clear_session_logs(&session_id);
            self.clear_session_memory_versions(&session_id);
            self.captain_manager.clear_recent_traces(&session_id);
            if let Ok(mut attachments) = self.session_helix_app_mcp.lock() {
                attachments.remove(&session_id);
            }
            self.browser_pool.close_session(&session_id).await;
            self.desktop_manager.destroy_session_if_active(&session_id).await;
            eprintln!(
                "[acp] evicting idle session {} (agent {}, resumable={})",
                session_id,
                cached.agent_id,
                cached.can_resume()
            );
            let _ = cached.client.close().await;
        }
        let _ = self.terminal_manager.prune_exited();
        let _ = self.desktop_manager.gc_idle_spaces_if_due().await;
        count
    }

    /// Unified teardown for every in-memory session-keyed map and runtime
    /// resource when a session or its owning project is deleted.
    pub async fn cleanup_deleted_session_state(&self, db: &Db, session_id: &str) {
        if let Some(cached) = self.sessions.lock().await.remove(session_id) {
            let _ = cached.client.close().await;
        }
        self.pty_manager.close_for_session(session_id);
        self.browser_pool.close_session(session_id).await;
        self.desktop_manager
            .destroy_session_if_active(session_id)
            .await;
        self.teamwork_session_bindings
            .lock()
            .await
            .remove(session_id);
        self.remote_session_cancels.lock().await.remove(session_id);
        self.session_allow_all.lock().await.remove(session_id);
        self.session_allowed_tools.lock().await.remove(session_id);
        self.session_headless_policies
            .lock()
            .await
            .remove(session_id);
        self.session_working_dir_overrides
            .lock()
            .await
            .remove(session_id);
        self.session_prompt_locks.lock().await.remove(session_id);
        clear_session_config_overrides(db, self, session_id).await;
        self.session_config_override_locks
            .lock()
            .await
            .remove(session_id);
        self.session_agent_ids.lock().await.remove(session_id);
        self.session_connect_locks.lock().await.remove(session_id);
        if let Ok(mut set) = self.force_cancelled_turns.lock() {
            set.remove(session_id);
        }
        if let Ok(mut set) = self.pre_prompt_cancels.lock() {
            set.remove(session_id);
        }
        if let Ok(mut attachments) = self.session_helix_app_mcp.lock() {
            attachments.remove(session_id);
        }
        if let Ok(mut active) = self.active_turns.lock() {
            active.remove(session_id);
        }
        self.clear_session_logs(session_id);
        self.clear_session_memory_versions(session_id);
        self.pending_messages.clear_session(session_id);
        self.clear_completion_state(db, session_id).await;
        self.captain_manager.remove_session(session_id);
        let _ = self.remote_delegations.remove_for_session(session_id).await;
    }

    pub fn start_idle_reaper(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        self.start_idle_reaper_with_interval(IDLE_REAPER_INTERVAL)
    }

    pub fn start_idle_reaper_with_interval(
        self: &Arc<Self>,
        interval_duration: std::time::Duration,
    ) -> tokio::task::JoinHandle<()> {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval_duration);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(manager) = weak.upgrade() else {
                    break;
                };
                manager.evict_idle_sessions().await;
            }
        })
    }
}

/// Classify a terminal prompt/error message into a coarse failure category.
/// Used to distinguish credits/quota exhaustion from generic agent failures.
pub fn classify_failure_text(text: &str) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("credits balance is too low")
        || lower.contains("credit balance is too low")
        || lower.contains("out of credits")
        || lower.contains("insufficient credits")
        || lower.contains("credits exhausted")
        || lower.contains("credits_exceeded")
        || (lower.contains("credits")
            && (lower.contains("too low")
                || lower.contains("exhausted")
                || lower.contains("insufficient")
                || lower.contains("depleted")
                || lower.contains("run out")))
    {
        return Some("credits");
    }
    if lower.contains("quota exceeded")
        || lower.contains("quota_exceeded")
        || lower.contains("exceeded your quota")
        || lower.contains("quota has been exceeded")
        || lower.contains("quota limit")
        || lower.contains("quota exhausted")
        || lower.contains("out of quota")
        || lower.contains("insufficient quota")
        || lower.contains("usage limit")
        || lower.contains("usage_limit")
        || lower.contains("billing limit")
        || lower.contains("plan limit")
    {
        return Some("quota");
    }
    if lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("http 429")
        || lower.contains("status 429")
        || lower.contains("error 429")
        || lower.contains("429 too many requests")
    {
        return Some("rate_limit");
    }
    if lower.contains("provider_unavailable")
        || lower.contains("provider unavailable")
        || lower.contains("service unavailable")
        || lower.contains("temporarily unavailable")
        || lower.contains("overloaded_error")
        || lower.contains("server is overloaded")
        || lower.contains("api is overloaded")
        || lower.contains("overloaded")
        || lower.contains("internal server error")
        || lower.contains("bad gateway")
        || lower.contains("gateway timeout")
        || lower.contains("upstream connect error")
        || lower.contains("http 500")
        || lower.contains("http 502")
        || lower.contains("http 503")
        || lower.contains("http 504")
        || lower.contains("status 500")
        || lower.contains("status 502")
        || lower.contains("status 503")
        || lower.contains("status 504")
        || lower.contains("error 500")
        || lower.contains("error 502")
        || lower.contains("error 503")
        || lower.contains("error 504")
        || lower.contains("502 bad gateway")
        || lower.contains("503 service unavailable")
        || lower.contains("504 gateway timeout")
    {
        return Some("provider_unavailable");
    }
    if lower.contains("authentication failed")
        || lower.contains("authentication error")
        || lower.contains("auth expired")
        || lower.contains("token expired")
        || lower.contains("credentials expired")
        || lower.contains("invalid credentials")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("expired api key")
        || lower.contains("not authenticated")
        || lower.contains("unauthorized")
        || lower.contains("http 401")
        || lower.contains("status 401")
        || lower.contains("error 401")
        || lower.contains("401 unauthorized")
        || ((lower.contains("http 403")
            || lower.contains("status 403")
            || lower.contains("error 403"))
            && (lower.contains("auth")
                || lower.contains("token")
                || lower.contains("key")
                || lower.contains("forbidden")
                || lower.contains("access denied")))
    {
        return Some("auth");
    }
    if lower.contains("tool_error")
        || lower.contains("tool error")
        || lower.contains("tool call failed")
        || lower.contains("tool execution failed")
        || lower.contains("mcp tool failed")
        || lower.contains("mcp tool error")
    {
        return Some("tool_error");
    }
    if lower.contains("model_error")
        || lower.contains("model error")
        || lower.contains("invalid model")
        || lower.contains("model not found")
        || lower.contains("unknown model")
        || lower.contains("model is not available")
        || lower.contains("model_unavailable")
    {
        return Some("model_error");
    }
    None
}

pub fn completion_state_for_failure_text(text: &str) -> (&'static str, Option<&'static str>) {
    match classify_failure_text(text) {
        Some("credits") => ("credits_exceeded", Some("credits")),
        Some("quota") => ("quota_exceeded", Some("quota")),
        Some(cat) => ("failed", Some(cat)),
        None => ("failed", None),
    }
}

fn truncate_completion_error(text: &str) -> String {
    const MAX_CHARS: usize = 2000;
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(MAX_CHARS).collect();
    if chars.next().is_some() {
        format!("{}…", collected)
    } else {
        collected
    }
}

/// Detect terminal error text that an agent emitted as ordinary assistant content
/// (some CLIs report credits/quota exhaustion as a normal `end_turn` reply).
/// Only anchored/unambiguous error messages are accepted so normal replies
/// mentioning "rate limit", "quota limit", or "tool error" stay completed.
pub fn classify_terminal_content(text: &str) -> Option<&'static str> {
    let lower = text.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    const ANCHORS: &[(&str, &str)] = &[
        ("ai credits balance is too low to continue", "credits"),
        ("credit balance is too low to continue", "credits"),
        ("credits balance is too low", "credits"),
        ("you have exceeded your quota for this plan", "quota"),
        ("you have exceeded your quota", "quota"),
        ("quota exceeded", "quota"),
        ("quota has been exceeded", "quota"),
        ("insufficient quota", "quota"),
        ("out of quota", "quota"),
        ("insufficient credits", "credits"),
        ("out of credits", "credits"),
        ("credits exhausted", "credits"),
        ("rate limit exceeded", "rate_limit"),
        ("too many requests", "rate_limit"),
        ("service unavailable", "provider_unavailable"),
        ("provider unavailable", "provider_unavailable"),
        ("internal server error", "provider_unavailable"),
        ("authentication failed", "auth"),
        ("auth expired", "auth"),
        ("invalid api key", "auth"),
    ];
    for (prefix, category) in ANCHORS {
        if lower.starts_with(prefix) {
            return Some(category);
        }
    }
    None
}

/// Derive `(completionState, completionError, failureCategory)` for a finished turn.
pub fn classify_turn_completion(
    was_cancelled: bool,
    stop_reason: &str,
    final_content: &str,
    error_messages: &[String],
) -> (String, Option<String>, Option<String>) {
    if was_cancelled {
        return (
            "cancelled".to_string(),
            None,
            Some("user_cancel".to_string()),
        );
    }

    let stop_failed = matches!(
        stop_reason.trim().to_ascii_lowercase().as_str(),
        "error" | "failed"
    );

    let mut last_error: Option<String> = None;
    let mut errors_combined = String::new();
    for msg in error_messages {
        let trimmed = msg.trim();
        if !trimmed.is_empty() {
            last_error = Some(trimmed.to_string());
            errors_combined.push_str(trimmed);
            errors_combined.push('\n');
        }
    }

    let content = final_content.trim();
    // Explicit error notifications are authoritative regardless of stop reason.
    let category_from_errors = classify_failure_text(&errors_combined);
    // Failed stop reasons may carry the real diagnostic in assistant content.
    let category_from_failed_content = if stop_failed && !content.is_empty() {
        classify_failure_text(content).or_else(|| classify_terminal_content(content))
    } else {
        None
    };
    // Normal end_turn content is only checked for anchored CLI terminal-error strings.
    let category_from_terminal_content = if !stop_failed && !content.is_empty() {
        classify_terminal_content(content)
    } else {
        None
    };

    if let Some(category) = category_from_errors
        .or(category_from_failed_content)
        .or(category_from_terminal_content)
    {
        let state = match category {
            "credits" => "credits_exceeded",
            "quota" => "quota_exceeded",
            _ => "failed",
        };
        let error = last_error.or_else(|| {
            if content.is_empty() {
                None
            } else {
                Some(content.to_string())
            }
        });
        return (
            state.to_string(),
            error.map(|e| truncate_completion_error(&e)),
            Some(category.to_string()),
        );
    }

    if stop_failed {
        let error = last_error
            .or_else(|| Some(format!("Agent stopped with stopReason: {}", stop_reason)));
        return (
            "failed".to_string(),
            error.map(|e| truncate_completion_error(&e)),
            None,
        );
    }

    ("completed".to_string(), None, None)
}

/// Record a terminal turn outcome in memory (for live-state/status queries) and in the
/// `sessions` table (survives restarts and powers session list summaries).
pub async fn record_session_completion(
    acp_manager: &AcpSessionManager,
    db: &Db,
    session_id: &str,
    state: &str,
    error: Option<&str>,
    failure_category: Option<&str>,
) {
    acp_manager.record_completion_state(session_id, state, error, failure_category);
    let _ = query(
        "UPDATE sessions SET completion_state = ?, completion_error = ?, failure_category = ? WHERE id = ?",
    )
    .bind(state)
    .bind(error)
    .bind(failure_category)
    .bind(session_id)
    .execute(db)
    .await;
}

/// Returns true when `category` is a recoverable provider failure enabled in `settings`.
pub fn is_fallback_recoverable_category(
    category: &str,
    settings: &crate::ui_preferences::UiSettings,
) -> bool {
    if !settings.auto_fallback_enabled {
        return false;
    }
    match category {
        "credits" | "quota" => settings.auto_fallback_on_credits,
        "rate_limit" => settings.auto_fallback_on_rate_limit,
        "provider_unavailable" => settings.auto_fallback_on_provider_unavailable,
        "auth" => settings.auto_fallback_on_auth,
        _ => false,
    }
}

/// Parse the optional `sessions.fallback_models_override` JSON array.
pub fn parse_session_fallback_models_override(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(items) = serde_json::from_str::<Vec<String>>(s) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Resolve the ordered fallback model chain for a session.
/// Respects per-session `fallback_disabled` and `fallback_models_override`.
pub fn resolve_fallback_chain_for_session(
    session: &Session,
    agent_id: &str,
    settings: &crate::ui_preferences::UiSettings,
) -> Vec<String> {
    if !settings.auto_fallback_enabled || session.fallback_disabled {
        return Vec::new();
    }
    let session_override =
        parse_session_fallback_models_override(session.fallback_models_override.as_deref());
    if !session_override.is_empty() {
        return session_override;
    }
    settings
        .agent_fallback_models
        .get(agent_id)
        .cloned()
        .unwrap_or_default()
}

/// Build a side-effect-safe continuation prompt when a turn fails mid-flight after
/// one or more tool calls have already executed/completed.
pub fn build_fallback_continuation_prompt(
    original_prompt: &str,
    tool_calls: &[PersistedToolCall],
) -> String {
    let mut summary = String::new();
    for call in tool_calls {
        let status = if call.status.trim().is_empty() {
            "completed"
        } else {
            call.status.as_str()
        };
        summary.push_str(&format!("- {} ({}) [{}]", call.tool_call_id, call.title, status));
        if let Some(ref out) = call.output {
            let trimmed = out.trim();
            if !trimmed.is_empty() {
                let snippet: String = trimmed.chars().take(300).collect();
                summary.push_str(&format!(": {}", snippet));
            }
        }
        summary.push('\n');
    }
    format!(
        "[Automatic model fallback continuation]\n\
         The previous model failed mid-turn due to a provider error after already executing the following tool call(s):\n\
         {}\n\
         Do NOT re-run or duplicate any already-completed tool calls or side effects (such as file writes or commands). \
         Continue from the completed tool state and finish answering the original request:\n\n\
         {}",
        summary.trim_end(),
        original_prompt
    )
}

/// Format a combined error message when primary and all fallback models fail.
pub fn format_exhausted_fallback_error(failures: &[(String, String)]) -> String {
    if failures.is_empty() {
        return "All fallback models failed".to_string();
    }
    if failures.len() == 1 {
        return failures[0].1.clone();
    }
    let mut parts = Vec::with_capacity(failures.len());
    for (idx, (model, err)) in failures.iter().enumerate() {
        let clean_err = err.trim();
        if idx == 0 {
            if model.is_empty() {
                parts.push(format!("Primary failed: {}", clean_err));
            } else {
                parts.push(format!("Primary ({}) failed: {}", model, clean_err));
            }
        } else if model.is_empty() {
            parts.push(format!("fallback {} failed: {}", idx, clean_err));
        } else {
            parts.push(format!("fallback {} ({}) failed: {}", idx, model, clean_err));
        }
    }
    parts.join("; ")
}

/// Persist automatic fallback state on the session row.
pub async fn record_session_model_fallback(
    db: &Db,
    session_id: &str,
    active_model: &str,
    original_model: Option<&str>,
    fallback_reason: &str,
) {
    let now = Utc::now();
    let _ = query(
        "UPDATE sessions SET active_model = ?, resolved_model = ?, fallback_used = 1, fallback_reason = ?, original_model = COALESCE(original_model, ?), updated_at = ? WHERE id = ?",
    )
    .bind(active_model)
    .bind(active_model)
    .bind(fallback_reason)
    .bind(original_model)
    .bind(&now)
    .bind(session_id)
    .execute(db)
    .await;
}

/// Clear fallback state when the user explicitly selects a model.
pub async fn clear_session_model_fallback(
    db: &Db,
    session_id: &str,
    active_model: Option<&str>,
) {
    let _ = query(
        "UPDATE sessions SET active_model = COALESCE(?, active_model), fallback_used = 0, fallback_reason = NULL, original_model = NULL WHERE id = ?",
    )
    .bind(active_model)
    .bind(session_id)
    .execute(db)
    .await;
}

/// Update per-session fallback override settings (opt-out toggle and optional custom model chain).
pub async fn update_session_fallback_config(
    db: &Db,
    session_id: String,
    fallback_disabled: bool,
    fallback_models_override: Option<Vec<String>>,
) -> Result<Session, String> {
    let cleaned_override = fallback_models_override.and_then(|models| {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for m in models {
            let trimmed = m.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                out.push(trimmed.to_string());
            }
        }
        if out.is_empty() {
            None
        } else {
            serde_json::to_string(&out).ok()
        }
    });
    let now = Utc::now();
    query(
        "UPDATE sessions SET fallback_disabled = ?, fallback_models_override = ?, updated_at = ? WHERE id = ?",
    )
    .bind(fallback_disabled)
    .bind(&cleaned_override)
    .bind(&now)
    .bind(&session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&session_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub fn normalized_config_key(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

pub fn is_model_config_option(opt: &SessionConfigOption) -> bool {
    opt.category
        .as_deref()
        .map(|c| normalized_config_key(c) == "model")
        .unwrap_or(false)
        || normalized_config_key(&opt.id) == "model"
        || normalized_config_key(&opt.name) == "model"
}

pub fn is_mode_config_option(opt: &SessionConfigOption) -> bool {
    if is_model_config_option(opt) {
        return false;
    }
    let cat = opt
        .category
        .as_deref()
        .map(normalized_config_key)
        .unwrap_or_default();
    let id = normalized_config_key(&opt.id);
    let name = opt.name.to_ascii_lowercase();
    let explicit_mode = cat == "mode"
        || matches!(
            id.as_str(),
            "mode" | "permissionmode" | "approvalmode" | "approvalpolicy" | "permissions"
        );
    if explicit_mode {
        return true;
    }
    // Category/id classification outranks fuzzy name matching, and known
    // non-mode categories/ids suppress name-based "mode" matches (e.g. "Thinking mode").
    let non_mode_hint = matches!(
        cat.as_str(),
        "thought"
            | "thoughtlevel"
            | "thinking"
            | "thinkinglevel"
            | "effort"
            | "reasoning"
            | "reasoningeffort"
    ) || matches!(
        id.as_str(),
        "thought"
            | "thoughtlevel"
            | "thinking"
            | "thinkinglevel"
            | "reasoninglevel"
            | "effort"
            | "effortlevel"
            | "reasoning"
            | "reasoningeffort"
    ) || cat.contains("context")
        || cat.contains("compact")
        || id.contains("context")
        || id.contains("compact");
    if non_mode_hint {
        return false;
    }
    if name.contains("thinking")
        || name.contains("thought")
        || name.contains("effort")
        || name.contains("reasoning")
        || name.contains("context")
        || name.contains("compact")
    {
        return false;
    }
    !name.is_empty() && (name.contains("mode") || name.contains("permission") || name.contains("approval"))
}

pub fn is_thought_config_option(opt: &SessionConfigOption) -> bool {
    if is_model_config_option(opt) || is_mode_config_option(opt) {
        return false;
    }
    let cat = opt
        .category
        .as_deref()
        .map(normalized_config_key)
        .unwrap_or_default();
    let id = normalized_config_key(&opt.id);
    let name = opt.name.to_ascii_lowercase();
    matches!(
        cat.as_str(),
        "thoughtlevel" | "thinkinglevel" | "thinking" | "thought"
    ) || matches!(
        id.as_str(),
        "thought" | "thoughtlevel" | "thinking" | "thinkinglevel" | "reasoninglevel"
    ) || (!name.is_empty() && (name.contains("thought") || name.contains("thinking")))
}

pub fn is_effort_config_option(opt: &SessionConfigOption) -> bool {
    if is_model_config_option(opt) || is_mode_config_option(opt) {
        return false;
    }
    let cat = opt
        .category
        .as_deref()
        .map(normalized_config_key)
        .unwrap_or_default();
    let id = normalized_config_key(&opt.id);
    let name = opt.name.to_ascii_lowercase();
    matches!(cat.as_str(), "effort" | "reasoning" | "reasoningeffort")
        || matches!(
            id.as_str(),
            "effort" | "effortlevel" | "reasoning" | "reasoningeffort"
        )
        || (!name.is_empty() && (name.contains("effort") || name.contains("reasoning")))
}

pub fn is_context_config_option(opt: &SessionConfigOption) -> bool {
    if is_model_config_option(opt)
        || is_mode_config_option(opt)
        || is_thought_config_option(opt)
        || is_effort_config_option(opt)
    {
        return false;
    }
    let cat = opt
        .category
        .as_deref()
        .map(normalized_config_key)
        .unwrap_or_default();
    let id = normalized_config_key(&opt.id);
    let name = opt.name.to_ascii_lowercase();
    cat.contains("context")
        || cat.contains("compact")
        || id.contains("context")
        || id.contains("compact")
        || (!name.is_empty() && (name.contains("context") || name.contains("compact")))
}

/// Resolve a Captain-facing config selector (e.g. `model`, `mode`, `thought`,
/// `effort`, `contextMode`) or exact option id/category/name against the catalog.
pub fn find_session_config_option<'a>(
    options: &'a [SessionConfigOption],
    selector: &str,
) -> Option<&'a SessionConfigOption> {
    let clean = selector.trim();
    if clean.is_empty() {
        return None;
    }
    if let Some(opt) = options.iter().find(|o| o.id.eq_ignore_ascii_case(clean)) {
        return Some(opt);
    }
    let norm = normalized_config_key(clean);
    match norm.as_str() {
        "model" => options.iter().find(|o| is_model_config_option(o)),
        "mode" | "permissionmode" | "approvalmode" | "approvalpolicy" | "permissions" => {
            options.iter().find(|o| is_mode_config_option(o))
        }
        "thought"
        | "thoughtlevel"
        | "thinking"
        | "thinkinglevel"
        | "effort"
        | "effortlevel"
        | "reasoning"
        | "reasoningeffort"
        | "reasoninglevel" => options
            .iter()
            .find(|o| is_thought_config_option(o) || is_effort_config_option(o)),
        "context"
        | "contextmode"
        | "compact"
        | "compaction"
        | "compactionmode" => options.iter().find(|o| is_context_config_option(o)),
        _ => options
            .iter()
            .find(|o| {
                o.category
                    .as_deref()
                    .map(|c| normalized_config_key(c) == norm)
                    .unwrap_or(false)
            })
            .or_else(|| {
                options
                    .iter()
                    .find(|o| normalized_config_key(&o.name) == norm)
            }),
    }
}

/// Validate and canonicalize a config option value against its advertised choices.
pub fn validate_config_option_value(
    option: &SessionConfigOption,
    raw_value: &str,
) -> Result<String, String> {
    let clean = raw_value.trim();
    if clean.is_empty() {
        return Err(format!("Value for '{}' cannot be empty.", option.name));
    }
    if option.options.is_empty() {
        return Ok(clean.to_string());
    }
    if let Some(choice) = option.options.iter().find(|c| c.value == clean) {
        return Ok(choice.value.clone());
    }
    let lower = clean.to_ascii_lowercase();
    if let Some(choice) = option
        .options
        .iter()
        .find(|c| c.value.to_ascii_lowercase() == lower)
    {
        return Ok(choice.value.clone());
    }
    if let Some(choice) = option
        .options
        .iter()
        .find(|c| c.name.to_ascii_lowercase() == lower)
    {
        return Ok(choice.value.clone());
    }
    let prefix_matches: Vec<_> = option
        .options
        .iter()
        .filter(|c| {
            c.value.to_ascii_lowercase().starts_with(&lower)
                || c.name.to_ascii_lowercase().starts_with(&lower)
        })
        .collect();
    if prefix_matches.len() == 1 {
        return Ok(prefix_matches[0].value.clone());
    }
    let valid = option
        .options
        .iter()
        .map(|c| c.value.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "Invalid value '{}' for '{}' ({}). Valid values: {}",
        clean, option.id, option.name, valid
    ))
}

pub fn resolved_config_from_options(options: &[SessionConfigOption]) -> ResolvedSessionConfig {
    let model = options
        .iter()
        .find(|o| is_model_config_option(o))
        .map(|o| o.current_value.clone());
    let mode = options
        .iter()
        .find(|o| is_mode_config_option(o))
        .map(|o| o.current_value.clone());
    let thought = options
        .iter()
        .find(|o| is_thought_config_option(o))
        .map(|o| o.current_value.clone());
    let effort = options
        .iter()
        .find(|o| is_effort_config_option(o))
        .map(|o| o.current_value.clone());
    let reasoning = thought.clone().or_else(|| effort.clone());
    let context_mode = options
        .iter()
        .find(|o| is_context_config_option(o))
        .map(|o| o.current_value.clone());
    ResolvedSessionConfig {
        model,
        mode,
        thought_level: thought.or_else(|| reasoning.clone()),
        effort_level: effort.or(reasoning),
        context_mode,
    }
}

/// Fill resolved fields missing from the agent's returned catalog with the
/// session's previously persisted selections. Resume/load responses (and some
/// legacy responses) may omit configOptions entirely or partially; an explicit
/// persisted override must not be wiped just because the catalog was omitted.
fn resolved_config_with_persisted_fallback(
    resolved: ResolvedSessionConfig,
    session: &Session,
) -> ResolvedSessionConfig {
    ResolvedSessionConfig {
        model: resolved.model.or_else(|| session.resolved_model.clone()),
        mode: resolved.mode.or_else(|| session.resolved_mode.clone()),
        thought_level: resolved
            .thought_level
            .or_else(|| session.resolved_thought_level.clone()),
        effort_level: resolved
            .effort_level
            .or_else(|| session.resolved_effort_level.clone()),
        context_mode: resolved
            .context_mode
            .or_else(|| session.resolved_context_mode.clone()),
    }
}

fn override_for_aliases(
    overrides: &HashMap<String, String>,
    aliases: &[&str],
) -> Option<String> {
    let normalized_aliases: Vec<String> = aliases
        .iter()
        .map(|a| normalized_config_key(a))
        .collect();
    overrides.iter().find_map(|(k, v)| {
        let key = normalized_config_key(k);
        if normalized_aliases.iter().any(|a| a == &key) {
            Some(v.clone())
        } else {
            None
        }
    })
}

pub fn resolved_config_with_overrides(
    options: &[SessionConfigOption],
    overrides: &HashMap<String, String>,
) -> ResolvedSessionConfig {
    let mut resolved = resolved_config_from_options(options);
    if resolved.model.is_none() {
        resolved.model = override_for_aliases(overrides, &["model"]);
    }
    if resolved.mode.is_none() {
        resolved.mode = override_for_aliases(
            overrides,
            &["mode", "permission_mode", "permissionMode", "approval_mode"],
        );
    }
    if resolved.thought_level.is_none() {
        resolved.thought_level = override_for_aliases(
            overrides,
            &["thought", "thought_level", "thoughtLevel", "thinking", "thinking_level"],
        );
    }
    if resolved.effort_level.is_none() {
        resolved.effort_level = override_for_aliases(
            overrides,
            &["effort", "effort_level", "effortLevel", "reasoning_effort", "reasoningEffort"],
        );
    }
    if resolved.thought_level.is_none() {
        resolved.thought_level = resolved.effort_level.clone();
    }
    if resolved.effort_level.is_none() {
        resolved.effort_level = resolved.thought_level.clone();
    }
    if resolved.context_mode.is_none() {
        resolved.context_mode = override_for_aliases(
            overrides,
            &["context", "context_mode", "contextMode", "compact", "compaction"],
        );
    }
    resolved
}

/// Cache key + remote identifiers for a remote-bound session's agent config catalog.
async fn remote_config_target_for_session(
    db: &Db,
    session: &Session,
) -> Option<(String, String, String)> {
    let node_id = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let agent_id = match session
        .remote_agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => id.to_string(),
        None => crate::worker_nodes::get_worker_node(db, &node_id)
            .await
            .ok()?
            .default_agent_connection_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())?,
    };
    Some((
        format!("remote-config:{}:{}", node_id, agent_id),
        node_id,
        agent_id,
    ))
}

/// Resolve the effective config option catalog for a session:
/// live cached options, else probed/cached agent options composed with the
/// session's persisted resolved config (or defaults for brand-new chats) and
/// persisted session overrides. When `probe_timeout` is set and no cached catalog
/// exists, a short live probe is attempted (failures fall back to empty).
///
/// For a live cached agent session, `cached.config_options` is authoritative and
/// pending overrides are NOT re-applied over it (rejected live changes stay rejected).
/// For remote-worker-bound sessions, the catalog is fetched from the worker's agent
/// probe (cached in `probed_options` under a remote-scoped key) and local session
/// config/overrides are applied on top.
pub async fn resolve_session_config_options(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    probe_timeout: Option<std::time::Duration>,
) -> Vec<SessionConfigOption> {
    resolve_session_config_options_with_sink(db, acp_manager, session, probe_timeout, None).await
}

pub async fn resolve_session_config_options_with_sink(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    probe_timeout: Option<std::time::Duration>,
    sink: Option<Arc<dyn EventSink>>,
) -> Vec<SessionConfigOption> {
    let live = acp_manager.sessions.lock().await.get(&session.id).cloned();
    if let Some(cached) = live {
        return cached.config_options.clone();
    }

    if let Some((cache_key, node_id, remote_agent_id)) =
        remote_config_target_for_session(db, session).await
    {
        let mut options = acp_manager
            .probed_options
            .lock()
            .await
            .get(&cache_key)
            .cloned()
            .unwrap_or_default();
        if options.is_empty() {
            if let Some(timeout) = probe_timeout {
                let remote_working_dir = session.remote_working_dir.clone();
                if let Ok(Ok(probed)) = tokio::time::timeout(
                    timeout,
                    crate::worker_nodes::probe_worker_agent_config_options(
                        db,
                        &acp_manager.secret_store,
                        &node_id,
                        &remote_agent_id,
                        remote_working_dir.as_deref(),
                    ),
                )
                .await
                {
                    if !probed.is_empty() {
                        acp_manager
                            .probed_options
                            .lock()
                            .await
                            .insert(cache_key.clone(), probed.clone());
                        options = probed;
                    }
                }
            }
        }
        if options.is_empty() {
            return options;
        }
        if session_has_persisted_resolved_config(session) {
            apply_persisted_resolved_config_to_options(&mut options, session);
        }
        let overrides = get_session_config_overrides(db, acp_manager, &session.id).await;
        apply_config_option_values(&mut options, &overrides);
        return options;
    }

    let Some(agent_id) = session
        .agent_connection_id
        .clone()
        .filter(|s| !s.trim().is_empty())
    else {
        return Vec::new();
    };
    let project = match session.project_id.as_deref() {
        Some(pid) => fetch_project(db, pid).await.ok(),
        None => None,
    };
    let agent = fetch_agent_connection(db, &agent_id).await.ok();
    let cwd = agent
        .as_ref()
        .map(|a| resolve_session_working_dir(session, project.as_ref(), &a.config));

    let runtime = acp_manager.catalog_runtime();
    let mut options = match probe_agent_config_options_internal(
        db,
        &runtime,
        agent_id,
        cwd.as_deref(),
        probe_timeout,
        sink,
        Some(session.id.clone()),
    )
    .await
    {
        Ok(opts) => opts,
        Err(_) => Vec::new(),
    };

    if options.is_empty() {
        return options;
    }

    let overrides = get_session_config_overrides(db, acp_manager, &session.id).await;
    apply_effective_session_config_to_options(
        db,
        session,
        agent.as_ref(),
        project.as_ref(),
        &overrides,
        &mut options,
    )
    .await;

    options
}

pub async fn persist_session_resolved_config(
    db: &Db,
    session_id: &str,
    resolved: &ResolvedSessionConfig,
) {
    let _ = query(
        "UPDATE sessions SET resolved_model = ?, active_model = COALESCE(?, active_model), resolved_mode = ?, resolved_thought_level = ?, resolved_effort_level = ?, resolved_context_mode = ? WHERE id = ?",
    )
    .bind(&resolved.model)
    .bind(&resolved.model)
    .bind(&resolved.mode)
    .bind(&resolved.thought_level)
    .bind(&resolved.effort_level)
    .bind(&resolved.context_mode)
    .bind(session_id)
    .execute(db)
    .await;
}

/// Parse the `sessions.config_overrides` JSON column (option id -> value).
pub fn parse_session_config_overrides(raw: &str) -> HashMap<String, String> {
    serde_json::from_str::<HashMap<String, String>>(raw.trim()).unwrap_or_default()
}

/// True when the session has any persisted resolved config (i.e. it is not a
/// brand-new chat that should inherit agent/project/connector defaults).
pub fn session_has_persisted_resolved_config(session: &Session) -> bool {
    [
        session.resolved_model.as_deref(),
        session.resolved_mode.as_deref(),
        session.resolved_thought_level.as_deref(),
        session.resolved_effort_level.as_deref(),
        session.resolved_context_mode.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(|value| !value.trim().is_empty())
}

pub async fn load_persisted_session_overrides(
    db: &Db,
    session_id: &str,
) -> HashMap<String, String> {
    match sqlx::query_scalar::<_, String>("SELECT config_overrides FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(db)
        .await
    {
        Ok(Some(raw)) => parse_session_config_overrides(&raw),
        _ => HashMap::new(),
    }
}

async fn session_config_override_lock(
    locks: &Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
    session_id: &str,
) -> Arc<TokioMutex<()>> {
    let mut map = locks.lock().await;
    map.entry(session_id.to_string())
        .or_insert_with(|| Arc::new(TokioMutex::new(())))
        .clone()
}

async fn get_cached_or_loaded_overrides(
    overrides: &Arc<TokioMutex<HashMap<String, HashMap<String, String>>>>,
    locks: &Arc<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>>,
    session_id: &str,
    load_persisted: impl Future<Output = HashMap<String, String>>,
) -> HashMap<String, String> {
    let lock = session_config_override_lock(locks, session_id).await;
    let _guard = lock.lock().await;
    if let Some(cached) = overrides.lock().await.get(session_id).cloned() {
        return cached;
    }
    let loaded = load_persisted.await;
    let mut map = overrides.lock().await;
    // Merge rather than overwrite: any in-memory keys already present are
    // authoritative and must not be lost to a stale DB snapshot.
    let mut merged = loaded;
    if let Some(existing) = map.get(session_id).cloned() {
        for (key, value) in existing {
            merged.insert(key, value);
        }
    }
    map.insert(session_id.to_string(), merged.clone());
    merged
}

/// Lazily load per-session config overrides from the DB into the in-memory cache.
/// Cache loads and writes are serialized per session; a lazy load merges instead
/// of overwriting any concurrent in-memory keys.
pub async fn get_session_config_overrides(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> HashMap<String, String> {
    let db_clone = db.clone();
    let session_id_owned = session_id.to_string();
    get_cached_or_loaded_overrides(
        &acp_manager.session_config_overrides,
        &acp_manager.session_config_override_locks,
        session_id,
        async move { load_persisted_session_overrides(&db_clone, &session_id_owned).await },
    )
    .await
}

async fn load_session_overrides_for_runtime(
    db: &Db,
    runtime: &AgentCatalogRuntime,
    session_id: &str,
) -> HashMap<String, String> {
    let db_clone = db.clone();
    let session_id_owned = session_id.to_string();
    get_cached_or_loaded_overrides(
        &runtime.session_config_overrides,
        &runtime.session_config_override_locks,
        session_id,
        async move { load_persisted_session_overrides(&db_clone, &session_id_owned).await },
    )
    .await
}

pub async fn persist_session_config_overrides(
    db: &Db,
    session_id: &str,
    overrides: &HashMap<String, String>,
) -> Result<(), String> {
    let raw = if overrides.is_empty() {
        "{}".to_string()
    } else {
        serde_json::to_string(overrides).map_err(|e| e.to_string())?
    };
    query("UPDATE sessions SET config_overrides = ? WHERE id = ?")
        .bind(&raw)
        .bind(session_id)
        .execute(db)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

async fn write_session_config_overrides_or_log(
    db: &Db,
    session_id: &str,
    overrides: &HashMap<String, String>,
) -> bool {
    match persist_session_config_overrides(db, session_id, overrides).await {
        Ok(()) => true,
        Err(err) => {
            eprintln!(
                "[acp] failed to persist config overrides for session {}: {}",
                session_id, err
            );
            false
        }
    }
}

/// Base map for an override write: persisted DB keys unioned with the current
/// in-memory cache (memory wins). Callers must hold the per-session override lock.
async fn load_override_write_base_locked(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> HashMap<String, String> {
    let persisted = load_persisted_session_overrides(db, session_id).await;
    let cached = acp_manager
        .session_config_overrides
        .lock()
        .await
        .get(session_id)
        .cloned();
    let mut merged = persisted;
    if let Some(cached) = cached {
        for (key, value) in cached {
            merged.insert(key, value);
        }
    }
    merged
}

pub async fn set_session_config_override(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    config_id: &str,
    value: &str,
) {
    let lock =
        session_config_override_lock(&acp_manager.session_config_override_locks, session_id).await;
    let _guard = lock.lock().await;
    let mut merged = load_override_write_base_locked(db, acp_manager, session_id).await;
    merged.insert(config_id.to_string(), value.to_string());
    if write_session_config_overrides_or_log(db, session_id, &merged).await {
        acp_manager
            .session_config_overrides
            .lock()
            .await
            .insert(session_id.to_string(), merged);
    }
}

pub async fn merge_session_config_overrides(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    overrides: &[(String, String)],
) {
    if overrides.is_empty() {
        return;
    }
    let lock =
        session_config_override_lock(&acp_manager.session_config_override_locks, session_id).await;
    let _guard = lock.lock().await;
    let mut merged = load_override_write_base_locked(db, acp_manager, session_id).await;
    for (config_id, value) in overrides {
        merged.insert(config_id.clone(), value.clone());
    }
    if write_session_config_overrides_or_log(db, session_id, &merged).await {
        acp_manager
            .session_config_overrides
            .lock()
            .await
            .insert(session_id.to_string(), merged);
    }
}

pub async fn remove_session_config_overrides(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    config_ids: &[String],
) {
    if config_ids.is_empty() {
        return;
    }
    let lock =
        session_config_override_lock(&acp_manager.session_config_override_locks, session_id).await;
    let _guard = lock.lock().await;
    let mut merged = load_override_write_base_locked(db, acp_manager, session_id).await;
    for config_id in config_ids {
        merged.remove(config_id);
    }
    if write_session_config_overrides_or_log(db, session_id, &merged).await {
        let mut map = acp_manager.session_config_overrides.lock().await;
        if merged.is_empty() {
            map.remove(session_id);
        } else {
            map.insert(session_id.to_string(), merged);
        }
    }
}

pub async fn clear_session_config_overrides(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) {
    let lock =
        session_config_override_lock(&acp_manager.session_config_override_locks, session_id).await;
    let _guard = lock.lock().await;
    let empty = HashMap::new();
    if write_session_config_overrides_or_log(db, session_id, &empty).await {
        acp_manager
            .session_config_overrides
            .lock()
            .await
            .remove(session_id);
    }
}

fn apply_resolved_value_to_option(
    options: &mut [SessionConfigOption],
    value: Option<&str>,
    matches: impl Fn(&SessionConfigOption) -> bool,
) {
    let Some(value) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    if let Some(option) = options.iter_mut().find(|opt| matches(opt)) {
        option.current_value = value.to_string();
    }
}

/// Apply a session's persisted resolved selections (from `sessions.resolved_*`)
/// onto a catalog. Values absent from the current catalog choices are still
/// written onto the matching option (displayed as stale) rather than dropped.
pub fn apply_persisted_resolved_config_to_options(
    options: &mut [SessionConfigOption],
    session: &Session,
) {
    apply_resolved_value_to_option(options, session.resolved_model.as_deref(), is_model_config_option);
    apply_resolved_value_to_option(options, session.resolved_mode.as_deref(), is_mode_config_option);
    let thought_value = session
        .resolved_thought_level
        .as_deref()
        .or(session.resolved_effort_level.as_deref());
    apply_resolved_value_to_option(options, thought_value, is_thought_config_option);
    let effort_value = session
        .resolved_effort_level
        .as_deref()
        .or(session.resolved_thought_level.as_deref());
    apply_resolved_value_to_option(options, effort_value, is_effort_config_option);
    apply_resolved_value_to_option(
        options,
        session.resolved_context_mode.as_deref(),
        is_context_config_option,
    );
}

/// Compose a catalog with the session's effective config:
/// - agent/project defaults + connector defaults as a base,
/// - persisted resolved values on top (so a persisted session model always wins
///   over agent/project defaults, including when the catalog's currentValue came
///   from another session),
/// - persisted/loaded session overrides last.
/// Returns whether the session had persisted resolved config.
pub async fn apply_effective_session_config_to_options(
    db: &Db,
    session: &Session,
    agent: Option<&AgentConnection>,
    project: Option<&Project>,
    overrides: &HashMap<String, String>,
    options: &mut [SessionConfigOption],
) -> bool {
    let had_resolved = session_has_persisted_resolved_config(session);
    let connector_defaults =
        crate::connectors::get_connector_default_config_options_for_session(db, &session.id).await;
    if let Some(agent) = agent {
        let agent_defaults = parse_default_config_options_map(&agent.default_config_options);
        let project_defaults = project
            .map(|p| parse_default_config_options_map(&p.default_config_options))
            .unwrap_or_default();
        let resolved_defaults = resolve_default_config_options_for_catalog(
            options,
            &[&agent_defaults, &project_defaults, &connector_defaults],
        );
        apply_config_option_values(options, &resolved_defaults);
    } else {
        let resolved_defaults =
            resolve_default_config_options_for_catalog(options, &[&connector_defaults]);
        apply_config_option_values(options, &resolved_defaults);
    }
    if had_resolved {
        apply_persisted_resolved_config_to_options(options, session);
    }
    apply_config_option_values(options, overrides);
    had_resolved
}

pub async fn list_pending_permission_events(acp_manager: &AcpSessionManager) -> Vec<Value> {
    acp_manager
        .pending_permissions
        .lock()
        .await
        .values()
        .map(|p| {
            let mut payload = p.event_payload.clone();
            cap_pending_permission_payload(&mut payload);
            payload
        })
        .collect()
}

fn cap_json_strings(value: &mut Value) {
    match value {
        Value::String(s) => {
            if s.len() > MAX_PENDING_PERMISSION_STRING_BYTES {
                let capped = cap_live_text_head(s, MAX_PENDING_PERMISSION_STRING_BYTES);
                *s = capped;
            }
        }
        Value::Array(items) => {
            if items.len() > MAX_PENDING_PERMISSION_CONTAINER_ITEMS {
                items.truncate(MAX_PENDING_PERMISSION_CONTAINER_ITEMS);
            }
            for item in items.iter_mut() {
                cap_json_strings(item);
            }
        }
        Value::Object(map) => {
            if map.len() > MAX_PENDING_PERMISSION_CONTAINER_ITEMS {
                let keep: HashSet<String> = map
                    .keys()
                    .take(MAX_PENDING_PERMISSION_CONTAINER_ITEMS)
                    .cloned()
                    .collect();
                map.retain(|key, _| keep.contains(key));
            }
            for child in map.values_mut() {
                cap_json_strings(child);
            }
        }
        _ => {}
    }
}

pub fn cap_pending_permission_payload(payload: &mut Value) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    for key in ["rawInput", "raw_input", "args", "toolName", "tool_name", "title"] {
        if let Some(value) = obj.get_mut(key) {
            cap_json_strings(value);
        }
    }
}

fn cap_live_subagent_field_head(field: &mut Option<String>) {
    if let Some(value) = field.as_mut() {
        if value.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
            *value = cap_live_text_head(value, MAX_LIVE_SUBAGENT_FIELD_BYTES);
        }
    }
}

fn cap_live_subagent_field_tail(field: &mut Option<String>) {
    if let Some(value) = field.as_mut() {
        if value.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
            *value = cap_live_text_tail(value, MAX_LIVE_SUBAGENT_FIELD_BYTES);
        }
    }
}

pub fn normalize_live_compaction(compaction: &mut PersistedCompaction) {
    cap_live_subagent_field_head(&mut compaction.summary);
    cap_live_subagent_field_head(&mut compaction.error);
}

pub fn normalize_plan_entries(entries: &mut Vec<PlanEntry>) {
    if entries.len() > MAX_PLAN_ENTRIES {
        entries.truncate(MAX_PLAN_ENTRIES);
    }
    for entry in entries.iter_mut() {
        if entry.content.len() > MAX_PLAN_ENTRY_CONTENT_BYTES {
            entry.content = cap_live_text_head(&entry.content, MAX_PLAN_ENTRY_CONTENT_BYTES);
        }
        if entry.status.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
            entry.status = cap_live_text_head(&entry.status, MAX_LIVE_SUBAGENT_FIELD_BYTES);
        }
        if let Some(priority) = entry.priority.as_mut() {
            if priority.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
                *priority = cap_live_text_head(priority, MAX_LIVE_SUBAGENT_FIELD_BYTES);
            }
        }
    }
}

fn normalize_live_subagent(subagent: &mut PersistedSubagent) {
    cap_live_subagent_field_head(&mut subagent.title);
    cap_live_subagent_field_head(&mut subagent.description);
    cap_live_subagent_field_head(&mut subagent.cwd);
    cap_live_subagent_field_head(&mut subagent.stop_reason);
    cap_live_subagent_field_head(&mut subagent.error);
    cap_live_subagent_field_head(&mut subagent.prompt);
    cap_live_subagent_field_tail(&mut subagent.output);
}

fn normalize_live_state_payload(mut live: SessionLiveState) -> SessionLiveState {
    for entry in &mut live.console_entries {
        if entry.text.len() > MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES {
            entry.text = cap_session_console_entry_text(&entry.text);
        }
    }
    for entry in &mut live.acp_logs {
        cap_acp_log_entry(entry);
    }
    normalize_plan_entries(&mut live.plan);
    for compaction in &mut live.compactions {
        normalize_live_compaction(compaction);
    }
    for tc in &mut live.tool_calls {
        tc.title = cap_live_tool_title(std::mem::take(&mut tc.title));
        tc.name = tc.name.take().map(cap_live_tool_title);
        tc.command = tc.command.take().map(cap_live_tool_command);
        tc.output = tc.output.take().map(cap_live_tool_output);
    }
    for subagent in &mut live.subagents {
        normalize_live_subagent(subagent);
    }
    for payload in &mut live.pending_permissions {
        cap_pending_permission_payload(payload);
    }
    live
}

pub async fn get_session_live_state(
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Option<SessionLiveState> {
    let pending_permissions: Vec<Value> = acp_manager
        .pending_permissions
        .lock()
        .await
        .values()
        .filter(|p| {
            p.session_id == session_id
                || p.event_payload
                    .get("parentSessionId")
                    .and_then(|v| v.as_str())
                    == Some(session_id.as_str())
        })
        .map(|p| p.event_payload.clone())
        .collect();

    let console_entries = acp_manager.get_console_entries(&session_id);
    let acp_logs = acp_manager.get_acp_logs(&session_id);
    let completion = acp_manager.get_completion_state(&session_id);

    let entry = acp_manager
        .active_turns
        .lock()
        .ok()
        .and_then(|map| map.get(&session_id).cloned());

    if let Some(entry) = entry {
        let streaming_text = entry
            .streaming_text
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let streaming_thought = entry
            .streaming_thought
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let tool_calls = entry
            .tool_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let plan = entry.plan.lock().map(|g| g.clone()).unwrap_or_default();
        let subagents = entry
            .subagents
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let compactions = entry
            .compactions
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        return Some(normalize_live_state_payload(SessionLiveState {
            session_id,
            is_running: true,
            started_at_ms: entry.started_at_ms,
            streaming_text,
            streaming_thought,
            tool_calls,
            plan,
            subagents,
            compactions,
            pending_permissions,
            console_entries,
            acp_logs,
            completion_state: Some("running".to_string()),
            completion_error: None,
            failure_category: None,
        }));
    }

    if acp_manager.pending_messages.is_dispatching(&session_id) {
        return Some(normalize_live_state_payload(SessionLiveState {
            session_id,
            is_running: true,
            started_at_ms: 0,
            streaming_text: String::new(),
            streaming_thought: String::new(),
            tool_calls: Vec::new(),
            plan: Vec::new(),
            subagents: Vec::new(),
            compactions: Vec::new(),
            pending_permissions,
            console_entries,
            acp_logs,
            completion_state: Some("running".to_string()),
            completion_error: None,
            failure_category: None,
        }));
    }

    if !pending_permissions.is_empty()
        || !console_entries.is_empty()
        || !acp_logs.is_empty()
        || completion.is_some()
    {
        let (completion_state, completion_error, failure_category) = match completion {
            Some(record) => (
                Some(record.state),
                record.error,
                record.failure_category,
            ),
            None => (None, None, None),
        };
        return Some(normalize_live_state_payload(SessionLiveState {
            session_id,
            is_running: false,
            started_at_ms: 0,
            streaming_text: String::new(),
            streaming_thought: String::new(),
            tool_calls: Vec::new(),
            plan: Vec::new(),
            subagents: Vec::new(),
            compactions: Vec::new(),
            pending_permissions,
            console_entries,
            acp_logs,
            completion_state,
            completion_error,
            failure_category,
        }));
    }

    None
}

fn fill_live_completion_from_session(live: &mut SessionLiveState, session: &Session) {
    if live.is_running {
        live.completion_state = Some("running".to_string());
        live.completion_error = None;
        live.failure_category = None;
        return;
    }
    if live.completion_state.is_none() {
        if let Some(state) = session.completion_state.clone() {
            live.completion_state = Some(state);
            live.completion_error = session.completion_error.clone();
            live.failure_category = session.failure_category.clone();
        }
    }
}

/// Same as `get_session_live_state`, but when the session is bound to a remote worker node
/// with an established `remote_session_id`, also merges/fetches live state and buffered
/// ACP logs/console entries from the remote peer if local hub buffers are empty or not running.
pub async fn get_session_live_state_for_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Option<SessionLiveState> {
    let mut local = get_session_live_state(acp_manager, session_id.clone()).await;

    let session = match fetch_session(db, &session_id).await {
        Ok(s) => s,
        Err(_) => return local,
    };
    if let Some(live) = &mut local {
        fill_live_completion_from_session(live, &session);
    }
    let has_remote_binding = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        && session
            .remote_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
    if !has_remote_binding {
        return local;
    }

    let need_remote = match local.as_ref() {
        None => true,
        Some(l) => !l.is_running || l.acp_logs.is_empty() || l.console_entries.is_empty(),
    };
    if !need_remote {
        return local;
    }

    let Ok(Some(mut remote)) =
        crate::worker::remote_session::fetch_remote_session_live_state(db, acp_manager, &session)
            .await
    else {
        return local;
    };
    remote = normalize_live_state_payload(remote);

    // Hydrate hub buffers when empty so subsequent calls / switches are instant.
    if local
        .as_ref()
        .map(|l| l.console_entries.is_empty())
        .unwrap_or(true)
    {
        for entry in &remote.console_entries {
            acp_manager.push_console_entry(entry.clone());
        }
    }
    if local
        .as_ref()
        .map(|l| l.acp_logs.is_empty())
        .unwrap_or(true)
    {
        for entry in &remote.acp_logs {
            acp_manager.push_acp_log(entry.clone());
        }
    }

    match local {
        None => {
            let mut remote = remote;
            fill_live_completion_from_session(&mut remote, &session);
            Some(remote)
        }
        Some(mut l) => {
            if l.console_entries.is_empty() && !remote.console_entries.is_empty() {
                l.console_entries = remote.console_entries;
            }
            if l.acp_logs.is_empty() && !remote.acp_logs.is_empty() {
                l.acp_logs = remote.acp_logs;
            }
            if l.pending_permissions.is_empty() && !remote.pending_permissions.is_empty() {
                l.pending_permissions = remote.pending_permissions;
            }
            if !l.is_running && remote.is_running {
                l.is_running = true;
                l.started_at_ms = remote.started_at_ms;
                l.streaming_text = remote.streaming_text;
                l.streaming_thought = remote.streaming_thought;
                l.tool_calls = remote.tool_calls;
                l.plan = remote.plan;
                l.subagents = remote.subagents;
                l.compactions = remote.compactions;
            }
            fill_live_completion_from_session(&mut l, &session);
            Some(l)
        }
    }
}

/// Clears buffered ACP console/log entries for a session locally and, for remote-bound
/// sessions, best-effort forwards the clear request to the remote worker peer.
pub async fn clear_session_logs_for_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    scope: Option<String>,
) -> Result<(), String> {
    acp_manager.clear_session_logs_scoped(&session_id, scope.as_deref());
    if let Ok(session) = fetch_session(db, &session_id).await {
        let has_remote_binding = session
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
            && session
                .remote_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some();
        if has_remote_binding {
            let _ = crate::worker::remote_session::clear_remote_session_logs(
                db,
                acp_manager,
                &session,
                scope.as_deref(),
            )
            .await;
        }
    }
    Ok(())
}

pub async fn list_active_sessions(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<ActiveSessionsSummary, String> {
    let prompt_session_ids: Vec<String> = acp_manager
        .active_turns
        .lock()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    let task_session_ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM queued_tasks WHERE status = 'running' AND session_id IS NOT NULL AND session_id != ''",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    let teamwork_session_ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM teamwork_runs WHERE status IN ('planning', 'running', 'synthesizing', 'paused')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    let mut perm_ids = HashSet::<String>::new();
    for p in acp_manager.pending_permissions.lock().await.values() {
        if !p.session_id.is_empty() {
            perm_ids.insert(p.session_id.clone());
        }
        if let Some(parent_id) = p
            .event_payload
            .get("parentSessionId")
            .and_then(|v| v.as_str())
        {
            if !parent_id.is_empty() {
                perm_ids.insert(parent_id.to_string());
            }
        }
    }
    let pending_permission_session_ids: Vec<String> = perm_ids.into_iter().collect();
    Ok(ActiveSessionsSummary {
        prompt_session_ids,
        teamwork_session_ids,
        task_session_ids,
        pending_permission_session_ids,
    })
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

pub async fn create_project(
    db: &Db,
    name: String,
    description: String,
    instructions: String,
    working_dir: String,
    default_agent_connection_id: Option<String>,
    default_config_options: Option<String>,
    permission_policy: Option<String>,
) -> Result<Project, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let resolved_default_agent_id = match default_agent_connection_id {
        Some(agent_id) => Some(agent_id),
        None => fetch_default_agent_id(db).await,
    };
    let config_opts_json = default_config_options.unwrap_or_else(|| "{}".to_string());
    let policy = permission_policy.unwrap_or_else(|| "ask".to_string());
    query(
        "INSERT INTO projects (id, name, description, instructions, working_dir, default_agent_connection_id, default_config_options, permission_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(&description)
    .bind(&instructions)
    .bind(&working_dir)
    .bind(&resolved_default_agent_id)
    .bind(&config_opts_json)
    .bind(&policy)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_projects(db: &Db) -> Result<Vec<Project>, String> {
    query_as::<_, Project>(
        "SELECT * FROM projects ORDER BY pinned DESC, sort_order ASC, updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn update_project_metadata(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    id: String,
    input: crate::models::UpdateProjectMetadataInput,
) -> Result<Project, String> {
    let lifecycle_changed = input.lifecycle_status.is_some();
    let updated = crate::db::update_project_metadata(db, &id, input).await?;
    crate::activity::emit_project_activity_updated(db, acp_manager, sink, &updated.id).await;
    if lifecycle_changed {
        crate::notifications::emit_inbox_updated(
            sink,
            "project_lifecycle_updated",
            Some(&updated.id),
            None,
        );
    }
    Ok(updated)
}

pub async fn set_project_lifecycle_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    id: String,
    lifecycle_status: String,
) -> Result<Project, String> {
    update_project_metadata(
        db,
        acp_manager,
        sink,
        id,
        crate::models::UpdateProjectMetadataInput {
            lifecycle_status: Some(lifecycle_status),
            ..Default::default()
        },
    )
    .await
}

pub async fn set_project_pinned(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    id: String,
    pinned: bool,
) -> Result<Project, String> {
    update_project_metadata(
        db,
        acp_manager,
        sink,
        id,
        crate::models::UpdateProjectMetadataInput {
            pinned: Some(pinned),
            ..Default::default()
        },
    )
    .await
}

pub async fn set_project_group(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    id: String,
    group_name: Option<String>,
) -> Result<Project, String> {
    update_project_metadata(
        db,
        acp_manager,
        sink,
        id,
        crate::models::UpdateProjectMetadataInput {
            group_name: Some(group_name),
            ..Default::default()
        },
    )
    .await
}

pub async fn reorder_projects(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_ids: Vec<String>,
) -> Result<Vec<Project>, String> {
    let projects = crate::db::reorder_projects(db, &project_ids).await?;
    for pid in &project_ids {
        let trimmed = pid.trim();
        if !trimmed.is_empty() {
            crate::activity::emit_project_activity_updated(db, acp_manager, sink, trimmed).await;
        }
    }
    Ok(projects)
}

pub async fn get_project(db: &Db, id: String) -> Result<Project, String> {
    query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn update_project(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
    name: String,
    description: String,
    instructions: String,
    working_dir: String,
    default_agent_connection_id: Option<String>,
    default_config_options: Option<String>,
    permission_policy: Option<String>,
) -> Result<Project, String> {
    let existing = fetch_project(db, &id).await?;
    let working_dir_changed = existing.working_dir != working_dir;
    let config_opts_json = default_config_options.unwrap_or(existing.default_config_options);
    let policy = permission_policy.unwrap_or(existing.permission_policy);

    let now = Utc::now();
    query(
        "UPDATE projects SET name = ?, description = ?, instructions = ?, working_dir = ?, default_agent_connection_id = ?, default_config_options = ?, permission_policy = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&name)
    .bind(&description)
    .bind(&instructions)
    .bind(&working_dir)
    .bind(&default_agent_connection_id)
    .bind(&config_opts_json)
    .bind(&policy)
    .bind(&now)
    .bind(&id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if working_dir_changed {
        let session_ids: Vec<(String,)> = query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(&id)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;

        let stale_clients: Vec<Arc<AcpClient>> = {
            let mut map = acp_manager.sessions.lock().await;
            session_ids
                .iter()
                .filter_map(|(sid,)| map.remove(sid).map(|cached| cached.client))
                .collect()
        };

        for client in stale_clients {
            let _ = client.close().await;
        }

        query("UPDATE sessions SET acp_session_id = NULL WHERE project_id = ?")
            .bind(&id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_project(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
) -> Result<(), String> {
    let session_ids: Vec<(String,)> =
        query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(&id)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;
    let ids: Vec<String> = session_ids.into_iter().map(|(sid,)| sid).collect();

    // Abort any running queued tasks for this project before deleting.
    if let Ok(running_task_ids) = query_as::<_, (String,)>(
        "SELECT id FROM queued_tasks WHERE project_id = ? AND status = 'running'",
    )
    .bind(&id)
    .fetch_all(db)
    .await
    {
        for (tid,) in running_task_ids {
            let _ = crate::task_queue::abort_running_task_handle(&tid);
        }
    }

    // Cancel any active teamwork runs linked to sessions in this project and close
    // cached ACP clients / active turns / PTYs so nothing stays alive in memory.
    for sid in &ids {
        if let Ok(runs) = query_as::<_, (String, String)>(
            "SELECT id, status FROM teamwork_runs WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        {
            for (run_id, status) in runs {
                if !crate::teamwork::engine::is_terminal_run_status(&status) {
                    if let Some(tx) = acp_manager.teamwork_cancel_tokens.lock().await.get(&run_id) {
                        let _ = tx.send(true);
                    }
                    acp_manager.task_tokens.revoke_for_run(&run_id).await;
                }
            }
        }
        acp_manager.cleanup_deleted_session_state(db, sid).await;
    }
    if let Ok(mut active) = acp_manager.active_turns.lock() {
        for sid in &ids {
            active.remove(sid);
        }
    }

    let _ = acp_manager
        .clear_pending_permissions_for_project(&id, &ids)
        .await;
    let now = Utc::now();
    let _ = query(
        "UPDATE notifications
         SET dismissed_at = COALESCE(dismissed_at, ?),
             read_at = COALESCE(read_at, ?)
         WHERE dismissed_at IS NULL AND project_id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(db)
    .await;
    if !ids.is_empty() {
        for sid in &ids {
            let _ = query(
                "UPDATE notifications
                 SET dismissed_at = COALESCE(dismissed_at, ?),
                     read_at = COALESCE(read_at, ?)
                 WHERE dismissed_at IS NULL AND session_id = ?",
            )
            .bind(now)
            .bind(now)
            .bind(sid)
            .execute(db)
            .await;
        }
        let _ = crate::attachments::delete_attachments_for_sessions(
            db,
            &acp_manager.attachment_store,
            &ids,
        )
        .await;
        let _ = crate::ui_preferences::remove_pinned_sessions(db, &ids, None).await;
        let _ = crate::worktree::prune_checkpoints_for_sessions(db, &ids).await;
    }

    query("DELETE FROM memories WHERE scope = 'project' AND project_id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    query("DELETE FROM projects WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

pub async fn create_skill(
    db: &Db,
    project_id: String,
    name: String,
    content: String,
) -> Result<Skill, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query("INSERT INTO skills (id, project_id, name, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&id)
        .bind(&project_id)
        .bind(&name)
        .bind(&content)
        .bind(&now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    query_as::<_, Skill>("SELECT * FROM skills WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_skills_for_project(db: &Db, project_id: String) -> Result<Vec<Skill>, String> {
    query_as::<_, Skill>("SELECT * FROM skills WHERE project_id = ? ORDER BY created_at ASC")
        .bind(&project_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn update_skill(
    db: &Db,
    id: String,
    name: String,
    content: String,
) -> Result<Skill, String> {
    query("UPDATE skills SET name = ?, content = ? WHERE id = ?")
        .bind(&name)
        .bind(&content)
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    query_as::<_, Skill>("SELECT * FROM skills WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_skill(db: &Db, id: String) -> Result<(), String> {
    query("DELETE FROM skills WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Agent Skills (agentskills.io SKILL.md discovery, CRUD & preferences)
// ---------------------------------------------------------------------------

async fn resolve_project_working_dir(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Option<std::path::PathBuf>, String> {
    let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let project = fetch_project(db, pid).await?;
    let wd = project.working_dir.trim();
    if wd.is_empty() {
        Ok(None)
    } else {
        Ok(Some(std::path::PathBuf::from(wd)))
    }
}

pub async fn list_agent_skills(
    db: &Db,
    project_id: Option<String>,
) -> Result<Vec<crate::skills::AgentSkill>, String> {
    let pid = project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = resolve_project_working_dir(db, pid).await?;
    crate::skills::list_agent_skills_for_dir(db, pid, working_dir.as_deref(), None).await
}

pub async fn get_agent_skill(
    db: &Db,
    skill_key: String,
    project_id: Option<String>,
) -> Result<crate::skills::AgentSkill, String> {
    let pid = project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = resolve_project_working_dir(db, pid).await?;
    crate::skills::get_agent_skill_for_dir(db, &skill_key, pid, working_dir.as_deref(), None).await
}

pub async fn save_agent_skill(
    db: &Db,
    input: crate::skills::SaveAgentSkillInput,
) -> Result<crate::skills::AgentSkill, String> {
    let pid = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = match input.scope {
        crate::skills::SkillScope::Project => {
            if pid.is_none() {
                return Err("projectId is required when saving a project-scoped skill".to_string());
            }
            resolve_project_working_dir(db, pid).await?
        }
        crate::skills::SkillScope::Global => None,
    };
    let mut saved =
        crate::skills::save_agent_skill_to_disk(&input, working_dir.as_deref(), None)?;
    // Apply any existing preference for this skill key
    let prefs = crate::skills::load_skill_preferences(db, pid).await?;
    let mut slice = [saved.clone()];
    crate::skills::apply_skill_preferences(&mut slice, pid, &prefs);
    saved.enabled = slice[0].enabled;
    Ok(saved)
}

pub async fn delete_agent_skill(
    db: &Db,
    scope: crate::skills::SkillScope,
    name: String,
    project_id: Option<String>,
) -> Result<(), String> {
    let pid = project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = match scope {
        crate::skills::SkillScope::Project => {
            if pid.is_none() {
                return Err(
                    "projectId is required when deleting a project-scoped skill".to_string()
                );
            }
            resolve_project_working_dir(db, pid).await?
        }
        crate::skills::SkillScope::Global => None,
    };
    crate::skills::delete_agent_skill_from_disk(scope, &name, working_dir.as_deref(), None)?;
    let skill_key = crate::skills::make_skill_key(scope, crate::skills::SkillSource::Agents, &name);
    let pref_scope = match scope {
        crate::skills::SkillScope::Project => pid,
        crate::skills::SkillScope::Global => None,
    };
    crate::skills::delete_skill_preferences(db, &skill_key, pref_scope).await?;
    Ok(())
}

pub const AGENT_SKILLS_CATALOG_INJECTION_KEY: &str = "agent_skills_catalog_injection_enabled";

pub async fn get_agent_skills_catalog_injection_enabled(db: &Db) -> bool {
    get_app_setting(db, AGENT_SKILLS_CATALOG_INJECTION_KEY)
        .await
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

pub async fn set_agent_skills_catalog_injection_enabled(
    db: &Db,
    enabled: bool,
) -> Result<(), String> {
    let val = if enabled { "true" } else { "false" };
    set_app_setting(db, AGENT_SKILLS_CATALOG_INJECTION_KEY, val).await
}

pub async fn set_agent_skill_enabled(
    db: &Db,
    skill_key: String,
    enabled: bool,
    project_id: Option<String>,
) -> Result<(), String> {
    let pid = project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    crate::skills::set_agent_skill_enabled_pref(db, &skill_key, enabled, pid).await
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

pub async fn create_session(
    db: &Db,
    project_id: Option<String>,
    title: String,
    agent_connection_id: Option<String>,
) -> Result<Session, String> {
    create_session_with_worker(db, project_id, title, agent_connection_id, None).await
}

pub async fn create_session_with_worker(
    db: &Db,
    project_id: Option<String>,
    title: String,
    agent_connection_id: Option<String>,
    worker_opts: Option<crate::worker::CreateSessionWorkerOptions>,
) -> Result<Session, String> {
    create_session_with_worker_and_kind(
        db,
        project_id,
        title,
        agent_connection_id,
        worker_opts,
        None,
    )
    .await
}

pub async fn create_session_with_worker_and_kind(
    db: &Db,
    project_id: Option<String>,
    title: String,
    agent_connection_id: Option<String>,
    worker_opts: Option<crate::worker::CreateSessionWorkerOptions>,
    session_kind: Option<String>,
) -> Result<Session, String> {
    create_session_with_worker_kind_and_parent(
        db,
        project_id,
        title,
        agent_connection_id,
        worker_opts,
        session_kind,
        None,
    )
    .await
}

pub async fn create_session_with_worker_kind_and_parent(
    db: &Db,
    project_id: Option<String>,
    title: String,
    agent_connection_id: Option<String>,
    worker_opts: Option<crate::worker::CreateSessionWorkerOptions>,
    session_kind: Option<String>,
    parent_session_id: Option<String>,
) -> Result<Session, String> {
    let normalized_kind = crate::models::normalize_session_kind(session_kind.as_deref())?;
    let normalized_parent_id = parent_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let worker_node_id = worker_opts
        .as_ref()
        .and_then(|o| o.worker_node_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let (remote_working_dir, remote_sync_mode) = if let Some(ref node_id) = worker_node_id {
        let node = crate::worker_nodes::get_worker_node(db, node_id).await?;
        if !node.enabled {
            return Err(format!("Worker node '{}' is disabled.", node.name));
        }
        let opts = worker_opts.as_ref().unwrap();
        let explicit_dir = opts
            .remote_working_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let explicit_mode =
            crate::models::normalize_remote_sync_mode(opts.remote_sync_mode.as_deref())?;

        let existing_mapping = match project_id.as_deref() {
            Some(pid) => {
                crate::worker_nodes::list_project_node_mappings(db, Some(pid), Some(node_id))
                    .await
                    .ok()
                    .and_then(|mut l| l.pop())
            }
            None => None,
        };

        let final_dir = explicit_dir
            .clone()
            .or_else(|| existing_mapping.as_ref().map(|m| m.remote_working_dir.clone()));

        let final_mode = explicit_mode.or_else(|| {
            if explicit_dir.is_some() {
                Some(crate::models::REMOTE_SYNC_MODE_EXISTING_PATH.to_string())
            } else if let Some(ref m) = existing_mapping {
                if m.sync_strategy == crate::worker_nodes::SYNC_STRATEGY_NONE {
                    Some(crate::models::REMOTE_SYNC_MODE_EXISTING_PATH.to_string())
                } else {
                    Some(crate::models::REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())
                }
            } else {
                Some(crate::models::REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())
            }
        });

        if final_mode.as_deref() == Some(crate::models::REMOTE_SYNC_MODE_EXISTING_PATH)
            && opts.save_project_mapping.unwrap_or(true)
        {
            if let (Some(pid), Some(dir)) = (project_id.as_deref(), final_dir.as_deref()) {
                let _ = crate::worker_nodes::upsert_project_node_mapping(
                    db,
                    crate::worker_nodes::UpsertProjectNodeMappingInput {
                        project_id: pid.to_string(),
                        node_id: node_id.clone(),
                        remote_working_dir: dir.to_string(),
                        sync_strategy: crate::worker_nodes::SYNC_STRATEGY_NONE.to_string(),
                        remote_agent_connection_id: None,
                    },
                )
                .await;
            }
        }

        (final_dir, final_mode)
    } else {
        (None, None)
    };

    let (resolved_agent_id, remote_agent_connection_id) = if worker_node_id.is_some() {
        let remote_aid = agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        (None, remote_aid)
    } else {
        let local_aid = match agent_connection_id {
            Some(id) => Some(id),
            None => match project_id.as_deref() {
                Some(pid) => match fetch_project(db, pid)
                    .await
                    .ok()
                    .and_then(|p| p.default_agent_connection_id)
                {
                    Some(id) => Some(id),
                    None => fetch_default_agent_id(db).await,
                },
                None => fetch_default_agent_id(db).await,
            },
        };
        (local_aid, None)
    };
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, parent_session_id, worker_node_id, remote_session_id, remote_working_dir, remote_sync_mode, remote_agent_connection_id, session_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&title)
    .bind(&resolved_agent_id)
    .bind(None::<&str>)
    .bind(&normalized_parent_id)
    .bind(&worker_node_id)
    .bind(None::<&str>)
    .bind(&remote_working_dir)
    .bind(&remote_sync_mode)
    .bind(&remote_agent_connection_id)
    .bind(&normalized_kind)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn handoff_session_worker(
    db: &Db,
    acp_manager: &AcpSessionManager,
    input: crate::worker::HandoffSessionWorkerInput,
) -> Result<Session, String> {
    crate::worker::remote_session::handoff_session_worker(db, acp_manager, input).await
}

pub async fn list_sessions_for_project(
    db: &Db,
    project_id: String,
) -> Result<Vec<Session>, String> {
    query_as::<_, Session>("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC")
        .bind(&project_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_standalone_sessions(db: &Db) -> Result<Vec<Session>, String> {
    query_as::<_, Session>("SELECT * FROM sessions WHERE project_id IS NULL ORDER BY updated_at DESC")
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn get_session(db: &Db, id: String) -> Result<Session, String> {
    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn update_session_title(db: &Db, id: String, title: String) -> Result<Session, String> {
    let now = Utc::now();
    query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
        .bind(&title)
        .bind(&now)
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn update_session_agent(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
    agent_connection_id: Option<String>,
) -> Result<Session, String> {
    if let Some(cached) = acp_manager.sessions.lock().await.remove(&id) {
        let _ = cached.client.close().await;
    }
    clear_session_config_overrides(db, acp_manager, &id).await;
    acp_manager.session_agent_ids.lock().await.remove(&id);
    acp_manager.session_connect_locks.lock().await.remove(&id);
    acp_manager.clear_session_logs(&id);
    acp_manager.clear_session_memory_versions(&id);
    acp_manager.clear_completion_state(db, &id).await;

    let now = Utc::now();
    query(
        "UPDATE sessions SET agent_connection_id = ?, acp_session_id = NULL, pending_context_mode = NULL, pending_context_payload = NULL, resolved_model = NULL, active_model = NULL, fallback_used = 0, fallback_reason = NULL, original_model = NULL, resolved_mode = NULL, resolved_thought_level = NULL, resolved_effort_level = NULL, resolved_context_mode = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(&agent_connection_id)
    .bind(&now)
    .bind(&id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn update_session_project(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
    project_id: Option<String>,
    apply_project_default_agent: bool,
) -> Result<Session, String> {
    let existing = fetch_session(db, &id).await?;
    let project = match project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };

    if let Some(cached) = acp_manager.sessions.lock().await.remove(&id) {
        let _ = cached.client.close().await;
    }
    if apply_project_default_agent {
        clear_session_config_overrides(db, acp_manager, &id).await;
    }
    acp_manager.session_agent_ids.lock().await.remove(&id);
    acp_manager.session_connect_locks.lock().await.remove(&id);
    acp_manager.clear_session_logs(&id);
    acp_manager.clear_session_memory_versions(&id);
    acp_manager.clear_completion_state(db, &id).await;

    let resolved_agent_id = if apply_project_default_agent {
        match project.as_ref() {
            Some(proj) => match proj.default_agent_connection_id.clone() {
                Some(agent_id) => Some(agent_id),
                None => fetch_default_agent_id(db)
                    .await
                    .or(existing.agent_connection_id.clone()),
            },
            None => fetch_default_agent_id(db)
                .await
                .or(existing.agent_connection_id.clone()),
        }
    } else {
        existing.agent_connection_id.clone()
    };

    let next_title = match (existing.title.trim(), project_id.is_some()) {
        (t, true) if t.eq_ignore_ascii_case("quick chat") => "New chat".to_string(),
        (t, false) if t.eq_ignore_ascii_case("new chat") => "Quick chat".to_string(),
        _ => existing.title.clone(),
    };

    let now = Utc::now();
    if apply_project_default_agent {
        query(
            "UPDATE sessions SET project_id = ?, title = ?, agent_connection_id = ?, acp_session_id = NULL, worktree_path = NULL, worktree_branch = NULL, pending_context_mode = NULL, pending_context_payload = NULL, resolved_model = NULL, resolved_mode = NULL, resolved_thought_level = NULL, resolved_effort_level = NULL, resolved_context_mode = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&project_id)
        .bind(&next_title)
        .bind(&resolved_agent_id)
        .bind(&now)
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    } else {
        query(
            "UPDATE sessions SET project_id = ?, title = ?, agent_connection_id = ?, acp_session_id = NULL, worktree_path = NULL, worktree_branch = NULL, pending_context_mode = NULL, pending_context_payload = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&project_id)
        .bind(&next_title)
        .bind(&resolved_agent_id)
        .bind(&now)
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
) -> Result<(), String> {
    delete_session_with_events(db, acp_manager, None, id).await
}

pub async fn delete_session_with_events(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    id: String,
) -> Result<(), String> {
    let mut worktree_targets: Vec<(Option<String>, Option<String>, Option<String>)> = query_as(
        "SELECT project_id, worktree_path, worktree_branch FROM sessions WHERE id = ? OR parent_session_id = ?",
    )
    .bind(&id)
    .bind(&id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    // Also include any per-run Teamwork integration worktrees owned by the deleted session(s)
    // (in case a session ran multiple Teamwork runs or already had a separate worktree_path).
    let run_integration_worktrees: Vec<(Option<String>, Option<String>, Option<String>)> = query_as(
        "SELECT s.project_id, r.integration_worktree_path, r.integration_branch \
         FROM teamwork_runs r \
         JOIN sessions s ON s.id = r.session_id \
         WHERE (s.id = ? OR s.parent_session_id = ?) \
           AND r.integration_worktree_path IS NOT NULL \
           AND TRIM(r.integration_worktree_path) != ''",
    )
    .bind(&id)
    .bind(&id)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    for (proj_id, int_wt, int_br) in run_integration_worktrees {
        let Some(ref int_wt_str) = int_wt else {
            continue;
        };
        let norm_int = normalize_worktree_path_for_compare(int_wt_str);
        let already_listed = worktree_targets.iter().any(|(_, existing_wt, _)| {
            existing_wt
                .as_deref()
                .map(normalize_worktree_path_for_compare)
                .is_some_and(|n| n == norm_int)
        });
        if !already_listed {
            worktree_targets.push((proj_id, int_wt, int_br));
        }
    }

    let child_ids: Vec<(String,)> =
        query_as("SELECT id FROM sessions WHERE parent_session_id = ?")
            .bind(&id)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;

    let mut deleted_session_ids = vec![id.clone()];
    for (child_id,) in &child_ids {
        deleted_session_ids.push(child_id.clone());
    }

    // Cancel any active teamwork runs and running queued tasks linked to the deleted session(s)
    // BEFORE deleting from `sessions`, because SQLite cascades `teamwork_runs` and sets
    // `queued_tasks.session_id` / `teamwork_run_id` to NULL — which would otherwise leave
    // orphaned `running` tasks stuck in Mission Control.
    let mut linked_teamwork_runs: Vec<(String, String)> = Vec::new();
    for sid in &deleted_session_ids {
        if let Ok(runs) = query_as::<_, (String, String)>(
            "SELECT id, status FROM teamwork_runs WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        {
            linked_teamwork_runs.extend(runs);
        }
        acp_manager
            .teamwork_session_bindings
            .lock()
            .await
            .remove(sid);
    }
    let linked_teamwork_run_ids: Vec<String> = linked_teamwork_runs
        .iter()
        .map(|(run_id, _)| run_id.clone())
        .collect();
    // Mark linked running queued tasks cancelled first so cancelling the linked teamwork run
    // sees they are no longer `running` and preserves the "Linked session was deleted" reason.
    let _ = crate::task_queue::cancel_queued_tasks_for_deleted_sessions(
        db,
        sink,
        &deleted_session_ids,
        &linked_teamwork_run_ids,
    )
    .await;
    for (run_id, status) in linked_teamwork_runs {
        if !crate::teamwork::engine::is_terminal_run_status(&status) {
            if let Some(tx) = acp_manager.teamwork_cancel_tokens.lock().await.get(&run_id) {
                let _ = tx.send(true);
            }
            acp_manager.task_tokens.revoke_for_run(&run_id).await;
            let _ = crate::teamwork::engine::cancel_teamwork_run_db_only(db, sink, &run_id).await;
        }
    }

    // If a teamwork worker session itself is deleted directly, fail its in_progress
    // teamwork task(s) so they are never orphaned in `in_progress` with a NULL worker_session_id.
    let worker_now = Utc::now();
    for sid in &deleted_session_ids {
        if let Ok(worker_tasks) = query_as::<_, (String,)>(
            "SELECT id FROM teamwork_tasks WHERE worker_session_id = ? AND status = 'in_progress'",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        {
            for (tw_task_id,) in worker_tasks {
                if let Some(handle) = acp_manager
                    .teamwork_task_abort_handles
                    .lock()
                    .await
                    .remove(&tw_task_id)
                {
                    handle.abort();
                }
                let _ = query(
                    "UPDATE teamwork_tasks
                     SET status = 'failed',
                         result_summary = COALESCE(result_summary, 'Worker session was deleted'),
                         completed_at = COALESCE(completed_at, ?),
                         updated_at = ?
                     WHERE id = ? AND status = 'in_progress'",
                )
                .bind(&worker_now)
                .bind(&worker_now)
                .bind(&tw_task_id)
                .execute(db)
                .await;
                if let Ok(updated_tw) = crate::teamwork::get_teamwork_task(db, &tw_task_id).await {
                    crate::teamwork::emit_task_updated(sink, &updated_tw);
                }
            }
        }
    }

    for sid in &deleted_session_ids {
        acp_manager
            .workstream_governor
            .cancel_if_queued(sink.cloned(), Some(db), acp_manager, sid)
            .await;
    }

    if let Ok(mut active) = acp_manager.active_turns.lock() {
        for sid in &deleted_session_ids {
            active.remove(sid);
        }
    }

    for (child_id,) in &child_ids {
        acp_manager
            .cleanup_deleted_session_state(db, child_id)
            .await;
    }

    if !child_ids.is_empty() {
        query("DELETE FROM sessions WHERE parent_session_id = ?")
            .bind(&id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    acp_manager.cleanup_deleted_session_state(db, &id).await;

    let _ = acp_manager
        .clear_pending_permissions_for_sessions(&deleted_session_ids)
        .await;
    let now = Utc::now();
    for sid in &deleted_session_ids {
        let _ = query(
            "UPDATE notifications
             SET dismissed_at = COALESCE(dismissed_at, ?),
                 read_at = COALESCE(read_at, ?)
             WHERE dismissed_at IS NULL AND session_id = ?",
        )
        .bind(now)
        .bind(now)
        .bind(sid)
        .execute(db)
        .await;
    }
    let _ = crate::attachments::delete_attachments_for_sessions(
        db,
        &acp_manager.attachment_store,
        &deleted_session_ids,
    )
    .await;
    let _ = crate::ui_preferences::remove_pinned_sessions(db, &deleted_session_ids, None).await;
    let _ = crate::worktree::prune_checkpoints_for_sessions(db, &deleted_session_ids).await;
    let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
        db,
        sink,
        &deleted_session_ids,
    )
    .await;

    // Best-effort safe cleanup of worktrees belonging to the deleted session(s).
    // Only removes worktrees that are clean and merged (or have no unmerged commits);
    // dirty or unmerged worktrees are preserved on disk to avoid data loss.
    for (project_id, wt_path_opt, wt_branch_opt) in worktree_targets {
        let Some(wt_path) = wt_path_opt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        else {
            continue;
        };
        let mut repo_dir: Option<String> = None;
        if let Some(pid) = project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(proj) = get_project(db, pid.to_string()).await {
                if !proj.working_dir.trim().is_empty() {
                    repo_dir = Some(proj.working_dir);
                }
            }
        }
        let repo_dir = repo_dir
            .or_else(|| crate::worktree::resolve_main_repo_root_from_worktree(&wt_path));
        if let Some(repo) = repo_dir {
            let wt_clone = wt_path.clone();
            let br_clone = wt_branch_opt.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = crate::worktree::cleanup_worktree_if_safe(
                    &repo,
                    &wt_clone,
                    br_clone.as_deref(),
                    true,
                    true,
                );
            })
            .await;
        }
    }

    query("DELETE FROM sessions WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn fork_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    up_to_message_id: Option<String>,
    title: Option<String>,
) -> Result<ForkSessionResult, String> {
    let source = fetch_session(db, &session_id).await?;
    let all_messages: Vec<Message> = query_as::<_, Message>(
        "SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(&session_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let (messages_to_copy, is_latest_turn): (&[Message], bool) =
        if let Some(ref target_msg_id) = up_to_message_id {
            let Some(pos) = all_messages.iter().position(|m| &m.id == target_msg_id) else {
                return Err(format!(
                    "Message {} not found in session {}",
                    target_msg_id, session_id
                ));
            };
            (&all_messages[..=pos], pos + 1 == all_messages.len())
        } else {
            (&all_messages[..], true)
        };

    let fork_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| {
            let base = source.title.trim();
            if base.is_empty() {
                "Forked chat".to_string()
            } else if base.ends_with("(Fork)") {
                base.to_string()
            } else {
                format!("{} (Fork)", base)
            }
        });

    // Attempt native ACP `session/fork` when a live cached ACP client supports it
    // and we have a backing ACP session ID.
    let mut forked_acp_session_id: Option<String> = None;
    let mut used_native_fork = false;

    if let Some(source_acp_id) = source.acp_session_id.as_deref() {
        let live_cached = acp_manager.sessions.lock().await.get(&session_id).cloned();
        if let Some(cached) = live_cached {
            if cached.supports_session_fork {
                let fork_msg_param = if is_latest_turn {
                    None
                } else {
                    up_to_message_id.clone()
                };
                match cached
                    .client
                    .session_fork_with_mcp(
                        source_acp_id.to_string(),
                        cached.working_dir.clone(),
                        vec![],
                        fork_msg_param,
                    )
                    .await
                {
                    Ok(fork_res) if !fork_res.session_id.trim().is_empty() => {
                        forked_acp_session_id = Some(fork_res.session_id);
                        used_native_fork = true;
                    }
                    Ok(_) | Err(_) => {
                        // Cleanly fall back to local history-copy fork
                    }
                }
            }
        }
    }

    let new_session_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    // When falling back to local history copy (and there are copied messages),
    // schedule `pending_context_mode = 'full'` so the first prompt in the forked
    // session injects the copied transcript into the fresh ACP session.
    let pending_context_mode: Option<&str> = if !used_native_fork && !messages_to_copy.is_empty() {
        Some(ContextTransferMode::Full.as_str())
    } else {
        None
    };

    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    query(
        "INSERT INTO sessions (
            id, project_id, title, agent_connection_id, acp_session_id,
            worktree_path, worktree_branch, parent_session_id, enabled_mcp_server_ids,
            pending_context_mode, pending_context_payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)",
    )
    .bind(&new_session_id)
    .bind(&source.project_id)
    .bind(&fork_title)
    .bind(&source.agent_connection_id)
    .bind(&forked_acp_session_id)
    .bind(&source.worktree_path)
    .bind(&source.worktree_branch)
    .bind(&source.enabled_mcp_server_ids)
    .bind(pending_context_mode)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    for msg in messages_to_copy {
        let new_msg_id = Uuid::new_v4().to_string();
        query(
            "INSERT INTO messages (id, session_id, role, content, attachments, created_at)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&new_msg_id)
        .bind(&new_session_id)
        .bind(&msg.role)
        .bind(&msg.content)
        .bind(&msg.attachments)
        .bind(msg.created_at)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    // Do not duplicate unanswered `ask_question` items from the source session into Mission Control / Inbox.
    query("DELETE FROM pending_session_questions WHERE session_id = ?")
        .bind(&new_session_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

    // Copy any conversation tags from the source session to the fork
    query(
        "INSERT OR IGNORE INTO session_tags (session_id, tag_id, created_at)
         SELECT ?, tag_id, ? FROM session_tags WHERE session_id = ?",
    )
    .bind(&new_session_id)
    .bind(now)
    .bind(&session_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    let new_session = fetch_session(db, &new_session_id).await?;
    Ok(ForkSessionResult {
        session: new_session,
        copied_message_count: messages_to_copy.len(),
        used_native_fork,
    })
}

pub async fn search_sessions(
    db: &Db,
    query_text: String,
    limit: Option<u32>,
) -> Result<Vec<SessionSearchHit>, String> {
    crate::db::search_sessions_fts(db, &query_text, limit).await
}

pub async fn list_tags(db: &Db) -> Result<Vec<Tag>, String> {
    crate::db::list_tags(db).await
}

pub async fn create_tag(db: &Db, name: String, color: String) -> Result<Tag, String> {
    crate::db::create_tag(db, &name, &color).await
}

pub async fn update_tag(
    db: &Db,
    id: String,
    name: String,
    color: String,
) -> Result<Tag, String> {
    crate::db::update_tag(db, &id, &name, &color).await
}

pub async fn delete_tag(db: &Db, id: String) -> Result<(), String> {
    crate::db::delete_tag(db, &id).await
}

pub async fn list_all_session_tags(db: &Db) -> Result<Vec<SessionTagAssignment>, String> {
    crate::db::list_all_session_tags(db).await
}

pub async fn list_tags_for_session(db: &Db, session_id: String) -> Result<Vec<Tag>, String> {
    crate::db::list_tags_for_session(db, &session_id).await
}

pub async fn add_tag_to_session(
    db: &Db,
    session_id: String,
    tag_id: String,
) -> Result<Vec<Tag>, String> {
    crate::db::add_tag_to_session(db, &session_id, &tag_id).await
}

pub async fn remove_tag_from_session(
    db: &Db,
    session_id: String,
    tag_id: String,
) -> Result<Vec<Tag>, String> {
    crate::db::remove_tag_from_session(db, &session_id, &tag_id).await
}

pub async fn set_session_tags(
    db: &Db,
    session_id: String,
    tag_ids: Vec<String>,
) -> Result<Vec<Tag>, String> {
    crate::db::set_session_tags(db, &session_id, &tag_ids).await
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

pub async fn create_message(
    db: &Db,
    session_id: String,
    role: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<Message, String> {
    let attachments_json = match attachments {
        Some(list) if !list.is_empty() => serde_json::to_string(&list).map_err(|e| e.to_string())?,
        _ => "[]".to_string(),
    };
    create_message_internal_with_attachments(db, &session_id, &role, &content, &attachments_json)
        .await
}

/// Metadata JSON persisted on visible `user` messages authored by agent tools
/// (child-session prompts, delegated prompts, Teamwork goals, remote delegations)
/// so the UI renders their markdown body inside the user bubble.
pub(crate) const AGENT_PROMPT_METADATA_JSON: &str = r#"{"renderMarkdown":true}"#;

/// Optional metadata JSON for a persisted prompt: only agent-authored prompts
/// get the markdown-rendering flag; human/default prompts stay plain.
pub(crate) fn agent_prompt_metadata_json(render_markdown: bool) -> Option<&'static str> {
    if render_markdown {
        Some(AGENT_PROMPT_METADATA_JSON)
    } else {
        None
    }
}

/// Persist an agent-authored prompt as a visible `user` message flagged for
/// markdown rendering in the UI.
pub(crate) async fn create_agent_prompt_message(
    db: &Db,
    session_id: &str,
    content: &str,
) -> Result<Message, String> {
    create_message_with_visibility(
        db,
        session_id,
        "user",
        content,
        "[]",
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
        Some(AGENT_PROMPT_METADATA_JSON),
    )
    .await
}

pub async fn create_message_with_store(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    role: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<Message, String> {
    let mut stored_metas: Vec<PromptAttachment> = Vec::new();
    let mut linked_ids: Vec<String> = Vec::new();

    if let Some(list) = attachments {
        for att in list {
            if let Some(existing_id) = att
                .id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let existing_id = existing_id.to_string();
                linked_ids.push(existing_id.clone());
                stored_metas.push(PromptAttachment {
                    id: Some(existing_id),
                    kind: att.kind,
                    data: String::new(),
                    mime_type: att.mime_type,
                    name: att.name,
                    size: att.size,
                    has_thumbnail: att.has_thumbnail,
                });
            } else if !att.data.trim().is_empty() {
                if let Ok(bytes) = decode_base64(&att.data) {
                    match crate::attachments::save_attachment(
                        db,
                        &acp_manager.attachment_store,
                        Some(&session_id),
                        None,
                        &bytes,
                        &att.mime_type,
                        att.name.as_deref(),
                        Some(&att.kind),
                    )
                    .await
                    {
                        Ok(rec) => {
                            linked_ids.push(rec.id.clone());
                            stored_metas.push(PromptAttachment {
                                id: Some(rec.id),
                                kind: rec.kind,
                                data: String::new(),
                                mime_type: rec.mime_type,
                                name: rec.name,
                                size: Some(rec.size as u64),
                                has_thumbnail: Some(rec.thumb_rel_path.is_some()),
                            });
                            continue;
                        }
                        Err(_) => {}
                    }
                }
                // Fallback if decode/store failed: keep original attachment.
                stored_metas.push(att);
            }
        }
    }

    let attachments_json = if stored_metas.is_empty() {
        "[]".to_string()
    } else {
        serde_json::to_string(&stored_metas).map_err(|e| e.to_string())?
    };
    let msg = create_message_internal_with_attachments(
        db,
        &session_id,
        &role,
        &content,
        &attachments_json,
    )
    .await?;

    if !linked_ids.is_empty() {
        let _ = crate::attachments::link_attachments_to_message(
            db,
            &linked_ids,
            &session_id,
            &msg.id,
        )
        .await;
    }

    Ok(msg)
}

pub async fn upload_attachment_bytes(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
    bytes: &[u8],
    mime_type: String,
    name: Option<String>,
    kind: Option<String>,
) -> Result<PromptAttachment, String> {
    let rec = crate::attachments::save_attachment(
        db,
        &acp_manager.attachment_store,
        session_id.as_deref(),
        None,
        bytes,
        &mime_type,
        name.as_deref(),
        kind.as_deref(),
    )
    .await?;
    Ok(PromptAttachment {
        id: Some(rec.id),
        kind: rec.kind,
        data: String::new(),
        mime_type: rec.mime_type,
        name: rec.name,
        size: Some(rec.size as u64),
        has_thumbnail: Some(rec.thumb_rel_path.is_some()),
    })
}

pub async fn upload_attachment_base64(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
    data: String,
    mime_type: String,
    name: Option<String>,
    kind: Option<String>,
) -> Result<PromptAttachment, String> {
    let bytes = decode_base64(&data)?;
    upload_attachment_bytes(db, acp_manager, session_id, &bytes, mime_type, name, kind).await
}

pub async fn get_attachment_data(
    db: &Db,
    acp_manager: &AcpSessionManager,
    attachment_id: String,
    variant: Option<String>,
) -> Result<crate::attachments::AttachmentDataResponse, String> {
    crate::attachments::get_attachment_data(
        db,
        &acp_manager.attachment_store,
        &attachment_id,
        variant.as_deref(),
    )
    .await
}

pub async fn get_attachment_storage_stats(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<crate::attachments::AttachmentStorageStats, String> {
    crate::attachments::get_storage_stats(db, &acp_manager.attachment_store).await
}

pub async fn cleanup_attachments(
    db: &Db,
    acp_manager: &AcpSessionManager,
    max_age_days: Option<u32>,
) -> Result<crate::attachments::AttachmentCleanupStats, String> {
    crate::attachments::cleanup_attachments(db, &acp_manager.attachment_store, max_age_days).await
}

async fn hydrate_prompt_attachments(
    db: &Db,
    store: &crate::attachments::AttachmentStore,
    attachments: Option<Vec<PromptAttachment>>,
) -> Option<Vec<PromptAttachment>> {
    use base64::Engine as _;
    let list = attachments?;
    let mut out = Vec::with_capacity(list.len());
    for mut att in list {
        if att.data.trim().is_empty() {
            if let Some(ref id) = att.id {
                let trimmed_id = id.trim();
                if !trimmed_id.is_empty() {
                    match crate::attachments::get_attachment(db, trimmed_id).await {
                        Ok(Some(rec)) => match store.read_blob(&rec.blob_rel_path) {
                            Ok(bytes) => {
                                att.data = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                if att.mime_type.trim().is_empty() {
                                    att.mime_type = rec.mime_type;
                                }
                                if att.name.is_none() {
                                    att.name = rec.name;
                                }
                                if att.size.is_none() {
                                    att.size = Some(rec.size as u64);
                                }
                            }
                            Err(err) => {
                                eprintln!(
                                    "[helix] Warning: failed to read attachment blob {} (id={}): {}",
                                    rec.blob_rel_path, trimmed_id, err
                                );
                            }
                        },
                        Ok(None) => {
                            eprintln!(
                                "[helix] Warning: attachment id={} not found during prompt hydration",
                                trimmed_id
                            );
                        }
                        Err(err) => {
                            eprintln!(
                                "[helix] Warning: failed to query attachment id={} during prompt hydration: {}",
                                trimmed_id, err
                            );
                        }
                    }
                }
            }
        }
        out.push(att);
    }
    Some(out)
}

pub async fn list_messages_for_session(
    db: &Db,
    session_id: String,
) -> Result<Vec<Message>, String> {
    list_messages_for_session_with_options(db, session_id, false).await
}

pub const DEFAULT_CAPTAIN_INTERNAL_LOG_PAGE_LIMIT: usize = 100;
pub const MAX_CAPTAIN_INTERNAL_LOG_PAGE_LIMIT: usize = 500;
pub const DEFAULT_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES: usize = 16 * 1024;
pub const MIN_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES: usize = 256;
pub const MAX_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES: usize = 256 * 1024;

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

fn extract_captain_internal_message_summary(role: &str, content: &str) -> Option<String> {
    if role.eq_ignore_ascii_case("tool") {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(content) {
            if let Some(obj) = parsed.as_object() {
                let name = obj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        obj.get("title")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("tool");
                let status = obj
                    .get("status")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let summary = match status {
                    Some(st) => format!("{} ({})", name, st),
                    None => name.to_string(),
                };
                return Some(summary.chars().take(160).collect());
            }
        }
        let preview: String = content.chars().take(120).collect();
        return if preview.is_empty() {
            None
        } else {
            Some(preview)
        };
    }
    None
}

pub async fn list_messages_for_session_with_options(
    db: &Db,
    session_id: String,
    include_internal: bool,
) -> Result<Vec<Message>, String> {
    if include_internal {
        query_as::<_, Message>(
            "SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
        )
        .bind(&session_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    } else {
        query_as::<_, Message>(
            "SELECT * FROM messages WHERE session_id = ? AND visibility = 'visible' ORDER BY created_at ASC, rowid ASC",
        )
        .bind(&session_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    }
}

/// Keyset-paginated, payload-bounded fetch of Captain internal messages
/// (`visibility = 'internal'`), leveraging `idx_messages_session_visibility_created`.
pub async fn list_captain_internal_messages(
    db: &Db,
    session_id: String,
    limit: Option<usize>,
    before_created_at: Option<String>,
    before_id: Option<String>,
    max_content_bytes: Option<usize>,
) -> Result<crate::models::CaptainInternalMessagesPage, String> {
    let page_limit = limit
        .unwrap_or(DEFAULT_CAPTAIN_INTERNAL_LOG_PAGE_LIMIT)
        .clamp(1, MAX_CAPTAIN_INTERNAL_LOG_PAGE_LIMIT);
    let content_cap = max_content_bytes
        .unwrap_or(DEFAULT_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES)
        .clamp(
            MIN_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES,
            MAX_CAPTAIN_INTERNAL_LOG_CONTENT_BYTES,
        );
    let fetch_limit = (page_limit + 1) as i64;

    let total_count_i64: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages WHERE session_id = ? AND visibility = 'internal'",
    )
    .bind(&session_id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;
    let total_count = usize::try_from(total_count_i64).unwrap_or(0);

    let before_ts = match before_created_at
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            chrono::DateTime::parse_from_rfc3339(raw)
                .map(|dt| dt.with_timezone(&Utc))
                .map_err(|e| format!("Invalid beforeCreatedAt timestamp '{}': {}", raw, e))?,
        ),
        None => None,
    };

    let mut rows: Vec<Message> = if let Some(ts) = before_ts {
        let before_rowid: Option<i64> = match before_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(mid) => sqlx::query_scalar(
                "SELECT rowid FROM messages WHERE id = ? AND session_id = ? LIMIT 1",
            )
            .bind(mid)
            .bind(&session_id)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?,
            None => None,
        };

        if let Some(rowid) = before_rowid {
            query_as::<_, Message>(
                "SELECT * FROM messages
                 WHERE session_id = ?
                   AND visibility = 'internal'
                   AND (created_at < ? OR (created_at = ? AND rowid < ?))
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?",
            )
            .bind(&session_id)
            .bind(ts)
            .bind(ts)
            .bind(rowid)
            .bind(fetch_limit)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        } else {
            query_as::<_, Message>(
                "SELECT * FROM messages
                 WHERE session_id = ?
                   AND visibility = 'internal'
                   AND created_at < ?
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?",
            )
            .bind(&session_id)
            .bind(ts)
            .bind(fetch_limit)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        }
    } else {
        query_as::<_, Message>(
            "SELECT * FROM messages
             WHERE session_id = ? AND visibility = 'internal'
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(&session_id)
        .bind(fetch_limit)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    };

    let has_more = rows.len() > page_limit;
    if has_more {
        rows.truncate(page_limit);
    }
    // Reverse to chronological order (oldest -> newest) for UI display.
    rows.reverse();

    let items: Vec<crate::models::CaptainInternalMessageItem> = rows
        .into_iter()
        .map(|msg| {
            let content_bytes = msg.content.len();
            let summary = extract_captain_internal_message_summary(&msg.role, &msg.content);
            let (content, content_truncated) = truncate_utf8_prefix(&msg.content, content_cap);
            crate::models::CaptainInternalMessageItem {
                id: msg.id,
                session_id: msg.session_id,
                role: msg.role,
                content,
                attachments: msg.attachments,
                visibility: msg.visibility,
                metadata_json: msg.metadata_json,
                created_at: msg.created_at,
                summary,
                content_truncated,
                content_bytes,
            }
        })
        .collect();

    let (next_before_created_at, next_before_id) = if has_more {
        if let Some(oldest) = items.first() {
            (
                Some(oldest.created_at.to_rfc3339()),
                Some(oldest.id.clone()),
            )
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    Ok(crate::models::CaptainInternalMessagesPage {
        items,
        has_more,
        total_count,
        next_before_created_at,
        next_before_id,
    })
}

/// Fetches a single full (untruncated) Captain internal message by ID for lazy
/// expansion when a paginated item had `contentTruncated = true`.
pub async fn get_captain_internal_message(
    db: &Db,
    session_id: String,
    message_id: String,
) -> Result<Option<Message>, String> {
    query_as::<_, Message>(
        "SELECT * FROM messages WHERE id = ? AND session_id = ? AND visibility = 'internal' LIMIT 1",
    )
    .bind(&message_id)
    .bind(&session_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_captain_live_state(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<crate::captain::CaptainLiveState, String> {
    let active_children =
        crate::captain::count_active_captain_children(db, acp_manager, &session_id).await;
    let mut state = acp_manager
        .captain_manager
        .get_live_state(&session_id, active_children);
    if !matches!(
        state.state,
        crate::captain::CaptainState::Thinking | crate::captain::CaptainState::Delegating
    ) {
        if crate::captain::has_pending_visible_question(db, &session_id).await {
            state.state = crate::captain::CaptainState::AwaitingUser;
            state.summary = "Waiting for your reply".to_string();
        } else if crate::captain::has_pending_child_permission(acp_manager, &session_id).await {
            state.state = crate::captain::CaptainState::AwaitingUser;
            state.summary = "Workstream awaiting your permission".to_string();
        }
    }
    Ok(state)
}

/// Clear the Captain loop guard and return the Captain to `Idle` / `WaitingOnChildren`.
/// Emits a `captain-status` event and immediately flushes any buffered child wakeups so
/// monitoring resumes without requiring a user chat message.
pub async fn resume_captain_monitoring(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
) -> Result<crate::captain::CaptainLiveState, String> {
    if !crate::captain::is_captain_session(db, &session_id).await {
        return Err("Session is not a Captain session".to_string());
    }
    let active_children =
        crate::captain::count_active_captain_children(db, acp_manager, &session_id).await;
    let status = acp_manager
        .captain_manager
        .resume_monitoring(&session_id, active_children);
    crate::captain::emit_captain_status(sink.as_ref(), status);
    acp_manager.captain_manager.flush_wakeups_immediately(
        db.clone(),
        Arc::downgrade(acp_manager),
        sink,
        &session_id,
    );
    Ok(acp_manager
        .captain_manager
        .get_live_state(&session_id, active_children))
}

pub async fn list_captain_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<Vec<crate::captain::CaptainWorkstreamSummary>, String> {
    crate::captain::list_captain_workstreams(db, acp_manager, &session_id).await
}

pub async fn list_captain_plans(
    db: &Db,
    session_id: String,
) -> Result<Vec<Session>, String> {
    crate::captain::list_captain_plans(db, &session_id).await
}

pub async fn list_all_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<String>,
    include_dismissed: Option<bool>,
) -> Result<Vec<crate::captain::CaptainWorkstreamSummary>, String> {
    crate::captain::list_all_workstreams(
        db,
        acp_manager,
        project_id.as_deref(),
        include_dismissed.unwrap_or(true),
    )
    .await
}

pub async fn dismiss_captain_workstream(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: String,
) -> Result<Session, String> {
    crate::captain::dismiss_captain_workstream(db, acp_manager, sink, &session_id).await
}

pub async fn restore_captain_workstream(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: String,
) -> Result<Session, String> {
    crate::captain::restore_captain_workstream(db, acp_manager, sink, &session_id).await
}

pub async fn clear_completed_captain_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: String,
) -> Result<Vec<String>, String> {
    crate::captain::clear_completed_captain_workstreams(db, acp_manager, sink, &session_id).await
}

pub async fn set_captain_workstream_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: String,
    status: Option<String>,
) -> Result<Session, String> {
    crate::captain::set_captain_workstream_status(
        db,
        acp_manager,
        sink,
        &session_id,
        status.as_deref(),
    )
    .await
}

pub async fn get_host_resource_snapshot(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> crate::host_resources::HostResourceSnapshot {
    crate::host_resources::get_host_resource_snapshot(db, Some(acp_manager)).await
}

pub async fn list_worktree_storage_summary(
    db: &Db,
) -> Result<crate::worktree::WorktreeStorageSummary, String> {
    crate::worktree::list_worktree_storage_summary(db).await
}

pub async fn cleanup_merged_worktrees(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: Option<String>,
    paths: Option<Vec<String>>,
    force: Option<bool>,
) -> Result<crate::worktree::WorktreeCleanupReport, String> {
    crate::worktree::cleanup_merged_worktrees(
        db,
        Some(acp_manager),
        sink,
        project_id,
        paths,
        force,
    )
    .await
}

/// Safely auto-cleans a session's git worktree when `autoCleanupMergedWorktrees` is enabled,
/// running git inspection/removal off the async runtime (`spawn_blocking`).
///
/// Never removes a worktree with uncommitted changes, untracked files, unpushed commits,
/// unmerged commits (when `require_merged` is true), or an active running turn.
/// Preserves full SQLite session history and `worktree_branch` while clearing `worktree_path`.
pub async fn auto_cleanup_session_worktree_if_safe(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    session: &Session,
    require_merged: bool,
    fetch_remote_if_unmerged: bool,
) -> Result<bool, String> {
    if !crate::ui_preferences::get_ui_settings(db)
        .await
        .auto_cleanup_merged_worktrees
    {
        return Ok(false);
    }
    let Some(wt_path) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return Ok(false);
    };

    if let Some(mgr) = acp_manager {
        let is_active = mgr
            .active_turns
            .lock()
            .ok()
            .is_some_and(|g| g.contains_key(&session.id));
        if is_active {
            return Ok(false);
        }
    }

    let mut repo_dir: Option<String> = None;
    if let Some(pid) = session
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(proj) = get_project(db, pid.to_string()).await {
            if !proj.working_dir.trim().is_empty()
                && std::path::Path::new(proj.working_dir.trim()).exists()
            {
                repo_dir = Some(proj.working_dir);
            }
        }
    }
    let repo_dir = repo_dir.or_else(|| {
        crate::worktree::resolve_main_repo_root_from_worktree(&wt_path)
    });
    let Some(repo) = repo_dir else {
        return Ok(false);
    };

    let wt_check = wt_path.clone();
    let repo_check = repo.clone();
    let branch_check = session.worktree_branch.clone();
    let eligible = tokio::task::spawn_blocking(move || {
        if !std::path::Path::new(&wt_check).exists() {
            return true;
        }
        if !crate::worktree::is_worktree_clean(&wt_check) {
            return false;
        }
        if let Some(br) = branch_check
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if require_merged && !crate::worktree::is_branch_merged_into_target(&repo_check, br) {
                if fetch_remote_if_unmerged {
                    crate::worktree::fetch_remote_default_refs(&repo_check);
                    if !crate::worktree::is_branch_merged_into_target(&repo_check, br) {
                        return false;
                    }
                } else {
                    return false;
                }
            }
            if crate::worktree::has_unpushed_commits(&repo_check, br) {
                return false;
            }
        }
        true
    })
    .await
    .unwrap_or(false);

    if !eligible {
        return Ok(false);
    }

    // Release any open ACP client / PTY handles bound to this worktree before removing it.
    if let Some(mgr) = acp_manager {
        if let Some(stale) = mgr.sessions.lock().await.remove(&session.id) {
            let _ = stale.client.close().await;
        }
        mgr.pty_manager.close_for_session(&session.id);
    }

    let wt_rm = wt_path.clone();
    let repo_rm = repo.clone();
    let branch_rm = session.worktree_branch.clone();
    let cleaned = tokio::task::spawn_blocking(move || {
        matches!(
            crate::worktree::cleanup_worktree_if_safe(
                &repo_rm,
                &wt_rm,
                branch_rm.as_deref(),
                require_merged,
                true,
            ),
            Ok(
                crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                    | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
            )
        )
    })
    .await
    .unwrap_or(false);

    if cleaned {
        let now = Utc::now();
        query(
            "UPDATE sessions \
             SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? \
             WHERE id = ?",
        )
        .bind(&now)
        .bind(&session.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }

    Ok(cleaned)
}

fn normalize_worktree_path_for_compare(path: &str) -> String {
    let trimmed = path.trim();
    let canonical = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    let unified = canonical.replace('\\', "/");
    let stripped = unified.strip_prefix("//?/").unwrap_or(&unified);
    let trimmed_slash = stripped.trim_end_matches('/');
    #[cfg(windows)]
    {
        trimmed_slash.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed_slash.to_string()
    }
}

/// Returns `true` if any active running session (active turn or in-flight workstream)
/// is currently using `worktree_path`.
pub async fn has_active_session_in_worktree(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    worktree_path: &str,
) -> bool {
    let wt = worktree_path.trim();
    if wt.is_empty() {
        return false;
    }
    let Some(mgr) = acp_manager else {
        return false;
    };

    let mut active_ids: std::collections::HashSet<String> = mgr
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    active_ids.extend(mgr.workstream_governor.in_flight_session_ids());
    if active_ids.is_empty() {
        return false;
    }

    let target_norm = normalize_worktree_path_for_compare(wt);
    for sid in active_ids {
        let row: Option<(Option<String>,)> =
            sqlx::query_as("SELECT worktree_path FROM sessions WHERE id = ? LIMIT 1")
                .bind(&sid)
                .fetch_optional(db)
                .await
                .ok()
                .flatten();
        if let Some((Some(other_wt),)) = row {
            if !other_wt.trim().is_empty()
                && normalize_worktree_path_for_compare(&other_wt) == target_norm
            {
                return true;
            }
        }
    }
    false
}

/// Resolves the main repository root associated with a session's worktree, if any.
async fn resolve_session_repo_dir(db: &Db, session: &Session, wt_path: &str) -> Option<String> {
    if let Some(pid) = session
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(proj) = get_project(db, pid.to_string()).await {
            if !proj.working_dir.trim().is_empty()
                && std::path::Path::new(proj.working_dir.trim()).exists()
            {
                return Some(proj.working_dir);
            }
        }
    }
    crate::worktree::resolve_main_repo_root_from_worktree(wt_path)
}

/// Safely removes `<worktree>/target` for a session if no active session is running in
/// that worktree. Never touches uncommitted source files or tracked files.
pub async fn cleanup_session_worktree_target_if_idle(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    session: &Session,
) -> Result<crate::worktree::WorktreeTargetCleanupOutcome, String> {
    let Some(wt_path) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return Ok(crate::worktree::WorktreeTargetCleanupOutcome::NotFound);
    };

    if has_active_session_in_worktree(db, acp_manager, &wt_path).await {
        return Ok(crate::worktree::WorktreeTargetCleanupOutcome::SkippedUnsafe {
            reason: "Worktree has an active running session".to_string(),
        });
    }

    let repo_dir = resolve_session_repo_dir(db, session, &wt_path).await;
    tokio::task::spawn_blocking(move || {
        crate::worktree::cleanup_worktree_target_dir(&wt_path, repo_dir.as_deref())
    })
    .await
    .map_err(|e| format!("Worktree target cleanup task failed: {}", e))?
}

/// Spawns a non-blocking background cleanup of `<worktree>/target` if the session's
/// worktree currently has a `target/` directory and no active session is running in it.
pub async fn spawn_background_worktree_target_cleanup_if_idle(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    session: &Session,
) {
    let Some(wt_path) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return;
    };

    if !std::path::Path::new(&wt_path).join("target").exists() {
        return;
    }

    if has_active_session_in_worktree(db, acp_manager, &wt_path).await {
        return;
    }

    let repo_dir = resolve_session_repo_dir(db, session, &wt_path).await;
    tokio::task::spawn_blocking(move || {
        let _ = crate::worktree::cleanup_worktree_target_dir(&wt_path, repo_dir.as_deref());
    });
}

/// Auto-cleans clean merged worktrees for sessions in `project_id` after PR merge detection.
pub async fn auto_cleanup_merged_sessions_for_project(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: &str,
) -> Result<usize, String> {
    if !crate::ui_preferences::get_ui_settings(db)
        .await
        .auto_cleanup_merged_worktrees
    {
        return Ok(0);
    }

    if let Ok(proj) = get_project(db, project_id.to_string()).await {
        let wd = proj.working_dir.trim().to_string();
        if !wd.is_empty() && std::path::Path::new(&wd).exists() {
            let _ = tokio::task::spawn_blocking(move || {
                crate::worktree::fetch_remote_default_refs(&wd);
            })
            .await;
        }
    }

    let sessions: Vec<Session> = query_as::<_, Session>(
        "SELECT * FROM sessions \
         WHERE project_id = ? \
           AND worktree_path IS NOT NULL \
           AND TRIM(worktree_path) != ''",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut cleaned_count = 0usize;
    for session in sessions {
        if auto_cleanup_session_worktree_if_safe(db, Some(acp_manager), &session, true, false)
            .await
            .unwrap_or(false)
        {
            cleaned_count += 1;
            if session.workstream_status.is_none() {
                let _ = query(
                    "UPDATE sessions SET workstream_status = ? WHERE id = ? AND workstream_status IS NULL",
                )
                .bind(crate::models::WORKSTREAM_STATUS_MERGED)
                .bind(&session.id)
                .execute(db)
                .await;
            }
        }
    }

    if cleaned_count > 0 {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, project_id).await;
        crate::app_control::workspace::emit_app_control_changed(sink, "sessions");
    }

    Ok(cleaned_count)
}

/// Ensures a session's working directory is ready before running a turn:
/// - If `worktree_path` exists on disk, uses it directly.
/// - If the worktree directory was cleaned up while `worktree_branch` still exists in git,
///   transparently re-attaches via `git worktree add <path> <branch>` and updates SQLite.
/// - If `worktree_branch` was already merged & deleted (or cannot be attached), falls back
///   cleanly to the main project directory.
pub async fn ensure_session_worktree_for_resume(
    db: &Db,
    session: &mut Session,
    project: Option<&Project>,
    agent_config: &str,
) -> String {
    let fallback_dir = extract_working_dir_opt(project, agent_config);
    let current_wt = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if let Some(ref wt) = current_wt {
        if std::path::Path::new(wt).exists() {
            return wt.clone();
        }
    }

    let branch_opt = session
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let Some(branch) = branch_opt else {
        if current_wt.is_some() {
            let now = Utc::now();
            let _ = query(
                "UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&session.id)
            .execute(db)
            .await;
            session.worktree_path = None;
        }
        return fallback_dir;
    };

    let repo_dir = fallback_dir.clone();
    let pref_wt = current_wt.clone();
    let br_clone = branch.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        crate::worktree::reattach_or_resolve_worktree(&repo_dir, pref_wt.as_deref(), &br_clone)
    })
    .await
    .ok()
    .and_then(|res| res.ok());

    match outcome {
        Some(
            crate::worktree::WorktreeReattachOutcome::AlreadyPresent { worktree_path }
            | crate::worktree::WorktreeReattachOutcome::Reattached { worktree_path, .. },
        ) => {
            if session.worktree_path.as_deref() != Some(worktree_path.as_str()) {
                let now = Utc::now();
                let _ = query(
                    "UPDATE sessions SET worktree_path = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&worktree_path)
                .bind(&now)
                .bind(&session.id)
                .execute(db)
                .await;
                session.worktree_path = Some(worktree_path.clone());
            }
            worktree_path
        }
        Some(crate::worktree::WorktreeReattachOutcome::FallbackToProjectDir { project_dir }) => {
            if session.worktree_path.is_some() {
                let now = Utc::now();
                let _ = query(
                    "UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&session.id)
                .execute(db)
                .await;
                session.worktree_path = None;
            }
            if project_dir.trim().is_empty() {
                fallback_dir
            } else {
                project_dir
            }
        }
        None => {
            if session.worktree_path.is_some() {
                let now = Utc::now();
                let _ = query(
                    "UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&session.id)
                .execute(db)
                .await;
                session.worktree_path = None;
            }
            fallback_dir
        }
    }
}

pub fn list_queued_workstreams(
    acp_manager: &AcpSessionManager,
) -> Vec<crate::workstream_governor::QueuedWorkstreamSummary> {
    acp_manager.workstream_governor.list_queued()
}

pub async fn force_start_queued_workstream(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session_id: String,
) -> Result<crate::workstream_governor::QueuedWorkstreamActionResult, String> {
    acp_manager
        .workstream_governor
        .force_start(sink, db, Arc::clone(&acp_manager), &session_id)
        .await
}

pub async fn cancel_queued_workstream(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session_id: String,
) -> Result<crate::workstream_governor::QueuedWorkstreamActionResult, String> {
    acp_manager
        .workstream_governor
        .cancel(sink, db, Arc::clone(&acp_manager), &session_id)
        .await
}

pub async fn delete_message(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
) -> Result<(), String> {
    let _ = crate::attachments::delete_attachments_for_messages(
        db,
        &acp_manager.attachment_store,
        &[id.clone()],
    )
    .await;

    query("DELETE FROM messages WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Agent connections
// ---------------------------------------------------------------------------

pub async fn fetch_default_agent_id(db: &Db) -> Option<String> {
    query_as::<_, (String,)>("SELECT id FROM agent_connections WHERE is_default = 1 LIMIT 1")
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|(id,)| id)
}

pub async fn create_agent_connection(
    db: &Db,
    name: String,
    transport: String,
    config: String,
    default_config_options: Option<String>,
) -> Result<AgentConnection, String> {
    let (count,): (i64,) = query_as("SELECT COUNT(*) FROM agent_connections")
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    let is_default = count == 0;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let config_opts_json = default_config_options.unwrap_or_else(|| "{}".to_string());
    query(
        "INSERT INTO agent_connections (id, name, transport, config, is_default, default_config_options, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(&transport)
    .bind(&config)
    .bind(is_default)
    .bind(&config_opts_json)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_agent_connections(db: &Db) -> Result<Vec<AgentConnection>, String> {
    query_as::<_, AgentConnection>(
        "SELECT * FROM agent_connections ORDER BY is_default DESC, created_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn set_default_agent_connection(
    db: &Db,
    id: String,
) -> Result<AgentConnection, String> {
    fetch_agent_connection(db, &id).await?;
    query("UPDATE agent_connections SET is_default = 0")
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    query("UPDATE agent_connections SET is_default = 1 WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn get_agent_connection(db: &Db, id: String) -> Result<AgentConnection, String> {
    query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

/// Invalidate an agent's catalog and evict its cached sessions under an
/// already-held catalog generation guard. Returns the stale clients so the
/// caller can close them after dropping the generation guard.
async fn invalidate_agent_clients_locked(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_id: &str,
    generations: &mut HashMap<String, AgentGeneration>,
) -> Vec<Arc<AcpClient>> {
    invalidate_agent_catalog_locked(db, acp_manager, agent_id, generations).await;
    advance_agent_client_generation(generations, agent_id);
    let mut map = acp_manager.sessions.lock().await;
    let keys: Vec<String> = map
        .iter()
        .filter_map(|(session_id, cached)| {
            if cached.agent_id == agent_id {
                Some(session_id.clone())
            } else {
                None
            }
        })
        .collect();
    keys.into_iter()
        .filter_map(|k| {
            acp_manager.clear_session_memory_versions(&k);
            map.remove(&k).map(|cached| cached.client)
        })
        .collect()
}

/// Reset a session's underlying ACP context window in-place while preserving message history.
/// Evicts the cached ACP client, clears `acp_session_id`, inserts a `context_reset` divider
/// message, and emits `session-updated` + `prompt-update` (`stop`) so open UI views refresh live.
pub async fn reset_session_context(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
    divider_label: &str,
) -> Result<Session, String> {
    let stale_client = {
        let mut map = acp_manager.sessions.lock().await;
        acp_manager.clear_session_memory_versions(session_id);
        map.remove(session_id).map(|cached| cached.client)
    };
    if let Some(client) = stale_client {
        let _ = client.close().await;
    }

    let now = Utc::now();
    query(
        "UPDATE sessions
         SET acp_session_id = NULL,
             pending_context_mode = NULL,
             pending_context_payload = NULL,
             updated_at = ?
         WHERE id = ?",
    )
    .bind(now)
    .bind(session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let divider_id = Uuid::new_v4().to_string();
    let label = if divider_label.trim().is_empty() {
        "Context cleared — fresh AI session"
    } else {
        divider_label.trim()
    };
    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES (?, ?, 'context_reset', ?, ?)",
    )
    .bind(&divider_id)
    .bind(session_id)
    .bind(label)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = fetch_session(db, session_id).await?;
    emit_event(sink.as_ref(), "session-updated", updated.clone());
    emit_event(
        sink.as_ref(),
        "prompt-update",
        PromptUpdateEvent {
            session_id: session_id.to_string(),
            update: PromptUpdate::Stop {
                stop_reason: "context_reset".to_string(),
                steps: None,
                llm_ms: None,
                tool_ms: None,
                ttft_ms: None,
            },
        },
    );
    Ok(updated)
}

pub async fn update_agent_connection(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
    name: String,
    transport: String,
    config: String,
    default_config_options: Option<String>,
) -> Result<AgentConnection, String> {
    // Serialize the agent-row mutation with catalog invalidation/eviction under
    // the generation guard so a fresh-open commit cannot interleave its
    // post-insert session persistence with this update.
    let mut generations = acp_manager.agent_generations.lock().await;
    let existing = fetch_agent_connection(db, &id).await?;
    let runtime_changed = existing.transport != transport || existing.config != config;
    let config_opts_json = default_config_options.unwrap_or(existing.default_config_options);

    query("UPDATE agent_connections SET name = ?, transport = ?, config = ?, default_config_options = ? WHERE id = ?")
        .bind(&name)
        .bind(&transport)
        .bind(&config)
        .bind(&config_opts_json)
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if runtime_changed {
        // Transport/config changes still retire every cached client for this
        // agent so live sessions do not keep an outdated process/config.
        let stale_clients =
            invalidate_agent_clients_locked(db, acp_manager, &id, &mut generations).await;
        drop(generations);
        for client in stale_clients {
            let _ = client.close().await;
        }
    } else {
        // Name/default-config-only updates must not kill live sessions:
        // invalidate catalog caches so new sessions/probes pick up the new
        // defaults while cached sessions keep their current config.
        invalidate_agent_catalog_locked(db, acp_manager, &id, &mut generations).await;
        drop(generations);
    }

    query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_agent_connection(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
) -> Result<(), String> {
    let mut generations = acp_manager.agent_generations.lock().await;
    query("DELETE FROM agent_connections WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let stale_clients =
        invalidate_agent_clients_locked(db, acp_manager, &id, &mut generations).await;
    drop(generations);
    for client in stale_clients {
        let _ = client.close().await;
    }

    if fetch_default_agent_id(db).await.is_none() {
        query(
            "UPDATE agent_connections SET is_default = 1 WHERE id = (SELECT id FROM agent_connections ORDER BY created_at ASC LIMIT 1)",
        )
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// ACP prompt & permissions
// ---------------------------------------------------------------------------

#[derive(Clone, serde::Serialize)]
struct PromptUpdateEvent {
    session_id: String,
    #[serde(flatten)]
    update: PromptUpdate,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAttachment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub data: String,
    pub mime_type: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_thumbnail: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
pub struct PromptAttachmentCapabilities {
    pub supports_images: bool,
    pub supports_audio: bool,
    pub supports_embedded_context: bool,
}

const MAX_INLINE_TEXT_BYTES: usize = 200 * 1024;
const MAX_EMBEDDED_BLOB_BYTES: usize = 10 * 1024 * 1024;

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn decode_char(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 != 0 {
        return Err("Invalid base64 length".to_string());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for (idx, chunk) in cleaned.chunks_exact(4).enumerate() {
        let is_last = idx + 1 == cleaned.len() / 4;
        let a = decode_char(chunk[0]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let b = decode_char(chunk[1]).ok_or_else(|| "Invalid base64 character".to_string())?;

        match (chunk[2], chunk[3]) {
            (b'=', b'=') if is_last => {
                out.push((a << 2) | (b >> 4));
            }
            (c_byte, b'=') if is_last => {
                let c = decode_char(c_byte)
                    .ok_or_else(|| "Invalid base64 character".to_string())?;
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
            }
            (c_byte, d_byte) => {
                let c = decode_char(c_byte)
                    .ok_or_else(|| "Invalid base64 character".to_string())?;
                let d = decode_char(d_byte)
                    .ok_or_else(|| "Invalid base64 character".to_string())?;
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

fn sanitize_attachment_segment(raw: &str, fallback: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let mut sanitized: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    sanitized = sanitized.trim_start_matches('.').to_string();
    if sanitized.is_empty() {
        fallback.to_string()
    } else if sanitized.len() > 120 {
        sanitized[..120].to_string()
    } else {
        sanitized
    }
}

fn path_to_file_uri(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    if raw.starts_with('/') {
        format!("file://{}", raw)
    } else {
        format!("file:///{}", raw)
    }
}

fn is_text_inlineable(mime_type: &str, ext: &str, bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > MAX_INLINE_TEXT_BYTES || bytes.contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mime_lower = mime_type.trim().to_ascii_lowercase();
    let ext_lower = ext.trim().to_ascii_lowercase();

    let is_text_mime = mime_lower.starts_with("text/")
        || matches!(
            mime_lower.as_str(),
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/typescript"
                | "application/x-yaml"
                | "application/yaml"
                | "application/toml"
                | "application/sql"
                | "application/x-sh"
        )
        || mime_lower.ends_with("+json")
        || mime_lower.ends_with("+xml");

    let is_text_ext = matches!(
        ext_lower.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "json"
            | "jsonl"
            | "csv"
            | "tsv"
            | "xml"
            | "yaml"
            | "yml"
            | "toml"
            | "ini"
            | "cfg"
            | "conf"
            | "env"
            | "log"
            | "sql"
            | "html"
            | "htm"
            | "css"
            | "scss"
            | "less"
            | "js"
            | "mjs"
            | "cjs"
            | "jsx"
            | "ts"
            | "tsx"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "swift"
            | "sh"
            | "bash"
            | "zsh"
            | "ps1"
            | "bat"
            | "cmd"
            | "svg"
            | "gitignore"
            | "dockerfile"
    );

    let is_plain_octet = (mime_lower.is_empty() || mime_lower == "application/octet-stream")
        && !text
            .bytes()
            .any(|b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r'));

    if is_text_mime || is_text_ext || is_plain_octet {
        // Return static-lifetime check marker; caller uses original `text`.
        let _ = text;
        Some("")
    } else {
        None
    }
}

pub fn build_prompt_blocks_for_attachments(
    session_id: &str,
    full_content: String,
    attachments: Option<Vec<PromptAttachment>>,
    caps: PromptAttachmentCapabilities,
    uploads_root: &std::path::Path,
) -> Vec<PromptContentBlock> {
    let mut prompt_blocks = vec![PromptContentBlock::text(full_content)];
    let Some(atts) = attachments else {
        return prompt_blocks;
    };

    let safe_session = sanitize_attachment_segment(session_id, "session");
    let session_dir = uploads_root.join(safe_session);

    for att in atts {
        if att.data.trim().is_empty() {
            if let Some(ref id) = att.id {
                let trimmed_id = id.trim();
                if !trimmed_id.is_empty() {
                    let display_name = att
                        .name
                        .as_deref()
                        .filter(|n| !n.trim().is_empty())
                        .unwrap_or("attachment");
                    prompt_blocks.push(PromptContentBlock::text(format!(
                        "[Attached file: {} (id: {}) could not be loaded from disk storage.]",
                        display_name, trimmed_id
                    )));
                }
            }
            continue;
        }
        let mime_lower = att.mime_type.to_ascii_lowercase();
        let is_image = att.kind == "image" || mime_lower.starts_with("image/");
        let is_audio = mime_lower.starts_with("audio/");

        if is_image && caps.supports_images {
            prompt_blocks.push(PromptContentBlock::image(att.data, att.mime_type));
            continue;
        }
        if is_audio && caps.supports_audio {
            prompt_blocks.push(PromptContentBlock::audio(att.data, att.mime_type));
            continue;
        }

        let display_name = att
            .name
            .as_deref()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or("attachment")
            .to_string();
        let mime_display = if att.mime_type.trim().is_empty() {
            "application/octet-stream".to_string()
        } else {
            att.mime_type.clone()
        };

        let bytes = match decode_base64(&att.data) {
            Ok(b) => b,
            Err(err) => {
                prompt_blocks.push(PromptContentBlock::text(format!(
                    "[Attached file: {} ({}) could not be decoded: {}]",
                    display_name, mime_display, err
                )));
                continue;
            }
        };

        let safe_name = sanitize_attachment_segment(&display_name, "attachment");
        let short_uuid = uuid::Uuid::new_v4()
            .to_string()
            .split('-')
            .next()
            .unwrap_or("file")
            .to_string();
        let staged_path = session_dir.join(format!("{}-{}", short_uuid, safe_name));
        if let Err(err) = std::fs::create_dir_all(&session_dir)
            .and_then(|_| std::fs::write(&staged_path, &bytes))
        {
            prompt_blocks.push(PromptContentBlock::text(format!(
                "[Attached file: {} ({}, {} bytes) could not be staged to disk: {}]",
                display_name,
                mime_display,
                bytes.len(),
                err
            )));
            continue;
        }

        let staged_path_display = staged_path.to_string_lossy().to_string();
        let file_uri = path_to_file_uri(&staged_path);
        let ext = std::path::Path::new(&safe_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");

        if is_text_inlineable(&mime_display, ext, &bytes).is_some() {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if caps.supports_embedded_context {
                prompt_blocks.push(PromptContentBlock::embedded_text_resource(
                    file_uri,
                    Some(mime_display),
                    text,
                ));
            } else {
                prompt_blocks.push(PromptContentBlock::text(format!(
                    "[Attached file: {} ({}, {} bytes, saved at: {})]\n```{}\n{}\n```",
                    display_name,
                    mime_display,
                    bytes.len(),
                    staged_path_display,
                    ext,
                    text
                )));
            }
        } else {
            if caps.supports_embedded_context && bytes.len() <= MAX_EMBEDDED_BLOB_BYTES {
                prompt_blocks.push(PromptContentBlock::embedded_blob_resource(
                    file_uri,
                    Some(mime_display.clone()),
                    att.data,
                ));
            }
            prompt_blocks.push(PromptContentBlock::text(format!(
                "[Attached file: {} ({}, {} bytes) saved at: {}. You can inspect or read this file from that path.]",
                display_name,
                mime_display,
                bytes.len(),
                staged_path_display
            )));
        }
    }

    prompt_blocks
}

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum PromptUpdate {
    Delta {
        delta: String,
    },
    ThoughtDelta {
        delta: String,
    },
    AvailableCommands {
        commands: Vec<AvailableCommand>,
    },
    #[serde(rename_all = "camelCase")]
    ConfigOptions {
        config_options: Vec<SessionConfigOption>,
    },
    #[serde(rename_all = "camelCase")]
    Plan {
        entries: Vec<PlanEntry>,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        tool_call_id: String,
        title: String,
        name: Option<String>,
        status: String,
        kind: Option<String>,
        command: Option<String>,
        output: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SubagentUpdate {
        subagent: PersistedSubagent,
    },
    #[serde(rename_all = "camelCase")]
    FileChanges {
        changes: Vec<FileChangeEntry>,
    },
    Usage {
        usage: Value,
    },
    #[serde(rename_all = "camelCase")]
    CompactionUpdate {
        compaction: PersistedCompaction,
    },
    #[serde(rename_all = "camelCase")]
    SessionInfo {
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    Stop {
        stop_reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        steps: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        llm_ms: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_ms: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ttft_ms: Option<i64>,
    },
    Error {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    ModelFallback {
        #[serde(skip_serializing_if = "Option::is_none")]
        original_model: Option<String>,
        active_model: String,
        reason: String,
        failure_category: String,
    },
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PermissionRequestEvent {
    request_id: String,
    session_id: String,
    title: String,
    tool_name: Option<String>,
    kind: Option<String>,
    raw_input: Option<Value>,
    options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLogEvent {
    pub session_id: String,
    pub timestamp: String,
    pub direction: String,
    pub summary: String,
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConsoleEvent {
    pub session_id: String,
    pub timestamp: String,
    pub source: String,
    pub title: Option<String>,
    pub text: String,
}

fn tail_utf8_at_or_after(value: &str, start: usize) -> &str {
    if start >= value.len() {
        return "";
    }
    let mut cut = start;
    while cut < value.len() && !value.is_char_boundary(cut) {
        cut += 1;
    }
    &value[cut..]
}

fn cap_live_text_tail(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let prefix = LIVE_TEXT_TRUNCATED_PREFIX;
    if max_bytes <= prefix.len() {
        return prefix[..max_bytes].to_string();
    }
    let tail_budget = max_bytes - prefix.len();
    let tail_start = value.len().saturating_sub(tail_budget);
    let tail = tail_utf8_at_or_after(value, tail_start);
    let mut out = String::with_capacity(prefix.len() + tail.len());
    out.push_str(prefix);
    out.push_str(tail);
    out
}

fn cap_live_text_head(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let suffix = LIVE_TEXT_TRUNCATED_SUFFIX;
    if max_bytes <= suffix.len() {
        return suffix[..max_bytes].to_string();
    }
    let body_budget = max_bytes - suffix.len();
    let mut cut = body_budget;
    while cut > 0 && !value.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut out = String::with_capacity(cut + suffix.len());
    out.push_str(&value[..cut]);
    out.push_str(suffix);
    out
}

fn cap_session_console_entry_text(value: &str) -> String {
    cap_live_text_tail(value, MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES)
}

fn normalize_console_entry(mut entry: AcpConsoleEvent) -> AcpConsoleEvent {
    if entry.text.len() > MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES {
        entry.text = cap_session_console_entry_text(&entry.text);
    }
    entry
}

fn append_capped_console_text(existing: &mut String, addition: &str) {
    if existing.len() + addition.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES {
        existing.push_str(addition);
        return;
    }
    let combined = format!("{}{}", existing, addition);
    *existing = cap_session_console_entry_text(&combined);
}

fn record_console_entry(
    store: &StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>,
    entry: AcpConsoleEvent,
) {
    let entry = normalize_console_entry(entry);
    let Ok(mut map) = store.lock() else {
        return;
    };
    let queue = map.entry(entry.session_id.clone()).or_default();
    if let Some(last) = queue.back_mut() {
        if entry.source == "thought"
            && last.source == "thought"
            && last.title.as_deref().unwrap_or("") == entry.title.as_deref().unwrap_or("")
        {
            append_capped_console_text(&mut last.text, &entry.text);
            return;
        }
        if entry.source == "stdout"
            && last.source == "stdout"
            && last.title.as_deref().map(|t| !t.is_empty()).unwrap_or(false)
            && last.title == entry.title
            && !last.text.ends_with('\n')
        {
            append_capped_console_text(&mut last.text, &entry.text);
            return;
        }
    }
    if entry.source == "thought" && entry.text.trim().is_empty() {
        return;
    }
    queue.push_back(entry);
    while queue.len() > MAX_SESSION_CONSOLE_ENTRIES {
        queue.pop_front();
    }
}

pub const MAX_ACP_LOG_RAW_BYTES: usize = 16 * 1024;
pub const MAX_ACP_LOG_SUMMARY_BYTES: usize = 16 * 1024;
pub const ACP_LOG_TRUNCATED_SUFFIX: &str = LIVE_TEXT_TRUNCATED_SUFFIX;

pub fn truncate_acp_log_raw(raw: &str, max_bytes: usize) -> String {
    cap_live_text_head(raw, max_bytes)
}

fn cap_acp_log_entry(entry: &mut AcpLogEvent) {
    if entry.raw.len() > MAX_ACP_LOG_RAW_BYTES {
        entry.raw = truncate_acp_log_raw(&entry.raw, MAX_ACP_LOG_RAW_BYTES);
    }
    if entry.summary.len() > MAX_ACP_LOG_SUMMARY_BYTES {
        entry.summary = cap_live_text_head(&entry.summary, MAX_ACP_LOG_SUMMARY_BYTES);
    }
}

fn normalize_acp_log_entry(mut entry: AcpLogEvent) -> AcpLogEvent {
    cap_acp_log_entry(&mut entry);
    entry
}

fn record_acp_log(
    store: &StdMutex<HashMap<String, VecDeque<AcpLogEvent>>>,
    entry: AcpLogEvent,
) {
    let Ok(mut map) = store.lock() else {
        return;
    };
    let queue = map.entry(entry.session_id.clone()).or_default();
    queue.push_back(entry);
    while queue.len() > MAX_SESSION_ACP_LOGS {
        queue.pop_front();
    }
}

fn emit_event<T: serde::Serialize>(sink: Option<&Arc<dyn EventSink>>, event: &str, payload: T) {
    if let Some(sink) = sink {
        if let Ok(val) = serde_json::to_value(payload) {
            sink.emit(event, val);
        }
    }
}

pub fn emit_acp_log(
    sink: Option<&Arc<dyn EventSink>>,
    acp_logs: Option<&StdMutex<HashMap<String, VecDeque<AcpLogEvent>>>>,
    entry: AcpLogEvent,
) {
    let entry = normalize_acp_log_entry(entry);
    if let Some(store) = acp_logs {
        record_acp_log(store, entry.clone());
    }
    emit_event(sink, "acp-log", entry);
}

pub(crate) fn emit_console_event(
    sink: Option<&Arc<dyn EventSink>>,
    console_logs: Option<&StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
    entry: AcpConsoleEvent,
) {
    let entry = normalize_console_entry(entry);
    if let Some(store) = console_logs {
        record_console_entry(store, entry.clone());
    }
    emit_event(sink, "acp-console", entry);
}

pub(crate) fn emit_console(
    sink: Option<&Arc<dyn EventSink>>,
    console_logs: Option<&StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
    session_id: &str,
    source: &str,
    title: Option<String>,
    text: impl Into<String>,
) {
    let entry = AcpConsoleEvent {
        session_id: session_id.to_string(),
        timestamp: Utc::now().to_rfc3339(),
        source: source.to_string(),
        title,
        text: text.into(),
    };
    emit_console_event(sink, console_logs, entry);
}

fn make_session_traffic_logger(
    sink: Option<Arc<dyn EventSink>>,
    acp_logs: Arc<StdMutex<HashMap<String, VecDeque<AcpLogEvent>>>>,
    session_id: String,
) -> TrafficLogger {
    Arc::new(move |direction: &str, raw: &str| {
        let summary = summarize_acp_message(raw);
        eprintln!("[acp {}] {}", direction, summary);
        emit_acp_log(
            sink.as_ref(),
            Some(&acp_logs),
            AcpLogEvent {
                session_id: session_id.clone(),
                timestamp: Utc::now().to_rfc3339(),
                direction: direction.to_string(),
                summary,
                raw: raw.to_string(),
            },
        );
    })
}

/// Format an ACP lifecycle error with phase/exit/stderr/disk-full/log-path context,
/// emit it to both the session's ACP Log and ACP Console, and persist it to the
/// bounded backend error log file when configured.
#[allow(clippy::too_many_arguments)]
fn record_acp_lifecycle_error(
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    phase: &str,
    agent_id: Option<&str>,
    agent_name: Option<&str>,
    base_error: &str,
    exit_status: Option<&str>,
    stderr_snippet: Option<&str>,
) -> String {
    let formatted = crate::error_log::format_acp_diagnostic_error(
        phase,
        agent_name,
        base_error,
        exit_status,
        stderr_snippet,
        acp_manager.error_log_path(),
    );

    eprintln!(
        "[acp error] phase={} session={} agent={} {}",
        phase,
        session_id,
        agent_name.or(agent_id).unwrap_or("-"),
        formatted
    );

    let summary_first_line = formatted
        .lines()
        .next()
        .unwrap_or(&formatted)
        .chars()
        .take(200)
        .collect::<String>();

    emit_acp_log(
        sink,
        Some(&acp_manager.session_acp_logs),
        AcpLogEvent {
            session_id: session_id.to_string(),
            timestamp: Utc::now().to_rfc3339(),
            direction: "error".to_string(),
            summary: summary_first_line,
            raw: formatted.clone(),
        },
    );

    emit_console(
        sink,
        Some(&acp_manager.session_console_logs),
        session_id,
        "stderr",
        agent_name.map(String::from),
        formatted.clone(),
    );

    if let Some(ref logger) = acp_manager.error_logger {
        let entry = crate::error_log::PersistentErrorEntry::acp_error(
            phase,
            Some(session_id.to_string()),
            agent_id.map(String::from),
            agent_name.map(String::from),
            exit_status.map(String::from),
            base_error,
            stderr_snippet.map(String::from),
        );
        logger.log_entry(&entry);
    }

    formatted
}

fn summarize_acp_message(raw: &str) -> String {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return raw.chars().take(120).collect();
    };
    if let Some(method) = v.get("method").and_then(|m| m.as_str()) {
        if method == "session/update" {
            if let Some(kind) = v
                .get("params")
                .and_then(|p| p.get("update"))
                .and_then(|u| u.get("sessionUpdate"))
                .and_then(|s| s.as_str())
            {
                return format!("session/update ({})", kind);
            }
        }
        return method.to_string();
    }
    if v.get("result").is_some() {
        let id = v.get("id").map(|i| i.to_string()).unwrap_or_default();
        return format!("response #{}", id);
    }
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("error");
        return format!("error: {}", msg);
    }
    raw.chars().take(120).collect()
}

fn parse_default_config_options_map(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    map.insert(k, trimmed.to_string());
                }
            }
        }
    }
    map
}

fn sort_default_config_options(mut merged: HashMap<String, String>) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = merged.drain().collect();
    pairs.sort_by(|(a, _), (b, _)| {
        let a_is_model = a == "model";
        let b_is_model = b == "model";
        b_is_model.cmp(&a_is_model).then_with(|| a.cmp(b))
    });
    pairs
}

pub fn parse_default_config_options(raw: &str) -> Vec<(String, String)> {
    merge_default_config_options(raw, None)
}

/// Raw merge of agent and project default config JSON (project values win).
/// Does not validate against any agent catalog; callers applying these values
/// to an ACP agent should use `merge_default_config_options_for_catalog` (or
/// the layered `resolve_default_config_options_for_catalog`).
pub fn merge_default_config_options(
    agent_raw: &str,
    project_raw: Option<&str>,
) -> Vec<(String, String)> {
    let mut merged = parse_default_config_options_map(agent_raw);
    if let Some(raw) = project_raw {
        merged.extend(parse_default_config_options_map(raw));
    }
    sort_default_config_options(merged)
}

/// Validate a single config value against an agent's config catalog. Returns
/// the canonical value when the option id exists in the catalog and passes the
/// same validation used for explicit overrides (`validate_config_option_value`):
/// select values must match an advertised choice (case-insensitive value/name
/// and unique-prefix canonicalization). Invalid values return `None` so callers
/// skip them instead of sending values the target agent does not understand.
pub fn catalog_config_option_value(
    options: &[SessionConfigOption],
    option_id: &str,
    raw_value: &str,
) -> Option<String> {
    let option = options.iter().find(|opt| opt.id == option_id)?;
    validate_config_option_value(option, raw_value).ok()
}

/// Resolve layered default config values (e.g. agent, project, connector) in
/// precedence order against an agent catalog. Later layers override earlier
/// layers only with catalog-valid values; an invalid value is ignored so it
/// never clobbers a valid lower-precedence default such as the agent
/// connection's own default.
pub fn resolve_default_config_options_for_catalog(
    options: &[SessionConfigOption],
    layers: &[&HashMap<String, String>],
) -> HashMap<String, String> {
    let mut resolved = HashMap::new();
    for layer in layers {
        for (option_id, value) in *layer {
            if let Some(valid) = catalog_config_option_value(options, option_id, value) {
                resolved.insert(option_id.clone(), valid);
            }
        }
    }
    resolved
}

/// Merge raw agent and project default config JSON scoped to the target
/// agent's catalog. Invalid project values fall back to valid agent defaults;
/// unknown option ids and invalid select values from either source are skipped.
pub fn merge_default_config_options_for_catalog(
    options: &[SessionConfigOption],
    agent_raw: &str,
    project_raw: Option<&str>,
) -> HashMap<String, String> {
    let agent_defaults = parse_default_config_options_map(agent_raw);
    let project_defaults = project_raw
        .map(parse_default_config_options_map)
        .unwrap_or_default();
    resolve_default_config_options_for_catalog(options, &[&agent_defaults, &project_defaults])
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTestResult {
    pub ok: bool,
    pub needs_auth: bool,
    pub message: String,
    pub config_options: Vec<SessionConfigOption>,
}

async fn check_devin_needs_auth(agent_config: &str) -> bool {
    let Ok(config) = serde_json::from_str::<Value>(agent_config) else {
        return false;
    };
    let Some(command) = config.get("command").and_then(|v| v.as_str()) else {
        return false;
    };
    let file_name = command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase();
    if !matches!(file_name.as_str(), "devin" | "devin.exe") {
        return false;
    }

    let command_for_resolve = command.to_string();
    let (resolved_cmd, enriched_path) = tokio::task::spawn_blocking(move || {
        let resolved = crate::acp::discovery::resolve_executable_path(&command_for_resolve)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(command_for_resolve);
        let path = crate::acp::transports::enriched_process_path(None);
        (resolved, path)
    })
    .await
    .unwrap_or_else(|_| (command.to_string(), None));
    let mut cmd = tokio::process::Command::new(&resolved_cmd);
    cmd.args(["auth", "status"]);
    if let Some(enriched_path) = enriched_path {
        cmd.env("PATH", enriched_path);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output().await {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
            let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
            !out.status.success()
                || stdout.contains("not logged in")
                || stderr.contains("not logged in")
        }
        Err(_) => false,
    }
}

/// Heuristic check for ACP / CLI connection errors that indicate missing, expired,
/// or unsupported authentication rather than a generic transport or binary failure.
pub fn error_indicates_needs_auth(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "not logged in",
        "not authenticated",
        "unauthenticated",
        "unauthorized",
        "authentication required",
        "auth required",
        "login required",
        "please sign in",
        "please log in",
        "sign in required",
        "invalid api key",
        "missing api key",
        "api key not found",
        "api key is required",
        "no api key",
        "ineligibletiererror",
        "no longer supported for gemini code assist",
        "credential",
        "401",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

pub async fn test_agent_connection(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
) -> Result<AgentTestResult, String> {
    invalidate_agent_catalog(db, acp_manager, &agent_connection_id).await;
    let agent = fetch_agent_connection(db, &agent_connection_id).await?;
    if check_devin_needs_auth(&agent.config).await {
        return Ok(AgentTestResult {
            ok: false,
            needs_auth: true,
            message: "Devin CLI is not logged in. Start a chat with Devin or run `devin auth login`.".to_string(),
            config_options: Vec::new(),
        });
    }
    match probe_agent_config_options(db, acp_manager, agent_connection_id, None).await {
        Ok(opts) => Ok(AgentTestResult {
            ok: true,
            needs_auth: false,
            message: format!("Connected ({} option(s) available)", opts.len()),
            config_options: opts,
        }),
        Err(err) => {
            let needs_auth = error_indicates_needs_auth(&err);
            Ok(AgentTestResult {
                ok: false,
                needs_auth,
                message: err,
                config_options: Vec::new(),
            })
        }
    }
}

pub async fn check_session_agent_auth(db: &Db, session_id: String) -> Result<bool, String> {
    let session = fetch_session(db, &session_id).await?;
    let Some(agent_id) = session.agent_connection_id else {
        return Ok(false);
    };
    let agent = fetch_agent_connection(db, &agent_id).await?;
    Ok(check_devin_needs_auth(&agent.config).await)
}

fn resolve_probe_cwd(working_dir: Option<&str>) -> String {
    working_dir
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| ".".to_string())
        })
}

fn agent_catalog_fingerprint(agent: &AgentConnection, probe_cwd: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(agent.transport.as_bytes());
    hasher.update([0u8]);
    hasher.update(agent.config.as_bytes());
    hasher.update([0u8]);
    hasher.update(probe_cwd.as_bytes());
    hex::encode(hasher.finalize())
}

fn catalog_meta_is_fresh(
    meta: &AgentCatalogMeta,
    desired_fingerprint: &str,
    desired_cwd: &str,
    now_ms: i64,
) -> bool {
    meta.fingerprint == desired_fingerprint
        && meta.probe_cwd == desired_cwd
        && now_ms.saturating_sub(meta.fetched_at_ms) < AGENT_CATALOG_TTL_MS
}

impl AgentCatalogRuntime {
    async fn probe_lock(&self, agent_connection_id: &str) -> Arc<TokioMutex<()>> {
        let mut locks = self.agent_probe_locks.lock().await;
        locks
            .entry(agent_connection_id.to_string())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    }

    async fn catalog_generation(&self, agent_connection_id: &str) -> u64 {
        let generations = self.agent_generations.lock().await;
        current_agent_generation(&generations, agent_connection_id).catalog
    }
}

async fn agent_generation_snapshot(
    acp_manager: &AcpSessionManager,
    agent_connection_id: &str,
) -> AgentGeneration {
    let generations = acp_manager.agent_generations.lock().await;
    current_agent_generation(&generations, agent_connection_id)
}

/// True while a background catalog refresh is running for the given agent.
pub async fn is_agent_catalog_refresh_inflight(
    acp_manager: &AcpSessionManager,
    agent_connection_id: &str,
) -> bool {
    let prefix = format!("{}|", agent_connection_id);
    acp_manager
        .catalog_refresh_inflight
        .lock()
        .await
        .keys()
        .any(|key| key.starts_with(&prefix))
}

async fn hydrate_agent_catalog_runtime(
    runtime: &AgentCatalogRuntime,
    agent_id: &str,
    options: &[SessionConfigOption],
    commands: &[AvailableCommand],
    supports_images: bool,
    supports_mcp_http: bool,
    meta: AgentCatalogMeta,
) {
    runtime
        .probed_options
        .lock()
        .await
        .insert(agent_id.to_string(), options.to_vec());
    runtime
        .probed_mcp_http
        .lock()
        .await
        .insert(agent_id.to_string(), supports_mcp_http);
    runtime
        .probed_supports_images
        .lock()
        .await
        .insert(agent_id.to_string(), supports_images);
    runtime
        .probed_available_commands
        .lock()
        .await
        .insert(agent_id.to_string(), commands.to_vec());
    runtime
        .probed_catalog_meta
        .lock()
        .await
        .insert(agent_id.to_string(), meta);
}

async fn hydrate_agent_catalog_runtime_if_current(
    runtime: &AgentCatalogRuntime,
    agent_id: &str,
    options: &[SessionConfigOption],
    commands: &[AvailableCommand],
    supports_images: bool,
    supports_mcp_http: bool,
    meta: AgentCatalogMeta,
    expected_generation: u64,
) -> bool {
    let generations = runtime.agent_generations.lock().await;
    if current_agent_generation(&generations, agent_id).catalog != expected_generation {
        return false;
    }
    hydrate_agent_catalog_runtime(
        runtime,
        agent_id,
        options,
        commands,
        supports_images,
        supports_mcp_http,
        meta,
    )
    .await;
    true
}

/// Accept prompt-path live `ConfigOptions` as the agent's cached catalog only
/// if the catalog generation is still the one captured inside
/// `ensure_acp_session`. Check + cache update are atomic under the generation
/// lock so an invalidation cannot race between them.
async fn update_prompt_agent_catalog_if_current(
    acp_manager: &AcpSessionManager,
    agent_id: &str,
    session_id: &str,
    client: &Arc<AcpClient>,
    options: &[SessionConfigOption],
    meta: Option<AgentCatalogMeta>,
    expected_generation: AgentGeneration,
) -> bool {
    let generations = acp_manager.agent_generations.lock().await;
    let current_generation = current_agent_generation(&generations, agent_id);
    if current_generation != expected_generation {
        // Agent config/defaults changed while the prompt was running; never
        // cache this turn's options as the agent catalog. Only retire the
        // cached session when the runtime config changed (only if it is still
        // the exact client this turn used): defaults/name-only invalidations
        // must leave live sessions running.
        let stale_client = if current_generation.client != expected_generation.client {
            let mut sessions = acp_manager.sessions.lock().await;
            let matches = sessions.get(session_id).is_some_and(|entry| {
                entry.agent_id == agent_id && Arc::ptr_eq(&entry.client, client)
            });
            if matches {
                sessions.remove(session_id).map(|entry| entry.client)
            } else {
                None
            }
        } else {
            None
        };
        drop(generations);
        if let Some(stale_client) = stale_client {
            let _ = stale_client.close().await;
        }
        return false;
    }
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_id.to_string(), options.to_vec());
    if let Some(meta) = meta {
        acp_manager
            .probed_catalog_meta
            .lock()
            .await
            .insert(agent_id.to_string(), meta);
    }
    if let Some(entry) = acp_manager.sessions.lock().await.get_mut(session_id) {
        if entry.agent_id == agent_id {
            entry.config_options = options.to_vec();
        }
    }
    true
}

async fn store_agent_catalog(
    db: &Db,
    runtime: &AgentCatalogRuntime,
    agent_id: &str,
    probed: &ProbedAgentCatalog,
    probe_cwd: &str,
    fingerprint: &str,
    fetched_at_ms: i64,
    expected_generation: u64,
) -> bool {
    let generations = runtime.agent_generations.lock().await;
    if current_agent_generation(&generations, agent_id).catalog != expected_generation {
        return false;
    }
    let options_json = serde_json::to_string(&probed.options).unwrap_or_else(|_| "[]".to_string());
    let commands_json =
        serde_json::to_string(&probed.available_commands).unwrap_or_else(|_| "[]".to_string());
    if let Err(err) = query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, \
         available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, \
         supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, \
         fingerprint = excluded.fingerprint, \
         fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(agent_id)
    .bind(&options_json)
    .bind(&commands_json)
    .bind(probed.supports_images)
    .bind(probed.supports_mcp_http)
    .bind(probe_cwd)
    .bind(fingerprint)
    .bind(fetched_at_ms)
    .execute(db)
    .await
    {
        eprintln!(
            "[acp] failed to persist agent config catalog for {}: {}",
            agent_id, err
        );
    }
    let meta = AgentCatalogMeta {
        fingerprint: fingerprint.to_string(),
        fetched_at_ms,
        probe_cwd: probe_cwd.to_string(),
    };
    hydrate_agent_catalog_runtime(
        runtime,
        agent_id,
        &probed.options,
        &probed.available_commands,
        probed.supports_images,
        probed.supports_mcp_http,
        meta,
    )
    .await;
    true
}

async fn load_agent_catalog_row(db: &Db, agent_id: &str) -> Option<AgentCatalogRow> {
    query_as::<_, AgentCatalogRow>(
        "SELECT options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms \
         FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(agent_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()
}

async fn invalidate_agent_catalog_locked(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_id: &str,
    generations: &mut HashMap<String, AgentGeneration>,
) {
    let entry = generations.entry(agent_id.to_string()).or_default();
    entry.catalog = entry.catalog.wrapping_add(1);
    acp_manager.probed_options.lock().await.remove(agent_id);
    acp_manager.probed_mcp_http.lock().await.remove(agent_id);
    acp_manager.probed_supports_images.lock().await.remove(agent_id);
    acp_manager
        .probed_available_commands
        .lock()
        .await
        .remove(agent_id);
    acp_manager.probed_catalog_meta.lock().await.remove(agent_id);
    if let Err(err) = query("DELETE FROM agent_config_catalogs WHERE agent_connection_id = ?")
        .bind(agent_id)
        .execute(db)
        .await
    {
        eprintln!(
            "[acp] failed to invalidate agent config catalog for {}: {}",
            agent_id, err
        );
    }
}

fn advance_agent_client_generation(
    generations: &mut HashMap<String, AgentGeneration>,
    agent_id: &str,
) {
    let entry = generations.entry(agent_id.to_string()).or_default();
    entry.client = entry.client.wrapping_add(1);
}

pub async fn invalidate_agent_catalog(db: &Db, acp_manager: &AcpSessionManager, agent_id: &str) {
    // Bump the generation first and hold the generation lock across the cache
    // clear + DB invalidation so an in-flight probe/store with the old token
    // cannot repopulate the catalog afterwards.
    let mut generations = acp_manager.agent_generations.lock().await;
    invalidate_agent_catalog_locked(db, acp_manager, agent_id, &mut generations).await;
    // Explicit catalog invalidation (login/test-connection) also treats
    // cached clients as stale at the end of any in-flight prompt.
    advance_agent_client_generation(&mut generations, agent_id);
}

async fn run_agent_config_probe(
    db: &Db,
    secret_store: &Arc<crate::secrets::SecretStore>,
    agent: &AgentConnection,
    probe_cwd: &str,
    timeout: std::time::Duration,
) -> Result<ProbedAgentCatalog, String> {
    let cwd = probe_cwd.to_string();
    let stderr_tail: Arc<std::sync::Mutex<Vec<String>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let stderr_buf = stderr_tail.clone();
    let on_stderr: StderrCallback = Arc::new(move |line: String| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = stderr_buf.lock() {
            guard.push(trimmed.to_string());
            if guard.len() > 8 {
                let overflow = guard.len() - 8;
                guard.drain(0..overflow);
            }
        }
    });

    let format_stderr_suffix = || -> String {
        let lines = stderr_tail
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        if lines.is_empty() {
            String::new()
        } else {
            format!(" (last stderr: {})", lines.last().cloned().unwrap_or_default())
        }
    };

    let client = build_acp_client(
        db,
        secret_store.as_ref(),
        agent,
        Some(cwd.clone()),
        Some(on_stderr),
    )
    .await?;

    let init_res = match tokio::time::timeout(timeout, client.initialize()).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "Timed out waiting for ACP initialize after {}s{}",
                timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    };
    let supports_mcp_http = init_res.supports_mcp_http();
    let supports_images = init_res.supports_image_prompts();

    let new_res = match tokio::time::timeout(timeout, client.session_new(cwd)).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "ACP initialize succeeded, but session/new timed out after {}s{}",
                timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    };

    client.drain_notifications(150).await;
    let available_commands = client.available_commands();
    let options = new_res.resolved_config_options();
    let _ = client.close().await;

    Ok(ProbedAgentCatalog {
        options,
        available_commands,
        supports_images,
        supports_mcp_http,
    })
}

async fn maybe_spawn_agent_catalog_refresh(
    db: &Db,
    runtime: &AgentCatalogRuntime,
    agent_id: &str,
    probe_cwd: &str,
    desired_fingerprint: &str,
    timeout: Option<std::time::Duration>,
    sink: Option<Arc<dyn EventSink>>,
    notify_session_id: Option<String>,
) {
    let key = format!("{}|{}", agent_id, desired_fingerprint);
    let waiter = match (sink, notify_session_id) {
        (Some(sink), Some(session_id)) => Some(CatalogRefreshWaiter {
            sink: Some(sink),
            session_id: Some(session_id),
        }),
        _ => None,
    };
    {
        let mut inflight = runtime.catalog_refresh_inflight.lock().await;
        if let Some(waiters) = inflight.get_mut(&key) {
            if let Some(waiter) = waiter {
                let duplicate = waiters.iter().any(|existing| {
                    existing.session_id.is_some() && existing.session_id == waiter.session_id
                });
                if !duplicate {
                    waiters.push(waiter);
                }
            }
            return;
        }
        inflight.insert(key.clone(), waiter.into_iter().collect());
    }
    let db = db.clone();
    let runtime = runtime.clone();
    let agent_id = agent_id.to_string();
    let probe_cwd = probe_cwd.to_string();
    let desired_fingerprint = desired_fingerprint.to_string();
    let probe_timeout = timeout
        .map(|t| t.max(DEFAULT_AGENT_PROBE_TIMEOUT))
        .unwrap_or(DEFAULT_AGENT_PROBE_TIMEOUT);
    tokio::spawn(async move {
        let result: Result<bool, String> = async {
            let probe_lock = runtime.probe_lock(&agent_id).await;
            let _guard = probe_lock.lock().await;
            let expected_generation = runtime.catalog_generation(&agent_id).await;
            let now_ms = Utc::now().timestamp_millis();
            let meta = runtime
                .probed_catalog_meta
                .lock()
                .await
                .get(&agent_id)
                .cloned();
            if let Some(meta) = meta {
                if catalog_meta_is_fresh(&meta, &desired_fingerprint, &probe_cwd, now_ms) {
                    return Ok(false);
                }
            }
            let agent = fetch_agent_connection(&db, &agent_id).await?;
            // Do not probe against a config that no longer matches the request.
            if agent_catalog_fingerprint(&agent, &probe_cwd) != desired_fingerprint {
                return Ok(false);
            }
            let probed = run_agent_config_probe(
                &db,
                &runtime.secret_store,
                &agent,
                &probe_cwd,
                probe_timeout,
            )
            .await?;
            // Guard against the agent connection being updated/deleted while probing.
            let current_agent = fetch_agent_connection(&db, &agent_id).await?;
            let current_fp = agent_catalog_fingerprint(&current_agent, &probe_cwd);
            if current_fp != desired_fingerprint {
                return Ok(false);
            }
            let fetched_at_ms = Utc::now().timestamp_millis();
            let stored = store_agent_catalog(
                &db,
                &runtime,
                &agent_id,
                &probed,
                &probe_cwd,
                &desired_fingerprint,
                fetched_at_ms,
                expected_generation,
            )
            .await;
            Ok(stored)
        }
        .await;
        let waiters = runtime
            .catalog_refresh_inflight
            .lock()
            .await
            .remove(&key)
            .unwrap_or_default();
        match result {
            Ok(true) => {
                for waiter in waiters {
                    if let (Some(sink), Some(session_id)) = (waiter.sink, waiter.session_id) {
                        notify_session_refreshed_catalog(
                            &db,
                            &runtime,
                            &sink,
                            &session_id,
                            &agent_id,
                        )
                        .await;
                    }
                }
            }
            Ok(false) => {}
            Err(err) => {
                eprintln!(
                    "[acp] background agent catalog refresh failed for {}: {}",
                    agent_id, err
                );
            }
        }
    });
}

async fn notify_session_refreshed_catalog(
    db: &Db,
    runtime: &AgentCatalogRuntime,
    sink: &Arc<dyn EventSink>,
    session_id: &str,
    agent_id: &str,
) {
    let Ok(session) = fetch_session(db, session_id).await else {
        return;
    };
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|w| !w.is_empty())
    {
        return;
    }
    if session.agent_connection_id.as_deref() != Some(agent_id) {
        return;
    }
    let Some(mut options) = runtime
        .probed_options
        .lock()
        .await
        .get(agent_id)
        .cloned()
    else {
        return;
    };
    if options.is_empty() {
        return;
    }
    let agent = fetch_agent_connection(db, agent_id).await.ok();
    let project = match session.project_id.as_deref() {
        Some(pid) => fetch_project(db, pid).await.ok(),
        None => None,
    };
    let overrides = load_session_overrides_for_runtime(db, runtime, session_id).await;
    apply_effective_session_config_to_options(
        db,
        &session,
        agent.as_ref(),
        project.as_ref(),
        &overrides,
        &mut options,
    )
    .await;
    emit_event(
        Some(sink),
        "prompt-update",
        PromptUpdateEvent {
            session_id: session_id.to_string(),
            update: PromptUpdate::ConfigOptions {
                config_options: options,
            },
        },
    );
}

async fn probe_agent_config_options_internal(
    db: &Db,
    runtime: &AgentCatalogRuntime,
    agent_connection_id: String,
    working_dir: Option<&str>,
    timeout: Option<std::time::Duration>,
    sink: Option<Arc<dyn EventSink>>,
    notify_session_id: Option<String>,
) -> Result<Vec<SessionConfigOption>, String> {
    let probe_cwd = resolve_probe_cwd(working_dir);

    // 1. In-memory catalog (write-through cache for the persisted catalog).
    if let Some(cached) = runtime
        .probed_options
        .lock()
        .await
        .get(&agent_connection_id)
        .cloned()
    {
        if let Ok(agent) = fetch_agent_connection(db, &agent_connection_id).await {
            let desired_fp = agent_catalog_fingerprint(&agent, &probe_cwd);
            let meta = runtime
                .probed_catalog_meta
                .lock()
                .await
                .get(&agent_connection_id)
                .cloned();
            if let Some(meta) = meta {
                let now_ms = Utc::now().timestamp_millis();
                if !catalog_meta_is_fresh(&meta, &desired_fp, &probe_cwd, now_ms) {
                    maybe_spawn_agent_catalog_refresh(
                        db,
                        runtime,
                        &agent_connection_id,
                        &probe_cwd,
                        &desired_fp,
                        timeout,
                        sink,
                        notify_session_id,
                    )
                    .await;
                }
            }
        }
        return Ok(cached);
    }

    // 2. Persisted catalog (survives restarts).
    let expected_generation = runtime.catalog_generation(&agent_connection_id).await;
    if let Some(row) = load_agent_catalog_row(db, &agent_connection_id).await {
        if let Ok(options) = serde_json::from_str::<Vec<SessionConfigOption>>(&row.options_json) {
            let commands: Vec<AvailableCommand> =
                serde_json::from_str(&row.available_commands_json).unwrap_or_default();
            let meta = AgentCatalogMeta {
                fingerprint: row.fingerprint.clone(),
                fetched_at_ms: row.fetched_at_ms,
                probe_cwd: row.probe_cwd.clone(),
            };
            let hydrated = hydrate_agent_catalog_runtime_if_current(
                runtime,
                &agent_connection_id,
                &options,
                &commands,
                row.supports_images,
                row.supports_mcp_http,
                meta,
                expected_generation,
            )
            .await;
            if hydrated {
                if let Ok(agent) = fetch_agent_connection(db, &agent_connection_id).await {
                    let desired_fp = agent_catalog_fingerprint(&agent, &probe_cwd);
                    let now_ms = Utc::now().timestamp_millis();
                    let current_meta = AgentCatalogMeta {
                        fingerprint: row.fingerprint,
                        fetched_at_ms: row.fetched_at_ms,
                        probe_cwd: row.probe_cwd,
                    };
                    if !catalog_meta_is_fresh(&current_meta, &desired_fp, &probe_cwd, now_ms) {
                        maybe_spawn_agent_catalog_refresh(
                            db,
                            runtime,
                            &agent_connection_id,
                            &probe_cwd,
                            &desired_fp,
                            timeout,
                            sink,
                            notify_session_id,
                        )
                        .await;
                    }
                }
                return Ok(options);
            }
        }
    }

    let Some(timeout) = timeout else {
        return Ok(Vec::new());
    };

    let probe_lock = runtime.probe_lock(&agent_connection_id).await;
    let _probe_guard = probe_lock.lock().await;

    if let Some(cached) = runtime
        .probed_options
        .lock()
        .await
        .get(&agent_connection_id)
        .cloned()
    {
        return Ok(cached);
    }

    let expected_generation = runtime.catalog_generation(&agent_connection_id).await;
    if let Some(row) = load_agent_catalog_row(db, &agent_connection_id).await {
        if let Ok(options) = serde_json::from_str::<Vec<SessionConfigOption>>(&row.options_json) {
            let commands: Vec<AvailableCommand> =
                serde_json::from_str(&row.available_commands_json).unwrap_or_default();
            let meta = AgentCatalogMeta {
                fingerprint: row.fingerprint.clone(),
                fetched_at_ms: row.fetched_at_ms,
                probe_cwd: row.probe_cwd.clone(),
            };
            let hydrated = hydrate_agent_catalog_runtime_if_current(
                runtime,
                &agent_connection_id,
                &options,
                &commands,
                row.supports_images,
                row.supports_mcp_http,
                meta,
                expected_generation,
            )
            .await;
            if hydrated {
                if let Ok(agent) = fetch_agent_connection(db, &agent_connection_id).await {
                    let desired_fp = agent_catalog_fingerprint(&agent, &probe_cwd);
                    let now_ms = Utc::now().timestamp_millis();
                    let current_meta = AgentCatalogMeta {
                        fingerprint: row.fingerprint,
                        fetched_at_ms: row.fetched_at_ms,
                        probe_cwd: row.probe_cwd,
                    };
                    if !catalog_meta_is_fresh(&current_meta, &desired_fp, &probe_cwd, now_ms) {
                        maybe_spawn_agent_catalog_refresh(
                            db,
                            runtime,
                            &agent_connection_id,
                            &probe_cwd,
                            &desired_fp,
                            Some(timeout),
                            sink,
                            notify_session_id,
                        )
                        .await;
                    }
                }
                return Ok(options);
            }
        }
    }

    let expected_generation = runtime.catalog_generation(&agent_connection_id).await;
    let agent = fetch_agent_connection(db, &agent_connection_id).await?;
    let fingerprint = agent_catalog_fingerprint(&agent, &probe_cwd);
    let probed = run_agent_config_probe(db, &runtime.secret_store, &agent, &probe_cwd, timeout).await?;
    let current_agent = fetch_agent_connection(db, &agent_connection_id).await;
    if let Ok(current_agent) = current_agent {
        if agent_catalog_fingerprint(&current_agent, &probe_cwd) == fingerprint {
            let fetched_at_ms = Utc::now().timestamp_millis();
            store_agent_catalog(
                db,
                runtime,
                &agent_connection_id,
                &probed,
                &probe_cwd,
                &fingerprint,
                fetched_at_ms,
                expected_generation,
            )
            .await;
        }
    }
    Ok(probed.options)
}

pub async fn probe_agent_config_options(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<Vec<SessionConfigOption>, String> {
    probe_agent_config_options_with_timeout(
        db,
        acp_manager,
        agent_connection_id,
        working_dir,
        DEFAULT_AGENT_PROBE_TIMEOUT,
    )
    .await
}

pub async fn probe_agent_config_options_with_timeout(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
    working_dir: Option<String>,
    timeout: std::time::Duration,
) -> Result<Vec<SessionConfigOption>, String> {
    let runtime = acp_manager.catalog_runtime();
    probe_agent_config_options_internal(
        db,
        &runtime,
        agent_connection_id,
        working_dir.as_deref(),
        Some(timeout),
        None,
        None,
    )
    .await
}

pub async fn check_agent_supports_mcp_http(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<bool, String> {
    if let Some(cached) = acp_manager
        .probed_mcp_http
        .lock()
        .await
        .get(&agent_connection_id)
        .copied()
    {
        return Ok(cached);
    }

    probe_agent_config_options(db, acp_manager, agent_connection_id.clone(), working_dir).await?;
    Ok(acp_manager
        .probed_mcp_http
        .lock()
        .await
        .get(&agent_connection_id)
        .copied()
        .unwrap_or(false))
}

pub async fn run_ephemeral_acp_prompt(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent_connection_id: Option<String>,
    working_dir: Option<String>,
    prompt: String,
    timeout: std::time::Duration,
) -> Result<(String, String), String> {
    let resolved_agent_id = match agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => id.to_string(),
        None => match fetch_default_agent_id(db).await {
            Some(id) => id,
            None => list_agent_connections(db)
                .await?
                .into_iter()
                .next()
                .map(|a| a.id)
                .ok_or_else(|| {
                    "No agent connection configured. Add an agent in Settings first.".to_string()
                })?,
        },
    };

    let agent = fetch_agent_connection(db, &resolved_agent_id).await?;
    let cwd = working_dir
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| ".".to_string())
        });

    let stderr_tail: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
    let stderr_buf = stderr_tail.clone();
    let on_stderr: StderrCallback = Arc::new(move |line: String| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = stderr_buf.lock() {
            guard.push(trimmed.to_string());
            if guard.len() > 8 {
                let overflow = guard.len() - 8;
                guard.drain(0..overflow);
            }
        }
    });

    let format_stderr_suffix = || -> String {
        let lines = stderr_tail
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        if lines.is_empty() {
            String::new()
        } else {
            format!(" (last stderr: {})", lines.last().cloned().unwrap_or_default())
        }
    };

    let client = build_acp_client(
        db,
        secret_store,
        &agent,
        Some(cwd.clone()),
        Some(on_stderr),
    )
    .await?;
    let init_timeout = std::time::Duration::from_secs(30);

    match tokio::time::timeout(init_timeout, client.initialize()).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "Timed out waiting for ACP initialize after {}s{}",
                init_timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    }

    let new_res = match tokio::time::timeout(init_timeout, client.session_new(cwd)).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "ACP initialize succeeded, but session/new timed out after {}s{}",
                init_timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    };

    let reply_buf: Arc<StdMutex<String>> = Arc::new(StdMutex::new(String::new()));
    let reply_buf_cb = reply_buf.clone();
    let on_server_request: ServerRequestHandler =
        Arc::new(move |method: String, _params: Value| {
            Box::pin(async move {
                if method == "session/request_permission" {
                    Ok(serde_json::json!({
                        "outcome": {
                            "outcome": "cancelled"
                        }
                    }))
                } else {
                    Err((-32601, format!("Method not supported: {}", method)))
                }
            })
        });

    let prompt_res = tokio::time::timeout(
        timeout,
        client.prompt_streaming_with_handlers(
            new_res.session_id,
            prompt,
            move |update| {
                if let SessionUpdate::TextDelta { delta } = update {
                    if let Ok(mut guard) = reply_buf_cb.lock() {
                        guard.push_str(&delta);
                    }
                }
            },
            Some(on_server_request),
            None,
        ),
    )
    .await;

    let _ = client.close().await;

    match prompt_res {
        Ok(Ok(_)) => {
            let reply_text = reply_buf
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            if reply_text.trim().is_empty() {
                Err(format!(
                    "Agent returned an empty response{}",
                    format_stderr_suffix()
                ))
            } else {
                Ok((reply_text, resolved_agent_id))
            }
        }
        Ok(Err(e)) => Err(format!("{}{}", e, format_stderr_suffix())),
        Err(_) => Err(format!(
            "Timed out waiting for AI team generation after {}s{}",
            timeout.as_secs(),
            format_stderr_suffix()
        )),
    }
}

/// Remove a cached session entry only if it still holds the exact client that
/// was inserted by this fresh-open attempt. Safe to call whether the entry was
/// already evicted by an invalidation.
async fn remove_cached_session_if_same_client(
    acp_manager: &AcpSessionManager,
    session_id: &str,
    client: &Arc<AcpClient>,
) {
    let generations = acp_manager.agent_generations.lock().await;
    let removed = {
        let mut map = acp_manager.sessions.lock().await;
        let matches = map
            .get(session_id)
            .is_some_and(|entry| Arc::ptr_eq(&entry.client, client));
        if matches {
            map.remove(session_id)
        } else {
            None
        }
    };
    drop(generations);
    drop(removed);
}

const MAX_SESSION_OPEN_GENERATION_RETRIES: usize = 4;

enum EnsureAcpSessionAttempt {
    Ready(CachedAcpSession, AgentGeneration),
    StaleCatalogGeneration,
}

enum EnsureCommitOutcome {
    Committed,
    Stale,
    PersistError(String),
}

async fn ensure_acp_session(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
) -> Result<(CachedAcpSession, AgentGeneration), String> {
    for attempt in 0..MAX_SESSION_OPEN_GENERATION_RETRIES {
        match ensure_acp_session_attempt(sink, db, acp_manager, session_id).await? {
            EnsureAcpSessionAttempt::Ready(cached, generation) => return Ok((cached, generation)),
            EnsureAcpSessionAttempt::StaleCatalogGeneration => {
                if attempt + 1 >= MAX_SESSION_OPEN_GENERATION_RETRIES {
                    break;
                }
            }
        }
    }
    Err("Agent connection changed while opening the ACP session; retry".to_string())
}

async fn ensure_acp_session_attempt(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
) -> Result<EnsureAcpSessionAttempt, String> {
    let connect_lock = {
        let mut locks = acp_manager.session_connect_locks.lock().await;
        locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    let _connect_guard = connect_lock.lock().await;

    let mut session = fetch_session(db, session_id).await?;
    let agent_id = session
        .agent_connection_id
        .clone()
        .ok_or("No agent connection selected for this session")?;
    acp_manager
        .session_agent_ids
        .lock()
        .await
        .insert(session_id.to_string(), agent_id.clone());

    let worktree_missing = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|wt| !std::path::Path::new(wt).exists());

    // Pair the cached session with the catalog generation sampled under the
    // same generation lock that invalidation uses. This prevents pairing an old
    // client with a newer generation token if an agent update lands between the
    // cache lookup and the prompt-path catalog update.
    let stale_client = {
        let generations = acp_manager.agent_generations.lock().await;
        let current_generation = current_agent_generation(&generations, &agent_id);
        let mut map = acp_manager.sessions.lock().await;
        if let Some(cached) = map.get(session_id) {
            if cached.agent_id == agent_id && !worktree_missing {
                return Ok(EnsureAcpSessionAttempt::Ready(
                    cached.clone(),
                    current_generation,
                ));
            }
        }
        map.remove(session_id).map(|stale| stale.client)
    };
    if let Some(stale_client) = stale_client {
        if let Ok(mut attachments) = acp_manager.session_helix_app_mcp.lock() {
            attachments.remove(session_id);
        }
        let _ = stale_client.close().await;
    }

    // Sample the catalog generation BEFORE loading the agent row: invalidations
    // bump the generation after mutating the agent row, so any update that
    // lands after this sample forces a retry, and any update before it is
    // visible in the fetched agent config.
    let catalog_generation = agent_generation_snapshot(acp_manager, &agent_id).await;
    let agent = fetch_agent_connection(db, &agent_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let cwd = if session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        ensure_session_worktree_for_resume(db, &mut session, project.as_ref(), &agent.config).await
    } else if let Some(override_dir) = acp_manager
        .session_working_dir_overrides
        .lock()
        .await
        .get(session_id)
        .cloned()
        .filter(|s| !s.trim().is_empty())
    {
        override_dir
    } else {
        ensure_session_worktree_for_resume(db, &mut session, project.as_ref(), &agent.config).await
    };

    let console_logs_err = acp_manager.session_console_logs.clone();
    let sid_err = session_id.to_string();
    let sink_err = sink.cloned();
    let on_stderr: Option<StderrCallback> = Some(Arc::new(move |line: String| {
        emit_console(
            sink_err.as_ref(),
            Some(&console_logs_err),
            &sid_err,
            "stderr",
            None,
            line,
        );
    }));

    let project_devin_cfg = if agent.transport == "devin-cloud" {
        if let Some(pid) = session.project_id.as_deref() {
            get_project_devin_config(db, pid.to_string()).await.ok().flatten()
        } else {
            None
        }
    } else {
        None
    };

    let is_teamwork_worker = matches!(
        acp_manager
            .teamwork_session_bindings
            .lock()
            .await
            .get(session_id),
        Some(
            crate::teamwork::TeamworkSessionBinding::Worker { .. }
                | crate::teamwork::TeamworkSessionBinding::RemoteWorker { .. }
        )
    );

    let extra_env = crate::acp::omp::teamwork_worker_extra_env(
        is_teamwork_worker,
        crate::memory::is_omp_agent(&agent),
    );

    let is_captain_session = session
        .session_kind
        .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN);

    let client = Arc::new(
        match build_acp_client_with_options(
            db,
            &acp_manager.secret_store,
            &agent,
            Some(cwd.clone()),
            on_stderr,
            project_devin_cfg,
            extra_env,
            is_captain_session,
        )
        .await
        {
            Ok(c) => c,
            Err(e) => {
                let formatted = record_acp_lifecycle_error(
                    acp_manager,
                    sink,
                    session_id,
                    "spawn",
                    Some(&agent.id),
                    Some(&agent.name),
                    &e,
                    None,
                    None,
                );
                return Err(formatted);
            }
        },
    );
    client.set_traffic_logger(make_session_traffic_logger(
        sink.cloned(),
        acp_manager.session_acp_logs.clone(),
        session_id.to_string(),
    ));
    let init_res = match initialize_acp_client_with_cleanup(&client).await {
        Ok(r) => r,
        Err(e) => {
            let formatted = record_acp_lifecycle_error(
                acp_manager,
                sink,
                session_id,
                "initialize",
                Some(&agent.id),
                Some(&agent.name),
                &e,
                None,
                None,
            );
            return Err(formatted);
        }
    };
    let supports_mcp_http = init_res.supports_mcp_http();
    let supports_images = init_res.supports_image_prompts();
    let supports_audio = init_res.supports_audio_prompts();
    let supports_embedded_context = init_res.supports_embedded_context();

    let is_cloud_agent = agent.transport == "devin-cloud";
    let agent_mem_status = crate::memory::resolve_agent_memory_status(&agent);
    let mem_cfg =
        crate::memory::load_memory_config_with_secrets(db, &acp_manager.secret_store).await;
    let mem_scope_for_session = match session.project_id.as_deref() {
        Some(pid) if !pid.trim().is_empty() => crate::memory::MemoryScope::project(pid, None),
        _ => crate::memory::MemoryScope::global(),
    };
    let mem_target_for_session = crate::memory::resolve_memory_target(
        db,
        &acp_manager.secret_store,
        &mem_scope_for_session,
    )
    .await
    .ok();
    let mem_provider_active = mem_target_for_session
        .as_ref()
        .map(|t| t.context.enabled)
        .unwrap_or(false);
    let mut mcp_servers: Vec<Value> = Vec::new();
    if !is_cloud_agent
        && agent_mem_status.helix_memory_active
        && mem_provider_active
        && mem_cfg.retrieval_mode.has_mcp()
    {
        let mut mcp_guard = acp_manager.memory_mcp.lock().await;
        if mcp_guard.is_none() {
            if let Ok(srv) = crate::memory::mcp::MemoryMcpServer::start_with_state_and_sink(
                db.clone(),
                acp_manager.secret_store.clone(),
                Some(acp_manager.session_memory_versions.clone()),
                sink.cloned(),
            )
            .await
            {
                *mcp_guard = Some(srv);
            }
        }
        if let Some(ref srv) = *mcp_guard {
            let url = srv.url_for_session(session_id, is_teamwork_worker);
            mcp_servers.push(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
                "helix-memory",
                &url,
                Some(srv.bearer_token()),
                supports_mcp_http,
            ));
        }
    }

    if let Some(s) = sink {
        let session_browser = acp_manager.browser_pool.for_session(Some(session_id)).await;
        session_browser.set_event_sink(Arc::clone(s)).await;
    }
    let browser_cfg = crate::browser::load_browser_config(db).await;
    if !is_cloud_agent && browser_cfg.enabled {
        let mut bmcp_guard = acp_manager.browser_mcp.lock().await;
        if bmcp_guard.is_none() {
            if let Ok(srv) = crate::browser::mcp::BrowserMcpServer::start_with_pool(
                db.clone(),
                acp_manager.browser_pool.clone(),
                sink.cloned(),
            )
            .await
            {
                *bmcp_guard = Some(srv);
            }
        }
        if let Some(ref srv) = *bmcp_guard {
            mcp_servers.push(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
                "helix-browser",
                &srv.url_for_session(session_id),
                Some(srv.bearer_token()),
                supports_mcp_http,
            ));
        }
    }

    let mut helix_app_mcp_attached = false;
    if !is_cloud_agent {
        if let Some(descriptor) =
            resolve_app_control_mcp_descriptor(db, acp_manager, session_id, sink, supports_mcp_http)
                .await
        {
            mcp_servers.push(descriptor);
            helix_app_mcp_attached = true;
        }

        if let Some(descriptor) = resolve_source_control_mcp_descriptor(
            db,
            acp_manager,
            session.project_id.as_deref(),
            session_id,
            supports_mcp_http,
        )
        .await
        {
            mcp_servers.push(descriptor);
        }

        if let Some(descriptor) = resolve_secrets_mcp_descriptor(
            db,
            acp_manager,
            session.project_id.as_deref(),
            session_id,
            sink,
            supports_mcp_http,
        )
        .await
        {
            mcp_servers.push(descriptor);
        }

        if let Some(descriptor) =
            resolve_worker_mcp_descriptor(db, acp_manager, session_id, sink, supports_mcp_http)
                .await
        {
            mcp_servers.push(descriptor);
        }

        if let Some(descriptor) = resolve_notifications_mcp_descriptor(
            db,
            acp_manager,
            session.project_id.as_deref(),
            session_id,
            sink,
            supports_mcp_http,
        )
        .await
        {
            mcp_servers.push(descriptor);
        }

        if let Some(descriptor) =
            resolve_wakeups_mcp_descriptor(db, acp_manager, session_id, sink, supports_mcp_http)
                .await
        {
            mcp_servers.push(descriptor);
        }

        if let Some(descriptor) =
            resolve_desktop_mcp_descriptor(acp_manager, session_id, supports_mcp_http).await
        {
            mcp_servers.push(descriptor);
        }
    }

    let teamwork_binding = {
        let mut bindings = acp_manager.teamwork_session_bindings.lock().await;
        if let Some(existing) = bindings.get(session_id).cloned() {
            Some(existing)
        } else if let Ok(runs) =
            crate::teamwork::list_teamwork_runs_for_session(db, session_id.to_string()).await
        {
            if let Some(latest) = runs.first() {
                if matches!(
                    latest.status.as_str(),
                    "planning"
                        | "awaiting_approval"
                        | "running"
                        | "paused"
                        | "failed"
                        | "synthesizing"
                ) {
                    let binding = crate::teamwork::TeamworkSessionBinding::Planner {
                        run_id: latest.id.clone(),
                    };
                    bindings.insert(session_id.to_string(), binding.clone());
                    Some(binding)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some(binding) = teamwork_binding {
        match &binding {
            crate::teamwork::TeamworkSessionBinding::RemoteWorker {
                coordinator_mcp_url,
                coordinator_mcp_token,
                ..
            } => {
                if !coordinator_mcp_url.trim().is_empty() {
                    mcp_servers.push(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
                        "helix-teamwork",
                        coordinator_mcp_url,
                        Some(coordinator_mcp_token),
                        supports_mcp_http,
                    ));
                }
            }
            crate::teamwork::TeamworkSessionBinding::Planner { .. }
            | crate::teamwork::TeamworkSessionBinding::Worker { .. } => {
                let mut tmcp_guard = acp_manager.teamwork_mcp.lock().await;
                if tmcp_guard.is_none() {
                    if let Ok(srv) =
                        crate::teamwork::mcp::TeamworkMcpServer::start(db.clone()).await
                    {
                        *tmcp_guard = Some(srv);
                    }
                }
                if let Some(ref srv) = *tmcp_guard {
                    srv.set_event_sink(sink.cloned()).await;
                    let url = match &binding {
                        crate::teamwork::TeamworkSessionBinding::Planner { run_id } => {
                            srv.url_for_planner(run_id)
                        }
                        crate::teamwork::TeamworkSessionBinding::Worker {
                            run_id, task_id, ..
                        } => srv.url_for_worker(run_id, task_id),
                        crate::teamwork::TeamworkSessionBinding::RemoteWorker { .. } => {
                            unreachable!()
                        }
                    };
                    mcp_servers.push(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
                        "helix-teamwork",
                        &url,
                        Some(srv.bearer_token()),
                        supports_mcp_http,
                    ));
                }
            }
        }
    }

    if !is_cloud_agent {
        if let Ok(all_mcp) = list_mcp_servers(db).await {
            let proj_ids = project.as_ref().map(|p| p.enabled_mcp_server_ids.as_str());
            let effective_ids = resolve_effective_mcp_server_ids(
                session.enabled_mcp_server_ids.as_deref(),
                proj_ids,
                &all_mcp,
            );
            for srv in all_mcp {
                if effective_ids.iter().any(|id| id == &srv.id) {
                    if crate::mcp_oauth::is_mcp_oauth_enabled(&srv) {
                        match ensure_mcp_oauth_proxy(db, acp_manager).await {
                            Ok(proxy) => {
                                let proxy_url = proxy.url_for(&srv.id);
                                mcp_servers.push(
                                    crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
                                        &srv.name,
                                        &proxy_url,
                                        Some(proxy.bearer_token()),
                                        supports_mcp_http,
                                    ),
                                );
                            }
                            Err(e) => {
                                emit_console(
                                    sink,
                                    Some(&acp_manager.session_console_logs),
                                    session_id,
                                    "mcp",
                                    Some(srv.name.clone()),
                                    format!(
                                        "Skipped OAuth MCP server '{}': {}",
                                        srv.name, e
                                    ),
                                );
                            }
                        }
                        continue;
                    }
                    match build_acp_mcp_server_descriptor_resolved(
                        db,
                        &acp_manager.secret_store,
                        &srv,
                    )
                    .await
                    {
                        Ok(desc) => mcp_servers.push(desc),
                        Err(e) => {
                            emit_console(
                                sink,
                                Some(&acp_manager.session_console_logs),
                                session_id,
                                "mcp",
                                Some(srv.name.clone()),
                                format!("Skipped MCP server '{}': {}", srv.name, e),
                            );
                        }
                    }
                }
            }
        }
    }

    let opened = match open_acp_session_with_cleanup(
        &client,
        &init_res,
        session
            .acp_session_id
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
        &cwd,
        mcp_servers,
        acp_manager.session_load_timeout,
        sink,
        Some(&acp_manager.session_console_logs),
        session_id,
        &agent.name,
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            let formatted = record_acp_lifecycle_error(
                acp_manager,
                sink,
                session_id,
                "session open",
                Some(&agent.id),
                Some(&agent.name),
                &e,
                None,
                None,
            );
            return Err(formatted);
        }
    };
    let new_res = opened.session;
    let context_sent = opened.context_sent;
    let resume_failed = opened.resume_failed;

    // If the agent connection was updated/deleted while the open was in flight,
    // drop the stale client immediately and retry instead of applying config or
    // emitting events from an outdated agent.
    if agent_generation_snapshot(acp_manager, &agent_id).await != catalog_generation {
        let _ = client.close().await;
        return Ok(EnsureAcpSessionAttempt::StaleCatalogGeneration);
    }

    // Side effects from this open are deferred until the final generation
    // guard accepts the client, so a stale attempt cannot leak console entries,
    // commands, settings, or DB writes from the old agent config.
    let mut deferred_console: Vec<(String, Option<String>, String)> = Vec::new();
    let mut deferred_devin_org: Option<(String, String)> = None;
    let acp_session_id = new_res.session_id.clone();
    if agent.transport == "devin-cloud" {
        if let Some(discovered_org) = client.resolved_org_id() {
            deferred_devin_org = Some((
                format!("devin_discovered_org:{}", agent.id),
                discovered_org,
            ));
        }
    }

    let mut config_options = new_res.resolved_config_options();
    let catalog_options = config_options.clone();

    if !context_sent {
        deferred_console.push((
            "info".to_string(),
            Some(agent.name.clone()),
            format!("Connected to {} (cwd: {})", agent.name, cwd),
        ));
    }

    let session_overrides = get_session_config_overrides(db, acp_manager, &session.id).await;
    let session_override_ids: HashSet<String> = session_overrides.keys().cloned().collect();
    // Agent/project/connector defaults are scoped to the agent's catalog so an
    // invalid default never clobbers a valid agent default or is sent as an
    // unknown id/value. Explicit persisted per-session overrides are always
    // preserved, even when a resume/load response advertises an empty or
    // partial configOptions catalog.
    let effective_config: HashMap<String, String> = if context_sent {
        // A resumed ACP session already carries its own current config (e.g. OMP
        // restores its model from the session file). Only explicit per-session
        // overrides may modify it; agent/project/connector defaults are for new
        // sessions and must never clobber a resumed chat's model.
        session_overrides.clone()
    } else {
        let agent_defaults = parse_default_config_options_map(&agent.default_config_options);
        let project_defaults = project
            .as_ref()
            .map(|p| parse_default_config_options_map(&p.default_config_options))
            .unwrap_or_default();
        let connector_defaults =
            crate::connectors::get_connector_default_config_options_for_session(db, session_id)
                .await;
        let mut effective = resolve_default_config_options_for_catalog(
            &catalog_options,
            &[&agent_defaults, &project_defaults, &connector_defaults],
        );
        for (config_id, value) in &session_overrides {
            effective.insert(config_id.clone(), value.clone());
        }
        effective
    };
    let mut failed_override_ids: Vec<String> = Vec::new();
    for (config_id, value) in effective_config {
        if context_sent
            && config_options
                .iter()
                .any(|o| o.id == config_id && o.current_value == value)
        {
            continue;
        }
        match client
            .set_config_option(acp_session_id.clone(), config_id.clone(), value.clone())
            .await
        {
            Ok(updated) if !updated.is_empty() => {
                config_options = updated;
                deferred_console.push((
                    "info".to_string(),
                    None,
                    format!("Applied default {} = {}", config_id, value),
                ));
            }
            Ok(_) => {
                for opt in &mut config_options {
                    if opt.id == config_id {
                        opt.current_value = value.clone();
                    }
                }
                deferred_console.push((
                    "info".to_string(),
                    None,
                    format!("Applied default {} = {}", config_id, value),
                ));
            }
            Err(err) => {
                if session_override_ids.contains(&config_id) {
                    failed_override_ids.push(config_id.clone());
                }
                eprintln!(
                    "[acp] failed to apply default config option {}={}: {}",
                    config_id, value, err
                );
                deferred_console.push((
                    "stderr".to_string(),
                    None,
                    format!("Failed default {} = {}: {}", config_id, value, err),
                ));
            }
        }
    }

    if is_captain_session {
        if let Some(step_down) =
            crate::captain::plan_captain_mode_step_down(&new_res, &config_options)
        {
            let mut stepped = false;
            match client
                .set_mode(acp_session_id.clone(), step_down.target_mode.clone())
                .await
            {
                Ok(()) => {
                    stepped = true;
                }
                Err(set_mode_err) => {
                    if let Some(config_id) = step_down.config_option_id.as_ref() {
                        match client
                            .set_config_option(
                                acp_session_id.clone(),
                                config_id.clone(),
                                step_down.target_mode.clone(),
                            )
                            .await
                        {
                            Ok(updated) => {
                                if !updated.is_empty() {
                                    config_options = updated;
                                }
                                stepped = true;
                            }
                            Err(cfg_err) => {
                                eprintln!(
                                    "[captain] failed to step down mode from {} to {} (set_mode: {}; set_config_option: {})",
                                    step_down.from_mode, step_down.target_mode, set_mode_err, cfg_err
                                );
                            }
                        }
                    } else {
                        eprintln!(
                            "[captain] failed to step down mode from {} to {}: {}",
                            step_down.from_mode, step_down.target_mode, set_mode_err
                        );
                    }
                }
            }
            if stepped {
                if let Some(config_id) = step_down.config_option_id.as_ref() {
                    for opt in &mut config_options {
                        if &opt.id == config_id {
                            opt.current_value = step_down.target_mode.clone();
                        }
                    }
                }
                deferred_console.push((
                    "info".to_string(),
                    None,
                    format!(
                        "Captain guardrail: stepped mode down from '{}' to '{}'",
                        step_down.from_mode, step_down.target_mode
                    ),
                ));
            }
        }
    }

    client.drain_notifications(500).await;
    let available_cmds = client.available_commands();
    let probed_catalog = ProbedAgentCatalog {
        options: catalog_options,
        available_commands: available_cmds.clone(),
        supports_images,
        supports_mcp_http,
    };
    let catalog_fingerprint = agent_catalog_fingerprint(&agent, &cwd);
    let fetched_at_ms = Utc::now().timestamp_millis();
    let catalog_runtime = acp_manager.catalog_runtime();
    let catalog_stored = store_agent_catalog(
        db,
        &catalog_runtime,
        &agent_id,
        &probed_catalog,
        &cwd,
        &catalog_fingerprint,
        fetched_at_ms,
        catalog_generation.catalog,
    )
    .await;
    if !catalog_stored {
        let _ = client.close().await;
        return Ok(EnsureAcpSessionAttempt::StaleCatalogGeneration);
    }

    let cached = CachedAcpSession {
        agent_id: agent_id.clone(),
        client,
        acp_session_id,
        config_options,
        context_sent,
        needs_context_reinjection: false,
        supports_images,
        supports_audio,
        supports_embedded_context,
        supports_session_list: init_res.supports_session_list(),
        supports_session_load: init_res.supports_session_load(),
        supports_session_resume: init_res.supports_session_resume(),
        supports_session_fork: init_res.supports_session_fork(),
        working_dir: cwd.clone(),
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    };

    // Insert under the same generation lock invalidation/eviction uses. If the
    // generation changed while the open was in flight, never cache the stale
    // client: close it and let the wrapper retry with the current agent config.
    let (accepted, previous) = {
        let generations = acp_manager.agent_generations.lock().await;
        if current_agent_generation(&generations, &agent_id) != catalog_generation {
            (false, None)
        } else {
            let previous = acp_manager
                .sessions
                .lock()
                .await
                .insert(session_id.to_string(), cached.clone());
            (true, previous)
        }
    };
    if !accepted {
        let _ = cached.client.close().await;
        return Ok(EnsureAcpSessionAttempt::StaleCatalogGeneration);
    }
    if let Ok(mut attachments) = acp_manager.session_helix_app_mcp.lock() {
        attachments.insert(session_id.to_string(), helix_app_mcp_attached);
    }
    if let Some(prev) = previous {
        let _ = prev.client.close().await;
    }

    // Test seam allowing tests to interleave an invalidation between insertion
    // and post-insert persistence/events. Unset in production.
    let maybe_gate = acp_manager
        .session_open_post_insert_gate
        .lock()
        .await
        .take();
    if let Some(gate) = maybe_gate {
        gate.entered.notify_one();
        gate.release.notified().await;
    }

    // Enforce the idle LRU eviction cap before any post-insert DB/event side
    // effects. A late invalidation during idle eviction is then rejected by the
    // generation check below before anything was persisted/emitted, so there is
    // no rollback path that can clobber concurrent newer session state.
    // (The newly inserted `session_id` is protected by `_connect_guard`.)
    acp_manager.evict_idle_sessions().await;

    // Commit all post-insert side effects atomically under the generation
    // guard. Agent update/delete serialize their DB mutation + invalidation
    // under this same guard, so the commit either sees a stale generation and
    // skips every side effect, or completes before any invalidation evicts the
    // client. No await that can trigger cleanup/rollback runs after this point.
    let outcome = {
        let generations = acp_manager.agent_generations.lock().await;
        if current_agent_generation(&generations, &agent_id) != catalog_generation {
            EnsureCommitOutcome::Stale
        } else {
            match query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
                .bind(&cached.acp_session_id)
                .bind(session_id)
                .execute(db)
                .await
            {
                Ok(_) => {
                    if let Some((key, discovered_org)) = deferred_devin_org {
                        let _ = set_app_setting(db, &key, &discovered_org).await;
                    }
                    // A fallback `session/new` after a failed resume must not
                    // overwrite the persisted resolved config with defaults.
                    if !resume_failed {
                        let resolved = resolved_config_from_options(&cached.config_options);
                        let resolved = resolved_config_with_persisted_fallback(resolved, &session);
                        persist_session_resolved_config(db, session_id, &resolved).await;
                    }
                    if !failed_override_ids.is_empty() {
                        remove_session_config_overrides(
                            db,
                            acp_manager,
                            session_id,
                            &failed_override_ids,
                        )
                        .await;
                    }
                    for (level, title, message) in deferred_console.drain(..) {
                        emit_console(
                            sink,
                            Some(&acp_manager.session_console_logs),
                            session_id,
                            &level,
                            title,
                            message,
                        );
                    }
                    if !available_cmds.is_empty() {
                        emit_event(
                            sink,
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id.to_string(),
                                update: PromptUpdate::AvailableCommands {
                                    commands: available_cmds.clone(),
                                },
                            },
                        );
                    }
                    if agent.transport == "devin-cloud" {
                        if let Some(bg_rx) = cached.client.subscribe_background_frames() {
                            spawn_devin_background_listener(
                                db.clone(),
                                sink.cloned(),
                                acp_manager.active_turns.clone(),
                                session_id.to_string(),
                                Arc::downgrade(&cached.client),
                                bg_rx,
                            );
                        }
                    }
                    if let Some(target) = &mem_target_for_session {
                        let ver = crate::memory::current_memory_version_for(&target.target_key);
                        acp_manager
                            .record_session_memory_version(session_id, &target.target_key, ver);
                    }
                    emit_event(
                        sink,
                        "prompt-update",
                        PromptUpdateEvent {
                            session_id: session_id.to_string(),
                            update: PromptUpdate::ConfigOptions {
                                config_options: cached.config_options.clone(),
                            },
                        },
                    );
                    EnsureCommitOutcome::Committed
                }
                Err(e) => EnsureCommitOutcome::PersistError(e.to_string()),
            }
        }
    };

    match outcome {
        EnsureCommitOutcome::Committed => {
            Ok(EnsureAcpSessionAttempt::Ready(cached, catalog_generation))
        }
        EnsureCommitOutcome::Stale => {
            remove_cached_session_if_same_client(acp_manager, session_id, &cached.client).await;
            let _ = cached.client.close().await;
            Ok(EnsureAcpSessionAttempt::StaleCatalogGeneration)
        }
        EnsureCommitOutcome::PersistError(error) => {
            remove_cached_session_if_same_client(acp_manager, session_id, &cached.client).await;
            let _ = cached.client.close().await;
            let formatted = record_acp_lifecycle_error(
                acp_manager,
                sink,
                session_id,
                "session persist",
                Some(&cached.agent_id),
                Some(&agent.name),
                &error,
                None,
                None,
            );
            Err(formatted)
        }
    }
}

async fn format_client_diagnostics_suffix(client: &AcpClient) -> String {
    let Some((exit_status, stderr_snippet)) = client.recent_diagnostics().await else {
        return String::new();
    };
    let mut suffix = String::new();
    if let Some(status) = exit_status {
        suffix.push_str(&format!(" ({})", status));
    }
    if let Some(stderr) = stderr_snippet {
        suffix.push_str(&format!("; stderr: {}", stderr));
    }
    suffix
}

/// Initialize an ACP client, explicitly calling `client.close().await` if initialization fails
/// so the spawned child process is never leaked.
pub async fn initialize_acp_client_with_cleanup(
    client: &AcpClient,
) -> Result<crate::acp::protocol::InitializeResult, String> {
    match client.initialize().await {
        Ok(res) => Ok(res),
        Err(err) => {
            let mut msg = err.to_string();
            if let Some((exit_status, stderr_snippet)) = client.recent_diagnostics().await {
                if let Some(status) = exit_status {
                    if !msg.contains(&status) {
                        msg.push_str(&format!(" ({})", status));
                    }
                }
                if let Some(stderr) = stderr_snippet {
                    if !msg.contains(&stderr) {
                        msg.push_str(&format!("; stderr: {}", stderr));
                    }
                }
            }
            let _ = client.close().await;
            Err(msg)
        }
    }
}

#[derive(Debug)]
pub struct OpenAcpSessionOutcome {
    pub session: crate::acp::protocol::SessionNewResult,
    /// True when an existing ACP session was resumed/loaded successfully.
    pub context_sent: bool,
    /// True when resuming an existing ACP session failed and a fresh
    /// `session/new` was started as a fallback.
    pub resume_failed: bool,
}

/// Open (resume/load or create) an ACP session on an initialized client, explicitly calling
/// `client.close().await` on any timeout or protocol error so hung/failed child processes
/// are always reaped cleanly.
#[allow(clippy::too_many_arguments)]
pub async fn open_acp_session_with_cleanup(
    client: &AcpClient,
    init_res: &crate::acp::protocol::InitializeResult,
    existing_acp_session_id: Option<&str>,
    cwd: &str,
    mcp_servers: Vec<Value>,
    load_timeout: std::time::Duration,
    sink: Option<&Arc<dyn EventSink>>,
    console_logs: Option<&StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
    session_id: &str,
    agent_name: &str,
) -> Result<OpenAcpSessionOutcome, String> {
    let mut context_sent = false;
    let mut resume_failed = false;
    let new_res = if let Some(existing_id) = existing_acp_session_id {
        if init_res.supports_session_resume() || init_res.supports_session_load() {
            let resumed = if init_res.supports_session_resume() {
                tokio::time::timeout(
                    load_timeout,
                    client.session_resume_with_mcp(
                        existing_id.to_string(),
                        cwd.to_string(),
                        mcp_servers.clone(),
                    ),
                )
                .await
            } else {
                tokio::time::timeout(
                    load_timeout,
                    client.session_load_with_mcp(
                        existing_id.to_string(),
                        cwd.to_string(),
                        mcp_servers.clone(),
                    ),
                )
                .await
            };
            match resumed {
                Ok(Ok(r)) => {
                    context_sent = true;
                    emit_console(
                        sink,
                        console_logs,
                        session_id,
                        "info",
                        Some(agent_name.to_string()),
                        format!("Resumed ACP session ({})", existing_id),
                    );
                    r
                }
                Ok(Err(err)) => {
                    resume_failed = true;
                    emit_console(
                        sink,
                        console_logs,
                        session_id,
                        "error",
                        Some(agent_name.to_string()),
                        format!(
                            "Could not resume previous ACP session ({}); starting new session with default settings",
                            err
                        ),
                    );
                    match tokio::time::timeout(
                        load_timeout,
                        client.session_new_with_mcp(cwd.to_string(), mcp_servers),
                    )
                    .await
                    {
                        Ok(Ok(r)) => r,
                        Ok(Err(e)) => {
                            let diag = format_client_diagnostics_suffix(client).await;
                            let _ = client.close().await;
                            return Err(format!("session/new failed: {}{}", e, diag));
                        }
                        Err(_) => {
                            let diag = format_client_diagnostics_suffix(client).await;
                            let _ = client.close().await;
                            return Err(format!(
                                "Timed out starting new ACP session after {}s{}",
                                load_timeout.as_secs(),
                                diag
                            ));
                        }
                    }
                }
                Err(_) => {
                    let diag = format_client_diagnostics_suffix(client).await;
                    let msg = format!(
                        "Timed out resuming previous ACP session ({}) after {}s; closing hung agent process{}",
                        existing_id,
                        load_timeout.as_secs(),
                        diag
                    );
                    emit_console(
                        sink,
                        console_logs,
                        session_id,
                        "error",
                        Some(agent_name.to_string()),
                        msg.clone(),
                    );
                    let _ = client.close().await;
                    return Err(msg);
                }
            }
        } else {
            match tokio::time::timeout(
                load_timeout,
                client.session_new_with_mcp(cwd.to_string(), mcp_servers),
            )
            .await
            {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    let diag = format_client_diagnostics_suffix(client).await;
                    let _ = client.close().await;
                    return Err(format!("session/new failed: {}{}", e, diag));
                }
                Err(_) => {
                    let diag = format_client_diagnostics_suffix(client).await;
                    let _ = client.close().await;
                    return Err(format!(
                        "Timed out starting new ACP session after {}s{}",
                        load_timeout.as_secs(),
                        diag
                    ));
                }
            }
        }
    } else {
        match tokio::time::timeout(
            load_timeout,
            client.session_new_with_mcp(cwd.to_string(), mcp_servers),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                let diag = format_client_diagnostics_suffix(client).await;
                let _ = client.close().await;
                return Err(format!("session/new failed: {}{}", e, diag));
            }
            Err(_) => {
                let diag = format_client_diagnostics_suffix(client).await;
                let _ = client.close().await;
                return Err(format!(
                    "Timed out starting new ACP session after {}s{}",
                    load_timeout.as_secs(),
                    diag
                ));
            }
        }
    };

    Ok(OpenAcpSessionOutcome {
        session: new_res,
        context_sent,
        resume_failed,
    })
}

pub fn apply_config_option_values(
    options: &mut [SessionConfigOption],
    values: &HashMap<String, String>,
) {
    for opt in options.iter_mut() {
        if let Some(value) = values.get(&opt.id) {
            opt.current_value = value.clone();
        }
    }
}

pub async fn connect_acp_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<Vec<SessionConfigOption>, String> {
    let session = fetch_session(db, &session_id).await?;
    let agent_id = session
        .agent_connection_id
        .clone()
        .ok_or("No agent connection selected for this session")?;
    acp_manager
        .session_agent_ids
        .lock()
        .await
        .insert(session_id.clone(), agent_id.clone());

    if let Some(cached) = acp_manager
        .sessions
        .lock()
        .await
        .get(&session_id)
        .filter(|c| c.agent_id == agent_id)
        .cloned()
    {
        let cmds = cached.client.available_commands();
        if !cmds.is_empty() {
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id,
                    update: PromptUpdate::AvailableCommands { commands: cmds },
                },
            );
        }
        return Ok(cached.config_options);
    }

    let agent = fetch_agent_connection(db, &agent_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let cwd = resolve_session_working_dir(&session, project.as_ref(), &agent.config);

    let runtime = acp_manager.catalog_runtime();
    let mut options = probe_agent_config_options_internal(
        db,
        &runtime,
        agent_id.clone(),
        Some(cwd.as_str()),
        Some(DEFAULT_AGENT_PROBE_TIMEOUT),
        sink.clone(),
        Some(session_id.clone()),
    )
    .await?;
    let overrides = get_session_config_overrides(db, acp_manager, &session.id).await;
    let had_resolved = apply_effective_session_config_to_options(
        db,
        &session,
        Some(&agent),
        project.as_ref(),
        &overrides,
        &mut options,
    )
    .await;
    if !had_resolved {
        // Only brand-new chats persist the resolved default; existing chats keep
        // their persisted resolved selection even if the current catalog lacks it.
        persist_session_resolved_config(
            db,
            &session_id,
            &resolved_config_from_options(&options),
        )
        .await;
    }

    if let Some(cmds) = acp_manager
        .probed_available_commands
        .lock()
        .await
        .get(&agent_id)
        .cloned()
    {
        if !cmds.is_empty() {
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id,
                    update: PromptUpdate::AvailableCommands { commands: cmds },
                },
            );
        }
    }

    Ok(options)
}

pub async fn list_session_available_commands(
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<Vec<AvailableCommand>, String> {
    let client = {
        let map = acp_manager.sessions.lock().await;
        map.get(&session_id).map(|entry| entry.client.clone())
    };
    if let Some(client) = client {
        if client.available_commands().is_empty() {
            client.drain_notifications(150).await;
        }
        let cmds = client.available_commands();
        if !cmds.is_empty() {
            return Ok(cmds);
        }
    }
    let agent_id = acp_manager
        .session_agent_ids
        .lock()
        .await
        .get(&session_id)
        .cloned();
    if let Some(aid) = agent_id {
        if let Some(cmds) = acp_manager
            .probed_available_commands
            .lock()
            .await
            .get(&aid)
            .cloned()
        {
            return Ok(cmds);
        }
    }
    Ok(Vec::new())
}

pub async fn list_agent_acp_sessions(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
) -> Result<Vec<AcpListedSession>, String> {
    let cached = {
        let map = acp_manager.sessions.lock().await;
        map.get(&session_id).cloned()
    };
    let cached = if let Some(c) = cached {
        c
    } else {
        let agent_id = acp_manager
            .session_agent_ids
            .lock()
            .await
            .get(&session_id)
            .cloned();
        let sibling = if let Some(ref aid) = agent_id {
            let map = acp_manager.sessions.lock().await;
            map.values()
                .find(|entry| entry.agent_id == *aid && entry.supports_session_list)
                .cloned()
        } else {
            None
        };
        if let Some(s) = sibling {
            s
        } else {
            ensure_acp_session(sink.as_ref(), db, acp_manager, &session_id)
                .await?
                .0
        }
    };
    if !cached.supports_session_list {
        return Ok(Vec::new());
    }
    match cached.client.session_list(None, None).await {
        Ok(res) => Ok(res.sessions),
        Err(err) => {
            eprintln!("[acp] session/list failed for {}: {}", session_id, err);
            Ok(Vec::new())
        }
    }
}

pub async fn import_acp_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<String>,
    agent_connection_id: String,
    acp_session_id: String,
    title: Option<String>,
    cwd: Option<String>,
) -> Result<Session, String> {
    if let Some(existing) =
        query_as::<_, Session>("SELECT * FROM sessions WHERE acp_session_id = ? LIMIT 1")
            .bind(&acp_session_id)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?
    {
        return Ok(existing);
    }

    let short_id: String = acp_session_id.chars().take(8).collect();
    let session_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let base = cwd
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|p| {
                    p.trim_end_matches(['/', '\\'])
                        .rsplit(['/', '\\'])
                        .next()
                        .filter(|s| !s.is_empty())
                });
            match base {
                Some(name) if !short_id.is_empty() => format!("{} ({})", name, short_id),
                Some(name) => name.to_string(),
                None if !short_id.is_empty() => format!("Resumed session ({})", short_id),
                None => "Resumed session".to_string(),
            }
        });

    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&session_title)
    .bind(&agent_connection_id)
    .bind(&acp_session_id)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    // Best-effort transcript replay via session/load on an existing connected client for this agent.
    let loader = {
        let map = acp_manager.sessions.lock().await;
        map.values()
            .find(|entry| entry.agent_id == agent_connection_id && entry.supports_session_load)
            .map(|entry| (entry.client.clone(), entry.working_dir.clone()))
    };
    if let Some((client, fallback_cwd)) = loader {
        let load_cwd = cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(fallback_cwd);
        let turns = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));
        let turns_ref = turns.clone();
        if client
            .session_load_with_updates(acp_session_id.clone(), load_cwd, move |update| {
                let (role, delta) = match update {
                    SessionUpdate::UserTextDelta { delta } => ("user", delta),
                    SessionUpdate::TextDelta { delta } => ("assistant", delta),
                    _ => return,
                };
                if delta.is_empty() {
                    return;
                }
                if let Ok(mut guard) = turns_ref.lock() {
                    if let Some((last_role, last_text)) = guard.last_mut() {
                        if last_role == role {
                            last_text.push_str(&delta);
                            return;
                        }
                    }
                    guard.push((role.to_string(), delta));
                }
            })
            .await
            .is_ok()
        {
            let collected = turns.lock().map(|g| g.clone()).unwrap_or_default();
            for (role, content) in collected {
                if !content.trim().is_empty() {
                    let _ = create_message(db, id.clone(), role, content, None).await;
                }
            }
        }
    }

    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn set_session_config_option(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<Vec<SessionConfigOption>, String> {
    let is_explicit_model_change = normalized_config_key(&config_id) == "model";
    let live_cached = acp_manager.sessions.lock().await.get(&session_id).cloned();
    if let Some(cached) = live_cached {
        cached.touch_activity();
        let is_model_opt = is_explicit_model_change
            || cached
                .config_options
                .iter()
                .any(|o| o.id == config_id && is_model_config_option(o));
        // Only record the override AFTER the live agent accepts the change.
        let updated = cached
            .client
            .set_config_option(cached.acp_session_id.clone(), config_id.clone(), value.clone())
            .await
            .map_err(|e| e.to_string())?;

        let updated_options = {
            let mut map = acp_manager.sessions.lock().await;
            if let Some(entry) = map.get_mut(&session_id) {
                if !updated.is_empty() {
                    entry.config_options = updated.clone();
                } else {
                    for opt in &mut entry.config_options {
                        if opt.id == config_id {
                            opt.current_value = value.clone();
                        }
                    }
                }
                Some(entry.config_options.clone())
            } else {
                None
            }
        };

        let result = updated_options.unwrap_or(updated);
        set_session_config_override(db, acp_manager, &session_id, &config_id, &value).await;
        persist_session_resolved_config(
            db,
            &session_id,
            &resolved_config_from_options(&result),
        )
        .await;
        if is_model_opt {
            clear_session_model_fallback(db, &session_id, Some(&value)).await;
            if let Ok(updated_session) = get_session(db, session_id.clone()).await {
                emit_event(sink.as_ref(), "session-updated", updated_session);
            }
        }
        return Ok(result);
    }

    let session = fetch_session(db, &session_id).await?;

    // Remote-worker-bound session: apply live through the worker when it has a
    // remote session, else store an override consumed on next dispatch.
    if let Some((cache_key, _node_id, _remote_agent_id)) =
        remote_config_target_for_session(db, &session).await
    {
        let has_remote_session = session
            .remote_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        let options = if has_remote_session {
            let updated = crate::worker::remote_session::set_remote_session_config_option(
                db,
                acp_manager,
                &session,
                config_id.clone(),
                value.clone(),
            )
            .await?;
            acp_manager
                .probed_options
                .lock()
                .await
                .insert(cache_key.clone(), updated.clone());
            updated
        } else {
            let mut options = resolve_session_config_options(
                db,
                acp_manager,
                &session,
                Some(std::time::Duration::from_secs(5)),
            )
            .await;
            if options.is_empty() {
                return Err(format!(
                    "Could not load remote agent config catalog for worker '{}'.",
                    session.worker_node_id.as_deref().unwrap_or("unknown")
                ));
            }
            let mut applied = HashMap::new();
            applied.insert(config_id.clone(), value.clone());
            apply_config_option_values(&mut options, &applied);
            acp_manager
                .probed_options
                .lock()
                .await
                .insert(cache_key.clone(), options.clone());
            options
        };
        set_session_config_override(db, acp_manager, &session_id, &config_id, &value).await;
        persist_session_resolved_config(
            db,
            &session_id,
            &resolved_config_from_options(&options),
        )
        .await;
        return Ok(options);
    }

    let agent_id = session
        .agent_connection_id
        .clone()
        .ok_or("No agent connection selected for this session")?;
    let agent = fetch_agent_connection(db, &agent_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let cwd = resolve_session_working_dir(&session, project.as_ref(), &agent.config);

    let mut options = probe_agent_config_options(db, acp_manager, agent_id, Some(cwd)).await?;
    let overrides = get_session_config_overrides(db, acp_manager, &session.id).await;
    apply_effective_session_config_to_options(
        db,
        &session,
        Some(&agent),
        project.as_ref(),
        &overrides,
        &mut options,
    )
    .await;

    let mut applied = HashMap::new();
    applied.insert(config_id.clone(), value.clone());
    apply_config_option_values(&mut options, &applied);
    set_session_config_override(db, acp_manager, &session_id, &config_id, &value).await;

    persist_session_resolved_config(
        db,
        &session_id,
        &resolved_config_from_options(&options),
    )
    .await;
    if is_explicit_model_change
        || options
            .iter()
            .any(|o| o.id == config_id && is_model_config_option(o))
    {
        clear_session_model_fallback(db, &session_id, Some(&value)).await;
        if let Ok(updated_session) = get_session(db, session_id.clone()).await {
            emit_event(sink.as_ref(), "session-updated", updated_session);
        }
    }

    Ok(options)
}

async fn restore_session_model_override(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    model_config_id: &str,
    prev_override: Option<String>,
) {
    if let Some(prev) = prev_override {
        set_session_config_override(db, acp_manager, session_id, model_config_id, &prev).await;
    } else {
        let keys = vec![model_config_id.to_string()];
        remove_session_config_overrides(db, acp_manager, session_id, &keys).await;
    }
}

async fn try_switch_session_model_for_fallback(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
    cached: &mut CachedAcpSession,
    model_config_id: &str,
    target_model: &str,
) -> Result<(Vec<SessionConfigOption>, bool, Option<AgentGeneration>), String> {
    // 1. Prefer in-place model switch on the live ACP session to preserve full state.
    if let Ok(updated) = cached
        .client
        .set_config_option(
            cached.acp_session_id.clone(),
            model_config_id.to_string(),
            target_model.to_string(),
        )
        .await
    {
        let updated_options = {
            let mut map = acp_manager.sessions.lock().await;
            if let Some(entry) = map.get_mut(session_id) {
                if !updated.is_empty() {
                    entry.config_options = updated.clone();
                } else {
                    for opt in &mut entry.config_options {
                        if opt.id == model_config_id || is_model_config_option(opt) {
                            opt.current_value = target_model.to_string();
                        }
                    }
                }
                cached.config_options = entry.config_options.clone();
                entry.config_options.clone()
            } else {
                let mut opts = if !updated.is_empty() {
                    updated
                } else {
                    cached.config_options.clone()
                };
                for opt in &mut opts {
                    if opt.id == model_config_id || is_model_config_option(opt) {
                        opt.current_value = target_model.to_string();
                    }
                }
                cached.config_options = opts.clone();
                opts
            }
        };
        set_session_config_override(db, acp_manager, session_id, model_config_id, target_model)
            .await;
        persist_session_resolved_config(
            db,
            session_id,
            &resolved_config_from_options(&updated_options),
        )
        .await;
        return Ok((updated_options, false, None));
    }

    // 2. Fallback to restart/resume path: snapshot previous override so a failed
    //    restart/resume never leaves `sessions.config_overrides` pointing to the
    //    failed candidate model, then reopen via `ensure_acp_session` preserving
    //    `sessions.acp_session_id` for `session/resume` / `session/load`.
    let prev_override = get_session_config_overrides(db, acp_manager, session_id)
        .await
        .get(model_config_id)
        .cloned();
    set_session_config_override(db, acp_manager, session_id, model_config_id, target_model).await;
    if let Some(stale) = acp_manager.sessions.lock().await.remove(session_id) {
        let _ = stale.client.close().await;
    }
    let (mut new_cached, new_generation) =
        match ensure_acp_session(sink, db, acp_manager, session_id).await {
            Ok(pair) => pair,
            Err(err) => {
                restore_session_model_override(
                    db,
                    acp_manager,
                    session_id,
                    model_config_id,
                    prev_override,
                )
                .await;
                return Err(err);
            }
        };
    let current_after_resume = new_cached
        .config_options
        .iter()
        .find(|o| o.id == model_config_id || is_model_config_option(o))
        .map(|o| o.current_value.clone());
    if let Some(actual) = current_after_resume {
        if actual != target_model {
            match new_cached
                .client
                .set_config_option(
                    new_cached.acp_session_id.clone(),
                    model_config_id.to_string(),
                    target_model.to_string(),
                )
                .await
            {
                Ok(updated) => {
                    if !updated.is_empty() {
                        new_cached.config_options = updated;
                    } else {
                        for opt in &mut new_cached.config_options {
                            if opt.id == model_config_id || is_model_config_option(opt) {
                                opt.current_value = target_model.to_string();
                            }
                        }
                    }
                    let mut map = acp_manager.sessions.lock().await;
                    if let Some(entry) = map.get_mut(session_id) {
                        entry.config_options = new_cached.config_options.clone();
                    }
                }
                Err(e) => {
                    restore_session_model_override(
                        db,
                        acp_manager,
                        session_id,
                        model_config_id,
                        prev_override,
                    )
                    .await;
                    return Err(format!(
                        "Failed to switch model to '{}' after restart/resume: {}",
                        target_model, e
                    ));
                }
            }
        }
    }
    persist_session_resolved_config(
        db,
        session_id,
        &resolved_config_from_options(&new_cached.config_options),
    )
    .await;
    let opts = new_cached.config_options.clone();
    *cached = new_cached;
    Ok((opts, true, Some(new_generation)))
}

pub fn pick_allow_option_id(options: &[PermissionOption]) -> Option<String> {
    if let Some(opt) = options.iter().find(|o| {
        o.kind
            .as_deref()
            .map(|k| k.to_ascii_lowercase().starts_with("allow"))
            .unwrap_or(false)
    }) {
        return Some(opt.option_id.clone());
    }
    if let Some(opt) = options.iter().find(|o| {
        o.option_id.to_ascii_lowercase().contains("allow")
            || o.name.to_ascii_lowercase().contains("allow")
    }) {
        return Some(opt.option_id.clone());
    }
    options.first().map(|o| o.option_id.clone())
}

pub fn pick_reject_option_id(options: &[PermissionOption]) -> Option<String> {
    if let Some(opt) = options.iter().find(|o| {
        o.kind
            .as_deref()
            .map(|k| {
                let low = k.to_ascii_lowercase();
                low.starts_with("reject") || low.starts_with("deny")
            })
            .unwrap_or(false)
    }) {
        return Some(opt.option_id.clone());
    }
    if let Some(opt) = options.iter().find(|o| {
        let id = o.option_id.to_ascii_lowercase();
        let name = o.name.to_ascii_lowercase();
        id.contains("reject")
            || id.contains("deny")
            || name.contains("reject")
            || name.contains("deny")
    }) {
        return Some(opt.option_id.clone());
    }
    None
}

pub fn is_read_only_tool(kind: Option<&str>, tool_name: &str) -> bool {
    if let Some(k) = kind.map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(k.as_str(), "read" | "search" | "fetch" | "think") {
            return true;
        }
        if matches!(k.as_str(), "edit" | "delete" | "move" | "execute" | "write") {
            return false;
        }
    }
    let low = tool_name.trim().to_ascii_lowercase();
    low.starts_with("read")
        || low.starts_with("list")
        || low.starts_with("find")
        || low.starts_with("search")
        || low.starts_with("grep")
        || low.starts_with("get_")
        || low.contains("read_file")
        || low.contains("list_dir")
}

pub async fn list_permission_rules(
    db: &Db,
    project_id: Option<String>,
) -> Result<Vec<PermissionRule>, String> {
    match project_id {
        Some(pid) => query_as::<_, PermissionRule>(
            "SELECT * FROM permission_rules WHERE scope = 'global' OR project_id = ? ORDER BY created_at DESC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        None => query_as::<_, PermissionRule>(
            "SELECT * FROM permission_rules WHERE scope = 'global' ORDER BY created_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn list_secret_permission_rules(db: &Db) -> Result<Vec<PermissionRule>, String> {
    query_as::<_, PermissionRule>(
        "SELECT * FROM permission_rules WHERE tool_name LIKE 'secret:%' ORDER BY created_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn delete_permission_rule(db: &Db, id: String) -> Result<(), String> {
    query("DELETE FROM permission_rules WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn insert_permission_rule_if_missing(
    db: &Db,
    scope: &str,
    project_id: Option<&str>,
    tool_name: &str,
) -> Result<(), String> {
    let existing: Option<(String,)> = match project_id {
        Some(pid) => query_as(
            "SELECT id FROM permission_rules WHERE scope = ? AND project_id = ? AND tool_name = ?",
        )
        .bind(scope)
        .bind(pid)
        .bind(tool_name)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?,
        None => query_as(
            "SELECT id FROM permission_rules WHERE scope = ? AND project_id IS NULL AND tool_name = ?",
        )
        .bind(scope)
        .bind(tool_name)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?,
    };

    if existing.is_none() {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        query(
            "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(scope)
        .bind(project_id)
        .bind(tool_name)
        .bind(&now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub async fn respond_permission(
    db: &Db,
    acp_manager: &AcpSessionManager,
    request_id: String,
    option_id: Option<String>,
    scope: Option<String>,
) -> Result<(), String> {
    respond_permission_with_sink(None, db, acp_manager, request_id, option_id, scope).await
}

pub async fn respond_permission_with_sink(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    request_id: String,
    option_id: Option<String>,
    scope: Option<String>,
) -> Result<(), String> {
    if let Some(pending) = acp_manager
        .pending_permissions
        .lock()
        .await
        .remove(&request_id)
    {
        let is_allow = option_id
            .as_deref()
            .map(|opt| {
                let lower = opt.trim().to_ascii_lowercase();
                !lower.is_empty() && !lower.contains("deny") && !lower.contains("reject")
            })
            .unwrap_or(false);
        if is_allow {
            match scope.as_deref() {
                Some("session_tool") => {
                    acp_manager
                        .session_allowed_tools
                        .lock()
                        .await
                        .entry(pending.session_id.clone())
                        .or_default()
                        .insert(pending.tool_name.clone());
                }
                Some("session_all") => {
                    acp_manager
                        .session_allow_all
                        .lock()
                        .await
                        .insert(pending.session_id.clone());
                }
                Some("project_tool") => {
                    if let Some(ref pid) = pending.project_id {
                        insert_permission_rule_if_missing(
                            db,
                            "project",
                            Some(pid),
                            &pending.tool_name,
                        )
                        .await?;
                    }
                }
                Some("project_all") => {
                    if let Some(ref pid) = pending.project_id {
                        query("UPDATE projects SET permission_policy = 'allow_all' WHERE id = ?")
                            .bind(pid)
                            .execute(db)
                            .await
                            .map_err(|e| e.to_string())?;
                    }
                }
                Some("global_tool") => {
                    insert_permission_rule_if_missing(db, "global", None, &pending.tool_name)
                        .await?;
                }
                _ => {}
            }
        }
        let parent_sid = pending
            .event_payload
            .get("parentSessionId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let child_title = pending
            .event_payload
            .get("childSessionTitle")
            .and_then(|v| v.as_str())
            .map(String::from);
        let child_branch = pending
            .event_payload
            .get("childWorktreeBranch")
            .and_then(|v| v.as_str())
            .map(String::from);
        let child_project = pending
            .event_payload
            .get("childProjectName")
            .and_then(|v| v.as_str())
            .map(String::from);
        let child_sid = pending.session_id.clone();
        let child_pid = pending.project_id.clone();

        let _ = pending.tx.send(option_id);

        if let Some(captain_id) = parent_sid {
            if crate::captain::is_captain_session(db, &captain_id).await {
                crate::captain::emit_captain_child_event(
                    sink,
                    crate::captain::CaptainChildEventPayload {
                        captain_session_id: captain_id.clone(),
                        child_session_id: child_sid,
                        child_title: child_title.unwrap_or_else(|| "Workstream".to_string()),
                        project_id: child_pid,
                        project_name: child_project,
                        worktree_branch: child_branch,
                        event_kind: "permission_resolved".to_string(),
                        summary: Some(if is_allow {
                            "Approved".to_string()
                        } else {
                            "Denied".to_string()
                        }),
                        timestamp: Utc::now().to_rfc3339(),
                    },
                );
                if !acp_manager.captain_manager.is_in_turn(&captain_id) {
                    let active_children =
                        crate::captain::count_active_captain_children(db, acp_manager, &captain_id)
                            .await;
                    let (next_state, summary) = if active_children == 1 {
                        (
                            crate::captain::CaptainState::WaitingOnChildren,
                            "Monitoring 1 active workstream".to_string(),
                        )
                    } else if active_children > 1 {
                        (
                            crate::captain::CaptainState::WaitingOnChildren,
                            format!("Monitoring {} active workstreams", active_children),
                        )
                    } else {
                        (crate::captain::CaptainState::Idle, String::new())
                    };
                    let status = acp_manager.captain_manager.set_status(
                        &captain_id,
                        next_state,
                        summary,
                        active_children,
                    );
                    crate::captain::emit_captain_status(sink, status);
                }
            }
        }

        let conn_mgr = Arc::clone(&acp_manager.connector_manager);
        let req_id_sync = request_id.clone();
        let scope_sync = scope.clone();
        tokio::spawn(async move {
            conn_mgr
                .on_permission_resolved(&req_id_sync, is_allow, scope_sync.as_deref(), "Helix")
                .await;
        });
    }
    Ok(())
}

pub async fn cancel_prompt(
    sink: Option<Arc<dyn EventSink>>,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    cancel_prompt_for_session(sink, None, acp_manager, session_id).await
}

pub async fn cancel_prompt_for_session(
    sink: Option<Arc<dyn EventSink>>,
    db: Option<&Db>,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    if acp_manager
        .workstream_governor
        .cancel_if_queued(sink.clone(), db, acp_manager, &session_id)
        .await
    {
        return Ok(());
    }

    if !acp_manager.pending_messages.has_priority(&session_id) {
        let (changed, state) = acp_manager.pending_messages.set_paused(&session_id, true);
        if changed {
            emit_pending_messages_updated(sink.as_ref(), &session_id, state, false, None);
        }
    }

    // Clear any buffered Captain autonomous wakeup events so a pending debounce timer or
    // post-turn flush cannot immediately restart Captain after the user clicks Stop.
    acp_manager.captain_manager.clear_pending_wakeups(&session_id);

    let cleared_perms = acp_manager
        .clear_pending_permissions_for_sessions(&[session_id.clone()])
        .await;
    let cleared_questions = if let Some(db) = db {
        query("DELETE FROM pending_session_questions WHERE session_id = ?")
            .bind(&session_id)
            .execute(db)
            .await
            .map(|r| r.rows_affected())
            .unwrap_or(0)
    } else {
        0
    };
    if cleared_perms > 0 || cleared_questions > 0 {
        let project_id: Option<String> = if let Some(db) = db {
            sqlx::query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
                .bind(&session_id)
                .fetch_optional(db)
                .await
                .ok()
                .flatten()
                .flatten()
        } else {
            None
        };
        let reason = if cleared_perms > 0 {
            "permission_cancelled"
        } else {
            "question_cancelled"
        };
        crate::notifications::emit_inbox_updated(
            sink.as_ref(),
            reason,
            project_id.as_deref(),
            Some(&session_id),
        );
        if let (Some(db), Some(pid)) = (db, &project_id) {
            crate::activity::emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid)
                .await;
        }
    }

    let remote_cancel_tx = acp_manager
        .remote_session_cancels
        .lock()
        .await
        .get(&session_id)
        .cloned();
    if let Some(cancel_tx) = remote_cancel_tx {
        emit_console(
            sink.as_ref(),
            Some(&acp_manager.session_console_logs),
            &session_id,
            "info",
            None,
            "Cancelling current remote turn",
        );
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if cancel_tx.send(reply_tx).is_ok() {
            match tokio::time::timeout(std::time::Duration::from_secs(30), reply_rx).await {
                Ok(Ok(res)) => return res,
                // Remote turn finished and dropped its receiver before replying.
                Ok(Err(_)) => return Ok(()),
                Err(_) => {
                    return Err(
                        "Timed out waiting for remote worker to acknowledge turn cancellation"
                            .to_string(),
                    );
                }
            }
        }
        return Ok(());
    }

    let target_turn_id: Option<u64> = acp_manager
        .active_turns
        .lock()
        .ok()
        .and_then(|m| m.get(&session_id).map(|e| e.turn_id));

    let prompt_lock_held = {
        let lock = {
            let locks = acp_manager.session_prompt_locks.lock().await;
            locks.get(&session_id).cloned()
        };
        lock.map(|l| l.try_lock().is_err()).unwrap_or(false)
    };

    let cached = {
        let map = acp_manager.sessions.lock().await;
        map.get(&session_id).cloned()
    };
    if let Some(entry) = cached {
        emit_console(
            sink.as_ref(),
            Some(&acp_manager.session_console_logs),
            &session_id,
            "info",
            None,
            "Cancelling current turn",
        );
        if target_turn_id.is_none() && prompt_lock_held {
            if let Ok(mut set) = acp_manager.pre_prompt_cancels.lock() {
                set.insert(session_id.clone());
            }
        }
        entry
            .client
            .cancel(entry.acp_session_id)
            .await
            .map_err(|e| e.to_string())?;
        if let Some(turn_id) = target_turn_id {
            spawn_cancel_grace_watchdog(
                sink.clone(),
                session_id.clone(),
                turn_id,
                acp_manager.cancel_grace_timeout,
                Arc::clone(&acp_manager.active_turns),
                Arc::clone(&acp_manager.force_cancelled_turns),
                Arc::clone(&acp_manager.sessions),
                Arc::clone(&acp_manager.pending_permissions),
                Arc::clone(&acp_manager.session_console_logs),
                Arc::clone(&entry.client),
            );
        }
        return Ok(());
    }

    if prompt_lock_held && target_turn_id.is_none() {
        if let Ok(mut set) = acp_manager.pre_prompt_cancels.lock() {
            set.insert(session_id.clone());
        }
        emit_console(
            sink.as_ref(),
            Some(&acp_manager.session_console_logs),
            &session_id,
            "info",
            None,
            "Cancelling turn before prompt dispatch",
        );
        return Ok(());
    }

    if let Some(db) = db {
        if let Ok(session) = fetch_session(db, &session_id).await {
            let worker_node_id = session
                .worker_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let remote_sid = session
                .remote_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let (Some(node_id), Some(remote_sid)) = (worker_node_id, remote_sid) {
                emit_console(
                    sink.as_ref(),
                    Some(&acp_manager.session_console_logs),
                    &session_id,
                    "info",
                    None,
                    "Forwarding cancel to remote worker session",
                );
                return crate::worker::remote_session::cancel_remote_bound_session_direct(
                    db,
                    acp_manager,
                    &session_id,
                    node_id,
                    remote_sid,
                )
                .await;
            }
        }
    }

    let has_active_turn = acp_manager
        .active_turns
        .lock()
        .map(|m| m.contains_key(&session_id))
        .unwrap_or(false);
    if has_active_turn {
        return Err(format!(
            "Cannot cancel active turn for session '{}': no active local or remote cancel handle found",
            session_id
        ));
    }

    Ok(())
}

/// Watchdog spawned by `cancel_prompt_for_session` when a local ACP turn is active.
/// Waits up to `grace` (`cancel_grace_timeout`) for the agent to honor `session/cancel`;
/// if the exact same turn (`target_turn_id`) is still running after `grace`, marks it
/// force-cancelled and closes the stuck transport so `send_prompt_inner` unwinds cleanly
/// with `stop_reason: "cancelled"`.
#[allow(clippy::too_many_arguments)]
fn spawn_cancel_grace_watchdog(
    sink: Option<Arc<dyn EventSink>>,
    session_id: String,
    target_turn_id: u64,
    grace: std::time::Duration,
    active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    force_cancelled_turns: Arc<StdMutex<HashSet<String>>>,
    sessions: Arc<TokioMutex<HashMap<String, CachedAcpSession>>>,
    pending_permissions: Arc<TokioMutex<HashMap<String, PendingPermission>>>,
    console_logs: Arc<StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
    client: Arc<AcpClient>,
) {
    tokio::spawn(async move {
        let poll_interval = (grace / 4).clamp(
            std::time::Duration::from_millis(10),
            std::time::Duration::from_millis(50),
        );
        let is_same_turn_active = || -> bool {
            active_turns
                .lock()
                .ok()
                .and_then(|m| m.get(&session_id).map(|e| e.turn_id == target_turn_id))
                .unwrap_or(false)
        };

        let deadline = tokio::time::Instant::now() + grace;
        loop {
            if !is_same_turn_active() {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }

        if !is_same_turn_active() {
            return;
        }

        if let Ok(mut set) = force_cancelled_turns.lock() {
            set.insert(session_id.clone());
        }
        emit_console(
            sink.as_ref(),
            Some(&console_logs),
            &session_id,
            "info",
            None,
            "Force-cancelling unresponsive turn after cancel timeout",
        );

        // Cancel any pending permission requests that arrived during the grace window.
        let to_cancel: Vec<PendingPermission> = {
            let mut map = pending_permissions.lock().await;
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, p)| p.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            let mut removed = Vec::with_capacity(keys.len());
            for k in keys {
                if let Some(p) = map.remove(&k) {
                    removed.push(p);
                }
            }
            removed
        };
        for perm in to_cancel {
            let _ = perm.tx.send(None);
        }

        let stale = {
            let mut map = sessions.lock().await;
            let matches_client = map
                .get(&session_id)
                .map(|cached| Arc::ptr_eq(&cached.client, &client))
                .unwrap_or(false);
            if matches_client {
                map.remove(&session_id)
            } else {
                None
            }
        };
        if let Some(entry) = stale {
            let _ = entry.client.close().await;
        } else {
            let _ = client.close().await;
        }
    });
}

pub async fn session_supports_images(
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<bool, String> {
    if let Some(supported) = acp_manager
        .sessions
        .lock()
        .await
        .get(&session_id)
        .map(|c| c.supports_images)
    {
        return Ok(supported);
    }
    let agent_id = acp_manager
        .session_agent_ids
        .lock()
        .await
        .get(&session_id)
        .cloned();
    if let Some(aid) = agent_id {
        if let Some(supported) = acp_manager
            .probed_supports_images
            .lock()
            .await
            .get(&aid)
            .copied()
        {
            return Ok(supported);
        }
    }
    Ok(true)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedToolCall {
    pub tool_call_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pruned: Option<bool>,
}

pub async fn persist_turn_tool_calls(db: &Db, session_id: &str, calls: &[PersistedToolCall]) {
    persist_turn_tool_calls_with_visibility(
        db,
        session_id,
        calls,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
    )
    .await;
}

async fn persist_turn_tool_calls_with_visibility(
    db: &Db,
    session_id: &str,
    calls: &[PersistedToolCall],
    visibility: &str,
) {
    for tc in calls {
        let capped = crate::storage::cap_persisted_tool_call(tc);
        if let Ok(json) = serde_json::to_string(&capped) {
            let _ =
                create_message_with_visibility(db, session_id, "tool", &json, "[]", visibility, None)
                    .await;
        }
    }
}

pub async fn persist_turn_file_changes(
    db: &Db,
    session_id: &str,
    changes: Vec<FileChangeEntry>,
) {
    persist_turn_file_changes_with_visibility(
        db,
        session_id,
        changes,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
    )
    .await;
}

async fn persist_turn_file_changes_with_visibility(
    db: &Db,
    session_id: &str,
    changes: Vec<FileChangeEntry>,
    visibility: &str,
) {
    if changes.is_empty() {
        return;
    }
    let capped = crate::storage::cap_file_change_entries(changes);
    if let Ok(json) = serde_json::to_string(&capped) {
        let _ = create_message_with_visibility(
            db,
            session_id,
            "changes",
            &json,
            "[]",
            visibility,
            None,
        )
        .await;
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSubagent {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

fn cap_live_subagent_output_in_place(value: &mut String) {
    if value.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
        *value = cap_live_text_tail(value, MAX_LIVE_SUBAGENT_FIELD_BYTES);
    }
}

fn append_capped_subagent_output(entry: &mut PersistedSubagent, delta: &str) {
    if delta.is_empty() {
        return;
    }
    let buf = entry.output.get_or_insert_with(String::new);
    buf.push_str(delta);
    cap_live_subagent_output_in_place(buf);
}

fn find_or_insert_subagent<'a>(
    subagents: &'a mut Vec<PersistedSubagent>,
    session_id: &str,
    parent_session_id: Option<String>,
) -> &'a mut PersistedSubagent {
    if let Some(idx) = subagents.iter().position(|s| s.session_id == session_id) {
        if subagents[idx].parent_session_id.is_none() && parent_session_id.is_some() {
            subagents[idx].parent_session_id = parent_session_id;
        }
        return &mut subagents[idx];
    }
    subagents.push(PersistedSubagent {
        session_id: session_id.to_string(),
        parent_session_id,
        title: None,
        description: None,
        status: "running".to_string(),
        stop_reason: None,
        error: None,
        cwd: None,
        prompt: None,
        output: None,
    });
    subagents.last_mut().expect("just pushed subagent")
}

/// Applies an ACP `subagent_update` patch to `subagents` and returns the updated snapshot.
pub fn apply_subagent_update(
    subagents: &mut Vec<PersistedSubagent>,
    session_id: &str,
    parent_session_id: Option<String>,
    title: Option<Option<String>>,
    description: Option<Option<String>>,
    cwd: Option<Option<String>>,
    state: Option<Option<SubagentStateSnapshot>>,
    output: Option<String>,
) -> PersistedSubagent {
    let entry = find_or_insert_subagent(subagents, session_id, parent_session_id);
    if let Some(t) = title {
        entry.title = t;
    }
    if let Some(d) = description {
        entry.description = d;
    }
    if let Some(c) = cwd {
        entry.cwd = c;
    }
    if let Some(out) = output {
        if !out.trim().is_empty() {
            entry.output = Some(out);
        }
    }
    match state {
        None => {}
        Some(None) => {
            if matches!(
                entry.status.to_ascii_lowercase().as_str(),
                "running" | "in_progress" | "pending"
            ) {
                entry.status = "completed".to_string();
            }
            entry.stop_reason = None;
            entry.error = None;
        }
        Some(Some(st)) => {
            let (status, result) = normalize_subagent_status(&st);
            entry.status = status.to_string();
            entry.stop_reason = st.stop_reason;
            entry.error = result;
        }
    }
    normalize_live_subagent(entry);
    entry.clone()
}

pub(crate) fn is_terminal_tool_or_subagent_status(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "completed" | "failed" | "error" | "cancelled" | "canceled" | "killed" | "stopped"
    )
}

pub(crate) fn is_non_terminal_tool_or_subagent_status(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "" | "pending" | "in_progress" | "running"
    )
}

/// Finalizes any non-terminal subagents when a turn finishes or errors so stale
/// `"running"` entries are never persisted to SQLite. Returns the modified snapshots
/// so callers can emit final `PromptUpdate::SubagentUpdate` events.
pub fn finalize_turn_subagents(
    subagents: &mut [PersistedSubagent],
    terminal_status: &str,
    error_msg: Option<&str>,
) -> Vec<PersistedSubagent> {
    let mut updated = Vec::new();
    for entry in subagents.iter_mut() {
        if is_non_terminal_tool_or_subagent_status(&entry.status) {
            entry.status = terminal_status.to_string();
            if terminal_status == "failed" && entry.error.is_none() {
                entry.error = error_msg.map(String::from);
                cap_live_subagent_field_head(&mut entry.error);
            }
            updated.push(entry.clone());
        }
    }
    updated
}

fn is_ask_question_tool_call(call: &PersistedToolCall) -> bool {
    let name = call.name.as_deref().map(str::trim).unwrap_or_default();
    let title = call.title.trim();
    name.eq_ignore_ascii_case("ask_question")
        || (name.is_empty()
            && (title.eq_ignore_ascii_case("ask_question")
                || title.eq_ignore_ascii_case("run ask_question")))
}

/// Finalizes any non-terminal tool calls when a turn finishes or errors.
/// On normal `"completed"` turns, `ask_question` intentionally remains pending
/// awaiting user input; on `"cancelled"` / `"failed"` turns, it is finalized so
/// cancelled/errored turns do not leave phantom pending questions.
pub fn finalize_turn_tool_calls(
    calls: &mut [PersistedToolCall],
    terminal_status: &str,
) -> Vec<PersistedToolCall> {
    let preserve_ask_question = terminal_status.trim().eq_ignore_ascii_case("completed");
    let mut updated = Vec::new();
    for call in calls.iter_mut() {
        if preserve_ask_question && is_ask_question_tool_call(call) {
            continue;
        }
        if is_non_terminal_tool_or_subagent_status(&call.status) {
            call.status = terminal_status.to_string();
            updated.push(call.clone());
        }
    }
    updated
}

pub fn apply_subagent_prompt(
    subagents: &mut Vec<PersistedSubagent>,
    session_id: &str,
    parent_session_id: Option<String>,
    prompt: String,
) -> PersistedSubagent {
    let entry = find_or_insert_subagent(subagents, session_id, parent_session_id);
    if prompt.len() > MAX_LIVE_SUBAGENT_FIELD_BYTES {
        entry.prompt = Some(cap_live_text_head(&prompt, MAX_LIVE_SUBAGENT_FIELD_BYTES));
    } else {
        entry.prompt = Some(prompt);
    }
    entry.clone()
}

pub const SUBAGENT_TEXT_DELTA_EMIT_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(250);
pub const MAX_SUBAGENT_LIVE_OUTPUT_BYTES: usize = 32 * 1024;

pub struct SubagentDeltaThrottle {
    min_interval: std::time::Duration,
    max_live_output_bytes: usize,
    last_emitted: HashMap<String, std::time::Instant>,
}

impl Default for SubagentDeltaThrottle {
    fn default() -> Self {
        Self::new(
            SUBAGENT_TEXT_DELTA_EMIT_INTERVAL,
            MAX_SUBAGENT_LIVE_OUTPUT_BYTES,
        )
    }
}

impl SubagentDeltaThrottle {
    pub fn new(min_interval: std::time::Duration, max_live_output_bytes: usize) -> Self {
        Self {
            min_interval,
            max_live_output_bytes,
            last_emitted: HashMap::new(),
        }
    }

    pub fn mark_flushed(&mut self, session_id: &str, now: std::time::Instant) {
        self.last_emitted.insert(session_id.to_string(), now);
    }

    /// Appends `delta` to the subagent's output in-place, returning a bounded snapshot
    /// for live IPC emission only when the per-subagent throttle interval has elapsed.
    /// Avoids O(N^2) cloning and JSON serialization on every streamed token.
    pub fn append_and_maybe_snapshot(
        &mut self,
        subagents: &mut Vec<PersistedSubagent>,
        session_id: &str,
        delta: &str,
        now: std::time::Instant,
    ) -> Option<PersistedSubagent> {
        let entry = find_or_insert_subagent(subagents, session_id, None);
        append_capped_subagent_output(entry, delta);

        if let Some(last) = self.last_emitted.get(session_id) {
            if now.saturating_duration_since(*last) < self.min_interval {
                return None;
            }
        }

        self.last_emitted.insert(session_id.to_string(), now);
        let mut snapshot = PersistedSubagent {
            session_id: entry.session_id.clone(),
            parent_session_id: entry.parent_session_id.clone(),
            title: entry.title.clone(),
            description: entry.description.clone(),
            cwd: entry.cwd.clone(),
            status: entry.status.clone(),
            stop_reason: entry.stop_reason.clone(),
            error: entry.error.clone(),
            prompt: entry.prompt.clone(),
            output: None,
        };
        if let Some(full_output) = entry.output.as_deref() {
            if full_output.len() > self.max_live_output_bytes {
                let mut start = full_output.len() - self.max_live_output_bytes;
                while start < full_output.len() && !full_output.is_char_boundary(start) {
                    start += 1;
                }
                let omitted = start;
                let mut tail = String::with_capacity(full_output.len() - start + 36);
                tail.push_str(&format!("…[omitted {} earlier bytes]\n", omitted));
                tail.push_str(&full_output[start..]);
                snapshot.output = Some(tail);
            } else {
                snapshot.output = Some(full_output.to_string());
            }
        }
        Some(snapshot)
    }
}

pub fn append_subagent_output(
    subagents: &mut Vec<PersistedSubagent>,
    session_id: &str,
    delta: &str,
) -> PersistedSubagent {
    let entry = find_or_insert_subagent(subagents, session_id, None);
    append_capped_subagent_output(entry, delta);
    entry.clone()
}

pub async fn persist_turn_subagents(db: &Db, session_id: &str, subagents: &[PersistedSubagent]) {
    persist_turn_subagents_with_visibility(
        db,
        session_id,
        subagents,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
    )
    .await;
}

async fn persist_turn_subagents_with_visibility(
    db: &Db,
    session_id: &str,
    subagents: &[PersistedSubagent],
    visibility: &str,
) {
    for sub in subagents {
        if let Ok(json) = serde_json::to_string(sub) {
            let _ = create_message_with_visibility(
                db,
                session_id,
                "subagent",
                &json,
                "[]",
                visibility,
                None,
            )
            .await;
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCompaction {
    pub compaction_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_tokens: Option<u64>,
}

pub fn is_slash_command(content: &str) -> bool {
    let trimmed = content.trim_start();
    let Some(rest) = trimmed.strip_prefix('/') else {
        return false;
    };
    rest.chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub fn is_compact_command(content: &str) -> bool {
    let trimmed = content.trim();
    let Some(rest) = trimmed.strip_prefix('/') else {
        return false;
    };
    match rest.split_once(char::is_whitespace) {
        Some((cmd, _)) => cmd.eq_ignore_ascii_case("compact"),
        None => rest.eq_ignore_ascii_case("compact"),
    }
}

pub fn apply_compaction_update(
    compactions: &mut Vec<PersistedCompaction>,
    compaction_id: String,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    before_tokens: Option<u64>,
    after_tokens: Option<u64>,
) -> PersistedCompaction {
    if let Some(existing) = compactions
        .iter_mut()
        .find(|c| c.compaction_id == compaction_id)
    {
        existing.status = status;
        if let Some(s) = summary {
            existing.summary = Some(s);
        }
        if let Some(e) = error {
            existing.error = Some(e);
        }
        if let Some(b) = before_tokens {
            existing.before_tokens = Some(b);
        }
        if let Some(a) = after_tokens {
            existing.after_tokens = Some(a);
        }
        normalize_live_compaction(existing);
        return existing.clone();
    }
    let mut item = PersistedCompaction {
        compaction_id,
        status,
        summary,
        error,
        before_tokens,
        after_tokens,
    };
    normalize_live_compaction(&mut item);
    compactions.push(item.clone());
    item
}

pub fn append_compaction_summary_chunk(
    compactions: &mut Vec<PersistedCompaction>,
    compaction_id: String,
    delta: &str,
) -> PersistedCompaction {
    if let Some(existing) = compactions
        .iter_mut()
        .find(|c| c.compaction_id == compaction_id)
    {
        let buf = existing.summary.get_or_insert_with(String::new);
        if buf.len() + delta.len() <= MAX_LIVE_COMPACTION_FIELD_BYTES {
            buf.push_str(delta);
        } else {
            let combined = format!("{}{}", buf, delta);
            *buf = cap_live_text_head(&combined, MAX_LIVE_COMPACTION_FIELD_BYTES);
        }
        return existing.clone();
    }
    let mut item = PersistedCompaction {
        compaction_id,
        status: "in_progress".to_string(),
        summary: Some(if delta.len() > MAX_LIVE_COMPACTION_FIELD_BYTES {
            cap_live_text_head(delta, MAX_LIVE_COMPACTION_FIELD_BYTES)
        } else {
            delta.to_string()
        }),
        error: None,
        before_tokens: None,
        after_tokens: None,
    };
    normalize_live_compaction(&mut item);
    compactions.push(item.clone());
    item
}

pub(crate) async fn persist_turn_compactions(
    db: &Db,
    session_id: &str,
    compactions: &[PersistedCompaction],
) {
    persist_turn_compactions_with_visibility(
        db,
        session_id,
        compactions,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
    )
    .await;
}

async fn persist_turn_compactions_with_visibility(
    db: &Db,
    session_id: &str,
    compactions: &[PersistedCompaction],
    visibility: &str,
) {
    for compaction in compactions {
        if let Ok(json) = serde_json::to_string(compaction) {
            let _ = create_message_with_visibility(
                db,
                session_id,
                "compaction",
                &json,
                "[]",
                visibility,
                None,
            )
            .await;
        }
    }
}

pub(crate) async fn persist_turn_plan(db: &Db, session_id: &str, entries: &[PlanEntry]) {
    persist_turn_plan_with_visibility(
        db,
        session_id,
        entries,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
    )
    .await;
}

async fn persist_turn_plan_with_visibility(
    db: &Db,
    session_id: &str,
    entries: &[PlanEntry],
    visibility: &str,
) {
    if entries.is_empty() {
        return;
    }
    if let Ok(json) = serde_json::to_string(entries) {
        let _ = create_message_with_visibility(db, session_id, "plan", &json, "[]", visibility, None)
            .await;
    }
}

const HANDOFF_SUMMARY_PROMPT: &str = "\
Generate a concise, structured handoff brief for the next AI agent taking over this conversation. \
Do NOT run any tools, commands, or file edits — reply with the handoff brief only.\n\n\
Include these sections:\n\
1. Goal & Current Objective\n\
2. Key Decisions & Constraints\n\
3. Files Modified / Relevant Paths\n\
4. Current State & Open Next Steps";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchSessionContextResult {
    pub session: Session,
    pub config_options: Vec<SessionConfigOption>,
    pub handoff_message: Message,
    pub used_native_compact: bool,
}

fn extract_latest_active_plan(messages: &[Message]) -> Option<String> {
    for msg in messages.iter().rev() {
        if msg.role != "plan" {
            continue;
        }
        if let Ok(entries) = serde_json::from_str::<Vec<PlanEntry>>(&msg.content) {
            let lines: Vec<String> = entries
                .into_iter()
                .filter(|e| !e.content.trim().is_empty())
                .map(|e| format!("- [{}] {}", e.status.trim(), e.content.trim()))
                .collect();
            if !lines.is_empty() {
                return Some(lines.join("\n"));
            }
        }
    }
    None
}

fn extract_modified_files(messages: &[Message]) -> Option<String> {
    let mut order: Vec<String> = Vec::new();
    let mut statuses: HashMap<String, String> = HashMap::new();
    for msg in messages {
        if msg.role != "changes" {
            continue;
        }
        if let Ok(entries) = serde_json::from_str::<Vec<FileChangeEntry>>(&msg.content) {
            for entry in entries {
                let path = entry.path.trim().to_string();
                if path.is_empty() {
                    continue;
                }
                if !statuses.contains_key(&path) {
                    order.push(path.clone());
                }
                statuses.insert(path, entry.status.trim().to_string());
            }
        }
    }
    if order.is_empty() {
        return None;
    }
    let lines: Vec<String> = order
        .into_iter()
        .map(|path| match statuses.get(&path).map(String::as_str) {
            Some(status) if !status.is_empty() => format!("- {} ({})", path, status),
            _ => format!("- {}", path),
        })
        .collect();
    Some(lines.join("\n"))
}

fn find_latest_summary_anchor(messages: &[Message]) -> Option<(usize, String)> {
    for (idx, msg) in messages.iter().enumerate().rev() {
        if msg.role == "compaction" {
            if let Ok(comp) = serde_json::from_str::<PersistedCompaction>(&msg.content) {
                if comp.status.eq_ignore_ascii_case("completed") {
                    if let Some(summary) = comp
                        .summary
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        return Some((idx, summary.to_string()));
                    }
                }
            }
        } else if msg.role == "handoff" {
            if let Ok(handoff) = serde_json::from_str::<HandoffDividerPayload>(&msg.content) {
                if let Some(summary) = handoff
                    .summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some((idx, summary.to_string()));
                }
            }
        }
    }
    None
}

fn estimate_conversation_stats(messages: &[Message]) -> (usize, usize) {
    let mut count = 0usize;
    let mut chars = 0usize;
    for msg in messages {
        if (msg.role == "user" || msg.role == "assistant") && !msg.content.trim().is_empty() {
            count += 1;
            chars += msg.content.trim().chars().count();
        }
    }
    let est_tokens = if chars == 0 { 0 } else { (chars + 3) / 4 };
    (count, est_tokens)
}

pub fn build_transfer_context(
    messages: &[Message],
    current_user_prompt: &str,
    mode: ContextTransferMode,
    custom_summary: Option<&str>,
) -> String {
    if mode == ContextTransferMode::Fresh {
        return String::new();
    }

    let active_plan = extract_latest_active_plan(messages);
    let modified_files = extract_modified_files(messages);
    let anchor = find_latest_summary_anchor(messages);

    if mode == ContextTransferMode::Compacted {
        let effective_summary = custom_summary
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| anchor.as_ref().map(|(_, s)| s.as_str()));

        let mut sections: Vec<String> = Vec::new();
        if let Some(summary) = effective_summary {
            sections.push(format!("[Session Handoff Summary]\n{}", summary));
            if let Some(ref plan) = active_plan {
                if !summary.contains("[Active Plan]") {
                    sections.push(format!("[Active Plan]\n{}", plan));
                }
            }
            if let Some(ref files) = modified_files {
                if !summary.contains("[Modified Files]") {
                    sections.push(format!("[Modified Files]\n{}", files));
                }
            }
        } else {
            if let Some(plan) = active_plan {
                sections.push(format!("[Active Plan]\n{}", plan));
            }
            if let Some(files) = modified_files {
                sections.push(format!("[Modified Files]\n{}", files));
            }
        }

        if sections.is_empty() {
            return String::new();
        }
        return format!("{}\n\n[Current Message]\n", sections.join("\n\n"));
    }

    let slice_after_anchor = match anchor {
        Some((idx, _)) => &messages[idx + 1..],
        None => messages,
    };

    let mut chat_msgs: Vec<&Message> = slice_after_anchor
        .iter()
        .filter(|m| (m.role == "user" || m.role == "assistant") && !m.content.trim().is_empty())
        .collect();

    if let Some(last) = chat_msgs.last() {
        let last_trimmed = last.content.trim();
        let current_trimmed = current_user_prompt.trim();
        let is_teamwork_planner_echo = current_trimmed
            .starts_with("[Helix Agent Teamwork — Planning Phase")
            && !last_trimmed.is_empty()
            && current_trimmed.contains(&format!("Goal:\n{}", last_trimmed));
        if last.role == "user" && (last_trimmed == current_trimmed || is_teamwork_planner_echo) {
            chat_msgs.pop();
        }
    }

    let lines: Vec<String> = match mode {
        ContextTransferMode::Recent => {
            const MAX_MESSAGES: usize = 30;
            const MAX_CHARS: usize = 24_000;
            let start = chat_msgs.len().saturating_sub(MAX_MESSAGES);
            let slice = &chat_msgs[start..];

            let mut collected = Vec::new();
            let mut total_chars = 0usize;
            for msg in slice.iter().rev() {
                let speaker = if msg.role == "user" {
                    "User"
                } else {
                    "Assistant"
                };
                let entry = format!("{}: {}", speaker, msg.content.trim());
                if total_chars + entry.len() > MAX_CHARS && !collected.is_empty() {
                    break;
                }
                total_chars += entry.len();
                collected.push(entry);
            }
            collected.reverse();
            collected
        }
        ContextTransferMode::Full => chat_msgs
            .iter()
            .map(|msg| {
                let speaker = if msg.role == "user" {
                    "User"
                } else {
                    "Assistant"
                };
                format!("{}: {}", speaker, msg.content.trim())
            })
            .collect(),
        ContextTransferMode::Fresh | ContextTransferMode::Compacted => unreachable!(),
    };

    let mut sections: Vec<String> = Vec::new();
    if let Some((_, anchor_summary)) = anchor {
        sections.push(format!("[Prior Context Summary]\n{}", anchor_summary));
    }
    if !lines.is_empty() {
        sections.push(format!("[Conversation History]\n{}", lines.join("\n\n")));
    }
    if let Some(plan) = active_plan {
        sections.push(format!("[Active Plan]\n{}", plan));
    }
    if let Some(files) = modified_files {
        sections.push(format!("[Modified Files]\n{}", files));
    }

    if sections.is_empty() {
        return String::new();
    }

    format!("{}\n\n[Current Message]\n", sections.join("\n\n"))
}

pub fn build_history_context(messages: &[Message], current_user_prompt: &str) -> String {
    build_transfer_context(
        messages,
        current_user_prompt,
        ContextTransferMode::Recent,
        None,
    )
}

async fn generate_handoff_summary_on_cached(cached: &CachedAcpSession) -> Result<String, String> {
    cached.touch_activity();
    let collected = Arc::new(StdMutex::new(String::new()));
    let collected_cb = collected.clone();

    let result = cached
        .client
        .prompt_streaming(
            cached.acp_session_id.clone(),
            HANDOFF_SUMMARY_PROMPT.to_string(),
            move |update| {
                if let SessionUpdate::TextDelta { delta } = update {
                    if let Ok(mut buf) = collected_cb.lock() {
                        buf.push_str(&delta);
                    }
                }
            },
        )
        .await
        .map_err(|e| format!("Failed to generate handoff summary from outgoing agent: {}", e))?;

    let mut summary = collected
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();
    if summary.trim().is_empty() {
        if let Some(fallback) = result.content {
            summary = fallback;
        }
    }
    let trimmed = summary.trim().to_string();
    if trimmed.is_empty() {
        return Err("Outgoing agent returned an empty handoff summary".to_string());
    }
    Ok(trimmed)
}

pub async fn generate_session_handoff_summary(
    _sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<String, String> {
    let prompt_lock = {
        let mut locks = acp_manager.session_prompt_locks.lock().await;
        locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    let _prompt_guard = prompt_lock.lock().await;

    let _session = fetch_session(db, &session_id).await?;
    let cached = acp_manager
        .sessions
        .lock()
        .await
        .get(&session_id)
        .cloned()
        .ok_or_else(|| {
            "No active agent session to summarize. The outgoing agent is not connected.".to_string()
        })?;

    generate_handoff_summary_on_cached(&cached).await
}

fn find_model_value(
    options: &[SessionConfigOption],
    overrides: Option<&HashMap<String, String>>,
    preferred_config_id: Option<&str>,
) -> Option<String> {
    if let Some(opt) = options.iter().find(|o| {
        preferred_config_id
            .map(|id| o.id == id)
            .unwrap_or(false)
            || o.category.as_deref() == Some("model")
            || o.id.eq_ignore_ascii_case("model")
    }) {
        if !opt.current_value.trim().is_empty() {
            return Some(opt.current_value.clone());
        }
    }
    if let Some(map) = overrides {
        if let Some(id) = preferred_config_id {
            if let Some(val) = map.get(id) {
                return Some(val.clone());
            }
        }
        if let Some(val) = map.get("model") {
            return Some(val.clone());
        }
    }
    None
}

async fn session_supports_native_compact(
    acp_manager: &AcpSessionManager,
    cached: &CachedAcpSession,
) -> bool {
    if cached
        .client
        .available_commands()
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case("compact"))
    {
        return true;
    }
    if let Some(probed) = acp_manager
        .probed_available_commands
        .lock()
        .await
        .get(&cached.agent_id)
    {
        if probed
            .iter()
            .any(|c| c.name.eq_ignore_ascii_case("compact"))
        {
            return true;
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
pub async fn switch_session_context(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    target_agent_connection_id: Option<String>,
    target_model_config_id: Option<String>,
    target_model_value: Option<String>,
    mode: ContextTransferMode,
    summary_override: Option<String>,
) -> Result<SwitchSessionContextResult, String> {
    let prompt_lock = {
        let mut locks = acp_manager.session_prompt_locks.lock().await;
        locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    let _prompt_guard = prompt_lock.lock().await;

    let session = fetch_session(db, &session_id).await?;
    let effective_target_agent_id = target_agent_connection_id
        .clone()
        .or_else(|| session.agent_connection_id.clone());
    let is_same_agent =
        effective_target_agent_id.is_some() && effective_target_agent_id == session.agent_connection_id;

    let prior_msgs = list_messages_for_session(db, session_id.clone())
        .await
        .unwrap_or_default();
    let (message_count, estimated_tokens) = estimate_conversation_stats(&prior_msgs);

    let from_agent_name = match session.agent_connection_id.as_deref() {
        Some(id) => fetch_agent_connection(db, id).await.ok().map(|a| a.name),
        None => None,
    };
    let to_agent_name = match effective_target_agent_id.as_deref() {
        Some(id) => fetch_agent_connection(db, id).await.ok().map(|a| a.name),
        None => None,
    };

    let live_cached = acp_manager.sessions.lock().await.get(&session_id).cloned();
    let existing_overrides = get_session_config_overrides(db, acp_manager, &session_id).await;
    let from_model = find_model_value(
        live_cached
            .as_ref()
            .map(|c| c.config_options.as_slice())
            .unwrap_or(&[]),
        Some(&existing_overrides),
        target_model_config_id.as_deref(),
    );
    let to_model = target_model_value.clone();

    let clean_summary_override = summary_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    // Case A: Same-ACP switch with Compacted mode + native /compact available (no custom summary override)
    if is_same_agent && mode == ContextTransferMode::Compacted && clean_summary_override.is_none() {
        if let Some(ref cached) = live_cached {
            if session_supports_native_compact(acp_manager, cached).await {
                cached.touch_activity();
                let streamed_text = Arc::new(StdMutex::new(String::new()));
                let streamed_text_cb = streamed_text.clone();
                let compaction_list = Arc::new(StdMutex::new(Vec::<PersistedCompaction>::new()));
                let compaction_list_cb = compaction_list.clone();

                let prompt_res = cached
                    .client
                    .prompt_streaming(
                        cached.acp_session_id.clone(),
                        "/compact".to_string(),
                        move |update| match update {
                            SessionUpdate::TextDelta { delta } => {
                                if let Ok(mut buf) = streamed_text_cb.lock() {
                                    buf.push_str(&delta);
                                }
                            }
                            SessionUpdate::CompactionUpdate {
                                compaction_id,
                                status,
                                summary,
                                error,
                                before_tokens,
                                after_tokens,
                            } => {
                                if let Ok(mut list) = compaction_list_cb.lock() {
                                    apply_compaction_update(
                                        &mut list,
                                        compaction_id,
                                        status,
                                        summary,
                                        error,
                                        before_tokens,
                                        after_tokens,
                                    );
                                }
                            }
                            SessionUpdate::CompactionSummaryChunk {
                                compaction_id,
                                delta,
                            } => {
                                if let Ok(mut list) = compaction_list_cb.lock() {
                                    append_compaction_summary_chunk(&mut list, compaction_id, &delta);
                                }
                            }
                            _ => {}
                        },
                    )
                    .await
                    .map_err(|e| format!("Native /compact failed: {}", e))?;

                if let Some(entry) = acp_manager.sessions.lock().await.get_mut(&session_id) {
                    entry.needs_context_reinjection = true;
                }

                let native_summary = compaction_list
                    .lock()
                    .ok()
                    .and_then(|list| {
                        list.iter()
                            .rev()
                            .find_map(|c| c.summary.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToString::to_string))
                    })
                    .or_else(|| {
                        streamed_text
                            .lock()
                            .ok()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                    })
                    .or_else(|| {
                        prompt_res
                            .content
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                    });

                let config_options = if let (Some(cfg_id), Some(val)) =
                    (target_model_config_id.clone(), target_model_value.clone())
                {
                    set_session_config_option(
                        sink.clone(),
                        db,
                        acp_manager,
                        session_id.clone(),
                        cfg_id,
                        val,
                    )
                    .await?
                } else {
                    cached.config_options.clone()
                };

                let divider = HandoffDividerPayload {
                    handoff_id: Uuid::new_v4().to_string(),
                    from_agent_name,
                    to_agent_name,
                    from_model,
                    to_model,
                    mode,
                    message_count,
                    estimated_tokens,
                    summary: native_summary,
                };
                let divider_json = serde_json::to_string(&divider).map_err(|e| e.to_string())?;
                let handoff_message =
                    create_message_internal(db, &session_id, "handoff", &divider_json).await?;
                persist_session_resolved_config(
                    db,
                    &session_id,
                    &resolved_config_from_options(&config_options),
                )
                .await;
                let updated_session = fetch_session(db, &session_id).await?;
                emit_event(sink.as_ref(), "session-updated", updated_session.clone());

                return Ok(SwitchSessionContextResult {
                    session: updated_session,
                    config_options,
                    handoff_message,
                    used_native_compact: true,
                });
            }
        }
    }

    // Case B: ACP switch or forced-reset model switch
    let compacted_summary = if mode == ContextTransferMode::Compacted {
        if let Some(override_text) = clean_summary_override {
            Some(override_text)
        } else if let Some(ref cached) = live_cached {
            Some(generate_handoff_summary_on_cached(cached).await?)
        } else {
            return Err(
                "No active agent session to compact. Provide a handoff summary or choose Recent, Full, or Fresh."
                    .to_string(),
            );
        }
    } else {
        None
    };

    // Tear down old AcpClient and reset per-session runtime state
    if let Some(cached) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = cached.client.close().await;
    }
    acp_manager.clear_session_memory_versions(&session_id);
    clear_session_config_overrides(db, acp_manager, &session_id).await;
    acp_manager
        .session_agent_ids
        .lock()
        .await
        .remove(&session_id);
    acp_manager
        .session_connect_locks
        .lock()
        .await
        .remove(&session_id);
    acp_manager.clear_completion_state(db, &session_id).await;
    acp_manager.clear_session_logs(&session_id);

    if let (Some(cfg_id), Some(val)) = (target_model_config_id.clone(), target_model_value.clone())
    {
        set_session_config_override(db, acp_manager, &session_id, &cfg_id, &val).await;
    }

    let now = Utc::now();
    query(
        "UPDATE sessions SET agent_connection_id = ?, acp_session_id = NULL, pending_context_mode = ?, pending_context_payload = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&effective_target_agent_id)
    .bind(mode.as_str())
    .bind(&compacted_summary)
    .bind(&now)
    .bind(&session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let divider = HandoffDividerPayload {
        handoff_id: Uuid::new_v4().to_string(),
        from_agent_name,
        to_agent_name,
        from_model,
        to_model,
        mode,
        message_count,
        estimated_tokens,
        summary: compacted_summary,
    };
    let divider_json = serde_json::to_string(&divider).map_err(|e| e.to_string())?;
    let handoff_message =
        create_message_internal(db, &session_id, "handoff", &divider_json).await?;

    let updated_session = fetch_session(db, &session_id).await?;

    // Resolve refreshed config options (best-effort; never fails the switch if target agent isn't probed yet)
    let mut config_options = if let Some(ref agent_id) = effective_target_agent_id {
        if let Ok(agent) = fetch_agent_connection(db, agent_id).await {
            let project = match updated_session.project_id.as_deref() {
                Some(pid) => fetch_project(db, pid).await.ok(),
                None => None,
            };
            let cwd = resolve_session_working_dir(&updated_session, project.as_ref(), &agent.config);
            let mut opts = probe_agent_config_options_with_timeout(
                db,
                acp_manager,
                agent_id.clone(),
                Some(cwd),
                std::time::Duration::from_secs(10),
            )
            .await
            .unwrap_or_default();
            let merged_defaults = merge_default_config_options_for_catalog(
                &opts,
                &agent.default_config_options,
                project.as_ref().map(|p| p.default_config_options.as_str()),
            );
            apply_config_option_values(&mut opts, &merged_defaults);
            opts
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    let overrides = get_session_config_overrides(db, acp_manager, &session_id).await;
    apply_config_option_values(&mut config_options, &overrides);

    persist_session_resolved_config(
        db,
        &session_id,
        &resolved_config_from_options(&config_options),
    )
    .await;
    let updated_session = fetch_session(db, &session_id).await.unwrap_or(updated_session);

    emit_event(sink.as_ref(), "session-updated", updated_session.clone());

    Ok(SwitchSessionContextResult {
        session: updated_session,
        config_options,
        handoff_message,
        used_native_compact: false,
    })
}

#[derive(Debug, Clone)]
struct TurnCompletion {
    cancelled: bool,
    final_content: String,
}

struct PendingDispatchGuard {
    store: Arc<crate::pending_messages::PendingMessageStore>,
    session_id: String,
    released: bool,
}

impl Drop for PendingDispatchGuard {
    fn drop(&mut self) {
        if !self.released {
            self.store.release_dispatching(&self.session_id);
        }
    }
}

fn emit_pending_messages_updated(
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    state: crate::pending_messages::PendingQueueState,
    dispatched: bool,
    dispatched_message_id: Option<String>,
) {
    emit_event(
        sink,
        crate::pending_messages::PENDING_MESSAGES_UPDATED_EVENT,
        crate::pending_messages::PendingMessagesUpdatedEvent::from_state(
            session_id.to_string(),
            state,
            dispatched,
            dispatched_message_id,
        ),
    );
}

async fn is_session_busy(acp_manager: &AcpSessionManager, session_id: &str) -> bool {
    if acp_manager.pending_messages.is_dispatching(session_id) {
        return true;
    }
    if acp_manager.captain_manager.is_in_turn(session_id) {
        return true;
    }
    if acp_manager
        .active_turns
        .lock()
        .map(|m| m.contains_key(session_id))
        .unwrap_or(false)
    {
        return true;
    }
    let prompt_lock = {
        let locks = acp_manager.session_prompt_locks.lock().await;
        locks.get(session_id).cloned()
    };
    if let Some(lock) = prompt_lock {
        if lock.try_lock().is_err() {
            return true;
        }
    }
    false
}

fn spawn_pending_message_drain_loop(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session_id: String,
    first_message: crate::pending_messages::PendingMessage,
) {
    tokio::spawn(async move {
        let mut dispatch_guard = PendingDispatchGuard {
            store: Arc::clone(&acp_manager.pending_messages),
            session_id: session_id.clone(),
            released: false,
        };

        let mut current = Some(first_message);
        while let Some(msg) = current {
            let persisted_content = msg.effective_persisted_user_content();
            let prompt_text = msg.effective_prompt_text();
            let attachments_opt = if msg.attachments.is_empty() {
                None
            } else {
                Some(msg.attachments.clone())
            };

            if let Err(err) = create_message_with_store(
                &db,
                &acp_manager,
                session_id.clone(),
                "user".to_string(),
                persisted_content,
                attachments_opt.clone(),
            )
            .await
            {
                emit_console(
                    sink.as_ref(),
                    Some(&acp_manager.session_console_logs),
                    &session_id,
                    "stderr",
                    None,
                    format!("Failed to persist queued user message: {}", err),
                );
                let (changed, state) = acp_manager.pending_messages.set_paused(&session_id, true);
                if changed {
                    emit_pending_messages_updated(sink.as_ref(), &session_id, state, false, None);
                }
                break;
            }

            let state_after_dequeue = acp_manager.pending_messages.get(&session_id);
            emit_pending_messages_updated(
                sink.as_ref(),
                &session_id,
                state_after_dequeue,
                true,
                Some(msg.id.clone()),
            );

            let outcome = send_prompt_with_captain_policy(
                sink.clone(),
                &db,
                &acp_manager,
                session_id.clone(),
                prompt_text,
                attachments_opt,
                true,
                crate::captain::CaptainTurnKind::UserInitiated,
                None,
            )
            .await;

            let turn_succeeded = match &outcome {
                Ok(completion) => !completion.cancelled,
                Err(err) => {
                    emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session_id,
                        "stderr",
                        None,
                        format!("Queued prompt turn failed: {}", err),
                    );
                    false
                }
            };

            let (next_msg, next_state, changed) = acp_manager.pending_messages.post_turn_transition(
                &session_id,
                turn_succeeded,
                true,
            );
            if next_msg.is_none() {
                dispatch_guard.released = true;
                if changed {
                    emit_pending_messages_updated(
                        sink.as_ref(),
                        &session_id,
                        next_state,
                        false,
                        None,
                    );
                }
                if turn_succeeded {
                    acp_manager.captain_manager.flush_deferred_wakeups_if_any(
                        db.clone(),
                        Arc::downgrade(&acp_manager),
                        sink.clone(),
                        &session_id,
                    );
                }
            }
            current = next_msg;
        }
    });
}

fn handle_post_turn_pending_queue(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session_id: String,
    outcome: &Result<TurnCompletion, String>,
) {
    let turn_succeeded = matches!(outcome, Ok(TurnCompletion { cancelled: false, .. }));
    let (next_msg, next_state, changed) =
        acp_manager
            .pending_messages
            .post_turn_transition(&session_id, turn_succeeded, false);

    if let Some(msg) = next_msg {
        spawn_pending_message_drain_loop(sink, db, acp_manager, session_id, msg);
    } else {
        if changed {
            emit_pending_messages_updated(sink.as_ref(), &session_id, next_state, false, None);
        }
        if turn_succeeded
            && !acp_manager
                .pending_messages
                .has_pending_unpaused_or_priority(&session_id)
        {
            acp_manager.captain_manager.flush_deferred_wakeups_if_any(
                db,
                Arc::downgrade(&acp_manager),
                sink,
                &session_id,
            );
        }
    }
}

pub fn get_pending_messages(
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> crate::pending_messages::PendingQueueState {
    acp_manager.pending_messages.get(&session_id)
}

pub async fn enqueue_pending_message(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    input: crate::pending_messages::PendingMessageInput,
) -> Result<crate::pending_messages::PendingQueueState, String> {
    let (_msg, state_after_enqueue) = acp_manager.pending_messages.enqueue(&session_id, input);
    emit_pending_messages_updated(
        sink.as_ref(),
        &session_id,
        state_after_enqueue.clone(),
        false,
        None,
    );

    if !state_after_enqueue.paused && !is_session_busy(acp_manager, &session_id).await {
        let (next_msg, next_state, _changed) = acp_manager
            .pending_messages
            .try_claim_dispatch_next(&session_id, true);
        if let Some(msg) = next_msg {
            spawn_pending_message_drain_loop(
                sink,
                db.clone(),
                Arc::clone(acp_manager),
                session_id,
                msg,
            );
            return Ok(next_state);
        }
    }

    Ok(acp_manager.pending_messages.get(&session_id))
}

pub fn remove_pending_message(
    sink: Option<Arc<dyn EventSink>>,
    acp_manager: &AcpSessionManager,
    session_id: String,
    message_id: String,
) -> Result<crate::pending_messages::PendingQueueState, String> {
    let (removed, state) = acp_manager
        .pending_messages
        .remove(&session_id, &message_id);
    if removed {
        emit_pending_messages_updated(sink.as_ref(), &session_id, state.clone(), false, None);
    }
    Ok(state)
}

pub async fn set_pending_queue_paused(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    paused: bool,
) -> Result<crate::pending_messages::PendingQueueState, String> {
    let (changed, state) = acp_manager
        .pending_messages
        .set_paused(&session_id, paused);
    if changed {
        emit_pending_messages_updated(sink.as_ref(), &session_id, state.clone(), false, None);
    }

    if !paused && !state.items.is_empty() && !is_session_busy(acp_manager, &session_id).await {
        let (next_msg, next_state, _changed) = acp_manager
            .pending_messages
            .try_claim_dispatch_next(&session_id, true);
        if let Some(msg) = next_msg {
            spawn_pending_message_drain_loop(
                sink,
                db.clone(),
                Arc::clone(acp_manager),
                session_id,
                msg,
            );
            return Ok(next_state);
        }
    }

    Ok(acp_manager.pending_messages.get(&session_id))
}

pub async fn send_pending_message_now(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    message_id: String,
) -> Result<crate::pending_messages::PendingQueueState, String> {
    let current = acp_manager.pending_messages.get(&session_id);
    if !current.items.iter().any(|item| item.id == message_id) {
        return Ok(current);
    }

    if !is_session_busy(acp_manager, &session_id).await {
        let (claimed, next_state) = acp_manager
            .pending_messages
            .try_claim_dispatch_by_id(&session_id, &message_id);
        if let Some(msg) = claimed {
            emit_pending_messages_updated(
                sink.as_ref(),
                &session_id,
                next_state.clone(),
                false,
                None,
            );
            spawn_pending_message_drain_loop(
                sink,
                db.clone(),
                Arc::clone(acp_manager),
                session_id,
                msg,
            );
            return Ok(next_state);
        }
    }

    let (ok, state_with_priority) = acp_manager
        .pending_messages
        .set_priority(&session_id, Some(&message_id));
    if !ok {
        return Ok(state_with_priority);
    }
    emit_pending_messages_updated(
        sink.as_ref(),
        &session_id,
        state_with_priority,
        false,
        None,
    );

    if let Err(err) =
        cancel_prompt_for_session(sink.clone(), Some(db), acp_manager, session_id.clone()).await
    {
        let (_cleared, cleared_state) = acp_manager
            .pending_messages
            .clear_priority_if_matches(&session_id, &message_id);
        emit_pending_messages_updated(sink.as_ref(), &session_id, cleared_state, false, None);
        return Err(err);
    }

    // If the active turn already finished before/during cancel, dispatch the priority item now.
    if !is_session_busy(acp_manager, &session_id).await {
        let (claimed, next_state) = acp_manager
            .pending_messages
            .try_claim_dispatch_by_id(&session_id, &message_id);
        if let Some(msg) = claimed {
            emit_pending_messages_updated(
                sink.as_ref(),
                &session_id,
                next_state.clone(),
                false,
                None,
            );
            spawn_pending_message_drain_loop(
                sink,
                db.clone(),
                Arc::clone(acp_manager),
                session_id,
                msg,
            );
            return Ok(next_state);
        }
    }

    if acp_manager
        .pending_messages
        .has_priority_id(&session_id, &message_id)
    {
        spawn_send_now_cancel_watchdog(
            sink,
            db.clone(),
            Arc::clone(acp_manager),
            session_id.clone(),
            message_id,
        );
    }

    Ok(acp_manager.pending_messages.get(&session_id))
}

fn spawn_send_now_cancel_watchdog(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session_id: String,
    message_id: String,
) {
    tokio::spawn(async move {
        let grace = acp_manager.cancel_grace_timeout;
        let poll_interval = (grace / 4)
            .clamp(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(50),
            );

        let try_claim_and_dispatch = |acp: &Arc<AcpSessionManager>| -> bool {
            let (claimed, next_state) = acp
                .pending_messages
                .try_claim_dispatch_by_id(&session_id, &message_id);
            if let Some(msg) = claimed {
                emit_pending_messages_updated(
                    sink.as_ref(),
                    &session_id,
                    next_state,
                    false,
                    None,
                );
                spawn_pending_message_drain_loop(
                    sink.clone(),
                    db.clone(),
                    Arc::clone(acp),
                    session_id.clone(),
                    msg,
                );
                true
            } else {
                false
            }
        };

        // Phase 1: wait up to `grace` for graceful `session/cancel` unwinding.
        let grace_deadline = tokio::time::Instant::now() + grace;
        loop {
            if !acp_manager
                .pending_messages
                .has_priority_id(&session_id, &message_id)
            {
                return;
            }
            if !is_session_busy(&acp_manager, &session_id).await {
                let _ = try_claim_and_dispatch(&acp_manager);
                return;
            }
            if tokio::time::Instant::now() >= grace_deadline {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }

        // Phase 2: turn is still stuck after `grace`; force-close the cached ACP transport.
        if !acp_manager
            .pending_messages
            .has_priority_id(&session_id, &message_id)
        {
            return;
        }
        if !is_session_busy(&acp_manager, &session_id).await {
            let _ = try_claim_and_dispatch(&acp_manager);
            return;
        }

        if let Ok(mut set) = acp_manager.force_cancelled_turns.lock() {
            set.insert(session_id.clone());
        }
        emit_console(
            sink.as_ref(),
            Some(&acp_manager.session_console_logs),
            &session_id,
            "info",
            None,
            "Force-cancelling unresponsive turn to deliver queued message",
        );
        let _ = acp_manager
            .clear_pending_permissions_for_sessions(std::slice::from_ref(&session_id))
            .await;
        let stale = {
            let mut map = acp_manager.sessions.lock().await;
            map.remove(&session_id)
        };
        if let Some(entry) = stale {
            let _ = entry.client.close().await;
        }

        // Phase 3: bounded wait for the force-cancelled turn to unwind and dispatch `message_id`.
        let recovery_deadline = tokio::time::Instant::now() + grace;
        loop {
            if !acp_manager
                .pending_messages
                .has_priority_id(&session_id, &message_id)
            {
                return;
            }
            if !is_session_busy(&acp_manager, &session_id).await {
                let _ = try_claim_and_dispatch(&acp_manager);
                return;
            }
            if tokio::time::Instant::now() >= recovery_deadline {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }

        // Phase 4: safety net so `priority_id` can never remain permanently wedged.
        if let Ok(mut set) = acp_manager.force_cancelled_turns.lock() {
            set.remove(&session_id);
        }
        let (cleared, cleared_state) = acp_manager
            .pending_messages
            .clear_priority_if_matches(&session_id, &message_id);
        if cleared {
            emit_console(
                sink.as_ref(),
                Some(&acp_manager.session_console_logs),
                &session_id,
                "stderr",
                None,
                "Timed out waiting for active turn to stop; cleared queued message priority",
            );
            emit_pending_messages_updated(sink.as_ref(), &session_id, cleared_state, false, None);
        }
    });
}

pub async fn send_prompt(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<(), String> {
    send_prompt_with_execution_preference(
        sink,
        db,
        acp_manager,
        session_id,
        content,
        attachments,
        None,
    )
    .await
}

pub async fn send_prompt_with_execution_preference(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
    execution_preference: Option<crate::captain::PromptExecutionPreference>,
) -> Result<(), String> {
    let outcome = send_prompt_with_captain_policy(
        sink.clone(),
        db,
        acp_manager,
        session_id.clone(),
        content,
        attachments,
        true,
        crate::captain::CaptainTurnKind::UserInitiated,
        execution_preference,
    )
    .await;

    handle_post_turn_pending_queue(
        sink.clone(),
        db.clone(),
        Arc::clone(acp_manager),
        session_id,
        &outcome,
    );

    acp_manager
        .workstream_governor
        .trigger_drain(sink, db.clone(), Arc::clone(acp_manager));

    outcome.map(|_| ())
}

/// Sends a Captain turn (user-initiated, autonomous wakeup, or auto-nudge) with
/// two-tier fallback enforcement on user-initiated turns and strict silence on wakeups.
pub async fn send_captain_turn(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
    turn_kind: crate::captain::CaptainTurnKind,
) -> Result<(), String> {
    let outcome = send_prompt_with_captain_policy(
        sink.clone(),
        db,
        acp_manager,
        session_id.clone(),
        content,
        attachments,
        true,
        turn_kind,
        None,
    )
    .await;

    handle_post_turn_pending_queue(
        sink,
        db.clone(),
        Arc::clone(acp_manager),
        session_id,
        &outcome,
    );

    outcome.map(|_| ())
}

async fn finalize_captain_status(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
    allow_completion_rollup: bool,
    flush_deferred_wakeups: bool,
) {
    let active_children =
        crate::captain::count_active_captain_children(db, acp_manager, session_id).await;
    let has_question = crate::captain::has_pending_visible_question(db, session_id).await;
    let has_child_perm =
        crate::captain::has_pending_child_permission(acp_manager, session_id).await;
    let (next_state, summary) = if has_question {
        (
            crate::captain::CaptainState::AwaitingUser,
            "Waiting for your reply".to_string(),
        )
    } else if has_child_perm {
        (
            crate::captain::CaptainState::AwaitingUser,
            "Workstream awaiting your permission".to_string(),
        )
    } else if active_children == 1 {
        (
            crate::captain::CaptainState::WaitingOnChildren,
            "Monitoring 1 active workstream".to_string(),
        )
    } else if active_children > 1 {
        (
            crate::captain::CaptainState::WaitingOnChildren,
            format!("Monitoring {} active workstreams", active_children),
        )
    } else {
        (crate::captain::CaptainState::Idle, String::new())
    };
    let status = acp_manager
        .captain_manager
        .end_turn(session_id, next_state, summary, active_children);
    crate::captain::emit_captain_status(sink, status);
    if allow_completion_rollup && next_state == crate::captain::CaptainState::Idle {
        crate::captain::rollup_project_captain_completion_if_needed(
            db,
            acp_manager,
            sink,
            session_id,
        )
        .await;
    }
    if flush_deferred_wakeups
        && !acp_manager
            .captain_manager
            .has_waiting_user_turn(session_id)
        && !acp_manager
            .pending_messages
            .has_pending_unpaused_or_priority(session_id)
    {
        acp_manager.captain_manager.flush_deferred_wakeups_if_any(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
            session_id,
        );
    }
}

struct WaitingUserTurnGuard<'a> {
    captain_manager: &'a crate::captain::CaptainManager,
    session_id: String,
}

impl<'a> WaitingUserTurnGuard<'a> {
    fn new(captain_manager: &'a crate::captain::CaptainManager, session_id: String) -> Self {
        captain_manager.increment_waiting_user_turn(&session_id);
        Self {
            captain_manager,
            session_id,
        }
    }
}

impl Drop for WaitingUserTurnGuard<'_> {
    fn drop(&mut self) {
        self.captain_manager
            .decrement_waiting_user_turn(&self.session_id);
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_prompt_with_captain_policy(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
    allow_remote_routing: bool,
    turn_kind: crate::captain::CaptainTurnKind,
    execution_preference: Option<crate::captain::PromptExecutionPreference>,
) -> Result<TurnCompletion, String> {
    let is_captain = crate::captain::is_captain_session(db, &session_id).await;
    let captain_kind_opt = if is_captain { Some(turn_kind) } else { None };

    let waiting_user_turn_guard =
        if is_captain && turn_kind == crate::captain::CaptainTurnKind::UserInitiated {
            Some(WaitingUserTurnGuard::new(
                &acp_manager.captain_manager,
                session_id.clone(),
            ))
        } else {
            None
        };

    let outcome = send_prompt_inner(
        sink.clone(),
        db,
        acp_manager,
        session_id.clone(),
        content,
        attachments,
        allow_remote_routing,
        captain_kind_opt,
        execution_preference,
    )
    .await;

    if !is_captain {
        return outcome;
    }

    let mut completion = match outcome {
        Ok(c) => c,
        Err(err) => {
            drop(waiting_user_turn_guard);
            finalize_captain_status(sink.as_ref(), db, acp_manager, &session_id, false, false)
                .await;
            return Err(err);
        }
    };

    // Two-tier fallback policy:
    // - User-initiated turns without a comms tool call: nudge ONCE, then fall back to visible text.
    // - Autonomous wakeups: NEVER nudge and NEVER surface plain text.
    if turn_kind == crate::captain::CaptainTurnKind::UserInitiated
        && !completion.cancelled
        && !acp_manager.captain_manager.comms_tool_called(&session_id)
    {
        let nudge_prompt = crate::captain::build_captain_nudge_prompt();
        let nudge_res = send_prompt_inner(
            sink.clone(),
            db,
            acp_manager,
            session_id.clone(),
            nudge_prompt,
            None,
            allow_remote_routing,
            Some(crate::captain::CaptainTurnKind::AutoNudge),
            None,
        )
        .await;

        let nudge_cancelled = matches!(nudge_res, Ok(TurnCompletion { cancelled: true, .. }));
        if nudge_cancelled {
            completion.cancelled = true;
        } else {
            let nudge_text = nudge_res
                .as_ref()
                .ok()
                .map(|c| c.final_content.clone())
                .unwrap_or_default();

            if !acp_manager.captain_manager.comms_tool_called(&session_id) {
                let fallback_text = if !nudge_text.trim().is_empty() {
                    Some(nudge_text.trim().to_string())
                } else if !completion.final_content.trim().is_empty() {
                    Some(completion.final_content.trim().to_string())
                } else {
                    None
                };

                if let Some(text) = fallback_text {
                    let meta = serde_json::json!({
                        "captainMessageKind": "fallback",
                        "turnKind": "nudge",
                    })
                    .to_string();
                    if let Ok(msg) = create_message_with_visibility(
                        db,
                        &session_id,
                        "assistant",
                        &text,
                        "[]",
                        crate::models::MESSAGE_VISIBILITY_VISIBLE,
                        Some(&meta),
                    )
                    .await
                    {
                        crate::captain::emit_captain_message(sink.as_ref(), &session_id, msg);
                        crate::captain::emit_captain_trace(
                            sink.as_ref(),
                            &acp_manager.captain_manager,
                            crate::captain::CaptainInternalTraceEvent {
                                session_id: session_id.clone(),
                                turn_id: Uuid::new_v4().to_string(),
                                turn_kind: crate::captain::CaptainTurnKind::AutoNudge,
                                trace_type: "fallback".to_string(),
                                summary: "Surfaced fallback text after nudge without comms tool call"
                                    .to_string(),
                                payload: serde_json::json!({ "length": text.len() }),
                                timestamp: Utc::now().to_rfc3339(),
                            },
                        );
                    }
                }
            }
        }
    }

    drop(waiting_user_turn_guard);
    let allow_followup = !completion.cancelled;
    finalize_captain_status(
        sink.as_ref(),
        db,
        acp_manager,
        &session_id,
        allow_followup,
        allow_followup,
    )
    .await;
    Ok(completion)
}

#[derive(Debug, Clone)]
pub struct ManagedHeadlessPromptOutcome {
    pub output_text: String,
    pub cancelled: bool,
}

/// Runs a prompt through the full managed `AcpSessionManager` session lifecycle
/// (live `EventSink` streaming, `active_turns` visibility in Mission Control /
/// Sessions, internal MCP servers such as `helix-notifications` and
/// `helix-memory`, and message/tool-call persistence) while enforcing a
/// headless `HeadlessPermissionPolicy` so the turn never hangs waiting for
/// interactive UI clicks.
#[allow(clippy::too_many_arguments)]
pub async fn send_managed_headless_prompt(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    permission_policy: HeadlessPermissionPolicy,
    working_dir_override: Option<String>,
    config_overrides: HashMap<String, String>,
    timeout: std::time::Duration,
) -> Result<ManagedHeadlessPromptOutcome, String> {
    acp_manager
        .session_headless_policies
        .lock()
        .await
        .insert(session_id.clone(), permission_policy);

    if let Some(dir) = working_dir_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .insert(session_id.clone(), dir);
    }

    acp_manager
        .browser_pool
        .mark_headless_only(&session_id)
        .await;

    if !config_overrides.is_empty() {
        let overrides: Vec<(String, String)> = config_overrides
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        merge_session_config_overrides(db, acp_manager, &session_id, &overrides).await;
        if connect_acp_session(sink.clone(), db, acp_manager, session_id.clone())
            .await
            .is_ok()
        {
            for (k, v) in &config_overrides {
                let _ = set_session_config_option(
                    sink.clone(),
                    db,
                    acp_manager,
                    session_id.clone(),
                    k.clone(),
                    v.clone(),
                )
                .await;
            }
        }
    }

    let prompt_fut = send_prompt_with_captain_policy(
        sink.clone(),
        db,
        acp_manager,
        session_id.clone(),
        content,
        None,
        false,
        crate::captain::CaptainTurnKind::UserInitiated,
        None,
    );

    let result = match tokio::time::timeout(timeout, prompt_fut).await {
        Ok(Ok(completion)) => Ok(ManagedHeadlessPromptOutcome {
            output_text: completion.final_content,
            cancelled: completion.cancelled,
        }),
        Ok(Err(err)) => Err(err),
        Err(_) => {
            let _ = cancel_prompt_for_session(sink.clone(), Some(db), acp_manager, session_id.clone())
                .await;
            Err(format!(
                "Automation prompt timed out after {}s",
                timeout.as_secs()
            ))
        }
    };

    acp_manager
        .session_headless_policies
        .lock()
        .await
        .remove(&session_id);
    acp_manager
        .session_working_dir_overrides
        .lock()
        .await
        .remove(&session_id);

    result
}

/// Sends a prompt directly through the local ACP session, bypassing remote-bound
/// worker routing (used by local Teamwork coordinator planner/synthesis phases when
/// falling back to local orchestration for container/ephemeral worker sessions).
pub async fn send_local_prompt(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<(), String> {
    let outcome = send_prompt_with_captain_policy(
        sink.clone(),
        db,
        acp_manager,
        session_id.clone(),
        content,
        attachments,
        false,
        crate::captain::CaptainTurnKind::UserInitiated,
        None,
    )
    .await;

    handle_post_turn_pending_queue(
        sink,
        db.clone(),
        Arc::clone(acp_manager),
        session_id,
        &outcome,
    );

    outcome.map(|_| ())
}

#[allow(clippy::too_many_arguments)]
async fn send_prompt_inner(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
    allow_remote_routing: bool,
    captain_turn_kind: Option<crate::captain::CaptainTurnKind>,
    execution_preference: Option<crate::captain::PromptExecutionPreference>,
) -> Result<TurnCompletion, String> {
    let prompt_lock = {
        let mut locks = acp_manager.session_prompt_locks.lock().await;
        locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    let _prompt_guard = prompt_lock.lock().await;
    if let Ok(mut set) = acp_manager.force_cancelled_turns.lock() {
        set.remove(&session_id);
    }
    if let Ok(mut set) = acp_manager.pre_prompt_cancels.lock() {
        set.remove(&session_id);
    }

    let session = fetch_session(db, &session_id).await?;
    if session.workstream_dismissed_at.is_some() {
        let _ = crate::captain::clear_workstream_dismissed_if_needed(db, &session_id).await;
    }
    if allow_remote_routing
        && session
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
    {
        match crate::worker::remote_session::send_remote_bound_prompt_with_outcome(
            sink,
            db,
            acp_manager,
            session,
            content,
            attachments,
        )
        .await
        {
            Ok(cancelled) => {
                return Ok(TurnCompletion {
                    cancelled,
                    final_content: String::new(),
                });
            }
            Err(err) => {
                // Covers failures that abort before the remote turn loop starts
                // (e.g. missing/disabled worker node).
                let (state, category) = completion_state_for_failure_text(&err);
                record_session_completion(
                    acp_manager,
                    db,
                    &session_id,
                    state,
                    Some(&err),
                    category,
                )
                .await;
                return Err(err);
            }
        }
    }
    let is_captain = session
        .session_kind
        .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN);
    let is_planning = session
        .session_kind
        .eq_ignore_ascii_case(crate::models::SESSION_KIND_PLANNING);
    let effective_captain_turn_kind = if is_captain {
        Some(captain_turn_kind.unwrap_or(crate::captain::CaptainTurnKind::UserInitiated))
    } else {
        None
    };
    let turn_visibility = if is_captain {
        crate::models::MESSAGE_VISIBILITY_INTERNAL
    } else {
        crate::models::MESSAGE_VISIBILITY_VISIBLE
    };
    let captain_turn_id = Uuid::new_v4().to_string();
    if let Some(turn_kind) = effective_captain_turn_kind {
        let active_children =
            crate::captain::count_active_captain_children(db, acp_manager, &session_id).await;
        let status = acp_manager.captain_manager.begin_turn(
            &session_id,
            captain_turn_id.clone(),
            turn_kind,
            active_children,
        );
        crate::captain::emit_captain_status(sink.as_ref(), status);
        if matches!(
            turn_kind,
            crate::captain::CaptainTurnKind::AutonomousWakeup
                | crate::captain::CaptainTurnKind::AutoNudge
        ) {
            let meta = serde_json::json!({ "turnKind": turn_kind.as_str() }).to_string();
            let _ = create_message_with_visibility(
                db,
                &session_id,
                "system",
                &content,
                "[]",
                crate::models::MESSAGE_VISIBILITY_INTERNAL,
                Some(&meta),
            )
            .await;
            crate::captain::emit_captain_trace(
                sink.as_ref(),
                &acp_manager.captain_manager,
                crate::captain::CaptainInternalTraceEvent {
                    session_id: session_id.clone(),
                    turn_id: captain_turn_id.clone(),
                    turn_kind,
                    trace_type: turn_kind.as_str().to_string(),
                    summary: content.chars().take(160).collect(),
                    payload: serde_json::json!({ "content": content }),
                    timestamp: Utc::now().to_rfc3339(),
                },
            );
        }
    }
    if let Some(ref s) = sink {
        if let Some(ref srv) = *acp_manager.app_control_mcp.lock().await {
            srv.set_event_sink(Some(Arc::clone(s))).await;
        }
        if let Some(ref srv) = *acp_manager.secrets_mcp.lock().await {
            srv.set_event_sink(Some(Arc::clone(s))).await;
        }
        if let Some(ref srv) = *acp_manager.worker_mcp.lock().await {
            srv.set_event_sink(Some(Arc::clone(s))).await;
        }
    }
    let (mut cached, mut cached_generation) =
        match ensure_acp_session(sink.as_ref(), db, acp_manager, &session_id).await {
            Ok(pair) => pair,
            Err(err) => {
                let (state, category) = completion_state_for_failure_text(&err);
                record_session_completion(
                    acp_manager,
                    db,
                    &session_id,
                    state,
                    Some(&err),
                    category,
                )
                .await;
                return Err(err);
            }
        };
    cached.touch_activity();
    let original_content = content.clone();

    let project_opt = match session.project_id.as_deref() {
        Some(pid) => fetch_project(db, pid).await.ok(),
        None => None,
    };
    let raw_mem_scope = match project_opt.as_ref() {
        Some(p) => crate::memory::MemoryScope::project(p.id.clone(), p.memory_bank_id.clone()),
        None => crate::memory::MemoryScope::global(),
    };
    let mem_target = crate::memory::resolve_memory_target(
        db,
        &acp_manager.secret_store,
        &raw_mem_scope,
    )
    .await
    .ok();
    let mem_cfg = match mem_target.as_ref() {
        Some(t) => t.config.clone(),
        None => {
            crate::memory::load_memory_config_with_secrets(db, &acp_manager.secret_store).await
        }
    };
    let mem_scope = mem_target
        .as_ref()
        .map(|t| t.effective_scope.clone())
        .unwrap_or(raw_mem_scope);
    let mem_provider = mem_target.as_ref().and_then(|t| t.provider.clone());

    let agent_conn_opt = fetch_agent_connection(db, &cached.agent_id).await.ok();
    let is_remote_agent = agent_conn_opt
        .as_ref()
        .map(is_remote_or_cloud_agent)
        .unwrap_or(false);
    // `ensure_acp_session` records whether the helix-app MCP descriptor was
    // actually attached (HTTP or stdio proxy). Cached sessions seeded outside
    // that path fall back to the transport: only `devin-cloud` skips MCP
    // descriptors; local http/websocket and stdio agents get helix-app.
    let helix_app_mcp_attached = acp_manager
        .session_helix_app_mcp
        .lock()
        .ok()
        .and_then(|map| map.get(&session_id).copied())
        .unwrap_or_else(|| {
            agent_conn_opt
                .as_ref()
                .is_some_and(|a| a.transport != "devin-cloud")
        });
    let helix_memory_active = agent_conn_opt
        .as_ref()
        .map(|a| crate::memory::resolve_agent_memory_status(a).helix_memory_active)
        .unwrap_or(true);
    let is_omp_agent = agent_conn_opt
        .as_ref()
        .map(crate::memory::is_omp_agent)
        .unwrap_or(false);

    let effective_working_dir = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            project_opt
                .as_ref()
                .map(|p| p.working_dir.trim())
                .filter(|s| !s.is_empty())
        });

    let mut native_cmds = cached.client.available_commands();
    if native_cmds.is_empty() {
        if let Some(probed) = acp_manager
            .probed_available_commands
            .lock()
            .await
            .get(&cached.agent_id)
            .cloned()
        {
            native_cmds = probed;
        }
    }
    let native_cmd_names: std::collections::HashSet<String> = native_cmds
        .iter()
        .map(|c| c.name.trim_start_matches('/').to_lowercase())
        .collect();

    let agent_skills = crate::skills::list_agent_skills_for_dir(
        db,
        session.project_id.as_deref(),
        effective_working_dir.map(std::path::Path::new),
        None,
    )
    .await
    .unwrap_or_default();

    let is_slash = is_slash_command(&original_content);
    let mut activated_body: Option<String> = None;
    let mut is_native_slash_command = false;
    if is_slash {
        if let Some((cmd_name, args)) = crate::skills::parse_slash_invocation(&content) {
            if native_cmd_names.contains(&cmd_name.to_lowercase()) {
                is_native_slash_command = true;
            } else if let Some(skill) = agent_skills.iter().find(|s| {
                s.shadowed_by.is_none()
                    && s.enabled
                    && s.name.eq_ignore_ascii_case(cmd_name)
            }) {
                if let Ok(body) = crate::skills::load_skill_body(&skill.file_path) {
                    emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session_id,
                        "info",
                        None,
                        format!("Activated skill /{}", skill.name),
                    );
                    activated_body = Some(crate::skills::format_activated_skill_prompt(
                        skill, &body, args,
                    ));
                }
            }
        }
    }
    let skill_activated = activated_body.is_some();
    // A planning topic that happens to start with `/` (e.g. `/api refactor`)
    // is not a slash command: treat it like a normal first prompt. Native
    // commands (e.g. `/compact`) and activated skills keep their dispatch path.
    let is_planning_topic_slash =
        is_slash && is_planning && !is_native_slash_command && !skill_activated;

    let mut memory_prefix = String::new();
    if (!is_slash || skill_activated || is_planning_topic_slash) && helix_memory_active {
        if let (Some(ref target), Some(ref provider)) = (mem_target.as_ref(), mem_provider.as_ref())
        {
            let current_ver = crate::memory::current_memory_version_for(&target.target_key);
            let last_seen_ver = acp_manager
                .last_seen_memory_version(&session_id, &target.target_key)
                .unwrap_or(current_ver);
            if cached.context_sent
                && mem_cfg.retrieval_mode.has_mcp()
                && current_ver > last_seen_ver
            {
                memory_prefix.push_str(
                    "[Note: Shared memory was updated in another chat since your last turn; call memory_recall or memory_list if needed.]\n\n",
                );
            }
            let mut recalled: Vec<crate::memory::MemoryItem> = Vec::new();
            let should_auto_recall = mem_cfg.retrieval_mode.has_auto_recall();
            let is_first_turn = !cached.context_sent || cached.needs_context_reinjection;
            if should_auto_recall {
                let recall_res = if is_first_turn
                    && target.context.provider == crate::memory::ProviderKind::Hindsight
                {
                    let cap_secs = mem_cfg.hindsight_timeouts.recall_secs.min(8);
                    provider
                        .recall_with_timeout(
                            &mem_scope,
                            &original_content,
                            mem_cfg.max_recall_items,
                            std::time::Duration::from_secs(cap_secs),
                        )
                        .await
                } else {
                    provider
                        .recall(&mem_scope, &original_content, mem_cfg.max_recall_items)
                        .await
                };
                match recall_res {
                    Ok(items) => recalled.extend(items),
                    Err(err) => {
                        emit_console(
                            sink.as_ref(),
                            Some(&acp_manager.session_console_logs),
                            &session_id,
                            "stderr",
                            None,
                            format!("Memory auto-recall warning: {}", err),
                        );
                    }
                }
            } else if is_first_turn && target.context.capabilities.supports_pin {
                if let Ok(items) = provider.list(&mem_scope, None, 20).await {
                    for item in items {
                        if item.pinned {
                            recalled.push(item);
                        }
                    }
                }
            }
            if let Some(block) = crate::memory::format_recalled_memories_block(&recalled) {
                memory_prefix.push_str(&block);
                emit_console(
                    sink.as_ref(),
                    Some(&acp_manager.session_console_logs),
                    &session_id,
                    "info",
                    None,
                    format!("Recalled {} memory item(s)", recalled.len()),
                );
            }
        }
    }

    let teamwork_binding_for_prompt = acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .get(&session_id)
        .cloned();
    let is_teamwork_worker_session = matches!(
        teamwork_binding_for_prompt,
        Some(
            crate::teamwork::TeamworkSessionBinding::Worker { .. }
                | crate::teamwork::TeamworkSessionBinding::RemoteWorker { .. }
        )
    );

    if !is_slash && !original_content.starts_with("[Helix Agent Teamwork") {
        if let Some(crate::teamwork::TeamworkSessionBinding::Planner { run_id }) =
            teamwork_binding_for_prompt
        {
            if let Ok(run) = crate::teamwork::get_teamwork_run(db, &run_id).await {
                if matches!(run.status.as_str(), "running" | "paused" | "failed") {
                    let hint = format!(
                        "[Helix Agent Teamwork — Live Orchestrator Mode]\n\
                         An Agent Teamwork run (id: {}, status: {}) is active on this session.\n\
                         You are the Orchestrator/Planner and can inspect and control the team via the `helix-teamwork` MCP tools:\n\
                         - `teamwork_get_board`: view all tasks, statuses, dependencies, and recent notes\n\
                         - `teamwork_get_worker_messages`: inspect a task worker's recent messages\n\
                         - `teamwork_retry_task`: restart/re-run any task (even `in_progress` or `completed`) with optional `feedback`, `resetDownstream`, `assignedRole`, `agentConnectionId`, or `model`\n\
                         - `teamwork_skip_task`: skip a task and advance the DAG\n\
                         - `teamwork_upsert_tasks`: add or edit tasks (newly runnable tasks start automatically)\n\
                         - `teamwork_update_run_config`: adjust `maxParallelWorkers` or `maxRetries`\n\
                         - `teamwork_post_note`: post a shared note to the board\n\
                         - `teamwork_cancel_run`: cancel the active run\n\n",
                        run.id, run.status
                    );
                    memory_prefix = format!("{}{}", hint, memory_prefix);
                }
            }
        }
    }

    let needs_initial_context = !cached.context_sent || cached.needs_context_reinjection;
    let catalog_injection_enabled = if !is_remote_agent && needs_initial_context {
        get_agent_skills_catalog_injection_enabled(db).await
    } else {
        false
    };
    let skills_catalog_context = if catalog_injection_enabled {
        crate::skills::build_skills_catalog_context(&agent_skills, &native_cmd_names)
    } else {
        String::new()
    };

    let captain_system_context = if is_captain && needs_initial_context {
        crate::captain::build_captain_system_prompt(&session, project_opt.as_ref())
    } else {
        String::new()
    };
    // Planning `ask_user` is only available when helix-app MCP was attached
    // (HTTP or stdio proxy). Omit the tool contract when it was not attached
    // (e.g. devin-cloud skips all MCP descriptors).
    let planning_system_context = if is_planning && needs_initial_context && helix_app_mcp_attached {
        crate::captain::build_planning_system_prompt(&session, project_opt.as_ref())
    } else {
        String::new()
    };
    let session_system_context = if planning_system_context.is_empty() {
        captain_system_context
    } else {
        format!("{}{}", captain_system_context, planning_system_context)
    };

    // Auto-flush durable Captain memories before /compact so decisions survive compaction.
    if is_captain && is_compact_command(&original_content) {
        let _ = crate::captain::flush_captain_memories_from_thread(
            db,
            &acp_manager.secret_store,
            &session,
            Some(&acp_manager.session_memory_versions),
            sink.as_ref(),
            None,
        )
        .await;
    }

    let captain_live_workspace_state = if is_captain && (!is_slash || skill_activated) {
        crate::captain::build_captain_live_workspace_state(db, &session, Some(acp_manager)).await
    } else {
        String::new()
    };
    let captain_execution_preference = if is_captain && (!is_slash || skill_activated) {
        execution_preference
            .as_ref()
            .map(crate::captain::build_captain_execution_preference_block)
            .unwrap_or_default()
    } else {
        String::new()
    };

    let full_content = if is_slash && !is_planning_topic_slash {
        if let Some(activated) = activated_body {
            if needs_initial_context {
                let terminal_context = if is_remote_agent {
                    String::new()
                } else {
                    let terminal_cfg = crate::terminal::load_terminal_config(db).await;
                    let detected_shells = crate::terminal::detect_available_shells();
                    crate::terminal::build_terminal_context(&terminal_cfg, &detected_shells)
                };
                let proj_context = if let Some(ref pid) = session.project_id {
                    let project = fetch_project(db, pid).await?;
                    let skills = fetch_skills(db, pid).await?;
                    build_context(&project, &skills)
                } else {
                    String::new()
                };
                let history_context = if !cached.context_sent {
                    let prior_msgs = list_messages_for_session(db, session_id.clone())
                        .await
                        .unwrap_or_default();
                    let transfer_mode = session
                        .pending_context_mode
                        .as_deref()
                        .and_then(ContextTransferMode::from_str_opt)
                        .unwrap_or(ContextTransferMode::Recent);
                    build_transfer_context(
                        &prior_msgs,
                        &original_content,
                        transfer_mode,
                        session.pending_context_payload.as_deref(),
                    )
                } else {
                    String::new()
                };
                format!(
                    "{}{}{}{}{}{}{}{}{}",
                    session_system_context,
                    captain_live_workspace_state,
                    captain_execution_preference,
                    terminal_context,
                    proj_context,
                    skills_catalog_context,
                    memory_prefix,
                    history_context,
                    activated
                )
            } else if !captain_live_workspace_state.is_empty()
                || !captain_execution_preference.is_empty()
                || !memory_prefix.is_empty()
            {
                format!(
                    "{}{}{}{}",
                    captain_live_workspace_state,
                    captain_execution_preference,
                    memory_prefix,
                    activated
                )
            } else {
                activated
            }
        } else {
            content.trim().to_string()
        }
    } else if needs_initial_context {
        let terminal_context = if is_remote_agent {
            String::new()
        } else {
            let terminal_cfg = crate::terminal::load_terminal_config(db).await;
            let detected_shells = crate::terminal::detect_available_shells();
            crate::terminal::build_terminal_context(&terminal_cfg, &detected_shells)
        };
        let proj_context = if let Some(ref pid) = session.project_id {
            let project = fetch_project(db, pid).await?;
            let skills = fetch_skills(db, pid).await?;
            build_context(&project, &skills)
        } else {
            String::new()
        };
        let history_context = if !cached.context_sent {
            let prior_msgs = list_messages_for_session(db, session_id.clone())
                .await
                .unwrap_or_default();
            let transfer_mode = session
                .pending_context_mode
                .as_deref()
                .and_then(ContextTransferMode::from_str_opt)
                .unwrap_or(ContextTransferMode::Recent);
            build_transfer_context(
                &prior_msgs,
                &original_content,
                transfer_mode,
                session.pending_context_payload.as_deref(),
            )
        } else {
            String::new()
        };
        format!(
            "{}{}{}{}{}{}{}{}{}",
            session_system_context,
            captain_live_workspace_state,
            captain_execution_preference,
            terminal_context,
            proj_context,
            skills_catalog_context,
            memory_prefix,
            history_context,
            content
        )
    } else if !captain_live_workspace_state.is_empty()
        || !captain_execution_preference.is_empty()
        || !memory_prefix.is_empty()
    {
        format!(
            "{}{}{}{}",
            captain_live_workspace_state, captain_execution_preference, memory_prefix, content
        )
    } else {
        content
    };

    let assistant_content = Arc::new(StdMutex::new(String::new()));
    let assistant_content_cb = assistant_content.clone();
    let streaming_thought = Arc::new(StdMutex::new(String::new()));
    let streaming_thought_cb = streaming_thought.clone();
    let turn_tool_calls = Arc::new(StdMutex::new(Vec::<PersistedToolCall>::new()));
    let turn_tool_calls_cb = turn_tool_calls.clone();
    let suppressed_planning_ask_call_ids = Arc::new(StdMutex::new(HashSet::<String>::new()));
    let suppressed_planning_ask_call_ids_cb = suppressed_planning_ask_call_ids.clone();
    let turn_mutation_tracker = Arc::new(StdMutex::new(TurnMutationTracker::default()));
    let turn_mutation_tracker_cb = turn_mutation_tracker.clone();
    let turn_mutation_tracker_perm = turn_mutation_tracker.clone();
    let turn_plan = Arc::new(StdMutex::new(Vec::<PlanEntry>::new()));
    let turn_plan_cb = turn_plan.clone();
    let turn_subagents = Arc::new(StdMutex::new(Vec::<PersistedSubagent>::new()));
    let turn_subagents_cb = turn_subagents.clone();
    let subagent_delta_throttle_cb = Arc::new(StdMutex::new(SubagentDeltaThrottle::default()));
    let turn_compactions = Arc::new(StdMutex::new(Vec::<PersistedCompaction>::new()));
    let turn_compactions_cb = turn_compactions.clone();
    let turn_compacted = Arc::new(AtomicBool::new(false));
    let turn_compacted_cb = turn_compacted.clone();
    if acp_manager
        .pre_prompt_cancels
        .lock()
        .map(|mut set| set.remove(&session_id))
        .unwrap_or(false)
    {
        record_session_completion(
            acp_manager,
            db,
            &session_id,
            "cancelled",
            None,
            Some("user_cancel"),
        )
        .await;
        emit_event(
            sink.as_ref(),
            "prompt-update",
            PromptUpdateEvent {
                session_id: session_id.clone(),
                update: PromptUpdate::Stop {
                    stop_reason: "cancelled".to_string(),
                    steps: None,
                    llm_ms: None,
                    tool_ms: None,
                    ttft_ms: None,
                },
            },
        );
        return Ok(TurnCompletion {
            cancelled: true,
            final_content: String::new(),
        });
    }

    let turn_id = next_active_turn_id();
    let active_turn_entry = ActiveTurnEntry {
        turn_id,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: assistant_content.clone(),
        streaming_thought: streaming_thought.clone(),
        tool_calls: turn_tool_calls.clone(),
        plan: turn_plan.clone(),
        subagents: turn_subagents.clone(),
        compactions: turn_compactions.clone(),
    };
    let active_turn_guard = ActiveTurnGuard::register(
        acp_manager.active_turns.clone(),
        session_id.clone(),
        turn_id,
        active_turn_entry,
        Some(cached.last_activity.clone()),
        sink.clone(),
    );
    let sink_cb = sink.clone();
    let session_id_cb = session_id.clone();
    let console_logs_cb = acp_manager.session_console_logs.clone();
    let captain_manager_cb = acp_manager.captain_manager.clone();
    let captain_turn_id_cb = captain_turn_id.clone();
    let captain_turn_kind_cb = effective_captain_turn_kind;
    let is_planning_cb = is_planning;

    let traffic_logger = make_session_traffic_logger(
        sink.clone(),
        acp_manager.session_acp_logs.clone(),
        session_id.clone(),
    );

    let pending_perms = acp_manager.pending_permissions.clone();
    let session_allow_all = acp_manager.session_allow_all.clone();
    let session_allowed_tools = acp_manager.session_allowed_tools.clone();
    let session_headless_policies = acp_manager.session_headless_policies.clone();
    let terminal_manager = acp_manager.terminal_manager.clone();
    let teamwork_bindings = acp_manager.teamwork_session_bindings.clone();
    let default_cwd = cached.working_dir.clone();
    let db_pool = db.clone();
    let project_id_perm = session.project_id.clone();
    let sink_perm = sink.clone();
    let session_id_perm = session_id.clone();
    let console_logs_perm = acp_manager.session_console_logs.clone();
    let acp_logs_perm = acp_manager.session_acp_logs.clone();
    let is_captain_perm = is_captain;
    let is_planning_perm = is_planning;
    let captain_manager_perm = acp_manager.captain_manager.clone();
    let captain_turn_id_perm = captain_turn_id.clone();
    let captain_turn_kind_perm = effective_captain_turn_kind;
    let server_req_handler: ServerRequestHandler = Arc::new(move |method: String, params: Value| {
        let pending_perms = pending_perms.clone();
        let session_allow_all = session_allow_all.clone();
        let session_allowed_tools = session_allowed_tools.clone();
        let session_headless_policies = session_headless_policies.clone();
        let terminal_manager = terminal_manager.clone();
        let teamwork_bindings = teamwork_bindings.clone();
        let default_cwd = default_cwd.clone();
        let db_pool = db_pool.clone();
        let project_id_perm = project_id_perm.clone();
        let sink_perm = sink_perm.clone();
        let session_id_perm = session_id_perm.clone();
        let console_logs_perm = console_logs_perm.clone();
        let acp_logs_perm = acp_logs_perm.clone();
        let captain_manager_perm = captain_manager_perm.clone();
        let captain_turn_id_perm = captain_turn_id_perm.clone();
        let turn_mutation_tracker_perm = turn_mutation_tracker_perm.clone();
        Box::pin(async move {
            if method == "session/request_permission" {
                let parsed: PermissionRequestParams =
                    serde_json::from_value(params).unwrap_or(PermissionRequestParams {
                        session_id: String::new(),
                        tool_call: None,
                        options: Vec::new(),
                    });

                let tool_name = parsed
                    .tool_call
                    .as_ref()
                    .and_then(|tc| tc.get("name"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let title = parsed
                    .tool_call
                    .as_ref()
                    .and_then(|tc| tc.get("title"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or_else(|| tool_name.clone())
                    .unwrap_or_else(|| "Permission requested".to_string());
                let kind = parsed
                    .tool_call
                    .as_ref()
                    .and_then(|tc| tc.get("kind"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let raw_input = parsed
                    .tool_call
                    .as_ref()
                    .and_then(|tc| tc.get("rawInput").or_else(|| tc.get("args")))
                    .cloned()
                    .map(|mut value| {
                        cap_json_strings(&mut value);
                        value
                    });

                let tool_key = tool_name.clone().unwrap_or_else(|| title.clone());

                if is_captain_perm
                    && crate::captain::should_guardrail_block_captain_tool_call(
                        parsed.tool_call.as_ref(),
                        kind.as_deref(),
                        tool_name.as_deref(),
                        &title,
                    )
                {
                    let msg = crate::captain::CAPTAIN_TOOL_GUARDRAIL_MESSAGE;
                    emit_console(
                        sink_perm.as_ref(),
                        Some(&console_logs_perm),
                        &session_id_perm,
                        "warn",
                        Some(tool_key.clone()),
                        format!("Blocked {} in Captain session: {}", tool_key, msg),
                    );
                    emit_acp_log(
                        sink_perm.as_ref(),
                        Some(&acp_logs_perm),
                        AcpLogEvent {
                            session_id: session_id_perm.clone(),
                            timestamp: Utc::now().to_rfc3339(),
                            direction: "in".to_string(),
                            summary: format!("Captain guardrail blocked {}", tool_key),
                            raw: serde_json::json!({
                                "tool": tool_key,
                                "kind": kind,
                                "title": title,
                                "reason": msg,
                            })
                            .to_string(),
                        },
                    );
                    if let Some(turn_kind) = captain_turn_kind_perm {
                        crate::captain::emit_captain_trace(
                            sink_perm.as_ref(),
                            &captain_manager_perm,
                            crate::captain::CaptainInternalTraceEvent {
                                session_id: session_id_perm.clone(),
                                turn_id: captain_turn_id_perm.clone(),
                                turn_kind,
                                trace_type: "tool_guardrail_blocked".to_string(),
                                summary: format!(
                                    "Blocked {} in Captain mode (delegate instead)",
                                    tool_key
                                ),
                                payload: serde_json::json!({
                                    "tool": tool_key,
                                    "kind": kind,
                                    "title": title,
                                    "message": msg,
                                }),
                                timestamp: Utc::now().to_rfc3339(),
                            },
                        );
                    }
                    return Ok(crate::captain::build_captain_guardrail_reject_response(
                        &parsed.options,
                    ));
                }

                let mut auto_reason: Option<&'static str> = None;
                let mut deny_reason: Option<&'static str> = None;
                let headless_policy_active = session_headless_policies
                    .lock()
                    .await
                    .get(&session_id_perm)
                    .cloned();
                if let Some(ref headless_policy) = headless_policy_active {
                    if headless_policy.allows(kind.as_deref(), &tool_key) {
                        auto_reason = Some(match headless_policy {
                            HeadlessPermissionPolicy::AllowAll => "automation policy (allow-all)",
                            HeadlessPermissionPolicy::ReadOnly => "automation policy (read-only)",
                            HeadlessPermissionPolicy::AllowTools(_) => {
                                "automation policy (allow-tools)"
                            }
                            HeadlessPermissionPolicy::DenyAll => "automation policy (deny-all)",
                        });
                    } else {
                        deny_reason = Some(match headless_policy {
                            HeadlessPermissionPolicy::ReadOnly => "automation policy (read-only)",
                            HeadlessPermissionPolicy::DenyAll => "automation policy (deny-all)",
                            HeadlessPermissionPolicy::AllowTools(_) => {
                                "automation policy (allow-tools)"
                            }
                            HeadlessPermissionPolicy::AllowAll => "automation policy (allow-all)",
                        });
                    }
                }
                if headless_policy_active.is_none()
                    && is_captain_perm
                    && crate::captain::should_auto_approve_captain_helix_mcp_tool(
                        parsed.tool_call.as_ref(),
                        tool_name.as_deref(),
                        &title,
                    )
                {
                    auto_reason = Some("Captain internal Helix MCP tool");
                }
                let planning_ask_user_auto = is_planning_perm
                    && crate::captain::should_auto_approve_planning_ask_user_tool_call(
                        parsed.tool_call.as_ref(),
                        kind.as_deref(),
                        tool_name.as_deref(),
                        &title,
                    );
                if headless_policy_active.is_none() && auto_reason.is_none() {
                    if let Some(ref pid) = project_id_perm {
                        if let Ok(Some((policy,))) = query_as::<_, (String,)>(
                            "SELECT permission_policy FROM projects WHERE id = ?",
                        )
                        .bind(pid)
                        .fetch_optional(&db_pool)
                        .await
                        {
                            match policy.as_str() {
                                "allow_all" => {
                                    auto_reason = Some("project policy (allow_all)");
                                }
                                "deny_all" => {
                                    deny_reason = Some("project policy (deny_all)");
                                }
                                "read_only" => {
                                    if is_read_only_tool(kind.as_deref(), &tool_key)
                                        || planning_ask_user_auto
                                    {
                                        auto_reason = Some("project policy (read_only)");
                                    } else {
                                        deny_reason = Some("project policy (read_only)");
                                    }
                                }
                                _ => {}
                            }
                        }
                    } else if get_quick_chat_permission_policy(&db_pool).await == "allow_all" {
                        auto_reason = Some("quick chat policy (allow_all)");
                    }
                }
                if headless_policy_active.is_none() && auto_reason.is_none() && deny_reason.is_none() {
                    if let Some(conn_policy) =
                        crate::connectors::get_connector_policy_for_session(&db_pool, &session_id_perm)
                            .await
                    {
                        match conn_policy.as_str() {
                            "allow-all" | "allow_all" | "auto-approve" | "auto_approve" => {
                                auto_reason = Some("connector policy (allow-all)");
                            }
                            "deny-all" | "deny_all" => {
                                deny_reason = Some("connector policy (deny-all)");
                            }
                            "safe" => {
                                if is_read_only_tool(kind.as_deref(), &tool_key)
                                    || planning_ask_user_auto
                                {
                                    auto_reason = Some("connector policy (safe read-only)");
                                }
                            }
                            _ => {}
                        }
                    }
                }
                // Planning structured-question auto-approval runs only after
                // project/connector policies, so explicit deny_all policies
                // keep precedence.
                if headless_policy_active.is_none()
                    && auto_reason.is_none()
                    && deny_reason.is_none()
                    && planning_ask_user_auto
                {
                    auto_reason = Some("Planning structured question tool");
                }
                if let Some(reason) = deny_reason {
                    emit_console(
                        sink_perm.as_ref(),
                        Some(&console_logs_perm),
                        &session_id_perm,
                        "warn",
                        Some(tool_key.clone()),
                        format!("Auto-denied {} ({})", tool_key, reason),
                    );
                    if let Some(reject_opt_id) = pick_reject_option_id(&parsed.options) {
                        return Ok(serde_json::json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": reject_opt_id
                            }
                        }));
                    }
                    return Ok(serde_json::json!({
                        "outcome": {
                            "outcome": "cancelled"
                        }
                    }));
                }
                if headless_policy_active.is_none()
                    && auto_reason.is_none()
                    && session_allow_all.lock().await.contains(&session_id_perm)
                {
                    auto_reason = Some("session (allow all)");
                }
                if headless_policy_active.is_none() && auto_reason.is_none() {
                    let tools = session_allowed_tools.lock().await;
                    if tools
                        .get(&session_id_perm)
                        .map(|s| s.contains(&tool_key))
                        .unwrap_or(false)
                    {
                        auto_reason = Some("session rule");
                    }
                }
                if headless_policy_active.is_none() && auto_reason.is_none() {
                    if let Some(ref pid) = project_id_perm {
                        if let Ok(Some(_)) = query_as::<_, (String,)>(
                            "SELECT id FROM permission_rules WHERE scope = 'project' AND project_id = ? AND (tool_name = ? OR tool_name = '*') LIMIT 1",
                        )
                        .bind(pid)
                        .bind(&tool_key)
                        .fetch_optional(&db_pool)
                        .await
                        {
                            auto_reason = Some("project rule");
                        }
                    }
                }
                if headless_policy_active.is_none() && auto_reason.is_none() {
                    if let Ok(Some(_)) = query_as::<_, (String,)>(
                        "SELECT id FROM permission_rules WHERE scope = 'global' AND (tool_name = ? OR tool_name = '*') LIMIT 1",
                    )
                    .bind(&tool_key)
                    .fetch_optional(&db_pool)
                    .await
                    {
                        auto_reason = Some("global rule");
                    }
                }

                if let Some(reason) = auto_reason {
                    if let Some(allow_opt_id) = pick_allow_option_id(&parsed.options) {
                        emit_acp_log(
                            sink_perm.as_ref(),
                            Some(&acp_logs_perm),
                            AcpLogEvent {
                                session_id: session_id_perm.clone(),
                                timestamp: Utc::now().to_rfc3339(),
                                direction: "in".to_string(),
                                summary: format!("Auto-approved {} via {}", tool_key, reason),
                                raw: serde_json::json!({
                                    "tool": tool_key,
                                    "reason": reason,
                                    "optionId": allow_opt_id,
                                })
                                .to_string(),
                            },
                        );
                        emit_console(
                            sink_perm.as_ref(),
                            Some(&console_logs_perm),
                            &session_id_perm,
                            "info",
                            Some(tool_key.clone()),
                            format!("Auto-approved {} ({})", tool_key, reason),
                        );
                        if let Some(tc) = parsed.tool_call.as_ref() {
                            let tc_id = tc
                                .get("toolCallId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let locs = crate::acp::protocol::extract_tool_locations(tc);
                            if let Ok(mut tracker) = turn_mutation_tracker_perm.lock() {
                                tracker.record_tool_call(
                                    tc_id,
                                    kind.as_deref(),
                                    tool_name.as_deref(),
                                    &title,
                                    &locs,
                                );
                            }
                        }
                        return Ok(serde_json::json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": allow_opt_id
                            }
                        }));
                    } else if headless_policy_active.is_some() {
                        // Never hang waiting for manual permission clicks on a headless session
                        // if the agent omitted allow options.
                        return Ok(serde_json::json!({
                            "outcome": {
                                "outcome": "cancelled"
                            }
                        }));
                    }
                }

                let reject_opt_id = pick_reject_option_id(&parsed.options);
                let tool_call_meta_for_tracker = parsed.tool_call.clone();
                let request_id = Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel();
                let event = PermissionRequestEvent {
                    request_id: request_id.clone(),
                    session_id: session_id_perm.clone(),
                    title: title.clone(),
                    tool_name: tool_name.clone(),
                    kind,
                    raw_input,
                    options: parsed.options,
                };
                let mut event_payload = serde_json::to_value(&event).unwrap_or(Value::Null);
                cap_pending_permission_payload(&mut event_payload);
                let mut parent_session_id_for_wake: Option<String> = None;
                if let Some(crate::teamwork::TeamworkSessionBinding::Worker {
                    run_id,
                    task_key,
                    role,
                    parent_session_id,
                    ..
                }) = teamwork_bindings.lock().await.get(&session_id_perm).cloned()
                {
                    parent_session_id_for_wake = Some(parent_session_id.clone());
                    if let Some(obj) = event_payload.as_object_mut() {
                        obj.insert("parentSessionId".to_string(), Value::String(parent_session_id));
                        obj.insert("teamworkRunId".to_string(), Value::String(run_id));
                        obj.insert("taskKey".to_string(), Value::String(task_key));
                        obj.insert("workerRole".to_string(), Value::String(role));
                    }
                } else if let Some(meta) = crate::captain::enrich_child_permission_payload(
                    &db_pool,
                    &session_id_perm,
                    &mut event_payload,
                )
                .await
                {
                    parent_session_id_for_wake = Some(meta.captain_session_id.clone());
                    crate::captain::emit_captain_child_event(
                        sink_perm.as_ref(),
                        crate::captain::CaptainChildEventPayload {
                            captain_session_id: meta.captain_session_id,
                            child_session_id: meta.child_session_id,
                            child_title: meta.child_title,
                            project_id: meta.project_id,
                            project_name: meta.project_name,
                            worktree_branch: meta.worktree_branch,
                            event_kind: "permission_requested".to_string(),
                            summary: Some(title.clone()),
                            timestamp: Utc::now().to_rfc3339(),
                        },
                    );
                }

                pending_perms.lock().await.insert(
                    request_id.clone(),
                    PendingPermission {
                        session_id: session_id_perm.clone(),
                        project_id: project_id_perm.clone(),
                        tool_name: tool_key,
                        event_payload: event_payload.clone(),
                        created_at: Utc::now(),
                        tx,
                    },
                );

                let _ = crate::notifications::auto_wake_snoozed_session_on_permission(
                    &db_pool,
                    sink_perm.as_ref(),
                    &session_id_perm,
                    parent_session_id_for_wake.as_deref(),
                )
                .await;
                crate::notifications::emit_inbox_updated(
                    sink_perm.as_ref(),
                    "permission_requested",
                    project_id_perm.as_deref(),
                    Some(&session_id_perm),
                );

                emit_console(
                    sink_perm.as_ref(),
                    Some(&console_logs_perm),
                    &session_id_perm,
                    "info",
                    tool_name,
                    format!("Permission requested: {}", title),
                );
                if let Some(s) = &sink_perm {
                    s.emit("acp-permission-request", event_payload);
                }

                let outcome = match rx.await {
                    Ok(Some(option_id)) => {
                        let is_rejected = reject_opt_id
                            .as_deref()
                            .map(|rej| rej == option_id)
                            .unwrap_or(false);
                        if !is_rejected {
                            if let Some(tc) = tool_call_meta_for_tracker.as_ref() {
                                let tc_id = tc
                                    .get("toolCallId")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let tc_kind = tc.get("kind").and_then(|v| v.as_str());
                                let tc_name = tc.get("name").and_then(|v| v.as_str());
                                let tc_title = tc
                                    .get("title")
                                    .and_then(|v| v.as_str())
                                    .or(tc_name)
                                    .unwrap_or("");
                                let locs = crate::acp::protocol::extract_tool_locations(tc);
                                if let Ok(mut tracker) = turn_mutation_tracker_perm.lock() {
                                    tracker.record_tool_call(tc_id, tc_kind, tc_name, tc_title, &locs);
                                }
                            }
                        }
                        serde_json::json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": option_id
                            }
                        })
                    }
                    _ => serde_json::json!({
                        "outcome": {
                            "outcome": "cancelled"
                        }
                    }),
                };

                pending_perms.lock().await.remove(&request_id);
                Ok(outcome)
            } else if method == "terminal/create" {
                if let Ok(mut tracker) = turn_mutation_tracker_perm.lock() {
                    tracker.record_broad_mutation();
                }
                let command = params
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or((-32602, "Missing command for terminal/create".to_string()))?
                    .to_string();
                let args: Vec<String> = params
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let env: Vec<(String, String)> = params
                    .get("env")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| {
                                let name = item.get("name")?.as_str()?.to_string();
                                let value = item.get("value")?.as_str()?.to_string();
                                Some((name, value))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = params
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or(Some(default_cwd));
                let output_byte_limit = params
                    .get("outputByteLimit")
                    .and_then(|v| v.as_u64())
                    .map(|v| v as usize);

                let term_cfg = crate::terminal::load_terminal_config(&db_pool).await;
                let shells = crate::terminal::detect_available_shells();
                let preferred = crate::terminal::resolve_preferred_shell(&term_cfg, &shells);

                let tid = terminal_manager
                    .create(command, args, env, cwd, output_byte_limit, preferred)
                    .map_err(|e| (-32000, e))?;
                Ok(serde_json::json!({ "terminalId": tid }))
            } else if method == "terminal/output" {
                let tid = params
                    .get("terminalId")
                    .and_then(|v| v.as_str())
                    .ok_or((-32602, "Missing terminalId".to_string()))?;
                let out = terminal_manager.output(tid).map_err(|e| (-32602, e))?;
                serde_json::to_value(out).map_err(|e| (-32603, e.to_string()))
            } else if method == "terminal/wait_for_exit" {
                let tid = params
                    .get("terminalId")
                    .and_then(|v| v.as_str())
                    .ok_or((-32602, "Missing terminalId".to_string()))?;
                let status = terminal_manager
                    .wait_for_exit(tid)
                    .await
                    .map_err(|e| (-32602, e))?;
                serde_json::to_value(status).map_err(|e| (-32603, e.to_string()))
            } else if method == "terminal/kill" {
                let tid = params
                    .get("terminalId")
                    .and_then(|v| v.as_str())
                    .ok_or((-32602, "Missing terminalId".to_string()))?;
                terminal_manager.kill(tid).await.map_err(|e| (-32602, e))?;
                Ok(serde_json::json!({}))
            } else if method == "terminal/release" {
                let tid = params
                    .get("terminalId")
                    .and_then(|v| v.as_str())
                    .ok_or((-32602, "Missing terminalId".to_string()))?;
                terminal_manager
                    .release(tid)
                    .await
                    .map_err(|e| (-32602, e))?;
                Ok(serde_json::json!({}))
            } else if method == "fs/write_text_file" {
                if let Ok(mut tracker) = turn_mutation_tracker_perm.lock() {
                    let path = params.get("path").and_then(|v| v.as_str());
                    tracker.record_fs_write(path);
                }
                emit_acp_log(
                    sink_perm.as_ref(),
                    Some(&acp_logs_perm),
                    AcpLogEvent {
                        session_id: session_id_perm,
                        timestamp: Utc::now().to_rfc3339(),
                        direction: "error".to_string(),
                        summary: format!("Unsupported client method: {}", method),
                        raw: params.to_string(),
                    },
                );
                Err((-32601, format!("Client method '{}' not supported", method)))
            } else {
                emit_acp_log(
                    sink_perm.as_ref(),
                    Some(&acp_logs_perm),
                    AcpLogEvent {
                        session_id: session_id_perm,
                        timestamp: Utc::now().to_rfc3339(),
                        direction: "error".to_string(),
                        summary: format!("Unsupported client method: {}", method),
                        raw: params.to_string(),
                    },
                );
                Err((-32601, format!("Client method '{}' not supported", method)))
            }
        })
    });

    let logged_commands = Arc::new(StdMutex::new(HashSet::<String>::new()));
    let had_default_title = is_default_session_title(&session.title);
    let provisional_title: Option<String> = if had_default_title {
        let prov = shorten_session_title(&original_content);
        if !prov.is_empty() && !is_default_session_title(&prov) {
            if let Ok(updated) = update_session_title(db, session_id.clone(), prov.clone()).await {
                emit_event(sink.as_ref(), "session-updated", updated);
            }
            Some(prov)
        } else {
            None
        }
    } else {
        None
    };
    let acp_title = Arc::new(StdMutex::new(None::<String>));
    let acp_title_cb = acp_title.clone();
    let db_title_cb = db.clone();
    let provisional_title_cb = provisional_title.clone();
    let turn_done_title_tx = if had_default_title {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
        let db_bg = db.clone();
        let sink_bg = sink.clone();
        let secret_store_bg = acp_manager.secret_store.clone();
        let session_id_bg = session_id.clone();
        let agent_id_bg = session.agent_connection_id.clone();
        let working_dir_bg = if cached.working_dir.trim().is_empty() {
            None
        } else {
            Some(cached.working_dir.clone())
        };
        let prompt_bg = original_content.clone();
        let acp_title_bg = acp_title.clone();
        let provisional_bg = provisional_title.clone();
        tokio::spawn(async move {
            let reply_snippet = tokio::select! {
                res = rx => res.ok().flatten(),
                _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => None,
            };
            if acp_title_bg
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .is_some()
            {
                return;
            }
            let current_title = match get_session(&db_bg, session_id_bg.clone()).await {
                Ok(s) => s.title,
                Err(_) => return,
            };
            if !can_auto_update_session_title(&current_title, provisional_bg.as_deref()) {
                return;
            }
            let title_prompt = build_title_generation_prompt(
                &prompt_bg,
                reply_snippet.as_deref().unwrap_or(""),
            );
            if let Ok((generated_raw, _)) = run_ephemeral_acp_prompt(
                &db_bg,
                secret_store_bg.as_ref(),
                agent_id_bg,
                working_dir_bg,
                title_prompt,
                std::time::Duration::from_secs(20),
            )
            .await
            {
                let generated = sanitize_generated_title(&generated_raw);
                if generated.is_empty() || is_default_session_title(&generated) {
                    return;
                }
                if acp_title_bg
                    .lock()
                    .ok()
                    .and_then(|g| g.clone())
                    .is_some()
                {
                    return;
                }
                if let Ok(latest) = get_session(&db_bg, session_id_bg.clone()).await {
                    if can_auto_update_session_title(&latest.title, provisional_bg.as_deref()) {
                        if let Ok(updated) =
                            update_session_title(&db_bg, session_id_bg.clone(), generated).await
                        {
                            emit_event(sink_bg.as_ref(), "session-updated", updated);
                        }
                    }
                }
            }
        });
        Some(tx)
    } else {
        None
    };
    let latest_config_options = Arc::new(StdMutex::new(None::<Vec<SessionConfigOption>>));
    let latest_config_options_cb = latest_config_options.clone();
    let turn_started = std::time::Instant::now();
    let metric_tracker = Arc::new(StdMutex::new(TurnMetricTracker::default()));
    let metric_tracker_cb = metric_tracker.clone();
    let turn_error_messages = Arc::new(StdMutex::new(Vec::<String>::new()));
    let turn_error_messages_cb = turn_error_messages.clone();
    emit_console(
        sink.as_ref(),
        Some(&acp_manager.session_console_logs),
        &session_id,
        "info",
        None,
        "Prompt sent",
    );

    let hydrated_attachments =
        hydrate_prompt_attachments(db, &acp_manager.attachment_store, attachments).await;
    let uploads_root = std::env::temp_dir().join("helix-uploads");
    let prompt_blocks = build_prompt_blocks_for_attachments(
        &session_id,
        full_content,
        hydrated_attachments,
        PromptAttachmentCapabilities {
            supports_images: cached.supports_images,
            supports_audio: cached.supports_audio,
            supports_embedded_context: cached.supports_embedded_context,
        },
        &uploads_root,
    );

    let pre_snapshot = snapshot_workspace(&cached.working_dir);

    // Capture automatic per-turn git worktree checkpoint before agent mutates the worktree
    if let Some(wt_path) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let checkpoints_enabled = crate::ui_preferences::get_ui_preferences(db)
            .await
            .settings
            .worktree_checkpoints_enabled;
        if checkpoints_enabled {
            let latest_user_msg_id: Option<String> = query_as::<_, (String,)>(
                "SELECT id FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1",
            )
            .bind(&session_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .map(|(mid,)| mid);

            match crate::worktree::create_and_store_checkpoint(
                db,
                sink.as_ref(),
                &session_id,
                None,
                latest_user_msg_id,
                wt_path,
                &original_content,
            )
            .await
            {
                Ok(cp) => {
                    emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session_id,
                        "info",
                        Some("worktree:checkpoint".to_string()),
                        format!("Captured turn checkpoint ({})", cp.git_ref),
                    );
                }
                Err(err) => {
                    emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session_id,
                        "stderr",
                        Some("worktree:checkpoint".to_string()),
                        format!("Skipped turn checkpoint: {}", err),
                    );
                }
            }
        }
    }

    let initial_model_opt = cached
        .config_options
        .iter()
        .find(|o| is_model_config_option(o))
        .cloned();
    let model_config_id = initial_model_opt
        .as_ref()
        .map(|o| o.id.clone())
        .unwrap_or_else(|| "model".to_string());
    let mut current_model = initial_model_opt
        .as_ref()
        .map(|o| o.current_value.clone())
        .or_else(|| session.active_model.clone())
        .or_else(|| session.resolved_model.clone());
    let primary_model = session
        .original_model
        .clone()
        .or_else(|| current_model.clone());
    let mut attempted_models: HashSet<String> = HashSet::new();
    if let Some(ref m) = current_model {
        if !m.trim().is_empty() {
            attempted_models.insert(m.clone());
        }
    }
    let mut fallback_failures: Vec<(String, String)> = Vec::new();
    let mut current_prompt_blocks = prompt_blocks;
    let mut active_fallback_retry = false;

    let prompt_result = loop {
        let root_acp_session_id = cached.acp_session_id.clone();
        let sink_cb = sink_cb.clone();
        let session_id_cb = session_id_cb.clone();
        let assistant_content_cb = assistant_content_cb.clone();
        let streaming_thought_cb = streaming_thought_cb.clone();
        let turn_tool_calls_cb = turn_tool_calls_cb.clone();
        let suppressed_planning_ask_call_ids_cb = suppressed_planning_ask_call_ids_cb.clone();
        let turn_mutation_tracker_cb = turn_mutation_tracker_cb.clone();
        let turn_plan_cb = turn_plan_cb.clone();
        let turn_subagents_cb = turn_subagents_cb.clone();
        let subagent_delta_throttle_cb = subagent_delta_throttle_cb.clone();
        let turn_compactions_cb = turn_compactions_cb.clone();
        let turn_compacted_cb = turn_compacted_cb.clone();
        let logged_commands = logged_commands.clone();
        let acp_title_cb = acp_title_cb.clone();
        let db_title_cb = db_title_cb.clone();
        let provisional_title_cb = provisional_title_cb.clone();
        let latest_config_options_cb = latest_config_options_cb.clone();
        let metric_tracker_cb = metric_tracker_cb.clone();
        let turn_error_messages_cb = turn_error_messages_cb.clone();
        let console_logs_cb = console_logs_cb.clone();
        let captain_manager_cb = captain_manager_cb.clone();
        let captain_turn_id_cb = captain_turn_id_cb.clone();

        let attempt_res = cached
            .client
            .prompt_blocks_streaming_with_envelope_handlers(
                cached.acp_session_id.clone(),
                current_prompt_blocks.clone(),
                move |envelope| {
                let is_child_session = envelope
                    .session_id
                    .as_deref()
                    .is_some_and(|sid| sid != root_acp_session_id);
                if is_child_session {
                    let child_sid = envelope.session_id.as_deref().unwrap_or("");
                    match envelope.update {
                        SessionUpdate::SubagentUpdate {
                            session_id,
                            parent_session_id,
                            title,
                            description,
                            cwd,
                            state,
                            output,
                        } => {
                            if let Ok(mut tracker) = turn_mutation_tracker_cb.lock() {
                                tracker.record_broad_mutation();
                            }
                            if let Ok(mut list) = turn_subagents_cb.lock() {
                                let subagent = apply_subagent_update(
                                    &mut list,
                                    &session_id,
                                    parent_session_id.or_else(|| Some(child_sid.to_string())),
                                    title,
                                    description,
                                    cwd,
                                    state,
                                    output,
                                );
                                if let Ok(mut throttle) = subagent_delta_throttle_cb.lock() {
                                    throttle.mark_flushed(&session_id, std::time::Instant::now());
                                }
                                emit_event(
                                    sink_cb.as_ref(),
                                    "prompt-update",
                                    PromptUpdateEvent {
                                        session_id: session_id_cb.clone(),
                                        update: PromptUpdate::SubagentUpdate { subagent },
                                    },
                                );
                            }
                        }
                        SessionUpdate::SessionMessage {
                            sender_session_id,
                            recipient_session_id,
                            text,
                            ..
                        } => {
                            let is_delegation = !text.trim().is_empty()
                                && sender_session_id.as_deref() != Some(child_sid)
                                && (recipient_session_id.is_none()
                                    || recipient_session_id.as_deref() == Some(child_sid));
                            if is_delegation {
                                if let Ok(mut list) = turn_subagents_cb.lock() {
                                    let subagent = apply_subagent_prompt(
                                        &mut list,
                                        child_sid,
                                        sender_session_id,
                                        text,
                                    );
                                    emit_event(
                                        sink_cb.as_ref(),
                                        "prompt-update",
                                        PromptUpdateEvent {
                                            session_id: session_id_cb.clone(),
                                            update: PromptUpdate::SubagentUpdate { subagent },
                                        },
                                    );
                                }
                            }
                        }
                        SessionUpdate::TextDelta { delta } => {
                            if !delta.is_empty() {
                                let maybe_snapshot = if let (Ok(mut list), Ok(mut throttle)) = (
                                    turn_subagents_cb.lock(),
                                    subagent_delta_throttle_cb.lock(),
                                ) {
                                    throttle.append_and_maybe_snapshot(
                                        &mut list,
                                        child_sid,
                                        &delta,
                                        std::time::Instant::now(),
                                    )
                                } else {
                                    None
                                };
                                if let Some(subagent) = maybe_snapshot {
                                    emit_event(
                                        sink_cb.as_ref(),
                                        "prompt-update",
                                        PromptUpdateEvent {
                                            session_id: session_id_cb.clone(),
                                            update: PromptUpdate::SubagentUpdate { subagent },
                                        },
                                    );
                                }
                            }
                        }
                        SessionUpdate::ToolCall {
                            tool_call_id,
                            title,
                            name,
                            kind,
                            locations,
                            ..
                        } => {
                            if let Ok(mut tracker) = turn_mutation_tracker_cb.lock() {
                                tracker.record_tool_call(
                                    &tool_call_id,
                                    kind.as_deref(),
                                    name.as_deref(),
                                    &title,
                                    &locations,
                                );
                            }
                        }
                        _ => {}
                    }
                    return;
                }

                match envelope.update {
                SessionUpdate::TextDelta { delta } => {
                    if !delta.is_empty() {
                        if let Ok(mut tr) = metric_tracker_cb.lock() {
                            tr.record_first_token(turn_started.elapsed().as_millis() as i64);
                        }
                        if let Ok(mut buf) = assistant_content_cb.lock() {
                            buf.push_str(&delta);
                        }
                        if let Some(turn_kind) = captain_turn_kind_cb {
                            crate::captain::emit_captain_trace(
                                sink_cb.as_ref(),
                                &captain_manager_cb,
                                crate::captain::CaptainInternalTraceEvent {
                                    session_id: session_id_cb.clone(),
                                    turn_id: captain_turn_id_cb.clone(),
                                    turn_kind,
                                    trace_type: "text_delta".to_string(),
                                    summary: delta.chars().take(120).collect(),
                                    payload: serde_json::json!({ "delta": delta }),
                                    timestamp: Utc::now().to_rfc3339(),
                                },
                            );
                        } else {
                            emit_event(
                                sink_cb.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id_cb.clone(),
                                    update: PromptUpdate::Delta { delta },
                                },
                            );
                        }
                    }
                }
                SessionUpdate::UserTextDelta { .. } => {}
                SessionUpdate::ThoughtDelta { delta } => {
                    if !delta.is_empty() {
                        if let Ok(mut tr) = metric_tracker_cb.lock() {
                            tr.record_first_token(turn_started.elapsed().as_millis() as i64);
                        }
                        if let Ok(mut thought_buf) = streaming_thought_cb.lock() {
                            thought_buf.push_str(&delta);
                        }
                        if let Some(turn_kind) = captain_turn_kind_cb {
                            crate::captain::emit_captain_trace(
                                sink_cb.as_ref(),
                                &captain_manager_cb,
                                crate::captain::CaptainInternalTraceEvent {
                                    session_id: session_id_cb.clone(),
                                    turn_id: captain_turn_id_cb.clone(),
                                    turn_kind,
                                    trace_type: "thought_delta".to_string(),
                                    summary: delta.chars().take(120).collect(),
                                    payload: serde_json::json!({ "delta": delta }),
                                    timestamp: Utc::now().to_rfc3339(),
                                },
                            );
                        } else {
                            emit_event(
                                sink_cb.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id_cb.clone(),
                                    update: PromptUpdate::ThoughtDelta {
                                        delta: delta.clone(),
                                    },
                                },
                            );
                        }
                        emit_console(
                            sink_cb.as_ref(),
                            Some(&console_logs_cb),
                            &session_id_cb,
                            "thought",
                            None,
                            delta,
                        );
                    }
                }
                SessionUpdate::AvailableCommands { commands } => {
                    emit_event(
                        sink_cb.as_ref(),
                        "prompt-update",
                        PromptUpdateEvent {
                            session_id: session_id_cb.clone(),
                            update: PromptUpdate::AvailableCommands { commands },
                        },
                    );
                }
                SessionUpdate::ConfigOptions { config_options } => {
                    if let Ok(mut slot) = latest_config_options_cb.lock() {
                        *slot = Some(config_options.clone());
                    }
                    emit_event(
                        sink_cb.as_ref(),
                        "prompt-update",
                        PromptUpdateEvent {
                            session_id: session_id_cb.clone(),
                            update: PromptUpdate::ConfigOptions { config_options },
                        },
                    );
                }
                SessionUpdate::SessionInfo { title: Some(t) } => {
                    let clean = sanitize_generated_title(&t);
                    if !clean.is_empty() && !is_default_session_title(&clean) {
                        if let Ok(mut slot) = acp_title_cb.lock() {
                            *slot = Some(clean.clone());
                        }
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::SessionInfo {
                                    title: clean.clone(),
                                },
                            },
                        );
                        if had_default_title {
                            let db_mid = db_title_cb.clone();
                            let sink_mid = sink_cb.clone();
                            let sid_mid = session_id_cb.clone();
                            let prov_mid = provisional_title_cb.clone();
                            tokio::spawn(async move {
                                if let Ok(current) = get_session(&db_mid, sid_mid.clone()).await {
                                    if can_auto_update_session_title(
                                        &current.title,
                                        prov_mid.as_deref(),
                                    ) {
                                        if let Ok(updated) =
                                            update_session_title(&db_mid, sid_mid, clean).await
                                        {
                                            emit_event(
                                                sink_mid.as_ref(),
                                                "session-updated",
                                                updated,
                                            );
                                        }
                                    }
                                }
                            });
                        }
                    }
                }
                SessionUpdate::ToolCall {
                    tool_call_id,
                    title,
                    name,
                    status,
                    kind,
                    command,
                    output,
                    locations,
                } => {
                    let skip_as_planning_ask_tool = if is_planning_cb {
                        let already_suppressed = suppressed_planning_ask_call_ids_cb
                            .lock()
                            .map(|ids| ids.contains(&tool_call_id))
                            .unwrap_or(false);
                        if already_suppressed {
                            true
                        } else {
                            let matched = !crate::captain::is_mutating_tool_kind(kind.as_deref())
                                && crate::captain::is_planning_ask_user_tool_call(
                                    None,
                                    name.as_deref(),
                                    &title,
                                );
                            if matched {
                                if let Ok(mut ids) = suppressed_planning_ask_call_ids_cb.lock() {
                                    ids.insert(tool_call_id.clone());
                                }
                            }
                            matched
                        }
                    } else {
                        false
                    };
                    if let Ok(mut tracker) = turn_mutation_tracker_cb.lock() {
                        tracker.record_tool_call(
                            &tool_call_id,
                            kind.as_deref(),
                            name.as_deref(),
                            &title,
                            &locations,
                        );
                    }
                    let mut effective_status = if status.trim().is_empty() {
                        "pending".to_string()
                    } else {
                        status.clone()
                    };
                    if let Ok(mut calls) = turn_tool_calls_cb.lock() {
                        if skip_as_planning_ask_tool {
                            // The synthetic ask_question message is persisted by handle_planning_ask_user.
                        } else if let Some(existing) =
                            calls.iter_mut().find(|c| c.tool_call_id == tool_call_id)
                        {
                            if title != "Tool call" || existing.title.is_empty() {
                                existing.title = title.clone();
                            }
                            if name.is_some() {
                                existing.name = name.clone();
                            }
                            if !status.trim().is_empty()
                                && !(is_terminal_tool_or_subagent_status(&existing.status)
                                    && is_non_terminal_tool_or_subagent_status(&status))
                            {
                                existing.status = status.clone();
                            }
                            effective_status = existing.status.clone();
                            if kind.is_some() {
                                existing.kind = kind.clone();
                            }
                            if command.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                                existing.command = command.clone();
                            }
                            if output.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                                existing.output = output.clone();
                            }
                        } else {
                            calls.push(PersistedToolCall {
                                tool_call_id: tool_call_id.clone(),
                                title: title.clone(),
                                name: name.clone(),
                                status: effective_status.clone(),
                                kind: kind.clone(),
                                command: command.clone(),
                                output: output.clone(),
                                pruned: None,
                            });
                        }
                    }
                    let status_lower = effective_status.to_lowercase();
                    if let Ok(mut tr) = metric_tracker_cb.lock() {
                        tr.record_tool_call(
                            &tool_call_id,
                            &status_lower,
                            turn_started.elapsed().as_millis() as i64,
                        );
                    }
                    let should_log = logged_commands
                        .lock()
                        .map(|mut set| set.insert(tool_call_id.clone()))
                        .unwrap_or(false);
                    if should_log {
                        let line = match &command {
                            Some(cmd) => format!("$ {}", cmd),
                            None => match &name {
                                Some(n) if n != &title => format!("{}: {}", n, title),
                                _ => title.clone(),
                            },
                        };
                        emit_console(
                            sink_cb.as_ref(),
                            Some(&console_logs_cb),
                            &session_id_cb,
                            "command",
                            name.clone().or_else(|| Some(title.clone())),
                            line,
                        );
                    }
                    if let Some(out) = &output {
                        if !out.trim().is_empty() {
                            emit_console(
                                sink_cb.as_ref(),
                                Some(&console_logs_cb),
                                &session_id_cb,
                                "stdout",
                                Some(title.clone()),
                                out.clone(),
                            );
                        }
                    } else if effective_status == "completed" || effective_status == "failed" {
                        emit_console(
                            sink_cb.as_ref(),
                            Some(&console_logs_cb),
                            &session_id_cb,
                            "info",
                            name.clone(),
                            format!("{} ({})", title, effective_status),
                        );
                    }
                    if let Some(turn_kind) = captain_turn_kind_cb {
                        let tool_label = name.as_deref().unwrap_or(&title);
                        if tool_label.contains("app_create_session")
                            || tool_label.contains("app_send_prompt")
                        {
                            let active_children =
                                captain_manager_cb.active_child_count(&session_id_cb);
                            let st = captain_manager_cb.set_status(
                                &session_id_cb,
                                crate::captain::CaptainState::Delegating,
                                "Delegating workstreams…".to_string(),
                                active_children,
                            );
                            crate::captain::emit_captain_status(sink_cb.as_ref(), st);
                        }
                        crate::captain::emit_captain_trace(
                            sink_cb.as_ref(),
                            &captain_manager_cb,
                            crate::captain::CaptainInternalTraceEvent {
                                session_id: session_id_cb.clone(),
                                turn_id: captain_turn_id_cb.clone(),
                                turn_kind,
                                trace_type: "tool_call".to_string(),
                                summary: format!("{} ({})", tool_label, effective_status),
                                payload: serde_json::json!({
                                    "toolCallId": tool_call_id,
                                    "title": title,
                                    "name": name,
                                    "status": effective_status,
                                    "kind": kind,
                                    "command": command,
                                    "output": output,
                                }),
                                timestamp: Utc::now().to_rfc3339(),
                            },
                        );
                    } else if !skip_as_planning_ask_tool {
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::ToolCall {
                                    tool_call_id,
                                    title,
                                    name,
                                    status: effective_status,
                                    kind,
                                    command,
                                    output,
                                },
                            },
                        );
                    }
                }
                SessionUpdate::Usage { usage } => {
                    if let Ok(mut tr) = metric_tracker_cb.lock() {
                        tr.add_usage(&usage);
                    }
                    emit_event(
                        sink_cb.as_ref(),
                        "prompt-update",
                        PromptUpdateEvent {
                            session_id: session_id_cb.clone(),
                            update: PromptUpdate::Usage { usage },
                        },
                    );
                }
                SessionUpdate::CompactionUpdate {
                    compaction_id,
                    status,
                    summary,
                    error,
                    before_tokens,
                    after_tokens,
                } => {
                    if status.eq_ignore_ascii_case("completed") {
                        turn_compacted_cb.store(true, Ordering::SeqCst);
                    }
                    let compaction = if let Ok(mut list) = turn_compactions_cb.lock() {
                        Some(apply_compaction_update(
                            &mut list,
                            compaction_id,
                            status,
                            summary,
                            error,
                            before_tokens,
                            after_tokens,
                        ))
                    } else {
                        None
                    };
                    if let Some(compaction) = compaction {
                        let log_msg = match (compaction.before_tokens, compaction.after_tokens) {
                            (Some(b), Some(a)) => format!(
                                "Context compaction {} ({} -> {} tokens)",
                                compaction.status, b, a
                            ),
                            _ => format!("Context compaction {}", compaction.status),
                        };
                        emit_console(
                            sink_cb.as_ref(),
                            Some(&console_logs_cb),
                            &session_id_cb,
                            if compaction.status.eq_ignore_ascii_case("failed") {
                                "stderr"
                            } else {
                                "info"
                            },
                            Some("compaction".to_string()),
                            log_msg,
                        );
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::CompactionUpdate { compaction },
                            },
                        );
                    }
                }
                SessionUpdate::CompactionSummaryChunk {
                    compaction_id,
                    delta,
                } => {
                    let compaction = if let Ok(mut list) = turn_compactions_cb.lock() {
                        Some(append_compaction_summary_chunk(
                            &mut list,
                            compaction_id,
                            &delta,
                        ))
                    } else {
                        None
                    };
                    if let Some(compaction) = compaction {
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::CompactionUpdate { compaction },
                            },
                        );
                    }
                }
                SessionUpdate::Plan { mut entries } => {
                    normalize_plan_entries(&mut entries);
                    let entries = if let Ok(mut guard) = turn_plan_cb.lock() {
                        let effective =
                            crate::acp::omp::apply_plan_frame(&guard, &entries, is_omp_agent);
                        *guard = effective.clone();
                        effective
                    } else {
                        entries
                    };
                    if let Some(turn_kind) = captain_turn_kind_cb {
                        crate::captain::emit_captain_trace(
                            sink_cb.as_ref(),
                            &captain_manager_cb,
                            crate::captain::CaptainInternalTraceEvent {
                                session_id: session_id_cb.clone(),
                                turn_id: captain_turn_id_cb.clone(),
                                turn_kind,
                                trace_type: "plan".to_string(),
                                summary: format!("Updated plan ({} entries)", entries.len()),
                                payload: serde_json::json!({ "entries": entries }),
                                timestamp: Utc::now().to_rfc3339(),
                            },
                        );
                    } else {
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::Plan { entries },
                            },
                        );
                    }
                }
                SessionUpdate::SubagentUpdate {
                    session_id,
                    parent_session_id,
                    title,
                    description,
                    cwd,
                    state,
                    output,
                } => {
                    if let Ok(mut tracker) = turn_mutation_tracker_cb.lock() {
                        tracker.record_broad_mutation();
                    }
                    let subagent = if let Ok(mut list) = turn_subagents_cb.lock() {
                        let is_new = !list.iter().any(|s| s.session_id == session_id);
                        let sub = apply_subagent_update(
                            &mut list,
                            &session_id,
                            parent_session_id,
                            title,
                            description,
                            cwd,
                            state,
                            output,
                        );
                        if is_new || sub.status != "running" {
                            let label = sub
                                .title
                                .as_deref()
                                .or(sub.description.as_deref())
                                .unwrap_or(&sub.session_id);
                            emit_console(
                                sink_cb.as_ref(),
                                Some(&console_logs_cb),
                                &session_id_cb,
                                if sub.status == "failed" {
                                    "stderr"
                                } else {
                                    "info"
                                },
                                Some("subagent".to_string()),
                                format!("Subagent {} ({})", label, sub.status),
                            );
                        }
                        Some(sub)
                    } else {
                        None
                    };
                    if let Some(subagent) = subagent {
                        if let Some(turn_kind) = captain_turn_kind_cb {
                            crate::captain::emit_captain_trace(
                                sink_cb.as_ref(),
                                &captain_manager_cb,
                                crate::captain::CaptainInternalTraceEvent {
                                    session_id: session_id_cb.clone(),
                                    turn_id: captain_turn_id_cb.clone(),
                                    turn_kind,
                                    trace_type: "subagent".to_string(),
                                    summary: format!(
                                        "Subagent {} ({})",
                                        subagent
                                            .title
                                            .as_deref()
                                            .unwrap_or(&subagent.session_id),
                                        subagent.status
                                    ),
                                    payload: serde_json::to_value(&subagent).unwrap_or(Value::Null),
                                    timestamp: Utc::now().to_rfc3339(),
                                },
                            );
                        } else {
                            emit_event(
                                sink_cb.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id_cb.clone(),
                                    update: PromptUpdate::SubagentUpdate { subagent },
                                },
                            );
                        }
                    }
                }
                SessionUpdate::Unknown { kind, .. } => {
                    emit_console(
                        sink_cb.as_ref(),
                        Some(&console_logs_cb),
                        &session_id_cb,
                        "info",
                        Some("acp".to_string()),
                        format!("Unhandled session/update: {}", kind),
                    );
                }
                SessionUpdate::Error { message } => {
                    if let Ok(mut errors) = turn_error_messages_cb.lock() {
                        errors.push(message.clone());
                    }
                    emit_console(
                        sink_cb.as_ref(),
                        Some(&console_logs_cb),
                        &session_id_cb,
                        "stderr",
                        None,
                        message.clone(),
                    );
                    if let Some(turn_kind) = captain_turn_kind_cb {
                        crate::captain::emit_captain_trace(
                            sink_cb.as_ref(),
                            &captain_manager_cb,
                            crate::captain::CaptainInternalTraceEvent {
                                session_id: session_id_cb.clone(),
                                turn_id: captain_turn_id_cb.clone(),
                                turn_kind,
                                trace_type: "error".to_string(),
                                summary: message.chars().take(160).collect(),
                                payload: serde_json::json!({ "message": message }),
                                timestamp: Utc::now().to_rfc3339(),
                            },
                        );
                    } else {
                        emit_event(
                            sink_cb.as_ref(),
                            "prompt-update",
                            PromptUpdateEvent {
                                session_id: session_id_cb.clone(),
                                update: PromptUpdate::Error { message },
                            },
                        );
                    }
                }
                _ => {}
                }
            },
            Some(server_req_handler.clone()),
            Some(traffic_logger.clone()),
        )
        .await;

        let mut retry_candidate: Option<(String, String)> = None;
        let mut attempt_err_info: Option<(bool, String, Option<&'static str>)> = None;

        match attempt_res {
            Ok(res) => {
                if let Some(resolved_sid) = cached.client.resolved_session_id() {
                    if resolved_sid != cached.acp_session_id {
                        let _ = query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
                            .bind(&resolved_sid)
                            .bind(&session_id)
                            .execute(db)
                            .await;
                        let mut map = acp_manager.sessions.lock().await;
                        if let Some(entry) = map.get_mut(&session_id) {
                            entry.acp_session_id = resolved_sid.clone();
                        }
                        cached.acp_session_id = resolved_sid;
                    }
                }
                let attempt_content = assistant_content
                    .lock()
                    .map(|s| s.clone())
                    .unwrap_or_default();
                let effective_content = if attempt_content.is_empty() {
                    res.content.clone().unwrap_or_default()
                } else {
                    attempt_content
                };
                let attempt_stop_reason = res
                    .stop_reason
                    .clone()
                    .unwrap_or_else(|| "end_turn".to_string());
                let attempt_cancelled = attempt_stop_reason.eq_ignore_ascii_case("cancelled")
                    || attempt_stop_reason.eq_ignore_ascii_case("canceled");
                let attempt_errors = turn_error_messages
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                let (_state, maybe_err, maybe_cat) = classify_turn_completion(
                    attempt_cancelled,
                    &attempt_stop_reason,
                    &effective_content,
                    &attempt_errors,
                );
                if !attempt_cancelled {
                    if let Some(cat) = maybe_cat.as_deref() {
                        let ui_settings =
                            crate::ui_preferences::get_ui_preferences(db).await.settings;
                        if is_fallback_recoverable_category(cat, &ui_settings) {
                            let chain = resolve_fallback_chain_for_session(
                                &session,
                                &cached.agent_id,
                                &ui_settings,
                            );
                            if chain.iter().any(|m| !attempted_models.contains(m)) {
                                let err_text = maybe_err
                                    .unwrap_or_else(|| effective_content.clone());
                                retry_candidate = Some((cat.to_string(), err_text));
                            } else if !fallback_failures.is_empty() {
                                let label = current_model.clone().unwrap_or_default();
                                let err_text = maybe_err
                                    .unwrap_or_else(|| effective_content.clone());
                                fallback_failures.push((label, err_text));
                                let combined = format_exhausted_fallback_error(&fallback_failures);
                                if let Ok(mut errs) = turn_error_messages.lock() {
                                    errs.clear();
                                    errs.push(combined);
                                }
                            }
                        }
                    }
                }
                if retry_candidate.is_none() {
                    break res;
                }
            }
            Err(e) => {
                let force_cancelled = acp_manager
                    .force_cancelled_turns
                    .lock()
                    .map(|mut set| set.remove(&session_id))
                    .unwrap_or(false);
                let raw_err_msg = e.to_string();
                let err_msg = if force_cancelled {
                    emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session_id,
                        "info",
                        None,
                        "Turn force-cancelled after unresponsive cancel",
                    );
                    raw_err_msg
                } else {
                    let (exit_status, stderr_snippet) = cached
                        .client
                        .recent_diagnostics()
                        .await
                        .unwrap_or((None, None));
                    let agent_name = fetch_agent_connection(db, &cached.agent_id)
                        .await
                        .ok()
                        .map(|a| a.name);
                    record_acp_lifecycle_error(
                        acp_manager,
                        sink.as_ref(),
                        &session_id,
                        "session/prompt",
                        Some(&cached.agent_id),
                        agent_name.as_deref(),
                        &raw_err_msg,
                        exit_status.as_deref(),
                        stderr_snippet.as_deref(),
                    )
                };
                if !force_cancelled {
                    let (_state, category) = completion_state_for_failure_text(&err_msg);
                    if let Some(cat) = category {
                        let ui_settings =
                            crate::ui_preferences::get_ui_preferences(db).await.settings;
                        if is_fallback_recoverable_category(cat, &ui_settings) {
                            let chain = resolve_fallback_chain_for_session(
                                &session,
                                &cached.agent_id,
                                &ui_settings,
                            );
                            if chain.iter().any(|m| !attempted_models.contains(m)) {
                                retry_candidate = Some((cat.to_string(), err_msg.clone()));
                            }
                        }
                    }
                    attempt_err_info = Some((false, err_msg, category));
                } else {
                    attempt_err_info = Some((true, err_msg, Some("user_cancel")));
                }
            }
        }

        if let Some((cat, failure_err)) = retry_candidate {
            let label = current_model.clone().unwrap_or_default();
            fallback_failures.push((label, failure_err));

            let ui_settings = crate::ui_preferences::get_ui_preferences(db).await.settings;
            let chain =
                resolve_fallback_chain_for_session(&session, &cached.agent_id, &ui_settings);
            let mut switched_model: Option<(String, Vec<SessionConfigOption>, bool)> = None;

            for candidate in chain {
                if attempted_models.contains(&candidate) {
                    continue;
                }
                attempted_models.insert(candidate.clone());
                match try_switch_session_model_for_fallback(
                    sink.as_ref(),
                    db,
                    acp_manager,
                    &session_id,
                    &mut cached,
                    &model_config_id,
                    &candidate,
                )
                .await
                {
                    Ok((updated_options, used_restart, new_generation)) => {
                        if let Some(updated_gen) = new_generation {
                            cached_generation = updated_gen;
                        }
                        switched_model = Some((candidate, updated_options, used_restart));
                        break;
                    }
                    Err(switch_err) => {
                        fallback_failures.push((candidate, switch_err));
                    }
                }
            }

            if let Some((next_model, updated_options, used_restart)) = switched_model {
                let from_model = current_model.clone();
                current_model = Some(next_model.clone());
                active_fallback_retry = true;
                record_session_model_fallback(
                    db,
                    &session_id,
                    &next_model,
                    primary_model.as_deref().or(from_model.as_deref()),
                    &cat,
                )
                .await;
                if let Ok(updated_session) = get_session(db, session_id.clone()).await {
                    emit_event(sink.as_ref(), "session-updated", updated_session);
                }
                if !updated_options.is_empty() {
                    if let Ok(mut guard) = latest_config_options.lock() {
                        *guard = Some(updated_options.clone());
                    }
                    emit_event(
                        sink.as_ref(),
                        "prompt-update",
                        PromptUpdateEvent {
                            session_id: session_id.clone(),
                            update: PromptUpdate::ConfigOptions {
                                config_options: updated_options,
                            },
                        },
                    );
                }
                emit_event(
                    sink.as_ref(),
                    "prompt-update",
                    PromptUpdateEvent {
                        session_id: session_id.clone(),
                        update: PromptUpdate::ModelFallback {
                            original_model: primary_model.clone().or(from_model.clone()),
                            active_model: next_model.clone(),
                            reason: cat.clone(),
                            failure_category: cat.clone(),
                        },
                    },
                );
                emit_console(
                    sink.as_ref(),
                    Some(&acp_manager.session_console_logs),
                    &session_id,
                    "info",
                    Some("model-fallback".to_string()),
                    format!(
                        "Automatic model fallback ({}): switched from '{}' to '{}'{}",
                        cat,
                        from_model.as_deref().unwrap_or("unknown"),
                        next_model,
                        if used_restart {
                            " (restarted/resumed session)"
                        } else {
                            " (in-place)"
                        }
                    ),
                );
                if let Ok(mut buf) = assistant_content.lock() {
                    buf.clear();
                }
                if let Ok(mut thought) = streaming_thought.lock() {
                    thought.clear();
                }
                if let Ok(mut errs) = turn_error_messages.lock() {
                    errs.clear();
                }
                let completed_calls = turn_tool_calls
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                if !completed_calls.is_empty() {
                    let cont = build_fallback_continuation_prompt(
                        &original_content,
                        &completed_calls,
                    );
                    current_prompt_blocks = vec![PromptContentBlock::text(cont)];
                }
                continue;
            }
            // All candidates in the chain failed during switch; fall through to terminal error.
            let combined = format_exhausted_fallback_error(&fallback_failures);
            attempt_err_info = Some((false, combined, None));
        }

        let (force_cancelled, mut err_msg, err_cat) = attempt_err_info
            .unwrap_or_else(|| (false, "Prompt failed".to_string(), None));
        if !force_cancelled && !fallback_failures.is_empty() && active_fallback_retry {
            let label = current_model.clone().unwrap_or_default();
            let already_recorded = fallback_failures
                .last()
                .is_some_and(|(m, e)| m == &label && e == &err_msg);
            if !already_recorded && !err_msg.contains("Primary (") && !err_msg.contains("Primary failed:") {
                fallback_failures.push((label, err_msg));
                err_msg = format_exhausted_fallback_error(&fallback_failures);
            }
        }
        let terminal_status = if force_cancelled {
            "cancelled"
        } else {
            "failed"
        };
        if force_cancelled {
            record_session_completion(
                acp_manager,
                db,
                &session_id,
                "cancelled",
                None,
                Some("user_cancel"),
            )
            .await;
        } else {
            let (state, category) = if let Some(cat) = err_cat {
                let s = match cat {
                    "credits" => "credits_exceeded",
                    "quota" => "quota_exceeded",
                    _ => "failed",
                };
                (s, Some(cat))
            } else {
                completion_state_for_failure_text(&err_msg)
            };
            record_session_completion(
                acp_manager,
                db,
                &session_id,
                state,
                Some(&err_msg),
                category,
            )
            .await;
        }
        let mut recorded_calls = turn_tool_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        finalize_turn_tool_calls(&mut recorded_calls, terminal_status);
        persist_turn_tool_calls_with_visibility(db, &session_id, &recorded_calls, turn_visibility)
            .await;
        let recorded_plan = turn_plan
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        persist_turn_plan_with_visibility(db, &session_id, &recorded_plan, turn_visibility)
            .await;
        let mut recorded_subagents = turn_subagents
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let finalized_subagents = finalize_turn_subagents(
            &mut recorded_subagents,
            terminal_status,
            if force_cancelled { None } else { Some(&err_msg) },
        );
        if !is_captain {
            for subagent in finalized_subagents {
                emit_event(
                    sink.as_ref(),
                    "prompt-update",
                    PromptUpdateEvent {
                        session_id: session_id.clone(),
                        update: PromptUpdate::SubagentUpdate { subagent },
                    },
                );
            }
        }
        persist_turn_subagents_with_visibility(
            db,
            &session_id,
            &recorded_subagents,
            turn_visibility,
        )
        .await;
        let recorded_compactions = turn_compactions
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        persist_turn_compactions_with_visibility(
            db,
            &session_id,
            &recorded_compactions,
            turn_visibility,
        )
        .await;
        if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
            let _ = stale.client.close().await;
        }
        let _ = query("UPDATE sessions SET acp_session_id = NULL WHERE id = ?")
            .bind(&session_id)
            .execute(db)
            .await;
        drop(active_turn_guard);
        if force_cancelled {
            let final_content = assistant_content
                .lock()
                .map(|s| s.clone())
                .unwrap_or_default();
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id: session_id.clone(),
                    update: PromptUpdate::Stop {
                        stop_reason: "cancelled".to_string(),
                        steps: None,
                        llm_ms: None,
                        tool_ms: None,
                        ttft_ms: None,
                    },
                },
            );
            return Ok(TurnCompletion {
                cancelled: true,
                final_content,
            });
        }
        let _ = create_message_with_visibility(
            db,
            &session_id,
            "error",
            &err_msg,
            "[]",
            turn_visibility,
            None,
        )
        .await;
        emit_event(
            sink.as_ref(),
            "prompt-update",
            PromptUpdateEvent {
                session_id: session_id.clone(),
                update: PromptUpdate::Error {
                    message: err_msg.clone(),
                },
            },
        );
        return Err(err_msg);
    };

    let manual_compact = is_compact_command(&original_content);
    let agent_advertises_compact = cached
        .client
        .available_commands()
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case("compact"));
    let compacted_this_turn =
        turn_compacted.load(Ordering::SeqCst) || (manual_compact && agent_advertises_compact);
    if manual_compact && agent_advertises_compact {
        let synthetic = if let Ok(mut list) = turn_compactions.lock() {
            if list.is_empty() {
                let item = PersistedCompaction {
                    compaction_id: format!("compact-{}", Uuid::new_v4()),
                    status: "completed".to_string(),
                    summary: None,
                    error: None,
                    before_tokens: None,
                    after_tokens: None,
                };
                list.push(item.clone());
                Some(item)
            } else {
                None
            }
        } else {
            None
        };
        if let Some(compaction) = synthetic {
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id: session_id.clone(),
                    update: PromptUpdate::CompactionUpdate { compaction },
                },
            );
        }
    }

    let initial_context_delivered =
        !is_slash || skill_activated || is_planning_topic_slash;
    if let Some(entry) = acp_manager.sessions.lock().await.get_mut(&session_id) {
        if initial_context_delivered {
            entry.context_sent = true;
            if let Some(ref target) = mem_target {
                let ver = crate::memory::current_memory_version_for(&target.target_key);
                acp_manager.record_session_memory_version(&session_id, &target.target_key, ver);
            }
        }
        if compacted_this_turn {
            entry.needs_context_reinjection = true;
        } else if initial_context_delivered {
            entry.needs_context_reinjection = false;
        }
    }

    if initial_context_delivered
        && (session.pending_context_mode.is_some() || session.pending_context_payload.is_some())
    {
        let _ = crate::db::clear_session_pending_context(db, &session_id).await;
    }

    let mut final_content = assistant_content
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();

    if final_content.is_empty() {
        if let Some(c) = prompt_result.content.filter(|s| !s.is_empty()) {
            final_content = c.clone();
            if !is_captain {
                emit_event(
                    sink.as_ref(),
                    "prompt-update",
                    PromptUpdateEvent {
                        session_id: session_id.clone(),
                        update: PromptUpdate::Delta { delta: c },
                    },
                );
            }
        }
    }

    let stop_reason = prompt_result
        .stop_reason
        .unwrap_or_else(|| "end_turn".to_string());

    let was_cancelled = stop_reason.eq_ignore_ascii_case("cancelled")
        || stop_reason.eq_ignore_ascii_case("canceled");

    emit_console(
        sink.as_ref(),
        Some(&acp_manager.session_console_logs),
        &session_id,
        "info",
        None,
        format!("Turn finished (stopReason: {})", stop_reason),
    );

    if !is_captain && final_content.is_empty() && !compacted_this_turn && !was_cancelled {
        emit_event(
            sink.as_ref(),
            "prompt-update",
            PromptUpdateEvent {
                session_id: session_id.clone(),
                update: PromptUpdate::Error {
                    message: format!(
                        "Agent returned no text response (stopReason: {}). Check the ACP Log for details.",
                        stop_reason
                    ),
                },
            },
        );
    }

    if let Some(usage) = prompt_result.usage {
        if let Ok(mut tr) = metric_tracker.lock() {
            tr.add_usage(&usage);
        }
        emit_event(
            sink.as_ref(),
            "prompt-update",
            PromptUpdateEvent {
                session_id: session_id.clone(),
                update: PromptUpdate::Usage { usage },
            },
        );
    }

    let mut stop_steps: Option<i64> = None;
    let mut stop_llm_ms: Option<i64> = None;
    let mut stop_tool_ms: Option<i64> = None;
    let mut stop_ttft_ms: Option<i64> = None;

    {
        let total_ms = turn_started.elapsed().as_millis() as i64;
        let snapshot = metric_tracker.lock().ok().map(|mut tr| {
            tr.finalize(total_ms);
            (
                tr.steps.max(1),
                tr.llm_ms,
                tr.tool_ms,
                tr.ttft_ms,
                tr.input_tokens,
                tr.output_tokens,
                tr.cached_read_tokens,
                tr.total_tokens,
                tr.context_used,
                tr.context_size,
            )
        });
        if let Some((
            steps,
            llm_ms,
            tool_ms,
            ttft_ms,
            in_tok,
            out_tok,
            cache_tok,
            total_tok,
            context_used,
            context_size,
        )) = snapshot
        {
            stop_steps = Some(steps);
            stop_llm_ms = Some(llm_ms);
            stop_tool_ms = Some(tool_ms);
            stop_ttft_ms = ttft_ms;
            let active_model_id = cached
                .config_options
                .iter()
                .find(|o| {
                    o.category.as_deref() == Some("model")
                        || o.id.eq_ignore_ascii_case("model")
                })
                .map(|o| o.current_value.clone());
            let agent_name = sqlx::query_scalar::<_, String>(
                "SELECT name FROM agent_connections WHERE id = ? LIMIT 1",
            )
            .bind(&cached.agent_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten();
            let project_id = sqlx::query_scalar::<_, Option<String>>(
                "SELECT project_id FROM sessions WHERE id = ? LIMIT 1",
            )
            .bind(&session_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .flatten();

            let _ = record_turn_metric(
                db,
                TurnMetricInput {
                    session_id: session_id.clone(),
                    project_id,
                    agent_connection_id: Some(cached.agent_id.clone()),
                    agent_name,
                    model_id: active_model_id,
                    steps,
                    llm_ms,
                    tool_ms,
                    ttft_ms,
                    input_tokens: in_tok,
                    output_tokens: out_tok,
                    cached_read_tokens: cache_tok,
                    total_tokens: total_tok,
                    context_used,
                    context_size,
                    created_at: None,
                },
            )
            .await;
        }
    }

    if let Some(updated_opts) = latest_config_options.lock().ok().and_then(|g| g.clone()) {
        let catalog_meta = match fetch_agent_connection(db, &cached.agent_id).await {
            Ok(agent) => Some(AgentCatalogMeta {
                fingerprint: agent_catalog_fingerprint(&agent, &cached.working_dir),
                fetched_at_ms: Utc::now().timestamp_millis(),
                probe_cwd: cached.working_dir.clone(),
            }),
            Err(_) => None,
        };
        update_prompt_agent_catalog_if_current(
            acp_manager,
            &cached.agent_id,
            &session_id,
            &cached.client,
            &updated_opts,
            catalog_meta,
            cached_generation,
        )
        .await;
    }

    if original_content.trim().starts_with("/login") {
        invalidate_agent_catalog(db, acp_manager, &cached.agent_id).await;
        if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
            let _ = stale.client.close().await;
        }
        if let Ok((refreshed, _)) =
            ensure_acp_session(sink.as_ref(), db, acp_manager, &session_id).await
        {
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id: session_id.clone(),
                    update: PromptUpdate::ConfigOptions {
                        config_options: refreshed.config_options,
                    },
                },
            );
        }
    }

    let turn_terminal_status = if was_cancelled {
        "cancelled"
    } else {
        "completed"
    };
    let mut recorded_calls = turn_tool_calls
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    finalize_turn_tool_calls(&mut recorded_calls, turn_terminal_status);
    persist_turn_tool_calls_with_visibility(db, &session_id, &recorded_calls, turn_visibility)
        .await;
    if !is_captain
        && recorded_calls
            .iter()
            .any(|c| is_ask_question_tool_call(c) && is_non_terminal_tool_or_subagent_status(&c.status))
    {
        let project_id: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT project_id FROM sessions WHERE id = ?",
        )
        .bind(&session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .flatten();
        crate::notifications::emit_inbox_updated(
            sink.as_ref(),
            "question_asked",
            project_id.as_deref(),
            Some(&session_id),
        );
        if let Some(ref pid) = project_id {
            crate::activity::emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid)
                .await;
        }
    }
    let recorded_plan = turn_plan
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    persist_turn_plan_with_visibility(db, &session_id, &recorded_plan, turn_visibility).await;
    let mut recorded_subagents = turn_subagents
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let finalized_subagents =
        finalize_turn_subagents(&mut recorded_subagents, turn_terminal_status, None);
    if !is_captain {
        for subagent in finalized_subagents {
            emit_event(
                sink.as_ref(),
                "prompt-update",
                PromptUpdateEvent {
                    session_id: session_id.clone(),
                    update: PromptUpdate::SubagentUpdate { subagent },
                },
            );
        }
    }
    persist_turn_subagents_with_visibility(db, &session_id, &recorded_subagents, turn_visibility)
        .await;
    let recorded_compactions = turn_compactions
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    persist_turn_compactions_with_visibility(
        db,
        &session_id,
        &recorded_compactions,
        turn_visibility,
    )
    .await;

    if is_captain {
        let thought_text = streaming_thought
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default();
        if !thought_text.trim().is_empty() {
            let meta = effective_captain_turn_kind
                .map(|tk| serde_json::json!({ "turnKind": tk.as_str() }).to_string());
            let _ = create_message_with_visibility(
                db,
                &session_id,
                "thought",
                &thought_text,
                "[]",
                crate::models::MESSAGE_VISIBILITY_INTERNAL,
                meta.as_deref(),
            )
            .await;
        }
    }

    if !final_content.is_empty() {
        let turn_meta = if is_captain {
            effective_captain_turn_kind
                .map(|tk| serde_json::json!({ "turnKind": tk.as_str() }).to_string())
        } else {
            None
        };
        create_message_with_visibility(
            db,
            &session_id,
            "assistant",
            &final_content,
            "[]",
            turn_visibility,
            turn_meta.as_deref(),
        )
        .await?;
        let should_try_auto_retain = mem_cfg.auto_retain
            && helix_memory_active
            && !is_slash
            && !was_cancelled
            && !is_teamwork_worker_session
            && crate::memory::is_substantive_turn(&original_content, &final_content)
            && mem_target
                .as_ref()
                .map(|t| t.context.provider == crate::memory::ProviderKind::Hindsight)
                .unwrap_or(false);
        if should_try_auto_retain {
            if let Some(ref target) = mem_target {
                let user_turn_count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ? AND role = 'user'",
                )
                .bind(&session_id)
                .fetch_one(db)
                .await
                .unwrap_or(0);
                let interval = mem_cfg.auto_retain_every_n_turns.max(1);
                if user_turn_count > 0 && (user_turn_count as usize) % interval == 0 {
                    if let Ok(all_msgs) =
                        list_messages_for_session(db, session_id.clone()).await
                    {
                        if let Some(transcript) =
                            crate::memory::build_session_transcript_for_retain(
                                &all_msgs,
                                crate::memory::MAX_AUTO_RETAIN_TRANSCRIPT_BYTES,
                            )
                        {
                            if let Ok((resolved_key, secrets)) =
                                crate::memory::resolve_hindsight_api_key(
                                    db,
                                    &acp_manager.secret_store,
                                    &target.config.hindsight_api_key,
                                )
                                .await
                            {
                                let hs = crate::memory::hindsight::HindsightMemoryProvider::with_resolved_api_key(
                                    target.config.clone(),
                                    resolved_key,
                                    secrets,
                                );
                                let scope_bg = mem_scope.clone();
                                let doc_id = format!("helix-session-{}", session_id);
                                let target_key_bg = target.target_key.clone();
                                let sid_bg = session_id.clone();
                                let versions_bg = acp_manager.session_memory_versions.clone();
                                tokio::spawn(async move {
                                    if hs
                                        .retain_document(
                                            &scope_bg,
                                            &doc_id,
                                            transcript,
                                            vec!["source:auto-retain".to_string()],
                                            "auto".to_string(),
                                            true,
                                            true,
                                        )
                                        .await
                                        .is_ok()
                                    {
                                        let ver = crate::memory::bump_memory_version_for(
                                            &target_key_bg,
                                        );
                                        if let Ok(mut map) = versions_bg.lock() {
                                            map.entry(sid_bg)
                                                .or_default()
                                                .insert(target_key_bg, ver);
                                        }
                                    }
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(snapshot) = pre_snapshot.as_ref() {
        let scope = turn_mutation_tracker
            .lock()
            .map(|t| t.file_change_scope())
            .unwrap_or(TurnFileChangeScope::FullWorkspace);
        if scope != TurnFileChangeScope::None {
            let changes = crate::storage::cap_file_change_entries(
                compute_turn_file_changes_scoped(snapshot, &scope),
            );
            if !changes.is_empty() {
                emit_event(
                    sink.as_ref(),
                    "prompt-update",
                    PromptUpdateEvent {
                        session_id: session_id.clone(),
                        update: PromptUpdate::FileChanges {
                            changes: changes.clone(),
                        },
                    },
                );
            }
            persist_turn_file_changes_with_visibility(db, &session_id, changes, turn_visibility)
                .await;
        }
    }

    if had_default_title {
        if let Some(acp_t) = acp_title.lock().ok().and_then(|g| g.clone()) {
            let clean = sanitize_generated_title(&acp_t);
            if !clean.is_empty() && !is_default_session_title(&clean) {
                if let Ok(current) = get_session(db, session_id.clone()).await {
                    if can_auto_update_session_title(&current.title, provisional_title.as_deref()) {
                        if let Ok(updated) =
                            update_session_title(db, session_id.clone(), clean).await
                        {
                            emit_event(sink.as_ref(), "session-updated", updated);
                        }
                    }
                }
            }
        }
        if let Some(tx) = turn_done_title_tx {
            let reply_preview: String = final_content.chars().take(400).collect();
            let _ = tx.send(if reply_preview.trim().is_empty() {
                None
            } else {
                Some(reply_preview)
            });
        }
    }

    let error_messages = turn_error_messages
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let (completion_state, completion_error, failure_category) =
        classify_turn_completion(was_cancelled, &stop_reason, &final_content, &error_messages);
    record_session_completion(
        acp_manager,
        db,
        &session_id,
        &completion_state,
        completion_error.as_deref(),
        failure_category.as_deref(),
    )
    .await;

    drop(active_turn_guard);

    emit_event(
        sink.as_ref(),
        "prompt-update",
        PromptUpdateEvent {
            session_id: session_id.clone(),
            update: PromptUpdate::Stop {
                stop_reason,
                steps: stop_steps,
                llm_ms: stop_llm_ms,
                tool_ms: stop_tool_ms,
                ttft_ms: stop_ttft_ms,
            },
        },
    );

    Ok(TurnCompletion {
        cancelled: was_cancelled,
        final_content,
    })
}

pub fn is_default_session_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.eq_ignore_ascii_case("New chat")
        || trimmed.eq_ignore_ascii_case("Quick chat")
        || trimmed.eq_ignore_ascii_case("Team session")
}

pub fn can_auto_update_session_title(current: &str, provisional: Option<&str>) -> bool {
    if is_default_session_title(current) {
        return true;
    }
    provisional.is_some_and(|p| p == current)
}

pub fn strip_prompt_metadata_for_title(raw: &str) -> String {
    let mut s = raw.trim();
    loop {
        if let Some(rest) = s
            .strip_prefix("<!--HELIX_BROWSER_COMMENTS:")
            .or_else(|| s.strip_prefix("<!--HELIX_CHAT_BADGES:"))
        {
            if let Some(end_idx) = rest.find("-->") {
                s = rest[end_idx + 3..].trim_start();
                continue;
            }
        }
        break;
    }
    if let Some(after_slash) = s.strip_prefix('/') {
        let mut parts = after_slash.splitn(2, char::is_whitespace);
        let cmd = parts.next().unwrap_or("");
        let rest = parts.next().map(str::trim).unwrap_or("");
        if !rest.is_empty()
            && !cmd.is_empty()
            && cmd
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == ':' || c == '_' || c == '-')
        {
            return rest.to_string();
        }
    }
    s.to_string()
}

pub fn sanitize_generated_title(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let mut cleaned = first_line
        .trim_start_matches(|c: char| c == '#' || c == '-' || c == '*' || c.is_whitespace());
    for prefix in ["Title:", "title:", "Chat title:", "Session title:"] {
        if let Some(rest) = cleaned.strip_prefix(prefix) {
            cleaned = rest.trim();
            break;
        }
    }
    let cleaned = cleaned.trim_matches(|c: char| {
        c == '"' || c == '\'' || c == '`' || c.is_whitespace()
    });
    let mut out = String::new();
    for ch in cleaned.chars() {
        if out.chars().count() >= 56 {
            break;
        }
        out.push(ch);
    }
    out.trim_end_matches(|c: char| c == ',' || c == '.' || c == ':' || c == ';' || c == '"' || c == '\'')
        .trim()
        .to_string()
}

pub fn build_title_generation_prompt(user_prompt: &str, assistant_reply: &str) -> String {
    let clean_prompt: String = strip_prompt_metadata_for_title(user_prompt)
        .chars()
        .take(600)
        .collect();
    let clean_reply: String = assistant_reply.trim().chars().take(400).collect();
    if clean_reply.is_empty() {
        format!(
            "Generate a concise 3 to 5 word title for this chat. Reply with ONLY the plain title text (no quotes, no markdown, no prefix, no trailing punctuation).\n\nUser request:\n{}",
            clean_prompt
        )
    } else {
        format!(
            "Generate a concise 3 to 5 word title for this chat. Reply with ONLY the plain title text (no quotes, no markdown, no prefix, no trailing punctuation).\n\nUser request:\n{}\n\nAssistant reply:\n{}",
            clean_prompt, clean_reply
        )
    }
}

pub fn shorten_session_title(raw: &str) -> String {
    let stripped = strip_prompt_metadata_for_title(raw);
    let first_line = stripped
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let cleaned = first_line.trim_matches(|c: char| {
        c == '"' || c == '\'' || c == '`' || c.is_whitespace()
    });
    let words: Vec<&str> = cleaned.split_whitespace().take(5).collect();
    let joined = words.join(" ");
    let mut out = String::new();
    for ch in joined.chars() {
        if out.chars().count() >= 42 {
            break;
        }
        out.push(ch);
    }
    out.trim_end_matches(|c: char| c == ',' || c == '.' || c == ':' || c == ';')
        .trim()
        .to_string()
}

pub fn build_context(project: &Project, skills: &[Skill]) -> String {
    let mut context = String::new();
    if !project.instructions.is_empty() {
        context.push_str(&format!("[Instructions]\n{}\n\n", project.instructions));
    }
    if !skills.is_empty() {
        context.push_str("[Skills]\n");
        for skill in skills {
            context.push_str(&format!("{}: {}\n\n", skill.name, skill.content));
        }
    }
    context
}

pub fn extract_working_dir(project: &Project, config_str: &str) -> String {
    extract_working_dir_opt(Some(project), config_str)
}

pub fn extract_working_dir_opt(project: Option<&Project>, config_str: &str) -> String {
    if let Some(proj) = project {
        if !proj.working_dir.trim().is_empty() {
            return proj.working_dir.trim().to_string();
        }
    }
    if let Ok(config) = serde_json::from_str::<Value>(config_str) {
        if let Some(dir) = config
            .get("working_dir")
            .or_else(|| config.get("cwd"))
            .and_then(|v| v.as_str())
        {
            if !dir.trim().is_empty() {
                return dir.trim().to_string();
            }
        }
    }
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".to_string())
}

fn default_dsh_desktop_patch_path() -> Option<std::path::PathBuf> {
    let dsh_home = std::env::var("DSH_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .ok()
                .map(|h| std::path::PathBuf::from(h).join(".dsh"))
        })?;
    Some(
        dsh_home
            .join("profiles")
            .join("desktop")
            .join("cordis.patch.yml"),
    )
}

pub fn augment_stdio_args(
    command: &str,
    mut args: Vec<String>,
    dsh_desktop_patch: Option<std::path::PathBuf>,
) -> Vec<String> {
    let file_name = command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase();
    let is_dsh = matches!(file_name.as_str(), "dsh" | "dsh.cmd" | "dsh.exe");
    let has_patch = args.iter().any(|a| a == "--patch");
    if is_dsh && !has_patch {
        if let Some(patch_path) = dsh_desktop_patch {
            if patch_path.is_file() {
                args.push("--patch".to_string());
                args.push(patch_path.to_string_lossy().to_string());
            }
        }
    }
    args
}

fn extract_string_map(val: Option<&Value>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(Value::Object(map)) = val {
        for (k, v) in map {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            if let Some(s) = v.as_str() {
                out.insert(key.to_string(), s.to_string());
            } else if !v.is_null() {
                out.insert(key.to_string(), v.to_string());
            }
        }
    }
    out
}

async fn build_acp_client(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent: &AgentConnection,
    working_dir: Option<String>,
    on_stderr: Option<StderrCallback>,
) -> Result<AcpClient, String> {
    build_acp_client_with_project_devin(db, secret_store, agent, working_dir, on_stderr, None).await
}

pub const JCODE_CAPTAIN_DISABLED_TOOLS: &str = "bash,write,edit,apply_patch";

fn command_basename_lower(command: &str) -> String {
    command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase()
}

fn is_package_launcher(file_name: &str) -> bool {
    matches!(
        file_name,
        "npx" | "npx.cmd" | "npx.exe" | "pnpx" | "pnpx.cmd" | "pnpx.exe" | "bunx" | "bunx.exe"
    )
}

/// For package-runner commands like `npx -y @google/gemini-cli --acp`, returns
/// `(agent_args_start_idx, launched_package_lower)`. For direct binaries,
/// returns `(0, None)`.
fn split_launcher_prefix(file_name: &str, args: &[String]) -> (usize, Option<String>) {
    if !is_package_launcher(file_name) {
        return (0, None);
    }
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            let next = i + 1;
            if let Some(pkg) = args.get(next) {
                return (next + 1, Some(pkg.to_ascii_lowercase()));
            }
            return (args.len(), None);
        }
        if matches!(arg, "-p" | "--package" | "-c" | "--call") {
            i += 2;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        let pkg = arg.to_ascii_lowercase();
        return (i + 1, Some(pkg));
    }
    (args.len(), None)
}

fn is_captain_bypass_flag(arg: &str) -> bool {
    matches!(
        arg,
        "--yolo"
            | "-y"
            | "--dangerously-skip-permissions"
            | "--skip-permissions-unsafe"
            | "--trust-all-tools"
            | "--accept-all"
            | "--allow-all-tools"
            | "--allow-all"
            | "--auto"
    ) || arg.starts_with("--auto=")
}

fn is_dangerous_gemini_approval_mode(value: &str) -> bool {
    let norm = value.trim().to_ascii_lowercase().replace('-', "_");
    matches!(norm.as_str(), "yolo" | "auto_edit" | "auto")
}

fn has_flag_with_value(args: &[String], flag: &str, expected_value: &str) -> bool {
    let eq_prefix = format!("{}=", flag);
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if let Some(val) = a.strip_prefix(&eq_prefix) {
            if val.eq_ignore_ascii_case(expected_value) {
                return true;
            }
        } else if a == flag {
            if let Some(next) = args.get(i + 1) {
                if next.eq_ignore_ascii_case(expected_value) {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

pub fn augment_stdio_args_for_session(
    command: &str,
    args: Vec<String>,
    dsh_desktop_patch: Option<std::path::PathBuf>,
    is_captain: bool,
) -> Vec<String> {
    let mut args = augment_stdio_args(command, args, dsh_desktop_patch);
    if !is_captain {
        return args;
    }

    let file_name = command_basename_lower(command);
    let (agent_args_start, launched_pkg) = split_launcher_prefix(&file_name, &args);

    // 1. Global Captain bypass-flag stripper (only on the agent's own args,
    //    preserving package-launcher flags like `npx -y`).
    let mut filtered = Vec::with_capacity(args.len());
    filtered.extend(args.drain(..agent_args_start));
    for arg in args {
        if !is_captain_bypass_flag(&arg) {
            filtered.push(arg);
        }
    }
    let mut args = filtered;

    let pkg_ref = launched_pkg.as_deref().unwrap_or("");
    let is_jcode = matches!(file_name.as_str(), "jcode" | "jcode.cmd" | "jcode.exe");
    let is_gemini = matches!(file_name.as_str(), "gemini" | "gemini.cmd" | "gemini.exe")
        || pkg_ref.contains("gemini-cli");
    let is_copilot = matches!(file_name.as_str(), "copilot" | "copilot.cmd" | "copilot.exe")
        || pkg_ref.contains("@github/copilot")
        || (matches!(file_name.as_str(), "gh" | "gh.exe" | "gh.cmd")
            && args.first().map(|a| a.eq_ignore_ascii_case("copilot")).unwrap_or(false));

    // 2. OMP: restrict built-in tools to read-only unless user configured --tools/--no-tools.
    args = crate::acp::omp::augment_stdio_args_for_session(command, args, is_captain);

    // 3. Jcode: disable mutating/shell tools unless --tools or --disabled-tools is already configured.
    if is_jcode {
        let has_tools_override = args[agent_args_start..].iter().any(|a| {
            a == "--tools"
                || a.starts_with("--tools=")
                || a == "--disabled-tools"
                || a.starts_with("--disabled-tools=")
        });
        if !has_tools_override {
            args.push(format!("--disabled-tools={}", JCODE_CAPTAIN_DISABLED_TOOLS));
        }
    }

    // 4. Gemini CLI: strip dangerous --approval-mode values and ensure --approval-mode=default
    //    so writes/shell go through `request_permission` while keeping `helix-app` MCP working.
    if is_gemini {
        let mut cleaned = Vec::with_capacity(args.len());
        cleaned.extend(args.drain(..agent_args_start));
        let mut has_safe_approval_mode = false;
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if let Some(val) = a.strip_prefix("--approval-mode=") {
                if is_dangerous_gemini_approval_mode(val) {
                    i += 1;
                    continue;
                }
                has_safe_approval_mode = true;
                cleaned.push(a.clone());
                i += 1;
            } else if a == "--approval-mode" {
                if let Some(val) = args.get(i + 1) {
                    if is_dangerous_gemini_approval_mode(val) {
                        i += 2;
                        continue;
                    }
                    has_safe_approval_mode = true;
                    cleaned.push(a.clone());
                    cleaned.push(val.clone());
                    i += 2;
                } else {
                    i += 1;
                }
            } else {
                cleaned.push(a.clone());
                i += 1;
            }
        }
        args = cleaned;
        if !has_safe_approval_mode {
            args.push("--approval-mode=default".to_string());
        }
    }

    // 5. GitHub Copilot CLI: deny built-in shell and write tool classes while
    //    leaving Helix MCP tools (`helix-app(...)`) intact.
    if is_copilot {
        let agent_slice = &args[agent_args_start..];
        let denies_shell = has_flag_with_value(agent_slice, "--deny-tool", "shell");
        let denies_write = has_flag_with_value(agent_slice, "--deny-tool", "write");
        if !denies_shell {
            args.push("--deny-tool=shell".to_string());
        }
        if !denies_write {
            args.push("--deny-tool=write".to_string());
        }
    }

    args
}

pub fn augment_stdio_env_for_session(
    command: &str,
    mut env: HashMap<String, String>,
    is_captain: bool,
) -> HashMap<String, String> {
    if !is_captain {
        return env;
    }
    let file_name = command_basename_lower(command);
    let is_goose = matches!(file_name.as_str(), "goose" | "goose.cmd" | "goose.exe");
    if is_goose {
        let already_approve = env
            .get("GOOSE_MODE")
            .map(|v| v.trim().eq_ignore_ascii_case("approve"))
            .unwrap_or(false);
        if !already_approve {
            env.insert("GOOSE_MODE".to_string(), "approve".to_string());
        }
    }
    env
}

async fn build_acp_client_with_project_devin(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent: &AgentConnection,
    working_dir: Option<String>,
    on_stderr: Option<StderrCallback>,
    project_devin_config: Option<crate::acp::devin_api::ProjectDevinConfig>,
) -> Result<AcpClient, String> {
    build_acp_client_with_options(
        db,
        secret_store,
        agent,
        working_dir,
        on_stderr,
        project_devin_config,
        None,
        false,
    )
    .await
}

async fn build_acp_client_with_options(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent: &AgentConnection,
    working_dir: Option<String>,
    on_stderr: Option<StderrCallback>,
    project_devin_config: Option<crate::acp::devin_api::ProjectDevinConfig>,
    extra_env: Option<HashMap<String, String>>,
    is_captain: bool,
) -> Result<AcpClient, String> {
    let raw_config: Value = serde_json::from_str(&agent.config).map_err(|e| e.to_string())?;
    let (config, resolved_secrets) = secret_store.resolve_json_strings(db, &raw_config).await?;
    let res = match agent.transport.as_str() {
        "stdio" => {
            let command = config
                .get("command")
                .and_then(|v| v.as_str())
                .ok_or("Missing command in stdio config")?
                .to_string();
            let args = config
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let args = augment_stdio_args_for_session(
                &command,
                args,
                default_dsh_desktop_patch_path(),
                is_captain,
            );
            let resolved_dir = working_dir.or_else(|| {
                config
                    .get("working_dir")
                    .or_else(|| config.get("cwd"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
            });
            let mut env = extract_string_map(config.get("env"));
            if let Some(overrides) = extra_env {
                for (k, v) in overrides {
                    env.insert(k, v);
                }
            }
            let env = augment_stdio_env_for_session(&command, env, is_captain);
            let (args, env) = crate::acp::omp::augment_stdio_for_omp_todo_overlay_in_app_dir(
                &command,
                args,
                resolved_dir.as_deref().map(std::path::Path::new),
                env,
            );
            AcpClient::stdio_with_env(command, args, resolved_dir, env, on_stderr)
                .await
                .map_err(|e| e.to_string())
        }
        "http" => {
            let url = config
                .get("url")
                .and_then(|v| v.as_str())
                .ok_or("Missing url in http config")?
                .to_string();
            let headers = extract_string_map(config.get("headers"));
            AcpClient::http_sse_with_headers(url, headers)
                .await
                .map_err(|e| e.to_string())
        }
        "websocket" => {
            let url = config
                .get("url")
                .and_then(|v| v.as_str())
                .ok_or("Missing url in websocket config")?
                .to_string();
            let headers = extract_string_map(config.get("headers"));
            AcpClient::websocket_with_headers(url, headers)
                .await
                .map_err(|e| e.to_string())
        }
        "hermes-gateway" => {
            let gw_config: crate::acp::hermes_gateway::HermesGatewayConfig =
                serde_json::from_value(config).map_err(|e| format!("Invalid hermes-gateway config: {}", e))?;
            AcpClient::hermes_gateway(gw_config)
                .await
                .map_err(|e| e.to_string())
        }
        "devin-cloud" => {
            let devin_config: crate::acp::devin_api::DevinCloudConfig =
                serde_json::from_value(config).map_err(|e| format!("Invalid devin-cloud config: {}", e))?;
            AcpClient::devin_cloud(devin_config, project_devin_config)
                .await
                .map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown transport: {}", agent.transport)),
    };
    res.map_err(|e| crate::secrets::redact_secrets(&e, &resolved_secrets))
}

async fn fetch_session(db: &Db, id: &str) -> Result<Session, String> {
    query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

async fn fetch_project(db: &Db, id: &str) -> Result<Project, String> {
    query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

async fn fetch_skills(db: &Db, project_id: &str) -> Result<Vec<Skill>, String> {
    query_as::<_, Skill>("SELECT * FROM skills WHERE project_id = ? ORDER BY created_at ASC")
        .bind(project_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

async fn fetch_agent_connection(db: &Db, id: &str) -> Result<AgentConnection, String> {
    query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

async fn create_message_internal(
    db: &Db,
    session_id: &str,
    role: &str,
    content: &str,
) -> Result<Message, String> {
    create_message_internal_with_attachments(db, session_id, role, content, "[]").await
}

async fn mark_pending_ask_question_messages_completed(db: &Db, session_id: &str) {
    let rows: Vec<(String, String)> = match sqlx::query_as(
        "SELECT id, content FROM messages
         WHERE session_id = ?
           AND role = 'tool'
           AND INSTR(LOWER(content), 'ask_question') > 0",
    )
    .bind(session_id)
    .fetch_all(db)
    .await
    {
        Ok(r) => r,
        Err(_) => return,
    };

    for (msg_id, content) in rows {
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        let Some(obj) = val.as_object_mut() else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or_default();
        let title = obj
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or_default();
        let is_ask = name.eq_ignore_ascii_case("ask_question")
            || (name.is_empty()
                && (title.eq_ignore_ascii_case("ask_question")
                    || title.eq_ignore_ascii_case("run ask_question")));
        if !is_ask {
            continue;
        }
        let status = obj
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if !is_non_terminal_tool_or_subagent_status(status) {
            continue;
        }
        obj.insert(
            "status".to_string(),
            serde_json::Value::String("completed".to_string()),
        );
        if let Ok(updated_content) = serde_json::to_string(&val) {
            let _ = query("UPDATE messages SET content = ? WHERE id = ?")
                .bind(&updated_content)
                .bind(&msg_id)
                .execute(db)
                .await;
        }
    }
}

async fn create_message_internal_with_attachments(
    db: &Db,
    session_id: &str,
    role: &str,
    content: &str,
    attachments: &str,
) -> Result<Message, String> {
    create_message_with_visibility(
        db,
        session_id,
        role,
        content,
        attachments,
        crate::models::MESSAGE_VISIBILITY_VISIBLE,
        None,
    )
    .await
}

pub(crate) async fn create_message_with_visibility(
    db: &Db,
    session_id: &str,
    role: &str,
    content: &str,
    attachments: &str,
    visibility: &str,
    metadata_json: Option<&str>,
) -> Result<Message, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(&now)
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    query("INSERT INTO messages (id, session_id, role, content, attachments, visibility, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(&id)
        .bind(session_id)
        .bind(role)
        .bind(content)
        .bind(attachments)
        .bind(visibility)
        .bind(metadata_json)
        .bind(&now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    if role == "user" && visibility == crate::models::MESSAGE_VISIBILITY_VISIBLE {
        mark_pending_ask_question_messages_completed(db, session_id).await;
    }
    query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub fn detect_executable_from_candidates(candidates: &[std::path::PathBuf]) -> Option<String> {
    candidates
        .iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
}

pub fn detect_agent_executable(preset_id: &str) -> Option<String> {
    crate::acp::discovery::detect_agent_executable(preset_id)
}

pub async fn detect_installed_agents(
    db: &Db,
) -> Result<Vec<crate::acp::discovery::DetectedAcpAgent>, String> {
    let existing = list_agent_connections(db).await?;
    Ok(crate::acp::discovery::detect_installed_agents(&existing).await)
}

pub async fn check_agent_runtime_prereqs() -> crate::acp::discovery::AgentRuntimePrereqs {
    crate::acp::discovery::check_agent_runtime_prereqs().await
}

pub async fn install_nodejs_runtime() -> crate::acp::discovery::InstallNodejsResult {
    crate::acp::discovery::install_nodejs_runtime().await
}

pub async fn check_acp_provider_updates(
    db: &Db,
    preset_ids: Option<Vec<String>>,
) -> Result<Vec<crate::acp::updater::AcpProviderUpdateCheck>, String> {
    let existing = list_agent_connections(db).await?;
    Ok(crate::acp::updater::check_acp_provider_updates(&existing, preset_ids.as_deref()).await)
}

pub async fn update_acp_provider(
    db: &Db,
    preset_id: String,
    event_sink: Arc<dyn EventSink>,
) -> Result<crate::acp::updater::AcpProviderUpdateResult, String> {
    let existing = list_agent_connections(db).await?;
    crate::acp::updater::update_acp_provider(&existing, &preset_id, Some(&event_sink)).await
}

pub async fn update_all_acp_providers(
    db: &Db,
    preset_ids: Option<Vec<String>>,
    event_sink: Arc<dyn EventSink>,
) -> Result<Vec<crate::acp::updater::AcpProviderUpdateResult>, String> {
    let existing = list_agent_connections(db).await?;
    Ok(crate::acp::updater::update_all_acp_providers(
        &existing,
        preset_ids.as_deref(),
        Some(&event_sink),
    )
    .await)
}

pub async fn bulk_create_agent_connections(
    db: &Db,
    agents: Vec<crate::acp::discovery::BulkAgentSpec>,
) -> Result<Vec<AgentConnection>, String> {
    let mut created = Vec::new();
    for spec in agents {
        let name = spec.name.trim().to_string();
        let command = spec.command.trim().to_string();
        if name.is_empty() || command.is_empty() {
            continue;
        }
        let resolved_cmd = crate::acp::discovery::resolve_executable_path(&command)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(command);
        let config_json = serde_json::json!({
            "command": resolved_cmd,
            "args": spec.args,
        })
        .to_string();
        let transport = if spec.transport.trim().is_empty() {
            "stdio".to_string()
        } else {
            spec.transport.trim().to_string()
        };
        let conn = create_agent_connection(db, name, transport, config_json, None).await?;
        created.push(conn);
    }
    Ok(created)
}

pub async fn list_agent_auth_methods(
    db: &Db,
    agent_connection_id: String,
) -> Result<Vec<crate::acp::auth_flow::AgentAuthMethodInfo>, String> {
    let conn = fetch_agent_connection(db, &agent_connection_id).await?;
    Ok(crate::acp::auth_flow::list_auth_methods_for_agent(&conn).await)
}

pub async fn start_agent_auth(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    agent_connection_id: String,
    method_id: String,
    client_mode: String,
    sink: Arc<dyn EventSink>,
) -> Result<crate::acp::auth_flow::AgentAuthStateEvent, String> {
    let conn = fetch_agent_connection(db, &agent_connection_id).await?;
    // Evict cached sessions for this agent so new sessions pick up updated credentials.
    {
        let mut sessions = acp_manager.sessions.lock().await;
        let agent_ids = acp_manager.session_agent_ids.lock().await;
        let to_evict: Vec<String> = agent_ids
            .iter()
            .filter(|(_, aid)| *aid == &agent_connection_id)
            .map(|(sid, _)| sid.clone())
            .collect();
        for sid in to_evict {
            sessions.remove(&sid);
        }
    }
    acp_manager
        .auth_manager
        .start_flow(
            db.clone(),
            Some(acp_manager.secret_store.clone()),
            conn,
            method_id,
            client_mode,
            sink,
        )
        .await
}

pub async fn submit_agent_auth_response(
    acp_manager: &Arc<AcpSessionManager>,
    flow_id: String,
    payload: crate::acp::auth_flow::AuthSubmitPayload,
) -> Result<(), String> {
    acp_manager
        .auth_manager
        .submit_response(&flow_id, payload)
        .await
}

pub async fn cancel_agent_auth(
    acp_manager: &Arc<AcpSessionManager>,
    flow_id: String,
    sink: Arc<dyn EventSink>,
) -> Result<(), String> {
    acp_manager.auth_manager.cancel_flow(&flow_id, sink).await
}

/// Directories that are skipped during recursive workspace scans (e.g. search /
/// @-mention autocomplete) and displayed dimmed in the lazy folder tree so they
/// are still accessible on demand without slowing down initial scans.
pub const IGNORED_WORKSPACE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    "build",
    "__pycache__",
    ".venv",
    "vendor",
    ".turbo",
    ".cache",
];

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_ignored: bool,
}

fn sanitize_workspace_relative_dir(relative_path: Option<&str>) -> Result<std::path::PathBuf, String> {
    let raw = relative_path
        .map(str::trim)
        .unwrap_or("")
        .replace('\\', "/");
    let trimmed = raw.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(std::path::PathBuf::new());
    }
    if raw.starts_with('/') || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':') {
        return Err("Path is outside the workspace directory".to_string());
    }
    let mut clean = std::path::PathBuf::new();
    for comp in std::path::Path::new(trimmed).components() {
        match comp {
            std::path::Component::Normal(part) => clean.push(part),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err("Path is outside the workspace directory".to_string());
            }
        }
    }
    Ok(clean)
}

/// Lists only the immediate children (depth 1) of `working_dir` or a relative
/// subdirectory within it. Follows symlinked directories/files (marking them
/// with `is_symlink: true` while skipping broken symlinks) without recursing,
/// so symlink loops cannot occur and large subdirectories do not slow down
/// listing. Ignored build/VCS directories are included with `is_ignored: true`
/// so the UI can render them dimmed and expand them only on demand.
pub fn list_workspace_directory_entries(
    working_dir: &str,
    relative_path: Option<&str>,
) -> Result<Vec<WorkspaceDirectoryEntry>, String> {
    let root = std::path::PathBuf::from(working_dir);
    if !root.is_dir() {
        return Err(format!("Workspace directory does not exist: {}", working_dir));
    }

    let clean_rel = sanitize_workspace_relative_dir(relative_path)?;
    let target_dir = if clean_rel.as_os_str().is_empty() {
        root.clone()
    } else {
        root.join(&clean_rel)
    };

    let target_meta = std::fs::metadata(&target_dir)
        .map_err(|e| format!("Failed to read directory: {}", e))?;
    if !target_meta.is_dir() {
        return Err("Requested path is not a directory".to_string());
    }

    let read_dir = std::fs::read_dir(&target_dir)
        .map_err(|e| format!("Failed to list directory: {}", e))?;

    let rel_prefix = if clean_rel.as_os_str().is_empty() {
        String::new()
    } else {
        clean_rel.to_string_lossy().replace('\\', "/")
    };

    let mut entries = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let Ok(raw_ft) = entry.file_type() else {
            continue;
        };
        let is_symlink = raw_ft.is_symlink();
        let (is_dir, is_file) = if is_symlink {
            match std::fs::metadata(entry.path()) {
                Ok(meta) => (meta.is_dir(), meta.is_file()),
                Err(_) => continue, // Skip broken symlinks
            }
        } else {
            (raw_ft.is_dir(), raw_ft.is_file())
        };

        if !is_dir && !is_file {
            continue;
        }

        let entry_rel_path = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel_prefix, name)
        };
        let is_ignored = is_dir && IGNORED_WORKSPACE_DIRS.contains(&name.as_str());

        entries.push(WorkspaceDirectoryEntry {
            name,
            path: entry_rel_path,
            is_dir,
            is_symlink,
            is_ignored,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(entries)
}

pub fn list_workspace_files(
    working_dir: &str,
    query_str: Option<&str>,
    limit: usize,
) -> Vec<String> {
    // Directories that are never listed by default: VCS metadata, build outputs,
    // and dependency directories. These are large and noisy and are not useful in
    // the workspace file browser or @-mention autocomplete. Dotfiles and hidden
    // config directories (e.g. `.github`, `.env`) are still traversed.
    let root = std::path::PathBuf::from(working_dir);
    if !root.is_dir() {
        return Vec::new();
    }

    let needle = query_str
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let max_visited: usize = if needle.is_some() { 10_000 } else { 2_000 };

    // Use breadth-first traversal so one large subfolder does not starve
    // sibling top-level folders before hitting `limit` or `max_visited`.
    let mut queue: std::collections::VecDeque<std::path::PathBuf> =
        std::collections::VecDeque::from([root.clone()]);
    let mut results = Vec::new();
    let mut visited = 0usize;

    while let Some(dir) = queue.pop_front() {
        if results.len() >= limit || visited >= max_visited {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            if results.len() >= limit || visited >= max_visited {
                break;
            }
            visited += 1;
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                // file_type() does not follow symlinks, so symlinked directories
                // are not traversed recursively and traversal cannot loop.
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if IGNORED_WORKSPACE_DIRS.contains(&name) {
                    continue;
                }
                subdirs.push(path);
            } else if file_type.is_file() {
                // Only regular files are listed. Symlinks (to directories or
                // broken) are intentionally excluded so they are not mistaken for
                // readable files.
                if let Ok(rel) = path.strip_prefix(&root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    let matches = match &needle {
                        Some(q) => rel_str.to_ascii_lowercase().contains(q),
                        None => true,
                    };
                    if matches {
                        results.push(rel_str);
                    }
                }
            }
        }
        subdirs.sort();
        queue.extend(subdirs);
    }

    results.sort();
    results.truncate(limit);
    results
}

pub fn list_directory_workspace_files(dir: &str, query_str: Option<&str>) -> Vec<String> {
    list_workspace_files(dir, query_str, 200)
}

pub async fn list_session_workspace_directory(
    db: &Db,
    session_id: String,
    relative_path: Option<String>,
) -> Result<Vec<WorkspaceDirectoryEntry>, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let cwd = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
    tokio::task::spawn_blocking(move || {
        list_workspace_directory_entries(&cwd, relative_path.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to list workspace directory: {}", e))?
}

pub async fn list_session_workspace_directory_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    relative_path: Option<String>,
) -> Result<Vec<WorkspaceDirectoryEntry>, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::list_remote_session_workspace_directory(
            db,
            acp_manager,
            &session,
            relative_path,
        )
        .await;
    }
    list_session_workspace_directory(db, session_id, relative_path).await
}

pub async fn list_session_workspace_files(
    db: &Db,
    session_id: String,
    query_str: Option<String>,
) -> Result<Vec<String>, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let cwd = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
    // Offload the (potentially large) filesystem walk off the Tokio runtime so an
    // unbounded workspace cannot stall RPC/event-stream handling.
    let files = tokio::task::spawn_blocking(move || {
        list_workspace_files(&cwd, query_str.as_deref(), 200)
    })
    .await
    .map_err(|e| format!("Failed to list workspace files: {}", e))?;
    Ok(files)
}

pub async fn list_session_workspace_files_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    query_str: Option<String>,
) -> Result<Vec<String>, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::list_remote_session_workspace_files(
            db,
            acp_manager,
            &session,
            query_str,
        )
        .await;
    }
    list_session_workspace_files(db, session_id, query_str).await
}

pub async fn list_project_workspace_files(
    db: &Db,
    project_id: String,
    query_str: Option<String>,
) -> Result<Vec<String>, String> {
    let project = fetch_project(db, &project_id).await?;
    let cwd = project.working_dir.trim().to_string();
    if cwd.is_empty() {
        return Ok(Vec::new());
    }
    let files = tokio::task::spawn_blocking(move || {
        list_workspace_files(&cwd, query_str.as_deref(), 200)
    })
    .await
    .map_err(|e| format!("Failed to list project workspace files: {}", e))?;
    Ok(files)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRemoteDirectoryListing {
    pub path: String,
    pub parent_path: Option<String>,
    pub default_path: String,
    pub entries: Vec<crate::acp::hermes_gateway::HermesRemoteDirectoryEntry>,
}

fn posix_parent_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return None;
    }
    let without_trailing = trimmed.trim_end_matches('/');
    if without_trailing.is_empty() {
        return None;
    }
    match without_trailing.rfind('/') {
        Some(0) => Some("/".to_string()),
        Some(idx) => Some(without_trailing[..idx].to_string()),
        None => None,
    }
}

pub async fn list_session_remote_directory_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    path: Option<String>,
) -> Result<SessionRemoteDirectoryListing, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::list_remote_session_directory(
            db,
            acp_manager,
            &session,
            path,
        )
        .await;
    }
    list_session_remote_directory_with_secrets(
        db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
    )
    .await
}

pub async fn list_session_remote_directory(
    db: &Db,
    session_id: String,
    path: Option<String>,
) -> Result<SessionRemoteDirectoryListing, String> {
    list_session_remote_directory_with_secrets(db, None, session_id, path).await
}

pub async fn list_session_remote_directory_with_secrets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: Option<String>,
) -> Result<SessionRemoteDirectoryListing, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };

    let targets = resolve_hermes_fallback_targets(db, secret_store, &session).await;
    let target = targets
        .into_iter()
        .find(|t| t.is_current_agent)
        .ok_or_else(|| "Current session agent is not a Hermes Gateway connection".to_string())?;

    let default_path = match resolve_remote_unix_cwd(&session, project.as_ref()) {
        Some(cwd) => cwd,
        None => crate::acp::hermes_gateway::get_remote_default_cwd(&target.config)
            .await
            .unwrap_or_else(|_| "/".to_string()),
    };

    let requested = path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| default_path.clone());

    let normalized_path = if requested == "/" {
        "/".to_string()
    } else {
        let stripped = requested.trim_end_matches('/');
        if stripped.is_empty() {
            "/".to_string()
        } else {
            stripped.to_string()
        }
    };

    let entries =
        crate::acp::hermes_gateway::list_remote_directory(&target.config, &normalized_path).await?;
    let parent_path = posix_parent_path(&normalized_path);

    Ok(SessionRemoteDirectoryListing {
        path: normalized_path,
        parent_path,
        default_path,
        entries,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContent {
    pub path: String,
    pub relative_path: String,
    pub content: String,
    pub size_bytes: u64,
    pub truncated: bool,
    pub is_binary: bool,
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

fn normalize_requested_workspace_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        trimmed[1..].to_string()
    } else {
        trimmed.to_string()
    }
}

fn infer_language_from_path(path: &std::path::Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "rs" => "rust",
        "py" => "python",
        "md" | "markdown" | "mdx" => "markdown",
        "json" | "jsonc" => "json",
        "css" | "scss" => "css",
        "html" | "htm" => "html",
        "toml" => "toml",
        "yml" | "yaml" => "yaml",
        "sql" => "sql",
        "gd" => "gdscript",
        "sh" | "bash" | "zsh" => "shell",
        "ps1" => "powershell",
        _ => "text",
    }
    .to_string()
}

fn image_mime_for_path(path: &std::path::Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

pub fn media_metadata_for_path(path: &std::path::Path) -> Option<(&'static str, &'static str)> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "mp4" => Some(("video", "video/mp4")),
        "webm" => Some(("video", "video/webm")),
        "mov" => Some(("video", "video/quicktime")),
        "m4v" => Some(("video", "video/x-m4v")),
        "ogv" => Some(("video", "video/ogg")),
        "mkv" => Some(("video", "video/x-matroska")),
        "mp3" => Some(("audio", "audio/mpeg")),
        "wav" => Some(("audio", "audio/wav")),
        "ogg" => Some(("audio", "audio/ogg")),
        "m4a" => Some(("audio", "audio/mp4")),
        "flac" => Some(("audio", "audio/flac")),
        _ => None,
    }
}

fn media_metadata_for_mime(mime: &str) -> Option<(&'static str, String)> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base.starts_with("video/") {
        Some(("video", base))
    } else if base.starts_with("audio/") {
        Some(("audio", base))
    } else {
        None
    }
}

fn user_home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}

fn helix_app_data_dir_candidates() -> Vec<std::path::PathBuf> {
    const APP_DATA_DIRS: &[&str] = &["helix-server", "com.toolsmithdev.helix"];

    let mut base_dirs: Vec<std::path::PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            base_dirs.push(std::path::PathBuf::from(local_app));
        }
        if let Some(roaming_app) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            base_dirs.push(std::path::PathBuf::from(roaming_app));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            base_dirs.push(std::path::PathBuf::from(xdg));
        }
    }
    if let Some(home) = user_home_dir() {
        base_dirs.push(home.join(".local").join("share"));
        base_dirs.push(home.join("Library").join("Application Support"));
    }
    #[cfg(not(windows))]
    {
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            base_dirs.push(std::path::PathBuf::from(local_app));
        }
        if let Some(roaming_app) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            base_dirs.push(std::path::PathBuf::from(roaming_app));
        }
    }

    let mut candidates = Vec::new();
    for base in base_dirs {
        for app_dir in APP_DATA_DIRS {
            candidates.push(base.join(app_dir));
        }
    }
    candidates
}

pub(crate) fn helix_app_data_dir() -> Option<std::path::PathBuf> {
    let mut candidates = helix_app_data_dir_candidates();
    if let Some(existing) = candidates.iter().find(|dir| dir.is_dir()) {
        return Some(existing.clone());
    }
    if candidates.is_empty() {
        return None;
    }
    Some(candidates.remove(0))
}

/// Pure form of the screenshot allowlist candidate list. Order and contents must
/// stay identical to the historical allowlist on every platform: XDG data home,
/// `~/.local/share`, `~/Library/Application Support`, `%LOCALAPPDATA%`, `%APPDATA%`;
/// then `helix-server` / `com.toolsmithdev.helix`; then desktop/browser subdirs.
pub fn helix_screenshot_dir_candidates_from(
    user_home: Option<&std::path::Path>,
    xdg_data_home: Option<&std::path::Path>,
    local_app_data: Option<&std::path::Path>,
    app_data: Option<&std::path::Path>,
) -> Vec<std::path::PathBuf> {
    const APP_DATA_DIRS: &[&str] = &["helix-server", "com.toolsmithdev.helix"];
    const SCREENSHOT_SUBDIRS: &[&str] = &["desktop-screenshots", "browser-screenshots"];

    let mut base_dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(xdg) = xdg_data_home {
        base_dirs.push(xdg.to_path_buf());
    }
    if let Some(home) = user_home {
        base_dirs.push(home.join(".local").join("share"));
        base_dirs.push(home.join("Library").join("Application Support"));
    }
    if let Some(local_app) = local_app_data {
        base_dirs.push(local_app.to_path_buf());
    }
    if let Some(roaming_app) = app_data {
        base_dirs.push(roaming_app.to_path_buf());
    }

    let mut candidates = Vec::new();
    for base in base_dirs {
        for app_dir in APP_DATA_DIRS {
            let root = base.join(app_dir);
            for sub in SCREENSHOT_SUBDIRS {
                candidates.push(root.join(sub));
            }
        }
    }
    candidates
}

fn helix_screenshot_dir_candidates() -> Vec<std::path::PathBuf> {
    let xdg_data_home = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from);
    let home = user_home_dir();
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from);
    let app_data = std::env::var_os("APPDATA")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from);
    helix_screenshot_dir_candidates_from(
        home.as_deref(),
        xdg_data_home.as_deref(),
        local_app_data.as_deref(),
        app_data.as_deref(),
    )
}

fn is_allowed_external_image_path(
    canonical: &std::path::Path,
    extra_image_dirs: &[std::path::PathBuf],
) -> bool {
    if image_mime_for_path(canonical).is_none() {
        return false;
    }
    if let Ok(temp_root) = std::fs::canonicalize(std::env::temp_dir()) {
        if canonical.starts_with(&temp_root) {
            return true;
        }
    }
    if let Some(home) = user_home_dir() {
        for subdir in [".gemini", ".helix"] {
            if let Ok(root) = std::fs::canonicalize(home.join(subdir)) {
                if canonical.starts_with(&root) {
                    return true;
                }
            }
        }
    }
    for dir in helix_screenshot_dir_candidates()
        .into_iter()
        .chain(extra_image_dirs.iter().cloned())
    {
        if let Ok(root) = std::fs::canonicalize(&dir) {
            if canonical.starts_with(&root) {
                return true;
            }
        }
    }
    false
}

fn is_allowed_teamwork_artifact_path(canonical: &std::path::Path) -> bool {
    if let Ok(artifacts_root) =
        std::fs::canonicalize(std::env::temp_dir().join("helix-teamwork"))
    {
        if canonical.starts_with(&artifacts_root) {
            return true;
        }
    }
    false
}

fn is_allowed_agent_artifact_path(canonical: &std::path::Path) -> bool {
    if let Some(home) = user_home_dir() {
        for subdir in [
            ".gemini",
            ".helix",
            ".claude",
            ".codex",
            ".cursor",
            ".agents",
        ] {
            if let Ok(root) = std::fs::canonicalize(home.join(subdir)) {
                if canonical.starts_with(&root) {
                    return true;
                }
            }
        }
    }
    false
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub fn read_workspace_file_at(
    working_dir: &str,
    requested_path: &str,
) -> Result<WorkspaceFileContent, String> {
    read_workspace_file_at_with_extra_image_dirs(working_dir, requested_path, &[])
}

pub fn read_workspace_file_at_with_extra_image_dirs(
    working_dir: &str,
    requested_path: &str,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileContent, String> {
    const MAX_READ_BYTES: usize = 512 * 1024;
    const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
    let norm_req = normalize_requested_workspace_path(requested_path);
    if norm_req.is_empty() {
        return Err("File path cannot be empty".to_string());
    }

    let root = std::fs::canonicalize(working_dir)
        .map_err(|e| format!("Failed to resolve workspace directory: {}", e))?;
    let req_p = std::path::PathBuf::from(&norm_req);
    let req_has_parent_dir = req_p
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir));
    let is_lexical_workspace_child = !req_p.is_absolute()
        && req_p.components().all(|c| {
            matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        });
    let mut candidate = if req_p.is_absolute() {
        req_p
    } else {
        root.join(req_p)
    };
    if !candidate.exists()
        && !std::path::Path::new(&norm_req).is_absolute()
        && !norm_req.contains('/')
        && !norm_req.contains('\\')
    {
        let matches = list_workspace_files(working_dir, Some(&norm_req), 20);
        let lower_req = norm_req.to_lowercase();
        let best = matches
            .into_iter()
            .filter(|rel| {
                std::path::Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.to_lowercase() == lower_req)
                    .unwrap_or(false)
            })
            .min_by_key(|rel| {
                let exact = std::path::Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    == Some(norm_req.as_str());
                (if exact { 0 } else { 1 }, rel.len())
            });
        if let Some(rel) = best {
            candidate = root.join(rel);
        }
    }
    let canonical = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("Failed to open '{}': {}", norm_req, e))?;

    let allowed_external = !req_has_parent_dir
        && (is_allowed_external_image_path(&canonical, extra_image_dirs)
            || is_allowed_teamwork_artifact_path(&canonical)
            || is_allowed_agent_artifact_path(&canonical));
    if !canonical.starts_with(&root) && !is_lexical_workspace_child && !allowed_external {
        return Err("Path is outside the workspace directory".to_string());
    }

    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Failed to stat '{}': {}", norm_req, e))?;
    if !meta.is_file() {
        return Err("Selected path is not a file".to_string());
    }

    let size_bytes = meta.len();
    let rel = canonical
        .strip_prefix(&root)
        .unwrap_or(&canonical)
        .to_string_lossy()
        .replace('\\', "/");

    if let Some(mime) = image_mime_for_path(&canonical) {
        if size_bytes <= MAX_IMAGE_BYTES {
            let raw_bytes = std::fs::read(&canonical)
                .map_err(|e| format!("Failed to read '{}': {}", norm_req, e))?;
            let data_url = format!("data:{};base64,{}", mime, encode_base64(&raw_bytes));
            return Ok(WorkspaceFileContent {
                path: canonical.to_string_lossy().to_string(),
                relative_path: rel,
                content: String::new(),
                size_bytes,
                truncated: false,
                is_binary: true,
                language: infer_language_from_path(&canonical),
                image_data_url: Some(data_url),
                media_kind: None,
                mime_type: None,
            });
        }
    }

    if let Some((kind, mime)) = media_metadata_for_path(&canonical) {
        return Ok(WorkspaceFileContent {
            path: canonical.to_string_lossy().to_string(),
            relative_path: rel,
            content: String::new(),
            size_bytes,
            truncated: false,
            is_binary: true,
            language: infer_language_from_path(&canonical),
            image_data_url: None,
            media_kind: Some(kind.to_string()),
            mime_type: Some(mime.to_string()),
        });
    }

    let raw_bytes = std::fs::read(&canonical)
        .map_err(|e| format!("Failed to read '{}': {}", norm_req, e))?;
    let truncated = raw_bytes.len() > MAX_READ_BYTES;
    let slice = if truncated {
        &raw_bytes[..MAX_READ_BYTES]
    } else {
        &raw_bytes[..]
    };

    let probe_len = slice.len().min(8192);
    let is_binary = slice[..probe_len].contains(&0);
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(slice).to_string()
    };

    Ok(WorkspaceFileContent {
        path: canonical.to_string_lossy().to_string(),
        relative_path: rel,
        content,
        size_bytes,
        truncated,
        is_binary,
        language: infer_language_from_path(&canonical),
        image_data_url: None,
        media_kind: None,
        mime_type: None,
    })
}

pub fn read_workspace_file_with_fallback(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    requested_path: &str,
) -> Result<WorkspaceFileContent, String> {
    read_workspace_file_with_fallback_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        requested_path,
        &[],
    )
}

pub fn read_workspace_file_with_fallback_and_extra_image_dirs(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    requested_path: &str,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileContent, String> {
    let primary_err =
        match read_workspace_file_at_with_extra_image_dirs(working_dir, requested_path, extra_image_dirs) {
            Ok(content) => return Ok(content),
            Err(err) => err,
        };

    let Some(parent_dir) = fallback_project_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(primary_err);
    };

    let norm_req = normalize_requested_workspace_path(requested_path);
    if !norm_req.is_empty() && std::path::Path::new(&norm_req).is_absolute() {
        if let (Ok(parent_root), Ok(req_canonical)) = (
            std::fs::canonicalize(parent_dir),
            std::fs::canonicalize(&norm_req),
        ) {
            if let Ok(rel) = req_canonical.strip_prefix(&parent_root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !rel_str.is_empty() {
                    if let Ok(content) = read_workspace_file_at_with_extra_image_dirs(
                        working_dir,
                        &rel_str,
                        extra_image_dirs,
                    ) {
                        return Ok(content);
                    }
                }
            }
        }
    }

    read_workspace_file_at_with_extra_image_dirs(parent_dir, requested_path, extra_image_dirs)
        .map_err(|_| primary_err)
}

pub fn read_workspace_file_with_roots(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    additional_allowed_roots: &[String],
    requested_path: &str,
) -> Result<WorkspaceFileContent, String> {
    read_workspace_file_with_roots_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        additional_allowed_roots,
        requested_path,
        &[],
    )
}

pub fn read_workspace_file_with_roots_and_extra_image_dirs(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    additional_allowed_roots: &[String],
    requested_path: &str,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileContent, String> {
    let primary_err = match read_workspace_file_with_fallback_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        requested_path,
        extra_image_dirs,
    ) {
        Ok(content) => return Ok(content),
        Err(err) => err,
    };

    let mut saw_outside_err = false;
    for extra_root in additional_allowed_roots {
        let trimmed = extra_root.trim();
        if trimmed.is_empty() {
            continue;
        }
        match read_workspace_file_at_with_extra_image_dirs(trimmed, requested_path, extra_image_dirs) {
            Ok(content) => return Ok(content),
            Err(err) => {
                if err.contains("outside the workspace directory") {
                    saw_outside_err = true;
                }
            }
        }
    }

    if saw_outside_err && !primary_err.contains("outside the workspace directory") {
        return Err("Path is outside the workspace directory".to_string());
    }
    Err(primary_err)
}

struct HermesFallbackTarget {
    config: crate::acp::hermes_gateway::HermesGatewayConfig,
    is_current_agent: bool,
}

fn resolve_remote_unix_cwd(
    session: &Session,
    project: Option<&Project>,
) -> Option<String> {
    let candidates = [
        session.worktree_path.as_deref(),
        project.map(|p| p.working_dir.as_str()),
    ];
    for cand in candidates.into_iter().flatten() {
        let trimmed = cand.trim();
        // A path starting with `/` that exists locally on a POSIX host is a local workspace
        // directory, not a remote Hermes Unix cwd.
        if trimmed.starts_with('/') && !std::path::Path::new(trimmed).exists() {
            return Some(trimmed.to_string());
        }
    }
    None
}

async fn resolve_hermes_fallback_targets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session: &Session,
) -> Vec<HermesFallbackTarget> {
    let rows: Vec<AgentConnection> = sqlx::query_as(
        "SELECT id, name, transport, config, created_at, is_default, default_config_options \
         FROM agent_connections \
         WHERE transport = 'hermes-gateway' \
         ORDER BY is_default DESC, created_at DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut targets = Vec::new();
    let current_id = session.agent_connection_id.as_deref();

    // Put the session's current agent first (if it's a hermes-gateway), then any other
    // configured hermes-gateway connections so sessions switched between local & Hermes
    // can still open files created while on Hermes.
    let mut ordered: Vec<(&AgentConnection, bool)> = Vec::with_capacity(rows.len());
    for row in &rows {
        if current_id == Some(row.id.as_str()) {
            ordered.push((row, true));
        }
    }
    for row in &rows {
        if current_id != Some(row.id.as_str()) {
            ordered.push((row, false));
        }
    }

    for (conn, is_current_agent) in ordered {
        let Ok(raw_val) = serde_json::from_str::<serde_json::Value>(&conn.config) else {
            continue;
        };
        let resolved_val = match secret_store {
            Some(store) => match store.resolve_json_strings(db, &raw_val).await {
                Ok((val, _)) => val,
                Err(_) => raw_val,
            },
            None => raw_val,
        };
        if let Ok(gw_cfg) =
            serde_json::from_value::<crate::acp::hermes_gateway::HermesGatewayConfig>(resolved_val)
        {
            targets.push(HermesFallbackTarget {
                config: gw_cfg,
                is_current_agent,
            });
        }
    }

    targets
}

struct DevinFallbackTarget {
    client: crate::acp::devin_api::DevinApiClient,
    org_id: String,
    is_current_agent: bool,
}

async fn resolve_devin_fallback_targets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session: &Session,
    project: Option<&Project>,
) -> Vec<DevinFallbackTarget> {
    let rows: Vec<AgentConnection> = sqlx::query_as(
        "SELECT id, name, transport, config, created_at, is_default, default_config_options \
         FROM agent_connections \
         WHERE transport = 'devin-cloud' \
         ORDER BY is_default DESC, created_at DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let project_devin_cfg = match project {
        Some(p) => get_project_devin_config(db, p.id.clone()).await.ok().flatten(),
        None => None,
    };

    let current_id = session.agent_connection_id.as_deref();
    let mut ordered: Vec<(&AgentConnection, bool)> = Vec::with_capacity(rows.len());
    for row in &rows {
        if current_id == Some(row.id.as_str()) {
            ordered.push((row, true));
        }
    }
    for row in &rows {
        if current_id != Some(row.id.as_str()) {
            ordered.push((row, false));
        }
    }

    let mut targets = Vec::new();
    for (conn, is_current_agent) in ordered {
        let Ok(raw_val) = serde_json::from_str::<serde_json::Value>(&conn.config) else {
            continue;
        };
        let resolved_val = match secret_store {
            Some(store) => match store.resolve_json_strings(db, &raw_val).await {
                Ok((val, _)) => val,
                Err(_) => raw_val,
            },
            None => raw_val,
        };
        let Ok(cfg) = serde_json::from_value::<crate::acp::devin_api::DevinCloudConfig>(resolved_val) else {
            continue;
        };
        let Ok(client) = crate::acp::devin_api::DevinApiClient::from_config(&cfg) else {
            continue;
        };
        let org_id = match cfg.effective_org_id(project_devin_cfg.as_ref()) {
            Some(id) => id,
            None => {
                let key = format!("devin_discovered_org:{}", conn.id);
                match get_app_setting(db, &key)
                    .await
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    Some(id) => id,
                    None => continue,
                }
            }
        };
        targets.push(DevinFallbackTarget {
            client,
            org_id,
            is_current_agent,
        });
    }
    targets
}

async fn download_devin_fallback_attachment(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session: &Session,
    project: Option<&Project>,
    requested_path: &str,
    max_bytes: u64,
) -> (Option<crate::acp::devin_api::DevinDownloadedAttachment>, Option<String>) {
    let targets = resolve_devin_fallback_targets(db, secret_store, session, project).await;
    if targets.is_empty() {
        return (None, None);
    }

    let direct_ref = crate::acp::devin_api::parse_devin_attachment_url(requested_path);
    let req_basename = requested_path
        .trim()
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let devin_sid = session
        .acp_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut current_err: Option<String> = None;

    for target in targets {
        if let Some((ref uuid, ref name)) = direct_ref {
            match target
                .client
                .download_attachment(&target.org_id, uuid, name, max_bytes)
                .await
            {
                Ok(dl) => return (Some(dl), None),
                Err(err) => {
                    if target.is_current_agent || current_err.is_none() {
                        current_err = Some(err);
                    }
                    continue;
                }
            }
        }

        let Some(sid) = devin_sid else {
            continue;
        };
        if req_basename.is_empty() {
            continue;
        }
        match target.client.list_session_attachments(&target.org_id, sid).await {
            Ok(atts) => {
                if let Some(matched) = atts.iter().find(|a| {
                    a.name.eq_ignore_ascii_case(&req_basename)
                        || a.url
                            .as_deref()
                            .map(|u| u.eq_ignore_ascii_case(requested_path.trim()))
                            .unwrap_or(false)
                }) {
                    match target
                        .client
                        .download_attachment(&target.org_id, &matched.attachment_id, &matched.name, max_bytes)
                        .await
                    {
                        Ok(dl) => return (Some(dl), None),
                        Err(err) => {
                            if target.is_current_agent {
                                current_err = Some(err);
                            }
                        }
                    }
                }
            }
            Err(err) => {
                if target.is_current_agent {
                    current_err = Some(err);
                }
            }
        }
    }

    (None, current_err)
}

fn devin_attachment_to_workspace_content(
    requested_path: &str,
    att: crate::acp::devin_api::DevinDownloadedAttachment,
) -> WorkspaceFileContent {
    const MAX_READ_BYTES: usize = 512 * 1024;
    const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

    let name_path = std::path::Path::new(&att.name);
    let image_mime = if att.mime_type.to_ascii_lowercase().starts_with("image/") {
        Some(att.mime_type.split(';').next().unwrap_or("image/png").trim().to_string())
    } else {
        image_mime_for_path(name_path).map(String::from)
    };

    if let Some(mime) = image_mime {
        if att.size_bytes <= MAX_IMAGE_BYTES {
            let data_url = format!("data:{};base64,{}", mime, encode_base64(&att.bytes));
            return WorkspaceFileContent {
                path: requested_path.to_string(),
                relative_path: att.name.clone(),
                content: String::new(),
                size_bytes: att.size_bytes,
                truncated: false,
                is_binary: true,
                language: infer_language_from_path(name_path),
                image_data_url: Some(data_url),
                media_kind: None,
                mime_type: None,
            };
        }
    }

    if let Some((kind, mime)) = media_metadata_for_path(name_path)
        .map(|(k, m)| (k, m.to_string()))
        .or_else(|| media_metadata_for_mime(&att.mime_type))
    {
        return WorkspaceFileContent {
            path: requested_path.to_string(),
            relative_path: att.name.clone(),
            content: String::new(),
            size_bytes: att.size_bytes,
            truncated: false,
            is_binary: true,
            language: infer_language_from_path(name_path),
            image_data_url: None,
            media_kind: Some(kind.to_string()),
            mime_type: Some(mime),
        };
    }

    let truncated = att.bytes.len() > MAX_READ_BYTES;
    let slice = if truncated {
        &att.bytes[..MAX_READ_BYTES]
    } else {
        &att.bytes[..]
    };
    let probe_len = slice.len().min(8192);
    let is_binary = slice[..probe_len].contains(&0);
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(slice).to_string()
    };

    WorkspaceFileContent {
        path: requested_path.to_string(),
        relative_path: att.name.clone(),
        content,
        size_bytes: att.size_bytes,
        truncated,
        is_binary,
        language: infer_language_from_path(name_path),
        image_data_url: None,
        media_kind: None,
        mime_type: None,
    }
}

pub fn read_workspace_file_for_dir(dir: &str, path: &str) -> Result<WorkspaceFileContent, String> {
    read_workspace_file_for_dir_with_extra_image_dirs(dir, path, &[])
}

pub fn read_workspace_file_for_dir_with_extra_image_dirs(
    dir: &str,
    path: &str,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileContent, String> {
    read_workspace_file_with_fallback_and_extra_image_dirs(dir, None, path, extra_image_dirs)
}

pub async fn read_session_workspace_file_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileContent, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::read_remote_session_workspace_file(
            db,
            acp_manager,
            &session,
            path,
        )
        .await;
    }
    let extra_image_dirs = acp_manager.allowed_screenshot_image_dirs();
    read_session_workspace_file_with_secrets_and_extra_image_dirs(
        db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
        &extra_image_dirs,
    )
    .await
}

pub async fn read_session_workspace_file(
    db: &Db,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileContent, String> {
    read_session_workspace_file_with_secrets(db, None, session_id, path).await
}

pub async fn read_session_workspace_file_with_secrets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileContent, String> {
    read_session_workspace_file_with_secrets_and_extra_image_dirs(
        db,
        secret_store,
        session_id,
        path,
        &[],
    )
    .await
}

async fn read_session_workspace_file_with_secrets_and_extra_image_dirs(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileContent, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let roots = resolve_allowed_workspace_roots_for_session(db, &session, project.as_ref()).await;

    let is_devin_url = crate::acp::devin_api::parse_devin_attachment_url(&path).is_some();

    // Direct Devin attachment URL: fetch authenticated via Devin API.
    if is_devin_url {
        let (att, devin_err) = download_devin_fallback_attachment(
            db,
            secret_store,
            &session,
            project.as_ref(),
            &path,
            10 * 1024 * 1024,
        )
        .await;
        if let Some(dl) = att {
            return Ok(devin_attachment_to_workspace_content(&path, dl));
        }
        return Err(devin_err.unwrap_or_else(|| {
            format!("Failed to fetch Devin attachment '{}'", path)
        }));
    }

    // Local-first: works immediately for local sessions and sessions switched between local & remote.
    let local_err = match read_workspace_file_with_roots_and_extra_image_dirs(
        &roots.working_dir,
        roots.fallback_project_dir.as_deref(),
        &roots.additional_allowed_roots,
        &path,
        extra_image_dirs,
    ) {
        Ok(content) => return Ok(content),
        Err(err) => err,
    };

    // Fallback to remote Hermes Gateway `/api/fs/*` for Hermes sessions (or sessions switched from Hermes).
    let remote_cwd = resolve_remote_unix_cwd(&session, project.as_ref());
    let hermes_targets = resolve_hermes_fallback_targets(db, secret_store, &session).await;
    let mut current_agent_err: Option<String> = None;

    for target in hermes_targets {
        let hermes_sid = if target.is_current_agent {
            session.acp_session_id.as_deref()
        } else {
            None
        };
        match crate::acp::hermes_gateway::read_remote_file(
            &target.config,
            &path,
            remote_cwd.as_deref(),
            hermes_sid,
        )
        .await
        {
            Ok(remote) => {
                let rel = match remote_cwd.as_deref() {
                    Some(rcwd) => remote
                        .path
                        .strip_prefix(rcwd.trim_end_matches('/'))
                        .map(|s| s.trim_start_matches('/').to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| remote.path.clone()),
                    None => remote.path.clone(),
                };
                let remote_path_ref = std::path::Path::new(&remote.path);
                let language = if remote.language == "text" {
                    infer_language_from_path(remote_path_ref)
                } else {
                    remote.language
                };
                if let Some((kind, mime)) = media_metadata_for_path(remote_path_ref) {
                    return Ok(WorkspaceFileContent {
                        path: remote.path,
                        relative_path: rel,
                        content: String::new(),
                        size_bytes: remote.size_bytes,
                        truncated: false,
                        is_binary: true,
                        language,
                        image_data_url: None,
                        media_kind: Some(kind.to_string()),
                        mime_type: Some(mime.to_string()),
                    });
                }
                return Ok(WorkspaceFileContent {
                    path: remote.path,
                    relative_path: rel,
                    content: remote.content,
                    size_bytes: remote.size_bytes,
                    truncated: remote.truncated,
                    is_binary: remote.is_binary,
                    language,
                    image_data_url: remote.image_data_url,
                    media_kind: None,
                    mime_type: None,
                });
            }
            Err(err) => {
                if target.is_current_agent {
                    current_agent_err = Some(err);
                }
            }
        }
    }

    // Fallback to Devin Cloud session attachments (if the file was attached to a Devin session).
    let (devin_att, devin_err) = download_devin_fallback_attachment(
        db,
        secret_store,
        &session,
        project.as_ref(),
        &path,
        10 * 1024 * 1024,
    )
    .await;
    if let Some(dl) = devin_att {
        return Ok(devin_attachment_to_workspace_content(&path, dl));
    }

    Err(current_agent_err.or(devin_err).unwrap_or(local_err))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileDownload {
    pub name: String,
    pub mime_type: String,
    pub base64_data: String,
    pub size_bytes: u64,
}

pub fn strip_windows_verbatim_prefix(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy().to_string();
    #[cfg(windows)]
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    raw
}

fn download_mime_for_path(path: &std::path::Path) -> String {
    if let Some(img) = image_mime_for_path(path) {
        return img.to_string();
    }
    if let Some((_, media_mime)) = media_metadata_for_path(path) {
        return media_mime.to_string();
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "json" => "application/json".to_string(),
        "html" | "htm" => "text/html;charset=utf-8".to_string(),
        "csv" => "text/csv;charset=utf-8".to_string(),
        "svg" => "image/svg+xml".to_string(),
        "pdf" => "application/pdf".to_string(),
        "md" | "markdown" | "txt" | "ts" | "tsx" | "js" | "jsx" | "rs" | "py" | "css" | "scss"
        | "toml" | "yaml" | "yml" | "xml" | "sh" | "ps1" | "sql" | "log" => {
            "text/plain;charset=utf-8".to_string()
        }
        _ => "application/octet-stream".to_string(),
    }
}

pub fn resolve_workspace_path_at(
    working_dir: &str,
    requested_path: &str,
    allow_dir: bool,
) -> Result<std::path::PathBuf, String> {
    resolve_workspace_path_at_with_extra_image_dirs(working_dir, requested_path, allow_dir, &[])
}

pub fn resolve_workspace_path_at_with_extra_image_dirs(
    working_dir: &str,
    requested_path: &str,
    allow_dir: bool,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let norm_req = normalize_requested_workspace_path(requested_path);
    if norm_req.is_empty() {
        return Err("File path cannot be empty".to_string());
    }

    let root = std::fs::canonicalize(working_dir)
        .map_err(|e| format!("Failed to resolve workspace directory: {}", e))?;
    let req_p = std::path::PathBuf::from(&norm_req);
    let req_has_parent_dir = req_p
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir));
    let is_lexical_workspace_child = !req_p.is_absolute()
        && req_p.components().all(|c| {
            matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        });
    let mut candidate = if req_p.is_absolute() {
        req_p
    } else {
        root.join(req_p)
    };
    if !candidate.exists()
        && !std::path::Path::new(&norm_req).is_absolute()
        && !norm_req.contains('/')
        && !norm_req.contains('\\')
    {
        let matches = list_workspace_files(working_dir, Some(&norm_req), 20);
        let lower_req = norm_req.to_lowercase();
        let best = matches
            .into_iter()
            .filter(|rel| {
                std::path::Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.to_lowercase() == lower_req)
                    .unwrap_or(false)
            })
            .min_by_key(|rel| {
                let exact = std::path::Path::new(rel)
                    .file_name()
                    .and_then(|n| n.to_str())
                    == Some(norm_req.as_str());
                (if exact { 0 } else { 1 }, rel.len())
            });
        if let Some(rel) = best {
            candidate = root.join(rel);
        }
    }
    let canonical = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("Failed to resolve '{}': {}", norm_req, e))?;

    let allowed_external = !req_has_parent_dir
        && (is_allowed_external_image_path(&canonical, extra_image_dirs)
            || is_allowed_teamwork_artifact_path(&canonical)
            || is_allowed_agent_artifact_path(&canonical));
    if !canonical.starts_with(&root) && !is_lexical_workspace_child && !allowed_external {
        return Err("Path is outside the workspace directory".to_string());
    }

    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Failed to stat '{}': {}", norm_req, e))?;
    if !meta.is_file() && !(allow_dir && meta.is_dir()) {
        return Err("Selected path is not a file".to_string());
    }

    Ok(canonical)
}

pub fn resolve_workspace_path_with_fallback(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    requested_path: &str,
    allow_dir: bool,
) -> Result<std::path::PathBuf, String> {
    resolve_workspace_path_with_fallback_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        requested_path,
        allow_dir,
        &[],
    )
}

pub fn resolve_workspace_path_with_fallback_and_extra_image_dirs(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    requested_path: &str,
    allow_dir: bool,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let primary_err = match resolve_workspace_path_at_with_extra_image_dirs(
        working_dir,
        requested_path,
        allow_dir,
        extra_image_dirs,
    ) {
        Ok(p) => return Ok(p),
        Err(err) => err,
    };

    let Some(parent_dir) = fallback_project_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(primary_err);
    };

    let norm_req = normalize_requested_workspace_path(requested_path);
    if !norm_req.is_empty() && std::path::Path::new(&norm_req).is_absolute() {
        if let (Ok(parent_root), Ok(req_canonical)) = (
            std::fs::canonicalize(parent_dir),
            std::fs::canonicalize(&norm_req),
        ) {
            if let Ok(rel) = req_canonical.strip_prefix(&parent_root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !rel_str.is_empty() {
                    if let Ok(p) = resolve_workspace_path_at_with_extra_image_dirs(
                        working_dir,
                        &rel_str,
                        allow_dir,
                        extra_image_dirs,
                    ) {
                        return Ok(p);
                    }
                }
            }
        }
    }

    resolve_workspace_path_at_with_extra_image_dirs(
        parent_dir,
        requested_path,
        allow_dir,
        extra_image_dirs,
    )
    .map_err(|_| primary_err)
}

pub fn resolve_workspace_path_with_roots(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    additional_allowed_roots: &[String],
    requested_path: &str,
    allow_dir: bool,
) -> Result<std::path::PathBuf, String> {
    resolve_workspace_path_with_roots_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        additional_allowed_roots,
        requested_path,
        allow_dir,
        &[],
    )
}

pub fn resolve_workspace_path_with_roots_and_extra_image_dirs(
    working_dir: &str,
    fallback_project_dir: Option<&str>,
    additional_allowed_roots: &[String],
    requested_path: &str,
    allow_dir: bool,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let primary_err = match resolve_workspace_path_with_fallback_and_extra_image_dirs(
        working_dir,
        fallback_project_dir,
        requested_path,
        allow_dir,
        extra_image_dirs,
    ) {
        Ok(p) => return Ok(p),
        Err(err) => err,
    };

    let mut saw_outside_err = false;
    for extra_root in additional_allowed_roots {
        let trimmed = extra_root.trim();
        if trimmed.is_empty() {
            continue;
        }
        match resolve_workspace_path_at_with_extra_image_dirs(
            trimmed,
            requested_path,
            allow_dir,
            extra_image_dirs,
        ) {
            Ok(p) => return Ok(p),
            Err(err) => {
                if err.contains("outside the workspace directory") {
                    saw_outside_err = true;
                }
            }
        }
    }

    if saw_outside_err && !primary_err.contains("outside the workspace directory") {
        return Err("Path is outside the workspace directory".to_string());
    }
    Err(primary_err)
}

pub fn read_workspace_file_for_download_at(
    working_dir: &str,
    requested_path: &str,
) -> Result<WorkspaceFileDownload, String> {
    const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
    let canonical = resolve_workspace_path_at(working_dir, requested_path, false)?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Failed to stat '{}': {}", requested_path, e))?;
    let size_bytes = meta.len();
    if size_bytes > MAX_DOWNLOAD_BYTES {
        return Err(format!(
            "File exceeds {} MB download limit ({} bytes)",
            MAX_DOWNLOAD_BYTES / (1024 * 1024),
            size_bytes
        ));
    }
    let raw_bytes = std::fs::read(&canonical)
        .map_err(|e| format!("Failed to read '{}': {}", requested_path, e))?;
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download")
        .to_string();
    Ok(WorkspaceFileDownload {
        name,
        mime_type: download_mime_for_path(&canonical),
        base64_data: encode_base64(&raw_bytes),
        size_bytes,
    })
}

#[derive(Debug, Clone)]
pub struct SessionWorkspaceRoots {
    pub working_dir: String,
    pub fallback_project_dir: Option<String>,
    pub additional_allowed_roots: Vec<String>,
}

fn is_workspace_captain_session(session: &Session) -> bool {
    session
        .session_kind
        .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN)
        && session
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
}

/// Resolves the allowed workspace roots for `session`.
///
/// - Standard sessions & Project Captains: `(session working_dir, optional project working_dir)`
///   with no additional roots.
/// - Workspace Captain sessions (`session_kind == "captain"` and `project_id IS NULL`):
///   also includes all registered Helix project `working_dir`s and active child workstream
///   worktree paths so the File Browser can open/preview/download files across projects.
pub async fn resolve_allowed_workspace_roots_for_session(
    db: &Db,
    session: &Session,
    project: Option<&Project>,
) -> SessionWorkspaceRoots {
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let working_dir = resolve_session_working_dir(session, project, &agent_config);
    let fallback_project_dir = project.and_then(|p| {
        let trimmed = p.working_dir.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });

    let mut additional_allowed_roots = Vec::new();
    if is_workspace_captain_session(session) {
        let mut seen = std::collections::HashSet::new();
        let norm_primary = working_dir.trim().to_string();
        if !norm_primary.is_empty() {
            seen.insert(norm_primary);
        }

        let project_dirs: Vec<String> = sqlx::query_scalar(
            "SELECT working_dir FROM projects \
             WHERE working_dir IS NOT NULL AND TRIM(working_dir) != ''",
        )
        .fetch_all(db)
        .await
        .unwrap_or_default();

        let child_worktree_dirs: Vec<String> = sqlx::query_scalar(
            "SELECT worktree_path FROM sessions \
             WHERE parent_session_id = ? AND worktree_path IS NOT NULL AND TRIM(worktree_path) != ''",
        )
        .bind(&session.id)
        .fetch_all(db)
        .await
        .unwrap_or_default();

        for dir in project_dirs.into_iter().chain(child_worktree_dirs) {
            let trimmed = dir.trim().to_string();
            if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
                additional_allowed_roots.push(trimmed);
            }
        }
    }

    SessionWorkspaceRoots {
        working_dir,
        fallback_project_dir,
        additional_allowed_roots,
    }
}

pub async fn resolve_session_workspace_path(
    db: &Db,
    session_id: String,
    path: String,
) -> Result<String, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let roots = resolve_allowed_workspace_roots_for_session(db, &session, project.as_ref()).await;
    let canonical = resolve_workspace_path_with_roots(
        &roots.working_dir,
        roots.fallback_project_dir.as_deref(),
        &roots.additional_allowed_roots,
        &path,
        true,
    )?;
    Ok(strip_windows_verbatim_prefix(&canonical))
}

pub fn read_workspace_file_for_download_for_dir(
    dir: &str,
    path: &str,
) -> Result<WorkspaceFileDownload, String> {
    read_workspace_file_for_download_for_dir_with_extra_image_dirs(dir, path, &[])
}

pub fn read_workspace_file_for_download_for_dir_with_extra_image_dirs(
    dir: &str,
    path: &str,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileDownload, String> {
    const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
    let canonical = resolve_workspace_path_with_fallback_and_extra_image_dirs(
        dir,
        None,
        path,
        false,
        extra_image_dirs,
    )?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Failed to stat '{}': {}", path, e))?;
    let size_bytes = meta.len();
    if size_bytes > MAX_DOWNLOAD_BYTES {
        return Err(format!(
            "File '{}' is too large to download ({} bytes, max {} bytes)",
            path,
            size_bytes,
            MAX_DOWNLOAD_BYTES
        ));
    }
    let bytes = std::fs::read(&canonical)
        .map_err(|e| format!("Failed to read '{}': {}", path, e))?;
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let mime_type = download_mime_for_path(&canonical);
    Ok(WorkspaceFileDownload {
        name,
        mime_type,
        base64_data: encode_base64(&bytes),
        size_bytes: bytes.len() as u64,
    })
}

pub async fn read_session_workspace_file_for_download_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileDownload, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::read_remote_session_workspace_file_for_download(
            db,
            acp_manager,
            &session,
            path,
        )
        .await;
    }
    let extra_image_dirs = acp_manager.allowed_screenshot_image_dirs();
    read_session_workspace_file_for_download_with_secrets_and_extra_image_dirs(
        db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
        &extra_image_dirs,
    )
    .await
}

pub async fn read_session_workspace_file_for_download(
    db: &Db,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileDownload, String> {
    read_session_workspace_file_for_download_with_secrets(db, None, session_id, path).await
}

pub async fn read_session_workspace_file_for_download_with_secrets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
) -> Result<WorkspaceFileDownload, String> {
    read_session_workspace_file_for_download_with_secrets_and_extra_image_dirs(
        db,
        secret_store,
        session_id,
        path,
        &[],
    )
    .await
}

async fn read_session_workspace_file_for_download_with_secrets_and_extra_image_dirs(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
    extra_image_dirs: &[std::path::PathBuf],
) -> Result<WorkspaceFileDownload, String> {
    // Workspace downloads are served over base64-over-JSON RPCs, so keep a
    // bounded (but high) ceiling to avoid unbounded memory usage. Remote fallback
    // helpers still take a byte limit, so pass the same bounded value.
    const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let roots = resolve_allowed_workspace_roots_for_session(db, &session, project.as_ref()).await;

    if crate::acp::devin_api::parse_devin_attachment_url(&path).is_some() {
        let (att, devin_err) = download_devin_fallback_attachment(
            db,
            secret_store,
            &session,
            project.as_ref(),
            &path,
            MAX_DOWNLOAD_BYTES,
        )
        .await;
        if let Some(dl) = att {
            return Ok(WorkspaceFileDownload {
                name: dl.name,
                mime_type: dl.mime_type,
                base64_data: encode_base64(&dl.bytes),
                size_bytes: dl.size_bytes,
            });
        }
        return Err(devin_err.unwrap_or_else(|| {
            format!("Failed to download Devin attachment '{}'", path)
        }));
    }

    let local_err = match resolve_workspace_path_with_roots_and_extra_image_dirs(
        &roots.working_dir,
        roots.fallback_project_dir.as_deref(),
        &roots.additional_allowed_roots,
        &path,
        false,
        extra_image_dirs,
    ) {
        Ok(canonical) => {
            // Enforce the 200 MB cap on local workspace downloads so files over
            // the limit are rejected before being read into memory + base64.
            let meta = std::fs::metadata(&canonical)
                .map_err(|e| format!("Failed to stat '{}': {}", path, e))?;
            let size_bytes = meta.len();
            if size_bytes > MAX_DOWNLOAD_BYTES {
                return Err(format!(
                    "File '{}' is too large to download ({} bytes, max {} bytes)",
                    path,
                    size_bytes,
                    MAX_DOWNLOAD_BYTES
                ));
            }
            let raw_bytes = std::fs::read(&canonical)
                .map_err(|e| format!("Failed to read '{}': {}", path, e))?;
            let name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("download")
                .to_string();
            return Ok(WorkspaceFileDownload {
                name,
                mime_type: download_mime_for_path(&canonical),
                base64_data: encode_base64(&raw_bytes),
                size_bytes,
            });
        }
        Err(err) => err,
    };

    let remote_cwd = resolve_remote_unix_cwd(&session, project.as_ref());
    let hermes_targets = resolve_hermes_fallback_targets(db, secret_store, &session).await;
    let mut current_agent_err: Option<String> = None;

    for target in hermes_targets {
        let hermes_sid = if target.is_current_agent {
            session.acp_session_id.as_deref()
        } else {
            None
        };
        match crate::acp::hermes_gateway::download_remote_file(
            &target.config,
            &path,
            remote_cwd.as_deref(),
            hermes_sid,
            MAX_DOWNLOAD_BYTES,
        )
        .await
        {
            Ok(remote) => {
                return Ok(WorkspaceFileDownload {
                    name: remote.name,
                    mime_type: remote.mime_type,
                    base64_data: encode_base64(&remote.bytes),
                    size_bytes: remote.size_bytes,
                });
            }
            Err(err) => {
                if target.is_current_agent {
                    current_agent_err = Some(err);
                }
            }
        }
    }

    let (devin_att, devin_err) = download_devin_fallback_attachment(
        db,
        secret_store,
        &session,
        project.as_ref(),
        &path,
        MAX_DOWNLOAD_BYTES,
    )
    .await;
    if let Some(dl) = devin_att {
        return Ok(WorkspaceFileDownload {
            name: dl.name,
            mime_type: dl.mime_type,
            base64_data: encode_base64(&dl.bytes),
            size_bytes: dl.size_bytes,
        });
    }

    Err(current_agent_err.or(devin_err).unwrap_or(local_err))
}

/// Parses an RFC 7233/9110 HTTP `Range` header for a resource of `total_size` bytes.
///
/// - Returns `Ok(None)` if the header does not use the `bytes` range unit (ignored per RFC).
/// - Returns `Ok(Some((start, end)))` for a satisfiable inclusive byte range `[start, end]`,
///   clamping `end` to `total_size - 1`.
/// - Returns `Err(())` for unsatisfiable or malformed `bytes=` ranges so callers can respond
///   with `416 Range Not Satisfiable`.
pub fn parse_http_byte_range(range_header: &str, total_size: u64) -> Result<Option<(u64, u64)>, ()> {
    let trimmed = range_header.trim();
    let Some((unit, spec_raw)) = trimmed.split_once('=') else {
        return Ok(None);
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return Ok(None);
    }
    if total_size == 0 {
        return Err(());
    }
    let spec = spec_raw.trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(());
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Err(());
    };
    let start_str = start_raw.trim();
    let end_str = end_raw.trim();

    if start_str.is_empty() && end_str.is_empty() {
        return Err(());
    }

    if start_str.is_empty() {
        // Suffix range: bytes=-<suffix_length>
        let suffix: u64 = end_str.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total_size.saturating_sub(suffix);
        return Ok(Some((start, total_size - 1)));
    }

    let start: u64 = start_str.parse().map_err(|_| ())?;
    if start >= total_size {
        return Err(());
    }

    if end_str.is_empty() {
        return Ok(Some((start, total_size - 1)));
    }

    let end_parsed: u64 = end_str.parse().map_err(|_| ())?;
    if start > end_parsed {
        return Err(());
    }
    let end = end_parsed.min(total_size - 1);
    Ok(Some((start, end)))
}

fn is_open_ended_byte_range(range_header: &str) -> bool {
    let trimmed = range_header.trim();
    let Some((unit, spec_raw)) = trimmed.split_once('=') else {
        return false;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return false;
    }
    let Some((start_raw, end_raw)) = spec_raw.trim().split_once('-') else {
        return false;
    };
    !start_raw.trim().is_empty() && end_raw.trim().is_empty()
}

#[derive(Debug, Clone)]
pub enum WorkspaceMediaSource {
    LocalFile {
        path: std::path::PathBuf,
        size_bytes: u64,
        mime_type: String,
    },
    InMemory {
        bytes: Vec<u8>,
        mime_type: String,
    },
}

impl WorkspaceMediaSource {
    pub fn size_bytes(&self) -> u64 {
        match self {
            Self::LocalFile { size_bytes, .. } => *size_bytes,
            Self::InMemory { bytes, .. } => bytes.len() as u64,
        }
    }

    pub fn mime_type(&self) -> &str {
        match self {
            Self::LocalFile { mime_type, .. } => mime_type,
            Self::InMemory { mime_type, .. } => mime_type,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaRangeResponse {
    Full {
        bytes: Vec<u8>,
        total_size: u64,
        mime_type: String,
    },
    Partial {
        bytes: Vec<u8>,
        start: u64,
        end: u64,
        total_size: u64,
        mime_type: String,
    },
    RangeNotSatisfiable {
        total_size: u64,
        mime_type: String,
    },
}

pub async fn resolve_session_workspace_media_source(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
) -> Result<WorkspaceMediaSource, String> {
    const MAX_REMOTE_MEDIA_BYTES: u64 = 100 * 1024 * 1024;
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };

    if crate::acp::devin_api::parse_devin_attachment_url(&path).is_some() {
        let (att, devin_err) = download_devin_fallback_attachment(
            db,
            secret_store,
            &session,
            project.as_ref(),
            &path,
            MAX_REMOTE_MEDIA_BYTES,
        )
        .await;
        if let Some(dl) = att {
            let mime_type = if dl.mime_type.is_empty()
                || dl.mime_type.eq_ignore_ascii_case("application/octet-stream")
            {
                download_mime_for_path(std::path::Path::new(&dl.name))
            } else {
                dl.mime_type
            };
            return Ok(WorkspaceMediaSource::InMemory {
                bytes: dl.bytes,
                mime_type,
            });
        }
        return Err(devin_err.unwrap_or_else(|| {
            format!("Failed to download Devin attachment '{}'", path)
        }));
    }

    let roots = resolve_allowed_workspace_roots_for_session(db, &session, project.as_ref()).await;
    let local_err = match resolve_workspace_path_with_roots(
        &roots.working_dir,
        roots.fallback_project_dir.as_deref(),
        &roots.additional_allowed_roots,
        &path,
        false,
    ) {
        Ok(canonical) => {
            let meta = std::fs::metadata(&canonical)
                .map_err(|e| format!("Failed to stat '{}': {}", path, e))?;
            return Ok(WorkspaceMediaSource::LocalFile {
                size_bytes: meta.len(),
                mime_type: download_mime_for_path(&canonical),
                path: canonical,
            });
        }
        Err(err) => {
            if err.contains("outside the workspace directory") || err.contains("cannot be empty") {
                return Err(err);
            }
            err
        }
    };

    let remote_cwd = resolve_remote_unix_cwd(&session, project.as_ref());
    let hermes_targets = resolve_hermes_fallback_targets(db, secret_store, &session).await;
    let mut current_agent_err: Option<String> = None;

    for target in hermes_targets {
        let hermes_sid = if target.is_current_agent {
            session.acp_session_id.as_deref()
        } else {
            None
        };
        match crate::acp::hermes_gateway::download_remote_file(
            &target.config,
            &path,
            remote_cwd.as_deref(),
            hermes_sid,
            MAX_REMOTE_MEDIA_BYTES,
        )
        .await
        {
            Ok(remote) => {
                let mime_type = if remote.mime_type.is_empty()
                    || remote.mime_type.eq_ignore_ascii_case("application/octet-stream")
                {
                    download_mime_for_path(std::path::Path::new(&remote.name))
                } else {
                    remote.mime_type
                };
                return Ok(WorkspaceMediaSource::InMemory {
                    bytes: remote.bytes,
                    mime_type,
                });
            }
            Err(err) => {
                if target.is_current_agent {
                    current_agent_err = Some(err);
                }
            }
        }
    }

    let (devin_att, devin_err) = download_devin_fallback_attachment(
        db,
        secret_store,
        &session,
        project.as_ref(),
        &path,
        MAX_REMOTE_MEDIA_BYTES,
    )
    .await;
    if let Some(dl) = devin_att {
        let mime_type = if dl.mime_type.is_empty()
            || dl.mime_type.eq_ignore_ascii_case("application/octet-stream")
        {
            download_mime_for_path(std::path::Path::new(&dl.name))
        } else {
            dl.mime_type
        };
        return Ok(WorkspaceMediaSource::InMemory {
            bytes: dl.bytes,
            mime_type,
        });
    }

    Err(current_agent_err.or(devin_err).unwrap_or(local_err))
}

pub async fn read_media_source_range_chunk(
    source: &WorkspaceMediaSource,
    range_header: Option<&str>,
    max_open_chunk_bytes: Option<u64>,
) -> Result<MediaRangeResponse, String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let total_size = source.size_bytes();
    let mime_type = source.mime_type().to_string();

    if let Some(raw_range) = range_header.map(str::trim).filter(|s| !s.is_empty()) {
        match parse_http_byte_range(raw_range, total_size) {
            Err(()) => {
                return Ok(MediaRangeResponse::RangeNotSatisfiable {
                    total_size,
                    mime_type,
                });
            }
            Ok(Some((start, mut end))) => {
                if is_open_ended_byte_range(raw_range) {
                    if let Some(cap) = max_open_chunk_bytes.filter(|c| *c > 0) {
                        end = end
                            .min(start.saturating_add(cap - 1))
                            .min(total_size - 1);
                    }
                }
                let len = end - start + 1;
                let bytes = match source {
                    WorkspaceMediaSource::LocalFile { path, .. } => {
                        let mut file = tokio::fs::File::open(path)
                            .await
                            .map_err(|e| format!("Failed to open media file: {}", e))?;
                        file.seek(std::io::SeekFrom::Start(start))
                            .await
                            .map_err(|e| format!("Failed to seek media file: {}", e))?;
                        let mut buf = Vec::with_capacity(len.min(4 * 1024 * 1024) as usize);
                        file.take(len)
                            .read_to_end(&mut buf)
                            .await
                            .map_err(|e| format!("Failed to read media chunk: {}", e))?;
                        buf
                    }
                    WorkspaceMediaSource::InMemory { bytes, .. } => {
                        bytes[start as usize..=end as usize].to_vec()
                    }
                };
                return Ok(MediaRangeResponse::Partial {
                    bytes,
                    start,
                    end,
                    total_size,
                    mime_type,
                });
            }
            Ok(None) => {}
        }
    }

    let bytes = match source {
        WorkspaceMediaSource::LocalFile { path, .. } => tokio::fs::read(path)
            .await
            .map_err(|e| format!("Failed to read media file: {}", e))?,
        WorkspaceMediaSource::InMemory { bytes, .. } => bytes.clone(),
    };

    Ok(MediaRangeResponse::Full {
        bytes,
        total_size,
        mime_type,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedDownloadResult {
    pub saved_path: String,
    pub file_name: String,
    pub size_bytes: u64,
}

pub fn copy_file_to_dir_unique(
    src: &std::path::Path,
    dest_dir: &std::path::Path,
) -> Result<SavedDownloadResult, String> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Failed to create Downloads directory: {}", e))?;

    let orig_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("download");
    let stem = std::path::Path::new(orig_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(orig_name);
    let ext = std::path::Path::new(orig_name)
        .extension()
        .and_then(|e| e.to_str());

    let mut candidate_name = orig_name.to_string();
    let mut dest_path = dest_dir.join(&candidate_name);
    let mut counter: usize = 1;
    while dest_path.exists() {
        candidate_name = match ext {
            Some(e) if !e.is_empty() => format!("{} ({}).{}", stem, counter, e),
            _ => format!("{} ({})", stem, counter),
        };
        dest_path = dest_dir.join(&candidate_name);
        counter += 1;
    }

    let size_bytes = std::fs::copy(src, &dest_path)
        .map_err(|e| format!("Failed to copy file to Downloads: {}", e))?;

    Ok(SavedDownloadResult {
        saved_path: strip_windows_verbatim_prefix(&dest_path),
        file_name: candidate_name,
        size_bytes,
    })
}

pub fn write_bytes_to_dir_unique(
    orig_name: &str,
    bytes: &[u8],
    dest_dir: &std::path::Path,
) -> Result<SavedDownloadResult, String> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Failed to create Downloads directory: {}", e))?;

    let clean_name = std::path::Path::new(orig_name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("download");
    let stem = std::path::Path::new(clean_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(clean_name);
    let ext = std::path::Path::new(clean_name)
        .extension()
        .and_then(|e| e.to_str());

    let mut candidate_name = clean_name.to_string();
    let mut dest_path = dest_dir.join(&candidate_name);
    let mut counter: usize = 1;
    while dest_path.exists() {
        candidate_name = match ext {
            Some(e) if !e.is_empty() => format!("{} ({}).{}", stem, counter, e),
            _ => format!("{} ({})", stem, counter),
        };
        dest_path = dest_dir.join(&candidate_name);
        counter += 1;
    }

    std::fs::write(&dest_path, bytes)
        .map_err(|e| format!("Failed to write file to Downloads: {}", e))?;

    Ok(SavedDownloadResult {
        saved_path: strip_windows_verbatim_prefix(&dest_path),
        file_name: candidate_name,
        size_bytes: bytes.len() as u64,
    })
}

pub async fn save_session_workspace_file_to_dir(
    db: &Db,
    session_id: String,
    path: String,
    dest_dir: &std::path::Path,
) -> Result<SavedDownloadResult, String> {
    save_session_workspace_file_to_dir_with_secrets(db, None, session_id, path, dest_dir).await
}

pub async fn save_session_workspace_file_to_dir_with_secrets(
    db: &Db,
    secret_store: Option<&crate::secrets::SecretStore>,
    session_id: String,
    path: String,
    dest_dir: &std::path::Path,
) -> Result<SavedDownloadResult, String> {
    // Local saves stream to disk (no cap needed), but remote fallback helpers
    // take a byte limit, so pass a bounded (but high) ceiling.
    const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let roots = resolve_allowed_workspace_roots_for_session(db, &session, project.as_ref()).await;

    if crate::acp::devin_api::parse_devin_attachment_url(&path).is_some() {
        let (att, devin_err) = download_devin_fallback_attachment(
            db,
            secret_store,
            &session,
            project.as_ref(),
            &path,
            MAX_DOWNLOAD_BYTES,
        )
        .await;
        if let Some(dl) = att {
            return write_bytes_to_dir_unique(&dl.name, &dl.bytes, dest_dir);
        }
        return Err(devin_err.unwrap_or_else(|| {
            format!("Failed to download Devin attachment '{}'", path)
        }));
    }

    let local_err = match resolve_workspace_path_with_roots(
        &roots.working_dir,
        roots.fallback_project_dir.as_deref(),
        &roots.additional_allowed_roots,
        &path,
        false,
    ) {
        Ok(canonical) => return copy_file_to_dir_unique(&canonical, dest_dir),
        Err(err) => err,
    };

    let remote_cwd = resolve_remote_unix_cwd(&session, project.as_ref());
    let hermes_targets = resolve_hermes_fallback_targets(db, secret_store, &session).await;
    let mut current_agent_err: Option<String> = None;

    for target in hermes_targets {
        let hermes_sid = if target.is_current_agent {
            session.acp_session_id.as_deref()
        } else {
            None
        };
        match crate::acp::hermes_gateway::download_remote_file(
            &target.config,
            &path,
            remote_cwd.as_deref(),
            hermes_sid,
            MAX_DOWNLOAD_BYTES,
        )
        .await
        {
            Ok(remote) => {
                return write_bytes_to_dir_unique(&remote.name, &remote.bytes, dest_dir);
            }
            Err(err) => {
                if target.is_current_agent {
                    current_agent_err = Some(err);
                }
            }
        }
    }

    let (devin_att, devin_err) = download_devin_fallback_attachment(
        db,
        secret_store,
        &session,
        project.as_ref(),
        &path,
        MAX_DOWNLOAD_BYTES,
    )
    .await;
    if let Some(dl) = devin_att {
        return write_bytes_to_dir_unique(&dl.name, &dl.bytes, dest_dir);
    }

    Err(current_agent_err.or(devin_err).unwrap_or(local_err))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeEntry {
    pub path: String,
    pub status: String,
    pub added: usize,
    pub removed: usize,
    pub diff: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pruned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_omitted_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WorkspaceSnapshot {
    pub is_git: bool,
    pub repo_root: String,
    pub working_dir: String,
    pub head_commit: Option<String>,
    pub file_contents: HashMap<String, String>,
}

fn git_command(dir: &str) -> std::process::Command {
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

fn read_git_head_commit(repo_root: &str) -> Option<String> {
    let out = git_command(repo_root)
        .args(["rev-parse", "--verify", "HEAD"])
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

fn read_git_status_paths(dir: &str) -> Vec<(String, String)> {
    let Ok(output) = git_command(dir)
        .args(["status", "--porcelain=v1", "-uall"])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut out = Vec::new();
    for line in text.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let mut raw_path = line[3..].trim();
        if let Some((_, dest)) = raw_path.split_once(" -> ") {
            raw_path = dest.trim();
        }
        let path = raw_path.trim_matches('"').replace('\\', "/");
        if !path.is_empty() {
            out.push((code.to_string(), path));
        }
    }
    out
}

fn read_git_committed_diff_paths(
    repo_root: &str,
    old_head: Option<&str>,
    new_head: &str,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Some(old) = old_head {
        let Ok(output) = git_command(repo_root)
            .args(["diff", "--name-status", old, new_head])
            .output()
        else {
            return out;
        };
        if !output.status.success() {
            return out;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 2 {
                let status = parts[0].trim();
                let path = parts
                    .last()
                    .copied()
                    .unwrap_or("")
                    .trim_matches('"')
                    .replace('\\', "/");
                if !path.is_empty() {
                    out.push((status.to_string(), path));
                }
            }
        }
    } else {
        let Ok(output) = git_command(repo_root)
            .args(["ls-tree", "-r", "--name-only", new_head])
            .output()
        else {
            return out;
        };
        if !output.status.success() {
            return out;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let path = line.trim().trim_matches('"').replace('\\', "/");
            if !path.is_empty() {
                out.push(("A".to_string(), path));
            }
        }
    }
    out
}

fn snapshot_plain_directory(dir: &str) -> HashMap<String, String> {
    const IGNORED_DIRS: &[&str] = &[
        ".git",
        "node_modules",
        "target",
        "dist",
        "build",
        ".next",
        ".turbo",
        "vendor",
        ".venv",
        "__pycache__",
    ];
    const MAX_DEPTH: usize = 6;
    const MAX_FILES: usize = 500;

    let root = std::path::PathBuf::from(dir);
    let mut map = HashMap::new();
    if !root.is_dir() {
        return map;
    }

    let mut stack = vec![(root.clone(), 0usize)];
    while let Some((current, depth)) = stack.pop() {
        if map.len() >= MAX_FILES {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            if map.len() >= MAX_FILES {
                break;
            }
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if path.is_dir() {
                if depth < MAX_DEPTH && !IGNORED_DIRS.contains(&name) {
                    stack.push((path, depth + 1));
                }
            } else if path.is_file() {
                let Ok(rel) = path.strip_prefix(&root) else {
                    continue;
                };
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if let Ok(bytes) = std::fs::read(&path) {
                    if bytes.len() <= 256 * 1024 && !bytes.contains(&0) {
                        map.insert(rel_str, String::from_utf8_lossy(&bytes).into_owned());
                    }
                }
            }
        }
    }
    map
}

pub fn snapshot_workspace(working_dir: &str) -> Option<WorkspaceSnapshot> {
    let trimmed = working_dir.trim();
    if trimmed.is_empty() || !std::path::Path::new(trimmed).is_dir() {
        return None;
    }

    if let Ok(root_out) = git_command(trimmed)
        .args(["rev-parse", "--show-toplevel"])
        .output()
    {
        if root_out.status.success() {
            let repo_root = String::from_utf8_lossy(&root_out.stdout)
                .trim()
                .to_string();
            if !repo_root.is_empty() {
                let head_commit = read_git_head_commit(&repo_root);
                let mut file_contents = HashMap::new();
                for (_code, rel_path) in read_git_status_paths(&repo_root) {
                    let full = std::path::Path::new(&repo_root).join(&rel_path);
                    if let Ok(bytes) = std::fs::read(&full) {
                        if bytes.len() <= 256 * 1024 && !bytes.contains(&0) {
                            file_contents.insert(
                                rel_path,
                                String::from_utf8_lossy(&bytes).into_owned(),
                            );
                        }
                    }
                }
                return Some(WorkspaceSnapshot {
                    is_git: true,
                    repo_root,
                    working_dir: trimmed.to_string(),
                    head_commit,
                    file_contents,
                });
            }
        }
    }

    let file_contents = snapshot_plain_directory(trimmed);
    Some(WorkspaceSnapshot {
        is_git: false,
        repo_root: trimmed.to_string(),
        working_dir: trimmed.to_string(),
        head_commit: None,
        file_contents,
    })
}

fn read_git_ref_file(repo_root: &str, git_ref: &str, rel_path: &str) -> Option<String> {
    let spec = format!("{}:{}", git_ref, rel_path);
    let out = git_command(repo_root).args(["show", &spec]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    if out.stdout.len() > 256 * 1024 || out.stdout.contains(&0) {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn compute_simple_unified_diff(old_text: &str, new_text: &str) -> (usize, usize, String) {
    let old_lines: Vec<&str> = old_text.lines().collect();
    let new_lines: Vec<&str> = new_text.lines().collect();

    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }

    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix
        && new_end > prefix
        && old_lines[old_end - 1] == new_lines[new_end - 1]
    {
        old_end -= 1;
        new_end -= 1;
    }

    let removed_slice = &old_lines[prefix..old_end];
    let added_slice = &new_lines[prefix..new_end];
    if removed_slice.is_empty() && added_slice.is_empty() {
        return (0, 0, String::new());
    }

    let ctx_start = prefix.saturating_sub(3);
    let ctx_after_end_old = (old_end + 3).min(old_lines.len());
    let ctx_after_end_new = (new_end + 3).min(new_lines.len());

    let old_count = ctx_after_end_old - ctx_start;
    let new_count = ctx_after_end_new - ctx_start;

    let mut diff_lines = Vec::new();
    diff_lines.push(format!(
        "@@ -{},{} +{},{} @@",
        ctx_start + 1,
        old_count,
        ctx_start + 1,
        new_count
    ));
    for line in &old_lines[ctx_start..prefix] {
        diff_lines.push(format!(" {}", line));
    }
    for line in removed_slice {
        diff_lines.push(format!("-{}", line));
    }
    for line in added_slice {
        diff_lines.push(format!("+{}", line));
    }
    for line in &old_lines[old_end..ctx_after_end_old] {
        diff_lines.push(format!(" {}", line));
    }

    (added_slice.len(), removed_slice.len(), diff_lines.join("\n"))
}

pub fn compute_turn_file_changes(snapshot: &WorkspaceSnapshot) -> Vec<FileChangeEntry> {
    if !snapshot.is_git {
        let after = snapshot_plain_directory(&snapshot.working_dir);
        let mut all_paths = std::collections::BTreeSet::new();
        for k in snapshot.file_contents.keys() {
            all_paths.insert(k.clone());
        }
        for k in after.keys() {
            all_paths.insert(k.clone());
        }

        let mut results = Vec::new();
        for rel_path in all_paths {
            let old_content = snapshot.file_contents.get(&rel_path).map(String::as_str);
            let new_content = after.get(&rel_path).map(String::as_str);
            let (status, added, removed, diff) = match (old_content, new_content) {
                (Some(old), Some(new)) => {
                    if old == new {
                        continue;
                    }
                    let (a, r, d) = compute_simple_unified_diff(old, new);
                    ("modified", a, r, d)
                }
                (None, Some(new)) => {
                    let (a, r, d) = compute_simple_unified_diff("", new);
                    ("added", a, r, d)
                }
                (Some(old), None) => {
                    let (a, r, d) = compute_simple_unified_diff(old, "");
                    ("deleted", a, r, d)
                }
                (None, None) => continue,
            };
            if added == 0 && removed == 0 {
                continue;
            }
            results.push(FileChangeEntry {
                path: rel_path,
                status: status.to_string(),
                added,
                removed,
                diff,
                pruned: None,
                diff_omitted_reason: None,
            });
        }
        return results;
    }

    let mut candidates: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    for (code, path) in read_git_status_paths(&snapshot.repo_root) {
        candidates.insert(path, code);
    }
    let current_head = read_git_head_commit(&snapshot.repo_root);
    if current_head != snapshot.head_commit {
        if let Some(new_head) = current_head.as_deref() {
            for (code, path) in read_git_committed_diff_paths(
                &snapshot.repo_root,
                snapshot.head_commit.as_deref(),
                new_head,
            ) {
                candidates.entry(path).or_insert(code);
            }
        }
    }
    for path in snapshot.file_contents.keys() {
        candidates.entry(path.clone()).or_insert_with(|| "M".to_string());
    }

    let mut results = Vec::new();
    for (rel_path, code) in candidates {
        let full = std::path::Path::new(&snapshot.repo_root).join(&rel_path);
        let new_content = std::fs::read(&full)
            .ok()
            .filter(|b| b.len() <= 256 * 1024 && !b.contains(&0))
            .map(|b| String::from_utf8_lossy(&b).into_owned());

        let old_content = if let Some(prev) = snapshot.file_contents.get(&rel_path) {
            Some(prev.clone())
        } else if code == "??" {
            None
        } else {
            snapshot
                .head_commit
                .as_deref()
                .and_then(|h| read_git_ref_file(&snapshot.repo_root, h, &rel_path))
        };

        let status = if code.contains('D') && new_content.is_none() {
            "deleted"
        } else if old_content.is_none() && (code == "??" || code.contains('A')) {
            "added"
        } else {
            "modified"
        };

        let (added, removed, diff) = match (old_content.as_deref(), new_content.as_deref()) {
            (Some(old), Some(new)) => {
                if old == new {
                    continue;
                }
                compute_simple_unified_diff(old, new)
            }
            (None, Some(new)) => compute_simple_unified_diff("", new),
            (Some(old), None) => compute_simple_unified_diff(old, ""),
            (None, None) => continue,
        };

        if added == 0 && removed == 0 {
            continue;
        }

        results.push(FileChangeEntry {
            path: rel_path,
            status: status.to_string(),
            added,
            removed,
            diff,
            pruned: None,
            diff_omitted_reason: None,
        });
    }

    results
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolMutationClass {
    /// Pure read/search/think/question tool that cannot mutate workspace files.
    ReadOnly,
    /// File-scoped mutating tool (edit/write/delete/move/patch/create).
    FileMutating,
    /// Shell/terminal execution, subagent delegation, or unknown tool that may
    /// mutate arbitrary files in the workspace.
    BroadlyMutating,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnFileChangeScope {
    /// Zero potentially mutating tool activity occurred during the turn.
    None,
    /// Only file-mutating tools ran and every one had extractable target paths.
    ScopedPaths(Vec<String>),
    /// Shell/terminal, subagent, unknown tool, or pathless file-mutating tool ran.
    FullWorkspace,
}

#[derive(Debug, Clone, Default)]
pub struct TrackedTurnToolCall {
    pub tool_call_id: String,
    pub kind: Option<String>,
    pub name: Option<String>,
    pub title: String,
    pub locations: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TurnMutationTracker {
    tool_calls: Vec<TrackedTurnToolCall>,
    fs_write_paths: Vec<String>,
    had_broad_mutation: bool,
}

impl TurnMutationTracker {
    pub fn record_tool_call(
        &mut self,
        tool_call_id: &str,
        kind: Option<&str>,
        name: Option<&str>,
        title: &str,
        locations: &[String],
    ) {
        if !tool_call_id.is_empty() {
            if let Some(existing) = self
                .tool_calls
                .iter_mut()
                .find(|c| c.tool_call_id == tool_call_id)
            {
                if let Some(k) = kind.map(str::trim).filter(|s| !s.is_empty()) {
                    existing.kind = Some(k.to_string());
                }
                if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
                    existing.name = Some(n.to_string());
                }
                let trimmed_title = title.trim();
                if (!trimmed_title.is_empty() && trimmed_title != "Tool call")
                    || existing.title.is_empty()
                {
                    existing.title = title.to_string();
                }
                for loc in locations {
                    let trimmed = loc.trim();
                    if !trimmed.is_empty() && !existing.locations.iter().any(|p| p == trimmed) {
                        existing.locations.push(trimmed.to_string());
                    }
                }
                return;
            }
        }

        let mut deduped = Vec::new();
        for loc in locations {
            let trimmed = loc.trim();
            if !trimmed.is_empty() && !deduped.iter().any(|p| p == trimmed) {
                deduped.push(trimmed.to_string());
            }
        }

        self.tool_calls.push(TrackedTurnToolCall {
            tool_call_id: tool_call_id.to_string(),
            kind: kind
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            name: name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            title: title.to_string(),
            locations: deduped,
        });
    }

    pub fn record_fs_write(&mut self, path: Option<&str>) {
        if let Some(p) = path.map(str::trim).filter(|s| !s.is_empty()) {
            if !self.fs_write_paths.iter().any(|existing| existing == p) {
                self.fs_write_paths.push(p.to_string());
            }
        } else {
            self.had_broad_mutation = true;
        }
    }

    pub fn record_broad_mutation(&mut self) {
        self.had_broad_mutation = true;
    }

    pub fn file_change_scope(&self) -> TurnFileChangeScope {
        if self.had_broad_mutation {
            return TurnFileChangeScope::FullWorkspace;
        }

        let mut touched_paths = self.fs_write_paths.clone();
        let mut had_file_mutation = !self.fs_write_paths.is_empty();

        for tc in &self.tool_calls {
            match classify_tool_call_mutation(tc.kind.as_deref(), tc.name.as_deref(), &tc.title) {
                ToolMutationClass::ReadOnly => {}
                ToolMutationClass::BroadlyMutating => {
                    return TurnFileChangeScope::FullWorkspace;
                }
                ToolMutationClass::FileMutating => {
                    had_file_mutation = true;
                    if tc.locations.is_empty() {
                        return TurnFileChangeScope::FullWorkspace;
                    }
                    for loc in &tc.locations {
                        if !touched_paths.iter().any(|p| p == loc) {
                            touched_paths.push(loc.clone());
                        }
                    }
                }
            }
        }

        if !had_file_mutation {
            TurnFileChangeScope::None
        } else {
            TurnFileChangeScope::ScopedPaths(touched_paths)
        }
    }
}

pub fn classify_tool_call_mutation(
    kind: Option<&str>,
    name: Option<&str>,
    title: &str,
) -> ToolMutationClass {
    if let Some(k) = kind.map(|s| s.trim().to_ascii_lowercase()) {
        match k.as_str() {
            "read" | "search" | "fetch" | "think" | "switch_mode" => {
                return ToolMutationClass::ReadOnly;
            }
            "edit" | "write" | "delete" | "move" | "create" | "patch" | "rename" => {
                return ToolMutationClass::FileMutating;
            }
            "execute" | "terminal" | "shell" | "command" | "bash" => {
                return ToolMutationClass::BroadlyMutating;
            }
            _ => {}
        }
    }

    let name_trimmed = name.map(str::trim).filter(|s| !s.is_empty());
    let from_title = name_trimmed.is_none();
    let identifier = name_trimmed.unwrap_or_else(|| title.trim());
    let low = identifier.to_ascii_lowercase();
    if low.is_empty() || low == "tool call" || low == "tool" {
        return ToolMutationClass::BroadlyMutating;
    }

    // 1. Shell / terminal / subagent / broadly-mutating tools
    if matches!(
        low.as_str(),
        "execute"
            | "exec"
            | "shell"
            | "bash"
            | "sh"
            | "zsh"
            | "fish"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "terminal"
            | "run_command"
            | "run_shell_command"
            | "run_terminal_command"
            | "run_terminal_cmd"
            | "exec_command"
            | "write_stdin"
            | "command"
            | "subagent"
            | "invoke_subagent"
            | "task"
            | "delegate"
            | "swarm"
            | "worker_dispatch"
    ) || low.starts_with("run_")
        || low.starts_with("exec_")
        || low.starts_with("terminal/")
        || low.starts_with("bash ")
        || low.starts_with("shell ")
        || low.starts_with("run ")
        || low.contains("run_command")
        || low.contains("shell_command")
        || low.contains("terminal_command")
        || low.contains("powershell")
    {
        return ToolMutationClass::BroadlyMutating;
    }

    // 2. File-mutating tools
    if matches!(
        low.as_str(),
        "edit"
            | "write"
            | "create"
            | "delete"
            | "remove"
            | "move"
            | "rename"
            | "patch"
            | "multiedit"
            | "multi_edit"
            | "str_replace"
            | "str_replace_editor"
            | "str_replace_based_edit_tool"
            | "apply_patch"
            | "apply_diff"
            | "notebook_edit"
            | "notebookedit"
            | "fs/write_text_file"
            | "write_text_file"
            | "write_file"
            | "write_to_file"
            | "edit_file"
            | "create_file"
            | "create_text_file"
            | "save_file"
            | "delete_file"
            | "remove_file"
            | "rm_file"
            | "move_file"
            | "rename_file"
            | "patch_file"
            | "update_file"
            | "modify_file"
            | "insert_text"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_file_content"
    ) || low.contains("write_file")
        || low.contains("write_to_file")
        || low.contains("write_text_file")
        || low.contains("edit_file")
        || low.contains("create_file")
        || low.contains("delete_file")
        || low.contains("remove_file")
        || low.contains("move_file")
        || low.contains("rename_file")
        || low.contains("patch_file")
        || low.contains("apply_patch")
        || low.contains("replace_file")
        || low.contains("str_replace")
        || low.contains("notebook_edit")
        || (from_title
            && (low.starts_with("edit ")
                || low.starts_with("write ")
                || low.starts_with("create ")
                || low.starts_with("delete ")
                || low.starts_with("remove ")
                || low.starts_with("move ")
                || low.starts_with("rename ")
                || low.starts_with("patch ")
                || low.starts_with("update ")))
    {
        return ToolMutationClass::FileMutating;
    }

    // 3. Read-only tools
    if matches!(
        low.as_str(),
        "read"
            | "search"
            | "fetch"
            | "think"
            | "thought"
            | "glob"
            | "grep"
            | "rg"
            | "ripgrep"
            | "ls"
            | "dir"
            | "tree"
            | "cat"
            | "find"
            | "list"
            | "view"
            | "ask_question"
            | "ask_user"
            | "ask_user_question"
            | "question"
            | "request_user_input"
            | "fs/read_text_file"
            | "read_text_file"
            | "web_search"
            | "web_fetch"
            | "search_web"
            | "fetch_url"
            | "todo_read"
            | "todoread"
            | "update_plan"
            | "update_steps"
            | "memory_recall"
            | "memory_list"
            | "pr_list"
            | "pr_get"
            | "pr_diff"
            | "issue_list"
            | "issue_get"
            | "git_status"
            | "git_diff"
            | "git_log"
            | "git_show"
            | "git_branch"
    ) || low.starts_with("read_")
        || low.starts_with("read ")
        || low.starts_with("list_")
        || low.starts_with("list ")
        || low.starts_with("find_")
        || low.starts_with("find ")
        || low.starts_with("search_")
        || low.starts_with("search ")
        || low.starts_with("grep")
        || low.starts_with("glob")
        || low.starts_with("get_")
        || low.starts_with("view_")
        || low.starts_with("view ")
        || low.starts_with("fetch_")
        || low.starts_with("fetch ")
        || low.starts_with("think")
        || low.starts_with("ask_")
        || low.starts_with("ask ")
        || low.contains("read_file")
        || low.contains("read_text_file")
        || low.contains("list_dir")
        || low.contains("list_files")
        || low.contains("find_files")
        || low.contains("search_files")
        || low.contains("search_code")
        || low.contains("view_file")
    {
        return ToolMutationClass::ReadOnly;
    }

    // 4. Unknown tools default to BroadlyMutating so legitimate edits are never lost.
    ToolMutationClass::BroadlyMutating
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn is_absolute_normalized_path(s: &str) -> bool {
    s.starts_with('/') || has_windows_drive_prefix(s)
}

fn normalize_lexical_path(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("file://") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' && bytes[1].is_ascii_alphabetic()
        {
            s = rest[1..].to_string();
        } else {
            s = rest.to_string();
        }
    }
    if let Some(rest) = s.strip_prefix("//?/").or_else(|| s.strip_prefix("//./")) {
        s = rest.to_string();
    }

    let (prefix, rest): (String, &str) = if has_windows_drive_prefix(&s) {
        let drive = s[..2].to_ascii_uppercase();
        let after = s[2..].trim_start_matches('/');
        (format!("{}/", drive), after)
    } else if let Some(after) = s.strip_prefix('/') {
        ("/".to_string(), after)
    } else {
        (String::new(), s.as_str())
    };

    let is_abs = !prefix.is_empty();
    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&top) = stack.last() {
                if top != ".." {
                    stack.pop();
                    continue;
                }
            }
            if !is_abs {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }

    if prefix.is_empty() {
        stack.join("/")
    } else if stack.is_empty() {
        prefix
    } else {
        format!("{}{}", prefix, stack.join("/"))
    }
}

fn strip_root_prefix(abs_norm: &str, root_norm: &str) -> Option<String> {
    let root_trimmed = if root_norm.len() > 1 && !root_norm.ends_with(":/") {
        root_norm.trim_end_matches('/')
    } else {
        root_norm
    };
    if root_trimmed.is_empty() {
        return None;
    }

    let case_insensitive =
        cfg!(windows) || (has_windows_drive_prefix(abs_norm) && has_windows_drive_prefix(root_trimmed));

    let prefix_matches = if case_insensitive {
        abs_norm
            .to_ascii_lowercase()
            .starts_with(&root_trimmed.to_ascii_lowercase())
    } else {
        abs_norm.starts_with(root_trimmed)
    };

    if !prefix_matches {
        return None;
    }

    let remainder = &abs_norm[root_trimmed.len()..];
    if remainder.is_empty() {
        return None;
    }
    let rel = if root_trimmed.ends_with('/') {
        remainder
    } else if let Some(after_slash) = remainder.strip_prefix('/') {
        after_slash
    } else {
        return None;
    };

    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        None
    } else {
        Some(rel.to_string())
    }
}

fn canonicalize_best_effort(raw: &str) -> Option<String> {
    let p = std::path::Path::new(raw);
    if let Ok(canon) = std::fs::canonicalize(p) {
        return Some(normalize_lexical_path(&canon.to_string_lossy()));
    }
    let parent = p.parent()?;
    let file_name = p.file_name()?;
    let canon_parent = std::fs::canonicalize(parent).ok()?;
    Some(normalize_lexical_path(
        &canon_parent.join(file_name).to_string_lossy(),
    ))
}

pub fn normalize_touched_paths_for_snapshot(
    raw_paths: &[String],
    snapshot: &WorkspaceSnapshot,
) -> Vec<String> {
    let repo_root_norm = normalize_lexical_path(&snapshot.repo_root);
    let working_dir_norm = normalize_lexical_path(&snapshot.working_dir);
    let repo_root_canon = std::fs::canonicalize(&snapshot.repo_root)
        .ok()
        .map(|p| normalize_lexical_path(&p.to_string_lossy()));

    let mut out = Vec::new();
    let mut push_unique = |rel: String| {
        let cleaned = rel.trim_start_matches("./").trim_start_matches('/').to_string();
        if cleaned.is_empty() || cleaned == ".." || cleaned.starts_with("../") {
            return;
        }
        if !out.iter().any(|existing: &String| existing == &cleaned) {
            out.push(cleaned);
        }
    };

    for raw in raw_paths {
        let raw_norm = normalize_lexical_path(raw);
        if raw_norm.is_empty() {
            continue;
        }

        if is_absolute_normalized_path(&raw_norm) {
            if let Some(rel) = strip_root_prefix(&raw_norm, &repo_root_norm) {
                push_unique(rel);
                continue;
            }
            if let Some(ref root_canon) = repo_root_canon {
                if let Some(raw_canon) = canonicalize_best_effort(raw) {
                    if let Some(rel) = strip_root_prefix(&raw_canon, root_canon) {
                        push_unique(rel);
                        continue;
                    }
                }
            }
            // Absolute path outside repo_root: do not include.
            continue;
        }

        // Relative path: resolve relative to working_dir first.
        if !working_dir_norm.is_empty() {
            let joined = format!("{}/{}", working_dir_norm.trim_end_matches('/'), raw_norm);
            let resolved = normalize_lexical_path(&joined);
            if let Some(rel) = strip_root_prefix(&resolved, &repo_root_norm) {
                push_unique(rel);
            } else if let Some(ref root_canon) = repo_root_canon {
                if let Some(canon_resolved) = canonicalize_best_effort(&resolved) {
                    if let Some(rel) = strip_root_prefix(&canon_resolved, root_canon) {
                        push_unique(rel);
                    }
                }
            }
        }

        // Also allow repo-root-relative paths (e.g., from git/apply_patch tools when working_dir != repo_root).
        if !raw_norm.starts_with("..") {
            push_unique(raw_norm);
        }
    }

    out
}

fn path_matches_touched_set(entry_path: &str, normalized_touched: &[String]) -> bool {
    let entry_norm = normalize_lexical_path(entry_path);
    if entry_norm.is_empty() {
        return false;
    }
    let entry_cmp = if cfg!(windows) {
        entry_norm.to_ascii_lowercase()
    } else {
        entry_norm
    };
    for touched in normalized_touched {
        let touched_cmp = if cfg!(windows) {
            touched.to_ascii_lowercase()
        } else {
            touched.clone()
        };
        if entry_cmp == touched_cmp {
            return true;
        }
        if entry_cmp.len() > touched_cmp.len()
            && entry_cmp.starts_with(&touched_cmp)
            && entry_cmp.as_bytes()[touched_cmp.len()] == b'/'
        {
            return true;
        }
    }
    false
}

pub fn compute_turn_file_changes_scoped(
    snapshot: &WorkspaceSnapshot,
    scope: &TurnFileChangeScope,
) -> Vec<FileChangeEntry> {
    match scope {
        TurnFileChangeScope::None => Vec::new(),
        TurnFileChangeScope::FullWorkspace => compute_turn_file_changes(snapshot),
        TurnFileChangeScope::ScopedPaths(raw_paths) => {
            let normalized = normalize_touched_paths_for_snapshot(raw_paths, snapshot);
            if normalized.is_empty() {
                return Vec::new();
            }
            compute_turn_file_changes(snapshot)
                .into_iter()
                .filter(|entry| path_matches_touched_set(&entry.path, &normalized))
                .collect()
        }
    }
}

pub fn get_directory_git_diff(dir: &str) -> Result<Vec<FileChangeEntry>, String> {
    get_directory_git_diff_with_options(dir, true)
}

pub fn get_directory_git_diff_with_options(
    dir: &str,
    ignore_whitespace: bool,
) -> Result<Vec<FileChangeEntry>, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let repo_root = match crate::worker::git_sync::resolve_repo_root(trimmed) {
        Ok(root) => root.to_string_lossy().to_string(),
        Err(_) => return Ok(Vec::new()),
    };
    let head_commit = read_git_head_commit(&repo_root);
    let mut results = Vec::new();
    for (code, rel_path) in read_git_status_paths(&repo_root) {
        let full = std::path::Path::new(&repo_root).join(&rel_path);
        let new_content = std::fs::read(&full)
            .ok()
            .filter(|b| b.len() <= 256 * 1024 && !b.contains(&0))
            .map(|b| String::from_utf8_lossy(&b).into_owned());

        let old_content = if code == "??" {
            None
        } else {
            head_commit
                .as_deref()
                .and_then(|h| read_git_ref_file(&repo_root, h, &rel_path))
        };

        let status = if code.contains('D') && new_content.is_none() {
            "deleted"
        } else if old_content.is_none() && (code == "??" || code.contains('A')) {
            "added"
        } else {
            "modified"
        };

        let (added, removed, diff) = match (old_content.as_deref(), new_content.as_deref()) {
            (Some(old), Some(new)) => {
                if old == new {
                    continue;
                }
                if ignore_whitespace {
                    if let Some(rev) = head_commit.as_deref() {
                        if let Some((a, r, d)) = compute_git_whitespace_ignored_diff(
                            &repo_root,
                            rev,
                            Some(&rel_path),
                            &rel_path,
                        ) {
                            (a, r, d)
                        } else {
                            compute_simple_unified_diff(old, new)
                        }
                    } else {
                        compute_simple_unified_diff(old, new)
                    }
                } else {
                    compute_simple_unified_diff(old, new)
                }
            }
            (None, Some(new)) => compute_simple_unified_diff("", new),
            (Some(old), None) => compute_simple_unified_diff(old, ""),
            (None, None) => continue,
        };

        if added == 0 && removed == 0 {
            continue;
        }

        results.push(FileChangeEntry {
            path: rel_path,
            status: status.to_string(),
            added,
            removed,
            diff,
            pruned: None,
            diff_omitted_reason: None,
        });
    }
    Ok(results)
}

const GIT_DIFF_MAX_TEXT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SessionGitDiffScope {
    Auto,
    Branch,
    WorkingTree,
}

impl SessionGitDiffScope {
    pub fn parse(value: Option<&str>) -> Result<Self, String> {
        match value.unwrap_or("").trim() {
            "" | "auto" => Ok(Self::Auto),
            "branch" => Ok(Self::Branch),
            "working_tree" | "working-tree" | "workingTree" | "workingtree" => {
                Ok(Self::WorkingTree)
            }
            other => Err(format!("Unknown git diff scope: {}", other)),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Branch => "branch",
            Self::WorkingTree => "workingTree",
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionGitFileMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub committed: bool,
    pub uncommitted: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionGitDiffView {
    pub scope: SessionGitDiffScope,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub merge_base: Option<String>,
    pub has_worktree: bool,
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub file_meta: BTreeMap<String, SessionGitFileMeta>,
    pub files: Vec<FileChangeEntry>,
}

/// Builds a legacy working-tree view from an older peer's `get_session_git_diff` /
/// `get_directory_git_diff` response. The legacy response cannot distinguish a clean git
/// repository from a non-git workspace, so `is_git` is only set when there is positive
/// evidence (a branch name or returned files); otherwise it stays false so the UI preserves
/// turn-scoped changes.
pub fn legacy_remote_session_git_diff_view(
    scope: SessionGitDiffScope,
    branch: Option<String>,
    files: Vec<FileChangeEntry>,
    has_worktree: bool,
) -> SessionGitDiffView {
    let is_git = branch.is_some() || !files.is_empty();
    SessionGitDiffView {
        scope,
        branch,
        base_branch: None,
        merge_base: None,
        has_worktree,
        is_git,
        file_meta: BTreeMap::new(),
        files,
    }
}

fn run_git_stdout(dir: &str, args: &[&str]) -> Option<Vec<u8>> {
    let output = git_command(dir).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(output.stdout)
}

fn read_git_current_branch(repo_root: &str) -> Option<String> {
    if let Some(stdout) = run_git_stdout(repo_root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
    {
        let name = String::from_utf8_lossy(&stdout).trim().to_string();
        if !name.is_empty() {
            return Some(name);
        }
    }
    let stdout = run_git_stdout(repo_root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let name = String::from_utf8_lossy(&stdout).trim().to_string();
    if name.is_empty() || name == "HEAD" {
        None
    } else {
        Some(name)
    }
}

fn sanitize_git_branch_candidate(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains('~')
        || trimmed.contains('^')
        || trimmed.contains(':')
        || trimmed.contains('?')
        || trimmed.contains('*')
        || trimmed.contains('[')
        || trimmed.contains('\\')
        || trimmed.contains("@{")
        || trimmed.ends_with('/')
        || trimmed.ends_with(".lock")
        || trimmed.contains('\0')
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Idempotent normalization of full ref spellings to a branch name for display.
/// Only strips one explicit `refs/heads/` or `refs/remotes/origin/` prefix, so a local
/// branch literally named `origin/foo` stays `origin/foo` instead of being collapsed to
/// `foo` by a second normalization pass.
fn normalize_git_branch_display(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(short) = trimmed.strip_prefix("refs/heads/") {
        return short.to_string();
    }
    if let Some(short) = trimmed.strip_prefix("refs/remotes/origin/") {
        return short.to_string();
    }
    trimmed.to_string()
}

/// Display name for a configured base branch. Shorthand `origin/<branch>` (without a
/// `refs/` prefix) is treated as the remote-tracking branch for local `<branch>`.
fn base_branch_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("refs/") {
        normalize_git_branch_display(trimmed)
    } else if let Some(short) = trimmed.strip_prefix("origin/") {
        short.to_string()
    } else {
        trimmed.to_string()
    }
}

fn resolve_git_commit(repo_root: &str, rev: &str) -> Option<String> {
    let trimmed = rev.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Resolve the ref first with --end-of-options so arbitrary branch/default-branch
    // strings cannot be interpreted as extra git options.
    let object_stdout = run_git_stdout(
        repo_root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", trimmed],
    )?;
    let object_sha = String::from_utf8_lossy(&object_stdout).trim().to_string();
    if object_sha.is_empty() {
        return None;
    }
    let commit_spec = format!("{}^{{commit}}", object_sha);
    let stdout = run_git_stdout(
        repo_root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", &commit_spec],
    )?;
    let sha = String::from_utf8_lossy(&stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

fn resolve_git_branch_commits(repo_root: &str, branch: &str) -> Vec<String> {
    let Some(name) = sanitize_git_branch_candidate(branch) else {
        return Vec::new();
    };
    // Branch on the raw spelling before shorthand normalization. A full ref such as
    // `refs/heads/origin/foo` is the local branch literally named `origin/foo` and must
    // never be re-interpreted as the `origin/foo` shorthand for local `foo`.
    let mut refs = Vec::new();
    if let Some(short) = name.strip_prefix("refs/heads/") {
        refs.push(format!("refs/heads/{}", short));
        refs.push(format!("refs/remotes/origin/{}", short));
    } else if let Some(short) = name.strip_prefix("refs/remotes/origin/") {
        refs.push(format!("refs/remotes/origin/{}", short));
        refs.push(format!("refs/heads/{}", short));
    } else if name.starts_with("refs/") {
        // Other full refs (e.g. `refs/remotes/upstream/main`, `refs/tags/v1`) are explicit
        // and stay untouched.
        refs.push(name.clone());
    } else if let Some(short) = name.strip_prefix("origin/") {
        refs.push(format!("refs/remotes/origin/{}", short));
        refs.push(format!("refs/heads/{}", short));
    } else {
        refs.push(format!("refs/heads/{}", name));
        refs.push(format!("refs/remotes/origin/{}", name));
    }

    let mut commits = Vec::new();
    for ref_spec in refs {
        if let Some(commit) = resolve_git_commit(repo_root, &ref_spec) {
            if !commits.contains(&commit) {
                commits.push(commit);
            }
        }
    }
    commits
}

fn read_git_merge_base(repo_root: &str, base_commit: &str, head_commit: &str) -> Option<String> {
    let stdout = run_git_stdout(repo_root, &["merge-base", base_commit, head_commit])?;
    let sha = String::from_utf8_lossy(&stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

fn is_git_ancestor(repo_root: &str, ancestor: &str, descendant: &str) -> bool {
    run_git_stdout(repo_root, &["merge-base", "--is-ancestor", ancestor, descendant]).is_some()
}

/// Resolves the branch the session branch should be compared against, returning the branch
/// display name and merge-base with HEAD. Local and remote-tracking (`origin/*`) refs are both
/// considered; when one resolves to a newer descendant commit (e.g. local `main` lags behind
/// `origin/main`), that merge-base is chosen so upstream commits are excluded from the diff.
/// Returns `None` on the default branch, unborn HEAD, or when no known base branch exists.
fn resolve_git_base_branch(
    repo_root: &str,
    project_default_branch: Option<&str>,
    current_branch: Option<&str>,
    head_commit: Option<&str>,
) -> Option<(String, String)> {
    let head = head_commit?;
    let mut candidates: Vec<String> = Vec::new();
    if let Some(branch) = project_default_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        candidates.push(branch.to_string());
    }
    if let Some(branch) = crate::source_control::remote::read_default_branch(repo_root) {
        candidates.push(branch);
    }
    candidates.push("main".to_string());
    candidates.push("master".to_string());

    let mut seen = HashSet::new();
    for candidate in candidates {
        let Some(candidate) = sanitize_git_branch_candidate(&candidate) else {
            continue;
        };
        if !seen.insert(candidate.clone()) {
            continue;
        }
        let display = base_branch_display_name(&candidate);
        if current_branch == Some(display.as_str()) || current_branch == Some(candidate.as_str()) {
            return None;
        }
        let mut best_merge_base: Option<String> = None;
        for base_commit in resolve_git_branch_commits(repo_root, &candidate) {
            let Some(merge_base) = read_git_merge_base(repo_root, &base_commit, head) else {
                continue;
            };
            match best_merge_base.as_deref() {
                None => best_merge_base = Some(merge_base),
                Some(current) if current == merge_base => {}
                Some(current) => {
                    if is_git_ancestor(repo_root, current, &merge_base) {
                        best_merge_base = Some(merge_base);
                    }
                }
            }
        }
        if let Some(merge_base) = best_merge_base {
            return Some((display, merge_base));
        }
    }
    None
}

#[derive(Debug, Clone)]
struct GitChangedPath {
    status: String,
    old_path: Option<String>,
    new_path: String,
}

fn parse_git_name_status_z(output: &[u8]) -> Vec<GitChangedPath> {
    let mut tokens = output.split(|b| *b == 0);
    let mut out = Vec::new();
    while let Some(status_token) = tokens.next() {
        let status_text = String::from_utf8_lossy(status_token);
        let code = status_text.chars().next().unwrap_or('\0');
        if !code.is_ascii_alphabetic() {
            continue;
        }
        match code {
            'R' | 'C' => {
                let Some(from) = tokens.next() else { break };
                let Some(to) = tokens.next() else { break };
                let from_path = String::from_utf8_lossy(from).into_owned();
                let to_path = String::from_utf8_lossy(to).into_owned();
                if to_path.is_empty() {
                    continue;
                }
                out.push(GitChangedPath {
                    status: if code == 'R' {
                        "renamed".to_string()
                    } else {
                        "added".to_string()
                    },
                    old_path: if code == 'R' && !from_path.is_empty() {
                        Some(from_path)
                    } else {
                        None
                    },
                    new_path: to_path,
                });
            }
            _ => {
                let Some(path) = tokens.next() else { break };
                let path = String::from_utf8_lossy(path).into_owned();
                if path.is_empty() {
                    continue;
                }
                let status = match code {
                    'A' => "added",
                    'D' => "deleted",
                    _ => "modified",
                };
                out.push(GitChangedPath {
                    status: status.to_string(),
                    old_path: if code == 'A' {
                        None
                    } else {
                        Some(path.clone())
                    },
                    new_path: path,
                });
            }
        }
    }
    out
}

fn list_git_paths_z(repo_root: &str, args: &[&str]) -> Vec<String> {
    let Some(output) = run_git_stdout(repo_root, args) else {
        return Vec::new();
    };
    output
        .split(|b| *b == 0)
        .filter(|part| !part.is_empty())
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect()
}

fn list_git_untracked_files(repo_root: &str) -> Vec<String> {
    list_git_paths_z(
        repo_root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )
}

fn list_git_index_files(repo_root: &str) -> Vec<String> {
    list_git_paths_z(repo_root, &["ls-files", "-z"])
}

enum GitFileContent {
    Text(String),
    Binary,
    TooLarge,
    Missing,
}

fn read_working_tree_git_content(repo_root: &str, rel_path: &str) -> GitFileContent {
    let full = std::path::Path::new(repo_root).join(rel_path);
    // Use symlink_metadata / read_link so tracked or untracked symlinks render their link
    // target text instead of following the link and reading an arbitrary target file.
    let metadata = match std::fs::symlink_metadata(&full) {
        Ok(meta) => meta,
        Err(_) => return GitFileContent::Missing,
    };
    if metadata.file_type().is_symlink() {
        let target = match std::fs::read_link(&full) {
            Ok(target) => target.to_string_lossy().into_owned(),
            Err(_) => return GitFileContent::Missing,
        };
        if target.len() > GIT_DIFF_MAX_TEXT_BYTES {
            return GitFileContent::TooLarge;
        }
        return GitFileContent::Text(target);
    }
    if !metadata.is_file() {
        return GitFileContent::Missing;
    }
    if metadata.len() > GIT_DIFF_MAX_TEXT_BYTES as u64 {
        return GitFileContent::TooLarge;
    }
    let bytes = match std::fs::read(&full) {
        Ok(bytes) => bytes,
        Err(_) => return GitFileContent::Missing,
    };
    if bytes.len() > GIT_DIFF_MAX_TEXT_BYTES {
        return GitFileContent::TooLarge;
    }
    if bytes.contains(&0) {
        return GitFileContent::Binary;
    }
    GitFileContent::Text(String::from_utf8_lossy(&bytes).into_owned())
}

fn read_git_blob_content(repo_root: &str, rev: &str, rel_path: &str) -> GitFileContent {
    let spec = format!("{}:{}", rev, rel_path);
    let Some(kind_out) = run_git_stdout(repo_root, &["cat-file", "-t", &spec]) else {
        return GitFileContent::Missing;
    };
    if String::from_utf8_lossy(&kind_out).trim() != "blob" {
        return GitFileContent::Missing;
    }
    let Some(size_out) = run_git_stdout(repo_root, &["cat-file", "-s", &spec]) else {
        return GitFileContent::Missing;
    };
    let size = String::from_utf8_lossy(&size_out)
        .trim()
        .parse::<usize>()
        .unwrap_or(usize::MAX);
    if size > GIT_DIFF_MAX_TEXT_BYTES {
        return GitFileContent::TooLarge;
    }
    let Some(bytes) = run_git_stdout(repo_root, &["cat-file", "-p", &spec]) else {
        return GitFileContent::Missing;
    };
    if bytes.len() > GIT_DIFF_MAX_TEXT_BYTES {
        return GitFileContent::TooLarge;
    }
    if bytes.contains(&0) {
        return GitFileContent::Binary;
    }
    GitFileContent::Text(String::from_utf8_lossy(&bytes).into_owned())
}

/// Computes a view-only diff patch using git's `--ignore-all-space` semantics so
/// whitespace-only changes are omitted and only real hunks are returned with exact
/// old/new line numbers. Returns `None` when the git command fails so callers can
/// fall back to the local line diff.
fn compute_git_whitespace_ignored_diff(
    repo_root: &str,
    base_rev: &str,
    old_path: Option<&str>,
    new_path: &str,
) -> Option<(usize, usize, String)> {
    let mut cmd = git_command(repo_root);
    cmd.args([
        "--literal-pathspecs",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-all-space",
        "-M",
        "--unified=3",
        base_rev,
        "--",
    ]);
    if let Some(old) = old_path {
        if old != new_path {
            cmd.arg(old);
        }
    }
    cmd.arg(new_path);
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = text.lines().collect();
    let Some(start) = lines.iter().position(|line| line.starts_with("@@ ")) else {
        // A successful diff with no hunks means the content change was whitespace-only.
        return Some((0, 0, String::new()));
    };
    let end = lines[start..]
        .iter()
        .position(|line| line.starts_with("diff --git "))
        .map(|offset| start + offset)
        .unwrap_or(lines.len());
    let patch_lines = &lines[start..end];
    let mut added = 0usize;
    let mut removed = 0usize;
    for line in patch_lines {
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    if added == 0 && removed == 0 {
        return Some((0, 0, String::new()));
    }
    Some((added, removed, patch_lines.join("\n")))
}

fn build_git_diff_entry(
    repo_root: &str,
    base_rev: Option<&str>,
    change: &GitChangedPath,
    ignore_whitespace: bool,
) -> Option<FileChangeEntry> {
    let old = match (base_rev, change.old_path.as_deref()) {
        (Some(rev), Some(old_path)) => read_git_blob_content(repo_root, rev, old_path),
        _ => GitFileContent::Missing,
    };
    let new = match change.status.as_str() {
        "deleted" => GitFileContent::Missing,
        _ => read_working_tree_git_content(repo_root, &change.new_path),
    };

    let old_present = !matches!(old, GitFileContent::Missing);
    let new_present = !matches!(new, GitFileContent::Missing);
    if !old_present && !new_present {
        return None;
    }

    let status = match change.status.as_str() {
        "renamed" => "renamed".to_string(),
        "added" => "added".to_string(),
        "deleted" => "deleted".to_string(),
        _ if !old_present => "added".to_string(),
        _ if !new_present => "deleted".to_string(),
        _ => "modified".to_string(),
    };

    let omitted_reason = match (&old, &new) {
        (GitFileContent::Binary, _) | (_, GitFileContent::Binary) => Some("Binary file"),
        (GitFileContent::TooLarge, _) | (_, GitFileContent::TooLarge) => Some("File too large"),
        _ => None,
    };
    if let Some(reason) = omitted_reason {
        return Some(FileChangeEntry {
            path: change.new_path.clone(),
            status,
            added: 0,
            removed: 0,
            diff: String::new(),
            pruned: None,
            diff_omitted_reason: Some(reason.to_string()),
        });
    }

    let old_text = match &old {
        GitFileContent::Text(text) => text.as_str(),
        _ => "",
    };
    let new_text = match &new {
        GitFileContent::Text(text) => text.as_str(),
        _ => "",
    };
    // Never drop an entry solely because its text diff is empty: content-identical renames,
    // empty added/deleted files, and mode-only changes are real changes that belong in the
    // file list. The UI renders these as an explicit "no content changes" row.
    let (added, removed, diff, whitespace_only_ignored) = if old_text == new_text {
        (0, 0, String::new(), false)
    } else if ignore_whitespace && old_present && new_present {
        match base_rev.and_then(|rev| {
            compute_git_whitespace_ignored_diff(
                repo_root,
                rev,
                change.old_path.as_deref(),
                &change.new_path,
            )
        }) {
            Some((a, r, d)) => {
                let whitespace_only = a == 0 && r == 0;
                (a, r, d, whitespace_only)
            }
            None => {
                let (a, r, d) = compute_simple_unified_diff(old_text, new_text);
                (a, r, d, false)
            }
        }
    } else {
        let (a, r, d) = compute_simple_unified_diff(old_text, new_text);
        (a, r, d, false)
    };
    if whitespace_only_ignored && status == "modified" {
        // Whitespace-only modification: omit from the visible view when ignore is on.
        // Content-identical mode changes and `git rm --cached` entries take the
        // old_text == new_text branch above and stay visible.
        return None;
    }

    Some(FileChangeEntry {
        path: change.new_path.clone(),
        status,
        added,
        removed,
        diff,
        pruned: None,
        diff_omitted_reason: None,
    })
}

fn collect_git_diff_files(
    repo_root: &str,
    base_rev: Option<&str>,
    head_commit: Option<&str>,
    branch_scope: bool,
    ignore_whitespace: bool,
) -> (Vec<FileChangeEntry>, BTreeMap<String, SessionGitFileMeta>) {
    let mut changes: Vec<GitChangedPath> = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut untracked_paths = HashSet::new();

    if let Some(rev) = base_rev {
        if let Some(output) = run_git_stdout(repo_root, &["diff", "--name-status", "-z", "-M", rev])
        {
            for change in parse_git_name_status_z(&output) {
                if seen_paths.insert(change.new_path.clone()) {
                    changes.push(change);
                }
            }
        }
    } else {
        // Unborn HEAD (no commits yet): every tracked file in the index is an addition.
        for path in list_git_index_files(repo_root) {
            if seen_paths.insert(path.clone()) {
                changes.push(GitChangedPath {
                    status: "added".to_string(),
                    old_path: None,
                    new_path: path,
                });
            }
        }
    }

    for path in list_git_untracked_files(repo_root) {
        untracked_paths.insert(path.clone());
        if seen_paths.insert(path.clone()) {
            changes.push(GitChangedPath {
                status: "added".to_string(),
                old_path: None,
                new_path: path,
            });
        } else if let Some(existing) = changes
            .iter_mut()
            .find(|change| change.new_path == path && change.status == "deleted")
        {
            // `git rm --cached <path>` leaves the file on disk as untracked; git reports the
            // index removal as a deletion. Compare the base blob against the working-tree file
            // instead of showing a stale deletion while suppressing the untracked copy.
            existing.status = "modified".to_string();
            existing.old_path = Some(path);
        }
    }

    let mut committed_paths = HashSet::new();
    if branch_scope {
        if let (Some(base), Some(head)) = (base_rev, head_commit) {
            if let Some(output) =
                run_git_stdout(repo_root, &["diff", "--name-status", "-z", "-M", base, head])
            {
                for change in parse_git_name_status_z(&output) {
                    committed_paths.insert(change.new_path);
                    if let Some(old_path) = change.old_path {
                        committed_paths.insert(old_path);
                    }
                }
            }
        }
    }

    let mut uncommitted_paths = untracked_paths.clone();
    if let Some(head) = head_commit {
        if let Some(output) =
            run_git_stdout(repo_root, &["diff", "--name-status", "-z", "-M", head])
        {
            for change in parse_git_name_status_z(&output) {
                uncommitted_paths.insert(change.new_path);
                if let Some(old_path) = change.old_path {
                    uncommitted_paths.insert(old_path);
                }
            }
        }
    } else {
        for path in list_git_index_files(repo_root) {
            uncommitted_paths.insert(path);
        }
    }

    let mut files = Vec::new();
    let mut file_meta = BTreeMap::new();
    for change in &changes {
        let Some(entry) = build_git_diff_entry(repo_root, base_rev, change, ignore_whitespace)
        else {
            continue;
        };
        let path_in_committed = committed_paths.contains(&change.new_path)
            || change
                .old_path
                .as_deref()
                .map(|old| committed_paths.contains(old))
                .unwrap_or(false);
        let path_in_uncommitted = uncommitted_paths.contains(&change.new_path)
            || change
                .old_path
                .as_deref()
                .map(|old| uncommitted_paths.contains(old))
                .unwrap_or(false);
        let committed = branch_scope && path_in_committed;
        let mut uncommitted = path_in_uncommitted;
        if !branch_scope {
            uncommitted = true;
        } else if !committed && !uncommitted {
            uncommitted = true;
        }
        let old_path = if entry.status == "renamed" {
            change.old_path.clone()
        } else {
            None
        };
        file_meta.insert(
            entry.path.clone(),
            SessionGitFileMeta {
                old_path,
                committed,
                uncommitted,
            },
        );
        files.push(entry);
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    (files, file_meta)
}

/// Computes the diff view for a working directory. `requested_scope` may be a branch diff
/// (merge-base against the repo default branch -> working tree, covering committed, staged,
/// unstaged and untracked changes), a working-tree diff (HEAD -> working tree), or `Auto`
/// (branch diff when a base merge-base is available, working-tree otherwise).
pub fn get_directory_git_diff_view(
    dir: &str,
    requested_scope: SessionGitDiffScope,
    project_default_branch: Option<&str>,
    has_worktree: bool,
    ignore_whitespace: bool,
) -> SessionGitDiffView {
    let empty_view = |scope, branch, base_branch, merge_base, is_git| SessionGitDiffView {
        scope,
        branch,
        base_branch,
        merge_base,
        has_worktree,
        is_git,
        file_meta: BTreeMap::new(),
        files: Vec::new(),
    };
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return empty_view(SessionGitDiffScope::WorkingTree, None, None, None, false);
    }
    let repo_root = match crate::worker::git_sync::resolve_repo_root(trimmed) {
        Ok(root) => root.to_string_lossy().to_string(),
        Err(_) => return empty_view(SessionGitDiffScope::WorkingTree, None, None, None, false),
    };

    let branch = read_git_current_branch(&repo_root);
    let head_commit = read_git_head_commit(&repo_root);

    let (base_branch, merge_base) = if branch.is_some() {
        match resolve_git_base_branch(
            &repo_root,
            project_default_branch,
            branch.as_deref(),
            head_commit.as_deref(),
        ) {
            Some((base_name, merge_base)) => (Some(base_name), Some(merge_base)),
            None => (None, None),
        }
    } else {
        (None, None)
    };

    let branch_diff_requested = matches!(
        requested_scope,
        SessionGitDiffScope::Branch | SessionGitDiffScope::Auto
    );
    let use_branch_scope = branch_diff_requested && branch.is_some() && merge_base.is_some();
    let scope = if use_branch_scope {
        SessionGitDiffScope::Branch
    } else {
        SessionGitDiffScope::WorkingTree
    };
    let base_rev = if use_branch_scope {
        merge_base.as_deref()
    } else {
        head_commit.as_deref()
    };
    let (files, file_meta) = collect_git_diff_files(
        &repo_root,
        base_rev,
        head_commit.as_deref(),
        use_branch_scope,
        ignore_whitespace,
    );

    SessionGitDiffView {
        scope,
        branch,
        base_branch,
        merge_base,
        has_worktree,
        is_git: true,
        file_meta,
        files,
    }
}

pub async fn get_session_git_diff_view(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    scope: Option<String>,
) -> Result<SessionGitDiffView, String> {
    get_session_git_diff_view_with_base(db, acp_manager, session_id, scope, None, true).await
}

pub async fn get_session_git_diff_view_with_base(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    scope: Option<String>,
    base_branch_override: Option<String>,
    ignore_whitespace: bool,
) -> Result<SessionGitDiffView, String> {
    let requested_scope = SessionGitDiffScope::parse(scope.as_deref())?;
    let session = fetch_session(db, &session_id).await?;
    let binding_default_branch = match session.project_id.as_deref() {
        Some(pid) => crate::source_control::get_project_source_control(db, pid)
            .await
            .ok()
            .flatten()
            .map(|binding| binding.default_branch)
            .filter(|branch| !branch.trim().is_empty()),
        None => None,
    };
    let project_default_branch = base_branch_override
        .map(|branch| branch.trim().to_string())
        .filter(|branch| !branch.is_empty())
        .or(binding_default_branch);
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::get_remote_session_git_diff_view(
            db,
            acp_manager,
            &session,
            requested_scope,
            project_default_branch.as_deref(),
            ignore_whitespace,
        )
        .await;
    }
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let dir = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
    let has_worktree = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    tokio::task::spawn_blocking(move || {
        get_directory_git_diff_view(
            &dir,
            requested_scope,
            project_default_branch.as_deref(),
            has_worktree,
            ignore_whitespace,
        )
    })
    .await
    .map_err(|e| format!("Git diff task failed: {}", e))
}

pub async fn get_session_git_diff(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<Vec<FileChangeEntry>, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::get_remote_session_git_diff(
            db,
            acp_manager,
            &session,
        )
        .await;
    }
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let dir = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
    tokio::task::spawn_blocking(move || get_directory_git_diff(&dir))
        .await
        .map_err(|e| format!("Git diff task failed: {}", e))?
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTranscriptEntry {
    pub step_index: usize,
    pub kind: String,
    pub status: String,
    pub timestamp: String,
    pub title: String,
    pub text: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentActivitySnapshot {
    pub conversation_id: String,
    pub status: String,
    pub entries: Vec<SubagentTranscriptEntry>,
}

pub fn parse_subagent_transcript_jsonl(
    conversation_id: &str,
    raw: &str,
) -> SubagentActivitySnapshot {
    let mut entries = Vec::new();
    let mut step_statuses: HashMap<usize, String> = HashMap::new();
    let mut last_planner_has_tools = false;
    let mut last_step_status: Option<&'static str> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let step_index = v.get("step_index").and_then(|n| n.as_u64()).unwrap_or(0) as usize;
        let step_type = v
            .get("type")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        let status = v
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("DONE")
            .to_string();
        let status_upper = status.to_ascii_uppercase();
        step_statuses.insert(step_index, status_upper.clone());
        let timestamp = v
            .get("created_at")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();

        if step_type == "USER_INPUT" || step_type == "SYSTEM_MESSAGE" {
            last_planner_has_tools = false;
            last_step_status = None;
            continue;
        }

        if step_type == "PLANNER_RESPONSE" {
            let thinking = v
                .get("thinking")
                .and_then(|s| s.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !thinking.is_empty() {
                entries.push(SubagentTranscriptEntry {
                    step_index,
                    kind: "thought".to_string(),
                    status: status.clone(),
                    timestamp: timestamp.clone(),
                    title: "Thinking".to_string(),
                    text: thinking.to_string(),
                });
            }

            let tool_calls = v
                .get("tool_calls")
                .and_then(|a| a.as_array())
                .cloned()
                .unwrap_or_default();
            for tc in &tool_calls {
                let name = tc
                    .get("name")
                    .and_then(|s| s.as_str())
                    .unwrap_or("tool");
                let args = tc
                    .get("args")
                    .map(|a| serde_json::to_string_pretty(a).unwrap_or_else(|_| a.to_string()))
                    .unwrap_or_default();
                entries.push(SubagentTranscriptEntry {
                    step_index,
                    kind: "tool".to_string(),
                    status: status.clone(),
                    timestamp: timestamp.clone(),
                    title: name.to_string(),
                    text: args,
                });
            }

            let content = v
                .get("content")
                .and_then(|s| s.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !content.is_empty() {
                entries.push(SubagentTranscriptEntry {
                    step_index,
                    kind: "response".to_string(),
                    status: status.clone(),
                    timestamp: timestamp.clone(),
                    title: "Response".to_string(),
                    text: content.to_string(),
                });
            }

            last_planner_has_tools = !tool_calls.is_empty();
            last_step_status = if tool_calls.is_empty() && status_upper == "DONE" {
                Some("done")
            } else {
                None
            };
            continue;
        }

        let content = v
            .get("content")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .unwrap_or("");
        if !content.is_empty() {
            entries.push(SubagentTranscriptEntry {
                step_index,
                kind: "output".to_string(),
                status: status.clone(),
                timestamp,
                title: if step_type.is_empty() {
                    "Output".to_string()
                } else {
                    step_type
                },
                text: content.to_string(),
            });
        }
        last_planner_has_tools = false;
        last_step_status = if status_upper == "DONE" {
            let lower = content.to_ascii_lowercase();
            if lower.contains("waiting for a message") {
                Some("waiting")
            } else if content.starts_with("Message sent to ")
                || content.contains("\"status\":\"posted\"")
                || content.contains("\"status\": \"posted\"")
            {
                Some("done")
            } else {
                None
            }
        } else {
            None
        };
    }

    let any_active = step_statuses
        .values()
        .any(|s| matches!(s.as_str(), "RUNNING" | "IN_PROGRESS" | "PENDING"));

    let overall_status = if any_active || last_planner_has_tools {
        "running"
    } else if let Some(status) = last_step_status {
        status
    } else {
        "running"
    };

    SubagentActivitySnapshot {
        conversation_id: conversation_id.to_string(),
        status: overall_status.to_string(),
        entries,
    }
}

fn is_valid_antigravity_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn resolve_antigravity_brain_dir(conversation_id: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = conversation_id.trim();
    if !is_valid_antigravity_id(trimmed) {
        return Err("Invalid subagent conversationId".to_string());
    }

    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "Could not resolve home directory".to_string())?;
    let home_path = std::path::PathBuf::from(&home);

    let mut candidates = Vec::new();
    if let Ok(gemini_home) = std::env::var("GEMINI_HOME") {
        let gh = gemini_home.trim();
        if !gh.is_empty() {
            let gh_path = std::path::PathBuf::from(gh);
            candidates.push(gh_path.join("antigravity-acp").join("brain").join(trimmed));
            candidates.push(gh_path.join("antigravity-cli").join("brain").join(trimmed));
            candidates.push(gh_path.join("antigravity").join("brain").join(trimmed));
        }
    }
    candidates.push(
        home_path
            .join(".gemini")
            .join("antigravity-acp")
            .join("brain")
            .join(trimmed),
    );
    candidates.push(
        home_path
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join(trimmed),
    );
    let ide_brain = home_path
        .join(".gemini")
        .join("antigravity")
        .join("brain")
        .join(trimmed);
    candidates.push(ide_brain.clone());

    Ok(candidates
        .into_iter()
        .find(|p| p.exists())
        .unwrap_or(ide_brain))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMemberSnapshot {
    pub name: String,
    pub role: String,
    pub conversation_id: String,
    pub status: String,
}

/// Parses Antigravity `.system_generated/swarm/members.json` into normalized worker snapshots.
pub fn parse_swarm_members_json(root_session_id: &str, raw: &str) -> Vec<SwarmMemberSnapshot> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(members) = v.get("members").and_then(|m| m.as_object()) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (name, member) in members {
        let Some(conv_id) = member.get("conversation_id").and_then(|s| s.as_str()) else {
            continue;
        };
        let conv_id = conv_id.trim();
        if conv_id == root_session_id || !is_valid_antigravity_id(conv_id) {
            continue;
        }
        let role = member
            .get("role")
            .and_then(|s| s.as_str())
            .unwrap_or("worker")
            .trim();
        if role == "coordinator" {
            continue;
        }
        let killed = member
            .get("killed")
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
            || member.get("desired_state").and_then(|s| s.as_str()) == Some("KILLED")
            || member.get("phase").and_then(|s| s.as_str()) == Some("KILLED");
        let stopped = member.get("desired_state").and_then(|s| s.as_str()) == Some("STOPPED")
            || member.get("phase").and_then(|s| s.as_str()) == Some("STOPPED");
        let wake_mode = member.get("wake_mode").and_then(|s| s.as_str());
        let desired_state = member.get("desired_state").and_then(|s| s.as_str());
        let phase = member.get("phase").and_then(|s| s.as_str());

        let status = if killed {
            "killed"
        } else if stopped {
            "stopped"
        } else if matches!(wake_mode, Some("mentions" | "anything")) {
            "waiting"
        } else if wake_mode == Some("working")
            && matches!(desired_state, None | Some("RUNNING"))
            && matches!(phase, None | Some("RUNNING"))
        {
            "running"
        } else {
            "completed"
        };

        out.push(SwarmMemberSnapshot {
            name: name.clone(),
            role: if role.is_empty() {
                "worker".to_string()
            } else {
                role.to_string()
            },
            conversation_id: conv_id.to_string(),
            status: status.to_string(),
        });
    }

    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Parses Antigravity `.system_generated/subagents/<child_id>.json` into a `SwarmMemberSnapshot`.
pub fn parse_detached_subagent_json(
    root_session_id: &str,
    raw: &str,
) -> Option<SwarmMemberSnapshot> {
    let v = serde_json::from_str::<Value>(raw).ok()?;
    let conv_id = v.get("conversationId").and_then(|s| s.as_str())?.trim();
    if conv_id == root_session_id || !is_valid_antigravity_id(conv_id) {
        return None;
    }
    let descriptor = v.get("subagentDescriptor");
    let role_name = descriptor
        .and_then(|d| d.get("role"))
        .and_then(|s| s.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(conv_id);
    let type_name = descriptor
        .and_then(|d| d.get("typeName"))
        .and_then(|s| s.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("subagent");
    let state_str = v
        .get("state")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_ascii_uppercase();
    let status = if state_str.contains("KILLED") {
        "killed"
    } else if state_str.contains("STOPPED") || state_str.contains("DEAD") {
        "stopped"
    } else {
        ""
    };

    Some(SwarmMemberSnapshot {
        name: role_name.to_string(),
        role: type_name.to_string(),
        conversation_id: conv_id.to_string(),
        status: status.to_string(),
    })
}

/// Parses an OMP child session `.jsonl` transcript into a `SubagentActivitySnapshot`.
pub fn parse_omp_subagent_transcript_jsonl(
    conversation_id: &str,
    raw: &str,
) -> SubagentActivitySnapshot {
    let mut entries = Vec::new();
    let mut step_index = 0usize;
    let mut last_message_is_final = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if v.get("type").and_then(|s| s.as_str()) != Some("message") {
            continue;
        }
        let Some(msg) = v.get("message") else {
            continue;
        };
        let role = msg.get("role").and_then(|s| s.as_str()).unwrap_or("");
        let timestamp = v
            .get("timestamp")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();

        if role == "assistant" {
            let content_blocks = msg
                .get("content")
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let mut has_tool_calls = false;
            let mut has_text = false;

            for block in &content_blocks {
                let btype = block.get("type").and_then(|s| s.as_str()).unwrap_or("");
                match btype {
                    "thinking" => {
                        let text = block
                            .get("thinking")
                            .and_then(|s| s.as_str())
                            .map(str::trim)
                            .unwrap_or("");
                        if !text.is_empty() {
                            step_index += 1;
                            entries.push(SubagentTranscriptEntry {
                                step_index,
                                kind: "thought".to_string(),
                                status: "DONE".to_string(),
                                timestamp: timestamp.clone(),
                                title: "Thinking".to_string(),
                                text: text.to_string(),
                            });
                        }
                    }
                    "toolCall" => {
                        has_tool_calls = true;
                        let name = block
                            .get("name")
                            .and_then(|s| s.as_str())
                            .unwrap_or("tool");
                        let args_val = block.get("arguments").or_else(|| block.get("args"));
                        let args = args_val
                            .map(|a| {
                                serde_json::to_string_pretty(a).unwrap_or_else(|_| a.to_string())
                            })
                            .unwrap_or_default();
                        step_index += 1;
                        entries.push(SubagentTranscriptEntry {
                            step_index,
                            kind: "tool".to_string(),
                            status: "DONE".to_string(),
                            timestamp: timestamp.clone(),
                            title: name.to_string(),
                            text: args,
                        });
                    }
                    "text" => {
                        let text = block
                            .get("text")
                            .and_then(|s| s.as_str())
                            .map(str::trim)
                            .unwrap_or("");
                        if !text.is_empty() {
                            has_text = true;
                            step_index += 1;
                            entries.push(SubagentTranscriptEntry {
                                step_index,
                                kind: "response".to_string(),
                                status: "DONE".to_string(),
                                timestamp: timestamp.clone(),
                                title: "Response".to_string(),
                                text: text.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }

            last_message_is_final = has_text && !has_tool_calls;
        } else if role == "toolResult" {
            let tool_name = msg
                .get("toolName")
                .and_then(|s| s.as_str())
                .unwrap_or("tool_result");
            let text_parts: Vec<&str> = msg
                .get("content")
                .and_then(|c| c.as_array())
                .into_iter()
                .flatten()
                .filter_map(|b| {
                    if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                        b.get("text").and_then(|t| t.as_str())
                    } else {
                        None
                    }
                })
                .collect();
            let joined = text_parts.join("\n");
            let trimmed_text = joined.trim();
            if !trimmed_text.is_empty() {
                step_index += 1;
                entries.push(SubagentTranscriptEntry {
                    step_index,
                    kind: "output".to_string(),
                    status: "DONE".to_string(),
                    timestamp,
                    title: tool_name.to_string(),
                    text: trimmed_text.to_string(),
                });
            }
            last_message_is_final = false;
        }
    }

    SubagentActivitySnapshot {
        conversation_id: conversation_id.to_string(),
        status: if last_message_is_final {
            "done".to_string()
        } else {
            "running".to_string()
        },
        entries,
    }
}

fn find_omp_session_dir(root_session_id: &str) -> Option<std::path::PathBuf> {
    let trimmed = root_session_id.trim();
    if !is_valid_antigravity_id(trimmed) {
        return None;
    }
    let suffix = format!("_{}", trimmed);
    let mut session_roots = Vec::new();
    if let Ok(omp_home) = std::env::var("OMP_HOME") {
        let oh = omp_home.trim();
        if !oh.is_empty() {
            session_roots.push(std::path::PathBuf::from(oh).join("agent").join("sessions"));
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        session_roots.push(
            std::path::PathBuf::from(home)
                .join(".omp")
                .join("agent")
                .join("sessions"),
        );
    }

    for root in session_roots {
        let Ok(workspaces) = std::fs::read_dir(&root) else {
            continue;
        };
        for ws in workspaces.flatten() {
            let ws_path = ws.path();
            if !ws_path.is_dir() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&ws_path) else {
                continue;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() {
                    continue;
                }
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(&suffix) {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

/// Reconciles a disk-discovered swarm/subagent member's raw status with its child
/// transcript status and whether the parent Helix session currently has an active turn.
pub fn reconcile_swarm_member_status(
    raw_status: &str,
    transcript_status: Option<&str>,
    session_is_active: bool,
) -> String {
    let raw_lower = raw_status.trim().to_ascii_lowercase();
    if matches!(
        raw_lower.as_str(),
        "killed" | "stopped" | "failed" | "cancelled" | "canceled" | "completed"
    ) {
        return if raw_lower == "canceled" {
            "cancelled".to_string()
        } else {
            raw_lower
        };
    }
    if raw_lower == "waiting" {
        return "waiting".to_string();
    }
    if raw_lower == "running" {
        if session_is_active {
            return "running".to_string();
        }
        return match transcript_status
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("waiting") => "waiting".to_string(),
            _ => "completed".to_string(),
        };
    }
    // Empty / unknown status (e.g., SUBAGENT_STATE_ALIVE or OMP .jsonl)
    match transcript_status
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("done" | "completed") => "completed".to_string(),
        Some("waiting") => "waiting".to_string(),
        Some("failed" | "error") => "failed".to_string(),
        Some("cancelled" | "canceled") => "cancelled".to_string(),
        Some("killed") => "killed".to_string(),
        Some("stopped") => "stopped".to_string(),
        _ => {
            if session_is_active {
                "running".to_string()
            } else {
                "completed".to_string()
            }
        }
    }
}

async fn read_antigravity_transcript_status(conversation_id: &str) -> Option<String> {
    let brain_dir = resolve_antigravity_brain_dir(conversation_id).ok()?;
    let transcript_path = brain_dir
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");
    let raw = tokio::fs::read_to_string(&transcript_path).await.ok()?;
    Some(parse_subagent_transcript_jsonl(conversation_id, &raw).status)
}

pub async fn read_swarm_members(
    root_session_id: String,
) -> Result<Vec<SwarmMemberSnapshot>, String> {
    read_swarm_members_with_active(root_session_id, false).await
}

pub async fn read_swarm_members_with_active(
    root_session_id: String,
    session_is_active: bool,
) -> Result<Vec<SwarmMemberSnapshot>, String> {
    let trimmed = root_session_id.trim();
    let brain_dir = resolve_antigravity_brain_dir(trimmed)?;
    let members_path = brain_dir
        .join(".system_generated")
        .join("swarm")
        .join("members.json");
    let mut out = match tokio::fs::read_to_string(&members_path).await {
        Ok(raw) => parse_swarm_members_json(trimmed, &raw),
        Err(_) => Vec::new(),
    };

    for member in &mut out {
        if !session_is_active && member.status == "running" {
            let ts = read_antigravity_transcript_status(&member.conversation_id).await;
            member.status = reconcile_swarm_member_status(
                &member.status,
                ts.as_deref(),
                session_is_active,
            );
        }
    }

    let subagents_dir = brain_dir.join(".system_generated").join("subagents");
    if let Ok(mut entries) = tokio::fs::read_dir(&subagents_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = tokio::fs::read_to_string(&path).await {
                if let Some(mut member) = parse_detached_subagent_json(trimmed, &raw) {
                    if !out
                        .iter()
                        .any(|m| m.conversation_id == member.conversation_id)
                    {
                        if member.status.is_empty() {
                            let ts =
                                read_antigravity_transcript_status(&member.conversation_id).await;
                            member.status = reconcile_swarm_member_status(
                                &member.status,
                                ts.as_deref(),
                                session_is_active,
                            );
                        }
                        out.push(member);
                    }
                }
            }
        }
    }

    if let Some(omp_dir) = find_omp_session_dir(trimmed) {
        if let Ok(mut entries) = tokio::fs::read_dir(&omp_dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if !is_valid_antigravity_id(stem) {
                    continue;
                }
                let composite_id = format!("omp:{}:{}", trimmed, stem);
                if !out.iter().any(|m| m.conversation_id == composite_id) {
                    let ts = tokio::fs::read_to_string(&path)
                        .await
                        .ok()
                        .map(|raw| parse_omp_subagent_transcript_jsonl(&composite_id, &raw).status);
                    let status = reconcile_swarm_member_status("", ts.as_deref(), session_is_active);
                    out.push(SwarmMemberSnapshot {
                        name: stem.to_string(),
                        role: "omp".to_string(),
                        conversation_id: composite_id,
                        status,
                    });
                }
            }
        }
    }

    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Resolves a Helix session ID (or direct ACP root session ID) to the active
/// `acp_session_id` in SQLite and returns its discovered swarm/subagent members.
pub async fn read_swarm_members_for_session(
    db: &Db,
    session_or_acp_id: String,
) -> Result<Vec<SwarmMemberSnapshot>, String> {
    read_swarm_members_for_session_with_active(db, session_or_acp_id, false).await
}

pub async fn read_swarm_members_for_session_with_acp(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_or_acp_id: String,
) -> Result<Vec<SwarmMemberSnapshot>, String> {
    let trimmed = session_or_acp_id.trim();
    if trimmed.is_empty() {
        return Err("Invalid subagent conversationId".to_string());
    }
    let resolved: Option<(String, Option<String>)> = query_as(
        "SELECT id, acp_session_id FROM sessions WHERE id = ? OR acp_session_id = ? LIMIT 1",
    )
    .bind(trimmed)
    .bind(trimmed)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;
    let helix_session_id = resolved
        .as_ref()
        .map(|(id, _)| id.as_str())
        .unwrap_or(trimmed);
    let session_is_active = acp_manager
        .active_turns
        .lock()
        .map(|m| m.contains_key(helix_session_id) || m.contains_key(trimmed))
        .unwrap_or(false);
    let target_id = resolved
        .and_then(|(_, acp)| acp)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| trimmed.to_string());
    read_swarm_members_with_active(target_id, session_is_active).await
}

pub async fn read_swarm_members_for_session_with_active(
    db: &Db,
    session_or_acp_id: String,
    session_is_active: bool,
) -> Result<Vec<SwarmMemberSnapshot>, String> {
    let trimmed = session_or_acp_id.trim();
    if trimmed.is_empty() {
        return Err("Invalid subagent conversationId".to_string());
    }
    let resolved_acp_id: Option<(Option<String>,)> = query_as(
        "SELECT acp_session_id FROM sessions WHERE id = ? OR acp_session_id = ? LIMIT 1",
    )
    .bind(trimmed)
    .bind(trimmed)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;
    let target_id = resolved_acp_id
        .and_then(|(id,)| id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| trimmed.to_string());
    read_swarm_members_with_active(target_id, session_is_active).await
}

pub async fn read_subagent_activity(
    conversation_id: String,
) -> Result<SubagentActivitySnapshot, String> {
    let trimmed = conversation_id.trim();
    if let Some(rest) = trimmed.strip_prefix("omp:") {
        let mut parts = rest.splitn(2, ':');
        let root_id = parts.next().unwrap_or("");
        let worker_name = parts.next().unwrap_or("");
        if !is_valid_antigravity_id(root_id) || !is_valid_antigravity_id(worker_name) {
            return Err("Invalid OMP subagent conversationId".to_string());
        }
        if let Some(omp_dir) = find_omp_session_dir(root_id) {
            let jsonl_path = omp_dir.join(format!("{}.jsonl", worker_name));
            if let Ok(raw) = tokio::fs::read_to_string(&jsonl_path).await {
                return Ok(parse_omp_subagent_transcript_jsonl(trimmed, &raw));
            }
        }
        return Ok(SubagentActivitySnapshot {
            conversation_id: trimmed.to_string(),
            status: "running".to_string(),
            entries: Vec::new(),
        });
    }
    let brain_dir = resolve_antigravity_brain_dir(trimmed)?;

    let transcript_path = brain_dir
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");

    let mut snapshot = match tokio::fs::read_to_string(&transcript_path).await {
        Ok(raw) => parse_subagent_transcript_jsonl(trimmed, &raw),
        Err(_) => SubagentActivitySnapshot {
            conversation_id: trimmed.to_string(),
            status: "running".to_string(),
            entries: Vec::new(),
        },
    };

    let tasks_dir = brain_dir.join(".system_generated").join("tasks");
    if let Ok(mut dir_entries) = tokio::fs::read_dir(&tasks_dir).await {
        let mut log_paths = Vec::new();
        while let Ok(Some(entry)) = dir_entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("log") {
                log_paths.push(path);
            }
        }
        log_paths.sort();
        for path in log_paths {
            if let Ok(content) = tokio::fs::read_to_string(&path).await {
                let text = content.trim();
                if text.is_empty() {
                    continue;
                }
                let file_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("task.log");
                snapshot.entries.push(SubagentTranscriptEntry {
                    step_index: snapshot.entries.len(),
                    kind: "output".to_string(),
                    status: "LIVE".to_string(),
                    timestamp: String::new(),
                    title: format!("Task log ({})", file_name),
                    text: text.to_string(),
                });
            }
        }
    }

    Ok(snapshot)
}

async fn fetch_remote_subagent_activity_http(
    base_url: &str,
    token: Option<&str>,
    device_id: Option<&str>,
    conversation_id: &str,
) -> Result<SubagentActivitySnapshot, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let clean_base = base_url.trim().trim_end_matches('/');
    let mut parsed_url = reqwest::Url::parse(clean_base)
        .map_err(|e| format!("Invalid remote worker URL '{}': {}", clean_base, e))?;
    {
        let mut segs = parsed_url
            .path_segments_mut()
            .map_err(|_| format!("Remote worker URL '{}' cannot be a base", clean_base))?;
        segs.push("api");
        segs.push("worker");
        segs.push("subagent-activity");
        segs.push(conversation_id.trim());
    }
    let mut req = client.get(parsed_url);
    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok.trim()));
    }
    if let Some(dev) = device_id.filter(|d| !d.trim().is_empty()) {
        req = req.header("X-Helix-Device-Id", dev.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to fetch remote subagent activity: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Remote worker returned HTTP {} for subagent activity",
            resp.status()
        ));
    }
    resp.json::<SubagentActivitySnapshot>()
        .await
        .map_err(|e| format!("Invalid remote subagent activity payload: {}", e))
}

async fn fetch_remote_subagent_activity_from_node(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    node: &crate::worker_nodes::WorkerNode,
    conversation_id: &str,
) -> Result<SubagentActivitySnapshot, String> {
    if node.kind == crate::worker_nodes::WORKER_KIND_REMOTE_HELIX {
        let token = crate::worker_nodes::get_worker_node_token(
            db,
            acp_manager.secret_store.as_ref(),
            &node.id,
        )
        .await
        .ok()
        .flatten();
        return fetch_remote_subagent_activity_http(
            &node.url,
            token.as_deref(),
            node.device_id.as_deref(),
            conversation_id,
        )
        .await;
    }
    if node.kind == crate::worker_nodes::WORKER_KIND_SSH_REMOTE {
        let cfg = crate::worker::SshWorkerConfig::from_json(&node.config_json)?;
        let stored_token = crate::worker_nodes::get_worker_node_token(
            db,
            acp_manager.secret_store.as_ref(),
            &node.id,
        )
        .await
        .ok()
        .flatten();
        let tunnel_key = format!("subagent-activity-{}", node.id);
        let handle = acp_manager
            .ssh_tunnels
            .ensure_tunnel(&tunnel_key, &cfg, stored_token, node.device_id.clone())
            .await?;
        let local_base = format!("http://127.0.0.1:{}", handle.local_port);
        let res = fetch_remote_subagent_activity_http(
            &local_base,
            Some(handle.token.as_str()),
            Some(handle.device_id.as_str()),
            conversation_id,
        )
        .await;
        let _ = acp_manager.ssh_tunnels.close_tunnel(&tunnel_key).await;
        return res;
    }
    Err(format!(
        "Remote subagent activity is not supported for worker kind '{}'",
        node.kind
    ))
}

/// Reads subagent activity locally first, then falls back to the remote worker node
/// that executed the delegated session (if any) when local transcripts are absent.
pub async fn read_subagent_activity_with_remote(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    conversation_id: String,
    session_id: Option<String>,
) -> Result<SubagentActivitySnapshot, String> {
    let local_res = read_subagent_activity(conversation_id.clone()).await;
    if let Ok(ref snap) = local_res {
        if !snap.entries.is_empty() {
            return local_res;
        }
    }

    let trimmed_conv = conversation_id.trim();
    if trimmed_conv.is_empty() {
        return local_res;
    }

    let mut candidate_nodes: Vec<crate::worker_nodes::WorkerNode> = Vec::new();
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();

    if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(node_id) = acp_manager.remote_delegations.find_node_id_for_session(sid).await {
            if let Ok(node) = crate::worker_nodes::get_worker_node(db, &node_id).await {
                if node.enabled && seen_ids.insert(node.id.clone()) {
                    candidate_nodes.push(node);
                }
            }
        }

        // After an app restart the in-memory RemoteDelegationTracker is empty; match
        // delegated session title suffix `(<node_name>)` against enabled worker nodes.
        if candidate_nodes.is_empty() {
            if let Ok(session) = get_session(db, sid.to_string()).await {
                if let Ok(all_nodes) = crate::worker_nodes::list_worker_nodes(db).await {
                    let title_trimmed = session.title.trim();
                    for node in all_nodes.into_iter().filter(|n| n.enabled) {
                        let suffix = format!("({})", node.name.trim());
                        if !node.name.trim().is_empty()
                            && title_trimmed.ends_with(&suffix)
                            && seen_ids.insert(node.id.clone())
                        {
                            candidate_nodes.push(node);
                        }
                    }
                }
            }
        }
    }

    // Fallback: try any enabled direct HTTP `remote_helix` worker nodes (fast, no SSH spawn).
    if let Ok(all_nodes) = crate::worker_nodes::list_worker_nodes(db).await {
        for node in all_nodes
            .into_iter()
            .filter(|n| n.enabled && n.kind == crate::worker_nodes::WORKER_KIND_REMOTE_HELIX)
        {
            if seen_ids.insert(node.id.clone()) {
                candidate_nodes.push(node);
            }
        }
    }

    for node in candidate_nodes {
        if let Ok(remote_snap) =
            fetch_remote_subagent_activity_from_node(db, acp_manager, &node, trimmed_conv).await
        {
            if !remote_snap.entries.is_empty() {
                return Ok(remote_snap);
            }
        }
    }

    local_res
}

pub fn resolve_session_working_dir(
    session: &Session,
    project: Option<&Project>,
    agent_config: &str,
) -> String {
    if let Some(wt) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return wt.to_string();
    }
    extract_working_dir_opt(project, agent_config)
}

pub fn create_git_worktree(repo_dir: &str, branch_name: &str) -> Result<(String, String), String> {
    let trimmed_dir = repo_dir.trim();
    if trimmed_dir.is_empty() {
        return Err("Working directory is not configured".to_string());
    }
    let trimmed_branch = branch_name.trim();
    if trimmed_branch.is_empty() {
        return Err("Branch name cannot be empty".to_string());
    }

    let root_out = git_command(trimmed_dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("Failed to run git: {}", e))?;
    if !root_out.status.success() {
        return Err("Working directory is not a git repository".to_string());
    }
    let repo_root = String::from_utf8_lossy(&root_out.stdout)
        .trim()
        .to_string();

    let sanitized: String = trimmed_branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();

    let worktrees_parent = std::path::Path::new(&repo_root).join(".helix-worktrees");
    std::fs::create_dir_all(&worktrees_parent)
        .map_err(|e| format!("Failed to create .helix-worktrees dir: {}", e))?;

    let wt_path = worktrees_parent.join(&sanitized);
    let wt_path_str = wt_path.to_string_lossy().to_string();

    let add_out = git_command(&repo_root)
        .args(["worktree", "add", "-b", trimmed_branch, &wt_path_str])
        .output()
        .map_err(|e| format!("Failed to run git worktree add: {}", e))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git worktree add failed".to_string()
        } else {
            stderr
        });
    }

    Ok((wt_path_str, trimmed_branch.to_string()))
}

fn sanitize_worktree_dir_name(branch: &str) -> String {
    branch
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

fn is_valid_git_worktree_dir(path: &std::path::Path) -> bool {
    if !path.is_dir() || !path.join(".git").exists() {
        return false;
    }
    let path_str = path.to_string_lossy().to_string();
    git_command(&path_str)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .map(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "true")
        .unwrap_or(false)
}

fn git_branch_exists(repo_root: &str, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{}", branch);
    git_command(repo_root)
        .args(["show-ref", "--verify", "--quiet", &ref_name])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn create_unique_suffixed_worktree(
    repo_root: &str,
    worktrees_parent: &std::path::Path,
    base_branch: &str,
    start_point: Option<&str>,
) -> Result<(String, String), String> {
    let suffix_raw = Uuid::new_v4().simple().to_string();
    let suffix = &suffix_raw[..6];
    let unique_branch = format!("{}-r{}", base_branch, suffix);
    let unique_sanitized = sanitize_worktree_dir_name(&unique_branch);
    let unique_wt_path = worktrees_parent.join(&unique_sanitized);
    let unique_wt_path_str = unique_wt_path.to_string_lossy().to_string();

    let mut args = vec![
        "worktree",
        "add",
        "-b",
        &unique_branch,
        &unique_wt_path_str,
    ];
    if let Some(sp) = start_point.map(str::trim).filter(|s| !s.is_empty()) {
        args.push(sp);
    }
    let add_out = git_command(repo_root)
        .args(&args)
        .output()
        .map_err(|e| format!("Failed to run git worktree add: {}", e))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git worktree add failed".to_string()
        } else {
            stderr
        });
    }
    Ok((unique_wt_path_str, unique_branch))
}

/// Creates a git worktree for `branch_name` under `<repo_root>/.helix-worktrees/`,
/// or cleanly reuses / re-attaches an existing worktree or branch after a crash/retry.
pub fn create_or_reuse_git_worktree(
    repo_dir: &str,
    branch_name: &str,
) -> Result<(String, String), String> {
    create_or_reuse_git_worktree_from_ref(repo_dir, branch_name, None)
}

/// Creates a git worktree for `branch_name` under `<repo_root>/.helix-worktrees/` branched off
/// `start_point` (or `HEAD` when `None`), or cleanly reuses / re-attaches an existing worktree
/// or branch after a crash/retry.
pub fn create_or_reuse_git_worktree_from_ref(
    repo_dir: &str,
    branch_name: &str,
    start_point: Option<&str>,
) -> Result<(String, String), String> {
    let trimmed_dir = repo_dir.trim();
    if trimmed_dir.is_empty() {
        return Err("Working directory is not configured".to_string());
    }
    let trimmed_branch = branch_name.trim();
    if trimmed_branch.is_empty() {
        return Err("Branch name cannot be empty".to_string());
    }
    let trimmed_start_point = start_point.map(str::trim).filter(|s| !s.is_empty());

    let root_out = git_command(trimmed_dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("Failed to run git: {}", e))?;
    if !root_out.status.success() {
        return Err("Working directory is not a git repository".to_string());
    }
    let repo_root = String::from_utf8_lossy(&root_out.stdout)
        .trim()
        .to_string();

    // Best-effort prune stale worktree metadata from previous crashed runs
    let _ = git_command(&repo_root).args(["worktree", "prune"]).output();

    let sanitized = sanitize_worktree_dir_name(trimmed_branch);
    let worktrees_parent = std::path::Path::new(&repo_root).join(".helix-worktrees");
    std::fs::create_dir_all(&worktrees_parent)
        .map_err(|e| format!("Failed to create .helix-worktrees dir: {}", e))?;

    let wt_path = worktrees_parent.join(&sanitized);
    let wt_path_str = wt_path.to_string_lossy().to_string();

    // Case A: Existing valid worktree at wt_path — reuse it directly (preserves partial edits/commits).
    if is_valid_git_worktree_dir(&wt_path) {
        let resolved_branch = git_command(&wt_path_str)
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|b| !b.is_empty() && b != "HEAD")
            .unwrap_or_else(|| trimmed_branch.to_string());
        return Ok((wt_path_str, resolved_branch));
    }

    // Case C (non-worktree collision): wt_path exists on disk but is not a valid git worktree.
    if wt_path.exists() {
        return create_unique_suffixed_worktree(
            &repo_root,
            &worktrees_parent,
            trimmed_branch,
            trimmed_start_point,
        );
    }

    // Case B: Branch already exists in git, but wt_path does not exist — attach without `-b`.
    if git_branch_exists(&repo_root, trimmed_branch) {
        let attach_out = git_command(&repo_root)
            .args(["worktree", "add", &wt_path_str, trimmed_branch])
            .output()
            .map_err(|e| format!("Failed to run git worktree add: {}", e))?;
        if attach_out.status.success() {
            return Ok((wt_path_str, trimmed_branch.to_string()));
        }
        // Fallback if branch is already checked out elsewhere
        return create_unique_suffixed_worktree(
            &repo_root,
            &worktrees_parent,
            trimmed_branch,
            trimmed_start_point,
        );
    }

    // Normal path: neither wt_path nor branch exists.
    let mut args = vec!["worktree", "add", "-b", trimmed_branch, &wt_path_str];
    if let Some(sp) = trimmed_start_point {
        args.push(sp);
    }
    let add_out = git_command(&repo_root)
        .args(&args)
        .output()
        .map_err(|e| format!("Failed to run git worktree add: {}", e))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git worktree add failed".to_string()
        } else {
            stderr
        });
    }

    Ok((wt_path_str, trimmed_branch.to_string()))
}

fn resolve_git_repo_root(dir: &str) -> Result<String, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err("Working directory is not configured".to_string());
    }
    let out = git_command(trimmed)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("Failed to run git: {}", e))?;
    if !out.status.success() {
        return Err("Working directory is not a git repository".to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

async fn apply_worktree_post_create(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    base_dir: &str,
    wt_path: &str,
    wt_branch: &str,
) {
    let repo_root = match resolve_git_repo_root(base_dir) {
        Ok(r) => r,
        Err(_) => return,
    };

    let config = match crate::worktree::load_worktree_config(std::path::Path::new(&repo_root)) {
        Ok(c) => c,
        Err(err) => {
            emit_console(
                sink,
                Some(&acp_manager.session_console_logs),
                session_id,
                "stderr",
                Some("worktree:config".to_string()),
                format!("Failed to load worktree config: {}", err),
            );
            return;
        }
    };

    if !config.include_patterns.is_empty() {
        let repo_pb = std::path::PathBuf::from(&repo_root);
        let wt_pb = std::path::PathBuf::from(wt_path);
        let cfg_clone = config.clone();
        match tokio::task::spawn_blocking(move || {
            crate::worktree::apply_worktree_includes(&repo_pb, &wt_pb, &cfg_clone)
        })
        .await
        {
            Ok(Ok(report)) => {
                if !report.copied_files.is_empty() {
                    emit_console(
                        sink,
                        Some(&acp_manager.session_console_logs),
                        session_id,
                        "info",
                        Some("worktree:include".to_string()),
                        format!(
                            "Copied {} gitignored file(s) into worktree: {}",
                            report.copied_files.len(),
                            report.copied_files.join(", ")
                        ),
                    );
                }
                for blocked in &report.blocked_paths {
                    emit_console(
                        sink,
                        Some(&acp_manager.session_console_logs),
                        session_id,
                        "stderr",
                        Some("worktree:include".to_string()),
                        format!("Blocked unsafe worktree include '{}': {}", blocked.path, blocked.reason),
                    );
                }
                for warn in &report.warnings {
                    emit_console(
                        sink,
                        Some(&acp_manager.session_console_logs),
                        session_id,
                        "stderr",
                        Some("worktree:include".to_string()),
                        warn.clone(),
                    );
                }
                crate::worktree::emit_worktree_hook_event(
                    sink,
                    crate::worktree::WorktreeHookEvent {
                        session_id: session_id.to_string(),
                        repo_root: crate::worktree::normalize_repo_root(&repo_root),
                        worktree_path: wt_path.to_string(),
                        phase: "include".to_string(),
                        status: "completed".to_string(),
                        command_index: None,
                        command: None,
                        stream: Some("system".to_string()),
                        line: Some(format!(
                            "Copied {} file(s) into worktree",
                            report.copied_files.len()
                        )),
                        exit_code: Some(0),
                        copied_files: Some(report.copied_files),
                        blocked_paths: if report.blocked_paths.is_empty() {
                            None
                        } else {
                            Some(report.blocked_paths)
                        },
                        hooks_hash: None,
                        setup_commands: None,
                        teardown_commands: None,
                        timestamp: Utc::now().to_rfc3339(),
                    },
                );
            }
            Ok(Err(err)) => {
                emit_console(
                    sink,
                    Some(&acp_manager.session_console_logs),
                    session_id,
                    "stderr",
                    Some("worktree:include".to_string()),
                    format!("Worktree include copy error: {}", err),
                );
            }
            Err(err) => {
                emit_console(
                    sink,
                    Some(&acp_manager.session_console_logs),
                    session_id,
                    "stderr",
                    Some("worktree:include".to_string()),
                    format!("Worktree include task join error: {}", err),
                );
            }
        }
    }

    if !config.setup.is_empty() {
        let _ = crate::worktree::run_worktree_hooks(
            sink,
            Some(&acp_manager.session_console_logs),
            db,
            session_id,
            &repo_root,
            wt_path,
            Some(wt_branch),
            "setup",
            &config,
        )
        .await;
    }
}

pub async fn create_or_reuse_session_worktree(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    create_or_reuse_session_worktree_with_sink(None, db, acp_manager, session_id, branch_name).await
}

pub async fn create_or_reuse_session_worktree_with_sink(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    create_or_reuse_session_worktree_from_ref_with_sink(
        sink,
        db,
        acp_manager,
        session_id,
        branch_name,
        None,
    )
    .await
}

pub async fn create_or_reuse_session_worktree_from_ref_with_sink(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    branch_name: Option<String>,
    start_point: Option<String>,
) -> Result<Session, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let base_dir = extract_working_dir_opt(project.as_ref(), &agent_config);
    let ui_settings = crate::ui_preferences::get_ui_settings(db).await;
    let disk_metrics = acp_manager
        .workstream_governor
        .sample_metrics_for_path(Some(std::path::Path::new(&base_dir)));
    if let Some(err_msg) = crate::host_resources::check_min_free_disk_guard(
        disk_metrics.disk_info(),
        ui_settings.resource_guard_min_free_disk_gb,
    ) {
        return Err(err_msg);
    }
    let short_id = &session_id[..8.min(session_id.len())];
    let branch = branch_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("helix/{}", short_id));

    let (wt_path, wt_branch) =
        create_or_reuse_git_worktree_from_ref(&base_dir, &branch, start_point.as_deref())?;
    let now = Utc::now();
    query(
        "UPDATE sessions SET worktree_path = ?, worktree_branch = ?, acp_session_id = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&now)
    .bind(&session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = stale.client.close().await;
    }
    acp_manager.clear_session_memory_versions(&session_id);

    apply_worktree_post_create(
        sink,
        db,
        acp_manager,
        &session_id,
        &base_dir,
        &wt_path,
        &wt_branch,
    )
    .await;

    fetch_session(db, &session_id).await
}

pub async fn create_session_worktree(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    create_session_worktree_with_sink(None, db, acp_manager, session_id, branch_name).await
}

pub async fn create_session_worktree_with_sink(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let base_dir = extract_working_dir_opt(project.as_ref(), &agent_config);
    let ui_settings = crate::ui_preferences::get_ui_settings(db).await;
    let disk_metrics = acp_manager
        .workstream_governor
        .sample_metrics_for_path(Some(std::path::Path::new(&base_dir)));
    if let Some(err_msg) = crate::host_resources::check_min_free_disk_guard(
        disk_metrics.disk_info(),
        ui_settings.resource_guard_min_free_disk_gb,
    ) {
        return Err(err_msg);
    }
    let short_id = &session_id[..8.min(session_id.len())];
    let branch = branch_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("helix/{}", short_id));

    let (wt_path, wt_branch) = create_git_worktree(&base_dir, &branch)?;
    let now = Utc::now();
    query(
        "UPDATE sessions SET worktree_path = ?, worktree_branch = ?, acp_session_id = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&now)
    .bind(&session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = stale.client.close().await;
    }
    acp_manager.clear_session_memory_versions(&session_id);

    apply_worktree_post_create(
        sink,
        db,
        acp_manager,
        &session_id,
        &base_dir,
        &wt_path,
        &wt_branch,
    )
    .await;

    fetch_session(db, &session_id).await
}

async fn resolve_repo_root_for_worktree_rpc(
    db: &Db,
    session_id: Option<&str>,
    repo_dir: Option<&str>,
) -> Result<(String, Option<String>), String> {
    if let Some(dir) = repo_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let root = resolve_git_repo_root(dir)?;
        return Ok((root, None));
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let session = fetch_session(db, sid).await?;
        let project = match session.project_id.as_deref() {
            Some(pid) => fetch_project(db, pid).await.ok(),
            None => None,
        };
        let agent_config = match session.agent_connection_id.as_deref() {
            Some(aid) => fetch_agent_connection(db, aid)
                .await
                .map(|a| a.config)
                .unwrap_or_default(),
            None => String::new(),
        };
        let base_dir = extract_working_dir_opt(project.as_ref(), &agent_config);
        let dir = if !base_dir.trim().is_empty() {
            base_dir
        } else {
            session.worktree_path.clone().unwrap_or_default()
        };
        let root = resolve_git_repo_root(&dir)?;
        return Ok((root, session.worktree_path));
    }
    Err("Either sessionId or repoDir must be provided".to_string())
}

pub async fn get_worktree_config(
    db: &Db,
    session_id: Option<String>,
    repo_dir: Option<String>,
) -> Result<crate::worktree::WorktreeConfigStatus, String> {
    let (repo_root, wt_path) =
        resolve_repo_root_for_worktree_rpc(db, session_id.as_deref(), repo_dir.as_deref()).await?;
    crate::worktree::get_worktree_config_status(db, &repo_root, wt_path).await
}

pub async fn set_worktree_repo_trust(
    db: &Db,
    repo_root: Option<String>,
    session_id: Option<String>,
    trusted: bool,
    config_hash: Option<String>,
) -> Result<crate::worktree::WorktreeRepoTrustRecord, String> {
    let (resolved_root, _) =
        resolve_repo_root_for_worktree_rpc(db, session_id.as_deref(), repo_root.as_deref()).await?;
    crate::worktree::set_repo_trust(db, &resolved_root, trusted, config_hash).await
}

pub async fn run_worktree_setup_hooks(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<crate::worktree::WorktreeHookRunResult, String> {
    let session = fetch_session(db, &session_id).await?;
    let wt_path = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Session does not have an active worktree".to_string())?
        .to_string();
    let (repo_root, _) = resolve_repo_root_for_worktree_rpc(db, Some(&session_id), None).await?;
    let config = crate::worktree::load_worktree_config(std::path::Path::new(&repo_root))?;
    crate::worktree::run_worktree_hooks(
        sink,
        Some(&acp_manager.session_console_logs),
        db,
        &session_id,
        &repo_root,
        &wt_path,
        session.worktree_branch.as_deref(),
        "setup",
        &config,
    )
    .await
}

pub async fn remove_session_worktree(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    force: Option<bool>,
) -> Result<Session, String> {
    let session = fetch_session(db, &session_id).await?;
    let wt_path = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Session does not have an active worktree".to_string())?
        .to_string();

    let (repo_root, _) = resolve_repo_root_for_worktree_rpc(db, Some(&session_id), None).await?;

    // Run teardown hooks if configured and repo is trusted
    if let Ok(config) = crate::worktree::load_worktree_config(std::path::Path::new(&repo_root)) {
        if !config.teardown.is_empty() {
            let _ = crate::worktree::run_worktree_hooks(
                sink,
                Some(&acp_manager.session_console_logs),
                db,
                &session_id,
                &repo_root,
                &wt_path,
                session.worktree_branch.as_deref(),
                "teardown",
                &config,
            )
            .await;
        }
    }

    // Prune all checkpoints for this session before removing the worktree
    let _ = crate::worktree::prune_checkpoints_for_sessions(db, &[session_id.clone()]).await;

    // Close active ACP session & PTYs bound to the worktree before removing directory
    if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = stale.client.close().await;
    }
    acp_manager.pty_manager.close_for_session(&session_id);
    acp_manager.clear_session_memory_versions(&session_id);

    let repo_clone = repo_root.clone();
    let wt_clone = wt_path.clone();
    let force_rm = force.unwrap_or(true);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut cmd = git_command(&repo_clone);
        cmd.arg("worktree").arg("remove");
        if force_rm {
            cmd.arg("--force");
        }
        cmd.arg(&wt_clone);
        let out = cmd
            .output()
            .map_err(|e| format!("Failed to run git worktree remove: {}", e))?;
        if !out.status.success() {
            let wt_pb = std::path::Path::new(&wt_clone);
            if force_rm && wt_pb.exists() {
                std::fs::remove_dir_all(wt_pb)
                    .map_err(|e| format!("Failed to remove worktree directory: {}", e))?;
                let _ = git_command(&repo_clone).args(["worktree", "prune"]).output();
            } else {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    "git worktree remove failed".to_string()
                } else {
                    stderr
                });
            }
        }
        let _ = git_command(&repo_clone).args(["worktree", "prune"]).output();
        Ok(())
    })
    .await
    .map_err(|e| format!("Worktree removal task failed: {}", e))??;

    let now = Utc::now();
    query(
        "UPDATE sessions SET worktree_path = NULL, worktree_branch = NULL, acp_session_id = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(&now)
    .bind(&session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    fetch_session(db, &session_id).await
}

pub async fn list_worktree_checkpoints(
    db: &Db,
    session_id: String,
) -> Result<Vec<crate::worktree::WorktreeCheckpoint>, String> {
    crate::worktree::list_checkpoints_for_session(db, &session_id).await
}

pub async fn create_worktree_checkpoint(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    session_id: String,
    message_id: Option<String>,
    prompt_preview: Option<String>,
) -> Result<crate::worktree::WorktreeCheckpoint, String> {
    let session = fetch_session(db, &session_id).await?;
    let wt_path = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Session does not have an active worktree".to_string())?;
    crate::worktree::create_and_store_checkpoint(
        db,
        sink,
        &session_id,
        None,
        message_id,
        wt_path,
        prompt_preview.as_deref().unwrap_or(""),
    )
    .await
}

pub async fn preview_worktree_checkpoint_restore(
    db: &Db,
    checkpoint_id: String,
) -> Result<crate::worktree::CheckpointRestorePreview, String> {
    crate::worktree::preview_checkpoint_restore(db, &checkpoint_id).await
}

pub async fn restore_worktree_checkpoint(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    checkpoint_id: String,
) -> Result<crate::worktree::CheckpointRestoreResult, String> {
    crate::worktree::restore_checkpoint(db, sink, &checkpoint_id).await
}

pub async fn prune_worktree_checkpoints(db: &Db, session_id: String) -> Result<usize, String> {
    crate::worktree::prune_checkpoints_for_sessions(db, &[session_id]).await
}

pub fn git_commit_all(dir: &str, message: &str) -> Result<String, String> {
    let trimmed_dir = dir.trim();
    if trimmed_dir.is_empty() {
        return Err("Working directory is not configured".to_string());
    }
    let trimmed_msg = message.trim();
    if trimmed_msg.is_empty() {
        return Err("Commit message cannot be empty".to_string());
    }

    let add_out = git_command(trimmed_dir)
        .args(["add", "-A"])
        .output()
        .map_err(|e| format!("Failed to run git add: {}", e))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git add failed".to_string()
        } else {
            stderr
        });
    }

    let commit_out = git_command(trimmed_dir)
        .args(["commit", "-m", trimmed_msg])
        .output()
        .map_err(|e| format!("Failed to run git commit: {}", e))?;
    if !commit_out.status.success() {
        let stderr = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&commit_out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "git commit failed".to_string()
        });
    }

    let sha_out = git_command(trimmed_dir)
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .map_err(|e| format!("Failed to read commit SHA: {}", e))?;
    Ok(String::from_utf8_lossy(&sha_out.stdout).trim().to_string())
}

pub fn commit_directory_changes(dir: &str, message: &str) -> Result<String, String> {
    git_commit_all(dir, message)
}

pub async fn commit_session_changes_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    message: String,
) -> Result<String, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::commit_remote_session_changes(
            db,
            acp_manager,
            &session,
            message,
        )
        .await;
    }
    commit_session_changes(db, session_id, message).await
}

pub async fn commit_session_changes(
    db: &Db,
    session_id: String,
    message: String,
) -> Result<String, String> {
    let session = fetch_session(db, &session_id).await?;
    let project = match session.project_id.as_deref() {
        Some(pid) => Some(fetch_project(db, pid).await?),
        None => None,
    };
    let agent_config = match session.agent_connection_id.as_deref() {
        Some(aid) => fetch_agent_connection(db, aid)
            .await
            .map(|a| a.config)
            .unwrap_or_default(),
        None => String::new(),
    };
    let dir = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
    git_commit_all(&dir, &message)
}

// ---------------------------------------------------------------------------
// Memory Service Commands
// ---------------------------------------------------------------------------

pub async fn get_memory_config(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
) -> crate::memory::MemoryConfig {
    crate::memory::load_memory_config_with_secrets(db, secret_store).await
}

pub async fn update_memory_config(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    config: crate::memory::MemoryConfig,
) -> Result<crate::memory::MemoryConfig, String> {
    crate::memory::save_memory_config_with_secrets(db, secret_store, &config).await
}

pub async fn get_memory_context(
    db: &Db,
    scope: crate::memory::MemoryScope,
) -> Result<crate::memory::MemoryContext, String> {
    crate::memory::resolve_memory_context(db, &scope).await
}

pub async fn get_agent_memory_status(
    db: &Db,
    agent_id: String,
) -> Result<crate::memory::AgentMemoryStatus, String> {
    let agent = fetch_agent_connection(db, &agent_id).await?;
    Ok(crate::memory::resolve_agent_memory_status(&agent))
}

pub async fn test_memory_connection(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
) -> crate::memory::MemoryHealth {
    let target = match crate::memory::resolve_memory_target(
        db,
        secret_store,
        &crate::memory::MemoryScope::global(),
    )
    .await
    {
        Ok(t) => t,
        Err(e) => {
            return crate::memory::MemoryHealth {
                ok: false,
                provider: "hindsight".to_string(),
                message: e,
            };
        }
    };

    let mut health = match target.provider {
        Some(provider) => provider.health_check().await,
        None => crate::memory::MemoryHealth {
            ok: true,
            provider: "none".to_string(),
            message: "Memory provider is disabled.".to_string(),
        },
    };
    if health.ok && target.config.provider == crate::memory::ProviderKind::Hindsight {
        if let Ok((resolved_key, secrets)) = crate::memory::resolve_hindsight_api_key(
            db,
            secret_store,
            &target.config.hindsight_api_key,
        )
        .await
        {
            let hs = crate::memory::hindsight::HindsightMemoryProvider::with_resolved_api_key(
                target.config.clone(),
                resolved_key,
                secrets,
            );
            let target_bank = {
                let trimmed = target.config.hindsight_default_bank.trim();
                if trimmed.is_empty() {
                    crate::memory::DEFAULT_HINDSIGHT_BANK
                } else {
                    trimmed
                }
            };
            if let Ok(banks) = hs.list_banks().await {
                if !banks.iter().any(|b| b.bank_id == target_bank) {
                    if hs.ensure_bank(target_bank, None).await.is_ok() {
                        health.message =
                            format!("{} (created bank '{}')", health.message, target_bank);
                    }
                }
            }
        }
    }
    health
}

pub async fn list_hindsight_banks(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<crate::memory::HindsightBank>, String> {
    let mut cfg = crate::memory::load_memory_config_with_secrets(db, secret_store).await;
    if let Some(url) = base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cfg.hindsight_base_url = url.to_string();
    }
    let key_input = api_key.unwrap_or_else(|| cfg.hindsight_api_key.clone());
    let (resolved_key, secrets) =
        crate::memory::resolve_hindsight_api_key(db, secret_store, &key_input).await?;
    crate::memory::hindsight::HindsightMemoryProvider::with_resolved_api_key(
        cfg,
        resolved_key,
        secrets,
    )
    .list_banks()
    .await
}

pub async fn ensure_hindsight_bank(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    base_url: Option<String>,
    api_key: Option<String>,
    bank_id: String,
) -> Result<crate::memory::HindsightBank, String> {
    let mut cfg = crate::memory::load_memory_config_with_secrets(db, secret_store).await;
    if let Some(url) = base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cfg.hindsight_base_url = url.to_string();
    }
    let key_input = api_key.unwrap_or_else(|| cfg.hindsight_api_key.clone());
    let (resolved_key, secrets) =
        crate::memory::resolve_hindsight_api_key(db, secret_store, &key_input).await?;
    crate::memory::hindsight::HindsightMemoryProvider::with_resolved_api_key(
        cfg,
        resolved_key,
        secrets,
    )
    .ensure_bank(&bank_id, None)
    .await
}

async fn resolve_scope_and_provider(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: &crate::memory::MemoryScope,
) -> Result<
    (
        crate::memory::MemoryScope,
        Arc<dyn crate::memory::MemoryProvider>,
        String,
    ),
    String,
> {
    let target = crate::memory::resolve_memory_target(db, secret_store, scope).await?;
    let provider = target
        .provider
        .ok_or_else(|| "Memory provider is disabled".to_string())?;
    Ok((target.effective_scope, provider, target.target_key))
}

pub async fn list_memories(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<crate::memory::MemoryItem>, String> {
    let (eff_scope, provider, _) = resolve_scope_and_provider(db, secret_store, &scope).await?;
    provider
        .list(&eff_scope, query.as_deref(), limit.unwrap_or(50))
        .await
}

pub async fn retain_memory(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
    content: String,
    tags: Vec<String>,
    source: Option<String>,
    pinned: Option<bool>,
) -> Result<crate::memory::MemoryItem, String> {
    let (eff_scope, provider, target_key) =
        resolve_scope_and_provider(db, secret_store, &scope).await?;
    let item = provider
        .retain(
            &eff_scope,
            content,
            tags,
            source.unwrap_or_else(|| "manual".to_string()),
            pinned.unwrap_or(false),
        )
        .await?;
    crate::memory::bump_memory_version_for(&target_key);
    Ok(item)
}

pub async fn recall_memories(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<crate::memory::MemoryItem>, String> {
    let (eff_scope, provider, _) = resolve_scope_and_provider(db, secret_store, &scope).await?;
    provider
        .recall(&eff_scope, &query, limit.unwrap_or(5))
        .await
}

pub async fn reflect_memories(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
    query: String,
) -> Result<crate::memory::MemoryReflectResult, String> {
    let (eff_scope, provider, _) = resolve_scope_and_provider(db, secret_store, &scope).await?;
    provider.reflect(&eff_scope, &query).await
}

pub async fn set_memory_pinned(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: Option<crate::memory::MemoryScope>,
    id: String,
    pinned: bool,
) -> Result<crate::memory::MemoryItem, String> {
    let effective_input_scope = match scope {
        Some(s) => s,
        None => {
            let row: Option<(String, Option<String>)> =
                query_as("SELECT scope, project_id FROM memories WHERE id = ?")
                    .bind(&id)
                    .fetch_optional(db)
                    .await
                    .map_err(|e| e.to_string())?;
            match row {
                Some((s, Some(pid))) if s == "project" && !pid.trim().is_empty() => {
                    crate::memory::MemoryScope::project(pid, None)
                }
                Some((s, _)) if s == "global" => crate::memory::MemoryScope::global(),
                _ => return Err(format!("Memory '{}' not found", id)),
            }
        }
    };
    let (eff_scope, provider, target_key) =
        resolve_scope_and_provider(db, secret_store, &effective_input_scope).await?;
    let item = provider.set_pinned(&eff_scope, &id, pinned).await?;
    crate::memory::bump_memory_version_for(&target_key);
    Ok(item)
}

pub async fn forget_memory(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
    id: String,
) -> Result<(), String> {
    let (eff_scope, provider, target_key) =
        resolve_scope_and_provider(db, secret_store, &scope).await?;
    provider.forget(&eff_scope, &id).await?;
    crate::memory::bump_memory_version_for(&target_key);
    Ok(())
}

pub async fn clear_memories(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    scope: crate::memory::MemoryScope,
) -> Result<usize, String> {
    let (eff_scope, provider, target_key) =
        resolve_scope_and_provider(db, secret_store, &scope).await?;
    let count = provider.clear(&eff_scope).await?;
    crate::memory::bump_memory_version_for(&target_key);
    Ok(count)
}

// ---------------------------------------------------------------------------
// MCP Servers
// ---------------------------------------------------------------------------

pub fn parse_mcp_id_list(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

pub fn resolve_effective_mcp_server_ids(
    session_override: Option<&str>,
    project_ids: Option<&str>,
    servers: &[crate::models::McpServer],
) -> Vec<String> {
    let valid: std::collections::HashSet<&str> = servers.iter().map(|s| s.id.as_str()).collect();
    if let Some(raw) = session_override {
        return parse_mcp_id_list(raw)
            .into_iter()
            .filter(|id| valid.contains(id.as_str()))
            .collect();
    }
    if let Some(raw) = project_ids {
        return parse_mcp_id_list(raw)
            .into_iter()
            .filter(|id| valid.contains(id.as_str()))
            .collect();
    }
    servers
        .iter()
        .filter(|s| s.enabled_by_default)
        .map(|s| s.id.clone())
        .collect()
}

fn json_kv_to_acp_pairs(val: Option<&Value>) -> Vec<Value> {
    match val {
        Some(Value::Array(arr)) => arr.clone(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(k, v)| {
                let s = v
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| v.to_string());
                serde_json::json!({ "name": k, "value": s })
            })
            .collect(),
        _ => Vec::new(),
    }
}

pub fn build_acp_mcp_server_descriptor(srv: &crate::models::McpServer) -> Result<Value, String> {
    let cfg: Value = serde_json::from_str(&srv.config)
        .map_err(|e| format!("Invalid MCP config JSON for '{}': {}", srv.name, e))?;
    build_acp_mcp_server_descriptor_from_value(srv, &cfg)
}

pub async fn build_acp_mcp_server_descriptor_resolved(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    srv: &crate::models::McpServer,
) -> Result<Value, String> {
    let raw_cfg: Value = serde_json::from_str(&srv.config)
        .map_err(|e| format!("Invalid MCP config JSON for '{}': {}", srv.name, e))?;
    let (resolved_cfg, _secrets) = secret_store.resolve_json_strings(db, &raw_cfg).await?;
    build_acp_mcp_server_descriptor_from_value(srv, &resolved_cfg)
}

fn build_acp_mcp_server_descriptor_from_value(
    srv: &crate::models::McpServer,
    cfg: &Value,
) -> Result<Value, String> {
    let transport = srv.transport.trim().to_ascii_lowercase();
    if transport == "http" {
        let url = cfg
            .get("url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP server '{}' (http) is missing 'url'", srv.name))?;
        let headers = json_kv_to_acp_pairs(cfg.get("headers"));
        Ok(serde_json::json!({
            "type": "http",
            "name": srv.name,
            "url": url,
            "headers": headers,
        }))
    } else {
        let command = cfg
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP server '{}' (stdio) is missing 'command'", srv.name))?;
        let args: Vec<String> = cfg
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let env = json_kv_to_acp_pairs(cfg.get("env"));
        Ok(serde_json::json!({
            "type": "stdio",
            "name": srv.name,
            "command": command,
            "args": args,
            "env": env,
        }))
    }
}

pub async fn create_mcp_server(
    db: &Db,
    name: String,
    transport: String,
    config: String,
    enabled_by_default: bool,
) -> Result<crate::models::McpServer, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let norm_transport = if transport.trim().eq_ignore_ascii_case("http") {
        "http".to_string()
    } else {
        "stdio".to_string()
    };
    let cfg = if config.trim().is_empty() {
        "{}".to_string()
    } else {
        config
    };
    sqlx::query(
        "INSERT INTO mcp_servers (id, name, transport, config, enabled_by_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(name.trim())
    .bind(&norm_transport)
    .bind(&cfg)
    .bind(enabled_by_default)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    sqlx::query_as::<_, crate::models::McpServer>("SELECT * FROM mcp_servers WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_mcp_servers(db: &Db) -> Result<Vec<crate::models::McpServer>, String> {
    sqlx::query_as::<_, crate::models::McpServer>(
        "SELECT * FROM mcp_servers ORDER BY name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn update_mcp_server(
    db: &Db,
    id: String,
    name: String,
    transport: String,
    config: String,
    enabled_by_default: bool,
) -> Result<crate::models::McpServer, String> {
    let now = chrono::Utc::now();
    let norm_transport = if transport.trim().eq_ignore_ascii_case("http") {
        "http".to_string()
    } else {
        "stdio".to_string()
    };
    let cfg = if config.trim().is_empty() {
        "{}".to_string()
    } else {
        config
    };
    sqlx::query(
        "UPDATE mcp_servers SET name = ?, transport = ?, config = ?, enabled_by_default = ?, updated_at = ? WHERE id = ?",
    )
    .bind(name.trim())
    .bind(&norm_transport)
    .bind(&cfg)
    .bind(enabled_by_default)
    .bind(now)
    .bind(&id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    sqlx::query_as::<_, crate::models::McpServer>("SELECT * FROM mcp_servers WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_mcp_server(db: &Db, id: String) -> Result<(), String> {
    sqlx::query("DELETE FROM mcp_servers WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn ensure_mcp_oauth_proxy(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<Arc<crate::mcp_oauth_proxy::McpOAuthProxyServer>, String> {
    let mut guard = acp_manager.mcp_oauth_proxy.lock().await;
    if let Some(ref existing) = *guard {
        return Ok(Arc::clone(existing));
    }
    let started = Arc::new(
        crate::mcp_oauth_proxy::McpOAuthProxyServer::start(
            db.clone(),
            Arc::clone(&acp_manager.secret_store),
            Arc::clone(&acp_manager.mcp_oauth),
        )
        .await?,
    );
    *guard = Some(Arc::clone(&started));
    Ok(started)
}

pub async fn list_mcp_oauth_statuses(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<Vec<crate::models::McpOAuthStatus>, String> {
    acp_manager.mcp_oauth.list_statuses(db).await
}

pub async fn get_mcp_oauth_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    mcp_server_id: String,
) -> Result<crate::models::McpOAuthStatus, String> {
    acp_manager.mcp_oauth.get_status(db, &mcp_server_id).await
}

pub async fn start_mcp_oauth(
    db: &Db,
    acp_manager: &AcpSessionManager,
    mcp_server_id: String,
    redirect_uri: Option<String>,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<crate::models::McpOAuthStartResult, String> {
    let srv = sqlx::query_as::<_, crate::models::McpServer>(
        "SELECT * FROM mcp_servers WHERE id = ?",
    )
    .bind(&mcp_server_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("MCP server '{}' not found", mcp_server_id))?;

    acp_manager
        .mcp_oauth
        .start_flow(
            db.clone(),
            Arc::clone(&acp_manager.secret_store),
            &srv,
            redirect_uri,
            sink,
        )
        .await
}

pub async fn complete_mcp_oauth(
    db: &Db,
    acp_manager: &AcpSessionManager,
    flow_id: String,
    callback_url_or_code: String,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<crate::models::McpOAuthStatus, String> {
    acp_manager
        .mcp_oauth
        .complete_flow_by_id(
            db,
            &acp_manager.secret_store,
            &flow_id,
            &callback_url_or_code,
            sink.as_ref(),
        )
        .await
}

pub async fn complete_mcp_oauth_callback(
    db: &Db,
    acp_manager: &AcpSessionManager,
    state: String,
    code: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<(crate::models::McpOAuthStatus, String), String> {
    acp_manager
        .mcp_oauth
        .complete_flow_by_state(
            db,
            &acp_manager.secret_store,
            &state,
            code.as_deref(),
            error.as_deref(),
            error_description.as_deref(),
            sink.as_ref(),
        )
        .await
}

pub async fn cancel_mcp_oauth(
    acp_manager: &AcpSessionManager,
    flow_id: String,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<(), String> {
    acp_manager
        .mcp_oauth
        .cancel_flow(&flow_id, sink.as_ref())
        .await
}

pub async fn disconnect_mcp_oauth(
    db: &Db,
    acp_manager: &AcpSessionManager,
    mcp_server_id: String,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<(), String> {
    if let Some(ref proxy) = *acp_manager.mcp_oauth_proxy.lock().await {
        proxy.clear_upstream_session(&mcp_server_id).await;
    }
    acp_manager
        .mcp_oauth
        .disconnect(db, &mcp_server_id, sink.as_ref())
        .await
}

pub async fn update_project_mcp_servers(
    db: &Db,
    project_id: String,
    server_ids: Vec<String>,
) -> Result<crate::models::Project, String> {
    let json = serde_json::to_string(&server_ids).map_err(|e| e.to_string())?;
    let now = chrono::Utc::now();
    sqlx::query("UPDATE projects SET enabled_mcp_server_ids = ?, updated_at = ? WHERE id = ?")
        .bind(&json)
        .bind(now)
        .bind(&project_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    get_project(db, project_id).await
}

pub async fn update_project_memory(
    db: &Db,
    project_id: String,
    memory_provider: Option<String>,
    memory_bank_id: Option<String>,
) -> Result<crate::models::Project, String> {
    let norm_provider = memory_provider
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let norm_bank = memory_bank_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let now = chrono::Utc::now();
    sqlx::query(
        "UPDATE projects SET memory_provider = ?, memory_bank_id = ?, updated_at = ? WHERE id = ?",
    )
    .bind(norm_provider)
    .bind(norm_bank)
    .bind(now)
    .bind(&project_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    get_project(db, project_id).await
}

pub async fn update_project_secrets_access(
    db: &Db,
    project_id: String,
    secrets_access_mode: Option<String>,
) -> Result<crate::models::Project, String> {
    let normalized = match secrets_access_mode
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .as_deref()
    {
        None => None,
        Some("enabled") => Some("enabled".to_string()),
        Some("disabled") => Some("disabled".to_string()),
        Some(other) => {
            return Err(format!(
                "Invalid secrets_access_mode '{}': expected 'enabled', 'disabled', or null",
                other
            ));
        }
    };
    let now = chrono::Utc::now();
    sqlx::query("UPDATE projects SET secrets_access_mode = ?, updated_at = ? WHERE id = ?")
        .bind(normalized)
        .bind(now)
        .bind(&project_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    get_project(db, project_id).await
}

pub async fn update_project_default_worktree(
    db: &Db,
    project_id: String,
    default_use_worktree: Option<bool>,
) -> Result<crate::models::Project, String> {
    let now = chrono::Utc::now();
    sqlx::query("UPDATE projects SET default_use_worktree = ?, updated_at = ? WHERE id = ?")
        .bind(default_use_worktree)
        .bind(now)
        .bind(&project_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    get_project(db, project_id).await
}

pub async fn update_session_mcp_servers(
    db: &Db,
    session_id: String,
    server_ids: Option<Vec<String>>,
) -> Result<crate::models::Session, String> {
    let json_opt = match server_ids {
        Some(ids) => Some(serde_json::to_string(&ids).map_err(|e| e.to_string())?),
        None => None,
    };
    let now = chrono::Utc::now();
    sqlx::query("UPDATE sessions SET enabled_mcp_server_ids = ?, updated_at = ? WHERE id = ?")
        .bind(json_opt)
        .bind(now)
        .bind(&session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    get_session(db, session_id).await
}

// ---------------------------------------------------------------------------
// Quick Chat Tool Permissions
// ---------------------------------------------------------------------------

const QUICK_CHAT_PERMISSION_POLICY_KEY: &str = "quick_chat_permission_policy";

pub async fn get_app_setting(db: &Db, key: &str) -> Option<String> {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(key)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    row.map(|(v,)| v)
}

pub async fn set_app_setting(db: &Db, key: &str, value: &str) -> Result<(), String> {
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key)
    .bind(value)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn get_quick_chat_permission_policy(db: &Db) -> String {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(QUICK_CHAT_PERMISSION_POLICY_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    match row {
        Some((val,)) if val == "allow_all" => "allow_all".to_string(),
        _ => "ask".to_string(),
    }
}

pub async fn update_quick_chat_permission_policy(
    db: &Db,
    policy: String,
) -> Result<String, String> {
    let normalized = if policy == "allow_all" {
        "allow_all"
    } else {
        "ask"
    };
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(QUICK_CHAT_PERMISSION_POLICY_KEY)
    .bind(normalized)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(normalized.to_string())
}

// ---------------------------------------------------------------------------
// Terminal / Shell Configuration
// ---------------------------------------------------------------------------

pub async fn get_terminal_config(db: &Db) -> crate::terminal::TerminalConfig {
    crate::terminal::load_terminal_config(db).await
}

pub async fn update_terminal_config(
    db: &Db,
    config: crate::terminal::TerminalConfig,
) -> Result<crate::terminal::TerminalConfig, String> {
    crate::terminal::save_terminal_config(db, config).await
}

pub async fn pty_create(
    db: &Db,
    acp_manager: &AcpSessionManager,
    event_sink: Option<Arc<dyn EventSink>>,
    session_id: Option<String>,
    cwd: Option<String>,
    shell: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    title: Option<String>,
) -> Result<crate::terminal::PtySessionInfo, String> {
    let explicit_cwd = cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref sid) = session_id {
        if let Ok(session) = get_session(db, sid.clone()).await {
            if let Some(node_id) = session
                .worker_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let node = crate::worker_nodes::get_worker_node(db, node_id).await?;
                let endpoint = crate::worker::remote_session::resolve_peer_endpoint_for_session(
                    db,
                    acp_manager,
                    &node,
                    &session.id,
                )
                .await?;
                let remote_cwd = explicit_cwd.or_else(|| {
                    session
                        .remote_working_dir
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                });
                return acp_manager
                    .remote_pty_manager
                    .create(
                        &endpoint,
                        event_sink,
                        Some(session.id.clone()),
                        session.remote_session_id.clone(),
                        remote_cwd,
                        shell,
                        cols,
                        rows,
                        title,
                    )
                    .await;
            }
        }
    }

    let resolved_cwd = if explicit_cwd.is_some() {
        explicit_cwd
    } else if let Some(ref sid) = session_id {
        if let Ok(session) = get_session(db, sid.clone()).await {
            let project = if let Some(ref pid) = session.project_id {
                get_project(db, pid.clone()).await.ok()
            } else {
                None
            };
            let agent_config = if let Some(ref aid) = session.agent_connection_id {
                get_agent_connection(db, aid.clone())
                    .await
                    .ok()
                    .map(|a| a.config)
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let dir = resolve_session_working_dir(&session, project.as_ref(), &agent_config);
            let trimmed = dir.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        } else {
            None
        }
    } else {
        None
    };

    let config = crate::terminal::load_terminal_config(db).await;
    let shells = crate::terminal::detect_available_shells();
    acp_manager.pty_manager.create(
        crate::terminal::PtyCreateOptions {
            session_id,
            cwd: resolved_cwd,
            shell,
            cols,
            rows,
            title,
        },
        &config,
        &shells,
        event_sink,
    )
}

pub fn pty_list(
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
) -> Result<Vec<crate::terminal::PtySessionInfo>, String> {
    acp_manager.pty_manager.list(session_id.as_deref())
}

pub fn pty_write(
    acp_manager: &AcpSessionManager,
    pty_id: String,
    data: String,
) -> Result<(), String> {
    acp_manager.pty_manager.write(&pty_id, &data)
}

pub fn pty_resize(
    acp_manager: &AcpSessionManager,
    pty_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    acp_manager.pty_manager.resize(&pty_id, cols, rows)
}

pub fn pty_get_scrollback(
    acp_manager: &AcpSessionManager,
    pty_id: String,
) -> Result<crate::terminal::PtyScrollback, String> {
    acp_manager.pty_manager.get_scrollback(&pty_id)
}

pub fn pty_close(acp_manager: &AcpSessionManager, pty_id: String) -> Result<(), String> {
    acp_manager.pty_manager.close(&pty_id)
}

pub async fn pty_list_async(
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
) -> Result<Vec<crate::terminal::PtySessionInfo>, String> {
    let mut list = acp_manager.pty_manager.list(session_id.as_deref())?;
    let remote = acp_manager
        .remote_pty_manager
        .list(session_id.as_deref())
        .await;
    list.extend(remote);
    Ok(list)
}

pub async fn pty_write_async(
    acp_manager: &AcpSessionManager,
    pty_id: String,
    data: String,
) -> Result<(), String> {
    if acp_manager.remote_pty_manager.has(&pty_id).await {
        return acp_manager.remote_pty_manager.write(&pty_id, &data).await;
    }
    acp_manager.pty_manager.write(&pty_id, &data)
}

pub async fn pty_resize_async(
    acp_manager: &AcpSessionManager,
    pty_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if acp_manager.remote_pty_manager.has(&pty_id).await {
        return acp_manager
            .remote_pty_manager
            .resize(&pty_id, cols, rows)
            .await;
    }
    acp_manager.pty_manager.resize(&pty_id, cols, rows)
}

pub async fn pty_get_scrollback_async(
    acp_manager: &AcpSessionManager,
    pty_id: String,
) -> Result<crate::terminal::PtyScrollback, String> {
    if acp_manager.remote_pty_manager.has(&pty_id).await {
        return acp_manager
            .remote_pty_manager
            .get_scrollback(&pty_id)
            .await;
    }
    acp_manager.pty_manager.get_scrollback(&pty_id)
}

pub async fn pty_close_async(
    acp_manager: &AcpSessionManager,
    pty_id: String,
) -> Result<(), String> {
    if acp_manager.remote_pty_manager.has(&pty_id).await {
        return acp_manager.remote_pty_manager.close(&pty_id).await;
    }
    acp_manager.pty_manager.close(&pty_id)
}

// ---------------------------------------------------------------------------
// Storage Management & Auto-Retention
// ---------------------------------------------------------------------------

pub async fn get_storage_stats(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<crate::storage::StorageStats, String> {
    crate::storage::get_storage_stats(db, acp_manager).await
}

pub async fn preview_storage_cleanup(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: crate::storage::StorageCleanupRequest,
) -> Result<crate::storage::StorageCleanupPreview, String> {
    crate::storage::preview_cleanup(db, acp_manager, &req).await
}

pub async fn execute_storage_cleanup(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: crate::storage::StorageCleanupRequest,
) -> Result<crate::storage::StorageCleanupResult, String> {
    crate::storage::execute_cleanup(db, acp_manager, &req).await
}

pub async fn get_storage_retention_config(db: &Db) -> crate::storage::AutoRetentionConfig {
    crate::storage::get_auto_retention_config(db).await
}

pub async fn update_storage_retention_config(
    db: &Db,
    enabled: bool,
    retention_days: u32,
) -> Result<crate::storage::AutoRetentionConfig, String> {
    crate::storage::update_auto_retention_config(db, enabled, retention_days).await
}

pub async fn run_storage_auto_retention_if_due(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<crate::storage::AutoRetentionRunResult, String> {
    crate::storage::run_auto_retention_if_due(db, acp_manager).await
}

pub fn list_available_shells() -> Vec<crate::terminal::DetectedShell> {
    crate::terminal::detect_available_shells()
}

// ---------------------------------------------------------------------------
// Browser Engine
// ---------------------------------------------------------------------------

pub async fn get_browser_config(db: &Db) -> crate::browser::BrowserConfig {
    crate::browser::load_browser_config(db).await
}

pub async fn update_browser_config(
    db: &Db,
    config: crate::browser::BrowserConfig,
) -> Result<crate::browser::BrowserConfig, String> {
    crate::browser::save_browser_config(db, config).await
}

// ---------------------------------------------------------------------------
// Custom Themes & UI Preferences
// ---------------------------------------------------------------------------

pub async fn get_custom_themes(db: &Db) -> Vec<crate::theme_ai::CustomThemeRecord> {
    crate::theme_ai::get_custom_themes(db).await
}

pub async fn save_custom_themes(
    db: &Db,
    themes: Vec<crate::theme_ai::CustomThemeRecord>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<crate::theme_ai::CustomThemeRecord>, String> {
    let saved = crate::theme_ai::save_custom_themes(db, themes).await?;
    crate::ui_preferences::emit_preferences_updated(
        event_sink,
        crate::ui_preferences::UiPreferencesUpdatedEvent {
            kind: "custom_themes".to_string(),
            settings: None,
            appearance: None,
            custom_themes: Some(saved.clone()),
            pinned_session_ids: None,
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    Ok(saved)
}

/// Export all custom themes to a JSON file in `dest_dir`. The file is written
/// with a versioned envelope so it can be re-imported later. Returns the saved
/// path and file name.
pub async fn export_custom_themes(
    db: &Db,
    dest_dir: &std::path::Path,
) -> Result<crate::service::SavedDownloadResult, String> {
    let themes = crate::theme_ai::get_custom_themes(db).await;
    let payload = serde_json::json!({
        "version": 1,
        "exported_at": Utc::now().to_rfc3339(),
        "themes": themes,
    });
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("Failed to serialize themes: {}", e))?;
    write_bytes_to_dir_unique("helix-custom-themes.json", &bytes, dest_dir)
}

/// Export a single custom theme to a JSON file in `dest_dir`. The filename is
/// derived from the theme name. Returns the saved path and file name.
pub async fn export_single_custom_theme(
    theme_name: &str,
    json_payload: &[u8],
    dest_dir: &std::path::Path,
) -> Result<crate::service::SavedDownloadResult, String> {
    let safe_name = theme_name
        .replace(|c: char| !c.is_alphanumeric() && c != ' ', "_")
        .trim()
        .replace(' ', "_");
    let file_name = if safe_name.is_empty() {
        "custom-theme.json".to_string()
    } else {
        format!("{}.json", safe_name)
    };
    write_bytes_to_dir_unique(&file_name, json_payload, dest_dir)
}

/// Import selected custom themes into the database. Themes are validated and
/// deduplicated by `sanitize_custom_themes` before merging with existing
/// themes. Imported themes replace existing themes with the same ID; new IDs
/// are appended (up to MAX_CUSTOM_THEMES total).
pub async fn import_custom_themes(
    db: &Db,
    themes: Vec<crate::theme_ai::CustomThemeRecord>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<crate::theme_ai::CustomThemeRecord>, String> {
    let sanitized = crate::theme_ai::sanitize_custom_themes(themes);
    if sanitized.is_empty() {
        return Ok(crate::theme_ai::get_custom_themes(db).await);
    }

    let mut merged = crate::theme_ai::get_custom_themes(db).await;
    for incoming in sanitized {
        if let Some(existing) = merged.iter_mut().find(|t| t.id == incoming.id) {
            *existing = incoming;
        } else if merged.len() < crate::theme_ai::MAX_CUSTOM_THEMES {
            merged.push(incoming);
        }
        // If at cap and ID is new, skip it.
    }

    let saved = crate::theme_ai::save_custom_themes(db, merged).await?;
    crate::ui_preferences::emit_preferences_updated(
        event_sink,
        crate::ui_preferences::UiPreferencesUpdatedEvent {
            kind: "custom_themes".to_string(),
            settings: None,
            appearance: None,
            custom_themes: Some(saved.clone()),
            pinned_session_ids: None,
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    Ok(saved)
}

pub async fn get_ui_preferences(db: &Db) -> crate::ui_preferences::UiPreferencesSnapshot {
    crate::ui_preferences::get_ui_preferences(db).await
}

pub async fn get_ui_settings(db: &Db) -> crate::ui_preferences::UiSettings {
    crate::ui_preferences::get_ui_settings(db).await
}

pub async fn update_ui_settings(
    db: &Db,
    settings: crate::ui_preferences::UiSettings,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<crate::ui_preferences::UiSettings, String> {
    crate::ui_preferences::save_ui_settings(db, settings, event_sink).await
}

/// Apply persisted UI settings that affect live backend state (currently the Captain
/// loop-guard cap) to an [`AcpSessionManager`].
pub fn apply_captain_loop_guard_settings(
    acp_manager: &AcpSessionManager,
    settings: &crate::ui_preferences::UiSettings,
) {
    acp_manager
        .captain_manager
        .set_max_consecutive_autonomous_wakeups(settings.max_consecutive_autonomous_wakeups as usize);
}

/// Load persisted UI settings and apply them to the Captain loop guard on startup.
pub async fn load_captain_loop_guard_settings(db: &Db, acp_manager: &AcpSessionManager) {
    let settings = crate::ui_preferences::get_ui_settings(db).await;
    apply_captain_loop_guard_settings(acp_manager, &settings);
}

/// Persist UI settings and apply the Captain loop-guard cap immediately.
pub async fn update_ui_settings_with_captain(
    db: &Db,
    acp_manager: &AcpSessionManager,
    settings: crate::ui_preferences::UiSettings,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<crate::ui_preferences::UiSettings, String> {
    let updated = crate::ui_preferences::save_ui_settings(db, settings, event_sink).await?;
    apply_captain_loop_guard_settings(acp_manager, &updated);
    Ok(updated)
}

pub async fn get_ui_appearance(db: &Db) -> crate::ui_preferences::UiAppearanceSettings {
    crate::ui_preferences::get_ui_appearance(db).await
}

pub async fn update_ui_appearance(
    db: &Db,
    appearance: crate::ui_preferences::UiAppearanceSettings,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<crate::ui_preferences::UiAppearanceSettings, String> {
    crate::ui_preferences::save_ui_appearance(db, appearance, event_sink).await
}

pub async fn get_pinned_sessions(db: &Db) -> Vec<String> {
    crate::ui_preferences::get_pinned_sessions(db).await
}

pub async fn set_pinned_sessions(
    db: &Db,
    session_ids: Vec<String>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<String>, String> {
    crate::ui_preferences::save_pinned_sessions(db, session_ids, event_sink).await
}

pub async fn toggle_pin_session(
    db: &Db,
    session_id: String,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<String>, String> {
    crate::ui_preferences::toggle_pin_session(db, session_id, event_sink).await
}

pub async fn generate_custom_theme(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    input: crate::theme_ai::GenerateCustomThemeInput,
) -> Result<crate::theme_ai::GeneratedCustomTheme, String> {
    crate::theme_ai::generate_custom_theme(db, secret_store, input).await
}

// ---------------------------------------------------------------------------
// On-Disk History Importers (Claude Code, Codex, Gemini CLI)
// ---------------------------------------------------------------------------

pub fn discover_external_sessions(
    source: Option<String>,
    project_filter: Option<String>,
    search: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<crate::history_import::DiscoveredExternalSession>, String> {
    let parsed_source = match source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) if raw.eq_ignore_ascii_case("all") => None,
        Some(raw) => Some(crate::history_import::ImportSource::parse(raw)?),
        None => None,
    };
    let roots = crate::history_import::HistoryStoreRoots::default_from_home();
    let filter = crate::history_import::DiscoverExternalSessionsFilter {
        source: parsed_source,
        project_filter,
        search,
        limit,
    };
    Ok(crate::history_import::discover_external_sessions(&roots, &filter))
}

pub fn preview_external_session(
    source: String,
    source_path: String,
) -> Result<crate::history_import::ExternalSessionPreview, String> {
    let parsed_source = crate::history_import::ImportSource::parse(&source)?;
    crate::history_import::preview_external_session(
        parsed_source,
        std::path::Path::new(source_path.trim()),
    )
}

pub async fn import_external_sessions(
    db: &Db,
    items: Vec<crate::history_import::ImportExternalSessionItem>,
    project_id: Option<String>,
    agent_connection_id: Option<String>,
    match_project_by_path: Option<bool>,
) -> Result<crate::history_import::ImportExternalSessionsResult, String> {
    crate::history_import::import_external_sessions(
        db,
        items,
        project_id,
        agent_connection_id,
        match_project_by_path.unwrap_or(false),
    )
    .await
}

// ---------------------------------------------------------------------------
// AI Commit Message & PR Draft Generation
// ---------------------------------------------------------------------------

pub async fn generate_commit_message(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    input: crate::git_ai::GenerateCommitMessageInput,
) -> Result<crate::git_ai::GeneratedCommitMessage, String> {
    crate::git_ai::generate_commit_message(db, secret_store, input).await
}

pub async fn generate_pr_draft(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    input: crate::git_ai::GeneratePrDraftInput,
) -> Result<crate::git_ai::GeneratedPrDraft, String> {
    crate::git_ai::generate_pr_draft(db, secret_store, input).await
}

// ---------------------------------------------------------------------------
// App Shell Control (Opt-in AI Agent UI Control)
// ---------------------------------------------------------------------------

pub async fn resolve_app_control_mcp_descriptor(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
    sink: Option<&Arc<dyn EventSink>>,
    supports_mcp_http: bool,
) -> Option<Value> {
    let app_ctrl_cfg = crate::app_control::load_app_control_config(db).await;
    let is_captain = crate::captain::is_captain_session(db, session_id).await;
    let is_planning = crate::captain::is_planning_session(db, session_id).await;
    if !app_ctrl_cfg.enabled && !is_captain && !is_planning {
        return None;
    }

    let mut acmcp_guard = acp_manager.app_control_mcp.lock().await;
    if acmcp_guard.is_none() {
        if let Ok(srv) = crate::app_control::mcp::AppControlMcpServer::start_with_acp(
            db.clone(),
            acp_manager.app_control.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
        )
        .await
        {
            *acmcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *acmcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        Some(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-app",
            &srv.url_for_session(session_id),
            Some(srv.bearer_token()),
            supports_mcp_http,
        ))
    } else {
        None
    }
}

pub async fn get_app_control_config(db: &Db) -> crate::app_control::AppControlConfig {
    crate::app_control::load_app_control_config(db).await
}

pub async fn update_app_control_config(
    db: &Db,
    config: crate::app_control::AppControlConfig,
) -> Result<crate::app_control::AppControlConfig, String> {
    crate::app_control::save_app_control_config(db, config).await
}

// ---------------------------------------------------------------------------
// Agent Runtime Secrets Access (Opt-in, Permission-Gated MCP Server)
// ---------------------------------------------------------------------------

pub async fn resolve_secrets_mcp_descriptor(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<&str>,
    session_id: &str,
    sink: Option<&Arc<dyn EventSink>>,
    supports_mcp_http: bool,
) -> Option<Value> {
    let global_cfg = crate::secrets::load_secrets_access_config(db).await;
    let project_mode: Option<String> = match project_id {
        Some(pid) => {
            let row: Option<(Option<String>,)> =
                query_as("SELECT secrets_access_mode FROM projects WHERE id = ?")
                    .bind(pid)
                    .fetch_optional(db)
                    .await
                    .ok()
                    .flatten();
            row.and_then(|(m,)| m)
        }
        None => None,
    };

    if !crate::secrets::resolve_secrets_access_enabled(&global_cfg, project_mode.as_deref()) {
        return None;
    }

    let mut smcp_guard = acp_manager.secrets_mcp.lock().await;
    if smcp_guard.is_none() {
        let ctx = crate::secrets_mcp::SecretsMcpContext {
            db: db.clone(),
            secret_store: Arc::clone(&acp_manager.secret_store),
            pending_permissions: Arc::clone(&acp_manager.pending_permissions),
            session_allowed_tools: Arc::clone(&acp_manager.session_allowed_tools),
            teamwork_session_bindings: Arc::clone(&acp_manager.teamwork_session_bindings),
            session_console_logs: Arc::clone(&acp_manager.session_console_logs),
        };
        if let Ok(srv) =
            crate::secrets_mcp::SecretsMcpServer::start(ctx, sink.cloned()).await
        {
            *smcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *smcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        Some(crate::mcp_proxy::build_internal_mcp_descriptor(
            "helix-secrets",
            &srv.url_for_context(project_id, Some(session_id)),
            supports_mcp_http,
        ))
    } else {
        None
    }
}

pub async fn resolve_wakeups_mcp_descriptor(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    sink: Option<&Arc<dyn EventSink>>,
    supports_mcp_http: bool,
) -> Option<Value> {
    let is_captain = crate::captain::is_captain_session(db, session_id).await;
    let is_planning = crate::captain::is_planning_session(db, session_id).await;
    if is_captain || is_planning {
        return None;
    }
    let app_ctrl_cfg = crate::app_control::load_app_control_config(db).await;
    if app_ctrl_cfg.enabled && app_ctrl_cfg.workspace_actions_enabled {
        // Wakeup tools are already exposed on `helix-app` for this session.
        return None;
    }

    let mut wmcp_guard = acp_manager.wakeups_mcp.lock().await;
    if wmcp_guard.is_none() {
        if let Ok(srv) =
            crate::wakeups_mcp::WakeupsMcpServer::start(db.clone(), sink.cloned()).await
        {
            *wmcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *wmcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        Some(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-wakeups",
            &srv.url_for_session(session_id),
            Some(srv.bearer_token()),
            supports_mcp_http,
        ))
    } else {
        None
    }
}

pub async fn resolve_notifications_mcp_descriptor(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    project_id: Option<&str>,
    session_id: &str,
    sink: Option<&Arc<dyn EventSink>>,
    supports_mcp_http: bool,
) -> Option<Value> {
    let mut nmcp_guard = acp_manager.notifications_mcp.lock().await;
    if nmcp_guard.is_none() {
        if let Ok(srv) = crate::notifications::mcp::NotificationsMcpServer::start(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
        )
        .await
        {
            *nmcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *nmcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        Some(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-notifications",
            &srv.url_for_context(project_id, Some(session_id)),
            Some(srv.bearer_token()),
            supports_mcp_http,
        ))
    } else {
        None
    }
}

pub async fn resolve_worker_mcp_descriptor(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    sink: Option<&Arc<dyn EventSink>>,
    supports_mcp_http: bool,
) -> Option<Value> {
    let has_enabled_workers = crate::worker_nodes::list_worker_nodes(db)
        .await
        .ok()
        .map(|nodes| nodes.iter().any(|n| n.enabled))
        .unwrap_or(false);
    if !has_enabled_workers {
        return None;
    }

    let mut wmcp_guard = acp_manager.worker_mcp.lock().await;
    if wmcp_guard.is_none() {
        let ctx = crate::worker::WorkerDelegationContext::from(acp_manager);
        if let Ok(srv) =
            crate::worker::WorkerMcpServer::start(db.clone(), ctx, sink.cloned()).await
        {
            *wmcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *wmcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        Some(crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-workers",
            &srv.url_for_session(session_id),
            Some(srv.bearer_token()),
            supports_mcp_http,
        ))
    } else {
        None
    }
}

pub async fn resolve_desktop_mcp_descriptor(
    acp_manager: &AcpSessionManager,
    session_id: &str,
    supports_mcp_http: bool,
) -> Option<Value> {
    if !acp_manager.desktop_manager.should_register_mcp() {
        return None;
    }
    let mut dmcp_guard = acp_manager.desktop_mcp.lock().await;
    if dmcp_guard.is_none() {
        if let Ok(srv) =
            crate::desktop::mcp::DesktopMcpServer::start(acp_manager.desktop_manager.clone()).await
        {
            *dmcp_guard = Some(srv);
        }
    }
    dmcp_guard.as_ref().map(|srv| {
        crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-desktop",
            &srv.url_for_session(session_id),
            Some(srv.bearer_token()),
            supports_mcp_http,
        )
    })
}

pub async fn get_secrets_access_config(db: &Db) -> crate::models::SecretsAccessConfig {
    crate::secrets::load_secrets_access_config(db).await
}

pub async fn save_secrets_access_config(
    db: &Db,
    config: crate::models::SecretsAccessConfig,
) -> Result<crate::models::SecretsAccessConfig, String> {
    crate::secrets::save_secrets_access_config(db, config).await
}

pub async fn respond_app_control(
    acp_manager: &AcpSessionManager,
    request_id: String,
    ok: bool,
    result: Option<Value>,
    error_code: Option<String>,
    error_message: Option<String>,
) -> Result<(), String> {
    let _ = acp_manager
        .app_control
        .respond(
            &request_id,
            crate::app_control::AppControlResponse {
                ok,
                result,
                error_code,
                error_message,
            },
        )
        .await;
    Ok(())
}

pub fn detect_browser_executable() -> Option<String> {
    crate::browser::detect_system_browser_executable()
}

pub async fn browser_get_state(
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
) -> crate::browser::BrowserState {
    acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await
        .get_state()
        .await
}

pub async fn browser_open(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    url: String,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    let _ = mgr.open_url(db, &url).await?;
    Ok(mgr.get_state().await)
}

pub async fn browser_back(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.back(db).await
}

pub async fn browser_forward(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.forward(db).await
}

pub async fn browser_reload(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.reload(db).await
}

pub async fn browser_screenshot(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    let _ = mgr.screenshot(db).await?;
    Ok(mgr.get_state().await)
}

pub async fn browser_scroll(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    direction: String,
    amount: i64,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    let _ = mgr.scroll(db, &direction, amount).await?;
    Ok(mgr.get_state().await)
}

pub async fn browser_click_at(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    x_ratio: f64,
    y_ratio: f64,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.click_at(db, x_ratio, y_ratio).await
}

pub async fn browser_send_key(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    key: String,
    text: Option<String>,
    session_id: Option<String>,
) -> Result<crate::browser::BrowserState, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.send_key(db, &key, text.as_deref()).await
}

pub async fn browser_manual_login(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    url: Option<String>,
    session_id: Option<String>,
) -> Result<String, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.open_manual_login(db, url.as_deref()).await
}

pub async fn browser_close(
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<(), String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.close().await
}

pub async fn browser_pick_element(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: &Arc<dyn EventSink>,
    session_id: Option<String>,
) -> Result<Value, String> {
    let mgr = acp_manager
        .browser_pool
        .for_session(session_id.as_deref())
        .await;
    mgr.set_event_sink(sink.clone()).await;
    mgr.pick_element(db).await
}

// ---------------------------------------------------------------------------
// Global Usage & Session Statistics Reporting
// ---------------------------------------------------------------------------

#[derive(Default)]
struct TurnMetricTracker {
    first_token_recorded: bool,
    steps: i64,
    ttft_ms: Option<i64>,
    tool_ms: i64,
    llm_ms: i64,
    active_tool_starts: HashMap<String, i64>,
    seen_tool_ids: HashSet<String>,
    input_tokens: i64,
    output_tokens: i64,
    cached_read_tokens: i64,
    total_tokens: i64,
    context_used: Option<i64>,
    context_size: Option<i64>,
}

impl TurnMetricTracker {
    fn record_first_token(&mut self, elapsed_ms: i64) {
        if !self.first_token_recorded {
            self.first_token_recorded = true;
            self.ttft_ms = Some(elapsed_ms.max(0));
            self.steps += 1;
        }
    }

    fn record_tool_call(&mut self, tool_call_id: &str, status: &str, elapsed_ms: i64) {
        if self.seen_tool_ids.insert(tool_call_id.to_string()) {
            self.steps += 1;
        }
        match status {
            "pending" | "in_progress" | "running" => {
                self.active_tool_starts
                    .entry(tool_call_id.to_string())
                    .or_insert(elapsed_ms);
            }
            "completed" | "failed" | "error" | "cancelled" => {
                if let Some(started) = self.active_tool_starts.remove(tool_call_id) {
                    self.tool_ms += (elapsed_ms - started).max(0);
                }
            }
            _ => {}
        }
    }

    fn add_usage(&mut self, val: &Value) {
        let (inp, out, cached, tot) = extract_usage_counts(val);
        self.input_tokens += inp;
        self.output_tokens += out;
        self.cached_read_tokens += cached;
        self.total_tokens += tot;

        let nested = val.get("usage").filter(|u| u.is_object()).unwrap_or(val);
        if let Some(used) = read_i64_field(val, &["used"]).or_else(|| read_i64_field(nested, &["used"])) {
            self.context_used = Some(used);
        }
        if let Some(size) = read_i64_field(val, &["size"])
            .or_else(|| read_i64_field(nested, &["size"]))
            .filter(|s| *s > 0)
        {
            self.context_size = Some(size);
        }
    }

    fn finalize(&mut self, total_turn_ms: i64) {
        for (_, started) in self.active_tool_starts.drain() {
            self.tool_ms += (total_turn_ms - started).max(0);
        }
        self.llm_ms = (total_turn_ms - self.tool_ms).max(0);
    }
}

fn read_i64_field(obj: &Value, keys: &[&str]) -> Option<i64> {
    for k in keys {
        if let Some(n) = obj.get(*k).and_then(|v| v.as_i64()) {
            return Some(n);
        }
    }
    None
}

fn extract_usage_counts(val: &Value) -> (i64, i64, i64, i64) {
    let nested = val.get("usage").filter(|u| u.is_object()).unwrap_or(val);
    let inp = read_i64_field(nested, &["inputTokens", "input_tokens"]).unwrap_or(0);
    let out = read_i64_field(nested, &["outputTokens", "output_tokens"]).unwrap_or(0);
    let cached = read_i64_field(
        nested,
        &[
            "cachedReadTokens",
            "cached_read_tokens",
            "cacheReadInputTokens",
            "cache_read_input_tokens",
        ],
    )
    .unwrap_or(0);
    let total = read_i64_field(nested, &["totalTokens", "total_tokens"]).unwrap_or(inp + out);
    (inp, out, cached, total)
}

#[derive(Debug, Clone)]
pub struct TurnMetricInput {
    pub session_id: String,
    pub project_id: Option<String>,
    pub agent_connection_id: Option<String>,
    pub agent_name: Option<String>,
    pub model_id: Option<String>,
    pub steps: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
    pub ttft_ms: Option<i64>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_read_tokens: i64,
    pub total_tokens: i64,
    pub context_used: Option<i64>,
    pub context_size: Option<i64>,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsageBucket {
    pub date: String,
    pub turns: i64,
    pub steps: i64,
    pub total_tokens: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageSummary {
    pub agent_name: String,
    pub model_id: Option<String>,
    pub turns: i64,
    pub steps: i64,
    pub total_tokens: i64,
    pub output_tokens: i64,
    pub llm_ms: i64,
    pub avg_tps: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageSummary {
    pub session_id: String,
    pub session_title: String,
    pub project_name: Option<String>,
    pub turns: i64,
    pub steps: i64,
    pub total_tokens: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
    pub last_active_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub timeframe: String,
    pub total_sessions: i64,
    pub total_turns: i64,
    pub total_steps: i64,
    pub total_llm_ms: i64,
    pub total_tool_ms: i64,
    pub avg_ttft_ms: Option<f64>,
    pub avg_tps: Option<f64>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_read_tokens: i64,
    pub total_tokens: i64,
    pub cache_hit_percent: Option<i64>,
    pub daily: Vec<DailyUsageBucket>,
    pub by_agent: Vec<AgentUsageSummary>,
    pub top_sessions: Vec<SessionUsageSummary>,
}

pub async fn record_turn_metric(db: &Db, input: TurnMetricInput) -> Result<(), String> {
    let id = Uuid::new_v4().to_string();
    let created_at = input
        .created_at
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    query(
        "INSERT INTO session_turn_metrics (
            id, session_id, project_id, agent_connection_id, agent_name, model_id,
            steps, llm_ms, tool_ms, ttft_ms,
            input_tokens, output_tokens, cached_read_tokens, total_tokens,
            context_used, context_size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&input.session_id)
    .bind(&input.project_id)
    .bind(&input.agent_connection_id)
    .bind(&input.agent_name)
    .bind(&input.model_id)
    .bind(input.steps)
    .bind(input.llm_ms)
    .bind(input.tool_ms)
    .bind(input.ttft_ms)
    .bind(input.input_tokens)
    .bind(input.output_tokens)
    .bind(input.cached_read_tokens)
    .bind(input.total_tokens)
    .bind(input.context_used)
    .bind(input.context_size)
    .bind(&created_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct MetricReportRow {
    session_id: String,
    session_title: Option<String>,
    project_name: Option<String>,
    agent_name: Option<String>,
    model_id: Option<String>,
    steps: i64,
    llm_ms: i64,
    tool_ms: i64,
    ttft_ms: Option<i64>,
    input_tokens: i64,
    output_tokens: i64,
    cached_read_tokens: i64,
    total_tokens: i64,
    created_at: String,
}

pub async fn get_usage_report(db: &Db, timeframe: String) -> Result<UsageReport, String> {
    let normalized_tf = match timeframe.trim().to_lowercase().as_str() {
        "24h" => "24h",
        "7d" => "7d",
        "30d" => "30d",
        _ => "all",
    };

    let since: Option<String> = match normalized_tf {
        "24h" => Some((Utc::now() - chrono::Duration::hours(24)).to_rfc3339()),
        "7d" => Some((Utc::now() - chrono::Duration::days(7)).to_rfc3339()),
        "30d" => Some((Utc::now() - chrono::Duration::days(30)).to_rfc3339()),
        _ => None,
    };

    let base_sql = "SELECT
            m.session_id,
            s.title AS session_title,
            p.name AS project_name,
            m.agent_name,
            m.model_id,
            m.steps,
            m.llm_ms,
            m.tool_ms,
            m.ttft_ms,
            m.input_tokens,
            m.output_tokens,
            m.cached_read_tokens,
            m.total_tokens,
            m.created_at
        FROM session_turn_metrics m
        LEFT JOIN sessions s ON s.id = m.session_id
        LEFT JOIN projects p ON p.id = COALESCE(m.project_id, s.project_id)";

    let rows: Vec<MetricReportRow> = match since {
        Some(ref cutoff) => {
            let sql = format!("{} WHERE m.created_at >= ? ORDER BY m.created_at ASC", base_sql);
            query_as::<_, MetricReportRow>(&sql)
                .bind(cutoff)
                .fetch_all(db)
                .await
                .map_err(|e| e.to_string())?
        }
        None => {
            let sql = format!("{} ORDER BY m.created_at ASC", base_sql);
            query_as::<_, MetricReportRow>(&sql)
                .fetch_all(db)
                .await
                .map_err(|e| e.to_string())?
        }
    };

    let mut session_ids = HashSet::<String>::new();
    let mut total_turns: i64 = 0;
    let mut total_steps: i64 = 0;
    let mut total_llm_ms: i64 = 0;
    let mut total_decode_ms: i64 = 0;
    let mut total_tool_ms: i64 = 0;
    let mut ttft_sum: i64 = 0;
    let mut ttft_count: i64 = 0;
    let mut input_tokens: i64 = 0;
    let mut output_tokens: i64 = 0;
    let mut cached_read_tokens: i64 = 0;
    let mut total_tokens: i64 = 0;

    let mut daily_map: HashMap<String, DailyUsageBucket> = HashMap::new();
    let mut agent_map: HashMap<(String, Option<String>), AgentUsageSummary> = HashMap::new();
    let mut agent_decode_ms: HashMap<(String, Option<String>), i64> = HashMap::new();
    let mut session_map: HashMap<String, SessionUsageSummary> = HashMap::new();

    for row in rows {
        session_ids.insert(row.session_id.clone());
        total_turns += 1;
        total_steps += row.steps;
        total_llm_ms += row.llm_ms;
        let row_decode_ms = match row.ttft_ms {
            Some(t) if row.llm_ms > t => row.llm_ms - t,
            _ => row.llm_ms,
        };
        total_decode_ms += row_decode_ms;
        total_tool_ms += row.tool_ms;
        if let Some(ttft) = row.ttft_ms {
            ttft_sum += ttft;
            ttft_count += 1;
        }
        input_tokens += row.input_tokens;
        output_tokens += row.output_tokens;
        cached_read_tokens += row.cached_read_tokens;
        total_tokens += row.total_tokens;

        let date_key = row.created_at.chars().take(10).collect::<String>();
        let day_entry = daily_map
            .entry(date_key.clone())
            .or_insert_with(|| DailyUsageBucket {
                date: date_key,
                turns: 0,
                steps: 0,
                total_tokens: 0,
                llm_ms: 0,
                tool_ms: 0,
            });
        day_entry.turns += 1;
        day_entry.steps += row.steps;
        day_entry.total_tokens += row.total_tokens;
        day_entry.llm_ms += row.llm_ms;
        day_entry.tool_ms += row.tool_ms;

        let agent_label = row
            .agent_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Local / Unknown")
            .to_string();
        let agent_key = (agent_label.clone(), row.model_id.clone());
        let agent_entry = agent_map
            .entry(agent_key.clone())
            .or_insert_with(|| AgentUsageSummary {
                agent_name: agent_label,
                model_id: row.model_id.clone(),
                turns: 0,
                steps: 0,
                total_tokens: 0,
                output_tokens: 0,
                llm_ms: 0,
                avg_tps: None,
            });
        agent_entry.turns += 1;
        agent_entry.steps += row.steps;
        agent_entry.total_tokens += row.total_tokens;
        agent_entry.output_tokens += row.output_tokens;
        agent_entry.llm_ms += row.llm_ms;
        *agent_decode_ms.entry(agent_key).or_insert(0) += row_decode_ms;

        let sess_entry = session_map
            .entry(row.session_id.clone())
            .or_insert_with(|| SessionUsageSummary {
                session_id: row.session_id.clone(),
                session_title: row
                    .session_title
                    .clone()
                    .unwrap_or_else(|| "Deleted session".to_string()),
                project_name: row.project_name.clone(),
                turns: 0,
                steps: 0,
                total_tokens: 0,
                llm_ms: 0,
                tool_ms: 0,
                last_active_at: row.created_at.clone(),
            });
        sess_entry.turns += 1;
        sess_entry.steps += row.steps;
        sess_entry.total_tokens += row.total_tokens;
        sess_entry.llm_ms += row.llm_ms;
        sess_entry.tool_ms += row.tool_ms;
        if row.created_at > sess_entry.last_active_at {
            sess_entry.last_active_at = row.created_at.clone();
        }
    }

    let avg_ttft_ms = if ttft_count > 0 {
        Some((ttft_sum as f64) / (ttft_count as f64))
    } else {
        None
    };
    let avg_tps = if output_tokens > 0 && total_decode_ms > 0 {
        Some((output_tokens as f64) / ((total_decode_ms as f64) / 1000.0))
    } else {
        None
    };
    let cache_hit_percent = if input_tokens > 0 && cached_read_tokens > 0 {
        Some((((cached_read_tokens as f64) / (input_tokens as f64)) * 100.0).round().min(100.0) as i64)
    } else {
        None
    };

    let mut daily: Vec<DailyUsageBucket> = daily_map.into_values().collect();
    daily.sort_by(|a, b| a.date.cmp(&b.date));

    let mut by_agent: Vec<AgentUsageSummary> = agent_map
        .into_iter()
        .map(|(key, mut a)| {
            let decode_ms = agent_decode_ms.get(&key).copied().unwrap_or(a.llm_ms);
            if a.output_tokens > 0 && decode_ms > 0 {
                a.avg_tps = Some((a.output_tokens as f64) / ((decode_ms as f64) / 1000.0));
            }
            a
        })
        .collect();
    by_agent.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.turns.cmp(&a.turns))
    });

    let mut top_sessions: Vec<SessionUsageSummary> = session_map.into_values().collect();
    top_sessions.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.turns.cmp(&a.turns))
    });
    top_sessions.truncate(10);

    Ok(UsageReport {
        timeframe: normalized_tf.to_string(),
        total_sessions: session_ids.len() as i64,
        total_turns,
        total_steps,
        total_llm_ms,
        total_tool_ms,
        avg_ttft_ms,
        avg_tps,
        input_tokens,
        output_tokens,
        cached_read_tokens,
        total_tokens,
        cache_hit_percent,
        daily,
        by_agent,
        top_sessions,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatsSnapshot {
    pub turns: i64,
    pub steps: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
    pub ttft_sum_ms: i64,
    pub ttft_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_read_tokens: i64,
    pub total_tokens: i64,
    pub context_used: Option<i64>,
    pub context_size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_compacted_at: Option<String>,
}

#[derive(sqlx::FromRow)]
struct SessionTurnMetricRow {
    steps: i64,
    llm_ms: i64,
    tool_ms: i64,
    ttft_ms: Option<i64>,
    input_tokens: i64,
    output_tokens: i64,
    cached_read_tokens: i64,
    total_tokens: i64,
    context_used: Option<i64>,
    context_size: Option<i64>,
}

pub async fn get_session_stats(
    db: &Db,
    session_id: String,
) -> Result<SessionStatsSnapshot, String> {
    let rows = query_as::<_, SessionTurnMetricRow>(
        "SELECT steps, llm_ms, tool_ms, ttft_ms,
                input_tokens, output_tokens, cached_read_tokens, total_tokens,
                context_used, context_size
         FROM session_turn_metrics
         WHERE session_id = ?
         ORDER BY created_at ASC",
    )
    .bind(&session_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut snapshot = SessionStatsSnapshot {
        turns: rows.len() as i64,
        steps: 0,
        llm_ms: 0,
        tool_ms: 0,
        ttft_sum_ms: 0,
        ttft_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_read_tokens: 0,
        total_tokens: 0,
        context_used: None,
        context_size: None,
        last_compacted_at: None,
    };

    for row in rows {
        snapshot.steps += row.steps;
        snapshot.llm_ms += row.llm_ms;
        snapshot.tool_ms += row.tool_ms;
        if let Some(ttft) = row.ttft_ms {
            snapshot.ttft_sum_ms += ttft;
            snapshot.ttft_count += 1;
        }
        snapshot.input_tokens += row.input_tokens;
        snapshot.output_tokens += row.output_tokens;
        snapshot.cached_read_tokens += row.cached_read_tokens;
        snapshot.total_tokens += row.total_tokens;
        if let Some(used) = row.context_used {
            snapshot.context_used = Some(used);
        }
        if let Some(size) = row.context_size.filter(|s| *s > 0) {
            snapshot.context_size = Some(size);
        }
    }

    snapshot.last_compacted_at = sqlx::query_scalar::<_, Option<String>>(
        "SELECT MAX(created_at) FROM messages
         WHERE session_id = ? AND role = 'compaction'
           AND LOWER(json_extract(content, '$.status')) = 'completed'",
    )
    .bind(&session_id)
    .fetch_one(db)
    .await
    .ok()
    .flatten();

    Ok(snapshot)
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

pub async fn list_secrets(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
) -> Result<Vec<SecretSummary>, String> {
    let metas = secret_store.list_secrets(db).await?;
    let agents = list_agent_connections(db).await.unwrap_or_default();
    let mcps = list_mcp_servers(db).await.unwrap_or_default();
    let connectors = crate::connectors::list_connectors(db)
        .await
        .unwrap_or_default();

    let mut usage: HashMap<String, Vec<String>> = HashMap::new();
    let mut usage_by_id: HashMap<String, Vec<String>> = HashMap::new();
    for agent in agents {
        for r in crate::secrets::extract_secret_refs(&agent.config) {
            usage
                .entry(r.to_ascii_lowercase())
                .or_default()
                .push(format!("ACP: {}", agent.name));
        }
    }
    for mcp in mcps {
        for r in crate::secrets::extract_secret_refs(&mcp.config) {
            usage
                .entry(r.to_ascii_lowercase())
                .or_default()
                .push(format!("MCP: {}", mcp.name));
        }
    }
    for conn in connectors {
        if let Some(ref secret_ref) = conn.token_secret_id {
            let trimmed = secret_ref.trim();
            if !trimmed.is_empty() {
                let label = format!("Connector: {}", conn.name);
                usage_by_id
                    .entry(trimmed.to_string())
                    .or_default()
                    .push(label.clone());
                usage
                    .entry(trimmed.to_ascii_lowercase())
                    .or_default()
                    .push(label);
            }
        }
    }

    Ok(metas
        .into_iter()
        .map(|m| {
            let mut used_by = usage
                .remove(&m.name.to_ascii_lowercase())
                .unwrap_or_default();
            if let Some(id_refs) = usage_by_id.remove(&m.id) {
                for r in id_refs {
                    if !used_by.contains(&r) {
                        used_by.push(r);
                    }
                }
            }
            SecretSummary {
                id: m.id,
                name: m.name,
                description: m.description,
                used_by,
                created_at: m.created_at,
                updated_at: m.updated_at,
            }
        })
        .collect())
}

pub async fn create_secret(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    name: String,
    value: String,
    description: Option<String>,
) -> Result<SecretMetadata, String> {
    secret_store
        .create_secret(db, &name, &value, description.as_deref().unwrap_or(""))
        .await
}

pub async fn upsert_secret(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    name: String,
    value: String,
    description: Option<String>,
) -> Result<SecretMetadata, String> {
    secret_store
        .upsert_secret(db, &name, &value, description.as_deref())
        .await
}

pub async fn update_secret(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    id: String,
    name: Option<String>,
    value: Option<String>,
    description: Option<String>,
) -> Result<SecretMetadata, String> {
    secret_store
        .update_secret(
            db,
            &id,
            name.as_deref(),
            value.as_deref(),
            description.as_deref(),
        )
        .await
}

pub async fn delete_secret(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    id: String,
) -> Result<(), String> {
    secret_store.delete_secret(db, &id).await
}

pub fn get_secret_store_info(secret_store: &crate::secrets::SecretStore) -> SecretStoreInfo {
    secret_store.info()
}

// ===========================================================================
// Source Control (GitHub & Azure DevOps Pull Requests & Issues / Work Items)
// ===========================================================================

pub async fn resolve_source_control_mcp_descriptor(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<&str>,
    session_id: &str,
    supports_mcp_http: bool,
) -> Option<Value> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    // Only attach the source-control MCP server if this project has a configured or detectable repo.
    if acp_manager
        .source_control
        .resolve_project_binding(db, pid)
        .await
        .is_err()
    {
        return None;
    }

    let mut guard = acp_manager.source_control_mcp.lock().await;
    if guard.is_none() {
        if let Ok(srv) = crate::source_control::mcp::SourceControlMcpServer::start(
            db.clone(),
            acp_manager.secret_store.clone(),
            acp_manager.source_control.clone(),
        )
        .await
        {
            *guard = Some(srv);
        }
    }
    guard.as_ref().map(|srv| {
        crate::mcp_proxy::build_internal_mcp_descriptor_with_bearer(
            "helix-source-control",
            &srv.url_for_context(Some(pid), Some(session_id)),
            Some(srv.bearer_token()),
            supports_mcp_http,
        )
    })
}

pub async fn list_source_control_configs(
    db: &Db,
) -> Result<Vec<crate::source_control::SourceControlConfig>, String> {
    crate::source_control::list_source_control_configs(db).await
}

#[allow(clippy::too_many_arguments)]
pub async fn upsert_source_control_config(
    db: &Db,
    acp_manager: &AcpSessionManager,
    provider: String,
    host: String,
    auth_mode: String,
    token_ref: String,
    app_id: Option<String>,
    installation_id: Option<String>,
    enabled: bool,
) -> Result<crate::source_control::SourceControlConfig, String> {
    let kind = crate::source_control::SourceControlProviderKind::parse(&provider)?;
    let saved = crate::source_control::upsert_source_control_config_with_app(
        db,
        kind,
        &host,
        &auth_mode,
        &token_ref,
        app_id.as_deref(),
        installation_id.as_deref(),
        enabled,
    )
    .await?;
    acp_manager
        .source_control
        .credentials
        .invalidate(kind, &saved.host)
        .await;
    acp_manager
        .source_control
        .invalidate_host(kind, &saved.host)
        .await;
    Ok(saved)
}

pub async fn delete_source_control_config(
    db: &Db,
    acp_manager: &AcpSessionManager,
    id: String,
) -> Result<(), String> {
    let existing = crate::source_control::list_source_control_configs(db)
        .await
        .ok()
        .and_then(|rows| rows.into_iter().find(|r| r.id == id));
    crate::source_control::delete_source_control_config(db, &id).await?;
    if let Some(cfg) = existing {
        if let Ok(kind) = crate::source_control::SourceControlProviderKind::parse(&cfg.provider) {
            acp_manager
                .source_control
                .credentials
                .invalidate(kind, &cfg.host)
                .await;
            acp_manager
                .source_control
                .invalidate_host(kind, &cfg.host)
                .await;
        }
    }
    Ok(())
}

pub async fn list_source_control_rate_limits(
    acp_manager: &AcpSessionManager,
) -> Result<Vec<crate::source_control::RateLimitBudgetSnapshot>, String> {
    Ok(acp_manager.source_control.list_rate_limit_budgets().await)
}

pub async fn test_source_control_connection(
    db: &Db,
    acp_manager: &AcpSessionManager,
    provider: String,
    host: String,
    organization_hint: Option<String>,
) -> Result<crate::source_control::AuthProbeResult, String> {
    let kind = crate::source_control::SourceControlProviderKind::parse(&provider)?;
    Ok(acp_manager
        .source_control
        .test_connection(
            db,
            &acp_manager.secret_store,
            kind,
            &host,
            organization_hint.as_deref(),
        )
        .await)
}

pub async fn detect_project_source_control(
    db: &Db,
    project_id: String,
) -> Result<Option<crate::source_control::DetectedRepository>, String> {
    let project = get_project(db, project_id).await?;
    if project.working_dir.trim().is_empty() {
        return Ok(None);
    }
    let configured_hosts: Vec<(String, crate::source_control::SourceControlProviderKind)> =
        crate::source_control::list_source_control_configs(db)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.enabled)
            .filter_map(|c| {
                crate::source_control::SourceControlProviderKind::parse(&c.provider)
                    .ok()
                    .map(|p| (c.host, p))
            })
            .collect();
    Ok(
        crate::source_control::remote::detect_repository_from_dir_with_hosts(
            &project.working_dir,
            &configured_hosts,
        ),
    )
}

pub async fn get_project_git_branches(
    db: &Db,
    project_id: String,
) -> Result<crate::source_control::ProjectGitBranches, String> {
    let project = get_project(db, project_id).await?;
    if project.working_dir.trim().is_empty() {
        return Ok(crate::source_control::ProjectGitBranches::default());
    }
    Ok(crate::source_control::remote::list_git_branches(
        &project.working_dir,
    ))
}

pub async fn checkout_project_git_branch(
    db: &Db,
    project_id: String,
    branch: String,
) -> Result<crate::source_control::ProjectGitBranches, String> {
    let project = get_project(db, project_id).await?;
    let working_dir = project.working_dir.trim();
    if working_dir.is_empty() {
        return Err("Project working directory is not configured".to_string());
    }
    let trimmed_branch = branch.trim();
    if trimmed_branch.is_empty() {
        return Err("Branch name cannot be empty".to_string());
    }
    if trimmed_branch.starts_with('-') {
        return Err("Invalid branch name".to_string());
    }

    let out = git_command(working_dir)
        .args(["checkout", trimmed_branch])
        .output()
        .map_err(|e| format!("Failed to run git checkout: {}", e))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("Failed to switch to branch '{}'", trimmed_branch)
        });
    }

    Ok(crate::source_control::remote::list_git_branches(working_dir))
}

pub async fn get_project_source_control(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
) -> Result<Option<crate::source_control::ProjectSourceControl>, String> {
    if let Some(existing) = crate::source_control::get_project_source_control(db, &project_id).await?
    {
        return Ok(Some(existing));
    }
    match acp_manager
        .source_control
        .resolve_project_binding(db, &project_id)
        .await
    {
        Ok(binding) => Ok(Some(binding)),
        Err(_) => Ok(None),
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn update_project_source_control(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    provider: String,
    host: String,
    repo_path: String,
    issue_scope: String,
    default_branch: String,
    enabled: bool,
) -> Result<crate::source_control::ProjectSourceControl, String> {
    let kind = crate::source_control::SourceControlProviderKind::parse(&provider)?;
    let saved = crate::source_control::upsert_project_source_control(
        db,
        &project_id,
        kind,
        &host,
        &repo_path,
        &issue_scope,
        &default_branch,
        false,
        enabled,
    )
    .await?;
    acp_manager
        .source_control
        .invalidate_project(&project_id)
        .await;
    Ok(saved)
}

pub async fn delete_project_source_control(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
) -> Result<(), String> {
    crate::source_control::delete_project_source_control(db, &project_id).await?;
    acp_manager
        .source_control
        .invalidate_project(&project_id)
        .await;
    Ok(())
}

pub async fn list_pull_requests(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    filter: Option<crate::source_control::PullRequestListFilter>,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::PullRequestPage, String> {
    acp_manager
        .source_control
        .list_pull_requests_with_refresh(
            db,
            &acp_manager.secret_store,
            &project_id,
            &filter.unwrap_or_default(),
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn list_all_pull_requests(
    db: &Db,
    acp_manager: &AcpSessionManager,
    filter: Option<crate::source_control::CrossProjectPullRequestFilter>,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::CrossProjectPullRequestPage, String> {
    acp_manager
        .source_control
        .list_all_pull_requests_with_refresh(
            db,
            &acp_manager.secret_store,
            &filter.unwrap_or_default(),
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn get_pull_request(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::PullRequestDetail, String> {
    acp_manager
        .source_control
        .get_pull_request_with_refresh(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn get_pull_request_diff(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    force_refresh: Option<bool>,
) -> Result<Vec<FileChangeEntry>, String> {
    acp_manager
        .source_control
        .get_pull_request_diff_with_refresh(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn create_pull_request(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    input: crate::source_control::CreatePullRequestInput,
    session_id: Option<String>,
) -> Result<crate::source_control::PullRequestSummary, String> {
    let pr = acp_manager
        .source_control
        .create_pull_request(db, &acp_manager.secret_store, &project_id, &input)
        .await
        .map_err(|e| e.message)?;

    if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(binding) = acp_manager
            .source_control
            .resolve_project_binding(db, &project_id)
            .await
        {
            if let Ok(provider) =
                crate::source_control::SourceControlProviderKind::parse(&binding.provider)
            {
                let _ = crate::source_control::upsert_session_source_control_link(
                    db,
                    sid,
                    "pull_request",
                    provider,
                    &binding.host,
                    &binding.repo_path,
                    &pr.number.to_string(),
                    &pr.title,
                    &pr.url,
                    &pr.state,
                    "created",
                )
                .await;
            }
        }
    }
    Ok(pr)
}

pub async fn comment_pull_request(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    body: String,
    thread_id: Option<String>,
) -> Result<crate::source_control::PullRequestComment, String> {
    acp_manager
        .source_control
        .comment_on_pull_request(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            &body,
            thread_id.as_deref(),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn review_pull_request(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    verdict: String,
    body: Option<String>,
) -> Result<(), String> {
    let parsed = crate::source_control::ReviewVerdict::parse(&verdict)?;
    acp_manager
        .source_control
        .submit_review(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            parsed,
            body.as_deref(),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn merge_pull_request(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    method: Option<String>,
    commit_title: Option<String>,
) -> Result<(), String> {
    merge_pull_request_with_events(db, acp_manager, None, project_id, number, method, commit_title)
        .await
}

pub async fn merge_pull_request_with_events(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: String,
    number: u64,
    method: Option<String>,
    commit_title: Option<String>,
) -> Result<(), String> {
    let parsed = crate::source_control::MergeMethod::parse(method.as_deref());
    acp_manager
        .source_control
        .merge_pull_request(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            parsed,
            commit_title.as_deref(),
        )
        .await
        .map_err(|e| e.message)?;
    let _ = crate::task_queue::reconcile_tasks_for_merged_pr(
        db,
        acp_manager,
        sink,
        &project_id,
        number,
    )
    .await;
    let _ = auto_cleanup_merged_sessions_for_project(db, acp_manager, sink, &project_id).await;
    Ok(())
}

pub async fn update_pull_request_state(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    state: String,
) -> Result<crate::source_control::PullRequestSummary, String> {
    acp_manager
        .source_control
        .update_pull_request_state(db, &acp_manager.secret_store, &project_id, number, &state)
        .await
        .map_err(|e| e.message)
}

pub async fn set_pull_request_draft(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    is_draft: bool,
) -> Result<crate::source_control::PullRequestSummary, String> {
    acp_manager
        .source_control
        .set_pull_request_draft(db, &acp_manager.secret_store, &project_id, number, is_draft)
        .await
        .map_err(|e| e.message)
}

pub async fn resolve_pull_request_thread(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
    thread_id: String,
    resolved: bool,
) -> Result<(), String> {
    acp_manager
        .source_control
        .resolve_pull_request_thread(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            &thread_id,
            resolved,
        )
        .await
        .map_err(|e| e.message)
}

pub async fn list_sessions_for_pull_request(
    db: &Db,
    project_id: String,
    number: u64,
) -> Result<Vec<Session>, String> {
    crate::source_control::list_sessions_for_pull_request(db, &project_id, number).await
}

pub async fn checkout_pull_request_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: u64,
) -> Result<Session, String> {
    let project = get_project(db, project_id.clone()).await?;
    if project.working_dir.trim().is_empty() {
        return Err("Project has no working directory configured".to_string());
    }
    let detail = acp_manager
        .source_control
        .get_pull_request(db, &acp_manager.secret_store, &project_id, number)
        .await
        .map_err(|e| e.message)?;

    let (wt_path, wt_branch) = crate::source_control::remote::checkout_branch_worktree(
        &project.working_dir,
        &detail.summary.head_branch,
        number,
    )?;

    let title = format!("PR #{}: {}", number, detail.summary.title);
    let session = create_session(
        db,
        Some(project_id.clone()),
        title,
        project.default_agent_connection_id,
    )
    .await?;
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions SET worktree_path = ?, worktree_branch = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&now)
    .bind(&session.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    apply_worktree_post_create(
        None,
        db,
        acp_manager,
        &session.id,
        &project.working_dir,
        &wt_path,
        &wt_branch,
    )
    .await;

    if let Ok(binding) = acp_manager
        .source_control
        .resolve_project_binding(db, &project_id)
        .await
    {
        if let Ok(provider) =
            crate::source_control::SourceControlProviderKind::parse(&binding.provider)
        {
            let _ = crate::source_control::upsert_session_source_control_link(
                db,
                &session.id,
                "pull_request",
                provider,
                &binding.host,
                &binding.repo_path,
                &number.to_string(),
                &detail.summary.title,
                &detail.summary.url,
                &detail.summary.state,
                "branch",
            )
            .await;
        }
    }

    sqlx::query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(&session.id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub fn get_directory_git_branch(dir: &str) -> Option<String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    crate::source_control::remote::current_git_branch(trimmed)
}

pub async fn get_session_git_branch_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<Option<String>, String> {
    let session = fetch_session(db, &session_id).await?;
    if session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return crate::worker::remote_session::get_remote_session_git_branch(
            db,
            acp_manager,
            &session,
        )
        .await;
    }
    get_session_git_branch(db, session_id).await
}

pub async fn get_session_git_branch(db: &Db, session_id: String) -> Result<Option<String>, String> {
    let session: Session = sqlx::query_as("SELECT * FROM sessions WHERE id = ?")
        .bind(&session_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    let dir = if let Some(wt) = session.worktree_path.as_deref().filter(|s| !s.trim().is_empty()) {
        wt.to_string()
    } else if let Some(pid) = &session.project_id {
        get_project(db, pid.clone())
            .await
            .map(|p| p.working_dir)
            .unwrap_or_default()
    } else {
        String::new()
    };
    if dir.trim().is_empty() {
        return Ok(None);
    }
    Ok(crate::source_control::remote::current_git_branch(&dir))
}

pub async fn push_session_git_branch(
    db: &Db,
    session_id: String,
    branch: Option<String>,
) -> Result<String, String> {
    let session: Session = sqlx::query_as("SELECT * FROM sessions WHERE id = ?")
        .bind(&session_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    let dir = if let Some(wt) = session.worktree_path.as_deref().filter(|s| !s.trim().is_empty()) {
        wt.to_string()
    } else if let Some(pid) = &session.project_id {
        get_project(db, pid.clone())
            .await
            .map(|p| p.working_dir)
            .unwrap_or_default()
    } else {
        return Err("Session has no working directory".to_string());
    };
    let branch_name = branch
        .filter(|b| !b.trim().is_empty())
        .or_else(|| crate::source_control::remote::current_git_branch(&dir))
        .ok_or_else(|| "Could not determine current git branch".to_string())?;
    crate::source_control::remote::push_git_branch(&dir, &branch_name)
}

pub async fn get_pull_request_check_feedback(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: Option<u64>,
    branch: Option<String>,
    session_id: Option<String>,
) -> Result<crate::source_control::PullRequestCheckFeedback, String> {
    let resolved_branch = match branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => Some(b.to_string()),
        None => {
            if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                get_session_git_branch(db, sid.to_string()).await.ok().flatten()
            } else {
                None
            }
        }
    };
    let pr_number = acp_manager
        .source_control
        .resolve_pull_request_number(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            resolved_branch.as_deref(),
            session_id.as_deref(),
        )
        .await
        .map_err(|e| e.message)?;

    acp_manager
        .source_control
        .get_pull_request_check_feedback(db, &acp_manager.secret_store, &project_id, pr_number)
        .await
        .map_err(|e| e.message)
}

pub async fn get_pull_request_review_threads(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    number: Option<u64>,
    branch: Option<String>,
    session_id: Option<String>,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::PullRequestReviewThreadsResponse, String> {
    let resolved_branch = match branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => Some(b.to_string()),
        None => {
            if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                get_session_git_branch(db, sid.to_string()).await.ok().flatten()
            } else {
                None
            }
        }
    };
    let pr_number = acp_manager
        .source_control
        .resolve_pull_request_number(
            db,
            &acp_manager.secret_store,
            &project_id,
            number,
            resolved_branch.as_deref(),
            session_id.as_deref(),
        )
        .await
        .map_err(|e| e.message)?;

    acp_manager
        .source_control
        .get_pull_request_review_threads(
            db,
            &acp_manager.secret_store,
            &project_id,
            pr_number,
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RevertDiffResult {
    pub path: String,
    pub reverted: bool,
    pub action: String,
}

fn resolve_git_repo_root_path(dir: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err("Working directory is empty".to_string());
    }
    let out = git_command(trimmed)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("Failed to run git rev-parse: {}", e))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Target directory is not a git repository".to_string()
        } else {
            stderr
        });
    }
    let root_raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let root_path = std::path::PathBuf::from(&root_raw);
    std::fs::canonicalize(&root_path)
        .map_err(|e| format!("Failed to resolve git repository root '{}': {}", root_raw, e))
}

pub fn validate_repo_relative_path(
    repo_root: &std::path::Path,
    raw_path: &str,
) -> Result<String, String> {
    use std::path::Component;

    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    if trimmed.contains('\0') {
        return Err("File path contains invalid NUL byte".to_string());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err("Absolute file paths are not allowed".to_string());
    }
    // Reject Windows drive prefixes (e.g., C:\... or C:/...)
    if trimmed.len() >= 2 && trimmed.as_bytes()[0].is_ascii_alphabetic() && trimmed.as_bytes()[1] == b':' {
        return Err("Absolute drive paths are not allowed".to_string());
    }

    let normalized = trimmed.replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    for comp in std::path::Path::new(&normalized).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() {
                    continue;
                }
                parts.push(s.to_string());
            }
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err("Path traversal ('..') is not allowed".to_string());
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("Absolute file paths are not allowed".to_string());
            }
        }
    }

    if parts.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    if parts[0].eq_ignore_ascii_case(".git") {
        return Err("Modifying files inside .git is not allowed".to_string());
    }

    let rel = parts.join("/");
    let candidate = repo_root.join(&rel);

    // Ensure symlinks or resolved ancestors cannot escape repo_root
    if let Ok(meta) = std::fs::symlink_metadata(&candidate) {
        if meta.file_type().is_symlink() {
            if let Ok(resolved) = std::fs::canonicalize(&candidate) {
                if !resolved.starts_with(repo_root) {
                    return Err("Symlink target escapes repository root".to_string());
                }
            }
        } else if let Ok(resolved) = std::fs::canonicalize(&candidate) {
            if !resolved.starts_with(repo_root) {
                return Err("Resolved file path escapes repository root".to_string());
            }
        }
    } else {
        // Check nearest existing ancestor stays within repo_root
        let mut cur = candidate.parent();
        while let Some(ancestor) = cur {
            if ancestor.exists() {
                let resolved = std::fs::canonicalize(ancestor)
                    .map_err(|e| format!("Failed to resolve parent directory: {}", e))?;
                if !resolved.starts_with(repo_root) {
                    return Err("Target parent directory escapes repository root".to_string());
                }
                break;
            }
            cur = ancestor.parent();
        }
    }

    Ok(rel)
}

/// Safely revert a single file in a git repository back to `HEAD` (or remove it if untracked).
pub fn revert_git_file(dir: &str, file_path: &str) -> Result<RevertDiffResult, String> {
    let repo_root = resolve_git_repo_root_path(dir)?;
    let rel_path = validate_repo_relative_path(&repo_root, file_path)?;
    let repo_root_str = repo_root.to_string_lossy().to_string();

    // Check if the path exists in HEAD
    let head_spec = format!("HEAD:{}", rel_path);
    let in_head = git_command(&repo_root_str)
        .args(["cat-file", "-e", &head_spec])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    if in_head {
        let out = git_command(&repo_root_str)
            .args(["checkout", "HEAD", "--", &rel_path])
            .output()
            .map_err(|e| format!("Failed to run git checkout: {}", e))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("Failed to revert '{}'", rel_path)
            } else {
                stderr
            });
        }
        Ok(RevertDiffResult {
            path: rel_path,
            reverted: true,
            action: "restored_from_head".to_string(),
        })
    } else {
        // Untracked or newly staged file not present in HEAD
        let _ = git_command(&repo_root_str)
            .args(["rm", "-f", "--cached", "--ignore-unmatch", "--", &rel_path])
            .output();
        let abs_path = repo_root.join(&rel_path);
        if abs_path.exists() {
            if abs_path.is_dir() {
                return Err(format!("Cannot revert directory '{}'", rel_path));
            }
            std::fs::remove_file(&abs_path)
                .map_err(|e| format!("Failed to delete untracked file '{}': {}", rel_path, e))?;
        }
        Ok(RevertDiffResult {
            path: rel_path,
            reverted: true,
            action: "deleted_untracked".to_string(),
        })
    }
}

/// Safely revert a single unified-diff hunk for `file_path` using `git apply --reverse`.
pub fn revert_git_hunk(
    dir: &str,
    file_path: &str,
    hunk_patch: &str,
) -> Result<RevertDiffResult, String> {
    use std::io::Write;
    use std::process::Stdio;

    let repo_root = resolve_git_repo_root_path(dir)?;
    let rel_path = validate_repo_relative_path(&repo_root, file_path)?;
    let repo_root_str = repo_root.to_string_lossy().to_string();

    let normalized_input = hunk_patch.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized_input.lines().collect();

    // Reject multi-file patches to guarantee only `rel_path` can ever be touched
    let diff_git_count = lines.iter().filter(|l| l.starts_with("diff --git ")).count();
    if diff_git_count > 1 {
        return Err("Multi-file patches are not allowed in hunk revert".to_string());
    }

    let Some(first_hunk_idx) = lines.iter().position(|l| l.starts_with("@@ ")) else {
        return Err("Hunk patch must contain a unified diff '@@' header".to_string());
    };

    let mut hunk_lines: Vec<&str> = Vec::new();
    let mut header_count = 0usize;
    for &line in &lines[first_hunk_idx..] {
        if line.starts_with("diff --git ") {
            return Err("Multi-file patches are not allowed in hunk revert".to_string());
        }
        if line.starts_with("@@ ") {
            header_count += 1;
            if header_count > 1 {
                return Err("Only a single hunk may be reverted at a time".to_string());
            }
            hunk_lines.push(line);
        } else if line.starts_with('+')
            || line.starts_with('-')
            || line.starts_with(' ')
            || line.starts_with('\\')
        {
            hunk_lines.push(line);
        } else if line.is_empty() {
            // Preserve empty context line if trailing lines remain
            hunk_lines.push(" ");
        } else {
            return Err(format!("Unexpected line in hunk patch: '{}'", line));
        }
    }

    let first_header = hunk_lines[0];
    let is_new_file_hunk = first_header.starts_with("@@ -0,0 ");
    let is_deleted_file_hunk = first_header.contains(" +0,0 @@");

    let old_header = if is_new_file_hunk {
        "--- /dev/null".to_string()
    } else {
        format!("--- a/{}", rel_path)
    };
    let new_header = if is_deleted_file_hunk {
        "+++ /dev/null".to_string()
    } else {
        format!("+++ b/{}", rel_path)
    };

    let mut patch = format!("{}\n{}\n{}\n", old_header, new_header, hunk_lines.join("\n"));
    if !patch.ends_with('\n') {
        patch.push('\n');
    }

    // Check if the file has staged changes and whether `--index` applies cleanly
    let has_staged = git_command(&repo_root_str)
        .args(["diff", "--cached", "--quiet", "--", &rel_path])
        .status()
        .map(|s| !s.success())
        .unwrap_or(false);

    let use_index = if has_staged {
        let mut check_child = git_command(&repo_root_str)
            .args([
                "apply",
                "--reverse",
                "--index",
                "--check",
                "--unidiff-zero",
                "--whitespace=nowarn",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn git apply --check: {}", e))?;
        if let Some(mut stdin) = check_child.stdin.take() {
            let _ = stdin.write_all(patch.as_bytes());
        }
        check_child
            .wait()
            .map(|s| s.success())
            .unwrap_or(false)
    } else {
        false
    };

    let mut apply_args = vec!["apply", "--reverse"];
    if use_index {
        apply_args.push("--index");
    }
    apply_args.extend(["--unidiff-zero", "--whitespace=nowarn", "-"]);

    let mut child = git_command(&repo_root_str)
        .args(&apply_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn git apply: {}", e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(patch.as_bytes())
            .map_err(|e| format!("Failed to write patch to git apply: {}", e))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for git apply: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("Failed to revert hunk in '{}'", rel_path)
        } else {
            stderr
        });
    }

    Ok(RevertDiffResult {
        path: rel_path,
        reverted: true,
        action: "reverted_hunk".to_string(),
    })
}

async fn resolve_session_or_project_working_dir(
    db: &Db,
    session_id: Option<String>,
    project_id: Option<String>,
) -> Result<String, String> {
    if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let session: Session = sqlx::query_as("SELECT * FROM sessions WHERE id = ?")
            .bind(sid)
            .fetch_one(db)
            .await
            .map_err(|e| format!("Session not found: {}", e))?;
        if let Some(wt) = session.worktree_path.as_deref().filter(|s| !s.trim().is_empty()) {
            return Ok(wt.to_string());
        }
        if let Some(pid) = session.project_id {
            let project = get_project(db, pid).await?;
            if !project.working_dir.trim().is_empty() {
                return Ok(project.working_dir);
            }
        }
    }
    if let Some(pid) = project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let project = get_project(db, pid.to_string()).await?;
        if !project.working_dir.trim().is_empty() {
            return Ok(project.working_dir);
        }
    }
    Err("Could not resolve a working directory for the specified session or project".to_string())
}

pub async fn revert_directory_diff_file(
    dir: String,
    file_path: String,
) -> Result<RevertDiffResult, String> {
    tokio::task::spawn_blocking(move || revert_git_file(&dir, &file_path))
        .await
        .map_err(|e| format!("Revert task failed: {}", e))?
}

pub async fn revert_directory_diff_hunk(
    dir: String,
    file_path: String,
    hunk_patch: String,
) -> Result<RevertDiffResult, String> {
    tokio::task::spawn_blocking(move || revert_git_hunk(&dir, &file_path, &hunk_patch))
        .await
        .map_err(|e| format!("Revert hunk task failed: {}", e))?
}

pub async fn revert_diff_file_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
) -> Result<RevertDiffResult, String> {
    if let Some(ref sid) = session_id {
        if let Ok(session) = fetch_session(db, sid).await {
            if session
                .worker_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some()
            {
                return crate::worker::remote_session::revert_remote_diff_file(
                    db,
                    acp_manager,
                    &session,
                    file_path,
                )
                .await;
            }
        }
    }
    revert_diff_file(db, session_id, project_id, file_path).await
}

pub async fn revert_diff_hunk_with_manager(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
    hunk_patch: String,
) -> Result<RevertDiffResult, String> {
    if let Some(ref sid) = session_id {
        if let Ok(session) = fetch_session(db, sid).await {
            if session
                .worker_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some()
            {
                return crate::worker::remote_session::revert_remote_diff_hunk(
                    db,
                    acp_manager,
                    &session,
                    file_path,
                    hunk_patch,
                )
                .await;
            }
        }
    }
    revert_diff_hunk(db, session_id, project_id, file_path, hunk_patch).await
}

pub async fn revert_diff_file(
    db: &Db,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
) -> Result<RevertDiffResult, String> {
    let dir = resolve_session_or_project_working_dir(db, session_id, project_id).await?;
    tokio::task::spawn_blocking(move || revert_git_file(&dir, &file_path))
        .await
        .map_err(|e| format!("Revert task failed: {}", e))?
}

pub async fn revert_diff_hunk(
    db: &Db,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
    hunk_patch: String,
) -> Result<RevertDiffResult, String> {
    let dir = resolve_session_or_project_working_dir(db, session_id, project_id).await?;
    tokio::task::spawn_blocking(move || revert_git_hunk(&dir, &file_path, &hunk_patch))
        .await
        .map_err(|e| format!("Revert hunk task failed: {}", e))?
}

pub async fn list_issues(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    filter: Option<crate::source_control::IssueListFilter>,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::IssuePage, String> {
    acp_manager
        .source_control
        .list_issues_with_refresh(
            db,
            &acp_manager.secret_store,
            &project_id,
            &filter.unwrap_or_default(),
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn list_all_issues(
    db: &Db,
    acp_manager: &AcpSessionManager,
    filter: Option<crate::source_control::CrossProjectIssueFilter>,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::CrossProjectIssuePage, String> {
    acp_manager
        .source_control
        .list_all_issues_with_refresh(
            db,
            &acp_manager.secret_store,
            &filter.unwrap_or_default(),
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn list_sessions_for_issue(
    db: &Db,
    project_id: String,
    issue_key: String,
) -> Result<Vec<crate::models::Session>, String> {
    crate::source_control::list_sessions_for_issue(db, &project_id, &issue_key).await
}

pub async fn get_issue(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    key: String,
    force_refresh: Option<bool>,
) -> Result<crate::source_control::IssueDetail, String> {
    acp_manager
        .source_control
        .get_issue_with_refresh(
            db,
            &acp_manager.secret_store,
            &project_id,
            &key,
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.message)
}

pub async fn create_issue(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    input: crate::source_control::CreateIssueInput,
) -> Result<crate::source_control::IssueSummary, String> {
    acp_manager
        .source_control
        .create_issue(db, &acp_manager.secret_store, &project_id, &input)
        .await
        .map_err(|e| e.message)
}

pub async fn comment_issue(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    key: String,
    body: String,
) -> Result<crate::source_control::IssueComment, String> {
    acp_manager
        .source_control
        .comment_on_issue(db, &acp_manager.secret_store, &project_id, &key, &body)
        .await
        .map_err(|e| e.message)
}

pub async fn update_issue_state(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    key: String,
    state: String,
) -> Result<(), String> {
    acp_manager
        .source_control
        .update_issue_state(db, &acp_manager.secret_store, &project_id, &key, &state)
        .await
        .map_err(|e| e.message)
}

pub async fn start_session_from_issue(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: String,
    key: String,
    create_worktree: bool,
) -> Result<Session, String> {
    let project = get_project(db, project_id.clone()).await?;
    let detail = acp_manager
        .source_control
        .get_issue(db, &acp_manager.secret_store, &project_id, &key)
        .await
        .map_err(|e| e.message)?;

    let title = format!("{}: {}", detail.summary.display_key, detail.summary.title);
    let mut session = create_session(
        db,
        Some(project_id.clone()),
        title,
        project.default_agent_connection_id,
    )
    .await?;

    if create_worktree && !project.working_dir.trim().is_empty() {
        let slug: String = detail
            .summary
            .title
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .chars()
            .take(32)
            .collect();
        let branch = format!("issue-{}-{}", detail.summary.key, slug.trim_matches('-'));
        if let Ok(updated) =
            create_session_worktree(db, acp_manager, session.id.clone(), Some(branch)).await
        {
            session = updated;
        }
    }

    if let Ok(binding) = acp_manager
        .source_control
        .resolve_project_binding(db, &project_id)
        .await
    {
        if let Ok(provider) =
            crate::source_control::SourceControlProviderKind::parse(&binding.provider)
        {
            let _ = crate::source_control::upsert_session_source_control_link(
                db,
                &session.id,
                "issue",
                provider,
                &binding.host,
                &binding.issue_scope,
                &detail.summary.key,
                &detail.summary.title,
                &detail.summary.url,
                &detail.summary.state,
                "created",
            )
            .await;
        }
    }

    Ok(session)
}

pub async fn list_session_source_control_links(
    db: &Db,
    session_id: String,
) -> Result<Vec<crate::source_control::SessionSourceControlLink>, String> {
    crate::source_control::list_session_source_control_links(db, &session_id).await
}

#[allow(clippy::too_many_arguments)]
pub async fn link_session_source_control_item(
    db: &Db,
    session_id: String,
    link_type: String,
    provider: String,
    host: String,
    scope: String,
    item_key: String,
    title: String,
    url: String,
    state: String,
) -> Result<crate::source_control::SessionSourceControlLink, String> {
    let kind = crate::source_control::SourceControlProviderKind::parse(&provider)?;
    crate::source_control::upsert_session_source_control_link(
        db,
        &session_id,
        &link_type,
        kind,
        &host,
        &scope,
        &item_key,
        &title,
        &url,
        &state,
        "manual",
    )
    .await
}

pub async fn unlink_session_source_control_item(db: &Db, link_id: String) -> Result<(), String> {
    crate::source_control::delete_session_source_control_link(db, &link_id).await
}

fn normalize_macro_trigger(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_start_matches('!').trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Err("Macro trigger cannot be empty".to_string());
    }
    if trimmed.len() > 48 {
        return Err("Macro trigger must be 48 characters or fewer".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(
            "Macro trigger may only contain letters, numbers, hyphens, and underscores".to_string(),
        );
    }
    Ok(trimmed)
}

pub async fn list_chat_macros(db: &Db) -> Result<Vec<crate::models::ChatMacro>, String> {
    sqlx::query_as::<_, crate::models::ChatMacro>(
        "SELECT id, trigger, description, template, created_at, updated_at
         FROM chat_macros
         ORDER BY trigger ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn create_chat_macro(
    db: &Db,
    trigger: String,
    description: String,
    template: String,
) -> Result<crate::models::ChatMacro, String> {
    let trigger = normalize_macro_trigger(&trigger)?;
    let template = template.trim().to_string();
    if template.is_empty() {
        return Err("Macro text cannot be empty".to_string());
    }
    let description = description.trim().to_string();
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    sqlx::query(
        "INSERT INTO chat_macros (id, trigger, description, template, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&trigger)
    .bind(&description)
    .bind(&template)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A macro named '!{}' already exists", trigger)
        } else {
            msg
        }
    })?;

    Ok(crate::models::ChatMacro {
        id,
        trigger,
        description,
        template,
        created_at: now,
        updated_at: now,
    })
}

pub async fn update_chat_macro(
    db: &Db,
    id: String,
    trigger: String,
    description: String,
    template: String,
) -> Result<crate::models::ChatMacro, String> {
    let trigger = normalize_macro_trigger(&trigger)?;
    let template = template.trim().to_string();
    if template.is_empty() {
        return Err("Macro text cannot be empty".to_string());
    }
    let description = description.trim().to_string();
    let now = Utc::now();

    let result = sqlx::query(
        "UPDATE chat_macros
         SET trigger = ?, description = ?, template = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&trigger)
    .bind(&description)
    .bind(&template)
    .bind(now)
    .bind(&id)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A macro named '!{}' already exists", trigger)
        } else {
            msg
        }
    })?;

    if result.rows_affected() == 0 {
        return Err("Macro not found".to_string());
    }

    sqlx::query_as::<_, crate::models::ChatMacro>(
        "SELECT id, trigger, description, template, created_at, updated_at
         FROM chat_macros
         WHERE id = ?",
    )
    .bind(&id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn delete_chat_macro(db: &Db, id: String) -> Result<(), String> {
    sqlx::query("DELETE FROM chat_macros WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// Pull Request Filter View State & Saved Presets
pub async fn get_pr_view_state(
    db: &Db,
    scope_key: String,
) -> Result<Option<crate::models::PrViewState>, String> {
    crate::db::get_pr_view_state(db, &scope_key).await
}

pub async fn save_pr_view_state(
    db: &Db,
    scope_key: String,
    filters: crate::models::PrFilterState,
    active_preset_id: Option<String>,
) -> Result<crate::models::PrViewState, String> {
    crate::db::save_pr_view_state(db, &scope_key, filters, active_preset_id).await
}

pub async fn list_pr_filter_presets(
    db: &Db,
) -> Result<Vec<crate::models::PrFilterPreset>, String> {
    crate::db::list_pr_filter_presets(db).await
}

pub async fn create_pr_filter_preset(
    db: &Db,
    name: String,
    filters: crate::models::PrFilterState,
) -> Result<crate::models::PrFilterPreset, String> {
    crate::db::create_pr_filter_preset(db, &name, filters).await
}

pub async fn update_pr_filter_preset(
    db: &Db,
    id: String,
    name: String,
    filters: crate::models::PrFilterState,
) -> Result<crate::models::PrFilterPreset, String> {
    crate::db::update_pr_filter_preset(db, &id, &name, filters).await
}

pub async fn delete_pr_filter_preset(db: &Db, id: String) -> Result<(), String> {
    crate::db::delete_pr_filter_preset(db, &id).await
}

// Issue Filter View State & Saved Presets
pub async fn get_issue_view_state(
    db: &Db,
    scope_key: String,
) -> Result<Option<crate::models::IssueViewState>, String> {
    crate::db::get_issue_view_state(db, &scope_key).await
}

pub async fn save_issue_view_state(
    db: &Db,
    scope_key: String,
    filters: crate::models::IssueFilterState,
    active_preset_id: Option<String>,
) -> Result<crate::models::IssueViewState, String> {
    crate::db::save_issue_view_state(db, &scope_key, filters, active_preset_id).await
}

pub async fn list_issue_filter_presets(
    db: &Db,
) -> Result<Vec<crate::models::IssueFilterPreset>, String> {
    crate::db::list_issue_filter_presets(db).await
}

pub async fn create_issue_filter_preset(
    db: &Db,
    name: String,
    filters: crate::models::IssueFilterState,
) -> Result<crate::models::IssueFilterPreset, String> {
    crate::db::create_issue_filter_preset(db, &name, filters).await
}

pub async fn update_issue_filter_preset(
    db: &Db,
    id: String,
    name: String,
    filters: crate::models::IssueFilterState,
) -> Result<crate::models::IssueFilterPreset, String> {
    crate::db::update_issue_filter_preset(db, &id, &name, filters).await
}

pub async fn delete_issue_filter_preset(db: &Db, id: String) -> Result<(), String> {
    crate::db::delete_issue_filter_preset(db, &id).await
}

// Voice (Local STT)
pub async fn voice_get_status(
    manager: &AcpSessionManager,
) -> Result<crate::voice::VoiceModelStatus, String> {
    Ok(manager.voice_manager.get_status().await)
}

pub async fn voice_download_model(
    manager: &AcpSessionManager,
    sink: Arc<dyn EventSink>,
) -> Result<crate::voice::VoiceModelStatus, String> {
    manager.voice_manager.download_model(sink).await
}

pub async fn voice_cancel_download(
    manager: &AcpSessionManager,
) -> Result<crate::voice::VoiceModelStatus, String> {
    Ok(manager.voice_manager.cancel_download().await)
}

pub async fn voice_delete_model(
    manager: &AcpSessionManager,
) -> Result<crate::voice::VoiceModelStatus, String> {
    manager.voice_manager.delete_model().await
}

pub async fn voice_transcribe(
    manager: &AcpSessionManager,
    audio_base64: String,
    sample_rate: u32,
) -> Result<crate::voice::VoiceTranscriptionResult, String> {
    manager
        .voice_manager
        .transcribe_base64_pcm16(&audio_base64, sample_rate)
        .await
}

pub async fn voice_stream_start(
    manager: &AcpSessionManager,
    session_id: String,
    sample_rate: u32,
    sink: Arc<dyn EventSink>,
) -> Result<crate::voice::VoiceStreamStartResult, String> {
    manager
        .voice_manager
        .start_stream(session_id, sample_rate, sink)
        .await
}

pub async fn voice_stream_chunk(
    manager: &AcpSessionManager,
    stream_id: String,
    audio_base64: String,
) -> Result<(), String> {
    manager
        .voice_manager
        .push_stream_chunk_base64(&stream_id, &audio_base64)
        .await
}

pub async fn voice_stream_finish(
    manager: &AcpSessionManager,
    stream_id: String,
) -> Result<crate::voice::VoiceTranscriptionResult, String> {
    manager.voice_manager.finish_stream(&stream_id).await
}

pub async fn voice_stream_cancel(
    manager: &AcpSessionManager,
    stream_id: String,
) -> Result<(), String> {
    manager.voice_manager.cancel_stream(&stream_id).await
}

pub async fn voice_prewarm(
    manager: &AcpSessionManager,
) -> Result<crate::voice::VoiceModelStatus, String> {
    manager.voice_manager.prewarm().await
}

// ---------------------------------------------------------------------------
// Devin Cloud (project defaults, org resources, session status & lifecycle)
// ---------------------------------------------------------------------------

#[derive(sqlx::FromRow)]
struct ProjectDevinConfigRow {
    project_id: String,
    org_id: String,
    repos_json: String,
    playbook_id: String,
    playbook_title: String,
    snapshot_id: String,
    snapshot_name: String,
    max_acu_limit: Option<i64>,
    tags_json: String,
    updated_at: String,
}

impl From<ProjectDevinConfigRow> for crate::acp::devin_api::ProjectDevinConfig {
    fn from(r: ProjectDevinConfigRow) -> Self {
        let repos: Vec<String> = serde_json::from_str(&r.repos_json).unwrap_or_default();
        let tags: Vec<String> = serde_json::from_str(&r.tags_json).unwrap_or_default();
        Self {
            project_id: r.project_id,
            org_id: r.org_id,
            repos,
            playbook_id: r.playbook_id,
            playbook_title: r.playbook_title,
            snapshot_id: r.snapshot_id,
            snapshot_name: r.snapshot_name,
            max_acu_limit: r.max_acu_limit,
            tags,
            updated_at: r.updated_at,
        }
    }
}

pub async fn get_project_devin_config(
    db: &Db,
    project_id: String,
) -> Result<Option<crate::acp::devin_api::ProjectDevinConfig>, String> {
    let row = query_as::<_, ProjectDevinConfigRow>(
        "SELECT project_id, org_id, repos_json, playbook_id, playbook_title, snapshot_id, snapshot_name, max_acu_limit, tags_json, updated_at FROM project_devin_config WHERE project_id = ?",
    )
    .bind(&project_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(row.map(Into::into))
}

pub async fn update_project_devin_config(
    db: &Db,
    mut config: crate::acp::devin_api::ProjectDevinConfig,
) -> Result<crate::acp::devin_api::ProjectDevinConfig, String> {
    let now = Utc::now().to_rfc3339();
    config.updated_at = now.clone();
    let repos_json = serde_json::to_string(&config.repos).map_err(|e| e.to_string())?;
    let tags_json = serde_json::to_string(&config.tags).map_err(|e| e.to_string())?;
    query(
        "INSERT INTO project_devin_config (project_id, org_id, repos_json, playbook_id, playbook_title, snapshot_id, snapshot_name, max_acu_limit, tags_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           org_id = excluded.org_id,
           repos_json = excluded.repos_json,
           playbook_id = excluded.playbook_id,
           playbook_title = excluded.playbook_title,
           snapshot_id = excluded.snapshot_id,
           snapshot_name = excluded.snapshot_name,
           max_acu_limit = excluded.max_acu_limit,
           tags_json = excluded.tags_json,
           updated_at = excluded.updated_at",
    )
    .bind(&config.project_id)
    .bind(config.org_id.trim())
    .bind(&repos_json)
    .bind(config.playbook_id.trim())
    .bind(config.playbook_title.trim())
    .bind(config.snapshot_id.trim())
    .bind(config.snapshot_name.trim())
    .bind(config.max_acu_limit)
    .bind(&tags_json)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(config)
}

pub async fn delete_project_devin_config(db: &Db, project_id: String) -> Result<(), String> {
    query("DELETE FROM project_devin_config WHERE project_id = ?")
        .bind(&project_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn resolve_devin_client_for_agent(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent: &AgentConnection,
) -> Result<(crate::acp::devin_api::DevinApiClient, crate::acp::devin_api::DevinCloudConfig), String>
{
    if agent.transport != "devin-cloud" {
        return Err("Selected agent is not a Devin Cloud connection".to_string());
    }
    let raw_config: Value = serde_json::from_str(&agent.config).map_err(|e| e.to_string())?;
    let (resolved, resolved_secrets) = secret_store.resolve_json_strings(db, &raw_config).await?;
    let cfg: crate::acp::devin_api::DevinCloudConfig = serde_json::from_value(resolved)
        .map_err(|e| crate::secrets::redact_secrets(&format!("Invalid devin-cloud config: {}", e), &resolved_secrets))?;
    let client = crate::acp::devin_api::DevinApiClient::from_config(&cfg)
        .map_err(|e| crate::secrets::redact_secrets(&e, &resolved_secrets))?;
    Ok((client, cfg))
}

async fn resolve_devin_context_for_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> Result<(crate::acp::devin_api::DevinApiClient, String, String), String> {
    let session = fetch_session(db, session_id).await?;
    let agent_id = session
        .agent_connection_id
        .as_deref()
        .ok_or("Session has no agent connection")?;
    let agent = fetch_agent_connection(db, agent_id).await?;
    let (client, cfg) = resolve_devin_client_for_agent(db, &acp_manager.secret_store, &agent).await?;
    let project_cfg = if let Some(pid) = session.project_id.as_deref() {
        get_project_devin_config(db, pid.to_string()).await.ok().flatten()
    } else {
        None
    };
    let org_id = match cfg.effective_org_id(project_cfg.as_ref()) {
        Some(id) => id,
        None => {
            let live_org = {
                let map = acp_manager.sessions.lock().await;
                map.get(session_id)
                    .and_then(|s| s.client.resolved_org_id())
                    .or_else(|| {
                        map.values()
                            .find(|s| s.agent_id == agent.id)
                            .and_then(|s| s.client.resolved_org_id())
                    })
            };
            if let Some(id) = live_org {
                let key = format!("devin_discovered_org:{}", agent.id);
                let _ = set_app_setting(db, &key, &id).await;
                id
            } else {
                let key = format!("devin_discovered_org:{}", agent.id);
                get_app_setting(db, &key)
                    .await
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .ok_or("No Devin Organization ID configured on this agent or project")?
            }
        }
    };
    let devin_id = session
        .acp_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Devin Cloud session has not been started yet")?
        .to_string();
    Ok((client, org_id, devin_id))
}

pub async fn list_devin_org_resources(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
    org_id_override: Option<String>,
) -> Result<crate::acp::devin_api::DevinOrgResources, String> {
    let agent = fetch_agent_connection(db, &agent_connection_id).await?;
    let (client, cfg) = resolve_devin_client_for_agent(db, &acp_manager.secret_store, &agent).await?;
    let org_id = match org_id_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| cfg.effective_org_id(None))
    {
        Some(id) => id,
        None => {
            let live_org = {
                let map = acp_manager.sessions.lock().await;
                map.values()
                    .find(|s| s.agent_id == agent.id)
                    .and_then(|s| s.client.resolved_org_id())
            };
            if let Some(id) = live_org {
                id
            } else {
                let key = format!("devin_discovered_org:{}", agent.id);
                get_app_setting(db, &key)
                    .await
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .ok_or("Devin Organization ID is required to load repos, playbooks, and VM templates")?
            }
        }
    };
    Ok(client.list_org_resources(&org_id).await)
}

pub async fn get_devin_session_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<crate::acp::devin_api::DevinSessionInfo, String> {
    let (client, org_id, devin_id) =
        resolve_devin_context_for_session(db, acp_manager, &session_id).await?;
    client.get_session(&org_id, &devin_id).await
}

pub async fn archive_devin_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    let (client, org_id, devin_id) =
        resolve_devin_context_for_session(db, acp_manager, &session_id).await?;
    client.archive_session(&org_id, &devin_id).await
}

pub async fn unarchive_devin_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    let (client, org_id, devin_id) =
        resolve_devin_context_for_session(db, acp_manager, &session_id).await?;
    client.unarchive_session(&org_id, &devin_id).await
}

pub async fn disconnect_session_acp(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    let has_active_turn = acp_manager
        .active_turns
        .lock()
        .map(|g| g.contains_key(&session_id))
        .unwrap_or(false);
    if has_active_turn {
        return Ok(());
    }
    if let Some(cached) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = cached.client.close().await;
    }
    acp_manager.browser_pool.close_session(&session_id).await;
    acp_manager.desktop_manager.destroy_session_if_active(&session_id).await;
    acp_manager.clear_session_logs(&session_id);
    acp_manager.clear_session_memory_versions(&session_id);
    acp_manager.clear_completion_state(db, &session_id).await;
    Ok(())
}

pub async fn terminate_devin_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
) -> Result<(), String> {
    let (client, org_id, devin_id) =
        resolve_devin_context_for_session(db, acp_manager, &session_id).await?;
    client.terminate_session(&org_id, &devin_id).await?;
    // Close any cached live WebSocket for this session.
    if let Some(stale) = acp_manager.sessions.lock().await.remove(&session_id) {
        let _ = stale.client.close().await;
    }
    acp_manager.clear_session_memory_versions(&session_id);
    acp_manager.clear_completion_state(db, &session_id).await;
    Ok(())
}

fn spawn_devin_background_listener(
    db: Db,
    sink: Option<Arc<dyn EventSink>>,
    active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    session_id: String,
    client_weak: std::sync::Weak<AcpClient>,
    mut rx: tokio::sync::broadcast::Receiver<String>,
) {
    tokio::spawn(async move {
        let mut ext_user_buf = String::new();
        let mut ext_assistant_buf = String::new();
        let mut last_msg_id: Option<String> = None;
        let mut saw_tool_between_text = false;

        loop {
            let line = match rx.recv().await {
                Ok(l) => l,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };

            let Some(client) = client_weak.upgrade() else {
                break;
            };

            // If Helix itself is currently running a turn on this session,
            // `send_message` is already handling all updates — do not duplicate.
            let helix_turn_active = active_turns
                .lock()
                .map(|g| g.contains_key(&session_id))
                .unwrap_or(false);
            if helix_turn_active {
                ext_user_buf.clear();
                ext_assistant_buf.clear();
                last_msg_id = None;
                saw_tool_between_text = false;
                continue;
            }

            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if val.get("method").and_then(|v| v.as_str()) != Some("session/update") {
                continue;
            }
            let params = val.get("params");
            if let (Some(want), Some(got)) = (
                client.resolved_session_id().as_deref(),
                params.and_then(|p| p.get("sessionId")).and_then(|v| v.as_str()),
            ) {
                if want != got {
                    continue;
                }
            }
            let Some(upd) = params.and_then(|p| p.get("update")) else {
                continue;
            };
            let kind = upd
                .get("sessionUpdate")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            match kind {
                "user_message_chunk" => {
                    if let Some(delta) = upd
                        .get("content")
                        .and_then(|c| c.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        ext_user_buf.push_str(delta);
                    }
                }
                "agent_message_chunk" => {
                    if !ext_user_buf.trim().is_empty() {
                        let user_text = std::mem::take(&mut ext_user_buf);
                        persist_deduped_devin_message(&db, &session_id, "user", &user_text).await;
                    }
                    let msg_id = upd
                        .get("messageId")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    if let Some(delta) = upd
                        .get("content")
                        .and_then(|c| c.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !delta.is_empty() {
                            let is_new_msg = !ext_assistant_buf.is_empty()
                                && (saw_tool_between_text
                                    || (msg_id.is_some()
                                        && last_msg_id.is_some()
                                        && msg_id != last_msg_id));
                            let emitted = if is_new_msg && !delta.starts_with('\n') {
                                format!("\n\n{}", delta)
                            } else {
                                delta.to_string()
                            };
                            ext_assistant_buf.push_str(&emitted);
                            saw_tool_between_text = false;
                            if msg_id.is_some() {
                                last_msg_id = msg_id;
                            }
                            emit_event(
                                sink.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id.clone(),
                                    update: PromptUpdate::Delta { delta: emitted },
                                },
                            );
                        }
                    }
                }
                "agent_thought_chunk" => {
                    if let Some(delta) = upd
                        .get("content")
                        .and_then(|c| c.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !delta.is_empty() {
                            emit_event(
                                sink.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id.clone(),
                                    update: PromptUpdate::ThoughtDelta {
                                        delta: delta.to_string(),
                                    },
                                },
                            );
                        }
                    }
                }
                "tool_call" | "tool_call_update" => {
                    if !ext_assistant_buf.is_empty() {
                        saw_tool_between_text = true;
                    }
                }
                "state_update" => {
                    let state = upd.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    let stop_reason = upd
                        .get("stopReason")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    if stop_reason.is_some()
                        || matches!(state, "idle" | "finished" | "cancelled" | "error")
                    {
                        let mut persisted_any = false;
                        if !ext_user_buf.trim().is_empty() {
                            let user_text = std::mem::take(&mut ext_user_buf);
                            if persist_deduped_devin_message(&db, &session_id, "user", &user_text)
                                .await
                            {
                                persisted_any = true;
                            }
                        }
                        if !ext_assistant_buf.trim().is_empty() {
                            let asst_text = std::mem::take(&mut ext_assistant_buf);
                            if persist_deduped_devin_message(
                                &db,
                                &session_id,
                                "assistant",
                                &asst_text,
                            )
                            .await
                            {
                                persisted_any = true;
                            }
                        }
                        last_msg_id = None;
                        saw_tool_between_text = false;
                        if persisted_any {
                            emit_event(
                                sink.as_ref(),
                                "prompt-update",
                                PromptUpdateEvent {
                                    session_id: session_id.clone(),
                                    update: PromptUpdate::Stop {
                                        stop_reason: stop_reason
                                            .unwrap_or_else(|| "end_turn".to_string()),
                                        steps: None,
                                        llm_ms: None,
                                        tool_ms: None,
                                        ttft_ms: None,
                                    },
                                },
                            );
                        }
                    }
                }
                _ => {}
            }
        }
    });
}

async fn persist_deduped_devin_message(
    db: &Db,
    session_id: &str,
    role: &str,
    raw_content: &str,
) -> bool {
    let cleaned = if role == "user" && raw_content.starts_with("[Host Environment]") {
        raw_content
            .split_once("\n\n")
            .map(|(_, rest)| rest.trim().to_string())
            .unwrap_or_else(|| raw_content.trim().to_string())
    } else {
        raw_content.trim().to_string()
    };
    if cleaned.is_empty() {
        return false;
    }
    let existing = list_messages_for_session(db, session_id.to_string())
        .await
        .unwrap_or_default();
    let already_exists = existing.iter().any(|m| {
        m.role == role && (m.content.trim() == cleaned || m.content.contains(cleaned.as_str()))
    });
    if already_exists {
        return false;
    }
    create_message(db, session_id.to_string(), role.to_string(), cleaned, None)
        .await
        .is_ok()
}

/// Classify an agent connection's transport/config as remote/cloud (its work runs off-host).
///
/// Remote/cloud transports are `devin-cloud`, `hermes-gateway`, `http`, and `websocket`, plus
/// `stdio` agents whose command stem is `ssh`.
pub fn is_remote_or_cloud_transport_config(transport: &str, config: &str) -> bool {
    let transport = transport.trim();
    if transport.eq_ignore_ascii_case("devin-cloud")
        || transport.eq_ignore_ascii_case("hermes-gateway")
        || transport.eq_ignore_ascii_case("http")
        || transport.eq_ignore_ascii_case("websocket")
    {
        return true;
    }
    if transport.eq_ignore_ascii_case("stdio") {
        if let Ok(cfg) = serde_json::from_str::<Value>(config) {
            if let Some(cmd) = cfg.get("command").and_then(|v| v.as_str()) {
                let base = std::path::Path::new(cmd.trim())
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if base == "ssh" {
                    return true;
                }
            }
        }
    }
    false
}

pub fn is_remote_or_cloud_agent(agent: &AgentConnection) -> bool {
    is_remote_or_cloud_transport_config(&agent.transport, &agent.config)
}

/// Canonical remote-workstream classification from persisted session/agent fields.
///
/// A workstream is remote (runs off-host) when its session targets a remote worker node
/// (`worker_node_id` non-empty) or when either its local-bound or remote-bound agent connection
/// classifies as remote/cloud via [`is_remote_or_cloud_agent`].
pub fn is_remote_workstream_fields(
    worker_node_id: Option<&str>,
    agent_transport: Option<&str>,
    agent_config: Option<&str>,
    remote_agent_transport: Option<&str>,
    remote_agent_config: Option<&str>,
) -> bool {
    if worker_node_id
        .map(str::trim)
        .is_some_and(|id| !id.is_empty())
    {
        return true;
    }
    agent_transport.is_some_and(|t| {
        is_remote_or_cloud_transport_config(t, agent_config.unwrap_or_default())
    }) || remote_agent_transport
        .is_some_and(|t| is_remote_or_cloud_transport_config(t, remote_agent_config.unwrap_or_default()))
}

/// Canonical local/remote classification for a session plus its agent connections.
/// Local workstreams have no `worker_node_id` and neither agent connection is remote/cloud.
pub fn is_local_workstream(
    worker_node_id: Option<&str>,
    agent_connection: Option<&AgentConnection>,
    remote_agent_connection: Option<&AgentConnection>,
) -> bool {
    !(is_remote_workstream_fields(
        worker_node_id,
        agent_connection.map(|a| a.transport.as_str()),
        agent_connection.map(|a| a.config.as_str()),
        remote_agent_connection.map(|a| a.transport.as_str()),
        remote_agent_connection.map(|a| a.config.as_str()),
    ))
}

/// Query the canonical remote/cloud classification for a persisted session.
///
/// Returns `true` when the session targets a remote worker node or uses a remote/cloud agent
/// connection (`agent_connection_id` or `remote_agent_connection_id`). Unknown session IDs
/// classify as local; callers always create/persist the session before admission.
pub async fn session_is_remote_workstream(db: &Db, session_id: &str) -> bool {
    let row: Option<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = query_as(
        "SELECT s.worker_node_id, a.transport, a.config, ra.transport, ra.config \
         FROM sessions s \
         LEFT JOIN agent_connections a ON a.id = s.agent_connection_id \
         LEFT JOIN agent_connections ra ON ra.id = s.remote_agent_connection_id \
         WHERE s.id = ? LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    let Some((worker_node_id, agent_transport, agent_config, remote_transport, remote_config)) =
        row
    else {
        return false;
    };
    is_remote_workstream_fields(
        worker_node_id.as_deref(),
        agent_transport.as_deref(),
        agent_config.as_deref(),
        remote_transport.as_deref(),
        remote_config.as_deref(),
    )
}

pub async fn sync_devin_session_messages(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: String,
    remote_updated_at: Option<String>,
    force: Option<bool>,
) -> Result<usize, String> {
    let watermark_key = format!("devin_last_synced_at:{}", session_id);
    let force_sync = force.unwrap_or(false);
    let normalized_remote_ts = remote_updated_at
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if !force_sync {
        if let (Some(remote_ts), Some(last_ts)) = (
            normalized_remote_ts.as_deref(),
            get_app_setting(db, &watermark_key).await.as_deref(),
        ) {
            if remote_ts == last_ts.trim() {
                return Ok(0);
            }
        }
    }

    let (client, org_id, devin_id) =
        resolve_devin_context_for_session(db, acp_manager, &session_id).await?;
    let remote_msgs = client.list_messages(&org_id, &devin_id, Some(100)).await?;
    let mut existing = list_messages_for_session(db, session_id.clone()).await?;
    let mut inserted = 0usize;
    for msg in &remote_msgs {
        // Strip Helix's `[Host Environment]...` preamble if present on synced user messages.
        let cleaned = if msg.role == "user" && msg.content.starts_with("[Host Environment]") {
            msg.content
                .split_once("\n\n")
                .map(|(_, rest)| rest.trim().to_string())
                .unwrap_or_else(|| msg.content.trim().to_string())
        } else {
            msg.content.trim().to_string()
        };
        if cleaned.is_empty() {
            continue;
        }
        let already_exists = existing.iter().any(|m| {
            m.role == msg.role
                && (m.content.trim() == cleaned || m.content.contains(cleaned.as_str()))
        });
        if !already_exists {
            let created =
                create_message(db, session_id.clone(), msg.role.clone(), cleaned, None).await?;
            existing.push(created);
            inserted += 1;
        }
    }

    let next_watermark = normalized_remote_ts
        .or_else(|| remote_msgs.last().and_then(|m| m.timestamp.clone()));
    if let Some(ts) = next_watermark {
        let _ = set_app_setting(db, &watermark_key, &ts).await;
    }

    Ok(inserted)
}

// ---------------------------------------------------------------------------
// Worker Nodes (Distributed / Multi-OS / Container Workers)
// ---------------------------------------------------------------------------

pub async fn list_worker_nodes(db: &Db) -> Result<Vec<crate::worker_nodes::WorkerNode>, String> {
    crate::worker_nodes::list_worker_nodes(db).await
}

pub async fn get_worker_node(db: &Db, id: String) -> Result<crate::worker_nodes::WorkerNode, String> {
    crate::worker_nodes::get_worker_node(db, &id).await
}

pub async fn create_worker_node(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    input: crate::worker_nodes::UpsertWorkerNodeInput,
) -> Result<crate::worker_nodes::WorkerNode, String> {
    crate::worker_nodes::create_worker_node(db, &acp_manager.secret_store, input).await
}

pub async fn update_worker_node(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    id: String,
    input: crate::worker_nodes::UpsertWorkerNodeInput,
) -> Result<crate::worker_nodes::WorkerNode, String> {
    crate::worker_nodes::update_worker_node(db, &acp_manager.secret_store, &id, input).await
}

pub async fn delete_worker_node(db: &Db, id: String) -> Result<(), String> {
    crate::worker_nodes::delete_worker_node(db, &id).await
}

pub async fn set_worker_node_propagate_skills(
    db: &Db,
    id: String,
    propagate_skills: bool,
) -> Result<crate::worker_nodes::WorkerNode, String> {
    crate::worker_nodes::set_worker_node_propagate_skills(db, &id, propagate_skills).await
}

pub async fn get_worker_settings_sync_payload(
    db: &Db,
    options: Option<crate::worker::WorkerSettingsSyncOptions>,
) -> Result<crate::worker::WorkerSettingsSyncPayload, String> {
    let opts = options.unwrap_or_default();
    crate::worker::build_worker_settings_sync_payload(db, &opts).await
}

pub async fn sync_settings_to_worker_node(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    node_id: String,
    options: Option<crate::worker::WorkerSettingsSyncOptions>,
) -> Result<crate::worker::WorkerSettingsSyncResult, String> {
    crate::worker::push_settings_to_worker_node(
        db,
        &acp_manager.secret_store,
        &acp_manager.ssh_tunnels,
        &node_id,
        options,
    )
    .await
}

pub async fn probe_worker_node(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    id: String,
) -> Result<crate::worker_nodes::WorkerNodeProbeResult, String> {
    crate::worker_nodes::probe_worker_node_with_ssh_and_cache(
        db,
        &acp_manager.secret_store,
        &id,
        &acp_manager.ssh_tunnels,
        Some(&acp_manager.worker_telemetry),
    )
    .await
}

pub async fn get_local_worker_telemetry(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
) -> crate::worker_nodes::RemoteWorkerTelemetry {
    crate::worker_nodes::collect_local_worker_telemetry(db, Some(acp_manager.as_ref())).await
}

pub async fn get_worker_nodes_telemetry(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    refresh: bool,
) -> Result<Vec<crate::worker_nodes::WorkerNodeTelemetryStatus>, String> {
    let nodes = crate::worker_nodes::list_worker_nodes(db).await?;
    let active_by_node =
        crate::host_resources::count_active_workstreams_by_node(db, Some(acp_manager.as_ref()))
            .await;

    let mut handles = Vec::with_capacity(nodes.len());
    for node in nodes {
        let db_clone = db.clone();
        let secret_store = Arc::clone(&acp_manager.secret_store);
        let cache = Arc::clone(&acp_manager.worker_telemetry);
        let coord_active = active_by_node.get(&node.id).copied().unwrap_or(0);
        handles.push(tokio::spawn(async move {
            let mut error: Option<String> = None;
            let telemetry = if node.kind == crate::worker_nodes::WORKER_KIND_REMOTE_HELIX
                && node.enabled
            {
                if refresh {
                    match crate::worker_nodes::fetch_remote_worker_telemetry(
                        &db_clone,
                        &secret_store,
                        &node,
                        Some(&cache),
                        std::time::Duration::from_secs(4),
                    )
                    .await
                    {
                        Ok(Some(tel)) => Some(tel),
                        Ok(None) => cache.get(&node.id),
                        Err(e) => {
                            error = Some(e);
                            cache.get(&node.id)
                        }
                    }
                } else {
                    cache.get(&node.id)
                }
            } else {
                cache.get(&node.id)
            };

            let remote_active = telemetry.as_ref().map(|t| t.active_workstreams).unwrap_or(0);
            let queued_workstreams = telemetry
                .as_ref()
                .map(|t| t.queued_workstreams)
                .unwrap_or(0);
            let online = telemetry.is_some() && error.is_none();
            crate::worker_nodes::WorkerNodeTelemetryStatus {
                node_id: node.id,
                online,
                telemetry,
                active_workstreams: coord_active.max(remote_active),
                queued_workstreams,
                error,
            }
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(status) = h.await {
            out.push(status);
        }
    }
    Ok(out)
}

pub async fn check_fleet_updates(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    node_ids: Option<Vec<String>>,
) -> Result<Vec<crate::worker::FleetNodeUpdateStatus>, String> {
    crate::worker::check_fleet_updates(
        db,
        &acp_manager.secret_store,
        &acp_manager.ssh_tunnels,
        node_ids.as_deref(),
    )
    .await
}

pub async fn run_fleet_update(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    request: crate::worker::FleetUpdateRequest,
    event_sink: Arc<dyn EventSink>,
) -> Result<crate::worker::FleetUpdateRunResult, String> {
    crate::worker::run_fleet_update(
        db,
        &acp_manager.secret_store,
        &acp_manager.ssh_tunnels,
        request,
        Some(event_sink),
    )
    .await
}

pub async fn probe_worker_agent_config_options(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    node_id: String,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<Vec<SessionConfigOption>, String> {
    crate::worker_nodes::probe_worker_agent_config_options(
        db,
        &acp_manager.secret_store,
        &node_id,
        &agent_connection_id,
        working_dir.as_deref(),
    )
    .await
}

pub async fn list_project_node_mappings(
    db: &Db,
    project_id: Option<String>,
    node_id: Option<String>,
) -> Result<Vec<crate::worker_nodes::ProjectNodeMapping>, String> {
    crate::worker_nodes::list_project_node_mappings(db, project_id.as_deref(), node_id.as_deref())
        .await
}

pub async fn upsert_project_node_mapping(
    db: &Db,
    input: crate::worker_nodes::UpsertProjectNodeMappingInput,
) -> Result<crate::worker_nodes::ProjectNodeMapping, String> {
    crate::worker_nodes::upsert_project_node_mapping(db, input).await
}

pub async fn delete_project_node_mapping(db: &Db, id: String) -> Result<(), String> {
    crate::worker_nodes::delete_project_node_mapping(db, &id).await
}

pub async fn get_local_worker_capabilities(
    db: &Db,
) -> Result<crate::worker_nodes::WorkerCapabilities, String> {
    crate::worker_nodes::get_local_worker_capabilities(db).await
}

pub async fn get_local_worker_capabilities_with_telemetry(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
) -> Result<crate::worker_nodes::WorkerCapabilities, String> {
    crate::worker_nodes::get_local_worker_capabilities_with_telemetry(db, Some(acp_manager.as_ref()))
        .await
}

pub async fn get_coordinator_advertise_url(db: &Db) -> Option<String> {
    crate::worker_nodes::get_coordinator_advertise_url(db).await
}

pub async fn set_coordinator_advertise_url(
    db: &Db,
    url: Option<String>,
) -> Result<Option<String>, String> {
    crate::worker_nodes::set_coordinator_advertise_url(db, url).await
}

pub async fn delegate_remote_task(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    input: crate::worker::DelegateRemoteTaskInput,
) -> Result<crate::worker::DelegateRemoteTaskResult, String> {
    crate::worker::delegate_remote_task(sink, db, acp_manager, input).await
}

pub async fn list_remote_delegations(
    acp_manager: &AcpSessionManager,
    parent_session_id: String,
) -> Vec<crate::worker::RemoteDelegationSnapshot> {
    acp_manager
        .remote_delegations
        .list_for_parent(&parent_session_id)
        .await
}

pub async fn get_provider_quotas(
    acp_manager: &AcpSessionManager,
    force_refresh: bool,
    provider: Option<String>,
) -> Result<crate::provider_quota::ProviderQuotaReport, String> {
    let filter = match provider.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            crate::provider_quota::ProviderQuotaKind::parse(raw)
                .ok_or_else(|| format!("Unsupported quota provider '{}'", raw))?,
        ),
        None => None,
    };
    Ok(acp_manager
        .provider_quota
        .get_report(force_refresh, filter)
        .await)
}

pub async fn get_agent_provider_quota(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_connection_id: String,
    force_refresh: bool,
) -> Result<Option<crate::provider_quota::ProviderQuotaSnapshot>, String> {
    let agent = fetch_agent_connection(db, &agent_connection_id).await?;
    let Some(provider) = crate::provider_quota::detect_provider_for_agent(&agent) else {
        return Ok(None);
    };
    Ok(Some(
        acp_manager
            .provider_quota
            .get_provider_snapshot(provider, force_refresh)
            .await,
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadlessPermissionPolicy {
    AllowAll,
    ReadOnly,
    DenyAll,
    AllowTools(Vec<String>),
}

impl HeadlessPermissionPolicy {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let lower = trimmed.to_ascii_lowercase();
        match lower.as_str() {
            "allow-all" | "allow_all" | "allow" | "auto" => Ok(Self::AllowAll),
            "read-only" | "read_only" | "readonly" => Ok(Self::ReadOnly),
            "deny-all" | "deny_all" | "deny" | "none" => Ok(Self::DenyAll),
            _ if lower.starts_with("allow:") => {
                let tools: Vec<String> = trimmed[6..]
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if tools.is_empty() {
                    Err("Permission policy 'allow:' requires at least one tool name".to_string())
                } else {
                    Ok(Self::AllowTools(tools))
                }
            }
            _ => Err(format!(
                "Invalid permission policy '{}'. Expected one of: allow-all, read-only, deny-all, allow:<tool1,tool2>",
                raw
            )),
        }
    }

    pub fn allows(&self, kind: Option<&str>, tool_key: &str) -> bool {
        match self {
            Self::AllowAll => true,
            Self::DenyAll => false,
            Self::ReadOnly => is_read_only_tool(kind, tool_key),
            Self::AllowTools(allowed) => {
                let lower = tool_key.to_ascii_lowercase();
                allowed.iter().any(|pattern| {
                    let p = pattern.to_ascii_lowercase();
                    p == "*" || p == lower || lower.contains(&p)
                })
            }
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadlessPermissionDecision {
    pub tool: String,
    pub allowed: bool,
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadlessPromptResult {
    pub agent_id: String,
    pub agent_name: String,
    pub acp_session_id: String,
    pub output_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub permission_decisions: Vec<HeadlessPermissionDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
}

pub async fn resolve_agent_by_id_or_name(
    db: &Db,
    agent_selector: Option<&str>,
) -> Result<AgentConnection, String> {
    let connections = list_agent_connections(db).await?;
    if let Some(sel) = agent_selector.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = connections.iter().find(|a| a.id == sel) {
            return Ok(found.clone());
        }
        let lower = sel.to_ascii_lowercase();
        if let Some(found) = connections
            .iter()
            .find(|a| a.name.to_ascii_lowercase() == lower)
        {
            return Ok(found.clone());
        }
        if let Some(found) = connections
            .iter()
            .find(|a| a.name.to_ascii_lowercase().contains(&lower))
        {
            return Ok(found.clone());
        }
        return Err(format!(
            "No configured agent matched '{}'. Available agents: {}",
            sel,
            if connections.is_empty() {
                "(none)".to_string()
            } else {
                connections
                    .iter()
                    .map(|a| format!("{} ({})", a.name, a.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        ));
    }

    if let Some(default_id) = fetch_default_agent_id(db).await {
        if let Some(found) = connections.iter().find(|a| a.id == default_id) {
            return Ok(found.clone());
        }
    }
    connections
        .into_iter()
        .next()
        .ok_or_else(|| "No agent connection configured. Add an agent in Helix first.".to_string())
}

pub async fn run_headless_acp_prompt<F>(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    agent: &AgentConnection,
    working_dir: String,
    prompt: String,
    permission_policy: HeadlessPermissionPolicy,
    config_overrides: HashMap<String, String>,
    timeout: std::time::Duration,
    on_update: F,
) -> Result<HeadlessPromptResult, String>
where
    F: Fn(&SessionUpdate) + Send + Sync + 'static,
{
    let stderr_tail: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
    let stderr_buf = stderr_tail.clone();
    let on_stderr: StderrCallback = Arc::new(move |line: String| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = stderr_buf.lock() {
            guard.push(trimmed.to_string());
            if guard.len() > 8 {
                let overflow = guard.len() - 8;
                guard.drain(0..overflow);
            }
        }
    });

    let format_stderr_suffix = || -> String {
        let lines = stderr_tail
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        if lines.is_empty() {
            String::new()
        } else {
            format!(
                " (last stderr: {})",
                lines.last().cloned().unwrap_or_default()
            )
        }
    };

    let client = build_acp_client(
        db,
        secret_store,
        agent,
        Some(working_dir.clone()),
        Some(on_stderr),
    )
    .await?;

    let init_timeout = std::time::Duration::from_secs(30);
    match tokio::time::timeout(init_timeout, client.initialize()).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "Timed out waiting for ACP initialize after {}s{}",
                init_timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    }

    let new_res = match tokio::time::timeout(init_timeout, client.session_new(working_dir)).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => {
            let _ = client.close().await;
            return Err(format!("{}{}", e, format_stderr_suffix()));
        }
        Err(_) => {
            let _ = client.close().await;
            return Err(format!(
                "ACP initialize succeeded, but session/new timed out after {}s{}",
                init_timeout.as_secs(),
                format_stderr_suffix()
            ));
        }
    };

    for (config_id, value) in config_overrides {
        let _ = client
            .set_config_option(new_res.session_id.clone(), config_id, value)
            .await;
    }

    let reply_buf: Arc<StdMutex<String>> = Arc::new(StdMutex::new(String::new()));
    let usage_buf: Arc<StdMutex<Option<Value>>> = Arc::new(StdMutex::new(None));
    let decisions_buf: Arc<StdMutex<Vec<HeadlessPermissionDecision>>> =
        Arc::new(StdMutex::new(Vec::new()));

    let reply_buf_cb = reply_buf.clone();
    let usage_buf_cb = usage_buf.clone();
    let decisions_cb = decisions_buf.clone();
    let policy_cb = permission_policy.clone();

    let on_server_request: ServerRequestHandler =
        Arc::new(move |method: String, params: Value| {
            let decisions = decisions_cb.clone();
            let policy = policy_cb.clone();
            Box::pin(async move {
                if method == "session/request_permission" {
                    let parsed: PermissionRequestParams =
                        serde_json::from_value(params).unwrap_or(PermissionRequestParams {
                            session_id: String::new(),
                            tool_call: None,
                            options: Vec::new(),
                        });
                    let tool_name = parsed
                        .tool_call
                        .as_ref()
                        .and_then(|tc| tc.get("name").or_else(|| tc.get("title")))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown_tool")
                        .to_string();
                    let kind = parsed
                        .tool_call
                        .as_ref()
                        .and_then(|tc| tc.get("kind"))
                        .and_then(|v| v.as_str());

                    let allowed = policy.allows(kind, &tool_name);
                    if let Ok(mut guard) = decisions.lock() {
                        guard.push(HeadlessPermissionDecision {
                            tool: tool_name.clone(),
                            allowed,
                            reason: format!("{:?}", policy),
                        });
                    }

                    if allowed {
                        let option_id = parsed
                            .options
                            .iter()
                            .find(|o| {
                                o.kind
                                    .as_deref()
                                    .map(|k| k.contains("allow"))
                                    .unwrap_or(false)
                            })
                            .or_else(|| parsed.options.first())
                            .map(|o| o.option_id.clone());
                        if let Some(opt_id) = option_id {
                            return Ok(serde_json::json!({
                                "outcome": {
                                    "outcome": "selected",
                                    "optionId": opt_id
                                }
                            }));
                        }
                    }

                    if let Some(reject_id) = pick_reject_option_id(&parsed.options) {
                        return Ok(serde_json::json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": reject_id
                            }
                        }));
                    }
                    Ok(serde_json::json!({
                        "outcome": {
                            "outcome": "cancelled"
                        }
                    }))
                } else {
                    Err((-32601, format!("Method not supported: {}", method)))
                }
            })
        });

    let acp_session_id = new_res.session_id.clone();
    let prompt_res = tokio::time::timeout(
        timeout,
        client.prompt_streaming_with_handlers(
            new_res.session_id,
            prompt,
            move |update| {
                match &update {
                    SessionUpdate::TextDelta { delta } => {
                        if let Ok(mut guard) = reply_buf_cb.lock() {
                            guard.push_str(delta);
                        }
                    }
                    SessionUpdate::Usage { usage } => {
                        if let Ok(mut guard) = usage_buf_cb.lock() {
                            *guard = Some(usage.clone());
                        }
                    }
                    _ => {}
                }
                on_update(&update);
            },
            Some(on_server_request),
            None,
        ),
    )
    .await;

    let _ = client.close().await;

    match prompt_res {
        Ok(Ok(res)) => {
            let output_text = reply_buf.lock().map(|g| g.clone()).unwrap_or_default();
            let usage = usage_buf.lock().map(|g| g.clone()).unwrap_or(None);
            let permission_decisions = decisions_buf.lock().map(|g| g.clone()).unwrap_or_default();
            Ok(HeadlessPromptResult {
                agent_id: agent.id.clone(),
                agent_name: agent.name.clone(),
                acp_session_id,
                output_text,
                stop_reason: res.stop_reason,
                permission_decisions,
                usage,
            })
        }
        Ok(Err(e)) => Err(format!("{}{}", e, format_stderr_suffix())),
        Err(_) => Err(format!(
            "Timed out waiting for agent response after {}s{}",
            timeout.as_secs(),
            format_stderr_suffix()
        )),
    }
}
