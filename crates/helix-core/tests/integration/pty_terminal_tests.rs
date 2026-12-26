use std::sync::Arc;
use std::time::{Duration, Instant};

use helix_core::db::init_memory_db;
use helix_core::events::EventHub;
use helix_core::service::{self, AcpSessionManager};
use helix_core::terminal::{
    decode_utf8_streaming, detect_available_shells, resolve_interactive_shell, DetectedShell,
    PtyCreateOptions, PtySessionManager, TerminalConfig,
};

#[test]
fn decode_utf8_streaming_handles_split_multibyte_characters() {
    let mut pending = Vec::new();
    // "🚀" is 4 bytes: F0 9F 9A 80
    let rocket = "🚀".as_bytes();
    assert_eq!(decode_utf8_streaming(&mut pending, b"hi "), "hi ");
    assert_eq!(decode_utf8_streaming(&mut pending, &rocket[..2]), "");
    assert_eq!(pending.len(), 2);
    assert_eq!(decode_utf8_streaming(&mut pending, &rocket[2..]), "🚀");
    assert!(pending.is_empty());

    // Invalid interior byte is replaced with U+FFFD without losing following valid ASCII
    let mixed = decode_utf8_streaming(&mut pending, &[0xFF, b'o', b'k']);
    assert_eq!(mixed, "\u{FFFD}ok");
    assert!(pending.is_empty());
}

#[test]
fn resolve_interactive_shell_respects_config_and_override() {
    let shells = vec![
        DetectedShell {
            id: "pwsh".to_string(),
            name: "PowerShell 7".to_string(),
            executable: "/usr/bin/pwsh".to_string(),
        },
        DetectedShell {
            id: "bash".to_string(),
            name: "Bash".to_string(),
            executable: "/bin/bash".to_string(),
        },
    ];

    let cfg = TerminalConfig {
        preferred_shell: "bash".to_string(),
    };
    let (prog, args, label) = resolve_interactive_shell(None, &cfg, &shells);
    assert_eq!(prog, "/bin/bash");
    assert!(args.is_empty());
    assert_eq!(label, "Bash");

    // Explicit shell ID override takes precedence over TerminalConfig
    let (prog, args, label) = resolve_interactive_shell(Some("pwsh"), &cfg, &shells);
    assert_eq!(prog, "/usr/bin/pwsh");
    assert_eq!(args, vec!["-NoLogo".to_string()]);
    assert_eq!(label, "PowerShell 7");

    // Explicit custom executable path
    let (prog, args, label) = resolve_interactive_shell(Some("/custom/mysh"), &cfg, &shells);
    assert_eq!(prog, "/custom/mysh");
    assert!(args.is_empty());
    assert_eq!(label, "mysh");
}

#[tokio::test]
async fn pty_lifecycle_write_output_resize_scrollback_and_close() {
    let manager = PtySessionManager::default();
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let shells = detect_available_shells();
    let cfg = TerminalConfig::default();

    #[cfg(windows)]
    let explicit_shell = Some("cmd".to_string());
    #[cfg(not(windows))]
    let explicit_shell = Some("sh".to_string());

    let created = manager
        .create(
            PtyCreateOptions {
                session_id: Some("session-pty-1".to_string()),
                cwd: None,
                shell: explicit_shell,
                cols: Some(80),
                rows: Some(24),
                title: Some("Test Shell".to_string()),
            },
            &cfg,
            &shells,
            Some(hub.clone()),
        )
        .expect("create PTY");

    assert!(created.running);
    assert_eq!(created.cols, 80);
    assert_eq!(created.rows, 24);
    assert_eq!(created.title, "Test Shell");
    assert_eq!(created.session_id.as_deref(), Some("session-pty-1"));

    // Listed under session-pty-1, not under other sessions
    assert_eq!(manager.list(Some("session-pty-1")).unwrap().len(), 1);
    assert_eq!(manager.list(Some("other-session")).unwrap().len(), 0);

    // Resize PTY and verify metadata updates
    manager.resize(&created.id, 120, 40).expect("resize PTY");
    let after_resize = manager.get(&created.id).expect("get PTY");
    assert_eq!(after_resize.cols, 120);
    assert_eq!(after_resize.rows, 40);

    // Write a command and wait for marker to appear in streamed events
    let marker = "HELIX_CORE_PTY_MARKER_12345";
    #[cfg(windows)]
    let cmd_line = format!("echo {}\r\n", marker);
    #[cfg(not(windows))]
    let cmd_line = format!("echo {}\n", marker);

    manager.write(&created.id, &cmd_line).expect("write to PTY");

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut saw_marker = false;
    let mut accumulated = String::new();
    while Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
            Ok(Ok(raw)) => {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if v.get("event").and_then(|e| e.as_str()) == Some("pty-output")
                        && v["payload"]["ptyId"].as_str() == Some(created.id.as_str())
                    {
                        if let Some(chunk) = v["payload"]["data"].as_str() {
                            accumulated.push_str(chunk);
                            if accumulated.contains(marker) {
                                saw_marker = true;
                                break;
                            }
                        }
                    }
                }
            }
            _ => {
                if let Ok(sb) = manager.get_scrollback(&created.id) {
                    if sb.data.contains(marker) {
                        saw_marker = true;
                        break;
                    }
                }
            }
        }
    }
    assert!(
        saw_marker,
        "Expected marker '{}' in PTY output, got: {:?}",
        marker, accumulated
    );

    let scrollback = manager
        .get_scrollback(&created.id)
        .expect("get scrollback");
    assert!(scrollback.data.contains(marker));
    assert!(scrollback.seq > 0);

    // Close PTY and verify cleanup
    manager.close(&created.id).expect("close PTY");
    assert!(manager.get(&created.id).is_err());
    assert!(manager.write(&created.id, "echo nope\n").is_err());
    assert!(manager.list(Some("session-pty-1")).unwrap().is_empty());
}

#[tokio::test]
async fn pty_create_service_defaults_to_session_worktree_and_cleans_up_on_delete() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = AcpSessionManager::default();

    let tmp_root = std::env::temp_dir().join(format!(
        "helix-pty-wt-test-{}",
        uuid::Uuid::new_v4()
    ));
    let wt_dir = tmp_root.join("worktree-alpha");
    std::fs::create_dir_all(&wt_dir).expect("create temp worktree dir");

    let project = service::create_project(
        &db,
        "PTY Test Project".to_string(),
        String::new(),
        String::new(),
        tmp_root.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "PTY Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    // Assign a worktree path to the session
    sqlx::query("UPDATE sessions SET worktree_path = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(&session.id)
        .execute(&db)
        .await
        .expect("set worktree_path");

    #[cfg(windows)]
    let explicit_shell = Some("cmd".to_string());
    #[cfg(not(windows))]
    let explicit_shell = Some("sh".to_string());

    let pty = service::pty_create(
        &db,
        &acp,
        None,
        Some(session.id.clone()),
        None,
        explicit_shell,
        Some(80),
        Some(24),
        None,
    )
    .await
    .expect("service pty_create");

    assert_eq!(
        std::path::Path::new(&pty.cwd),
        wt_dir.as_path(),
        "PTY should default to session worktree_path"
    );

    // Deleting the Helix session should cleanly terminate and remove all its PTYs
    service::delete_session(&db, &acp, session.id.clone())
        .await
        .expect("delete session");

    assert!(service::pty_list(&acp, Some(session.id)).unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&tmp_root);
}
