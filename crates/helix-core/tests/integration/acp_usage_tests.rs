use helix_core::acp::protocol::{
    parse_session_update_notification, SessionPromptResult, SessionUpdate,
};
use serde_json::json;

#[test]
fn deserializes_session_prompt_result_with_usage() {
    let raw = json!({
        "stopReason": "end_turn",
        "usage": {
            "inputTokens": 1200,
            "outputTokens": 300,
            "cachedReadTokens": 900,
            "totalTokens": 1500
        }
    })
    .to_string();

    let parsed: SessionPromptResult = serde_json::from_str(&raw).unwrap();
    assert_eq!(parsed.stop_reason.as_deref(), Some("end_turn"));
    let usage = parsed.usage.expect("usage should be parsed");
    assert_eq!(usage["inputTokens"], 1200);
    assert_eq!(usage["outputTokens"], 300);
    assert_eq!(usage["cachedReadTokens"], 900);
    assert_eq!(usage["totalTokens"], 1500);
}

#[test]
fn parses_usage_update_notification() {
    let line = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "acp-1",
            "update": {
                "sessionUpdate": "usage_update",
                "used": 4000,
                "size": 100000
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&line) {
        Some(SessionUpdate::Usage { usage }) => {
            assert_eq!(usage["used"], 4000);
            assert_eq!(usage["size"], 100000);
        }
        other => panic!("expected Usage, got {:?}", other),
    }
}
