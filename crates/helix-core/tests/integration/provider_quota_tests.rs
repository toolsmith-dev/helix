use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{TimeZone, Utc};
use helix_core::models::AgentConnection;
use helix_core::provider_quota::{
    compute_backoff_secs, detect_provider_for_agent, parse_claude_usage_response,
    parse_codex_usage_response, parse_gemini_quota_response, parse_rate_limit_headers,
    read_codex_quota_from_local_sessions, ProviderQuotaConfig, ProviderQuotaKind,
    ProviderQuotaService, QuotaStatus,
};
use helix_core::service::HeadlessPermissionPolicy;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("{}_{}", prefix, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn parses_claude_usage_windows_and_statuses() {
    let now = Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap();
    let payload = json!({
        "five_hour": {
            "utilization": 84.5,
            "resets_at": "2026-12-22T14:30:00Z"
        },
        "seven_day": {
            "utilization": 32.0,
            "resets_at": "2026-12-28T00:00:00Z"
        }
    });

    let snap = parse_claude_usage_response(&payload, Some("Max".to_string()), now);
    assert_eq!(snap.provider, ProviderQuotaKind::Claude);
    assert_eq!(snap.plan.as_deref(), Some("Max"));
    assert_eq!(snap.status, QuotaStatus::Warning);
    assert_eq!(snap.windows.len(), 2);
    assert_eq!(snap.primary_used_percent, Some(84.5));
    assert_eq!(snap.primary_remaining_percent, Some(15.5));
    assert_eq!(snap.windows[0].reset_in_seconds, Some(9000));
}

#[test]
fn parses_anthropic_rate_limit_headers() {
    let now = Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap();
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("anthropic-ratelimit-requests-limit", "100".parse().unwrap());
    headers.insert(
        "anthropic-ratelimit-requests-remaining",
        "25".parse().unwrap(),
    );
    headers.insert(
        "anthropic-ratelimit-requests-reset",
        "2026-12-22T12:10:00Z".parse().unwrap(),
    );

    let windows = parse_rate_limit_headers(&headers, now);
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0].used_percent, 75.0);
    assert_eq!(windows[0].remaining_percent, 25.0);
    assert_eq!(windows[0].limit, Some(100));
    assert_eq!(windows[0].remaining, Some(25));
    assert_eq!(windows[0].reset_in_seconds, Some(600));
}

#[test]
fn parses_codex_usage_and_local_session_logs() {
    let now = Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap();
    let payload = json!({
        "plan_type": "plus",
        "rate_limit": {
            "primary_window": {
                "used_percent": 40.0,
                "limit_window_seconds": 18000,
                "reset_after_seconds": 3600
            },
            "secondary_window": {
                "used_percent": 15.0,
                "limit_window_seconds": 604800,
                "reset_after_seconds": 200000
            }
        }
    });

    let snap = parse_codex_usage_response(&payload, now);
    assert_eq!(snap.provider, ProviderQuotaKind::Codex);
    assert_eq!(snap.plan.as_deref(), Some("plus"));
    assert_eq!(snap.status, QuotaStatus::Ok);
    assert_eq!(snap.windows.len(), 2);
    assert_eq!(snap.windows[0].label, "5-hour window");
    assert_eq!(snap.windows[0].remaining_percent, 60.0);
    assert_eq!(snap.windows[1].label, "7-day window");

    // Local session log inspection
    let tmp = unique_temp_dir("helix_codex_quota");
    let sessions_dir = tmp.join("sessions").join("2026").join("12");
    std::fs::create_dir_all(&sessions_dir).unwrap();
    let log_file = sessions_dir.join("rollout-test.jsonl");
    let line = json!({
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "primary": {
                    "used_percent": 99.8,
                    "window_minutes": 300,
                    "resets_at": "2026-12-22T15:00:00Z"
                }
            }
        }
    });
    std::fs::write(&log_file, format!("{}\n", line)).unwrap();

    let local_snap = read_codex_quota_from_local_sessions(&tmp, now).expect("should parse local log");
    assert_eq!(local_snap.source, "session_logs");
    assert_eq!(local_snap.status, QuotaStatus::Exhausted);
    assert_eq!(local_snap.primary_used_percent, Some(99.8));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn parses_gemini_buckets_response() {
    let now = Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap();
    let payload = json!({
        "tier": "Pro",
        "buckets": [
            {
                "modelId": "gemini-2.5-pro",
                "remainingFraction": 0.65,
                "resetTime": "2026-12-22T18:00:00Z"
            },
            {
                "modelId": "gemini-2.5-flash",
                "remainingFraction": 0.90,
                "resetTime": "2026-12-22T18:00:00Z"
            }
        ]
    });

    let snap = parse_gemini_quota_response(&payload, ProviderQuotaKind::Gemini, now);
    assert_eq!(snap.provider, ProviderQuotaKind::Gemini);
    assert_eq!(snap.plan.as_deref(), Some("Pro"));
    assert_eq!(snap.windows.len(), 2);
    assert_eq!(snap.primary_used_percent, Some(35.0));
    assert_eq!(snap.primary_remaining_percent, Some(65.0));
}

#[test]
fn detects_provider_from_agent_connection_and_checks_permission_policy() {
    let now = Utc::now();
    let claude_agent = AgentConnection {
        id: "a1".into(),
        name: "Claude Code".into(),
        transport: "stdio".into(),
        config: json!({ "command": "claude-code-acp", "args": [] }).to_string(),
        is_default: true,
        default_config_options: "{}".into(),
        created_at: now,
        agent_kind: None,
    };
    assert_eq!(
        detect_provider_for_agent(&claude_agent),
        Some(ProviderQuotaKind::Claude)
    );

    let agy_agent = AgentConnection {
        id: "a2".into(),
        name: "My Custom".into(),
        transport: "stdio".into(),
        config: json!({ "command": "agy", "args": ["--acp"] }).to_string(),
        is_default: false,
        default_config_options: "{}".into(),
        created_at: now,
        agent_kind: None,
    };
    assert_eq!(
        detect_provider_for_agent(&agy_agent),
        Some(ProviderQuotaKind::Antigravity)
    );

    let read_only = HeadlessPermissionPolicy::parse("read-only").unwrap();
    assert!(read_only.allows(Some("read"), "read_file"));
    assert!(!read_only.allows(Some("execute"), "bash"));

    let allow_list = HeadlessPermissionPolicy::parse("allow:read_file,grep").unwrap();
    assert!(allow_list.allows(None, "read_file"));
    assert!(!allow_list.allows(None, "write_file"));

    assert!(HeadlessPermissionPolicy::parse("invalid-policy").is_err());
}

#[tokio::test]
async fn service_caches_results_and_backs_off_on_http_429() {
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = hits.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let call_num = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).await;

            let response = if call_num == 1 {
                let body = json!({
                    "five_hour": { "utilization": 28.0, "resets_at": "2026-12-22T20:00:00Z" }
                })
                .to_string();
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            } else {
                let body = r#"{"error":"rate limited"}"#;
                format!(
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            };
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });

    let tmp_home = unique_temp_dir("helix_quota_home");
    let claude_dir = tmp_home.join(".claude");
    std::fs::create_dir_all(&claude_dir).unwrap();
    std::fs::write(
        claude_dir.join(".credentials.json"),
        json!({ "claudeAiOauth": { "accessToken": "test-token", "subscriptionType": "Pro" } })
            .to_string(),
    )
    .unwrap();

    let cfg = ProviderQuotaConfig {
        home_dir: Some(tmp_home.clone()),
        cache_ttl: Duration::from_secs(60),
        initial_backoff: Duration::from_secs(30),
        max_backoff: Duration::from_secs(300),
        claude_endpoint: Some(format!("http://{addr}/api/oauth/usage")),
        codex_endpoint: None,
        gemini_endpoint: None,
        antigravity_endpoint: None,
        snapshot_override_file: None,
    };
    assert_eq!(compute_backoff_secs(&cfg, 1), 30);
    assert_eq!(compute_backoff_secs(&cfg, 2), 60);

    let svc = ProviderQuotaService::new(cfg);

    // 1st call hits mock HTTP server.
    let first = svc.get_provider_snapshot(ProviderQuotaKind::Claude, false).await;
    assert_eq!(first.status, QuotaStatus::Ok);
    assert!(!first.cached);
    assert_eq!(first.primary_used_percent, Some(28.0));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // 2nd call within TTL returns cached snapshot without hitting HTTP.
    let second = svc.get_provider_snapshot(ProviderQuotaKind::Claude, false).await;
    assert!(second.cached);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // 3rd call with force_refresh hits mock HTTP, receives 429 + Retry-After: 120.
    let third = svc.get_provider_snapshot(ProviderQuotaKind::Claude, true).await;
    assert_eq!(third.status, QuotaStatus::RateLimited);
    assert!(third.backoff_until.is_some());
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // 4th call during active backoff MUST NOT hit HTTP even with force_refresh=true.
    let fourth = svc.get_provider_snapshot(ProviderQuotaKind::Claude, true).await;
    assert_eq!(fourth.status, QuotaStatus::RateLimited);
    assert!(fourth.cached);
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    server_task.abort();
    let _ = std::fs::remove_dir_all(&tmp_home);
}
