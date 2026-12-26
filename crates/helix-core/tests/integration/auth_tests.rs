use helix_core::auth::{
    list_paired_devices, revoke_paired_device, rename_paired_device, verify_device_token,
    AuthManager,
};
use helix_core::db::init_memory_db;

#[tokio::test]
async fn pairing_code_is_single_use_and_token_is_device_locked() {
    let db = init_memory_db().await.expect("init memory db");
    let auth = AuthManager::default();

    let code_info = auth.generate_pairing_code().await;
    assert_eq!(code_info.code.len(), 9); // XXXX-XXXX

    // Wrong code fails
    let bad = auth
        .pair_device(&db, "WRONG-CODE", "dev-1", "Laptop")
        .await;
    assert!(bad.is_err());

    // Valid code succeeds (case-insensitive & dash-insensitive)
    let normalized_input = code_info.code.replace('-', "").to_lowercase();
    let paired = auth
        .pair_device(&db, &normalized_input, "dev-1", "Laptop")
        .await
        .expect("pair device");
    assert_eq!(paired.device_id, "dev-1");
    assert!(!paired.token.is_empty());

    // Code is single-use
    let reused = auth
        .pair_device(&db, &code_info.code, "dev-2", "Phone")
        .await;
    assert!(reused.is_err());

    // Token verifies only for matching device_id
    assert!(verify_device_token(&db, &paired.token, "dev-1")
        .await
        .unwrap());
    assert!(!verify_device_token(&db, &paired.token, "dev-2")
        .await
        .unwrap());
    assert!(!verify_device_token(&db, "wrong-token", "dev-1")
        .await
        .unwrap());

    // Listing and revoking
    let devices = list_paired_devices(&db).await.unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].device_name, "Laptop");

    revoke_paired_device(&db, &devices[0].id).await.unwrap();
    assert!(!verify_device_token(&db, &paired.token, "dev-1")
        .await
        .unwrap());
}

#[tokio::test]
async fn rename_paired_device_updates_name() {
    let db = init_memory_db().await.expect("init memory db");
    let auth = AuthManager::default();

    let code_info = auth.generate_pairing_code().await;
    let paired = auth
        .pair_device(&db, &code_info.code.replace('-', "").to_lowercase(), "dev-1", "Old Name")
        .await
        .expect("pair device");

    let renamed = {
        let devs = list_paired_devices(&db).await.unwrap();
        let dev = devs.iter().find(|d| d.device_id == paired.device_id).unwrap();
        rename_paired_device(&db, &dev.id, "New Name")
            .await
            .expect("rename device")
    };
    assert_eq!(renamed.device_name, "New Name");

    let devices = list_paired_devices(&db).await.unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].device_name, "New Name");
}

#[tokio::test]
async fn rename_paired_device_rejects_empty_name() {
    let db = init_memory_db().await.expect("init memory db");
    let auth = AuthManager::default();

    let code_info = auth.generate_pairing_code().await;
    let paired = auth
        .pair_device(&db, &code_info.code.replace('-', "").to_lowercase(), "dev-1", "Laptop")
        .await
        .expect("pair device");

    let err = {
        let devs = list_paired_devices(&db).await.unwrap();
        let dev = devs.iter().find(|d| d.device_id == paired.device_id).unwrap();
        rename_paired_device(&db, &dev.id, "   ").await.unwrap_err()
    };
    assert!(err.contains("cannot be empty"));
}
