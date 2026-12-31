use std::process::Command;
use std::sync::Arc;

use chrono::{TimeZone, Utc};
use helix_core::automations::{
    claim_due_automations, create_automation, delete_automation, get_automation, list_automations,
    preview_cron_schedule, reconcile_interrupted_automation_runs, render_prompt_template,
    spawn_automation_execution, toggle_automation_enabled, update_automation,
    CreateAutomationInput, CronSchedule, UpdateAutomationInput, EXECUTION_MODE_ENQUEUE_TASK,
    EXECUTION_MODE_PROMPT, RUN_STATUS_COMPLETED, RUN_STATUS_FAILED, RUN_STATUS_RUNNING,
    RUN_TRIGGER_MANUAL,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::notifications::{
    list_notifications, ListNotificationsFilter, NOTIFICATION_KIND_COMPLETION,
    NOTIFICATION_KIND_ERROR, NOTIFICATION_URGENCY_INFO,
};
use helix_core::service;
use helix_core::task_queue::{
    approve_queued_task, build_task_branch_name, cancel_queued_task, claim_next_queued_task,
    collect_worktree_diff, create_queued_task, get_project_task_queue_config, get_queued_task,
    link_queued_task_pr, list_queued_tasks, prepare_task_worktree, process_task_queue_tick,
    reconcile_interrupted_queued_tasks, retry_queued_task, update_project_task_queue_config,
    update_queued_task, CreateQueuedTaskInput, UpdateProjectTaskQueueConfigInput,
    UpdateQueuedTaskInput, TASK_STATUS_CANCELLED, TASK_STATUS_DONE, TASK_STATUS_FAILED,
    TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_QUEUED, TASK_STATUS_RUNNING,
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

#[derive(Default)]
struct RecordingEventSink {
    events: std::sync::Mutex<Vec<(String, serde_json::Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn events(&self) -> Vec<(String, serde_json::Value)> {
        self.events.lock().unwrap().clone()
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if let Ok(mut list) = self.events.lock() {
            list.push((event.to_string(), payload));
        }
    }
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
    assert!(
        !created.render_markdown,
        "human-created automations must stay plain"
    );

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
            render_markdown: false,
        },
    )
    .await
    .unwrap();
    assert!(
        !t_low.render_markdown,
        "human-created queued tasks must stay plain"
    );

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
            render_markdown: false,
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
            render_markdown: false,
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
async fn task_queue_execution_persists_render_markdown_only_for_flagged_tasks() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(service::AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Render Flag Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    update_project_task_queue_config(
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

    let make_task = |title: &str, prompt: &str, render_markdown: bool| CreateQueuedTaskInput {
        project_id: project.id.clone(),
        title: title.to_string(),
        description: String::new(),
        prompt: prompt.to_string(),
        priority: 0,
        execution_mode: EXECUTION_MODE_PROMPT.to_string(),
        agent_connection_id: None,
        config_options_json: "{}".to_string(),
        team_preset_id: None,
        target_node_id: None,
        use_worktree: Some(false),
        max_retries: 0,
        source_provider: None,
        source_issue_key: None,
        source_issue_url: None,
        source_issue_title: None,
        origin_connector_id: None,
        origin_platform: None,
        render_markdown,
    };

    let flagged = create_queued_task(&db, None, make_task("Agent Task", "**Agent** prompt", true))
        .await
        .unwrap();
    let plain = create_queued_task(&db, None, make_task("Human Task", "**Human** prompt", false))
        .await
        .unwrap();

    let started = process_task_queue_tick(
        db.clone(),
        acp.clone(),
        None,
        Some(project.id.clone()),
        true,
    )
    .await
    .unwrap();
    assert_eq!(started.len(), 2);

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    let (flagged_msgs, plain_msgs) = loop {
        let flagged_now = get_queued_task(&db, &flagged.id).await.unwrap();
        let plain_now = get_queued_task(&db, &plain.id).await.unwrap();
        if let (Some(fsid), Some(psid)) = (flagged_now.session_id, plain_now.session_id) {
            let f_msgs = service::list_messages_for_session(&db, fsid).await.unwrap();
            let p_msgs = service::list_messages_for_session(&db, psid).await.unwrap();
            if !f_msgs.is_empty() && !p_msgs.is_empty() {
                break (f_msgs, p_msgs);
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for queued task prompt messages"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };

    let flagged_user = flagged_msgs
        .iter()
        .find(|m| m.role == "user")
        .expect("flagged queued task prompt message");
    let flagged_meta: serde_json::Value = serde_json::from_str(
        flagged_user
            .metadata_json
            .as_deref()
            .expect("flagged queued task prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(flagged_meta["renderMarkdown"], serde_json::json!(true));

    let plain_user = plain_msgs
        .iter()
        .find(|m| m.role == "user")
        .expect("plain queued task prompt message");
    assert!(
        plain_user.metadata_json.is_none(),
        "human-created queued task prompt must stay plain, got {:?}",
        plain_user.metadata_json
    );
}

#[tokio::test]
async fn update_queued_task_clears_render_markdown_when_prompt_is_edited_by_human() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Render Update Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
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
            title: "Agent Task".to_string(),
            description: String::new(),
            prompt: "**Agent** prompt".to_string(),
            priority: 0,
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
            render_markdown: true,
        },
    )
    .await
    .unwrap();
    assert!(task.render_markdown);

    let renamed = update_queued_task(
        &db,
        None,
        &task.id,
        UpdateQueuedTaskInput {
            title: Some("Renamed Task".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        renamed.render_markdown,
        "editing metadata without changing the prompt should preserve the flag"
    );

    let human_edited = update_queued_task(
        &db,
        None,
        &task.id,
        UpdateQueuedTaskInput {
            prompt: Some("**Human** edited prompt".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        !human_edited.render_markdown,
        "human prompt edits must clear the markdown flag"
    );
}

#[tokio::test]
async fn automation_execution_persists_render_markdown_only_for_flagged_automations() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(service::AcpSessionManager::default());

    let make_automation = |name: &str, prompt: &str, render_markdown: bool| CreateAutomationInput {
        name: name.to_string(),
        prompt_template: prompt.to_string(),
        cron_expression: "0 9 * * *".to_string(),
        timezone: "UTC".to_string(),
        enabled: true,
        execution_mode: EXECUTION_MODE_PROMPT.to_string(),
        use_worktree: false,
        render_markdown,
        ..Default::default()
    };
    let flagged_auto =
        create_automation(&db, make_automation("Agent Auto", "**Agent** automation", true))
            .await
            .unwrap();
    let plain_auto =
        create_automation(&db, make_automation("Human Auto", "**Human** automation", false))
            .await
            .unwrap();
    assert!(flagged_auto.render_markdown);
    assert!(!plain_auto.render_markdown);

    let flagged_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        None,
        flagged_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();
    let plain_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        None,
        plain_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    let (flagged_msgs, plain_msgs) = loop {
        let f_runs = helix_core::automations::list_automation_runs(&db, &flagged_auto.id, Some(1))
            .await
            .unwrap();
        let p_runs = helix_core::automations::list_automation_runs(&db, &plain_auto.id, Some(1))
            .await
            .unwrap();
        let f_sid = f_runs
            .iter()
            .find(|r| r.id == flagged_run.id)
            .and_then(|r| r.session_id.clone());
        let p_sid = p_runs
            .iter()
            .find(|r| r.id == plain_run.id)
            .and_then(|r| r.session_id.clone());
        if let (Some(fsid), Some(psid)) = (f_sid, p_sid) {
            let f_msgs = service::list_messages_for_session(&db, fsid).await.unwrap();
            let p_msgs = service::list_messages_for_session(&db, psid).await.unwrap();
            if !f_msgs.is_empty() && !p_msgs.is_empty() {
                break (f_msgs, p_msgs);
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for automation prompt messages"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };

    let flagged_user = flagged_msgs
        .iter()
        .find(|m| m.role == "user")
        .expect("flagged automation prompt message");
    let flagged_meta: serde_json::Value = serde_json::from_str(
        flagged_user
            .metadata_json
            .as_deref()
            .expect("flagged automation prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(flagged_meta["renderMarkdown"], serde_json::json!(true));

    let plain_user = plain_msgs
        .iter()
        .find(|m| m.role == "user")
        .expect("plain automation prompt message");
    assert!(
        plain_user.metadata_json.is_none(),
        "human-created automation prompt must stay plain, got {:?}",
        plain_user.metadata_json
    );

    // Human prompt edits clear the flag; MCP updates re-flag via Some(true).
    let human_updated = update_automation(
        &db,
        &flagged_auto.id,
        UpdateAutomationInput {
            prompt_template: Some("**Human** edited automation".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!human_updated.render_markdown);
}

#[tokio::test]
async fn automation_completion_notification_persists_and_emits_only_when_enabled() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(service::AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Automation Notifications".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let make_automation = |name: &str, notify_on_completion: bool| CreateAutomationInput {
        name: name.to_string(),
        project_id: Some(project.id.clone()),
        execution_mode: EXECUTION_MODE_ENQUEUE_TASK.to_string(),
        prompt_template: "Run the checks".to_string(),
        cron_expression: "0 9 * * *".to_string(),
        timezone: "UTC".to_string(),
        enabled: true,
        notify_on_completion,
        notify_on_failure: false,
        ..Default::default()
    };
    let enabled_auto = create_automation(&db, make_automation("Notify Enabled", true))
        .await
        .unwrap();
    let disabled_auto = create_automation(&db, make_automation("Notify Disabled", false))
        .await
        .unwrap();

    let sink = RecordingEventSink::new();
    let enabled_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        Some(sink.clone()),
        enabled_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();
    assert_eq!(enabled_run.status, RUN_STATUS_COMPLETED);
    let summary = enabled_run
        .output_summary
        .clone()
        .expect("completed run must carry an output summary");

    let notifs = list_notifications(
        &db,
        ListNotificationsFilter {
            project_id: Some(project.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(notifs.len(), 1);
    let notif = &notifs[0];
    assert_eq!(notif.kind, NOTIFICATION_KIND_COMPLETION);
    assert_eq!(notif.urgency, NOTIFICATION_URGENCY_INFO);
    assert_eq!(notif.title, "Automation completed: Notify Enabled");
    assert_eq!(notif.body, summary);
    assert_eq!(notif.project_id.as_deref(), Some(project.id.as_str()));
    assert!(notif.session_id.is_none());
    let action: serde_json::Value = serde_json::from_str(
        notif
            .action_payload_json
            .as_deref()
            .expect("completion notification action payload"),
    )
    .unwrap();
    assert_eq!(
        action,
        serde_json::json!({
            "automationId": enabled_auto.id,
            "runId": enabled_run.id,
            "trigger": RUN_TRIGGER_MANUAL,
            "webhookDeliveryId": serde_json::Value::Null,
        })
    );

    let events = sink.events();
    let created: Vec<_> = events
        .iter()
        .filter(|(name, _)| name == "notification:created")
        .collect();
    assert_eq!(created.len(), 1, "expected one notification:created event");
    assert_eq!(created[0].1["id"], notif.id);
    assert_eq!(created[0].1["kind"], NOTIFICATION_KIND_COMPLETION);
    assert_eq!(
        created[0].1["title"],
        "Automation completed: Notify Enabled"
    );
    assert!(
        events
            .iter()
            .all(|(name, _)| name != "automation-notification"),
        "completion must not emit the duplicate automation-notification SSE"
    );
    assert_eq!(
        events
            .iter()
            .filter(|(name, payload)| {
                name == "automation-run-updated"
                    && payload["status"].as_str() == Some(RUN_STATUS_COMPLETED)
            })
            .count(),
        1,
        "expected one terminal automation-run-updated event"
    );

    let disabled_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        Some(sink.clone()),
        disabled_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();
    assert_eq!(disabled_run.status, RUN_STATUS_COMPLETED);
    let notifs = list_notifications(
        &db,
        ListNotificationsFilter {
            project_id: Some(project.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        notifs.len(),
        1,
        "notify_on_completion=false must not persist a completion notification"
    );
    assert_eq!(
        sink.events()
            .iter()
            .filter(|(name, _)| name == "notification:created")
            .count(),
        1
    );
}

#[tokio::test]
async fn automation_failure_notification_persists_and_emits_only_when_enabled() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(service::AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Automation Failure Notifications".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let make_automation = |name: &str, notify_on_failure: bool| CreateAutomationInput {
        name: name.to_string(),
        project_id: Some(project.id.clone()),
        execution_mode: EXECUTION_MODE_PROMPT.to_string(),
        prompt_template: "Run the checks".to_string(),
        cron_expression: "0 9 * * *".to_string(),
        timezone: "UTC".to_string(),
        enabled: true,
        notify_on_completion: false,
        notify_on_failure,
        ..Default::default()
    };

    let sink = RecordingEventSink::new();

    let wait_for_failed_run = |run_id: String| {
        let sink = sink.clone();
        async move {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let done = sink.events().iter().any(|(name, payload)| {
                    name == "automation-run-updated"
                        && payload["runId"].as_str() == Some(run_id.as_str())
                        && payload["status"].as_str() == Some(RUN_STATUS_FAILED)
                });
                if done {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "timed out waiting for automation failure"
                );
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
        }
    };

    let enabled_auto = create_automation(&db, make_automation("Notify Failure Enabled", true))
        .await
        .unwrap();
    let enabled_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        Some(sink.clone()),
        enabled_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();
    wait_for_failed_run(enabled_run.id.clone()).await;

    let notifs = list_notifications(
        &db,
        ListNotificationsFilter {
            project_id: Some(project.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(notifs.len(), 1);
    let notif = &notifs[0];
    assert_eq!(notif.kind, NOTIFICATION_KIND_ERROR);
    assert_eq!(notif.urgency, NOTIFICATION_URGENCY_INFO);
    assert_eq!(notif.title, "Automation failed: Notify Failure Enabled");
    assert!(
        notif.body.contains("No agent connection configured"),
        "failure body should carry the diagnostic, got {:?}",
        notif.body
    );
    assert_eq!(notif.project_id.as_deref(), Some(project.id.as_str()));
    assert!(notif.session_id.is_some());
    let action: serde_json::Value = serde_json::from_str(
        notif
            .action_payload_json
            .as_deref()
            .expect("failure notification action payload"),
    )
    .unwrap();
    assert_eq!(
        action,
        serde_json::json!({
            "automationId": enabled_auto.id,
            "runId": enabled_run.id,
            "trigger": RUN_TRIGGER_MANUAL,
            "webhookDeliveryId": serde_json::Value::Null,
        })
    );

    let events = sink.events();
    let created: Vec<_> = events
        .iter()
        .filter(|(name, _)| name == "notification:created")
        .collect();
    assert_eq!(created.len(), 1, "expected one notification:created event");
    assert_eq!(created[0].1["id"], notif.id);
    assert_eq!(created[0].1["kind"], NOTIFICATION_KIND_ERROR);
    assert_eq!(
        created[0].1["title"],
        "Automation failed: Notify Failure Enabled"
    );
    assert!(
        events
            .iter()
            .all(|(name, _)| name != "automation-notification"),
        "failure must not emit the duplicate automation-notification SSE"
    );

    let disabled_auto = create_automation(&db, make_automation("Notify Failure Disabled", false))
        .await
        .unwrap();
    let disabled_run = spawn_automation_execution(
        db.clone(),
        Arc::clone(&acp),
        Some(sink.clone()),
        disabled_auto.clone(),
        RUN_TRIGGER_MANUAL,
    )
    .await
    .unwrap();
    wait_for_failed_run(disabled_run.id.clone()).await;

    let notifs = list_notifications(
        &db,
        ListNotificationsFilter {
            project_id: Some(project.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        notifs.len(),
        1,
        "notify_on_failure=false must not persist a failure notification"
    );
    assert_eq!(
        sink.events()
            .iter()
            .filter(|(name, _)| name == "notification:created")
            .count(),
        1
    );
    assert!(
        sink.events()
            .iter()
            .all(|(name, _)| name != "automation-notification"),
        "notify_on_failure=false must not emit automation-notification"
    );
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
            render_markdown: false,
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
