import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LIVE_CAPTURE_MODE_POLICY,
  LIVE_FLOWS,
  computeSuggestedTrim,
  createLiveFlowRegistry,
  defineLiveFlow,
  formatFlowListing,
  getFlowModePlan,
  getLiveFlow,
  getPlanUnsupported,
  listLiveFlows,
  loadFlowsModule,
  resolveFlowsForViews,
  resolvePlanFlows,
  validateCapturePlan,
} from "./live-demo-flows.mjs";

const OVERVIEW_VIEWS = [
  "Unified Chat & Workspace Sessions",
  "Captain & Workspace Captain",
  "Mission Control",
  "Workflows (library/editor/run)",
  "Inbox / Needs Attention / approvals",
  "PRs and Issues",
  "Automations",
  "Skills and Macros",
  "Memory",
  "Browser",
  "Terminal and Worktrees",
  "Remote Workers",
  "Agent connections",
  "Appearance and Theme Generator",
];

describe("live demo flow registry", () => {
  it("registers unique slugs and complete metadata for every flow", () => {
    const ids = new Set();
    const slugs = new Set();
    for (const flow of LIVE_FLOWS) {
      expect(ids.has(flow.id)).toBe(false);
      expect(slugs.has(flow.slug)).toBe(false);
      ids.add(flow.id);
      slugs.add(flow.slug);
      expect(flow.view.length).toBeGreaterThan(0);
      expect(flow.description.length).toBeGreaterThan(0);
      expect(flow.scenario === "live-context-switch" || flow.scenario === "live-overview").toBe(
        true,
      );
      expect(Array.isArray(flow.aliases)).toBe(true);
      expect(flow.aliases.length).toBeGreaterThan(0);
      expect(flow.defaultDurationSeconds).toBeGreaterThanOrEqual(4);
      if (flow.scenario === "live-overview") {
        expect(flow.defaultDurationSeconds).toBeLessThanOrEqual(12);
      } else {
        expect(flow.defaultDurationSeconds).toBeLessThanOrEqual(20);
      }
      expect(flow.entryMode).toBe("simple");
      expect(flow.requiresAdvanced).toBe(false);
      expect(flow.advancedReason).toBeNull();
      expect(flow.returnsToSimple).toBe(true);
      expect(typeof flow.run).toBe("function");
    }
    expect(ids.has("context-switch")).toBe(true);
    expect(ids.has("appearance")).toBe(true);
    expect(ids.has("theme-generator")).toBe(true);
  });

  it("exposes metadata without runner functions via listLiveFlows", () => {
    const listed = listLiveFlows();
    expect(listed).toHaveLength(LIVE_FLOWS.length);
    expect(listed[0]).not.toHaveProperty("run");
    expect(listed.map((flow) => flow.id)).toEqual(LIVE_FLOWS.map((flow) => flow.id));
  });

  it("resolves the full overview feature list into the expected live flows", () => {
    const { flows, unmatched } = resolveFlowsForViews(OVERVIEW_VIEWS.join(", "));
    expect(unmatched).toEqual([]);
    const ids = flows.map((flow) => flow.id);
    for (const expected of [
      "chat",
      "captain",
      "mission-control",
      "workflows",
      "inbox",
      "source-control",
      "automations",
      "skills-macros",
      "memory",
      "browser",
      "terminal",
      "worktrees",
      "remote-workers",
      "agent-connections",
      "appearance",
      "theme-generator",
    ]) {
      expect(ids).toContain(expected);
    }
    expect(ids.filter((id) => id === "appearance")).toHaveLength(1);
    expect(ids.filter((id) => id === "theme-generator")).toHaveLength(1);
  });

  it("resolves combined view phrases to the right flows without duplicates", () => {
    expect(
      resolveFlowsForViews("Appearance & Theme Generator").flows.map((flow) => flow.id),
    ).toEqual(["appearance", "theme-generator"]);
    expect(resolveFlowsForViews("Terminal/Worktrees").flows.map((flow) => flow.id)).toEqual([
      "terminal",
      "worktrees",
    ]);
    expect(resolveFlowsForViews("PRs/Issues").flows.map((flow) => flow.id)).toEqual([
      "source-control",
    ]);
    expect(
      resolveFlowsForViews("Skills/Macros, Chat, Unified Chat, Mission Control").flows.map(
        (flow) => flow.id,
      ),
    ).toEqual(["skills-macros", "chat", "mission-control"]);
    expect(resolveFlowsForViews("Workflows (library/editor/run)").flows.map((f) => f.id)).toEqual([
      "workflows",
    ]);
  });

  it("reports unmatched view entries and resolves flows by id or alias", () => {
    const { flows, unmatched } = resolveFlowsForViews(
      "Mission Control, Quantum Teleporter",
    );
    expect(flows.map((flow) => flow.id)).toEqual(["mission-control"]);
    expect(unmatched).toEqual(["Quantum Teleporter"]);
    expect(getLiveFlow("chat")?.id).toBe("chat");
    expect(getLiveFlow("Pull Requests")?.id).toBe("source-control");
    expect(getLiveFlow("theme generator")?.id).toBe("theme-generator");
    expect(getLiveFlow("missing")).toBeNull();
  });

  it("formats a readable CLI listing with Simple mode policy", () => {
    const listing = formatFlowListing();
    expect(listing).toContain("Available live flows:");
    expect(listing).toContain("context-switch");
    expect(listing).toContain("theme-generator");
    expect(listing).toContain("mode: simple");
  });

  it("starts every flow in Simple mode and exposes an explicit Advanced plan", () => {
    expect(LIVE_CAPTURE_MODE_POLICY.startMode).toBe("simple");
    expect(LIVE_CAPTURE_MODE_POLICY.rule).toContain("Simple mode");
    expect(LIVE_FLOWS.every((flow) => flow.entryMode === "simple")).toBe(true);
    expect(LIVE_FLOWS.every((flow) => flow.requiresAdvanced === false)).toBe(true);
    for (const flow of listLiveFlows()) {
      expect(flow.entryMode).toBe("simple");
      expect(flow.modePolicy).toBeUndefined();
      expect(flow.requiresAdvanced).toBe(false);
    }

    const advancedPlan = getFlowModePlan({
      requiresAdvanced: true,
      advancedReason: "Advanced-only split pane control",
    });
    expect(advancedPlan).toEqual({
      entryMode: "simple",
      requiresAdvanced: true,
      advancedReason: "Advanced-only split pane control",
      returnsToSimple: true,
    });
    expect(
      getFlowModePlan({
        requiresAdvanced: true,
        advancedReason: "Advanced-only view",
        returnsToSimple: false,
      }),
    ).toMatchObject({ requiresAdvanced: true, returnsToSimple: false });
    expect(getFlowModePlan({})).toEqual({
      entryMode: "simple",
      requiresAdvanced: false,
      advancedReason: null,
      returnsToSimple: true,
    });
  });
});

describe("defineLiveFlow and per-run registry", () => {
  const run = async () => {};

  it("normalizes minimal custom flow metadata and starts in Simple mode", () => {
    const flow = defineLiveFlow({
      id: "custom-flow",
      view: "Custom Flow",
      scenario: "live-overview",
      run,
    });
    expect(flow).toMatchObject({
      id: "custom-flow",
      slug: "custom-flow",
      view: "Custom Flow",
      scenario: "live-overview",
      description: "Custom Flow",
      aliases: [],
      defaultDurationSeconds: 8,
      requiresAdvanced: false,
      advancedReason: null,
      returnsToSimple: true,
      milestones: [],
      entryMode: "simple",
      run,
    });
  });

  it("normalizes explicit metadata and enforces the Advanced exception rule", () => {
    const flow = defineLiveFlow({
      id: "advanced-only",
      slug: "advanced-demo",
      view: "Advanced Only",
      scenario: "live-overview",
      description: "Advanced-only interaction demo",
      aliases: ["advanced demo", "advanced demo", "split pane"],
      defaultDurationSeconds: 9,
      requiresAdvanced: true,
      advancedReason: "Requires the Advanced split pane",
      returnsToSimple: false,
      milestones: ["open pane", "close pane", "open pane"],
      run,
    });
    expect(flow).toMatchObject({
      slug: "advanced-demo",
      description: "Advanced-only interaction demo",
      aliases: ["advanced demo", "split pane"],
      defaultDurationSeconds: 9,
      requiresAdvanced: true,
      advancedReason: "Requires the Advanced split pane",
      returnsToSimple: false,
      milestones: ["open pane", "close pane"],
      entryMode: "simple",
    });

    const simple = defineLiveFlow({
      id: "simple-only",
      view: "Simple Only",
      scenario: "live-overview",
      requiresAdvanced: false,
      advancedReason: "ignored",
      run,
    });
    expect(simple.advancedReason).toBeNull();
    expect(simple.entryMode).toBe("simple");
    expect(simple.returnsToSimple).toBe(true);
  });

  it("rejects invalid custom flow definitions", () => {
    expect(() => defineLiveFlow(null)).toThrow(/definition must be an object/);
    expect(() => defineLiveFlow({ view: "V", scenario: "s", run })).toThrow(
      /missing required non-empty string "id"/,
    );
    expect(() =>
      defineLiveFlow({ id: "Bad ID", view: "V", scenario: "s", run }),
    ).toThrow(/"id" must use lowercase/);
    expect(() => defineLiveFlow({ id: "bad", scenario: "s", run })).toThrow(
      /missing required non-empty string "view"/,
    );
    expect(() => defineLiveFlow({ id: "bad", view: "V", run })).toThrow(
      /missing required non-empty string "scenario"/,
    );
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", description: 4, run }),
    ).toThrow(/"description" must be a string/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", aliases: "one", run }),
    ).toThrow(/`aliases` must be an array/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", aliases: ["ok", " "], run }),
    ).toThrow(/`aliases` must contain only non-empty strings/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", defaultDurationSeconds: 0, run }),
    ).toThrow(/"defaultDurationSeconds" must be a positive number/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", requiresAdvanced: "yes", run }),
    ).toThrow(/"requiresAdvanced" must be a boolean/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", requiresAdvanced: true, run }),
    ).toThrow(/requires a non-empty "advancedReason"/);
    expect(() =>
      defineLiveFlow({
        id: "bad",
        view: "V",
        scenario: "s",
        requiresAdvanced: true,
        advancedReason: "   ",
        run,
      }),
    ).toThrow(/requires a non-empty "advancedReason"/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", returnsToSimple: "no", run }),
    ).toThrow(/"returnsToSimple" must be a boolean/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s", milestones: ["ok", 2], run }),
    ).toThrow(/`milestones` must contain only non-empty strings/);
    expect(() =>
      defineLiveFlow({ id: "bad", slug: "../escape", view: "V", scenario: "s", run }),
    ).toThrow(/"slug" must use lowercase/);
    expect(() =>
      defineLiveFlow({ id: "bad", view: "V", scenario: "s" }),
    ).toThrow(/missing required run/);
  });

  it("merges custom flows over built-ins, supports metadata-only overrides, and tracks custom origin", () => {
    const baseChat = LIVE_FLOWS.find((flow) => flow.id === "chat");
    const registry = createLiveFlowRegistry([
      {
        id: "chat",
        defaultDurationSeconds: 11,
        aliases: ["my chat"],
        milestones: ["open thread", "send reply"],
      },
      {
        id: "custom-demo",
        slug: "custom-demo",
        view: "Custom Demo",
        scenario: "live-overview",
        description: "Per-run custom demo flow",
        aliases: ["custom showcase"],
        defaultDurationSeconds: 6,
        milestones: ["start custom", "finish custom"],
        run,
      },
    ]);

    expect(registry.flows).toHaveLength(LIVE_FLOWS.length + 1);
    expect(registry.isCustom("chat")).toBe(true);
    expect(registry.isCustom("custom-demo")).toBe(true);
    expect(registry.isCustom("inbox")).toBe(false);

    const chat = registry.getFlow("chat");
    expect(chat.run).toBe(baseChat.run);
    expect(chat.view).toBe(baseChat.view);
    expect(chat.description).toBe(baseChat.description);
    expect(chat.defaultDurationSeconds).toBe(11);
    expect(chat.aliases).toEqual(["my chat"]);
    expect(chat.milestones).toEqual(["open thread", "send reply"]);
    expect(chat.entryMode).toBe("simple");

    const custom = registry.getFlow("Custom Demo");
    expect(custom.id).toBe("custom-demo");
    expect(custom.entryMode).toBe("simple");
    expect(registry.getFlow("custom showcase")?.id).toBe("custom-demo");
    expect(registry.getFlow("custom-demo")?.id).toBe("custom-demo");
    expect(
      registry.resolveFlowsForViews("Custom Showcase, Mission Control").flows.map((flow) => flow.id),
    ).toEqual(["custom-demo", "mission-control"]);
    expect(registry.formatListing()).toContain("custom-demo");

    const metadataOnly = createLiveFlowRegistry([{ id: "chat", defaultDurationSeconds: 12 }]);
    const overriddenChat = metadataOnly.getFlow("chat");
    expect(overriddenChat.defaultDurationSeconds).toBe(12);
    expect(overriddenChat.run).toBe(baseChat.run);
    expect(overriddenChat.aliases).toEqual(baseChat.aliases);
    expect(overriddenChat.milestones).toEqual([]);
  });

  it("rejects invalid custom flow lists and slug collisions", () => {
    expect(() => createLiveFlowRegistry("nope")).toThrow(/expected an array/);
    expect(() => createLiveFlowRegistry([null])).toThrow(/definition must be an object/);
    expect(() => createLiveFlowRegistry([{ id: "broken" }])).toThrow(/Invalid live flow "broken"/);
    expect(() =>
      createLiveFlowRegistry([
        {
          id: "other-flow",
          slug: "chat",
          view: "Other Flow",
          scenario: "live-overview",
          run,
        },
      ]),
    ).toThrow(/slug "chat" is already used by flow "chat"/);
  });
});

describe("loadFlowsModule", () => {
  const registryUrl = pathToFileURL(path.resolve("scripts/promo-video/live-demo-flows.mjs")).href;

  async function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-flows-"));
    try {
      return await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("loads default-exported and named-exported flow arrays from ESM modules", async () => {
    await withTempDir(async (dir) => {
      const defaultPath = path.join(dir, "default-flows.mjs");
      fs.writeFileSync(
        defaultPath,
        `import { defineLiveFlow } from ${JSON.stringify(registryUrl)};
export default [
  defineLiveFlow({
    id: "temp-default",
    view: "Temp Default Flow",
    scenario: "live-overview",
    milestones: ["open"],
    run: async () => {},
  }),
];
`,
        "utf-8",
      );
      const defaultFlows = await loadFlowsModule(defaultPath);
      expect(Array.isArray(defaultFlows)).toBe(true);
      expect(defaultFlows).toHaveLength(1);
      expect(defaultFlows[0].id).toBe("temp-default");
      expect(defaultFlows[0].entryMode).toBe("simple");

      const namedPath = path.join(dir, "named-flows.mjs");
      fs.writeFileSync(
        namedPath,
        `export const flows = [
  {
    id: "temp-named",
    slug: "temp-named",
    view: "Temp Named Flow",
    scenario: "live-overview",
    run: async () => {},
  },
];
`,
        "utf-8",
      );
      const namedFlows = await loadFlowsModule(namedPath);
      expect(namedFlows).toHaveLength(1);
      const registry = createLiveFlowRegistry(namedFlows);
      expect(registry.getFlow("temp named")?.id).toBe("temp-named");
      expect(registry.isCustom("temp-named")).toBe(true);
    });
  });

  it("fails fast for missing modules, invalid exports, and invalid custom flows", async () => {
    await expect(loadFlowsModule(path.join(os.tmpdir(), "no-such-flows-module.mjs"))).rejects.toThrow(
      /Flows module not found/,
    );
    await withTempDir(async (dir) => {
      const invalidExport = path.join(dir, "bad-export.mjs");
      fs.writeFileSync(invalidExport, "export default 42;\n", "utf-8");
      await expect(loadFlowsModule(invalidExport)).rejects.toThrow(
        /default-export an array of flows or export a named `flows` array/,
      );

      const invalidFlow = path.join(dir, "bad-flow.mjs");
      fs.writeFileSync(
        invalidFlow,
        `import { defineLiveFlow } from ${JSON.stringify(registryUrl)};
export default [
  defineLiveFlow({ id: "missing-run", view: "Missing Run", scenario: "live-overview" }),
];
`,
        "utf-8",
      );
      await expect(loadFlowsModule(invalidFlow)).rejects.toThrow(
        /Invalid live flow "missing-run": missing required run/,
      );
    });
  });
});

describe("resolvePlanFlows", () => {
  const run = async () => {};
  const registry = createLiveFlowRegistry([
    {
      id: "custom-shot",
      slug: "custom-shot",
      view: "Custom Shot",
      scenario: "live-overview",
      description: "Custom shot for plan tests",
      aliases: ["custom showcase"],
      defaultDurationSeconds: 7,
      milestones: ["start custom", "finish custom"],
      run,
    },
  ]);

  it("resolves plan entries in explicit order with scenario, pace, and trim overrides", () => {
    const plan = {
      clips: [
        {
          flow: "Custom Showcase",
          scenario: "live-context-switch",
          pace: 0.7,
          aliases: ["custom opener"],
          trimStartSeconds: 1.25,
          trimEndSeconds: 5.5,
          label: "Custom Opener",
          note: "Open on the custom flow",
        },
        { flow: "theme designer" },
        { flow: "mission-control", pace: 1.3, trimStartSeconds: 0.4 },
      ],
      unsupported: [
        "Hologram mode",
        { view: "Quantum panel", reason: "No live flow demonstrates it" },
      ],
    };

    const entries = resolvePlanFlows(plan, registry);
    expect(entries.map((entry) => entry.flowId)).toEqual([
      "custom-shot",
      "theme-generator",
      "mission-control",
    ]);
    expect(entries[0]).toMatchObject({
      custom: true,
      scenario: "live-context-switch",
      pace: 0.7,
      trimStartSeconds: 1.25,
      trimEndSeconds: 5.5,
      label: "Custom Opener",
      note: "Open on the custom flow",
    });
    expect(entries[0].aliases).toEqual(["custom showcase", "custom opener"]);
    expect(entries[1]).toMatchObject({
      custom: false,
      scenario: null,
      pace: null,
      trimStartSeconds: null,
      trimEndSeconds: null,
      label: null,
      note: null,
    });
    expect(entries[1].flow.view).toBe("Theme Generator");
    expect(entries[2]).toMatchObject({
      custom: false,
      pace: 1.3,
      trimStartSeconds: 0.4,
      trimEndSeconds: null,
    });
    expect(getPlanUnsupported(plan)).toEqual([
      "Hologram mode",
      "Quantum panel: No live flow demonstrates it",
    ]);
  });

  it("treats a metadata-only custom override as custom in the plan", () => {
    const customRegistry = createLiveFlowRegistry([
      { id: "chat", defaultDurationSeconds: 12, milestones: ["send prompt"] },
    ]);
    const entries = resolvePlanFlows({ clips: [{ flow: "chat" }] }, customRegistry);
    expect(entries).toHaveLength(1);
    expect(entries[0].custom).toBe(true);
    expect(entries[0].flow.defaultDurationSeconds).toBe(12);
    expect(entries[0].flow.milestones).toEqual(["send prompt"]);
    expect(typeof entries[0].flow.run).toBe("function");
  });

  it("rejects unknown plan flows and invalid plan entries", () => {
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "missing-flow" }] }, registry),
    ).toThrow(/Unknown plan flow "missing-flow" \(clip 1; supported: /);
    expect(() => validateCapturePlan(null)).toThrow(/expected a JSON object/);
    expect(() => validateCapturePlan({})).toThrow(/`clips` must be an array/);
    expect(() => validateCapturePlan({ clips: [] })).toThrow(/at least one clip/);
    expect(() => resolvePlanFlows({ clips: [null] }, registry)).toThrow(
      /clip 1 must be an object/,
    );
    expect(() => resolvePlanFlows({ clips: [{ flow: "  " }] }, registry)).toThrow(
      /requires a non-empty `flow` string/,
    );
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "chat" }, { flow: "chat" }] }, registry),
    ).toThrow(/duplicate flow "chat" at clip 2/);
    expect(() => resolvePlanFlows({ clips: [{ flow: "chat", pace: 5 }] }, registry)).toThrow(
      /`pace` must be a number 0.25-3/,
    );
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "chat", trimStartSeconds: -1 }] }, registry),
    ).toThrow(/`trimStartSeconds` must be a non-negative number/);
    expect(() =>
      resolvePlanFlows(
        { clips: [{ flow: "chat", trimStartSeconds: 4, trimEndSeconds: 4 }] },
        registry,
      ),
    ).toThrow(/trimStartSeconds must be less than trimEndSeconds/);
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "chat", scenario: "" }] }, registry),
    ).toThrow(/`scenario` must be a non-empty string/);
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "chat", aliases: "oops" }] }, registry),
    ).toThrow(/`aliases` must be an array of strings/);
    expect(() =>
      resolvePlanFlows({ clips: [{ flow: "chat", label: 7 }] }, registry),
    ).toThrow(/`label` must be a string/);
    expect(() => validateCapturePlan({ clips: [{ flow: "chat" }], unsupported: [7] })).toThrow(
      /unsupported\[0\]/,
    );
  });
});

describe("computeSuggestedTrim", () => {
  it("keeps a lead-in before the first milestone and a tail after the last", () => {
    const trim = computeSuggestedTrim({
      milestones: [
        { name: "opened", atSeconds: 2 },
        { name: "result", atSeconds: 8 },
      ],
      clipDurationSeconds: 10,
    });
    expect(trim).toEqual({ startSeconds: 0.6, endSeconds: 8.5, durationSeconds: 7.9 });
  });

  it("clamps to clip bounds and falls back to the whole clip without milestones", () => {
    expect(
      computeSuggestedTrim({
        milestones: [{ name: "first", atSeconds: 0.2 }],
        clipDurationSeconds: 3,
      }),
    ).toEqual({ startSeconds: 0, endSeconds: 1, durationSeconds: 1 });
    expect(
      computeSuggestedTrim({
        milestones: [{ name: "last", atSeconds: 9.8 }],
        clipDurationSeconds: 10,
      }),
    ).toEqual({ startSeconds: 8.4, endSeconds: 10, durationSeconds: 1.6 });
    expect(
      computeSuggestedTrim({ milestones: [], clipDurationSeconds: 5 }),
    ).toEqual({ startSeconds: 0, endSeconds: 5, durationSeconds: 5 });
  });

  it("enforces a minimum duration when milestones sit close together", () => {
    const trim = computeSuggestedTrim({
      milestones: [{ name: "only", atSeconds: 1.6 }],
      clipDurationSeconds: 4,
      minDurationSeconds: 1.5,
    });
    expect(trim.durationSeconds).toBeGreaterThanOrEqual(1.5);
    expect(trim.startSeconds).toBe(0.2);
    expect(trim.endSeconds).toBe(2.1);
  });

  it("rejects invalid clip durations", () => {
    expect(() => computeSuggestedTrim({ clipDurationSeconds: 0 })).toThrow(
      /positive clipDurationSeconds/,
    );
    expect(() => computeSuggestedTrim({})).toThrow(/positive clipDurationSeconds/);
  });
});
