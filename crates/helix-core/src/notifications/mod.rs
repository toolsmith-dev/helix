pub mod mcp;

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as, query_scalar};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::models::Session;
use crate::service::AcpSessionManager;

pub const NOTIFICATION_KIND_NOTIFY_USER: &str = "notify_user";
pub const NOTIFICATION_KIND_CAPTAIN_MILESTONE: &str = "captain_milestone";
pub const NOTIFICATION_KIND_COMPLETION: &str = "completion";
pub const NOTIFICATION_KIND_ERROR: &str = "error";
pub const NOTIFICATION_KIND_WEBHOOK_FAILURE: &str = "webhook_failure";
pub const NOTIFICATION_KIND_SNOOZE_WAKE: &str = "snooze_wake";

pub const NOTIFICATION_URGENCY_INFO: &str = "info";
pub const NOTIFICATION_URGENCY_ACTION_NEEDED: &str = "action_needed";

pub const EVENT_NOTIFICATION_CREATED: &str = "notification:created";
pub const EVENT_NOTIFICATION_UPDATED: &str = "notification:updated";
pub const EVENT_INBOX_UPDATED: &str = "inbox:updated";
pub const EVENT_SESSION_SNOOZE_UPDATED: &str = "session:snooze_updated";

pub const SNOOZE_WAKE_POLL_INTERVAL_SECS: u64 = 15;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub kind: String,
    pub urgency: String,
    pub title: String,
    pub body: String,
    pub action_payload_json: Option<String>,
    pub read_at: Option<DateTime<Utc>>,
    pub dismissed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNotificationInput {
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub kind: Option<String>,
    pub urgency: Option<String>,
    pub title: String,
    pub body: Option<String>,
    pub action_payload_json: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListNotificationsFilter {
    pub unread_only: Option<bool>,
    pub include_dismissed: Option<bool>,
    pub include_snoozed: Option<bool>,
    pub urgency: Option<String>,
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub limit: Option<i64>,
}

pub fn normalize_notification_urgency(value: Option<&str>) -> Result<String, String> {
    match value.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(NOTIFICATION_URGENCY_INFO.to_string()),
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "info" => Ok(NOTIFICATION_URGENCY_INFO.to_string()),
            "action_needed" | "action-needed" => Ok(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            other => Err(format!(
                "Invalid notification urgency '{}'. Expected 'info' or 'action_needed'.",
                other
            )),
        },
    }
}

pub fn is_session_currently_snoozed(
    snoozed_until: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> bool {
    snoozed_until.map(|until| until > now).unwrap_or(false)
}

pub fn emit_inbox_updated(
    sink: Option<&Arc<dyn EventSink>>,
    reason: &str,
    project_id: Option<&str>,
    session_id: Option<&str>,
) {
    if let Some(s) = sink {
        s.emit(
            EVENT_INBOX_UPDATED,
            json!({
                "reason": reason,
                "projectId": project_id,
                "sessionId": session_id,
            }),
        );
    }
}

pub async fn create_notification(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    input: CreateNotificationInput,
) -> Result<Notification, String> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err("Notification title cannot be empty".to_string());
    }
    let body = input.body.unwrap_or_default().trim().to_string();
    let kind = input
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(NOTIFICATION_KIND_NOTIFY_USER)
        .to_string();
    let urgency = normalize_notification_urgency(input.urgency.as_deref())?;

    let session_id = input
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut project_id = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if project_id.is_none() {
        if let Some(ref sid) = session_id {
            if let Ok(Some(pid)) =
                query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
                    .bind(sid)
                    .fetch_optional(db)
                    .await
            {
                project_id = pid;
            }
        }
    }

    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO notifications
            (id, project_id, session_id, kind, urgency, title, body, action_payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&session_id)
    .bind(&kind)
    .bind(&urgency)
    .bind(&title)
    .bind(&body)
    .bind(&input.action_payload_json)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let notif = get_notification(db, &id).await?;

    if let Some(s) = sink {
        if let Ok(payload) = serde_json::to_value(&notif) {
            s.emit(EVENT_NOTIFICATION_CREATED, payload);
        }
    }
    emit_inbox_updated(
        sink,
        "notification_created",
        notif.project_id.as_deref(),
        notif.session_id.as_deref(),
    );

    Ok(notif)
}

pub async fn get_notification(db: &Db, id: &str) -> Result<Notification, String> {
    query_as::<_, Notification>("SELECT * FROM notifications WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Notification '{}' not found", id))
}

pub async fn list_notifications(
    db: &Db,
    filter: ListNotificationsFilter,
) -> Result<Vec<Notification>, String> {
    let include_dismissed = filter.include_dismissed.unwrap_or(false);
    let include_snoozed = filter.include_snoozed.unwrap_or(false);
    let unread_only = filter.unread_only.unwrap_or(false);
    let urgency_filter = match filter.urgency.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(normalize_notification_urgency(Some(raw))?),
        _ => None,
    };
    let project_id = filter
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let session_id = filter
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let limit = filter.limit.unwrap_or(100).clamp(1, 500);
    let now = Utc::now();

    let rows = query_as::<_, Notification>(
        "SELECT n.* FROM notifications n
         WHERE (? = 1 OR n.dismissed_at IS NULL)
           AND (? = 0 OR n.read_at IS NULL)
           AND (? IS NULL OR n.urgency = ?)
           AND (? IS NULL OR n.project_id = ?)
           AND (? IS NULL OR n.session_id = ?)
           AND (
               ? = 1
               OR n.session_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM sessions s
                   WHERE s.id = n.session_id
                     AND s.snoozed_until IS NOT NULL
                     AND s.snoozed_until > ?
               )
           )
           AND (
               ? IS NOT NULL
               OR n.project_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM projects p
                   WHERE p.id = n.project_id
                     AND p.lifecycle_status IN ('archived', 'paused')
               )
           )
         ORDER BY n.created_at DESC
         LIMIT ?",
    )
    .bind(if include_dismissed { 1i64 } else { 0i64 })
    .bind(if unread_only { 1i64 } else { 0i64 })
    .bind(&urgency_filter)
    .bind(&urgency_filter)
    .bind(&project_id)
    .bind(&project_id)
    .bind(&session_id)
    .bind(&session_id)
    .bind(if include_snoozed { 1i64 } else { 0i64 })
    .bind(now)
    .bind(&project_id)
    .bind(limit)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows)
}

pub async fn mark_notification_read(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<Notification, String> {
    let now = Utc::now();
    let res = query(
        "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ?",
    )
    .bind(now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Notification '{}' not found", id));
    }

    let notif = get_notification(db, id).await?;
    if notif.urgency != NOTIFICATION_URGENCY_ACTION_NEEDED {
        crate::activity::record_acted_captain_card_from_notification(db, sink, &notif).await;
    }
    if let Some(s) = sink {
        if let Ok(payload) = serde_json::to_value(&notif) {
            s.emit(EVENT_NOTIFICATION_UPDATED, payload);
        }
    }
    emit_inbox_updated(
        sink,
        "notification_read",
        notif.project_id.as_deref(),
        notif.session_id.as_deref(),
    );
    Ok(notif)
}

pub async fn mark_all_notifications_read(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: Option<&str>,
) -> Result<u64, String> {
    let now = Utc::now();
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let res = if let Some(project_id) = pid {
        query(
            "UPDATE notifications
             SET read_at = ?
             WHERE read_at IS NULL
               AND dismissed_at IS NULL
               AND project_id = ?
               AND (
                   session_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM sessions s
                       WHERE s.id = notifications.session_id
                         AND s.snoozed_until IS NOT NULL
                         AND s.snoozed_until > ?
                   )
               )",
        )
        .bind(now)
        .bind(project_id)
        .bind(now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query(
            "UPDATE notifications
             SET read_at = ?
             WHERE read_at IS NULL
               AND dismissed_at IS NULL
               AND (
                   session_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM sessions s
                       WHERE s.id = notifications.session_id
                         AND s.snoozed_until IS NOT NULL
                         AND s.snoozed_until > ?
                   )
               )
               AND (
                   project_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM projects p
                       WHERE p.id = notifications.project_id
                         AND p.lifecycle_status = 'archived'
                   )
               )",
        )
        .bind(now)
        .bind(now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    };

    let updated = res.rows_affected();
    if updated > 0 {
        emit_inbox_updated(sink, "notifications_all_read", pid, None);
    }
    Ok(updated)
}

pub async fn dismiss_notification(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<Notification, String> {
    let now = Utc::now();
    let res = query(
        "UPDATE notifications
         SET dismissed_at = COALESCE(dismissed_at, ?),
             read_at = COALESCE(read_at, ?)
         WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Notification '{}' not found", id));
    }

    let notif = get_notification(db, id).await?;
    crate::activity::record_acted_captain_card_from_notification(db, sink, &notif).await;
    if let Some(s) = sink {
        if let Ok(payload) = serde_json::to_value(&notif) {
            s.emit(EVENT_NOTIFICATION_UPDATED, payload);
        }
    }
    emit_inbox_updated(
        sink,
        "notification_dismissed",
        notif.project_id.as_deref(),
        notif.session_id.as_deref(),
    );
    if let (Some(acp), Some(pid)) = (acp_manager, notif.project_id.as_deref()) {
        crate::activity::emit_project_activity_updated(db, acp, sink, pid).await;
    }
    Ok(notif)
}

/// Dismisses all open `captain_milestone` `action_needed` notifications for a given
/// Captain session (for example, when the user replies in that Captain thread).
pub async fn dismiss_open_captain_milestone_notifications(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    captain_session_id: &str,
) -> Result<Vec<Notification>, String> {
    let open_ids: Vec<String> = query_scalar(
        "SELECT id FROM notifications
         WHERE session_id = ?
           AND kind = ?
           AND urgency = ?
           AND dismissed_at IS NULL",
    )
    .bind(captain_session_id)
    .bind(NOTIFICATION_KIND_CAPTAIN_MILESTONE)
    .bind(NOTIFICATION_URGENCY_ACTION_NEEDED)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    if open_ids.is_empty() {
        return Ok(Vec::new());
    }

    let now = Utc::now();
    query(
        "UPDATE notifications
         SET dismissed_at = COALESCE(dismissed_at, ?),
             read_at = COALESCE(read_at, ?)
         WHERE session_id = ?
           AND kind = ?
           AND urgency = ?
           AND dismissed_at IS NULL",
    )
    .bind(now)
    .bind(now)
    .bind(captain_session_id)
    .bind(NOTIFICATION_KIND_CAPTAIN_MILESTONE)
    .bind(NOTIFICATION_URGENCY_ACTION_NEEDED)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut updated = Vec::with_capacity(open_ids.len());
    let mut affected_projects = std::collections::HashSet::new();
    for id in open_ids {
        if let Ok(notif) = get_notification(db, &id).await {
            crate::activity::record_acted_captain_card_from_notification(db, sink, &notif).await;
            if let Some(ref pid) = notif.project_id {
                affected_projects.insert(pid.clone());
            }
            if let Some(s) = sink {
                if let Ok(payload) = serde_json::to_value(&notif) {
                    s.emit(EVENT_NOTIFICATION_UPDATED, payload);
                }
            }
            updated.push(notif);
        }
    }

    if !updated.is_empty() {
        let primary_project = updated.first().and_then(|n| n.project_id.as_deref());
        emit_inbox_updated(
            sink,
            "captain_milestone_resolved",
            primary_project,
            Some(captain_session_id),
        );
        if let Some(acp) = acp_manager {
            for pid in affected_projects {
                crate::activity::emit_project_activity_updated(db, acp, sink, &pid).await;
            }
        }
    }

    Ok(updated)
}

pub async fn dismiss_all_notifications(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: Option<&str>,
) -> Result<u64, String> {
    let now = Utc::now();
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let res = if let Some(project_id) = pid {
        query(
            "UPDATE notifications
             SET dismissed_at = ?, read_at = COALESCE(read_at, ?)
             WHERE dismissed_at IS NULL
               AND project_id = ?
               AND (
                   session_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM sessions s
                       WHERE s.id = notifications.session_id
                         AND s.snoozed_until IS NOT NULL
                         AND s.snoozed_until > ?
                   )
               )",
        )
        .bind(now)
        .bind(now)
        .bind(project_id)
        .bind(now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query(
            "UPDATE notifications
             SET dismissed_at = ?, read_at = COALESCE(read_at, ?)
             WHERE dismissed_at IS NULL
               AND (
                   session_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM sessions s
                       WHERE s.id = notifications.session_id
                         AND s.snoozed_until IS NOT NULL
                         AND s.snoozed_until > ?
                   )
               )
               AND (
                   project_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM projects p
                       WHERE p.id = notifications.project_id
                         AND p.lifecycle_status = 'archived'
                   )
               )",
        )
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    };

    let updated = res.rows_affected();
    if updated > 0 {
        emit_inbox_updated(sink, "notifications_all_dismissed", pid, None);
        if let Some(acp) = acp_manager {
            if let Some(project_id) = pid {
                crate::activity::emit_project_activity_updated(db, acp, sink, project_id).await;
            } else {
                crate::activity::emit_all_projects_activity_updated(db, acp, sink).await;
            }
        }
    }
    Ok(updated)
}

pub async fn snooze_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    snoozed_until: DateTime<Utc>,
) -> Result<Session, String> {
    let now = Utc::now();
    if snoozed_until <= now {
        return Err("Snooze timestamp must be in the future".to_string());
    }
    let res = query("UPDATE sessions SET snoozed_until = ? WHERE id = ?")
        .bind(snoozed_until)
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Session '{}' not found", session_id));
    }

    let session = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(s) = sink {
        s.emit(
            EVENT_SESSION_SNOOZE_UPDATED,
            json!({
                "sessionId": session.id,
                "projectId": session.project_id,
                "snoozedUntil": session.snoozed_until,
                "wakeReason": serde_json::Value::Null,
            }),
        );
    }
    emit_inbox_updated(
        sink,
        "session_snoozed",
        session.project_id.as_deref(),
        Some(&session.id),
    );
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }

    Ok(session)
}

pub async fn unsnooze_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
) -> Result<Session, String> {
    let res = query("UPDATE sessions SET snoozed_until = NULL WHERE id = ?")
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Session '{}' not found", session_id));
    }

    let session = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(s) = sink {
        s.emit(
            EVENT_SESSION_SNOOZE_UPDATED,
            json!({
                "sessionId": session.id,
                "projectId": session.project_id,
                "snoozedUntil": serde_json::Value::Null,
                "wakeReason": "manual",
            }),
        );
    }
    emit_inbox_updated(
        sink,
        "session_unsnoozed",
        session.project_id.as_deref(),
        Some(&session.id),
    );
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }

    Ok(session)
}

/// Immediately wakes a snoozed session (and its parent session, if any) when a
/// newly arriving blocking tool permission requires human attention.
pub async fn auto_wake_snoozed_session_on_permission(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    parent_session_id: Option<&str>,
) -> Result<bool, String> {
    auto_wake_snoozed_session_on_permission_with_activity(
        db,
        None,
        sink,
        session_id,
        parent_session_id,
    )
    .await
}

/// Variant of `auto_wake_snoozed_session_on_permission` that also emits
/// `project:activity_updated` when an `AcpSessionManager` is provided.
pub async fn auto_wake_snoozed_session_on_permission_with_activity(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    parent_session_id: Option<&str>,
) -> Result<bool, String> {
    let mut target_ids: Vec<String> = Vec::new();
    if !session_id.trim().is_empty() {
        target_ids.push(session_id.trim().to_string());
    }
    if let Some(parent_id) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        if !target_ids.iter().any(|id| id == parent_id) {
            target_ids.push(parent_id.to_string());
        }
    }

    let mut woke_any = false;
    let mut touched_projects: std::collections::HashSet<String> = std::collections::HashSet::new();
    let now = Utc::now();

    for sid in target_ids {
        let row: Option<(Option<String>, Option<DateTime<Utc>>, Option<String>)> = query_as(
            "SELECT project_id, snoozed_until, parent_session_id FROM sessions WHERE id = ?",
        )
        .bind(&sid)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

        if let Some((project_id, snoozed_until, db_parent_id)) = row {
            if is_session_currently_snoozed(snoozed_until, now) {
                query("UPDATE sessions SET snoozed_until = NULL WHERE id = ?")
                    .bind(&sid)
                    .execute(db)
                    .await
                    .map_err(|e| e.to_string())?;
                woke_any = true;
                if let Some(ref pid) = project_id {
                    touched_projects.insert(pid.clone());
                }
                if let Some(s) = sink {
                    s.emit(
                        EVENT_SESSION_SNOOZE_UPDATED,
                        json!({
                            "sessionId": sid,
                            "projectId": project_id,
                            "snoozedUntil": serde_json::Value::Null,
                            "wakeReason": "blocking_permission",
                        }),
                    );
                }
                emit_inbox_updated(
                    sink,
                    "session_auto_woken_permission",
                    project_id.as_deref(),
                    Some(&sid),
                );
            }

            // If this is a child/worker session with a DB parent_session_id that is snoozed, wake it too.
            if let Some(parent_sid) = db_parent_id {
                if parent_session_id.map(|p| p != parent_sid).unwrap_or(true) {
                    if let Ok(Some((parent_pid, parent_snooze))) =
                        query_as::<_, (Option<String>, Option<DateTime<Utc>>)>(
                            "SELECT project_id, snoozed_until FROM sessions WHERE id = ?",
                        )
                        .bind(&parent_sid)
                        .fetch_optional(db)
                        .await
                    {
                        if is_session_currently_snoozed(parent_snooze, now) {
                            let _ = query(
                                "UPDATE sessions SET snoozed_until = NULL WHERE id = ?",
                            )
                            .bind(&parent_sid)
                            .execute(db)
                            .await;
                            woke_any = true;
                            if let Some(ref pid) = parent_pid {
                                touched_projects.insert(pid.clone());
                            }
                            if let Some(s) = sink {
                                s.emit(
                                    EVENT_SESSION_SNOOZE_UPDATED,
                                    json!({
                                        "sessionId": parent_sid,
                                        "projectId": parent_pid,
                                        "snoozedUntil": serde_json::Value::Null,
                                        "wakeReason": "blocking_permission",
                                    }),
                                );
                            }
                            emit_inbox_updated(
                                sink,
                                "session_auto_woken_permission",
                                parent_pid.as_deref(),
                                Some(&parent_sid),
                            );
                        }
                    }
                }
            }
        }
    }

    if let Some(acp) = acp_manager {
        for pid in touched_projects {
            crate::activity::emit_project_activity_updated(db, acp, sink, &pid).await;
        }
    }

    Ok(woke_any)
}

/// Checks for any sessions whose `snoozed_until <= now`, clears their snooze,
/// emits wake + activity + inbox events, and returns the woken sessions.
pub async fn process_due_snoozes_tick(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<Session>, String> {
    let now = Utc::now();
    let due_sessions = query_as::<_, Session>(
        "SELECT * FROM sessions WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?",
    )
    .bind(now)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    if due_sessions.is_empty() {
        return Ok(Vec::new());
    }

    let mut woken: Vec<Session> = Vec::with_capacity(due_sessions.len());
    let mut touched_projects: std::collections::HashSet<String> = std::collections::HashSet::new();

    for mut session in due_sessions {
        query("UPDATE sessions SET snoozed_until = NULL WHERE id = ?")
            .bind(&session.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        session.snoozed_until = None;

        if let Some(s) = sink {
            s.emit(
                EVENT_SESSION_SNOOZE_UPDATED,
                json!({
                    "sessionId": session.id,
                    "projectId": session.project_id,
                    "snoozedUntil": serde_json::Value::Null,
                    "wakeReason": "timer_due",
                }),
            );
        }

        if let Some(ref pid) = session.project_id {
            touched_projects.insert(pid.clone());
        }
        woken.push(session);
    }

    emit_inbox_updated(sink, "snooze_timer_wake", None, None);
    for pid in touched_projects {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, &pid).await;
    }

    Ok(woken)
}

pub fn spawn_snooze_wake_watcher(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(SNOOZE_WAKE_POLL_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let _ = process_due_snoozes_tick(&db, &acp_manager, sink.as_ref()).await;
        }
    });
}
