# Agent Teamwork Setup & Workflows

**Agent Teamwork** lets you orchestrate multiple specialized AI agents on a single goal, routing planning, implementation, testing, and code review to the models and ACP harnesses best suited for each role.

![Teamwork Setup panel](media/shot-teamwork-setup.png)

---

## Enabling Agent Teamwork

You can start a Teamwork run in three ways:
1. Click the **Enable agent teamwork** (`Users`) toggle in the chat composer to activate the **Teamwork** pill.
2. Type `/team [goal]` in the composer to enable Teamwork and open the role roster.
3. Delegate complex multi-step work to a **Workspace or Project Captain**, which can spawn Teamwork-backed workstreams automatically and surface live progress (e.g., `Teamwork 2/4`) in the **Active Workstreams** drawer and [Mission Control Board](mission-control-board). See [Captains, Simple & Advanced Mode, and Unified Inbox](captains-and-simple-mode).

---

## Auto Team (Default) & Multi-Model Role Routing

By default, Agent Teamwork starts in **Auto Team** mode: describe your goal and Helix designs the optimal role roster and dependency DAG in a single pass for you to review and approve.

For full manual control, click the **Teamwork** pill chevron to open **Team Setup & Guardrails**. By default, Helix provides four roles:

| Role | Default Purpose |
|---|---|
| **Planner** | Decomposes the goal into a clear DAG of tasks with dependencies, acceptance criteria, and role assignments. |
| **Implementer** | Implements the assigned task cleanly, following existing patterns and adding tests. |
| **Tester** | Runs tests, typechecks, and verification commands; reports `needs_rework` with concrete details if anything fails. |
| **Reviewer** | Reviews changes for correctness, edge cases, and adherence to acceptance criteria. |

For **each role**, you can customize:
- **ACP Agent Connection**: Mix and match different harnesses (for example, Antigravity or Claude Code as Planner/Reviewer, Codex or OMP as Implementer).
- **Model & Reasoning Effort**: Override `configOptions` per role so fast models handle routine work while frontier models handle architecture and review.
- **Role Instructions**: Tailor system guidance for your repository's conventions.
- **Remote Worker Node Pinning**: Optionally pin any role (such as a Linux or macOS **Tester**) to a configured [Remote Worker](remote-workers) node (SSH Tunnel, Remote Helix, or Docker/Podman container).
- **Custom Roles**: Add, reorder, or remove roles, or click **Build with AI** to have Helix generate a role roster for your goal.

### Saving Reusable Team Presets
Click **Save Preset** in **Teamwork Setup** to save your role roster and execution settings. Saved teams appear in the **Saved Teams** dropdown on the composer pill for one-click reuse across sessions.

---

## Execution Controls

In **Teamwork Setup**, tune how the run executes:
- **Max parallel**: Maximum number of independent DAG tasks that can run concurrently.
- **Max retries**: How many times a failed or `needs_rework` task can be retried automatically.
- **Auto-run plan**: Automatically start executing tasks after the Planner publishes the DAG, or pause for manual **Plan Approval**.
- **Auto-approve worker tool calls after Plan Approval**: Automatically approve worker tool calls once you approve the plan, ideal for unattended or headless runs.

---

## Monitoring the Execution Graph (DAG) & Teamwork Drawer

![Teamwork Execution Graph DAG](media/shot-teamwork-drawer-dag.png)

During a Teamwork run, switch to the **Execution Graph** tab (or click **Open DAG** from the chat mission card) to inspect the redesigned visual dependency graph, or open the **Teamwork Board** drawer:

1. **Execution Graph (DAG)**:
   - Displays stage-grouped task cards with curved dependency edges, active worktree branch badges, remote worker OS/node labels, and token/duration stats.
   - Switch models on pending/completed steps, click **Watch Live** / **View Output**, **Retry**, **Skip**, or **Merge** completed worktrees directly from each card.
2. **Board, Workers & Feed Drawer**:
   - **Tasks**: Inspect task status badges (`pending`, `in_progress`, `completed`, `needs_rework`, `failed`, `skipped`) and approve or refine the plan.
   - **Workers**: Streams live output from active worker sessions (`TeamworkWorkerStream`), including tool calls and progress updates.
   - **Feed**: Shows the shared message board (`teamwork_post_note`) with handoff summaries, rework feedback, and artifact references.

### Crash & Restart Reconciliation (Resume UI)
If your desktop app or `helix-server` restarts mid-run, Helix automatically reconciles interrupted Teamwork runs on startup and surfaces an idempotent **Resume** action in the Mission Card and Execution Graph so remaining tasks pick up cleanly without duplicating completed work.

---

## How Workers Coordinate (MCP Tools & Git Worktrees)

Helix exposes a built-in Teamwork MCP server to participating agents with tools including:
- `teamwork_get_board`: Read the current run, task DAG, and board notes.
- `teamwork_upsert_tasks`: Create or update tasks and dependencies.
- `teamwork_post_note`: Post handoff notes and findings to the shared board.
- `teamwork_update_task_progress`: Report incremental progress.
- `teamwork_report_task_result`: Mark a task `completed`, `needs_rework` (targeting a specific task with feedback), or `failed`.
- `teamwork_retry_task`, `teamwork_skip_task`, `teamwork_cancel_run`, `teamwork_update_run_config`, and `teamwork_get_worker_messages`.

When git worktrees are enabled for tasks, each worker operates in its own isolated worktree branch so parallel edits never collide, and you can merge completed worktrees from the **Board** or review diffs in the **Changes** panel. Clean, merged worktrees can also be removed automatically in the background — see [Resource Management, Worktree Storage & Settings Search](resources-and-worktrees).

### Demo Video
- **Multi-Model Agent Teamwork**: `media/demo-agent-teamwork.mp4` (Poster: `media/demo-agent-teamwork-poster.png`)
