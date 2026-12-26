use std::sync::{Arc, Mutex};

use helix_acp_harness_lib::acp::client::AcpClient;
use helix_acp_harness_lib::acp::protocol::SessionUpdate;
use helix_acp_harness_lib::acp::transports::{ServerRequestHandler, TrafficLogger, TransportError};

const MOCK_ACP_SERVER: &str = r#"
import sys, json

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    req_id = req.get("id")
    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "MockACP", "version": "0.1.0"},
                "agentCapabilities": {}
            }
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": "mock-sess-1",
                "configOptions": [
                    {
                        "id": "model",
                        "name": "Model",
                        "type": "select",
                        "currentValue": "m1",
                        "options": [
                            {"value": "m1", "name": "Model 1"},
                            {"value": "m2", "name": "Model 2"}
                        ]
                    }
                ]
            }
        })
    elif method == "session/set_config_option":
        val = req["params"]["value"]
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "configOptions": [
                    {
                        "id": "model",
                        "name": "Model",
                        "type": "select",
                        "currentValue": val,
                        "options": [
                            {"value": "m1", "name": "Model 1"},
                            {"value": "m2", "name": "Model 2"}
                        ]
                    }
                ]
            }
        })
    elif method == "session/prompt":
        sid = req["params"]["sessionId"]
        # Send a server-to-client request to verify client replies without deadlocking
        send({"jsonrpc": "2.0", "id": 99, "method": "fs/read_text_file", "params": {}})
        err_reply = json.loads(sys.stdin.readline())
        assert err_reply["id"] == 99 and "error" in err_reply

        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello "}}
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "world!"}}
            }
        })
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        })
"#;

#[tokio::test]
async fn acp_client_stdio_lifecycle_and_streaming() {
    let client = AcpClient::stdio(
        "python".to_string(),
        vec!["-u".to_string(), "-c".to_string(), MOCK_ACP_SERVER.to_string()],
        None,
    )
    .await
    .expect("spawn mock python ACP server");

    let init = client.initialize().await.expect("initialize");
    assert_eq!(init.agent_info.unwrap().name, "MockACP");

    let new_sess = client
        .session_new("C:\\temp".to_string())
        .await
        .expect("session_new");
    assert_eq!(new_sess.session_id, "mock-sess-1");
    assert_eq!(new_sess.resolved_config_options().len(), 1);
    assert_eq!(new_sess.resolved_config_options()[0].current_value, "m1");

    let updated_opts = client
        .set_config_option(
            "mock-sess-1".to_string(),
            "model".to_string(),
            "m2".to_string(),
        )
        .await
        .expect("set_config_option");
    assert_eq!(updated_opts[0].current_value, "m2");

    let deltas = Arc::new(Mutex::new(Vec::new()));
    let deltas_cb = deltas.clone();
    let res = client
        .prompt_streaming(
            "mock-sess-1".to_string(),
            "Hi".to_string(),
            move |u| {
                if let SessionUpdate::TextDelta { delta } = u {
                    deltas_cb.lock().unwrap().push(delta);
                }
            },
        )
        .await
        .expect("prompt_streaming");

    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(deltas.lock().unwrap().join(""), "Hello world!");

    client.close().await.expect("close");
}

const MOCK_PERMISSION_SERVER: &str = r#"
import sys, json

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    req_id = req.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"sessionId": "perm-sess-1"}})
    elif method == "session/prompt":
        sid = req["params"]["sessionId"]
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "name": "run_command", "title": "dir", "status": "pending", "kind": "execute"}
            }
        })
        send({
            "jsonrpc": "2.0",
            "id": "perm-1",
            "method": "session/request_permission",
            "params": {
                "sessionId": sid,
                "toolCall": {"name": "run_command", "title": "dir"},
                "options": [{"optionId": "allow", "name": "Allow"}]
            }
        })
        reply = json.loads(sys.stdin.readline())
        assert reply["id"] == "perm-1"
        assert reply["result"]["outcome"]["optionId"] == "allow"
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Approved!"}}
            }
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
"#;

#[tokio::test]
async fn acp_client_handles_permission_requests_tool_calls_and_traffic_logs() {
    let client = AcpClient::stdio(
        "python".to_string(),
        vec![
            "-u".to_string(),
            "-c".to_string(),
            MOCK_PERMISSION_SERVER.to_string(),
        ],
        None,
    )
    .await
    .expect("spawn mock permission server");

    client.initialize().await.expect("initialize");
    let new_sess = client.session_new("C:\\temp".to_string()).await.unwrap();

    let tool_calls = Arc::new(Mutex::new(Vec::new()));
    let deltas = Arc::new(Mutex::new(Vec::new()));
    let logs = Arc::new(Mutex::new(Vec::new()));

    let tc_cb = tool_calls.clone();
    let d_cb = deltas.clone();
    let logs_cb = logs.clone();

    let handler: ServerRequestHandler = Arc::new(|method, _params| {
        Box::pin(async move {
            assert_eq!(method, "session/request_permission");
            Ok(serde_json::json!({
                "outcome": { "outcome": "selected", "optionId": "allow" }
            }))
        })
    });
    let logger: TrafficLogger = Arc::new(move |dir, raw| {
        logs_cb.lock().unwrap().push((dir.to_string(), raw.to_string()));
    });

    let res = client
        .prompt_streaming_with_handlers(
            new_sess.session_id,
            "List dir".to_string(),
            move |u| match u {
                SessionUpdate::ToolCall { title, status, .. } => {
                    tc_cb.lock().unwrap().push(format!("{}:{}", title, status));
                }
                SessionUpdate::TextDelta { delta } => {
                    d_cb.lock().unwrap().push(delta);
                }
                _ => {}
            },
            Some(handler),
            Some(logger),
        )
        .await
        .expect("prompt with permission");

    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(tool_calls.lock().unwrap().as_slice(), &["dir:pending"]);
    assert_eq!(deltas.lock().unwrap().join(""), "Approved!");
    assert!(!logs.lock().unwrap().is_empty());

    client.close().await.expect("close");
}

#[tokio::test]
async fn acp_client_reports_stderr_on_early_exit() {
    let client = AcpClient::stdio(
        "python".to_string(),
        vec![
            "-c".to_string(),
            "import sys; sys.stderr.write('boom failure\\n'); sys.stderr.flush()".to_string(),
        ],
        None,
    )
    .await
    .expect("spawn failing process");

    let err = client.initialize().await.unwrap_err();
    match err {
        TransportError::NoResponseDetails(details) => {
            assert!(
                details.contains("boom failure"),
                "expected stderr details, got: {}",
                details
            );
        }
        TransportError::NoResponse => {
            // Also acceptable if stderr task had not flushed before EOF race.
        }
        other => panic!("unexpected error variant: {:?}", other),
    }
    let _ = client.close().await;
}

const MOCK_COMMANDS_SERVER: &str = r#"
import sys, json

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"sessionId": "sess-cmds"}})
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-cmds",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [
                        {"name": "plan", "description": "Create a plan"},
                        {"name": "review", "description": "Review changes"}
                    ]
                }
            }
        })
"#;

#[tokio::test]
async fn acp_client_captures_available_commands_sent_after_session_new() {
    let client = AcpClient::stdio(
        "python".to_string(),
        vec![
            "-u".to_string(),
            "-c".to_string(),
            MOCK_COMMANDS_SERVER.to_string(),
        ],
        None,
    )
    .await
    .expect("spawn mock commands server");

    client.initialize().await.expect("initialize");
    let sess = client.session_new("C:\\temp".to_string()).await.unwrap();
    assert_eq!(sess.session_id, "sess-cmds");

    client.drain_notifications(250).await;
    let cmds = client.available_commands();
    assert_eq!(cmds.len(), 2);
    assert_eq!(cmds[0].name, "plan");
    assert_eq!(cmds[1].name, "review");

    let _ = client.close().await;
}

const MOCK_HUNG_SESSION_NEW_SERVER: &str = r#"
import sys, json, time

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1}})
    elif method == "session/new":
        sys.stderr.write("Plugin discovery complete: hanging on session/new\n")
        sys.stderr.flush()
        time.sleep(30)
"#;

#[tokio::test]
async fn probe_agent_config_options_times_out_with_stderr_when_session_new_hangs() {
    let db = helix_core::db::init_memory_db()
        .await
        .expect("init memory db");
    let config = serde_json::json!({
        "command": "python",
        "args": ["-u", "-c", MOCK_HUNG_SESSION_NEW_SERVER]
    })
    .to_string();
    let agent = helix_core::service::create_agent_connection(
        &db,
        "Hung Agent".to_string(),
        "stdio".to_string(),
        config,
        None,
    )
    .await
    .expect("create agent");

    let acp_manager = helix_core::service::AcpSessionManager::default();
    let start = std::time::Instant::now();
    let err = helix_core::service::probe_agent_config_options_with_timeout(
        &db,
        &acp_manager,
        agent.id,
        None,
        std::time::Duration::from_secs(1),
    )
    .await
    .expect_err("expected timeout error");

    assert!(
        start.elapsed() < std::time::Duration::from_secs(5),
        "probe took too long: {:?}",
        start.elapsed()
    );
    assert!(
        err.contains("session/new timed out"),
        "unexpected error: {}",
        err
    );
    assert!(
        err.contains("Plugin discovery complete: hanging on session/new"),
        "expected stderr context in error: {}",
        err
    );
}
