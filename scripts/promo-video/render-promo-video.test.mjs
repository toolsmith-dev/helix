import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFfmpegArgs,
  buildMusicMetadata,
  buildTimeline,
  normalizeStoryboard,
  parseArgs,
  promoFilenameFromTitle,
  resolveMusicMode,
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
    expect(opts.reviewDir).toBeNull();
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
