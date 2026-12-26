# Telegram & Messaging Connectors

Control Helix and chat with your **Workspace and Project Captains** directly from **Telegram** — delegate tasks, check status, switch models or projects, and approve tool permission prompts from your phone anywhere.

Helix's Telegram Bot connector uses the **long-polling Telegram Bot API**, so you do **not** need a public webhook URL, reverse proxy, or inbound firewall port.

---

## Setting Up a Telegram Bot Connector

Open **Settings → Connectors** and click **Add** to create a Telegram Bot connector:

1. **Create a Bot Token**: Message `@BotFather` in Telegram, run `/newbot`, and copy the bot token.
2. **Store the Token Securely**: Paste the bot token into the **Settings → Connectors** modal (tokens are stored encrypted in Helix's **Settings → Secrets** vault, never in plaintext).
3. **Optional Custom API Base URL**: Leave blank to use the standard `https://api.telegram.org`, or set a custom `apiBaseUrl` if you run a self-hosted Telegram Bot API server.
4. **Choose Execution Mode & Defaults**: Select the **Execution Mode** (`Captain`, `Direct Session`, or `Task Queue`), optional **Default Project**, **Default Agent**, and **Default Config Options** (such as model or reasoning effort).
5. **Choose Permission Policy**: Pick how tool permission prompts are handled (see below).
6. **Test & Enable**: Click **Test Connection** to verify your bot token and inspect live connector status and event logs right in the panel.

---

## Pairing & Access Control

Helix never accepts messages from unknown Telegram accounts. Only explicitly paired or allowlisted senders can interact with your bot:

1. In **Settings → Connectors**, open your Telegram connector and click **Generate Pairing Code**.
2. Send `/pair <code>` to your bot in Telegram before the code expires.
3. Once paired, your Telegram account appears under **Allowed Senders**.
4. Manage sender access anytime by assigning each sender a role:
   - **`User`**: Can chat, run bot commands, and answer tool permission prompts.
   - **`Admin`**: Full connector privileges.
5. Remove any sender in one click to revoke access immediately.

---

## Execution Modes

Each connector can operate in one of three execution modes (and paired users can switch modes on the fly with `/mode`):

| Mode | Behavior |
|---|---|
| **Captain** *(Default)* | Routes messages to a **Workspace Captain** when no default project is set, or a **Project Captain** when a default project is selected. Ideal for autonomous multi-workstream orchestration and milestone updates on the go. |
| **Direct Session** | Routes messages directly to a standard chat session using the configured default project and ACP agent. |
| **Task Queue** | Enqueues each incoming message as a background worktree-isolated task in the project's [Task Queue](automations-and-task-queue). |

---

## Permission Policies & Interactive Approvals

Control how Helix responds when an agent requests permission to edit files, run commands, or call tools during a Telegram-driven session:

| Policy | Behavior |
|---|---|
| **Interactive** | Sends the approval prompt to **both** Telegram (with inline action buttons) and your Helix Desktop/Web UI — **first response wins**. |
| **Safe (Read-only Auto)** | Automatically approves read-only tools while prompting interactively for file writes and shell commands. |
| **Allow All** | Automatically approves all tool permission requests for the connector. |
| **Deny All** | Automatically denies all tool permission requests. |

---

## Telegram Slash Commands

On startup, Helix automatically registers **20 slash commands** with Telegram via `setMyCommands` (complete with inline pickers and live sync with the Desktop/Web UI):

| Command | Description |
|---|---|
| `/new` | Start a new Captain or project session (optional: project) |
| `/clear` | Clear chat context and start fresh |
| `/model` | View or switch the ACP model |
| `/agent` | View or switch the ACP agent connection |
| `/acp` | Alias for `/agent` (switch ACP agent) |
| `/config` | View or change ACP config options |
| `/thinking` | View or set reasoning/thought level |
| `/permissions` | View or change tool permission policy |
| `/mode` | Switch execution mode (`captain` / `direct` / `task_queue`) |
| `/project` | View or switch default project / Captain scope |
| `/tasks` | List active and recent background tasks |
| `/task` | Enqueue a background task with worktree |
| `/projects` | List configured Helix projects |
| `/sessions` | List recent Helix sessions |
| `/switch` | Switch this chat to an existing session |
| `/attach` | Alias for `/switch` (attach chat to a session) |
| `/status` | Show active sessions, settings, and queue status |
| `/cancel` | Cancel a running prompt or task |
| `/help` | Show available Helix bot commands |
| `/pair` | Pair your Telegram account with Helix |

---

## Running 24/7 with Headless `helix-server`

Telegram connectors run identically in the desktop app and in standalone headless **`helix-server`**. If you want your bot to stay online while your laptop is asleep, configure it on a headless server — see [Remote Access, Headless Server & Mobile PWA](remote-headless-pwa).

---

## Related Guides

- [Captains, Simple & Advanced Mode, and Unified Inbox](captains-and-simple-mode) — Learn how Workspace and Project Captains orchestrate workstreams and send milestone updates.
- [Remote Access, Headless Server & Mobile PWA](remote-headless-pwa) — Pair browsers, phones, and standalone `helix-server` instances.
- [Workspace, Memory, MCP Servers, Browser & Permissions](workspace-memory-mcp-browser) — Manage encrypted Secrets and granular tool approval scopes.
