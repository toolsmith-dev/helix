use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use serde_json::json;

use helix_core::connectors::telegram::{
    build_inline_keyboard, format_workflow_gate_html, format_workflow_gate_resolution_badge,
    TELEGRAM_MAX_CALLBACK_DATA_BYTES,
};
use helix_core::connectors::{
    add_allowed_sender, build_workflow_gate_buttons, create_connector, set_session_origin,
    upsert_thread_binding, AddConnectorAllowedSenderInput, CallbackTokenStore,
    ConnectorCallbackAction, ConnectorRouter, ConnectorTestResult, CreateMessagingConnectorInput,
    InboundCallbackAction, InboundHandler, InboundMessage, MessagingConnector,
    OutboundActionButton, OutboundMessage, OutboundSendResult, UpsertThreadBindingInput,
    BINDING_KIND_SESSION, PERMISSION_POLICY_INTERACTIVE, PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::{EventHub, EventSink};
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{execute_teamwork_dag, resolve_workflow_gate};
use helix_core::teamwork::{
    get_teamwork_run_snapshot, list_teamwork_notes, ResolveWorkflowGateInput,
    WorkflowGateActionOption, WorkflowGateArtifactPreview, WorkflowGateAvailableActions,
    WorkflowGatePayload, WorkflowGateSummaryPill,
};
use helix_core::workflows::{
    compile_and_persist_workflow_run, save_workflow, SaveWorkflowInput, StartWorkflowRunInput,
    WorkflowFormat, WorkflowTargetScope,
};

struct TempDir {
    path: PathBuf,
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let unique = format!(
            "{}-{}-{}-{}",
            prefix,
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &PathBuf {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Default)]
struct RecordingConnector {
    connector_id: String,
    sent: Mutex<Vec<(String, OutboundMessage)>>,
    edited: Mutex<Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)>>,
    callbacks: Mutex<Vec<(String, Option<String>)>>,
    next_msg_id: Mutex<i64>,
}

impl RecordingConnector {
    fn new(connector_id: &str) -> Self {
        Self {
            connector_id: connector_id.to_string(),
            next_msg_id: Mutex::new(100),
            ..Default::default()
        }
    }

    fn sent_snapshot(&self) -> Vec<(String, OutboundMessage)> {
        self.sent.lock().unwrap().clone()
    }

    fn edited_snapshot(&self) -> Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)> {
        self.edited.lock().unwrap().clone()
    }

    fn callbacks_snapshot(&self) -> Vec<(String, Option<String>)> {
        self.callbacks.lock().unwrap().clone()
    }
}

#[async_trait]
impl MessagingConnector for RecordingConnector {
    fn connector_id(&self) -> &str {
        &self.connector_id
    }

    fn platform(&self) -> &str {
        PLATFORM_TELEGRAM
    }

    async fn start(&self) -> Result<(), String> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: true,
            platform: PLATFORM_TELEGRAM.to_string(),
            bot_id: Some("1".to_string()),
            bot_username: Some("helix_gate_test_bot".to_string()),
            display_name: Some("Helix Gate Test".to_string()),
            message: "Connected".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut guard = self.next_msg_id.lock().unwrap();
        *guard += 1;
        let ext_id = guard.to_string();
        self.sent.lock().unwrap().push((ext_id.clone(), msg));
        Ok(OutboundSendResult {
            external_message_id: ext_id,
        })
    }

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        self.edited.lock().unwrap().push((
            chat_id.to_string(),
            message_id.to_string(),
            text.to_string(),
            buttons,
        ));
        Ok(())
    }

    async fn answer_callback(
        &self,
        callback_id: &str,
        text: Option<&str>,
    ) -> Result<(), String> {
        self.callbacks
            .lock()
            .unwrap()
            .push((callback_id.to_string(), text.map(String::from)));
        Ok(())
    }
}

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

fn new_test_acp_manager() -> Arc<AcpSessionManager> {
    let store = Arc::new(SecretStore::with_master_key(
        [0x77; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

fn build_gate_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Release Gate Pipeline
description: Check -> Human Approval Gate -> Finalize Check
version: 1
category: shipping
mode: strict
inputs:
  release_tag:
    type: string
    label: Release Tag
    required: true
stages:
  - id: verify
    name: Automated Checks
    steps:
      - id: run_tests
        kind: check
        title: Unit Test Suite
        command: "{cmd_tests}"
        expect: exit_0
        timeoutSeconds: 60
  - id: approval
    name: Release Sign-Off
    steps:
      - id: approve_release
        kind: human_gate
        title: "Approve Release ${{{{ inputs.release_tag }}}}"
        prompt: |
          Verify check output `${{{{ steps.run_tests.outputs.stdout_tail }}}}` for ${{{{ inputs.release_tag }}}}.
          Approve to continue or request revisions.
        previewArtifacts:
          - docs/spec.md
        actions:
          approve:
            label: Approve & Ship
            next: continue
          rework:
            label: Request Changes
            routeTo: run_tests
          reject:
            label: Abort Release
            next: cancel
        timeoutHours: 24
  - id: ship
    name: Finalize Ship
    steps:
      - id: finalize_ship
        kind: check
        title: Record Ship Decision
        command: "{cmd_ship}"
        expect: exit_0
        timeoutSeconds: 60
"#,
        slug = slug,
        cmd_tests = cmd_echo_stdout("TESTS_OK_${{ inputs.release_tag }}").replace('"', "\\\""),
        cmd_ship = cmd_echo_stdout(
            "DECISION=${{ steps.approve_release.outputs.decision }} NOTE=${{ steps.approve_release.outputs.note }}"
        )
        .replace('"', "\\\""),
    )
}

async fn wait_for_run_status(
    db: &Db,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> helix_core::teamwork::TeamworkRunSnapshot {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = get_teamwork_run_snapshot(db, run_id.to_string())
            .await
            .expect("get snapshot");
        if expected.contains(&snap.run.status.as_str()) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run {} to reach {:?}; current status={} tasks={:?}",
            run_id,
            expected,
            snap.run.status,
            snap.tasks
                .iter()
                .map(|t| (&t.task_key, &t.status))
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

async fn wait_for_sent_count(
    conn: &RecordingConnector,
    min_count: usize,
    timeout_secs: u64,
) -> Vec<(String, OutboundMessage)> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = conn.sent_snapshot();
        if snap.len() >= min_count {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {} sent messages on connector {}, currently have {}",
            min_count,
            conn.connector_id,
            snap.len()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_for_edited_count(
    conn: &RecordingConnector,
    min_count: usize,
    timeout_secs: u64,
) -> Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = conn.edited_snapshot();
        if snap.len() >= min_count {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {} edited messages on connector {}, currently have {}",
            min_count,
            conn.connector_id,
            snap.len()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn find_button_token(msg: &OutboundMessage, label_substring: &str) -> String {
    msg.buttons
        .iter()
        .flatten()
        .find(|b| b.label.contains(label_substring))
        .unwrap_or_else(|| {
            panic!(
                "expected button containing '{}', got {:?}",
                label_substring, msg.buttons
            )
        })
        .callback_data
        .clone()
}

struct GateHarness {
    db: Db,
    acp: Arc<AcpSessionManager>,
    hub_sink: Arc<dyn EventSink>,
    router: ConnectorRouter,
    conn_id: String,
    rec_conn: Arc<RecordingConnector>,
    run_id: String,
    gate_task_id: String,
    _workspace: TempDir,
}

async fn setup_paused_gate_harness(slug: &str) -> GateHarness {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let hub = Arc::new(EventHub::with_default_capacity());
    let hub_sink: Arc<dyn EventSink> = hub.clone();

    acp.connector_manager
        .start_event_listener(db.clone(), hub.subscribe(), Some(hub_sink.clone()))
        .await;

    let workspace = TempDir::new("helix-tg-gate-ws");
    fs::create_dir_all(workspace.path().join("docs")).expect("create docs");
    fs::write(workspace.path().join("docs/spec.md"), "# Release Spec\nReady.")
        .expect("write spec");

    let proj = service::create_project(
        &db,
        "Gate Repo".to_string(),
        String::new(),
        String::new(),
        workspace.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Gate Telegram Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let conn_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Gate Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: Some(proj.id.clone()),
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create connector");

    add_allowed_sender(
        &db,
        &conn_rec.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "5001".to_string(),
            platform_username: Some("releaser".to_string()),
            display_name: Some("Release Lead".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .expect("add sender");

    set_session_origin(&db, &sess.id, &conn_rec.id, PLATFORM_TELEGRAM)
        .await
        .expect("set origin");
    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: conn_rec.id.clone(),
            external_chat_id: "5001".to_string(),
            external_thread_id: Some("42".to_string()),
            session_id: sess.id.clone(),
            binding_kind: Some(BINDING_KIND_SESSION.to_string()),
        },
    )
    .await
    .expect("bind session");

    let rec_conn = Arc::new(RecordingConnector::new(&conn_rec.id));
    acp.connector_manager
        .register_active_connector(&conn_rec.id, rec_conn.clone())
        .await;

    let router = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), Some(hub_sink.clone()));

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some(slug.to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml(slug),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v3.1.0"));

    let (run, _tasks) = compile_and_persist_workflow_run(
        Some(&hub_sink),
        &db,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs,
            project_id: Some(proj.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("compile workflow");

    execute_teamwork_dag(
        Some(hub_sink.clone()),
        db.clone(),
        acp.clone(),
        run.id.clone(),
    )
    .await;

    let snap = wait_for_run_status(&db, &run.id, &["awaiting_gate"], 60).await;
    let gate_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("approve_release task");
    assert_eq!(gate_task.status, "awaiting_gate");

    GateHarness {
        db,
        acp,
        hub_sink,
        router,
        conn_id: conn_rec.id,
        rec_conn,
        run_id: run.id,
        gate_task_id: gate_task.id.clone(),
        _workspace: workspace,
    }
}

#[test]
fn workflow_gate_callback_token_roundtrip_under_64_bytes_and_html_escaping() {
    let store = CallbackTokenStore::new();
    let run_id = "11111111-2222-3333-4444-555555555555".to_string();
    let task_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".to_string();

    let payload = WorkflowGatePayload {
        run_id: run_id.clone(),
        task_id: task_id.clone(),
        task_key: "approve_release".to_string(),
        session_id: Some("sess-1".to_string()),
        workflow_id: Some("wf-1".to_string()),
        workflow_slug: Some("ship-it".to_string()),
        workflow_name: Some("Ship <v2> & Deploy".to_string()),
        stage_id: Some("approval".to_string()),
        stage_name: Some("Sign-Off <Prod>".to_string()),
        title: "Approve <script>alert(1)</script> & Release".to_string(),
        prompt: "Check **diff** & `cargo test` for <tag>.".to_string(),
        summary: Some("Summary".to_string()),
        preview_artifacts: vec![WorkflowGateArtifactPreview {
            path: "docs/spec.md".to_string(),
            name: "spec<1>&2.md".to_string(),
            kind: "markdown".to_string(),
            size_bytes: Some(42),
            snippet: Some("# Spec".to_string()),
            truncated: false,
            exists: true,
        }],
        upstream_outputs: BTreeMap::new(),
        summary_pills: vec![
            WorkflowGateSummaryPill {
                step_id: "tests".to_string(),
                kind: "check".to_string(),
                label: "Cargo Test <all> · Exit 0".to_string(),
                tone: "passed".to_string(),
                detail: None,
                exit_code: Some(0),
                verdict: None,
                iteration: None,
                max_iterations: None,
            },
            WorkflowGateSummaryPill {
                step_id: "review".to_string(),
                kind: "review".to_string(),
                label: "Review: NEEDS_REWORK (2/3)".to_string(),
                tone: "warning".to_string(),
                detail: None,
                exit_code: None,
                verdict: Some("needs_rework".to_string()),
                iteration: Some(2),
                max_iterations: Some(3),
            },
        ],
        available_actions: WorkflowGateAvailableActions {
            approve: WorkflowGateActionOption {
                enabled: true,
                label: "Approve".to_string(),
                route_to: None,
            },
            request_changes: WorkflowGateActionOption {
                enabled: true,
                label: "Request Changes".to_string(),
                route_to: Some("implement".to_string()),
            },
            abort: WorkflowGateActionOption {
                enabled: true,
                label: "Abort".to_string(),
                route_to: None,
            },
        },
        timeout_hours: Some(24),
        created_at: Utc::now(),
    };

    // 1. HTML escaping check
    let html = format_workflow_gate_html(&payload);
    assert!(!html.contains("<script>"), "raw HTML tags must be escaped: {}", html);
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(html.contains("Ship &lt;v2&gt; &amp; Deploy"));
    assert!(html.contains("Sign-Off &lt;Prod&gt;"));
    assert!(html.contains("Cargo Test &lt;all&gt; · Exit 0"));
    assert!(html.contains("spec&lt;1&gt;&amp;2.md"));
    assert!(html.contains("✅"));
    assert!(html.contains("⚠️"));

    // 2. Buttons with request_changes enabled -> 3 buttons across 2 rows, all cb: tokens <= 64 bytes
    let buttons = build_workflow_gate_buttons(&store, "conn-1", &payload);
    assert_eq!(buttons.len(), 2);
    assert_eq!(buttons[0].len(), 2);
    assert_eq!(buttons[1].len(), 1);

    let kb = build_inline_keyboard(&buttons);
    let rows = kb["inline_keyboard"].as_array().expect("inline_keyboard array");
    assert_eq!(rows.len(), 2);

    let all_btns: Vec<&OutboundActionButton> = buttons.iter().flatten().collect();
    assert!(all_btns[0].label.contains("Approve"));
    assert!(all_btns[1].label.contains("Request Changes"));
    assert!(all_btns[2].label.contains("Abort"));

    for (btn, expected_decision) in all_btns.iter().zip(["approve", "request_changes", "abort"]) {
        assert!(CallbackTokenStore::is_token(&btn.callback_data));
        assert!(
            btn.callback_data.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES,
            "callback_data {} exceeds 64 bytes",
            btn.callback_data
        );
        let resolved = store
            .resolve("conn-1", &btn.callback_data)
            .expect("resolve token");
        assert_eq!(
            resolved,
            ConnectorCallbackAction::ResolveWorkflowGate {
                run_id: run_id.clone(),
                task_id: task_id.clone(),
                decision: expected_decision.to_string(),
            }
        );
        // Connector isolation: different connector_id must not resolve the token
        assert!(store.resolve("conn-other", &btn.callback_data).is_none());
    }

    // 3. Buttons when request_changes is disabled -> only Approve & Abort in 1 row
    let mut no_rework = payload.clone();
    no_rework.available_actions.request_changes.enabled = false;
    let buttons_no_rework = build_workflow_gate_buttons(&store, "conn-1", &no_rework);
    assert_eq!(buttons_no_rework.len(), 1);
    assert_eq!(buttons_no_rework[0].len(), 2);
    assert!(buttons_no_rework[0][0].label.contains("Approve"));
    assert!(buttons_no_rework[0][1].label.contains("Abort"));
}

#[tokio::test]
async fn workflow_gate_outbound_dispatch_and_telegram_approve_resumes_dag_idempotently() {
    let h = setup_paused_gate_harness("tg-gate-approve").await;

    // Also verify forward_all_notifications connector receives the gate card alongside bound chat
    let fwd_rec = create_connector(
        &h.db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Ops Forward Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: true,
            mirror_desktop_updates: false,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create forward connector");
    add_allowed_sender(
        &h.db,
        &fwd_rec.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "6002".to_string(),
            platform_username: Some("ops".to_string()),
            display_name: None,
            role: "admin".to_string(),
        },
    )
    .await
    .expect("add ops sender");
    let fwd_conn = Arc::new(RecordingConnector::new(&fwd_rec.id));
    h.acp
        .connector_manager
        .register_active_connector(&fwd_rec.id, fwd_conn.clone())
        .await;

    // Wait for bound connector to receive the outbound workflow gate card
    let sent = wait_for_sent_count(&h.rec_conn, 1, 30).await;
    assert_eq!(sent.len(), 1);
    let (card_msg_id, card_msg) = &sent[0];
    assert_eq!(card_msg.external_chat_id, "5001");
    assert_eq!(card_msg.external_thread_id.as_deref(), Some("42"));
    assert_eq!(card_msg.parse_mode.as_deref(), Some("HTML"));
    assert!(card_msg.text.contains("Approval Needed"));
    assert!(card_msg.text.contains("Release Gate Pipeline"));
    assert!(card_msg.text.contains("Release Sign-Off"));
    assert!(card_msg.text.contains("Approve Release v3.1.0"));
    assert!(card_msg.text.contains("TESTS_OK_v3.1.0"));
    assert!(card_msg.text.contains("Unit Test Suite · Exit 0"));
    assert!(card_msg.text.contains("spec.md"));

    let approve_token = find_button_token(card_msg, "Approve");
    let rework_token = find_button_token(card_msg, "Request Changes");
    let abort_token = find_button_token(card_msg, "Abort");
    for tok in [&approve_token, &rework_token, &abort_token] {
        assert!(CallbackTokenStore::is_token(tok));
        assert!(tok.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);
    }

    // Re-emitting awaiting event for already-tracked bound chat must not send a duplicate to bound chat,
    // while newly-registered forward_all connector receives its card.
    let gate_task = helix_core::teamwork::get_teamwork_task(&h.db, &h.gate_task_id)
        .await
        .expect("gate task");
    let gate_payload: WorkflowGatePayload =
        serde_json::from_str(gate_task.gate_payload_json.as_deref().unwrap()).expect("payload");
    helix_core::teamwork::emit_workflow_gate_awaiting(Some(&h.hub_sink), &gate_payload, None);

    let fwd_sent = wait_for_sent_count(&fwd_conn, 1, 30).await;
    assert_eq!(fwd_sent.len(), 1);
    assert_eq!(fwd_sent[0].1.external_chat_id, "6002");
    assert_eq!(
        h.rec_conn.sent_snapshot().len(),
        1,
        "bound chat must not receive duplicate card for the same active gate pause"
    );

    // User taps Approve in Telegram
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-approve-1".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: approve_token.clone(),
            },
        )
        .await
        .expect("handle approve callback");

    // Callback answered & BOTH Telegram cards edited with Approved (via Telegram) and stripped buttons
    let cbs = h.rec_conn.callbacks_snapshot();
    assert!(
        cbs.iter()
            .any(|(id, txt)| id == "cb-approve-1" && txt.as_deref() == Some("Approved")),
        "expected Approved toast, got {:?}",
        cbs
    );

    let edits = wait_for_edited_count(&h.rec_conn, 1, 30).await;
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].1, *card_msg_id);
    assert!(edits[0].2.contains("Approved"));
    assert!(edits[0].2.contains("via Telegram"));
    assert!(edits[0].2.contains("Approve Release v3.1.0"));
    assert!(matches!(edits[0].3, Some(ref rows) if rows.is_empty()));

    let fwd_edits = wait_for_edited_count(&fwd_conn, 1, 30).await;
    assert_eq!(fwd_edits.len(), 1);
    assert!(fwd_edits[0].2.contains("Approved"));
    assert!(matches!(fwd_edits[0].3, Some(ref rows) if rows.is_empty()));

    // Workflow DAG resumed and completed cleanly
    let final_snap = wait_for_run_status(&h.db, &h.run_id, &["completed"], 60).await;
    let ship_task = final_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "finalize_ship")
        .expect("finalize_ship");
    assert_eq!(ship_task.status, "completed");
    let ship_out = ship_task.outputs_json.as_deref().unwrap_or("");
    assert!(
        ship_out.contains("DECISION=approve"),
        "expected downstream check to see approve decision, got: {}",
        ship_out
    );

    // Duplicate tap on Approve must be idempotent ("Already resolved") and not clobber the edited card
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-approve-dup".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: approve_token,
            },
        )
        .await
        .expect("handle duplicate approve callback");

    let cbs_after = h.rec_conn.callbacks_snapshot();
    assert!(
        cbs_after
            .iter()
            .any(|(id, txt)| id == "cb-approve-dup" && txt.as_deref() == Some("Already resolved")),
        "expected Already resolved on duplicate tap, got {:?}",
        cbs_after
    );
    assert_eq!(
        h.rec_conn.edited_snapshot().len(),
        1,
        "duplicate tap must not overwrite the already-edited card"
    );
}

#[tokio::test]
async fn workflow_gate_telegram_abort_cancels_run_and_is_idempotent() {
    let h = setup_paused_gate_harness("tg-gate-abort").await;
    let sent = wait_for_sent_count(&h.rec_conn, 1, 30).await;
    let (card_msg_id, card_msg) = &sent[0];
    let abort_token = find_button_token(card_msg, "Abort");

    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-abort-1".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: abort_token.clone(),
            },
        )
        .await
        .expect("handle abort callback");

    let snap = wait_for_run_status(&h.db, &h.run_id, &["cancelled"], 60).await;
    let gate_task = snap
        .tasks
        .iter()
        .find(|t| t.id == h.gate_task_id)
        .expect("gate task");
    assert_eq!(gate_task.status, "cancelled");

    let cbs = h.rec_conn.callbacks_snapshot();
    assert!(cbs
        .iter()
        .any(|(id, txt)| id == "cb-abort-1" && txt.as_deref() == Some("Aborted")));

    let edits = wait_for_edited_count(&h.rec_conn, 1, 30).await;
    assert_eq!(edits.len(), 1);
    assert!(edits[0].2.contains("Aborted"));
    assert!(edits[0].2.contains("via Telegram"));
    assert!(matches!(edits[0].3, Some(ref rows) if rows.is_empty()));

    // Duplicate abort tap is idempotent
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-abort-dup".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: abort_token,
            },
        )
        .await
        .expect("handle duplicate abort callback");

    let cbs_after = h.rec_conn.callbacks_snapshot();
    assert!(cbs_after
        .iter()
        .any(|(id, txt)| id == "cb-abort-dup" && txt.as_deref() == Some("Already resolved")));
}

#[tokio::test]
async fn workflow_gate_request_changes_steering_note_cancel_reply_and_skip_reworks_dag() {
    let h = setup_paused_gate_harness("tg-gate-rework").await;
    let sent_initial = wait_for_sent_count(&h.rec_conn, 1, 30).await;
    let (card_msg_id, card_msg) = sent_initial[0].clone();
    let rework_token = find_button_token(&card_msg, "Request Changes");

    // 1. Tap Request Changes -> sends steering feedback prompt, does NOT resolve gate yet
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-rework-1".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: rework_token.clone(),
            },
        )
        .await
        .expect("tap request changes");

    let sent_after_tap = wait_for_sent_count(&h.rec_conn, 2, 30).await;
    assert!(sent_after_tap[1].1.text.contains("Request Changes"));
    assert!(sent_after_tap[1].1.text.contains("run_tests"));
    assert!(sent_after_tap[1].1.text.contains("/cancel"));
    assert_eq!(sent_after_tap[1].1.external_thread_id.as_deref(), Some("42"));
    assert!(
        h.acp
            .connector_manager
            .peek_pending_workflow_gate_note(&h.conn_id, "5001", "5001")
            .await
            .is_some(),
        "pending steering note prompt should be tracked"
    );

    // Gate must still be awaiting_gate before user replies
    let snap_still_waiting = get_teamwork_run_snapshot(&h.db, h.run_id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap_still_waiting.run.status, "awaiting_gate");

    // 2. User sends `/cancel` -> aborts steering note capture, keeps gate awaiting_gate
    h.router
        .handle_message(
            h.rec_conn.clone(),
            InboundMessage {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                external_chat_id: "5001".to_string(),
                external_thread_id: Some("42".to_string()),
                external_message_id: "701".to_string(),
                sender_id: "5001".to_string(),
                sender_username: Some("releaser".to_string()),
                sender_display_name: Some("Release Lead".to_string()),
                text: "/cancel".to_string(),
                reply_to_message_id: None,
                attachments: vec![],
                received_at: Utc::now(),
            },
        )
        .await
        .expect("handle /cancel");

    assert!(
        h.acp
            .connector_manager
            .peek_pending_workflow_gate_note(&h.conn_id, "5001", "5001")
            .await
            .is_none(),
        "/cancel must clear pending steering note prompt"
    );
    let sent_after_cancel = wait_for_sent_count(&h.rec_conn, 3, 30).await;
    assert!(sent_after_cancel[2].1.text.contains("Cancelled"));
    let snap_after_cancel = get_teamwork_run_snapshot(&h.db, h.run_id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap_after_cancel.run.status, "awaiting_gate");

    // 3. User taps Request Changes again and replies with a steering feedback note
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-rework-2".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: rework_token,
            },
        )
        .await
        .expect("tap request changes second time");

    let _ = wait_for_sent_count(&h.rec_conn, 4, 30).await;

    h.router
        .handle_message(
            h.rec_conn.clone(),
            InboundMessage {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                external_chat_id: "5001".to_string(),
                external_thread_id: Some("42".to_string()),
                external_message_id: "702".to_string(),
                sender_id: "5001".to_string(),
                sender_username: Some("releaser".to_string()),
                sender_display_name: Some("Release Lead".to_string()),
                text: "Please add rollback steps to release notes".to_string(),
                reply_to_message_id: None,
                attachments: vec![],
                received_at: Utc::now(),
            },
        )
        .await
        .expect("submit steering note reply");

    // Original gate card edited with Changes Requested + note + stripped buttons
    let edits = wait_for_edited_count(&h.rec_conn, 1, 30).await;
    assert_eq!(edits[0].1, card_msg_id);
    assert!(edits[0].2.contains("Changes Requested"));
    assert!(edits[0].2.contains("run_tests"));
    assert!(edits[0].2.contains("Please add rollback steps to release notes"));
    assert!(matches!(edits[0].3, Some(ref rows) if rows.is_empty()));

    // Verify rework note recorded on teamwork board
    let notes = list_teamwork_notes(&h.db, &h.run_id)
        .await
        .expect("list notes");
    assert!(
        notes
            .iter()
            .any(|n| n.kind == "rework_request"
                && n.content
                    .contains("Please add rollback steps to release notes")),
        "expected rework_request note with steering feedback, got {:?}",
        notes.iter().map(|n| (&n.kind, &n.content)).collect::<Vec<_>>()
    );

    // Workflow re-runs `run_tests` and pauses at `approve_release` a SECOND time, sending a fresh gate card!
    let _ = wait_for_run_status(&h.db, &h.run_id, &["awaiting_gate"], 60).await;
    let sent_second_cycle = wait_for_sent_count(&h.rec_conn, 6, 60).await;
    // Sent messages: [0]=card1, [1]=prompt1, [2]=cancel ack, [3]=prompt2, [4]=rework ack (or card2), [5]=card2 (or rework ack)
    let second_card = sent_second_cycle
        .iter()
        .skip(1)
        .find(|(_, m)| m.text.contains("Approval Needed") && !m.buttons.is_empty())
        .expect("expected fresh Telegram gate card on second pause cycle")
        .clone();
    assert_ne!(second_card.0, card_msg_id);

    // 4. Test `/skip` fallback on the second pause cycle
    let rework_token_2 = find_button_token(&second_card.1, "Request Changes");
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-rework-3".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(second_card.0.clone()),
                sender_id: "5001".to_string(),
                data: rework_token_2,
            },
        )
        .await
        .expect("tap request changes on second card");

    h.router
        .handle_message(
            h.rec_conn.clone(),
            InboundMessage {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                external_chat_id: "5001".to_string(),
                external_thread_id: Some("42".to_string()),
                external_message_id: "703".to_string(),
                sender_id: "5001".to_string(),
                sender_username: Some("releaser".to_string()),
                sender_display_name: Some("Release Lead".to_string()),
                text: "/skip".to_string(),
                reply_to_message_id: None,
                attachments: vec![],
                received_at: Utc::now(),
            },
        )
        .await
        .expect("handle /skip");

    let edits_after_skip = wait_for_edited_count(&h.rec_conn, 2, 30).await;
    assert!(
        edits_after_skip
            .iter()
            .any(|(_, mid, txt, btns)| mid == &second_card.0
                && txt.contains("Changes Requested")
                && matches!(btns, Some(rows) if rows.is_empty())),
        "expected second card edited after /skip, got {:?}",
        edits_after_skip
    );
}

#[tokio::test]
async fn workflow_gate_desktop_first_resolution_syncs_telegram_card_and_clears_pending_note() {
    let h = setup_paused_gate_harness("tg-gate-desktop-sync").await;
    let sent = wait_for_sent_count(&h.rec_conn, 1, 30).await;
    let (card_msg_id, card_msg) = sent[0].clone();
    let approve_token = find_button_token(&card_msg, "Approve");
    let rework_token = find_button_token(&card_msg, "Request Changes");

    // Telegram user taps Request Changes (entering steering note state) but hasn't replied yet
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-pre-desktop".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: rework_token.clone(),
            },
        )
        .await
        .expect("tap request changes before desktop resolve");

    assert!(
        h.acp
            .connector_manager
            .peek_pending_workflow_gate_note(&h.conn_id, "5001", "5001")
            .await
            .is_some()
    );

    // Desktop resolves the gate first via resolve_workflow_gate (emitting EVENT_WORKFLOW_GATE_RESOLVED)
    let res = resolve_workflow_gate(
        Some(h.hub_sink.clone()),
        h.db.clone(),
        h.acp.clone(),
        ResolveWorkflowGateInput {
            run_id: h.run_id.clone(),
            task_id: h.gate_task_id.clone(),
            decision: "approve".to_string(),
            note: Some("Looks good from Desktop Inbox".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("desktop resolve_workflow_gate");
    assert!(!res.already_resolved);
    assert_eq!(res.decision, "approve");

    // Telegram card is automatically edited via EventHub listener with buttons stripped
    let edits = wait_for_edited_count(&h.rec_conn, 1, 30).await;
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].1, card_msg_id);
    assert!(edits[0].2.contains("Approve Release v3.1.0"));
    assert!(edits[0].2.contains("Approved"));
    assert!(edits[0].2.contains("resolved in Helix"));
    assert!(edits[0].2.contains("Looks good from Desktop Inbox"));
    assert!(matches!(edits[0].3, Some(ref rows) if rows.is_empty()));

    // Pending Telegram steering-note prompt was automatically cleared
    assert!(
        h.acp
            .connector_manager
            .peek_pending_workflow_gate_note(&h.conn_id, "5001", "5001")
            .await
            .is_none(),
        "Desktop resolution must clear stale pending Telegram steering-note prompt"
    );

    // Wait for resumed workflow to finish cleanly
    let _ = wait_for_run_status(&h.db, &h.run_id, &["completed"], 60).await;

    // Late Telegram taps (Approve or Request Changes) safely report "Already resolved" without clobbering card
    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-late-approve".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: approve_token,
            },
        )
        .await
        .expect("late approve tap");

    h.router
        .handle_callback(
            h.rec_conn.clone(),
            InboundCallbackAction {
                connector_id: h.conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-late-rework".to_string(),
                external_chat_id: "5001".to_string(),
                external_message_id: Some(card_msg_id.clone()),
                sender_id: "5001".to_string(),
                data: rework_token,
            },
        )
        .await
        .expect("late rework tap");

    let cbs = h.rec_conn.callbacks_snapshot();
    assert!(cbs
        .iter()
        .any(|(id, txt)| id == "cb-late-approve" && txt.as_deref() == Some("Already resolved")));
    assert!(cbs
        .iter()
        .any(|(id, txt)| id == "cb-late-rework" && txt.as_deref() == Some("Already resolved")));
    assert_eq!(
        h.rec_conn.edited_snapshot().len(),
        1,
        "late taps must not overwrite the Desktop-synced Telegram card"
    );
}

/// Strictly validate Telegram HTML subset: balanced tags (`<b>`, `<i>`, `<code>`, `<pre>`, `<a>`)
/// and complete HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`) with zero dangling `<` or `&`.
fn assert_valid_telegram_html(html: &str) {
    let mut stack: Vec<&str> = Vec::new();
    let bytes = html.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        match bytes[i] {
            b'<' => {
                let close = html[i + 1..]
                    .find('>')
                    .unwrap_or_else(|| panic!("unclosed '<' at byte {} in HTML:\n{}", i, html));
                let tag_inner = &html[i + 1..i + 1 + close];
                if let Some(closing_name) = tag_inner.strip_prefix('/') {
                    let expected = stack.pop().unwrap_or_else(|| {
                        panic!("unexpected closing tag </{}> with empty stack", closing_name)
                    });
                    assert_eq!(
                        expected, closing_name,
                        "mismatched closing tag </{}> (expected </{}>) in HTML:\n{}",
                        closing_name, expected, html
                    );
                } else {
                    let tag_name = tag_inner.split_whitespace().next().unwrap_or("");
                    assert!(
                        matches!(tag_name, "b" | "i" | "code" | "pre" | "a"),
                        "unsupported or corrupted HTML tag <{}> in HTML:\n{}",
                        tag_inner,
                        html
                    );
                    stack.push(tag_name);
                }
                i += close + 2;
            }
            b'>' => {
                panic!("unescaped '>' at byte {} in HTML:\n{}", i, html);
            }
            b'&' => {
                let rest = &html[i..];
                let valid_entity = ["&amp;", "&lt;", "&gt;", "&quot;"]
                    .iter()
                    .find(|ent| rest.starts_with(**ent));
                let ent = valid_entity.unwrap_or_else(|| {
                    panic!(
                        "truncated or invalid HTML entity near '{}' at byte {}",
                        &rest[..rest.len().min(16)],
                        i
                    )
                });
                i += ent.len();
            }
            _ => {
                let ch = html[i..].chars().next().unwrap();
                i += ch.len_utf8();
            }
        }
    }

    assert!(
        stack.is_empty(),
        "unclosed Telegram HTML tags {:?} at end of HTML:\n{}",
        stack,
        html
    );
}

#[test]
fn format_workflow_gate_html_oversized_special_chars_produces_valid_balanced_html_under_3600() {
    let hostile_chunk = "<script>&\"tag\"</script> & <a href=bad> ";
    let payload = WorkflowGatePayload {
        run_id: "run-overflow".to_string(),
        task_id: "task-overflow".to_string(),
        task_key: "approve_release".to_string(),
        session_id: Some("sess-overflow".to_string()),
        workflow_id: Some("wf-overflow".to_string()),
        workflow_slug: Some("hostile-slug".to_string()),
        workflow_name: Some(hostile_chunk.repeat(20)),
        stage_id: Some("stage".to_string()),
        stage_name: Some(hostile_chunk.repeat(15)),
        title: hostile_chunk.repeat(25),
        prompt: format!(
            "{}\n\n```rust\n{}\n```\n\n**{}** `{}`",
            hostile_chunk.repeat(80),
            "fn main() { if a < b && c > d { println!(\"&<>\"); } }\n".repeat(40),
            hostile_chunk.repeat(30),
            hostile_chunk.repeat(30),
        ),
        summary: Some(hostile_chunk.repeat(20)),
        preview_artifacts: (0..8)
            .map(|idx| WorkflowGateArtifactPreview {
                path: format!("docs/file_{}.md", idx),
                name: format!("art_{}_{}", idx, hostile_chunk.repeat(6)),
                kind: "markdown".to_string(),
                size_bytes: Some(999),
                snippet: Some("snippet".to_string()),
                truncated: false,
                exists: true,
            })
            .collect(),
        upstream_outputs: BTreeMap::new(),
        summary_pills: (0..9)
            .map(|idx| WorkflowGateSummaryPill {
                step_id: format!("check_{}", idx),
                kind: "check".to_string(),
                label: format!("Check #{} {}", idx, hostile_chunk.repeat(8)),
                tone: if idx % 2 == 0 {
                    "passed".to_string()
                } else {
                    "warning".to_string()
                },
                detail: None,
                exit_code: Some(0),
                verdict: None,
                iteration: None,
                max_iterations: None,
            })
            .collect(),
        available_actions: WorkflowGateAvailableActions {
            approve: WorkflowGateActionOption {
                enabled: true,
                label: "Approve".to_string(),
                route_to: None,
            },
            request_changes: WorkflowGateActionOption {
                enabled: true,
                label: "Request Changes".to_string(),
                route_to: Some("implement".to_string()),
            },
            abort: WorkflowGateActionOption {
                enabled: true,
                label: "Abort".to_string(),
                route_to: None,
            },
        },
        timeout_hours: Some(24),
        created_at: Utc::now(),
    };

    let html = format_workflow_gate_html(&payload);
    assert!(
        html.chars().count() <= 3600,
        "expected Telegram gate HTML <= 3600 chars, got {}",
        html.chars().count()
    );
    assert!(!html.is_empty());
    assert_valid_telegram_html(&html);

    // Also verify resolution badge with oversized `<>&` note + target + source stays valid
    // and combined card + badge stays under Telegram's 4096-char message limit.
    let badge = format_workflow_gate_resolution_badge(
        "request_changes",
        Some(&hostile_chunk.repeat(30)),
        Some(&hostile_chunk.repeat(10)),
        &hostile_chunk.repeat(10),
    );
    assert_valid_telegram_html(&badge);
    let combined = format!("{}\n\n{}", html, badge);
    assert!(
        combined.chars().count() <= 4096,
        "combined card + badge must fit Telegram 4096-char limit, got {}",
        combined.chars().count()
    );
    assert_valid_telegram_html(&combined);
}
