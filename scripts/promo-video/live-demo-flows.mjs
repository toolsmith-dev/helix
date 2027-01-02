/**
 * Live promo flow registry.
 *
 * Maps requested promo views/features to deterministic scripted live UI flows
 * executed by `capture-live-demo.mjs` through headless Chrome/Edge CDP.
 *
 * Each entry declares:
 *   - id: stable flow id used by `--flow`
 *   - slug: output directory and default storyboard scene id
 *   - view: human label for storyboards and capture manifests
 *   - scenario: qa-mock-server scenario that seeds the flow
 *   - aliases: view names / feature phrases accepted by `--views`
 *   - defaultDurationSeconds: suggested clip length for overview planning
 *   - requiresAdvanced (optional, default false): set only when a specific
 *     interaction cannot be reached in Simple mode, and pair it with
 *     `advancedReason`. Capture still starts in Simple mode; the flow itself
 *     enters Advanced mode via `driver.withAdvancedMode(...)` and returns to
 *     Simple mode afterwards where sensible (`returnsToSimple`, default true).
 *   - run(ctx): async runner receiving `{ driver, cdp, theme, flow }`
 *
 * Mode policy: every live demo flow starts in Simple mode, the default Helix
 * experience. Do not switch to Advanced mode for features that work in Simple
 * mode. Flows that genuinely need an Advanced-only interaction must switch
 * explicitly inside the runner and return to Simple mode afterwards where
 * sensible.
 *
 * Per-run custom flows can be authored with `defineLiveFlow` and merged over
 * the built-ins with `createLiveFlowRegistry` (or loaded from an ESM module
 * with `loadFlowsModule`). Capture plans resolve their clips against the
 * merged registry with `resolvePlanFlows`.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runContextSwitchFlow } from "./live-flows/context-switch.mjs";
import {
  runCaptainFlow,
  runChatFlow,
  runInboxFlow,
  runMissionControlFlow,
  runSourceControlFlow,
  runWorkflowsFlow,
} from "./live-flows/overview-core.mjs";
import {
  runAgentConnectionsFlow,
  runAppearanceFlow,
  runAutomationsFlow,
  runBrowserFlow,
  runMemoryFlow,
  runRemoteWorkersFlow,
  runSkillsMacrosFlow,
  runTerminalFlow,
  runThemeGeneratorFlow,
  runWorktreesFlow,
} from "./live-flows/overview-settings.mjs";

const RAW_LIVE_FLOWS = [
  {
    id: "context-switch",
    slug: "context-switch",
    view: "Live Context Switch",
    scenario: "live-context-switch",
    description:
      "Switch models mid-session with a context handoff, confirm the transfer mode, and continue the same thread.",
    aliases: [
      "context switch",
      "model handoff",
      "model switch",
      "switch models",
      "handoff",
    ],
    defaultDurationSeconds: 16,
    run: runContextSwitchFlow,
  },
  {
    id: "chat",
    slug: "chat",
    view: "Unified Chat & Workspace Sessions",
    scenario: "live-overview",
    description:
      "Open a seeded workspace session, send a follow-up prompt, and show the assistant reply in the unified chat workspace.",
    aliases: [
      "chat",
      "unified chat",
      "workspace sessions",
      "workspace session",
      "sessions",
      "chat sessions",
      "unified chat and workspace sessions",
    ],
    defaultDurationSeconds: 8,
    run: runChatFlow,
  },
  {
    id: "captain",
    slug: "captain",
    view: "Captain & Workspace Captain",
    scenario: "live-overview",
    description:
      "Open the Workspace Captain chat, expand the Active Workstreams drawer, and show parallel workstream cards.",
    aliases: [
      "captain",
      "captains",
      "workspace captain",
      "project captain",
      "captain workstreams",
      "active workstreams",
    ],
    defaultDurationSeconds: 7,
    run: runCaptainFlow,
  },
  {
    id: "mission-control",
    slug: "mission-control",
    view: "Mission Control",
    scenario: "live-overview",
    description:
      "Open Mission Control, show project cards and the Needs You strip, then switch to the table layout.",
    aliases: ["mission control", "mission control board", "control board"],
    defaultDurationSeconds: 7,
    run: runMissionControlFlow,
  },
  {
    id: "workflows",
    slug: "workflows",
    view: "Workflows: Library, Editor & Run",
    scenario: "live-overview",
    description:
      "Browse the Workflow library, open the Feature Ship DAG editor, type a run prompt, and launch the workflow run into the Teamwork board.",
    aliases: [
      "workflows",
      "workflow",
      "workflow library",
      "workflow editor",
      "workflow run",
      "workflows library editor run",
    ],
    defaultDurationSeconds: 10,
    run: runWorkflowsFlow,
  },
  {
    id: "inbox",
    slug: "inbox",
    view: "Inbox & Needs Attention",
    scenario: "live-overview",
    description:
      "Open the Inbox action-needed queue with approval cards, then switch to the notifications feed.",
    aliases: [
      "inbox",
      "needs attention",
      "needs you",
      "approvals",
      "approval gates",
      "action needed",
      "notifications",
    ],
    defaultDurationSeconds: 7,
    run: runInboxFlow,
  },
  {
    id: "source-control",
    slug: "source-control",
    view: "Pull Requests & Issues",
    scenario: "live-overview",
    description:
      "Open a seeded pull request detail, then switch to Issues and preview an issue with its metadata and linked work.",
    aliases: [
      "pull requests",
      "pull request",
      "prs",
      "prs and issues",
      "prs issues",
      "issues",
      "issues and work items",
      "issues work items",
      "source control",
    ],
    defaultDurationSeconds: 8,
    run: runSourceControlFlow,
  },
  {
    id: "automations",
    slug: "automations",
    view: "Automations & Webhooks",
    scenario: "live-overview",
    description:
      "Open Settings Automations, show seeded schedule and webhook automations, and pause then re-enable one.",
    aliases: [
      "automations",
      "automation",
      "scheduled tasks",
      "webhooks",
      "automations and webhooks",
    ],
    defaultDurationSeconds: 7,
    run: runAutomationsFlow,
  },
  {
    id: "skills-macros",
    slug: "skills-macros",
    view: "Skills & Chat Macros",
    scenario: "live-overview",
    description:
      "Show seeded Agent Skills, toggle one skill, switch to Chat Macros, and open a macro editor dialog.",
    aliases: [
      "skills",
      "macros",
      "skills and macros",
      "skills macros",
      "agent skills",
      "chat macros",
    ],
    defaultDurationSeconds: 8,
    run: runSkillsMacrosFlow,
  },
  {
    id: "memory",
    slug: "memory",
    view: "Memory Explorer",
    scenario: "live-overview",
    description:
      "Open Memory Explorer from Settings, show seeded memories, add a new memory, and show it persisted in the list.",
    aliases: ["memory", "memory explorer", "agent memory"],
    defaultDurationSeconds: 8,
    run: runMemoryFlow,
  },
  {
    id: "browser",
    slug: "browser",
    view: "Integrated Browser",
    scenario: "live-overview",
    description:
      "Send the /browse command from Simple mode to open the integrated browser at a URL, then click the rendered viewport and show the agent cursor.",
    aliases: ["browser", "integrated browser", "browser panel"],
    defaultDurationSeconds: 8,
    run: runBrowserFlow,
  },
  {
    id: "terminal",
    slug: "terminal",
    view: "Terminal",
    scenario: "live-overview",
    description:
      "Open the session terminal panel, show a seeded PowerShell session, and open a second terminal tab.",
    aliases: ["terminal", "terminals", "pty"],
    defaultDurationSeconds: 6,
    run: runTerminalFlow,
  },
  {
    id: "worktrees",
    slug: "worktrees",
    view: "Worktrees",
    scenario: "live-overview",
    description:
      "Open Settings Worktrees, show worktree storage metrics, and clean merged worktrees through the confirm dialog.",
    aliases: ["worktrees", "worktree", "worktree storage"],
    defaultDurationSeconds: 7,
    run: runWorktreesFlow,
  },
  {
    id: "remote-workers",
    slug: "remote-workers",
    view: "Remote Workers",
    scenario: "live-overview",
    description:
      "Open Settings Worker Nodes, show the seeded remote node with live telemetry, and open its edit dialog.",
    aliases: [
      "remote workers",
      "remote worker",
      "worker nodes",
      "worker node",
      "workers",
    ],
    defaultDurationSeconds: 6,
    run: runRemoteWorkersFlow,
  },
  {
    id: "agent-connections",
    slug: "agent-connections",
    view: "Agent Connections",
    scenario: "live-overview",
    description:
      "Open Settings ACP Agents, show the configured Claude Code connection, and scan for installed agents.",
    aliases: [
      "agent connections",
      "agent connection",
      "acp agents",
      "agent providers",
      "agents",
    ],
    defaultDurationSeconds: 6,
    run: runAgentConnectionsFlow,
  },
  {
    id: "appearance",
    slug: "appearance",
    view: "Appearance Settings",
    scenario: "live-overview",
    description:
      "Open Settings Appearance, switch to a theme preset, apply an accent color, and return to the preset cards.",
    aliases: [
      "appearance",
      "appearance settings",
      "theme presets",
      "color mode",
      "accent color",
    ],
    defaultDurationSeconds: 7,
    run: runAppearanceFlow,
  },
  {
    id: "theme-generator",
    slug: "theme-generator",
    view: "Theme Generator",
    scenario: "live-overview",
    description:
      "Open the Custom Theme editor, describe a theme in the AI Theme Designer, generate a palette with live preview, and save and apply it.",
    aliases: [
      "theme generator",
      "theme designer",
      "ai theme designer",
      "custom themes",
      "custom theme",
    ],
    defaultDurationSeconds: 10,
    run: runThemeGeneratorFlow,
  },
];

export const LIVE_CAPTURE_MODE_POLICY = {
  startMode: "simple",
  rule:
    "Every live demo flow starts in Simple mode, the default Helix experience. Only switch to Advanced mode for an interaction that Simple mode cannot expose, and return to Simple mode afterwards where sensible.",
};

const LIVE_FLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanFlowStringList(value, label, flowId) {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid live flow "${flowId}": \`${label}\` must be an array of strings`);
  }
  const result = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new Error(`Invalid live flow "${flowId}": \`${label}\` must contain only non-empty strings`);
    }
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Validate and normalize a live flow definition (or a metadata override of an
 * existing flow when `base` is provided). Every flow starts in Simple mode and
 * mode metadata is normalized through the existing capture mode policy.
 */
export function defineLiveFlow(definition, { base = null } = {}) {
  if (!isPlainObject(definition)) {
    throw new Error("Invalid live flow: definition must be an object");
  }
  const source = {};
  if (base && isPlainObject(base)) {
    for (const [key, value] of Object.entries(base)) source[key] = value;
  }
  for (const [key, value] of Object.entries(definition)) {
    if (value !== undefined) source[key] = value;
  }

  const rawId = typeof source.id === "string" ? source.id.trim() : "";
  if (!rawId) {
    throw new Error('Invalid live flow: missing required non-empty string "id"');
  }
  if (!LIVE_FLOW_ID_PATTERN.test(rawId)) {
    throw new Error(
      `Invalid live flow "${rawId}": "id" must use lowercase letters, digits, or hyphens`,
    );
  }

  const rawSlug = source.slug === undefined ? rawId : source.slug;
  if (typeof rawSlug !== "string" || rawSlug.trim() === "") {
    throw new Error(`Invalid live flow "${rawId}": "slug" must be a non-empty string`);
  }
  const slug = rawSlug.trim();
  if (!LIVE_FLOW_ID_PATTERN.test(slug)) {
    throw new Error(
      `Invalid live flow "${rawId}": "slug" must use lowercase letters, digits, or hyphens`,
    );
  }

  if (typeof source.view !== "string" || source.view.trim() === "") {
    throw new Error(`Invalid live flow "${rawId}": missing required non-empty string "view"`);
  }
  const view = source.view.trim();

  if (typeof source.scenario !== "string" || source.scenario.trim() === "") {
    throw new Error(`Invalid live flow "${rawId}": missing required non-empty string "scenario"`);
  }
  const scenario = source.scenario.trim();

  if (source.description !== undefined && typeof source.description !== "string") {
    throw new Error(`Invalid live flow "${rawId}": "description" must be a string`);
  }
  const description =
    typeof source.description === "string" && source.description.trim() !== ""
      ? source.description.trim()
      : view;

  const aliases =
    source.aliases === undefined ? [] : cleanFlowStringList(source.aliases, "aliases", rawId);

  const defaultDurationSeconds =
    source.defaultDurationSeconds === undefined ? 8 : source.defaultDurationSeconds;
  if (
    typeof defaultDurationSeconds !== "number" ||
    !Number.isFinite(defaultDurationSeconds) ||
    defaultDurationSeconds <= 0
  ) {
    throw new Error(
      `Invalid live flow "${rawId}": "defaultDurationSeconds" must be a positive number`,
    );
  }

  if (source.requiresAdvanced !== undefined && typeof source.requiresAdvanced !== "boolean") {
    throw new Error(`Invalid live flow "${rawId}": "requiresAdvanced" must be a boolean`);
  }
  const requiresAdvanced = source.requiresAdvanced === true;
  let advancedReason = null;
  if (requiresAdvanced) {
    if (typeof source.advancedReason !== "string" || source.advancedReason.trim() === "") {
      throw new Error(
        `Invalid live flow "${rawId}": "requiresAdvanced: true" requires a non-empty "advancedReason"`,
      );
    }
    advancedReason = source.advancedReason.trim();
  }

  if (source.returnsToSimple !== undefined && typeof source.returnsToSimple !== "boolean") {
    throw new Error(`Invalid live flow "${rawId}": "returnsToSimple" must be a boolean`);
  }
  const returnsToSimple = source.returnsToSimple !== false;

  const milestones =
    source.milestones === undefined
      ? []
      : cleanFlowStringList(source.milestones, "milestones", rawId);

  if (typeof source.run !== "function") {
    throw new Error(
      `Invalid live flow "${rawId}": missing required run({ driver, cdp, theme, flow }) function`,
    );
  }

  return {
    ...source,
    id: rawId,
    slug,
    view,
    scenario,
    description,
    aliases,
    defaultDurationSeconds,
    requiresAdvanced,
    advancedReason,
    returnsToSimple,
    milestones,
    entryMode: LIVE_CAPTURE_MODE_POLICY.startMode,
    run: source.run,
  };
}

export const LIVE_FLOWS = RAW_LIVE_FLOWS.map((flow) => defineLiveFlow(flow));

const LIVE_FLOW_BY_ID = new Map(LIVE_FLOWS.map((flow) => [flow.id, flow]));

/** Return the capture mode plan for a flow (starting mode plus any Advanced use). */
export function getFlowModePlan(flow) {
  const requiresAdvanced = flow?.requiresAdvanced === true;
  return {
    entryMode: LIVE_CAPTURE_MODE_POLICY.startMode,
    requiresAdvanced,
    advancedReason: requiresAdvanced ? (flow?.advancedReason ?? null) : null,
    returnsToSimple: flow?.returnsToSimple !== false,
  };
}

/** Normalize a view/alias phrase for matching. */
export function normalizePhrase(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function flowMatchKeys(flow) {
  return [
    flow.id,
    flow.slug,
    flow.view,
    ...(Array.isArray(flow.aliases) ? flow.aliases : []),
  ]
    .map(normalizePhrase)
    .filter(Boolean);
}

/** Return flow metadata without runner functions (safe for logs/tests). */
export function listLiveFlows(flows = LIVE_FLOWS) {
  return flows.map(({ run: _run, ...meta }) => ({
    ...meta,
    aliases: [...meta.aliases],
    milestones: [...(meta.milestones ?? [])],
  }));
}

function resolveFlowFromList(flows, byId, value) {
  const raw = String(value ?? "").trim();
  const query = normalizePhrase(value);
  if (!raw && !query) return null;
  const byIdHit = byId.get(raw);
  if (byIdHit) return byIdHit;
  const exact = flows.filter((flow) => flowMatchKeys(flow).includes(query));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    return exact.find((flow) => flow.id === query) ?? null;
  }
  return null;
}

/** Resolve a flow id, slug, view, or alias to a single flow entry. */
export function getLiveFlow(value) {
  return resolveFlowFromList(LIVE_FLOWS, LIVE_FLOW_BY_ID, value);
}

/** Return match keys for a flow (exported for tests). */
export function getFlowMatchKeys(flow) {
  return flowMatchKeys(flow);
}

function matchFlowsForViewInList(view, flows) {
  const query = normalizePhrase(view);
  if (!query) return [];
  const exact = flows.filter((flow) => flowMatchKeys(flow).includes(query));
  if (exact.length > 0) return exact;
  const padded = ` ${query} `;
  return flows.filter((flow) =>
    flowMatchKeys(flow)
      .filter((key) => key.length >= 3)
      .some((key) => padded.includes(` ${key} `)),
  );
}

function resolveFlowsForViewsInList(viewsInput, flows) {
  const rawEntries = Array.isArray(viewsInput)
    ? viewsInput
    : String(viewsInput ?? "").split(/[,\n;]+/);
  const entries = rawEntries.map((entry) => String(entry).trim()).filter(Boolean);
  const resolved = [];
  const seen = new Set();
  const unmatched = [];
  for (const entry of entries) {
    const matched = matchFlowsForViewInList(entry, flows);
    if (matched.length === 0) {
      unmatched.push(entry);
      continue;
    }
    for (const flow of matched) {
      if (seen.has(flow.id)) continue;
      seen.add(flow.id);
      resolved.push(flow);
    }
  }
  return { flows: resolved, unmatched };
}

/**
 * Resolve a comma/newline-separated views input into an ordered, deduplicated
 * list of live flows plus any entries that matched no flow.
 */
export function resolveFlowsForViews(viewsInput) {
  return resolveFlowsForViewsInList(viewsInput, LIVE_FLOWS);
}

/**
 * Build a per-run flow registry by merging custom flows over the built-ins.
 * A custom flow with an existing id overrides that built-in for this run only;
 * omitting `run` on an override reuses the built-in runner (metadata-only
 * override). Custom flows are validated with `defineLiveFlow`.
 */
export function createLiveFlowRegistry(extraFlows = []) {
  if (extraFlows === undefined || extraFlows === null) extraFlows = [];
  if (!Array.isArray(extraFlows)) {
    throw new Error("Invalid custom flows: expected an array of flow definitions");
  }
  const byId = new Map(LIVE_FLOWS.map((flow) => [flow.id, flow]));
  const customIds = new Set();
  extraFlows.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid live flow at index ${index}: definition must be an object`);
    }
    const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!rawId) {
      throw new Error(`Invalid live flow at index ${index}: missing required non-empty string "id"`);
    }
    const base = byId.get(rawId) ?? null;
    const flow = defineLiveFlow(raw, { base });
    for (const existing of byId.values()) {
      if (existing.id !== flow.id && existing.slug === flow.slug) {
        throw new Error(
          `Invalid live flow "${flow.id}": slug "${flow.slug}" is already used by flow "${existing.id}"`,
        );
      }
    }
    byId.set(flow.id, flow);
    customIds.add(flow.id);
  });
  const flows = [...byId.values()];
  const registryById = new Map(flows.map((flow) => [flow.id, flow]));
  return {
    flows,
    isCustom(id) {
      return customIds.has(id);
    },
    listFlows() {
      return listLiveFlows(flows);
    },
    getFlow(value) {
      return resolveFlowFromList(flows, registryById, value);
    },
    resolveFlowsForViews(viewsInput) {
      return resolveFlowsForViewsInList(viewsInput, flows);
    },
    formatListing() {
      return formatFlowListing(flows);
    },
  };
}

const nativeRequire = (() => {
  try {
    const builtin =
      typeof process.getBuiltinModule === "function"
        ? process.getBuiltinModule("node:module")
        : null;
    return builtin?.createRequire ? builtin.createRequire(import.meta.url) : null;
  } catch {
    return null;
  }
})();

/**
 * Load a per-run custom flows ESM module. Accepts a module that default-exports
 * an array of flow definitions or exports a named `flows` array.
 */
export async function loadFlowsModule(modulePath) {
  const rawPath = String(modulePath ?? "").trim();
  if (!rawPath) throw new Error("loadFlowsModule requires a module path");
  const resolved = path.resolve(rawPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Flows module not found: ${resolved}`);
  }
  if (!fs.statSync(resolved).isFile()) {
    throw new Error(`Flows module is not a file: ${resolved}`);
  }
  let mod;
  try {
    mod = await import(/* @vite-ignore */ pathToFileURL(resolved).href);
  } catch (importError) {
    if (!nativeRequire) {
      throw new Error(
        `Failed to load flows module ${resolved}: ${importError instanceof Error ? importError.message : String(importError)}`,
      );
    }
    try {
      mod = nativeRequire(resolved);
    } catch (requireError) {
      throw new Error(
        `Failed to load flows module ${resolved}: ${requireError instanceof Error ? requireError.message : String(requireError)}`,
      );
    }
  }
  const exported = mod.default !== undefined ? mod.default : mod.flows;
  if (!Array.isArray(exported)) {
    throw new Error(
      `Flows module ${resolved} must default-export an array of flows or export a named \`flows\` array`,
    );
  }
  return exported;
}

/** Validate the top-level shape of a capture plan JSON object. */
export function validateCapturePlan(plan) {
  if (!isPlainObject(plan)) {
    throw new Error("Invalid capture plan: expected a JSON object");
  }
  if (!Array.isArray(plan.clips)) {
    throw new Error("Invalid capture plan: `clips` must be an array");
  }
  if (plan.clips.length === 0) {
    throw new Error("Invalid capture plan: `clips` must contain at least one clip");
  }
  getPlanUnsupported(plan);
  return plan;
}

/**
 * Normalize optional `unsupported` entries from a capture plan into strings
 * recorded in the combined capture manifest (`unsupported_views`).
 */
export function getPlanUnsupported(plan) {
  if (!plan || !Array.isArray(plan.unsupported)) return [];
  return plan.unsupported.map((item, index) => {
    if (typeof item === "string" && item.trim() !== "") return item.trim();
    if (isPlainObject(item) && typeof item.view === "string" && item.view.trim() !== "") {
      const view = item.view.trim();
      const reason = typeof item.reason === "string" ? item.reason.trim() : "";
      return reason ? `${view}: ${reason}` : view;
    }
    throw new Error(
      `Invalid capture plan: unsupported[${index}] must be a non-empty string or { view, reason }`,
    );
  });
}

function cleanPlanStringList(value, label, position) {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid capture plan: clip ${position} \`${label}\` must be an array of strings`);
  }
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new Error(
        `Invalid capture plan: clip ${position} \`${label}\` must contain only non-empty strings`,
      );
    }
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/**
 * Resolve capture plan entries in explicit plan order against a flow registry.
 * Throws on unknown flows, duplicate flows, or invalid per-clip overrides.
 */
export function resolvePlanFlows(plan, registry = createLiveFlowRegistry([])) {
  validateCapturePlan(plan);
  const entries = [];
  const seen = new Set();
  plan.clips.forEach((clip, index) => {
    const position = index + 1;
    if (!isPlainObject(clip)) {
      throw new Error(`Invalid capture plan: clip ${position} must be an object`);
    }
    const flowRef = typeof clip.flow === "string" ? clip.flow.trim() : "";
    if (!flowRef) {
      throw new Error(`Invalid capture plan: clip ${position} requires a non-empty \`flow\` string`);
    }
    const flow = registry.getFlow(flowRef);
    if (!flow) {
      throw new Error(
        `Unknown plan flow "${flowRef}" (clip ${position}; supported: ${registry.flows.map((item) => item.id).join(", ")})`,
      );
    }
    if (seen.has(flow.id)) {
      throw new Error(`Invalid capture plan: duplicate flow "${flow.id}" at clip ${position}`);
    }
    seen.add(flow.id);

    let scenario = null;
    if (clip.scenario !== undefined && clip.scenario !== null) {
      if (typeof clip.scenario !== "string" || clip.scenario.trim() === "") {
        throw new Error(
          `Invalid capture plan: clip ${position} \`scenario\` must be a non-empty string`,
        );
      }
      scenario = clip.scenario.trim();
    }

    let pace = null;
    if (clip.pace !== undefined && clip.pace !== null) {
      if (
        typeof clip.pace !== "number" ||
        !Number.isFinite(clip.pace) ||
        clip.pace < 0.25 ||
        clip.pace > 3
      ) {
        throw new Error(
          `Invalid capture plan: clip ${position} \`pace\` must be a number 0.25-3`,
        );
      }
      pace = clip.pace;
    }

    const readTrim = (field) => {
      const value = clip[field];
      if (value === undefined || value === null) return null;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(
          `Invalid capture plan: clip ${position} \`${field}\` must be a non-negative number`,
        );
      }
      return Number(value.toFixed(3));
    };
    const trimStartSeconds = readTrim("trimStartSeconds");
    const trimEndSeconds = readTrim("trimEndSeconds");
    if (
      trimStartSeconds !== null &&
      trimEndSeconds !== null &&
      trimStartSeconds >= trimEndSeconds
    ) {
      throw new Error(
        `Invalid capture plan: clip ${position} trimStartSeconds must be less than trimEndSeconds`,
      );
    }

    let aliases = null;
    if (clip.aliases !== undefined && clip.aliases !== null) {
      aliases = [
        ...new Set([
          ...flow.aliases,
          ...cleanPlanStringList(clip.aliases, "aliases", position),
        ]),
      ];
    }

    let label = null;
    if (clip.label !== undefined && clip.label !== null) {
      if (typeof clip.label !== "string") {
        throw new Error(`Invalid capture plan: clip ${position} \`label\` must be a string`);
      }
      label = clip.label.trim() || null;
    }
    let note = null;
    if (clip.note !== undefined && clip.note !== null) {
      if (typeof clip.note !== "string") {
        throw new Error(`Invalid capture plan: clip ${position} \`note\` must be a string`);
      }
      note = clip.note.trim() || null;
    }

    entries.push({
      flow,
      flowId: flow.id,
      custom: registry.isCustom(flow.id),
      scenario,
      pace,
      trimStartSeconds,
      trimEndSeconds,
      aliases,
      label,
      note,
    });
  });
  return entries;
}

/**
 * Suggest a trim window inside a raw screencast clip based on interaction
 * milestones. The lead-in keeps the click/action that produced the first
 * milestone in frame; the tail keeps the final result state visible.
 */
export function computeSuggestedTrim({
  milestones = [],
  clipDurationSeconds,
  leadInSeconds = 1.4,
  tailSeconds = 0.5,
  minDurationSeconds = 1,
} = {}) {
  if (!Number.isFinite(clipDurationSeconds) || clipDurationSeconds <= 0) {
    throw new Error("computeSuggestedTrim requires a positive clipDurationSeconds");
  }
  const times = (Array.isArray(milestones) ? milestones : [])
    .map((entry) => Number(entry?.atSeconds))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);

  let startSeconds = 0;
  let endSeconds = clipDurationSeconds;
  if (times.length > 0) {
    startSeconds = Math.max(
      0,
      Math.min(clipDurationSeconds, times[0] - leadInSeconds),
    );
    endSeconds = Math.max(
      startSeconds,
      Math.min(clipDurationSeconds, times[times.length - 1] + tailSeconds),
    );
  }
  if (endSeconds - startSeconds < minDurationSeconds) {
    endSeconds = Math.min(clipDurationSeconds, startSeconds + minDurationSeconds);
    if (endSeconds - startSeconds < minDurationSeconds) {
      startSeconds = Math.max(0, endSeconds - minDurationSeconds);
    }
  }
  const round3 = (value) => Number(value.toFixed(3));
  const start = round3(startSeconds);
  const end = round3(endSeconds);
  return {
    startSeconds: start,
    endSeconds: end,
    durationSeconds: round3(end - start),
  };
}

/** Human-readable flow listing used by `--list-flows` and docs. */
export function formatFlowListing(flows = LIVE_FLOWS) {
  const lines = ["Available live flows:"];
  for (const flow of flows) {
    const modeLabel = flow.requiresAdvanced
      ? `simple -> advanced${flow.returnsToSimple ? " -> simple" : ""}`
      : "simple";
    lines.push(
      `  ${flow.id.padEnd(18)} ${flow.view} (scenario: ${flow.scenario}, ~${flow.defaultDurationSeconds}s, mode: ${modeLabel})`,
    );
    lines.push(`    aliases: ${flow.aliases.join(", ")}`);
  }
  return lines.join("\n");
}
