use std::sync::Arc;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::models::Project;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    create_project, get_project, update_project, update_project_default_worktree,
    AcpSessionManager,
};
use sqlx::{query, query_as};

#[tokio::test]
async fn project_default_use_worktree_defaults_to_none_and_toggles_cleanly() {
    let db = init_memory_db().await.expect("init in-memory db");

    // 1. Newly created project defaults to None (global default)
    let created = create_project(
        &db,
        "Worktree Project".to_string(),
        "desc".to_string(),
        "inst".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    assert_eq!(created.default_use_worktree, None);

    let created_json = serde_json::to_value(&created).expect("serialize project");
    assert!(created_json["default_use_worktree"].is_null());
    let roundtrip: Project = serde_json::from_value(created_json).expect("deserialize project");
    assert_eq!(roundtrip.default_use_worktree, None);

    // 2. Toggle to Some(true)
    let enabled = update_project_default_worktree(&db, created.id.clone(), Some(true))
        .await
        .expect("enable default_use_worktree");
    assert_eq!(enabled.default_use_worktree, Some(true));
    assert_eq!(
        get_project(&db, created.id.clone())
            .await
            .expect("get project")
            .default_use_worktree,
        Some(true)
    );
    let enabled_json = serde_json::to_value(&enabled).expect("serialize enabled project");
    assert_eq!(enabled_json["default_use_worktree"], serde_json::json!(true));

    // 3. Unrelated update_project call preserves default_use_worktree
    let acp_manager = AcpSessionManager::with_secret_store(Arc::new(SecretStore::default()));
    let updated_meta = update_project(
        &db,
        &acp_manager,
        created.id.clone(),
        "Renamed Project".to_string(),
        "new desc".to_string(),
        "new inst".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("update project metadata");
    assert_eq!(updated_meta.name, "Renamed Project");
    assert_eq!(updated_meta.default_use_worktree, Some(true));

    // 4. Toggle to Some(false)
    let disabled = update_project_default_worktree(&db, created.id.clone(), Some(false))
        .await
        .expect("disable default_use_worktree");
    assert_eq!(disabled.default_use_worktree, Some(false));
    assert_eq!(
        get_project(&db, created.id.clone())
            .await
            .expect("get project")
            .default_use_worktree,
        Some(false)
    );
    let disabled_json = serde_json::to_value(&disabled).expect("serialize disabled project");
    assert_eq!(
        disabled_json["default_use_worktree"],
        serde_json::json!(false)
    );

    // 5. Reset back to None (global default)
    let reset = update_project_default_worktree(&db, created.id.clone(), None)
        .await
        .expect("reset default_use_worktree");
    assert_eq!(reset.default_use_worktree, None);
    assert_eq!(
        get_project(&db, created.id.clone())
            .await
            .expect("get project")
            .default_use_worktree,
        None
    );
    let reset_json = serde_json::to_value(&reset).expect("serialize reset project");
    assert!(reset_json["default_use_worktree"].is_null());
}

#[tokio::test]
async fn project_default_use_worktree_legacy_insert_defaults_to_null_and_missing_id_errors() {
    let db = init_memory_db().await.expect("init in-memory db");
    let now = Utc::now().to_rfc3339();

    // Insert without specifying default_use_worktree to verify SQLite NULL default
    query(
        "INSERT INTO projects (id, name, description, instructions, working_dir, created_at, updated_at)
         VALUES (?, ?, '', '', '', ?, ?)",
    )
    .bind("legacy-proj-1")
    .bind("Legacy Project")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert legacy project row");

    let proj = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind("legacy-proj-1")
        .fetch_one(&db)
        .await
        .expect("fetch legacy project");
    assert_eq!(proj.default_use_worktree, None);

    // Updating a non-existent project should return an error
    let err = update_project_default_worktree(&db, "does-not-exist".to_string(), Some(true)).await;
    assert!(err.is_err());
}
