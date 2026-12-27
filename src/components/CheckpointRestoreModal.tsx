import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  FileCode2,
  FilePlus2,
  FileX2,
  GitCommitHorizontal,
  History,
  Loader2,
  RotateCcw,
  X,
} from "lucide-react";
import {
  previewWorktreeCheckpointRestore,
  restoreWorktreeCheckpoint,
} from "../api";
import type {
  CheckpointAffectedFile,
  CheckpointRestorePreview,
  CheckpointRestoreResult,
  WorktreeCheckpoint,
} from "../types";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { cn } from "../lib/utils";

export interface CheckpointRestoreModalProps {
  checkpoint: WorktreeCheckpoint | null;
  onRestored?: (result: CheckpointRestoreResult) => void;
  onClose: () => void;
}

function formatCheckpointTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function AffectedFileActionBadge({ action }: { action: string }) {
  const { t } = useTranslation("modals");
  if (action === "delete") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400"
      >
        {t("checkpointRestore.actionDelete")}
      </Badge>
    );
  }
  if (action === "restore") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
      >
        {t("checkpointRestore.actionRestore")}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="text-[10px] border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
    >
      {t("checkpointRestore.actionRevert")}
    </Badge>
  );
}

function AffectedFileIcon({ action }: { action: string }) {
  if (action === "delete") {
    return <FileX2 className="h-3.5 w-3.5 text-rose-500 shrink-0" />;
  }
  if (action === "restore") {
    return <FilePlus2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />;
  }
  return <FileCode2 className="h-3.5 w-3.5 text-amber-500 shrink-0" />;
}

export default function CheckpointRestoreModal({
  checkpoint,
  onRestored,
  onClose,
}: CheckpointRestoreModalProps) {
  const { t } = useTranslation("modals");
  const [preview, setPreview] = useState<CheckpointRestorePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPreview = useCallback(async (checkpointId: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await previewWorktreeCheckpointRestore(checkpointId);
      setPreview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPreview(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!checkpoint) {
      setPreview(null);
      setError(null);
      setRestoring(false);
      return;
    }
    void loadPreview(checkpoint.id);
  }, [checkpoint, loadPreview]);

  useEffect(() => {
    if (!checkpoint) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !restoring && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [checkpoint, restoring, onClose]);

  if (!checkpoint) return null;

  const handleConfirmRestore = async () => {
    setError(null);
    setRestoring(true);
    try {
      const result = await restoreWorktreeCheckpoint(checkpoint.id);
      onRestored?.(result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRestoring(false);
    }
  };

  const affectedFiles: CheckpointAffectedFile[] = preview?.affectedFiles ?? [];

  return createPortal(
    <div
      className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="checkpoint-restore-modal-title"
      data-testid="checkpoint-restore-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !restoring) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-xl max-h-[85dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60">
          <div className="flex items-center gap-2 min-w-0">
            <History className="h-4 w-4 text-primary shrink-0" />
            <h2
              id="checkpoint-restore-modal-title"
              className="text-sm font-semibold truncate"
            >
              {t("checkpointRestore.title")}
            </h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("checkpointRestore.closeAria")}
            disabled={restoring}
            onClick={onClose}
            className="h-7 w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-auto p-4 space-y-4">
          <div className="rounded-lg border border-border bg-card/50 p-3 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground truncate">
                {checkpoint.promptPreview || t("checkpointRestore.fallbackPreview")}
              </span>
              <span className="text-[11px] text-muted-foreground shrink-0">
                {formatCheckpointTime(checkpoint.createdAt)}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground font-mono">
              <span className="inline-flex items-center gap-1">
                <GitCommitHorizontal className="h-3 w-3" />
                {checkpoint.commitSha.slice(0, 8)}
              </span>
              <span>·</span>
              <span className="truncate">{checkpoint.gitRef}</span>
            </div>
          </div>

          {loading ? (
            <div className="py-8 flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              <span>{t("checkpointRestore.calculatingFiles")}</span>
            </div>
          ) : error && !preview ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 space-y-2 text-xs text-destructive"
            >
              <p>{error}</p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void loadPreview(checkpoint.id)}
              >
                {t("checkpointRestore.retryPreview")}
              </Button>
            </div>
          ) : (
            <>
              {preview?.headWillReset && (
                <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 flex items-start gap-2 text-xs">
                  <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <p className="font-medium text-foreground">
                      {t("checkpointRestore.headWillReset")}
                    </p>
                    <p className="text-muted-foreground font-mono text-[11px]">
                      {preview.currentHeadSha.slice(0, 8)} →{" "}
                      {preview.targetHeadSha.slice(0, 8)}
                    </p>
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">
                    {t("checkpointRestore.affectedFiles", {
                      count: affectedFiles.length,
                    })}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {t("checkpointRestore.gitignoredPreserved")}
                  </span>
                </div>

                {affectedFiles.length === 0 ? (
                  <div className="rounded-lg border border-border/70 bg-muted/30 p-4 text-center text-xs text-muted-foreground">
                    {t("checkpointRestore.alreadyMatches")}
                  </div>
                ) : (
                  <div
                    data-testid="checkpoint-affected-files"
                    className="rounded-lg border border-border divide-y divide-border/60 max-h-60 overflow-auto bg-card/30"
                  >
                    {affectedFiles.map((file) => (
                      <div
                        key={`${file.action}-${file.path}`}
                        className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <AffectedFileIcon action={file.action} />
                          <span className="font-mono text-[11px] truncate text-foreground">
                            {file.path}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {(file.insertions > 0 || file.deletions > 0) && (
                            <span className="font-mono text-[10px] tabular-nums">
                              {file.insertions > 0 && (
                                <span className="text-emerald-500 mr-1">
                                  +{file.insertions}
                                </span>
                              )}
                              {file.deletions > 0 && (
                                <span className="text-rose-500">
                                  -{file.deletions}
                                </span>
                              )}
                            </span>
                          )}
                          <AffectedFileActionBadge action={file.action} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {error}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border bg-card/40">
          <span className="text-[11px] text-muted-foreground">
            {affectedFiles.length > 0
              ? t("checkpointRestore.willUpdate", {
                  count: affectedFiles.length,
                })
              : t("checkpointRestore.noFileChangesRequired")}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={restoring}
              onClick={onClose}
            >
              {t("checkpointRestore.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={loading || restoring || (!preview && Boolean(error))}
              onClick={handleConfirmRestore}
              data-testid="confirm-restore-checkpoint-btn"
              className={cn(
                "gap-1.5",
              )}
            >
              {restoring ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("checkpointRestore.restoring")}
                </>
              ) : (
                <>
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t("checkpointRestore.restoreCheckpoint")}
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
