use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{Duration as ChronoDuration, Utc};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::pkcs1v15::{Signature, VerifyingKey};
use rsa::pkcs8::{EncodePrivateKey, LineEnding};
use rsa::signature::Verifier;
use rsa::RsaPrivateKey;
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::source_control::credentials::{
    github_api_base_for_host, sign_github_app_jwt_at, CredentialResolver, CredentialScheme,
};
use helix_core::source_control::{
    get_source_control_config_by_host, list_source_control_configs, upsert_source_control_config,
    upsert_source_control_config_with_app, SourceControlErrorKind, SourceControlManager,
    SourceControlProviderKind,
};

struct TestRsaKeypair {
    private_key: RsaPrivateKey,
    pkcs1_pem: String,
    pkcs8_pem: String,
}

fn test_rsa_keypair() -> &'static TestRsaKeypair {
    static KEYPAIR: OnceLock<TestRsaKeypair> = OnceLock::new();
    KEYPAIR.get_or_init(|| {
        let mut rng = rsa::rand_core::OsRng;
        let private_key = RsaPrivateKey::new(&mut rng, 2048).expect("generate 2048-bit RSA key");
        let pkcs1_pem = private_key
            .to_pkcs1_pem(LineEnding::LF)
            .expect("encode PKCS#1 PEM")
            .to_string();
        let pkcs8_pem = private_key
            .to_pkcs8_pem(LineEnding::LF)
            .expect("encode PKCS#8 PEM")
            .to_string();
        TestRsaKeypair {
            private_key,
            pkcs1_pem,
            pkcs8_pem,
        }
    })
}

fn verify_rs256_jwt(jwt: &str, private_key: &RsaPrivateKey) -> (Value, Value) {
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3, "JWT must have 3 dot-separated parts");

    let header_bytes = URL_SAFE_NO_PAD
        .decode(parts[0])
        .expect("decode JWT header base64url");
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(parts[1])
        .expect("decode JWT payload base64url");
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(parts[2])
        .expect("decode JWT signature base64url");

    let signing_input = format!("{}.{}", parts[0], parts[1]);
    let verifying_key = VerifyingKey::<Sha256>::new(private_key.to_public_key());
    let signature = Signature::try_from(sig_bytes.as_slice()).expect("valid RSA signature bytes");
    verifying_key
        .verify(signing_input.as_bytes(), &signature)
        .expect("RS256 signature must verify against public key");

    let header: Value = serde_json::from_slice(&header_bytes).expect("parse JWT header JSON");
    let payload: Value = serde_json::from_slice(&payload_bytes).expect("parse JWT payload JSON");
    (header, payload)
}

async fn spawn_mock_github_app_server(
    handler: impl Fn(String, String, HashMap<String, String>, String) -> (u16, Vec<(String, String)>, Value)
        + Send
        + Sync
        + 'static,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let parts: Vec<&str> = req_line.split_whitespace().collect();
                if parts.len() < 2 {
                    return;
                }
                let method = parts[0].to_string();
                let target = parts[1].to_string();
                let mut headers = HashMap::new();
                let mut content_len = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).await.unwrap_or(0);
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        let key = k.trim().to_ascii_lowercase();
                        let val = v.trim().to_string();
                        if key == "content-length" {
                            content_len = val.parse().unwrap_or(0);
                        }
                        headers.insert(key, val);
                    }
                }
                let mut body_bytes = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut body_bytes).await;
                }
                let body = String::from_utf8_lossy(&body_bytes).to_string();
                let (status, extra_headers, resp_val) = h(method, target, headers, body);
                let resp_body = resp_val.to_string();
                let reason = if status < 300 { "OK" } else { "Error" };
                let mut extra = String::new();
                for (k, v) in extra_headers {
                    extra.push_str(&format!("{}: {}\r\n", k, v));
                }
                let resp = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    reason,
                    extra,
                    resp_body.len(),
                    resp_body
                );
                let s = reader.into_inner();
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.flush().await;
            });
        }
    });

    format!("http://127.0.0.1:{}", port)
}

#[tokio::test]
async fn github_app_config_db_roundtrip_and_backward_compatibility() {
    let db = init_memory_db().await.expect("init memory db");

    // Existing 6-arg helper preserves backward compatibility with None app_id/installation_id.
    let legacy = upsert_source_control_config(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "secret",
        "{{secret:gh-pat}}",
        true,
    )
    .await
    .expect("upsert legacy secret config");
    assert_eq!(legacy.auth_mode, "secret");
    assert_eq!(legacy.app_id, None);
    assert_eq!(legacy.installation_id, None);

    // Upgrade existing host to github_app with app_id and installation_id.
    let app_cfg = upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "https://GitHub.com/",
        "github_app",
        "{{secret:gh-app-pem}}",
        Some(" 123456 "),
        Some(" 98765432 "),
        true,
    )
    .await
    .expect("upsert github_app config");
    assert_eq!(app_cfg.id, legacy.id);
    assert_eq!(app_cfg.host, "github.com");
    assert_eq!(app_cfg.auth_mode, "github_app");
    assert_eq!(app_cfg.token_ref, "{{secret:gh-app-pem}}");
    assert_eq!(app_cfg.app_id.as_deref(), Some("123456"));
    assert_eq!(app_cfg.installation_id.as_deref(), Some("98765432"));

    // Verify JSON camelCase serialization for frontend / RPC consumers.
    let serialized = serde_json::to_value(&app_cfg).expect("serialize SourceControlConfig");
    assert_eq!(serialized["authMode"], "github_app");
    assert_eq!(serialized["appId"], "123456");
    assert_eq!(serialized["installationId"], "98765432");

    let loaded = get_source_control_config_by_host(&db, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("get by host")
        .expect("config exists");
    assert_eq!(loaded.app_id.as_deref(), Some("123456"));
    assert_eq!(loaded.installation_id.as_deref(), Some("98765432"));

    let all = list_source_control_configs(&db).await.expect("list configs");
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].app_id.as_deref(), Some("123456"));

    // github_app mode must be rejected for non-GitHub providers.
    let err = upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Gitlab,
        "gitlab.com",
        "github_app",
        "{{secret:gl-pem}}",
        Some("123"),
        Some("456"),
        true,
    )
    .await
    .expect_err("gitlab must reject github_app");
    assert!(err.contains("only supported for GitHub"));
}

#[test]
fn github_app_jwt_generation_pkcs1_pkcs8_and_escaped_pem() {
    let kp = test_rsa_keypair();
    let now = 1_750_000_000i64;

    // PKCS#1 PEM (default GitHub App download format)
    let jwt_pkcs1 = sign_github_app_jwt_at("424242", &kp.pkcs1_pem, now).expect("sign PKCS#1 JWT");
    let (header, payload) = verify_rs256_jwt(&jwt_pkcs1, &kp.private_key);
    assert_eq!(header["alg"], "RS256");
    assert_eq!(header["typ"], "JWT");
    assert_eq!(payload["iss"], "424242");
    assert_eq!(payload["iat"], now - 60);
    assert_eq!(payload["exp"], now + 540);

    // PKCS#8 PEM
    let jwt_pkcs8 = sign_github_app_jwt_at("Iv23liTestClientId", &kp.pkcs8_pem, now)
        .expect("sign PKCS#8 JWT");
    let (h8, p8) = verify_rs256_jwt(&jwt_pkcs8, &kp.private_key);
    assert_eq!(h8["alg"], "RS256");
    assert_eq!(p8["iss"], "Iv23liTestClientId");

    // Escaped single-line PEM (\n literals)
    let single_line = kp.pkcs1_pem.replace('\n', "\\n");
    let jwt_escaped =
        sign_github_app_jwt_at("424242", &single_line, now).expect("sign escaped PEM JWT");
    verify_rs256_jwt(&jwt_escaped, &kp.private_key);
}

#[test]
fn github_api_base_resolution_supports_github_com_and_ghe() {
    assert_eq!(
        github_api_base_for_host("github.com", None),
        "https://api.github.com"
    );
    assert_eq!(
        github_api_base_for_host("https://GitHub.com/", None),
        "https://api.github.com"
    );
    assert_eq!(
        github_api_base_for_host("github.acme.internal", None),
        "https://github.acme.internal/api/v3"
    );
    assert_eq!(
        github_api_base_for_host("https://GHE.Corp.Example/", None),
        "https://ghe.corp.example/api/v3"
    );
    assert_eq!(
        github_api_base_for_host("github.com", Some("http://127.0.0.1:9999/")),
        "http://127.0.0.1:9999"
    );
}

#[tokio::test]
async fn github_app_token_exchange_caching_proactive_refresh_and_invalidation() {
    let kp = test_rsa_keypair();
    let db = init_memory_db().await.expect("init memory db");
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets
        .create_secret(&db, "gh-app-key", &kp.pkcs1_pem, "GitHub App PEM")
        .await
        .expect("store PEM secret");

    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "github.com",
        "github_app",
        "{{secret:gh-app-key}}",
        Some("123456"),
        Some("98765432"),
        true,
    )
    .await
    .expect("save github_app config");

    let call_count = Arc::new(AtomicUsize::new(0));
    let call_count_server = Arc::clone(&call_count);

    let base_url = spawn_mock_github_app_server(move |method, path, headers, _body| {
        assert_eq!(method, "POST");
        assert_eq!(path, "/app/installations/98765432/access_tokens");
        assert_eq!(
            headers.get("accept").map(String::as_str),
            Some("application/vnd.github+json")
        );
        assert_eq!(
            headers.get("x-github-api-version").map(String::as_str),
            Some("2022-11-28")
        );

        let auth = headers
            .get("authorization")
            .expect("Authorization header must be present");
        let jwt = auth
            .strip_prefix("Bearer ")
            .expect("Authorization must use Bearer scheme");
        let (header, payload) = verify_rs256_jwt(jwt, &test_rsa_keypair().private_key);
        assert_eq!(header["alg"], "RS256");
        assert_eq!(payload["iss"], "123456");

        let n = call_count_server.fetch_add(1, Ordering::SeqCst) + 1;
        let (token, expires_at) = match n {
            1 => (
                "ghs_install_token_1",
                (Utc::now() + ChronoDuration::minutes(60)).to_rfc3339(),
            ),
            // Call 2 returns a token with <5 minutes remaining to test proactive refresh
            2 => (
                "ghs_install_token_short_lived",
                (Utc::now() + ChronoDuration::seconds(240)).to_rfc3339(),
            ),
            _ => (
                "ghs_install_token_refreshed",
                (Utc::now() + ChronoDuration::minutes(60)).to_rfc3339(),
            ),
        };
        (
            201,
            vec![],
            json!({
                "token": token,
                "expires_at": expires_at,
            }),
        )
    })
    .await;

    let resolver = CredentialResolver::with_github_api_base_override(&base_url);

    // 1. First resolve exchanges JWT for installation token
    let cred1 = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve #1");
    assert_eq!(cred1.token.as_str(), "ghs_install_token_1");
    assert_eq!(cred1.scheme, CredentialScheme::Bearer);
    assert_eq!(cred1.source, "github_app");
    assert_eq!(call_count.load(Ordering::SeqCst), 1);

    // 2. Second resolve hits cache without calling GitHub again
    let cred1_cached = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve #2 (cached)");
    assert_eq!(cred1_cached.token.as_str(), "ghs_install_token_1");
    assert_eq!(call_count.load(Ordering::SeqCst), 1);

    // 3. Explicit invalidation clears cached installation token and forces a fresh exchange
    resolver
        .invalidate(SourceControlProviderKind::Github, "github.com")
        .await;
    let cred2 = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve #3 (post-invalidate)");
    assert_eq!(cred2.token.as_str(), "ghs_install_token_short_lived");
    assert_eq!(call_count.load(Ordering::SeqCst), 2);

    // 4. Token #2 has <5 minutes remaining -> next resolve proactively refreshes!
    let cred3 = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve #4 (proactive pre-expiry refresh)");
    assert_eq!(cred3.token.as_str(), "ghs_install_token_refreshed");
    assert_eq!(call_count.load(Ordering::SeqCst), 3);

    // 5. Token #3 has 60 minutes remaining -> subsequent resolve uses cache
    let cred3_cached = resolver
        .resolve(&db, &secrets, SourceControlProviderKind::Github, "github.com")
        .await
        .expect("resolve #5 (cached refreshed token)");
    assert_eq!(cred3_cached.token.as_str(), "ghs_install_token_refreshed");
    assert_eq!(call_count.load(Ordering::SeqCst), 3);

    // 6. SourceControlManager::test_connection invalidates and verifies github_app auth
    let mut manager = SourceControlManager::default();
    manager.credentials = resolver;
    let probe = manager
        .test_connection(&db, &secrets, SourceControlProviderKind::Github, "github.com", None)
        .await;
    assert!(probe.ok, "test_connection should succeed: {}", probe.detail);
    assert_eq!(probe.source.as_deref(), Some("github_app"));
    assert_eq!(call_count.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn github_app_error_cases_return_actionable_errors() {
    let kp = test_rsa_keypair();
    let db = init_memory_db().await.expect("init memory db");
    let secrets = Arc::new(SecretStore::ephemeral());
    secrets
        .create_secret(&db, "valid-pem", &kp.pkcs1_pem, "Valid PEM")
        .await
        .unwrap();
    secrets
        .create_secret(&db, "bad-pem", "not-a-valid-pem-key", "Invalid PEM")
        .await
        .unwrap();

    let resolver = CredentialResolver::default();

    // Missing App ID
    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "missing-app.example.com",
        "github_app",
        "{{secret:valid-pem}}",
        None,
        Some("12345"),
        true,
    )
    .await
    .unwrap();
    let err = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::Github,
            "missing-app.example.com",
        )
        .await
        .err()
        .expect("missing app_id must fail");
    assert_eq!(err.kind, SourceControlErrorKind::InvalidConfig);
    assert!(err.message.contains("App ID"));

    // Invalid App ID with whitespace
    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "bad-app.example.com",
        "github_app",
        "{{secret:valid-pem}}",
        Some("bad app id"),
        Some("12345"),
        true,
    )
    .await
    .unwrap();
    let err = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::Github,
            "bad-app.example.com",
        )
        .await
        .err()
        .expect("whitespace app_id must fail");
    assert_eq!(err.kind, SourceControlErrorKind::InvalidConfig);
    assert!(err.message.contains("Invalid GitHub App ID"));

    // Missing Installation ID
    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "missing-inst.example.com",
        "github_app",
        "{{secret:valid-pem}}",
        Some("12345"),
        None,
        true,
    )
    .await
    .unwrap();
    let err = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::Github,
            "missing-inst.example.com",
        )
        .await
        .err()
        .expect("missing installation_id must fail");
    assert_eq!(err.kind, SourceControlErrorKind::InvalidConfig);
    assert!(err.message.contains("Installation ID"));

    // Non-numeric / zero Installation ID
    for bad_inst in ["not-a-number", "0"] {
        upsert_source_control_config_with_app(
            &db,
            SourceControlProviderKind::Github,
            "bad-inst.example.com",
            "github_app",
            "{{secret:valid-pem}}",
            Some("12345"),
            Some(bad_inst),
            true,
        )
        .await
        .unwrap();
        let err = resolver
            .resolve(
                &db,
                &secrets,
                SourceControlProviderKind::Github,
                "bad-inst.example.com",
            )
            .await
            .err()
            .expect("invalid installation_id must fail");
        assert_eq!(err.kind, SourceControlErrorKind::InvalidConfig);
        assert!(err.message.contains("positive numeric ID"));
    }

    // Missing private key token_ref
    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "missing-pem.example.com",
        "github_app",
        "",
        Some("12345"),
        Some("67890"),
        true,
    )
    .await
    .unwrap();
    let err = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::Github,
            "missing-pem.example.com",
        )
        .await
        .err()
        .expect("empty token_ref must fail");
    assert_eq!(err.kind, SourceControlErrorKind::MissingCredential);
    assert!(err.message.contains("private key"));

    // Invalid PEM content
    upsert_source_control_config_with_app(
        &db,
        SourceControlProviderKind::Github,
        "bad-pem.example.com",
        "github_app",
        "{{secret:bad-pem}}",
        Some("12345"),
        Some("67890"),
        true,
    )
    .await
    .unwrap();
    let err = resolver
        .resolve(
            &db,
            &secrets,
            SourceControlProviderKind::Github,
            "bad-pem.example.com",
        )
        .await
        .err()
        .expect("invalid PEM must fail");
    assert_eq!(err.kind, SourceControlErrorKind::InvalidConfig);
    assert!(err.message.contains("PEM"));

    // HTTP error responses from GitHub token exchange endpoint (401, 403, 404, 429)
    let base_url = spawn_mock_github_app_server(|_method, path, _headers, _body| {
        if path.contains("/101/") {
            (401, vec![], json!({ "message": "Bad credentials" }))
        } else if path.contains("/103/") {
            (403, vec![], json!({ "message": "App suspended" }))
        } else if path.contains("/104/") {
            (404, vec![], json!({ "message": "Not Found" }))
        } else {
            (
                429,
                vec![("Retry-After".to_string(), "42".to_string())],
                json!({ "message": "Rate limit exceeded" }),
            )
        }
    })
    .await;
    let http_resolver = CredentialResolver::with_github_api_base_override(&base_url);

    let cases = [
        ("101", SourceControlErrorKind::Unauthenticated, None),
        ("103", SourceControlErrorKind::Forbidden, None),
        ("104", SourceControlErrorKind::NotFound, None),
        ("129", SourceControlErrorKind::RateLimited, Some(42)),
    ];
    for (inst_id, expected_kind, expected_retry) in cases {
        let host = format!("err-{}.example.com", inst_id);
        upsert_source_control_config_with_app(
            &db,
            SourceControlProviderKind::Github,
            &host,
            "github_app",
            "{{secret:valid-pem}}",
            Some("12345"),
            Some(inst_id),
            true,
        )
        .await
        .unwrap();
        let err = http_resolver
            .resolve(&db, &secrets, SourceControlProviderKind::Github, &host)
            .await
            .err()
            .expect("HTTP error must fail");
        assert_eq!(err.kind, expected_kind, "unexpected kind for {}", inst_id);
        assert_eq!(err.retry_after_secs, expected_retry);
    }
}
