use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

pub mod service_mgr;
pub mod updater;

use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket};
use axum::extract::{Multipart, Path, Query, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use qrcode::render::{svg, unicode};
use qrcode::QrCode;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

use helix_core::auth::{
    authenticate_device_token, list_paired_devices, revoke_paired_device, scopes_satisfy,
    verify_device_token_with_scope, AuthManager, AuthenticatedDevice, SCOPE_RPC_FULL,
    SCOPE_WORKER_EXEC, SCOPE_WORKER_READ,
};
use helix_core::db::Db;
use helix_core::events::{EventHub, EventSink};
use helix_core::service::{self, list_pending_permission_events, AcpSessionManager};
use helix_core::worker::{PeerWorkerManager, RemoteTaskSpec};

pub struct WsEventSink {
    tx: broadcast::Sender<String>,
}

impl WsEventSink {
    pub fn new(tx: broadcast::Sender<String>) -> Self {
        Self { tx }
    }
}

impl EventSink for WsEventSink {
    fn emit(&self, event: &str, payload: Value) {
        let msg = json!({
            "event": event,
            "payload": payload,
        })
        .to_string();
        let _ = self.tx.send(msg);
    }
}

pub const LOCAL_ADMIN_HEADER: &str = "x-helix-local-admin";

#[derive(Debug, Clone, serde::Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeInfo {
    pub host: String,
    pub port: u16,
    pub token: String,
}

/// Detect a reachable LAN IPv4 address for display in pairing URLs when bound to `0.0.0.0`.
/// Does not send any network packets (UDP `connect` only queries the OS routing table).
pub fn detect_lan_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() || ip.is_loopback() {
        None
    } else {
        Some(ip.to_string())
    }
}

/// Compute a user-friendly server base URL (replacing `0.0.0.0` / `::` with detected LAN IP).
pub fn display_server_base_url(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed == "0.0.0.0" || trimmed == "::" || trimmed == "[::]" {
        let resolved = detect_lan_ip().unwrap_or_else(|| "127.0.0.1".to_string());
        format!("http://{resolved}:{port}")
    } else {
        format!("http://{trimmed}:{port}")
    }
}

pub fn generate_local_admin_token() -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or(0)
            .to_le_bytes(),
    );
    let mut rng_buf = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut rng_buf);
    } else {
        // Fallback entropy on Windows using SystemTime + address randomization
        let stack_addr = (&rng_buf as *const _) as usize;
        hasher.update(stack_addr.to_le_bytes());
        if let Ok(dur) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            hasher.update(dur.as_nanos().to_le_bytes());
        }
    }
    hasher.update(rng_buf);
    hex::encode(hasher.finalize())
}

pub fn runtime_info_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("runtime.json")
}

pub fn write_runtime_info(data_dir: &std::path::Path, info: &LocalRuntimeInfo) -> Result<(), String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("failed to create {}: {e}", data_dir.display()))?;
    let path = runtime_info_path(data_dir);
    let json = serde_json::to_string_pretty(info)
        .map_err(|e| format!("failed to serialize runtime info: {e}"))?;
    std::fs::write(&path, json)
        .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn read_runtime_info(data_dir: &std::path::Path) -> Result<LocalRuntimeInfo, String> {
    let path = runtime_info_path(data_dir);
    let text = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "Could not read running server info at {} ({e}). Is helix-server running?",
            path.display()
        )
    })?;
    serde_json::from_str(&text)
        .map_err(|e| format!("Invalid runtime info at {}: {e}", path.display()))
}

pub struct ServerState {
    pub db: Db,
    pub acp_manager: Arc<AcpSessionManager>,
    pub auth: Arc<AuthManager>,
    pub events_tx: broadcast::Sender<String>,
    pub event_sink: Arc<dyn EventSink>,
    pub peer_workers: Arc<PeerWorkerManager>,
    pub bundle_cache: Arc<tokio::sync::Mutex<HashMap<(String, String), Vec<u8>>>>,
    pub self_update_supported: bool,
    pub static_dir: Option<PathBuf>,
    pub update_manifest_url: Option<String>,
    pub restart_tx: Arc<tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    pub local_admin_token: Option<String>,
}

impl ServerState {
    pub fn new(db: Db) -> Arc<Self> {
        Self::with_shared(db, Arc::new(AcpSessionManager::default()))
    }

    pub fn with_shared(db: Db, acp_manager: Arc<AcpSessionManager>) -> Arc<Self> {
        let hub = Arc::new(EventHub::with_default_capacity());
        let events_tx = hub.sender();
        let event_sink: Arc<dyn EventSink> = hub;
        Self::with_shared_events(db, acp_manager, events_tx, event_sink)
    }

    pub fn with_shared_events(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        events_tx: broadcast::Sender<String>,
        event_sink: Arc<dyn EventSink>,
    ) -> Arc<Self> {
        Arc::new(Self {
            db,
            acp_manager,
            auth: Arc::new(AuthManager::default()),
            events_tx,
            event_sink,
            peer_workers: Arc::new(PeerWorkerManager::new()),
            bundle_cache: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            self_update_supported: false,
            static_dir: None,
            update_manifest_url: None,
            restart_tx: Arc::new(tokio::sync::Mutex::new(None)),
            local_admin_token: None,
        })
    }

    pub fn with_self_update(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        static_dir: Option<PathBuf>,
        update_manifest_url: Option<String>,
        restart_tx: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Arc<Self> {
        Self::with_standalone_options(
            db,
            acp_manager,
            static_dir,
            update_manifest_url,
            restart_tx,
            None,
        )
    }

    pub fn with_standalone_options(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        static_dir: Option<PathBuf>,
        update_manifest_url: Option<String>,
        restart_tx: Option<tokio::sync::oneshot::Sender<()>>,
        local_admin_token: Option<String>,
    ) -> Arc<Self> {
        let hub = Arc::new(EventHub::with_default_capacity());
        let events_tx = hub.sender();
        let event_sink: Arc<dyn EventSink> = hub;
        Arc::new(Self {
            db,
            acp_manager,
            auth: Arc::new(AuthManager::default()),
            events_tx,
            event_sink,
            peer_workers: Arc::new(PeerWorkerManager::new()),
            bundle_cache: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            self_update_supported: restart_tx.is_some(),
            static_dir,
            update_manifest_url,
            restart_tx: Arc::new(tokio::sync::Mutex::new(restart_tx)),
            local_admin_token,
        })
    }
}

pub type AssetLookup = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

fn build_api_router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/auth/pair", post(pair))
        .route("/api/auth/pairing-code", post(create_pairing_code))
        .route("/api/auth/ws-ticket", post(create_ws_ticket))
        .route("/api/devices", get(get_devices))
        .route("/api/devices/{id}", delete(remove_device))
        .route("/api/rpc/{command}", post(rpc_dispatch))
        .route("/api/attachments", post(upload_attachment_http))
        .route("/api/attachments/{id}", get(get_attachment_http))
        .route("/api/events", get(ws_events))
        .route("/api/worker/capabilities", get(worker_capabilities))
        .route("/api/worker/tasks", post(worker_start_task))
        .route(
            "/api/worker/tasks/{remote_task_id}/bundle",
            post(worker_upload_task_bundle)
                .layer(axum::extract::DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/api/worker/tasks/{remote_task_id}/cancel",
            post(worker_cancel_task),
        )
        .route(
            "/api/teamwork/mcp/run/{run_id}/task/{task_id}",
            post(teamwork_mcp_worker),
        )
        .route(
            "/api/teamwork/runs/{run_id}/bundle",
            get(teamwork_run_bundle),
        )
        .with_state(state)
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(CorsLayer::permissive())
}

pub fn build_router(state: Arc<ServerState>, static_dir: Option<PathBuf>) -> Router {
    let api = build_api_router(state);

    if let Some(dir) = static_dir {
        let index = dir.join("index.html");
        api.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)))
    } else {
        api
    }
}

/// Resolve the web UI static assets directory for the standalone `helix-server` binary:
/// 1. Explicit `--static-dir` / `HELIX_STATIC_DIR` when provided and non-empty.
/// 2. Sibling `dist/` directory next to the `helix-server` executable (when `index.html` exists).
/// 3. `./dist/` in the current working directory (when `index.html` exists).
pub fn resolve_static_dir(
    explicit: Option<PathBuf>,
    exe_path: Option<&std::path::Path>,
    cwd: Option<&std::path::Path>,
) -> Option<PathBuf> {
    if let Some(dir) = explicit.filter(|p| !p.as_os_str().is_empty()) {
        return Some(dir);
    }
    if let Some(exe_dir) = exe_path.and_then(|p| p.parent()) {
        let candidate = exe_dir.join("dist");
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    if let Some(cwd_dir) = cwd {
        let candidate = cwd_dir.join("dist");
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn build_router_with_asset_lookup(state: Arc<ServerState>, asset_lookup: AssetLookup) -> Router {
    build_api_router(state).fallback(move |uri: Uri| {
        let lookup = asset_lookup.clone();
        async move {
            let raw = uri.path().trim_start_matches('/');
            let rel = if raw.is_empty() { "index.html" } else { raw };
            if let Some((bytes, mime)) = lookup(rel) {
                return (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response();
            }
            if !rel.contains('.') {
                if let Some((bytes, mime)) = lookup("index.html") {
                    return (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response();
                }
            }
            StatusCode::NOT_FOUND.into_response()
        }
    })
}

pub async fn start_server_on(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), String> {
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        })
        .await
        .map_err(|e| e.to_string())
}

async fn health(State(state): State<Arc<ServerState>>) -> Json<Value> {
    let environment_id = helix_core::worker_nodes::get_or_create_environment_id(&state.db)
        .await
        .ok();
    Json(json!({
        "status": "ok",
        "environmentId": environment_id,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
        "selfUpdateSupported": state.self_update_supported,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequest {
    code: String,
    device_id: String,
    device_name: String,
    #[serde(default)]
    scopes: Option<Vec<String>>,
}

async fn pair(
    State(state): State<Arc<ServerState>>,
    Json(body): Json<PairRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let res = state
        .auth
        .pair_device_with_scopes(
            &state.db,
            &body.code,
            &body.device_id,
            &body.device_name,
            body.scopes.as_deref(),
        )
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    let environment_id = helix_core::worker_nodes::get_or_create_environment_id(&state.db)
        .await
        .ok();

    Ok(Json(json!({
        "token": res.token,
        "deviceId": res.device_id,
        "deviceName": res.device_name,
        "scopes": res.scopes,
        "environmentId": environment_id,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
    })))
}

async fn require_auth_scope(
    headers: &HeaderMap,
    state: &ServerState,
    required_scope: &str,
) -> Result<AuthenticatedDevice, (StatusCode, Json<Value>)> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");
    let device_id = headers
        .get("x-helix-device-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");

    let device = authenticate_device_token(&state.db, token, device_id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;

    let Some(device) = device else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or mismatched device token" })),
        ));
    };

    if !scopes_satisfy(&device.scopes, required_scope) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": format!("Forbidden: device token lacks required scope '{}'", required_scope)
            })),
        ));
    }

    Ok(device)
}

async fn require_auth(headers: &HeaderMap, state: &ServerState) -> Result<(), (StatusCode, Json<Value>)> {
    require_auth_scope(headers, state, SCOPE_RPC_FULL).await?;
    Ok(())
}

async fn create_ws_ticket(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let device = require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let info = state
        .auth
        .issue_ws_ticket(&device.device_id, &device.scopes, None)
        .await;
    Ok(Json(json!({
        "ticket": info.ticket,
        "expiresAt": info.expires_at,
    })))
}

pub fn render_qr_unicode(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<unicode::Dense1x2>()
        .dark_color(unicode::Dense1x2::Light)
        .light_color(unicode::Dense1x2::Dark)
        .build())
}

pub fn render_qr_svg(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PairingCodeRequest {
    base_url: Option<String>,
}

async fn create_pairing_code(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Option<Json<PairingCodeRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let local_authorized = state.local_admin_token.as_deref().is_some_and(|expected| {
        !expected.is_empty()
            && headers
                .get(LOCAL_ADMIN_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                == Some(expected)
    });
    if !local_authorized {
        require_auth(&headers, &state).await?;
    }
    let info = state.auth.generate_pairing_code().await;

    let origin = body
        .and_then(|b| b.0.base_url)
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("host")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .map(|h| format!("http://{}", h))
        });

    let pairing_url = origin.map(|base| format!("{}/?pair={}", base, info.code));
    let qr_target = pairing_url.as_deref().unwrap_or(&info.code);
    let qr_svg = render_qr_svg(qr_target).ok();

    Ok(Json(json!({
        "code": info.code,
        "expiresAt": info.expires_at,
        "pairingUrl": pairing_url,
        "qrSvg": qr_svg,
    })))
}

async fn get_devices(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let devices = list_paired_devices(&state.db)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(serde_json::to_value(devices).unwrap()))
}

async fn remove_device(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    revoke_paired_device(&state.db, &id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(json!({ "ok": true })))
}

async fn worker_capabilities(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let caps = service::get_local_worker_capabilities(&state.db)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(serde_json::to_value(caps).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?))
}

fn extract_bearer_token(headers: &HeaderMap) -> &str {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("")
}

async fn teamwork_mcp_worker(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path((run_id, task_id)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let token = extract_bearer_token(&headers);
    if !state
        .acp_manager
        .task_tokens
        .verify_for_task(token, &run_id, &task_id)
        .await
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or expired task token" })),
        )
            .into_response();
    }

    let resp_json = helix_core::teamwork::mcp::handle_worker_mcp_jsonrpc(
        &state.db,
        Some(&state.event_sink),
        Some(state.acp_manager.clone()),
        &run_id,
        &task_id,
        &body,
    )
    .await;

    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        resp_json,
    )
        .into_response()
}

#[derive(Deserialize)]
struct BundleQuery {
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

async fn teamwork_run_bundle(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    Query(query): Query<BundleQuery>,
) -> Response {
    let token = extract_bearer_token(&headers);
    if !state
        .acp_manager
        .task_tokens
        .verify_for_run(token, &run_id)
        .await
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or expired run token" })),
        )
            .into_response();
    }

    let repo_dir = match helix_core::worker::resolve_run_working_dir(&state.db, &run_id).await {
        Ok(dir) => dir,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response();
        }
    };
    let repo_dir_str = repo_dir.to_string_lossy().to_string();
    let target_ref = query
        .git_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD")
        .to_string();

    let resolve_dir = repo_dir_str.clone();
    let resolve_ref = target_ref.clone();
    let (repo_root_str, commit_sha) = match tokio::task::spawn_blocking(move || {
        let root = helix_core::worker::resolve_repo_root(&resolve_dir)?;
        let sha = helix_core::worker::resolve_commit_sha(&resolve_dir, &resolve_ref)?;
        Ok::<(String, String), String>((root.to_string_lossy().to_string(), sha))
    })
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": format!("Bundle resolution failed: {}", e) })),
            )
                .into_response();
        }
    };

    let cache_key = (repo_root_str.clone(), commit_sha.clone());
    let cached_bytes = state.bundle_cache.lock().await.get(&cache_key).cloned();

    let bundle_bytes = match cached_bytes {
        Some(bytes) => bytes,
        None => {
            let gen_dir = repo_root_str.clone();
            let gen_sha = commit_sha.clone();
            match tokio::task::spawn_blocking(move || {
                helix_core::worker::create_git_bundle_bytes(&gen_dir, &gen_sha)
            })
            .await
            {
                Ok(Ok((_sha, bytes))) => {
                    let mut cache = state.bundle_cache.lock().await;
                    if cache.len() >= 16 {
                        cache.clear();
                    }
                    cache.insert(cache_key, bytes.clone());
                    bytes
                }
                Ok(Err(e)) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": e })),
                    )
                        .into_response();
                }
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": format!("Bundle creation failed: {}", e) })),
                    )
                        .into_response();
                }
            }
        }
    };

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(val) = HeaderValue::from_str(&commit_sha) {
        resp_headers.insert("x-helix-commit-sha", val);
    }
    (StatusCode::OK, resp_headers, bundle_bytes).into_response()
}

async fn worker_start_task(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    let spec: RemoteTaskSpec = serde_json::from_slice(&body).map_err(|e| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": format!("Invalid RemoteTaskSpec payload: {}", e) })),
        )
    })?;
    let accepted = state
        .peer_workers
        .start_task(
            state.db.clone(),
            state.acp_manager.clone(),
            state.event_sink.clone(),
            spec,
        )
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    let body = serde_json::to_value(accepted).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?;
    Ok((StatusCode::ACCEPTED, Json(body)))
}

async fn worker_upload_task_bundle(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(remote_task_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    if body.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Git bundle payload cannot be empty" })),
        ));
    }
    let size_bytes = body.len();
    let bundle_id = state
        .peer_workers
        .store_pushed_bundle(&remote_task_id, &body)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    Ok(Json(json!({
        "ok": true,
        "remoteTaskId": remote_task_id,
        "bundleId": bundle_id,
        "sizeBytes": size_bytes,
    })))
}

async fn worker_cancel_task(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(remote_task_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    state
        .peer_workers
        .cancel_task(&state.acp_manager, &state.event_sink, &remote_task_id)
        .await
        .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e }))))?;
    Ok(Json(json!({
        "ok": true,
        "remoteTaskId": remote_task_id,
        "status": "cancelling",
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WsAuthQuery {
    #[serde(default)]
    ticket: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
}

async fn ws_events(
    ws: WebSocketUpgrade,
    Query(query): Query<WsAuthQuery>,
    State(state): State<Arc<ServerState>>,
) -> Response {
    let authorized = if let Some(ticket) = query
        .ticket
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match state.auth.consume_ws_ticket(ticket).await {
            Some((_dev_id, scopes)) => scopes_satisfy(&scopes, SCOPE_WORKER_READ),
            None => false,
        }
    } else if let (Some(token), Some(device_id)) = (
        query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        query.device_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        verify_device_token_with_scope(&state.db, token, device_id, SCOPE_WORKER_READ)
            .await
            .unwrap_or(false)
    } else {
        false
    };

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized WebSocket connection" })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: Arc<ServerState>) {
    let (mut sender, mut receiver) = socket.split();

    // Subscribe before replaying pending permissions so events emitted during replay are not missed.
    let mut rx = state.events_tx.subscribe();

    // Replay any currently pending permission requests so reconnecting devices (e.g. phones) can answer them.
    for pending in list_pending_permission_events(&state.acp_manager).await {
        let msg = json!({
            "event": "acp-permission-request",
            "payload": pending,
        })
        .to_string();
        if sender.send(WsMessage::Text(msg.into())).await.is_err() {
            return;
        }
    }

    let mut send_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(msg) => {
                    if sender.send(WsMessage::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    eprintln!(
                        "[helix-server] WebSocket subscriber lagged by {} events; requesting client resync",
                        skipped
                    );
                    let resync = json!({
                        "event": "ws-reconnected",
                        "payload": { "lagged": skipped },
                    })
                    .to_string();
                    if sender.send(WsMessage::Text(resync.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let state_recv = Arc::clone(&state);
    let mut recv_task = tokio::spawn(async move {
        while let Some(msg) = receiver.next().await {
            match msg {
                Ok(WsMessage::Text(text)) => {
                    if let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) {
                        if envelope.get("event").and_then(|v| v.as_str())
                            == Some("worker:mcp_response")
                        {
                            let payload = envelope.get("payload").unwrap_or(&Value::Null);
                            if let Some(request_id) =
                                payload.get("requestId").and_then(|v| v.as_str())
                            {
                                let remote_task_id =
                                    payload.get("remoteTaskId").and_then(|v| v.as_str());
                                let result = if let Some(err) =
                                    payload.get("error").and_then(|v| v.as_str())
                                {
                                    Err(err.to_string())
                                } else if let Some(body) =
                                    payload.get("body").and_then(|v| v.as_str())
                                {
                                    Ok(body.to_string())
                                } else if let Some(body_val) = payload.get("body") {
                                    Ok(body_val.to_string())
                                } else {
                                    Err("Missing body in worker:mcp_response".to_string())
                                };
                                state_recv
                                    .peer_workers
                                    .complete_mcp_response(request_id, remote_task_id, result)
                                    .await;
                            }
                        }
                    }
                }
                Ok(WsMessage::Close(_)) | Err(_) => break,
                Ok(_) => {}
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
        }
        _ = &mut recv_task => {
            send_task.abort();
        }
    }
}

fn str_arg(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| format!("missing required key {}", key))
}

fn opt_str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(String::from)
}

fn bool_arg(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(|v| v.as_bool())
        .ok_or_else(|| format!("missing required boolean key {}", key))
}

fn opt_bool_arg(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| format!("invalid boolean key {}", key)),
    }
}

fn opt_usize_arg(args: &Value, key: &str) -> Result<Option<usize>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| format!("invalid integer key {}", key)),
    }
}

fn i64_arg(args: &Value, key: &str) -> Result<i64, String> {
    args.get(key)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| format!("missing required integer key {}", key))
}

fn f64_arg(args: &Value, key: &str) -> Result<f64, String> {
    args.get(key)
        .and_then(|v| v.as_f64())
        .ok_or_else(|| format!("missing required number key {}", key))
}

fn json_arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    let val = args
        .get(key)
        .ok_or_else(|| format!("missing required key {}", key))?;
    serde_json::from_value(val.clone()).map_err(|e| format!("invalid {}: {}", key, e))
}

fn opt_json_arg<T: serde::de::DeserializeOwned>(
    args: &Value,
    key: &str,
) -> Result<Option<T>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(val) => serde_json::from_value(val.clone())
            .map(Some)
            .map_err(|e| format!("invalid {}: {}", key, e)),
    }
}

#[derive(Deserialize)]
struct AttachmentQuery {
    variant: Option<String>,
    token: Option<String>,
    device_id: Option<String>,
}

async fn upload_attachment_http(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;

    let mut file_bytes: Option<Vec<u8>> = None;
    let mut file_name: Option<String> = None;
    let mut mime_type: Option<String> = None;
    let mut session_id: Option<String> = None;
    let mut kind: Option<String> = None;

    while let Some(field) = multipart.next_field().await.map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("Invalid multipart upload: {}", e) })),
        )
    })? {
        let field_name = field.name().unwrap_or("").to_string();
        match field_name.as_str() {
            "file" => {
                if file_name.is_none() {
                    file_name = field.file_name().map(String::from);
                }
                if mime_type.is_none() {
                    mime_type = field.content_type().map(String::from);
                }
                let data = field.bytes().await.map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": format!("Failed to read uploaded file: {}", e) })),
                    )
                })?;
                file_bytes = Some(data.to_vec());
            }
            "sessionId" | "session_id" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        session_id = Some(trimmed.to_string());
                    }
                }
            }
            "kind" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        kind = Some(trimmed.to_string());
                    }
                }
            }
            "name" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        file_name = Some(trimmed.to_string());
                    }
                }
            }
            "mimeType" | "mime_type" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        mime_type = Some(trimmed.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    let bytes = file_bytes.ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Missing 'file' field in multipart upload" })),
        )
    })?;
    let effective_mime = mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
    let stored = service::upload_attachment_bytes(
        &state.db,
        &state.acp_manager,
        session_id,
        &bytes,
        effective_mime,
        file_name,
        kind,
    )
    .await
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;

    let val = serde_json::to_value(stored).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?;
    Ok(Json(val))
}

async fn get_attachment_http(
    State(state): State<Arc<ServerState>>,
    Path(id): Path<String>,
    Query(query): Query<AttachmentQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let header_token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");
    let header_device = headers
        .get("x-helix-device-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");

    let token = if !header_token.is_empty() {
        header_token
    } else {
        query.token.as_deref().map(str::trim).unwrap_or("")
    };
    let device_id = if !header_device.is_empty() {
        header_device
    } else {
        query.device_id.as_deref().map(str::trim).unwrap_or("")
    };

    let ok = verify_device_token_with_scope(&state.db, token, device_id, SCOPE_RPC_FULL)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    if !ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        ));
    }

    let variant = query.variant.as_deref().unwrap_or("full");
    let (bytes, mime_type, name, _actual_variant) = helix_core::attachments::read_attachment_bytes(
        &state.db,
        &state.acp_manager.attachment_store,
        &id,
        variant,
    )
    .await
    .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e }))))?;

    let safe_mime = sanitize_attachment_mime(&mime_type);
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_str(&safe_mime)
            .unwrap_or_else(|_| axum::http::HeaderValue::from_static("application/octet-stream")),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        axum::http::HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if !is_safe_inline_raster_mime(&safe_mime) {
        let disposition = build_attachment_disposition(name.as_deref());
        let val = axum::http::HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| axum::http::HeaderValue::from_static("attachment"));
        resp_headers.insert(header::CONTENT_DISPOSITION, val);
    }

    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

fn sanitize_attachment_mime(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
        || axum::http::HeaderValue::from_str(trimmed).is_err()
    {
        "application/octet-stream".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_safe_inline_raster_mime(mime: &str) -> bool {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp"
    )
}

fn build_attachment_disposition(name: Option<&str>) -> String {
    if let Some(raw_name) = name {
        let safe_name: String = raw_name
            .chars()
            .filter(|c| {
                c.is_ascii()
                    && !c.is_ascii_control()
                    && !matches!(c, '"' | '\\' | '/' | ';')
            })
            .take(128)
            .collect::<String>()
            .trim()
            .to_string();
        if !safe_name.is_empty() {
            return format!("attachment; filename=\"{}\"", safe_name);
        }
    }
    "attachment".to_string()
}

async fn rpc_dispatch(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(command): Path<String>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let args = body.map(|b| b.0).unwrap_or(Value::Object(Default::default()));

    let res = dispatch_command(&state, &command, &args).await;
    match res {
        Ok(val) => Ok(Json(val)),
        Err(err) => Err((StatusCode::BAD_REQUEST, Json(json!({ "error": err })))),
    }
}

async fn dispatch_command(state: &ServerState, command: &str, args: &Value) -> Result<Value, String> {
    let db = &state.db;
    let acp = &state.acp_manager;
    let sink = Some(state.event_sink.clone());

    match command {
        "create_project" => {
            let res = service::create_project(
                db,
                str_arg(args, "name")?,
                str_arg(args, "description")?,
                str_arg(args, "instructions")?,
                str_arg(args, "workingDir")?,
                opt_str_arg(args, "defaultAgentConnectionId"),
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "permissionPolicy"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_projects" => {
            let res = service::list_projects(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project" => {
            let res = service::get_project(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project" => {
            let res = service::update_project(
                db,
                acp,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "description")?,
                str_arg(args, "instructions")?,
                str_arg(args, "workingDir")?,
                opt_str_arg(args, "defaultAgentConnectionId"),
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "permissionPolicy"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project" => {
            service::delete_project(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "create_skill" => {
            let res = service::create_skill(
                db,
                str_arg(args, "projectId")?,
                str_arg(args, "name")?,
                str_arg(args, "content")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_skills_for_project" => {
            let res = service::list_skills_for_project(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_skill" => {
            let res = service::update_skill(
                db,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "content")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_skill" => {
            service::delete_skill(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_agent_skills" => {
            let res = service::list_agent_skills(db, opt_str_arg(args, "projectId")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_skill" => {
            let res = service::get_agent_skill(
                db,
                str_arg(args, "skillKey")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_agent_skill" => {
            let input: helix_core::skills::SaveAgentSkillInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "missing required key input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::save_agent_skill(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_agent_skill" => {
            let scope: helix_core::skills::SkillScope = serde_json::from_value(
                args.get("scope")
                    .cloned()
                    .ok_or_else(|| "missing required key scope".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            service::delete_agent_skill(
                db,
                scope,
                str_arg(args, "name")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(Value::Null)
        }
        "set_agent_skill_enabled" => {
            service::set_agent_skill_enabled(
                db,
                str_arg(args, "skillKey")?,
                bool_arg(args, "enabled")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(Value::Null)
        }
        "get_agent_skills_catalog_injection_enabled" => {
            let res = service::get_agent_skills_catalog_injection_enabled(db).await;
            Ok(json!(res))
        }
        "set_agent_skills_catalog_injection_enabled" => {
            service::set_agent_skills_catalog_injection_enabled(db, bool_arg(args, "enabled")?)
                .await?;
            Ok(Value::Null)
        }
        "create_session" => {
            let res = service::create_session(
                db,
                opt_str_arg(args, "projectId"),
                str_arg(args, "title")?,
                opt_str_arg(args, "agentConnectionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_sessions_for_project" => {
            let res = service::list_sessions_for_project(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_standalone_sessions" => {
            let res = service::list_standalone_sessions(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session" => {
            let res = service::get_session(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_title" => {
            let res =
                service::update_session_title(db, str_arg(args, "id")?, str_arg(args, "title")?)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_agent" => {
            let res = service::update_session_agent(
                db,
                acp,
                str_arg(args, "id")?,
                opt_str_arg(args, "agentConnectionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_project" => {
            let apply_default = args
                .get("applyProjectDefaultAgent")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = service::update_session_project(
                db,
                acp,
                str_arg(args, "id")?,
                opt_str_arg(args, "projectId"),
                apply_default,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_session" => {
            service::delete_session(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "create_message" => {
            let attachments: Option<Vec<service::PromptAttachment>> = args
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let res = service::create_message_with_store(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "role")?,
                str_arg(args, "content")?,
                attachments,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upload_attachment" => {
            let res = service::upload_attachment_base64(
                db,
                acp,
                opt_str_arg(args, "sessionId"),
                str_arg(args, "data")?,
                str_arg(args, "mimeType")?,
                opt_str_arg(args, "name"),
                opt_str_arg(args, "kind"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_attachment_data" => {
            let res = service::get_attachment_data(
                db,
                acp,
                str_arg(args, "attachmentId")?,
                opt_str_arg(args, "variant"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_attachment_storage_stats" => {
            let res = service::get_attachment_storage_stats(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cleanup_attachments" => {
            let max_age_days = args
                .get("maxAgeDays")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            let res = service::cleanup_attachments(db, acp, max_age_days).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_storage_stats" => {
            let res = service::get_storage_stats(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_storage_cleanup" => {
            let request: helix_core::storage::StorageCleanupRequest = serde_json::from_value(
                args.get("request")
                    .cloned()
                    .ok_or_else(|| "missing required key request".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::preview_storage_cleanup(db, acp, request).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "run_storage_cleanup" => {
            let request: helix_core::storage::StorageCleanupRequest = serde_json::from_value(
                args.get("request")
                    .cloned()
                    .ok_or_else(|| "missing required key request".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::execute_storage_cleanup(db, acp, request).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "compact_database" => {
            let res = service::execute_storage_cleanup(
                db,
                acp,
                helix_core::storage::StorageCleanupRequest {
                    operation: helix_core::storage::StorageCleanupOperation::CompactDatabase,
                    older_than_days: None,
                    session_id: None,
                    project_id: None,
                },
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_storage_retention_config" => {
            let res = service::get_storage_retention_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_storage_retention_config" => {
            let enabled = bool_arg(args, "enabled")?;
            let retention_days_u64 = args
                .get("retentionDays")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "missing required integer key retentionDays".to_string())?;
            let retention_days = u32::try_from(retention_days_u64)
                .map_err(|_| "retentionDays out of range".to_string())?;
            let res = service::update_storage_retention_config(db, enabled, retention_days).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_messages_for_session" => {
            let res = service::list_messages_for_session(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_message" => {
            service::delete_message(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "create_agent_connection" => {
            let res = service::create_agent_connection(
                db,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                opt_str_arg(args, "defaultConfigOptions"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_connections" => {
            let res = service::list_agent_connections(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_connection" => {
            let res = service::get_agent_connection(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_agent_connection" => {
            let res = service::update_agent_connection(
                db,
                acp,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                opt_str_arg(args, "defaultConfigOptions"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_agent_connection" => {
            service::delete_agent_connection(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "set_default_agent_connection" => {
            let res = service::set_default_agent_connection(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_agent_executable" => {
            let res = service::detect_agent_executable(&str_arg(args, "presetId")?);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_installed_agents" => {
            let res = service::detect_installed_agents(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "bulk_create_agent_connections" => {
            let specs_val = args
                .get("agents")
                .cloned()
                .ok_or_else(|| "missing agents".to_string())?;
            let specs: Vec<helix_core::acp::discovery::BulkAgentSpec> =
                serde_json::from_value(specs_val).map_err(|e| e.to_string())?;
            let res = service::bulk_create_agent_connections(db, specs).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_auth_methods" => {
            let res = service::list_agent_auth_methods(db, str_arg(args, "agentConnectionId")?)
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_agent_auth" => {
            let res = service::start_agent_auth(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                str_arg(args, "methodId")?,
                opt_str_arg(args, "clientMode").unwrap_or_else(|| "remote".to_string()),
                state.event_sink.clone(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "submit_agent_auth_response" => {
            let payload_val = args
                .get("payload")
                .cloned()
                .ok_or_else(|| "missing payload".to_string())?;
            let payload: helix_core::acp::auth_flow::AuthSubmitPayload =
                serde_json::from_value(payload_val).map_err(|e| e.to_string())?;
            service::submit_agent_auth_response(acp, str_arg(args, "flowId")?, payload).await?;
            Ok(Value::Null)
        }
        "cancel_agent_auth" => {
            service::cancel_agent_auth(acp, str_arg(args, "flowId")?, state.event_sink.clone())
                .await?;
            Ok(Value::Null)
        }
        "test_agent_connection" => {
            let res = service::test_agent_connection(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_session_agent_auth" => {
            let res = service::check_session_agent_auth(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "session_supports_images" => {
            let res =
                service::session_supports_images(acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "probe_agent_config_options" => {
            let res = service::probe_agent_config_options(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_agent_supports_mcp_http" => {
            let res = service::check_agent_supports_mcp_http(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "connect_acp_session" => {
            let session_id = str_arg(args, "sessionId")?;
            helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
                db,
                sink.as_ref(),
                acp,
                &session_id,
            )
            .await;
            let res = service::connect_acp_session(sink, db, acp, session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_session_config_option" => {
            let res = service::set_session_config_option(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "configId")?,
                str_arg(args, "value")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_session_handoff_summary" => {
            let res = service::generate_session_handoff_summary(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "switch_session_context" => {
            let mode: helix_core::models::ContextTransferMode = json_arg(args, "mode")?;
            let res = service::switch_session_context(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "targetAgentConnectionId"),
                opt_str_arg(args, "targetModelConfigId"),
                opt_str_arg(args, "targetModelValue"),
                mode,
                opt_str_arg(args, "summaryOverride"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_permission_rules" => {
            let res = service::list_permission_rules(db, opt_str_arg(args, "projectId")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_secret_permission_rules" => {
            let res = service::list_secret_permission_rules(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_permission_rule" => {
            service::delete_permission_rule(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "respond_permission" => {
            service::respond_permission(
                db,
                acp,
                str_arg(args, "requestId")?,
                opt_str_arg(args, "optionId"),
                opt_str_arg(args, "scope"),
            )
            .await?;
            Ok(Value::Null)
        }
        "cancel_prompt" => {
            service::cancel_prompt(sink, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "list_session_workspace_files" => {
            let res = service::list_session_workspace_files(
                db,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "query"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_session_workspace_file" => {
            let res = service::read_session_workspace_file_with_secrets(
                db,
                Some(&state.acp_manager.secret_store),
                str_arg(args, "sessionId")?,
                str_arg(args, "path")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_session_workspace_file_for_download" => {
            let res = service::read_session_workspace_file_for_download_with_secrets(
                db,
                Some(&state.acp_manager.secret_store),
                str_arg(args, "sessionId")?,
                str_arg(args, "path")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "send_prompt" => {
            let attachments: Option<Vec<service::PromptAttachment>> = args
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let session_id = str_arg(args, "sessionId")?;
            let content = str_arg(args, "content")?;
            let db_owned = db.clone();
            let acp_owned = state.acp_manager.clone();
            let handle = tokio::spawn(async move {
                helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
                    &db_owned,
                    sink.as_ref(),
                    &acp_owned,
                    &session_id,
                )
                .await;
                service::send_prompt(sink, &db_owned, &acp_owned, session_id, content, attachments)
                    .await
            });
            handle
                .await
                .map_err(|e| format!("send_prompt task failed: {}", e))??;
            Ok(Value::Null)
        }
        "get_session_live_state" => {
            let res = service::get_session_live_state(acp, str_arg(args, "sessionId")?).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_active_sessions" => {
            let res = service::list_active_sessions(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_available_commands" => {
            let res =
                service::list_session_available_commands(acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_acp_sessions" => {
            let res = service::list_agent_acp_sessions(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "import_acp_session" => {
            let res = service::import_acp_session(
                db,
                acp,
                opt_str_arg(args, "projectId"),
                str_arg(args, "agentConnectionId")?,
                str_arg(args, "acpSessionId")?,
                opt_str_arg(args, "title"),
                opt_str_arg(args, "cwd"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_subagent_activity" => {
            let res = service::read_subagent_activity(str_arg(args, "conversationId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_swarm_members" => {
            let root_id = str_arg(args, "rootSessionId")?;
            let res =
                service::read_swarm_members_for_session_with_acp(db, acp, root_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_session_worktree" => {
            let res = service::create_session_worktree(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "branchName"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "commit_session_changes" => {
            let res = service::commit_session_changes(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "message")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Memory
        "get_memory_config" => {
            let res = service::get_memory_config(db, &acp.secret_store).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_memory_config" => {
            let res = service::update_memory_config(db, &acp.secret_store, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "test_memory_connection" => {
            let res = service::test_memory_connection(db, &acp.secret_store).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_hindsight_banks" => {
            let res = service::list_hindsight_banks(
                db,
                &acp.secret_store,
                opt_str_arg(args, "baseUrl"),
                opt_str_arg(args, "apiKey"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "ensure_hindsight_bank" => {
            let res = service::ensure_hindsight_bank(
                db,
                &acp.secret_store,
                opt_str_arg(args, "baseUrl"),
                opt_str_arg(args, "apiKey"),
                str_arg(args, "bankId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_memory_context" => {
            let res = service::get_memory_context(db, &acp.secret_store, json_arg(args, "scope")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_memory_status" => {
            let res = service::get_agent_memory_status(db, str_arg(args, "agentConnectionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_usage_report" => {
            let res = service::get_usage_report(
                db,
                opt_str_arg(args, "timeframe").unwrap_or_else(|| "7d".to_string()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_stats" => {
            let res = service::get_session_stats(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_memories" => {
            let res = service::list_memories(
                db,
                &acp.secret_store,
                json_arg(args, "scope")?,
                opt_str_arg(args, "query"),
                opt_usize_arg(args, "limit")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "retain_memory" => {
            let res = service::retain_memory(
                db,
                &acp.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "content")?,
                json_arg(args, "tags")?,
                opt_str_arg(args, "source"),
                opt_bool_arg(args, "pinned")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "recall_memories" => {
            let res = service::recall_memories(
                db,
                &acp.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "query")?,
                opt_usize_arg(args, "limit")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "reflect_memories" => {
            let res = service::reflect_memories(
                db,
                &acp.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "query")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_memory_pinned" => {
            let res = service::set_memory_pinned(
                db,
                &acp.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "id")?,
                bool_arg(args, "pinned")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "forget_memory" => {
            service::forget_memory(db, &acp.secret_store, json_arg(args, "scope")?, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "clear_memories" => {
            let res = service::clear_memories(db, &acp.secret_store, json_arg(args, "scope")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // MCP servers
        "create_mcp_server" => {
            let res = service::create_mcp_server(
                db,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                bool_arg(args, "enabledByDefault")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_mcp_servers" => {
            let res = service::list_mcp_servers(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_mcp_server" => {
            let res = service::update_mcp_server(
                db,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                bool_arg(args, "enabledByDefault")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_mcp_server" => {
            service::delete_mcp_server(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        // Secrets
        "list_secrets" => {
            let res = service::list_secrets(db, &state.acp_manager.secret_store).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_secret" => {
            let res = service::create_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "name")?,
                str_arg(args, "value")?,
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_secret" => {
            let res = service::upsert_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "name")?,
                str_arg(args, "value")?,
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_secret" => {
            let res = service::update_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "id")?,
                opt_str_arg(args, "name"),
                opt_str_arg(args, "value"),
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_secret" => {
            service::delete_secret(db, &state.acp_manager.secret_store, str_arg(args, "id")?)
                .await?;
            Ok(Value::Null)
        }
        "get_secret_store_info" => {
            let res = service::get_secret_store_info(&state.acp_manager.secret_store);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_secrets_access_config" => {
            let res = service::get_secrets_access_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_secrets_access_config" => {
            let res = service::save_secrets_access_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_mcp_servers" => {
            let res = service::update_project_mcp_servers(
                db,
                str_arg(args, "projectId")?,
                json_arg(args, "serverIds")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_memory" => {
            let res = service::update_project_memory(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "memoryProvider"),
                opt_str_arg(args, "memoryBankId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_secrets_access" => {
            let res = service::update_project_secrets_access(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "secretsAccessMode"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_mcp_servers" => {
            let res = service::update_session_mcp_servers(
                db,
                str_arg(args, "sessionId")?,
                opt_json_arg(args, "serverIds")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Quick Chat Tool Permissions
        "get_quick_chat_permission_policy" => {
            let res = service::get_quick_chat_permission_policy(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_quick_chat_permission_policy" => {
            let res =
                service::update_quick_chat_permission_policy(db, str_arg(args, "policy")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Terminal / Shell
        "get_terminal_config" => {
            let res = service::get_terminal_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_terminal_config" => {
            let res = service::update_terminal_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_available_shells" => {
            let res = service::list_available_shells();
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Browser
        "get_browser_config" => {
            let res = service::get_browser_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_browser_config" => {
            let res = service::update_browser_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // App Shell Control
        "get_app_control_config" => {
            let res = service::get_app_control_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_app_control_config" => {
            let res = service::update_app_control_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Custom Themes
        "get_custom_themes" => {
            let res = service::get_custom_themes(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_custom_themes" => {
            let res = service::save_custom_themes(db, json_arg(args, "themes")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_custom_theme" => {
            let input: helix_core::theme_ai::GenerateCustomThemeInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = service::generate_custom_theme(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "respond_app_control" => {
            let result = args
                .get("result")
                .filter(|v| !v.is_null())
                .cloned();
            service::respond_app_control(
                acp,
                str_arg(args, "requestId")?,
                bool_arg(args, "ok")?,
                result,
                opt_str_arg(args, "errorCode"),
                opt_str_arg(args, "errorMessage"),
            )
            .await?;
            Ok(Value::Null)
        }
        "detect_browser_executable" => {
            let res = service::detect_browser_executable();
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_get_state" => {
            let res = service::browser_get_state(acp, opt_str_arg(args, "sessionId")).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_open" => {
            let res = service::browser_open(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "url")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_back" => {
            let res = service::browser_back(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_forward" => {
            let res = service::browser_forward(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_reload" => {
            let res = service::browser_reload(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_screenshot" => {
            let res = service::browser_screenshot(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_scroll" => {
            let res = service::browser_scroll(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "direction")?,
                i64_arg(args, "amount")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_click_at" => {
            let res = service::browser_click_at(
                db,
                acp,
                &state.event_sink,
                f64_arg(args, "xRatio")?,
                f64_arg(args, "yRatio")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_send_key" => {
            let res = service::browser_send_key(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "key")?,
                opt_str_arg(args, "text"),
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_manual_login" => {
            let res = service::browser_manual_login(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "url"),
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_close" => {
            service::browser_close(acp, &state.event_sink, opt_str_arg(args, "sessionId")).await?;
            Ok(Value::Null)
        }
        "browser_pick_element" => {
            let res = service::browser_pick_element(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(res)
        }
        "open_file_link"
        | "reveal_session_workspace_file"
        | "open_file_in_default_app"
        | "download_session_workspace_file"
        | "browser_popout_window" => {
            Err("This action is only available in the desktop app".to_string())
        }
        "pick_executable_file" | "pick_directory" => Ok(Value::Null),
        "list_filesystem_entries" => {
            let path = opt_str_arg(args, "path");
            let include_files = args
                .get("includeFiles")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let show_hidden = args
                .get("showHidden")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res = tokio::task::spawn_blocking(move || {
                helix_core::filesystem::list_filesystem_entries(path, include_files, show_hidden)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_directory" => {
            let parent_path = str_arg(args, "parentPath")?;
            let name = str_arg(args, "name")?;
            let res = tokio::task::spawn_blocking(move || {
                helix_core::filesystem::create_directory(parent_path, name)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_team_presets" => {
            let res = helix_core::teamwork::list_team_presets(db, opt_str_arg(args, "projectId"))
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_team_preset" => {
            let input: helix_core::teamwork::TeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::create_team_preset(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_team_preset" => {
            let input: helix_core::teamwork::TeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::update_team_preset(db, str_arg(args, "id")?, input)
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_team_preset" => {
            helix_core::teamwork::delete_team_preset(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "generate_team_preset" => {
            let input: helix_core::teamwork::GenerateTeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::engine::generate_team_preset(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_teamwork_run" => {
            let input: helix_core::teamwork::StartTeamworkRunInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::engine::start_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "refine_teamwork_plan" => {
            let res = helix_core::teamwork::engine::refine_teamwork_plan(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
                str_arg(args, "feedback")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_teamwork_runs_for_session" => {
            let res = helix_core::teamwork::list_teamwork_runs_for_session(
                db,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_teamwork_run_snapshot" => {
            let res =
                helix_core::teamwork::get_teamwork_run_snapshot(db, str_arg(args, "runId")?)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "approve_teamwork_run" => {
            let res = helix_core::teamwork::engine::approve_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resume_teamwork_run" => {
            let res = helix_core::teamwork::engine::resume_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_teamwork_run" => {
            let res = helix_core::teamwork::engine::cancel_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_teamwork_task" => {
            let task: helix_core::teamwork::UpsertTeamworkTaskInput =
                serde_json::from_value(args.get("task").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::upsert_teamwork_tasks(
                db,
                Some(&state.event_sink),
                str_arg(args, "runId")?,
                vec![task],
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_teamwork_task" => {
            let patch: helix_core::teamwork::UpdateTeamworkTaskPatch =
                serde_json::from_value(args.get("patch").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::update_teamwork_task(
                db,
                Some(&state.event_sink),
                str_arg(args, "taskId")?,
                patch,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_teamwork_task" => {
            helix_core::teamwork::delete_teamwork_task(
                db,
                Some(&state.event_sink),
                str_arg(args, "taskId")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "retry_teamwork_task" => {
            let config_options: Option<std::collections::HashMap<String, String>> = args
                .get("configOptions")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res = helix_core::teamwork::engine::retry_teamwork_task(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "taskId")?,
                opt_str_arg(args, "assignedRole"),
                opt_str_arg(args, "agentConnectionId"),
                config_options,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_teamwork_run_config" => {
            let max_retries = args.get("maxRetries").and_then(|v| v.as_i64());
            let max_parallel_workers = args.get("maxParallelWorkers").and_then(|v| v.as_i64());
            let roles: Option<Vec<helix_core::teamwork::TeamRoleConfig>> = args
                .get("roles")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid roles: {}", e))?;
            let res = helix_core::teamwork::engine::update_teamwork_run_config(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
                max_retries,
                max_parallel_workers,
                roles,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "skip_teamwork_task" => {
            let res = helix_core::teamwork::engine::skip_teamwork_task(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "taskId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "add_teamwork_note" => {
            let res = helix_core::teamwork::add_teamwork_note(
                db,
                Some(&state.event_sink),
                str_arg(args, "runId")?,
                opt_str_arg(args, "taskId"),
                "user".to_string(),
                "User".to_string(),
                str_arg(args, "kind")?,
                str_arg(args, "content")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "merge_teamwork_task_worktree" => {
            let res = helix_core::teamwork::engine::merge_teamwork_task_worktree(
                Some(&state.event_sink),
                db,
                str_arg(args, "taskId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_source_control_configs" => {
            let res = service::list_source_control_configs(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_source_control_config" => {
            let res = service::upsert_source_control_config(
                db,
                acp,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                opt_str_arg(args, "authMode").unwrap_or_else(|| "auto".to_string()),
                opt_str_arg(args, "tokenRef").unwrap_or_default(),
                args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_source_control_config" => {
            service::delete_source_control_config(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "test_source_control_connection" => {
            let res = service::test_source_control_connection(
                db,
                acp,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                opt_str_arg(args, "organizationHint"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_project_source_control" => {
            let res = service::detect_project_source_control(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_git_branches" => {
            let res = service::get_project_git_branches(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "checkout_project_git_branch" => {
            let res = service::checkout_project_git_branch(
                db,
                str_arg(args, "projectId")?,
                str_arg(args, "branch")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_source_control" => {
            let res =
                service::get_project_source_control(db, acp, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_source_control" => {
            let res = service::update_project_source_control(
                db,
                str_arg(args, "projectId")?,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                str_arg(args, "repoPath")?,
                str_arg(args, "issueScope")?,
                opt_str_arg(args, "defaultBranch").unwrap_or_else(|| "main".to_string()),
                args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_source_control" => {
            service::delete_project_source_control(db, str_arg(args, "projectId")?).await?;
            Ok(Value::Null)
        }
        "list_pull_requests" => {
            let filter: Option<helix_core::source_control::PullRequestListFilter> = args
                .get("filter")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res =
                service::list_pull_requests(db, acp, str_arg(args, "projectId")?, filter).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res =
                service::get_pull_request(db, acp, str_arg(args, "projectId")?, number).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request_diff" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res =
                service::get_pull_request_diff(db, acp, str_arg(args, "projectId")?, number)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_pull_request" => {
            let input: helix_core::source_control::CreatePullRequestInput =
                serde_json::from_value(
                    args.get("input")
                        .cloned()
                        .ok_or_else(|| "Missing 'input'".to_string())?,
                )
                .map_err(|e| format!("Invalid PR input: {}", e))?;
            let res = service::create_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                input,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "comment_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::comment_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "body")?,
                opt_str_arg(args, "threadId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "review_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            service::review_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "verdict")?,
                opt_str_arg(args, "body"),
            )
            .await?;
            Ok(Value::Null)
        }
        "merge_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            service::merge_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                opt_str_arg(args, "method"),
                opt_str_arg(args, "commitTitle"),
            )
            .await?;
            Ok(Value::Null)
        }
        "checkout_pull_request_session" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::checkout_pull_request_session(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_git_branch" => {
            let res = service::get_session_git_branch(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "push_session_git_branch" => {
            let res = service::push_session_git_branch(
                db,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "branch"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_issues" => {
            let filter: Option<helix_core::source_control::IssueListFilter> = args
                .get("filter")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res = service::list_issues(db, acp, str_arg(args, "projectId")?, filter).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_issue" => {
            let res = service::get_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_issue" => {
            let input: helix_core::source_control::CreateIssueInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing 'input'".to_string())?,
            )
            .map_err(|e| format!("Invalid issue input: {}", e))?;
            let res = service::create_issue(db, acp, str_arg(args, "projectId")?, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "comment_issue" => {
            let res = service::comment_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                str_arg(args, "body")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_issue_state" => {
            service::update_issue_state(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                str_arg(args, "state")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "start_session_from_issue" => {
            let res = service::start_session_from_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                args.get("createWorktree")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_source_control_links" => {
            let res =
                service::list_session_source_control_links(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "link_session_source_control_item" => {
            let res = service::link_session_source_control_item(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "linkType")?,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                str_arg(args, "scope")?,
                str_arg(args, "itemKey")?,
                opt_str_arg(args, "title").unwrap_or_default(),
                opt_str_arg(args, "url").unwrap_or_default(),
                opt_str_arg(args, "state").unwrap_or_default(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "unlink_session_source_control_item" => {
            service::unlink_session_source_control_item(db, str_arg(args, "linkId")?).await?;
            Ok(Value::Null)
        }
        "list_chat_macros" => {
            let res = service::list_chat_macros(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_chat_macro" => {
            let res = service::create_chat_macro(
                db,
                str_arg(args, "trigger")?,
                opt_str_arg(args, "description").unwrap_or_default(),
                str_arg(args, "template")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_chat_macro" => {
            let res = service::update_chat_macro(
                db,
                str_arg(args, "id")?,
                str_arg(args, "trigger")?,
                opt_str_arg(args, "description").unwrap_or_default(),
                str_arg(args, "template")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_chat_macro" => {
            service::delete_chat_macro(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "voice_get_status" => {
            let res = service::voice_get_status(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_download_model" => {
            let res =
                service::voice_download_model(&state.acp_manager, state.event_sink.clone()).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_cancel_download" => {
            let res = service::voice_cancel_download(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_delete_model" => {
            let res = service::voice_delete_model(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_transcribe" => {
            let audio_base64 = str_arg(args, "audioBase64")?;
            let sample_rate = args
                .get("sampleRate")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32)
                .unwrap_or(helix_core::voice::VOICE_SAMPLE_RATE_HZ);
            let res =
                service::voice_transcribe(&state.acp_manager, audio_base64, sample_rate).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_devin_config" => {
            let res =
                service::get_project_devin_config(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_devin_config" => {
            let config: helix_core::acp::devin_api::ProjectDevinConfig = serde_json::from_value(
                args.get("config")
                    .cloned()
                    .ok_or_else(|| "Missing config".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::update_project_devin_config(db, config).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_devin_config" => {
            service::delete_project_devin_config(db, str_arg(args, "projectId")?).await?;
            Ok(Value::Null)
        }
        "list_devin_org_resources" => {
            let res = service::list_devin_org_resources(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "orgIdOverride"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_devin_session_status" => {
            let res =
                service::get_devin_session_status(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "archive_devin_session" => {
            service::archive_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "unarchive_devin_session" => {
            service::unarchive_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "terminate_devin_session" => {
            service::terminate_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "disconnect_session_acp" => {
            service::disconnect_session_acp(acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "sync_devin_session_messages" => {
            let res = service::sync_devin_session_messages(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "remoteUpdatedAt"),
                args.get("force").and_then(|v| v.as_bool()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_worker_nodes" => {
            let res = service::list_worker_nodes(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_worker_node" => {
            let res = service::get_worker_node(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_worker_node" => {
            let input: helix_core::worker_nodes::UpsertWorkerNodeInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::create_worker_node(db, acp, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_worker_node" => {
            let input: helix_core::worker_nodes::UpsertWorkerNodeInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::update_worker_node(db, acp, str_arg(args, "id")?, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_worker_node" => {
            service::delete_worker_node(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "probe_worker_node" => {
            let res = service::probe_worker_node(db, acp, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "probe_worker_agent_config_options" => {
            let res = service::probe_worker_agent_config_options(
                db,
                acp,
                str_arg(args, "nodeId")?,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_project_node_mappings" => {
            let res = service::list_project_node_mappings(
                db,
                opt_str_arg(args, "projectId"),
                opt_str_arg(args, "nodeId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_project_node_mapping" => {
            let input: helix_core::worker_nodes::UpsertProjectNodeMappingInput =
                serde_json::from_value(
                    args.get("input")
                        .cloned()
                        .ok_or_else(|| "Missing input".to_string())?,
                )
                .map_err(|e| e.to_string())?;
            let res = service::upsert_project_node_mapping(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_node_mapping" => {
            service::delete_project_node_mapping(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "get_local_worker_capabilities" => {
            let res = service::get_local_worker_capabilities(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_coordinator_advertise_url" => {
            let res = service::get_coordinator_advertise_url(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_coordinator_advertise_url" => {
            let res =
                service::set_coordinator_advertise_url(db, opt_str_arg(args, "url")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delegate_remote_task" => {
            let input: helix_core::worker::DelegateRemoteTaskInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::delegate_remote_task(sink, db, acp, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_remote_delegations" => {
            let parent_session_id = str_arg(&args, "parentSessionId")?;
            let res = service::list_remote_delegations(acp, parent_session_id).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_server_update" => {
            let platform = updater::current_platform_key();
            let info = updater::check_for_server_update(
                state.update_manifest_url.as_deref(),
                env!("CARGO_PKG_VERSION"),
                &platform,
                state.self_update_supported,
            )
            .await?;
            Ok(serde_json::to_value(info).map_err(|e| e.to_string())?)
        }
        "apply_server_update" => {
            if !state.self_update_supported {
                return Err(
                    "Self-update is only supported on standalone headless helix-server instances."
                        .to_string(),
                );
            }
            let platform = updater::current_platform_key();
            let info = updater::check_for_server_update(
                state.update_manifest_url.as_deref(),
                env!("CARGO_PKG_VERSION"),
                &platform,
                state.self_update_supported,
            )
            .await?;
            if !info.update_available {
                return Ok(json!({
                    "updated": false,
                    "version": info.current_version,
                    "message": "Server is already up to date",
                }));
            }
            let exe = std::env::current_exe()
                .map_err(|e| format!("failed to resolve executable path: {e}"))?;
            updater::download_and_install_update(
                &info,
                &exe,
                state.static_dir.as_deref(),
                Some(&state.event_sink),
            )
            .await?;

            // Trigger graceful shutdown & restart after sending the HTTP response
            let restart_tx = state.restart_tx.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                if let Some(tx) = restart_tx.lock().await.take() {
                    let _ = tx.send(());
                }
            });

            Ok(json!({
                "updated": true,
                "version": info.latest_version,
                "restarting": true,
            }))
        }
        "get_server_update_config" => {
            let cfg = updater::get_server_update_config(db).await;
            Ok(json!({
                "autoUpdateEnabled": cfg.auto_update_enabled,
                "checkIntervalMinutes": cfg.check_interval_minutes,
                "selfUpdateSupported": state.self_update_supported,
            }))
        }
        "update_server_update_config" => {
            let auto_update_enabled = bool_arg(args, "autoUpdateEnabled")?;
            let check_interval_minutes = args
                .get("checkIntervalMinutes")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(updater::DEFAULT_CHECK_INTERVAL_MINUTES);
            let cfg = updater::update_server_update_config(
                db,
                auto_update_enabled,
                check_interval_minutes,
            )
            .await?;
            Ok(json!({
                "autoUpdateEnabled": cfg.auto_update_enabled,
                "checkIntervalMinutes": cfg.check_interval_minutes,
                "selfUpdateSupported": state.self_update_supported,
            }))
        }
        other => Err(format!("Unknown RPC command: {}", other)),
    }
}
