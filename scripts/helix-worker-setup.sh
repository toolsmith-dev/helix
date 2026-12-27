#!/usr/bin/env bash
# helix-worker-setup.sh — One-command bootstrap for a Helix Linux Remote Worker.
#
# Prepares any Ubuntu (22.04 / 24.04 / 26.04) or Debian (12+) VM (e.g. Proxmox),
# LXC container, VPS, or Docker image with:
#   - Base dev toolchain (git, build-essential, jq, ripgrep, tmux, gh, Node 22, Python 3 + uv)
#   - Preinstalled ACP coding agents (Claude Code, Codex, OpenCode, OMP, Gemini CLI, Antigravity CLI)
#   - Per-session isolated virtual displays (Xvnc/Xvfb + Openbox + noVNC + Chromium + helix-space)
#   - Optional Rust toolchain (+ sccache + cargo-nextest) and Tailscale
#   - Standalone helix-server + systemd service (skipped cleanly in containers without systemd)
#
# Idempotent: safe to re-run. Supports --dry-run and --help.

set -euo pipefail

REPO="${HELIX_REPO:-toolsmith-dev/helix}"
SCRIPT_REF="${HELIX_WORKER_REF:-main}"

# Defaults
ACPS="claude,codex,opencode,omp,gemini,agy"
WITH_DESKTOP=1
WITH_RUST=0
WITH_TAILSCALE=0
WORKER_USER=""
HOST="0.0.0.0"
PORT="7878"
AUTO_UPDATE=1
INSTALL_SERVICE=1
NON_INTERACTIVE=0
DRY_RUN=0

TMP_DIR=""
cleanup() {
  if [[ -n "${TMP_DIR:-}" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Helix Linux Worker Bootstrap Script

Usage:
  curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | bash -s -- [OPTIONS]
  ./scripts/helix-worker-setup.sh [OPTIONS]

Options:
  --acps <list>        Comma-separated ACPs to install: claude,codex,opencode,omp,gemini,agy
                       or 'all' or 'none' (default: claude,codex,opencode,omp,gemini,agy)
  --with-desktop       Install virtual display stack (Xvnc, Xvfb, Openbox, xdotool,
                       scrot, noVNC, websockify, Chromium/Playwright deps) + helix-space
                       (default)
  --no-desktop         Skip virtual desktop / X11 / noVNC / Chromium installation
  --with-rust          Install Rust stable toolchain + sccache + cargo-nextest
  --with-tailscale     Install Tailscale
  --user <username>    Non-root worker user (default: $SUDO_USER, current user, or 'helix')
  --host <addr>        helix-server bind address (default: 0.0.0.0)
  --port <port>        helix-server HTTP/WS port (default: 7878)
  --no-auto-update     Disable idle-only automatic updates for helix-server
  --no-service         Do not install/enable systemd helix-server.service
  --branch <ref>       Git ref/branch used to fetch helix-space.sh when run via curl
                       (default: main, env: HELIX_WORKER_REF)
  --non-interactive    Run without interactive prompts
  --yes, -y            Alias for --non-interactive
  --dry-run            Print planned steps and commands without making changes
  -h, --help           Show this help

Examples:
  # Full Proxmox / Ubuntu VM worker with default ACPs + virtual displays
  curl -fsSL https://raw.githubusercontent.com/toolsmith-dev/helix/main/scripts/helix-worker-setup.sh | sudo bash -s -- --yes

  # Lightweight headless worker with only Claude + Codex, no virtual desktop
  ./scripts/helix-worker-setup.sh --acps claude,codex --no-desktop --yes

  # Preview all actions without modifying the machine
  ./scripts/helix-worker-setup.sh --with-rust --with-tailscale --dry-run
EOF
}

log() {
  printf '\n\033[1;36m==>\033[0m %s\n' "$*"
}

info() {
  printf '    %s\n' "$*"
}

warn() {
  printf '\033[1;33mWarning:\033[0m %s\n' "$*" >&2
}

die() {
  printf '\033[1;31mError:\033[0m %s\n' "$*" >&2
  exit 1
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --acps) ACPS="${2:?--acps requires a value}"; shift 2 ;;
    --with-desktop) WITH_DESKTOP=1; shift ;;
    --no-desktop) WITH_DESKTOP=0; shift ;;
    --with-rust) WITH_RUST=1; shift ;;
    --with-tailscale) WITH_TAILSCALE=1; shift ;;
    --user) WORKER_USER="${2:?--user requires a username}"; shift 2 ;;
    --host) HOST="${2:?--host requires a bind address}"; shift 2 ;;
    --port) PORT="${2:?--port requires a port number}"; shift 2 ;;
    --auto-update) AUTO_UPDATE=1; shift ;;
    --no-auto-update) AUTO_UPDATE=0; shift ;;
    --no-service) INSTALL_SERVICE=0; shift ;;
    --branch) SCRIPT_REF="${2:?--branch requires a git ref}"; shift 2 ;;
    --non-interactive|--yes|-y) NON_INTERACTIVE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (run with --help for usage)" ;;
  esac
done

# Validate port
if [[ ! "$PORT" =~ ^[0-9]+$ ]] || [[ "$PORT" -lt 1 || "$PORT" -gt 65535 ]]; then
  die "Invalid --port '$PORT' (expected 1-65535)"
fi

# Resolve default worker user
if [[ -z "$WORKER_USER" ]]; then
  if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
    WORKER_USER="$SUDO_USER"
  elif [[ "$(id -u)" -ne 0 ]]; then
    WORKER_USER="$(id -un)"
  else
    WORKER_USER="helix"
  fi
fi

if [[ ! "$WORKER_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  die "Invalid --user '$WORKER_USER'"
fi

# Resolve ACP list
declare -a ACP_LIST=()
parse_acps() {
  local raw="${ACPS,,}"
  raw="${raw// /}"
  case "$raw" in
    ""|"none")
      ACP_LIST=()
      ;;
    "all")
      ACP_LIST=(claude codex opencode omp gemini agy)
      ;;
    *)
      IFS=',' read -r -a ACP_LIST <<< "$raw"
      local item
      for item in "${ACP_LIST[@]}"; do
        case "$item" in
          claude|codex|opencode|omp|gemini|agy) ;;
          *) die "Unknown ACP '$item' in --acps (supported: claude, codex, opencode, omp, gemini, agy, all, none)" ;;
        esac
      done
      ;;
  esac
}
parse_acps

# Privilege helper
SUDO=""
if [[ "$(id -u)" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  elif [[ "$DRY_RUN" -eq 1 ]]; then
    SUDO="sudo"
  else
    die "Please run as root or install sudo."
  fi
fi

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '    [dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

run_root() {
  if [[ -n "$SUDO" ]]; then
    run_cmd "$SUDO" "$@"
  else
    run_cmd "$@"
  fi
}

run_as_user() {
  local cmd_str="$1"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '    [dry-run] (as %s) bash -lc %q\n' "$WORKER_USER" "$cmd_str"
    return 0
  fi
  if [[ "$(id -un)" == "$WORKER_USER" ]]; then
    bash -lc "$cmd_str"
  elif [[ "$(id -u)" -eq 0 ]]; then
    su - "$WORKER_USER" -s /bin/bash -c "$cmd_str"
  else
    sudo -u "$WORKER_USER" -H bash -lc "$cmd_str"
  fi
}

# Detect OS and architecture
OS_NAME="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64"; DEB_ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64"; DEB_ARCH="arm64" ;;
  *)
    if [[ "$DRY_RUN" -eq 1 ]]; then
      ARCH="$ARCH_RAW"; DEB_ARCH="$ARCH_RAW"
    else
      die "Unsupported CPU architecture: $ARCH_RAW (supported: x86_64, arm64)"
    fi
    ;;
esac

DISTRO_ID="unknown"
DISTRO_VERSION="unknown"
DISTRO_PRETTY="unknown"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  DISTRO_ID="${ID:-unknown}"
  DISTRO_VERSION="${VERSION_ID:-unknown}"
  DISTRO_PRETTY="${PRETTY_NAME:-$DISTRO_ID $DISTRO_VERSION}"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  [[ "$OS_NAME" == "Linux" ]] || die "This script targets Linux (detected: $OS_NAME)."
  case "$DISTRO_ID" in
    ubuntu|debian) ;;
    *)
      if [[ "${ID_LIKE:-}" != *debian* && "${ID_LIKE:-}" != *ubuntu* ]]; then
        die "Unsupported Linux distribution: ${DISTRO_PRETTY}. Supported: Ubuntu 22.04/24.04/26.04 and Debian 12+."
      fi
      ;;
  esac
fi

HAS_SYSTEMD=0
if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  HAS_SYSTEMD=1
fi

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

print_plan() {
  log "Helix Linux Worker Bootstrap Plan"
  info "Host OS:         ${DISTRO_PRETTY} (${OS_NAME} / ${ARCH_RAW})"
  info "Worker user:     ${WORKER_USER}"
  info "Helix server:    http://${HOST}:${PORT} (auto-update: $([[ "$AUTO_UPDATE" -eq 1 ]] && echo enabled || echo disabled))"
  info "Systemd service: $([[ "$INSTALL_SERVICE" -eq 1 && "$HAS_SYSTEMD" -eq 1 ]] && echo "yes (helix-server.service)" || echo "skipped (no systemd or --no-service)")"
  info "ACPs:            $([[ "${#ACP_LIST[@]}" -gt 0 ]] && printf '%s ' "${ACP_LIST[@]}" || echo "none")"
  info "Virtual desktop: $([[ "$WITH_DESKTOP" -eq 1 ]] && echo "yes (Xvnc/Xvfb + Openbox + noVNC + Chromium + helix-space)" || echo "no")"
  info "Rust toolchain:  $([[ "$WITH_RUST" -eq 1 ]] && echo "yes (rustup + sccache + cargo-nextest)" || echo "no")"
  info "Tailscale:       $([[ "$WITH_TAILSCALE" -eq 1 ]] && echo "yes" || echo "no")"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "Mode:            DRY RUN (no changes will be made)"
  fi
}

confirm_if_interactive() {
  if [[ "$NON_INTERACTIVE" -eq 1 || "$DRY_RUN" -eq 1 || ! -t 0 ]]; then
    return 0
  fi
  printf '\nProceed with Helix Linux Worker setup? [Y/n] '
  local reply=""
  read -r reply || true
  case "${reply:-y}" in
    y|Y|yes|YES) ;;
    *) echo "Aborted."; exit 0 ;;
  esac
}

ensure_worker_user() {
  log "Ensuring worker user '${WORKER_USER}'"
  if id -u "$WORKER_USER" >/dev/null 2>&1; then
    info "User '${WORKER_USER}' already exists."
  else
    run_root useradd -m -s /bin/bash -G sudo "$WORKER_USER"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      info "[dry-run] would configure passwordless sudo in /etc/sudoers.d/helix-worker-${WORKER_USER}"
    else
      printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$WORKER_USER" | ${SUDO:+$SUDO }tee "/etc/sudoers.d/helix-worker-${WORKER_USER}" >/dev/null
      run_root chmod 0440 "/etc/sudoers.d/helix-worker-${WORKER_USER}"
    fi
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    WORKER_HOME="/home/${WORKER_USER}"
  else
    WORKER_HOME="$(getent passwd "$WORKER_USER" | cut -d: -f6)"
    [[ -n "$WORKER_HOME" ]] || WORKER_HOME="/home/${WORKER_USER}"
  fi
  info "Worker home: ${WORKER_HOME}"

  run_as_user "mkdir -p \"\$HOME/.local/bin\" \"\$HOME/.local/share/helix-server\" \"\$HOME/.local/state/helix-space\" \"\$HOME/workspaces\""
}

install_base_packages() {
  log "Installing base developer toolchain"
  run_root env DEBIAN_FRONTEND=noninteractive apt-get update -y
  run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    wget \
    gnupg \
    lsb-release \
    apt-transport-https \
    software-properties-common \
    git \
    build-essential \
    pkg-config \
    libssl-dev \
    jq \
    ripgrep \
    tmux \
    unzip \
    zip \
    openssh-client \
    procps \
    python3 \
    python3-venv \
    python3-pip \
    sudo
}

install_gh_cli() {
  log "Installing GitHub CLI (gh)"
  if command -v gh >/dev/null 2>&1; then
    info "gh already installed: $(gh --version | head -n 1)"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would add GitHub CLI apt repo and install gh"
    return 0
  fi
  run_root mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | ${SUDO:+$SUDO }tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  run_root chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=${DEB_ARCH} signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | ${SUDO:+$SUDO }tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  run_root env DEBIAN_FRONTEND=noninteractive apt-get update -y
  run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y gh
}

install_node22() {
  log "Installing Node.js 22"
  if command -v node >/dev/null 2>&1; then
    local major
    major="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
    if [[ "$major" -ge 22 ]]; then
      info "Node.js $(node -v) already installed."
      return 0
    fi
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would add NodeSource Node 22 repo and install nodejs"
    return 0
  fi
  run_root mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | ${SUDO:+$SUDO }gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    | ${SUDO:+$SUDO }tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  run_root env DEBIAN_FRONTEND=noninteractive apt-get update -y
  run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
}

install_uv() {
  log "Installing Python uv"
  if command -v uv >/dev/null 2>&1 || [[ -x "${WORKER_HOME}/.local/bin/uv" ]]; then
    info "uv already installed."
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would install uv for ${WORKER_USER} and symlink to /usr/local/bin/uv"
    return 0
  fi
  run_as_user 'curl -LsSf https://astral.sh/uv/install.sh | sh'
  if [[ -x "${WORKER_HOME}/.local/bin/uv" ]]; then
    run_root ln -sf "${WORKER_HOME}/.local/bin/uv" /usr/local/bin/uv
  fi
  if [[ -x "${WORKER_HOME}/.local/bin/uvx" ]]; then
    run_root ln -sf "${WORKER_HOME}/.local/bin/uvx" /usr/local/bin/uvx
  fi
}

install_desktop_stack() {
  if [[ "$WITH_DESKTOP" -ne 1 ]]; then
    log "Skipping virtual desktop stack (--no-desktop)"
    return 0
  fi

  log "Installing virtual desktop stack (Xvnc, Xvfb, Openbox, noVNC, Chromium, helix-space)"
  run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    tigervnc-standalone-server \
    tigervnc-common \
    xvfb \
    openbox \
    xdotool \
    scrot \
    novnc \
    websockify \
    dbus-x11 \
    x11-utils \
    xfonts-base \
    fonts-dejavu-core \
    fonts-liberation \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libpango-1.0-0 \
    libcairo2

  # Ubuntu 24.04+/26.04 uses libasound2t64; older Ubuntu/Debian uses libasound2.
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would install libasound2t64 (or libasound2) and chromium (or playwright chromium)"
  else
    if apt-cache show libasound2t64 >/dev/null 2>&1; then
      run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libasound2t64 || true
    else
      run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libasound2 || true
    fi

    # Install Chromium if available as a non-snap deb package (Debian / some Ubuntu repos).
    # On Ubuntu where `chromium-browser` is a snap wrapper that fails in LXC/Docker,
    # fall back cleanly to installing Playwright's Chromium binary.
    if [[ "$DISTRO_ID" == "debian" ]] && apt-cache show chromium >/dev/null 2>&1; then
      run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends chromium || true
    else
      info "Installing Playwright Chromium browser for headless/virtual-display automation..."
      run_as_user 'npx -y playwright install chromium' || warn "Playwright Chromium install failed; you can run 'npx playwright install chromium' later."
    fi
  fi

  # Install helix-space helper to /usr/local/bin/helix-space
  log "Installing /usr/local/bin/helix-space"
  if [[ -n "$SCRIPT_DIR" && -f "${SCRIPT_DIR}/helix-space.sh" ]]; then
    run_root install -m 0755 "${SCRIPT_DIR}/helix-space.sh" /usr/local/bin/helix-space
  else
    local space_url="https://raw.githubusercontent.com/${REPO}/${SCRIPT_REF}/scripts/helix-space.sh"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      info "[dry-run] would download ${space_url} -> /usr/local/bin/helix-space"
    else
      TMP_DIR="${TMP_DIR:-$(mktemp -d)}"
      curl -fsSL "$space_url" -o "${TMP_DIR}/helix-space.sh"
      run_root install -m 0755 "${TMP_DIR}/helix-space.sh" /usr/local/bin/helix-space
    fi
  fi
}

install_bun() {
  log "Installing Bun (required for OMP)"
  if command -v bun >/dev/null 2>&1 || [[ -x "${WORKER_HOME}/.bun/bin/bun" ]]; then
    info "bun already installed."
  elif [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would install bun for ${WORKER_USER} via https://bun.sh/install and symlink to /usr/local/bin/bun"
    return 0
  else
    run_as_user 'curl -fsSL https://bun.sh/install | bash'
  fi
  if [[ "$DRY_RUN" -eq 0 ]]; then
    if [[ -x "${WORKER_HOME}/.bun/bin/bun" ]]; then
      run_root ln -sf "${WORKER_HOME}/.bun/bin/bun" /usr/local/bin/bun
    fi
    if [[ -x "${WORKER_HOME}/.bun/bin/bunx" ]]; then
      run_root ln -sf "${WORKER_HOME}/.bun/bin/bunx" /usr/local/bin/bunx
    fi
  fi
}

install_agy() {
  log "Installing Antigravity CLI (agy)"
  if command -v agy >/dev/null 2>&1 || [[ -x "${WORKER_HOME}/.local/bin/agy" ]]; then
    info "agy already installed."
    if [[ "$DRY_RUN" -eq 0 && -x "${WORKER_HOME}/.local/bin/agy" && ! -e /usr/local/bin/agy ]]; then
      run_root ln -sf "${WORKER_HOME}/.local/bin/agy" /usr/local/bin/agy
    fi
    return 0
  fi
  if [[ "$ARCH" != "x64" && "$ARCH" != "arm64" ]]; then
    warn "Antigravity CLI (agy) only supports Linux x86_64 and arm64 (detected: ${ARCH_RAW}); skipping agy install."
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would install Antigravity CLI (agy) for ${WORKER_USER} via https://antigravity.google/cli/install.sh and symlink to /usr/local/bin/agy"
    return 0
  fi
  if run_as_user 'curl -fsSL https://antigravity.google/cli/install.sh | bash'; then
    if [[ -x "${WORKER_HOME}/.local/bin/agy" ]]; then
      run_root ln -sf "${WORKER_HOME}/.local/bin/agy" /usr/local/bin/agy
    fi
  else
    warn "Antigravity CLI (agy) installation failed (requires 64-bit glibc Linux x86_64/arm64); continuing without agy. Retry manually with: curl -fsSL https://antigravity.google/cli/install.sh | bash"
  fi
}

install_acps() {
  if [[ "${#ACP_LIST[@]}" -eq 0 ]]; then
    log "Skipping ACP agent installation (--acps none)"
    return 0
  fi

  log "Installing requested ACP coding agents: ${ACP_LIST[*]}"
  local -a npm_pkgs=()
  local want_omp=0
  local want_agy=0
  local acp
  for acp in "${ACP_LIST[@]}"; do
    case "$acp" in
      claude)
        npm_pkgs+=(@anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp)
        ;;
      codex)
        npm_pkgs+=(@openai/codex @agentclientprotocol/codex-acp)
        ;;
      gemini)
        npm_pkgs+=(@google/gemini-cli)
        ;;
      opencode)
        npm_pkgs+=(opencode-ai)
        ;;
      omp)
        want_omp=1
        ;;
      agy)
        want_agy=1
        ;;
    esac
  done

  if [[ "${#npm_pkgs[@]}" -gt 0 ]]; then
    run_root npm install -g "${npm_pkgs[@]}"
  fi

  if [[ "$want_omp" -eq 1 ]]; then
    install_bun
    log "Installing Oh My Pi (omp) via Bun"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      info "[dry-run] would run 'bun install -g @oh-my-pi/pi-coding-agent' as ${WORKER_USER} and symlink /usr/local/bin/omp"
    else
      run_as_user 'export PATH="$HOME/.bun/bin:$PATH"; bun install -g @oh-my-pi/pi-coding-agent'
      if [[ -x "${WORKER_HOME}/.bun/bin/omp" ]]; then
        run_root ln -sf "${WORKER_HOME}/.bun/bin/omp" /usr/local/bin/omp
      fi
    fi
  fi

  if [[ "$want_agy" -eq 1 ]]; then
    install_agy
  fi
}

install_rust_toolchain() {
  if [[ "$WITH_RUST" -ne 1 ]]; then
    return 0
  fi

  log "Installing Rust stable toolchain + sccache + cargo-nextest for '${WORKER_USER}'"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would install rustup (stable), sccache, cargo-nextest, and configure ~/.cargo/config.toml"
    return 0
  fi

  run_as_user '
    if ! command -v rustup >/dev/null 2>&1 && [[ ! -x "$HOME/.cargo/bin/rustup" ]]; then
      curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
    fi
    export PATH="$HOME/.cargo/bin:$PATH"
    if ! command -v sccache >/dev/null 2>&1; then
      cargo install sccache --locked
    fi
    if ! command -v cargo-nextest >/dev/null 2>&1; then
      cargo install cargo-nextest --locked
    fi
    mkdir -p "$HOME/.cargo"
    if [[ ! -f "$HOME/.cargo/config.toml" ]] || ! grep -q "rustc-wrapper" "$HOME/.cargo/config.toml"; then
      cat >> "$HOME/.cargo/config.toml" <<'"'"'TOML'"'"'

[build]
rustc-wrapper = "sccache"
TOML
    fi
  '
}

install_tailscale() {
  if [[ "$WITH_TAILSCALE" -ne 1 ]]; then
    return 0
  fi

  log "Installing Tailscale"
  if command -v tailscale >/dev/null 2>&1; then
    info "Tailscale already installed: $(tailscale version | head -n 1)"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would run https://tailscale.com/install.sh"
    return 0
  fi
  curl -fsSL https://tailscale.com/install.sh | ${SUDO:+$SUDO }sh
}

install_helix_server() {
  log "Installing helix-server (${ARCH})"
  local platform="linux-${ARCH}"
  local archive_url="https://github.com/${REPO}/releases/latest/download/helix-server-${platform}.tar.gz"
  local install_root="/opt/helix-server"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would download ${archive_url}"
    info "[dry-run] would extract helix-server + dist/ to ${install_root} and symlink /usr/local/bin/helix-server"
    return 0
  fi

  TMP_DIR="${TMP_DIR:-$(mktemp -d)}"
  local archive_path="${TMP_DIR}/helix-server-${platform}.tar.gz"

  if curl -fL --progress-bar "$archive_url" -o "$archive_path"; then
    tar -xzf "$archive_path" -C "$TMP_DIR"
    local extracted_dir
    extracted_dir="$(find "$TMP_DIR" -maxdepth 2 -type f -name 'helix-server' -exec dirname {} \; | head -n 1)"
    [[ -n "$extracted_dir" ]] || die "Could not find helix-server binary inside downloaded archive."

    run_root mkdir -p "$install_root"
    run_root install -m 0755 "${extracted_dir}/helix-server" "${install_root}/helix-server"
    if [[ -d "${extracted_dir}/dist" ]]; then
      run_root rm -rf "${install_root}/dist"
      run_root cp -r "${extracted_dir}/dist" "${install_root}/dist"
    fi
    run_root chown -R "${WORKER_USER}:${WORKER_USER}" "$install_root"
    run_root ln -sf "${install_root}/helix-server" /usr/local/bin/helix-server
    info "Installed helix-server to ${install_root}/helix-server"
  else
    if [[ "$ARCH" == "arm64" ]]; then
      warn "Prebuilt helix-server-linux-arm64.tar.gz is not published yet on GitHub Releases."
      warn "Building helix-server from source on arm64 (this may take several minutes)..."
      WITH_RUST=1
      install_rust_toolchain
      run_as_user "
        export PATH=\"\$HOME/.cargo/bin:\$PATH\"
        SRC_DIR=\"${TMP_DIR}/helix-src\"
        git clone --depth 1 \"https://github.com/${REPO}.git\" \"\$SRC_DIR\"
        cd \"\$SRC_DIR\"
        if command -v pnpm >/dev/null 2>&1; then
          pnpm install --frozen-lockfile && pnpm run build
        else
          npx --yes pnpm@10.34.10 install --frozen-lockfile && npx --yes pnpm@10.34.10 run build
        fi
        cargo build --release -p helix-server --bin helix-server
      "
      run_root mkdir -p "$install_root"
      run_root install -m 0755 "${TMP_DIR}/helix-src/target/release/helix-server" "${install_root}/helix-server"
      run_root rm -rf "${install_root}/dist"
      run_root cp -r "${TMP_DIR}/helix-src/dist" "${install_root}/dist"
      run_root chown -R "${WORKER_USER}:${WORKER_USER}" "$install_root"
      run_root ln -sf "${install_root}/helix-server" /usr/local/bin/helix-server
      info "Built and installed arm64 helix-server to ${install_root}/helix-server"
    else
      die "Failed to download helix-server from ${archive_url}"
    fi
  fi
}

configure_systemd_service() {
  if [[ "$INSTALL_SERVICE" -ne 1 ]]; then
    log "Skipping systemd service installation (--no-service)"
    return 0
  fi

  if [[ "$HAS_SYSTEMD" -ne 1 ]]; then
    log "Skipping systemd service installation (systemd is not PID 1 — container environment detected)"
    return 0
  fi

  log "Configuring and starting helix-server.service (systemd)"
  local -a svc_args=(
    service install
    --system
    --user "$WORKER_USER"
    --host "$HOST"
    --port "$PORT"
    --static-dir /opt/helix-server/dist
  )
  if [[ "$AUTO_UPDATE" -eq 1 ]]; then
    svc_args+=(--auto-update)
  fi

  run_root /opt/helix-server/helix-server "${svc_args[@]}"

  # Add a drop-in so helix-server always sees /usr/local/bin, ~/.local/bin, ~/.bun/bin, and ~/.cargo/bin
  local dropin_dir="/etc/systemd/system/helix-server.service.d"
  local dropin_file="${dropin_dir}/10-worker-env.conf"
  local worker_path="${WORKER_HOME}/.local/bin:${WORKER_HOME}/.bun/bin:${WORKER_HOME}/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] would write ${dropin_file} with PATH=${worker_path} and reload systemd"
  else
    run_root mkdir -p "$dropin_dir"
    cat <<EOF | ${SUDO:+$SUDO }tee "$dropin_file" >/dev/null
[Service]
Environment="PATH=${worker_path}"
EOF
    run_root systemctl daemon-reload
    run_root systemctl restart helix-server.service
  fi
}

detect_primary_ip() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  printf '%s' "${ip:-127.0.0.1}"
}

print_next_steps() {
  local ip
  ip="$(detect_primary_ip)"
  local worker_url="http://${ip}:${PORT}"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Dry run complete — no changes were made."
    return 0
  fi

  # Wait briefly for helix-server to become healthy and print live pairing code
  if [[ "$INSTALL_SERVICE" -eq 1 && "$HAS_SYSTEMD" -eq 1 ]]; then
    local i
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
      if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
        echo ""
        run_as_user "helix-server pair --url '${worker_url}'" || true
        break
      fi
      sleep 0.5
    done
  fi

  cat <<EOF

====================================================================
  Helix Linux Worker Ready!
====================================================================
  Worker URL:      ${worker_url}
  Worker User:     ${WORKER_USER}
  Helix Binary:    /usr/local/bin/helix-server
  Virtual Display: $([[ "$WITH_DESKTOP" -eq 1 ]] && echo "/usr/local/bin/helix-space" || echo "disabled (--no-desktop)")

Next Steps:
  1. Pair your Helix Desktop app, browser, or phone anytime:
       sudo -u ${WORKER_USER} -H helix-server pair --url ${worker_url}

  2. Check service status & logs:
       helix-server service status
       helix-server service logs

  3. Authenticate your installed ACP agents (as ${WORKER_USER}):
       claude auth login             # Claude Code
       codex login --device-auth     # Codex
       gemini                        # Gemini CLI
       agy                           # Antigravity CLI (Google OAuth)
       opencode                      # OpenCode
       omp                           # Oh My Pi (OMP)
       gh auth login                 # GitHub CLI
EOF

  if [[ "$WITH_DESKTOP" -eq 1 ]]; then
    cat <<'EOF'

  4. Test per-session virtual displays (isolated X11 + Openbox + noVNC):
       helix-space create demo --resolution 1440x900
       helix-space list
       helix-space exec demo -- xdotool getdisplaygeometry
       helix-space destroy demo
EOF
  fi

  if [[ "$WITH_TAILSCALE" -eq 1 ]]; then
    cat <<EOF

  5. Optional — expose private HTTPS over Tailscale:
       sudo tailscale up
       sudo tailscale serve --bg http://127.0.0.1:${PORT}
EOF
  fi

  if [[ "$HAS_SYSTEMD" -ne 1 ]]; then
    cat <<EOF

  Note (No systemd detected):
       Start helix-server manually:
       helix-server --host ${HOST} --port ${PORT} --static-dir /opt/helix-server/dist
EOF
  fi

  echo "===================================================================="
}

main() {
  print_plan
  confirm_if_interactive
  ensure_worker_user
  install_base_packages
  install_gh_cli
  install_node22
  install_uv
  install_desktop_stack
  install_acps
  install_rust_toolchain
  install_tailscale
  install_helix_server
  configure_systemd_service
  print_next_steps
}

main "$@"
