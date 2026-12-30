import type { ReactNode } from "react";
import { cn } from "../lib/utils";
import { formatShortcutTokens, isMacPlatform } from "../utils/keyboard";

export interface ShortcutKbdProps {
  shortcut: string | null | undefined;
  mac?: boolean;
  className?: string;
  keyClassName?: string;
  fallback?: string;
}

/**
 * Renders a shortcut chord as crisp platform-aware <kbd> keycap chips
 * (e.g. [⌘][B] on macOS or [Ctrl][B] on Windows/Linux).
 */
export function ShortcutKbd({
  shortcut,
  mac,
  className,
  keyClassName,
  fallback,
}: ShortcutKbdProps) {
  const isMac = mac ?? isMacPlatform();
  const tokens = formatShortcutTokens(shortcut, isMac);
  if (tokens.length === 0) {
    if (!fallback) return null;
    return (
      <span className={cn("text-[11px] italic text-muted-foreground", className)}>
        {fallback}
      </span>
    );
  }
  return (
    <span
      className={cn("inline-flex items-center gap-0.5 shrink-0", className)}
      aria-label={isMac ? tokens.join("") : tokens.join("+")}
    >
      {tokens.map((token, idx) => (
        <kbd
          key={`${token}-${idx}`}
          className={cn(
            "inline-flex items-center justify-center min-w-[1.25rem] px-1.5 py-0.5 rounded border border-border/80 bg-muted/90 font-mono text-[10px] leading-none font-medium text-foreground shadow-[0_1px_0_rgba(0,0,0,0.08)]",
            keyClassName,
          )}
        >
          {token}
        </kbd>
      ))}
    </span>
  );
}

export interface ShortcutTooltipProps {
  label: string;
  shortcut?: string | null;
  secondaryShortcut?: string | null;
  placement?: "top" | "bottom";
  children: ReactNode;
  className?: string;
}

/**
 * Lightweight hover/focus tooltip that surfaces a button label alongside
 * compact <kbd> shortcut keycaps without blocking pointer events.
 *
 * Children must NOT also set a native `title` attribute: AppTooltipLayer
 * globally intercepts `title` and would render a second tooltip alongside
 * this one.
 */
export function ShortcutTooltip({
  label,
  shortcut,
  secondaryShortcut,
  placement = "bottom",
  children,
  className,
}: ShortcutTooltipProps) {
  const hasShortcut = Boolean(shortcut && shortcut.trim());
  const hasSecondary = Boolean(secondaryShortcut && secondaryShortcut.trim());

  return (
    <span className={cn("group/shortcut-tip relative inline-flex", className)}>
      {children}
      <span
        role="tooltip"
        className={cn(
          "pointer-events-none absolute left-1/2 -translate-x-1/2 z-[75] whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow-md opacity-0 scale-95 transition-all duration-150 group-hover/shortcut-tip:opacity-100 group-hover/shortcut-tip:scale-100 group-focus-within/shortcut-tip:opacity-100 group-focus-within/shortcut-tip:scale-100 hidden sm:inline-flex items-center gap-1.5",
          placement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
        )}
      >
        <span>{label}</span>
        {hasShortcut && (
          <ShortcutKbd
            shortcut={shortcut}
            keyClassName="text-[10px] px-1 py-0.5 min-w-[1.1rem]"
          />
        )}
        {hasSecondary && (
          <>
            <span className="text-muted-foreground/70">/</span>
            <ShortcutKbd
              shortcut={secondaryShortcut}
              keyClassName="text-[10px] px-1 py-0.5 min-w-[1.1rem]"
            />
          </>
        )}
      </span>
    </span>
  );
}
