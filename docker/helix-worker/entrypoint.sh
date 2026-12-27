#!/usr/bin/env bash
set -euo pipefail

WORKER_USER="${HELIX_WORKER_USER:-helix}"
WORKER_HOME="$(getent passwd "$WORKER_USER" | cut -d: -f6 || echo "/home/${WORKER_USER}")"
HELIX_HOST="${HELIX_HOST:-0.0.0.0}"
HELIX_PORT="${HELIX_PORT:-7878}"
HELIX_DB="${HELIX_DB:-/data/helix-server.db}"
HELIX_STATIC_DIR="${HELIX_STATIC_DIR:-/opt/helix-server/dist}"

# Ensure mounted volumes are writable by the non-root worker user.
if [[ "$(id -u)" -eq 0 ]]; then
  mkdir -p /workspace /data "${WORKER_HOME}/.config" "${WORKER_HOME}/.local/share/helix-server" "${WORKER_HOME}/.local/state/helix-space"
  chown -R "${WORKER_USER}:${WORKER_USER}" /workspace /data "${WORKER_HOME}/.config" "${WORKER_HOME}/.local" 2>/dev/null || true

  # Re-exec this entrypoint as the non-root worker user.
  if [[ "$#" -gt 0 ]]; then
    exec su -s /bin/bash "$WORKER_USER" -c 'exec /usr/local/bin/helix-worker-entrypoint "$@"' -- _ "$@"
  else
    exec su -s /bin/bash "$WORKER_USER" -c 'exec /usr/local/bin/helix-worker-entrypoint'
  fi
fi

export HOME="$WORKER_HOME"
export PATH="${WORKER_HOME}/.local/bin:${WORKER_HOME}/.bun/bin:${WORKER_HOME}/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Optional: spin up a default virtual display on container start.
if [[ "${HELIX_AUTO_SPACE:-0}" == "1" ]] && command -v helix-space >/dev/null 2>&1; then
  echo "[helix-worker] Creating default virtual display 'default'..."
  helix-space create default --resolution "${HELIX_SPACE_RESOLUTION:-1440x900}" || true
fi

if [[ "$#" -gt 0 ]]; then
  exec "$@"
fi

ARGS=(
  --host "$HELIX_HOST"
  --port "$HELIX_PORT"
  --db "$HELIX_DB"
)
if [[ -d "$HELIX_STATIC_DIR" ]]; then
  ARGS+=(--static-dir "$HELIX_STATIC_DIR")
fi
if [[ "${HELIX_AUTO_UPDATE:-0}" == "1" || "${HELIX_AUTO_UPDATE:-}" == "true" ]]; then
  ARGS+=(--auto-update)
fi

exec helix-server "${ARGS[@]}"
