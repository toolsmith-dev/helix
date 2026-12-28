import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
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
  getVoiceStatus,
  resetMicrophonePermission,
} from "../api";
import { backendListen, isTauriEnv } from "../backend";
import type { VoiceDownloadProgressEvent, VoiceModelStatus } from "../types";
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
import { loadSettings, saveSettings, type AppSettings } from "../settings";
import { cn } from "../lib/utils";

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

interface VoiceSettingsPanelProps {
  settings?: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
}

export default function VoiceSettingsPanel({
  settings,
  onUpdateSettings,
}: VoiceSettingsPanelProps = {}) {
  const { t } = useTranslation("settings");
  const [localLiveStreaming, setLocalLiveStreaming] = useState<boolean>(
    () => settings?.voiceLiveStreaming ?? loadSettings().voiceLiveStreaming,
  );
  const voiceLiveStreaming =
    settings !== undefined
      ? Boolean(settings.voiceLiveStreaming)
      : localLiveStreaming;

  const handleToggleLiveStreaming = (next: boolean) => {
    setLocalLiveStreaming(next);
    if (onUpdateSettings) {
      onUpdateSettings({ voiceLiveStreaming: next });
    } else {
      const current = loadSettings();
      saveSettings({ ...current, voiceLiveStreaming: next });
    }
  };
  const [localPrewarmModel, setLocalPrewarmModel] = useState<boolean>(
    () => settings?.voicePrewarmModel ?? loadSettings().voicePrewarmModel,
  );
  const voicePrewarmModel =
    settings !== undefined
      ? Boolean(settings.voicePrewarmModel)
      : localPrewarmModel;

  const handleTogglePrewarmModel = (next: boolean) => {
    setLocalPrewarmModel(next);
    if (onUpdateSettings) {
      onUpdateSettings({ voicePrewarmModel: next });
    } else {
      const current = loadSettings();
      saveSettings({ ...current, voicePrewarmModel: next });
    }
  };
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
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-medium">{t("voice.title")}</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          {t("voice.subtitle")}
        </p>
      </div>

      <div className="rounded-lg border bg-card/50 p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">
                  {t("voice.microphonePermissions")}
                </span>
                {micPermission === "granted" ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[11px] font-medium">
                    <CheckCircle2 className="h-3 w-3" />
                    {t("voice.allowed")}
                  </span>
                ) : micPermission === "denied" ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 text-destructive px-2 py-0.5 text-[11px] font-medium">
                    <AlertTriangle className="h-3 w-3" />
                    {t("voice.blocked")}
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {t("voice.notGrantedYet")}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                {t("voice.microphoneDescription")}
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="helix-voice-mic-select"
            className="text-xs font-medium text-foreground block"
          >
            {t("voice.inputDevice")}
          </label>
          <div className="flex items-center gap-2">
            <select
              id="helix-voice-mic-select"
              aria-label={t("voice.microphoneDeviceAria")}
              value={selectedMicId}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedMicId(next);
                setPreferredMicrophoneId(next);
              }}
              className="flex-1 min-w-0 h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="">{t("voice.systemDefault")}</option>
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

      <div className="rounded-lg border bg-card/50 p-4 space-y-3">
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

      <div className="rounded-lg border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <label
              htmlFor="setting-voice-prewarm-model"
              className="text-sm font-medium cursor-pointer"
            >
              Preload NVIDIA Parakeet TDT 0.6B v3 (INT8) at startup
            </label>
            <p className="text-xs text-muted-foreground">
              Preloads the ~636 MB ONNX model into memory at app startup so
              first dictation is instant. Off by default — when off, the model
              loads lazily on first dictation and unloads after 5 minutes idle.
              If the model isn't installed, preload is a no-op (the model still
              lazy-loads or downloads through the existing flow).
            </p>
          </div>
          <button
            id="setting-voice-prewarm-model"
            type="button"
            role="switch"
            aria-checked={voicePrewarmModel}
            onClick={() => handleTogglePrewarmModel(!voicePrewarmModel)}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring mt-0.5",
              voicePrewarmModel ? "bg-primary" : "bg-muted-foreground/30",
            )}
          >
            <span
              className={cn(
                "pointer-events-none block h-4 w-4 rounded-full bg-background shadow-sm transition-transform",
                voicePrewarmModel ? "translate-x-4" : "translate-x-0",
              )}
            />
          </button>
        </div>
      </div>

      <div className="rounded-lg border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <label
                htmlFor="setting-voice-live-streaming"
                className="text-sm font-medium cursor-pointer"
              >
                Live streaming transcription
              </label>
              <span className="inline-flex items-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide">
                Experimental
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Transcribe speech incrementally while you talk instead of
              transcribing the full recording when you stop. Leave off for the
              classic record-then-transcribe behavior.
            </p>
          </div>
          <button
            id="setting-voice-live-streaming"
            type="button"
            role="switch"
            aria-checked={voiceLiveStreaming}
            onClick={() => handleToggleLiveStreaming(!voiceLiveStreaming)}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring mt-0.5",
              voiceLiveStreaming ? "bg-primary" : "bg-muted-foreground/30",
            )}
          >
            <span
              className={cn(
                "pointer-events-none block h-4 w-4 rounded-full bg-background shadow-sm transition-transform",
                voiceLiveStreaming ? "translate-x-4" : "translate-x-0",
              )}
            />
          </button>
        </div>
      </div>
    </div>
  );
}
