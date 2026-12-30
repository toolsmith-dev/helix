import landingRaw from '../../content/landing.md?raw';

export const REPO_URL = 'https://github.com/toolsmith-dev/helix';
export const RELEASES_URL = 'https://github.com/toolsmith-dev/helix/releases/latest';
export const SITE_TITLE = 'Helix: Autonomous Captains & Unified Workspace for Coding Agents';
export const SITE_DESCRIPTION =
  'Orchestrate Claude Code, Codex, Antigravity, Devin Cloud, Hermes, Gemini CLI, and any ACP agent through Workspace & Project Captains, Mission Control Kanban, Simple & Advanced Mode, and Telegram connectors.';

export type WhyHelixIconKey = 'terminal' | 'cpu' | 'wifi-off';

export type CapabilityIconKey =
  | 'folder-kanban'
  | 'git-branch'
  | 'clock'
  | 'terminal'
  | 'code-2'
  | 'search'
  | 'database'
  | 'plug'
  | 'globe'
  | 'palette'
  | 'activity'
  | 'monitor';

export interface WhyHelixItem {
  title: string;
  description: string;
  icon: WhyHelixIconKey;
}

export interface PillarItem {
  id: string;
  badge: string;
  title: string;
  intro: string;
  bullets: { label: string; text: string }[];
  videoFilename: string;
  posterFilename: string;
  docSlug: string;
  guideLabel: string;
}

export interface FaqItem {
  question: string;
  answer: string;
  docSlug?: string;
  docLabel?: string;
}

export interface CapabilityRow {
  capability: string;
  description: string;
  icon: CapabilityIconKey;
}

export const HERO_DATA = {
  eyebrow: 'Captains · Simple & Advanced Mode · Mission Control · Telegram',
  headline: 'One workspace for every AI coding agent.',
  subheadline:
    'Orchestrate Claude Code, Codex, Antigravity, Devin Cloud, Hermes, Gemini CLI, and any ACP agent through autonomous Workspace & Project Captains, a live Mission Control Kanban board, Simple or Advanced Mode, and Telegram.',
  primaryCta: { label: 'Get Started', slug: 'getting-started' },
  secondaryCta: { label: 'Watch Demos', href: '#demos' },
  tertiaryCta: { label: 'Star on GitHub', href: REPO_URL },
  videoFilename: 'helix-promo.mp4',
  posterFilename: 'helix-promo-poster.png',
  caption:
    'Watch the Helix launch promo: unified ACP agents, offline Parakeet v3 voice dictation, Tron Grid & AI custom themes, and multi-model Agent Teamwork.',
};

export const ACP_AGENTS = [
  'Antigravity',
  'Claude Code',
  'Codex',
  'GitHub Copilot CLI',
  'Devin Cloud',
  'Devin CLI',
  'Hermes',
  'OpenCode',
  'Jcode',
  'Gemini CLI',
  'Oh My Pi (OMP)',
  'DeepSeek Harness',
  '+ Custom ACP',
];

export const WHY_HELIX_ITEMS: WhyHelixItem[] = [
  {
    title: 'Fragmented Interfaces & Context Loss',
    description:
      'One agent lives in a CLI, another in an IDE fork, another behind SSH, forcing you to re-configure MCP servers, memory, and copy-paste context across every handoff.',
    icon: 'terminal',
  },
  {
    title: 'Single-Model Bottlenecks',
    description:
      'Forcing one model to plan, implement, test, and review means either overpaying for frontier reasoning on routine edits or shipping missed edge cases.',
    icon: 'cpu',
  },
  {
    title: 'Fragile, Machine-Tethered Sessions',
    description:
      'Close a laptop lid or drop SSH and long-running refactors vanish, leaving you to reconstruct state and restart work from scratch.',
    icon: 'wifi-off',
  },
];

export const SOLUTION_PILLARS: PillarItem[] = [
  {
    id: 'unified-harness',
    badge: '01 / UNIFIED HARNESS',
    title: 'One Unified Multi-Harness Interface',
    intro:
      'Connect any ACP-compatible agent under Settings → ACP Agents and work across all of them in a single, consistent UI.',
    bullets: [
      {
        label: 'Five ACP Transports',
        text: 'Run agents over `stdio`, `http`, `websocket`, `hermes-gateway`, or `devin-cloud` (HTTP/REST v3 + ACP v2), local, remote, or cloud.',
      },
      {
        label: '15 Built-in Presets & Auto-Detect',
        text: 'Auto-detect installed agents in one click, authenticate in-app, or supply custom JSON configs with live connection tests.',
      },
      {
        label: 'Live Session Controls, Forking & Search',
        text: 'Switch agents mid-session with automatic context handoff, branch any turn with Fork from here, search full history via `Ctrl+K` FTS5 snippets, organize with tags, or import Claude Code, Codex, and Gemini CLI sessions.',
      },
      {
        label: 'Rich Chat, PTY Terminal & Tiled Layouts',
        text: 'Stream Thinking blocks, tool cards, live `plan` checklists, interactive Mermaid diagrams, KaTeX math, a multi-tab PTY Terminal panel, `$` ACP Skills, `!` macros, `/btw` side questions, and pop-out windows.',
      },
    ],
    videoFilename: 'demo-unified-harness.mp4',
    posterFilename: 'demo-unified-harness-poster.png',
    docSlug: 'acp-agents',
    guideLabel: 'ACP Agents',
  },
  {
    id: 'agent-teamwork',
    badge: '02 / AGENT TEAMWORK',
    title: 'Multi-Model Agent Teamwork',
    intro:
      'Stop forcing one model to do everything. Enable Teamwork in the composer (or run `/team [goal]`) to orchestrate specialized roles in parallel.',
    bullets: [
      {
        label: 'Auto Team & Role-Based Routing',
        text: 'Start instantly with single-pass Auto Team role & plan generation, or route Planner, Implementer, Tester, and Reviewer roles to distinct ACP agents, models, and saved presets.',
      },
      {
        label: 'Visual Execution Graph (DAG)',
        text: 'Inspect the redesigned Execution Graph with stage lanes, live task cards, `completed` / `needs_rework` / `failed` loops, and crash-resilient Resume UI.',
      },
      {
        label: 'Worktree Isolation & Distributed Workers',
        text: 'Run parallel workers in isolated git worktrees locally, or pin roles to remote Linux, macOS, and Docker worker nodes over SSH or Remote Helix.',
      },
    ],
    videoFilename: 'demo-agent-teamwork.mp4',
    posterFilename: 'demo-agent-teamwork-poster.png',
    docSlug: 'agent-teamwork',
    guideLabel: 'Agent Teamwork',
  },
  {
    id: 'remote-headless',
    badge: '03 / HEADLESS & PWA',
    title: 'Remote Headless Server & Mobile PWA',
    intro:
      'Start a job at your desk, close your laptop, and check in from your phone or another browser without losing a single token.',
    bullets: [
      {
        label: 'Embedded or Standalone Server',
        text: 'Enable Remote Access in the desktop app or deploy `helix-server` on Linux, macOS, or Windows (`--host`, `--port`, `--db`, `--static-dir`).',
      },
      {
        label: 'One-Click & QR Pairing',
        text: 'Pair browsers and phones via `/?pair=<CODE>` or QR code with revocable device-scoped Bearer tokens.',
      },
      {
        label: 'Disconnect-Resilient Reconnect',
        text: 'Runs and PTY terminals (256 KB scrollback) persist to SQLite on the server; reopen your browser or phone to hydrate live streams, Thinking blocks, plans, and pending approvals.',
      },
      {
        label: 'Always-On Automations, CLI & Mobile PWA',
        text: 'Run scheduled cron Automations and the unattended Task Queue 24/7 on `helix-server`, script remote agents via `helix-cli --server`, or install the Mobile PWA with its terminal touch keybar.',
      },
    ],
    videoFilename: 'demo-remote-headless.mp4',
    posterFilename: 'demo-remote-headless-poster.png',
    docSlug: 'remote-headless-pwa',
    guideLabel: 'Remote & PWA',
  },
];

export const CAPABILITIES: CapabilityRow[] = [
  {
    capability: 'Workspace & Project Captains',
    description:
      'Single-thread autonomous orchestration with Workspace -> Project Captain delegation, zero-token conditional wakeups persisted in SQLite, inline Milestone Acknowledge, and cross-device Unified Inbox.',
    icon: 'folder-kanban',
  },
  {
    capability: 'Simple & Advanced Mode + Kanban',
    description:
      'Distraction-free Simple Mode on desktop & mobile (clean 2-row nav), one-click switch to Advanced Mode with dedicated CAPTAINS sidebar, and live 4-column Mission Control (Queued -> In Progress -> Ready -> Done).',
    icon: 'monitor',
  },
  {
    capability: 'Telegram & Messaging Connectors',
    description:
      'Long-polling Telegram Bot API with zero public webhooks, /pair access control, 3 execution modes (Captain, Direct, Task Queue), 4 permission policies, and 20 native slash commands.',
    icon: 'plug',
  },
  {
    capability: 'Resource Guards & Worktree Cleanup',
    description:
      'Live CPU/RAM telemetry, local concurrency cap (1-12, default 3), RAM/CPU pressure queueing, automatic post-merge git worktree cleanup, low-disk alerts, and instant Settings Search.',
    icon: 'git-branch',
  },
  {
    capability: 'Workflows, Automations & Task Queue',
    description:
      'Git-tracked .helix/workflows/ YAML Stage-DAGs with shell checks, bounded Review-Fix loops, and Human Approval Gates, alongside visual cron Automations and the 4-column Task Queue.',
    icon: 'clock',
  },
  {
    capability: 'Webhooks, OpenAPI 3.1 & Headless CLI',
    description:
      'Trigger workflows via HMAC-SHA256 inbound webhooks with replay protection and JSONPath mapping, stream signed outbound events, explore OpenAPI 3.1, or script runs via helix-cli.',
    icon: 'terminal',
  },
  {
    capability: 'Interactive PTY Terminal & Rich Chat',
    description:
      'Multi-tab xterm.js PTY terminal with shell switcher, 256 KB reconnect scrollback, and mobile touch keybar, alongside Mermaid diagrams, KaTeX math, and Markdown quote popovers.',
    icon: 'code-2',
  },
  {
    capability: 'Session Fork, FTS5 Search & Importers',
    description:
      'Branch any turn with Fork from here (ACP session/fork), search full history via Ctrl+K FTS5 snippets, organize with color-coded tags, and import Claude Code, Codex, or Gemini CLI history.',
    icon: 'search',
  },
  {
    capability: 'MCP Servers, OAuth 2.1 & Secrets',
    description:
      'Global, project, and session MCP servers (stdio / http) with OAuth 2.1 (PKCE S256, dynamic registration, local Helix OAuth proxy) plus encrypted Secrets vault.',
    icon: 'database',
  },
  {
    capability: 'Integrated Browser (CDP)',
    description:
      'CDP-powered Integrated Browser with /browse, headless viewport streaming, and browser_manual_login for OAuth/2FA.',
    icon: 'globe',
  },
  {
    capability: 'Local Voice & Glassmorphic Themes',
    description:
      'Offline Parakeet v3 voice dictation, Tron Grid default theme, synced background image uploads (up to 20 MB), Custom Theme JSON export, and AI Theme Designer.',
    icon: 'palette',
  },
  {
    capability: 'Remote Workers, Stats & Auto-Update',
    description:
      'Dispatch builds & tests to SSH, Remote Helix, or Docker/Podman nodes, inspect TPS/TTFT Usage Reports with provider quotas, and stay current via GitHub Releases auto-updater.',
    icon: 'activity',
  },
];

export type InstallMode = 'server' | 'desktop';
export type InstallOs = 'macos' | 'linux' | 'windows';

export interface InstallCommandEntry {
  shellLabel: string;
  prompt: string;
  command: string;
  noAutoUpdateCommand?: string;
  note: string;
}

export const INSTALL_COMMANDS: Record<InstallMode, Record<InstallOs, InstallCommandEntry>> = {
  server: {
    linux: {
      shellLabel: 'helix-server · Linux (systemd)',
      prompt: '$ ',
      command: 'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash',
      noAutoUpdateCommand:
        'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --no-auto-update',
      note: 'Installs helix-server + web UI, enables a systemd autostart service, and enables idle-only auto-updates by default. Run `helix-server service logs` for your pairing URL and QR code.',
    },
    macos: {
      shellLabel: 'helix-server · macOS (launchd)',
      prompt: '$ ',
      command: 'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash',
      noAutoUpdateCommand:
        'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --no-auto-update',
      note: 'Installs helix-server + web UI (Apple Silicon or Intel), enables a launchd autostart agent, and enables idle-only auto-updates by default. Run `helix-server service logs` for your pairing URL and QR code.',
    },
    windows: {
      shellLabel: 'helix-server · Windows (PowerShell)',
      prompt: 'PS> ',
      command: 'irm https://toolsmith-dev.github.io/helix/install.ps1 | iex',
      noAutoUpdateCommand:
        '& ([scriptblock]::Create((irm https://toolsmith-dev.github.io/helix/install.ps1))) -NoAutoUpdate',
      note: 'Installs helix-server + web UI to %LOCALAPPDATA%\\helix-server, adds it to PATH, configures a Windows autostart task, and enables idle-only auto-updates by default.',
    },
  },
  desktop: {
    macos: {
      shellLabel: 'Helix Desktop · macOS',
      prompt: '$ ',
      command:
        'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --desktop',
      note: 'Downloads the latest macOS .dmg (Apple Silicon or Intel), installs Helix.app to /Applications, and launches it. Future releases auto-update in-app.',
    },
    linux: {
      shellLabel: 'Helix Desktop · Linux',
      prompt: '$ ',
      command:
        'curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --desktop',
      note: 'Automatically installs the latest .deb (Debian/Ubuntu), .rpm (Fedora/RHEL), or .AppImage from GitHub Releases.',
    },
    windows: {
      shellLabel: 'Helix Desktop · Windows (PowerShell)',
      prompt: 'PS> ',
      command:
        '& ([scriptblock]::Create((irm https://toolsmith-dev.github.io/helix/install.ps1))) -Desktop',
      note: 'Downloads and launches the latest Windows x64 installer from GitHub Releases. Future releases auto-update in-app.',
    },
  },
};

export const QUICKSTART_SERVER_CMD = INSTALL_COMMANDS.server.linux.command;

export const QUICKSTART_DESKTOP_STEPS = [
  {
    step: '01',
    title: 'Download for macOS, Linux, or Windows',
    detail:
      'Grab the latest `.dmg` (Apple Silicon / Intel), `.deb` / `.AppImage` / `.rpm`, or `.exe` / `.msi` installer from GitHub Releases.',
  },
  {
    step: '02',
    title: 'Connect Your ACP Agents',
    detail: 'Pick from 15 built-in presets (or Auto-Detect installed agents) under Settings → ACP Agents and verify in one click.',
  },
  {
    step: '03',
    title: 'Auto-Updates & Remote Access',
    detail: 'Existing installs update automatically; toggle Remote Access anytime to pair your phone.',
  },
];

export const FAQS: FaqItem[] = [
  {
    question: 'How do Helix Workflows and Human Approval Gates work?',
    answer:
      'Commit repeatable `helix.workflow/v1` YAML or Markdown pipelines under `.helix/workflows/` to combine parallel ACP agent stages, deterministic shell checks (`exit_0`, `exit_nonzero`, `output_matches`), bounded Review-Fix loops (1 to 10 passes), and durable Human Approval Gates. Gates pause execution safely in SQLite with spec, diff, and screenshot previews and can be approved, routed for rework, or aborted from Desktop, Mobile PWA, Telegram, or HTTP RPC. You can also author pipelines in the Visual/YAML Split Editor or convert any completed Teamwork run with 1-click Save as Workflow.',
    docSlug: 'workflows',
    docLabel: 'Helix Workflows guide',
  },
  {
    question: 'Can I trigger Helix Workflows from GitHub, Linear, Sentry, or CI via Webhooks & OpenAPI 3.1?',
    answer:
      'Yes. Create inbound webhook endpoints (`POST /api/webhooks/workflows/{slug}`) with HMAC-SHA256 signature verification, timestamp replay protection, atomic delivery idempotency, JSONPath input mapping, and filter rules, plus subscribe to signed outbound lifecycle events (`workflow.run.started`, `workflow.gate.awaiting`, `workflow.gate.resolved`, `workflow.run.completed`, `workflow.run.failed`). Every endpoint and schema is published in the live OpenAPI 3.1 specification at `GET /api/openapi.json` and our interactive API Reference.',
    docSlug: 'webhooks-and-api',
    docLabel: 'Webhooks & OpenAPI 3.1 API guide',
  },
  {
    question: 'How do Workspace Captains, Project Captains, and zero-token wakeups work?',
    answer:
      'A Workspace Captain spans all your registered repositories and delegates repo-scoped work downward to dedicated Project Captains via `captain_delegate_to_project`. Captains spawn parallel workstreams in isolated git worktrees, run multi-agent Teamwork, and post inline Milestone and Alert cards you can acknowledge directly in chat (synced via SQLite with the Unified Inbox). For waiting on CI or PRs, Helix-native conditional wakeups (`captain_schedule_wakeup`) run a local `checkCommand` on schedule at 0 LLM token cost and only wake the model when `wakeOn` matches `exit_0`, `exit_nonzero`, or `output_changed`, surviving restarts in SQLite.',
    docSlug: 'captains-and-simple-mode',
    docLabel: 'Captains & Simple Mode guide',
  },
  {
    question: 'What is the difference between Simple Mode, Advanced Mode, and Mission Control?',
    answer:
      'Simple Mode gives you a distraction-free single-thread Captain workspace on desktop and mobile (with a clean 2-row mobile nav bar for Chat, Mission Control, Inbox, PRs, and Issues). Click the Simple | Advanced segmented pill in the TitleBar anytime to unlock Advanced Mode with the dedicated collapsible CAPTAINS sidebar, expandable workstreams, inline `+` scope picker, multi-project file browser, tiled panes, and PTY terminal. Mission Control provides a live 4-column Kanban board (Queued -> In Progress -> Ready -> Done) plus List view, 24h / 7d / All delivery filters, and git worktree branch badges.',
    docSlug: 'mission-control-board',
    docLabel: 'Mission Control Board guide',
  },
  {
    question: 'How do I chat with Helix and my Captains from Telegram?',
    answer:
      'Configure a Telegram bot under Settings -> Connectors. Helix uses long-polling against the Telegram Bot API so no public webhook or port forwarding is required. Generate a pairing code, send `/pair <code>` from Telegram, and choose Captain mode (default, workspace or project-scoped), Direct Session, or Task Queue, alongside 4 permission policies (Interactive, Safe, Allow All, Deny All) and 20 native slash commands including `/status`, `/tasks`, `/mode`, `/model`, `/agent`, `/project`, and `/cancel`.',
    docSlug: 'messaging-connectors-telegram',
    docLabel: 'Telegram & Messaging Connectors guide',
  },
  {
    question: 'How does Helix manage local CPU/RAM load and merged git worktree disk space?',
    answer:
      'Helix injects live local CPU and RAM telemetry into Captain workspace state, enforces a configurable local concurrency cap (`maxConcurrentLocalWorkstreams`, 1-12, default 3) and RAM/CPU pressure guards (default 85% RAM / 90% CPU) that queue excess local workstreams cleanly with manual Force Start, and automatically cleans up clean merged git worktrees (`autoCleanupMergedWorktrees`, default on) while preserving full session history. You can also monitor free disk space and run manual cleanup under Settings -> Worktrees.',
    docSlug: 'resources-and-worktrees',
    docLabel: 'Resource Management & Worktrees guide',
  },
  {
    question: 'Which AI coding agents work with Helix?',
    answer:
      'Any agent that speaks the Agent Client Protocol (ACP) over `stdio`, `http`, `websocket`, `hermes-gateway`, or `devin-cloud` (Devin Cloud HTTP/REST v3 + ACP v2). Helix includes 15 built-in presets: Antigravity, Claude Code, Codex, GitHub Copilot CLI, Hermes (Local, Remote HTTP Gateway, Remote SSH), OpenCode, Oh My Pi (OMP), Jcode, Devin Cloud, Devin CLI, Devin Desktop, Gemini CLI, and DeepSeek Harness.',
    docSlug: 'acp-agents',
    docLabel: 'ACP Agents guide',
  },
  {
    question: 'Can I mix different models, agents, and remote machines inside Agent Teamwork?',
    answer:
      'Yes. By default, Auto Team generates a role roster and plan in a single pass, or you can customize Teamwork Setup so each role (Planner, Implementer, Tester, Reviewer, or custom roles) targets a different ACP agent, model, reasoning effort, and even a pinned Remote Worker node (SSH, Remote Helix, or Docker).',
    docSlug: 'agent-teamwork',
    docLabel: 'Agent Teamwork guide',
  },
  {
    question: 'What happens if I close my browser, laptop, or restart during a long run?',
    answer:
      'When connected to `helix-server` (or the desktop app’s embedded remote server), prompts, PTY terminals (256 KB scrollback), and Agent Teamwork runs keep executing on the server and persist to SQLite. Reconnecting automatically hydrates live output, tool calls, plans, and pending approvals, and Teamwork includes crash/restart reconciliation with an idempotent Resume UI.',
    docSlug: 'remote-headless-pwa',
    docLabel: 'Remote & Headless Server guide',
  },
  {
    question: 'Does Helix require a cloud account?',
    answer:
      'No. Helix is local-first. Your projects, sessions, SQLite database, encrypted secrets vault, offline voice dictation, and local memory stay on your machine or your own headless server.',
  },
  {
    question: 'Which memory backend should I use: SQLite or Hindsight?',
    answer:
      'By default, Helix uses Local SQLite for zero-setup cross-session memory on a single machine. If you use Remote Workers across multiple machines and want your local Helix instance and remote workers to share memory, switch to Hindsight under Settings → Memory and point each machine to the same Hindsight server and memory bank.',
    docSlug: 'workspace-memory-mcp-browser',
    docLabel: 'Workspace, Memory & MCP guide',
  },
  {
    question: 'How do Scheduled Automations and the unattended Task Queue work?',
    answer:
      'Configure recurring jobs under Settings → Automations with a visual 5-field cron builder, IANA/DST timezone support, prompt variables (`{{date}}`, `{{time}}`, `{{project}}`, `{{automation}}`), headless ACP or Teamwork presets, and Run History. For backlog work, open Project → Task Queue to queue manual tasks or GitHub, Azure DevOps, and GitLab issues across a 4-column board (Queued, Running, Needs Review, Completed) with configurable concurrency (1-8), retries (0-3), isolated git worktrees, diff review, and one-click merge or PR creation. Both run continuously in the desktop app and on headless `helix-server`.',
    docSlug: 'automations-and-task-queue',
    docLabel: 'Scheduled Automations & Task Queue guide',
  },
  {
    question: 'Can I run Helix non-interactively in scripts and CI/CD pipelines?',
    answer:
      'Yes. The standalone `helix-cli` binary runs configured ACP agents non-interactively with `helix-cli run -p "<prompt>"` (or piped stdin), `helix-cli agents`, and `helix-cli quota`. It supports `--format text|json|ndjson`, `--output-schema` JSON Schema validation, `--permission-policy` (`deny-all` by default, `read-only`, `allow-all`, or `allow:tool1,tool2`), CI exit codes (`0` success through `5` agent not found), and remote execution against a running `helix-server` via `--server` and `--token`.',
    docSlug: 'helix-cli-and-quotas',
    docLabel: 'Headless CLI & Provider Quotas guide',
  },
  {
    question: 'How does Helix track provider rate limits and quotas?',
    answer:
      'Helix monitors rate-limit and quota headroom for Claude, Codex, Gemini, and Antigravity. A subtle quota badge in the chat composer status bar displays remaining percentage and reset countdown with a detail popover, the Usage & Statistics modal shows a full provider breakdown, and `helix-cli quota` exposes the same data in scripts. Checks use 120-second caching and exponential backoff on HTTP `429` responses.',
    docSlug: 'helix-cli-and-quotas',
    docLabel: 'Headless CLI & Provider Quotas guide',
  },
  {
    question: 'How do I connect OAuth-protected remote MCP servers?',
    answer:
      'In the MCP Servers modal, choose the Remote OAuth MCP preset (or set Auth mode to OAuth 2.1 on any HTTP MCP server). Helix handles OAuth 2.1 metadata discovery, PKCE (S256), and Dynamic Client Registration, with optional manual Client ID, Secrets-backed Client Secret, and Scopes. It supports local loopback callbacks, HTTPS callbacks, and manual callback URL paste for headless setups. Tokens stay encrypted at rest and are injected transparently by the local Helix OAuth Proxy (`127.0.0.1`) with automatic refresh so agents never see raw OAuth tokens.',
    docSlug: 'workspace-memory-mcp-browser',
    docLabel: 'Workspace, Memory & MCP guide',
  },
  {
    question: 'Can I import existing chat history, fork conversations, or search past messages?',
    answer:
      'Yes. Open the sidebar More menu → Import Sessions for read-only discovery and one-click import of local sessions from Claude Code (`~/.claude`), Codex (`~/.codex`), and Gemini CLI (`~/.gemini`), auto-matched to projects or imported as Quick Chats. Click Fork from here on any assistant turn to branch a thread (using native ACP `session/fork` with local fallback), organize sessions with color-coded Conversation Tags, and press `Ctrl+K` for BM25-ranked SQLite FTS5 full-text search with highlighted Message Matches.',
    docSlug: 'getting-started',
    docLabel: 'Getting Started guide',
  },
  {
    question: 'Does Helix include an interactive terminal, Mermaid/KaTeX rendering, GitLab support, and custom themes?',
    answer:
      'Yes. Every session includes a multi-tab Terminal panel (`xterm.js` + `portable-pty`) with a paired shell switcher, mobile touch keybar, and 256 KB reconnect scrollback (separate from ACP Console). Chat markdown renders theme-synced Mermaid diagrams (with Source/Diagram toggle and zoom modal) and KaTeX math (`$...$` and `$$...$$`, preserving currency and `$skill` tokens). Source Control supports GitLab (`gitlab.com` and self-hosted `/api/v4`) alongside GitHub and Azure DevOps, plus AI Commit Message and PR draft generation and global or per-project default git worktrees. Custom themes under Settings → Appearance also support synced background image uploads (up to 20 MB) and glassmorphic surface controls.',
    docSlug: 'getting-started',
    docLabel: 'Getting Started guide',
  },
];

export type AcpTransportCategory = 'stdio' | 'http-ws' | 'hermes-gateway' | 'devin-cloud';

export interface AcpAgentProfile {
  id: string;
  name: string;
  shortName: string;
  icon: string;
  monochrome?: boolean;
  color: string;
  transport: string;
  transportCategory: AcpTransportCategory;
  command: string;
  sampleModel: string;
  sampleEffort: 'Low' | 'Medium' | 'High' | 'XHigh';
  latency: string;
  ring: 'inner' | 'outer';
  tagline: string;
  tiltDeg: number;
}

export const ACP_AGENT_CATALOG: AcpAgentProfile[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    shortName: 'Claude Code',
    icon: 'agents/claude.svg',
    color: '#f97316',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'npx -y @agentclientprotocol/claude-agent-acp',
    sampleModel: 'Claude Opus 4.6',
    sampleEffort: 'High',
    latency: '14ms',
    ring: 'inner',
    tagline: 'Deep architecture, refactors & extended thinking',
    tiltDeg: -6,
  },
  {
    id: 'codex',
    name: 'Codex',
    shortName: 'Codex',
    icon: 'agents/openai.svg',
    monochrome: true,
    color: '#10b981',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'npx -y @agentclientprotocol/codex-acp',
    sampleModel: 'GPT-5.4 Codex',
    sampleEffort: 'XHigh',
    latency: '11ms',
    ring: 'inner',
    tagline: 'High-speed autonomous coding & test loops',
    tiltDeg: 5,
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'Antigravity',
    icon: 'agents/antigravity.svg',
    color: '#00d9ff',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'agy acp',
    sampleModel: 'Gemini Neon',
    sampleEffort: 'High',
    latency: '9ms',
    ring: 'inner',
    tagline: 'Agentic full-stack engineering with rich tools',
    tiltDeg: -9,
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    shortName: 'Gemini CLI',
    icon: 'agents/gemini.svg',
    color: '#60a5fa',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'npx -y @google/gemini-cli --acp',
    sampleModel: 'Gemini 2.5 Pro',
    sampleEffort: 'Medium',
    latency: '12ms',
    ring: 'inner',
    tagline: 'Massive context window & fast repo analysis',
    tiltDeg: 7,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    shortName: 'Copilot',
    icon: 'agents/copilot.svg',
    monochrome: true,
    color: '#8957e5',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'copilot --acp',
    sampleModel: 'Copilot Auto Model',
    sampleEffort: 'High',
    latency: '12ms',
    ring: 'outer',
    tagline: 'GitHub Copilot subscription with native ACP stdio',
    tiltDeg: -3,
  },
  {
    id: 'devin-cloud',
    name: 'Devin Cloud',
    shortName: 'Devin Cloud',
    icon: 'agents/devin.svg',
    color: '#8b5cf6',
    transport: 'devin-cloud',
    transportCategory: 'devin-cloud',
    command: 'wss://api.devin.ai/acp/live',
    sampleModel: 'Devin Cloud v3',
    sampleEffort: 'High',
    latency: '28ms',
    ring: 'inner',
    tagline: 'Cloud REST v3 + ACP v2 live WebSocket sessions',
    tiltDeg: -4,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    shortName: 'OpenCode',
    icon: 'agents/opencode.svg',
    monochrome: true,
    color: '#38bdf8',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'opencode acp',
    sampleModel: 'OpenCode Multi-Provider',
    sampleEffort: 'Medium',
    latency: '10ms',
    ring: 'outer',
    tagline: 'Open-source provider-flexible ACP runtime',
    tiltDeg: 9,
  },
  {
    id: 'hermes',
    name: 'Hermes',
    shortName: 'Hermes',
    icon: 'agents/hermes.svg',
    monochrome: true,
    color: '#f59e0b',
    transport: 'gateway / ssh',
    transportCategory: 'hermes-gateway',
    command: 'hermes acp · gateway · ssh',
    sampleModel: 'Hermes Local / Gateway',
    sampleEffort: 'High',
    latency: '16ms',
    ring: 'outer',
    tagline: 'Local stdio, Remote HTTP Gateway & SSH presets',
    tiltDeg: -7,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek Harness',
    shortName: 'DeepSeek',
    icon: 'agents/deepseek.svg',
    color: '#3b82f6',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'dsh --profile acp',
    sampleModel: 'DeepSeek R1 / V3',
    sampleEffort: 'High',
    latency: '15ms',
    ring: 'outer',
    tagline: 'High-efficiency reasoning & local harness profile',
    tiltDeg: 4,
  },
  {
    id: 'devin-cli',
    name: 'Devin CLI & Desktop',
    shortName: 'Devin CLI',
    icon: 'agents/devin.svg',
    color: '#a78bfa',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'devin acp',
    sampleModel: 'Devin Local ACP',
    sampleEffort: 'Medium',
    latency: '13ms',
    ring: 'outer',
    tagline: 'Local Devin CLI and Devin Desktop subprocesses',
    tiltDeg: -5,
  },
  {
    id: 'jcode',
    name: 'Jcode',
    shortName: 'Jcode',
    icon: 'agents/jcode.svg',
    color: '#7dd3fc',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'jcode acp',
    sampleModel: 'Jcode ACP Runtime',
    sampleEffort: 'Medium',
    latency: '10ms',
    ring: 'outer',
    tagline: 'Fast lightweight terminal-native coding agent',
    tiltDeg: 8,
  },
  {
    id: 'omp',
    name: 'Oh My Pi (OMP)',
    shortName: 'Oh My Pi',
    icon: 'agents/omp.svg',
    color: '#f43f5e',
    transport: 'stdio',
    transportCategory: 'stdio',
    command: 'omp acp',
    sampleModel: 'OMP Multi-Agent',
    sampleEffort: 'High',
    latency: '11ms',
    ring: 'outer',
    tagline: 'Composable local coding agent harness',
    tiltDeg: -8,
  },
  {
    id: 'custom-acp',
    name: '+ Any Custom ACP',
    shortName: 'Custom ACP',
    icon: 'agents/custom-acp.svg',
    color: '#22d3ee',
    transport: 'http / ws',
    transportCategory: 'http-ws',
    command: 'Custom stdio / HTTP+SSE / WebSocket JSON',
    sampleModel: 'Your Own ACP Agent',
    sampleEffort: 'High',
    latency: '8ms',
    ring: 'outer',
    tagline: 'Bring any custom JSON command, SSE, or WebSocket server',
    tiltDeg: 6,
  },
];

export interface PromoChapter {
  timeSec: number;
  timeLabel: string;
  label: string;
  accent: string;
}

export const PROMO_CHAPTERS: PromoChapter[] = [
  { timeSec: 0, timeLabel: '0:00', label: 'The Fragmentation', accent: '#f43f5e' },
  { timeSec: 12, timeLabel: '0:12', label: 'Helix Reveal', accent: '#00d9ff' },
  { timeSec: 18, timeLabel: '0:18', label: 'ACP Orbit & Collapse', accent: '#38bdf8' },
  { timeSec: 28, timeLabel: '0:28', label: 'Offline Voice', accent: '#10b981' },
  { timeSec: 36, timeLabel: '0:36', label: 'AI Theme Studio', accent: '#f43ff0' },
  { timeSec: 48, timeLabel: '0:48', label: 'Agent Teamwork DAG', accent: '#8b5cf6' },
];

export interface TeamworkRelayStage {
  id: 'planner' | 'implementers' | 'tester' | 'reviewer';
  step: string;
  role: string;
  machine: string;
  machineBadge: string;
  title: string;
  detail: string;
  branch?: string;
  agents: { name: string; model: string; icon: string; monochrome?: boolean; color: string }[];
  accent: string;
  statusText: string;
}

export const TEAMWORK_RELAY_STAGES: TeamworkRelayStage[] = [
  {
    id: 'planner',
    step: '01',
    role: 'Planner',
    machine: 'Local Desktop',
    machineBadge: 'Tauri v2 · SQLite',
    title: 'Decomposes your prompt into a live DAG',
    detail:
      'Run `/team Add sliding-window rate limits + webhook retries`. The Planner splits work into independent stages with crisp acceptance checks.',
    agents: [
      {
        name: 'Claude Code',
        model: 'Claude Opus 4.6',
        icon: 'agents/claude.svg',
        color: '#f97316',
      },
    ],
    accent: '#8b5cf6',
    statusText: '4 tasks · 3 stages planned',
  },
  {
    id: 'implementers',
    step: '02',
    role: 'Parallel Implementers',
    machine: 'Isolated Git Worktrees',
    machineBadge: '2 parallel branches',
    title: 'Two different agents ship in parallel with zero file conflicts',
    detail:
      'Codex builds the token bucket in `helix-tw-t1` while Antigravity implements Retry-After headers in `helix-tw-t2` at the exact same time.',
    branch: 'helix-tw-t1 · helix-tw-t2',
    agents: [
      {
        name: 'Codex',
        model: 'GPT-5.4 Codex',
        icon: 'agents/openai.svg',
        monochrome: true,
        color: '#10b981',
      },
      {
        name: 'Antigravity',
        model: 'Gemini Neon',
        icon: 'agents/antigravity.svg',
        color: '#00d9ff',
      },
    ],
    accent: '#00d9ff',
    statusText: 'Parallel worktrees running',
  },
  {
    id: 'tester',
    step: '03',
    role: 'Tester',
    machine: 'Remote Linux Worker',
    machineBadge: 'SSH · Docker · Zero-config sync',
    title: 'Dispatches heavy builds & tests to your beefy Linux box',
    detail:
      'Git bundles sync automatically to `proxmox-linux`. Gemini CLI runs unit + integration suites remotely and feeds structured failures back to rework loops.',
    agents: [
      {
        name: 'Gemini CLI',
        model: 'Gemini 2.5 Pro',
        icon: 'agents/gemini.svg',
        color: '#60a5fa',
      },
    ],
    accent: '#10b981',
    statusText: '38/38 assertions passing',
  },
  {
    id: 'reviewer',
    step: '04',
    role: 'Reviewer + Mobile Approval',
    machine: 'Headless Server -> Phone PWA',
    machineBadge: 'QR Paired · Live Stream',
    title: 'Audits the diff and sends a ready-to-merge PR to your pocket',
    detail:
      'Hermes reviews security boundaries, drafts the GitHub / GitLab PR, and streams the final diff straight to your phone over `helix-server`.',
    agents: [
      {
        name: 'Hermes',
        model: 'Hermes Gateway',
        icon: 'agents/hermes.svg',
        monochrome: true,
        color: '#f59e0b',
      },
    ],
    accent: '#f59e0b',
    statusText: 'Approved · Ready to merge',
  },
];

export interface ThemeSwatch {
  id: string;
  label: string;
  accent: string;
  bg: string;
  glow: string;
  tagline: string;
}

export const THEME_SWATCHES: ThemeSwatch[] = [
  {
    id: 'tron-grid',
    label: 'Tron Grid',
    accent: '#00d9ff',
    bg: '#060b14',
    glow: 'rgba(0, 217, 255, 0.24)',
    tagline: 'Electric cyan midnight grid (default)',
  },
  {
    id: 'helix-oled',
    label: 'Helix OLED',
    accent: '#3b82f6',
    bg: '#090a0d',
    glow: 'rgba(59, 130, 246, 0.24)',
    tagline: 'Pure OLED black + crisp cobalt',
  },
  {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    accent: '#7aa2f7',
    bg: '#131522',
    glow: 'rgba(122, 162, 247, 0.24)',
    tagline: 'Indigo twilight + electric periwinkle',
  },
  {
    id: 'catppuccin-mocha',
    label: 'Catppuccin',
    accent: '#b4befe',
    bg: '#181826',
    glow: 'rgba(180, 190, 254, 0.24)',
    tagline: 'Warm espresso + pastel lavender',
  },
  {
    id: 'cyberpunk-neon',
    label: 'AI Neon Glass',
    accent: '#f43ff0',
    bg: '#0d0518',
    glow: 'rgba(244, 63, 240, 0.26)',
    tagline: 'Custom AI Theme Designer + glassmorphic blur',
  },
];

// Keep raw import referenced so Vite tracks content changes during HMR
export const LANDING_SOURCE_BYTES = landingRaw.length;
