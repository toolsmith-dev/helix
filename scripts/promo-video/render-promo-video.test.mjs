import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveReviewIteration,
  buildConcatFfmpegArgs,
  buildConcatListContent,
  buildFfmpegArgs,
  buildMusicMetadata,
  buildRenderHtml,
  buildSegmentFfmpegArgs,
  buildTimeline,
  buildVoiceoverMetadata,
  cleanupStaleReviewFrames,
  computeNarratedTimeline,
  countNarrationWords,
  estimateNarratedDurationSeconds,
  estimateTtsDurationSeconds,
  isIterationArchiveDirName,
  isReviewFrameFileName,
  iterationArchiveDirName,
  makeTempOutputPath,
  normalizeStoryboard,
  parseArgs,
  parseLoudnormJson,
  planFrameChunks,
  planIterationArchive,
  promoFilenameFromTitle,
  publishRenderedFile,
  resolveMusicMode,
  resolveNarrationCacheDir,
  reviewFrameFileName,
  selectIterationArchiveDirNames,
  selectStaleReviewFrameFiles,
  summarizeFfprobe,
} from "./render-promo-video.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-video-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeScreenshot(dir, name) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Minimal PNG signature is enough for path/extension validation tests.
  fs.writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"));
  return file;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("render-promo-video parseArgs", () => {
  it("applies defaults and skips the standalone -- forwarded by pnpm", () => {
    const opts = parseArgs([
      "--",
      "--storyboard",
      "story.json",
      "--out=promo.mp4",
      "--music",
      "none",
      "--review-dir",
      "review",
      "--fps",
      "24",
      "--width=1280",
      "--height",
      "720",
    ]);
    expect(opts.storyboard).toBe("story.json");
    expect(opts.outPath).toBe("promo.mp4");
    expect(opts.music).toBe("none");
    expect(opts.reviewDir).toBe("review");
    expect(opts.fps).toBe(24);
    expect(opts.width).toBe(1280);
    expect(opts.height).toBe(720);
  });

  it("defaults to 30fps 1920x1080 auto music", () => {
    const opts = parseArgs(["--storyboard", "story.json"]);
    expect(opts.outPath).toBeNull();
    expect(opts.fps).toBe(30);
    expect(opts.width).toBe(1920);
    expect(opts.height).toBe(1080);
    expect(opts.music).toBe("auto");
    expect(opts.voiceover).toBe("none");
    expect(opts.voice).toBe("en-US-AndrewNeural");
    expect(opts.narrationRetries).toBe(7);
    expect(opts.reviewDir).toBeNull();
    expect(opts.workers).toBe(1);
    expect(opts.requireClips).toBe(false);
  });

  it("parses --workers and validates it as a positive integer", () => {
    expect(parseArgs(["--storyboard", "story.json", "--workers", "4"]).workers).toBe(4);
    expect(parseArgs(["--storyboard", "story.json", "--workers=2"]).workers).toBe(2);
    expect(() => parseArgs(["--storyboard", "story.json", "--workers", "0"])).toThrow(
      /Invalid value for --workers/,
    );
    expect(() => parseArgs(["--storyboard", "story.json", "--workers", "1.5"])).toThrow(
      /Invalid value for --workers/,
    );
    expect(() => parseArgs(["--storyboard", "story.json", "--workers"])).toThrow(
      /Missing value for --workers/,
    );
  });

  it("parses --require-clips for live-only storyboards", () => {
    expect(parseArgs(["--storyboard", "story.json"]).requireClips).toBe(false);
    expect(
      parseArgs(["--storyboard", "story.json", "--require-clips"]).requireClips,
    ).toBe(true);
  });

  it("parses --narration-retries and validates it as a non-negative integer", () => {
    expect(
      parseArgs(["--storyboard", "story.json", "--narration-retries", "6"]).narrationRetries,
    ).toBe(6);
    expect(
      parseArgs(["--storyboard", "story.json", "--narration-retries=0"]).narrationRetries,
    ).toBe(0);
    expect(parseArgs(["--storyboard", "story.json"]).narrationRetries).toBe(7);
    expect(() =>
      parseArgs(["--storyboard", "story.json", "--narration-retries", "-1"]),
    ).toThrow(/Invalid value for --narration-retries/);
    expect(() =>
      parseArgs(["--storyboard", "story.json", "--narration-retries", "1.5"]),
    ).toThrow(/Invalid value for --narration-retries/);
    expect(() =>
      parseArgs(["--storyboard", "story.json", "--narration-retries", "abc"]),
    ).toThrow(/Invalid value for --narration-retries/);
    expect(() => parseArgs(["--storyboard", "story.json", "--narration-retries"])).toThrow(
      /Missing value for --narration-retries/,
    );
  });

  it("parses --voiceover/--voice and validates them against the none|edge enum", () => {
    const edge = parseArgs([
      "--storyboard",
      "story.json",
      "--voiceover",
      "EDGE",
      "--voice",
      "en-GB-SoniaNeural",
    ]);
    expect(edge.voiceover).toBe("edge");
    expect(edge.voice).toBe("en-GB-SoniaNeural");

    const none = parseArgs(["--storyboard", "story.json", "--voiceover", "none"]);
    expect(none.voiceover).toBe("none");
    expect(none.voice).toBe("en-US-AndrewNeural");

    expect(() => parseArgs(["--storyboard", "story.json", "--voiceover", "auto"])).toThrow(
      /Invalid --voiceover/,
    );
    expect(() => parseArgs(["--storyboard", "story.json", "--voiceover", "edge", "--voice", "bad"])).toThrow(
      /Invalid Edge TTS voice ID/,
    );
    expect(() => parseArgs(["--storyboard", "story.json", "--voice"])).toThrow(
      /Missing value for --voice/,
    );
  });

  it("rejects unknown, invalid, and missing flag values", () => {
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument: --bogus/);
    expect(() => parseArgs(["--storyboard"])).toThrow(/Missing value for --storyboard/);
    expect(() => parseArgs(["--fps", "0"])).toThrow(/Invalid value for --fps/);
    expect(() => parseArgs(["--width", "321"])).toThrow(/Invalid --width/);
    expect(() => parseArgs(["--height", "239"])).toThrow(/Invalid --height/);
  });
});

describe("promoFilenameFromTitle", () => {
  it("derives the kebab-case filename from the title", () => {
    expect(
      promoFilenameFromTitle(
        "Helix Workflows — Visual DAGs, Portable YAML, Bounded Loops",
      ),
    ).toBe("helix-workflows-visual-dags-portable-yaml-bounded-loops.mp4");
  });

  it("strips accents, collapses punctuation and separators, and never emits path separators", () => {
    expect(promoFilenameFromTitle("  Café / Crème: Déjà Vu!!  ")).toBe("cafe-creme-deja-vu.mp4");
    const windowsPathTitle = promoFilenameFromTitle("C:\\Videos / My Promo -- v2");
    expect(windowsPathTitle).toBe("c-videos-my-promo-v2.mp4");
    expect(windowsPathTitle).not.toMatch(/[\\/]/);
  });

  it("falls back to helix-promo-video.mp4 when the title has no ASCII alphanumerics", () => {
    expect(promoFilenameFromTitle("")).toBe("helix-promo-video.mp4");
    expect(promoFilenameFromTitle("   —  ")).toBe("helix-promo-video.mp4");
    expect(promoFilenameFromTitle("日本語 — ビデオ")).toBe("helix-promo-video.mp4");
  });

  it("caps the slug at 60 characters, trimming on a dash boundary when possible", () => {
    const wordy = promoFilenameFromTitle(
      "aaaaaaaaaa bbbbbbbbbb cccccccccc dddddddddd eeeeeeeeee ffffffffff",
    );
    expect(wordy).toBe(
      "aaaaaaaaaa-bbbbbbbbbb-cccccccccc-dddddddddd-eeeeeeeeee.mp4",
    );
    expect(wordy.slice(0, -4).length).toBeLessThanOrEqual(60);

    const singleWord = promoFilenameFromTitle("a".repeat(70));
    expect(singleWord).toBe(`${"a".repeat(60)}.mp4`);
  });
});

describe("normalizeStoryboard", () => {
  it("normalizes camelCase and snake_case fields, resolves screenshots, and builds timeline segments", () => {
    const dir = makeTempDir();
    const shotA = writeFakeScreenshot(dir, "shots/a.png");
    const shotB = writeFakeScreenshot(dir, "shots/b.jpg");
    const storyPath = path.join(dir, "storyboard.json");
    const storyboard = normalizeStoryboard(
      {
        title: "Helix Workflows, End to End",
        closing_phrase: "Come try the workflows now",
        theme: "light",
        intro: { duration_seconds: 3 },
        scenes: [
          {
            view: "Workflow Library",
            caption: "Browse and launch every repo workflow.",
            screenshot: "shots/a.png",
            duration_seconds: 6,
            zoom: { from: 0.5, to: 1.5, origin_x: 0.25, origin_y: 0.75 },
          },
          {
            label: "Mission Control",
            caption: "Track every workstream on one board.",
            image: shotB,
            duration: 5,
          },
        ],
        outro: 4,
        music_direction: { style: "synth", tempoBpm: 118 },
      },
      storyPath,
    );

    expect(storyboard.title).toBe("Helix Workflows, End to End");
    expect(storyboard.closingPhrase).toBe("Come try the workflows now");
    expect(storyboard.theme).toBe("light");
    expect(storyboard.scenes).toHaveLength(2);
    expect(storyboard.scenes[0]).toMatchObject({
      id: "workflow-library",
      view: "Workflow Library",
      screenshot: shotA,
      durationSeconds: 6,
      zoom: { from: 0.9, to: 1.3, originX: 0.25, originY: 0.75 },
    });
    expect(storyboard.scenes[1]).toMatchObject({
      id: "mission-control",
      view: "Mission Control",
      screenshot: shotB,
      durationSeconds: 5,
      zoom: { from: 1.0, to: 1.05, originX: 0.5, originY: 0.5 },
    });
    expect(storyboard.musicDirection).toEqual({ style: "synth", tempoBpm: 118 });
    expect(storyboard.intro.narration).toBeNull();
    expect(storyboard.scenes[0].narration).toBeNull();
    expect(storyboard.outro.narration).toBeNull();

    const timeline = buildTimeline(storyboard);
    expect(timeline.introDurationSeconds).toBe(3);
    expect(timeline.outroDurationSeconds).toBe(4);
    expect(timeline.totalDurationSeconds).toBe(18);
    expect(timeline.segments.map((s) => [s.kind, s.startSeconds, s.endSeconds])).toEqual([
      ["intro", 0, 3],
      ["scene", 3, 9],
      ["scene", 9, 14],
      ["outro", 14, 18],
    ]);
  });

  it("deduplicates scene ids and defaults intro/outro durations", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyboard = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        scenes: [
          { view: "Same View", caption: "One", screenshot: shot, durationSeconds: 3 },
          { view: "Same View", caption: "Two", screenshot: shot, durationSeconds: 3 },
        ],
      },
      path.join(dir, "storyboard.json"),
    );
    expect(storyboard.theme).toBe("dark");
    expect(storyboard.intro.durationSeconds).toBe(3.5);
    expect(storyboard.outro.durationSeconds).toBe(3.5);
    expect(storyboard.scenes.map((s) => s.id)).toEqual(["same-view", "same-view-2"]);
  });

  it("normalizes optional intro/scene/outro narration fields and trims whitespace", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyboard = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        intro: { durationSeconds: 4, narration: "  Welcome to Helix.  " },
        scenes: [
          {
            view: "Workflows",
            caption: "Launch workflows.",
            narration_text: " Launch workflows visually. ",
            screenshot: shot,
            durationSeconds: 6,
          },
        ],
        outro: { durationSeconds: 4, narrationText: "Try it today." },
      },
      path.join(dir, "storyboard.json"),
    );
    expect(storyboard.intro.narration).toBe("Welcome to Helix.");
    expect(storyboard.scenes[0].narration).toBe("Launch workflows visually.");
    expect(storyboard.outro.narration).toBe("Try it today.");
    expect(() =>
      normalizeStoryboard(
        {
          title: "T",
          closingPhrase: "C",
          intro: { durationSeconds: 4, narration: 42 },
          scenes: [{ view: "V", caption: "C", screenshot: shot, durationSeconds: 4 }],
        },
        path.join(dir, "storyboard.json"),
      ),
    ).toThrow(/narration must be a string/);
  });

  it("sanitizes em-dashes and en-dashes in title, closing phrase, views, captions, and narration", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyboard = normalizeStoryboard(
      {
        title: "Helix Workflows \u2014 Visual DAGs",
        closingPhrase: "Try Helix \u2013 today",
        intro: { durationSeconds: 4, narration: "Meet Helix \u2014 workflows." },
        scenes: [
          {
            view: "Workflow \u2014 Library",
            caption: "Launch \u2014 monitor \u2013 ship",
            narration: "Open the library\u2014fast.",
            screenshot: shot,
            durationSeconds: 5,
          },
        ],
        outro: { durationSeconds: 4, narration: "Try it \u2014 today." },
      },
      path.join(dir, "storyboard.json"),
    );
    expect(storyboard.title).toBe("Helix Workflows - Visual DAGs");
    expect(storyboard.closingPhrase).toBe("Try Helix - today");
    expect(storyboard.intro.narration).toBe("Meet Helix - workflows.");
    expect(storyboard.scenes[0].view).toBe("Workflow - Library");
    expect(storyboard.scenes[0].caption).toBe("Launch - monitor - ship");
    expect(storyboard.scenes[0].narration).toBe("Open the library - fast.");
    expect(storyboard.outro.narration).toBe("Try it - today.");
  });

  it("rejects missing title/closing, missing screenshots, bad durations, and non-image files", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyPath = path.join(dir, "storyboard.json");
    const baseScene = { view: "V", caption: "C", screenshot: shot, durationSeconds: 4 };

    expect(() => normalizeStoryboard({ closingPhrase: "C", scenes: [baseScene] }, storyPath)).toThrow(
      /'title'/,
    );
    expect(() =>
      normalizeStoryboard({ title: "T", close: "C", scenes: [baseScene] }, storyPath),
    ).toThrow(/closingPhrase/);
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, screenshot: "missing.png" }] },
        storyPath,
      ),
    ).toThrow(/Screenshot not found/);
    expect(() =>
      normalizeStoryboard({ title: "T", closingPhrase: "C", scenes: [] }, storyPath),
    ).toThrow(/non-empty array/);
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, caption: "  " }] },
        storyPath,
      ),
    ).toThrow(/caption/);
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, durationSeconds: 0 }] },
        storyPath,
      ),
    ).toThrow(/duration/);
    expect(() =>
      normalizeStoryboard({ title: "T", closingPhrase: "C", theme: "sepia", scenes: [baseScene] }, storyPath),
    ).toThrow(/theme/);
    const txtFile = path.join(dir, "notes.txt");
    fs.writeFileSync(txtFile, "not an image");
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, screenshot: txtFile }] },
        storyPath,
      ),
    ).toThrow(/PNG, JPEG, or WebP/);
  });
});

describe("live clip scenes", () => {
  it("normalizes clip scenes with optional trim and keeps screenshot scenes unchanged", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "shots/static.png");
    const clip = path.join(dir, "live", "demo.mp4");
    fs.mkdirSync(path.dirname(clip), { recursive: true });
    fs.writeFileSync(clip, Buffer.from("fake-mp4"));

    const storyboard = normalizeStoryboard(
      {
        title: "Helix Live: Switch Models, Keep the Context",
        closingPhrase: "Switch models without losing the thread.",
        intro: { durationSeconds: 4 },
        outro: { durationSeconds: 4 },
        scenes: [
          {
            id: "live-demo",
            view: "Live Context Switch",
            caption: "Watch a live model switch with context handoff.",
            clip: "live/demo.mp4",
            trimStartSeconds: 1.25,
            trimEndSeconds: 12.25,
            durationSeconds: 10,
            zoom: { from: 1, to: 1 },
          },
          {
            id: "static",
            view: "Static Shot",
            caption: "Existing screenshot scenes keep working.",
            screenshot: shot,
            durationSeconds: 3,
          },
        ],
      },
      path.join(dir, "storyboard.json"),
    );

    expect(storyboard.scenes[0]).toMatchObject({
      id: "live-demo",
      screenshot: null,
      clip: path.resolve(clip),
      clipStartSeconds: 1.25,
      clipEndSeconds: 12.25,
      durationSeconds: 10,
    });
    expect(storyboard.scenes[1]).toMatchObject({
      id: "static",
      screenshot: shot,
      clip: null,
      clipStartSeconds: null,
      clipEndSeconds: null,
    });

    const timeline = buildTimeline(storyboard);
    expect(timeline.segments[1]).toMatchObject({
      clip: path.resolve(clip),
      clipStartSeconds: 1.25,
      clipEndSeconds: 12.25,
      screenshot: null,
    });
    expect(timeline.segments[2]).toMatchObject({
      screenshot: shot,
      clip: null,
    });

    const html = buildRenderHtml({
      storyboard,
      timeline,
      logoDataUri: "data:image/svg+xml;base64,AA==",
      screenshotDataUris: [null, "data:image/png;base64,AA=="],
      liveFrameUrls: [
        ["live-scene-0/frame-000001.jpg", "live-scene-0/frame-000002.jpg"],
        null,
      ],
      palette: {},
      fps: 30,
      clientScript: "",
    });
    expect(html).toContain('"fps":30');
    expect(html).toContain('"liveFrames":["live-scene-0/frame-000001.jpg","live-scene-0/frame-000002.jpg"]');
    expect(html).toContain("data:image/png;base64,AA==");
  });

  it("enforces live clips when requireClips is enabled but keeps legacy screenshot validation by default", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "shots/static.png");
    const clip = path.join(dir, "live", "demo.mp4");
    fs.mkdirSync(path.dirname(clip), { recursive: true });
    fs.writeFileSync(clip, Buffer.from("fake-mp4"));
    const storyPath = path.join(dir, "storyboard.json");

    expect(() =>
      normalizeStoryboard(
        {
          title: "T",
          closingPhrase: "C",
          scenes: [
            {
              id: "static",
              view: "Static",
              caption: "C",
              screenshot: shot,
              durationSeconds: 4,
            },
          ],
        },
        storyPath,
        { requireClips: true },
      ),
    ).toThrow(/must use a live 'clip'/);

    expect(() =>
      normalizeStoryboard(
        {
          title: "T",
          closingPhrase: "C",
          scenes: [
            {
              id: "live",
              view: "Live",
              caption: "C",
              clip,
              durationSeconds: 4,
            },
            {
              id: "static",
              view: "Static",
              caption: "C",
              screenshot: shot,
              durationSeconds: 4,
            },
          ],
        },
        storyPath,
        { requireClips: true },
      ),
    ).toThrow(/must use a live 'clip'/);

    const liveOnly = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        scenes: [
          {
            id: "live",
            view: "Live",
            caption: "C",
            clip,
            durationSeconds: 4,
          },
        ],
      },
      storyPath,
      { requireClips: true },
    );
    expect(liveOnly.scenes[0].clip).toBe(path.resolve(clip));
    expect(liveOnly.scenes[0].screenshot).toBeNull();

    const thirteenClipScenes = Array.from({ length: 13 }, (_, index) => ({
      id: `live-${index + 1}`,
      view: `Live ${index + 1}`,
      caption: "Live clip scene",
      clip,
      durationSeconds: 2,
    }));
    const normalized = normalizeStoryboard(
      {
        title: "Overview",
        closingPhrase: "C",
        intro: { durationSeconds: 2 },
        outro: { durationSeconds: 2 },
        scenes: thirteenClipScenes,
      },
      storyPath,
      { requireClips: true },
    );
    expect(normalized.scenes).toHaveLength(13);
  });

  it("rejects missing clips, unsupported clip extensions, and invalid trim ranges", () => {
    const dir = makeTempDir();
    const storyPath = path.join(dir, "storyboard.json");
    const baseScene = { view: "Live", caption: "C", durationSeconds: 5 };

    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, clip: "missing.mp4" }] },
        storyPath,
      ),
    ).toThrow(/Clip not found/);

    const txt = path.join(dir, "clip.txt");
    fs.writeFileSync(txt, "not a video");
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [{ ...baseScene, clip: txt }] },
        storyPath,
      ),
    ).toThrow(/MP4, MOV, M4V, or WebM/);

    const clip = path.join(dir, "clip.mp4");
    fs.writeFileSync(clip, "fake");
    expect(() =>
      normalizeStoryboard(
        {
          title: "T",
          closingPhrase: "C",
          scenes: [{ ...baseScene, clip, trimStartSeconds: 3, trimEndSeconds: 2 }],
        },
        storyPath,
      ),
    ).toThrow(/trimEndSeconds/);
    expect(() =>
      normalizeStoryboard(
        {
          title: "T",
          closingPhrase: "C",
          scenes: [{ ...baseScene, clip, trimStartSeconds: 0, trimEndSeconds: 4 }],
        },
        storyPath,
      ),
    ).toThrow(/must fit within the clip trim range/);
    expect(() =>
      normalizeStoryboard(
        { title: "T", closingPhrase: "C", scenes: [baseScene] },
        storyPath,
      ),
    ).toThrow(/'screenshot' or 'clip'/);
  });
});

describe("buildRenderHtml text sanitization", () => {
  it("sanitizes em-dashes and en-dashes in title, closing phrase, view, and caption", () => {
    const html = buildRenderHtml({
      storyboard: {
        title: "Helix \u2014 Visual Workflows",
        closingPhrase: "Try Helix \u2013 today",
        scenes: [
          {
            view: "Workflow \u2014 Library",
            caption: "Launch \u2014 monitor \u2013 ship",
            durationSeconds: 4,
            zoom: { from: 1, to: 1.05, originX: 0.5, originY: 0.5 },
          },
        ],
      },
      timeline: {
        totalDurationSeconds: 7,
        segments: [
          { kind: "intro", id: "intro", startSeconds: 0, endSeconds: 1.5, durationSeconds: 1.5 },
          {
            kind: "scene",
            id: "workflow-library",
            startSeconds: 1.5,
            endSeconds: 5.5,
            durationSeconds: 4,
          },
          { kind: "outro", id: "outro", startSeconds: 5.5, endSeconds: 7, durationSeconds: 1.5 },
        ],
      },
      logoDataUri: "data:image/svg+xml;base64,AA==",
      screenshotDataUris: ["data:image/png;base64,AA=="],
      palette: {},
      clientScript: "",
    });
    expect(html).not.toContain("\u2014");
    expect(html).not.toContain("\u2013");
    expect(html).toContain("Helix - Visual Workflows");
    expect(html).toContain("Try Helix - today");
    expect(html).toContain("Workflow - Library");
    expect(html).toContain("Launch - monitor - ship");
  });
});

describe("resolveMusicMode", () => {
  it("resolves auto/none and local paths relative to cwd or repo root", () => {
    const dir = makeTempDir();
    const track = path.join(dir, "bed.wav");
    fs.writeFileSync(track, "RIFF");
    expect(resolveMusicMode("auto")).toEqual({ mode: "auto", trackPath: null });
    expect(resolveMusicMode("")).toEqual({ mode: "auto", trackPath: null });
    expect(resolveMusicMode("NONE")).toEqual({ mode: "none", trackPath: null });
    expect(resolveMusicMode("bed.wav", { cwd: dir })).toEqual({
      mode: "custom",
      trackPath: path.resolve(track),
    });
    expect(() => resolveMusicMode("missing-bed.mp3", { cwd: dir, repoRoot: dir })).toThrow(
      /Custom music file not found/,
    );
  });
});

describe("buildMusicMetadata", () => {
  it("auto metadata references the dedicated promo soundtrack generator, not the Captain demo ambient bed", () => {
    const direction = { style: "Modern synth-electronic", tempoBpm: 118 };
    const auto = buildMusicMetadata({ mode: "auto", trackPath: null }, direction);
    expect(auto.mode).toBe("auto");
    expect(auto.source).toContain("scripts/promo-video/generate-promo-music.mjs");
    expect(auto.source).toMatch(/tech-forward promo soundtrack/i);
    expect(auto.source).not.toContain("generate-ambient-music");
    expect(auto.source).not.toMatch(/2-act/i);
    expect(auto.direction).toEqual(direction);

    expect(buildMusicMetadata({ mode: "none", trackPath: null }, null)).toEqual({
      mode: "none",
      source: null,
      direction: null,
    });
    const custom = buildMusicMetadata(
      { mode: "custom", trackPath: "C:/tracks/bed.mp3" },
      direction,
    );
    expect(custom).toEqual({
      mode: "custom",
      source: "C:/tracks/bed.mp3",
      direction,
    });
  });
});

describe("computeNarratedTimeline", () => {
  it("fits effective durations to TTS clips and rebuilds the timeline", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyboard = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        intro: { durationSeconds: 3, narration: "Intro." },
        scenes: [
          {
            view: "Long",
            caption: "C",
            narration: "A long line.",
            screenshot: shot,
            durationSeconds: 4,
          },
        ],
        outro: { durationSeconds: 3, narration: "Outro." },
      },
      path.join(dir, "storyboard.json"),
    );
    const clips = [
      { id: "intro", kind: "intro", text: "Intro.", textHash: "h-intro", cacheKey: "k-intro", cacheHit: false, durationSeconds: 1.2, wavPath: "intro.wav" },
      { id: "long", kind: "scene", text: "A long line.", textHash: "h-long", cacheKey: "k-long", cacheHit: true, durationSeconds: 8.0, wavPath: "long.wav" },
      { id: "outro", kind: "outro", text: "Outro.", textHash: "h-outro", cacheKey: "k-outro", cacheHit: true, durationSeconds: 2.0, wavPath: "outro.wav" },
    ];
    const result = computeNarratedTimeline(storyboard, clips);
    // intro authored 3s vs 0.25+1.2+0.35=1.8 -> 3; scene authored 4s vs 0.25+8.0+0.35=8.6 -> 8.6; outro 3s vs 2.6 -> 3.
    expect(result.storyboard.intro.durationSeconds).toBe(3);
    expect(result.storyboard.scenes[0].durationSeconds).toBe(8.6);
    expect(result.storyboard.outro.durationSeconds).toBe(3);
    expect(result.timeline.totalDurationSeconds).toBeCloseTo(14.6, 6);
    expect(result.timeline.segments.map((s) => [s.kind, s.startSeconds, s.endSeconds])).toEqual([
      ["intro", 0, 3],
      ["scene", 3, 11.6],
      ["outro", 11.6, 14.6],
    ]);
    expect(result.segments[0]).toMatchObject({
      kind: "intro",
      id: "intro",
      authoredDurationSeconds: 3,
      ttsDurationSeconds: 1.2,
      effectiveDurationSeconds: 3,
      startSeconds: 0,
      endSeconds: 3,
      clipStartSeconds: 0.25,
      clipEndSeconds: 1.45,
      truncated: false,
      textHash: "h-intro",
    });
    expect(result.segments[1]).toMatchObject({
      kind: "scene",
      id: "long",
      authoredDurationSeconds: 4,
      ttsDurationSeconds: 8,
      effectiveDurationSeconds: 8.6,
      startSeconds: 3,
      endSeconds: 11.6,
      clipStartSeconds: 3.25,
      clipEndSeconds: 11.25,
      truncated: false,
      cacheHit: true,
    });
  });

  it("rejects narration that would stretch a live clip scene past its trim window", () => {
    const dir = makeTempDir();
    const clip = path.join(dir, "live", "demo.mp4");
    fs.mkdirSync(path.dirname(clip), { recursive: true });
    fs.writeFileSync(clip, Buffer.from("fake-mp4"));
    const storyboard = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        intro: { durationSeconds: 3, narration: "Intro." },
        scenes: [
          {
            view: "Clip",
            caption: "C",
            narration: "Too long for the clip.",
            clip,
            trimStartSeconds: 0,
            trimEndSeconds: 5,
            durationSeconds: 4,
          },
        ],
        outro: { durationSeconds: 3, narration: "Outro." },
      },
      path.join(dir, "storyboard.json"),
    );
    const clips = [
      { durationSeconds: 1.2 },
      { durationSeconds: 4.5 }, // 0.25 + 4.5 + 0.35 = 5.1s > 5.0s trim window
      { durationSeconds: 1.0 },
    ];
    expect(() => computeNarratedTimeline(storyboard, clips)).toThrow(/trim window/);
    clips[1].durationSeconds = 4.0; // 0.25 + 4.0 + 0.35 = 4.6s fits inside 5.0s
    const result = computeNarratedTimeline(storyboard, clips);
    expect(result.storyboard.scenes[0].durationSeconds).toBe(4.6);
    expect(result.segments[1].effectiveDurationSeconds).toBe(4.6);
  });

  it("rejects mismatched clip counts and effective totals over the 240s cap", () => {
    const dir = makeTempDir();
    const shot = writeFakeScreenshot(dir, "a.png");
    const storyboard = normalizeStoryboard(
      {
        title: "T",
        closingPhrase: "C",
        scenes: [{ view: "V", caption: "C", screenshot: shot, durationSeconds: 4 }],
      },
      path.join(dir, "storyboard.json"),
    );
    expect(() => computeNarratedTimeline(storyboard, [])).toThrow(/requires 3 clips/);
    const longClips = [
      { durationSeconds: 1 },
      { durationSeconds: 250 },
      { durationSeconds: 1 },
    ];
    expect(() => computeNarratedTimeline(storyboard, longClips)).toThrow(/exceeds the 240s limit/);
  });
});

describe("buildVoiceoverMetadata", () => {
  it("records mode, voice, timing segments, and audio details", () => {
    const meta = buildVoiceoverMetadata({
      voice: "en-US-AndrewNeural",
      cacheDir: "review/narration-cache",
      totalNarratedDurationSeconds: 12.5,
      totalDurationSeconds: 18,
      segments: [{ kind: "intro", id: "intro", text: "Hi", textHash: "abc", truncated: false }],
      audio: { stream: { codec: "aac" }, loudness: { integratedLufs: -16 } },
    });
    expect(meta).toMatchObject({
      mode: "edge",
      voice: "en-US-AndrewNeural",
      rate: "+0%",
      leadInSeconds: 0.25,
      tailSeconds: 0.35,
      cacheDir: "review/narration-cache",
      totalNarratedDurationSeconds: 12.5,
      totalDurationSeconds: 18,
      segments: [{ kind: "intro", id: "intro", text: "Hi", textHash: "abc", truncated: false }],
      audio: { stream: { codec: "aac" }, loudness: { integratedLufs: -16 } },
    });
  });
});

describe("resolveNarrationCacheDir", () => {
  it("uses the review dir cache when available and a temp cache otherwise", () => {
    expect(resolveNarrationCacheDir(path.join("run", "review"))).toBe(
      path.join("run", "review", "narration-cache"),
    );
    const fallback = resolveNarrationCacheDir(null);
    expect(path.basename(fallback)).toBe("helix-promo-narration-cache");
    expect(fallback).not.toContain("helix-acp");
  });
});

describe("parseLoudnormJson", () => {
  it("parses the loudnorm JSON summary from ffmpeg stderr", () => {
    const stderr = `[Parsed_loudnorm_0 @ 000] \n{\n\t"input_i" : "-16.42",\n\t"input_tp" : "-1.08",\n\t"input_lra" : "4.20",\n\t"input_thresh" : "-26.55",\n\t"output_i" : "-16.01",\n\t"target_offset" : "0.08"\n}\n`;
    expect(parseLoudnormJson(stderr)).toEqual({
      integratedLufs: -16.42,
      truePeakDbfs: -1.08,
      lra: 4.2,
      threshold: -26.55,
      targetOffset: 0.08,
    });
    expect(() => parseLoudnormJson("no json here")).toThrow(/No loudnorm JSON/);
  });
});

describe("buildFfmpegArgs", () => {
  it("pipes MJPEG frames into H.264 and muxes synthesized music with -shortest", () => {
    const args = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
    });
    expect(args).toContain("image2pipe");
    expect(args).toContain("mjpeg");
    expect(args.slice(args.indexOf("-i", args.indexOf("pipe:0")))).toContain("music.wav");
    expect(args).toEqual(
      expect.arrayContaining([
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-shortest",
      ]),
    );
    expect(args[args.length - 1]).toBe("out.mp4");
  });

  it("loops and fades custom tracks, and renders silent with -an when none", () => {
    const custom = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "custom",
      customTrackPath: "track.mp3",
      totalDurationSeconds: 20,
    });
    expect(custom).toEqual(
      expect.arrayContaining(["-stream_loop", "-1", "-i", "track.mp3", "-shortest"]),
    );
    const afIndex = custom.indexOf("-af");
    expect(custom[afIndex + 1]).toContain("afade=t=in:st=0:d=0.8");
    expect(custom[afIndex + 1]).toContain("afade=t=out:st=18.40:d=1.5");

    const silent = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "none",
      totalDurationSeconds: 20,
    });
    expect(silent).toContain("-an");
    expect(silent).not.toContain("-c:a");
    // Only the video stream is mapped; there is no audio input stream.
    expect(silent.filter((a) => a === "-map")).toHaveLength(1);
    expect(silent[silent.indexOf("-map") + 1]).toBe("0:v:0");
  });

  it("keeps voiceover=none byte-for-byte identical to the legacy argument list", () => {
    const legacyAuto = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
    });
    const noneExplicit = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
      voiceoverMode: "none",
      narrationWavPath: "should-be-ignored.wav",
    });
    expect(noneExplicit).toEqual(legacyAuto);
    const legacySilent = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "none",
      totalDurationSeconds: 20,
    });
    const noneSilent = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "none",
      totalDurationSeconds: 20,
      voiceoverMode: "none",
      narrationWavPath: "should-be-ignored.wav",
    });
    expect(noneSilent).toEqual(legacySilent);
  });

  it("adds narration + music as separate inputs and ducks music under speech with sidechaincompress", () => {
    const args = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
      voiceoverMode: "edge",
      narrationWavPath: "narration.wav",
    });
    const inputs = args.flatMap((token, index) => (token === "-i" ? [args[index + 1]] : []));
    expect(inputs).toEqual(["pipe:0", "music.wav", "narration.wav"]);
    const filterIdx = args.indexOf("-filter_complex");
    expect(filterIdx).toBeGreaterThan(-1);
    const filter = args[filterIdx + 1];
    expect(filter).toContain("[1:a]aresample=48000,volume=0.035[music]");
    expect(filter).toContain("[2:a]aresample=48000,asplit=2[voice][sidechain]");
    expect(filter).toContain("sidechaincompress=");
    expect(filter).toContain(
      "[music][sidechain]sidechaincompress=threshold=0.01:ratio=20:attack=5:release=400:makeup=1[ducked]",
    );
    expect(filter).toContain("amix=inputs=2");
    expect(filter).toContain("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(args).toEqual(
      expect.arrayContaining(["-map", "0:v:0", "-map", "[aout]", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-shortest"]),
    );
    expect(args[args.length - 1]).toBe("out.mp4");
  });

  it("supports voiceover=edge with music=none as a voice-only render", () => {
    const args = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "none",
      totalDurationSeconds: 20,
      voiceoverMode: "edge",
      narrationWavPath: "narration.wav",
    });
    const inputs = args.flatMap((token, index) => (token === "-i" ? [args[index + 1]] : []));
    expect(inputs).toEqual(["pipe:0", "narration.wav"]);
    expect(args).not.toContain("-filter_complex");
    expect(args).not.toContain("sidechaincompress");
    expect(args).not.toContain("-an");
    const afIdx = args.indexOf("-af");
    expect(afIdx).toBeGreaterThan(-1);
    expect(args[afIdx + 1]).toBe("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(args).toEqual(
      expect.arrayContaining(["-map", "0:v:0", "-map", "1:a:0", "-ar", "48000", "-c:a", "aac", "-shortest"]),
    );
  });

  it("fades custom tracks before ducking them under narration", () => {
    const args = buildFfmpegArgs({
      fps: 30,
      outPath: "out.mp4",
      musicMode: "custom",
      customTrackPath: "track.mp3",
      totalDurationSeconds: 20,
      voiceoverMode: "edge",
      narrationWavPath: "narration.wav",
    });
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toContain("afade=t=in:st=0:d=0.8,afade=t=out:st=18.40:d=1.5,volume=0.035[music]");
    expect(args).toEqual(expect.arrayContaining(["-stream_loop", "-1", "-i", "track.mp3"]));
    expect(() =>
      buildFfmpegArgs({
        fps: 30,
        outPath: "out.mp4",
        musicMode: "none",
        totalDurationSeconds: 20,
        voiceoverMode: "edge",
      }),
    ).toThrow(/narrationWavPath is required/);
    expect(() =>
      buildFfmpegArgs({
        fps: 30,
        outPath: "out.mp4",
        musicMode: "none",
        totalDurationSeconds: 20,
        voiceoverMode: "auto",
        narrationWavPath: "narration.wav",
      }),
    ).toThrow(/Invalid voiceoverMode/);
  });
});

describe("render output publishing helpers", () => {
  it("writes to a unique hidden temp file beside the canonical output", () => {
    const outPath = path.resolve("out", "promo.mp4");
    const first = makeTempOutputPath(outPath);
    const second = makeTempOutputPath(outPath);
    expect(first).not.toBe(outPath);
    expect(second).not.toBe(first);
    expect(path.dirname(first)).toBe(path.dirname(outPath));
    expect(path.basename(first)).toMatch(/^\.promo\..+\.tmp\.mp4$/);
    expect(path.extname(first)).toBe(".mp4");
  });

  it("atomically replaces the canonical output file", () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "promo.mp4");
    const tempPath = makeTempOutputPath(outPath);
    fs.writeFileSync(outPath, "old");
    fs.writeFileSync(tempPath, "new");
    publishRenderedFile(tempPath, outPath, { attempts: 1, delayMs: 0 });
    expect(fs.readFileSync(outPath, "utf-8")).toBe("new");
    expect(fs.existsSync(tempPath)).toBe(false);
  });

  it("adds the full-range to limited-range yuv420p video filter in every encode path", () => {
    for (const voiceoverMode of ["none", "edge"]) {
      const args = buildFfmpegArgs({
        fps: 30,
        outPath: "out.mp4",
        musicMode: "auto",
        musicWavPath: "music.wav",
        totalDurationSeconds: 20,
        voiceoverMode,
        narrationWavPath: "narration.wav",
      });
      const vfIndex = args.indexOf("-vf");
      expect(vfIndex).toBeGreaterThan(-1);
      expect(args[vfIndex + 1]).toBe("scale=in_range=full:out_range=tv,format=yuv420p");
      expect(vfIndex).toBeLessThan(args.indexOf("-c:v"));
    }
  });
});

describe("summarizeFfprobe", () => {
  it("extracts duration, video, and audio stream facts", () => {
    const summary = summarizeFfprobe({
      format: { duration: "18.000000", size: "1234567", bit_rate: "548698", format_name: "mov,mp4,m4a" },
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          width: 1920,
          height: 1080,
          avg_frame_rate: "30/1",
          pix_fmt: "yuv420p",
          duration: "18.000000",
        },
        {
          codec_type: "audio",
          codec_name: "aac",
          sample_rate: "44100",
          channels: 2,
          bit_rate: "192000",
        },
      ],
    });
    expect(summary.durationSeconds).toBe(18);
    expect(summary.video).toMatchObject({
      codec: "h264",
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: "yuv420p",
    });
    expect(summary.audio).toMatchObject({
      codec: "aac",
      sampleRate: 44100,
      channels: 2,
      bitRate: 192000,
    });
  });

  it("reports null audio for silent renders", () => {
    const summary = summarizeFfprobe({
      format: { duration: "5.0", size: "1000", bit_rate: "1600" },
      streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30/1" }],
    });
    expect(summary.audio).toBeNull();
  });
});

describe("planFrameChunks", () => {
  it("splits frames into balanced contiguous ranges covering 0..totalFrames-1", () => {
    const chunks = planFrameChunks(100, 3);
    expect(chunks).toEqual([
      { index: 0, startFrame: 0, endFrame: 34, frameCount: 34 },
      { index: 1, startFrame: 34, endFrame: 67, frameCount: 33 },
      { index: 2, startFrame: 67, endFrame: 100, frameCount: 33 },
    ]);
    const covered = chunks.flatMap((chunk) =>
      Array.from({ length: chunk.frameCount }, (_, offset) => chunk.startFrame + offset),
    );
    expect(covered).toEqual(Array.from({ length: 100 }, (_, index) => index));
  });

  it("keeps a single frame range when workers=1", () => {
    expect(planFrameChunks(4588, 1)).toEqual([
      { index: 0, startFrame: 0, endFrame: 4588, frameCount: 4588 },
    ]);
  });

  it("returns one-frame chunks when totalFrames is smaller than workers", () => {
    expect(planFrameChunks(2, 5)).toEqual([
      { index: 0, startFrame: 0, endFrame: 1, frameCount: 1 },
      { index: 1, startFrame: 1, endFrame: 2, frameCount: 1 },
    ]);
    expect(planFrameChunks(1, 4)).toEqual([
      { index: 0, startFrame: 0, endFrame: 1, frameCount: 1 },
    ]);
  });

  it("rejects non-positive or non-integer inputs", () => {
    expect(() => planFrameChunks(0, 2)).toThrow(/totalFrames/);
    expect(() => planFrameChunks(10, 0)).toThrow(/workers/);
    expect(() => planFrameChunks(10, 2.5)).toThrow(/workers/);
  });
});

describe("narration duration estimation helpers", () => {
  it("counts words and estimates TTS duration at the configured words per second", () => {
    expect(countNarrationWords("  one two  three\n")).toBe(3);
    expect(countNarrationWords("")).toBe(0);
    expect(countNarrationWords(null)).toBe(0);
    expect(estimateTtsDurationSeconds("one two three four")).toBeCloseTo(4 / 2.4, 6);
    expect(estimateTtsDurationSeconds("")).toBe(0);
  });

  it("fits effective duration to the estimate plus lead-in and tail", () => {
    const short = estimateNarratedDurationSeconds(4, "one two three four");
    expect(short.usesNarration).toBe(true);
    expect(short.wordCount).toBe(4);
    expect(short.estimatedDurationSeconds).toBe(4);
    const long = estimateNarratedDurationSeconds(
      2,
      "one two three four five six seven eight nine ten",
    );
    expect(long.wordCount).toBe(10);
    expect(long.estimatedTtsDurationSeconds).toBeCloseTo(10 / 2.4, 3);
    expect(long.minDurationSeconds).toBeCloseTo(4.767, 3);
    expect(long.estimatedDurationSeconds).toBeCloseTo(4.767, 3);
    const none = estimateNarratedDurationSeconds(3, "   ");
    expect(none.usesNarration).toBe(false);
    expect(none.estimatedDurationSeconds).toBe(3);
  });
});

describe("parallel render ffmpeg helpers", () => {
  it("builds video-only segment args with the same H.264 params and closed GOP markers", () => {
    const args = buildSegmentFfmpegArgs({ fps: 30, outPath: "segment-01.mp4" });
    expect(args).toEqual(
      expect.arrayContaining([
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-framerate",
        "30",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "30",
        "-x264-params",
        "open-gop=0",
        "-force_key_frames",
        "expr:eq(n,0)",
        "-an",
      ]),
    );
    const vfIndex = args.indexOf("-vf");
    expect(args[vfIndex + 1]).toBe("scale=in_range=full:out_range=tv,format=yuv420p");
    expect(args[args.length - 1]).toBe("segment-01.mp4");
  });

  it("writes concat list entries with forward-slash paths", () => {
    const segment = path.join("tmp", "segments", "segment-01.mp4");
    const content = buildConcatListContent([segment]);
    expect(content).toBe(`file '${path.resolve(segment).replace(/\\/g, "/")}'\n`);
    expect(() => buildConcatListContent([])).toThrow(/at least one segment/);
  });

  it("concats segments with stream copy and muxes auto music like the single-worker path", () => {
    const args = buildConcatFfmpegArgs({
      outPath: "out.mp4",
      concatListPath: "concat.txt",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        "concat.txt",
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
      ]),
    );
    expect(args).not.toContain("-vf");
    expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
    expect(args[args.length - 1]).toBe("out.mp4");
  });

  it("keeps the edge narration ducking filter complex in the concat pass", () => {
    const args = buildConcatFfmpegArgs({
      outPath: "out.mp4",
      concatListPath: "concat.txt",
      musicMode: "auto",
      musicWavPath: "music.wav",
      totalDurationSeconds: 20,
      voiceoverMode: "edge",
      narrationWavPath: "narration.wav",
    });
    const inputs = args.flatMap((token, index) => (token === "-i" ? [args[index + 1]] : []));
    expect(inputs).toEqual(["concat.txt", "music.wav", "narration.wav"]);
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toContain("[1:a]aresample=48000,volume=0.035[music]");
    expect(filter).toContain("[2:a]aresample=48000,asplit=2[voice][sidechain]");
    expect(filter).toContain(
      "[music][sidechain]sidechaincompress=threshold=0.01:ratio=20:attack=5:release=400:makeup=1[ducked]",
    );
    expect(filter).toContain("amix=inputs=2");
    expect(filter).toContain("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(args).toEqual(
      expect.arrayContaining([
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-ar",
        "48000",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
      ]),
    );
  });

  it("supports silent and voice-only concat muxes", () => {
    const silent = buildConcatFfmpegArgs({
      outPath: "out.mp4",
      concatListPath: "concat.txt",
      musicMode: "none",
      totalDurationSeconds: 20,
    });
    expect(silent).toEqual(expect.arrayContaining(["-c:v", "copy", "-an"]));
    expect(silent).not.toContain("-c:a");

    const voiceOnly = buildConcatFfmpegArgs({
      outPath: "out.mp4",
      concatListPath: "concat.txt",
      musicMode: "none",
      totalDurationSeconds: 20,
      voiceoverMode: "edge",
      narrationWavPath: "narration.wav",
    });
    expect(voiceOnly).toEqual(
      expect.arrayContaining([
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-af",
        "loudnorm=I=-16:TP=-1.5:LRA=11",
        "-ar",
        "48000",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
      ]),
    );
  });
});

describe("review hygiene helpers", () => {
  it("matches only frame-*.png review frame names and names frames deterministically", () => {
    expect(isReviewFrameFileName("frame-01-intro.png")).toBe(true);
    expect(isReviewFrameFileName("frame-01.png")).toBe(true);
    expect(isReviewFrameFileName("contact-sheet.png")).toBe(false);
    expect(isReviewFrameFileName("frame-01-intro.png.bak")).toBe(false);
    expect(isReviewFrameFileName("my-frame-01.png")).toBe(false);
    expect(
      selectStaleReviewFrameFiles([
        "frame-02-b.png",
        "contact-sheet.png",
        "frame-01-a.png",
        "notes.txt",
      ]),
    ).toEqual(["frame-01-a.png", "frame-02-b.png"]);
    expect(reviewFrameFileName(0, "Intro")).toBe("frame-01-intro.png");
    expect(reviewFrameFileName(16, "Workflows: Library & Visual Editor")).toBe(
      "frame-17-workflows-library-visual-editor.png",
    );
  });

  it("removes only stale frame-*.png files from the frames directory", () => {
    const dir = makeTempDir();
    const framesDir = path.join(dir, "frames");
    fs.mkdirSync(framesDir);
    for (const name of [
      "frame-01-old.png",
      "frame-17-workflows-live-run.png",
      "contact-sheet.png",
      "keep.jpg",
      "frame-old.png.txt",
    ]) {
      fs.writeFileSync(path.join(framesDir, name), "x");
    }
    fs.mkdirSync(path.join(framesDir, "frame-dir.png"));
    expect(cleanupStaleReviewFrames(framesDir)).toEqual([
      "frame-01-old.png",
      "frame-17-workflows-live-run.png",
    ]);
    expect(fs.readdirSync(framesDir).sort()).toEqual([
      "contact-sheet.png",
      "frame-dir.png",
      "frame-old.png.txt",
      "keep.jpg",
    ]);
    expect(cleanupStaleReviewFrames(path.join(dir, "missing"))).toEqual([]);
  });

  it("names and orders iteration archive directories", () => {
    expect(iterationArchiveDirName(1)).toBe("iteration-1");
    expect(iterationArchiveDirName(12)).toBe("iteration-12");
    expect(() => iterationArchiveDirName(0)).toThrow(/positive integer/);
    expect(isIterationArchiveDirName("iteration-2")).toBe(true);
    expect(isIterationArchiveDirName("archive-1")).toBe(false);
    expect(
      selectIterationArchiveDirNames(["iteration-2", "other", "iteration-1"]),
    ).toEqual(["iteration-1", "iteration-2"]);
  });

  it("plans archive numbers and metadata iteration numbers", () => {
    expect(planIterationArchive()).toEqual({
      shouldArchive: false,
      archiveNumber: 1,
      archiveDirName: "iteration-1",
      iterationNumber: 1,
    });
    expect(
      planIterationArchive({
        hasExistingMetadata: true,
        existingMetadataIteration: 1,
        existingArchiveDirNames: [],
      }),
    ).toEqual({
      shouldArchive: true,
      archiveNumber: 1,
      archiveDirName: "iteration-1",
      iterationNumber: 2,
    });
    expect(
      planIterationArchive({
        hasExistingMetadata: true,
        existingMetadataIteration: 2,
        existingArchiveDirNames: ["iteration-1"],
      }),
    ).toEqual({
      shouldArchive: true,
      archiveNumber: 2,
      archiveDirName: "iteration-2",
      iterationNumber: 3,
    });
  });

  it("archives metadata.json plus storyboard.json and never copies the MP4", () => {
    const dir = makeTempDir();
    const reviewDir = path.join(dir, "review");
    fs.mkdirSync(reviewDir);
    const metadataPath = path.join(reviewDir, "metadata.json");
    fs.writeFileSync(metadataPath, JSON.stringify({ iteration: 1, output: "video.mp4" }));
    fs.writeFileSync(path.join(reviewDir, "video.mp4"), "mp4-bytes");
    const storyboardPath = path.join(dir, "storyboard.json");
    fs.writeFileSync(storyboardPath, JSON.stringify({ title: "T" }));

    const first = archiveReviewIteration({ reviewDir, storyboardPath });
    expect(first.shouldArchive).toBe(true);
    expect(first.archiveDir).toBe(path.join(dir, "iterations", "iteration-1"));
    expect(first.iterationNumber).toBe(2);
    expect(fs.readdirSync(first.archiveDir).sort()).toEqual(["metadata.json", "storyboard.json"]);
    expect(
      JSON.parse(fs.readFileSync(path.join(first.archiveDir, "metadata.json"), "utf-8")),
    ).toEqual({ iteration: 1, output: "video.mp4" });
    expect(
      JSON.parse(fs.readFileSync(path.join(first.archiveDir, "storyboard.json"), "utf-8")),
    ).toEqual({ title: "T" });

    fs.writeFileSync(metadataPath, JSON.stringify({ iteration: 2 }));
    const second = archiveReviewIteration({ reviewDir, storyboardPath });
    expect(second.archiveDirName).toBe("iteration-2");
    expect(second.iterationNumber).toBe(3);
    expect(fs.readdirSync(second.archiveDir).sort()).toEqual(["metadata.json", "storyboard.json"]);
  });

  it("skips archiving when no review metadata exists yet", () => {
    const dir = makeTempDir();
    const reviewDir = path.join(dir, "review");
    const storyboardPath = path.join(dir, "storyboard.json");
    fs.writeFileSync(storyboardPath, "{}");
    const result = archiveReviewIteration({ reviewDir, storyboardPath });
    expect(result.shouldArchive).toBe(false);
    expect(result.archiveDir).toBeNull();
    expect(result.iterationNumber).toBe(1);
    expect(fs.existsSync(path.join(dir, "iterations"))).toBe(false);
  });
});
