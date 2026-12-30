use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use helix_core::acp::discovery::{
    check_agent_runtime_prereqs, detect_missing_runtime_from_error, detect_windows_system_account,
    is_preset_already_configured, parse_and_expand_registry_paths, resolve_executable_in_dirs,
    resolve_runtime_account_info, windows_extra_tool_dirs, BulkAgentSpec,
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
            agent_kind: None,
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
            agent_kind: None,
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
        agent_kind: None,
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
        agent_kind: None,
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

    // GitHub Copilot CLI: `copilot`/`copilot.cmd` and `npx @github/copilot` both match
    let copilot_cmd = vec![AgentConnection {
        id: "5".to_string(),
        name: "GitHub Copilot CLI".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\nvm4w\\nodejs\\copilot.cmd","args":["--acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    }];
    assert!(is_preset_already_configured(
        "copilot",
        "copilot",
        &["--acp".to_string()],
        &copilot_cmd
    ));
    assert!(is_preset_already_configured(
        "copilot",
        r"C:\nvm4w\nodejs\copilot.cmd",
        &["--acp".to_string()],
        &copilot_cmd
    ));
    assert!(!is_preset_already_configured(
        "copilot",
        "copilot",
        &["--acp".to_string()],
        &existing
    ));
    assert!(!is_preset_already_configured(
        "gemini-cli",
        "gemini",
        &["--acp".to_string()],
        &copilot_cmd
    ));

    let copilot_npx = vec![AgentConnection {
        id: "6".to_string(),
        name: "GitHub Copilot CLI".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"npx","args":["-y","@github/copilot","--acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    }];
    assert!(is_preset_already_configured(
        "copilot",
        "copilot",
        &["--acp".to_string()],
        &copilot_npx
    ));
    assert!(!is_preset_already_configured(
        "copilot",
        "copilot",
        &["--acp".to_string()],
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
                preset_id: None,
            },
            BulkAgentSpec {
                name: "Oh My Pi (OMP)".to_string(),
                transport: "stdio".to_string(),
                command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd".to_string(),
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
    assert!(created[0].is_default);
    assert!(!created[1].is_default);

    let all = list_agent_connections(&db).await.expect("list");
    assert_eq!(all.len(), 2);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn parse_and_expand_registry_paths_merges_expands_and_deduplicates_case_insensitively() {
    let user = Some(r#"%USERPROFILE%\.volta\bin;"C:\Program Files\nodejs";"#);
    let machine = Some(r"%SystemRoot%\System32;c:\program files\nodejs;%APPDATA%\npm");

    let dirs = parse_and_expand_registry_paths(user, machine, |k| match k {
        "USERPROFILE" => Some(r"C:\Users\alice".to_string()),
        "SystemRoot" => Some(r"C:\Windows".to_string()),
        "APPDATA" => Some(r"C:\Users\alice\AppData\Roaming".to_string()),
        _ => None,
    });

    assert_eq!(
        dirs,
        vec![
            PathBuf::from(r"C:\Users\alice\.volta\bin"),
            PathBuf::from(r"C:\Program Files\nodejs"),
            PathBuf::from(r"C:\Windows\System32"),
            PathBuf::from(r"C:\Users\alice\AppData\Roaming\npm"),
        ]
    );
}

#[test]
fn detect_missing_runtime_from_error_identifies_missing_runtimes() {
    assert_eq!(
        detect_missing_runtime_from_error(
            "agent error: failed to spawn agent command 'npx': program not found"
        ),
        Some("npx")
    );
    assert_eq!(
        detect_missing_runtime_from_error(
            "failed to spawn agent command 'C:\\Program Files\\nodejs\\npx.cmd': The system cannot find the file specified. (os error 2)"
        ),
        Some("npx")
    );
    assert_eq!(
        detect_missing_runtime_from_error(
            "failed to spawn agent command 'node': No such file or directory (os error 2)"
        ),
        Some("node")
    );
    assert_eq!(
        detect_missing_runtime_from_error(
            "failed to spawn agent command 'bunx': program not found"
        ),
        Some("bun")
    );
    assert_eq!(
        detect_missing_runtime_from_error(
            "failed to spawn agent command 'uvx': program not found"
        ),
        Some("uvx")
    );
    assert_eq!(
        detect_missing_runtime_from_error(
            "failed to spawn agent command 'agy': program not found"
        ),
        None
    );
    assert_eq!(
        detect_missing_runtime_from_error("HTTP 401 unauthorized"),
        None
    );
}

#[tokio::test]
async fn check_agent_runtime_prereqs_reports_valid_os() {
    let prereqs = check_agent_runtime_prereqs().await;
    assert!(matches!(prereqs.os.as_str(), "windows" | "macos" | "linux"));
    if prereqs.npx_installed {
        assert!(prereqs.npx_path.is_some());
    }
    let json = serde_json::to_value(&prereqs).expect("serialize AgentRuntimePrereqs");
    assert!(json.get("runningAsSystem").and_then(|v| v.as_bool()).is_some());
}

#[test]
fn windows_extra_tool_dirs_includes_localappdata_agy_and_program_files_antigravity_and_resolves_agy()
{
    let root = make_temp_dir("helix_win_agy_disc");
    let local_app = root.join("LocalAppData");
    let agy_bin = local_app.join("agy").join("bin");
    let pf = root.join("ProgramFiles");
    let pf_antigravity_bin = pf.join("Antigravity").join("bin");
    let user_profile = root.join("UserProfile");

    fs::create_dir_all(&agy_bin).expect("create localappdata agy bin");
    fs::create_dir_all(&pf_antigravity_bin).expect("create programfiles antigravity bin");

    let agy_local_exe = agy_bin.join("agy.exe");
    fs::write(&agy_local_exe, "binary").expect("write agy.exe");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&agy_local_exe).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&agy_local_exe, perms).unwrap();
    }

    let local_str = local_app.to_string_lossy().to_string();
    let pf_str = pf.to_string_lossy().to_string();
    let profile_str = user_profile.to_string_lossy().to_string();

    let dirs = windows_extra_tool_dirs(|key| match key {
        "LOCALAPPDATA" => Some(local_str.clone()),
        "ProgramFiles" => Some(pf_str.clone()),
        "USERPROFILE" => Some(profile_str.clone()),
        _ => None,
    });

    assert!(
        dirs.contains(&agy_bin),
        "expected %LOCALAPPDATA%\\agy\\bin in {:?}",
        dirs
    );
    assert!(
        dirs.contains(&local_app.join("Programs").join("Antigravity").join("bin")),
        "expected %LOCALAPPDATA%\\Programs\\Antigravity\\bin in {:?}",
        dirs
    );
    assert!(
        dirs.contains(&pf_antigravity_bin),
        "expected %ProgramFiles%\\Antigravity\\bin in {:?}",
        dirs
    );
    assert!(
        dirs.contains(&user_profile.join(".antigravity").join("bin")),
        "expected %USERPROFILE%\\.antigravity\\bin in {:?}",
        dirs
    );

    let exts = &[".exe", ".cmd", ".bat", ".com"];
    // Resolves agy.exe in %LOCALAPPDATA%\agy\bin even when absent from PATH
    assert_eq!(
        resolve_executable_in_dirs("agy", &dirs, exts),
        Some(agy_local_exe.clone())
    );

    // Removing the per-user binary falls back to %ProgramFiles%\Antigravity\bin\agy.exe
    fs::remove_file(&agy_local_exe).expect("remove per-user agy.exe");
    let agy_pf_exe = pf_antigravity_bin.join("agy.exe");
    fs::write(&agy_pf_exe, "binary").expect("write programfiles agy.exe");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&agy_pf_exe).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&agy_pf_exe, perms).unwrap();
    }
    assert_eq!(
        resolve_executable_in_dirs("agy", &dirs, exts),
        Some(agy_pf_exe)
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn detect_windows_system_account_identifies_system_and_systemprofile_without_false_positives() {
    // Direct NT AUTHORITY\SYSTEM identity
    assert!(detect_windows_system_account(
        Some("SYSTEM"),
        Some("NT AUTHORITY"),
        Some(r"C:\Windows\System32\config\systemprofile"),
        Some(r"C:\Windows\System32\config\systemprofile\AppData\Local"),
    ));
    assert!(detect_windows_system_account(Some("system"), None, None, None));
    assert!(detect_windows_system_account(
        Some(r"NT AUTHORITY\SYSTEM"),
        None,
        None,
        None,
    ));

    // Windows service running with machine account name ($ suffix) + systemprofile path
    assert!(detect_windows_system_account(
        Some("WIN-SERVER01$"),
        Some("WORKGROUP"),
        Some(r"C:\Windows\System32\config\systemprofile"),
        None,
    ));
    assert!(detect_windows_system_account(
        Some("WIN-SERVER01$"),
        Some("NT AUTHORITY"),
        None,
        None,
    ));
    assert!(detect_windows_system_account(
        None,
        None,
        None,
        Some(r"C:\Windows\SysWOW64\config\systemprofile\AppData\Local"),
    ));

    // Interactive regular user accounts must not trigger SYSTEM detection
    assert!(!detect_windows_system_account(
        Some("alice"),
        Some("WORKSTATION"),
        Some(r"C:\Users\alice"),
        Some(r"C:\Users\alice\AppData\Local"),
    ));
    // Username containing "system" substring must not false-positive
    assert!(!detect_windows_system_account(
        Some("systemadmin"),
        Some("CORP"),
        Some(r"C:\Users\systemadmin"),
        Some(r"C:\Users\systemadmin\AppData\Local"),
    ));
}

#[test]
fn resolve_runtime_account_info_reports_user_profile_and_system_flag_across_platforms() {
    let win_system = resolve_runtime_account_info("windows", |k| match k {
        "USERNAME" => Some("SYSTEM".to_string()),
        "USERDOMAIN" => Some("NT AUTHORITY".to_string()),
        "USERPROFILE" => Some(r"C:\Windows\System32\config\systemprofile".to_string()),
        "LOCALAPPDATA" => {
            Some(r"C:\Windows\System32\config\systemprofile\AppData\Local".to_string())
        }
        _ => None,
    });
    assert_eq!(win_system.os_user.as_deref(), Some(r"NT AUTHORITY\SYSTEM"));
    assert_eq!(
        win_system.user_profile.as_deref(),
        Some(r"C:\Windows\System32\config\systemprofile")
    );
    assert!(win_system.running_as_system);

    let win_user = resolve_runtime_account_info("windows", |k| match k {
        "USERNAME" => Some("justin".to_string()),
        "USERDOMAIN" => Some("DEVBOX".to_string()),
        "USERPROFILE" => Some(r"C:\Users\justin".to_string()),
        "LOCALAPPDATA" => Some(r"C:\Users\justin\AppData\Local".to_string()),
        _ => None,
    });
    assert_eq!(win_user.os_user.as_deref(), Some(r"DEVBOX\justin"));
    assert_eq!(win_user.user_profile.as_deref(), Some(r"C:\Users\justin"));
    assert!(!win_user.running_as_system);

    let linux_user = resolve_runtime_account_info("linux", |k| match k {
        "USER" => Some("alice".to_string()),
        "HOME" => Some("/home/alice".to_string()),
        _ => None,
    });
    assert_eq!(linux_user.os_user.as_deref(), Some("alice"));
    assert_eq!(linux_user.user_profile.as_deref(), Some("/home/alice"));
    assert!(!linux_user.running_as_system);
}
