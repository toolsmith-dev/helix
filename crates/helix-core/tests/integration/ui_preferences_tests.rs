use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::theme_ai::CustomThemeRecord;
use helix_core::ui_preferences::{
    sanitize_pinned_session_ids, UiAppearanceSettings, UiSettings, MAX_PINNED_SESSIONS,
    UI_APPEARANCE_APP_SETTING_KEY, UI_PINNED_SESSIONS_APP_SETTING_KEY,
    UI_PREFERENCES_UPDATED_EVENT, UI_SETTINGS_APP_SETTING_KEY,
};

struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

fn sample_custom_theme(id: &str, name: &str) -> CustomThemeRecord {
    let mut overrides = HashMap::new();
    overrides.insert("background".to_string(), "120 33% 2.4%".to_string());
    overrides.insert("primary".to_string(), "135 100% 50%".to_string());
    CustomThemeRecord {
        id: id.to_string(),
        name: name.to_string(),
        polarity: "dark".to_string(),
        base_preset_id: "helix-oled".to_string(),
        overrides,
        glass: None,
        background_image: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        updated_at: "2026-01-01T00:00:00Z".to_string(),
    }
}

#[test]
fn ui_settings_defaults_partial_serde_and_sanitization() {
    let defaults = UiSettings::default();
    let json = serde_json::to_value(&defaults).expect("serialize defaults");
    assert_eq!(json["showThinking"], true);
    assert_eq!(json["expandFileDiffsByDefault"], false);
    assert_eq!(json["contextTransferDefault"], "ask");
    assert_eq!(json["soundAlertPreset"], "crisp-ping");
    assert_eq!(json["soundAlertVolume"], 0.5);
    assert_eq!(json["desktopNotificationsEnabled"], false);
    assert_eq!(json["uiMode"], "advanced");
    assert_eq!(json["onboardingCompleted"], false);
    assert_eq!(json["maxConcurrentLocalWorkstreams"], 3);
    assert_eq!(json["resourceGuardMaxRamPercent"], 85);
    assert_eq!(json["resourceGuardMaxCpuPercent"], 90);
    assert_eq!(json["captainDelegationPreference"], "auto");

    // Partial JSON fills omitted fields from Default
    let partial: UiSettings =
        serde_json::from_str(r#"{"compactMessages":true,"soundAlertPreset":"soft-chime","uiMode":"simple","onboardingCompleted":true}"#)
            .expect("deserialize partial");
    assert!(partial.compact_messages);
    assert_eq!(partial.sound_alert_preset, "soft-chime");
    assert!(partial.show_thinking);
    assert_eq!(partial.sound_alert_volume, 0.5);
    assert_eq!(partial.ui_mode, "simple");
    assert!(partial.onboarding_completed);

    // Invalid enum values and out-of-range/NaN volumes sanitize cleanly
    let dirty = UiSettings {
        context_transfer_default: "invalid_mode".to_string(),
        sound_alert_preset: "airhorn".to_string(),
        sound_alert_volume: 4.2,
        ui_mode: "power_user".to_string(),
        captain_delegation_preference: "always".to_string(),
        ..Default::default()
    };
    let clean = dirty.sanitized();
    assert_eq!(clean.context_transfer_default, "ask");
    assert_eq!(clean.sound_alert_preset, "crisp-ping");
    assert_eq!(clean.sound_alert_volume, 1.0);
    assert_eq!(clean.ui_mode, "advanced");
    assert_eq!(clean.captain_delegation_preference, "auto");

    for valid in ["auto", "standard", "teamwork"] {
        let parsed: UiSettings = serde_json::from_str(&format!(
            r#"{{"captainDelegationPreference":"{}"}}"#,
            valid
        ))
        .expect("deserialize captain delegation preference");
        assert_eq!(parsed.captain_delegation_preference, valid);
        assert_eq!(parsed.sanitized().captain_delegation_preference, valid);
    }

    let nan_vol = UiSettings {
        sound_alert_volume: f64::NAN,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(nan_vol.sound_alert_volume, 0.5);

    let neg_vol = UiSettings {
        sound_alert_volume: -0.75,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(neg_vol.sound_alert_volume, 0.0);

    // Resource guard settings clamp to valid ranges (1..=12 and 0..=100)
    let low_guards = UiSettings {
        max_concurrent_local_workstreams: 0,
        resource_guard_max_ram_percent: 0,
        resource_guard_max_cpu_percent: 0,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(low_guards.max_concurrent_local_workstreams, 1);
    assert_eq!(low_guards.resource_guard_max_ram_percent, 0);
    assert_eq!(low_guards.resource_guard_max_cpu_percent, 0);

    let high_guards = UiSettings {
        max_concurrent_local_workstreams: 99,
        resource_guard_max_ram_percent: 150,
        resource_guard_max_cpu_percent: 250,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(high_guards.max_concurrent_local_workstreams, 12);
    assert_eq!(high_guards.resource_guard_max_ram_percent, 100);
    assert_eq!(high_guards.resource_guard_max_cpu_percent, 100);
}

#[test]
fn ui_appearance_defaults_partial_serde_and_sanitization() {
    let defaults = UiAppearanceSettings::default();
    let json = serde_json::to_value(&defaults).expect("serialize defaults");
    assert_eq!(json["colorMode"], "dark");
    assert_eq!(json["darkPreset"], "tron-grid");
    assert_eq!(json["lightPreset"], "helix-paper");
    assert_eq!(json["accentColor"], "preset");
    assert_eq!(json["customAccentHex"], "#3b82f6");
    assert_eq!(json["fontSize"], "default");
    assert_eq!(json["cornerRadius"], "sharp");

    // Custom theme IDs and uppercase hex normalize properly
    let custom_valid = UiAppearanceSettings {
        color_mode: "system".to_string(),
        dark_preset: "custom-matrix01".to_string(),
        light_preset: "custom-solar_02".to_string(),
        accent_color: "custom".to_string(),
        custom_accent_hex: "#AABBCC".to_string(),
        font_size: "comfortable".to_string(),
        corner_radius: "rounded".to_string(),
    }
    .sanitized();
    assert_eq!(custom_valid.color_mode, "system");
    assert_eq!(custom_valid.dark_preset, "custom-matrix01");
    assert_eq!(custom_valid.light_preset, "custom-solar_02");
    assert_eq!(custom_valid.custom_accent_hex, "#aabbcc");

    // Invalid values fall back to defaults
    let dirty = UiAppearanceSettings {
        color_mode: "sepia".to_string(),
        dark_preset: "custom-".to_string(),
        light_preset: "not-a-preset".to_string(),
        accent_color: "neon-rainbow".to_string(),
        custom_accent_hex: "#fff".to_string(),
        font_size: "giant".to_string(),
        corner_radius: "pill".to_string(),
    }
    .sanitized();
    assert_eq!(dirty, UiAppearanceSettings::default());
}

#[test]
fn sanitize_pinned_session_ids_trims_deduplicates_and_caps() {
    let input = vec![
        "  sess-1  ".to_string(),
        "".to_string(),
        "   ".to_string(),
        "sess-2".to_string(),
        "sess-1".to_string(),
        "sess-3".to_string(),
    ];
    assert_eq!(
        sanitize_pinned_session_ids(input),
        vec!["sess-1", "sess-2", "sess-3"]
    );

    let many: Vec<String> = (0..(MAX_PINNED_SESSIONS + 25))
        .map(|i| format!("sess-{}", i))
        .collect();
    let capped = sanitize_pinned_session_ids(many);
    assert_eq!(capped.len(), MAX_PINNED_SESSIONS);
    assert_eq!(capped[0], "sess-0");
    assert_eq!(
        capped[MAX_PINNED_SESSIONS - 1],
        format!("sess-{}", MAX_PINNED_SESSIONS - 1)
    );
}

#[tokio::test]
async fn ui_preferences_crud_snapshot_flags_and_event_emission() {
    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // 1. Fresh DB snapshot reports defaults and all has_saved_* = false
    let initial = service::get_ui_preferences(&db).await;
    assert_eq!(initial.settings, UiSettings::default());
    assert!(!initial.has_saved_settings);
    assert_eq!(initial.appearance, UiAppearanceSettings::default());
    assert!(!initial.has_saved_appearance);
    assert!(initial.custom_themes.is_empty());
    assert!(!initial.has_saved_custom_themes);
    assert!(initial.pinned_session_ids.is_empty());
    assert!(!initial.has_saved_pinned_sessions);

    // 2. Update UI settings -> persists & emits event
    let next_settings = UiSettings {
        compact_messages: true,
        default_use_worktree: true,
        context_transfer_default: "compacted".to_string(),
        sound_alert_volume: 0.8,
        ..Default::default()
    };
    let saved_settings = service::update_ui_settings(&db, next_settings.clone(), Some(&sink))
        .await
        .expect("update settings");
    assert_eq!(saved_settings, next_settings);
    assert_eq!(service::get_ui_settings(&db).await, next_settings);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(events[0].1["kind"], "settings");
    assert_eq!(events[0].1["settings"]["compactMessages"], true);
    assert_eq!(events[0].1["settings"]["contextTransferDefault"], "compacted");
    assert!(events[0].1["updatedAt"].is_string());

    // 3. Update UI appearance -> persists & emits event
    let next_appearance = UiAppearanceSettings {
        color_mode: "light".to_string(),
        light_preset: "warm-alabaster".to_string(),
        accent_color: "emerald".to_string(),
        font_size: "large".to_string(),
        corner_radius: "rounded".to_string(),
        ..Default::default()
    };
    let saved_appearance =
        service::update_ui_appearance(&db, next_appearance.clone(), Some(&sink))
            .await
            .expect("update appearance");
    assert_eq!(saved_appearance, next_appearance);
    assert_eq!(service::get_ui_appearance(&db).await, next_appearance);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(events[0].1["kind"], "appearance");
    assert_eq!(events[0].1["appearance"]["colorMode"], "light");
    assert_eq!(events[0].1["appearance"]["lightPreset"], "warm-alabaster");

    // 4. Save custom themes -> persists & emits event
    let theme = sample_custom_theme("custom-sync01", "Sync Matrix");
    let saved_themes = service::save_custom_themes(&db, vec![theme.clone()], Some(&sink))
        .await
        .expect("save custom themes");
    assert_eq!(saved_themes.len(), 1);
    assert_eq!(saved_themes[0].id, "custom-sync01");

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(events[0].1["kind"], "custom_themes");
    assert_eq!(events[0].1["customThemes"][0]["id"], "custom-sync01");

    // 5. Set & toggle pinned sessions -> persists & emits events
    let err = service::toggle_pin_session(&db, "   ".to_string(), Some(&sink))
        .await
        .expect_err("empty session id should fail");
    assert!(err.contains("empty"));
    assert!(recorder.take().is_empty());

    let pinned = service::set_pinned_sessions(
        &db,
        vec![
            "sess-a".to_string(),
            "sess-b".to_string(),
            "sess-a".to_string(),
        ],
        Some(&sink),
    )
    .await
    .expect("set pinned sessions");
    assert_eq!(pinned, vec!["sess-a", "sess-b"]);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(events[0].1["kind"], "pinned_sessions");
    assert_eq!(
        events[0].1["pinnedSessionIds"],
        serde_json::json!(["sess-a", "sess-b"])
    );

    // Toggle adds new session at the front
    let pinned = service::toggle_pin_session(&db, "sess-c".to_string(), Some(&sink))
        .await
        .expect("toggle pin add");
    assert_eq!(pinned, vec!["sess-c", "sess-a", "sess-b"]);
    assert_eq!(recorder.take().len(), 1);

    // Toggle removes existing session
    let pinned = service::toggle_pin_session(&db, "sess-a".to_string(), Some(&sink))
        .await
        .expect("toggle pin remove");
    assert_eq!(pinned, vec!["sess-c", "sess-b"]);
    assert_eq!(recorder.take().len(), 1);

    // 6. Snapshot now has all has_saved_* = true
    let snapshot = service::get_ui_preferences(&db).await;
    assert!(snapshot.has_saved_settings);
    assert!(snapshot.has_saved_appearance);
    assert!(snapshot.has_saved_custom_themes);
    assert!(snapshot.has_saved_pinned_sessions);
    assert_eq!(snapshot.settings, next_settings);
    assert_eq!(snapshot.appearance, next_appearance);
    assert_eq!(snapshot.custom_themes.len(), 1);
    assert_eq!(snapshot.pinned_session_ids, vec!["sess-c", "sess-b"]);
}

#[tokio::test]
async fn corrupt_json_in_app_settings_falls_back_to_defaults() {
    let db = init_memory_db().await.expect("init memory db");

    service::set_app_setting(&db, UI_SETTINGS_APP_SETTING_KEY, "{not valid json")
        .await
        .expect("set corrupt settings");
    service::set_app_setting(&db, UI_APPEARANCE_APP_SETTING_KEY, "[]")
        .await
        .expect("set corrupt appearance");
    service::set_app_setting(&db, UI_PINNED_SESSIONS_APP_SETTING_KEY, "{\"bad\":true}")
        .await
        .expect("set corrupt pinned");

    assert_eq!(service::get_ui_settings(&db).await, UiSettings::default());
    assert_eq!(
        service::get_ui_appearance(&db).await,
        UiAppearanceSettings::default()
    );
    assert!(service::get_pinned_sessions(&db).await.is_empty());
}

#[tokio::test]
async fn delete_session_and_delete_project_prune_pinned_sessions() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = AcpSessionManager::default();

    let project = service::create_project(
        &db,
        "PinTest".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let s1 = service::create_session(
        &db,
        Some(project.id.clone()),
        "Session 1".to_string(),
        None,
    )
    .await
    .expect("create s1");
    let s2 = service::create_session(
        &db,
        Some(project.id.clone()),
        "Session 2".to_string(),
        None,
    )
    .await
    .expect("create s2");
    let standalone = service::create_session(&db, None, "Standalone".to_string(), None)
        .await
        .expect("create standalone");

    // Deleting a session before pinned sessions are ever saved should not mark has_saved_pinned_sessions
    let temp = service::create_session(&db, None, "Temp".to_string(), None)
        .await
        .expect("create temp");
    service::delete_session(&db, &acp_manager, temp.id)
        .await
        .expect("delete temp");
    assert!(!service::get_ui_preferences(&db).await.has_saved_pinned_sessions);

    // Pin all 3 sessions
    service::set_pinned_sessions(
        &db,
        vec![s1.id.clone(), s2.id.clone(), standalone.id.clone()],
        None,
    )
    .await
    .expect("pin all");

    // Delete s1 -> s1 removed from pinned list
    service::delete_session(&db, &acp_manager, s1.id.clone())
        .await
        .expect("delete s1");
    assert_eq!(
        service::get_pinned_sessions(&db).await,
        vec![s2.id.clone(), standalone.id.clone()]
    );

    // Delete project -> s2 (owned by project) removed, standalone remains
    service::delete_project(&db, &acp_manager, project.id)
        .await
        .expect("delete project");
    assert_eq!(
        service::get_pinned_sessions(&db).await,
        vec![standalone.id.clone()]
    );
}

#[tokio::test]
async fn ui_settings_persists_sidebar_visibility_and_workspace_shortcuts() {
    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    let next_settings = UiSettings {
        show_sidebar_mission_control: false,
        show_sidebar_workflows: false,
        show_sidebar_inbox: false,
        show_sidebar_pull_requests: true,
        show_sidebar_issues: false,
        workspace_shortcuts: helix_core::ui_preferences::WorkspaceShortcuts {
            mission_control: "Alt+1".to_string(),
            inbox: "Alt+2".to_string(),
            pull_requests: "".to_string(),
            issues: "Ctrl+Shift+9".to_string(),
            toggle_sidebar: "Alt+B".to_string(),
            open_model_picker: "Ctrl+Shift+O".to_string(),
            ..Default::default()
        },
        ..Default::default()
    };

    let saved = service::update_ui_settings(&db, next_settings.clone(), Some(&sink))
        .await
        .expect("update ui settings");
    assert_eq!(saved, next_settings);
    assert_eq!(service::get_ui_settings(&db).await, next_settings);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["settings"]["showSidebarMissionControl"], false);
    assert_eq!(events[0].1["settings"]["showSidebarWorkflows"], false);
    assert_eq!(events[0].1["settings"]["showSidebarInbox"], false);
    assert_eq!(events[0].1["settings"]["showSidebarPullRequests"], true);
    assert_eq!(events[0].1["settings"]["showSidebarIssues"], false);
    assert_eq!(
        events[0].1["settings"]["workspaceShortcuts"]["missionControl"],
        "Alt+1"
    );
    assert_eq!(
        events[0].1["settings"]["workspaceShortcuts"]["pullRequests"],
        ""
    );
}

#[tokio::test]
async fn ui_settings_persists_and_clamps_resource_guard_settings() {
    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // Legacy partial JSON without resource guard fields falls back to defaults (3, 85, 90)
    service::set_app_setting(
        &db,
        UI_SETTINGS_APP_SETTING_KEY,
        r#"{"compactMessages":true,"uiMode":"simple"}"#,
    )
    .await
    .expect("seed legacy json");
    let loaded_legacy = service::get_ui_settings(&db).await;
    assert_eq!(loaded_legacy.max_concurrent_local_workstreams, 3);
    assert_eq!(loaded_legacy.resource_guard_max_ram_percent, 85);
    assert_eq!(loaded_legacy.resource_guard_max_cpu_percent, 90);
    assert!(loaded_legacy.compact_messages);

    // Persisting valid custom values round-trips via DB and emits camelCase event fields
    let custom = UiSettings {
        max_concurrent_local_workstreams: 6,
        resource_guard_max_ram_percent: 75,
        resource_guard_max_cpu_percent: 0,
        ..Default::default()
    };
    let saved = service::update_ui_settings(&db, custom.clone(), Some(&sink))
        .await
        .expect("save custom resource guards");
    assert_eq!(saved.max_concurrent_local_workstreams, 6);
    assert_eq!(saved.resource_guard_max_ram_percent, 75);
    assert_eq!(saved.resource_guard_max_cpu_percent, 0);
    assert_eq!(service::get_ui_settings(&db).await, custom);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["settings"]["maxConcurrentLocalWorkstreams"], 6);
    assert_eq!(events[0].1["settings"]["resourceGuardMaxRamPercent"], 75);
    assert_eq!(events[0].1["settings"]["resourceGuardMaxCpuPercent"], 0);

    // Persisting out-of-range values clamps before writing to SQLite
    let out_of_range = UiSettings {
        max_concurrent_local_workstreams: 0,
        resource_guard_max_ram_percent: 140,
        resource_guard_max_cpu_percent: 999,
        ..Default::default()
    };
    let clamped = service::update_ui_settings(&db, out_of_range, None)
        .await
        .expect("save clamped resource guards");
    assert_eq!(clamped.max_concurrent_local_workstreams, 1);
    assert_eq!(clamped.resource_guard_max_ram_percent, 100);
    assert_eq!(clamped.resource_guard_max_cpu_percent, 100);
    let persisted = service::get_ui_settings(&db).await;
    assert_eq!(persisted.max_concurrent_local_workstreams, 1);
    assert_eq!(persisted.resource_guard_max_ram_percent, 100);
    assert_eq!(persisted.resource_guard_max_cpu_percent, 100);
}

#[tokio::test]
async fn ui_settings_show_sidebar_workflows_defaults_true_for_legacy_json_and_round_trips() {
    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // Legacy JSON without showSidebarWorkflows must default to true
    service::set_app_setting(
        &db,
        UI_SETTINGS_APP_SETTING_KEY,
        r#"{"showSidebarMissionControl":false,"showSidebarInbox":false,"showSidebarPullRequests":false,"showSidebarIssues":false}"#,
    )
    .await
    .expect("seed legacy sidebar json");

    let loaded_legacy = service::get_ui_settings(&db).await;
    assert!(loaded_legacy.show_sidebar_workflows);
    assert!(!loaded_legacy.show_sidebar_mission_control);
    assert!(!loaded_legacy.show_sidebar_inbox);
    assert!(!loaded_legacy.show_sidebar_pull_requests);
    assert!(!loaded_legacy.show_sidebar_issues);

    // Round-trip false
    let hidden = UiSettings {
        show_sidebar_workflows: false,
        ..Default::default()
    };
    let saved_hidden = service::update_ui_settings(&db, hidden.clone(), Some(&sink))
        .await
        .expect("save show_sidebar_workflows=false");
    assert!(!saved_hidden.show_sidebar_workflows);
    assert!(!service::get_ui_settings(&db).await.show_sidebar_workflows);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["settings"]["showSidebarWorkflows"], false);

    // Round-trip true
    let shown = UiSettings {
        show_sidebar_workflows: true,
        ..hidden
    };
    let saved_shown = service::update_ui_settings(&db, shown, Some(&sink))
        .await
        .expect("save show_sidebar_workflows=true");
    assert!(saved_shown.show_sidebar_workflows);
    assert!(service::get_ui_settings(&db).await.show_sidebar_workflows);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["settings"]["showSidebarWorkflows"], true);
}

#[tokio::test]
async fn ui_settings_auto_resume_interrupted_sessions_defaults_false_and_roundtrips() {
    let db = init_memory_db().await.expect("init memory db");
    let recorder = Arc::new(RecordingEventSink::new());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // Default must be false for safety.
    assert!(!UiSettings::default().auto_resume_interrupted_sessions);
    assert!(!service::get_ui_settings(&db).await.auto_resume_interrupted_sessions);

    // Legacy JSON without field defaults to false.
    service::set_app_setting(&db, UI_SETTINGS_APP_SETTING_KEY, r#"{"compactMessages":true}"#)
        .await
        .expect("seed legacy json");
    assert!(!service::get_ui_settings(&db).await.auto_resume_interrupted_sessions);

    // Enabling persists and emits camelCase JSON field.
    let updated = UiSettings {
        auto_resume_interrupted_sessions: true,
        ..Default::default()
    };
    let saved = service::update_ui_settings(&db, updated, Some(&sink))
        .await
        .expect("save auto resume");
    assert!(saved.auto_resume_interrupted_sessions);
    assert!(service::get_ui_settings(&db).await.auto_resume_interrupted_sessions);

    let events = recorder.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["settings"]["autoResumeInterruptedSessions"], true);
}
