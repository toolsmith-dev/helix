use std::sync::Arc;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use helix_core::acp::protocol::{AcpListedSession, AvailableCommand, SessionConfigOption};
use helix_core::db::Db;
use helix_core::events::{EventHub, EventSink, FanoutEventSink};
use helix_core::models::{
    AgentConnection, Message, PermissionRule, Project, Session, Skill,
};
use helix_core::service;

pub use helix_core::service::{
    build_context, extract_working_dir, parse_default_config_options, pick_allow_option_id,
    shorten_session_title, AcpSessionManager,
};

pub struct TauriEventSink(pub AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: Value) {
        let _ = self.0.emit(event, payload);
    }
}

pub fn build_shared_event_sink(app: AppHandle, event_hub: Arc<EventHub>) -> Arc<dyn EventSink> {
    Arc::new(FanoutEventSink::new(vec![
        Arc::new(TauriEventSink(app)),
        event_hub,
    ]))
}

fn sink_for(app: &AppHandle) -> Arc<dyn EventSink> {
    if let Some(shared) = app.try_state::<Arc<dyn EventSink>>() {
        return shared.inner().clone();
    }
    Arc::new(TauriEventSink(app.clone()))
}

#[tauri::command]
pub fn open_file_link(app: AppHandle, path: String) -> Result<(), String> {
    let clean = service::strip_windows_verbatim_prefix(std::path::Path::new(&path));
    app.opener()
        .reveal_item_in_dir(&clean)
        .map_err(|e| e.to_string())
}

// Keep the original greet command for a quick health check.
#[tauri::command]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

// Projects
#[tauri::command]
pub async fn create_project(
    db: State<'_, Db>,
    name: String,
    description: String,
    instructions: String,
    working_dir: String,
    default_agent_connection_id: Option<String>,
    default_config_options: Option<String>,
    permission_policy: Option<String>,
) -> Result<Project, String> {
    service::create_project(
        &db,
        name,
        description,
        instructions,
        working_dir,
        default_agent_connection_id,
        default_config_options,
        permission_policy,
    )
    .await
}

#[tauri::command]
pub async fn list_projects(db: State<'_, Db>) -> Result<Vec<Project>, String> {
    service::list_projects(&db).await
}

#[tauri::command]
pub async fn get_project(db: State<'_, Db>, id: String) -> Result<Project, String> {
    service::get_project(&db, id).await
}

#[tauri::command]
pub async fn update_project(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    name: String,
    description: String,
    instructions: String,
    working_dir: String,
    default_agent_connection_id: Option<String>,
    default_config_options: Option<String>,
    permission_policy: Option<String>,
) -> Result<Project, String> {
    service::update_project(
        &db,
        &acp_manager,
        id,
        name,
        description,
        instructions,
        working_dir,
        default_agent_connection_id,
        default_config_options,
        permission_policy,
    )
    .await
}

#[tauri::command]
pub async fn delete_project(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_project(&db, &acp_manager, id).await
}

// Skills
#[tauri::command]
pub async fn create_skill(
    db: State<'_, Db>,
    project_id: String,
    name: String,
    content: String,
) -> Result<Skill, String> {
    service::create_skill(&db, project_id, name, content).await
}

#[tauri::command]
pub async fn list_skills_for_project(
    db: State<'_, Db>,
    project_id: String,
) -> Result<Vec<Skill>, String> {
    service::list_skills_for_project(&db, project_id).await
}

#[tauri::command]
pub async fn update_skill(
    db: State<'_, Db>,
    id: String,
    name: String,
    content: String,
) -> Result<Skill, String> {
    service::update_skill(&db, id, name, content).await
}

#[tauri::command]
pub async fn delete_skill(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_skill(&db, id).await
}

// Agent Skills (agentskills.io)
#[tauri::command]
pub async fn list_agent_skills(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::skills::AgentSkill>, String> {
    service::list_agent_skills(&db, project_id).await
}

#[tauri::command]
pub async fn get_agent_skill(
    db: State<'_, Db>,
    skill_key: String,
    project_id: Option<String>,
) -> Result<helix_core::skills::AgentSkill, String> {
    service::get_agent_skill(&db, skill_key, project_id).await
}

#[tauri::command]
pub async fn save_agent_skill(
    db: State<'_, Db>,
    input: helix_core::skills::SaveAgentSkillInput,
) -> Result<helix_core::skills::AgentSkill, String> {
    service::save_agent_skill(&db, input).await
}

#[tauri::command]
pub async fn delete_agent_skill(
    db: State<'_, Db>,
    scope: helix_core::skills::SkillScope,
    name: String,
    project_id: Option<String>,
) -> Result<(), String> {
    service::delete_agent_skill(&db, scope, name, project_id).await
}

#[tauri::command]
pub async fn set_agent_skill_enabled(
    db: State<'_, Db>,
    skill_key: String,
    enabled: bool,
    project_id: Option<String>,
) -> Result<(), String> {
    service::set_agent_skill_enabled(&db, skill_key, enabled, project_id).await
}

#[tauri::command]
pub async fn get_agent_skills_catalog_injection_enabled(db: State<'_, Db>) -> Result<bool, String> {
    Ok(service::get_agent_skills_catalog_injection_enabled(&db).await)
}

#[tauri::command]
pub async fn set_agent_skills_catalog_injection_enabled(
    db: State<'_, Db>,
    enabled: bool,
) -> Result<(), String> {
    service::set_agent_skills_catalog_injection_enabled(&db, enabled).await
}

// Sessions
#[tauri::command]
pub async fn create_session(
    db: State<'_, Db>,
    project_id: Option<String>,
    title: String,
    agent_connection_id: Option<String>,
) -> Result<Session, String> {
    service::create_session(&db, project_id, title, agent_connection_id).await
}

#[tauri::command]
pub async fn list_sessions_for_project(
    db: State<'_, Db>,
    project_id: String,
) -> Result<Vec<Session>, String> {
    service::list_sessions_for_project(&db, project_id).await
}

#[tauri::command]
pub async fn list_standalone_sessions(db: State<'_, Db>) -> Result<Vec<Session>, String> {
    service::list_standalone_sessions(&db).await
}

#[tauri::command]
pub async fn get_session(db: State<'_, Db>, id: String) -> Result<Session, String> {
    service::get_session(&db, id).await
}

#[tauri::command]
pub async fn update_session_title(
    db: State<'_, Db>,
    id: String,
    title: String,
) -> Result<Session, String> {
    service::update_session_title(&db, id, title).await
}

#[tauri::command]
pub async fn update_session_agent(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    agent_connection_id: Option<String>,
) -> Result<Session, String> {
    service::update_session_agent(&db, &acp_manager, id, agent_connection_id).await
}

#[tauri::command]
pub async fn update_session_project(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    project_id: Option<String>,
    apply_project_default_agent: Option<bool>,
) -> Result<Session, String> {
    service::update_session_project(
        &db,
        &acp_manager,
        id,
        project_id,
        apply_project_default_agent.unwrap_or(true),
    )
    .await
}

#[tauri::command]
pub async fn delete_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_session(&db, &acp_manager, id).await
}

// Messages
#[tauri::command]
pub async fn create_message(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    role: String,
    content: String,
    attachments: Option<Vec<service::PromptAttachment>>,
) -> Result<Message, String> {
    service::create_message_with_store(&db, &acp, session_id, role, content, attachments).await
}

#[tauri::command]
pub async fn upload_attachment(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
    data: String,
    mime_type: String,
    name: Option<String>,
    kind: Option<String>,
) -> Result<service::PromptAttachment, String> {
    service::upload_attachment_base64(&db, &acp, session_id, data, mime_type, name, kind).await
}

#[tauri::command]
pub async fn upload_attachment_bytes(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
    bytes: Vec<u8>,
    mime_type: String,
    name: Option<String>,
    kind: Option<String>,
) -> Result<service::PromptAttachment, String> {
    service::upload_attachment_bytes(&db, &acp, session_id, &bytes, mime_type, name, kind).await
}

#[tauri::command]
pub async fn get_attachment_data(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    attachment_id: String,
    variant: Option<String>,
) -> Result<helix_core::attachments::AttachmentDataResponse, String> {
    service::get_attachment_data(&db, &acp, attachment_id, variant).await
}

#[tauri::command]
pub async fn get_attachment_storage_stats(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::attachments::AttachmentStorageStats, String> {
    service::get_attachment_storage_stats(&db, &acp).await
}

#[tauri::command]
pub async fn cleanup_attachments(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    max_age_days: Option<u32>,
) -> Result<helix_core::attachments::AttachmentCleanupStats, String> {
    service::cleanup_attachments(&db, &acp, max_age_days).await
}

// Storage & retention
#[tauri::command]
pub async fn get_storage_stats(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::storage::StorageStats, String> {
    service::get_storage_stats(&db, &acp).await
}

#[tauri::command]
pub async fn preview_storage_cleanup(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    request: helix_core::storage::StorageCleanupRequest,
) -> Result<helix_core::storage::StorageCleanupPreview, String> {
    service::preview_storage_cleanup(&db, &acp, request).await
}

#[tauri::command]
pub async fn run_storage_cleanup(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    request: helix_core::storage::StorageCleanupRequest,
) -> Result<helix_core::storage::StorageCleanupResult, String> {
    service::execute_storage_cleanup(&db, &acp, request).await
}

#[tauri::command]
pub async fn compact_database(
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::storage::StorageCleanupResult, String> {
    service::execute_storage_cleanup(
        &db,
        &acp,
        helix_core::storage::StorageCleanupRequest {
            operation: helix_core::storage::StorageCleanupOperation::CompactDatabase,
            older_than_days: None,
            session_id: None,
            project_id: None,
        },
    )
    .await
}

#[tauri::command]
pub async fn get_storage_retention_config(
    db: State<'_, Db>,
) -> Result<helix_core::storage::AutoRetentionConfig, String> {
    Ok(service::get_storage_retention_config(&db).await)
}

#[tauri::command]
pub async fn update_storage_retention_config(
    db: State<'_, Db>,
    enabled: bool,
    retention_days: u32,
) -> Result<helix_core::storage::AutoRetentionConfig, String> {
    service::update_storage_retention_config(&db, enabled, retention_days).await
}

#[tauri::command]
pub async fn list_messages_for_session(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<Message>, String> {
    service::list_messages_for_session(&db, session_id).await
}

#[tauri::command]
pub async fn delete_message(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_message(&db, &acp_manager, id).await
}

// Agent connections
#[tauri::command]
pub async fn create_agent_connection(
    db: State<'_, Db>,
    name: String,
    transport: String,
    config: String,
    default_config_options: Option<String>,
) -> Result<AgentConnection, String> {
    service::create_agent_connection(&db, name, transport, config, default_config_options).await
}

#[tauri::command]
pub async fn list_agent_connections(db: State<'_, Db>) -> Result<Vec<AgentConnection>, String> {
    service::list_agent_connections(&db).await
}

#[tauri::command]
pub async fn get_agent_connection(
    db: State<'_, Db>,
    id: String,
) -> Result<AgentConnection, String> {
    service::get_agent_connection(&db, id).await
}

#[tauri::command]
pub async fn update_agent_connection(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    name: String,
    transport: String,
    config: String,
    default_config_options: Option<String>,
) -> Result<AgentConnection, String> {
    service::update_agent_connection(
        &db,
        &acp_manager,
        id,
        name,
        transport,
        config,
        default_config_options,
    )
    .await
}

#[tauri::command]
pub async fn delete_agent_connection(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_agent_connection(&db, &acp_manager, id).await
}

#[tauri::command]
pub async fn set_default_agent_connection(
    db: State<'_, Db>,
    id: String,
) -> Result<AgentConnection, String> {
    service::set_default_agent_connection(&db, id).await
}

#[tauri::command]
pub async fn detect_agent_executable(preset_id: String) -> Result<Option<String>, String> {
    Ok(service::detect_agent_executable(&preset_id))
}

#[tauri::command]
pub async fn detect_installed_agents(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::acp::discovery::DetectedAcpAgent>, String> {
    service::detect_installed_agents(&db).await
}

#[tauri::command]
pub async fn bulk_create_agent_connections(
    db: State<'_, Db>,
    agents: Vec<helix_core::acp::discovery::BulkAgentSpec>,
) -> Result<Vec<AgentConnection>, String> {
    service::bulk_create_agent_connections(&db, agents).await
}

#[tauri::command]
pub async fn list_agent_auth_methods(
    db: State<'_, Db>,
    agent_connection_id: String,
) -> Result<Vec<helix_core::acp::auth_flow::AgentAuthMethodInfo>, String> {
    service::list_agent_auth_methods(&db, agent_connection_id).await
}

#[tauri::command]
pub async fn start_agent_auth(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
    method_id: String,
    client_mode: Option<String>,
) -> Result<helix_core::acp::auth_flow::AgentAuthStateEvent, String> {
    service::start_agent_auth(
        &db,
        &acp_manager,
        agent_connection_id,
        method_id,
        client_mode.unwrap_or_else(|| "local".to_string()),
        sink_for(&app),
    )
    .await
}

#[tauri::command]
pub async fn submit_agent_auth_response(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    flow_id: String,
    payload: helix_core::acp::auth_flow::AuthSubmitPayload,
) -> Result<(), String> {
    service::submit_agent_auth_response(&acp_manager, flow_id, payload).await
}

#[tauri::command]
pub async fn cancel_agent_auth(
    app: AppHandle,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    flow_id: String,
) -> Result<(), String> {
    service::cancel_agent_auth(&acp_manager, flow_id, sink_for(&app)).await
}

#[tauri::command]
pub async fn test_agent_connection(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
) -> Result<service::AgentTestResult, String> {
    service::test_agent_connection(&db, &acp_manager, agent_connection_id).await
}

#[tauri::command]
pub async fn check_session_agent_auth(
    db: State<'_, Db>,
    session_id: String,
) -> Result<bool, String> {
    service::check_session_agent_auth(&db, session_id).await
}

#[tauri::command]
pub async fn session_supports_images(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<bool, String> {
    service::session_supports_images(&acp_manager, session_id).await
}

#[tauri::command]
pub async fn list_session_available_commands(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<AvailableCommand>, String> {
    service::list_session_available_commands(&acp_manager, session_id).await
}

#[tauri::command]
pub async fn list_agent_acp_sessions(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<AcpListedSession>, String> {
    service::list_agent_acp_sessions(Some(sink_for(&app)), &db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn import_acp_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
    agent_connection_id: String,
    acp_session_id: String,
    title: Option<String>,
    cwd: Option<String>,
) -> Result<Session, String> {
    service::import_acp_session(
        &db,
        &acp_manager,
        project_id,
        agent_connection_id,
        acp_session_id,
        title,
        cwd,
    )
    .await
}

#[tauri::command]
pub async fn read_subagent_activity(
    conversation_id: String,
) -> Result<service::SubagentActivitySnapshot, String> {
    service::read_subagent_activity(conversation_id).await
}

#[tauri::command]
pub async fn read_swarm_members(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    root_session_id: String,
) -> Result<Vec<service::SwarmMemberSnapshot>, String> {
    service::read_swarm_members_for_session_with_acp(&db, &acp_manager, root_session_id).await
}

#[tauri::command]
pub async fn create_session_worktree(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    service::create_session_worktree(&db, &acp_manager, session_id, branch_name).await
}

#[tauri::command]
pub async fn commit_session_changes(
    db: State<'_, Db>,
    session_id: String,
    message: String,
) -> Result<String, String> {
    service::commit_session_changes(&db, session_id, message).await
}

// Memory
#[tauri::command]
pub async fn get_memory_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::memory::MemoryConfigView, String> {
    Ok(service::get_memory_config(&db, &acp_manager.secret_store).await)
}

#[tauri::command]
pub async fn update_memory_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    config: helix_core::memory::MemoryConfigUpdate,
) -> Result<helix_core::memory::MemoryConfigView, String> {
    service::update_memory_config(&db, &acp_manager.secret_store, config).await
}

#[tauri::command]
pub async fn test_memory_connection(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::memory::MemoryHealth, String> {
    Ok(service::test_memory_connection(&db, &acp_manager.secret_store).await)
}

#[tauri::command]
pub async fn list_hindsight_banks(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<helix_core::memory::HindsightBank>, String> {
    service::list_hindsight_banks(&db, &acp_manager.secret_store, base_url, api_key).await
}

#[tauri::command]
pub async fn ensure_hindsight_bank(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    base_url: Option<String>,
    api_key: Option<String>,
    bank_id: String,
) -> Result<helix_core::memory::HindsightBank, String> {
    service::ensure_hindsight_bank(&db, &acp_manager.secret_store, base_url, api_key, bank_id).await
}

#[tauri::command]
pub async fn get_memory_context(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
) -> Result<helix_core::memory::MemoryContext, String> {
    service::get_memory_context(&db, &acp_manager.secret_store, scope).await
}

#[tauri::command]
pub async fn get_agent_memory_status(
    db: State<'_, Db>,
    agent_connection_id: String,
) -> Result<helix_core::memory::agents::AgentMemoryStatus, String> {
    service::get_agent_memory_status(&db, agent_connection_id).await
}

#[tauri::command]
pub async fn get_usage_report(
    db: State<'_, Db>,
    timeframe: Option<String>,
) -> Result<service::UsageReport, String> {
    service::get_usage_report(&db, timeframe.unwrap_or_else(|| "7d".to_string())).await
}

#[tauri::command]
pub async fn get_session_stats(
    db: State<'_, Db>,
    session_id: String,
) -> Result<service::SessionStatsSnapshot, String> {
    service::get_session_stats(&db, session_id).await
}

#[tauri::command]
pub async fn list_memories(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<helix_core::memory::MemoryItem>, String> {
    service::list_memories(&db, &acp_manager.secret_store, scope, query, limit).await
}

#[tauri::command]
pub async fn retain_memory(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    content: String,
    tags: Vec<String>,
    source: Option<String>,
    pinned: Option<bool>,
) -> Result<helix_core::memory::MemoryItem, String> {
    service::retain_memory(
        &db,
        &acp_manager.secret_store,
        scope,
        content,
        tags,
        source,
        pinned,
    )
    .await
}

#[tauri::command]
pub async fn recall_memories(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<helix_core::memory::MemoryItem>, String> {
    service::recall_memories(&db, &acp_manager.secret_store, scope, query, limit).await
}

#[tauri::command]
pub async fn reflect_memories(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    query: String,
) -> Result<helix_core::memory::MemoryReflectResult, String> {
    service::reflect_memories(&db, &acp_manager.secret_store, scope, query).await
}

#[tauri::command]
pub async fn set_memory_pinned(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    id: String,
    pinned: bool,
) -> Result<helix_core::memory::MemoryItem, String> {
    service::set_memory_pinned(&db, &acp_manager.secret_store, scope, id, pinned).await
}

#[tauri::command]
pub async fn forget_memory(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
    id: String,
) -> Result<(), String> {
    service::forget_memory(&db, &acp_manager.secret_store, scope, id).await
}

#[tauri::command]
pub async fn clear_memories(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    scope: helix_core::memory::MemoryScope,
) -> Result<usize, String> {
    service::clear_memories(&db, &acp_manager.secret_store, scope).await
}

#[tauri::command]
pub async fn create_mcp_server(
    db: State<'_, Db>,
    name: String,
    transport: String,
    config: String,
    enabled_by_default: bool,
) -> Result<helix_core::models::McpServer, String> {
    service::create_mcp_server(&db, name, transport, config, enabled_by_default).await
}

#[tauri::command]
pub async fn list_mcp_servers(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::McpServer>, String> {
    service::list_mcp_servers(&db).await
}

#[tauri::command]
pub async fn update_mcp_server(
    db: State<'_, Db>,
    id: String,
    name: String,
    transport: String,
    config: String,
    enabled_by_default: bool,
) -> Result<helix_core::models::McpServer, String> {
    service::update_mcp_server(&db, id, name, transport, config, enabled_by_default).await
}

#[tauri::command]
pub async fn delete_mcp_server(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_mcp_server(&db, id).await
}

#[tauri::command]
pub async fn list_secrets(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::models::SecretSummary>, String> {
    service::list_secrets(&db, &acp_manager.secret_store).await
}

#[tauri::command]
pub async fn create_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    name: String,
    value: String,
    description: Option<String>,
) -> Result<helix_core::models::SecretMetadata, String> {
    service::create_secret(&db, &acp_manager.secret_store, name, value, description).await
}

#[tauri::command]
pub async fn upsert_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    name: String,
    value: String,
    description: Option<String>,
) -> Result<helix_core::models::SecretMetadata, String> {
    service::upsert_secret(&db, &acp_manager.secret_store, name, value, description).await
}

#[tauri::command]
pub async fn update_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    name: Option<String>,
    value: Option<String>,
    description: Option<String>,
) -> Result<helix_core::models::SecretMetadata, String> {
    service::update_secret(&db, &acp_manager.secret_store, id, name, value, description).await
}

#[tauri::command]
pub async fn delete_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_secret(&db, &acp_manager.secret_store, id).await
}

#[tauri::command]
pub async fn get_secret_store_info(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::models::SecretStoreInfo, String> {
    Ok(service::get_secret_store_info(&acp_manager.secret_store))
}

#[tauri::command]
pub async fn get_secrets_access_config(
    db: State<'_, Db>,
) -> Result<helix_core::models::SecretsAccessConfig, String> {
    Ok(service::get_secrets_access_config(&db).await)
}

#[tauri::command]
pub async fn save_secrets_access_config(
    db: State<'_, Db>,
    config: helix_core::models::SecretsAccessConfig,
) -> Result<helix_core::models::SecretsAccessConfig, String> {
    service::save_secrets_access_config(&db, config).await
}

#[tauri::command]
pub async fn update_project_mcp_servers(
    db: State<'_, Db>,
    project_id: String,
    server_ids: Vec<String>,
) -> Result<helix_core::models::Project, String> {
    service::update_project_mcp_servers(&db, project_id, server_ids).await
}

#[tauri::command]
pub async fn update_project_memory(
    db: State<'_, Db>,
    project_id: String,
    memory_provider: Option<String>,
    memory_bank_id: Option<String>,
) -> Result<helix_core::models::Project, String> {
    service::update_project_memory(&db, project_id, memory_provider, memory_bank_id).await
}

#[tauri::command]
pub async fn update_project_secrets_access(
    db: State<'_, Db>,
    project_id: String,
    secrets_access_mode: Option<String>,
) -> Result<helix_core::models::Project, String> {
    service::update_project_secrets_access(&db, project_id, secrets_access_mode).await
}

#[tauri::command]
pub async fn update_session_mcp_servers(
    db: State<'_, Db>,
    session_id: String,
    server_ids: Option<Vec<String>>,
) -> Result<helix_core::models::Session, String> {
    service::update_session_mcp_servers(&db, session_id, server_ids).await
}

#[tauri::command]
pub async fn get_quick_chat_permission_policy(db: State<'_, Db>) -> Result<String, String> {
    Ok(service::get_quick_chat_permission_policy(&db).await)
}

#[tauri::command]
pub async fn update_quick_chat_permission_policy(
    db: State<'_, Db>,
    policy: String,
) -> Result<String, String> {
    service::update_quick_chat_permission_policy(&db, policy).await
}

// Terminal / Shell
#[tauri::command]
pub async fn get_terminal_config(
    db: State<'_, Db>,
) -> Result<helix_core::terminal::TerminalConfig, String> {
    Ok(service::get_terminal_config(&db).await)
}

#[tauri::command]
pub async fn update_terminal_config(
    db: State<'_, Db>,
    config: helix_core::terminal::TerminalConfig,
) -> Result<helix_core::terminal::TerminalConfig, String> {
    service::update_terminal_config(&db, config).await
}

#[tauri::command]
pub fn list_available_shells() -> Vec<helix_core::terminal::DetectedShell> {
    service::list_available_shells()
}

// Browser
#[tauri::command]
pub async fn get_browser_config(
    db: State<'_, Db>,
) -> Result<helix_core::browser::BrowserConfig, String> {
    Ok(service::get_browser_config(&db).await)
}

#[tauri::command]
pub async fn update_browser_config(
    db: State<'_, Db>,
    config: helix_core::browser::BrowserConfig,
) -> Result<helix_core::browser::BrowserConfig, String> {
    service::update_browser_config(&db, config).await
}

// App Shell Control
#[tauri::command]
pub async fn get_app_control_config(
    db: State<'_, Db>,
) -> Result<helix_core::app_control::AppControlConfig, String> {
    Ok(service::get_app_control_config(&db).await)
}

#[tauri::command]
pub async fn update_app_control_config(
    db: State<'_, Db>,
    config: helix_core::app_control::AppControlConfig,
) -> Result<helix_core::app_control::AppControlConfig, String> {
    service::update_app_control_config(&db, config).await
}

// Custom Themes
#[tauri::command]
pub async fn get_custom_themes(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::theme_ai::CustomThemeRecord>, String> {
    Ok(service::get_custom_themes(&db).await)
}

#[tauri::command]
pub async fn save_custom_themes(
    db: State<'_, Db>,
    themes: Vec<helix_core::theme_ai::CustomThemeRecord>,
) -> Result<Vec<helix_core::theme_ai::CustomThemeRecord>, String> {
    service::save_custom_themes(&db, themes).await
}

#[tauri::command]
pub async fn generate_custom_theme(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::theme_ai::GenerateCustomThemeInput,
) -> Result<helix_core::theme_ai::GeneratedCustomTheme, String> {
    service::generate_custom_theme(&db, &acp_manager.secret_store, input).await
}

#[tauri::command]
pub async fn respond_app_control(
    acp: State<'_, Arc<AcpSessionManager>>,
    request_id: String,
    ok: bool,
    result: Option<serde_json::Value>,
    error_code: Option<String>,
    error_message: Option<String>,
) -> Result<(), String> {
    service::respond_app_control(&acp, request_id, ok, result, error_code, error_message).await
}

#[tauri::command]
pub fn detect_browser_executable() -> Option<String> {
    service::detect_browser_executable()
}

#[tauri::command]
pub async fn browser_get_state(
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    Ok(service::browser_get_state(&acp, session_id).await)
}

#[tauri::command]
pub async fn browser_open(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    url: String,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_open(&db, &acp, &sink, url, session_id).await
}

#[tauri::command]
pub async fn browser_back(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_back(&db, &acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_forward(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_forward(&db, &acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_reload(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_reload(&db, &acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_screenshot(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_screenshot(&db, &acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_scroll(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    direction: String,
    amount: i64,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_scroll(&db, &acp, &sink, direction, amount, session_id).await
}

#[tauri::command]
pub async fn browser_click_at(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    x_ratio: f64,
    y_ratio: f64,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_click_at(&db, &acp, &sink, x_ratio, y_ratio, session_id).await
}

#[tauri::command]
pub async fn browser_send_key(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    key: String,
    text: Option<String>,
    session_id: Option<String>,
) -> Result<helix_core::browser::BrowserState, String> {
    let sink = sink_for(&app);
    service::browser_send_key(&db, &acp, &sink, key, text, session_id).await
}

#[tauri::command]
pub async fn browser_manual_login(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    url: Option<String>,
    session_id: Option<String>,
) -> Result<String, String> {
    let sink = sink_for(&app);
    service::browser_manual_login(&db, &acp, &sink, url, session_id).await
}

#[tauri::command]
pub async fn browser_close(
    app: tauri::AppHandle,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<(), String> {
    let sink = sink_for(&app);
    service::browser_close(&acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_pick_element(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let sink = sink_for(&app);
    service::browser_pick_element(&db, &acp, &sink, session_id).await
}

#[tauri::command]
pub async fn browser_popout_window(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri::Manager;
    let trimmed = url.trim();
    let target = if trimmed.is_empty() {
        "about:blank"
    } else {
        trimmed
    };
    let parsed = tauri::Url::parse(target).map_err(|e| format!("Invalid URL: {}", e))?;
    if let Some(win) = app.get_webview_window("helix-browser-popout") {
        let _ = win.navigate(parsed);
        let _ = win.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(
        &app,
        "helix-browser-popout",
        tauri::WebviewUrl::External(parsed),
    )
    .title("Helix Browser")
    .inner_size(1100.0, 760.0)
    .build()
    .map_err(|e| format!("Failed to open browser window: {}", e))?;
    Ok(())
}

pub fn native_browser_webview_label(session_id: &str) -> String {
    let sanitized: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(40)
        .collect();
    let suffix = if sanitized.is_empty() {
        "default"
    } else {
        sanitized.as_str()
    };
    format!("helix-browser-{}", suffix)
}

pub fn parse_native_browser_url(url: &str) -> Result<tauri::Url, String> {
    let trimmed = url.trim();
    let target = if trimmed.is_empty() {
        "about:blank".to_string()
    } else {
        helix_core::browser::normalize_browser_url(trimmed)
    };
    let parsed = tauri::Url::parse(&target).map_err(|e| format!("Invalid URL: {}", e))?;
    let scheme = parsed.scheme();
    if scheme == "file" {
        if let Some(host) = parsed.host_str() {
            if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                return Err("Remote file:// hosts are not allowed".to_string());
            }
        }
        if parsed.path().trim_start_matches('/').is_empty() {
            return Err("file:// URL is missing a path".to_string());
        }
        return Ok(parsed);
    }
    if scheme != "http" && scheme != "https" && target != "about:blank" {
        return Err("Only http://, https://, and file:// URLs are allowed".to_string());
    }
    Ok(parsed)
}

const ALLOWED_EXTERNAL_BROWSER_FILE_EXTENSIONS: &[&str] = &[
    "html", "htm", "xhtml", "svg", "pdf", "txt", "md", "xml", "json", "png", "jpg", "jpeg",
    "gif", "webp",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalBrowserTarget {
    Url(String),
    FilePath(std::path::PathBuf),
}

pub fn resolve_external_browser_target(url: &str) -> Result<ExternalBrowserTarget, String> {
    let parsed = parse_native_browser_url(url)?;
    if parsed.as_str() == "about:blank" {
        return Err("URL cannot be empty".to_string());
    }
    if parsed.scheme() == "file" {
        if let Some(host) = parsed.host_str() {
            if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                return Err("Remote file:// hosts are not allowed".to_string());
            }
        }
        let path = parsed
            .to_file_path()
            .map_err(|_| "Invalid file:// URL path".to_string())?;
        let clean = service::strip_windows_verbatim_prefix(&path);
        let clean_path = std::path::PathBuf::from(clean);
        let ext = clean_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_EXTERNAL_BROWSER_FILE_EXTENSIONS.contains(&ext.as_str()) {
            return Err(format!(
                "File type '{}' cannot be opened in the external browser",
                if ext.is_empty() {
                    "<none>".to_string()
                } else {
                    format!(".{}", ext)
                }
            ));
        }
        return Ok(ExternalBrowserTarget::FilePath(clean_path));
    }
    Ok(ExternalBrowserTarget::Url(parsed.as_str().to_string()))
}

#[tauri::command]
pub fn open_external_browser_url(app: AppHandle, url: String) -> Result<(), String> {
    match resolve_external_browser_target(&url)? {
        ExternalBrowserTarget::Url(target) => app
            .opener()
            .open_url(target, None::<&str>)
            .map_err(|e| e.to_string()),
        ExternalBrowserTarget::FilePath(path) => app
            .opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|e| e.to_string()),
    }
}

#[tauri::command]
pub async fn native_browser_open(
    app: tauri::AppHandle,
    session_id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager, Rect};

    let parsed = parse_native_browser_url(&url)?;

    let label = native_browser_webview_label(&session_id);
    let safe_w = width.max(1.0);
    let safe_h = height.max(1.0);

    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.set_bounds(Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(safe_w, safe_h).into(),
        });
        let _ = webview.show();
        webview
            .navigate(parsed)
            .map_err(|e| format!("Failed to navigate browser webview: {}", e))?;
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let nav_sink = sink_for(&app);
    let nav_session_id = session_id.clone();

    let builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
        .on_navigation(move |nav_url| {
            nav_sink.emit(
                "native-browser-navigated",
                serde_json::json!({
                    "sessionId": nav_session_id,
                    "url": nav_url.as_str(),
                }),
            );
            true
        });

    window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(safe_w, safe_h),
        )
        .map_err(|e| format!("Failed to create native browser webview: {}", e))?;

    Ok(())
}

#[tauri::command]
pub async fn native_browser_set_bounds(
    app: tauri::AppHandle,
    session_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager, Rect};

    let label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&label) {
        if !visible || width < 2.0 || height < 2.0 {
            let _ = webview.hide();
        } else {
            let _ = webview.set_bounds(Rect {
                position: LogicalPosition::new(x, y).into(),
                size: LogicalSize::new(width, height).into(),
            });
            let _ = webview.show();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn native_browser_hide(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), String> {
    use tauri::Manager;

    let label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.hide();
    }
    Ok(())
}

#[tauri::command]
pub async fn native_browser_get_url(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<Option<String>, String> {
    use tauri::Manager;

    let label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&label) {
        let url = webview.url().map(|u| u.to_string()).unwrap_or_default();
        return Ok(Some(url));
    }
    Ok(None)
}

#[tauri::command]
pub async fn native_browser_nav(
    app: tauri::AppHandle,
    session_id: String,
    action: String,
) -> Result<(), String> {
    use tauri::Manager;

    let label = native_browser_webview_label(&session_id);
    let webview = app
        .get_webview(&label)
        .ok_or_else(|| "Browser webview is not open".to_string())?;
    let script = match action.as_str() {
        "back" => "window.history.back()",
        "forward" => "window.history.forward()",
        "reload" => "window.location.reload()",
        other => return Err(format!("Unsupported browser nav action: {}", other)),
    };
    webview
        .eval(script)
        .map_err(|e| format!("Failed to run browser navigation: {}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn native_browser_close(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), String> {
    use tauri::Manager;

    let label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.close();
    }
    Ok(())
}

#[tauri::command]
pub async fn pick_executable_file() -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("Select ACP Agent Executable");
    #[cfg(target_os = "windows")]
    {
        dialog = dialog.add_filter("Executables", &["exe", "cmd", "bat", "ps1"]);
    }
    Ok(dialog
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn pick_directory(initial_dir: Option<String>) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("Select Project Working Directory");
    if let Some(dir) = initial_dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        if std::path::Path::new(dir).is_dir() {
            dialog = dialog.set_directory(dir);
        }
    }
    Ok(dialog
        .pick_folder()
        .await
        .map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn list_filesystem_entries(
    path: Option<String>,
    include_files: Option<bool>,
    show_hidden: Option<bool>,
) -> Result<helix_core::filesystem::FilesystemListResponse, String> {
    let include_files = include_files.unwrap_or(false);
    let show_hidden = show_hidden.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        helix_core::filesystem::list_filesystem_entries(path, include_files, show_hidden)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_directory(
    parent_path: String,
    name: String,
) -> Result<helix_core::filesystem::FilesystemEntry, String> {
    tokio::task::spawn_blocking(move || {
        helix_core::filesystem::create_directory(parent_path, name)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ACP & permissions
#[tauri::command]
pub async fn probe_agent_config_options(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<Vec<SessionConfigOption>, String> {
    service::probe_agent_config_options(&db, &acp_manager, agent_connection_id, working_dir).await
}

#[tauri::command]
pub async fn check_agent_supports_mcp_http(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<bool, String> {
    service::check_agent_supports_mcp_http(&db, &acp_manager, agent_connection_id, working_dir)
        .await
}

#[tauri::command]
pub async fn connect_acp_session(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<SessionConfigOption>, String> {
    let sink = Some(sink_for(&app));
    helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
        &db,
        sink.as_ref(),
        &acp_manager,
        &session_id,
    )
    .await;
    service::connect_acp_session(sink, &db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn set_session_config_option(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<Vec<SessionConfigOption>, String> {
    service::set_session_config_option(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        config_id,
        value,
    )
    .await
}

#[tauri::command]
pub async fn generate_session_handoff_summary(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<String, String> {
    service::generate_session_handoff_summary(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn switch_session_context(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    target_agent_connection_id: Option<String>,
    target_model_config_id: Option<String>,
    target_model_value: Option<String>,
    mode: helix_core::models::ContextTransferMode,
    summary_override: Option<String>,
) -> Result<service::SwitchSessionContextResult, String> {
    service::switch_session_context(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        target_agent_connection_id,
        target_model_config_id,
        target_model_value,
        mode,
        summary_override,
    )
    .await
}

#[tauri::command]
pub async fn list_permission_rules(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<PermissionRule>, String> {
    service::list_permission_rules(&db, project_id).await
}

#[tauri::command]
pub async fn list_secret_permission_rules(
    db: State<'_, Db>,
) -> Result<Vec<PermissionRule>, String> {
    service::list_secret_permission_rules(&db).await
}

#[tauri::command]
pub async fn delete_permission_rule(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_permission_rule(&db, id).await
}

#[tauri::command]
pub async fn respond_permission(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    request_id: String,
    option_id: Option<String>,
    scope: Option<String>,
) -> Result<(), String> {
    service::respond_permission(&db, &acp_manager, request_id, option_id, scope).await
}

#[tauri::command]
pub async fn cancel_prompt(
    app: AppHandle,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::cancel_prompt(Some(sink_for(&app)), &acp_manager, session_id).await
}

#[tauri::command]
pub async fn list_session_workspace_files(
    db: State<'_, Db>,
    session_id: String,
    query: Option<String>,
) -> Result<Vec<String>, String> {
    service::list_session_workspace_files(&db, session_id, query).await
}

#[tauri::command]
pub async fn read_session_workspace_file(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: String,
) -> Result<helix_core::service::WorkspaceFileContent, String> {
    service::read_session_workspace_file_with_secrets(
        &db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
    )
    .await
}

#[tauri::command]
pub async fn reveal_session_workspace_file(
    app: AppHandle,
    db: State<'_, Db>,
    session_id: String,
    path: String,
) -> Result<(), String> {
    let resolved = service::resolve_session_workspace_path(&db, session_id, path).await?;
    app.opener()
        .reveal_item_in_dir(&resolved)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_session_workspace_file_for_download(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: String,
) -> Result<service::WorkspaceFileDownload, String> {
    service::read_session_workspace_file_for_download_with_secrets(
        &db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
    )
    .await
}

#[tauri::command]
pub fn open_file_in_default_app(app: AppHandle, path: String) -> Result<(), String> {
    let clean = service::strip_windows_verbatim_prefix(std::path::Path::new(&path));
    app.opener()
        .open_path(&clean, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn download_session_workspace_file(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: String,
) -> Result<service::SavedDownloadResult, String> {
    let downloads_dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to locate Downloads folder: {}", e))?;
    service::save_session_workspace_file_to_dir_with_secrets(
        &db,
        Some(&acp_manager.secret_store),
        session_id,
        path,
        &downloads_dir,
    )
    .await
}

#[tauri::command]
pub async fn send_prompt(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    content: String,
    attachments: Option<Vec<service::PromptAttachment>>,
) -> Result<(), String> {
    let sink = Some(sink_for(&app));
    helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
        &db,
        sink.as_ref(),
        &acp_manager,
        &session_id,
    )
    .await;
    service::send_prompt(
        sink,
        &db,
        &acp_manager,
        session_id,
        content,
        attachments,
    )
    .await
}

#[tauri::command]
pub async fn get_session_live_state(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Option<service::SessionLiveState>, String> {
    Ok(service::get_session_live_state(&acp_manager, session_id).await)
}

#[tauri::command]
pub async fn list_active_sessions(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<service::ActiveSessionsSummary, String> {
    service::list_active_sessions(&db, &acp_manager).await
}

#[tauri::command]
pub async fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Ok(false)
    }
}

#[tauri::command]
pub async fn set_autostart_enabled(
    app: AppHandle,
    db: State<'_, Db>,
    enabled: bool,
) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_autostart::ManagerExt;
        let manager = app.autolaunch();
        if enabled {
            manager.enable().map_err(|e| e.to_string())?;
        } else {
            manager.disable().map_err(|e| e.to_string())?;
        }
        let _ = service::set_app_setting(&db, "autostart_initialized", "true").await;
        manager.is_enabled().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, db, enabled);
        Ok(false)
    }
}

#[tauri::command]
pub async fn get_embedded_server_status(
    server: State<'_, crate::remote_server::EmbeddedServerManager>,
) -> Result<crate::remote_server::EmbeddedServerStatus, String> {
    Ok(server.status().await)
}

#[tauri::command]
pub async fn set_embedded_server_config(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    event_hub: State<'_, Arc<EventHub>>,
    server: State<'_, crate::remote_server::EmbeddedServerManager>,
    enabled: bool,
    host: Option<String>,
    port: Option<u16>,
) -> Result<crate::remote_server::EmbeddedServerStatus, String> {
    let current = crate::remote_server::load_config(&db).await;
    let next_host = host
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .unwrap_or(current.host);
    let next_port = port.filter(|p| *p > 0).unwrap_or(current.port);
    let cfg = crate::remote_server::EmbeddedServerConfig {
        enabled,
        host: next_host,
        port: next_port,
    };
    crate::remote_server::save_config(&db, &cfg).await?;
    if cfg.enabled {
        Ok(server
            .start(
                &app,
                db.inner().clone(),
                acp_manager.inner().clone(),
                event_hub.inner().clone(),
                sink_for(&app),
                cfg,
            )
            .await)
    } else {
        Ok(server.stop(cfg).await)
    }
}

#[tauri::command]
pub async fn generate_embedded_pairing_code(
    server: State<'_, crate::remote_server::EmbeddedServerManager>,
) -> Result<crate::remote_server::EmbeddedPairingCodeInfo, String> {
    server.generate_pairing_code().await
}

#[tauri::command]
pub async fn list_embedded_paired_devices(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::PairedDevice>, String> {
    helix_core::auth::list_paired_devices(&db).await
}

#[tauri::command]
pub async fn revoke_embedded_paired_device(
    db: State<'_, Db>,
    id: String,
) -> Result<(), String> {
    helix_core::auth::revoke_paired_device(&db, &id).await
}

// ---------------------------------------------------------------------------
// Orchestrator / Agent Teamwork
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_team_presets(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::teamwork::TeamPreset>, String> {
    helix_core::teamwork::list_team_presets(&db, project_id).await
}

#[tauri::command]
pub async fn create_team_preset(
    db: State<'_, Db>,
    input: helix_core::teamwork::TeamPresetInput,
) -> Result<helix_core::teamwork::TeamPreset, String> {
    helix_core::teamwork::create_team_preset(&db, input).await
}

#[tauri::command]
pub async fn update_team_preset(
    db: State<'_, Db>,
    id: String,
    input: helix_core::teamwork::TeamPresetInput,
) -> Result<helix_core::teamwork::TeamPreset, String> {
    helix_core::teamwork::update_team_preset(&db, id, input).await
}

#[tauri::command]
pub async fn delete_team_preset(db: State<'_, Db>, id: String) -> Result<(), String> {
    helix_core::teamwork::delete_team_preset(&db, id).await
}

#[tauri::command]
pub async fn generate_team_preset(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::teamwork::GenerateTeamPresetInput,
) -> Result<helix_core::teamwork::GeneratedTeamPreset, String> {
    helix_core::teamwork::engine::generate_team_preset(&db, &acp_manager.secret_store, input).await
}

#[tauri::command]
pub async fn start_teamwork_run(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::teamwork::StartTeamworkRunInput,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::start_teamwork_run(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        input,
    )
    .await
}

#[tauri::command]
pub async fn refine_teamwork_plan(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    feedback: String,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::refine_teamwork_plan(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
        feedback,
    )
    .await
}

#[tauri::command]
pub async fn list_teamwork_runs_for_session(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<helix_core::teamwork::TeamworkRun>, String> {
    helix_core::teamwork::list_teamwork_runs_for_session(&db, session_id).await
}

#[tauri::command]
pub async fn get_teamwork_run_snapshot(
    db: State<'_, Db>,
    run_id: String,
) -> Result<helix_core::teamwork::TeamworkRunSnapshot, String> {
    helix_core::teamwork::get_teamwork_run_snapshot(&db, run_id).await
}

#[tauri::command]
pub async fn approve_teamwork_run(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::approve_teamwork_run(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
    )
    .await
}

#[tauri::command]
pub async fn resume_teamwork_run(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::resume_teamwork_run(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
    )
    .await
}

#[tauri::command]
pub async fn cancel_teamwork_run(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::cancel_teamwork_run(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
    )
    .await
}

#[tauri::command]
pub async fn upsert_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    run_id: String,
    task: helix_core::teamwork::UpsertTeamworkTaskInput,
) -> Result<Vec<helix_core::teamwork::TeamworkTask>, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::upsert_teamwork_tasks(&db, Some(&sink), run_id, vec![task]).await
}

#[tauri::command]
pub async fn update_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    task_id: String,
    patch: helix_core::teamwork::UpdateTeamworkTaskPatch,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::update_teamwork_task(&db, Some(&sink), task_id, patch).await
}

#[tauri::command]
pub async fn delete_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    task_id: String,
) -> Result<(), String> {
    let sink = sink_for(&app);
    helix_core::teamwork::delete_teamwork_task(&db, Some(&sink), task_id).await
}

#[tauri::command]
pub async fn retry_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    task_id: String,
    assigned_role: Option<String>,
    agent_connection_id: Option<String>,
    config_options: Option<std::collections::HashMap<String, String>>,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    helix_core::teamwork::engine::retry_teamwork_task(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        task_id,
        assigned_role,
        agent_connection_id,
        config_options,
    )
    .await
}

#[tauri::command]
pub async fn update_teamwork_run_config(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    max_retries: Option<i64>,
    max_parallel_workers: Option<i64>,
    roles: Option<Vec<helix_core::teamwork::TeamRoleConfig>>,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::update_teamwork_run_config(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
        max_retries,
        max_parallel_workers,
        roles,
    )
    .await
}

#[tauri::command]
pub async fn skip_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    task_id: String,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    helix_core::teamwork::engine::skip_teamwork_task(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        task_id,
    )
    .await
}

#[tauri::command]
pub async fn add_teamwork_note(
    app: AppHandle,
    db: State<'_, Db>,
    run_id: String,
    task_id: Option<String>,
    kind: String,
    content: String,
) -> Result<helix_core::teamwork::TeamworkNote, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::add_teamwork_note(
        &db,
        Some(&sink),
        run_id,
        task_id,
        "user".to_string(),
        "User".to_string(),
        kind,
        content,
    )
    .await
}

#[tauri::command]
pub async fn merge_teamwork_task_worktree(
    app: AppHandle,
    db: State<'_, Db>,
    task_id: String,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::engine::merge_teamwork_task_worktree(Some(&sink), &db, task_id).await
}

// ===========================================================================
// Source Control (GitHub & Azure DevOps Pull Requests & Issues / Work Items)
// ===========================================================================

#[tauri::command]
pub async fn list_source_control_configs(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::source_control::SourceControlConfig>, String> {
    service::list_source_control_configs(&db).await
}

#[tauri::command]
pub async fn upsert_source_control_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    provider: String,
    host: String,
    auth_mode: String,
    token_ref: String,
    enabled: bool,
) -> Result<helix_core::source_control::SourceControlConfig, String> {
    service::upsert_source_control_config(
        &db,
        &acp_manager,
        provider,
        host,
        auth_mode,
        token_ref,
        enabled,
    )
    .await
}

#[tauri::command]
pub async fn delete_source_control_config(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_source_control_config(&db, id).await
}

#[tauri::command]
pub async fn test_source_control_connection(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    provider: String,
    host: String,
    organization_hint: Option<String>,
) -> Result<helix_core::source_control::AuthProbeResult, String> {
    service::test_source_control_connection(&db, &acp_manager, provider, host, organization_hint)
        .await
}

#[tauri::command]
pub async fn detect_project_source_control(
    db: State<'_, Db>,
    project_id: String,
) -> Result<Option<helix_core::source_control::DetectedRepository>, String> {
    service::detect_project_source_control(&db, project_id).await
}

#[tauri::command]
pub async fn get_project_git_branches(
    db: State<'_, Db>,
    project_id: String,
) -> Result<helix_core::source_control::ProjectGitBranches, String> {
    service::get_project_git_branches(&db, project_id).await
}

#[tauri::command]
pub async fn checkout_project_git_branch(
    db: State<'_, Db>,
    project_id: String,
    branch: String,
) -> Result<helix_core::source_control::ProjectGitBranches, String> {
    service::checkout_project_git_branch(&db, project_id, branch).await
}

#[tauri::command]
pub async fn get_project_source_control(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
) -> Result<Option<helix_core::source_control::ProjectSourceControl>, String> {
    service::get_project_source_control(&db, &acp_manager, project_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn update_project_source_control(
    db: State<'_, Db>,
    project_id: String,
    provider: String,
    host: String,
    repo_path: String,
    issue_scope: String,
    default_branch: String,
    enabled: bool,
) -> Result<helix_core::source_control::ProjectSourceControl, String> {
    service::update_project_source_control(
        &db,
        project_id,
        provider,
        host,
        repo_path,
        issue_scope,
        default_branch,
        enabled,
    )
    .await
}

#[tauri::command]
pub async fn delete_project_source_control(
    db: State<'_, Db>,
    project_id: String,
) -> Result<(), String> {
    service::delete_project_source_control(&db, project_id).await
}

#[tauri::command]
pub async fn list_pull_requests(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    filter: Option<helix_core::source_control::PullRequestListFilter>,
) -> Result<helix_core::source_control::PullRequestPage, String> {
    service::list_pull_requests(&db, &acp_manager, project_id, filter).await
}

#[tauri::command]
pub async fn get_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
) -> Result<helix_core::source_control::PullRequestDetail, String> {
    service::get_pull_request(&db, &acp_manager, project_id, number).await
}

#[tauri::command]
pub async fn get_pull_request_diff(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
) -> Result<Vec<service::FileChangeEntry>, String> {
    service::get_pull_request_diff(&db, &acp_manager, project_id, number).await
}

#[tauri::command]
pub async fn create_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    input: helix_core::source_control::CreatePullRequestInput,
    session_id: Option<String>,
) -> Result<helix_core::source_control::PullRequestSummary, String> {
    service::create_pull_request(&db, &acp_manager, project_id, input, session_id).await
}

#[tauri::command]
pub async fn comment_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    body: String,
    thread_id: Option<String>,
) -> Result<helix_core::source_control::PullRequestComment, String> {
    service::comment_pull_request(&db, &acp_manager, project_id, number, body, thread_id).await
}

#[tauri::command]
pub async fn review_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    verdict: String,
    body: Option<String>,
) -> Result<(), String> {
    service::review_pull_request(&db, &acp_manager, project_id, number, verdict, body).await
}

#[tauri::command]
pub async fn merge_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    method: Option<String>,
    commit_title: Option<String>,
) -> Result<(), String> {
    service::merge_pull_request(&db, &acp_manager, project_id, number, method, commit_title).await
}

#[tauri::command]
pub async fn checkout_pull_request_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
) -> Result<Session, String> {
    service::checkout_pull_request_session(&db, &acp_manager, project_id, number).await
}

#[tauri::command]
pub async fn get_session_git_branch(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Option<String>, String> {
    service::get_session_git_branch(&db, session_id).await
}

#[tauri::command]
pub async fn push_session_git_branch(
    db: State<'_, Db>,
    session_id: String,
    branch: Option<String>,
) -> Result<String, String> {
    service::push_session_git_branch(&db, session_id, branch).await
}

#[tauri::command]
pub async fn list_issues(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    filter: Option<helix_core::source_control::IssueListFilter>,
) -> Result<helix_core::source_control::IssuePage, String> {
    service::list_issues(&db, &acp_manager, project_id, filter).await
}

#[tauri::command]
pub async fn get_issue(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    key: String,
) -> Result<helix_core::source_control::IssueDetail, String> {
    service::get_issue(&db, &acp_manager, project_id, key).await
}

#[tauri::command]
pub async fn create_issue(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    input: helix_core::source_control::CreateIssueInput,
) -> Result<helix_core::source_control::IssueSummary, String> {
    service::create_issue(&db, &acp_manager, project_id, input).await
}

#[tauri::command]
pub async fn comment_issue(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    key: String,
    body: String,
) -> Result<helix_core::source_control::IssueComment, String> {
    service::comment_issue(&db, &acp_manager, project_id, key, body).await
}

#[tauri::command]
pub async fn update_issue_state(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    key: String,
    state: String,
) -> Result<(), String> {
    service::update_issue_state(&db, &acp_manager, project_id, key, state).await
}

#[tauri::command]
pub async fn start_session_from_issue(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    key: String,
    create_worktree: bool,
) -> Result<Session, String> {
    service::start_session_from_issue(&db, &acp_manager, project_id, key, create_worktree).await
}

#[tauri::command]
pub async fn list_session_source_control_links(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<helix_core::source_control::SessionSourceControlLink>, String> {
    service::list_session_source_control_links(&db, session_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn link_session_source_control_item(
    db: State<'_, Db>,
    session_id: String,
    link_type: String,
    provider: String,
    host: String,
    scope: String,
    item_key: String,
    title: String,
    url: String,
    state: String,
) -> Result<helix_core::source_control::SessionSourceControlLink, String> {
    service::link_session_source_control_item(
        &db, session_id, link_type, provider, host, scope, item_key, title, url, state,
    )
    .await
}

#[tauri::command]
pub async fn unlink_session_source_control_item(
    db: State<'_, Db>,
    link_id: String,
) -> Result<(), String> {
    service::unlink_session_source_control_item(&db, link_id).await
}

#[tauri::command]
pub async fn list_chat_macros(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::ChatMacro>, String> {
    service::list_chat_macros(&db).await
}

#[tauri::command]
pub async fn create_chat_macro(
    db: State<'_, Db>,
    trigger: String,
    description: String,
    template: String,
) -> Result<helix_core::models::ChatMacro, String> {
    service::create_chat_macro(&db, trigger, description, template).await
}

#[tauri::command]
pub async fn update_chat_macro(
    db: State<'_, Db>,
    id: String,
    trigger: String,
    description: String,
    template: String,
) -> Result<helix_core::models::ChatMacro, String> {
    service::update_chat_macro(&db, id, trigger, description, template).await
}

#[tauri::command]
pub async fn delete_chat_macro(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_chat_macro(&db, id).await
}

#[tauri::command]
pub async fn voice_get_status(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::voice::VoiceModelStatus, String> {
    service::voice_get_status(&acp_manager).await
}

#[tauri::command]
pub async fn voice_download_model(
    app: AppHandle,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::voice::VoiceModelStatus, String> {
    service::voice_download_model(&acp_manager, sink_for(&app)).await
}

#[tauri::command]
pub async fn voice_cancel_download(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::voice::VoiceModelStatus, String> {
    service::voice_cancel_download(&acp_manager).await
}

#[tauri::command]
pub async fn voice_delete_model(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::voice::VoiceModelStatus, String> {
    service::voice_delete_model(&acp_manager).await
}

#[tauri::command]
pub async fn voice_transcribe(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    audio_base64: String,
    sample_rate: u32,
) -> Result<helix_core::voice::VoiceTranscriptionResult, String> {
    service::voice_transcribe(&acp_manager, audio_base64, sample_rate).await
}

pub fn extract_origin_from_url(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let scheme_end = trimmed.find("://")?;
    let after_scheme = &trimmed[scheme_end + 3..];
    let authority_end = after_scheme
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() {
        return None;
    }
    Some(format!("{}://{}", &trimmed[..scheme_end], authority))
}

#[tauri::command]
pub async fn voice_reset_microphone_permission(
    app: AppHandle,
    origin: Option<String>,
    allow: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main window not found".to_string())?;
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let tx_cell = Arc::new(std::sync::Mutex::new(Some(tx)));
        let tx_err = tx_cell.clone();
        let requested_origin = origin;
        let allow_flag = allow.unwrap_or(true);

        window
            .with_webview(move |platform_webview| {
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    ICoreWebView2Profile4, ICoreWebView2_13,
                    COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                    COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                };
                use webview2_com::{take_pwstr, SetPermissionStateCompletedHandler};
                use windows_core::{Interface, HSTRING, PWSTR};

                let finish = |res: Result<(), String>| {
                    if let Ok(mut guard) = tx_cell.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(res);
                        }
                    }
                };

                unsafe {
                    let Ok(webview) = platform_webview.controller().CoreWebView2() else {
                        finish(Err("Failed to access CoreWebView2".to_string()));
                        return;
                    };
                    let resolved_origin = requested_origin
                        .as_deref()
                        .and_then(extract_origin_from_url)
                        .or_else(|| {
                            let mut raw_src = PWSTR::null();
                            if webview.Source(&mut raw_src).is_ok() {
                                let src = take_pwstr(raw_src);
                                extract_origin_from_url(&src)
                            } else {
                                None
                            }
                        });
                    let Some(target_origin) = resolved_origin else {
                        finish(Err("Could not determine webview origin".to_string()));
                        return;
                    };
                    let Ok(webview13) = webview.cast::<ICoreWebView2_13>() else {
                        finish(Err("WebView2 runtime does not support ICoreWebView2_13".to_string()));
                        return;
                    };
                    let Ok(profile) = webview13.Profile() else {
                        finish(Err("Failed to access WebView2 profile".to_string()));
                        return;
                    };
                    let Ok(profile4) = profile.cast::<ICoreWebView2Profile4>() else {
                        finish(Err("WebView2 runtime does not support ICoreWebView2Profile4".to_string()));
                        return;
                    };

                    let state = if allow_flag {
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW
                    } else {
                        COREWEBVIEW2_PERMISSION_STATE_DEFAULT
                    };
                    let tx_cb = tx_cell.clone();
                    let handler = SetPermissionStateCompletedHandler::create(Box::new(move |hr| {
                        let res = hr.map_err(|e| format!("SetPermissionState failed: {}", e));
                        if let Ok(mut guard) = tx_cb.lock() {
                            if let Some(sender) = guard.take() {
                                let _ = sender.send(res);
                            }
                        }
                        Ok(())
                    }));
                    let origin_h = HSTRING::from(target_origin);
                    if let Err(err) = profile4.SetPermissionState(
                        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                        &origin_h,
                        state,
                        &handler,
                    ) {
                        finish(Err(format!("SetPermissionState call failed: {}", err)));
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        match tokio::time::timeout(std::time::Duration::from_secs(5), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Permission update channel closed".to_string()),
            Err(_) => {
                if let Ok(mut g) = tx_err.lock() {
                    let _ = g.take();
                }
                Err("Timed out updating microphone permission".to_string())
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, origin, allow);
        Ok(())
    }
}

#[tauri::command]
pub async fn get_project_devin_config(
    db: State<'_, Db>,
    project_id: String,
) -> Result<Option<helix_core::acp::devin_api::ProjectDevinConfig>, String> {
    service::get_project_devin_config(&db, project_id).await
}

#[tauri::command]
pub async fn update_project_devin_config(
    db: State<'_, Db>,
    config: helix_core::acp::devin_api::ProjectDevinConfig,
) -> Result<helix_core::acp::devin_api::ProjectDevinConfig, String> {
    service::update_project_devin_config(&db, config).await
}

#[tauri::command]
pub async fn delete_project_devin_config(
    db: State<'_, Db>,
    project_id: String,
) -> Result<(), String> {
    service::delete_project_devin_config(&db, project_id).await
}

#[tauri::command]
pub async fn list_devin_org_resources(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
    org_id_override: Option<String>,
) -> Result<helix_core::acp::devin_api::DevinOrgResources, String> {
    service::list_devin_org_resources(&db, &acp_manager, agent_connection_id, org_id_override).await
}

#[tauri::command]
pub async fn get_devin_session_status(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::acp::devin_api::DevinSessionInfo, String> {
    service::get_devin_session_status(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn archive_devin_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::archive_devin_session(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn unarchive_devin_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::unarchive_devin_session(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn disconnect_session_acp(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::disconnect_session_acp(&acp_manager, session_id).await
}

#[tauri::command]
pub async fn terminate_devin_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::terminate_devin_session(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn sync_devin_session_messages(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    remote_updated_at: Option<String>,
    force: Option<bool>,
) -> Result<usize, String> {
    service::sync_devin_session_messages(&db, &acp_manager, session_id, remote_updated_at, force)
        .await
}

pub fn session_window_label(session_id: &str) -> String {
    let sanitized: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("session-{}", sanitized)
}

#[tauri::command]
pub async fn open_session_window(
    app: AppHandle,
    session_id: String,
    title: Option<String>,
) -> Result<(), String> {
    let label = session_window_label(&session_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let window_title = match title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => format!("{} — Helix", t),
        None => "Helix Chat".to_string(),
    };
    let url = tauri::WebviewUrl::App(
        format!("index.html?detachedSession={}", session_id).into(),
    );
    let win = tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title(&window_title)
        .inner_size(1000.0, 760.0)
        .min_inner_size(480.0, 420.0)
        .decorations(false)
        .resizable(true)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| format!("Failed to open session window: {}", e))?;

    #[cfg(target_os = "windows")]
    crate::install_webview_context_menu_filter(&win);

    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
pub async fn focus_session_window(
    app: AppHandle,
    session_id: String,
) -> Result<bool, String> {
    let label = session_window_label(&session_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn reattach_session_window(
    app: AppHandle,
    session_id: String,
) -> Result<(), String> {
    use tauri::Emitter;
    let label = session_window_label(&session_id);
    if let Some(detached) = app.get_webview_window(&label) {
        let _ = detached.close();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    let _ = app.emit_to(
        "main",
        "session-reattach",
        serde_json::json!({ "sessionId": session_id }),
    );
    Ok(())
}

// Worker Nodes (Distributed / Multi-OS / Container Workers)
#[tauri::command]
pub async fn list_worker_nodes(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::worker_nodes::WorkerNode>, String> {
    service::list_worker_nodes(&db).await
}

#[tauri::command]
pub async fn get_worker_node(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::worker_nodes::WorkerNode, String> {
    service::get_worker_node(&db, id).await
}

#[tauri::command]
pub async fn create_worker_node(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::worker_nodes::UpsertWorkerNodeInput,
) -> Result<helix_core::worker_nodes::WorkerNode, String> {
    service::create_worker_node(&db, &acp_manager, input).await
}

#[tauri::command]
pub async fn update_worker_node(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::worker_nodes::UpsertWorkerNodeInput,
) -> Result<helix_core::worker_nodes::WorkerNode, String> {
    service::update_worker_node(&db, &acp_manager, id, input).await
}

#[tauri::command]
pub async fn delete_worker_node(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_worker_node(&db, id).await
}

#[tauri::command]
pub async fn probe_worker_node(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<helix_core::worker_nodes::WorkerNodeProbeResult, String> {
    service::probe_worker_node(&db, &acp_manager, id).await
}

#[tauri::command]
pub async fn probe_worker_agent_config_options(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    node_id: String,
    agent_connection_id: String,
    working_dir: Option<String>,
) -> Result<Vec<SessionConfigOption>, String> {
    service::probe_worker_agent_config_options(
        &db,
        &acp_manager,
        node_id,
        agent_connection_id,
        working_dir,
    )
    .await
}

#[tauri::command]
pub async fn list_project_node_mappings(
    db: State<'_, Db>,
    project_id: Option<String>,
    node_id: Option<String>,
) -> Result<Vec<helix_core::worker_nodes::ProjectNodeMapping>, String> {
    service::list_project_node_mappings(&db, project_id, node_id).await
}

#[tauri::command]
pub async fn upsert_project_node_mapping(
    db: State<'_, Db>,
    input: helix_core::worker_nodes::UpsertProjectNodeMappingInput,
) -> Result<helix_core::worker_nodes::ProjectNodeMapping, String> {
    service::upsert_project_node_mapping(&db, input).await
}

#[tauri::command]
pub async fn delete_project_node_mapping(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_project_node_mapping(&db, id).await
}

#[tauri::command]
pub async fn get_local_worker_capabilities(
    db: State<'_, Db>,
) -> Result<helix_core::worker_nodes::WorkerCapabilities, String> {
    service::get_local_worker_capabilities(&db).await
}

#[tauri::command]
pub async fn get_coordinator_advertise_url(db: State<'_, Db>) -> Result<Option<String>, String> {
    Ok(service::get_coordinator_advertise_url(&db).await)
}

#[tauri::command]
pub async fn set_coordinator_advertise_url(
    db: State<'_, Db>,
    url: Option<String>,
) -> Result<Option<String>, String> {
    service::set_coordinator_advertise_url(&db, url).await
}

#[tauri::command]
pub async fn delegate_remote_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::worker::DelegateRemoteTaskInput,
) -> Result<helix_core::worker::DelegateRemoteTaskResult, String> {
    service::delegate_remote_task(Some(sink_for(&app)), &db, &acp_manager, input).await
}

#[tauri::command]
pub async fn list_remote_delegations(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    parent_session_id: String,
) -> Result<Vec<helix_core::worker::RemoteDelegationSnapshot>, String> {
    Ok(service::list_remote_delegations(&acp_manager, parent_session_id).await)
}
