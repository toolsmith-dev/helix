use std::time::Duration;

use serde_json::{json, Value};

use crate::db::Db;
use crate::desktop::{ScreenStatus, ScreenWsConnectionInfo};
use crate::service::{self, AcpSessionManager};
use crate::worker::remote_session::{resolve_peer_endpoint_for_session, ResolvedPeerEndpoint};
use crate::worker_nodes;

const SCREEN_PEER_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const SCREEN_PEER_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct RemoteScreenTarget {
    pub endpoint: ResolvedPeerEndpoint,
    pub remote_session_id: String,
    pub worker_name: String,
}

fn build_screen_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(SCREEN_PEER_CONNECT_TIMEOUT)
        .timeout(SCREEN_PEER_REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to build HTTP client for remote screen: {}", e))
}

fn with_peer_auth(
    req: reqwest::RequestBuilder,
    endpoint: &ResolvedPeerEndpoint,
) -> reqwest::RequestBuilder {
    let mut req = req.header("Authorization", format!("Bearer {}", endpoint.peer_token));
    if let Some(ref dev_id) = endpoint.peer_device_id {
        if !dev_id.trim().is_empty() {
            req = req.header("X-Helix-Device-Id", dev_id.trim());
        }
    }
    req
}

fn build_peer_screen_http_url(
    peer_http_url: &str,
    remote_session_id: &str,
    suffix: Option<&str>,
) -> Result<String, String> {
    let mut parsed = url::Url::parse(peer_http_url.trim())
        .map_err(|e| format!("Invalid peer URL '{}': {}", peer_http_url, e))?;
    {
        let mut segs = parsed
            .path_segments_mut()
            .map_err(|_| format!("Peer URL '{}' cannot be a base", peer_http_url))?;
        segs.pop_if_empty();
        segs.push("api");
        segs.push("sessions");
        segs.push(remote_session_id);
        segs.push("screen");
        if let Some(extra) = suffix {
            segs.push(extra);
        }
    }
    Ok(parsed.to_string())
}

pub fn build_peer_screen_ws_url(
    peer_http_url: &str,
    remote_session_id: &str,
    ticket: Option<&str>,
    token: Option<&str>,
    device_id: Option<&str>,
) -> Result<String, String> {
    let mut parsed = url::Url::parse(peer_http_url.trim())
        .map_err(|e| format!("Invalid peer URL '{}': {}", peer_http_url, e))?;
    let ws_scheme = match parsed.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" => "ws",
        other => {
            return Err(format!(
                "Unsupported peer URL scheme '{}' for screen WebSocket",
                other
            ));
        }
    };
    parsed
        .set_scheme(ws_scheme)
        .map_err(|_| format!("Failed to switch peer URL '{}' to WebSocket scheme", peer_http_url))?;
    {
        let mut segs = parsed
            .path_segments_mut()
            .map_err(|_| format!("Peer URL '{}' cannot be a base", peer_http_url))?;
        segs.pop_if_empty();
        segs.push("api");
        segs.push("sessions");
        segs.push(remote_session_id);
        segs.push("screen");
        segs.push("ws");
    }
    parsed.set_query(None);
    {
        let mut pairs = parsed.query_pairs_mut();
        if let Some(t) = ticket.map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("ticket", t);
        } else {
            if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
                pairs.append_pair("token", tok);
            }
            if let Some(dev) = device_id.map(str::trim).filter(|s| !s.is_empty()) {
                pairs.append_pair("deviceId", dev);
            }
        }
    }
    Ok(parsed.to_string())
}

fn decorate_remote_status(
    mut status: ScreenStatus,
    local_session_id: &str,
    worker_name: String,
) -> ScreenStatus {
    status.remote = Some(true);
    status.worker_name = Some(worker_name);
    status.ws_path = Some(format!("/api/sessions/{}/screen/ws", local_session_id));
    status
}

fn extract_peer_error(status: reqwest::StatusCode, body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
            if !err.trim().is_empty() {
                return err.trim().to_string();
            }
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("Remote worker screen request failed (HTTP {})", status)
    } else {
        format!(
            "Remote worker screen request failed (HTTP {}): {}",
            status, trimmed
        )
    }
}

/// Resolves the remote worker target if `session_id` is bound to a remote worker node.
pub async fn resolve_remote_screen_target(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> Result<Option<RemoteScreenTarget>, String> {
    let Ok(session) = service::get_session(db, session_id.to_string()).await else {
        return Ok(None);
    };
    let Some(node_id) = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };

    let node = worker_nodes::get_worker_node(db, node_id).await?;
    let worker_name = node.name.clone();
    let endpoint = resolve_peer_endpoint_for_session(db, acp_manager, &node, &session.id).await?;
    let remote_session_id = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&session.id)
        .to_string();

    Ok(Some(RemoteScreenTarget {
        endpoint,
        remote_session_id,
        worker_name,
    }))
}

pub async fn request_peer_ws_ticket(
    endpoint: &ResolvedPeerEndpoint,
) -> Result<Option<String>, String> {
    let client = build_screen_http_client()?;
    let ticket_url = format!(
        "{}/api/auth/ws-ticket",
        endpoint.peer_url.trim_end_matches('/')
    );
    let resp = with_peer_auth(client.post(&ticket_url), endpoint)
        .send()
        .await
        .map_err(|e| format!("Failed to request WS ticket from {}: {}", ticket_url, e))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Peer WS ticket request failed (HTTP {}): {}",
            status, body
        ));
    }
    let json_val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid peer WS ticket response: {}", e))?;
    let ticket = json_val
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| "Peer WS ticket response missing 'ticket' field".to_string())?;
    Ok(Some(ticket))
}

async fn fetch_remote_screen_status(
    target: &RemoteScreenTarget,
    local_session_id: &str,
) -> Result<ScreenStatus, String> {
    let client = build_screen_http_client()?;
    let url = build_peer_screen_http_url(&target.endpoint.peer_url, &target.remote_session_id, None)?;
    let resp = with_peer_auth(client.get(&url), &target.endpoint)
        .send()
        .await
        .map_err(|e| format!("Failed to reach remote worker screen endpoint {}: {}", url, e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(extract_peer_error(status, &body));
    }
    let status: ScreenStatus = resp
        .json()
        .await
        .map_err(|e| format!("Invalid remote screen status payload: {}", e))?;
    Ok(decorate_remote_status(
        status,
        local_session_id,
        target.worker_name.clone(),
    ))
}

pub async fn screen_get_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> Result<ScreenStatus, String> {
    if let Some(target) = resolve_remote_screen_target(db, acp_manager, session_id).await? {
        return fetch_remote_screen_status(&target, session_id).await;
    }
    Ok(acp_manager
        .desktop_manager
        .get_screen_status(session_id)
        .await)
}

pub async fn screen_start(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    resolution: Option<String>,
) -> Result<ScreenStatus, String> {
    if let Some(target) = resolve_remote_screen_target(db, acp_manager, session_id).await? {
        let client = build_screen_http_client()?;
        let url = build_peer_screen_http_url(
            &target.endpoint.peer_url,
            &target.remote_session_id,
            Some("start"),
        )?;
        let payload = match resolution
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(res) => json!({ "resolution": res }),
            None => json!({}),
        };
        let resp = with_peer_auth(client.post(&url).json(&payload), &target.endpoint)
            .send()
            .await
            .map_err(|e| format!("Failed to start remote worker screen at {}: {}", url, e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(extract_peer_error(status, &body));
        }
        let status: ScreenStatus = resp
            .json()
            .await
            .map_err(|e| format!("Invalid remote screen start payload: {}", e))?;
        return Ok(decorate_remote_status(
            status,
            session_id,
            target.worker_name,
        ));
    }

    acp_manager
        .desktop_manager
        .start_screen(session_id, resolution.as_deref())
        .await
}

pub async fn screen_stop(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> Result<ScreenStatus, String> {
    if let Some(target) = resolve_remote_screen_target(db, acp_manager, session_id).await? {
        let client = build_screen_http_client()?;
        let url =
            build_peer_screen_http_url(&target.endpoint.peer_url, &target.remote_session_id, None)?;
        let resp = with_peer_auth(client.delete(&url), &target.endpoint)
            .send()
            .await
            .map_err(|e| format!("Failed to stop remote worker screen at {}: {}", url, e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(extract_peer_error(status, &body));
        }
        let status: ScreenStatus = resp
            .json()
            .await
            .map_err(|e| format!("Invalid remote screen stop payload: {}", e))?;
        return Ok(decorate_remote_status(
            status,
            session_id,
            target.worker_name,
        ));
    }

    acp_manager.desktop_manager.stop_screen(session_id).await
}

/// Resolves the upstream WebSocket connection info for `session_id`:
/// - For remote-bound sessions: mints a one-time WS ticket on the remote worker and returns
///   `ws(s)://<peer>/api/sessions/<remote_session_id>/screen/ws?ticket=<ticket>`.
/// - For local sessions: returns the loopback websockify URL `ws://127.0.0.1:<novncPort>/websockify`.
pub async fn screen_get_ws_url(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> Result<ScreenWsConnectionInfo, String> {
    if let Some(target) = resolve_remote_screen_target(db, acp_manager, session_id).await? {
        let status = fetch_remote_screen_status(&target, session_id).await?;
        if !status.active {
            return Err(
                "No active virtual display on remote worker for this session. Start the screen first."
                    .to_string(),
            );
        }
        let ticket = request_peer_ws_ticket(&target.endpoint).await?;
        let ws_url = build_peer_screen_ws_url(
            &target.endpoint.peer_url,
            &target.remote_session_id,
            ticket.as_deref(),
            Some(&target.endpoint.peer_token),
            target.endpoint.peer_device_id.as_deref(),
        )?;
        return Ok(ScreenWsConnectionInfo {
            ws_url,
            protocols: Some(vec!["binary".to_string()]),
            status,
        });
    }

    let Some(space) = acp_manager
        .desktop_manager
        .get_active_space(session_id)
        .await?
    else {
        return Err(
            "No active virtual display for this session. Start the screen first.".to_string(),
        );
    };
    let Some(novnc_port) = space.novnc_port else {
        return Err(
            "Active virtual display does not expose a websockify/noVNC port.".to_string(),
        );
    };

    let status = ScreenStatus {
        available: true,
        active: true,
        display: Some(space.display),
        resolution: space.resolution,
        backend: space.backend,
        ws_path: Some(format!("/api/sessions/{}/screen/ws", session_id)),
        remote: Some(false),
        worker_name: None,
        reason: None,
    };

    Ok(ScreenWsConnectionInfo {
        ws_url: format!("ws://127.0.0.1:{}/websockify", novnc_port),
        protocols: Some(vec!["binary".to_string()]),
        status,
    })
}
