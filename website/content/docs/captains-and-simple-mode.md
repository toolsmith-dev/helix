# Captains, Simple & Advanced Mode, and Unified Inbox

**Captains** give you a single, calm conversation thread to orchestrate autonomous engineering work across one repository or your entire workspace. Pair Captains with **Simple Mode** for a distraction-free workspace on desktop and mobile, or switch to **Advanced Mode** in one click whenever you want the full multi-project sidebar, file viewer, and terminal layout.

---

## Workspace Captain vs. Project Captains

Helix supports two complementary Captain scopes that work together as a chain of command:

| Scope | Default Name | What It Owns |
|---|---|---|
| **Workspace Captain** | `Workspace Captain` | Spans **all registered projects** in your Helix workspace. Ideal as your top-level entry point for cross-repo goals, triage, and coordinating multiple repositories at once. |
| **Project Captain** | `{Project} Captain` | Scoped to a **single repository** with dedicated per-project context, instructions, skills, and git worktree isolation. |

### Chain of Command & Autonomous Delegation

When you give a **Workspace Captain** a goal that touches one or more repositories, it does not block your chat thread with raw tool chatter:

1. **Delegate Downward**: A Workspace Captain can browse files across registered projects and delegate repo-scoped work downward to a dedicated Project Captain via `captain_delegate_to_project`, or spawn isolated parallel workstreams directly.
2. **Parallel Workstreams & Agent Teamwork**: Each spawned workstream runs in its own isolated git worktree branch and can execute as a focused coding session or a full multi-agent [Agent Teamwork](agent-teamwork) run (`planning`, `running`, `synthesizing`, `awaiting_approval`, or `completed`).
3. **Structured Chat Cards**: Instead of flooding your thread with noisy output, Captains post clean structured cards using `captain_post_message` and `captain_ask_user`:
   - **Update**: Concise progress check-ins as workstreams advance.
   - **Milestone**: High-signal deliverables (such as a PR opened, tests passing, or a release ready for review).
   - **Summary**: Final wrap-up when delegated work completes.
   - **Alert**: Warnings or failures that need attention.
   - **Question**: Interactive prompts (with full Markdown rendering) when the Captain needs a decision from you.
   - **Autonomous Updates Paused**: Built-in loop guard that pauses runaway autonomous turn loops until you weigh in.

### Inline Milestone & Alert Acknowledge

`Milestone` and `Alert` cards include an inline **Acknowledge** button directly inside the Captain chat stream. Acknowledging a card marks it resolved right where you read it and stays synchronized with the **Unified Inbox** and notification badges across all connected devices.

### 3-Layer Memory Continuity & `/new` Rollover

Captains maintain structured context across long-running threads and `/new` (or `/clear`, aliased to `/new`) session rollovers. Each turn also injects live `<workspace_state>` — including active workstream counts and host CPU/RAM telemetry — so the Captain makes informed delegation decisions without redundant polling.

---

## Active Workstreams Drawer

Every Captain session includes an **Active Workstreams** drawer that summarizes every background task and delegated run attached to that Captain:

- **Live State Badges**: `Running`, `Needs You` (pending permission or question), `Ready`, `Merged`, `Failed`, and `Queued · waiting for resources` (when local concurrency or CPU/RAM pressure guards are active; see [Resource Management & Worktree Storage](resources-and-worktrees)).
- **Teamwork Progress & Git Branch Badges**: Workstreams running [Agent Teamwork](agent-teamwork) display live task progress (for example, `Teamwork 2/4`) alongside their isolated git worktree branch badge.
- **Non-Destructive Management**: Click any card to inspect the workstream session (read-only child sessions show their git worktree branch badge even in Simple Mode), **Force Start** a queued local workstream, **Dismiss** or **Restore** finished cards, or **Clear completed** without deleting session history.

Configure whether the drawer opens automatically under **Settings → Chat → Captain Mode → Auto-expand Active Workstreams drawer**.

---

## Helix-Native Zero-Token Conditional Wakeups

Captains frequently need to wait for external events — such as GitHub Actions CI checks, a PR review, a build artifact, or a deployment status — without burning LLM tokens in a busy-wait loop.

Helix provides persistent, SQLite-backed wakeups via three built-in MCP tools:

- `captain_schedule_wakeup`: Schedule a one-shot or recurring wakeup (`delaySeconds` / `intervalSeconds` from `5` to `86,400` seconds, up to `100` fires, with optional `dedupeKey`).
- `captain_list_wakeups`: Inspect active wakeups for the Captain session.
- `captain_cancel_wakeup`: Cancel a pending wakeup by ID.

Because wakeups are persisted in SQLite, they **survive desktop app and `helix-server` restarts**.

### Zero-Token Local Pre-Checks

When a wakeup includes a local `checkCommand`, Helix executes that command locally on schedule at **0 LLM token cost** and only wakes the Captain LLM when the configured `wakeOn` condition matches:

| Option | Behavior |
|---|---|
| `checkCommand` | Local command run on each check interval (with optional `checkCwd`). |
| `wakeOn` | Condition that triggers an LLM wakeup: `exit_0` (`exit 0`), `exit_nonzero` (`exit ≠ 0`), or `output_changed` (`output changed`). |
| `checkTimeoutSeconds` | Per-check command timeout (`1–30` seconds, default `15` seconds). |
| `maxChecks` | Maximum number of local pre-checks before stopping (`1–1000`, default `60`). |

Command output attached to a triggered wakeup is safely bounded to **2,048 bytes**. Active wakeups appear in the live **Wakeups Pill** in the Captain header with real-time countdowns, check progress counters, and one-click cancellation.

---

## Simple Mode & Advanced Mode

Helix offers two workspace modes so you can stay focused in a single Captain thread or expand into a full multi-project IDE-style workbench at any time.

### Switching Modes (Desktop & Mobile)

- Click the **Simple | Advanced** segmented pill toggle in the top title bar on both desktop and mobile.
- Or change **Settings → Chat → Workspace Mode**.
- Your selected mode (`uiMode`) is persisted in SQLite and synced across devices.

### Simple Mode

Simple Mode strips away sidebar clutter and puts your active Captain front and center:

- **Compact Captain Thread Switcher**: Switch between Workspace and Project Captains from a single pill showing unread indicators (`milestone` / `update`), relative timestamps, and an inline **`+`** button to start a new Captain scoped to **Workspace** or any individual project.
- **Centered View Switcher**: Jump directly between **Chat | Mission Control | Inbox | PRs | Issues** (respecting your sidebar visibility toggles and live badge counts). On mobile viewports, Simple Mode adapts into a clean 2-row navigation bar with zero overlap.
- **Nested Slide-Over Stack**: Opening a workstream, PR, or issue opens cleanly in a slide-over view so you never lose your place in the Captain thread.
- **Centered Search Bar**: On desktop, the Search bar sits cleanly centered above the Simple Mode bar for quick `Ctrl+K` navigation.

### Advanced Mode

Advanced Mode unlocks the complete power-user workspace:

- **Collapsible `CAPTAINS` Sidebar**: Dedicated **CAPTAINS** section in the left sidebar with expandable child workstreams under each Captain and an inline **`+` Captain Scope Picker** (`Workspace` for all projects, or any individual project with its color monogram).
- **Full Project Workspace**: Multi-project tree, Quick Chats, file browser, Changes & diff review, Single / Split / Grid tiled layouts, interactive PTY terminal tabs, and pop-out windows.

---

## Unified Inbox with Markdown & Cross-Device Sync

Open **Inbox** from the Simple Mode bar, the Advanced Mode sidebar, or with **`Ctrl+Shift+I`** (customizable in **Settings → Shortcuts**) to view every item that needs your attention across all projects and Captains:

- **Action Needed & Notifications**: Pending tool permission approvals, Captain questions, Teamwork plan approvals, and Milestone / Alert notifications all appear in one unified feed.
- **Full Markdown Rendering**: Action Needed cards and notifications render full Markdown (headings, lists, inline code, links, and code blocks) cleanly.
- **Cross-Device Sync**: Dismissing or acknowledging Needs Attention items persists in SQLite so cleared items stay cleared across your desktop app, web browser, and Mobile PWA.

---

## 3-Step First-Run Setup Wizard

On first launch, Helix walks you through a skippable 3-step setup wizard:

1. **Connectors & Default Captain Agent/Model**: Detect installed ACP agents (or choose from presets) and pick the default agent and model for your Captains.
2. **Workspace Mode**: Compare interactive wireframes for **Simple Mode** and **Advanced Mode** and pick your starting layout.
3. **Optional First Project**: Pick a local or remote repository folder to register immediately, or skip straight into a Workspace Captain.

You can reopen the wizard anytime under **Settings → Chat → Captain Mode → First-run setup wizard**.

---

## Related Guides

- [Mission Control Board](mission-control-board) — Track every Captain workstream and queued task across `Queued → In Progress → Ready → Done`.
- [Telegram & Messaging Connectors](messaging-connectors-telegram) — Chat with your Workspace and Project Captains directly from Telegram.
- [Resource Management & Worktree Storage](resources-and-worktrees) — Configure local concurrency caps, CPU/RAM pressure guards, and automatic merged worktree cleanup.
- [Agent Teamwork Setup & Workflows](agent-teamwork) — Learn how multi-agent Teamwork DAG runs execute inside Captain workstreams.
