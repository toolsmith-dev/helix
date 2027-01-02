import path from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_FLOWS } from "./live-demo-flows.mjs";
import {
  LIVE_CAPTURE_START_MODE,
  buildBrowserSeedScript,
  parseArgs,
  planCaptureRuns,
  selectFramesForConstantFps,
} from "./capture-live-demo.mjs";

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
