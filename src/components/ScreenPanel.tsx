import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  Eye,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorOff,
  MousePointerClick,
  Play,
  RefreshCw,
  Scaling,
  Square,
} from "lucide-react";
import {
  screenGetStatus,
  screenGetWsUrl,
  screenStart,
  screenStop,
} from "../api";
import type { ScreenStatus } from "../types";
import { cn } from "../lib/utils";
import {
  RfbClient,
  domKeyToX11Keysym,
  type RfbConnectionState,
  type RfbDesktopInfo,
} from "../utils/rfbClient";
import { Button } from "./ui/button";

export interface ScreenPanelProps {
  sessionId: string;
  isVisible?: boolean;
  remoteWorkerName?: string | null;
  initialStatus?: ScreenStatus | null;
  onStatusChange?: (status: ScreenStatus) => void;
}

const STATUS_BADGE_MAP: Record<
  RfbConnectionState,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: "Connected",
    dotClass: "bg-emerald-500",
    badgeClass:
      "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  connecting: {
    label: "Connecting",
    dotClass: "bg-amber-500 animate-pulse",
    badgeClass:
      "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  error: {
    label: "Error",
    dotClass: "bg-destructive",
    badgeClass:
      "border-destructive/30 bg-destructive/10 text-destructive",
  },
  disconnected: {
    label: "Disconnected",
    dotClass: "bg-muted-foreground/60",
    badgeClass:
      "border-border bg-muted/60 text-muted-foreground",
  },
};

export default function ScreenPanel({
  sessionId,
  isVisible = true,
  remoteWorkerName = null,
  initialStatus = null,
  onStatusChange,
}: ScreenPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rfbRef = useRef<RfbClient | null>(null);
  const buttonMaskRef = useRef(0);

  const [status, setStatus] = useState<ScreenStatus | null>(initialStatus);
  const [loadingStatus, setLoadingStatus] = useState(!initialStatus);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [connectionState, setConnectionState] =
    useState<RfbConnectionState>("disconnected");
  const [connectionDetail, setConnectionDetail] = useState<string | null>(null);
  const [desktopInfo, setDesktopInfo] = useState<RfbDesktopInfo | null>(null);

  // View-only by default for safety; 1-click toggle to Take Control
  const [viewOnly, setViewOnly] = useState(true);
  const [fitToWindow, setFitToWindow] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const updateStatus = useCallback(
    (next: ScreenStatus) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const disconnectRfb = useCallback(() => {
    if (rfbRef.current) {
      rfbRef.current.disconnect();
      rfbRef.current = null;
    }
    buttonMaskRef.current = 0;
    setConnectionState("disconnected");
    setConnectionDetail(null);
  }, []);

  const connectRfb = useCallback(
    async (currentStatus: ScreenStatus) => {
      if (!currentStatus.active || !canvasRef.current) return;
      disconnectRfb();
      setActionError(null);
      setConnectionState("connecting");
      setConnectionDetail(null);

      try {
        const wsInfo = await screenGetWsUrl(sessionId, currentStatus);
        if (!canvasRef.current) return;
        const client = new RfbClient({
          canvas: canvasRef.current,
          url: wsInfo.wsUrl,
          protocols: wsInfo.protocols ?? ["binary"],
          viewOnly,
          onStateChange: (nextState, detail) => {
            setConnectionState(nextState);
            setConnectionDetail(detail ?? null);
          },
          onDesktopInfo: (info) => {
            setDesktopInfo(info);
          },
        });
        rfbRef.current = client;
        client.connect();
      } catch (err) {
        setConnectionState("error");
        setConnectionDetail(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [disconnectRfb, sessionId, viewOnly],
  );

  const refreshStatus = useCallback(async () => {
    setLoadingStatus(true);
    setActionError(null);
    try {
      const next = await screenGetStatus(sessionId);
      updateStatus(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      return null;
    } finally {
      setLoadingStatus(false);
    }
  }, [sessionId, updateStatus]);

  // Keep RfbClient viewOnly flag in sync without reconnecting
  useEffect(() => {
    rfbRef.current?.setViewOnly(viewOnly);
    if (!viewOnly && canvasRef.current) {
      canvasRef.current.focus();
    }
  }, [viewOnly]);

  // Initial load & session switch
  useEffect(() => {
    let cancelled = false;
    disconnectRfb();
    setDesktopInfo(null);
    setViewOnly(true);

    void screenGetStatus(sessionId)
      .then((next) => {
        if (cancelled) return;
        updateStatus(next);
        setLoadingStatus(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setActionError(err instanceof Error ? err.message : String(err));
        setLoadingStatus(false);
      });

    return () => {
      cancelled = true;
      disconnectRfb();
    };
  }, [sessionId, disconnectRfb, updateStatus]);

  // Auto-connect RFB when screen becomes active & panel is visible
  useEffect(() => {
    if (!isVisible) return;
    if (status?.active && !rfbRef.current && connectionState === "disconnected") {
      void connectRfb(status);
    }
  }, [isVisible, status, connectionState, connectRfb]);

  // Track native Fullscreen API changes
  useEffect(() => {
    const handleFsChange = () => {
      const el = containerRef.current;
      if (!el) return;
      if (document.fullscreenElement === el) {
        setIsFullscreen(true);
      } else if (!document.fullscreenElement) {
        setIsFullscreen(false);
      }
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFsChange);
    };
  }, []);

  // ESC exits fallback overlay fullscreen
  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.fullscreenElement) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isFullscreen]);

  const handleStart = async () => {
    setStarting(true);
    setActionError(null);
    try {
      const next = await screenStart(sessionId);
      updateStatus(next);
      if (next.active) {
        // Wait one frame for canvas mount before connecting
        requestAnimationFrame(() => {
          void connectRfb(next);
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setStopping(true);
    setActionError(null);
    disconnectRfb();
    try {
      const next = await screenStop(sessionId);
      updateStatus(next);
      setDesktopInfo(null);
      setViewOnly(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const handleToggleFullscreen = async () => {
    const el = containerRef.current;
    if (!el) return;
    if (isFullscreen) {
      if (document.fullscreenElement && document.exitFullscreen) {
        try {
          await document.exitFullscreen();
        } catch {
          // fallback below
        }
      }
      setIsFullscreen(false);
    } else {
      if (typeof el.requestFullscreen === "function") {
        try {
          await el.requestFullscreen();
          setIsFullscreen(true);
          return;
        } catch {
          // fallback to fixed viewport overlay (e.g. Mobile Safari PWA / jsdom)
        }
      }
      setIsFullscreen(true);
    }
  };

  const mapClientToFramebuffer = (
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: Math.max(
        0,
        Math.min(canvas.width - 1, Math.round((clientX - rect.left) * scaleX)),
      ),
      y: Math.max(
        0,
        Math.min(canvas.height - 1, Math.round((clientY - rect.top) * scaleY)),
      ),
    };
  };

  const mouseButtonsToRfbMask = (buttons: number): number => {
    let mask = 0;
    if (buttons & 1) mask |= 1; // left
    if (buttons & 4) mask |= 2; // middle
    if (buttons & 2) mask |= 4; // right
    return mask;
  };

  const handleCanvasMouseMove = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    const pos = mapClientToFramebuffer(e.clientX, e.clientY);
    if (!pos) return;
    const mask = mouseButtonsToRfbMask(e.buttons);
    buttonMaskRef.current = mask;
    rfbRef.current.sendPointerEvent(pos.x, pos.y, mask);
  };

  const handleCanvasMouseDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    e.preventDefault();
    canvasRef.current?.focus();
    const pos = mapClientToFramebuffer(e.clientX, e.clientY);
    if (!pos) return;
    const mask = mouseButtonsToRfbMask(e.buttons);
    buttonMaskRef.current = mask;
    rfbRef.current.sendPointerEvent(pos.x, pos.y, mask);
  };

  const handleCanvasMouseUp = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    e.preventDefault();
    const pos = mapClientToFramebuffer(e.clientX, e.clientY);
    if (!pos) return;
    const mask = mouseButtonsToRfbMask(e.buttons);
    buttonMaskRef.current = mask;
    rfbRef.current.sendPointerEvent(pos.x, pos.y, mask);
  };

  const handleCanvasWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    e.preventDefault();
    const pos = mapClientToFramebuffer(e.clientX, e.clientY);
    if (!pos) return;
    const scrollBit = e.deltaY < 0 ? 8 : 16; // RFB button 4 (up) / button 5 (down)
    rfbRef.current.sendPointerEvent(pos.x, pos.y, buttonMaskRef.current | scrollBit);
    rfbRef.current.sendPointerEvent(pos.x, pos.y, buttonMaskRef.current);
  };

  const handleCanvasTouchStart = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const pos = mapClientToFramebuffer(touch.clientX, touch.clientY);
    if (!pos) return;
    rfbRef.current.sendPointerEvent(pos.x, pos.y, 1);
  };

  const handleCanvasTouchEnd = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current || e.changedTouches.length === 0) return;
    const touch = e.changedTouches[0];
    const pos = mapClientToFramebuffer(touch.clientX, touch.clientY);
    if (!pos) return;
    rfbRef.current.sendPointerEvent(pos.x, pos.y, 0);
  };

  const handleCanvasKeyDown = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    const keysym = domKeyToX11Keysym(e.key);
    if (keysym === null) return;
    e.preventDefault();
    e.stopPropagation();
    rfbRef.current.sendKeyEvent(keysym, true);
  };

  const handleCanvasKeyUp = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (viewOnly || !rfbRef.current) return;
    const keysym = domKeyToX11Keysym(e.key);
    if (keysym === null) return;
    e.preventDefault();
    e.stopPropagation();
    rfbRef.current.sendKeyEvent(keysym, false);
  };

  const badge = STATUS_BADGE_MAP[connectionState];
  const effectiveWorkerName = status?.workerName || remoteWorkerName;
  const effectiveResolution =
    desktopInfo && desktopInfo.width > 0
      ? `${desktopInfo.width}×${desktopInfo.height}`
      : status?.resolution || null;

  return (
    <div
      ref={containerRef}
      data-testid="screen-panel"
      className={cn(
        "flex-1 flex flex-col min-w-0 min-h-0 bg-background text-foreground",
        isFullscreen && "fixed inset-0 z-50 bg-background",
      )}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 border-b border-border bg-card/60 shrink-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span
            data-testid="screen-connection-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium shrink-0",
              badge.badgeClass,
            )}
          >
            <span className={cn("h-1.5 w-1.5 rounded-full", badge.dotClass)} />
            <span>{badge.label}</span>
          </span>

          {status?.display && (
            <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono text-muted-foreground shrink-0">
              {status.display}
            </span>
          )}

          {effectiveResolution && (
            <span className="hidden sm:inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] font-mono text-muted-foreground shrink-0">
              {effectiveResolution}
            </span>
          )}

          {effectiveWorkerName && (
            <span className="inline-flex items-center rounded border border-border/80 bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground truncate max-w-[140px]">
              {effectiveWorkerName}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {status?.active && (
            <>
              <Button
                type="button"
                variant={viewOnly ? "outline" : "default"}
                size="sm"
                data-testid="screen-control-toggle"
                aria-pressed={!viewOnly}
                onClick={() => setViewOnly((prev) => !prev)}
                className="h-8 md:h-7 px-2.5 text-xs gap-1.5"
                title={
                  viewOnly
                    ? "Switch to interactive control (mouse & keyboard)"
                    : "Return to view-only mode"
                }
              >
                {viewOnly ? (
                  <>
                    <MousePointerClick className="h-3.5 w-3.5" />
                    <span>Take Control</span>
                  </>
                ) : (
                  <>
                    <Eye className="h-3.5 w-3.5" />
                    <span>View Only</span>
                  </>
                )}
              </Button>

              <Button
                type="button"
                variant={fitToWindow ? "secondary" : "ghost"}
                size="sm"
                data-testid="screen-fit-toggle"
                aria-pressed={fitToWindow}
                onClick={() => setFitToWindow((prev) => !prev)}
                className="h-8 md:h-7 px-2 text-xs gap-1"
                title={
                  fitToWindow
                    ? "Fit to window enabled (click for 1:1 native pixels)"
                    : "1:1 native pixels (click to fit to window)"
                }
              >
                <Scaling className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">
                  {fitToWindow ? "Fit" : "1:1"}
                </span>
              </Button>

              {(connectionState === "disconnected" ||
                connectionState === "error") && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="screen-reconnect-btn"
                  onClick={() => void connectRfb(status)}
                  className="h-8 md:h-7 px-2 text-xs gap-1"
                  title="Reconnect to virtual display"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Reconnect</span>
                </Button>
              )}

              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="screen-stop-btn"
                disabled={stopping}
                onClick={() => void handleStop()}
                className="h-8 md:h-7 px-2 text-xs gap-1 text-destructive hover:text-destructive hover:bg-destructive/10"
                title="Stop virtual display"
              >
                {stopping ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
                <span>Stop</span>
              </Button>
            </>
          )}

          {status?.available && !status.active && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="screen-start-btn"
              disabled={starting}
              onClick={() => void handleStart()}
              className="h-8 md:h-7 px-2.5 text-xs gap-1.5"
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              <span>{starting ? "Starting..." : "Start Screen"}</span>
            </Button>
          )}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="screen-fullscreen-toggle"
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            onClick={() => void handleToggleFullscreen()}
            className="h-8 w-8 md:h-7 md:w-7 text-muted-foreground hover:text-foreground"
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      </div>

      {/* Mode / Error banner */}
      {actionError && (
        <div
          role="alert"
          className="px-3 py-1.5 text-xs bg-destructive/10 border-b border-destructive/20 text-destructive flex items-center justify-between gap-2 shrink-0"
        >
          <span className="truncate">{actionError}</span>
          <button
            type="button"
            onClick={() => void refreshStatus()}
            className="underline shrink-0 font-medium"
          >
            Retry
          </button>
        </div>
      )}

      {status?.active && !viewOnly && (
        <div
          data-testid="screen-interactive-banner"
          className="px-3 py-1 text-[11px] bg-primary/10 border-b border-primary/20 text-primary flex items-center justify-between gap-2 shrink-0"
        >
          <span>
            Interactive control active — click or type on the screen to control
            this session&apos;s display.
          </span>
          <button
            type="button"
            onClick={() => setViewOnly(true)}
            className="underline font-medium shrink-0"
          >
            Switch to View Only
          </button>
        </div>
      )}

      {/* Viewport */}
      <div
        className={cn(
          "flex-1 min-h-0 min-w-0 relative flex items-center justify-center bg-muted/40 dark:bg-zinc-950/80",
          fitToWindow ? "overflow-hidden p-2" : "overflow-auto p-2",
        )}
      >
        {loadingStatus ? (
          <div className="flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground p-6">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span>Checking virtual display status...</span>
          </div>
        ) : !status?.available ? (
          <div
            data-testid="screen-unavailable-state"
            className="max-w-sm text-center space-y-3 p-6 rounded-lg border border-border bg-card/80 shadow-sm"
          >
            <div className="mx-auto h-10 w-10 rounded-full bg-muted flex items-center justify-center text-muted-foreground">
              <MonitorOff className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">
                Virtual Display Unavailable
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {status?.reason ||
                  "Isolated virtual displays require a Linux host or Remote Linux Worker with helix-space installed."}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void refreshStatus()}
              className="h-8 text-xs gap-1.5"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Check Again</span>
            </Button>
          </div>
        ) : !status.active ? (
          <div
            data-testid="screen-stopped-state"
            className="max-w-sm text-center space-y-3 p-6 rounded-lg border border-border bg-card/80 shadow-sm"
          >
            <div className="mx-auto h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
              <Monitor className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">
                Isolated Virtual Display Ready
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Start a dedicated X11 display for this session to watch or take
                control of GUI apps and browsers
                {effectiveWorkerName ? ` on ${effectiveWorkerName}` : ""}.
              </p>
            </div>
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="screen-empty-start-btn"
              disabled={starting}
              onClick={() => void handleStart()}
              className="h-8 px-3 text-xs gap-1.5"
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              <span>{starting ? "Starting Display..." : "Start Screen"}</span>
            </Button>
          </div>
        ) : (
          <div
            className={cn(
              "relative flex items-center justify-center",
              fitToWindow ? "w-full h-full" : "min-w-fit min-h-fit",
            )}
          >
            <canvas
              ref={canvasRef}
              tabIndex={0}
              data-testid="screen-rfb-canvas"
              aria-label={
                viewOnly
                  ? "Virtual display (view only)"
                  : "Virtual display (interactive control)"
              }
              onContextMenu={(e) => {
                if (!viewOnly) e.preventDefault();
              }}
              onMouseMove={handleCanvasMouseMove}
              onMouseDown={handleCanvasMouseDown}
              onMouseUp={handleCanvasMouseUp}
              onWheel={handleCanvasWheel}
              onTouchStart={handleCanvasTouchStart}
              onTouchEnd={handleCanvasTouchEnd}
              onKeyDown={handleCanvasKeyDown}
              onKeyUp={handleCanvasKeyUp}
              className={cn(
                "rounded border shadow-sm outline-none bg-black touch-none",
                viewOnly
                  ? "border-border cursor-default"
                  : "border-primary ring-2 ring-primary/25 cursor-crosshair",
                fitToWindow
                  ? "max-w-full max-h-full w-auto h-auto object-contain"
                  : "max-w-none max-h-none",
              )}
            />

            {connectionState === "connecting" && (
              <div className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[1px] rounded">
                <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs shadow-sm">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                  <span>Connecting to {status.display || "virtual display"}...</span>
                </div>
              </div>
            )}

            {connectionState === "error" && (
              <div className="absolute inset-0 flex items-center justify-center bg-background/70 backdrop-blur-[1px] rounded p-4">
                <div className="max-w-xs text-center space-y-2.5 rounded-lg border border-destructive/30 bg-card p-4 shadow-sm">
                  <p className="text-xs font-medium text-destructive">
                    Screen stream error
                  </p>
                  {connectionDetail && (
                    <p className="text-[11px] text-muted-foreground break-words">
                      {connectionDetail}
                    </p>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void connectRfb(status)}
                    className="h-7 text-xs gap-1.5"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Reconnect</span>
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
