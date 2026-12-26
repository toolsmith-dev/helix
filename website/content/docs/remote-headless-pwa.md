# Remote Access, Headless Server & Mobile PWA

Helix is built to survive disconnects, sleep cycles, and device switches. You can expose your desktop Helix instance over your LAN/Tailscale or run the standalone **`helix-server`** binary on Linux, macOS, or Windows.

![Backends and Paired Devices modal](media/shot-backends-remote-access.png)

---

## Option 1: Embedded Remote Access (Inside Desktop App)

If you already run the Helix desktop app and want to check in from your phone or another browser:

1. Open **Backends & Paired Devices**.
2. Under **Remote Access (This Machine)**, toggle **Enable remote access server** on.
3. Choose the **Bind address**:
   - `127.0.0.1`: Localhost only
   - `0.0.0.0`: All interfaces / LAN (use with Tailscale or a trusted local network)
4. Set the **Port** (default: `7878`) and click **Apply bind & port**.
5. Click **Generate pairing code** to get a one-time pairing URL and QR code, or copy the **Local URL**.

You can view and revoke **Paired devices** at any time from the same panel.

---

## Option 2: Standalone Headless Server (`helix-server`)

For headless Linux boxes, home servers, macOS minis, or Windows machines (no GUI libraries, Rust, or Node toolchain required), run the one-line installer. It downloads the binary + pre-built `dist/` web UI and installs an OS autostart service so `helix-server` automatically starts on reboot:

```bash
# Linux (systemd) & macOS (launchd): includes autostart + idle-only auto-updates
curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash
```

```powershell
# Windows (PowerShell): includes Task Scheduler autostart + idle-only auto-updates
irm https://toolsmith-dev.github.io/helix/install.ps1 | iex
```

> Prefer manual updates only? Pass `--no-auto-update` (Unix: `curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --no-auto-update`) or `-NoAutoUpdate` (Windows).

### Next Steps: Get Your Pairing Code & Connect

The installer automatically prints a **Pairing code**, clickable **Pairing URL** (`http://<server-ip>:7878/?pair=<CODE>`), and **terminal QR code** as soon as the server boots.

To pair a new browser, phone, or desktop app at any time later (without restarting the server), run:

```bash
helix-server pair

# Optional: specify a Tailscale IP or custom domain for the Pairing URL & QR code
helix-server pair --url http://100.x.y.z:7878
```

Then connect from your client:
- **Browser or Phone**: Open the printed Pairing URL or scan the QR code.
- **Helix Desktop App**: Open **Backends & Paired Devices → Pair a remote Helix server**, enter the **Server URL** and **Pairing code**, and click **Pair & Connect**.

### Managing the Autostart Service

`helix-server` includes built-in service commands for **Linux (`systemd`)**, **macOS (`launchd`)**, and **Windows (Task Scheduler)**:

| Command | Description |
|---|---|
| `helix-server pair [--url <BASE_URL>]` | Generate and print a fresh pairing code, URL, and QR code from the running server |
| `helix-server service install [--host 0.0.0.0] [--port 7878] [--auto-update]` | Install and start the autostart background service (add `--system` on Linux for system-wide `systemd`) |
| `helix-server service status` | Show current service status |
| `helix-server service logs` | View recent service logs |
| `helix-server service restart` | Restart the background service |
| `helix-server service uninstall` | Stop and remove the autostart service |

### Updating Headless `helix-server`

Standalone `helix-server` supports three update workflows (preserving your SQLite database and secrets):

1. **From the Web / Desktop UI**: Open **Settings → About** (or click the top update banner / menu item) and click **Update & Restart**. The server downloads and verifies the latest release archive, replaces the binary and `dist/` UI, restarts automatically, and reconnects your browser.
2. **Idle-Only Automatic Updates**: Pass `--auto-update` (or `HELIX_AUTO_UPDATE=1`) or enable **Automatic server updates (when idle)** in **Settings → About**. The server checks periodically and only updates when no active chats, Teamwork runs, or permission prompts are in progress.
3. **From the CLI**: Run `helix-server update` (or `helix-server update --check`) and restart the service with `helix-server service restart`.

### CLI Flags & Environment Variables

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--host` | `HELIX_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN / Tailscale access) |
| `--port` | `HELIX_PORT` | `7878` | HTTP & WebSocket server port |
| `--db` | `HELIX_DB` | `~/.local/share/helix-server/helix-server.db` | SQLite database path |
| `--static-dir` | `HELIX_STATIC_DIR` | *(auto-detects `dist/`)* | Path to built web UI directory (`dist`) |
| `--auto-update` | `HELIX_AUTO_UPDATE` | `false` | Automatically install updates when the server is idle |
| `-h`, `--help` | - | - | Print CLI help |
| `-V`, `--version` | - | - | Print `helix-server` version |

---

## Pairing Browsers, Desktop Clients & Phones

Helix uses one-time pairing codes to issue **device-scoped Bearer tokens** for HTTP and WebSocket authentication:

- **QR Code / Pairing Link**: Scan the QR code or open `http://<host>:7878/?pair=<CODE>` in any mobile or desktop browser.
- **Manual Pairing**: In **Backends & Paired Devices → Pair a remote Helix server**, enter the Server URL, Pairing code (e.g. `ABCD-1234`), Device name, and optional Server name, then click **Pair & Connect**.
- **Switching Backends**: Desktop users can switch between **Local (This machine)** and any paired remote server from **Backends & Paired Devices**.

---

## Disconnect-Resilient Execution & Live Reconnect

When running against `helix-server` (or the embedded remote server):
- **Background Execution**: Chat prompts, **Captain** workstreams and zero-token conditional wakeups, **Agent Teamwork** runs, [Telegram Connectors](messaging-connectors-telegram), and [Scheduled Automations / Unattended Task Queue](automations-and-task-queue) continue executing on `helix-server` even if you close the browser tab or put your laptop to sleep. All messages, tool calls, plans, subagent outputs, wakeups, and Teamwork runs are persisted to SQLite.
- **Automatic Live-State Hydration**: Reopening the browser or waking from sleep automatically reconnects the WebSocket and restores:
  - In-progress streaming text and **Thinking** blocks
  - Active tool call cards and subagent outputs
  - Live **ACP `plan` checklists** and **Teamwork** board snapshots
  - Interactive **PTY Terminal** tabs with a bounded **256 KB** scrollback ring buffer hydrated on reconnect
  - Sidebar `Working` indicators and any pending **permission approval** prompts

### Connecting `helix-cli` to `helix-server`

You can also drive a running `helix-server` non-interactively from scripts or CI pipelines using **`helix-cli`** with `--server` and `--token` (or `HELIX_SERVER_URL` and `HELIX_SERVER_TOKEN`). See [Headless CLI & Provider Quotas](helix-cli-and-quotas) for full flags and exit codes.

---

## Installing the Mobile PWA

![Helix Mobile PWA view](media/shot-mobile-pwa-chat.png)

Helix serves a web app manifest, service worker, and icons from `--static-dir` with full feature parity:
1. Open the paired Helix URL in Safari (iOS) or Chrome (Android).
2. Choose **Add to Home Screen** / **Install App**.
3. Launch Helix as a standalone mobile app with a sticky header, **Simple | Advanced** mode switcher (with a clean 2-row Simple Mode navigation bar for **Chat | Mission Control | Inbox | PRs | Issues**), compact mobile composer, responsive sidebar/drawers, and an interactive **Terminal** tab equipped with a **Mobile PWA touch keybar** (`Ctrl` sticky modifier, `Esc`, `Tab`, `^C`, arrow keys, and `Enter`).

> **Prefer messaging from Telegram?** You can also chat with your Captains, run slash commands, and approve tool permissions directly from Telegram with zero public webhooks — see [Telegram & Messaging Connectors](messaging-connectors-telegram).

### Demo Video
- **Remote Headless Server & Mobile PWA Reconnect**: `media/demo-remote-headless.mp4` (Poster: `media/demo-remote-headless-poster.png`)
