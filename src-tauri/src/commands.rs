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

pub const NATIVE_BROWSER_WEBVIEW_PREFIX: &str = "helix-browser-";

/// Returns `true` when `label` identifies a Helix UI webview that should receive
/// backend Tauri IPC events. External native browser child webviews
/// (`helix-browser-*`, including `helix-browser-popout`) are excluded so
/// high-frequency events are never serialized/broadcast to external pages.
pub fn is_helix_ui_webview_label(label: &str) -> bool {
    !label.starts_with(NATIVE_BROWSER_WEBVIEW_PREFIX)
}

/// Filters webview labels to only Helix UI webviews that should receive IPC events.
pub fn target_helix_ui_webview_labels<'a, I>(labels: I) -> Vec<&'a str>
where
    I: IntoIterator<Item = &'a str>,
{
    labels
        .into_iter()
        .filter(|label| is_helix_ui_webview_label(label))
        .collect()
}

/// Emits a Tauri event only to Helix UI webviews, skipping `helix-browser-*`
/// child/popout webviews.
pub fn emit_to_helix_ui_webviews(app: &AppHandle, event: &str, payload: Value) {
    let targets: Vec<_> = app
        .webviews()
        .into_iter()
        .filter(|(label, _)| is_helix_ui_webview_label(label))
        .map(|(_, webview)| webview)
        .collect();
    let len = targets.len();
    let mut payload = Some(payload);
    for (idx, webview) in targets.into_iter().enumerate() {
        let item = if idx + 1 == len {
            payload.take().unwrap_or(Value::Null)
        } else {
            payload.as_ref().cloned().unwrap_or(Value::Null)
        };
        let _ = webview.emit(event, item);
    }
}

pub struct TauriEventSink(pub AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: Value) {
        emit_to_helix_ui_webviews(&self.0, event, payload);
    }
}

pub fn build_shared_event_sink(app: AppHandle, event_hub: Arc<EventHub>) -> Arc<dyn EventSink> {
    Arc::new(FanoutEventSink::new(vec![
        Arc::new(TauriEventSink(app)),
        event_hub,
    ]))
}

pub(crate) fn sink_for(app: &AppHandle) -> Arc<dyn EventSink> {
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
    worktree_base_branch: Option<String>,
) -> Result<Project, String> {
    let validated_base_branch = helix_core::models::validate_and_normalize_worktree_base_branch(
        worktree_base_branch.as_deref(),
    )?;
    let mut created = service::create_project(
        &db,
        name,
        description,
        instructions,
        working_dir,
        default_agent_connection_id,
        default_config_options,
        permission_policy,
    )
    .await?;
    if let Some(base_branch) = validated_base_branch {
        created =
            service::update_project_worktree_base_branch(&db, created.id.clone(), Some(base_branch))
                .await?;
    }
    Ok(created)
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
    app: AppHandle,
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
    lifecycle_status: Option<String>,
    pinned: Option<bool>,
    group_name: Option<String>,
    sort_order: Option<i64>,
    accent_color: Option<String>,
    worktree_base_branch: Option<String>,
) -> Result<Project, String> {
    let validated_base_branch = match worktree_base_branch {
        Some(raw) => Some(
            helix_core::models::validate_and_normalize_worktree_base_branch(Some(raw.as_str()))?,
        ),
        None => None,
    };
    let mut updated = service::update_project(
        &db,
        &acp_manager,
        id.clone(),
        name,
        description,
        instructions,
        working_dir,
        default_agent_connection_id,
        default_config_options,
        permission_policy,
    )
    .await?;
    if let Some(base_branch) = validated_base_branch {
        updated =
            service::update_project_worktree_base_branch(&db, id.clone(), base_branch).await?;
    }
    let sink = sink_for(&app);
    if lifecycle_status.is_some()
        || pinned.is_some()
        || group_name.is_some()
        || sort_order.is_some()
        || accent_color.is_some()
    {
        updated = service::update_project_metadata(
            &db,
            &acp_manager,
            Some(&sink),
            id,
            helix_core::models::UpdateProjectMetadataInput {
                lifecycle_status,
                pinned,
                group_name: group_name.map(Some),
                sort_order,
                accent_color: accent_color.map(Some),
            },
        )
        .await?;
    } else {
        helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), &updated.id)
            .await;
    }
    Ok(updated)
}

#[tauri::command]
pub async fn update_project_metadata(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::models::UpdateProjectMetadataInput,
) -> Result<Project, String> {
    let sink = sink_for(&app);
    service::update_project_metadata(&db, &acp_manager, Some(&sink), id, input).await
}

#[tauri::command]
pub async fn set_project_lifecycle_status(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    lifecycle_status: String,
) -> Result<Project, String> {
    let sink = sink_for(&app);
    service::set_project_lifecycle_status(&db, &acp_manager, Some(&sink), id, lifecycle_status).await
}

#[tauri::command]
pub async fn set_project_pinned(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    pinned: bool,
) -> Result<Project, String> {
    let sink = sink_for(&app);
    service::set_project_pinned(&db, &acp_manager, Some(&sink), id, pinned).await
}

#[tauri::command]
pub async fn set_project_group(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    group_name: Option<String>,
) -> Result<Project, String> {
    let sink = sink_for(&app);
    service::set_project_group(&db, &acp_manager, Some(&sink), id, group_name).await
}

#[tauri::command]
pub async fn reorder_projects(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_ids: Vec<String>,
) -> Result<Vec<Project>, String> {
    let sink = sink_for(&app);
    service::reorder_projects(&db, &acp_manager, Some(&sink), project_ids).await
}

#[tauri::command]
pub async fn delete_project(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_project(&db, &acp_manager, id.clone()).await?;
    let sink = sink_for(&app);
    helix_core::notifications::emit_inbox_updated(
        Some(&sink),
        "project_deleted",
        Some(&id),
        None,
    );
    Ok(())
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
    worker_node_id: Option<String>,
    remote_working_dir: Option<String>,
    remote_sync_mode: Option<String>,
    save_project_mapping: Option<bool>,
    session_kind: Option<String>,
    parent_session_id: Option<String>,
) -> Result<Session, String> {
    let worker_opts = if worker_node_id.is_some()
        || remote_working_dir.is_some()
        || remote_sync_mode.is_some()
        || save_project_mapping.is_some()
    {
        Some(helix_core::worker::CreateSessionWorkerOptions {
            worker_node_id,
            remote_working_dir,
            remote_sync_mode,
            save_project_mapping,
        })
    } else {
        None
    };
    service::create_session_with_worker_kind_and_parent(
        &db,
        project_id,
        title,
        agent_connection_id,
        worker_opts,
        session_kind,
        parent_session_id,
    )
    .await
}

#[tauri::command]
pub async fn handoff_session_worker(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::worker::HandoffSessionWorkerInput,
) -> Result<Session, String> {
    service::handoff_session_worker(&db, &acp_manager, input).await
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
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    let project_id = service::get_session(&db, id.clone())
        .await
        .ok()
        .and_then(|s| s.project_id);
    let child_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM sessions WHERE parent_session_id = ?")
            .bind(&id)
            .fetch_all(&*db)
            .await
            .unwrap_or_default();
    let sink = sink_for(&app);
    service::delete_session_with_events(&db, &acp_manager, Some(&sink), id.clone()).await?;
    crate::native_browser::close_native_browser_webview(&app, &id);
    for child_id in &child_ids {
        crate::native_browser::close_native_browser_webview(&app, child_id);
    }
    helix_core::notifications::emit_inbox_updated(
        Some(&sink),
        "session_deleted",
        project_id.as_deref(),
        Some(&id),
    );
    if let Some(pid) = project_id {
        helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), &pid)
            .await;
    }
    Ok(())
}

// Messages
#[tauri::command]
pub async fn create_message(
    app: AppHandle,
    db: State<'_, Db>,
    acp: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    role: String,
    content: String,
    attachments: Option<Vec<service::PromptAttachment>>,
) -> Result<Message, String> {
    let had_pending_question = if role == "user" {
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(1) FROM pending_session_questions WHERE session_id = ?",
        )
        .bind(&session_id)
        .fetch_one(&*db)
        .await
        .unwrap_or(0)
            > 0
    } else {
        false
    };
    let msg = service::create_message_with_store(
        &db,
        &acp,
        session_id.clone(),
        role.clone(),
        content,
        attachments,
    )
    .await?;
    if had_pending_question {
        let project_id = service::get_session(&db, session_id.clone())
            .await
            .ok()
            .and_then(|s| s.project_id);
        let sink = sink_for(&app);
        helix_core::notifications::emit_inbox_updated(
            Some(&sink),
            "question_answered",
            project_id.as_deref(),
            Some(&session_id),
        );
        if let Some(pid) = project_id {
            helix_core::activity::emit_project_activity_updated(&db, &acp, Some(&sink), &pid)
                .await;
        }
    }
    Ok(msg)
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
    include_internal: Option<bool>,
) -> Result<Vec<Message>, String> {
    service::list_messages_for_session_with_options(
        &db,
        session_id,
        include_internal.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn list_captain_internal_messages(
    db: State<'_, Db>,
    session_id: String,
    limit: Option<usize>,
    before_created_at: Option<String>,
    before_id: Option<String>,
    max_content_bytes: Option<usize>,
) -> Result<helix_core::models::CaptainInternalMessagesPage, String> {
    service::list_captain_internal_messages(
        &db,
        session_id,
        limit,
        before_created_at,
        before_id,
        max_content_bytes,
    )
    .await
}

#[tauri::command]
pub async fn get_captain_internal_message(
    db: State<'_, Db>,
    session_id: String,
    message_id: String,
) -> Result<Option<Message>, String> {
    service::get_captain_internal_message(&db, session_id, message_id).await
}

#[tauri::command]
pub async fn get_captain_live_state(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::captain::CaptainLiveState, String> {
    service::get_captain_live_state(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn resume_captain_monitoring(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::captain::CaptainLiveState, String> {
    let sink = sink_for(&app);
    service::resume_captain_monitoring(Some(sink), &db, acp_manager.inner(), session_id).await
}

#[tauri::command]
pub async fn list_captain_workstreams(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<helix_core::captain::CaptainWorkstreamSummary>, String> {
    service::list_captain_workstreams(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn list_captain_plans(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<Session>, String> {
    service::list_captain_plans(&db, session_id).await
}

#[tauri::command]
pub async fn list_all_workstreams(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
    include_dismissed: Option<bool>,
) -> Result<Vec<helix_core::captain::CaptainWorkstreamSummary>, String> {
    service::list_all_workstreams(&db, &acp_manager, project_id, include_dismissed).await
}

#[tauri::command]
pub async fn dismiss_captain_workstream(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    service::dismiss_captain_workstream(&db, &acp_manager, Some(&sink), session_id).await
}

#[tauri::command]
pub async fn restore_captain_workstream(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    service::restore_captain_workstream(&db, &acp_manager, Some(&sink), session_id).await
}

#[tauri::command]
pub async fn clear_completed_captain_workstreams(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<String>, String> {
    let sink = sink_for(&app);
    service::clear_completed_captain_workstreams(&db, &acp_manager, Some(&sink), session_id).await
}

#[tauri::command]
pub async fn set_captain_workstream_status(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    status: Option<String>,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    service::set_captain_workstream_status(&db, &acp_manager, Some(&sink), session_id, status).await
}

#[tauri::command]
pub async fn list_captain_wakeups(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<helix_core::models::CaptainWakeup>, String> {
    helix_core::captain_wakeups::list_pending_captain_wakeups(&db, &session_id).await
}

#[tauri::command]
pub async fn cancel_captain_wakeup(
    app: AppHandle,
    db: State<'_, Db>,
    session_id: Option<String>,
    wakeup_id: String,
) -> Result<Option<helix_core::models::CaptainWakeup>, String> {
    let sink = sink_for(&app);
    let cancelled = if let Some(sid) = session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        helix_core::captain_wakeups::cancel_captain_wakeup(&db, sid, Some(&wakeup_id), None)
            .await?
            .into_iter()
            .next()
    } else {
        helix_core::captain_wakeups::cancel_captain_wakeup_by_id(&db, &wakeup_id).await?
    };
    if let Some(ref item) = cancelled {
        helix_core::captain_wakeups::emit_captain_wakeups_updated(Some(&sink), &item.session_id);
    }
    Ok(cancelled)
}

#[tauri::command]
pub async fn list_interrupted_sessions(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::recovery::InterruptedSessionInfo>, String> {
    helix_core::recovery::list_interrupted_sessions_for_runtime(
        &db,
        Some(acp_manager.inner().as_ref()),
    )
    .await
}

#[tauri::command]
pub async fn resume_interrupted_sessions(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_ids: Option<Vec<String>>,
    all: Option<bool>,
) -> Result<helix_core::recovery::ResumeInterruptedSessionsResult, String> {
    let selection = helix_core::recovery::resolve_interrupted_session_selection(
        session_ids,
        all.unwrap_or(false),
    )?;
    let sink = sink_for(&app);
    helix_core::recovery::resume_interrupted_sessions(
        Some(sink),
        &db,
        &acp_manager,
        selection,
        false,
    )
    .await
}

#[tauri::command]
pub async fn dismiss_interrupted_sessions(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_ids: Option<Vec<String>>,
    all: Option<bool>,
) -> Result<u64, String> {
    let selection = helix_core::recovery::resolve_interrupted_session_selection(
        session_ids,
        all.unwrap_or(false),
    )?;
    let sink = sink_for(&app);
    helix_core::recovery::dismiss_interrupted_sessions(
        Some(&sink),
        &db,
        Some(acp_manager.inner().as_ref()),
        selection,
    )
    .await
}

#[tauri::command]
pub async fn get_host_resource_snapshot(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::host_resources::HostResourceSnapshot, String> {
    Ok(service::get_host_resource_snapshot(&db, &acp_manager).await)
}

#[tauri::command]
pub async fn list_worktree_storage_summary(
    db: State<'_, Db>,
) -> Result<helix_core::worktree::WorktreeStorageSummary, String> {
    service::list_worktree_storage_summary(&db).await
}

#[tauri::command]
pub async fn cleanup_merged_worktrees(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
    paths: Option<Vec<String>>,
    force: Option<bool>,
) -> Result<helix_core::worktree::WorktreeCleanupReport, String> {
    let sink = sink_for(&app);
    service::cleanup_merged_worktrees(&db, &acp_manager, Some(&sink), project_id, paths, force)
        .await
}

#[tauri::command]
pub async fn list_queued_workstreams(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::workstream_governor::QueuedWorkstreamSummary>, String> {
    Ok(service::list_queued_workstreams(&acp_manager))
}

#[tauri::command]
pub async fn force_start_queued_workstream(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::workstream_governor::QueuedWorkstreamActionResult, String> {
    let sink = sink_for(&app);
    service::force_start_queued_workstream(
        Some(sink),
        db.inner().clone(),
        Arc::clone(acp_manager.inner()),
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn cancel_queued_workstream(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::workstream_governor::QueuedWorkstreamActionResult, String> {
    let sink = sink_for(&app);
    service::cancel_queued_workstream(
        Some(sink),
        db.inner().clone(),
        Arc::clone(acp_manager.inner()),
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn rollover_captain_session(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    from_session_id: String,
    new_title: String,
) -> Result<helix_core::captain::CaptainRolloverResult, String> {
    let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink(app));
    helix_core::captain::rollover_captain_session(
        &db,
        &acp_manager,
        Some(&sink),
        from_session_id,
        new_title,
    )
    .await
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
    agent_kind: Option<String>,
) -> Result<AgentConnection, String> {
    service::create_agent_connection_with_kind(
        &db,
        name,
        transport,
        config,
        default_config_options,
        agent_kind,
    )
    .await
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
    agent_kind: Option<String>,
) -> Result<AgentConnection, String> {
    service::update_agent_connection_with_kind(
        &db,
        &acp_manager,
        id,
        name,
        transport,
        config,
        default_config_options,
        agent_kind,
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
pub async fn check_agent_runtime_prereqs(
) -> Result<helix_core::acp::discovery::AgentRuntimePrereqs, String> {
    Ok(service::check_agent_runtime_prereqs().await)
}

#[tauri::command]
pub async fn install_nodejs_runtime(
) -> Result<helix_core::acp::discovery::InstallNodejsResult, String> {
    Ok(service::install_nodejs_runtime().await)
}

#[tauri::command]
pub async fn check_acp_provider_updates(
    db: State<'_, Db>,
    preset_ids: Option<Vec<String>>,
) -> Result<Vec<helix_core::acp::updater::AcpProviderUpdateCheck>, String> {
    service::check_acp_provider_updates(&db, preset_ids).await
}

#[tauri::command]
pub async fn update_acp_provider(
    app: AppHandle,
    db: State<'_, Db>,
    preset_id: String,
) -> Result<helix_core::acp::updater::AcpProviderUpdateResult, String> {
    service::update_acp_provider(&db, preset_id, sink_for(&app)).await
}

#[tauri::command]
pub async fn update_all_acp_providers(
    app: AppHandle,
    db: State<'_, Db>,
    preset_ids: Option<Vec<String>>,
) -> Result<Vec<helix_core::acp::updater::AcpProviderUpdateResult>, String> {
    service::update_all_acp_providers(&db, preset_ids, sink_for(&app)).await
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
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    conversation_id: String,
    session_id: Option<String>,
) -> Result<service::SubagentActivitySnapshot, String> {
    service::read_subagent_activity_with_remote(&db, &acp_manager, conversation_id, session_id)
        .await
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
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    branch_name: Option<String>,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    service::create_session_worktree_with_sink(Some(&sink), &db, &acp_manager, session_id, branch_name).await
}

#[tauri::command]
pub async fn remove_session_worktree(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    force: Option<bool>,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    service::remove_session_worktree(Some(&sink), &db, &acp_manager, session_id, force).await
}

#[tauri::command]
pub async fn get_worktree_config(
    db: State<'_, Db>,
    session_id: Option<String>,
    repo_dir: Option<String>,
) -> Result<helix_core::worktree::WorktreeConfigStatus, String> {
    service::get_worktree_config(&db, session_id, repo_dir).await
}

#[tauri::command]
pub async fn set_worktree_repo_trust(
    db: State<'_, Db>,
    repo_root: Option<String>,
    session_id: Option<String>,
    trusted: bool,
    config_hash: Option<String>,
) -> Result<helix_core::worktree::WorktreeRepoTrustRecord, String> {
    service::set_worktree_repo_trust(&db, repo_root, session_id, trusted, config_hash).await
}

#[tauri::command]
pub async fn run_worktree_setup_hooks(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::worktree::WorktreeHookRunResult, String> {
    let sink = sink_for(&app);
    service::run_worktree_setup_hooks(Some(&sink), &db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn list_worktree_checkpoints(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<helix_core::worktree::WorktreeCheckpoint>, String> {
    service::list_worktree_checkpoints(&db, session_id).await
}

#[tauri::command]
pub async fn create_worktree_checkpoint(
    app: AppHandle,
    db: State<'_, Db>,
    session_id: String,
    message_id: Option<String>,
    prompt_preview: Option<String>,
) -> Result<helix_core::worktree::WorktreeCheckpoint, String> {
    let sink = sink_for(&app);
    service::create_worktree_checkpoint(Some(&sink), &db, session_id, message_id, prompt_preview).await
}

#[tauri::command]
pub async fn preview_worktree_checkpoint_restore(
    db: State<'_, Db>,
    checkpoint_id: String,
) -> Result<helix_core::worktree::CheckpointRestorePreview, String> {
    service::preview_worktree_checkpoint_restore(&db, checkpoint_id).await
}

#[tauri::command]
pub async fn restore_worktree_checkpoint(
    app: AppHandle,
    db: State<'_, Db>,
    checkpoint_id: String,
) -> Result<helix_core::worktree::CheckpointRestoreResult, String> {
    let sink = sink_for(&app);
    service::restore_worktree_checkpoint(Some(&sink), &db, checkpoint_id).await
}

#[tauri::command]
pub async fn prune_worktree_checkpoints(
    db: State<'_, Db>,
    session_id: String,
) -> Result<usize, String> {
    service::prune_worktree_checkpoints(&db, session_id).await
}

#[tauri::command]
pub async fn commit_session_changes(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    message: String,
) -> Result<String, String> {
    service::commit_session_changes_with_manager(&db, &acp_manager, session_id, message).await
}

// Memory
#[tauri::command]
pub async fn get_memory_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::memory::MemoryConfig, String> {
    Ok(service::get_memory_config(&db, &acp_manager.secret_store).await)
}

#[tauri::command]
pub async fn update_memory_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    config: helix_core::memory::MemoryConfig,
) -> Result<helix_core::memory::MemoryConfig, String> {
    service::update_memory_config(&db, &acp_manager.secret_store, config).await
}

#[tauri::command]
pub async fn get_memory_context(
    db: State<'_, Db>,
    scope: helix_core::memory::MemoryScope,
) -> Result<helix_core::memory::MemoryContext, String> {
    service::get_memory_context(&db, scope).await
}

#[tauri::command]
pub async fn get_agent_memory_status(
    db: State<'_, Db>,
    agent_id: String,
) -> Result<helix_core::memory::AgentMemoryStatus, String> {
    service::get_agent_memory_status(&db, agent_id).await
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
    service::ensure_hindsight_bank(&db, &acp_manager.secret_store, base_url, api_key, bank_id)
        .await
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
    scope: Option<helix_core::memory::MemoryScope>,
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
pub async fn list_mcp_oauth_statuses(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::models::McpOAuthStatus>, String> {
    service::list_mcp_oauth_statuses(&db, &acp_manager).await
}

#[tauri::command]
pub async fn get_mcp_oauth_status(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    mcp_server_id: String,
) -> Result<helix_core::models::McpOAuthStatus, String> {
    service::get_mcp_oauth_status(&db, &acp_manager, mcp_server_id).await
}

#[tauri::command]
pub async fn start_mcp_oauth(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    sink: State<'_, Arc<dyn EventSink>>,
    mcp_server_id: String,
    redirect_uri: Option<String>,
) -> Result<helix_core::models::McpOAuthStartResult, String> {
    service::start_mcp_oauth(
        &db,
        &acp_manager,
        mcp_server_id,
        redirect_uri,
        Some(sink.inner().clone()),
    )
    .await
}

#[tauri::command]
pub async fn complete_mcp_oauth(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    sink: State<'_, Arc<dyn EventSink>>,
    flow_id: String,
    callback_url_or_code: String,
) -> Result<helix_core::models::McpOAuthStatus, String> {
    service::complete_mcp_oauth(
        &db,
        &acp_manager,
        flow_id,
        callback_url_or_code,
        Some(sink.inner().clone()),
    )
    .await
}

#[tauri::command]
pub async fn cancel_mcp_oauth(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    sink: State<'_, Arc<dyn EventSink>>,
    flow_id: String,
) -> Result<(), String> {
    service::cancel_mcp_oauth(&acp_manager, flow_id, Some(sink.inner().clone())).await
}

#[tauri::command]
pub async fn disconnect_mcp_oauth(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    sink: State<'_, Arc<dyn EventSink>>,
    mcp_server_id: String,
) -> Result<(), String> {
    service::disconnect_mcp_oauth(&db, &acp_manager, mcp_server_id, Some(sink.inner().clone()))
        .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOAuthLoopbackResult {
    pub listener_id: String,
    pub redirect_uri: String,
}

static LOCAL_OAUTH_LOOPBACK_CANCELS: std::sync::OnceLock<
    tokio::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>,
> = std::sync::OnceLock::new();

fn loopback_cancel_map(
) -> &'static tokio::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>
{
    LOCAL_OAUTH_LOOPBACK_CANCELS.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Start an ephemeral local `127.0.0.1:<port>/callback` listener inside the Tauri desktop app.
/// Used when the desktop app is connected to a remote `helix-server` so browser redirects
/// land locally and are forwarded to the remote server via `complete_mcp_oauth`.
#[tauri::command]
pub async fn start_local_oauth_loopback(
    app: AppHandle,
) -> Result<LocalOAuthLoopbackResult, String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local OAuth loopback listener: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local OAuth loopback port: {}", e))?
        .port();
    let listener_id = uuid::Uuid::new_v4().to_string();
    let redirect_uri = format!("http://127.0.0.1:{}/callback", port);

    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    {
        let mut map = loopback_cancel_map().lock().await;
        map.insert(listener_id.clone(), cancel_tx);
    }

    let lid = listener_id.clone();
    tokio::spawn(async move {
        let accept_fut = async {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut reader = BufReader::new(&mut stream);
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).await.is_err() {
                    continue;
                }
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if line == "\r\n" || line == "\n" {
                                break;
                            }
                        }
                    }
                }
                let target = request_line.split_whitespace().nth(1).unwrap_or("/");
                let stream_ref = reader.into_inner();
                if !target.starts_with("/callback") {
                    let html = helix_core::mcp_oauth::McpOAuthManager::render_error_html(
                        "Unknown callback path.",
                    );
                    let resp = format!(
                        "HTTP/1.1 404 Not Found\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        html.len(),
                        html
                    );
                    let _ = stream_ref.write_all(resp.as_bytes()).await;
                    let _ = stream_ref.flush().await;
                    continue;
                }

                let callback_url = format!("http://127.0.0.1:{}{}", port, target);
                let html = "<!doctype html><html><body style=\"font-family:system-ui;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;\"><div style=\"background:#1e293b;border:1px solid #334155;border-radius:12px;padding:24px;text-align:center;\"><h2 style=\"color:#16a34a;margin:0 0 8px;\">Authorization Captured</h2><p style=\"margin:0;color:#cbd5e1;\">Completing connection in Helix… You can close this tab.</p></div></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = stream_ref.write_all(resp.as_bytes()).await;
                let _ = stream_ref.flush().await;

                emit_to_helix_ui_webviews(
                    &app,
                    "local-oauth-loopback-callback",
                    serde_json::json!({
                        "listenerId": lid,
                        "callbackUrl": callback_url,
                    }),
                );
                break;
            }
        };

        tokio::select! {
            _ = accept_fut => {}
            _ = cancel_rx => {}
            _ = tokio::time::sleep(std::time::Duration::from_secs(300)) => {}
        }

        let mut map = loopback_cancel_map().lock().await;
        map.remove(&lid);
    });

    Ok(LocalOAuthLoopbackResult {
        listener_id,
        redirect_uri,
    })
}

#[tauri::command]
pub async fn cancel_local_oauth_loopback(listener_id: String) -> Result<(), String> {
    let mut map = loopback_cancel_map().lock().await;
    if let Some(tx) = map.remove(&listener_id) {
        let _ = tx.send(());
    }
    Ok(())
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
pub async fn update_project_default_worktree(
    db: State<'_, Db>,
    project_id: String,
    default_use_worktree: Option<bool>,
) -> Result<helix_core::models::Project, String> {
    service::update_project_default_worktree(&db, project_id, default_use_worktree).await
}

#[tauri::command]
pub async fn update_project_worktree_base_branch(
    db: State<'_, Db>,
    project_id: String,
    worktree_base_branch: Option<String>,
) -> Result<helix_core::models::Project, String> {
    service::update_project_worktree_base_branch(&db, project_id, worktree_base_branch).await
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

#[tauri::command]
pub async fn pty_create(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
    cwd: Option<String>,
    shell: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    title: Option<String>,
) -> Result<helix_core::terminal::PtySessionInfo, String> {
    let sink = sink_for(&app);
    service::pty_create(
        &db,
        &acp_manager,
        Some(sink),
        session_id,
        cwd,
        shell,
        cols,
        rows,
        title,
    )
    .await
}

#[tauri::command]
pub async fn pty_list(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
) -> Result<Vec<helix_core::terminal::PtySessionInfo>, String> {
    service::pty_list_async(&acp_manager, session_id).await
}

#[tauri::command]
pub async fn pty_write(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    pty_id: String,
    data: String,
) -> Result<(), String> {
    service::pty_write_async(&acp_manager, pty_id, data).await
}

#[tauri::command]
pub async fn pty_resize(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    pty_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    service::pty_resize_async(&acp_manager, pty_id, cols, rows).await
}

#[tauri::command]
pub async fn pty_get_scrollback(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    pty_id: String,
) -> Result<helix_core::terminal::PtyScrollback, String> {
    service::pty_get_scrollback_async(&acp_manager, pty_id).await
}

#[tauri::command]
pub async fn pty_close(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    pty_id: String,
) -> Result<(), String> {
    service::pty_close_async(&acp_manager, pty_id).await
}

// Session fork, FTS5 search & conversation tags
#[tauri::command]
pub async fn fork_session(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    up_to_message_id: Option<String>,
    title: Option<String>,
) -> Result<helix_core::models::ForkSessionResult, String> {
    service::fork_session(&db, &acp_manager, session_id, up_to_message_id, title).await
}

#[tauri::command]
pub async fn search_sessions(
    db: State<'_, Db>,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<helix_core::models::SessionSearchHit>, String> {
    service::search_sessions(&db, query, limit).await
}

#[tauri::command]
pub async fn list_tags(db: State<'_, Db>) -> Result<Vec<helix_core::models::Tag>, String> {
    service::list_tags(&db).await
}

#[tauri::command]
pub async fn create_tag(
    db: State<'_, Db>,
    name: String,
    color: String,
) -> Result<helix_core::models::Tag, String> {
    service::create_tag(&db, name, color).await
}

#[tauri::command]
pub async fn update_tag(
    db: State<'_, Db>,
    id: String,
    name: String,
    color: String,
) -> Result<helix_core::models::Tag, String> {
    service::update_tag(&db, id, name, color).await
}

#[tauri::command]
pub async fn delete_tag(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_tag(&db, id).await
}

#[tauri::command]
pub async fn list_all_session_tags(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::SessionTagAssignment>, String> {
    service::list_all_session_tags(&db).await
}

#[tauri::command]
pub async fn list_tags_for_session(
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<helix_core::models::Tag>, String> {
    service::list_tags_for_session(&db, session_id).await
}

#[tauri::command]
pub async fn add_tag_to_session(
    db: State<'_, Db>,
    session_id: String,
    tag_id: String,
) -> Result<Vec<helix_core::models::Tag>, String> {
    service::add_tag_to_session(&db, session_id, tag_id).await
}

#[tauri::command]
pub async fn remove_tag_from_session(
    db: State<'_, Db>,
    session_id: String,
    tag_id: String,
) -> Result<Vec<helix_core::models::Tag>, String> {
    service::remove_tag_from_session(&db, session_id, tag_id).await
}

#[tauri::command]
pub async fn set_session_tags(
    db: State<'_, Db>,
    session_id: String,
    tag_ids: Vec<String>,
) -> Result<Vec<helix_core::models::Tag>, String> {
    service::set_session_tags(&db, session_id, tag_ids).await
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

// Custom Themes & UI Preferences
#[tauri::command]
pub async fn get_custom_themes(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::theme_ai::CustomThemeRecord>, String> {
    Ok(service::get_custom_themes(&db).await)
}

#[tauri::command]
pub async fn save_custom_themes(
    app: AppHandle,
    db: State<'_, Db>,
    themes: Vec<helix_core::theme_ai::CustomThemeRecord>,
) -> Result<Vec<helix_core::theme_ai::CustomThemeRecord>, String> {
    let sink = sink_for(&app);
    service::save_custom_themes(&db, themes, Some(&sink)).await
}

#[tauri::command]
pub async fn export_custom_themes(
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<service::SavedDownloadResult, String> {
    let downloads_dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to locate Downloads folder: {}", e))?;
    service::export_custom_themes(&db, &downloads_dir).await
}

#[tauri::command]
pub async fn export_single_custom_theme(
    app: AppHandle,
    theme_name: String,
    json_payload: String,
) -> Result<service::SavedDownloadResult, String> {
    let downloads_dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to locate Downloads folder: {}", e))?;
    service::export_single_custom_theme(&theme_name, json_payload.as_bytes(), &downloads_dir).await
}


#[tauri::command]
pub async fn import_custom_themes(
    app: AppHandle,
    db: State<'_, Db>,
    themes: Vec<helix_core::theme_ai::CustomThemeRecord>,
) -> Result<Vec<helix_core::theme_ai::CustomThemeRecord>, String> {
    let sink = sink_for(&app);
    service::import_custom_themes(&db, themes, Some(&sink)).await
}

#[tauri::command]
pub async fn get_ui_preferences(
    db: State<'_, Db>,
) -> Result<helix_core::ui_preferences::UiPreferencesSnapshot, String> {
    Ok(service::get_ui_preferences(&db).await)
}

#[tauri::command]
pub async fn get_ui_settings(
    db: State<'_, Db>,
) -> Result<helix_core::ui_preferences::UiSettings, String> {
    Ok(service::get_ui_settings(&db).await)
}

#[tauri::command]
pub async fn update_ui_settings(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    settings: helix_core::ui_preferences::UiSettings,
) -> Result<helix_core::ui_preferences::UiSettings, String> {
    let sink = sink_for(&app);
    let updated = service::update_ui_settings_with_captain(
        &db,
        &acp_manager,
        settings,
        Some(&sink),
    )
    .await?;
    acp_manager.workstream_governor.trigger_drain(
        Some(sink),
        db.inner().clone(),
        Arc::clone(acp_manager.inner()),
    );
    Ok(updated)
}

#[tauri::command]
pub async fn get_ui_appearance(
    db: State<'_, Db>,
) -> Result<helix_core::ui_preferences::UiAppearanceSettings, String> {
    Ok(service::get_ui_appearance(&db).await)
}

#[tauri::command]
pub async fn update_ui_appearance(
    app: AppHandle,
    db: State<'_, Db>,
    appearance: helix_core::ui_preferences::UiAppearanceSettings,
) -> Result<helix_core::ui_preferences::UiAppearanceSettings, String> {
    let sink = sink_for(&app);
    service::update_ui_appearance(&db, appearance, Some(&sink)).await
}

#[tauri::command]
pub async fn get_pinned_sessions(db: State<'_, Db>) -> Result<Vec<String>, String> {
    Ok(service::get_pinned_sessions(&db).await)
}

#[tauri::command]
pub async fn set_pinned_sessions(
    app: AppHandle,
    db: State<'_, Db>,
    session_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    let sink = sink_for(&app);
    service::set_pinned_sessions(&db, session_ids, Some(&sink)).await
}

#[tauri::command]
pub async fn toggle_pin_session(
    app: AppHandle,
    db: State<'_, Db>,
    session_id: String,
) -> Result<Vec<String>, String> {
    let sink = sink_for(&app);
    service::toggle_pin_session(&db, session_id, Some(&sink)).await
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
pub async fn discover_external_sessions(
    source: Option<String>,
    project_filter: Option<String>,
    search: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<helix_core::history_import::DiscoveredExternalSession>, String> {
    service::discover_external_sessions(source, project_filter, search, limit)
}

#[tauri::command]
pub async fn preview_external_session(
    source: String,
    source_path: String,
) -> Result<helix_core::history_import::ExternalSessionPreview, String> {
    service::preview_external_session(source, source_path)
}

#[tauri::command]
pub async fn import_external_sessions(
    db: State<'_, Db>,
    items: Vec<helix_core::history_import::ImportExternalSessionItem>,
    project_id: Option<String>,
    agent_connection_id: Option<String>,
    match_project_by_path: Option<bool>,
) -> Result<helix_core::history_import::ImportExternalSessionsResult, String> {
    service::import_external_sessions(
        &db,
        items,
        project_id,
        agent_connection_id,
        match_project_by_path,
    )
    .await
}

#[tauri::command]
pub async fn generate_commit_message(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::git_ai::GenerateCommitMessageInput,
) -> Result<helix_core::git_ai::GeneratedCommitMessage, String> {
    service::generate_commit_message(&db, &acp_manager.secret_store, input).await
}

#[tauri::command]
pub async fn generate_pr_draft(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::git_ai::GeneratePrDraftInput,
) -> Result<helix_core::git_ai::GeneratedPrDraft, String> {
    service::generate_pr_draft(&db, &acp_manager.secret_store, input).await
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
    let builder = tauri::WebviewWindowBuilder::new(
        &app,
        "helix-browser-popout",
        tauri::WebviewUrl::External(parsed),
    )
    .title("Helix Browser")
    .inner_size(1100.0, 760.0);
    #[cfg(target_os = "windows")]
    let builder = match configured_additional_browser_args(&app) {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    builder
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
    window: tauri::Window,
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
    let should_show =
        crate::native_browser::should_show_native_browser_bounds(true, width, height);

    if let Some(webview) = app.get_webview(&label) {
        if crate::native_browser::needs_reparent(webview.window().label(), window.label()) {
            let existing_url = webview.url().ok().map(|u| u.to_string());
            let reparent_target = crate::native_browser::resolve_reparent_url(
                existing_url.as_deref(),
                Some(parsed.as_str()),
            );
            let reparent_parsed = parse_native_browser_url(&reparent_target)?;
            let _ = webview.close();
            crate::native_browser::spawn_child_webview(
                &app,
                &window,
                &session_id,
                reparent_parsed,
                x,
                y,
                width,
                height,
                should_show,
            )?;
            return Ok(());
        }

        if should_show {
            let _ = webview.set_bounds(Rect {
                position: LogicalPosition::new(x, y).into(),
                size: LogicalSize::new(width, height).into(),
            });
            let _ = webview.show();
        } else {
            let _ = webview.hide();
        }
        webview
            .navigate(parsed)
            .map_err(|e| format!("Failed to navigate browser webview: {}", e))?;
        return Ok(());
    }

    crate::native_browser::spawn_child_webview(
        &app,
        &window,
        &session_id,
        parsed,
        x,
        y,
        width,
        height,
        should_show,
    )?;

    Ok(())
}

#[tauri::command]
pub async fn native_browser_set_bounds(
    app: tauri::AppHandle,
    window: tauri::Window,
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
        let should_show =
            crate::native_browser::should_show_native_browser_bounds(visible, width, height);
        if crate::native_browser::needs_reparent(webview.window().label(), window.label()) {
            if !should_show {
                // Do not steal or hide a child WebView owned by another OS window.
                return Ok(());
            }
            let existing_url = webview.url().ok().map(|u| u.to_string());
            let reparent_target =
                crate::native_browser::resolve_reparent_url(existing_url.as_deref(), None);
            let reparent_parsed = parse_native_browser_url(&reparent_target)?;
            let _ = webview.close();
            crate::native_browser::spawn_child_webview(
                &app,
                &window,
                &session_id,
                reparent_parsed,
                x,
                y,
                width,
                height,
                true,
            )?;
            return Ok(());
        }

        if !should_show {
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
    window: tauri::Window,
    session_id: String,
) -> Result<(), String> {
    use tauri::Manager;

    let label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&label) {
        if !crate::native_browser::needs_reparent(webview.window().label(), window.label()) {
            let _ = webview.hide();
        }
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
    crate::native_browser::close_native_browser_webview(&app, &session_id);
    Ok(())
}

#[tauri::command]
pub async fn pick_executable_file() -> Result<Option<String>, String> {
    let dialog = rfd::AsyncFileDialog::new().set_title("Select ACP Agent Executable");
    #[cfg(target_os = "windows")]
    let dialog = dialog.add_filter("Executables", &["exe", "cmd", "bat", "ps1"]);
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
pub async fn update_session_fallback_config(
    app: AppHandle,
    db: State<'_, Db>,
    session_id: String,
    fallback_disabled: bool,
    fallback_models_override: Option<Vec<Value>>,
) -> Result<Session, String> {
    let updated = service::update_session_fallback_config(
        &db,
        session_id,
        fallback_disabled,
        fallback_models_override,
    )
    .await?;
    let _ = app.emit("session-updated", &updated);
    Ok(updated)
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
    replay_pending_request: Option<bool>,
) -> Result<service::SwitchSessionContextResult, String> {
    service::switch_session_context_with_replay(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        target_agent_connection_id,
        target_model_config_id,
        target_model_value,
        mode,
        summary_override,
        replay_pending_request,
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
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    request_id: String,
    option_id: Option<String>,
    scope: Option<String>,
) -> Result<(), String> {
    let ctx = helix_core::activity::resolve_pending_permission_context(
        &db,
        &acp_manager,
        &request_id,
    )
    .await;
    let project_id = ctx.as_ref().and_then(|(pid, _)| pid.clone());
    let session_id = ctx
        .as_ref()
        .map(|(_, sid)| sid.clone())
        .filter(|s| !s.is_empty());
    let sink = sink_for(&app);
    service::respond_permission_with_sink(
        Some(&sink),
        &db,
        &acp_manager,
        request_id,
        option_id,
        scope,
    )
    .await?;
    helix_core::notifications::emit_inbox_updated(
        Some(&sink),
        "permission_resolved",
        project_id.as_deref(),
        session_id.as_deref(),
    );
    if let Some(pid) = project_id {
        helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), &pid)
            .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_prompt(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::cancel_prompt_for_session(
        Some(sink_for(&app)),
        Some(&db),
        &acp_manager,
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn list_session_workspace_files(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    query: Option<String>,
) -> Result<Vec<String>, String> {
    service::list_session_workspace_files_with_manager(&db, &acp_manager, session_id, query).await
}

#[tauri::command]
pub async fn list_project_workspace_files(
    db: State<'_, Db>,
    project_id: String,
    query: Option<String>,
) -> Result<Vec<String>, String> {
    service::list_project_workspace_files(&db, project_id, query).await
}

#[tauri::command]
pub async fn list_session_workspace_directory(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: Option<String>,
) -> Result<Vec<helix_core::service::WorkspaceDirectoryEntry>, String> {
    service::list_session_workspace_directory_with_manager(&db, &acp_manager, session_id, path)
        .await
}

#[tauri::command]
pub async fn list_session_remote_directory(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: Option<String>,
) -> Result<helix_core::service::SessionRemoteDirectoryListing, String> {
    service::list_session_remote_directory_with_manager(&db, &acp_manager, session_id, path).await
}

#[tauri::command]
pub async fn read_session_workspace_file(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    path: String,
) -> Result<helix_core::service::WorkspaceFileContent, String> {
    service::read_session_workspace_file_with_manager(&db, &acp_manager, session_id, path).await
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
    service::read_session_workspace_file_for_download_with_manager(
        &db,
        &acp_manager,
        session_id,
        path,
    )
    .await
}

#[tauri::command]
pub async fn get_session_git_diff(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<service::FileChangeEntry>, String> {
    service::get_session_git_diff(&db, &acp_manager, session_id).await
}

#[tauri::command]
pub async fn get_session_git_diff_view(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    scope: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<service::SessionGitDiffView, String> {
    service::get_session_git_diff_view_with_base(
        &db,
        &acp_manager,
        session_id,
        scope,
        None,
        ignore_whitespace.unwrap_or(true),
    )
    .await
}

#[tauri::command]
pub async fn get_session_worktree_git_diff_view(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    task_id: String,
    scope: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<service::SessionGitDiffView, String> {
    service::get_session_worktree_git_diff_view_with_base(
        &db,
        &acp_manager,
        session_id,
        task_id,
        scope,
        None,
        ignore_whitespace.unwrap_or(true),
    )
    .await
}

#[tauri::command]
pub async fn get_session_worktree_git_file_diff(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    task_id: String,
    file_path: String,
    scope: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<Option<service::FileChangeEntry>, String> {
    service::get_session_worktree_git_file_diff_with_base(
        &db,
        &acp_manager,
        session_id,
        task_id,
        file_path,
        scope,
        None,
        ignore_whitespace.unwrap_or(true),
    )
    .await
}

#[tauri::command]
pub async fn get_session_git_file_diff(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    file_path: String,
    scope: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<Option<service::FileChangeEntry>, String> {
    service::get_session_git_file_diff(
        &db,
        &acp_manager,
        session_id,
        file_path,
        scope,
        ignore_whitespace.unwrap_or(true),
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
    execution_preference: Option<helix_core::captain::PromptExecutionPreference>,
) -> Result<(), String> {
    let sink = Some(sink_for(&app));
    helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
        &db,
        sink.as_ref(),
        &acp_manager,
        &session_id,
    )
    .await;
    service::send_prompt_with_execution_preference(
        sink,
        &db,
        &acp_manager,
        session_id,
        content,
        attachments,
        execution_preference,
    )
    .await
}

#[tauri::command]
pub async fn get_session_live_state(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Option<service::SessionLiveState>, String> {
    Ok(service::get_session_live_state_for_session(&db, &acp_manager, session_id).await)
}

#[tauri::command]
pub async fn clear_session_logs(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    scope: Option<String>,
) -> Result<(), String> {
    service::clear_session_logs_for_session(&db, &acp_manager, session_id, scope).await
}

#[tauri::command]
pub async fn get_pending_messages(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::pending_messages::PendingQueueState, String> {
    Ok(service::get_pending_messages(&acp_manager, session_id))
}

#[tauri::command]
pub async fn enqueue_pending_message(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    input: helix_core::pending_messages::PendingMessageInput,
) -> Result<helix_core::pending_messages::PendingQueueState, String> {
    service::enqueue_pending_message(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        input,
    )
    .await
}

#[tauri::command]
pub async fn remove_pending_message(
    app: AppHandle,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    message_id: String,
) -> Result<helix_core::pending_messages::PendingQueueState, String> {
    service::remove_pending_message(
        Some(sink_for(&app)),
        &acp_manager,
        session_id,
        message_id,
    )
}

#[tauri::command]
pub async fn send_pending_message_now(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    message_id: String,
) -> Result<helix_core::pending_messages::PendingQueueState, String> {
    service::send_pending_message_now(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        message_id,
    )
    .await
}

#[tauri::command]
pub async fn set_pending_queue_paused(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    paused: bool,
) -> Result<helix_core::pending_messages::PendingQueueState, String> {
    service::set_pending_queue_paused(
        Some(sink_for(&app)),
        &db,
        &acp_manager,
        session_id,
        paused,
    )
    .await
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

#[tauri::command]
pub async fn rename_embedded_paired_device(
    db: State<'_, Db>,
    id: String,
    device_name: String,
) -> Result<helix_core::models::PairedDevice, String> {
    helix_core::auth::rename_paired_device(&db, &id, &device_name).await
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

// Helix Workflows
#[tauri::command]
pub async fn list_workflows(
    db: State<'_, Db>,
    project_id: Option<String>,
    all_projects: Option<bool>,
) -> Result<Vec<helix_core::workflows::WorkflowSummary>, String> {
    helix_core::workflows::list_workflows_with_scope(
        &db,
        project_id.as_deref(),
        all_projects.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn get_workflow(
    db: State<'_, Db>,
    workflow_id: String,
    project_id: Option<String>,
) -> Result<helix_core::workflows::WorkflowRecord, String> {
    helix_core::workflows::get_workflow(&db, &workflow_id, project_id.as_deref()).await
}

#[tauri::command]
pub async fn validate_workflow(
    db: State<'_, Db>,
    raw_content: String,
    format: Option<helix_core::workflows::WorkflowFormat>,
    project_id: Option<String>,
    target_scope: Option<helix_core::workflows::WorkflowTargetScope>,
) -> Result<helix_core::workflows::WorkflowValidationResult, String> {
    Ok(
        helix_core::workflows::validate_workflow_with_db_scoped(
            &db,
            &raw_content,
            format,
            project_id.as_deref(),
            target_scope,
            None,
        )
        .await,
    )
}

#[tauri::command]
pub async fn save_workflow(
    db: State<'_, Db>,
    input: helix_core::workflows::SaveWorkflowInput,
) -> Result<helix_core::workflows::WorkflowRecord, String> {
    helix_core::workflows::save_workflow(&db, input).await
}

#[tauri::command]
pub async fn delete_workflow(
    db: State<'_, Db>,
    workflow_id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    helix_core::workflows::delete_workflow(&db, &workflow_id, project_id.as_deref()).await
}

#[tauri::command]
pub async fn fork_workflow(
    db: State<'_, Db>,
    input: helix_core::workflows::ForkWorkflowInput,
) -> Result<helix_core::workflows::WorkflowRecord, String> {
    helix_core::workflows::fork_workflow(&db, input).await
}

#[tauri::command]
pub async fn generate_workflow_with_ai(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::workflows::GenerateWorkflowWithAiInput,
) -> Result<helix_core::workflows::GeneratedWorkflowResult, String> {
    helix_core::workflows::generate_workflow_with_ai(
        &db,
        &acp_manager.secret_store,
        Some(sink_for(&app)),
        input,
    )
    .await
}

#[tauri::command]
pub async fn start_workflow_run(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::workflows::StartWorkflowRunInput,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::workflows::start_workflow_run(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        input,
    )
    .await
}

#[tauri::command]
pub async fn preview_workflow_run(
    db: State<'_, Db>,
    input: helix_core::workflows::StartWorkflowRunInput,
) -> Result<helix_core::workflows::WorkflowBindingPreview, String> {
    Ok(helix_core::workflows::preview_workflow_run(db.inner(), &input).await)
}

#[tauri::command]
pub async fn resolve_workflow_gate(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    task_id: String,
    decision: String,
    note: Option<String>,
    route_to: Option<String>,
) -> Result<helix_core::teamwork::ResolveWorkflowGateResult, String> {
    helix_core::teamwork::engine::resolve_workflow_gate(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        helix_core::teamwork::ResolveWorkflowGateInput {
            run_id,
            task_id,
            decision,
            note,
            route_to,
        },
    )
    .await
}

// Helix Workflow Webhooks (Inbound & Outbound)
#[tauri::command]
pub async fn create_workflow_webhook_endpoint(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::workflows::CreateWorkflowWebhookEndpointInput,
) -> Result<helix_core::workflows::CreateWorkflowWebhookEndpointResult, String> {
    helix_core::workflows::create_workflow_webhook_endpoint(
        &db,
        &acp_manager.secret_store,
        input,
    )
    .await
}

#[tauri::command]
pub async fn list_workflow_webhook_endpoints(
    db: State<'_, Db>,
    project_id: Option<String>,
    workflow_slug: Option<String>,
) -> Result<Vec<helix_core::workflows::WorkflowWebhookEndpoint>, String> {
    helix_core::workflows::list_workflow_webhook_endpoints(
        &db,
        project_id.as_deref(),
        workflow_slug.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn update_workflow_webhook_endpoint(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::workflows::UpdateWorkflowWebhookEndpointInput,
) -> Result<helix_core::workflows::WorkflowWebhookEndpoint, String> {
    helix_core::workflows::update_workflow_webhook_endpoint(
        &db,
        &acp_manager.secret_store,
        &id,
        input,
    )
    .await
}

#[tauri::command]
pub async fn delete_workflow_webhook_endpoint(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    helix_core::workflows::delete_workflow_webhook_endpoint(&db, &acp_manager.secret_store, &id)
        .await
}

#[tauri::command]
pub async fn rotate_workflow_webhook_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    custom_secret: Option<String>,
) -> Result<helix_core::workflows::RotateWorkflowWebhookSecretResult, String> {
    helix_core::workflows::rotate_workflow_webhook_secret(
        &db,
        &acp_manager.secret_store,
        &id,
        custom_secret,
    )
    .await
}

#[tauri::command]
pub async fn list_workflow_webhook_deliveries(
    db: State<'_, Db>,
    endpoint_id: Option<String>,
    workflow_slug: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<helix_core::workflows::WorkflowWebhookDelivery>, String> {
    helix_core::workflows::list_workflow_webhook_deliveries(
        &db,
        endpoint_id.as_deref(),
        workflow_slug.as_deref(),
        limit,
    )
    .await
}

#[tauri::command]
pub async fn get_workflow_webhook_delivery(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::workflows::WorkflowWebhookDelivery, String> {
    helix_core::workflows::get_workflow_webhook_delivery(&db, &id).await
}

#[tauri::command]
pub async fn replay_workflow_webhook_delivery(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    delivery_id: String,
) -> Result<helix_core::workflows::InboundWorkflowWebhookOutcome, String> {
    Box::pin(helix_core::workflows::replay_workflow_webhook_delivery(
        db.inner().clone(),
        acp_manager.inner().clone(),
        Some(sink_for(&app)),
        &delivery_id,
    ))
    .await
}

#[tauri::command]
pub async fn create_workflow_outbound_webhook(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::workflows::CreateWorkflowOutboundWebhookInput,
) -> Result<helix_core::workflows::CreateWorkflowOutboundWebhookResult, String> {
    helix_core::workflows::create_workflow_outbound_webhook(
        &db,
        &acp_manager.secret_store,
        input,
    )
    .await
}

#[tauri::command]
pub async fn list_workflow_outbound_webhooks(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::workflows::WorkflowOutboundWebhook>, String> {
    helix_core::workflows::list_workflow_outbound_webhooks(&db, project_id.as_deref()).await
}

#[tauri::command]
pub async fn update_workflow_outbound_webhook(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::workflows::UpdateWorkflowOutboundWebhookInput,
) -> Result<helix_core::workflows::WorkflowOutboundWebhook, String> {
    helix_core::workflows::update_workflow_outbound_webhook(
        &db,
        &acp_manager.secret_store,
        &id,
        input,
    )
    .await
}

#[tauri::command]
pub async fn delete_workflow_outbound_webhook(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    helix_core::workflows::delete_workflow_outbound_webhook(&db, &acp_manager.secret_store, &id)
        .await
}

#[tauri::command]
pub async fn rotate_workflow_outbound_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    custom_secret: Option<String>,
) -> Result<helix_core::workflows::RotateWorkflowOutboundSecretResult, String> {
    helix_core::workflows::rotate_workflow_outbound_secret(
        &db,
        &acp_manager.secret_store,
        &id,
        custom_secret,
    )
    .await
}

#[tauri::command]
pub async fn list_workflow_outbound_deliveries(
    db: State<'_, Db>,
    webhook_id: Option<String>,
    run_id: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<helix_core::workflows::WorkflowOutboundDelivery>, String> {
    helix_core::workflows::list_workflow_outbound_deliveries(
        &db,
        webhook_id.as_deref(),
        run_id.as_deref(),
        limit,
    )
    .await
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
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Vec<helix_core::teamwork::TeamworkRun>, String> {
    helix_core::teamwork::remote_run::list_teamwork_runs_for_session_live(
        Some(sink_for(&app)),
        &db,
        acp_manager.inner(),
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn get_teamwork_run_snapshot(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
) -> Result<helix_core::teamwork::TeamworkRunSnapshot, String> {
    helix_core::teamwork::remote_run::get_teamwork_run_snapshot_live(
        Some(sink_for(&app)),
        &db,
        acp_manager.inner(),
        run_id,
    )
    .await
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
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    task: helix_core::teamwork::UpsertTeamworkTaskInput,
) -> Result<Vec<helix_core::teamwork::TeamworkTask>, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::remote_run::upsert_teamwork_task_live(
        Some(&sink),
        &db,
        acp_manager.inner(),
        run_id,
        task,
    )
    .await
}

#[tauri::command]
pub async fn update_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    task_id: String,
    patch: helix_core::teamwork::UpdateTeamworkTaskPatch,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::remote_run::update_teamwork_task_live(
        Some(&sink),
        &db,
        acp_manager.inner(),
        task_id,
        patch,
    )
    .await
}

#[tauri::command]
pub async fn delete_teamwork_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    task_id: String,
) -> Result<(), String> {
    let sink = sink_for(&app);
    helix_core::teamwork::remote_run::delete_teamwork_task_live(
        Some(&sink),
        &db,
        acp_manager.inner(),
        task_id,
    )
    .await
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
    role_overrides: Option<helix_core::teamwork::UpdateTeamworkRoleOverrides>,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    helix_core::teamwork::engine::retry_teamwork_task(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        task_id,
        assigned_role,
        agent_connection_id,
        config_options,
        role_overrides,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn update_teamwork_run_config(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    max_retries: Option<i64>,
    max_parallel_workers: Option<i64>,
    roles: Option<Vec<helix_core::teamwork::TeamRoleConfig>>,
    auto_merge_worktrees: Option<bool>,
) -> Result<helix_core::teamwork::TeamworkRun, String> {
    helix_core::teamwork::engine::update_teamwork_run_config(
        Some(sink_for(&app)),
        db.inner().clone(),
        acp_manager.inner().clone(),
        run_id,
        max_retries,
        max_parallel_workers,
        roles,
        auto_merge_worktrees,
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
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    run_id: String,
    task_id: Option<String>,
    kind: String,
    content: String,
) -> Result<helix_core::teamwork::TeamworkNote, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::remote_run::add_teamwork_note_live(
        Some(&sink),
        &db,
        acp_manager.inner(),
        run_id,
        task_id,
        kind,
        content,
    )
    .await
}

#[tauri::command]
pub async fn merge_teamwork_task_worktree(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    task_id: String,
) -> Result<helix_core::teamwork::TeamworkTask, String> {
    let sink = sink_for(&app);
    helix_core::teamwork::remote_run::merge_teamwork_task_worktree_live(
        Some(&sink),
        &db,
        acp_manager.inner(),
        task_id,
    )
    .await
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
#[allow(clippy::too_many_arguments)]
pub async fn upsert_source_control_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    provider: String,
    host: String,
    auth_mode: String,
    token_ref: String,
    app_id: Option<String>,
    installation_id: Option<String>,
    enabled: bool,
) -> Result<helix_core::source_control::SourceControlConfig, String> {
    service::upsert_source_control_config(
        &db,
        &acp_manager,
        provider,
        host,
        auth_mode,
        token_ref,
        app_id,
        installation_id,
        enabled,
    )
    .await
}

#[tauri::command]
pub async fn delete_source_control_config(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    service::delete_source_control_config(&db, &acp_manager, id).await
}

#[tauri::command]
pub async fn list_source_control_rate_limits(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::source_control::RateLimitBudgetSnapshot>, String> {
    service::list_source_control_rate_limits(&acp_manager).await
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
    acp_manager: State<'_, Arc<AcpSessionManager>>,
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
        &acp_manager,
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
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
) -> Result<(), String> {
    service::delete_project_source_control(&db, &acp_manager, project_id).await
}

#[tauri::command]
pub async fn list_pull_requests(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    filter: Option<helix_core::source_control::PullRequestListFilter>,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::PullRequestPage, String> {
    service::list_pull_requests(&db, &acp_manager, project_id, filter, force_refresh).await
}

#[tauri::command]
pub async fn list_all_pull_requests(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    filter: Option<helix_core::source_control::CrossProjectPullRequestFilter>,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::CrossProjectPullRequestPage, String> {
    service::list_all_pull_requests(&db, &acp_manager, filter, force_refresh).await
}

#[tauri::command]
pub async fn get_pull_request(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::PullRequestDetail, String> {
    service::get_pull_request(&db, &acp_manager, project_id, number, force_refresh).await
}

#[tauri::command]
pub async fn get_pull_request_diff(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    force_refresh: Option<bool>,
) -> Result<Vec<service::FileChangeEntry>, String> {
    service::get_pull_request_diff(&db, &acp_manager, project_id, number, force_refresh).await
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
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    method: Option<String>,
    commit_title: Option<String>,
) -> Result<(), String> {
    let sink = sink_for(&app);
    service::merge_pull_request_with_events(
        &db,
        &acp_manager,
        Some(&sink),
        project_id,
        number,
        method,
        commit_title,
    )
    .await
}

#[tauri::command]
pub async fn update_pull_request_state(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    state: String,
) -> Result<helix_core::source_control::PullRequestSummary, String> {
    service::update_pull_request_state(&db, &acp_manager, project_id, number, state).await
}

#[tauri::command]
pub async fn set_pull_request_draft(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    is_draft: bool,
) -> Result<helix_core::source_control::PullRequestSummary, String> {
    service::set_pull_request_draft(&db, &acp_manager, project_id, number, is_draft).await
}

#[tauri::command]
pub async fn resolve_pull_request_thread(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: u64,
    thread_id: String,
    resolved: bool,
) -> Result<(), String> {
    service::resolve_pull_request_thread(&db, &acp_manager, project_id, number, thread_id, resolved)
        .await
}

#[tauri::command]
pub async fn list_sessions_for_pull_request(
    db: State<'_, Db>,
    project_id: String,
    number: u64,
) -> Result<Vec<Session>, String> {
    service::list_sessions_for_pull_request(&db, project_id, number).await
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
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Option<String>, String> {
    service::get_session_git_branch_with_manager(&db, &acp_manager, session_id).await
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
pub async fn get_pull_request_check_feedback(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: Option<u64>,
    branch: Option<String>,
    session_id: Option<String>,
) -> Result<helix_core::source_control::PullRequestCheckFeedback, String> {
    service::get_pull_request_check_feedback(
        &db,
        &acp_manager,
        project_id,
        number,
        branch,
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn get_pull_request_review_threads(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    number: Option<u64>,
    branch: Option<String>,
    session_id: Option<String>,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::PullRequestReviewThreadsResponse, String> {
    service::get_pull_request_review_threads(
        &db,
        &acp_manager,
        project_id,
        number,
        branch,
        session_id,
        force_refresh,
    )
    .await
}

#[tauri::command]
pub async fn revert_diff_file(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
) -> Result<service::RevertDiffResult, String> {
    service::revert_diff_file_with_manager(&db, &acp_manager, session_id, project_id, file_path)
        .await
}

#[tauri::command]
pub async fn revert_diff_hunk(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: Option<String>,
    project_id: Option<String>,
    file_path: String,
    hunk_patch: String,
) -> Result<service::RevertDiffResult, String> {
    service::revert_diff_hunk_with_manager(
        &db,
        &acp_manager,
        session_id,
        project_id,
        file_path,
        hunk_patch,
    )
    .await
}

#[tauri::command]
pub async fn list_issues(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    filter: Option<helix_core::source_control::IssueListFilter>,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::IssuePage, String> {
    service::list_issues(&db, &acp_manager, project_id, filter, force_refresh).await
}

#[tauri::command]
pub async fn list_all_issues(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    filter: Option<helix_core::source_control::CrossProjectIssueFilter>,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::CrossProjectIssuePage, String> {
    service::list_all_issues(&db, &acp_manager, filter, force_refresh).await
}

#[tauri::command]
pub async fn list_sessions_for_issue(
    db: State<'_, Db>,
    project_id: String,
    issue_key: String,
) -> Result<Vec<helix_core::models::Session>, String> {
    service::list_sessions_for_issue(&db, project_id, issue_key).await
}

#[tauri::command]
pub async fn get_issue(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    key: String,
    force_refresh: Option<bool>,
) -> Result<helix_core::source_control::IssueDetail, String> {
    service::get_issue(&db, &acp_manager, project_id, key, force_refresh).await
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
pub async fn get_pr_view_state(
    db: State<'_, Db>,
    scope_key: String,
) -> Result<Option<helix_core::models::PrViewState>, String> {
    service::get_pr_view_state(&db, scope_key).await
}

#[tauri::command]
pub async fn save_pr_view_state(
    db: State<'_, Db>,
    scope_key: String,
    filters: helix_core::models::PrFilterState,
    active_preset_id: Option<String>,
) -> Result<helix_core::models::PrViewState, String> {
    service::save_pr_view_state(&db, scope_key, filters, active_preset_id).await
}

#[tauri::command]
pub async fn list_pr_filter_presets(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::PrFilterPreset>, String> {
    service::list_pr_filter_presets(&db).await
}

#[tauri::command]
pub async fn create_pr_filter_preset(
    db: State<'_, Db>,
    name: String,
    filters: helix_core::models::PrFilterState,
) -> Result<helix_core::models::PrFilterPreset, String> {
    service::create_pr_filter_preset(&db, name, filters).await
}

#[tauri::command]
pub async fn update_pr_filter_preset(
    db: State<'_, Db>,
    id: String,
    name: String,
    filters: helix_core::models::PrFilterState,
) -> Result<helix_core::models::PrFilterPreset, String> {
    service::update_pr_filter_preset(&db, id, name, filters).await
}

#[tauri::command]
pub async fn delete_pr_filter_preset(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_pr_filter_preset(&db, id).await
}

#[tauri::command]
pub async fn get_issue_view_state(
    db: State<'_, Db>,
    scope_key: String,
) -> Result<Option<helix_core::models::IssueViewState>, String> {
    service::get_issue_view_state(&db, scope_key).await
}

#[tauri::command]
pub async fn save_issue_view_state(
    db: State<'_, Db>,
    scope_key: String,
    filters: helix_core::models::IssueFilterState,
    active_preset_id: Option<String>,
) -> Result<helix_core::models::IssueViewState, String> {
    service::save_issue_view_state(&db, scope_key, filters, active_preset_id).await
}

#[tauri::command]
pub async fn list_issue_filter_presets(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::models::IssueFilterPreset>, String> {
    service::list_issue_filter_presets(&db).await
}

#[tauri::command]
pub async fn create_issue_filter_preset(
    db: State<'_, Db>,
    name: String,
    filters: helix_core::models::IssueFilterState,
) -> Result<helix_core::models::IssueFilterPreset, String> {
    service::create_issue_filter_preset(&db, name, filters).await
}

#[tauri::command]
pub async fn update_issue_filter_preset(
    db: State<'_, Db>,
    id: String,
    name: String,
    filters: helix_core::models::IssueFilterState,
) -> Result<helix_core::models::IssueFilterPreset, String> {
    service::update_issue_filter_preset(&db, id, name, filters).await
}

#[tauri::command]
pub async fn delete_issue_filter_preset(db: State<'_, Db>, id: String) -> Result<(), String> {
    service::delete_issue_filter_preset(&db, id).await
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

#[tauri::command]
pub async fn voice_stream_start(
    app: AppHandle,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    sample_rate: Option<u32>,
) -> Result<helix_core::voice::VoiceStreamStartResult, String> {
    let rate = sample_rate.unwrap_or(helix_core::voice::VOICE_SAMPLE_RATE_HZ);
    service::voice_stream_start(&acp_manager, session_id, rate, sink_for(&app)).await
}

#[tauri::command]
pub async fn voice_stream_chunk(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    stream_id: String,
    audio_base64: String,
) -> Result<(), String> {
    service::voice_stream_chunk(&acp_manager, stream_id, audio_base64).await
}

#[tauri::command]
pub async fn voice_stream_finish(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    stream_id: String,
) -> Result<helix_core::voice::VoiceTranscriptionResult, String> {
    service::voice_stream_finish(&acp_manager, stream_id).await
}

#[tauri::command]
pub async fn voice_stream_cancel(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    stream_id: String,
) -> Result<(), String> {
    service::voice_stream_cancel(&acp_manager, stream_id).await
}

#[tauri::command]
pub async fn voice_prewarm(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::voice::VoiceModelStatus, String> {
    service::voice_prewarm(&acp_manager).await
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
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<(), String> {
    service::disconnect_session_acp(&db, &acp_manager, session_id).await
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

/// Returns the `additionalBrowserArgs` configured on the main window in `tauri.conf.json`
/// (trimmed, `None` if unset/empty).
///
/// On Windows, WebView2 shares a single `ICoreWebView2Environment` per user data folder and
/// fails with `ERROR_INVALID_STATE` (`0x8007139F`) if a secondary window or child webview is
/// created with different `additional_browser_args` than the already-running main window.
pub fn configured_additional_browser_args(app: &AppHandle) -> Option<String> {
    app.config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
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

/// Per-label async mutex registry used to serialize pop-out window lookup + creation
/// so rapid concurrent `open_session_window` / `open_workspace_window` IPC calls for
/// the same label can never race to spawn duplicate native windows.
pub struct DetachedWindowLockRegistry {
    locks: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl Default for DetachedWindowLockRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// RAII guard returned by `DetachedWindowLockRegistry::acquire`.
/// Releases the per-label async mutex and prunes the registry entry when no
/// other caller holds a reference to it, including on early `?` error returns.
pub struct DetachedWindowLockGuard<'a> {
    _guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    registry: &'a DetachedWindowLockRegistry,
    label: String,
}

impl Drop for DetachedWindowLockGuard<'_> {
    fn drop(&mut self) {
        self._guard.take();
        self.registry.prune_unused(&self.label);
    }
}

impl DetachedWindowLockRegistry {
    pub fn new() -> Self {
        Self {
            locks: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }

    pub fn lock_for(&self, label: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(label.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub async fn acquire<'a>(&'a self, label: &str) -> DetachedWindowLockGuard<'a> {
        let lock = self.lock_for(label);
        let guard = lock.lock_owned().await;
        DetachedWindowLockGuard {
            _guard: Some(guard),
            registry: self,
            label: label.to_string(),
        }
    }

    pub fn prune_unused(&self, label: &str) {
        let mut map = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(lock) = map.get(label) {
            if Arc::strong_count(lock) == 1 {
                map.remove(label);
            }
        }
    }

    pub fn len(&self) -> usize {
        self.locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn detached_window_lock_registry() -> &'static DetachedWindowLockRegistry {
    static REGISTRY: std::sync::OnceLock<DetachedWindowLockRegistry> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(DetachedWindowLockRegistry::new)
}

fn close_webview_window_reliably(win: &tauri::WebviewWindow) {
    if win.close().is_err() {
        let _ = win.destroy();
    }
}

#[tauri::command]
pub async fn open_session_window(
    app: AppHandle,
    session_id: String,
    title: Option<String>,
) -> Result<(), String> {
    let label = session_window_label(&session_id);
    let _guard = detached_window_lock_registry().acquire(&label).await;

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
    let builder = tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title(&window_title)
        .inner_size(1000.0, 760.0)
        .min_inner_size(480.0, 420.0)
        .decorations(false)
        .resizable(true)
        .disable_drag_drop_handler();
    #[cfg(target_os = "windows")]
    let builder = match configured_additional_browser_args(&app) {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let win = builder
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
    window: tauri::WebviewWindow,
    session_id: String,
) -> Result<(), String> {
    use tauri::Emitter;
    let label = session_window_label(&session_id);
    let calling_label = window.label().to_string();
    let browser_label = native_browser_webview_label(&session_id);
    if let Some(webview) = app.get_webview(&browser_label) {
        let parent_label = webview.window().label().to_string();
        if parent_label == label || parent_label == calling_label {
            let existing_url = webview.url().ok().map(|u| u.to_string());
            let target_url =
                crate::native_browser::resolve_reparent_url(existing_url.as_deref(), None);
            let _ = webview.close();
            if let (Ok(parsed), Some(main_win)) = (
                parse_native_browser_url(&target_url),
                app.get_window(crate::native_browser::MAIN_WINDOW_LABEL),
            ) {
                let (init_x, init_y, init_w, init_h) =
                    crate::native_browser::default_hidden_bounds(&main_win);
                let _ = crate::native_browser::spawn_child_webview(
                    &app,
                    &main_win,
                    &session_id,
                    parsed,
                    init_x,
                    init_y,
                    init_w,
                    init_h,
                    false,
                );
            }
        }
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
    let mut closed_calling = false;
    if let Some(detached) = app.get_webview_window(&label) {
        close_webview_window_reliably(&detached);
        if calling_label == label {
            closed_calling = true;
        }
    }
    if calling_label != "main" && !closed_calling {
        close_webview_window_reliably(&window);
    }
    Ok(())
}

pub fn workspace_window_label(window_key: &str) -> String {
    let sanitized: String = window_key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("workspace-{}", sanitized)
}

#[tauri::command]
pub async fn open_workspace_window(
    app: AppHandle,
    window_key: String,
    query: String,
    title: Option<String>,
) -> Result<(), String> {
    let label = workspace_window_label(&window_key);
    let _guard = detached_window_lock_registry().acquire(&label).await;

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let window_title = match title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => format!("{} — Helix", t),
        None => "Helix".to_string(),
    };
    let clean_query = query.trim_start_matches('?');
    let url = tauri::WebviewUrl::App(format!("index.html?{}", clean_query).into());
    let builder = tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title(&window_title)
        .inner_size(1100.0, 780.0)
        .min_inner_size(480.0, 420.0)
        .decorations(false)
        .resizable(true)
        .disable_drag_drop_handler();
    #[cfg(target_os = "windows")]
    let builder = match configured_additional_browser_args(&app) {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let win = builder
        .build()
        .map_err(|e| format!("Failed to open workspace window: {}", e))?;

    #[cfg(target_os = "windows")]
    crate::install_webview_context_menu_filter(&win);

    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
pub async fn reattach_workspace_window(
    app: AppHandle,
    window: tauri::WebviewWindow,
    window_key: String,
    query: String,
) -> Result<(), String> {
    use tauri::Emitter;
    let label = workspace_window_label(&window_key);
    let calling_label = window.label().to_string();
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    let _ = app.emit_to(
        "main",
        "workspace-reattach",
        serde_json::json!({
            "windowKey": window_key,
            "query": query,
        }),
    );
    let mut closed_calling = false;
    if let Some(detached) = app.get_webview_window(&label) {
        close_webview_window_reliably(&detached);
        if calling_label == label {
            closed_calling = true;
        }
    }
    if calling_label != "main" && !closed_calling {
        close_webview_window_reliably(&window);
    }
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
pub async fn set_worker_node_propagate_skills(
    db: State<'_, Db>,
    id: String,
    propagate_skills: bool,
) -> Result<helix_core::worker_nodes::WorkerNode, String> {
    service::set_worker_node_propagate_skills(&db, id, propagate_skills).await
}

#[tauri::command]
pub async fn get_worker_settings_sync_payload(
    db: State<'_, Db>,
    options: Option<helix_core::worker::WorkerSettingsSyncOptions>,
) -> Result<helix_core::worker::WorkerSettingsSyncPayload, String> {
    service::get_worker_settings_sync_payload(&db, options).await
}

#[tauri::command]
pub async fn sync_settings_to_worker_node(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    node_id: String,
    options: Option<helix_core::worker::WorkerSettingsSyncOptions>,
) -> Result<helix_core::worker::WorkerSettingsSyncResult, String> {
    service::sync_settings_to_worker_node(&db, &acp_manager, node_id, options).await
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
pub async fn get_worker_nodes_telemetry(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    refresh: Option<bool>,
) -> Result<Vec<helix_core::worker_nodes::WorkerNodeTelemetryStatus>, String> {
    service::get_worker_nodes_telemetry(&db, &acp_manager, refresh.unwrap_or(true)).await
}

#[tauri::command]
pub async fn check_fleet_updates(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    node_ids: Option<Vec<String>>,
) -> Result<Vec<helix_core::worker::FleetNodeUpdateStatus>, String> {
    service::check_fleet_updates(&db, &acp_manager, node_ids).await
}

#[tauri::command]
pub async fn run_fleet_update(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    request: helix_core::worker::FleetUpdateRequest,
) -> Result<helix_core::worker::FleetUpdateRunResult, String> {
    service::run_fleet_update(&db, &acp_manager, request, sink_for(&app)).await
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
pub async fn list_worker_agent_connections(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    node_id: String,
) -> Result<Vec<helix_core::worker_nodes::WorkerAgentConnectionSummary>, String> {
    service::list_worker_agent_connections(&db, &acp_manager, node_id).await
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

#[tauri::command]
pub async fn get_provider_quotas(
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    force_refresh: Option<bool>,
    provider: Option<String>,
) -> Result<helix_core::provider_quota::ProviderQuotaReport, String> {
    service::get_provider_quotas(&acp_manager, force_refresh.unwrap_or(false), provider).await
}

#[tauri::command]
pub async fn get_agent_provider_quota(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    agent_connection_id: String,
    force_refresh: Option<bool>,
) -> Result<Option<helix_core::provider_quota::ProviderQuotaSnapshot>, String> {
    service::get_agent_provider_quota(
        &db,
        &acp_manager,
        agent_connection_id,
        force_refresh.unwrap_or(false),
    )
    .await
}

// Scheduled / Cron Automations
#[tauri::command]
pub async fn list_automations(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::automations::Automation>, String> {
    helix_core::automations::list_automations(&db, project_id).await
}

#[tauri::command]
pub async fn get_automation(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::automations::Automation, String> {
    helix_core::automations::get_automation(&db, &id).await
}

#[tauri::command]
pub async fn create_automation(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::automations::CreateAutomationInput,
) -> Result<helix_core::automations::Automation, String> {
    helix_core::automations::create_automation_with_secrets(
        &db,
        Some(&acp_manager.secret_store),
        input,
    )
    .await
}

#[tauri::command]
pub async fn update_automation(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::automations::UpdateAutomationInput,
) -> Result<helix_core::automations::Automation, String> {
    helix_core::automations::update_automation_with_secrets(
        &db,
        Some(&acp_manager.secret_store),
        &id,
        input,
    )
    .await
}

#[tauri::command]
pub async fn toggle_automation_enabled(
    db: State<'_, Db>,
    id: String,
    enabled: bool,
) -> Result<helix_core::automations::Automation, String> {
    helix_core::automations::toggle_automation_enabled(&db, &id, enabled).await
}

#[tauri::command]
pub async fn delete_automation(db: State<'_, Db>, id: String) -> Result<(), String> {
    helix_core::automations::delete_automation(&db, &id).await
}

#[tauri::command]
pub async fn list_automation_runs(
    db: State<'_, Db>,
    automation_id: String,
    limit: Option<i64>,
) -> Result<Vec<helix_core::automations::AutomationRun>, String> {
    helix_core::automations::list_automation_runs(&db, &automation_id, limit).await
}

#[tauri::command]
pub async fn trigger_automation_now(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    automation_id: String,
) -> Result<helix_core::automations::AutomationRun, String> {
    helix_core::automations::trigger_automation_now(
        db.inner().clone(),
        acp_manager.inner().clone(),
        Some(sink_for(&app)),
        &automation_id,
    )
    .await
}

#[tauri::command]
pub async fn preview_cron_schedule(
    cron_expression: String,
    timezone: String,
    count: Option<usize>,
) -> Result<helix_core::automations::CronPreviewResult, String> {
    Ok(helix_core::automations::preview_cron_schedule(
        &cron_expression,
        &timezone,
        count.unwrap_or(5),
    ))
}

#[tauri::command]
pub async fn rotate_automation_webhook_secret(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    custom_secret: Option<String>,
) -> Result<helix_core::webhooks::RotateWebhookSecretResult, String> {
    helix_core::webhooks::rotate_automation_webhook_secret(
        &db,
        &acp_manager.secret_store,
        &id,
        custom_secret,
    )
    .await
}

#[tauri::command]
pub async fn test_automation_webhook(
    db: State<'_, Db>,
    input: helix_core::webhooks::TestWebhookInput,
) -> Result<helix_core::webhooks::TestWebhookResult, String> {
    helix_core::webhooks::test_automation_webhook(&db, input).await
}

#[tauri::command]
pub async fn list_webhook_deliveries(
    db: State<'_, Db>,
    automation_id: String,
    limit: Option<i64>,
) -> Result<Vec<helix_core::webhooks::WebhookDelivery>, String> {
    helix_core::webhooks::list_webhook_deliveries(&db, &automation_id, limit).await
}

#[tauri::command]
pub async fn get_webhook_delivery(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::webhooks::WebhookDelivery, String> {
    helix_core::webhooks::get_webhook_delivery(&db, &id).await
}

// Project-Level Unattended Task Queue
#[tauri::command]
pub async fn get_project_task_queue_config(
    db: State<'_, Db>,
    project_id: String,
) -> Result<helix_core::task_queue::ProjectTaskQueueConfig, String> {
    helix_core::task_queue::get_project_task_queue_config(&db, &project_id).await
}

#[tauri::command]
pub async fn update_project_task_queue_config(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
    input: helix_core::task_queue::UpdateProjectTaskQueueConfigInput,
) -> Result<helix_core::task_queue::ProjectTaskQueueConfig, String> {
    let cfg = helix_core::task_queue::update_project_task_queue_config(&db, &project_id, input).await?;
    let sink = sink_for(&app);
    helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), &project_id)
        .await;
    Ok(cfg)
}

#[tauri::command]
pub async fn list_queued_tasks(
    db: State<'_, Db>,
    project_id: String,
) -> Result<Vec<helix_core::task_queue::QueuedTask>, String> {
    helix_core::task_queue::list_queued_tasks(&db, &project_id).await
}

#[tauri::command]
pub async fn get_queued_task(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    helix_core::task_queue::get_queued_task(&db, &id).await
}

#[tauri::command]
pub async fn create_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::task_queue::CreateQueuedTaskInput,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::create_queued_task(&db, Some(&sink), input).await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn create_queued_task_from_issue(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::task_queue::CreateQueuedTaskFromIssueInput,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::create_queued_task_from_issue(
        &db,
        &acp_manager,
        Some(&sink),
        input,
    )
    .await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn update_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::task_queue::UpdateQueuedTaskInput,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::update_queued_task(&db, Some(&sink), &id, input).await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn delete_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    let existing = helix_core::task_queue::get_queued_task(&db, &id).await.ok();
    let project_id = existing.as_ref().map(|t| t.project_id.clone());
    let session_id = existing.as_ref().and_then(|t| t.session_id.clone());
    let sink = sink_for(&app);
    helix_core::task_queue::delete_queued_task_with_events(&db, Some(&sink), &id).await?;
    helix_core::notifications::emit_inbox_updated(
        Some(&sink),
        "task_deleted",
        project_id.as_deref(),
        session_id.as_deref(),
    );
    if let Some(pid) = project_id {
        helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), &pid)
            .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn retry_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::retry_queued_task(&db, Some(&sink), &id).await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn cancel_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::cancel_queued_task_with_acp(
        &db,
        &acp_manager,
        Some(&sink),
        &id,
    )
    .await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn get_queued_task_diff(
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::task_queue::TaskDiffDetail, String> {
    helix_core::task_queue::get_queued_task_diff(&db, &id).await
}

#[tauri::command]
pub async fn approve_queued_task(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    merge_worktree: Option<bool>,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::approve_queued_task(
        &db,
        Some(&sink),
        &id,
        merge_worktree.unwrap_or(false),
    )
    .await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn link_queued_task_pr(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    pr_url: String,
    mark_done: Option<bool>,
) -> Result<helix_core::task_queue::QueuedTask, String> {
    let sink = sink_for(&app);
    let task = helix_core::task_queue::link_queued_task_pr(
        &db,
        Some(&sink),
        &id,
        &pr_url,
        mark_done.unwrap_or(false),
    )
    .await?;
    helix_core::activity::emit_project_activity_updated(
        &db,
        &acp_manager,
        Some(&sink),
        &task.project_id,
    )
    .await;
    Ok(task)
}

#[tauri::command]
pub async fn process_task_queue_now(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::task_queue::QueuedTask>, String> {
    helix_core::task_queue::process_task_queue_tick(
        db.inner().clone(),
        acp_manager.inner().clone(),
        Some(sink_for(&app)),
        project_id,
        true,
    )
    .await
}

// Project Activity Rollup & Cross-Project Task Queue (Mission Control)
#[tauri::command]
pub async fn get_project_activity_rollup(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::activity::ProjectActivitySummary>, String> {
    helix_core::activity::get_project_activity_rollup(&db, &acp_manager).await
}

#[tauri::command]
pub async fn get_project_activity_summary(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: String,
) -> Result<helix_core::activity::ProjectActivitySummary, String> {
    helix_core::activity::get_project_activity_summary(&db, &acp_manager, &project_id).await
}

#[tauri::command]
pub async fn list_all_queued_tasks(
    db: State<'_, Db>,
    statuses: Option<Vec<String>>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::activity::CrossProjectQueuedTask>, String> {
    helix_core::activity::list_all_queued_tasks(&db, statuses, project_id).await
}

#[tauri::command]
pub async fn get_global_task_queue_state(
    db: State<'_, Db>,
) -> Result<helix_core::activity::GlobalTaskQueueState, String> {
    Ok(helix_core::activity::get_global_task_queue_state(&db).await)
}

#[tauri::command]
pub async fn pause_all_task_queues(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::activity::GlobalTaskQueueState, String> {
    let sink = sink_for(&app);
    helix_core::activity::pause_all_task_queues(&db, &acp_manager, Some(&sink)).await
}

#[tauri::command]
pub async fn resume_all_task_queues(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::activity::GlobalTaskQueueState, String> {
    let sink = sink_for(&app);
    helix_core::activity::resume_all_task_queues(&db, &acp_manager, Some(&sink)).await
}

#[tauri::command]
pub async fn set_global_task_queue_paused(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    paused: bool,
) -> Result<helix_core::activity::GlobalTaskQueueState, String> {
    let sink = sink_for(&app);
    helix_core::activity::set_global_task_queue_paused(&db, &acp_manager, Some(&sink), paused).await
}

// Unified Inbox, Notifications & Session Snooze (Phase 2: #24 + #15)
#[tauri::command]
pub async fn get_inbox_summary(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<helix_core::activity::InboxSummary, String> {
    helix_core::activity::get_inbox_summary(&db, &acp_manager).await
}

#[tauri::command]
pub async fn list_action_needed_items(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
) -> Result<Vec<helix_core::activity::ActionNeededItem>, String> {
    helix_core::activity::list_action_needed_items(&db, &acp_manager, project_id.as_deref()).await
}

#[tauri::command]
pub async fn list_dismissed_inbox_action_items(
    db: State<'_, Db>,
) -> Result<Vec<String>, String> {
    helix_core::activity::list_dismissed_inbox_action_items(&db).await
}

#[tauri::command]
pub async fn dismiss_inbox_action_item(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    item_id: String,
) -> Result<Vec<String>, String> {
    let sink = sink_for(&app);
    helix_core::activity::dismiss_inbox_action_item(&db, Some(&acp_manager), Some(&sink), &item_id)
        .await
}

#[tauri::command]
pub async fn restore_inbox_action_item(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    item_id: String,
) -> Result<Vec<String>, String> {
    let sink = sink_for(&app);
    helix_core::activity::restore_inbox_action_item(&db, Some(&acp_manager), Some(&sink), &item_id)
        .await
}

#[tauri::command]
pub async fn clear_dismissed_inbox_action_items(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<u64, String> {
    let sink = sink_for(&app);
    helix_core::activity::clear_dismissed_inbox_action_items(&db, Some(&acp_manager), Some(&sink))
        .await
}

#[tauri::command]
pub async fn list_acted_captain_cards(
    db: State<'_, Db>,
    session_id: Option<String>,
) -> Result<Vec<helix_core::activity::ActedCaptainCardRecord>, String> {
    helix_core::activity::list_acted_captain_cards(&db, session_id.as_deref()).await
}

#[tauri::command]
pub async fn mark_captain_card_acted(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    message_id: String,
    selected_label: Option<String>,
) -> Result<helix_core::activity::ActedCaptainCardRecord, String> {
    let sink = sink_for(&app);
    helix_core::activity::mark_captain_card_acted(
        &db,
        Some(&acp_manager),
        Some(&sink),
        &session_id,
        &message_id,
        selected_label.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn resolve_permission_action(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    let sink = sink_for(&app);
    helix_core::activity::resolve_permission_action(
        &db,
        &acp_manager,
        Some(&sink),
        &request_id,
        &decision,
    )
    .await
}

#[tauri::command]
pub async fn answer_session_question(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    answer: String,
) -> Result<helix_core::activity::AnswerQuestionResult, String> {
    let sink = sink_for(&app);
    helix_core::activity::answer_session_question(
        &db,
        &acp_manager,
        Some(sink),
        &session_id,
        &answer,
    )
    .await
}

#[tauri::command]
pub async fn reply_to_notification(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    notification_id: String,
    message: String,
) -> Result<helix_core::activity::ReplyNotificationResult, String> {
    let sink = sink_for(&app);
    helix_core::activity::reply_to_notification(
        &db,
        &acp_manager,
        Some(sink),
        &notification_id,
        &message,
    )
    .await
}

#[tauri::command]
pub async fn list_notifications(
    db: State<'_, Db>,
    filter: Option<helix_core::notifications::ListNotificationsFilter>,
) -> Result<Vec<helix_core::notifications::Notification>, String> {
    helix_core::notifications::list_notifications(&db, filter.unwrap_or_default()).await
}

#[tauri::command]
pub async fn create_notification(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::notifications::CreateNotificationInput,
) -> Result<helix_core::notifications::Notification, String> {
    let sink = sink_for(&app);
    let notif = helix_core::notifications::create_notification(&db, Some(&sink), input).await?;
    if let Some(ref pid) = notif.project_id {
        helix_core::activity::emit_project_activity_updated(&db, &acp_manager, Some(&sink), pid)
            .await;
    }
    Ok(notif)
}

#[tauri::command]
pub async fn mark_notification_read(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
) -> Result<helix_core::notifications::Notification, String> {
    let sink = sink_for(&app);
    helix_core::notifications::mark_notification_read(&db, Some(&sink), &id).await
}

#[tauri::command]
pub async fn mark_all_notifications_read(
    app: AppHandle,
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<u64, String> {
    let sink = sink_for(&app);
    helix_core::notifications::mark_all_notifications_read(&db, Some(&sink), project_id.as_deref())
        .await
}

#[tauri::command]
pub async fn dismiss_notification(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<helix_core::notifications::Notification, String> {
    let sink = sink_for(&app);
    helix_core::notifications::dismiss_notification(&db, Some(&acp_manager), Some(&sink), &id).await
}

#[tauri::command]
pub async fn dismiss_all_notifications(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    project_id: Option<String>,
) -> Result<u64, String> {
    let sink = sink_for(&app);
    helix_core::notifications::dismiss_all_notifications(
        &db,
        Some(&acp_manager),
        Some(&sink),
        project_id.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn snooze_session(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    snoozed_until: String,
) -> Result<Session, String> {
    let parsed_until = chrono::DateTime::parse_from_rfc3339(snoozed_until.trim())
        .map_err(|e| format!("Invalid snoozed_until RFC3339 timestamp: {}", e))?
        .with_timezone(&chrono::Utc);
    let sink = sink_for(&app);
    helix_core::notifications::snooze_session(
        &db,
        &acp_manager,
        Some(&sink),
        &session_id,
        parsed_until,
    )
    .await
}

#[tauri::command]
pub async fn unsnooze_session(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<Session, String> {
    let sink = sink_for(&app);
    helix_core::notifications::unsnooze_session(&db, &acp_manager, Some(&sink), &session_id).await
}

// ---------------------------------------------------------------------------
// Messaging Connectors (Phase 1: #40)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_messaging_connectors(
    db: State<'_, Db>,
) -> Result<Vec<helix_core::connectors::MessagingConnectorRecord>, String> {
    helix_core::connectors::list_connectors(&db).await
}

#[tauri::command]
pub async fn create_messaging_connector(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    input: helix_core::connectors::CreateMessagingConnectorInput,
) -> Result<helix_core::connectors::MessagingConnectorRecord, String> {
    let record = helix_core::connectors::create_connector(&db, input).await?;
    if record.enabled && acp_manager.connector_manager.has_factory(&record.platform).await {
        let sink = sink_for(&app);
        let _ = acp_manager
            .connector_manager
            .start_connector(&db, acp_manager.secret_store.clone(), &record.id, Some(sink))
            .await;
    }
    Ok(record)
}

#[tauri::command]
pub async fn update_messaging_connector(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
    input: helix_core::connectors::UpdateMessagingConnectorInput,
) -> Result<helix_core::connectors::MessagingConnectorRecord, String> {
    let sink = sink_for(&app);
    let record =
        helix_core::connectors::update_connector_with_sink(&db, Some(&sink), &id, input).await?;
    if record.enabled {
        if acp_manager.connector_manager.has_factory(&record.platform).await {
            let _ = acp_manager
                .connector_manager
                .restart_connector(&db, acp_manager.secret_store.clone(), &record.id, Some(sink))
                .await;
        }
    } else {
        let _ = acp_manager
            .connector_manager
            .stop_connector(&db, &record.id, Some(&sink))
            .await;
    }
    Ok(record)
}

#[tauri::command]
pub async fn delete_messaging_connector(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<(), String> {
    acp_manager.connector_manager.remove_connector_state(&id).await;
    helix_core::connectors::delete_connector(&db, &id).await
}

#[tauri::command]
pub async fn test_messaging_connector(
    app: AppHandle,
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    id: String,
) -> Result<helix_core::connectors::ConnectorTestResult, String> {
    let sink = sink_for(&app);
    acp_manager
        .connector_manager
        .test_connector(&db, acp_manager.secret_store.clone(), &id, Some(sink))
        .await
}

#[tauri::command]
pub async fn start_connector_pairing(
    db: State<'_, Db>,
    connector_id: String,
    ttl_seconds: Option<i64>,
) -> Result<helix_core::connectors::ConnectorPairingCode, String> {
    helix_core::connectors::create_pairing_code(&db, &connector_id, ttl_seconds).await
}

#[tauri::command]
pub async fn list_connector_allowed_senders(
    db: State<'_, Db>,
    connector_id: String,
) -> Result<Vec<helix_core::connectors::ConnectorAllowedSender>, String> {
    helix_core::connectors::list_allowed_senders(&db, &connector_id).await
}

#[tauri::command]
pub async fn add_connector_allowed_sender(
    db: State<'_, Db>,
    connector_id: String,
    input: helix_core::connectors::AddConnectorAllowedSenderInput,
) -> Result<helix_core::connectors::ConnectorAllowedSender, String> {
    helix_core::connectors::add_allowed_sender(&db, &connector_id, input).await
}

#[tauri::command]
pub async fn remove_connector_allowed_sender(
    db: State<'_, Db>,
    connector_id: String,
    sender_id: String,
) -> Result<(), String> {
    helix_core::connectors::remove_allowed_sender(&db, &connector_id, &sender_id).await
}

#[tauri::command]
pub async fn list_connector_events(
    db: State<'_, Db>,
    connector_id: String,
    limit: Option<i64>,
) -> Result<Vec<helix_core::connectors::ConnectorEvent>, String> {
    helix_core::connectors::list_connector_events(&db, &connector_id, limit).await
}

#[tauri::command]
pub async fn list_connector_statuses(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
) -> Result<Vec<helix_core::connectors::ConnectorStatus>, String> {
    acp_manager.connector_manager.list_statuses(&db).await
}

#[tauri::command]
pub async fn screen_get_status(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::desktop::ScreenStatus, String> {
    service::screen_get_status(&db, &acp_manager, &session_id).await
}

#[tauri::command]
pub async fn screen_start(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
    resolution: Option<String>,
) -> Result<helix_core::desktop::ScreenStatus, String> {
    service::screen_start(&db, &acp_manager, &session_id, resolution).await
}

#[tauri::command]
pub async fn screen_stop(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::desktop::ScreenStatus, String> {
    service::screen_stop(&db, &acp_manager, &session_id).await
}

#[tauri::command]
pub async fn screen_get_ws_url(
    db: State<'_, Db>,
    acp_manager: State<'_, Arc<AcpSessionManager>>,
    session_id: String,
) -> Result<helix_core::desktop::ScreenWsConnectionInfo, String> {
    service::screen_get_ws_url(&db, &acp_manager, &session_id).await
}
