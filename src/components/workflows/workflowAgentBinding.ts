import type {
  AgentConnection,
  LoopAgentSpec,
  SessionConfigOption,
  TeamPreset,
  TeamRoleConfig,
  WorkerAgentConnection,
  WorkerNode,
  WorkflowBindingPolicy,
  WorkflowDefinition,
  WorkflowRoleBinding,
  WorkflowStep,
  WorkflowValidationDiagnostic,
} from "../../types";
import { resolveConfigOptionForCommand } from "../../utils/slashCommands";
import {
  isModelConfigOptionKey,
  normalizeConfigOptionKey,
} from "../../utils/workflowConfigOptions";

export { normalizeConfigOptionKey } from "../../utils/workflowConfigOptions";

/**
 * Editor-side opaque mirror of `crates/helix-core/src/workflows/bindings.rs` for
 * the static fields available to the editor. Precedence (highest → lowest, per field):
 * - agent step: step > workflow roles[role] > selected preset role > workflow
 *   team.defaultAgentConnectionId/defaultModel > default agent defaults.
 * - loop actor: substep > parent step > workflow roles[role] > selected preset
 *   role > workflow team defaults > default agent defaults.
 * Run-launch defaults sit between preset role and team defaults on the backend
 * but are intentionally omitted here because they are unknown in the editor.
 * Within one layer, first-class `model` wins over `configOptions.model`; role
 * keys are normalized (trim, lowercase, '-' → '_'). Source badges never claim a
 * runtime launch override.
 */
export type WorkflowBindingSource = "step" | "role" | "preset" | "team" | "default";

export interface EffectiveBindingWarning {
  code: string;
  layer: WorkflowBindingSource | string;
  reference: string;
  reason: string;
}

export interface EffectiveBindingContext {
  definition: WorkflowDefinition;
  teamPresets?: TeamPreset[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  /** Optional local override map (`kind` or `kind/name` -> connection id). */
  bindingOverrides?: Record<string, string> | null;
}

export interface EffectiveAgentModelBinding {
  roleKey: string;
  agentConnectionId: string | null;
  /** Raw agent reference declared by the winning layer (id, kind/name, or name). */
  agentRef: string | null;
  agentRefKind: "id" | "kind" | "name" | "default" | "none";
  /** Canonical kind of the resolved connection (`agent_connections.agent_kind`). */
  agentKind: string | null;
  agentName: string | null;
  /** Raw agent ref declared by the winning/attempted layer (before local resolution). */
  declaredAgentConnectionId: string | null;
  declaredAgentKind: string | null;
  declaredAgentName: string | null;
  pinned: boolean;
  agentSource: WorkflowBindingSource;
  /** Explicit model declared by the winning layer (runtime/default agent defaults included). */
  model: string | null;
  modelSource: WorkflowBindingSource;
  /** True only for a workflow/step/role/preset/team-declared model (not runtime defaults). */
  modelExplicit: boolean;
  /** Effective merged config options for inherited thinking/effort display. */
  configOptions?: Record<string, string> | null;
  /** Layers skipped under `bindingPolicy: fallback` (mirrors backend BindingWarning). */
  warnings: EffectiveBindingWarning[];
  /** Strict-policy resolution failures for the winning declaration layer. */
  failures: EffectiveBindingWarning[];
}

export interface AgentBindingPatch {
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
}

export function withAgentBindingPatch<
  T extends {
    agentConnectionId?: string | null;
    agentKind?: string | null;
    agentName?: string | null;
  },
>(layer: T, patch: AgentBindingPatch | null): T {
  const next = { ...layer };
  delete next.agentConnectionId;
  delete next.agentKind;
  delete next.agentName;
  if (patch) {
    const connectionId = trimmedOrNull(patch.agentConnectionId);
    if (connectionId) next.agentConnectionId = connectionId;
    const kind = trimmedOrNull(patch.agentKind);
    if (kind) next.agentKind = normalizeAgentKind(kind);
    const name = trimmedOrNull(patch.agentName);
    if (name) next.agentName = name;
  }
  return next;
}

export function normalizeAgentKind(raw: string): string {
  return raw.trim().toLowerCase();
}

export const normalizeAgentName = normalizeAgentKind;

export function isUuidShaped(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    trimmed,
  );
}

export function agentKindOf(agent: AgentConnection | null | undefined): string | null {
  const kind = normalizeAgentKind(agent?.agent_kind ?? "");
  return kind.length > 0 ? kind : null;
}

/** Resolves remote-target refs (`targetNodeId`/`targetNodeName`) even when both are set. */
export function isRemoteTargetRef(
  targetNodeId: string | null | undefined,
  targetNodeName: string | null | undefined,
): boolean {
  const ref = trimmedOrNull(targetNodeId) ?? trimmedOrNull(targetNodeName);
  return Boolean(ref && ref !== "local");
}

/** Adapts a worker-host agent connection to the local `AgentConnection` shape for shared resolution. */
export function workerAgentToConnection(
  agent: WorkerAgentConnection,
): AgentConnection {
  return {
    id: agent.id,
    name: agent.name,
    transport: "stdio",
    config: "{}",
    is_default: agent.isDefault,
    default_config_options: "{}",
    created_at: "",
    agent_kind: agent.kind?.trim() || null,
  };
}

/** Builds a portable `agentKind`/`agentName` reference; null when the connection kind is unknown. */
export function buildPortableAgentRef(
  agent: AgentConnection | null | undefined,
): { agentKind: string; agentName: string } | null {
  const kind = agentKindOf(agent);
  if (!agent || !kind) return null;
  const name = agent.name.trim();
  return name.length > 0 ? { agentKind: kind, agentName: name } : null;
}

export function findAgentConnectionByRef(
  agents: AgentConnection[] | undefined,
  rawRef: string | null | undefined,
): AgentConnection | null {
  const ref = trimmedOrNull(rawRef);
  if (!ref) return null;
  const list = agents ?? [];
  const byId = list.find((agent) => agent.id === ref);
  if (byId) return byId;
  const normalized = normalizeAgentName(ref);
  const matches = list.filter(
    (agent) => normalizeAgentName(agent.name) === normalized,
  );
  return matches.length === 1 ? matches[0] : null;
}

export function findWorkerNodeByRef(
  nodes: WorkerNode[] | undefined,
  rawRef: string | null | undefined,
): WorkerNode | null {
  const ref = trimmedOrNull(rawRef);
  if (!ref) return null;
  const list = nodes ?? [];
  const byId = list.find((node) => node.id === ref);
  if (byId) return byId;
  const normalized = normalizeAgentName(ref);
  const matches = list.filter(
    (node) => normalizeAgentName(node.name) === normalized,
  );
  return matches.length === 1 ? matches[0] : null;
}

export interface EffectiveBindingOptions {
  /** Ignore the highest/own layer's agent (used for inherited labels & previews). */
  ignoreAgent?: boolean;
  /** Ignore the highest/own layer's model (used for inherited labels & previews). */
  ignoreModel?: boolean;
}

export const BINDING_SOURCE_KEYS: Record<WorkflowBindingSource, string> = {
  step: "editor.inspector.sourceStep",
  role: "editor.inspector.sourceRole",
  preset: "editor.inspector.sourcePreset",
  team: "editor.inspector.sourceWorkflowDefault",
  default: "editor.inspector.sourceDefault",
};

export const DEFAULT_IMPLEMENTER_ROLE = "implementer";
export const DEFAULT_REVIEWER_ROLE = "reviewer";

export function normalizeRoleKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/-/g, "_");
}

function trimmedOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveStepRoleKey(step: WorkflowStep): string {
  const role = trimmedOrNull(step.role);
  return role ? normalizeRoleKey(role) : DEFAULT_IMPLEMENTER_ROLE;
}

export function resolveLoopActorRoleKey(
  spec: LoopAgentSpec | null | undefined,
  step: WorkflowStep,
  defaultRole: typeof DEFAULT_REVIEWER_ROLE | typeof DEFAULT_IMPLEMENTER_ROLE,
): string {
  const specRole = trimmedOrNull(spec?.role);
  if (specRole) return normalizeRoleKey(specRole);
  const stepRole = trimmedOrNull(step.role);
  return stepRole ? normalizeRoleKey(stepRole) : defaultRole;
}

export function findWorkflowRoleBindingKey(
  roles: Record<string, WorkflowRoleBinding> | null | undefined,
  roleKey: string,
): string | null {
  if (!roles) return null;
  const normalized = normalizeRoleKey(roleKey);
  for (const key of Object.keys(roles)) {
    if (normalizeRoleKey(key) === normalized) return key;
  }
  return null;
}

export function collectReferencedRoleKeys(definition: WorkflowDefinition): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (roleKey: string) => {
    if (!roleKey || seen.has(roleKey)) return;
    seen.add(roleKey);
    ordered.push(roleKey);
  };
  for (const stage of definition.stages ?? []) {
    for (const step of stage.steps ?? []) {
      if (step.kind === "agent") {
        add(resolveStepRoleKey(step));
      } else if (step.kind === "loop") {
        add(resolveLoopActorRoleKey(step.evaluator, step, DEFAULT_REVIEWER_ROLE));
        add(resolveLoopActorRoleKey(step.optimizer, step, DEFAULT_IMPLEMENTER_ROLE));
      }
    }
  }
  return ordered;
}

export function modelFromConfigOptions(
  configOptions?: Record<string, string> | null,
  modelOptionId?: string | null,
): string | null {
  if (!configOptions) return null;
  const entries = Object.entries(configOptions);
  if (modelOptionId) {
    const exact = entries.find(
      ([key, value]) =>
        key.trim() === modelOptionId.trim() && trimmedOrNull(value),
    );
    if (exact) return trimmedOrNull(exact[1]);
  }
  const normalized = entries.find(
    ([key, value]) =>
      isModelConfigOptionKey(key, modelOptionId) && trimmedOrNull(value),
  );
  return normalized ? trimmedOrNull(normalized[1]) : null;
}

export function explicitModelFromBinding(
  binding?: {
    model?: string | null;
    configOptions?: Record<string, string>;
  } | null,
  modelOptionId?: string | null,
): string | null {
  if (!binding) return null;
  return (
    trimmedOrNull(binding.model) ??
    modelFromConfigOptions(binding.configOptions, modelOptionId)
  );
}

export function withModelAssignment<
  T extends {
    model?: string | null;
    configOptions?: Record<string, string>;
  },
>(layer: T, nextModel: string | null, modelOptionId?: string | null): T {
  const next = { ...layer };
  const model = trimmedOrNull(nextModel);
  if (model) {
    next.model = model;
  } else {
    delete next.model;
  }
  const cleaned = stripModelConfigOptions(layer.configOptions, modelOptionId);
  if (cleaned) {
    next.configOptions = cleaned;
  } else {
    delete next.configOptions;
  }
  return next;
}

/**
 * Set or clear one config option on a binding layer while preserving all other
 * keys and layer fields. Removes `configOptions` entirely when the map is empty.
 */
export function withConfigOptionValue<
  T extends { configOptions?: Record<string, string> },
>(layer: T, configId: string, value: string | null): T {
  const key = configId.trim();
  if (!key) return layer;
  const next = { ...layer };
  const options: Record<string, string> = { ...(layer.configOptions ?? {}) };
  if (typeof value === "string" && value.trim()) {
    options[key] = value;
  } else {
    delete options[key];
  }
  if (Object.keys(options).length > 0) {
    next.configOptions = options;
  } else {
    delete next.configOptions;
  }
  return next;
}

export function sanitizeRoleBinding(
  binding: WorkflowRoleBinding,
): WorkflowRoleBinding | null {
  const result: WorkflowRoleBinding = {};
  const agent = trimmedOrNull(binding.agentConnectionId);
  if (agent) result.agentConnectionId = agent;
  const agentKind = trimmedOrNull(binding.agentKind);
  if (agentKind) result.agentKind = normalizeAgentKind(agentKind);
  const agentName = trimmedOrNull(binding.agentName);
  if (agentName) result.agentName = agentName;
  const model = trimmedOrNull(binding.model);
  if (model) result.model = model;
  const configOptions: Record<string, string> = {};
  for (const [key, value] of Object.entries(binding.configOptions ?? {})) {
    const trimmedKey = key.trim();
    const trimmedValue = trimmedOrNull(value);
    if (trimmedKey && trimmedValue) configOptions[trimmedKey] = trimmedValue;
  }
  if (Object.keys(configOptions).length > 0) {
    result.configOptions = configOptions;
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function stripModelConfigOptions(
  configOptions?: Record<string, string> | null,
  modelOptionId?: string | null,
): Record<string, string> | undefined {
  if (!configOptions) return undefined;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(configOptions)) {
    const trimmedKey = key.trim();
    const trimmedValue = trimmedOrNull(value);
    if (!trimmedKey || !trimmedValue) continue;
    if (isModelConfigOptionKey(trimmedKey, modelOptionId)) continue;
    next[trimmedKey] = trimmedValue;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function parseAgentDefaultConfigOptions(
  agent: AgentConnection | null | undefined,
): Record<string, string> {
  if (!agent?.default_config_options) return {};
  try {
    const parsed: unknown = JSON.parse(agent.default_config_options);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) {
        out[key] = value.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveDefaultAgentConnection(
  agentConnections: AgentConnection[] | undefined,
  defaultAgentConnectionId: string | null | undefined,
): AgentConnection | null {
  const list = agentConnections ?? [];
  const ref = trimmedOrNull(defaultAgentConnectionId);
  if (ref) {
    const byId = list.find((agent) => agent.id === ref);
    if (byId) return byId;
    const byName = list.filter((agent) => agent.name.trim() === ref);
    if (byName.length === 1) return byName[0];
  }
  const defaults = list.filter((agent) => agent.is_default);
  return defaults[0] ?? null;
}

type AgentRefResolution =
  | {
      ok: true;
      agent: AgentConnection;
      refKind: "id" | "kind" | "name";
      reference: string;
      pinned: boolean;
    }
  | {
      ok: false;
      code: string;
      fallbackCode: string;
      reference: string;
      reason: string;
    };

function collectAvailableKinds(connections: AgentConnection[]): string[] {
  const kinds = new Set<string>();
  for (const conn of connections) {
    const kind = agentKindOf(conn);
    if (kind) kinds.add(kind);
  }
  return Array.from(kinds).sort();
}

function resolveAgentRefFields(
  connections: AgentConnection[],
  rawAgentConnectionId: string | null,
  rawAgentKind: string | null,
  rawAgentName: string | null,
  context: EffectiveBindingContext,
): AgentRefResolution | null {
  const rawId = trimmedOrNull(rawAgentConnectionId);
  if (rawId) {
    const byId = connections.find((agent) => agent.id === rawId);
    if (byId) {
      return {
        ok: true,
        agent: byId,
        refKind: "id",
        reference: rawId,
        pinned: true,
      };
    }
    if (isUuidShaped(rawId)) {
      return {
        ok: false,
        code: "UNKNOWN_AGENT_CONNECTION",
        fallbackCode: "PINNED_AGENT_ID_NOT_FOUND",
        reference: rawId,
        reason: `agent connection id '${rawId}' does not exist on this machine; use agentKind/agentName for portability or set bindingPolicy: fallback`,
      };
    }
    const normalizedName = normalizeAgentName(rawId);
    const matches = connections.filter(
      (agent) => normalizeAgentName(agent.name) === normalizedName,
    );
    if (matches.length === 1) {
      return {
        ok: true,
        agent: matches[0],
        refKind: "name",
        reference: rawId,
        pinned: true,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_AGENT_CONNECTION_NAME",
        fallbackCode: "AGENT_AMBIGUOUS",
        reference: rawId,
        reason: `agent connection name '${rawId}' matches multiple connections (${matches.map((m) => m.id).join(", ")})`,
      };
    }
    return {
      ok: false,
      code: "UNKNOWN_AGENT_CONNECTION",
      fallbackCode: "AGENT_NOT_FOUND",
      reference: rawId,
      reason: `agent connection '${rawId}' was not found`,
    };
  }

  const rawKind = trimmedOrNull(rawAgentKind);
  if (rawKind) {
    const kind = normalizeAgentKind(rawKind);
    const candidates = connections.filter((agent) => agentKindOf(agent) === kind);
    const availableKinds = collectAvailableKinds(connections);
    if (candidates.length === 0) {
      return {
        ok: false,
        code: "UNKNOWN_AGENT_KIND",
        fallbackCode: "UNKNOWN_AGENT_KIND",
        reference: kind,
        reason: `no local agent connection has kind '${kind}'${availableKinds.length > 0 ? ` (available kinds: ${availableKinds.join(", ")})` : ""}`,
      };
    }
    const rawName = trimmedOrNull(rawAgentName);
    if (rawName) {
      const name = normalizeAgentName(rawName);
      const reference = `${kind}/${name}`;
      const filtered = candidates.filter(
        (agent) => normalizeAgentName(agent.name) === name,
      );
      if (filtered.length === 1) {
        return {
          ok: true,
          agent: filtered[0],
          refKind: "kind",
          reference,
          pinned: false,
        };
      }
      if (filtered.length > 1) {
        return {
          ok: false,
          code: "AMBIGUOUS_AGENT_KIND",
          fallbackCode: "AMBIGUOUS_AGENT_KIND",
          reference,
          reason: `agent kind '${kind}' and name '${name}' match multiple connections (${filtered.map((m) => m.id).join(", ")})`,
        };
      }
      return {
        ok: false,
        code: "AGENT_KIND_NAME_MISMATCH",
        fallbackCode: "AGENT_KIND_NAME_MISMATCH",
        reference,
        reason: `no agent connection of kind '${kind}' is named '${name}' (matching ids: ${candidates.map((m) => m.id).join(", ")})`,
      };
    }
    if (candidates.length === 1) {
      return {
        ok: true,
        agent: candidates[0],
        refKind: "kind",
        reference: kind,
        pinned: false,
      };
    }
    const overrides = context.bindingOverrides ?? {};
    const overrideId = overrides[kind];
    if (overrideId) {
      const fromOverride = candidates.find((agent) => agent.id === overrideId);
      if (fromOverride) {
        return {
          ok: true,
          agent: fromOverride,
          refKind: "kind",
          reference: kind,
          pinned: false,
        };
      }
    }
    const projectDefault = trimmedOrNull(context.defaultAgentConnectionId);
    if (projectDefault) {
      const fromDefault = candidates.find((agent) => agent.id === projectDefault);
      if (fromDefault) {
        return {
          ok: true,
          agent: fromDefault,
          refKind: "kind",
          reference: kind,
          pinned: false,
        };
      }
    }
    const defaults = candidates.filter((agent) => agent.is_default);
    if (defaults.length === 1) {
      return {
        ok: true,
        agent: defaults[0],
        refKind: "kind",
        reference: kind,
        pinned: false,
      };
    }
    return {
      ok: false,
      code: "AMBIGUOUS_AGENT_KIND",
      fallbackCode: "AMBIGUOUS_AGENT_KIND",
      reference: kind,
      reason: `multiple agent connections have kind '${kind}' (${candidates.map((m) => m.name).join(", ")}); add agentName to disambiguate`,
    };
  }

  const rawNameOnly = trimmedOrNull(rawAgentName);
  if (rawNameOnly) {
    const normalized = normalizeAgentName(rawNameOnly);
    const matches = connections.filter(
      (agent) => normalizeAgentName(agent.name) === normalized,
    );
    if (matches.length === 1) {
      return {
        ok: true,
        agent: matches[0],
        refKind: "name",
        reference: rawNameOnly,
        pinned: false,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_AGENT_CONNECTION_NAME",
        fallbackCode: "AGENT_AMBIGUOUS",
        reference: rawNameOnly,
        reason: `agent connection name '${rawNameOnly}' matches multiple connections (${matches.map((m) => m.id).join(", ")})`,
      };
    }
    return {
      ok: false,
      code: "UNKNOWN_AGENT_CONNECTION",
      fallbackCode: "AGENT_NOT_FOUND",
      reference: rawNameOnly,
      reason: `agent connection '${rawNameOnly}' was not found`,
    };
  }

  return null;
}

export function parsePresetRoles(preset: TeamPreset | null | undefined): TeamRoleConfig[] {
  if (!preset?.roles_json) return [];
  try {
    const parsed: unknown = JSON.parse(preset.roles_json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (role): role is TeamRoleConfig =>
        Boolean(role) && typeof (role as TeamRoleConfig).role === "string",
    );
  } catch {
    return [];
  }
}

/** Mirrors backend `slugify_preset_name` for workflow preset-ref lookup. */
export function slugifyPresetName(raw: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of raw.trim().toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) {
      out += ch;
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += "-";
      prevDash = true;
    }
  }
  return out.replace(/^-+|-+$/g, "");
}

/**
 * Mirrors backend `find_preset_by_ref`: exact id, then case-insensitive name,
 * then slugified name (e.g. `"fullstack-squad"` matches `"Fullstack Squad"`).
 */
export function findSelectedPreset(
  definition: WorkflowDefinition,
  teamPresets?: TeamPreset[],
): TeamPreset | null {
  const ref = trimmedOrNull(definition.team?.preset);
  if (!ref) return null;
  const list = teamPresets ?? [];
  const byId = list.find((p) => p.id === ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const byName = list.find((p) => p.name.trim().toLowerCase() === lower);
  if (byName) return byName;
  const slugRef = slugifyPresetName(ref);
  if (!slugRef) return null;
  return list.find((p) => slugifyPresetName(p.name) === slugRef) ?? null;
}

function findPresetRole(
  presetRoles: TeamRoleConfig[],
  roleKey: string,
): TeamRoleConfig | null {
  const normalized = normalizeRoleKey(roleKey);
  return (
    presetRoles.find((role) => normalizeRoleKey(role.role ?? "") === normalized) ??
    null
  );
}

interface BindingLayer {
  source: WorkflowBindingSource;
  agentConnectionId: string | null;
  agentKind: string | null;
  agentName: string | null;
  model: string | null;
  configOptions?: Record<string, string> | null;
  /** Default/agent-default layer: stale refs are skipped silently instead of failing. */
  implicit?: boolean;
}

function buildDefaultLayer(context: EffectiveBindingContext): BindingLayer {
  const defaultAgent = resolveDefaultAgentConnection(
    context.agentConnections,
    context.defaultAgentConnectionId,
  );
  const fallbackId =
    defaultAgent?.id ?? trimmedOrNull(context.defaultAgentConnectionId);
  const defaultConfig = parseAgentDefaultConfigOptions(defaultAgent);
  return {
    source: "default",
    agentConnectionId: fallbackId,
    agentKind: null,
    agentName: null,
    model: modelFromConfigOptions(defaultConfig),
    configOptions: defaultConfig,
    implicit: true,
  };
}

function resolveBindingLayers(
  layers: BindingLayer[],
  context: EffectiveBindingContext,
  roleKey: string,
): EffectiveAgentModelBinding {
  const policy: WorkflowBindingPolicy =
    context.definition.bindingPolicy === "fallback" ? "fallback" : "strict";
  const connections = context.agentConnections ?? [];
  const warnings: EffectiveBindingWarning[] = [];
  const failures: EffectiveBindingWarning[] = [];

  let resolvedAgent: AgentConnection | null = null;
  let agentRef: string | null = null;
  let agentRefKind: EffectiveAgentModelBinding["agentRefKind"] = "none";
  let pinned = false;
  let agentSource: WorkflowBindingSource = "default";
  let declaredAgentConnectionId: string | null = null;
  let declaredAgentKind: string | null = null;
  let declaredAgentName: string | null = null;

  for (const layer of layers) {
    const declaredId = trimmedOrNull(layer.agentConnectionId);
    const declaredKind = trimmedOrNull(layer.agentKind);
    const declaredName = trimmedOrNull(layer.agentName);
    if (!declaredId && !declaredKind && !declaredName) continue;
    if (!layer.implicit) {
      declaredAgentConnectionId = declaredId;
      declaredAgentKind = declaredKind;
      declaredAgentName = declaredName;
    }
    const resolution = resolveAgentRefFields(
      connections,
      declaredId,
      declaredKind,
      declaredName,
      context,
    );
    if (!resolution) continue;
    if (resolution.ok) {
      resolvedAgent = resolution.agent;
      agentSource = layer.source;
      pinned = layer.implicit ? false : resolution.pinned;
      agentRef = layer.implicit ? resolution.agent.id : resolution.reference;
      agentRefKind =
        layer.source === "default" ? "default" : resolution.refKind;
      break;
    }
    const warning: EffectiveBindingWarning = {
      code: policy === "fallback" ? resolution.fallbackCode : resolution.code,
      layer: layer.source,
      reference: resolution.reference,
      reason: resolution.reason,
    };
    if (layer.implicit) {
      // Runtime/default fallbacks that cannot resolve are treated as absent.
      continue;
    }
    if (policy === "fallback") {
      warnings.push(warning);
      continue;
    }
    failures.push(warning);
    agentSource = layer.source;
    agentRef = resolution.reference;
    agentRefKind = declaredKind ? "kind" : declaredId ? "id" : "name";
    break;
  }

  let model: string | null = null;
  let modelSource: WorkflowBindingSource = "default";
  for (const layer of layers) {
    const firstClass = trimmedOrNull(layer.model);
    if (firstClass) {
      model = firstClass;
      modelSource = layer.source;
      break;
    }
    const legacy = modelFromConfigOptions(layer.configOptions);
    if (legacy) {
      model = legacy;
      modelSource = layer.source;
      break;
    }
  }

  const mergedConfigOptions: Record<string, string> = {};
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layerOptions = layers[i]?.configOptions;
    if (!layerOptions) continue;
    for (const [key, rawValue] of Object.entries(layerOptions)) {
      const trimmedKey = key.trim();
      const trimmedValue = trimmedOrNull(rawValue);
      if (trimmedKey && trimmedValue) {
        mergedConfigOptions[trimmedKey] = trimmedValue;
      }
    }
  }

  const binding: EffectiveAgentModelBinding = {
    roleKey,
    agentConnectionId: resolvedAgent?.id ?? null,
    agentRef,
    agentRefKind,
    agentKind: agentKindOf(resolvedAgent),
    agentName: resolvedAgent?.name ?? null,
    declaredAgentConnectionId,
    declaredAgentKind,
    declaredAgentName,
    pinned,
    agentSource: resolvedAgent ? agentSource : "default",
    model: model ?? null,
    modelSource: model ? modelSource : "default",
    modelExplicit: Boolean(model && modelSource !== "default"),
    warnings,
    failures,
  };
  if (Object.keys(mergedConfigOptions).length > 0) {
    binding.configOptions = mergedConfigOptions;
  }
  return binding;
}

function pushLowerLayers(
  layers: BindingLayer[],
  context: EffectiveBindingContext,
  roleKey: string,
): void {
  const preset = findSelectedPreset(context.definition, context.teamPresets);
  const presetRole = findPresetRole(parsePresetRoles(preset), roleKey);
  if (presetRole) {
    layers.push({
      source: "preset",
      agentConnectionId: trimmedOrNull(presetRole.agentConnectionId),
      agentKind: trimmedOrNull(presetRole.agentKind),
      agentName: trimmedOrNull(presetRole.agentName),
      model: null,
      configOptions: presetRole.configOptions,
    });
  }
  layers.push({
    source: "team",
    agentConnectionId: trimmedOrNull(
      context.definition.team?.defaultAgentConnectionId,
    ),
    agentKind: trimmedOrNull(context.definition.team?.defaultAgentKind),
    agentName: trimmedOrNull(context.definition.team?.defaultAgentName),
    model: trimmedOrNull(context.definition.team?.defaultModel),
    configOptions: context.definition.team?.defaultConfigOptions ?? null,
  });
  layers.push(buildDefaultLayer(context));
}

export function resolveStepEffectiveBinding(
  context: EffectiveBindingContext,
  step: WorkflowStep,
  options?: EffectiveBindingOptions,
): EffectiveAgentModelBinding {
  const roleKey = resolveStepRoleKey(step);
  const layers: BindingLayer[] = [
    {
      source: "step",
      agentConnectionId: options?.ignoreAgent
        ? null
        : trimmedOrNull(step.agentConnectionId),
      agentKind: options?.ignoreAgent
        ? null
        : trimmedOrNull(step.agentKind),
      agentName: options?.ignoreAgent
        ? null
        : trimmedOrNull(step.agentName),
      model: options?.ignoreModel ? null : trimmedOrNull(step.model),
      configOptions: options?.ignoreModel
        ? stripModelConfigOptions(step.configOptions)
        : step.configOptions,
    },
  ];
  const roleBindingKey = findWorkflowRoleBindingKey(
    context.definition.roles,
    roleKey,
  );
  const roleBinding =
    roleBindingKey && context.definition.roles
      ? context.definition.roles[roleBindingKey]
      : undefined;
  if (roleBinding) {
    layers.push({
      source: "role",
      agentConnectionId: trimmedOrNull(roleBinding.agentConnectionId),
      agentKind: trimmedOrNull(roleBinding.agentKind),
      agentName: trimmedOrNull(roleBinding.agentName),
      model: trimmedOrNull(roleBinding.model),
      configOptions: roleBinding.configOptions,
    });
  }
  pushLowerLayers(layers, context, roleKey);
  return resolveBindingLayers(layers, context, roleKey);
}

export function resolveLoopEffectiveBinding(
  context: EffectiveBindingContext,
  step: WorkflowStep,
  actor: "evaluator" | "optimizer",
  options?: EffectiveBindingOptions,
): EffectiveAgentModelBinding {
  const spec = actor === "evaluator" ? step.evaluator : step.optimizer;
  const defaultRole =
    actor === "evaluator" ? DEFAULT_REVIEWER_ROLE : DEFAULT_IMPLEMENTER_ROLE;
  const roleKey = resolveLoopActorRoleKey(spec, step, defaultRole);
  const layers: BindingLayer[] = [];
  if (spec) {
    layers.push({
      source: "step",
      agentConnectionId: options?.ignoreAgent
        ? null
        : trimmedOrNull(spec.agentConnectionId),
      agentKind: options?.ignoreAgent ? null : trimmedOrNull(spec.agentKind),
      agentName: options?.ignoreAgent ? null : trimmedOrNull(spec.agentName),
      model: options?.ignoreModel ? null : trimmedOrNull(spec.model),
      configOptions: options?.ignoreModel
        ? stripModelConfigOptions(spec.configOptions)
        : spec.configOptions,
    });
  }
  layers.push({
    source: "step",
    agentConnectionId: trimmedOrNull(step.agentConnectionId),
    agentKind: trimmedOrNull(step.agentKind),
    agentName: trimmedOrNull(step.agentName),
    model: trimmedOrNull(step.model),
    configOptions: step.configOptions,
  });
  const roleBindingKey = findWorkflowRoleBindingKey(
    context.definition.roles,
    roleKey,
  );
  const roleBinding =
    roleBindingKey && context.definition.roles
      ? context.definition.roles[roleBindingKey]
      : undefined;
  if (roleBinding) {
    layers.push({
      source: "role",
      agentConnectionId: trimmedOrNull(roleBinding.agentConnectionId),
      agentKind: trimmedOrNull(roleBinding.agentKind),
      agentName: trimmedOrNull(roleBinding.agentName),
      model: trimmedOrNull(roleBinding.model),
      configOptions: roleBinding.configOptions,
    });
  }
  pushLowerLayers(layers, context, roleKey);
  return resolveBindingLayers(layers, context, roleKey);
}

/**
 * Effective binding for a loop step's shared parent fields (`agentConnectionId`,
 * `model`, `configOptions`, `targetNodeId`). The parent step layer applies to both
 * evaluator and optimizer; role/preset layers only resolve here when the loop step
 * itself declares a role (otherwise each actor tab resolves its own role).
 */
export function resolveLoopParentEffectiveBinding(
  context: EffectiveBindingContext,
  step: WorkflowStep,
  options?: EffectiveBindingOptions,
): EffectiveAgentModelBinding {
  const layers: BindingLayer[] = [
    {
      source: "step",
      agentConnectionId: options?.ignoreAgent
        ? null
        : trimmedOrNull(step.agentConnectionId),
      agentKind: options?.ignoreAgent ? null : trimmedOrNull(step.agentKind),
      agentName: options?.ignoreAgent ? null : trimmedOrNull(step.agentName),
      model: options?.ignoreModel ? null : trimmedOrNull(step.model),
      configOptions: options?.ignoreModel
        ? stripModelConfigOptions(step.configOptions)
        : step.configOptions,
    },
  ];
  const stepRole = trimmedOrNull(step.role);
  if (stepRole) {
    const roleKey = normalizeRoleKey(stepRole);
    const roleBindingKey = findWorkflowRoleBindingKey(
      context.definition.roles,
      roleKey,
    );
    const roleBinding =
      roleBindingKey && context.definition.roles
        ? context.definition.roles[roleBindingKey]
        : undefined;
    if (roleBinding) {
      layers.push({
        source: "role",
        agentConnectionId: trimmedOrNull(roleBinding.agentConnectionId),
        agentKind: trimmedOrNull(roleBinding.agentKind),
        agentName: trimmedOrNull(roleBinding.agentName),
        model: trimmedOrNull(roleBinding.model),
        configOptions: roleBinding.configOptions,
      });
    }
    pushLowerLayers(layers, context, roleKey);
    return resolveBindingLayers(layers, context, roleKey);
  }
  layers.push({
    source: "team",
    agentConnectionId: trimmedOrNull(
      context.definition.team?.defaultAgentConnectionId,
    ),
    agentKind: trimmedOrNull(context.definition.team?.defaultAgentKind),
    agentName: trimmedOrNull(context.definition.team?.defaultAgentName),
    model: trimmedOrNull(context.definition.team?.defaultModel),
    configOptions: null,
  });
  layers.push(buildDefaultLayer(context));
  return resolveBindingLayers(layers, context, "");
}

export function resolveRoleEffectiveBinding(
  context: EffectiveBindingContext,
  roleKey: string,
  options?: EffectiveBindingOptions,
): EffectiveAgentModelBinding {
  const normalized = normalizeRoleKey(roleKey);
  const layers: BindingLayer[] = [];
  const roleBindingKey = findWorkflowRoleBindingKey(
    context.definition.roles,
    normalized,
  );
  const roleBinding =
    roleBindingKey && context.definition.roles
      ? context.definition.roles[roleBindingKey]
      : undefined;
  if (roleBinding) {
    layers.push({
      source: "role",
      agentConnectionId: options?.ignoreAgent
        ? null
        : trimmedOrNull(roleBinding.agentConnectionId),
      agentKind: options?.ignoreAgent
        ? null
        : trimmedOrNull(roleBinding.agentKind),
      agentName: options?.ignoreAgent
        ? null
        : trimmedOrNull(roleBinding.agentName),
      model: options?.ignoreModel ? null : trimmedOrNull(roleBinding.model),
      configOptions: options?.ignoreModel
        ? stripModelConfigOptions(roleBinding.configOptions)
        : roleBinding.configOptions,
    });
  }
  pushLowerLayers(layers, context, normalized);
  return resolveBindingLayers(layers, context, normalized);
}

export function resolveTeamDefaultsEffectiveBinding(
  context: EffectiveBindingContext,
  options?: EffectiveBindingOptions,
): EffectiveAgentModelBinding {
  const layers: BindingLayer[] = [
    {
      source: "team",
      agentConnectionId: options?.ignoreAgent
        ? null
        : trimmedOrNull(context.definition.team?.defaultAgentConnectionId),
      agentKind: options?.ignoreAgent
        ? null
        : trimmedOrNull(context.definition.team?.defaultAgentKind),
      agentName: options?.ignoreAgent
        ? null
        : trimmedOrNull(context.definition.team?.defaultAgentName),
      model: options?.ignoreModel
        ? null
        : trimmedOrNull(context.definition.team?.defaultModel),
      configOptions: context.definition.team?.defaultConfigOptions ?? null,
    },
    buildDefaultLayer(context),
  ];
  return resolveBindingLayers(layers, context, "team");
}

export function findModelConfigOption(
  options?: SessionConfigOption[] | null,
): SessionConfigOption | null {
  if (!options || options.length === 0) return null;
  const direct = resolveConfigOptionForCommand("model", options);
  if (direct) return direct;
  return (
    options.find((option) => {
      const category = option.category
        ? normalizeConfigOptionKey(option.category)
        : "";
      const id = normalizeConfigOptionKey(option.id);
      const name = normalizeConfigOptionKey(option.name);
      return (
        category === "model" ||
        id === "model" ||
        id === "devinversion" ||
        name === "model"
      );
    }) ?? null
  );
}

/**
 * Mirrors `crates/helix-core/src/service.rs::validate_config_option_value` for a model
 * option: exact value, case-insensitive value, case-insensitive display name, or a
 * unique case-insensitive value/name prefix. Returns the canonical catalog value.
 */
export function resolveCatalogModelChoice(
  modelOption: SessionConfigOption | null | undefined,
  rawValue: string | null | undefined,
): string | null {
  if (!modelOption) return null;
  const clean = trimmedOrNull(rawValue);
  if (!clean) return null;
  if (modelOption.options.length === 0) return clean;
  const options = modelOption.options;
  const exact = options.find((choice) => choice.value === clean);
  if (exact) return exact.value;
  const lower = clean.toLowerCase();
  const byValue = options.find(
    (choice) => choice.value.toLowerCase() === lower,
  );
  if (byValue) return byValue.value;
  const byName = options.filter(
    (choice) => choice.name.toLowerCase() === lower,
  );
  if (byName.length === 1) return byName[0].value;
  if (byName.length > 1) return null;
  const prefixMatches = options.filter(
    (choice) =>
      choice.value.toLowerCase().startsWith(lower) ||
      choice.name.toLowerCase().startsWith(lower),
  );
  return prefixMatches.length === 1 ? prefixMatches[0].value : null;
}

export function displayModelName(
  rawValue: string | null | undefined,
  modelOption: SessionConfigOption | null | undefined,
): string | null {
  const clean = trimmedOrNull(rawValue);
  if (!clean) return null;
  const canonical = resolveCatalogModelChoice(modelOption, clean) ?? clean;
  const choice = modelOption?.options.find(
    (candidate) => candidate.value === canonical,
  );
  return choice?.name ?? canonical;
}

export interface ActorFieldDiagnostics {
  agent: WorkflowValidationDiagnostic[];
  model: WorkflowValidationDiagnostic[];
  config: WorkflowValidationDiagnostic[];
  targetNode: WorkflowValidationDiagnostic[];
}

export interface ActorFieldNames {
  agent?: string;
  agentKind?: string;
  agentName?: string;
  model?: string;
  configOptions?: string;
  targetNodeId?: string;
  targetNodeName?: string;
}

function deriveAgentKindField(agentField: string): string {
  return agentField.endsWith("AgentConnectionId")
    ? `${agentField.slice(0, -"AgentConnectionId".length)}AgentKind`
    : "agentKind";
}

function deriveAgentNameField(agentField: string): string {
  return agentField.endsWith("AgentConnectionId")
    ? `${agentField.slice(0, -"AgentConnectionId".length)}AgentName`
    : "agentName";
}

export function collectActorFieldDiagnostics(
  diagnostics: WorkflowValidationDiagnostic[] | undefined,
  actorPath: string,
  fieldNames?: ActorFieldNames,
  modelOptionId?: string | null,
): ActorFieldDiagnostics {
  const agentField = fieldNames?.agent ?? "agentConnectionId";
  const agentKindField = fieldNames?.agentKind ?? deriveAgentKindField(agentField);
  const agentNameField = fieldNames?.agentName ?? deriveAgentNameField(agentField);
  const modelField = fieldNames?.model ?? "model";
  const configField = fieldNames?.configOptions ?? "configOptions";
  const targetNodeIdField = fieldNames?.targetNodeId ?? "targetNodeId";
  const targetNodeNameField = fieldNames?.targetNodeName ?? "targetNodeName";
  const agentPaths = new Set([
    `${actorPath}.${agentField}`,
    `${actorPath}.${agentKindField}`,
    `${actorPath}.${agentNameField}`,
  ]);
  const targetNodePaths = new Set([
    `${actorPath}.${targetNodeIdField}`,
    `${actorPath}.${targetNodeNameField}`,
  ]);
  const modelPath = `${actorPath}.${modelField}`;
  const configPrefix = `${actorPath}.${configField}.`;
  const agent: WorkflowValidationDiagnostic[] = [];
  const model: WorkflowValidationDiagnostic[] = [];
  const config: WorkflowValidationDiagnostic[] = [];
  const targetNode: WorkflowValidationDiagnostic[] = [];
  for (const diagnostic of diagnostics ?? []) {
    if (agentPaths.has(diagnostic.path)) {
      agent.push(diagnostic);
    } else if (targetNodePaths.has(diagnostic.path)) {
      targetNode.push(diagnostic);
    } else if (diagnostic.path === modelPath) {
      model.push(diagnostic);
    } else if (diagnostic.path.startsWith(configPrefix)) {
      const key = diagnostic.path.slice(configPrefix.length);
      if (isModelConfigOptionKey(key, modelOptionId)) model.push(diagnostic);
      else config.push(diagnostic);
    }
  }
  return { agent, model, config, targetNode };
}

export const NON_PORTABLE_DIAGNOSTIC_CODES = [
  "NON_PORTABLE_AGENT_ID",
  "NON_PORTABLE_TARGET_NODE",
  "NON_PORTABLE_TEAM_PRESET",
] as const;

export function isNonPortableDiagnostic(
  diagnostic: WorkflowValidationDiagnostic | null | undefined,
): boolean {
  if (!diagnostic) return false;
  return (
    diagnostic.code === "NON_PORTABLE_AGENT_ID" ||
    diagnostic.code === "NON_PORTABLE_TARGET_NODE" ||
    diagnostic.code === "NON_PORTABLE_TEAM_PRESET"
  );
}

export function diagnosticsForRoleBinding(
  diagnostics: WorkflowValidationDiagnostic[] | undefined,
  roleKey: string,
): WorkflowValidationDiagnostic[] {
  const prefix = `roles.${roleKey}`;
  return (diagnostics ?? []).filter(
    (diagnostic) =>
      diagnostic.path === prefix || diagnostic.path.startsWith(`${prefix}.`),
  );
}

export function diagnosticsForPathPrefix(
  diagnostics: WorkflowValidationDiagnostic[] | undefined,
  pathPrefix: string,
): WorkflowValidationDiagnostic[] {
  return (diagnostics ?? []).filter(
    (diagnostic) =>
      diagnostic.path === pathPrefix ||
      diagnostic.path.startsWith(`${pathPrefix}.`),
  );
}
