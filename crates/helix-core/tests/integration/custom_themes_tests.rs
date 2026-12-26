use std::collections::{HashMap, HashSet};
use std::time::Duration;

use helix_core::attachments::{
    cleanup_attachments_with_grace, get_attachment, preview_cleanup_attachments_with_grace,
    save_attachment, AttachmentStore,
};
use helix_core::db::init_memory_db;
use helix_core::service;
use helix_core::theme_ai::{
    get_custom_themes, normalize_token_color, referenced_theme_background_asset_ids,
    save_custom_themes, CustomThemeBackgroundImage, CustomThemeGlass, CustomThemeRecord,
    CUSTOM_THEMES_APP_SETTING_KEY, MAX_CUSTOM_THEMES, MAX_CUSTOM_THEME_NAME_LEN,
};

fn sample_theme(id: &str, name: &str, polarity: &str, base: &str) -> CustomThemeRecord {
    let mut overrides = HashMap::new();
    overrides.insert("background".to_string(), "120 33% 2.4%".to_string());
    overrides.insert("primary".to_string(), "135 100% 50%".to_string());
    CustomThemeRecord {
        id: id.to_string(),
        name: name.to_string(),
        polarity: polarity.to_string(),
        base_preset_id: base.to_string(),
        overrides,
        glass: None,
        background_image: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        updated_at: "2026-01-01T00:00:00Z".to_string(),
    }
}

#[tokio::test]
async fn get_custom_themes_defaults_empty_and_round_trips() {
    let db = init_memory_db().await.expect("init memory db");

    assert!(get_custom_themes(&db).await.is_empty());

    let dark = sample_theme("custom-matrix01", "Matrix Terminal", "dark", "helix-oled");
    let light = sample_theme("custom-solar01", "Solar Paper", "light", "warm-alabaster");

    let saved = save_custom_themes(&db, vec![dark.clone(), light.clone()])
        .await
        .expect("save custom themes");
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0], dark);
    assert_eq!(saved[1], light);

    let loaded = get_custom_themes(&db).await;
    assert_eq!(loaded, saved);
}

#[tokio::test]
async fn save_custom_themes_sanitizes_invalid_entries_and_normalizes_colors() {
    let db = init_memory_db().await.expect("init memory db");

    let mut overrides = HashMap::new();
    overrides.insert("background".to_string(), "#000".to_string());
    overrides.insert("primary".to_string(), "#3b82f6".to_string());
    overrides.insert("border".to_string(), "  220   16%   32%  ".to_string());
    overrides.insert("card".to_string(), "not-a-color".to_string());
    overrides.insert("unknown-key".to_string(), "#ffffff".to_string());

    let messy = CustomThemeRecord {
        id: "custom-messy01".to_string(),
        name: format!("  {}\nExtra  ", "X".repeat(MAX_CUSTOM_THEME_NAME_LEN + 20)),
        polarity: "dark".to_string(),
        base_preset_id: "does-not-exist".to_string(),
        overrides,
        glass: None,
        background_image: None,
        created_at: "".to_string(),
        updated_at: "".to_string(),
    };

    let duplicate = sample_theme("custom-messy01", "Duplicate", "dark", "nord");
    let invalid_id = sample_theme("nord", "Illegal Builtin", "dark", "nord");
    let invalid_polarity = sample_theme("custom-badpol1", "Sepia", "sepia", "nord");

    let saved = save_custom_themes(&db, vec![messy, duplicate, invalid_id, invalid_polarity])
        .await
        .expect("save sanitized");

    assert_eq!(saved.len(), 1);
    let item = &saved[0];
    assert_eq!(item.id, "custom-messy01");
    assert_eq!(item.name.chars().count(), MAX_CUSTOM_THEME_NAME_LEN);
    assert_eq!(item.base_preset_id, "tron-grid");
    assert!(!item.created_at.is_empty());
    assert!(!item.updated_at.is_empty());
    assert_eq!(item.overrides.get("background").map(String::as_str), Some("0 0% 0%"));
    assert_eq!(
        item.overrides.get("primary").map(String::as_str),
        Some("217.2 91.2% 59.8%")
    );
    assert_eq!(
        item.overrides.get("border").map(String::as_str),
        Some("220 16% 32%")
    );
    assert!(!item.overrides.contains_key("card"));
    assert!(!item.overrides.contains_key("unknown-key"));
}

#[tokio::test]
async fn save_custom_themes_enforces_max_cap() {
    let db = init_memory_db().await.expect("init memory db");
    let many: Vec<CustomThemeRecord> = (0..(MAX_CUSTOM_THEMES + 10))
        .map(|i| {
            sample_theme(
                &format!("custom-theme-{:04}", i),
                &format!("Theme {}", i),
                "dark",
                "nord",
            )
        })
        .collect();

    let saved = save_custom_themes(&db, many).await.expect("save capped");
    assert_eq!(saved.len(), MAX_CUSTOM_THEMES);
}

#[tokio::test]
async fn get_custom_themes_handles_envelope_and_corrupt_json() {
    let db = init_memory_db().await.expect("init memory db");

    // Versioned envelope format should also deserialize cleanly.
    let envelope = serde_json::json!({
        "version": 1,
        "themes": [sample_theme("custom-env01", "Envelope Theme", "light", "helix-paper")]
    })
    .to_string();
    service::set_app_setting(&db, CUSTOM_THEMES_APP_SETTING_KEY, &envelope)
        .await
        .expect("set envelope");

    let loaded = get_custom_themes(&db).await;
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].id, "custom-env01");
    assert_eq!(loaded[0].name, "Envelope Theme");

    // Corrupt JSON falls back cleanly to empty vec.
    service::set_app_setting(&db, CUSTOM_THEMES_APP_SETTING_KEY, "{not valid json")
        .await
        .expect("set corrupt");
    assert!(get_custom_themes(&db).await.is_empty());
}

#[test]
fn normalize_token_color_handles_hex_and_hsl() {
    assert_eq!(normalize_token_color("#fff"), Some("0 0% 100%".to_string()));
    assert_eq!(normalize_token_color("#000000"), Some("0 0% 0%".to_string()));
    assert_eq!(
        normalize_token_color("217.2 91.2% 59.8%"),
        Some("217.2 91.2% 59.8%".to_string())
    );
    assert_eq!(normalize_token_color("361 50% 50%"), None);
    assert_eq!(normalize_token_color("200 101% 50%"), None);
    assert_eq!(normalize_token_color("invalid"), None);
}

#[tokio::test]
async fn save_custom_themes_persists_and_clamps_glass_settings() {
    let db = init_memory_db().await.expect("init memory db");

    let mut frosted = sample_theme("custom-glass01", "Frosted Cyber", "dark", "helix-oled");
    frosted.glass = Some(CustomThemeGlass {
        enabled: true,
        surface_opacity: 0.05, // should clamp to 0.10
        popover_opacity: 1.5,  // should clamp to 1.0
        blur_px: 80,           // should clamp to 32
        border_opacity: 0.35,
        ambient_glow: -0.2,    // should clamp to 0.0
    });

    let saved = save_custom_themes(&db, vec![frosted])
        .await
        .expect("save frosted theme");
    assert_eq!(saved.len(), 1);
    let glass = saved[0].glass.as_ref().expect("glass settings preserved");
    assert!(glass.enabled);
    assert_eq!(glass.surface_opacity, 0.10);
    assert_eq!(glass.popover_opacity, 1.0);
    assert_eq!(glass.blur_px, 32);
    assert_eq!(glass.border_opacity, 0.35);
    assert_eq!(glass.ambient_glow, 0.0);

    let reloaded = get_custom_themes(&db).await;
    assert_eq!(reloaded[0].glass, saved[0].glass);
}

#[tokio::test]
async fn save_custom_themes_persists_and_sanitizes_background_image() {
    let db = init_memory_db().await.expect("init memory db");

    let mut iron_man = sample_theme("custom-ironman1", "Iron Man HUD", "dark", "helix-oled");
    iron_man.background_image = Some(CustomThemeBackgroundImage {
        enabled: true,
        asset_id: Some("  asset-uuid-1234  ".to_string()),
        file_name: Some("  iron-man-suit.png\n ".to_string()),
        opacity: 1.8, // clamps to 1.0
        blur_px: 99,  // clamps to 24
        fit: "invalid-fit".to_string(),
        position: "TOP".to_string(),
    });

    let mut invalid_bg = sample_theme("custom-badbg01", "Bad BG", "dark", "nord");
    invalid_bg.background_image = Some(CustomThemeBackgroundImage {
        enabled: true,
        asset_id: Some("../etc/passwd".to_string()),
        file_name: Some("bad.png".to_string()),
        opacity: 0.5,
        blur_px: 4,
        fit: "cover".to_string(),
        position: "center".to_string(),
    });

    let saved = save_custom_themes(&db, vec![iron_man, invalid_bg])
        .await
        .expect("save themes with background");
    assert_eq!(saved.len(), 2);

    let bg = saved[0]
        .background_image
        .as_ref()
        .expect("valid background image preserved");
    assert!(bg.enabled);
    assert_eq!(bg.asset_id.as_deref(), Some("asset-uuid-1234"));
    assert_eq!(bg.file_name.as_deref(), Some("iron-man-suit.png"));
    assert_eq!(bg.opacity, 1.0);
    assert_eq!(bg.blur_px, 24);
    assert_eq!(bg.fit, "cover");
    assert_eq!(bg.position, "top");

    // Invalid asset_id causes background_image to be stripped cleanly
    assert!(saved[1].background_image.is_none());

    let reloaded = get_custom_themes(&db).await;
    assert_eq!(reloaded[0].background_image, saved[0].background_image);

    let referenced = referenced_theme_background_asset_ids(&db).await;
    assert_eq!(referenced, HashSet::from(["asset-uuid-1234".to_string()]));
}

#[tokio::test]
async fn attachment_cleanup_protects_theme_background_assets_until_unreferenced() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-theme-bg-test-{}",
        uuid::Uuid::new_v4()
    ));
    let store = AttachmentStore::new(tmp_dir.clone());

    let wallpaper_bytes = b"\x89PNG\r\n\x1a\nfake-wallpaper-bytes";
    let stored = save_attachment(
        &db,
        &store,
        None,
        None,
        wallpaper_bytes,
        "image/png",
        Some("iron-man.png"),
        Some("image"),
    )
    .await
    .expect("save wallpaper attachment");

    // Backdate created_at by 10 days so both stale-unattached (24h) and age-based cleanup would target it.
    sqlx::query("UPDATE attachments SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?")
        .bind(&stored.id)
        .execute(&db)
        .await
        .expect("backdate attachment");

    let mut theme = sample_theme("custom-ironman2", "Iron Man", "dark", "helix-oled");
    theme.background_image = Some(CustomThemeBackgroundImage {
        enabled: true,
        asset_id: Some(stored.id.clone()),
        file_name: Some("iron-man.png".to_string()),
        opacity: 0.4,
        blur_px: 2,
        fit: "cover".to_string(),
        position: "center".to_string(),
    });
    save_custom_themes(&db, vec![theme])
        .await
        .expect("save custom theme referencing wallpaper");

    // Dry-run preview and actual cleanup (even with max_age_days = 1) must NOT remove the wallpaper.
    let preview = preview_cleanup_attachments_with_grace(
        &db,
        &store,
        Some(1),
        Duration::ZERO,
        &HashSet::new(),
    )
    .await
    .expect("preview cleanup");
    assert_eq!(preview.removed_db_rows, 0);

    let cleanup = cleanup_attachments_with_grace(&db, &store, Some(1), Duration::ZERO)
        .await
        .expect("run cleanup");
    assert_eq!(cleanup.removed_db_rows, 0);
    assert!(
        get_attachment(&db, &stored.id)
            .await
            .expect("query attachment")
            .is_some(),
        "referenced theme wallpaper must survive cleanup"
    );

    // Once the theme no longer references the asset, cleanup reclaims it.
    save_custom_themes(&db, vec![])
        .await
        .expect("clear custom themes");
    let cleanup_after = cleanup_attachments_with_grace(&db, &store, Some(1), Duration::ZERO)
        .await
        .expect("run cleanup after unreferencing");
    assert_eq!(cleanup_after.removed_db_rows, 1);
    assert!(
        get_attachment(&db, &stored.id)
            .await
            .expect("query attachment")
            .is_none(),
        "unreferenced theme wallpaper should be reclaimed"
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn export_and_import_custom_themes_round_trip_merges_without_overwriting_unrelated() {
    use helix_core::service::{export_custom_themes, import_custom_themes};
    use std::fs;

    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-custom-themes-export-import-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&tmp_dir).expect("create temp dir");
    let db = init_memory_db().await.expect("init db");

    let existing = sample_theme("custom-keep", "Keep Me", "dark", "helix-oled");
    save_custom_themes(&db, vec![existing.clone()])
        .await
        .expect("save existing theme");

    let to_export = sample_theme("custom-exported", "Exported", "light", "helix-paper");
    // Export reads from DB, so save the export set in a separate DB-like flow by writing file directly
    // via service export against a DB containing it.
    let export_db = init_memory_db().await.expect("init export db");
    save_custom_themes(&export_db, vec![to_export.clone()])
        .await
        .expect("save export theme");
    let exported = export_custom_themes(&export_db, &tmp_dir)
        .await
        .expect("export themes");
    assert_eq!(exported.file_name, "helix-custom-themes.json");
    assert!(std::path::Path::new(&exported.saved_path).exists());

    let contents = fs::read_to_string(&exported.saved_path).expect("read export file");
    let parsed: serde_json::Value = serde_json::from_str(&contents).expect("parse export json");
    let themes: Vec<helix_core::theme_ai::CustomThemeRecord> =
        serde_json::from_value(parsed["themes"].clone()).expect("deserialize themes");
    assert_eq!(themes.len(), 1);
    assert_eq!(themes[0].id, "custom-exported");

    let merged = import_custom_themes(&db, themes, None)
        .await
        .expect("import themes");
    assert_eq!(
        merged.len(),
        2,
        "import must merge with existing themes, not overwrite"
    );
    assert!(merged.iter().any(|t| t.id == "custom-keep"));
    assert!(merged.iter().any(|t| t.id == "custom-exported"));

    let _ = fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn import_custom_themes_replaces_same_id_but_keeps_others() {
    use helix_core::service::import_custom_themes;

    let db = init_memory_db().await.expect("init db");
    let keep = sample_theme("custom-keep2", "Keep", "dark", "helix-oled");
    let old = sample_theme("custom-same", "Old Name", "dark", "tron-grid");
    save_custom_themes(&db, vec![keep.clone(), old])
        .await
        .expect("save initial");

    let replacement = sample_theme("custom-same", "New Name", "light", "helix-paper");
    let result = import_custom_themes(&db, vec![replacement], None)
        .await
        .expect("import replacement");
    assert_eq!(result.len(), 2);
    let same = result.iter().find(|t| t.id == "custom-same").unwrap();
    assert_eq!(same.name, "New Name");
    assert_eq!(same.polarity, "light");
    assert!(result.iter().any(|t| t.id == "custom-keep2"));
}

#[tokio::test]
async fn export_single_custom_theme_writes_named_file() {
    use helix_core::service::export_single_custom_theme;
    use std::fs;

    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-single-theme-export-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&tmp_dir).expect("create temp dir");
    let payload = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 1,
        "exported_at": "2026-01-01T00:00:00Z",
        "themes": [sample_theme("custom-one", "My Theme", "dark", "tron-grid")]
    }))
    .expect("serialize payload");

    let result = export_single_custom_theme("My Theme", &payload, &tmp_dir)
        .await
        .expect("export single theme");
    assert_eq!(result.file_name, "My_Theme.json");
    let contents = fs::read_to_string(&result.saved_path).expect("read exported file");
    let parsed: serde_json::Value = serde_json::from_str(&contents).expect("parse json");
    assert_eq!(parsed["version"], 1);
    assert_eq!(parsed["themes"].as_array().unwrap().len(), 1);

    let _ = fs::remove_dir_all(&tmp_dir);
}
