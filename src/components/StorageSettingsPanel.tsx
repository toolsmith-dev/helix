import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Database,
  FileDiff,
  HardDrive,
  Loader2,
  Paperclip,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import {
  compactDatabase,
  getStorageRetentionConfig,
  getStorageStats,
  previewStorageCleanup,
  runStorageCleanup,
  updateStorageRetentionConfig,
} from "../api";
import type {
  AutoRetentionConfig,
  StorageCleanupOperation,
  StorageCleanupPreview,
  StorageCleanupRequest,
  StorageCleanupResult,
  StorageStats,
} from "../types";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

const RETENTION_DAY_OPTIONS = [7, 30, 90] as const;

type ManualCleanupOperation = Exclude<
  StorageCleanupOperation,
  "compact_database"
>;

interface CleanupActionMeta {
  operation: ManualCleanupOperation;
  title: string;
  description: string;
  buttonLabel: string;
  confirmLabel: string;
  supportsAgeFilter: boolean;
  allowAllTime: boolean;
  destructive: boolean;
  icon: typeof Wrench;
}

const CLEANUP_ACTIONS: CleanupActionMeta[] = [
  {
    operation: "prune_tool_payloads",
    title: "Prune tool outputs",
    description:
      "Clear heavy raw inputs and outputs from older tool calls while keeping tool titles and status.",
    buttonLabel: "Prune…",
    confirmLabel: "Prune Tool Outputs",
    supportsAgeFilter: true,
    allowAllTime: true,
    destructive: false,
    icon: Wrench,
  },
  {
    operation: "prune_diff_payloads",
    title: "Prune git diffs",
    description:
      "Clear raw diff text from older file change cards while preserving file paths and +/- line counts.",
    buttonLabel: "Prune…",
    confirmLabel: "Prune Git Diffs",
    supportsAgeFilter: true,
    allowAllTime: true,
    destructive: false,
    icon: FileDiff,
  },
  {
    operation: "clean_attachments",
    title: "Clean attachments",
    description:
      "Remove orphaned attachment blobs, thumbnails, and unreferenced attachment records from disk.",
    buttonLabel: "Clean…",
    confirmLabel: "Clean Attachments",
    supportsAgeFilter: false,
    allowAllTime: false,
    destructive: false,
    icon: Paperclip,
  },
  {
    operation: "delete_old_sessions",
    title: "Delete old sessions",
    description:
      "Permanently delete inactive sessions and all of their messages older than the selected age.",
    buttonLabel: "Delete…",
    confirmLabel: "Delete Sessions",
    supportsAgeFilter: true,
    allowAllTime: false,
    destructive: true,
    icon: Trash2,
  },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

function formatDateTime(iso?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function pluralize(count: number, singular: string, plural?: string): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteStorageNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeStorageStats(raw: unknown): StorageStats {
  const emptyCategory = { rowCount: 0, totalBytes: 0, prunedCount: 0 };
  const base: StorageStats = {
    dbPath: "",
    dbBytes: 0,
    walBytes: 0,
    shmBytes: 0,
    totalDbBytes: 0,
    pageSize: 0,
    pageCount: 0,
    freelistCount: 0,
    freelistReclaimableBytes: 0,
    totalSessions: 0,
    totalMessages: 0,
    breakdown: {
      tool: { ...emptyCategory },
      changes: { ...emptyCategory },
      chat: { ...emptyCategory },
      inlineAttachments: 0,
      inlineAttachmentRows: 0,
      other: { ...emptyCategory },
    },
    attachments: {
      totalCount: 0,
      uniqueBlobCount: 0,
      totalBlobBytes: 0,
      totalThumbBytes: 0,
      rootDir: "",
    },
    totalBytes: 0,
  };
  const record = asObjectRecord(raw);
  if (!record) return base;
  const breakdown = asObjectRecord(record.breakdown);
  const attachments = asObjectRecord(record.attachments);
  const category = (value: unknown) => {
    const entry = asObjectRecord(value);
    return {
      rowCount: finiteStorageNumber(entry?.rowCount),
      totalBytes: finiteStorageNumber(entry?.totalBytes),
      prunedCount: finiteStorageNumber(entry?.prunedCount),
    };
  };
  return {
    dbPath: typeof record.dbPath === "string" ? record.dbPath : base.dbPath,
    dbBytes: finiteStorageNumber(record.dbBytes),
    walBytes: finiteStorageNumber(record.walBytes),
    shmBytes: finiteStorageNumber(record.shmBytes),
    totalDbBytes: finiteStorageNumber(record.totalDbBytes),
    pageSize: finiteStorageNumber(record.pageSize),
    pageCount: finiteStorageNumber(record.pageCount),
    freelistCount: finiteStorageNumber(record.freelistCount),
    freelistReclaimableBytes: finiteStorageNumber(
      record.freelistReclaimableBytes,
    ),
    totalSessions: finiteStorageNumber(record.totalSessions),
    totalMessages: finiteStorageNumber(record.totalMessages),
    breakdown: breakdown
      ? {
          tool: category(breakdown.tool),
          changes: category(breakdown.changes),
          chat: category(breakdown.chat),
          inlineAttachments: finiteStorageNumber(breakdown.inlineAttachments),
          inlineAttachmentRows: finiteStorageNumber(
            breakdown.inlineAttachmentRows,
          ),
          other: category(breakdown.other),
        }
      : base.breakdown,
    attachments: attachments
      ? {
          totalCount: finiteStorageNumber(attachments.totalCount),
          uniqueBlobCount: finiteStorageNumber(attachments.uniqueBlobCount),
          totalBlobBytes: finiteStorageNumber(attachments.totalBlobBytes),
          totalThumbBytes: finiteStorageNumber(attachments.totalThumbBytes),
          rootDir:
            typeof attachments.rootDir === "string" ? attachments.rootDir : "",
        }
      : base.attachments,
    totalBytes: finiteStorageNumber(record.totalBytes),
  };
}

function normalizeRetentionConfig(raw: unknown): AutoRetentionConfig {
  const record = asObjectRecord(raw);
  if (!record) {
    return { enabled: true, retentionDays: 30, lastRunAt: null };
  }
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
    retentionDays:
      typeof record.retentionDays === "number" &&
      Number.isFinite(record.retentionDays)
        ? record.retentionDays
        : 30,
    lastRunAt: typeof record.lastRunAt === "string" ? record.lastRunAt : null,
  };
}

function buildResultSummary(result: StorageCleanupResult): string {
  const parts: string[] = [];
  if (result.operation === "compact_database") {
    const freed = Math.max(
      result.reclaimedBytes,
      Math.max(0, result.dbBytesBefore - result.dbBytesAfter),
    );
    return `Database compacted (${formatBytes(result.dbBytesBefore)} → ${formatBytes(result.dbBytesAfter)}, ${formatBytes(freed)} reclaimed).`;
  }

  if (result.affectedSessions > 0 && result.operation === "delete_old_sessions") {
    parts.push(`deleted ${pluralize(result.affectedSessions, "session")}`);
  }
  if (result.affectedMessages > 0) {
    parts.push(
      `${result.operation === "delete_old_sessions" ? "removed" : "pruned"} ${pluralize(result.affectedMessages, "message")}`,
    );
  }
  if (result.affectedAttachmentFiles > 0) {
    parts.push(
      `cleaned ${pluralize(result.affectedAttachmentFiles, "attachment file")}`,
    );
  } else if (result.affectedAttachmentRows > 0) {
    parts.push(
      `cleaned ${pluralize(result.affectedAttachmentRows, "attachment record")}`,
    );
  }
  if (parts.length === 0) {
    parts.push("no items required changes");
  }

  const freedText = `${formatBytes(result.reclaimedBytes)} freed`;
  const skippedText =
    result.skippedActiveSessions > 0
      ? ` · ${pluralize(result.skippedActiveSessions, "active session")} skipped`
      : "";
  const compactText = result.compacted ? " · database compacted" : "";
  return `Cleanup complete: ${parts.join(", ")} (${freedText}${compactText}${skippedText}).`;
}

export default function StorageSettingsPanel() {
  const { t } = useTranslation("settings");
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [retention, setRetention] = useState<AutoRetentionConfig>({
    enabled: true,
    retentionDays: 30,
    lastRunAt: null,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSavingRetention, setIsSavingRetention] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);

  // Manual cleanup modal state
  const [activeAction, setActiveAction] = useState<CleanupActionMeta | null>(
    null,
  );
  const [modalOlderThanDays, setModalOlderThanDays] = useState<number | null>(
    30,
  );
  const [preview, setPreview] = useState<StorageCleanupPreview | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isExecutingCleanup, setIsExecutingCleanup] = useState(false);
  const previewSeqRef = useRef(0);

  const loadData = useCallback(async (showInitialLoader = false) => {
    if (showInitialLoader) {
      setIsLoading(true);
    } else {
      setIsRefreshing(true);
    }
    setError(null);
    try {
      const [nextStats, nextRetention] = await Promise.all([
        getStorageStats(),
        getStorageRetentionConfig(),
      ]);
      setStats(normalizeStorageStats(nextStats));
      setRetention(normalizeRetentionConfig(nextRetention));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadData(true);
  }, [loadData]);

  const fetchPreview = useCallback(
    async (action: CleanupActionMeta, olderThanDays: number | null) => {
      const seq = ++previewSeqRef.current;
      setIsLoadingPreview(true);
      setPreviewError(null);
      setPreview(null);
      const req: StorageCleanupRequest = {
        operation: action.operation,
        ...(action.supportsAgeFilter && olderThanDays !== null
          ? { olderThanDays }
          : {}),
      };
      try {
        const result = await previewStorageCleanup(req);
        if (previewSeqRef.current === seq) {
          setPreview(result);
        }
      } catch (err) {
        if (previewSeqRef.current === seq) {
          setPreviewError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (previewSeqRef.current === seq) {
          setIsLoadingPreview(false);
        }
      }
    },
    [],
  );

  const openCleanupModal = (action: CleanupActionMeta) => {
    const defaultDays = action.supportsAgeFilter
      ? RETENTION_DAY_OPTIONS.includes(
          retention.retentionDays as (typeof RETENTION_DAY_OPTIONS)[number],
        )
        ? retention.retentionDays
        : 30
      : null;
    setActiveAction(action);
    setModalOlderThanDays(defaultDays);
    void fetchPreview(action, defaultDays);
  };

  const closeCleanupModal = useCallback(() => {
    if (isExecutingCleanup) return;
    previewSeqRef.current += 1;
    setActiveAction(null);
    setPreview(null);
    setPreviewError(null);
    setIsLoadingPreview(false);
  }, [isExecutingCleanup]);

  useEffect(() => {
    if (!activeAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeCleanupModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeAction, closeCleanupModal]);

  const handleUpdateRetention = async (
    nextEnabled: boolean,
    nextDays: number,
  ) => {
    const prev = retention;
    setRetention({ ...prev, enabled: nextEnabled, retentionDays: nextDays });
    setIsSavingRetention(true);
    setError(null);
    try {
      const saved = await updateStorageRetentionConfig(nextEnabled, nextDays);
      setRetention(normalizeRetentionConfig(saved));
    } catch (err) {
      setRetention(prev);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingRetention(false);
    }
  };

  const handleCompactDatabase = async () => {
    setIsCompacting(true);
    setError(null);
    setBannerMessage(null);
    try {
      const result = await compactDatabase();
      setBannerMessage(buildResultSummary(result));
      const updatedStats = await getStorageStats();
      setStats(normalizeStorageStats(updatedStats));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCompacting(false);
    }
  };

  const handleConfirmCleanup = async () => {
    if (!activeAction) return;
    setIsExecutingCleanup(true);
    setPreviewError(null);
    setError(null);
    const req: StorageCleanupRequest = {
      operation: activeAction.operation,
      ...(activeAction.supportsAgeFilter && modalOlderThanDays !== null
        ? { olderThanDays: modalOlderThanDays }
        : {}),
    };
    try {
      const result = await runStorageCleanup(req);
      setBannerMessage(buildResultSummary(result));
      setActiveAction(null);
      setPreview(null);
      const updatedStats = await getStorageStats();
      setStats(normalizeStorageStats(updatedStats));
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExecutingCleanup(false);
    }
  };

  const walShmBytes = stats ? stats.walBytes + stats.shmBytes : 0;
  const attachmentDiskBytes = stats
    ? stats.attachments.totalBlobBytes + stats.attachments.totalThumbBytes
    : 0;
  const totalAttachmentCategoryBytes = stats
    ? attachmentDiskBytes + stats.breakdown.inlineAttachments
    : 0;

  const breakdownSegments = stats
    ? [
        {
          id: "tool",
          label: "Tool outputs",
          bytes: stats.breakdown.tool.totalBytes,
          colorClass: "bg-amber-500",
          detail:
            stats.breakdown.tool.prunedCount > 0
              ? `${stats.breakdown.tool.rowCount.toLocaleString()} msgs · ${stats.breakdown.tool.prunedCount.toLocaleString()} pruned`
              : `${stats.breakdown.tool.rowCount.toLocaleString()} msgs`,
        },
        {
          id: "changes",
          label: "Git diffs",
          bytes: stats.breakdown.changes.totalBytes,
          colorClass: "bg-violet-500",
          detail:
            stats.breakdown.changes.prunedCount > 0
              ? `${stats.breakdown.changes.rowCount.toLocaleString()} cards · ${stats.breakdown.changes.prunedCount.toLocaleString()} pruned`
              : `${stats.breakdown.changes.rowCount.toLocaleString()} cards`,
        },
        {
          id: "chat",
          label: "Chat history",
          bytes: stats.breakdown.chat.totalBytes,
          colorClass: "bg-sky-500",
          detail: `${stats.breakdown.chat.rowCount.toLocaleString()} msgs`,
        },
        {
          id: "attachments",
          label: "Attachments",
          bytes: totalAttachmentCategoryBytes,
          colorClass: "bg-emerald-500",
          detail: `${stats.attachments.uniqueBlobCount.toLocaleString()} files`,
        },
        {
          id: "other",
          label: "Other",
          bytes: stats.breakdown.other.totalBytes,
          colorClass: "bg-slate-400 dark:bg-slate-500",
          detail: `${stats.breakdown.other.rowCount.toLocaleString()} msgs`,
        },
      ]
    : [];

  const breakdownTotalBytes = breakdownSegments.reduce(
    (sum, seg) => sum + seg.bytes,
    0,
  );

  const previewHasWork = preview
    ? preview.affectedSessions > 0 ||
      preview.affectedMessages > 0 ||
      preview.affectedAttachmentRows > 0 ||
      preview.affectedAttachmentFiles > 0 ||
      preview.estimatedReclaimableBytes > 0
    : false;

  const formattedLastRun = formatDateTime(retention.lastRunAt);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{t("storage.title")}</h3>
          <p className="text-xs text-muted-foreground">
            {t("storage.subtitle")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadData(false)}
          disabled={isLoading || isRefreshing}
          className="h-8 px-2.5 text-xs shrink-0"
        >
          <RefreshCw
            className={cn(
              "h-3.5 w-3.5 mr-1.5",
              isRefreshing && "animate-spin",
            )}
          />
          {t("storage.refresh")}
        </Button>
      </div>

      {/* Feedback banners */}
      {error && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            aria-label={t("storage.dismissErrorAria")}
            onClick={() => setError(null)}
            className="text-destructive/80 hover:text-destructive shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {bannerMessage && (
        <div
          role="status"
          className="flex items-start justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <div className="flex items-start gap-2 min-w-0">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="break-words">{bannerMessage}</span>
          </div>
          <button
            type="button"
            aria-label={t("storage.dismissSummaryAria")}
            onClick={() => setBannerMessage(null)}
            className="opacity-70 hover:opacity-100 shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {isLoading && !stats ? (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Analyzing storage usage…</span>
        </div>
      ) : (
        <>
          {/* Overview Metric Cards */}
          {stats && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="rounded-lg border border-border/70 bg-card/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <Database className="h-3.5 w-3.5 text-primary" />
                    <span>Database (DB + WAL/SHM)</span>
                  </div>
                  <div
                    className="text-lg font-semibold tracking-tight text-foreground"
                    data-testid="storage-total-db-size"
                  >
                    {formatBytes(stats.totalDbBytes)}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {formatBytes(stats.dbBytes)} DB · {formatBytes(walShmBytes)}{" "}
                    WAL/SHM
                  </p>
                </div>

                <div className="rounded-lg border border-border/70 bg-card/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    <span>Reclaimable Space</span>
                  </div>
                  <div
                    className="text-lg font-semibold tracking-tight text-foreground"
                    data-testid="storage-reclaimable-size"
                  >
                    {formatBytes(stats.freelistReclaimableBytes)}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {stats.freelistReclaimableBytes > 0
                      ? `${stats.freelistCount.toLocaleString()} freelist pages · compact to reclaim`
                      : "Database is compact"}
                  </p>
                </div>

                <div className="rounded-lg border border-border/70 bg-card/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <HardDrive className="h-3.5 w-3.5 text-emerald-500" />
                    <span>Attachments</span>
                  </div>
                  <div
                    className="text-lg font-semibold tracking-tight text-foreground"
                    data-testid="storage-attachments-size"
                  >
                    {formatBytes(attachmentDiskBytes)}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {stats.attachments.uniqueBlobCount > 0
                      ? `${pluralize(stats.attachments.uniqueBlobCount, "file")} · ${pluralize(stats.attachments.totalCount, "ref")}`
                      : "No attachment files stored"}
                  </p>
                </div>
              </div>

              {/* Segmented Breakdown Bar & Legend */}
              <div className="rounded-lg border border-border/70 bg-card/40 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    Storage Breakdown
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {pluralize(stats.totalSessions, "session")} ·{" "}
                    {pluralize(stats.totalMessages, "message")} ·{" "}
                    {formatBytes(stats.totalBytes)} total on disk
                  </span>
                </div>

                <div
                  role="img"
                  aria-label="Storage breakdown bar"
                  className="h-2.5 w-full rounded-full bg-muted overflow-hidden flex gap-px"
                >
                  {breakdownTotalBytes > 0 ? (
                    breakdownSegments.map((seg) => {
                      if (seg.bytes <= 0) return null;
                      const pct = (seg.bytes / breakdownTotalBytes) * 100;
                      return (
                        <div
                          key={seg.id}
                          title={`${seg.label}: ${formatBytes(seg.bytes)} (${pct.toFixed(1)}%)`}
                          style={{ width: `${pct}%` }}
                          className={cn(
                            "h-full min-w-[3px] transition-all",
                            seg.colorClass,
                          )}
                        />
                      );
                    })
                  ) : (
                    <div className="h-full w-full bg-muted" />
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5">
                  {breakdownSegments.map((seg) => {
                    const pct =
                      breakdownTotalBytes > 0
                        ? (seg.bytes / breakdownTotalBytes) * 100
                        : 0;
                    return (
                      <div
                        key={seg.id}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={cn(
                              "h-2.5 w-2.5 rounded-full shrink-0",
                              seg.colorClass,
                            )}
                          />
                          <span className="font-medium text-foreground truncate">
                            {seg.label}
                          </span>
                          <span className="text-[11px] text-muted-foreground truncate">
                            ({seg.detail})
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                          <span className="font-medium text-foreground">
                            {formatBytes(seg.bytes)}
                          </span>
                          <span className="text-[11px] text-muted-foreground w-9 text-right">
                            {pct.toFixed(0)}%
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {stats.dbPath && (
                  <p
                    className="pt-1 border-t border-border/50 text-[11px] font-mono text-muted-foreground truncate"
                    title={stats.dbPath}
                  >
                    {stats.dbPath}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Automatic Retention */}
          <div className="pt-2 space-y-3 border-t border-border/60">
            <div>
              <h4 className="text-sm font-semibold">Automatic Retention</h4>
              <p className="text-xs text-muted-foreground">
                Automatically prunes old tool outputs, raw git diffs, and
                orphaned attachments once per day on startup. Chat messages and
                sessions are never deleted automatically.
              </p>
            </div>

            <div className="rounded-lg border border-border/70 bg-card/40 px-3.5 divide-y divide-border/60">
              <div className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0 space-y-0.5">
                  <label
                    htmlFor="storage-auto-retention-toggle"
                    className="block text-sm font-medium text-foreground cursor-pointer"
                  >
                    Enable automatic cleanup
                  </label>
                  <p className="text-xs text-muted-foreground">
                    Prunes heavy payloads in the background and compacts the
                    database when reclaimable space exceeds 10 MB.
                  </p>
                </div>
                <button
                  id="storage-auto-retention-toggle"
                  type="button"
                  role="switch"
                  aria-checked={retention.enabled}
                  aria-label="Enable automatic cleanup"
                  disabled={isSavingRetention}
                  onClick={() =>
                    void handleUpdateRetention(
                      !retention.enabled,
                      retention.retentionDays,
                    )
                  }
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
                    retention.enabled
                      ? "bg-primary border-primary"
                      : "bg-muted border-border",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                      retention.enabled ? "translate-x-4" : "translate-x-0.5",
                    )}
                  />
                </button>
              </div>

              <div
                className={cn(
                  "flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3",
                  !retention.enabled && "opacity-50",
                )}
              >
                <div className="min-w-0 space-y-0.5">
                  <span className="block text-sm font-medium text-foreground">
                    Prune payloads older than
                  </span>
                  <p className="text-xs text-muted-foreground">
                    {formattedLastRun
                      ? `Last automatic run: ${formattedLastRun}`
                      : "Runs automatically at most once every 24 hours on startup."}
                  </p>
                </div>
                <div
                  role="radiogroup"
                  aria-label="Automatic retention age"
                  className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 shrink-0"
                >
                  {RETENTION_DAY_OPTIONS.map((days) => {
                    const selected = retention.retentionDays === days;
                    return (
                      <button
                        key={days}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={!retention.enabled || isSavingRetention}
                        onClick={() =>
                          void handleUpdateRetention(retention.enabled, days)
                        }
                        className={cn(
                          "px-2.5 py-1 rounded text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed",
                          selected
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {days} days
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Database Maintenance (Compact) */}
          <div className="pt-2 space-y-2.5 border-t border-border/60">
            <div>
              <h4 className="text-sm font-semibold">Database Maintenance</h4>
              <p className="text-xs text-muted-foreground">
                Reclaim unused SQLite freelist pages and truncate the write-ahead
                log without deleting any data.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-border/70 bg-card/40 p-3.5">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <Archive className="h-4 w-4" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-sm font-medium text-foreground">
                    Compact Database
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Runs <code className="font-mono text-[11px]">WAL checkpoint</code>{" "}
                    and <code className="font-mono text-[11px]">VACUUM</code> to
                    shrink the database file on disk.
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleCompactDatabase()}
                disabled={isCompacting || isLoading}
                className="shrink-0 h-8 text-xs"
              >
                {isCompacting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                    Compacting…
                  </>
                ) : (
                  "Compact Database"
                )}
              </Button>
            </div>
          </div>

          {/* Manual Cleanup */}
          <div className="pt-2 space-y-2.5 border-t border-border/60">
            <div>
              <h4 className="text-sm font-semibold">Manual Cleanup</h4>
              <p className="text-xs text-muted-foreground">
                Preview exact disk savings before running any cleanup. Active
                sessions are always protected and skipped automatically.
              </p>
            </div>

            <div className="rounded-lg border border-border/70 bg-card/40 divide-y divide-border/60">
              {CLEANUP_ACTIONS.map((action) => {
                const Icon = action.icon;
                return (
                  <div
                    key={action.operation}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div
                        className={cn(
                          "h-8 w-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5",
                          action.destructive
                            ? "bg-destructive/10 text-destructive"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-sm font-medium text-foreground">
                          {action.title}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {action.description}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant={action.destructive ? "destructive" : "outline"}
                      size="sm"
                      onClick={() => openCleanupModal(action)}
                      className="shrink-0 h-8 text-xs"
                    >
                      {action.buttonLabel}
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Portal Confirmation & Live Preview Modal */}
      {activeAction &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeCleanupModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Confirm ${activeAction.title}`}
              className="w-full max-w-lg max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              {/* Modal Header */}
              <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className={cn(
                      "h-8 w-8 rounded-lg flex items-center justify-center shrink-0",
                      activeAction.destructive
                        ? "bg-destructive/15 text-destructive"
                        : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
                    )}
                  >
                    <AlertTriangle className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold leading-tight truncate">
                      {activeAction.title}
                    </h2>
                    <p className="text-xs text-muted-foreground truncate">
                      Review cleanup impact before proceeding
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close cleanup confirmation"
                  disabled={isExecutingCleanup}
                  onClick={closeCleanupModal}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              {/* Modal Body */}
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                <p className="text-xs text-muted-foreground">
                  {activeAction.description}
                </p>

                {activeAction.supportsAgeFilter && (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                    <span className="text-xs font-medium text-foreground">
                      Include items older than
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="Cleanup age threshold"
                      className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 shrink-0"
                    >
                      {RETENTION_DAY_OPTIONS.map((days) => {
                        const selected = modalOlderThanDays === days;
                        return (
                          <button
                            key={days}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={isExecutingCleanup}
                            onClick={() => {
                              setModalOlderThanDays(days);
                              void fetchPreview(activeAction, days);
                            }}
                            className={cn(
                              "px-2.5 py-1 rounded text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed",
                              selected
                                ? "bg-background text-foreground shadow-xs"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {days} days
                          </button>
                        );
                      })}
                      {activeAction.allowAllTime && (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={modalOlderThanDays === null}
                          disabled={isExecutingCleanup}
                          onClick={() => {
                            setModalOlderThanDays(null);
                            void fetchPreview(activeAction, null);
                          }}
                          className={cn(
                            "px-2.5 py-1 rounded text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed",
                            modalOlderThanDays === null
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          All
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {isLoadingPreview ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>{t("storage.calculatingPreview")}</span>
                  </div>
                ) : previewError ? (
                  <div className="space-y-2.5 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="break-words">{previewError}</span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void fetchPreview(activeAction, modalOlderThanDays)
                      }
                      className="h-7 text-xs"
                    >
                      {t("storage.retryPreview")}
                    </Button>
                  </div>
                ) : preview ? (
                  <div className="space-y-3">
                    <div className="rounded-lg border border-border/80 bg-muted/30 p-3.5 flex items-center justify-between gap-3">
                      <span className="text-xs font-medium text-muted-foreground">
                        {t("storage.estimatedSpaceFreed")}
                      </span>
                      <span
                        className="text-base font-semibold text-foreground tabular-nums"
                        data-testid="cleanup-preview-estimated-bytes"
                      >
                        {formatBytes(preview.estimatedReclaimableBytes)}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="rounded-md border border-border/60 bg-background/60 p-2.5">
                        <div className="text-[11px] text-muted-foreground">
                          {t("storage.affectedSessions")}
                        </div>
                        <div
                          className="text-sm font-semibold text-foreground tabular-nums"
                          data-testid="cleanup-preview-sessions"
                        >
                          {preview.affectedSessions.toLocaleString()}
                        </div>
                      </div>

                      <div className="rounded-md border border-border/60 bg-background/60 p-2.5">
                        <div className="text-[11px] text-muted-foreground">
                          {t("storage.affectedMessages")}
                        </div>
                        <div
                          className="text-sm font-semibold text-foreground tabular-nums"
                          data-testid="cleanup-preview-messages"
                        >
                          {preview.affectedMessages.toLocaleString()}
                        </div>
                      </div>

                      {(activeAction.operation === "clean_attachments" ||
                        preview.affectedAttachmentFiles > 0 ||
                        preview.affectedAttachmentRows > 0) && (
                        <>
                          <div className="rounded-md border border-border/60 bg-background/60 p-2.5">
                            <div className="text-[11px] text-muted-foreground">
                              {t("storage.attachmentFiles")}
                            </div>
                            <div
                              className="text-sm font-semibold text-foreground tabular-nums"
                              data-testid="cleanup-preview-attachment-files"
                            >
                              {preview.affectedAttachmentFiles.toLocaleString()}
                            </div>
                          </div>

                          <div className="rounded-md border border-border/60 bg-background/60 p-2.5">
                            <div className="text-[11px] text-muted-foreground">
                              Attachment rows
                            </div>
                            <div
                              className="text-sm font-semibold text-foreground tabular-nums"
                              data-testid="cleanup-preview-attachment-rows"
                            >
                              {preview.affectedAttachmentRows.toLocaleString()}
                            </div>
                          </div>
                        </>
                      )}
                    </div>

                    {preview.skippedActiveSessions > 0 && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                        <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
                        <span>
                          {pluralize(
                            preview.skippedActiveSessions,
                            "active session",
                          )}{" "}
                          will be skipped to protect running agents and teamwork
                          tasks.
                        </span>
                      </div>
                    )}

                    {!previewHasWork ? (
                      <p className="text-xs text-muted-foreground">
                        Nothing matches this cleanup criteria right now.
                      </p>
                    ) : (
                      <p className="text-[11px] text-muted-foreground">
                        This action cannot be undone. The database will be
                        compacted automatically afterward to reclaim disk space.
                      </p>
                    )}
                  </div>
                ) : null}
              </div>

              {/* Modal Footer */}
              <div className="px-5 py-3.5 border-t border-border bg-card/40 flex items-center justify-end gap-2 shrink-0">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isExecutingCleanup}
                  onClick={closeCleanupModal}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant={activeAction.destructive ? "destructive" : "default"}
                  size="sm"
                  disabled={
                    isLoadingPreview ||
                    isExecutingCleanup ||
                    !preview ||
                    !previewHasWork
                  }
                  onClick={() => void handleConfirmCleanup()}
                >
                  {isExecutingCleanup ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                      Cleaning…
                    </>
                  ) : (
                    activeAction.confirmLabel
                  )}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
