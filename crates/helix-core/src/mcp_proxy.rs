use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

pub const STDIO_PROXY_FLAG: &str = "--mcp-stdio-proxy";
pub const STDIO_PROXY_BEARER_ENV: &str = "HELIX_MCP_BEARER_TOKEN";

/// Scans process arguments for `--mcp-stdio-proxy <url>`.
pub fn parse_stdio_proxy_arg() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == STDIO_PROXY_FLAG {
            return args.next().filter(|u| !u.trim().is_empty());
        }
        if let Some(rest) = arg.strip_prefix(&format!("{}=", STDIO_PROXY_FLAG)) {
            if !rest.trim().is_empty() {
                return Some(rest.to_string());
            }
        }
    }
    None
}

/// Builds an ACP `mcpServers` descriptor for a Helix-hosted HTTP MCP server.
/// When the connected ACP agent advertises `mcpCapabilities.http`, uses native HTTP;
/// otherwise bridges via `stdio` using `<current_exe> --mcp-stdio-proxy <url>`.
pub fn build_internal_mcp_descriptor(name: &str, url: &str, supports_http: bool) -> Value {
    build_internal_mcp_descriptor_with_bearer(name, url, None, supports_http)
}

/// Builds an ACP `mcpServers` descriptor with an optional `Authorization: Bearer <token>`
/// header (for HTTP) or `HELIX_MCP_BEARER_TOKEN` environment variable (for stdio proxy).
pub fn build_internal_mcp_descriptor_with_bearer(
    name: &str,
    url: &str,
    bearer_token: Option<&str>,
    supports_http: bool,
) -> Value {
    let token_opt = bearer_token.map(str::trim).filter(|s| !s.is_empty());
    let headers = match token_opt {
        Some(tok) => json!([{ "name": "Authorization", "value": format!("Bearer {}", tok) }]),
        None => json!([]),
    };

    if supports_http {
        return json!({
            "type": "http",
            "name": name,
            "url": url,
            "headers": headers
        });
    }

    let env = match token_opt {
        Some(tok) => json!([{ "name": STDIO_PROXY_BEARER_ENV, "value": tok }]),
        None => json!([]),
    };

    if let Ok(exe) = std::env::current_exe() {
        return json!({
            "type": "stdio",
            "name": name,
            "command": exe.to_string_lossy().to_string(),
            "args": [STDIO_PROXY_FLAG, url],
            "env": env
        });
    }

    json!({
        "type": "http",
        "name": name,
        "url": url,
        "headers": headers
    })
}

async fn write_line<W: AsyncWrite + Unpin>(writer: &mut W, line: &str) -> Result<(), String> {
    writer
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("Failed writing proxy stdout: {}", e))?;
    writer
        .write_all(b"\n")
        .await
        .map_err(|e| format!("Failed writing proxy newline: {}", e))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("Failed flushing proxy stdout: {}", e))?;
    Ok(())
}

/// Bridges newline-delimited JSON-RPC over `reader`/`writer` to a Helix HTTP MCP endpoint.
/// Reads the bearer token from `HELIX_MCP_BEARER_TOKEN` when present.
pub async fn run_stdio_proxy_io<R, W>(
    url: &str,
    reader: R,
    writer: W,
) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let env_token = std::env::var(STDIO_PROXY_BEARER_ENV).ok();
    let token = env_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    run_stdio_proxy_io_with_token(url, token, reader, writer).await
}

/// Same as `run_stdio_proxy_io`, with an explicit bearer token (used by tests and callers
/// that manage the token themselves).
pub async fn run_stdio_proxy_io_with_token<R, W>(
    url: &str,
    bearer_token: Option<&str>,
    reader: R,
    mut writer: W,
) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let client = reqwest::Client::new();
    let mut lines = BufReader::new(reader).lines();

    while let Some(raw_line) = lines
        .next_line()
        .await
        .map_err(|e| format!("Failed reading proxy stdin: {}", e))?
    {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req_id = serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|v| v.get("id").cloned())
            .filter(|id| !id.is_null());

        let mut req_builder = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(tok) = bearer_token.map(str::trim).filter(|s| !s.is_empty()) {
            req_builder = req_builder.header("Authorization", format!("Bearer {}", tok));
        }
        let resp = req_builder.body(trimmed.to_string()).send().await;

        match resp {
            Ok(r) => {
                let status = r.status();
                let body = r.text().await.unwrap_or_default();
                let body_trimmed = body.trim();
                if status == reqwest::StatusCode::ACCEPTED
                    || body_trimmed.is_empty()
                    || req_id.is_none()
                {
                    continue;
                }
                if !status.is_success() {
                    if let Some(id) = req_id {
                        let err_line = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32603,
                                "message": format!("HTTP {} from MCP endpoint: {}", status, body_trimmed),
                            }
                        })
                        .to_string();
                        write_line(&mut writer, &err_line).await?;
                    }
                    continue;
                }

                let compact = match serde_json::from_str::<Value>(body_trimmed) {
                    Ok(v) => v.to_string(),
                    Err(_) => body_trimmed.replace(['\r', '\n'], " "),
                };
                write_line(&mut writer, &compact).await?;
            }
            Err(err) => {
                if let Some(id) = req_id {
                    let err_line = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32603,
                            "message": format!("MCP proxy HTTP error: {}", err),
                        }
                    })
                    .to_string();
                    write_line(&mut writer, &err_line).await?;
                }
            }
        }
    }

    Ok(())
}

pub async fn run_stdio_proxy_stdio(url: &str) -> Result<(), String> {
    run_stdio_proxy_io(url, tokio::io::stdin(), tokio::io::stdout()).await
}

pub fn run_stdio_proxy_blocking(url: &str) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime for MCP stdio proxy");
    if let Err(err) = rt.block_on(run_stdio_proxy_stdio(url)) {
        eprintln!("helix mcp stdio proxy error: {}", err);
    }
}
