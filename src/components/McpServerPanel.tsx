import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Pencil,
  Plug,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import {
  cancelLocalOAuthLoopback,
  cancelMcpOAuth,
  completeMcpOAuth,
  createMcpServer,
  deleteMcpServer,
  disconnectMcpOAuth,
  listMcpOAuthStatuses,
  listMcpServers,
  listSecrets,
  openExternalBrowserUrl,
  startLocalOAuthLoopback,
  startMcpOAuth,
  updateMcpServer,
  upsertSecret,
} from "../api";
import type {
  McpOAuthConfig,
  McpOAuthStartResult,
  McpOAuthStateEvent,
  McpOAuthStatus,
  McpServer,
  McpTransport,
  SecretSummary,
} from "../types";
import {
  backendListen,
  isLocalBackend,
  isTauriEnv,
  validateServerUrl,
} from "../backend";
import KeyValueSecretsEditor, {
  kvObjectToRows,
  resolveKvRowsToRecord,
  type KvSecretRow,
} from "./KeyValueSecretsEditor";
import SecretFieldInput, { sanitizeSecretName } from "./SecretFieldInput";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Input } from "./ui/input";

interface McpPreset {
  id: string;
  label: string;
  name: string;
  transport: McpTransport;
  config: Record<string, unknown>;
}

const MCP_PRESETS: McpPreset[] = [
  {
    id: "custom",
    label: "Custom MCP Server",
    name: "",
    transport: "stdio",
    config: { command: "", args: [], env: {} },
  },
  {
    id: "filesystem",
    label: "Filesystem (npx)",
    name: "filesystem",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      env: {},
    },
  },
  {
    id: "github",
    label: "GitHub (npx)",
    name: "github",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "" },
    },
  },
  {
    id: "playwright",
    label: "Playwright Browser (npx)",
    name: "playwright",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      env: {},
    },
  },
  {
    id: "context7",
    label: "Context7 Docs (npx)",
    name: "context7",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: {},
    },
  },
  {
    id: "sequential-thinking",
    label: "Sequential Thinking (npx)",
    name: "sequential-thinking",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
      env: {},
    },
  },
  {
    id: "http-local",
    label: "Remote HTTP MCP",
    name: "remote-mcp",
    transport: "http",
    config: {
      url: "http://127.0.0.1:3000/mcp",
      headers: {},
    },
  },
  {
    id: "http-oauth",
    label: "Remote OAuth MCP",
    name: "remote-oauth-mcp",
    transport: "http",
    config: {
      url: "https://mcp.example.com/mcp",
      headers: {},
      oauth: {
        enabled: true,
      },
    },
  },
];

function parseOAuthConfig(cfg: Record<string, unknown>): McpOAuthConfig {
  const raw = cfg.oauth;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { enabled: false };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: Boolean(obj.enabled),
    clientId: typeof obj.clientId === "string" ? obj.clientId : "",
    clientSecret: typeof obj.clientSecret === "string" ? obj.clientSecret : "",
    scopes: typeof obj.scopes === "string" ? obj.scopes : "",
  };
}

function isServerOAuthEnabled(srv: McpServer): boolean {
  if (srv.transport !== "http") return false;
  return parseOAuthConfig(parseConfigObject(srv.config)).enabled;
}

function parseConfigObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore invalid JSON
  }
  return {};
}

interface McpServerPanelProps {
  onClose: () => void;
  onChanged?: () => void;
}

export default function McpServerPanel({
  onClose,
  onChanged,
}: McpServerPanelProps) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [presetId, setPresetId] = useState<string>("custom");
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [configJson, setConfigJson] = useState(
    JSON.stringify({ command: "", args: [], env: {} }, null, 2),
  );
  const [showJson, setShowJson] = useState(false);
  const [enabledByDefault, setEnabledByDefault] = useState(false);
  const [authMode, setAuthMode] = useState<"headers" | "oauth">("headers");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthPendingSecret, setOauthPendingSecret] = useState("");
  const [oauthScopes, setOauthScopes] = useState("");
  const [showAdvancedOAuth, setShowAdvancedOAuth] = useState(false);
  const [oauthStatuses, setOauthStatuses] = useState<
    Record<string, McpOAuthStatus>
  >({});
  const [activeOAuthFlow, setActiveOAuthFlow] = useState<{
    serverId: string;
    flowId: string;
    authorizationUrl: string;
    redirectUri: string;
    usesLocalLoopback: boolean;
    phase: string;
    message?: string | null;
    localLoopbackListenerId?: string | null;
  } | null>(null);
  const [manualCallbackInput, setManualCallbackInput] = useState("");
  const [oauthBusyServerId, setOauthBusyServerId] = useState<string | null>(
    null,
  );
  const activeFlowRef = useRef<{
    flowId: string;
    serverId: string;
    localLoopbackListenerId?: string | null;
  } | null>(null);
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [kvRows, setKvRows] = useState<KvSecretRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const loadSecrets = async () => {
    try {
      const list = await listSecrets();
      setSecrets(list);
    } catch {
      // ignore if secrets endpoint is unavailable in older mocks
    }
  };

  const loadOAuthStatuses = async () => {
    try {
      if (typeof listMcpOAuthStatuses !== "function") return;
      const list = await listMcpOAuthStatuses();
      if (!Array.isArray(list)) return;
      const map: Record<string, McpOAuthStatus> = {};
      for (const item of list) {
        map[item.mcpServerId] = item;
      }
      setOauthStatuses(map);
    } catch {
      // ignore if oauth endpoint is unavailable in older mocks
    }
  };

  const loadServers = async () => {
    try {
      const [list] = await Promise.all([
        listMcpServers(),
        loadSecrets(),
        loadOAuthStatuses(),
      ]);
      setServers(list);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    loadServers();
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    backendListen<McpOAuthStateEvent>("mcp-oauth-state", (event) => {
      if (!active) return;
      const payload = event.payload;
      if (
        payload.phase === "connected" ||
        payload.phase === "disconnected"
      ) {
        void loadOAuthStatuses();
        if (
          activeFlowRef.current &&
          activeFlowRef.current.serverId === payload.mcpServerId
        ) {
          activeFlowRef.current = null;
          setActiveOAuthFlow(null);
          setManualCallbackInput("");
        }
        onChanged?.();
      } else if (
        payload.phase === "failed" ||
        payload.phase === "cancelled"
      ) {
        if (payload.phase === "failed" && payload.message) {
          setError(payload.message);
        }
        if (
          activeFlowRef.current &&
          activeFlowRef.current.serverId === payload.mcpServerId
        ) {
          activeFlowRef.current = null;
          setActiveOAuthFlow(null);
        }
      } else if (
        activeFlowRef.current &&
        activeFlowRef.current.flowId === payload.flowId
      ) {
        setActiveOAuthFlow((prev) =>
          prev
            ? {
                ...prev,
                phase: payload.phase,
                message: payload.message ?? prev.message,
              }
            : prev,
        );
      }
    })
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // ignore listener setup error in tests
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [onChanged]);

  // Listen for Tauri local loopback callbacks when connected to a remote helix-server
  useEffect(() => {
    if (!isTauriEnv()) return;
    let unlisten: (() => void) | null = null;
    let active = true;
    listen<{ listenerId: string; callbackUrl: string }>(
      "local-oauth-loopback-callback",
      async (ev) => {
        if (!active) return;
        const current = activeFlowRef.current;
        if (
          !current ||
          !current.localLoopbackListenerId ||
          current.localLoopbackListenerId !== ev.payload.listenerId
        ) {
          return;
        }
        try {
          await completeMcpOAuth(current.flowId, ev.payload.callbackUrl);
          await loadOAuthStatuses();
          activeFlowRef.current = null;
          setActiveOAuthFlow(null);
          setManualCallbackInput("");
          onChanged?.();
        } catch (err) {
          setError(String(err));
        }
      },
    )
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // ignore outside Tauri
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [onChanged]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const resetForm = () => {
    setEditingId(null);
    setPresetId("custom");
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgsText("");
    setUrl("");
    setAuthMode("headers");
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthPendingSecret("");
    setOauthScopes("");
    setShowAdvancedOAuth(false);
    setConfigJson(JSON.stringify({ command: "", args: [], env: {} }, null, 2));
    setKvRows([]);
    setEnabledByDefault(false);
    setError(null);
  };

  const applyPreset = (id: string) => {
    setPresetId(id);
    const preset = MCP_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    if (preset.name) setName(preset.name);
    setTransport(preset.transport);
    if (preset.transport === "http") {
      setUrl(String(preset.config.url ?? ""));
      setCommand("");
      setArgsText("");
      setKvRows(kvObjectToRows(preset.config.headers));
      const oauth = parseOAuthConfig(preset.config);
      setAuthMode(oauth.enabled ? "oauth" : "headers");
      setOauthClientId(oauth.clientId ?? "");
      setOauthClientSecret(oauth.clientSecret ?? "");
      setOauthPendingSecret("");
      setOauthScopes(oauth.scopes ?? "");
      setShowAdvancedOAuth(false);
    } else {
      setCommand(String(preset.config.command ?? ""));
      const args = Array.isArray(preset.config.args)
        ? preset.config.args.map(String).join(" ")
        : "";
      setArgsText(args);
      setUrl("");
      setAuthMode("headers");
      setOauthClientId("");
      setOauthClientSecret("");
      setOauthPendingSecret("");
      setOauthScopes("");
      setShowAdvancedOAuth(false);
      setKvRows(kvObjectToRows(preset.config.env));
    }
    setConfigJson(JSON.stringify(preset.config, null, 2));
  };

  const syncQuickToJson = (
    nextTransport: McpTransport,
    nextCommand: string,
    nextArgsText: string,
    nextUrl: string,
    nextAuthMode: "headers" | "oauth" = authMode,
    nextClientId: string = oauthClientId,
    nextClientSecret: string = oauthClientSecret,
    nextScopes: string = oauthScopes,
  ) => {
    const existing = parseConfigObject(configJson);
    if (nextTransport === "http") {
      const updated: Record<string, unknown> = {
        ...existing,
        url: nextUrl.trim(),
        headers: existing.headers ?? {},
      };
      if (nextAuthMode === "oauth") {
        const oauthObj: Record<string, unknown> = { enabled: true };
        if (nextClientId.trim()) oauthObj.clientId = nextClientId.trim();
        if (nextClientSecret.trim())
          oauthObj.clientSecret = nextClientSecret.trim();
        if (nextScopes.trim()) oauthObj.scopes = nextScopes.trim();
        updated.oauth = oauthObj;
      } else {
        delete updated.oauth;
      }
      delete updated.command;
      delete updated.args;
      setConfigJson(JSON.stringify(updated, null, 2));
    } else {
      const parsedArgs = nextArgsText
        .trim()
        .split(/\s+/)
        .filter((s) => s.length > 0);
      const updated: Record<string, unknown> = {
        ...existing,
        command: nextCommand.trim(),
        args: parsedArgs,
        env: existing.env ?? {},
      };
      delete updated.url;
      delete updated.headers;
      delete updated.oauth;
      setConfigJson(JSON.stringify(updated, null, 2));
    }
  };

  const startEdit = (srv: McpServer) => {
    setEditingId(srv.id);
    setPresetId("custom");
    setName(srv.name);
    const tr: McpTransport = srv.transport === "http" ? "http" : "stdio";
    setTransport(tr);
    const cfg = parseConfigObject(srv.config);
    setCommand(typeof cfg.command === "string" ? cfg.command : "");
    setArgsText(
      Array.isArray(cfg.args) ? cfg.args.map(String).join(" ") : "",
    );
    setUrl(typeof cfg.url === "string" ? cfg.url : "");
    const oauth = parseOAuthConfig(cfg);
    setAuthMode(tr === "http" && oauth.enabled ? "oauth" : "headers");
    setOauthClientId(oauth.clientId ?? "");
    setOauthClientSecret(oauth.clientSecret ?? "");
    setOauthPendingSecret("");
    setOauthScopes(oauth.scopes ?? "");
    setShowAdvancedOAuth(
      Boolean(oauth.clientId || oauth.clientSecret || oauth.scopes),
    );
    setKvRows(kvObjectToRows(tr === "http" ? cfg.headers : cfg.env));
    setConfigJson(srv.config);
    setEnabledByDefault(srv.enabled_by_default);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError("Server name is required.");
      return;
    }
    let parsedCfg: Record<string, unknown>;
    try {
      const p = JSON.parse(configJson);
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        setError("Config must be a JSON object.");
        return;
      }
      parsedCfg = p as Record<string, unknown>;
    } catch (err) {
      setError(`Invalid JSON config: ${String(err)}`);
      return;
    }

    if (transport === "http") {
      const httpUrl = String(parsedCfg.url ?? "").trim();
      if (!httpUrl) {
        setError("HTTP MCP server requires a URL.");
        return;
      }
      const urlCheck = validateServerUrl(httpUrl);
      if (!urlCheck.ok) {
        setError(urlCheck.error);
        return;
      }
    }
    if (transport === "stdio" && !String(parsedCfg.command ?? "").trim()) {
      setError("Stdio MCP server requires a command.");
      return;
    }

    setIsSaving(true);
    try {
      const kvKey = transport === "http" ? "headers" : "env";
      let createdAnySecret = false;
      if (kvRows.length > 0) {
        const { record, createdSecret } = await resolveKvRowsToRecord(
          kvRows,
          sanitizeSecretName(name.trim() || "mcp"),
        );
        if (createdSecret) createdAnySecret = true;
        parsedCfg[kvKey] = record;
      }
      if (transport === "http" && authMode === "oauth") {
        let finalClientSecret = oauthClientSecret.trim();
        if (oauthPendingSecret.trim()) {
          const secName = sanitizeSecretName(
            `${name.trim() || "mcp"}-oauth-client-secret`,
          );
          await upsertSecret(secName, oauthPendingSecret.trim());
          finalClientSecret = `{{secret:${secName}}}`;
          createdAnySecret = true;
        }
        const oauthObj: Record<string, unknown> = { enabled: true };
        if (oauthClientId.trim()) oauthObj.clientId = oauthClientId.trim();
        if (finalClientSecret) oauthObj.clientSecret = finalClientSecret;
        if (oauthScopes.trim()) oauthObj.scopes = oauthScopes.trim();
        parsedCfg.oauth = oauthObj;
      } else if (transport === "http") {
        delete parsedCfg.oauth;
      }
      const normalizedJson = JSON.stringify(parsedCfg, null, 2);
      if (editingId) {
        await updateMcpServer(
          editingId,
          name.trim(),
          transport,
          normalizedJson,
          enabledByDefault,
        );
      } else {
        await createMcpServer(
          name.trim(),
          transport,
          normalizedJson,
          enabledByDefault,
        );
      }
      if (createdAnySecret) {
        await loadSecrets();
      }
      resetForm();
      await loadServers();
      onChanged?.();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleDefault = async (srv: McpServer) => {
    try {
      await updateMcpServer(
        srv.id,
        srv.name,
        srv.transport,
        srv.config,
        !srv.enabled_by_default,
      );
      await loadServers();
      onChanged?.();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleDelete = async (srv: McpServer) => {
    try {
      await deleteMcpServer(srv.id);
      if (editingId === srv.id) resetForm();
      await loadServers();
      onChanged?.();
    } catch (err) {
      setError(String(err));
    }
  };

  const openAuthUrl = async (authUrl: string) => {
    if (isTauriEnv()) {
      await openExternalBrowserUrl(authUrl);
    } else {
      window.open(authUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleStartOAuth = async (srv: McpServer) => {
    setError(null);
    setOauthBusyServerId(srv.id);
    let localListenerId: string | null = null;
    try {
      let redirectUri: string | undefined;
      if (isTauriEnv() && !isLocalBackend()) {
        // Tauri desktop connected to a remote helix-server: spin up client-side loopback listener.
        const loopback = await startLocalOAuthLoopback();
        localListenerId = loopback.listenerId;
        redirectUri = loopback.redirectUri;
      } else if (
        !isTauriEnv() &&
        typeof window !== "undefined" &&
        window.location?.protocol === "https:"
      ) {
        redirectUri = `${window.location.origin}/api/mcp/oauth/callback`;
      }

      const res: McpOAuthStartResult = await startMcpOAuth(srv.id, redirectUri);
      activeFlowRef.current = {
        flowId: res.flowId,
        serverId: srv.id,
        localLoopbackListenerId: localListenerId,
      };
      setActiveOAuthFlow({
        serverId: srv.id,
        flowId: res.flowId,
        authorizationUrl: res.authorizationUrl,
        redirectUri: res.redirectUri,
        usesLocalLoopback: res.usesLocalLoopback || Boolean(localListenerId),
        phase: "waiting",
        message: "Waiting for browser authorization…",
        localLoopbackListenerId: localListenerId,
      });
      setManualCallbackInput("");
      await openAuthUrl(res.authorizationUrl);
    } catch (err) {
      if (localListenerId) {
        void cancelLocalOAuthLoopback(localListenerId).catch(() => {});
      }
      setError(String(err));
    } finally {
      setOauthBusyServerId(null);
    }
  };

  const handleCompleteManualOAuth = async () => {
    if (!activeOAuthFlow || !manualCallbackInput.trim()) return;
    setError(null);
    setOauthBusyServerId(activeOAuthFlow.serverId);
    try {
      await completeMcpOAuth(
        activeOAuthFlow.flowId,
        manualCallbackInput.trim(),
      );
      if (activeOAuthFlow.localLoopbackListenerId) {
        void cancelLocalOAuthLoopback(
          activeOAuthFlow.localLoopbackListenerId,
        ).catch(() => {});
      }
      activeFlowRef.current = null;
      setActiveOAuthFlow(null);
      setManualCallbackInput("");
      await loadOAuthStatuses();
      onChanged?.();
    } catch (err) {
      setError(String(err));
    } finally {
      setOauthBusyServerId(null);
    }
  };

  const handleCancelOAuth = async () => {
    if (!activeOAuthFlow) return;
    const flow = activeOAuthFlow;
    activeFlowRef.current = null;
    setActiveOAuthFlow(null);
    setManualCallbackInput("");
    try {
      await cancelMcpOAuth(flow.flowId);
    } catch {
      // ignore cancel errors
    }
    if (flow.localLoopbackListenerId) {
      void cancelLocalOAuthLoopback(flow.localLoopbackListenerId).catch(
        () => {},
      );
    }
  };

  const handleDisconnectOAuth = async (srv: McpServer) => {
    setError(null);
    setOauthBusyServerId(srv.id);
    try {
      await disconnectMcpOAuth(srv.id);
      await loadOAuthStatuses();
      onChanged?.();
    } catch (err) {
      setError(String(err));
    } finally {
      setOauthBusyServerId(null);
    }
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="MCP Servers"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-4xl max-h-[92dvh] sm:max-h-[85dvh] flex flex-col rounded-xl border border-border bg-card text-card-foreground shadow-xl overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3.5 border-b border-border shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Plug className="h-4 w-4 text-primary shrink-0" />
            <h2 className="text-base font-semibold truncate">MCP Servers</h2>
            <span className="hidden sm:inline text-xs text-muted-foreground truncate">
              Global registry — enable per project or per chat
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close MCP Servers"
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-border">
          <div className="p-4 sm:p-5 space-y-3 md:overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">Configured Servers</h3>
              <span className="text-xs text-muted-foreground">
                {servers.length} total
              </span>
            </div>

            {servers.length === 0 ? (
              <div className="rounded-lg bg-muted/30 p-6 text-center space-y-1.5">
                <Plug className="h-5 w-5 text-muted-foreground/70 mx-auto" />
                <p className="text-xs font-medium text-foreground">
                  Connect external tools via MCP
                </p>
                <p className="text-xs text-muted-foreground">
                  Give agents access to local files, GitHub, databases, or custom
                  APIs. Pick a preset to get started.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {servers.map((srv) => {
                  const oauthEnabled = isServerOAuthEnabled(srv);
                  const oauthStatus = oauthStatuses[srv.id];
                  const statusKind = oauthStatus?.status ?? "not_connected";
                  const isFlowActive = activeOAuthFlow?.serverId === srv.id;
                  const isBusy = oauthBusyServerId === srv.id;

                  return (
                    <div
                      key={srv.id}
                      className="rounded-lg border border-border bg-background/60 p-3 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium truncate">
                              {srv.name}
                            </span>
                            <Badge variant="outline" className="text-[10px]">
                              {srv.transport}
                            </Badge>
                            {oauthEnabled && (
                              <Badge
                                variant={
                                  statusKind === "connected"
                                    ? "default"
                                    : "outline"
                                }
                                className={
                                  statusKind === "connected"
                                    ? "text-[10px] bg-emerald-600/90 hover:bg-emerald-600 text-white"
                                    : statusKind === "expired"
                                      ? "text-[10px] border-amber-500/60 text-amber-600 dark:text-amber-400"
                                      : "text-[10px] text-muted-foreground"
                                }
                              >
                                {statusKind === "connected"
                                  ? "OAuth Connected"
                                  : statusKind === "expired"
                                    ? "OAuth Expired"
                                    : "OAuth Not Connected"}
                              </Badge>
                            )}
                            {srv.enabled_by_default && (
                              <Badge className="text-[10px]">
                                Default (Quick Chats)
                              </Badge>
                            )}
                          </div>
                          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                            <input
                              type="checkbox"
                              checked={srv.enabled_by_default}
                              onChange={() => handleToggleDefault(srv)}
                            />
                            <span>Enable by default for Quick Chats</span>
                          </label>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {oauthEnabled && (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-7 px-2 text-xs gap-1"
                                disabled={isBusy}
                                aria-label={
                                  statusKind === "connected"
                                    ? `Reconnect ${srv.name}`
                                    : `Connect ${srv.name}`
                                }
                                onClick={() => handleStartOAuth(srv)}
                              >
                                {isBusy ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Link2 className="h-3 w-3" />
                                )}
                                {statusKind === "connected"
                                  ? "Reconnect"
                                  : "Connect"}
                              </Button>
                              {statusKind !== "not_connected" && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  disabled={isBusy}
                                  aria-label={`Disconnect ${srv.name}`}
                                  title="Disconnect OAuth"
                                  onClick={() => handleDisconnectOAuth(srv)}
                                >
                                  <Unlink className="h-3.5 w-3.5 text-muted-foreground" />
                                </Button>
                              )}
                            </>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={`Edit ${srv.name}`}
                            onClick={() => startEdit(srv)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={`Delete ${srv.name}`}
                            onClick={() => handleDelete(srv)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-destructive" />
                          </Button>
                        </div>
                      </div>

                      {isFlowActive && activeOAuthFlow && (
                        <div className="rounded-md border border-primary/30 bg-primary/5 p-2.5 space-y-2 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                              {activeOAuthFlow.message ||
                                "Waiting for browser authorization…"}
                            </span>
                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 text-[11px] gap-1"
                                onClick={() =>
                                  openAuthUrl(activeOAuthFlow.authorizationUrl)
                                }
                              >
                                <ExternalLink className="h-3 w-3" />
                                Open Login
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 text-[11px]"
                                onClick={handleCancelOAuth}
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Input
                              aria-label="Paste OAuth callback URL or code"
                              value={manualCallbackInput}
                              onChange={(e) =>
                                setManualCallbackInput(e.target.value)
                              }
                              placeholder="Fallback: paste redirected callback URL or code"
                              className="h-7 text-xs"
                            />
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 px-2.5 text-xs shrink-0"
                              disabled={!manualCallbackInput.trim() || isBusy}
                              onClick={handleCompleteManualOAuth}
                            >
                              Complete
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <form
            onSubmit={handleSubmit}
            className="p-5 pb-0 flex flex-col gap-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">
                {editingId ? "Edit MCP Server" : "Add MCP Server"}
              </h3>
              {editingId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={resetForm}
                >
                  Cancel edit
                </Button>
              )}
            </div>

            {!editingId && (
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Preset
                </label>
                <SearchableConfigSelect
                  ariaLabel="MCP Preset"
                  optionName="MCP Preset"
                  choices={MCP_PRESETS.map((p) => ({
                    value: p.id,
                    name: p.label,
                  }))}
                  value={presetId}
                  variant="form"
                  triggerClassName="text-sm"
                  onChange={applyPreset}
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Server Name
                </label>
                <Input
                  aria-label="MCP Server Name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. filesystem"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Transport
                </label>
                <SearchableConfigSelect
                  ariaLabel="MCP Transport"
                  optionName="MCP Transport"
                  choices={[
                    { value: "stdio", name: "stdio" },
                    { value: "http", name: "http" },
                  ]}
                  value={transport}
                  variant="form"
                  triggerClassName="text-sm"
                  onChange={(val) => {
                    const nextTr = val as McpTransport;
                    setTransport(nextTr);
                    syncQuickToJson(nextTr, command, argsText, url);
                  }}
                />
              </div>
            </div>

            {transport === "stdio" ? (
              <div className="space-y-2.5">
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Command
                  </label>
                  <Input
                    aria-label="MCP Command"
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      syncQuickToJson("stdio", e.target.value, argsText, url);
                    }}
                    placeholder="npx"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Arguments (space-separated)
                  </label>
                  <Input
                    aria-label="MCP Arguments"
                    value={argsText}
                    onChange={(e) => {
                      setArgsText(e.target.value);
                      syncQuickToJson("stdio", command, e.target.value, url);
                    }}
                    placeholder="-y @modelcontextprotocol/server-filesystem ."
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Server URL
                  </label>
                  <Input
                    aria-label="MCP URL"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      syncQuickToJson("http", command, argsText, e.target.value);
                    }}
                    placeholder="https://mcp.example.com/mcp"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Authentication
                  </label>
                  <SearchableConfigSelect
                    ariaLabel="MCP Authentication"
                    optionName="MCP Authentication"
                    choices={[
                      { value: "headers", name: "None / Custom Headers" },
                      { value: "oauth", name: "OAuth 2.1" },
                    ]}
                    value={authMode}
                    variant="form"
                    triggerClassName="text-sm"
                    onChange={(val) => {
                      const nextMode = val === "oauth" ? "oauth" : "headers";
                      setAuthMode(nextMode);
                      syncQuickToJson("http", command, argsText, url, nextMode);
                    }}
                  />
                </div>
                {authMode === "oauth" && (
                  <div className="rounded-md border border-border/80 bg-muted/20 p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        <KeyRound className="h-3.5 w-3.5 text-primary" />
                        Uses automatic discovery &amp; Dynamic Client Registration.
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAdvancedOAuth((s) => !s)}
                        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground shrink-0"
                      >
                        {showAdvancedOAuth ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                        Advanced
                      </button>
                    </div>
                    {showAdvancedOAuth && (
                      <div className="space-y-2 pt-1">
                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Client ID (optional)
                          </label>
                          <Input
                            aria-label="OAuth Client ID"
                            value={oauthClientId}
                            onChange={(e) => {
                              setOauthClientId(e.target.value);
                              syncQuickToJson(
                                "http",
                                command,
                                argsText,
                                url,
                                "oauth",
                                e.target.value,
                                oauthClientSecret,
                                oauthScopes,
                              );
                            }}
                            placeholder="Leave blank for Dynamic Client Registration"
                          />
                        </div>
                        <SecretFieldInput
                          label="Client Secret (optional)"
                          ariaLabel="OAuth Client Secret"
                          value={oauthClientSecret}
                          pendingValue={oauthPendingSecret}
                          onPendingValueChange={setOauthPendingSecret}
                          secrets={secrets}
                          suggestedName={sanitizeSecretName(
                            `${name || presetId || "mcp"}-oauth-client-secret`,
                          )}
                          placeholder="Leave blank for public PKCE client"
                          onChange={(nextVal) => {
                            setOauthClientSecret(nextVal);
                            syncQuickToJson(
                              "http",
                              command,
                              argsText,
                              url,
                              "oauth",
                              oauthClientId,
                              nextVal,
                              oauthScopes,
                            );
                          }}
                          onSecretCreated={loadSecrets}
                        />
                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Scopes (optional, space-separated)
                          </label>
                          <Input
                            aria-label="OAuth Scopes"
                            value={oauthScopes}
                            onChange={(e) => {
                              setOauthScopes(e.target.value);
                              syncQuickToJson(
                                "http",
                                command,
                                argsText,
                                url,
                                "oauth",
                                oauthClientId,
                                oauthClientSecret,
                                e.target.value,
                              );
                            }}
                            placeholder="Leave blank for server defaults"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <KeyValueSecretsEditor
              title={
                transport === "http" ? "HTTP Headers" : "Environment Variables"
              }
              keyPlaceholder={
                transport === "http" ? "Authorization" : "API_KEY"
              }
              valuePlaceholder={
                transport === "http" ? "Bearer …" : "Value"
              }
              rows={kvRows}
              secrets={secrets}
              secretNamePrefix={name || presetId || "mcp"}
              onChange={(nextRows) => {
                setKvRows(nextRows);
                const parsed = parseConfigObject(configJson);
                const kvKey = transport === "http" ? "headers" : "env";
                const rec: Record<string, string> = {};
                for (const r of nextRows) {
                  if (r.key.trim()) rec[r.key.trim()] = r.value;
                }
                parsed[kvKey] = rec;
                setConfigJson(JSON.stringify(parsed, null, 2));
              }}
              onSecretCreated={loadSecrets}
            />

            <div>
              <button
                type="button"
                onClick={() => setShowJson((s) => !s)}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                {showJson ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Advanced JSON Config
              </button>
              {showJson && (
                <textarea
                  aria-label="MCP JSON Config"
                  className="mt-1.5 w-full h-32 px-2.5 py-2 rounded-md border border-input bg-background font-mono text-xs"
                  value={configJson}
                  onChange={(e) => setConfigJson(e.target.value)}
                />
              )}
            </div>

            <label className="flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={enabledByDefault}
                onChange={(e) => setEnabledByDefault(e.target.checked)}
              />
              <span>Enable by default for Quick Chats (standalone chats)</span>
            </label>

            {error && <p className="text-xs text-destructive">{error}</p>}

            <div
              data-testid="mcp-submit-footer"
              className="sticky bottom-0 -mx-5 mt-auto flex justify-end gap-2 border-t border-border bg-card px-5 py-3 shadow-inner"
            >
              <Button type="submit" disabled={isSaving}>
                {isSaving
                  ? "Saving…"
                  : editingId
                    ? "Save Changes"
                    : "Add MCP Server"}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
