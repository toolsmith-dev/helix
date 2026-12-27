# Linux Worker Bootstrap, Embedded Screen Viewer & `helix-desktop` MCP (`helix-space`)

Spin up a turnkey **Helix Remote Worker** on any fresh **Ubuntu 22.04 / 24.04 / 26.04** or **Debian 12+** VM (such as Proxmox), LXC container, VPS, or Docker host in a single command — complete with developer tooling, preinstalled ACP coding agents, `helix-server` managed by `systemd`, **per-session isolated virtual displays (`helix-space`)**, the **`helix-desktop` internal MCP server**, and an **embedded live Screen viewer** directly inside Helix Desktop and the Mobile PWA (over HTTPS with zero extra open ports).

---

## How It Works

A Helix Linux Worker combines four clean, self-contained layers so multiple AI coding and testing agents can work in parallel without interfering with each other:

```text
  Helix Desktop / Web / Mobile PWA (Coordinator)
        │  Authenticated HTTPS + WebSocket (/api/sessions/{id}/screen/ws)
        │  Zero extra open ports — works over Tailscale, Cloudflare Tunnel & LAN
        ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Linux Worker Host (Proxmox VM / LXC / VPS / Docker)               │
  │                                                                     │
  │  ┌──────────────────────────┐    ┌───────────────────────────────┐  │
  │  │ helix-server (:7878)     │───▶│ ACP Coding Agents             │  │
  │  │ Authenticated WS RFB     │    │ claude · codex · opencode     │  │
  │  │ proxy + helix-desktop MCP│    │ omp · gemini · agy            │  │
  │  └────────────┬─────────────┘    └──────────────┬────────────────┘  │
  │               │ loopback ws://127.0.0.1:608x    │ helix-desktop MCP │
  │               ▼                                 ▼                   │
  │  ┌──────────────────────────────┐  ┌─────────────────────────────┐  │
  │  │ Session A  (DISPLAY=:11)     │  │ Session B  (DISPLAY=:12)    │  │
  │  │ Xvnc :11 + Openbox           │  │ Xvnc :12 + Openbox          │  │
  │  │ Independent mouse & keyboard │  │ Independent mouse & keyboard│  │
  │  │ Chromium / Playwright / GUI  │  │ Chromium / Playwright / GUI │  │
  │  │ Local websockify (127.0.0.1) │  │ Local websockify (127.0.0.1)│  │
  │  └──────────────────────────────┘  └─────────────────────────────┘  │
  └─────────────────────────────────────────────────────────────────────┘
```

1. **Base Toolchain & `helix-server` (`systemd`)**: The bootstrap script installs `git`, `build-essential`, `jq`, `ripgrep`, `tmux`, `gh`, Node.js 22, and Python 3 + `uv`, then downloads `helix-server` + `dist/` to `/opt/helix-server` and registers `helix-server.service` (with a systemd drop-in so `/usr/local/bin`, `~/.local/bin`, `~/.bun/bin`, and `~/.cargo/bin` are always in `PATH`). Inside containers without `systemd`, service registration is skipped cleanly.
2. **Preinstalled ACP Coding Agents**: Choose which ACP agents to install (`claude`, `codex`, `opencode`, `omp`, `gemini`, `agy`, `all`, or `none`). By default, all six (`claude,codex,opencode,omp,gemini,agy`) are installed—including `bun` automatically whenever `omp` is selected—and Helix auto-detects them when you probe the worker node.
3. **Per-Session Isolated Virtual Displays (`helix-space`) & `helix-desktop` MCP**: Instead of sharing a single screen where parallel browser tests or GUI agents fight over cursor focus, `/usr/local/bin/helix-space` allocates an on-demand private X display (`:11`, `:12`, …) lazily on the first `helix-desktop` MCP tool call (or when you click **Start Screen** in the UI) with `Xvnc` (or `Xvfb` fallback), an `Openbox` window manager, and loopback `websockify`, and tears it down automatically when the session is deleted.
4. **Embedded Live Screen Viewer (Zero Extra Open Ports)**: Open the **Screen** tab in any Linux or Remote Linux Worker session to watch or take over the agent's live desktop directly inside Helix Desktop or the Mobile PWA. All RFB frames are proxied through `helix-server`'s authenticated `/api/sessions/{id}/screen/ws` endpoint to loopback `127.0.0.1:<novncPort>`, so you never need to expose raw VNC/noVNC ports (`5911` / `6080`) on your firewall.

---

## Embedded Screen Viewer Inside Helix UI

When a session runs on a Linux host or a paired **Remote Linux Worker**, Helix displays a **Screen** button (monitor icon) in the session header and a **Screen** entry in the side panel launcher alongside **Files**, **Review**, **Browser**, and **Terminal**.

### Controls & Safety
- **View-Only by Default**: Opens in safe **View Only** mode so accidental clicks or keystrokes never interfere with an active agent.
- **1-Click Take Control / View Only**: Click **Take Control** to send live mouse clicks, scroll wheel, touch taps (on Mobile PWA), and keyboard input directly to that session's isolated `DISPLAY`. Click **View Only** anytime to hand control back.
- **Fit to Window / 1:1 Scaling**: Scales the virtual desktop cleanly to fit your side panel or mobile screen by default, with a 1-click toggle to native `1:1` pixel scrolling.
- **Start / Stop Screen**: Start an isolated display on demand or tear it down when finished.
- **Connection Status & Fullscreen**: Displays a live status badge (`Connected`, `Connecting`, `Disconnected`, `Error`), display ID (`:11`), resolution, and remote worker name, plus a **Fullscreen** toggle that works on both Desktop and Mobile PWA (including iOS Safari).

### Authenticated Screen API & WebSocket Proxy

`helix-server` exposes four authenticated endpoints (and matching Tauri IPC / `/api/rpc/*` commands) that transparently forward to the session's paired Remote Worker when applicable:

| Endpoint | Method | Description |
|---|---|---|
| `/api/sessions/{id}/screen` | `GET` | Returns `ScreenStatus` (`available`, `active`, `display`, `resolution`, `backend`, `wsPath`, `remote`, `workerName`, `reason`). |
| `/api/sessions/{id}/screen/start` | `POST` | Ensures a `helix-space` virtual display is running for `{id}` (optional `{ "resolution": "1440x900" }`). |
| `/api/sessions/{id}/screen` | `DELETE` | Stops and destroys the virtual display for `{id}`. |
| `/api/sessions/{id}/screen/ws` | `GET` (WS) | Authenticates via short-lived one-time ticket (`POST /api/auth/ws-ticket`) and proxies raw RFB/WebSocket frames to `127.0.0.1:<novncPort>/websockify` (or upstream to the remote worker's `/api/sessions/{remote_id}/screen/ws`). |

---

## `helix-desktop` Internal MCP Server

Helix automatically registers the internal **`helix-desktop`** MCP server on Linux hosts and Remote Linux Workers when `helix-space` is available. On the first desktop tool call in a session, Helix lazily allocates an isolated `helix-space` display (`DISPLAY=:N`) bound exclusively to that `sessionId`, reuses it across subsequent tool calls, and cleans it up when the session is deleted.

### Available MCP Tools

All commands run strictly inside the calling session's isolated `DISPLAY=:N` via `helix-space exec`, so parallel sessions never collide on mouse position, keyboard focus, or windows:

| Tool | Arguments | Description |
|---|---|---|
| `desktop_status` | *(none)* | Returns active display (`:N`), resolution, backend, and open windows in the session's virtual display. |
| `desktop_screenshot` | *(optional format)* | Captures a PNG/JPEG screenshot of `DISPLAY=:N` via `scrot` / `import` / `ffmpeg`, saves it as a session artifact, and returns an MCP image block. |
| `desktop_click` | `x`, `y`, `button?` (`left`\|`right`\|`middle`), `double?` | Moves the pointer and clicks at `(x, y)` inside `DISPLAY=:N`. |
| `desktop_move_mouse` | `x`, `y` | Moves the virtual pointer to `(x, y)` inside `DISPLAY=:N`. |
| `desktop_type` | `text`, `delayMs?` | Types text into the focused window inside `DISPLAY=:N`. |
| `desktop_key` | `combo` (e.g. `Return`, `ctrl+c`, `Alt+Tab`) | Sends a key or chord inside `DISPLAY=:N`. |
| `desktop_scroll` | `x`, `y`, `deltaY` | Scrolls vertically at `(x, y)` inside `DISPLAY=:N`. |
| `desktop_launch_app` | `command`, `args?` | Launches a GUI application detached inside `DISPLAY=:N`. |

> **Graceful Degradation:** On hosts without `helix-space` (such as Windows or macOS without a paired Linux worker), `desktop_status` and the Screen panel return a clear setup hint rather than failing silently.

---

## Quick Start 1: Proxmox / Ubuntu / Debian VM or LXC

Run the idempotent bootstrap script on any Ubuntu 22.04/24.04/26.04 or Debian 12+ host (`x86_64` or `arm64`):

```bash
# Default turnkey worker: claude,codex,opencode,omp,gemini,agy + virtual displays (helix-space) + helix-server
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- --yes
```

### Preview Before Making Changes (`--dry-run`)

```bash
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | bash -s -- --dry-run
```

### Common Presets

```bash
# Full dev box: all ACPs + virtual displays + Rust (rustup, sccache, cargo-nextest) + Tailscale
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- \
  --acps all --with-desktop --with-rust --with-tailscale --yes

# Minimal headless worker: only Claude + Codex, no virtual desktop stack
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- \
  --acps claude,codex --no-desktop --yes
```

### Authenticate Your ACP Agents on the Worker

Switch to the worker user (default: your current sudo user, or `helix` if run as root) and sign in to the agents you plan to use:

```bash
claude auth login             # Claude Code
codex login --device-auth     # Codex (headless device flow)
gemini                        # Gemini CLI
agy                           # Antigravity CLI (Google OAuth)
opencode                      # OpenCode
omp                           # Oh My Pi (OMP)
gh auth login                 # GitHub CLI (for PR/Issue workflows)
```

*(Optional)* Expose private HTTPS over your tailnet if you passed `--with-tailscale`:

```bash
sudo tailscale up
sudo tailscale serve --bg http://127.0.0.1:7878
```

---

## Quick Start 2: Docker & Docker Compose

If you prefer a containerized worker, `docker/helix-worker/` builds an Ubuntu 24.04 image using the exact same `scripts/helix-worker-setup.sh` and `scripts/helix-space.sh` scripts:

```bash
# Build and start in the background (exposes 7878 for helix-server; embedded Screen proxies over 7878)
docker compose -f docker/helix-worker/docker-compose.yml up -d --build

# Print a one-time pairing code & QR code
docker exec -it helix-worker helix-server pair

# Create and test an isolated virtual display inside the container
docker exec -it helix-worker helix-space create demo --resolution 1440x900
docker exec -it helix-worker helix-space list
```

### Customizing the Docker Build & Runtime

`docker/helix-worker/docker-compose.yml` mounts three persistent volumes (`/workspace`, `/data` for SQLite, and `/home/helix/.config`) and sets `shm_size: "1gb"` so Chromium/Playwright runs smoothly. You can customize build args and runtime variables via environment overrides:

```bash
HELIX_WORKER_ACPS="claude,codex,gemini" \
HELIX_WORKER_WITH_RUST=1 \
HELIX_PORT=7878 \
HELIX_NOVNC_PORT_RANGE=6080-6089 \
docker compose -f docker/helix-worker/docker-compose.yml up -d --build
```

Optional runtime environment variables in `docker-compose.yml`:
- `HELIX_WORKER_TOKEN`: Pre-authorize a static coordinator Bearer token on startup.
- `HELIX_AUTO_SPACE=1`: Automatically spin up a `default` virtual display when the container boots.
- `HELIX_SPACE_PUBLIC_HOST`: Override the IP/hostname printed in `novncUrl` (for example, your Docker host's LAN or Tailscale IP).

---

## Quick Start 3: Pair Into Helix Desktop Remote Workers

Once `helix-server` is running on your VM or container:

1. **Mint a pairing code** on the worker (the bootstrap script also prints one automatically at the end):
   ```bash
   helix-server pair
   # Or specify a Tailscale / custom URL:
   helix-server pair --url http://192.168.1.50:7878
   ```
2. In **Helix Desktop**, open **Settings → Worker Nodes** and click **Add Node**.
3. Choose **Remote Helix (`remote_helix`)**, paste the worker's **Server URL** (e.g. `http://192.168.1.50:7878`) and **8-character pairing code**, and add helpful labels like `linux` or `proxmox`.
4. Click **Probe** to verify connectivity, OS/architecture, and auto-detected ACP agents.
5. Dispatch tasks directly from Main Chat (`"Run the Linux test suite on my proxmox worker"`), the **Delegate** modal, or **Agent Teamwork** role-to-node pinning — and open the **Screen** side panel tab anytime to watch or take over the session's live virtual desktop!

See [Remote Workers & Multi-Machine Execution](remote-workers) for full details on git bundle sync, path mappings, and multi-target fan-out.

---

## Bootstrap Script Flag Reference (`helix-worker-setup.sh`)

| Flag | Default | Description |
|---|---|---|
| `--acps <list>` | `claude,codex,opencode,omp,gemini,agy` | Comma-separated ACPs (`claude,codex,opencode,omp,gemini,agy`), `all`, or `none` |
| `--with-desktop` | *(enabled)* | Install `tigervnc-standalone-server`, `xvfb`, `openbox`, `xdotool`, `scrot`, `novnc`, `websockify`, Chromium/Playwright deps, and `/usr/local/bin/helix-space` |
| `--no-desktop` | off | Skip all X11, VNC, noVNC, Chromium, and `helix-space` components |
| `--with-rust` | off | Install Rust stable via `rustup`, `sccache` (configured in `~/.cargo/config.toml`), and `cargo-nextest` |
| `--with-tailscale` | off | Install Tailscale via the official installer |
| `--user <username>` | `$SUDO_USER` / current user / `helix` | Non-root OS user for running `helix-server` and ACP agents |
| `--host <addr>` | `0.0.0.0` | `helix-server` bind address |
| `--port <port>` | `7878` | `helix-server` HTTP/WebSocket port |
| `--no-auto-update` | off | Disable idle-only automatic updates for `helix-server` |
| `--no-service` | off | Skip `systemd` unit installation (automatically skipped when systemd is not PID 1) |
| `--branch <ref>` | `main` | Git ref used to download `helix-space.sh` when piped via `curl` (`HELIX_WORKER_REF`) |
| `--non-interactive`, `--yes`, `-y` | off | Run without confirmation prompts |
| `--dry-run` | off | Print every planned step and command without modifying the system |
| `-h`, `--help` | — | Print CLI help |

### Supported ACP Names

| `--acps` Name | Packages Installed |
|---|---|
| `claude` | `@anthropic-ai/claude-code`, `@agentclientprotocol/claude-agent-acp` |
| `codex` | `@openai/codex`, `@agentclientprotocol/codex-acp` |
| `opencode` | `opencode-ai` |
| `omp` | `bun` (`https://bun.sh/install`) + `@oh-my-pi/pi-coding-agent` (installed via `bun install -g`) |
| `gemini` | `@google/gemini-cli` |
| `agy` | Official Antigravity CLI installer (`https://antigravity.google/cli/install.sh` — Linux `x86_64` & `arm64`, glibc) |

---

## Per-Session Virtual Displays (`helix-space`) Reference

When `--with-desktop` is enabled, `/usr/local/bin/helix-space` manages isolated X11 virtual displays per session.

### Commands

| Command | Description |
|---|---|
| `helix-space create <session-id> [OPTIONS]` | Allocate an unused display (`:11`, `:12`, …), start `Xvnc` (or `Xvfb` fallback) + `openbox` + `websockify`/noVNC, and print JSON metadata. Idempotent if the session is already live. |
| `helix-space list [--json]` | List active virtual displays (automatically prunes dead PIDs and stale state files). |
| `helix-space exec <session-id> [--] <cmd...>` | Run any command, browser, or Playwright suite inside that session's `DISPLAY` with its own mouse, keyboard, and window focus. |
| `helix-space destroy <session-id>` | Gracefully stop all apps running on that display, plus `websockify`, `openbox`, and `Xvnc`/`Xvfb`, and clean up state/logs. |
| `helix-space gc [--idle-minutes 30] [--dry-run]` | Prune dead spaces and destroy spaces idle longer than the threshold. |

### `create` Options

| Option | Default | Description |
|---|---|---|
| `--resolution <WxH>` | `1440x900` | Virtual screen geometry |
| `--depth <16\|24\|32>` | `24` | Color depth in bits |
| `--no-novnc` | off | Skip starting the `websockify`/noVNC HTTP proxy |
| `--host <HOST>` | *(auto-detected IP)* | Hostname or IP advertised in `novncUrl` |
| `--bind <ADDR>` | `0.0.0.0` | Listen address for the noVNC HTTP proxy (`helix-desktop` passes `--bind 127.0.0.1` for loopback-only access behind `helix-server`) |
| `--vnc-bind <localhost\|all>` | `localhost` | Whether `Xvnc` binds only to loopback (`localhost`) or all interfaces (`all`) |

### Walkthrough Example

```bash
# 1. Allocate an isolated virtual display for a session
helix-space create task-42 --resolution 1440x900
```

Outputs machine-readable JSON:

```json
{
  "sessionId": "task-42",
  "display": ":11",
  "resolution": "1440x900",
  "backend": "xvnc",
  "vncPort": 5911,
  "novncPort": 6080,
  "novncUrl": "http://192.168.1.50:6080/vnc.html?autoconnect=true&resize=scale"
}
```

```bash
# 2. Run a browser, Playwright test, or GUI automation inside that session's display
helix-space exec task-42 -- xdotool getdisplaygeometry
helix-space exec task-42 -- scrot /tmp/task-42.png

# 3. Watch it live directly inside Helix's embedded Screen panel (or via novncUrl)

# 4. List active displays or tear down when done
helix-space list
helix-space destroy task-42
```

> **Optional VNC Password:** By default, `Xvnc` binds to `127.0.0.1` (`-localhost yes`). If you want password-protected VNC authentication, create `~/.config/helix-space/vncpasswd` with `vncpasswd ~/.config/helix-space/vncpasswd` — `helix-space` automatically enables `VncAuth` whenever that file exists.

---

## Troubleshooting & Operations

- **Check service status and logs**:
  ```bash
  helix-server service status
  helix-server service logs
  helix-server service restart
  ```
- **Safe re-runs**: `helix-worker-setup.sh` is idempotent. Re-running it to add `--with-rust`, `--with-tailscale`, or additional `--acps` preserves your existing SQLite database and paired devices.
- **ARM64 hosts**: If a prebuilt `helix-server-linux-arm64.tar.gz` release archive is not yet published on GitHub Releases, the bootstrap script automatically falls back to installing Rust and compiling `helix-server` from source.
- **Proxmox LXC containers**: Enable **Nesting** (`features: nesting=1`) in Proxmox container options if you plan to run Docker or Chromium sandboxing inside an unprivileged LXC container.
