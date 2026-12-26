# Mission Control Board

**Mission Control** gives both developers and non-technical stakeholders a single live overview of every autonomous workstream, Teamwork run, and queued task across all registered Helix projects.

Open Mission Control anytime from the **Simple Mode** navigation bar, the **Advanced Mode** sidebar, or with **`Ctrl+Shift+M`** (customizable under **Settings → Shortcuts**).

---

## Board & List Views

Inside **Mission Control**, switch seamlessly between two layouts for your active workstreams, alongside dedicated **Projects** and **Task Queue** tabs:

- **Board (Kanban)**: Visual 4-column delivery pipeline (**Queued → In Progress → Ready → Done**) designed for scanning live progress at a glance.
- **List**: Compact structured view for dense filtering and quick status scanning across many repositories.

---

## The 4 Universal Kanban Columns

Every workstream automatically flows through four columns based on its live runtime, Teamwork, and pull request state:

| Column | What Appears Here |
|---|---|
| **Queued** | Workstreams and cross-project queued tasks waiting for a local concurrency slot or resource guard clearance (`Queued · waiting for resources`). |
| **In Progress** | Active workstreams currently running a prompt or executing an [Agent Teamwork](agent-teamwork) stage (`planning`, `running`, or `synthesizing`). |
| **Ready** | Workstreams ready for human review or intervention, prioritized in order: **`Needs You`** (pending approval or question) → **`Failed`** → **`Ready` / `In Review`** (including open pull requests). |
| **Done** | Completed delivery history: **`Merged`** (merged PRs or merged worktree branches), **`Done`**, and **`Dismissed`** items (including `Dismissed (Failed)`). |

---

## Card Details & One-Click Actions

Each card on the Mission Control Board surfaces the essential context without requiring you to dig through logs:

- **Project & Scope Context**: Project badge and workstream title with a clean plain-text preview.
- **Git Worktree Branch Badge**: Displays the isolated git worktree branch powering that workstream.
- **Teamwork Progress Badge**: When a workstream runs multi-agent Teamwork, shows live task completion progress (for example, `Teamwork 2/4`).
- **Clickable External PR Links**: Workstreams linked to a GitHub, GitLab, or Azure DevOps pull/merge request display a direct **`PR #N`** badge that opens the PR in your browser.
- **Open, Dismiss & Restore**: Click a card to jump straight into its session (in Simple Mode, it opens in a slide-over view so your Captain thread stays intact). Dismiss finished items to archive them into **Done**, or click **Restore** anytime to bring a dismissed workstream back.

---

## Filtering Delivery History

Keep the board focused as your team ships dozens of workstreams:

- **Project Filter**: Narrow the board to a single repository or view all projects together.
- **Done Timeframe Filter**: Filter completed delivery history in the **Done** column by **`24h`**, **`7d`**, or **`All`** so recent merges stay front and center without cluttering the board.

---

## Related Guides

- [Captains, Simple & Advanced Mode, and Unified Inbox](captains-and-simple-mode) — Learn how Workspace and Project Captains spawn and manage workstreams.
- [Scheduled Automations & Unattended Task Queue](automations-and-task-queue) — Configure project-level Task Queues and recurring cron automations.
- [Resource Management & Worktree Storage](resources-and-worktrees) — Control how many local workstreams run concurrently before queueing into **Queued**.
