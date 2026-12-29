import { markCaptainCardActed as markCaptainCardActedApi } from "../api";
import type { ActedCaptainCardRecord } from "../types";

export const CAPTAIN_ACTED_CARDS_STORAGE_PREFIX =
  "helix_captain_acted_cards_v1:";
export const CAPTAIN_ACTED_CARDS_EVENT = "helix-captain-acted-cards-changed";

const MAX_PERSISTED_ACTED_CAPTAIN_CARDS = 500;

export interface ActedCaptainCardEntry {
  actedAt: number;
  selectedLabel?: string;
}

export type ActedCaptainCardsMap = Record<string, ActedCaptainCardEntry>;

function normalizeLabel(label?: string | null): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeActedAt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function loadActedCaptainCards(sessionId: string): ActedCaptainCardsMap {
  if (!sessionId || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(
      `${CAPTAIN_ACTED_CARDS_STORAGE_PREFIX}${sessionId}`,
    );
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const result: ActedCaptainCardsMap = {};
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === "string" && id.length > 0) {
          result[id] = { actedAt: 0 };
        }
      }
      return result;
    }
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        if (!id || !value || typeof value !== "object") continue;
        const v = value as Record<string, unknown>;
        const actedAt = normalizeActedAt(v.actedAt);
        const selectedLabel = normalizeLabel(
          typeof v.selectedLabel === "string" ? v.selectedLabel : undefined,
        );
        result[id] = {
          actedAt,
          ...(selectedLabel ? { selectedLabel } : {}),
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveActedCaptainCards(
  sessionId: string,
  cards: ActedCaptainCardsMap,
): void {
  if (!sessionId || typeof window === "undefined") return;
  try {
    const entries = Object.entries(cards);
    const trimmedEntries =
      entries.length > MAX_PERSISTED_ACTED_CAPTAIN_CARDS
        ? entries
            .sort((a, b) => a[1].actedAt - b[1].actedAt)
            .slice(entries.length - MAX_PERSISTED_ACTED_CAPTAIN_CARDS)
        : entries;
    window.localStorage.setItem(
      `${CAPTAIN_ACTED_CARDS_STORAGE_PREFIX}${sessionId}`,
      JSON.stringify(Object.fromEntries(trimmedEntries)),
    );
    window.dispatchEvent(
      new CustomEvent(CAPTAIN_ACTED_CARDS_EVENT, {
        detail: { sessionId },
      }),
    );
  } catch {
    // Ignore storage quota or restricted-environment errors
  }
}

/**
 * Hydrate/merge authoritative backend SQLite acted-card records for a single
 * session into the optimistic localStorage cache, dispatching a change event
 * only when entries are added or updated.
 */
export function mergeActedCaptainCards(
  sessionId: string,
  records: readonly ActedCaptainCardRecord[],
): ActedCaptainCardsMap {
  if (!sessionId) return {};
  const current = loadActedCaptainCards(sessionId);
  if (!Array.isArray(records) || records.length === 0) {
    return current;
  }
  let changed = false;
  const next: ActedCaptainCardsMap = { ...current };
  for (const rec of records) {
    if (!rec || rec.sessionId !== sessionId || !rec.messageId) continue;
    const messageId = rec.messageId.trim();
    if (!messageId) continue;
    const incomingAt = normalizeActedAt(rec.actedAt);
    const incomingLabel = normalizeLabel(rec.selectedLabel);
    const existing = next[messageId];
    const resolvedAt = existing
      ? Math.max(existing.actedAt, incomingAt)
      : incomingAt;
    const resolvedLabel = incomingLabel ?? existing?.selectedLabel;
    if (
      !existing ||
      existing.actedAt !== resolvedAt ||
      existing.selectedLabel !== resolvedLabel
    ) {
      next[messageId] = {
        actedAt: resolvedAt,
        ...(resolvedLabel ? { selectedLabel: resolvedLabel } : {}),
      };
      changed = true;
    }
  }
  if (changed) {
    saveActedCaptainCards(sessionId, next);
  }
  return next;
}

/**
 * Hydrate/merge authoritative backend acted-card records spanning multiple
 * sessions (e.g. during global Inbox hydration on a fresh mobile device).
 */
export function mergeActedCaptainCardsBySession(
  records: readonly ActedCaptainCardRecord[],
): void {
  if (!Array.isArray(records) || records.length === 0) return;
  const grouped = new Map<string, ActedCaptainCardRecord[]>();
  for (const rec of records) {
    if (!rec?.sessionId || !rec?.messageId) continue;
    const list = grouped.get(rec.sessionId);
    if (list) {
      list.push(rec);
    } else {
      grouped.set(rec.sessionId, [rec]);
    }
  }
  for (const [sid, list] of grouped) {
    mergeActedCaptainCards(sid, list);
  }
}

/**
 * Apply a single acted-card record (from backend RPC response or real-time
 * `captain-card-acted` WebSocket/Tauri event) into the optimistic cache.
 */
export function applyActedCaptainCardRecord(
  record: ActedCaptainCardRecord,
): ActedCaptainCardsMap {
  if (!record?.sessionId || !record?.messageId) return {};
  return mergeActedCaptainCards(record.sessionId, [record]);
}

/**
 * Remove a cached acted-card entry (e.g. when a dismissed notification action
 * item is restored on the backend and emits `notification:updated`).
 */
export function removeActedCaptainCard(
  sessionId: string,
  messageId: string,
): ActedCaptainCardsMap {
  if (!sessionId || !messageId) return {};
  const current = loadActedCaptainCards(sessionId);
  if (!(messageId in current)) return current;
  const next: ActedCaptainCardsMap = { ...current };
  delete next[messageId];
  saveActedCaptainCards(sessionId, next);
  return next;
}

/**
 * Optimistically mark a Captain card acted in localStorage cache AND persist
 * to SQLite via `mark_captain_card_acted` so all connected Desktop, Web, and
 * Mobile clients stay synchronized.
 */
export function markActedCaptainCard(
  sessionId: string,
  messageId: string,
  selectedLabel?: string,
): ActedCaptainCardsMap {
  if (!sessionId || !messageId) return {};
  const current = loadActedCaptainCards(sessionId);
  const trimmedLabel = normalizeLabel(selectedLabel);
  const existing = current[messageId];
  const resolvedLabel = trimmedLabel ?? existing?.selectedLabel;
  let result = current;
  if (
    !existing ||
    (trimmedLabel && existing.selectedLabel !== trimmedLabel)
  ) {
    const next: ActedCaptainCardsMap = {
      ...current,
      [messageId]: {
        actedAt: Date.now(),
        ...(resolvedLabel ? { selectedLabel: resolvedLabel } : {}),
      },
    };
    saveActedCaptainCards(sessionId, next);
    result = next;
  }

  let rpcPromise: Promise<ActedCaptainCardRecord> | null = null;
  try {
    if (typeof markCaptainCardActedApi === "function") {
      rpcPromise = Promise.resolve(
        markCaptainCardActedApi(sessionId, messageId, resolvedLabel),
      );
    }
  } catch {
    // Graceful fallback when tests partially mock ../api without markCaptainCardActed
  }
  if (rpcPromise) {
    void rpcPromise
      .then((persisted) => {
        if (persisted && persisted.sessionId && persisted.messageId) {
          applyActedCaptainCardRecord(persisted);
        }
      })
      .catch(() => {
        // Keep optimistic localStorage cache entry when offline or in unit tests
      });
  }

  return result;
}

export function subscribeActedCaptainCards(
  sessionId: string | null | undefined,
  onChange: (cards: ActedCaptainCardsMap) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
    if (sessionId && detail?.sessionId && detail.sessionId !== sessionId) {
      return;
    }
    if (sessionId) {
      onChange(loadActedCaptainCards(sessionId));
    } else {
      onChange({});
    }
  };
  const handleStorage = (event: StorageEvent) => {
    if (!event.key?.startsWith(CAPTAIN_ACTED_CARDS_STORAGE_PREFIX)) return;
    if (sessionId) {
      if (event.key !== `${CAPTAIN_ACTED_CARDS_STORAGE_PREFIX}${sessionId}`) {
        return;
      }
      onChange(loadActedCaptainCards(sessionId));
    } else {
      onChange({});
    }
  };
  window.addEventListener(CAPTAIN_ACTED_CARDS_EVENT, handleCustom);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(CAPTAIN_ACTED_CARDS_EVENT, handleCustom);
    window.removeEventListener("storage", handleStorage);
  };
}
