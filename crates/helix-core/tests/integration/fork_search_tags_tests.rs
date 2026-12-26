use std::sync::{Arc, Mutex as StdMutex};

use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::InitializeResult;
use helix_core::db::{build_fts5_query, init_memory_db, sanitize_tag_color};
use helix_core::service::{
    add_tag_to_session, create_message, create_project, create_session, create_tag, delete_message,
    delete_session, delete_tag, fork_session, list_all_session_tags, list_messages_for_session,
    list_tags, list_tags_for_session, remove_tag_from_session, search_sessions, set_session_tags,
    update_session_title, update_tag, AcpSessionManager, CachedAcpSession,
};
use serde_json::json;

#[test]
fn initialize_result_detects_session_fork_capability() {
    let via_session_caps: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "sessionCapabilities": {
                "fork": {}
            }
        }
    }))
    .unwrap();
    assert!(via_session_caps.supports_session_fork());

    let via_top_level: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "forkSession": true
        }
    }))
    .unwrap();
    assert!(via_top_level.supports_session_fork());

    let unsupported: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "sessionCapabilities": {
                "resume": {}
            }
        }
    }))
    .unwrap();
    assert!(!unsupported.supports_session_fork());
}

#[test]
fn fts5_query_builder_handles_punctuation_and_quotes_safely() {
    assert_eq!(build_fts5_query("   "), None);
    assert_eq!(build_fts5_query("... ---"), None);
    assert_eq!(
        build_fts5_query("auth token"),
        Some("\"auth\"* \"token\"*".to_string())
    );
    assert_eq!(
        build_fts5_query("C++ \"unclosed foo:bar"),
        Some("\"C++\"* \"\"\"unclosed\"* \"foo:bar\"*".to_string())
    );
}

#[test]
fn tag_color_sanitization_validates_hex() {
    assert_eq!(sanitize_tag_color("#FF00aa"), "#ff00aa");
    assert_eq!(sanitize_tag_color("not-a-color"), "#3b82f6");
    assert_eq!(sanitize_tag_color("#123"), "#3b82f6");
}

#[tokio::test]
async fn fts5_search_indexes_titles_messages_updates_and_deletes() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = AcpSessionManager::default();

    let project = create_project(
        &db,
        "Helix Search".to_string(),
        "".to_string(),
        "".to_string(),
        "C:\\dev\\helix".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let s1 = create_session(
        &db,
        Some(project.id.clone()),
        "Kubernetes Deployment Plan".to_string(),
        None,
    )
    .await
    .unwrap();
    let s2 = create_session(&db, None, "Quick Rust Notes".to_string(), None)
        .await
        .unwrap();

    let m1 = create_message(
        &db,
        s1.id.clone(),
        "user".to_string(),
        "How do we configure ingress TLS certificates?".to_string(),
        None,
    )
    .await
    .unwrap();
    let _m2 = create_message(
        &db,
        s1.id.clone(),
        "assistant".to_string(),
        "Use cert-manager with a ClusterIssuer for automatic TLS rotation.".to_string(),
        None,
    )
    .await
    .unwrap();
    // Internal handoff message should NOT appear in FTS5 search results
    let _m_internal = create_message(
        &db,
        s1.id.clone(),
        "handoff".to_string(),
        "{\"summary\":\"secret_internal_handoff_token\"}".to_string(),
        None,
    )
    .await
    .unwrap();
    let _m3 = create_message(
        &db,
        s2.id.clone(),
        "assistant".to_string(),
        "SQLite FTS5 supports fast BM25 ranking and highlighted snippets.".to_string(),
        None,
    )
    .await
    .unwrap();

    // Message content search returns highlighted snippet & message ID
    let hits = search_sessions(&db, "cert-manager".to_string(), Some(10))
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, s1.id);
    assert_eq!(hits[0].project_name.as_deref(), Some("Helix Search"));
    assert_eq!(hits[0].match_kind, "message");
    assert!(hits[0].message_id.is_some());
    assert!(hits[0].snippet.contains("<<HL>>"));

    // Title-only match works when no message contains the term
    let title_hits = search_sessions(&db, "Kubernetes".to_string(), Some(10))
        .await
        .unwrap();
    assert_eq!(title_hits.len(), 1);
    assert_eq!(title_hits[0].session_id, s1.id);
    assert_eq!(title_hits[0].match_kind, "title");
    assert_eq!(title_hits[0].message_id, None);

    // Updating title updates sessions_fts trigger
    update_session_title(&db, s1.id.clone(), "Nomad Cluster Plan".to_string())
        .await
        .unwrap();
    assert!(search_sessions(&db, "Kubernetes".to_string(), Some(10))
        .await
        .unwrap()
        .is_empty());
    let updated_hits = search_sessions(&db, "Nomad".to_string(), Some(10))
        .await
        .unwrap();
    assert_eq!(updated_hits.len(), 1);
    assert_eq!(updated_hits[0].session_id, s1.id);

    // Internal handoff role is not indexed
    assert!(
        search_sessions(&db, "secret_internal_handoff_token".to_string(), Some(10))
            .await
            .unwrap()
            .is_empty()
    );

    // Deleting a message removes it from messages_fts
    delete_message(&db, &acp_manager, m1.id.clone()).await.unwrap();
    assert!(search_sessions(&db, "ingress".to_string(), Some(10))
        .await
        .unwrap()
        .is_empty());

    // Punctuation-heavy query never errors
    let _ = search_sessions(&db, "C++ \"broken:query-test".to_string(), Some(10))
        .await
        .unwrap();

    // Deleting a session cleans up both FTS tables
    delete_session(&db, &acp_manager, s2.id.clone())
        .await
        .unwrap();
    assert!(search_sessions(&db, "BM25".to_string(), Some(10))
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn conversation_tags_crud_assignment_and_cascade() {
    let db = init_memory_db().await.unwrap();

    let project = create_project(
        &db,
        "Tag Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let proj_session = create_session(
        &db,
        Some(project.id.clone()),
        "Fix parser".to_string(),
        None,
    )
    .await
    .unwrap();
    let quick_session = create_session(&db, None, "Quick brainstorm".to_string(), None)
        .await
        .unwrap();

    let bug = create_tag(&db, "Bug".to_string(), "#ef4444".to_string())
        .await
        .unwrap();
    let arch = create_tag(&db, "Architecture".to_string(), "#8b5cf6".to_string())
        .await
        .unwrap();

    // Case-insensitive duplicate rejected
    let dup = create_tag(&db, "bug".to_string(), "#10b981".to_string()).await;
    assert!(dup.is_err());

    // List ordered alphabetically
    let all = list_tags(&db).await.unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].name, "Architecture");
    assert_eq!(all[1].name, "Bug");

    // Assign tags to both project session and Quick Chat
    let assigned_proj = add_tag_to_session(&db, proj_session.id.clone(), bug.id.clone())
        .await
        .unwrap();
    assert_eq!(assigned_proj.len(), 1);
    assert_eq!(assigned_proj[0].id, bug.id);

    let assigned_quick = set_session_tags(
        &db,
        quick_session.id.clone(),
        vec![bug.id.clone(), arch.id.clone()],
    )
    .await
    .unwrap();
    assert_eq!(assigned_quick.len(), 2);

    let all_assignments = list_all_session_tags(&db).await.unwrap();
    assert_eq!(all_assignments.len(), 3);

    // Update tag name & color
    let updated_bug = update_tag(
        &db,
        bug.id.clone(),
        "Critical Bug".to_string(),
        "#f97316".to_string(),
    )
    .await
    .unwrap();
    assert_eq!(updated_bug.name, "Critical Bug");
    assert_eq!(updated_bug.color, "#f97316");

    // Remove tag from one session
    let remaining = remove_tag_from_session(&db, quick_session.id.clone(), arch.id.clone())
        .await
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, bug.id);

    // Delete tag cascades from session_tags
    delete_tag(&db, bug.id.clone()).await.unwrap();
    assert!(list_tags_for_session(&db, proj_session.id.clone())
        .await
        .unwrap()
        .is_empty());
    assert!(list_tags_for_session(&db, quick_session.id.clone())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn fork_session_fallback_copies_history_up_to_turn_and_preserves_original() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = AcpSessionManager::default();

    let project = create_project(
        &db,
        "Fork Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let source = create_session(
        &db,
        Some(project.id.clone()),
        "Refactor Engine".to_string(),
        None,
    )
    .await
    .unwrap();
    let tag = create_tag(&db, "Refactor".to_string(), "#10b981".to_string())
        .await
        .unwrap();
    add_tag_to_session(&db, source.id.clone(), tag.id.clone())
        .await
        .unwrap();

    let m1 = create_message(
        &db,
        source.id.clone(),
        "user".to_string(),
        "Step 1 question".to_string(),
        None,
    )
    .await
    .unwrap();
    let m2 = create_message(
        &db,
        source.id.clone(),
        "assistant".to_string(),
        "Step 1 answer".to_string(),
        None,
    )
    .await
    .unwrap();
    let _m3 = create_message(
        &db,
        source.id.clone(),
        "user".to_string(),
        "Step 2 question".to_string(),
        None,
    )
    .await
    .unwrap();
    let _m4 = create_message(
        &db,
        source.id.clone(),
        "assistant".to_string(),
        "Step 2 answer".to_string(),
        None,
    )
    .await
    .unwrap();

    // Fork at m2 (first completed assistant turn)
    let forked = fork_session(&db, &acp_manager, source.id.clone(), Some(m2.id.clone()), None)
        .await
        .unwrap();

    assert!(!forked.used_native_fork);
    assert_eq!(forked.copied_message_count, 2);
    assert_ne!(forked.session.id, source.id);
    assert_eq!(forked.session.title, "Refactor Engine (Fork)");
    assert_eq!(forked.session.project_id, source.project_id);
    assert_eq!(forked.session.parent_session_id, None);
    assert_eq!(forked.session.acp_session_id, None);
    assert_eq!(forked.session.pending_context_mode.as_deref(), Some("full"));

    let forked_msgs = list_messages_for_session(&db, forked.session.id.clone())
        .await
        .unwrap();
    assert_eq!(forked_msgs.len(), 2);
    assert_eq!(forked_msgs[0].content, m1.content);
    assert_eq!(forked_msgs[1].content, m2.content);
    assert_ne!(forked_msgs[0].id, m1.id);

    // Original thread is completely intact
    let orig_msgs = list_messages_for_session(&db, source.id.clone())
        .await
        .unwrap();
    assert_eq!(orig_msgs.len(), 4);

    // Tags were copied to forked session
    let forked_tags = list_tags_for_session(&db, forked.session.id.clone())
        .await
        .unwrap();
    assert_eq!(forked_tags.len(), 1);
    assert_eq!(forked_tags[0].id, tag.id);

    // Unknown message ID returns an error
    let err = fork_session(
        &db,
        &acp_manager,
        source.id.clone(),
        Some("non-existent-msg".to_string()),
        None,
    )
    .await;
    assert!(err.is_err());
}

#[tokio::test]
async fn fork_session_uses_native_acp_session_fork_when_supported() {
    // Spawn a tiny mock ACP agent over stdio using Node (available in this workspace)
    let script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'session/fork') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        sessionId: 'acp-forked-42',
        configOptions: []
      }
    }) + '\n');
  }
});
"#;
    let client = AcpClient::stdio(
        "node".to_string(),
        vec!["-e".to_string(), script.to_string()],
        None,
    )
    .await
    .expect("spawn mock stdio node agent");
    let client = Arc::new(client);

    let db = init_memory_db().await.unwrap();
    let acp_manager = AcpSessionManager::default();

    let source = create_session(&db, None, "Native Fork Source".to_string(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("acp-source-1")
        .bind(&source.id)
        .execute(&db)
        .await
        .unwrap();

    let _m1 = create_message(
        &db,
        source.id.clone(),
        "user".to_string(),
        "Hello".to_string(),
        None,
    )
    .await
    .unwrap();
    let m2 = create_message(
        &db,
        source.id.clone(),
        "assistant".to_string(),
        "Hi there!".to_string(),
        None,
    )
    .await
    .unwrap();

    acp_manager.sessions.lock().await.insert(
        source.id.clone(),
        CachedAcpSession {
            agent_id: "agent-1".to_string(),
            client: client.clone(),
            acp_session_id: "acp-source-1".to_string(),
            config_options: vec![],
            context_sent: true,
            needs_context_reinjection: false,
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
            supports_session_list: false,
            supports_session_load: false,
            supports_session_resume: true,
            supports_session_fork: true,
            working_dir: "C:\\dev\\helix-acp".to_string(),
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );

    let forked = fork_session(&db, &acp_manager, source.id.clone(), Some(m2.id.clone()), None)
        .await
        .unwrap();

    assert!(forked.used_native_fork);
    assert_eq!(forked.session.acp_session_id.as_deref(), Some("acp-forked-42"));
    assert_eq!(forked.session.pending_context_mode, None);
    assert_eq!(forked.copied_message_count, 2);

    let _ = client.close().await;
}
