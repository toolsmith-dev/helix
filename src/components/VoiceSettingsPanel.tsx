import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  CheckCircle2,
  Download,
  KeyRound,
  Loader2,
  Mic,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  cancelVoiceDownload,
  deleteVoiceModel,
  downloadVoiceModel,
  getVoiceLiveConfig,
  getVoiceLiveKeyStatus,
  getVoiceStatus,
  resetMicrophonePermission,
  saveVoiceLiveConfig,
} from "../api";
import { backendListen, isTauriEnv } from "../backend";
import type {
  VoiceDownloadProgressEvent,
  VoiceLiveConfig,
  VoiceLiveInputMode,
  VoiceLiveKeyStatus,
  VoiceLiveProactiveEvents,
  VoiceLiveProviderKind,
  VoiceModelStatus,
} from "../types";
import {
  getMicrophonePermissionState,
  getPreferredMicrophoneId,
  listMicrophoneDevices,
  requestMicrophoneAccess,
  setPreferredMicrophoneId,
  VOICE_MICROPHONE_CHANGED_EVENT,
  type MicrophoneDevice,
  type MicrophonePermissionState,
} from "../utils/voiceRecorder";
import { Button } from "./ui/button";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value >= 100 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

const DEFAULT_VOICE_LIVE_CONFIG: VoiceLiveConfig = {
  enabled: false,
  provider: "gemini",
  model: "gemini-2.5-flash-native-audio-preview-09-2025",
  voice: "Puck",
  geminiSecretName: "GEMINI_API_KEY",
  openaiSecretName: "OPENAI_API_KEY",
  proactiveEvents: {
    permissions: true,
    questions: true,
    completions: true,
    errors: true,
    toolChatter: false,
  },
  idleTimeoutSeconds: 300,
  inputMode: "continuous",
};

const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash-native-audio-preview-09-2025";
const OPENAI_DEFAULT_MODEL = "gpt-realtime";

const PROVIDER_VOICES: Record<VoiceLiveProviderKind, string[]> = {
  gemini: ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"],
  openai: [
    "alloy",
    "ash",
    "ballad",
    "coral",
    "echo",
    "sage",
    "shimmer",
    "verse",
    "marin",
    "cedar",
  ],
};

const PROVIDER_MODELS: Record<VoiceLiveProviderKind, string[]> = {
  gemini: [
    "gemini-2.5-flash-native-audio-preview-09-2025",
    "gemini-2.0-flash-live-001",
  ],
  openai: ["gpt-realtime", "gpt-4o-realtime-preview"],
};

const PROACTIVE_EVENT_META: Array<{
  key: keyof VoiceLiveProactiveEvents;
  label: string;
  description: string;
}> = [
  {
    key: "permissions",
    label: "Permission requests",
    description: "Alert immediately when an agent asks for tool approval.",
  },
  {
    key: "questions",
    label: "Agent questions",
    description: "Alert immediately when an agent asks you a question.",
  },
  {
    key: "completions",
    label: "Turn completions",
    description: "Give a brief spoken heads-up when an agent finishes a turn.",
  },
  {
    key: "errors",
    label: "Agent errors",
    description: "Alert when a session or teamwork run encounters an error.",
  },
  {
    key: "toolChatter",
    label: "Routine tool chatter",
    description: "Forward normal tool call progress (silent by default).",
  },
];

export interface VoiceSettingsPanelProps {
  onVoiceLiveConfigChanged?: (config: VoiceLiveConfig) => void;
}

export default function VoiceSettingsPanel({
  onVoiceLiveConfigChanged,
}: VoiceSettingsPanelProps = {}) {
  const [status, setStatus] = useState<VoiceModelStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<"download" | "delete" | null>(
    null,
  );
  const [progress, setProgress] = useState<VoiceDownloadProgressEvent | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [micPermission, setMicPermission] =
    useState<MicrophonePermissionState>("unknown");
  const [micDevices, setMicDevices] = useState<MicrophoneDevice[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>(() =>
    getPreferredMicrophoneId(),
  );
  const [micBusy, setMicBusy] = useState(false);
  const [micMessage, setMicMessage] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  const [liveConfig, setLiveConfig] = useState<VoiceLiveConfig>(
    DEFAULT_VOICE_LIVE_CONFIG,
  );
  const [liveKeyStatus, setLiveKeyStatus] = useState<VoiceLiveKeyStatus | null>(
    null,
  );
  const [liveSaving, setLiveSaving] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveKeyRefreshing, setLiveKeyRefreshing] = useState(false);

  const refreshLiveVoice = useCallback(async () => {
    try {
      const [cfg, keys] = await Promise.all([
        getVoiceLiveConfig().catch(() => null),
        getVoiceLiveKeyStatus().catch(() => null),
      ]);
      if (cfg) {
        setLiveConfig(cfg);
      }
      if (keys) {
        setLiveKeyStatus(keys);
      }
    } catch {
      // ignore in mocked/non-configured environments
    }
  }, []);

  useEffect(() => {
    void refreshLiveVoice();
  }, [refreshLiveVoice]);

  const persistLiveConfig = useCallback(
    async (next: VoiceLiveConfig, refreshKeys = false) => {
      setLiveConfig(next);
      setLiveError(null);
      setLiveSaving(true);
      try {
        const saved = await saveVoiceLiveConfig(next);
        setLiveConfig(saved);
        onVoiceLiveConfigChanged?.(saved);
        if (refreshKeys) {
          const keys = await getVoiceLiveKeyStatus().catch(() => null);
          if (keys) setLiveKeyStatus(keys);
        }
      } catch (err) {
        setLiveError(err instanceof Error ? err.message : String(err));
      } finally {
        setLiveSaving(false);
      }
    },
    [onVoiceLiveConfigChanged],
  );

  const handleRefreshLiveKeys = async () => {
    setLiveKeyRefreshing(true);
    try {
      const keys = await getVoiceLiveKeyStatus();
      setLiveKeyStatus(keys);
    } catch {
      // ignore
    } finally {
      setLiveKeyRefreshing(false);
    }
  };

  const handleProviderChange = (provider: VoiceLiveProviderKind) => {
    const nextModel =
      provider === "openai" ? OPENAI_DEFAULT_MODEL : GEMINI_DEFAULT_MODEL;
    const nextVoice = PROVIDER_VOICES[provider][0];
    void persistLiveConfig(
      {
        ...liveConfig,
        provider,
        model: nextModel,
        voice: nextVoice,
      },
      true,
    );
  };

  const activeProviderKeyStatus =
    liveConfig.provider === "openai"
      ? liveKeyStatus?.openai ?? null
      : liveKeyStatus?.gemini ?? null;

  const activeSecretName =
    liveConfig.provider === "openai"
      ? liveConfig.openaiSecretName
      : liveConfig.geminiSecretName;

  const providerVoices = PROVIDER_VOICES[liveConfig.provider];
  const providerModels = PROVIDER_MODELS[liveConfig.provider];

  const refreshMicrophoneInfo = useCallback(async () => {
    const [perm, devices] = await Promise.all([
      getMicrophonePermissionState(),
      listMicrophoneDevices(),
    ]);
    setMicPermission(perm);
    setMicDevices(devices);
    setSelectedMicId(getPreferredMicrophoneId());
  }, []);

  useEffect(() => {
    void refreshMicrophoneInfo();
    const onMicChanged = () => {
      setSelectedMicId(getPreferredMicrophoneId());
    };
    window.addEventListener(VOICE_MICROPHONE_CHANGED_EVENT, onMicChanged);
    const mediaDevices =
      typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onDeviceChange = () => {
      void refreshMicrophoneInfo();
    };
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      window.removeEventListener(VOICE_MICROPHONE_CHANGED_EVENT, onMicChanged);
      mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
    };
  }, [refreshMicrophoneInfo]);

  const handleAllowOrResetMicrophone = async () => {
    setMicBusy(true);
    setMicMessage(null);
    try {
      if (isTauriEnv()) {
        await resetMicrophonePermission(true);
      }
      await requestMicrophoneAccess(selectedMicId);
      await refreshMicrophoneInfo();
      setMicPermission("granted");
      setMicMessage({
        kind: "info",
        text: "Microphone access is enabled and ready.",
      });
    } catch (err) {
      await refreshMicrophoneInfo();
      const raw = err instanceof Error ? err.message : String(err);
      setMicMessage({
        kind: "error",
        text: /denied|notallowed|permission/i.test(raw)
          ? "Microphone access is still blocked. Check your OS or browser privacy settings."
          : `Could not access microphone: ${raw}`,
      });
    } finally {
      setMicBusy(false);
    }
  };

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getVoiceStatus();
      setStatus(next);
      setError(next.error ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void backendListen<VoiceDownloadProgressEvent>(
      "voice-model-progress",
      ({ payload }) => {
        if (!active) return;
        setProgress(payload);
        if (payload.status === "error") {
          setError(payload.error ?? "Voice model download failed.");
          setBusyAction(null);
          void refreshStatus();
        } else if (
          payload.status === "ready" ||
          payload.status === "cancelled"
        ) {
          setBusyAction(null);
          if (payload.status === "ready") {
            setError(null);
          }
          void refreshStatus();
        }
      },
    ).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    }).catch(() => {
      // ignore in non-Tauri / test environments
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [refreshStatus]);

  const handleDownload = async () => {
    setError(null);
    setConfirmDelete(false);
    setBusyAction("download");
    try {
      const next = await downloadVoiceModel();
      setStatus(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancelled/i.test(msg)) {
        setError(msg);
      }
      await refreshStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    try {
      const next = await cancelVoiceDownload();
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async () => {
    setError(null);
    setBusyAction("delete");
    try {
      const next = await deleteVoiceModel();
      setStatus(next);
      setProgress(null);
      setConfirmDelete(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRedownload = async () => {
    setError(null);
    setConfirmDelete(false);
    setBusyAction("download");
    try {
      await deleteVoiceModel();
      const next = await downloadVoiceModel();
      setStatus(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancelled/i.test(msg)) {
        setError(msg);
      }
      await refreshStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const isDownloading =
    busyAction === "download" ||
    Boolean(status?.downloading) ||
    progress?.status === "downloading";

  const downloadedBytes =
    progress?.status === "downloading"
      ? progress.downloadedBytes
      : (status?.downloadedBytes ?? 0);
  const totalBytes =
    progress?.status === "downloading"
      ? progress.totalBytes
      : (status?.totalBytes ?? 670_000_000);
  const percent =
    progress?.status === "downloading"
      ? progress.percent
      : totalBytes > 0
        ? Math.min(99, Math.floor((downloadedBytes * 100) / totalBytes))
        : 0;

  return (
    <div className="space-y-5">
      {/* Live Voice Controller Section */}
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium">Live Voice Controller</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Real-time conversational voice assistant that can list projects,
              switch sessions, send prompts, and alert you to agent permissions
              and completions across your workspace.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 shrink-0 cursor-pointer select-none pt-0.5">
            <span className="text-xs font-medium text-muted-foreground">
              {liveConfig.enabled ? "Enabled" : "Disabled"}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={liveConfig.enabled}
              aria-label="Enable Live Voice Controller"
              onClick={() =>
                void persistLiveConfig({
                  ...liveConfig,
                  enabled: !liveConfig.enabled,
                })
              }
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                liveConfig.enabled ? "bg-primary" : "bg-muted-foreground/30"
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-background shadow-sm transition-transform ${
                  liveConfig.enabled ? "translate-x-4.5" : "translate-x-0.5"
                }`}
              />
            </button>
          </label>
        </div>

        {!liveConfig.enabled && (
          <p className="text-xs text-muted-foreground">
            Live Voice Mode is disabled. Enable it above to show the Live Voice
            button in the top bar.
          </p>
        )}

        <div className="rounded-lg border border-border/70 bg-background/60 p-4 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="h-8 w-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
                <AudioLines className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium">
                    Realtime Provider &amp; Credentials
                  </span>
                  {activeProviderKeyStatus?.configured ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[11px] font-medium">
                      <CheckCircle2 className="h-3 w-3" />
                      Key configured (
                      {activeProviderKeyStatus.source === "secret_store"
                        ? "Helix Secrets"
                        : activeProviderKeyStatus.source === "env"
                          ? "Environment"
                          : activeProviderKeyStatus.source}
                      )
                    </span>
                  ) : activeProviderKeyStatus ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-[11px] font-medium">
                      <AlertTriangle className="h-3 w-3" />
                      API key missing
                    </span>
                  ) : null}
                  {liveSaving && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Saving…
                    </span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Helix mints short-lived ephemeral tokens using your stored
                  secret—raw API keys are never exposed to the browser.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-provider"
                className="text-xs font-medium text-foreground block"
              >
                Provider
              </label>
              <select
                id="helix-voice-live-provider"
                aria-label="Live voice provider"
                value={liveConfig.provider}
                onChange={(e) =>
                  handleProviderChange(e.target.value as VoiceLiveProviderKind)
                }
                className="w-full h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="gemini">Gemini Live (WebSocket)</option>
                <option value="openai">OpenAI Realtime (WebRTC)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-voice"
                className="text-xs font-medium text-foreground block"
              >
                Voice
              </label>
              <select
                id="helix-voice-live-voice"
                aria-label="Live voice preset"
                value={liveConfig.voice}
                onChange={(e) =>
                  void persistLiveConfig({
                    ...liveConfig,
                    voice: e.target.value,
                  })
                }
                className="w-full h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                {providerVoices.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
                {liveConfig.voice &&
                  !providerVoices.includes(liveConfig.voice) && (
                    <option value={liveConfig.voice}>{liveConfig.voice}</option>
                  )}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-model"
                className="text-xs font-medium text-foreground block"
              >
                Model
              </label>
              <input
                id="helix-voice-live-model"
                type="text"
                aria-label="Live voice model"
                list="helix-voice-live-model-list"
                value={liveConfig.model}
                onChange={(e) =>
                  setLiveConfig((prev) => ({ ...prev, model: e.target.value }))
                }
                onBlur={() => void persistLiveConfig(liveConfig)}
                className="w-full h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground font-mono focus:outline-none focus:ring-2 focus:ring-ring"
              />
              <datalist id="helix-voice-live-model-list">
                {providerModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-secret"
                className="text-xs font-medium text-foreground flex items-center gap-1"
              >
                <KeyRound className="h-3 w-3 text-muted-foreground" />
                Helix Secret Name
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="helix-voice-live-secret"
                  type="text"
                  aria-label="Helix secret name"
                  value={activeSecretName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setLiveConfig((prev) =>
                      prev.provider === "openai"
                        ? { ...prev, openaiSecretName: val }
                        : { ...prev, geminiSecretName: val },
                    );
                  }}
                  onBlur={() => void persistLiveConfig(liveConfig, true)}
                  className="flex-1 min-w-0 h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label="Refresh API key status"
                  title="Re-check secret status"
                  disabled={liveKeyRefreshing}
                  onClick={() => void handleRefreshLiveKeys()}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${liveKeyRefreshing ? "animate-spin" : ""}`}
                  />
                </Button>
              </div>
              {activeProviderKeyStatus && !activeProviderKeyStatus.configured && (
                <p className="text-[11px] text-muted-foreground">
                  Add <span className="font-mono">{activeSecretName}</span> in
                  Settings → Secrets or set it as an environment variable.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-input-mode"
                className="text-xs font-medium text-foreground block"
              >
                Input Mode
              </label>
              <select
                id="helix-voice-live-input-mode"
                aria-label="Live voice input mode"
                value={liveConfig.inputMode}
                onChange={(e) =>
                  void persistLiveConfig({
                    ...liveConfig,
                    inputMode: e.target.value as VoiceLiveInputMode,
                  })
                }
                className="w-full h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="continuous">Continuous (Hands-free)</option>
                <option value="push_to_talk">Push-to-Talk</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="helix-voice-live-idle-timeout"
                className="text-xs font-medium text-foreground block"
              >
                Idle Auto-Sleep Timeout (seconds)
              </label>
              <input
                id="helix-voice-live-idle-timeout"
                type="number"
                min={30}
                max={3600}
                step={30}
                aria-label="Idle auto-sleep timeout"
                value={liveConfig.idleTimeoutSeconds}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(parsed)) {
                    setLiveConfig((prev) => ({
                      ...prev,
                      idleTimeoutSeconds: parsed,
                    }));
                  }
                }}
                onBlur={() => {
                  const clamped = Math.max(
                    30,
                    Math.min(3600, liveConfig.idleTimeoutSeconds || 300),
                  );
                  void persistLiveConfig({
                    ...liveConfig,
                    idleTimeoutSeconds: clamped,
                  });
                }}
                className="w-full h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>

          <div className="pt-2 border-t border-border/60 space-y-1">
            <div className="text-xs font-medium text-foreground mb-1">
              Proactive Workspace Updates
            </div>
            <div className="divide-y divide-border/50">
              {PROACTIVE_EVENT_META.map((item) => {
                const checked = liveConfig.proactiveEvents[item.key];
                const switchId = `helix-voice-live-event-${item.key}`;
                return (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-3 py-2"
                  >
                    <div className="min-w-0">
                      <label
                        htmlFor={switchId}
                        className="text-xs font-medium text-foreground block cursor-pointer"
                      >
                        {item.label}
                      </label>
                      <p className="text-[11px] text-muted-foreground">
                        {item.description}
                      </p>
                    </div>
                    <button
                      id={switchId}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={item.label}
                      onClick={() =>
                        void persistLiveConfig({
                          ...liveConfig,
                          proactiveEvents: {
                            ...liveConfig.proactiveEvents,
                            [item.key]: !checked,
                          },
                        })
                      }
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                        checked
                          ? "bg-primary border-primary"
                          : "bg-muted border-border"
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform ${
                          checked ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {liveError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {liveError}
            </div>
          )}
        </div>
      </div>

      {/* Local Voice Dictation Section */}
      <div className="space-y-4">
      <div>
        <h3 className="text-sm font-medium">Voice Dictation</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          Transcribe speech locally on your machine into the chat composer. The
          model downloads automatically the first time you click the microphone
          button, or you can manage it here.
        </p>
      </div>

      <div className="rounded-lg border border-border/70 bg-background/60 p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">
                  Microphone &amp; Permissions
                </span>
                {micPermission === "granted" ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[11px] font-medium">
                    <CheckCircle2 className="h-3 w-3" />
                    Allowed
                  </span>
                ) : micPermission === "denied" ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 text-destructive px-2 py-0.5 text-[11px] font-medium">
                    <AlertTriangle className="h-3 w-3" />
                    Blocked
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    Not granted yet
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                Choose which microphone Helix listens to, or re-enable access if
                you previously dismissed or denied the prompt. You can also
                right-click the chat microphone button to switch devices
                quickly.
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="helix-voice-mic-select"
            className="text-xs font-medium text-foreground block"
          >
            Input Device
          </label>
          <div className="flex items-center gap-2">
            <select
              id="helix-voice-mic-select"
              aria-label="Microphone device"
              value={selectedMicId}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedMicId(next);
                setPreferredMicrophoneId(next);
              }}
              className="flex-1 min-w-0 h-8 rounded-md border border-border bg-background/80 px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="">System Default</option>
              {micDevices.map((dev) => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.label}
                </option>
              ))}
              {selectedMicId &&
                !micDevices.some((d) => d.deviceId === selectedMicId) && (
                  <option value={selectedMicId}>
                    Saved microphone (disconnected)
                  </option>
                )}
            </select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Refresh microphones"
              title="Refresh microphone list"
              onClick={() => void refreshMicrophoneInfo()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
          {micDevices.length === 0 && micPermission !== "granted" && (
            <p className="text-[11px] text-muted-foreground">
              Allow microphone access below to reveal device names.
            </p>
          )}
        </div>

        {micMessage && (
          <div
            role={micMessage.kind === "error" ? "alert" : "status"}
            className={
              micMessage.kind === "error"
                ? "rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                : "rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400"
            }
          >
            {micMessage.text}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            size="sm"
            variant={micPermission === "denied" ? "default" : "outline"}
            disabled={micBusy}
            onClick={() => void handleAllowOrResetMicrophone()}
          >
            {micBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Mic className="h-3.5 w-3.5" />
            )}
            {micPermission === "denied"
              ? "Reset & Allow Microphone"
              : micPermission === "granted"
                ? "Re-check Microphone"
                : "Allow Microphone"}
          </Button>
        </div>
      </div>

      <div className="rounded-lg border border-border/70 bg-background/60 p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
              <Mic className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">
                  {status?.modelName ?? "NVIDIA Parakeet TDT 0.6B v3 (INT8)"}
                </span>
                {loading ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Checking…
                  </span>
                ) : isDownloading ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 text-primary px-2 py-0.5 text-[11px] font-medium">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Downloading {percent}%
                  </span>
                ) : status?.installed ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[11px] font-medium">
                    <CheckCircle2 className="h-3 w-3" />
                    Installed
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    Not downloaded
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                Fast local ONNX speech-to-text supporting 25 European languages
                with automatic punctuation. Audio never leaves your device.
              </p>
            </div>
          </div>
        </div>

        {isDownloading && (
          <div className="space-y-1.5 pt-1">
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-150"
                style={{ width: `${Math.max(2, percent)}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="truncate">
                {progress?.currentFile
                  ? `Fetching ${progress.currentFile}…`
                  : "Downloading model files…"}
              </span>
              <span className="shrink-0 tabular-nums">
                {formatBytes(downloadedBytes)} / {formatBytes(totalBytes)} (
                {percent}%)
              </span>
            </div>
          </div>
        )}

        {status && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-xs">
            <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
              <div className="text-[11px] text-muted-foreground">Disk Size</div>
              <div className="font-medium tabular-nums">
                {status.installed
                  ? formatBytes(status.sizeOnDiskBytes)
                  : `~${formatBytes(status.totalBytes)} download`}
              </div>
            </div>
            <div className="rounded-md bg-muted/40 px-2.5 py-1.5 min-w-0">
              <div className="text-[11px] text-muted-foreground">Shortcut</div>
              <div className="font-medium">
                Ctrl+Shift+D{" "}
                <span className="text-muted-foreground font-normal">
                  (Esc discards)
                </span>
              </div>
            </div>
          </div>
        )}

        {status?.modelDir && (
          <div className="text-[11px] text-muted-foreground truncate" title={status.modelDir}>
            Storage: <span className="font-mono">{status.modelDir}</span>
          </div>
        )}

        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="flex items-center gap-2 pt-1 flex-wrap">
          {isDownloading ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleCancel()}
            >
              <X className="h-3.5 w-3.5 mr-1.5" />
              Cancel Download
            </Button>
          ) : status?.installed ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() => void handleRedownload()}
              >
                <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                Re-download
              </Button>
              {confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={busyAction !== null}
                    onClick={() => void handleDelete()}
                  >
                    {busyAction === "delete" ? (
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    Confirm Delete
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setConfirmDelete(false)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                  Delete Model
                </Button>
              )}
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={loading || busyAction !== null}
              onClick={() => void handleDownload()}
            >
              <Download className="h-3.5 w-3.5 mr-1.5" />
              Download Model (~670 MB)
            </Button>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
