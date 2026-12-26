use serde_json::json;

use helix_core::db::init_memory_db;
use helix_core::secrets::{
    extract_secret_refs, redact_secrets, validate_secret_name, SecretKeySource, SecretStore,
};
use helix_core::service::{
    build_acp_mcp_server_descriptor_resolved, create_agent_connection, create_mcp_server,
    list_secrets, run_ephemeral_acp_prompt,
};

#[test]
fn encrypt_decrypt_roundtrip_and_tamper_detection() {
    let store = SecretStore::with_master_key([7u8; 32], SecretKeySource::Ephemeral);
    let (ciphertext, nonce) = store.encrypt("super-secret-token").unwrap();
    assert_ne!(ciphertext, b"super-secret-token");

    let decrypted = store.decrypt(&ciphertext, &nonce).unwrap();
    assert_eq!(decrypted.as_str(), "super-secret-token");

    // Wrong key fails
    let other_store = SecretStore::with_master_key([9u8; 32], SecretKeySource::Ephemeral);
    assert!(other_store.decrypt(&ciphertext, &nonce).is_err());

    // Tampered ciphertext fails
    let mut tampered = ciphertext.clone();
    tampered[0] ^= 0xff;
    assert!(store.decrypt(&tampered, &nonce).is_err());
}

#[test]
fn secret_name_validation_and_ref_extraction() {
    assert_eq!(validate_secret_name("  github-pat_1.0  ").unwrap(), "github-pat_1.0");
    assert!(validate_secret_name("").is_err());
    assert!(validate_secret_name("   ").is_err());
    assert!(validate_secret_name("bad name with spaces").is_err());
    assert!(validate_secret_name(&"a".repeat(129)).is_err());

    let refs = extract_secret_refs(
        r#"{"token":"{{secret:hermes-token}}","headers":{"Authorization":"Bearer {{secret:api-key}}"},"dup":"{{secret:HERMES-TOKEN}}"}"#,
    );
    assert_eq!(refs, vec!["hermes-token", "api-key"]);
}

#[test]
fn keyfile_dir_creates_and_reloads_persistent_master_key() {
    let dir = std::env::temp_dir().join(format!("helix-keyfile-test-{}", uuid::Uuid::new_v4()));
    let store1 = SecretStore::init_from_keyfile_dir(&dir).unwrap();
    assert_eq!(store1.info().backend, "local_key_file");
    let (ct, nonce) = store1.encrypt("persisted-secret").unwrap();

    let store2 = SecretStore::init_from_keyfile_dir(&dir).unwrap();
    let pt = store2.decrypt(&ct, &nonce).unwrap();
    assert_eq!(pt.as_str(), "persisted-secret");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn secret_crud_upsert_and_case_insensitive_uniqueness() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let s1 = store
        .create_secret(&db, "GitHub-PAT", "ghp_initial", "GitHub token")
        .await
        .unwrap();
    assert_eq!(s1.name, "GitHub-PAT");
    assert_eq!(s1.description, "GitHub token");

    // Case-insensitive duplicate create fails
    assert!(store
        .create_secret(&db, "github-pat", "ghp_other", "")
        .await
        .is_err());

    // Empty secret value fails
    assert!(store.create_secret(&db, "empty-val", "", "").await.is_err());

    // Upsert rotates existing secret
    let rotated = store
        .upsert_secret(&db, "github-pat", "ghp_rotated", Some("Updated desc"))
        .await
        .unwrap();
    assert_eq!(rotated.id, s1.id);
    assert_eq!(rotated.description, "Updated desc");
    let val = store
        .get_secret_value_by_name(&db, "GITHUB-PAT")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(val.as_str(), "ghp_rotated");

    // Rename & rotate via update_secret
    let updated = store
        .update_secret(&db, &s1.id, Some("gh-pat-v2"), Some("ghp_v2"), None)
        .await
        .unwrap();
    assert_eq!(updated.name, "gh-pat-v2");
    assert_eq!(
        store
            .get_secret_value_by_name(&db, "gh-pat-v2")
            .await
            .unwrap()
            .unwrap()
            .as_str(),
        "ghp_v2"
    );

    let list = store.list_secrets(&db).await.unwrap();
    assert_eq!(list.len(), 1);

    store.delete_secret(&db, &s1.id).await.unwrap();
    assert!(store.list_secrets(&db).await.unwrap().is_empty());
}

#[tokio::test]
async fn resolve_template_json_redact_and_mcp_descriptor() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    store
        .create_secret(&db, "hermes-pw", "pw-123!@#", "")
        .await
        .unwrap();
    store
        .create_secret(&db, "context7-key", "ctx-xyz-789", "")
        .await
        .unwrap();

    let raw_json = json!({
        "url": "http://127.0.0.1:9119",
        "password": "{{secret:hermes-pw}}",
        "headers": {
            "Authorization": "Bearer {{secret:context7-key}}"
        }
    });

    let (resolved, secrets) = store.resolve_json_strings(&db, &raw_json).await.unwrap();
    assert_eq!(resolved["password"], "pw-123!@#");
    assert_eq!(resolved["headers"]["Authorization"], "Bearer ctx-xyz-789");
    assert_eq!(secrets.len(), 2);

    let scrubbed = redact_secrets("Auth failed with pw-123!@# and ctx-xyz-789", &secrets);
    assert_eq!(scrubbed, "Auth failed with [REDACTED] and [REDACTED]");

    // Missing secret returns error
    let missing = json!({ "token": "{{secret:does-not-exist}}" });
    assert!(store.resolve_json_strings(&db, &missing).await.is_err());

    // MCP descriptor resolution (stdio & http)
    let stdio_mcp = create_mcp_server(
        &db,
        "github".to_string(),
        "stdio".to_string(),
        json!({
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-github"],
            "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "{{secret:context7-key}}" }
        })
        .to_string(),
        false,
    )
    .await
    .unwrap();

    let stdio_desc = build_acp_mcp_server_descriptor_resolved(&db, &store, &stdio_mcp)
        .await
        .unwrap();
    assert_eq!(stdio_desc["env"][0]["name"], "GITHUB_PERSONAL_ACCESS_TOKEN");
    assert_eq!(stdio_desc["env"][0]["value"], "ctx-xyz-789");

    let http_mcp = create_mcp_server(
        &db,
        "remote".to_string(),
        "http".to_string(),
        json!({
            "url": "https://example.com/mcp",
            "headers": { "Authorization": "Bearer {{secret:context7-key}}" }
        })
        .to_string(),
        false,
    )
    .await
    .unwrap();

    let http_desc = build_acp_mcp_server_descriptor_resolved(&db, &store, &http_mcp)
        .await
        .unwrap();
    assert_eq!(http_desc["headers"][0]["name"], "Authorization");
    assert_eq!(http_desc["headers"][0]["value"], "Bearer ctx-xyz-789");

    // Usage tracking in service::list_secrets
    create_agent_connection(
        &db,
        "Hermes Prod".to_string(),
        "hermes-gateway".to_string(),
        json!({
            "url": "http://127.0.0.1:9119",
            "password": "{{secret:hermes-pw}}"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let summaries = list_secrets(&db, &store).await.unwrap();
    let hermes_summary = summaries.iter().find(|s| s.name == "hermes-pw").unwrap();
    assert_eq!(hermes_summary.used_by, vec!["ACP: Hermes Prod"]);

    let ctx_summary = summaries.iter().find(|s| s.name == "context7-key").unwrap();
    assert_eq!(ctx_summary.used_by, vec!["MCP: github", "MCP: remote"]);
}

#[tokio::test]
async fn decrypt_error_includes_secret_name_and_backend() {
    let db = init_memory_db().await.unwrap();
    let writer = SecretStore::with_master_key([1u8; 32], SecretKeySource::OsKeychain);
    let reader = SecretStore::with_master_key([2u8; 32], SecretKeySource::LocalKeyFile);

    writer
        .create_secret(&db, "HermesPassword", "super-secret-value", "")
        .await
        .unwrap();

    let err = reader
        .get_secret_value_by_name(&db, "HermesPassword")
        .await
        .unwrap_err();
    assert!(
        err.contains("Failed to decrypt secret"),
        "unexpected error: {}",
        err
    );
    assert!(err.contains("HermesPassword"), "missing secret name: {}", err);
    assert!(
        err.contains("local_key_file"),
        "missing backend label: {}",
        err
    );
    assert!(!err.contains("super-secret-value"));
}

#[tokio::test]
async fn ephemeral_acp_prompt_uses_provided_secret_store() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::with_master_key([3u8; 32], SecretKeySource::OsKeychain);
    let wrong_store = SecretStore::with_master_key([4u8; 32], SecretKeySource::Ephemeral);

    store
        .create_secret(&db, "hermes-ephemeral-pw", "s3cr3t-pw", "")
        .await
        .unwrap();

    let agent = create_agent_connection(
        &db,
        "Hermes Ephemeral Test".to_string(),
        "hermes-gateway".to_string(),
        json!({
            "url": "http://127.0.0.1:1",
            "username": "justim",
            "password": "{{secret:hermes-ephemeral-pw}}"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    // With the matching store, secret decryption succeeds and execution proceeds past secret
    // resolution (failing only when connecting to the unreachable test port, never on decrypt).
    let err_matching = run_ephemeral_acp_prompt(
        &db,
        &store,
        Some(agent.id.clone()),
        None,
        "hello".to_string(),
        std::time::Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert!(
        !err_matching.contains("Failed to decrypt secret"),
        "matching store should decrypt secret before connecting, got: {}",
        err_matching
    );
    assert!(!err_matching.contains("s3cr3t-pw"));

    // With a mismatched store, secret decryption fails with clear diagnostics.
    let err_wrong = run_ephemeral_acp_prompt(
        &db,
        &wrong_store,
        Some(agent.id),
        None,
        "hello".to_string(),
        std::time::Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert!(
        err_wrong.contains("Failed to decrypt secret") && err_wrong.contains("hermes-ephemeral-pw"),
        "expected decrypt error naming secret, got: {}",
        err_wrong
    );
}
