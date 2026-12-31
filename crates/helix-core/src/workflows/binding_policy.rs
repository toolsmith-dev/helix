//! Shared strict/fallback binding policy engine used by DB-aware validation and
//! workflow compilation. Both paths call [`BindingPolicyResolver::resolve_actor`] so
//! agent/model/config-option resolution semantics (layered precedence, ambiguity
//! handling, catalog alias normalization/validation, fallback reporting, catalog
//! availability) stay identical.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::acp::protocol::SessionConfigOption;
use crate::db::Db;
use crate::models::AgentConnection;
use crate::service::{self, ConfigOptionValueMatchError};

use super::bindings::{
    build_binding_layers, config_options_from_json, find_catalog_config_option,
    format_catalog_config_options_diagnostic, format_valid_models_diagnostic, is_uuid_shaped,
    normalize_agent_kind, resolve_agent_ref_for_layer, resolve_global_default_agent,
    AgentBindingLayer, AgentBindingReport, AgentRefKind, AgentResolutionContext,
    BindingLayerRequest, BindingReportEntry, BindingSource, BindingWarning,
    ModelBindingReport, ModelStatus, ResolvedAgentBinding, ResolvedAgentReference,
    DEFAULT_MODEL_OPTION_ID,
};
use super::schema::{
    LoopAgentSpec, WorkflowBindingPolicy, WorkflowDefinition, WorkflowRoleBinding, WorkflowStep,
    WorkflowStepKind, WorkflowTeamDefaults,
};

pub const CODE_BINDING_UNRESOLVED: &str = "BINDING_UNRESOLVED";
pub const CODE_NO_LOCAL_AGENT: &str = "NO_LOCAL_AGENT";
pub const CODE_TARGET_NODE_NOT_FOUND: &str = "TARGET_NODE_NOT_FOUND";
pub const CODE_TARGET_NODE_FALLBACK_LOCAL: &str = "TARGET_NODE_FALLBACK_LOCAL";
pub const CODE_UNRESOLVED_TEAM_PRESET: &str = "UNRESOLVED_TEAM_PRESET";
pub const CODE_NON_PORTABLE_AGENT_ID: &str = "NON_PORTABLE_AGENT_ID";
pub const CODE_NON_PORTABLE_TARGET_NODE: &str = "NON_PORTABLE_TARGET_NODE";
pub const CODE_NON_PORTABLE_TEAM_PRESET: &str = "NON_PORTABLE_TEAM_PRESET";
pub const CODE_BINDING_WOULD_FALLBACK: &str = "BINDING_WOULD_FALLBACK";
pub const CODE_MODEL_UNVERIFIED: &str = "MODEL_UNVERIFIED";
pub const CODE_MODEL_FALLBACK: &str = "MODEL_FALLBACK";
pub const CODE_MODEL_APPLY_FAILED: &str = "MODEL_APPLY_FAILED";
/// Fallback warning: a non-model config option was unsupported/invalid for the bound
/// agent and was skipped instead of being emitted verbatim.
pub const CODE_CONFIG_OPTION_SKIPPED: &str = "CONFIG_OPTION_SKIPPED";
/// Strict binding failure: a non-model config option is unsupported/invalid for the
/// bound agent.
pub const CODE_CONFIG_OPTION_UNSUPPORTED: &str = "CONFIG_OPTION_UNSUPPORTED";
/// Runtime warning: a non-model config option could not be applied by the agent. Never
/// confused with `MODEL_APPLY_FAILED`.
pub const CODE_CONFIG_OPTION_APPLY_FAILED: &str = "CONFIG_OPTION_APPLY_FAILED";

/// One structured error detail carried by [`WorkflowLaunchError`] and returned by
/// `preview_workflow_run` (`{code, path?, actor?, message, details?}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowLaunchErrorDetail {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl WorkflowLaunchErrorDetail {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            path: None,
            actor: None,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        let path = path.into();
        if !path.trim().is_empty() {
            self.path = Some(path);
        }
        self
    }

    pub fn with_actor(mut self, actor: impl Into<String>) -> Self {
        let actor = actor.into();
        if !actor.trim().is_empty() {
            self.actor = Some(actor);
        }
        self
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }
}

/// Structured launch/compile failure. `code == BINDING_UNRESOLVED` marks binding-policy
/// failures that headless callers (webhooks) map to HTTP 422; every other code is a
/// non-binding launch failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowLaunchError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub details: Vec<WorkflowLaunchErrorDetail>,
}

impl WorkflowLaunchError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: Vec::new(),
        }
    }

    pub fn with_details(code: impl Into<String>, details: Vec<WorkflowLaunchErrorDetail>) -> Self {
        let code = code.into();
        let message = if details.is_empty() {
            code.clone()
        } else {
            details
                .iter()
                .map(|d| d.message.as_str())
                .filter(|m| !m.trim().is_empty())
                .collect::<Vec<_>>()
                .join("; ")
        };
        Self {
            code,
            message,
            details,
        }
    }

    pub fn from_detail(detail: WorkflowLaunchErrorDetail) -> Self {
        Self {
            code: detail.code.clone(),
            message: detail.message.clone(),
            details: vec![detail],
        }
    }

    pub fn binding(details: Vec<WorkflowLaunchErrorDetail>) -> Self {
        Self::with_details(CODE_BINDING_UNRESOLVED, details)
    }

    pub fn is_binding_unresolved(&self) -> bool {
        self.code == CODE_BINDING_UNRESOLVED
    }
}

impl std::fmt::Display for WorkflowLaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
/// Repo-scope portability warning (`NON_PORTABLE_AGENT_ID` / `NON_PORTABLE_TARGET_NODE` /
/// `NON_PORTABLE_TEAM_PRESET`). Shared by the validator and compiler audit warnings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortabilityIssue {
    pub code: String,
    pub path: String,
    pub reference: String,
    pub message: String,
}

/// Collects repo-scope portability warnings from a workflow definition: UUID-shaped
/// `agentConnectionId` pins, UUID-shaped `targetNodeId` refs, and any `team.preset`.
pub fn collect_portability_issues(def: &WorkflowDefinition) -> Vec<PortabilityIssue> {
    fn push_agent(out: &mut Vec<PortabilityIssue>, path: String, raw: &str) {
        out.push(PortabilityIssue {
            code: CODE_NON_PORTABLE_AGENT_ID.to_string(),
            path,
            reference: raw.to_string(),
            message: format!(
                "'{}' pins a local agent connection UUID; use agentKind/agentName (or team.defaultAgentKind/team.defaultAgentName) so the workflow is portable across machines, or keep it only for workspace-scoped workflows",
                raw
            ),
        });
    }
    fn push_target(out: &mut Vec<PortabilityIssue>, path: String, raw: &str) {
        out.push(PortabilityIssue {
            code: CODE_NON_PORTABLE_TARGET_NODE.to_string(),
            path,
            reference: raw.to_string(),
            message: format!(
                "'{}' pins a local worker-node UUID; use targetNodeName (a node name) so the workflow is portable across machines",
                raw
            ),
        });
    }
    let mut out = Vec::new();

    if let Some(team) = &def.team {
        if let Some(raw) = team
            .default_agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if is_uuid_shaped(raw) {
                push_agent(&mut out, "team.defaultAgentConnectionId".to_string(), raw);
            }
        }
        if let Some(raw) = team
            .preset
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(PortabilityIssue {
                code: CODE_NON_PORTABLE_TEAM_PRESET.to_string(),
                path: "team.preset".to_string(),
                reference: raw.to_string(),
                message: format!(
                    "Team preset '{}' is local to this machine; inline the roles: map instead of team.preset in shared repo workflows",
                    raw
                ),
            });
        }
    }
    for (role_key, binding) in &def.roles {
        if let Some(raw) = binding
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if is_uuid_shaped(raw) {
                push_agent(
                    &mut out,
                    format!("roles.{}.agentConnectionId", role_key),
                    raw,
                );
            }
        }
    }
    for (si, stage) in def.stages.iter().enumerate() {
        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("stages[{}].steps[{}]", si, ti);
            if matches!(step.kind, WorkflowStepKind::Agent | WorkflowStepKind::Loop) {
                if let Some(raw) = step
                    .agent_connection_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if is_uuid_shaped(raw) {
                        push_agent(&mut out, format!("{}.agentConnectionId", step_path), raw);
                    }
                }
            }
            if let Some(raw) = step
                .target_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if is_uuid_shaped(raw) {
                    push_target(&mut out, format!("{}.targetNodeId", step_path), raw);
                }
            }
            for (spec, sub) in [
                (step.evaluator.as_ref(), "evaluator"),
                (step.optimizer.as_ref(), "optimizer"),
            ] {
                let Some(spec) = spec else { continue };
                if let Some(raw) = spec
                    .agent_connection_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if is_uuid_shaped(raw) {
                        push_agent(
                            &mut out,
                            format!("{}.{}.agentConnectionId", step_path, sub),
                            raw,
                        );
                    }
                }
                if let Some(raw) = spec
                    .target_node_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if is_uuid_shaped(raw) {
                        push_target(
                            &mut out,
                            format!("{}.{}.targetNodeId", step_path, sub),
                            raw,
                        );
                    }
                }
            }
            if let Some(pfc) = step.post_fix_check.as_ref() {
                if let Some(raw) = pfc
                    .target_node_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if is_uuid_shaped(raw) {
                        push_target(
                            &mut out,
                            format!("{}.postFixCheck.targetNodeId", step_path),
                            raw,
                        );
                    }
                }
            }
        }
    }
    out
}

/// Dry-run launch preview returned by `preview_workflow_run`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowBindingPreview {
    /// Effective workflow policy (launch override when supplied, else the workflow's
    /// declared `bindingPolicy`).
    pub policy: WorkflowBindingPolicy,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_report: Vec<BindingReportEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_warnings: Vec<BindingWarning>,
    /// Strict failure reasons when `requiresFallbackConfirmation` is true, or blocking
    /// errors when the preview cannot resolve at all.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<WorkflowLaunchErrorDetail>,
    pub requires_fallback_confirmation: bool,
}

impl Default for WorkflowBindingPreview {
    fn default() -> Self {
        Self {
            policy: WorkflowBindingPolicy::Strict,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            errors: Vec::new(),
            requires_fallback_confirmation: false,
        }
    }
}

/// Whether an unresolved agent context is a hard failure (compile/launch) or a
/// validation warning (workflows stay savable/portable on machines with no agents).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolutionMode {
    Validation,
    Compile,
}

/// A failed binding resolution at a declaration path (strict policy).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindingFailure {
    pub code: String,
    pub path: String,
    pub actor: String,
    pub layer: String,
    pub reference: String,
    pub message: String,
}

/// Builds the runtime apply warning for a config option rejected by the agent.
/// `MODEL_APPLY_FAILED` is reserved for the model option; auxiliary options get a
/// distinct code and, under fallback, an explicit note that the task continued with
/// the agent default.
pub fn runtime_config_apply_warning(
    config_id: &str,
    value: &str,
    agent_error: String,
    is_model_option: bool,
    policy: WorkflowBindingPolicy,
) -> BindingWarning {
    let trimmed_id = config_id.trim();
    let reference = format!("{}={}", trimmed_id, value.trim());
    if is_model_option {
        BindingWarning {
            code: CODE_MODEL_APPLY_FAILED.to_string(),
            layer: "runtimeApply".to_string(),
            reference,
            reason: agent_error,
        }
    } else {
        let reason = if policy == WorkflowBindingPolicy::Fallback {
            format!(
                "{} (config option '{}' skipped; task continued with the agent default)",
                agent_error, trimmed_id
            )
        } else {
            agent_error
        };
        BindingWarning {
            code: CODE_CONFIG_OPTION_APPLY_FAILED.to_string(),
            layer: "runtimeApply".to_string(),
            reference,
            reason,
        }
    }
}

impl BindingFailure {
    pub fn to_detail(&self) -> WorkflowLaunchErrorDetail {
        WorkflowLaunchErrorDetail::new(self.code.clone(), self.message.clone())
            .with_path(self.path.clone())
            .with_actor(self.actor.clone())
            .with_details(json!({
                "layer": self.layer,
                "reference": self.reference,
            }))
    }
}

/// Formats strict binding failures as the structured task/launch error string used by
/// remote workers and worker-native team runs: `BINDING_UNRESOLVED: CODE: message; ...`.
pub fn format_binding_failures(failures: &[BindingFailure]) -> String {
    let parts: Vec<String> = failures
        .iter()
        .map(|failure| {
            let context = if failure.actor.trim().is_empty() {
                failure.path.trim().to_string()
            } else if failure.path.trim().is_empty() {
                failure.actor.trim().to_string()
            } else {
                format!("{} ({})", failure.actor.trim(), failure.path.trim())
            };
            let reason = failure.message.trim();
            let reason = reason.strip_prefix(&format!("{}: ", context)).unwrap_or(reason);
            let reference = failure.reference.trim();
            let suffix = if reference.is_empty() {
                String::new()
            } else {
                format!(" [{}={}]", failure.layer, reference)
            };
            if context.is_empty() {
                format!("{}: {}{}", failure.code, reason, suffix)
            } else {
                format!("{}: {}: {}{}", failure.code, context, reason, suffix)
            }
        })
        .collect();
    format!("{}: {}", CODE_BINDING_UNRESOLVED, parts.join("; "))
}

/// A non-fatal binding issue (fallback skip, unverified model, missing agent context).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActorBindingIssue {
    pub code: String,
    pub path: String,
    pub layer: String,
    pub reference: String,
    pub message: String,
    /// True when the issue records a layer skipped under `bindingPolicy: fallback`.
    pub fallback_skip: bool,
}

impl ActorBindingIssue {
    pub fn to_warning(&self) -> BindingWarning {
        BindingWarning {
            code: self.code.clone(),
            layer: self.layer.clone(),
            reference: self.reference.clone(),
            reason: self.message.clone(),
        }
    }
}

/// Declared (unresolved) binding fields extracted from explicit precedence layers.
/// Used verbatim for remote-target actors (worker-side resolution) and for role
/// metadata emitted into run config.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeclaredAgentBinding {
    pub agent_connection_id: Option<String>,
    pub agent_kind: Option<String>,
    pub agent_name: Option<String>,
    pub model: Option<String>,
    /// Legacy config option key the winning model came from (e.g. `devinVersion`);
    /// `None` when the model was declared via the first-class `model` field.
    pub model_config_key: Option<String>,
    pub config_options: BTreeMap<String, String>,
    pub agent_source: Option<BindingSource>,
    pub model_source: Option<BindingSource>,
    /// Full declared layer chain (high -> low) for remote-target actors so workers can
    /// walk lower layers under `bindingPolicy: fallback` instead of flattening to one ref.
    pub remote_layers: Vec<DeclaredBindingLayer>,
}

impl DeclaredAgentBinding {
    pub fn declares_agent(&self) -> bool {
        self.agent_connection_id.is_some() || self.agent_kind.is_some() || self.agent_name.is_some()
    }

    /// Declared config options plus the winning declared model emitted under its output
    /// config key (`model` for first-class declarations, legacy option id otherwise).
    /// Matches compiled remote task/role/loop-substep config options.
    pub fn remote_config_options(&self) -> BTreeMap<String, String> {
        let mut opts = self.config_options.clone();
        if let Some(model) = self.model.as_deref() {
            let key = self
                .model_config_key
                .as_deref()
                .filter(|k| !k.trim().is_empty())
                .unwrap_or(DEFAULT_MODEL_OPTION_ID);
            opts.insert(key.to_string(), model.to_string());
        }
        opts
    }
}

/// One explicit precedence layer carried to a remote worker inside `RemoteTaskSpec`
/// (`bindingLayers`) / `WorkflowNodeConfig.bindingLayers`. The worker reconstructs the
/// shared `AgentBindingLayer` chain in order so step/role/preset/run/team fallback works
/// exactly like local resolution, with original layer labels in warnings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredBindingLayer {
    /// Stable `BindingSource::label()` value (e.g. `step`, `workflowRole:reviewer`, `step`).
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
}

impl DeclaredBindingLayer {
    /// Reconstructs the worker-side `AgentBindingLayer` while preserving the source
    /// label so fallback warnings/paths report the original declaration layer.
    pub fn to_agent_binding_layer(&self) -> AgentBindingLayer {
        let mut layer = AgentBindingLayer::new(binding_source_from_label(&self.source));
        layer.agent_connection_id = self
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        layer.agent_kind = self
            .agent_kind
            .as_deref()
            .map(|s| normalize_agent_kind(s))
            .filter(|s| !s.is_empty());
        layer.agent_name = self
            .agent_name
            .as_deref()
            .map(crate::workflows::normalize_agent_name)
            .filter(|s| !s.is_empty());
        layer.model = self
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        layer.config_options = self
            .config_options
            .iter()
            .filter_map(|(k, v)| {
                let key = k.trim();
                let value = v.trim();
                (!key.is_empty() && !value.is_empty())
                    .then(|| (key.to_string(), value.to_string()))
            })
            .collect();
        layer
    }
}

fn binding_source_from_label(raw: &str) -> BindingSource {
    let trimmed = raw.trim();
    match trimmed {
        "loopSpec" => BindingSource::LoopSpec,
        "step" => BindingSource::Step,
        "runDefaults" => BindingSource::RunDefaults,
        "teamDefaults" => BindingSource::TeamDefaults,
        "runtimeDefaults" => BindingSource::RuntimeDefaults,
        "projectDefaults" => BindingSource::ProjectDefaults,
        "agentDefaults" => BindingSource::AgentDefault,
        "globalDefault" => BindingSource::GlobalDefault,
        "remoteTaskSpec" => BindingSource::RemoteTaskSpec,
        other => {
            if let Some(role) = other.strip_prefix("workflowRole:") {
                BindingSource::WorkflowRole(role.to_string())
            } else if let Some(role) = other.strip_prefix("presetRole:") {
                BindingSource::PresetRole(role.to_string())
            } else {
                BindingSource::RemoteTaskSpec
            }
        }
    }
}

/// Converts a coordinator-local connection pin into logical refs before sending it to a
/// remote worker. Never forwards a coordinator-local UUID to a peer; worker-side pins
/// (ids not present in `coordinator_agents`) stay opaque verbatim.
pub fn sanitize_remote_agent_fields(
    agent_connection_id: Option<String>,
    agent_kind: Option<String>,
    agent_name: Option<String>,
    coordinator_agents: &[AgentConnection],
) -> (Option<String>, Option<String>, Option<String>) {
    let Some(pin) = agent_connection_id else {
        return (None, agent_kind, agent_name);
    };
    let pin = pin.trim().to_string();
    if pin.is_empty() {
        return (None, agent_kind, agent_name);
    }
    if let Some(local) = coordinator_agents.iter().find(|agent| agent.id == pin) {
        let local_kind = local
            .agent_kind
            .as_deref()
            .map(normalize_agent_kind)
            .filter(|k| !k.is_empty());
        let local_name = local.name.trim();
        let resolved_kind = local_kind.or(agent_kind);
        // Once the pin matched a local connection, its canonical name wins over a
        // possibly stale declared name (which would otherwise become kind+stale-name).
        let resolved_name = (!local_name.is_empty())
            .then(|| local_name.to_string())
            .or_else(|| {
                agent_name
                    .map(|n| n.trim().to_string())
                    .filter(|n| !n.is_empty())
            });
        (None, resolved_kind, resolved_name)
    } else {
        (Some(pin), agent_kind, agent_name)
    }
}

fn remote_declared_layers(layers: &[AgentBindingLayer]) -> Vec<DeclaredBindingLayer> {
    layers
        .iter()
        .filter(|layer| {
            !layer.implicit_model
                && is_explicit_agent_layer(&layer.source)
                && !layer.is_empty()
        })
        .map(|layer| DeclaredBindingLayer {
            source: layer.source.label(),
            agent_connection_id: layer.agent_connection_id.clone(),
            agent_kind: layer
                .agent_kind
                .as_deref()
                .map(normalize_agent_kind)
                .filter(|k| !k.is_empty()),
            agent_name: layer
                .agent_name
                .as_deref()
                .map(crate::workflows::normalize_agent_name)
                .filter(|n| !n.is_empty()),
            model: layer.model.clone(),
            config_options: layer.config_options.clone(),
        })
        .collect()
}

/// Extracts the winning declared binding plus the full explicit layer chain for a
/// remote-target actor. Local coordinator pins are converted to logical kind/name refs
/// first; remote logical refs and worker-side pins stay opaque (no local validation).
pub fn extract_remote_declared_binding(
    layers: &[AgentBindingLayer],
    coordinator_agents: &[AgentConnection],
) -> DeclaredAgentBinding {
    let mut sanitized = layers.to_vec();
    for layer in &mut sanitized {
        let (pin, kind, name) = sanitize_remote_agent_fields(
            layer.agent_connection_id.take(),
            layer.agent_kind.take(),
            layer.agent_name.take(),
            coordinator_agents,
        );
        layer.agent_connection_id = pin;
        layer.agent_kind = kind;
        layer.agent_name = name;
    }
    let mut declared = extract_declared_binding(&sanitized);
    declared.remote_layers = remote_declared_layers(&sanitized);
    declared
}

/// Builds the worker-side precedence layer for the top-level binding fields carried by
/// a `RemoteTaskSpec` in addition to `bindingLayers`. Top-level fields can be a node
/// mapping/node default pin that is not part of the workflow-declared chain (e.g. a
/// model-only step layer plus a mapping pin), so they stay in the chain below the
/// declared layers and above the worker's project/global defaults. Fields already
/// represented by a declared layer are omitted to avoid duplicate fallback skips.
fn remote_task_top_level_layer(
    input: &RemoteTaskBindingInput<'_>,
    declared_layers: &[AgentBindingLayer],
) -> AgentBindingLayer {
    let clean = |raw: Option<&str>| {
        raw.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let declared_has_agent = declared_layers
        .iter()
        .any(|layer| layer.declares_agent_ref());
    let declared_declares_model = declared_layers.iter().any(|layer| {
        !layer.implicit_model
            && (clean(layer.model.as_deref()).is_some()
                || layer.config_options.iter().any(|(k, v)| {
                    !v.trim().is_empty() && is_model_option_key(k, DEFAULT_MODEL_OPTION_ID)
                }))
    });
    let mut layer = AgentBindingLayer::new(BindingSource::RemoteTaskSpec);
    if !declared_has_agent {
        layer.agent_connection_id = clean(input.agent_connection_id);
        layer.agent_kind = clean(input.agent_kind)
            .map(|k| normalize_agent_kind(&k))
            .filter(|k| !k.is_empty());
        layer.agent_name = clean(input.agent_name)
            .map(|n| crate::workflows::normalize_agent_name(&n))
            .filter(|n| !n.is_empty());
    }
    if !declared_declares_model {
        layer.model = clean(input.model);
    }
    for (k, v) in input.config_options {
        let key = k.trim();
        let value = v.trim();
        if key.is_empty() || value.is_empty() {
            continue;
        }
        let declared_key = declared_layers.iter().any(|declared| {
            declared
                .config_options
                .iter()
                .any(|(dk, _)| dk.trim() == key)
        });
        if declared_key {
            continue;
        }
        if is_model_option_key(key, DEFAULT_MODEL_OPTION_ID)
            && (declared_declares_model || layer.model.is_some())
        {
            continue;
        }
        layer.config_options.insert(key.to_string(), value.to_string());
    }
    layer
}

/// Local resolution outcome with the concrete connection + resolved binding.
#[derive(Debug, Clone)]
pub struct LocalResolvedActorBinding {
    pub binding: ResolvedAgentBinding,
    pub agent: AgentConnection,
    pub declared: DeclaredAgentBinding,
}

#[derive(Debug, Clone)]
pub enum ActorBindingOutcome {
    Resolved(LocalResolvedActorBinding),
    /// Remote-target actor: logical refs preserved, no local lookup/catalog work.
    Remote(DeclaredAgentBinding),
    /// Validation only: no agent context exists on this machine (warning, not error).
    Unresolved,
}

#[derive(Debug, Clone)]
pub struct ActorResolution {
    pub outcome: ActorBindingOutcome,
    pub report: BindingReportEntry,
    pub binding_warnings: Vec<BindingWarning>,
    pub issues: Vec<ActorBindingIssue>,
    pub failures: Vec<BindingFailure>,
}

impl ActorResolution {
    pub fn resolved(&self) -> Option<&LocalResolvedActorBinding> {
        match &self.outcome {
            ActorBindingOutcome::Resolved(resolved) => Some(resolved),
            _ => None,
        }
    }

    pub fn remote_declared(&self) -> Option<&DeclaredAgentBinding> {
        match &self.outcome {
            ActorBindingOutcome::Remote(declared) => Some(declared),
            _ => None,
        }
    }

    pub fn is_failed(&self) -> bool {
        !self.failures.is_empty()
    }
}

/// Declared binding carried by a `RemoteTaskSpec` and resolved on the worker host
/// against the worker's own connections/catalog/defaults.
#[derive(Debug, Clone)]
pub struct RemoteTaskBindingInput<'a> {
    pub actor: String,
    pub agent_connection_id: Option<&'a str>,
    pub agent_kind: Option<&'a str>,
    pub agent_name: Option<&'a str>,
    pub model: Option<&'a str>,
    pub config_options: &'a BTreeMap<String, String>,
    /// Full declared layer chain (high -> low) from `RemoteTaskSpec.bindingLayers`;
    /// empty for legacy specs that only carry the single top-level refs.
    pub layers: &'a [DeclaredBindingLayer],
    pub policy: WorkflowBindingPolicy,
}

/// Everything the shared resolver needs for one workflow actor (step, loop substep,
/// unused role, or team-default-only pseudo actor).
pub struct ActorBindingInput<'a> {
    /// Report label, e.g. `stages[0].steps[0] (role: implementer)`.
    pub actor: String,
    /// Declaration path base for the actor, e.g. `stages[0].steps[0]` / `...evaluator`.
    pub actor_path: String,
    /// Parent step declaration path (differs from `actor_path` for loop substeps).
    pub step_path: Option<String>,
    pub role: String,
    pub loop_spec: Option<&'a LoopAgentSpec>,
    pub step: Option<&'a WorkflowStep>,
    pub workflow_role: Option<(&'a str, &'a WorkflowRoleBinding)>,
    pub preset_role: Option<&'a TeamRoleConfigBinding>,
    pub run_agent_connection_id: Option<&'a str>,
    pub run_config_options: Option<&'a BTreeMap<String, String>>,
    pub team_defaults: Option<&'a WorkflowTeamDefaults>,
    /// Session (launching) agent — runtime layer below team defaults.
    pub session_agent_connection_id: Option<&'a str>,
    /// Project default agent + project default config options (runtime/project layer).
    pub project_agent_connection_id: Option<&'a str>,
    pub project_config_options: Option<&'a BTreeMap<String, String>>,
    /// Global default agent (`fetch_default_agent_id` / first connection).
    pub global_default_agent_connection_id: Option<&'a str>,
    pub policy: WorkflowBindingPolicy,
    pub remote: bool,
    pub mode: ResolutionMode,
    /// Compile context prefix for error messages (`Workflow task 'review'` etc.).
    pub context: Option<String>,
}

/// Re-export alias so callers do not need to depend on the teamwork crate type name in
/// signatures here (`TeamRoleConfig` lives in `crate::teamwork`).
pub type TeamRoleConfigBinding = crate::teamwork::TeamRoleConfig;

/// Resolves workflow actor bindings against a loaded local agent context and lazily
/// loaded persisted catalogs. One resolver instance is shared across all actors of a
/// validation or compilation pass.
pub struct BindingPolicyResolver {
    pub agent_ctx: AgentResolutionContext,
    pub project_default_agent_connection_id: Option<String>,
    pub project_config_options: BTreeMap<String, String>,
    pub global_default_agent: Option<AgentConnection>,
    catalogs: HashMap<String, Option<Vec<SessionConfigOption>>>,
}

impl BindingPolicyResolver {
    pub async fn load(
        db: &Db,
        project_id: Option<&str>,
        launch_selected_agent_connection_id: Option<&str>,
    ) -> Result<Self, String> {
        let project = match project_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
            None => None,
        };
        let project_default_agent_connection_id = project
            .as_ref()
            .and_then(|p| p.default_agent_connection_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let project_config_options = project
            .as_ref()
            .map(|p| config_options_from_json(&p.default_config_options))
            .unwrap_or_default();
        let agent_ctx = AgentResolutionContext::load(
            db,
            project_default_agent_connection_id.as_deref(),
            launch_selected_agent_connection_id,
        )
        .await?;
        let global_default_agent = resolve_global_default_agent(db).await.ok();
        Ok(Self {
            agent_ctx,
            project_default_agent_connection_id,
            project_config_options,
            global_default_agent,
            catalogs: HashMap::new(),
        })
    }

    pub fn global_default_agent_id(&self) -> Option<String> {
        self.global_default_agent.as_ref().map(|a| a.id.clone())
    }

    pub async fn catalog_for(
        &mut self,
        db: &Db,
        agent_id: &str,
    ) -> Option<Vec<SessionConfigOption>> {
        if let Some(cached) = self.catalogs.get(agent_id) {
            return cached.clone();
        }
        let loaded = service::load_agent_config_catalog_options(db, agent_id).await;
        self.catalogs.insert(agent_id.to_string(), loaded.clone());
        loaded
    }

    fn build_layers(&self, req: &ActorBindingInput<'_>) -> Vec<AgentBindingLayer> {
        build_binding_layers(&BindingLayerRequest {
            loop_spec: req.loop_spec,
            step: req.step,
            workflow_role: req.workflow_role,
            preset_role: req.preset_role,
            run_agent_connection_id: req.run_agent_connection_id,
            run_config_options: req.run_config_options,
            team_defaults: req.team_defaults,
            runtime_agent_connection_id: req.session_agent_connection_id,
            runtime_config_options: None,
            project_agent_connection_id: req.project_agent_connection_id,
            project_config_options: req.project_config_options,
            agent_default_config_options: None,
            global_default_agent_connection_id: req.global_default_agent_connection_id,
        })
    }

    /// Resolves one actor under the effective binding policy.
    pub async fn resolve_actor(&mut self, db: &Db, req: &ActorBindingInput<'_>) -> ActorResolution {
        if req.remote {
            let layers = self.build_layers(req);
            let declared =
                extract_remote_declared_binding(&layers, &self.agent_ctx.connections);
            return ActorResolution {
                report: remote_report_entry(req, &declared),
                outcome: ActorBindingOutcome::Remote(declared),
                binding_warnings: Vec::new(),
                issues: Vec::new(),
                failures: Vec::new(),
            };
        }
        let layers = self.build_layers(req);
        self.resolve_actor_local(db, req, layers).await
    }

    /// Resolves a `RemoteTaskSpec` declared binding on the worker host using the same
    /// layered agent/model semantics/policy as workflow compilation and validation.
    pub async fn resolve_remote_task_binding(
        &mut self,
        db: &Db,
        input: &RemoteTaskBindingInput<'_>,
    ) -> ActorResolution {
        let actor = {
            let trimmed = input.actor.trim();
            if trimmed.is_empty() {
                "remoteTask".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let global_default = self.global_default_agent_id();
        let project_agent = self.project_default_agent_connection_id.clone();
        let project_config_options = self.project_config_options.clone();
        let req = ActorBindingInput {
            actor,
            actor_path: "remoteTask".to_string(),
            step_path: None,
            role: "worker".to_string(),
            loop_spec: None,
            step: None,
            workflow_role: None,
            preset_role: None,
            run_agent_connection_id: None,
            run_config_options: None,
            team_defaults: None,
            session_agent_connection_id: None,
            project_agent_connection_id: project_agent.as_deref(),
            project_config_options: (!project_config_options.is_empty())
                .then_some(&project_config_options),
            global_default_agent_connection_id: global_default.as_deref(),
            policy: input.policy,
            remote: false,
            mode: ResolutionMode::Compile,
            context: Some("Remote worker task".to_string()),
        };
        let mut layers = self.build_layers(&req);
        if !input.layers.is_empty() {
            // Preserve the full declared chain (step -> role -> preset -> run -> team)
            // ahead of the worker's own project/global default layers. This is what
            // lets fallback skip one unresolved remote layer and walk the next one.
            let mut combined: Vec<AgentBindingLayer> = input
                .layers
                .iter()
                .map(DeclaredBindingLayer::to_agent_binding_layer)
                .collect();
            // Top-level mapping/default/model fields still participate in precedence:
            // below the declared chain, above worker project/global defaults.
            let top_layer = remote_task_top_level_layer(input, &combined);
            if !top_layer.is_empty() {
                combined.push(top_layer);
            }
            combined.append(&mut layers);
            layers = combined;
        } else {
            // Legacy RemoteTaskSpec without bindingLayers: one RemoteTaskSpec layer.
            let mut declared = AgentBindingLayer::new(BindingSource::RemoteTaskSpec);
            declared.agent_connection_id = input
                .agent_connection_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            declared.agent_kind = input
                .agent_kind
                .map(|s| normalize_agent_kind(s))
                .filter(|s| !s.is_empty());
            declared.agent_name = input
                .agent_name
                .map(crate::workflows::normalize_agent_name)
                .filter(|s| !s.is_empty());
            declared.model = input
                .model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            declared.config_options = input
                .config_options
                .iter()
                .filter_map(|(k, v)| {
                    let key = k.trim();
                    let value = v.trim();
                    (!key.is_empty() && !value.is_empty())
                        .then(|| (key.to_string(), value.to_string()))
                })
                .collect();
            layers.insert(0, declared);
        }
        self.resolve_actor_local(db, &req, layers).await
    }

    async fn resolve_actor_local(
        &mut self,
        db: &Db,
        req: &ActorBindingInput<'_>,
        mut layers: Vec<AgentBindingLayer>,
    ) -> ActorResolution {
        let policy = req.policy;

        // 1. Agent resolution: explicit declared layers first (strict fails at first
        //    declaring layer that does not resolve; fallback skips + records each).
        let mut skipped_agent_issues: Vec<ActorBindingIssue> = Vec::new();
        let mut resolved_agent: Option<(ResolvedAgentReference, BindingSource)> = None;
        for layer in &layers {
            if !is_explicit_agent_layer(&layer.source) || !layer.declares_agent_ref() {
                continue;
            }
            match resolve_agent_ref_for_layer(layer, &self.agent_ctx) {
                Ok(Some(resolved)) => {
                    resolved_agent = Some((resolved, layer.source.clone()));
                    break;
                }
                Ok(None) => {}
                Err(error) => {
                    let field = agent_decl_field(layer);
                    let path = agent_issue_path(&layer.source, req, field);
                    let reference = layer_agent_reference_label(layer);
                    if policy == WorkflowBindingPolicy::Fallback {
                        let code = error.code(policy).to_string();
                        let reason = error.reason();
                        skipped_agent_issues.push(ActorBindingIssue {
                            code,
                            path,
                            layer: layer.source.label(),
                            reference,
                            message: reason,
                            fallback_skip: true,
                        });
                        continue;
                    }
                    let failure = BindingFailure {
                        code: error.code(policy).to_string(),
                        path,
                        actor: req.actor.clone(),
                        layer: layer.source.label(),
                        reference,
                        message: with_context(req, &error.reason()),
                    };
                    return failed_resolution(req, failure, skipped_agent_issues);
                }
            }
        }

        // 2. Runtime/default chain: session agent -> project default -> global default.
        //    Stale runtime defaults are not workflow declarations, so they fall through
        //    silently instead of failing strict resolution.
        if resolved_agent.is_none() {
            for layer in &layers {
                if !matches!(
                    layer.source,
                    BindingSource::RuntimeDefaults
                        | BindingSource::ProjectDefaults
                        | BindingSource::GlobalDefault
                ) {
                    continue;
                }
                if layer.agent_connection_id.is_none() {
                    continue;
                }
                if let Ok(Some(resolved)) = resolve_agent_ref_for_layer(layer, &self.agent_ctx) {
                    resolved_agent = Some((resolved, layer.source.clone()));
                    break;
                }
            }
        }

        let Some((resolved, agent_source)) = resolved_agent else {
            return self.unresolved_no_agent(req, skipped_agent_issues);
        };

        // 3. Append the winning agent's connection defaults layer (config options only).
        let agent_defaults = config_options_from_json(&resolved.agent.default_config_options);
        if !agent_defaults.is_empty() {
            let defaults_layer = AgentBindingLayer::from_agent_defaults(&agent_defaults);
            if let Some(pos) = layers
                .iter()
                .position(|l| matches!(l.source, BindingSource::GlobalDefault))
            {
                layers.insert(pos, defaults_layer);
            } else {
                layers.push(defaults_layer);
            }
        }
        let declared = extract_declared_binding(&layers);

        // 4. Load the winning agent's persisted catalog (lazy, cached per pass).
        let catalog = self.catalog_for(db, &resolved.agent.id).await;
        let catalog_model_option = catalog
            .as_deref()
            .and_then(|options| options.iter().find(|opt| service::is_model_config_option(opt)));
        let model_option_id = catalog_model_option
            .map(|opt| opt.id.clone())
            .unwrap_or_else(|| DEFAULT_MODEL_OPTION_ID.to_string());

        let agent_label = agent_label(&resolved.agent);

        // 5. Config option resolution against the winning agent's catalog. Every
        //    non-model option from every layer is alias-normalized to the advertised
        //    option id and value-canonicalized. Unsupported/invalid options are skipped
        //    with a `CONFIG_OPTION_SKIPPED` warning under fallback, or fail binding with
        //    `CONFIG_OPTION_UNSUPPORTED` under strict with actionable diagnostics.
        let mut config_options: BTreeMap<String, String> = BTreeMap::new();
        let mut declared_config_option_ids: BTreeSet<String> = BTreeSet::new();
        let mut config_option_issues: Vec<ActorBindingIssue> = Vec::new();
        if let Some(catalog_options) = catalog.as_deref() {
            let advertised =
                format_catalog_config_options_diagnostic(catalog_options);
            for layer in &layers {
                let layer_label = layer.source.label();
                for (k, v) in &layer.config_options {
                    let key = k.trim();
                    let value = v.trim();
                    if key.is_empty()
                        || value.is_empty()
                        || is_model_option_key(key, &model_option_id)
                    {
                        continue;
                    }
                    let path = config_option_issue_path(&layer.source, key, req);
                    let reference = format!("{}={}", key, value);
                    let Some(option) = find_catalog_config_option(catalog_options, key) else {
                        let reason = format!(
                            "config option '{}' is not supported by agent {}. Advertised config options: {}",
                            key, agent_label, advertised
                        );
                        if policy == WorkflowBindingPolicy::Fallback {
                            config_option_issues.push(ActorBindingIssue {
                                code: CODE_CONFIG_OPTION_SKIPPED.to_string(),
                                path,
                                layer: layer_label.clone(),
                                reference,
                                message: format!(
                                    "{} (skipping this option under bindingPolicy: fallback; tasks will use the agent default)",
                                    reason
                                ),
                                fallback_skip: true,
                            });
                            continue;
                        }
                        let failure = BindingFailure {
                            code: CODE_CONFIG_OPTION_UNSUPPORTED.to_string(),
                            path,
                            actor: req.actor.clone(),
                            layer: layer_label,
                            reference,
                            message: with_context(
                                req,
                                &format!(
                                    "{}; remove this option or set an advertised option id",
                                    reason
                                ),
                            ),
                        };
                        return failed_resolution(req, failure, skipped_agent_issues);
                    };
                    if service::is_model_config_option(option) {
                        continue;
                    }
                    if config_options.contains_key(&option.id) {
                        // A higher-precedence layer already resolved this option id
                        // (including via a different alias).
                        continue;
                    }
                    match service::match_config_option_value(option, value) {
                        Ok(canonical) => {
                            config_options.insert(option.id.clone(), canonical);
                            if !layer.implicit_model {
                                declared_config_option_ids.insert(option.id.clone());
                            }
                        }
                        Err(err) => {
                            let reason = format!(
                                "config option '{}' for agent {} is invalid: {}",
                                key,
                                agent_label,
                                err.message()
                            );
                            if policy == WorkflowBindingPolicy::Fallback {
                                config_option_issues.push(ActorBindingIssue {
                                    code: CODE_CONFIG_OPTION_SKIPPED.to_string(),
                                    path,
                                    layer: layer_label.clone(),
                                    reference,
                                    message: format!(
                                        "{} (skipping this option under bindingPolicy: fallback; tasks will use the agent default)",
                                        reason
                                    ),
                                    fallback_skip: true,
                                });
                                continue;
                            }
                            let failure = BindingFailure {
                                code: CODE_CONFIG_OPTION_UNSUPPORTED.to_string(),
                                path,
                                actor: req.actor.clone(),
                                layer: layer_label,
                                reference,
                                message: with_context(req, &reason),
                            };
                            return failed_resolution(req, failure, skipped_agent_issues);
                        }
                    }
                }
            }
        } else {
            // Catalog unavailable: preserve legacy pass-through (model strict/fail or
            // fallback/model-unverified behavior is unchanged).
            for layer in layers.iter().rev() {
                for (k, v) in &layer.config_options {
                    let key = k.trim();
                    let value = v.trim();
                    if key.is_empty()
                        || value.is_empty()
                        || is_model_option_key(key, &model_option_id)
                    {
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

        // 6. Model resolution: per-field walk of explicit model-declaring layers against
        //    the winning agent's catalog. Fallback drops a bad layer and walks lower ones.
        let mut issues = skipped_agent_issues;
        issues.extend(config_option_issues);
        let mut model_status = ModelStatus::Default;
        let mut model_source: Option<BindingSource> = None;
        let mut model_source_config_key: Option<String> = None;
        let mut explicit_model: Option<String> = None;

        for layer in &layers {
            if layer.implicit_model {
                continue;
            }
            let Some((raw, key)) = layer_explicit_model(layer, &model_option_id) else {
                continue;
            };
            let path = model_issue_path(&layer.source, key.as_deref(), req);
            let layer_label = layer.source.label();

            let Some(option) = catalog_model_option else {
                if catalog.is_none() {
                    // Catalog unavailable: strict blocks; fallback passes raw unverified.
                    if policy == WorkflowBindingPolicy::Fallback {
                        let reason = format!(
                            "agent {} has no cached model catalog yet; model '{}' was passed through unverified",
                            agent_label, raw
                        );
                        let issue = ActorBindingIssue {
                            code: CODE_MODEL_UNVERIFIED.to_string(),
                            path,
                            layer: layer_label,
                            reference: raw.clone(),
                            message: reason,
                            fallback_skip: false,
                        };
                        issues.push(issue);
                        model_status = ModelStatus::CatalogUnavailable { raw: raw.clone() };
                        model_source = Some(layer.source.clone());
                        model_source_config_key = key.clone();
                        explicit_model = Some(raw.clone());
                        let output_key = key
                            .clone()
                            .filter(|k| !k.trim().is_empty())
                            .unwrap_or_else(|| model_option_id.clone());
                        config_options.insert(output_key, raw);
                    } else {
                        let reason = format!(
                            "agent {} has no cached model catalog yet; model '{}' cannot be validated. Probe/open the agent once or set bindingPolicy: fallback to pass it through unverified",
                            agent_label, raw
                        );
                        let failure = BindingFailure {
                            code: "AGENT_CATALOG_UNAVAILABLE".to_string(),
                            path,
                            actor: req.actor.clone(),
                            layer: layer_label,
                            reference: raw,
                            message: with_context(req, &reason),
                        };
                        return failed_resolution(req, failure, issues);
                    }
                    break;
                }
                // Catalog known but exposes no model option.
                let status = ModelStatus::OptionUnavailable { raw: raw.clone() };
                let reason = format!(
                    "agent {} does not expose a model configuration option; remove model '{}'",
                    agent_label, raw
                );
                if policy == WorkflowBindingPolicy::Fallback {
                    let code = status
                        .fallback_warning_code()
                        .unwrap_or(CODE_MODEL_FALLBACK)
                        .to_string();
                    issues.push(ActorBindingIssue {
                        code,
                        path,
                        layer: layer_label,
                        reference: raw.clone(),
                        message: format!(
                            "{} (skipping this model layer under bindingPolicy: fallback)",
                            reason
                        ),
                        fallback_skip: true,
                    });
                    continue;
                }
                let failure = BindingFailure {
                    code: status
                        .strict_error_code()
                        .unwrap_or("MODEL_OPTION_UNAVAILABLE")
                        .to_string(),
                    path,
                    actor: req.actor.clone(),
                    layer: layer_label,
                    reference: raw,
                    message: with_context(req, &reason),
                };
                return failed_resolution(req, failure, issues);
            };

            match service::match_config_option_value(option, &raw) {
                Ok(canonical) => {
                    model_status = ModelStatus::Canonical {
                        value: canonical.clone(),
                    };
                    model_source = Some(layer.source.clone());
                    model_source_config_key = key.clone();
                    explicit_model = Some(raw);
                    config_options.insert(model_option_id.clone(), canonical);
                    break;
                }
                Err(ConfigOptionValueMatchError::Ambiguous {
                    matching_values, ..
                }) => {
                    let status = ModelStatus::Ambiguous {
                        raw: raw.clone(),
                        matching_values: matching_values.clone(),
                    };
                    let reason = format!(
                        "model '{}' is ambiguous on agent {}; matches multiple catalog values ({}). Use the canonical value instead",
                        raw,
                        agent_label,
                        matching_values.join(", ")
                    );
                    if policy == WorkflowBindingPolicy::Fallback {
                        let code = status
                            .fallback_warning_code()
                            .unwrap_or(CODE_MODEL_FALLBACK)
                            .to_string();
                        issues.push(ActorBindingIssue {
                            code,
                            path,
                            layer: layer_label,
                            reference: raw,
                            message: format!(
                                "{} (skipping this model layer under bindingPolicy: fallback)",
                                reason
                            ),
                            fallback_skip: true,
                        });
                        continue;
                    }
                    let failure = BindingFailure {
                        code: status
                            .strict_error_code()
                            .unwrap_or("AMBIGUOUS_MODEL")
                            .to_string(),
                        path,
                        actor: req.actor.clone(),
                        layer: layer_label,
                        reference: raw,
                        message: with_context(req, &reason),
                    };
                    return failed_resolution(req, failure, issues);
                }
                Err(ConfigOptionValueMatchError::Unknown { valid_values, .. }) => {
                    let status = ModelStatus::Unknown {
                        raw: raw.clone(),
                        valid_values: valid_values.clone(),
                    };
                    let valid = format_valid_models_diagnostic(&valid_values);
                    let reason = format!(
                        "model '{}' is not available on agent {}. Valid models: {}",
                        raw, agent_label, valid
                    );
                    if policy == WorkflowBindingPolicy::Fallback {
                        let code = status
                            .fallback_warning_code()
                            .unwrap_or(CODE_MODEL_FALLBACK)
                            .to_string();
                        issues.push(ActorBindingIssue {
                            code,
                            path,
                            layer: layer_label,
                            reference: raw,
                            message: format!(
                                "{} (skipping this model layer under bindingPolicy: fallback)",
                                reason
                            ),
                            fallback_skip: true,
                        });
                        continue;
                    }
                    let failure = BindingFailure {
                        code: status.strict_error_code().unwrap_or("UNKNOWN_MODEL").to_string(),
                        path,
                        actor: req.actor.clone(),
                        layer: layer_label,
                        reference: raw,
                        message: with_context(req, &reason),
                    };
                    return failed_resolution(req, failure, issues);
                }
                Err(ConfigOptionValueMatchError::Empty { .. }) => {
                    let valid_values: Vec<String> = option
                        .options
                        .iter()
                        .map(|choice| choice.value.clone())
                        .collect();
                    let status = ModelStatus::Unknown {
                        raw: raw.clone(),
                        valid_values: valid_values.clone(),
                    };
                    let valid = format_valid_models_diagnostic(&valid_values);
                    let reason = format!(
                        "model '{}' is not available on agent {}. Valid models: {}",
                        raw, agent_label, valid
                    );
                    if policy == WorkflowBindingPolicy::Fallback {
                        let code = status
                            .fallback_warning_code()
                            .unwrap_or(CODE_MODEL_FALLBACK)
                            .to_string();
                        issues.push(ActorBindingIssue {
                            code,
                            path,
                            layer: layer_label,
                            reference: raw,
                            message: format!(
                                "{} (skipping this model layer under bindingPolicy: fallback)",
                                reason
                            ),
                            fallback_skip: true,
                        });
                        continue;
                    }
                    let failure = BindingFailure {
                        code: status.strict_error_code().unwrap_or("UNKNOWN_MODEL").to_string(),
                        path,
                        actor: req.actor.clone(),
                        layer: layer_label,
                        reference: raw,
                        message: with_context(req, &reason),
                    };
                    return failed_resolution(req, failure, issues);
                }
            }
        }

        let binding_warnings: Vec<BindingWarning> =
            issues.iter().map(ActorBindingIssue::to_warning).collect();
        let effective_ref_kind = if matches!(
            agent_source,
            BindingSource::RuntimeDefaults
                | BindingSource::ProjectDefaults
                | BindingSource::GlobalDefault
        ) {
            AgentRefKind::Default
        } else {
            resolved.ref_kind
        };
        let pinned = resolved.pinned
            && !matches!(
                agent_source,
                BindingSource::RuntimeDefaults
                    | BindingSource::ProjectDefaults
                    | BindingSource::GlobalDefault
            );
        let agent_report = AgentBindingReport {
            ref_kind: effective_ref_kind.as_str().to_string(),
            reference: if effective_ref_kind == AgentRefKind::Default {
                resolved.agent.id.clone()
            } else {
                resolved.reference.clone()
            },
            resolved_id: Some(resolved.agent.id.clone()),
            resolved_name: Some(resolved.agent.name.trim().to_string()),
            resolved_kind: resolved
                .agent
                .agent_kind
                .as_deref()
                .map(normalize_agent_kind)
                .filter(|k| !k.is_empty()),
            source: agent_source.label(),
            pinned,
            status: "resolved".to_string(),
        };
        let model_report = ModelBindingReport::from_status(
            explicit_model.as_deref(),
            &model_status,
            model_source.as_ref(),
            catalog.as_deref(),
        );
        let report = BindingReportEntry {
            actor: req.actor.clone(),
            role: Some(req.role.clone()),
            agent: agent_report,
            model: model_report,
            warnings: binding_warnings.clone(),
        };

        let resolved_binding = LocalResolvedActorBinding {
            binding: ResolvedAgentBinding {
                agent_connection_id: Some(resolved.agent.id.clone()),
                agent_kind: declared.agent_kind.clone(),
                agent_name: declared.agent_name.clone(),
                agent_source: Some(agent_source),
                explicit_model,
                model_source,
                model_source_config_key,
                model_option_id,
                model_status,
                config_options,
                declared_config_option_ids,
            },
            agent: resolved.agent,
            declared,
        };

        ActorResolution {
            outcome: ActorBindingOutcome::Resolved(resolved_binding),
            report,
            binding_warnings,
            issues,
            failures: Vec::new(),
        }
    }

    fn unresolved_no_agent(
        &self,
        req: &ActorBindingInput<'_>,
        mut issues: Vec<ActorBindingIssue>,
    ) -> ActorResolution {
        if req.mode == ResolutionMode::Compile {
            let reason = "no local agent connections exist on this machine; add an ACP agent in Settings or configure a default agent"
                .to_string();
            let failure = BindingFailure {
                code: CODE_NO_LOCAL_AGENT.to_string(),
                path: req.actor_path.clone(),
                actor: req.actor.clone(),
                layer: "globalDefault".to_string(),
                reference: String::new(),
                message: with_context(req, &reason),
            };
            return failed_resolution(req, failure, issues);
        }

        // Validation mode: the workflow can still be saved/shared on a machine with no
        // agents; surface a warning (plus UNRESOLVED_DEFAULT_AGENT when a model was
        // declared) instead of a hard error.
        if self.agent_ctx.connections.is_empty() {
            issues.push(ActorBindingIssue {
                code: CODE_NO_LOCAL_AGENT.to_string(),
                path: req.actor_path.clone(),
                layer: "runtimeDefaults".to_string(),
                reference: String::new(),
                message: "No local agent connections exist on this machine; this actor cannot resolve an agent until one is added in Settings → ACP Agents".to_string(),
                fallback_skip: false,
            });
        }
        for layer in self.build_layers(req) {
            if layer.implicit_model {
                continue;
            }
            let Some((raw, key)) = layer_explicit_model(&layer, DEFAULT_MODEL_OPTION_ID) else {
                continue;
            };
            issues.push(ActorBindingIssue {
                code: "UNRESOLVED_DEFAULT_AGENT".to_string(),
                path: model_issue_path(&layer.source, key.as_deref(), req),
                layer: layer.source.label(),
                reference: raw.clone(),
                message: format!(
                    "Cannot validate model '{}' because no agent connection could be resolved from the workflow, team preset, project default, or runtime defaults; runtime defaults will apply",
                    raw
                ),
                fallback_skip: false,
            });
            break;
        }
        let report = BindingReportEntry {
            actor: req.actor.clone(),
            role: Some(req.role.clone()),
            agent: AgentBindingReport {
                ref_kind: "default".to_string(),
                reference: String::new(),
                resolved_id: None,
                resolved_name: None,
                resolved_kind: None,
                source: "none".to_string(),
                pinned: false,
                status: "unresolved".to_string(),
            },
            model: ModelBindingReport {
                reference: None,
                resolved_value: None,
                display_name: None,
                source: None,
                status: "default".to_string(),
            },
            warnings: issues.iter().map(ActorBindingIssue::to_warning).collect(),
        };
        let binding_warnings = issues.iter().map(ActorBindingIssue::to_warning).collect();
        ActorResolution {
            outcome: ActorBindingOutcome::Unresolved,
            report,
            binding_warnings,
            issues,
            failures: Vec::new(),
        }
    }
}

fn is_explicit_agent_layer(source: &BindingSource) -> bool {
    !matches!(
        source,
        BindingSource::RuntimeDefaults
            | BindingSource::ProjectDefaults
            | BindingSource::AgentDefault
            | BindingSource::GlobalDefault
    )
}

fn with_context(req: &ActorBindingInput<'_>, reason: &str) -> String {
    match req.context.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ctx) => format!("{}: {}", ctx, reason),
        None => reason.to_string(),
    }
}

pub fn agent_label(agent: &AgentConnection) -> String {
    format!("{} ({})", agent.name.trim(), agent.id)
}

fn is_model_option_key(key: &str, model_option_id: &str) -> bool {
    let key = key.trim();
    key == model_option_id
        || matches!(
            service::normalized_config_key(key).as_str(),
            "model" | "devinversion"
        )
}

fn layer_explicit_model(
    layer: &AgentBindingLayer,
    model_option_id: &str,
) -> Option<(String, Option<String>)> {
    if let Some(model) = layer
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some((model.to_string(), None));
    }
    if let Some((k, v)) = layer
        .config_options
        .iter()
        .find(|(k, v)| k.trim() == model_option_id && !v.trim().is_empty())
    {
        return Some((v.trim().to_string(), Some(k.trim().to_string())));
    }
    for normalized in ["model", "devinversion"] {
        if let Some((k, v)) = layer.config_options.iter().find(|(k, v)| {
            service::normalized_config_key(k.trim()) == normalized && !v.trim().is_empty()
        }) {
            return Some((v.trim().to_string(), Some(k.trim().to_string())));
        }
    }
    None
}

fn layer_agent_reference_label(layer: &AgentBindingLayer) -> String {
    if let Some(id) = layer
        .agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return id.to_string();
    }
    if let Some(kind) = layer
        .agent_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return match layer
            .agent_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(name) => format!("{}/{}", kind, name),
            None => kind.to_string(),
        };
    }
    layer
        .agent_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string()
}

fn agent_decl_field(layer: &AgentBindingLayer) -> &'static str {
    if layer.agent_connection_id.is_some() {
        "agentConnectionId"
    } else if layer.agent_kind.is_some() {
        "agentKind"
    } else {
        "agentName"
    }
}

fn join_path(base: &str, suffix: &str) -> String {
    if base.is_empty() {
        suffix.to_string()
    } else {
        format!("{}.{}", base, suffix)
    }
}

fn agent_issue_path(source: &BindingSource, req: &ActorBindingInput<'_>, field: &str) -> String {
    match source {
        BindingSource::LoopSpec => join_path(&req.actor_path, field),
        BindingSource::Step => {
            let base = req.step_path.as_deref().unwrap_or(req.actor_path.as_str());
            join_path(base, field)
        }
        BindingSource::WorkflowRole(role_key) => format!("roles.{}.{}", role_key, field),
        BindingSource::PresetRole(_) => "team.preset".to_string(),
        BindingSource::RunDefaults => format!("runDefaults.{}", field),
        BindingSource::TeamDefaults => match field {
            "agentConnectionId" => "team.defaultAgentConnectionId".to_string(),
            "agentKind" => "team.defaultAgentKind".to_string(),
            "agentName" => "team.defaultAgentName".to_string(),
            other => format!("team.{}", other),
        },
        _ => join_path(&req.actor_path, field),
    }
}

fn model_issue_path(
    source: &BindingSource,
    from_config_key: Option<&str>,
    req: &ActorBindingInput<'_>,
) -> String {
    let suffix = match from_config_key {
        Some(key) => format!("configOptions.{}", key),
        None => "model".to_string(),
    };
    match source {
        BindingSource::LoopSpec => join_path(&req.actor_path, &suffix),
        BindingSource::Step => {
            let base = req.step_path.as_deref().unwrap_or(req.actor_path.as_str());
            join_path(base, &suffix)
        }
        BindingSource::WorkflowRole(role_key) => format!("roles.{}.{}", role_key, suffix),
        BindingSource::PresetRole(_) => "team.preset".to_string(),
        BindingSource::RunDefaults => format!("runDefaults.{}", suffix),
        BindingSource::TeamDefaults => "team.defaultModel".to_string(),
        _ => join_path(&req.actor_path, &suffix),
    }
}

fn config_option_issue_path(
    source: &BindingSource,
    key: &str,
    req: &ActorBindingInput<'_>,
) -> String {
    let suffix = format!("configOptions.{}", key);
    match source {
        BindingSource::LoopSpec => join_path(&req.actor_path, &suffix),
        BindingSource::Step => {
            let base = req.step_path.as_deref().unwrap_or(req.actor_path.as_str());
            join_path(base, &suffix)
        }
        BindingSource::WorkflowRole(role_key) => format!("roles.{}.{}", role_key, suffix),
        BindingSource::PresetRole(role_key) => {
            format!("team.preset.roles.{}.{}", role_key, suffix)
        }
        BindingSource::RunDefaults => format!("runDefaults.{}", suffix),
        BindingSource::AgentDefault => format!("agentDefaults.{}", suffix),
        BindingSource::ProjectDefaults => format!("projectDefaults.{}", suffix),
        BindingSource::RuntimeDefaults => format!("runtimeDefaults.{}", suffix),
        _ => join_path(&req.actor_path, &suffix),
    }
}

/// Extracts declared (non-resolved) agent/model/config fields from explicit layers,
/// highest precedence first. Implicit runtime/project/agent/global defaults are excluded.
/// Delegates the per-field precedence to the shared pure layer resolver
/// (`bindings::resolve_binding_layers`) so declared extraction and local/worker
/// resolution cannot drift.
pub fn extract_declared_binding(layers: &[AgentBindingLayer]) -> DeclaredAgentBinding {
    let explicit: Vec<AgentBindingLayer> = layers
        .iter()
        .filter(|layer| !layer.implicit_model && is_explicit_agent_layer(&layer.source))
        .cloned()
        .collect();
    if explicit.is_empty() {
        return DeclaredAgentBinding::default();
    }
    let resolved = super::bindings::resolve_binding_layers(&explicit, None);
    let model_option_id = resolved.model_option_id.clone();
    let config_options = resolved
        .config_options
        .into_iter()
        .filter(|(key, _)| !is_model_option_key(key, &model_option_id))
        .collect();
    DeclaredAgentBinding {
        agent_connection_id: resolved.agent_connection_id,
        agent_kind: resolved
            .agent_kind
            .as_deref()
            .map(normalize_agent_kind)
            .filter(|k| !k.is_empty()),
        agent_name: resolved.agent_name,
        model: resolved.explicit_model,
        model_config_key: resolved.model_source_config_key,
        config_options,
        agent_source: resolved.agent_source,
        model_source: resolved.model_source,
        remote_layers: Vec::new(),
    }
}

fn remote_report_entry(
    req: &ActorBindingInput<'_>,
    declared: &DeclaredAgentBinding,
) -> BindingReportEntry {
    let (ref_kind, reference) = if let Some(id) = declared.agent_connection_id.as_deref() {
        (AgentRefKind::Id, id.to_string())
    } else if let Some(kind) = declared.agent_kind.as_deref() {
        let kind = normalize_agent_kind(kind);
        let reference = match declared.agent_name.as_deref() {
            Some(name) => format!("{}/{}", kind, name.trim().to_ascii_lowercase()),
            None => kind.clone(),
        };
        (AgentRefKind::Kind, reference)
    } else if let Some(name) = declared.agent_name.as_deref() {
        (AgentRefKind::Name, name.to_string())
    } else {
        (AgentRefKind::Default, String::new())
    };
    let agent_source = declared
        .agent_source
        .as_ref()
        .map(BindingSource::label)
        .unwrap_or_else(|| "none".to_string());
    let agent = AgentBindingReport {
        ref_kind: ref_kind.as_str().to_string(),
        reference,
        resolved_id: None,
        resolved_name: None,
        resolved_kind: None,
        source: agent_source,
        pinned: ref_kind == AgentRefKind::Id,
        status: "remote".to_string(),
    };
    let model = ModelBindingReport {
        reference: declared.model.clone(),
        resolved_value: None,
        display_name: None,
        source: declared.model_source.as_ref().map(BindingSource::label),
        status: if declared.model.is_some() {
            "remote".to_string()
        } else {
            "default".to_string()
        },
    };
    BindingReportEntry {
        actor: req.actor.clone(),
        role: Some(req.role.clone()),
        agent,
        model,
        warnings: Vec::new(),
    }
}

fn failed_resolution(
    req: &ActorBindingInput<'_>,
    failure: BindingFailure,
    issues: Vec<ActorBindingIssue>,
) -> ActorResolution {
    let report = BindingReportEntry {
        actor: req.actor.clone(),
        role: Some(req.role.clone()),
        agent: AgentBindingReport::from_unresolved(
            AgentRefKind::Default,
            "",
            &BindingSource::Step,
            "unresolved",
        ),
        model: ModelBindingReport {
            reference: None,
            resolved_value: None,
            display_name: None,
            source: None,
            status: "unresolved".to_string(),
        },
        warnings: issues.iter().map(ActorBindingIssue::to_warning).collect(),
    };
    let binding_warnings = issues.iter().map(ActorBindingIssue::to_warning).collect();
    ActorResolution {
        outcome: ActorBindingOutcome::Unresolved,
        report,
        binding_warnings,
        issues,
        failures: vec![failure],
    }
}
