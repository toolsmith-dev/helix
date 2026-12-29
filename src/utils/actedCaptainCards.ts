export const CAPTAIN_ACTED_CARDS_STORAGE_PREFIX =
  "helix_captain_acted_cards_v1:";
export const CAPTAIN_ACTED_CARDS_EVENT = "helix-captain-acted-cards-changed";

const MAX_PERSISTED_ACTED_CAPTAIN_CARDS = 500;

export interface ActedCaptainCardEntry {
  actedAt: number;
  selectedLabel?: string;
}

export type ActedCaptainCardsMap = Record<string, ActedCaptainCardEntry>;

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
        const actedAt =
          typeof v.actedAt === "number" && Number.isFinite(v.actedAt)
            ? v.actedAt
            : 0;
        const selectedLabel =
          typeof v.selectedLabel === "string" && v.selectedLabel.trim()
            ? v.selectedLabel.trim()
            : undefined;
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

export function markActedCaptainCard(
  sessionId: string,
  messageId: string,
  selectedLabel?: string,
): ActedCaptainCardsMap {
  if (!sessionId || !messageId) return {};
  const current = loadActedCaptainCards(sessionId);
  const trimmedLabel = selectedLabel?.trim() || undefined;
  const existing = current[messageId];
  if (
    existing &&
    (!trimmedLabel || existing.selectedLabel === trimmedLabel)
  ) {
    return current;
  }
  const resolvedLabel = trimmedLabel ?? existing?.selectedLabel;
  const next: ActedCaptainCardsMap = {
    ...current,
    [messageId]: {
      actedAt: Date.now(),
      ...(resolvedLabel ? { selectedLabel: resolvedLabel } : {}),
    },
  };
  saveActedCaptainCards(sessionId, next);
  return next;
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
