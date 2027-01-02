import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LEAD_IN_SECONDS,
  DEFAULT_RETRIES,
  DEFAULT_TAIL_SECONDS,
  buildNarrationTimeline,
  checkNarrationTools,
  collectNarrationSegments,
  computeEffectiveDuration,
  narrationCacheKey,
  narrationCachePaths,
  narrationTextHash,
  parseCliArgs,
  probeAudioDuration,
  readPcmWav,
  resolvePython,
  retryBackoffMs,
  runCli,
  synthesizeNarration,
  validateVoiceId,
} from "./generate-promo-narration.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-narration-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWavBuffer({ seconds, sampleRate = 48000, channels = 2, sampleValue = 1000 }) {
  const frames = Math.round(seconds * sampleRate);
  const dataSize = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames * channels; i += 1) {
    buf.writeInt16LE(sampleValue, 44 + i * 2);
  }
  return buf;
}

function writeWav(filePath, options) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, makeWavBuffer(options));
  return filePath;
}

function makeFakeRun({
  wavSeconds = 1,
  synthFailures = 0,
  emptySynthOutputs = 0,
  pythonAvailable = true,
  python3Only = false,
} = {}) {
  const state = {
    synthCalls: 0,
    conversionCalls: 0,
    ffprobeCalls: 0,
    pythonProbeCalls: 0,
    synthTexts: [],
  };
  const run = (command, args = []) => {
    if (command === "python" || command === "python3") {
      if (command === "python" && python3Only) {
        return { status: 1, stdout: "", stderr: "python not found" };
      }
      if (args.includes("-c")) {
        state.pythonProbeCalls += 1;
        if (!pythonAvailable) {
          return { status: 1, stdout: "", stderr: "ModuleNotFoundError: No module named 'edge_tts'" };
        }
        return { status: 0, stdout: "7.3.1\nC:\\Python\\python.exe\n", stderr: "" };
      }
      if (args.includes("-m") && args.includes("edge_tts") && args.includes("--help")) {
        return { status: 0, stdout: "usage: edge_tts", stderr: "" };
      }
      if (args.includes("-m") && args.includes("edge_tts")) {
        state.synthCalls += 1;
        const textIdx = args.indexOf("--text");
        if (textIdx >= 0) state.synthTexts.push(args[textIdx + 1]);
        if (state.synthCalls <= synthFailures) {
          return { status: 1, stdout: "", stderr: "transient network error" };
        }
        const outIdx = args.indexOf("--write-media");
        const outPath = args[outIdx + 1];
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        if (state.synthCalls <= synthFailures + emptySynthOutputs) {
          fs.writeFileSync(outPath, Buffer.alloc(0));
          return { status: 0, stdout: "", stderr: "" };
        }
        fs.writeFileSync(outPath, Buffer.from("fake-mp3-bytes"));
        return { status: 0, stdout: "", stderr: "" };
      }
    }
    if (command === "ffmpeg") {
      state.conversionCalls += 1;
      const outPath = args[args.length - 1];
      writeWav(outPath, { seconds: wavSeconds, sampleValue: 1200 });
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === "ffprobe") {
      state.ffprobeCalls += 1;
      const filePath = args[args.length - 1];
      const wav = readPcmWav(filePath);
      return {
        status: 0,
        stdout: `${(wav.sampleCount / wav.sampleRate).toFixed(6)}\n`,
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected command: ${command}` };
  };
  return { run, state };
}

function makeFakeSleep() {
  const delays = [];
  return {
    delays,
    sleep: (ms) => {
      delays.push(ms);
    },
  };
}

describe("validateVoiceId / narrationCacheKey", () => {
  it("accepts Microsoft Edge Neural voice IDs and rejects malformed values", () => {
    expect(validateVoiceId("en-US-AndrewNeural")).toBe("en-US-AndrewNeural");
    expect(validateVoiceId("en-GB-SoniaNeural")).toBe("en-GB-SoniaNeural");
    expect(validateVoiceId("zh-CN-liaoning-XiaobeiNeural")).toBe("zh-CN-liaoning-XiaobeiNeural");
    expect(validateVoiceId("en-US-EmmaMultilingualNeural")).toBe("en-US-EmmaMultilingualNeural");
    expect(() => validateVoiceId("")).toThrow(/required/);
    expect(() => validateVoiceId("Andrew")).toThrow(/Invalid Edge TTS voice ID/);
    expect(() => validateVoiceId("en-US-AndrewNeural; rm -rf")).toThrow(/Invalid Edge TTS voice ID/);
    expect(() => validateVoiceId("../../etc/passwd")).toThrow(/Invalid Edge TTS voice ID/);
  });

  it("builds deterministic cache keys/paths that vary with voice, rate, and text", () => {
    const base = narrationCacheKey({
      voice: "en-US-AndrewNeural",
      text: "Hello Helix.",
      rate: "+0%",
    });
    const same = narrationCacheKey({
      voice: "en-US-AndrewNeural",
      text: "  Hello Helix.  ",
      rate: "+0%",
    });
    expect(same).toBe(base);
    expect(
      narrationCacheKey({ voice: "en-US-AndrewNeural", text: "Hello Helix.", rate: "+10%" }),
    ).not.toBe(base);
    expect(
      narrationCacheKey({ voice: "en-GB-SoniaNeural", text: "Hello Helix.", rate: "+0%" }),
    ).not.toBe(base);
    expect(
      narrationCacheKey({ voice: "en-US-AndrewNeural", text: "Different text.", rate: "+0%" }),
    ).not.toBe(base);

    const dir = makeTempDir();
    const paths = narrationCachePaths(dir, {
      voice: "en-US-AndrewNeural",
      text: "Hello Helix.",
      rate: "+0%",
    });
    expect(paths.cacheKey).toBe(base);
    expect(paths.mp3Path).toBe(path.join(dir, `${base}.mp3`));
    expect(paths.wavPath).toBe(path.join(dir, `${base}.48k.wav`));
    expect(narrationTextHash("Hello Helix.")).toBe(narrationTextHash(" Hello Helix. "));
    expect(narrationTextHash("Hello Helix.")).not.toBe(narrationTextHash("Hello Helix!"));
  });
});

describe("resolvePython / checkNarrationTools / probeAudioDuration", () => {
  it("prefers python and falls back to python3", () => {
    const fake = makeFakeRun();
    expect(resolvePython({ run: fake.run })).toMatchObject({
      command: "python",
      version: "7.3.1",
    });

    const only3 = makeFakeRun({ python3Only: true });
    expect(resolvePython({ run: only3.run })).toMatchObject({ command: "python3" });
  });

  it("fails with an actionable install message when edge_tts is missing", () => {
    const fake = makeFakeRun({ pythonAvailable: false });
    expect(() => resolvePython({ run: fake.run })).toThrow(/pip install edge-tts/);
    expect(() => checkNarrationTools({ run: fake.run })).toThrow(/pip install edge-tts/);
  });

  it("verifies the edge_tts CLI module and probes audio durations", () => {
    const fake = makeFakeRun();
    expect(checkNarrationTools({ run: fake.run })).toMatchObject({
      command: "python",
      edgeTtsCliOk: true,
    });
    const dir = makeTempDir();
    const wavPath = writeWav(path.join(dir, "clip.wav"), { seconds: 1.25 });
    expect(probeAudioDuration(wavPath, { run: fake.run })).toBeCloseTo(1.25, 6);
  });
});

describe("computeEffectiveDuration / collectNarrationSegments", () => {
  it("uses the larger of authored and lead-in + TTS + tail", () => {
    expect(computeEffectiveDuration(6, 1.5)).toMatchObject({
      authoredDurationSeconds: 6,
      ttsDurationSeconds: 1.5,
      minDurationSeconds: 2.1,
      effectiveDurationSeconds: 6,
    });
    expect(computeEffectiveDuration(2, 4.25)).toMatchObject({
      minDurationSeconds: 4.85,
      effectiveDurationSeconds: 4.85,
    });
    expect(DEFAULT_LEAD_IN_SECONDS + 4.25 + DEFAULT_TAIL_SECONDS).toBe(4.85);
  });

  it("collects intro/scene/outro narration and rejects missing narration", () => {
    const segments = collectNarrationSegments({
      intro: { durationSeconds: 3, narration: "  Welcome to Helix.  " },
      scenes: [
        {
          id: "workflows",
          view: "Workflows",
          durationSeconds: 8,
          narration: "Launch workflows visually.",
        },
      ],
      outro: { duration_seconds: 4, narration_text: "Try it today." },
    });
    expect(segments).toEqual([
      { id: "intro", kind: "intro", text: "Welcome to Helix.", authoredDurationSeconds: 3 },
      {
        id: "workflows",
        kind: "scene",
        text: "Launch workflows visually.",
        authoredDurationSeconds: 8,
      },
      { id: "outro", kind: "outro", text: "Try it today.", authoredDurationSeconds: 4 },
    ]);

    expect(() =>
      collectNarrationSegments({
        intro: { durationSeconds: 3 },
        scenes: [{ id: "a", durationSeconds: 5, narration: "Scene." }],
        outro: { durationSeconds: 3, narration: "Bye." },
      }),
    ).toThrow(/Missing narration for intro/);
    expect(() =>
      collectNarrationSegments({
        intro: { durationSeconds: 3, narration: "Hi." },
        scenes: [{ id: "a", durationSeconds: 5 }],
        outro: { durationSeconds: 3, narration: "Bye." },
      }),
    ).toThrow(/Missing narration for scenes\[0\]/);
  });

  it("sanitizes em-dashes and en-dashes in collected narration text", () => {
    const segments = collectNarrationSegments({
      intro: { durationSeconds: 3, narration: "Meet Helix \u2014 workflows." },
      scenes: [
        { id: "a", durationSeconds: 5, narration: "Runs 4\u201320 seconds \u2014 fast." },
      ],
      outro: { durationSeconds: 3, narration: "Try it \u2014 today." },
    });
    expect(segments.map((segment) => segment.text)).toEqual([
      "Meet Helix - workflows.",
      "Runs 4-20 seconds - fast.",
      "Try it - today.",
    ]);
  });
});

describe("synthesizeNarration cache and retry behavior", () => {
  it("synthesizes + converts once, caches by voice+rate+text, and reuses clips on repeat", () => {
    const dir = makeTempDir();
    const cacheDir = path.join(dir, "cache");
    const fake = makeFakeRun({ wavSeconds: 1.25 });
    const segments = [
      { id: "intro", kind: "intro", text: "Welcome to Helix." },
      { id: "scene-a", kind: "scene", text: "Workflows look great." },
      { id: "outro", kind: "outro", text: "Try it today." },
    ];
    const first = synthesizeNarration({
      segments,
      voice: "en-US-AndrewNeural",
      rate: "+0%",
      cacheDir,
      run: fake.run,
    });
    expect(first.clips).toHaveLength(3);
    expect(first.clips.every((clip) => clip.cacheHit === false && clip.synthesized === true)).toBe(true);
    expect(first.clips.every((clip) => Math.abs(clip.durationSeconds - 1.25) < 1e-6)).toBe(true);
    expect(first.clips.every((clip) => fs.existsSync(clip.mp3Path) && fs.existsSync(clip.wavPath))).toBe(true);
    expect(fake.state.synthCalls).toBe(3);
    expect(fake.state.conversionCalls).toBe(3);
    expect(first.totalClipDurationSeconds).toBe(3.75);

    const second = synthesizeNarration({
      segments,
      voice: "en-US-AndrewNeural",
      rate: "+0%",
      cacheDir,
      run: fake.run,
    });
    expect(second.clips.every((clip) => clip.cacheHit === true && clip.synthesized === false)).toBe(true);
    expect(second.clips.every((clip) => clip.converted === false)).toBe(true);
    expect(fake.state.synthCalls).toBe(3);
    expect(fake.state.conversionCalls).toBe(3);
    expect(second.clips.map((clip) => clip.cacheKey)).toEqual(first.clips.map((clip) => clip.cacheKey));
  });

  it("sanitizes em-dashes and en-dashes before TTS synthesis and cache keying", () => {
    const dir = makeTempDir();
    const cacheDir = path.join(dir, "cache");
    const fake = makeFakeRun({ wavSeconds: 0.5 });
    const result = synthesizeNarration({
      segments: [
        { id: "intro", kind: "intro", text: "Meet Helix \u2014 the app \u2013 today." },
      ],
      voice: "en-US-AndrewNeural",
      rate: "+0%",
      cacheDir,
      run: fake.run,
    });
    expect(fake.state.synthTexts).toEqual(["Meet Helix - the app - today."]);
    expect(result.clips[0].text).toBe("Meet Helix - the app - today.");
    expect(result.clips[0].cacheKey).toBe(
      narrationCacheKey({
        voice: "en-US-AndrewNeural",
        text: "Meet Helix - the app - today.",
        rate: "+0%",
      }),
    );
    expect(result.clips[0].textHash).toBe(narrationTextHash("Meet Helix - the app - today."));
  });

  it("retries transient synthesis failures once with a backoff sleep", () => {
    const dir = makeTempDir();
    const fake = makeFakeRun({ synthFailures: 1, wavSeconds: 0.5 });
    const fakeSleep = makeFakeSleep();
    const result = synthesizeNarration({
      segments: [{ id: "intro", kind: "intro", text: "Retry me." }],
      cacheDir: path.join(dir, "cache"),
      run: fake.run,
      sleep: fakeSleep.sleep,
    });
    expect(fake.state.synthCalls).toBe(2);
    expect(fakeSleep.delays).toHaveLength(1);
    expect(fakeSleep.delays[0]).toBeGreaterThanOrEqual(1500);
    expect(fakeSleep.delays[0]).toBeLessThanOrEqual(1800);
    expect(result.clips[0].cacheHit).toBe(false);
    expect(result.clips[0].synthesized).toBe(true);
    expect(result.clips[0].durationSeconds).toBeCloseTo(0.5, 6);
  });

  it("throws after exhausting the default retry budget", () => {
    const dir = makeTempDir();
    const fake = makeFakeRun({ synthFailures: DEFAULT_RETRIES + 1 });
    const fakeSleep = makeFakeSleep();
    expect(() =>
      synthesizeNarration({
        segments: [{ id: "intro", kind: "intro", text: "Always fails." }],
        cacheDir: path.join(dir, "cache"),
        run: fake.run,
        sleep: fakeSleep.sleep,
      }),
    ).toThrow(new RegExp(`after ${DEFAULT_RETRIES + 1} attempts`));
    expect(fake.state.synthCalls).toBe(DEFAULT_RETRIES + 1);
    expect(fakeSleep.delays).toHaveLength(DEFAULT_RETRIES);
    expect(fakeSleep.delays[fakeSleep.delays.length - 1]).toBe(30000);
  });

  it("waits with growing exponential backoff between attempts and succeeds on the last one", () => {
    const dir = makeTempDir();
    const fake = makeFakeRun({ synthFailures: 4, wavSeconds: 0.5 });
    const fakeSleep = makeFakeSleep();
    const result = synthesizeNarration({
      segments: [{ id: "scene-a", kind: "scene", text: "Fifth time lucky." }],
      cacheDir: path.join(dir, "cache"),
      run: fake.run,
      retries: 4,
      sleep: fakeSleep.sleep,
    });
    expect(fake.state.synthCalls).toBe(5);
    expect(fakeSleep.delays).toHaveLength(4);
    expect(fakeSleep.delays[0]).toBeGreaterThanOrEqual(1500);
    expect(fakeSleep.delays[0]).toBeLessThanOrEqual(1800);
    expect(fakeSleep.delays[1]).toBeGreaterThanOrEqual(3000);
    expect(fakeSleep.delays[1]).toBeLessThanOrEqual(3600);
    expect(fakeSleep.delays[2]).toBeGreaterThanOrEqual(6000);
    expect(fakeSleep.delays[2]).toBeLessThanOrEqual(7200);
    expect(fakeSleep.delays[3]).toBeGreaterThanOrEqual(12000);
    expect(fakeSleep.delays[3]).toBeLessThanOrEqual(14400);
    for (let i = 1; i < fakeSleep.delays.length; i += 1) {
      expect(fakeSleep.delays[i]).toBeGreaterThan(fakeSleep.delays[i - 1]);
    }
    expect(result.clips[0].cacheHit).toBe(false);
    expect(result.clips[0].synthesized).toBe(true);
    expect(result.clips[0].durationSeconds).toBeCloseTo(0.5, 6);
    expect(fs.statSync(result.clips[0].mp3Path).size).toBeGreaterThan(0);
  });

  it("throws after exhausting the configured retry budget without sleeping after the last attempt", () => {
    const dir = makeTempDir();
    const fake = makeFakeRun({ synthFailures: 5 });
    const fakeSleep = makeFakeSleep();
    expect(() =>
      synthesizeNarration({
        segments: [{ id: "intro", kind: "intro", text: "Always fails." }],
        cacheDir: path.join(dir, "cache"),
        run: fake.run,
        retries: 4,
        sleep: fakeSleep.sleep,
      }),
    ).toThrow(/after 5 attempts/);
    expect(fake.state.synthCalls).toBe(5);
    expect(fakeSleep.delays).toHaveLength(4);
  });

  it("treats exit-0 empty synthesis output as a retryable failure", () => {
    const dir = makeTempDir();
    const fake = makeFakeRun({ emptySynthOutputs: 2, wavSeconds: 0.5 });
    const fakeSleep = makeFakeSleep();
    const result = synthesizeNarration({
      segments: [{ id: "intro", kind: "intro", text: "Empty first." }],
      cacheDir: path.join(dir, "cache"),
      run: fake.run,
      retries: 2,
      sleep: fakeSleep.sleep,
    });
    expect(fake.state.synthCalls).toBe(3);
    expect(fakeSleep.delays).toHaveLength(2);
    expect(result.clips[0].synthesized).toBe(true);
    expect(fs.statSync(result.clips[0].mp3Path).size).toBeGreaterThan(0);
  });

  it("computes capped exponential backoff with bounded jitter", () => {
    expect(retryBackoffMs(1, { jitter: () => 0 })).toBe(1500);
    expect(retryBackoffMs(1, { jitter: () => 1 })).toBe(1800);
    expect(retryBackoffMs(2, { jitter: () => 0 })).toBe(3000);
    expect(retryBackoffMs(3, { jitter: () => 0 })).toBe(6000);
    expect(retryBackoffMs(4, { jitter: () => 0 })).toBe(12000);
    expect(retryBackoffMs(5, { jitter: () => 0 })).toBe(24000);
    expect(retryBackoffMs(6, { jitter: () => 0 })).toBe(30000);
    expect(retryBackoffMs(10, { jitter: () => 1 })).toBe(30000);
  });

  it("rejects malformed voices before invoking Python", () => {
    const fake = makeFakeRun();
    expect(() =>
      synthesizeNarration({
        segments: [{ id: "intro", kind: "intro", text: "Hi." }],
        voice: "not-a-voice",
        cacheDir: makeTempDir(),
        run: fake.run,
      }),
    ).toThrow(/Invalid Edge TTS voice ID/);
    expect(fake.state.synthCalls).toBe(0);
  });
});

describe("buildNarrationTimeline", () => {
  it("places clips at lead-in offsets, preserves silence, and writes 48 kHz stereo WAV", () => {
    const dir = makeTempDir();
    const clipA = writeWav(path.join(dir, "a.wav"), { seconds: 0.5, sampleValue: 1000 });
    const clipB = writeWav(path.join(dir, "b.wav"), { seconds: 0.75, sampleValue: 2000 });
    const outPath = path.join(dir, "narration.wav");
    const result = buildNarrationTimeline({
      segments: [
        {
          id: "intro",
          kind: "intro",
          startSeconds: 0,
          endSeconds: 1.5,
          durationSeconds: 1.5,
          wavPath: clipA,
          text: "Intro.",
          textHash: "hash-a",
        },
        {
          id: "outro",
          kind: "outro",
          startSeconds: 1.5,
          endSeconds: 3,
          durationSeconds: 1.5,
          wavPath: clipB,
          text: "Outro.",
          textHash: "hash-b",
        },
      ],
      totalDurationSeconds: 3,
      outputPath: outPath,
    });

    expect(result.durationSeconds).toBe(3);
    expect(result.sampleRate).toBe(48000);
    expect(result.channels).toBe(2);
    expect(result.totalClipDurationSeconds).toBe(1.25);
    expect(result.segments[0]).toMatchObject({
      id: "intro",
      kind: "intro",
      startSeconds: 0,
      endSeconds: 1.5,
      clipStartSeconds: 0.25,
      clipEndSeconds: 0.75,
      trailingSilenceSeconds: 0.75,
      truncated: false,
    });
    expect(result.segments[1]).toMatchObject({
      id: "outro",
      kind: "outro",
      startSeconds: 1.5,
      endSeconds: 3,
      clipStartSeconds: 1.75,
      clipEndSeconds: 2.5,
      trailingSilenceSeconds: 0.5,
      truncated: false,
    });

    const wav = readPcmWav(outPath);
    expect(wav.sampleRate).toBe(48000);
    expect(wav.channels).toBe(2);
    expect(wav.sampleCount).toBe(3 * 48000);
    const sampleAt = (frame) => wav.data.readInt16LE(frame * 4);
    expect(sampleAt(0)).toBe(0);
    expect(sampleAt(Math.round(0.25 * 48000) - 1)).toBe(0);
    expect(sampleAt(Math.round(0.25 * 48000))).toBe(1000);
    expect(sampleAt(Math.round(0.75 * 48000) - 1)).toBe(1000);
    expect(sampleAt(Math.round(0.75 * 48000))).toBe(0);
    expect(sampleAt(Math.round(1.75 * 48000))).toBe(2000);
    expect(sampleAt(Math.round(2.5 * 48000))).toBe(0);
  });

  it("rejects clips that would be truncated past their segment end", () => {
    const dir = makeTempDir();
    const clip = writeWav(path.join(dir, "too-long.wav"), { seconds: 0.5 });
    expect(() =>
      buildNarrationTimeline({
        segments: [
          {
            id: "scene-a",
            kind: "scene",
            startSeconds: 0,
            endSeconds: 0.6,
            durationSeconds: 0.6,
            wavPath: clip,
          },
        ],
        totalDurationSeconds: 0.6,
        outputPath: path.join(dir, "out.wav"),
      }),
    ).toThrow(/truncated/);
  });
});

describe("CLI parsing and check mode", () => {
  it("parses --check, synth flags, and rejects malformed values", () => {
    expect(parseCliArgs(["--check"])).toMatchObject({ mode: "check", check: true, help: false });
    const synth = parseCliArgs([
      "--storyboard",
      "story.json",
      "--out=out.wav",
      "--voice",
      "en-GB-SoniaNeural",
      "--rate",
      "-10%",
      "--cache-dir",
      "cache",
      "--lead-in",
      "0.1",
      "--tail=0.2",
    ]);
    expect(parseCliArgs(["--storyboard", "story.json", "--ensure-cache"])).toMatchObject({
      mode: "synth",
      ensureCache: true,
    });
    expect(synth).toMatchObject({
      mode: "synth",
      storyboard: "story.json",
      outPath: "out.wav",
      voice: "en-GB-SoniaNeural",
      rate: "-10%",
      cacheDir: "cache",
      leadInSeconds: 0.1,
      tailSeconds: 0.2,
    });
    expect(() => parseCliArgs(["--bogus"])).toThrow(/Unknown argument/);
    expect(() => parseCliArgs(["--voice", "bad voice"])).toThrow(/Invalid Edge TTS voice ID/);
    expect(() => parseCliArgs(["--rate", "fast"])).toThrow(/Invalid Edge TTS rate/);
    expect(() => parseCliArgs(["--lead-in", "-1"])).toThrow(/Invalid value for --lead-in/);
    expect(() => parseCliArgs(["--out"])).toThrow(/Missing value for --out/);
  });

  it("--check exits 0 on success and 1 with a clear error when edge-tts is missing", () => {
    const logs = [];
    const okFake = makeFakeRun();
    const okCode = runCli(["--check"], {
      run: okFake.run,
      log: (line) => logs.push(line),
      error: (line) => logs.push(line),
    });
    expect(okCode).toBe(0);
    expect(logs.join("\n")).toContain("PROMO_NARRATION_CHECK_OK");
    expect(fakeNoError(okFake)).toBe(true);

    const badLogs = [];
    const badFake = makeFakeRun({ pythonAvailable: false });
    const badCode = runCli(["--check"], {
      run: badFake.run,
      log: (line) => badLogs.push(line),
      error: (line) => badLogs.push(line),
    });
    expect(badCode).toBe(1);
    expect(badLogs.join("\n")).toContain("pip install edge-tts");
  });

  it("synth mode reads a storyboard, writes a timeline-aligned WAV, and reports effective duration", () => {
    const dir = makeTempDir();
    const storyboardPath = path.join(dir, "storyboard.json");
    fs.writeFileSync(
      storyboardPath,
      JSON.stringify({
        intro: { durationSeconds: 3.5, narration: "Welcome to Helix." },
        scenes: [
          {
            id: "short-scene",
            durationSeconds: 0.5,
            narration: "A short office size scene.",
          },
        ],
        outro: { durationSeconds: 3.5, narration: "Try it today." },
      }),
    );
    const outPath = path.join(dir, "narration.wav");
    const fake = makeFakeRun({ wavSeconds: 0.5 });
    const logs = [];
    const code = runCli(
      [
        "--storyboard",
        storyboardPath,
        "--out",
        outPath,
        "--voice",
        "en-US-AndrewNeural",
        "--cache-dir",
        path.join(dir, "cache"),
      ],
      {
        run: fake.run,
        log: (line) => logs.push(line),
        error: (line) => logs.push(line),
      },
    );
    expect(code).toBe(0);
    const text = logs.join("\n");
    expect(text).toContain("PROMO_NARRATION_SYNTHESIZED");
    expect(text).toContain("PROMO_NARRATION_SEGMENTS 3");
    // 0.25 lead-in + 0.5 TTS + 0.35 tail = 1.1s effective for the short scene.
    expect(text).toContain("PROMO_NARRATION_DURATION_SECONDS 8.100");
    const wav = readPcmWav(outPath);
    expect(wav.sampleRate).toBe(48000);
    expect(wav.channels).toBe(2);
    expect(wav.sampleCount).toBe(Math.round(8.1 * 48000));
  });

  it("--ensure-cache synthesizes and caches clips without requiring --out", () => {
    const dir = makeTempDir();
    const storyboardPath = path.join(dir, "storyboard.json");
    const cacheDir = path.join(dir, "cache");
    fs.writeFileSync(
      storyboardPath,
      JSON.stringify({
        intro: { durationSeconds: 3.5, narration: "Welcome to Helix." },
        scenes: [{ id: "short-scene", durationSeconds: 0.5, narration: "Scene line." }],
        outro: { durationSeconds: 3.5, narration: "Try it today." },
      }),
    );
    const fake = makeFakeRun({ wavSeconds: 0.5 });
    const logs = [];
    const args = ["--storyboard", storyboardPath, "--cache-dir", cacheDir, "--ensure-cache"];
    const firstCode = runCli(args, {
      run: fake.run,
      log: (line) => logs.push(line),
      error: (line) => logs.push(line),
    });
    expect(firstCode).toBe(0);
    expect(logs.join("\n")).toContain(
      "PROMO_NARRATION_CACHE_OK clips=3 cached=0 synthesized=3",
    );
    expect(fake.state.synthCalls).toBe(3);
    expect(fake.state.conversionCalls).toBe(3);
    expect(fs.existsSync(path.join(dir, "narration.wav"))).toBe(false);

    const secondLogs = [];
    const secondCode = runCli(args, {
      run: fake.run,
      log: (line) => secondLogs.push(line),
      error: (line) => secondLogs.push(line),
    });
    expect(secondCode).toBe(0);
    expect(secondLogs.join("\n")).toContain(
      "PROMO_NARRATION_CACHE_OK clips=3 cached=3 synthesized=0",
    );
    expect(fake.state.synthCalls).toBe(3);
  });
});

function fakeNoError(fake) {
  return fake.state.pythonProbeCalls > 0 && fake.state.synthCalls === 0;
}
