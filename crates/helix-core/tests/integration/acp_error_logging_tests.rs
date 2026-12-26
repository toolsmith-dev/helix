use std::path::Path;
use std::sync::{Arc, Mutex};

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::TrafficLogger;
use helix_core::error_log::{
    disk_full_hint_for_text, format_acp_diagnostic_error, is_disk_full_io_error, is_disk_full_text,
    summarize_stderr_lines, PersistentErrorEntry, PersistentErrorLogger, DISK_FULL_HINT,
};

#[test]
fn disk_full_detection_covers_io_errors_and_text_patterns() {
    let storage_full = std::io::Error::new(std::io::ErrorKind::StorageFull, "disk full");
    assert!(is_disk_full_io_error(&storage_full));

    #[cfg(windows)]
    {
        let win_112 = std::io::Error::from_raw_os_error(112);
        assert!(is_disk_full_io_error(&win_112));
        let win_39 = std::io::Error::from_raw_os_error(39);
        assert!(is_disk_full_io_error(&win_39));
    }

    #[cfg(unix)]
    {
        let enospc = std::io::Error::from_raw_os_error(28);
        assert!(is_disk_full_io_error(&enospc));
    }

    let other = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "access denied");
    assert!(!is_disk_full_io_error(&other));

    assert!(is_disk_full_text("Error: ENOSPC: no space left on device, write"));
    assert!(is_disk_full_text(
        "There is not enough space on the disk. (os error 112)"
    ));
    assert!(is_disk_full_text("SQLITE_FULL: database or disk is full"));
    assert!(!is_disk_full_text("connection reset by peer"));
    assert_eq!(
        disk_full_hint_for_text("write failed: ENOSPC"),
        Some(DISK_FULL_HINT)
    );
    assert_eq!(disk_full_hint_for_text(DISK_FULL_HINT), None);
}

#[test]
fn summarize_stderr_lines_strips_ansi_filters_empty_and_truncates() {
    let lines = vec![
        "   ".to_string(),
        "\x1b[31mError line 1\x1b[0m".to_string(),
        "".to_string(),
        "Error line 2".to_string(),
        "Error line 3".to_string(),
        "Error line 4".to_string(),
    ];
    let summary = summarize_stderr_lines(&lines, 2, 200).expect("should produce summary");
    assert_eq!(summary, "Error line 3 | Error line 4");

    let ansi_only = vec!["\x1b[32m  \x1b[0m".to_string()];
    assert_eq!(summarize_stderr_lines(&ansi_only, 5, 200), None);

    let truncated = summarize_stderr_lines(&lines, 4, 20).expect("should truncate");
    assert!(truncated.ends_with("..."));
    assert!(truncated.chars().count() <= 20);
}

#[test]
fn format_acp_diagnostic_error_includes_phase_exit_stderr_hint_and_log_path() {
    let log_path = Path::new("/tmp/helix/logs/helix-errors.log");
    let msg = format_acp_diagnostic_error(
        "initialize",
        Some("Claude Code"),
        "agent process exited before responding",
        Some("exit code 1"),
        Some("Error: ENOSPC: no space left on device"),
        Some(log_path),
    );

    assert!(msg.contains("ACP initialize failed for 'Claude Code'"));
    assert!(msg.contains("Process status: exit code 1"));
    assert!(msg.contains("Agent stderr: Error: ENOSPC: no space left on device"));
    assert!(msg.contains(DISK_FULL_HINT));
    assert!(msg.contains("Details logged to:"));
    assert!(msg.contains("helix-errors.log"));
}

#[test]
fn persistent_error_logger_writes_jsonl_rotates_and_ignores_write_failures() {
    let temp_dir = std::env::temp_dir().join(format!(
        "helix-error-log-test-{}",
        uuid::Uuid::new_v4()
    ));
    let log_path = temp_dir.join("logs").join("helix-errors.log");
    let logger = PersistentErrorLogger::new(log_path.clone(), 1024, 2);

    for idx in 0..25 {
        let entry = PersistentErrorEntry::acp_error(
            "initialize",
            Some(format!("sess-{}", idx)),
            Some("agent-1".to_string()),
            Some("Test Agent".to_string()),
            Some("exit code 1".to_string()),
            format!(
                "Agent crashed on startup iteration {} with extra diagnostic payload padding",
                idx
            ),
            Some("ENOSPC: no space left on device".to_string()),
        );
        logger.log_entry(&entry);
    }

    assert!(log_path.exists(), "active log file should exist");
    let rotated_1 = temp_dir.join("logs").join("helix-errors.log.1");
    let rotated_2 = temp_dir.join("logs").join("helix-errors.log.2");
    let rotated_3 = temp_dir.join("logs").join("helix-errors.log.3");
    assert!(rotated_1.exists(), "first rotated file should exist");
    assert!(rotated_2.exists(), "second rotated file should exist");
    assert!(!rotated_3.exists(), "rotation must cap at max_rotated_files");

    // Verify active log contains valid JSONL with expected fields.
    let contents = std::fs::read_to_string(&log_path).expect("read active log");
    let lines: Vec<&str> = contents.lines().collect();
    assert!(!lines.is_empty());
    let parsed: serde_json::Value =
        serde_json::from_str(lines.last().unwrap()).expect("valid jsonl line");
    assert_eq!(parsed["category"], "acp");
    assert_eq!(parsed["phase"], "initialize");
    assert_eq!(parsed["agentId"], "agent-1");
    assert_eq!(parsed["exitStatus"], "exit code 1");
    assert_eq!(parsed["stderrSnippet"], "ENOSPC: no space left on device");

    // Verify graceful handling when parent path is a regular file (unwritable directory).
    let blocking_file = temp_dir.join("not-a-dir");
    std::fs::write(&blocking_file, b"blocker").expect("create blocking file");
    let unwritable_logger =
        PersistentErrorLogger::new(blocking_file.join("helix-errors.log"), 1024, 1);
    unwritable_logger.log_entry(&PersistentErrorEntry::backend_error(
        "backend",
        Some("test".to_string()),
        "should not panic when log directory is unwritable",
    ));

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn stdio_transport_captures_exit_code_stderr_disk_hint_and_traffic_log_on_early_exit() {
    #[cfg(windows)]
    let (cmd, args) = (
        "powershell.exe".to_string(),
        vec![
            "-NoProfile".to_string(),
            "-Command".to_string(),
            "[Console]::Error.WriteLine('Fatal: There is not enough space on the disk. (os error 112)'); exit 42".to_string(),
        ],
    );

    #[cfg(not(windows))]
    let (cmd, args) = (
        "sh".to_string(),
        vec![
            "-c".to_string(),
            "echo 'Fatal: ENOSPC: no space left on device' >&2; exit 42".to_string(),
        ],
    );

    let client = AcpClient::stdio(cmd, args, None)
        .await
        .expect("spawn test shell process");

    let traffic: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let traffic_cb = traffic.clone();
    let logger: TrafficLogger = Arc::new(move |dir: &str, raw: &str| {
        if let Ok(mut guard) = traffic_cb.lock() {
            guard.push((dir.to_string(), raw.to_string()));
        }
    });
    client.set_traffic_logger(logger);

    let err = client
        .initialize()
        .await
        .expect_err("initialize should fail when process exits immediately");
    let msg = err.to_string();

    assert!(
        msg.contains("exit code 42"),
        "expected exit code 42 in error message, got: {}",
        msg
    );
    assert!(
        msg.contains("space on the disk") || msg.contains("ENOSPC"),
        "expected stderr diagnostic in error message, got: {}",
        msg
    );
    assert!(
        msg.contains(DISK_FULL_HINT),
        "expected disk-full hint in error message, got: {}",
        msg
    );

    let recorded = traffic.lock().unwrap();
    assert!(
        recorded.iter().any(|(d, _)| d == "out"),
        "expected outgoing initialize frame in ACP traffic log"
    );
    assert!(
        recorded.iter().any(|(d, _)| d == "stderr" || d == "error"),
        "expected diagnostic error/stderr entry in ACP traffic log, got: {:?}",
        *recorded
    );
}

#[tokio::test]
async fn stdio_transport_spawn_failure_includes_command_name() {
    let err = match AcpClient::stdio(
        "helix_nonexistent_agent_binary_xyz_999".to_string(),
        vec![],
        None,
    )
    .await
    {
        Ok(_) => panic!("spawning nonexistent binary should fail"),
        Err(e) => e,
    };
    let msg = err.to_string();
    assert!(
        msg.contains("helix_nonexistent_agent_binary_xyz_999"),
        "expected command name in spawn error, got: {}",
        msg
    );
    assert!(
        msg.contains("failed to spawn agent command"),
        "expected spawn failure context, got: {}",
        msg
    );
}
