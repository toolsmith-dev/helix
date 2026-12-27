#!/usr/bin/env bash
# helix-space — Per-session isolated virtual X11/VNC/noVNC displays for Helix Workers.
#
# Each session gets its own private X display (:11, :12, ...), window manager (Openbox),
# pointer, keyboard, and optional noVNC web viewer so parallel AI agents can drive
# browsers, Playwright, and GUI apps without fighting over focus or cursor state.
#
# Installed to /usr/local/bin/helix-space by scripts/helix-worker-setup.sh.

set -euo pipefail

VERSION="0.1.0"
STATE_DIR="${HELIX_SPACE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/helix-space}"
MIN_DISPLAY="${HELIX_SPACE_MIN_DISPLAY:-11}"
MAX_DISPLAY="${HELIX_SPACE_MAX_DISPLAY:-99}"
NOVNC_PORT_BASE="${HELIX_SPACE_NOVNC_PORT_BASE:-6080}"
DEFAULT_RESOLUTION="${HELIX_SPACE_RESOLUTION:-1440x900}"
DEFAULT_DEPTH="${HELIX_SPACE_DEPTH:-24}"
DEFAULT_IDLE_MINUTES="${HELIX_SPACE_IDLE_MINUTES:-30}"

die() {
  echo "helix-space: error: $*" >&2
  exit 1
}

warn() {
  echo "helix-space: warning: $*" >&2
}

usage() {
  cat <<'EOF'
helix-space — Per-session isolated virtual displays (Xvnc/Xvfb + Openbox + noVNC)

Usage:
  helix-space create <session-id> [OPTIONS]
  helix-space list [--json]
  helix-space exec <session-id> [--] <command...>
  helix-space destroy <session-id>
  helix-space gc [--idle-minutes <N>] [--dry-run]
  helix-space --help | --version

Commands:
  create <session-id>   Allocate an isolated X display (:11, :12, ...), start
                        Xvnc (or Xvfb fallback) + Openbox + noVNC/websockify,
                        and print JSON metadata to stdout. Idempotent if the
                        session's display is already live.
  list                  List active virtual displays (prunes dead PIDs).
  exec <session-id>     Run a command inside the session's isolated DISPLAY.
  destroy <session-id>  Stop the session's display, WM, noVNC proxy, and apps.
  gc                    Prune dead spaces and destroy spaces idle longer than
                        --idle-minutes (default: 30).

Create Options:
  --resolution <WxH>    Virtual screen resolution (default: 1440x900)
  --depth <BITS>        Color depth (default: 24)
  --no-novnc            Do not start a websockify/noVNC HTTP proxy
  --host <HOST>         Hostname/IP used in printed novncUrl (auto-detected)
  --bind <ADDR>         noVNC listen address (default: 0.0.0.0)
  --vnc-bind <ADDR>     Xvnc listen mode: localhost (default) or all

Environment:
  HELIX_SPACE_STATE_DIR        State directory (default: ~/.local/state/helix-space)
  HELIX_SPACE_RESOLUTION       Default resolution (default: 1440x900)
  HELIX_SPACE_NOVNC_PORT_BASE  Base port for noVNC (default: 6080 -> :11)

Examples:
  helix-space create task-42 --resolution 1440x900
  helix-space exec task-42 -- chromium --no-sandbox https://example.com
  helix-space exec task-42 -- xdotool getdisplaygeometry
  helix-space list
  helix-space destroy task-42
  helix-space gc --idle-minutes 30
EOF
}

validate_session_id() {
  local sid="$1"
  if [[ -z "$sid" ]] || [[ ! "$sid" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; then
    die "invalid session-id '$sid' (use 1-64 chars of A-Z, a-z, 0-9, '.', '_', '-')"
  fi
}

ensure_state_dir() {
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true
}

state_file_for() {
  printf '%s/%s.json' "$STATE_DIR" "$1"
}

log_dir_for() {
  printf '%s/logs/%s' "$STATE_DIR" "$1"
}

pid_alive() {
  local pid="${1:-}"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] && kill -0 "$pid" 2>/dev/null
}

now_epoch() {
  date +%s
}

now_iso() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

detect_host_ip() {
  if [[ -n "${HELIX_SPACE_PUBLIC_HOST:-}" ]]; then
    printf '%s' "$HELIX_SPACE_PUBLIC_HOST"
    return
  fi
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [[ -z "$ip" ]] && command -v ip >/dev/null 2>&1; then
    ip="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || true)"
  fi
  printf '%s' "${ip:-127.0.0.1}"
}

detect_novnc_web_dir() {
  local candidate
  for candidate in \
    "${HELIX_SPACE_NOVNC_WEB_DIR:-}" \
    /usr/share/novnc \
    /usr/share/novnc/utils/.. \
    /usr/local/share/novnc; do
    if [[ -n "$candidate" && -d "$candidate" && ( -f "$candidate/vnc.html" || -f "$candidate/vnc_lite.html" ) ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -H -ltn "sport = :${port}" 2>/dev/null | grep -q . && return 0
    return 1
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$port" <<'PY'
import socket, sys
port = int(sys.argv[1])
for host in ("127.0.0.1", "0.0.0.0"):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
        except OSError:
            sys.exit(0)
sys.exit(1)
PY
    return $?
  fi
  return 1
}

# Read a field from a JSON file safely using jq or python3.
json_get() {
  local file="$1"
  local key="$2"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg k "$key" '.[$k] // empty' "$file" 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$key" <<'PY'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        val = json.load(f).get(sys.argv[2])
    if val is not None:
        print(val)
except Exception:
    pass
PY
  else
    die "either jq or python3 is required"
  fi
}

# Print the public summary JSON for a state file.
print_space_json() {
  local file="$1"
  if command -v jq >/dev/null 2>&1; then
    jq '{sessionId, display, resolution, backend, vncPort, novncPort, novncUrl}' "$file"
  else
    python3 - "$file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
out = {k: d.get(k) for k in ("sessionId", "display", "resolution", "backend", "vncPort", "novncPort", "novncUrl")}
print(json.dumps(out, indent=2))
PY
  fi
}

write_state_json() {
  local file="$1"
  local sid="$2"
  local disp="$3"
  local disp_num="$4"
  local res="$5"
  local backend="$6"
  local vnc_port="$7"
  local novnc_port="$8"
  local novnc_url="$9"
  local x_pid="${10}"
  local wm_pid="${11}"
  local novnc_pid="${12}"
  local created_at="${13}"
  local last_used_epoch="${14}"
  local log_dir="${15}"

  local tmp="${file}.tmp.$$"
  if command -v jq >/dev/null 2>&1; then
    jq -n \
      --arg sessionId "$sid" \
      --arg display "$disp" \
      --argjson displayNum "$disp_num" \
      --arg resolution "$res" \
      --arg backend "$backend" \
      --arg vncPortStr "$vnc_port" \
      --arg novncPortStr "$novnc_port" \
      --arg novncUrlStr "$novnc_url" \
      --argjson xPid "$x_pid" \
      --arg wmPidStr "$wm_pid" \
      --arg novncPidStr "$novnc_pid" \
      --arg createdAt "$created_at" \
      --argjson lastUsedEpoch "$last_used_epoch" \
      --arg logDir "$log_dir" \
      '{
        sessionId: $sessionId,
        display: $display,
        displayNum: $displayNum,
        resolution: $resolution,
        backend: $backend,
        vncPort: (if $vncPortStr == "" then null else ($vncPortStr | tonumber) end),
        novncPort: (if $novncPortStr == "" then null else ($novncPortStr | tonumber) end),
        novncUrl: (if $novncUrlStr == "" then null else $novncUrlStr end),
        xPid: $xPid,
        wmPid: (if $wmPidStr == "" then null else ($wmPidStr | tonumber) end),
        novncPid: (if $novncPidStr == "" then null else ($novncPidStr | tonumber) end),
        createdAt: $createdAt,
        lastUsedEpoch: $lastUsedEpoch,
        logDir: $logDir
      }' > "$tmp"
  else
    python3 - "$tmp" "$sid" "$disp" "$disp_num" "$res" "$backend" \
      "$vnc_port" "$novnc_port" "$novnc_url" "$x_pid" "$wm_pid" \
      "$novnc_pid" "$created_at" "$last_used_epoch" "$log_dir" <<'PY'
import json, sys
_, out_path, sid, disp, disp_num, res, backend, vnc_p, novnc_p, novnc_u, x_p, wm_p, nv_p, created, last_ep, log_d = sys.argv
def opt_int(v): return int(v) if v else None
def opt_str(v): return v if v else None
data = {
    "sessionId": sid,
    "display": disp,
    "displayNum": int(disp_num),
    "resolution": res,
    "backend": backend,
    "vncPort": opt_int(vnc_p),
    "novncPort": opt_int(novnc_p),
    "novncUrl": opt_str(novnc_u),
    "xPid": int(x_p),
    "wmPid": opt_int(wm_p),
    "novncPid": opt_int(nv_p),
    "createdAt": created,
    "lastUsedEpoch": int(last_ep),
    "logDir": log_d,
}
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY
  fi
  mv -f "$tmp" "$file"
}

touch_last_used() {
  local file="$1"
  local now
  now="$(now_epoch)"
  local tmp="${file}.tmp.$$"
  if command -v jq >/dev/null 2>&1; then
    jq --argjson ts "$now" '.lastUsedEpoch = $ts' "$file" > "$tmp" && mv -f "$tmp" "$file"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$tmp" "$now" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
d["lastUsedEpoch"] = int(sys.argv[3])
with open(sys.argv[2], "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
PY
    mv -f "$tmp" "$file"
  fi
}

terminate_pid() {
  local pid="${1:-}"
  if ! pid_alive "$pid"; then
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pid_alive "$pid" || return 0
    sleep 0.1
  done
  kill -KILL "$pid" 2>/dev/null || true
}

# Stop any processes owned by current user whose environment has DISPLAY=<disp>.
sweep_display_apps() {
  local disp="$1"
  local my_uid
  my_uid="$(id -u)"
  local pid env_file
  for env_file in /proc/[0-9]*/environ; do
    [[ -r "$env_file" ]] || continue
    pid="${env_file#/proc/}"
    pid="${pid%/environ}"
    [[ "$pid" == "$$" ]] && continue
    local owner=""
    owner="$(stat -c '%u' "/proc/$pid" 2>/dev/null || true)"
    [[ "$owner" == "$my_uid" ]] || continue
    if tr '\0' '\n' < "$env_file" 2>/dev/null | grep -qxE "DISPLAY=${disp}(\.0)?"; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
}

cleanup_space_file() {
  local file="$1"
  local disp x_pid wm_pid novnc_pid disp_num log_dir
  disp="$(json_get "$file" display)"
  disp_num="$(json_get "$file" displayNum)"
  x_pid="$(json_get "$file" xPid)"
  wm_pid="$(json_get "$file" wmPid)"
  novnc_pid="$(json_get "$file" novncPid)"
  log_dir="$(json_get "$file" logDir)"

  if [[ -n "$disp" ]]; then
    sweep_display_apps "$disp"
  fi
  terminate_pid "$novnc_pid"
  terminate_pid "$wm_pid"
  terminate_pid "$x_pid"

  if [[ -n "$disp_num" && -e "/tmp/.X11-unix/X${disp_num}" ]] && ! pid_alive "$x_pid"; then
    rm -f "/tmp/.X11-unix/X${disp_num}" "/tmp/.X${disp_num}-lock" 2>/dev/null || true
  fi
  if [[ -n "$log_dir" && -d "$log_dir" ]]; then
    rm -rf "$log_dir" 2>/dev/null || true
  fi
  rm -f "$file"
}

prune_dead_spaces() {
  ensure_state_dir
  local file x_pid
  shopt -s nullglob
  for file in "$STATE_DIR"/*.json; do
    x_pid="$(json_get "$file" xPid)"
    if ! pid_alive "$x_pid"; then
      cleanup_space_file "$file"
    fi
  done
  shopt -u nullglob
}

display_is_allocated() {
  local num="$1"
  local file dnum
  shopt -s nullglob
  for file in "$STATE_DIR"/*.json; do
    dnum="$(json_get "$file" displayNum)"
    if [[ "$dnum" == "$num" ]]; then
      shopt -u nullglob
      return 0
    fi
  done
  shopt -u nullglob
  return 1
}

allocate_display_num() {
  local want_novnc="$1"
  local num vnc_port novnc_port
  for ((num = MIN_DISPLAY; num <= MAX_DISPLAY; num++)); do
    [[ -S "/tmp/.X11-unix/X${num}" || -e "/tmp/.X${num}-lock" ]] && continue
    display_is_allocated "$num" && continue
    vnc_port=$((5900 + num))
    port_in_use "$vnc_port" && continue
    if [[ "$want_novnc" -eq 1 ]]; then
      novnc_port=$((NOVNC_PORT_BASE + num - MIN_DISPLAY))
      port_in_use "$novnc_port" && continue
    fi
    printf '%s' "$num"
    return 0
  done
  die "no free virtual displays available in range :${MIN_DISPLAY}..:${MAX_DISPLAY}"
}

# Sanitize Wayland / host-X11 environment variables so GTK, Qt, Electron,
# Chromium, Firefox, SDL, and Clutter apps connect strictly to the isolated
# virtual X11 display rather than leaking to a host Wayland compositor.
apply_x11_isolation_env() {
  local disp="$1"
  local sid="${2:-}"
  unset WAYLAND_DISPLAY WAYLAND_SOCKET
  if [[ -n "${HELIX_SPACE_XAUTHORITY:-}" ]]; then
    export XAUTHORITY="$HELIX_SPACE_XAUTHORITY"
  else
    unset XAUTHORITY
  fi
  export DISPLAY="$disp"
  export XDG_SESSION_TYPE="x11"
  export GDK_BACKEND="x11"
  export QT_QPA_PLATFORM="xcb"
  export SDL_VIDEODRIVER="x11"
  export ELECTRON_OZONE_PLATFORM_HINT="x11"
  export MOZ_ENABLE_WAYLAND="0"
  export CLUTTER_BACKEND="x11"
  export HELIX_SPACE_DISPLAY="$disp"
  if [[ -n "$sid" ]]; then
    export HELIX_SPACE_SESSION="$sid"
  fi
}

cmd_create() {
  local sid=""
  local resolution="$DEFAULT_RESOLUTION"
  local depth="$DEFAULT_DEPTH"
  local enable_novnc=1
  local public_host=""
  local novnc_bind="0.0.0.0"
  local vnc_bind="localhost"

  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --resolution) resolution="${2:?--resolution requires WxH}"; shift 2 ;;
      --depth) depth="${2:?--depth requires bits}"; shift 2 ;;
      --no-novnc) enable_novnc=0; shift ;;
      --host) public_host="${2:?--host requires hostname or IP}"; shift 2 ;;
      --bind) novnc_bind="${2:?--bind requires address}"; shift 2 ;;
      --vnc-bind) vnc_bind="${2:?--vnc-bind requires localhost or all}"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      -*) die "unknown option for create: $1" ;;
      *)
        if [[ -z "$sid" ]]; then
          sid="$1"; shift
        else
          die "unexpected argument: $1"
        fi
        ;;
    esac
  done

  [[ -n "$sid" ]] || die "create requires <session-id>"
  validate_session_id "$sid"
  [[ "$resolution" =~ ^[0-9]+x[0-9]+$ ]] || die "invalid resolution '$resolution' (expected WxH, e.g. 1440x900)"
  [[ "$depth" =~ ^(16|24|32)$ ]] || die "invalid depth '$depth' (expected 16, 24, or 32)"

  prune_dead_spaces

  local sfile
  sfile="$(state_file_for "$sid")"
  if [[ -f "$sfile" ]]; then
    local existing_xpid
    existing_xpid="$(json_get "$sfile" xPid)"
    if pid_alive "$existing_xpid"; then
      touch_last_used "$sfile"
      print_space_json "$sfile"
      return 0
    fi
    cleanup_space_file "$sfile"
  fi

  local backend=""
  if command -v Xvnc >/dev/null 2>&1; then
    backend="xvnc"
  elif command -v Xvfb >/dev/null 2>&1; then
    backend="xvfb"
    enable_novnc=0
  else
    die "neither Xvnc (tigervnc-standalone-server) nor Xvfb is installed"
  fi

  local novnc_web_dir=""
  if [[ "$enable_novnc" -eq 1 ]]; then
    if command -v websockify >/dev/null 2>&1 && novnc_web_dir="$(detect_novnc_web_dir)"; then
      :
    else
      enable_novnc=0
    fi
  fi

  local disp_num disp vnc_port="" novnc_port="" novnc_url=""
  disp_num="$(allocate_display_num "$enable_novnc")"
  disp=":${disp_num}"

  local log_dir
  log_dir="$(log_dir_for "$sid")"
  mkdir -p "$log_dir"

  local x_pid=""
  if [[ "$backend" == "xvnc" ]]; then
    vnc_port=$((5900 + disp_num))
    local xvnc_args=(
      "$disp"
      -geometry "$resolution"
      -depth "$depth"
      -rfbport "$vnc_port"
      -AlwaysShared
      -AcceptSetDesktopSize=0
      -desktop "helix-space ${sid}"
    )
    if [[ "$vnc_bind" == "localhost" ]]; then
      xvnc_args+=(-localhost yes)
    else
      xvnc_args+=(-localhost no)
    fi
    local vnc_passwd_file="${HELIX_SPACE_VNCPASSWD:-$HOME/.config/helix-space/vncpasswd}"
    if [[ -f "$vnc_passwd_file" ]]; then
      xvnc_args+=(-SecurityTypes VncAuth -PasswordFile "$vnc_passwd_file")
    else
      xvnc_args+=(-SecurityTypes None)
    fi

    Xvnc "${xvnc_args[@]}" >"$log_dir/xvnc.log" 2>&1 &
    x_pid=$!
  else
    Xvfb "$disp" -screen 0 "${resolution}x${depth}" -nolisten tcp -ac >"$log_dir/xvfb.log" 2>&1 &
    x_pid=$!
  fi

  # Wait up to 5 seconds for the X11 socket to become ready.
  local waited=0
  while [[ ! -S "/tmp/.X11-unix/X${disp_num}" ]]; do
    if ! pid_alive "$x_pid"; then
      local err_log="$log_dir/${backend}.log"
      rm -rf "$log_dir" 2>/dev/null || true
      die "${backend} exited prematurely (see $err_log)"
    fi
    waited=$((waited + 1))
    if [[ "$waited" -ge 50 ]]; then
      terminate_pid "$x_pid"
      die "timed out waiting for X11 socket /tmp/.X11-unix/X${disp_num}"
    fi
    sleep 0.1
  done

  # Start Openbox window manager if available.
  local wm_pid=""
  if command -v openbox >/dev/null 2>&1; then
    (
      apply_x11_isolation_env "$disp" "$sid"
      exec openbox
    ) >"$log_dir/openbox.log" 2>&1 &
    wm_pid=$!
  fi

  # Start websockify / noVNC if enabled.
  local novnc_pid=""
  if [[ "$enable_novnc" -eq 1 && -n "$vnc_port" ]]; then
    novnc_port=$((NOVNC_PORT_BASE + disp_num - MIN_DISPLAY))
    websockify --web "$novnc_web_dir" "${novnc_bind}:${novnc_port}" "127.0.0.1:${vnc_port}" \
      >"$log_dir/novnc.log" 2>&1 &
    novnc_pid=$!
    sleep 0.2
    if ! pid_alive "$novnc_pid"; then
      warn "websockify failed to start on port ${novnc_port} (check $log_dir/novnc.log)"
      novnc_pid=""
      novnc_port=""
    else
      if [[ -z "$public_host" ]]; then
        public_host="$(detect_host_ip)"
      fi
      novnc_url="http://${public_host}:${novnc_port}/vnc.html?autoconnect=true&resize=scale"
    fi
  fi

  local created_at last_used
  created_at="$(now_iso)"
  last_used="$(now_epoch)"

  write_state_json "$sfile" "$sid" "$disp" "$disp_num" "$resolution" "$backend" \
    "$vnc_port" "$novnc_port" "$novnc_url" "$x_pid" "$wm_pid" "$novnc_pid" \
    "$created_at" "$last_used" "$log_dir"

  print_space_json "$sfile"
}

cmd_list() {
  local as_json=0
  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --json) as_json=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown option for list: $1" ;;
    esac
  done

  prune_dead_spaces

  shopt -s nullglob
  local files=("$STATE_DIR"/*.json)
  shopt -u nullglob

  if [[ "$as_json" -eq 1 ]]; then
    if [[ "${#files[@]}" -eq 0 ]]; then
      echo "[]"
      return 0
    fi
    if command -v jq >/dev/null 2>&1; then
      jq -s '[.[] | {sessionId, display, resolution, backend, vncPort, novncPort, novncUrl, createdAt, lastUsedEpoch}]' "${files[@]}"
    else
      python3 - "${files[@]}" <<'PY'
import json, sys
items = []
for p in sys.argv[1:]:
    with open(p, "r", encoding="utf-8") as f:
        d = json.load(f)
    items.append({k: d.get(k) for k in ("sessionId", "display", "resolution", "backend", "vncPort", "novncPort", "novncUrl", "createdAt", "lastUsedEpoch")})
print(json.dumps(items, indent=2))
PY
    fi
    return 0
  fi

  if [[ "${#files[@]}" -eq 0 ]]; then
    echo "No active helix-space virtual displays."
    return 0
  fi

  local now
  now="$(now_epoch)"
  printf '%-24s %-8s %-11s %-9s %-8s %s\n' "SESSION" "DISPLAY" "RESOLUTION" "VNC_PORT" "IDLE" "NOVNC_URL"
  local file sid disp res vnc_port novnc_url last_ep idle_min
  for file in "${files[@]}"; do
    sid="$(json_get "$file" sessionId)"
    disp="$(json_get "$file" display)"
    res="$(json_get "$file" resolution)"
    vnc_port="$(json_get "$file" vncPort)"
    novnc_url="$(json_get "$file" novncUrl)"
    last_ep="$(json_get "$file" lastUsedEpoch)"
    idle_min=0
    if [[ -n "$last_ep" && "$last_ep" =~ ^[0-9]+$ && "$now" -ge "$last_ep" ]]; then
      idle_min=$(((now - last_ep) / 60))
    fi
    printf '%-24s %-8s %-11s %-9s %-8s %s\n' \
      "$sid" "$disp" "${res:-?}" "${vnc_port:--}" "${idle_min}m" "${novnc_url:--}"
  done
}

cmd_exec() {
  local sid=""
  if [[ "$#" -lt 1 ]]; then
    die "exec requires <session-id> -- <command...>"
  fi
  if [[ "$1" == "-h" || "$1" == "--help" ]]; then
    usage
    exit 0
  fi
  sid="$1"
  shift
  validate_session_id "$sid"

  if [[ "${1:-}" == "--" ]]; then
    shift
  fi
  [[ "$#" -gt 0 ]] || die "exec requires a command to run (e.g. helix-space exec $sid -- chromium ...)"

  local sfile
  sfile="$(state_file_for "$sid")"
  [[ -f "$sfile" ]] || die "space '$sid' does not exist (create it with: helix-space create $sid)"

  local x_pid disp
  x_pid="$(json_get "$sfile" xPid)"
  disp="$(json_get "$sfile" display)"
  if ! pid_alive "$x_pid"; then
    cleanup_space_file "$sfile"
    die "space '$sid' is no longer running (cleaned up stale state)"
  fi

  touch_last_used "$sfile"
  apply_x11_isolation_env "$disp" "$sid"
  exec "$@"
}

cmd_destroy() {
  local sid="${1:-}"
  if [[ -z "$sid" || "$sid" == "-h" || "$sid" == "--help" ]]; then
    usage
    [[ -n "$sid" ]] && exit 0 || exit 1
  fi
  validate_session_id "$sid"

  local sfile
  sfile="$(state_file_for "$sid")"
  if [[ ! -f "$sfile" ]]; then
    echo "helix-space: space '$sid' not found (already destroyed)." >&2
    return 0
  fi

  cleanup_space_file "$sfile"
  echo "Destroyed helix-space '$sid'."
}

cmd_gc() {
  local idle_minutes="$DEFAULT_IDLE_MINUTES"
  local dry_run=0

  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --idle-minutes) idle_minutes="${2:?--idle-minutes requires a number}"; shift 2 ;;
      --dry-run) dry_run=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown option for gc: $1" ;;
    esac
  done

  [[ "$idle_minutes" =~ ^[0-9]+$ ]] || die "--idle-minutes must be a non-negative integer"

  ensure_state_dir
  local now cutoff
  now="$(now_epoch)"
  cutoff=$((now - idle_minutes * 60))

  local pruned=0
  shopt -s nullglob
  local file sid x_pid last_ep
  for file in "$STATE_DIR"/*.json; do
    sid="$(json_get "$file" sessionId)"
    x_pid="$(json_get "$file" xPid)"
    last_ep="$(json_get "$file" lastUsedEpoch)"
    if ! pid_alive "$x_pid"; then
      if [[ "$dry_run" -eq 1 ]]; then
        echo "[dry-run] would prune dead space: $sid"
      else
        cleanup_space_file "$file"
        echo "Pruned dead space: $sid"
      fi
      pruned=$((pruned + 1))
    elif [[ -n "$last_ep" && "$last_ep" =~ ^[0-9]+$ && "$last_ep" -le "$cutoff" ]]; then
      if [[ "$dry_run" -eq 1 ]]; then
        echo "[dry-run] would destroy idle space: $sid (idle >= ${idle_minutes}m)"
      else
        cleanup_space_file "$file"
        echo "Destroyed idle space: $sid (idle >= ${idle_minutes}m)"
      fi
      pruned=$((pruned + 1))
    fi
  done
  shopt -u nullglob

  if [[ "$pruned" -eq 0 ]]; then
    echo "helix-space gc: nothing to clean up."
  fi
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    create) shift; cmd_create "$@" ;;
    list) shift; cmd_list "$@" ;;
    exec) shift; cmd_exec "$@" ;;
    destroy) shift; cmd_destroy "$@" ;;
    gc) shift; cmd_gc "$@" ;;
    -V|--version) echo "helix-space ${VERSION}" ;;
    -h|--help|help|"") usage; [[ -n "$cmd" ]] && exit 0 || exit 1 ;;
    *) die "unknown command '$cmd' (run 'helix-space --help')" ;;
  esac
}

main "$@"
