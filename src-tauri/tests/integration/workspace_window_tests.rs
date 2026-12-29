use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use helix_acp_harness_lib::commands::{
    session_window_label, workspace_window_label, DetachedWindowLockRegistry,
};

#[test]
fn session_window_label_sanitizes_id_deterministically() {
    assert_eq!(
        session_window_label("sess-abc_123"),
        "session-sess-abc_123"
    );
    assert_eq!(
        session_window_label("teamwork:run/42"),
        "session-teamwork_run_42"
    );
}

#[test]
fn workspace_window_label_sanitizes_key() {
    assert_eq!(
        workspace_window_label("mission-control"),
        "workspace-mission-control"
    );
    assert_eq!(
        workspace_window_label("pr:p1/42"),
        "workspace-pr-p1-42"
    );
    assert_eq!(
        workspace_window_label("issue_123"),
        "workspace-issue_123"
    );
}

#[tokio::test]
async fn detached_window_lock_registry_serializes_same_label_and_allows_distinct_labels() {
    let registry = Arc::new(DetachedWindowLockRegistry::new());
    let active_in_critical_section = Arc::new(AtomicUsize::new(0));
    let max_concurrent = Arc::new(AtomicUsize::new(0));

    let label = session_window_label("teamwork-session-1");

    let mut handles = Vec::new();
    for _ in 0..4 {
        let reg = registry.clone();
        let lbl = label.clone();
        let active = active_in_critical_section.clone();
        let max_seen = max_concurrent.clone();
        handles.push(tokio::spawn(async move {
            let lock = reg.lock_for(&lbl);
            let _guard = lock.lock().await;
            let now_active = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_seen.fetch_max(now_active, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(15)).await;
            active.fetch_sub(1, Ordering::SeqCst);
        }));
    }

    for h in handles {
        h.await.expect("task should complete");
    }

    assert_eq!(
        max_concurrent.load(Ordering::SeqCst),
        1,
        "concurrent opens for the same window label must never overlap"
    );

    // Different labels should use independent locks (no deadlock when held simultaneously)
    let lock_a = registry.lock_for(&session_window_label("sess-a"));
    let lock_b = registry.lock_for(&session_window_label("sess-b"));
    let _guard_a = lock_a.lock().await;
    let guard_b = lock_b.try_lock();
    assert!(
        guard_b.is_ok(),
        "distinct window labels must not block each other"
    );
    drop(guard_b);
    drop(_guard_a);
    drop(lock_a);
    drop(lock_b);

    registry.prune_unused(&label);
}
