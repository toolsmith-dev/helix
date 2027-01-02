import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkStoryboardPlanFiles,
  formatPlanErrors,
  parseArgs,
  runCli,
  validateStoryboardPlan,
} from "./check-storyboard-plan.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-plan-check-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf-8");
  return file;
}

function captureCli(argv) {
  const logs = [];
  const errors = [];
  const code = runCli(argv, {
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });
  return { code, logs, errors };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeClipPath(dir, slug) {
  return path.join(dir, "live-clips", slug, "live-clip.mp4");
}

function makeManifest(dir, clips) {
  return {
    entryMode: "simple",
    clips: clips.map((clip) => ({
      slug: clip.slug,
      clip: clip.clip,
      relativeClipPath: `${clip.slug}/live-clip.mp4`,
      clipDurationSeconds: clip.clipDurationSeconds,
    })),
  };
}

function makeStoryboard(overrides = {}) {
  return {
    title: "Helix Promo",
    closingPhrase: "Come try the workflows now",
    theme: "dark",
    intro: { durationSeconds: 3 },
    scenes: [
      {
        id: "chat",
        view: "Unified Chat",
        caption: "Send a prompt and watch the reply.",
        narration: "Open a session and send a prompt.",
        clip: overrides.clip,
        trimStartSeconds: 0.5,
        trimEndSeconds: 8,
        durationSeconds: 7,
        zoom: { from: 1, to: 1.03, originX: 0.5, originY: 0.5 },
      },
    ],
    outro: { durationSeconds: 3 },
    music: { style: "Modern synth", tempoBpm: 118 },
    ...overrides.storyboard,
  };
}

describe("check-storyboard-plan parseArgs", () => {
  it("accepts storyboard, manifest, voiceover, voice, json, positional, and standalone --", () => {
    const opts = parseArgs([
      "--",
      "--storyboard",
      "storyboard.json",
      "--manifest=manifest.json",
      "--voiceover",
      "EDGE",
      "--voice",
      "en-US-AndrewNeural",
      "--json",
    ]);
    expect(opts.storyboard).toBe("storyboard.json");
    expect(opts.manifest).toBe("manifest.json");
    expect(opts.voiceover).toBe("edge");
    expect(opts.voice).toBe("en-US-AndrewNeural");
    expect(opts.json).toBe(true);
    expect(parseArgs(["positional.json", "--manifest", "m.json"]).storyboard).toBe(
      "positional.json",
    );
    expect(parseArgs(["--voiceover=none"]).voiceover).toBe("none");
    expect(parseArgs(["--help"]).help).toBe(true);
  });

  it("rejects missing values, invalid voiceover, and unknown arguments", () => {
    expect(() => parseArgs(["--storyboard"])).toThrow(/Missing value/);
    expect(() => parseArgs(["--manifest"])).toThrow(/Missing value/);
    expect(() => parseArgs(["--voiceover", "auto2"])).toThrow(/Invalid --voiceover/);
    expect(() => parseArgs(["--voiceover=fast"])).toThrow(/Invalid --voiceover/);
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });
});

describe("check-storyboard-plan validation", () => {
  it("accepts a valid storyboard with trims, manifest clips, and narration midpoint", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const storyboard = makeStoryboard({ clip });
    const manifest = makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]);
    const result = validateStoryboardPlan({
      storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
      manifestPath: path.join(dir, "live-clips", "manifest.json"),
      voiceoverMode: "edge",
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.scenes).toHaveLength(1);
    expect(result.scenes[0]).toMatchObject({
      id: "chat",
      clipDurationSeconds: 9,
      trimStartSeconds: 0.5,
      trimEndSeconds: 8,
      trimWindowSeconds: 7.5,
      durationSeconds: 7,
      effectiveDurationSeconds: 7,
      midpointSeconds: 4,
      midpointInsideTrim: true,
    });
    expect(result.scenes[0].narration).toMatchObject({
      words: 7,
      estimatedDurationSeconds: 7,
    });
  });

  it("rejects missing clips, missing manifest entries, and invalid trim ranges", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const missingClipResult = validateStoryboardPlan({
      storyboard: makeStoryboard({ clip: "" }),
      manifest: makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(missingClipResult.ok).toBe(false);
    expect(missingClipResult.errors.join("\n")).toMatch(/missing live clip path/);

    const unknownClip = path.join(dir, "live-clips", "unknown", "live-clip.mp4");
    const unknownResult = validateStoryboardPlan({
      storyboard: makeStoryboard({ clip: unknownClip }),
      manifest: makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.errors.join("\n")).toMatch(/not listed in the live-clips manifest/);

    const badTrims = makeStoryboard({ clip });
    badTrims.scenes[0].trimStartSeconds = 2;
    badTrims.scenes[0].trimEndSeconds = 0.5;
    const badTrimResult = validateStoryboardPlan({
      storyboard: badTrims,
      manifest: makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(badTrimResult.ok).toBe(false);
    expect(badTrimResult.errors.join("\n")).toMatch(
      /trimEndSeconds 0.5s must be greater than trimStartSeconds 2s/,
    );

    const missingTrim = makeStoryboard({ clip });
    delete missingTrim.scenes[0].trimStartSeconds;
    const missingTrimResult = validateStoryboardPlan({
      storyboard: missingTrim,
      manifest: makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(missingTrimResult.ok).toBe(false);
    expect(missingTrimResult.errors.join("\n")).toMatch(/trimStartSeconds is required/);
  });

  it("rejects trims outside the manifest clip duration and durations over the trim window", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const manifest = makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 6 }]);
    const storyboard = makeStoryboard({ clip });
    storyboard.scenes[0].trimStartSeconds = 0.5;
    storyboard.scenes[0].trimEndSeconds = 9;
    storyboard.scenes[0].durationSeconds = 4;
    storyboard.scenes[0].narration = "";
    const trimResult = validateStoryboardPlan({
      storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(trimResult.ok).toBe(false);
    expect(trimResult.errors.join("\n")).toMatch(/trimEndSeconds 9s exceeds the manifest clipDurationSeconds 6s/);

    storyboard.scenes[0].trimEndSeconds = 4;
    storyboard.scenes[0].durationSeconds = 5;
    const durationResult = validateStoryboardPlan({
      storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
    });
    expect(durationResult.ok).toBe(false);
    expect(durationResult.errors.join("\n")).toMatch(
      /Scene "chat": durationSeconds 5s exceeds trim window 0.5s-4s \(3.500s\)/,
    );
  });

  it("rejects an over-budget narration estimate with scene id, authored, estimated, and trim window", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const manifest = makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 10 }]);
    const storyboard = makeStoryboard({ clip });
    storyboard.scenes[0].trimStartSeconds = 0;
    storyboard.scenes[0].trimEndSeconds = 4;
    storyboard.scenes[0].durationSeconds = 3.5;
    storyboard.scenes[0].narration =
      "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty";
    const result = validateStoryboardPlan({
      storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
      voiceoverMode: "edge",
    });
    expect(result.ok).toBe(false);
    const message = result.errors.join("\n");
    expect(message).toContain('Scene "chat"');
    expect(message).toContain("authored 3.5s");
    expect(message).toContain("20 words at 2.4 words/sec");
    expect(message).toContain("exceeds trim window 0s-4s");
    expect(message).toMatch(/narration estimate \d+\.\d{3}s/);
    expect(message).not.toContain("\u2014");
  });

  it("fails midpoint checks on the effective narrated timeline and requires narration for edge", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const manifest = makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 5 }]);
    const storyboard = makeStoryboard({ clip });
    storyboard.scenes[0].trimStartSeconds = 1;
    storyboard.scenes[0].trimEndSeconds = 3;
    storyboard.scenes[0].durationSeconds = 2;
    storyboard.scenes[0].narration =
      "one two three four five six seven eight nine ten";
    const result = validateStoryboardPlan({
      storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
      voiceoverMode: "edge",
    });
    expect(result.ok).toBe(false);
    expect(result.scenes[0].midpointInsideTrim).toBe(false);
    expect(result.errors.join("\n")).toMatch(/effective midpoint .* falls outside trim window 1s-3s/);
    expect(result.errors.join("\n")).toMatch(/exceeds trim window 1s-3s/);

    const noNarration = makeStoryboard({ clip });
    noNarration.scenes[0].narration = "";
    const edgeResult = validateStoryboardPlan({
      storyboard: noNarration,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
      voiceoverMode: "edge",
    });
    expect(edgeResult.ok).toBe(false);
    expect(edgeResult.errors.join("\n")).toMatch(/narration is required when voiceover is edge/);

    const noneResult = validateStoryboardPlan({
      storyboard: storyboard,
      manifest,
      storyboardPath: path.join(dir, "storyboard.json"),
      voiceoverMode: "none",
    });
    expect(noneResult.ok).toBe(true);
  });
});

describe("check-storyboard-plan CLI", () => {
  it("exits 0 for a valid plan and prints a concise summary", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const storyboardPath = writeJson(
      path.join(dir, "storyboard.json"),
      makeStoryboard({ clip }),
    );
    const manifestPath = writeJson(
      path.join(dir, "live-clips", "manifest.json"),
      makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
    );
    const result = captureCli([
      "--storyboard",
      storyboardPath,
      "--manifest",
      manifestPath,
      "--voiceover",
      "edge",
    ]);
    expect(result.code).toBe(0);
    expect(result.logs).toEqual([
      "Storyboard plan OK: 1 scene(s) validated against the live-clips manifest.",
    ]);
    expect(result.errors).toEqual([]);
  });

  it("exits non-zero and supports --json for invalid plans", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const storyboard = makeStoryboard({ clip });
    storyboard.scenes[0].trimEndSeconds = 40;
    const storyboardPath = writeJson(path.join(dir, "storyboard.json"), storyboard);
    const manifestPath = writeJson(
      path.join(dir, "live-clips", "manifest.json"),
      makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 6 }]),
    );
    const human = captureCli(["--storyboard", storyboardPath, "--manifest", manifestPath]);
    expect(human.code).toBe(1);
    expect(human.logs).toEqual([]);
    expect(human.errors.join("\n")).toMatch(/Storyboard plan check failed/);
    expect(human.errors.join("\n")).toMatch(/trimEndSeconds 40s exceeds/);

    const json = captureCli([
      "--storyboard",
      storyboardPath,
      "--manifest",
      manifestPath,
      "--json",
    ]);
    expect(json.code).toBe(1);
    expect(json.errors).toEqual([]);
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCount).toBeGreaterThan(0);
    expect(parsed.scenes[0].id).toBe("chat");
  });

  it("fails clearly for missing arguments, missing files, and invalid JSON", () => {
    const missingArgs = captureCli(["--storyboard", "a.json"]);
    expect(missingArgs.code).toBe(1);
    expect(missingArgs.errors.join("\n")).toMatch(/Missing --storyboard and --manifest/);

    const dir = makeTempDir();
    const missingFile = captureCli([
      "--storyboard",
      path.join(dir, "missing.json"),
      "--manifest",
      path.join(dir, "missing-manifest.json"),
    ]);
    expect(missingFile.code).toBe(1);
    expect(missingFile.errors.join("\n")).toMatch(/file not found/);

    const invalid = path.join(dir, "invalid.json");
    fs.writeFileSync(invalid, "{not json");
    const invalidJson = captureCli([
      "--storyboard",
      invalid,
      "--manifest",
      invalid,
    ]);
    expect(invalidJson.code).toBe(1);
    expect(invalidJson.errors.join("\n")).toMatch(/Invalid/);
  });

  it("exports checkStoryboardPlanFiles and formatPlanErrors", () => {
    const dir = makeTempDir();
    const clip = makeClipPath(dir, "chat");
    const storyboardPath = writeJson(
      path.join(dir, "storyboard.json"),
      makeStoryboard({ clip }),
    );
    const manifestPath = writeJson(
      path.join(dir, "live-clips", "manifest.json"),
      makeManifest(dir, [{ slug: "chat", clip, clipDurationSeconds: 9 }]),
    );
    const result = checkStoryboardPlanFiles(storyboardPath, manifestPath, {
      voiceoverMode: "auto",
    });
    expect(result.ok).toBe(true);
    expect(formatPlanErrors(["a", "b"])).toBe("  - a\n  - b");
  });
});
