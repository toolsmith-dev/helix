use helix_core::db::init_memory_db;
use helix_core::service::{
    get_quick_chat_permission_policy, update_quick_chat_permission_policy,
};

#[tokio::test]
async fn quick_chat_permission_policy_defaults_to_ask_and_persists_updates() {
    let db = init_memory_db().await.unwrap();

    assert_eq!(get_quick_chat_permission_policy(&db).await, "ask");

    let updated = update_quick_chat_permission_policy(&db, "allow_all".to_string())
        .await
        .unwrap();
    assert_eq!(updated, "allow_all");
    assert_eq!(get_quick_chat_permission_policy(&db).await, "allow_all");

    let reverted = update_quick_chat_permission_policy(&db, "ask".to_string())
        .await
        .unwrap();
    assert_eq!(reverted, "ask");
    assert_eq!(get_quick_chat_permission_policy(&db).await, "ask");

    let normalized = update_quick_chat_permission_policy(&db, "invalid_value".to_string())
        .await
        .unwrap();
    assert_eq!(normalized, "ask");
    assert_eq!(get_quick_chat_permission_policy(&db).await, "ask");
}
