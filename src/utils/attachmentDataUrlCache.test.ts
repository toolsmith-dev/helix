import { describe, expect, it } from "vitest";
import {
  MAX_ATTACHMENT_DATA_URL_CACHE_BYTES,
  MAX_ATTACHMENT_DATA_URL_CACHE_ENTRIES,
  attachmentDataUrlCache,
  createAttachmentDataUrlCache,
} from "./attachmentDataUrlCache";

describe("attachmentDataUrlCache", () => {
  it("uses a 32 MB byte budget and 64-entry cap by default", () => {
    expect(MAX_ATTACHMENT_DATA_URL_CACHE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_ATTACHMENT_DATA_URL_CACHE_ENTRIES).toBe(64);
    expect(attachmentDataUrlCache.maxBytes).toBe(32 * 1024 * 1024);
    expect(attachmentDataUrlCache.maxEntries).toBe(64);
  });

  it("evicts least-recently-used entries by byte budget even when entry count is below maxEntries", () => {
    const cache = createAttachmentDataUrlCache({
      maxEntries: 64,
      maxBytes: 1000,
    });

    const a = "a".repeat(400);
    const b = "b".repeat(400);
    const c = "c".repeat(400);

    expect(cache.set("k1", a)).toBe(true);
    expect(cache.set("k2", b)).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBe(800);

    // Touch k1 so k2 becomes the least-recently-used entry
    expect(cache.get("k1")).toBe(a);

    // Inserting k3 (400 bytes) exceeds 1000 bytes -> evicts k2, keeps k1 & k3
    expect(cache.set("k3", c)).toBe(true);
    expect(cache.has("k2")).toBe(false);
    expect(cache.get("k1")).toBe(a);
    expect(cache.get("k3")).toBe(c);
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBe(800);
  });

  it("evicts multiple old entries when inserting a larger entry", () => {
    const cache = createAttachmentDataUrlCache({
      maxEntries: 64,
      maxBytes: 1000,
    });

    cache.set("k1", "1".repeat(250));
    cache.set("k2", "2".repeat(250));
    cache.set("k3", "3".repeat(250));
    expect(cache.totalBytes).toBe(750);

    // 700 bytes requires evicting k1 and k2 so 250 + 700 <= 1000
    expect(cache.set("big", "X".repeat(700))).toBe(true);
    expect(cache.has("k1")).toBe(false);
    expect(cache.has("k2")).toBe(false);
    expect(cache.has("k3")).toBe(true);
    expect(cache.has("big")).toBe(true);
    expect(cache.totalBytes).toBe(950);
  });

  it("rejects single entries larger than maxBytes without corrupting byte accounting", () => {
    const cache = createAttachmentDataUrlCache({
      maxEntries: 64,
      maxBytes: 500,
    });

    cache.set("k1", "a".repeat(200));
    expect(cache.set("huge", "z".repeat(501))).toBe(false);
    expect(cache.has("huge")).toBe(false);
    expect(cache.has("k1")).toBe(true);
    expect(cache.totalBytes).toBe(200);

    // Updating an existing key with an oversized value removes the stale entry
    expect(cache.set("k1", "z".repeat(600))).toBe(false);
    expect(cache.has("k1")).toBe(false);
    expect(cache.totalBytes).toBe(0);
  });

  it("enforces maxEntries cap for small entries and keeps totalBytes accurate on update/delete/clear", () => {
    const cache = createAttachmentDataUrlCache({
      maxEntries: 3,
      maxBytes: 10_000,
    });

    cache.set("k1", "111");
    cache.set("k2", "2222");
    cache.set("k3", "33333");
    expect(cache.size).toBe(3);
    expect(cache.totalBytes).toBe(12);

    // Updating k2 changes byte size without evicting
    cache.set("k2", "22");
    expect(cache.size).toBe(3);
    expect(cache.totalBytes).toBe(10);

    // Inserting k4 evicts oldest (k1)
    cache.set("k4", "4444");
    expect(cache.has("k1")).toBe(false);
    expect(cache.size).toBe(3);
    expect(cache.totalBytes).toBe(11);

    // Delete & clear
    expect(cache.delete("k2")).toBe(true);
    expect(cache.totalBytes).toBe(9);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });
});
