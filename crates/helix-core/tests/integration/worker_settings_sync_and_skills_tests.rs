use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde_json::{json, Value};

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service;
use helix_core::skills::{
    discover_skills, materialize_propagated_skills, package_enabled_skills_for_dir,
    save_agent_skill_to_disk, set_agent_skill_enabled_pref, validate_and_decode_propagated_skills,
    PropagatedSkill, PropagatedSkillFile, SaveAgentSkillInput, SkillScope,
    MAX_PROPAGATED_FILE_BYTES, MAX_PROPAGATED_SKILLS, MAX_PROPAGATED_SKILL_FILES,
    MAX_PROPAGATED_TOTAL_BYTES,
};
use helix_core::theme_ai::CustomThemeRecord;
use helix_core::ui_preferences::{
    get_ui_appearance, get_ui_settings, save_ui_appearance, save_ui_settings, UiAppearanceSettings,
    UiSettings, UI_PREFERENCES_UPDATED_EVENT,
};
use helix_core::worker::{
    apply_worker_settings_sync_payload, build_worker_settings_sync_payload,
    get_synced_default_agent_preferences, sanitize_synced_config_options,
    WorkerSettingsSyncOptions, WorkerSettingsSyncPayload, WORKER_SETTINGS_SYNC_SCHEMA_VERSION,
};
use helix_core::worker_nodes::{
    create_worker_node, get_worker_node, set_worker_node_propagate_skills, update_worker_node,
    UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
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

fn make_temp_dir(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn build_worker_settings_sync_payload_includes_safe_preferences_and_excludes_secrets_and_local_paths()
{
    let db = init_memory_db().await.unwrap();

    let mut ui = UiSettings::default();
    ui.compact_messages = true;
    ui.default_use_worktree = true;
    save_ui_settings(&db, ui.clone(), None).await.unwrap();

    let mut appearance = UiAppearanceSettings::default();
    appearance.color_mode = "light".to_string();
    appearance.accent_color = "emerald".to_string();
    save_ui_appearance(&db, appearance.clone(), None)
        .await
        .unwrap();

    let theme = CustomThemeRecord {
        id: "custom-sync-test".to_string(),
        name: "Sync Test Theme".to_string(),
        polarity: "dark".to_string(),
        base_preset_id: "tron-grid".to_string(),
        overrides: HashMap::from([("--bg-app".to_string(), "#0b1020".to_string())]),
        glass: None,
        background_image: None,
        created_at: "2026-12-22T00:00:00Z".to_string(),
        updated_at: "2026-12-22T00:00:00Z".to_string(),
    };
    service::save_custom_themes(&db, vec![theme.clone()], None)
        .await
        .unwrap();

    service::set_agent_skills_catalog_injection_enabled(&db, true)
        .await
        .unwrap();

    // Seed an agent connection with local command, secret env var, and mixed config options.
    let conn = service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({
            "command": "/usr/local/bin/claude-local-secret-bin",
            "workingDir": "/Users/alice/private-repo",
            "env": { "ANTHROPIC_API_KEY": "sk-ant-super-secret-value" }
        })
        .to_string(),
        Some(
            json!({
                "model": "claude-sonnet-4-5",
                "thought_level": "high",
                "api_key": "sk-must-not-sync",
                "auth_token": "tok-must-not-sync",
                "working_dir": "/home/alice/project",
                "custom_profile": "C:\\Users\\alice\\local.json",
                "unix_profile": "/etc/secret/profile"
            })
            .to_string(),
        ),
    )
    .await
    .unwrap();
    service::set_default_agent_connection(&db, conn.id.clone())
        .await
        .unwrap();

    let payload = build_worker_settings_sync_payload(&db, &WorkerSettingsSyncOptions::default())
        .await
        .unwrap();

    assert_eq!(payload.schema_version, WORKER_SETTINGS_SYNC_SCHEMA_VERSION);
    assert_eq!(payload.ui_settings.as_ref(), Some(&ui));
    assert_eq!(payload.ui_appearance.as_ref(), Some(&appearance));
    assert_eq!(payload.custom_themes.as_ref().map(|t| t.len()), Some(1));
    assert_eq!(
        payload
            .feature_flags
            .as_ref()
            .and_then(|f| f.agent_skills_catalog_injection_enabled),
        Some(true)
    );

    let agent_prefs = payload.default_agent_preferences.as_ref().unwrap();
    assert_eq!(
        agent_prefs.default_agent_name.as_deref(),
        Some("Claude Code")
    );
    assert_eq!(agent_prefs.default_agent_transport.as_deref(), Some("stdio"));
    assert_eq!(
        agent_prefs.default_config_options.get("model").map(String::as_str),
        Some("claude-sonnet-4-5")
    );
    assert_eq!(
        agent_prefs
            .default_config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    assert_eq!(agent_prefs.default_config_options.len(), 2);

    // Ensure serialized JSON never leaks secrets or local paths.
    let serialized = serde_json::to_string(&payload).unwrap();
    assert!(!serialized.contains("sk-ant-super-secret-value"));
    assert!(!serialized.contains("sk-must-not-sync"));
    assert!(!serialized.contains("tok-must-not-sync"));
    assert!(!serialized.contains("claude-local-secret-bin"));
    assert!(!serialized.contains("private-repo"));
    assert!(!serialized.contains("local.json"));
}

#[tokio::test]
async fn apply_worker_settings_sync_payload_persists_domains_emits_events_and_merges_agent_defaults()
{
    let coord_db = init_memory_db().await.unwrap();
    let worker_db = init_memory_db().await.unwrap();

    let mut ui = UiSettings::default();
    ui.compact_messages = true;
    ui.sound_alert_volume = 0.25;
    save_ui_settings(&coord_db, ui.clone(), None).await.unwrap();

    let mut appearance = UiAppearanceSettings::default();
    appearance.font_size = "comfortable".to_string();
    save_ui_appearance(&coord_db, appearance.clone(), None)
        .await
        .unwrap();

    service::set_agent_skills_catalog_injection_enabled(&coord_db, true)
        .await
        .unwrap();

    let coord_agent = service::create_agent_connection(
        &coord_db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "/coord/claude" }).to_string(),
        Some(json!({ "model": "claude-opus-4", "mode": "code" }).to_string()),
    )
    .await
    .unwrap();
    service::set_default_agent_connection(&coord_db, coord_agent.id.clone())
        .await
        .unwrap();

    // Seed worker with a matching agent name pointing to a DIFFERENT local command.
    let worker_agent = service::create_agent_connection(
        &worker_db,
        "claude code".to_string(),
        "stdio".to_string(),
        json!({ "command": "/worker/local/claude" }).to_string(),
        None,
    )
    .await
    .unwrap();

    let payload =
        build_worker_settings_sync_payload(&coord_db, &WorkerSettingsSyncOptions::default())
            .await
            .unwrap();

    let sink = Arc::new(RecordingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let res = apply_worker_settings_sync_payload(&worker_db, payload, Some(&sink_dyn))
        .await
        .unwrap();

    assert!(res.ok);
    assert!(res.warnings.is_empty());
    assert!(res.applied_domains.contains(&"uiSettings".to_string()));
    assert!(res.applied_domains.contains(&"uiAppearance".to_string()));
    assert!(res.applied_domains.contains(&"featureFlags".to_string()));
    assert!(res
        .applied_domains
        .contains(&"defaultAgentPreferences".to_string()));

    assert_eq!(get_ui_settings(&worker_db).await, ui);
    assert_eq!(get_ui_appearance(&worker_db).await, appearance);
    assert!(service::get_agent_skills_catalog_injection_enabled(&worker_db).await);

    let saved_prefs = get_synced_default_agent_preferences(&worker_db)
        .await
        .unwrap();
    assert_eq!(
        saved_prefs.default_agent_name.as_deref(),
        Some("Claude Code")
    );
    assert_eq!(
        saved_prefs.default_config_options.get("model").map(String::as_str),
        Some("claude-opus-4")
    );

    // Worker's local agent connection preserved its local command and merged default_config_options.
    let agents = service::list_agent_connections(&worker_db).await.unwrap();
    let updated_worker_agent = agents.iter().find(|a| a.id == worker_agent.id).unwrap();
    assert!(updated_worker_agent.config.contains("/worker/local/claude"));
    let merged_opts: HashMap<String, String> =
        serde_json::from_str(&updated_worker_agent.default_config_options).unwrap();
    assert_eq!(
        merged_opts.get("model").map(String::as_str),
        Some("claude-opus-4")
    );
    assert_eq!(merged_opts.get("mode").map(String::as_str), Some("code"));

    // Real-time UI preference sync events were emitted.
    let emitted = sink.events();
    assert!(emitted
        .iter()
        .any(|(ev, p)| ev == UI_PREFERENCES_UPDATED_EVENT && p["kind"] == "settings"));
    assert!(emitted
        .iter()
        .any(|(ev, p)| ev == UI_PREFERENCES_UPDATED_EVENT && p["kind"] == "appearance"));

    // Invalid schema versions (0 and > current) are rejected.
    for bad_version in [0_u32, 99] {
        let bad_payload = WorkerSettingsSyncPayload {
            schema_version: bad_version,
            ui_settings: None,
            ui_appearance: None,
            custom_themes: None,
            feature_flags: None,
            default_agent_preferences: None,
            exported_at: String::new(),
        };
        let err = apply_worker_settings_sync_payload(&worker_db, bad_payload, None)
            .await
            .unwrap_err();
        assert!(err.contains("Unsupported worker settings sync schemaVersion"));
    }

    // Partial/empty payload (no domains selected) succeeds cleanly without mutating domains.
    let empty_payload = WorkerSettingsSyncPayload {
        schema_version: WORKER_SETTINGS_SYNC_SCHEMA_VERSION,
        ui_settings: None,
        ui_appearance: None,
        custom_themes: None,
        feature_flags: None,
        default_agent_preferences: None,
        exported_at: String::new(),
    };
    let empty_res = apply_worker_settings_sync_payload(&worker_db, empty_payload, None)
        .await
        .unwrap();
    assert!(empty_res.ok);
    assert!(empty_res.applied_domains.is_empty());
}

#[test]
fn sanitize_synced_config_options_strips_secrets_and_paths() {
    let raw = HashMap::from([
        ("model".to_string(), "gpt-5".to_string()),
        ("reasoning_effort".to_string(), "medium".to_string()),
        ("openai_api_key".to_string(), "sk-123".to_string()),
        ("bearer_token".to_string(), "abc".to_string()),
        ("cwd".to_string(), "/tmp/foo".to_string()),
        ("binary_path".to_string(), "/usr/bin/agent".to_string()),
        ("profile".to_string(), "~/my-profile".to_string()),
    ]);
    let clean = sanitize_synced_config_options(&raw);
    assert_eq!(clean.len(), 2);
    assert_eq!(clean.get("model").map(String::as_str), Some("gpt-5"));
    assert_eq!(
        clean.get("reasoning_effort").map(String::as_str),
        Some("medium")
    );
}

#[tokio::test]
async fn worker_node_propagate_skills_persists_and_toggles() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    // Default opt-in check: propagate_skills defaults to false when omitted
    let default_node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Default Opt-In Node".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9998".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!default_node.propagate_skills);

    let created = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Linux Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            propagate_skills: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(created.propagate_skills);

    let toggled_off = set_worker_node_propagate_skills(&db, &created.id, false)
        .await
        .unwrap();
    assert!(!toggled_off.propagate_skills);
    assert!(!get_worker_node(&db, &created.id).await.unwrap().propagate_skills);

    let updated = update_worker_node(
        &db,
        &store,
        &created.id,
        UpsertWorkerNodeInput {
            name: "Linux Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            propagate_skills: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(updated.propagate_skills);
}

#[tokio::test]
async fn skills_packaging_respects_enabled_state_and_materializes_and_cleans_up_safely() {
    let db = init_memory_db().await.unwrap();
    let project_dir = make_temp_dir("helix-skills-proj");
    let home_dir = make_temp_dir("helix-skills-home");
    let worker_dir = make_temp_dir("helix-skills-worker");

    // 1. Enabled project skill with scripts/ and references/
    let enabled_proj = save_agent_skill_to_disk(
        &SaveAgentSkillInput {
            scope: SkillScope::Project,
            project_id: None,
            name: "rust-audit".to_string(),
            description: "Audit Rust crates".to_string(),
            body: "# Rust Audit\nRun cargo clippy.".to_string(),
            license: None,
            compatibility: None,
            allowed_tools: None,
            paths: vec![],
            metadata: Default::default(),
            disable_model_invocation: false,
            original_name: None,
        },
        Some(&project_dir),
        Some(&home_dir),
    )
    .unwrap();
    let scripts_dir = std::path::Path::new(&enabled_proj.base_dir).join("scripts");
    fs::create_dir_all(&scripts_dir).unwrap();
    fs::write(scripts_dir.join("check.sh"), "#!/bin/sh\necho ok\n").unwrap();

    // 2. Disabled project skill
    let disabled_proj = save_agent_skill_to_disk(
        &SaveAgentSkillInput {
            scope: SkillScope::Project,
            project_id: None,
            name: "disabled-skill".to_string(),
            description: "Should not propagate".to_string(),
            body: "Disabled body".to_string(),
            license: None,
            compatibility: None,
            allowed_tools: None,
            paths: vec![],
            metadata: Default::default(),
            disable_model_invocation: false,
            original_name: None,
        },
        Some(&project_dir),
        Some(&home_dir),
    )
    .unwrap();
    set_agent_skill_enabled_pref(&db, &disabled_proj.skill_key, false, Some("proj-1"))
        .await
        .unwrap();

    // 3. Enabled global skill
    save_agent_skill_to_disk(
        &SaveAgentSkillInput {
            scope: SkillScope::Global,
            project_id: None,
            name: "global-helper".to_string(),
            description: "Global helper skill".to_string(),
            body: "Follow global conventions.".to_string(),
            license: None,
            compatibility: None,
            allowed_tools: None,
            paths: vec![],
            metadata: Default::default(),
            disable_model_invocation: false,
            original_name: None,
        },
        Some(&project_dir),
        Some(&home_dir),
    )
    .unwrap();

    let packaged =
        package_enabled_skills_for_dir(&db, Some("proj-1"), Some(&project_dir), Some(&home_dir))
            .await
            .unwrap();

    let names: Vec<&str> = packaged.skills.iter().map(|s| s.name.as_str()).collect();
    assert!(names.contains(&"rust-audit"));
    assert!(names.contains(&"global-helper"));
    assert!(!names.contains(&"disabled-skill"));

    let audit = packaged
        .skills
        .iter()
        .find(|s| s.name == "rust-audit")
        .unwrap();
    assert!(audit.files.iter().any(|f| f.relative_path == "SKILL.md"));
    assert!(audit
        .files
        .iter()
        .any(|f| f.relative_path == "scripts/check.sh"));

    // Pre-seed an existing skill in worker_dir to verify materialization does NOT clobber it.
    let existing_dir = worker_dir
        .join(".agents")
        .join("skills")
        .join("existing-local");
    fs::create_dir_all(&existing_dir).unwrap();
    fs::write(existing_dir.join("SKILL.md"), "local content").unwrap();

    let materialized = materialize_propagated_skills(&worker_dir, &packaged.skills).unwrap();
    assert_eq!(materialized.created_skill_dirs.len(), 2);
    assert_eq!(materialized.skills.len(), 2);

    let staged_script = worker_dir
        .join(".agents")
        .join("skills")
        .join("rust-audit")
        .join("scripts")
        .join("check.sh");
    assert_eq!(
        fs::read_to_string(&staged_script).unwrap(),
        "#!/bin/sh\necho ok\n"
    );

    // Discoverable by standard skills discovery on the worker.
    let discovered = discover_skills(Some(&worker_dir), Some(&make_temp_dir("empty-home")));
    assert!(discovered.iter().any(|s| s.name == "rust-audit"));
    assert!(discovered.iter().any(|s| s.name == "global-helper"));

    // Cleanup removes materialized skills but preserves pre-existing local skill.
    materialized.cleanup();
    assert!(!worker_dir
        .join(".agents")
        .join("skills")
        .join("rust-audit")
        .exists());
    assert!(existing_dir.join("SKILL.md").exists());

    let _ = fs::remove_dir_all(&project_dir);
    let _ = fs::remove_dir_all(&home_dir);
    let _ = fs::remove_dir_all(&worker_dir);
}

#[test]
fn skills_propagation_rejects_path_traversal_invalid_names_and_size_limits() {
    let valid_md = BASE64_STANDARD.encode(b"---\nname: ok-skill\ndescription: hi\n---\nbody\n");

    let make_skill = |name: &str, rel_paths: Vec<(&str, String)>| PropagatedSkill {
        name: name.to_string(),
        scope: SkillScope::Project,
        description: "desc".to_string(),
        files: rel_paths
            .into_iter()
            .map(|(p, b64)| PropagatedSkillFile {
                relative_path: p.to_string(),
                content_base64: b64,
            })
            .collect(),
    };

    // Path traversal in skill name
    assert!(validate_and_decode_propagated_skills(&[make_skill(
        "../evil",
        vec![("SKILL.md", valid_md.clone())]
    )])
    .is_err());

    // Path traversal in relative file paths
    for bad_path in [
        "../escape.txt",
        "scripts/../../escape.sh",
        "/etc/passwd",
        "scripts\\win.bat",
        "C:\\evil.txt",
        "scripts/./dot.sh",
        "other/foo.txt",
        "evil.txt",
        "scripts/a/b/c/d/too-deep.sh",
    ] {
        let s = make_skill(
            "ok-skill",
            vec![
                ("SKILL.md", valid_md.clone()),
                (bad_path, BASE64_STANDARD.encode(b"x")),
            ],
        );
        assert!(
            validate_and_decode_propagated_skills(&[s]).is_err(),
            "Expected path '{}' to be rejected",
            bad_path
        );
    }

    // Missing SKILL.md
    assert!(validate_and_decode_propagated_skills(&[make_skill(
        "ok-skill",
        vec![("scripts/a.sh", BASE64_STANDARD.encode(b"echo hi"))]
    )])
    .is_err());

    // Invalid base64
    assert!(validate_and_decode_propagated_skills(&[make_skill(
        "ok-skill",
        vec![("SKILL.md", "!!!not-base64!!!".to_string())]
    )])
    .is_err());

    // Per-file size limit exceeded
    let oversized_file = BASE64_STANDARD.encode(vec![b'a'; MAX_PROPAGATED_FILE_BYTES + 1]);
    assert!(validate_and_decode_propagated_skills(&[make_skill(
        "ok-skill",
        vec![("SKILL.md", oversized_file)]
    )])
    .is_err());

    // Total payload size limit exceeded across multiple valid files
    let chunk = BASE64_STANDARD.encode(vec![b'b'; MAX_PROPAGATED_FILE_BYTES]);
    let count_to_exceed = (MAX_PROPAGATED_TOTAL_BYTES / MAX_PROPAGATED_FILE_BYTES) + 1;
    let mut big_skills = Vec::new();
    for i in 0..count_to_exceed {
        big_skills.push(make_skill(
            &format!("skill-{}", i),
            vec![("SKILL.md", chunk.clone())],
        ));
    }
    assert!(validate_and_decode_propagated_skills(&big_skills).is_err());

    // Max skill count exceeded
    let mut too_many = Vec::new();
    for i in 0..(MAX_PROPAGATED_SKILLS + 1) {
        too_many.push(make_skill(
            &format!("skill-{}", i),
            vec![("SKILL.md", valid_md.clone())],
        ));
    }
    assert!(validate_and_decode_propagated_skills(&too_many).is_err());

    // Max files per skill exceeded
    let mut too_many_files = vec![("SKILL.md", valid_md.clone())];
    let script_names: Vec<String> = (0..MAX_PROPAGATED_SKILL_FILES)
        .map(|i| format!("scripts/s{}.sh", i))
        .collect();
    for name in &script_names {
        too_many_files.push((name.as_str(), BASE64_STANDARD.encode(b"echo ok")));
    }
    assert!(validate_and_decode_propagated_skills(&[make_skill(
        "ok-skill",
        too_many_files
    )])
    .is_err());
}
