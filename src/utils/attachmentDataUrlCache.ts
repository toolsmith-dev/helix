export const MAX_ATTACHMENT_DATA_URL_CACHE_ENTRIES = 64;
export const MAX_ATTACHMENT_DATA_URL_CACHE_BYTES = 32 * 1024 * 1024;

export interface AttachmentDataUrlCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

export interface AttachmentDataUrlCache {
  get(key: string): string | undefined;
  set(key: string, value: string): boolean;
  has(key: string): boolean;
  delete(key: string): boolean;
  deleteByPrefix(prefix: string): number;
  clear(): void;
  readonly size: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export function createAttachmentDataUrlCache(
  options?: AttachmentDataUrlCacheOptions,
): AttachmentDataUrlCache {
  const maxEntries = Math.max(
    1,
    options?.maxEntries ?? MAX_ATTACHMENT_DATA_URL_CACHE_ENTRIES,
  );
  const maxBytes = Math.max(
    1,
    options?.maxBytes ?? MAX_ATTACHMENT_DATA_URL_CACHE_BYTES,
  );
  const entries = new Map<string, { value: string; bytes: number }>();
  let totalBytes = 0;

  const removeEntry = (key: string): boolean => {
    const existing = entries.get(key);
    if (!existing) return false;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    return true;
  };

  return {
    get(key: string): string | undefined {
      const existing = entries.get(key);
      if (!existing) return undefined;
      // Refresh LRU recency
      entries.delete(key);
      entries.set(key, existing);
      return existing.value;
    },

    set(key: string, value: string): boolean {
      const entryBytes = value.length;
      if (entries.has(key)) {
        removeEntry(key);
      }
      if (entryBytes > maxBytes) {
        return false;
      }
      while (
        entries.size > 0 &&
        (totalBytes + entryBytes > maxBytes || entries.size >= maxEntries)
      ) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        removeEntry(oldestKey);
      }
      entries.set(key, { value, bytes: entryBytes });
      totalBytes += entryBytes;
      return true;
    },

    has(key: string): boolean {
      return entries.has(key);
    },

    delete(key: string): boolean {
      return removeEntry(key);
    },

    deleteByPrefix(prefix: string): number {
      if (!prefix) return 0;
      let removed = 0;
      for (const key of Array.from(entries.keys())) {
        if (key.startsWith(prefix)) {
          if (removeEntry(key)) removed += 1;
        }
      }
      return removed;
    },

    clear(): void {
      entries.clear();
      totalBytes = 0;
    },

    get size(): number {
      return entries.size;
    },

    get totalBytes(): number {
      return totalBytes;
    },

    get maxEntries(): number {
      return maxEntries;
    },

    get maxBytes(): number {
      return maxBytes;
    },
  };
}

export const attachmentDataUrlCache = createAttachmentDataUrlCache();
