use chrono::Duration;
use helix_core::acp::protocol::PermissionOption;
use helix_core::auth::{
    list_paired_devices, normalize_scopes, scopes_satisfy, seed_preauthorized_device_with_scopes,
    verify_device_token_with_scope, AuthManager, SCOPE_RPC_FULL, SCOPE_WORKER_EXEC,
    SCOPE_WORKER_READ,
};
use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{is_read_only_tool, pick_reject_option_id};
use helix_core::worker::resolve_effective_permission_mode;
use helix_core::worker_nodes::{
    clamp_permission_mode, create_worker_node, get_local_worker_capabilities,
    get_or_create_environment_id, update_worker_node, validate_permission_mode,
    verify_environment_id, UpsertWorkerNodeInput, PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK,
    PERMISSION_MODE_DENY_ALL, PERMISSION_MODE_READ_ONLY,
};

#[tokio::test]
async fn environment_id_is_persisted_and_exposed_in_local_capabilities() {
    let db = init_memory_db().await.unwrap();

    let id1 = get_or_create_environment_id(&db).await.unwrap();
    let id2 = get_or_create_environment_id(&db).await.unwrap();
    assert!(!id1.is_empty());
    assert_eq!(id1, id2, "environment_id must be stable across calls");
    assert!(
        uuid::Uuid::parse_str(&id1).is_ok(),
        "environment_id should be a valid UUID"
    );

    let caps = get_local_worker_capabilities(&db).await.unwrap();
    assert_eq!(caps.environment_id.as_deref(), Some(id1.as_str()));
}

#[test]
fn verify_environment_id_handles_tofu_match_mismatch_and_missing() {
    // TOFU: unpinned node accepts reported environment_id and returns it for pinning
    let pin = verify_environment_id("Node A", None, Some("env-111")).unwrap();
    assert_eq!(pin.as_deref(), Some("env-111"));

    // Pinned node matches reported environment_id
    let ok = verify_environment_id("Node A", Some("env-111"), Some("env-111")).unwrap();
    assert_eq!(ok, None);

    // Pinned node fails fast on mismatch
    let err = verify_environment_id("Node A", Some("env-111"), Some("env-222")).unwrap_err();
    assert!(err.contains("environment_id mismatch"));
    assert!(err.contains("env-111"));
    assert!(err.contains("env-222"));

    // Pinned node fails fast when peer omits environment_id
    let missing_err = verify_environment_id("Node A", Some("env-111"), None).unwrap_err();
    assert!(missing_err.contains("did not report an environment_id"));

    // Legacy peer: both unpinned and unreported
    assert_eq!(verify_environment_id("Legacy", None, None).unwrap(), None);
}

#[tokio::test]
async fn worker_node_persists_environment_id_and_max_permission_mode() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Restricted Worker".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:7878".to_string(),
            auth_token: Some("tok".to_string()),
            device_id: Some("dev-1".to_string()),
            pairing_code: None,
            environment_id: Some("env-fixed-123".to_string()),
            max_permission_mode: Some("read_only".to_string()),
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(node.environment_id.as_deref(), Some("env-fixed-123"));
    assert_eq!(node.max_permission_mode, PERMISSION_MODE_READ_ONLY);

    // Invalid permission mode is rejected
    let bad = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Bad Mode".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:7878".to_string(),
            max_permission_mode: Some("super_admin".to_string()),
            ..Default::default()
        },
    )
    .await;
    assert!(bad.is_err());

    // Updating without max_permission_mode preserves existing value
    let updated = update_worker_node(
        &db,
        &store,
        &node.id,
        UpsertWorkerNodeInput {
            name: "Restricted Worker v2".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:7878".to_string(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.environment_id.as_deref(), Some("env-fixed-123"));
    assert_eq!(updated.max_permission_mode, PERMISSION_MODE_READ_ONLY);
}

#[test]
fn permission_mode_clamping_and_read_only_helpers_enforce_ceilings() {
    assert_eq!(validate_permission_mode("").unwrap(), PERMISSION_MODE_ALLOW_ALL);
    assert_eq!(validate_permission_mode("ask").unwrap(), PERMISSION_MODE_ASK);
    assert_eq!(
        validate_permission_mode("read_only").unwrap(),
        PERMISSION_MODE_READ_ONLY
    );
    assert_eq!(
        validate_permission_mode("deny_all").unwrap(),
        PERMISSION_MODE_DENY_ALL
    );
    assert!(validate_permission_mode("bogus").is_err());

    // Clamping never escalates above ceiling
    assert_eq!(
        clamp_permission_mode(PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK),
        PERMISSION_MODE_ASK
    );
    assert_eq!(
        clamp_permission_mode(PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_READ_ONLY),
        PERMISSION_MODE_READ_ONLY
    );
    assert_eq!(
        clamp_permission_mode(PERMISSION_MODE_ASK, PERMISSION_MODE_DENY_ALL),
        PERMISSION_MODE_DENY_ALL
    );
    assert_eq!(
        clamp_permission_mode(PERMISSION_MODE_READ_ONLY, PERMISSION_MODE_ALLOW_ALL),
        PERMISSION_MODE_READ_ONLY
    );

    // Effective resolution combines auto_approve, task/node ceiling, and server-local ceiling
    assert_eq!(
        resolve_effective_permission_mode(true, Some(PERMISSION_MODE_ASK), None),
        PERMISSION_MODE_ASK
    );
    assert_eq!(
        resolve_effective_permission_mode(
            true,
            Some(PERMISSION_MODE_ALLOW_ALL),
            Some(PERMISSION_MODE_READ_ONLY)
        ),
        PERMISSION_MODE_READ_ONLY
    );
    assert_eq!(
        resolve_effective_permission_mode(false, Some(PERMISSION_MODE_ALLOW_ALL), None),
        PERMISSION_MODE_ASK
    );

    // Read-only tool classification & reject option picker
    assert!(is_read_only_tool(Some("read"), "read_file"));
    assert!(is_read_only_tool(Some("search"), "grep"));
    assert!(!is_read_only_tool(Some("execute"), "read_file"));
    assert!(!is_read_only_tool(Some("edit"), "edit_file"));
    assert!(!is_read_only_tool(None, "run_command"));

    let opts = vec![
        PermissionOption {
            option_id: "allow_once".to_string(),
            name: "Allow once".to_string(),
            kind: Some("allow_once".to_string()),
        },
        PermissionOption {
            option_id: "reject_once".to_string(),
            name: "Reject".to_string(),
            kind: Some("reject_once".to_string()),
        },
    ];
    assert_eq!(
        pick_reject_option_id(&opts).as_deref(),
        Some("reject_once")
    );
}

#[tokio::test]
async fn scoped_device_tokens_and_ws_tickets_single_use_and_expiry() {
    let db = init_memory_db().await.unwrap();
    let auth = AuthManager::default();

    // Scope hierarchy checks
    assert!(scopes_satisfy(SCOPE_RPC_FULL, SCOPE_RPC_FULL));
    assert!(scopes_satisfy(SCOPE_RPC_FULL, SCOPE_WORKER_EXEC));
    assert!(scopes_satisfy(SCOPE_RPC_FULL, SCOPE_WORKER_READ));
    assert!(!scopes_satisfy(SCOPE_WORKER_EXEC, SCOPE_RPC_FULL));
    assert!(scopes_satisfy(SCOPE_WORKER_EXEC, SCOPE_WORKER_EXEC));
    assert!(scopes_satisfy(SCOPE_WORKER_EXEC, SCOPE_WORKER_READ));
    assert!(!scopes_satisfy(SCOPE_WORKER_READ, SCOPE_WORKER_EXEC));
    assert!(scopes_satisfy(SCOPE_WORKER_READ, SCOPE_WORKER_READ));
    assert!(normalize_scopes(Some(&["invalid:scope".to_string()])).is_err());

    // Pair with worker:read scope
    let code = auth.generate_pairing_code().await;
    let paired = auth
        .pair_device_with_scopes(
            &db,
            &code.code,
            "reader-dev",
            "Read-Only Probe",
            Some(&[SCOPE_WORKER_READ.to_string()]),
        )
        .await
        .unwrap();
    assert_eq!(paired.scopes, SCOPE_WORKER_READ);

    assert!(verify_device_token_with_scope(&db, &paired.token, "reader-dev", SCOPE_WORKER_READ)
        .await
        .unwrap());
    assert!(!verify_device_token_with_scope(&db, &paired.token, "reader-dev", SCOPE_WORKER_EXEC)
        .await
        .unwrap());
    assert!(!verify_device_token_with_scope(&db, &paired.token, "reader-dev", SCOPE_RPC_FULL)
        .await
        .unwrap());

    // Seed with worker:exec scope
    seed_preauthorized_device_with_scopes(
        &db,
        "exec-dev",
        "Worker Executor",
        "tok-exec-123",
        SCOPE_WORKER_EXEC,
    )
    .await
    .unwrap();
    assert!(verify_device_token_with_scope(&db, "tok-exec-123", "exec-dev", SCOPE_WORKER_EXEC)
        .await
        .unwrap());
    assert!(verify_device_token_with_scope(&db, "tok-exec-123", "exec-dev", SCOPE_WORKER_READ)
        .await
        .unwrap());
    assert!(!verify_device_token_with_scope(&db, "tok-exec-123", "exec-dev", SCOPE_RPC_FULL)
        .await
        .unwrap());

    let devices = list_paired_devices(&db).await.unwrap();
    assert_eq!(devices.len(), 2);

    // Single-use WS ticket
    let ticket_info = auth
        .issue_ws_ticket("reader-dev", SCOPE_WORKER_READ, None)
        .await;
    assert!(ticket_info.ticket.starts_with("hwt_"));

    let first = auth.consume_ws_ticket(&ticket_info.ticket).await;
    assert_eq!(
        first,
        Some(("reader-dev".to_string(), SCOPE_WORKER_READ.to_string()))
    );
    // Second use MUST fail (single-use)
    let second = auth.consume_ws_ticket(&ticket_info.ticket).await;
    assert_eq!(second, None);

    // Expired WS ticket MUST fail
    let expired = auth
        .issue_ws_ticket("reader-dev", SCOPE_WORKER_READ, Some(Duration::seconds(-1)))
        .await;
    assert_eq!(auth.consume_ws_ticket(&expired.ticket).await, None);
}
