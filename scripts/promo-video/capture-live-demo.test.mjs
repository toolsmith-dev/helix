import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { LIVE_FLOWS, createLiveFlowRegistry } from "./live-demo-flows.mjs";
import {
  LIVE_CAPTURE_START_MODE,
  buildBrowserSeedScript,
  listLiveFlowsJson,
  parseArgs,
  planCaptureRuns,
  prepareCaptureOptions,
  selectFramesForConstantFps,
} from "./capture-live-demo.mjs";

const REGISTRY_URL = pathToFileURL(path.resolve("scripts/promo-video/live-demo-flows.mjs")).href;

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-capture-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writePlan(dir, name, plan) {
  const planPath = path.join(dir, name);
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
  return planPath;
}

describe("capture-live-demo parseArgs", () => {
  it("applies defaults and skips the standalone separator forwarded by pnpm", () => {
    const opts = parseArgs([
      "--",
      "--out",
      "live-capture-out",
      "--fps=24",
      "--viewport",
      "1280x720",
      "--dsf",
      "1.5",
      "--pace",
      "0.8",
      "--theme",
      "light",
      "--no-stills",
    ]);
    expect(opts.flows).toEqual(["context-switch"]);
    expect(opts.flow).toBe("context-switch");
    expect(opts.scenario).toBeNull();
    expect(opts.theme).toBe("light");
    expect(opts.stills).toBe(false);
    expect(opts.outDir).toBe(path.resolve("live-capture-out"));
    expect(opts.fps).toBe(24);
    expect(opts.width).toBe(1280);
    expect(opts.height).toBe(720);
    expect(opts.deviceScaleFactor).toBe(1.5);
    expect(opts.pace).toBe(0.8);
    expect(opts.entryMode).toBe("simple");
  });

  it("defaults to a 1440x900 CSS viewport at 1.2x scale, 30fps, dark theme", () => {
    const opts = parseArgs(["--out", "capture"]);
    expect(opts.width).toBe(1440);
    expect(opts.height).toBe(900);
    expect(opts.deviceScaleFactor).toBe(1.2);
    expect(opts.fps).toBe(30);
    expect(opts.pace).toBe(1);
    expect(opts.theme).toBe("dark");
    expect(opts.stills).toBe(true);
    expect(opts.url).toBeNull();
    expect(opts.entryMode).toBe(LIVE_CAPTURE_START_MODE);
    expect(LIVE_CAPTURE_START_MODE).toBe("simple");
  });

  it("resolves --views through the flow registry into an ordered deduplicated flow list", () => {
    const opts = parseArgs([
      "--out",
      "capture",
      "--views",
      "Mission Control, Appearance & Theme Generator, Mission Control",
    ]);
    expect(opts.flows).toEqual(["mission-control", "appearance", "theme-generator"]);
    expect(opts.flow).toBe("mission-control");
    expect(opts.unmatchedViews).toEqual([]);
  });

  it("accepts flow ids and aliases in --flow and captures all flows with --all", () => {
    const opts = parseArgs(["--out", "capture", "--flow", "chat,pull-requests"]);
    expect(opts.flows).toEqual(["chat", "source-control"]);

    const all = parseArgs(["--out", "capture", "--all"]);
    expect(all.flows).toEqual(LIVE_FLOWS.map((flow) => flow.id));
  });

  it("rejects invalid viewport, fps, pace, theme, unknown flows/views, and unknown arguments", () => {
    expect(() => parseArgs(["--out", "o", "--viewport", "1600"])).toThrow(
      /Invalid --viewport/,
    );
    expect(() => parseArgs(["--out", "o", "--fps", "5"])).toThrow(/Invalid --fps/);
    expect(() => parseArgs(["--out", "o", "--pace", "9"])).toThrow(/Invalid --pace/);
    expect(() => parseArgs(["--out", "o", "--theme", "sepia"])).toThrow(/Invalid --theme/);
    expect(() => parseArgs(["--out", "o", "--flow", "login"])).toThrow(/Invalid --flow/);
    expect(() => parseArgs(["--out", "o", "--views", "Nonexistent Feature"])).toThrow(
      /Unknown --views/,
    );
    expect(() => parseArgs(["--out", "o", "--bogus"])).toThrow(/Unknown argument/);
  });
});

describe("planCaptureRuns", () => {
  it("builds one isolated output directory per flow with scenario and theme", () => {
    const runs = planCaptureRuns({
      outDir: path.resolve("clips"),
      flowIds: ["context-switch", "chat", "chat"],
      theme: "light",
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      flowId: "context-switch",
      slug: "context-switch",
      view: "Live Context Switch",
      scenario: "live-context-switch",
      theme: "light",
      outDir: path.resolve("clips/context-switch"),
      clipPath: path.resolve("clips/context-switch/live-clip.mp4"),
      captureManifestPath: path.resolve(
        "clips/context-switch/capture-manifest.json",
      ),
    });
    expect(runs[1]).toMatchObject({
      flowId: "chat",
      scenario: "live-overview",
      outDir: path.resolve("clips/chat"),
    });
    for (const run of runs) {
      expect(run.entryMode).toBe("simple");
      expect(run.modePolicy).toMatchObject({
        entryMode: "simple",
        requiresAdvanced: false,
        advancedReason: null,
        returnsToSimple: true,
      });
    }
  });

  it("plans every registered flow with Simple-mode entry metadata", () => {
    const runs = planCaptureRuns({
      outDir: path.resolve("clips"),
      flowIds: LIVE_FLOWS.map((flow) => flow.id),
    });
    expect(runs).toHaveLength(LIVE_FLOWS.length);
    expect(runs.every((run) => run.entryMode === "simple")).toBe(true);
    expect(runs.every((run) => run.modePolicy.requiresAdvanced === false)).toBe(true);
  });

  it("supports a scenario override and rejects unknown or empty flow lists", () => {
    const runs = planCaptureRuns({
      outDir: path.resolve("clips"),
      flowIds: ["appearance"],
      scenarioOverride: "live-overview",
    });
    expect(runs[0].scenario).toBe("live-overview");
    expect(() =>
      planCaptureRuns({ outDir: "clips", flowIds: ["missing"] }),
    ).toThrow(/Unknown live flow/);
    expect(() => planCaptureRuns({ outDir: "clips", flowIds: [] })).toThrow(
      /at least one flow id/,
    );
  });
});

describe("capture plans and per-run custom flows", () => {
  it("parses --plan, preserves explicit order, and carries per-clip overrides into runs", async () => {
    await withTempDir(async (dir) => {
      const planPath = writePlan(dir, "capture-plan.json", {
        clips: [
          {
            flow: "Mission Control",
            scenario: "live-context-switch",
            pace: 0.8,
            trimStartSeconds: 0.5,
            trimEndSeconds: 5.5,
            label: "Mission Control",
            note: "Story opener",
          },
          { flow: "theme designer" },
        ],
        unsupported: [{ view: "Quantum panel", reason: "No live flow" }],
      });
      const opts = parseArgs(["--out", "capture", "--plan", planPath]);
      expect(opts.planPath).toBe(path.resolve(planPath));
      expect(opts.flows).toEqual(["mission-control", "theme-generator"]);
      expect(opts.flow).toBe("mission-control");
      expect(opts.planEntries).toHaveLength(2);
      expect(opts.planEntries[0]).toMatchObject({
        flowId: "mission-control",
        custom: false,
        scenario: "live-context-switch",
        pace: 0.8,
        trimStartSeconds: 0.5,
        trimEndSeconds: 5.5,
        label: "Mission Control",
        note: "Story opener",
      });

      const runs = planCaptureRuns({
        outDir: path.resolve("clips"),
        entries: opts.planEntries,
        theme: "light",
        scenarioOverride: "live-overview",
      });
      expect(runs.map((run) => run.flowId)).toEqual(["mission-control", "theme-generator"]);
      expect(runs[0]).toMatchObject({
        scenario: "live-context-switch",
        pace: 0.8,
        trimStartSeconds: 0.5,
        trimEndSeconds: 5.5,
        label: "Mission Control",
        note: "Story opener",
        custom: false,
        theme: "light",
      });
      expect(runs[1]).toMatchObject({
        scenario: "live-overview",
        pace: null,
        trimStartSeconds: null,
        trimEndSeconds: null,
        label: null,
        note: null,
        custom: false,
      });
    });
  });

  it("fails fast on invalid plans, unknown plan flows, and mixed selection flags", async () => {
    await withTempDir(async (dir) => {
      const unknownPath = writePlan(dir, "unknown-plan.json", {
        clips: [{ flow: "not-a-flow" }],
      });
      expect(() => parseArgs(["--out", "capture", "--plan", unknownPath])).toThrow(
        /Unknown plan flow "not-a-flow"/,
      );

      const emptyPath = writePlan(dir, "empty-plan.json", { clips: [] });
      expect(() => parseArgs(["--out", "capture", "--plan", emptyPath])).toThrow(
        /at least one clip/,
      );

      const missingPath = path.join(dir, "missing-plan.json");
      expect(() => parseArgs(["--out", "capture", "--plan", missingPath])).toThrow(
        /Failed to read --plan/,
      );

      const validPath = writePlan(dir, "valid-plan.json", {
        clips: [{ flow: "chat" }],
      });
      expect(() =>
        parseArgs(["--out", "capture", "--plan", validPath, "--views", "Chat"]),
      ).toThrow(/--plan cannot be combined/);
    });
  });

  it("loads --flows-module ESM modules and resolves custom flows and overrides over built-ins", async () => {
    await withTempDir(async (dir) => {
      const modulePath = path.join(dir, "custom-flows.mjs");
      fs.writeFileSync(
        modulePath,
        `import { defineLiveFlow } from ${JSON.stringify(REGISTRY_URL)};
export default [
  defineLiveFlow({
    id: "custom-smoke",
    slug: "custom-smoke",
    view: "Custom Smoke Flow",
    scenario: "live-overview",
    description: "Tiny smoke flow",
    aliases: ["smoke custom"],
    defaultDurationSeconds: 6,
    milestones: ["start custom", "finish custom"],
    run: async () => {},
  }),
  {
    id: "chat",
    defaultDurationSeconds: 11,
    milestones: ["send message", "reply"],
  },
];
`,
        "utf-8",
      );
      const planPath = writePlan(dir, "custom-plan.json", {
        clips: [{ flow: "Custom Smoke Flow" }, { flow: "chat" }],
      });

      const opts = parseArgs([
        "--out",
        "capture",
        "--plan",
        planPath,
        "--flows-module",
        modulePath,
      ]);
      expect(opts.registry).toBeNull();
      expect(opts.flowsModulePath).toBe(path.resolve(modulePath));
      await prepareCaptureOptions(opts);
      expect(opts.flows).toEqual(["custom-smoke", "chat"]);
      expect(opts.planEntries[0]).toMatchObject({
        flowId: "custom-smoke",
        custom: true,
        flow: { view: "Custom Smoke Flow", entryMode: "simple" },
      });
      expect(opts.planEntries[1]).toMatchObject({
        flowId: "chat",
        custom: true,
        flow: { defaultDurationSeconds: 11, milestones: ["send message", "reply"] },
      });
      expect(typeof opts.planEntries[1].flow.run).toBe("function");

      const runs = planCaptureRuns({ outDir: path.resolve("clips"), entries: opts.planEntries });
      expect(runs.map((run) => run.flowId)).toEqual(["custom-smoke", "chat"]);
      expect(runs.every((run) => run.custom)).toBe(true);

      const viewsOpts = parseArgs([
        "--out",
        "capture",
        "--views",
        "Smoke Custom",
        "--flows-module",
        modulePath,
      ]);
      await prepareCaptureOptions(viewsOpts);
      expect(viewsOpts.flows).toEqual(["custom-smoke"]);
      expect(viewsOpts.flowEntries[0].custom).toBe(true);
    });
  });

  it("rejects invalid custom flows and unknown plan flows during prepare without launching capture", async () => {
    await withTempDir(async (dir) => {
      const validPlan = writePlan(dir, "plan.json", { clips: [{ flow: "chat" }] });
      const badFlowModule = path.join(dir, "bad-flow.mjs");
      fs.writeFileSync(
        badFlowModule,
        `export default [
  { id: "incomplete-custom", view: "Incomplete Custom", scenario: "live-overview" },
];
`,
        "utf-8",
      );
      const badFlowOpts = parseArgs([
        "--out",
        "capture",
        "--plan",
        validPlan,
        "--flows-module",
        badFlowModule,
      ]);
      await expect(prepareCaptureOptions(badFlowOpts)).rejects.toThrow(
        /Invalid live flow "incomplete-custom": missing required run/,
      );

      const goodFlowModule = path.join(dir, "good-flow.mjs");
      fs.writeFileSync(
        goodFlowModule,
        `export default [
  {
    id: "module-custom",
    slug: "module-custom",
    view: "Module Custom",
    scenario: "live-overview",
    run: async () => {},
  },
];
`,
        "utf-8",
      );
      const unknownWithModule = writePlan(dir, "unknown-custom.json", {
        clips: [{ flow: "module-only-missing" }],
      });
      const missingCustomOpts = parseArgs([
        "--out",
        "capture",
        "--plan",
        unknownWithModule,
        "--flows-module",
        goodFlowModule,
      ]);
      await expect(prepareCaptureOptions(missingCustomOpts)).rejects.toThrow(
        /Unknown plan flow "module-only-missing"/,
      );
    });
  });

  it("emits flow metadata JSON for --list-flows --json including milestones and custom flags", () => {
    const opts = parseArgs(["--list-flows", "--json"]);
    expect(opts.listFlows).toBe(true);
    expect(opts.json).toBe(true);
    expect(opts.flows).toEqual([]);
    expect(opts.registry).not.toBeNull();

    const listed = listLiveFlowsJson();
    expect(listed).toHaveLength(LIVE_FLOWS.length);
    const chat = listed.find((flow) => flow.id === "chat");
    expect(chat).toMatchObject({
      id: "chat",
      slug: "chat",
      view: "Unified Chat & Workspace Sessions",
      scenario: "live-overview",
      requiresAdvanced: false,
      advancedReason: null,
      milestones: [],
      entryMode: "simple",
      custom: false,
    });
    expect(Array.isArray(chat.aliases)).toBe(true);
    expect(chat.defaultDurationSeconds).toBe(8);
    expect(listed.every((flow) => Array.isArray(flow.milestones))).toBe(true);
    expect(listed.every((flow) => !("run" in flow))).toBe(true);

    const customRegistry = createLiveFlowRegistry([
      { id: "chat", defaultDurationSeconds: 11, milestones: ["send message"] },
    ]);
    const chatWithCustom = listLiveFlowsJson(customRegistry).find((flow) => flow.id === "chat");
    expect(chatWithCustom).toMatchObject({
      defaultDurationSeconds: 11,
      milestones: ["send message"],
      custom: true,
    });

    expect(() => parseArgs(["--json"])).toThrow(/--json is only supported with --list-flows/);
  });
});

describe("buildBrowserSeedScript", () => {
  it("seeds Simple mode and the requested theme before the app boots", () => {
    const stored = new Map();
    const localStorage = {
      setItem(key, value) {
        stored.set(key, String(value));
      },
      removeItem(key) {
        stored.delete(key);
      },
    };
    new Function("localStorage", buildBrowserSeedScript("light"))(localStorage);
    expect(JSON.parse(stored.get("helix_settings"))).toMatchObject({
      uiMode: "simple",
      onboardingCompleted: true,
    });
    expect(stored.get("helix_theme")).toBe("light");
    expect(stored.has("helix_appearance")).toBe(false);
    expect(stored.has("helix_custom_themes")).toBe(false);
  });
});

describe("selectFramesForConstantFps", () => {
  it("holds the newest captured frame across pauses on a constant-fps timeline", () => {
    const plan = selectFramesForConstantFps({
      frameTimestampsMs: [1000, 1100, 1220, 1900],
      startMs: 1000,
      durationSeconds: 1,
      fps: 10,
    });
    expect(plan).toEqual([0, 1, 1, 2, 2, 2, 2, 2, 2, 3]);
  });

  it("handles pre-start frames and duplicates with stable ordering", () => {
    const plan = selectFramesForConstantFps({
      frameTimestampsMs: [950, 1050, 1050, 1200],
      startMs: 1000,
      durationSeconds: 0.3,
      fps: 10,
    });
    expect(plan).toEqual([0, 2, 3]);
  });

  it("holds the first frame until a late frame arrives", () => {
    const plan = selectFramesForConstantFps({
      frameTimestampsMs: [1050, 1200],
      startMs: 1000,
      durationSeconds: 0.3,
      fps: 10,
    });
    expect(plan).toEqual([0, 0, 1]);
  });

  it("rejects empty or invalid timelines", () => {
    expect(() =>
      selectFramesForConstantFps({
        frameTimestampsMs: [],
        startMs: 0,
        durationSeconds: 1,
        fps: 30,
      }),
    ).toThrow(/at least one captured frame/);
    expect(() =>
      selectFramesForConstantFps({
        frameTimestampsMs: [0],
        startMs: 0,
        durationSeconds: 0,
        fps: 30,
      }),
    ).toThrow(/positive durationSeconds/);
    expect(() =>
      selectFramesForConstantFps({
        frameTimestampsMs: [0],
        startMs: 0,
        durationSeconds: 1,
        fps: 0,
      }),
    ).toThrow(/positive fps/);
  });
});
