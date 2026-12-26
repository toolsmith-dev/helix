use helix_core::db::init_memory_db;
use helix_core::terminal::{
    build_terminal_context, detect_available_shells, load_terminal_config,
    save_terminal_config, DetectedShell, TerminalConfig, TerminalManager,
};

#[tokio::test]
async fn terminal_config_persists_and_normalizes() {
    let db = init_memory_db().await.unwrap();

    let initial = load_terminal_config(&db).await;
    assert_eq!(initial.preferred_shell, "auto");

    let saved = save_terminal_config(
        &db,
        TerminalConfig {
            preferred_shell: "powershell".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(saved.preferred_shell, "powershell");
    assert_eq!(load_terminal_config(&db).await.preferred_shell, "powershell");

    let empty_saved = save_terminal_config(
        &db,
        TerminalConfig {
            preferred_shell: "   ".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(empty_saved.preferred_shell, "auto");
}

#[test]
fn detects_shells_and_builds_host_environment_context() {
    let shells = detect_available_shells();
    assert!(!shells.is_empty());

    let ctx = build_terminal_context(
        &TerminalConfig {
            preferred_shell: shells[0].id.clone(),
        },
        &shells,
    );
    assert!(ctx.contains("[Host Environment]"));
    assert!(ctx.contains(&shells[0].id));
}

#[tokio::test]
async fn terminal_manager_runs_command_captures_truncated_output_and_releases() {
    let manager = TerminalManager::default();
    let shells = detect_available_shells();
    let preferred: Option<&DetectedShell> = shells.first();

    #[cfg(windows)]
    let (cmd, args) = (
        "cmd.exe".to_string(),
        vec!["/C".to_string(), "echo hello_helix_terminal".to_string()],
    );
    #[cfg(not(windows))]
    let (cmd, args) = (
        "sh".to_string(),
        vec!["-c".to_string(), "echo hello_helix_terminal".to_string()],
    );

    let tid = manager
        .create(cmd, args, Vec::new(), None, Some(10), preferred)
        .unwrap();

    let status = manager.wait_for_exit(&tid).await.unwrap();
    assert_eq!(status.exit_code, Some(0));

    let out = manager.output(&tid).unwrap();
    assert!(out.truncated);
    assert!(out.output.len() <= 10);
    assert_eq!(out.exit_status.unwrap().exit_code, Some(0));

    manager.release(&tid).await.unwrap();
    assert!(manager.output(&tid).is_err());
}

#[tokio::test]
async fn terminal_manager_can_kill_running_process() {
    let manager = TerminalManager::default();

    #[cfg(windows)]
    let (cmd, args) = (
        "cmd.exe".to_string(),
        vec!["/C".to_string(), "ping -n 10 127.0.0.1 > nul".to_string()],
    );
    #[cfg(not(windows))]
    let (cmd, args) = (
        "sh".to_string(),
        vec!["-c".to_string(), "sleep 10".to_string()],
    );

    let tid = manager
        .create(cmd, args, Vec::new(), None, None, None)
        .unwrap();
    manager.kill(&tid).await.unwrap();
    let status = manager.wait_for_exit(&tid).await.unwrap();
    assert!(status.exit_code != Some(0));
    manager.release(&tid).await.unwrap();
}
