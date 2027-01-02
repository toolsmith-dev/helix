#!/usr/bin/env node
/**
 * Edge TTS narration generator for Helix Feature Promo Videos.
 *
 * Zero Node dependencies: locates Python (`python`, then `python3`), invokes
 * `python -m edge_tts` to synthesize each narrated segment to MP3, caches
 * clips by a hash of voice + rate + text so unchanged review iterations do not
 * re-call the online TTS service, converts clips to 48 kHz stereo PCM WAV via
 * ffmpeg, probes exact durations with ffprobe, and assembles a timeline-aligned
 * narration WAV with a 0.25 s lead-in and 0.35 s tail per segment.
 *
 * CLI:
 *   node scripts/promo-video/generate-promo-narration.mjs --check
 *   node scripts/promo-video/generate-promo-narration.mjs \
 *     --storyboard <storyboard.json> --out <narration.wav> \
 *     [--voice en-US-AndrewNeural] [--rate +0%] [--cache-dir <dir>]
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizePromoText } from "./promo-text.mjs";

export const DEFAULT_VOICE = "en-US-AndrewNeural";
export const DEFAULT_RATE = "+0%";
export const DEFAULT_SAMPLE_RATE = 48000;
export const DEFAULT_CHANNELS = 2;
export const DEFAULT_LEAD_IN_SECONDS = 0.25;
export const DEFAULT_TAIL_SECONDS = 0.35;
export const MAX_NARRATION_TOTAL_SECONDS = 240;
export const DEFAULT_RETRIES = 7;
export const RETRY_BACKOFF_BASE_MS = 1500;
export const RETRY_BACKOFF_MAX_MS = 30000;
const RETRY_BACKOFF_JITTER = 0.2;

const VOICE_ID_RE = /^[a-z]{2,3}-[A-Z]{2}-(?:[A-Za-z0-9]+-)*[A-Za-z0-9]*Neural$/;
const RATE_RE = /^[+-]\d{1,3}%$/;
const PYTHON_CANDIDATES = ["python", "python3"];

export function validateVoiceId(voice) {
  const value = String(voice ?? "").trim();
  if (!value) {
    throw new Error("Narration voice ID is required (for example en-US-AndrewNeural)");
  }
  if (!VOICE_ID_RE.test(value)) {
    throw new Error(
      `Invalid Edge TTS voice ID "${voice}" (expected a locale-prefixed Neural voice such as en-US-AndrewNeural)`,
    );
  }
  return value;
}

export function normalizeRate(rate = DEFAULT_RATE) {
  const value = String(rate ?? DEFAULT_RATE).trim();
  if (!RATE_RE.test(value)) {
    throw new Error(`Invalid Edge TTS rate "${rate}" (expected a signed percentage such as +0% or -10%)`);
  }
  return value;
}

export function narrationTextHash(text) {
  const value = String(text ?? "").trim();
  if (!value) throw new Error("Narration text must be a non-empty string");
  return crypto.createHash("sha256").update(value, "utf-8").digest("hex");
}

/** Deterministic cache key over voice + rate + text. */
export function narrationCacheKey({ voice, text, rate = DEFAULT_RATE }) {
  const normalizedVoice = validateVoiceId(voice);
  const normalizedRate = normalizeRate(rate);
  const normalizedText = String(text ?? "").trim();
  if (!normalizedText) throw new Error("Narration text must be a non-empty string");
  return crypto.createHash("sha256")
    .update(JSON.stringify({ v: 1, voice: normalizedVoice, rate: normalizedRate, text: normalizedText }), "utf-8")
    .digest("hex");
}

/** Deterministic cache paths for the raw MP3 clip and its 48 kHz stereo WAV conversion. */
export function narrationCachePaths(cacheDir, { voice, text, rate = DEFAULT_RATE }) {
  const cacheKey = narrationCacheKey({ voice, text, rate });
  return {
    cacheKey,
    mp3Path: path.join(cacheDir, `${cacheKey}.mp3`),
    wavPath: path.join(cacheDir, `${cacheKey}.48k.wav`),
  };
}

export function defaultNarrationCacheDir() {
  return path.join(os.tmpdir(), "helix-promo-narration-cache");
}

function defaultRun(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function commandMissing(result) {
  return Boolean(result?.error);
}

/** Synchronous sleep used between TTS attempts (the surrounding pipeline is spawnSync). */
export function defaultSleep(ms) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(delay));
}

/**
 * Delay before retrying after failed attempt `attempt` (1-based): 1.5s base,
 * doubling each attempt, with 0-20% jitter, capped at 30s.
 */
export function retryBackoffMs(
  attempt,
  {
    baseMs = RETRY_BACKOFF_BASE_MS,
    maxMs = RETRY_BACKOFF_MAX_MS,
    jitter = Math.random,
  } = {},
) {
  const exponent = Math.max(0, Number(attempt) - 1);
  const raw = baseMs * 2 ** exponent * (1 + jitter() * RETRY_BACKOFF_JITTER);
  return Math.min(maxMs, Math.round(raw));
}

function failureDetail(result) {
  if (result?.error) return result.error.message || String(result.error);
  const stderr = String(result?.stderr ?? "").trim();
  const stdout = String(result?.stdout ?? "").trim();
  return stderr || stdout || "no output";
}

/**
 * Resolve a Python interpreter that can import edge_tts. Checks `python` then
 * `python3` unless an explicit candidate list is supplied.
 */
export function resolvePython({
  run = defaultRun,
  candidates = PYTHON_CANDIDATES,
} = {}) {
  const failures = [];
  for (const candidate of candidates) {
    const probe = run(
      candidate,
      ["-c", "import edge_tts, sys; print(getattr(edge_tts, '__version__', 'unknown')); print(sys.executable)"],
      { encoding: "utf-8" },
    );
    if (!commandMissing(probe) && probe.status === 0) {
      const lines = String(probe.stdout ?? "").trim().split(/\r?\n/);
      return {
        command: candidate,
        version: lines[0] || "unknown",
        executable: lines[1] || candidate,
      };
    }
    failures.push(`${candidate}: ${failureDetail(probe)}`);
  }
  throw new Error(
    `Edge TTS is not available in Python. Install it with "python -m pip install edge-tts" and retry. ` +
      `Checked: ${failures.join("; ")}`,
  );
}

/** Resolve Python and verify the edge_tts CLI module runs (`python -m edge_tts --help`). */
export function checkNarrationTools({ run = defaultRun } = {}) {
  const python = resolvePython({ run });
  const help = run(python.command, ["-m", "edge_tts", "--help"], { encoding: "utf-8" });
  if (commandMissing(help) || help.status !== 0) {
    throw new Error(
      `Python at "${python.command}" can import edge_tts but "python -m edge_tts --help" failed: ${failureDetail(help)}`,
    );
  }
  return { ...python, edgeTtsCliOk: true };
}

/** Probe an audio file's exact duration in seconds with ffprobe. */
export function probeAudioDuration(filePath, { ffprobe = "ffprobe", run = defaultRun } = {}) {
  const res = run(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { encoding: "utf-8" },
  );
  if (commandMissing(res)) {
    throw new Error(`ffprobe is required in PATH: ${res.error?.message || res.error}`);
  }
  if (res.status !== 0) {
    throw new Error(`ffprobe failed on ${filePath}: ${failureDetail(res)}`);
  }
  const duration = Number(String(res.stdout ?? "").trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`ffprobe returned an invalid duration for ${filePath}: "${String(res.stdout ?? "").trim()}"`);
  }
  return duration;
}

/** Convert a synthesized MP3 clip into 48 kHz stereo 16-bit PCM WAV. */
export function convertClipToStereoWav({
  inputPath,
  outputPath,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
  ffmpeg = "ffmpeg",
  run = defaultRun,
}) {
  const res = run(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      inputPath,
      "-ar",
      String(sampleRate),
      "-ac",
      String(channels),
      "-c:a",
      "pcm_s16le",
      outputPath,
    ],
    { encoding: "utf-8" },
  );
  if (commandMissing(res)) {
    throw new Error(`ffmpeg is required in PATH: ${res.error?.message || res.error}`);
  }
  if (res.status !== 0 || !fs.existsSync(outputPath) || fs.statSync(outputPath).size <= 44) {
    throw new Error(`Failed to convert narration clip "${inputPath}": ${failureDetail(res)}`);
  }
  return outputPath;
}

function synthesizeClipToFile({
  pythonCommand,
  voice,
  rate,
  text,
  outputPath,
  run,
  retries = DEFAULT_RETRIES,
  sleep = defaultSleep,
  label = "segment",
}) {
  const attempts = Math.max(1, 1 + (Number.isInteger(retries) ? retries : 1));
  let lastDetail = "unknown error";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const uniqueSuffix = `.tmp-${process.pid}-${Date.now()}-${attempt}`;
    const tempPath = /\.mp3$/i.test(outputPath)
      ? outputPath.replace(/\.mp3$/i, `${uniqueSuffix}.mp3`)
      : `${outputPath}${uniqueSuffix}.mp3`;
    try {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
      const res = run(
        pythonCommand,
        [
          "-m",
          "edge_tts",
          "--voice",
          voice,
          "--rate",
          rate,
          "--text",
          text,
          "--write-media",
          tempPath,
        ],
        { encoding: "utf-8" },
      );
      if (!commandMissing(res) && res.status === 0 && fs.existsSync(tempPath) && fs.statSync(tempPath).size > 0) {
        fs.renameSync(tempPath, outputPath);
        return attempt;
      }
      lastDetail = commandMissing(res) ? res.error?.message || String(res.error) : failureDetail(res);
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
    }
    if (attempt < attempts) {
      sleep(retryBackoffMs(attempt));
    }
  }
  throw new Error(
    `Edge TTS synthesis failed for ${label} after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${lastDetail}`,
  );
}

/**
 * Compute an effective segment duration that fits the narration clip plus its
 * lead-in and tail: max(authored, leadIn + ttsDuration + tail). Rounded up to
 * the nearest millisecond so the clip always fits.
 */
export function computeEffectiveDuration(
  authoredDurationSeconds,
  ttsDurationSeconds,
  {
    leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
    tailSeconds = DEFAULT_TAIL_SECONDS,
  } = {},
) {
  if (!Number.isFinite(authoredDurationSeconds) || authoredDurationSeconds <= 0) {
    throw new Error(`authoredDurationSeconds must be a positive number (got ${authoredDurationSeconds})`);
  }
  if (!Number.isFinite(ttsDurationSeconds) || ttsDurationSeconds <= 0) {
    throw new Error(`ttsDurationSeconds must be a positive number (got ${ttsDurationSeconds})`);
  }
  const minDurationSeconds = leadInSeconds + ttsDurationSeconds + tailSeconds;
  const roundedMin = Math.ceil((minDurationSeconds - 1e-9) * 1000) / 1000;
  const effectiveDurationSeconds = Math.max(authoredDurationSeconds, roundedMin);
  return {
    authoredDurationSeconds,
    ttsDurationSeconds,
    minDurationSeconds: roundedMin,
    effectiveDurationSeconds,
  };
}

/**
 * Read narration segments from a raw or normalized storyboard. Requires a
 * non-empty narration string on intro, every scene, and outro when
 * `requireAll` is true.
 */
export function collectNarrationSegments(
  storyboard,
  {
    requireAll = true,
    defaultIntroSeconds = 3.5,
    defaultOutroSeconds = 3.5,
  } = {},
) {
  const readNarration = (raw) => {
    const value = raw?.narration ?? raw?.narrationText ?? raw?.narration_text;
    return typeof value === "string" ? sanitizePromoText(value).trim() : "";
  };
  const readDuration = (raw, label, fallback) => {
    if (raw === undefined || raw === null) {
      if (fallback !== undefined) return fallback;
      throw new Error(`${label} must include a duration`);
    }
    const container = typeof raw === "number" ? { durationSeconds: raw } : raw;
    const value = container.durationSeconds ?? container.duration_seconds ?? container.duration ?? container.seconds;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      if (fallback !== undefined && value === undefined) return fallback;
      throw new Error(`${label} must have a positive duration`);
    }
    return value;
  };

  const segments = [];
  const intro = storyboard?.intro ?? {};
  const introText = readNarration(intro);
  if (requireAll && !introText) throw new Error("Missing narration for intro");
  segments.push({
    id: "intro",
    kind: "intro",
    text: introText,
    authoredDurationSeconds: readDuration(intro, "Storyboard 'intro'", defaultIntroSeconds),
  });

  const scenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : [];
  if (scenes.length === 0) throw new Error("Storyboard must include at least one scene for narration");
  scenes.forEach((scene, index) => {
    const label = `scenes[${index}]`;
    const text = readNarration(scene);
    if (requireAll && !text) throw new Error(`Missing narration for ${label}`);
    const id = String(scene?.id ?? scene?.view ?? scene?.label ?? `scene-${index + 1}`).trim() || `scene-${index + 1}`;
    segments.push({
      id,
      kind: "scene",
      text,
      authoredDurationSeconds: readDuration(scene, label),
    });
  });

  const outro = storyboard?.outro ?? {};
  const outroText = readNarration(outro);
  if (requireAll && !outroText) throw new Error("Missing narration for outro");
  segments.push({
    id: "outro",
    kind: "outro",
    text: outroText,
    authoredDurationSeconds: readDuration(outro, "Storyboard 'outro'", defaultOutroSeconds),
  });

  return segments;
}

function buildWavBuffer(samples, sampleRate, channels) {
  const dataSize = samples.length * 2;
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
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

/** Read a 16-bit PCM WAV file into header facts plus its raw data slice. */
export function readPcmWav(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Not a RIFF/WAVE file: ${filePath}`);
  }
  let offset = 12;
  let fmt = null;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      dataStart = body;
      dataSize = Math.min(size, buf.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || dataStart < 0) throw new Error(`WAV file is missing fmt/data chunks: ${filePath}`);
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(
      `Expected 16-bit PCM WAV for ${filePath} (got format ${fmt.audioFormat}, ${fmt.bitsPerSample}-bit)`,
    );
  }
  const frameBytes = fmt.channels * 2;
  const sampleCount = Math.floor(dataSize / frameBytes);
  return {
    ...fmt,
    sampleCount,
    data: buf.subarray(dataStart, dataStart + sampleCount * frameBytes),
  };
}

/**
 * Assemble a timeline-aligned narration WAV. Each segment's normalized 48 kHz
 * stereo clip is mixed at `segment.startSeconds + leadInSeconds`; the output
 * spans `totalDurationSeconds`. Throws if any clip would be truncated past its
 * segment/timeline end.
 */
export function buildNarrationTimeline({
  segments,
  totalDurationSeconds,
  outputPath,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
  leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
  tailSeconds = DEFAULT_TAIL_SECONDS,
}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("Narration timeline requires at least one segment");
  }
  if (typeof totalDurationSeconds !== "number" || !Number.isFinite(totalDurationSeconds) || totalDurationSeconds <= 0) {
    throw new Error("Narration timeline requires a positive totalDurationSeconds");
  }
  if (!outputPath) throw new Error("Narration timeline requires an outputPath");

  const totalSamples = Math.ceil(totalDurationSeconds * sampleRate);
  const mixed = new Int16Array(totalSamples * channels);
  const placements = [];
  let totalClipDurationSeconds = 0;

  for (const segment of segments) {
    if (!segment || typeof segment.wavPath !== "string" || !fs.existsSync(segment.wavPath)) {
      throw new Error(`Narration clip WAV not found for segment "${segment?.id ?? "unknown"}": ${segment?.wavPath}`);
    }
    const wav = readPcmWav(segment.wavPath);
    if (wav.sampleRate !== sampleRate || wav.channels !== channels) {
      throw new Error(
        `Narration clip for "${segment.id}" must be ${sampleRate} Hz ${channels}ch (got ${wav.sampleRate} Hz ${wav.channels}ch)`,
      );
    }
    const startSeconds = Number(segment.startSeconds);
    const endSeconds = Number(segment.endSeconds ?? startSeconds + Number(segment.durationSeconds ?? 0));
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds) {
      throw new Error(`Invalid segment bounds for narration segment "${segment.id}"`);
    }
    const clipStartSeconds = startSeconds + leadInSeconds;
    const clipDurationSeconds = wav.sampleCount / sampleRate;
    const clipEndSeconds = clipStartSeconds + clipDurationSeconds;
    const allowedTailSeconds = endSeconds - clipEndSeconds;
    if (allowedTailSeconds < -0.002) {
      throw new Error(
        `Narration clip for "${segment.id}" would be truncated: clip ends at ${clipEndSeconds.toFixed(3)}s, segment ends at ${endSeconds.toFixed(3)}s`,
      );
    }
    if (clipEndSeconds > totalDurationSeconds + 0.002) {
      throw new Error(
        `Narration clip for "${segment.id}" extends past the ${totalDurationSeconds.toFixed(3)}s timeline (${clipEndSeconds.toFixed(3)}s)`,
      );
    }
    const clipStartSample = Math.round(clipStartSeconds * sampleRate);
    const clipFrames = wav.sampleCount;
    const maxFrames = totalSamples - clipStartSample;
    if (clipFrames > maxFrames) {
      throw new Error(`Narration clip for "${segment.id}" does not fit inside the timeline`);
    }
    const data = wav.data;
    for (let frame = 0; frame < clipFrames; frame += 1) {
      const targetFrame = clipStartSample + frame;
      for (let ch = 0; ch < channels; ch += 1) {
        const srcOffset = (frame * channels + ch) * 2;
        const dstIndex = targetFrame * channels + ch;
        const sampleValue = data.readInt16LE(srcOffset);
        const sum = mixed[dstIndex] + sampleValue;
        mixed[dstIndex] = sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum;
      }
    }
    totalClipDurationSeconds += clipDurationSeconds;
    placements.push({
      id: segment.id,
      kind: segment.kind,
      text: segment.text ?? null,
      textHash: segment.textHash ?? null,
      startSeconds: Number(startSeconds.toFixed(3)),
      endSeconds: Number(endSeconds.toFixed(3)),
      durationSeconds: Number((endSeconds - startSeconds).toFixed(3)),
      clipStartSeconds: Number(clipStartSeconds.toFixed(3)),
      clipEndSeconds: Number(clipEndSeconds.toFixed(3)),
      clipDurationSeconds: Number(clipDurationSeconds.toFixed(3)),
      trailingSilenceSeconds: Number(Math.max(0, allowedTailSeconds).toFixed(3)),
      tailSeconds,
      truncated: false,
      wavPath: segment.wavPath,
    });
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buildWavBuffer(mixed, sampleRate, channels));
  return {
    outputPath: path.resolve(outputPath),
    durationSeconds: Number(totalDurationSeconds.toFixed(3)),
    sampleRate,
    channels,
    leadInSeconds,
    tailSeconds,
    totalClipDurationSeconds: Number(totalClipDurationSeconds.toFixed(3)),
    segments: placements,
  };
}

/**
 * Synthesize (or reuse cached) narration clips for each segment.
 * `segments` is an array of `{ id, kind, text }`.
 */
export function synthesizeNarration({
  segments,
  voice = DEFAULT_VOICE,
  rate = DEFAULT_RATE,
  cacheDir = defaultNarrationCacheDir(),
  ffmpeg = "ffmpeg",
  ffprobe = "ffprobe",
  python = null,
  pythonCommand = null,
  run = defaultRun,
  retries = DEFAULT_RETRIES,
  sleep = defaultSleep,
  log = () => {},
}) {
  const normalizedVoice = validateVoiceId(voice);
  const normalizedRate = normalizeRate(rate);
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("synthesizeNarration requires at least one narration segment");
  }
  for (const segment of segments) {
    if (!segment || typeof segment.text !== "string" || segment.text.trim() === "") {
      throw new Error(`Narration segment "${segment?.id ?? "unknown"}" must have non-empty text`);
    }
  }
  let resolvedPython;
  if (pythonCommand || python) {
    resolvedPython = resolvePython({ run, candidates: [pythonCommand || python] });
  } else {
    resolvedPython = resolvePython({ run });
  }
  fs.mkdirSync(cacheDir, { recursive: true });

  const clips = [];
  for (const segment of segments) {
    const text = sanitizePromoText(segment.text).trim();
    const paths = narrationCachePaths(cacheDir, {
      voice: normalizedVoice,
      text,
      rate: normalizedRate,
    });
    const mp3Exists = fs.existsSync(paths.mp3Path) && fs.statSync(paths.mp3Path).size > 0;
    const wavExists = fs.existsSync(paths.wavPath) && fs.statSync(paths.wavPath).size > 44;
    const cacheHit = mp3Exists && wavExists;
    let synthesized = false;
    if (!mp3Exists) {
      synthesizeClipToFile({
        pythonCommand: resolvedPython.command,
        voice: normalizedVoice,
        rate: normalizedRate,
        text,
        outputPath: paths.mp3Path,
        run,
        retries,
        sleep,
        label: `${segment.kind ?? "segment"} "${segment.id ?? "unknown"}"`,
      });
      synthesized = true;
    }
    let converted = false;
    if (!wavExists) {
      const tempWav = paths.wavPath.replace(
        /\.wav$/i,
        `.tmp-${process.pid}-${Date.now()}.wav`,
      );
      try {
        try {
          fs.rmSync(tempWav, { force: true });
        } catch {}
        convertClipToStereoWav({
          inputPath: paths.mp3Path,
          outputPath: tempWav,
          ffmpeg,
          run,
        });
        fs.renameSync(tempWav, paths.wavPath);
        converted = true;
      } finally {
        try {
          fs.rmSync(tempWav, { force: true });
        } catch {}
      }
    }
    const durationSeconds = probeAudioDuration(paths.wavPath, { ffprobe, run });
    if (!cacheHit) {
      log(
        `PROMO_NARRATION_CLIP ${segment.kind ?? "segment"} ${segment.id ?? "unknown"} ` +
          `${synthesized ? "synthesized" : "cached-mp3"} ${converted ? "converted" : "cached-wav"} ` +
          `duration=${durationSeconds.toFixed(3)}s`,
      );
    }
    clips.push({
      id: segment.id ?? null,
      kind: segment.kind ?? null,
      text,
      textHash: narrationTextHash(text),
      cacheKey: paths.cacheKey,
      cacheHit,
      synthesized,
      converted,
      mp3Path: paths.mp3Path,
      wavPath: paths.wavPath,
      durationSeconds,
      voice: normalizedVoice,
      rate: normalizedRate,
    });
  }

  return {
    voice: normalizedVoice,
    rate: normalizedRate,
    cacheDir,
    clips,
    totalClipDurationSeconds: Number(
      clips.reduce((sum, clip) => sum + clip.durationSeconds, 0).toFixed(3),
    ),
  };
}

/**
 * Synthesize narration for a raw storyboard and assemble the effective,
 * timeline-aligned narration WAV. Used by the standalone synth CLI mode.
 */
export function synthesizeStoryboardNarration({
  storyboard,
  outputPath,
  voice = DEFAULT_VOICE,
  rate = DEFAULT_RATE,
  cacheDir = defaultNarrationCacheDir(),
  leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
  tailSeconds = DEFAULT_TAIL_SECONDS,
  ffmpeg = "ffmpeg",
  ffprobe = "ffprobe",
  run = defaultRun,
  retries = DEFAULT_RETRIES,
  sleep = defaultSleep,
  log = () => {},
}) {
  const collected = collectNarrationSegments(storyboard, { requireAll: true });
  const synth = synthesizeNarration({
    segments: collected.map((segment) => ({ id: segment.id, kind: segment.kind, text: segment.text })),
    voice,
    rate,
    cacheDir,
    ffmpeg,
    ffprobe,
    run,
    retries,
    sleep,
    log,
  });
  let cursor = 0;
  const placements = [];
  const segments = collected.map((segment, index) => {
    const clip = synth.clips[index];
    const effective = computeEffectiveDuration(segment.authoredDurationSeconds, clip.durationSeconds, {
      leadInSeconds,
      tailSeconds,
    });
    const startSeconds = cursor;
    const endSeconds = cursor + effective.effectiveDurationSeconds;
    cursor = endSeconds;
    placements.push({
      id: segment.id,
      kind: segment.kind,
      text: segment.text,
      textHash: clip.textHash,
      cacheKey: clip.cacheKey,
      cacheHit: clip.cacheHit,
      authoredDurationSeconds: effective.authoredDurationSeconds,
      ttsDurationSeconds: Number(clip.durationSeconds.toFixed(3)),
      minDurationSeconds: effective.minDurationSeconds,
      effectiveDurationSeconds: effective.effectiveDurationSeconds,
      startSeconds: Number(startSeconds.toFixed(3)),
      endSeconds: Number(endSeconds.toFixed(3)),
      durationSeconds: Number(effective.effectiveDurationSeconds.toFixed(3)),
      wavPath: clip.wavPath,
      mp3Path: clip.mp3Path,
      truncated: false,
    });
    return {
      id: segment.id,
      kind: segment.kind,
      startSeconds,
      endSeconds,
      durationSeconds: effective.effectiveDurationSeconds,
      wavPath: clip.wavPath,
      text: segment.text,
      textHash: clip.textHash,
    };
  });
  if (cursor > MAX_NARRATION_TOTAL_SECONDS) {
    throw new Error(
      `Effective narrated duration ${cursor.toFixed(1)}s exceeds the ${MAX_NARRATION_TOTAL_SECONDS}s limit`,
    );
  }
  const timeline = buildNarrationTimeline({
    segments,
    totalDurationSeconds: cursor,
    outputPath,
    leadInSeconds,
    tailSeconds,
  });
  const timelineSegments = timeline.segments.map((placement, index) => ({
    ...placements[index],
    clipStartSeconds: placement.clipStartSeconds,
    clipEndSeconds: placement.clipEndSeconds,
    clipDurationSeconds: placement.clipDurationSeconds,
    trailingSilenceSeconds: placement.trailingSilenceSeconds,
  }));
  return {
    outputPath: timeline.outputPath,
    voice: synth.voice,
    rate: synth.rate,
    cacheDir: synth.cacheDir,
    clips: synth.clips,
    segments: timelineSegments,
    totalClipDurationSeconds: synth.totalClipDurationSeconds,
    totalDurationSeconds: Number(cursor.toFixed(3)),
    sampleRate: timeline.sampleRate,
    channels: timeline.channels,
  };
}

export function narrationUsage() {
  return `Usage:
  node scripts/promo-video/generate-promo-narration.mjs --check
  node scripts/promo-video/generate-promo-narration.mjs --storyboard <storyboard.json> --out <narration.wav> [options]

Options:
  --check                   Verify Python + edge_tts are available and exit
  --storyboard <path>       Storyboard JSON with narration on intro/scenes/outro
  --out <path>              Output timeline-aligned narration WAV (synth mode)
  --ensure-cache            Synthesize only the cached clips for the storyboard and exit
                            (does not require --out or assemble the narration WAV)
  --voice <id>              Edge TTS voice ID (default: ${DEFAULT_VOICE})
  --rate <+N%>              Edge TTS speaking rate (default: ${DEFAULT_RATE})
  --cache-dir <dir>         Clip cache directory (default: ${defaultNarrationCacheDir()})
  --lead-in <seconds>       Silence before each narration clip (default: ${DEFAULT_LEAD_IN_SECONDS})
  --tail <seconds>          Reserved silence after each narration clip (default: ${DEFAULT_TAIL_SECONDS})
  -h, --help                Show this help message`;
}

export function parseCliArgs(argv) {
  const opts = {
    mode: "synth",
    check: false,
    ensureCache: false,
    storyboard: null,
    outPath: null,
    voice: DEFAULT_VOICE,
    rate: DEFAULT_RATE,
    cacheDir: null,
    leadInSeconds: DEFAULT_LEAD_IN_SECONDS,
    tailSeconds: DEFAULT_TAIL_SECONDS,
    help: false,
  };
  const nextValue = (argvList, i, flag, eqIdx) => {
    if (eqIdx !== -1) return { value: argvList[i].slice(eqIdx + 1), nextIndex: i };
    if (i + 1 >= argvList.length) throw new Error(`Missing value for ${flag}`);
    return { value: argvList[i + 1], nextIndex: i + 1 };
  };
  const parseNumber = (value, flag) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid value for ${flag}: "${value}" (expected a non-negative number)`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    switch (flag) {
      case "--check":
        opts.check = true;
        opts.mode = "check";
        break;
      case "--ensure-cache":
        opts.ensureCache = true;
        break;
      case "--storyboard": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.storyboard = value;
        i = nextIndex;
        break;
      }
      case "--out": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.outPath = value;
        i = nextIndex;
        break;
      }
      case "--voice": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.voice = validateVoiceId(value);
        i = nextIndex;
        break;
      }
      case "--rate": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.rate = normalizeRate(value);
        i = nextIndex;
        break;
      }
      case "--cache-dir": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.cacheDir = value;
        i = nextIndex;
        break;
      }
      case "--lead-in": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.leadInSeconds = parseNumber(value, flag);
        i = nextIndex;
        break;
      }
      case "--tail": {
        const { value, nextIndex } = nextValue(argv, i, flag, eqIdx);
        opts.tailSeconds = parseNumber(value, flag);
        i = nextIndex;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function runCli(
  argv,
  {
    run = defaultRun,
    log = (line) => console.log(line),
    error = (line) => console.error(line),
  } = {},
) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      log(narrationUsage());
      return 0;
    }
    if (opts.mode === "check") {
      const info = checkNarrationTools({ run });
      log(
        `PROMO_NARRATION_CHECK_OK python=${info.command} executable=${info.executable} edge_tts=${info.version}`,
      );
      return 0;
    }
    if (!opts.storyboard) {
      throw new Error("--storyboard <path> is required for synth mode (or pass --check)");
    }
    if (!opts.ensureCache && !opts.outPath) {
      throw new Error("--out <path> is required for synth mode (or pass --ensure-cache)");
    }
    const storyboardPath = path.resolve(opts.storyboard);
    if (!fs.existsSync(storyboardPath)) throw new Error(`Storyboard file not found: ${storyboardPath}`);
    let storyboard;
    try {
      storyboard = JSON.parse(fs.readFileSync(storyboardPath, "utf-8"));
    } catch (err) {
      throw new Error(`Invalid storyboard JSON at ${storyboardPath}: ${err.message}`);
    }
    if (opts.ensureCache) {
      const collected = collectNarrationSegments(storyboard, { requireAll: true });
      const synth = synthesizeNarration({
        segments: collected.map((segment) => ({
          id: segment.id,
          kind: segment.kind,
          text: segment.text,
        })),
        voice: opts.voice,
        rate: opts.rate,
        cacheDir: opts.cacheDir ?? defaultNarrationCacheDir(),
        run,
        log,
      });
      const cachedCount = synth.clips.filter((clip) => clip.cacheHit).length;
      log(
        `PROMO_NARRATION_CACHE_OK clips=${synth.clips.length} cached=${cachedCount} synthesized=${synth.clips.length - cachedCount} cache_dir=${synth.cacheDir}`,
      );
      return 0;
    }
    const result = synthesizeStoryboardNarration({
      storyboard,
      outputPath: opts.outPath,
      voice: opts.voice,
      rate: opts.rate,
      cacheDir: opts.cacheDir ?? defaultNarrationCacheDir(),
      leadInSeconds: opts.leadInSeconds,
      tailSeconds: opts.tailSeconds,
      run,
      log,
    });
    log(`PROMO_NARRATION_SYNTHESIZED ${result.outputPath}`);
    log(`PROMO_NARRATION_SEGMENTS ${result.segments.length}`);
    log(`PROMO_NARRATION_DURATION_SECONDS ${result.totalDurationSeconds.toFixed(3)}`);
    return 0;
  } catch (err) {
    error(`promo-narration error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = path.resolve(entry);
  const scriptPath = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? resolvedEntry.toLowerCase() === scriptPath.toLowerCase()
    : resolvedEntry === scriptPath;
}

if (isMainModule()) {
  const code = runCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
