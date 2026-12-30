import type {
  AgentConnection,
  LoopAgentSpec,
  SessionConfigOption,
  TeamPreset,
  TeamRoleConfig,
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

export interface EffectiveBindingContext {
  definition: WorkflowDefinition;
  teamPresets?: TeamPreset[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
}

export interface EffectiveAgentModelBinding {
  roleKey: string;
  agentConnectionId: string | null;
  /** Raw agent reference declared by the winning layer (id or connection name). */
  agentRef: string | null;
  agentName: string | null;
  agentSource: WorkflowBindingSource;
  /** Explicit model declared by the winning layer (runtime/default agent defaults included). */
  model: string | null;
  modelSource: WorkflowBindingSource;
  /** True only for a workflow/step/role/preset/team-declared model (not runtime defaults). */
  modelExplicit: boolean;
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

export function sanitizeRoleBinding(
  binding: WorkflowRoleBinding,
): WorkflowRoleBinding | null {
  const result: WorkflowRoleBinding = {};
  const agent = trimmedOrNull(binding.agentConnectionId);
  if (agent) result.agentConnectionId = agent;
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

function resolveAgentReference(
  agentConnections: AgentConnection[] | undefined,
  rawRef: string,
): { id: string; name: string } {
  const list = agentConnections ?? [];
  const byId = list.find((agent) => agent.id === rawRef);
  if (byId) return { id: byId.id, name: byId.name };
  const matches = list.filter((agent) => agent.name.trim() === rawRef);
  if (matches.length === 1) return { id: matches[0].id, name: matches[0].name };
  return { id: rawRef, name: rawRef };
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
  model: string | null;
  configOptions?: Record<string, string> | null;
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
    model: modelFromConfigOptions(defaultConfig),
    configOptions: defaultConfig,
  };
}

function resolveBindingLayers(
  layers: BindingLayer[],
  context: EffectiveBindingContext,
  roleKey: string,
): EffectiveAgentModelBinding {
  let agentRef: string | null = null;
  let agentSource: WorkflowBindingSource = "default";
  for (const layer of layers) {
    const candidate = trimmedOrNull(layer.agentConnectionId);
    if (candidate) {
      agentRef = candidate;
      agentSource = layer.source;
      break;
    }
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

  const resolvedAgent = agentRef
    ? resolveAgentReference(context.agentConnections, agentRef)
    : null;

  return {
    roleKey,
    agentConnectionId: resolvedAgent?.id ?? null,
    agentRef,
    agentName: resolvedAgent?.name ?? null,
    agentSource: resolvedAgent ? agentSource : "default",
    model: model ?? null,
    modelSource: model ? modelSource : "default",
    modelExplicit: Boolean(model && modelSource !== "default"),
  };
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
      model: null,
      configOptions: presetRole.configOptions,
    });
  }
  layers.push({
    source: "team",
    agentConnectionId: trimmedOrNull(
      context.definition.team?.defaultAgentConnectionId,
    ),
    model: trimmedOrNull(context.definition.team?.defaultModel),
    configOptions: null,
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
      model: options?.ignoreModel ? null : trimmedOrNull(spec.model),
      configOptions: options?.ignoreModel
        ? stripModelConfigOptions(spec.configOptions)
        : spec.configOptions,
    });
  }
  layers.push({
    source: "step",
    agentConnectionId: trimmedOrNull(step.agentConnectionId),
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
      model: options?.ignoreModel
        ? null
        : trimmedOrNull(context.definition.team?.defaultModel),
      configOptions: null,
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
  const byName = options.find((choice) => choice.name.toLowerCase() === lower);
  if (byName) return byName.value;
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
}

export function collectActorFieldDiagnostics(
  diagnostics: WorkflowValidationDiagnostic[] | undefined,
  actorPath: string,
  fieldNames?: { agent?: string; model?: string; configOptions?: string },
  modelOptionId?: string | null,
): ActorFieldDiagnostics {
  const agentField = fieldNames?.agent ?? "agentConnectionId";
  const modelField = fieldNames?.model ?? "model";
  const configField = fieldNames?.configOptions ?? "configOptions";
  const agentPath = `${actorPath}.${agentField}`;
  const modelPath = `${actorPath}.${modelField}`;
  const configPrefix = `${actorPath}.${configField}.`;
  const agent: WorkflowValidationDiagnostic[] = [];
  const model: WorkflowValidationDiagnostic[] = [];
  const config: WorkflowValidationDiagnostic[] = [];
  for (const diagnostic of diagnostics ?? []) {
    if (diagnostic.path === agentPath) {
      agent.push(diagnostic);
    } else if (diagnostic.path === modelPath) {
      model.push(diagnostic);
    } else if (diagnostic.path.startsWith(configPrefix)) {
      const key = diagnostic.path.slice(configPrefix.length);
      if (isModelConfigOptionKey(key, modelOptionId)) model.push(diagnostic);
      else config.push(diagnostic);
    }
  }
  return { agent, model, config };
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
