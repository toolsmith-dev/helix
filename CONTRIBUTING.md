# Contributing to Helix

Thanks for your interest in contributing to **Helix**!

We welcome bug reports, feature ideas, documentation improvements, and pull requests. Because maintainer review time is limited, this guide lays out a clear process so your time is well spent and reviews stay fast and high-signal.

---

## Where to Start

- **Found a bug?** Search [existing issues](https://github.com/toolsmith-dev/helix/issues) first. If it's not already reported, open a [Bug Report](https://github.com/toolsmith-dev/helix/issues/new/choose).
- **Have a feature idea or improvement?** Start a thread in [Ideas Discussions](https://github.com/toolsmith-dev/helix/discussions/categories/ideas).
- **Want to help triage?** Commenting with duplicate links, reproducing bugs on the latest release, or testing open PRs is hugely valuable.

---

## Pull Request Guidelines

These guidelines apply to all external PRs (including drafts). Maintainers are listed in [.github/TRIAGE_EXEMPTIONS.td](.github/TRIAGE_EXEMPTIONS.td).

### Bug fixes & features

- **Bug fixes:** Small, obvious fixes don't require a prior issue. For larger fixes, link the bug report issue.
- **Features:** Feature PRs are welcome! For small, self-contained improvements, feel free to open a PR directly. For larger features, new agent transports/presets, UI overhauls, or architectural changes, please start a discussion in [Ideas Discussions](https://github.com/toolsmith-dev/helix/discussions/categories/ideas) first so we can align on the design before you invest time implementing it.

### One problem per PR

Keep each PR focused on a single bug fix or feature, including the tests and docs it needs. Put unrelated refactors, formatting cleanups, or second features in their own PRs.

### Add tests

- **Rust changes** (`crates/helix-core/`, `crates/helix-server/`, `src-tauri/`): Add tests in separate files under `tests/` (`crates/helix-core/tests/`, `crates/helix-server/tests/`, `src-tauri/tests/`). Do not add `#[cfg(test)] mod tests` blocks inside main source files.
- **Frontend changes** (`src/`): Add unit or component tests with Vitest.

### Show that it works

Explain how you reproduced the issue (or exercised the new feature), what checks you ran, and what you observed. **"Tests pass" alone is not enough.**

- For **UI changes**, include before/after screenshots (or a short recording for motion, layout, or interaction changes). Upload them directly to the PR description; do not commit PR-only assets to the repo.

### AI-assisted contributions

Using AI coding tools is completely fine, provided you:
1. Understand, review, and test every line of code in your PR.
2. Keep the diff minimal and free of unrelated edits.
3. Note the model/tool you used at the bottom of the PR description.

Low-effort automated spam PRs will be closed immediately and the account may be denounced in [.github/VOUCHED.td](.github/VOUCHED.td).

### Open PR limit & mergeability

- **Max 3 open PRs per contributor** (to keep review queues healthy). Opening a 4th PR will trigger an automatic closure notice until one of your open PRs is merged or closed.
- **Keep your branch mergeable:** PRs with merge conflicts receive a `needs-rebase` label. If conflicts remain unresolved for 7 days with no activity, the PR may be closed automatically.
- **Vouched contributors** listed in [.github/VOUCHED.td](.github/VOUCHED.td) are exempt from the open PR limit and automatic conflict closure.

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

### Running locally

```bash
pnpm install
pnpm run tauri dev
```

### Verification commands

Run these before opening or updating a PR:

```bash
# Frontend unit & component tests (Vitest)
pnpm test

# Frontend TypeScript check & production build
pnpm run build

# Rust workspace tests
cargo test --workspace
```

For more architecture and conventions (including Tauri v2 `camelCase` IPC parameters and Settings UI patterns), see [AGENTS.md](AGENTS.md).
