use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use helix_core::acp::discovery::{
    is_preset_already_configured, resolve_executable_in_dirs, BulkAgentSpec,
};
use helix_core::db::init_db_at;
use helix_core::models::AgentConnection;
use helix_core::service::{bulk_create_agent_connections, list_agent_connections};
use uuid::Uuid;

fn make_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}_{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn resolve_executable_in_dirs_prefers_exe_and_handles_cmd() {
    let dir = make_temp_dir("helix_disc_res");
    let omp_cmd = dir.join("omp.cmd");
    let agy_exe = dir.join("agy.exe");
    let agy_cmd = dir.join("agy.cmd");
    fs::write(&omp_cmd, "@echo off").unwrap();
    fs::write(&agy_exe, "binary").unwrap();
    fs::write(&agy_cmd, "@echo off").unwrap();

    let exts = &[".exe", ".cmd", ".bat"];

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for p in [&omp_cmd, &agy_exe, &agy_cmd] {
            let mut perms = fs::metadata(p).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(p, perms).unwrap();
        }
    }

    let found_omp = resolve_executable_in_dirs("omp", &[dir.clone()], exts);
    assert_eq!(found_omp, Some(omp_cmd));

    let found_agy = resolve_executable_in_dirs("agy", &[dir.clone()], exts);
    assert_eq!(found_agy, Some(agy_exe));

    let missing = resolve_executable_in_dirs("nonexistent-cli", &[dir.clone()], exts);
    assert_eq!(missing, None);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn is_preset_already_configured_matches_full_paths_and_npx_packages() {
    let existing = vec![
        AgentConnection {
            id: "1".to_string(),
            name: "OMP".to_string(),
            transport: "stdio".to_string(),
            config: r#"{"command":"C:\\Users\\test\\AppData\\Roaming\\npm\\omp.cmd","args":["acp"]}"#
                .to_string(),
            is_default: true,
            default_config_options: "{}".to_string(),
            created_at: Utc::now(),
        },
        AgentConnection {
            id: "2".to_string(),
            name: "Claude Code".to_string(),
            transport: "stdio".to_string(),
            config: r#"{"command":"npx","args":["-y","@agentclientprotocol/claude-agent-acp"]}"#
                .to_string(),
            is_default: false,
            default_config_options: "{}".to_string(),
            created_at: Utc::now(),
        },
    ];

    assert!(is_preset_already_configured(
        "omp",
        "omp",
        &["acp".to_string()],
        &existing
    ));
    assert!(is_preset_already_configured(
        "omp",
        "/usr/local/bin/omp",
        &["acp".to_string()],
        &existing
    ));
    assert!(is_preset_already_configured(
        "claude-code",
        "/usr/local/bin/npx",
        &[
            "-y".to_string(),
            "@agentclientprotocol/claude-agent-acp".to_string()
        ],
        &existing
    ));
    assert!(is_preset_already_configured(
        "claude-code",
        r"C:\Program Files\nodejs\NPX.CMD",
        &[
            "-y".to_string(),
            "@agentclientprotocol/claude-agent-acp".to_string()
        ],
        &existing
    ));
    assert!(!is_preset_already_configured(
        "antigravity",
        "/usr/local/bin/agy",
        &["acp".to_string()],
        &existing
    ));
    assert!(!is_preset_already_configured(
        "codex",
        "/usr/local/bin/npx",
        &[
            "-y".to_string(),
            "@agentclientprotocol/codex-acp".to_string()
        ],
        &existing
    ));

    // Legacy @zed-industries/codex-acp should still be recognized as already configured for Codex
    let legacy_codex = vec![AgentConnection {
        id: "3".to_string(),
        name: "Codex".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"npx","args":["-y","@zed-industries/codex-acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
    }];
    assert!(is_preset_already_configured(
        "codex",
        "/usr/local/bin/npx",
        &[
            "-y".to_string(),
            "@agentclientprotocol/codex-acp".to_string()
        ],
        &legacy_codex
    ));

    // Jcode installed under LOCALAPPDATA\jcode\bin\jcode.exe should match the jcode preset
    let jcode_existing = vec![AgentConnection {
        id: "4".to_string(),
        name: "Jcode".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\Users\\test\\AppData\\Local\\jcode\\bin\\jcode.exe","args":["acp"]}"#
            .to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
    }];
    assert!(is_preset_already_configured(
        "jcode",
        "jcode",
        &["acp".to_string()],
        &jcode_existing
    ));
    assert!(is_preset_already_configured(
        "jcode",
        "/usr/local/bin/jcode",
        &["acp".to_string()],
        &jcode_existing
    ));
    assert!(!is_preset_already_configured(
        "jcode",
        "jcode",
        &["acp".to_string()],
        &existing
    ));
}

#[tokio::test]
async fn bulk_create_agent_connections_persists_full_paths_and_sets_default() {
    let dir = make_temp_dir("helix_bulk_db");
    let db_path = dir.join("test.db");
    let db = init_db_at(&db_path).await.expect("init db");

    let created = bulk_create_agent_connections(
        &db,
        vec![
            BulkAgentSpec {
                name: "Antigravity".to_string(),
                transport: "stdio".to_string(),
                command: "/usr/local/bin/agy".to_string(),
                args: vec!["acp".to_string()],
            },
            BulkAgentSpec {
                name: "Oh My Pi (OMP)".to_string(),
                transport: "stdio".to_string(),
                command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd".to_string(),
                args: vec!["acp".to_string()],
            },
            BulkAgentSpec {
                name: "   ".to_string(),
                transport: "stdio".to_string(),
                command: "".to_string(),
                args: vec![],
            },
        ],
    )
    .await
    .expect("bulk create");

    assert_eq!(created.len(), 2);
    assert!(created[0].is_default);
    assert!(!created[1].is_default);

    let all = list_agent_connections(&db).await.expect("list");
    assert_eq!(all.len(), 2);

    let _ = fs::remove_dir_all(&dir);
}
