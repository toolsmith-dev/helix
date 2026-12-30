use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::acp::discovery::DetectedAcpAgent;
use helix_core::acp::updater::{
    check_detected_provider_updates, extract_semver, is_newer_version, parse_semver_tuple,
    resolve_provider_update_plan, strip_ansi_escape_codes, truncate_tail_utf8,
    try_acquire_preset_update_lock, update_detected_provider_with_plan,
    AcpProviderUpdateProgressEvent, AcpProviderUpdateStatus, AcpProviderUpdateStrategy,
    ProviderUpdatePlan, RegistryEndpoints, ACP_PROVIDER_UPDATE_PROGRESS_EVENT,
};
use helix_core::events::EventSink;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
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

fn make_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}_{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn make_detected(
    preset_id: &str,
    label: &str,
    command: &str,
    source: &str,
    version: Option<&str>,
) -> DetectedAcpAgent {
    DetectedAcpAgent {
        preset_id: preset_id.to_string(),
        label: label.to_string(),
        command: command.to_string(),
        args: vec![],
        source: source.to_string(),
        version: version.map(String::from),
        already_configured: false,
        auth_hint: None,
    }
}

#[test]
fn semver_extraction_and_comparison_handles_cli_formats() {
    assert_eq!(extract_semver("gemini 0.1.22"), Some("0.1.22".to_string()));
    assert_eq!(extract_semver("opencode v1.2.3"), Some("1.2.3".to_string()));
    assert_eq!(
        extract_semver("2.1.50 (Claude Code)"),
        Some("2.1.50".to_string())
    );
    assert_eq!(
        extract_semver("jcode V0.14.0-rc.1"),
        Some("0.14.0-rc.1".to_string())
    );
    assert_eq!(
        extract_semver("GitHub Copilot CLI 1.0.129."),
        Some("1.0.129".to_string())
    );
    assert_eq!(
        extract_semver("Version 1.2.3. Next sentence"),
        Some("1.2.3".to_string())
    );
    assert_eq!(extract_semver("listening on 127.0.0.1"), None);
    assert_eq!(extract_semver("1.0.129.4"), None);
    assert_eq!(extract_semver("no version here"), None);

    assert_eq!(parse_semver_tuple("v1.2.3"), Some(((1, 2, 3), false)));
    assert_eq!(parse_semver_tuple("1.2.3-beta.1"), Some(((1, 2, 3), true)));

    assert!(is_newer_version("0.1.22", "0.1.23"));
    assert!(is_newer_version("1.0.0-rc.1", "1.0.0"));
    assert!(!is_newer_version("1.0.0", "1.0.0"));
    assert!(!is_newer_version("1.2.0", "1.1.9"));
    assert!(!is_newer_version("1.0.0", "1.0.0-rc.1"));
}

#[test]
fn strategy_resolution_covers_all_presets() {
    // 1. claude-code: binary -> npm_global, npx_companion -> npx_ephemeral
    let claude_bin = resolve_provider_update_plan(
        "claude-code",
        r"C:\Users\dev\AppData\Roaming\npm\claude-agent-acp.cmd",
        "binary",
    );
    assert_eq!(claude_bin.strategy, AcpProviderUpdateStrategy::NpmGlobal);
    assert!(claude_bin.can_auto_update);
    assert_eq!(
        claude_bin.update_command_preview.as_deref(),
        Some("npm install -g @agentclientprotocol/claude-agent-acp@latest")
    );

    let claude_npx = resolve_provider_update_plan("claude-code", "npx", "npx_companion");
    assert_eq!(claude_npx.strategy, AcpProviderUpdateStrategy::NpxEphemeral);
    assert!(claude_npx.can_auto_update);
    assert_eq!(
        claude_npx.update_command_preview.as_deref(),
        Some("npx -y @agentclientprotocol/claude-agent-acp@latest --version")
    );

    // 2. codex
    let codex_bin = resolve_provider_update_plan("codex", "/usr/local/bin/codex-acp", "binary");
    assert_eq!(codex_bin.strategy, AcpProviderUpdateStrategy::NpmGlobal);
    let codex_npx = resolve_provider_update_plan("codex", "/usr/local/bin/npx", "npx");
    assert_eq!(codex_npx.strategy, AcpProviderUpdateStrategy::NpxEphemeral);

    // 3. gemini-cli (pnpm path)
    let gemini_pnpm = resolve_provider_update_plan(
        "gemini-cli",
        "/home/user/.local/share/pnpm/gemini",
        "binary",
    );
    assert_eq!(gemini_pnpm.strategy, AcpProviderUpdateStrategy::NpmGlobal);
    assert_eq!(
        gemini_pnpm.update_command_preview.as_deref(),
        Some("pnpm add -g @google/gemini-cli@latest")
    );

    // 4. omp (bun path)
    let omp_bun = resolve_provider_update_plan("omp", "/home/user/.bun/bin/omp", "binary");
    assert_eq!(omp_bun.strategy, AcpProviderUpdateStrategy::NpmGlobal);
    assert_eq!(
        omp_bun.update_command_preview.as_deref(),
        Some("bun install -g @oh-my-pi/pi-coding-agent@latest")
    );

    // 5. opencode: standalone binary -> self_update_cli; npm-managed -> npm_global
    let opencode_native =
        resolve_provider_update_plan("opencode", "/home/user/.opencode/bin/opencode", "binary");
    assert_eq!(
        opencode_native.strategy,
        AcpProviderUpdateStrategy::SelfUpdateCli
    );
    assert_eq!(opencode_native.args, vec!["upgrade"]);
    assert_eq!(
        opencode_native.update_command_preview.as_deref(),
        Some("opencode upgrade")
    );

    let opencode_npm = resolve_provider_update_plan(
        "opencode",
        r"C:\Users\dev\AppData\Roaming\npm\opencode.cmd",
        "binary",
    );
    assert_eq!(opencode_npm.strategy, AcpProviderUpdateStrategy::NpmGlobal);
    assert_eq!(
        opencode_npm.update_command_preview.as_deref(),
        Some("npm install -g opencode-ai@latest")
    );

    // 6. jcode
    let jcode = resolve_provider_update_plan("jcode", "/home/user/.jcode/bin/jcode", "binary");
    assert_eq!(jcode.strategy, AcpProviderUpdateStrategy::SelfUpdateCli);
    assert_eq!(jcode.args, vec!["self-update"]);

    // 7. hermes
    let hermes = resolve_provider_update_plan("hermes", "/usr/local/bin/hermes", "binary");
    assert_eq!(hermes.strategy, AcpProviderUpdateStrategy::SelfUpdateCli);
    assert_eq!(hermes.args, vec!["update"]);

    // 8. copilot: dedicated CLI self-updates via `copilot update`; npx fallback uses npm
    let copilot = resolve_provider_update_plan("copilot", "/path/copilot", "binary");
    assert_eq!(copilot.strategy, AcpProviderUpdateStrategy::SelfUpdateCli);
    assert!(copilot.can_auto_update);
    assert_eq!(copilot.args, vec!["update"]);
    assert_eq!(
        copilot.update_command_preview.as_deref(),
        Some("copilot update")
    );
    assert_eq!(
        copilot.release_url.as_deref(),
        Some("https://github.com/github/copilot-cli/releases/latest")
    );
    let copilot_npx = resolve_provider_update_plan("copilot", "/usr/local/bin/npx", "npx");
    assert_eq!(
        copilot_npx.strategy,
        AcpProviderUpdateStrategy::NpxEphemeral
    );
    assert_eq!(
        copilot_npx.update_command_preview.as_deref(),
        Some("npx -y @github/copilot@latest --version")
    );

    // 9-12. manual_only presets
    for preset in ["antigravity", "devin-cli", "devin-desktop", "deepseek-harness"] {
        let plan = resolve_provider_update_plan(preset, "/path/to/bin", "binary");
        assert_eq!(plan.strategy, AcpProviderUpdateStrategy::ManualOnly);
        assert!(!plan.can_auto_update);
        assert!(plan.manual_instructions.is_some());
    }

    let devin_cli = resolve_provider_update_plan("devin-cli", "devin", "binary");
    assert_eq!(devin_cli.release_url.as_deref(), Some("https://docs.devin.ai"));
}

#[test]
fn ansi_stripping_and_tail_truncation_preserve_valid_utf8() {
    let raw = "\x1b[32mInstalling\x1b[0m \x1b]0;title\x07package\r\n";
    assert_eq!(strip_ansi_escape_codes(raw), "Installing package\n");

    let multi = "🚀".repeat(10); // 40 bytes
    let truncated = truncate_tail_utf8(multi.as_bytes(), 10);
    assert!(truncated.len() <= 10);
    assert!(truncated.ends_with("🚀"));
}

#[test]
fn dto_serialization_matches_camel_case_and_snake_case_spec() {
    let event = AcpProviderUpdateProgressEvent {
        preset_id: "gemini-cli".to_string(),
        label: "Gemini CLI".to_string(),
        stage: "running".to_string(),
        message: Some("Running npm install".to_string()),
        output_line: Some("added 1 package".to_string()),
        installed_version: Some("0.1.20".to_string()),
        target_version: Some("0.1.22".to_string()),
        error: None,
    };
    let val = serde_json::to_value(&event).unwrap();
    assert_eq!(val["presetId"], "gemini-cli");
    assert_eq!(val["outputLine"], "added 1 package");
    assert_eq!(val["installedVersion"], "0.1.20");
    assert_eq!(val["targetVersion"], "0.1.22");
    assert!(val.get("error").is_none());

    assert_eq!(
        serde_json::to_value(AcpProviderUpdateStrategy::SelfUpdateCli).unwrap(),
        "self_update_cli"
    );
    assert_eq!(
        serde_json::to_value(AcpProviderUpdateStatus::UpdateAvailable).unwrap(),
        "update_available"
    );
}

async fn spawn_mock_registry_server() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");

                let (status, body) = match path {
                    "/@google/gemini-cli/latest" => ("200 OK", r#"{"version":"0.2.0"}"#),
                    "/@oh-my-pi/pi-coding-agent/latest" => ("200 OK", r#"{"version":"1.5.0"}"#),
                    "/opencode-ai/latest" => ("200 OK", r#"{"version":"0.9.5"}"#),
                    "/repos/anomalyco/opencode/releases/latest" => {
                        ("500 Internal Server Error", r#"{"message":"upstream down"}"#)
                    }
                    "/repos/1jehuang/jcode/releases/latest" => (
                        "200 OK",
                        r#"{"tag_name":"v0.4.2","html_url":"https://github.com/1jehuang/jcode/releases/tag/v0.4.2"}"#,
                    ),
                    "/repos/NousResearch/hermes-agent/releases/latest" => {
                        ("403 Forbidden", r#"{"message":"rate limited"}"#)
                    }
                    "/repos/github/copilot-cli/releases/latest" => (
                        "200 OK",
                        r#"{"tag_name":"v1.0.130","html_url":"https://github.com/github/copilot-cli/releases/tag/v1.0.130"}"#,
                    ),
                    _ => ("404 Not Found", r#"{"error":"not found"}"#),
                };

                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });

    base_url
}

#[tokio::test]
async fn check_detected_provider_updates_queries_npm_github_fallback_and_manual() {
    let base = spawn_mock_registry_server().await;
    let endpoints = RegistryEndpoints {
        npm_registry_base: base.clone(),
        github_api_base: base,
    };

    let detected = vec![
        make_detected("gemini-cli", "Gemini CLI", "/usr/bin/gemini", "binary", Some("gemini 0.1.9")),
        make_detected("omp", "Oh My Pi (OMP)", "/home/u/.bun/bin/omp", "binary", Some("1.5.0")),
        make_detected("opencode", "OpenCode", "/home/u/.opencode/bin/opencode", "binary", Some("opencode v0.9.0")),
        make_detected("jcode", "Jcode", "/usr/bin/jcode", "binary", Some("jcode 0.4.2")),
        make_detected("hermes", "Hermes (Local)", "/usr/bin/hermes", "binary", Some("0.1.0")),
        make_detected("antigravity", "Antigravity", "/usr/bin/agy", "binary", Some("1.0.0")),
        make_detected(
            "copilot",
            "GitHub Copilot CLI",
            "/usr/local/bin/copilot",
            "binary",
            Some("GitHub Copilot CLI 1.0.129."),
        ),
    ];

    let checks = check_detected_provider_updates(&detected, None, &endpoints).await;
    assert_eq!(checks.len(), 7);

    let by_id = |id: &str| checks.iter().find(|c| c.preset_id == id).unwrap();

    // gemini-cli: outdated (0.1.9 -> 0.2.0)
    let gemini = by_id("gemini-cli");
    assert_eq!(gemini.installed_version.as_deref(), Some("0.1.9"));
    assert_eq!(gemini.latest_version.as_deref(), Some("0.2.0"));
    assert_eq!(gemini.status, AcpProviderUpdateStatus::UpdateAvailable);
    assert!(gemini.update_available);
    assert!(gemini.can_auto_update);

    // omp: up to date (1.5.0)
    let omp = by_id("omp");
    assert_eq!(omp.status, AcpProviderUpdateStatus::UpToDate);
    assert!(!omp.update_available);

    // opencode: GitHub 500 fell back to npm opencode-ai (0.9.5 > 0.9.0)
    let opencode = by_id("opencode");
    assert_eq!(opencode.installed_version.as_deref(), Some("0.9.0"));
    assert_eq!(opencode.latest_version.as_deref(), Some("0.9.5"));
    assert_eq!(opencode.status, AcpProviderUpdateStatus::UpdateAvailable);
    assert!(opencode.update_available);

    // jcode: GitHub release tag_name v0.4.2 matches installed 0.4.2
    let jcode = by_id("jcode");
    assert_eq!(jcode.status, AcpProviderUpdateStatus::UpToDate);
    assert_eq!(
        jcode.release_url.as_deref(),
        Some("https://github.com/1jehuang/jcode/releases/tag/v0.4.2")
    );

    // hermes: GitHub 403 -> Error status
    let hermes = by_id("hermes");
    assert_eq!(hermes.status, AcpProviderUpdateStatus::Error);
    assert!(!hermes.update_available);
    assert!(hermes.error.as_deref().unwrap_or("").contains("403"));

    // copilot: GitHub release v1.0.130 > installed CLI 1.0.129, updated via self-update CLI
    let copilot = by_id("copilot");
    assert_eq!(copilot.installed_version.as_deref(), Some("1.0.129"));
    assert_eq!(
        copilot.installed_raw_version.as_deref(),
        Some("GitHub Copilot CLI 1.0.129.")
    );
    assert_eq!(copilot.latest_version.as_deref(), Some("1.0.130"));
    assert_eq!(copilot.status, AcpProviderUpdateStatus::UpdateAvailable);
    assert!(copilot.update_available);
    assert!(copilot.can_auto_update);

    // antigravity: manual_only without hitting network
    let agy = by_id("antigravity");
    assert_eq!(agy.status, AcpProviderUpdateStatus::ManualOnly);
    assert!(!agy.can_auto_update);
    assert!(!agy.update_available);
    assert!(agy.manual_instructions.is_some());

    // Preset ID filtering
    let filtered = check_detected_provider_updates(
        &detected,
        Some(&["gemini-cli".to_string(), "antigravity".to_string()]),
        &endpoints,
    )
    .await;
    assert_eq!(filtered.len(), 2);
}

fn create_fake_cli_script(dir: &PathBuf, name: &str, version_file: &PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let script = dir.join(format!("{name}.cmd"));
        let ver_path = version_file.to_string_lossy();
        let content = format!(
            "@echo off\r\n\
             if \"%1\"==\"--version\" (\r\n\
               type \"{ver_path}\"\r\n\
               exit /b 0\r\n\
             )\r\n\
             if \"%1\"==\"upgrade\" (\r\n\
               echo Upgrading {name}...\r\n\
               echo 2.0.0>\"{ver_path}\"\r\n\
               echo Done!\r\n\
               exit /b 0\r\n\
             )\r\n\
             if \"%1\"==\"fail\" (\r\n\
               echo error: simulated upgrade failure 1>&2\r\n\
               exit /b 2\r\n\
             )\r\n\
             if \"%1\"==\"sleep\" (\r\n\
               powershell -NoProfile -Command \"Start-Sleep -Seconds 5\"\r\n\
               exit /b 0\r\n\
             )\r\n\
             exit /b 0\r\n"
        );
        fs::write(&script, content).expect("write cmd script");
        script
    }

    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join(name);
        let ver_path = version_file.to_string_lossy();
        let content = format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then\n\
               cat \"{ver_path}\"\n\
               exit 0\n\
             fi\n\
             if [ \"$1\" = \"upgrade\" ]; then\n\
               echo \"Upgrading {name}...\"\n\
               echo \"2.0.0\" > \"{ver_path}\"\n\
               echo \"Done!\"\n\
               exit 0\n\
             fi\n\
             if [ \"$1\" = \"fail\" ]; then\n\
               echo \"error: simulated upgrade failure\" >&2\n\
               exit 2\n\
             fi\n\
             if [ \"$1\" = \"sleep\" ]; then\n\
               sleep 5\n\
               exit 0\n\
             fi\n\
             exit 0\n"
        );
        fs::write(&script, content).expect("write sh script");
        let mut perms = fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script, perms).unwrap();
        script
    }
}

#[tokio::test]
async fn update_detected_provider_streams_events_reprobes_version_and_handles_errors() {
    let dir = make_temp_dir("helix_provider_upd");
    let ver_file = dir.join("version.txt");
    fs::write(&ver_file, "1.0.0\n").unwrap();

    let fake_cli = create_fake_cli_script(&dir, "fake-opencode", &ver_file);
    let cli_str = fake_cli.to_string_lossy().to_string();

    let detected = make_detected(
        "test-provider-success",
        "Fake OpenCode",
        &cli_str,
        "binary",
        Some("1.0.0"),
    );

    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let success_plan = ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
        can_auto_update: true,
        executable: Some(cli_str.clone()),
        args: vec!["upgrade".to_string()],
        update_command_preview: Some("fake-opencode upgrade".to_string()),
        release_url: None,
        manual_instructions: None,
    };

    let result = update_detected_provider_with_plan(
        &detected,
        success_plan,
        Some("2.0.0".to_string()),
        Duration::from_secs(15),
        Some(&sink_dyn),
    )
    .await;

    assert!(result.ok, "expected ok, got error: {:?}", result.error);
    assert_eq!(result.previous_version.as_deref(), Some("1.0.0"));
    assert_eq!(result.new_version.as_deref(), Some("2.0.0"));
    assert!(result.stdout.contains("Upgrading fake-opencode"));

    let recorded = sink.events();
    assert!(recorded
        .iter()
        .all(|(name, _)| name == ACP_PROVIDER_UPDATE_PROGRESS_EVENT));
    let stages: Vec<String> = recorded
        .iter()
        .filter_map(|(_, v)| v.get("stage").and_then(|s| s.as_str()).map(String::from))
        .collect();
    assert!(stages.contains(&"starting".to_string()));
    assert!(stages.contains(&"running".to_string()));
    assert!(stages.contains(&"verifying".to_string()));
    assert_eq!(stages.last().map(String::as_str), Some("completed"));

    // Failure path (exit code 2)
    let fail_plan = ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
        can_auto_update: true,
        executable: Some(cli_str.clone()),
        args: vec!["fail".to_string()],
        update_command_preview: Some("fake-opencode fail".to_string()),
        release_url: None,
        manual_instructions: None,
    };
    let fail_res = update_detected_provider_with_plan(
        &detected,
        fail_plan,
        None,
        Duration::from_secs(15),
        Some(&sink_dyn),
    )
    .await;
    assert!(!fail_res.ok);
    assert!(fail_res
        .error
        .as_deref()
        .unwrap_or("")
        .contains("simulated upgrade failure"));

    // Timeout path
    let timeout_plan = ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
        can_auto_update: true,
        executable: Some(cli_str.clone()),
        args: vec!["sleep".to_string()],
        update_command_preview: Some("fake-opencode sleep".to_string()),
        release_url: None,
        manual_instructions: None,
    };
    let timeout_res = update_detected_provider_with_plan(
        &detected,
        timeout_plan,
        None,
        Duration::from_secs(1),
        None,
    )
    .await;
    assert!(!timeout_res.ok);
    assert!(timeout_res
        .error
        .as_deref()
        .unwrap_or("")
        .contains("timed out"));

    // Concurrency lock test
    let _held = try_acquire_preset_update_lock("test-provider-lock").expect("acquire lock");
    let locked_detected = make_detected(
        "test-provider-lock",
        "Locked Provider",
        &cli_str,
        "binary",
        Some("1.0.0"),
    );
    let locked_plan = ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
        can_auto_update: true,
        executable: Some(cli_str),
        args: vec!["upgrade".to_string()],
        update_command_preview: Some("fake-opencode upgrade".to_string()),
        release_url: None,
        manual_instructions: None,
    };
    let locked_res = update_detected_provider_with_plan(
        &locked_detected,
        locked_plan,
        None,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert!(!locked_res.ok);
    assert_eq!(
        locked_res.error.as_deref(),
        Some("An update for Locked Provider is already in progress.")
    );
    drop(_held);

    // Manual-only plan fails gracefully without spawning
    let manual_plan = ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::ManualOnly,
        can_auto_update: false,
        executable: None,
        args: vec![],
        update_command_preview: None,
        release_url: None,
        manual_instructions: Some("Update manually via desktop app.".to_string()),
    };
    let manual_res = update_detected_provider_with_plan(
        &detected,
        manual_plan,
        None,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert!(!manual_res.ok);
    assert_eq!(
        manual_res.error.as_deref(),
        Some("Update manually via desktop app.")
    );

    let _ = fs::remove_dir_all(&dir);
}
