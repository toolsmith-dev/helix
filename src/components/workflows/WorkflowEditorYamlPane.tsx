import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  WrapText,
} from "lucide-react";
import type { WorkflowValidationDiagnostic } from "../../types";
import { cn } from "../../lib/utils";

const YAML_LINE_HEIGHT = 20;

export interface WorkflowEditorYamlPaneProps {
  rawYaml: string;
  onChangeYaml: (next: string) => void;
  diagnostics: WorkflowValidationDiagnostic[];
  isValidating: boolean;
  canFormat: boolean;
  onFormatYaml: () => void;
  isReadOnly?: boolean;
}

export function WorkflowEditorYamlPane({
  rawYaml,
  onChangeYaml,
  diagnostics,
  isValidating,
  canFormat,
  onFormatYaml,
  isReadOnly = false,
}: WorkflowEditorYamlPaneProps) {
  const { t } = useTranslation("workflows");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const [wrapLines, setWrapLines] = useState(true);
  const [lineHeights, setLineHeights] = useState<number[]>([]);

  const lines = useMemo(() => {
    const split = rawYaml.split(/\r?\n/);
    return split.length > 0 ? split : [""];
  }, [rawYaml]);

  // Wrapped YAML lines span multiple visual rows; mirror them in an invisible
  // same-width block so the line-number gutter stays aligned with the textarea.
  useEffect(() => {
    if (!wrapLines) {
      setLineHeights((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const mirror = mirrorRef.current;
    const textarea = textareaRef.current;
    if (!mirror || !textarea) return;
    const measure = () => {
      mirror.style.width = `${textarea.clientWidth}px`;
      const rows = Array.from(mirror.children) as HTMLElement[];
      const next = rows.map((row) =>
        Math.max(YAML_LINE_HEIGHT, row.offsetHeight),
      );
      setLineHeights((prev) =>
        prev.length === next.length && prev.every((v, i) => v === next[i])
          ? prev
          : next,
      );
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(textarea);
    }
    return () => observer?.disconnect();
  }, [wrapLines, lines]);

  const diagByLine = useMemo(() => {
    const map = new Map<number, "error" | "warning">();
    for (const d of diagnostics) {
      if (!d.line || d.line < 1) continue;
      const existing = map.get(d.line);
      if (d.severity === "error" || !existing) {
        map.set(d.line, d.severity);
      }
    }
    return map;
  }, [diagnostics]);

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter(
    (d) => d.severity === "warning",
  ).length;

  const jumpToLine = (lineNumber?: number | null) => {
    const el = textareaRef.current;
    if (!el || !lineNumber || lineNumber < 1) return;
    const rawLines = rawYaml.split(/\r?\n/);
    let offset = 0;
    for (let i = 0; i < Math.min(lineNumber - 1, rawLines.length); i += 1) {
      offset += rawLines[i].length + 1;
    }
    const lineLen = rawLines[lineNumber - 1]?.length ?? 0;
    el.focus();
    el.setSelectionRange(offset, offset + lineLen);
    const precedingHeight =
      wrapLines && lineHeights.length > 0
        ? lineHeights
            .slice(0, Math.max(0, lineNumber - 1))
            .reduce((sum, height) => sum + height, 0)
        : (lineNumber - 1) * YAML_LINE_HEIGHT;
    el.scrollTop = Math.max(0, precedingHeight - 3 * YAML_LINE_HEIGHT);
  };

  return (
    <div
      data-testid="workflow-editor-yaml-pane"
      className="flex flex-col h-full min-h-0 overflow-hidden bg-muted/20"
    >
      {/* YAML Sub-Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-border/80 bg-card/70 shrink-0">
        <div className="flex items-center gap-2 text-[11px] font-mono text-muted-foreground">
          <span>
            {t("editor.yaml.lineCount", { count: lines.length })}
          </span>
          {isValidating ? (
            <span className="text-info">
              {t("editor.toolbar.validating")}
            </span>
          ) : errorCount > 0 ? (
            <span
              data-testid="yaml-validation-error-badge"
              className="inline-flex items-center gap-1 rounded-full border border-danger/40 bg-danger/12 px-2 py-0.5 text-[10.5px] font-sans font-semibold text-danger"
            >
              <AlertCircle className="h-3 w-3" />
              {t("editor.validation.errorsBadge", { count: errorCount })}
            </span>
          ) : (
            <span
              data-testid="yaml-validation-valid-badge"
              className="inline-flex items-center gap-1 rounded-full border border-success/40 bg-success/12 px-2 py-0.5 text-[10.5px] font-sans font-semibold text-success"
            >
              <CheckCircle2 className="h-3 w-3" />
              {t("editor.validation.validBadge")}
            </span>
          )}
          {warningCount > 0 && (
            <span
              data-testid="yaml-validation-warning-badge"
              className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/12 px-2 py-0.5 text-[10.5px] font-sans font-semibold text-warning"
            >
              <AlertTriangle className="h-3 w-3" />
              {t("editor.validation.warningsBadge", { count: warningCount })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="workflow-yaml-wrap-toggle"
            aria-pressed={wrapLines}
            aria-label={t("editor.yaml.wordWrapAria")}
            onClick={() => setWrapLines((v) => !v)}
            className={cn(
              "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] font-semibold transition-colors cursor-pointer",
              wrapLines
                ? "border-primary/40 bg-primary/12 text-primary"
                : "border-border bg-background hover:bg-accent text-muted-foreground",
            )}
          >
            <WrapText className="h-3 w-3" />
            {wrapLines
              ? t("editor.yaml.wordWrapOn")
              : t("editor.yaml.wordWrapOff")}
          </button>
          {!isReadOnly && (
            <button
              type="button"
              data-testid="workflow-format-yaml-btn"
              disabled={!canFormat}
              onClick={onFormatYaml}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-foreground disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              <Sparkles className="h-3 w-3" />
              {t("editor.toolbar.formatYaml")}
            </button>
          )}
        </div>
      </div>

      {/* Gutter + Monospace Textarea */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-11 shrink-0 select-none overflow-hidden py-3 pr-2 text-right font-mono text-[11.5px] leading-5 bg-muted/40 border-r border-border/60 text-muted-foreground/65"
        >
          {lines.map((_, idx) => {
            const lineNum = idx + 1;
            const sev = diagByLine.get(lineNum);
            return (
              <div
                key={lineNum}
                style={
                  wrapLines
                    ? { height: lineHeights[idx] ?? YAML_LINE_HEIGHT }
                    : undefined
                }
                className={cn(
                  "px-1 rounded-r",
                  sev === "error" &&
                    "bg-danger/20 text-danger font-bold",
                  sev === "warning" &&
                    "bg-warning/20 text-warning font-bold",
                )}
              >
                {lineNum}
              </div>
            );
          })}
        </div>

        <div className="relative flex-1 min-w-0 h-full min-h-0">
          {wrapLines && (
            <div
              ref={mirrorRef}
              aria-hidden="true"
              className="pointer-events-none invisible absolute left-0 top-0 h-full overflow-hidden px-3 py-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-words"
            >
              {lines.map((line, idx) => (
                <div key={idx}>{line || "\u200b"}</div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            data-testid="workflow-yaml-textarea"
            aria-label={t("editor.yaml.ariaLabel")}
            placeholder={t("editor.yaml.placeholder")}
            spellCheck={false}
            readOnly={isReadOnly}
            value={rawYaml}
            onChange={(e) => onChangeYaml(e.target.value)}
            onScroll={(e) => {
              if (gutterRef.current) {
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            className={cn(
              "absolute inset-0 w-full h-full resize-none bg-transparent py-3 px-3 font-mono text-[12px] leading-5 text-foreground focus:outline-none",
              wrapLines
                ? "whitespace-pre-wrap break-words overflow-y-auto overflow-x-hidden"
                : "whitespace-pre overflow-auto",
            )}
          />
        </div>
      </div>

      {/* Inline Diagnostics Drawer */}
      {diagnostics.length > 0 && (
        <div
          data-testid="workflow-diagnostics-list"
          className="max-h-40 overflow-y-auto border-t border-border bg-card p-2.5 flex flex-col gap-1.5 shrink-0"
        >
          <div className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground px-1">
            {t("editor.validation.diagnosticsTitle")}
          </div>
          {diagnostics.map((diag, idx) => {
            const isError = diag.severity === "error";
            return (
              <button
                key={`${diag.code}-${diag.path}-${diag.line ?? idx}-${idx}`}
                type="button"
                data-testid={`workflow-diagnostic-item-${idx}`}
                data-severity={diag.severity}
                data-code={diag.code}
                onClick={() => jumpToLine(diag.line)}
                className={cn(
                  "w-full text-left flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                  isError
                    ? "border-danger/35 bg-danger/10 text-danger hover:bg-danger/15"
                    : "border-warning/35 bg-warning/10 text-warning hover:bg-warning/15",
                )}
              >
                {isError ? (
                  <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-danger" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-warning" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {diag.line ? (
                      <span className="font-mono text-[10.5px] font-bold px-1.5 py-0.5 rounded bg-background/70">
                        {t("editor.validation.lineNumber", {
                          line: diag.line,
                        })}
                      </span>
                    ) : null}
                    {diag.path ? (
                      <span className="font-mono text-[10.5px] opacity-80 truncate">
                        {diag.path}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 leading-snug break-words">
                    {diag.message}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default WorkflowEditorYamlPane;
