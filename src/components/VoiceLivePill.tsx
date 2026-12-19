import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  Hand,
  Loader2,
  Mic,
  MicOff,
  Moon,
  PhoneOff,
  Play,
  Radio,
  RotateCcw,
  Settings,
  ShieldAlert,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { cn } from "../lib/utils";
import type {
  VoiceLiveSnapshot,
  VoiceLiveTranscriptEntry,
} from "../voiceLive/types";
import { Button } from "./ui/button";

export interface VoiceLivePillProps {
  snapshot: VoiceLiveSnapshot;
  subscribeAudioLevel?: (listener: (level: number) => void) => () => void;
  onStart: () => void;
  onStop: () => void;
  onSleep: () => void;
  onWake: () => void;
  onToggleMute: () => void;
  onToggleInputMode: () => void;
  onPushToTalkChange: (active: boolean) => void;
  onInterrupt: () => void;
  onConfirmAction: (callId: string, approved: boolean) => void;
  onOpenSettings?: () => void;
}

type DrawerFilter = "all" | "transcript" | "tools";

const WAVEFORM_WEIGHTS = [0.45, 0.85, 1.0, 0.75, 0.5];

function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function getProviderLabel(provider: VoiceLiveSnapshot["provider"]): string {
  return provider === "openai" ? "OpenAI Realtime" : "Gemini Live";
}

function filterEntries(
  entries: VoiceLiveTranscriptEntry[],
  filter: DrawerFilter,
): VoiceLiveTranscriptEntry[] {
  if (filter === "transcript") {
    return entries.filter(
      (entry) => entry.role === "user" || entry.role === "assistant",
    );
  }
  if (filter === "tools") {
    return entries.filter(
      (entry) => entry.role === "tool" || entry.role === "system",
    );
  }
  return entries;
}

export default function VoiceLivePill({
  snapshot,
  subscribeAudioLevel,
  onStart,
  onStop,
  onSleep,
  onWake,
  onToggleMute,
  onToggleInputMode,
  onPushToTalkChange,
  onInterrupt,
  onConfirmAction,
  onOpenSettings,
}: VoiceLivePillProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filter, setFilter] = useState<DrawerFilter>("all");
  const [liveAudioLevel, setLiveAudioLevel] = useState<number>(
    snapshot.audioLevel || 0,
  );
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!subscribeAudioLevel) {
      setLiveAudioLevel(snapshot.audioLevel || 0);
      return;
    }
    return subscribeAudioLevel(setLiveAudioLevel);
  }, [subscribeAudioLevel, snapshot.audioLevel]);

  const visibleEntries = filterEntries(snapshot.transcript, filter);

  useEffect(() => {
    if (drawerOpen && logEndRef.current) {
      logEndRef.current.scrollIntoView?.({ behavior: "smooth" });
    }
  }, [drawerOpen, visibleEntries.length]);

  if (snapshot.state === "idle") {
    return null;
  }

  const isConnecting = snapshot.state === "connecting";
  const isListening = snapshot.state === "listening";
  const isSpeaking = snapshot.state === "speaking";
  const isSleeping = snapshot.state === "sleeping";
  const isError = snapshot.state === "error";
  const isActive = isListening || isSpeaking;
  const isPtt = snapshot.inputMode === "push_to_talk";

  const clampedLevel = Math.max(0, Math.min(1, liveAudioLevel || 0));
  const showLiveWave =
    (isListening || isSpeaking) &&
    !snapshot.muted &&
    (!isPtt || snapshot.pushToTalkActive || isSpeaking);

  const statusText = isConnecting
    ? "Connecting…"
    : isSleeping
      ? "Sleeping"
      : isError
        ? "Voice Error"
        : isSpeaking
          ? "Speaking"
          : snapshot.muted
            ? "Muted"
            : isPtt
              ? snapshot.pushToTalkActive
                ? "Talking"
                : "Push to talk"
              : "Listening";

  const toolCount = snapshot.transcript.filter((e) => e.role === "tool").length;
  const transcriptCount = snapshot.transcript.filter(
    (e) => e.role === "user" || e.role === "assistant",
  ).length;

  return (
    <div
      role="region"
      aria-label="Live Voice Controller"
      data-voice-live-state={snapshot.state}
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex flex-col items-center gap-2 max-w-[calc(100vw-1.5rem)]"
    >
      {/* Pending guardrailed action confirmation cards */}
      {snapshot.pendingConfirmations.length > 0 && (
        <div
          role="alert"
          aria-label="Pending voice confirmations"
          className="w-[min(28rem,calc(100vw-1.5rem))] space-y-1.5"
        >
          {snapshot.pendingConfirmations.map((pending) => (
            <div
              key={pending.callId}
              className="rounded-xl border border-amber-500/40 bg-card/95 backdrop-blur-md shadow-xl p-3 text-xs space-y-2"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-foreground">
                    Confirm: {pending.actionSummary}
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {pending.message}
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => onConfirmAction(pending.callId, false)}
                >
                  <X className="h-3 w-3 mr-1" />
                  Deny
                </Button>
                <Button
                  type="button"
                  size="xs"
                  onClick={() => onConfirmAction(pending.callId, true)}
                >
                  <Check className="h-3 w-3 mr-1" />
                  Confirm
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Expandable Transcript + Tool-Call Drawer */}
      {drawerOpen && (
        <div
          role="dialog"
          aria-label="Live Voice transcript and tool log"
          className="w-[min(30rem,calc(100vw-1.5rem))] rounded-2xl border border-border bg-card/95 backdrop-blur-md shadow-2xl overflow-hidden flex flex-col"
        >
          <div className="px-3.5 py-2.5 border-b border-border flex items-center justify-between gap-2 bg-muted/30">
            <div className="min-w-0 flex items-center gap-2">
              <Radio className="h-3.5 w-3.5 text-primary shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground truncate">
                  {getProviderLabel(snapshot.provider)}
                </div>
                <div className="text-[10px] text-muted-foreground truncate">
                  {snapshot.voice} · {snapshot.model}
                  {snapshot.runningSessionCount > 0 &&
                    ` · ${snapshot.runningSessionCount} active ${snapshot.runningSessionCount === 1 ? "agent" : "agents"}`}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {onOpenSettings && (
                <button
                  type="button"
                  aria-label="Open Voice Settings"
                  title="Voice Settings"
                  onClick={onOpenSettings}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                aria-label="Close voice drawer"
                title="Close drawer"
                onClick={() => setDrawerOpen(false)}
                className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="px-3 py-1.5 border-b border-border/70 flex items-center justify-between gap-2 bg-background/40">
            <div
              role="tablist"
              aria-label="Voice log filter"
              className="inline-flex items-center gap-1"
            >
              {(
                [
                  { id: "all", label: `All (${snapshot.transcript.length})` },
                  { id: "transcript", label: `Transcript (${transcriptCount})` },
                  { id: "tools", label: `Tools (${toolCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.id}
                  onClick={() => setFilter(tab.id)}
                  className={cn(
                    "px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer",
                    filter === tab.id
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            {snapshot.lastStatusNote && (
              <span className="text-[10px] text-muted-foreground truncate max-w-[160px]">
                {snapshot.lastStatusNote}
              </span>
            )}
          </div>

          {snapshot.lastError && (
            <div
              role="alert"
              className="mx-3 mt-2.5 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-start justify-between gap-2"
            >
              <span className="min-w-0 break-words">{snapshot.lastError}</span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="shrink-0 underline font-medium cursor-pointer"
                >
                  Settings
                </button>
              )}
            </div>
          )}

          <div className="max-h-64 overflow-y-auto px-3 py-2.5 space-y-2 text-xs">
            {visibleEntries.length === 0 ? (
              <p className="text-center text-muted-foreground py-6 text-[11px]">
                {filter === "tools"
                  ? "No tool calls yet. Ask Helix to list projects, switch sessions, or send a prompt."
                  : "Speak naturally to control your workspace, check active agents, or navigate Helix."}
              </p>
            ) : (
              visibleEntries.map((entry) => (
                <div
                  key={entry.id}
                  className={cn(
                    "rounded-lg px-2.5 py-1.5 space-y-0.5",
                    entry.role === "user" &&
                      "bg-primary/10 border border-primary/20 text-foreground ml-6",
                    entry.role === "assistant" &&
                      "bg-muted/60 border border-border/60 text-foreground mr-6",
                    entry.role === "tool" &&
                      (entry.confirmationRequired
                        ? "bg-amber-500/10 border border-amber-500/30 text-foreground"
                        : "bg-muted/40 border border-border/50 text-foreground"),
                    entry.role === "system" &&
                      "bg-transparent text-muted-foreground italic text-[11px] text-center py-0.5",
                  )}
                >
                  {entry.role !== "system" && (
                    <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                      <span className="font-semibold uppercase tracking-wide inline-flex items-center gap-1">
                        {entry.role === "tool" && (
                          <Wrench className="h-2.5 w-2.5 shrink-0" />
                        )}
                        {entry.role === "user"
                          ? "You"
                          : entry.role === "assistant"
                            ? "Helix"
                            : entry.toolName || "Tool"}
                      </span>
                      <span className="tabular-nums">
                        {formatTime(entry.timestamp)}
                      </span>
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words leading-relaxed">
                    {entry.text.trim()}
                  </div>
                </div>
              ))
            )}
            <div ref={logEndRef} />
          </div>
        </div>
      )}

      {/* Main Floating Pill */}
      <div
        className={cn(
          "rounded-full border bg-card/95 backdrop-blur-md shadow-2xl px-2.5 py-1.5 flex items-center gap-1.5 sm:gap-2 transition-colors",
          isError
            ? "border-destructive/50"
            : isSpeaking
              ? "border-primary/50"
              : isListening && !snapshot.muted
                ? "border-emerald-500/40"
                : "border-border",
        )}
      >
        {/* State indicator + status label */}
        <div className="flex items-center gap-2 pl-1 pr-1 min-w-0">
          {isConnecting ? (
            <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
          ) : isError ? (
            <AlertTriangle className="h-3.5 w-3.5 text-destructive shrink-0" />
          ) : isSleeping ? (
            <Moon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          ) : isSpeaking ? (
            <AudioLines className="h-3.5 w-3.5 text-primary animate-pulse shrink-0" />
          ) : (
            <span
              className={cn(
                "h-2 w-2 rounded-full shrink-0",
                snapshot.muted
                  ? "bg-muted-foreground/60"
                  : "bg-emerald-500 animate-pulse",
              )}
            />
          )}
          <span
            className={cn(
              "text-xs font-medium whitespace-nowrap",
              isError ? "text-destructive" : "text-foreground",
            )}
          >
            {statusText}
          </span>
        </div>

        {/* Live Waveform / Audio Level Bars */}
        <div
          data-testid="voice-live-waveform"
          aria-hidden="true"
          className="flex items-center gap-0.5 h-5 px-1"
        >
          {WAVEFORM_WEIGHTS.map((weight, idx) => {
            const level = showLiveWave
              ? Math.max(0.18, Math.min(1, clampedLevel * weight + (isSpeaking ? 0.35 * weight : 0.08)))
              : 0.15;
            return (
              <span
                key={idx}
                style={{ height: `${Math.round(level * 18)}px` }}
                className={cn(
                  "w-0.5 rounded-full transition-[height] duration-100",
                  isError
                    ? "bg-destructive/50"
                    : isSpeaking
                      ? "bg-primary"
                      : showLiveWave
                        ? "bg-emerald-500"
                        : "bg-muted-foreground/35",
                )}
              />
            );
          })}
        </div>

        <div className="h-4 w-px bg-border/70 shrink-0" />

        {/* Controls */}
        <div className="flex items-center gap-1">
          {/* Interrupt speaking */}
          {isSpeaking && (
            <button
              type="button"
              aria-label="Interrupt response"
              title="Stop speaking"
              onClick={onInterrupt}
              className="h-7 w-7 inline-flex items-center justify-center rounded-full bg-primary/15 text-primary hover:bg-primary/25 transition-colors cursor-pointer"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          )}

          {/* Mute toggle */}
          {(isActive || isConnecting) && (
            <button
              type="button"
              aria-label={snapshot.muted ? "Unmute microphone" : "Mute microphone"}
              aria-pressed={snapshot.muted}
              title={snapshot.muted ? "Unmute microphone" : "Mute microphone"}
              onClick={onToggleMute}
              className={cn(
                "h-7 w-7 inline-flex items-center justify-center rounded-full transition-colors cursor-pointer",
                snapshot.muted
                  ? "bg-destructive/15 text-destructive hover:bg-destructive/25"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {snapshot.muted ? (
                <MicOff className="h-3.5 w-3.5" />
              ) : (
                <Mic className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {/* Push-to-talk mode toggle */}
          {(isActive || isConnecting) && (
            <button
              type="button"
              aria-label={
                isPtt
                  ? "Switch to continuous listening"
                  : "Switch to push-to-talk"
              }
              aria-pressed={isPtt}
              title={
                isPtt
                  ? "Push-to-talk mode (click for continuous)"
                  : "Continuous mode (click for push-to-talk)"
              }
              onClick={onToggleInputMode}
              className={cn(
                "h-7 px-2 inline-flex items-center gap-1 rounded-full text-[11px] font-medium transition-colors cursor-pointer",
                isPtt
                  ? "bg-primary/15 text-primary hover:bg-primary/25"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <Hand className="h-3 w-3 shrink-0" />
              <span className="hidden sm:inline">PTT</span>
            </button>
          )}

          {/* Hold-to-talk trigger when in push-to-talk mode */}
          {isActive && isPtt && (
            <button
              type="button"
              aria-label="Hold to talk"
              aria-pressed={snapshot.pushToTalkActive}
              title="Hold while speaking"
              onMouseDown={() => onPushToTalkChange(true)}
              onMouseUp={() => onPushToTalkChange(false)}
              onMouseLeave={() => {
                if (snapshot.pushToTalkActive) onPushToTalkChange(false);
              }}
              onTouchStart={() => onPushToTalkChange(true)}
              onTouchEnd={() => onPushToTalkChange(false)}
              onBlur={() => {
                if (snapshot.pushToTalkActive) onPushToTalkChange(false);
              }}
              className={cn(
                "h-7 px-2.5 inline-flex items-center gap-1 rounded-full text-[11px] font-medium transition-colors cursor-pointer select-none",
                snapshot.pushToTalkActive
                  ? "bg-emerald-500 text-white shadow-sm"
                  : "bg-secondary text-secondary-foreground hover:bg-secondary/80",
              )}
            >
              <Mic className="h-3 w-3 shrink-0" />
              <span>Hold</span>
            </button>
          )}

          {/* Sleep / Wake / Retry */}
          {isActive && (
            <button
              type="button"
              aria-label="Sleep live voice"
              title="Sleep (pause connection)"
              onClick={onSleep}
              className="h-7 w-7 inline-flex items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            >
              <Moon className="h-3.5 w-3.5" />
            </button>
          )}

          {isSleeping && (
            <button
              type="button"
              aria-label="Wake live voice"
              title="Wake Live Voice Controller"
              onClick={onWake}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 text-[11px] font-medium transition-colors cursor-pointer"
            >
              <Play className="h-3 w-3 shrink-0 fill-current" />
              <span>Wake</span>
            </button>
          )}

          {isError && (
            <button
              type="button"
              aria-label="Retry live voice"
              title="Retry connection"
              onClick={onStart}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 text-[11px] font-medium transition-colors cursor-pointer"
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
              <span>Retry</span>
            </button>
          )}

          {/* Expand / collapse transcript & tool drawer */}
          <button
            type="button"
            aria-label={
              drawerOpen ? "Collapse voice drawer" : "Expand voice drawer"
            }
            aria-expanded={drawerOpen}
            title={
              drawerOpen
                ? "Hide transcript & tool log"
                : "Show transcript & tool log"
            }
            onClick={() => setDrawerOpen((prev) => !prev)}
            className={cn(
              "relative h-7 w-7 inline-flex items-center justify-center rounded-full transition-colors cursor-pointer",
              drawerOpen
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {drawerOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
            {!drawerOpen && snapshot.transcript.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary" />
            )}
          </button>

          {/* Disconnect */}
          <button
            type="button"
            aria-label="Disconnect live voice"
            title="Disconnect Live Voice"
            onClick={onStop}
            className="h-7 w-7 inline-flex items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive transition-colors cursor-pointer"
          >
            <PhoneOff className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
