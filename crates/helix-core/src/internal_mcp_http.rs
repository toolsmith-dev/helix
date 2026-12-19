use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

pub const MAX_INTERNAL_MCP_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub const BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

pub type InternalMcpHandler = Arc<
    dyn Fn(String, Vec<u8>) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync,
>;

pub struct InternalMcpHttpServer {
    pub port: u16,
    pub token: Arc<str>,
}

impl InternalMcpHttpServer {
    pub async fn start(handler: InternalMcpHandler) -> Result<Arc<Self>, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind internal MCP server: {}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read internal MCP addr: {}", e))?
            .port();
        let token: Arc<str> = Arc::from(format!(
            "{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        ));

        let token_srv = Arc::clone(&token);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let token_conn = Arc::clone(&token_srv);
                let handler_conn = Arc::clone(&handler);
                tokio::spawn(async move {
                    let _ = handle_connection(stream, port, &token_conn, handler_conn).await;
                });
            }
        });

        Ok(Arc::new(Self { port, token }))
    }

    pub fn bearer_token(&self) -> &str {
        &self.token
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn host_allowed(host: &str, port: u16) -> bool {
    let trimmed = host.trim().to_ascii_lowercase();
    let expected_ip = format!("127.0.0.1:{}", port);
    let expected_lh = format!("localhost:{}", port);
    trimmed == expected_ip
        || trimmed == expected_lh
        || trimmed == "127.0.0.1"
        || trimmed == "localhost"
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: Option<&str>,
    body: &str,
) -> Result<(), String> {
    let mut header = format!("HTTP/1.1 {} {}\r\n", status, reason);
    if let Some(ct) = content_type {
        header.push_str(&format!("Content-Type: {}\r\n", ct));
    }
    header.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));

    let write_fut = async {
        stream
            .write_all(header.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        if !body.is_empty() {
            stream
                .write_all(body.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
        }
        stream.flush().await.map_err(|e| e.to_string())
    };

    tokio::time::timeout(WRITE_TIMEOUT, write_fut)
        .await
        .map_err(|_| "Timed out writing internal MCP response".to_string())?
}

async fn handle_connection(
    mut stream: TcpStream,
    port: u16,
    expected_token: &str,
    handler: InternalMcpHandler,
) -> Result<(), String> {
    let mut reader = BufReader::new(&mut stream);

    let read_head = tokio::time::timeout(HEADER_READ_TIMEOUT, async {
        let mut request_line = String::new();
        let n = reader
            .read_line(&mut request_line)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(None);
        }

        let mut headers: Vec<(String, String)> = Vec::new();
        let mut total_header_bytes = request_line.len();
        loop {
            let mut line = String::new();
            let hn = reader
                .read_line(&mut line)
                .await
                .map_err(|e| e.to_string())?;
            if hn == 0 || line.trim().is_empty() {
                break;
            }
            total_header_bytes += hn;
            if total_header_bytes > 32 * 1024 {
                return Err("HTTP headers too large".to_string());
            }
            if let Some((k, v)) = line.split_once(':') {
                headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
            }
        }
        Ok(Some((request_line, headers)))
    })
    .await;

    let head = match read_head {
        Ok(Ok(Some(h))) => h,
        Ok(Ok(None)) => return Ok(()),
        Ok(Err(_)) => {
            let _ = write_response(&mut stream, 431, "Request Header Fields Too Large", None, "")
                .await;
            return Ok(());
        }
        Err(_) => {
            let _ = write_response(&mut stream, 408, "Request Timeout", None, "").await;
            return Ok(());
        }
    };

    let (request_line, headers) = head;
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        let _ = write_response(&mut stream, 400, "Bad Request", None, "").await;
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1].to_string();

    if method != "POST" {
        let _ = write_response(&mut stream, 405, "Method Not Allowed", None, "").await;
        return Ok(());
    }

    let get_header = |name: &str| -> Option<&str> {
        headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    };

    if get_header("origin").is_some() {
        let _ = write_response(&mut stream, 403, "Forbidden", None, "").await;
        return Ok(());
    }

    if let Some(host) = get_header("host") {
        if !host_allowed(host, port) {
            let _ = write_response(&mut stream, 403, "Forbidden", None, "").await;
            return Ok(());
        }
    }

    let auth_ok = get_header("authorization")
        .and_then(|v| {
            let trimmed = v.trim();
            if trimmed.len() >= 7 && trimmed.as_bytes()[..7].eq_ignore_ascii_case(b"bearer ") {
                trimmed.get(7..).map(str::trim)
            } else {
                None
            }
        })
        .map(|tok| constant_time_eq(tok.as_bytes(), expected_token.as_bytes()))
        .unwrap_or(false);

    if !auth_ok {
        let _ = write_response(&mut stream, 401, "Unauthorized", None, "").await;
        return Ok(());
    }

    if get_header("transfer-encoding").is_some() {
        let _ = write_response(&mut stream, 501, "Not Implemented", None, "").await;
        return Ok(());
    }

    let Some(cl_raw) = get_header("content-length") else {
        let _ = write_response(&mut stream, 411, "Length Required", None, "").await;
        return Ok(());
    };
    let Ok(content_length) = cl_raw.parse::<usize>() else {
        let _ = write_response(&mut stream, 400, "Bad Request", None, "").await;
        return Ok(());
    };
    if content_length > MAX_INTERNAL_MCP_BODY_BYTES {
        let _ = write_response(&mut stream, 413, "Payload Too Large", None, "").await;
        return Ok(());
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        let body_res = tokio::time::timeout(BODY_READ_TIMEOUT, reader.read_exact(&mut body)).await;
        match body_res {
            Ok(Ok(_)) => {}
            Ok(Err(_)) => {
                let _ = write_response(&mut stream, 400, "Bad Request", None, "").await;
                return Ok(());
            }
            Err(_) => {
                let _ = write_response(&mut stream, 408, "Request Timeout", None, "").await;
                return Ok(());
            }
        }
    }

    drop(reader);

    match (handler)(target, body).await {
        Some(json) => {
            write_response(&mut stream, 200, "OK", Some("application/json"), &json).await
        }
        None => write_response(&mut stream, 202, "Accepted", None, "").await,
    }
}
