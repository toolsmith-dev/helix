# Helix vs. T3 Code

Both **Helix** and **T3 Code** (`t3code`) solve a real problem: running modern AI coding agents like Claude Code and Codex from a clean, multi-thread workspace instead of juggling a dozen terminal tabs.

They make different engineering and product trade-offs. This page is an honest, evidence-backed comparison so you can pick the right tool for how you work.

---

## Side-by-Side Comparison

| Capability | Helix | T3 Code (`t3code`) |
|---|---|---|
| **Runtime & Architecture** | **Rust + Tauri v2 + SQLite** (`helix-core`, `helix-server`, `src-tauri`). Uses the OS native WebView and a compiled Rust core. | **Electron + Node.js / TypeScript** desktop shell and runtime. |
| **Telemetry & Data Ownership** | **Zero telemetry**, 100% local-first SQLite, no required cloud account or relay. MIT-licensed. | Product-managed distribution with optional cloud relay (**T3 Connect**). |
| **Supported Agents & Models** | **15 built-in ACP presets**: Claude Code, Codex, GitHub Copilot CLI, Antigravity, Devin (Cloud / CLI / Desktop), Hermes, Gemini CLI, OpenCode, Oh My Pi (OMP), Jcode, DeepSeek Harness, plus custom & local ACP agents. | Focused primarily on **Claude Code** and **Codex** workflows. |
| **Multi-Agent Orchestration** | **Captains** (autonomous coordinator) + **Visual Multi-Model Teamwork DAGs** (Planner / Implementer / Tester / Reviewer across *different* models/agents in parallel git worktrees with feedback loops and crash-resilient resume). | Multi-thread parallel sessions & worktrees; no visual multi-model Teamwork DAG engine. |
| **Remote Workers & Virtual Desktops** | Built-in **Remote Worker Nodes** (peer `helix-server` machines, Proxmox/VPS Linux VMs, SSH tunnels, Docker/Podman) with auto git-bundle sync and per-session isolated Linux X11 virtual displays (**`helix-space`**) streamed live inside Helix (**Screen** panel, zero extra open ports). | Local machine focus + remote access via managed T3 Connect relay (no embedded per-session Linux virtual desktop cluster). |
| **Mobile & Remote Access** | Self-hosted **Mobile PWA** (QR code pairing over LAN, Tailscale Serve, Cloudflare Tunnel, or Caddy) + **Telegram** notifications/control. Disconnect-resilient background execution. | Native/App Store mobile companion & **T3 Connect** managed relay (zero-config remote setup). |
| **Machine / Seat Limits** | **Zero machine cap** — run on as many laptops, desktops, VMs, and Remote Workers as you own. | Subject to plan/relay limits for managed cloud features. |
| **Internationalization (i18n)** | **5 full UI languages**: English (`en`), 简体中文 (`zh-CN`), Español (`es`), Deutsch (`de`), Français (`fr`). | English-first UI. |
| **Install & Code Signing** | GitHub Releases (`.dmg`, `.deb`, `.rpm`, `.AppImage`, `.exe`, `.msi`) + one-line install scripts. **Desktop installers are currently unsigned** (requires `xattr -cr` on macOS or SmartScreen "Run anyway" on Windows). | **Code-signed desktop installers**, **App Store** presence, and frictionless **`npx`** quickstart. |
| **Pricing / Token Markup** | **Free & open-source (MIT)**. Bring your own subscriptions, API keys, or local models — **zero token markup**. | Bring your own agent subscriptions/keys; managed cloud features follow T3's packaging. |

---

## Where T3 Code Shines (Credit Where It's Due)

If you value turnkey onboarding and zero-friction polish above all else, T3 Code has real advantages today:

1. **Code-signed installers & App Store distribution**: You won't hit macOS Gatekeeper quarantine warnings or Windows SmartScreen prompts when installing T3 Code, and its mobile companion doesn't require setting up Tailscale/HTTPS for a PWA.
2. **Instant `npx` quickstart**: Spinning up a local instance with a single `npx` command is hard to beat for trying a tool in 30 seconds.
3. **Managed T3 Connect relay**: If you want remote access from your phone without configuring Tailscale Serve, Caddy, or a home server, a hosted relay removes that networking step.
4. **Focused scope**: If you only ever use Claude Code and Codex on one machine and prefer an opinionated, streamlined UX, T3 Code keeps the surface area tight.

---

## Where Helix Wins

Helix is built as a **native, zero-telemetry control plane** for power users, multi-machine setups, and teams who want full ownership of their agent stack:

1. **Native Rust + Tauri v2 + SQLite (No Electron Bloat)**
   Helix's core, ACP transport layer, SQLite storage, git worktree manager, and headless server (`helix-server`) are written in Rust. You get low idle memory, fast startup, and rock-solid stability without Electron's per-window RAM overhead or V8 heap limits—even when running dozens of parallel sessions and subagents.
2. **Zero Telemetry, Local-First, Zero Machine Cap**
   Helix never phones home and never forces traffic through a third-party relay. Your conversations, memory, and encrypted secrets stay in local SQLite on hardware you control, across as many machines as you own.
3. **Captains + Visual Multi-Model Agent Teamwork DAGs**
   Don't limit a complex feature to one model in one thread. Helix lets you delegate to a **Captain** or launch a **Teamwork DAG** where a Planner, Implementer, Tester, and Reviewer run on *different* agents and models (e.g., Claude + Codex + Gemini + DeepSeek) in isolated git worktrees, with visual stage lanes, `needs_rework` feedback loops, and crash-resilient resume.
4. **Remote Linux Workers + Live Embedded Virtual Desktops (`helix-space`)**
   Offload heavy builds, test suites, browser automation, or GUI app testing to a Proxmox VM, VPS, or Docker/Podman worker. Helix syncs git state automatically and lazily spins up isolated X11 virtual displays (`helix-space`) that you can watch or take over live inside the **Screen** side panel (Desktop & Mobile PWA) over a single authenticated WebSocket—zero extra open ports.
5. **Every Agent & Local Models (15 ACP Presets)**
   Whether you use Claude Code, Codex, GitHub Copilot CLI, Antigravity, Devin Cloud/CLI, Hermes, Gemini CLI, OpenCode, Oh My Pi, Jcode, DeepSeek Harness, or a custom local model over ACP, Helix unifies them with live `/model` & `/effort` switching, mid-session agent handoff, and built-in read-only history import from Claude Code, Codex, and Gemini CLI.
6. **True Global Localization (5 Full Languages)**
   Full UI translations in English (`en`), Simplified Chinese (`zh-CN`), Spanish (`es`), German (`de`), and French (`fr`)—not machine-patched afterthoughts.

---

## Which One Should You Choose?

- **Choose T3 Code if** you want a code-signed installer, an App Store mobile experience, an `npx` one-liner, and a managed remote relay (`T3 Connect`) primarily for Claude Code and Codex on a single machine.
- **Choose Helix if** you want a lightweight **Rust + Tauri v2** native app with **zero telemetry**, **no machine caps**, **multi-model Teamwork DAGs & Captains**, **Remote Linux Workers with live virtual desktops**, **DeepSeek / Devin / Hermes / local model** support, **5-language i18n**, and full self-hosted control over your stack.

---

## Try Helix in 60 Seconds

- **Desktop App (macOS, Linux, Windows)**: Download from [GitHub Releases](https://github.com/toolsmith-dev/helix/releases/latest) or see [Quick Install](../README.md#quick-install).
- **Standalone Headless Server (`helix-server`)**:
  ```bash
  # Linux & macOS
  curl -fsSL https://toolsmith-dev.github.io/helix/install.sh | bash
  ```
- **Already using Claude Code, Codex, or Gemini CLI?** Helix includes a built-in read-only **Import Sessions** tool so you can bring your existing local transcripts straight into Helix.
