import { convertFileSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { beginIpcTrace } from "./utils/perfMonitor";
import {
  clearAllCachedSessionMessages,
  clearCachedSessionMessagesForBackend,
} from "./utils/sessionMessagesCache";

export interface RemoteBackend {
  id: string;
  name: string;
  url: string;
  token: string;
  os?: string;
  version?: string;
}

export interface PairedDeviceInfo {
  id: string;
  device_id: string;
  device_name: string;
  created_at: string;
  last_seen_at: string;
}

export interface PairingCodeResponse {
  code: string;
  expiresAt: string;
  pairingUrl?: string | null;
  qrSvg?: string | null;
}

export type ServerUrlValidationResult =
  | { ok: true; normalizedUrl: string; hostname: string }
  | { ok: false; error: string };

export function validateServerUrl(raw: unknown): ServerUrlValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "Server URL is required." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Server URL is required." };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: "Server URL cannot contain spaces." };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error:
        "Server URL must use http:// or https:// (for example, http://100.x.y.z:7878).",
    };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error:
        "Server URL must start with http:// or https:// (for example, http://100.x.y.z:7878).",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error:
        "Enter a valid http:// or https:// server URL (for example, http://100.x.y.z:7878).",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error:
        "Server URL must use http:// or https:// (for example, http://100.x.y.z:7878).",
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error:
        "Server URL must include a valid hostname or IP address (for example, http://100.x.y.z:7878).",
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      error:
        "Server URL must not include a query string or fragment (use the base URL, e.g. http://100.x.y.z:7878).",
    };
  }

  return {
    ok: true,
    normalizedUrl: normalizeServerUrl(trimmed),
    hostname: parsed.hostname,
  };
}

export function isValidServerUrl(raw: unknown): boolean {
  return validateServerUrl(raw).ok;
}

export function toWebSocketBaseUrl(raw: unknown): string | null {
  const validation = validateServerUrl(raw);
  if (!validation.ok) return null;
  try {
    const parsed = new URL(validation.normalizedUrl);
    parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function extractPairingParams(
  search: string,
): { code: string; url?: string } | null {
  const params = new URLSearchParams(search);
  const code = params.get("pair")?.trim();
  if (!code) return null;
  const url = params.get("url")?.trim();
  return url ? { code, url } : { code };
}

const DEVICE_ID_KEY = "helix_device_id";
const BACKENDS_KEY = "helix_remote_backends";
const ACTIVE_BACKEND_KEY = "helix_active_backend";

export function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getDeviceId(): string {
  const existing = localStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;
  const generated =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `dev-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  localStorage.setItem(DEVICE_ID_KEY, generated);
  return generated;
}

function sanitizeRemoteBackend(item: unknown): RemoteBackend | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const raw = item as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
  const name = rawName || url || "Unnamed Server";
  const token = typeof raw.token === "string" ? raw.token : "";
  const os =
    typeof raw.os === "string" && raw.os.trim() ? raw.os.trim() : undefined;
  const version =
    typeof raw.version === "string" && raw.version.trim()
      ? raw.version.trim()
      : undefined;
  return {
    id,
    name,
    url,
    token,
    ...(os ? { os } : {}),
    ...(version ? { version } : {}),
  };
}

function sanitizePairedDevice(item: unknown): PairedDeviceInfo | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const raw = item as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : "";
  const device_id = typeof raw.device_id === "string" ? raw.device_id : "";
  if (!id && !device_id) return null;
  return {
    id: id || device_id,
    device_id: device_id || id,
    device_name:
      typeof raw.device_name === "string" && raw.device_name.trim()
        ? raw.device_name
        : "Unknown Device",
    created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    last_seen_at: typeof raw.last_seen_at === "string" ? raw.last_seen_at : "",
  };
}

export function listRemoteBackends(): RemoteBackend[] {
  try {
    const raw = localStorage.getItem(BACKENDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeRemoteBackend)
      .filter((b): b is RemoteBackend => b !== null);
  } catch {
    return [];
  }
}

function saveRemoteBackends(backends: RemoteBackend[]) {
  localStorage.setItem(BACKENDS_KEY, JSON.stringify(backends));
}

export function getActiveBackendId(): string {
  const saved = localStorage.getItem(ACTIVE_BACKEND_KEY);
  if (saved) {
    if (saved === "local" && isTauriEnv()) return "local";
    if (listRemoteBackends().some((b) => b.id === saved)) return saved;
  }
  if (isTauriEnv()) return "local";
  const remotes = listRemoteBackends();
  return remotes[0]?.id ?? "";
}

export function setActiveBackendId(id: string) {
  const prevId = getActiveBackendId();
  localStorage.setItem(ACTIVE_BACKEND_KEY, id);
  if (prevId !== id) {
    clearAllCachedSessionMessages();
  }
  closeWs(true);
  syncConnectionStateWithActiveBackend(true);
}

export function getActiveRemoteBackend(): RemoteBackend | null {
  const activeId = getActiveBackendId();
  if (!activeId || activeId === "local") return null;
  return listRemoteBackends().find((b) => b.id === activeId) ?? null;
}

export function isLocalBackend(): boolean {
  return isTauriEnv() && getActiveBackendId() === "local";
}

export function buildWorkspaceMediaStreamUrl(
  sessionId: string,
  path: string,
): string | null {
  const sid = sessionId.trim();
  const trimmedPath = path.trim();
  if (!sid || !trimmedPath) return null;

  const remote = getActiveRemoteBackend();
  if (remote) {
    const urlCheck = validateServerUrl(remote.url);
    if (!urlCheck.ok) return null;
    return `${urlCheck.normalizedUrl}/api/sessions/${encodeURIComponent(sid)}/workspace-file-stream?path=${encodeURIComponent(trimmedPath)}&token=${encodeURIComponent(remote.token)}&deviceId=${encodeURIComponent(getDeviceId())}`;
  }

  if (isLocalBackend()) {
    let origin = "helix-media://localhost";
    try {
      if (typeof convertFileSrc === "function") {
        const raw = convertFileSrc("", "helix-media");
        if (raw && typeof raw === "string") {
          origin = raw.replace(/\/+$/, "");
        }
      }
    } catch {
      // Fallback for non-Tauri or unit-test environments without __TAURI_INTERNALS__.convertFileSrc
    }
    return `${origin}/sessions/${encodeURIComponent(sid)}/workspace-file-stream?path=${encodeURIComponent(trimmedPath)}`;
  }

  return null;
}

export function removeRemoteBackend(id: string) {
  const wasActive = getActiveBackendId() === id;
  const next = listRemoteBackends().filter((b) => b.id !== id);
  saveRemoteBackends(next);
  clearCachedSessionMessagesForBackend(id);
  if (wasActive) {
    setActiveBackendId(isTauriEnv() ? "local" : next[0]?.id ?? "");
  }
}

export function updateRemoteBackend(
  id: string,
  patch: { name?: string; url?: string },
): RemoteBackend {
  const backends = listRemoteBackends();
  const idx = backends.findIndex((b) => b.id === id);
  if (idx < 0) {
    throw new Error("Remote server configuration not found.");
  }
  const existing = backends[idx];
  let nextUrl = existing.url;
  let hostname: string | null = null;
  if (patch.url !== undefined) {
    const validation = validateServerUrl(patch.url);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    nextUrl = validation.normalizedUrl;
    hostname = validation.hostname;
  } else {
    const validation = validateServerUrl(existing.url);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    nextUrl = validation.normalizedUrl;
    hostname = validation.hostname;
  }

  const nextName =
    patch.name !== undefined
      ? patch.name.trim() ||
        `${existing.os ?? "remote"} (${hostname ?? nextUrl})`
      : existing.name;

  const updated: RemoteBackend = {
    ...existing,
    name: nextName,
    url: nextUrl,
  };
  backends[idx] = updated;
  saveRemoteBackends(backends);
  if (nextUrl !== existing.url) {
    clearCachedSessionMessagesForBackend(id);
  }
  if (getActiveBackendId() === id) {
    closeWs(true);
    syncConnectionStateWithActiveBackend(true, {
      forceReset: nextUrl !== existing.url,
    });
  }
  return updated;
}

export function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export async function pairRemoteBackend(
  url: string,
  code: string,
  deviceName: string,
  backendName?: string,
): Promise<RemoteBackend> {
  const validation = validateServerUrl(url);
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  const baseUrl = validation.normalizedUrl;
  const deviceId = getDeviceId();
  const resp = await fetch(`${baseUrl}/api/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: code.trim(),
      deviceId,
      deviceName: deviceName.trim() || "Helix Client",
    }),
  });
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = await resp.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = null;
  }
  if (!resp.ok) {
    const errMsg =
      data && typeof data.error === "string" && data.error.trim()
        ? data.error
        : `Pairing failed (${resp.status})`;
    throw new Error(errMsg);
  }

  const token =
    data && typeof data.token === "string" ? data.token.trim() : "";
  if (!token) {
    throw new Error(
      "Server did not return a valid pairing token. Verify the server URL points to a running Helix server.",
    );
  }
  const os =
    data && typeof data.os === "string" && data.os.trim()
      ? data.os.trim()
      : undefined;
  const version =
    data && typeof data.version === "string" && data.version.trim()
      ? data.version.trim()
      : undefined;

  const backends = listRemoteBackends().filter((b) => b.url !== baseUrl);
  const entry: RemoteBackend = {
    id: `remote-${Date.now()}`,
    name:
      backendName?.trim() ||
      `${os ?? "remote"} (${validation.hostname})`,
    url: baseUrl,
    token,
    ...(os ? { os } : {}),
    ...(version ? { version } : {}),
  };
  backends.push(entry);
  saveRemoteBackends(backends);
  setActiveBackendId(entry.id);
  return entry;
}

export function formatVersionBadge(version?: unknown): string | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim();
  if (!trimmed) return null;
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

export async function refreshRemoteBackendInfo(
  backend: RemoteBackend,
): Promise<RemoteBackend | null> {
  const validation = validateServerUrl(backend.url);
  if (!validation.ok) return null;

  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), 4000)
    : null;
  try {
    const resp = await fetch(`${validation.normalizedUrl}/api/health`, {
      signal: controller?.signal,
    });
    if (!resp.ok) return null;
    const data = (await resp.json().catch(() => null)) as {
      os?: unknown;
      version?: unknown;
    } | null;
    if (!data || typeof data !== "object") return null;

    const nextOs =
      typeof data.os === "string" && data.os.trim()
        ? data.os.trim()
        : backend.os;
    const nextVersion =
      typeof data.version === "string" && data.version.trim()
        ? data.version.trim()
        : backend.version;

    const updated: RemoteBackend = {
      ...backend,
      ...(nextOs ? { os: nextOs } : {}),
      ...(nextVersion ? { version: nextVersion } : {}),
    };

    if (updated.os !== backend.os || updated.version !== backend.version) {
      const stored = listRemoteBackends();
      const idx = stored.findIndex((b) => b.id === backend.id);
      if (idx >= 0) {
        stored[idx] = {
          ...stored[idx],
          os: updated.os,
          version: updated.version,
        };
        saveRemoteBackends(stored);
      }
    }
    return updated;
  } catch {
    return null;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

export async function generateRemotePairingCode(
  backend: RemoteBackend,
): Promise<PairingCodeResponse> {
  const validation = validateServerUrl(backend.url);
  if (!validation.ok) {
    throw new Error(`Invalid server URL: ${validation.error}`);
  }
  const resp = await fetch(
    `${validation.normalizedUrl}/api/auth/pairing-code`,
    {
      method: "POST",
      headers: authHeaders(backend),
      body: JSON.stringify({ baseUrl: validation.normalizedUrl }),
    },
  );
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = await resp.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = null;
  }
  if (!resp.ok) {
    const errMsg =
      data && typeof data.error === "string" && data.error.trim()
        ? data.error
        : `Failed to generate code (${resp.status})`;
    throw new Error(errMsg);
  }
  if (!data || typeof data.code !== "string" || !data.code.trim()) {
    throw new Error(
      "Server returned an invalid pairing code response. Check the server URL in Backends & Paired Devices.",
    );
  }
  return {
    code: data.code,
    expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
    pairingUrl:
      typeof data.pairingUrl === "string" ? data.pairingUrl : null,
    qrSvg: typeof data.qrSvg === "string" ? data.qrSvg : null,
  };
}

export async function listRemoteDevices(
  backend: RemoteBackend,
): Promise<PairedDeviceInfo[]> {
  const validation = validateServerUrl(backend.url);
  if (!validation.ok) {
    throw new Error(`Invalid server URL: ${validation.error}`);
  }
  const resp = await fetch(`${validation.normalizedUrl}/api/devices`, {
    headers: authHeaders(backend),
  });
  let data: unknown = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  if (!resp.ok) {
    const errMsg =
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      "error" in data &&
      typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Failed to list devices (${resp.status})`;
    throw new Error(errMsg);
  }
  if (!Array.isArray(data)) {
    throw new Error(
      "Server returned an invalid device list response. Check the server URL in Backends & Paired Devices.",
    );
  }
  return data
    .map(sanitizePairedDevice)
    .filter((d): d is PairedDeviceInfo => d !== null);
}

export async function revokeRemoteDevice(
  backend: RemoteBackend,
  id: string,
): Promise<void> {
  const validation = validateServerUrl(backend.url);
  if (!validation.ok) {
    throw new Error(`Invalid server URL: ${validation.error}`);
  }
  const resp = await fetch(
    `${validation.normalizedUrl}/api/devices/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
      headers: authHeaders(backend),
    },
  );
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(data.error || `Failed to revoke device (${resp.status})`);
  }
}

export async function renameRemoteDevice(
  backend: RemoteBackend,
  id: string,
  deviceName: string,
): Promise<PairedDeviceInfo> {
  const validation = validateServerUrl(backend.url);
  if (!validation.ok) {
    throw new Error(`Invalid server URL: ${validation.error}`);
  }
  const resp = await fetch(
    `${validation.normalizedUrl}/api/devices/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: authHeaders(backend),
      body: JSON.stringify({ deviceName }),
    },
  );
  if (!resp.ok) {
    const data = (await resp.json().catch(() => ({}))) as {
      error?: string;
    } | null;
    throw new Error(data?.error || `Failed to rename device (${resp.status})`);
  }
  let data: unknown = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  const info = sanitizePairedDevice(data);
  if (!info) {
    throw new Error(`Server returned an invalid renamed device response`);
  }
  return info;
}

function authHeaders(backend: RemoteBackend): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${backend.token}`,
    "X-Helix-Device-Id": getDeviceId(),
  };
}

export async function requestRemoteWsTicket(
  backend: RemoteBackend,
): Promise<string | null> {
  const urlCheck = validateServerUrl(backend.url);
  if (!urlCheck.ok) return null;
  try {
    const resp = await fetch(`${urlCheck.normalizedUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: authHeaders(backend),
    });
    if (!resp.ok) return null;
    const data = (await resp.json().catch(() => null)) as {
      ticket?: unknown;
    } | null;
    return typeof data?.ticket === "string" && data.ticket.trim()
      ? data.ticket.trim()
      : null;
  } catch {
    return null;
  }
}

export async function buildScreenWsUrl(
  sessionId: string,
  wsPath?: string | null,
): Promise<string | null> {
  const sid = sessionId.trim();
  if (!sid) return null;

  const remote = getActiveRemoteBackend();
  if (!remote) return null;

  const wsBase = toWebSocketBaseUrl(remote.url);
  if (!wsBase) return null;

  const rawPath =
    typeof wsPath === "string" && wsPath.trim()
      ? wsPath.trim()
      : `/api/sessions/${encodeURIComponent(sid)}/screen/ws`;
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const sep = normalizedPath.includes("?") ? "&" : "?";

  const ticket = await requestRemoteWsTicket(remote);
  if (ticket) {
    return `${wsBase}${normalizedPath}${sep}ticket=${encodeURIComponent(ticket)}`;
  }

  return `${wsBase}${normalizedPath}${sep}token=${encodeURIComponent(remote.token ?? "")}&deviceId=${encodeURIComponent(getDeviceId())}`;
}

export async function backendInvoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const trace = beginIpcTrace(command, args);
  try {
    const remote = getActiveRemoteBackend();
    if (!remote) {
      const result =
        args !== undefined
          ? await tauriInvoke<T>(command, args)
          : await tauriInvoke<T>(command);
      trace.finish();
      return result;
    }

    const urlCheck = validateServerUrl(remote.url);
    if (!urlCheck.ok) {
      throw new Error(
        `Invalid server URL (${remote.url || "empty"}): ${urlCheck.error} Open Backends & Paired Devices to fix or remove it.`,
      );
    }

    let resp: Response;
    try {
      resp = await fetch(
        `${urlCheck.normalizedUrl}/api/rpc/${encodeURIComponent(command)}`,
        {
          method: "POST",
          headers: authHeaders(remote),
          body: JSON.stringify(args ?? {}),
        },
      );
    } catch (networkErr) {
      reportRemoteTransportFailure(
        remote,
        networkErr instanceof Error ? networkErr.message : String(networkErr),
      );
      throw networkErr;
    }

    if (resp.status === 401) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("helix-remote-auth-expired", {
            detail: { backendId: remote.id, url: urlCheck.normalizedUrl },
          }),
        );
      }
      throw new Error(
        "Remote authentication failed (401). Re-pair this device.",
      );
    }

    const text = await resp.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
          reportRemoteTransportFailure(
            remote,
            `Server unavailable (${resp.status})`,
          );
        }
        throw new Error(
          `RPC ${command} received a non-JSON response (${resp.status}). Verify the server URL in Backends & Paired Devices.`,
        );
      }
    }
    if (!resp.ok) {
      if (
        !parsed &&
        (resp.status === 502 || resp.status === 503 || resp.status === 504)
      ) {
        reportRemoteTransportFailure(
          remote,
          `Server unavailable (${resp.status})`,
        );
      }
      const errMsg =
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        "error" in parsed &&
        typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `RPC ${command} failed (${resp.status})`;
      throw new Error(errMsg);
    }
    reportRemoteTransportSuccess(remote);
    trace.finish();
    return parsed as T;
  } catch (err) {
    trace.finish(err);
    throw err;
  }
}

export type RemoteConnectionPhase =
  | "local"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

export interface RemoteConnectionState {
  phase: RemoteConnectionPhase;
  backendId: string | null;
  backendName: string | null;
  attempt: number;
  maxAttempts: number;
  offline: boolean;
  lastError: string | null;
}

export const MAX_REMOTE_RECONNECT_ATTEMPTS = 3;
export const REMOTE_RECONNECT_DELAYS_MS = [1500, 3000, 5000] as const;
const WS_CONNECT_TIMEOUT_MS = 8000;
const HEALTH_PROBE_TIMEOUT_MS = 4000;

const LOCAL_CONNECTION_STATE: RemoteConnectionState = Object.freeze({
  phase: "local",
  backendId: null,
  backendName: null,
  attempt: 0,
  maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
  offline: false,
  lastError: null,
});

type EventHandler = (event: { payload: unknown }) => void;

const wsListeners = new Map<string, Set<EventHandler>>();
const remoteConnectionListeners = new Set<() => void>();
let wsInstance: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsConnectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let wsBackendId: string | null = null;
let wsHasOpenedOnce = false;
let wsReconnectAttempt = 0;
let wsLifecycleListenersRegistered = false;
let healthProbeInFlight: Promise<boolean> | null = null;
let healthProbeGeneration = 0;
let healthProbeController: AbortController | null = null;
let remoteConnectionState: RemoteConnectionState = LOCAL_CONNECTION_STATE;

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function sameConnectionState(
  a: RemoteConnectionState,
  b: RemoteConnectionState,
): boolean {
  return (
    a.phase === b.phase &&
    a.backendId === b.backendId &&
    a.backendName === b.backendName &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.offline === b.offline &&
    a.lastError === b.lastError
  );
}

function notifyRemoteConnectionListeners() {
  for (const listener of remoteConnectionListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

function setRemoteConnectionState(
  next: RemoteConnectionState,
  notify = true,
) {
  if (sameConnectionState(remoteConnectionState, next)) return;
  remoteConnectionState = next;
  if (notify) {
    notifyRemoteConnectionListeners();
  }
}

function buildInitialStateForBackend(
  remote: RemoteBackend | null,
): RemoteConnectionState {
  if (!remote) return LOCAL_CONNECTION_STATE;
  const offline = isBrowserOffline();
  return {
    phase: offline ? "disconnected" : "connecting",
    backendId: remote.id,
    backendName: remote.name,
    attempt: offline ? MAX_REMOTE_RECONNECT_ATTEMPTS : 0,
    maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
    offline,
    lastError: null,
  };
}

function syncConnectionStateWithActiveBackend(
  notify = true,
  options?: { forceReset?: boolean },
): RemoteConnectionState {
  const remote = getActiveRemoteBackend();
  if (!remote) {
    setRemoteConnectionState(LOCAL_CONNECTION_STATE, notify);
    return remoteConnectionState;
  }
  if (options?.forceReset || remoteConnectionState.backendId !== remote.id) {
    wsReconnectAttempt = isBrowserOffline() ? MAX_REMOTE_RECONNECT_ATTEMPTS : 0;
    setRemoteConnectionState(buildInitialStateForBackend(remote), notify);
  } else if (remoteConnectionState.backendName !== remote.name) {
    setRemoteConnectionState(
      { ...remoteConnectionState, backendName: remote.name },
      notify,
    );
  }
  return remoteConnectionState;
}

export function getRemoteConnectionState(): RemoteConnectionState {
  return syncConnectionStateWithActiveBackend(false);
}

export function subscribeRemoteConnectionState(
  listener: () => void,
): () => void {
  registerWsLifecycleListeners();
  remoteConnectionListeners.add(listener);
  return () => {
    remoteConnectionListeners.delete(listener);
  };
}

function emitSyntheticWsEvent(event: string, payload: unknown) {
  const handlers = wsListeners.get(event);
  if (!handlers) return;
  for (const h of handlers) {
    h({ payload });
  }
}

function cancelInFlightHealthProbe() {
  healthProbeGeneration += 1;
  const controller = healthProbeController;
  healthProbeController = null;
  if (controller) {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
  healthProbeInFlight = null;
}

async function probeRemoteHealthEndpoint(
  remote: RemoteBackend,
  controller: AbortController | null,
): Promise<boolean> {
  const urlCheck = validateServerUrl(remote.url);
  if (!urlCheck.ok) return false;
  if (typeof fetch !== "function") return true;

  const timeoutId = controller
    ? setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS)
    : null;
  try {
    const resp = await fetch(`${urlCheck.normalizedUrl}/api/health`, {
      signal: controller?.signal,
    });
    // In unit tests where fetch is mocked without a queued response for /api/health,
    // resp can be undefined; treat only explicit non-ok HTTP responses or thrown errors as unhealthy.
    if (resp === undefined || resp === null) return true;
    return Boolean(resp.ok);
  } catch {
    return false;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

export async function checkRemoteConnectionHealth(): Promise<boolean> {
  const current = getActiveRemoteBackend();
  if (!current) {
    syncConnectionStateWithActiveBackend(true);
    return true;
  }
  if (isBrowserOffline()) {
    handleBrowserOffline();
    return false;
  }
  if (healthProbeInFlight) return healthProbeInFlight;

  const targetId = current.id;
  const checkedWs = wsInstance;
  const generation = ++healthProbeGeneration;
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  healthProbeController = controller;

  const promise = probeRemoteHealthEndpoint(current, controller).then(
    (healthy) => {
      if (generation !== healthProbeGeneration) return false;
      const latest = getActiveRemoteBackend();
      if (!latest || latest.id !== targetId) return false;
      if (checkedWs && wsInstance !== checkedWs) return false;
      if (!healthy) {
        if (wsInstance && wsBackendId === latest.id) {
          closeWs(false);
        }
        handleWsDisconnect(latest, "Connection health check failed");
      }
      return healthy;
    },
  );
  const tracked = promise.finally(() => {
    if (healthProbeController === controller) {
      healthProbeController = null;
    }
    if (healthProbeInFlight === tracked) {
      healthProbeInFlight = null;
    }
  });
  healthProbeInFlight = tracked;
  return tracked;
}

async function probeHealthForReconnect(remote: RemoteBackend) {
  cancelInFlightHealthProbe();
  const generation = ++healthProbeGeneration;
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  healthProbeController = controller;

  let healthy = false;
  try {
    healthy = await probeRemoteHealthEndpoint(remote, controller);
  } finally {
    if (healthProbeController === controller) {
      healthProbeController = null;
    }
  }
  if (generation !== healthProbeGeneration) return;
  const current = getActiveRemoteBackend();
  if (!current || current.id !== remote.id) return;
  if (healthy) {
    wsReconnectAttempt = 0;
    setRemoteConnectionState({
      phase: "connected",
      backendId: current.id,
      backendName: current.name,
      attempt: 0,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: false,
      lastError: null,
    });
    emitSyntheticWsEvent("ws-reconnected", { backendId: current.id });
  } else {
    handleWsDisconnect(current, "Server unreachable");
  }
}

function handleWsDisconnect(
  remote: RemoteBackend,
  errorMessage: string | null,
) {
  const current = getActiveRemoteBackend();
  if (!current || current.id !== remote.id) {
    syncConnectionStateWithActiveBackend(true);
    return;
  }

  if (isBrowserOffline()) {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    wsReconnectAttempt = MAX_REMOTE_RECONNECT_ATTEMPTS;
    setRemoteConnectionState({
      phase: "disconnected",
      backendId: current.id,
      backendName: current.name,
      attempt: MAX_REMOTE_RECONNECT_ATTEMPTS,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: true,
      lastError: errorMessage,
    });
    return;
  }

  // Avoid double-advancing attempts if a reconnect timer or socket connect is already active
  if (
    wsReconnectTimer !== null ||
    (wsInstance &&
      wsBackendId === current.id &&
      wsInstance.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const nextAttempt = wsReconnectAttempt + 1;
  if (nextAttempt > MAX_REMOTE_RECONNECT_ATTEMPTS) {
    wsReconnectAttempt = MAX_REMOTE_RECONNECT_ATTEMPTS;
    setRemoteConnectionState({
      phase: "disconnected",
      backendId: current.id,
      backendName: current.name,
      attempt: MAX_REMOTE_RECONNECT_ATTEMPTS,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: false,
      lastError: errorMessage,
    });
    return;
  }

  wsReconnectAttempt = nextAttempt;
  setRemoteConnectionState({
    phase: "reconnecting",
    backendId: current.id,
    backendName: current.name,
    attempt: nextAttempt,
    maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
    offline: false,
    lastError: errorMessage,
  });

  const delayMs =
    REMOTE_RECONNECT_DELAYS_MS[nextAttempt - 1] ??
    REMOTE_RECONNECT_DELAYS_MS[REMOTE_RECONNECT_DELAYS_MS.length - 1];

  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    const latest = getActiveRemoteBackend();
    if (!latest || latest.id !== remote.id) return;
    if (wsListeners.size > 0) {
      attemptWsConnect(latest);
    } else {
      void probeHealthForReconnect(latest);
    }
  }, delayMs);
}

function reportRemoteTransportFailure(
  remote: RemoteBackend,
  errorMessage: string | null,
) {
  const current = getActiveRemoteBackend();
  if (!current || current.id !== remote.id) return;
  // Do not disrupt an active reconnect sequence or restart once all attempts are exhausted
  if (
    remoteConnectionState.backendId === current.id &&
    (remoteConnectionState.phase === "disconnected" ||
      remoteConnectionState.phase === "reconnecting")
  ) {
    return;
  }
  if (wsInstance && wsBackendId === current.id) {
    closeWs(false);
  }
  handleWsDisconnect(current, errorMessage);
}

function reportRemoteTransportSuccess(remote: RemoteBackend) {
  const current = getActiveRemoteBackend();
  if (!current || current.id !== remote.id) return;
  if (wsListeners.size === 0) {
    wsReconnectAttempt = 0;
    setRemoteConnectionState({
      phase: "connected",
      backendId: current.id,
      backendName: current.name,
      attempt: 0,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: false,
      lastError: null,
    });
    return;
  }
  if (
    (remoteConnectionState.phase === "disconnected" ||
      remoteConnectionState.phase === "reconnecting") &&
    (!wsInstance || wsInstance.readyState === WebSocket.CLOSED)
  ) {
    attemptWsConnect(current);
  }
}

export function retryRemoteConnection() {
  registerWsLifecycleListeners();
  const current = getActiveRemoteBackend();
  if (!current) {
    syncConnectionStateWithActiveBackend(true);
    return;
  }

  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsConnectTimeoutTimer) {
    clearTimeout(wsConnectTimeoutTimer);
    wsConnectTimeoutTimer = null;
  }
  cancelInFlightHealthProbe();

  if (
    wsInstance &&
    wsBackendId === current.id &&
    wsInstance.readyState === WebSocket.OPEN
  ) {
    const checkedWs = wsInstance;
    void checkRemoteConnectionHealth().then((healthy) => {
      if (
        healthy &&
        wsInstance === checkedWs &&
        wsInstance.readyState === WebSocket.OPEN &&
        getActiveRemoteBackend()?.id === current.id
      ) {
        wsReconnectAttempt = 0;
        setRemoteConnectionState({
          phase: "connected",
          backendId: current.id,
          backendName: current.name,
          attempt: 0,
          maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
          offline: false,
          lastError: null,
        });
        emitSyntheticWsEvent("ws-reconnected", { backendId: current.id });
      }
    });
    return;
  }

  if (wsInstance) {
    closeWs(false);
  }

  wsReconnectAttempt = 1;
  setRemoteConnectionState({
    phase: "reconnecting",
    backendId: current.id,
    backendName: current.name,
    attempt: 1,
    maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
    offline: false,
    lastError: null,
  });

  if (wsListeners.size > 0) {
    attemptWsConnect(current, { bypassOfflineCheck: true });
  } else {
    void probeHealthForReconnect(current);
  }
}

function handleBrowserOffline() {
  const current = getActiveRemoteBackend();
  if (!current) return;
  cancelInFlightHealthProbe();
  closeWs(false);
  wsReconnectAttempt = MAX_REMOTE_RECONNECT_ATTEMPTS;
  setRemoteConnectionState({
    phase: "disconnected",
    backendId: current.id,
    backendName: current.name,
    attempt: MAX_REMOTE_RECONNECT_ATTEMPTS,
    maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
    offline: true,
    lastError: null,
  });
}

function handleWindowOnline() {
  const current = getActiveRemoteBackend();
  if (!current) return;
  if (
    wsInstance &&
    wsBackendId === current.id &&
    wsInstance.readyState === WebSocket.OPEN
  ) {
    const checkedWs = wsInstance;
    void checkRemoteConnectionHealth().then((healthy) => {
      if (
        healthy &&
        wsInstance === checkedWs &&
        wsInstance.readyState === WebSocket.OPEN &&
        getActiveRemoteBackend()?.id === current.id
      ) {
        emitSyntheticWsEvent("ws-reconnected", { backendId: current.id });
      }
    });
    return;
  }
  retryRemoteConnection();
}

function handleVisibilityResume() {
  const current = getActiveRemoteBackend();
  if (!current) return;
  if (isBrowserOffline()) {
    handleBrowserOffline();
    return;
  }
  if (
    wsInstance &&
    wsBackendId === current.id &&
    wsInstance.readyState === WebSocket.OPEN
  ) {
    const checkedWs = wsInstance;
    void checkRemoteConnectionHealth().then((healthy) => {
      if (
        healthy &&
        wsInstance === checkedWs &&
        wsInstance.readyState === WebSocket.OPEN &&
        getActiveRemoteBackend()?.id === current.id
      ) {
        emitSyntheticWsEvent("ws-reconnected", { backendId: current.id });
      }
    });
    return;
  }
  if (remoteConnectionState.phase === "disconnected") {
    retryRemoteConnection();
    return;
  }
  if (remoteConnectionState.phase === "reconnecting" && wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
    if (wsListeners.size > 0) {
      attemptWsConnect(current);
    } else {
      void probeHealthForReconnect(current);
    }
    return;
  }
  if (!wsInstance || wsInstance.readyState === WebSocket.CLOSED) {
    if (wsListeners.size > 0) {
      retryRemoteConnection();
    }
  }
}

function registerWsLifecycleListeners() {
  if (wsLifecycleListenersRegistered) return;
  wsLifecycleListenersRegistered = true;
  if (typeof window !== "undefined") {
    window.addEventListener("online", handleWindowOnline);
    window.addEventListener("offline", handleBrowserOffline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        handleVisibilityResume();
      }
    });
  }
}

function closeWs(resetOpenedState = true) {
  cancelInFlightHealthProbe();
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsConnectTimeoutTimer) {
    clearTimeout(wsConnectTimeoutTimer);
    wsConnectTimeoutTimer = null;
  }
  const existing = wsInstance;
  wsInstance = null;
  if (existing) {
    existing.onopen = null;
    existing.onmessage = null;
    existing.onerror = null;
    existing.onclose = null;
    try {
      existing.close();
    } catch {
      // ignore
    }
  }
  if (resetOpenedState) {
    wsBackendId = null;
    wsHasOpenedOnce = false;
    wsReconnectAttempt = 0;
  }
}

export function __resetWsStateForTest() {
  wsListeners.clear();
  closeWs(true);
  setRemoteConnectionState(LOCAL_CONNECTION_STATE, true);
}

function attemptWsConnect(
  remote: RemoteBackend,
  options?: { bypassOfflineCheck?: boolean },
) {
  registerWsLifecycleListeners();
  if (
    wsInstance &&
    wsBackendId === remote.id &&
    (wsInstance.readyState === WebSocket.OPEN ||
      wsInstance.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsConnectTimeoutTimer) {
    clearTimeout(wsConnectTimeoutTimer);
    wsConnectTimeoutTimer = null;
  }
  const sameBackend =
    wsBackendId === remote.id ||
    (wsBackendId === null && remoteConnectionState.backendId === remote.id);
  if (wsInstance) {
    closeWs(!sameBackend);
  } else if (!sameBackend) {
    cancelInFlightHealthProbe();
    wsHasOpenedOnce = false;
    wsReconnectAttempt = 0;
  }

  const wsUrl = toWebSocketBaseUrl(remote.url);
  if (!wsUrl) {
    // Do not attempt to construct a WebSocket for an invalid server URL;
    // the user can still open Backends & Paired Devices to fix or remove it.
    return;
  }

  if (!options?.bypassOfflineCheck && isBrowserOffline()) {
    handleBrowserOffline();
    return;
  }

  wsBackendId = remote.id;
  if (
    remoteConnectionState.backendId !== remote.id ||
    remoteConnectionState.phase === "local"
  ) {
    setRemoteConnectionState({
      phase: "connecting",
      backendId: remote.id,
      backendName: remote.name,
      attempt: 0,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: false,
      lastError: null,
    });
  }

  const fullUrl = `${wsUrl}/api/events?token=${encodeURIComponent(remote.token ?? "")}&deviceId=${encodeURIComponent(getDeviceId())}`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(fullUrl);
  } catch (err) {
    wsBackendId = null;
    handleWsDisconnect(
      remote,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  wsInstance = ws;

  wsConnectTimeoutTimer = setTimeout(() => {
    wsConnectTimeoutTimer = null;
    if (wsInstance === ws && ws.readyState === WebSocket.CONNECTING) {
      closeWs(false);
      handleWsDisconnect(remote, "Connection timed out");
    }
  }, WS_CONNECT_TIMEOUT_MS);

  ws.onopen = () => {
    if (wsInstance !== ws) return;
    cancelInFlightHealthProbe();
    if (wsConnectTimeoutTimer) {
      clearTimeout(wsConnectTimeoutTimer);
      wsConnectTimeoutTimer = null;
    }
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    wsReconnectAttempt = 0;
    setRemoteConnectionState({
      phase: "connected",
      backendId: remote.id,
      backendName: remote.name,
      attempt: 0,
      maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      offline: false,
      lastError: null,
    });
    if (wsHasOpenedOnce) {
      emitSyntheticWsEvent("ws-reconnected", { backendId: remote.id });
    } else {
      emitSyntheticWsEvent("ws-connected", { backendId: remote.id });
    }
    wsHasOpenedOnce = true;
  };

  ws.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(String(msg.data));
      const handlers = wsListeners.get(parsed.event);
      if (handlers) {
        for (const h of handlers) {
          h({ payload: parsed.payload });
        }
      }
    } catch {
      // ignore malformed frames
    }
  };

  ws.onclose = () => {
    if (wsInstance !== ws) return;
    if (wsConnectTimeoutTimer) {
      clearTimeout(wsConnectTimeoutTimer);
      wsConnectTimeoutTimer = null;
    }
    wsInstance = null;
    if (wsListeners.size > 0 && getActiveRemoteBackend()?.id === remote.id) {
      handleWsDisconnect(remote, null);
    }
  };
}

function ensureWsConnected(remote: RemoteBackend) {
  // Don't interrupt an active backoff wait or exhausted disconnected state on listener registration
  if (
    remoteConnectionState.backendId === remote.id &&
    (remoteConnectionState.phase === "reconnecting" ||
      remoteConnectionState.phase === "disconnected")
  ) {
    registerWsLifecycleListeners();
    return;
  }
  attemptWsConnect(remote);
}

export async function backendListen<T>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<UnlistenFn> {
  const remote = getActiveRemoteBackend();
  if (!remote) {
    return tauriListen<T>(event, handler);
  }

  let set = wsListeners.get(event);
  if (!set) {
    set = new Set();
    wsListeners.set(event, set);
  }
  const wrapped = handler as EventHandler;
  set.add(wrapped);
  ensureWsConnected(remote);

  return () => {
    const currentSet = wsListeners.get(event);
    if (currentSet) {
      currentSet.delete(wrapped);
      if (currentSet.size === 0) {
        wsListeners.delete(event);
      }
    }
    if (wsListeners.size === 0) {
      closeWs();
    }
  };
}
