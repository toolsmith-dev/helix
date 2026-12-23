import { memo, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Eye,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { getThemeRevision, subscribeToThemeChanges } from "../themes";
import {
  getCachedMermaidSvg,
  renderMermaidDiagram,
} from "../utils/mermaidRenderer";

interface MermaidDiagramProps {
  code: string;
  isStreaming?: boolean;
  isIncomplete?: boolean;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

const MermaidDiagram = memo(function MermaidDiagram({
  code,
  isStreaming = false,
  isIncomplete = false,
}: MermaidDiagramProps) {
  const [themeRevision, setThemeRevision] = useState<number>(() =>
    getThemeRevision(),
  );
  const [svg, setSvg] = useState<string | null>(() =>
    isStreaming || isIncomplete
      ? null
      : getCachedMermaidSvg(code, getThemeRevision()),
  );
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);

  const deferRender = isStreaming || isIncomplete;

  useEffect(() => {
    return subscribeToThemeChanges((rev) => {
      setThemeRevision(rev);
    });
  }, []);

  useEffect(() => {
    if (deferRender) {
      setError(null);
      return;
    }

    const cached = getCachedMermaidSvg(code, themeRevision);
    if (cached !== null) {
      setSvg(cached);
      setError(null);
      return;
    }

    let cancelled = false;
    setError(null);

    renderMermaidDiagram(code, themeRevision)
      .then((renderedSvg) => {
        if (!cancelled) {
          setSvg(renderedSvg);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSvg(null);
          setError(
            err instanceof Error ? err.message : "Failed to render Mermaid diagram",
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, deferRender, themeRevision]);

  useEffect(() => {
    if (!zoomOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setZoomOpen(false);
      } else if (e.key === "+" || e.key === "=") {
        setZoomScale((s) => Math.min(MAX_ZOOM, Math.round((s + ZOOM_STEP) * 100) / 100));
      } else if (e.key === "-") {
        setZoomScale((s) => Math.max(MIN_ZOOM, Math.round((s - ZOOM_STEP) * 100) / 100));
      } else if (e.key === "0") {
        setZoomScale(1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [zoomOpen]);

  const handleCopy = () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const openZoom = () => {
    setZoomScale(1);
    setZoomOpen(true);
  };

  const showDiagram = !deferRender && !error && Boolean(svg) && viewMode === "diagram";

  return (
    <div
      data-testid="mermaid-block"
      data-mermaid-source={code}
      className="my-2 rounded-lg border border-[hsl(var(--code-border))] bg-[hsl(var(--code-bg))] overflow-hidden"
    >
      <div
        data-copy-ignore="true"
        className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[hsl(var(--code-border))] bg-muted/40 text-[11px] text-muted-foreground"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono font-medium text-foreground/80">mermaid</span>
          {deferRender && (
            <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px]">
              Streaming…
            </span>
          )}
          {!deferRender && error && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-destructive/15 text-destructive text-[10px]">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              Syntax error
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {!deferRender && !error && svg && (
            <button
              type="button"
              aria-label={viewMode === "diagram" ? "Show source" : "Show diagram"}
              title={viewMode === "diagram" ? "Show source" : "Show diagram"}
              onClick={() =>
                setViewMode((m) => (m === "diagram" ? "source" : "diagram"))
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/80 hover:bg-accent text-foreground/80 text-[10px] transition-colors"
            >
              {viewMode === "diagram" ? (
                <>
                  <Code2 className="h-3 w-3" />
                  <span>Source</span>
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" />
                  <span>Diagram</span>
                </>
              )}
            </button>
          )}
          {showDiagram && (
            <button
              type="button"
              aria-label="Expand diagram"
              title="Expand diagram"
              onClick={openZoom}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/80 hover:bg-accent text-foreground/80 text-[10px] transition-colors"
            >
              <Maximize2 className="h-3 w-3" />
              <span>Expand</span>
            </button>
          )}
          <button
            type="button"
            aria-label="Copy code"
            title="Copy Mermaid source"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/80 hover:bg-accent text-foreground/80 text-[10px] transition-colors"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-400" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {showDiagram ? (
        <div
          role="button"
          tabIndex={0}
          aria-label="Expand Mermaid diagram"
          title="Click to expand and zoom"
          onClick={openZoom}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openZoom();
            }
          }}
          data-testid="mermaid-diagram-svg"
          className="helix-mermaid-svg p-4 overflow-x-auto flex justify-center cursor-zoom-in hover:bg-muted/20 transition-colors"
          dangerouslySetInnerHTML={{ __html: svg! }}
        />
      ) : (
        <div>
          {!deferRender && error && (
            <div
              data-testid="mermaid-error-banner"
              className="px-3 py-1.5 border-b border-destructive/20 bg-destructive/10 text-destructive text-[11px] font-mono break-words"
            >
              {error}
            </div>
          )}
          <pre
            data-testid="mermaid-source-code"
            className="p-3 text-foreground text-xs font-mono overflow-x-auto m-0"
          >
            <code className="language-mermaid">{code}</code>
          </pre>
        </div>
      )}

      {zoomOpen &&
        svg &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Mermaid diagram preview"
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 backdrop-blur-sm p-3 sm:p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) setZoomOpen(false);
            }}
          >
            <div className="flex flex-col w-full max-w-6xl max-h-[90vh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-border bg-muted/40">
                <span className="text-xs font-semibold font-mono text-foreground">
                  Mermaid Diagram
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Zoom out"
                    title="Zoom out (-)"
                    disabled={zoomScale <= MIN_ZOOM}
                    onClick={() =>
                      setZoomScale((s) =>
                        Math.max(MIN_ZOOM, Math.round((s - ZOOM_STEP) * 100) / 100),
                      )
                    }
                    className="p-1.5 rounded hover:bg-accent text-foreground/80 disabled:opacity-40 transition-colors"
                  >
                    <ZoomOut className="h-3.5 w-3.5" />
                  </button>
                  <span
                    data-testid="mermaid-zoom-level"
                    className="min-w-[3.2rem] text-center text-xs font-mono tabular-nums text-muted-foreground"
                  >
                    {Math.round(zoomScale * 100)}%
                  </span>
                  <button
                    type="button"
                    aria-label="Zoom in"
                    title="Zoom in (+)"
                    disabled={zoomScale >= MAX_ZOOM}
                    onClick={() =>
                      setZoomScale((s) =>
                        Math.min(MAX_ZOOM, Math.round((s + ZOOM_STEP) * 100) / 100),
                      )
                    }
                    className="p-1.5 rounded hover:bg-accent text-foreground/80 disabled:opacity-40 transition-colors"
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Reset zoom"
                    title="Reset zoom (0)"
                    onClick={() => setZoomScale(1)}
                    className="p-1.5 rounded hover:bg-accent text-foreground/80 transition-colors"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Copy source from preview"
                    title="Copy Mermaid source"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-muted hover:bg-accent text-foreground/80 text-xs transition-colors"
                  >
                    {copied ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label="Close diagram preview"
                    title="Close (Esc)"
                    onClick={() => setZoomOpen(false)}
                    className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div
                className="flex-1 overflow-auto p-6 bg-[hsl(var(--code-bg))]"
                onWheel={(e) => {
                  if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    setZoomScale((s) => {
                      const next = e.deltaY < 0 ? s + ZOOM_STEP : s - ZOOM_STEP;
                      return Math.min(
                        MAX_ZOOM,
                        Math.max(MIN_ZOOM, Math.round(next * 100) / 100),
                      );
                    });
                  }
                }}
              >
                <div className="flex min-w-full">
                  <div
                    data-testid="mermaid-zoom-canvas"
                    className={`helix-mermaid-svg helix-mermaid-zoom-canvas mx-auto shrink-0 transition-transform duration-150 ${
                      zoomScale > 1 ? "origin-top-left" : "origin-top"
                    }`}
                    style={{ transform: `scale(${zoomScale})` }}
                    dangerouslySetInnerHTML={{ __html: svg }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
});

export default MermaidDiagram;
