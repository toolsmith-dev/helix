use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::captain::{dismiss_captain_workstream, set_captain_workstream_status};
use helix_core::db::init_memory_db;
use helix_core::host_resources::{
    check_min_free_disk_guard, match_disk_for_path, DiskMountSample, DiskSpaceInfo,
    HostResourceMetrics, HostResourceSnapshot,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{
    self, cleanup_session_worktree_target_if_idle, has_active_session_in_worktree,
    AcpSessionManager, ActiveTurnEntry,
};
use helix_core::ui_preferences::UiSettings;
use helix_core::workstream_governor::{
    evaluate_local_admission, AdmissionDecision, QueueReason, QueuedWorkstreamPayload,
    SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use helix_core::worktree::{cleanup_worktree_target_dir, WorktreeTargetCleanupOutcome};
use uuid::Uuid;

const GIB: u64 = 1024 * 1024 * 1024;

fn mark_session_active_turn(acp_manager: &AcpSessionManager, session_id: &str) {
    let mut map = acp_manager.active_turns.lock().unwrap();
    map.insert(
        session_id.to_string(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 0,
            streaming_text: Arc::new(Mutex::new(String::new())),
            streaming_thought: Arc::new(Mutex::new(String::new())),
            tool_calls: Arc::new(Mutex::new(Vec::new())),
            plan: Arc::new(Mutex::new(Vec::new())),
            subagents: Arc::new(Mutex::new(Vec::new())),
            compactions: Arc::new(Mutex::new(Vec::new())),
        },
    );
}

fn init_temp_git_repo(prefix: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("helix-{}-{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create temp repo dir");
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@helix.local"]);
    run_git(&["config", "user.name", "Helix Test"]);
    fs::write(root.join(".gitignore"), "/target\n").expect("write .gitignore");
    fs::write(root.join("README.md"), "# temp repo\n").expect("write README");
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "initial commit"]);
    root
}

#[test]
fn match_disk_for_path_handles_windows_drives_and_longest_prefix_mounts() {
    let windows_mounts = vec![
        DiskMountSample {
            mount_point: "C:\\".to_string(),
            available_bytes: 280 * GIB,
            total_bytes: 1000 * GIB,
        },
        DiskMountSample {
            mount_point: "D:\\".to_string(),
            available_bytes: 50 * GIB,
            total_bytes: 500 * GIB,
        },
        DiskMountSample {
            mount_point: "C:\\mnt\\builds".to_string(),
            available_bytes: 4 * GIB,
            total_bytes: 100 * GIB,
        },
    ];

    // Standard Windows path matches C:
    let c_match = match_disk_for_path(r"C:\dev\helix-acp", &windows_mounts).expect("C: match");
    assert_eq!(c_match.mount_label, "C:");
    assert_eq!(c_match.available_bytes, 280 * GIB);

    // Lowercase drive letter + verbatim UNC prefix still matches C:
    let unc_match =
        match_disk_for_path(r"\\?\c:\DEV\helix-acp\crates", &windows_mounts).expect("UNC match");
    assert_eq!(unc_match.mount_label, "C:");
    assert_eq!(unc_match.available_bytes, 280 * GIB);

    // Longer nested mount prefix wins over root drive C:\
    let nested_match =
        match_disk_for_path(r"C:\mnt\builds\worktree-1", &windows_mounts).expect("nested match");
    assert_eq!(nested_match.mount_label, "C:/mnt/builds");
    assert_eq!(nested_match.available_bytes, 4 * GIB);

    // Similar prefix name without path boundary does NOT falsely match C:\mnt\builds
    let sibling_match =
        match_disk_for_path(r"C:\mnt\builds2\repo", &windows_mounts).expect("sibling match");
    assert_eq!(sibling_match.mount_label, "C:");
    assert_eq!(sibling_match.available_bytes, 280 * GIB);

    // D: drive matches D:
    let d_match = match_disk_for_path(r"d:\projects\demo", &windows_mounts).expect("D: match");
    assert_eq!(d_match.mount_label, "D:");
    assert_eq!(d_match.available_bytes, 50 * GIB);

    // POSIX longest-prefix mount matching
    let posix_mounts = vec![
        DiskMountSample {
            mount_point: "/".to_string(),
            available_bytes: 120 * GIB,
            total_bytes: 250 * GIB,
        },
        DiskMountSample {
            mount_point: "/mnt/data".to_string(),
            available_bytes: 6 * GIB,
            total_bytes: 500 * GIB,
        },
        DiskMountSample {
            mount_point: "/mnt/data/rust-cache".to_string(),
            available_bytes: 40 * GIB,
            total_bytes: 100 * GIB,
        },
    ];
    let p_root = match_disk_for_path("/home/dev/repo", &posix_mounts).expect("root match");
    assert_eq!(p_root.mount_label, "/");
    assert_eq!(p_root.available_bytes, 120 * GIB);

    let p_data = match_disk_for_path("/mnt/data/helix", &posix_mounts).expect("/mnt/data match");
    assert_eq!(p_data.mount_label, "/mnt/data");
    assert_eq!(p_data.available_bytes, 6 * GIB);

    let p_cache =
        match_disk_for_path("/mnt/data/rust-cache/target", &posix_mounts).expect("cache match");
    assert_eq!(p_cache.mount_label, "/mnt/data/rust-cache");
    assert_eq!(p_cache.available_bytes, 40 * GIB);

    let p_sibling =
        match_disk_for_path("/mnt/data2/other", &posix_mounts).expect("sibling falls back to /");
    assert_eq!(p_sibling.mount_label, "/");
}

#[test]
fn disk_space_guard_triggers_below_floor_and_allows_at_or_above_floor() {
    let low_disk = DiskSpaceInfo::from_raw("C:", (4.2 * GIB as f64) as u64, 500 * GIB);
    let exact_disk = DiskSpaceInfo::from_raw("C:", 10 * GIB, 500 * GIB);
    let healthy_disk = DiskSpaceInfo::from_raw("C:", (280.4 * GIB as f64) as u64, 1000 * GIB);

    // Below threshold -> actionable message
    let err = check_min_free_disk_guard(Some(&low_disk), 10).expect("should trigger disk guard");
    assert_eq!(
        err,
        "Low disk space on C: (4.2 GB free < 10.0 GB guard) — free space or offload to a remote worker"
    );

    // At or above threshold -> allowed
    assert!(check_min_free_disk_guard(Some(&exact_disk), 10).is_none());
    assert!(check_min_free_disk_guard(Some(&healthy_disk), 10).is_none());

    // Guard disabled (0) -> allowed even on low disk
    assert!(check_min_free_disk_guard(Some(&low_disk), 0).is_none());

    // evaluate_local_admission enforces disk guard even when active_local == 0 (hard guard)
    let settings = UiSettings {
        max_concurrent_local_workstreams: 3,
        resource_guard_max_ram_percent: 85,
        resource_guard_max_cpu_percent: 90,
        resource_guard_min_free_disk_gb: 10,
        ..Default::default()
    };
    let low_metrics =
        HostResourceMetrics::from_raw(15.0, 8, 32 * GIB, 8 * GIB, 24 * GIB).with_disk(Some(low_disk.clone()));
    match evaluate_local_admission(0, &low_metrics, &settings) {
        AdmissionDecision::Queue { reason, detail } => {
            assert_eq!(reason, QueueReason::DiskPressure);
            assert!(
                detail.contains("Low disk space on C: (4.2 GB free < 10.0 GB guard)"),
                "unexpected detail: {}",
                detail
            );
        }
        other => panic!("expected DiskPressure queue even at active=0, got {:?}", other),
    }

    // Healthy disk -> admits
    let healthy_metrics = HostResourceMetrics::from_raw(15.0, 8, 32 * GIB, 8 * GIB, 24 * GIB)
        .with_disk(Some(healthy_disk));
    assert_eq!(
        evaluate_local_admission(0, &healthy_metrics, &settings),
        AdmissionDecision::Admit
    );

    // Snapshot formatting includes Disk mount + free GB + [LOW] flag when below floor
    let healthy_snap = HostResourceSnapshot::from_metrics(healthy_metrics, 1, 0, &settings);
    assert!(!healthy_snap.disk_pressure);
    assert!(
        healthy_snap
            .format_workspace_state_line()
            .contains("| Disk C: 280.4 GB free |"),
        "unexpected healthy line: {}",
        healthy_snap.format_workspace_state_line()
    );
    assert!(
        healthy_snap
            .format_workspace_state_line()
            .contains("(guards: RAM<=85%, CPU<=90%, Disk>=10GB)"),
        "unexpected healthy guards: {}",
        healthy_snap.format_workspace_state_line()
    );

    let low_snap = HostResourceSnapshot::from_metrics(low_metrics, 0, 1, &settings);
    assert!(low_snap.disk_pressure);
    assert!(
        low_snap
            .format_workspace_state_line()
            .contains("| Disk C: 4.2 GB free [LOW] |"),
        "unexpected low disk line: {}",
        low_snap.format_workspace_state_line()
    );
}

#[tokio::test]
async fn governor_holds_local_workstream_on_low_disk_and_drains_when_space_recovers() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    let low_disk = DiskSpaceInfo::from_raw("C:", (4.2 * GIB as f64) as u64, 500 * GIB);
    let low_metrics =
        HostResourceMetrics::from_raw(10.0, 8, 32 * GIB, 8 * GIB, 24 * GIB).with_disk(Some(low_disk));
    acp.workstream_governor
        .set_metrics_override(Some(low_metrics));

    let launched = Arc::new(Mutex::new(Vec::<String>::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor
        .set_launch_override(Some(Arc::new(move |entry| {
            let launched_inner = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched_inner.lock().unwrap().push(entry.session_id);
            })
        })));

    let session = service::create_session(&db, None, "Rust Build Workstream".to_string(), None)
        .await
        .expect("create session");

    let outcome = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: session.id.clone(),
                title: session.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "cargo test".to_string(),
                },
            },
        )
        .await
        .expect("submit_or_enqueue");

    match outcome {
        SubmitWorkstreamOutcome::Queued(summary) => {
            assert_eq!(summary.reason, QueueReason::DiskPressure);
            assert!(summary.reason_detail.contains("Low disk space on C:"));
        }
        other => panic!("expected Queued due to DiskPressure, got {:?}", other),
    }

    // Free space recovers -> drain launches the queued workstream
    let ok_disk = DiskSpaceInfo::from_raw("C:", 50 * GIB, 500 * GIB);
    let ok_metrics =
        HostResourceMetrics::from_raw(10.0, 8, 32 * GIB, 8 * GIB, 24 * GIB).with_disk(Some(ok_disk));
    acp.workstream_governor
        .set_metrics_override(Some(ok_metrics));

    let drained = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained, 1);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(*launched.lock().unwrap(), vec![session.id]);
}

#[tokio::test]
async fn create_session_worktree_blocks_when_disk_below_guard() {
    let repo = init_temp_git_repo("disk-guard-wt");
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    let low_disk = DiskSpaceInfo::from_raw("C:", 3 * GIB, 500 * GIB);
    let low_metrics =
        HostResourceMetrics::from_raw(10.0, 8, 32 * GIB, 8 * GIB, 24 * GIB).with_disk(Some(low_disk));
    acp.workstream_governor
        .set_metrics_override(Some(low_metrics));

    let project = service::create_project(
        &db,
        "DiskGuardProj".to_string(),
        String::new(),
        String::new(),
        repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Blocked Worktree".to_string(),
        None,
    )
    .await
    .expect("create session");

    let err = service::create_session_worktree(
        &db,
        &acp,
        session.id.clone(),
        Some("feat/low-disk-test".to_string()),
    )
    .await
    .expect_err("worktree creation should fail on low disk");
    assert!(
        err.contains("Low disk space on C:") && err.contains("10.0 GB guard"),
        "unexpected error: {}",
        err
    );

    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn cleanup_worktree_target_dir_removes_target_only_and_preserves_sources() {
    let repo = init_temp_git_repo("target-clean-unit");
    let wt = repo.join(".helix-worktrees").join("feat-sample");
    fs::create_dir_all(wt.parent().unwrap()).expect("create wt parent");

    let out = Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["worktree", "add", "-b", "feat/sample"])
        .arg(&wt)
        .output()
        .expect("git worktree add");
    assert!(out.status.success(), "git worktree add failed");

    // Create uncommitted source file and large-like nested target/ build artifacts
    let uncommitted_src = wt.join("uncommitted.rs");
    fs::write(&uncommitted_src, "fn main() {}\n").expect("write uncommitted src");
    let target_dir = wt.join("target").join("debug").join("deps");
    fs::create_dir_all(&target_dir).expect("create target/debug/deps");
    fs::write(target_dir.join("artifact.rlib"), b"fake rust artifact").expect("write artifact");

    // Refuses to clean main repo target/
    let main_target = repo.join("target");
    fs::create_dir_all(&main_target).expect("create main repo target");
    let main_res = cleanup_worktree_target_dir(
        &repo.to_string_lossy(),
        Some(&repo.to_string_lossy()),
    )
    .expect("main repo check");
    assert!(
        matches!(main_res, WorktreeTargetCleanupOutcome::SkippedUnsafe { .. }),
        "expected SkippedUnsafe for main repo, got {:?}",
        main_res
    );
    assert!(main_target.exists(), "main repo target/ must not be touched");

    // Cleans worktree target/ while leaving uncommitted source files untouched
    let wt_res = cleanup_worktree_target_dir(
        &wt.to_string_lossy(),
        Some(&repo.to_string_lossy()),
    )
    .expect("worktree target cleanup");
    assert!(
        matches!(wt_res, WorktreeTargetCleanupOutcome::Removed { .. }),
        "expected Removed, got {:?}",
        wt_res
    );
    assert!(!wt.join("target").exists(), "worktree target/ should be removed");
    assert!(uncommitted_src.exists(), "uncommitted source file must remain");
    assert!(wt.join("README.md").exists(), "tracked source file must remain");

    // Second call returns NotFound
    let second = cleanup_worktree_target_dir(
        &wt.to_string_lossy(),
        Some(&repo.to_string_lossy()),
    )
    .expect("second cleanup");
    assert_eq!(second, WorktreeTargetCleanupOutcome::NotFound);

    let _ = fs::remove_dir_all(&repo);
}

#[tokio::test]
async fn worktree_target_cleanup_skips_active_session_and_runs_on_merged_or_dismiss() {
    let repo = init_temp_git_repo("target-clean-active");
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::with_secret_store(Arc::new(SecretStore::ephemeral()));

    // Disable full worktree auto-cleanup so the worktree stays on disk,
    // verifying that target/ is still reclaimed safely on dismiss / merged.
    service::update_ui_settings(
        &db,
        UiSettings {
            auto_cleanup_merged_worktrees: false,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save settings");

    let project = service::create_project(
        &db,
        "TargetCleanProj".to_string(),
        String::new(),
        String::new(),
        repo.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Active Workstream".to_string(),
        None,
    )
    .await
    .expect("create session");
    let session = service::create_session_worktree(
        &db,
        &acp,
        session.id.clone(),
        Some("feat/target-cleanup-test".to_string()),
    )
    .await
    .expect("create worktree");

    let wt_path = session.worktree_path.clone().expect("worktree_path");
    let wt_dir = Path::new(&wt_path);
    let uncommitted_file = wt_dir.join("notes.txt");
    fs::write(&uncommitted_file, "keep me").expect("write notes");
    let target_dir = wt_dir.join("target").join("release");
    fs::create_dir_all(&target_dir).expect("create target/release");
    fs::write(target_dir.join("helix.exe"), b"binary").expect("write binary");

    // While session is active, cleanup must skip
    mark_session_active_turn(&acp, &session.id);
    assert!(has_active_session_in_worktree(&db, Some(&acp), &wt_path).await);
    let skipped = cleanup_session_worktree_target_if_idle(&db, Some(&acp), &session)
        .await
        .expect("idle check");
    assert!(
        matches!(skipped, WorktreeTargetCleanupOutcome::SkippedUnsafe { .. }),
        "expected SkippedUnsafe while active, got {:?}",
        skipped
    );
    assert!(wt_dir.join("target").exists(), "target/ must remain while session is active");

    // Once session becomes idle, set_captain_workstream_status("merged") triggers background target/ cleanup
    acp.active_turns.lock().unwrap().remove(&session.id);
    assert!(!has_active_session_in_worktree(&db, Some(&acp), &wt_path).await);

    set_captain_workstream_status(&db, &acp, None, &session.id, Some("merged"))
        .await
        .expect("set merged status");

    // Wait for background spawn_blocking removal to finish
    let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while wt_dir.join("target").exists() {
        assert!(
            tokio::time::Instant::now() < cleanup_deadline,
            "timed out waiting for target/ to be removed after set_workstream_status(merged)"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(uncommitted_file.exists(), "uncommitted file must remain intact");

    // Re-create target/ and verify dismiss_captain_workstream also reclaims it
    fs::create_dir_all(&target_dir).expect("recreate target/release");
    fs::write(target_dir.join("helix.exe"), b"binary2").expect("write binary2");
    dismiss_captain_workstream(&db, &acp, None, &session.id)
        .await
        .expect("dismiss workstream");

    let dismiss_deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while wt_dir.join("target").exists() {
        assert!(
            tokio::time::Instant::now() < dismiss_deadline,
            "timed out waiting for target/ to be removed after dismiss_workstream"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(uncommitted_file.exists(), "uncommitted file must remain intact after dismiss");

    let _ = fs::remove_dir_all(&repo);
}
