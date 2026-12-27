use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame as AxumCloseFrame, Message as AxumWsMessage, WebSocket};
use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode as TungsteniteCloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame as TungsteniteCloseFrame;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;

use helix_core::auth::{
    scopes_satisfy, verify_device_token_with_scope, SCOPE_RPC_FULL, SCOPE_WORKER_READ,
};
use helix_core::desktop::ScreenStatus;
use helix_core::service;

use crate::{require_auth_scope, ServerState, WsAuthQuery};

const UPSTREAM_WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

type UpstreamWsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StartScreenRequest {
    #[serde(default)]
    resolution: Option<String>,
}

pub(crate) fn screen_routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route(
            "/api/sessions/{id}/screen",
            get(get_session_screen).delete(delete_session_screen),
        )
        .route("/api/sessions/{id}/screen/start", post(start_session_screen))
        .route("/api/sessions/{id}/screen/ws", get(ws_session_screen))
}

fn map_screen_error(err: String) -> (StatusCode, Json<Value>) {
    let status = if err.contains("Invalid resolution") || err.contains("out of supported range") {
        StatusCode::BAD_REQUEST
    } else if err.contains("require `helix-space`") || err.contains("supported on Linux") {
        StatusCode::SERVICE_UNAVAILABLE
    } else if err.contains("No active virtual display") {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(json!({ "error": err })))
}

async fn get_session_screen(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<ScreenStatus>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let status = service::screen_get_status(&state.db, &state.acp_manager, &id)
        .await
        .map_err(map_screen_error)?;
    Ok(Json(status))
}

async fn start_session_screen(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<StartScreenRequest>>,
) -> Result<Json<ScreenStatus>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_RPC_FULL).await?;
    let resolution = body.and_then(|b| b.0.resolution);
    let status = service::screen_start(&state.db, &state.acp_manager, &id, resolution)
        .await
        .map_err(map_screen_error)?;
    Ok(Json(status))
}

async fn delete_session_screen(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<ScreenStatus>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_RPC_FULL).await?;
    let status = service::screen_stop(&state.db, &state.acp_manager, &id)
        .await
        .map_err(map_screen_error)?;
    Ok(Json(status))
}

async fn authorize_screen_ws(
    state: &ServerState,
    query: &WsAuthQuery,
    headers: &HeaderMap,
) -> bool {
    if let Some(ticket) = query
        .ticket
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return match state.auth.consume_ws_ticket(ticket).await {
            Some((_dev_id, scopes)) => scopes_satisfy(&scopes, SCOPE_WORKER_READ),
            None => false,
        };
    }

    if let (Some(token), Some(device_id)) = (
        query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        query
            .device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        return verify_device_token_with_scope(&state.db, token, device_id, SCOPE_WORKER_READ)
            .await
            .unwrap_or(false);
    }

    if headers.contains_key("authorization") {
        return require_auth_scope(headers, state, SCOPE_WORKER_READ)
            .await
            .is_ok();
    }

    false
}

async fn ws_session_screen(
    ws: WebSocketUpgrade,
    Path(id): Path<String>,
    Query(query): Query<WsAuthQuery>,
    headers: HeaderMap,
    State(state): State<Arc<ServerState>>,
) -> Response {
    if !authorize_screen_ws(&state, &query, &headers).await {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized WebSocket connection" })),
        )
            .into_response();
    }

    let conn_info = match service::screen_get_ws_url(&state.db, &state.acp_manager, &id).await {
        Ok(info) => info,
        Err(err) => return map_screen_error(err).into_response(),
    };

    let mut upstream_req = match conn_info.ws_url.as_str().into_client_request() {
        Ok(req) => req,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("Invalid upstream screen WS URL: {}", err) })),
            )
                .into_response();
        }
    };
    if conn_info
        .protocols
        .as_ref()
        .is_some_and(|p| p.iter().any(|proto| proto == "binary"))
    {
        upstream_req.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static("binary"),
        );
    }

    let upstream_ws = match tokio::time::timeout(
        UPSTREAM_WS_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(upstream_req),
    )
    .await
    {
        Ok(Ok((ws_stream, _resp))) => ws_stream,
        Ok(Err(err)) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({
                    "error": format!("Failed to connect to upstream screen WebSocket: {}", err)
                })),
            )
                .into_response();
        }
        Err(_) => {
            return (
                StatusCode::GATEWAY_TIMEOUT,
                Json(json!({ "error": "Timed out connecting to upstream screen WebSocket" })),
            )
                .into_response();
        }
    };

    ws.protocols(["binary"])
        .on_upgrade(move |client_ws| proxy_screen_ws(client_ws, upstream_ws))
}

fn axum_to_tungstenite_msg(msg: AxumWsMessage) -> Option<TungsteniteMessage> {
    match msg {
        AxumWsMessage::Binary(b) => Some(TungsteniteMessage::Binary(b)),
        AxumWsMessage::Text(t) => Some(TungsteniteMessage::Text(t.as_str().into())),
        AxumWsMessage::Ping(p) => Some(TungsteniteMessage::Ping(p)),
        AxumWsMessage::Pong(p) => Some(TungsteniteMessage::Pong(p)),
        AxumWsMessage::Close(frame) => {
            let mapped = frame.map(|f| TungsteniteCloseFrame {
                code: TungsteniteCloseCode::from(f.code),
                reason: f.reason.as_str().into(),
            });
            Some(TungsteniteMessage::Close(mapped))
        }
    }
}

fn tungstenite_to_axum_msg(msg: TungsteniteMessage) -> Option<AxumWsMessage> {
    match msg {
        TungsteniteMessage::Binary(b) => Some(AxumWsMessage::Binary(b)),
        TungsteniteMessage::Text(t) => Some(AxumWsMessage::Text(t.as_str().into())),
        TungsteniteMessage::Ping(p) => Some(AxumWsMessage::Ping(p)),
        TungsteniteMessage::Pong(p) => Some(AxumWsMessage::Pong(p)),
        TungsteniteMessage::Close(frame) => {
            let mapped = frame.map(|f| AxumCloseFrame {
                code: u16::from(f.code),
                reason: f.reason.as_str().into(),
            });
            Some(AxumWsMessage::Close(mapped))
        }
        TungsteniteMessage::Frame(_) => None,
    }
}

async fn proxy_screen_ws(client_ws: WebSocket, upstream_ws: UpstreamWsStream) {
    let (mut client_tx, mut client_rx) = client_ws.split();
    let (mut upstream_tx, mut upstream_rx) = upstream_ws.split();

    let mut c2u = tokio::spawn(async move {
        while let Some(Ok(msg)) = client_rx.next().await {
            let is_close = matches!(msg, AxumWsMessage::Close(_));
            if let Some(out) = axum_to_tungstenite_msg(msg) {
                if upstream_tx.send(out).await.is_err() {
                    break;
                }
            }
            if is_close {
                break;
            }
        }
        let _ = upstream_tx.close().await;
    });

    let mut u2c = tokio::spawn(async move {
        while let Some(Ok(msg)) = upstream_rx.next().await {
            let is_close = matches!(msg, TungsteniteMessage::Close(_));
            if let Some(out) = tungstenite_to_axum_msg(msg) {
                if client_tx.send(out).await.is_err() {
                    break;
                }
            }
            if is_close {
                break;
            }
        }
        let _ = client_tx.close().await;
    });

    tokio::select! {
        _ = &mut c2u => {
            u2c.abort();
        }
        _ = &mut u2c => {
            c2u.abort();
        }
    }
}
