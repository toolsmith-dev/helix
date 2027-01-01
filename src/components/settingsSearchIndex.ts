import type { SettingsTab } from "./SettingsModal";

export type SettingsGroupId =
  | "workspace_ui"
  | "agents_orchestration"
  | "tools_integrations"
  | "infrastructure_security"
  | "system";

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  label: string;
  tabs: readonly SettingsTab[];
}

export interface SettingsTabMeta {
  id: SettingsTab;
  group: SettingsGroupId;
  label: string;
  description: string;
  keywords: readonly string[];
  desktopOnly?: boolean;
}

export type SettingsSearchItemKind = "category" | "setting";

export interface SettingsSearchItem {
  id: string;
  tab: SettingsTab;
  categoryLabel: string;
  kind: SettingsSearchItemKind;
  label: string;
  description: string;
  section?: string;
  keywords: readonly string[];
  desktopOnly?: boolean;
  anchorId?: string;
}

export type SettingsSearchMatchField =
  | "label"
  | "category"
  | "section"
  | "description"
  | "keyword";

export interface SettingsSearchOptions {
  /** Include desktop-only settings (e.g., Voice, desktop autostart). Defaults to true. */
  isDesktopApp?: boolean;
  /** Include top-level category entries alongside individual settings. Defaults to true. */
  includeCategories?: boolean;
  /** Optional maximum number of matches to return. */
  limit?: number;
}

export interface SettingsSearchMatch {
  item: SettingsSearchItem;
  score: number;
  matchedFields: SettingsSearchMatchField[];
}

export interface SettingsSearchGroup {
  tab: SettingsTab;
  categoryLabel: string;
  matches: SettingsSearchMatch[];
}

/**
 * Case-insensitive A -> Z label comparator using `localeCompare`.
 */
export function compareSettingsTabLabels(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

/**
 * Returns a new array of Settings tabs sorted alphabetically (A -> Z) by display label.
 */
export function sortSettingsTabs<T extends { label: string }>(
  tabs: readonly T[],
): T[] {
  return [...tabs].sort((a, b) => compareSettingsTabLabels(a.label, b.label));
}

export const SETTINGS_GROUPS: readonly SettingsGroupMeta[] = [
  {
    id: "workspace_ui",
    label: "Workspace & UI",
    tabs: ["appearance", "navigation", "chat", "voice", "shortcuts"],
  },
  {
    id: "agents_orchestration",
    label: "Agents & Orchestration",
    tabs: ["agents", "captain", "automations", "skills", "macros"],
  },
  {
    id: "tools_integrations",
    label: "Tools & Integrations",
    tabs: ["source_control", "worktrees", "memory", "browser", "connectors"],
  },
  {
    id: "infrastructure_security",
    label: "Infrastructure & Security",
    tabs: ["worker_nodes", "secrets", "storage"],
  },
  {
    id: "system",
    label: "System",
    tabs: ["about"],
  },
];

const RAW_SETTINGS_CATEGORIES: readonly SettingsTabMeta[] = [
  // --- Workspace & UI ---
  {
    id: "appearance",
    group: "workspace_ui",
    label: "Appearance",
    description: "Customize color mode, theme presets, custom themes, accent color, font size, corner radius, and language.",
    keywords: ["theme", "themes", "dark", "light", "system", "color", "accent", "font", "size", "radius", "ui", "style", "palette", "language", "locale", "i18n", "chinese", "中文"],
  },
  {
    id: "navigation",
    group: "workspace_ui",
    label: "Navigation",
    description: "Choose which workspace views (Mission Control, Workflows, Inbox, Pull Requests, Issues) appear in the sidebar and navigation bars.",
    keywords: ["navigation", "sidebar", "mission control", "workflows", "inbox", "pull requests", "issues", "views", "menu", "visibility"],
  },
  {
    id: "chat",
    group: "workspace_ui",
    label: "Chat",
    description: "Chat window display toggles, sound alerts, context transfer, terminal shell, quick chat permissions, and app shell control.",
    keywords: ["chat", "messages", "streaming", "thinking", "diff", "diffs", "scroll", "density", "sound", "audio", "notifications", "terminal", "shell", "permissions", "quick chat"],
  },
  {
    id: "voice",
    group: "workspace_ui",
    label: "Voice",
    description: "Configure local speech-to-text voice dictation, microphone device, and Whisper/Parakeet model.",
    keywords: ["voice", "dictation", "speech", "microphone", "mic", "audio", "transcribe", "parakeet", "onnx", "stt"],
    desktopOnly: true,
  },
  {
    id: "shortcuts",
    group: "workspace_ui",
    label: "Shortcuts",
    description: "Customize workspace navigation keyboard shortcuts and view built-in chat hotkeys.",
    keywords: ["shortcut", "shortcuts", "hotkey", "hotkeys", "keybinding", "keybindings", "keyboard", "keys", "ctrl"],
  },

  // --- Agents & Orchestration ---
  {
    id: "agents",
    group: "agents_orchestration",
    label: "ACP Agents",
    description: "Configure ACP agent connections (Claude Code, Codex, GitHub Copilot CLI, and more), executables, transports, defaults, and provider updates.",
    keywords: ["acp", "agent", "agents", "claude", "codex", "copilot", "gemini", "hermes", "opencode", "devin", "antigravity", "stdio", "ssh", "cli", "provider"],
  },
  {
    id: "captain",
    group: "agents_orchestration",
    label: "Captain",
    description: "Configure Captain Mode orchestration defaults, custom instructions, local concurrency limits, and RAM/CPU resource guards.",
    keywords: ["captain", "orchestration", "workstreams", "scope", "prompt", "custom instructions", "concurrency", "resource guard", "ram", "cpu", "queue", "onboarding", "wizard"],
  },
  {
    id: "automations",
    group: "agents_orchestration",
    label: "Automations",
    description: "Schedule recurring prompts, Teamwork missions, and inbound webhook triggers.",
    keywords: ["automation", "automations", "cron", "schedule", "scheduled", "webhook", "webhooks", "trigger", "recurring", "timer"],
  },
  {
    id: "skills",
    group: "agents_orchestration",
    label: "Skills",
    description: "Manage global SKILL.md agent skill packages and session catalog injection.",
    keywords: ["skill", "skills", "skill.md", "agentskills", "catalog", "instructions", "prompt"],
  },
  {
    id: "macros",
    group: "agents_orchestration",
    label: "Macros",
    description: "Create reusable !trigger prompt shortcuts for any chat.",
    keywords: ["macro", "macros", "snippet", "snippets", "template", "prompt", "trigger", "shortcut"],
  },

  // --- Tools & Integrations ---
  {
    id: "source_control",
    group: "tools_integrations",
    label: "Source Control",
    description: "Connect GitHub, GitLab, and Azure DevOps for Pull Requests, Issues, and agent MCP tools.",
    keywords: ["source control", "git", "github", "gitlab", "azure devops", "pr", "pull request", "merge request", "issues", "pat", "token", "mcp"],
  },
  {
    id: "worktrees",
    group: "tools_integrations",
    label: "Worktrees",
    description: "Configure Git worktree defaults, per-turn checkpoints, trusted repository hook policies, and automatic worktree cleanup.",
    keywords: ["worktree", "worktrees", "git", "branch", "checkpoint", "checkpoints", "hooks", "helix.yaml", "trust", "cleanup", "disk", "storage"],
  },
  {
    id: "memory",
    group: "tools_integrations",
    label: "Memory",
    description: "Configure cross-session memory provider, retrieval mode, Hindsight server, and auto-retain.",
    keywords: ["memory", "hindsight", "sqlite", "recall", "retain", "bank", "mcp", "vector", "context"],
  },
  {
    id: "browser",
    group: "tools_integrations",
    label: "Browser",
    description: "Configure integrated CDP browser automation, headless mode, executable path, and allowed domains.",
    keywords: ["browser", "chrome", "edge", "chromium", "cdp", "headless", "mcp", "web", "domains"],
  },
  {
    id: "connectors",
    group: "tools_integrations",
    label: "Connectors",
    description: "Connect Telegram bots and messaging connectors to control Helix remotely.",
    keywords: ["connector", "connectors", "telegram", "bot", "messaging", "pairing", "remote", "notifications"],
  },

  // --- Infrastructure & Security ---
  {
    id: "worker_nodes",
    group: "infrastructure_security",
    label: "Worker Nodes",
    description: "Connect remote helix-server, SSH, or container worker nodes for distributed Teamwork tasks and fleet updates.",
    keywords: ["worker", "workers", "node", "nodes", "fleet", "remote", "ssh", "docker", "podman", "container", "teamwork", "distributed", "mcp"],
  },
  {
    id: "secrets",
    group: "infrastructure_security",
    label: "Secrets",
    description: "Manage AES-256-GCM encrypted vault secrets and agent secret access policies.",
    keywords: ["secret", "secrets", "vault", "api key", "token", "keychain", "credentials", "password", "mcp", "encryption"],
  },
  {
    id: "storage",
    group: "infrastructure_security",
    label: "Storage",
    description: "Monitor SQLite database and attachment usage, automatic retention, compaction, manual cleanup, and external session imports.",
    keywords: ["storage", "database", "sqlite", "disk", "space", "cleanup", "prune", "vacuum", "compact", "retention", "attachments", "import", "claude", "codex", "gemini", "history", "transcripts"],
  },

  // --- System ---
  {
    id: "about",
    group: "system",
    label: "About",
    description: "Application version, environment, software updates, and performance log.",
    keywords: ["version", "update", "updates", "release", "changelog", "performance", "freeze", "diagnostics", "info"],
  },
];

/**
 * All 19 Settings categories ordered by the 5 logical Settings IA groups.
 */
export const SETTINGS_CATEGORIES: readonly SettingsTabMeta[] =
  RAW_SETTINGS_CATEGORIES;

const CATEGORY_LABEL_BY_TAB: Record<SettingsTab, string> = Object.fromEntries(
  SETTINGS_CATEGORIES.map((cat) => [cat.id, cat.label]),
) as Record<SettingsTab, string>;

export function getSettingsCategoryLabel(tab: SettingsTab): string {
  return CATEGORY_LABEL_BY_TAB[tab];
}

function makeSetting(
  entry: Omit<SettingsSearchItem, "categoryLabel" | "kind">,
): SettingsSearchItem {
  return {
    ...entry,
    categoryLabel: CATEGORY_LABEL_BY_TAB[entry.tab],
    kind: "setting",
  };
}

const CATEGORY_SEARCH_ITEMS: readonly SettingsSearchItem[] =
  SETTINGS_CATEGORIES.map((cat) => ({
    id: `category:${cat.id}`,
    tab: cat.id,
    categoryLabel: cat.label,
    kind: "category",
    label: cat.label,
    description: cat.description,
    keywords: cat.keywords,
    desktopOnly: cat.desktopOnly,
  }));

const INDIVIDUAL_SETTINGS_ITEMS: readonly SettingsSearchItem[] = [
  // --- About ---
  makeSetting({
    id: "about:version-environment",
    tab: "about",
    section: "About",
    label: "Application Version & Environment",
    description: "View the current Helix version and desktop/web runtime environment.",
    keywords: ["about", "version", "environment", "tauri", "desktop", "web", "build"],
    anchorId: "setting-about-info",
  }),
  makeSetting({
    id: "about:updates",
    tab: "about",
    section: "Updates",
    label: "Check for Updates",
    description: "Check for Helix desktop or headless helix-server updates and install them.",
    keywords: ["update", "updates", "upgrade", "release", "auto-update", "server updates", "restart"],
    anchorId: "setting-about-updates",
  }),
  makeSetting({
    id: "about:server-auto-update",
    tab: "about",
    section: "Updates",
    label: "Automatic server updates (when idle)",
    description: "Periodically install new helix-server releases automatically when no chats or Teamwork runs are active.",
    keywords: ["server", "auto update", "automatic", "idle", "helix-server", "upgrade"],
    anchorId: "setting-about-server-auto-update",
  }),
  makeSetting({
    id: "about:perf-log",
    tab: "about",
    section: "Diagnostics",
    label: "Performance & Freeze Log",
    description: "Inspect UI main-thread stalls (>120ms) and slow IPC calls (>150ms) with copy and clear actions.",
    keywords: ["performance", "perf", "freeze", "stall", "lag", "slow", "ipc", "log", "debug", "diagnostics"],
    anchorId: "setting-about-perf-log",
  }),

  // --- ACP Agents ---
  makeSetting({
    id: "agents:connections",
    tab: "agents",
    section: "ACP Agents",
    label: "Manage ACP Agent Connections",
    description: "Add, edit, test, sign in, set default, or remove ACP agents (Claude Code, Codex, GitHub Copilot CLI, Gemini CLI, Hermes, OpenCode, Devin, Antigravity).",
    keywords: ["acp", "agent", "agents", "connection", "claude", "codex", "copilot", "gemini", "hermes", "opencode", "devin", "antigravity", "stdio", "ssh", "default", "executable"],
    anchorId: "setting-agents-list",
  }),
  makeSetting({
    id: "agents:detect",
    tab: "agents",
    section: "ACP Agents",
    label: "Detect Installed ACP Agents",
    description: "Scan your system for installed ACP-compatible CLI agents and bulk-add them.",
    keywords: ["detect", "scan", "discover", "cli", "installed", "acp", "auto-detect"],
    anchorId: "setting-agents-detect",
  }),
  makeSetting({
    id: "agents:provider-updates",
    tab: "agents",
    section: "ACP Agents",
    label: "ACP Provider Updates",
    description: "Check for and install updates to installed ACP agent CLIs and packages.",
    keywords: ["provider", "updates", "upgrade", "cli", "npm", "acp"],
    anchorId: "setting-agents-updates",
  }),

  // --- Appearance ---
  makeSetting({
    id: "appearance:color-mode",
    tab: "appearance",
    section: "Appearance",
    label: "Color mode",
    description: "Follow your OS setting or lock Helix to Dark or Light mode.",
    keywords: ["color mode", "dark mode", "light mode", "system", "theme", "polarity"],
    anchorId: "setting-appearance-color-mode",
  }),
  makeSetting({
    id: "appearance:theme-preset",
    tab: "appearance",
    section: "Appearance",
    label: "Theme preset",
    description: "Choose from built-in dark and light color palettes.",
    keywords: ["theme", "preset", "palette", "dark theme", "light theme", "colors"],
    anchorId: "setting-appearance-theme-preset",
  }),
  makeSetting({
    id: "appearance:custom-themes",
    tab: "appearance",
    section: "Appearance",
    label: "Custom themes",
    description: "Create, edit, duplicate, import, or export custom color themes.",
    keywords: ["custom theme", "themes", "import", "export", "clone", "json", "palette", "editor"],
    anchorId: "setting-appearance-custom-themes",
  }),
  makeSetting({
    id: "appearance:accent-color",
    tab: "appearance",
    section: "Appearance",
    label: "Accent color",
    description: "Choose a preset swatch or custom hex accent color for active tabs, buttons, and focus rings.",
    keywords: ["accent", "color", "swatch", "hex", "highlight", "primary", "theme"],
    anchorId: "setting-appearance-accent-color",
  }),
  makeSetting({
    id: "appearance:font-size",
    tab: "appearance",
    section: "Interface scale & shape",
    label: "Font size",
    description: "Adjust interface text scale (Compact, Default, Comfortable, Large).",
    keywords: ["font", "font size", "text", "scale", "zoom", "compact", "comfortable", "large", "typography"],
    anchorId: "setting-appearance-font-size",
  }),
  makeSetting({
    id: "appearance:corner-radius",
    tab: "appearance",
    section: "Interface scale & shape",
    label: "Corner radius",
    description: "Choose Sharp, Default, or Rounded interface corner styling.",
    keywords: ["corner", "radius", "rounded", "sharp", "border", "shape"],
    anchorId: "setting-appearance-corner-radius",
  }),
  makeSetting({
    id: "appearance:language",
    tab: "appearance",
    section: "Language",
    label: "Language",
    description: "Choose the display language for the Helix interface (Auto, English, or Simplified Chinese preview).",
    keywords: ["language", "locale", "i18n", "translation", "english", "chinese", "zh-cn", "中文", "简体中文", "语言"],
    anchorId: "setting-appearance-language",
  }),
  makeSetting({
    id: "appearance:reset",
    tab: "appearance",
    section: "Reset",
    label: "Reset Appearance",
    description: "Restore color mode, theme preset, accent color, font size, and corner radius to defaults.",
    keywords: ["reset", "default", "defaults", "restore", "appearance", "theme"],
    anchorId: "setting-appearance-reset",
  }),

  // --- Navigation ---
  makeSetting({
    id: "navigation:sidebar-mission-control",
    tab: "navigation",
    section: "Sidebar Navigation",
    label: "Show Mission Control",
    description: "Show Mission Control in the sidebar.",
    keywords: ["sidebar", "mission control", "navigation", "task queue", "workspace"],
    anchorId: "setting-show-sidebar-mission-control",
  }),
  makeSetting({
    id: "navigation:sidebar-workflows",
    tab: "navigation",
    section: "Sidebar Navigation",
    label: "Show Workflows",
    description: "Show the Workflows library in the sidebar.",
    keywords: ["sidebar", "workflows", "workflow", "library", "navigation"],
    anchorId: "setting-show-sidebar-workflows",
  }),
  makeSetting({
    id: "navigation:sidebar-inbox",
    tab: "navigation",
    section: "Sidebar Navigation",
    label: "Show Inbox",
    description: "Show the Action Needed & Notifications inbox in the sidebar.",
    keywords: ["sidebar", "inbox", "notifications", "action needed", "navigation"],
    anchorId: "setting-show-sidebar-inbox",
  }),
  makeSetting({
    id: "navigation:sidebar-pull-requests",
    tab: "navigation",
    section: "Sidebar Navigation",
    label: "Show Pull Requests",
    description: "Show the Pull Requests inbox in the sidebar.",
    keywords: ["sidebar", "pull requests", "pr", "merge requests", "navigation"],
    anchorId: "setting-show-sidebar-pull-requests",
  }),
  makeSetting({
    id: "navigation:sidebar-issues",
    tab: "navigation",
    section: "Sidebar Navigation",
    label: "Show Issues & Work Items",
    description: "Show the Issues & Work Items inbox in the sidebar.",
    keywords: ["sidebar", "issues", "work items", "bugs", "navigation"],
    anchorId: "setting-show-sidebar-issues",
  }),

  // --- Automations ---
  makeSetting({
    id: "automations:schedules-webhooks",
    tab: "automations",
    section: "Automations & Webhooks",
    label: "Scheduled Automations & Webhooks",
    description: "Trigger prompts, Teamwork missions, or queued tasks on a cron schedule, inbound webhook, or source control event.",
    keywords: ["automation", "automations", "cron", "schedule", "webhook", "webhooks", "trigger", "github", "gitlab", "teamwork", "task queue", "recurring"],
    anchorId: "setting-automations-list",
  }),

  // --- Browser ---
  makeSetting({
    id: "browser:auto-open",
    tab: "browser",
    section: "Integrated Browser",
    label: "Auto-open Browser panel",
    description: "Automatically open the right-hand Browser panel when an agent browses.",
    keywords: ["browser", "auto-open", "panel", "sidebar", "preview"],
    anchorId: "setting-browser-auto-open",
  }),
  makeSetting({
    id: "browser:enable-mcp",
    tab: "browser",
    section: "Integrated Browser",
    label: "Enable Browser MCP tools",
    description: "Expose helix-browser tools to ACP agents in new sessions.",
    keywords: ["browser", "mcp", "helix-browser", "tools", "cdp", "automation"],
    anchorId: "setting-browser-enabled",
  }),
  makeSetting({
    id: "browser:headless",
    tab: "browser",
    section: "Integrated Browser",
    label: "Headless mode",
    description: "Run browser in the background and stream viewport screenshots into the Browser tab.",
    keywords: ["browser", "headless", "background", "screenshots", "viewport", "cdp"],
    anchorId: "setting-browser-headless",
  }),
  makeSetting({
    id: "browser:executable-path",
    tab: "browser",
    section: "Integrated Browser",
    label: "Browser executable path",
    description: "Optional path to your Edge, Chrome, or Chromium executable (auto-detected if left empty).",
    keywords: ["browser", "executable", "path", "chrome", "edge", "chromium", "binary"],
    anchorId: "browser-exe-path",
  }),
  makeSetting({
    id: "browser:allowed-domains",
    tab: "browser",
    section: "Integrated Browser",
    label: "Allowed domains",
    description: "Optional comma-separated domain allowlist restricting which websites the browser can visit.",
    keywords: ["browser", "allowed", "domains", "allowlist", "security", "urls", "sites"],
    anchorId: "browser-allowed-domains",
  }),

  // --- Chat ---
  makeSetting({
    id: "chat:workspace-mode",
    tab: "chat",
    section: "Workspace Mode",
    label: "Workspace Mode",
    description: "Choose between Simple (focused Captain chat) and Advanced (multi-tab projects, sidebar, and panes).",
    keywords: ["workspace mode", "simple mode", "advanced mode", "ui mode", "switch mode", "captain", "layout"],
    anchorId: "setting-workspace-mode",
  }),
  makeSetting({
    id: "chat:show-thinking",
    tab: "chat",
    section: "Chat Window",
    label: "Show thinking process",
    description: "Display collapsible agent reasoning blocks while streaming.",
    keywords: ["thinking", "reasoning", "thought", "chain of thought", "streaming", "collapse"],
    anchorId: "setting-show-thinking",
  }),
  makeSetting({
    id: "chat:show-tool-calls",
    tab: "chat",
    section: "Chat Window",
    label: "Show tool call feedback",
    description: "Display tool call cards during turns and in chat history.",
    keywords: ["tool", "tools", "tool call", "cards", "feedback", "history"],
    anchorId: "setting-show-tool-calls",
  }),
  makeSetting({
    id: "chat:show-file-diffs",
    tab: "chat",
    section: "Chat Window",
    label: "Show file diffs",
    description: "Display per-turn Files changed cards and diff review (works in git repos and plain folders).",
    keywords: ["diff", "diffs", "file diff", "files changed", "changes", "git", "review"],
    anchorId: "setting-show-file-diffs",
  }),
  makeSetting({
    id: "chat:expand-file-diffs",
    tab: "chat",
    section: "Chat Window",
    label: "Expand file diffs by default",
    description: "Automatically expand file change lists instead of starting collapsed.",
    keywords: ["diff", "diffs", "expand", "collapsed", "file changes"],
    anchorId: "setting-expand-file-diffs",
  }),
  makeSetting({
    id: "chat:auto-scroll",
    tab: "chat",
    section: "Chat Window",
    label: "Auto-scroll chat",
    description: "Scroll to the latest message automatically as responses stream.",
    keywords: ["scroll", "auto-scroll", "autoscroll", "follow", "bottom", "streaming"],
    anchorId: "setting-auto-scroll",
  }),
  makeSetting({
    id: "chat:compact-messages",
    tab: "chat",
    section: "Chat Window",
    label: "Compact chat density",
    description: "Use tighter padding and spacing in chat windows (useful for tiled layouts).",
    keywords: ["compact", "density", "padding", "spacing", "tiled", "messages"],
    anchorId: "setting-compact-messages",
  }),
  makeSetting({
    id: "chat:remember-open-sessions",
    tab: "chat",
    section: "Chat Window",
    label: "Remember open sessions",
    description: "Reopen your previously open chat tabs, tiled layout, and active session when launching Helix.",
    keywords: ["remember", "sessions", "tabs", "restore", "startup", "layout"],
    anchorId: "setting-remember-open-sessions",
  }),
  makeSetting({
    id: "chat:model-fallback",
    tab: "chat",
    section: "Automatic Model Fallback",
    label: "Automatic fallback on provider failure",
    description: "Automatically switch to the next configured fallback model when a provider fails due to credits, quota, rate limit (429), 5xx, or auth errors.",
    keywords: ["fallback", "model", "provider", "credits", "quota", "429", "rate limit", "5xx", "auth", "retry", "auto"],
    anchorId: "setting-model-fallback",
  }),

  // --- Captain ---
  makeSetting({
    id: "captain:auto-open-workstreams",
    tab: "captain",
    section: "Captain Mode",
    label: "Auto-expand Active Workstreams drawer",
    description: "Automatically show the Active Workstreams drawer when opening a Captain thread.",
    keywords: ["captain", "workstreams", "drawer", "expand", "orchestration"],
    anchorId: "setting-captain-auto-open-workstreams",
  }),
  makeSetting({
    id: "captain:auto-resume-interrupted-sessions",
    tab: "captain",
    section: "Captain Mode",
    label: "Auto-resume interrupted sessions on startup",
    description: "Automatically resume sessions left mid-turn after a crash or restart, with crash-loop guardrails and concurrency throttling.",
    keywords: ["captain", "interrupted", "resume", "auto-resume", "recovery", "crash", "restart", "resilience"],
    anchorId: "setting-captain-auto-resume-interrupted-sessions",
  }),
  makeSetting({
    id: "captain:default-scope",
    tab: "captain",
    section: "Captain Mode",
    label: "Default Captain scope",
    description: "Preferred scope when starting a new Captain session (Project-scoped or Workspace-wide).",
    keywords: ["captain", "scope", "project", "workspace", "worktree"],
    anchorId: "setting-captain-default-scope",
  }),
  makeSetting({
    id: "captain:max-consecutive-autonomous-wakeups",
    tab: "captain",
    section: "Captain Mode",
    label: "Max consecutive autonomous wakeups",
    description: "Maximum consecutive autonomous wakeups without user input before Captain pauses (0 = unlimited). Active child workstreams and pending events never trip the guard.",
    keywords: ["captain", "wakeup", "wakeups", "autonomous", "loop guard", "limit", "unlimited", "runaway", "monitoring"],
    anchorId: "setting-captain-max-consecutive-autonomous-wakeups",
  }),
  makeSetting({
    id: "captain:heartbeat-interval",
    tab: "captain",
    section: "Captain Mode",
    label: "Child liveness heartbeat interval",
    description: "Default interval in seconds for built-in Captain child-state heartbeat wakeups (default 300s = 5 min).",
    keywords: ["captain", "heartbeat", "liveness", "interval", "wakeup", "child", "stale", "monitoring"],
    anchorId: "setting-captain-heartbeat-interval",
  }),
  makeSetting({
    id: "captain:delegation-preference",
    tab: "captain",
    section: "Captain Mode",
    label: "Captain delegation preference",
    description: "Choose whether Captain defaults to auto heuristics, standard child sessions, or Agent Teamwork.",
    keywords: ["captain", "delegation", "teamwork", "standard", "session", "heuristics", "agent teamwork", "auto team", "worktree"],
    anchorId: "setting-captain-delegation-preference",
  }),
  makeSetting({
    id: "captain:thin-router-guardrail-enabled",
    tab: "captain",
    section: "Captain Mode",
    label: "Thin-router guardrail",
    description: "Nudge Captain to post an update and delegate when it keeps making tool calls, and optionally interrupt long inline streaks.",
    keywords: ["captain", "thin router", "guardrail", "tool calls", "delegate", "delegation", "inline", "budget", "nudge", "interrupt"],
    anchorId: "setting-captain-thin-router-guardrail-enabled",
  }),
  makeSetting({
    id: "captain:thin-router-soft-tool-limit",
    tab: "captain",
    section: "Captain Mode",
    label: "Soft nudge threshold",
    description: "Tool calls without a user update or delegation before Captain appends a delegation reminder to its next helix-app tool result (default 6).",
    keywords: ["captain", "thin router", "guardrail", "soft", "nudge", "threshold", "tool calls", "delegate"],
    anchorId: "setting-captain-thin-router-soft-tool-limit",
  }),
  makeSetting({
    id: "captain:thin-router-hard-tool-limit",
    tab: "captain",
    section: "Captain Mode",
    label: "Hard interrupt threshold",
    description: "Tool calls without a user update or delegation before Captain interrupts the turn once and asks it to post an update and delegate (default 20).",
    keywords: ["captain", "thin router", "guardrail", "hard", "interrupt", "threshold", "tool calls", "delegate"],
    anchorId: "setting-captain-thin-router-hard-tool-limit",
  }),
  makeSetting({
    id: "captain:thin-router-delegation-reminder-only",
    tab: "captain",
    section: "Captain Mode",
    label: "Delegation reminders only",
    description: "Only append soft reminders to tool results and never interrupt the Captain turn.",
    keywords: ["captain", "thin router", "guardrail", "reminder", "delegation", "soft", "no interrupt"],
    anchorId: "setting-captain-thin-router-delegation-reminder-only",
  }),
  makeSetting({
    id: "captain:prompt",
    tab: "captain",
    section: "Captain Mode",
    label: "Captain prompt customization",
    description: "Add optional style or workflow rules for Captain threads.",
    keywords: ["captain", "prompt", "custom instructions", "rules", "system prompt"],
    anchorId: "setting-captain-prompt",
  }),
  makeSetting({
    id: "captain:onboarding-wizard",
    tab: "captain",
    section: "Captain Mode",
    label: "First-run setup wizard",
    description: "Re-run the 3-step setup to connect ACP agents, switch between Simple and Advanced Mode, or add a project.",
    keywords: ["onboarding", "wizard", "setup", "first-run", "simple mode", "advanced mode", "captain"],
    anchorId: "setting-onboarding-wizard",
  }),
  makeSetting({
    id: "captain:default-child-agent",
    tab: "captain",
    section: "Child Session Defaults",
    label: "Default child agent",
    description: "Optional default agent, model, reasoning level, or mode for Captain-spawned child sessions and Teamwork runs (defaults to Inherit from Captain).",
    keywords: ["captain", "child", "default", "agent", "model", "reasoning", "effort", "mode", "inherit", "teamwork", "workstream"],
    anchorId: "setting-captain-default-child-agent",
  }),
  makeSetting({
    id: "captain:max-concurrent-local-workstreams",
    tab: "captain",
    section: "Resource Management & Concurrency",
    label: "Max concurrent local workstreams",
    description: "Maximum local Captain workstreams and Teamwork runs allowed at once (1–12); extra local runs queue FIFO.",
    keywords: ["resource", "resource guard", "concurrency", "queue", "workstreams", "captain", "teamwork", "limit", "parallel", "local"],
    anchorId: "setting-max-concurrent-local-workstreams",
  }),
  makeSetting({
    id: "captain:resource-guard-max-ram-percent",
    tab: "captain",
    section: "Resource Management & Concurrency",
    label: "RAM pressure threshold (%)",
    description: "Queue new local workstreams when host RAM usage exceeds this percentage (0 = disabled).",
    keywords: ["resource", "resource guard", "ram", "memory", "pressure", "guard", "threshold", "queue", "telemetry", "captain"],
    anchorId: "setting-resource-guard-max-ram-percent",
  }),
  makeSetting({
    id: "captain:resource-guard-max-cpu-percent",
    tab: "captain",
    section: "Resource Management & Concurrency",
    label: "CPU pressure threshold (%)",
    description: "Queue new local workstreams when host CPU usage exceeds this percentage (0 = disabled).",
    keywords: ["resource", "resource guard", "cpu", "processor", "pressure", "guard", "threshold", "queue", "telemetry", "captain"],
    anchorId: "setting-resource-guard-max-cpu-percent",
  }),
  makeSetting({
    id: "chat:sound-alerts-enabled",
    tab: "chat",
    section: "Sound Alerts & Notifications",
    label: "Enable sound alerts",
    description: "Play synthesized Web Audio cues for session events (run finished, errored, or permission needed).",
    keywords: ["sound", "audio", "alerts", "chime", "ping", "tone", "volume", "notifications"],
    anchorId: "setting-sound-alerts-enabled",
  }),
  makeSetting({
    id: "chat:sound-alert-preset",
    tab: "chat",
    section: "Sound Alerts & Notifications",
    label: "Sound preset & alert volume",
    description: "Choose the synthesized tone style (Soft Chime, Crisp Ping, Subtle Pop) and adjust alert loudness.",
    keywords: ["sound", "preset", "volume", "loudness", "chime", "ping", "pop", "preview"],
    anchorId: "setting-sound-alert-preset",
  }),
  makeSetting({
    id: "chat:desktop-notifications",
    tab: "chat",
    section: "Sound Alerts & Notifications",
    label: "Native OS desktop notifications",
    description: "Show system notifications when agents finish, error, or need approval while Helix is unfocused.",
    keywords: ["notifications", "desktop", "os", "alerts", "unfocused", "permission"],
    anchorId: "setting-desktop-notifications",
  }),
  makeSetting({
    id: "chat:experimental-project-worker-sync",
    tab: "chat",
    section: "Experimental",
    label: "Project sync with remote workers",
    description: "Enable pushing and pulling full project files, sessions, chats, and metadata to/from remote worker nodes without Git.",
    keywords: ["experimental", "sync", "remote", "worker", "workers", "project sync"],
    anchorId: "setting-experimental-project-worker-sync",
  }),
  makeSetting({
    id: "chat:context-transfer",
    tab: "chat",
    section: "Context Transfer",
    label: "Default context transfer mode",
    description: "Choose how Helix transfers conversation history when switching ACP agents in a non-empty chat.",
    keywords: ["context", "transfer", "switch agent", "compact", "history", "fresh start"],
    anchorId: "setting-context-transfer-default",
  }),
  makeSetting({
    id: "chat:quick-chat-permissions",
    tab: "chat",
    section: "Quick Chats",
    label: "Quick chat tool permissions",
    description: "Default tool approval policy for standalone Quick Chats without a project (Ask every time or Allow all).",
    keywords: ["quick chat", "permissions", "approval", "allow all", "policy", "tools"],
    anchorId: "setting-quick-chat-permissions",
  }),
  makeSetting({
    id: "chat:preferred-shell",
    tab: "chat",
    section: "Terminal",
    label: "Preferred shell",
    description: "Choose which shell Helix uses for ACP terminal commands and advertises to agents.",
    keywords: ["terminal", "shell", "powershell", "bash", "zsh", "cmd", "command"],
    anchorId: "setting-preferred-shell",
  }),
  makeSetting({
    id: "chat:app-control-enabled",
    tab: "chat",
    section: "Shell Control",
    label: "Allow AI agents to control app shell",
    description: "Expose helix-app tools so agents can change theme, toggle panels, open files, switch views, and adjust chat settings.",
    keywords: ["shell control", "app control", "helix-app", "mcp", "theme", "panels", "agents"],
    anchorId: "setting-app-control-enabled",
  }),
  makeSetting({
    id: "chat:app-control-workspace",
    tab: "chat",
    section: "Shell Control",
    label: "Allow session & workspace actions",
    description: "Allow agents to list and manage sessions, projects, custom themes, macros, skills, backend settings, MCP servers, and agent connections.",
    keywords: ["shell control", "workspace", "mcp", "sessions", "projects", "skills", "macros"],
    anchorId: "setting-app-control-workspace-enabled",
  }),
  makeSetting({
    id: "chat:autostart",
    tab: "chat",
    section: "Desktop",
    label: "Launch on system startup",
    description: "Automatically launch Helix when you sign in. Closing the window keeps Helix running in the system tray.",
    keywords: ["autostart", "startup", "login", "boot", "system tray", "desktop"],
    desktopOnly: true,
    anchorId: "setting-autostart",
  }),
  makeSetting({
    id: "chat:reset",
    tab: "chat",
    section: "Reset",
    label: "Reset Chat Settings",
    description: "Restore chat display toggles and session behavior to defaults.",
    keywords: ["reset", "defaults", "restore", "chat"],
    anchorId: "setting-chat-reset",
  }),

  // --- Connectors ---
  makeSetting({
    id: "connectors:messaging",
    tab: "connectors",
    section: "Messaging Connectors",
    label: "Telegram & Messaging Connectors",
    description: "Add and configure Telegram bots, execution modes (Captain, Direct, Task Queue), permission policies, pairing, and allowed senders.",
    keywords: ["connector", "connectors", "telegram", "bot", "messaging", "pair", "pairing", "allowed users", "remote", "notifications"],
    anchorId: "setting-connectors-list",
  }),

  // --- Macros ---
  makeSetting({
    id: "macros:global",
    tab: "macros",
    section: "Global Chat Macros",
    label: "Global Chat Macros",
    description: "Define reusable !trigger prompt shortcuts with optional {{args}} substitution for any chat.",
    keywords: ["macro", "macros", "trigger", "template", "args", "prompt", "snippet", "shortcut"],
    anchorId: "setting-macros-list",
  }),

  // --- Memory ---
  makeSetting({
    id: "memory:provider",
    tab: "memory",
    section: "Memory Provider",
    label: "Active Provider",
    description: "Choose how Helix stores and recalls cross-session memory (Local SQLite, Hindsight, or Disabled).",
    keywords: ["memory", "provider", "local", "sqlite", "hindsight", "vectorize", "disabled"],
    anchorId: "memory-provider-select",
  }),
  makeSetting({
    id: "memory:retrieval-mode",
    tab: "memory",
    section: "Memory Provider",
    label: "Retrieval Mode",
    description: "Configure on-demand MCP tools, Top-K Auto-Recall, Both, or Manual memory retrieval.",
    keywords: ["memory", "retrieval", "mcp", "auto-recall", "recall", "manual"],
    anchorId: "memory-retrieval-select",
  }),
  makeSetting({
    id: "memory:max-recall-items",
    tab: "memory",
    section: "Memory Provider",
    label: "Max Recall Items",
    description: "Maximum number of memory items recalled per prompt.",
    keywords: ["memory", "max", "recall", "limit", "top-k"],
    anchorId: "memory-max-recall-items",
  }),
  makeSetting({
    id: "memory:hindsight-config",
    tab: "memory",
    section: "Hindsight",
    label: "Hindsight Server, Bank & Timeouts",
    description: "Configure Hindsight Base URL, API key, default bank ID, project scoping, recall budget, max tokens, and timeouts.",
    keywords: ["hindsight", "memory", "bank", "scoping", "budget", "tokens", "timeouts", "api key", "url"],
    anchorId: "memory-hindsight-scoping",
  }),
  makeSetting({
    id: "memory:auto-retain",
    tab: "memory",
    section: "Memory Provider",
    label: "Auto-retain completed turns",
    description: "Periodically upsert a session transcript summary to memory every N turns.",
    keywords: ["memory", "auto-retain", "retain", "turns", "summary", "transcript"],
    anchorId: "setting-auto-retain",
  }),

  // --- Secrets ---
  makeSetting({
    id: "secrets:vault",
    tab: "secrets",
    section: "Encrypted Secrets Vault",
    label: "Encrypted Secrets Vault",
    description: "Store, copy {{secret:name}} references, rotate, and delete AES-256-GCM encrypted API keys and tokens.",
    keywords: ["secret", "secrets", "vault", "api key", "token", "rotate", "keychain", "aes", "mcp"],
    anchorId: "setting-secrets-vault",
  }),
  makeSetting({
    id: "secrets:agent-access",
    tab: "secrets",
    section: "Encrypted Secrets Vault",
    label: "Agent Secret Access",
    description: "Allow ACP agents to discover secret names and request access via the built-in helix-secrets MCP tool.",
    keywords: ["secret", "secrets", "agent", "mcp", "helix-secrets", "access", "approval", "permissions"],
    anchorId: "setting-secrets-agent-access",
  }),

  // --- Shortcuts ---
  makeSetting({
    id: "shortcuts:workspace-navigation",
    tab: "shortcuts",
    section: "Workspace Navigation Shortcuts",
    label: "Workspace Navigation Shortcuts",
    description: "Record custom keyboard shortcuts for Mission Control, Inbox, Pull Requests, and Issues & Work Items.",
    keywords: ["shortcut", "shortcuts", "hotkey", "keybinding", "mission control", "inbox", "pull requests", "issues", "keyboard"],
    anchorId: "setting-shortcuts-workspace",
  }),
  makeSetting({
    id: "shortcuts:general-chat",
    tab: "shortcuts",
    section: "General & Chat Shortcuts",
    label: "General & Chat Shortcuts",
    description: "Reference for built-in shortcuts including Ctrl+K command palette, Ctrl+, Settings, Ctrl+N new chat, / slash commands, and @ file mentions.",
    keywords: ["shortcut", "shortcuts", "ctrl+k", "command palette", "ctrl+,", "ctrl+n", "enter", "slash", "mention", "keyboard"],
    anchorId: "setting-shortcuts-general",
  }),
  makeSetting({
    id: "shortcuts:voice-dictation",
    tab: "shortcuts",
    section: "General & Chat Shortcuts",
    label: "Voice Dictation Shortcut (Ctrl+Shift+D)",
    description: "Start or stop local voice dictation in the chat composer using Ctrl+Shift+D.",
    keywords: ["shortcut", "voice", "dictation", "ctrl+shift+d", "microphone", "speech"],
    desktopOnly: true,
    anchorId: "setting-shortcuts-general",
  }),

  // --- Skills ---
  makeSetting({
    id: "skills:catalog-injection",
    tab: "skills",
    section: "Global Agent Skills",
    label: "Include skills catalog in new sessions",
    description: "Prepend a lightweight <available_skills> index on the first prompt of local ACP sessions so agents discover skills automatically.",
    keywords: ["skills", "catalog", "injection", "available_skills", "discover", "session", "prompt"],
    anchorId: "setting-skills-catalog-injection",
  }),
  makeSetting({
    id: "skills:manage",
    tab: "skills",
    section: "Global Agent Skills",
    label: "Manage Global SKILL.md Packages",
    description: "Create, edit, toggle, or delete reusable agentskills.io SKILL.md packages invoked with $skill-name.",
    keywords: ["skills", "skill.md", "agentskills", "global", "packages", "instructions"],
    anchorId: "setting-skills-list",
  }),

  // --- Source Control ---
  makeSetting({
    id: "source_control:providers",
    tab: "source_control",
    section: "Source Control & Issues",
    label: "GitHub, GitLab & Azure DevOps Hosts",
    description: "Configure authentication (Auto, Saved PAT, GitHub App, CLI, Environment) and custom self-hosted instances for PRs, Issues, and MCP tools.",
    keywords: ["source control", "github", "gitlab", "azure devops", "pat", "github app", "gh", "glab", "az", "pr", "pull request", "issues", "mcp", "host"],
    anchorId: "setting-source-control-hosts",
  }),

  // --- Storage ---
  makeSetting({
    id: "storage:usage-breakdown",
    tab: "storage",
    section: "Storage & Database",
    label: "Database & Attachment Usage Breakdown",
    description: "Inspect SQLite database size, WAL/SHM size, reclaimable freelist space, and attachment disk usage.",
    keywords: ["storage", "database", "sqlite", "disk", "size", "usage", "breakdown", "attachments", "wal"],
    anchorId: "setting-storage-usage",
  }),
  makeSetting({
    id: "storage:auto-retention",
    tab: "storage",
    section: "Automatic Retention",
    label: "Enable automatic cleanup",
    description: "Automatically prune old tool outputs, raw git diffs, and orphaned attachments once per day (7, 30, or 90 days).",
    keywords: ["storage", "retention", "automatic", "cleanup", "prune", "days", "diffs", "tool outputs"],
    anchorId: "storage-auto-retention-toggle",
  }),
  makeSetting({
    id: "storage:compact-database",
    tab: "storage",
    section: "Database Maintenance",
    label: "Compact Database",
    description: "Run WAL checkpoint and SQLite VACUUM to reclaim unused freelist pages without deleting data.",
    keywords: ["storage", "compact", "vacuum", "wal", "database", "reclaim", "shrink"],
    anchorId: "setting-storage-compact",
  }),
  makeSetting({
    id: "storage:manual-cleanup",
    tab: "storage",
    section: "Manual Cleanup",
    label: "Prune tool outputs, git diffs, attachments & old sessions",
    description: "Manually prune heavy tool payloads, raw git diffs, orphaned attachments, or delete inactive old sessions.",
    keywords: ["storage", "manual", "cleanup", "prune", "tool outputs", "diff", "diffs", "attachments", "delete sessions"],
    anchorId: "setting-storage-manual-cleanup",
  }),
  makeSetting({
    id: "storage:import-external-sessions",
    tab: "storage",
    section: "External Session History",
    label: "Import External Sessions",
    description: "Import local transcripts read-only from Claude Code (~/.claude), Codex (~/.codex), and Gemini CLI (~/.gemini).",
    keywords: ["import", "external", "sessions", "claude", "claude code", "codex", "gemini", "gemini cli", "history", "transcripts", "storage"],
    anchorId: "setting-storage-import-sessions",
  }),

  // --- Voice (desktop only) ---
  makeSetting({
    id: "voice:microphone",
    tab: "voice",
    section: "Voice Dictation",
    label: "Microphone & Permissions",
    description: "Choose your input microphone device and allow or reset microphone access for local voice dictation.",
    keywords: ["voice", "microphone", "mic", "input device", "permissions", "audio", "dictation"],
    desktopOnly: true,
    anchorId: "helix-voice-mic-select",
  }),
  makeSetting({
    id: "voice:model",
    tab: "voice",
    section: "Voice Dictation",
    label: "Voice Dictation Model",
    description: "Download, re-download, or delete the local ONNX speech-to-text model (NVIDIA Parakeet TDT).",
    keywords: ["voice", "model", "parakeet", "onnx", "speech", "stt", "download", "transcribe", "dictation"],
    desktopOnly: true,
    anchorId: "setting-voice-model",
  }),

  // --- Worker Nodes ---
  makeSetting({
    id: "worker_nodes:coordinator-url",
    tab: "worker_nodes",
    section: "Worker Nodes",
    label: "Coordinator Advertise URL",
    description: "Reachable HTTP(S) URL of this machine's helix-server so remote worker nodes can reach Teamwork MCP and Git Bundle endpoints.",
    keywords: ["worker", "coordinator", "advertise", "url", "helix-server", "teamwork", "mcp", "git bundle"],
    anchorId: "coordinator-advertise-url",
  }),
  makeSetting({
    id: "worker_nodes:nodes-and-fleet",
    tab: "worker_nodes",
    section: "Worker Nodes",
    label: "Remote Worker Nodes & Fleet Updates",
    description: "Add Remote Helix Server, SSH Tunnel, or Docker/Podman container worker nodes, sync settings, propagate skills, and run fleet updates.",
    keywords: ["worker", "node", "nodes", "remote", "ssh", "docker", "podman", "container", "fleet", "update", "sync", "skills", "teamwork"],
    anchorId: "setting-worker-nodes-list",
  }),

  // --- Worktrees ---
  makeSetting({
    id: "worktrees:checkpoints",
    tab: "worktrees",
    section: "Worktrees & Checkpoints",
    label: "Automatic per-turn worktree checkpoints",
    description: "Capture a lightweight Git snapshot before every prompt in a worktree session so you can preview and roll back working tree changes.",
    keywords: ["worktree", "checkpoint", "checkpoints", "snapshot", "rollback", "restore", "git"],
    anchorId: "setting-worktree-checkpoints-enabled",
  }),
  makeSetting({
    id: "worktrees:default-new-chats",
    tab: "worktrees",
    section: "Worktrees & Checkpoints",
    label: "Use Git worktree by default for new chats",
    description: "Start new project chats in an isolated Git worktree by default.",
    keywords: ["worktree", "git", "default", "new chats", "isolated", "branch"],
    anchorId: "setting-worktree-default-new-chats",
  }),
  makeSetting({
    id: "worktrees:trusted-repos",
    tab: "worktrees",
    section: "Trusted Worktree Hook Repositories",
    label: "Trusted Worktree Hook Repositories",
    description: "Inspect and manage repository trust for .helix.yaml worktree.setup and worktree.teardown hooks and .worktreeinclude files.",
    keywords: ["worktree", "hooks", "trust", "trusted", "helix.yaml", "worktreeinclude", "setup", "teardown", "repository"],
    anchorId: "setting-worktree-trusted-repos",
  }),
  makeSetting({
    id: "worktrees:auto-cleanup-merged-worktrees",
    tab: "worktrees",
    section: "Worktree Storage & Auto-Cleanup",
    label: "Auto-remove clean worktrees when PR merges or workstream finishes",
    description: "Automatically remove clean, merged git worktrees in the background while preserving full chat history.",
    keywords: ["worktree", "cleanup", "auto-cleanup", "merge", "merged", "disk", "storage", "prune", "branch", "resource"],
    anchorId: "setting-auto-cleanup-merged-worktrees",
  }),
  makeSetting({
    id: "worktrees:low-disk-space-warning-gb",
    tab: "worktrees",
    section: "Worktree Storage & Auto-Cleanup",
    label: "Low disk space warning threshold (GB)",
    description: "Show a low disk space warning badge when host free disk space drops below this threshold (0 = disabled).",
    keywords: ["disk", "space", "storage", "warning", "threshold", "gb", "worktree", "resource", "cleanup", "resource guard"],
    anchorId: "setting-low-disk-space-warning-gb",
  }),
  makeSetting({
    id: "worktrees:worktree-storage-cleanup",
    tab: "worktrees",
    section: "Worktree Storage & Auto-Cleanup",
    label: "Worktree storage & manual cleanup",
    description: "Inspect total worktree disk usage, host free space, and clean merged worktrees in one click.",
    keywords: ["worktree", "storage", "disk", "usage", "clean", "merged", "reclaim", "gb", "prune", "cleanup"],
    anchorId: "setting-worktree-storage-cleanup",
  }),
];

/**
 * Full searchable catalog containing all Settings categories and individual settings.
 */
export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  ...CATEGORY_SEARCH_ITEMS,
  ...INDIVIDUAL_SETTINGS_ITEMS,
];

function normalizeSearchQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function scoreItemAgainstTokens(
  item: SettingsSearchItem,
  fullQuery: string,
  tokens: readonly string[],
): SettingsSearchMatch | null {
  const labelLower = item.label.toLowerCase();
  const categoryLower = item.categoryLabel.toLowerCase();
  const sectionLower = (item.section ?? "").toLowerCase();
  const descriptionLower = item.description.toLowerCase();
  const keywordsLower = item.keywords.map((kw) => kw.toLowerCase());

  const matchedFieldSet = new Set<SettingsSearchMatchField>();
  let score = 0;

  for (const token of tokens) {
    let tokenMatched = false;

    if (labelLower === token) {
      score += 120;
      matchedFieldSet.add("label");
      tokenMatched = true;
    } else if (labelLower.startsWith(token)) {
      score += 85;
      matchedFieldSet.add("label");
      tokenMatched = true;
    } else if (labelLower.includes(token)) {
      score += 65;
      matchedFieldSet.add("label");
      tokenMatched = true;
    }

    if (categoryLower === token) {
      score += 75;
      matchedFieldSet.add("category");
      tokenMatched = true;
    } else if (categoryLower.startsWith(token)) {
      score += 55;
      matchedFieldSet.add("category");
      tokenMatched = true;
    } else if (categoryLower.includes(token)) {
      score += 40;
      matchedFieldSet.add("category");
      tokenMatched = true;
    }

    if (keywordsLower.some((kw) => kw === token)) {
      score += 55;
      matchedFieldSet.add("keyword");
      tokenMatched = true;
    } else if (keywordsLower.some((kw) => kw.startsWith(token))) {
      score += 42;
      matchedFieldSet.add("keyword");
      tokenMatched = true;
    } else if (keywordsLower.some((kw) => kw.includes(token))) {
      score += 32;
      matchedFieldSet.add("keyword");
      tokenMatched = true;
    }

    if (sectionLower && sectionLower.includes(token)) {
      score += 28;
      matchedFieldSet.add("section");
      tokenMatched = true;
    }

    if (descriptionLower.includes(token)) {
      score += 20;
      matchedFieldSet.add("description");
      tokenMatched = true;
    }

    if (!tokenMatched) {
      return null;
    }
  }

  // Whole-phrase bonuses so exact/phrase matches float cleanly to the top.
  if (labelLower === fullQuery) {
    score += 100;
  } else if (labelLower.startsWith(fullQuery)) {
    score += 45;
  } else if (labelLower.includes(fullQuery)) {
    score += 25;
  }

  if (item.kind === "category" && categoryLower === fullQuery) {
    score += 40;
  } else if (item.kind === "setting" && matchedFieldSet.has("label")) {
    score += 10;
  }

  return {
    item,
    score,
    matchedFields: Array.from(matchedFieldSet),
  };
}

/**
 * Pure search helper matching a query against Settings categories and individual settings
 * (labels, descriptions, category names, section headings, and keywords).
 */
export function searchSettings(
  query: string,
  options: SettingsSearchOptions = {},
): SettingsSearchMatch[] {
  const { isDesktopApp = true, includeCategories = true, limit } = options;
  const fullQuery = query.trim().toLowerCase();
  const tokens = normalizeSearchQuery(query);
  if (tokens.length === 0) {
    return [];
  }

  const matches: SettingsSearchMatch[] = [];
  for (const item of SETTINGS_SEARCH_ITEMS) {
    if (!isDesktopApp && item.desktopOnly) continue;
    if (!includeCategories && item.kind === "category") continue;

    const match = scoreItemAgainstTokens(item, fullQuery, tokens);
    if (match) {
      matches.push(match);
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const catCmp = compareSettingsTabLabels(
      a.item.categoryLabel,
      b.item.categoryLabel,
    );
    if (catCmp !== 0) return catCmp;
    if (a.item.kind !== b.item.kind) {
      return a.item.kind === "category" ? -1 : 1;
    }
    return compareSettingsTabLabels(a.item.label, b.item.label);
  });

  if (typeof limit === "number" && limit >= 0) {
    return matches.slice(0, limit);
  }
  return matches;
}

/**
 * Groups search matches by Settings category, sorted alphabetically by category label.
 */
export function groupSettingsSearchMatches(
  matches: readonly SettingsSearchMatch[],
): SettingsSearchGroup[] {
  const byTab = new Map<SettingsTab, SettingsSearchGroup>();
  for (const match of matches) {
    const existing = byTab.get(match.item.tab);
    if (existing) {
      existing.matches.push(match);
    } else {
      byTab.set(match.item.tab, {
        tab: match.item.tab,
        categoryLabel: match.item.categoryLabel,
        matches: [match],
      });
    }
  }
  return Array.from(byTab.values()).sort((a, b) =>
    compareSettingsTabLabels(a.categoryLabel, b.categoryLabel),
  );
}

/**
 * Returns the list of visible Settings tabs matching `query` in canonical Settings IA order.
 * When `query` is empty, returns all visible tabs in canonical Settings IA order.
 */
export function getMatchingSettingsTabs(
  query: string,
  options: Pick<SettingsSearchOptions, "isDesktopApp"> = {},
): SettingsTab[] {
  const { isDesktopApp = true } = options;
  const visibleCategories = SETTINGS_CATEGORIES.filter(
    (cat) => isDesktopApp || !cat.desktopOnly,
  );
  if (!query.trim()) {
    return visibleCategories.map((cat) => cat.id);
  }
  const matchedTabs = new Set(
    searchSettings(query, { isDesktopApp, includeCategories: true }).map(
      (m) => m.item.tab,
    ),
  );
  return visibleCategories
    .filter((cat) => matchedTabs.has(cat.id))
    .map((cat) => cat.id);
}
