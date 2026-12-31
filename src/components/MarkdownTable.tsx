import {
  createContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Maximize2, Table2, X } from "lucide-react";

/**
 * `null` means the cell is not inside a markdown table (default React context
 * value). A boolean indicates the current table's wrap mode: `true` wraps long
 * cell text within the available width, `false` keeps natural column widths and
 * scrolls horizontally.
 */
export const MarkdownTableWrapContext = createContext<boolean | null>(null);

const SHORT_CELL_MAX_CHARS = 24;

export function isShortTableCellText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= SHORT_CELL_MAX_CHARS;
}

function WrapToggle({
  wrap,
  onChange,
  label,
}: {
  wrap: boolean;
  onChange: (wrap: boolean) => void;
  label: string;
}) {
  const { t } = useTranslation("chat");
  const buttonBase =
    "px-2 py-0.5 rounded-sm text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const activeClass = "bg-primary/15 text-primary";
  const inactiveClass =
    "text-muted-foreground hover:text-foreground hover:bg-background/60";
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background/50 p-0.5"
    >
      <button
        type="button"
        aria-pressed={wrap}
        title={t("markdownTable.wrapTitle")}
        onClick={() => onChange(true)}
        className={`${buttonBase} ${wrap ? activeClass : inactiveClass}`}
      >
        {t("markdownTable.wrap")}
      </button>
      <button
        type="button"
        aria-pressed={!wrap}
        title={t("markdownTable.noWrapTitle")}
        onClick={() => onChange(false)}
        className={`${buttonBase} ${!wrap ? activeClass : inactiveClass}`}
      >
        {t("markdownTable.noWrap")}
      </button>
    </div>
  );
}

interface MarkdownTableProps {
  children: ReactNode;
}

export default function MarkdownTable({ children }: MarkdownTableProps) {
  const { t } = useTranslation("chat");
  const [wrap, setWrap] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasExpandedRef = useRef(false);
  const titleId = useId();

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [expanded]);

  useEffect(() => {
    if (expanded) {
      closeButtonRef.current?.focus();
    } else if (wasExpandedRef.current) {
      triggerRef.current?.focus();
    }
    wasExpandedRef.current = expanded;
  }, [expanded]);

  const tableClassName = (textSize: string) =>
    `border-collapse ${textSize} text-left ${
      wrap ? "w-auto min-w-full" : "w-max min-w-full"
    }`;

  const wrapState = wrap ? "true" : "false";

  return (
    <>
      <div
        className="my-2 rounded-lg border border-border bg-card/30 overflow-hidden"
        data-testid="markdown-table"
        data-table-wrap={wrapState}
      >
        <div
          data-copy-ignore="true"
          className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-border bg-muted/40 text-[11px] text-muted-foreground"
        >
          <WrapToggle
            wrap={wrap}
            onChange={setWrap}
            label={t("markdownTable.wrapModeAria")}
          />
          <button
            ref={triggerRef}
            type="button"
            aria-label={t("markdownTable.expandAria")}
            title={t("markdownTable.expandAria")}
            onClick={() => setExpanded(true)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border border-border/70 bg-muted/80 hover:bg-accent text-foreground/80 hover:text-accent-foreground text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring shrink-0"
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
            <span>{t("markdownTable.expand")}</span>
          </button>
        </div>
        <div
          className="overflow-x-auto"
          data-testid="markdown-table-scroll"
          data-table-wrap={wrapState}
          role="region"
          aria-label={t("markdownTable.scrollRegionAria")}
          tabIndex={0}
        >
          <MarkdownTableWrapContext.Provider value={wrap}>
            <table className={tableClassName("text-xs")}>{children}</table>
          </MarkdownTableWrapContext.Provider>
        </div>
      </div>

      {expanded &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            data-testid="markdown-table-modal"
            className="fixed inset-0 z-[70] flex items-center justify-center bg-background/75 backdrop-blur-sm p-3 sm:p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) setExpanded(false);
            }}
          >
            <div className="flex flex-col w-full max-w-6xl max-h-[90dvh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-border bg-muted/40">
                <div className="flex items-center gap-2 min-w-0">
                  <Table2
                    className="h-4 w-4 text-primary shrink-0"
                    aria-hidden="true"
                  />
                  <h2
                    id={titleId}
                    className="text-sm font-semibold text-foreground truncate"
                  >
                    {t("markdownTable.title")}
                  </h2>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <WrapToggle
                    wrap={wrap}
                    onChange={setWrap}
                    label={t("markdownTable.wrapModeAria")}
                  />
                  <button
                    ref={closeButtonRef}
                    type="button"
                    aria-label={t("markdownTable.closeAria")}
                    title={t("markdownTable.closeAria")}
                    onClick={() => setExpanded(false)}
                    className="inline-flex items-center justify-center p-1.5 rounded-sm hover:bg-accent text-muted-foreground hover:text-accent-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <div className="flex-1 min-h-0 overflow-auto p-4">
                <div
                  className="overflow-x-auto rounded-lg border border-border"
                  data-testid="markdown-table-modal-scroll"
                  data-table-wrap={wrapState}
                  role="region"
                  aria-label={t("markdownTable.scrollRegionAria")}
                  tabIndex={0}
                >
                  <MarkdownTableWrapContext.Provider value={wrap}>
                    <table className={tableClassName("text-sm")}>
                      {children}
                    </table>
                  </MarkdownTableWrapContext.Provider>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
