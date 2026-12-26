use std::fs;

use helix_core::db::{init_memory_db, search_sessions_fts};
use helix_core::history_import::{
    discover_external_sessions, import_external_sessions, preview_external_session,
    DiscoverExternalSessionsFilter, HistoryStoreRoots, ImportExternalSessionItem, ImportSource,
};
use helix_core::service;

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-history-import-test-{}-{}",
        label,
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn parses_and_discovers_claude_codex_and_gemini_fixtures() {
    let root = make_temp_dir("discover");

    // 1. Claude Code fixture (~/.claude/projects/encoded-repo/sess-claude.jsonl)
    let claude_dir = root.join(".claude");
    let claude_proj = claude_dir.join("projects").join("c--dev-alpha");
    fs::create_dir_all(&claude_proj).unwrap();
    let claude_file = claude_proj.join("claude-123.jsonl");
    fs::write(
        &claude_file,
        concat!(
            r#"{"type":"summary","summary":"Refactor auth middleware"}"#, "\n",
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command>meta</local-command>"}}"#, "\n",
            r#"{"type":"user","sessionId":"claude-123","cwd":"C:/dev/alpha","timestamp":"2026-12-20T10:00:00Z","message":{"role":"user","content":"Please refactor the JWT middleware."}}"#, "\n",
            r#"{"type":"assistant","sessionId":"claude-123","cwd":"C:/dev/alpha","timestamp":"2026-12-20T10:01:00Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"internal"},{"type":"text","text":"I will extract token verification into a dedicated helper."},{"type":"tool_use","name":"Read","input":{}}]}}"#, "\n",
        ),
    )
    .unwrap();

    // 2. Codex fixture (~/.codex/sessions/2026/12/21/rollout-codex.jsonl)
    let codex_dir = root.join(".codex");
    let codex_day = codex_dir.join("sessions").join("2026").join("12").join("21");
    fs::create_dir_all(&codex_day).unwrap();
    let codex_file = codex_day.join("rollout-2026-12-21-codex-1.jsonl");
    fs::write(
        &codex_file,
        concat!(
            r#"{"timestamp":"2026-12-21T08:00:00Z","type":"session_meta","payload":{"id":"codex-456","cwd":"C:/dev/beta","timestamp":"2026-12-21T08:00:00Z"}}"#, "\n",
            r#"{"timestamp":"2026-12-21T08:00:05Z","type":"event_msg","payload":{"type":"user_message","message":"Add retry backoff to webhook client"}}"#, "\n",
            // Duplicate user message via response_item should be deduplicated
            r#"{"timestamp":"2026-12-21T08:00:05Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Add retry backoff to webhook client"}]}}"#, "\n",
            r#"{"timestamp":"2026-12-21T08:00:20Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Added exponential backoff with jitter."}]}}"#, "\n",
        ),
    )
    .unwrap();

    // 3. Gemini CLI fixture (~/.gemini/tmp/<hash>/chats/session-2026.json + .project_root)
    let gemini_dir = root.join(".gemini");
    let gemini_proj = gemini_dir.join("tmp").join("abc123hash");
    let gemini_chats = gemini_proj.join("chats");
    fs::create_dir_all(&gemini_chats).unwrap();
    fs::write(gemini_proj.join(".project_root"), "C:/dev/gamma\n").unwrap();
    let gemini_file = gemini_chats.join("session-2026-12-22.json");
    fs::write(
        &gemini_file,
        r#"{
          "sessionId": "gemini-789",
          "projectHash": "abc123hash",
          "startTime": "2026-12-22T09:00:00Z",
          "lastUpdated": "2026-12-22T09:05:00Z",
          "messages": [
            {"id": "1", "timestamp": "2026-12-22T09:00:00Z", "type": "user", "content": "Explain SQLite WAL checkpoints"},
            {"id": "2", "timestamp": "2026-12-22T09:01:00Z", "type": "info", "content": "System notice ignored"},
            {"id": "3", "timestamp": "2026-12-22T09:02:00Z", "type": "gemini", "content": [{"text": "WAL checkpoints flush frames back into the main database file."}]}
          ]
        }"#,
    )
    .unwrap();

    let roots = HistoryStoreRoots {
        claude_dir: Some(claude_dir),
        codex_dir: Some(codex_dir),
        gemini_dir: Some(gemini_dir),
    };

    // Discover all
    let all = discover_external_sessions(&roots, &DiscoverExternalSessionsFilter::default());
    assert_eq!(all.len(), 3);
    // Ordered newest first: gemini (Dec 22), codex (Dec 21), claude (Dec 20)
    assert_eq!(all[0].source, ImportSource::GeminiCli);
    assert_eq!(all[0].project_path.as_deref(), Some("C:/dev/gamma"));
    assert_eq!(all[0].message_count, 2);

    assert_eq!(all[1].source, ImportSource::Codex);
    assert_eq!(all[1].project_path.as_deref(), Some("C:/dev/beta"));
    assert_eq!(all[1].message_count, 2); // deduplicated

    assert_eq!(all[2].source, ImportSource::ClaudeCode);
    assert_eq!(all[2].title, "Refactor auth middleware");
    assert_eq!(all[2].project_path.as_deref(), Some("C:/dev/alpha"));
    assert_eq!(all[2].message_count, 2);

    // Filter by source
    let only_codex = discover_external_sessions(
        &roots,
        &DiscoverExternalSessionsFilter {
            source: Some(ImportSource::Codex),
            ..Default::default()
        },
    );
    assert_eq!(only_codex.len(), 1);
    assert_eq!(only_codex[0].source_session_id, "codex-456");

    // Filter by project path
    let only_alpha = discover_external_sessions(
        &roots,
        &DiscoverExternalSessionsFilter {
            project_filter: Some("dev/alpha".to_string()),
            ..Default::default()
        },
    );
    assert_eq!(only_alpha.len(), 1);
    assert_eq!(only_alpha[0].source, ImportSource::ClaudeCode);

    // Preview single session
    let preview = preview_external_session(ImportSource::GeminiCli, &gemini_file).unwrap();
    assert_eq!(preview.messages.len(), 2);
    assert_eq!(preview.messages[0].role, "user");
    assert_eq!(preview.messages[1].role, "assistant");
    assert!(preview.messages[1].content.contains("WAL checkpoints"));

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn imports_external_sessions_into_helix_db_and_fts_index() {
    let db = init_memory_db().await.unwrap();
    let root = make_temp_dir("import");

    let proj = service::create_project(
        &db,
        "Alpha Repo".to_string(),
        "desc".to_string(),
        String::new(),
        "C:/dev/alpha".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let claude_file = root.join("claude-import.jsonl");
    fs::write(
        &claude_file,
        concat!(
            r#"{"type":"user","sessionId":"imp-1","cwd":"C:/dev/alpha","timestamp":"2026-12-20T10:00:00Z","message":{"role":"user","content":"Investigate memory leak in worker pool"}}"#, "\n",
            r#"{"type":"assistant","sessionId":"imp-1","cwd":"C:/dev/alpha","timestamp":"2026-12-20T10:01:00Z","message":{"role":"assistant","content":"Found unbounded channel growth in worker_dispatch."}}"#, "\n",
        ),
    )
    .unwrap();

    let result = import_external_sessions(
        &db,
        vec![ImportExternalSessionItem {
            source: ImportSource::ClaudeCode,
            source_path: claude_file.to_string_lossy().to_string(),
            title_override: None,
        }],
        None,
        None,
        true,
    )
    .await
    .unwrap();

    assert_eq!(result.imported.len(), 1);
    assert!(result.errors.is_empty());
    let imported = &result.imported[0];
    assert_eq!(imported.project_id.as_deref(), Some(proj.id.as_str()));
    assert_eq!(imported.message_count, 2);

    let msgs: Vec<helix_core::models::Message> = sqlx::query_as(
        "SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC",
    )
    .bind(&imported.session_id)
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[1].role, "assistant");

    // Verify FTS5 index automatically picked up imported messages
    let hits = search_sessions_fts(&db, "worker_dispatch", Some(10))
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, imported.session_id);

    let _ = fs::remove_dir_all(&root);
}
