# Resource Management, Worktree Storage & Settings Search

Running multiple parallel Captains, workstreams, and [Agent Teamwork](agent-teamwork) runs on one machine can saturate CPU, RAM, or disk space if left unchecked. Helix includes built-in host telemetry, local concurrency queueing, automatic merged worktree cleanup, and instant Settings search so your machine stays fast and clean.

---

## Resource-Aware Orchestration & Local Concurrency Queue

Helix monitors your host machine's live **CPU and RAM usage** (via `sysinfo`) and injects real-time host telemetry into Captain `<workspace_state>`. Configure local execution limits under **Settings → Chat → Resource Management & Concurrency**:

| Setting | Default | Range | Behavior |
|---|---|---|---|
| **Max concurrent local workstreams** | `3` | `1–12` | Caps how many local Captain workstreams and Teamwork runs execute simultaneously on this machine. |
| **RAM pressure threshold (%)** | `85%` | `0–100%` (`0` = off) | Queues new local workstreams when host RAM usage exceeds this threshold. |
| **CPU pressure threshold (%)** | `90%` | `0–100%` (`0` = off) | Queues new local workstreams when host CPU usage exceeds this threshold. |

### How Queueing & Manual Override Work

- **FIFO Queueing**: When the local concurrency cap is reached or host CPU/RAM exceeds a configured pressure threshold, new local workstreams queue cleanly in FIFO order instead of crashing or thrashing your machine.
- **Clear Status Visibility**: Queued workstreams show **`Queued · waiting for resources`** in the **Active Workstreams** drawer and appear in the **Queued** column of the [Mission Control Board](mission-control-board).
- **Manual Force Start**: Need an urgent run to bypass the queue immediately? Click **Force Start** on any queued workstream card in the Active Workstreams drawer.
- **Offloading to Remote Workers**: Local concurrency caps apply only to local execution — configure [Remote Workers](remote-workers) (SSH, Remote Helix, or Docker/Podman) to scale beyond your laptop's CPU and RAM.

---

## Worktree Storage & Automatic Post-Merge Cleanup

Every isolated git worktree creates a working directory checkout on disk. Helix keeps disk usage under control automatically under **Settings → Chat → Resource Management & Concurrency** (in the **Worktree Storage & Auto-Cleanup** section):

### Automatic Cleanup (`autoCleanupMergedWorktrees`)

- **Auto-remove clean worktrees when PR merges or workstream finishes** (enabled by default): Automatically removes clean, merged git worktrees in the background across session, Captain, and PR lifecycles while **preserving full chat and session history**.
- **Safety Guarantees**: Worktrees with uncommitted changes or unpushed commits are **never** auto-removed.
- **Transparent Re-Attach**: If you later reopen and resume a session whose merged worktree was cleaned up, Helix re-attaches it transparently.

### Disk Space Monitoring & Manual Cleanup

- **Low disk space warning threshold (GB)** (`lowDiskSpaceWarningGb`, default **`15 GB`**, range `0–1000 GB`, `0` = disabled): Highlights a low disk space warning when host free disk space drops below your threshold.
- **Storage Summary Breakdown**: View total worktree disk usage, host free disk space, and an expandable breakdown of tracked worktrees.
- **One-Click Manual Cleanup**: Click **Clean up merged worktrees** to review and remove all eligible clean, merged worktrees via a confirmation modal and reclaim disk space immediately.

### Per-Turn Worktree Checkpoints & Trusted Hooks

Under **Settings → Worktrees**, you can also configure:

- **Use Git worktree by default for new chats**: Start new project chats in an isolated git worktree automatically (overridable per project and per chat).
- **Automatic per-turn worktree checkpoints**: Capture lightweight git snapshots before every prompt in a worktree session so you can preview and roll back working tree changes.
- **Trusted Worktree Hook Repositories**: Inspect and manage repository trust for `.helix.yaml` `worktree.setup` / `worktree.teardown` hooks and `.worktreeinclude` files.

---

## Alphabetical Settings & Instant Settings Search

Helix organizes all **17 Settings categories** strictly alphabetically (`A → Z`) and includes an instant **Settings Search** bar at the top of the Settings modal (`Ctrl+,`):

- Search across **category names, section headings, individual setting labels, descriptions, and keywords** (for example, search `ram`, `worktree`, `telegram`, `simple mode`, or `shortcuts`).
- Matching results group by category and jump directly to the exact setting row when clicked.

### Additional Workspace & Chat Quality-of-Life Features

- **Custom Theme JSON Export**: Export and share custom themes as JSON directly from **Settings → Appearance → Custom themes**.
- **Rich Markdown in Quotes & Questions**: Quoted text popovers, interactive quote pill badges, and interactive agent/Captain question cards all render full Markdown.
- **Composer Prompt History**: Press **`ArrowUp`** / **`ArrowDown`** in the chat composer to cycle through previous prompts.
- **`/clear` Alias**: `/clear` is aliased to `/new` for a fast, familiar reset in any session or Captain thread.
- **Command Palette `New Project`**: Create a new project directly from the Command Palette (`Ctrl+K`).

---

## Related Guides

- [Captains, Simple & Advanced Mode, and Unified Inbox](captains-and-simple-mode) — Learn how Captains use live host telemetry in `<workspace_state>`.
- [Mission Control Board](mission-control-board) — Monitor queued and active workstreams across all projects.
- [Workspace, Memory, MCP Servers, Browser & Permissions](workspace-memory-mcp-browser) — Manage SQLite database storage, Auto-Retention, Secrets, and Source Control.
- [Remote Workers & Multi-Machine Execution](remote-workers) — Offload parallel workstreams to remote machines and containers.
