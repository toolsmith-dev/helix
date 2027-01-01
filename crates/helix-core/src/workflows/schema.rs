use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::webhooks::{WebhookEventFilter, WebhookFieldRule};

use super::binding_policy::DeclaredBindingLayer;

pub const WORKFLOW_API_VERSION: &str = "helix.workflow/v1";
pub const MAX_WORKFLOW_SLUG_LEN: usize = 64;
pub const MAX_WORKFLOW_FILE_BYTES: u64 = 256 * 1024;
pub const MIN_LOOP_ITERATIONS: u32 = 1;
pub const MAX_LOOP_ITERATIONS: u32 = 10;
pub const DEFAULT_LOOP_ITERATIONS: u32 = 3;

/// Output fields merged into a shell-check task's outputs by `resolve_workflow_gate`
/// when `onFail.action: human_gate` resolves: `decision`/`note`/`resolvedAt` on approve
/// or abort, plus `approvedByHuman` on approve.
pub(crate) const CHECK_HUMAN_GATE_OUTPUT_FIELDS: [&str; 4] =
    ["decision", "note", "resolvedAt", "approvedByHuman"];

/// Built-in output keys exposed by every loop step (mirrored by runtime
/// `build_loop_outputs_value`, validator allowed outputs, and template seeding).
pub(crate) const LOOP_BUILTIN_OUTPUT_FIELDS: [&str; 12] = [
    "verdict",
    "passed",
    "exhausted",
    "findings",
    "iterations",
    "iterationsUsed",
    "iterations_used",
    "maxIterations",
    "history",
    "telemetry",
    "totalDurationMs",
    "lastPostFixCheck",
];

pub fn validate_workflow_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() {
        return Err("Workflow slug cannot be empty".to_string());
    }
    if slug.len() > MAX_WORKFLOW_SLUG_LEN {
        return Err(format!(
            "Workflow slug cannot exceed {} characters",
            MAX_WORKFLOW_SLUG_LEN
        ));
    }
    if slug.starts_with('-') || slug.ends_with('-') {
        return Err("Workflow slug cannot start or end with '-'".to_string());
    }
    if slug.contains("--") {
        return Err("Workflow slug cannot contain consecutive hyphens ('--')".to_string());
    }
    if !slug
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        return Err(
            "Workflow slug must contain only lowercase letters (a-z), digits (0-9), and hyphens ('-')"
                .to_string(),
        );
    }
    Ok(())
}

pub fn is_valid_identifier(ident: &str) -> bool {
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowMode {
    #[default]
    Strict,
    Guided,
}

impl WorkflowMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowMode::Strict => "strict",
            WorkflowMode::Guided => "guided",
        }
    }
}

/// How unresolved workflow bindings are handled at validation/compile/launch time.
/// `strict` (default) fails when a declared binding cannot be resolved; `fallback`
/// skips the unresolved layer and walks the remaining lower layers, recording each skip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowBindingPolicy {
    #[default]
    Strict,
    Fallback,
}

impl WorkflowBindingPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowBindingPolicy::Strict => "strict",
            WorkflowBindingPolicy::Fallback => "fallback",
        }
    }
}

fn is_default_binding_policy(policy: &WorkflowBindingPolicy) -> bool {
    *policy == WorkflowBindingPolicy::Strict
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowSourceKind {
    Repo,
    Workspace,
    Builtin,
}

impl WorkflowSourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowSourceKind::Repo => "repo",
            WorkflowSourceKind::Workspace => "workspace",
            WorkflowSourceKind::Builtin => "builtin",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowTargetScope {
    Repo,
    Workspace,
}

impl WorkflowTargetScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowTargetScope::Repo => "repo",
            WorkflowTargetScope::Workspace => "workspace",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowFormat {
    #[default]
    #[serde(alias = "yml")]
    Yaml,
    #[serde(alias = "md")]
    Markdown,
}

impl WorkflowFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowFormat::Yaml => "yaml",
            WorkflowFormat::Markdown => "markdown",
        }
    }

    pub fn file_extension(&self) -> &'static str {
        match self {
            WorkflowFormat::Yaml => "yaml",
            WorkflowFormat::Markdown => "md",
        }
    }
}

fn is_none_or_blank_string(opt: &Option<String>) -> bool {
    match opt.as_deref() {
        Some(s) => s.trim().is_empty(),
        None => true,
    }
}

/// Role-level default agent + model binding declared under the workflow's top-level `roles` map.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRoleBinding {
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTeamDefaults {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_parallel_workers: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_merge_worktrees: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approve_workers: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<i64>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub default_agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub default_agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub default_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub default_config_options: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowInputType {
    String,
    Text,
    Boolean,
    Number,
    Enum,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowInputSpec {
    #[serde(rename = "type")]
    pub input_type: WorkflowInputType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub primary: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowOutputType {
    String,
    Number,
    Boolean,
    Enum,
    Url,
    FilePath,
    StringArray,
    FilePathArray,
    Json,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOutputField {
    #[serde(rename = "type")]
    pub output_type: WorkflowOutputType,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTrigger {
    #[serde(rename = "type")]
    pub trigger_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs_map: BTreeMap<String, String>,
}

fn default_webhook_trigger_enabled() -> bool {
    true
}

fn deserialize_optional_webhook_filter<'de, D>(
    deserializer: D,
) -> Result<Option<WebhookEventFilter>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptionalFilterVisitor;

    impl<'de> Visitor<'de> for OptionalFilterVisitor {
        type Value = Option<WebhookEventFilter>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a webhook filter object, a list of field rules, or null")
        }

        fn visit_none<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_seq<A>(self, seq: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            let rules: Vec<WebhookFieldRule> =
                Deserialize::deserialize(de::value::SeqAccessDeserializer::new(seq))?;
            Ok(Some(WebhookEventFilter {
                rules,
                ..Default::default()
            }))
        }

        fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            let filter: WebhookEventFilter =
                Deserialize::deserialize(de::value::MapAccessDeserializer::new(map))?;
            Ok(Some(filter))
        }
    }

    deserializer.deserialize_any(OptionalFilterVisitor)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWebhookTriggerConfig {
    #[serde(default = "default_webhook_trigger_enabled")]
    pub enabled: bool,
    #[serde(
        default,
        alias = "auth_mode",
        skip_serializing_if = "Option::is_none"
    )]
    pub auth_mode: Option<String>,
    #[serde(
        default,
        alias = "require_timestamp",
        skip_serializing_if = "Option::is_none"
    )]
    pub require_timestamp: Option<bool>,
    #[serde(
        default,
        alias = "replay_window_seconds",
        skip_serializing_if = "Option::is_none"
    )]
    pub replay_window_seconds: Option<i64>,
    #[serde(
        default,
        alias = "input_mapping",
        alias = "inputsMap",
        alias = "inputs_map",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub input_mapping: BTreeMap<String, String>,
    #[serde(
        default,
        alias = "filter_rules",
        alias = "filters",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_webhook_filter"
    )]
    pub filter_rules: Option<WebhookEventFilter>,
}

/// Supports both legacy `triggers: [ { type: ... } ]` list syntax and declarative
/// `triggers: { webhook: { ... } }` object syntax without breaking existing workflows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkflowTriggers {
    pub items: Vec<WorkflowTrigger>,
    pub webhook: Option<WorkflowWebhookTriggerConfig>,
}

impl WorkflowTriggers {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && self.webhook.is_none()
    }

    /// Resolves the declarative webhook trigger configuration if defined via either
    /// `triggers.webhook` or a list entry with `type: webhook`.
    pub fn webhook_config(&self) -> Option<WorkflowWebhookTriggerConfig> {
        if let Some(ref wh) = self.webhook {
            return Some(wh.clone());
        }
        self.items
            .iter()
            .find(|t| t.trigger_type.eq_ignore_ascii_case("webhook"))
            .map(|t| WorkflowWebhookTriggerConfig {
                enabled: true,
                auth_mode: None,
                require_timestamp: None,
                replay_window_seconds: None,
                input_mapping: t.inputs_map.clone(),
                filter_rules: None,
            })
    }
}

impl Serialize for WorkflowTriggers {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        if self.webhook.is_none() {
            return self.items.serialize(serializer);
        }
        let field_count = 1 + usize::from(!self.items.is_empty());
        let mut map = serializer.serialize_map(Some(field_count))?;
        if let Some(ref wh) = self.webhook {
            map.serialize_entry("webhook", wh)?;
        }
        if !self.items.is_empty() {
            map.serialize_entry("items", &self.items)?;
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for WorkflowTriggers {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct WorkflowTriggersVisitor;

        impl<'de> Visitor<'de> for WorkflowTriggersVisitor {
            type Value = WorkflowTriggers;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a list of workflow triggers or a triggers mapping object")
            }

            fn visit_none<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(WorkflowTriggers::default())
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(WorkflowTriggers::default())
            }

            fn visit_seq<A>(self, seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let items: Vec<WorkflowTrigger> =
                    Deserialize::deserialize(de::value::SeqAccessDeserializer::new(seq))?;
                Ok(WorkflowTriggers {
                    items,
                    webhook: None,
                })
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut webhook: Option<WorkflowWebhookTriggerConfig> = None;
                let mut items: Vec<WorkflowTrigger> = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "webhook" => {
                            webhook = map.next_value()?;
                        }
                        "items" => {
                            items = map.next_value()?;
                        }
                        _ => {
                            let _: de::IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(WorkflowTriggers { items, webhook })
            }
        }

        deserializer.deserialize_any(WorkflowTriggersVisitor)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowStepKind {
    Agent,
    Check,
    HumanGate,
    Loop,
}

impl WorkflowStepKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowStepKind::Agent => "agent",
            WorkflowStepKind::Check => "check",
            WorkflowStepKind::HumanGate => "human_gate",
            WorkflowStepKind::Loop => "loop",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CheckExpectation {
    #[serde(rename = "exit_0")]
    Exit0,
    #[serde(rename = "exit_nonzero")]
    ExitNonzero,
    #[serde(rename = "output_matches")]
    OutputMatches,
}

impl CheckExpectation {
    pub fn as_str(&self) -> &'static str {
        match self {
            CheckExpectation::Exit0 => "exit_0",
            CheckExpectation::ExitNonzero => "exit_nonzero",
            CheckExpectation::OutputMatches => "output_matches",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckOnFail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanGateAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_to: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanGateActions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approve: Option<HumanGateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework: Option<HumanGateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reject: Option<HumanGateAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LoopExhaustedPolicy {
    #[default]
    HumanGate,
    Fail,
}

impl LoopExhaustedPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            LoopExhaustedPolicy::HumanGate => "human_gate",
            LoopExhaustedPolicy::Fail => "fail",
        }
    }
}

fn default_loop_agent_kind() -> WorkflowStepKind {
    WorkflowStepKind::Agent
}

fn default_loop_check_kind() -> WorkflowStepKind {
    WorkflowStepKind::Check
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopAgentSpec {
    #[serde(default = "default_loop_agent_kind")]
    pub kind: WorkflowStepKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub target_node_name: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
    /// Full declared binding chain carried to remote workers for loop actors so
    /// worker-side fallback can walk lower layers instead of a single flattened ref.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_layers: Vec<DeclaredBindingLayer>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub outputs: BTreeMap<String, WorkflowOutputField>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopCheckSpec {
    #[serde(default = "default_loop_check_kind")]
    pub kind: WorkflowStepKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<CheckExpectation>,
    #[serde(
        default,
        alias = "outputPattern",
        alias = "output_pattern",
        alias = "matchPattern",
        skip_serializing_if = "Option::is_none"
    )]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub target_node_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStep {
    pub id: String,
    pub kind: WorkflowStepKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_none_or_blank_string")]
    pub target_node_name: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_criteria: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub outputs: BTreeMap<String, WorkflowOutputField>,
    // Check fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<CheckExpectation>,
    #[serde(
        default,
        alias = "outputPattern",
        alias = "output_pattern",
        alias = "matchPattern",
        skip_serializing_if = "Option::is_none"
    )]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_fail: Option<CheckOnFail>,
    // Human gate fields
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<HumanGateActions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_hours: Option<u32>,
    // Loop fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(default, alias = "pass_when", skip_serializing_if = "Option::is_none")]
    pub pass_when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_exhausted: Option<LoopExhaustedPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator: Option<LoopAgentSpec>,
    #[serde(default, alias = "fixer", skip_serializing_if = "Option::is_none")]
    pub optimizer: Option<LoopAgentSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_fix_check: Option<LoopCheckSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStage {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub steps: Vec<WorkflowStep>,
}

fn default_workflow_version() -> i64 {
    1
}

fn default_workflow_category() -> String {
    "general".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinition {
    pub api_version: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_workflow_version")]
    pub version: i64,
    #[serde(default = "default_workflow_category")]
    pub category: String,
    #[serde(default)]
    pub mode: WorkflowMode,
    #[serde(default, skip_serializing_if = "is_default_binding_policy")]
    pub binding_policy: WorkflowBindingPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<WorkflowTeamDefaults>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub roles: BTreeMap<String, WorkflowRoleBinding>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<String, WorkflowInputSpec>,
    #[serde(default, skip_serializing_if = "WorkflowTriggers::is_empty")]
    pub triggers: WorkflowTriggers,
    #[serde(default)]
    pub stages: Vec<WorkflowStage>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCounts {
    pub stage_count: usize,
    pub step_count: usize,
    pub agent_count: usize,
    pub check_count: usize,
    pub gate_count: usize,
    pub loop_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStagePreview {
    pub id: String,
    pub name: String,
    pub step_count: usize,
    pub step_kinds: Vec<WorkflowStepKind>,
}

impl WorkflowDefinition {
    pub fn compute_counts(&self) -> WorkflowCounts {
        let mut counts = WorkflowCounts {
            stage_count: self.stages.len(),
            ..Default::default()
        };
        for stage in &self.stages {
            for step in &stage.steps {
                counts.step_count += 1;
                match step.kind {
                    WorkflowStepKind::Agent => counts.agent_count += 1,
                    WorkflowStepKind::Check => counts.check_count += 1,
                    WorkflowStepKind::HumanGate => counts.gate_count += 1,
                    WorkflowStepKind::Loop => counts.loop_count += 1,
                }
            }
        }
        counts
    }

    pub fn stage_previews(&self) -> Vec<WorkflowStagePreview> {
        self.stages
            .iter()
            .map(|stage| WorkflowStagePreview {
                id: stage.id.clone(),
                name: stage.name.clone(),
                step_count: stage.steps.len(),
                step_kinds: stage.steps.iter().map(|s| s.kind).collect(),
            })
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowDiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationDiagnostic {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    pub severity: WorkflowDiagnosticSeverity,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationResult {
    pub valid: bool,
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<WorkflowDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSummary {
    pub workflow_id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub version: i64,
    pub mode: WorkflowMode,
    #[serde(default)]
    pub binding_policy: WorkflowBindingPolicy,
    pub source_kind: WorkflowSourceKind,
    pub format: WorkflowFormat,
    pub is_read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadowed_by: Option<String>,
    #[serde(default)]
    pub has_uncommitted_changes: bool,
    pub stage_count: usize,
    pub step_count: usize,
    pub agent_count: usize,
    pub check_count: usize,
    pub gate_count: usize,
    pub loop_count: usize,
    #[serde(default)]
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<String, WorkflowInputSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<WorkflowTeamDefaults>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stages: Vec<WorkflowStagePreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecord {
    pub summary: WorkflowSummary,
    pub raw_content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<WorkflowDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkflowInput {
    pub target_scope: WorkflowTargetScope,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub format: Option<WorkflowFormat>,
    pub raw_content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkWorkflowInput {
    pub source_workflow_id: String,
    pub target_scope: WorkflowTargetScope,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
}

/// Shared launch contract for Wave 2 (#367 runtime compiler and #370 frontend composer UX).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartWorkflowRunInput {
    pub session_id: String,
    pub workflow_id: String,
    #[serde(default)]
    pub inputs: BTreeMap<String, Value>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub goal_override: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub config_options: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub binding_policy_override: Option<WorkflowBindingPolicy>,
    /// Optional working-directory hint for the selected workflow's project, carried by
    /// cross-project composer selection. Used only as a fallback when project lookup
    /// yields no directory; the persisted run config keeps it for later resolution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
}
