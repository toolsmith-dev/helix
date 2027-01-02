#!/usr/bin/env node
/**
 * Helix Feature Promo Video Renderer
 *
 * Deterministic storyboard -> MP4 renderer with zero Node dependencies:
 *   - Renders a 1920x1080 (or custom) timeline in headless Chrome/Edge over
 *     the Chrome DevTools Protocol and pipes JPEG frames into ffmpeg.
 *   - Every video is structured as: Intro (Helix logo + title) -> Demo scenes
 *     (captured screenshots + captions) -> Outro (Helix logo + closing phrase).
 *   - Music: `auto` synthesizes a deterministic tech-forward promo soundtrack
 *     via `scripts/promo-video/generate-promo-music.mjs` (118 BPM groove driven
 *     by the storyboard music direction: rising intro -> rhythmic groove with
 *     a lead hook -> warm pad resolve), a local audio path is looped/faded and
 *     muxed, or `none` renders silent.
 *   - `--review-dir` emits `metadata.json`, extracted review frames, and a
 *     labeled `contact-sheet.png` for the Hydrogen review loop.
 *
 * Requirements: Node.js 22+, ffmpeg + ffprobe in PATH, Chrome or Edge.
 *
 * Usage:
 *   node scripts/promo-video/render-promo-video.mjs \
 *     --storyboard <storyboard.json> --out <video.mp4> \
 *     [--music auto|none|<path>] [--review-dir <dir>] [--fps 30] \
 *     [--width 1920] [--height 1080] [--workers 1] [--browser <path>] [--require-clips] [--keep-temp]
 */

import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generatePromoMusic, PROMO_MUSIC_SOURCE } from "./generate-promo-music.mjs";
import {
  DEFAULT_LEAD_IN_SECONDS,
  DEFAULT_RATE as DEFAULT_NARRATION_RATE,
  DEFAULT_RETRIES,
  DEFAULT_TAIL_SECONDS,
  DEFAULT_VOICE as DEFAULT_NARRATION_VOICE,
  buildNarrationTimeline,
  collectNarrationSegments,
  computeEffectiveDuration,
  defaultNarrationCacheDir,
  synthesizeNarration,
  validateVoiceId,
} from "./generate-promo-narration.mjs";
import { sanitizePromoText } from "./promo-text.mjs";

export { DEFAULT_LEAD_IN_SECONDS, DEFAULT_TAIL_SECONDS };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const LOGO_SVG_PATH = path.join(REPO_ROOT, "public", "helix-icon.svg");
const CLIENT_SCRIPT_PATH = path.join(__dirname, "render-client.js");

export const DEFAULT_FPS = 30;
export const DEFAULT_WIDTH = 1920;
export const DEFAULT_HEIGHT = 1080;
export const DEFAULT_INTRO_SECONDS = 3.5;
export const DEFAULT_OUTRO_SECONDS = 3.5;
export const DEFAULT_VOICEOVER = "none";
export const DEFAULT_VOICE = DEFAULT_NARRATION_VOICE;
export const DEFAULT_NARRATION_RETRIES = DEFAULT_RETRIES;
export const DEFAULT_WORKERS = 1;
export const NARRATION_WORDS_PER_SECOND = 2.4;
const JPEG_FRAME_QUALITY = 85;
const MAX_SCENES = 20;
const MAX_TOTAL_SECONDS = 240;
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_CLIP_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm"]);
// Normalize full-range Chrome JPEG frames into standard limited-range yuv420p
// so the published MP4 reports pix_fmt=yuv420p (color_range=tv).
const VIDEO_FILTER_ARGS = ["-vf", "scale=in_range=full:out_range=tv,format=yuv420p"];

export const PALETTES = {
  dark: {
    bg0: "#060b14",
    bg1: "#0c1526",
    card: "#0c111c",
    cardBorder: "rgba(148, 163, 184, 0.26)",
    text: "#f8fafc",
    secondary: "#94a3b8",
    accent: "#38bdf8",
    accent2: "#60a5fa",
    chip: "rgba(56, 189, 248, 0.14)",
    chipBorder: "rgba(56, 189, 248, 0.42)",
    glow: "rgba(56, 189, 248, 0.22)",
    logoGlow: "rgba(56, 189, 248, 0.45)",
    captionBg: "rgba(9, 12, 20, 0.86)",
    grid: "rgba(148, 163, 184, 0.07)",
    shadow: "0 32px 90px rgba(0, 0, 0, 0.5)",
  },
  light: {
    bg0: "#f6f8fc",
    bg1: "#e6ecf6",
    card: "#ffffff",
    cardBorder: "rgba(15, 23, 42, 0.12)",
    text: "#0b1220",
    secondary: "#475569",
    accent: "#0284c7",
    accent2: "#2563eb",
    chip: "rgba(2, 132, 199, 0.10)",
    chipBorder: "rgba(2, 132, 199, 0.30)",
    glow: "rgba(2, 132, 199, 0.16)",
    logoGlow: "rgba(2, 132, 199, 0.35)",
    captionBg: "rgba(255, 255, 255, 0.94)",
    grid: "rgba(15, 23, 42, 0.05)",
    shadow: "0 24px 70px rgba(15, 23, 42, 0.14)",
  },
};

function printUsage() {
  console.log(`Usage: node scripts/promo-video/render-promo-video.mjs --storyboard <file.json> [options]

Options:
  --storyboard <path>       Storyboard JSON (required)
  --out <path>              Output MP4 (default: <storyboard dir>/<title-slug>.mp4,
                            where <title-slug> is derived from the storyboard title)
  --music <auto|none|path>  Background music: auto synthesizes the tech-forward promo
                            soundtrack (118 BPM groove driven by storyboard music direction),
                            none renders silent, or pass a local audio file to loop+mux
                            (default: auto)
  --voiceover <none|edge>   Optional Edge TTS voiceover narration: none renders without
                            narration (default), edge synthesizes narration for intro,
                            scenes, and outro and ducks music under speech
  --voice <id>              Edge TTS voice ID used with --voiceover edge
                            (default: ${DEFAULT_VOICE})
  --narration-retries <n>   Edge TTS retries per clip with --voiceover edge;
                            total attempts = 1 + n (default: ${DEFAULT_NARRATION_RETRIES})
  --review-dir <dir>        Write metadata.json, frames/, and contact-sheet.png for review
  --fps <n>                 Frames per second (default: ${DEFAULT_FPS})
  --width <n>               Output width in pixels (default: ${DEFAULT_WIDTH})
  --height <n>              Output height in pixels (default: ${DEFAULT_HEIGHT})
  --workers <n>             Parallel frame-range workers, each with its own headless
                            browser and ffmpeg segment encoder (default: ${DEFAULT_WORKERS})
  --browser <path>          Chrome/Edge/Chromium executable (default: auto-discover
                            or HELIX_BROWSER_PATH / CHROME_PATH)
  --require-clips           Require every demo scene to use a live 'clip'; reject
                            storyboards containing static screenshot scenes
  --keep-temp               Keep the temporary render HTML/music/frames directory
  -h, --help                Show this help message
`);
}

export function parseArgs(argv) {
  const opts = {
    storyboard: null,
    outPath: null,
    music: "auto",
    voiceover: DEFAULT_VOICEOVER,
    voice: DEFAULT_VOICE,
    narrationRetries: DEFAULT_NARRATION_RETRIES,
    reviewDir: null,
    fps: DEFAULT_FPS,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    workers: DEFAULT_WORKERS,
    browser: process.env.HELIX_BROWSER_PATH || process.env.CHROME_PATH || null,
    requireClips: false,
    keepTemp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // pnpm 10 forwards the standalone `--` separator verbatim into script argv.
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    const nextVal = () => {
      if (eqIdx !== -1) return arg.slice(eqIdx + 1);
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[i];
    };
    const nextPositiveInt = () => {
      const raw = nextVal();
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid value for ${flag}: "${raw}" (expected a positive integer)`);
      }
      return n;
    };

    switch (flag) {
      case "--storyboard":
        opts.storyboard = nextVal();
        break;
      case "--out":
        opts.outPath = nextVal();
        break;
      case "--music":
        opts.music = nextVal();
        break;
      case "--voiceover": {
        const raw = nextVal().trim().toLowerCase();
        if (raw !== "none" && raw !== "edge") {
          throw new Error(`Invalid --voiceover "${raw}" (expected none or edge)`);
        }
        opts.voiceover = raw;
        break;
      }
      case "--voice":
        opts.voice = nextVal();
        break;
      case "--narration-retries": {
        const raw = nextVal();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) {
          throw new Error(
            `Invalid value for --narration-retries: "${raw}" (expected a non-negative integer)`,
          );
        }
        opts.narrationRetries = n;
        break;
      }
      case "--review-dir":
        opts.reviewDir = nextVal();
        break;
      case "--fps":
        opts.fps = nextPositiveInt();
        if (opts.fps < 10 || opts.fps > 60) {
          throw new Error(`Invalid --fps "${opts.fps}" (expected 10-60)`);
        }
        break;
      case "--width":
        opts.width = nextPositiveInt();
        if (opts.width < 320 || opts.width % 2 !== 0) {
          throw new Error(`Invalid --width "${opts.width}" (expected an even integer >= 320)`);
        }
        break;
      case "--height":
        opts.height = nextPositiveInt();
        if (opts.height < 240 || opts.height % 2 !== 0) {
          throw new Error(`Invalid --height "${opts.height}" (expected an even integer >= 240)`);
        }
        break;
      case "--workers":
        opts.workers = nextPositiveInt();
        break;
      case "--browser":
        opts.browser = nextVal();
        break;
      case "--require-clips":
        opts.requireClips = true;
        break;
      case "--keep-temp":
        opts.keepTemp = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  opts.voice = String(opts.voice ?? DEFAULT_VOICE).trim() || DEFAULT_VOICE;
  if (opts.voiceover === "edge") {
    opts.voice = validateVoiceId(opts.voice);
  }
  return opts;
}

export function sanitizeSlug(value) {
  const slug = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "scene";
}

export function planFrameChunks(totalFrames, workers) {
  if (!Number.isInteger(totalFrames) || totalFrames < 1) {
    throw new Error(`totalFrames must be a positive integer (got ${totalFrames})`);
  }
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error(`workers must be a positive integer (got ${workers})`);
  }
  const chunkCount = Math.min(workers, totalFrames);
  const base = Math.floor(totalFrames / chunkCount);
  const remainder = totalFrames % chunkCount;
  const chunks = [];
  let startFrame = 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const frameCount = base + (index < remainder ? 1 : 0);
    chunks.push({
      index,
      startFrame,
      endFrame: startFrame + frameCount,
      frameCount,
    });
    startFrame += frameCount;
  }
  return chunks;
}

export function countNarrationWords(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

export function estimateTtsDurationSeconds(
  text,
  { wordsPerSecond = NARRATION_WORDS_PER_SECOND } = {},
) {
  if (!Number.isFinite(wordsPerSecond) || wordsPerSecond <= 0) {
    throw new Error(`wordsPerSecond must be a positive number (got ${wordsPerSecond})`);
  }
  const words = countNarrationWords(text);
  return words === 0 ? 0 : words / wordsPerSecond;
}

export function estimateNarratedDurationSeconds(
  authoredDurationSeconds,
  narration,
  {
    wordsPerSecond = NARRATION_WORDS_PER_SECOND,
    leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
    tailSeconds = DEFAULT_TAIL_SECONDS,
  } = {},
) {
  const wordCount = countNarrationWords(narration);
  if (wordCount === 0) {
    return {
      wordCount: 0,
      usesNarration: false,
      estimatedTtsDurationSeconds: 0,
      minDurationSeconds: authoredDurationSeconds,
      estimatedDurationSeconds: authoredDurationSeconds,
      leadInSeconds,
      tailSeconds,
      wordsPerSecond,
    };
  }
  const estimatedTtsDurationSeconds = estimateTtsDurationSeconds(narration, { wordsPerSecond });
  const calc = computeEffectiveDuration(authoredDurationSeconds, estimatedTtsDurationSeconds, {
    leadInSeconds,
    tailSeconds,
  });
  return {
    wordCount,
    usesNarration: true,
    estimatedTtsDurationSeconds: Number(estimatedTtsDurationSeconds.toFixed(3)),
    minDurationSeconds: calc.minDurationSeconds,
    estimatedDurationSeconds: calc.effectiveDurationSeconds,
    leadInSeconds,
    tailSeconds,
    wordsPerSecond,
  };
}

const PROMO_FILENAME_MAX_SLUG_LENGTH = 60;
const PROMO_FILENAME_FALLBACK = "helix-promo-video.mp4";

/**
 * Derive a deterministic, filesystem-safe MP4 filename from the video title.
 * Mirrors the `video_filename` rule in `.helix/workflows/feature-promo-video.yaml`:
 * NFKD accent stripping -> lowercase -> runs of non-alphanumerics to `-` -> trim `-`
 * -> cap the slug at 60 chars on a `-` boundary -> append `.mp4` (fallback when empty).
 */
export function promoFilenameFromTitle(title) {
  const slug = String(title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return PROMO_FILENAME_FALLBACK;
  let filenameSlug = slug;
  if (slug.length > PROMO_FILENAME_MAX_SLUG_LENGTH) {
    const capped = slug.slice(0, PROMO_FILENAME_MAX_SLUG_LENGTH);
    const lastDash = capped.lastIndexOf("-");
    filenameSlug = lastDash > 0 ? capped.slice(0, lastDash) : capped;
  }
  return `${filenameSlug}.mp4`;
}

/**
 * Unique temp MP4 beside the canonical output so ffmpeg never writes directly
 * to the published path. A partial or corrupted encode can never be exposed,
 * and concurrent renders cannot interleave bytes into the same file.
 */
export function makeTempOutputPath(outPath) {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  const ext = path.extname(resolved) || ".mp4";
  const base = path.basename(resolved, ext);
  const token = `${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  return path.join(dir, `.${base}.${token}.tmp${ext}`);
}

/**
 * Atomically promote the verified temp render to the canonical output path.
 * Retries briefly to ride out transient Windows file-sharing violations.
 */
export function publishRenderedFile(tempPath, outPath, { attempts = 5, delayMs = 200 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.renameSync(tempPath, outPath);
      return;
    } catch (err) {
      lastError = err;
      if (attempt < attempts - 1 && delayMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
  }
  throw new Error(
    `Failed to publish rendered video to ${outPath}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function readSegmentDuration(raw, label, fallback) {
  if (raw === undefined || raw === null) {
    if (fallback !== undefined) return fallback;
    throw new Error(`${label} must be a positive number of seconds`);
  }
  const container = typeof raw === "number" ? { durationSeconds: raw } : raw;
  const value =
    container.durationSeconds ??
    container.duration_seconds ??
    container.duration ??
    container.seconds;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number of seconds`);
  }
  return value;
}

function readFiniteNumber(value, label, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function resolveScreenshotPath(rawPath, storyboardDir, repoRoot) {
  const candidates = path.isAbsolute(rawPath)
    ? [rawPath]
    : [path.resolve(storyboardDir, rawPath), path.resolve(repoRoot, rawPath)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.resolve(candidate);
    }
  }
  throw new Error(
    `Screenshot not found: "${rawPath}" (looked in ${candidates.join(", ")})`,
  );
}

function resolveClipPath(rawPath, storyboardDir, repoRoot) {
  const candidates = path.isAbsolute(rawPath)
    ? [rawPath]
    : [path.resolve(storyboardDir, rawPath), path.resolve(repoRoot, rawPath)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.resolve(candidate);
    }
  }
  throw new Error(
    `Clip not found: "${rawPath}" (looked in ${candidates.join(", ")})`,
  );
}

function readOptionalNonNegativeNumber(value, label, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return value;
}

function readOptionalNarration(container, label) {
  if (!container || typeof container !== "object" || Array.isArray(container)) return null;
  const raw = container.narration ?? container.narrationText ?? container.narration_text;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error(`${label} narration must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const sanitized = sanitizePromoText(trimmed).trim();
  return sanitized === "" ? null : sanitized;
}

/**
 * Validate + normalize a storyboard authored by the Neon planner. Accepts both
 * camelCase and snake_case keys so small LLM formatting variations do not fail
 * the render. Returns absolute screenshot paths and clamped safe ranges.
 */
export function normalizeStoryboard(
  raw,
  storyboardPath,
  { repoRoot = REPO_ROOT, requireClips = false } = {},
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Storyboard must be a JSON object");
  }
  const storyboardDir = path.dirname(path.resolve(storyboardPath));

  const title = sanitizePromoText(requireNonEmptyString(raw.title, "Storyboard 'title'")).trim();
  const closingPhrase = sanitizePromoText(
    requireNonEmptyString(
      raw.closingPhrase ?? raw.closing_phrase ?? raw.closing,
      "Storyboard 'closingPhrase'",
    ),
  ).trim();
  const rawTheme = (raw.theme ?? "dark").toString().toLowerCase();
  if (rawTheme !== "dark" && rawTheme !== "light") {
    throw new Error(`Storyboard 'theme' must be "dark" or "light" (got "${raw.theme}")`);
  }

  const introDurationSeconds = readSegmentDuration(
    raw.intro,
    "Storyboard 'intro' duration",
    DEFAULT_INTRO_SECONDS,
  );
  if (introDurationSeconds < 1 || introDurationSeconds > 20) {
    throw new Error(`Intro duration must be between 1 and 20 seconds (got ${introDurationSeconds})`);
  }
  const introNarration = readOptionalNarration(raw.intro, "Intro");

  const outroDurationSeconds = readSegmentDuration(
    raw.outro,
    "Storyboard 'outro' duration",
    DEFAULT_OUTRO_SECONDS,
  );
  const outroNarration = readOptionalNarration(raw.outro, "Outro");
  if (outroDurationSeconds < 1 || outroDurationSeconds > 20) {
    throw new Error(`Outro duration must be between 1 and 20 seconds (got ${outroDurationSeconds})`);
  }

  if (!Array.isArray(raw.scenes) || raw.scenes.length === 0) {
    throw new Error("Storyboard 'scenes' must be a non-empty array");
  }
  if (raw.scenes.length > MAX_SCENES) {
    throw new Error(`Storyboard may contain at most ${MAX_SCENES} scenes (got ${raw.scenes.length})`);
  }

  const usedIds = new Set();
  const scenes = raw.scenes.map((scene, index) => {
    const label = `scenes[${index}]`;
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
      throw new Error(`${label} must be an object`);
    }
    const rawScreenshot =
      scene.screenshot ?? scene.screenshotPath ?? scene.screenshot_path ?? scene.image ?? scene.file;
    const rawClip =
      scene.clip ??
      scene.clipPath ??
      scene.clip_path ??
      scene.video ??
      scene.videoPath ??
      scene.video_path;
    let screenshot = null;
    let clip = null;
    let clipStartSeconds = null;
    let clipEndSeconds = null;
    if (typeof rawClip === "string" && rawClip.trim() !== "") {
      clip = resolveClipPath(rawClip.trim(), storyboardDir, repoRoot);
      const clipExt = path.extname(clip).toLowerCase();
      if (!ALLOWED_CLIP_EXTENSIONS.has(clipExt)) {
        throw new Error(
          `${label} clip "${clip}" must be an MP4, MOV, M4V, or WebM video (got "${clipExt || "no extension"}")`,
        );
      }
      clipStartSeconds = readOptionalNonNegativeNumber(
        scene.trimStartSeconds ??
          scene.trimStart ??
          scene.trim_start_seconds ??
          scene.clipStartSeconds ??
          scene.clip_start_seconds,
        `${label} trimStartSeconds`,
        0,
      );
      const rawTrimEnd =
        scene.trimEndSeconds ??
        scene.trimEnd ??
        scene.trim_end_seconds ??
        scene.clipEndSeconds ??
        scene.clip_end_seconds;
      if (rawTrimEnd !== undefined && rawTrimEnd !== null) {
        clipEndSeconds = readOptionalNonNegativeNumber(
          rawTrimEnd,
          `${label} trimEndSeconds`,
          null,
        );
        if (!(clipEndSeconds > clipStartSeconds)) {
          throw new Error(`${label} trimEndSeconds must be greater than trimStartSeconds`);
        }
      }
    } else {
      if (typeof rawScreenshot !== "string" || rawScreenshot.trim() === "") {
        throw new Error(`${label} must include a 'screenshot' or 'clip' path`);
      }
      screenshot = resolveScreenshotPath(rawScreenshot.trim(), storyboardDir, repoRoot);
      const ext = path.extname(screenshot).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
        throw new Error(
          `${label} screenshot "${screenshot}" must be a PNG, JPEG, or WebP image (got "${ext || "no extension"}")`,
        );
      }
    }

    const view = sanitizePromoText(
      requireNonEmptyString(
        scene.view ?? scene.label ?? scene.title ?? scene.name ?? `Scene ${index + 1}`,
        `${label} view`,
      ),
    ).trim();
    const caption = sanitizePromoText(
      requireNonEmptyString(
        scene.caption ?? scene.text ?? scene.subtitle ?? scene.description,
        `${label} caption`,
      ),
    ).trim();
    const narration = readOptionalNarration(scene, label);
    const durationSeconds = readSegmentDuration(scene, `${label} duration`);
    if (durationSeconds < 1 || durationSeconds > 60) {
      throw new Error(`${label} duration must be between 1 and 60 seconds (got ${durationSeconds})`);
    }
    if (requireClips && !clip) {
      throw new Error(
        `${label} must use a live 'clip' recording; static screenshot scenes are not allowed when --require-clips is set`,
      );
    }
    if (
      clip &&
      clipEndSeconds !== null &&
      durationSeconds > clipEndSeconds - clipStartSeconds + 1e-6
    ) {
      throw new Error(
        `${label} duration ${durationSeconds}s must fit within the clip trim range ` +
          `${clipStartSeconds}s-${clipEndSeconds}s`,
      );
    }

    const rawZoom = scene.zoom && typeof scene.zoom === "object" ? scene.zoom : {};
    const zoom = {
      from: Math.max(
        0.9,
        Math.min(
          1.3,
          readFiniteNumber(rawZoom.from ?? rawZoom.zoomFrom ?? rawZoom.zoom_from, `${label} zoom.from`, 1.0),
        ),
      ),
      to: Math.max(
        0.9,
        Math.min(
          1.3,
          readFiniteNumber(rawZoom.to ?? rawZoom.zoomTo ?? rawZoom.zoom_to, `${label} zoom.to`, 1.05),
        ),
      ),
      originX: Math.max(
        0,
        Math.min(
          1,
          readFiniteNumber(rawZoom.originX ?? rawZoom.origin_x ?? rawZoom.focusX, `${label} zoom.originX`, 0.5),
        ),
      ),
      originY: Math.max(
        0,
        Math.min(
          1,
          readFiniteNumber(rawZoom.originY ?? rawZoom.origin_y ?? rawZoom.focusY, `${label} zoom.originY`, 0.5),
        ),
      ),
    };

    let id = sanitizeSlug(scene.id ?? view);
    let suffix = 2;
    const baseId = id;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);

    return {
      id,
      view,
      caption,
      narration,
      screenshot,
      clip,
      clipStartSeconds,
      clipEndSeconds,
      durationSeconds,
      zoom,
    };
  });

  const totalDurationSeconds =
    introDurationSeconds +
    scenes.reduce((sum, scene) => sum + scene.durationSeconds, 0) +
    outroDurationSeconds;
  if (totalDurationSeconds > MAX_TOTAL_SECONDS) {
    throw new Error(
      `Storyboard duration ${totalDurationSeconds.toFixed(1)}s exceeds the ${MAX_TOTAL_SECONDS}s limit`,
    );
  }

  const musicDirection =
    raw.music ?? raw.musicDirection ?? raw.music_direction ?? null;

  return {
    title,
    closingPhrase,
    theme: rawTheme,
    intro: { durationSeconds: introDurationSeconds, narration: introNarration },
    scenes,
    outro: { durationSeconds: outroDurationSeconds, narration: outroNarration },
    musicDirection,
  };
}

export function buildTimeline(storyboard) {
  let cursor = 0;
  const segments = [];

  segments.push({
    kind: "intro",
    id: "intro",
    startSeconds: cursor,
    endSeconds: cursor + storyboard.intro.durationSeconds,
    durationSeconds: storyboard.intro.durationSeconds,
  });
  cursor += storyboard.intro.durationSeconds;

  for (const scene of storyboard.scenes) {
    segments.push({
      kind: "scene",
      id: scene.id,
      view: scene.view,
      caption: scene.caption,
      screenshot: scene.screenshot,
      clip: scene.clip ?? null,
      clipStartSeconds: scene.clipStartSeconds ?? null,
      clipEndSeconds: scene.clipEndSeconds ?? null,
      startSeconds: cursor,
      endSeconds: cursor + scene.durationSeconds,
      durationSeconds: scene.durationSeconds,
      zoom: scene.zoom,
    });
    cursor += scene.durationSeconds;
  }

  segments.push({
    kind: "outro",
    id: "outro",
    startSeconds: cursor,
    endSeconds: cursor + storyboard.outro.durationSeconds,
    durationSeconds: storyboard.outro.durationSeconds,
  });
  cursor += storyboard.outro.durationSeconds;

  return {
    segments,
    totalDurationSeconds: cursor,
    introDurationSeconds: storyboard.intro.durationSeconds,
    outroDurationSeconds: storyboard.outro.durationSeconds,
  };
}

export function resolveNarrationCacheDir(reviewDir) {
  return reviewDir
    ? path.join(reviewDir, "narration-cache")
    : defaultNarrationCacheDir();
}

/**
 * Fit authored storyboard durations to actual TTS clip durations:
 * effective = max(authored, leadIn + ttsDuration + tail). Rebuilds the
 * timeline from the effective durations and rejects totals over 240s.
 * `clips` must be in narration order: intro, scenes..., outro.
 */
export function computeNarratedTimeline(
  storyboard,
  clips,
  {
    leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
    tailSeconds = DEFAULT_TAIL_SECONDS,
  } = {},
) {
  const sceneCount = storyboard.scenes.length;
  const expectedClips = sceneCount + 2;
  if (!Array.isArray(clips) || clips.length !== expectedClips) {
    throw new Error(
      `Narration requires ${expectedClips} clips (intro + ${sceneCount} scene(s) + outro), ` +
        `got ${Array.isArray(clips) ? clips.length : 0}`,
    );
  }
  const introClip = clips[0];
  const sceneClips = clips.slice(1, 1 + sceneCount);
  const outroClip = clips[1 + sceneCount];

  const introCalc = computeEffectiveDuration(
    storyboard.intro.durationSeconds,
    introClip.durationSeconds,
    { leadInSeconds, tailSeconds },
  );
  const sceneCalcs = storyboard.scenes.map((scene, index) =>
    computeEffectiveDuration(scene.durationSeconds, sceneClips[index].durationSeconds, {
      leadInSeconds,
      tailSeconds,
    }),
  );
  // A live clip scene can only play frames inside its trim window. If TTS
  // stretches the scene past that window the tail would freeze on the last
  // frame, so reject it here instead of silently rendering a static tail.
  for (const [index, scene] of storyboard.scenes.entries()) {
    if (!scene.clip || scene.clipEndSeconds === null || scene.clipStartSeconds === null) continue;
    const availableSeconds = scene.clipEndSeconds - scene.clipStartSeconds;
    const effectiveSeconds = sceneCalcs[index].effectiveDurationSeconds;
    if (effectiveSeconds > availableSeconds + 1e-6) {
      throw new Error(
        `Scene "${scene.id}" narration needs ${effectiveSeconds.toFixed(3)}s but its live clip trim window ` +
          `${scene.clipStartSeconds}s-${scene.clipEndSeconds}s is only ${availableSeconds.toFixed(3)}s; ` +
          `shorten the narration or widen the trim window so the clip never freezes`,
      );
    }
  }
  const outroCalc = computeEffectiveDuration(
    storyboard.outro.durationSeconds,
    outroClip.durationSeconds,
    { leadInSeconds, tailSeconds },
  );

  const effectiveStoryboard = {
    ...storyboard,
    intro: { ...storyboard.intro, durationSeconds: introCalc.effectiveDurationSeconds },
    scenes: storyboard.scenes.map((scene, index) => ({
      ...scene,
      durationSeconds: sceneCalcs[index].effectiveDurationSeconds,
    })),
    outro: { ...storyboard.outro, durationSeconds: outroCalc.effectiveDurationSeconds },
  };
  const timeline = buildTimeline(effectiveStoryboard);
  if (timeline.totalDurationSeconds > MAX_TOTAL_SECONDS) {
    throw new Error(
      `Effective narrated duration ${timeline.totalDurationSeconds.toFixed(1)}s exceeds the ${MAX_TOTAL_SECONDS}s limit`,
    );
  }

  const entries = [
    {
      kind: "intro",
      id: "intro",
      calc: introCalc,
      clip: introClip,
      authoredDurationSeconds: storyboard.intro.durationSeconds,
    },
    ...storyboard.scenes.map((scene, index) => ({
      kind: "scene",
      id: scene.id,
      calc: sceneCalcs[index],
      clip: sceneClips[index],
      authoredDurationSeconds: scene.durationSeconds,
    })),
    {
      kind: "outro",
      id: "outro",
      calc: outroCalc,
      clip: outroClip,
      authoredDurationSeconds: storyboard.outro.durationSeconds,
    },
  ];

  const segments = entries.map((entry, index) => {
    const timelineSegment = timeline.segments[index];
    const clipStartSeconds = timelineSegment.startSeconds + leadInSeconds;
    const clipEndSeconds = clipStartSeconds + entry.clip.durationSeconds;
    const trailingSilenceSeconds = timelineSegment.endSeconds - clipEndSeconds;
    return {
      kind: entry.kind,
      id: entry.id,
      text: entry.clip.text ?? null,
      textHash: entry.clip.textHash ?? null,
      cacheKey: entry.clip.cacheKey ?? null,
      cacheHit: entry.clip.cacheHit ?? null,
      authoredDurationSeconds: entry.authoredDurationSeconds,
      ttsDurationSeconds: Number(entry.calc.ttsDurationSeconds.toFixed(3)),
      minDurationSeconds: entry.calc.minDurationSeconds,
      effectiveDurationSeconds: entry.calc.effectiveDurationSeconds,
      startSeconds: Number(timelineSegment.startSeconds.toFixed(3)),
      endSeconds: Number(timelineSegment.endSeconds.toFixed(3)),
      clipStartSeconds: Number(clipStartSeconds.toFixed(3)),
      clipEndSeconds: Number(clipEndSeconds.toFixed(3)),
      trailingSilenceSeconds: Number(Math.max(0, trailingSilenceSeconds).toFixed(3)),
      truncated: clipEndSeconds > timelineSegment.endSeconds + 0.002,
      wavPath: entry.clip.wavPath ?? null,
    };
  });

  return { storyboard: effectiveStoryboard, timeline, segments };
}

export function resolveMusicMode(musicArg, { cwd = process.cwd(), repoRoot = REPO_ROOT } = {}) {
  const raw = String(musicArg ?? "auto").trim();
  if (raw === "" || raw.toLowerCase() === "auto") {
    return { mode: "auto", trackPath: null };
  }
  if (raw.toLowerCase() === "none") {
    return { mode: "none", trackPath: null };
  }
  const candidates = path.isAbsolute(raw)
    ? [raw]
    : [path.resolve(cwd, raw), path.resolve(repoRoot, raw)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { mode: "custom", trackPath: path.resolve(candidate) };
    }
  }
  throw new Error(
    `Custom music file not found: "${raw}" (looked in ${candidates.join(", ")})`,
  );
}

export function buildFfmpegArgs({
  fps,
  outPath,
  musicMode,
  musicWavPath = null,
  customTrackPath = null,
  totalDurationSeconds,
  voiceoverMode = "none",
  narrationWavPath = null,
}) {
  if (voiceoverMode !== "none" && voiceoverMode !== "edge") {
    throw new Error(`Invalid voiceoverMode "${voiceoverMode}" (expected none or edge)`);
  }
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
  ];

  if (musicMode === "auto") {
    if (!musicWavPath) throw new Error("musicWavPath is required for auto music");
    args.push("-i", musicWavPath);
  } else if (musicMode === "custom") {
    if (!customTrackPath) throw new Error("customTrackPath is required for custom music");
    args.push("-stream_loop", "-1", "-i", customTrackPath);
  }

  if (voiceoverMode === "edge") {
    if (!narrationWavPath) {
      throw new Error("narrationWavPath is required for voiceover=edge");
    }
    args.push("-i", narrationWavPath);
  }

  if (voiceoverMode === "none") {
    args.push("-map", "0:v:0");
    if (musicMode !== "none") args.push("-map", "1:a:0");
    args.push(
      ...VIDEO_FILTER_ARGS,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      "-movflags",
      "+faststart",
    );

    if (musicMode === "auto") {
      args.push("-c:a", "aac", "-b:a", "192k", "-shortest");
    } else if (musicMode === "custom") {
      const fadeOutStart = Math.max(0, totalDurationSeconds - 1.6);
      args.push(
        "-af",
        `afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5`,
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
      );
    } else {
      args.push("-an");
    }

    args.push(outPath);
    return args;
  }

  // Voiceover edge: narration is the primary audio. Music (when present) is
  // ducked under speech with sidechaincompress and restored in pauses, then
  // the mix is loudness-normalized / peak-controlled.
  const videoCodecArgs = [
    ...VIDEO_FILTER_ARGS,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    "-movflags",
    "+faststart",
  ];
  if (musicMode === "none") {
    args.push(
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      ...videoCodecArgs,
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-ar",
      "48000",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
    );
  } else {
    const fadeOutStart = Math.max(0, totalDurationSeconds - 1.6);
    const customFade =
      musicMode === "custom"
        ? `afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5,`
        : "";
    const filterComplex = [
      `[1:a]aresample=48000,${customFade}volume=0.035[music]`,
      "[2:a]aresample=48000,asplit=2[voice][sidechain]",
      "[music][sidechain]sidechaincompress=threshold=0.01:ratio=20:attack=5:release=400:makeup=1[ducked]",
      "[ducked][voice]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]",
    ].join(";");
    args.push(
      "-filter_complex",
      filterComplex,
      "-map",
      "0:v:0",
      "-map",
      "[aout]",
      ...videoCodecArgs,
      "-ar",
      "48000",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
    );
  }

  args.push(outPath);
  return args;
}

function escapeConcatListPath(filePath) {
  return path.resolve(filePath).replace(/\\/g, "/").replace(/'/g, "\\'");
}

export function buildConcatListContent(segmentPaths) {
  if (!Array.isArray(segmentPaths) || segmentPaths.length === 0) {
    throw new Error("buildConcatListContent requires at least one segment path");
  }
  return segmentPaths.map((segmentPath) => `file '${escapeConcatListPath(segmentPath)}'`).join("\n") + "\n";
}

/**
 * Video-only segment encoder for parallel workers. Every segment starts with
 * its own IDR keyframe (closed GOP, open-gop=0) so the segments can be joined
 * with `-c copy` without re-encoding.
 */
export function buildSegmentFfmpegArgs({ fps, outPath }) {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
    ...VIDEO_FILTER_ARGS,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    "-x264-params",
    "open-gop=0",
    "-force_key_frames",
    "expr:eq(n,0)",
    "-an",
    outPath,
  ];
}

/**
 * Final pass for parallel workers: concat the video-only segments with stream
 * copy and mux the same audio pipeline (music, ducking, loudness, AAC 48k) as
 * the single-worker buildFfmpegArgs path.
 */
export function buildConcatFfmpegArgs({
  outPath,
  concatListPath,
  musicMode,
  musicWavPath = null,
  customTrackPath = null,
  totalDurationSeconds,
  voiceoverMode = "none",
  narrationWavPath = null,
}) {
  if (voiceoverMode !== "none" && voiceoverMode !== "edge") {
    throw new Error(`Invalid voiceoverMode "${voiceoverMode}" (expected none or edge)`);
  }
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatListPath,
  ];

  if (musicMode === "auto") {
    if (!musicWavPath) throw new Error("musicWavPath is required for auto music");
    args.push("-i", musicWavPath);
  } else if (musicMode === "custom") {
    if (!customTrackPath) throw new Error("customTrackPath is required for custom music");
    args.push("-stream_loop", "-1", "-i", customTrackPath);
  }

  if (voiceoverMode === "edge") {
    if (!narrationWavPath) {
      throw new Error("narrationWavPath is required for voiceover=edge");
    }
    args.push("-i", narrationWavPath);
  }

  if (voiceoverMode === "none") {
    args.push("-map", "0:v:0");
    if (musicMode !== "none") args.push("-map", "1:a:0");
    args.push("-c:v", "copy", "-movflags", "+faststart");
    if (musicMode === "auto") {
      args.push("-c:a", "aac", "-b:a", "192k", "-shortest");
    } else if (musicMode === "custom") {
      const fadeOutStart = Math.max(0, totalDurationSeconds - 1.6);
      args.push(
        "-af",
        `afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5`,
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
      );
    } else {
      args.push("-an");
    }
    args.push(outPath);
    return args;
  }

  const audioOutputArgs = [
    "-ar",
    "48000",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
  ];
  if (musicMode === "none") {
    args.push(
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11",
      ...audioOutputArgs,
    );
  } else {
    const fadeOutStart = Math.max(0, totalDurationSeconds - 1.6);
    const customFade =
      musicMode === "custom"
        ? `afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=1.5,`
        : "";
    const filterComplex = [
      `[1:a]aresample=48000,${customFade}volume=0.035[music]`,
      "[2:a]aresample=48000,asplit=2[voice][sidechain]",
      "[music][sidechain]sidechaincompress=threshold=0.01:ratio=20:attack=5:release=400:makeup=1[ducked]",
      "[ducked][voice]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]",
    ].join(";");
    args.push(
      "-filter_complex",
      filterComplex,
      "-map",
      "0:v:0",
      "-map",
      "[aout]",
      "-c:v",
      "copy",
      ...audioOutputArgs,
    );
  }
  args.push(outPath);
  return args;
}

export function parseFpsFraction(rateStr) {
  if (!rateStr || typeof rateStr !== "string") return null;
  const parts = rateStr.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : null;
  }
  const n = Number(rateStr);
  return Number.isFinite(n) ? n : null;
}

export function summarizeFfprobe(probe) {
  const format = probe?.format ?? {};
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const video = streams.find((s) => s.codec_type === "video") ?? {};
  const audio = streams.find((s) => s.codec_type === "audio") ?? null;
  return {
    durationSeconds: format.duration !== undefined ? Number(format.duration) : null,
    sizeBytes: format.size !== undefined ? Number(format.size) : null,
    bitRate: format.bit_rate !== undefined ? Number(format.bit_rate) : null,
    formatName: format.format_name ?? null,
    video: {
      codec: video.codec_name ?? null,
      width: video.width ?? null,
      height: video.height ?? null,
      fps: parseFpsFraction(video.avg_frame_rate || video.r_frame_rate),
      pixelFormat: video.pix_fmt ?? null,
      durationSeconds: video.duration !== undefined ? Number(video.duration) : null,
    },
    audio: audio
      ? {
          codec: audio.codec_name ?? null,
          sampleRate: audio.sample_rate !== undefined ? Number(audio.sample_rate) : null,
          channels: audio.channels ?? null,
          bitRate: audio.bit_rate !== undefined ? Number(audio.bit_rate) : null,
        }
      : null,
  };
}

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Parse the JSON summary printed by ffmpeg's loudnorm filter (stderr). */
export function parseLoudnormJson(stderr) {
  const text = String(stderr ?? "");
  const matches = text.match(/\{[^{}]*"input_i"[^{}]*\}/g);
  if (!matches || matches.length === 0) {
    throw new Error("No loudnorm JSON summary found in ffmpeg output");
  }
  let parsed;
  try {
    parsed = JSON.parse(matches[matches.length - 1]);
  } catch (err) {
    throw new Error(`Invalid loudnorm JSON summary: ${err.message}`);
  }
  return {
    integratedLufs: finiteOrNull(parsed.input_i),
    truePeakDbfs: finiteOrNull(parsed.input_tp),
    lra: finiteOrNull(parsed.input_lra),
    threshold: finiteOrNull(parsed.input_thresh),
    targetOffset: finiteOrNull(parsed.target_offset),
  };
}

/** Measure integrated loudness / true peak of the rendered audio with ffmpeg loudnorm. */
export function measureAudioLoudness(filePath, { ffmpeg = "ffmpeg" } = {}) {
  const res = spawnSync(
    ffmpeg,
    [
      "-hide_banner",
      "-nostats",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.error) {
    throw new Error(`ffmpeg loudness measurement failed: ${res.error.message || res.error}`);
  }
  if (res.status !== 0) {
    throw new Error(`ffmpeg loudness measurement failed (code ${res.status}): ${res.stderr}`);
  }
  return parseLoudnormJson(res.stderr);
}

/** Fully decode the rendered video with ffmpeg to prove every frame is intact before publishing. */
export function verifyVideoDecodes(filePath, { ffmpeg = "ffmpeg" } = {}) {
  const res = spawnSync(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-xerror",
      "-i",
      filePath,
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.error) {
    throw new Error(`ffmpeg decode verification failed: ${res.error.message || res.error}`);
  }
  const stderr = String(res.stderr ?? "").trim();
  if (res.status !== 0 || stderr) {
    throw new Error(
      `Rendered video failed H.264 decode verification (code ${res.status}): ${stderr || "unknown decode error"}`,
    );
  }
}

function runFfmpegCaptureAsync(args, { ffmpeg = "ffmpeg" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ status: code, stderr }));
  });
}

/** Async variant of measureAudioLoudness so decode and loudness checks can run concurrently. */
export async function measureAudioLoudnessAsync(filePath, { ffmpeg = "ffmpeg" } = {}) {
  const { status, stderr } = await runFfmpegCaptureAsync(
    [
      "-hide_banner",
      "-nostats",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { ffmpeg },
  );
  if (status !== 0) {
    throw new Error(`ffmpeg loudness measurement failed (code ${status}): ${stderr}`);
  }
  return parseLoudnormJson(stderr);
}

/** Async variant of verifyVideoDecodes so decode and loudness checks can run concurrently. */
export async function verifyVideoDecodesAsync(filePath, { ffmpeg = "ffmpeg" } = {}) {
  const { status, stderr } = await runFfmpegCaptureAsync(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-xerror",
      "-i",
      filePath,
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ],
    { ffmpeg },
  );
  const trimmed = String(stderr ?? "").trim();
  if (status !== 0 || trimmed) {
    throw new Error(
      `Rendered video failed H.264 decode verification (code ${status}): ${trimmed || "unknown decode error"}`,
    );
  }
}

function mimeForImage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STAGE_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: 100%; height: 100%; background: var(--bg0, #060b14); overflow: hidden; }
#viewport { width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg0, #060b14); overflow: hidden; }
#stage { position: relative; width: 1920px; height: 1080px; flex: 0 0 auto; overflow: hidden; background: var(--bg0); color: var(--text); font-family: "Segoe UI", "Inter", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif; -webkit-font-smoothing: antialiased; }
.bg { position: absolute; inset: 0; background: radial-gradient(circle at 16% 10%, var(--glow), transparent 56%), radial-gradient(circle at 86% 88%, var(--glow), transparent 52%), linear-gradient(150deg, var(--bg0), var(--bg1)); }
.grid { position: absolute; inset: 0; background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px); background-size: 72px 72px; mask-image: radial-gradient(circle at 50% 46%, black 0%, transparent 76%); -webkit-mask-image: radial-gradient(circle at 50% 46%, black 0%, transparent 76%); }
#segments { position: absolute; inset: 0; }
.segment { position: absolute; inset: 0; opacity: 0; visibility: hidden; will-change: opacity; }
.seg-intro, .seg-outro { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 110px 180px; }
.lockup { display: flex; align-items: center; justify-content: center; gap: 32px; will-change: transform; }
.logo { display: block; }
.logo-hero { width: 210px; height: 210px; filter: drop-shadow(0 0 56px var(--logo-glow)); }
.logo-outro { width: 170px; height: 170px; filter: drop-shadow(0 0 44px var(--logo-glow)); }
.wordmark { font-weight: 800; letter-spacing: -0.03em; color: var(--text); line-height: 1; }
.wordmark-hero { font-size: 92px; }
.wordmark-outro { font-size: 74px; }
.title { margin-top: 48px; max-width: 1560px; font-size: 82px; font-weight: 800; line-height: 1.08; letter-spacing: -0.02em; color: var(--text); will-change: transform, opacity; }
.rule { margin-top: 34px; height: 5px; width: 0; border-radius: 999px; background: linear-gradient(90deg, var(--accent2), var(--accent)); }
.closing { margin-top: 42px; max-width: 1560px; font-size: 72px; font-weight: 700; line-height: 1.12; letter-spacing: -0.015em; color: var(--text); will-change: transform, opacity; }
.seg-scene { display: flex; flex-direction: column; padding: 44px 110px 44px 110px; }
.scene-header { display: flex; align-items: center; justify-content: space-between; height: 56px; flex: 0 0 auto; }
.brand { display: flex; align-items: center; gap: 14px; }
.brand-logo { width: 44px; height: 44px; border-radius: 12px; display: block; filter: drop-shadow(0 0 16px var(--logo-glow)); }
.brand-name { font-size: 34px; font-weight: 700; letter-spacing: -0.02em; color: var(--text); line-height: 1; }
.scene-meta { display: flex; align-items: center; gap: 22px; min-width: 0; }
.view-pill { padding: 9px 22px; border-radius: 999px; border: 1px solid var(--chip-border); background: var(--chip); color: var(--accent); font-size: 25px; font-weight: 600; max-width: 820px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.counter { font-size: 25px; font-weight: 600; color: var(--secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.shot-card { margin-top: 24px; flex: 1 1 auto; min-height: 0; position: relative; border-radius: 28px; background: var(--card); border: 1px solid var(--card-border); box-shadow: var(--shadow); overflow: hidden; display: flex; align-items: center; justify-content: center; padding: 20px; will-change: transform; }
.shot { max-width: 100%; max-height: 100%; width: auto; height: auto; display: block; object-fit: contain; border-radius: 14px; will-change: transform; }
.caption-wrap { margin-top: 22px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center; }
.caption-pill { max-width: 1640px; padding: 16px 32px; border-radius: 20px; background: var(--caption-bg); border: 1px solid var(--card-border); color: var(--text); font-weight: 600; line-height: 1.24; text-align: center; will-change: transform, opacity; }
#progress { position: absolute; left: 110px; right: 110px; bottom: 16px; height: 5px; border-radius: 999px; background: rgba(148, 163, 184, 0.22); overflow: hidden; opacity: 0; }
#progress-fill { height: 100%; width: 0; border-radius: 999px; background: linear-gradient(90deg, var(--accent2), var(--accent)); }
`;

export function buildRenderHtml({
  storyboard,
  timeline,
  logoDataUri,
  screenshotDataUris = [],
  palette,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = DEFAULT_FPS,
  liveFrameUrls = [],
  clientScript = null,
}) {
  const scale = Math.min(width / 1920, height / 1080);
  const clientSource = clientScript ?? fs.readFileSync(CLIENT_SCRIPT_PATH, "utf-8");
  const title = sanitizePromoText(storyboard.title);
  const closingPhrase = sanitizePromoText(storyboard.closingPhrase);
  const data = {
    title,
    closingPhrase,
    palette,
    logoDataUri,
    fps,
    totalDurationSeconds: timeline.totalDurationSeconds,
    scenes: storyboard.scenes.map((scene, index) => ({
      view: sanitizePromoText(scene.view),
      caption: sanitizePromoText(scene.caption),
      startSeconds: timeline.segments[index + 1].startSeconds,
      endSeconds: timeline.segments[index + 1].endSeconds,
      durationSeconds: scene.durationSeconds,
      zoom: scene.zoom,
      screenshotDataUri: screenshotDataUris?.[index] ?? null,
      liveFrames: Array.isArray(liveFrameUrls?.[index]) ? liveFrameUrls[index] : null,
    })),
    segments: timeline.segments.map((segment) => ({
      kind: segment.kind,
      id: segment.id,
      startSeconds: segment.startSeconds,
      endSeconds: segment.endSeconds,
      durationSeconds: segment.durationSeconds,
    })),
  };
  const dataJson = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>${STAGE_CSS}
#stage { transform: scale(${scale.toFixed(6)}); transform-origin: center center; }
</style>
</head>
<body>
<div id="viewport">
  <div id="stage">
    <div class="bg"></div>
    <div class="grid"></div>
    <div id="segments"></div>
    <div id="progress"><div id="progress-fill"></div></div>
  </div>
</div>
<script>window.__PROMO_DATA__ = ${dataJson};</script>
<script>${clientSource}</script>
</body>
</html>`;
}

function assertBinary(name) {
  const res = spawnSync(name, ["-version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  if (res.error || res.status !== 0) {
    throw new Error(`${name} is required in PATH (run "${name} -version" to verify)`);
  }
}

function probeVideo(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed on ${filePath}: ${res.stderr || res.stdout}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`ffprobe returned invalid JSON for ${filePath}: ${err.message}`);
  }
  return summarizeFfprobe(parsed);
}

function extractFrame(videoPath, timeSec, outPath) {
  const res = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-ss",
      Math.max(0, timeSec).toFixed(3),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-update",
      "1",
      outPath,
    ],
    { encoding: "utf-8" },
  );
  if (res.status !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`Failed to extract review frame at ${timeSec}s from ${videoPath}: ${res.stderr}`);
  }
}

function extractLiveSceneFrames(scene, sceneIndex, fps, tempDir) {
  const dirName = `live-scene-${sceneIndex}`;
  const outDir = path.join(tempDir, dirName);
  fs.mkdirSync(outDir, { recursive: true });
  const pattern = path.join(outDir, "frame-%06d.jpg");
  const res = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-ss",
      String(scene.clipStartSeconds ?? 0),
      "-i",
      scene.clip,
      "-t",
      String(scene.durationSeconds),
      "-an",
      "-vf",
      `fps=${fps}`,
      "-q:v",
      "2",
      "-start_number",
      "1",
      pattern,
    ],
    { encoding: "utf-8" },
  );
  if (res.status !== 0) {
    throw new Error(
      `Failed to extract live frames from ${scene.clip}: ${res.stderr || res.stdout}`,
    );
  }
  const files = fs
    .readdirSync(outDir)
    .filter((name) => /^frame-\d+\.jpg$/.test(name))
    .sort();
  if (files.length === 0) {
    throw new Error(`No frames were extracted from live clip ${scene.clip}`);
  }
  return files.map((name) => `${dirName}/${name}`);
}

function buildContactSheetHtml(frames) {
  const cols = Math.min(3, frames.length);
  const rows = Math.ceil(frames.length / cols);
  const cardWidth = 480;
  const imageHeight = 270;
  const labelHeight = 56;
  const gap = 22;
  const margin = 30;
  const width = margin * 2 + cols * cardWidth + (cols - 1) * gap;
  const height = margin * 2 + rows * (imageHeight + labelHeight) + (rows - 1) * gap;
  const cards = frames
    .map((frame) => {
      const dataUri = `data:image/png;base64,${fs.readFileSync(frame.file).toString("base64")}`;
      return `<div class="card">
  <img src="${dataUri}" alt="${escapeHtml(frame.label)}">
  <div class="label"><span class="name">${escapeHtml(frame.label)}</span><span class="time">t=${frame.timestampSeconds.toFixed(2)}s</span></div>
</div>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { background: #0b0f17; color: #f8fafc; font-family: "Segoe UI", "Inter", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif; }
.sheet { width: ${width}px; height: ${height}px; padding: ${margin}px; display: grid; grid-template-columns: repeat(${cols}, ${cardWidth}px); gap: ${gap}px; }
.card { background: #0c111c; border: 1px solid rgba(148, 163, 184, 0.24); border-radius: 16px; overflow: hidden; }
.card img { display: block; width: ${cardWidth}px; height: ${imageHeight}px; object-fit: cover; }
.label { display: flex; align-items: center; justify-content: space-between; padding: 0 16px; height: ${labelHeight}px; font-size: 17px; }
.name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 330px; }
.time { color: #94a3b8; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<div class="sheet">${cards}</div>
<script>
window.__ready = Promise.all(Array.from(document.images).map((img) => img.decode ? img.decode().catch(() => {}) : Promise.resolve())).then(() => true);
</script>
</body>
</html>`;
  return { html, width, height };
}

async function renderContactSheet(cdp, frames, outPath, tempDir) {
  const { html, width, height } = buildContactSheetHtml(frames);
  const htmlPath = path.join(tempDir, "contact-sheet.html");
  fs.writeFileSync(htmlPath, html, "utf-8");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const loadPromise = cdp.waitForEvent("Page.loadEventFired", 30_000);
  await cdp.send("Page.navigate", { url: pathToFileURL(htmlPath).href });
  await loadPromise;
  const ready = await cdp.send("Runtime.evaluate", {
    expression: "window.__ready",
    awaitPromise: true,
    returnByValue: true,
  });
  if (ready.exceptionDetails) {
    throw new Error(`Contact sheet failed to load: ${JSON.stringify(ready.exceptionDetails)}`);
  }
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(outPath, Buffer.from(data, "base64"));
}

function findInPath(names) {
  const cmd = process.platform === "win32" ? "where" : "which";
  for (const name of names) {
    const res = spawnSync(cmd, [name], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
      if (first && fs.existsSync(first.trim())) return first.trim();
    }
  }
  return null;
}

function discoverBrowser(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Configured browser path does not exist: ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      localApp ? path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }

  const fromPath = findInPath(
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"],
  );
  if (fromPath) return fromPath;

  throw new Error(
    "Could not find Chrome, Edge, or Chromium. Install one or pass --browser <path> / CHROME_PATH.",
  );
}

function launchHeadlessBrowser(browserPath, width, height) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-cdp-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--mute-audio",
    "--hide-scrollbars",
    "--force-color-profile=srgb",
    "--allow-file-access-from-files",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ];
  if (process.platform === "linux" && process.getuid && process.getuid() === 0) {
    args.push("--no-sandbox");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(browserPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderrBuf = "";
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for headless browser DevTools.\n${stderrBuf}`));
      }
    }, 20_000);

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        const parsed = new URL(match[1]);
        resolve({ child, userDataDir, cdpPort: Number(parsed.port), browserWsUrl: match[1] });
      }
    });

    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Headless browser exited early (code ${code}).\n${stderrBuf}`));
      }
    });

    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();

    ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) {
            p.reject(new Error(`CDP ${p.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
          } else {
            p.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const fn of [...listeners]) fn(msg.params || {});
        }
      }
    });

    ws.addEventListener("close", () => {
      for (const [, p] of this.pending) {
        p.reject(new Error("CDP WebSocket closed unexpectedly"));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl) {
    if (typeof WebSocket !== "function") {
      return Promise.reject(
        new Error("Global WebSocket API is required (Node.js 22+ recommended)."),
      );
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve(new CdpClient(ws));
      };
      const onError = (err) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`Failed to connect to CDP WebSocket ${wsUrl}: ${err?.message || err}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      let listeners = this.eventListeners.get(method);
      if (!listeners) {
        listeners = new Set();
        this.eventListeners.set(method, listeners);
      }
      const timer = setTimeout(() => {
        listeners.delete(handler);
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        listeners.delete(handler);
        resolve(params);
      };
      listeners.add(handler);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function fetchPageWsUrl(cdpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  if (!res.ok) {
    throw new Error(`Failed to query CDP /json/list (HTTP ${res.status})`);
  }
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) {
    throw new Error("No inspectable page target found in headless browser.");
  }
  return page.webSocketDebuggerUrl;
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, 1500).unref();
}

export function buildVoiceoverMetadata({
  voice,
  rate = DEFAULT_NARRATION_RATE,
  leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
  tailSeconds = DEFAULT_TAIL_SECONDS,
  cacheDir = null,
  totalNarratedDurationSeconds = null,
  totalDurationSeconds = null,
  segments = [],
  audio = null,
}) {
  return {
    mode: "edge",
    voice,
    rate,
    leadInSeconds,
    tailSeconds,
    cacheDir,
    totalNarratedDurationSeconds,
    totalDurationSeconds,
    segments,
    audio,
  };
}

export function buildMusicMetadata(music, musicDirection) {
  return {
    mode: music.mode,
    source:
      music.mode === "auto"
        ? PROMO_MUSIC_SOURCE
        : music.mode === "custom"
          ? music.trackPath
          : null,
    direction: musicDirection ?? null,
  };
}

export function isReviewFrameFileName(name) {
  return /^frame-.*\.png$/.test(String(name ?? ""));
}

export function selectStaleReviewFrameFiles(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && isReviewFrameFileName(name))
    .sort();
}

export function reviewFrameFileName(index, label) {
  return `frame-${String(index + 1).padStart(2, "0")}-${sanitizeSlug(label)}.png`;
}

export function cleanupStaleReviewFrames(framesDir, { fsImpl = fs } = {}) {
  if (!fsImpl.existsSync(framesDir)) return [];
  const removed = [];
  for (const entry of fsImpl.readdirSync(framesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isReviewFrameFileName(entry.name)) continue;
    fsImpl.rmSync(path.join(framesDir, entry.name), { force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}

export function iterationArchiveDirName(number) {
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`iteration archive number must be a positive integer (got ${number})`);
  }
  return `iteration-${number}`;
}

export function isIterationArchiveDirName(name) {
  return /^iteration-/.test(String(name ?? ""));
}

export function selectIterationArchiveDirNames(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && isIterationArchiveDirName(name))
    .sort();
}

export function planIterationArchive({
  hasExistingMetadata = false,
  existingMetadataIteration = null,
  existingArchiveDirNames = [],
} = {}) {
  const archiveNumber = selectIterationArchiveDirNames(existingArchiveDirNames).length + 1;
  const previousIteration =
    Number.isInteger(existingMetadataIteration) && existingMetadataIteration > 0
      ? existingMetadataIteration
      : null;
  const iterationNumber = hasExistingMetadata
    ? previousIteration !== null
      ? previousIteration + 1
      : archiveNumber + 1
    : 1;
  return {
    shouldArchive: Boolean(hasExistingMetadata),
    archiveNumber,
    archiveDirName: iterationArchiveDirName(archiveNumber),
    iterationNumber,
  };
}

export function archiveReviewIteration({
  reviewDir,
  storyboardPath = null,
  archiveRoot = path.join(path.dirname(reviewDir), "iterations"),
  fsImpl = fs,
} = {}) {
  const metadataPath = path.join(reviewDir, "metadata.json");
  const hasExistingMetadata = fsImpl.existsSync(metadataPath);
  let existingMetadata = null;
  if (hasExistingMetadata) {
    try {
      existingMetadata = JSON.parse(fsImpl.readFileSync(metadataPath, "utf-8"));
    } catch {
      existingMetadata = null;
    }
  }
  const existingArchiveDirNames = fsImpl.existsSync(archiveRoot)
    ? fsImpl
        .readdirSync(archiveRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  const plan = planIterationArchive({
    hasExistingMetadata,
    existingMetadataIteration: Number.isInteger(existingMetadata?.iteration)
      ? existingMetadata.iteration
      : null,
    existingArchiveDirNames,
  });
  let archiveDir = null;
  if (plan.shouldArchive) {
    archiveDir = path.join(archiveRoot, plan.archiveDirName);
    fsImpl.mkdirSync(archiveDir, { recursive: true });
    fsImpl.copyFileSync(metadataPath, path.join(archiveDir, "metadata.json"));
    if (storyboardPath && fsImpl.existsSync(storyboardPath)) {
      fsImpl.copyFileSync(storyboardPath, path.join(archiveDir, "storyboard.json"));
    }
  }
  return {
    ...plan,
    archiveDir,
    archiveRoot,
    metadataPath,
  };
}

async function buildReviewArtifacts({
  cdp,
  outPath,
  reviewDir,
  storyboardPath = null,
  storyboard,
  timeline,
  probe,
  videoDurationSeconds,
  fps,
  music,
  tempDir,
  voiceoverMetadata = null,
}) {
  const archiveInfo = archiveReviewIteration({ reviewDir, storyboardPath });
  fs.mkdirSync(reviewDir, { recursive: true });
  const framesDir = path.join(reviewDir, "frames");
  fs.mkdirSync(framesDir, { recursive: true });
  cleanupStaleReviewFrames(framesDir);

  const lastSegment = timeline.segments[timeline.segments.length - 1];
  const frameSpecs = [
    {
      kind: "intro",
      label: "Intro",
      timestampSeconds: timeline.segments[0].startSeconds + timeline.segments[0].durationSeconds * 0.5,
    },
    ...storyboard.scenes.map((scene, index) => ({
      kind: "scene",
      label: scene.view,
      timestampSeconds:
        timeline.segments[index + 1].startSeconds + scene.durationSeconds * 0.5,
    })),
    {
      kind: "outro",
      label: "Outro",
      timestampSeconds: lastSegment.startSeconds + lastSegment.durationSeconds * 0.5,
    },
  ];

  const reviewFrames = [];
  for (let i = 0; i < frameSpecs.length; i += 1) {
    const spec = frameSpecs[i];
    const timestampSeconds = Number(
      Math.max(0, Math.min(spec.timestampSeconds, Math.max(0, videoDurationSeconds - 1 / fps))).toFixed(3),
    );
    const fileName = reviewFrameFileName(i, spec.label);
    const filePath = path.join(framesDir, fileName);
    extractFrame(outPath, timestampSeconds, filePath);
    reviewFrames.push({ ...spec, timestampSeconds, file: filePath });
  }

  const contactSheetPath = path.join(reviewDir, "contact-sheet.png");
  await renderContactSheet(cdp, reviewFrames, contactSheetPath, tempDir);

  const metadata = {
    output: outPath,
    iteration: archiveInfo.iterationNumber,
    iterationsArchiveDir: archiveInfo.archiveRoot,
    render: {
      width: probe.video.width,
      height: probe.video.height,
      fps: probe.video.fps,
      expectedFrames: Math.round(videoDurationSeconds * fps),
      expectedDurationSeconds: videoDurationSeconds,
    },
    storyboard: {
      title: storyboard.title,
      closingPhrase: storyboard.closingPhrase,
      theme: storyboard.theme,
      musicDirection: storyboard.musicDirection,
    },
    sceneSummary: {
      sceneCount: storyboard.scenes.length,
      liveClipCount: storyboard.scenes.filter((scene) => Boolean(scene.clip)).length,
      screenshotCount: storyboard.scenes.filter((scene) => Boolean(scene.screenshot)).length,
    },
    segments: timeline.segments.map((segment) => {
      const base = {
        kind: segment.kind,
        id: segment.id,
        view: segment.view ?? null,
        caption: segment.caption ?? null,
        screenshot: segment.screenshot ?? null,
        clip: segment.clip ?? null,
        clipStartSeconds: segment.clipStartSeconds ?? null,
        clipEndSeconds: segment.clipEndSeconds ?? null,
        startSeconds: Number(segment.startSeconds.toFixed(3)),
        endSeconds: Number(segment.endSeconds.toFixed(3)),
        durationSeconds: segment.durationSeconds,
      };
      if (voiceoverMetadata) {
        const voiceSegment = voiceoverMetadata.segments.find(
          (candidate) => candidate.kind === segment.kind && candidate.id === segment.id,
        );
        if (voiceSegment) {
          base.authoredDurationSeconds = voiceSegment.authoredDurationSeconds;
          base.ttsDurationSeconds = voiceSegment.ttsDurationSeconds;
          base.effectiveDurationSeconds = voiceSegment.effectiveDurationSeconds;
          base.narrationTruncated = voiceSegment.truncated;
        }
      }
      return base;
    }),
    music: buildMusicMetadata(music, storyboard.musicDirection),
    ...(voiceoverMetadata ? { voiceover: voiceoverMetadata } : {}),
    probe,
    reviewFrames,
    contactSheet: contactSheetPath,
  };

  const metadataPath = path.join(reviewDir, "metadata.json");
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2), "utf-8");
  return { metadataPath, contactSheetPath, reviewFrames, metadata };
}

function closeBrowserSession(browser, cdp) {
  if (cdp) {
    try {
      cdp.close();
    } catch {}
  }
  if (browser) {
    const userDataDir = browser.userDataDir;
    killChild(browser.child);
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }, 250).unref();
  }
}

async function initializeRenderPage(cdp, htmlPath, width, height) {
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const loadPromise = cdp.waitForEvent("Page.loadEventFired", 30_000);
  await cdp.send("Page.navigate", { url: pathToFileURL(htmlPath).href });
  await loadPromise;
  const readyRes = await cdp.send("Runtime.evaluate", {
    expression: "window.__ready",
    awaitPromise: true,
    returnByValue: true,
  });
  if (readyRes.exceptionDetails) {
    throw new Error(`Render page failed to initialize: ${JSON.stringify(readyRes.exceptionDetails)}`);
  }
}

function spawnFfmpegFramePipe(args) {
  let stderr = "";
  const child = spawn("ffmpeg", args, {
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf-8");
    if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
  });
  child.stdin.on("error", () => {});
  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  return { child, exitPromise, getStderr: () => stderr };
}

async function streamFramesRange({
  cdp,
  stdin,
  exitPromise,
  getStderr,
  range,
  totalFrames,
  fps,
  workerIndex = 0,
  workerCount = 1,
  workerState = null,
}) {
  for (let frame = range.startFrame; frame < range.endFrame; frame += 1) {
    if (workerState?.aborted) {
      throw new Error("Render worker aborted");
    }
    const t = frame / fps;
    const evalRes = await cdp.send("Runtime.evaluate", {
      expression: `window.__renderAt(${t})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Frame ${frame} render failed: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: JPEG_FRAME_QUALITY,
      optimizeForSpeed: true,
      fromSurface: true,
    });
    const buf = Buffer.from(shot.data, "base64");
    if (!stdin.write(buf)) {
      await Promise.race([
        once(stdin, "drain"),
        exitPromise.then((code) => {
          throw new Error(`ffmpeg exited early (code ${code}):\n${getStderr()}`);
        }),
      ]);
    }
    const localFrame = frame - range.startFrame;
    if (localFrame % 90 === 0 || frame === range.endFrame - 1) {
      const workerSuffix = workerCount > 1 ? ` worker=${workerIndex + 1}/${workerCount}` : "";
      console.log(`PROMO_VIDEO_FRAME ${frame + 1}/${totalFrames} t=${t.toFixed(2)}s${workerSuffix}`);
    }
  }
  stdin.end();
}

async function renderVideoSegment({
  chunk,
  workerCount,
  totalFrames,
  fps,
  width,
  height,
  browserPath,
  htmlPath,
  outPath,
  workerState,
}) {
  let browser = null;
  let cdp = null;
  let ffmpeg = null;
  try {
    browser = await launchHeadlessBrowser(browserPath, width, height);
    const pageWsUrl = await fetchPageWsUrl(browser.cdpPort);
    cdp = await CdpClient.connect(pageWsUrl);
    await initializeRenderPage(cdp, htmlPath, width, height);

    const segmentProcess = spawnFfmpegFramePipe(buildSegmentFfmpegArgs({ fps, outPath }));
    ffmpeg = segmentProcess.child;
    await streamFramesRange({
      cdp,
      stdin: ffmpeg.stdin,
      exitPromise: segmentProcess.exitPromise,
      getStderr: segmentProcess.getStderr,
      range: chunk,
      totalFrames,
      fps,
      workerIndex: chunk.index,
      workerCount,
      workerState,
    });
    const ffmpegCode = await segmentProcess.exitPromise;
    ffmpeg = null;
    if (ffmpegCode !== 0) {
      throw new Error(
        `ffmpeg segment ${chunk.index + 1} failed (code ${ffmpegCode}):\n${segmentProcess.getStderr()}`,
      );
    }
    if (!fs.existsSync(outPath)) {
      throw new Error(`ffmpeg did not produce segment file: ${outPath}`);
    }
    return outPath;
  } catch (err) {
    if (workerState) workerState.aborted = true;
    throw err;
  } finally {
    if (ffmpeg) {
      try {
        ffmpeg.stdin.destroy();
      } catch {}
      killChild(ffmpeg);
    }
    closeBrowserSession(browser, cdp);
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printUsage();
    return;
  }
  if (!opts.storyboard) {
    throw new Error("--storyboard <path> is required (run with --help for usage)");
  }
  const storyboardPath = path.resolve(opts.storyboard);
  if (!fs.existsSync(storyboardPath)) {
    throw new Error(`Storyboard file not found: ${storyboardPath}`);
  }
  let rawStoryboard;
  try {
    rawStoryboard = JSON.parse(fs.readFileSync(storyboardPath, "utf-8"));
  } catch (err) {
    throw new Error(`Invalid storyboard JSON at ${storyboardPath}: ${err.message}`);
  }

  let storyboard = normalizeStoryboard(rawStoryboard, storyboardPath, {
    requireClips: opts.requireClips,
  });
  let timeline = buildTimeline(storyboard);
  const outPath = path.resolve(
    opts.outPath ??
      path.join(path.dirname(storyboardPath), promoFilenameFromTitle(storyboard.title)),
  );
  const reviewDir = opts.reviewDir ? path.resolve(opts.reviewDir) : null;
  const music = resolveMusicMode(opts.music);

  assertBinary("ffmpeg");
  assertBinary("ffprobe");
  if (!fs.existsSync(LOGO_SVG_PATH)) {
    throw new Error(`Helix logo asset not found: ${LOGO_SVG_PATH}`);
  }
  if (!fs.existsSync(CLIENT_SCRIPT_PATH)) {
    throw new Error(`Render client runtime not found: ${CLIENT_SCRIPT_PATH}`);
  }

  let narration = null;
  let narrated = null;
  if (opts.voiceover === "edge") {
    const narrationSegments = collectNarrationSegments(storyboard, { requireAll: true });
    const cacheDir = resolveNarrationCacheDir(reviewDir);
    narration = synthesizeNarration({
      segments: narrationSegments.map((segment) => ({
        id: segment.id,
        kind: segment.kind,
        text: segment.text,
      })),
      voice: opts.voice,
      rate: DEFAULT_NARRATION_RATE,
      cacheDir,
      retries: opts.narrationRetries,
      log: (line) => console.log(line),
    });
    narrated = computeNarratedTimeline(storyboard, narration.clips);
    storyboard = narrated.storyboard;
    timeline = narrated.timeline;
  }

  const fps = opts.fps;
  const width = opts.width;
  const height = opts.height;
  const totalFrames = Math.max(1, Math.round(timeline.totalDurationSeconds * fps));
  const videoDurationSeconds = totalFrames / fps;

  const logoDataUri = `data:image/svg+xml;base64,${fs.readFileSync(LOGO_SVG_PATH).toString("base64")}`;
  const screenshotDataUris = storyboard.scenes.map((scene) => {
    if (!scene.screenshot) return null;
    const ext = path.extname(scene.screenshot).toLowerCase();
    return `data:${mimeForImage(ext)};base64,${fs.readFileSync(scene.screenshot).toString("base64")}`;
  });
  const palette = PALETTES[storyboard.theme];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-video-"));
  let browser = null;
  let cdp = null;
  let ffmpeg = null;
  let tempOutPath = null;
  let published = false;

  try {
    let narrationWavPath = null;
    let narrationTimeline = null;
    if (opts.voiceover === "edge") {
      narrationWavPath = path.join(tempDir, "narration.wav");
      narrationTimeline = buildNarrationTimeline({
        segments: narrated.segments.map((segment) => ({
          id: segment.id,
          kind: segment.kind,
          text: segment.text,
          textHash: segment.textHash,
          startSeconds: segment.startSeconds,
          endSeconds: segment.endSeconds,
          durationSeconds: segment.effectiveDurationSeconds,
          wavPath: segment.wavPath,
        })),
        totalDurationSeconds: timeline.totalDurationSeconds,
        outputPath: narrationWavPath,
      });
    }

    let musicWavPath = null;
    if (music.mode === "auto") {
      musicWavPath = path.join(tempDir, "music.wav");
      generatePromoMusic({
        durationSec: videoDurationSeconds + 0.5,
        introSec: timeline.introDurationSeconds,
        outroStartSec: Math.max(
          timeline.introDurationSeconds,
          timeline.totalDurationSeconds - timeline.outroDurationSeconds,
        ),
        musicDirection: storyboard.musicDirection,
        outputPath: musicWavPath,
      });
    }

    const liveFrameUrls = storyboard.scenes.map((scene, index) => {
      if (!scene.clip) return null;
      const frames = extractLiveSceneFrames(scene, index, fps, tempDir);
      console.log(`PROMO_VIDEO_LIVE_SCENE ${scene.id} frames=${frames.length}`);
      return frames;
    });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    tempOutPath = makeTempOutputPath(outPath);
    const htmlPath = path.join(tempDir, "render.html");
    fs.writeFileSync(
      htmlPath,
      buildRenderHtml({
        storyboard,
        timeline,
        logoDataUri,
        screenshotDataUris,
        palette,
        width,
        height,
        fps,
        liveFrameUrls,
      }),
      "utf-8",
    );

    const chunks = planFrameChunks(totalFrames, opts.workers);
    const browserPath = discoverBrowser(opts.browser);
    if (chunks.length === 1) {
      browser = await launchHeadlessBrowser(browserPath, width, height);
      const pageWsUrl = await fetchPageWsUrl(browser.cdpPort);
      cdp = await CdpClient.connect(pageWsUrl);
      await initializeRenderPage(cdp, htmlPath, width, height);

      const ffmpegArgs = buildFfmpegArgs({
        fps,
        outPath: tempOutPath,
        musicMode: music.mode,
        musicWavPath,
        customTrackPath: music.trackPath,
        totalDurationSeconds: videoDurationSeconds,
        voiceoverMode: opts.voiceover,
        narrationWavPath,
      });
      const ffmpegProcess = spawnFfmpegFramePipe(ffmpegArgs);
      ffmpeg = ffmpegProcess.child;
      await streamFramesRange({
        cdp,
        stdin: ffmpeg.stdin,
        exitPromise: ffmpegProcess.exitPromise,
        getStderr: ffmpegProcess.getStderr,
        range: chunks[0],
        totalFrames,
        fps,
      });
      const ffmpegCode = await ffmpegProcess.exitPromise;
      ffmpeg = null;
      if (ffmpegCode !== 0) {
        throw new Error(`ffmpeg failed (code ${ffmpegCode}):\n${ffmpegProcess.getStderr()}`);
      }
      if (!fs.existsSync(tempOutPath)) {
        throw new Error(`ffmpeg did not produce the temp output file: ${tempOutPath}`);
      }
    } else {
      console.log(`PROMO_VIDEO_WORKERS ${chunks.length}`);
      const workerState = { aborted: false };
      const segmentPaths = chunks.map((chunk) =>
        path.join(tempDir, `segment-${String(chunk.index + 1).padStart(2, "0")}.mp4`),
      );
      const settled = await Promise.allSettled(
        chunks.map((chunk, index) =>
          renderVideoSegment({
            chunk,
            workerCount: chunks.length,
            totalFrames,
            fps,
            width,
            height,
            browserPath,
            htmlPath,
            outPath: segmentPaths[index],
            workerState,
          }),
        ),
      );
      const failed = settled.find((entry) => entry.status === "rejected");
      if (failed) {
        throw failed.reason;
      }
      const renderedSegments = settled.map((entry) => entry.value);
      const concatListPath = path.join(tempDir, "concat.txt");
      fs.writeFileSync(concatListPath, buildConcatListContent(renderedSegments), "utf-8");
      const finalArgs = buildConcatFfmpegArgs({
        outPath: tempOutPath,
        concatListPath,
        musicMode: music.mode,
        musicWavPath,
        customTrackPath: music.trackPath,
        totalDurationSeconds: videoDurationSeconds,
        voiceoverMode: opts.voiceover,
        narrationWavPath,
      });
      const finalResult = await runFfmpegCaptureAsync(finalArgs);
      if (finalResult.status !== 0) {
        throw new Error(
          `ffmpeg concat/mux failed (code ${finalResult.status}):\n${finalResult.stderr}`,
        );
      }
      if (!fs.existsSync(tempOutPath)) {
        throw new Error(`ffmpeg did not produce the temp output file: ${tempOutPath}`);
      }
    }

    const probe = probeVideo(tempOutPath);
    if (
      !Number.isFinite(probe.durationSeconds) ||
      Math.abs(probe.durationSeconds - videoDurationSeconds) > Math.max(0.5, 2 / fps)
    ) {
      throw new Error(
        `Rendered duration ${probe.durationSeconds}s does not match expected ${videoDurationSeconds}s`,
      );
    }
    const [, loudness] = await Promise.all([
      verifyVideoDecodesAsync(tempOutPath),
      opts.voiceover === "edge"
        ? measureAudioLoudnessAsync(tempOutPath).catch((err) => ({
            error: err instanceof Error ? err.message : String(err),
          }))
        : Promise.resolve(null),
    ]);
    publishRenderedFile(tempOutPath, outPath);
    published = true;

    let voiceoverMetadata = null;
    if (opts.voiceover === "edge") {
      const timelineByKey = new Map(
        narrationTimeline.segments.map((placement) => [`${placement.kind}:${placement.id}`, placement]),
      );
      const voiceoverSegments = narrated.segments.map((segment) => {
        const placement = timelineByKey.get(`${segment.kind}:${segment.id}`) ?? null;
        return {
          kind: segment.kind,
          id: segment.id,
          text: segment.text,
          textHash: segment.textHash,
          cacheKey: segment.cacheKey,
          cacheHit: segment.cacheHit,
          authoredDurationSeconds: segment.authoredDurationSeconds,
          ttsDurationSeconds: segment.ttsDurationSeconds,
          minDurationSeconds: segment.minDurationSeconds,
          effectiveDurationSeconds: segment.effectiveDurationSeconds,
          startSeconds: placement?.startSeconds ?? segment.startSeconds,
          endSeconds: placement?.endSeconds ?? segment.endSeconds,
          clipStartSeconds: placement?.clipStartSeconds ?? segment.clipStartSeconds,
          clipEndSeconds: placement?.clipEndSeconds ?? segment.clipEndSeconds,
          clipDurationSeconds: placement?.clipDurationSeconds ?? segment.ttsDurationSeconds,
          trailingSilenceSeconds: placement?.trailingSilenceSeconds ?? segment.trailingSilenceSeconds,
          truncated: placement?.truncated ?? segment.truncated,
          wavPath: segment.wavPath,
        };
      });
      voiceoverMetadata = buildVoiceoverMetadata({
        voice: opts.voice,
        rate: DEFAULT_NARRATION_RATE,
        leadInSeconds: DEFAULT_LEAD_IN_SECONDS,
        tailSeconds: DEFAULT_TAIL_SECONDS,
        cacheDir: narration.cacheDir,
        totalNarratedDurationSeconds: narration.totalClipDurationSeconds,
        totalDurationSeconds: Number(timeline.totalDurationSeconds.toFixed(3)),
        segments: voiceoverSegments,
        audio: {
          stream: probe.audio,
          loudness,
          narrationTimelineSeconds: narrationTimeline.durationSeconds,
        },
      });
    }

    let review = null;
    if (reviewDir) {
      if (!cdp) {
        browser = await launchHeadlessBrowser(browserPath, width, height);
        const pageWsUrl = await fetchPageWsUrl(browser.cdpPort);
        cdp = await CdpClient.connect(pageWsUrl);
        await cdp.send("Page.enable");
      }
      review = await buildReviewArtifacts({
        cdp,
        outPath,
        reviewDir,
        storyboardPath,
        storyboard,
        timeline,
        probe,
        videoDurationSeconds,
        fps,
        music,
        tempDir,
        voiceoverMetadata,
      });
    }

    console.log(`PROMO_VIDEO_RENDERED ${outPath}`);
    console.log(`PROMO_VIDEO_DURATION_SECONDS ${Number(probe.durationSeconds).toFixed(3)}`);
    console.log(`PROMO_VIDEO_FRAMES ${totalFrames}`);
    console.log(`PROMO_VIDEO_MUSIC_MODE ${music.mode}`);
    if (opts.voiceover === "edge") {
      console.log(`PROMO_VIDEO_VOICEOVER_MODE edge`);
      console.log(`PROMO_VIDEO_VOICEOVER_VOICE ${opts.voice}`);
    }
    console.log(
      `PROMO_VIDEO_AUDIO ${probe.audio ? `${probe.audio.codec} ${probe.audio.sampleRate}Hz ${probe.audio.channels}ch` : "none"}`,
    );
    if (review) {
      console.log(`PROMO_VIDEO_REVIEW_METADATA ${review.metadataPath}`);
      console.log(`PROMO_VIDEO_CONTACT_SHEET ${review.contactSheetPath}`);
      console.log(`PROMO_VIDEO_REVIEW_FRAMES ${review.reviewFrames.map((f) => f.file).join(",")}`);
    }
  } finally {
    if (ffmpeg) {
      try {
        ffmpeg.stdin.destroy();
      } catch {}
      killChild(ffmpeg);
    }
    if (tempOutPath && !published) {
      try {
        fs.rmSync(tempOutPath, { force: true });
      } catch {}
    }
    closeBrowserSession(browser, cdp);
    if (opts.keepTemp) {
      console.log(`PROMO_VIDEO_TEMP ${tempDir}`);
    } else {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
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
  main(process.argv.slice(2)).catch((err) => {
    console.error(`promo-video error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
