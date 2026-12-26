use chrono::Utc;
use helix_acp_harness_lib::db::init_memory_db;
use helix_acp_harness_lib::models::{
    AgentConnection, Message, PermissionRule, Project, Session, Skill,
};
use sqlx::{query, query_as};

#[tokio::test]
async fn migrations_and_crud_work_across_all_tables() {
    let db = init_memory_db().await.expect("init memory db");
    let now = Utc::now();

    // Projects (including working_dir)
    query(
        "INSERT INTO projects (id, name, description, instructions, working_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind("p1")
    .bind("Helix")
    .bind("Test project")
    .bind("Be concise")
    .bind("C:\\dev\\helix-acp")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let proj = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind("p1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(proj.working_dir, "C:\\dev\\helix-acp");

    // Skills
    query("INSERT INTO skills (id, project_id, name, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind("sk1")
        .bind("p1")
        .bind("Rust")
        .bind("Use idiomatic Rust")
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    let skills = query_as::<_, Skill>("SELECT * FROM skills WHERE project_id = ?")
        .bind("p1")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].name, "Rust");

    // Agent connections
    query(
        "INSERT INTO agent_connections (id, name, transport, config, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind("a1")
    .bind("Antigravity")
    .bind("stdio")
    .bind(r#"{"command":"agy","args":["acp"]}"#)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let agent = query_as::<_, AgentConnection>("SELECT * FROM agent_connections WHERE id = ?")
        .bind("a1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(agent.transport, "stdio");

    // Project can store default_agent_connection_id and default_config_options
    query("UPDATE projects SET default_agent_connection_id = ?, default_config_options = ? WHERE id = ?")
        .bind("a1")
        .bind(r#"{"model":"gemini-4-neon","thought_level":"medium"}"#)
        .bind("p1")
        .execute(&db)
        .await
        .unwrap();

    let proj_with_default = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind("p1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(
        proj_with_default.default_agent_connection_id.as_deref(),
        Some("a1")
    );
    assert_eq!(
        proj_with_default.default_config_options,
        r#"{"model":"gemini-4-neon","thought_level":"medium"}"#
    );
    assert_eq!(proj_with_default.permission_policy, "ask");

    // Permission rules table supports project and global rules and cascades on project delete
    query("INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind("r1")
        .bind("project")
        .bind("p1")
        .bind("run_command")
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    query("INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, NULL, ?, ?)")
        .bind("r2")
        .bind("global")
        .bind("read_file")
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    let rules = query_as::<_, PermissionRule>("SELECT * FROM permission_rules")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(rules.len(), 2);

    // Sessions (including acp_session_id)
    query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind("s1")
    .bind("p1")
    .bind("Chat 1")
    .bind("a1")
    .bind("acp-123")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let sess = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind("s1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(sess.acp_session_id.as_deref(), Some("acp-123"));

    // Messages
    query("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind("m1")
        .bind("s1")
        .bind("user")
        .bind("Hello")
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    let msgs = query_as::<_, Message>("SELECT * FROM messages WHERE session_id = ?")
        .bind("s1")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].content, "Hello");
    assert_eq!(msgs[0].attachments, "[]");

    // Message with image & file attachments
    let msg_with_att = helix_core::service::create_message(
        &db,
        "s1".to_string(),
        "user".to_string(),
        "what is this".to_string(),
        Some(vec![
            helix_core::service::PromptAttachment {
                kind: "image".to_string(),
                data: "AQID".to_string(),
                mime_type: "image/png".to_string(),
                name: Some("shot.png".to_string()),
                size: Some(3),
                ..Default::default()
            },
            helix_core::service::PromptAttachment {
                kind: "file".to_string(),
                data: "SGVsbG8=".to_string(),
                mime_type: "text/plain".to_string(),
                name: Some("notes.txt".to_string()),
                size: Some(5),
                ..Default::default()
            },
        ]),
    )
    .await
    .unwrap();
    assert!(msg_with_att.attachments.contains("shot.png"));
    assert!(msg_with_att.attachments.contains("notes.txt"));

    // Standalone session (project_id IS NULL)
    let standalone = helix_core::service::create_session(
        &db,
        None,
        "Quick chat".to_string(),
        Some("a1".to_string()),
    )
    .await
    .unwrap();
    assert!(standalone.project_id.is_none());

    let standalone_list = helix_core::service::list_standalone_sessions(&db)
        .await
        .unwrap();
    assert_eq!(standalone_list.len(), 1);
    assert_eq!(standalone_list[0].id, standalone.id);

    // Cascade delete project cleans up project sessions, skills, and messages, leaving standalone intact
    query("DELETE FROM projects WHERE id = ?")
        .bind("p1")
        .execute(&db)
        .await
        .unwrap();

    let remaining_sessions = query_as::<_, Session>("SELECT * FROM sessions")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(remaining_sessions.len(), 1);
    assert_eq!(remaining_sessions[0].id, standalone.id);
}

#[tokio::test]
async fn default_agent_auto_assigned_switched_and_inherited() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = helix_core::service::AcpSessionManager::default();

    let first = helix_core::service::create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        r#"{"command":"agy","args":["acp"]}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    assert!(first.is_default);
    assert_eq!(first.default_config_options, "{}");

    let second = helix_core::service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        r#"{"command":"npx","args":["-y","@agentclientprotocol/claude-agent-acp"]}"#.to_string(),
        Some(r#"{"model":"opus"}"#.to_string()),
    )
    .await
    .unwrap();
    assert!(!second.is_default);
    assert_eq!(second.default_config_options, r#"{"model":"opus"}"#);

    let switched = helix_core::service::set_default_agent_connection(&db, second.id.clone())
        .await
        .unwrap();
    assert!(switched.is_default);

    let proj = helix_core::service::create_project(
        &db,
        "AutoProj".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        proj.default_agent_connection_id.as_deref(),
        Some(second.id.as_str())
    );

    let quick = helix_core::service::create_session(&db, None, "Quick chat".to_string(), None)
        .await
        .unwrap();
    assert_eq!(
        quick.agent_connection_id.as_deref(),
        Some(second.id.as_str())
    );

    helix_core::service::delete_agent_connection(&db, &acp, second.id.clone())
        .await
        .unwrap();
    let remaining = helix_core::service::list_agent_connections(&db)
        .await
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, first.id);
    assert!(remaining[0].is_default);
}

#[tokio::test]
async fn init_db_at_self_heals_crlf_migration_checksums() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-crlf-mig-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let db_path = tmp_dir.join("test.db");

    let db = helix_core::db::init_db_at(&db_path).await.unwrap();
    // Simulate migration 20261212233000 having been recorded with a CRLF checksum
    let crlf_sql = "ALTER TABLE projects ADD COLUMN working_dir TEXT NOT NULL DEFAULT '';\r\n";
    let crlf_hash = helix_core::db::migration_checksum(crlf_sql);

    query("UPDATE _sqlx_migrations SET checksum = ? WHERE version = 20261212233000")
        .bind(&crlf_hash)
        .execute(&db)
        .await
        .unwrap();
    drop(db);

    let reopened = helix_core::db::init_db_at(&db_path)
        .await
        .expect("init_db_at should self-heal CRLF migration checksums");
    drop(reopened);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn app_settings_round_trip_and_overwrite() {
    let db = helix_core::db::init_memory_db().await.unwrap();
    assert_eq!(
        helix_core::service::get_app_setting(&db, "autostart_initialized").await,
        None
    );

    helix_core::service::set_app_setting(&db, "autostart_initialized", "true")
        .await
        .unwrap();
    assert_eq!(
        helix_core::service::get_app_setting(&db, "autostart_initialized")
            .await
            .as_deref(),
        Some("true")
    );

    helix_core::service::set_app_setting(&db, "autostart_initialized", "false")
        .await
        .unwrap();
    assert_eq!(
        helix_core::service::get_app_setting(&db, "autostart_initialized")
            .await
            .as_deref(),
        Some("false")
    );
}
