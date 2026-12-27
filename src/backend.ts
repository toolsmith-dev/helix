import { convertFileSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { beginIpcTrace } from "./utils/perfMonitor";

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
  localStorage.setItem(ACTIVE_BACKEND_KEY, id);
  closeWs();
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
  const next = listRemoteBackends().filter((b) => b.id !== id);
  saveRemoteBackends(next);
  if (getActiveBackendId() === id) {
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
  if (getActiveBackendId() === id) {
    closeWs();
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

    const resp = await fetch(
      `${urlCheck.normalizedUrl}/api/rpc/${encodeURIComponent(command)}`,
      {
        method: "POST",
        headers: authHeaders(remote),
        body: JSON.stringify(args ?? {}),
      },
    );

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
        throw new Error(
          `RPC ${command} received a non-JSON response (${resp.status}). Verify the server URL in Backends & Paired Devices.`,
        );
      }
    }
    if (!resp.ok) {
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
    trace.finish();
    return parsed as T;
  } catch (err) {
    trace.finish(err);
    throw err;
  }
}

type EventHandler = (event: { payload: unknown }) => void;

const wsListeners = new Map<string, Set<EventHandler>>();
let wsInstance: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsBackendId: string | null = null;
let wsHasOpenedOnce = false;
let wsLifecycleListenersRegistered = false;

function emitSyntheticWsEvent(event: string, payload: unknown) {
  const handlers = wsListeners.get(event);
  if (!handlers) return;
  for (const h of handlers) {
    h({ payload });
  }
}

function handleResumeOrOnline() {
  if (wsListeners.size === 0) return;
  const current = getActiveRemoteBackend();
  if (!current) return;
  if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
    emitSyntheticWsEvent("ws-reconnected", { backendId: current.id });
    return;
  }
  if (!wsInstance || wsInstance.readyState === WebSocket.CLOSED) {
    ensureWsConnected(current);
  }
}

function registerWsLifecycleListeners() {
  if (wsLifecycleListenersRegistered) return;
  wsLifecycleListenersRegistered = true;
  if (typeof window !== "undefined") {
    window.addEventListener("online", handleResumeOrOnline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        handleResumeOrOnline();
      }
    });
  }
}

function closeWs(resetOpenedState = true) {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsInstance) {
    wsInstance.close();
    wsInstance = null;
  }
  wsBackendId = null;
  if (resetOpenedState) {
    wsHasOpenedOnce = false;
  }
}

export function __resetWsStateForTest() {
  wsListeners.clear();
  closeWs(true);
}

function ensureWsConnected(remote: RemoteBackend) {
  registerWsLifecycleListeners();
  if (
    wsInstance &&
    wsBackendId === remote.id &&
    (wsInstance.readyState === WebSocket.OPEN ||
      wsInstance.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  const sameBackend = wsBackendId === remote.id;
  closeWs(!sameBackend);

  const wsUrl = toWebSocketBaseUrl(remote.url);
  if (!wsUrl) {
    // Do not attempt to construct a WebSocket for an invalid server URL;
    // the user can still open Backends & Paired Devices to fix or remove it.
    return;
  }
  wsBackendId = remote.id;

  const fullUrl = `${wsUrl}/api/events?token=${encodeURIComponent(remote.token ?? "")}&deviceId=${encodeURIComponent(getDeviceId())}`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(fullUrl);
  } catch {
    wsBackendId = null;
    return;
  }
  wsInstance = ws;

  ws.onopen = () => {
    if (wsInstance !== ws) return;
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
    if (wsInstance === ws) {
      wsInstance = null;
      if (wsListeners.size > 0 && getActiveRemoteBackend()?.id === remote.id) {
        wsReconnectTimer = setTimeout(() => {
          const current = getActiveRemoteBackend();
          if (current) ensureWsConnected(current);
        }, 2000);
      }
    }
  };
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
