/**
 * Shared Production Pipeline Configuration, Target Registry & FFmpeg Argument Builders.
 *
 * Single Source of Truth: `promo/src/design/cues.json`
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCuesContract } from "./cue-sheet.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROMO_ROOT = path.resolve(__dirname, "../..");
export const DEFAULT_OUT_DIR = path.join(PROMO_ROOT, "out");
export const PUBLIC_DIR = path.join(PROMO_ROOT, "public");

export const PRIMARY_TARGETS = [
  "captain-16x9",
  "captain-9x16",
  "simple-vs-advanced",
  "simple-vs-advanced-9x16",
  "promo-16x9",
];

/**
 * Build the canonical render target definitions directly from `cues.json`.
 */
export function getTargets(contract = loadCuesContract()) {
  const { compositions, safeZones } = contract;
  return {
    "captain-16x9": {
      key: "captain-16x9",
      slug: "helix-captain-bliss-16x9",
      compositionId: compositions.captainBliss.idLandscape,
      width: safeZones.landscape.width,
      height: safeZones.landscape.height,
      durationSeconds: compositions.captainBliss.durationSeconds,
      durationFrames: compositions.captainBliss.durationFrames,
      audioRelPath: compositions.captainBliss.audioFile,
      audioScript: "scripts/generate-captain-audio.mjs",
      outputFile: "helix-captain-bliss-16x9.mp4",
      heroThumbSec: 13.5,
      isVertical: false,
    },
    "captain-9x16": {
      key: "captain-9x16",
      slug: "helix-captain-bliss-9x16",
      compositionId: compositions.captainBliss.idVertical,
      width: safeZones.vertical.width,
      height: safeZones.vertical.height,
      durationSeconds: compositions.captainBliss.durationSeconds,
      durationFrames: compositions.captainBliss.durationFrames,
      audioRelPath: compositions.captainBliss.audioFile,
      audioScript: "scripts/generate-captain-audio.mjs",
      outputFile: "helix-captain-bliss-9x16.mp4",
      heroThumbSec: 13.5,
      isVertical: true,
    },
    "captain-workflow-16x9": {
      key: "captain-workflow-16x9",
      slug: "helix-captain-workflow-16x9",
      compositionId: compositions.captainWorkflow.idLandscape,
      width: safeZones.landscape.width,
      height: safeZones.landscape.height,
      durationSeconds: compositions.captainWorkflow.durationSeconds,
      durationFrames: compositions.captainWorkflow.durationFrames,
      audioRelPath: compositions.captainWorkflow.audioFile,
      audioScript: "scripts/generate-captain-workflow-audio.mjs",
      outputFile: "helix-captain-workflow-16x9.mp4",
      heroThumbSec: 24.3,
      isVertical: false,
    },
    "captain-workflow-9x16": {
      key: "captain-workflow-9x16",
      slug: "helix-captain-workflow-9x16",
      compositionId: compositions.captainWorkflow.idVertical,
      width: safeZones.vertical.width,
      height: safeZones.vertical.height,
      durationSeconds: compositions.captainWorkflow.durationSeconds,
      durationFrames: compositions.captainWorkflow.durationFrames,
      audioRelPath: compositions.captainWorkflow.audioFile,
      audioScript: "scripts/generate-captain-workflow-audio.mjs",
      outputFile: "helix-captain-workflow-9x16.mp4",
      heroThumbSec: 24.3,
      isVertical: true,
    },
    "simple-vs-advanced": {
      key: "simple-vs-advanced",
      slug: "helix-simple-vs-advanced-16x9",
      compositionId: compositions.simpleVsAdvanced.idLandscape,
      width: safeZones.landscape.width,
      height: safeZones.landscape.height,
      durationSeconds: compositions.simpleVsAdvanced.durationSeconds,
      durationFrames: compositions.simpleVsAdvanced.durationFrames,
      audioRelPath: compositions.simpleVsAdvanced.audioFile,
      audioScript: "scripts/generate-captain-audio.mjs",
      outputFile: "helix-simple-vs-advanced-16x9.mp4",
      heroThumbSec: 14.5,
      isVertical: false,
    },
    "simple-vs-advanced-9x16": {
      key: "simple-vs-advanced-9x16",
      slug: "helix-simple-vs-advanced-9x16",
      compositionId: compositions.simpleVsAdvanced.idVertical,
      width: safeZones.vertical.width,
      height: safeZones.vertical.height,
      durationSeconds: compositions.simpleVsAdvanced.durationSeconds,
      durationFrames: compositions.simpleVsAdvanced.durationFrames,
      audioRelPath: compositions.simpleVsAdvanced.audioFile,
      audioScript: "scripts/generate-captain-audio.mjs",
      outputFile: "helix-simple-vs-advanced-9x16.mp4",
      heroThumbSec: 14.5,
      isVertical: true,
    },
    "promo-16x9": {
      key: "promo-16x9",
      slug: "helix-promo-16x9",
      compositionId: compositions.helixPromo.idLandscape,
      width: safeZones.landscape.width,
      height: safeZones.landscape.height,
      durationSeconds: compositions.helixPromo.durationSeconds,
      durationFrames: compositions.helixPromo.durationFrames,
      audioRelPath: compositions.helixPromo.audioFile,
      audioScript: "scripts/generate-audio.mjs",
      outputFile: "helix-promo-16x9.mp4",
      heroThumbSec: 65.5,
      isVertical: false,
    },
    "promo-9x16": {
      key: "promo-9x16",
      slug: "helix-promo-9x16",
      compositionId: compositions.helixPromo.idVertical,
      width: safeZones.vertical.width,
      height: safeZones.vertical.height,
      durationSeconds: compositions.helixPromo.durationSeconds,
      durationFrames: compositions.helixPromo.durationFrames,
      audioRelPath: compositions.helixPromo.audioFile,
      audioScript: "scripts/generate-audio.mjs",
      outputFile: "helix-promo-9x16.mp4",
      heroThumbSec: 65.5,
      isVertical: true,
    },
  };
}

/**
 * Parse CLI arguments for `pipeline.mjs` and `qa-verify.mjs`.
 */
export function parseCliArgs(argv, validTargets = Object.keys(getTargets())) {
  const opts = {
    targetRaw: "all",
    targets: [...PRIMARY_TARGETS],
    preview: false,
    skipAudio: false,
    skipRender: false,
    qaOnly: false,
    outDir: DEFAULT_OUT_DIR,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--preview") {
      opts.preview = true;
    } else if (arg === "--skip-audio") {
      opts.skipAudio = true;
    } else if (arg === "--skip-render") {
      opts.skipRender = true;
    } else if (arg === "--qa-only") {
      opts.qaOnly = true;
    } else if (arg === "--target" || arg === "-t") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${arg}`);
      }
      opts.targetRaw = next;
    } else if (arg.startsWith("--target=")) {
      opts.targetRaw = arg.slice("--target=".length);
    } else if (arg === "--out-dir") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${arg}`);
      }
      opts.outDir = path.resolve(next);
    } else if (arg.startsWith("--out-dir=")) {
      opts.outDir = path.resolve(arg.slice("--out-dir=".length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (opts.targetRaw === "all") {
    opts.targets = [...PRIMARY_TARGETS];
  } else {
    const requested = opts.targetRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (requested.length === 0) {
      throw new Error("No targets specified.");
    }
    const invalid = requested.filter((t) => !validTargets.includes(t));
    if (invalid.length > 0) {
      throw new Error(
        `Invalid target(s): ${invalid.join(", ")}. Valid targets: ${validTargets.join(", ")}, all`
      );
    }
    opts.targets = [...new Set(requested)];
  }

  return opts;
}

/**
 * Build FFmpeg arguments for social-media delivery encoding:
 * - H.264 High Profile, yuv420p, explicit BT.709 color metadata + VUI flags
 * - Single-generation 320 kbps AAC 48 kHz stereo muxed straight from mastered WAV
 * - Web-optimized `-movflags +faststart`
 */
export function buildSocialEncodeArgs({
  inputVideoPath,
  inputAudioPath,
  outputPath,
  durationSeconds,
  preview = false,
  videoSpec = {},
  audioBitrateKbps = 320,
}) {
  const crf = preview ? 22 : (videoSpec.crf ?? 16);
  const preset = preview ? "veryfast" : "slow";
  const colorSpace = videoSpec.colorSpace ?? "bt709";
  const colorPrimaries = videoSpec.colorPrimaries ?? "bt709";
  const colorTransfer = videoSpec.colorTransfer ?? "bt709";
  const colorRange = videoSpec.colorRange ?? "tv";
  const sampleRate = videoSpec.audioSampleRate ?? 48000;

  const args = [
    "-hide_banner",
    "-y",
    "-i", inputVideoPath,
  ];

  if (inputAudioPath) {
    args.push("-i", inputAudioPath);
  }

  args.push(
    "-map", "0:v:0",
    "-map", inputAudioPath ? "1:a:0" : "0:a:0",
    "-c:v", "libx264",
    "-profile:v", "high",
    "-level:v", "4.2",
    "-preset", preset,
    "-crf", String(crf),
    "-pix_fmt", videoSpec.pixelFormat ?? "yuv420p",
    "-colorspace", colorSpace,
    "-color_primaries", colorPrimaries,
    "-color_trc", colorTransfer,
    "-color_range", colorRange,
    "-x264-params", `colorprim=${colorPrimaries}:transfer=${colorTransfer}:colormatrix=${colorSpace}`,
    // Prevent lossy AAC MDCT inter-sample overshoot from exceeding -1.0 dBTP
    "-af", `aresample=${sampleRate * 4},alimiter=limit=-2.0dB:level=false:attack=1.0:release=35,aresample=${sampleRate}`,
    "-c:a", videoSpec.audioCodec ?? "aac",
    "-b:a", `${audioBitrateKbps}k`,
    "-ar", String(sampleRate),
    "-ac", "2",
    "-movflags", "+faststart",
  );

  if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
    args.push("-t", durationSeconds.toFixed(3));
  }

  args.push(outputPath);
  return args;
}

/**
 * Build FFmpeg video filter for an evenly-spaced storyboard contact sheet.
 */
export function buildContactSheetFilter({
  durationSeconds,
  cols = 4,
  rows = 3,
  tileWidth = 480,
}) {
  const totalFrames = cols * rows;
  const sampleFps = totalFrames / Math.max(durationSeconds, 1);
  return [
    `fps=${sampleFps.toFixed(6)}`,
    `scale=${tileWidth}:-2:flags=lanczos`,
    `tile=${cols}x${rows}:padding=8:margin=8:color=0x0b0f17`,
  ].join(",");
}

/**
 * Build FFmpeg video filter drawing translucent TikTok/Reels/Shorts safe-zone guides
 * onto a 9:16 vertical hero frame.
 */
export function buildSafeZoneOverlayFilter(safeZone) {
  const { width, height, top, bottom, left, right } = safeZone;
  const safeW = width - left - right;
  const safeH = height - top - bottom;
  return [
    // Top danger zone (status bar / Following-ForYou header)
    `drawbox=x=0:y=0:w=${width}:h=${top}:color=red@0.24:t=fill`,
    // Bottom danger zone (caption / audio ticker / CTA)
    `drawbox=x=0:y=${height - bottom}:w=${width}:h=${bottom}:color=red@0.24:t=fill`,
    // Right danger zone (like / comment / share buttons)
    `drawbox=x=${width - right}:y=${top}:w=${right}:h=${safeH}:color=orange@0.24:t=fill`,
    // Left margin guide
    `drawbox=x=0:y=${top}:w=${left}:h=${safeH}:color=orange@0.18:t=fill`,
    // Crisp emerald safe-zone inner border
    `drawbox=x=${left}:y=${top}:w=${safeW}:h=${safeH}:color=0x10b981@0.95:t=4`,
  ].join(",");
}
