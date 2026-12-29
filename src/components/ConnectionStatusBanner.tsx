import { Loader2, RefreshCw, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RemoteConnectionState } from "../backend";
import { Button } from "./ui/button";

export interface ConnectionStatusBannerProps {
  status: RemoteConnectionState;
  serverName: string;
  onRetry: () => void;
}

export default function ConnectionStatusBanner({
  status,
  serverName,
  onRetry,
}: ConnectionStatusBannerProps) {
  const { t } = useTranslation("common");

  if (status.phase !== "reconnecting" && status.phase !== "disconnected") {
    return null;
  }

  const displayServer = status.backendName || serverName;

  if (status.phase === "reconnecting") {
    const label = t("connection.reconnecting", {
      attempt: Math.max(1, status.attempt),
      maxAttempts: status.maxAttempts,
    });
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="connection-status-banner"
        data-connection-phase="reconnecting"
        className="px-2.5 sm:px-3 py-1.5 min-h-[34px] bg-amber-500/12 dark:bg-amber-500/15 border-b border-amber-500/30 text-xs flex items-center justify-between gap-2 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0 text-amber-900 dark:text-amber-200">
          <Loader2
            aria-hidden="true"
            className="h-3.5 w-3.5 animate-spin shrink-0 text-amber-600 dark:text-amber-400"
          />
          <span className="font-medium truncate" title={label}>
            {label}
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="connection-retry-now-button"
          onClick={onRetry}
          className="shrink-0 h-6 px-2 text-[11px] border-amber-600/35 dark:border-amber-400/35 text-amber-900 dark:text-amber-100 hover:bg-amber-500/15"
        >
          {t("connection.retryNow")}
        </Button>
      </div>
    );
  }

  const label = status.offline
    ? t("connection.offlineFromServer", { server: displayServer })
    : t("connection.disconnectedFromServer", { server: displayServer });

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="connection-status-banner"
      data-connection-phase="disconnected"
      className="px-2.5 sm:px-3 py-1.5 min-h-[34px] bg-destructive/12 dark:bg-destructive/18 border-b border-destructive/35 text-xs flex items-center justify-between gap-2 shrink-0"
    >
      <div className="flex items-center gap-2 min-w-0 text-destructive dark:text-red-200">
        <WifiOff
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-destructive dark:text-red-400"
        />
        <span className="font-medium truncate" title={label}>
          {label}
        </span>
      </div>
      <Button
        type="button"
        size="xs"
        variant="destructive"
        data-testid="connection-retry-button"
        onClick={onRetry}
        className="shrink-0 h-6 px-2.5 text-[11px] gap-1"
      >
        <RefreshCw aria-hidden="true" className="h-3 w-3" />
        <span>{t("actions.retry")}</span>
      </Button>
    </div>
  );
}
