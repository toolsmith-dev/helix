use std::sync::{Arc, Mutex as StdMutex};

use chrono::{Duration as ChronoDuration, Utc};
use helix_core::activity::{
    derive_project_health_state, emit_project_activity_updated, get_global_task_queue_state,
    get_project_activity_rollup, get_project_activity_summary, list_all_queued_tasks,
    pause_all_task_queues, resume_all_task_queues, ProjectHealthState,
    EVENT_PROJECT_ACTIVITY_UPDATED, EVENT_TASK_QUEUE_GLOBAL_STATE_UPDATED,
};
use helix_core::automations::{
    claim_due_automations, create_automation, get_automation, CreateAutomationInput,
    EXECUTION_MODE_PROMPT,
};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink};
use helix_core::models::{
    UpdateProjectMetadataInput, PROJECT_LIFECYCLE_ACTIVE, PROJECT_LIFECYCLE_ARCHIVED,
    PROJECT_LIFECYCLE_PAUSED,
};
use helix_core::service::{
    self, AcpSessionManager, ActiveTurnEntry, PendingPermission,
};
use helix_core::task_queue::{
    create_queued_task, get_project_task_queue_config, process_task_queue_tick,
    update_project_task_queue_config, CreateQueuedTaskInput, UpdateProjectTaskQueueConfigInput,
    TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_QUEUED, TASK_STATUS_RUNNING,
};
use serde_json::json;
use sqlx::query;
use tokio::sync::oneshot;

async fn make_project(db: &helix_core::db::Db, name: &str) -> helix_core::models::Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn project_metadata_migration_defaults_crud_and_reordering() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let p1 = make_project(&db, "Alpha").await;
    let p2 = make_project(&db, "Beta").await;
    let p3 = make_project(&db, "Gamma").await;

    // Verify migration defaults
    assert_eq!(p1.lifecycle_status, PROJECT_LIFECYCLE_ACTIVE);
    assert!(!p1.pinned);
    assert_eq!(p1.group_name, None);
    assert_eq!(p1.sort_order, 0);
    assert_eq!(p1.accent_color, None);

    // Invalid lifecycle status is rejected
    let bad = service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        p1.id.clone(),
        "deleted".to_string(),
    )
    .await;
    assert!(bad.is_err());

    // Update metadata via JSON deserialization (verifies null vs omitted semantics)
    let input_set: UpdateProjectMetadataInput = serde_json::from_value(json!({
        "lifecycleStatus": "paused",
        "pinned": true,
        "groupName": "  Work  ",
        "sortOrder": 5,
        "accentColor": "#3b82f6"
    }))
    .unwrap();
    let updated = service::update_project_metadata(&db, &acp, None, p1.id.clone(), input_set)
        .await
        .unwrap();
    assert_eq!(updated.lifecycle_status, PROJECT_LIFECYCLE_PAUSED);
    assert!(updated.pinned);
    assert_eq!(updated.group_name.as_deref(), Some("Work"));
    assert_eq!(updated.sort_order, 5);
    assert_eq!(updated.accent_color.as_deref(), Some("#3b82f6"));

    // Omitting groupName preserves it; passing null clears it
    let input_keep: UpdateProjectMetadataInput = serde_json::from_value(json!({
        "lifecycleStatus": "active"
    }))
    .unwrap();
    let kept = service::update_project_metadata(&db, &acp, None, p1.id.clone(), input_keep)
        .await
        .unwrap();
    assert_eq!(kept.lifecycle_status, PROJECT_LIFECYCLE_ACTIVE);
    assert_eq!(kept.group_name.as_deref(), Some("Work"));
    assert_eq!(kept.accent_color.as_deref(), Some("#3b82f6"));

    let input_clear: UpdateProjectMetadataInput = serde_json::from_value(json!({
        "groupName": null,
        "accentColor": ""
    }))
    .unwrap();
    let cleared = service::update_project_metadata(&db, &acp, None, p1.id.clone(), input_clear)
        .await
        .unwrap();
    assert_eq!(cleared.group_name, None);
    assert_eq!(cleared.accent_color, None);

    // Quick setters + manual reorder
    service::set_project_pinned(&db, &acp, None, p1.id.clone(), false)
        .await
        .unwrap();
    service::set_project_pinned(&db, &acp, None, p3.id.clone(), true)
        .await
        .unwrap();
    service::set_project_group(&db, &acp, None, p2.id.clone(), Some("Infra".to_string()))
        .await
        .unwrap();

    // Reorder: p2 first, then p1, then p3 (p3 is pinned so it still floats to top)
    let ordered = service::reorder_projects(
        &db,
        &acp,
        None,
        vec![p2.id.clone(), p1.id.clone(), p3.id.clone()],
    )
    .await
    .unwrap();
    assert_eq!(ordered.len(), 3);
    assert_eq!(ordered[0].id, p3.id); // pinned DESC
    assert_eq!(ordered[1].id, p2.id); // sort_order 0
    assert_eq!(ordered[2].id, p1.id); // sort_order 1
    assert_eq!(ordered[1].group_name.as_deref(), Some("Infra"));
}

#[tokio::test]
async fn lifecycle_gating_non_destructively_skips_paused_and_archived_automations_and_queues() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let p_paused = make_project(&db, "Paused Proj").await;
    let p_archived = make_project(&db, "Archived Proj").await;
    let p_active = make_project(&db, "Active Proj").await;

    // Create automations for each project + 1 global automation
    let make_auto = |name: &str, pid: Option<String>| CreateAutomationInput {
        name: name.to_string(),
        description: String::new(),
        project_id: pid,
        working_dir: None,
        execution_mode: EXECUTION_MODE_PROMPT.to_string(),
        agent_connection_id: None,
        config_options_json: "{}".to_string(),
        team_preset_id: None,
        prompt_template: "Check status".to_string(),
        cron_expression: "*/5 * * * *".to_string(),
        timezone: "UTC".to_string(),
        enabled: true,
        target_node_id: None,
        use_worktree: false,
        permission_policy: "allow-all".to_string(),
        notify_on_completion: false,
        notify_on_failure: false,
        ..Default::default()
    };

    let auto_paused = create_automation(&db, make_auto("Auto Paused", Some(p_paused.id.clone())))
        .await
        .unwrap();
    let auto_archived =
        create_automation(&db, make_auto("Auto Archived", Some(p_archived.id.clone())))
            .await
            .unwrap();
    let auto_active = create_automation(&db, make_auto("Auto Active", Some(p_active.id.clone())))
        .await
        .unwrap();
    let auto_global = create_automation(&db, make_auto("Auto Global", None))
        .await
        .unwrap();

    // Pause and archive their respective projects
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        p_paused.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
    .await
    .unwrap();
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        p_archived.id.clone(),
        PROJECT_LIFECYCLE_ARCHIVED.to_string(),
    )
    .await
    .unwrap();

    // Force all automations to be due in the past
    let past = Utc::now() - ChronoDuration::minutes(10);
    query("UPDATE automations SET next_run_at = ?")
        .bind(past)
        .execute(&db)
        .await
        .unwrap();

    // Only active project + global automations should be claimed
    let claimed = claim_due_automations(&db, Utc::now()).await.unwrap();
    let claimed_ids: Vec<String> = claimed.iter().map(|a| a.id.clone()).collect();
    assert!(claimed_ids.contains(&auto_active.id));
    assert!(claimed_ids.contains(&auto_global.id));
    assert!(!claimed_ids.contains(&auto_paused.id));
    assert!(!claimed_ids.contains(&auto_archived.id));

    // Verify paused automation was NOT disabled or mutated
    let paused_after = get_automation(&db, &auto_paused.id).await.unwrap();
    assert!(paused_after.enabled);
    assert!(paused_after.next_run_at.is_some());

    // Resume the paused project -> automation is immediately claimable without re-enabling
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        p_paused.id.clone(),
        PROJECT_LIFECYCLE_ACTIVE.to_string(),
    )
    .await
    .unwrap();
    let claimed_after_resume = claim_due_automations(&db, Utc::now()).await.unwrap();
    assert_eq!(claimed_after_resume.len(), 1);
    assert_eq!(claimed_after_resume[0].id, auto_paused.id);

    // --- Task Queue auto-start lifecycle gating ---
    // Re-pause p_paused, enable auto_start on p_paused & p_archived, enqueue tasks
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        p_paused.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
    .await
    .unwrap();

    for pid in [&p_paused.id, &p_archived.id] {
        update_project_task_queue_config(
            &db,
            pid,
            UpdateProjectTaskQueueConfigInput {
                auto_start: Some(true),
                max_concurrency: Some(2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        create_queued_task(
            &db,
            None,
            CreateQueuedTaskInput {
                project_id: pid.clone(),
                title: "Blocked queued task".to_string(),
                description: String::new(),
                prompt: "Do work".to_string(),
                priority: 1,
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
                render_markdown: false,
            },
        )
        .await
        .unwrap();
    }

    // Auto-start tick must skip both paused and archived projects
    let started = process_task_queue_tick(db.clone(), acp.clone(), None, None, false)
        .await
        .unwrap();
    assert!(started.is_empty());

    // Config auto_start must remain true (non-destructive)
    assert!(get_project_task_queue_config(&db, &p_paused.id).await.unwrap().auto_start);
    assert!(get_project_task_queue_config(&db, &p_archived.id).await.unwrap().auto_start);

    // Global pause flag skips even active projects with auto_start = true
    update_project_task_queue_config(
        &db,
        &p_active.id,
        UpdateProjectTaskQueueConfigInput {
            auto_start: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: p_active.id.clone(),
            title: "Active task under global pause".to_string(),
            description: String::new(),
            prompt: "Do work".to_string(),
            priority: 1,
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
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    let state = pause_all_task_queues(&db, &acp, None).await.unwrap();
    assert!(state.global_paused);
    assert!(get_global_task_queue_state(&db).await.global_paused);

    let started_while_global_paused =
        process_task_queue_tick(db.clone(), acp.clone(), None, None, false)
            .await
            .unwrap();
    assert!(started_while_global_paused.is_empty());

    let resumed = resume_all_task_queues(&db, &acp, None).await.unwrap();
    assert!(!resumed.global_paused);
}

#[tokio::test]
async fn activity_rollup_health_states_cross_project_queue_and_events() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let p_needs = make_project(&db, "Needs You").await;
    let p_busy = make_project(&db, "Busy").await;
    let p_qpaused = make_project(&db, "Queued Paused").await;
    let p_idle = make_project(&db, "Idle").await;
    let p_paused = make_project(&db, "Paused").await;
    let p_archived = make_project(&db, "Archived").await;

    service::set_project_lifecycle_status(
        &db,
        &acp,
        Some(&sink),
        p_paused.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
    .await
    .unwrap();
    service::set_project_lifecycle_status(
        &db,
        &acp,
        Some(&sink),
        p_archived.id.clone(),
        PROJECT_LIFECYCLE_ARCHIVED.to_string(),
    )
    .await
    .unwrap();

    // Verify EventHub received project:activity_updated events
    let raw_evt = rx.try_recv().expect("expected project:activity_updated event");
    let parsed: serde_json::Value = serde_json::from_str(&raw_evt).unwrap();
    assert_eq!(parsed["event"], EVENT_PROJECT_ACTIVITY_UPDATED);
    assert_eq!(parsed["payload"]["projectId"], p_paused.id);
    assert_eq!(parsed["payload"]["healthState"], "paused");

    // p_needs: 1 pending permission + 1 needs_review task
    let s_needs = service::create_session(&db, Some(p_needs.id.clone()), "Fix Auth".to_string(), None)
        .await
        .unwrap();
    let (tx, _rx_perm) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "perm-1".to_string(),
        PendingPermission {
            session_id: s_needs.id.clone(),
            project_id: Some(p_needs.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({ "requestId": "perm-1", "sessionId": s_needs.id }),
            created_at: chrono::Utc::now(),
            tx,
        },
    );
    let t_review = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: p_needs.id.clone(),
            title: "Review PR diff".to_string(),
            description: String::new(),
            prompt: "Implement feature".to_string(),
            priority: 2,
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
    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&t_review.id)
        .execute(&db)
        .await
        .unwrap();

    // p_busy: 1 active prompt turn + 1 running task
    let s_busy = service::create_session(&db, Some(p_busy.id.clone()), "Build API".to_string(), None)
        .await
        .unwrap();
    acp.active_turns.lock().unwrap().insert(
        s_busy.id.clone(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: Utc::now().timestamp_millis(),
            streaming_text: Arc::new(StdMutex::new(String::new())),
            streaming_thought: Arc::new(StdMutex::new(String::new())),
            tool_calls: Arc::new(StdMutex::new(Vec::new())),
            plan: Arc::new(StdMutex::new(Vec::new())),
            subagents: Arc::new(StdMutex::new(Vec::new())),
            compactions: Arc::new(StdMutex::new(Vec::new())),
        },
    );
    let t_running = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: p_busy.id.clone(),
            title: "Background refactor".to_string(),
            description: String::new(),
            prompt: "Refactor module".to_string(),
            priority: 1,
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
    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_RUNNING)
        .bind(&t_running.id)
        .execute(&db)
        .await
        .unwrap();

    // p_qpaused: 1 queued task with auto_start = false (default)
    let _t_queued = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: p_qpaused.id.clone(),
            title: "Queued work".to_string(),
            description: String::new(),
            prompt: "Add tests".to_string(),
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
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    // Rollup check
    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert_eq!(rollup.len(), 6);

    let find = |id: &str| rollup.iter().find(|s| s.project_id == id).unwrap();

    let s1 = find(&p_needs.id);
    assert_eq!(s1.health_state, ProjectHealthState::NeedsYou);
    assert_eq!(s1.pending_permissions_count, 1);
    assert_eq!(s1.needs_review_tasks_count, 1);
    assert_eq!(s1.needs_attention_count, 2);

    let s2 = find(&p_busy.id);
    assert_eq!(s2.health_state, ProjectHealthState::Busy);
    assert_eq!(s2.running_sessions_count, 1);
    assert_eq!(s2.running_tasks_count, 1);
    assert_eq!(s2.active_sessions[0].title, "Build API");

    let s3 = find(&p_qpaused.id);
    assert_eq!(s3.health_state, ProjectHealthState::QueuedPaused);
    assert_eq!(s3.queued_tasks_count, 1);
    assert!(!s3.auto_start);

    let s4 = find(&p_idle.id);
    assert_eq!(s4.health_state, ProjectHealthState::Idle);

    let s5 = find(&p_paused.id);
    assert_eq!(s5.health_state, ProjectHealthState::Paused);

    let s6 = find(&p_archived.id);
    assert_eq!(s6.health_state, ProjectHealthState::Archived);

    // Single summary check + explicit emit
    let single = get_project_activity_summary(&db, &acp, &p_needs.id).await.unwrap();
    assert_eq!(single.needs_attention_count, 2);
    emit_project_activity_updated(&db, &acp, Some(&sink), &p_needs.id).await;

    // Cross-project task queue listing & filtering
    let all_tasks = list_all_queued_tasks(&db, None, None).await.unwrap();
    assert_eq!(all_tasks.len(), 3);
    // Ordered by status priority: needs_review -> running -> queued
    assert_eq!(all_tasks[0].task.status, TASK_STATUS_NEEDS_REVIEW);
    assert_eq!(all_tasks[0].project_name, "Needs You");
    assert_eq!(all_tasks[1].task.status, TASK_STATUS_RUNNING);
    assert_eq!(all_tasks[1].project_name, "Busy");
    assert_eq!(all_tasks[2].task.status, TASK_STATUS_QUEUED);
    assert_eq!(all_tasks[2].project_name, "Queued Paused");

    let only_review = list_all_queued_tasks(
        &db,
        Some(vec![TASK_STATUS_NEEDS_REVIEW.to_string()]),
        None,
    )
    .await
    .unwrap();
    assert_eq!(only_review.len(), 1);
    assert_eq!(only_review[0].task.id, t_review.id);

    // Global pause emits task-queue-global-state-updated + project:activity_updated
    while rx.try_recv().is_ok() {}
    pause_all_task_queues(&db, &acp, Some(&sink)).await.unwrap();
    let mut saw_global_evt = false;
    let mut saw_activity_evt = false;
    while let Ok(msg) = rx.try_recv() {
        let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
        if v["event"] == EVENT_TASK_QUEUE_GLOBAL_STATE_UPDATED {
            saw_global_evt = true;
            assert_eq!(v["payload"]["globalPaused"], true);
        }
        if v["event"] == EVENT_PROJECT_ACTIVITY_UPDATED {
            saw_activity_evt = true;
        }
    }
    assert!(saw_global_evt);
    assert!(saw_activity_evt);

    // Direct health state derivation edge cases
    assert_eq!(
        derive_project_health_state("active", 0, 0, 0, 2, true, true),
        ProjectHealthState::QueuedPaused
    );
    assert_eq!(
        derive_project_health_state("archived", 3, 2, 1, 5, true, false),
        ProjectHealthState::Archived
    );
}

#[tokio::test]
async fn list_active_sessions_includes_running_queued_task_sessions() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let project = make_project(&db, "Task Sync Project").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "[Task] #35".to_string(),
        None,
    )
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "#35".to_string(),
            description: String::new(),
            prompt: "Work on #35".to_string(),
            priority: 1,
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

    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_RUNNING)
        .bind(&session.id)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    let active = service::list_active_sessions(&db, &acp).await.unwrap();
    assert!(
        active.task_session_ids.contains(&session.id),
        "running queued task session should be reported in task_session_ids"
    );

    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    let active_after = service::list_active_sessions(&db, &acp).await.unwrap();
    assert!(
        !active_after.task_session_ids.contains(&session.id),
        "completed/needs_review queued task session should no longer be reported in task_session_ids"
    );
}
