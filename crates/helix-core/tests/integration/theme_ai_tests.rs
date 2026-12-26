use std::collections::HashMap;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::theme_ai::{
    build_theme_generator_prompt, contrast_ratio_hsl, fallback_tokens_for_polarity,
    generate_custom_theme, parse_and_sanitize_generated_theme,
    parse_and_sanitize_generated_theme_with_context, CustomThemeGlass, GenerateCustomThemeInput,
    MAX_CUSTOM_THEME_NAME_LEN, MAX_THEME_PROMPT_LEN, THEME_TOKEN_KEYS,
};

fn full_matrix_json() -> String {
    serde_json::json!({
        "name": "Matrix Terminal",
        "polarity": "dark",
        "tokens": {
            "background": "#040804",
            "foreground": "#c8ffd0",
            "card": "#071108",
            "card-foreground": "#c8ffd0",
            "popover": "#0a180c",
            "popover-foreground": "#c8ffd0",
            "primary": "#00ff41",
            "primary-foreground": "#021205",
            "secondary": "#0f2212",
            "secondary-foreground": "#c8ffd0",
            "muted": "#0d1c10",
            "muted-foreground": "#6eb878",
            "accent": "#132c17",
            "accent-foreground": "#d4ffda",
            "destructive": "#cc2929",
            "destructive-foreground": "#fafafa",
            "border": "#183b1d",
            "input": "#183b1d",
            "ring": "#00ff41",
            "code-bg": "#020602",
            "code-border": "#143018"
        }
    })
    .to_string()
}

#[test]
fn build_theme_generator_prompt_includes_all_token_keys_and_context() {
    let mut current = HashMap::new();
    current.insert("background".to_string(), "#11151d".to_string());
    current.insert("primary".to_string(), "213 94% 64%".to_string());

    let input = GenerateCustomThemeInput {
        prompt: "make it Matrix themed".to_string(),
        mode: None,
        base_preset_id: Some("helix-oled".to_string()),
        preferred_polarity: Some("dark".to_string()),
        agent_connection_id: None,
        current_name: None,
        current_tokens: Some(current),
        current_glass: None,
    };

    let prompt = build_theme_generator_prompt(&input);
    assert!(prompt.contains("make it Matrix themed"));
    assert!(prompt.contains("helix-oled"));
    assert!(prompt.contains("dark"));
    for key in THEME_TOKEN_KEYS {
        assert!(
            prompt.contains(&format!("\"{}\"", key)),
            "Prompt missing token key {}",
            key
        );
    }
}

#[test]
fn parse_generated_theme_handles_plain_json_with_all_21_tokens() {
    let result = parse_and_sanitize_generated_theme(
        &full_matrix_json(),
        Some("dark"),
        Some("agent-1".to_string()),
    )
    .expect("should parse valid matrix JSON");

    assert_eq!(result.name, "Matrix Terminal");
    assert_eq!(result.polarity, "dark");
    assert_eq!(result.agent_id.as_deref(), Some("agent-1"));
    assert_eq!(result.tokens.len(), THEME_TOKEN_KEYS.len());
    assert!(
        result.warnings.is_empty(),
        "Expected no warnings for valid high-contrast palette, got: {:?}",
        result.warnings
    );
    for key in THEME_TOKEN_KEYS {
        assert!(
            result.tokens.contains_key(key),
            "Missing canonical token {}",
            key
        );
    }
}

#[test]
fn parse_generated_theme_extracts_fenced_markdown_json_with_prose() {
    let wrapped = format!(
        "Sure! Here is a Matrix-inspired theme for Helix:\n\n```json\n{}\n```\n\nEnjoy!",
        full_matrix_json()
    );

    let result = parse_and_sanitize_generated_theme(&wrapped, None, None)
        .expect("should extract fenced JSON");
    assert_eq!(result.name, "Matrix Terminal");
    assert_eq!(result.polarity, "dark");
    assert_eq!(result.tokens.len(), 21);
}

#[test]
fn parse_generated_theme_accepts_3_digit_hex_hsl_and_lenient_top_level() {
    let raw = serde_json::json!({
        "name": format!("  {}\nExtra  ", "Neon".repeat(20)),
        "polarity": "dark",
        "background": "#000",
        "foreground": "#fff",
        "card": "220 15% 10%",
        "primary": "#0f4"
    })
    .to_string();

    let result = parse_and_sanitize_generated_theme(&raw, Some("dark"), None)
        .expect("should accept lenient top-level tokens");

    assert_eq!(result.name.chars().count(), MAX_CUSTOM_THEME_NAME_LEN);
    assert_eq!(
        result.tokens.get("background").map(String::as_str),
        Some("0 0% 0%")
    );
    assert_eq!(
        result.tokens.get("foreground").map(String::as_str),
        Some("0 0% 100%")
    );
    assert_eq!(
        result.tokens.get("card").map(String::as_str),
        Some("220 15% 10%")
    );
    // Missing tokens filled from Tron Grid dark fallback with warning
    assert_eq!(result.tokens.len(), 21);
    assert_eq!(
        result.tokens.get("code-bg").map(String::as_str),
        Some("220 60% 3.9%")
    );
    assert!(helix_core::theme_ai::is_valid_preset_id("tron-grid"));
    assert_eq!(
        helix_core::theme_ai::default_preset_for_polarity("dark"),
        "tron-grid"
    );
    assert!(
        result
            .warnings
            .iter()
            .any(|w| w.contains("missing or invalid token")),
        "Expected fallback warning, got: {:?}",
        result.warnings
    );
}

#[test]
fn parse_generated_theme_fills_missing_and_invalid_tokens_from_fallback() {
    let raw = serde_json::json!({
        "name": "Partial Light",
        "polarity": "light",
        "tokens": {
            "background": "#fcfaf5",
            "foreground": "#1b1917",
            "primary": "#2563eb",
            "card": "not-a-color",
            "border": "#zzz"
        }
    })
    .to_string();

    let result = parse_and_sanitize_generated_theme(&raw, Some("dark"), None)
        .expect("should fall back invalid/missing tokens");

    let light_fallback = fallback_tokens_for_polarity("light");
    assert_eq!(result.polarity, "light");
    assert_eq!(result.tokens.len(), 21);
    assert_eq!(result.tokens.get("card"), light_fallback.get("card"));
    assert_eq!(result.tokens.get("border"), light_fallback.get("border"));
    assert_eq!(result.tokens.get("code-bg"), light_fallback.get("code-bg"));
    assert!(result
        .warnings
        .iter()
        .any(|w| w.contains("18 missing or invalid tokens") && w.contains("light")));
}

#[test]
fn parse_generated_theme_infers_polarity_from_background_luminance() {
    let light_raw = serde_json::json!({
        "tokens": {
            "background": "#f8f9fa",
            "foreground": "#111111",
            "primary": "#0055cc"
        }
    })
    .to_string();

    let light_res = parse_and_sanitize_generated_theme(&light_raw, Some("dark"), None)
        .expect("should infer light polarity");
    assert_eq!(light_res.polarity, "light");
    assert_eq!(light_res.name, "AI Custom Theme");

    let dark_raw = serde_json::json!({
        "tokens": {
            "background": "#0a0e14",
            "foreground": "#e6edf3",
            "primary": "#38bdf8"
        }
    })
    .to_string();

    let dark_res = parse_and_sanitize_generated_theme(&dark_raw, Some("light"), None)
        .expect("should infer dark polarity");
    assert_eq!(dark_res.polarity, "dark");
}

#[test]
fn parse_generated_theme_enforces_wcag_aa_contrast_and_warns() {
    // Deliberately unreadable dark-on-dark and light-on-light foregrounds
    let raw = serde_json::json!({
        "name": "Low Contrast",
        "polarity": "dark",
        "tokens": {
            "background": "#0a0a0a",
            "foreground": "#161616",
            "card": "#111111",
            "card-foreground": "#1c1c1c",
            "primary": "#ffffff",
            "primary-foreground": "#f0f0f0"
        }
    })
    .to_string();

    let result = parse_and_sanitize_generated_theme(&raw, Some("dark"), None)
        .expect("should adjust low contrast foregrounds");

    let fg_ratio = contrast_ratio_hsl(&result.tokens["background"], &result.tokens["foreground"])
        .expect("valid contrast ratio");
    assert!(
        fg_ratio >= 4.5,
        "Expected foreground/background contrast >= 4.5, got {}",
        fg_ratio
    );

    let primary_ratio =
        contrast_ratio_hsl(&result.tokens["primary"], &result.tokens["primary-foreground"])
            .expect("valid primary contrast ratio");
    assert!(
        primary_ratio >= 4.5,
        "Expected primary-foreground/primary contrast >= 4.5, got {}",
        primary_ratio
    );

    assert!(result
        .warnings
        .iter()
        .any(|w| w.contains("Adjusted foreground contrast")));
}

#[test]
fn parse_generated_theme_rejects_invalid_or_insufficient_palette() {
    let err_plain = parse_and_sanitize_generated_theme("I cannot generate JSON right now.", None, None)
        .expect_err("should fail on non-JSON prose");
    assert!(err_plain.contains("valid theme color palette"));

    let too_few = serde_json::json!({
        "name": "Almost Empty",
        "polarity": "dark",
        "tokens": {
            "background": "#000000",
            "foreground": "#ffffff",
            "primary": "invalid"
        }
    })
    .to_string();
    let err_few = parse_and_sanitize_generated_theme(&too_few, None, None)
        .expect_err("should fail when fewer than 3 valid tokens");
    assert!(err_few.contains("valid theme color palette"));
}

#[tokio::test]
async fn generate_custom_theme_validates_prompt_and_errors_when_no_agent_configured() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = SecretStore::ephemeral();

    let empty_err = generate_custom_theme(
        &db,
        &secret_store,
        GenerateCustomThemeInput {
            prompt: "   ".to_string(),
            mode: None,
            base_preset_id: None,
            preferred_polarity: None,
            agent_connection_id: None,
            current_name: None,
            current_tokens: None,
            current_glass: None,
        },
    )
    .await
    .expect_err("empty prompt should error");
    assert!(empty_err.contains("Describe the theme"));

    let long_err = generate_custom_theme(
        &db,
        &secret_store,
        GenerateCustomThemeInput {
            prompt: "a".repeat(MAX_THEME_PROMPT_LEN + 1),
            mode: None,
            base_preset_id: None,
            preferred_polarity: None,
            agent_connection_id: None,
            current_name: None,
            current_tokens: None,
            current_glass: None,
        },
    )
    .await
    .expect_err("overly long prompt should error");
    assert!(long_err.contains("500"));

    let no_agent_err = generate_custom_theme(
        &db,
        &secret_store,
        GenerateCustomThemeInput {
            prompt: "make it Matrix themed".to_string(),
            mode: None,
            base_preset_id: Some("helix-oled".to_string()),
            preferred_polarity: Some("dark".to_string()),
            agent_connection_id: None,
            current_name: None,
            current_tokens: None,
            current_glass: None,
        },
    )
    .await
    .expect_err("should error cleanly when no agent is configured");
    assert!(
        no_agent_err.contains("No agent connection configured"),
        "Unexpected error: {}",
        no_agent_err
    );
}

#[test]
fn parse_generated_theme_extracts_and_clamps_optional_glass_settings() {
    let raw = serde_json::json!({
        "name": "Frosted Neon",
        "polarity": "dark",
        "tokens": {
            "background": "#04080f",
            "foreground": "#e2f1ff",
            "card": "#0b1424",
            "primary": "#00e5ff"
        },
        "glass": {
            "enabled": true,
            "surfaceOpacity": 0.62,
            "popoverOpacity": 0.75,
            "blurPx": 18,
            "borderOpacity": 0.3,
            "ambientGlow": 0.48
        }
    })
    .to_string();

    let parsed = parse_and_sanitize_generated_theme(&raw, Some("dark"), Some("agent-1".into()))
        .expect("should parse theme with glass settings");
    let glass = parsed.glass.expect("glass should be parsed");
    assert!(glass.enabled);
    assert_eq!(glass.surface_opacity, 0.62);
    assert_eq!(glass.popover_opacity, 0.75);
    assert_eq!(glass.blur_px, 18);
    assert_eq!(glass.border_opacity, 0.3);
    assert_eq!(glass.ambient_glow, 0.48);
}

#[test]
fn refine_mode_preserves_existing_tokens_name_and_glass_for_single_aspect_tweak() {
    let mut current_tokens = fallback_tokens_for_polarity("dark");
    current_tokens.insert("background".to_string(), "180 40% 5%".to_string());
    current_tokens.insert("primary".to_string(), "185 95% 50%".to_string());

    let current_glass = CustomThemeGlass {
        enabled: true,
        surface_opacity: 0.7,
        popover_opacity: 0.76,
        blur_px: 16,
        border_opacity: 0.35,
        ambient_glow: 0.4,
    };

    let prompt = build_theme_generator_prompt(&GenerateCustomThemeInput {
        prompt: "make the primary button warm amber".to_string(),
        mode: Some("refine".to_string()),
        base_preset_id: Some("helix-oled".to_string()),
        preferred_polarity: Some("dark".to_string()),
        agent_connection_id: None,
        current_name: Some("Cyber Cyan".to_string()),
        current_tokens: Some(current_tokens.clone()),
        current_glass: Some(current_glass.clone()),
    });
    assert!(prompt.contains("refining an EXISTING theme"));
    assert!(prompt.contains("Cyber Cyan"));
    assert!(prompt.contains("make the primary button warm amber"));

    let raw_tweak = serde_json::json!({
        "tokens": {
            "primary": "#f59e0b"
        }
    })
    .to_string();

    let refined = parse_and_sanitize_generated_theme_with_context(
        &raw_tweak,
        Some("dark"),
        Some("agent-1".into()),
        true,
        Some("Cyber Cyan"),
        Some(&current_tokens),
        Some(&current_glass),
    )
    .expect("single-token refine should succeed");

    assert_eq!(refined.name, "Cyber Cyan");
    assert_eq!(refined.polarity, "dark");
    assert_eq!(refined.tokens.get("background").map(String::as_str), Some("180 40% 5%"));
    assert_ne!(refined.tokens.get("primary").map(String::as_str), Some("185 95% 50%"));
    assert_eq!(refined.glass, Some(current_glass.clone()));
    assert!(
        !refined.warnings.iter().any(|w| w.contains("Filled")),
        "refine should not warn about unchanged tokens"
    );

    let raw_glass_tweak = serde_json::json!({
        "glass": {
            "enabled": true,
            "surfaceOpacity": 0.6,
            "popoverOpacity": 0.7,
            "blurPx": 24,
            "borderOpacity": 0.25,
            "ambientGlow": 0.55
        }
    })
    .to_string();

    let glass_refined = parse_and_sanitize_generated_theme_with_context(
        &raw_glass_tweak,
        Some("dark"),
        Some("agent-1".into()),
        true,
        Some("Cyber Cyan"),
        Some(&current_tokens),
        Some(&current_glass),
    )
    .expect("glass-only refine should succeed");
    assert_eq!(glass_refined.tokens.get("background").map(String::as_str), Some("180 40% 5%"));
    assert_eq!(glass_refined.glass.as_ref().map(|g| g.blur_px), Some(24));
}
