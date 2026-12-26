use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use helix_core::automations::{
    claim_due_automations, create_automation_with_secrets, list_automation_runs,
    update_automation_with_secrets, CreateAutomationInput, UpdateAutomationInput,
    EXECUTION_MODE_ENQUEUE_TASK, TRIGGER_TYPE_SOURCE_CONTROL_EVENT,
};
use helix_core::db::init_memory_db;
use helix_core::models::{PROJECT_LIFECYCLE_ACTIVE, PROJECT_LIFECYCLE_PAUSED};
use helix_core::notifications::{
    list_notifications, ListNotificationsFilter, NOTIFICATION_KIND_WEBHOOK_FAILURE,
};
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::list_queued_tasks;
use helix_core::webhooks::{
    build_webhook_event_context, compute_hmac_sha256_hex, evaluate_event_filter,
    list_webhook_deliveries, process_inbound_webhook, render_event_template,
    rotate_automation_webhook_secret, test_automation_webhook, verify_webhook_signature,
    TestWebhookInput, WebhookEventFilter, WebhookFieldRule, WebhookRateLimiter,
    DELIVERY_STATUS_ACCEPTED, DELIVERY_STATUS_DUPLICATE, DELIVERY_STATUS_FILTERED,
    DELIVERY_STATUS_REJECTED_RATE_LIMITED, DELIVERY_STATUS_REJECTED_SIGNATURE,
    DELIVERY_STATUS_SKIPPED_PROJECT_PAUSED, WEBHOOK_PROVIDER_GITHUB,
};
use serde_json::json;

#[test]
fn hmac_sha256_matches_rfc4231_and_verifies_all_signature_headers() {
    // RFC 4231 Test Case 2
    let mac = compute_hmac_sha256_hex("Jefe", b"what do ya want for nothing?");
    assert_eq!(
        mac,
        "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    );

    let secret = "whsec_super_secret_1234";
    let body = br#"{"action":"opened","issue":{"number":42}}"#;
    let hex_sig = compute_hmac_sha256_hex(secret, body);

    // X-Hub-Signature-256
    let mut gh_headers = HashMap::new();
    gh_headers.insert(
        "X-Hub-Signature-256".to_string(),
        format!("sha256={}", hex_sig),
    );
    assert_eq!(
        verify_webhook_signature(secret, &gh_headers, body).unwrap(),
        "x-hub-signature-256"
    );

    // X-Helix-Signature-256 (bare hex and prefixed)
    let mut helix_headers = HashMap::new();
    helix_headers.insert("X-Helix-Signature-256".to_string(), hex_sig.clone());
    assert_eq!(
        verify_webhook_signature(secret, &helix_headers, body).unwrap(),
        "x-helix-signature-256"
    );

    // X-Gitlab-Token
    let mut gl_headers = HashMap::new();
    gl_headers.insert("X-Gitlab-Token".to_string(), secret.to_string());
    assert_eq!(
        verify_webhook_signature(secret, &gl_headers, body).unwrap(),
        "x-gitlab-token"
    );

    // Reject tampered body
    assert!(verify_webhook_signature(secret, &gh_headers, b"tampered").is_err());

    // Reject wrong GitLab token
    let mut bad_gl = HashMap::new();
    bad_gl.insert("X-Gitlab-Token".to_string(), "wrong-token".to_string());
    assert!(verify_webhook_signature(secret, &bad_gl, body).is_err());

    // Reject missing signature headers
    assert!(verify_webhook_signature(secret, &HashMap::new(), body).is_err());
}

#[tokio::test]
async fn webhook_filtering_and_event_templating_and_test_preview() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Helix Repo".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let payload = json!({
        "action": "opened",
        "repository": { "full_name": "acme/helix" },
        "sender": { "login": "octocat" },
        "issue": {
            "number": 99,
            "title": "Fix webhook retry bug",
            "body": "Retries should be idempotent.",
            "state": "open",
            "html_url": "https://github.com/acme/helix/issues/99",
            "labels": [{ "name": "bug" }, { "name": "automation" }]
        }
    });

    let mut headers = HashMap::new();
    headers.insert("x-github-event".to_string(), "issues".to_string());
    headers.insert("x-github-delivery".to_string(), "deliv-99".to_string());

    let ctx = build_webhook_event_context(WEBHOOK_PROVIDER_GITHUB, &headers, payload.clone(), None);
    assert_eq!(ctx.event_type, "issues");
    assert_eq!(ctx.delivery_id.as_deref(), Some("deliv-99"));

    let filter = WebhookEventFilter {
        event_types: vec!["issues".to_string()],
        actions: vec!["opened".to_string(), "reopened".to_string()],
        branches: vec![],
        labels: vec!["automation".to_string()],
        rules: vec![WebhookFieldRule {
            path: "issue.state".to_string(),
            operator: "equals".to_string(),
            value: Some("open".to_string()),
        }],
    };
    assert!(evaluate_event_filter(&filter, &ctx).is_ok());

    let failing_filter = WebhookEventFilter {
        labels: vec!["nonexistent".to_string()],
        ..filter.clone()
    };
    assert!(evaluate_event_filter(&failing_filter, &ctx).is_err());

    let (rendered, missing) = render_event_template(
        "Triage #{{event.number}} ({{event.title}}) by {{event.author}} [{{event.labels}}] missing={{event.nope}}",
        &ctx,
    );
    assert_eq!(
        rendered,
        "Triage #99 (Fix webhook retry bug) by octocat [automation, bug] missing="
    );
    assert_eq!(missing, vec!["event.nope".to_string()]);

    // Pause project and verify test preview detects wouldSkipPausedProject
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        project.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
        .await
        .unwrap();

    let preview = test_automation_webhook(
        &db,
        TestWebhookInput {
            provider: Some(WEBHOOK_PROVIDER_GITHUB.to_string()),
            headers,
            payload_json: serde_json::to_string(&payload).unwrap(),
            event_filter_json: Some(serde_json::to_string(&filter).unwrap()),
            prompt_template: Some(
                "Project {{project}}: fix #{{event.number}} {{event.title}}".to_string(),
            ),
            project_id: Some(project.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert!(preview.valid_payload);
    assert!(preview.matched_filter);
    assert!(preview.would_skip_paused_project);
    assert_eq!(
        preview.project_lifecycle_status.as_deref(),
        Some(PROJECT_LIFECYCLE_PAUSED)
    );
    assert_eq!(
        preview.rendered_prompt,
        "Project Helix Repo: fix #99 Fix webhook retry bug"
    );
    assert_eq!(preview.extracted_variables.get("event.repo").map(String::as_str), Some("acme/helix"));
}

#[tokio::test]
async fn webhook_lifecycle_dedup_paused_skip_enqueue_task_rate_limit_and_failure_notification() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let limiter = WebhookRateLimiter::new();

    let project = service::create_project(
        &db,
        "Mission Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let filter = WebhookEventFilter {
        event_types: vec!["issues".to_string()],
        actions: vec!["opened".to_string()],
        ..Default::default()
    };

    let created = create_automation_with_secrets(
        &db,
        Some(&acp.secret_store),
        CreateAutomationInput {
            name: "GitHub Issue Triage".to_string(),
            project_id: Some(project.id.clone()),
            execution_mode: EXECUTION_MODE_ENQUEUE_TASK.to_string(),
            prompt_template: "Investigate issue #{{event.number}}: {{event.title}} in {{project}}"
                .to_string(),
            trigger_type: TRIGGER_TYPE_SOURCE_CONTROL_EVENT.to_string(),
            webhook_provider: WEBHOOK_PROVIDER_GITHUB.to_string(),
            event_filter_json: serde_json::to_string(&filter).unwrap(),
            enabled: true,
            notify_on_failure: true,
            rate_limit_per_minute: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let trigger_id = created.webhook_trigger_id.clone().unwrap();
    assert!(created.has_webhook_secret);
    assert!(created.webhook_secret_preview.is_some());
    assert!(created.next_run_at.is_none());

    // Cron scheduler must NEVER claim webhook automations
    let due = claim_due_automations(&db, Utc::now()).await.unwrap();
    assert!(due.is_empty());

    // Rotate secret to a known value
    let rotated = rotate_automation_webhook_secret(
        &db,
        &acp.secret_store,
        &created.id,
        None,
    )
    .await
    .unwrap();
    assert!(rotated.secret.starts_with("whsec_"));
    let secret = rotated.secret;

    let payload_bytes = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": {
            "number": 101,
            "title": "Crash on startup",
            "html_url": "https://github.com/acme/repo/issues/101"
        }
    }))
    .unwrap();

    // 1. Invalid signature -> 401 + rejected_signature + persistent notification
    let mut bad_headers = HashMap::new();
    bad_headers.insert("x-github-event".to_string(), "issues".to_string());
    bad_headers.insert("x-github-delivery".to_string(), "deliv-101".to_string());
    bad_headers.insert(
        "x-hub-signature-256".to_string(),
        "sha256=0000000000000000000000000000000000000000000000000000000000000000".to_string(),
    );
    let bad_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        bad_headers,
        &payload_bytes,
    )
    .await;
    assert_eq!(bad_res.http_status, 401);
    assert_eq!(bad_res.status, DELIVERY_STATUS_REJECTED_SIGNATURE);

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
    assert_eq!(notifs[0].kind, NOTIFICATION_KIND_WEBHOOK_FAILURE);

    // 2. Valid signature with SAME delivery ID (previous rejected attempt must not poison dedup!)
    let sig = format!("sha256={}", compute_hmac_sha256_hex(&secret, &payload_bytes));
    let mut good_headers = HashMap::new();
    good_headers.insert("x-github-event".to_string(), "issues".to_string());
    good_headers.insert("x-github-delivery".to_string(), "deliv-101".to_string());
    good_headers.insert("x-hub-signature-256".to_string(), sig.clone());

    let ok_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        good_headers.clone(),
        &payload_bytes,
    )
    .await;
    assert_eq!(ok_res.http_status, 202);
    assert_eq!(ok_res.status, DELIVERY_STATUS_ACCEPTED);
    assert!(ok_res.automation_run_id.is_some());
    assert!(ok_res.queued_task_id.is_some());

    let tasks = list_queued_tasks(&db, &project.id).await.unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(
        tasks[0].prompt,
        "Investigate issue #101: Crash on startup in Mission Project"
    );
    assert_eq!(tasks[0].source_issue_key.as_deref(), Some("101"));

    // 3. Duplicate delivery ID -> 200 duplicate, no extra task
    let dup_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        good_headers,
        &payload_bytes,
    )
    .await;
    assert_eq!(dup_res.http_status, 200);
    assert_eq!(dup_res.status, DELIVERY_STATUS_DUPLICATE);
    assert_eq!(list_queued_tasks(&db, &project.id).await.unwrap().len(), 1);

    // 4. Filtered payload (action = closed) -> 200 filtered
    let closed_bytes = serde_json::to_vec(&json!({
        "action": "closed",
        "issue": { "number": 102, "title": "Closed issue" }
    }))
    .unwrap();
    let mut closed_headers = HashMap::new();
    closed_headers.insert("x-github-event".to_string(), "issues".to_string());
    closed_headers.insert("x-github-delivery".to_string(), "deliv-102".to_string());
    closed_headers.insert(
        "x-hub-signature-256".to_string(),
        format!("sha256={}", compute_hmac_sha256_hex(&secret, &closed_bytes)),
    );
    let filt_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        closed_headers,
        &closed_bytes,
    )
    .await;
    assert_eq!(filt_res.http_status, 200);
    assert_eq!(filt_res.status, DELIVERY_STATUS_FILTERED);

    // 5. Paused project -> 200 skipped_project_paused, logged in webhook_deliveries, no task enqueued
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        project.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
        .await
        .unwrap();
    let mut paused_headers = HashMap::new();
    paused_headers.insert("x-github-event".to_string(), "issues".to_string());
    paused_headers.insert("x-github-delivery".to_string(), "deliv-103".to_string());
    paused_headers.insert("x-hub-signature-256".to_string(), sig.clone());
    let paused_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        paused_headers,
        &payload_bytes,
    )
    .await;
    assert_eq!(paused_res.http_status, 200);
    assert_eq!(paused_res.status, DELIVERY_STATUS_SKIPPED_PROJECT_PAUSED);
    assert_eq!(list_queued_tasks(&db, &project.id).await.unwrap().len(), 1);

    // 6. Resume project + set rate limit to 1/min -> verify rate limiting (429)
    service::set_project_lifecycle_status(
        &db,
        &acp,
        None,
        project.id.clone(),
        PROJECT_LIFECYCLE_ACTIVE.to_string(),
    )
        .await
        .unwrap();
    update_automation_with_secrets(
        &db,
        Some(&acp.secret_store),
        &created.id,
        UpdateAutomationInput {
            rate_limit_per_minute: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let mut rl_headers = HashMap::new();
    rl_headers.insert("x-github-event".to_string(), "issues".to_string());
    rl_headers.insert("x-github-delivery".to_string(), "deliv-104".to_string());
    rl_headers.insert("x-hub-signature-256".to_string(), sig);
    let rl_res = process_inbound_webhook(
        db.clone(),
        acp.clone(),
        None,
        &limiter,
        &trigger_id,
        rl_headers,
        &payload_bytes,
    )
    .await;
    assert_eq!(rl_res.http_status, 429);
    assert_eq!(rl_res.status, DELIVERY_STATUS_REJECTED_RATE_LIMITED);

    // Verify deliveries and runs recorded
    let deliveries = list_webhook_deliveries(&db, &created.id, Some(20))
        .await
        .unwrap();
    assert_eq!(deliveries.len(), 6);
    let runs = list_automation_runs(&db, &created.id, Some(10))
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert!(runs[0].queued_task_id.is_some());
    assert!(runs[0].webhook_delivery_id.is_some());
}
