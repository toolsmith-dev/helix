# syntax=docker/dockerfile:1
#
# Full-featured Helix Linux Remote Worker image (Ubuntu 24.04) with:
#   - Base dev toolchain (git, build-essential, jq, ripgrep, tmux, gh, Node 22, Python 3 + uv)
#   - Configurable preinstalled ACP coding agents (HELIX_WORKER_ACPS)
#   - Per-session isolated virtual displays (Xvnc/Xvfb + Openbox + noVNC + Chromium + helix-space)
#   - Standalone helix-server + built web UI
#
# Build from repository root:
#   docker build -f docker/helix-worker/Dockerfile -t helix-linux-worker:latest .
#
# Build with custom ACPs and Rust toolchain:
#   docker build -f docker/helix-worker/Dockerfile \
#     --build-arg HELIX_WORKER_ACPS="claude,codex,gemini" \
#     --build-arg HELIX_WORKER_WITH_RUST=1 \
#     -t helix-linux-worker:latest .

FROM ubuntu:24.04

ARG HELIX_WORKER_ACPS="claude,codex,opencode,omp,gemini,agy"
ARG HELIX_WORKER_WITH_DESKTOP=1
ARG HELIX_WORKER_WITH_RUST=0
ARG HELIX_WORKER_USER="helix"

ENV DEBIAN_FRONTEND=noninteractive \
    HELIX_HOST=0.0.0.0 \
    HELIX_PORT=7878 \
    HELIX_DB=/data/helix-server.db \
    HELIX_STATIC_DIR=/opt/helix-server/dist \
    HELIX_WORKER_ACPS="${HELIX_WORKER_ACPS}" \
    HELIX_WORKER_USER="${HELIX_WORKER_USER}" \
    PATH="/home/${HELIX_WORKER_USER}/.local/bin:/home/${HELIX_WORKER_USER}/.bun/bin:/home/${HELIX_WORKER_USER}/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Copy bootstrap scripts from the repository root
COPY scripts/helix-worker-setup.sh /tmp/helix-bootstrap/helix-worker-setup.sh
COPY scripts/helix-space.sh /tmp/helix-bootstrap/helix-space.sh
COPY docker/helix-worker/entrypoint.sh /usr/local/bin/helix-worker-entrypoint

RUN chmod +x /tmp/helix-bootstrap/helix-worker-setup.sh \
             /tmp/helix-bootstrap/helix-space.sh \
             /usr/local/bin/helix-worker-entrypoint \
    && DESKTOP_FLAG="--with-desktop" \
    && if [ "${HELIX_WORKER_WITH_DESKTOP}" = "0" ]; then DESKTOP_FLAG="--no-desktop"; fi \
    && RUST_FLAG="" \
    && if [ "${HELIX_WORKER_WITH_RUST}" = "1" ]; then RUST_FLAG="--with-rust"; fi \
    && /tmp/helix-bootstrap/helix-worker-setup.sh \
         --acps "${HELIX_WORKER_ACPS}" \
         ${DESKTOP_FLAG} \
         ${RUST_FLAG} \
         --user "${HELIX_WORKER_USER}" \
         --port "${HELIX_PORT}" \
         --no-service \
         --yes \
    && mkdir -p /workspace /data "/home/${HELIX_WORKER_USER}/.config" \
    && chown -R "${HELIX_WORKER_USER}:${HELIX_WORKER_USER}" /workspace /data "/home/${HELIX_WORKER_USER}" \
    && git config --system user.name "Helix Worker" \
    && git config --system user.email "helix-worker@local" \
    && git config --system --add safe.directory '*' \
    && rm -rf /tmp/helix-bootstrap /var/lib/apt/lists/*

WORKDIR /workspace

# 7878: helix-server HTTP/WS + PWA
# 6080-6089: helix-space noVNC web viewers for up to 10 concurrent virtual displays
EXPOSE 7878 6080-6089

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 \
    CMD curl -fsS "http://127.0.0.1:${HELIX_PORT}/api/health" || exit 1

ENTRYPOINT ["/usr/local/bin/helix-worker-entrypoint"]
