import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bell,
  Brain,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Terminal,
  Wrench,
} from "lucide-react";
import type { CaptainInternalTraceEvent, Message } from "../../types";
import { cn } from "../../lib/utils";

type TraceFilter = "all" | "tools" | "thoughts" | "wakeups" | "raw";

interface CaptainInternalLogPanelProps {
  internalMessages: Message[];
  liveTraces: CaptainInternalTraceEvent[];
  loading?: boolean;
  onRefresh?: () => void;
}

interface NormalizedLogEntry {
  id: string;
  category: Exclude<TraceFilter, "all">;
  badge: string;
  summary: string;
  detail: string | null;
  timestamp: string;
  source: "live" | "persisted";
}

function classifyTraceType(traceType: string): Exclude<TraceFilter, "all"> {
  const lower = traceType.toLowerCase();
  if (lower.includes("tool")) return "tools";
  if (lower.includes("thought") || lower.includes("plan")) return "thoughts";
  if (
    lower.includes("wakeup") ||
    lower.includes("nudge") ||
    lower.includes("loop_guard") ||
    lower.includes("fallback")
  ) {
    return "wakeups";
  }
  return "raw";
}

function classifyMessageRole(msg: Message): Exclude<TraceFilter, "all"> {
  const role = msg.role.toLowerCase();
  if (role === "tool") return "tools";
  if (role === "thought" || role === "plan") return "thoughts";
  if (role === "system" || role === "user") return "wakeups";
  return "raw";
}

function summarizePersistedMessage(msg: Message): {
  badge: string;
  summary: string;
  detail: string | null;
} {
  const role = msg.role.toLowerCase();
  if (role === "tool") {
    try {
      const parsed = JSON.parse(msg.content) as Record<string, unknown>;
      const name =
        (typeof parsed.name === "string" && parsed.name) ||
        (typeof parsed.title === "string" && parsed.title) ||
        "tool";
      const status =
        typeof parsed.status === "string" ? ` (${parsed.status})` : "";
      return {
        badge: "Tool",
        summary: `${name}${status}`,
        detail: JSON.stringify(parsed, null, 2),
      };
    } catch {
      return {
        badge: "Tool",
        summary: msg.content.slice(0, 120),
        detail: msg.content,
      };
    }
  }
  if (role === "thought") {
    return {
      badge: "Thought",
      summary: msg.content.slice(0, 120) || "Internal thought",
      detail: msg.content.length > 120 ? msg.content : null,
    };
  }
  if (role === "system" || role === "user") {
    return {
      badge: "Wakeup",
      summary: msg.content.slice(0, 140) || "Autonomous wakeup",
      detail: msg.content.length > 140 ? msg.content : null,
    };
  }
  return {
    badge: role === "assistant" ? "Raw Text" : msg.role,
    summary: msg.content.slice(0, 140) || "(empty)",
    detail: msg.content.length > 140 ? msg.content : null,
  };
}

function formatTraceDetail(payload: unknown): string | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === "string") return payload.trim() ? payload : null;
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return serialized === "{}" || serialized === "[]" ? null : serialized;
  } catch {
    return null;
  }
}

function formatTimestamp(ts: string): string {
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return ts;
    return d.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return ts;
  }
}

const FILTER_CHIPS: Array<{ id: TraceFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "thoughts", label: "Thoughts" },
  { id: "wakeups", label: "Wakeups" },
  { id: "raw", label: "Raw Text" },
];

export default function CaptainInternalLogPanel({
  internalMessages,
  liveTraces,
  loading = false,
  onRefresh,
}: CaptainInternalLogPanelProps) {
  const { t } = useTranslation("captain");
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const entries = useMemo<NormalizedLogEntry[]>(() => {
    const persisted: NormalizedLogEntry[] = internalMessages.map((msg) => {
      const { badge, summary, detail } = summarizePersistedMessage(msg);
      return {
        id: `msg-${msg.id}`,
        category: classifyMessageRole(msg),
        badge,
        summary,
        detail,
        timestamp: msg.created_at,
        source: "persisted",
      };
    });

    const live: NormalizedLogEntry[] = liveTraces.map((trace, idx) => ({
      id: `trace-${trace.turnId}-${trace.timestamp}-${idx}`,
      category: classifyTraceType(trace.traceType),
      badge: trace.traceType,
      summary: trace.summary || trace.traceType,
      detail: formatTraceDetail(trace.payload),
      timestamp: trace.timestamp,
      source: "live",
    }));

    return [...persisted, ...live];
  }, [internalMessages, liveTraces]);

  const filtered = useMemo(
    () =>
      filter === "all"
        ? entries
        : entries.filter((entry) => entry.category === filter),
    [entries, filter],
  );

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div
      data-testid="captain-internal-log-panel"
      className="h-full flex flex-col bg-background text-foreground"
    >
      <div className="px-3 py-2 border-b border-border flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <Terminal className="h-3.5 w-3.5 text-primary shrink-0" />
          <span className="text-xs font-semibold truncate">
            {t("internalLog.title")}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground tabular-nums">
            {filtered.length}
          </span>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            aria-label={t("internalLog.refreshAria")}
            title={t("internalLog.refreshAria")}
            disabled={loading}
            className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
          </button>
        )}
      </div>

      <div className="px-3 py-2 border-b border-border/70 flex flex-wrap items-center gap-1 shrink-0">
        {FILTER_CHIPS.map((chip) => (
          <button
            key={chip.id}
            type="button"
            onClick={() => setFilter(chip.id)}
            aria-pressed={filter === chip.id}
            className={cn(
              "px-2 py-0.5 rounded-full text-[11px] font-medium transition-colors cursor-pointer",
              filter === chip.id
                ? "bg-primary/15 text-primary border border-primary/30"
                : "bg-muted/60 text-muted-foreground hover:text-foreground border border-transparent",
            )}
          >
            {t(`internalLog.filters.${chip.id}`, { defaultValue: chip.label })}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {filtered.length === 0 ? (
          <div className="text-center py-8 px-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground">
              {t("internalLog.emptyTitle")}
            </p>
            <p className="text-[11px] text-muted-foreground/80">
              {t("internalLog.emptyDescription")}
            </p>
          </div>
        ) : (
          filtered.map((entry) => {
            const isExpanded = Boolean(expandedIds[entry.id]);
            const CategoryIcon =
              entry.category === "tools"
                ? Wrench
                : entry.category === "thoughts"
                  ? Brain
                  : entry.category === "wakeups"
                    ? Bell
                    : Terminal;

            return (
              <div
                key={entry.id}
                data-testid="captain-internal-log-entry"
                className="rounded-lg border border-border/70 bg-card/60 text-xs overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => entry.detail && toggleExpand(entry.id)}
                  disabled={!entry.detail}
                  className="w-full px-2.5 py-2 flex items-start gap-2 text-left hover:bg-accent/40 transition-colors disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
                >
                  <CategoryIcon className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-primary/90">
                        {entry.badge}
                      </span>
                      <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                        {formatTimestamp(entry.timestamp)}
                      </span>
                    </div>
                    <p className="text-xs text-foreground break-words leading-snug">
                      {entry.summary}
                    </p>
                  </div>
                  {entry.detail &&
                    (isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
                    ))}
                </button>
                {entry.detail && isExpanded && (
                  <pre className="px-2.5 py-2 border-t border-border/60 bg-muted/40 text-[11px] font-mono overflow-x-auto max-h-60 whitespace-pre-wrap break-words text-muted-foreground">
                    {entry.detail}
                  </pre>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
