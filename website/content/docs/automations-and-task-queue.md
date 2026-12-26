# Scheduled Automations & Unattended Task Queue

Helix lets you move beyond interactive chat sessions with two built-in automation workflows: **Scheduled Automations** for recurring cron-driven runs and the **Unattended Task Queue** for autonomous, worktree-isolated backlog execution. Both run automatically in the desktop app and in headless `helix-server`.

---

## Scheduled & Cron Automations

Open **Settings → Automations** to create recurring tasks that execute on a schedule without manual intervention.

### Visual Cron Builder & Timezone Support

Instead of writing raw cron syntax by hand, choose a schedule preset in the visual 5-field cron builder:

- **Interval**: Run every N minutes or hours.
- **Hourly**: Run at a specific minute past each hour.
- **Daily**: Run once per day at a chosen time.
- **Weekly**: Pick specific days of the week and time.
- **Monthly**: Run on a chosen day of the month and time.
- **Custom**: Enter any standard 5-field cron expression directly.

Each automation supports **IANA / DST-aware timezones** (`UTC`, `Local`, or named zones such as `America/New_York` and `Europe/London`) and displays a **live next-run preview** before you save.

### Prompt Template Variables

Use built-in template placeholders inside your automation prompt so each run receives fresh runtime context:

| Variable | Replaced With |
|---|---|
| `{{date}}` | Current execution date |
| `{{time}}` | Current execution time |
| `{{project}}` | Target project name |
| `{{automation}}` | Automation name |

For example:

```text
Run the daily dependency audit for {{project}} on {{date}} at {{time}} and summarize any outdated packages or security advisories.
```

### Execution Modes & Remote Worker Targeting

Each automation can execute in one of two modes:

1. **Headless ACP Prompt**: Runs a single configured ACP agent session against the selected project and working directory.
2. **Teamwork Mission Preset**: Launches a full multi-agent [Agent Teamwork](agent-teamwork) run using a saved Teamwork preset or automatic role selection.

You can also assign an optional **Remote Worker Target** node so scheduled jobs run on a dedicated Linux, macOS, Windows, or container [Remote Worker](remote-workers) instead of your local machine.

### Crash Safety, Manual Triggers & Run History

- **Atomic Due Claiming & Startup Reconciliation**: Helix claims due runs atomically and reconciles interrupted runs on startup so restarts never duplicate or silently drop scheduled work.
- **Run Now**: Trigger any automation immediately from **Settings → Automations** to test your prompt and schedule configuration.
- **Run History**: Open the **Run History** modal on any automation to inspect past execution status, timestamps, and click directly into the generated chat session.
- **Notifications**: Helix surfaces completion and failure notifications when scheduled runs finish.

> **Always-On Scheduling:** If you want cron automations to fire overnight or while your laptop is asleep, run them on a standalone [headless `helix-server`](remote-headless-pwa). The background scheduler runs continuously with no UI open.

---

## Unattended Task Queue

Each project includes a **Task Queue** tab (**Project → Task Queue**) designed for queuing coding tasks, bug fixes, and issue implementations that Helix executes autonomously in isolated git worktrees. You can also view cross-project queued tasks alongside live Captain workstreams on the [Mission Control Board](mission-control-board).

### 4-Column Workflow Board

Tasks progress across four columns:

| Column | Meaning |
|---|---|
| **Queued** | Waiting for an available concurrency slot (ordered by priority). |
| **Running** | Currently executing in an isolated git worktree. |
| **Needs Review** | Execution finished and is ready for diff inspection, merge, or PR creation. |
| **Completed** | Approved and merged, PR opened, or marked complete. |

### Adding Tasks Manually or from Issues

You can populate the queue in two ways:

1. **Add Task**: Click **Add Task** inside **Project → Task Queue** to define a title, prompt, priority (`Urgent`, `High`, `Normal`, `Low`), automatic retry count (`0` to `3`), execution mode (`prompt` or `teamwork` preset), and optional Remote Worker node.
2. **Queue from Issues / Work Items**: Open **Project → Issues / Work Items** (connected via [GitHub, Azure DevOps, or GitLab](workspace-memory-mcp-browser)) and click **Queue Task** on any issue to prefill and enqueue it directly.

### Queue Settings & Concurrency Controls

Open **Queue Settings** in the **Task Queue** tab to configure project-level defaults:

- **Concurrency Limit**: Run between **1 and 8 concurrent tasks** in parallel per project.
- **Auto-Start**: Automatically pick up queued tasks as soon as a slot is free, or pause dispatch while you organize the backlog.
- **Defaults**: Set the default ACP agent, Teamwork preset, Remote Worker node, and git worktree behavior for newly queued tasks.

### Worktree Isolation, Diff Review & Merge / PR Handoff

By default, every queued task runs in its own isolated git worktree branch so parallel tasks never conflict with each other or with your active working tree.

When a task moves to **Needs Review**, you can:

- Open the **Diff Review** modal to inspect every changed file and line.
- Click **Approve & Merge** to merge the task's worktree branch back into your target branch.
- Click **Create Pull Request** to open a prefilled PR modal (auto-linked to the queued task, with one-click AI title and description generation).
- Click **Retry** to re-run a failed or incomplete task, or **Cancel** to stop an active or queued item.
