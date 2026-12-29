import { afterEach, describe, expect, it } from "vitest";
import {
  clearInlineImageCache,
  evictInlineImageCacheForSession,
  inlineImageDataUrlCache,
  MAX_INLINE_IMAGE_CACHE_ENTRIES,
} from "../components/MarkdownMessage";
import {
  clearAllSessionScrollStates,
  getSessionScrollState,
  getSessionScrollStateCount,
  MAX_SESSION_SCROLL_STATES,
  setSessionScrollState,
} from "./sessionScrollState";
import {
  clearAllSessionSidePanelStates,
  getSessionSidePanelState,
  getSessionSidePanelStateCount,
  MAX_SESSION_SIDE_PANEL_STATES,
  setSessionSidePanelState,
} from "./sessionSidePanelState";
import {
  clearAllSessionTeamworkCanvasTabs,
  getSessionTeamworkCanvasTab,
  getSessionTeamworkCanvasTabCount,
  MAX_SESSION_TEAMWORK_CANVAS_TABS,
  setSessionTeamworkCanvasTab,
} from "./sessionTeamworkViewState";

describe("session cleanup & bounded renderer caches", () => {
  afterEach(() => {
    clearInlineImageCache();
    clearAllSessionScrollStates();
    clearAllSessionSidePanelStates();
    clearAllSessionTeamworkCanvasTabs();
  });

  it("bounds inlineImageDataUrlCache and evicts entries per session", () => {
    inlineImageDataUrlCache.set("sess-a::img1.png", "data:image/png;base64,AAA");
    inlineImageDataUrlCache.set("sess-a::img2.png", "data:image/png;base64,BBB");
    inlineImageDataUrlCache.set("sess-b::img1.png", "data:image/png;base64,CCC");

    const removed = evictInlineImageCacheForSession("sess-a");
    expect(removed).toBe(2);
    expect(inlineImageDataUrlCache.has("sess-a::img1.png")).toBe(false);
    expect(inlineImageDataUrlCache.has("sess-a::img2.png")).toBe(false);
    expect(inlineImageDataUrlCache.get("sess-b::img1.png")).toBe(
      "data:image/png;base64,CCC",
    );

    // Inserting beyond MAX_INLINE_IMAGE_CACHE_ENTRIES evicts oldest entries
    for (let i = 0; i < MAX_INLINE_IMAGE_CACHE_ENTRIES + 15; i++) {
      inlineImageDataUrlCache.set(
        `sess-c::img-${i}.png`,
        `data:image/png;base64,${i}`,
      );
    }
    expect(inlineImageDataUrlCache.size).toBeLessThanOrEqual(
      MAX_INLINE_IMAGE_CACHE_ENTRIES,
    );
  });

  it("caps sessionScrollState with LRU eviction", () => {
    for (let i = 0; i < MAX_SESSION_SCROLL_STATES + 20; i++) {
      setSessionScrollState(`s-${i}`, {
        scrollTop: i * 10,
        isNearBottom: false,
        visibleMessageCount: 80,
      });
    }
    expect(getSessionScrollStateCount()).toBe(MAX_SESSION_SCROLL_STATES);
    expect(getSessionScrollState("s-0")).toBeUndefined();
    expect(
      getSessionScrollState(`s-${MAX_SESSION_SCROLL_STATES + 19}`)?.scrollTop,
    ).toBe((MAX_SESSION_SCROLL_STATES + 19) * 10);
  });

  it("caps sessionSidePanelState with LRU eviction", () => {
    for (let i = 0; i < MAX_SESSION_SIDE_PANEL_STATES + 15; i++) {
      setSessionSidePanelState(`s-${i}`, {
        showSidePanel: true,
        openSidePanelTabs: ["console"],
        sidePanelTab: "console",
      });
    }
    expect(getSessionSidePanelStateCount()).toBe(MAX_SESSION_SIDE_PANEL_STATES);
    expect(getSessionSidePanelState("s-0")).toBeUndefined();
    expect(
      getSessionSidePanelState(`s-${MAX_SESSION_SIDE_PANEL_STATES + 14}`)
        ?.sidePanelTab,
    ).toBe("console");
  });

  it("caps sessionTeamworkViewState with LRU eviction", () => {
    for (let i = 0; i < MAX_SESSION_TEAMWORK_CANVAS_TABS + 10; i++) {
      setSessionTeamworkCanvasTab(`s-${i}`, "dag");
    }
    expect(getSessionTeamworkCanvasTabCount()).toBe(
      MAX_SESSION_TEAMWORK_CANVAS_TABS,
    );
    expect(getSessionTeamworkCanvasTab("s-0")).toBeUndefined();
    expect(
      getSessionTeamworkCanvasTab(`s-${MAX_SESSION_TEAMWORK_CANVAS_TABS + 9}`),
    ).toBe("dag");
  });
});
