import { useTranslation } from "react-i18next";
import { ArrowLeft, Compass } from "lucide-react";
import type { Project } from "../../types";

export function getCaptainScopeMonogram(name: string): string {
  const parts = name
    .trim()
    .split(/[\s\-_/]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  const single = parts[0] ?? "PR";
  return single.slice(0, 2).toUpperCase();
}

export interface CaptainScopePickerProps {
  projects: Project[];
  isCreatingSession?: boolean;
  onSelectScope: (projectId: string | null) => void;
  onBack?: () => void;
  testIdPrefix?: string;
}

export default function CaptainScopePicker({
  projects,
  isCreatingSession = false,
  onSelectScope,
  onBack,
  testIdPrefix = "captain-scope",
}: CaptainScopePickerProps) {
  const { t } = useTranslation(["captain", "common"]);
  return (
    <div data-testid={`${testIdPrefix}-scope-picker`}>
      <div className="px-2.5 py-1 flex items-center justify-between border-b border-border/60 mb-1">
        {onBack ? (
          <>
            <button
              type="button"
              data-testid={`${testIdPrefix}-back`}
              onClick={onBack}
              className="inline-flex items-center gap-1 px-1.5 py-1 lg:px-1 lg:py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-3 w-3" />
              <span>{t("common:actions.back")}</span>
            </button>
            <span className="text-[11px] font-medium text-muted-foreground pr-1">
              {t("captain:scopePicker.newCaptain")}
            </span>
          </>
        ) : (
          <span className="text-[11px] font-medium text-muted-foreground px-0.5">
            {t("captain:scopePicker.newCaptain")}
          </span>
        )}
      </div>
      <div className="py-0.5">
        <button
          type="button"
          role="menuitem"
          data-testid={`${testIdPrefix}-workspace`}
          disabled={isCreatingSession}
          onClick={() => onSelectScope(null)}
          className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer disabled:opacity-50"
        >
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-primary/15 text-primary border border-primary/25 shrink-0">
            <Compass className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0">
            <span className="block font-medium text-foreground truncate">
              {t("captain:scopePicker.workspace")}
            </span>
            <span className="block text-[10px] text-muted-foreground truncate">
              {t("captain:scopePicker.allProjects")}
            </span>
          </span>
        </button>
        {projects.length > 0 && (
          <>
            <div className="my-1 border-t border-border/60" />
            <div className="max-h-[min(14rem,calc(100dvh-10rem))] overflow-y-auto">
              {projects.map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  role="menuitem"
                  data-testid={`${testIdPrefix}-project-${proj.id}`}
                  disabled={isCreatingSession}
                  onClick={() => onSelectScope(proj.id)}
                  className="w-full flex items-center gap-2.5 px-3 py-2 lg:py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer disabled:opacity-50"
                >
                  <span
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-muted text-[10px] font-semibold text-foreground/85 border border-border/70 shrink-0"
                    style={
                      proj.accent_color
                        ? {
                            borderColor: proj.accent_color,
                            backgroundColor: `${proj.accent_color}22`,
                            color: proj.accent_color,
                          }
                        : undefined
                    }
                  >
                    {getCaptainScopeMonogram(proj.name)}
                  </span>
                  <span className="truncate font-medium text-foreground/90">
                    {proj.name}
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
