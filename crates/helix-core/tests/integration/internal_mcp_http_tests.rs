use helix_core::internal_mcp_http::{
    constant_time_eq, InternalMcpHttpServer, MAX_BODY_BYTES, MAX_HEADER_BYTES,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

async fn send_raw(port: u16, raw: &[u8]) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect to internal mcp http server");
    stream.write_all(raw).await.expect("write raw request");
    stream.flush().await.expect("flush raw request");
    let mut resp = Vec::new();
    let _ = stream.read_to_end(&mut resp).await;
    String::from_utf8_lossy(&resp).into_owned()
}

fn status_code(resp: &str) -> u16 {
    resp.lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

#[test]
fn constant_time_eq_compares_correctly() {
    assert!(constant_time_eq(b"abc123", b"abc123"));
    assert!(!constant_time_eq(b"abc123", b"abc124"));
    assert!(!constant_time_eq(b"abc123", b"abc12"));
    assert!(!constant_time_eq(b"", b"a"));
    assert!(constant_time_eq(b"", b""));
}

#[tokio::test]
async fn internal_mcp_http_enforces_security_and_protocol_invariants() {
    let srv = InternalMcpHttpServer::start("Test", |_target, body| async move {
        let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        Some(
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "ok": true }
            })
            .to_string(),
        )
    })
    .await
    .expect("start test server");

    let port = srv.port();
    let token = srv.bearer_token();
    assert_eq!(token.len(), 64);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit()));

    let valid_body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

    // 1. Non-POST methods -> 405 Method Not Allowed (including OPTIONS; no CORS headers)
    for method in ["GET", "OPTIONS", "PUT", "DELETE"] {
        let raw = format!(
            "{} /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\n\r\n",
            method, port, token
        );
        let resp = send_raw(port, raw.as_bytes()).await;
        assert_eq!(status_code(&resp), 405, "expected 405 for {}", method);
        assert!(
            !resp.to_ascii_lowercase().contains("access-control-allow-origin"),
            "must not emit CORS headers for {}",
            method
        );
    }

    // 2. Origin header -> 403 Forbidden
    let origin_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
        port, token, valid_body.len(), valid_body
    );
    let resp = send_raw(port, origin_req.as_bytes()).await;
    assert_eq!(status_code(&resp), 403);

    // 3. Invalid or missing Host header -> 403 Forbidden
    for bad_host in ["evil.com", "127.0.0.1.evil.com", "localhost.evil.com", "127.0.0.1:abc"] {
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
            bad_host, token, valid_body.len(), valid_body
        );
        let resp = send_raw(port, raw.as_bytes()).await;
        assert_eq!(status_code(&resp), 403, "expected 403 for Host: {}", bad_host);
    }
    let missing_host = format!(
        "POST /mcp HTTP/1.1\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
        token, valid_body.len(), valid_body
    );
    assert_eq!(status_code(&send_raw(port, missing_host.as_bytes()).await), 403);

    // 4. Missing or invalid Authorization -> 401 Unauthorized
    let no_auth = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: {}\r\n\r\n{}",
        port, valid_body.len(), valid_body
    );
    assert_eq!(status_code(&send_raw(port, no_auth.as_bytes()).await), 401);

    let wrong_auth = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer wrong-token\r\nContent-Length: {}\r\n\r\n{}",
        port, valid_body.len(), valid_body
    );
    assert_eq!(status_code(&send_raw(port, wrong_auth.as_bytes()).await), 401);

    // 5. Transfer-Encoding -> 501 Not Implemented
    let chunked = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        port, token
    );
    assert_eq!(status_code(&send_raw(port, chunked.as_bytes()).await), 501);

    // 6. Missing Content-Length -> 411 Length Required
    let no_cl = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n\r\n",
        port, token
    );
    assert_eq!(status_code(&send_raw(port, no_cl.as_bytes()).await), 411);

    // 7. Body > 1 MiB -> 413 Payload Too Large
    let too_big_body = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n",
        port,
        token,
        MAX_BODY_BYTES + 1
    );
    assert_eq!(status_code(&send_raw(port, too_big_body.as_bytes()).await), 413);

    // 8. Headers > 32 KiB -> 431 Request Header Fields Too Large
    let big_val = "x".repeat(MAX_HEADER_BYTES + 128);
    let too_big_headers = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nX-Pad: {}\r\nContent-Length: 2\r\n\r\n{{}}",
        port, token, big_val
    );
    assert_eq!(status_code(&send_raw(port, too_big_headers.as_bytes()).await), 431);

    // 9. Valid request with localhost Host -> 200 OK
    let valid_localhost = format!(
        "POST /mcp HTTP/1.1\r\nHost: localhost:{}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
        port, token, valid_body.len(), valid_body
    );
    let ok_resp = send_raw(port, valid_localhost.as_bytes()).await;
    assert_eq!(status_code(&ok_resp), 200);
    assert!(!ok_resp.to_ascii_lowercase().contains("access-control-allow-origin"));
    let (_, ok_body) = ok_resp.split_once("\r\n\r\n").unwrap();
    let parsed: Value = serde_json::from_str(ok_body).unwrap();
    assert_eq!(parsed["id"], 1);
    assert_eq!(parsed["result"]["ok"], true);

    // 10. JSON-RPC notifications -> 202 Accepted with empty body
    for notif in [
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        r#"{"jsonrpc":"2.0","id":99,"method":"notifications/cancelled"}"#,
        r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
        r#"{"jsonrpc":"2.0","method":"ping"}"#,
    ] {
        let notif_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
            port, token, notif.len(), notif
        );
        let resp = send_raw(port, notif_req.as_bytes()).await;
        assert_eq!(status_code(&resp), 202, "expected 202 for notification {}", notif);
        let (_, body) = resp.split_once("\r\n\r\n").unwrap();
        assert!(body.is_empty(), "expected empty body for 202 notification");
    }
}
