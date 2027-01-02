<p align="center">
  <img src="public/icon-512.png" alt="Helix" width="84" height="84" />
</p>

<h1 align="center">Helix</h1>

<p align="center">
  <strong>The open-source, zero-telemetry Rust control plane for every AI coding agent.</strong><br />
  <em>Your subscriptions. Zero token markup. Zero telemetry.</em><br />
  Connect Claude Code, Codex, GitHub Copilot CLI, Antigravity, Devin, Hermes, Gemini CLI, DeepSeek Harness, OpenCode, and any Agent Client Protocol (ACP) agent in a native Tauri v2 desktop app or self-hosted headless server &amp; mobile PWA.
</p>

<p align="center">
  <a href="https://toolsmith-dev.github.io/helix/">Website &amp; Docs</a> •
  <a href="https://github.com/toolsmith-dev/helix/releases/latest">Download Latest Release</a> •
  <a href="#quick-install">Quick Install</a> •
  <a href="docs/helix-vs-ades.md">Helix vs. Orca, T3 Code &amp; Other ADEs</a> •
  <a href="https://github.com/toolsmith-dev/helix/discussions">Discussions</a>
</p>

<p align="center">
  <img src="website/public/og-image.png" alt="Helix — Every Coding Agent. Collapsed into Helix." width="100%" />
</p>

## Why Helix?

| Pillar | What You Get |
|---|---|
| **Rust + Tauri v2 + SQLite** | Native desktop binary and headless Axum server (`helix-server`) — no Electron RAM bloat or V8 heap limits, even with dozens of concurrent sessions and subagents. |
| **Zero Telemetry & Local-First** | MIT-licensed, 100% local SQLite storage, zero analytics or phoning home, encrypted local Secrets vault, and zero machine caps. |
| **Captains + Multi-Model Teamwork DAGs** | Autonomous **Captain** orchestrator plus visual **Execution Graph (DAG)** runs that route Planner, Implementer, Tester, and Reviewer roles across *different* models/agents in isolated git worktrees with crash-resilient resume. |
| **Remote Linux Workers & Virtual Desktops** | Dispatch builds, tests, and Teamwork roles to peer machines, Proxmox/VPS VMs, SSH tunnels, or Docker/Podman containers with auto git-bundle sync and per-session X11 virtual displays (`helix-space`) streamed live inside Helix (**Screen** panel, zero extra open ports). |
| **15 Built-in ACP Presets + Local Models** | Claude Code, Codex, GitHub Copilot CLI, Antigravity, Devin (Cloud / CLI / Desktop), Hermes, Gemini CLI, OpenCode, Oh My Pi (OMP), Jcode, DeepSeek Harness, and custom/local ACP agents — with live `/model` & `/effort` switching, mid-session handoff, and one-click history import from Claude Code, Codex, and Gemini CLI. |
| **Mobile PWA + Telegram** | Self-host `helix-server` (or toggle Remote Access inside the desktop app), pair any phone via QR code for an installable Mobile PWA, and get **Telegram** notifications & remote control with disconnect-resilient background execution. |
| **5 Full UI Languages** | First-class localization across **English (`en`)**, **简体中文 (`zh-CN`)**, **Español (`es`)**, **Deutsch (`de`)**, and **Français (`fr`)**. |

> Comparing agent workspaces? Read our honest, side-by-side breakdown: **[Helix vs. Orca, T3 Code & Other ADEs](docs/helix-vs-ades.md)**.

## Core Features at a Glance

- **Unified Multi-Agent Harness**: Run 15 built-in ACP presets (Claude Code, Codex, GitHub Copilot CLI, Antigravity, Devin Cloud/CLI, Hermes, OpenCode, Gemini CLI, Jcode, OMP, DeepSeek Harness, and custom ACP agents) over `stdio`, `http`, `websocket`, `hermes-gateway`, or `devin-cloud`, with live `/model` & `/effort` switching and mid-session agent handoff.
- **Multi-Model Agent Teamwork**: Orchestrate Planner, Implementer, Tester, and Reviewer roles across different models and agents in parallel with an interactive **Execution Graph (DAG)**, isolated git worktrees, and crash-resilient resume.
- **Remote Workers & Embedded Virtual Displays**: Dispatch builds, tests, and Teamwork roles to peer `helix-server` machines (Linux, macOS, Windows), SSH tunnels, or Docker/Podman containers with automatic git bundle sync, per-session isolated Linux virtual displays (`helix-space`), `helix-desktop` MCP tools, and a live embedded **Screen** viewer inside Helix (Desktop & Mobile PWA, zero extra open ports).
- **Headless Server & Mobile PWA**: Run `helix-server` standalone or toggle Remote Access inside the desktop app; pair any browser or phone via one-click URL or QR code with disconnect-resilient background execution and live-state reconnect.
- **Rich Local-First Workspace**: Tiled panes, pop-out windows, `$` ACP Skills, `!` macros, `@file` mentions, `/btw` side questions, offline Parakeet v3 voice dictation, custom & AI-generated themes, and per-session TPS/TTFT/context stats.
- **Built-in Developer Tooling**: Cross-session memory (Local SQLite or shared Hindsight), MCP server management, encrypted Secrets vault, CDP Integrated Browser (`browser_manual_login` for OAuth/2FA), and GitHub / Azure DevOps PR & Issue workflows.

---

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="website/public/media/shot-getting-started-workspace.png" alt="Helix Workspace" />
      <p align="center"><sub>Unified multi-agent workspace with projects, Quick Chats, and live stats</sub></p>
    </td>
    <td width="50%">
      <img src="website/public/media/shot-teamwork-drawer-dag.png" alt="Agent Teamwork Execution Graph (DAG)" />
      <p align="center"><sub>Multi-model Agent Teamwork with live Execution Graph (DAG) and worktree branches</sub></p>
    </td>
  </tr>
</table>

---

## Feature Details

### Multi-Agent ACP Orchestration
- **Five ACP Transports**: Connect to any ACP-compatible agent over `stdio` (local subprocess or SSH), `http` (HTTP + SSE), `websocket`, `hermes-gateway` (HTTP/WS with login/token support), or `devin-cloud` (Devin Cloud HTTP/REST v3 + ACP v2).
- **15 Built-in Presets & Auto-Detect**: Configure agents under **Settings → ACP Agents** with one-click Auto-Detect, in-app authentication flows, live connection tests, and presets for GitHub Copilot CLI, Antigravity, Claude Code, Codex, Devin Cloud, Devin CLI, Devin Desktop, Hermes (Local / Remote HTTP Gateway / Remote SSH), OpenCode, Oh My Pi (OMP), Jcode, Gemini CLI, DeepSeek Harness, or custom JSON.
- **Live Session Controls & Context Transfer**: Switch models, reasoning effort, and modes dynamically via ACP `configOptions`, switch agents mid-session with automatic context handoff, and browse or resume external sessions via `/resume` (`session/list`, `session/resume`, `session/load`).

### Multi-Model Agent Teamwork & Remote Workers
- **Auto Team & Role-Based Routing**: Enable Teamwork in the composer (or run `/team [goal]`) for single-pass Auto Team role & plan generation, or route Planner, Implementer, Tester, Reviewer, and custom roles to distinct ACP agents, models, reasoning efforts, and saved presets.
- **Visual Execution Graph (DAG) & Crash Resume**: Monitor stage lanes, live task cards, and `completed` / `needs_rework` / `failed` feedback loops, with automatic crash/restart reconciliation and an idempotent Resume UI.
- **Remote Worker Nodes**: Connect Linux, macOS, and Windows peer `helix-server` or Helix desktop (Remote Access) nodes, SSH tunnels, or ephemeral Docker/Podman containers (`Dockerfile.worker`) under **Settings → Worker Nodes**. Supports zero-config git bundle sync, multi-target fan-out, remote ACP/model probing, and the `helix-workers` MCP server.
- **Embedded Screen Viewer & `helix-desktop` MCP (Linux Workers)**: Parallel agents on Linux hosts or Remote Linux Workers lazily allocate isolated per-session X11 virtual displays (`helix-space`) and control GUI apps via the built-in `helix-desktop` MCP server (`desktop_status`, `desktop_screenshot`, `desktop_click`, `desktop_move_mouse`, `desktop_type`, `desktop_key`, `desktop_scroll`, `desktop_launch_app`). Watch or take over any session's live desktop directly inside the **Screen** side panel (View-only by default with 1-click **Take Control**, Fit-to-window, Start/Stop, and Fullscreen) over authenticated `/api/sessions/{id}/screen/ws` WebSockets with zero extra open ports.

### Rich Chat & Workspace Experience
- **Streaming & Tool Feedback**: Live Markdown rendering, collapsible **Thinking** blocks, expandable scrollable tool call cards with terminal stdout/stderr, and live **ACP `plan` task checklists** (`Tasks x/y completed`) persisted in chat history.
- **Any-File Attachments**: Upload, paste, or drag-and-drop images, code/text files, audio, PDFs, and binaries (up to 20 MB per file), with native image/audio blocks and staged/embedded resource fallbacks.
- **Mentions, Quotes, Skills & Macros**:
  - `@file` workspace autocomplete, `$` ACP Agent Skills, and global `!` prompt macros.
  - Highlight any text to **Quote** (`Ctrl+L`) into the composer or open a tiled **Side Question** (`Ctrl+E` or `/btw`) with parent conversation context.
  - Slash commands including `/team`, `/model`, `/effort`, `/resume`, `/btw`, `/browse`, `/pr`, `/link`, `/rename`, `/new`, `/copy`, plus agent-advertised ACP commands.
- **Projects, Tiled Layouts & Pop-Out Windows**: Organize sessions under projects with dedicated `working_dir`, custom instructions, and skills, or start standalone **Quick Chats**. View chats in **Single**, **Split** (2 panes), **Grid** (up to 4 panes), or detached pop-out windows, and jump anywhere with the **Command Palette** (`Ctrl+K`).
- **Offline Voice & Themes**: Built-in offline **Parakeet v3** voice dictation, Tron Grid default theme, dark/light modes, glassmorphism, custom user themes, and an **AI Theme Designer**.

### Git, Source Control, Memory, MCP, Browser & Security
- **Git Worktrees & Source Control**: Create per-session git worktrees, review & commit diffs from the **Changes** panel, and work with GitHub / Azure DevOps PRs and Issues via the built-in `helix-source-control` MCP server.
- **Cross-Session Memory**: Built-in **Local (SQLite)** memory or **Hindsight** (for shared memory across Remote Workers) with auto-recall, auto-retain, `helix-memory` MCP server, and a **Memory Explorer** modal.
- **MCP Servers & Encrypted Secrets Vault**: Manage global, per-project, and per-session MCP servers (`stdio` / `http`) alongside an encrypted Secrets vault with opt-in agent runtime access.
- **Integrated Browser (CDP)**: Built-in CDP-powered browser panel with `/browse <url>`, headless viewport streaming, `helix-browser` MCP tools, and `browser_manual_login` for OAuth/2FA flows.
- **Granular Permissions, Stats & Storage**: Approve tool calls once, per session, per project, or globally; track persistent per-session & global usage stats (turns, steps, TPS, TTFT, cache hit %, context %); and manage SQLite storage with preventive caps and auto-retention.

### Desktop, Remote Access & Mobile PWA
- **Native Desktop App**: Built with Tauri v2 for macOS, Linux, and Windows with auto-start, single-instance focus, close-to-tray, and built-in GitHub Releases auto-updater.
- **Embedded Remote Access Server**: Toggle the HTTP/WebSocket server directly inside the desktop app under **Backends & Paired Devices → Remote Access (This Machine)**, configure bind address and port (`7878`), and pair browsers or phones via a one-click link or QR code.
- **Headless Server (`helix-server`) & Installable PWA**: Deploy standalone on Linux, macOS, or Windows with disconnect-resilient background execution, live-state reconnect hydration, and an installable mobile PWA with a sticky header and compact composer.

---

## Quick Install

### Desktop App (macOS, Linux, Windows)
Download the latest installer (`.dmg`, `.deb`, `.rpm`, `.AppImage`, `.exe`, `.msi`) from [GitHub Releases](https://github.com/toolsmith-dev/helix/releases/latest), or install via one-liner:

```bash
# macOS & Linux
curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash -s -- --desktop
```

```powershell
# Windows (PowerShell)
& ([scriptblock]::Create((irm https://toolsmith-dev.github.io/helix/install.ps1))) -Desktop
```

> **Note (Unsigned Releases):** Desktop installers are not currently code-signed.
> - **macOS:** If Gatekeeper reports that Helix cannot be verified or is damaged, clear the quarantine attribute after moving `Helix.app` to `/Applications`:
>   ```bash
>   xattr -cr /Applications/Helix.app
>   ```
>   Or allow it via **System Settings → Privacy & Security → Open Anyway**.
> - **Windows:** If Windows Defender SmartScreen prompts on first run, click **More info → Run anyway**.

### Standalone Headless Server (`helix-server`)
Installs `helix-server` + pre-built `dist/` web UI and configures automatic startup on reboot (`systemd` on Linux, `launchd` on macOS, Task Scheduler on Windows) with idle-only auto-updates enabled by default:

```bash
# Linux & macOS
curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://toolsmith-dev.github.io/helix/install.ps1 | iex
```

The installer automatically prints your **Pairing code**, clickable **Pairing URL**, and **QR code** when finished. Pair another device or manage the background service anytime:

```bash
helix-server pair               # Mint & print a fresh pairing code + QR code (no restart needed)
helix-server service status     # Check service status
helix-server service logs       # View recent service logs
helix-server service restart    # Restart background service
helix-server service uninstall  # Remove autostart service
helix-server update             # Self-update binary + web UI (or update from Settings -> About)
```

### Linux Worker (Proxmox / VM / Docker)
Turn any fresh **Ubuntu 22.04/24.04/26.04** or **Debian 12+** VM (e.g., Proxmox), LXC container, VPS, or Docker host into a turnkey Helix Remote Worker with preinstalled ACP coding agents (`claude`, `codex`, `opencode`, `omp`, `gemini`, `agy`), `helix-server` systemd service, and isolated per-session virtual displays (`helix-space` with Xvnc/Xvfb + Openbox + noVNC + Chromium):

```bash
# One-command Linux VM / Proxmox / VPS bootstrap (idempotent; supports --dry-run)
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- --yes

# Customize ACPs, optional Rust toolchain, or Tailscale:
curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- \
  --acps claude,codex,opencode,omp,gemini,agy --with-desktop --with-rust --with-tailscale --yes
```

Or run the full Linux Worker stack in **Docker**:

```bash
docker compose -f docker/helix-worker/docker-compose.yml up -d --build
docker exec -it helix-worker helix-server pair
```

Each parallel agent session can spin up its own isolated X11 virtual display, mouse, keyboard, and live noVNC viewer via **`helix-space`**:

```bash
helix-space create task-42 --resolution 1440x900   # Prints JSON with display, vncPort, novncUrl
helix-space exec task-42 -- xdotool getdisplaygeometry
helix-space list                                   # Lists active spaces & prunes dead PIDs
helix-space destroy task-42                        # Cleanly tears down display & apps
helix-space gc --idle-minutes 30                   # Reaps idle virtual displays
```

### Installing the Mobile PWA (LAN HTTP & HTTPS)
Mobile browsers normally require **HTTPS** (a secure context) to install Helix as a full standalone PWA without the browser address bar or bottom toolbar. You have two options:

- **Option A — Quickest LAN HTTP fix on Android Chrome (no SSL required):**
  1. Open Chrome on Android and go to `chrome://flags/#unsafely-treat-insecure-origin-as-secure`.
  2. Set it to **Enabled** and enter your Helix server's LAN URL (e.g., `http://192.168.1.50:7878` — matching your server's IP and port).
  3. Tap **Relaunch**, reload Helix, tap **`⋮`** → **Install app** (or **Add to Home screen → Install**).
  > *Trusted local networks only.* Update the flag if your server's LAN IP changes (or assign a static DHCP lease on your router).
- **Option B — Proper HTTPS (recommended for iOS Safari, stable URLs & remote access):**
  Put `helix-server` behind **Tailscale Serve** (`tailscale serve --bg http://127.0.0.1:7878`), **Cloudflare Tunnel**, or **Caddy** / a reverse proxy with TLS and WebSocket support. Both iOS Safari (**Share → Add to Home Screen**) and Android Chrome (**`⋮` → Install app**) then install Helix as a full standalone PWA with no browser flags.

See the [Remote Access, Headless Server & Mobile PWA guide](https://toolsmith-dev.github.io/helix/docs/remote-headless-pwa/) for full HTTPS examples and pairing tips.

---

## Architecture

Built with **Tauri v2**, **React 19 + TypeScript**, **Tailwind CSS**, **Rust**, and **SQLite**:

- [`src/`](src/): React 19 + TypeScript + Vite + Tailwind CSS frontend (`src/backend.ts` abstracts Tauri IPC vs. remote HTTP/WebSocket transport; `src/api.ts` wraps RPC calls; `src/components/` holds UI panels).
- [`crates/helix-core/`](crates/helix-core/): Shared Rust library (ACP client & transports, Teamwork DAG engine, Remote Worker orchestration, SQLite DB & migrations, auth/pairing, memory providers, internal MCP servers, CDP browser/terminal managers, and session services).
- [`crates/helix-server/`](crates/helix-server/): Multi-OS Axum HTTP/WebSocket server library & headless binary (`--host`, `--port`, `--db`, `--static-dir`, `--auto-update`).
- [`src-tauri/`](src-tauri/): Tauri v2 desktop wrapper (tray, single-instance, autostart, updater, and embedded remote server).
- [`website/`](website/): Documentation & landing site deployed to [GitHub Pages](https://toolsmith-dev.github.io/helix/).
- [`Dockerfile.worker`](Dockerfile.worker): Container image definition for ephemeral Docker/Podman Remote Worker nodes.

---

## Local Development

### Prerequisites
- **Node.js** (v20+) & **pnpm** (`corepack enable` or `npm install -g pnpm`)
- **Rust** (stable toolchain via [rustup](https://rustup.rs/))
- On **Ubuntu/Debian** (for Tauri desktop builds):
  ```bash
  sudo apt update && sudo apt install -y \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
    patchelf pkg-config libssl-dev libgtk-3-dev
  ```

### Install & Run Desktop App
```bash
pnpm install
pnpm run tauri dev
```

### Build Desktop Bundles
```bash
pnpm run tauri build
```

### Run Headless Server (`helix-server`) From Source
Build the web UI once and start the standalone HTTP/WebSocket server:

```bash
pnpm run build
cargo run -p helix-server -- --host 0.0.0.0 --port 7878 --static-dir dist
```

Or build and run the release binary directly:

```bash
pnpm run build
cargo build --release -p helix-server
./target/release/helix-server --host 0.0.0.0 --port 7878 --static-dir dist
```

Open the printed pairing URL (`http://<host>:7878/?pair=<CODE>`) or scan the terminal QR code to pair a browser or mobile device.

#### CLI Flags & Environment Variables
| Flag | Env Var | Default | Description |
|---|---|---|---|
| `--host` | `HELIX_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN/Tailscale access) |
| `--port` | `HELIX_PORT` | `7878` | HTTP & WebSocket server port |
| `--db` | `HELIX_DB` | `helix-server.db` | SQLite database path |
| `--static-dir` | `HELIX_STATIC_DIR` | *(auto-detects `dist/`)* | Path to built web UI directory (`dist`) |
| `--auto-update` | `HELIX_AUTO_UPDATE` | `false` | Automatically install updates when idle (`1`/`true`) |

#### What Headless Mode Supports
- **Disconnect-Resilient Background Execution**: Chat prompts and Agent Teamwork runs continue executing on the server even if you close the browser tab or put your laptop to sleep, persisting all messages, tool calls, plans, subagent outputs, and Teamwork runs to SQLite.
- **Automatic Reconnect & Live-State Hydration**: Reopening the browser or waking from sleep automatically reconnects the WebSocket and restores in-progress streaming text, **Thinking** blocks, tool calls, subagents, plan checklists, Teamwork board snapshots, sidebar `Working` indicators, and any pending permission approval prompts.
- **Device Pairing & Scoped Auth**: Issues one-time pairing codes and QR URLs; paired browsers and phones authenticate over HTTP/WebSocket using device-scoped Bearer tokens.
- **Full Web/PWA Feature Parity**: Serves the complete React UI and PWA from `--static-dir`, including Projects, Quick Chats, Agent Teamwork orchestration, Remote Workers, ACP/tool subagent inspection, workspace file viewer, Git worktrees/diffs, Memory, MCP servers, and the encrypted Secrets vault.

---

## Testing & Verification

```bash
# Frontend unit & component tests (Vitest)
pnpm test

# Frontend TypeScript check & production build
pnpm run build

# Rust workspace tests (helix-core, helix-server, helix-cli, src-tauri)
cargo test --workspace
```

### Fast Local Rust Builds & Tests (Recommended)
The workspace root `Cargo.toml` already disables debuginfo for third-party dependencies (`[profile.dev.package."*"] debug = 0`) and consolidates crate integration tests into single `tests/integration/main.rs` binaries to minimize link time and disk usage. For even faster builds across multiple git worktrees:

- **Share compiled crates across git worktrees with [`sccache`](https://github.com/mozilla/sccache)**:
  ```bash
  cargo install sccache --locked
  ```
  Then configure `~/.cargo/config.toml`:
  ```toml
  [build]
  rustc-wrapper = "sccache"
  ```
- **Run tests faster with [`cargo-nextest`](https://nexte.st/)**:
  ```bash
  cargo install cargo-nextest --locked
  cargo nextest run --workspace --retries 2
  ```
- **Optional fast linkers (`mold` / `lld`)**:
  - **Linux**: install `mold` (`sudo apt install -y mold`) and add to `~/.cargo/config.toml`:
    ```toml
    [target.x86_64-unknown-linux-gnu]
    rustflags = ["-C", "link-arg=-fuse-ld=mold"]
    ```
  - **Windows / macOS**: install `lld` (LLVM `lld-link` on Windows via `winget install LLVM.LLVM` or `llvm` via Homebrew on macOS) and set `linker = "lld-link"` (Windows) or `rustflags = ["-C", "link-arg=-fuse-ld=lld"]`.

---

## CI & Releases

- **CI (`.github/workflows/ci.yml`)**: Runs path-filtered frontend tests/build and `cargo nextest run --workspace` (with `CARGO_PROFILE_TEST_DEBUG=0`, `mold` on Linux, and flake retries) on pull requests and `main`.
- **Release Builds (`.github/workflows/build.yml`)**: Triggered on `v*` tags (or manual `workflow_dispatch`), building macOS, Linux, and Windows desktop installers, standalone `helix-server` archives, and updater artifacts on GitHub Releases.
- **Docs & Website (`.github/workflows/pages.yml`)**: Builds and deploys [`website/`](website/) to GitHub Pages.

---

## Contributing & License

- See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report bugs, propose ideas in [GitHub Discussions](https://github.com/toolsmith-dev/helix/discussions), and open pull requests.
- See [SECURITY.md](SECURITY.md) for reporting security vulnerabilities.
- Licensed under the [MIT License](LICENSE).

## Repository

https://github.com/toolsmith-dev/helix
