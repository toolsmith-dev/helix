use helix_core::acp::protocol::{
    normalize_subagent_status, parse_session_update_envelope, parse_session_update_notification,
    SessionUpdate, SubagentStateSnapshot,
};
use helix_core::db::init_db_at;
use helix_core::service::{
    append_subagent_output, apply_subagent_prompt, apply_subagent_update,
    finalize_turn_subagents, finalize_turn_tool_calls, parse_detached_subagent_json,
    parse_omp_subagent_transcript_jsonl, parse_subagent_transcript_jsonl,
    parse_swarm_members_json, read_swarm_members_for_session, reconcile_swarm_member_status,
    PersistedSubagent, PersistedToolCall, SwarmMemberSnapshot, MAX_LIVE_SUBAGENT_FIELD_BYTES,
};
use serde_json::json;

#[test]
fn parses_subagent_update_with_full_fields_and_patch_semantics() {
    let full = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "parent-1",
            "update": {
                "sessionUpdate": "subagent_update",
                "sessionId": "child-1",
                "title": "Code Reviewer",
                "description": "Reviews the diff",
                "cwd": "/repo",
                "state": {
                    "state": "running"
                }
            }
        }
    })
    .to_string();

    let env = parse_session_update_envelope(&full).expect("expected envelope");
    assert_eq!(env.session_id.as_deref(), Some("parent-1"));
    assert_eq!(
        env.update,
        SessionUpdate::SubagentUpdate {
            session_id: "child-1".to_string(),
            parent_session_id: Some("parent-1".to_string()),
            title: Some(Some("Code Reviewer".to_string())),
            description: Some(Some("Reviews the diff".to_string())),
            cwd: Some(Some("/repo".to_string())),
            state: Some(Some(SubagentStateSnapshot {
                state: "running".to_string(),
                stop_reason: None,
                error: None,
            })),
            output: None,
        }
    );

    // Patch: omitted title/description/cwd -> None; null state -> Some(None)
    let patch_clear = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "parent-1",
            "update": {
                "sessionUpdate": "subagent_update",
                "sessionId": "child-1",
                "description": null,
                "state": null
            }
        }
    })
    .to_string();

    let parsed = parse_session_update_notification(&patch_clear).expect("expected update");
    assert_eq!(
        parsed,
        SessionUpdate::SubagentUpdate {
            session_id: "child-1".to_string(),
            parent_session_id: Some("parent-1".to_string()),
            title: None,
            description: Some(None),
            cwd: None,
            state: Some(None),
            output: None,
        }
    );
}

#[test]
fn degrades_malformed_subagent_update_without_session_id_to_unknown() {
    let malformed = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "parent-1",
            "update": {
                "sessionUpdate": "subagent_update",
                "title": "Missing id"
            }
        }
    })
    .to_string();

    let parsed = parse_session_update_notification(&malformed).expect("expected Unknown");
    match parsed {
        SessionUpdate::Unknown { kind, raw } => {
            assert_eq!(kind, "subagent_update");
            assert_eq!(raw.get("title").and_then(|v| v.as_str()), Some("Missing id"));
        }
        other => panic!("expected Unknown, got {:?}", other),
    }
}

#[test]
fn parses_session_message_and_preserves_envelope_session_id() {
    let line = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "child-42",
            "update": {
                "sessionUpdate": "session_message",
                "messageId": "msg-1",
                "senderSessionId": "parent-1",
                "recipientSessionId": "child-42",
                "content": [
                    { "type": "text", "text": "Inspect auth.rs" },
                    { "type": "text", "text": "Report findings" }
                ]
            }
        }
    })
    .to_string();

    let env = parse_session_update_envelope(&line).expect("expected envelope");
    assert_eq!(env.session_id.as_deref(), Some("child-42"));
    assert_eq!(
        env.update,
        SessionUpdate::SessionMessage {
            message_id: "msg-1".to_string(),
            sender_session_id: Some("parent-1".to_string()),
            recipient_session_id: Some("child-42".to_string()),
            text: "Inspect auth.rs\nReport findings".to_string(),
        }
    );
}

#[test]
fn unknown_session_update_and_legacy_type_do_not_drop_silently() {
    let future_update = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "future_extension",
                "foo": 123
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&future_update) {
        Some(SessionUpdate::Unknown { kind, raw }) => {
            assert_eq!(kind, "future_extension");
            assert_eq!(raw.get("foo").and_then(|v| v.as_i64()), Some(123));
        }
        other => panic!("expected Unknown, got {:?}", other),
    }

    let legacy_unknown = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "type": "legacy_custom",
                "bar": true
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&legacy_unknown) {
        Some(SessionUpdate::Unknown { kind, .. }) => assert_eq!(kind, "legacy_custom"),
        other => panic!("expected Unknown, got {:?}", other),
    }
}

#[test]
fn normalizes_subagent_statuses_matching_t3code() {
    let cases = vec![
        (("running", None, None), ("running", None)),
        (("requires_action", None, None), ("running", None)),
        (
            ("idle", Some("error"), Some("boom")),
            ("failed", Some("boom".to_string())),
        ),
        (
            ("idle", Some("refusal"), None),
            (
                "failed",
                Some("The agent refused this request. The agent's next turn won't include this message or its reply.".to_string()),
            ),
        ),
        (
            ("idle", Some("max_tokens"), None),
            (
                "failed",
                Some("The agent stopped because its reply reached the output token limit.".to_string()),
            ),
        ),
        (
            ("idle", Some("max_turn_requests"), None),
            (
                "failed",
                Some("The agent stopped because it reached its request limit for this turn.".to_string()),
            ),
        ),
        (("idle", Some("cancelled"), None), ("cancelled", None)),
        (("unknown", None, None), ("cancelled", None)),
        (("idle", Some("end_turn"), None), ("completed", None)),
    ];

    for ((state, stop_reason, error), (expected_status, expected_msg)) in cases {
        let snap = SubagentStateSnapshot {
            state: state.to_string(),
            stop_reason: stop_reason.map(String::from),
            error: error.map(String::from),
        };
        let (status, msg) = normalize_subagent_status(&snap);
        assert_eq!(status, expected_status, "state={state}, stop={stop_reason:?}");
        assert_eq!(msg, expected_msg, "state={state}, stop={stop_reason:?}");
    }
}

#[test]
fn apply_subagent_update_merges_patches_and_child_output() {
    let mut list: Vec<PersistedSubagent> = Vec::new();

    apply_subagent_update(
        &mut list,
        "child-1",
        Some("parent-1".to_string()),
        Some(Some("Researcher".to_string())),
        Some(Some("Explore codebase".to_string())),
        Some(Some("/repo".to_string())),
        Some(Some(SubagentStateSnapshot {
            state: "running".to_string(),
            stop_reason: None,
            error: None,
        })),
        None,
    );
    apply_subagent_prompt(
        &mut list,
        "child-1",
        Some("parent-1".to_string()),
        "Find all callers".to_string(),
    );
    append_subagent_output(&mut list, "child-1", "Found 3 callers.");

    // Subsequent patch omits title/cwd, clears description, completes with error
    let updated = apply_subagent_update(
        &mut list,
        "child-1",
        None,
        None,
        Some(None),
        None,
        Some(Some(SubagentStateSnapshot {
            state: "idle".to_string(),
            stop_reason: Some("error".to_string()),
            error: Some("Timed out".to_string()),
        })),
        None,
    );

    assert_eq!(list.len(), 1);
    assert_eq!(updated.title.as_deref(), Some("Researcher"));
    assert_eq!(updated.description, None);
    assert_eq!(updated.cwd.as_deref(), Some("/repo"));
    assert_eq!(updated.prompt.as_deref(), Some("Find all callers"));
    assert_eq!(updated.output.as_deref(), Some("Found 3 callers."));
    assert_eq!(updated.status, "failed");
    assert_eq!(updated.error.as_deref(), Some("Timed out"));
}

#[test]
fn live_subagent_fields_cap_output_tail_and_prompt_description_head_utf8_safely() {
    let mut list: Vec<PersistedSubagent> = Vec::new();
    let suffix = "\n... [truncated]";
    let prefix = "... [truncated]\n";

    let huge_output = format!(
        "{}🚀FINAL-OUTPUT",
        "o".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 1024)
    );
    let huge_description = format!(
        "DESC {}END",
        "d".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 512)
    );
    let huge_error = format!(
        "{}🚀ERR",
        "e".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 256)
    );
    let updated = apply_subagent_update(
        &mut list,
        "child-big-output",
        Some("parent-1".to_string()),
        Some(Some("Big Worker".to_string())),
        Some(Some(huge_description)),
        Some(Some("/repo".to_string())),
        Some(Some(SubagentStateSnapshot {
            state: "failed".to_string(),
            stop_reason: Some("error".to_string()),
            error: Some(huge_error),
        })),
        Some(huge_output),
    );

    let output = updated.output.as_deref().expect("capped output");
    assert!(output.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(output.starts_with(prefix));
    assert!(output.ends_with("🚀FINAL-OUTPUT"));
    assert_eq!(output.matches("... [truncated]").count(), 1);

    let description = updated.description.as_deref().expect("capped description");
    assert!(description.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(description.starts_with("DESC "));
    assert!(description.ends_with(suffix));

    let error = updated.error.as_deref().expect("capped error");
    assert!(error.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(error.ends_with(suffix));

    // Prompt keeps the head and stops on a UTF-8 boundary.
    let prompt_prefix = "PROMPT ";
    let prompt_body_budget = MAX_LIVE_SUBAGENT_FIELD_BYTES - suffix.len();
    let mut expected_prompt = String::from(prompt_prefix);
    while expected_prompt.len() + "🚀".len() <= prompt_body_budget {
        expected_prompt.push_str("🚀");
    }
    expected_prompt.push_str(suffix);
    let huge_prompt = format!(
        "{}{}IGNORED-TAIL",
        prompt_prefix,
        "🚀".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES / 2 + 100)
    );
    let prompt_updated = apply_subagent_prompt(
        &mut list,
        "child-big-prompt",
        Some("parent-1".to_string()),
        huge_prompt,
    );
    assert_eq!(prompt_updated.prompt.as_deref(), Some(expected_prompt.as_str()));

    // Repeated accumulated output stays a single capped tail.
    append_subagent_output(
        &mut list,
        "child-big-output",
        &format!("{}🚀TAIL-A", "x".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 300)),
    );
    append_subagent_output(&mut list, "child-big-output", "TAIL-B");
    let accumulated = list
        .iter()
        .find(|s| s.session_id == "child-big-output")
        .and_then(|s| s.output.as_deref())
        .expect("accumulated output");
    assert!(accumulated.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(accumulated.starts_with(prefix));
    assert!(accumulated.ends_with("TAIL-B"));
    assert_eq!(accumulated.matches("... [truncated]").count(), 1);
}

#[test]
fn parses_antigravity_swarm_members_json() {
    let raw = json!({
        "title": "Swarm test",
        "members": {
            "coordinator": {
                "conversation_id": "root-1",
                "role": "coordinator",
                "wake_mode": "working"
            },
            "author": {
                "conversation_id": "conv-author",
                "role": "worker",
                "wake_mode": "working",
                "desired_state": "RUNNING",
                "phase": "RUNNING"
            },
            "reviewer": {
                "conversation_id": "conv-reviewer",
                "role": "worker",
                "wake_mode": "mentions"
            },
            "old-helper": {
                "conversation_id": "conv-old",
                "role": "worker",
                "killed": true
            },
            "paused": {
                "conversation_id": "conv-paused",
                "role": "worker",
                "desired_state": "STOPPED"
            },
            "bad-id": {
                "conversation_id": "../escape",
                "role": "worker",
                "wake_mode": "working"
            }
        }
    })
    .to_string();

    let members = parse_swarm_members_json("root-1", &raw);
    assert_eq!(
        members,
        vec![
            SwarmMemberSnapshot {
                name: "author".to_string(),
                role: "worker".to_string(),
                conversation_id: "conv-author".to_string(),
                status: "running".to_string(),
            },
            SwarmMemberSnapshot {
                name: "old-helper".to_string(),
                role: "worker".to_string(),
                conversation_id: "conv-old".to_string(),
                status: "killed".to_string(),
            },
            SwarmMemberSnapshot {
                name: "paused".to_string(),
                role: "worker".to_string(),
                conversation_id: "conv-paused".to_string(),
                status: "stopped".to_string(),
            },
            SwarmMemberSnapshot {
                name: "reviewer".to_string(),
                role: "worker".to_string(),
                conversation_id: "conv-reviewer".to_string(),
                status: "waiting".to_string(),
            },
        ]
    );
}

#[test]
fn parses_antigravity_detached_subagent_json() {
    let alive = json!({
        "conversationId": "5736c559-a239-4456-a125-9de359599847",
        "subagentDescriptor": {
            "typeName": "research",
            "role": "Backend Auditor"
        },
        "state": "SUBAGENT_STATE_ALIVE"
    })
    .to_string();

    assert_eq!(
        parse_detached_subagent_json("b9be6f2e-7cb4-4498-b23b-c0d582518238", &alive),
        Some(SwarmMemberSnapshot {
            name: "Backend Auditor".to_string(),
            role: "research".to_string(),
            conversation_id: "5736c559-a239-4456-a125-9de359599847".to_string(),
            status: "".to_string(),
        })
    );

    let killed = json!({
        "conversationId": "e4608447-daa3-4847-a14e-275e5087f9c0",
        "subagentDescriptor": {
            "typeName": "research",
            "role": "Frontend Auditor"
        },
        "state": "SUBAGENT_STATE_KILLED"
    })
    .to_string();

    assert_eq!(
        parse_detached_subagent_json("b9be6f2e-7cb4-4498-b23b-c0d582518238", &killed),
        Some(SwarmMemberSnapshot {
            name: "Frontend Auditor".to_string(),
            role: "research".to_string(),
            conversation_id: "e4608447-daa3-4847-a14e-275e5087f9c0".to_string(),
            status: "killed".to_string(),
        })
    );
}

#[tokio::test]
async fn read_swarm_members_for_session_resolves_acp_session_id_from_db() {
    let dir = std::env::temp_dir().join(format!("helix-swarm-db-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("test.db");
    let db = init_db_at(&db_path).await.unwrap();

    sqlx::query(
        "INSERT INTO sessions (id, title, acp_session_id) VALUES ('helix-s1', 'Test', 'acp-root-1')",
    )
    .execute(&db)
    .await
    .unwrap();

    // Non-existent brain dir returns empty Vec without error, confirming ID resolution succeeded
    let members = read_swarm_members_for_session(&db, "helix-s1".to_string())
        .await
        .unwrap();
    assert!(members.is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parses_omp_subagent_transcript_jsonl_for_running_and_done_states() {
    let running_raw = [
        json!({"type": "session", "id": "child-1"}).to_string(),
        json!({
            "type": "message",
            "timestamp": "2026-12-15T15:51:50Z",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "Reading protocol.rs"},
                    {"type": "toolCall", "id": "c1", "name": "read", "arguments": {"path": "protocol.rs"}}
                ]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "timestamp": "2026-12-15T15:51:51Z",
            "message": {
                "role": "toolResult",
                "toolName": "read",
                "content": [{"type": "text", "text": "pub enum SessionUpdate {}"}]
            }
        })
        .to_string(),
    ]
    .join("\n");

    let snap_running = parse_omp_subagent_transcript_jsonl("omp:root:BackendAuditor", &running_raw);
    assert_eq!(snap_running.status, "running");
    assert_eq!(snap_running.entries.len(), 3);
    assert_eq!(snap_running.entries[0].kind, "thought");
    assert_eq!(snap_running.entries[1].kind, "tool");
    assert_eq!(snap_running.entries[1].title, "read");
    assert_eq!(snap_running.entries[2].kind, "output");

    let done_raw = format!(
        "{}\n{}",
        running_raw,
        json!({
            "type": "message",
            "timestamp": "2026-12-15T15:52:00Z",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "- **Summary**: Found all variants."}
                ]
            }
        })
    );
    let snap_done = parse_omp_subagent_transcript_jsonl("omp:root:BackendAuditor", &done_raw);
    assert_eq!(snap_done.status, "done");
    assert_eq!(snap_done.entries.len(), 4);
    assert_eq!(snap_done.entries[3].kind, "response");
    assert_eq!(snap_done.entries[3].text, "- **Summary**: Found all variants.");
}

#[test]
fn parses_devin_and_copilot_subagent_notifications() {
    // Devin child routing via cognition.ai/subagent_context.parentAgentId
    let devin_chunk = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "root-devin",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "Child output"},
                "_meta": {
                    "cognition.ai/subagent_context": {"parentAgentId": "devin-child-1"}
                }
            }
        }
    })
    .to_string();
    let env = parse_session_update_envelope(&devin_chunk).expect("expected devin chunk");
    assert_eq!(env.session_id.as_deref(), Some("devin-child-1"));
    assert_eq!(
        env.update,
        SessionUpdate::TextDelta {
            delta: "Child output".to_string()
        }
    );

    // Devin subagent_started & subagent_completed
    let devin_started = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "root-devin",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-1",
                "title": "Tool",
                "status": "running",
                "_meta": {
                    "cognition.ai/subagent_started": {
                        "agentId": "devin-child-1",
                        "title": "Devin Scout",
                        "task": "Check auth"
                    }
                }
            }
        }
    })
    .to_string();
    match parse_session_update_notification(&devin_started) {
        Some(SessionUpdate::SubagentUpdate {
            session_id,
            title,
            description,
            state,
            ..
        }) => {
            assert_eq!(session_id, "devin-child-1");
            assert_eq!(title, Some(Some("Devin Scout".to_string())));
            assert_eq!(description, Some(Some("Check auth".to_string())));
            assert_eq!(state.unwrap().unwrap().state, "running");
        }
        other => panic!("expected SubagentUpdate, got {:?}", other),
    }

    // Copilot github.com/copilot/sessionEvent subagent.failed
    let copilot_failed = json!({
        "jsonrpc": "2.0",
        "method": "github.com/copilot/sessionEvent",
        "params": {
            "sessionId": "root-copilot",
            "type": "subagent.failed",
            "data": {
                "toolCallId": "tc-cp-1",
                "error": "Worker crashed"
            }
        }
    })
    .to_string();
    match parse_session_update_notification(&copilot_failed) {
        Some(SessionUpdate::SubagentUpdate {
            session_id, state, ..
        }) => {
            assert_eq!(session_id, "copilot-task:tc-cp-1");
            let st = state.unwrap().unwrap();
            assert_eq!(st.stop_reason.as_deref(), Some("error"));
            assert_eq!(st.error.as_deref(), Some("Worker crashed"));
        }
        other => panic!("expected SubagentUpdate, got {:?}", other),
    }

    // Devin subagent_completed with success=true captures summary into output
    let devin_completed = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "root-devin",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "status": "completed",
                "_meta": {
                    "cognition.ai/subagent_completed": {
                        "agentId": "devin-child-1",
                        "success": true,
                        "summary": "Found 14 SessionUpdate variants."
                    }
                }
            }
        }
    })
    .to_string();
    match parse_session_update_notification(&devin_completed) {
        Some(SessionUpdate::SubagentUpdate {
            session_id,
            state,
            output,
            ..
        }) => {
            assert_eq!(session_id, "devin-child-1");
            assert_eq!(state.unwrap().unwrap().stop_reason.as_deref(), Some("end_turn"));
            assert_eq!(output.as_deref(), Some("Found 14 SessionUpdate variants."));
            let mut list = Vec::new();
            let persisted = apply_subagent_update(
                &mut list,
                &session_id,
                None,
                None,
                None,
                None,
                None,
                output,
            );
            assert_eq!(
                persisted.output.as_deref(),
                Some("Found 14 SessionUpdate variants.")
            );
        }
        other => panic!("expected SubagentUpdate, got {:?}", other),
    }
}

#[test]
fn parse_subagent_transcript_handles_swarm_waiting_message_sent_and_step_overwrites() {
    // 1. Swarm worker ending with GENERIC "Waiting for a message..." -> "waiting"
    let swarm_waiting_raw = [
        json!({
            "step_index": 69,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [{"name": "post_message", "args": {"text": "audit done"}}]
        })
        .to_string(),
        json!({
            "step_index": 70,
            "type": "GENERIC",
            "status": "DONE",
            "content": "{\"status\":\"posted\",\"seq\":6}"
        })
        .to_string(),
        json!({
            "step_index": 71,
            "type": "GENERIC",
            "status": "DONE",
            "content": "Waiting for a message that calls on you by name, or on @all posted after #4."
        })
        .to_string(),
    ]
    .join("\n");
    let snap = parse_subagent_transcript_jsonl("worker-1", &swarm_waiting_raw);
    assert_eq!(snap.status, "waiting");

    // 2. Subagent ending with GENERIC "Message sent to ..." -> "done"
    let sent_raw = [
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "RUNNING",
            "tool_calls": [{"name": "send_message", "args": {"to": "parent"}}]
        })
        .to_string(),
        // Step 1 updated to DONE later in transcript -> clears active status
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [{"name": "send_message", "args": {"to": "parent"}}]
        })
        .to_string(),
        json!({
            "step_index": 2,
            "type": "GENERIC",
            "status": "DONE",
            "content": "Message sent to parent-session"
        })
        .to_string(),
    ]
    .join("\n");
    let snap_sent = parse_subagent_transcript_jsonl("sub-1", &sent_raw);
    assert_eq!(snap_sent.status, "done");

    // 3. Empty final PLANNER_RESPONSE with tool_calls: [] and status: DONE -> "done"
    let empty_final_raw = [
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "thinking": "All set.",
            "content": "",
            "tool_calls": []
        })
        .to_string(),
    ]
    .join("\n");
    let snap_empty = parse_subagent_transcript_jsonl("sub-2", &empty_final_raw);
    assert_eq!(snap_empty.status, "done");

    // 4. Still running when last step is PLANNER_RESPONSE with pending tool_calls
    let still_running_raw = [
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [{"name": "read_file", "args": {"path": "a.rs"}}]
        })
        .to_string(),
    ]
    .join("\n");
    let snap_running = parse_subagent_transcript_jsonl("sub-3", &still_running_raw);
    assert_eq!(snap_running.status, "running");
}

#[test]
fn reconcile_swarm_member_status_reconciles_stale_running_and_empty_statuses() {
    // Stale "running" from members.json when session is idle -> "completed" or "waiting"
    assert_eq!(
        reconcile_swarm_member_status("running", Some("running"), false),
        "completed"
    );
    assert_eq!(
        reconcile_swarm_member_status("running", Some("waiting"), false),
        "waiting"
    );
    assert_eq!(
        reconcile_swarm_member_status("running", None, false),
        "completed"
    );
    // Active turn keeps "running"
    assert_eq!(
        reconcile_swarm_member_status("running", Some("waiting"), true),
        "running"
    );

    // Detached SUBAGENT_STATE_ALIVE / OMP empty status uses transcript + session_is_active
    assert_eq!(
        reconcile_swarm_member_status("", Some("done"), true),
        "completed"
    );
    assert_eq!(
        reconcile_swarm_member_status("", Some("waiting"), true),
        "waiting"
    );
    assert_eq!(
        reconcile_swarm_member_status("", Some("running"), true),
        "running"
    );
    assert_eq!(
        reconcile_swarm_member_status("", Some("running"), false),
        "completed"
    );
    assert_eq!(reconcile_swarm_member_status("", None, false), "completed");
    assert_eq!(reconcile_swarm_member_status("", None, true), "running");

    // Explicit terminal statuses are preserved
    assert_eq!(
        reconcile_swarm_member_status("killed", Some("running"), true),
        "killed"
    );
    assert_eq!(
        reconcile_swarm_member_status("stopped", Some("running"), true),
        "stopped"
    );
}

#[test]
fn partial_tool_call_update_omitting_status_emits_empty_status() {
    let partial = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "content": [{"type": "content", "content": {"type": "text", "text": "output"}}]
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&partial) {
        Some(SessionUpdate::ToolCall {
            tool_call_id,
            status,
            ..
        }) => {
            assert_eq!(tool_call_id, "tc-1");
            assert_eq!(status, "");
        }
        other => panic!("expected ToolCall, got {:?}", other),
    }

    let initial = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-2",
                "name": "invoke_subagent"
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&initial) {
        Some(SessionUpdate::ToolCall { status, .. }) => {
            assert_eq!(status, "pending");
        }
        other => panic!("expected ToolCall, got {:?}", other),
    }
}

#[test]
fn parses_string_subagent_state_and_null_state_transitions_running_to_completed() {
    let str_state = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "parent-1",
            "update": {
                "sessionUpdate": "subagent_update",
                "sessionId": "child-str",
                "state": "failed"
            }
        }
    })
    .to_string();

    match parse_session_update_notification(&str_state) {
        Some(SessionUpdate::SubagentUpdate { state, .. }) => {
            let snap = state.unwrap().unwrap();
            assert_eq!(snap.state, "failed");
            assert_eq!(normalize_subagent_status(&snap).0, "failed");
        }
        other => panic!("expected SubagentUpdate, got {:?}", other),
    }

    for (raw, expected) in [
        ("working", "running"),
        ("in_progress", "running"),
        ("pending", "running"),
        ("waiting", "waiting"),
        ("error", "failed"),
        ("cancelled", "cancelled"),
        ("killed", "killed"),
        ("stopped", "stopped"),
        ("completed", "completed"),
    ] {
        let snap = SubagentStateSnapshot {
            state: raw.to_string(),
            stop_reason: None,
            error: None,
        };
        assert_eq!(normalize_subagent_status(&snap).0, expected, "raw={raw}");
    }

    // Null state patch transitions a running subagent to completed
    let mut list = vec![PersistedSubagent {
        session_id: "child-null".to_string(),
        parent_session_id: Some("parent-1".to_string()),
        title: Some("Worker".to_string()),
        description: None,
        cwd: None,
        status: "running".to_string(),
        stop_reason: None,
        error: None,
        prompt: None,
        output: None,
    }];
    let updated = apply_subagent_update(
        &mut list,
        "child-null",
        None,
        None,
        None,
        None,
        Some(None),
        None,
    );
    assert_eq!(updated.status, "completed");
}

#[test]
fn finalize_turn_subagents_and_tool_calls_closes_non_terminal_entries_except_ask_question() {
    let mut subagents = vec![
        PersistedSubagent {
            session_id: "sub-running".to_string(),
            parent_session_id: Some("p1".to_string()),
            title: Some("Runner".to_string()),
            description: None,
            cwd: None,
            status: "running".to_string(),
            stop_reason: None,
            error: None,
            prompt: None,
            output: None,
        },
        PersistedSubagent {
            session_id: "sub-already-done".to_string(),
            parent_session_id: Some("p1".to_string()),
            title: Some("Done".to_string()),
            description: None,
            cwd: None,
            status: "completed".to_string(),
            stop_reason: None,
            error: None,
            prompt: None,
            output: None,
        },
    ];
    let changed = finalize_turn_subagents(&mut subagents, "failed", Some("ACP disconnected"));
    assert_eq!(changed.len(), 1);
    assert_eq!(subagents[0].status, "failed");
    assert_eq!(subagents[0].error.as_deref(), Some("ACP disconnected"));
    assert_eq!(subagents[1].status, "completed");

    let mut calls = vec![
        PersistedToolCall {
            tool_call_id: "tc-sub".to_string(),
            title: "Run invoke_subagent".to_string(),
            name: Some("invoke_subagent".to_string()),
            status: "in_progress".to_string(),
            kind: None,
            command: None,
            output: None,
            pruned: None,
        },
        PersistedToolCall {
            tool_call_id: "tc-ask".to_string(),
            title: "ask_question".to_string(),
            name: Some("ask_question".to_string()),
            status: "pending".to_string(),
            kind: None,
            command: None,
            output: None,
            pruned: None,
        },
    ];
    let finalized_calls = finalize_turn_tool_calls(&mut calls, "completed");
    assert_eq!(finalized_calls.len(), 1);
    assert_eq!(calls[0].status, "completed");
    assert_eq!(calls[1].status, "pending");
}
