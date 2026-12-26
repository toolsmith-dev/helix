use helix_acp_harness_lib::acp::protocol::{
    parse_session_update_notification, InitializeParams, InitializeResult, PermissionRequestParams,
    PromptContentBlock, SessionNewParams, SessionNewResult, SessionPromptParams,
    SessionPromptResult, SessionUpdate, SetConfigOptionParams,
};

#[test]
fn serializes_initialize_params_with_numeric_protocol_version() {
    let params = InitializeParams::default_for("helix");
    let json = serde_json::to_value(&params).unwrap();
    assert_eq!(json["protocolVersion"], 1);
    assert_eq!(json["clientInfo"]["name"], "helix");
    assert_eq!(json["clientCapabilities"]["terminal"], true);
}

#[test]
fn deserializes_initialize_result_minimal_and_full() {
    let full = serde_json::json!({
        "protocolVersion": 1,
        "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.3" },
        "agentCapabilities": { "loadSession": true }
    });
    let parsed_full: InitializeResult = serde_json::from_value(full).unwrap();
    assert_eq!(parsed_full.protocol_version, serde_json::json!(1));
    assert_eq!(
        parsed_full.agent_info.unwrap().name,
        "Antigravity ACP Server"
    );

    let minimal = serde_json::json!({
        "protocolVersion": "1"
    });
    let parsed_min: InitializeResult = serde_json::from_value(minimal).unwrap();
    assert!(parsed_min.agent_info.is_none());
    assert!(parsed_min.agent_capabilities.is_none());
}

#[test]
fn serializes_session_new_params() {
    let params = SessionNewParams {
        cwd: "C:\\dev\\helix-acp".to_string(),
        mcp_servers: vec![],
    };
    let json = serde_json::to_value(&params).unwrap();
    assert_eq!(json["cwd"], "C:\\dev\\helix-acp");
    assert_eq!(json["mcpServers"], serde_json::json!([]));
}

#[test]
fn serializes_session_prompt_params() {
    let params = SessionPromptParams {
        session_id: "sess-1".to_string(),
        prompt: vec![
            PromptContentBlock::text("hello"),
            PromptContentBlock::image("AQID", "image/png"),
            PromptContentBlock::audio("BAUG", "audio/wav"),
            PromptContentBlock::embedded_text_resource(
                "file:///tmp/notes.txt",
                Some("text/plain".to_string()),
                "hi",
            ),
            PromptContentBlock::embedded_blob_resource(
                "file:///tmp/doc.pdf",
                Some("application/pdf".to_string()),
                "JVBERi0=",
            ),
        ],
    };
    let json = serde_json::to_value(&params).unwrap();
    assert_eq!(json["sessionId"], "sess-1");
    assert_eq!(json["prompt"][0]["type"], "text");
    assert_eq!(json["prompt"][0]["text"], "hello");
    assert_eq!(json["prompt"][1]["type"], "image");
    assert_eq!(json["prompt"][1]["data"], "AQID");
    assert_eq!(json["prompt"][1]["mimeType"], "image/png");
    assert_eq!(json["prompt"][2]["type"], "audio");
    assert_eq!(json["prompt"][2]["data"], "BAUG");
    assert_eq!(json["prompt"][2]["mimeType"], "audio/wav");
    assert_eq!(json["prompt"][3]["type"], "resource");
    assert_eq!(json["prompt"][3]["resource"]["uri"], "file:///tmp/notes.txt");
    assert_eq!(json["prompt"][3]["resource"]["text"], "hi");
    assert_eq!(json["prompt"][4]["type"], "resource");
    assert_eq!(json["prompt"][4]["resource"]["uri"], "file:///tmp/doc.pdf");
    assert_eq!(json["prompt"][4]["resource"]["blob"], "JVBERi0=");
}

#[test]
fn deserializes_session_prompt_result_without_content() {
    let json = serde_json::json!({
        "stopReason": "end_turn",
        "usage": { "totalTokens": 42 }
    });
    let parsed: SessionPromptResult = serde_json::from_value(json).unwrap();
    assert!(parsed.content.is_none());
    assert_eq!(parsed.stop_reason.as_deref(), Some("end_turn"));
}

#[test]
fn parses_session_update_notifications() {
    let chunk = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello there, friend!"}}}}"#;
    assert_eq!(
        parse_session_update_notification(chunk),
        Some(SessionUpdate::TextDelta {
            delta: "Hello there, friend!".to_string()
        })
    );

    let user_chunk = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"hi"}}}}"#;
    assert_eq!(
        parse_session_update_notification(user_chunk),
        Some(SessionUpdate::UserTextDelta {
            delta: "hi".to_string()
        })
    );

    let info_update = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"session_info_update","title":"Test"}}}"#;
    assert_eq!(
        parse_session_update_notification(info_update),
        Some(SessionUpdate::SessionInfo {
            title: Some("Test".to_string())
        })
    );

    let legacy_delta = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"type":"textDelta","delta":"hi"}}}"#;
    assert_eq!(
        parse_session_update_notification(legacy_delta),
        Some(SessionUpdate::TextDelta {
            delta: "hi".to_string()
        })
    );

    let legacy_err = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"type":"error","message":"boom"}}}"#;
    assert_eq!(
        parse_session_update_notification(legacy_err),
        Some(SessionUpdate::Error {
            message: "boom".to_string()
        })
    );

    assert_eq!(parse_session_update_notification("not json"), None);

    let thought = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Thinking..."}}}}"#;
    assert_eq!(
        parse_session_update_notification(thought),
        Some(SessionUpdate::ThoughtDelta {
            delta: "Thinking...".to_string()
        })
    );
}

#[test]
fn parses_session_new_config_options_and_legacy_fallback() {
    let with_options = serde_json::json!({
        "sessionId": "s1",
        "configOptions": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "gemini-4-neon",
                "options": [{"value": "gemini-4-neon", "name": "Gemini 4 Neon"}]
            }
        ]
    });
    let parsed: SessionNewResult = serde_json::from_value(with_options).unwrap();
    let resolved = parsed.resolved_config_options();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].id, "model");
    assert_eq!(resolved[0].current_value, "gemini-4-neon");

    let legacy = serde_json::json!({
        "sessionId": "s2",
        "models": {
            "currentModelId": "m1",
            "availableModels": [{"modelId": "m1", "name": "Model One"}]
        },
        "modes": {
            "currentModeId": "default",
            "availableModes": [{"id": "default", "name": "Default", "description": "Standard"}]
        }
    });
    let parsed_legacy: SessionNewResult = serde_json::from_value(legacy).unwrap();
    let resolved_legacy = parsed_legacy.resolved_config_options();
    assert_eq!(resolved_legacy.len(), 2);
    assert_eq!(resolved_legacy[0].id, "model");
    assert_eq!(resolved_legacy[0].current_value, "m1");
    assert_eq!(resolved_legacy[1].id, "mode");
    assert_eq!(resolved_legacy[1].current_value, "default");
}

#[test]
fn serializes_set_config_option_params() {
    let params = SetConfigOptionParams {
        session_id: "s1".to_string(),
        config_id: "thought_level".to_string(),
        value: "medium".to_string(),
    };
    let json = serde_json::to_value(&params).unwrap();
    assert_eq!(json["sessionId"], "s1");
    assert_eq!(json["configId"], "thought_level");
    assert_eq!(json["value"], "medium");
}

#[test]
fn parses_tool_call_updates_and_permission_request_params() {
    let tc = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"call_1","name":"run_command","title":"List files","status":"in_progress","kind":"execute","rawInput":{"CommandLine":"dir C:\\temp"}}}}"#;
    assert_eq!(
        parse_session_update_notification(tc),
        Some(SessionUpdate::ToolCall {
            tool_call_id: "call_1".to_string(),
            title: "List files".to_string(),
            name: Some("run_command".to_string()),
            status: "in_progress".to_string(),
            kind: Some("execute".to_string()),
            command: Some("dir C:\\temp".to_string()),
            output: None,
            locations: Vec::new(),
        })
    );

    let tc_update = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_1","name":"run_command","status":"completed","rawOutput":{"stdout":"file1.txt\nfile2.txt"}}}}"#;
    assert_eq!(
        parse_session_update_notification(tc_update),
        Some(SessionUpdate::ToolCall {
            tool_call_id: "call_1".to_string(),
            title: "run_command".to_string(),
            name: Some("run_command".to_string()),
            status: "completed".to_string(),
            kind: None,
            command: None,
            output: Some("file1.txt\nfile2.txt".to_string()),
            locations: Vec::new(),
        })
    );

    let tc_non_shell = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"call_3","name":"read_file","title":"Read App.tsx","status":"in_progress","rawInput":{"path":"src/App.tsx"}}}}"#;
    assert_eq!(
        parse_session_update_notification(tc_non_shell),
        Some(SessionUpdate::ToolCall {
            tool_call_id: "call_3".to_string(),
            title: "Read App.tsx".to_string(),
            name: Some("read_file".to_string()),
            status: "in_progress".to_string(),
            kind: None,
            command: Some("src/App.tsx".to_string()),
            output: None,
            locations: vec!["src/App.tsx".to_string()],
        })
    );

    let tc_content_arr = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_2","name":"read_file","status":"completed","content":[{"type":"content","content":{"type":"text","text":"line 1"}}]}}}"#;
    assert_eq!(
        parse_session_update_notification(tc_content_arr),
        Some(SessionUpdate::ToolCall {
            tool_call_id: "call_2".to_string(),
            title: "read_file".to_string(),
            name: Some("read_file".to_string()),
            status: "completed".to_string(),
            kind: None,
            command: None,
            output: Some("line 1".to_string()),
            locations: Vec::new(),
        })
    );

    let perm_json = serde_json::json!({
        "sessionId": "s1",
        "toolCall": { "name": "run_command", "title": "dir" },
        "options": [
            { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
            { "optionId": "reject", "name": "Reject", "kind": "reject_once" }
        ]
    });
    let perm: PermissionRequestParams = serde_json::from_value(perm_json).unwrap();
    assert_eq!(perm.session_id, "s1");
    assert_eq!(perm.options.len(), 2);
    assert_eq!(perm.options[0].option_id, "allow");
}

#[test]
fn parses_grouped_session_new_config_options() {
    let raw = r#"{
        "sessionId": "8f445c1b-2d45-437e-82bf-5bf28bd4fae8",
        "configOptions": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
                "options": [
                    {
                        "group": "deepseek-official",
                        "name": "DeepSeek",
                        "options": [
                            {"value": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "name": "deepseek-v4-flash"}
                        ]
                    },
                    {
                        "group": "deepseek-account",
                        "name": "DeepSeek Account",
                        "options": [
                            {"value": "[\"deepseek-account\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash"},
                            {"value": "[\"deepseek-account\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro", "description": "Stronger reasoning"}
                        ]
                    }
                ]
            },
            {
                "id": "reasoning_effort",
                "name": "Reasoning effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "high",
                "options": [
                    {"value": "off", "name": "Off"},
                    {"value": "low", "name": "Low"},
                    {"value": "high", "name": "High"},
                    {"value": "max", "name": "Max"}
                ]
            }
        ]
    }"#;

    let res: SessionNewResult = serde_json::from_str(raw).unwrap();
    let opts = res.resolved_config_options();
    assert_eq!(opts.len(), 2);
    assert_eq!(opts[0].id, "model");
    assert_eq!(opts[0].options.len(), 3);
    assert_eq!(opts[0].options[0].name, "deepseek-v4-flash");
    assert_eq!(opts[0].options[0].group.as_deref(), Some("DeepSeek"));
    assert_eq!(opts[0].options[2].name, "DeepSeek-V4-Pro");
    assert_eq!(
        opts[0].options[2].group.as_deref(),
        Some("DeepSeek Account")
    );
    assert_eq!(opts[1].id, "reasoning_effort");
    assert_eq!(opts[1].options.len(), 4);
    assert_eq!(opts[1].options[0].group, None);
}

#[test]
fn parses_available_commands_and_capability_helpers() {
    let cmd_line = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"compact","description":"Compact context","input":{"hint":"optional"}}] }}}"#;
    assert_eq!(
        parse_session_update_notification(cmd_line),
        Some(SessionUpdate::AvailableCommands {
            commands: vec![helix_core::acp::protocol::AvailableCommand {
                name: "compact".to_string(),
                description: "Compact context".to_string(),
                input_hint: Some("optional".to_string()),
            }],
        })
    );

    let init: InitializeResult = serde_json::from_value(serde_json::json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": { "image": true, "audio": true, "embeddedContext": true },
            "sessionCapabilities": { "resume": {} },
            "mcpCapabilities": { "http": true }
        }
    }))
    .unwrap();
    assert!(init.supports_session_resume());
    assert!(init.supports_session_load());
    assert!(init.supports_image_prompts());
    assert!(init.supports_audio_prompts());
    assert!(init.supports_embedded_context());
    assert!(init.supports_mcp_http());

    let init_no_mcp: InitializeResult = serde_json::from_value(serde_json::json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "mcpCapabilities": { "http": false }
        }
    }))
    .unwrap();
    assert!(!init_no_mcp.supports_mcp_http());

    let cancel = helix_core::acp::protocol::SessionCancelParams {
        session_id: "s1".to_string(),
    };
    assert_eq!(serde_json::to_value(&cancel).unwrap()["sessionId"], "s1");

    let resume = helix_core::acp::protocol::SessionResumeParams {
        session_id: "s1".to_string(),
        cwd: "C:\\dev".to_string(),
        mcp_servers: vec![],
    };
    let resume_json = serde_json::to_value(&resume).unwrap();
    assert_eq!(resume_json["sessionId"], "s1");
    assert_eq!(resume_json["cwd"], "C:\\dev");

    let cfg_line = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"opus","options":[{"value":"opus","name":"Opus"}]}]}}}"#;
    match parse_session_update_notification(cfg_line) {
        Some(SessionUpdate::ConfigOptions { config_options }) => {
            assert_eq!(config_options.len(), 1);
            assert_eq!(config_options[0].current_value, "opus");
        }
        other => panic!("expected ConfigOptions, got {:?}", other),
    }
}

#[test]
fn parses_plan_session_update_notification() {
    let plan_line = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"plan","entries":[{"content":"Inspect codebase","status":"completed","priority":"high"},{"content":"Implement feature","status":"in_progress","priority":"medium"},{"content":"Run tests"}]}}}"#;
    match parse_session_update_notification(plan_line) {
        Some(SessionUpdate::Plan { entries }) => {
            assert_eq!(entries.len(), 3);
            assert_eq!(entries[0].content, "Inspect codebase");
            assert_eq!(entries[0].status, "completed");
            assert_eq!(entries[0].priority.as_deref(), Some("high"));
            assert_eq!(entries[1].content, "Implement feature");
            assert_eq!(entries[1].status, "in_progress");
            assert_eq!(entries[2].content, "Run tests");
            assert_eq!(entries[2].status, "pending");
            assert_eq!(entries[2].priority, None);
        }
        other => panic!("expected Plan, got {:?}", other),
    }
}

#[test]
fn serializes_session_resume_params_with_mcp_servers() {
    use helix_acp_harness_lib::acp::protocol::SessionResumeParams;

    let params = SessionResumeParams {
        session_id: "acp-sess-1".to_string(),
        cwd: "C:/repo".to_string(),
        mcp_servers: vec![serde_json::json!({
            "type": "http",
            "name": "helix-browser",
            "url": "http://127.0.0.1:54321/mcp?session_id=s1",
            "headers": []
        })],
    };
    let val = serde_json::to_value(&params).unwrap();
    assert_eq!(val["sessionId"], "acp-sess-1");
    assert_eq!(val["cwd"], "C:/repo");
    assert_eq!(val["mcpServers"][0]["name"], "helix-browser");
}
