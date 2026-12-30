# Helix: One Unified Harness for Every ACP Coding Agent

<!-- Page Metadata -->
- **Product**: Helix (ACP Agent Harness)
- **Repository**: https://github.com/toolsmith-dev/helix
- **Stack**: Tauri v2 · React 19 · TypeScript · Rust (`helix-core` / `helix-server`) · SQLite
- **Tagline**: Stop juggling incompatible AI coding tools. Orchestrate every ACP agent, run multi-model Agent Teamwork, and reconnect from anywhere.

---

## Hero Section

- **Eyebrow**: Captains · Simple & Advanced Mode · Mission Control · Telegram
- **Headline**: One workspace for every AI coding agent.
- **Subheadline**: Orchestrate Claude Code, Codex, Antigravity, Devin Cloud, Hermes, Gemini CLI, and any ACP agent through autonomous Workspace & Project Captains, a live Mission Control Kanban board, Simple or Advanced Mode, and Telegram.
- **Primary CTA**: Get Started (`docs/getting-started`)
- **Secondary CTA**: Watch Demos (`#demos`)
- **Tertiary Link**: Star on GitHub (`https://github.com/toolsmith-dev/helix`)

---

## Flagship Pillars

### 01 / Workspace & Project Captains (`docs/captains-and-simple-mode`)
- **Single-Thread Autonomy**: Talk in one clean Captain chat; Captain spawns parallel workstreams in isolated git worktrees, runs multi-agent Teamwork, opens PRs, and only pings you for milestones or decisions.
- **Workspace -> Project Chain of Command**: Workspace Captains span all repos and delegate repo-scoped work downward via `captain_delegate_to_project` to dedicated Project Captains.
- **Helix-Native Zero-Token Conditional Wakeups**: Local pre-checks (`checkCommand` + `wakeOn`: `exit_0`, `exit_nonzero`, `output_changed`) poll CI and PRs at 0 LLM token cost and persist in SQLite across restarts.
- **Inline Milestone Acknowledge & Unified Inbox**: Acknowledge Milestone and Alert cards directly inside Captain chat, synced via SQLite with the cross-device Unified Inbox with full Markdown rendering.

### 02 / Simple & Advanced Mode + Mission Control Board (`docs/mission-control-board`)
- **Simple Mode**: Distraction-free single-thread Captain workspace on desktop and mobile with a clean 2-row mobile nav bar (Chat, Mission Control, Inbox, PRs, Issues) and compact Captain thread switcher.
- **Advanced Mode**: One-click `Simple | Advanced` segmented pill toggle in the TitleBar unlocking the dedicated collapsible `CAPTAINS` sidebar with expandable workstreams, inline `+` scope picker, multi-project file browser, and PTY terminal/git tools.
- **Mission Control Kanban Board**: Live 4-column board (`Queued -> In Progress -> Ready -> Done`) plus List view, 24h / 7d / All delivery history filters, Project filter, git worktree branch badges, and clickable PR links.

### 03 / Telegram & Messaging Connectors (`docs/messaging-connectors-telegram`)
- **Chat with Captains Anywhere**: Connect a Telegram bot under **Settings -> Connectors** using long-polling (no public webhook required) and pair via `/pair <code>`.
- **3 Execution Modes & 4 Permission Policies**: Route to Captain (default), Direct Session, or Task Queue, with Interactive (first response in Telegram or UI wins), Safe, Allow All, or Deny All policies.
- **20 Registered Slash Commands**: Control sessions live with `/status`, `/tasks`, `/mode`, `/model`, `/agent`, `/project`, `/cancel`, `/pair`, and more.

### 04 / Declarative Helix Workflows, Human Approval Gates & Webhooks (`docs/workflows` · `docs/webhooks-and-api` · `api/`)
- **Git-Tracked `.helix/workflows/` Pipelines**: Author `helix.workflow/v1` YAML or Markdown Stage-DAG workflows in the Visual/YAML Split Editor, fork Built-in Blueprints (`feature-ship`, `pr-review-fix`, `bug-repro-fix`), or extract any completed run via 1-click **Save as Workflow**.
- **Deterministic Shell Checks & Bounded Review-Fix Loops**: Combine parallel ACP agent worktrees with deterministic shell checks (`exit_0`, `exit_nonzero`, `output_matches`) and bounded `Review ⇄ Fix` loops capped at 1 to 10 iterations.
- **Durable Human Approval Gates**: Pause runs durably in SQLite with rendered specs, diffs, and screenshots; approve, request changes, or abort from Desktop, Mobile PWA, Telegram, or HTTP RPC (`POST /api/rpc/resolve_workflow_gate`).
- **Signed Webhooks & Interactive OpenAPI 3.1 API**: Trigger workflows from GitHub, Linear, Sentry, n8n, or Zapier (`POST /api/webhooks/workflows/{slug}`) with HMAC-SHA256 verification, replay protection, atomic idempotency, JSONPath mapping, and signed outbound lifecycle events. Explore every schema interactively at [API Reference](api/).

### Hero Media
- **Video**: `media/helix-promo.mp4`
- **Poster**: `media/helix-promo-poster.png`
- **Caption**: Watch the Helix launch promo: unified ACP agents, offline Parakeet v3 voice dictation, Tron Grid & AI custom themes, and multi-model Agent Teamwork.

### Supported ACP Agents (15 Built-in Presets)
`Antigravity` · `Claude Code` · `Codex` · `GitHub Copilot CLI` · `Devin Cloud` · `Devin CLI` · `Hermes` · `OpenCode` · `Jcode` · `Gemini CLI` · `Oh My Pi (OMP)` · `DeepSeek Harness` · `+ Custom ACP`

---

## Why Helix: Stop Fighting Fragmented Agent Tooling

Every AI coding tool ships its own terminal, config format, and ephemeral session state. Helix eliminates the tax:

- **Fragmented Interfaces & Context Loss**: One agent lives in a CLI, another in an IDE fork, another behind SSH, forcing you to re-configure MCP servers, memory, and copy-paste context across every handoff.
- **Single-Model Bottlenecks**: Forcing one model to plan, implement, test, and review means either overpaying for frontier reasoning on routine edits or shipping missed edge cases.
- **Fragile, Machine-Tethered Sessions**: Close a laptop lid or drop SSH and long-running refactors vanish, leaving you to reconstruct state and restart work from scratch.

---

## The Architecture: Three Pillars. One Local-First Harness.

SQLite-backed, ACP-native, and built for real engineering workflows, from solo edits to autonomous teams.

### 01 / Unified Harness: One Unified Multi-Harness Interface
Connect any ACP-compatible agent under **Settings → ACP Agents** and work across all of them in a single, consistent UI.

- **Five ACP Transports**: Run agents over `stdio`, `http`, `websocket`, `hermes-gateway`, or `devin-cloud` (Devin Cloud HTTP/REST v3 + ACP v2), local, remote, or cloud.
- **15 Built-in Presets & Auto-Detect**: Auto-detect installed agents in one click, authenticate in-app, or supply custom JSON configs with live connection tests.
- **Live Session Controls, Forking & Search**: Switch agents mid-session with automatic context handoff, branch any turn with **Fork from here**, search full history via `Ctrl+K` FTS5 snippets, organize with tags, or import Claude Code, Codex, and Gemini CLI sessions.
- **Rich Chat, PTY Terminal & Tiled Layouts**: Stream collapsible Thinking blocks, tool cards, live `plan` checklists, interactive Mermaid diagrams, KaTeX math, a multi-tab PTY **Terminal** panel, `$` ACP Skills, `!` macros, `/btw` side questions, pop-out windows, and up to 4 tiled panes.
- **Media**: `media/demo-unified-harness.mp4` (`media/demo-unified-harness-poster.png`)

### 02 / Agent Teamwork: Multi-Model Agent Teamwork
Stop forcing one model to do everything. Enable **Teamwork** in the composer (or run `/team [goal]`) to orchestrate specialized roles in parallel.

- **Auto Team & Role-Based Routing**: Start immediately with single-pass Auto Team role & plan generation, or assign distinct ACP agents, models, and reasoning levels to Planner, Implementer, Tester, and Reviewer roles and save custom Team Presets.
- **Visual Execution Graph (DAG)**: Inspect the redesigned Execution Graph with stage lanes, live task cards, `completed` / `needs_rework` / `failed` feedback loops, and crash/restart Resume UI.
- **Parallel Git Worktrees & Distributed Workers**: Run parallel workers in isolated git worktrees locally, or pin roles to remote Linux, macOS, and Docker worker nodes over SSH or Remote Helix.
- **Media**: `media/demo-agent-teamwork.mp4` (`media/demo-agent-teamwork-poster.png`)

### 03 / Headless & PWA: Remote Headless Server & Mobile PWA
Start a job at your desk, close your laptop, and check in from your phone or another browser without losing a single token.

- **Embedded or Standalone Server**: Enable Remote Access in the desktop app or deploy `helix-server` on Linux, macOS, or Windows (`--host`, `--port`, `--db`, `--static-dir`).
- **One-Click & QR Pairing**: Pair browsers and phones via `/?pair=<CODE>` or QR code with revocable device-scoped Bearer tokens.
- **Disconnect-Resilient Reconnect**: Runs and PTY terminals (256 KB scrollback) persist to SQLite on the server; reopen your browser or phone to hydrate live streams, Thinking blocks, plans, and pending approvals.
- **Always-On Automations, CLI & Mobile PWA**: Run scheduled cron Automations and the unattended Task Queue 24/7 on `helix-server`, script remote agents via `helix-cli --server`, or install the Mobile PWA with its terminal touch keybar.
- **Media**: `media/demo-remote-headless.mp4` (`media/demo-remote-headless-poster.png`)

---

## Built for Deep Engineering Workflows

| Capability | What Helix Gives You |
|---|---|
| **Projects, Skills & Macros** | Per-project `working_dir`, custom instructions, `$` ACP Agent Skills, global `!macros`, `/link` & `/pr` commands, and Quick Chats |
| **Git Worktrees, GitLab & AI PRs** | Global & per-project default git worktrees, **Changes** diff review, GitHub / Azure DevOps / GitLab (including self-hosted) PRs & Issues, plus AI commit and PR draft generation |
| **Workflows, Automations & Task Queue** | Git-tracked `.helix/workflows/` YAML Stage-DAGs with shell checks, bounded Review-Fix loops, and durable Human Approval Gates, alongside visual 5-field cron Automations and the 4-column unattended **Task Queue** |
| **Webhooks, OpenAPI 3.1 & Headless CLI** | Signed HMAC-SHA256 inbound/outbound workflow webhooks with replay protection and JSONPath mapping, live OpenAPI 3.1 specification ([API Reference](api/)), `helix-cli` (`--output-schema`, NDJSON, exit codes), and provider quotas |
| **Interactive PTY Terminal & Rich Chat** | Multi-tab `xterm.js` PTY terminal with shell switcher, 256 KB reconnect scrollback, and mobile touch keybar, alongside lazy-loaded Mermaid diagrams and KaTeX math |
| **Session Fork, FTS5 Search & Importers** | Branch any turn with **Fork from here** (ACP `session/fork`), search full history via `Ctrl+K` FTS5 snippets, organize with color-coded tags, and import Claude Code, Codex, or Gemini CLI history |
| **MCP Servers, OAuth 2.1 & Secrets** | Global, project, and session MCP servers (`stdio` / `http`) with OAuth 2.1 (PKCE S256, dynamic registration, local Helix OAuth proxy) plus encrypted **Secrets** vault |
| **Remote Workers & Multi-OS Fleet** | Dispatch builds & tests to SSH tunnels, Remote Helix servers, or Docker/Podman containers with zero-config git bundle sync |
| **Cross-Session Memory** | **Local SQLite (built-in)** or **Hindsight (Vectorize)** with MCP, auto-recall, or manual retrieval + **Memory Explorer** |
| **Integrated Browser (CDP)** | CDP-powered **Integrated Browser** (`helix-browser` MCP tools), `/browse <url>`, headless viewport streaming, and `browser_manual_login` |
| **Local Voice & Glassmorphic Themes** | Offline Parakeet v3 voice dictation, Tron Grid default theme, synced background image uploads (up to 20 MB), glassmorphic surface controls, and AI Theme Designer |
| **Pop-Out Windows, Stats & Auto-Update** | Pop-out detached chat windows, TPS/TTFT/context **Usage Reports** with provider quotas, DB storage auto-retention, and GitHub Releases auto-updater |

---

## Quickstart

Install the precompiled Helix desktop app from GitHub Releases or run the standalone `helix-server` archive on any headless Linux, macOS, or Windows host:

```bash
# Desktop App (macOS, Linux, Windows)
# Download .dmg, .deb / .AppImage / .rpm, or .exe / .msi from GitHub Releases
# https://github.com/toolsmith-dev/helix/releases/latest

# Standalone Headless Server (Linux x64, includes pre-built dist/ web UI)
curl -LO https://github.com/toolsmith-dev/helix/releases/latest/download/helix-server-linux-x64.tar.gz
tar -xzf helix-server-linux-x64.tar.gz && cd helix-server-linux-x64
./helix-server --host 0.0.0.0 --port 7878
```

Open the printed `http://<host>:7878/?pair=<CODE>` URL or scan the QR code in your terminal to pair any browser or phone.

- **Read the Docs**: [Getting Started & Installation](docs/getting-started)
- **Declarative Pipelines**: [Helix Workflows Guide](docs/workflows)
- **Interactive API Reference**: [OpenAPI 3.1 Explorer](api/) & [Webhooks Guide](docs/webhooks-and-api)

---

## Frequently Asked Questions

### How do Helix Workflows and Human Approval Gates work?
Commit repeatable `helix.workflow/v1` YAML or Markdown pipelines under `.helix/workflows/` to combine parallel ACP agent stages, deterministic shell checks (`exit_0`, `exit_nonzero`, `output_matches`), bounded Review-Fix loops (1 to 10 passes), and durable Human Approval Gates. Gates pause execution safely in SQLite with spec, diff, and screenshot previews and can be approved, routed for rework, or aborted from Desktop, Mobile PWA, Telegram, or HTTP RPC. You can also author pipelines in the Visual/YAML Split Editor or convert any completed Teamwork run with 1-click Save as Workflow. See the [Helix Workflows guide](docs/workflows).

### Can I trigger Helix Workflows from GitHub, Linear, Sentry, or CI via Webhooks & OpenAPI 3.1?
Yes. Create inbound webhook endpoints (`POST /api/webhooks/workflows/{slug}`) with HMAC-SHA256 signature verification, timestamp replay protection, atomic delivery idempotency, JSONPath input mapping, and filter rules, plus subscribe to signed outbound lifecycle events (`workflow.run.started`, `workflow.gate.awaiting`, `workflow.gate.resolved`, `workflow.run.completed`, `workflow.run.failed`). Every endpoint and schema is published in the live OpenAPI 3.1 specification at `GET /api/openapi.json` and our [Interactive API Reference](api/). See the [Workflow Webhooks & OpenAPI 3.1 API guide](docs/webhooks-and-api).

### Which AI coding agents work with Helix?
Any agent that speaks the **Agent Client Protocol (ACP)** over `stdio`, `http`, `websocket`, `hermes-gateway`, or `devin-cloud` (Devin Cloud HTTP/REST v3 + ACP v2). Helix includes 15 built-in presets: Antigravity, Claude Code, Codex, GitHub Copilot CLI, Hermes (Local, Remote HTTP Gateway, Remote SSH), OpenCode, Oh My Pi (OMP), Jcode, Devin Cloud, Devin CLI, Devin Desktop, Gemini CLI, and DeepSeek Harness. See the [ACP Agents guide](docs/acp-agents).

### Can I mix different models, agents, and remote machines inside Agent Teamwork?
Yes. By default, **Auto Team** generates a role roster and plan in a single pass, or you can customize **Teamwork Setup** so each role (**Planner**, **Implementer**, **Tester**, **Reviewer**, or custom roles) targets a different ACP agent, model, reasoning effort, and even a pinned Remote Worker node (SSH, Remote Helix, or Docker). See the [Agent Teamwork guide](docs/agent-teamwork).

### What happens if I close my browser, laptop, or restart during a long run?
When connected to `helix-server` (or the desktop app's embedded remote server), prompts, PTY terminals (256 KB scrollback), and Agent Teamwork runs keep executing on the server and persist to SQLite. Reconnecting automatically hydrates live output, tool calls, plans, and pending approvals, and Teamwork includes crash/restart reconciliation with an idempotent Resume UI. See the [Remote & Headless Server guide](docs/remote-headless-pwa).

### Does Helix require a cloud account?
No. Helix is local-first. Your projects, sessions, SQLite database, encrypted secrets vault, offline voice dictation, and local memory stay on your machine or your own headless server.

### Which memory backend should I use: SQLite or Hindsight?
By default, Helix uses **Local SQLite** for zero-setup cross-session memory on a single machine. If you use **Remote Workers** across multiple machines and want your local Helix instance and remote workers to share memory, switch to **Hindsight** under **Settings → Memory** and point each machine to the same Hindsight server and memory bank. See the [Workspace, Memory & MCP guide](docs/workspace-memory-mcp-browser).

### How do Scheduled Automations and the unattended Task Queue work?
Configure recurring jobs under **Settings → Automations** with a visual 5-field cron builder, IANA/DST timezone support, prompt variables (`{{date}}`, `{{time}}`, `{{project}}`, `{{automation}}`), headless ACP or Teamwork presets, and **Run History**. For backlog work, open **Project → Task Queue** to queue manual tasks or GitHub, Azure DevOps, and GitLab issues across a 4-column board (**Queued**, **Running**, **Needs Review**, **Completed**) with configurable concurrency (1-8), retries (0-3), isolated git worktrees, diff review, and one-click merge or PR creation. Both run continuously in the desktop app and on headless `helix-server`. See the [Scheduled Automations & Task Queue guide](docs/automations-and-task-queue).

### Can I run Helix non-interactively in scripts and CI/CD pipelines?
Yes. The standalone `helix-cli` binary runs configured ACP agents non-interactively with `helix-cli run -p "<prompt>"` (or piped stdin), `helix-cli agents`, and `helix-cli quota`. It supports `--format text|json|ndjson`, `--output-schema` JSON Schema validation, `--permission-policy` (`deny-all` by default, `read-only`, `allow-all`, or `allow:tool1,tool2`), CI exit codes (`0` success through `5` agent not found), and remote execution against a running `helix-server` via `--server` and `--token`. See the [Headless CLI & Provider Quotas guide](docs/helix-cli-and-quotas).

### How does Helix track provider rate limits and quotas?
Helix monitors rate-limit and quota headroom for **Claude**, **Codex**, **Gemini**, and **Antigravity**. A subtle quota badge in the chat composer status bar displays remaining percentage and reset countdown with a detail popover, the **Usage & Statistics** modal shows a full provider breakdown, and `helix-cli quota` exposes the same data in scripts. Checks use 120-second caching and exponential backoff on HTTP `429` responses. See the [Headless CLI & Provider Quotas guide](docs/helix-cli-and-quotas).

### How do I connect OAuth-protected remote MCP servers?
In the **MCP Servers** modal, choose the **Remote OAuth MCP** preset (or set Auth mode to OAuth 2.1 on any HTTP MCP server). Helix handles OAuth 2.1 metadata discovery, PKCE (S256), and Dynamic Client Registration, with optional manual Client ID, Secrets-backed Client Secret, and Scopes. It supports local loopback callbacks, HTTPS callbacks, and manual callback URL paste for headless setups. Tokens stay encrypted at rest and are injected transparently by the local **Helix OAuth Proxy** (`127.0.0.1`) with automatic refresh so agents never see raw OAuth tokens. See the [Workspace, Memory & MCP guide](docs/workspace-memory-mcp-browser).

### Can I import existing chat history, fork conversations, or search past messages?
Yes. Open the sidebar **More** menu → **Import Sessions** for read-only discovery and one-click import of local sessions from **Claude Code** (`~/.claude`), **Codex** (`~/.codex`), and **Gemini CLI** (`~/.gemini`), auto-matched to projects or imported as Quick Chats. Click **Fork from here** on any assistant turn to branch a thread (using native ACP `session/fork` with local fallback), organize sessions with color-coded **Conversation Tags**, and press `Ctrl+K` for BM25-ranked SQLite FTS5 full-text search with highlighted **Message Matches**. See the [Getting Started guide](docs/getting-started).

### Does Helix include an interactive terminal, Mermaid/KaTeX rendering, GitLab support, and custom themes?
Yes. Every session includes a multi-tab **Terminal** panel (`xterm.js` + `portable-pty`) with a paired shell switcher, mobile touch keybar, and 256 KB reconnect scrollback (separate from **ACP Console**). Chat markdown renders theme-synced **Mermaid** diagrams (with Source/Diagram toggle and zoom modal) and **KaTeX** math (`$...$` and `$$...$$`, preserving currency and `$skill` tokens). Source Control supports **GitLab** (`gitlab.com` and self-hosted `/api/v4`) alongside GitHub and Azure DevOps, plus **AI Commit Message and PR draft generation** and global or per-project default git worktrees. Custom themes under **Settings → Appearance** also support synced background image uploads (up to 20 MB) and glassmorphic surface controls. See the [Getting Started guide](docs/getting-started).
