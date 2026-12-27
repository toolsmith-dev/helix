import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";

export interface WorktreeTrustModalProps {
  open: boolean;
  repoRoot: string;
  yamlSource?: string | null;
  setupCommands: string[];
  teardownCommands: string[];
  hooksHash?: string;
  trustStatus?: string;
  approveLabel?: string;
  onApprove: () => Promise<void> | void;
  onClose: () => void;
}

export default function WorktreeTrustModal({
  open,
  repoRoot,
  yamlSource,
  setupCommands,
  teardownCommands,
  hooksHash,
  trustStatus = "untrusted",
  approveLabel,
  onApprove,
  onClose,
}: WorktreeTrustModalProps) {
  const { t } = useTranslation("modals");
  const resolvedApproveLabel = approveLabel ?? t("worktreeTrust.approve");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSubmitting(false);
      setError(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const isChanged = trustStatus === "changed";

  const handleApprove = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await onApprove();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="worktree-trust-modal-title"
      data-testid="worktree-trust-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-xl max-h-[85dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="h-4 w-4 text-amber-500 shrink-0" />
            <h2
              id="worktree-trust-modal-title"
              className="text-sm font-semibold truncate"
            >
              {isChanged
                ? t("worktreeTrust.titleChanged")
                : t("worktreeTrust.titleApprove")}
            </h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("worktreeTrust.closeAria")}
            disabled={submitting}
            onClick={onClose}
            className="h-7 w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-auto p-4 space-y-4">
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 flex items-start gap-2.5 text-xs">
            <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
            <div className="space-y-1 min-w-0">
              <p className="font-medium text-foreground">
                {isChanged
                  ? t("worktreeTrust.changedHeading")
                  : t("worktreeTrust.untrustedHeading")}
              </p>
              <p className="text-muted-foreground">
                {t("worktreeTrust.reviewNotice")}
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card/40 p-3 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground font-medium">
                {t("worktreeTrust.repository")}
              </span>
              <div className="flex items-center gap-1.5">
                {yamlSource && (
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {yamlSource}
                  </Badge>
                )}
                {hooksHash && (
                  <Badge
                    variant="secondary"
                    className="font-mono text-[10px]"
                    title={`Hooks SHA-256: ${hooksHash}`}
                  >
                    {hooksHash.slice(0, 10)}
                  </Badge>
                )}
              </div>
            </div>
            <div className="font-mono text-[11px] text-foreground break-all">
              {repoRoot}
            </div>
          </div>

          {setupCommands.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Terminal className="h-3.5 w-3.5 text-primary" />
                <span>
                  {t("worktreeTrust.setupCommands", {
                    count: setupCommands.length,
                  })}
                </span>
              </div>
              <div className="rounded-lg border border-border bg-muted/40 divide-y divide-border/60 overflow-hidden">
                {setupCommands.map((cmd, idx) => (
                  <div
                    key={`setup-${idx}`}
                    className="px-3 py-2 flex items-start gap-2 font-mono text-xs"
                  >
                    <span className="text-muted-foreground select-none shrink-0">
                      $
                    </span>
                    <pre className="whitespace-pre-wrap break-all text-foreground flex-1 m-0">
                      {cmd}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {teardownCommands.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
                <span>
                  {t("worktreeTrust.teardownCommands", {
                    count: teardownCommands.length,
                  })}
                </span>
              </div>
              <div className="rounded-lg border border-border bg-muted/40 divide-y divide-border/60 overflow-hidden">
                {teardownCommands.map((cmd, idx) => (
                  <div
                    key={`teardown-${idx}`}
                    className="px-3 py-2 flex items-start gap-2 font-mono text-xs"
                  >
                    <span className="text-muted-foreground select-none shrink-0">
                      $
                    </span>
                    <pre className="whitespace-pre-wrap break-all text-foreground flex-1 m-0">
                      {cmd}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border bg-card/40">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={onClose}
          >
            {t("worktreeTrust.skipHooks")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={submitting}
            onClick={handleApprove}
            data-testid="approve-worktree-trust-btn"
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                {t("worktreeTrust.approving")}
              </>
            ) : (
              <>
                <ShieldCheck className="h-3.5 w-3.5 mr-1.5" />
                {resolvedApproveLabel}
              </>
            )}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
