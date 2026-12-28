use std::sync::{Arc, Mutex as StdMutex};

use chrono::Utc;
use serde_json::Value;

use helix_core::captain::{
    build_captain_live_workspace_state, build_captain_system_prompt, compute_context_percent,
    extract_durable_memories_from_messages, flush_captain_memories_from_thread,
    format_workspace_context_line, rollover_captain_session,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::memory::{resolve_memory_target, MemoryScope};
use helix_core::models::{
    Message, MESSAGE_VISIBILITY_INTERNAL, MESSAGE_VISIBILITY_VISIBLE, SESSION_KIND_CAPTAIN,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};

fn mark_session_active(acp_manager: &AcpSessionManager, session_id: &str) {
    acp_manager.active_turns.lock().unwrap().insert(
        session_id.to_string(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 0,
            streaming_text: Arc::new(StdMutex::new(String::new())),
            streaming_thought: Arc::new(StdMutex::new(String::new())),
            tool_calls: Arc::new(StdMutex::new(Vec::new())),
            plan: Arc::new(StdMutex::new(Vec::new())),
            subagents: Arc::new(StdMutex::new(Vec::new())),
            compactions: Arc::new(StdMutex::new(Vec::new())),
        },
    );
}

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: Arc::clone(&events),
            }),
            events,
        )
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

fn make_message(role: &str, content: &str, visibility: &str) -> Message {
    Message {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: "sess-1".to_string(),
        role: role.to_string(),
        content: content.to_string(),
        attachments: "[]".to_string(),
        visibility: visibility.to_string(),
        metadata_json: None,
        created_at: Utc::now(),
    }
}

async fn insert_pending_question(db: &helix_core::db::Db, session_id: &str, content: &str) {
    let msg = service::create_message(
        db,
        session_id.to_string(),
        "assistant".to_string(),
        content.to_string(),
        None,
    )
    .await
    .expect("create assistant question message");

    sqlx::query(
        "INSERT OR IGNORE INTO pending_session_questions (message_id, session_id, content, created_at, message_rowid) VALUES (?, ?, ?, ?, 1)",
    )
    .bind(&msg.id)
    .bind(session_id)
    .bind(content)
    .bind(Utc::now())
    .execute(db)
    .await
    .expect("insert pending_session_questions");
}

#[tokio::test]
async fn captain_system_prompt_teaches_three_layer_memory_discipline() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let prompt = build_captain_system_prompt(&captain, None);
    assert!(
        prompt.contains("LONG-TERM MEMORY & 3-LAYER CONTEXT"),
        "prompt should include memory section"
    );
    assert!(
        prompt.contains("memory_retain"),
        "prompt should instruct Captain to call memory_retain"
    );
    assert!(
        prompt.contains("memory_recall"),
        "prompt should instruct Captain to call memory_recall"
    );
    assert!(
        prompt.contains("<workspace_state>"),
        "prompt should reference <workspace_state>"
    );
}

#[tokio::test]
async fn build_captain_live_workspace_state_includes_workstreams_attention_and_projects() {
    let db = init_memory_db().await.expect("init db");
    let project = service::create_project(
        &db,
        "helix-acp".to_string(),
        "".to_string(),
        "".to_string(),
        "C:\\dev\\helix-acp".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let child_active = service::create_session(
        &db,
        Some(project.id.clone()),
        "Fix auth middleware".to_string(),
        None,
    )
    .await
    .expect("create active child");
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(&captain.id)
        .bind("feat/auth-middleware")
        .bind(&child_active.id)
        .execute(&db)
        .await
        .expect("attach active child");

    let child_question = service::create_session(
        &db,
        Some(project.id.clone()),
        "Review PR #59".to_string(),
        None,
    )
    .await
    .expect("create question child");
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(&captain.id)
        .bind("review/pr-59")
        .bind(&child_question.id)
        .execute(&db)
        .await
        .expect("attach question child");

    insert_pending_question(&db, &child_question.id, "Should we squash merge PR #59?").await;

    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));
    mark_session_active(&acp_manager, &child_active.id);

    let state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;
    assert!(state.starts_with("<workspace_state>\n"));
    assert!(state.ends_with("</workspace_state>\n\n"));
    assert!(
        state.contains("Fix auth middleware")
            && state.contains("feat/auth-middleware")
            && state.contains("status=running"),
        "expected active running workstream in state:\n{}",
        state
    );
    assert!(
        state.contains("Review PR #59") && state.contains("status=awaiting_answer"),
        "expected awaiting_answer workstream in state:\n{}",
        state
    );
    assert!(
        state.contains("Pending attention:"),
        "expected Pending attention section in state:\n{}",
        state
    );
    assert!(
        state.contains("Projects: helix-acp"),
        "expected workspace projects list in state:\n{}",
        state
    );
}

#[tokio::test]
async fn captain_system_prompt_teaches_context_pressure_compact_nudge() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let prompt = build_captain_system_prompt(&captain, None);
    assert!(
        prompt.contains("CONTEXT PRESSURE & COMPACT NUDGE"),
        "prompt should include compact nudge section"
    );
    assert!(
        prompt.contains("Context: ~N turns · ~X% of window"),
        "prompt should reference the workspace_state context line"
    );
    assert!(
        prompt.contains("~300+ turns") && prompt.contains("~65%+"),
        "prompt should specify compact nudge thresholds"
    );
    assert!(
        prompt.contains("\"label\": \"Compact this thread\", \"prompt\": \"/compact\""),
        "prompt should map Compact this thread to /compact"
    );
    assert!(
        prompt.contains("\"label\": \"Start new thread\", \"prompt\": \"/new\""),
        "prompt should map Start new thread to /new"
    );
    assert!(
        prompt.contains("memory_retain(content, tags: [\"captain\", \"carryover\"])"),
        "prompt should require a memory carryover before starting a new thread"
    );
    assert!(
        prompt.contains("at most once per ~150 turns")
            && prompt.contains("natural pause")
            && prompt.contains("never mid-task"),
        "prompt should enforce anti-nag and natural-pause timing"
    );
}

#[test]
fn compute_context_percent_rounds_thresholds_and_clamps() {
    assert_eq!(compute_context_percent(Some(59499), Some(100000)), Some(59));
    assert_eq!(compute_context_percent(Some(59500), Some(100000)), Some(60));
    assert_eq!(compute_context_percent(Some(79499), Some(100000)), Some(79));
    assert_eq!(compute_context_percent(Some(79500), Some(100000)), Some(80));
    assert_eq!(compute_context_percent(Some(80000), Some(100000)), Some(80));
    assert_eq!(
        compute_context_percent(Some(150000), Some(100000)),
        Some(100)
    );
    assert_eq!(compute_context_percent(Some(-100), Some(100000)), Some(0));
    assert_eq!(compute_context_percent(None, Some(100000)), None);
    assert_eq!(compute_context_percent(Some(50000), None), None);
    assert_eq!(compute_context_percent(Some(50000), Some(0)), None);
}

#[test]
fn format_workspace_context_line_formats_and_clamps() {
    assert_eq!(format_workspace_context_line(0, None), None);
    assert_eq!(
        format_workspace_context_line(12, None).as_deref(),
        Some("Context: ~12 turns")
    );
    assert_eq!(
        format_workspace_context_line(0, Some(50)).as_deref(),
        Some("Context: ~0 turns · ~50% of window")
    );
    assert_eq!(
        format_workspace_context_line(-5, Some(150)).as_deref(),
        Some("Context: ~0 turns · ~100% of window")
    );
}

#[tokio::test]
async fn workspace_state_omits_context_line_without_turn_metrics() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));
    let state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;

    assert!(
        !state.contains("Context:"),
        "expected no context pressure line without metrics:\n{}",
        state
    );
}

#[tokio::test]
async fn workspace_state_includes_context_pressure_line() {
    let db = init_memory_db().await.expect("init db");
    let project = service::create_project(
        &db,
        "helix-acp".to_string(),
        "".to_string(),
        "".to_string(),
        "C:\\dev\\helix-acp".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Project Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    service::record_turn_metric(
        &db,
        helix_core::service::TurnMetricInput {
            session_id: captain.id.clone(),
            project_id: Some(project.id.clone()),
            agent_connection_id: None,
            agent_name: None,
            model_id: None,
            steps: 1,
            llm_ms: 100,
            tool_ms: 0,
            ttft_ms: Some(50),
            input_tokens: 70000,
            output_tokens: 0,
            cached_read_tokens: 0,
            total_tokens: 70000,
            context_used: Some(70000),
            context_size: Some(100000),
            created_at: None,
        },
    )
    .await
    .expect("record turn metric");

    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));
    let state = build_captain_live_workspace_state(&db, &captain, Some(&acp_manager)).await;

    assert!(
        state.contains("Context: ~1 turns · ~70% of window"),
        "expected context pressure line in workspace_state:\n{}",
        state
    );
}

#[test]
fn extract_durable_memories_filters_noise_and_deduplicates() {
    let messages = vec![
        make_message("user", "/compact", MESSAGE_VISIBILITY_VISIBLE),
        make_message("user", "ok", MESSAGE_VISIBILITY_VISIBLE),
        make_message(
            "assistant",
            "Always use SearchableConfigSelect for dropdowns.",
            MESSAGE_VISIBILITY_VISIBLE,
        ),
        make_message(
            "user",
            "Always use SearchableConfigSelect instead of native select.",
            MESSAGE_VISIBILITY_INTERNAL,
        ),
        make_message(
            "user",
            "- Always use **SearchableConfigSelect** instead of native `<select>`.\n- Never commit `.helix-worktrees/` to git.\n- Always use SearchableConfigSelect instead of native <select>.",
            MESSAGE_VISIBILITY_VISIBLE,
        ),
    ];

    let extracted = extract_durable_memories_from_messages(&messages);
    assert_eq!(extracted.len(), 2, "got: {:?}", extracted);
    assert_eq!(
        extracted[0],
        "Always use SearchableConfigSelect instead of native <select>."
    );
    assert_eq!(extracted[1], "Never commit .helix-worktrees/ to git.");
}

#[tokio::test]
async fn flush_captain_memories_retains_and_emits_events_without_duplicates() {
    let db = init_memory_db().await.expect("init db");
    let secret_store = SecretStore::ephemeral();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    service::create_message(
        &db,
        captain.id.clone(),
        "user".to_string(),
        "From now on, prefer slide-overs in Simple Mode instead of tabs.".to_string(),
        None,
    )
    .await
    .expect("add message");

    let (sink, recorded) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let saved1 = flush_captain_memories_from_thread(
        &db,
        &secret_store,
        &captain,
        None,
        Some(&sink_dyn),
        None,
    )
    .await;
    assert_eq!(saved1.len(), 1);
    assert_eq!(saved1[0].session_id, captain.id);
    assert_eq!(saved1[0].source, "auto-flush");
    assert!(saved1[0].content.contains("prefer slide-overs in Simple Mode"));

    let target = resolve_memory_target(&db, &secret_store, &MemoryScope::global())
        .await
        .expect("resolve target");
    let listed = target
        .provider
        .expect("local provider")
        .list(&target.effective_scope, None, 20)
        .await
        .expect("list memories");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, saved1[0].memory_id);

    {
        let evs = recorded.lock().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].0, "captain-memory-saved");
        assert_eq!(evs[0].1["sessionId"], captain.id);
    }

    let saved2 = flush_captain_memories_from_thread(
        &db,
        &secret_store,
        &captain,
        None,
        Some(&sink_dyn),
        None,
    )
    .await;
    assert!(saved2.is_empty());
}

#[tokio::test]
async fn rollover_captain_session_reparents_active_workstreams_and_flushes_memories() {
    let db = init_memory_db().await.expect("init db");
    let project = service::create_project(
        &db,
        "helix-acp".to_string(),
        "".to_string(),
        "".to_string(),
        "C:\\dev\\helix-acp".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let old_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "helix-acp Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create old captain");

    service::create_message(
        &db,
        old_captain.id.clone(),
        "user".to_string(),
        "Remember to always place Rust tests under tests/ rather than inline modules.".to_string(),
        None,
    )
    .await
    .expect("add pref message");

    // 1. Running child -> should be reparented
    let running_child = service::create_session(
        &db,
        Some(project.id.clone()),
        "Running task".to_string(),
        None,
    )
    .await
    .expect("running child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&old_captain.id)
        .bind(&running_child.id)
        .execute(&db)
        .await
        .expect("attach running child");

    // 2. Waiting-for-answer child -> should be reparented
    let waiting_child = service::create_session(
        &db,
        Some(project.id.clone()),
        "Waiting task".to_string(),
        None,
    )
    .await
    .expect("waiting child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&old_captain.id)
        .bind(&waiting_child.id)
        .execute(&db)
        .await
        .expect("attach waiting child");
    insert_pending_question(&db, &waiting_child.id, "Proceed with migration?").await;

    // 3. Idle/completed child -> should STAY on old_captain
    let idle_child = service::create_session(
        &db,
        Some(project.id.clone()),
        "Completed task".to_string(),
        None,
    )
    .await
    .expect("idle child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&old_captain.id)
        .bind(&idle_child.id)
        .execute(&db)
        .await
        .expect("attach idle child");

    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));
    mark_session_active(&acp_manager, &running_child.id);

    let (sink, recorded) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let result = rollover_captain_session(
        &db,
        &acp_manager,
        Some(&sink_dyn),
        old_captain.id.clone(),
        "helix-acp Captain 2".to_string(),
    )
    .await
    .expect("rollover captain");

    assert_eq!(result.session.title, "helix-acp Captain 2");
    assert_eq!(result.session.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(result.session.project_id, Some(project.id.clone()));
    assert_eq!(result.saved_memories.len(), 1);
    assert_eq!(result.saved_memories[0].session_id, result.session.id);

    assert_eq!(result.reparented_workstream_ids.len(), 2);
    assert!(result.reparented_workstream_ids.contains(&running_child.id));
    assert!(result.reparented_workstream_ids.contains(&waiting_child.id));
    assert!(!result.reparented_workstream_ids.contains(&idle_child.id));

    let running_after = service::get_session(&db, running_child.id.clone())
        .await
        .expect("get running");
    let waiting_after = service::get_session(&db, waiting_child.id.clone())
        .await
        .expect("get waiting");
    let idle_after = service::get_session(&db, idle_child.id.clone())
        .await
        .expect("get idle");
    assert_eq!(
        running_after.parent_session_id.as_deref(),
        Some(result.session.id.as_str())
    );
    assert_eq!(
        waiting_after.parent_session_id.as_deref(),
        Some(result.session.id.as_str())
    );
    assert_eq!(
        idle_after.parent_session_id.as_deref(),
        Some(old_captain.id.as_str())
    );

    let evs = recorded.lock().unwrap();
    assert!(
        evs.iter().any(|(name, payload)| {
            name == "captain-memory-saved" && payload["sessionId"] == result.session.id
        }),
        "expected captain-memory-saved event targeted at new Captain"
    );
}
