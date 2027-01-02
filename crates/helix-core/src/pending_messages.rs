use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex as StdMutex;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::service::PromptAttachment;

/// Event name emitted over `EventSink` whenever a session's pending queue changes
/// or a queued message is dispatched by the backend auto-drain loop.
pub const PENDING_MESSAGES_UPDATED_EVENT: &str = "pending-messages-updated";

fn serde_is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMessage {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persisted_user_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_text: Option<String>,
    #[serde(default)]
    pub attachments: Vec<PromptAttachment>,
    #[serde(default)]
    pub quoted_snippets: Vec<String>,
    #[serde(default)]
    pub browser_comments: Vec<Value>,
    #[serde(default)]
    pub diff_comments: Vec<Value>,
    /// Internal prompts (e.g. Captain thin-router guard reminders) are dispatched
    /// to the session without being persisted as visible user messages or shown in
    /// the pending-message UI.
    #[serde(default, skip_serializing_if = "serde_is_false")]
    pub internal: bool,
    /// The visible user message was already persisted before enqueueing (e.g. the
    /// app_send_prompt interrupt path). The drain loop skips duplicate persistence.
    #[serde(default, skip_serializing_if = "serde_is_false")]
    pub already_persisted: bool,
    pub created_at: i64,
}

impl PendingMessage {
    pub fn effective_persisted_user_content(&self) -> String {
        self.persisted_user_content
            .clone()
            .unwrap_or_else(|| self.text.clone())
    }

    pub fn effective_prompt_text(&self) -> String {
        self.prompt_text
            .clone()
            .or_else(|| self.persisted_user_content.clone())
            .unwrap_or_else(|| self.text.clone())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMessageInput {
    pub text: String,
    #[serde(default)]
    pub persisted_user_content: Option<String>,
    #[serde(default)]
    pub prompt_text: Option<String>,
    #[serde(default)]
    pub attachments: Vec<PromptAttachment>,
    #[serde(default)]
    pub quoted_snippets: Vec<String>,
    #[serde(default)]
    pub browser_comments: Vec<Value>,
    #[serde(default)]
    pub diff_comments: Vec<Value>,
    #[serde(default)]
    pub internal: bool,
    #[serde(default)]
    pub already_persisted: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingQueueState {
    #[serde(default)]
    pub items: Vec<PendingMessage>,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub priority_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMessagesUpdatedEvent {
    pub session_id: String,
    pub items: Vec<PendingMessage>,
    pub paused: bool,
    pub priority_id: Option<String>,
    #[serde(default)]
    pub dispatched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatched_message_id: Option<String>,
}

impl PendingMessagesUpdatedEvent {
    pub fn from_state(
        session_id: String,
        mut state: PendingQueueState,
        dispatched: bool,
        dispatched_message_id: Option<String>,
    ) -> Self {
        state.items.retain(|item| !item.internal);
        let priority_id = state
            .priority_id
            .filter(|pid| state.items.iter().any(|item| &item.id == pid));
        Self {
            session_id,
            items: state.items,
            paused: state.paused,
            priority_id,
            dispatched,
            dispatched_message_id,
        }
    }
}

#[derive(Debug, Default)]
struct PendingStoreInner {
    queues: HashMap<String, PendingQueueState>,
    dispatching: HashSet<String>,
}

/// Thread-safe, per-session pending message queue store attached to `AcpSessionManager`.
///
/// Both the per-session queues and the `dispatching` set live under the same mutex so
/// checking/claiming background auto-drain vs. enqueuing new items is completely atomic.
#[derive(Debug, Default)]
pub struct PendingMessageStore {
    inner: StdMutex<PendingStoreInner>,
    next_id: AtomicU64,
}

impl PendingMessageStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn create_id(&self, now_ms: i64) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        format!("pending-{}-{}", now_ms, seq)
    }

    fn cleanup_if_empty(queues: &mut HashMap<String, PendingQueueState>, session_id: &str) {
        let should_remove = queues
            .get(session_id)
            .map(|q| q.items.is_empty() && !q.paused && q.priority_id.is_none())
            .unwrap_or(false);
        if should_remove {
            queues.remove(session_id);
        }
    }

    pub fn get(&self, session_id: &str) -> PendingQueueState {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.queues.get(session_id).cloned())
            .unwrap_or_default()
    }

    pub fn is_dispatching(&self, session_id: &str) -> bool {
        self.inner
            .lock()
            .map(|g| g.dispatching.contains(session_id))
            .unwrap_or(false)
    }

    pub fn release_dispatching(&self, session_id: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.dispatching.remove(session_id);
        }
    }

    pub fn has_priority(&self, session_id: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| {
                g.queues.get(session_id).map(|q| {
                    q.priority_id
                        .as_deref()
                        .map(|pid| q.items.iter().any(|item| item.id == pid))
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    }

    pub fn has_priority_id(&self, session_id: &str, message_id: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| {
                g.queues.get(session_id).map(|q| {
                    q.priority_id.as_deref() == Some(message_id)
                        && q.items.iter().any(|item| item.id == message_id)
                })
            })
            .unwrap_or(false)
    }

    pub fn has_pending_unpaused_or_priority(&self, session_id: &str) -> bool {
        self.inner
            .lock()
            .map(|g| {
                if g.dispatching.contains(session_id) {
                    return true;
                }
                g.queues
                    .get(session_id)
                    .map(|q| {
                        let has_priority = q
                            .priority_id
                            .as_deref()
                            .map(|pid| q.items.iter().any(|item| item.id == pid))
                            .unwrap_or(false);
                        has_priority || (!q.paused && !q.items.is_empty())
                    })
                    .unwrap_or(false)
            })
            .unwrap_or(false)
    }

    pub fn clear_priority_if_matches(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> (bool, PendingQueueState) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        let Some(entry) = guard.queues.get_mut(session_id) else {
            return (false, PendingQueueState::default());
        };
        if entry.priority_id.as_deref() != Some(message_id) {
            return (false, entry.clone());
        }
        entry.priority_id = None;
        let snapshot = entry.clone();
        Self::cleanup_if_empty(&mut guard.queues, session_id);
        (true, snapshot)
    }

    pub fn enqueue(
        &self,
        session_id: &str,
        input: PendingMessageInput,
    ) -> (PendingMessage, PendingQueueState) {
        let now_ms = Utc::now().timestamp_millis();
        let message = PendingMessage {
            id: self.create_id(now_ms),
            text: input.text,
            persisted_user_content: input.persisted_user_content,
            prompt_text: input.prompt_text,
            attachments: input.attachments,
            quoted_snippets: input.quoted_snippets,
            browser_comments: input.browser_comments,
            diff_comments: input.diff_comments,
            internal: input.internal,
            already_persisted: input.already_persisted,
            created_at: now_ms,
        };
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        let entry = guard.queues.entry(session_id.to_string()).or_default();
        entry.items.push(message.clone());
        let snapshot = entry.clone();
        (message, snapshot)
    }

    pub fn remove(&self, session_id: &str, message_id: &str) -> (bool, PendingQueueState) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        let Some(entry) = guard.queues.get_mut(session_id) else {
            return (false, PendingQueueState::default());
        };
        let before = entry.items.len();
        entry.items.retain(|item| item.id != message_id);
        if entry.items.len() == before {
            return (false, entry.clone());
        }
        if entry.priority_id.as_deref() == Some(message_id) {
            entry.priority_id = None;
        }
        if entry.items.is_empty() {
            entry.paused = false;
        }
        let snapshot = entry.clone();
        Self::cleanup_if_empty(&mut guard.queues, session_id);
        (true, snapshot)
    }

    pub fn set_paused(&self, session_id: &str, paused: bool) -> (bool, PendingQueueState) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        let current = guard.queues.get(session_id).cloned().unwrap_or_default();
        if current.items.is_empty() && !paused && current.priority_id.is_none() {
            return (false, current);
        }
        let next_paused = if current.items.is_empty() {
            false
        } else {
            paused
        };
        let next_priority_id = if next_paused {
            None
        } else {
            current.priority_id.clone()
        };
        if current.paused == next_paused && current.priority_id == next_priority_id {
            return (false, current);
        }
        let entry = guard.queues.entry(session_id.to_string()).or_default();
        entry.paused = next_paused;
        entry.priority_id = next_priority_id;
        let snapshot = entry.clone();
        Self::cleanup_if_empty(&mut guard.queues, session_id);
        (true, snapshot)
    }

    pub fn set_priority(
        &self,
        session_id: &str,
        message_id: Option<&str>,
    ) -> (bool, PendingQueueState) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        let current = guard.queues.get(session_id).cloned().unwrap_or_default();
        if let Some(target_id) = message_id {
            if !current.items.iter().any(|item| item.id == target_id) {
                return (false, current);
            }
        }
        let entry = guard.queues.entry(session_id.to_string()).or_default();
        if message_id.is_some() {
            entry.paused = false;
        }
        entry.priority_id = message_id.map(str::to_string);
        let snapshot = entry.clone();
        Self::cleanup_if_empty(&mut guard.queues, session_id);
        (true, snapshot)
    }

    /// Atomically checks if `session_id` is not already dispatching and dequeues the next
    /// eligible message (priority first, or FIFO if `allow_auto_drain && !paused`).
    ///
    /// If a message is dequeued, `session_id` is marked as `dispatching` so no concurrent
    /// caller can start a duplicate drain loop.
    pub fn try_claim_dispatch_next(
        &self,
        session_id: &str,
        allow_auto_drain: bool,
    ) -> (Option<PendingMessage>, PendingQueueState, bool) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        if guard.dispatching.contains(session_id) {
            let state = guard.queues.get(session_id).cloned().unwrap_or_default();
            return (None, state, false);
        }
        let (msg, state, changed) =
            Self::dequeue_next_locked(&mut guard.queues, session_id, allow_auto_drain);
        if msg.is_some() {
            guard.dispatching.insert(session_id.to_string());
        }
        (msg, state, changed)
    }

    /// Atomically checks if `session_id` is not already dispatching and dequeues a specific
    /// message by ID (used by `send_pending_message_now` on an idle session).
    pub fn try_claim_dispatch_by_id(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> (Option<PendingMessage>, PendingQueueState) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        if guard.dispatching.contains(session_id) {
            let state = guard.queues.get(session_id).cloned().unwrap_or_default();
            return (None, state);
        }
        let Some(entry) = guard.queues.get_mut(session_id) else {
            return (None, PendingQueueState::default());
        };
        let Some(pos) = entry.items.iter().position(|item| item.id == message_id) else {
            return (None, entry.clone());
        };
        let msg = entry.items.remove(pos);
        entry.paused = false;
        if entry.priority_id.as_deref() == Some(message_id) {
            entry.priority_id = None;
        }
        let snapshot = entry.clone();
        Self::cleanup_if_empty(&mut guard.queues, session_id);
        guard.dispatching.insert(session_id.to_string());
        (Some(msg), snapshot)
    }

    /// Called after a turn completes (either from `send_prompt` or at the end of an iteration
    /// of the background drain loop).
    ///
    /// - If `from_drain_loop` is `false` and another drain loop is already `dispatching`,
    ///   returns `(None, state, false)` without mutating anything.
    /// - If `turn_succeeded` is `true`, dequeues priority or FIFO (unless paused).
    /// - If `turn_succeeded` is `false` (error or cancel):
    ///   - If `priority_id` is set, dequeues that priority item.
    ///   - Otherwise, if items remain in the queue, sets `paused = true`.
    /// - If a next item is dequeued, ensures `session_id` is in `dispatching`.
    /// - If no next item is dequeued and `from_drain_loop` is `true`, removes `session_id`
    ///   from `dispatching` atomically under the same lock.
    pub fn post_turn_transition(
        &self,
        session_id: &str,
        turn_succeeded: bool,
        from_drain_loop: bool,
    ) -> (Option<PendingMessage>, PendingQueueState, bool) {
        let mut guard = self.inner.lock().expect("pending_messages mutex poisoned");
        if !from_drain_loop && guard.dispatching.contains(session_id) {
            let state = guard.queues.get(session_id).cloned().unwrap_or_default();
            return (None, state, false);
        }

        let (msg, mut state, mut changed) =
            Self::dequeue_next_locked(&mut guard.queues, session_id, turn_succeeded);

        if msg.is_some() {
            guard.dispatching.insert(session_id.to_string());
            return (msg, state, changed);
        }

        // No item to dispatch right now. If the turn failed/cancelled and items remain,
        // pause the queue so they aren't auto-drained unexpectedly.
        if !turn_succeeded && !state.items.is_empty() && !state.paused {
            if let Some(entry) = guard.queues.get_mut(session_id) {
                entry.paused = true;
                entry.priority_id = None;
                state = entry.clone();
                changed = true;
            }
        }

        if from_drain_loop {
            guard.dispatching.remove(session_id);
        }

        (None, state, changed)
    }

    pub fn clear_session(&self, session_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.queues.remove(session_id);
            guard.dispatching.remove(session_id);
        }
    }

    fn dequeue_next_locked(
        queues: &mut HashMap<String, PendingQueueState>,
        session_id: &str,
        allow_auto_drain: bool,
    ) -> (Option<PendingMessage>, PendingQueueState, bool) {
        let Some(entry) = queues.get_mut(session_id) else {
            return (None, PendingQueueState::default(), false);
        };

        if entry.items.is_empty() {
            let had_flags = entry.paused || entry.priority_id.is_some();
            entry.paused = false;
            entry.priority_id = None;
            Self::cleanup_if_empty(queues, session_id);
            return (None, PendingQueueState::default(), had_flags);
        }

        let mut changed = false;

        if let Some(priority_id) = entry.priority_id.clone() {
            if let Some(pos) = entry.items.iter().position(|item| item.id == priority_id) {
                let target = entry.items.remove(pos);
                entry.paused = false;
                entry.priority_id = None;
                let snapshot = entry.clone();
                Self::cleanup_if_empty(queues, session_id);
                return (Some(target), snapshot, true);
            }
            // Stale priority_id (item was removed); clear and fall through.
            entry.priority_id = None;
            changed = true;
        }

        if !allow_auto_drain || entry.paused || entry.items.is_empty() {
            let snapshot = entry.clone();
            Self::cleanup_if_empty(queues, session_id);
            return (None, snapshot, changed);
        }

        let first = entry.items.remove(0);
        entry.paused = false;
        entry.priority_id = None;
        let snapshot = entry.clone();
        Self::cleanup_if_empty(queues, session_id);
        (Some(first), snapshot, true)
    }
}
