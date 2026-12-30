use std::collections::BTreeMap;

use crate::acp::protocol::SessionConfigOption;
use crate::service;
use crate::teamwork::TeamRoleConfig;

use super::schema::{LoopAgentSpec, WorkflowRoleBinding, WorkflowStep, WorkflowTeamDefaults};

pub const DEFAULT_IMPLEMENTER_ROLE: &str = "implementer";
pub const DEFAULT_REVIEWER_ROLE: &str = "reviewer";
pub const DEFAULT_MODEL_OPTION_ID: &str = "model";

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
    AgentDefault,
}

/// One layer's contribution to agent/model/config-option resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentBindingLayer {
    pub source: BindingSource,
    pub agent_connection_id: Option<String>,
    pub model: Option<String>,
    pub config_options: BTreeMap<String, String>,
    /// Runtime / agent-default layers supply implicit model fallbacks, never an explicit
    /// workflow/launch model override. Their model keys never enter `config_options`.
    pub implicit_model: bool,
}

impl AgentBindingLayer {
    pub fn new(source: BindingSource) -> Self {
        Self {
            source,
            agent_connection_id: None,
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

    pub fn from_step(step: &WorkflowStep) -> Self {
        let mut layer = Self::new(BindingSource::Step);
        layer.agent_connection_id =
            clean_opt(step.agent_connection_id.as_deref()).map(str::to_string);
        layer.model = clean_opt(step.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&step.config_options);
        layer
    }

    pub fn from_loop_spec(spec: &LoopAgentSpec, source: BindingSource) -> Self {
        let mut layer = Self::new(source);
        layer.agent_connection_id =
            clean_opt(spec.agent_connection_id.as_deref()).map(str::to_string);
        layer.model = clean_opt(spec.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&spec.config_options);
        layer
    }

    pub fn from_workflow_role(role_key: &str, binding: &WorkflowRoleBinding) -> Self {
        let mut layer = Self::new(BindingSource::WorkflowRole(role_key.to_string()));
        layer.agent_connection_id =
            clean_opt(binding.agent_connection_id.as_deref()).map(str::to_string);
        layer.model = clean_opt(binding.model.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&binding.config_options);
        layer
    }

    pub fn from_preset_role(role: &TeamRoleConfig) -> Self {
        let mut layer = Self::new(BindingSource::PresetRole(role.role.clone()));
        layer.agent_connection_id =
            clean_opt(role.agent_connection_id.as_deref()).map(str::to_string);
        layer.config_options = Self::normalized_options(&role.config_options);
        layer
    }

    pub fn from_run_defaults(
        agent_connection_id: Option<&str>,
        config_options: Option<&BTreeMap<String, String>>,
    ) -> Self {
        let mut layer = Self::new(BindingSource::RunDefaults);
        layer.agent_connection_id = clean_opt(agent_connection_id).map(str::to_string);
        if let Some(opts) = config_options {
            layer.config_options = Self::normalized_options(opts);
        }
        layer
    }

    pub fn from_team_defaults(team: Option<&WorkflowTeamDefaults>) -> Self {
        let mut layer = Self::new(BindingSource::TeamDefaults);
        if let Some(team) = team {
            layer.agent_connection_id =
                clean_opt(team.default_agent_connection_id.as_deref()).map(str::to_string);
            layer.model = clean_opt(team.default_model.as_deref()).map(str::to_string);
        }
        layer
    }

    pub fn from_runtime_defaults(
        agent_connection_id: Option<&str>,
        config_options: Option<&BTreeMap<String, String>>,
    ) -> Self {
        let mut layer = Self::new(BindingSource::RuntimeDefaults);
        layer.implicit_model = true;
        layer.agent_connection_id = clean_opt(agent_connection_id).map(str::to_string);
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

    pub fn is_empty(&self) -> bool {
        self.agent_connection_id.is_none() && self.model.is_none() && self.config_options.is_empty()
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
    pub agent_default_config_options: Option<&'a BTreeMap<String, String>>,
}

/// Builds the precedence layers, highest first:
/// loop spec > parent step > workflow roles[role] > preset role > run launch defaults
/// > workflow team defaults > runtime session/project defaults > agent connection defaults.
pub fn build_binding_layers(req: &BindingLayerRequest<'_>) -> Vec<AgentBindingLayer> {
    let mut layers = Vec::with_capacity(8);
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
    if let Some(defaults) = req.agent_default_config_options {
        layers.push(AgentBindingLayer::from_agent_defaults(defaults));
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
    /// Explicit model was declared but the known catalog exposes no model option.
    OptionUnavailable { raw: String },
}

/// Resolved agent + model + config options for one agent-involving step / loop actor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAgentBinding {
    pub agent_connection_id: Option<String>,
    pub agent_source: Option<BindingSource>,
    pub explicit_model: Option<String>,
    pub model_source: Option<BindingSource>,
    pub model_source_config_key: Option<String>,
    pub model_option_id: String,
    pub model_status: ModelStatus,
    /// Merged config options (low → high) with the winning model emitted under
    /// `model_option_id` when an explicit model exists. Omitted when `Default`.
    pub config_options: BTreeMap<String, String>,
}

impl ResolvedAgentBinding {
    /// Effective model value to persist/dispatch, if any explicit model exists.
    pub fn resolved_model(&self) -> Option<&str> {
        match &self.model_status {
            ModelStatus::Default => None,
            ModelStatus::Canonical { value } => Some(value.as_str()),
            ModelStatus::CatalogUnavailable { raw }
            | ModelStatus::Unknown { raw, .. }
            | ModelStatus::OptionUnavailable { raw } => Some(raw.as_str()),
        }
    }
}

fn is_model_option_key(key: &str, model_option_id: &str) -> bool {
    let key = key.trim();
    key == model_option_id || service::normalized_config_key(key) == "model"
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
    config_options
        .iter()
        .find(|(k, v)| service::normalized_config_key(k.trim()) == "model" && !v.trim().is_empty())
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
}

/// Resolves the shared precedence contract for the highest-to-lowest layer list.
///
/// - Per-field precedence: agent and model are resolved independently across layers.
/// - Within one layer, first-class `model` wins over legacy `configOptions.model`.
/// - Config options merge low → high; legacy model keys are extracted and re-emitted
///   under the catalog's model option id (detected via `service::is_model_config_option`,
///   defaulting to `model` when no catalog is available).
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
    let mut agent_source = None;
    for layer in layers_high_to_low {
        if let Some(agent) = clean_opt(layer.agent_connection_id.as_deref()) {
            agent_connection_id = Some(agent.to_string());
            agent_source = Some(layer.source.clone());
            break;
        }
    }

    let mut config_options: BTreeMap<String, String> = BTreeMap::new();
    let mut explicit_model: Option<String> = None;
    let mut model_source: Option<BindingSource> = None;
    let mut model_source_config_key: Option<String> = None;

    for layer in layers_high_to_low.iter().rev() {
        for (k, v) in &layer.config_options {
            let key = k.trim();
            let value = v.trim();
            if key.is_empty() || value.is_empty() || is_model_option_key(key, &model_option_id) {
                continue;
            }
            config_options.insert(key.to_string(), value.to_string());
        }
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
                config_options.insert(model_option_id.clone(), raw.clone());
            }
            Some(model_option) => {
                let canonical = catalog.and_then(|options| {
                    service::catalog_config_option_value(options, &model_option_id, raw)
                });
                match canonical {
                    Some(canonical) => {
                        model_status = ModelStatus::Canonical {
                            value: canonical.clone(),
                        };
                        config_options.insert(model_option_id.clone(), canonical);
                    }
                    None => {
                        let valid_values = model_option
                            .options
                            .iter()
                            .map(|choice| choice.value.clone())
                            .collect::<Vec<_>>();
                        model_status = ModelStatus::Unknown {
                            raw: raw.clone(),
                            valid_values,
                        };
                        config_options.insert(model_option_id.clone(), raw.clone());
                    }
                }
            }
        }
    }

    ResolvedAgentBinding {
        agent_connection_id,
        agent_source,
        explicit_model,
        model_source,
        model_source_config_key,
        model_option_id,
        model_status,
        config_options,
    }
}

/// Resolves the same highest-to-lowest precedence for a remote-targeted actor.
///
/// Remote worker agent ids and model catalogs belong to the remote peer, not the
/// local database, so this path performs no local lookup, catalog validation, or
/// canonicalization: winning references and legacy model values pass through
/// unchanged. A first-class `model` is emitted under `"model"` (the only option id
/// knowable without a catalog); legacy keys such as `devinVersion` stay untouched
/// when they are not normalized-model keys.
///
/// Local runtime/session/project and agent-connection default layers are ignored:
/// a remote worker must resolve its own mapped agent/worker defaults when no
/// workflow, preset, run, or team layer names an agent, never inherit the local
/// session's agent id.
pub fn resolve_opaque_binding_layers(
    layers_high_to_low: &[AgentBindingLayer],
) -> ResolvedAgentBinding {
    let has_remote_layer = |layer: &&AgentBindingLayer| {
        !matches!(
            layer.source,
            BindingSource::RuntimeDefaults | BindingSource::AgentDefault
        )
    };

    let mut agent_connection_id = None;
    let mut agent_source = None;
    for layer in layers_high_to_low.iter().filter(has_remote_layer) {
        if let Some(agent) = clean_opt(layer.agent_connection_id.as_deref()) {
            agent_connection_id = Some(agent.to_string());
            agent_source = Some(layer.source.clone());
            break;
        }
    }

    let mut config_options: BTreeMap<String, String> = BTreeMap::new();
    let mut explicit_model: Option<String> = None;
    let mut model_source: Option<BindingSource> = None;
    let mut model_source_config_key: Option<String> = None;

    for layer in layers_high_to_low.iter().rev().filter(has_remote_layer) {
        for (k, v) in &layer.config_options {
            let key = k.trim();
            let value = v.trim();
            if key.is_empty() || value.is_empty() || is_model_option_key(key, DEFAULT_MODEL_OPTION_ID) {
                continue;
            }
            config_options.insert(key.to_string(), value.to_string());
        }
        if layer.implicit_model {
            continue;
        }
        let layer_model = match clean_opt(layer.model.as_deref()) {
            Some(model) => Some((model.to_string(), None)),
            None => find_layer_legacy_model(&layer.config_options, DEFAULT_MODEL_OPTION_ID)
                .map(|(key, value)| (value, Some(key))),
        };
        if let Some((value, key)) = layer_model {
            let output_key = key
                .clone()
                .unwrap_or_else(|| DEFAULT_MODEL_OPTION_ID.to_string());
            config_options.insert(output_key, value.clone());
            explicit_model = Some(value);
            model_source = Some(layer.source.clone());
            model_source_config_key = key;
        }
    }

    let model_option_id = model_source_config_key
        .clone()
        .unwrap_or_else(|| DEFAULT_MODEL_OPTION_ID.to_string());
    let model_status = match explicit_model.as_ref() {
        Some(raw) => ModelStatus::CatalogUnavailable { raw: raw.clone() },
        None => ModelStatus::Default,
    };
    ResolvedAgentBinding {
        agent_connection_id,
        agent_source,
        explicit_model,
        model_source,
        model_source_config_key,
        model_option_id,
        model_status,
        config_options,
    }
}
