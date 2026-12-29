#!/usr/bin/env node
/**
 * Mandatory Click-Frame Visual QA Still Renderer for Helix Captain Workflow.
 *
 * Renders exact Remotion stills at EVERY hero click/highlight frame (1 frame before
 * click so cursor tip + glow box sit dead-center on the button) plus the end card,
 * for BOTH `HelixCaptainWorkflowLandscape` (16x9) and `HelixCaptainWorkflowVertical` (9x16)
 * into `promo/out/qa/click-check-*.png`.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadCuesContract } from "./lib/cue-sheet.mjs";
import { PROMO_ROOT, DEFAULT_OUT_DIR } from "./lib/pipeline-config.mjs";

const REMOTION_CLI = path.join(PROMO_ROOT, "node_modules", "@remotion", "cli", "remotion-cli.js");
const QA_DIR = path.join(DEFAULT_OUT_DIR, "qa");

function main() {
  const contract = loadCuesContract();
  const cw = contract.compositions.captainWorkflow;
  const { cues } = cw;

  // Render at clickFrame - 1 so cursorProgress === 1.0 (arrow tip dead-center on target)
  // and highlight/glow ring is at peak intensity before the crossfade begins!
  const checks = [
    { key: "simpleToggle", frame: cues.simpleToggleClick.frame - 1 },
    { key: "decisionOption", frame: cues.alertDecisionClick.frame - 1 },
    { key: "workstreamsBtn", frame: cues.workstreamsClick.frame - 1 },
    { key: "wakeupsPill", frame: cues.wakeupsClick.frame - 1 },
    { key: "prMergeBtn", frame: cues.prMergeClick.frame - 1 },
    { key: "endCard", frame: Math.min(cw.durationFrames - 10, cues.outroCardSettle.frame + 30) },
  ];

  const variants = [
    { tag: "16x9", compositionId: cw.idLandscape },
    { tag: "9x16", compositionId: cw.idVertical },
  ];

  fs.mkdirSync(QA_DIR, { recursive: true });

  for (const variant of variants) {
    for (const check of checks) {
      const outFile = path.join(QA_DIR, `click-check-${variant.tag}-${check.key}.png`);
      console.log(
        `[click-check] Rendering ${variant.compositionId} @ frame ${check.frame} -> ${path.relative(PROMO_ROOT, outFile)}`
      );
      const res = spawnSync(
        process.execPath,
        [
          REMOTION_CLI,
          "still",
          "src/index.ts",
          variant.compositionId,
          outFile,
          `--frame=${check.frame}`,
          "--props",
          JSON.stringify({ enableAudio: false }),
          "--overwrite",
        ],
        { cwd: PROMO_ROOT, stdio: "inherit" }
      );
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`remotion still failed for ${variant.tag}/${check.key} (exit ${res.status})`);
      }
    }
  }

  console.log(`[click-check] Rendered ${checks.length * variants.length} click-check stills in ${QA_DIR}`);
}

main();
