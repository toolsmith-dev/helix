import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import type { ConfigOptionChoice } from "../types";
import { cn } from "../lib/utils";

export interface SelectChoice extends ConfigOptionChoice {
  disabled?: boolean;
  /** Small status badge rendered beside the option label (e.g. "Unavailable"). */
  badge?: string;
  /** Shorter label shown on narrow (< sm) viewports when the full name would truncate. */
  nameCompact?: string;
}

export interface SearchableConfigSelectProps {
  id?: string;
  dataTestId?: string;
  ariaLabel: string;
  optionName: string;
  optionId?: string;
  optionCategory?: string | null;
  choices: SelectChoice[];
  value: string;
  onChange: (value: string) => void;
  emptyOptionLabel?: string;
  placeholder?: string;
  alwaysShowSearch?: boolean;
  /** Hide the popover heading row for compact selects whose trigger already labels the field. */
  hideOptionHeader?: boolean;
  stopPropagation?: boolean;
  variant?: "form" | "compact" | "pill";
  triggerClassName?: string;
  popoverMinWidth?: number;
  /** Dims content behind the open popover so it reads clearly above chat cards. */
  showBackdrop?: boolean;
  disabled?: boolean;
}

interface PopoverPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
}

const VARIANT_CLASSES: Record<
  NonNullable<SearchableConfigSelectProps["variant"]>,
  string
> = {
  form: "w-full h-9 px-2.5 rounded-md border border-input bg-background text-xs justify-between focus:outline-none focus:ring-2 focus:ring-ring",
  compact:
    "w-full h-7 px-2 rounded border border-input bg-background text-[11px] justify-between focus:outline-none focus:ring-1 focus:ring-ring",
  pill: "bg-transparent text-foreground font-medium max-w-[160px] focus:outline-none cursor-pointer",
};

export default function SearchableConfigSelect({
  id,
  dataTestId,
  ariaLabel,
  optionName,
  optionId,
  optionCategory,
  choices,
  value,
  onChange,
  emptyOptionLabel,
  placeholder,
  alwaysShowSearch = false,
  hideOptionHeader = false,
  stopPropagation = false,
  variant = "form",
  triggerClassName,
  popoverMinWidth = 256,
  showBackdrop = false,
  disabled = false,
}: SearchableConfigSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [position, setPosition] = useState<PopoverPosition | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const showSearch =
    alwaysShowSearch ||
    optionCategory === "model" ||
    optionId?.toLowerCase() === "model" ||
    choices.length > 6;

  const activeChoice = useMemo(
    () => choices.find((c) => c.value === value),
    [choices, value],
  );

  const displayLabel =
    activeChoice?.name ?? (value || emptyOptionLabel || placeholder || "");

  const query = showSearch ? searchQuery.trim().toLowerCase() : "";

  const filteredChoices = useMemo(() => {
    if (!query) return choices;
    return choices.filter(
      (c) =>
        c.name.toLowerCase().includes(query) ||
        c.value.toLowerCase().includes(query) ||
        (c.description && c.description.toLowerCase().includes(query)) ||
        (c.group && c.group.toLowerCase().includes(query)),
    );
  }, [choices, query]);

  const showEmptyOption =
    Boolean(emptyOptionLabel) &&
    (!query || emptyOptionLabel!.toLowerCase().includes(query));

  const closePopover = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setSearchQuery("");
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;

    const width = Math.max(
      popoverMinWidth,
      Math.min(rect.width || popoverMinWidth, 320),
    );
    const maxLeft = Math.max(8, viewportWidth - width - 8);
    const left = Math.min(Math.max(8, rect.left), maxLeft);

    const spaceBelow = viewportHeight - rect.bottom;
    if (spaceBelow >= 260 || spaceBelow >= rect.top) {
      setPosition({
        left,
        width,
        top: rect.bottom + 4,
      });
    } else {
      setPosition({
        left,
        width,
        bottom: viewportHeight - rect.top + 4,
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;

    const handleOutsideMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) ||
          popoverRef.current?.contains(target))
      ) {
        return;
      }
      closePopover(false);
    };

    const handleReposition = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popoverRef.current?.contains(target)) {
        return;
      }
      updatePosition();
    };

    document.addEventListener("mousedown", handleOutsideMouseDown);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);

    return () => {
      document.removeEventListener("mousedown", handleOutsideMouseDown);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [isOpen, closePopover, updatePosition]);

  const handleSelect = (nextValue: string) => {
    onChange(nextValue);
    closePopover(false);
  };

  const handleContainerKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        data-testid={dataTestId}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={(e) => {
          if (stopPropagation) e.stopPropagation();
          if (isOpen) {
            closePopover(false);
          } else {
            setIsOpen(true);
          }
        }}
        onKeyDown={handleContainerKeyDown}
        className={cn(
          "inline-flex items-center gap-1.5 text-left transition-colors disabled:opacity-50",
          VARIANT_CLASSES[variant],
          triggerClassName,
        )}
      >
        <span className="truncate flex-1 flex items-center gap-1.5 min-w-0">
          <span className="truncate">
            {activeChoice?.nameCompact ? (
              <>
                <span className="sm:hidden">{activeChoice.nameCompact}</span>
                <span className="hidden sm:inline">{displayLabel}</span>
              </>
            ) : (
              displayLabel
            )}
          </span>
          {activeChoice?.badge && (
            <span className="shrink-0 rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-warning">
              {activeChoice.badge}
            </span>
          )}
        </span>
        <ChevronDown className="h-3.5 w-3.5 opacity-80 shrink-0" />
      </button>

      {isOpen &&
        createPortal(
          <>
            {showBackdrop && (
              <div
                data-select-backdrop="true"
                className="fixed inset-0 z-[95] bg-background/30 backdrop-blur-[1px]"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  closePopover(false);
                }}
              />
            )}
          <div
            ref={popoverRef}
            data-searchable-select-popover="true"
            onClick={(e) => {
              if (stopPropagation) e.stopPropagation();
            }}
            onKeyDown={handleContainerKeyDown}
            style={{
              position: "fixed",
              left: position?.left ?? 8,
              width: position?.width ?? 256,
              ...(position?.top !== undefined
                ? { top: position.top }
                : position?.bottom !== undefined
                  ? { bottom: position.bottom }
                  : { top: 8 }),
            }}
            className="z-[100] max-h-72 rounded-lg border border-border bg-card text-card-foreground shadow-2xl ring-1 ring-border/60 flex flex-col overflow-hidden"
          >
            {!hideOptionHeader && (
              <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground shrink-0">
                {optionName}
              </div>
            )}

            {showSearch && (
              <div className="px-1.5 pb-1.5 border-b border-border/60 shrink-0">
                <div className="relative">
                  <Search className="h-3 w-3 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    autoFocus
                    aria-label={`Filter ${optionName.toLowerCase()} options`}
                    placeholder={`Search ${optionName.toLowerCase()}...`}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        const firstEnabled = filteredChoices.find(
                          (c) => !c.disabled,
                        );
                        if (firstEnabled) {
                          handleSelect(firstEnabled.value);
                        } else if (showEmptyOption) {
                          handleSelect("");
                        }
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        closePopover(true);
                      }
                    }}
                    className="w-full h-7 pl-6 pr-2 rounded border border-border bg-background text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                </div>
              </div>
            )}

            <div
              role="listbox"
              aria-label={`${optionName} options`}
              className="overflow-y-auto flex-1 p-1"
            >
              {showEmptyOption && (
                <button
                  type="button"
                  role="option"
                  aria-selected={value === ""}
                  onClick={() => handleSelect("")}
                  className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs hover:bg-accent"
                >
                  <span className="truncate font-medium">
                    {emptyOptionLabel}
                  </span>
                  {value === "" && <Check className="h-3 w-3 shrink-0" />}
                </button>
              )}

              {filteredChoices.length === 0 && !showEmptyOption ? (
                <div className="px-2.5 py-2 text-xs text-muted-foreground">
                  No matching options
                </div>
              ) : (
                filteredChoices.map((choice, idx) => {
                  const prevGroup =
                    idx > 0 ? filteredChoices[idx - 1]?.group : undefined;
                  const showGroupHeader =
                    Boolean(choice.group) && choice.group !== prevGroup;

                  return (
                    <div key={choice.value}>
                      {showGroupHeader && (
                        <div
                          className={cn(
                            "px-2.5 pt-1.5 pb-0.5 text-[10px] font-semibold text-muted-foreground/80",
                            (idx > 0 || showEmptyOption) &&
                              "mt-1 border-t border-border/60 pt-2",
                          )}
                        >
                          {choice.group}
                        </div>
                      )}
                      <button
                        type="button"
                        role="option"
                        disabled={choice.disabled}
                        aria-selected={value === choice.value}
                        onClick={() => {
                          if (!choice.disabled) handleSelect(choice.value);
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate font-medium">
                              {choice.name}
                            </span>
                            {choice.badge && (
                              <span className="shrink-0 rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-warning">
                                {choice.badge}
                              </span>
                            )}
                          </div>
                          {choice.description && (
                            <div className="whitespace-normal break-words text-[10px] leading-snug text-muted-foreground">
                              {choice.description}
                            </div>
                          )}
                        </div>
                        {value === choice.value && (
                          <Check className="h-3 w-3 shrink-0" />
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
          </>,
          document.body,
        )}
    </>
  );
}
