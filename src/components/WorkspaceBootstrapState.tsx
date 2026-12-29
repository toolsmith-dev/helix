import { Loader2, RefreshCw, Server, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RemoteConnectionState } from "../backend";
import { Button } from "./ui/button";

export interface WorkspaceBootstrapStateProps {
  mode: "loading" | "error";
  isRemote: boolean;
  serverName: string;
  connectionStatus: RemoteConnectionState;
  onRetry: () => void;
  onOpenBackends: () => void;
}

export default function WorkspaceBootstrapState({
  mode,
  isRemote,
  serverName,
  connectionStatus,
  onRetry,
  onOpenBackends,
}: WorkspaceBootstrapStateProps) {
  const { t } = useTranslation("common");
  const displayServer = connectionStatus.backendName || serverName;

  if (mode === "loading") {
    const label = isRemote
      ? t("connection.connectingToServer", { server: displayServer })
      : t("connection.loadingWorkspace");
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="workspace-loading-state"
        className="h-full overflow-y-auto flex flex-col items-center justify-center p-4 sm:p-8 text-center"
      >
        <div className="w-full max-w-sm my-auto flex flex-col items-center">
          <div className="h-12 w-12 rounded-2xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center text-xl font-bold mb-4">
            H
          </div>
          <div className="flex items-center justify-center gap-2 text-sm font-medium text-foreground">
            <Loader2
              aria-hidden="true"
              className="h-4 w-4 animate-spin text-primary shrink-0"
            />
            <span className="truncate max-w-[280px] sm:max-w-[340px]">
              {label}
            </span>
          </div>
        </div>
      </div>
    );
  }

  const isReconnecting = isRemote && connectionStatus.phase === "reconnecting";

  if (isReconnecting) {
    const label = t("connection.reconnectingToServer", {
      server: displayServer,
      attempt: Math.max(1, connectionStatus.attempt),
      maxAttempts: connectionStatus.maxAttempts,
    });
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="workspace-bootstrap-error-state"
        className="h-full overflow-y-auto flex flex-col items-center justify-center p-4 sm:p-8 text-center"
      >
        <div className="w-full max-w-sm my-auto flex flex-col items-center">
          <div className="h-12 w-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400 flex items-center justify-center mb-4">
            <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
          </div>
          <h2 className="text-base sm:text-lg font-semibold tracking-tight text-foreground mb-1.5">
            {label}
          </h2>
          <p className="text-xs sm:text-sm text-muted-foreground mb-5 max-w-xs">
            {t("connection.retryHint")}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 w-full max-w-full">
            <Button
              type="button"
              size="sm"
              data-testid="bootstrap-retry-button"
              onClick={onRetry}
            >
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span>{t("connection.retryNow")}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenBackends}
              className="max-w-full min-w-0"
            >
              <Server aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {t("connection.serversLabel", { server: displayServer })}
              </span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const heading = isRemote
    ? t("connection.disconnectedFromServer", { server: displayServer })
    : t("connection.workspaceLoadFailed");
  const subtitle =
    isRemote && connectionStatus.offline
      ? t("connection.offlineHint")
      : t("connection.retryHint");

  return (
    <div
      role="alert"
      data-testid="workspace-bootstrap-error-state"
      className="h-full overflow-y-auto flex flex-col items-center justify-center p-4 sm:p-8 text-center"
    >
      <div className="w-full max-w-sm my-auto flex flex-col items-center">
        <div className="h-12 w-12 rounded-2xl bg-destructive/12 border border-destructive/30 text-destructive flex items-center justify-center mb-4">
          <WifiOff aria-hidden="true" className="h-5 w-5" />
        </div>
        <h2 className="text-base sm:text-lg font-semibold tracking-tight text-foreground mb-1.5">
          {heading}
        </h2>
        <p className="text-xs sm:text-sm text-muted-foreground mb-5 max-w-xs">
          {subtitle}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 w-full max-w-full">
          <Button
            type="button"
            size="sm"
            data-testid="bootstrap-retry-button"
            onClick={onRetry}
          >
            <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span>{t("actions.retry")}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onOpenBackends}
            className="max-w-full min-w-0"
          >
            <Server aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("connection.serversLabel", { server: displayServer })}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
