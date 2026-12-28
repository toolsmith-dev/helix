import { useTranslation } from "react-i18next";
import { ArrowDown } from "lucide-react";
import { cn } from "../lib/utils";

export interface JumpToLatestButtonProps {
  show: boolean;
  hasUnreadBelow: boolean;
  onClick: () => void;
  /** Extra positioning classes for the floating wrapper (defaults to bottom-2). */
  className?: string;
}

export function JumpToLatestButton({
  show,
  hasUnreadBelow,
  onClick,
  className,
}: JumpToLatestButtonProps) {
  const { t } = useTranslation("chat");
  if (!show) return null;
  return (
    <div
      className={cn(
        "pointer-events-none absolute left-1/2 -translate-x-1/2 z-10 flex justify-center",
        className ?? "bottom-2",
      )}
    >
      <button
        type="button"
        aria-label={t("navigation.jumpToLatestAria")}
        onClick={onClick}
        className={cn(
          "pointer-events-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-md transition-all cursor-pointer",
          hasUnreadBelow
            ? "border-primary/60 bg-primary text-primary-foreground hover:bg-primary/90"
            : "border-border bg-card/95 text-foreground hover:bg-accent",
        )}
      >
        <ArrowDown className="h-3.5 w-3.5" />
        <span>
          {hasUnreadBelow
            ? t("navigation.newMessages")
            : t("navigation.jumpToLatest")}
        </span>
      </button>
    </div>
  );
}
