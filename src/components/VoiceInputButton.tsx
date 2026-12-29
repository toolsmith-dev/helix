import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, Loader2, Mic, ShieldCheck, X } from "lucide-react";
import {
  cancelVoiceDownload,
  downloadVoiceModel,
  getVoiceStatus,
  onVoiceTranscriptPartial,
  resetMicrophonePermission,
  transcribeVoiceAudio,
  voiceStreamCancel,
  voiceStreamChunk,
  voiceStreamFinish,
  voiceStreamStart,
} from "../api";
import { backendListen, isTauriEnv } from "../backend";
import { cn } from "../lib/utils";
import type { VoiceDownloadProgressEvent } from "../types";
import {
  getPreferredMicrophoneId,
  listMicrophoneDevices,
  requestMicrophoneAccess,
  setPreferredMicrophoneId,
  VOICE_TARGET_SAMPLE_RATE,
  VoiceRecorder,
  type MicrophoneDevice,
} from "../utils/voiceRecorder";

export type VoiceInputPhase =
  | "idle"
  | "downloading"
  | "recording"
  | "transcribing";

export interface VoiceInputState {
  phase: VoiceInputPhase;
  levels: number[];
  durationMs: number;
  downloadPercent: number;
  committedText: string;
  tentativeText: string;
  streaming: boolean;
}

export interface VoiceInputHandle {
  toggle: () => void;
  discard: () => void;
  stopAndTranscribe: () => Promise<string | null>;
}

interface VoiceInputButtonProps {
  sessionId?: string;
  disabled?: boolean;
  liveStreaming?: boolean;
  compact?: boolean;
  onTranscript: (text: string) => void;
  onNotice?: (notice: { kind: "info" | "error"; text: string }) => void;
  onVoiceStateChange?: (state: VoiceInputState) => void;
  className?: string;
}

const MAX_WAVEFORM_SAMPLES = 96;

const VoiceInputButton = forwardRef<VoiceInputHandle, VoiceInputButtonProps>(
  function VoiceInputButton(
    {
      sessionId = "default",
      disabled = false,
      liveStreaming = false,
      compact = false,
      onTranscript,
      onNotice,
      onVoiceStateChange,
      className,
    },
    ref,
  ) {
    const [phase, setPhase] = useState<VoiceInputPhase>("idle");
    const [downloadPercent, setDownloadPercent] = useState(0);
    const [levels, setLevels] = useState<number[]>([]);
    const [durationMs, setDurationMs] = useState(0);
    const [committedText, setCommittedText] = useState("");
    const [tentativeText, setTentativeText] = useState("");
    const [streaming, setStreaming] = useState(false);
    const [micMenu, setMicMenu] = useState<{
      x: number;
      y: number;
      devices: MicrophoneDevice[];
      selectedId: string;
    } | null>(null);
    const micMenuRef = useRef<HTMLDivElement | null>(null);

    const recorderRef = useRef<VoiceRecorder | null>(null);
    const phaseRef = useRef<VoiceInputPhase>("idle");
    const downloadCancelledRef = useRef(false);
    const lastLevelPushRef = useRef(0);
    const streamIdRef = useRef<string | null>(null);
    const isFinishingRef = useRef(false);
    const lastRevisionRef = useRef(0);
    const pendingChunksRef = useRef<Promise<void>>(Promise.resolve());
    const committedTextRef = useRef("");
    const tentativeTextRef = useRef("");

    const updatePhase = useCallback((next: VoiceInputPhase) => {
      phaseRef.current = next;
      setPhase(next);
    }, []);

    useEffect(() => {
      onVoiceStateChange?.({
        phase,
        levels,
        durationMs,
        downloadPercent,
        committedText,
        tentativeText,
        streaming,
      });
    }, [
      phase,
      levels,
      durationMs,
      downloadPercent,
      committedText,
      tentativeText,
      streaming,
      onVoiceStateChange,
    ]);

    // Subscribe to backend download progress events.
    useEffect(() => {
      let active = true;
      let unlisten: (() => void) | null = null;
      void backendListen<VoiceDownloadProgressEvent>(
        "voice-model-progress",
        ({ payload }) => {
          if (!active) return;
          if (payload.status === "downloading") {
            setDownloadPercent(payload.percent);
          } else if (payload.status === "ready") {
            setDownloadPercent(100);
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
    }, []);

    // Subscribe to backend live transcript partial events.
    useEffect(() => {
      let active = true;
      let unlisten: (() => void) | null = null;
      void onVoiceTranscriptPartial((payload) => {
        if (!active) return;
        const currentStreamId = streamIdRef.current;
        if (!currentStreamId || payload.streamId !== currentStreamId) {
          return;
        }
        if (payload.revision < lastRevisionRef.current) {
          return;
        }
        lastRevisionRef.current = payload.revision;
        committedTextRef.current = payload.committed;
        tentativeTextRef.current = payload.tentative;
        setCommittedText(payload.committed);
        setTentativeText(payload.tentative);
      }).then((fn) => {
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
    }, []);

    // Clean up any active recording or stream on unmount.
    useEffect(() => {
      return () => {
        recorderRef.current?.cancel();
        recorderRef.current = null;
        const activeStreamId = streamIdRef.current;
        streamIdRef.current = null;
        if (activeStreamId && !isFinishingRef.current) {
          void voiceStreamCancel(activeStreamId).catch(() => {});
        }
      };
    }, []);

    useEffect(() => {
      if (!micMenu) return;
      const onMouseDown = (e: MouseEvent) => {
        if (
          micMenuRef.current &&
          !micMenuRef.current.contains(e.target as Node)
        ) {
          setMicMenu(null);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") setMicMenu(null);
      };
      const onDismiss = () => setMicMenu(null);
      window.addEventListener("mousedown", onMouseDown);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("blur", onDismiss);
      return () => {
        window.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("blur", onDismiss);
      };
    }, [micMenu]);

    const openMicMenu = async (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const devices = await listMicrophoneDevices();
      const vw = typeof window !== "undefined" ? window.innerWidth : 800;
      const vh = typeof window !== "undefined" ? window.innerHeight : 600;
      const menuW = 240;
      const menuH = Math.min(280, 96 + devices.length * 32);
      setMicMenu({
        x: Math.max(8, Math.min(e.clientX, vw - menuW - 8)),
        y: Math.max(8, Math.min(e.clientY - menuH, vh - menuH - 8)),
        devices,
        selectedId: getPreferredMicrophoneId(),
      });
    };

    const resetLiveTranscript = useCallback(() => {
      committedTextRef.current = "";
      tentativeTextRef.current = "";
      lastRevisionRef.current = 0;
      setCommittedText("");
      setTentativeText("");
      setStreaming(false);
    }, []);

    const stopAndTranscribe = useCallback(async (): Promise<string | null> => {
      const recorder = recorderRef.current;
      if (!recorder || phaseRef.current !== "recording") {
        return null;
      }
      recorderRef.current = null;
      const activeStreamId = streamIdRef.current;
      const recorded = recorder.stop();
      setLevels([]);
      setDurationMs(0);

      const hasPartialText =
        committedTextRef.current.trim().length > 0 ||
        tentativeTextRef.current.trim().length > 0;

      if (recorded.pcm16.length < 1600 && !hasPartialText) {
        streamIdRef.current = null;
        if (activeStreamId) {
          void voiceStreamCancel(activeStreamId).catch(() => {});
        }
        resetLiveTranscript();
        updatePhase("idle");
        onNotice?.({
          kind: "info",
          text: "Recording was too short to transcribe.",
        });
        return null;
      }

      updatePhase("transcribing");
      isFinishingRef.current = true;
      try {
        let result;
        if (activeStreamId) {
          await pendingChunksRef.current;
          streamIdRef.current = null;
          result = await voiceStreamFinish(activeStreamId);
        } else {
          result = await transcribeVoiceAudio(
            recorded.base64,
            recorded.sampleRate,
          );
        }
        const text = result.text.trim();
        resetLiveTranscript();
        updatePhase("idle");
        if (!text) {
          onNotice?.({
            kind: "info",
            text: "No speech detected in recording.",
          });
          return null;
        }
        onTranscript(text);
        return text;
      } catch (err) {
        streamIdRef.current = null;
        resetLiveTranscript();
        updatePhase("idle");
        const msg = err instanceof Error ? err.message : String(err);
        onNotice?.({
          kind: "error",
          text: `Voice transcription failed: ${msg}`,
        });
        return null;
      } finally {
        isFinishingRef.current = false;
      }
    }, [onNotice, onTranscript, resetLiveTranscript, updatePhase]);

    const startRecording = useCallback(async () => {
      const recorder = new VoiceRecorder();
      recorderRef.current = recorder;
      setLevels([]);
      setDurationMs(0);
      lastLevelPushRef.current = 0;
      resetLiveTranscript();
      pendingChunksRef.current = Promise.resolve();

      let activeStreamId: string | null = null;
      if (liveStreaming) {
        try {
          const started = await voiceStreamStart(
            sessionId,
            VOICE_TARGET_SAMPLE_RATE,
          );
          if (started?.streamId) {
            activeStreamId = started.streamId;
            streamIdRef.current = activeStreamId;
            setStreaming(true);
          }
        } catch {
          // Streaming unavailable — fall back cleanly to batch transcribeVoiceAudio on stop.
          streamIdRef.current = null;
          setStreaming(false);
        }
      } else {
        streamIdRef.current = null;
        setStreaming(false);
      }

      try {
        await recorder.start({
          onLevel: (level) => {
            const now = Date.now();
            if (now - lastLevelPushRef.current < 45) return;
            lastLevelPushRef.current = now;
            setLevels((prev) => {
              const next =
                prev.length >= MAX_WAVEFORM_SAMPLES
                  ? prev.slice(prev.length - MAX_WAVEFORM_SAMPLES + 1)
                  : prev.slice();
              next.push(level);
              return next;
            });
          },
          onDurationMs: (ms) => setDurationMs(ms),
          onChunk: (chunk) => {
            if (!streamIdRef.current) return;
            const b64 = chunk.base64;
            pendingChunksRef.current = pendingChunksRef.current.then(() => {
              const sid = streamIdRef.current;
              if (!sid) return;
              return voiceStreamChunk(sid, b64).catch(() => {});
            });
          },
          onMaxDurationReached: () => {
            void stopAndTranscribe();
          },
        });
        updatePhase("recording");
      } catch (err) {
        recorder.cancel();
        recorderRef.current = null;
        if (activeStreamId) {
          streamIdRef.current = null;
          void voiceStreamCancel(activeStreamId).catch(() => {});
        }
        resetLiveTranscript();
        updatePhase("idle");
        const msg = err instanceof Error ? err.message : String(err);
        onNotice?.({ kind: "error", text: msg });
      }
    }, [
      liveStreaming,
      onNotice,
      resetLiveTranscript,
      sessionId,
      stopAndTranscribe,
      updatePhase,
    ]);

    const startDictation = useCallback(async () => {
      if (disabled || phaseRef.current !== "idle") return;
      downloadCancelledRef.current = false;

      try {
        const status = await getVoiceStatus();
        if (!status.installed) {
          setDownloadPercent(
            status.totalBytes > 0
              ? Math.min(
                  99,
                  Math.floor((status.downloadedBytes * 100) / status.totalBytes),
                )
              : 0,
          );
          updatePhase("downloading");
          await downloadVoiceModel();
          if (downloadCancelledRef.current) {
            updatePhase("idle");
            return;
          }
        }
      } catch (err) {
        updatePhase("idle");
        const msg = err instanceof Error ? err.message : String(err);
        if (!downloadCancelledRef.current && !/cancelled/i.test(msg)) {
          onNotice?.({
            kind: "error",
            text: `Failed to download voice model: ${msg}`,
          });
        }
        return;
      }

      await startRecording();
    }, [disabled, onNotice, startRecording, updatePhase]);

    const discard = useCallback(() => {
      if (phaseRef.current === "recording") {
        recorderRef.current?.cancel();
        recorderRef.current = null;
        const activeStreamId = streamIdRef.current;
        streamIdRef.current = null;
        if (activeStreamId) {
          void voiceStreamCancel(activeStreamId).catch(() => {});
        }
        setLevels([]);
        setDurationMs(0);
        resetLiveTranscript();
        updatePhase("idle");
      } else if (phaseRef.current === "downloading") {
        downloadCancelledRef.current = true;
        void cancelVoiceDownload().catch(() => {});
        updatePhase("idle");
      }
    }, [resetLiveTranscript, updatePhase]);

    const toggle = useCallback(() => {
      if (phaseRef.current === "recording") {
        void stopAndTranscribe();
      } else if (phaseRef.current === "idle") {
        void startDictation();
      }
    }, [startDictation, stopAndTranscribe]);

    useImperativeHandle(
      ref,
      () => ({
        toggle,
        discard,
        stopAndTranscribe,
      }),
      [toggle, discard, stopAndTranscribe],
    );

    if (phase === "downloading") {
      return (
        <div
          data-testid="voice-download-pill"
          className={cn(
            "inline-flex items-center gap-1.5 px-2.5 rounded-lg border border-border bg-muted/70 text-xs text-foreground shrink-0",
            compact ? "h-7" : "h-8",
            className,
            "w-auto",
          )}
          title="Downloading Parakeet voice model…"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
          <span className="tabular-nums whitespace-nowrap">
            Model {downloadPercent}%
          </span>
          <button
            type="button"
            aria-label="Cancel voice model download"
            title="Cancel download"
            onClick={(e) => {
              e.stopPropagation();
              discard();
            }}
            className="ml-0.5 p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      );
    }

    if (phase === "recording") {
      return (
        <button
          type="button"
          aria-label="Stop recording"
          title="Stop recording and transcribe (Esc to discard)"
          onClick={(e) => {
            e.stopPropagation();
            void stopAndTranscribe();
          }}
          className={cn(
            "rounded-lg inline-flex items-center justify-center border border-border/70 bg-muted/80 hover:bg-muted transition-colors shrink-0",
            compact ? "h-7 w-7" : "h-8 w-8",
            className,
          )}
        >
          <span className="h-2.5 w-2.5 rounded-[2px] bg-red-500 block" />
        </button>
      );
    }

    if (phase === "transcribing") {
      return (
        <button
          type="button"
          disabled
          aria-label="Transcribing voice input"
          title="Transcribing…"
          className={cn(
            "rounded-lg inline-flex items-center justify-center border border-border/60 bg-muted/60 text-muted-foreground shrink-0",
            compact ? "h-7 w-7" : "h-8 w-8",
            className,
          )}
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        </button>
      );
    }

    return (
      <>
        <button
          type="button"
          disabled={disabled}
          aria-label="Voice input"
          title="Dictate (Ctrl+Shift+D) — right-click to switch microphone"
          onClick={(e) => {
            e.stopPropagation();
            setMicMenu(null);
            void startDictation();
          }}
          onContextMenu={(e) => {
            void openMicMenu(e);
          }}
          className={cn(
            "rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0",
            compact ? "h-7 w-7" : "h-8 w-8",
            className,
          )}
        >
          <Mic className="h-4 w-4" />
        </button>
        {micMenu &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={micMenuRef}
              role="menu"
              aria-label="Select microphone"
              style={{ left: micMenu.x, top: micMenu.y }}
              className="fixed z-[110] w-60 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs select-none"
            >
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Microphone
              </div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={micMenu.selectedId === ""}
                onClick={() => {
                  setPreferredMicrophoneId("");
                  setMicMenu(null);
                  onNotice?.({
                    kind: "info",
                    text: "Microphone set to System Default.",
                  });
                }}
                className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground text-left cursor-pointer"
              >
                <span className="truncate">System Default</span>
                {micMenu.selectedId === "" && (
                  <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                )}
              </button>
              {micMenu.devices.map((dev) => (
                <button
                  key={dev.deviceId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={micMenu.selectedId === dev.deviceId}
                  onClick={() => {
                    setPreferredMicrophoneId(dev.deviceId);
                    setMicMenu(null);
                    onNotice?.({
                      kind: "info",
                      text: `Microphone set to ${dev.label}.`,
                    });
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground text-left cursor-pointer"
                >
                  <span className="truncate">{dev.label}</span>
                  {micMenu.selectedId === dev.deviceId && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
              ))}
              <div className="my-1 border-t border-border/70" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMicMenu(null);
                  void (async () => {
                    try {
                      if (isTauriEnv()) {
                        await resetMicrophonePermission(true);
                      }
                      await requestMicrophoneAccess(getPreferredMicrophoneId());
                      onNotice?.({
                        kind: "info",
                        text: "Microphone permission enabled.",
                      });
                    } catch (err) {
                      onNotice?.({
                        kind: "error",
                        text:
                          err instanceof Error
                            ? err.message
                            : "Could not enable microphone permission.",
                      });
                    }
                  })();
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground text-left cursor-pointer"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <span>Reset &amp; Allow Microphone</span>
              </button>
            </div>,
            document.body,
          )}
      </>
    );
  },
);

export default VoiceInputButton;
