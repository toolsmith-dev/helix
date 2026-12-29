use std::sync::Arc;

use chrono::{Duration as ChronoDuration, Utc};
use serde_json::Value;

use helix_core::captain::{
    clear_completed_captain_workstreams, list_all_workstreams, list_captain_workstreams,
    set_captain_workstream_status, CaptainWorkstreamState,
};
use helix_core::captain_wakeups::{
    cancel_captain_wakeup_by_id, claim_due_captain_wakeups, schedule_captain_wakeup_at,
};
use helix_core::db::init_memory_db;
use helix_core::models::{SESSION_KIND_CAPTAIN, WORKSTREAM_STATUS_MERGED};
use helix_core::service::{self, AcpSessionManager};

async fn create_child_session(
    db: &helix_core::db::Db,
    project_id: &str,
    captain_id: &str,
    title: &str,
) -> helix_core::models::Session {
    let s = service::create_session_with_worker_and_kind(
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
        .bind(&s.id)
        .execute(db)
        .await
        .unwrap();
    s
}

#[tokio::test]
async fn pending_wakeups_populate_workstream_summary_and_pick_earliest() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/helix".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let ws_multi = create_child_session(&db, &project.id, &captain.id, "Release v0.1.139").await;
    let ws_reason_fallback =
        create_child_session(&db, &project.id, &captain.id, "Deploy staging").await;
    let ws_no_wakeup = create_child_session(&db, &project.id, &captain.id, "Clean refactor").await;

    let now = Utc::now();
    let later_fire = now + ChronoDuration::seconds(300);
    let earlier_fire = now + ChronoDuration::seconds(42);
    let due_fire = now - ChronoDuration::seconds(5);

    // Later pending wakeup inserted first, earlier inserted second -> earliest must win.
    schedule_captain_wakeup_at(
        &db,
        &ws_multi.id,
        now,
        later_fire,
        "Follow-up release verification".to_string(),
        Some("release-followup".to_string()),
        None,
        Some(1),
    )
    .await
    .unwrap();

    schedule_captain_wakeup_at(
        &db,
        &ws_multi.id,
        now,
        earlier_fire,
        "Watch GitHub Actions release build".to_string(),
        Some("release-v0-1-139".to_string()),
        Some(30),
        Some(1),
    )
    .await
    .unwrap();

    // Cancelled wakeup must be excluded.
    let cancelled = schedule_captain_wakeup_at(
        &db,
        &ws_multi.id,
        now,
        now + ChronoDuration::seconds(10),
        "Cancelled earlier check".to_string(),
        Some("cancelled-check".to_string()),
        None,
        Some(1),
    )
    .await
    .unwrap();
    cancel_captain_wakeup_by_id(&db, &cancelled.id)
        .await
        .unwrap();

    // Fired wakeup must be excluded.
    schedule_captain_wakeup_at(
        &db,
        &ws_multi.id,
        now - ChronoDuration::seconds(30),
        due_fire,
        "Already fired check".to_string(),
        Some("already-fired".to_string()),
        None,
        Some(1),
    )
    .await
    .unwrap();
    let claimed = claim_due_captain_wakeups(&db, now).await.unwrap();
    assert_eq!(claimed.len(), 1);

    // Pending wakeup without dedupe_key should fall back to short reason label.
    let fallback_fire = now + ChronoDuration::seconds(90);
    schedule_captain_wakeup_at(
        &db,
        &ws_reason_fallback.id,
        now,
        fallback_fire,
        "Wait for staging deploy to finish\nSecond line ignored".to_string(),
        None,
        None,
        Some(1),
    )
    .await
    .unwrap();

    // Workstream with only a cancelled wakeup should have None for wakeup fields.
    let ws_no_wakeup_cancelled = schedule_captain_wakeup_at(
        &db,
        &ws_no_wakeup.id,
        now,
        now + ChronoDuration::seconds(60),
        "Cancelled check".to_string(),
        Some("cancelled-only".to_string()),
        None,
        Some(1),
    )
    .await
    .unwrap();
    cancel_captain_wakeup_by_id(&db, &ws_no_wakeup_cancelled.id)
        .await
        .unwrap();

    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();

    let multi = workstreams
        .iter()
        .find(|w| w.session_id == ws_multi.id)
        .expect("ws_multi summary");
    assert_eq!(multi.active_wakeup_count, Some(2));
    assert_eq!(multi.next_wakeup_at, Some(earlier_fire.to_rfc3339()));
    assert_eq!(
        multi.next_wakeup_label.as_deref(),
        Some("release-v0-1-139")
    );

    let multi_json: Value = serde_json::to_value(multi).unwrap();
    assert_eq!(multi_json["activeWakeupCount"], 2);
    assert_eq!(multi_json["nextWakeupAt"], earlier_fire.to_rfc3339());
    assert_eq!(multi_json["nextWakeupLabel"], "release-v0-1-139");

    let fallback = workstreams
        .iter()
        .find(|w| w.session_id == ws_reason_fallback.id)
        .expect("ws_reason_fallback summary");
    assert_eq!(fallback.active_wakeup_count, Some(1));
    assert_eq!(fallback.next_wakeup_at, Some(fallback_fire.to_rfc3339()));
    assert_eq!(
        fallback.next_wakeup_label.as_deref(),
        Some("Wait for staging deploy to finish")
    );

    let none_ws = workstreams
        .iter()
        .find(|w| w.session_id == ws_no_wakeup.id)
        .expect("ws_no_wakeup summary");
    assert_eq!(none_ws.active_wakeup_count, None);
    assert_eq!(none_ws.next_wakeup_at, None);
    assert_eq!(none_ws.next_wakeup_label, None);

    let none_json: Value = serde_json::to_value(none_ws).unwrap();
    assert!(none_json.get("activeWakeupCount").is_none());
    assert!(none_json.get("nextWakeupAt").is_none());
    assert!(none_json.get("nextWakeupLabel").is_none());
}

#[tokio::test]
async fn merged_and_idle_workstreams_with_pending_wakeup_stay_active_and_not_archived() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/helix".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let ws_merged_watching =
        create_child_session(&db, &project.id, &captain.id, "Release v0.1.139").await;
    let ws_merged_done =
        create_child_session(&db, &project.id, &captain.id, "Merged without wakeup").await;
    let ws_idle_watching =
        create_child_session(&db, &project.id, &captain.id, "Idle waiting on timer").await;

    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_merged_watching.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_merged_done.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    let now = Utc::now();
    // Simulate a previously dismissed session that arms a wakeup -> must un-archive.
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ?")
        .bind(now)
        .bind(&ws_merged_watching.id)
        .execute(&db)
        .await
        .unwrap();

    let release_wakeup = schedule_captain_wakeup_at(
        &db,
        &ws_merged_watching.id,
        now,
        now + ChronoDuration::seconds(45),
        "Watch release workflow".to_string(),
        Some("release-v0-1-139-ci".to_string()),
        Some(30),
        Some(1),
    )
    .await
    .unwrap();

    schedule_captain_wakeup_at(
        &db,
        &ws_idle_watching.id,
        now,
        now + ChronoDuration::seconds(120),
        "Check external job".to_string(),
        Some("external-job".to_string()),
        None,
        Some(1),
    )
    .await
    .unwrap();

    // Clear completed must archive ws_merged_done, but leave watching workstreams active.
    let cleared = clear_completed_captain_workstreams(&db, &acp, None, &captain.id)
        .await
        .unwrap();
    assert_eq!(cleared, vec![ws_merged_done.id.clone()]);

    let list = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let merged_watching = list
        .iter()
        .find(|w| w.session_id == ws_merged_watching.id)
        .expect("merged watching workstream");
    assert_eq!(merged_watching.state, CaptainWorkstreamState::Merged);
    assert_eq!(merged_watching.dismissed_at, None);
    assert_eq!(merged_watching.active_wakeup_count, Some(1));

    let idle_watching = list
        .iter()
        .find(|w| w.session_id == ws_idle_watching.id)
        .expect("idle watching workstream");
    assert_eq!(idle_watching.state, CaptainWorkstreamState::Idle);
    assert_eq!(idle_watching.dismissed_at, None);
    assert_eq!(idle_watching.active_wakeup_count, Some(1));

    let merged_done = list
        .iter()
        .find(|w| w.session_id == ws_merged_done.id)
        .expect("merged done workstream");
    assert!(merged_done.dismissed_at.is_some());

    // Even if workstream_dismissed_at is set in DB while a wakeup is pending,
    // derive_workstreams_for_sessions and list_all_workstreams(include_dismissed=false)
    // must keep it surfaced as active (not archived).
    sqlx::query("UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ?")
        .bind(now)
        .bind(&ws_idle_watching.id)
        .execute(&db)
        .await
        .unwrap();

    let all_active = list_all_workstreams(&db, &acp, Some(&project.id), false)
        .await
        .unwrap();
    let surfaced_idle = all_active
        .iter()
        .find(|w| w.session_id == ws_idle_watching.id)
        .expect("idle watching workstream must stay surfaced");
    assert_eq!(surfaced_idle.dismissed_at, None);
    assert_eq!(surfaced_idle.active_wakeup_count, Some(1));

    // Once the release wakeup is cancelled, it clears wakeup metadata and becomes clearable.
    cancel_captain_wakeup_by_id(&db, &release_wakeup.id)
        .await
        .unwrap();
    let after_cancel = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let post_release = after_cancel
        .iter()
        .find(|w| w.session_id == ws_merged_watching.id)
        .unwrap();
    assert_eq!(post_release.active_wakeup_count, None);

    let cleared_after = clear_completed_captain_workstreams(&db, &acp, None, &captain.id)
        .await
        .unwrap();
    assert_eq!(cleared_after, vec![ws_merged_watching.id.clone()]);
}
