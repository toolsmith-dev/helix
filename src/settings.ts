import type { ContextTransferDefault } from "./types";

export type { ContextTransferDefault };

const VALID_CONTEXT_TRANSFER_DEFAULTS: ReadonlySet<string> = new Set([
  "ask",
  "compacted",
  "recent",
  "full",
  "fresh",
]);

function parseContextTransferDefault(value: unknown): ContextTransferDefault {
  if (typeof value === "string" && VALID_CONTEXT_TRANSFER_DEFAULTS.has(value)) {
    return value as ContextTransferDefault;
  }
  return DEFAULT_SETTINGS.contextTransferDefault;
}

export type SoundAlertPreset = "soft-chime" | "crisp-ping" | "subtle-pop";

export const SOUND_ALERT_PRESETS: readonly SoundAlertPreset[] = [
  "soft-chime",
  "crisp-ping",
  "subtle-pop",
] as const;

const VALID_SOUND_ALERT_PRESETS: ReadonlySet<string> = new Set(
  SOUND_ALERT_PRESETS,
);

function parseSoundAlertPreset(value: unknown): SoundAlertPreset {
  if (typeof value === "string" && VALID_SOUND_ALERT_PRESETS.has(value)) {
    return value as SoundAlertPreset;
  }
  return DEFAULT_SETTINGS.soundAlertPreset;
}

function parseSoundAlertVolume(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(1, Math.max(0, value));
  }
  return DEFAULT_SETTINGS.soundAlertVolume;
}

export const DEFAULT_MAX_CONCURRENT_LOCAL_WORKSTREAMS = 3;
export const MIN_CONCURRENT_LOCAL_WORKSTREAMS = 1;
export const MAX_CONCURRENT_LOCAL_WORKSTREAMS = 12;
export const DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS = 10;
export const MIN_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS = 0;
export const MAX_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS = 1000;
export const DEFAULT_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS = 300;
export const MIN_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS = 5;
export const MAX_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS = 86400;
export const DEFAULT_CAPTAIN_THIN_ROUTER_GUARDRAIL_ENABLED = true;
export const DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT = 6;
export const MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT = 1;
export const MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT = 100;
export const DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT = 20;
export const MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT = 1;
export const MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT = 200;
export const DEFAULT_CAPTAIN_THIN_ROUTER_DELEGATION_REMINDER_ONLY = false;
export const DEFAULT_RESOURCE_GUARD_MAX_RAM_PERCENT = 85;
export const DEFAULT_RESOURCE_GUARD_MAX_CPU_PERCENT = 90;
export const DEFAULT_RESOURCE_GUARD_MIN_FREE_DISK_GB = 10;
export const DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES = true;
export const DEFAULT_LOW_DISK_SPACE_WARNING_GB = 15;
export const MAX_LOW_DISK_SPACE_WARNING_GB = 1000;

function parseMaxConcurrentLocalWorkstreams(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(
      MAX_CONCURRENT_LOCAL_WORKSTREAMS,
      Math.max(MIN_CONCURRENT_LOCAL_WORKSTREAMS, Math.round(value)),
    );
  }
  return DEFAULT_MAX_CONCURRENT_LOCAL_WORKSTREAMS;
}

function parseMaxConsecutiveAutonomousWakeups(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(
      MAX_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
      Math.max(MIN_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS, Math.round(value)),
    );
  }
  return DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS;
}

function parseCaptainHeartbeatIntervalSeconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(
      MAX_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
      Math.max(MIN_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS, Math.round(value)),
    );
  }
  return DEFAULT_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS;
}

function parseCaptainThinRouterSoftToolLimit(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(
      MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
      Math.max(MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT, Math.round(value)),
    );
  }
  return DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT;
}

function parseCaptainThinRouterHardToolLimit(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(
      MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
      Math.max(MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT, Math.round(value)),
    );
  }
  return DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT;
}

function parseResourceGuardPercent(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(100, Math.max(0, Math.round(value)));
  }
  return fallback;
}

function parseLowDiskSpaceWarningGb(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(MAX_LOW_DISK_SPACE_WARNING_GB, Math.max(0, Math.round(value)));
  }
  return DEFAULT_LOW_DISK_SPACE_WARNING_GB;
}

function parseResourceGuardMinFreeDiskGb(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(MAX_LOW_DISK_SPACE_WARNING_GB, Math.max(0, Math.round(value)));
  }
  return DEFAULT_RESOURCE_GUARD_MIN_FREE_DISK_GB;
}

function parseOptionalTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawVal !== "string") continue;
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val) continue;
    out[key] = val;
    count += 1;
    if (count >= 64) break;
  }
  return out;
}

export type WorkspaceShortcutId =
  | "missionControl"
  | "inbox"
  | "pullRequests"
  | "issues"
  | "toggleSidebar"
  | "toggleTerminal"
  | "toggleDiffReview"
  | "previousTab"
  | "nextTab"
  | "openShortcutsModal"
  | "cycleMode"
  | "decreaseEffort"
  | "increaseEffort"
  | "openModelPicker"
  | "stopTurn";

export interface WorkspaceShortcuts {
  missionControl: string;
  inbox: string;
  pullRequests: string;
  issues: string;
  toggleSidebar: string;
  toggleTerminal: string;
  toggleDiffReview: string;
  previousTab: string;
  nextTab: string;
  openShortcutsModal: string;
  cycleMode: string;
  decreaseEffort: string;
  increaseEffort: string;
  openModelPicker: string;
  stopTurn: string;
}

export const DEFAULT_WORKSPACE_SHORTCUTS: WorkspaceShortcuts = {
  missionControl: "Ctrl+Shift+M",
  inbox: "Ctrl+Shift+I",
  pullRequests: "Ctrl+Shift+P",
  issues: "Ctrl+Shift+U",
  toggleSidebar: "Ctrl+B",
  toggleTerminal: "Ctrl+J",
  toggleDiffReview: "Ctrl+Alt+D",
  previousTab: "Ctrl+Shift+[",
  nextTab: "Ctrl+Shift+]",
  openShortcutsModal: "Ctrl+/",
  cycleMode: "Shift+Tab",
  decreaseEffort: "Ctrl+Shift+,",
  increaseEffort: "Ctrl+Shift+.",
  openModelPicker: "Ctrl+Alt+M",
  stopTurn: "Escape",
};

const MODIFIER_KEYS = new Set(["control", "ctrl", "shift", "alt", "meta", "os"]);

const CODE_TO_PUNCTUATION: Record<string, string> = {
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

const SHIFTED_PUNCTUATION_TO_BASE: Record<string, string> = {
  "{": "[",
  "}": "]",
  "<": ",",
  ">": ".",
  "?": "/",
  "|": "\\",
  ":": ";",
  '"': "'",
  "_": "-",
  "+": "=",
  "~": "`",
};

function canonicalizeShortcutKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === " " || lower === "spacebar" || lower === "space") return "Space";
  if (lower === "arrowup") return "ArrowUp";
  if (lower === "arrowdown") return "ArrowDown";
  if (lower === "arrowleft") return "ArrowLeft";
  if (lower === "arrowright") return "ArrowRight";
  if (lower === "escape" || lower === "esc") return "Escape";
  if (lower === "enter") return "Enter";
  if (lower === "tab") return "Tab";
  if (lower === "backspace") return "Backspace";
  if (lower === "delete") return "Delete";
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return trimmed.toUpperCase();
  return trimmed[0].toUpperCase() + trimmed.slice(1);
}

export function normalizeShortcut(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parts = trimmed
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let mainKey = "";

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "cmd" || lower === "meta" || lower === "mod") {
      hasCtrl = true;
    } else if (lower === "alt" || lower === "option") {
      hasAlt = true;
    } else if (lower === "shift") {
      hasShift = true;
    } else {
      mainKey = canonicalizeShortcutKey(part);
    }
  }

  if (!mainKey || MODIFIER_KEYS.has(mainKey.toLowerCase())) return "";
  // Normalize shifted punctuation back to its base key when Shift is present (e.g. Ctrl+Shift+{ -> Ctrl+Shift+[)
  if (hasShift && mainKey in SHIFTED_PUNCTUATION_TO_BASE) {
    mainKey = SHIFTED_PUNCTUATION_TO_BASE[mainKey];
  }
  // Require at least one modifier (or a function key F1-F12, or Escape) so plain typing is never hijacked
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);
  const isEscapeKey = mainKey === "Escape";
  if (!hasCtrl && !hasAlt && !hasShift && !isFunctionKey && !isEscapeKey) return "";

  const out: string[] = [];
  if (hasCtrl) out.push("Ctrl");
  if (hasAlt) out.push("Alt");
  if (hasShift) out.push("Shift");
  out.push(mainKey);
  return out.join("+");
}

export function formatKeyboardEventAsShortcut(
  e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): string | null {
  const lower = (e.key || "").toLowerCase();
  if (!lower || MODIFIER_KEYS.has(lower) || lower === "dead" || lower === "process") {
    return null;
  }
  if (lower === "escape") return null;

  const hasCtrl = Boolean(e.ctrlKey || e.metaKey);
  const hasAlt = Boolean(e.altKey);
  const hasShift = Boolean(e.shiftKey);

  // Prefer Digit/Key/punctuation code when Shift produces shifted symbols (e.g. Shift+1 -> "!", Shift+[ -> "{")
  let rawKey = e.key;
  if (e.code && /^Digit[0-9]$/.test(e.code)) {
    rawKey = e.code.slice(5);
  } else if (e.code && /^Key[A-Z]$/.test(e.code)) {
    rawKey = e.code.slice(3);
  } else if (e.code && e.code in CODE_TO_PUNCTUATION) {
    rawKey = CODE_TO_PUNCTUATION[e.code];
  } else if (hasShift && rawKey in SHIFTED_PUNCTUATION_TO_BASE) {
    rawKey = SHIFTED_PUNCTUATION_TO_BASE[rawKey];
  }

  const mainKey = canonicalizeShortcutKey(rawKey);
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);
  if (!hasCtrl && !hasAlt && !hasShift && !isFunctionKey) {
    return null;
  }

  const parts: string[] = [];
  if (hasCtrl) parts.push("Ctrl");
  if (hasAlt) parts.push("Alt");
  if (hasShift) parts.push("Shift");
  parts.push(mainKey);
  return normalizeShortcut(parts.join("+")) || null;
}

export function matchesShortcut(
  e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  shortcut: string | null | undefined,
): boolean {
  const normalized = normalizeShortcut(shortcut);
  if (!normalized) return false;
  const parts = normalized.split("+");
  const wantCtrl = parts.includes("Ctrl");
  const wantAlt = parts.includes("Alt");
  const wantShift = parts.includes("Shift");
  const wantKey = parts[parts.length - 1];

  const actualCtrl = Boolean(e.ctrlKey || e.metaKey);
  if (actualCtrl !== wantCtrl) return false;
  if (Boolean(e.altKey) !== wantAlt) return false;
  if (Boolean(e.shiftKey) !== wantShift) return false;

  const rawKey = e.key || "";
  const actualFromKey = canonicalizeShortcutKey(rawKey);
  if (actualFromKey.toLowerCase() === wantKey.toLowerCase()) return true;

  if (wantShift && rawKey in SHIFTED_PUNCTUATION_TO_BASE) {
    if (SHIFTED_PUNCTUATION_TO_BASE[rawKey] === wantKey) return true;
  }

  if (e.code) {
    if (/^Digit[0-9]$/.test(e.code) && e.code.slice(5) === wantKey) return true;
    if (/^Key[A-Z]$/.test(e.code) && e.code.slice(3).toUpperCase() === wantKey.toUpperCase()) {
      return true;
    }
    if (e.code in CODE_TO_PUNCTUATION && CODE_TO_PUNCTUATION[e.code] === wantKey) {
      return true;
    }
  }
  return false;
}

export const WORKSPACE_SHORTCUT_IDS: readonly WorkspaceShortcutId[] = [
  "missionControl",
  "inbox",
  "pullRequests",
  "issues",
  "toggleSidebar",
  "toggleTerminal",
  "toggleDiffReview",
  "previousTab",
  "nextTab",
  "openShortcutsModal",
  "cycleMode",
  "decreaseEffort",
  "increaseEffort",
  "openModelPicker",
  "stopTurn",
] as const;

export function areWorkspaceShortcutsEqual(
  a: WorkspaceShortcuts | undefined,
  b: WorkspaceShortcuts | undefined,
): boolean {
  if (!a || !b) return a === b;
  return WORKSPACE_SHORTCUT_IDS.every((id) => a[id] === b[id]);
}

function parseWorkspaceShortcuts(raw: unknown): WorkspaceShortcuts {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_WORKSPACE_SHORTCUTS };
  }
  const obj = raw as Record<string, unknown>;
  const parseEntry = (val: unknown, fallback: string): string => {
    if (val === "") return "";
    if (typeof val === "string") {
      const normalized = normalizeShortcut(val);
      return normalized || fallback;
    }
    return fallback;
  };
  return {
    missionControl: parseEntry(obj.missionControl, DEFAULT_WORKSPACE_SHORTCUTS.missionControl),
    inbox: parseEntry(obj.inbox, DEFAULT_WORKSPACE_SHORTCUTS.inbox),
    pullRequests: parseEntry(obj.pullRequests, DEFAULT_WORKSPACE_SHORTCUTS.pullRequests),
    issues: parseEntry(obj.issues, DEFAULT_WORKSPACE_SHORTCUTS.issues),
    toggleSidebar: parseEntry(obj.toggleSidebar, DEFAULT_WORKSPACE_SHORTCUTS.toggleSidebar),
    toggleTerminal: parseEntry(obj.toggleTerminal, DEFAULT_WORKSPACE_SHORTCUTS.toggleTerminal),
    toggleDiffReview: parseEntry(obj.toggleDiffReview, DEFAULT_WORKSPACE_SHORTCUTS.toggleDiffReview),
    previousTab: parseEntry(obj.previousTab, DEFAULT_WORKSPACE_SHORTCUTS.previousTab),
    nextTab: parseEntry(obj.nextTab, DEFAULT_WORKSPACE_SHORTCUTS.nextTab),
    openShortcutsModal: parseEntry(obj.openShortcutsModal, DEFAULT_WORKSPACE_SHORTCUTS.openShortcutsModal),
    cycleMode: parseEntry(obj.cycleMode, DEFAULT_WORKSPACE_SHORTCUTS.cycleMode),
    decreaseEffort: parseEntry(obj.decreaseEffort, DEFAULT_WORKSPACE_SHORTCUTS.decreaseEffort),
    increaseEffort: parseEntry(obj.increaseEffort, DEFAULT_WORKSPACE_SHORTCUTS.increaseEffort),
    openModelPicker: parseEntry(obj.openModelPicker, DEFAULT_WORKSPACE_SHORTCUTS.openModelPicker),
    stopTurn: parseEntry(obj.stopTurn, DEFAULT_WORKSPACE_SHORTCUTS.stopTurn),
  };
}

export type UiMode = "simple" | "advanced";

export type CaptainDelegationPreference = "auto" | "standard" | "teamwork";

const VALID_CAPTAIN_DELEGATION_PREFERENCES: Record<
  CaptainDelegationPreference,
  true
> = {
  auto: true,
  standard: true,
  teamwork: true,
};

function parseCaptainDelegationPreference(
  value: unknown,
): CaptainDelegationPreference {
  return typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(
      VALID_CAPTAIN_DELEGATION_PREFERENCES,
      value,
    )
    ? (value as CaptainDelegationPreference)
    : "auto";
}

/**
 * A single automatic model fallback target: an explicit target agent connection and model id.
 *
 * `agentFallbackModels` map keys are SOURCE / chain-owner agent connection ids that sessions
 * run on; `agentConnectionId` is the (possibly different) agent a session switches to when
 * the failure triggers fallback.
 */
export interface FallbackTarget {
  agentConnectionId: string;
  modelId: string;
}

export type AgentFallbackModels = Record<string, FallbackTarget[]>;

export const MAX_FALLBACK_CHAINS = 200;
export const MAX_FALLBACK_TARGETS_PER_CHAIN = 16;
export const MAX_FALLBACK_AGENT_ID_LEN = 128;
export const MAX_FALLBACK_MODEL_ID_LEN = 256;

function parseFallbackTargetItem(
  item: unknown,
  sourceAgentId: string,
): FallbackTarget | null {
  if (typeof item === "string") {
    if (!sourceAgentId) return null;
    const modelId = item.trim();
    if (!modelId || modelId.length > MAX_FALLBACK_MODEL_ID_LEN) return null;
    return { agentConnectionId: sourceAgentId, modelId };
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  let agentConnectionId = sourceAgentId;
  const rawAgent = record.agentConnectionId;
  if (rawAgent !== undefined && rawAgent !== null) {
    if (typeof rawAgent !== "string") return null;
    const trimmedAgent = rawAgent.trim();
    if (trimmedAgent) {
      if (trimmedAgent.length > MAX_FALLBACK_AGENT_ID_LEN) return null;
      agentConnectionId = trimmedAgent;
    }
  }
  if (!agentConnectionId) return null;
  const rawModel = record.modelId;
  if (typeof rawModel !== "string") return null;
  const modelId = rawModel.trim();
  if (!modelId || modelId.length > MAX_FALLBACK_MODEL_ID_LEN) return null;
  return { agentConnectionId, modelId };
}

/**
 * Normalize `agentFallbackModels` treating legacy `modelId[]` entries as same-agent targets.
 *
 * Migration decision: migrate on read (this sanitizer runs in `sanitizeSettings` / `loadSettings`,
 * and the Rust `UiSettings` deserializer mirrors it), canonicalize on write (`AppSettings` always
 * carries `FallbackTarget[]`, so `saveSettings` emits canonical objects). No SQL migration.
 */
export function sanitizeAgentFallbackModels(value: unknown): AgentFallbackModels {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: AgentFallbackModels = {};
  for (const [rawSource, rawTargets] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!Array.isArray(rawTargets)) continue;
    const sourceAgentId = rawSource.trim();
    if (!sourceAgentId || sourceAgentId.length > MAX_FALLBACK_AGENT_ID_LEN) {
      continue;
    }
    const existing = out[sourceAgentId];
    if (!existing && Object.keys(out).length >= MAX_FALLBACK_CHAINS) continue;
    const targets: FallbackTarget[] = existing ? [...existing] : [];
    const seen = new Set(
      targets.map((t) => JSON.stringify([t.agentConnectionId, t.modelId])),
    );
    for (const item of rawTargets) {
      if (targets.length >= MAX_FALLBACK_TARGETS_PER_CHAIN) break;
      const parsed = parseFallbackTargetItem(item, sourceAgentId);
      if (!parsed) continue;
      const key = JSON.stringify([parsed.agentConnectionId, parsed.modelId]);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(parsed);
    }
    if (targets.length === 0) continue;
    out[sourceAgentId] = targets;
  }
  return out;
}

export interface AppSettings {
  uiMode: UiMode;
  onboardingCompleted: boolean;
  showThinking: boolean;
  showToolCalls: boolean;
  showFileDiffs: boolean;
  expandFileDiffsByDefault: boolean;
  autoScrollChat: boolean;
  compactMessages: boolean;
  autoOpenBrowserPanel: boolean;
  rememberOpenSessions: boolean;
  defaultUseWorktree: boolean;
  worktreeCheckpointsEnabled: boolean;
  contextTransferDefault: ContextTransferDefault;
  soundAlertsEnabled: boolean;
  soundAlertOnFinish: boolean;
  soundAlertOnError: boolean;
  soundAlertOnPermission: boolean;
  soundAlertOnlyWhenUnfocused: boolean;
  soundAlertPreset: SoundAlertPreset;
  soundAlertVolume: number;
  desktopNotificationsEnabled: boolean;
  experimentalProjectWorkerSync: boolean;
  showSidebarMissionControl: boolean;
  showSidebarWorkflows: boolean;
  showSidebarInbox: boolean;
  showSidebarPullRequests: boolean;
  showSidebarIssues: boolean;
  workspaceShortcuts: WorkspaceShortcuts;
  captainDefaultScope: "project" | "workspace";
  captainAutoOpenWorkstreams: boolean;
  captainCustomInstructions: string;
  captainDelegationPreference: CaptainDelegationPreference;
  captainDefaultChildAgentId: string | null;
  captainDefaultChildConfigOptions: Record<string, string>;
  maxConcurrentLocalWorkstreams: number;
  maxConsecutiveAutonomousWakeups: number;
  captainHeartbeatIntervalSeconds: number;
  captainThinRouterGuardrailEnabled: boolean;
  captainThinRouterSoftToolLimit: number;
  captainThinRouterHardToolLimit: number;
  captainThinRouterDelegationReminderOnly: boolean;
  resourceGuardMaxRamPercent: number;
  resourceGuardMaxCpuPercent: number;
  resourceGuardMinFreeDiskGb: number;
  autoCleanupMergedWorktrees: boolean;
  lowDiskSpaceWarningGb: number;
  voiceLiveStreaming: boolean;
  voicePrewarmModel: boolean;
  autoFallbackEnabled: boolean;
  autoFallbackOnCredits: boolean;
  autoFallbackOnRateLimit: boolean;
  autoFallbackOnProviderUnavailable: boolean;
  autoFallbackOnAuth: boolean;
  agentFallbackModels: AgentFallbackModels;
  autoResumeInterruptedSessions: boolean;
}

export const SETTINGS_STORAGE_KEY = "helix_settings";

export const DEFAULT_SETTINGS: AppSettings = {
  uiMode: "advanced",
  onboardingCompleted: false,
  showThinking: true,
  showToolCalls: true,
  showFileDiffs: true,
  expandFileDiffsByDefault: false,
  autoScrollChat: true,
  compactMessages: false,
  autoOpenBrowserPanel: true,
  rememberOpenSessions: true,
  defaultUseWorktree: false,
  worktreeCheckpointsEnabled: true,
  contextTransferDefault: "ask",
  soundAlertsEnabled: true,
  soundAlertOnFinish: true,
  soundAlertOnError: true,
  soundAlertOnPermission: true,
  soundAlertOnlyWhenUnfocused: true,
  soundAlertPreset: "crisp-ping",
  soundAlertVolume: 0.5,
  desktopNotificationsEnabled: false,
  experimentalProjectWorkerSync: false,
  showSidebarMissionControl: true,
  showSidebarWorkflows: true,
  showSidebarInbox: true,
  showSidebarPullRequests: true,
  showSidebarIssues: true,
  workspaceShortcuts: { ...DEFAULT_WORKSPACE_SHORTCUTS },
  captainDefaultScope: "project",
  captainAutoOpenWorkstreams: false,
  captainCustomInstructions: "",
  captainDelegationPreference: "auto",
  captainDefaultChildAgentId: null,
  captainDefaultChildConfigOptions: {},
  maxConcurrentLocalWorkstreams: DEFAULT_MAX_CONCURRENT_LOCAL_WORKSTREAMS,
  maxConsecutiveAutonomousWakeups: DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
  captainHeartbeatIntervalSeconds: DEFAULT_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
  captainThinRouterGuardrailEnabled: DEFAULT_CAPTAIN_THIN_ROUTER_GUARDRAIL_ENABLED,
  captainThinRouterSoftToolLimit: DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
  captainThinRouterHardToolLimit: DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
  captainThinRouterDelegationReminderOnly:
    DEFAULT_CAPTAIN_THIN_ROUTER_DELEGATION_REMINDER_ONLY,
  resourceGuardMaxRamPercent: DEFAULT_RESOURCE_GUARD_MAX_RAM_PERCENT,
  resourceGuardMaxCpuPercent: DEFAULT_RESOURCE_GUARD_MAX_CPU_PERCENT,
  resourceGuardMinFreeDiskGb: DEFAULT_RESOURCE_GUARD_MIN_FREE_DISK_GB,
  autoCleanupMergedWorktrees: DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES,
  lowDiskSpaceWarningGb: DEFAULT_LOW_DISK_SPACE_WARNING_GB,
  voiceLiveStreaming: false,
  voicePrewarmModel: false,
  autoFallbackEnabled: false,
  autoFallbackOnCredits: true,
  autoFallbackOnRateLimit: true,
  autoFallbackOnProviderUnavailable: true,
  autoFallbackOnAuth: true,
  agentFallbackModels: {},
  autoResumeInterruptedSessions: false,
};

export function sanitizeSettings(raw: unknown): AppSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS };
  }
  const parsed = raw as Record<string, unknown>;
  return {
    uiMode: parsed.uiMode === "simple" ? "simple" : "advanced",
    onboardingCompleted:
      typeof parsed.onboardingCompleted === "boolean"
        ? parsed.onboardingCompleted
        : DEFAULT_SETTINGS.onboardingCompleted,
    showThinking:
      typeof parsed.showThinking === "boolean"
        ? parsed.showThinking
        : DEFAULT_SETTINGS.showThinking,
    showToolCalls:
      typeof parsed.showToolCalls === "boolean"
        ? parsed.showToolCalls
        : DEFAULT_SETTINGS.showToolCalls,
    showFileDiffs:
      typeof parsed.showFileDiffs === "boolean"
        ? parsed.showFileDiffs
        : DEFAULT_SETTINGS.showFileDiffs,
    expandFileDiffsByDefault:
      typeof parsed.expandFileDiffsByDefault === "boolean"
        ? parsed.expandFileDiffsByDefault
        : DEFAULT_SETTINGS.expandFileDiffsByDefault,
    autoScrollChat:
      typeof parsed.autoScrollChat === "boolean"
        ? parsed.autoScrollChat
        : DEFAULT_SETTINGS.autoScrollChat,
    compactMessages:
      typeof parsed.compactMessages === "boolean"
        ? parsed.compactMessages
        : DEFAULT_SETTINGS.compactMessages,
    autoOpenBrowserPanel:
      typeof parsed.autoOpenBrowserPanel === "boolean"
        ? parsed.autoOpenBrowserPanel
        : DEFAULT_SETTINGS.autoOpenBrowserPanel,
    rememberOpenSessions:
      typeof parsed.rememberOpenSessions === "boolean"
        ? parsed.rememberOpenSessions
        : DEFAULT_SETTINGS.rememberOpenSessions,
    defaultUseWorktree:
      typeof parsed.defaultUseWorktree === "boolean"
        ? parsed.defaultUseWorktree
        : DEFAULT_SETTINGS.defaultUseWorktree,
    worktreeCheckpointsEnabled:
      typeof parsed.worktreeCheckpointsEnabled === "boolean"
        ? parsed.worktreeCheckpointsEnabled
        : DEFAULT_SETTINGS.worktreeCheckpointsEnabled,
    contextTransferDefault: parseContextTransferDefault(
      parsed.contextTransferDefault,
    ),
    soundAlertsEnabled:
      typeof parsed.soundAlertsEnabled === "boolean"
        ? parsed.soundAlertsEnabled
        : DEFAULT_SETTINGS.soundAlertsEnabled,
    soundAlertOnFinish:
      typeof parsed.soundAlertOnFinish === "boolean"
        ? parsed.soundAlertOnFinish
        : DEFAULT_SETTINGS.soundAlertOnFinish,
    soundAlertOnError:
      typeof parsed.soundAlertOnError === "boolean"
        ? parsed.soundAlertOnError
        : DEFAULT_SETTINGS.soundAlertOnError,
    soundAlertOnPermission:
      typeof parsed.soundAlertOnPermission === "boolean"
        ? parsed.soundAlertOnPermission
        : DEFAULT_SETTINGS.soundAlertOnPermission,
    soundAlertOnlyWhenUnfocused:
      typeof parsed.soundAlertOnlyWhenUnfocused === "boolean"
        ? parsed.soundAlertOnlyWhenUnfocused
        : DEFAULT_SETTINGS.soundAlertOnlyWhenUnfocused,
    soundAlertPreset: parseSoundAlertPreset(parsed.soundAlertPreset),
    soundAlertVolume: parseSoundAlertVolume(parsed.soundAlertVolume),
    desktopNotificationsEnabled:
      typeof parsed.desktopNotificationsEnabled === "boolean"
        ? parsed.desktopNotificationsEnabled
        : DEFAULT_SETTINGS.desktopNotificationsEnabled,
    experimentalProjectWorkerSync:
      typeof parsed.experimentalProjectWorkerSync === "boolean"
        ? parsed.experimentalProjectWorkerSync
        : DEFAULT_SETTINGS.experimentalProjectWorkerSync,
    showSidebarMissionControl:
      typeof parsed.showSidebarMissionControl === "boolean"
        ? parsed.showSidebarMissionControl
        : DEFAULT_SETTINGS.showSidebarMissionControl,
    showSidebarWorkflows:
      typeof parsed.showSidebarWorkflows === "boolean"
        ? parsed.showSidebarWorkflows
        : DEFAULT_SETTINGS.showSidebarWorkflows,
    showSidebarInbox:
      typeof parsed.showSidebarInbox === "boolean"
        ? parsed.showSidebarInbox
        : DEFAULT_SETTINGS.showSidebarInbox,
    showSidebarPullRequests:
      typeof parsed.showSidebarPullRequests === "boolean"
        ? parsed.showSidebarPullRequests
        : DEFAULT_SETTINGS.showSidebarPullRequests,
    showSidebarIssues:
      typeof parsed.showSidebarIssues === "boolean"
        ? parsed.showSidebarIssues
        : DEFAULT_SETTINGS.showSidebarIssues,
    workspaceShortcuts: parseWorkspaceShortcuts(parsed.workspaceShortcuts),
    captainDefaultScope:
      parsed.captainDefaultScope === "workspace" ? "workspace" : "project",
    captainAutoOpenWorkstreams:
      typeof parsed.captainAutoOpenWorkstreams === "boolean"
        ? parsed.captainAutoOpenWorkstreams
        : DEFAULT_SETTINGS.captainAutoOpenWorkstreams,
    captainCustomInstructions:
      typeof parsed.captainCustomInstructions === "string"
        ? parsed.captainCustomInstructions.slice(0, 8000)
        : DEFAULT_SETTINGS.captainCustomInstructions,
    captainDelegationPreference: parseCaptainDelegationPreference(
      parsed.captainDelegationPreference,
    ),
    captainDefaultChildAgentId: parseOptionalTrimmedString(
      parsed.captainDefaultChildAgentId,
    ),
    captainDefaultChildConfigOptions: parseStringRecord(
      parsed.captainDefaultChildConfigOptions,
    ),
    maxConcurrentLocalWorkstreams: parseMaxConcurrentLocalWorkstreams(
      parsed.maxConcurrentLocalWorkstreams,
    ),
    maxConsecutiveAutonomousWakeups: parseMaxConsecutiveAutonomousWakeups(
      parsed.maxConsecutiveAutonomousWakeups,
    ),
    captainHeartbeatIntervalSeconds: parseCaptainHeartbeatIntervalSeconds(
      parsed.captainHeartbeatIntervalSeconds,
    ),
    captainThinRouterGuardrailEnabled:
      typeof parsed.captainThinRouterGuardrailEnabled === "boolean"
        ? parsed.captainThinRouterGuardrailEnabled
        : DEFAULT_SETTINGS.captainThinRouterGuardrailEnabled,
    captainThinRouterSoftToolLimit: parseCaptainThinRouterSoftToolLimit(
      parsed.captainThinRouterSoftToolLimit,
    ),
    captainThinRouterHardToolLimit: parseCaptainThinRouterHardToolLimit(
      parsed.captainThinRouterHardToolLimit,
    ),
    captainThinRouterDelegationReminderOnly:
      typeof parsed.captainThinRouterDelegationReminderOnly === "boolean"
        ? parsed.captainThinRouterDelegationReminderOnly
        : DEFAULT_SETTINGS.captainThinRouterDelegationReminderOnly,
    resourceGuardMaxRamPercent: parseResourceGuardPercent(
      parsed.resourceGuardMaxRamPercent,
      DEFAULT_RESOURCE_GUARD_MAX_RAM_PERCENT,
    ),
    resourceGuardMaxCpuPercent: parseResourceGuardPercent(
      parsed.resourceGuardMaxCpuPercent,
      DEFAULT_RESOURCE_GUARD_MAX_CPU_PERCENT,
    ),
    resourceGuardMinFreeDiskGb: parseResourceGuardMinFreeDiskGb(
      parsed.resourceGuardMinFreeDiskGb,
    ),
    autoCleanupMergedWorktrees:
      typeof parsed.autoCleanupMergedWorktrees === "boolean"
        ? parsed.autoCleanupMergedWorktrees
        : DEFAULT_SETTINGS.autoCleanupMergedWorktrees,
    lowDiskSpaceWarningGb: parseLowDiskSpaceWarningGb(
      parsed.lowDiskSpaceWarningGb,
    ),
    voiceLiveStreaming:
      typeof parsed.voiceLiveStreaming === "boolean"
        ? parsed.voiceLiveStreaming
        : DEFAULT_SETTINGS.voiceLiveStreaming,
    voicePrewarmModel:
      typeof parsed.voicePrewarmModel === "boolean"
        ? parsed.voicePrewarmModel
        : DEFAULT_SETTINGS.voicePrewarmModel,
    autoFallbackEnabled:
      typeof parsed.autoFallbackEnabled === "boolean"
        ? parsed.autoFallbackEnabled
        : DEFAULT_SETTINGS.autoFallbackEnabled,
    autoFallbackOnCredits:
      typeof parsed.autoFallbackOnCredits === "boolean"
        ? parsed.autoFallbackOnCredits
        : DEFAULT_SETTINGS.autoFallbackOnCredits,
    autoFallbackOnRateLimit:
      typeof parsed.autoFallbackOnRateLimit === "boolean"
        ? parsed.autoFallbackOnRateLimit
        : DEFAULT_SETTINGS.autoFallbackOnRateLimit,
    autoFallbackOnProviderUnavailable:
      typeof parsed.autoFallbackOnProviderUnavailable === "boolean"
        ? parsed.autoFallbackOnProviderUnavailable
        : DEFAULT_SETTINGS.autoFallbackOnProviderUnavailable,
    autoFallbackOnAuth:
      typeof parsed.autoFallbackOnAuth === "boolean"
        ? parsed.autoFallbackOnAuth
        : DEFAULT_SETTINGS.autoFallbackOnAuth,
    agentFallbackModels: sanitizeAgentFallbackModels(
      parsed.agentFallbackModels,
    ),
    autoResumeInterruptedSessions:
      typeof parsed.autoResumeInterruptedSessions === "boolean"
        ? parsed.autoResumeInterruptedSessions
        : DEFAULT_SETTINGS.autoResumeInterruptedSessions,
  };
}

export function hasStoredSettings(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SETTINGS_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadSettings(): AppSettings {
  if (typeof window === "undefined") {
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AppSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export const PINNED_SESSIONS_STORAGE_KEY = "helix_pinned_sessions";
export const MAX_PINNED_SESSIONS = 500;

export function sanitizePinnedSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PINNED_SESSIONS) break;
  }
  return out;
}

export function hasStoredPinnedSessions(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadPinnedSessions(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    return sanitizePinnedSessionIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function savePinnedSessionsToStorage(ids: readonly string[]): string[] {
  const sanitized = sanitizePinnedSessionIds(ids);
  if (typeof window === "undefined") return sanitized;
  try {
    window.localStorage.setItem(
      PINNED_SESSIONS_STORAGE_KEY,
      JSON.stringify(sanitized),
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
  return sanitized;
}

// Appearance/theme settings are persisted under their own versioned storage key
// ("helix_appearance") with legacy "helix_theme" migration; re-exported here so
// settings consumers have a single import surface.
export {
  APPEARANCE_STORAGE_KEY,
  LEGACY_THEME_STORAGE_KEY,
  CUSTOM_THEMES_STORAGE_KEY,
  MAX_CUSTOM_THEMES,
  MAX_CUSTOM_THEME_NAME_LEN,
  DEFAULT_APPEARANCE,
  DEFAULT_GLASS_SETTINGS,
  THEME_TOKEN_KEYS,
  loadAppearance,
  saveAppearance,
  resetAppearance,
  sanitizeAppearance,
  hasStoredAppearance,
  loadCustomThemes,
  saveCustomThemesToStorage,
  hasStoredCustomThemes,
  sanitizeCustomThemes,
  sanitizeCustomTheme,
  sanitizeCustomThemeName,
  sanitizeTokenOverrides,
  sanitizeGlassSettings,
  clonePresetToCustomTheme,
  duplicateCustomTheme,
  resolveCustomThemeAsPreset,
  isCustomThemeId,
  isValidPresetId,
  isValidHslTriplet,
  normalizeTokenColor,
  hslToHex,
  hexToHsl,
  contrastRatio,
  ensureReadableForeground,
  resolvePolarity,
  resolveActivePreset,
  applyThemeToDocument,
  previewCustomThemeOnDocument,
  subscribeToSystemTheme,
  getActiveShikiTheme,
  subscribeToThemeChanges,
  getThemeRevision,
  type AppearanceSettings,
  type ColorMode,
  type ThemePolarity,
  type ThemePreset,
  type ThemePresetId,
  type CustomThemeId,
  type ThemeSelectionId,
  type CustomTheme,
  type ThemeGlassSettings,
  type ThemeTokenKey,
  type ThemeTokens,
  type DarkThemePresetId,
  type LightThemePresetId,
  type AccentColorId,
  type FontSizeScale,
  type CornerRadiusPreset,
  DARK_THEME_PRESETS,
  LIGHT_THEME_PRESETS,
  ACCENT_COLOR_PRESETS,
  FONT_SIZE_SCALES,
  CORNER_RADIUS_PRESETS,
} from "./themes";

export interface PersistedWorkspaceState {
  openSessionIds: string[];
  focusedSessionId: string | null;
  layoutMode: "single" | "split" | "grid";
  openMissionControlTab?: boolean;
  openInboxTab?: boolean;
  focusedWorkspaceTab?: "mission_control" | "inbox" | null;
}

function workspaceStorageKey(backendId: string): string {
  return `helix_open_workspace_${backendId || "local"}`;
}

export function loadPersistedWorkspace(
  backendId: string,
): PersistedWorkspaceState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(workspaceStorageKey(backendId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const openSessionIds = Array.isArray(parsed.openSessionIds)
      ? parsed.openSessionIds.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
    const focusedSessionId =
      typeof parsed.focusedSessionId === "string"
        ? parsed.focusedSessionId
        : null;
    const layoutMode =
      parsed.layoutMode === "split" || parsed.layoutMode === "grid"
        ? parsed.layoutMode
        : "single";
    const openMissionControlTab =
      typeof parsed.openMissionControlTab === "boolean"
        ? parsed.openMissionControlTab
        : undefined;
    const openInboxTab =
      typeof parsed.openInboxTab === "boolean"
        ? parsed.openInboxTab
        : undefined;
    const focusedWorkspaceTab =
      parsed.focusedWorkspaceTab === "mission_control" ||
      parsed.focusedWorkspaceTab === "inbox"
        ? parsed.focusedWorkspaceTab
        : null;
    return {
      openSessionIds,
      focusedSessionId,
      layoutMode,
      ...(openMissionControlTab !== undefined ? { openMissionControlTab } : {}),
      ...(openInboxTab !== undefined ? { openInboxTab } : {}),
      ...(focusedWorkspaceTab !== null ? { focusedWorkspaceTab } : {}),
    };
  } catch {
    return null;
  }
}

export function savePersistedWorkspace(
  backendId: string,
  state: PersistedWorkspaceState,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      workspaceStorageKey(backendId),
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function clearPersistedWorkspace(backendId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(workspaceStorageKey(backendId));
  } catch {
    // Ignore storage errors
  }
}
