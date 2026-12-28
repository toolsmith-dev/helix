use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::models::REMOTE_SYNC_MODE_EXISTING_PATH;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry};
use helix_core::worker::remote_session::RemoteCancelReplyTx;
use helix_core::worker::CreateSessionWorkerOptions;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use sqlx::query;
use tokio::sync::mpsc;

#[tokio::test]
async fn cancel_prompt_forwards_to_registered_remote_handle_and_propagates_error() {
    let acp = AcpSessionManager::default();
    let session_id = "remote-sess-test-1".to_string();
    let (cancel_tx, mut cancel_rx) = mpsc::unbounded_channel::<RemoteCancelReplyTx>();
    acp.remote_session_cancels
        .lock()
        .await
        .insert(session_id.clone(), cancel_tx);

    let handler = tokio::spawn(async move {
        // First Stop click: simulate peer cancel RPC failure
        let reply1 = cancel_rx.recv().await.expect("first cancel request");
        let _ = reply1.send(Err(
            "Failed to cancel remote turn on worker 'Linux': HTTP 500".to_string(),
        ));

        // Second Stop click: simulate peer cancel RPC success
        let reply2 = cancel_rx.recv().await.expect("second cancel request");
        let _ = reply2.send(Ok(()));
    });

    // First Stop click must propagate the error rather than returning silent Ok(())
    let first_err = service::cancel_prompt(None, &acp, session_id.clone())
        .await
        .expect_err("first cancel_prompt must surface remote failure");
    assert!(
        first_err.contains("HTTP 500"),
        "expected remote failure detail, got: {}",
        first_err
    );

    // Second Stop click must be forwarded again (not stuck after first cancel)
    service::cancel_prompt(None, &acp, session_id)
        .await
        .expect("second cancel_prompt should succeed");

    handler.await.unwrap();
}

#[tokio::test]
async fn cancel_prompt_pre_loop_buffered_cancel_fires_immediately_when_receiver_polled() {
    let acp = Arc::new(AcpSessionManager::default());
    let session_id = "remote-sess-preloop".to_string();
    let (cancel_tx, mut cancel_rx) = mpsc::unbounded_channel::<RemoteCancelReplyTx>();
    acp.remote_session_cancels
        .lock()
        .await
        .insert(session_id.clone(), cancel_tx);

    // Trigger cancel_prompt BEFORE any receiver loop starts polling cancel_rx
    let acp_clone = Arc::clone(&acp);
    let sid_clone = session_id.clone();
    let cancel_task =
        tokio::spawn(async move { service::cancel_prompt(None, &acp_clone, sid_clone).await });

    // Give cancel_task a moment to enqueue its reply_tx into the unbounded channel
    tokio::time::sleep(Duration::from_millis(25)).await;

    // Now simulate entering the turn's select! loop: buffered cancel must be immediately ready
    let reply_tx = tokio::time::timeout(Duration::from_secs(1), cancel_rx.recv())
        .await
        .expect("buffered pre-loop cancel should be immediately ready")
        .expect("channel should still be open");
    let _ = reply_tx.send(Ok(()));

    cancel_task
        .await
        .unwrap()
        .expect("pre-loop cancel_prompt should complete cleanly");
}

#[tokio::test]
async fn cancel_prompt_returns_error_when_active_turn_has_no_cancel_handle() {
    let acp = AcpSessionManager::default();
    let session_id = "orphan-active-turn-sess".to_string();

    acp.active_turns.lock().unwrap().insert(
        session_id.clone(),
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

    let err = service::cancel_prompt(None, &acp, session_id.clone())
        .await
        .expect_err("active turn without cancel handle must not silently succeed");
    assert!(
        err.contains("no active local or remote cancel handle"),
        "unexpected error: {}",
        err
    );

    // Once active turn clears, cancel_prompt is idempotent and returns Ok(())
    acp.active_turns.lock().unwrap().remove(&session_id);
    service::cancel_prompt(None, &acp, session_id)
        .await
        .expect("idle session cancel_prompt should return Ok(())");
}

#[tokio::test]
async fn cancel_prompt_for_session_forwards_directly_via_db_and_propagates_unreachable_error() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    // Reserve an unused localhost port so the peer URL fails fast with connection refused
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = listener.local_addr().unwrap().port();
    drop(listener);

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Unreachable Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}", dead_port),
            auth_token: Some("tok-dead".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        None,
        "Observed Remote Session".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/srv/app".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    query("UPDATE sessions SET remote_session_id = ? WHERE id = ?")
        .bind("remote-live-sid-999")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // Not in local `acp.sessions` and not in `acp.remote_session_cancels`,
    // so `cancel_prompt_for_session` must fall back to DB-backed direct remote cancel
    // and propagate the peer error rather than returning silent Ok(()).
    let err = service::cancel_prompt_for_session(None, Some(&db), &acp, session.id)
        .await
        .expect_err("unreachable remote peer must return error");
    assert!(
        err.contains("Unreachable Worker") || err.contains("Failed to reach worker"),
        "unexpected error: {}",
        err
    );
}
