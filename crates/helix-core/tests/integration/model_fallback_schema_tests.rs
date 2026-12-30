use std::collections::BTreeMap;

use helix_core::db::init_memory_db;
use helix_core::models::FallbackSkipReason;
use helix_core::service::{
    create_project, create_session, get_app_setting, get_session, set_app_setting,
};
use helix_core::ui_preferences::{
    get_ui_preferences, get_ui_settings, normalize_fallback_targets_value,
    sanitize_agent_fallback_models, save_ui_settings, FallbackTarget, UiSettings,
    MAX_FALLBACK_AGENT_ID_LEN, MAX_FALLBACK_CHAINS, MAX_FALLBACK_MODEL_ID_LEN,
    MAX_FALLBACK_TARGETS_PER_CHAIN, UI_SETTINGS_APP_SETTING_KEY,
};
use serde_json::{json, Value};

#[test]
fn fallback_target_serializes_camel_case_objects() {
    let target = FallbackTarget::new("agent-b", "homelab/auto");
    assert_eq!(
        serde_json::to_value(&target).expect("serialize target"),
        json!({ "agentConnectionId": "agent-b", "modelId": "homelab/auto" })
    );
    let round_trip: FallbackTarget = serde_json::from_value(
        json!({ "agentConnectionId": "agent-b", "modelId": "homelab/auto" }),
    )
    .expect("deserialize target");
    assert_eq!(round_trip, target);
}

#[test]
fn legacy_fallback_strings_migrate_on_read_and_serialize_canonically() {
    let legacy = json!({
        "autoFallbackEnabled": true,
        "agentFallbackModels": {
            " agent-a ": ["m1", " m2 ", "", "m1", 42],
            "agent-b": ["m3"],
            "": ["ignored"]
        }
    });
    let parsed: UiSettings = serde_json::from_value(legacy).expect("parse legacy settings");
    assert!(parsed.auto_fallback_enabled);
    let chain_a = parsed
        .agent_fallback_models
        .get("agent-a")
        .expect("agent-a chain migrated");
    assert_eq!(
        chain_a,
        &vec![
            FallbackTarget::new("agent-a", "m1"),
            FallbackTarget::new("agent-a", "m2"),
        ]
    );
    assert_eq!(
        parsed.agent_fallback_models.get("agent-b"),
        Some(&vec![FallbackTarget::new("agent-b", "m3")])
    );

    let serialized = serde_json::to_value(&parsed).expect("serialize settings");
    let canonical = json!({
        "agent-a": [
            { "agentConnectionId": "agent-a", "modelId": "m1" },
            { "agentConnectionId": "agent-a", "modelId": "m2" }
        ],
        "agent-b": [
            { "agentConnectionId": "agent-b", "modelId": "m3" }
        ]
    });
    assert_eq!(serialized["agentFallbackModels"], canonical);
    for targets in serialized["agentFallbackModels"]
        .as_object()
        .expect("canonical map")
        .values()
    {
        for target in targets.as_array().expect("target array") {
            assert!(
                target.is_object(),
                "canonical serialization must emit objects only: {target}"
            );
        }
    }

    let reparsed: UiSettings = serde_json::from_value(serialized).expect("reparse canonical");
    assert_eq!(reparsed, parsed);
    assert_eq!(reparsed.sanitized(), parsed);

    let missing: UiSettings = serde_json::from_str("{}").expect("defaults");
    assert!(missing.agent_fallback_models.is_empty());
}

#[test]
fn mixed_and_malformed_fallback_entries_normalize_preserving_order_and_dedupe() {
    let raw = json!({
        "agentFallbackModels": {
            "agent-a": [
                "legacy",
                { "agentConnectionId": "agent-b", "modelId": "homelab/auto" },
                { "modelId": "missing-agent" },
                { "agentConnectionId": "", "modelId": "empty-agent" },
                { "agentConnectionId": "  agent-b  ", "modelId": " homelab/auto " },
                { "agentConnectionId": 42, "modelId": "bad-agent" },
                { "agentConnectionId": "agent-b", "modelId": "" },
                { "agentConnectionId": "agent-b" },
                null,
                ["nested"],
                17
            ],
            "": ["ignored"],
            "bad-shape": "not-an-array"
        }
    });
    let parsed: UiSettings = serde_json::from_value(raw).expect("parse mixed settings");
    assert_eq!(
        parsed.agent_fallback_models.get("agent-a"),
        Some(&vec![
            FallbackTarget::new("agent-a", "legacy"),
            FallbackTarget::new("agent-b", "homelab/auto"),
            FallbackTarget::new("agent-a", "missing-agent"),
            FallbackTarget::new("agent-a", "empty-agent"),
        ])
    );
    assert_eq!(parsed.agent_fallback_models.len(), 1);

    // Non-object top-level values fall back to an empty map instead of failing parse.
    for malformed in [json!(null), json!(["legacy"]), json!("legacy"), json!(17)] {
        let parsed: UiSettings =
            serde_json::from_value(json!({ "agentFallbackModels": malformed }))
                .expect("malformed field should not fail UiSettings parse");
        assert!(parsed.agent_fallback_models.is_empty());
    }
}

#[test]
fn fallback_chain_deserialization_enforces_caps() {
    let too_long_agent = "a".repeat(MAX_FALLBACK_AGENT_ID_LEN + 1);
    let too_long_model = "m".repeat(MAX_FALLBACK_MODEL_ID_LEN + 1);
    let long_chain: Vec<Value> = (0..(MAX_FALLBACK_TARGETS_PER_CHAIN + 5))
        .map(|i| json!(format!("model-{i}")))
        .collect();
    let raw = json!({
        "agentFallbackModels": {
            too_long_agent.clone(): ["dropped-long-agent"],
            "agent-a": long_chain,
            "agent-b": [
                { "agentConnectionId": too_long_agent.clone(), "modelId": "bad-agent" },
                { "agentConnectionId": "agent-c", "modelId": too_long_model },
                { "agentConnectionId": "agent-c", "modelId": "ok-model" }
            ]
        }
    });
    let parsed: UiSettings = serde_json::from_value(raw).expect("parse capped settings");
    assert!(!parsed.agent_fallback_models.contains_key(&too_long_agent));
    let chain_a = parsed
        .agent_fallback_models
        .get("agent-a")
        .expect("chain a");
    assert_eq!(chain_a.len(), MAX_FALLBACK_TARGETS_PER_CHAIN);
    assert_eq!(chain_a[0], FallbackTarget::new("agent-a", "model-0"));
    assert_eq!(
        chain_a[MAX_FALLBACK_TARGETS_PER_CHAIN - 1],
        FallbackTarget::new(
            "agent-a",
            format!("model-{}", MAX_FALLBACK_TARGETS_PER_CHAIN - 1)
        )
    );
    assert_eq!(
        parsed.agent_fallback_models.get("agent-b"),
        Some(&vec![FallbackTarget::new("agent-c", "ok-model")])
    );

    let mut raw_chains = serde_json::Map::new();
    for i in 0..(MAX_FALLBACK_CHAINS + 5) {
        raw_chains.insert(format!("agent-{i:03}"), json!([format!("model-{i}")]));
    }
    let parsed: UiSettings = serde_json::from_value(json!({
        "agentFallbackModels": Value::Object(raw_chains)
    }))
    .expect("parse many chains");
    assert_eq!(parsed.agent_fallback_models.len(), MAX_FALLBACK_CHAINS);
}

#[test]
fn canonical_fallback_sanitize_trims_validates_and_caps_struct_input() {
    let too_long_agent = "a".repeat(MAX_FALLBACK_AGENT_ID_LEN + 1);
    let too_long_model = "m".repeat(MAX_FALLBACK_MODEL_ID_LEN + 1);
    let mut settings = UiSettings::default();
    settings.agent_fallback_models.insert(
        " agent-a ".to_string(),
        vec![
            FallbackTarget::new("  agent-b  ", " model-1 "),
            FallbackTarget::new("", "model-2"),
            FallbackTarget::new(too_long_agent.clone(), "bad-agent"),
            FallbackTarget::new("agent-b", too_long_model.clone()),
            FallbackTarget::new("agent-b", "model-1"),
            FallbackTarget::new("agent-b", "   "),
        ],
    );
    settings.agent_fallback_models.insert(
        too_long_agent.clone(),
        vec![FallbackTarget::new("agent-b", "x")],
    );
    let mut long_targets = Vec::new();
    for i in 0..(MAX_FALLBACK_TARGETS_PER_CHAIN + 5) {
        long_targets.push(FallbackTarget::new("agent-b", format!("m-{i}")));
    }
    settings
        .agent_fallback_models
        .insert("agent-c".to_string(), long_targets);

    let clean = settings.sanitized();
    assert_eq!(
        clean.agent_fallback_models.get("agent-a"),
        Some(&vec![
            FallbackTarget::new("agent-b", "model-1"),
            FallbackTarget::new("agent-a", "model-2"),
        ])
    );
    assert!(!clean.agent_fallback_models.contains_key(&too_long_agent));
    let chain_c = clean.agent_fallback_models.get("agent-c").expect("chain c");
    assert_eq!(chain_c.len(), MAX_FALLBACK_TARGETS_PER_CHAIN);

    // Direct sanitize helper applies the same chain-count cap.
    let mut many = BTreeMap::new();
    for i in 0..(MAX_FALLBACK_CHAINS + 5) {
        many.insert(
            format!("agent-{i:03}"),
            vec![FallbackTarget::new("agent-b", format!("m-{i}"))],
        );
    }
    assert_eq!(
        sanitize_agent_fallback_models(many).len(),
        MAX_FALLBACK_CHAINS
    );
}

#[test]
fn per_session_override_helper_accepts_legacy_and_canonical_targets() {
    let raw = json!([
        "legacy-model",
        { "agentConnectionId": "agent-b", "modelId": "homelab/auto" },
        { "modelId": "same-agent" },
        "legacy-model"
    ]);
    assert_eq!(
        normalize_fallback_targets_value(&raw, " agent-a "),
        vec![
            FallbackTarget::new("agent-a", "legacy-model"),
            FallbackTarget::new("agent-b", "homelab/auto"),
            FallbackTarget::new("agent-a", "same-agent"),
        ]
    );
    assert!(normalize_fallback_targets_value(&json!("not-an-array"), "agent-a").is_empty());
    assert!(normalize_fallback_targets_value(&json!(null), "agent-a").is_empty());
}

#[tokio::test]
async fn legacy_settings_persist_canonically_in_sqlite() {
    let db = init_memory_db().await.expect("init db");
    set_app_setting(
        &db,
        UI_SETTINGS_APP_SETTING_KEY,
        r#"{"autoFallbackEnabled":true,"agentFallbackModels":{" agent-a ":["model-1",{"agentConnectionId":"agent-b","modelId":"homelab/auto"}]}}"#,
    )
    .await
    .expect("seed legacy settings");

    let snapshot = get_ui_preferences(&db).await;
    assert!(snapshot.has_saved_settings);
    let loaded = snapshot.settings;
    assert!(loaded.auto_fallback_enabled);
    assert_eq!(
        loaded.agent_fallback_models.get("agent-a"),
        Some(&vec![
            FallbackTarget::new("agent-a", "model-1"),
            FallbackTarget::new("agent-b", "homelab/auto"),
        ])
    );
    assert_eq!(get_ui_settings(&db).await, loaded);

    save_ui_settings(&db, loaded.clone(), None)
        .await
        .expect("save migrated settings");
    let raw = get_app_setting(&db, UI_SETTINGS_APP_SETTING_KEY)
        .await
        .expect("persisted settings");
    let raw_value: Value = serde_json::from_str(&raw).expect("parse persisted settings");
    assert_eq!(
        raw_value["agentFallbackModels"],
        json!({
            "agent-a": [
                { "agentConnectionId": "agent-a", "modelId": "model-1" },
                { "agentConnectionId": "agent-b", "modelId": "homelab/auto" }
            ]
        })
    );
    assert_eq!(get_ui_preferences(&db).await.settings, loaded);
}

#[tokio::test]
async fn session_fallback_diagnostics_columns_migrate_and_round_trip() {
    let db = init_memory_db().await.expect("init db");
    let columns: Vec<String> =
        sqlx::query_scalar::<_, String>("SELECT name FROM pragma_table_info('sessions')")
            .fetch_all(&db)
            .await
            .expect("read sessions table info");
    for expected in [
        "original_agent_connection_id",
        "fallback_skipped_reason",
        "fallback_skipped_detail",
    ] {
        assert!(
            columns.iter().any(|name| name == expected),
            "missing migration column {expected}; found {columns:?}"
        );
    }

    let project = create_project(
        &db,
        "Fallback Schema Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Fallback Schema Test".to_string(),
        None,
    )
    .await
    .expect("create session");
    assert!(session.original_agent_connection_id.is_none());
    assert!(session.fallback_skipped_reason.is_none());
    assert!(session.fallback_skipped_detail.is_none());

    sqlx::query(
        "UPDATE sessions SET active_model = ?, fallback_used = 1, fallback_reason = ?, original_model = ?, original_agent_connection_id = ?, fallback_skipped_reason = ?, fallback_skipped_detail = ? WHERE id = ?",
    )
    .bind("homelab/auto")
    .bind("credits")
    .bind("claude-sonnet-4-6")
    .bind("agent-a")
    .bind(FallbackSkipReason::NoChainForAgent.as_str())
    .bind("agent-b")
    .bind(&session.id)
    .execute(&db)
    .await
    .expect("update fallback diagnostics columns");

    let updated = get_session(&db, session.id.clone())
        .await
        .expect("reload session");
    assert_eq!(updated.active_model.as_deref(), Some("homelab/auto"));
    assert!(updated.fallback_used);
    assert_eq!(updated.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(updated.original_model.as_deref(), Some("claude-sonnet-4-6"));
    assert_eq!(
        updated.original_agent_connection_id.as_deref(),
        Some("agent-a")
    );
    assert_eq!(
        updated.fallback_skipped_reason.as_deref(),
        Some("no_chain_for_agent")
    );
    assert_eq!(updated.fallback_skipped_detail.as_deref(), Some("agent-b"));

    let serialized = serde_json::to_value(&updated).expect("serialize session");
    assert_eq!(serialized["original_agent_connection_id"], json!("agent-a"));
    assert_eq!(
        serialized["fallback_skipped_reason"],
        json!("no_chain_for_agent")
    );
    assert_eq!(serialized["fallback_skipped_detail"], json!("agent-b"));
}

#[test]
fn fallback_skip_reason_codes_match_wire_contract() {
    let expected = [
        (
            "auto_fallback_disabled",
            FallbackSkipReason::AutoFallbackDisabled,
        ),
        (
            "session_fallback_disabled",
            FallbackSkipReason::SessionFallbackDisabled,
        ),
        ("no_chain_for_agent", FallbackSkipReason::NoChainForAgent),
        ("trigger_disabled", FallbackSkipReason::TriggerDisabled),
        (
            "failure_not_classified",
            FallbackSkipReason::FailureNotClassified,
        ),
        (
            "remote_worker_session",
            FallbackSkipReason::RemoteWorkerSession,
        ),
        ("handoff_failed", FallbackSkipReason::HandoffFailed),
        (
            "candidates_exhausted",
            FallbackSkipReason::CandidatesExhausted,
        ),
        (
            "initial_connect_failed",
            FallbackSkipReason::InitialConnectFailed,
        ),
    ];
    assert_eq!(FallbackSkipReason::ALL.len(), expected.len());
    for (code, reason) in expected {
        assert_eq!(reason.as_str(), code);
        assert_eq!(reason.to_string(), code);
        assert_eq!(FallbackSkipReason::from_code(code), Some(reason));
        assert_eq!(
            serde_json::to_value(reason).expect("serialize reason"),
            json!(code)
        );
        let parsed: FallbackSkipReason =
            serde_json::from_value(json!(code)).expect("deserialize reason");
        assert_eq!(parsed, reason);
    }
    assert_eq!(FallbackSkipReason::from_code("bogus"), None);
}
