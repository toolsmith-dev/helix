use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration as StdDuration;

use chrono::{Duration, Utc};
use helix_core::attachments::{save_attachment, AttachmentStore};
use helix_core::db::{init_db_at, init_memory_db, sqlite_page_stats, Db};
use helix_core::secrets::SecretStore;
use helix_core::service::{
    persist_turn_file_changes, persist_turn_tool_calls, AcpSessionManager, ActiveTurnEntry,
    FileChangeEntry, PersistedToolCall,
};
use helix_core::storage::{
    cap_file_change_entries, cap_persisted_tool_call, execute_cleanup_with_grace,
    get_auto_retention_config, get_storage_stats, is_lockfile_or_generated_path,
    preview_cleanup_with_grace, prune_changes_payload_json, prune_tool_payload_json,
    run_auto_retention_if_due_with_options, truncate_utf8_bytes, update_auto_retention_config,
    AutoRetentionConfig, StorageCleanupOperation, StorageCleanupRequest,
    AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES, DEFAULT_RETENTION_DAYS,
    MAX_CHANGES_SNAPSHOT_BYTES, MAX_PERSISTED_TOOL_PAYLOAD_BYTES, MAX_SINGLE_FILE_DIFF_BYTES,
};
use sqlx::{query, query_as};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("helix-storage-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn test_manager(temp: &TempDir) -> AcpSessionManager {
    let secret_store = Arc::new(SecretStore::default());
    let mut mgr = AcpSessionManager::with_secret_store_and_data_dir(
        secret_store,
        temp.path().to_path_buf(),
    );
    mgr.attachment_store = Arc::new(AttachmentStore::from_data_dir(temp.path()));
    mgr
}

async fn insert_project(db: &Db, id: &str, name: &str) {
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO projects (id, name, description, instructions, created_at, updated_at)
         VALUES (?, ?, '', '', ?, ?)",
    )
    .bind(id)
    .bind(name)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
}

async fn insert_session(
    db: &Db,
    id: &str,
    project_id: &str,
    parent_session_id: Option<&str>,
    days_ago: i64,
) {
    let ts = (Utc::now() - Duration::days(days_ago)).to_rfc3339();
    query(
        "INSERT INTO sessions (id, project_id, title, parent_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(project_id)
    .bind(format!("Session {}", id))
    .bind(parent_session_id)
    .bind(&ts)
    .bind(&ts)
    .execute(db)
    .await
    .unwrap();
}

async fn insert_message(
    db: &Db,
    id: &str,
    session_id: &str,
    role: &str,
    content: &str,
    attachments_json: &str,
    days_ago: i64,
) {
    let ts = (Utc::now() - Duration::days(days_ago)).to_rfc3339();
    query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(attachments_json)
    .bind(&ts)
    .execute(db)
    .await
    .unwrap();
}

fn mark_active_turn(mgr: &AcpSessionManager, session_id: &str) {
    let entry = ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: 0,
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    };
    mgr.active_turns
        .lock()
        .unwrap()
        .insert(session_id.to_string(), entry);
}

// ---------------------------------------------------------------------------
// 1. UTF-8 Truncation & Preventive Size Caps
// ---------------------------------------------------------------------------

#[test]
fn truncate_utf8_bytes_never_splits_multibyte_chars() {
    let text = "🔥🚀日本語テストéàü".repeat(20);
    let suffix = "...[cut]";
    for limit in 0..80 {
        let out = truncate_utf8_bytes(&text, limit, suffix);
        assert!(out.len() <= limit, "limit={limit}, got len={}", out.len());
        assert!(std::str::from_utf8(out.as_bytes()).is_ok());
    }
    let unchanged = truncate_utf8_bytes("hello", 10, suffix);
    assert_eq!(unchanged, "hello");
}

#[test]
fn lockfile_and_generated_path_detection() {
    for p in [
        "Cargo.lock",
        "subdir/Cargo.lock",
        "package-lock.json",
        "web\\pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
        "poetry.lock",
        "Pipfile.lock",
        "composer.lock",
        "Gemfile.lock",
        "dist/bundle.min.js",
        "assets/app.min.css",
    ] {
        assert!(is_lockfile_or_generated_path(p), "expected lockfile/generated: {p}");
    }
    for p in ["src/main.rs", "package.json", "Cargo.toml", "src/app.js", "styles.css"] {
        assert!(!is_lockfile_or_generated_path(p), "did not expect lockfile: {p}");
    }
}

#[test]
fn cap_file_change_entries_skips_lockfiles_and_enforces_64k_and_256k_caps() {
    let huge_single_diff = format!("+{}", "漢".repeat(30_000)); // ~90 KB UTF-8
    assert!(huge_single_diff.len() > MAX_SINGLE_FILE_DIFF_BYTES);

    let mut entries = vec![
        FileChangeEntry {
            path: "Cargo.lock".to_string(),
            status: "modified".to_string(),
            added: 420,
            removed: 115,
            diff: "+lots of lockfile lines\n".repeat(500),
            pruned: None,
            diff_omitted_reason: None,
        },
        FileChangeEntry {
            path: "src/unicode.rs".to_string(),
            status: "modified".to_string(),
            added: 50,
            removed: 10,
            diff: huge_single_diff,
            pruned: None,
            diff_omitted_reason: None,
        },
    ];

    // Add 6 more files of ~55 KB each so total exceeds 256 KB.
    for i in 0..6 {
        entries.push(FileChangeEntry {
            path: format!("src/module_{}.rs", i),
            status: "added".to_string(),
            added: 100 + i,
            removed: 0,
            diff: format!("+{}\n", "x".repeat(55_000)),
            pruned: None,
            diff_omitted_reason: None,
        });
    }

    let capped = cap_file_change_entries(entries);
    assert_eq!(capped.len(), 8);

    // Lockfile diff omitted, metadata preserved.
    assert_eq!(capped[0].path, "Cargo.lock");
    assert_eq!(capped[0].added, 420);
    assert_eq!(capped[0].removed, 115);
    assert!(capped[0].diff.is_empty());
    assert_eq!(capped[0].diff_omitted_reason.as_deref(), Some("lockfile"));

    // Individual file diff capped at <= 64 KB, valid UTF-8.
    assert!(capped[1].diff.len() <= MAX_SINGLE_FILE_DIFF_BYTES);
    assert_eq!(capped[1].diff_omitted_reason.as_deref(), Some("truncated"));

    // Total serialized JSON <= 256 KB and all paths & +/- counts preserved.
    let serialized = serde_json::to_string(&capped).unwrap();
    assert!(
        serialized.len() <= MAX_CHANGES_SNAPSHOT_BYTES,
        "serialized len {} > {}",
        serialized.len(),
        MAX_CHANGES_SNAPSHOT_BYTES
    );
    for (idx, entry) in capped.iter().skip(2).enumerate() {
        assert_eq!(entry.path, format!("src/module_{}.rs", idx));
        assert_eq!(entry.added, 100 + idx);
    }
}

#[test]
fn cap_persisted_tool_call_enforces_32k_cap_utf8_safely() {
    let huge_output = "🚀output-line-日本語\n".repeat(4_000); // > 80 KB
    let tc = PersistedToolCall {
        tool_call_id: "tc-big".to_string(),
        title: "Run cargo test".to_string(),
        name: Some("run_command".to_string()),
        status: "completed".to_string(),
        kind: Some("execute".to_string()),
        command: Some("cargo test --workspace".to_string()),
        output: Some(huge_output),
        pruned: None,
    };

    let capped = cap_persisted_tool_call(&tc);
    let json = serde_json::to_string(&capped).unwrap();
    assert!(
        json.len() <= MAX_PERSISTED_TOOL_PAYLOAD_BYTES,
        "tool json len {} > {}",
        json.len(),
        MAX_PERSISTED_TOOL_PAYLOAD_BYTES
    );
    assert_eq!(capped.tool_call_id, "tc-big");
    assert_eq!(capped.title, "Run cargo test");
    assert_eq!(capped.status, "completed");
    assert!(capped.output.as_deref().unwrap_or("").contains("truncated"));
}

#[tokio::test]
async fn service_persist_helpers_apply_preventive_caps() {
    let db = init_memory_db().await.unwrap();
    insert_project(&db, "p1", "Proj").await;
    insert_session(&db, "s1", "p1", None, 0).await;

    let big_tc = PersistedToolCall {
        tool_call_id: "tc-1".to_string(),
        title: "Big tool".to_string(),
        name: Some("read_file".to_string()),
        status: "completed".to_string(),
        kind: Some("read".to_string()),
        command: None,
        output: Some("é".repeat(40_000)), // 80 KB
        pruned: None,
    };
    persist_turn_tool_calls(&db, "s1", &[big_tc]).await;

    let changes = vec![
        FileChangeEntry {
            path: "package-lock.json".to_string(),
            status: "modified".to_string(),
            added: 99,
            removed: 12,
            diff: "+lock".repeat(1000),
            pruned: None,
            diff_omitted_reason: None,
        },
        FileChangeEntry {
            path: "src/lib.rs".to_string(),
            status: "modified".to_string(),
            added: 5,
            removed: 2,
            diff: "+a".repeat(50_000),
            pruned: None,
            diff_omitted_reason: None,
        },
    ];
    persist_turn_file_changes(&db, "s1", changes).await;

    let (tool_content,): (String,) =
        query_as("SELECT content FROM messages WHERE session_id = 's1' AND role = 'tool'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(tool_content.len() <= MAX_PERSISTED_TOOL_PAYLOAD_BYTES);

    let (changes_content,): (String,) =
        query_as("SELECT content FROM messages WHERE session_id = 's1' AND role = 'changes'")
            .fetch_one(&db)
            .await
            .unwrap();
    let parsed: Vec<FileChangeEntry> = serde_json::from_str(&changes_content).unwrap();
    assert_eq!(parsed.len(), 2);
    assert!(parsed[0].diff.is_empty());
    assert_eq!(parsed[0].diff_omitted_reason.as_deref(), Some("lockfile"));
    assert!(parsed[1].diff.len() <= MAX_SINGLE_FILE_DIFF_BYTES);
    assert_eq!(parsed[1].diff_omitted_reason.as_deref(), Some("truncated"));
}

// ---------------------------------------------------------------------------
// 2. Payload Pruning Unit Behavior
// ---------------------------------------------------------------------------

#[test]
fn prune_tool_and_changes_payload_markers() {
    let tool_raw = serde_json::json!({
        "toolCallId": "tc-99",
        "title": "Read config",
        "name": "read_file",
        "kind": "read",
        "status": "completed",
        "locations": [{"path": "src/main.rs"}],
        "command": "cat src/main.rs",
        "output": "very large output payload...",
        "rawInput": {"path": "src/main.rs"},
        "rawOutput": {"text": "huge"},
        "content": [{"type": "text", "text": "huge"}]
    })
    .to_string();

    let pruned_tool = prune_tool_payload_json(&tool_raw).expect("should prune");
    let v: serde_json::Value = serde_json::from_str(&pruned_tool).unwrap();
    assert_eq!(v["pruned"], true);
    assert_eq!(v["toolCallId"], "tc-99");
    assert_eq!(v["title"], "Read config");
    assert_eq!(v["status"], "completed");
    assert!(v.get("locations").is_some());
    assert!(v.get("output").is_none());
    assert!(v.get("command").is_none());
    assert!(v.get("rawInput").is_none());
    assert!(v.get("rawOutput").is_none());
    assert!(v.get("content").is_none());
    // Idempotent second call returns None.
    assert!(prune_tool_payload_json(&pruned_tool).is_none());

    let changes_raw = serde_json::to_string(&vec![
        FileChangeEntry {
            path: "src/app.rs".to_string(),
            status: "modified".to_string(),
            added: 12,
            removed: 4,
            diff: "@@ -1,4 +1,12 @@\n+hello".to_string(),
            pruned: None,
            diff_omitted_reason: None,
        },
        FileChangeEntry {
            path: "Cargo.lock".to_string(),
            status: "modified".to_string(),
            added: 200,
            removed: 50,
            diff: String::new(),
            pruned: None,
            diff_omitted_reason: Some("lockfile".to_string()),
        },
    ])
    .unwrap();

    let pruned_changes = prune_changes_payload_json(&changes_raw).expect("should prune");
    let parsed: Vec<FileChangeEntry> = serde_json::from_str(&pruned_changes).unwrap();
    assert_eq!(parsed[0].path, "src/app.rs");
    assert_eq!(parsed[0].added, 12);
    assert_eq!(parsed[0].removed, 4);
    assert!(parsed[0].diff.is_empty());
    assert_eq!(parsed[0].pruned, Some(true));
    assert_eq!(parsed[0].diff_omitted_reason.as_deref(), Some("pruned"));
    assert_eq!(parsed[1].pruned, Some(true));
    assert_eq!(parsed[1].diff_omitted_reason.as_deref(), Some("lockfile"));
    // Idempotent second call returns None.
    assert!(prune_changes_payload_json(&pruned_changes).is_none());
}

// ---------------------------------------------------------------------------
// 3. StorageStats & All 5 Cleanup Operations (File-backed SQLite + Disk Blobs)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn storage_stats_and_all_five_cleanup_operations() {
    let temp = TempDir::new().unwrap();
    let db_path = temp.path().join("helix-test.db");
    let db = init_db_at(&db_path).await.unwrap();
    let mgr = test_manager(&temp);

    insert_project(&db, "p1", "Test Project").await;
    insert_session(&db, "s-old", "p1", None, 45).await;
    insert_session(&db, "s-recent", "p1", None, 2).await;
    insert_session(&db, "s-active-acp", "p1", None, 60).await;
    insert_session(&db, "s-active-tw", "p1", None, 60).await;
    insert_session(&db, "s-tw-worker", "p1", None, 60).await;
    insert_session(&db, "s-parent-with-active-child", "p1", None, 60).await;
    insert_session(
        &db,
        "s-active-child",
        "p1",
        Some("s-parent-with-active-child"),
        60,
    )
    .await;

    // Protect s-active-acp and s-active-child via active_turns.
    mark_active_turn(&mgr, "s-active-acp");
    mark_active_turn(&mgr, "s-active-child");

    // Protect s-active-tw and s-tw-worker via an active teamwork run.
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-1', 's-active-tw', 'goal', 'running', '{}', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, worker_session_id, status, created_at, updated_at)
         VALUES ('task-1', 'run-1', 'T1', 'Work', 's-tw-worker', 'running', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Insert messages across categories.
    let big_tool_json = serde_json::json!({
        "toolCallId": "tc-old",
        "title": "Read file",
        "name": "read_file",
        "status": "completed",
        "output": "A".repeat(12_000)
    })
    .to_string();
    let big_changes_json = serde_json::to_string(&vec![FileChangeEntry {
        path: "src/main.rs".to_string(),
        status: "modified".to_string(),
        added: 100,
        removed: 20,
        diff: "+line\n".repeat(3_000),
        pruned: None,
        diff_omitted_reason: None,
    }])
    .unwrap();

    insert_message(&db, "m-old-tool", "s-old", "tool", &big_tool_json, "[]", 45).await;
    insert_message(
        &db,
        "m-old-changes",
        "s-old",
        "changes",
        &big_changes_json,
        "[]",
        45,
    )
    .await;
    insert_message(
        &db,
        "m-old-chat",
        "s-old",
        "user",
        "Hello world",
        r#"[{"kind":"image","dataUrl":"data:image/png;base64,AAAA"}]"#,
        45,
    )
    .await;
    insert_message(
        &db,
        "m-old-plan",
        "s-old",
        "plan",
        r#"[{"content":"step 1","status":"done"}]"#,
        "[]",
        45,
    )
    .await;
    // Active session tool & diff messages (must be skipped!).
    insert_message(
        &db,
        "m-active-tool",
        "s-active-acp",
        "tool",
        &big_tool_json,
        "[]",
        60,
    )
    .await;
    insert_message(
        &db,
        "m-active-changes",
        "s-active-tw",
        "changes",
        &big_changes_json,
        "[]",
        60,
    )
    .await;
    // Recent session tool message (must not match older_than_days=30).
    insert_message(
        &db,
        "m-recent-tool",
        "s-recent",
        "tool",
        &big_tool_json,
        "[]",
        2,
    )
    .await;

    // Insert session_turn_metrics for s-old to verify cascade deletion.
    query(
        "INSERT INTO session_turn_metrics (id, session_id, steps, llm_ms, tool_ms, input_tokens, output_tokens, cached_read_tokens, total_tokens, created_at)
         VALUES ('met-1', 's-old', 1, 100, 50, 10, 20, 0, 30, ?)",
    )
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Save attachments: one on s-old (old), one on s-active-acp (old, protected), one orphaned.
    let att_old = save_attachment(
        &db,
        &mgr.attachment_store,
        Some("s-old"),
        Some("m-old-chat"),
        &vec![1u8; 4096],
        "text/plain",
        Some("old.txt"),
        None,
    )
    .await
    .unwrap();
    let att_active = save_attachment(
        &db,
        &mgr.attachment_store,
        Some("s-active-acp"),
        Some("m-active-tool"),
        &vec![2u8; 2048],
        "text/plain",
        Some("active.txt"),
        None,
    )
    .await
    .unwrap();
    let att_orphan = save_attachment(
        &db,
        &mgr.attachment_store,
        None,
        None,
        &vec![3u8; 1024],
        "text/plain",
        Some("orphan.txt"),
        None,
    )
    .await
    .unwrap();
    let old_ts = (Utc::now() - Duration::days(45)).to_rfc3339();
    for att_id in [&att_old.id, &att_active.id, &att_orphan.id] {
        query("UPDATE attachments SET created_at = ? WHERE id = ?")
            .bind(&old_ts)
            .bind(att_id)
            .execute(&db)
            .await
            .unwrap();
    }

    // --- Check StorageStats ---
    let stats = get_storage_stats(&db, &mgr).await.unwrap();
    assert!(stats.db_bytes > 0);
    assert_eq!(
        stats.total_db_bytes,
        stats.db_bytes + stats.wal_bytes + stats.shm_bytes
    );
    assert_eq!(stats.total_sessions, 7);
    assert_eq!(stats.total_messages, 7);
    assert_eq!(stats.breakdown.tool.row_count, 3);
    assert_eq!(stats.breakdown.changes.row_count, 2);
    assert_eq!(stats.breakdown.chat.row_count, 1);
    assert_eq!(stats.breakdown.other.row_count, 1);
    assert_eq!(stats.breakdown.inline_attachment_rows, 1);
    assert!(stats.breakdown.inline_attachments > 0);
    assert_eq!(stats.attachments.total_count, 3);
    assert_eq!(stats.attachments.total_blob_bytes, 4096 + 2048 + 1024);

    // --- Op 1: PruneToolPayloads (preview + execute) ---
    let req_tool = StorageCleanupRequest {
        operation: StorageCleanupOperation::PruneToolPayloads,
        older_than_days: Some(30),
        session_id: None,
        project_id: None,
    };
    let prev_tool = preview_cleanup_with_grace(&db, &mgr, &req_tool, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(prev_tool.affected_messages, 1);
    assert_eq!(prev_tool.skipped_active_sessions, 1);
    assert!(prev_tool.estimated_reclaimable_bytes > 10_000);

    let res_tool = execute_cleanup_with_grace(&db, &mgr, &req_tool, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(res_tool.affected_messages, 1);
    assert_eq!(res_tool.skipped_active_sessions, 1);
    assert!(res_tool.compacted);

    // Verify m-old-tool is pruned, m-active-tool and m-recent-tool are untouched.
    let (old_tool_content,): (String,) =
        query_as("SELECT content FROM messages WHERE id = 'm-old-tool'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(old_tool_content.contains("\"pruned\":true"));
    let (active_tool_content,): (String,) =
        query_as("SELECT content FROM messages WHERE id = 'm-active-tool'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(!active_tool_content.contains("\"pruned\":true"));

    // --- Op 2: PruneDiffPayloads (preview + execute) ---
    let req_diff = StorageCleanupRequest {
        operation: StorageCleanupOperation::PruneDiffPayloads,
        older_than_days: Some(30),
        session_id: None,
        project_id: None,
    };
    let prev_diff = preview_cleanup_with_grace(&db, &mgr, &req_diff, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(prev_diff.affected_messages, 1);
    assert_eq!(prev_diff.skipped_active_sessions, 1);
    assert!(prev_diff.estimated_reclaimable_bytes > 10_000);

    let res_diff = execute_cleanup_with_grace(&db, &mgr, &req_diff, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(res_diff.affected_messages, 1);
    assert!(res_diff.compacted);

    let (old_changes_content,): (String,) =
        query_as("SELECT content FROM messages WHERE id = 'm-old-changes'")
            .fetch_one(&db)
            .await
            .unwrap();
    let parsed_changes: Vec<FileChangeEntry> = serde_json::from_str(&old_changes_content).unwrap();
    assert_eq!(parsed_changes[0].added, 100);
    assert_eq!(parsed_changes[0].removed, 20);
    assert!(parsed_changes[0].diff.is_empty());
    assert_eq!(parsed_changes[0].pruned, Some(true));

    // --- Op 3: CleanAttachments (orphan only first, then age-based skipping active) ---
    let req_att_orphan = StorageCleanupRequest {
        operation: StorageCleanupOperation::CleanAttachments,
        older_than_days: None,
        session_id: None,
        project_id: None,
    };
    let prev_att = preview_cleanup_with_grace(&db, &mgr, &req_att_orphan, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(prev_att.affected_attachment_rows, 1);
    assert_eq!(prev_att.affected_attachment_files, 1);
    assert_eq!(prev_att.estimated_reclaimable_bytes, 1024);

    let res_att = execute_cleanup_with_grace(&db, &mgr, &req_att_orphan, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(res_att.affected_attachment_rows, 1);
    assert_eq!(res_att.affected_attachment_files, 1);
    assert!(res_att.compacted);

    // --- Op 4: DeleteOldSessions (must cascade & skip all 5 protected active sessions) ---
    let req_del = StorageCleanupRequest {
        operation: StorageCleanupOperation::DeleteOldSessions,
        older_than_days: Some(30),
        session_id: None,
        project_id: None,
    };
    let prev_del = preview_cleanup_with_grace(&db, &mgr, &req_del, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(prev_del.affected_sessions, 1); // only s-old
    assert_eq!(prev_del.affected_messages, 4);
    assert_eq!(prev_del.affected_attachment_rows, 1);
    assert_eq!(prev_del.affected_attachment_files, 1);
    // 5 protected old sessions: s-active-acp, s-active-tw, s-tw-worker, s-parent-with-active-child, s-active-child
    assert_eq!(prev_del.skipped_active_sessions, 5);

    let res_del = execute_cleanup_with_grace(&db, &mgr, &req_del, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(res_del.affected_sessions, 1);
    assert_eq!(res_del.skipped_active_sessions, 5);
    assert!(res_del.compacted);

    // Verify s-old and its metrics/messages/attachments are gone, while active sessions remain.
    let (old_sess_cnt,): (i64,) = query_as("SELECT COUNT(*) FROM sessions WHERE id = 's-old'")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(old_sess_cnt, 0);
    let (old_metrics_cnt,): (i64,) =
        query_as("SELECT COUNT(*) FROM session_turn_metrics WHERE session_id = 's-old'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(old_metrics_cnt, 0);
    let (active_att_cnt,): (i64,) =
        query_as("SELECT COUNT(*) FROM attachments WHERE id = ?")
            .bind(&att_active.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(active_att_cnt, 1);
    let (parent_cnt,): (i64,) =
        query_as("SELECT COUNT(*) FROM sessions WHERE id = 's-parent-with-active-child'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(parent_cnt, 1);

    // --- Op 5: CompactDatabase ---
    // Insert and delete a large batch of data to create freelist pages.
    let filler = "Z".repeat(50_000);
    for i in 0..10 {
        insert_message(
            &db,
            &format!("m-fill-{}", i),
            "s-recent",
            "assistant",
            &filler,
            "[]",
            0,
        )
        .await;
    }
    query("DELETE FROM messages WHERE id LIKE 'm-fill-%'")
        .execute(&db)
        .await
        .unwrap();

    let pre_pages = sqlite_page_stats(&db).await.unwrap();
    assert!(pre_pages.freelist_count > 0);

    let req_compact = StorageCleanupRequest {
        operation: StorageCleanupOperation::CompactDatabase,
        older_than_days: None,
        session_id: None,
        project_id: None,
    };
    let prev_compact = preview_cleanup_with_grace(&db, &mgr, &req_compact, StdDuration::ZERO)
        .await
        .unwrap();
    assert!(prev_compact.estimated_reclaimable_bytes > 0);

    let res_compact = execute_cleanup_with_grace(&db, &mgr, &req_compact, StdDuration::ZERO)
        .await
        .unwrap();
    assert!(res_compact.compacted);
    assert!(res_compact.db_bytes_after < res_compact.db_bytes_before);

    let post_pages = sqlite_page_stats(&db).await.unwrap();
    assert_eq!(post_pages.freelist_count, 0);
}

// ---------------------------------------------------------------------------
// 4. Auto-Retention Config, Throttling, Non-Deletion of Sessions, & VACUUM Threshold
// ---------------------------------------------------------------------------

#[tokio::test]
async fn auto_retention_defaults_throttling_and_vacuum_threshold() {
    let temp = TempDir::new().unwrap();
    let db_path = temp.path().join("helix-retention.db");
    let db = init_db_at(&db_path).await.unwrap();
    let mgr = test_manager(&temp);

    // Defaults: enabled = true, retention_days = 30, last_run_at = None.
    let cfg = get_auto_retention_config(&db).await;
    assert_eq!(
        cfg,
        AutoRetentionConfig {
            enabled: true,
            retention_days: DEFAULT_RETENTION_DAYS,
            last_run_at: None,
        }
    );

    insert_project(&db, "p1", "Proj").await;
    insert_session(&db, "s-old", "p1", None, 45).await;
    let big_tool = serde_json::json!({
        "toolCallId": "tc-1",
        "title": "Big",
        "status": "completed",
        "output": "B".repeat(20_000)
    })
    .to_string();
    let big_diff = serde_json::to_string(&vec![FileChangeEntry {
        path: "a.rs".to_string(),
        status: "modified".to_string(),
        added: 10,
        removed: 2,
        diff: "+x\n".repeat(5_000),
        pruned: None,
        diff_omitted_reason: None,
    }])
    .unwrap();
    insert_message(&db, "m-t", "s-old", "tool", &big_tool, "[]", 45).await;
    insert_message(&db, "m-c", "s-old", "changes", &big_diff, "[]", 45).await;

    // Disable auto-retention -> skipped_reason = "disabled".
    let updated = update_auto_retention_config(&db, false, 14).await.unwrap();
    assert!(!updated.enabled);
    assert_eq!(updated.retention_days, 14);
    let disabled_res = run_auto_retention_if_due_with_options(
        &db,
        &mgr,
        false,
        StdDuration::ZERO,
        AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES,
    )
    .await
    .unwrap();
    assert!(!disabled_res.ran);
    assert_eq!(disabled_res.skipped_reason.as_deref(), Some("disabled"));

    // Re-enable -> runs, prunes payloads, NEVER deletes s-old, does NOT vacuum below 10 MB threshold.
    update_auto_retention_config(&db, true, 30).await.unwrap();
    let run1 = run_auto_retention_if_due_with_options(
        &db,
        &mgr,
        false,
        StdDuration::ZERO,
        AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES,
    )
    .await
    .unwrap();
    assert!(run1.ran);
    assert_eq!(run1.pruned_tool_messages, 1);
    assert_eq!(run1.pruned_diff_messages, 1);
    assert!(!run1.vacuumed);
    assert!(run1.ran_at.is_some());

    // Session s-old MUST still exist (auto-retention never deletes sessions).
    let (sess_cnt,): (i64,) = query_as("SELECT COUNT(*) FROM sessions WHERE id = 's-old'")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(sess_cnt, 1);

    // Immediate second call is throttled (24h).
    let run2 = run_auto_retention_if_due_with_options(
        &db,
        &mgr,
        false,
        StdDuration::ZERO,
        AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES,
    )
    .await
    .unwrap();
    assert!(!run2.ran);
    assert_eq!(run2.skipped_reason.as_deref(), Some("throttled"));

    // With freelist > threshold (using threshold = 1 byte for deterministic test), VACUUM runs.
    let filler = "Q".repeat(40_000);
    for i in 0..4 {
        insert_message(
            &db,
            &format!("m-vac-{}", i),
            "s-old",
            "assistant",
            &filler,
            "[]",
            0,
        )
        .await;
    }
    query("DELETE FROM messages WHERE id LIKE 'm-vac-%'")
        .execute(&db)
        .await
        .unwrap();

    let run3 = run_auto_retention_if_due_with_options(
        &db,
        &mgr,
        true, // bypass 24h throttle to test vacuum threshold
        StdDuration::ZERO,
        1, // 1-byte threshold so freelist triggers VACUUM
    )
    .await
    .unwrap();
    assert!(run3.ran);
    assert!(run3.vacuumed);
    let post_pages = sqlite_page_stats(&db).await.unwrap();
    assert_eq!(post_pages.freelist_count, 0);
}

#[tokio::test]
async fn delete_old_sessions_cascades_grandchildren_and_estimates_bytes() {
    let temp = TempDir::new().unwrap();
    let db_path = temp.path().join("helix-grandchildren.db");
    let db = init_db_at(&db_path).await.unwrap();
    let mgr = test_manager(&temp);
    insert_project(&db, "p1", "Project 1").await;

    insert_session(&db, "s-parent", "p1", None, 45).await;
    insert_session(&db, "s-child", "p1", Some("s-parent"), 1).await;
    insert_session(&db, "s-grandchild", "p1", Some("s-child"), 1).await;

    let payload = "X".repeat(2_048);
    insert_message(&db, "m-parent", "s-parent", "assistant", &payload, "[]", 45).await;
    insert_message(&db, "m-grandchild", "s-grandchild", "assistant", &payload, "[]", 1).await;

    let req = StorageCleanupRequest {
        operation: StorageCleanupOperation::DeleteOldSessions,
        older_than_days: Some(30),
        session_id: None,
        project_id: None,
    };
    let preview = preview_cleanup_with_grace(&db, &mgr, &req, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(preview.affected_sessions, 3);
    assert_eq!(preview.affected_messages, 2);
    assert!(
        preview.estimated_reclaimable_bytes >= 4_096,
        "expected >= 4096 bytes for parent + grandchild messages, got {}",
        preview.estimated_reclaimable_bytes
    );

    let res = execute_cleanup_with_grace(&db, &mgr, &req, StdDuration::ZERO)
        .await
        .unwrap();
    assert_eq!(res.affected_sessions, 3);
    let (remaining,): (i64,) = query_as("SELECT COUNT(*) FROM sessions")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
}
