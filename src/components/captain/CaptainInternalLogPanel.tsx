import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bell,
  Brain,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  CaptainInternalMessageItem,
  CaptainInternalTraceEvent,
  Message,
} from "../../types";
import { cn } from "../../lib/utils";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { useTailWindow } from "../../utils/tailWindow";
import {
  useLoadEarlierScrollRestore,
  useScrollFollow,
} from "../../utils/scrollFollow";

type TraceFilter = "all" | "tools" | "thoughts" | "wakeups" | "raw";

export const INITIAL_CAPTAIN_LOG_ENTRIES = 50;
export const CAPTAIN_LOG_ENTRIES_CHUNK = 50;
const MAX_DISPLAY_DETAIL_CHARS = 65_536;

export type CaptainInternalLogMessageInput =
  | CaptainInternalMessageItem
  | Message;

export interface CaptainInternalLogPanelProps {
  internalMessages: CaptainInternalLogMessageInput[];
  liveTraces: CaptainInternalTraceEvent[];
  sessionId?: string;
  autoScroll?: boolean;
  loading?: boolean;
  loadingMore?: boolean;
  hasMore?: boolean;
  totalPersistedCount?: number | null;
  onRefresh?: () => void;
  onLoadMore?: () => void | Promise<void>;
  onLoadFullMessage?: (messageId: string) => Promise<string | null>;
}

interface NormalizedLogEntry {
  id: string;
  messageId?: string;
  category: Exclude<TraceFilter, "all">;
  badge: string;
  summary: string;
  hasDetail: boolean;
  contentTruncated: boolean;
  contentBytes: number;
  formattedTimestamp: string;
  source: "live" | "persisted";
  rawContent?: string;
  rawRole?: string;
  rawTracePayload?: unknown;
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

function classifyMessageRole(role: string): Exclude<TraceFilter, "all"> {
  const lower = role.toLowerCase();
  if (lower === "tool") return "tools";
  if (lower === "thought" || lower === "plan") return "thoughts";
  if (lower === "system" || lower === "user") return "wakeups";
  return "raw";
}

function extractFallbackToolSummary(content: string): string {
  // Fast prefix scan without full JSON.parse + JSON.stringify
  const head = content.slice(0, 512);
  const nameMatch =
    /"name"\s*:\s*"([^"]{1,100})"/.exec(head) ??
    /"title"\s*:\s*"([^"]{1,100})"/.exec(head);
  if (nameMatch) {
    const statusMatch = /"status"\s*:\s*"([^"]{1,40})"/.exec(head);
    return statusMatch ? `${nameMatch[1]} (${statusMatch[1]})` : nameMatch[1];
  }
  return content.slice(0, 120) || "tool";
}

function summarizePersistedMessageLightweight(
  msg: CaptainInternalLogMessageInput,
): {
  badge: string;
  summary: string;
  hasDetail: boolean;
} {
  const role = msg.role.toLowerCase();
  const serverSummary = "summary" in msg ? msg.summary : null;
  const contentTruncated =
    "contentTruncated" in msg ? Boolean(msg.contentTruncated) : false;
  if (role === "tool") {
    const summary =
      serverSummary && serverSummary.trim().length > 0
        ? serverSummary
        : extractFallbackToolSummary(msg.content);
    return {
      badge: "Tool",
      summary,
      hasDetail: msg.content.length > 0 || contentTruncated,
    };
  }
  if (role === "thought") {
    return {
      badge: "Thought",
      summary: serverSummary || msg.content.slice(0, 120) || "Internal thought",
      hasDetail: msg.content.length > 120 || contentTruncated,
    };
  }
  if (role === "system" || role === "user") {
    return {
      badge: "Wakeup",
      summary: serverSummary || msg.content.slice(0, 140) || "Autonomous wakeup",
      hasDetail: msg.content.length > 140 || contentTruncated,
    };
  }
  return {
    badge: role === "assistant" ? "Raw Text" : msg.role,
    summary: serverSummary || msg.content.slice(0, 140) || "(empty)",
    hasDetail: msg.content.length > 140 || contentTruncated,
  };
}

function hasTraceDetail(payload: unknown): boolean {
  if (payload === null || payload === undefined) return false;
  if (typeof payload === "string") return payload.trim().length > 0;
  if (Array.isArray(payload)) return payload.length > 0;
  if (typeof payload === "object") {
    for (const _ in payload as Record<string, unknown>) {
      return true;
    }
    return false;
  }
  return true;
}

function capDisplayDetail(text: string): string {
  if (text.length <= MAX_DISPLAY_DETAIL_CHARS) return text;
  const kb = Math.round(text.length / 1024);
  return `${text.slice(0, MAX_DISPLAY_DETAIL_CHARS)}\n… (truncated for display, ${kb} KB total)`;
}

function formatPersistedDetailLazy(role: string, content: string): string {
  if (role.toLowerCase() === "tool") {
    // Only pretty-print reasonably sized JSON payloads; huge payloads stay raw + capped
    if (content.length <= MAX_DISPLAY_DETAIL_CHARS * 2) {
      try {
        const parsed = JSON.parse(content);
        return capDisplayDetail(JSON.stringify(parsed, null, 2));
      } catch {
        return capDisplayDetail(content);
      }
    }
  }
  return capDisplayDetail(content);
}

function formatTraceDetailLazy(payload: unknown): string | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === "string") {
    return payload.trim() ? capDisplayDetail(payload) : null;
  }
  try {
    const serialized = JSON.stringify(payload, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return null;
    return capDisplayDetail(serialized);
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

const getLogEntryKey = (entry: NormalizedLogEntry): string => entry.id;

const FILTER_CHIPS: Array<{ id: TraceFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "thoughts", label: "Thoughts" },
  { id: "wakeups", label: "Wakeups" },
  { id: "raw", label: "Raw Text" },
];

interface CaptainInternalLogRowProps {
  entry: NormalizedLogEntry;
  isExpanded: boolean;
  detailText: string | null;
  isLoadingDetail: boolean;
  onToggle: (entry: NormalizedLogEntry) => void;
}

const CaptainInternalLogRow = memo(function CaptainInternalLogRow({
  entry,
  isExpanded,
  detailText,
  isLoadingDetail,
  onToggle,
}: CaptainInternalLogRowProps) {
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
      data-testid="captain-internal-log-entry"
      className="rounded-lg border border-border/70 bg-card/60 text-xs overflow-hidden"
    >
      <button
        type="button"
        onClick={() => entry.hasDetail && onToggle(entry)}
        disabled={!entry.hasDetail}
        aria-expanded={entry.hasDetail ? isExpanded : undefined}
        className="w-full px-2.5 py-2 flex items-start gap-2 text-left hover:bg-accent/40 transition-colors disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
      >
        <CategoryIcon className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-primary/90">
              {entry.badge}
            </span>
            <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
              {entry.formattedTimestamp}
            </span>
          </div>
          <p className="text-xs text-foreground break-words leading-snug">
            {entry.summary}
          </p>
        </div>
        {entry.hasDetail &&
          (isExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
          ))}
      </button>
      {entry.hasDetail && isExpanded && (
        <div className="border-t border-border/60 bg-muted/40">
          {isLoadingDetail ? (
            <div className="px-2.5 py-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Loading full entry…</span>
            </div>
          ) : (
            <pre
              data-testid="captain-internal-log-detail"
              className="px-2.5 py-2 text-[11px] font-mono overflow-x-auto max-h-60 whitespace-pre-wrap break-words text-muted-foreground"
            >
              {detailText ?? ""}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});

export default function CaptainInternalLogPanel({
  internalMessages,
  liveTraces,
  sessionId = "",
  autoScroll = true,
  loading = false,
  loadingMore = false,
  hasMore = false,
  totalPersistedCount = null,
  onRefresh,
  onLoadMore,
  onLoadFullMessage,
}: CaptainInternalLogPanelProps) {
  const { t } = useTranslation("captain");
  const containerRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [formattedDetails, setFormattedDetails] = useState<
    Record<string, string>
  >({});
  const [loadingDetailIds, setLoadingDetailIds] = useState<
    Record<string, boolean>
  >({});

  // Reset expansion and formatted detail cache when switching sessions
  const lastSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      setExpandedIds({});
      setFormattedDetails({});
      setLoadingDetailIds({});
    }
  }, [sessionId]);

  // Separate persisted and live memos so incoming liveTraces never re-process persisted history
  const persistedEntries = useMemo<NormalizedLogEntry[]>(() => {
    return internalMessages.map((msg) => {
      const { badge, summary, hasDetail } =
        summarizePersistedMessageLightweight(msg);
      const createdAt = "createdAt" in msg ? msg.createdAt : msg.created_at;
      const contentTruncated =
        "contentTruncated" in msg ? Boolean(msg.contentTruncated) : false;
      const contentBytes =
        "contentBytes" in msg ? msg.contentBytes : msg.content.length;
      return {
        id: `msg-${msg.id}`,
        messageId: msg.id,
        category: classifyMessageRole(msg.role),
        badge,
        summary,
        hasDetail,
        contentTruncated,
        contentBytes,
        formattedTimestamp: formatTimestamp(createdAt),
        source: "persisted",
        rawContent: msg.content,
        rawRole: msg.role,
      };
    });
  }, [internalMessages]);

  const liveEntries = useMemo<NormalizedLogEntry[]>(() => {
    return liveTraces.map((trace, idx) => ({
      id: `trace-${trace.turnId}-${trace.timestamp}-${idx}`,
      category: classifyTraceType(trace.traceType),
      badge: trace.traceType,
      summary: trace.summary || trace.traceType,
      hasDetail: hasTraceDetail(trace.payload),
      contentTruncated: false,
      contentBytes: 0,
      formattedTimestamp: formatTimestamp(trace.timestamp),
      source: "live",
      rawTracePayload: trace.payload,
    }));
  }, [liveTraces]);

  const entries = useMemo<NormalizedLogEntry[]>(
    () =>
      liveEntries.length === 0
        ? persistedEntries
        : persistedEntries.length === 0
          ? liveEntries
          : [...persistedEntries, ...liveEntries],
    [persistedEntries, liveEntries],
  );

  const filtered = useMemo(
    () =>
      filter === "all"
        ? entries
        : entries.filter((entry) => entry.category === filter),
    [entries, filter],
  );

  const resetKey = `${sessionId}:${filter}`;
  const {
    visibleItems,
    hiddenCount,
    hasEarlier,
    loadEarlier,
    pinStart,
    releaseStart,
  } = useTailWindow(filtered, {
    initialCount: INITIAL_CAPTAIN_LOG_ENTRIES,
    chunkSize: CAPTAIN_LOG_ENTRIES_CHUNK,
    resetKey,
    getKey: getLogEntryKey,
  });

  const captureBeforeLoadEarlier = useLoadEarlierScrollRestore(
    containerRef,
    visibleItems.length,
  );

  const handleLoadEarlier = useCallback(() => {
    if (hasEarlier) {
      captureBeforeLoadEarlier();
      loadEarlier();
      return;
    }
    if (hasMore && onLoadMore && !loadingMore) {
      captureBeforeLoadEarlier();
      void onLoadMore();
    }
  }, [
    hasEarlier,
    hasMore,
    onLoadMore,
    loadingMore,
    captureBeforeLoadEarlier,
    loadEarlier,
  ]);

  const scroll = useScrollFollow({
    containerRef,
    enabled: autoScroll,
    contentKey: filtered,
    resetKey,
    hasContent: filtered.length > 0,
    onScrollAway: pinStart,
    onReturnToBottom: releaseStart,
  });

  const formattedDetailsRef = useRef(formattedDetails);
  formattedDetailsRef.current = formattedDetails;
  const loadingDetailIdsRef = useRef(loadingDetailIds);
  loadingDetailIdsRef.current = loadingDetailIds;

  const toggleExpand = useCallback(
    (entry: NormalizedLogEntry) => {
      const id = entry.id;
      setExpandedIds((prev) => {
        const nextExpanded = !prev[id];
        if (!nextExpanded) {
          return { ...prev, [id]: false };
        }
        return { ...prev, [id]: true };
      });

      // Lazily compute or fetch detail on first expand
      if (formattedDetailsRef.current[id] !== undefined) return;
      if (loadingDetailIdsRef.current[id]) return;

      if (
        entry.source === "persisted" &&
        entry.contentTruncated &&
        entry.messageId &&
        onLoadFullMessage
      ) {
        const targetSessionId = lastSessionIdRef.current;
        const messageId = entry.messageId;
        const rawRole = entry.rawRole ?? "tool";
        const fallbackContent = entry.rawContent ?? "";
        setLoadingDetailIds((prev) => ({ ...prev, [id]: true }));
        void onLoadFullMessage(messageId)
          .then((fullContent) => {
            if (lastSessionIdRef.current !== targetSessionId) return;
            const text = formatPersistedDetailLazy(
              rawRole,
              fullContent ?? fallbackContent,
            );
            setFormattedDetails((prev) => ({ ...prev, [id]: text }));
          })
          .catch(() => {
            if (lastSessionIdRef.current !== targetSessionId) return;
            const text = formatPersistedDetailLazy(rawRole, fallbackContent);
            setFormattedDetails((prev) => ({ ...prev, [id]: text }));
          })
          .finally(() => {
            if (lastSessionIdRef.current !== targetSessionId) return;
            setLoadingDetailIds((prev) => {
              if (!prev[id]) return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
          });
        return;
      }

      const formatted =
        entry.source === "persisted"
          ? formatPersistedDetailLazy(
              entry.rawRole ?? "",
              entry.rawContent ?? "",
            )
          : (formatTraceDetailLazy(entry.rawTracePayload) ?? "");
      setFormattedDetails((prev) => ({ ...prev, [id]: formatted }));
    },
    [onLoadFullMessage],
  );

  const badgeCount =
    filter === "all" && totalPersistedCount !== null
      ? Math.max(filtered.length, totalPersistedCount + liveEntries.length)
      : filtered.length;

  const showLoadEarlier = hasEarlier || (hasMore && Boolean(onLoadMore));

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
          <span
            data-testid="captain-internal-log-count"
            className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground tabular-nums"
          >
            {badgeCount}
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

      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={containerRef}
          data-testid="captain-internal-log-scroll"
          onScroll={scroll.handleScroll}
          className="flex-1 overflow-y-auto p-3 space-y-2"
        >
          {filtered.length === 0 ? (
            <div className="text-center py-8 px-4 space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                {loading ? "Loading internal log…" : t("internalLog.emptyTitle")}
              </p>
              {!loading && (
                <p className="text-[11px] text-muted-foreground/80">
                  {t("internalLog.emptyDescription")}
                </p>
              )}
            </div>
          ) : (
            <>
              {showLoadEarlier && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    data-testid="captain-internal-log-load-earlier"
                    onClick={handleLoadEarlier}
                    disabled={loadingMore}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-border bg-muted/40 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {loadingMore && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    {hasEarlier
                      ? `Load earlier (${hiddenCount}${hasMore ? "+" : ""} hidden)`
                      : loadingMore
                        ? "Loading older entries…"
                        : "Load older history"}
                  </button>
                </div>
              )}
              {visibleItems.map((entry) => (
                <CaptainInternalLogRow
                  key={entry.id}
                  entry={entry}
                  isExpanded={Boolean(expandedIds[entry.id])}
                  detailText={formattedDetails[entry.id] ?? null}
                  isLoadingDetail={Boolean(loadingDetailIds[entry.id])}
                  onToggle={toggleExpand}
                />
              ))}
            </>
          )}
        </div>
        <JumpToLatestButton
          show={scroll.showJumpToLatest && filtered.length > 0}
          hasUnreadBelow={scroll.hasUnreadBelow}
          onClick={scroll.jumpToLatest}
        />
      </div>
    </div>
  );
}
