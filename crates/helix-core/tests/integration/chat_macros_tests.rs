use helix_core::db::init_memory_db;
use helix_core::service::{
    create_chat_macro, delete_chat_macro, list_chat_macros, update_chat_macro,
};

#[tokio::test]
async fn chat_macros_crud_and_normalization() {
    let db = init_memory_db().await.expect("init memory db");

    assert!(list_chat_macros(&db).await.expect("list empty").is_empty());

    let created = create_chat_macro(
        &db,
        "  !MergeRelease  ".to_string(),
        "  Commit, merge and tag  ".to_string(),
        "  commit merge and tag for release  ".to_string(),
    )
    .await
    .expect("create macro");
    assert_eq!(created.trigger, "mergerelease");
    assert_eq!(created.description, "Commit, merge and tag");
    assert_eq!(created.template, "commit merge and tag for release");

    let second = create_chat_macro(
        &db,
        "check_ci".to_string(),
        "".to_string(),
        "run tests and check CI".to_string(),
    )
    .await
    .expect("create second macro");

    // Listed alphabetically by trigger
    let listed = list_chat_macros(&db).await.expect("list macros");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].trigger, "check_ci");
    assert_eq!(listed[1].trigger, "mergerelease");

    // Duplicate (case-insensitive) is rejected
    let dup = create_chat_macro(
        &db,
        "!MERGERELEASE".to_string(),
        "".to_string(),
        "duplicate".to_string(),
    )
    .await;
    assert!(dup.is_err());

    // Update works and normalizes
    let updated = update_chat_macro(
        &db,
        created.id.clone(),
        "!release-tag".to_string(),
        "Release workflow".to_string(),
        "commit, merge to main, and tag {{args}}".to_string(),
    )
    .await
    .expect("update macro");
    assert_eq!(updated.trigger, "release-tag");
    assert_eq!(updated.description, "Release workflow");
    assert_eq!(updated.template, "commit, merge to main, and tag {{args}}");

    // Delete works
    delete_chat_macro(&db, second.id.clone())
        .await
        .expect("delete macro");
    let remaining = list_chat_macros(&db).await.expect("list after delete");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, created.id);
}

#[tokio::test]
async fn chat_macros_validation_rejects_invalid_inputs() {
    let db = init_memory_db().await.expect("init memory db");

    assert!(create_chat_macro(&db, "!".to_string(), "".to_string(), "text".to_string())
        .await
        .is_err());
    assert!(create_chat_macro(
        &db,
        "has space".to_string(),
        "".to_string(),
        "text".to_string()
    )
    .await
    .is_err());
    assert!(create_chat_macro(
        &db,
        "valid".to_string(),
        "".to_string(),
        "   ".to_string()
    )
    .await
    .is_err());
    assert!(update_chat_macro(
        &db,
        "missing-id".to_string(),
        "valid".to_string(),
        "".to_string(),
        "text".to_string()
    )
    .await
    .is_err());
}
