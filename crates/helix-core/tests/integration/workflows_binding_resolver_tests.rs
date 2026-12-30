use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde_json::json;
use sqlx::query;
use uuid::Uuid;

use helix_core::acp::discovery::BulkAgentSpec;
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{backfill_agent_connection_kinds, init_db_at, init_memory_db, Db};
use helix_core::models::AgentConnection;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::TeamRoleConfig;
use helix_core::workflows::{
    AgentBindingLayer, AgentBindingReport, AgentRefKind, AgentResolutionContext,
    AgentResolutionError, BindingLayerRequest, BindingReportEntry, BindingSource, BindingWarning,
    ModelBindingReport, ModelStatus, StartWorkflowRunInput, WorkflowBindingPolicy,
    build_binding_layers, is_uuid_shaped, load_agent_binding_overrides, normalize_agent_name,
    parse_agent_binding_overrides, parse_workflow, parse_workflow_yaml, resolve_agent_ref_fields,
    resolve_agent_ref_for_layer, resolve_binding_layers, resolve_global_default_agent,
    WORKFLOW_AGENT_BINDING_OVERRIDES_KEY,
};

fn make_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}_{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn make_conn(id: &str, name: &str, agent_kind: Option<&str>, is_default: bool) -> AgentConnection {
    AgentConnection {
        id: id.to_string(),
        name: name.to_string(),
        transport: "stdio".to_string(),
        config: json!({ "command": "mock-agent", "args": [] }).to_string(),
        is_default,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: agent_kind.map(str::to_string),
    }
}

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

fn model_catalog(default: &str, choices: &[(&str, &str)]) -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: default.to_string(),
        options: choices
            .iter()
            .map(|(value, name)| choice(value, name))
            .collect(),
    }]
}

async fn seed_agent_with_kind(db: &Db, name: &str, kind: Option<&str>) -> AgentConnection {
    service::create_agent_connection_with_kind(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        kind.map(str::to_string),
    )
    .await
    .expect("create agent connection")
}

// ---------------------------------------------------------------------------
// 1. agent_kind identity: persistence, inference, update, bulk presetId
// ---------------------------------------------------------------------------

#[tokio::test]
async fn agent_kind_is_persisted_inferred_and_updated() {
    let db = init_memory_db().await.expect("init memory db");

    let explicit = service::create_agent_connection_with_kind(
        &db,
        "Custom OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        Some("  OMP  ".to_string()),
    )
    .await
    .expect("create explicit kind");
    assert_eq!(explicit.agent_kind.as_deref(), Some("omp"));
    let fetched = service::get_agent_connection(&db, explicit.id.clone())
        .await
        .expect("fetch agent");
    assert_eq!(fetched.agent_kind.as_deref(), Some("omp"));

    // Legacy create infers the kind from the config using the discovery matcher.
    let inferred = service::create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "agy", "args": ["acp"] }).to_string(),
        None,
    )
    .await
    .expect("create inferred kind");
    assert_eq!(inferred.agent_kind.as_deref(), Some("antigravity"));

    let npx_claude = service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "npx", "args": ["-y", "@agentclientprotocol/claude-agent-acp"] })
            .to_string(),
        None,
    )
    .await
    .expect("create npx claude");
    assert_eq!(npx_claude.agent_kind.as_deref(), Some("claude-code"));

    let unknown = service::create_agent_connection(
        &db,
        "Custom Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create unknown kind");
    assert_eq!(unknown.agent_kind, None);

    // Update with explicit kind persists it; a no-kind update preserves it.
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let updated = service::update_agent_connection_with_kind(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        Some("JCODE".to_string()),
    )
    .await
    .expect("update explicit kind");
    assert_eq!(updated.agent_kind.as_deref(), Some("jcode"));
    let preserved = service::update_agent_connection(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent Renamed".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("update without kind");
    assert_eq!(preserved.agent_kind.as_deref(), Some("jcode"));
    assert_eq!(preserved.name, "Custom Agent Renamed");

    // Changing the runtime config without an explicit kind re-infers the kind.
    let reinferred = service::update_agent_connection(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent Renamed".to_string(),
        "stdio".to_string(),
        json!({ "command": "omp", "args": ["acp"] }).to_string(),
        None,
    )
    .await
    .expect("update with omp config");
    assert_eq!(reinferred.agent_kind.as_deref(), Some("omp"));

    // Explicit empty string clears the stored kind (Auto-detect from config/custom).
    let cleared = service::update_agent_connection_with_kind(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent Renamed".to_string(),
        "stdio".to_string(),
        json!({ "command": "omp", "args": ["acp"] }).to_string(),
        None,
        Some("   ".to_string()),
    )
    .await
    .expect("clear explicit kind");
    assert_eq!(cleared.agent_kind, None);

    // A runtime config edit without an explicit kind must not keep a stale kind when
    // the new config cannot be inferred.
    let restamped = service::update_agent_connection_with_kind(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent Renamed".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        Some("jcode".to_string()),
    )
    .await
    .expect("restamp kind");
    assert_eq!(restamped.agent_kind.as_deref(), Some("jcode"));
    let stale_cleared = service::update_agent_connection(
        &db,
        &acp,
        unknown.id.clone(),
        "Custom Agent Renamed".to_string(),
        "stdio".to_string(),
        json!({ "command": "unknown-binary", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("update unknown config");
    assert_eq!(stale_cleared.agent_kind, None);

    // Serde back-compat: legacy payloads without agentKind deserialize as None.
    let legacy: AgentConnection = serde_json::from_value(json!({
        "id": "legacy-id",
        "name": "Legacy",
        "transport": "stdio",
        "config": "{}",
        "is_default": false,
        "default_config_options": "{}",
        "created_at": "2026-01-01T00:00:00Z"
    }))
    .expect("deserialize legacy AgentConnection");
    assert_eq!(legacy.agent_kind, None);
}

#[tokio::test]
async fn fallback_resolver_queries_read_agent_kind_column() {
    let db = init_memory_db().await.expect("init memory db");
    let devin = service::create_agent_connection_with_kind(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        json!({ "token": "cog_test", "orgId": "org-1" }).to_string(),
        None,
        Some("devin-cli".to_string()),
    )
    .await
    .expect("create devin");
    let hermes = service::create_agent_connection_with_kind(
        &db,
        "Hermes Gateway".to_string(),
        "hermes-gateway".to_string(),
        json!({ "url": "http://127.0.0.1:1" }).to_string(),
        None,
        Some("hermes".to_string()),
    )
    .await
    .expect("create hermes");

    // Exact SELECT shape used by resolve_devin_fallback_targets / resolve_hermes_fallback_targets:
    // explicit columns include agent_kind so sqlx FromRow maps the kind (not ColumnNotFound).
    let devin_rows: Vec<AgentConnection> = sqlx::query_as(
        "SELECT id, name, transport, config, created_at, is_default, default_config_options, agent_kind \
         FROM agent_connections WHERE transport = 'devin-cloud' ORDER BY is_default DESC, created_at DESC",
    )
    .fetch_all(&db)
    .await
    .expect("devin fallback SELECT maps row");
    assert_eq!(devin_rows.len(), 1);
    assert_eq!(devin_rows[0].id, devin.id);
    assert_eq!(devin_rows[0].agent_kind.as_deref(), Some("devin-cli"));

    let hermes_rows: Vec<AgentConnection> = sqlx::query_as(
        "SELECT id, name, transport, config, created_at, is_default, default_config_options, agent_kind \
         FROM agent_connections WHERE transport = 'hermes-gateway' ORDER BY is_default DESC, created_at DESC",
    )
    .fetch_all(&db)
    .await
    .expect("hermes fallback SELECT maps row");
    assert_eq!(hermes_rows.len(), 1);
    assert_eq!(hermes_rows[0].id, hermes.id);
    assert_eq!(hermes_rows[0].agent_kind.as_deref(), Some("hermes"));

    // Legacy explicit-column SELECTs without agent_kind still map via #[sqlx(default)]
    // instead of silently discarding every row.
    let legacy_rows: Vec<AgentConnection> = sqlx::query_as(
        "SELECT id, name, transport, config, created_at, is_default, default_config_options \
         FROM agent_connections WHERE transport = 'devin-cloud'",
    )
    .fetch_all(&db)
    .await
    .expect("legacy-width SELECT maps with sqlx default");
    assert_eq!(legacy_rows.len(), 1);
    assert_eq!(legacy_rows[0].agent_kind, None);
}

#[tokio::test]
async fn hermes_fallback_resolver_runtime_sees_agent_kind_rows() {
    let db = init_memory_db().await.expect("init memory db");
    let hermes = service::create_agent_connection_with_kind(
        &db,
        "Hermes Gateway".to_string(),
        "hermes-gateway".to_string(),
        json!({ "url": "http://127.0.0.1:1" }).to_string(),
        None,
        Some("hermes".to_string()),
    )
    .await
    .expect("create hermes");
    let session = service::create_session(
        &db,
        None,
        "Hermes Fallback Session".to_string(),
        Some(hermes.id.clone()),
    )
    .await
    .expect("create session");
    // Exercise the real runtime resolver (not a copied SELECT): with agent_kind mapped
    // the Hermes target is found and the call proceeds to the gateway request instead of
    // failing with "Current session agent is not a Hermes Gateway connection".
    let err = service::list_session_remote_directory(
        &db,
        session.id.clone(),
        Some("/".to_string()),
    )
    .await
    .expect_err("unreachable Hermes gateway must error");
    assert!(
        !err.contains("not a Hermes Gateway connection"),
        "resolver returned no Hermes target: {}",
        err
    );
}

#[tokio::test]
async fn bulk_create_agent_connections_uses_preset_id_and_infers_otherwise() {
    let db = init_memory_db().await.expect("init memory db");
    let created = service::bulk_create_agent_connections(
        &db,
        vec![
            BulkAgentSpec {
                name: "DeepSeek Harness".to_string(),
                transport: "stdio".to_string(),
                // Explicit preset id wins even when the command cannot be inferred.
                command: "custom-binary".to_string(),
                args: vec![],
                preset_id: Some("deepseek-harness".to_string()),
            },
            BulkAgentSpec {
                name: "Oh My Pi".to_string(),
                transport: "stdio".to_string(),
                command: "omp".to_string(),
                args: vec!["acp".to_string()],
                preset_id: None,
            },
            BulkAgentSpec {
                name: "   ".to_string(),
                transport: "stdio".to_string(),
                command: "".to_string(),
                args: vec![],
                preset_id: None,
            },
        ],
    )
    .await
    .expect("bulk create");
    assert_eq!(created.len(), 2);
    assert_eq!(created[0].agent_kind.as_deref(), Some("deepseek-harness"));
    assert_eq!(created[1].agent_kind.as_deref(), Some("omp"));

    let listed = service::list_agent_connections(&db).await.expect("list");
    assert!(listed.iter().any(|c| c.agent_kind.as_deref() == Some("omp")));
}

#[tokio::test]
async fn agent_kind_backfill_runs_at_db_init_and_preserves_existing_kinds() {
    let dir = make_temp_dir("helix_agent_kind_backfill");
    let db_path = dir.join("test.db");
    let db = init_db_at(&db_path).await.expect("init db");
    let now = Utc::now();

    let raw_rows: Vec<(&str, &str, &str, String, Option<&str>)> = vec![
        (
            "omp-raw",
            "OMP",
            "stdio",
            json!({ "command": "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd", "args": ["acp"] })
                .to_string(),
            None,
        ),
        (
            "claude-npx",
            "Claude Code",
            "stdio",
            json!({ "command": "npx", "args": ["-y", "@agentclientprotocol/claude-agent-acp"] })
                .to_string(),
            None,
        ),
        (
            "codex-legacy",
            "Codex",
            "stdio",
            json!({ "command": "npx", "args": ["-y", "@zed-industries/codex-acp"] }).to_string(),
            None,
        ),
        (
            "gemini-raw",
            "Gemini CLI",
            "stdio",
            json!({ "command": "gemini", "args": ["--acp"] }).to_string(),
            None,
        ),
        (
            "custom-unknown",
            "Custom",
            "stdio",
            json!({ "command": "mock-agent", "args": [] }).to_string(),
            None,
        ),
        (
            "explicit-existing",
            "Explicit",
            "stdio",
            json!({ "command": "omp", "args": ["acp"] }).to_string(),
            Some("antigravity"),
        ),
        (
            "remote-http",
            "Remote Gateway",
            "http",
            json!({ "url": "http://127.0.0.1:7000" }).to_string(),
            None,
        ),
    ];
    for (id, name, transport, config, agent_kind) in &raw_rows {
        query(
            "INSERT INTO agent_connections (id, name, transport, config, is_default, default_config_options, created_at, agent_kind) VALUES (?, ?, ?, ?, 0, '{}', ?, ?)",
        )
        .bind(id)
        .bind(name)
        .bind(transport)
        .bind(config)
        .bind(now)
        .bind(agent_kind)
        .execute(&db)
        .await
        .expect("insert raw agent");
    }

    // Re-opening the DB runs the migration-time backfill.
    drop(db);
    let reopened = init_db_at(&db_path).await.expect("reopen db");
    let kinds: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT id, agent_kind FROM agent_connections")
            .fetch_all(&reopened)
            .await
            .expect("select kinds");
    let map: BTreeMap<String, Option<String>> = kinds.into_iter().collect();
    assert_eq!(map.get("omp-raw").cloned().flatten().as_deref(), Some("omp"));
    assert_eq!(
        map.get("claude-npx").cloned().flatten().as_deref(),
        Some("claude-code")
    );
    assert_eq!(
        map.get("codex-legacy").cloned().flatten().as_deref(),
        Some("codex")
    );
    assert_eq!(
        map.get("gemini-raw").cloned().flatten().as_deref(),
        Some("gemini-cli")
    );
    assert_eq!(map.get("custom-unknown").cloned().flatten(), None);
    assert_eq!(
        map.get("explicit-existing").cloned().flatten().as_deref(),
        Some("antigravity"),
        "explicitly stored kinds must not be overwritten"
    );
    assert_eq!(map.get("remote-http").cloned().flatten(), None);

    // Explicit backfill is idempotent.
    backfill_agent_connection_kinds(&reopened)
        .await
        .expect("backfill again");
    let after: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT id, agent_kind FROM agent_connections WHERE id = 'omp-raw'")
            .fetch_all(&reopened)
            .await
            .expect("select omp");
    assert_eq!(after[0].1.as_deref(), Some("omp"));

    drop(reopened);
    let _ = fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 2. Shared resolver: kind/name/pin + deterministic disambiguation
// ---------------------------------------------------------------------------

#[test]
fn resolver_kind_matches_across_uuids_and_handles_rename_and_disambiguation() {
    let uuid1 = Uuid::new_v4().to_string();
    let uuid2 = Uuid::new_v4().to_string();
    let uuid3 = Uuid::new_v4().to_string();
    let connections = vec![
        make_conn(&uuid1, "Oh My Pi (OMP)", Some("omp"), false),
        make_conn(&uuid2, "OMP Workstation", Some("omp"), true),
        make_conn(&uuid3, "Claude Code", Some("claude-code"), false),
    ];

    // Kind-only resolution picks the unique `is_default` same-kind candidate.
    let ctx = AgentResolutionContext::with_connections(connections.clone());
    let resolved = resolve_agent_ref_fields(None, Some("OMP"), None, &ctx)
        .expect("resolve kind")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid2);
    assert_eq!(resolved.ref_kind, AgentRefKind::Kind);
    assert_eq!(resolved.reference, "omp");
    assert!(!resolved.pinned);

    // Renamed connection still resolves by kind; kind+name requires the normalized name.
    let mut renamed = connections.clone();
    renamed[1].name = "Renamed OMP".to_string();
    let ctx = AgentResolutionContext::with_connections(renamed);
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &ctx)
        .expect("resolve renamed kind")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid2);
    assert_eq!(resolved.agent.name, "Renamed OMP");
    let resolved = resolve_agent_ref_fields(None, Some("omp"), Some("  renamed omp "), &ctx)
        .expect("resolve kind+name")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid2);
    assert_eq!(resolved.reference, "omp/renamed omp");
    let mismatch = resolve_agent_ref_fields(None, Some("omp"), Some("OMP Workstation"), &ctx)
        .expect_err("old name mismatch");
    assert!(matches!(
        mismatch,
        AgentResolutionError::KindNameMismatch { ref kind, ref name, .. }
            if kind == "omp" && name == "omp workstation"
    ));
    assert_eq!(
        mismatch.code(WorkflowBindingPolicy::Strict),
        "AGENT_KIND_NAME_MISMATCH"
    );

    // Unknown kind lists available kinds.
    let ctx = AgentResolutionContext::with_connections(connections.clone());
    let unknown = resolve_agent_ref_fields(None, Some("missing-kind"), None, &ctx)
        .expect_err("unknown kind");
    match unknown {
        AgentResolutionError::UnknownKind {
            ref kind,
            ref available_kinds,
        } => {
            assert_eq!(kind, "missing-kind");
            assert_eq!(available_kinds, &vec!["claude-code".to_string(), "omp".to_string()]);
        }
        other => panic!("expected UnknownKind, got {:?}", other),
    }
    assert_eq!(
        unknown.code(WorkflowBindingPolicy::Strict),
        "UNKNOWN_AGENT_KIND"
    );
    assert_eq!(
        unknown.code(WorkflowBindingPolicy::Fallback),
        "UNKNOWN_AGENT_KIND"
    );

    // Two same-kind connections with no deterministic disambiguation -> ambiguous.
    let no_default_connections: Vec<AgentConnection> = connections
        .iter()
        .cloned()
        .map(|mut c| {
            c.is_default = false;
            c
        })
        .collect();
    let ctx = AgentResolutionContext::with_connections(no_default_connections.clone());
    let ambiguous =
        resolve_agent_ref_fields(None, Some("omp"), None, &ctx).expect_err("ambiguous kind");
    match ambiguous {
        AgentResolutionError::AmbiguousKind {
            ref kind,
            ref candidates,
        } => {
            assert_eq!(kind, "omp");
            assert_eq!(candidates.len(), 2);
        }
        other => panic!("expected AmbiguousKind, got {:?}", other),
    }
    assert_eq!(
        ambiguous.code(WorkflowBindingPolicy::Strict),
        "AMBIGUOUS_AGENT_KIND"
    );

    // 1. Local override map wins over is_default/project/launch.
    let mut override_ctx = AgentResolutionContext::with_connections(no_default_connections.clone());
    override_ctx.overrides = parse_agent_binding_overrides(&json!({
        " OMP ": uuid1,
        "omp/omp workstation": uuid2,
    })
    .to_string());
    override_ctx.project_default_agent_connection_id = Some(uuid2.clone());
    override_ctx.launch_selected_agent_connection_id = Some(uuid2.clone());
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &override_ctx)
        .expect("override")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid1);
    // kind/name override disambiguates duplicate names.
    let duplicate_names = vec![
        make_conn(&uuid1, "OMP", Some("omp"), false),
        make_conn(&uuid2, "omp", Some("omp"), false),
    ];
    let mut dup_ctx = AgentResolutionContext::with_connections(duplicate_names);
    dup_ctx.overrides = parse_agent_binding_overrides(
        &json!({ "omp/omp": uuid2 }).to_string(),
    );
    let resolved = resolve_agent_ref_fields(None, Some("omp"), Some("OMP"), &dup_ctx)
        .expect("kind/name override")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid2);

    // 2. Project default kind match beats launch-selected and is_default.
    let mut project_ctx =
        AgentResolutionContext::with_connections(no_default_connections.clone());
    project_ctx.project_default_agent_connection_id = Some(uuid1.clone());
    project_ctx.launch_selected_agent_connection_id = Some(uuid2.clone());
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &project_ctx)
        .expect("project default")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid1);

    // 3. Launch-selected kind match beats is_default (and project default of another kind).
    let mut launch_ctx = AgentResolutionContext::with_connections(connections.clone());
    launch_ctx.project_default_agent_connection_id = Some(uuid3.clone());
    launch_ctx.launch_selected_agent_connection_id = Some(uuid1.clone());
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &launch_ctx)
        .expect("launch selected")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid1);

    // 4. Unique is_default fallback when nothing else matches.
    let ctx = AgentResolutionContext::with_connections(connections);
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &ctx)
        .expect("is_default")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid2);

    // An override pointing at a non-candidate connection is ignored.
    let mut bad_override =
        AgentResolutionContext::with_connections(no_default_connections);
    bad_override.overrides = BTreeMap::from([("omp".to_string(), uuid3.clone())]);
    bad_override.project_default_agent_connection_id = Some(uuid1.clone());
    let resolved = resolve_agent_ref_fields(None, Some("omp"), None, &bad_override)
        .expect("ignored non-candidate override")
        .expect("resolved");
    assert_eq!(resolved.agent.id, uuid1);
}

#[test]
fn resolver_uuid_pin_mismatch_never_reinterprets_and_fallback_records_skips() {
    let real_id = Uuid::new_v4().to_string();
    let missing_id = Uuid::new_v4().to_string();
    // A connection deliberately named like the missing UUID: resolution must still
    // treat the UUID-shaped pin as a pin mismatch, not as a name.
    let connections = vec![
        make_conn(&real_id, "Oh My Pi", Some("omp"), true),
        make_conn("other-id", &missing_id, Some("omp"), false),
    ];
    let ctx = AgentResolutionContext::with_connections(connections);

    let err = resolve_agent_ref_fields(Some(&missing_id), None, None, &ctx)
        .expect_err("uuid pin mismatch");
    assert!(matches!(err, AgentResolutionError::PinMismatch { .. }));
    assert_eq!(
        err.code(WorkflowBindingPolicy::Strict),
        "UNKNOWN_AGENT_CONNECTION"
    );
    assert_eq!(
        err.code(WorkflowBindingPolicy::Fallback),
        "PINNED_AGENT_ID_NOT_FOUND"
    );
    let reason = err.reason();
    assert!(reason.contains("agentKind") && reason.contains("agentName"));
    assert!(reason.contains("bindingPolicy: fallback"));

    // Non-UUID agentConnectionId resolves as a normalized unique name and stays pinned.
    let resolved = resolve_agent_ref_fields(Some("  oh my pi "), None, None, &ctx)
        .expect("name pin")
        .expect("resolved");
    assert_eq!(resolved.agent.id, real_id);
    assert_eq!(resolved.ref_kind, AgentRefKind::Name);
    assert!(resolved.pinned);

    // Non-UUID unknown pin: strict UNKNOWN_AGENT_CONNECTION, fallback AGENT_NOT_FOUND.
    let err = resolve_agent_ref_fields(Some("Missing Agent"), None, None, &ctx)
        .expect_err("missing name");
    assert!(matches!(err, AgentResolutionError::NameNotFound { .. }));
    assert_eq!(
        err.code(WorkflowBindingPolicy::Strict),
        "UNKNOWN_AGENT_CONNECTION"
    );
    assert_eq!(
        err.code(WorkflowBindingPolicy::Fallback),
        "AGENT_NOT_FOUND"
    );

    // Lower layer resolution: a failed step pin does not block a lower workflow-role
    // kind layer (full fallback skip reporting is covered by BindingPolicyResolver tests).
    let mut step_layer = AgentBindingLayer::new(BindingSource::Step);
    step_layer.agent_connection_id = Some(missing_id.clone());
    let mut role_layer = AgentBindingLayer::new(BindingSource::WorkflowRole("implementer".into()));
    role_layer.agent_kind = Some("omp".to_string());
    let layers = vec![step_layer, role_layer];

    let strict = resolve_agent_ref_for_layer(&layers[0], &ctx)
        .expect_err("strict must fail on pin mismatch");
    assert!(matches!(strict, AgentResolutionError::PinMismatch { .. }));
    let resolved = resolve_agent_ref_for_layer(&layers[1], &ctx)
        .expect("lower role layer")
        .expect("resolves");
    assert_eq!(resolved.agent.id, real_id);
}

#[test]
fn resolver_name_normalization_and_ambiguity() {
    let connections = vec![
        make_conn("g1", "Gemini CLI", Some("gemini-cli"), false),
        make_conn("d1", "Dup Agent", Some("omp"), false),
        make_conn("d2", "dup agent", Some("omp"), false),
    ];
    let ctx = AgentResolutionContext::with_connections(connections);

    let resolved = resolve_agent_ref_fields(None, None, Some("  gemini cli "), &ctx)
        .expect("name-only")
        .expect("resolved");
    assert_eq!(resolved.agent.id, "g1");
    assert_eq!(resolved.ref_kind, AgentRefKind::Name);
    assert_eq!(resolved.reference, "gemini cli");
    assert!(!resolved.pinned);

    let err = resolve_agent_ref_fields(None, None, Some("DUP AGENT"), &ctx)
        .expect_err("ambiguous normalized name");
    match err {
        AgentResolutionError::NameAmbiguous {
            ref reference,
            ref matching_ids,
        } => {
            assert_eq!(reference, "DUP AGENT");
            assert_eq!(matching_ids.len(), 2);
        }
        other => panic!("expected NameAmbiguous, got {:?}", other),
    }
    assert_eq!(
        err.code(WorkflowBindingPolicy::Strict),
        "AMBIGUOUS_AGENT_CONNECTION_NAME"
    );
    assert_eq!(
        err.code(WorkflowBindingPolicy::Fallback),
        "AGENT_AMBIGUOUS"
    );

    assert_eq!(normalize_agent_name("  MiXeD  Case  "), "mixed  case");
    assert!(is_uuid_shaped("550e8400-e29b-41d4-a716-446655440000"));
    assert!(!is_uuid_shaped("550e8400e29b41d4a716446655440000"));
    assert!(!is_uuid_shaped("not-a-uuid"));
}

#[tokio::test]
async fn resolver_global_default_and_app_setting_overrides() {
    let db = init_memory_db().await.expect("init memory db");
    let err = resolve_global_default_agent(&db)
        .await
        .expect_err("no local agent");
    assert_eq!(err, AgentResolutionError::NoLocalAgent);
    assert_eq!(err.code(WorkflowBindingPolicy::Strict), "NO_LOCAL_AGENT");

    let first = seed_agent_with_kind(&db, "First", Some("omp")).await;
    let second = seed_agent_with_kind(&db, "Second", Some("claude-code")).await;
    let defaulted = resolve_global_default_agent(&db)
        .await
        .expect("global default");
    assert_eq!(defaulted.id, first.id);

    service::set_default_agent_connection(&db, second.id.clone())
        .await
        .expect("set default");
    let defaulted = resolve_global_default_agent(&db)
        .await
        .expect("global default");
    assert_eq!(defaulted.id, second.id);

    // Without any is_default flag, the first listed connection is the final fallback.
    query("UPDATE agent_connections SET is_default = 0")
        .execute(&db)
        .await
        .expect("clear defaults");
    let listed = service::list_agent_connections(&db).await.expect("list");
    let defaulted = resolve_global_default_agent(&db)
        .await
        .expect("first connection fallback");
    assert_eq!(defaulted.id, listed[0].id);

    // Override map is loaded from app_settings under the documented key.
    service::set_app_setting(
        &db,
        WORKFLOW_AGENT_BINDING_OVERRIDES_KEY,
        &json!({ " OMP ": first.id, "Claude-Code / Claude Code": second.id }).to_string(),
    )
    .await
    .expect("set overrides");
    let overrides = load_agent_binding_overrides(&db).await;
    assert_eq!(overrides.get("omp"), Some(&first.id));
    assert_eq!(
        overrides.get("claude-code/claude code"),
        Some(&second.id)
    );
    let loaded = AgentResolutionContext::load(&db, Some(&first.id), None)
        .await
        .expect("load context");
    assert_eq!(loaded.connections.len(), 2);
    assert_eq!(loaded.overrides.get("omp"), Some(&first.id));
    assert_eq!(
        loaded.project_default_agent_connection_id.as_deref(),
        Some(first.id.as_str())
    );

    // load_for_project derives the project default agent from the project row.
    let project = service::create_project(
        &db,
        "Bindings Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        Some(second.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let by_project = AgentResolutionContext::load_for_project(&db, Some(&project.id), None)
        .await
        .expect("load for project");
    assert_eq!(
        by_project.project_default_agent_connection_id.as_deref(),
        Some(second.id.as_str())
    );
}

// ---------------------------------------------------------------------------
// 3. Parser/schema: bindingPolicy, flat refs, targetNodeName, line maps
// ---------------------------------------------------------------------------

#[test]
fn parser_parses_binding_policy_kind_name_and_target_node_name_with_line_map() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: portable-flow
name: Portable Flow
version: 1
mode: strict
bindingPolicy: fallback
team:
  preset: local-team
  defaultAgentKind: omp
  defaultAgentName: "Oh My Pi (OMP)"
  defaultModel: homelab/auto
roles:
  reviewer:
    agentKind: claude-code
    agentName: "Claude Code"
    model: claude-opus-4-5
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentKind: omp
        agentName: "Oh My Pi (OMP)"
        targetNodeName: Linux
        model: homelab/auto
        prompt: "Do it"
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        targetNodeName: Linux
        evaluator:
          role: reviewer
          agentKind: claude-code
          targetNodeName: Linux
          prompt: "Evaluate"
        optimizer:
          role: implementer
          agentKind: omp
          targetNodeName: Linux
          prompt: "Fix"
        postFixCheck:
          command: "echo ok"
          targetNodeName: Linux
"#;
    let parsed = parse_workflow_yaml(yaml).expect("parse yaml");
    let def = &parsed.definition;
    assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);

    let team = def.team.as_ref().expect("team");
    assert_eq!(team.default_agent_kind.as_deref(), Some("omp"));
    assert_eq!(team.default_agent_name.as_deref(), Some("Oh My Pi (OMP)"));

    let reviewer = def.roles.get("reviewer").expect("reviewer");
    assert_eq!(reviewer.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(reviewer.agent_name.as_deref(), Some("Claude Code"));

    let implement = &def.stages[0].steps[0];
    assert_eq!(implement.agent_kind.as_deref(), Some("omp"));
    assert_eq!(implement.agent_name.as_deref(), Some("Oh My Pi (OMP)"));
    assert_eq!(implement.target_node_name.as_deref(), Some("Linux"));

    let loop_step = &def.stages[0].steps[1];
    assert_eq!(loop_step.target_node_name.as_deref(), Some("Linux"));
    let evaluator = loop_step.evaluator.as_ref().expect("evaluator");
    assert_eq!(evaluator.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(evaluator.target_node_name.as_deref(), Some("Linux"));
    let optimizer = loop_step.optimizer.as_ref().expect("optimizer");
    assert_eq!(optimizer.agent_kind.as_deref(), Some("omp"));
    assert_eq!(optimizer.target_node_name.as_deref(), Some("Linux"));
    let post_fix = loop_step.post_fix_check.as_ref().expect("postFixCheck");
    assert_eq!(post_fix.target_node_name.as_deref(), Some("Linux"));

    let json_value = serde_json::to_value(def).expect("serialize");
    assert_eq!(json_value["bindingPolicy"], json!("fallback"));
    assert_eq!(json_value["team"]["defaultAgentKind"], json!("omp"));
    assert_eq!(json_value["team"]["defaultAgentName"], json!("Oh My Pi (OMP)"));
    assert_eq!(json_value["roles"]["reviewer"]["agentKind"], json!("claude-code"));
    assert_eq!(json_value["roles"]["reviewer"]["agentName"], json!("Claude Code"));
    assert_eq!(json_value["stages"][0]["steps"][0]["agentKind"], json!("omp"));
    assert_eq!(
        json_value["stages"][0]["steps"][0]["targetNodeName"],
        json!("Linux")
    );
    assert_eq!(
        json_value["stages"][0]["steps"][1]["postFixCheck"]["targetNodeName"],
        json!("Linux")
    );

    for path in [
        "bindingPolicy",
        "team.defaultAgentKind",
        "team.defaultAgentName",
        "roles.reviewer.agentKind",
        "roles.reviewer.agentName",
        "stages[0].steps[0].agentKind",
        "stages[0].steps[0].agentName",
        "stages[0].steps[0].targetNodeName",
        "stages[0].steps[1].targetNodeName",
        "stages[0].steps[1].evaluator.agentKind",
        "stages[0].steps[1].evaluator.targetNodeName",
        "stages[0].steps[1].optimizer.agentKind",
        "stages[0].steps[1].optimizer.targetNodeName",
        "stages[0].steps[1].postFixCheck.targetNodeName",
    ] {
        let line = parsed.line_map.get(path).copied();
        assert!(
            line.is_some() && line.unwrap() > 0,
            "missing line mapping for {}: {:?}",
            path,
            parsed.line_map
        );
    }

    // Round-trip preserves the new fields.
    let serialized = serde_yaml::to_string(def).expect("serialize yaml");
    let reparsed = parse_workflow_yaml(&serialized).expect("reparse");
    assert_eq!(reparsed.definition, *def);
}

#[test]
fn parser_keeps_legacy_workflows_unchanged_and_rejects_conflicting_targets() {
    let legacy_yaml = r#"apiVersion: helix.workflow/v1
id: legacy-flow
name: Legacy Flow
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: agent-claude
    model: claude-opus-4-5
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: agent-gemini
        model: gemini-flash
        prompt: "Do it"
"#;
    let parsed = parse_workflow_yaml(legacy_yaml).expect("parse legacy");
    let def = &parsed.definition;
    assert_eq!(def.binding_policy, WorkflowBindingPolicy::Strict);
    assert_eq!(
        def.roles.get("reviewer").and_then(|r| r.agent_connection_id.as_deref()),
        Some("agent-claude")
    );
    assert_eq!(def.roles.get("reviewer").and_then(|r| r.agent_kind.as_deref()), None);
    assert_eq!(def.roles.get("reviewer").and_then(|r| r.agent_name.as_deref()), None);
    let implement = &def.stages[0].steps[0];
    assert_eq!(implement.agent_connection_id.as_deref(), Some("agent-gemini"));
    assert_eq!(implement.agent_kind, None);
    assert_eq!(implement.agent_name, None);
    assert_eq!(implement.target_node_name, None);
    let json_value = serde_json::to_value(def).expect("serialize");
    assert!(
        json_value.get("bindingPolicy").is_none(),
        "default strict policy must be omitted for legacy round-trips"
    );
    assert!(
        json_value["stages"][0]["steps"][0].get("targetNodeName").is_none()
    );
    assert!(json_value["roles"]["reviewer"].get("agentKind").is_none());

    // Conflicting targetNodeId/targetNodeName is rejected clearly.
    let conflict_yaml = r#"apiVersion: helix.workflow/v1
id: conflict-flow
name: Conflict
stages:
  - id: s
    name: S
    steps:
      - id: do
        kind: agent
        title: Do
        targetNodeId: node-a
        targetNodeName: node-b
        prompt: "Do"
"#;
    let err = parse_workflow_yaml(conflict_yaml).expect_err("conflicting target");
    let diag = err
        .diagnostics
        .iter()
        .find(|d| d.code == "CONFLICTING_TARGET_NODE")
        .expect("CONFLICTING_TARGET_NODE diagnostic");
    assert_eq!(diag.path, "stages[0].steps[0].targetNodeName");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("node-a") && diag.message.contains("node-b"));

    let loop_conflict = r#"apiVersion: helix.workflow/v1
id: loop-conflict
name: Loop Conflict
stages:
  - id: s
    name: S
    steps:
      - id: loop_step
        kind: loop
        title: Loop
        targetNodeId: node-a
        targetNodeName: node-b
        evaluator:
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#;
    let err = parse_workflow_yaml(loop_conflict).expect_err("loop target conflict");
    assert!(err
        .diagnostics
        .iter()
        .any(|d| d.code == "CONFLICTING_TARGET_NODE" && d.path == "stages[0].steps[0].targetNodeName"));

    let bad_policy = r#"apiVersion: helix.workflow/v1
id: bad-policy
name: Bad Policy
bindingPolicy: sometimes
stages: []
"#;
    let err = parse_workflow_yaml(bad_policy).expect_err("bad policy");
    let diag = err
        .diagnostics
        .iter()
        .find(|d| d.code == "INVALID_BINDING_POLICY")
        .expect("INVALID_BINDING_POLICY");
    assert_eq!(diag.path, "bindingPolicy");
    assert!(diag.line.is_some());

    let bad_kind = r#"apiVersion: helix.workflow/v1
id: bad-kind
name: Bad Kind
roles:
  reviewer:
    agentKind: 42
stages: []
"#;
    let err = parse_workflow_yaml(bad_kind).expect_err("bad agent kind type");
    let diag = err
        .diagnostics
        .iter()
        .find(|d| d.code == "INVALID_AGENT_KIND")
        .expect("INVALID_AGENT_KIND");
    assert_eq!(diag.path, "roles.reviewer.agentKind");
}

#[test]
fn markdown_parses_logical_refs_and_launch_override_deserializes() {
    let markdown = r#"---
apiVersion: helix.workflow/v1
id: md-portable
name: MD Portable
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: claude-code
    agentName: Claude Code
---

## Step: implement (agent)
agentKind: omp
agentName: Oh My Pi (OMP)
targetNodeName: Linux
model: homelab/auto

Do the work.
"#;
    let parsed = parse_workflow(markdown, Some(helix_core::workflows::WorkflowFormat::Markdown))
        .expect("parse markdown");
    let def = &parsed.definition;
    assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);
    let reviewer = def.roles.get("reviewer").expect("reviewer");
    assert_eq!(reviewer.agent_kind.as_deref(), Some("claude-code"));
    let step = &def.stages[0].steps[0];
    assert_eq!(step.agent_kind.as_deref(), Some("omp"));
    assert_eq!(step.agent_name.as_deref(), Some("Oh My Pi (OMP)"));
    assert_eq!(step.target_node_name.as_deref(), Some("Linux"));

    let input: StartWorkflowRunInput = serde_json::from_value(json!({
        "sessionId": "s1",
        "workflowId": "w1",
        "bindingPolicyOverride": "fallback"
    }))
    .expect("deserialize input");
    assert_eq!(
        input.binding_policy_override,
        Some(WorkflowBindingPolicy::Fallback)
    );
    let default_input: StartWorkflowRunInput = serde_json::from_value(json!({
        "sessionId": "s1",
        "workflowId": "w1"
    }))
    .expect("deserialize default input");
    assert_eq!(default_input.binding_policy_override, None);
}

// ---------------------------------------------------------------------------
// 4. Layer builder + binding report structs
// ---------------------------------------------------------------------------

#[test]
fn layer_builder_carries_logical_refs_and_report_structs_serialize_camel_case() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: layer-flow
name: Layer Flow
team:
  defaultAgentKind: omp
  defaultAgentName: "Oh My Pi (OMP)"
roles:
  reviewer:
    agentKind: Claude-Code
    agentName: " Claude Code "
stages:
  - id: s
    name: S
    steps:
      - id: do
        kind: agent
        title: Do
        role: reviewer
        agentKind: OMP
        agentName: "  Oh My Pi (OMP)  "
        prompt: "Do"
"#;
    let def = parse_workflow_yaml(yaml).expect("parse").definition;
    let step = &def.stages[0].steps[0];
    let (role_key, role_binding) = ("reviewer", def.roles.get("reviewer").unwrap());
    let project_opts = BTreeMap::from([
        ("model".to_string(), "project-model".to_string()),
        ("effort".to_string(), "project-effort".to_string()),
    ]);
    let layers = build_binding_layers(&BindingLayerRequest {
        loop_spec: None,
        step: Some(step),
        workflow_role: Some((role_key, role_binding)),
        preset_role: Some(&TeamRoleConfig {
            role: "reviewer".to_string(),
            label: "Reviewer".to_string(),
            agent_connection_id: None,
            agent_kind: Some("Preset-Kind".to_string()),
            agent_name: Some("Preset Name".to_string()),
            config_options: Default::default(),
            instructions: String::new(),
            enabled: true,
            target_node_id: None,
        }),
        run_agent_connection_id: None,
        run_config_options: None,
        team_defaults: def.team.as_ref(),
        runtime_agent_connection_id: Some("runtime-id"),
        runtime_config_options: None,
        project_agent_connection_id: Some("project-id"),
        project_config_options: Some(&project_opts),
        agent_default_config_options: None,
        global_default_agent_connection_id: Some("global-id"),
    });
    let sources: Vec<&BindingSource> = layers.iter().map(|l| &l.source).collect();
    assert_eq!(
        sources,
        vec![
            &BindingSource::Step,
            &BindingSource::WorkflowRole("reviewer".to_string()),
            &BindingSource::PresetRole("reviewer".to_string()),
            &BindingSource::RunDefaults,
            &BindingSource::TeamDefaults,
            &BindingSource::RuntimeDefaults,
            &BindingSource::ProjectDefaults,
            &BindingSource::GlobalDefault,
        ]
    );
    // Logical refs and normalized names are carried on every layer.
    assert_eq!(layers[0].agent_kind.as_deref(), Some("omp"));
    assert_eq!(layers[0].agent_name.as_deref(), Some("oh my pi (omp)"));
    assert_eq!(layers[1].agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(layers[1].agent_name.as_deref(), Some("claude code"));
    assert_eq!(layers[2].agent_kind.as_deref(), Some("preset-kind"));
    assert_eq!(layers[4].agent_kind.as_deref(), Some("omp"));
    assert_eq!(layers[4].agent_name.as_deref(), Some("oh my pi (omp)"));
    assert_eq!(layers[4].model.as_deref(), None);
    assert_eq!(layers[6].agent_connection_id.as_deref(), Some("project-id"));
    assert!(layers[6].implicit_model);
    assert_eq!(layers[7].agent_connection_id.as_deref(), Some("global-id"));

    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.agent_kind.as_deref(), Some("omp"));
    assert_eq!(resolved.agent_name.as_deref(), Some("oh my pi (omp)"));
    assert_eq!(resolved.agent_source, Some(BindingSource::Step));
    assert_eq!(resolved.agent_connection_id, None);
    // Runtime/project implicit layers merge non-model config options, but their
    // model keys never become an explicit model override.
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("project-effort")
    );
    assert_eq!(resolved.explicit_model, None);
    assert_eq!(resolved.model_status, ModelStatus::Default);
    assert!(!resolved.config_options.contains_key("model"));

    // Binding report entry serializes with the documented camelCase keys.
    let catalog = model_catalog("homelab/auto", &[("homelab/auto", "Auto (Homelab)")]);
    let agent_report = AgentBindingReport {
        ref_kind: "kind".to_string(),
        reference: "omp".to_string(),
        resolved_id: Some("id-1".to_string()),
        resolved_name: Some("Oh My Pi (OMP)".to_string()),
        resolved_kind: Some("omp".to_string()),
        source: "workflowRole:implementer".to_string(),
        pinned: false,
        status: "resolved".to_string(),
    };
    let model_report = ModelBindingReport::from_status(
        Some("homelab/auto"),
        &ModelStatus::Canonical {
            value: "homelab/auto".to_string(),
        },
        Some(&BindingSource::WorkflowRole("implementer".to_string())),
        Some(&catalog),
    );
    let entry = BindingReportEntry {
        actor: "stages[0].steps[0] (role: implementer)".to_string(),
        role: Some("implementer".to_string()),
        agent: agent_report,
        model: model_report,
        warnings: vec![BindingWarning {
            code: "AGENT_LAYER_SKIPPED".to_string(),
            layer: "presetRole:reviewer".to_string(),
            reference: "claude-code".to_string(),
            reason: "unknown agent kind 'claude-code'".to_string(),
        }],
    };
    let value = serde_json::to_value(&entry).expect("serialize report entry");
    assert_eq!(
        value["agent"],
        json!({
            "refKind": "kind",
            "ref": "omp",
            "resolvedId": "id-1",
            "resolvedName": "Oh My Pi (OMP)",
            "resolvedKind": "omp",
            "source": "workflowRole:implementer",
            "pinned": false,
            "status": "resolved"
        })
    );
    assert_eq!(value["model"]["ref"], json!("homelab/auto"));
    assert_eq!(value["model"]["resolvedValue"], json!("homelab/auto"));
    assert_eq!(value["model"]["displayName"], json!("Auto (Homelab)"));
    assert_eq!(value["model"]["source"], json!("workflowRole:implementer"));
    assert_eq!(value["model"]["status"], json!("canonical"));
    assert_eq!(value["warnings"][0]["code"], json!("AGENT_LAYER_SKIPPED"));
    assert_eq!(value["warnings"][0]["layer"], json!("presetRole:reviewer"));
    assert_eq!(value["warnings"][0]["reference"], json!("claude-code"));
    assert_eq!(
        value["warnings"][0]["reason"],
        json!("unknown agent kind 'claude-code'")
    );

    let unverified = ModelBindingReport::from_status(
        Some("my-model"),
        &ModelStatus::CatalogUnavailable {
            raw: "my-model".to_string(),
        },
        Some(&BindingSource::Step),
        None,
    );
    assert_eq!(unverified.status, "unverified");
    assert_eq!(unverified.resolved_value.as_deref(), Some("my-model"));

    // TeamRoleConfig (team presets) uses camelCase logical agent fields.
    let preset_role = TeamRoleConfig {
        role: "reviewer".to_string(),
        label: "Reviewer".to_string(),
        agent_connection_id: None,
        agent_kind: Some("omp".to_string()),
        agent_name: Some("Oh My Pi (OMP)".to_string()),
        config_options: Default::default(),
        instructions: String::new(),
        enabled: true,
        target_node_id: None,
    };
    let role_json = serde_json::to_value(&preset_role).expect("serialize role");
    assert_eq!(role_json["agentKind"], json!("omp"));
    assert_eq!(role_json["agentName"], json!("Oh My Pi (OMP)"));
    let role_back: TeamRoleConfig = serde_json::from_value(json!({
        "role": "reviewer",
        "label": "Reviewer",
        "agentKind": "omp",
        "agentName": "Oh My Pi (OMP)"
    }))
    .expect("deserialize role");
    assert_eq!(role_back.agent_kind.as_deref(), Some("omp"));
    assert_eq!(role_back.agent_name.as_deref(), Some("Oh My Pi (OMP)"));
    assert!(role_back.agent_connection_id.is_none());
}
