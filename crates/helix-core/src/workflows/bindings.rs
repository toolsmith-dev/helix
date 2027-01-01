use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::acp::protocol::SessionConfigOption;
use crate::db::Db;
use crate::models::AgentConnection;
use crate::service::{self, ConfigOptionValueMatchError};
use crate::teamwork::TeamRoleConfig;

use super::schema::{
    LoopAgentSpec, WorkflowBindingPolicy, WorkflowRoleBinding, WorkflowStep,
    WorkflowTeamDefaults,
};

pub const DEFAULT_IMPLEMENTER_ROLE: &str = "implementer";
pub const DEFAULT_REVIEWER_ROLE: &str = "reviewer";
pub const DEFAULT_MODEL_OPTION_ID: &str = "model";
pub const WORKFLOW_AGENT_BINDING_OVERRIDES_KEY: &str = "workflow_agent_binding_overrides";
/// Maximum number of catalog model values sampled in `Valid models:` diagnostics.
pub const VALID_MODELS_DIAGNOSTIC_SAMPLE_LIMIT: usize = 5;

/// Formats catalog model values for unknown-model diagnostics in deterministic catalog
/// order. Lists larger than [`VALID_MODELS_DIAGNOSTIC_SAMPLE_LIMIT`] show the first
/// samples followed by `… and N more`; empty catalogs render as `<none>`.
pub fn format_valid_models_diagnostic(valid_values: &[String]) -> String {
    if valid_values.is_empty() {
        return "<none>".to_string();
    }
    if valid_values.len() <= VALID_MODELS_DIAGNOSTIC_SAMPLE_LIMIT {
        return valid_values.join(", ");
    }
    let omitted = valid_values.len() - VALID_MODELS_DIAGNOSTIC_SAMPLE_LIMIT;
    format!(
        "{}, … and {} more",
        valid_values[..VALID_MODELS_DIAGNOSTIC_SAMPLE_LIMIT].join(", "),
        omitted
    )
}

/// Maximum number of non-model catalog options / choices sampled in
/// config-option diagnostics.
pub const CONFIG_OPTION_DIAGNOSTIC_OPTION_LIMIT: usize = 8;
pub const CONFIG_OPTION_DIAGNOSTIC_CHOICE_LIMIT: usize = 8;

/// Formats the non-model config options advertised by an agent catalog
/// (`id [value1|value2]`) for unsupported/invalid config-option diagnostics.
/// Model choices are omitted to keep the message compact and actionable.
pub fn format_catalog_config_options_diagnostic(options: &[SessionConfigOption]) -> String {
    let advertised: Vec<&SessionConfigOption> = options
        .iter()
        .filter(|opt| !service::is_model_config_option(opt))
        .collect();
    if advertised.is_empty() {
        return "<none>".to_string();
    }
    let mut parts = Vec::new();
    for opt in advertised
        .iter()
        .take(CONFIG_OPTION_DIAGNOSTIC_OPTION_LIMIT)
    {
        let choices = if opt.options.is_empty() {
            String::new()
        } else {
            let values: Vec<String> = opt
                .options
                .iter()
                .take(CONFIG_OPTION_DIAGNOSTIC_CHOICE_LIMIT)
                .map(|choice| choice.value.clone())
                .collect();
            let omitted = opt
                .options
                .len()
                .saturating_sub(CONFIG_OPTION_DIAGNOSTIC_CHOICE_LIMIT);
            if omitted > 0 {
                format!(" [{}… +{}]", values.join("|"), omitted)
            } else {
                format!(" [{}]", values.join("|"))
            }
        };
        parts.push(format!("{}{}", opt.id, choices));
    }
    let omitted = advertised
        .len()
        .saturating_sub(CONFIG_OPTION_DIAGNOSTIC_OPTION_LIMIT);
    if omitted > 0 {
        parts.push(format!("… and {} more", omitted));
    }
    parts.join(", ")
}

/// Resolves an app-level config option key to the agent catalog option it refers to:
/// exact id (case-insensitive), normalized id, then reasoning/thought/effort/mode/context
/// aliases (`thought_level` / `thinking` / `thinking_level` / `effort_level` /
/// `reasoning_effort` -> the agent's advertised `thought`/`thinking`/`effort` option id).
pub fn find_catalog_config_option<'a>(
    options: &'a [SessionConfigOption],
    raw_key: &str,
) -> Option<&'a SessionConfigOption> {
    let clean = raw_key.trim();
    if clean.is_empty() {
        return None;
    }
    if let Some(opt) = options.iter().find(|o| o.id.eq_ignore_ascii_case(clean)) {
        return Some(opt);
    }
    let norm = service::normalized_config_key(clean);
    if norm.is_empty() {
        return None;
    }
    if let Some(opt) = options
        .iter()
        .find(|o| service::normalized_config_key(&o.id) == norm)
    {
        return Some(opt);
    }
    let thought_alias = matches!(
        norm.as_str(),
        "thought" | "thoughtlevel" | "thinking" | "thinkinglevel" | "reasoninglevel"
    );
    let effort_alias = matches!(
        norm.as_str(),
        "effort" | "effortlevel" | "reasoning" | "reasoningeffort"
    );
    if thought_alias {
        if let Some(opt) = options.iter().find(|o| {
            !service::is_model_config_option(o) && service::is_thought_config_option(o)
        }) {
            return Some(opt);
        }
        if let Some(opt) = options.iter().find(|o| {
            !service::is_model_config_option(o) && service::is_effort_config_option(o)
        }) {
            return Some(opt);
        }
    }
    if effort_alias {
        if let Some(opt) = options.iter().find(|o| {
            !service::is_model_config_option(o) && service::is_effort_config_option(o)
        }) {
            return Some(opt);
        }
        if let Some(opt) = options.iter().find(|o| {
            !service::is_model_config_option(o) && service::is_thought_config_option(o)
        }) {
            return Some(opt);
        }
    }
    match service::find_session_config_option(options, clean) {
        Some(opt) if !service::is_model_config_option(opt) => Some(opt),
        _ => None,
    }
}

/// Normalizes an agent kind to canonical lowercase discovery preset id form.
pub fn normalize_agent_kind(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// Normalizes a connection name for logical matching (trim + case-insensitive).
pub fn normalize_agent_name(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// True when a reference is a canonical 36-character UUID literal.
pub fn is_uuid_shaped(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() == 36 && Uuid::parse_str(trimmed).is_ok()
}

/// Identifies which part of a binding declared the resolved agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRefKind {
    Id,
    Kind,
    Name,
    Default,
}

impl AgentRefKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentRefKind::Id => "id",
            AgentRefKind::Kind => "kind",
            AgentRefKind::Name => "name",
            AgentRefKind::Default => "default",
        }
    }
}

/// Compact candidate summary carried in ambiguity diagnostics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCandidateSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
}

/// Structured failure for resolving one layer's agent reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentResolutionError {
    /// A UUID-shaped `agentConnectionId` did not match any local connection id.
    PinMismatch {
        reference: String,
    },
    /// A non-UUID `agentConnectionId` or name-only reference matched no connection.
    NameNotFound {
        reference: String,
    },
    /// A normalized connection name matched more than one connection.
    NameAmbiguous {
        reference: String,
        matching_ids: Vec<String>,
    },
    /// No local connection carries the requested `agentKind`.
    UnknownKind {
        kind: String,
        available_kinds: Vec<String>,
    },
    /// Connections of that kind exist, but none match the requested `agentName`.
    KindNameMismatch {
        kind: String,
        name: String,
        candidate_ids: Vec<String>,
    },
    /// Multiple same-kind connections remain after deterministic disambiguation.
    AmbiguousKind {
        kind: String,
        candidates: Vec<AgentCandidateSummary>,
    },
    /// The machine has no local agent connections at all.
    NoLocalAgent,
}

impl AgentResolutionError {
    /// Diagnostic / skip code under the effective binding policy.
    pub fn code(&self, policy: WorkflowBindingPolicy) -> &'static str {
        match (self, policy) {
            (
                AgentResolutionError::PinMismatch { .. },
                WorkflowBindingPolicy::Strict,
            ) => "UNKNOWN_AGENT_CONNECTION",
            (
                AgentResolutionError::PinMismatch { .. },
                WorkflowBindingPolicy::Fallback,
            ) => "PINNED_AGENT_ID_NOT_FOUND",
            (
                AgentResolutionError::NameNotFound { .. },
                WorkflowBindingPolicy::Strict,
            ) => "UNKNOWN_AGENT_CONNECTION",
            (
                AgentResolutionError::NameNotFound { .. },
                WorkflowBindingPolicy::Fallback,
            ) => "AGENT_NOT_FOUND",
            (
                AgentResolutionError::NameAmbiguous { .. },
                WorkflowBindingPolicy::Strict,
            ) => "AMBIGUOUS_AGENT_CONNECTION_NAME",
            (
                AgentResolutionError::NameAmbiguous { .. },
                WorkflowBindingPolicy::Fallback,
            ) => "AGENT_AMBIGUOUS",
            (AgentResolutionError::UnknownKind { .. }, _) => "UNKNOWN_AGENT_KIND",
            (AgentResolutionError::KindNameMismatch { .. }, _) => "AGENT_KIND_NAME_MISMATCH",
            (AgentResolutionError::AmbiguousKind { .. }, _) => "AMBIGUOUS_AGENT_KIND",
            (AgentResolutionError::NoLocalAgent, _) => "NO_LOCAL_AGENT",
        }
    }

    pub fn reason(&self) -> String {
        match self {
            AgentResolutionError::PinMismatch { reference } => format!(
                "agent connection id '{}' does not exist on this machine; use agentKind/agentName for portability or set bindingPolicy: fallback",
                reference
            ),
            AgentResolutionError::NameNotFound { reference } => {
                format!("agent connection '{}' was not found", reference)
            }
            AgentResolutionError::NameAmbiguous {
                reference,
                matching_ids,
            } => format!(
                "agent connection name '{}' matches multiple connections ({})",
                reference,
                matching_ids.join(", ")
            ),
            AgentResolutionError::UnknownKind {
                kind,
                available_kinds,
            } => format!(
                "unknown agent kind '{}'; available kinds on this machine: {}",
                kind,
                if available_kinds.is_empty() {
                    "<none>".to_string()
                } else {
                    available_kinds.join(", ")
                }
            ),
            AgentResolutionError::KindNameMismatch {
                kind,
                name,
                candidate_ids,
            } => format!(
                "no connection of kind '{}' is named '{}'; matching kind connections: {}",
                kind,
                name,
                candidate_ids.join(", ")
            ),
            AgentResolutionError::AmbiguousKind { kind, candidates } => format!(
                "agent kind '{}' matches multiple connections ({}); add agentName or set a local override/pin",
                kind,
                candidates
                    .iter()
                    .map(|c| format!("{} ({})", c.name, c.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            AgentResolutionError::NoLocalAgent => {
                "no local agent connections exist on this machine".to_string()
            }
        }
    }
}

/// A resolved local connection plus the logical reference that selected it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAgentReference {
    pub agent: AgentConnection,
    pub ref_kind: AgentRefKind,
    pub reference: String,
    pub pinned: bool,
}

/// Inputs for deterministic agent-reference resolution. `connections` is loaded once
/// and reused across actor resolutions; `overrides` maps normalized `kind` or
/// `kind/name` keys to local connection ids (app_settings
/// `workflow_agent_binding_overrides`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentResolutionContext {
    pub connections: Vec<AgentConnection>,
    pub overrides: BTreeMap<String, String>,
    pub project_default_agent_connection_id: Option<String>,
    pub launch_selected_agent_connection_id: Option<String>,
}

impl AgentResolutionContext {
    pub async fn load(
        db: &Db,
        project_default_agent_connection_id: Option<&str>,
        launch_selected_agent_connection_id: Option<&str>,
    ) -> Result<Self, String> {
        let connections = service::list_agent_connections(db).await?;
        let overrides = load_agent_binding_overrides(db).await;
        Ok(Self {
            connections,
            overrides,
            project_default_agent_connection_id: clean_opt(project_default_agent_connection_id)
                .map(str::to_string),
            launch_selected_agent_connection_id: clean_opt(launch_selected_agent_connection_id)
                .map(str::to_string),
        })
    }

    /// Loads connections/overrides and derives the project default agent from `project_id`.
    pub async fn load_for_project(
        db: &Db,
        project_id: Option<&str>,
        launch_selected_agent_connection_id: Option<&str>,
    ) -> Result<Self, String> {
        let project_default = match clean_opt(project_id) {
            Some(pid) => service::get_project(db, pid.to_string())
                .await
                .ok()
                .and_then(|project| project.default_agent_connection_id),
            None => None,
        };
        Self::load(
            db,
            project_default.as_deref(),
            launch_selected_agent_connection_id,
        )
        .await
    }

    pub fn with_connections(connections: Vec<AgentConnection>) -> Self {
        Self {
            connections,
            ..Default::default()
        }
    }
}

/// Parses the optional local override map JSON object (`{"kind": "<id>", "kind/name": "<id>"}`),
/// normalizing keys to trim+lowercase form.
pub fn parse_agent_binding_overrides(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw)
    else {
        return out;
    };
    for (key, value) in map {
        let Some(val) = value.as_str() else { continue };
        let val = val.trim();
        if val.is_empty() {
            continue;
        }
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let normalized_key = match key.split_once('/') {
            Some((kind, name)) => {
                let k = normalize_agent_kind(kind);
                let n = normalize_agent_name(name);
                if k.is_empty() || n.is_empty() {
                    continue;
                }
                format!("{}/{}", k, n)
            }
            None => {
                let k = normalize_agent_kind(key);
                if k.is_empty() {
                    continue;
                }
                k
            }
        };
        out.insert(normalized_key, val.to_string());
    }
    out
}

pub async fn load_agent_binding_overrides(db: &Db) -> BTreeMap<String, String> {
    match service::get_app_setting(db, WORKFLOW_AGENT_BINDING_OVERRIDES_KEY).await {
        Some(raw) => parse_agent_binding_overrides(&raw),
        None => BTreeMap::new(),
    }
}

fn agent_candidate_summary(agent: &AgentConnection) -> AgentCandidateSummary {
    AgentCandidateSummary {
        id: agent.id.clone(),
        name: agent.name.trim().to_string(),
        agent_kind: agent
            .agent_kind
            .as_deref()
            .map(normalize_agent_kind)
            .filter(|k| !k.is_empty()),
    }
}

fn resolved_reference(
    agent: &AgentConnection,
    ref_kind: AgentRefKind,
    reference: String,
    pinned: bool,
) -> ResolvedAgentReference {
    ResolvedAgentReference {
        agent: agent.clone(),
        ref_kind,
        reference,
        pinned,
    }
}

fn collect_available_kinds(connections: &[AgentConnection]) -> Vec<String> {
    let mut kinds = BTreeSet::new();
    for conn in connections {
        if let Some(kind) = conn
            .agent_kind
            .as_deref()
            .map(normalize_agent_kind)
            .filter(|k| !k.is_empty())
        {
            kinds.insert(kind);
        }
    }
    kinds.into_iter().collect()
}

fn resolve_pinned_ref(
    connections: &[AgentConnection],
    raw: &str,
) -> Result<ResolvedAgentReference, AgentResolutionError> {
    let trimmed = raw.trim();
    if let Some(agent) = connections.iter().find(|c| c.id == trimmed) {
        return Ok(resolved_reference(
            agent,
            AgentRefKind::Id,
            trimmed.to_string(),
            true,
        ));
    }
    // UUID-shaped pins are exact-id references only; never reinterpret them as a name/kind.
    if is_uuid_shaped(trimmed) {
        return Err(AgentResolutionError::PinMismatch {
            reference: trimmed.to_string(),
        });
    }
    let normalized = normalize_agent_name(trimmed);
    let matches: Vec<&AgentConnection> = connections
        .iter()
        .filter(|c| normalize_agent_name(&c.name) == normalized)
        .collect();
    match matches.len() {
        0 => Err(AgentResolutionError::NameNotFound {
            reference: trimmed.to_string(),
        }),
        1 => Ok(resolved_reference(
            matches[0],
            AgentRefKind::Name,
            trimmed.to_string(),
            true,
        )),
        _ => Err(AgentResolutionError::NameAmbiguous {
            reference: trimmed.to_string(),
            matching_ids: matches.iter().map(|c| c.id.clone()).collect(),
        }),
    }
}

fn resolve_kind_ref(
    connections: &[AgentConnection],
    raw_kind: &str,
    raw_name: Option<&str>,
    ctx: &AgentResolutionContext,
) -> Result<ResolvedAgentReference, AgentResolutionError> {
    let kind = normalize_agent_kind(raw_kind);
    let candidates: Vec<&AgentConnection> = connections
        .iter()
        .filter(|c| {
            c.agent_kind
                .as_deref()
                .map(normalize_agent_kind)
                .as_deref()
                == Some(kind.as_str())
        })
        .collect();
    if candidates.is_empty() {
        return Err(AgentResolutionError::UnknownKind {
            kind,
            available_kinds: collect_available_kinds(connections),
        });
    }

    if let Some(raw_name) = clean_opt(raw_name) {
        let name = normalize_agent_name(raw_name);
        let reference = format!("{}/{}", kind, name);
        let filtered: Vec<&AgentConnection> = candidates
            .iter()
            .copied()
            .filter(|c| normalize_agent_name(&c.name) == name)
            .collect();
        match filtered.len() {
            0 => {
                return Err(AgentResolutionError::KindNameMismatch {
                    kind,
                    name,
                    candidate_ids: candidates.iter().map(|c| c.id.clone()).collect(),
                });
            }
            1 => {
                return Ok(resolved_reference(
                    filtered[0],
                    AgentRefKind::Kind,
                    reference,
                    false,
                ));
            }
            _ => {
                for key in [reference.clone(), kind.clone()] {
                    if let Some(override_id) = ctx.overrides.get(&key) {
                        if let Some(agent) = filtered.iter().find(|c| &c.id == override_id) {
                            return Ok(resolved_reference(
                                agent,
                                AgentRefKind::Kind,
                                reference,
                                false,
                            ));
                        }
                    }
                }
                return Err(AgentResolutionError::AmbiguousKind {
                    kind,
                    candidates: filtered
                        .iter()
                        .map(|c| agent_candidate_summary(c))
                        .collect(),
                });
            }
        }
    }

    if candidates.len() == 1 {
        return Ok(resolved_reference(
            candidates[0],
            AgentRefKind::Kind,
            kind,
            false,
        ));
    }

    // Deterministic disambiguation order:
    // 1. local override map (kind -> connectionId)
    // 2. project default agent connection of this kind
    // 3. launch-selected agent connection of this kind
    // 4. unique same-kind connection flagged is_default
    // 5. unique candidate (already handled above)
    if let Some(override_id) = ctx.overrides.get(&kind) {
        if let Some(agent) = candidates.iter().find(|c| &c.id == override_id) {
            return Ok(resolved_reference(agent, AgentRefKind::Kind, kind, false));
        }
    }
    if let Some(project_default) = clean_opt(ctx.project_default_agent_connection_id.as_deref()) {
        if let Some(agent) = candidates.iter().find(|c| c.id == project_default) {
            return Ok(resolved_reference(agent, AgentRefKind::Kind, kind, false));
        }
    }
    if let Some(launch_selected) = clean_opt(ctx.launch_selected_agent_connection_id.as_deref()) {
        if let Some(agent) = candidates.iter().find(|c| c.id == launch_selected) {
            return Ok(resolved_reference(agent, AgentRefKind::Kind, kind, false));
        }
    }
    let defaults: Vec<&AgentConnection> = candidates
        .iter()
        .copied()
        .filter(|c| c.is_default)
        .collect();
    if defaults.len() == 1 {
        return Ok(resolved_reference(
            defaults[0],
            AgentRefKind::Kind,
            kind,
            false,
        ));
    }

    Err(AgentResolutionError::AmbiguousKind {
        kind,
        candidates: candidates
            .iter()
            .map(|c| agent_candidate_summary(c))
            .collect(),
    })
}

fn resolve_name_ref(
    connections: &[AgentConnection],
    raw_name: &str,
) -> Result<ResolvedAgentReference, AgentResolutionError> {
    let trimmed = raw_name.trim();
    let normalized = normalize_agent_name(trimmed);
    let matches: Vec<&AgentConnection> = connections
        .iter()
        .filter(|c| normalize_agent_name(&c.name) == normalized)
        .collect();
    match matches.len() {
        0 => Err(AgentResolutionError::NameNotFound {
            reference: trimmed.to_string(),
        }),
        1 => Ok(resolved_reference(
            matches[0],
            AgentRefKind::Name,
            trimmed.to_string(),
            false,
        )),
        _ => Err(AgentResolutionError::NameAmbiguous {
            reference: trimmed.to_string(),
            matching_ids: matches.iter().map(|c| c.id.clone()).collect(),
        }),
    }
}

/// Resolves one layer's declared agent reference against the loaded local context.
/// `Ok(None)` means the layer declares no agent reference at all.
pub fn resolve_agent_ref_fields(
    agent_connection_id: Option<&str>,
    agent_kind: Option<&str>,
    agent_name: Option<&str>,
    ctx: &AgentResolutionContext,
) -> Result<Option<ResolvedAgentReference>, AgentResolutionError> {
    if let Some(raw_id) = clean_opt(agent_connection_id) {
        return resolve_pinned_ref(&ctx.connections, raw_id).map(Some);
    }
    if let Some(raw_kind) = clean_opt(agent_kind) {
        return resolve_kind_ref(&ctx.connections, raw_kind, agent_name, ctx).map(Some);
    }
    if let Some(raw_name) = clean_opt(agent_name) {
        return resolve_name_ref(&ctx.connections, raw_name).map(Some);
    }
    Ok(None)
}

pub fn resolve_agent_ref_for_layer(
    layer: &AgentBindingLayer,
    ctx: &AgentResolutionContext,
) -> Result<Option<ResolvedAgentReference>, AgentResolutionError> {
    resolve_agent_ref_fields(
        layer.agent_connection_id.as_deref(),
        layer.agent_kind.as_deref(),
        layer.agent_name.as_deref(),
        ctx,
    )
}

/// Resolves the machine's global default agent: `fetch_default_agent_id`, else the
/// first listed connection, else `NO_LOCAL_AGENT`.
pub async fn resolve_global_default_agent(
    db: &Db,
) -> Result<AgentConnection, AgentResolutionError> {
    if let Some(id) = service::fetch_default_agent_id(db).await {
        if let Ok(agent) = service::get_agent_connection(db, id).await {
            return Ok(agent);
        }
    }
    match service::list_agent_connections(db).await {
        Ok(mut agents) if !agents.is_empty() => Ok(agents.remove(0)),
        _ => Err(AgentResolutionError::NoLocalAgent),
    }
}

/// Warning entry for a binding report (`{code, layer, reference, reason}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BindingWarning {
    pub code: String,
    pub layer: String,
    pub reference: String,
    pub reason: String,
}

/// Per-actor resolved agent section of the binding report.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentBindingReport {
    pub ref_kind: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub resolved_id: Option<String>,
    pub resolved_name: Option<String>,
    pub resolved_kind: Option<String>,
    pub source: String,
    pub pinned: bool,
    pub status: String,
}

impl AgentBindingReport {
    pub fn from_unresolved(
        ref_kind: AgentRefKind,
        reference: &str,
        source: &BindingSource,
        status: &str,
    ) -> Self {
        Self {
            ref_kind: ref_kind.as_str().to_string(),
            reference: reference.to_string(),
            resolved_id: None,
            resolved_name: None,
            resolved_kind: None,
            source: source.label(),
            pinned: matches!(ref_kind, AgentRefKind::Id),
            status: status.to_string(),
        }
    }
}

/// Per-actor resolved model section of the binding report.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelBindingReport {
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    pub resolved_value: Option<String>,
    pub display_name: Option<String>,
    pub source: Option<String>,
    pub status: String,
}

impl ModelBindingReport {
    pub fn from_status(
        raw_ref: Option<&str>,
        status: &ModelStatus,
        source: Option<&BindingSource>,
        catalog: Option<&[SessionConfigOption]>,
    ) -> Self {
        let resolved_value = match status {
            ModelStatus::Default => None,
            ModelStatus::Canonical { value } => Some(value.clone()),
            ModelStatus::CatalogUnavailable { raw } => Some(raw.clone()),
            ModelStatus::Unknown { .. }
            | ModelStatus::Ambiguous { .. }
            | ModelStatus::OptionUnavailable { .. } => None,
        };
        let display_name = resolved_value.as_deref().and_then(|value| {
            let catalog = catalog?;
            let option = catalog
                .iter()
                .find(|opt| service::is_model_config_option(opt))?;
            option
                .options
                .iter()
                .find(|choice| choice.value == value)
                .map(|choice| choice.name.clone())
        });
        Self {
            reference: raw_ref.map(str::to_string),
            resolved_value,
            display_name,
            source: source.map(BindingSource::label),
            status: status.report_status().to_string(),
        }
    }
}

/// Binding report entry for one workflow actor (`stages[i].steps[j]`, loop substep, role).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BindingReportEntry {
    pub actor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub agent: AgentBindingReport,
    pub model: ModelBindingReport,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<BindingWarning>,
}

/// Canonical role key normalization shared by validation, resolution, and compilation:
/// trims, lowercases, and treats `-` and `_` as equivalent.
pub fn normalize_role_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace('-', "_")
}

fn clean_opt(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

/// True when a raw target-node reference points at a remote worker rather than
/// the local runtime. Empty references and the explicit `"local"` sentinel are local.
pub fn target_ref_is_remote(raw: Option<&str>) -> bool {
    clean_opt(raw).is_some_and(|target| !target.eq_ignore_ascii_case("local"))
}

/// Default role for a standalone agent step: explicit step role, else `implementer`.
pub fn resolve_step_role(step: &WorkflowStep) -> String {
    clean_opt(step.role.as_deref())
        .map(normalize_role_key)
        .unwrap_or_else(|| DEFAULT_IMPLEMENTER_ROLE.to_string())
}

/// Role for a loop substep (evaluator/optimizer): substep role > parent step role > default.
pub fn resolve_loop_actor_role(
    spec: &LoopAgentSpec,
    step: &WorkflowStep,
    default_role: &str,
) -> String {
    clean_opt(spec.role.as_deref())
        .or_else(|| clean_opt(step.role.as_deref()))
        .map(normalize_role_key)
        .unwrap_or_else(|| default_role.to_string())
}

/// Looks up `roles.<key>` using normalized role-key matching, returning the original key.
pub fn find_workflow_role_binding<'a>(
    roles: &'a BTreeMap<String, WorkflowRoleBinding>,
    role_key: &str,
) -> Option<(&'a str, &'a WorkflowRoleBinding)> {
    let normalized = normalize_role_key(role_key);
    roles
        .iter()
        .find(|(key, _)| normalize_role_key(key) == normalized)
        .map(|(key, binding)| (key.as_str(), binding))
}

/// Looks up a team preset role by normalized role key.
pub fn find_preset_role<'a>(
    roles: &'a [TeamRoleConfig],
    role_key: &str,
) -> Option<&'a TeamRoleConfig> {
    let normalized = normalize_role_key(role_key);
    roles
        .iter()
        .find(|role| normalize_role_key(&role.role) == normalized)
}

/// Parses a JSON object of config option ids to string values (for example an agent
/// connection's `default_config_options`) into a trimmed map, dropping blank entries.
pub fn config_options_from_json(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return map;
    };
    for (k, v) in obj {
        let Some(val) = v.as_str() else { continue };
        let key = k.trim();
        let value = val.trim();
        if !key.is_empty() && !value.is_empty() {
            map.insert(key.to_string(), value.to_string());
        }
    }
    map
}

/// Identifies which precedence layer supplied a resolved binding field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindingSource {
    LoopSpec,
    Step,
    WorkflowRole(String),
    PresetRole(String),
    RunDefaults,
    TeamDefaults,
    RuntimeDefaults,
    ProjectDefaults,
    AgentDefault,
    GlobalDefault,
    /// Declared binding carried by a `RemoteTaskSpec` and resolved on the worker host.
    RemoteTaskSpec,
}

impl BindingSource {
    /// Stable human/machine label used in binding reports and run notes.
    pub fn label(&self) -> String {
        match self {
            BindingSource::LoopSpec => "loopSpec".to_string(),
            BindingSource::Step => "step".to_string(),
            BindingSource::WorkflowRole(role) => format!("workflowRole:{}", role),
            BindingSource::PresetRole(role) => format!("presetRole:{}", role),
            BindingSource::RunDefaults => "runDefaults".to_string(),
            BindingSource::TeamDefaults => "teamDefaults".to_string(),
            BindingSource::RuntimeDefaults => "runtimeDefaults".to_string(),
            BindingSource::ProjectDefaults => "projectDefaults".to_string(),
            BindingSource::AgentDefault => "agentDefaults".to_string(),
            BindingSource::GlobalDefault => "globalDefault".to_string(),
            BindingSource::RemoteTaskSpec => "remoteTaskSpec".to_string(),
        }
    }
}

/// One layer's contribution to agent/model/config-option resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentBindingLayer {
    pub source: BindingSource,
    pub agent_connection_id: Option<String>,
    pub agent_kind: Option<String>,
    pub agent_name: Option<String>,
    pub model: Option<String>,
    pub config_options: BTreeMap<String, String>,
    /// Runtime / project / agent-default / global layers supply implicit model fallbacks,
    /// never an explicit workflow/launch model override. Their model keys never enter
    /// `config_options`.
    pub implicit_model: bool,
}

impl AgentBindingLayer {
    pub fn new(source: BindingSource) -> Self {
        Self {
            source,
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            model: None,
            config_options: BTreeMap::new(),
            implicit_model: false,
        }
    }

    fn normalized_options<'a, I>(entries: I) -> BTreeMap<String, String>
    where
        I: IntoIterator<Item = (&'a String, &'a String)>,
    {
        entries
            .into_iter()
            .filter_map(|(k, v)| {
                let key = k.trim();
                let value = v.trim();
                (!key.is_empty() && !value.is_empty()).then(|| (key.to_string(), value.to_string()))
            })
            .collect()
    }

    fn set_agent_fields(
        &mut self,
        agent_connection_id: Option<&str>,
        agent_kind: Option<&str>,
        agent_name: Option<&str>,
    ) {
        self.agent_connection_id = clean_opt(agent_connection_id).map(str::to_string);
        self.agent_kind = clean_opt(agent_kind).map(normalize_agent_kind);
        self.agent_name = clean_opt(agent_name).map(normalize_agent_name);
    }

    pub fn from_step(step: &WorkflowStep) -> Self {
        let mut layer = Self::new(BindingSource::Step);
        layer.set_agent_fields(
            step.agent_connection_id.as_deref(),
            step.agent_kind.as_deref(),
            step.agent_name.as_deref(),
        );
        layer.model = clean_opt(step.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&step.config_options);
        layer
    }

    pub fn from_loop_spec(spec: &LoopAgentSpec, source: BindingSource) -> Self {
        let mut layer = Self::new(source);
        layer.set_agent_fields(
            spec.agent_connection_id.as_deref(),
            spec.agent_kind.as_deref(),
            spec.agent_name.as_deref(),
        );
        layer.model = clean_opt(spec.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&spec.config_options);
        layer
    }

    pub fn from_workflow_role(role_key: &str, binding: &WorkflowRoleBinding) -> Self {
        let mut layer = Self::new(BindingSource::WorkflowRole(role_key.to_string()));
        layer.set_agent_fields(
            binding.agent_connection_id.as_deref(),
            binding.agent_kind.as_deref(),
            binding.agent_name.as_deref(),
        );
        layer.model = clean_opt(binding.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&binding.config_options);
        layer
    }

    pub fn from_preset_role(role: &TeamRoleConfig) -> Self {
        let mut layer = Self::new(BindingSource::PresetRole(role.role.clone()));
        layer.set_agent_fields(
            role.agent_connection_id.as_deref(),
            role.agent_kind.as_deref(),
            role.agent_name.as_deref(),
        );
        layer.config_options = Self::normalized_options(&role.config_options);
        layer
    }

    pub fn from_run_defaults(
        agent_connection_id: Option<&str>,
        config_options: Option<&BTreeMap<String, String>>,
    ) -> Self {
        let mut layer = Self::new(BindingSource::RunDefaults);
        layer.set_agent_fields(agent_connection_id, None, None);
        if let Some(opts) = config_options {
            layer.config_options = Self::normalized_options(opts);
        }
        layer
    }

    pub fn from_team_defaults(team: Option<&WorkflowTeamDefaults>) -> Self {
        let mut layer = Self::new(BindingSource::TeamDefaults);
        if let Some(team) = team {
            layer.set_agent_fields(
                team.default_agent_connection_id.as_deref(),
                team.default_agent_kind.as_deref(),
                team.default_agent_name.as_deref(),
            );
            layer.model = clean_opt(team.default_model.as_deref()).map(str::to_string);
            layer.config_options = Self::normalized_options(&team.default_config_options);
        }
        layer
    }

    pub fn from_runtime_defaults(
        agent_connection_id: Option<&str>,
        config_options: Option<&BTreeMap<String, String>>,
    ) -> Self {
        let mut layer = Self::new(BindingSource::RuntimeDefaults);
        layer.implicit_model = true;
        layer.set_agent_fields(agent_connection_id, None, None);
        if let Some(opts) = config_options {
            layer.config_options = Self::normalized_options(opts);
        }
        layer
    }

    pub fn from_project_defaults(
        agent_connection_id: Option<&str>,
        config_options: Option<&BTreeMap<String, String>>,
    ) -> Self {
        let mut layer = Self::new(BindingSource::ProjectDefaults);
        layer.implicit_model = true;
        layer.set_agent_fields(agent_connection_id, None, None);
        if let Some(opts) = config_options {
            layer.config_options = Self::normalized_options(opts);
        }
        layer
    }

    pub fn from_agent_defaults(config_options: &BTreeMap<String, String>) -> Self {
        let mut layer = Self::new(BindingSource::AgentDefault);
        layer.implicit_model = true;
        layer.config_options = Self::normalized_options(config_options);
        layer
    }

    pub fn from_global_default(agent_connection_id: &str) -> Self {
        let mut layer = Self::new(BindingSource::GlobalDefault);
        layer.implicit_model = true;
        layer.set_agent_fields(Some(agent_connection_id), None, None);
        layer
    }

    pub fn is_empty(&self) -> bool {
        self.agent_connection_id.is_none()
            && self.agent_kind.is_none()
            && self.agent_name.is_none()
            && self.model.is_none()
            && self.config_options.is_empty()
    }

    pub fn declares_agent_ref(&self) -> bool {
        self.agent_connection_id.is_some() || self.agent_kind.is_some() || self.agent_name.is_some()
    }
}

/// Inputs for the shared layer builder, ordered by the documented precedence contract.
pub struct BindingLayerRequest<'a> {
    pub loop_spec: Option<&'a LoopAgentSpec>,
    pub step: Option<&'a WorkflowStep>,
    pub workflow_role: Option<(&'a str, &'a WorkflowRoleBinding)>,
    pub preset_role: Option<&'a TeamRoleConfig>,
    pub run_agent_connection_id: Option<&'a str>,
    pub run_config_options: Option<&'a BTreeMap<String, String>>,
    pub team_defaults: Option<&'a WorkflowTeamDefaults>,
    pub runtime_agent_connection_id: Option<&'a str>,
    pub runtime_config_options: Option<&'a BTreeMap<String, String>>,
    pub project_agent_connection_id: Option<&'a str>,
    pub project_config_options: Option<&'a BTreeMap<String, String>>,
    pub agent_default_config_options: Option<&'a BTreeMap<String, String>>,
    pub global_default_agent_connection_id: Option<&'a str>,
}

/// Builds the precedence layers, highest first:
/// loop spec > parent step > workflow roles[role] > preset role > run launch defaults
/// > workflow team defaults > runtime session defaults > project defaults
/// > agent connection defaults > global default agent.
pub fn build_binding_layers(req: &BindingLayerRequest<'_>) -> Vec<AgentBindingLayer> {
    let mut layers = Vec::with_capacity(10);
    if let Some(spec) = req.loop_spec {
        layers.push(AgentBindingLayer::from_loop_spec(
            spec,
            BindingSource::LoopSpec,
        ));
    }
    if let Some(step) = req.step {
        layers.push(AgentBindingLayer::from_step(step));
    }
    if let Some((role_key, binding)) = req.workflow_role {
        layers.push(AgentBindingLayer::from_workflow_role(role_key, binding));
    }
    if let Some(role) = req.preset_role {
        layers.push(AgentBindingLayer::from_preset_role(role));
    }
    layers.push(AgentBindingLayer::from_run_defaults(
        req.run_agent_connection_id,
        req.run_config_options,
    ));
    layers.push(AgentBindingLayer::from_team_defaults(req.team_defaults));
    layers.push(AgentBindingLayer::from_runtime_defaults(
        req.runtime_agent_connection_id,
        req.runtime_config_options,
    ));
    if req.project_agent_connection_id.is_some() || req.project_config_options.is_some() {
        layers.push(AgentBindingLayer::from_project_defaults(
            req.project_agent_connection_id,
            req.project_config_options,
        ));
    }
    if let Some(defaults) = req.agent_default_config_options {
        layers.push(AgentBindingLayer::from_agent_defaults(defaults));
    }
    if let Some(global_default) = clean_opt(req.global_default_agent_connection_id) {
        layers.push(AgentBindingLayer::from_global_default(global_default));
    }
    layers
}

/// Catalog outcome for the winning explicit model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelStatus {
    /// No explicit model was declared; runtime/agent defaults apply untouched.
    Default,
    /// Explicit model matched a catalog choice; value is the canonical catalog value.
    Canonical { value: String },
    /// Explicit model was declared but no persisted catalog is available; raw value kept.
    CatalogUnavailable { raw: String },
    /// Explicit model did not match any catalog choice.
    Unknown {
        raw: String,
        valid_values: Vec<String>,
    },
    /// Explicit model matched multiple catalog choices by display name or prefix.
    Ambiguous {
        raw: String,
        matching_values: Vec<String>,
    },
    /// Explicit model was declared but the known catalog exposes no model option.
    OptionUnavailable { raw: String },
}

impl ModelStatus {
    /// Binding-report status label for this catalog outcome.
    pub fn report_status(&self) -> &'static str {
        match self {
            ModelStatus::Default => "default",
            ModelStatus::Canonical { .. } => "canonical",
            ModelStatus::CatalogUnavailable { .. } => "unverified",
            ModelStatus::Unknown { .. } => "unknown",
            ModelStatus::Ambiguous { .. } => "ambiguous",
            ModelStatus::OptionUnavailable { .. } => "optionUnavailable",
        }
    }

    /// Strict-policy diagnostic code for this catalog outcome (None when resolved/default).
    pub fn strict_error_code(&self) -> Option<&'static str> {
        match self {
            ModelStatus::Default | ModelStatus::Canonical { .. } => None,
            ModelStatus::CatalogUnavailable { .. } => Some("AGENT_CATALOG_UNAVAILABLE"),
            ModelStatus::Unknown { .. } => Some("UNKNOWN_MODEL"),
            ModelStatus::Ambiguous { .. } => Some("AMBIGUOUS_MODEL"),
            ModelStatus::OptionUnavailable { .. } => Some("MODEL_OPTION_UNAVAILABLE"),
        }
    }

    /// Fallback-policy warning code for this catalog outcome (None when resolved/default).
    pub fn fallback_warning_code(&self) -> Option<&'static str> {
        match self {
            ModelStatus::Default | ModelStatus::Canonical { .. } => None,
            ModelStatus::CatalogUnavailable { .. } => Some("MODEL_UNVERIFIED"),
            ModelStatus::Unknown { .. }
            | ModelStatus::Ambiguous { .. }
            | ModelStatus::OptionUnavailable { .. } => Some("MODEL_FALLBACK"),
        }
    }
}

/// Resolved agent + model + config options for one agent-involving step / loop actor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAgentBinding {
    pub agent_connection_id: Option<String>,
    pub agent_kind: Option<String>,
    pub agent_name: Option<String>,
    pub agent_source: Option<BindingSource>,
    pub explicit_model: Option<String>,
    pub model_source: Option<BindingSource>,
    pub model_source_config_key: Option<String>,
    pub model_option_id: String,
    pub model_status: ModelStatus,
    /// Merged config options (low → high) with the winning model emitted under
    /// `model_option_id` when an explicit model exists. Omitted when `Default`.
    pub config_options: BTreeMap<String, String>,
    /// Config option ids that came from explicit/declared layers (never implicit
    /// runtime/project/agent-connection defaults). Ids are canonical catalog option
    /// ids when a catalog was available, raw keys otherwise.
    pub declared_config_option_ids: BTreeSet<String>,
}

impl ResolvedAgentBinding {
    /// Effective model value to persist/dispatch, if any explicit model exists.
    pub fn resolved_model(&self) -> Option<&str> {
        match &self.model_status {
            ModelStatus::Default => None,
            ModelStatus::Canonical { value } => Some(value.as_str()),
            ModelStatus::CatalogUnavailable { raw }
            | ModelStatus::Unknown { raw, .. }
            | ModelStatus::Ambiguous { raw, .. }
            | ModelStatus::OptionUnavailable { raw } => Some(raw.as_str()),
        }
    }
}

fn is_model_option_key(key: &str, model_option_id: &str) -> bool {
    let key = key.trim();
    key == model_option_id
        || matches!(
            service::normalized_config_key(key).as_str(),
            "model" | "devinversion"
        )
}

fn find_layer_legacy_model<'a>(
    config_options: &'a BTreeMap<String, String>,
    model_option_id: &str,
) -> Option<(String, String)> {
    if let Some((key, value)) = config_options
        .iter()
        .find(|(k, v)| k.trim() == model_option_id && !v.trim().is_empty())
    {
        return Some((key.trim().to_string(), value.trim().to_string()));
    }
    for normalized in ["model", "devinversion"] {
        if let Some((key, value)) = config_options.iter().find(|(k, v)| {
            service::normalized_config_key(k.trim()) == normalized && !v.trim().is_empty()
        }) {
            return Some((key.trim().to_string(), value.trim().to_string()));
        }
    }
    None
}

/// Resolves the shared precedence contract for the highest-to-lowest layer list.
///
/// - Per-field precedence: agent and model are resolved independently across layers.
/// - Within one layer, first-class `model` wins over legacy `configOptions.model`.
/// - When a catalog is supplied, non-model config options are resolved high → low
///   against the catalog: aliases (`thought_level` / `thinking` / `effort_level` /
///   `reasoning_effort` ...) map to the advertised option id and values are
///   canonicalized. Unsupported/invalid options are dropped here; the policy resolver
///   records warnings/failures for them.
/// - Legacy model keys are extracted and re-emitted under the catalog's model option id
///   (detected via `service::is_model_config_option`, defaulting to `model` when no
///   catalog is available).
/// - Explicit model values are validated/canonicalized when a catalog is supplied.
pub fn resolve_binding_layers(
    layers_high_to_low: &[AgentBindingLayer],
    catalog: Option<&[SessionConfigOption]>,
) -> ResolvedAgentBinding {
    let catalog_model_option = catalog.and_then(|options| {
        options
            .iter()
            .find(|opt| service::is_model_config_option(opt))
    });
    let model_option_id = catalog_model_option
        .map(|opt| opt.id.clone())
        .unwrap_or_else(|| DEFAULT_MODEL_OPTION_ID.to_string());

    let mut agent_connection_id = None;
    let mut agent_kind = None;
    let mut agent_name = None;
    let mut agent_source = None;
    for layer in layers_high_to_low {
        if !layer.declares_agent_ref() {
            continue;
        }
        agent_connection_id = clean_opt(layer.agent_connection_id.as_deref()).map(str::to_string);
        agent_kind = clean_opt(layer.agent_kind.as_deref()).map(str::to_string);
        agent_name = clean_opt(layer.agent_name.as_deref()).map(str::to_string);
        agent_source = Some(layer.source.clone());
        break;
    }

    let mut config_options: BTreeMap<String, String> = BTreeMap::new();
    let mut declared_config_option_ids: BTreeSet<String> = BTreeSet::new();
    let mut explicit_model: Option<String> = None;
    let mut model_source: Option<BindingSource> = None;
    let mut model_source_config_key: Option<String> = None;

    if let Some(catalog_options) = catalog {
        // High -> low precedence; the winning layer for each canonical option id wins,
        // aliases are normalized to the advertised id, and values are canonicalized.
        for layer in layers_high_to_low {
            for (k, v) in &layer.config_options {
                let key = k.trim();
                let value = v.trim();
                if key.is_empty() || value.is_empty() || is_model_option_key(key, &model_option_id) {
                    continue;
                }
                let Some(option) = find_catalog_config_option(catalog_options, key) else {
                    continue;
                };
                if service::is_model_config_option(option)
                    || config_options.contains_key(&option.id)
                {
                    continue;
                }
                if let Ok(canonical) = service::match_config_option_value(option, value) {
                    config_options.insert(option.id.clone(), canonical);
                    if !layer.implicit_model {
                        declared_config_option_ids.insert(option.id.clone());
                    }
                }
            }
        }
    } else {
        for layer in layers_high_to_low.iter().rev() {
            for (k, v) in &layer.config_options {
                let key = k.trim();
                let value = v.trim();
                if key.is_empty() || value.is_empty() || is_model_option_key(key, &model_option_id) {
                    continue;
                }
                config_options.insert(key.to_string(), value.to_string());
                if layer.implicit_model {
                    declared_config_option_ids.remove(key);
                } else {
                    declared_config_option_ids.insert(key.to_string());
                }
            }
        }
    }
    for layer in layers_high_to_low.iter().rev() {
        if layer.implicit_model {
            continue;
        }
        let layer_model = match clean_opt(layer.model.as_deref()) {
            Some(model) => Some((model.to_string(), None)),
            None => find_layer_legacy_model(&layer.config_options, &model_option_id)
                .map(|(key, value)| (value, Some(key))),
        };
        if let Some((value, key)) = layer_model {
            explicit_model = Some(value);
            model_source = Some(layer.source.clone());
            model_source_config_key = key;
        }
    }

    let mut model_status = ModelStatus::Default;
    if let Some(raw) = &explicit_model {
        match catalog_model_option {
            None => {
                if catalog.is_some() {
                    model_status = ModelStatus::OptionUnavailable { raw: raw.clone() };
                } else {
                    model_status = ModelStatus::CatalogUnavailable { raw: raw.clone() };
                }
                // Preserve the legacy declaration key (e.g. `devinVersion`) when the
                // model came from `configOptions` instead of first-class `model`.
                let output_key = model_source_config_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|k| !k.is_empty())
                    .unwrap_or(model_option_id.as_str())
                    .to_string();
                config_options.insert(output_key, raw.clone());
            }
            Some(model_option) => match service::match_config_option_value(model_option, raw) {
                Ok(canonical) => {
                    model_status = ModelStatus::Canonical {
                        value: canonical.clone(),
                    };
                    config_options.insert(model_option_id.clone(), canonical);
                }
                Err(ConfigOptionValueMatchError::Ambiguous {
                    matching_values, ..
                }) => {
                    model_status = ModelStatus::Ambiguous {
                        raw: raw.clone(),
                        matching_values,
                    };
                    config_options.insert(model_option_id.clone(), raw.clone());
                }
                Err(ConfigOptionValueMatchError::Unknown { valid_values, .. }) => {
                    model_status = ModelStatus::Unknown {
                        raw: raw.clone(),
                        valid_values,
                    };
                    config_options.insert(model_option_id.clone(), raw.clone());
                }
                Err(ConfigOptionValueMatchError::Empty { .. }) => {
                    model_status = ModelStatus::Unknown {
                        raw: raw.clone(),
                        valid_values: model_option
                            .options
                            .iter()
                            .map(|choice| choice.value.clone())
                            .collect(),
                    };
                    config_options.insert(model_option_id.clone(), raw.clone());
                }
            },
        }
    }

    ResolvedAgentBinding {
        agent_connection_id,
        agent_kind,
        agent_name,
        agent_source,
        explicit_model,
        model_source,
        model_source_config_key,
        model_option_id,
        model_status,
        config_options,
        declared_config_option_ids,
    }
}
