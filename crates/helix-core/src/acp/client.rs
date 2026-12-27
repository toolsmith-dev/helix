use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use crate::acp::devin_api::{DevinCloudConfig, ProjectDevinConfig};
use crate::acp::devin_cloud::DevinCloudTransport;
use crate::acp::hermes_gateway::{HermesGatewayConfig, HermesGatewayTransport};
use crate::acp::protocol::*;
use crate::acp::transports::{
    HttpSseTransport, ServerRequestHandler, StderrCallback, StdioTransport, TrafficLogger,
    Transport, TransportError, WebSocketTransport,
};

pub struct AcpClient {
    transport: Arc<dyn Transport>,
    next_id: AtomicU64,
    available_commands: Arc<StdMutex<Vec<AvailableCommand>>>,
    default_traffic_logger: Arc<StdMutex<Option<TrafficLogger>>>,
}

impl AcpClient {
    pub async fn stdio(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
    ) -> Result<Self, TransportError> {
        Self::stdio_with_stderr(command, args, working_dir, None).await
    }

    pub async fn stdio_with_stderr(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
        on_stderr: Option<StderrCallback>,
    ) -> Result<Self, TransportError> {
        Self::stdio_with_env(command, args, working_dir, HashMap::new(), on_stderr).await
    }

    pub async fn stdio_with_env(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
        env: HashMap<String, String>,
        on_stderr: Option<StderrCallback>,
    ) -> Result<Self, TransportError> {
        let transport =
            StdioTransport::spawn_with_env(command, args, working_dir, env, on_stderr).await?;
        Ok(Self::new(Arc::new(transport)))
    }

    pub async fn websocket(url: String) -> Result<Self, TransportError> {
        Self::websocket_with_headers(url, HashMap::new()).await
    }

    pub async fn websocket_with_headers(
        url: String,
        headers: HashMap<String, String>,
    ) -> Result<Self, TransportError> {
        let transport = WebSocketTransport::connect_with_headers(url, headers).await?;
        Ok(Self::new(Arc::new(transport)))
    }

    pub async fn http_sse(base_url: String) -> Result<Self, TransportError> {
        Self::http_sse_with_headers(base_url, HashMap::new()).await
    }

    pub async fn http_sse_with_headers(
        base_url: String,
        headers: HashMap<String, String>,
    ) -> Result<Self, TransportError> {
        let transport = HttpSseTransport::connect_with_headers(base_url, headers).await?;
        Ok(Self::new(Arc::new(transport)))
    }

    pub async fn hermes_gateway(config: HermesGatewayConfig) -> Result<Self, TransportError> {
        let transport = HermesGatewayTransport::connect(config).await?;
        Ok(Self::new(Arc::new(transport)))
    }

    pub async fn devin_cloud(
        config: DevinCloudConfig,
        project_config: Option<ProjectDevinConfig>,
    ) -> Result<Self, TransportError> {
        let transport = DevinCloudTransport::connect(config, project_config).await?;
        Ok(Self::new(Arc::new(transport)))
    }

    pub fn resolved_session_id(&self) -> Option<String> {
        self.transport.resolved_session_id()
    }

    pub fn resolved_org_id(&self) -> Option<String> {
        self.transport.resolved_org_id()
    }

    pub fn subscribe_background_frames(&self) -> Option<tokio::sync::broadcast::Receiver<String>> {
        self.transport.subscribe_background_frames()
    }

    pub fn from_transport(transport: Arc<dyn Transport>) -> Self {
        Self::new(transport)
    }

    fn new(transport: Arc<dyn Transport>) -> Self {
        Self {
            transport,
            next_id: AtomicU64::new(1),
            available_commands: Arc::new(StdMutex::new(Vec::new())),
            default_traffic_logger: Arc::new(StdMutex::new(None)),
        }
    }

    pub fn set_traffic_logger(&self, logger: TrafficLogger) {
        if let Ok(mut slot) = self.default_traffic_logger.lock() {
            *slot = Some(logger);
        }
    }

    fn current_traffic_logger(&self) -> Option<TrafficLogger> {
        self.default_traffic_logger
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    pub async fn recent_diagnostics(&self) -> Option<(Option<String>, Option<String>)> {
        self.transport.recent_diagnostics().await
    }

    fn capture_update_line(
        available_commands: &Arc<StdMutex<Vec<AvailableCommand>>>,
        line: &str,
    ) {
        if let Some(SessionUpdate::AvailableCommands { commands }) =
            parse_session_update_notification(line)
        {
            if let Ok(mut guard) = available_commands.lock() {
                *guard = commands;
            }
        }
    }

    pub fn available_commands(&self) -> Vec<AvailableCommand> {
        self.available_commands
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub async fn drain_notifications(&self, initial_timeout_ms: u64) {
        for idx in 0..16 {
            let ms = if idx == 0 { initial_timeout_ms } else { 40 };
            match tokio::time::timeout(Duration::from_millis(ms), self.transport.recv()).await {
                Ok(Ok(Some(line))) => {
                    Self::capture_update_line(&self.available_commands, &line);
                }
                _ => break,
            }
        }
    }

    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst)
    }

    pub async fn initialize(&self) -> Result<InitializeResult, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "initialize".to_string(),
            params: Some(InitializeParams::default_for("helix")),
        };
        let request = serde_json::to_string(&req)?;
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(|_| {}),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<InitializeResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => Ok(r),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "initialize returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    pub async fn authenticate(&self, method_id: String) -> Result<serde_json::Value, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "authenticate".to_string(),
            params: Some(AuthenticateParams { method_id }),
        };
        let request = serde_json::to_string(&req)?;
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(|_| {}),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<serde_json::Value> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => Ok(r),
            (None, None) => Ok(serde_json::Value::Null),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
        }
    }

    pub async fn session_new(&self, cwd: String) -> Result<SessionNewResult, TransportError> {
        self.session_new_with_mcp(cwd, vec![]).await
    }

    pub async fn session_new_with_mcp(
        &self,
        cwd: String,
        mcp_servers: Vec<serde_json::Value>,
    ) -> Result<SessionNewResult, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/new".to_string(),
            params: Some(SessionNewParams { cwd, mcp_servers }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<SessionNewResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => {
                if !r.available_commands.is_empty() {
                    if let Ok(mut guard) = self.available_commands.lock() {
                        *guard = r.available_commands.clone();
                    }
                }
                Ok(r)
            }
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/new returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    async fn session_resume_or_load_with_updates<F>(
        &self,
        method: &str,
        session_id: String,
        cwd: String,
        mcp_servers: Vec<serde_json::Value>,
        on_update: F,
    ) -> Result<SessionNewResult, TransportError>
    where
        F: Fn(SessionUpdate) + Send + Sync + 'static,
    {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: method.to_string(),
            params: Some(SessionResumeParams {
                session_id: session_id.clone(),
                cwd,
                mcp_servers,
            }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                    if let Some(update) = parse_session_update_notification(&line) {
                        on_update(update);
                    }
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<serde_json::Value> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(mut val), _) => {
                if let Some(obj) = val.as_object_mut() {
                    if !obj.contains_key("sessionId") {
                        obj.insert(
                            "sessionId".to_string(),
                            serde_json::Value::String(session_id),
                        );
                    }
                }
                let parsed: SessionNewResult = serde_json::from_value(val)?;
                if !parsed.available_commands.is_empty() {
                    if let Ok(mut guard) = self.available_commands.lock() {
                        *guard = parsed.available_commands.clone();
                    }
                }
                Ok(parsed)
            }
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(format!(
                "{} returned empty JSON-RPC response (missing both result and error)",
                method
            ))),
        }
    }

    pub async fn session_resume_with_mcp(
        &self,
        session_id: String,
        cwd: String,
        mcp_servers: Vec<serde_json::Value>,
    ) -> Result<SessionNewResult, TransportError> {
        self.session_resume_or_load_with_updates(
            "session/resume",
            session_id,
            cwd,
            mcp_servers,
            |_| {},
        )
        .await
    }

    pub async fn session_resume(
        &self,
        session_id: String,
        cwd: String,
    ) -> Result<SessionNewResult, TransportError> {
        self.session_resume_with_mcp(session_id, cwd, vec![])
            .await
    }

    pub async fn session_load_with_updates<F>(
        &self,
        session_id: String,
        cwd: String,
        on_update: F,
    ) -> Result<SessionNewResult, TransportError>
    where
        F: Fn(SessionUpdate) + Send + Sync + 'static,
    {
        self.session_resume_or_load_with_updates(
            "session/load",
            session_id,
            cwd,
            vec![],
            on_update,
        )
        .await
    }

    pub async fn session_load_with_mcp(
        &self,
        session_id: String,
        cwd: String,
        mcp_servers: Vec<serde_json::Value>,
    ) -> Result<SessionNewResult, TransportError> {
        self.session_resume_or_load_with_updates(
            "session/load",
            session_id,
            cwd,
            mcp_servers,
            |_| {},
        )
        .await
    }

    pub async fn session_load(
        &self,
        session_id: String,
        cwd: String,
    ) -> Result<SessionNewResult, TransportError> {
        self.session_load_with_mcp(session_id, cwd, vec![]).await
    }

    pub async fn session_fork_with_mcp(
        &self,
        session_id: String,
        cwd: String,
        mcp_servers: Vec<serde_json::Value>,
        message_id: Option<String>,
    ) -> Result<SessionNewResult, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/fork".to_string(),
            params: Some(SessionForkParams {
                session_id,
                cwd,
                mcp_servers,
                message_id,
            }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<SessionNewResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => {
                if r.session_id.trim().is_empty() {
                    return Err(TransportError::Agent(
                        "session/fork returned empty sessionId".to_string(),
                    ));
                }
                if !r.available_commands.is_empty() {
                    if let Ok(mut guard) = self.available_commands.lock() {
                        *guard = r.available_commands.clone();
                    }
                }
                Ok(r)
            }
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/fork returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    pub async fn session_fork(
        &self,
        session_id: String,
        cwd: String,
    ) -> Result<SessionNewResult, TransportError> {
        self.session_fork_with_mcp(session_id, cwd, vec![], None)
            .await
    }

    pub async fn session_list(
        &self,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> Result<SessionListResult, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/list".to_string(),
            params: Some(SessionListParams { cwd, cursor }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<SessionListResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => Ok(r),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/list returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    pub async fn set_config_option(
        &self,
        session_id: String,
        config_id: String,
        value: String,
    ) -> Result<Vec<SessionConfigOption>, TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/set_config_option".to_string(),
            params: Some(SetConfigOptionParams {
                session_id,
                config_id,
                value,
            }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<SetConfigOptionResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => Ok(r.config_options),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/set_config_option returned empty JSON-RPC response (missing both result and error)".to_string(),
            )),
        }
    }

    pub async fn set_mode(
        &self,
        session_id: String,
        mode_id: String,
    ) -> Result<(), TransportError> {
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/set_mode".to_string(),
            params: Some(SetSessionModeParams {
                session_id,
                mode_id,
            }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    Self::capture_update_line(&cmds_ref, &line);
                }),
                None,
                self.current_traffic_logger(),
            )
            .await?;
        let resp: JsonRpcResponse<serde_json::Value> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(_), _) => Ok(()),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/set_mode returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    pub async fn prompt_blocks_streaming_with_envelope_handlers(
        &self,
        session_id: String,
        prompt: Vec<PromptContentBlock>,
        on_update: impl Fn(ParsedSessionUpdate) + Send + Sync + 'static,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<SessionPromptResult, TransportError> {
        let root_session_id = session_id.clone();
        let id = self.next_id();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: "session/prompt".to_string(),
            params: Some(SessionPromptParams { session_id, prompt }),
        };
        let request = serde_json::to_string(&req)?;
        let cmds_ref = self.available_commands.clone();
        let effective_traffic = on_traffic.or_else(|| self.current_traffic_logger());
        let response = self
            .transport
            .request_response_with_handlers(
                request,
                Box::new(move |line| {
                    if let Some(envelope) = parse_session_update_envelope(&line) {
                        let is_root = envelope.session_id.as_deref() == Some(&root_session_id)
                            || envelope.session_id.is_none();
                        if is_root {
                            if let SessionUpdate::AvailableCommands { ref commands } =
                                envelope.update
                            {
                                if let Ok(mut guard) = cmds_ref.lock() {
                                    *guard = commands.clone();
                                }
                            }
                        }
                        on_update(envelope);
                    }
                }),
                on_server_request,
                effective_traffic,
            )
            .await?;
        let resp: JsonRpcResponse<SessionPromptResult> = serde_json::from_str(&response)?;
        match (resp.result, resp.error) {
            (Some(r), _) => Ok(r),
            (_, Some(e)) => Err(TransportError::Agent(e.message)),
            _ => Err(TransportError::NoResponseDetails(
                "session/prompt returned empty JSON-RPC response (missing both result and error)"
                    .to_string(),
            )),
        }
    }

    pub async fn prompt_blocks_streaming_with_handlers(
        &self,
        session_id: String,
        prompt: Vec<PromptContentBlock>,
        on_update: impl Fn(SessionUpdate) + Send + Sync + 'static,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<SessionPromptResult, TransportError> {
        self.prompt_blocks_streaming_with_envelope_handlers(
            session_id,
            prompt,
            move |envelope| on_update(envelope.update),
            on_server_request,
            on_traffic,
        )
        .await
    }

    pub async fn prompt_streaming_with_handlers(
        &self,
        session_id: String,
        content: String,
        on_update: impl Fn(SessionUpdate) + Send + Sync + 'static,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<SessionPromptResult, TransportError> {
        self.prompt_blocks_streaming_with_handlers(
            session_id,
            vec![PromptContentBlock::text(content)],
            on_update,
            on_server_request,
            on_traffic,
        )
        .await
    }

    pub async fn prompt_streaming(
        &self,
        session_id: String,
        content: String,
        on_update: impl Fn(SessionUpdate) + Send + Sync + 'static,
    ) -> Result<SessionPromptResult, TransportError> {
        self.prompt_streaming_with_handlers(session_id, content, on_update, None, None)
            .await
    }

    pub async fn prompt(
        &self,
        session_id: String,
        content: String,
    ) -> Result<SessionPromptResult, TransportError> {
        self.prompt_streaming(session_id, content, |_| {}).await
    }

    pub async fn recv_update(&self) -> Result<Option<SessionUpdate>, TransportError> {
        match self.transport.recv().await? {
            Some(line) => Ok(parse_session_update_notification(&line)),
            None => Ok(None),
        }
    }

    pub async fn cancel(&self, session_id: String) -> Result<(), TransportError> {
        let notif = JsonRpcNotification {
            jsonrpc: "2.0".to_string(),
            method: "session/cancel".to_string(),
            params: Some(SessionCancelParams { session_id }),
        };
        let message = serde_json::to_string(&notif)?;
        self.transport.send(message).await?;
        Ok(())
    }

    pub async fn close(&self) -> Result<(), TransportError> {
        self.transport.close().await
    }
}
