import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Server,
} from "lucide-react";
import type { RemoteDelegationSnapshot } from "../types";
import { cn } from "../lib/utils";

interface RemoteWorkersBadgeProps {
  runs: RemoteDelegationSnapshot[];
  onOpenSession?: (sessionId: string) => void;
}

export default function RemoteWorkersBadge({
  runs,
  onOpenSession,
}: RemoteWorkersBadgeProps) {
  const [open, setOpen] = useState(false);

  if (runs.length === 0) return null;

  const runningCount = runs.filter(
    (r) => r.status.toLowerCase() === "running",
  ).length;

  return (
    <div className="relative" data-testid="remote-workers-badge">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-border/80 bg-muted/40 hover:bg-muted text-xs text-foreground cursor-pointer"
      >
        {runningCount > 0 ? (
          <Loader2 className="h-3.5 w-3.5 text-primary animate-spin" />
        ) : (
          <Server className="h-3.5 w-3.5 text-primary" />
        )}
        <span>
          {runs.length}{" "}
          {runs.length === 1 ? "Remote Worker" : "Remote Workers"}
          {runningCount > 0 ? ` · ${runningCount} running` : ""}
        </span>
        {open ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div
          className="absolute bottom-full left-0 mb-1.5 w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl p-1.5 z-50 space-y-1"
          data-testid="remote-workers-popover"
        >
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Remote Workers
          </div>
          {runs.map((run) => {
            const st = run.status.toLowerCase();
            const statusTone =
              st === "running"
                ? "text-primary"
                : st === "failed" || st === "error"
                  ? "text-danger"
                  : st === "cancelled"
                    ? "text-warning"
                    : "text-success";
            return (
              <button
                key={run.remoteTaskId}
                type="button"
                title={run.error ?? `Open ${run.nodeName} worker session`}
                onClick={() => {
                  onOpenSession?.(run.sessionId);
                  setOpen(false);
                }}
                className="group w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-accent cursor-pointer"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Server className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {run.nodeName}
                    </span>
                    <span className="block truncate text-[10px] text-muted-foreground">
                      {run.title}
                    </span>
                    {run.error && (
                      <span className="block truncate text-[10px] text-danger mt-0.5">
                        {run.error}
                      </span>
                    )}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 shrink-0">
                  <span className={cn("text-[10px]", statusTone)}>
                    {run.status}
                  </span>
                  <ExternalLink className="h-3 w-3 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
