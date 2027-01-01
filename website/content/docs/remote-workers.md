# Remote Workers & Multi-Machine Execution

Helix lets you run coding and testing agents on **remote Linux, macOS, or Windows machines**, or inside **ephemeral Docker/Podman containers**, directly from your main desktop workspace.

Whether you develop on Windows and want to verify a branch on Linux and macOS, or offload heavy builds to a beefy Proxmox/Linux server, Helix automatically syncs your local branch (including uncommitted edits), isolates execution in a git worktree, and streams live output and tool calls right back into your chat UI.

---

## How It Works

1. **One-way outbound connection**: Only your main machine (the **Coordinator**) needs to reach the remote worker over LAN/VPN/Tailscale HTTP or **SSH** (`ssh_remote`). Remote workers do **not** need inbound firewall rules or port forwarding back to your laptop.
2. **Safe Git snapshots**: Before dispatching, Helix snapshots your current branch and any staged, unstaged, or untracked edits using an isolated temporary `GIT_INDEX_FILE`. Your local working tree, index, and `HEAD` are never modified.
3. **Push-based Git bundles & worktree isolation**: Helix packs the snapshot into a `.bundle`, pushes it to the worker, auto-initializes the remote folder if empty, and checks it out into an isolated detached worktree (`.helix-worktrees/remote-<task_id>`).
4. **Live streaming**: Assistant text, reasoning/thinking blocks, tool calls, and Teamwork MCP callbacks stream in real time over the single WebSocket connection back into a local mirror session.

---

## Step 1: Configure Worker Nodes

> **Setting up a fresh Ubuntu/Debian Proxmox VM, LXC, VPS, or Docker worker?** Use our one-command bootstrap script and per-session virtual display helper (`helix-space`) in the [Linux Worker Bootstrap, Docker & Virtual Displays guide](linux-worker-and-virtual-displays) to install `helix-server`, preinstalled ACPs, and isolated X11/noVNC displays automatically.

![Settings Worker Nodes panel](media/shot-worker-nodes.png)

Open **Settings → Worker Nodes** and click **Add Node** (or import an already-paired remote Helix backend in one click). Helix supports three worker types:

| Worker Kind | Best For | What You Configure |
|---|---|---|
| **SSH Tunnel (`ssh_remote`)** | Linux / macOS boxes, Proxmox LXCs, VPS hosts | SSH destination (`user@host` or `~/.ssh/config` alias), optional port/identity key, optional default working dir. Helix opens an SSH `-L` tunnel and launches or reuses `helix-server` on loopback automatically. |
| **Remote Helix (`remote_helix`)** | Always-on `helix-server` (or Helix desktop with Remote Access enabled) on LAN, VPN, or Tailscale | Remote server URL (e.g., `http://10.0.0.5:7878`) + 8-character pairing code (or bearer token). |
| **Container Profile (`container_profile`)** | Clean, throwaway Linux environments via Docker/Podman | Runtime (`docker` or `podman`), worker image (built from `Dockerfile.worker`), optional volumes/env vars. Containers are automatically removed on task exit. |

### Labels, Security & Health Probing
- **Labels**: Tag nodes with labels like `linux`, `macos`, `gpu`, or `proxmox` so you (and your agents) can easily identify which machine to target.
- **Probe / Test**: Click **Probe** on any node to verify connectivity, OS/arch, installed ACP agents, and pin its persistent `environment_id`.
- **Security defaults**: Each node pins the remote server's `environment_id` (preventing credential leaks to a mismatched host), uses short-lived single-use WebSocket upgrade tickets, and enforces a configurable **Max Permission Mode** ceiling.

---

## Step 2: Project Path Mappings (Optional)

By default, **you do not need to configure per-project paths** to get started:

- **Zero-config default**: When no explicit mapping exists for a project on a worker node, Helix automatically syncs into `~/helix-workspaces/<project-name>` using `git_bundle` push and runs `git init` on the remote host if the directory doesn't exist yet. When sync is skipped or the local project is not a git repository, the worker still creates the default `~/helix-workspaces/<project-name>` directory automatically before starting the ACP session.
- **Desktop as a worker**: The Helix desktop app with **Remote Access (This Machine)** enabled can act as a `remote_helix` worker node; its default `~/helix-workspaces/<project-name>` directory is created automatically if missing.
- **Custom project mappings (*Settings → Worker Nodes → Paths*)**: Add a mapping when you want to target a specific existing checkout (for example, `/srv/helix-acp` with warm build caches), override the remote default ACP agent, or switch the sync strategy:
  - **`git_bundle`** *(Default)*: Pushes your local branch + uncommitted edits directly over HTTP/SSH, with no shared git remote required.
  - **`git_remote`**: Pushes an ephemeral branch to `origin` and fetches it on the worker.
  - **`none`**: Skips git sync and uses the remote directory as-is (ideal for NFS/shared mounts).

---

## Step 3: Three Ways to Invoke Remote Workers

### 1. Directly from Main Chat (Agent-Driven)
Whenever you have at least one enabled worker node configured, Helix automatically exposes the built-in **`helix-workers`** MCP server (`worker_list_nodes`, `worker_dispatch`, `worker_get_status`) to your main chat agent.

Just write a natural prompt in your main chat:

```text
Test this branch on Linux and macOS now and let me know if anything fails.
```

Your agent will:
1. Call `worker_list_nodes` to see your configured machines, OSes, and labels.
2. Call `worker_dispatch` in parallel for each target machine (automatically bundling your local branch + uncommitted edits).
3. Surface a **Remote Workers** badge right above your chat composer (next to the Subagents badge) showing live running counts. Click any worker in the popover to open its live streaming session and watch logs and tool calls in real time.
4. Poll `worker_get_status` and summarize the combined results back in your main chat.

### 2. Via the Delegate Modal (Single or Multi-Target Fan-Out)
From any chat session, open **Delegate** to manually dispatch a task:
- Choose a remote worker from **Execution Target**.
- If you have multiple enabled workers, a **Remote Workers** checkbox list appears so you can check multiple machines (e.g., both **Linux Box** and **Mac Mini**) and dispatch them in parallel in a single click.
- Optionally enable **Keep remote session alive** to preserve the remote session and worktree after completion instead of cleaning them up.
- As soon as dispatch succeeds, the modal closes and Helix jumps straight into the live streaming tiled panes.

### 3. Via Agent Teamwork (Role-to-Node Pinning)
For structured multi-agent runs, open **Teamwork Setup** (or run `/team <goal>`) and pin individual roles to specific worker nodes:
- Keep **Planner** and **Reviewer** on your local machine.
- Pin **Implementer** or platform-specific **Tester** roles (e.g., `linux-tester`, `macos-tester`) to your remote nodes or container profiles.
- Helix executes the dependency DAG across all machines, streams every worker live in the Teamwork drawer, and routes Teamwork MCP board updates back over the existing WebSocket.

---

## Recommended Memory Setup: Shared Memory with Hindsight

> **Tip:** By default, Helix uses **Local SQLite** memory, which is stored independently on each machine. If you use remote workers and want your local Helix instance and your remote workers to **share cross-session memory** (project conventions, past fixes, architecture notes), we recommend configuring **Hindsight** under **Settings → Memory** on both your local machine and your remote worker nodes, pointing them to the same Hindsight server URL and memory bank.

See [Workspace, Memory, MCP Servers, Browser & Permissions](docs/workspace-memory-mcp-browser) for full Hindsight configuration details.
