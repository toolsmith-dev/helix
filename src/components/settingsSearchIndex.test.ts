import { describe, expect, it } from "vitest";
import {
  compareSettingsTabLabels,
  getMatchingSettingsTabs,
  getSettingsCategoryLabel,
  groupSettingsSearchMatches,
  searchSettings,
  SETTINGS_CATEGORIES,
  SETTINGS_SEARCH_ITEMS,
  sortSettingsTabs,
} from "./settingsSearchIndex";
import type { SettingsTab } from "./SettingsModal";

const EXPECTED_ALPHABETICAL_LABELS = [
  "About",
  "ACP Agents",
  "Appearance",
  "Automations",
  "Browser",
  "Chat",
  "Connectors",
  "Macros",
  "Memory",
  "Secrets",
  "Shortcuts",
  "Skills",
  "Source Control",
  "Storage",
  "Voice",
  "Worker Nodes",
  "Worktrees",
] as const;

const EXPECTED_ALPHABETICAL_IDS: readonly SettingsTab[] = [
  "about",
  "agents",
  "appearance",
  "automations",
  "browser",
  "chat",
  "connectors",
  "macros",
  "memory",
  "secrets",
  "shortcuts",
  "skills",
  "source_control",
  "storage",
  "voice",
  "worker_nodes",
  "worktrees",
];

describe("settingsSearchIndex", () => {
  describe("alphabetical tab sorting", () => {
    it("sorts labels case-insensitively with localeCompare (About before ACP Agents)", () => {
      expect(compareSettingsTabLabels("About", "ACP Agents")).toBeLessThan(0);
      expect(compareSettingsTabLabels("ACP Agents", "Appearance")).toBeLessThan(0);
      expect(compareSettingsTabLabels("Worktrees", "Worker Nodes")).toBeGreaterThan(0);
    });

    it("sortSettingsTabs returns a new A -> Z sorted array without mutating input", () => {
      const input = [
        { id: "worktrees", label: "Worktrees" },
        { id: "chat", label: "Chat" },
        { id: "agents", label: "ACP Agents" },
        { id: "about", label: "About" },
        { id: "appearance", label: "Appearance" },
      ];
      const snapshot = input.map((t) => t.id);

      const sorted = sortSettingsTabs(input);

      expect(sorted.map((t) => t.label)).toEqual([
        "About",
        "ACP Agents",
        "Appearance",
        "Chat",
        "Worktrees",
      ]);
      // Input array is untouched
      expect(input.map((t) => t.id)).toEqual(snapshot);
    });

    it("exports all 17 Settings categories strictly sorted alphabetically", () => {
      expect(SETTINGS_CATEGORIES.map((c) => c.label)).toEqual(
        EXPECTED_ALPHABETICAL_LABELS,
      );
      expect(SETTINGS_CATEGORIES.map((c) => c.id)).toEqual(
        EXPECTED_ALPHABETICAL_IDS,
      );
    });
  });

  describe("catalog integrity", () => {
    it("has unique IDs, valid category labels, and at least one individual setting per category", () => {
      const seenIds = new Set<string>();
      for (const item of SETTINGS_SEARCH_ITEMS) {
        expect(seenIds.has(item.id)).toBe(false);
        seenIds.add(item.id);
        expect(item.label.trim().length).toBeGreaterThan(0);
        expect(item.description.trim().length).toBeGreaterThan(0);
        expect(item.keywords.length).toBeGreaterThan(0);
        expect(item.categoryLabel).toBe(getSettingsCategoryLabel(item.tab));
        if (item.kind === "setting") {
          expect(item.anchorId).toBeTruthy();
        }
      }

      for (const tab of EXPECTED_ALPHABETICAL_IDS) {
        const hasCategory = SETTINGS_SEARCH_ITEMS.some(
          (i) => i.tab === tab && i.kind === "category",
        );
        const hasSetting = SETTINGS_SEARCH_ITEMS.some(
          (i) => i.tab === tab && i.kind === "setting",
        );
        expect(hasCategory, `missing category entry for ${tab}`).toBe(true);
        expect(hasSetting, `missing individual setting entry for ${tab}`).toBe(
          true,
        );
      }
    });
  });

  describe("searchSettings", () => {
    it("returns empty array for empty or whitespace queries", () => {
      expect(searchSettings("")).toEqual([]);
      expect(searchSettings("   \t\n  ")).toEqual([]);
    });

    it("returns empty array when no settings match", () => {
      expect(searchSettings("zzzz-nonexistent-setting-xyz")).toEqual([]);
    });

    it.each([
      ["workspace mode", "chat", "setting-workspace-mode"],
      ["thinking", "chat", "setting-show-thinking"],
      ["diff", "chat", "setting-show-file-diffs"],
      ["worktree", "worktrees", "setting-worktree-checkpoints-enabled"],
      ["voice", "voice", "helix-voice-mic-select"],
      ["theme", "appearance", "setting-appearance-theme-preset"],
      ["mcp", "browser", "setting-browser-enabled"],
      ["shortcut", "shortcuts", "setting-shortcuts-workspace"],
      ["scroll", "chat", "setting-auto-scroll"],
    ] as const)(
      "matches query %j to tab %j and anchor %j",
      (query, expectedTab, expectedAnchor) => {
        const results = searchSettings(query, { isDesktopApp: true });
        expect(results.length).toBeGreaterThan(0);
        expect(results.some((r) => r.item.tab === expectedTab)).toBe(true);
        expect(results.some((r) => r.item.anchorId === expectedAnchor)).toBe(
          true,
        );
      },
    );

    it("supports case-insensitive and multi-token queries", () => {
      const results = searchSettings("  SOUND   VOLUME ");
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].item.id).toBe("chat:sound-alert-preset");
      expect(results[0].item.tab).toBe("chat");

      const browserHeadless = searchSettings("browser headless");
      expect(
        browserHeadless.some((m) => m.item.anchorId === "setting-browser-headless"),
      ).toBe(true);
    });

    it("filters out desktopOnly items when isDesktopApp is false", () => {
      const desktopVoice = searchSettings("voice", { isDesktopApp: true });
      expect(desktopVoice.some((m) => m.item.tab === "voice")).toBe(true);

      const webVoice = searchSettings("voice", { isDesktopApp: false });
      expect(webVoice.some((m) => m.item.tab === "voice")).toBe(false);
      expect(webVoice.every((m) => !m.item.desktopOnly)).toBe(true);

      const webAutostart = searchSettings("autostart", { isDesktopApp: false });
      expect(webAutostart).toEqual([]);
    });

    it("respects includeCategories and limit options", () => {
      const settingsOnly = searchSettings("appearance", {
        includeCategories: false,
      });
      expect(settingsOnly.length).toBeGreaterThan(0);
      expect(settingsOnly.every((m) => m.item.kind === "setting")).toBe(true);

      const limited = searchSettings("git", { limit: 3 });
      expect(limited.length).toBeLessThanOrEqual(3);
    });

    it("ranks direct label matches ahead of description-only matches", () => {
      const results = searchSettings("Auto-scroll chat");
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].item.id).toBe("chat:auto-scroll");
      expect(results[0].matchedFields).toContain("label");
    });
  });

  describe("groupSettingsSearchMatches", () => {
    it("groups matches by tab and sorts groups alphabetically by category label", () => {
      const matches = searchSettings("mcp", { isDesktopApp: true });
      const groups = groupSettingsSearchMatches(matches);
      expect(groups.length).toBeGreaterThan(1);

      const labels = groups.map((g) => g.categoryLabel);
      const sortedLabels = [...labels].sort(compareSettingsTabLabels);
      expect(labels).toEqual(sortedLabels);
    });
  });

  describe("getMatchingSettingsTabs", () => {
    it("returns all visible tabs in alphabetical order when query is empty", () => {
      expect(getMatchingSettingsTabs("", { isDesktopApp: true })).toEqual(
        EXPECTED_ALPHABETICAL_IDS,
      );
      expect(getMatchingSettingsTabs("   ", { isDesktopApp: false })).toEqual(
        EXPECTED_ALPHABETICAL_IDS.filter((id) => id !== "voice"),
      );
    });

    it("returns only matching tabs in alphabetical order for a query", () => {
      const tabs = getMatchingSettingsTabs("worktree", { isDesktopApp: true });
      expect(tabs).toEqual(["chat", "worktrees"]);
    });
  });
});
