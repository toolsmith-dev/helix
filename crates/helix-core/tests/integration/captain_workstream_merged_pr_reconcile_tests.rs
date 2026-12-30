use std::collections::HashMap;
use std::sync::Mutex as StdMutex;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::captain::{
    dismiss_captain_workstream, list_captain_workstreams, parse_pr_number_from_url,
    reconcile_merged_workstream_prs_with_lookup, set_captain_workstream_status,
    workstream_pr_urls_match, CaptainWorkstreamState, CaptainWorkstreamSummary, WorkstreamPrLookup,
    WorkstreamPrSnapshot,
};
use helix_core::db::{Db, init_memory_db};
use helix_core::models::{
    SESSION_KIND_CAPTAIN, WORKSTREAM_STATUS_FAILED, WORKSTREAM_STATUS_MERGED,
    WORKSTREAM_STATUS_READY,
};
use helix_core::service::{self, AcpSessionManager};

fn pr_snapshot(url: &str, state: &str) -> Result<Option<WorkstreamPrSnapshot>, String> {
    Ok(Some(WorkstreamPrSnapshot {
        url: url.to_string(),
        state: state.to_string(),
    }))
}

fn merged_pr(url: &str) -> Result<Option<WorkstreamPrSnapshot>, String> {
    pr_snapshot(url, "merged")
}

struct MockPrLookup {
    responses: HashMap<String, Result<Option<WorkstreamPrSnapshot>, String>>,
    calls: StdMutex<Vec<(String, String, u64)>>,
}

impl MockPrLookup {
    fn new(entries: Vec<(&str, Result<Option<WorkstreamPrSnapshot>, String>)>) -> Self {
        Self {
            responses: entries
                .into_iter()
                .map(|(session_id, response)| (session_id.to_string(), response))
                .collect(),
            calls: StdMutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<(String, String, u64)> {
        self.calls.lock().unwrap().clone()
    }

    fn called_session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .calls()
            .into_iter()
            .map(|(session_id, _, _)| session_id)
            .collect();
        ids.sort();
        ids
    }
}

#[async_trait]
impl WorkstreamPrLookup for MockPrLookup {
    async fn lookup(
        &self,
        session_id: &str,
        project_id: &str,
        pr_number: u64,
    ) -> Result<Option<WorkstreamPrSnapshot>, String> {
        self.calls.lock().unwrap().push((
            session_id.to_string(),
            project_id.to_string(),
            pr_number,
        ));
        match self.responses.get(session_id) {
            Some(response) => response.clone(),
            None => Ok(None),
        }
    }
}

async fn setup_captain(db: &Db) -> (String, String) {
    // Empty working_dir keeps unconfigured source-control lookups instant/fail-closed.
    let project = service::create_project(
        db,
        "Helix".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    (project.id, captain.id)
}

async fn create_workstream(
    db: &Db,
    project_id: &str,
    captain_id: &str,
    title: &str,
) -> String {
    let child = service::create_session_with_worker_and_kind(
        db,
        Some(project_id.to_string()),
        title.to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(captain_id)
        .bind(&child.id)
        .execute(db)
        .await
        .unwrap();
    child.id
}

async fn summaries_for(
    db: &Db,
    acp: &AcpSessionManager,
    captain_id: &str,
) -> Vec<CaptainWorkstreamSummary> {
    list_captain_workstreams(db, acp, captain_id).await.unwrap()
}

fn summary_mut<'a>(
    summaries: &'a mut [CaptainWorkstreamSummary],
    session_id: &str,
) -> &'a mut CaptainWorkstreamSummary {
    summaries
        .iter_mut()
        .find(|summary| summary.session_id == session_id)
        .expect("workstream summary exists")
}

async fn db_workstream_status(db: &Db, session_id: &str) -> Option<String> {
    sqlx::query_scalar("SELECT workstream_status FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_one(db)
        .await
        .unwrap()
}

#[test]
fn parse_pr_number_from_url_supports_providers_and_rejects_non_pr_urls() {
    assert_eq!(
        parse_pr_number_from_url("https://github.com/toolsmith-dev/helix/pull/83"),
        Some(83)
    );
    assert_eq!(
        parse_pr_number_from_url(
            "https://github.enterprise.local/org/repo/pull/1234/files"
        ),
        Some(1234)
    );
    assert_eq!(
        parse_pr_number_from_url("https://gitlab.com/acme/group/app/-/merge_requests/42#note_1"),
        Some(42)
    );
    assert_eq!(
        parse_pr_number_from_url("https://bitbucket.org/acme/app/pull-requests/17/overview"),
        Some(17)
    );
    assert_eq!(
        parse_pr_number_from_url("https://dev.azure.com/acme/web/_git/app/pullrequest/99"),
        Some(99)
    );
    assert_eq!(
        parse_pr_number_from_url("http://localhost:3000/acme/app/pull/7"),
        Some(7)
    );

    assert_eq!(
        parse_pr_number_from_url("https://github.com/acme/app/issues/83"),
        None
    );
    assert_eq!(
        parse_pr_number_from_url("https://github.com/acme/app/pulls"),
        None
    );
    assert_eq!(
        parse_pr_number_from_url("https://github.com/acme/app/pull/abc"),
        None
    );
    assert_eq!(
        parse_pr_number_from_url("https://github.com/acme/app/pull/0"),
        None
    );
    assert_eq!(
        parse_pr_number_from_url("https://github.com/acme/app/pull/"),
        None
    );
    assert_eq!(
        parse_pr_number_from_url("https://not-a-host/acme/app/pull/5"),
        None
    );
    assert_eq!(parse_pr_number_from_url("git@github.com:acme/app.git"), None);
    assert_eq!(parse_pr_number_from_url("not a url"), None);
    assert_eq!(parse_pr_number_from_url(""), None);
}

#[test]
fn workstream_pr_urls_match_normalizes_host_scheme_trailing_slash_and_view_segments() {
    assert!(workstream_pr_urls_match(
        "http://GitHub.com/Acme/App/pull/83/files?diff=split#discussion",
        "https://github.com/acme/app/pull/83/"
    ));
    assert!(workstream_pr_urls_match(
        "https://bitbucket.org/acme/app/pull-requests/17/overview",
        "https://bitbucket.org/acme/app/pull-requests/17"
    ));
    assert!(workstream_pr_urls_match(
        "https://gitlab.com/acme/group/app/-/merge_requests/42/",
        "https://gitlab.com/acme/group/app/-/merge_requests/42"
    ));
    assert!(workstream_pr_urls_match(
        "https://dev.azure.com/acme/web/_git/app/pullrequest/99",
        "https://dev.azure.com/acme/web/_git/app/pullrequest/99"
    ));

    assert!(!workstream_pr_urls_match(
        "https://github.com/acme/app/pull/83",
        "https://github.com/acme/app/pull/84"
    ));
    assert!(!workstream_pr_urls_match(
        "https://github.com/acme/app/pull/83",
        "https://github.com/acme/other/pull/83"
    ));
    assert!(!workstream_pr_urls_match(
        "https://github.com/acme/app/pull/83",
        "https://github.example.com/acme/app/pull/83"
    ));
    assert!(!workstream_pr_urls_match(
        "https://github.com/acme/app/issues/83",
        "https://github.com/acme/app/issues/83"
    ));
    assert!(!workstream_pr_urls_match("garbage", "garbage"));
}

#[tokio::test]
async fn reconcile_marks_only_provider_merged_matching_prs_and_updates_summaries() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let (project_id, captain_id) = setup_captain(&db).await;

    let ws_ok = create_workstream(&db, &project_id, &captain_id, "Merged PR").await;
    let ws_ok_normalized = create_workstream(&db, &project_id, &captain_id, "Merged via normalized URL").await;
    let ws_open = create_workstream(&db, &project_id, &captain_id, "Open PR").await;
    let ws_closed = create_workstream(&db, &project_id, &captain_id, "Closed unmerged PR").await;
    let ws_mismatch = create_workstream(&db, &project_id, &captain_id, "Mismatched repo URL").await;
    let ws_error = create_workstream(&db, &project_id, &captain_id, "Provider error").await;
    let ws_throttled = create_workstream(&db, &project_id, &captain_id, "Throttled lookup").await;
    let ws_invalid_url = create_workstream(&db, &project_id, &captain_id, "Issue URL, not PR").await;

    let mut summaries = summaries_for(&db, &acp, &captain_id).await;
    for summary in &mut summaries {
        summary.workstream_status = Some(WORKSTREAM_STATUS_READY.to_string());
        summary.state = CaptainWorkstreamState::Ready;
    }
    summary_mut(&mut summaries, &ws_ok).pr_url =
        Some("https://github.com/acme/app/pull/11".to_string());
    summary_mut(&mut summaries, &ws_ok_normalized).pr_url =
        Some("http://GitHub.com/Acme/App/pull/14/".to_string());
    summary_mut(&mut summaries, &ws_open).pr_url =
        Some("https://github.com/acme/app/pull/12".to_string());
    summary_mut(&mut summaries, &ws_closed).pr_url =
        Some("https://github.com/acme/app/pull/15".to_string());
    summary_mut(&mut summaries, &ws_mismatch).pr_url =
        Some("https://github.com/acme/app/pull/13".to_string());
    summary_mut(&mut summaries, &ws_error).pr_url =
        Some("https://github.com/acme/app/pull/16".to_string());
    summary_mut(&mut summaries, &ws_throttled).pr_url =
        Some("https://github.com/acme/app/pull/17".to_string());
    summary_mut(&mut summaries, &ws_invalid_url).pr_url =
        Some("https://github.com/acme/app/issues/101".to_string());

    let lookup = MockPrLookup::new(vec![
        (
            &ws_ok,
            merged_pr("https://github.com/acme/app/pull/11"),
        ),
        (
            &ws_ok_normalized,
            merged_pr("https://github.com/acme/app/pull/14"),
        ),
        (
            &ws_open,
            pr_snapshot("https://github.com/acme/app/pull/12", "open"),
        ),
        (
            &ws_closed,
            pr_snapshot("https://github.com/acme/app/pull/15", "closed"),
        ),
        (
            &ws_mismatch,
            merged_pr("https://github.com/acme/other/pull/13"),
        ),
        (&ws_error, Err("rate limited".to_string())),
        (&ws_throttled, Ok(None)),
    ]);

    let marked =
        reconcile_merged_workstream_prs_with_lookup(&db, &acp, &mut summaries, &lookup).await;

    let mut expected_marked = vec![ws_ok.clone(), ws_ok_normalized.clone()];
    let mut actual_marked = marked.clone();
    expected_marked.sort();
    actual_marked.sort();
    assert_eq!(actual_marked, expected_marked);

    // Only candidates with parseable PR URLs are queried; invalid issue URLs are skipped.
    let mut expected_queried = vec![
        ws_ok.clone(),
        ws_ok_normalized.clone(),
        ws_open.clone(),
        ws_closed.clone(),
        ws_mismatch.clone(),
        ws_error.clone(),
        ws_throttled.clone(),
    ];
    expected_queried.sort();
    assert_eq!(lookup.called_session_ids(), expected_queried);

    let calls = lookup.calls();
    let call_for = |session_id: &str| {
        calls
            .iter()
            .find(|(id, _, _)| id == session_id)
            .unwrap_or_else(|| panic!("expected lookup call for {}", session_id))
    };
    assert_eq!(call_for(&ws_ok).1, project_id);
    assert_eq!(call_for(&ws_ok).2, 11);
    assert_eq!(call_for(&ws_ok_normalized).2, 14);
    assert_eq!(call_for(&ws_open).2, 12);
    assert!(!calls.iter().any(|(id, _, _)| id == &ws_invalid_url));

    // Newly marked workstreams are persisted and reflected in the returned summaries.
    for id in &[&ws_ok, &ws_ok_normalized] {
        assert_eq!(
            db_workstream_status(&db, id).await.as_deref(),
            Some(WORKSTREAM_STATUS_MERGED)
        );
        let summary = summaries.iter().find(|s| &s.session_id == *id).unwrap();
        assert_eq!(summary.workstream_status.as_deref(), Some(WORKSTREAM_STATUS_MERGED));
        assert_eq!(summary.state, CaptainWorkstreamState::Merged);
    }

    // Non-merged, mismatched, errored, throttled, and invalid-URL workstreams stay untouched.
    for id in &[
        &ws_open,
        &ws_closed,
        &ws_mismatch,
        &ws_error,
        &ws_throttled,
        &ws_invalid_url,
    ] {
        assert_eq!(db_workstream_status(&db, id).await, None);
        let summary = summaries.iter().find(|s| &s.session_id == *id).unwrap();
        assert_eq!(summary.workstream_status.as_deref(), Some(WORKSTREAM_STATUS_READY));
        assert_eq!(summary.state, CaptainWorkstreamState::Ready);
    }
}

#[tokio::test]
async fn reconcile_skips_dismissed_terminal_running_queued_and_malformed_workstreams() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let (project_id, captain_id) = setup_captain(&db).await;

    let ws_ok = create_workstream(&db, &project_id, &captain_id, "Live candidate").await;
    let ws_dismissed = create_workstream(&db, &project_id, &captain_id, "Dismissed").await;
    let ws_already_merged = create_workstream(&db, &project_id, &captain_id, "Already merged").await;
    let ws_failed = create_workstream(&db, &project_id, &captain_id, "Failed").await;
    let ws_running = create_workstream(&db, &project_id, &captain_id, "Running").await;
    let ws_pending_perm = create_workstream(&db, &project_id, &captain_id, "Pending permission").await;
    let ws_pending_q = create_workstream(&db, &project_id, &captain_id, "Pending question").await;
    let ws_queued = create_workstream(&db, &project_id, &captain_id, "Queued").await;
    let ws_no_project = create_workstream(&db, &project_id, &captain_id, "No project").await;
    let ws_invalid_url = create_workstream(&db, &project_id, &captain_id, "Issue link").await;
    let ws_non_http = create_workstream(&db, &project_id, &captain_id, "SSH remote").await;

    let mut summaries = summaries_for(&db, &acp, &captain_id).await;
    for summary in &mut summaries {
        summary.pr_url = Some(format!(
            "https://github.com/acme/app/pull/{}",
            summary.session_id.len()
        ));
    }
    summary_mut(&mut summaries, &ws_ok).pr_url =
        Some("https://github.com/acme/app/pull/21".to_string());
    summary_mut(&mut summaries, &ws_dismissed).dismissed_at =
        Some(Utc::now().to_rfc3339());
    let already_merged = summary_mut(&mut summaries, &ws_already_merged);
    already_merged.workstream_status = Some(WORKSTREAM_STATUS_MERGED.to_string());
    already_merged.state = CaptainWorkstreamState::Merged;
    let failed = summary_mut(&mut summaries, &ws_failed);
    failed.workstream_status = Some(WORKSTREAM_STATUS_FAILED.to_string());
    failed.state = CaptainWorkstreamState::Failed;
    let running = summary_mut(&mut summaries, &ws_running);
    running.is_running = true;
    running.state = CaptainWorkstreamState::Running;
    summary_mut(&mut summaries, &ws_pending_perm).has_pending_permission = true;
    summary_mut(&mut summaries, &ws_pending_q).has_pending_question = true;
    summary_mut(&mut summaries, &ws_queued).is_queued = true;
    summary_mut(&mut summaries, &ws_no_project).project_id = None;
    summary_mut(&mut summaries, &ws_invalid_url).pr_url =
        Some("https://github.com/acme/app/issues/44".to_string());
    summary_mut(&mut summaries, &ws_non_http).pr_url =
        Some("git@github.com:acme/app/pull/5".to_string());

    let all_pr_urls: HashMap<String, String> = summaries
        .iter()
        .map(|summary| {
            (
                summary.session_id.clone(),
                summary
                    .pr_url
                    .clone()
                    .unwrap_or_else(|| "https://github.com/acme/app/pull/999".to_string()),
            )
        })
        .collect();
    let mut responses = Vec::new();
    for (session_id, pr_url) in &all_pr_urls {
        responses.push((session_id.as_str(), merged_pr(pr_url)));
    }
    let lookup = MockPrLookup::new(responses);

    let marked =
        reconcile_merged_workstream_prs_with_lookup(&db, &acp, &mut summaries, &lookup).await;

    assert_eq!(marked, vec![ws_ok.clone()]);
    assert_eq!(lookup.called_session_ids(), vec![ws_ok.clone()]);

    let summary = summaries.iter().find(|s| s.session_id == ws_ok).unwrap();
    assert_eq!(summary.workstream_status.as_deref(), Some(WORKSTREAM_STATUS_MERGED));
    assert_eq!(summary.state, CaptainWorkstreamState::Merged);

    for id in &[
        &ws_dismissed,
        &ws_already_merged,
        &ws_failed,
        &ws_running,
        &ws_pending_perm,
        &ws_pending_q,
        &ws_queued,
        &ws_no_project,
        &ws_invalid_url,
        &ws_non_http,
    ] {
        assert_eq!(db_workstream_status(&db, id).await, None);
    }
}

#[tokio::test]
async fn manual_reopen_suppresses_auto_merge_until_manual_mark_done() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let (project_id, captain_id) = setup_captain(&db).await;

    let ws_reopened =
        create_workstream(&db, &project_id, &captain_id, "Reopened merged PR").await;
    let ws_control =
        create_workstream(&db, &project_id, &captain_id, "Auto-merged control PR").await;
    let ws_ready =
        create_workstream(&db, &project_id, &captain_id, "Unrelated ready clear").await;
    let ws_dismissed =
        create_workstream(&db, &project_id, &captain_id, "Dismissed after reopen").await;

    for id in [&ws_reopened, &ws_dismissed] {
        set_captain_workstream_status(
            &db,
            &acp,
            None,
            id,
            Some(WORKSTREAM_STATUS_MERGED),
        )
        .await
        .unwrap();
        let reopened = set_captain_workstream_status(&db, &acp, None, id, None)
            .await
            .unwrap();
        assert_eq!(reopened.workstream_status, None);
        assert!(reopened.workstream_auto_merge_suppressed_at.is_some());
    }

    // Clearing a non-merged status must not suppress auto-reconciliation.
    set_captain_workstream_status(&db, &acp, None, &ws_ready, Some(WORKSTREAM_STATUS_READY))
        .await
        .unwrap();
    let ready_cleared = set_captain_workstream_status(&db, &acp, None, &ws_ready, None)
        .await
        .unwrap();
    assert_eq!(ready_cleared.workstream_status, None);
    assert!(ready_cleared.workstream_auto_merge_suppressed_at.is_none());

    // Dismissing a reopened workstream keeps suppression persisted.
    let dismissed = dismiss_captain_workstream(&db, &acp, None, &ws_dismissed)
        .await
        .unwrap();
    assert!(dismissed.workstream_dismissed_at.is_some());
    assert!(dismissed.workstream_auto_merge_suppressed_at.is_some());

    let mut summaries = summaries_for(&db, &acp, &captain_id).await;
    summary_mut(&mut summaries, &ws_reopened).pr_url =
        Some("https://github.com/acme/app/pull/31".to_string());
    summary_mut(&mut summaries, &ws_control).pr_url =
        Some("https://github.com/acme/app/pull/32".to_string());
    assert!(summary_mut(&mut summaries, &ws_reopened).auto_merge_suppressed);
    assert!(!summary_mut(&mut summaries, &ws_control).auto_merge_suppressed);
    assert!(!summary_mut(&mut summaries, &ws_ready).auto_merge_suppressed);
    assert!(summary_mut(&mut summaries, &ws_dismissed).dismissed_at.is_some());

    let lookup = MockPrLookup::new(vec![
        (
            &ws_reopened,
            merged_pr("https://github.com/acme/app/pull/31"),
        ),
        (
            &ws_control,
            merged_pr("https://github.com/acme/app/pull/32"),
        ),
    ]);
    let marked =
        reconcile_merged_workstream_prs_with_lookup(&db, &acp, &mut summaries, &lookup).await;
    assert_eq!(marked, vec![ws_control.clone()]);
    // Suppressed/dismissed sessions are not even queried; the control PR merges.
    assert_eq!(lookup.called_session_ids(), vec![ws_control.clone()]);
    assert_eq!(db_workstream_status(&db, &ws_reopened).await, None);
    assert_eq!(
        db_workstream_status(&db, &ws_control).await.as_deref(),
        Some(WORKSTREAM_STATUS_MERGED)
    );
    let reopened_summary = summaries
        .iter()
        .find(|summary| summary.session_id == ws_reopened)
        .unwrap();
    assert_eq!(reopened_summary.workstream_status, None);
    assert!(reopened_summary.auto_merge_suppressed);

    // Even after a fresh lookup (simulating throttle expiry), suppression keeps it reopened.
    let lookup_again = MockPrLookup::new(vec![(
        &ws_reopened,
        merged_pr("https://github.com/acme/app/pull/31"),
    )]);
    let marked_again =
        reconcile_merged_workstream_prs_with_lookup(&db, &acp, &mut summaries, &lookup_again)
            .await;
    assert!(marked_again.is_empty());
    assert!(lookup_again.called_session_ids().is_empty());
    assert_eq!(db_workstream_status(&db, &ws_reopened).await, None);

    // Explicit manual Mark done clears suppression and persists merged.
    let marked_done = set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_reopened,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();
    assert_eq!(
        marked_done.workstream_status.as_deref(),
        Some(WORKSTREAM_STATUS_MERGED)
    );
    assert!(marked_done.workstream_auto_merge_suppressed_at.is_none());
    let after_mark_done = summaries_for(&db, &acp, &captain_id).await;
    let reopened_after = after_mark_done
        .iter()
        .find(|summary| summary.session_id == ws_reopened)
        .unwrap();
    assert_eq!(
        reopened_after.workstream_status.as_deref(),
        Some(WORKSTREAM_STATUS_MERGED)
    );
    assert_eq!(reopened_after.state, CaptainWorkstreamState::Merged);
    assert!(!reopened_after.auto_merge_suppressed);
}

#[tokio::test]
async fn service_workstream_list_wrappers_tolerate_missing_source_control_integration() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let (project_id, captain_id) = setup_captain(&db).await;
    let child_id = create_workstream(&db, &project_id, &captain_id, "PR without integration").await;

    service::create_message(
        &db,
        child_id.clone(),
        "assistant".to_string(),
        "Opened https://github.com/acme/app/pull/77 for review.".to_string(),
        None,
    )
    .await
    .unwrap();

    let listed = service::list_captain_workstreams(&db, &acp, captain_id.clone())
        .await
        .expect("list_captain_workstreams should not fail on missing integration");
    let all_listed = service::list_all_workstreams(&db, &acp, None, Some(true))
        .await
        .expect("list_all_workstreams should not fail on missing integration");

    for summaries in [&listed, &all_listed] {
        let summary = summaries
            .iter()
            .find(|s| s.session_id == child_id)
            .expect("workstream summary");
        assert_eq!(
            summary.pr_url.as_deref(),
            Some("https://github.com/acme/app/pull/77")
        );
        assert_eq!(summary.workstream_status, None);
        assert_eq!(summary.state, CaptainWorkstreamState::Ready);
    }
}
