import React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

interface PanelErrorFallbackProps {
  className?: string;
  overlay?: boolean;
  onRetry: () => void;
}

function PanelErrorFallback({
  className,
  overlay,
  onRetry,
}: PanelErrorFallbackProps) {
  const { t } = useTranslation("common");
  const card = (
    <div
      role="alert"
      data-testid="panel-error-fallback"
      className="mx-auto flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-destructive/30 bg-card p-4 text-center shadow-sm"
    >
      <div className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive">
        <AlertTriangle className="h-4 w-4" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">
          {t("errorBoundary.title")}
        </p>
        <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">
          {t("errorBoundary.description")}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onRetry}
        className="gap-1.5"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        {t("errorBoundary.retry")}
      </Button>
    </div>
  );

  if (overlay) {
    return (
      <div
        data-testid="panel-error-overlay"
        className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      >
        {card}
      </div>
    );
  }

  return (
    <div className={cn("flex items-center justify-center p-4", className)}>
      {card}
    </div>
  );
}

export interface PanelErrorBoundaryProps {
  children: React.ReactNode;
  label?: string;
  className?: string;
  overlay?: boolean;
}

interface PanelErrorBoundaryState {
  error: Error | null;
}

export default class PanelErrorBoundary extends React.Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  state: PanelErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): PanelErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(
      `Helix panel error boundary${this.props.label ? ` (${this.props.label})` : ""} caught an error:`,
      error,
      info,
    );
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return (
        <PanelErrorFallback
          className={this.props.className}
          overlay={this.props.overlay}
          onRetry={this.handleRetry}
        />
      );
    }
    return this.props.children;
  }
}
