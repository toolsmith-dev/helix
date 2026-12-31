import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  DEFAULT_WORKSPACE_SHORTCUTS,
  PINNED_SESSIONS_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  SOUND_ALERT_PRESETS,
  formatKeyboardEventAsShortcut,
  hasStoredPinnedSessions,
  hasStoredSettings,
  loadPinnedSessions,
  loadPersistedWorkspace,
  loadSettings,
  matchesShortcut,
  normalizeShortcut,
  sanitizePinnedSessionIds,
  sanitizeSettings,
  savePersistedWorkspace,
  savePinnedSessionsToStorage,
  saveSettings,
} from "./settings";

describe("settings persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("defaults contextTransferDefault to 'ask'", () => {
    expect(DEFAULT_SETTINGS.contextTransferDefault).toBe("ask");
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("defaults voice preload off, sanitizes non-booleans, and round-trips persistence", () => {
    expect(DEFAULT_SETTINGS.voicePrewarmModel).toBe(false);
    expect(loadSettings().voicePrewarmModel).toBe(false);

    saveSettings({ ...DEFAULT_SETTINGS, voicePrewarmModel: true });
    expect(loadSettings().voicePrewarmModel).toBe(true);

    saveSettings({ ...DEFAULT_SETTINGS, voicePrewarmModel: false });
    expect(loadSettings().voicePrewarmModel).toBe(false);

    expect(sanitizeSettings({ voicePrewarmModel: true }).voicePrewarmModel).toBe(
      true,
    );
    expect(
      sanitizeSettings({ voicePrewarmModel: "yes" }).voicePrewarmModel,
    ).toBe(false);
  });

  it("persists and restores valid contextTransferDefault values", () => {
    for (const mode of ["ask", "compacted", "recent", "full", "fresh"] as const) {
      saveSettings({ ...DEFAULT_SETTINGS, contextTransferDefault: mode });
      expect(loadSettings().contextTransferDefault).toBe(mode);
    }
  });

  it("falls back to 'ask' when stored contextTransferDefault is invalid", () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ contextTransferDefault: "bogus_mode" }),
    );
    expect(loadSettings().contextTransferDefault).toBe("ask");
  });

  it("provides expected defaults for sound alert and desktop notification settings", () => {
    expect(DEFAULT_SETTINGS.soundAlertsEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.soundAlertOnFinish).toBe(true);
    expect(DEFAULT_SETTINGS.soundAlertOnError).toBe(true);
    expect(DEFAULT_SETTINGS.soundAlertOnPermission).toBe(true);
    expect(DEFAULT_SETTINGS.soundAlertOnlyWhenUnfocused).toBe(true);
    expect(DEFAULT_SETTINGS.soundAlertPreset).toBe("crisp-ping");
    expect(DEFAULT_SETTINGS.soundAlertVolume).toBe(0.5);
    expect(DEFAULT_SETTINGS.desktopNotificationsEnabled).toBe(false);
  });

  it("persists and restores sound alert and desktop notification settings", () => {
    for (const preset of SOUND_ALERT_PRESETS) {
      const next = {
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: false,
        soundAlertOnFinish: false,
        soundAlertOnError: false,
        soundAlertOnPermission: false,
        soundAlertOnlyWhenUnfocused: false,
        soundAlertPreset: preset,
        soundAlertVolume: 0.75,
        desktopNotificationsEnabled: true,
      };
      saveSettings(next);
      expect(loadSettings()).toEqual(next);
    }
  });

  it("falls back to defaults when stored alert boolean or preset values are invalid", () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        soundAlertsEnabled: "yes",
        soundAlertOnFinish: 1,
        soundAlertOnError: null,
        soundAlertOnPermission: {},
        soundAlertOnlyWhenUnfocused: [],
        soundAlertPreset: "airhorn",
        desktopNotificationsEnabled: "true",
      }),
    );
    const loaded = loadSettings();
    expect(loaded.soundAlertsEnabled).toBe(true);
    expect(loaded.soundAlertOnFinish).toBe(true);
    expect(loaded.soundAlertOnError).toBe(true);
    expect(loaded.soundAlertOnPermission).toBe(true);
    expect(loaded.soundAlertOnlyWhenUnfocused).toBe(true);
    expect(loaded.soundAlertPreset).toBe("crisp-ping");
    expect(loaded.desktopNotificationsEnabled).toBe(false);
  });

  it("clamps soundAlertVolume to [0, 1] and falls back for non-finite or non-numeric values", () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ soundAlertVolume: -0.4 }),
    );
    expect(loadSettings().soundAlertVolume).toBe(0);

    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ soundAlertVolume: 2.7 }),
    );
    expect(loadSettings().soundAlertVolume).toBe(1);

    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ soundAlertVolume: 0 }),
    );
    expect(loadSettings().soundAlertVolume).toBe(0);

    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ soundAlertVolume: 1 }),
    );
    expect(loadSettings().soundAlertVolume).toBe(1);

    for (const invalid of ["0.5", null, true, {}]) {
      window.localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({ soundAlertVolume: invalid }),
      );
      expect(loadSettings().soundAlertVolume).toBe(0.5);
    }
  });

  it("defaults defaultUseWorktree to false and persists round-trip values", () => {
    expect(DEFAULT_SETTINGS.defaultUseWorktree).toBe(false);
    expect(loadSettings().defaultUseWorktree).toBe(false);

    saveSettings({ ...DEFAULT_SETTINGS, defaultUseWorktree: true });
    expect(loadSettings().defaultUseWorktree).toBe(true);

    saveSettings({ ...DEFAULT_SETTINGS, defaultUseWorktree: false });
    expect(loadSettings().defaultUseWorktree).toBe(false);
  });

  it("falls back to false when stored defaultUseWorktree is missing or non-boolean", () => {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({}));
    expect(loadSettings().defaultUseWorktree).toBe(false);

    for (const invalid of ["true", 1, null, {}, []]) {
      window.localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({ defaultUseWorktree: invalid }),
      );
      expect(loadSettings().defaultUseWorktree).toBe(false);
    }
  });

  it("tracks stored settings presence and sanitizes partial payloads", () => {
    expect(hasStoredSettings()).toBe(false);
    saveSettings({ ...DEFAULT_SETTINGS, compactMessages: true });
    expect(hasStoredSettings()).toBe(true);

    const sanitized = sanitizeSettings({
      compactMessages: true,
      soundAlertVolume: 4,
      soundAlertPreset: "invalid",
    });
    expect(sanitized.compactMessages).toBe(true);
    expect(sanitized.soundAlertVolume).toBe(1);
    expect(sanitized.soundAlertPreset).toBe("crisp-ping");
  });

  it("sanitizes, loads, and persists pinned session IDs", () => {
    expect(hasStoredPinnedSessions()).toBe(false);
    expect(loadPinnedSessions()).toEqual([]);

    expect(
      sanitizePinnedSessionIds([" s1 ", "s2", "s1", "", "   ", 42, "s3"]),
    ).toEqual(["s1", "s2", "s3"]);

    const saved = savePinnedSessionsToStorage(["s2", " s1 ", "s2"]);
    expect(saved).toEqual(["s2", "s1"]);
    expect(hasStoredPinnedSessions()).toBe(true);
    expect(loadPinnedSessions()).toEqual(["s2", "s1"]);
    expect(window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY)).toBe(
      JSON.stringify(["s2", "s1"]),
    );
  });
});

describe("sidebar navigation visibility & workspace shortcuts", () => {
  it("defaults all 5 sidebar workspace nav items to visible with default shortcuts", () => {
    expect(DEFAULT_SETTINGS.showSidebarMissionControl).toBe(true);
    expect(DEFAULT_SETTINGS.showSidebarWorkflows).toBe(true);
    expect(DEFAULT_SETTINGS.showSidebarInbox).toBe(true);
    expect(DEFAULT_SETTINGS.showSidebarPullRequests).toBe(true);
    expect(DEFAULT_SETTINGS.showSidebarIssues).toBe(true);
    expect(DEFAULT_SETTINGS.workspaceShortcuts).toEqual(
      DEFAULT_WORKSPACE_SHORTCUTS,
    );
  });

  it("normalizes, formats, and matches keyboard shortcuts cleanly", () => {
    expect(normalizeShortcut("ctrl+shift+m")).toBe("Ctrl+Shift+M");
    expect(normalizeShortcut("meta+alt+1")).toBe("Ctrl+Alt+1");
    expect(normalizeShortcut("x")).toBe("");
    expect(normalizeShortcut("F5")).toBe("F5");

    expect(
      formatKeyboardEventAsShortcut({
        key: "i",
        code: "KeyI",
        ctrlKey: true,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe("Ctrl+Alt+I");

    expect(
      formatKeyboardEventAsShortcut({
        key: "!",
        code: "Digit1",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe("Ctrl+Shift+1");

    expect(
      matchesShortcut(
        {
          key: "M",
          code: "KeyM",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        },
        "Ctrl+Shift+M",
      ),
    ).toBe(true);

    expect(
      matchesShortcut(
        {
          key: "m",
          code: "KeyM",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        },
        "Ctrl+Shift+M",
      ),
    ).toBe(false);
  });

  it("sanitizes custom and cleared workspace shortcuts while preserving defaults for invalid input", () => {
    const sanitized = sanitizeSettings({
      showSidebarMissionControl: false,
      showSidebarWorkflows: false,
      showSidebarIssues: false,
      workspaceShortcuts: {
        missionControl: "alt+m",
        inbox: "",
        pullRequests: "invalid_plain_key",
        issues: "ctrl+shift+9",
      },
    });
    expect(sanitized.showSidebarMissionControl).toBe(false);
    expect(sanitized.showSidebarWorkflows).toBe(false);
    expect(sanitized.showSidebarInbox).toBe(true);
    expect(sanitized.showSidebarPullRequests).toBe(true);
    expect(sanitized.showSidebarIssues).toBe(false);
    expect(sanitized.workspaceShortcuts).toEqual({
      ...DEFAULT_WORKSPACE_SHORTCUTS,
      missionControl: "Alt+M",
      inbox: "",
      pullRequests: DEFAULT_WORKSPACE_SHORTCUTS.pullRequests,
      issues: "Ctrl+Shift+9",
    });
  });

  it("normalizes and matches Phase 1 punctuation, Shift+Tab, and Escape shortcuts", () => {
    expect(normalizeShortcut("Mod+B")).toBe("Ctrl+B");
    expect(normalizeShortcut("Mod+Shift+[")).toBe("Ctrl+Shift+[");
    expect(normalizeShortcut("Ctrl+Shift+{")).toBe("Ctrl+Shift+[");
    expect(normalizeShortcut("Ctrl+Shift+<")).toBe("Ctrl+Shift+,");
    expect(normalizeShortcut("Shift+Tab")).toBe("Shift+Tab");
    expect(normalizeShortcut("Escape")).toBe("Escape");

    // Shifted punctuation produced on US keyboards
    expect(
      matchesShortcut(
        {
          key: "{",
          code: "BracketLeft",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        },
        "Ctrl+Shift+[",
      ),
    ).toBe(true);

    expect(
      matchesShortcut(
        {
          key: ">",
          code: "Period",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        },
        "Ctrl+Shift+.",
      ),
    ).toBe(true);

    expect(
      formatKeyboardEventAsShortcut({
        key: "}",
        code: "BracketRight",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe("Ctrl+Shift+]");
  });

  it("persists and restores open Mission Control and Inbox workspace tab state", () => {
    savePersistedWorkspace("local", {
      openSessionIds: ["s-1"],
      focusedSessionId: "s-1",
      layoutMode: "single",
      openMissionControlTab: true,
      openInboxTab: true,
      focusedWorkspaceTab: "inbox",
    });

    expect(loadPersistedWorkspace("local")).toEqual({
      openSessionIds: ["s-1"],
      focusedSessionId: "s-1",
      layoutMode: "single",
      openMissionControlTab: true,
      openInboxTab: true,
      focusedWorkspaceTab: "inbox",
    });

    // Legacy payloads without workspace tab flags remain backwards compatible
    window.localStorage.setItem(
      "helix_open_workspace_legacy",
      JSON.stringify({
        openSessionIds: ["s-legacy"],
        focusedSessionId: "s-legacy",
        layoutMode: "split",
      }),
    );
    expect(loadPersistedWorkspace("legacy")).toEqual({
      openSessionIds: ["s-legacy"],
      focusedSessionId: "s-legacy",
      layoutMode: "split",
    });
  });

  it("persists and sanitizes uiMode and onboardingCompleted settings", () => {
    expect(DEFAULT_SETTINGS.uiMode).toBe("advanced");
    expect(DEFAULT_SETTINGS.onboardingCompleted).toBe(false);

    saveSettings({
      ...DEFAULT_SETTINGS,
      uiMode: "simple",
      onboardingCompleted: true,
    });
    expect(loadSettings().uiMode).toBe("simple");
    expect(loadSettings().onboardingCompleted).toBe(true);

    saveSettings({
      ...DEFAULT_SETTINGS,
      uiMode: "advanced",
      onboardingCompleted: false,
    });
    expect(loadSettings().uiMode).toBe("advanced");
    expect(loadSettings().onboardingCompleted).toBe(false);

    const sanitizedInvalid = sanitizeSettings({
      uiMode: "invalid-mode",
      onboardingCompleted: "yes",
    });
    expect(sanitizedInvalid.uiMode).toBe("advanced");
    expect(sanitizedInvalid.onboardingCompleted).toBe(false);
  });

  it("defaults, clamps, sanitizes, and persists local workstream resource guard settings", () => {
    expect(DEFAULT_SETTINGS.maxConcurrentLocalWorkstreams).toBe(3);
    expect(DEFAULT_SETTINGS.resourceGuardMaxRamPercent).toBe(85);
    expect(DEFAULT_SETTINGS.resourceGuardMaxCpuPercent).toBe(90);

    const clampedHigh = sanitizeSettings({
      maxConcurrentLocalWorkstreams: 99,
      resourceGuardMaxRamPercent: 150,
      resourceGuardMaxCpuPercent: 200,
    });
    expect(clampedHigh.maxConcurrentLocalWorkstreams).toBe(12);
    expect(clampedHigh.resourceGuardMaxRamPercent).toBe(100);
    expect(clampedHigh.resourceGuardMaxCpuPercent).toBe(100);

    const clampedLow = sanitizeSettings({
      maxConcurrentLocalWorkstreams: 0,
      resourceGuardMaxRamPercent: -10,
      resourceGuardMaxCpuPercent: 0,
    });
    expect(clampedLow.maxConcurrentLocalWorkstreams).toBe(1);
    expect(clampedLow.resourceGuardMaxRamPercent).toBe(0);
    expect(clampedLow.resourceGuardMaxCpuPercent).toBe(0);

    const invalid = sanitizeSettings({
      maxConcurrentLocalWorkstreams: "three",
      resourceGuardMaxRamPercent: Number.NaN,
      resourceGuardMaxCpuPercent: null,
    });
    expect(invalid.maxConcurrentLocalWorkstreams).toBe(3);
    expect(invalid.resourceGuardMaxRamPercent).toBe(85);
    expect(invalid.resourceGuardMaxCpuPercent).toBe(90);

    saveSettings({
      ...DEFAULT_SETTINGS,
      maxConcurrentLocalWorkstreams: 6,
      resourceGuardMaxRamPercent: 75,
      resourceGuardMaxCpuPercent: 0,
    });
    const loaded = loadSettings();
    expect(loaded.maxConcurrentLocalWorkstreams).toBe(6);
    expect(loaded.resourceGuardMaxRamPercent).toBe(75);
    expect(loaded.resourceGuardMaxCpuPercent).toBe(0);
  });

  it("defaults, clamps, sanitizes, and persists worktree auto-cleanup and low disk warning settings", () => {
    expect(DEFAULT_SETTINGS.autoCleanupMergedWorktrees).toBe(true);
    expect(DEFAULT_SETTINGS.lowDiskSpaceWarningGb).toBe(15);

    const clampedHigh = sanitizeSettings({
      autoCleanupMergedWorktrees: false,
      lowDiskSpaceWarningGb: 2500,
    });
    expect(clampedHigh.autoCleanupMergedWorktrees).toBe(false);
    expect(clampedHigh.lowDiskSpaceWarningGb).toBe(1000);

    const clampedLow = sanitizeSettings({
      lowDiskSpaceWarningGb: -5,
    });
    expect(clampedLow.lowDiskSpaceWarningGb).toBe(0);

    const invalid = sanitizeSettings({
      autoCleanupMergedWorktrees: "yes",
      lowDiskSpaceWarningGb: "twenty",
    });
    expect(invalid.autoCleanupMergedWorktrees).toBe(true);
    expect(invalid.lowDiskSpaceWarningGb).toBe(15);

    saveSettings({
      ...DEFAULT_SETTINGS,
      autoCleanupMergedWorktrees: false,
      lowDiskSpaceWarningGb: 25,
    });
    const loaded = loadSettings();
    expect(loaded.autoCleanupMergedWorktrees).toBe(false);
    expect(loaded.lowDiskSpaceWarningGb).toBe(25);

    saveSettings({
      ...DEFAULT_SETTINGS,
      lowDiskSpaceWarningGb: 0,
    });
    expect(loadSettings().lowDiskSpaceWarningGb).toBe(0);
  });

  it("defaults, clamps, sanitizes, and persists resourceGuardMinFreeDiskGb", () => {
    expect(DEFAULT_SETTINGS.resourceGuardMinFreeDiskGb).toBe(10);

    expect(sanitizeSettings({ resourceGuardMinFreeDiskGb: 2500 }).resourceGuardMinFreeDiskGb).toBe(1000);
    expect(sanitizeSettings({ resourceGuardMinFreeDiskGb: -5 }).resourceGuardMinFreeDiskGb).toBe(0);
    expect(sanitizeSettings({ resourceGuardMinFreeDiskGb: "ten" }).resourceGuardMinFreeDiskGb).toBe(10);

    saveSettings({
      ...DEFAULT_SETTINGS,
      resourceGuardMinFreeDiskGb: 20,
    });
    expect(loadSettings().resourceGuardMinFreeDiskGb).toBe(20);
  });

  it("defaults, sanitizes, and persists captainDelegationPreference", () => {
    expect(DEFAULT_SETTINGS.captainDelegationPreference).toBe("auto");

    for (const mode of ["auto", "standard", "teamwork"] as const) {
      saveSettings({
        ...DEFAULT_SETTINGS,
        captainDelegationPreference: mode,
      });
      expect(loadSettings().captainDelegationPreference).toBe(mode);
    }

    expect(
      sanitizeSettings({ captainDelegationPreference: "bogus" })
        .captainDelegationPreference,
    ).toBe("auto");
    expect(
      sanitizeSettings({ captainDelegationPreference: 42 })
        .captainDelegationPreference,
    ).toBe("auto");
    expect(
      sanitizeSettings({ captainDelegationPreference: "teamwork" })
        .captainDelegationPreference,
    ).toBe("teamwork");
  });

  it("defaults, sanitizes, and persists Captain thin-router guardrail settings", () => {
    expect(DEFAULT_SETTINGS.captainThinRouterGuardrailEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.captainThinRouterSoftToolLimit).toBe(6);
    expect(DEFAULT_SETTINGS.captainThinRouterHardToolLimit).toBe(20);
    expect(DEFAULT_SETTINGS.captainThinRouterDelegationReminderOnly).toBe(
      false,
    );

    expect(
      sanitizeSettings({ captainThinRouterGuardrailEnabled: "no" })
        .captainThinRouterGuardrailEnabled,
    ).toBe(true);
    expect(
      sanitizeSettings({ captainThinRouterDelegationReminderOnly: "yes" })
        .captainThinRouterDelegationReminderOnly,
    ).toBe(false);

    expect(
      sanitizeSettings({ captainThinRouterSoftToolLimit: 0 })
        .captainThinRouterSoftToolLimit,
    ).toBe(1);
    expect(
      sanitizeSettings({ captainThinRouterSoftToolLimit: 999 })
        .captainThinRouterSoftToolLimit,
    ).toBe(100);
    expect(
      sanitizeSettings({ captainThinRouterHardToolLimit: 0 })
        .captainThinRouterHardToolLimit,
    ).toBe(1);
    expect(
      sanitizeSettings({ captainThinRouterHardToolLimit: 999 })
        .captainThinRouterHardToolLimit,
    ).toBe(200);
    expect(
      sanitizeSettings({ captainThinRouterSoftToolLimit: "six" })
        .captainThinRouterSoftToolLimit,
    ).toBe(6);

    saveSettings({
      ...DEFAULT_SETTINGS,
      captainThinRouterGuardrailEnabled: false,
      captainThinRouterSoftToolLimit: 8,
      captainThinRouterHardToolLimit: 30,
      captainThinRouterDelegationReminderOnly: true,
    });
    const loaded = loadSettings();
    expect(loaded.captainThinRouterGuardrailEnabled).toBe(false);
    expect(loaded.captainThinRouterSoftToolLimit).toBe(8);
    expect(loaded.captainThinRouterHardToolLimit).toBe(30);
    expect(loaded.captainThinRouterDelegationReminderOnly).toBe(true);
  });

  it("defaults, sanitizes, and persists captainDefaultChildAgentId and captainDefaultChildConfigOptions", () => {
    expect(DEFAULT_SETTINGS.captainDefaultChildAgentId).toBeNull();
    expect(DEFAULT_SETTINGS.captainDefaultChildConfigOptions).toEqual({});

    const sanitized = sanitizeSettings({
      captainDefaultChildAgentId: "  agent-a  ",
      captainDefaultChildConfigOptions: {
        " model ": " claude-sonnet-4 ",
        thought_level: "high",
        "": "drop-empty-key",
        mode: "   ",
        numericVal: 123,
      },
    });
    expect(sanitized.captainDefaultChildAgentId).toBe("agent-a");
    expect(sanitized.captainDefaultChildConfigOptions).toEqual({
      model: "claude-sonnet-4",
      thought_level: "high",
    });

    const sanitizedBlank = sanitizeSettings({
      captainDefaultChildAgentId: "   ",
      captainDefaultChildConfigOptions: ["not", "a", "record"],
    });
    expect(sanitizedBlank.captainDefaultChildAgentId).toBeNull();
    expect(sanitizedBlank.captainDefaultChildConfigOptions).toEqual({});

    saveSettings({
      ...DEFAULT_SETTINGS,
      captainDefaultChildAgentId: "agent-b",
      captainDefaultChildConfigOptions: { model: "gpt-5", thought_level: "medium" },
    });
    const loaded = loadSettings();
    expect(loaded.captainDefaultChildAgentId).toBe("agent-b");
    expect(loaded.captainDefaultChildConfigOptions).toEqual({
      model: "gpt-5",
      thought_level: "medium",
    });
  });

  it("defaults, sanitizes, and persists automatic model fallback settings", () => {
    expect(DEFAULT_SETTINGS.autoFallbackEnabled).toBe(false);
    expect(DEFAULT_SETTINGS.autoFallbackOnCredits).toBe(true);
    expect(DEFAULT_SETTINGS.autoFallbackOnRateLimit).toBe(true);
    expect(DEFAULT_SETTINGS.autoFallbackOnProviderUnavailable).toBe(true);
    expect(DEFAULT_SETTINGS.autoFallbackOnAuth).toBe(true);
    expect(DEFAULT_SETTINGS.agentFallbackModels).toEqual({});

    const sanitized = sanitizeSettings({
      autoFallbackEnabled: true,
      autoFallbackOnAuth: false,
      agentFallbackModels: {
        " agent-1 ": [" model-b ", "", "model-b", "model-c"],
        "": ["ignored"],
      },
    });
    expect(sanitized.autoFallbackEnabled).toBe(true);
    expect(sanitized.autoFallbackOnAuth).toBe(false);
    expect(sanitized.agentFallbackModels).toEqual({
      "agent-1": [
        { agentConnectionId: "agent-1", modelId: "model-b" },
        { agentConnectionId: "agent-1", modelId: "model-c" },
      ],
    });

    saveSettings({
      ...DEFAULT_SETTINGS,
      autoFallbackEnabled: true,
      agentFallbackModels: {
        "agent-1": [{ agentConnectionId: "agent-1", modelId: "model-b" }],
      },
    });
    expect(loadSettings().autoFallbackEnabled).toBe(true);
    expect(loadSettings().agentFallbackModels).toEqual({
      "agent-1": [{ agentConnectionId: "agent-1", modelId: "model-b" }],
    });
  });

  it("defaults autoResumeInterruptedSessions to false, sanitizes invalid values, and persists round-trips", () => {
    expect(DEFAULT_SETTINGS.autoResumeInterruptedSessions).toBe(false);
    expect(loadSettings().autoResumeInterruptedSessions).toBe(false);

    expect(
      sanitizeSettings({ autoResumeInterruptedSessions: "yes" })
        .autoResumeInterruptedSessions,
    ).toBe(false);
    expect(
      sanitizeSettings({ autoResumeInterruptedSessions: true })
        .autoResumeInterruptedSessions,
    ).toBe(true);

    saveSettings({ ...DEFAULT_SETTINGS, autoResumeInterruptedSessions: true });
    expect(loadSettings().autoResumeInterruptedSessions).toBe(true);

    saveSettings({ ...DEFAULT_SETTINGS, autoResumeInterruptedSessions: false });
    expect(loadSettings().autoResumeInterruptedSessions).toBe(false);
  });
});
