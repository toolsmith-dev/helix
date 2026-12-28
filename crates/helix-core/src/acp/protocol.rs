use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub protocol_version: u32,
    pub client_info: ClientInfo,
    pub client_capabilities: ClientCapabilities,
}

impl InitializeParams {
    pub fn default_for(client_name: impl Into<String>) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            client_info: ClientInfo {
                name: client_name.into(),
                version: env!("CARGO_PKG_VERSION").to_string(),
            },
            client_capabilities: ClientCapabilities {
                terminal: Some(true),
                session: Some(serde_json::json!({ "compaction": {} })),
                ..Default::default()
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub experimental: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_capabilities: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthenticateParams {
    pub method_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: Value,
    #[serde(default)]
    pub agent_info: Option<AgentInfo>,
    #[serde(default)]
    pub agent_capabilities: Option<Value>,
    #[serde(default)]
    pub auth_methods: Vec<AcpAuthMethod>,
}

impl InitializeResult {
    fn cap_enabled(val: Option<&Value>) -> bool {
        match val {
            Some(Value::Bool(b)) => *b,
            Some(Value::Object(_)) => true,
            _ => false,
        }
    }

    pub fn supports_session_resume(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("sessionCapabilities"))
                .and_then(|sc| sc.get("resume")),
        )
    }

    pub fn supports_session_load(&self) -> bool {
        let caps = self.agent_capabilities.as_ref();
        Self::cap_enabled(caps.and_then(|c| c.get("loadSession")))
            || Self::cap_enabled(
                caps.and_then(|c| c.get("sessionCapabilities"))
                    .and_then(|sc| sc.get("load")),
            )
    }

    pub fn supports_session_list(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("sessionCapabilities"))
                .and_then(|sc| sc.get("list")),
        )
    }

    pub fn supports_session_fork(&self) -> bool {
        let caps = self.agent_capabilities.as_ref();
        Self::cap_enabled(caps.and_then(|c| c.get("forkSession")))
            || Self::cap_enabled(
                caps.and_then(|c| c.get("sessionCapabilities"))
                    .and_then(|sc| sc.get("fork")),
            )
    }

    pub fn supports_image_prompts(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("promptCapabilities"))
                .and_then(|pc| pc.get("image")),
        )
    }

    pub fn supports_audio_prompts(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("promptCapabilities"))
                .and_then(|pc| pc.get("audio")),
        )
    }

    pub fn supports_embedded_context(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("promptCapabilities"))
                .and_then(|pc| pc.get("embeddedContext")),
        )
    }

    pub fn supports_mcp_http(&self) -> bool {
        Self::cap_enabled(
            self.agent_capabilities
                .as_ref()
                .and_then(|c| c.get("mcpCapabilities"))
                .and_then(|mc| mc.get("http")),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNewParams {
    pub cwd: String,
    pub mcp_servers: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResumeParams {
    pub session_id: String,
    pub cwd: String,
    pub mcp_servers: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLoadParams {
    pub session_id: String,
    pub cwd: String,
    pub mcp_servers: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionForkParams {
    pub session_id: String,
    pub cwd: String,
    #[serde(default)]
    pub mcp_servers: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpListedSession {
    pub session_id: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionListResult {
    #[serde(default)]
    pub sessions: Vec<AcpListedSession>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigOptionChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

fn default_select_type() -> String {
    "select".to_string()
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ConfigOptionEntry {
    Choice(ConfigOptionChoice),
    Group {
        #[allow(dead_code)]
        group: String,
        #[allow(dead_code)]
        name: Option<String>,
        options: Vec<ConfigOptionChoice>,
    },
}

fn deserialize_config_option_choices<'de, D>(
    deserializer: D,
) -> Result<Vec<ConfigOptionChoice>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let entries = Vec::<ConfigOptionEntry>::deserialize(deserializer)?;
    let mut out = Vec::new();
    for entry in entries {
        match entry {
            ConfigOptionEntry::Choice(choice) => out.push(choice),
            ConfigOptionEntry::Group {
                group,
                name,
                options,
            } => {
                let label = name.filter(|n| !n.trim().is_empty()).unwrap_or(group);
                for mut choice in options {
                    choice.group = Some(label.clone());
                    out.push(choice);
                }
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigOption {
    #[serde(alias = "configId")]
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(rename = "type", default = "default_select_type")]
    pub kind: String,
    pub current_value: String,
    #[serde(default, deserialize_with = "deserialize_config_option_choices")]
    pub options: Vec<ConfigOptionChoice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNewResult {
    pub session_id: String,
    #[serde(default)]
    pub config_options: Vec<SessionConfigOption>,
    #[serde(default)]
    pub models: Option<Value>,
    #[serde(default)]
    pub modes: Option<Value>,
    #[serde(default)]
    pub available_commands: Vec<AvailableCommand>,
}

impl SessionNewResult {
    /// Returns `configOptions` when provided by the agent, or synthesizes
    /// `model` and `mode` options from legacy `models`/`modes` fields.
    pub fn resolved_config_options(&self) -> Vec<SessionConfigOption> {
        if !self.config_options.is_empty() {
            return self.config_options.clone();
        }

        let mut synthesized = Vec::new();

        if let Some(models) = &self.models {
            if let Some(available) = models.get("availableModels").and_then(|v| v.as_array()) {
                let current = models
                    .get("currentModelId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let choices: Vec<ConfigOptionChoice> = available
                    .iter()
                    .filter_map(|m| {
                        let id = m.get("modelId")?.as_str()?.to_string();
                        let name = m
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or(&id)
                            .to_string();
                        Some(ConfigOptionChoice {
                            value: id,
                            name,
                            description: None,
                            group: None,
                        })
                    })
                    .collect();
                if !choices.is_empty() {
                    synthesized.push(SessionConfigOption {
                        id: "model".to_string(),
                        name: "Model".to_string(),
                        category: Some("model".to_string()),
                        kind: "select".to_string(),
                        current_value: current,
                        options: choices,
                    });
                }
            }
        }

        if let Some(modes) = &self.modes {
            if let Some(available) = modes.get("availableModes").and_then(|v| v.as_array()) {
                let current = modes
                    .get("currentModeId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let choices: Vec<ConfigOptionChoice> = available
                    .iter()
                    .filter_map(|m| {
                        let id = m.get("id")?.as_str()?.to_string();
                        let name = m
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or(&id)
                            .to_string();
                        let description = m
                            .get("description")
                            .and_then(|d| d.as_str())
                            .map(String::from);
                        Some(ConfigOptionChoice {
                            value: id,
                            name,
                            description,
                            group: None,
                        })
                    })
                    .collect();
                if !choices.is_empty() {
                    synthesized.push(SessionConfigOption {
                        id: "mode".to_string(),
                        name: "Mode".to_string(),
                        category: Some("mode".to_string()),
                        kind: "select".to_string(),
                        current_value: current,
                        options: choices,
                    });
                }
            }
        }

        synthesized
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConfigOptionParams {
    pub session_id: String,
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConfigOptionResult {
    #[serde(default)]
    pub config_options: Vec<SessionConfigOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModeParams {
    pub session_id: String,
    pub mode_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedResourcePayload {
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromptContentBlock {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<EmbeddedResourcePayload>,
}

impl PromptContentBlock {
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            kind: "text".to_string(),
            text: Some(text.into()),
            data: None,
            mime_type: None,
            resource: None,
        }
    }

    pub fn image(data: impl Into<String>, mime_type: impl Into<String>) -> Self {
        Self {
            kind: "image".to_string(),
            text: None,
            data: Some(data.into()),
            mime_type: Some(mime_type.into()),
            resource: None,
        }
    }

    pub fn audio(data: impl Into<String>, mime_type: impl Into<String>) -> Self {
        Self {
            kind: "audio".to_string(),
            text: None,
            data: Some(data.into()),
            mime_type: Some(mime_type.into()),
            resource: None,
        }
    }

    pub fn embedded_text_resource(
        uri: impl Into<String>,
        mime_type: Option<String>,
        text: impl Into<String>,
    ) -> Self {
        Self {
            kind: "resource".to_string(),
            text: None,
            data: None,
            mime_type: None,
            resource: Some(EmbeddedResourcePayload {
                uri: uri.into(),
                mime_type,
                text: Some(text.into()),
                blob: None,
            }),
        }
    }

    pub fn embedded_blob_resource(
        uri: impl Into<String>,
        mime_type: Option<String>,
        blob: impl Into<String>,
    ) -> Self {
        Self {
            kind: "resource".to_string(),
            text: None,
            data: None,
            mime_type: None,
            resource: Some(EmbeddedResourcePayload {
                uri: uri.into(),
                mime_type,
                text: None,
                blob: Some(blob.into()),
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPromptParams {
    pub session_id: String,
    pub prompt: Vec<PromptContentBlock>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPromptResult {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub usage: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUpdateNotification {
    pub session_id: String,
    pub update: SessionUpdate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestParams {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub tool_call: Option<Value>,
    #[serde(default)]
    pub options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AvailableCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_hint: Option<String>,
}

fn default_plan_status() -> String {
    "pending".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntry {
    pub content: String,
    #[serde(default = "default_plan_status")]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStateSnapshot {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Normalizes an ACP `subagent_update` state snapshot into a canonical status
/// (`"running"`, `"failed"`, `"cancelled"`, or `"completed"`) and optional result/error message.
pub fn normalize_subagent_status(state: &SubagentStateSnapshot) -> (&'static str, Option<String>) {
    let unfinished_message = match state.stop_reason.as_deref() {
        Some("refusal") => Some(
            "The agent refused this request. The agent's next turn won't include this message or its reply.",
        ),
        Some("max_tokens") => {
            Some("The agent stopped because its reply reached the output token limit.")
        }
        Some("max_turn_requests") => {
            Some("The agent stopped because it reached its request limit for this turn.")
        }
        _ => None,
    };

    let state_lower = state.state.trim().to_ascii_lowercase();
    let status = if matches!(
        state_lower.as_str(),
        "running" | "requires_action" | "in_progress" | "pending" | "working"
    ) {
        "running"
    } else if state_lower == "waiting" {
        "waiting"
    } else if state.stop_reason.as_deref() == Some("error")
        || unfinished_message.is_some()
        || matches!(state_lower.as_str(), "failed" | "error")
    {
        "failed"
    } else if state.stop_reason.as_deref() == Some("cancelled")
        || matches!(state_lower.as_str(), "unknown" | "cancelled" | "canceled")
    {
        "cancelled"
    } else if state_lower == "killed" {
        "killed"
    } else if state_lower == "stopped" {
        "stopped"
    } else {
        "completed"
    };

    let result = state
        .error
        .clone()
        .or_else(|| unfinished_message.map(String::from));

    (status, result)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedSessionUpdate {
    pub session_id: Option<String>,
    pub update: SessionUpdate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionUpdate {
    TextDelta {
        delta: String,
    },
    UserTextDelta {
        delta: String,
    },
    ThoughtDelta {
        delta: String,
    },
    SessionInfo {
        title: Option<String>,
    },
    AvailableCommands {
        commands: Vec<AvailableCommand>,
    },
    ConfigOptions {
        config_options: Vec<SessionConfigOption>,
    },
    Plan {
        entries: Vec<PlanEntry>,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        tool_call_id: String,
        title: String,
        name: Option<String>,
        status: String,
        kind: Option<String>,
        command: Option<String>,
        output: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        locations: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    SubagentUpdate {
        session_id: String,
        parent_session_id: Option<String>,
        /// Patch semantics: None = omitted/unchanged, Some(None) = null/clear, Some(Some(v)) = set.
        title: Option<Option<String>>,
        description: Option<Option<String>>,
        cwd: Option<Option<String>>,
        state: Option<Option<SubagentStateSnapshot>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SessionMessage {
        message_id: String,
        sender_session_id: Option<String>,
        recipient_session_id: Option<String>,
        text: String,
    },
    Usage {
        usage: Value,
    },
    #[serde(rename_all = "camelCase")]
    CompactionUpdate {
        compaction_id: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_tokens: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    CompactionSummaryChunk {
        compaction_id: String,
        delta: String,
    },
    Stop {
        stop_reason: String,
    },
    Error {
        message: String,
    },
    Unknown {
        kind: String,
        raw: Value,
    },
}

fn extract_compaction_summary(raw: Option<&Value>) -> Option<String> {
    let val = raw?;
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        return if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(arr) = val.as_array() {
        let parts: Vec<&str> = arr
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(|t| t.as_str())
                    .or_else(|| item.as_str())
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !parts.is_empty() {
            return Some(parts.join("\n\n"));
        }
    }
    None
}

fn extract_compaction_token_count(update: &Value, keys: &[&str]) -> Option<u64> {
    for container in [Some(update), update.get("_meta"), update.get("meta")] {
        let Some(obj) = container else {
            continue;
        };
        for key in keys {
            if let Some(n) = obj.get(*key).and_then(|v| v.as_u64()) {
                return Some(n);
            }
        }
    }
    None
}

fn push_unique_location(out: &mut Vec<String>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/dev/null" {
        return;
    }
    let normalized = if let Some(rest) = trimmed.strip_prefix("file://") {
        // Convert file:///C:/... -> C:/... and file:///home/... -> /home/...
        let bytes = rest.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' && bytes[1].is_ascii_alphabetic()
        {
            &rest[1..]
        } else {
            rest
        }
    } else {
        trimmed
    };
    let normalized = normalized.trim();
    if normalized.is_empty() {
        return;
    }
    if !out.iter().any(|existing| existing == normalized) {
        out.push(normalized.to_string());
    }
}

fn extract_paths_from_patch_text(text: &str, out: &mut Vec<String>) {
    for line in text.lines() {
        let trimmed = line.trim();
        for prefix in [
            "*** Update File:",
            "*** Add File:",
            "*** Delete File:",
            "*** Move to:",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                push_unique_location(out, rest.trim().trim_matches('"'));
            }
        }
        for prefix in ["+++ ", "--- "] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let candidate = rest.split('\t').next().unwrap_or(rest).trim();
                let candidate = candidate
                    .strip_prefix("a/")
                    .or_else(|| candidate.strip_prefix("b/"))
                    .unwrap_or(candidate);
                if candidate != "/dev/null" && !candidate.is_empty() {
                    push_unique_location(out, candidate.trim_matches('"'));
                }
            }
        }
    }
}

fn extract_paths_from_input_value(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 4 {
        return;
    }
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                || (trimmed.starts_with('[') && trimmed.ends_with(']'))
            {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    extract_paths_from_input_value(&parsed, out, depth + 1);
                    return;
                }
            }
            if trimmed.contains("*** Update File:")
                || trimmed.contains("*** Add File:")
                || trimmed.contains("*** Delete File:")
                || trimmed.contains("*** Move to:")
                || trimmed.contains("\n+++ ")
                || trimmed.starts_with("--- ")
            {
                extract_paths_from_patch_text(trimmed, out);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                extract_paths_from_input_value(item, out, depth + 1);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                let key_low = k.to_ascii_lowercase();
                if matches!(
                    key_low.as_str(),
                    "path"
                        | "file_path"
                        | "filepath"
                        | "target_file"
                        | "targetfile"
                        | "target_path"
                        | "targetpath"
                        | "absolute_path"
                        | "absolutepath"
                        | "file"
                        | "filename"
                        | "destination"
                        | "dest"
                        | "dest_path"
                        | "destpath"
                        | "destination_path"
                        | "destinationpath"
                        | "source"
                        | "src"
                        | "source_path"
                        | "sourcepath"
                        | "old_path"
                        | "oldpath"
                        | "new_path"
                        | "newpath"
                        | "old_file"
                        | "oldfile"
                        | "new_file"
                        | "newfile"
                        | "from"
                        | "to"
                        | "notebook_path"
                        | "notebookpath"
                        | "uri"
                ) {
                    if let Some(s) = v.as_str() {
                        push_unique_location(out, s);
                    }
                } else if matches!(
                    key_low.as_str(),
                    "paths"
                        | "files"
                        | "file_paths"
                        | "filepaths"
                        | "target_files"
                        | "targetfiles"
                        | "targets"
                ) {
                    if let Some(arr) = v.as_array() {
                        for item in arr {
                            if let Some(s) = item.as_str() {
                                push_unique_location(out, s);
                            } else {
                                extract_paths_from_input_value(item, out, depth + 1);
                            }
                        }
                    }
                } else if matches!(
                    key_low.as_str(),
                    "edits" | "changes" | "operations" | "patches" | "replacements"
                ) {
                    extract_paths_from_input_value(v, out, depth + 1);
                } else if matches!(key_low.as_str(), "patch" | "diff" | "input") {
                    if let Some(s) = v.as_str() {
                        extract_paths_from_patch_text(s, out);
                    }
                }
            }
        }
        _ => {}
    }
}

/// Extract touched file paths from an ACP `tool_call` / `tool_call_update` payload
/// (or a `session/request_permission` `toolCall` object).
pub fn extract_tool_locations(update: &Value) -> Vec<String> {
    let mut out = Vec::new();

    if let Some(locs) = update.get("locations").and_then(|v| v.as_array()) {
        for loc in locs {
            if let Some(s) = loc.as_str() {
                push_unique_location(&mut out, s);
            } else if let Some(obj) = loc.as_object() {
                if let Some(p) = obj.get("path").and_then(|v| v.as_str()) {
                    push_unique_location(&mut out, p);
                } else if let Some(u) = obj.get("uri").and_then(|v| v.as_str()) {
                    push_unique_location(&mut out, u);
                }
            }
        }
    }

    if let Some(content) = update.get("content").and_then(|v| v.as_array()) {
        for item in content {
            if let Some(obj) = item.as_object() {
                let is_diff = obj
                    .get("type")
                    .and_then(|v| v.as_str())
                    .map(|t| t.eq_ignore_ascii_case("diff"))
                    .unwrap_or(false);
                if is_diff {
                    if let Some(p) = obj.get("path").and_then(|v| v.as_str()) {
                        push_unique_location(&mut out, p);
                    }
                }
            }
        }
    }

    if let Some(input) = update.get("rawInput").or_else(|| update.get("args")) {
        extract_paths_from_input_value(input, &mut out, 0);
    }

    out
}

pub const MAX_LIVE_TOOL_FIELD_BYTES: usize = 64 * 1024;
const LIVE_TOOL_TRUNCATED_SUFFIX: &str = "\n... [truncated]";
const LIVE_TOOL_TRUNCATED_PREFIX: &str = "... [truncated]\n";

fn truncate_utf8_head_at_or_before(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut cut = max_bytes;
    while cut > 0 && !value.is_char_boundary(cut) {
        cut -= 1;
    }
    &value[..cut]
}

fn truncate_utf8_tail_at_or_after(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut start = value.len() - max_bytes;
    while start < value.len() && !value.is_char_boundary(start) {
        start += 1;
    }
    &value[start..]
}

fn cap_live_tool_field_head(value: String) -> String {
    if value.len() <= MAX_LIVE_TOOL_FIELD_BYTES {
        return value;
    }
    let body_budget = MAX_LIVE_TOOL_FIELD_BYTES.saturating_sub(LIVE_TOOL_TRUNCATED_SUFFIX.len());
    let mut out = String::with_capacity(MAX_LIVE_TOOL_FIELD_BYTES);
    out.push_str(truncate_utf8_head_at_or_before(&value, body_budget));
    out.push_str(LIVE_TOOL_TRUNCATED_SUFFIX);
    out
}

fn cap_live_tool_field_tail(value: String) -> String {
    if value.len() <= MAX_LIVE_TOOL_FIELD_BYTES {
        return value;
    }
    let body_budget = MAX_LIVE_TOOL_FIELD_BYTES.saturating_sub(LIVE_TOOL_TRUNCATED_PREFIX.len());
    let mut out = String::with_capacity(MAX_LIVE_TOOL_FIELD_BYTES);
    out.push_str(LIVE_TOOL_TRUNCATED_PREFIX);
    out.push_str(truncate_utf8_tail_at_or_after(&value, body_budget));
    out
}

pub(crate) fn cap_live_tool_title(value: String) -> String {
    cap_live_tool_field_head(value)
}

pub(crate) fn cap_live_tool_command(value: String) -> String {
    cap_live_tool_field_head(value)
}

pub(crate) fn cap_live_tool_output(value: String) -> String {
    cap_live_tool_field_tail(value)
}

fn extract_tool_command(update: &Value) -> Option<String> {
    let input = update.get("rawInput").or_else(|| update.get("args"))?;
    if let Some(s) = input.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(cap_live_tool_command(trimmed.to_string()));
        }
    }
    for key in ["CommandLine", "command", "cmd", "script", "path"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(cap_live_tool_command(trimmed.to_string()));
            }
        }
    }
    if let Some(obj) = input.as_object() {
        if !obj.is_empty() {
            if let Ok(pretty) = serde_json::to_string_pretty(input) {
                return Some(cap_live_tool_command(pretty));
            }
        }
    }
    None
}

fn extract_tool_output(update: &Value) -> Option<String> {
    if let Some(raw_out) = update.get("rawOutput") {
        if let Some(s) = raw_out.as_str() {
            if !s.trim().is_empty() {
                return Some(cap_live_tool_output(s.to_string()));
            }
        } else if let Some(obj) = raw_out.as_object() {
            let stdout = obj
                .get("stdout")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let stderr = obj
                .get("stderr")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match (stdout, stderr) {
                (Some(out), Some(err)) => {
                    return Some(cap_live_tool_output(format!("{}\n[stderr] {}", out, err)));
                }
                (Some(out), None) => return Some(cap_live_tool_output(out.to_string())),
                (None, Some(err)) => {
                    return Some(cap_live_tool_output(format!("[stderr] {}", err)));
                }
                (None, None) => {}
            }
            for key in ["output", "text", "content"] {
                if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
                    if !s.trim().is_empty() {
                        return Some(cap_live_tool_output(s.to_string()));
                    }
                }
            }
            if !obj.is_empty() {
                if let Ok(pretty) = serde_json::to_string_pretty(raw_out) {
                    return Some(cap_live_tool_output(pretty));
                }
            }
        }
    }

    if let Some(content) = update.get("content") {
        if let Some(s) = content.as_str() {
            if !s.trim().is_empty() {
                return Some(cap_live_tool_output(s.to_string()));
            }
        } else if let Some(arr) = content.as_array() {
            let parts: Vec<String> = arr
                .iter()
                .filter_map(|item| {
                    item.get("content")
                        .and_then(|c| c.get("text"))
                        .and_then(|t| t.as_str())
                        .or_else(|| item.get("text").and_then(|t| t.as_str()))
                        .map(String::from)
                })
                .filter(|s| !s.trim().is_empty())
                .collect();
            if !parts.is_empty() {
                return Some(cap_live_tool_output(parts.join("\n")));
            }
        }
    }

    None
}

fn parse_patch_string(obj: &Value, key: &str) -> Option<Option<String>> {
    match obj.get(key) {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(_) => None,
    }
}

fn parse_subagent_state(obj: &Value) -> Option<Option<SubagentStateSnapshot>> {
    match obj.get("state") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(Some(SubagentStateSnapshot {
                    state: trimmed.to_string(),
                    stop_reason: None,
                    error: None,
                }))
            }
        }
        Some(Value::Object(map)) => {
            let state = map.get("state").and_then(|v| v.as_str())?.to_string();
            let stop_reason = map
                .get("stopReason")
                .and_then(|v| v.as_str())
                .map(String::from);
            let error = map.get("error").and_then(|v| {
                v.as_str()
                    .map(String::from)
                    .or_else(|| v.get("message").and_then(|m| m.as_str()).map(String::from))
            });
            Some(Some(SubagentStateSnapshot {
                state,
                stop_reason,
                error,
            }))
        }
        Some(_) => None,
    }
}

/// Parses a JSON-RPC `session/update` notification line into a `ParsedSessionUpdate`
/// containing both the envelope `params.sessionId` and the `SessionUpdate`.
pub fn parse_session_update_envelope(line: &str) -> Option<ParsedSessionUpdate> {
    let v: Value = serde_json::from_str(line).ok()?;
    let method = v.get("method").and_then(|m| m.as_str())?;

    if method == "github.com/copilot/sessionEvent" {
        let params = v.get("params")?;
        let event_type = params.get("type").and_then(|s| s.as_str())?;
        if event_type == "subagent.completed" || event_type == "subagent.failed" {
            let data = params.get("data")?.as_object()?;
            let tool_call_id = data
                .get("toolCallId")
                .and_then(|s| s.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let parent_sid = params
                .get("sessionId")
                .and_then(|s| s.as_str())
                .map(String::from);
            let is_failed = event_type == "subagent.failed";
            let error = data
                .get("error")
                .and_then(|s| s.as_str())
                .map(String::from);
            return Some(ParsedSessionUpdate {
                session_id: parent_sid.clone(),
                update: SessionUpdate::SubagentUpdate {
                    session_id: format!("copilot-task:{}", tool_call_id),
                    parent_session_id: parent_sid,
                    title: None,
                    description: None,
                    cwd: None,
                    state: Some(Some(SubagentStateSnapshot {
                        state: "idle".to_string(),
                        stop_reason: Some(
                            if is_failed { "error" } else { "end_turn" }.to_string(),
                        ),
                        error,
                    })),
                    output: None,
                },
            });
        }
        return None;
    }

    if method != "session/update" {
        return None;
    }

    let params = v.get("params")?;
    let mut params_session_id = params
        .get("sessionId")
        .and_then(|s| s.as_str())
        .map(String::from);
    let update = params.get("update")?;

    if let Some(parent_agent_id) = update
        .get("_meta")
        .and_then(|m| m.get("cognition.ai/subagent_context"))
        .and_then(|c| c.get("parentAgentId"))
        .and_then(|s| s.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "root")
    {
        params_session_id = Some(parent_agent_id.to_string());
    }

    // Standard ACP format: {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "..."}}
    if let Some(kind) = update.get("sessionUpdate").and_then(|s| s.as_str()) {
        let parsed = match kind {
            "agent_message_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|t| t.as_str())?;
                Some(SessionUpdate::TextDelta {
                    delta: text.to_string(),
                })
            }
            "user_message_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|t| t.as_str())?;
                Some(SessionUpdate::UserTextDelta {
                    delta: text.to_string(),
                })
            }
            "agent_thought_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|t| t.as_str())?;
                Some(SessionUpdate::ThoughtDelta {
                    delta: text.to_string(),
                })
            }
            "session_info_update" => {
                let title = update
                    .get("title")
                    .and_then(|t| t.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)?;
                Some(SessionUpdate::SessionInfo { title: Some(title) })
            }
            "available_commands_update" => {
                let arr = update.get("availableCommands")?.as_array()?;
                let commands = arr
                    .iter()
                    .filter_map(|item| {
                        let name = item
                            .get("name")?
                            .as_str()?
                            .trim()
                            .trim_start_matches('/')
                            .to_string();
                        if name.is_empty() {
                            return None;
                        }
                        let description = item
                            .get("description")
                            .and_then(|d| d.as_str())
                            .unwrap_or("")
                            .to_string();
                        let input_hint = item
                            .get("inputHint")
                            .and_then(|v| v.as_str())
                            .or_else(|| {
                                item.get("input")
                                    .and_then(|i| i.get("hint"))
                                    .and_then(|v| v.as_str())
                            })
                            .map(String::from);
                        Some(AvailableCommand {
                            name,
                            description,
                            input_hint,
                        })
                    })
                    .collect();
                Some(SessionUpdate::AvailableCommands { commands })
            }
            "config_option_update" => {
                let raw_opts = update.get("configOptions")?.clone();
                let config_options: Vec<SessionConfigOption> =
                    serde_json::from_value(raw_opts).ok()?;
                if config_options.is_empty() {
                    return None;
                }
                Some(SessionUpdate::ConfigOptions { config_options })
            }
            "usage_update" => Some(SessionUpdate::Usage {
                usage: update.clone(),
            }),
            "compaction_update" => {
                let compaction_id = update
                    .get("compactionId")
                    .or_else(|| update.get("id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("compaction")
                    .to_string();
                let status = update
                    .get("status")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("in_progress")
                    .to_string();
                let summary = extract_compaction_summary(update.get("summary"));
                let error = update
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let before_tokens = extract_compaction_token_count(
                    update,
                    &[
                        "beforeTokenCount",
                        "before_token_count",
                        "beforeTokens",
                        "before_tokens",
                        "preTokens",
                        "pre_tokens",
                    ],
                );
                let after_tokens = extract_compaction_token_count(
                    update,
                    &[
                        "afterTokenCount",
                        "after_token_count",
                        "afterTokens",
                        "after_tokens",
                        "postTokens",
                        "post_tokens",
                    ],
                );
                Some(SessionUpdate::CompactionUpdate {
                    compaction_id,
                    status,
                    summary,
                    error,
                    before_tokens,
                    after_tokens,
                })
            }
            "compaction_summary_chunk" => {
                let compaction_id = update
                    .get("compactionId")
                    .or_else(|| update.get("id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("compaction")
                    .to_string();
                let delta = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|t| t.as_str())
                    .or_else(|| update.get("text").and_then(|t| t.as_str()))?;
                if delta.is_empty() {
                    return None;
                }
                Some(SessionUpdate::CompactionSummaryChunk {
                    compaction_id,
                    delta: delta.to_string(),
                })
            }
            "plan" => {
                let raw_entries = update.get("entries")?.as_array()?;
                let entries: Vec<PlanEntry> = raw_entries
                    .iter()
                    .filter_map(|item| {
                        let content = item
                            .get("content")
                            .or_else(|| item.get("title"))
                            .or_else(|| item.get("text"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())?
                            .to_string();
                        let status = item
                            .get("status")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("pending")
                            .to_string();
                        let priority = item
                            .get("priority")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from);
                        Some(PlanEntry {
                            content,
                            status,
                            priority,
                        })
                    })
                    .collect();
                Some(SessionUpdate::Plan { entries })
            }
            "tool_call" | "tool_call_update" => {
                if let Some(meta) = update.get("_meta") {
                    let completed = meta.get("cognition.ai/subagent_completed");
                    let started = meta.get("cognition.ai/subagent_started");
                    let data = completed.or(started);
                    if let Some(agent_id) = data
                        .and_then(|d| d.get("agentId"))
                        .and_then(|s| s.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let title = started
                            .and_then(|d| d.get("title"))
                            .and_then(|s| s.as_str())
                            .map(|s| Some(s.to_string()));
                        let description = started
                            .and_then(|d| d.get("task"))
                            .and_then(|s| s.as_str())
                            .map(|s| Some(s.to_string()));
                        let (state, output) = if let Some(comp) = completed {
                            let failed = comp.get("success").and_then(|b| b.as_bool()) == Some(false);
                            let summary = comp
                                .get("summary")
                                .and_then(|s| s.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from);
                            let (error, output) = if failed {
                                (summary, None)
                            } else {
                                (None, summary)
                            };
                            (
                                Some(Some(SubagentStateSnapshot {
                                    state: "idle".to_string(),
                                    stop_reason: Some(
                                        if failed { "error" } else { "end_turn" }.to_string(),
                                    ),
                                    error,
                                })),
                                output,
                            )
                        } else {
                            (
                                Some(Some(SubagentStateSnapshot {
                                    state: "running".to_string(),
                                    stop_reason: None,
                                    error: None,
                                })),
                                None,
                            )
                        };
                        return Some(ParsedSessionUpdate {
                            session_id: params_session_id.clone(),
                            update: SessionUpdate::SubagentUpdate {
                                session_id: agent_id.to_string(),
                                parent_session_id: params_session_id,
                                title,
                                description,
                                cwd: None,
                                state,
                                output,
                            },
                        });
                    }
                }

                let tool_call_id = update
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let name = update
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|s| cap_live_tool_title(s.to_string()));
                let mut title = update
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or_else(|| name.clone())
                    .unwrap_or_else(|| "Tool call".to_string());
                if title.is_empty() || title == "Tool" {
                    if let Some(inf_name) = update
                        .get("_meta")
                        .and_then(|m| m.get("cognition.ai/inferenceToolName"))
                        .and_then(|s| s.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        title = inf_name.to_string();
                    }
                }
                let default_status = if kind == "tool_call_update" {
                    ""
                } else {
                    "pending"
                };
                let status = update
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or(default_status)
                    .to_string();
                let kind = update
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let title = cap_live_tool_title(title);
                let command = extract_tool_command(update);
                let output = extract_tool_output(update);
                let locations = extract_tool_locations(update);
                Some(SessionUpdate::ToolCall {
                    tool_call_id,
                    title,
                    name,
                    status,
                    kind,
                    command,
                    output,
                    locations,
                })
            }
            "subagent_update" => {
                let Some(session_id) = update
                    .get("sessionId")
                    .and_then(|s| s.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                else {
                    return Some(ParsedSessionUpdate {
                        session_id: params_session_id,
                        update: SessionUpdate::Unknown {
                            kind: "subagent_update".to_string(),
                            raw: update.clone(),
                        },
                    });
                };
                let title = parse_patch_string(update, "title");
                let description = parse_patch_string(update, "description");
                let cwd = parse_patch_string(update, "cwd");
                let state = parse_subagent_state(update);
                Some(SessionUpdate::SubagentUpdate {
                    session_id,
                    parent_session_id: params_session_id.clone(),
                    title,
                    description,
                    cwd,
                    state,
                    output: None,
                })
            }
            "session_message" => {
                let Some(message_id) = update
                    .get("messageId")
                    .and_then(|s| s.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                else {
                    return Some(ParsedSessionUpdate {
                        session_id: params_session_id,
                        update: SessionUpdate::Unknown {
                            kind: "session_message".to_string(),
                            raw: update.clone(),
                        },
                    });
                };
                let sender_session_id = update
                    .get("senderSessionId")
                    .and_then(|s| s.as_str())
                    .map(String::from);
                let recipient_session_id = update
                    .get("recipientSessionId")
                    .and_then(|s| s.as_str())
                    .map(String::from);
                let text = update
                    .get("content")
                    .and_then(|c| c.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| {
                                if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                                    item.get("text").and_then(|t| t.as_str()).map(String::from)
                                } else {
                                    None
                                }
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                Some(SessionUpdate::SessionMessage {
                    message_id,
                    sender_session_id,
                    recipient_session_id,
                    text,
                })
            }
            _ => Some(SessionUpdate::Unknown {
                kind: kind.to_string(),
                raw: update.clone(),
            }),
        }?;
        return Some(ParsedSessionUpdate {
            session_id: params_session_id,
            update: parsed,
        });
    }

    // Legacy fallback: {"type": "textDelta", "delta": "..."} or {"type": "error", "message": "..."}
    if let Some(kind) = update.get("type").and_then(|s| s.as_str()) {
        let parsed = match kind {
            "textDelta" => {
                let delta = update.get("delta").and_then(|d| d.as_str())?;
                Some(SessionUpdate::TextDelta {
                    delta: delta.to_string(),
                })
            }
            "error" => {
                let message = update
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("Unknown agent error");
                Some(SessionUpdate::Error {
                    message: message.to_string(),
                })
            }
            _ => Some(SessionUpdate::Unknown {
                kind: kind.to_string(),
                raw: update.clone(),
            }),
        }?;
        return Some(ParsedSessionUpdate {
            session_id: params_session_id,
            update: parsed,
        });
    }

    None
}

/// Parses a JSON-RPC `session/update` notification line into a `SessionUpdate`.
pub fn parse_session_update_notification(line: &str) -> Option<SessionUpdate> {
    parse_session_update_envelope(line).map(|e| e.update)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest<T> {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<T>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse<T> {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcNotification<T> {
    pub jsonrpc: String,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<T>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCancelParams {
    pub session_id: String,
}
