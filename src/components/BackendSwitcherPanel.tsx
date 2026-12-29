import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  Copy,
  Laptop,
  Pencil,
  Plus,
  QrCode,
  Server,
  Settings2,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import {
  formatVersionBadge,
  generateRemotePairingCode,
  getActiveBackendId,
  getActiveRemoteBackend,
  isTauriEnv,
  isValidServerUrl,
  listRemoteBackends,
  listRemoteDevices,
  pairRemoteBackend,
  refreshRemoteBackendInfo,
  removeRemoteBackend,
  revokeRemoteDevice,
  setActiveBackendId,
  updateRemoteBackend,
  validateServerUrl,
  type PairedDeviceInfo,
  type PairingCodeResponse,
  type RemoteBackend,
  renameRemoteDevice,
} from "../backend";
import { getAppVersion } from "../updater";
import {
  generateEmbeddedPairingCode,
  getEmbeddedServerStatus,
  listEmbeddedPairedDevices,
  renameEmbeddedPairedDevice,
  revokeEmbeddedPairedDevice,
  setEmbeddedServerConfig,
} from "../api";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import type {
  EmbeddedPairingCodeInfo,
  EmbeddedServerStatus,
} from "../types";

const PAIRING_POLL_INTERVAL_MS = 2000;

interface BackendSwitcherPanelProps {
  onClose: () => void;
  onBackendChanged: () => void;
}

export default function BackendSwitcherPanel({
  onClose,
  onBackendChanged,
}: BackendSwitcherPanelProps) {
  const { t } = useTranslation(["modals", "common"]);
  const [remotes, setRemotes] = useState<RemoteBackend[]>(() =>
    listRemoteBackends(),
  );
  const [activeId, setActiveId] = useState<string>(() => getActiveBackendId());
  const [localVersion, setLocalVersion] = useState<string | null>(null);

  // Add / Pair Remote Server modal state
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [url, setUrl] = useState(() =>
    isTauriEnv() ? "http://127.0.0.1:7878" : window.location.origin,
  );
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(() =>
    isTauriEnv() ? "Helix Desktop" : "Mobile / Web Browser",
  );
  const [serverName, setServerName] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);
  const [isPairing, setIsPairing] = useState(false);

  // Edit Remote Server modal state
  const [editingRemote, setEditingRemote] = useState<RemoteBackend | null>(
    null,
  );
  const [editUrl, setEditUrl] = useState("");
  const [editName, setEditName] = useState("");
  const [editModalError, setEditModalError] = useState<string | null>(null);

  // Main panel error
  const [error, setError] = useState<string | null>(null);

  // Active remote paired devices & pairing modal
  const [pairingInfo, setPairingInfo] = useState<PairingCodeResponse | null>(
    null,
  );
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [devices, setDevices] = useState<PairedDeviceInfo[]>([]);

  // Embedded server (Tauri desktop)
  const [embeddedStatus, setEmbeddedStatus] =
    useState<EmbeddedServerStatus | null>(null);
  const [isEmbeddedConfigOpen, setIsEmbeddedConfigOpen] = useState(false);
  const [embeddedHost, setEmbeddedHost] = useState("0.0.0.0");
  const [embeddedPort, setEmbeddedPort] = useState("7878");
  const [embeddedBusy, setEmbeddedBusy] = useState(false);
  const [embeddedPairing, setEmbeddedPairing] =
    useState<EmbeddedPairingCodeInfo | null>(null);
  const [embeddedDevices, setEmbeddedDevices] = useState<PairedDeviceInfo[]>(
    [],
  );
  const [copiedEmbeddedKey, setCopiedEmbeddedKey] = useState<string | null>(
    null,
  );
  const [renamingEmbeddedId, setRenamingEmbeddedId] = useState<string | null>(
    null,
  );
  const [newEmbeddedName, setNewEmbeddedName] = useState("");
  const [renamingRemoteId, setRenamingRemoteId] = useState<string | null>(
    null,
  );
  const [newRemoteName, setNewRemoteName] = useState("");
  const [newlyPairedNames, setNewlyPairedNames] = useState<string[]>([]);

  const isMountedRef = useRef(true);
  const embeddedDevicesReqIdRef = useRef(0);
  const remoteDevicesReqIdRef = useRef(0);
  const pairingBaselineIdsRef = useRef<Set<string> | null>(null);
  const activePairingModeRef = useRef<"embedded" | "remote" | null>(null);

  const activeRemote = getActiveRemoteBackend();
  const activeRemoteRef = useRef<RemoteBackend | null>(activeRemote);
  activeRemoteRef.current = activeRemote;
  const activeRemoteUrlValidation = activeRemote
    ? validateServerUrl(activeRemote.url)
    : null;
  const activeRemoteValid =
    activeRemote !== null && activeRemoteUrlValidation?.ok === true;
  const safeDevices = Array.isArray(devices) ? devices : [];
  const safeEmbeddedDevices = Array.isArray(embeddedDevices)
    ? embeddedDevices
    : [];

  const closeAddModal = useCallback(() => {
    setCode("");
    setServerName("");
    setModalError(null);
    setIsAddModalOpen(false);
  }, []);

  const openEditModal = useCallback((remote: RemoteBackend) => {
    setEditingRemote(remote);
    setEditUrl(remote.url);
    setEditName(remote.name);
    setEditModalError(null);
  }, []);

  const closeEditModal = useCallback(() => {
    setEditingRemote(null);
    setEditUrl("");
    setEditName("");
    setEditModalError(null);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshEmbeddedDevices = useCallback(async () => {
    if (!isTauriEnv()) return;
    const reqId = ++embeddedDevicesReqIdRef.current;
    try {
      const devs = await listEmbeddedPairedDevices();
      if (!isMountedRef.current || reqId !== embeddedDevicesReqIdRef.current) {
        return;
      }
      const nextDevices = Array.isArray(devs) ? devs : [];
      setEmbeddedDevices(nextDevices);
      if (
        activePairingModeRef.current === "embedded" &&
        pairingBaselineIdsRef.current
      ) {
        const added = nextDevices
          .filter((d) => !pairingBaselineIdsRef.current!.has(d.id))
          .map((d) => d.device_name || "New device");
        if (added.length > 0) {
          setNewlyPairedNames(added);
        }
      }
    } catch {
      // ignore in non-Tauri or unmocked test environments
    }
  }, []);

  const refreshRemoteDevices = useCallback(
    async (targetRemote?: RemoteBackend | null) => {
      const remote = targetRemote ?? activeRemoteRef.current;
      if (!remote || !isValidServerUrl(remote.url)) {
        remoteDevicesReqIdRef.current += 1;
        setDevices([]);
        return;
      }
      const reqId = ++remoteDevicesReqIdRef.current;
      try {
        const list = await listRemoteDevices(remote);
        if (!isMountedRef.current || reqId !== remoteDevicesReqIdRef.current) {
          return;
        }
        const nextDevices = Array.isArray(list) ? list : [];
        setDevices(nextDevices);
        if (
          activePairingModeRef.current === "remote" &&
          pairingBaselineIdsRef.current
        ) {
          const added = nextDevices
            .filter((d) => !pairingBaselineIdsRef.current!.has(d.id))
            .map((d) => d.device_name || "New device");
          if (added.length > 0) {
            setNewlyPairedNames(added);
          }
        }
      } catch {
        // keep existing devices on transient refresh error
      }
    },
    [],
  );

  const closePairingModal = useCallback(() => {
    const wasEmbedded = embeddedPairing !== null;
    const wasRemote = pairingInfo !== null;
    activePairingModeRef.current = null;
    pairingBaselineIdsRef.current = null;
    setPairingInfo(null);
    setEmbeddedPairing(null);
    setNewlyPairedNames([]);
    if (wasEmbedded) {
      void refreshEmbeddedDevices();
    }
    if (wasRemote) {
      void refreshRemoteDevices();
    }
  }, [
    embeddedPairing,
    pairingInfo,
    refreshEmbeddedDevices,
    refreshRemoteDevices,
  ]);

  const hasSubModal =
    isAddModalOpen ||
    editingRemote !== null ||
    isEmbeddedConfigOpen ||
    pairingInfo !== null ||
    embeddedPairing !== null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (isAddModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeAddModal();
      } else if (editingRemote !== null) {
        e.preventDefault();
        e.stopPropagation();
        closeEditModal();
      } else if (isEmbeddedConfigOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsEmbeddedConfigOpen(false);
      } else if (pairingInfo || embeddedPairing) {
        e.preventDefault();
        e.stopPropagation();
        closePairingModal();
      } else {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    closeAddModal,
    closeEditModal,
    closePairingModal,
    editingRemote,
    embeddedPairing,
    isAddModalOpen,
    isEmbeddedConfigOpen,
    onClose,
    pairingInfo,
  ]);

  const isEmbeddedPairingOpen = embeddedPairing !== null;
  const isRemotePairingOpen = pairingInfo !== null;

  useEffect(() => {
    if (!isEmbeddedPairingOpen && !isRemotePairingOpen) return;
    let cancelled = false;
    let timer: number | null = null;

    const scheduleNext = () => {
      if (cancelled || !isMountedRef.current) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled || !isMountedRef.current) return;
        const tasks: Promise<void>[] = [];
        if (isEmbeddedPairingOpen) {
          tasks.push(refreshEmbeddedDevices());
        }
        if (isRemotePairingOpen) {
          tasks.push(refreshRemoteDevices());
        }
        void Promise.allSettled(tasks).finally(() => {
          scheduleNext();
        });
      }, PAIRING_POLL_INTERVAL_MS);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
  }, [
    isEmbeddedPairingOpen,
    isRemotePairingOpen,
    refreshEmbeddedDevices,
    refreshRemoteDevices,
  ]);

  const refreshEmbeddedServer = async () => {
    if (!isTauriEnv()) return;
    try {
      const st = await getEmbeddedServerStatus();
      if (!isMountedRef.current) return;
      setEmbeddedStatus(st);
      setEmbeddedHost(st.host);
      setEmbeddedPort(String(st.port));
      if (st.running) {
        await refreshEmbeddedDevices();
      } else {
        embeddedDevicesReqIdRef.current += 1;
        setEmbeddedDevices([]);
      }
    } catch {
      // ignore in non-Tauri or unmocked test environments
    }
  };

  useEffect(() => {
    void refreshEmbeddedServer();
  }, []);

  useEffect(() => {
    if (!isTauriEnv()) return;
    let cancelled = false;
    getAppVersion()
      .then((ver) => {
        if (!cancelled && ver) setLocalVersion(ver);
      })
      .catch(() => {
        // ignore in non-Tauri or test environments
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const current = listRemoteBackends().filter((b) => isValidServerUrl(b.url));
    if (current.length === 0) return;
    let cancelled = false;
    Promise.all(current.map((b) => refreshRemoteBackendInfo(b)))
      .then((results) => {
        if (cancelled) return;
        const anyChanged = results.some(
          (updated, i) =>
            updated !== null &&
            (updated.version !== current[i].version ||
              updated.os !== current[i].os),
        );
        if (anyChanged) {
          setRemotes(listRemoteBackends());
        }
      })
      .catch(() => {
        // ignore health refresh failures
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refresh = () => {
    setRemotes(listRemoteBackends());
    setActiveId(getActiveBackendId());
  };

  useEffect(() => {
    if (!activeRemote || !isValidServerUrl(activeRemote.url)) {
      remoteDevicesReqIdRef.current += 1;
      setDevices([]);
      return;
    }
    void refreshRemoteDevices(activeRemote);
  }, [activeId, activeRemote?.url, refreshRemoteDevices]);

  const selectBackend = (id: string) => {
    if (id !== "local") {
      const target = remotes.find((r) => r.id === id);
      if (target) {
        const validation = validateServerUrl(target.url);
        if (!validation.ok) {
          setError(
            `Cannot switch to "${target.name}" because its URL is invalid: ${validation.error}`,
          );
          return;
        }
      }
    }
    setError(null);
    setActiveBackendId(id);
    setActiveId(id);
    activePairingModeRef.current = null;
    pairingBaselineIdsRef.current = null;
    setPairingInfo(null);
    setNewlyPairedNames([]);
    setCopiedUrl(false);
    onBackendChanged();
  };

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    const trimmedUrl = url.trim();
    const trimmedCode = code.trim();
    if (!trimmedUrl || !trimmedCode) {
      setModalError("Server URL and pairing code are required.");
      return;
    }
    const validation = validateServerUrl(trimmedUrl);
    if (!validation.ok) {
      setModalError(validation.error);
      return;
    }
    setIsPairing(true);
    try {
      await pairRemoteBackend(
        validation.normalizedUrl,
        trimmedCode,
        deviceName,
        serverName,
      );
      closeAddModal();
      refresh();
      onBackendChanged();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsPairing(false);
    }
  };

  const handleEditSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRemote) return;
    setEditModalError(null);
    const validation = validateServerUrl(editUrl);
    if (!validation.ok) {
      setEditModalError(validation.error);
      return;
    }
    try {
      updateRemoteBackend(editingRemote.id, {
        name: editName,
        url: validation.normalizedUrl,
      });
      const editedActive = activeId === editingRemote.id;
      closeEditModal();
      setError(null);
      refresh();
      if (editedActive) {
        onBackendChanged();
      }
    } catch (err) {
      setEditModalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateCode = async () => {
    if (!activeRemote) return;
    setError(null);
    setCopiedUrl(false);
    try {
      const info = await generateRemotePairingCode(activeRemote);
      pairingBaselineIdsRef.current = new Set(safeDevices.map((d) => d.id));
      activePairingModeRef.current = "remote";
      setNewlyPairedNames([]);
      setPairingInfo(info);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleCopyPairingUrl = async () => {
    if (!pairingInfo?.pairingUrl) return;
    try {
      await navigator.clipboard.writeText(pairingInfo.pairingUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleRevokeDevice = async (id: string) => {
    if (!activeRemote) return;
    try {
      await revokeRemoteDevice(activeRemote, id);
      setDevices((prev) => prev.filter((d) => d.id !== id));
    } catch (err) {
      setError(String(err));
    }
  };

  const handleRenameRemoteDevice = async (id: string, name: string) => {
    if (!activeRemote) return;
    setError(null);
    const device = safeDevices.find((d) => d.id === id);
    if (!device || device.device_name === name) {
      setRenamingRemoteId(null);
      setNewRemoteName("");
      return;
    }
    try {
      const updated = await renameRemoteDevice(activeRemote, id, name);
      setDevices((prev) =>
        prev.map((d) =>
          d.id === id ? { ...d, device_name: updated.device_name } : d,
        ),
      );
      setRenamingRemoteId(null);
      setNewRemoteName("");
    } catch (err) {
      setError(String(err));
    }
  };

  const handleToggleEmbeddedServer = async () => {
    if (!isTauriEnv() || embeddedBusy) return;
    setError(null);
    setEmbeddedBusy(true);
    const nextEnabled = !(embeddedStatus?.enabled ?? false);
    const parsedPort = Number.parseInt(embeddedPort, 10);
    const portNum =
      Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : 7878;
    try {
      const st = await setEmbeddedServerConfig(
        nextEnabled,
        embeddedHost,
        portNum,
      );
      setEmbeddedStatus(st);
      setEmbeddedHost(st.host);
      setEmbeddedPort(String(st.port));
      if (!st.running) {
        embeddedDevicesReqIdRef.current += 1;
        if (activePairingModeRef.current === "embedded") {
          activePairingModeRef.current = null;
          pairingBaselineIdsRef.current = null;
          setNewlyPairedNames([]);
        }
        setEmbeddedPairing(null);
        setEmbeddedDevices([]);
      } else {
        await refreshEmbeddedDevices();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setEmbeddedBusy(false);
    }
  };

  const handleApplyEmbeddedConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isTauriEnv() || embeddedBusy) return;
    setError(null);
    setEmbeddedBusy(true);
    const parsedPort = Number.parseInt(embeddedPort, 10);
    const portNum =
      Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : 7878;
    try {
      const st = await setEmbeddedServerConfig(
        embeddedStatus?.enabled ?? false,
        embeddedHost,
        portNum,
      );
      setEmbeddedStatus(st);
      setEmbeddedHost(st.host);
      setEmbeddedPort(String(st.port));
      setIsEmbeddedConfigOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setEmbeddedBusy(false);
    }
  };

  const handleGenerateEmbeddedPairing = async () => {
    setError(null);
    try {
      const info = await generateEmbeddedPairingCode();
      pairingBaselineIdsRef.current = new Set(
        safeEmbeddedDevices.map((d) => d.id),
      );
      activePairingModeRef.current = "embedded";
      setNewlyPairedNames([]);
      setEmbeddedPairing(info);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleRevokeEmbeddedDevice = async (id: string) => {
    try {
      await revokeEmbeddedPairedDevice(id);
      setEmbeddedDevices((prev) => prev.filter((d) => d.id !== id));
    } catch (err) {
      setError(String(err));
    }
  };

  const handleRenameEmbeddedDevice = async (id: string, name: string) => {
    try {
      const updated = await renameEmbeddedPairedDevice(id, name);
      setEmbeddedDevices((prev) =>
        prev.map((d) => (d.id === id ? { ...d, device_name: updated.device_name } : d)),
      );
      setRenamingEmbeddedId(null);
      setNewEmbeddedName("");
    } catch (err) {
      setError(String(err));
    }
  };

  const copyEmbeddedText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedEmbeddedKey(key);
      setTimeout(() => setCopiedEmbeddedKey(null), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const addServerModal = isAddModalOpen
    ? createPortal(
        <div
          className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Pair a remote Helix server"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeAddModal();
          }}
        >
          <form
            onSubmit={handlePair}
            className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col"
          >
            <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-border bg-card/60">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <Server className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t("modals:backends.pairModal.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("modals:backends.pairModal.subtitle")}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close pair server modal"
                onClick={closeAddModal}
                className="h-8 w-8 shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              {modalError && (
                <div
                  role="alert"
                  className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
                >
                  {modalError}
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="pair-server-url"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Server URL
                </label>
                <Input
                  id="pair-server-url"
                  autoFocus
                  className="font-mono text-xs"
                  placeholder="Server URL (e.g. http://100.x.y.z:7878)"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    if (modalError) setModalError(null);
                  }}
                />
                <p className="text-[11px] text-muted-foreground">
                  Include <code className="font-mono">http://</code> or{" "}
                  <code className="font-mono">https://</code> (e.g.{" "}
                  <code className="font-mono">http://100.x.y.z:7878</code>).
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  Pairing code
                </label>
                <Input
                  className="font-mono text-xs uppercase"
                  placeholder="Pairing code (e.g. ABCD-1234)"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-muted-foreground">
                    Server label
                  </label>
                  <Input
                    className="text-xs"
                    placeholder="Server label (optional)"
                    value={serverName}
                    onChange={(e) => setServerName(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-muted-foreground">
                    This device name
                  </label>
                  <Input
                    className="text-xs"
                    placeholder="This device name"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-border bg-card/40">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={closeAddModal}
              >
                {t("common:actions.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={isPairing}>
                {isPairing
                  ? t("modals:backends.pairModal.pairing")
                  : t("modals:backends.pairModal.pairAndConnect")}
              </Button>
            </div>
          </form>
        </div>,
        document.body,
      )
    : null;

  const editServerModal = editingRemote
    ? createPortal(
        <div
          className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Edit remote Helix server"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeEditModal();
          }}
        >
          <form
            onSubmit={handleEditSave}
            className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col"
          >
            <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-border bg-card/60">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <Pencil className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t("modals:backends.editModal.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("modals:backends.editModal.subtitle")}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close edit server modal"
                onClick={closeEditModal}
                className="h-8 w-8 shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              {editModalError && (
                <div
                  role="alert"
                  className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
                >
                  {editModalError}
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="edit-server-url"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Server URL
                </label>
                <Input
                  id="edit-server-url"
                  autoFocus
                  className="font-mono text-xs"
                  placeholder="http://100.x.y.z:7878"
                  value={editUrl}
                  onChange={(e) => {
                    setEditUrl(e.target.value);
                    if (editModalError) setEditModalError(null);
                  }}
                />
                <p className="text-[11px] text-muted-foreground">
                  Must start with <code className="font-mono">http://</code> or{" "}
                  <code className="font-mono">https://</code>.
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="edit-server-label"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Server label
                </label>
                <Input
                  id="edit-server-label"
                  className="text-xs"
                  placeholder="Server label (optional)"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-border bg-card/40">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={closeEditModal}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm">
                Save Changes
              </Button>
            </div>
          </form>
        </div>,
        document.body,
      )
    : null;

  const embeddedConfigModal = isEmbeddedConfigOpen
    ? createPortal(
        <div
          className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Configure remote access server"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsEmbeddedConfigOpen(false);
          }}
        >
          <form
            onSubmit={handleApplyEmbeddedConfig}
            className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col"
          >
            <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-border bg-card/60">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <Settings2 className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-foreground">
                    Configure Remote Access
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Choose the bind interface and port for this desktop&apos;s
                    embedded server.
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close remote access configuration"
                onClick={() => setIsEmbeddedConfigOpen(false)}
                className="h-8 w-8 shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  Bind address
                </label>
                <SearchableConfigSelect
                  ariaLabel="Remote server bind address"
                  optionName="Bind address"
                  choices={[
                    { value: "0.0.0.0", name: "All interfaces / LAN (0.0.0.0)" },
                    { value: "127.0.0.1", name: "Localhost only (127.0.0.1)" },
                  ]}
                  value={embeddedHost}
                  variant="form"
                  onChange={setEmbeddedHost}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  Port
                </label>
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  aria-label="Remote server port"
                  value={embeddedPort}
                  onChange={(e) => setEmbeddedPort(e.target.value)}
                  className="font-mono text-xs"
                  placeholder="7878"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-border bg-card/40">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setIsEmbeddedConfigOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={embeddedBusy}>
                Apply bind &amp; port
              </Button>
            </div>
          </form>
        </div>,
        document.body,
      )
    : null;

  const activePairingModal =
    pairingInfo || embeddedPairing
      ? createPortal(
          <div
            className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Pairing code"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closePairingModal();
              }
            }}
          >
            <div className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
              <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-border bg-card/60">
                <div className="flex items-start gap-2.5 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
                    <QrCode className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-foreground">
                      {embeddedPairing
                        ? "Pair a Browser or Phone"
                        : `Pair a Device to ${activeRemote?.name ?? "Remote Server"}`}
                    </h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Scan the QR code or enter the one-time code (valid 10
                      minutes).
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close pairing code modal"
                  onClick={closePairingModal}
                  className="h-8 w-8 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="p-4 sm:p-5 space-y-4">
                {embeddedPairing ? (
                  <>
                    <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-center">
                      <div className="text-[11px] text-muted-foreground">
                        Pairing code (10 min)
                      </div>
                      <div className="text-xl font-bold font-mono tracking-wider mt-0.5">
                        {embeddedPairing.code}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        value={embeddedPairing.pairingUrl}
                        aria-label="Embedded pairing URL"
                        className="flex-1 text-xs font-mono"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          copyEmbeddedText("pair", embeddedPairing.pairingUrl)
                        }
                        className="shrink-0 gap-1"
                      >
                        {copiedEmbeddedKey === "pair" ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copiedEmbeddedKey === "pair" ? "Copied" : "Copy link"}
                      </Button>
                    </div>
                    {embeddedPairing.qrSvg && (
                      <div className="flex justify-center">
                        <div className="p-2.5 bg-white rounded-lg border border-border">
                          <img
                            alt="Embedded pairing QR code"
                            src={`data:image/svg+xml;utf8,${encodeURIComponent(embeddedPairing.qrSvg)}`}
                            className="w-40 h-40"
                          />
                        </div>
                      </div>
                    )}
                  </>
                ) : pairingInfo ? (
                  <>
                    <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-center">
                      <div className="text-[11px] text-muted-foreground">
                        New pairing code (10 min)
                      </div>
                      <div className="text-xl font-bold font-mono tracking-wider mt-0.5">
                        {pairingInfo.code}
                      </div>
                    </div>
                    {pairingInfo.pairingUrl && (
                      <div className="flex items-center gap-2">
                        <Input
                          readOnly
                          value={pairingInfo.pairingUrl}
                          aria-label="Pairing URL"
                          className="flex-1 text-xs font-mono"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={handleCopyPairingUrl}
                          className="shrink-0 gap-1"
                        >
                          {copiedUrl ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedUrl ? "Copied" : "Copy link"}
                        </Button>
                      </div>
                    )}
                    {pairingInfo.qrSvg && (
                      <div className="flex justify-center">
                        <div className="p-2.5 bg-white rounded-lg border border-border">
                          <img
                            alt="Pairing QR code"
                            src={`data:image/svg+xml;utf8,${encodeURIComponent(pairingInfo.qrSvg)}`}
                            className="w-40 h-40"
                          />
                        </div>
                      </div>
                    )}
                  </>
                ) : null}
                {newlyPairedNames.length > 0 && (
                  <div
                    role="status"
                    className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400"
                  >
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      Device paired: {newlyPairedNames.join(", ")}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end px-4 sm:px-5 py-3 border-t border-border bg-card/40">
                <Button
                  type="button"
                  size="sm"
                  onClick={closePairingModal}
                >
                  Done
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Backends & Paired Devices"
      onClick={(e) => {
        if (e.target === e.currentTarget && !hasSubModal) onClose();
      }}
    >
      <div className="w-full max-w-2xl max-h-[92dvh] sm:max-h-[90dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border bg-card/60 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
              <Server className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold text-foreground truncate">
                {t("modals:backends.title")}
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {t("modals:backends.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setModalError(null);
                setIsAddModalOpen(true);
              }}
              className="h-8 gap-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("modals:backends.addServer")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onClose}
              aria-label={t("modals:backends.closeAria")}
              className="h-8 w-8 shrink-0"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
          {error && (
            <div
              role="alert"
              className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
            >
              {error}
            </div>
          )}

          {activeRemote &&
            activeRemoteUrlValidation &&
            !activeRemoteUrlValidation.ok && (
              <div
                role="alert"
                className="p-3 rounded-lg bg-destructive/12 border border-destructive/35 text-xs space-y-2"
              >
                <div className="flex items-start gap-2 text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold">
                      Active server configuration has an invalid URL
                    </div>
                    <p className="text-destructive/90">
                      &ldquo;{activeRemote.name}&rdquo; (
                      <code className="font-mono">
                        {activeRemote.url || "empty"}
                      </code>
                      ): {activeRemoteUrlValidation.error}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pl-6">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => openEditModal(activeRemote)}
                    className="h-7 px-2.5 text-xs gap-1"
                  >
                    <Pencil className="h-3 w-3" />
                    Fix Server URL
                  </Button>
                  {isTauriEnv() && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => selectBackend("local")}
                      className="h-7 px-2.5 text-xs"
                    >
                      Switch to Local
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      removeRemoteBackend(activeRemote.id);
                      refresh();
                      onBackendChanged();
                    }}
                    className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                  >
                    Remove Server
                  </Button>
                </div>
              </div>
            )}

          {/* Available backends list */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t("modals:backends.availableBackends")}
              </h3>
              <span className="text-[11px] text-muted-foreground">
                {t("modals:backends.configuredCount", {
                  count: (isTauriEnv() ? 1 : 0) + remotes.length,
                })}
              </span>
            </div>

            <div className="space-y-2">
              {isTauriEnv() && (
                <div
                  className={`flex items-center justify-between gap-3 p-3 rounded-lg border transition-colors ${
                    activeId === "local"
                      ? "border-primary/60 bg-primary/8"
                      : "border-border bg-card/40"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-8 w-8 rounded-md bg-muted flex items-center justify-center shrink-0 text-muted-foreground">
                      <Laptop className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm truncate">
                          {t("modals:backends.localThisMachine")}
                        </span>
                        {formatVersionBadge(localVersion) && (
                          <Badge
                            variant="secondary"
                            className="text-[10px] h-4.5 font-mono font-normal"
                          >
                            {formatVersionBadge(localVersion)}
                          </Badge>
                        )}
                        {activeId === "local" && (
                          <Badge variant="default" className="text-[10px] h-4.5">
                            {t("modals:backends.active")}
                          </Badge>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {t("modals:backends.localDescription")}
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={activeId === "local" ? "secondary" : "default"}
                    onClick={() => selectBackend("local")}
                    disabled={activeId === "local"}
                    className="h-7 px-3 text-xs shrink-0"
                  >
                    {activeId === "local"
                      ? t("modals:backends.active")
                      : t("modals:backends.switch")}
                  </Button>
                </div>
              )}

              {remotes.map((r) => {
                const urlCheck = validateServerUrl(r.url);
                const isInvalidUrl = !urlCheck.ok;
                return (
                  <div
                    key={r.id}
                    className={`flex items-center justify-between gap-3 p-3 rounded-lg border transition-colors ${
                      isInvalidUrl
                        ? "border-destructive/50 bg-destructive/5"
                        : activeId === r.id
                          ? "border-primary/60 bg-primary/8"
                          : "border-border bg-card/40"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`h-8 w-8 rounded-md flex items-center justify-center shrink-0 ${
                          isInvalidUrl
                            ? "bg-destructive/15 text-destructive"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {isInvalidUrl ? (
                          <AlertTriangle className="h-4 w-4" />
                        ) : (
                          <Server className="h-4 w-4" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-sm truncate">
                            {r.name}
                          </span>
                          {isInvalidUrl && (
                            <Badge
                              variant="destructive"
                              className="text-[10px] h-4.5 font-normal"
                            >
                              Invalid URL
                            </Badge>
                          )}
                          {r.os && (
                            <Badge
                              variant="secondary"
                              className="text-[10px] h-4.5 font-normal"
                            >
                              {r.os}
                            </Badge>
                          )}
                          {formatVersionBadge(r.version) && (
                            <Badge
                              variant="secondary"
                              className="text-[10px] h-4.5 font-mono font-normal"
                              title={`Helix Server ${formatVersionBadge(r.version)}`}
                            >
                              {formatVersionBadge(r.version)}
                            </Badge>
                          )}
                          {activeId === r.id && (
                            <Badge
                              variant="default"
                              className="text-[10px] h-4.5"
                            >
                              {t("modals:backends.active")}
                            </Badge>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground font-mono truncate">
                          {r.url || "(empty URL)"}
                        </div>
                        {!urlCheck.ok && (
                          <div className="text-[11px] text-destructive mt-0.5">
                            {urlCheck.error}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        type="button"
                        size="sm"
                        variant={activeId === r.id ? "secondary" : "default"}
                        onClick={() => selectBackend(r.id)}
                        disabled={activeId === r.id || isInvalidUrl}
                        title={
                          isInvalidUrl
                            ? "Fix the server URL before switching"
                            : undefined
                        }
                        className="h-7 px-3 text-xs"
                      >
                        {activeId === r.id
                          ? t("modals:backends.active")
                          : t("modals:backends.switch")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit ${r.name}`}
                        title={`Edit ${r.name}`}
                        onClick={() => openEditModal(r)}
                        className="h-7 w-7 text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${r.name}`}
                        title={`Remove ${r.name}`}
                        onClick={() => {
                          removeRemoteBackend(r.id);
                          refresh();
                          onBackendChanged();
                        }}
                        className="h-7 w-7 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}

              {!isTauriEnv() && remotes.length === 0 && (
                <div className="p-6 rounded-lg border border-dashed border-border text-center space-y-2">
                  <p className="text-xs text-muted-foreground">
                    {t("modals:backends.noRemoteServers")}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setModalError(null);
                      setIsAddModalOpen(true);
                    }}
                    className="gap-1.5 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("modals:backends.pairModal.title")}
                  </Button>
                </div>
              )}
            </div>
          </section>

          {/* Embedded Remote Access (Tauri desktop) */}
          {isTauriEnv() && (
            <section className="space-y-3 border-t border-border pt-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {t("modals:backends.remoteAccess.title")}
                    </h3>
                    <span
                      className={`px-2 py-0.5 text-[10px] rounded-full font-medium ${
                        embeddedStatus?.running
                          ? "bg-emerald-500/15 text-emerald-500 border border-emerald-500/30"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {embeddedStatus?.running
                        ? t("common:states.running")
                        : t("modals:backends.remoteAccess.stopped")}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("modals:backends.remoteAccess.description")}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t("modals:backends.remoteAccess.configureAria")}
                    onClick={() => setIsEmbeddedConfigOpen(true)}
                    className="h-7 px-2.5 text-xs gap-1"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">
                      {t("modals:backends.remoteAccess.configure")}
                    </span>
                  </Button>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Enable remote access server"
                    aria-checked={Boolean(embeddedStatus?.enabled)}
                    disabled={embeddedBusy}
                    onClick={handleToggleEmbeddedServer}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                      embeddedStatus?.enabled
                        ? "bg-primary border-primary"
                        : "bg-muted border-border"
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                        embeddedStatus?.enabled
                          ? "translate-x-4"
                          : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              </div>

              {embeddedStatus?.error && (
                <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                  {embeddedStatus.error}
                </div>
              )}

              {embeddedStatus?.running && (
                <div className="p-3 rounded-lg border border-border bg-card/50 space-y-3">
                  <div className="space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground shrink-0">
                        Local URL:
                      </span>
                      <span className="font-mono truncate flex-1">
                        {embeddedStatus.localUrl}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          copyEmbeddedText("local", embeddedStatus.localUrl)
                        }
                        className="h-6 px-2 text-xs gap-1 shrink-0"
                      >
                        {copiedEmbeddedKey === "local" ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedEmbeddedKey === "local" ? "Copied" : "Copy"}
                      </Button>
                    </div>
                    {embeddedStatus.lanUrl && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground shrink-0">
                          LAN URL:
                        </span>
                        <span className="font-mono truncate flex-1">
                          {embeddedStatus.lanUrl}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            copyEmbeddedText("lan", embeddedStatus.lanUrl!)
                          }
                          className="h-6 px-2 text-xs gap-1 shrink-0"
                        >
                          {copiedEmbeddedKey === "lan" ? (
                            <Check className="h-3 w-3 text-emerald-500" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {copiedEmbeddedKey === "lan" ? "Copied" : "Copy"}
                        </Button>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-border/60">
                    <span className="text-xs text-muted-foreground">
                      Paired devices ({safeEmbeddedDevices.length})
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={handleGenerateEmbeddedPairing}
                      className="h-7 px-2.5 text-xs gap-1.5"
                    >
                      <QrCode className="h-3.5 w-3.5" />
                      Generate pairing code
                    </Button>
                  </div>

                  {safeEmbeddedDevices.length > 0 && (
                    <div className="space-y-1.5">
                      {safeEmbeddedDevices.map((d) => (
                        <div
                          key={d.id}
                          className="flex items-center justify-between text-xs px-2.5 py-2 rounded-md border border-border bg-background/70"
                        >
                          {renamingEmbeddedId === d.id ? (
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <Input
                                value={newEmbeddedName}
                                onChange={(e) => setNewEmbeddedName(e.target.value)}
                                onBlur={() => {
                                  if (newEmbeddedName.trim()) {
                                    void handleRenameEmbeddedDevice(
                                      d.id,
                                      newEmbeddedName.trim(),
                                    );
                                  } else {
                                    setRenamingEmbeddedId(null);
                                  }
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && newEmbeddedName.trim()) {
                                    void handleRenameEmbeddedDevice(
                                      d.id,
                                      newEmbeddedName.trim(),
                                    );
                                  }
                                  if (e.key === "Escape") {
                                    setRenamingEmbeddedId(null);
                                  }
                                }}
                                className="w-full text-xs"
                                autoFocus
                                defaultValue={d.device_name}
                              />
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 min-w-0">
                              <Smartphone className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              <span className="font-medium truncate">
                                {d.device_name}
                              </span>
                              <span className="text-muted-foreground font-mono text-[11px]">
                                (
                                {typeof d.device_id === "string"
                                  ? d.device_id.slice(0, 8)
                                  : "unknown"}
                                …)
                              </span>
                            </div>
                          )}
                          <div className="flex items-center gap-1">
                            {renamingEmbeddedId === d.id ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setRenamingEmbeddedId(null);
                                  setNewEmbeddedName("");
                                }}
                                className="h-6 px-2 text-xs"
                              >
                                Cancel
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setRenamingEmbeddedId(d.id);
                                  setNewEmbeddedName(d.device_name);
                                }}
                                className="h-6 px-2 text-xs"
                              >
                                Rename
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRevokeEmbeddedDevice(d.id)}
                              className="h-6 px-2 text-xs text-destructive hover:text-destructive"
                            >
                              Revoke
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Devices paired to active remote backend */}
          {activeRemote && activeRemoteValid && (
            <section className="space-y-2.5 border-t border-border pt-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground truncate">
                  Devices Paired to {activeRemote.name}
                </h3>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleGenerateCode}
                  className="h-7 px-2.5 text-xs gap-1.5 shrink-0"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  Generate pairing code
                </Button>
              </div>

              {safeDevices.length === 0 ? (
                <p className="text-xs text-muted-foreground py-2">
                  No other paired devices listed for this server.
                </p>
              ) : (
                <div className="space-y-1.5">
                  {safeDevices.map((d) => (
                    <div
                      key={d.id}
                      className="flex items-center justify-between text-xs px-3 py-2 rounded-lg border border-border bg-card/40"
                    >
                      <div className="flex items-center gap-1">
                        {renamingRemoteId === d.id ? (
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <Input
                              value={newRemoteName}
                              onChange={(e) => setNewRemoteName(e.target.value)}
                              onBlur={() => {
                                if (newRemoteName.trim()) {
                                  void handleRenameRemoteDevice(
                                    d.id,
                                    newRemoteName.trim(),
                                  );
                                } else {
                                  setRenamingRemoteId(null);
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && newRemoteName.trim()) {
                                  void handleRenameRemoteDevice(
                                    d.id,
                                    newRemoteName.trim(),
                                  );
                                }
                                if (e.key === "Escape") {
                                  setRenamingRemoteId(null);
                                  setNewRemoteName("");
                                }
                              }}
                              className="w-full text-xs"
                              autoFocus
                            />
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 min-w-0">
                            <Smartphone className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            <span className="font-medium truncate">
                              {d.device_name}
                            </span>
                            <span className="text-muted-foreground font-mono text-[11px]">
                              (
                              {typeof d.device_id === "string"
                                ? d.device_id.slice(0, 8)
                                : "unknown"}
                              …)
                            </span>
                          </div>
                        )}
                        {renamingRemoteId === d.id ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setRenamingRemoteId(null);
                              setNewRemoteName("");
                            }}
                            className="h-6 px-2 text-xs"
                          >
                            Cancel
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setRenamingRemoteId(d.id);
                              setNewRemoteName(d.device_name);
                            }}
                            className="h-6 px-2 text-xs"
                          >
                            Rename
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRevokeDevice(d.id)}
                          className="h-6 px-2 text-xs text-destructive hover:text-destructive"
                        >
                          Revoke
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
      {addServerModal}
      {editServerModal}
      {embeddedConfigModal}
      {activePairingModal}
    </div>
  );
}
