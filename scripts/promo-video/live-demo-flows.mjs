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
 */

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

/** Normalize flow mode metadata and enforce the Simple-mode start policy. */
function normalizeFlowEntry(flow) {
  return {
    ...flow,
    entryMode: LIVE_CAPTURE_MODE_POLICY.startMode,
    requiresAdvanced: flow.requiresAdvanced === true,
    advancedReason:
      flow.requiresAdvanced === true ? (flow.advancedReason ?? null) : null,
    returnsToSimple: flow.returnsToSimple !== false,
  };
}

export const LIVE_FLOWS = RAW_LIVE_FLOWS.map(normalizeFlowEntry);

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
export function listLiveFlows() {
  return LIVE_FLOWS.map(({ run: _run, ...meta }) => ({
    ...meta,
    aliases: [...meta.aliases],
  }));
}

/** Resolve a flow id, slug, view, or alias to a single flow entry. */
export function getLiveFlow(value) {
  const query = normalizePhrase(value);
  if (!query) return null;
  const byId = LIVE_FLOW_BY_ID.get(String(value).trim());
  if (byId) return byId;
  const exact = LIVE_FLOWS.filter((flow) => flowMatchKeys(flow).includes(query));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    return exact.find((flow) => flow.id === query) ?? null;
  }
  return null;
}

/** Return match keys for a flow (exported for tests). */
export function getFlowMatchKeys(flow) {
  return flowMatchKeys(flow);
}

function matchFlowsForView(view) {
  const query = normalizePhrase(view);
  if (!query) return [];
  const exact = LIVE_FLOWS.filter((flow) => flowMatchKeys(flow).includes(query));
  if (exact.length > 0) return exact;
  const padded = ` ${query} `;
  return LIVE_FLOWS.filter((flow) =>
    flowMatchKeys(flow)
      .filter((key) => key.length >= 3)
      .some((key) => padded.includes(` ${key} `)),
  );
}

/**
 * Resolve a comma/newline-separated views input into an ordered, deduplicated
 * list of live flows plus any entries that matched no flow.
 */
export function resolveFlowsForViews(viewsInput) {
  const rawEntries = Array.isArray(viewsInput)
    ? viewsInput
    : String(viewsInput ?? "").split(/[,\n;]+/);
  const entries = rawEntries.map((entry) => String(entry).trim()).filter(Boolean);
  const flows = [];
  const seen = new Set();
  const unmatched = [];
  for (const entry of entries) {
    const matched = matchFlowsForView(entry);
    if (matched.length === 0) {
      unmatched.push(entry);
      continue;
    }
    for (const flow of matched) {
      if (seen.has(flow.id)) continue;
      seen.add(flow.id);
      flows.push(flow);
    }
  }
  return { flows, unmatched };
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
export function formatFlowListing() {
  const lines = ["Available live flows:"];
  for (const flow of LIVE_FLOWS) {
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
