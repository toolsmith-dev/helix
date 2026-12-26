use helix_core::acp::protocol::{
    parse_session_update_notification, InitializeResult, SessionListResult, SessionUpdate,
};
use helix_core::db::init_memory_db;
use helix_core::service::{create_agent_connection, import_acp_session, AcpSessionManager};
use serde_json::json;

#[test]
fn initialize_result_detects_session_list_capability() {
    let with_list: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "sessionCapabilities": {
                "list": {},
                "resume": {}
            }
        }
    }))
    .unwrap();
    assert!(with_list.supports_session_list());

    let without_list: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "sessionCapabilities": {
                "resume": {}
            }
        }
    }))
    .unwrap();
    assert!(!without_list.supports_session_list());
}

#[test]
fn parses_user_message_chunk_and_session_list_result() {
    let line = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "acp-1",
            "update": {
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "Hello from CLI" }
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&line) {
        Some(SessionUpdate::UserTextDelta { delta }) => assert_eq!(delta, "Hello from CLI"),
        other => panic!("expected UserTextDelta, got {:?}", other),
    }

    let list_res: SessionListResult = serde_json::from_value(json!({
        "sessions": [
            {
                "sessionId": "s-1",
                "cwd": "C:\\dev\\helix-acp",
                "title": "Fix bug",
                "updatedAt": "2026-12-13T17:00:00Z"
            },
            {
                "sessionId": "s-2",
                "cwd": "C:\\dev\\other"
            }
        ],
        "nextCursor": "cursor-2"
    }))
    .unwrap();

    assert_eq!(list_res.sessions.len(), 2);
    assert_eq!(list_res.sessions[0].title.as_deref(), Some("Fix bug"));
    assert_eq!(list_res.sessions[1].title, None);
    assert_eq!(list_res.next_cursor.as_deref(), Some("cursor-2"));
}

#[tokio::test]
async fn import_acp_session_creates_and_deduplicates_by_acp_session_id() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = AcpSessionManager::default();
    let agent = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let created = import_acp_session(
        &db,
        &acp_manager,
        None,
        agent.id.clone(),
        "01a26c03-d97c-76e5-81b5-642078f68493".to_string(),
        None,
        Some("C:\\dev\\helix-acp".to_string()),
    )
    .await
    .unwrap();

    assert_eq!(
        created.acp_session_id.as_deref(),
        Some("01a26c03-d97c-76e5-81b5-642078f68493")
    );
    assert_eq!(created.title, "helix-acp (01a26c03)");

    let second = import_acp_session(
        &db,
        &acp_manager,
        None,
        agent.id,
        "01a26c03-d97c-76e5-81b5-642078f68493".to_string(),
        Some("Different Title".to_string()),
        None,
    )
    .await
    .unwrap();

    assert_eq!(second.id, created.id);
}
