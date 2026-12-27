import { Loader2, X } from "lucide-react";
import { cn } from "../lib/utils";
import VoiceWaveform from "./VoiceWaveform";

export interface LiveTranscriptPreviewProps {
  committed: string;
  tentative: string;
  levels: number[];
  durationMs: number;
  phase: "recording" | "transcribing";
  onCancel?: () => void;
  className?: string;
}

export function formatVoiceDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Non-destructive live transcript preview strip rendered inside the composer
 * during voice dictation. Displays committed text in normal foreground and
 * tentative words dimmed alongside a compact waveform and timer without
 * mutating the textarea draft, clipboard, or undo history.
 */
export default function LiveTranscriptPreview({
  committed,
  tentative,
  levels,
  durationMs,
  phase,
  onCancel,
  className,
}: LiveTranscriptPreviewProps) {
  const trimmedCommitted = committed.trim();
  const trimmedTentative = tentative.trim();
  const hasTranscript =
    trimmedCommitted.length > 0 || trimmedTentative.length > 0;
  const needsSpacer =
    trimmedCommitted.length > 0 && trimmedTentative.length > 0;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={
        phase === "transcribing"
          ? "Finalizing voice transcript"
          : "Live voice transcript preview"
      }
      data-testid="live-transcript-preview"
      className={cn(
        "flex items-start gap-2.5 px-3 py-2 border-b border-border/60 bg-muted/35 rounded-t-xl text-sm transition-colors",
        className,
      )}
    >
      <div className="flex items-center gap-2 shrink-0 pt-0.5">
        {phase === "transcribing" ? (
          <Loader2
            className="h-3 w-3 animate-spin text-primary shrink-0"
            aria-hidden="true"
          />
        ) : (
          <span
            className="h-2 w-2 rounded-full bg-red-500 animate-pulse shrink-0"
            aria-hidden="true"
          />
        )}
        <VoiceWaveform variant="compact" levels={levels} />
        <span
          data-testid="live-transcript-timer"
          className="text-xs font-mono tabular-nums text-muted-foreground min-w-[2.25rem]"
        >
          {formatVoiceDuration(durationMs)}
        </span>
      </div>

      <div className="flex-1 min-w-0 max-h-24 overflow-y-auto leading-relaxed whitespace-pre-wrap break-words">
        {hasTranscript ? (
          <>
            {trimmedCommitted.length > 0 && (
              <span
                data-testid="live-transcript-committed"
                className="text-foreground"
              >
                {trimmedCommitted}
              </span>
            )}
            {needsSpacer && " "}
            {trimmedTentative.length > 0 && (
              <span
                data-testid="live-transcript-tentative"
                className="text-muted-foreground/60"
              >
                {trimmedTentative}
              </span>
            )}
          </>
        ) : (
          <span
            data-testid="live-transcript-placeholder"
            className="text-muted-foreground/70 italic text-xs"
          >
            {phase === "transcribing" ? "Finalizing…" : "Listening…"}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {phase === "recording" && (
          <span className="hidden sm:inline text-[11px] text-muted-foreground/70 select-none">
            Esc to cancel
          </span>
        )}
        {onCancel && phase === "recording" && (
          <button
            type="button"
            aria-label="Cancel voice recording"
            title="Cancel recording (Esc)"
            onClick={(e) => {
              e.stopPropagation();
              onCancel();
            }}
            className="h-6 w-6 rounded-md inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
