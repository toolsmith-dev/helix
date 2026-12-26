import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  HardDrive,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { cleanupMergedWorktrees, listWorktreeStorageSummary } from "../api";
import {
  MAX_LOW_DISK_SPACE_WARNING_GB,
  type AppSettings,
} from "../settings";
import type { WorktreeCleanupReport, WorktreeStorageSummary } from "../types";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

const BYTES_PER_GIB = 1024 * 1024 * 1024;

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = unitIndex === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

export interface WorktreeStorageSectionProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

export default function WorktreeStorageSection({
  settings,
  onUpdateSettings,
}: WorktreeStorageSectionProps) {
  const [summary, setSummary] = useState<WorktreeStorageSummary | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [isCleaning, setIsCleaning] = useState(false);
  const [cleanupReport, setCleanupReport] =
    useState<WorktreeCleanupReport | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [showWorktreeDetails, setShowWorktreeDetails] = useState(false);

  const loadSummary = useCallback(async (initial = false) => {
    if (initial) {
      setIsLoading(true);
    } else {
      setIsRefreshing(true);
    }
    setError(null);
    try {
      const next = await listWorktreeStorageSummary();
      setSummary(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadSummary(true);
  }, [loadSummary]);

  const updateThresholdGb = (nextValue: number) => {
    if (!Number.isFinite(nextValue)) return;
    const clamped = Math.min(
      MAX_LOW_DISK_SPACE_WARNING_GB,
      Math.max(0, Math.round(nextValue)),
    );
    onUpdateSettings({ lowDiskSpaceWarningGb: clamped });
  };

  const handleConfirmCleanup = async () => {
    setIsCleaning(true);
    setCleanupError(null);
    try {
      const report = await cleanupMergedWorktrees();
      setCleanupReport(report);
      setShowConfirmModal(false);
      await loadSummary(false);
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : String(err));
      setShowConfirmModal(false);
    } finally {
      setIsCleaning(false);
    }
  };

  const effectiveLowDiskWarning =
    summary !== null &&
    (settings.lowDiskSpaceWarningGb === summary.lowDiskSpaceWarningGb
      ? summary.lowDiskWarning
      : settings.lowDiskSpaceWarningGb > 0 &&
        summary.hostFreeDiskBytes <
          settings.lowDiskSpaceWarningGb * BYTES_PER_GIB);

  const canCleanAny =
    !isLoading && !isCleaning && summary !== null && summary.cleanableCount > 0;

  return (
    <div
      data-testid="settings-worktree-storage-section"
      className="pt-3 mt-1 space-y-2 border-t border-border/60"
    >
      <div>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
          <HardDrive className="h-3.5 w-3.5 text-primary" />
          Worktree Storage &amp; Auto-Cleanup
        </h4>
        <p className="text-xs text-muted-foreground mt-0.5">
          Keep disk usage under control by automatically removing clean, merged git worktrees while preserving full session history.
        </p>
      </div>

      <div className="divide-y divide-border/60">
        <div
          id="setting-auto-cleanup-merged-worktrees-row"
          data-setting-id="setting-auto-cleanup-merged-worktrees"
          className="flex items-center justify-between gap-4 py-3"
        >
          <div className="min-w-0 space-y-0.5">
            <label
              htmlFor="setting-auto-cleanup-merged-worktrees"
              className="block text-sm font-medium text-foreground cursor-pointer"
            >
              Auto-remove clean worktrees when PR merges or workstream finishes
            </label>
            <p className="text-xs text-muted-foreground">
              Automatically removes clean, merged worktrees in the background and re-attaches them transparently if you resume the session. Worktrees with uncommitted changes or unpushed commits are never auto-removed.
            </p>
          </div>
          <button
            id="setting-auto-cleanup-merged-worktrees"
            type="button"
            role="switch"
            aria-checked={settings.autoCleanupMergedWorktrees}
            aria-label="Auto-remove clean worktrees when PR merges or workstream finishes"
            onClick={() =>
              onUpdateSettings({
                autoCleanupMergedWorktrees:
                  !settings.autoCleanupMergedWorktrees,
              })
            }
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer",
              settings.autoCleanupMergedWorktrees
                ? "bg-primary border-primary"
                : "bg-muted border-border",
            )}
          >
            <span
              className={cn(
                "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-xs transition-transform",
                settings.autoCleanupMergedWorktrees
                  ? "translate-x-[18px]"
                  : "translate-x-[2px]",
              )}
            />
          </button>
        </div>

        <div
          data-setting-id="setting-low-disk-space-warning-gb"
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
        >
          <div className="min-w-0 space-y-0.5">
            <label
              htmlFor="setting-low-disk-space-warning-gb"
              className="block text-sm font-medium text-foreground"
            >
              Low disk space warning threshold (GB)
            </label>
            <p className="text-xs text-muted-foreground">
              Highlight a low disk space warning when free host space drops below this threshold (0 = disabled).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <div className="inline-flex items-center rounded-md border border-border bg-background overflow-hidden">
              <button
                type="button"
                aria-label="Decrease low disk space warning threshold"
                disabled={settings.lowDiskSpaceWarningGb <= 0}
                onClick={() =>
                  updateThresholdGb(settings.lowDiskSpaceWarningGb - 1)
                }
                className="h-8 w-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <input
                id="setting-low-disk-space-warning-gb"
                type="number"
                min={0}
                max={MAX_LOW_DISK_SPACE_WARNING_GB}
                step={1}
                value={settings.lowDiskSpaceWarningGb}
                onChange={(e) => updateThresholdGb(Number(e.target.value))}
                className="w-16 h-8 px-1.5 border-x border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-inset focus:ring-primary"
              />
              <button
                type="button"
                aria-label="Increase low disk space warning threshold"
                disabled={
                  settings.lowDiskSpaceWarningGb >=
                  MAX_LOW_DISK_SPACE_WARNING_GB
                }
                onClick={() =>
                  updateThresholdGb(settings.lowDiskSpaceWarningGb + 1)
                }
                className="h-8 w-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
            <span className="text-xs text-muted-foreground w-16 tabular-nums">
              {settings.lowDiskSpaceWarningGb === 0
                ? "Disabled"
                : `${settings.lowDiskSpaceWarningGb} GB`}
            </span>
          </div>
        </div>

        <div
          id="setting-worktree-storage-cleanup"
          data-setting-id="setting-worktree-storage-cleanup"
          data-testid="worktree-storage-summary"
          className="py-3 space-y-3"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">
                Live worktree disk usage
              </div>
              <p className="text-xs text-muted-foreground">
                Scans registered projects&apos; <code className="text-[11px]">.helix-worktrees/</code> folders and host volume free space.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label="Refresh worktree storage"
                data-tooltip="Refresh worktree storage summary"
                disabled={isLoading || isRefreshing || isCleaning}
                onClick={() => void loadSummary(false)}
              >
                <RefreshCw
                  className={cn(
                    "h-3.5 w-3.5",
                    (isLoading || isRefreshing) && "animate-spin",
                  )}
                />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="clean-merged-worktrees-button"
                disabled={!canCleanAny}
                onClick={() => setShowConfirmModal(true)}
              >
                {isCleaning ? (
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                )}
                Clean merged worktrees
              </Button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-center gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                Failed to load worktree storage summary: {error}
              </span>
            </div>
          )}

          {isLoading && !summary ? (
            <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-4 text-xs text-muted-foreground flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              Scanning worktree directories…
            </div>
          ) : summary ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    Total worktree size
                  </div>
                  <div
                    data-testid="worktree-total-size"
                    className="text-sm font-semibold text-foreground tabular-nums mt-0.5"
                  >
                    {formatStorageBytes(summary.totalSizeBytes)}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
                    {pluralize(summary.worktreeCount, "worktree")} on disk
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    Cleanable merged
                  </div>
                  <div
                    data-testid="worktree-cleanable-count"
                    className="text-sm font-semibold text-foreground tabular-nums mt-0.5"
                  >
                    {pluralize(summary.cleanableCount, "worktree")}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
                    {summary.cleanableCount > 0
                      ? `${formatStorageBytes(summary.cleanableSizeBytes)} reclaimable`
                      : "Nothing to clean"}
                  </div>
                </div>

                <div
                  className={cn(
                    "rounded-lg border px-3 py-2.5",
                    effectiveLowDiskWarning
                      ? "border-amber-500/45 bg-amber-500/10"
                      : "border-border/70 bg-muted/30",
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Host free disk
                    </span>
                    {effectiveLowDiskWarning && (
                      <span
                        data-testid="low-disk-warning-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                      >
                        <AlertTriangle className="h-2.5 w-2.5" />
                        Low disk
                      </span>
                    )}
                  </div>
                  <div
                    data-testid="worktree-host-free-disk"
                    className="text-sm font-semibold text-foreground tabular-nums mt-0.5"
                  >
                    {formatStorageBytes(summary.hostFreeDiskBytes)}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
                    {settings.lowDiskSpaceWarningGb > 0
                      ? `Warning below ${settings.lowDiskSpaceWarningGb} GB`
                      : "Low disk warning disabled"}
                  </div>
                </div>
              </div>

              {summary.worktrees.length > 0 && (
                <div className="rounded-lg border border-border/60 bg-background/60 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowWorktreeDetails((prev) => !prev)}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showWorktreeDetails ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      <FolderGit2 className="h-3.5 w-3.5" />
                      Inspect worktrees ({summary.worktrees.length})
                    </span>
                    <span className="tabular-nums text-[11px]">
                      {pluralize(summary.projects.length, "project")}
                    </span>
                  </button>
                  {showWorktreeDetails && (
                    <div className="divide-y divide-border/50 border-t border-border/60 max-h-48 overflow-y-auto">
                      {summary.worktrees.map((wt) => (
                        <div
                          key={wt.path}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="font-medium text-foreground truncate">
                                {wt.branch || wt.path}
                              </span>
                              <span className="text-[11px] text-muted-foreground truncate">
                                · {wt.projectName}
                              </span>
                            </div>
                            {wt.sessionTitle && (
                              <div className="text-[11px] text-muted-foreground truncate">
                                {wt.sessionTitle}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {wt.canClean ? (
                              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                Merged · Cleanable
                              </span>
                            ) : wt.isDirty ? (
                              <span className="rounded-full border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                Uncommitted
                              </span>
                            ) : wt.hasUnpushedCommits ? (
                              <span className="rounded-full border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                Unpushed
                              </span>
                            ) : (
                              <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                Active
                              </span>
                            )}
                            <span className="text-[11px] text-muted-foreground tabular-nums w-14 text-right">
                              {formatStorageBytes(wt.sizeBytes)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : null}

          {cleanupReport && (
            <div
              data-testid="worktree-cleanup-result"
              className={cn(
                "rounded-lg border px-3 py-2 text-xs flex items-start gap-2",
                cleanupReport.errors.length > 0
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                  : "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
              )}
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div>
                  {cleanupReport.removedCount > 0
                    ? `Removed ${pluralize(cleanupReport.removedCount, "merged worktree")} and reclaimed ${formatStorageBytes(cleanupReport.reclaimedBytes)}.`
                    : "No clean merged worktrees were removed."}
                  {cleanupReport.skippedDirtyCount > 0 &&
                    ` Skipped ${pluralize(cleanupReport.skippedDirtyCount, "worktree")} with uncommitted or unpushed changes.`}
                </div>
                {cleanupReport.errors.length > 0 && (
                  <div className="text-[11px] opacity-90">
                    {cleanupReport.errors.join("; ")}
                  </div>
                )}
              </div>
            </div>
          )}

          {cleanupError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-center gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                Cleanup failed: {cleanupError}
              </span>
            </div>
          )}
        </div>
      </div>

      {showConfirmModal &&
        summary &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Clean merged worktrees"
            className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
            onClick={() => {
              if (!isCleaning) setShowConfirmModal(false);
            }}
          >
            <div
              className="w-full max-w-md rounded-xl border border-border bg-card text-foreground shadow-2xl overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <div className="flex items-center gap-2">
                  <Trash2 className="h-4 w-4 text-primary" />
                  <h4 className="text-sm font-semibold">
                    Clean merged worktrees
                  </h4>
                </div>
                <button
                  type="button"
                  aria-label="Close clean merged worktrees dialog"
                  disabled={isCleaning}
                  onClick={() => setShowConfirmModal(false)}
                  className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="p-4 space-y-2.5 text-xs text-muted-foreground">
                <p className="text-foreground">
                  Remove{" "}
                  <strong className="font-semibold">
                    {pluralize(summary.cleanableCount, "clean merged worktree")}
                  </strong>{" "}
                  and reclaim approximately{" "}
                  <strong className="font-semibold">
                    {formatStorageBytes(summary.cleanableSizeBytes)}
                  </strong>
                  ?
                </p>
                <p>
                  Full session conversation history is preserved in Helix.
                  Worktrees with uncommitted changes, untracked files, or
                  unpushed commits are automatically skipped.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border bg-card/60">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={isCleaning}
                  onClick={() => setShowConfirmModal(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="confirm-clean-merged-worktrees"
                  disabled={isCleaning}
                  onClick={() => void handleConfirmCleanup()}
                >
                  {isCleaning ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                  )}
                  Clean Merged Worktrees
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
