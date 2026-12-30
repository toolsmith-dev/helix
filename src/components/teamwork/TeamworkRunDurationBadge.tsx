import { memo } from "react";
import { Clock } from "lucide-react";
import type { TeamworkRun } from "../../types";
import { cn } from "../../lib/utils";
import {
  computeTeamworkRunDuration,
  useTeamworkDurationClock,
} from "../../utils/teamworkDuration";

interface TeamworkRunDurationBadgeProps {
  run: TeamworkRun;
  compact?: boolean;
  className?: string;
}

const TeamworkRunDurationBadge = memo(function TeamworkRunDurationBadge({
  run,
  compact = false,
  className,
}: TeamworkRunDurationBadgeProps) {
  const nowMs = useTeamworkDurationClock(run);
  const runDuration = computeTeamworkRunDuration(run, nowMs);

  if (!runDuration) {
    return null;
  }

  const statusLabel = run.status.replace("_", " ");
  const title = runDuration.isLive
    ? `Teamwork run elapsed time (${statusLabel})`
    : `Teamwork run total duration (${statusLabel})`;

  return (
    <div
      data-testid="session-teamwork-run-duration"
      data-live={runDuration.isLive ? "true" : "false"}
      title={title}
      aria-label={`Teamwork run duration ${runDuration.formatted}`}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-mono tabular-nums shrink-0 transition-colors",
        runDuration.isLive
          ? "border-loop/35 bg-loop/10 text-loop font-medium"
          : run.status === "completed"
            ? "border-success/30 bg-success/10 text-success font-medium"
            : run.status === "failed"
              ? "border-danger/35 bg-danger/10 text-danger font-medium"
              : "border-border/80 bg-background/70 text-foreground/90 font-medium",
        className,
      )}
    >
      {runDuration.isLive && (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-loop animate-pulse shrink-0"
        />
      )}
      <Clock className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
      {!compact && (
        <span className="font-sans text-[10px] uppercase tracking-wide opacity-80 hidden sm:inline">
          {runDuration.isLive ? "Elapsed" : statusLabel}
        </span>
      )}
      <span>{runDuration.formatted}</span>
    </div>
  );
});

export default TeamworkRunDurationBadge;
