use std::process::Command;

use chrono::{TimeZone, Utc};
use helix_core::automations::{
    claim_due_automations, create_automation, delete_automation, get_automation, list_automations,
    preview_cron_schedule, reconcile_interrupted_automation_runs, render_prompt_template,
    toggle_automation_enabled, update_automation, CreateAutomationInput, CronSchedule,
    UpdateAutomationInput, EXECUTION_MODE_PROMPT, RUN_STATUS_FAILED, RUN_STATUS_RUNNING,
};
use helix_core::db::init_memory_db;
use helix_core::service;
use helix_core::task_queue::{
    approve_queued_task, build_task_branch_name, cancel_queued_task, claim_next_queued_task,
    collect_worktree_diff, create_queued_task, get_project_task_queue_config, get_queued_task,
    link_queued_task_pr, list_queued_tasks, prepare_task_worktree,
    reconcile_interrupted_queued_tasks, retry_queued_task, update_project_task_queue_config,
    CreateQueuedTaskInput, UpdateProjectTaskQueueConfigInput, TASK_STATUS_CANCELLED,
    TASK_STATUS_DONE, TASK_STATUS_FAILED, TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_QUEUED,
    TASK_STATUS_RUNNING,
};
use sqlx::query;

fn git(dir: &std::path::Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("git command failed to spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn cron_schedule_parses_aliases_steps_ranges_and_timezones() {
    let every_15 = CronSchedule::parse("*/15 * * * *").unwrap();
    assert_eq!(every_15.describe(), "Every 15 minutes");

    let base = Utc.with_ymd_and_hms(2026, 12, 22, 10, 7, 30).unwrap();
    let next = every_15.next_after(base, "UTC").unwrap();
    assert_eq!(next, Utc.with_ymd_and_hms(2026, 12, 22, 10, 15, 0).unwrap());

    // Timezone conversion: 09:00 America/New_York in winter (EST = UTC-5) -> 14:00 UTC
    let daily_ny = CronSchedule::parse("0 9 * * MON-FRI").unwrap();
    assert_eq!(daily_ny.describe(), "Weekdays at 09:00");
    let before_ny = Utc.with_ymd_and_hms(2026, 12, 22, 13, 0, 0).unwrap(); // Tue
    let next_ny = daily_ny.next_after(before_ny, "America/New_York").unwrap();
    assert_eq!(next_ny, Utc.with_ymd_and_hms(2026, 12, 22, 14, 0, 0).unwrap());

    // Fixed offset: 09:00 +02:00 -> 07:00 UTC
    let daily_plus2 = CronSchedule::parse("0 9 * * *").unwrap();
    let before_p2 = Utc.with_ymd_and_hms(2026, 12, 22, 6, 30, 0).unwrap();
    let next_p2 = daily_plus2.next_after(before_p2, "+02:00").unwrap();
    assert_eq!(next_p2, Utc.with_ymd_and_hms(2026, 12, 22, 7, 0, 0).unwrap());

    // Aliases
    assert!(CronSchedule::parse("@daily").is_ok());
    assert!(CronSchedule::parse("@hourly").is_ok());
    assert!(CronSchedule::parse("@weekly").is_ok());

    // Invalid expressions
    assert!(CronSchedule::parse("0 9 *").is_err());
    assert!(CronSchedule::parse("65 * * * *").is_err());
    assert!(CronSchedule::parse("*/0 * * * *").is_err());

    let preview = preview_cron_schedule("0 9 * * *", "UTC", 3);
    assert!(preview.valid);
    assert_eq!(preview.next_runs.len(), 3);
    assert_eq!(preview.description, "Daily at 09:00");

    let bad_tz = preview_cron_schedule("0 9 * * *", "Mars/Olympus", 3);
    assert!(!bad_tz.valid);
    assert!(bad_tz.error.is_some());

    let rendered = render_prompt_template(
        "Audit {{project}} on {{date}} at {{time}} via {{automation}}",
        "Nightly Audit",
        Some("Helix"),
        Utc.with_ymd_and_hms(2026, 12, 22, 8, 30, 0).unwrap(),
        "UTC",
    );
    assert_eq!(rendered, "Audit Helix on 2026-12-22 at 08:30 via Nightly Audit");
}

#[tokio::test]
async fn automation_crud_crash_safe_due_claiming_and_reconcile() {
    let db = init_memory_db().await.unwrap();

    let created = create_automation(
        &db,
        CreateAutomationInput {
            name: "Nightly Lint".to_string(),
            description: "Run linter nightly".to_string(),
            project_id: None,
            working_dir: None,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            prompt_template: "Run cargo clippy".to_string(),
            cron_expression: "0 2 * * *".to_string(),
            timezone: "UTC".to_string(),
            enabled: true,
            target_node_id: None,
            use_worktree: false,
            permission_policy: "allow-all".to_string(),
            notify_on_completion: true,
            notify_on_failure: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert!(created.enabled);
    assert!(created.next_run_at.is_some());

    let listed = list_automations(&db, None).await.unwrap();
    assert_eq!(listed.len(), 1);

    // Move next_run_at into the past to simulate due schedule
    let due_time = Utc.with_ymd_and_hms(2026, 12, 22, 2, 0, 0).unwrap();
    query("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .bind(due_time)
        .bind(&created.id)
        .execute(&db)
        .await
        .unwrap();

    // First claim at 02:00:10 claims the automation and advances next_run_at to the next day
    let now_tick = Utc.with_ymd_and_hms(2026, 12, 22, 2, 0, 10).unwrap();
    let claimed_first = claim_due_automations(&db, now_tick).await.unwrap();
    assert_eq!(claimed_first.len(), 1);
    assert_eq!(claimed_first[0].id, created.id);
    assert_eq!(
        claimed_first[0].next_run_at.unwrap(),
        Utc.with_ymd_and_hms(2026, 12, 23, 2, 0, 0).unwrap()
    );

    // Second claim at the same timestamp must NOT double-fire
    let claimed_second = claim_due_automations(&db, now_tick).await.unwrap();
    assert!(claimed_second.is_empty());

    // Toggle disabled clears next_run_at
    let disabled = toggle_automation_enabled(&db, &created.id, false)
        .await
        .unwrap();
    assert!(!disabled.enabled);
    assert!(disabled.next_run_at.is_none());

    // Update name and re-enable
    let updated = update_automation(
        &db,
        &created.id,
        UpdateAutomationInput {
            name: Some("Nightly Clippy".to_string()),
            enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.name, "Nightly Clippy");
    assert!(updated.next_run_at.is_some());

    // Insert an interrupted running automation_run and verify startup reconciliation marks it failed
    query(
        "INSERT INTO automation_runs (id, automation_id, trigger, status, resolved_prompt, started_at, created_at)
         VALUES ('run-stuck', ?, 'schedule', ?, 'Run clippy', ?, ?)",
    )
    .bind(&created.id)
    .bind(RUN_STATUS_RUNNING)
    .bind(now_tick)
    .bind(now_tick)
    .execute(&db)
    .await
    .unwrap();

    let reconciled = reconcile_interrupted_automation_runs(&db).await.unwrap();
    assert_eq!(reconciled, 1);

    let runs = helix_core::automations::list_automation_runs(&db, &created.id, Some(10))
        .await
        .unwrap();
    assert_eq!(runs[0].status, RUN_STATUS_FAILED);
    assert!(runs[0].error.as_deref().unwrap_or("").contains("restart"));

    delete_automation(&db, &created.id).await.unwrap();
    assert!(get_automation(&db, &created.id).await.is_err());
}

#[tokio::test]
async fn task_queue_crash_safe_claiming_concurrency_retry_and_cancel() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Queue Project".to_string(),
        "desc".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Update concurrency to 2
    let cfg = update_project_task_queue_config(
        &db,
        &project.id,
        UpdateProjectTaskQueueConfigInput {
            max_concurrency: Some(2),
            auto_start: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(cfg.max_concurrency, 2);
    assert_eq!(
        get_project_task_queue_config(&db, &project.id)
            .await
            .unwrap()
            .max_concurrency,
        2
    );

    // Enqueue 3 tasks with different priorities
    let t_low = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Low priority task".to_string(),
            description: "".to_string(),
            prompt: "Do low".to_string(),
            priority: -1,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
        },
    )
    .await
    .unwrap();

    let t_urgent = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Urgent task".to_string(),
            description: "".to_string(),
            prompt: "Do urgent".to_string(),
            priority: 2,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 0,
            source_provider: Some("github".to_string()),
            source_issue_key: Some("#42".to_string()),
            source_issue_url: Some("https://github.com/org/repo/issues/42".to_string()),
            source_issue_title: Some("Urgent bug".to_string()),
            origin_connector_id: None,
            origin_platform: None,
        },
    )
    .await
    .unwrap();

    let t_normal = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Normal task".to_string(),
            description: "".to_string(),
            prompt: "Do normal".to_string(),
            priority: 0,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 2,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
        },
    )
    .await
    .unwrap();

    // First claim gets highest priority (Urgent)
    let c1 = claim_next_queued_task(&db, &project.id, "worker-1", 2)
        .await
        .unwrap()
        .expect("should claim urgent");
    assert_eq!(c1.id, t_urgent.id);
    assert_eq!(c1.status, TASK_STATUS_RUNNING);
    assert_eq!(c1.attempt_count, 1);

    // Second claim gets Normal
    let c2 = claim_next_queued_task(&db, &project.id, "worker-2", 2)
        .await
        .unwrap()
        .expect("should claim normal");
    assert_eq!(c2.id, t_normal.id);
    assert_eq!(c2.status, TASK_STATUS_RUNNING);

    // Third claim must be blocked by max_concurrency = 2
    let c3 = claim_next_queued_task(&db, &project.id, "worker-3", 2)
        .await
        .unwrap();
    assert!(c3.is_none());

    // Simulate crash recovery:
    // - t_urgent has attempt_count=1, max_retries=0 -> marked FAILED
    // - t_normal has attempt_count=1, max_retries=2 -> re-queued to QUEUED
    let reconciled = reconcile_interrupted_queued_tasks(&db).await.unwrap();
    assert_eq!(reconciled, 2);

    assert_eq!(get_queued_task(&db, &t_urgent.id).await.unwrap().status, TASK_STATUS_FAILED);
    assert_eq!(get_queued_task(&db, &t_normal.id).await.unwrap().status, TASK_STATUS_QUEUED);

    // Cancel t_low
    let cancelled = cancel_queued_task(&db, None, &t_low.id).await.unwrap();
    assert_eq!(cancelled.status, TASK_STATUS_CANCELLED);

    // Retry t_urgent moves it back to queued
    let retried = retry_queued_task(&db, None, &t_urgent.id).await.unwrap();
    assert_eq!(retried.status, TASK_STATUS_QUEUED);
    assert!(retried.error.is_none());

    // Link PR and mark done
    let linked = link_queued_task_pr(
        &db,
        None,
        &t_urgent.id,
        "https://github.com/org/repo/pull/99",
        true,
    )
    .await
    .unwrap();
    assert_eq!(linked.status, TASK_STATUS_DONE);
    assert_eq!(
        linked.pr_url.as_deref(),
        Some("https://github.com/org/repo/pull/99")
    );

    let all = list_queued_tasks(&db, &project.id).await.unwrap();
    assert_eq!(all.len(), 3);
}

#[tokio::test]
async fn task_queue_worktree_isolation_diff_and_merge_approval() {
    let tmp = std::env::temp_dir().join(format!(
        "helix_task_wt_test_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&tmp).unwrap();

    git(&tmp, &["init", "-b", "main"]);
    git(&tmp, &["config", "user.email", "test@helix.local"]);
    git(&tmp, &["config", "user.name", "Helix Test"]);
    std::fs::write(tmp.join("README.md"), "# Initial\n").unwrap();
    git(&tmp, &["add", "."]);
    git(&tmp, &["commit", "-m", "initial commit"]);

    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "WT Repo".to_string(),
        "".to_string(),
        "".to_string(),
        tmp.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Add hello helper".to_string(),
            description: "Creates hello.txt".to_string(),
            prompt: "Add hello.txt".to_string(),
            priority: 1,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
        },
    )
    .await
    .unwrap();

    let branch_preview = build_task_branch_name(&task.id, &task.title);
    assert!(branch_preview.starts_with("helix/task-"));
    assert!(branch_preview.contains("add-hello-helper"));

    let (wt_path, wt_branch) =
        prepare_task_worktree(&project.working_dir, &task.id, &task.title).unwrap();
    assert!(std::path::Path::new(&wt_path).exists());

    // Make changes inside the isolated worktree ONLY; main repo must remain untouched!
    std::fs::write(std::path::Path::new(&wt_path).join("hello.txt"), "hello world\n").unwrap();
    assert!(!tmp.join("hello.txt").exists());

    // Record worktree info & needs_review on task
    query(
        "UPDATE queued_tasks SET status = ?, worktree_path = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    let diff = collect_worktree_diff(&task.id, &wt_path, Some(wt_branch.clone())).unwrap();
    assert_eq!(diff.summary.files_changed, 1);
    assert_eq!(diff.files[0].path, "hello.txt");
    assert_eq!(diff.files[0].status, "added");
    assert!(diff.files[0].patch.contains("+hello world"));

    // Approve & merge back into main
    let approved = approve_queued_task(&db, None, &task.id, true).await.unwrap();
    assert_eq!(approved.status, TASK_STATUS_DONE);
    assert!(tmp.join("hello.txt").exists());
    assert_eq!(
        std::fs::read_to_string(tmp.join("hello.txt")).unwrap().trim(),
        "hello world"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn issue_task_workspace_instruction_matches_worktree_setting() {
    let worktree_msg = helix_core::task_queue::issue_task_workspace_instruction(true);
    assert!(worktree_msg.contains("isolated branch/worktree"));

    let current_branch_msg = helix_core::task_queue::issue_task_workspace_instruction(false);
    assert!(current_branch_msg.contains("current branch"));
    assert!(!current_branch_msg.contains("worktree"));
}
