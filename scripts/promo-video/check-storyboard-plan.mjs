#!/usr/bin/env node
/**
 * Deterministic storyboard plan preflight for Helix Feature Promo Videos.
 *
 * Validates a storyboard against the live-clips manifest before the render:
 *  - every scene has a live clip listed in the manifest;
 *  - trimStartSeconds and trimEndSeconds are present, ordered, and inside the
 *    manifest clipDurationSeconds;
 *  - durationSeconds fits inside the trim window;
 *  - when narration is active, the estimated TTS duration (word count at
 *    NARRATION_WORDS_PER_SECOND plus the renderer lead-in/tail constants)
 *    fits inside the trim window and the effective scene midpoint falls
 *    inside the trim window.
 *
 * Exits 0 when valid, non-zero when invalid. Used by the feature-promo-video
 * workflow after write_storyboard and before render_promo_video.
 *
 * CLI:
 *   node scripts/promo-video/check-storyboard-plan.mjs \
 *     --storyboard <storyboard.json> --manifest <live-clips/manifest.json> \
 *     [--voiceover auto|none|edge] [--voice <id>] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LEAD_IN_SECONDS,
  DEFAULT_TAIL_SECONDS,
  NARRATION_WORDS_PER_SECOND,
  estimateNarratedDurationSeconds,
} from "./render-promo-video.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const EPSILON = 1e-6;
const VOICEOVER_VALUES = new Set(["auto", "none", "edge"]);

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args[0] === "--") args.shift();
  const opts = {
    storyboard: null,
    manifest: null,
    voiceover: "auto",
    voice: null,
    json: false,
    help: false,
  };

  const requireValue = (flag, value) => {
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--storyboard") {
      opts.storyboard = requireValue(arg, args[i + 1]);
      i += 1;
    } else if (arg.startsWith("--storyboard=")) {
      opts.storyboard = arg.slice("--storyboard=".length);
    } else if (arg === "--manifest") {
      opts.manifest = requireValue(arg, args[i + 1]);
      i += 1;
    } else if (arg.startsWith("--manifest=")) {
      opts.manifest = arg.slice("--manifest=".length);
    } else if (arg === "--voiceover") {
      const value = requireValue(arg, args[i + 1]).trim().toLowerCase();
      if (!VOICEOVER_VALUES.has(value)) {
        throw new Error(`Invalid --voiceover "${value}" (expected auto, none, or edge)`);
      }
      opts.voiceover = value;
      i += 1;
    } else if (arg.startsWith("--voiceover=")) {
      const value = arg.slice("--voiceover=".length).trim().toLowerCase();
      if (!VOICEOVER_VALUES.has(value)) {
        throw new Error(`Invalid --voiceover "${value}" (expected auto, none, or edge)`);
      }
      opts.voiceover = value;
    } else if (arg === "--voice") {
      opts.voice = requireValue(arg, args[i + 1]);
      i += 1;
    } else if (arg.startsWith("--voice=")) {
      opts.voice = arg.slice("--voice=".length);
    } else if (!arg.startsWith("-") && !opts.storyboard) {
      opts.storyboard = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function readJsonFile(filePath, label) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} file not found: ${resolved}`);
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  } catch (err) {
    throw new Error(`Invalid ${label} JSON at ${resolved}: ${err.message}`);
  }
  return { path: resolved, data };
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveClipCandidates(rawClip, storyboardDir, repoRoot) {
  return path.isAbsolute(rawClip)
    ? [path.resolve(rawClip)]
    : [path.resolve(storyboardDir, rawClip), path.resolve(repoRoot, rawClip)];
}

function findManifestClip(rawClip, storyboardDir, manifestClips, repoRoot) {
  if (typeof rawClip !== "string" || rawClip.trim() === "") return null;
  const trimmed = rawClip.trim();
  const candidatePaths = new Set(
    resolveClipCandidates(trimmed, storyboardDir, repoRoot).map(normalizedPathForCompare),
  );
  for (const entry of manifestClips) {
    if (!entry || typeof entry !== "object") continue;
    const manifestClip = firstDefined(entry.clip, entry.clipPath, entry.clip_path);
    if (typeof manifestClip === "string" && manifestClip.trim() !== "") {
      const normalized = normalizedPathForCompare(manifestClip.trim());
      if (candidatePaths.has(normalized)) return entry;
      const relative = firstDefined(entry.relativeClipPath, entry.relative_clip_path);
      if (typeof relative === "string" && relative.trim() !== "") {
        const relativeToClip = path.resolve(path.dirname(path.resolve(manifestClip.trim())), relative.trim());
        const relativeToRepo = path.resolve(repoRoot, relative.trim());
        if (
          candidatePaths.has(normalizedPathForCompare(relativeToClip)) ||
          candidatePaths.has(normalizedPathForCompare(relativeToRepo))
        ) {
          return entry;
        }
      }
    }
  }
  return null;
}

function readSceneItem(container, keys) {
  for (const key of keys) {
    const value = container[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function validateStoryboardPlan({
  storyboard,
  manifest,
  storyboardPath = null,
  manifestPath = null,
  repoRoot = REPO_ROOT,
  voiceoverMode = "auto",
  wordsPerSecond = NARRATION_WORDS_PER_SECOND,
  leadInSeconds = DEFAULT_LEAD_IN_SECONDS,
  tailSeconds = DEFAULT_TAIL_SECONDS,
} = {}) {
  if (!VOICEOVER_VALUES.has(voiceoverMode)) {
    throw new Error(`Invalid voiceoverMode "${voiceoverMode}" (expected auto, none, or edge)`);
  }
  if (!Number.isFinite(wordsPerSecond) || wordsPerSecond <= 0) {
    throw new Error(`wordsPerSecond must be a positive number (got ${wordsPerSecond})`);
  }

  const errors = [];
  const storyboardDir = storyboardPath
    ? path.dirname(path.resolve(storyboardPath))
    : repoRoot;

  if (!storyboard || typeof storyboard !== "object" || Array.isArray(storyboard)) {
    errors.push("Storyboard must be a JSON object");
  }
  const rawScenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : [];
  if (rawScenes.length === 0) {
    errors.push("Storyboard 'scenes' must be a non-empty array");
  }
  const manifestClips = Array.isArray(manifest?.clips) ? manifest.clips : null;
  if (!manifestClips) {
    errors.push("Live-clips manifest must include a 'clips' array");
  }

  const narrationRequired = voiceoverMode === "edge";
  const narrationEnabled = voiceoverMode !== "none";
  const scenes = [];

  rawScenes.forEach((scene, index) => {
    const label = `scenes[${index}]`;
    const sceneErrors = [];
    const addError = (message) => {
      sceneErrors.push(message);
      errors.push(message);
    };
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
      addError(`${label} must be an object`);
      scenes.push({ index, id: null, ok: false, errors: sceneErrors });
      return;
    }

    const rawId = firstDefined(scene.id, scene.view, scene.label, `scene-${index + 1}`);
    const sceneId = String(rawId ?? `scene-${index + 1}`).trim() || `scene-${index + 1}`;
    const rawClip = firstDefined(
      scene.clip,
      scene.clipPath,
      scene.clip_path,
      scene.video,
      scene.videoPath,
      scene.video_path,
    );
    const clip = typeof rawClip === "string" ? rawClip.trim() : "";
    const trimStartRaw = firstDefined(
      scene.trimStartSeconds,
      scene.trimStart,
      scene.trim_start_seconds,
      scene.clipStartSeconds,
      scene.clip_start_seconds,
    );
    const trimEndRaw = firstDefined(
      scene.trimEndSeconds,
      scene.trimEnd,
      scene.trim_end_seconds,
      scene.clipEndSeconds,
      scene.clip_end_seconds,
    );
    const durationRaw = firstDefined(
      scene.durationSeconds,
      scene.duration_seconds,
      scene.duration,
      scene.seconds,
    );
    const rawNarration = firstDefined(scene.narration, scene.narrationText, scene.narration_text);
    const narration = typeof rawNarration === "string" ? rawNarration.trim() : "";

    if (!clip) {
      addError(`Scene "${sceneId}": missing live clip path`);
    }

    let manifestEntry = null;
    if (clip && manifestClips) {
      manifestEntry = findManifestClip(clip, storyboardDir, manifestClips, repoRoot);
      if (!manifestEntry) {
        addError(`Scene "${sceneId}": clip "${clip}" is not listed in the live-clips manifest`);
      }
    }

    const trimStart = typeof trimStartRaw === "number" && Number.isFinite(trimStartRaw) ? trimStartRaw : null;
    const trimEnd = typeof trimEndRaw === "number" && Number.isFinite(trimEndRaw) ? trimEndRaw : null;
    if (trimStartRaw === undefined) {
      addError(`Scene "${sceneId}": trimStartSeconds is required`);
    } else if (trimStart === null || trimStart < 0) {
      addError(`Scene "${sceneId}": trimStartSeconds must be a non-negative number (got ${JSON.stringify(trimStartRaw)})`);
    }
    if (trimEndRaw === undefined) {
      addError(`Scene "${sceneId}": trimEndSeconds is required`);
    } else if (trimEnd === null || trimEnd <= 0) {
      addError(`Scene "${sceneId}": trimEndSeconds must be a positive number (got ${JSON.stringify(trimEndRaw)})`);
    }
    if (trimStart !== null && trimEnd !== null && !(trimEnd > trimStart)) {
      addError(
        `Scene "${sceneId}": trimEndSeconds ${trimEnd}s must be greater than trimStartSeconds ${trimStart}s`,
      );
    }

    const clipDurationRaw = manifestEntry?.clipDurationSeconds;
    const clipDuration =
      typeof clipDurationRaw === "number" && Number.isFinite(clipDurationRaw) && clipDurationRaw > 0
        ? clipDurationRaw
        : null;
    if (manifestEntry && clipDuration === null) {
      addError(
        `Scene "${sceneId}": manifest entry for clip "${clip}" is missing a positive clipDurationSeconds`,
      );
    }
    if (clipDuration !== null && trimEnd !== null && trimEnd > clipDuration + EPSILON) {
      addError(
        `Scene "${sceneId}": trimEndSeconds ${trimEnd}s exceeds the manifest clipDurationSeconds ${clipDuration}s for clip "${clip}"`,
      );
    }
    if (clipDuration !== null && trimStart !== null && trimStart >= clipDuration) {
      addError(
        `Scene "${sceneId}": trimStartSeconds ${trimStart}s must be less than the manifest clipDurationSeconds ${clipDuration}s`,
      );
    }

    const duration =
      typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw > 0
        ? durationRaw
        : null;
    if (duration === null) {
      addError(`Scene "${sceneId}": durationSeconds must be a positive number`);
    }

    const trimValid =
      trimStart !== null &&
      trimEnd !== null &&
      trimStart >= 0 &&
      trimEnd > trimStart &&
      (clipDuration === null || (trimEnd <= clipDuration + EPSILON && trimStart < clipDuration));
    const trimWindowSeconds = trimValid ? trimEnd - trimStart : null;

    if (duration !== null && trimValid && duration > trimWindowSeconds + EPSILON) {
      addError(
        `Scene "${sceneId}": durationSeconds ${duration}s exceeds trim window ${trimStart}s-${trimEnd}s (${trimWindowSeconds.toFixed(3)}s)`,
      );
    }

    let narrationSummary = null;
    let effectiveDurationSeconds = duration;
    let midpointSeconds = null;
    let midpointInsideTrim = null;

    if (narrationRequired && !narration) {
      addError(`Scene "${sceneId}": narration is required when voiceover is edge`);
    }

    if (narrationEnabled && narration && duration !== null) {
      const estimate = estimateNarratedDurationSeconds(duration, narration, {
        wordsPerSecond,
        leadInSeconds,
        tailSeconds,
      });
      effectiveDurationSeconds = estimate.estimatedDurationSeconds;
      narrationSummary = {
        words: estimate.wordCount,
        wordsPerSecond,
        leadInSeconds,
        tailSeconds,
        estimatedTtsSeconds: estimate.estimatedTtsDurationSeconds,
        estimatedDurationSeconds: estimate.estimatedDurationSeconds,
        minDurationSeconds: estimate.minDurationSeconds,
      };
      if (trimValid && effectiveDurationSeconds > trimWindowSeconds + EPSILON) {
        addError(
          `Scene "${sceneId}": narration estimate ${effectiveDurationSeconds.toFixed(3)}s (authored ${duration}s, ${estimate.wordCount} words at ${wordsPerSecond} words/sec plus ${leadInSeconds}s lead-in and ${tailSeconds}s tail) exceeds trim window ${trimStart}s-${trimEnd}s (${trimWindowSeconds.toFixed(3)}s); shorten the narration or widen the trim window`,
        );
      }
    }

    if (trimValid && effectiveDurationSeconds !== null && effectiveDurationSeconds !== undefined) {
      midpointSeconds = trimStart + effectiveDurationSeconds / 2;
      midpointInsideTrim =
        midpointSeconds >= trimStart - EPSILON &&
        midpointSeconds <= trimEnd + EPSILON &&
        (clipDuration === null || midpointSeconds <= clipDuration + EPSILON);
      if (!midpointInsideTrim) {
        addError(
          `Scene "${sceneId}": effective midpoint ${midpointSeconds.toFixed(3)}s falls outside trim window ${trimStart}s-${trimEnd}s`,
        );
      }
    }

    scenes.push({
      index,
      id: sceneId,
      ok: sceneErrors.length === 0,
      errors: sceneErrors,
      clip: clip || null,
      manifestClip:
        manifestEntry && typeof manifestEntry.clip === "string" ? manifestEntry.clip : null,
      clipDurationSeconds: clipDuration,
      trimStartSeconds: trimStart,
      trimEndSeconds: trimEnd,
      trimWindowSeconds,
      durationSeconds: duration,
      effectiveDurationSeconds,
      midpointSeconds: midpointSeconds === null ? null : Number(midpointSeconds.toFixed(3)),
      midpointInsideTrim,
      narration: narrationSummary,
    });
  });

  return {
    ok: errors.length === 0,
    storyboardPath: storyboardPath ? path.resolve(storyboardPath) : null,
    manifestPath: manifestPath ? path.resolve(manifestPath) : null,
    voiceoverMode,
    wordsPerSecond,
    leadInSeconds,
    tailSeconds,
    errorCount: errors.length,
    errors,
    scenes,
  };
}

export function checkStoryboardPlanFiles(storyboardPath, manifestPath, options = {}) {
  const { path: resolvedStoryboardPath, data: storyboard } = readJsonFile(
    storyboardPath,
    "Storyboard",
  );
  const { path: resolvedManifestPath, data: manifest } = readJsonFile(
    manifestPath,
    "Live-clips manifest",
  );
  return validateStoryboardPlan({
    storyboard,
    manifest,
    storyboardPath: resolvedStoryboardPath,
    manifestPath: resolvedManifestPath,
    ...options,
  });
}

export function formatPlanErrors(errors) {
  return (Array.isArray(errors) ? errors : []).map((message) => `  - ${message}`).join("\n");
}

export function storyboardPlanCheckUsage() {
  return [
    "Usage:",
    "  node scripts/promo-video/check-storyboard-plan.mjs --storyboard <storyboard.json> --manifest <live-clips/manifest.json> [--voiceover auto|none|edge] [--voice <id>] [--json]",
  ].join("\n");
}

export function runCli(
  argv,
  {
    log = (line) => console.log(line),
    error = (line) => console.error(line),
  } = {},
) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      log(storyboardPlanCheckUsage());
      return 0;
    }
    if (!opts.storyboard || !opts.manifest) {
      error(`Missing --storyboard and --manifest paths.\n${storyboardPlanCheckUsage()}`);
      return 1;
    }
    const result = checkStoryboardPlanFiles(opts.storyboard, opts.manifest, {
      voiceoverMode: opts.voiceover,
    });
    if (opts.json) {
      log(JSON.stringify({ ...result, voice: opts.voice ?? null }, null, 2));
    } else if (result.ok) {
      log(
        `Storyboard plan OK: ${result.scenes.length} scene(s) validated against the live-clips manifest.`,
      );
    } else {
      error(`Storyboard plan check failed with ${result.errors.length} error(s):`);
      error(formatPlanErrors(result.errors));
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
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
  process.exitCode = runCli(process.argv.slice(2));
}
