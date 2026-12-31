# Helix ACP Harness — Agent Guidelines

## Project Structure
- `src/`: React + TypeScript + Vite + Tailwind CSS frontend (`src/backend.ts` abstracts Tauri local vs. remote HTTP/WebSocket transport; `src/api.ts` wraps RPC calls; `src/components/` contains UI components).
- `crates/helix-core/`: Shared Rust library (`src/acp/` ACP transports/protocol/client, `src/db.rs`, `src/models.rs`, `src/auth.rs` pairing/device tokens, `src/events.rs`, `src/service.rs`, `migrations/`).
- `crates/helix-server/`: Headless multi-OS Axum HTTP/WebSocket server binary (`--host`, `--port`, `--db`, `--static-dir`) that serves remote desktop clients and mobile/web browsers.
- `src-tauri/`: Tauri v2 desktop wrapper around `helix-core`.

## Testing Policy
- **Always add tests for any new feature or bug fix as we go**:
  - Backend / ACP / database / command changes must include Rust tests.
  - Frontend / API / component changes must include React / TypeScript tests.
- **Rust test placement**:
  - Always place Rust tests in separate files under `tests/integration/` (`crates/helix-core/tests/integration/`, `crates/helix-server/tests/integration/`, `src-tauri/tests/integration/`) and register each new module (`mod <name>;`) in that crate's `tests/integration/main.rs` (keeping 1 integration test binary per crate for fast linking).
  - Do **not** add `#[cfg(test)] mod tests` blocks inside main Rust source files.
- **Visual QA for UI changes**:
  - Whenever performing QA on frontend/UI changes, **always capture and visually inspect screenshots** (both dark and light themes where relevant) alongside running `pnpm test` and `pnpm run build` to verify layout, spacing, contrast, overflow, modal layering, and visual polish.
- **Verification commands**:
  - Targeted frontend test (fast iteration — prefer during development): `pnpm exec vitest run <path/to/file.test.tsx>`
  - Full frontend test suite (~90s across 137+ jsdom files — run once before finishing): `pnpm test`
  - Frontend typecheck + build: `pnpm run build`
  - Rust workspace tests: `cargo nextest run --workspace` (preferred if `cargo-nextest` is installed) or `cargo test --workspace`
  - Fast local Rust builds across git worktrees: configure `rustc-wrapper = "sccache"` in `~/.cargo/config.toml` (shares compiled dependencies across worktrees), and optionally use `mold` (Linux) or `lld` (`lld-link` on Windows) for faster linking; `Cargo.toml` already sets `[profile.dev.package."*"] debug = 0`.

## Running Locally & Visual QA
- **Fast seeded UI preview (no Rust backend required)**:
  1. Build the frontend bundle: `pnpm run build`
  2. Start the seeded mock RPC + static server on an ephemeral port: `node scripts/qa-mock-server.mjs --port 0` (or `pnpm run qa:serve -- --port 0`; defaults to `4177` when omitted, or override via `QA_PORT` / `PORT`). It prints `QA_SERVER_READY http://127.0.0.1:<port>` and auto-configures `localStorage` (`helix_remote_backends` / `helix_active_backend`) with realistic projects, Captain sessions, Active Workstreams, and First-Run Wizard state.
  3. Capture dark + light screenshots automatically in one zero-dependency command: `pnpm run qa:screenshot -- --out <dir> --theme both` (auto-discovers Chrome/Edge, spawns `qa-mock-server.mjs --port 0` unless `--url` is passed, and cleans up child processes on exit). Visually inspect generated PNGs via `read_file` and delete temporary screenshot folders before committing.
- **Frontend HMR dev server (UI-only edits)**: `pnpm run dev` (Vite defaults to port `1420` for Tauri; override via `HELIX_VITE_PORT` or `VITE_PORT` when running in parallel worktrees).
- **Full web app with real Rust backend**: `pnpm run build` followed by `cargo run -p helix-server -- --static-dir dist --port 0 --db <temp.db>` (binds an ephemeral port before logging the URL and writing `runtime.json`).

## Parallel Agent & QA Workstream Guardrails
- **Windows PowerShell 5.1 syntax**: Never chain commands with `&&` or `||` — use `; if ($LASTEXITCODE -eq 0) { ... }` instead. For multi-line GitHub issue/PR bodies, always write to a temp/scratch file and pass `--body-file <path>` to `gh issue create` / `gh pr create` instead of inline PowerShell-escaped strings.
- **Never hardcode QA port `4177` or Vite port `1420` in parallel workstreams**: Always pass `--port 0` to `scripts/qa-mock-server.mjs` and `helix-server`, use `pnpm run qa:screenshot` (which uses ephemeral ports for both the mock server and CDP), and set `HELIX_VITE_PORT` / `VITE_PORT` if running concurrent Vite dev servers.
- **Build cache & `node_modules` hygiene across worktrees**: Keep `rustc-wrapper = "sccache"` configured in `~/.cargo/config.toml` so parallel worktrees share compiled Rust artifacts. **Never junction or symlink a worktree's `node_modules` to the root `node_modules`** — a `pnpm install` inside that worktree prunes/re-links through the junction and leaves the root install with empty or dangling packages. Each worktree must own a real `node_modules`: if a junction exists, remove it (`cmd /c rmdir node_modules` on Windows; `rm node_modules` on macOS/Linux), then run `pnpm install --frozen-lockfile` inside that worktree (pnpm hardlinks from the global store, so it is fast and low-disk). The `dev`/`tauri`/`build`/`test` scripts run `scripts/ensure-node-modules.mjs`, which refuses a junctioned worktree `node_modules` and self-repairs a corrupted root install before starting.
- **Keep worktree bases clean**: Before starting work in a fresh worktree, sync to latest `origin/main` (`git fetch origin main; git reset --hard origin/main`), and remove any temporary screenshot directories or scratch databases before committing.

## Key Frontend Entry Points
- `src/App.tsx` (~6.4k lines): top-level shell, layout/mode switching (`uiMode`), modal mounting (`FirstRunWizardModal`, `SettingsModal`), sidebar/tab orchestration, and session lifecycle. For large diffs, prefer targeted `git diff -- <file>`.
- `src/components/SessionView.tsx` (~11.6k lines): active chat surface, Captain header/empty state, Active Workstreams toggle, composer controls, telemetry bar, and side panels (`Internal Log`).
- `src/components/TitleBar.tsx`: top window chrome, layout mode controls, and the `Simple | Advanced` segmented pill toggle.
- `src/components/SimpleModeBar.tsx`: compact Captain thread switcher + Needs Attention / Inbox bar shown in Simple Mode.
- `src/components/captain/CaptainWorkstreamsDrawer.tsx`: Active Workstreams card strip (uses `src/utils/stripMarkdown.ts` for 2-line previews).
- `src/components/FirstRunWizardModal.tsx`: 3-step skippable onboarding wizard (portaled at `z-[60]`, reopenable from Settings).
- `src/settings.ts`: persisted UI preferences (`uiMode`, `onboardingCompleted`, shortcuts, alerts) synced with `localStorage` and backend preferences. **Important:** Any new field added to `AppSettings` in `src/settings.ts` must also be added to `UiSettings` in `crates/helix-core/src/ui_preferences.rs` (with serde `camelCase` matching) or the Rust backend will strip it on `update_ui_settings` and revert it via `ui-preferences-updated`.

## Key Conventions
- **Tauri v2 `invoke` arguments**: Tauri v2 automatically converts Rust `snake_case` command parameter names to `camelCase` on the JS side (`projectId`, `sessionId`, `agentConnectionId`, `workingDir`, `configId`, etc.). Always match `camelCase` in `src/api.ts`.
- **Project `working_dir`**: Working directory is configured per project (falling back to agent `working_dir`/`cwd` or the app working directory) and passed as `cwd` to ACP `session/new` and `StdioTransport::spawn`.
- **ACP sessions & config options**: `AcpSessionManager` caches active `AcpClient` instances per session, streams `session/update` notifications (`agent_message_chunk`), and exposes `session/new` `configOptions` and `session/set_config_option` to the chat UI.
- **Settings CRUD UI pattern**: Never place inline create/edit forms directly above or inside item lists in Settings panels (it is cluttered and confusing). Follow the `SecretsPanel` pattern: display the list of existing items with an **Add** button (and per-item Edit/Delete actions) that opens a dedicated modal dialog (`createPortal` to `document.body`) for creating or editing items.
- **Custom dropdowns (`SearchableConfigSelect`)**: Never use native HTML `<select>` elements for dropdowns in the UI. Always use `SearchableConfigSelect` (`src/components/SearchableConfigSelect.tsx`) so dropdowns match the app's themed popover styling, keyboard handling, and search behavior. When rendering `SearchableConfigSelect` inside a portaled modal, keep the modal backdrop below `z-[100]` (e.g., `z-[60]` or `z-[70]`) so the `z-[100]` select popover always renders above the modal.
- **Theme & design-system compliance**: New UI must follow the app's theme/design-system conventions—use the semantic tokens/CSS variables in `src/index.css` + `tailwind.config.js` (`card`, `background`, `muted`, `primary`, `border`, `foreground`, and the workflow/status tones `success`, `warning`, `info`, `agent`, `loop`, `danger`) and shared `src/components/ui/*` primitives. Never hardcode hex/rgb/hsl colors, stock Tailwind palette utilities, gradients, arbitrary radii/custom shadows, or `dark:`-only color overrides in components; UI must render correctly in dark, light, and custom themes (including custom accents/glass/background images) with WCAG AA text contrast. Theme/convention compliance is part of verification for any UI feature: visually check dark + light (+ a custom theme where supported) and keep/extend the code-level guard (`src/components/workflows/workflowThemeCompliance.test.ts`, which covers the workflow library/editor, live-run DAG, task inspector, and approval gate/summary-pill surfaces).
- **Closing GitHub issues**: When committing or opening a PR that completes a GitHub issue, include a closing keyword (`Closes #<number>` or `Fixes #<number>`) in the commit message or PR body—repeating the keyword for each issue (e.g., `Closes #44, Closes #52`, not `Closes #44, #52`)—so GitHub auto-closes the issues when merged/pushed to `main`.
