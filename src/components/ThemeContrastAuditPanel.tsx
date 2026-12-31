import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import {
  formatContrastRatio,
  type ThemeContrastAudit,
} from "../themeContrast";
import { cn } from "../lib/utils";

export interface ThemeContrastAuditPanelProps {
  audit: ThemeContrastAudit;
  className?: string;
}

/**
 * Non-blocking inline WCAG contrast audit for the custom theme editor.
 * Renders a compact pass chip when every semantic text/background pair clears
 * AA (4.5:1), or a warning panel listing the failing pairs and their ratios.
 */
export default function ThemeContrastAuditPanel({
  audit,
  className,
}: ThemeContrastAuditPanelProps) {
  const { t } = useTranslation("settings");
  const ariaLabel = t("appearance.customThemeEditor.contrast.ariaLabel");

  if (audit.passes) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label={ariaLabel}
        data-contrast-state="pass"
        className={cn(
          "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-success/35 bg-success/10 px-2.5 py-1.5 text-xs",
          className,
        )}
      >
        <CheckCircle2
          className="h-3.5 w-3.5 shrink-0 text-success"
          aria-hidden="true"
        />
        <span className="font-medium text-success">
          {t("appearance.customThemeEditor.contrast.passTitle")}
        </span>
        <span className="text-[11px] text-muted-foreground">
          {t("appearance.customThemeEditor.contrast.passSummary", {
            count: audit.results.length,
          })}
        </span>
      </div>
    );
  }

  return (
    <section
      role="status"
      aria-live="polite"
      aria-label={ariaLabel}
      data-contrast-state="fail"
      className={cn(
        "rounded-lg border border-warning/45 bg-warning/10 p-3 space-y-2",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle
          className="h-4 w-4 shrink-0 mt-0.5 text-warning"
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-xs font-semibold text-foreground">
            {t("appearance.customThemeEditor.contrast.warningTitle")}
          </h3>
          <p className="text-[11px] text-muted-foreground">
            {t("appearance.customThemeEditor.contrast.warningSummary", {
              count: audit.failures.length,
              total: audit.results.length,
            })}
          </p>
        </div>
      </div>

      <ul className="space-y-1">
        {audit.failures.map((result) => (
          <li
            key={result.id}
            data-contrast-pair={result.id}
            className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded border border-warning/25 bg-background/40 px-2 py-1 text-[11px]"
          >
            <div className="min-w-0">
              <span className="font-medium text-foreground">
                {t(`appearance.customThemeEditor.contrast.pairs.${result.id}`)}
              </span>
              <span className="ml-2 font-mono text-[10px] text-muted-foreground">
                --{result.foregroundToken} on --{result.backgroundToken}
              </span>
            </div>
            <span className="font-mono font-semibold text-warning shrink-0">
              {formatContrastRatio(result.ratio)}
            </span>
          </li>
        ))}
      </ul>

      <p className="text-[11px] text-muted-foreground">
        {t("appearance.customThemeEditor.contrast.guidance")}
      </p>
      <p className="text-[11px] text-muted-foreground">
        {t("appearance.customThemeEditor.contrast.nonBlockingNote")}
      </p>
    </section>
  );
}
