import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWsStateForTest,
  backendInvoke,
  backendListen,
  checkRemoteConnectionHealth,
  extractPairingParams,
  formatVersionBadge,
  getActiveBackendId,
  getActiveRemoteBackend,
  getDeviceId,
  getRemoteConnectionState,
  isValidServerUrl,
  listRemoteBackends,
  listRemoteDevices,
  MAX_REMOTE_RECONNECT_ATTEMPTS,
  pairRemoteBackend,
  refreshRemoteBackendInfo,
  REMOTE_RECONNECT_DELAYS_MS,
  removeRemoteBackend,
  renameRemoteDevice,
  retryRemoteConnection,
  setActiveBackendId,
  subscribeRemoteConnectionState,
  toWebSocketBaseUrl,
  updateRemoteBackend,
  validateServerUrl,
} from "./backend";
import {
  clearAllCachedSessionMessages,
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "./utils/sessionMessagesCache";

describe("backend transport & device pairing", () => {
  beforeEach(() => {
    __resetWsStateForTest();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("persists a stable deviceId in localStorage", () => {
    const id1 = getDeviceId();
    const id2 = getDeviceId();
    expect(id1).toBeTruthy();
    expect(id1).toBe(id2);
  });

  it("pairs with a remote server and sends Bearer token + X-Helix-Device-Id headers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token: "tok-123",
        deviceId: getDeviceId(),
        deviceName: "Laptop",
        os: "linux",
        version: "0.1.0",
      }),
    });

    const backend = await pairRemoteBackend(
      "http://100.64.0.10:7878/",
      "ABCD-1234",
      "Laptop",
      "Linux Server",
    );

    expect(backend.url).toBe("http://100.64.0.10:7878");
    expect(backend.name).toBe("Linux Server");
    expect(getActiveRemoteBackend()?.token).toBe("tok-123");

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ id: "p1", name: "Proj" }]),
    });

    const projects = await backendInvoke<Array<{ id: string }>>("list_projects");
    expect(projects).toHaveLength(1);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://100.64.0.10:7878/api/rpc/list_projects",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer tok-123",
          "X-Helix-Device-Id": getDeviceId(),
        }),
      }),
    );

    removeRemoteBackend(backend.id);
    expect(getActiveRemoteBackend()).toBeNull();
  });

  it("extracts pairing code and optional server url from query string", () => {
    expect(extractPairingParams("")).toBeNull();
    expect(extractPairingParams("?foo=bar")).toBeNull();
    expect(extractPairingParams("?pair=ABCD-1234")).toEqual({
      code: "ABCD-1234",
    });
    expect(
      extractPairingParams("?pair=WXYZ-9999&url=https%3A%2F%2Fhost.ts.net"),
    ).toEqual({
      code: "WXYZ-9999",
      url: "https://host.ts.net",
    });
  });

  it("emits ws-reconnected on WebSocket reconnect and on visibilitychange when open", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token: "tok-ws",
        deviceId: getDeviceId(),
        deviceName: "Laptop",
        os: "linux",
        version: "0.1.0",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const sockets: Array<{
      readyState: number;
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      close: () => void;
    }> = [];
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const backend = await pairRemoteBackend(
      "http://100.64.0.10:7878",
      "ABCD-1234",
      "Laptop",
    );

    const connectedHandler = vi.fn();
    const reconnectHandler = vi.fn();
    const unlistenConnected = await backendListen(
      "ws-connected",
      connectedHandler,
    );
    const unlisten = await backendListen("ws-reconnected", reconnectHandler);
    expect(sockets).toHaveLength(1);

    // Initial open fires ws-connected, and does NOT fire ws-reconnected
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(connectedHandler).toHaveBeenCalledTimes(1);
    expect(reconnectHandler).not.toHaveBeenCalled();

    // Server-pushed ws-reconnected lag frame triggers reconnectHandler
    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: "ws-reconnected",
        payload: { lagged: 7 },
      }),
    });
    expect(reconnectHandler).toHaveBeenCalledTimes(1);
    expect(reconnectHandler).toHaveBeenLastCalledWith({
      payload: { lagged: 7 },
    });

    // Visibility resume while open verifies health before firing ws-reconnected
    fetchMock.mockResolvedValueOnce({ ok: true });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(reconnectHandler).toHaveBeenCalledTimes(2);
    });

    // Close -> scheduled reconnect -> second open fires ws-reconnected (and not ws-connected again)
    sockets[0].readyState = 3;
    sockets[0].onclose?.();
    vi.advanceTimersByTime(2000);
    expect(sockets).toHaveLength(2);
    sockets[1].readyState = 1;
    sockets[1].onopen?.();
    expect(connectedHandler).toHaveBeenCalledTimes(1);
    expect(reconnectHandler).toHaveBeenCalledTimes(3);

    unlistenConnected();
    unlisten();
    removeRemoteBackend(backend.id);
    vi.useRealTimers();
  });

  it("delivers app-control-request events over WebSocket and sends respond_app_control over HTTP RPC", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          token: "tok-appctrl",
          os: "linux",
          version: "0.1.0",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => "null",
      });
    vi.stubGlobal("fetch", fetchMock);

    const sockets: Array<{
      readyState: number;
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      close: () => void;
    }> = [];
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const backend = await pairRemoteBackend(
      "http://100.64.0.10:7878",
      "ABCD-1234",
      "Remote Browser",
    );

    const received: unknown[] = [];
    const unlisten = await backendListen("app-control-request", (evt) => {
      received.push(evt.payload);
    });
    expect(sockets).toHaveLength(1);

    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: "app-control-request",
        payload: {
          requestId: "req-ws-1",
          sessionId: "sess-1",
          action: "app_set_theme",
          params: { theme: "light" },
        },
      }),
    });

    expect(received).toEqual([
      {
        requestId: "req-ws-1",
        sessionId: "sess-1",
        action: "app_set_theme",
        params: { theme: "light" },
      },
    ]);

    await backendInvoke("respond_app_control", {
      requestId: "req-ws-1",
      ok: true,
      result: { theme: "light" },
      errorCode: null,
      errorMessage: null,
    });

    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://100.64.0.10:7878/api/rpc/respond_app_control",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "req-ws-1",
          ok: true,
          result: { theme: "light" },
          errorCode: null,
          errorMessage: null,
        }),
      }),
    );

    unlisten();
    removeRemoteBackend(backend.id);
  });

  it("dispatches helix-remote-auth-expired when remote RPC returns 401", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token: "tok-stale",
        deviceId: getDeviceId(),
        deviceName: "Browser",
        os: "linux",
        version: "0.1.39",
      }),
    });

    const backend = await pairRemoteBackend(
      "http://192.168.1.189:7878",
      "AAAA-BBBB",
      "Browser",
    );

    const expiredEvents: Array<{ backendId: string; url: string }> = [];
    const listener = (e: Event) => {
      expiredEvents.push(
        (e as CustomEvent<{ backendId: string; url: string }>).detail,
      );
    };
    window.addEventListener("helix-remote-auth-expired", listener);

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: "unauthorized" }),
    });

    await expect(backendInvoke("detect_installed_agents")).rejects.toThrow(
      "Remote authentication failed (401). Re-pair this device.",
    );
    expect(expiredEvents).toEqual([
      { backendId: backend.id, url: "http://192.168.1.189:7878" },
    ]);

    window.removeEventListener("helix-remote-auth-expired", listener);
    removeRemoteBackend(backend.id);
  });

  it("formats version badges and refreshes remote backend version from /api/health", async () => {
    expect(formatVersionBadge("0.2.5")).toBe("v0.2.5");
    expect(formatVersionBadge("v0.2.5")).toBe("v0.2.5");
    expect(formatVersionBadge("  ")).toBeNull();
    expect(formatVersionBadge(undefined)).toBeNull();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token: "tok-ver",
        deviceId: getDeviceId(),
        deviceName: "Laptop",
        os: "linux",
        version: "0.1.0",
      }),
    });

    const paired = await pairRemoteBackend(
      "http://100.64.0.20:7878",
      "CODE-1111",
      "Laptop",
      "Worker Box",
    );
    expect(paired.version).toBe("0.1.0");

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: "ok",
        os: "linux",
        arch: "x86_64",
        version: "0.2.0",
      }),
    });

    const refreshed = await refreshRemoteBackendInfo(paired);
    expect(refreshed?.version).toBe("0.2.0");
    expect(listRemoteBackends()[0]?.version).toBe("0.2.0");

    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await refreshRemoteBackendInfo(paired)).toBeNull();
  });

  it("validates http:// and https:// server URLs and rejects missing schemes", () => {
    expect(validateServerUrl("http://192.168.1.10:7878/")).toEqual({
      ok: true,
      normalizedUrl: "http://192.168.1.10:7878",
      hostname: "192.168.1.10",
    });
    expect(validateServerUrl("https://helix.example.com/api")).toEqual({
      ok: true,
      normalizedUrl: "https://helix.example.com/api",
      hostname: "helix.example.com",
    });
    expect(isValidServerUrl("http://localhost:7878")).toBe(true);
    expect(toWebSocketBaseUrl("http://100.64.0.10:7878/")).toBe(
      "ws://100.64.0.10:7878",
    );
    expect(toWebSocketBaseUrl("https://helix.example.com")).toBe(
      "wss://helix.example.com",
    );

    const invalidInputs = [
      "",
      "   ",
      "myserver",
      "myserver:7878",
      "localhost:7878",
      "192.168.1.10:7878",
      "ftp://192.168.1.10:7878",
      "ws://192.168.1.10:7878",
      "http://",
      "http://:7878",
      "http://my server:7878",
      "http://192.168.1.10:7878/?pair=ABCD",
    ];
    for (const bad of invalidInputs) {
      expect(validateServerUrl(bad).ok).toBe(false);
      expect(isValidServerUrl(bad)).toBe(false);
      expect(toWebSocketBaseUrl(bad)).toBeNull();
    }
  });

  it("rejects invalid server URLs without http:// in pairRemoteBackend and never persists them", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      pairRemoteBackend("192.168.1.10:7878", "ABCD-1234", "Desktop", "Broken"),
    ).rejects.toThrow(/http:\/\/ or https:\/\//i);

    await expect(
      pairRemoteBackend("myserver", "ABCD-1234", "Desktop", "Broken"),
    ).rejects.toThrow(/http:\/\/ or https:\/\//i);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(listRemoteBackends()).toEqual([]);
    expect(getActiveRemoteBackend()).toBeNull();
  });

  it("rejects non-JSON/HTML 200 OK pairing responses without a token and never persists them", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token '<'");
      },
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      pairRemoteBackend(
        "http://192.168.1.10:7878",
        "ABCD-1234",
        "Desktop",
        "SPA Fallback",
      ),
    ).rejects.toThrow(/valid pairing token/i);

    expect(listRemoteBackends()).toEqual([]);
    expect(getActiveRemoteBackend()).toBeNull();
  });

  it("defensively loads corrupted persisted remote backends and rejects invalid device list payloads", async () => {
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        null,
        "garbage",
        { name: "missing-id" },
        {
          id: "remote-bad",
          name: "Bad Server",
          url: "myserver:7878",
          token: undefined,
          version: 123,
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-bad");

    const loaded = listRemoteBackends();
    expect(loaded).toEqual([
      {
        id: "remote-bad",
        name: "Bad Server",
        url: "myserver:7878",
        token: "",
      },
    ]);
    expect(formatVersionBadge(123 as unknown as string)).toBeNull();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Invalid persisted URL never fires fetch or constructs a throwing WebSocket
    await expect(listRemoteDevices(loaded[0])).rejects.toThrow(
      /invalid server url/i,
    );
    await expect(backendInvoke("list_projects")).rejects.toThrow(
      /invalid server url/i,
    );
    expect(await refreshRemoteBackendInfo(loaded[0])).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const wsConstructor = vi.fn(() => {
      throw new SyntaxError("Invalid WebSocket URL");
    });
    vi.stubGlobal("WebSocket", wsConstructor);
    const unlisten = await backendListen("session-updated", vi.fn());
    expect(wsConstructor).not.toHaveBeenCalled();
    unlisten();

    // Even for a valid URL, if the server returns HTML/object instead of an array, reject cleanly
    const validBackend = {
      id: "remote-ok",
      name: "OK Server",
      url: "http://100.64.0.10:7878",
      token: "tok",
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ not: "an array" }),
    });
    await expect(listRemoteDevices(validBackend)).rejects.toThrow(
      /invalid device list/i,
    );
  });

  it("updates a remote backend URL only after strict URL validation", () => {
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-bad",
          name: "Bad Server",
          url: "myserver:7878",
          token: "tok-1",
          os: "linux",
        },
      ]),
    );

    expect(() =>
      updateRemoteBackend("remote-bad", { url: "still-no-scheme:7878" }),
    ).toThrow(/http:\/\/ or https:\/\//i);
    expect(listRemoteBackends()[0].url).toBe("myserver:7878");

    const updated = updateRemoteBackend("remote-bad", {
      name: "Fixed Server",
      url: "http://myserver:7878/",
    });
    expect(updated.url).toBe("http://myserver:7878");
    expect(updated.name).toBe("Fixed Server");
    expect(listRemoteBackends()[0].url).toBe("http://myserver:7878");
  });
});

describe("renameRemoteDevice", () => {
  const validBackend = {
    id: "remote-ok",
    name: "OK Server",
    url: "http://100.64.0.10:7878",
    token: "tok-123",
  };

  it("PATCHes /api/devices/{id} with { deviceName } and auth headers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        id: "dev-1",
        device_id: "dev-abc",
        device_name: "Renamed Laptop",
        created_at: "2026-01-01T00:00:00Z",
        last_seen_at: "2026-01-02T00:00:00Z",
      }),
    });

    const result = await renameRemoteDevice(validBackend, "dev-1", "Renamed Laptop");

    expect(result.device_name).toBe("Renamed Laptop");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://100.64.0.10:7878/api/devices/dev-1",
      expect.objectContaining({
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-123",
          "X-Helix-Device-Id": expect.any(String),
        },
        body: JSON.stringify({ deviceName: "Renamed Laptop" }),
      }),
    );
  });

  it("throws when the server returns an error", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: "Paired device not found" }),
    });

    await expect(
      renameRemoteDevice(validBackend, "dev-missing", "Any Name"),
    ).rejects.toThrow("Paired device not found");
  });

  it("throws on invalid server URL", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      renameRemoteDevice({ ...validBackend, url: "no-scheme:7878" }, "dev-1", "Name"),
    ).rejects.toThrow(/invalid server url/i);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("remote connection state machine", () => {
  interface TestSocket {
    readyState: number;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    onmessage: ((e: { data: string }) => void) | null;
    close: () => void;
  }

  function installMockWebSocket() {
    const sockets: TestSocket[] = [];
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    return sockets;
  }

  function seedRemoteBackend(name = "windows (100.117.71.85)") {
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-win",
          name,
          url: "http://100.117.71.85:7878",
          token: "tok-win",
          os: "windows",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-win");
  }

  beforeEach(() => {
    __resetWsStateForTest();
    localStorage.clear();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    __resetWsStateForTest();
    vi.unstubAllGlobals();
  });

  it("bounds auto-reconnect to 3 attempts with backoff, stops hammering, and recovers on manual retry", async () => {
    vi.useFakeTimers();
    try {
      const sockets = installMockWebSocket();
      seedRemoteBackend();

      const transitions: Array<{ phase: string; attempt: number }> = [];
      const unsub = subscribeRemoteConnectionState(() => {
        const s = getRemoteConnectionState();
        transitions.push({ phase: s.phase, attempt: s.attempt });
      });

      const reconnectHandler = vi.fn();
      const unlisten = await backendListen("ws-reconnected", reconnectHandler);
      expect(sockets).toHaveLength(1);
      expect(getRemoteConnectionState().phase).toBe("connecting");

      // Initial open -> connected
      sockets[0].readyState = 1;
      sockets[0].onopen?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "connected",
        backendId: "remote-win",
        backendName: "windows (100.117.71.85)",
        attempt: 0,
        maxAttempts: MAX_REMOTE_RECONNECT_ATTEMPTS,
      });

      // Drop -> attempt 1/3 scheduled at REMOTE_RECONNECT_DELAYS_MS[0] (1500ms)
      sockets[0].readyState = 3;
      sockets[0].onclose?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
        maxAttempts: 3,
      });

      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[0]);
      expect(sockets).toHaveLength(2);

      // Attempt 1 fails -> attempt 2/3 scheduled at 3000ms
      sockets[1].readyState = 3;
      sockets[1].onclose?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 2,
        maxAttempts: 3,
      });

      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[1] - 1);
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(3);

      // Attempt 2 fails -> attempt 3/3 scheduled at 5000ms
      sockets[2].readyState = 3;
      sockets[2].onclose?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 3,
        maxAttempts: 3,
      });

      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[2]);
      expect(sockets).toHaveLength(4);

      // Attempt 3 fails -> exhausted -> disconnected, no more timers
      sockets[3].readyState = 3;
      sockets[3].onclose?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "disconnected",
        attempt: 3,
        maxAttempts: 3,
        offline: false,
      });

      // Long idle wait does not spawn any additional sockets
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(4);

      // Manual Retry resets to 1/3 and immediately attempts reconnect
      retryRemoteConnection();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
        maxAttempts: 3,
      });
      expect(sockets).toHaveLength(5);

      // Recovery on open -> connected + ws-reconnected
      sockets[4].readyState = 1;
      sockets[4].onopen?.();
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "connected",
        attempt: 0,
      });
      expect(reconnectHandler).toHaveBeenCalledTimes(1);
      expect(transitions.some((t) => t.phase === "disconnected")).toBe(true);

      unlisten();
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles offline/online and visibilitychange recovery cleanly, including zombie socket health check", async () => {
    vi.useFakeTimers();
    try {
      const sockets = installMockWebSocket();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      seedRemoteBackend();

      const reconnectHandler = vi.fn();
      const unlisten = await backendListen("ws-reconnected", reconnectHandler);
      sockets[0].readyState = 1;
      sockets[0].onopen?.();
      expect(getRemoteConnectionState().phase).toBe("connected");

      // Going offline transitions immediately to disconnected (offline: true) without burning retries
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event("offline"));
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "disconnected",
        offline: true,
      });
      vi.advanceTimersByTime(30_000);
      expect(sockets).toHaveLength(1);

      // Coming back online automatically kicks off a fresh reconnect (1/3)
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
      });
      window.dispatchEvent(new Event("online"));
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
        offline: false,
      });
      expect(sockets).toHaveLength(2);
      sockets[1].readyState = 1;
      sockets[1].onopen?.();
      expect(getRemoteConnectionState().phase).toBe("connected");
      expect(reconnectHandler).toHaveBeenCalledTimes(1);

      // Returning from background with a zombie OPEN socket whose /api/health fails enters reconnecting
      // and does NOT emit a premature ws-reconnected before health confirmation
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => {
        expect(getRemoteConnectionState()).toMatchObject({
          phase: "reconnecting",
          attempt: 1,
        });
      });
      expect(reconnectHandler).toHaveBeenCalledTimes(1);

      // Exhaust remaining attempts -> disconnected
      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[0]);
      sockets[2].onclose?.();
      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[1]);
      sockets[3].onclose?.();
      vi.advanceTimersByTime(REMOTE_RECONNECT_DELAYS_MS[2]);
      sockets[4].onclose?.();
      expect(getRemoteConnectionState().phase).toBe("disconnected");

      // Returning to foreground from disconnected auto-triggers a fresh reconnect attempt
      document.dispatchEvent(new Event("visibilitychange"));
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
      });
      expect(sockets).toHaveLength(6);
      sockets[5].readyState = 1;
      sockets[5].onopen?.();
      expect(getRemoteConnectionState().phase).toBe("connected");

      unlisten();
    } finally {
      vi.useRealTimers();
    }
  });

  it("transitions to reconnecting on remote RPC network failure without false disconnects on local Tauri mode", async () => {
    vi.useFakeTimers();
    try {
      const sockets = installMockWebSocket();
      const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("NetworkError"));
      vi.stubGlobal("fetch", fetchMock);
      seedRemoteBackend();

      const unlisten = await backendListen("session-updated", vi.fn());
      sockets[0].readyState = 1;
      sockets[0].onopen?.();
      expect(getRemoteConnectionState().phase).toBe("connected");

      await expect(backendInvoke("list_projects")).rejects.toThrow("NetworkError");
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
      });

      unlisten();

      // Switch to local embedded Tauri mode: never reports disconnected even when offline
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      removeRemoteBackend("remote-win");
      expect(getRemoteConnectionState().phase).toBe("local");

      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event("offline"));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(await checkRemoteConnectionHealth()).toBe(true);
      expect(getRemoteConnectionState().phase).toBe("local");
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.useRealTimers();
    }
  });

  it("ignores stale in-flight health probe failures when a new WebSocket opens or backend switches", async () => {
    const sockets = installMockWebSocket();
    let rejectFirstProbe!: (err: unknown) => void;
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        rejectFirstProbe = rej;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-a",
          name: "Server A",
          url: "http://100.117.71.85:7878",
          token: "tok-a",
        },
        {
          id: "remote-b",
          name: "Server B",
          url: "http://100.117.71.86:7878",
          token: "tok-b",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-a");

    const unlisten = await backendListen("session-updated", vi.fn());
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(getRemoteConnectionState().phase).toBe("connected");

    // Start a health probe that stays in flight
    const probe1 = checkRemoteConnectionHealth();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Socket drops and immediately recovers with a brand-new healthy socket while probe1 is still in flight
    sockets[0].readyState = 3;
    sockets[0].onclose?.();
    retryRemoteConnection();
    expect(sockets).toHaveLength(2);
    expect(capturedSignal?.aborted).toBe(true);
    sockets[1].readyState = 1;
    sockets[1].onopen?.();
    expect(getRemoteConnectionState().phase).toBe("connected");

    // Now the stale probe1 rejects — must NOT tear down sockets[1] or change phase
    rejectFirstProbe(new TypeError("Stale network failure"));
    await probe1;
    expect(sockets[1].readyState).toBe(1);
    expect(getRemoteConnectionState()).toMatchObject({
      phase: "connected",
      backendId: "remote-a",
    });

    // Backend switch while a new health probe is in flight aborts and isolates it
    let rejectSecondProbe!: (err: unknown) => void;
    let secondSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      secondSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        rejectSecondProbe = rej;
      });
    });
    const probe2 = checkRemoteConnectionHealth();
    setActiveBackendId("remote-b");
    expect(secondSignal?.aborted).toBe(true);
    expect(getRemoteConnectionState()).toMatchObject({
      phase: "connecting",
      backendId: "remote-b",
    });

    rejectSecondProbe(new TypeError("Aborted"));
    await probe2;
    expect(getRemoteConnectionState()).toMatchObject({
      phase: "connecting",
      backendId: "remote-b",
    });

    unlisten();
  });

  it("closes active WebSocket and resets connection state when removing or updating active remote backend URL", async () => {
    const sockets = installMockWebSocket();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Primary",
          url: "http://100.117.71.85:7878",
          token: "tok-1",
        },
        {
          id: "remote-2",
          name: "Backup",
          url: "http://100.117.71.86:7878",
          token: "tok-2",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    const unlisten = await backendListen("session-updated", vi.fn());
    expect(sockets).toHaveLength(1);
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(getRemoteConnectionState().phase).toBe("connected");

    // Simulate offline -> disconnected, then updating active backend URL resets back to connecting
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    window.dispatchEvent(new Event("offline"));
    expect(getRemoteConnectionState().phase).toBe("disconnected");

    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    updateRemoteBackend("remote-1", { url: "http://100.117.71.99:7878" });
    expect(getRemoteConnectionState()).toMatchObject({
      phase: "connecting",
      backendId: "remote-1",
      attempt: 0,
      offline: false,
    });

    // Re-open socket on remote-1, then remove active remote-1 -> closes WS and switches to remote-2
    retryRemoteConnection();
    const activeSocket = sockets[sockets.length - 1];
    activeSocket.readyState = 1;
    activeSocket.onopen?.();
    expect(getRemoteConnectionState().phase).toBe("connected");

    removeRemoteBackend("remote-1");
    expect(activeSocket.readyState).toBe(3);
    expect(getActiveBackendId()).toBe("remote-2");
    expect(getRemoteConnectionState()).toMatchObject({
      phase: "connecting",
      backendId: "remote-2",
    });

    // Removing the last remote backend resets cleanly to local state
    removeRemoteBackend("remote-2");
    expect(getActiveBackendId()).toBe("");
    expect(getRemoteConnectionState().phase).toBe("local");

    unlisten();
  });

  it("clears healthProbeInFlight after a healthy 200 OK check so subsequent checks issue fresh fetches and detect zombie sockets", async () => {
    const sockets = installMockWebSocket();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    seedRemoteBackend();

    const reconnectHandler = vi.fn();
    const unlisten = await backendListen("ws-reconnected", reconnectHandler);
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(getRemoteConnectionState().phase).toBe("connected");

    // First visibility resume: 200 OK health check succeeds and emits ws-reconnected
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(reconnectHandler).toHaveBeenCalledTimes(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getRemoteConnectionState().phase).toBe("connected");

    // Second visibility resume: must issue a fresh /api/health fetch and detect the failure
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(getRemoteConnectionState()).toMatchObject({
        phase: "reconnecting",
        attempt: 1,
      });
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reconnectHandler).toHaveBeenCalledTimes(1);

    unlisten();
  });

  it("invalidates cached session messages on backend switch, URL change, and backend removal without wiping on no-op active set", () => {
    clearAllCachedSessionMessages();
    const backends = [
      {
        id: "remote-a",
        name: "Server A",
        url: "http://192.168.1.10:7878",
        token: "tok-a",
      },
      {
        id: "remote-b",
        name: "Server B",
        url: "http://192.168.1.20:7878",
        token: "tok-b",
      },
    ];
    localStorage.setItem("helix_remote_backends", JSON.stringify(backends));
    localStorage.removeItem("helix_active_backend");
    // Without ACTIVE_BACKEND_KEY set in web mode, getActiveBackendId() defaults to remotes[0] ("remote-a")
    expect(getActiveBackendId()).toBe("remote-a");

    const msgA = [
      {
        id: "ma-1",
        session_id: "s1",
        role: "assistant" as const,
        content: "From Server A",
        created_at: "2026-12-29T00:00:00Z",
      },
    ];
    const msgB = [
      {
        id: "mb-1",
        session_id: "s1",
        role: "assistant" as const,
        content: "From Server B",
        created_at: "2026-12-29T00:00:00Z",
      },
    ];
    setCachedSessionMessages("remote-a", "s1", msgA);
    setCachedSessionMessages("remote-b", "s1", msgB);

    // Explicitly setting the already-active default backend does NOT wipe the cache
    setActiveBackendId("remote-a");
    expect(getCachedSessionMessages("remote-a", "s1")?.messages).toEqual(msgA);
    expect(getCachedSessionMessages("remote-b", "s1")?.messages).toEqual(msgB);

    // Renaming without changing URL keeps cached messages intact
    updateRemoteBackend("remote-a", { name: "Server A Renamed" });
    expect(getCachedSessionMessages("remote-a", "s1")?.messages).toEqual(msgA);

    // Changing URL invalidates cached messages for that backend only
    updateRemoteBackend("remote-a", { url: "http://192.168.1.99:7878" });
    expect(getCachedSessionMessages("remote-a", "s1")).toBeUndefined();
    expect(getCachedSessionMessages("remote-b", "s1")?.messages).toEqual(msgB);

    // Removing an inactive backend clears its cached messages without wiping the active backend's cache
    setCachedSessionMessages("remote-a", "s1", msgA);
    removeRemoteBackend("remote-b");
    expect(getCachedSessionMessages("remote-b", "s1")).toBeUndefined();
    expect(getCachedSessionMessages("remote-a", "s1")?.messages).toEqual(msgA);

    // Switching to a different backend ID clears all cached messages
    setActiveBackendId("other-backend");
    expect(getCachedSessionMessages("remote-a", "s1")).toBeUndefined();
    clearAllCachedSessionMessages();
  });
});
