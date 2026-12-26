# Workspace, Memory, MCP Servers, Browser & Permissions

Helix gives you fine-grained control over project context, cross-session memory, external MCP tools, integrated browser automation, and tool approval boundaries.

---

## Projects, Git Worktrees & Diff Review

Each **Project** in Helix includes:
- **Working Directory (`working_dir`)**: Passed as `cwd` to ACP `session/new` and `StdioTransport::spawn`.
- **Instructions & Skills**: Persistent project instructions and reusable skills injected into sessions.
- **Git Worktrees & Default Worktree Settings**: Create per-session git worktrees so parallel sessions, [Captains](captains-and-simple-mode), [Task Queue](automations-and-task-queue) runs, or Teamwork tasks can edit files without stepping on each other.
  - Set a global default under **Settings → Worktrees** (or **Settings → Chat**) → **Use Git worktree by default for new chats** (off by default), and enable **Automatic per-turn worktree checkpoints** for lightweight per-turn rollback snapshots.
  - Override per project under **Project → Configuration → Default Git Worktree for New Chats** (`Use global default`, `Always use Git worktree`, or `Never use Git worktree`). You can still toggle worktree mode per chat in the session composer.
  - Automatic post-merge worktree cleanup, disk space warnings, and local CPU/RAM concurrency guards are covered in [Resource Management, Worktree Storage & Settings Search](resources-and-worktrees).
- **Changes Panel & AI Commit / PR Generation**: Review modified files, inspect diffs, and commit changes directly from Helix. Click **Generate** in the **Changes** panel to draft a commit message from your current diff, or click **Generate PR Title & Description** in the **Create Pull Request** modal to draft PR copy from your branch changes.
- **Source Control (GitHub, Azure DevOps & GitLab)**: Configure **GitHub**, **Azure DevOps**, **GitLab (`gitlab.com`)**, or self-hosted GitLab instances (**Add Custom Host**, `/api/v4`) under **Settings → Source Control**. GitLab support includes nested group remotes, Merge Requests (diffs, discussion threads, approvals, and merges), Issues, and `GITLAB_TOKEN` / `GL_TOKEN` or `glab` CLI authentication. Link issues and pull/merge requests to sessions with `/link` and `/pr`, queue issues straight into [Project → Task Queue](automations-and-task-queue), and expose the built-in `helix-source-control` MCP server to agents with full GitHub, Azure DevOps, and GitLab parity.
- **Workspace File Viewer**: Browse and open repository files without leaving the app.

---

## Cross-Session Memory

![Settings Memory panel](media/shot-memory-settings.png)

Configure how Helix remembers facts and context across sessions under **Settings → Memory**:

### Memory Providers
- **Local SQLite (built-in, default)**: Zero-setup local memory stored in Helix's SQLite database, ideal when working on a single machine.
- **Hindsight (Vectorize, recommended for Remote Workers)**: Connect to a Hindsight server (default `http://localhost:8888`) with an optional API key and selectable memory bank (default `helix-global`).
- **Disabled**: Turn off cross-session memory.

> **Using Remote Workers?** By default, Helix stores memory in **Local SQLite** on each machine separately. If you plan to use [Remote Workers](docs/remote-workers) and want your local machine and remote workers to share memories across sessions, switch to **Hindsight** and point all nodes to the same Hindsight server and memory bank.

### Retrieval Modes
- **On-demand via MCP tools (Recommended)** (`mcp`): Exposes Helix's memory MCP server (`memory_recall`, `memory_retain`, `memory_reflect`, `memory_list`, `memory_forget`) to agents.
- **Top-K Auto-Recall** (`auto_recall`): Automatically retrieves relevant memories at the start of a turn.
- **Both (MCP + Auto-Recall)** (`both`): Combines automatic recall with on-demand MCP tools.
- **Manual only** (`manual`): Manage memories explicitly via the **Memory Explorer** modal (**Open Memory Explorer**).

---

## MCP Servers

![MCP Servers panel](media/shot-mcp-servers-panel.png)

Manage **Model Context Protocol (MCP)** servers globally, per project, or per session:

- **Transports**: Supports both `stdio` and `http` MCP servers.
- **Built-in Presets**:
  - **Custom MCP Server**
  - **Remote OAuth MCP** (OAuth 2.1 HTTP MCP server)
  - **Filesystem (npx)** (`@modelcontextprotocol/server-filesystem`)
  - **GitHub (npx)** (`@modelcontextprotocol/server-github`)
  - **Playwright Browser (npx)** (`@playwright/mcp@latest`)
  - **Context7 Docs (npx)** (`@upstash/context7-mcp`)
  - **Sequential Thinking (npx)** (`@modelcontextprotocol/server-sequential-thinking`)
- **Secrets Integration**: Bind environment variables to entries in **Settings → Secrets** so tokens are never stored in plaintext.

### MCP OAuth 2.1 & Local Helix OAuth Proxy

For OAuth-protected remote HTTP MCP servers, choose the **Remote OAuth MCP** preset (or switch any `http` MCP server's **Auth mode** to OAuth 2.1):

- **Zero-Friction Discovery & PKCE**: Automatically discovers Protected Resource Metadata and Authorization Server Metadata, uses **PKCE (S256)**, and supports **Dynamic Client Registration**. Expand **Advanced OAuth** if you need to specify a manual Client ID, a Client Secret from **Settings → Secrets**, or custom Scopes.
- **Connection Controls & Status Badges**: Click **Connect**, **Reconnect**, or **Disconnect** per server and monitor live status badges (`OAuth Connected`, `OAuth Expired`, `OAuth Not Connected`).
- **Flexible Callbacks**: Supports automatic local loopback callbacks (including client-side loopback when the desktop app is connected to a remote `helix-server`), HTTPS server callbacks (`/api/mcp/oauth/callback`), and a **manual callback URL paste** fallback for headless or remote browser environments.
- **Local Helix OAuth Proxy**: Helix runs a local OAuth proxy (`http://127.0.0.1:<port>/mcp/<server_id>`) and passes that proxied endpoint to ACP agents. Helix encrypts OAuth tokens at rest, injects live Bearer tokens, transparently refreshes expired tokens (including automatic retry on HTTP `401`), and never exposes raw OAuth access or refresh tokens to agents.

---

## Integrated Browser (CDP)

![Settings Browser panel](media/shot-browser-permissions.png)

Under **Settings → Browser**, Helix provides a built-in browser powered by your installed Edge, Chrome, or Chromium via Chrome DevTools Protocol (CDP), with no bundled browser binary required.

- **Auto-open Browser panel**: Automatically opens the right-hand **Browser** panel when an agent browses.
- **Enable Browser MCP tools**: Exposes `helix-browser` tools (`browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_screenshot`, `browser_back`, `browser_forward`, `browser_wait`, `browser_eval`, `browser_upload`, and `browser_manual_login` for OAuth/2FA flows) to ACP agents in new sessions.
- **Headless mode**: Run in the background and stream viewport screenshots into the **Browser** tab.
- **Browser executable path**: Auto-detected or manually browsed.
- **Allowed domains**: Optional comma-separated allowlist (leave empty to allow all `http`/`https` sites).
- **Quick Browse**: Use `/browse <url>` in any chat composer to open a page directly.

---

## Granular Permissions, Shell & Secrets

### Tool Approval Scopes
When an agent requests permission to run a tool, you can approve:
- **Once** (`once`)
- **For this tool in this session** (`session_tool`)
- **For all tools in this session** (`session_all`)
- **For this tool in this project** (`project_tool`)
- **For all tools in this project** (`project_all`)
- **Globally for this tool** (`global_tool`)

Configure project-level permission policies (`ask` or `allow_all`) and manage saved rules in your Project's configuration tab, or set the default policy for standalone Quick Chats under **Settings → Chat → Quick chat tool permissions**.

### Preferred Shell, Secrets Vault & Storage Management
- **Preferred shell**: Under **Settings → Chat**, pick which detected host shell Helix uses for terminal execution.
- **Encrypted Secrets Vault & Runtime Secret Access**: Under **Settings → Secrets**, store API keys and credentials encrypted at rest via `SecretStore`, with opt-in, permission-gated agent runtime secret access when needed.
- **Database Storage & Auto-Retention**: Under **Settings → Storage**, inspect SQLite and attachment storage usage, run cleanup previews, and configure automatic retention limits.

### Usage, Performance Statistics & Provider Quotas
- **Per-Session Stats Bar**: Tracks turns, steps, tokens/sec (TPS), time-to-first-token (TTFT), token counts, cache hit %, and context window %.
- **Global Usage Report**: View activity across `24h`, `7d`, `30d`, and `All` timeframes, broken down by agent, model, and top sessions.
- **Provider Rate Limits & Quotas**: Inspect remaining rate-limit windows and reset countdowns for **Claude**, **Codex**, **Gemini**, and **Antigravity** directly from the chat composer quota badge or inside the **Usage & Statistics** modal. See [Headless CLI & Provider Quotas](helix-cli-and-quotas) for CLI queries and caching details.
