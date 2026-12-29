import test from "node:test";
import assert from "node:assert/strict";
import { loadCuesContract, buildBeatGrid } from "../lib/cue-sheet.mjs";
import {
  PRIMARY_TARGETS,
  getTargets,
  parseCliArgs,
  buildSocialEncodeArgs,
  buildContactSheetFilter,
  buildSafeZoneOverlayFilter,
} from "../lib/pipeline-config.mjs";
import {
  checkMp4Faststart,
  parseFractionFps,
  parseEbur128Summary,
  parseBlackDetectOutput,
  validateMediaSpecs,
} from "../lib/qa-checks.mjs";
import { CAPTAIN_WORKFLOW_INSTRUMENTAL_STEM_ID } from "../generate-captain-workflow-audio.mjs";

function makeBox(type, payloadBytes) {
  const size = 8 + payloadBytes;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write(type, 4, 4, "ascii");
  return buf;
}

function buildPassingProbe(target, { preview = false } = {}) {
  const scale = preview ? 0.5 : 1;
  return {
    format: { duration: String(target.durationSeconds) },
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        profile: "High",
        pix_fmt: "yuv420p",
        width: Math.round(target.width * scale),
        height: Math.round(target.height * scale),
        avg_frame_rate: "30/1",
        color_space: "bt709",
        color_primaries: "bt709",
        color_transfer: "bt709",
        bit_rate: "4800000",
      },
      {
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
        bit_rate: "320000",
      },
    ],
  };
}

test("cues.json contract has valid compositions, monotonic sections, and frame-accurate cues", () => {
  const contract = loadCuesContract();
  assert.equal(contract.fps, 30);
  assert.equal(contract.audioSpec.sampleRate, 48000);
  assert.equal(contract.audioSpec.targetLufs, -14.0);
  assert.equal(contract.videoSpec.colorSpace, "bt709");

  for (const [name, comp] of Object.entries(contract.compositions)) {
    assert.equal(
      comp.durationFrames,
      Math.round(comp.durationSeconds * contract.fps),
      `${name} durationFrames should match durationSeconds * fps`
    );

    const blocks = comp.sections || comp.acts;
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name} should define sections/acts`);
    let prevEnd = 0;
    for (const block of blocks) {
      assert.equal(block.startSec, prevEnd, `${name}.${block.id} should start where previous ended`);
      assert.ok(block.endSec > block.startSec, `${name}.${block.id} must have positive duration`);
      assert.equal(block.startFrame, Math.round(block.startSec * contract.fps));
      assert.equal(block.endFrame, Math.round(block.endSec * contract.fps));
      prevEnd = block.endSec;
    }
    assert.equal(prevEnd, comp.durationSeconds, `${name} sections should span full duration`);

    for (const [cueKey, cue] of Object.entries(comp.cues)) {
      assert.equal(
        cue.frame,
        Math.round(cue.sec * contract.fps),
        `${name}.cues.${cueKey} frame must match round(sec * fps)`
      );
      assert.ok(cue.sec >= 0 && cue.sec <= comp.durationSeconds);
    }
  }
});

test("buildBeatGrid produces deterministic downbeats and frame indices", () => {
  const beats = buildBeatGrid({ startSec: 0, endSec: 2.0, bpm: 120, fps: 30, phaseName: "intro" });
  assert.equal(beats.length, 4);
  assert.deepEqual(
    beats.map((b) => ({ beat: b.beat, bar: b.bar, isDownbeat: b.isDownbeat, frame: b.frame })),
    [
      { beat: 0, bar: 0, isDownbeat: true, frame: 0 },
      { beat: 1, bar: 0, isDownbeat: false, frame: 15 },
      { beat: 2, bar: 0, isDownbeat: false, frame: 30 },
      { beat: 3, bar: 0, isDownbeat: false, frame: 45 },
    ]
  );
});

test("parseCliArgs resolves single, comma-separated, all, preview, and rejects invalid targets", () => {
  const registry = getTargets();
  const valid = Object.keys(registry);

  const def = parseCliArgs([], valid);
  assert.deepEqual(def.targets, PRIMARY_TARGETS);
  assert.equal(def.preview, false);

  const single = parseCliArgs(["--target", "captain-9x16", "--preview", "--skip-audio"], valid);
  assert.deepEqual(single.targets, ["captain-9x16"]);
  assert.equal(single.preview, true);
  assert.equal(single.skipAudio, true);

  const multi = parseCliArgs(["--target=captain-16x9,simple-vs-advanced,captain-16x9"], valid);
  assert.deepEqual(multi.targets, ["captain-16x9", "simple-vs-advanced"]);

  assert.throws(() => parseCliArgs(["--target", "nonexistent-cut"], valid), /Invalid target/);
  assert.throws(() => parseCliArgs(["--unknown-flag"], valid), /Unknown CLI argument/);
});

test("buildSocialEncodeArgs enforces H.264 High, yuv420p, BT.709, faststart, and 320k AAC", () => {
  const contract = loadCuesContract();
  const fullArgs = buildSocialEncodeArgs({
    inputVideoPath: "in.mp4",
    inputAudioPath: "master.wav",
    outputPath: "out.mp4",
    durationSeconds: 30,
    preview: false,
    videoSpec: contract.videoSpec,
  });

  assert.ok(fullArgs.includes("libx264"));
  assert.ok(fullArgs.includes("high"));
  assert.ok(fullArgs.includes("yuv420p"));
  assert.ok(fullArgs.includes("bt709"));
  assert.ok(fullArgs.includes("+faststart"));
  assert.ok(fullArgs.includes("aac"));
  assert.ok(fullArgs.includes("320k"));
  assert.ok(fullArgs.includes("48000"));
  assert.match(fullArgs[fullArgs.indexOf("-af") + 1], /alimiter=limit=-2\.0dB/);
  assert.equal(fullArgs[fullArgs.indexOf("-crf") + 1], "16");
  assert.equal(fullArgs[fullArgs.indexOf("-preset") + 1], "slow");
  assert.equal(fullArgs[fullArgs.lastIndexOf("-map") + 1], "1:a:0");

  const previewArgs = buildSocialEncodeArgs({
    inputVideoPath: "in.mp4",
    inputAudioPath: "master.wav",
    outputPath: "out.mp4",
    durationSeconds: 30,
    preview: true,
    videoSpec: contract.videoSpec,
  });
  assert.equal(previewArgs[previewArgs.indexOf("-crf") + 1], "22");
  assert.equal(previewArgs[previewArgs.indexOf("-preset") + 1], "veryfast");
});

test("buildContactSheetFilter and buildSafeZoneOverlayFilter emit valid FFmpeg filters", () => {
  const sheet = buildContactSheetFilter({ durationSeconds: 30, cols: 4, rows: 3, tileWidth: 480 });
  assert.match(sheet, /fps=0\.400000/);
  assert.match(sheet, /scale=480:-2/);
  assert.match(sheet, /tile=4x3/);

  const contract = loadCuesContract();
  const safe = buildSafeZoneOverlayFilter(contract.safeZones.vertical);
  assert.match(safe, /h=220:color=red@0\.24/);
  assert.match(safe, /h=360:color=red@0\.24/);
  assert.match(safe, /x=56:y=220:w=904:h=1340/);
});

test("checkMp4Faststart detects moov before mdat vs moov after mdat", () => {
  const goodMp4 = Buffer.concat([makeBox("ftyp", 16), makeBox("moov", 32), makeBox("mdat", 64)]);
  const badMp4 = Buffer.concat([makeBox("ftyp", 16), makeBox("mdat", 64), makeBox("moov", 32)]);

  const goodRes = checkMp4Faststart(goodMp4);
  assert.equal(goodRes.faststart, true);
  assert.deepEqual(goodRes.boxes, ["ftyp", "moov", "mdat"]);

  const badRes = checkMp4Faststart(badMp4);
  assert.equal(badRes.faststart, false);
  assert.deepEqual(badRes.boxes, ["ftyp", "mdat", "moov"]);
});

test("parsers accurately extract FPS, EBU R128 loudness, and blackdetect intervals", () => {
  assert.equal(parseFractionFps("30/1"), 30);
  assert.equal(parseFractionFps("30000/1000"), 30);

  const eburSample = `
Summary:
  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.5 LUFS
  Loudness range:
    LRA:         5.1 LU
  True peak:
    Peak:       -1.3 dBFS
`;
  const loudness = parseEbur128Summary(eburSample);
  assert.equal(loudness.integratedLufs, -14.2);
  assert.equal(loudness.lraLu, 5.1);
  assert.equal(loudness.truePeakDbtp, -1.3);

  const blackSample = `
[blackdetect @ 0x1] black_start:0 black_end:0.45 black_duration:0.45
[blackdetect @ 0x1] black_start:29.5 black_end:30.0 black_duration:0.5
`;
  const black = parseBlackDetectOutput(blackSample);
  assert.equal(black.intervals.length, 2);
  assert.equal(black.maxBlackSec, 0.5);
  assert.equal(black.totalBlackSec, 0.95);
});

test("validateMediaSpecs passes compliant social delivery and fails on spec regressions", () => {
  const contract = loadCuesContract();
  const target = getTargets(contract)["captain-16x9"];

  const pass = validateMediaSpecs({
    probeData: buildPassingProbe(target),
    faststartInfo: { faststart: true },
    loudness: { integratedLufs: -14.2, lraLu: 5.0, truePeakDbtp: -1.3 },
    blackInfo: { intervals: [], maxBlackSec: 0, totalBlackSec: 0 },
    target,
    contract,
    preview: false,
  });
  assert.equal(pass.passed, true, `Expected pass, got: ${pass.failures.join("; ")}`);

  // Preview mode expects 50% scaled resolution
  const passPreview = validateMediaSpecs({
    probeData: buildPassingProbe(target, { preview: true }),
    faststartInfo: { faststart: true },
    loudness: { integratedLufs: -14.2, lraLu: 5.0, truePeakDbtp: -1.3 },
    blackInfo: { intervals: [], maxBlackSec: 0, totalBlackSec: 0 },
    target,
    contract,
    preview: true,
  });
  assert.equal(passPreview.passed, true);

  // Failing case: wrong color tags, missing faststart, clipping true peak, black screen, wrong duration
  const badProbe = buildPassingProbe(target);
  badProbe.format.duration = "36.0";
  badProbe.streams[0].color_space = "unknown";
  badProbe.streams[0].profile = "Main";

  const fail = validateMediaSpecs({
    probeData: badProbe,
    faststartInfo: { faststart: false },
    loudness: { integratedLufs: -10.1, lraLu: 2.0, truePeakDbtp: 0.4 },
    blackInfo: { intervals: [{ startSec: 2, endSec: 5, durationSec: 3.0 }], maxBlackSec: 3.0, totalBlackSec: 3.0 },
    target,
    contract,
    preview: false,
  });
  assert.equal(fail.passed, false);
  assert.ok(fail.failures.some((f) => f.includes("not High")));
  assert.ok(fail.failures.some((f) => f.includes("duration")));
  assert.ok(fail.failures.some((f) => f.includes("color_space")));
  assert.ok(fail.failures.some((f) => f.includes("faststart")));
  assert.ok(fail.failures.some((f) => f.includes("integrated loudness")));
  assert.ok(fail.failures.some((f) => f.includes("true peak")));
  assert.ok(fail.failures.some((f) => f.includes("black screen")));
});

test("captainWorkflow contract defines 28.0s 6-act structure and strictly monotonic cues", () => {
  const contract = loadCuesContract();
  const cw = contract.compositions.captainWorkflow;

  assert.ok(cw, "compositions.captainWorkflow must exist");
  assert.equal(cw.idLandscape, "HelixCaptainWorkflowLandscape");
  assert.equal(cw.idVertical, "HelixCaptainWorkflowVertical");
  assert.equal(cw.audioFile, "audio/captain-workflow.wav");
  assert.equal(cw.durationSeconds, 28.0);
  assert.equal(cw.durationFrames, 840);

  assert.equal(cw.sections.length, 6);
  assert.deepEqual(
    cw.sections.map((s) => [s.startFrame, s.endFrame]),
    [
      [0, 96],
      [96, 195],
      [195, 375],
      [375, 555],
      [555, 750],
      [750, 840],
    ]
  );

  // Key locked cues
  assert.equal(cw.cues.breathMute.sec, 2.6);
  assert.equal(cw.cues.breathMute.frame, 78);
  assert.equal(cw.cues.simpleToggleClick.sec, 2.9);
  assert.equal(cw.cues.simpleToggleClick.frame, 87);
  assert.ok(cw.cues.promptTypeStart);
  assert.ok(cw.cues.promptDispatch);
  assert.ok(cw.cues.workstreamsClick);
  assert.ok(cw.cues.wakeupsClick);
  assert.ok(cw.cues.needsAttentionClick);
  assert.ok(cw.cues.inboxJumpClick);
  assert.ok(cw.cues.alertDecisionClick);
  assert.ok(cw.cues.ciCheckingReveal);
  assert.ok(cw.cues.ciChecksGreen);
  assert.ok(cw.cues.diffViewerOpen);
  assert.ok(cw.cues.prMergeClick);
  assert.ok(cw.cues.prMergedChime);
  assert.equal(cw.cues.outroScaleOut.sec, 25.0);
  assert.equal(cw.cues.outroScaleOut.frame, 750);

  // Strict monotonicity across all cues in declaration order
  let prevSec = -1;
  let prevFrame = -1;
  for (const [cueKey, cue] of Object.entries(cw.cues)) {
    assert.ok(
      cue.sec > prevSec,
      `captainWorkflow.cues.${cueKey} (${cue.sec}s) must be strictly after previous cue (${prevSec}s)`
    );
    assert.ok(
      cue.frame > prevFrame,
      `captainWorkflow.cues.${cueKey} (${cue.frame}f) must be strictly after previous cue (${prevFrame}f)`
    );
    assert.equal(cue.frame, Math.round(cue.sec * contract.fps));
    prevSec = cue.sec;
    prevFrame = cue.frame;
  }
});

test("pipeline targets register captain-workflow-16x9 and captain-workflow-9x16 cleanly", () => {
  const contract = loadCuesContract();
  const targets = getTargets(contract);

  const landscape = targets["captain-workflow-16x9"];
  const vertical = targets["captain-workflow-9x16"];

  assert.ok(landscape, "captain-workflow-16x9 target must be registered");
  assert.equal(landscape.compositionId, "HelixCaptainWorkflowLandscape");
  assert.equal(landscape.width, 1920);
  assert.equal(landscape.height, 1080);
  assert.equal(landscape.durationSeconds, 28.0);
  assert.equal(landscape.durationFrames, 840);
  assert.equal(landscape.audioRelPath, "audio/captain-workflow.wav");
  assert.equal(landscape.audioScript, "scripts/generate-captain-workflow-audio.mjs");
  assert.equal(landscape.outputFile, "helix-captain-workflow-16x9.mp4");
  assert.equal(landscape.heroThumbSec, 23.2);
  assert.equal(landscape.isVertical, false);

  assert.ok(vertical, "captain-workflow-9x16 target must be registered");
  assert.equal(vertical.compositionId, "HelixCaptainWorkflowVertical");
  assert.equal(vertical.width, 1080);
  assert.equal(vertical.height, 1920);
  assert.equal(vertical.durationSeconds, 28.0);
  assert.equal(vertical.durationFrames, 840);
  assert.equal(vertical.audioRelPath, "audio/captain-workflow.wav");
  assert.equal(vertical.audioScript, "scripts/generate-captain-workflow-audio.mjs");
  assert.equal(vertical.outputFile, "helix-captain-workflow-9x16.mp4");
  assert.equal(vertical.heroThumbSec, 23.2);
  assert.equal(vertical.isVertical, true);

  const parsed = parseCliArgs(
    ["--target", "captain-workflow-16x9,captain-workflow-9x16"],
    Object.keys(targets)
  );
  assert.deepEqual(parsed.targets, ["captain-workflow-16x9", "captain-workflow-9x16"]);

  for (const target of [landscape, vertical]) {
    const res = validateMediaSpecs({
      probeData: buildPassingProbe(target),
      faststartInfo: { faststart: true },
      loudness: { integratedLufs: -14.1, lraLu: 5.4, truePeakDbtp: -1.2 },
      blackInfo: { intervals: [], maxBlackSec: 0, totalBlackSec: 0 },
      target,
      contract,
      preview: false,
    });
    assert.equal(res.passed, true, `Expected ${target.key} to pass QA: ${res.failures.join("; ")}`);
  }
});

test("captainWorkflow audio generator strictly requires explicit instrumental stem ID", () => {
  assert.equal(CAPTAIN_WORKFLOW_INSTRUMENTAL_STEM_ID, "captain-workflow-instrumental");
  assert.notEqual(CAPTAIN_WORKFLOW_INSTRUMENTAL_STEM_ID, "captain-workflow");
});
