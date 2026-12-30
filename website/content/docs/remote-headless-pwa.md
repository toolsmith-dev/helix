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

1. **From the Web / Desktop UI**: Open **Settings → About** (or click the top title-bar update pill / menu item) and click **Update & Restart**. The server downloads and verifies the latest release archive, replaces the binary and `dist/` UI, restarts automatically, and reconnects your browser.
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

## Option 3: Linux Worker (Proxmox / VM / Docker)

> **Full Guide:** See [Linux Worker Bootstrap, Docker & Virtual Displays (`helix-space`)](linux-worker-and-virtual-displays) for the architecture diagram, full CLI flag reference, Docker Compose options, and pairing walkthrough.

If you want a turnkey Linux Remote Worker with developer tools (`git`, `build-essential`, `jq`, `ripgrep`, `tmux`, `gh`, Node 22, Python 3 + `uv`), preinstalled ACP coding agents, `helix-server` configured as a `systemd` service, and **per-session isolated virtual displays (`helix-space`)**, run the idempotent bootstrap script on any **Ubuntu 22.04/24.04/26.04** or **Debian 12+** VM (e.g., Proxmox), LXC container, or VPS:

```bash
# Full worker with default ACPs (claude,codex,opencode,omp,gemini,agy) + virtual displays
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- --yes

# Preview everything first without modifying the host
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | bash -s -- --dry-run
```

### Bootstrap Flags

| Flag | Default | Description |
|---|---|---|
| `--acps <list>` | `claude,codex,opencode,omp,gemini,agy` | Comma-separated ACPs (`claude,codex,opencode,omp,gemini,agy`), `all`, or `none` |
| `--with-desktop` / `--no-desktop` | `--with-desktop` | Install Xvnc, Xvfb, Openbox, `xdotool`, `scrot`, noVNC/websockify, Chromium/Playwright deps, and `/usr/local/bin/helix-space` |
| `--with-rust` | off | Install Rust stable via `rustup` + `sccache` + `cargo-nextest` |
| `--with-tailscale` | off | Install Tailscale for private HTTPS via `tailscale serve` |
| `--user <name>` | `$SUDO_USER` / current user / `helix` | Non-root OS user for running `helix-server` and ACP agents |
| `--port <port>` | `7878` | `helix-server` HTTP/WebSocket port |
| `--non-interactive` / `--yes` | off | Skip confirmation prompts |
| `--dry-run` | off | Print the planned steps and commands without making changes |

### Per-Session Virtual Displays (`helix-space`)

When `--with-desktop` is enabled, `/usr/local/bin/helix-space` gives each parallel agent session its own private X11 display (`:11`, `:12`, ...), Openbox window manager, pointer, keyboard, and optional noVNC browser viewer:

```bash
# Allocate an isolated display (prints JSON: sessionId, display, vncPort, novncPort, novncUrl)
helix-space create session-1 --resolution 1440x900

# Run any browser, Playwright test, or GUI app inside that session's display
helix-space exec session-1 -- xdotool getdisplaygeometry

# Inspect active displays (automatically prunes dead PIDs)
helix-space list

# Tear down a display or garbage-collect idle displays
helix-space destroy session-1
helix-space gc --idle-minutes 30
```

### Docker Worker (`docker/helix-worker`)

To run the same Ubuntu 24.04 Linux Worker stack in Docker with persistent volumes for `/workspace`, `/data`, and `~/.config`:

```bash
# Build and start (exposes 7878 for helix-server and 6080-6089 for noVNC displays)
docker compose -f docker/helix-worker/docker-compose.yml up -d --build

# Pair a browser, phone, or Helix Desktop app
docker exec -it helix-worker helix-server pair

# Spin up an isolated virtual display inside the container
docker exec -it helix-worker helix-space create demo --resolution 1440x900
```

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

Helix serves a web app manifest, service worker, and icons from `--static-dir` with full feature parity — including a sticky header, **Simple | Advanced** mode switcher (with a clean 2-row Simple Mode navigation bar for **Chat | Mission Control | Inbox | PRs | Issues**), compact mobile composer, responsive sidebar/drawers, and an interactive **Terminal** tab equipped with a **Mobile PWA touch keybar** (`Ctrl` sticky modifier, `Esc`, `Tab`, `^C`, arrow keys, and `Enter`).

### Why Mobile Browsers Normally Require HTTPS

Mobile browsers require a **secure context (HTTPS)** before they allow installing a full **standalone PWA** (launching full-screen without the browser address bar or bottom toolbar) and before enabling secure-context web features like clipboard access or push notifications.

If you open Helix over plain LAN HTTP (for example `http://192.168.1.50:7878`), Chrome and Safari will only create a regular browser shortcut that still shows the address bar — unless you either mark your LAN origin as secure in Android Chrome (**Option A**) or put Helix behind HTTPS (**Option B**).

### Option A: Quickest Zero-Code LAN Fix on Android Chrome (No SSL Required)

If you are on Android and only access Helix on a trusted home/office LAN, you can tell Chrome to treat your Helix LAN origin as secure without setting up certificates:

1. Open Chrome on Android and navigate to:
   ```text
   chrome://flags/#unsafely-treat-insecure-origin-as-secure
   ```
2. Set the flag to **Enabled** and enter your Helix server's exact LAN origin (e.g., `http://192.168.1.50:7878` — matching your server's IP and port).
3. Tap **Relaunch** to restart Chrome.
4. Reload your paired Helix URL, tap the menu (**`⋮`**), and choose **Install app** (or **Add to Home screen → Install**).

> **Tradeoffs & Security Notes:**
> - Chrome treats that specific LAN origin as secure, so Helix installs and launches as a full standalone app without the address bar or bottom toolbar.
> - **Use on trusted local networks only** — traffic remains unencrypted HTTP on your LAN.
> - If your server's LAN IP changes, you'll need to update the origin in `chrome://flags` (assigning a static DHCP lease on your router avoids this).
> - This flag is **Android Chrome only**; iOS Safari requires HTTPS for full standalone PWA features.

### Option B: Proper HTTPS (Recommended for iOS Safari, Stable URLs & Remote Access)

For **iOS Safari**, stable URLs that survive IP changes, remote access outside your LAN, or full secure-context browser APIs without flags, serve Helix over HTTPS using any of these low-friction setups:

- **[Tailscale Serve](https://tailscale.com/kb/1312/serve) (Easiest private HTTPS)**: Automatically provisions a valid TLS certificate on your private tailnet with zero open firewall ports:
  ```bash
  # Proxy HTTPS on your tailnet to local helix-server (default port 7878)
  tailscale serve --bg http://127.0.0.1:7878

  # Print a pairing URL & QR code using your HTTPS Tailscale hostname
  helix-server pair --url https://<machine-name>.<tailnet>.ts.net
  ```
- **[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (Custom domain, no port forwarding)**: Point a `cloudflared` tunnel at `http://127.0.0.1:7878` to get automatic TLS on your own domain (and optional Cloudflare Access auth in front of it).
- **[Caddy](https://caddyserver.com/) or Reverse Proxy with TLS**: Caddy automatically obtains Let's Encrypt certificates (or issues local CA certs with `tls internal`) and proxies WebSockets out of the box:
  ```caddyfile
  helix.example.com {
      reverse_proxy 127.0.0.1:7878
  }
  ```
  *(If using Nginx or Traefik instead, make sure WebSocket upgrade headers `Upgrade` and `Connection` are forwarded so live streaming and PTY terminals reconnect cleanly.)*

Once Helix is reachable over `https://`:
- **iOS Safari**: Open your paired HTTPS URL, tap the **Share** button, and choose **Add to Home Screen**.
- **Android Chrome**: Open your paired HTTPS URL, tap **`⋮`**, and choose **Install app**.

> **Prefer messaging from Telegram?** You can also chat with your Captains, run slash commands, and approve tool permissions directly from Telegram with zero public webhooks — see [Telegram & Messaging Connectors](messaging-connectors-telegram).

### Demo Video
- **Remote Headless Server & Mobile PWA Reconnect**: `media/demo-remote-headless.mp4` (Poster: `media/demo-remote-headless-poster.png`)
