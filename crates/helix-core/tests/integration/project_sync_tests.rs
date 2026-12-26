use std::fs;
use std::path::PathBuf;

use base64::Engine as _;
use chrono::Utc;
use sqlx::{query, query_as, query_scalar};
use uuid::Uuid;

use helix_core::attachments::AttachmentStore;
use helix_core::db::init_memory_db;
use helix_core::models::{Message, Project, Session};
use helix_core::worker::project_sync::{
    apply_project_db_bundle, compute_manifest_diff, delete_files_from_dir,
    export_project_db_bundle, read_file_batch_from_dir, scan_project_file_manifest,
    suggest_remote_working_dir, validate_relative_path, write_file_batch_to_dir, FileBatchItem,
    ProjectSyncOptions,
};

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-psync-{}-{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn validate_relative_path_rejects_traversal_and_absolute_paths() {
    assert!(validate_relative_path("src/main.rs").is_ok());
    assert!(validate_relative_path("nested\\dir\\file.txt").is_ok());
    assert!(validate_relative_path("").is_err());
    assert!(validate_relative_path("/etc/passwd").is_err());
    assert!(validate_relative_path("../secret.txt").is_err());
    assert!(validate_relative_path("a/../../b").is_err());
    assert!(validate_relative_path("C:/Windows/System32").is_err());
    assert!(validate_relative_path("bad\0file.txt").is_err());
}

#[test]
fn suggest_remote_working_dir_slugifies_project_name() {
    assert_eq!(
        suggest_remote_working_dir("My Cool Project!"),
        "~/helix-projects/my-cool-project"
    );
    assert_eq!(suggest_remote_working_dir("   "), "~/helix-projects/project");
}

#[test]
fn scan_manifest_respects_default_excludes_gitignore_custom_and_size_limit() {
    let root = temp_dir("scan");
    fs::write(root.join("README.md"), b"hello world").unwrap();
    fs::write(root.join(".gitignore"), b"*.log\nignored_dir/\n").unwrap();
    fs::write(root.join("debug.log"), b"log line").unwrap();
    fs::write(root.join("custom.tmp"), b"temp").unwrap();
    fs::write(root.join("large.bin"), vec![0u8; 2048]).unwrap();

    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), b"module").unwrap();

    fs::create_dir_all(root.join("ignored_dir")).unwrap();
    fs::write(root.join("ignored_dir/a.txt"), b"skip me").unwrap();

    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/app.ts"), b"export const x = 1;").unwrap();

    let opts = ProjectSyncOptions {
        delete_removed_files: false,
        use_default_excludes: true,
        respect_gitignore: true,
        custom_excludes: vec!["*.tmp".to_string()],
        max_file_size_bytes: 1024,
    };

    let manifest = scan_project_file_manifest(root.to_str().unwrap(), &opts).unwrap();
    let rels: Vec<&str> = manifest.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert!(rels.contains(&"README.md"));
    assert!(rels.contains(&"src/app.ts"));
    assert!(!rels.contains(&"node_modules/pkg/index.js"));
    assert!(!rels.contains(&"debug.log"));
    assert!(!rels.contains(&"ignored_dir/a.txt"));
    assert!(!rels.contains(&"custom.tmp"));
    assert!(!rels.contains(&"large.bin"));

    assert_eq!(manifest.skipped.len(), 1);
    assert_eq!(manifest.skipped[0].rel_path, "large.bin");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn compute_manifest_diff_handles_add_update_unchanged_and_mirror_delete() {
    let src_dir = temp_dir("diff-src");
    let dst_dir = temp_dir("diff-dst");

    fs::write(src_dir.join("same.txt"), b"identical").unwrap();
    fs::write(src_dir.join("changed.txt"), b"new-content").unwrap();
    fs::write(src_dir.join("added.txt"), b"brand-new").unwrap();

    fs::write(dst_dir.join("same.txt"), b"identical").unwrap();
    fs::write(dst_dir.join("changed.txt"), b"old-content").unwrap();
    fs::write(dst_dir.join("extra.txt"), b"only-on-dst").unwrap();

    let opts = ProjectSyncOptions::default();
    let src_manifest = scan_project_file_manifest(src_dir.to_str().unwrap(), &opts).unwrap();
    let dst_manifest = scan_project_file_manifest(dst_dir.to_str().unwrap(), &opts).unwrap();

    let additive = compute_manifest_diff(&src_manifest, &dst_manifest, false);
    assert_eq!(additive.to_add.len(), 1);
    assert_eq!(additive.to_add[0].rel_path, "added.txt");
    assert_eq!(additive.to_update.len(), 1);
    assert_eq!(additive.to_update[0].rel_path, "changed.txt");
    assert_eq!(additive.unchanged_count, 1);
    assert!(additive.to_delete.is_empty());

    let mirror = compute_manifest_diff(&src_manifest, &dst_manifest, true);
    assert_eq!(mirror.to_delete, vec!["extra.txt".to_string()]);

    let _ = fs::remove_dir_all(&src_dir);
    let _ = fs::remove_dir_all(&dst_dir);
}

#[test]
fn file_batch_write_read_and_delete_roundtrip() {
    let dir = temp_dir("batch");
    let b64 = base64::engine::general_purpose::STANDARD.encode(b"hello batch");
    let write_res = write_file_batch_to_dir(
        dir.to_str().unwrap(),
        &[FileBatchItem {
            rel_path: "sub/hello.txt".to_string(),
            content_base64: b64.clone(),
            is_executable: false,
        }],
    )
    .unwrap();
    assert_eq!(write_res.written, 1);
    assert_eq!(write_res.bytes_written, 11);

    let read_res = read_file_batch_from_dir(
        dir.to_str().unwrap(),
        &["sub/hello.txt".to_string(), "missing.txt".to_string()],
    )
    .unwrap();
    assert_eq!(read_res.files.len(), 1);
    assert_eq!(read_res.files[0].content_base64, b64);
    assert_eq!(read_res.missing, vec!["missing.txt".to_string()]);

    let del_res =
        delete_files_from_dir(dir.to_str().unwrap(), &["sub/hello.txt".to_string()]).unwrap();
    assert_eq!(del_res.deleted, 1);
    assert!(!dir.join("sub/hello.txt").exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn db_bundle_export_and_non_destructive_merge_roundtrip() {
    let src_db = init_memory_db().await.unwrap();
    let dst_db = init_memory_db().await.unwrap();
    let src_att_dir = temp_dir("att-src");
    let dst_att_dir = temp_dir("att-dst");
    let src_att_store = AttachmentStore::new(src_att_dir.clone());
    let dst_att_store = AttachmentStore::new(dst_att_dir.clone());

    let now = Utc::now();

    // Seed matching agent connections on both sides with different IDs but same name
    query(
        "INSERT INTO agent_connections (id, name, transport, config, is_default, default_config_options, created_at) \
         VALUES ('src-agent-1', 'Claude Code', 'stdio', '{}', 1, '{}', ?)",
    )
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO agent_connections (id, name, transport, config, is_default, default_config_options, created_at) \
         VALUES ('dst-agent-99', 'Claude Code', 'stdio', '{}', 1, '{}', ?)",
    )
    .bind(now)
    .execute(&dst_db)
    .await
    .unwrap();

    // Seed project, session, message, attachment, skill, tag, permission rule, memory, queued task
    query(
        "INSERT INTO projects (id, name, description, instructions, working_dir, default_agent_connection_id, default_config_options, permission_policy, enabled_mcp_server_ids, created_at, updated_at) \
         VALUES ('proj-1', 'Alpha', 'Desc', 'Be helpful', '/local/alpha', 'src-agent-1', '{}', 'ask', '[]', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, worktree_path, created_at, updated_at) \
         VALUES ('sess-1', 'proj-1', 'Chat 1', 'src-agent-1', 'local-acp-id', '/local/wt', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) \
         VALUES ('msg-1', 'sess-1', 'user', 'Hello worker!', '[]', ?)",
    )
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    let stored = src_att_store
        .store_bytes(b"file-body", "text/plain", Some("note.txt"), Some("file"))
        .unwrap();
    query(
        "INSERT INTO attachments (id, session_id, message_id, sha256, kind, mime_type, name, size, blob_rel_path, created_at) \
         VALUES ('att-1', 'sess-1', 'msg-1', ?, ?, ?, 'note.txt', ?, ?, ?)",
    )
    .bind(&stored.sha256)
    .bind(&stored.kind)
    .bind(&stored.mime_type)
    .bind(stored.size as i64)
    .bind(&stored.blob_rel_path)
    .bind(now.to_rfc3339())
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO skills (id, project_id, name, content, created_at) \
         VALUES ('skill-1', 'proj-1', 'Deploy', 'Run deploy', ?)",
    )
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    query("INSERT INTO tags (id, name, color) VALUES ('tag-1', 'urgent', '#ff0000')")
        .execute(&src_db)
        .await
        .unwrap();
    query("INSERT INTO session_tags (session_id, tag_id) VALUES ('sess-1', 'tag-1')")
        .execute(&src_db)
        .await
        .unwrap();

    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) \
         VALUES ('rule-1', 'project', 'proj-1', 'read_file', ?)",
    )
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO memories (id, scope, project_id, content, tags, source, pinned, created_at, updated_at) \
         VALUES ('mem-1', 'project', 'proj-1', 'Uses pnpm', '[]', 'manual', 1, ?, ?)",
    )
    .bind(now.to_rfc3339())
    .bind(now.to_rfc3339())
    .execute(&src_db)
    .await
    .unwrap();

    query(
        "INSERT INTO queued_tasks (id, project_id, title, description, prompt, status, priority, position, execution_mode, agent_connection_id, config_options_json, use_worktree, attempt_count, max_retries, created_at, updated_at) \
         VALUES ('qt-1', 'proj-1', 'Fix lint', '', 'Run lint', 'queued', 1, 0, 'prompt', 'src-agent-1', '{}', 0, 0, 1, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&src_db)
    .await
    .unwrap();

    // Export and apply onto destination
    let bundle = export_project_db_bundle(&src_db, &src_att_store, "proj-1")
        .await
        .unwrap();
    let import_res = apply_project_db_bundle(&dst_db, &dst_att_store, bundle.clone(), "/remote/alpha")
        .await
        .unwrap();

    assert!(import_res.stats.project_created);
    assert_eq!(import_res.stats.sessions_inserted, 1);
    assert_eq!(import_res.stats.messages_inserted, 1);
    assert_eq!(import_res.stats.attachments_imported, 1);
    assert_eq!(import_res.stats.skills_upserted, 1);
    assert_eq!(import_res.stats.tags_upserted, 1);
    assert_eq!(import_res.stats.permission_rules_upserted, 1);
    assert_eq!(import_res.stats.memories_upserted, 1);
    assert_eq!(import_res.stats.queued_tasks_upserted, 1);

    // Verify agent remapping, working_dir update, cleared acp_session_id, and pending_context_mode = "recent"
    let dst_proj: Project = query_as("SELECT * FROM projects WHERE id = 'proj-1'")
        .fetch_one(&dst_db)
        .await
        .unwrap();
    assert_eq!(dst_proj.working_dir, "/remote/alpha");
    assert_eq!(
        dst_proj.default_agent_connection_id.as_deref(),
        Some("dst-agent-99")
    );

    let dst_sess: Session = query_as("SELECT * FROM sessions WHERE id = 'sess-1'")
        .fetch_one(&dst_db)
        .await
        .unwrap();
    assert_eq!(
        dst_sess.agent_connection_id.as_deref(),
        Some("dst-agent-99")
    );
    assert!(dst_sess.acp_session_id.is_none());
    assert!(dst_sess.worktree_path.is_none());
    assert_eq!(dst_sess.pending_context_mode.as_deref(), Some("recent"));

    let dst_msgs: Vec<Message> = query_as("SELECT * FROM messages WHERE session_id = 'sess-1'")
        .fetch_all(&dst_db)
        .await
        .unwrap();
    assert_eq!(dst_msgs.len(), 1);
    assert_eq!(dst_msgs[0].content, "Hello worker!");

    // Create a destination-only session and re-apply bundle to confirm non-destructive merge
    query(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at) \
         VALUES ('dst-only-sess', 'proj-1', 'Remote Only Chat', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&dst_db)
    .await
    .unwrap();

    let reapply = apply_project_db_bundle(&dst_db, &dst_att_store, bundle, "/remote/alpha")
        .await
        .unwrap();
    assert!(!reapply.stats.project_created);
    assert_eq!(reapply.stats.sessions_inserted, 0);
    assert_eq!(reapply.stats.messages_inserted, 0);

    let total_dst_sessions: i64 =
        query_scalar("SELECT COUNT(*) FROM sessions WHERE project_id = 'proj-1'")
            .fetch_one(&dst_db)
            .await
            .unwrap();
    assert_eq!(total_dst_sessions, 2);

    let _ = fs::remove_dir_all(&src_att_dir);
    let _ = fs::remove_dir_all(&dst_att_dir);
}
