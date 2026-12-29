/**
 * Cue-Locked 28.0s Pure Instrumental Chillwave / Warm Analog-Synth Audio Engine (48 kHz)
 * for `promo/public/audio/captain-workflow.wav` (28.0s · 840f @ 30 FPS).
 *
 * Single Source of Truth: `promo/src/design/cues.json` (`compositions.captainWorkflow`)
 * Mastering Target      : -14.0 LUFS (+/- 1.0 LU), <= -1.0 dBTP, 48 kHz 16-bit TPDF WAV
 * Pure Instrumental     : Synthesizes 100% pure instrumental analog-synth + Rhodes + micro-SFX
 *                         directly. Ignores generic/fallback stems — only accepts an explicit
 *                         `promo/assets/stems/captain-workflow-instrumental.*` stem if present.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SAMPLE_RATE,
  TWO_PI,
  createRng,
  midiToFreq,
  clamp,
  softClip,
  blepSaw,
  triangleWave,
  SVF,
  HadamardShimmerReverb,
  StereoPingPongDelay,
  BusCompressor,
  addStereo,
} from "./lib/dsp.mjs";
import { synthBreathExhale, renderCueSfx } from "./lib/sfx.mjs";
import { loadExternalMusicStem, mixStemWithSfxDucking } from "./lib/stems.mjs";
import { masterWithFfmpegEbuR128 } from "./lib/mastering.mjs";
import { loadCuesContract, buildBeatGrid, recordTrackCueSheet } from "./lib/cue-sheet.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_DIR = path.resolve(__dirname, "../public/audio");

/**
 * Only an explicitly instrumental stem is ever permitted for captain-workflow.
 * Generic fallback stems (which may contain vocals/speech) are strictly ignored.
 */
export const CAPTAIN_WORKFLOW_INSTRUMENTAL_STEM_ID = "captain-workflow-instrumental";

// ---------------------------------------------------------------------------
// Warm Rhodes / Felt Electric Piano Voice (Clean Transients + Organic Decay)
// ---------------------------------------------------------------------------

function addRhodesNote(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
  timeSec,
  midi,
  velocity = 0.72,
  durSec = 2.1,
  pan = 0,
  amp = 0.13,
}) {
  const startIdx = Math.round(timeSec * SAMPLE_RATE);
  const len = Math.round(durSec * SAMPLE_RATE);
  const freq = midiToFreq(midi);
  const svf = new SVF();

  for (let i = 0; i < len; i++) {
    const idx = startIdx + i;
    if (idx < 0 || idx >= dryL.length) continue;
    const t = i / SAMPLE_RATE;

    const attack = Math.min(1, t / 0.007);
    const bodyEnv = attack * Math.exp(-t / (durSec * 0.36));
    const tineEnv = Math.exp(-t * 16.0) * velocity;

    const f1 = Math.sin(TWO_PI * freq * t);
    const f2 = 0.24 * Math.sin(TWO_PI * freq * 2.0 * t) * Math.exp(-t * 2.2);
    const f3 = 0.09 * Math.sin(TWO_PI * freq * 3.0 * t) * Math.exp(-t * 4.8);
    const tine = 0.06 * Math.sin(TWO_PI * freq * 7.0 * t) * tineEnv;

    const cutoff = 1100 + 2100 * velocity * Math.exp(-t * 4.8);
    const tone = svf.process(f1 + f2 + f3 + tine, cutoff, 0.72).low;
    const val = tone * bodyEnv * amp * (0.55 + 0.45 * velocity);

    addStereo(dryL, dryR, idx, val * 0.65, pan);
    addStereo(delayInL, delayInR, idx, val * 0.38, pan);
    addStereo(wetInL, wetInR, idx, val * 0.46, pan);
  }
}

// ---------------------------------------------------------------------------
// Warm Polyphonic Analog Pad Voice (Zero Pitch Glide, Smooth Low-Pass)
// ---------------------------------------------------------------------------

function renderWarmAnalogPadChord(dryL, dryR, wetInL, wetInR, {
  startSec,
  sustainEndSec,
  releaseSec = 1.4,
  attackSec = 0.7,
  midiNotes,
  amp = 0.23,
  baseCutoff = 1040,
  trackEndSec,
}) {
  const startIdx = Math.round(startSec * SAMPLE_RATE);
  const totalEndSec = Math.min(trackEndSec, sustainEndSec + releaseSec);
  const endIdx = Math.min(dryL.length, Math.round(totalEndSec * SAMPLE_RATE));
  if (endIdx <= startIdx) return;

  const numVoices = midiNotes.length;
  const phasesL = new Float64Array(numVoices);
  const phasesR = new Float64Array(numVoices);
  const svfL = new SVF();
  const svfR = new SVF();

  for (let v = 0; v < numVoices; v++) {
    phasesL[v] = (v * 0.173) % 1;
    phasesR[v] = (v * 0.317 + 0.25) % 1;
  }

  for (let idx = startIdx; idx < endIdx; idx++) {
    const t = idx / SAMPLE_RATE;
    const localT = t - startSec;

    let env = 1.0;
    if (localT < attackSec) {
      env = 0.5 - 0.5 * Math.cos((Math.PI * localT) / attackSec);
    }
    if (t > sustainEndSec) {
      const relFrac = clamp((t - sustainEndSec) / releaseSec, 0, 1);
      env *= 0.5 + 0.5 * Math.cos(Math.PI * relFrac);
    }
    const rem = trackEndSec - t;
    if (rem < 2.2) {
      env *= clamp(rem / 2.2, 0, 1) ** 1.35;
    }

    let sumL = 0;
    let sumR = 0;

    for (let v = 0; v < numVoices; v++) {
      const freq = midiToFreq(midiNotes[v]);
      const detune = (v - (numVoices - 1) * 0.5) * 0.0012;
      const dtL = (freq * (0.9985 + detune)) / SAMPLE_RATE;
      const dtR = (freq * (1.0015 - detune)) / SAMPLE_RATE;
      phasesL[v] = (phasesL[v] + dtL) % 1;
      phasesR[v] = (phasesR[v] + dtR) % 1;

      const sL = Math.sin(TWO_PI * phasesL[v]);
      const sR = Math.sin(TWO_PI * phasesR[v]);
      const triL = triangleWave(phasesL[v]);
      const triR = triangleWave(phasesR[v]);
      const sawL = blepSaw(phasesL[v], dtL);
      const sawR = blepSaw(phasesR[v], dtR);

      const w = v === 0 ? 0.28 : v === 1 ? 0.22 : 0.15;
      sumL += (sL * 0.56 + triL * 0.30 + sawL * 0.14) * w;
      sumR += (sR * 0.56 + triR * 0.30 + sawR * 0.14) * w;
    }

    const breathL = 0.5 + 0.5 * Math.sin(TWO_PI * 0.17 * t);
    const breathR = 0.5 + 0.5 * Math.sin(TWO_PI * 0.17 * t + 1.0);
    const pL = svfL.process(sumL, baseCutoff + breathL * 420, 0.72).low * env * amp;
    const pR = svfR.process(sumR, baseCutoff + 45 + breathR * 420, 0.72).low * env * amp;

    dryL[idx] += pL * 0.62;
    dryR[idx] += pR * 0.62;
    wetInL[idx] += pL * 0.64;
    wetInR[idx] += pR * 0.64;
  }
}

// ---------------------------------------------------------------------------
// Act 1 (0.0s - 2.6s): Restrained Analog Tension Pulse (Zero EDM Risers)
// ---------------------------------------------------------------------------

function renderTensionPhase(dryL, dryR, { chaosEndSec, bpmChaos, rng }) {
  const chaosSamples = Math.min(dryL.length, Math.round(chaosEndSec * SAMPLE_RATE));
  const beatSec = 60 / bpmChaos;
  const eighth = beatSec * 0.5;
  const svfBassL = new SVF();
  const svfBassR = new SVF();

  let subPhase = 0;
  let sawPhaseA = 0;
  let sawPhaseB = 0;

  const d1Freq = midiToFreq(26); // D1 warm sub (36.7 Hz)
  const d2Freq = midiToFreq(38); // D2 muted analog bass (73.4 Hz)

  for (let i = 0; i < chaosSamples; i++) {
    const t = i / SAMPLE_RATE;
    const progress = clamp(t / chaosEndSec, 0, 1);
    const fadeIn = Math.min(1, t / 0.08);
    const fadeOut = t > chaosEndSec - 0.08 ? clamp((chaosEndSec - t) / 0.08, 0, 1) : 1;
    const env = fadeIn * fadeOut;

    const gatePos = (t / eighth) % 1;
    const pulse = 0.42 + 0.58 * Math.exp(-gatePos * 5.8);

    subPhase += (TWO_PI * d1Freq) / SAMPLE_RATE;
    const dtA = (d2Freq * 0.9975) / SAMPLE_RATE;
    const dtB = (d2Freq * 1.0025) / SAMPLE_RATE;
    sawPhaseA = (sawPhaseA + dtA) % 1;
    sawPhaseB = (sawPhaseB + dtB) % 1;

    const sawL = blepSaw(sawPhaseA, dtA) * 0.55 + triangleWave(sawPhaseA) * 0.45;
    const sawR = blepSaw(sawPhaseB, dtB) * 0.55 + triangleWave(sawPhaseB) * 0.45;

    // Warm, low-passed analog pulse (stays below 950 Hz — zero harsh/formant resonance)
    const cutoff = 240 + 680 * (0.35 + 0.65 * progress) * pulse;
    const bL = svfBassL.process(sawL, cutoff, 0.85).low;
    const bR = svfBassR.process(sawR, cutoff * 1.04, 0.85).low;
    const sub = Math.sin(subPhase) * 0.30 * pulse;

    dryL[i] += (sub * 1.1 + bL * 0.38) * env;
    dryR[i] += (sub * 1.1 + bR * 0.38) * env;
  }

  // Tight minimal muted kick + crisp brushed tick (developer-tool aesthetic)
  const totalSteps = Math.floor((chaosEndSec - 0.05) / (eighth * 0.5));
  for (let step = 0; step < totalSteps; step++) {
    const t0 = step * (eighth * 0.5);
    if (t0 >= chaosEndSec - 0.05) break;
    const startIdx = Math.round(t0 * SAMPLE_RATE);

    if (step % 4 === 0) {
      const kLen = Math.round(0.16 * SAMPLE_RATE);
      let kPhase = 0;
      for (let j = 0; j < kLen; j++) {
        const idx = startIdx + j;
        if (idx >= chaosSamples) break;
        const kt = j / SAMPLE_RATE;
        const freq = 46 + 72 * Math.exp(-kt * 36);
        kPhase += (TWO_PI * freq) / SAMPLE_RATE;
        const body = Math.sin(kPhase) * Math.min(1, kt / 0.003) * Math.exp(-kt * 13.0);
        const s = softClip(body * 1.2, 1.1) * 0.38;
        dryL[idx] += s;
        dryR[idx] += s;
      }
    }

    if (step % 2 === 1) {
      const hpHat = new SVF();
      const hatLen = Math.round(0.026 * SAMPLE_RATE);
      const pan = step % 4 === 1 ? -0.24 : 0.24;
      const amp = step % 4 === 3 ? 0.055 : 0.036;
      for (let j = 0; j < hatLen; j++) {
        const idx = startIdx + j;
        if (idx >= chaosSamples) break;
        const ht = j / SAMPLE_RATE;
        const filt = hpHat.process(rng() * 2 - 1, 8400, 0.78).high;
        const env = Math.min(1, ht / 0.0015) * Math.exp(-ht * 95);
        addStereo(dryL, dryR, idx, filt * env * amp, pan);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Acts 2 - 6 (3.2s - 28.0s): Modern Chillwave / Warm Analog-Synth Bed (82 BPM)
// ---------------------------------------------------------------------------

function renderChillwaveBed(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
  blissStartSec,
  outroStartSec,
  durationSeconds,
  bpmBliss,
  flowingStartSec,
  confidentStartSec,
  focusedRanges = [],
  confidentRanges = [],
  flowingRanges = [],
  rng,
}) {
  const beatSec = 60 / bpmBliss; // ~0.7317s
  const barSec = beatSec * 4;    // ~2.9268s

  // Warm 8-bar chillwave progression in F major / D minor (resolves home to Fmaj9 in Outro)
  const progression = [
    { name: "Fmaj9",  root: 29, pad: [41, 48, 52, 55, 57, 60], arp: [65, 69, 72, 76, 79, 76, 72, 69] },
    { name: "Cmaj9",  root: 36, pad: [36, 43, 47, 50, 52, 55], arp: [64, 67, 71, 74, 76, 74, 71, 67] },
    { name: "Am9",    root: 33, pad: [45, 52, 55, 59, 60, 64], arp: [64, 67, 71, 72, 76, 72, 71, 67] },
    { name: "G6/9",   root: 31, pad: [43, 50, 52, 57, 59, 62], arp: [62, 67, 69, 71, 74, 71, 69, 67] },
    { name: "Bbmaj9", root: 34, pad: [46, 50, 53, 57, 60, 62], arp: [65, 69, 72, 74, 77, 74, 72, 69] },
    { name: "Cmaj9",  root: 36, pad: [36, 43, 47, 50, 52, 55], arp: [64, 67, 71, 74, 76, 74, 71, 67] },
    { name: "Dm9",    root: 38, pad: [38, 45, 48, 52, 53, 57], arp: [65, 69, 72, 76, 77, 76, 72, 69] },
    { name: "C6/9",   root: 36, pad: [36, 43, 48, 50, 52, 57], arp: [64, 67, 69, 72, 76, 72, 69, 67] },
  ];

  const getChordAtTime = (t) => {
    if (t >= outroStartSec - 0.12) return progression[0];
    const barIdx = Math.max(0, Math.floor((t - blissStartSec) / barSec));
    return progression[barIdx % progression.length];
  };

  // 1. Warm Polyphonic Analog Pads across Acts 2-5
  let chordIndex = 0;
  for (let ct = blissStartSec; ct < durationSeconds - 0.6; ct += barSec) {
    const chord = getChordAtTime(ct);
    const isOutroChord = ct >= outroStartSec - 0.12;
    const sustainEnd = Math.min(durationSeconds - 0.55, ct + (isOutroChord ? barSec * 1.25 : barSec));
    const brightness =
      ct >= confidentStartSec && ct < outroStartSec
        ? 1220
        : ct >= flowingStartSec && ct < outroStartSec
          ? 1110
          : 1030;

    renderWarmAnalogPadChord(dryL, dryR, wetInL, wetInR, {
      startSec: ct,
      sustainEndSec: sustainEnd,
      attackSec: chordIndex === 0 ? 0.72 : 0.58,
      releaseSec: isOutroChord ? 2.1 : 1.35,
      midiNotes: chord.pad,
      amp: isOutroChord ? 0.20 : 0.23,
      baseCutoff: brightness,
      trackEndSec: durationSeconds,
    });
    chordIndex++;
    if (isOutroChord) break;
  }

  // 2. Gentle Muted Analog Bass Pulse following exact chord roots
  const blissStartIdx = Math.round(blissStartSec * SAMPLE_RATE);
  let subPhase = 0;
  let smoothFreq = midiToFreq(progression[0].root);

  for (let i = blissStartIdx; i < dryL.length; i++) {
    const t = i / SAMPLE_RATE;
    const bt = t - blissStartSec;
    const rem = durationSeconds - t;

    const chord = getChordAtTime(t);
    const targetFreq = midiToFreq(chord.root);
    smoothFreq += (targetFreq - smoothFreq) * 0.00085;
    subPhase += (TWO_PI * smoothFreq) / SAMPLE_RATE;

    const fadeIn = Math.min(1, bt / 0.85);
    const outroFade = t >= outroStartSec ? clamp(1 - (t - outroStartSec) / 3.0, 0, 1) ** 1.35 : 1.0;
    const fadeOut = rem < 2.0 ? clamp(rem / 2.0, 0, 1) ** 1.4 : 1.0;

    const twoBeatPos = (bt % (beatSec * 2)) / (beatSec * 2);
    const sidechain = t < outroStartSec ? 1.0 - 0.30 * Math.exp(-twoBeatPos * 10.0) : 1.0;

    const warmSub = Math.sin(subPhase) * 0.84 + Math.sin(subPhase * 2) * 0.16;
    const val = softClip(warmSub * 1.12, 1.08) * 0.22 * fadeIn * outroFade * fadeOut * sidechain;

    dryL[i] += val;
    dryR[i] += val;
  }

  // 3. Soft Muted Felt Kick Groove (82 BPM, drops out cleanly at Outro)
  const kickEndSec = outroStartSec - 0.2;
  const totalBlissBeats = Math.floor((kickEndSec - blissStartSec) / beatSec);
  for (let b = 0; b < totalBlissBeats; b++) {
    const kt0 = blissStartSec + b * beatSec;
    if (b % 2 !== 0) continue;
    const kStart = Math.round(kt0 * SAMPLE_RATE);
    const kLen = Math.round(0.24 * SAMPLE_RATE);
    const kAmp = b === 0 ? 0.14 : kt0 >= confidentStartSec ? 0.22 : 0.19;
    let kPhase = 0;

    for (let j = 0; j < kLen; j++) {
      const idx = kStart + j;
      if (idx >= dryL.length) break;
      const kt = j / SAMPLE_RATE;
      const freq = 44 + 44 * Math.exp(-kt * 28);
      kPhase += (TWO_PI * freq) / SAMPLE_RATE;
      const env = Math.min(1, kt / 0.005) * Math.exp(-kt * 10.0);
      const val = Math.sin(kPhase) * env * kAmp;
      dryL[idx] += val;
      dryR[idx] += val;
    }
  }

  // 4. Subtle Brushed Air Hi-Hat Groove during Flowing (Act 3) & Confident (Act 5) sections
  const shakerRanges = [...flowingRanges, ...confidentRanges];
  const sixteenth = beatSec / 4;
  for (const [rStart, rEnd] of shakerRanges) {
    let sStep = 0;
    for (let st = rStart; st < Math.min(rEnd, outroStartSec - 0.2); st += sixteenth) {
      if (sStep % 2 === 0) {
        sStep++;
        continue;
      }
      const prog = clamp((st - rStart) / Math.max(0.2, rEnd - rStart), 0, 1);
      const edgeEnv = Math.min(1, prog * 6) * Math.min(1, (1 - prog) * 6);
      const startIdx = Math.round(st * SAMPLE_RATE);
      const len = Math.round(0.024 * SAMPLE_RATE);
      const hp = new SVF();
      const pan = sStep % 4 === 1 ? -0.30 : 0.30;
      const amp = 0.026 * edgeEnv * (sStep % 4 === 3 ? 1.0 : 0.62);

      for (let j = 0; j < len; j++) {
        const idx = startIdx + j;
        if (idx >= dryL.length) break;
        const ht = j / SAMPLE_RATE;
        const air = hp.process(rng() * 2 - 1, 9000, 0.85).high;
        const env = Math.min(1, ht / 0.002) * Math.exp(-ht * 105);
        addStereo(dryL, dryR, idx, air * env * amp, pan);
      }
      sStep++;
    }
  }

  // 5. Warm Rhodes / Airy Arpeggio Shimmer synced to chords & 82 BPM
  const phraseSteps = [0, 1.5, 2.5, 4.0, 5.5, 6.5, 7.5];
  const totalBars = Math.ceil((outroStartSec - blissStartSec) / barSec);
  let noteCounter = 0;
  for (let bar = 0; bar < totalBars; bar++) {
    const barStart = blissStartSec + bar * barSec;
    const chord = getChordAtTime(barStart + 0.05);
    for (let s = 0; s < phraseSteps.length; s++) {
      const humanOffset = (rng() - 0.5) * 0.012;
      const nt = barStart + phraseSteps[s] * (beatSec * 0.5) + humanOffset;
      if (nt < blissStartSec + 0.35 || nt > outroStartSec - 0.25) continue;

      const midi = chord.arp[(s + bar * 2) % chord.arp.length];
      const vel = clamp(
        0.54 + 0.30 * Math.sin((s / phraseSteps.length) * Math.PI) + (rng() - 0.5) * 0.08,
        0.35,
        0.92
      );
      const pan = Math.sin(noteCounter * 0.9) * 0.44;

      addRhodesNote(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
        timeSec: nt,
        midi,
        velocity: vel,
        durSec: 2.0,
        pan,
        amp: 0.125,
      });
      noteCounter++;
    }
  }

  // 6. Focused Quarter-Note Rhodes Pulse during Inbox & 1-Click Resolution (Act 4)
  for (const [rStart, rEnd] of focusedRanges) {
    let fStep = 0;
    for (let pt = rStart + beatSec * 0.5; pt < rEnd - 0.15; pt += beatSec) {
      const prog = clamp((pt - rStart) / Math.max(0.2, rEnd - rStart), 0, 1);
      const env = Math.sin(prog * Math.PI);
      const chord = getChordAtTime(pt);
      const midi = chord.arp[fStep % 3];
      addRhodesNote(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
        timeSec: pt,
        midi,
        velocity: 0.46 + 0.24 * env,
        durSec: 0.8,
        pan: fStep % 2 === 0 ? -0.22 : 0.22,
        amp: 0.06 * env,
      });
      fStep++;
    }
  }

  // 7. Confident Uplifting 8th-Note Shimmer during CI Green -> Diff -> Merge (Act 5)
  for (const [rStart, rEnd] of confidentRanges) {
    const eighth = beatSec * 0.5;
    let pStep = 0;
    for (let pt = rStart; pt < Math.min(rEnd - 0.05, outroStartSec - 0.2); pt += eighth) {
      const prog = clamp((pt - rStart) / Math.max(0.2, rEnd - rStart), 0, 1);
      const env = Math.sin(prog * Math.PI);
      const chord = getChordAtTime(pt);
      const midi = chord.arp[pStep % 4] + (pStep % 2 === 1 ? 12 : 0);
      addRhodesNote(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
        timeSec: pt,
        midi,
        velocity: 0.50 + 0.28 * env,
        durSec: 0.62,
        pan: pStep % 2 === 0 ? -0.32 : 0.32,
        amp: 0.072 * env,
      });
      pStep++;
    }
  }
}

// ---------------------------------------------------------------------------
// Full Track Orchestrator (Pure Instrumental DSP + Micro-SFX + EBU R128 Master)
// ---------------------------------------------------------------------------

export function generateCaptainWorkflowTrack(contract = loadCuesContract(), seed = 20261230) {
  const t0 = Date.now();
  const comp = contract.compositions.captainWorkflow;
  if (!comp) {
    throw new Error("Missing compositions.captainWorkflow in promo/src/design/cues.json");
  }

  const rng = createRng(seed);
  const totalSeconds = comp.durationSeconds;
  const totalSamples = Math.round(totalSeconds * SAMPLE_RATE);
  const outPath = path.join(AUDIO_DIR, path.basename(comp.audioFile));

  const chaosEndSec = comp.cues.breathMute.sec;      // 2.6s
  const blissStartSec = comp.cues.blissBloom.sec;    // 3.3s
  const outroStartSec = comp.cues.outroScaleOut.sec; // 27.5s
  const bpmChaos = comp.bpmChaos;
  const bpmBliss = comp.bpmBliss;

  // Group section ranges by mood directly from comp.sections
  const flowingRanges = [];
  const focusedRanges = [];
  const confidentRanges = [];
  for (const sec of comp.sections || []) {
    if (sec.mood === "flowing") flowingRanges.push([sec.startSec, sec.endSec]);
    if (sec.mood === "focused") focusedRanges.push([sec.startSec, sec.endSec]);
    if (sec.mood === "confident") confidentRanges.push([sec.startSec, sec.endSec]);
  }
  const flowingStartSec = flowingRanges[0]?.[0] ?? blissStartSec + 8.0;
  const confidentStartSec = confidentRanges[0]?.[0] ?? outroStartSec - 9.0;

  // Synthesize crisp, restrained cue-locked micro-SFX bus
  const sfxDryL = new Float32Array(totalSamples);
  const sfxDryR = new Float32Array(totalSamples);
  const sfxWetL = new Float32Array(totalSamples);
  const sfxWetR = new Float32Array(totalSamples);
  synthBreathExhale(sfxWetL, sfxWetR, chaosEndSec, blissStartSec, rng, 0.065);
  const renderedCues = renderCueSfx(sfxDryL, sfxDryR, sfxWetL, sfxWetR, comp.cues, rng);

  // Strictly ignore generic stems; only load an explicitly named instrumental stem if present
  const externalStem = loadExternalMusicStem({
    trackId: CAPTAIN_WORKFLOW_INSTRUMENTAL_STEM_ID,
    totalSamples,
    silenceWindows: [[chaosEndSec, blissStartSec]],
    chaosEndSec,
    blissStartSec,
  });

  let premasterL;
  let premasterR;
  let musicSource = "procedural-instrumental";
  let stemFiles = [];

  const reverb = new HadamardShimmerReverb({
    dampingHz: 3900,
    shimmerAmount: 0.12,
    modDepthSamples: 5.5,
  });

  if (externalStem) {
    musicSource = "external-instrumental-stem";
    stemFiles = externalStem.sources;

    const sfxBusL = new Float32Array(totalSamples);
    const sfxBusR = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const [rL, rR] = reverb.process(sfxWetL[i], sfxWetR[i], 0.72);
      sfxBusL[i] = sfxDryL[i] + rL * 0.65;
      sfxBusR[i] = sfxDryR[i] + rR * 0.65;
    }
    const mixed = mixStemWithSfxDucking(externalStem.left, externalStem.right, sfxBusL, sfxBusR);
    premasterL = mixed.left;
    premasterR = mixed.right;
  } else {
    const dryL = new Float32Array(totalSamples);
    const dryR = new Float32Array(totalSamples);
    const delayInL = new Float32Array(totalSamples);
    const delayInR = new Float32Array(totalSamples);
    const wetInL = new Float32Array(totalSamples);
    const wetInR = new Float32Array(totalSamples);

    renderTensionPhase(dryL, dryR, { chaosEndSec, bpmChaos, rng });
    renderChillwaveBed(dryL, dryR, delayInL, delayInR, wetInL, wetInR, {
      blissStartSec,
      outroStartSec,
      durationSeconds: totalSeconds,
      bpmBliss,
      flowingStartSec,
      confidentStartSec,
      flowingRanges,
      focusedRanges,
      confidentRanges,
      rng,
    });

    // Combine pure instrumental music + cue micro-SFX buses
    for (let i = 0; i < totalSamples; i++) {
      dryL[i] += sfxDryL[i];
      dryR[i] += sfxDryR[i];
      wetInL[i] += sfxWetL[i];
      wetInR[i] += sfxWetR[i];
    }

    const blissBeatSec = 60 / bpmBliss;
    const pingPong = new StereoPingPongDelay(blissBeatSec * 0.75, blissBeatSec * 0.5);
    const glue = new BusCompressor({
      thresholdDb: -10,
      ratio: 1.55,
      attackMs: 22,
      releaseMs: 160,
      makeupDb: 0.5,
    });

    premasterL = new Float32Array(totalSamples);
    premasterR = new Float32Array(totalSamples);

    const chaosEndIdx = Math.round(chaosEndSec * SAMPLE_RATE);
    const blissStartIdx = Math.round(blissStartSec * SAMPLE_RATE);
    const decisionFocusSec = comp.cues.decisionFocusReveal?.sec ?? focusedRanges[0]?.[0] ?? 5.8;
    const alertResolvedSec = comp.cues.alertResolvedChime?.sec ?? 7.6;
    const ciGreenSec = comp.cues.ciChecksGreen?.sec ?? confidentStartSec + 1.1;

    for (let i = 0; i < totalSamples; i++) {
      const t = i / SAMPLE_RATE;
      const [dL, dR] = pingPong.process(delayInL[i], delayInR[i], 0.30);
      const revFb = i < chaosEndIdx ? 0.42 : i < blissStartIdx ? 0.58 : 0.75;
      const [rL, rR] = reverb.process(wetInL[i] + dL * 0.30, wetInR[i] + dR * 0.30, revFb);

      // Expressive 5-act macro-dynamics contour (healthy LRA ~5-7.5 LU)
      let macroGain = 1.0;
      if (t < chaosEndSec) {
        macroGain = 1.12;
      } else if (t >= blissStartSec && t < decisionFocusSec) {
        const bp = clamp((t - blissStartSec) / Math.max(0.5, decisionFocusSec - blissStartSec), 0, 1);
        macroGain = 0.54 + 0.28 * (bp * bp);
      } else if (t >= decisionFocusSec && t < alertResolvedSec) {
        macroGain = 0.78;
      } else if (t >= alertResolvedSec && t < flowingStartSec) {
        macroGain = 0.87;
      } else if (t >= flowingStartSec && t < ciGreenSec) {
        macroGain = 0.88;
      } else if (t >= ciGreenSec && t < outroStartSec) {
        macroGain = 0.94;
      } else if (t >= outroStartSec) {
        const op = clamp((t - outroStartSec) / Math.max(0.5, totalSeconds - outroStartSec), 0, 1);
        macroGain = 0.82 - 0.48 * op;
      }

      const mixL = (dryL[i] + dL * 0.36 + rL * 0.68) * macroGain;
      const mixR = (dryR[i] + dR * 0.36 + rR * 0.68) * macroGain;
      const [gL, gR] = glue.process(mixL, mixR);
      premasterL[i] = gL;
      premasterR[i] = gR;
    }
  }

  // Smooth 40ms tail fade-out for zero end-click
  const endFade = Math.round(0.04 * SAMPLE_RATE);
  for (let i = 0; i < endFade; i++) {
    const idx = totalSamples - 1 - i;
    const g = i / endFade;
    premasterL[idx] *= g;
    premasterR[idx] *= g;
  }

  // Two-pass FFmpeg EBU R128 mastering + automated ffprobe/ebur128/astats verification
  const metrics = masterWithFfmpegEbuR128({
    left: premasterL,
    right: premasterR,
    outPath,
    durationSeconds: totalSeconds,
    audioSpec: contract.audioSpec,
  });

  // Emit deterministic beat grid + cue sheet + mastering telemetry
  const beats = [
    ...buildBeatGrid({ startSec: 0, endSec: chaosEndSec, bpm: bpmChaos, fps: contract.fps, phaseName: "chaos" }),
    ...buildBeatGrid({ startSec: blissStartSec, endSec: totalSeconds, bpm: bpmBliss, fps: contract.fps, phaseName: "bliss" }),
  ];

  recordTrackCueSheet(
    "captainWorkflow",
    {
      audioFile: comp.audioFile,
      durationSeconds: comp.durationSeconds,
      durationFrames: comp.durationFrames,
      bpmChaos,
      bpmBliss,
      key: comp.key,
      musicSource,
      stemFiles,
      sections: comp.sections,
      cues: renderedCues,
      beats,
      mastering: metrics,
    },
    contract
  );

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(
    `[audio] Mastered ${path.basename(outPath)} (${metrics.durationSec.toFixed(2)}s, ${(metrics.fileSizeBytes / 1024).toFixed(0)} KB, ${musicSource}) ` +
      `| I=${metrics.integratedLufs.toFixed(1)} LUFS | TP=${metrics.truePeakDbtp.toFixed(1)} dBTP | LRA=${metrics.lraLu.toFixed(1)} LU (${elapsed}s)`
  );

  return { outPath, metrics, musicSource, renderedCuesCount: renderedCues.length };
}

// Execute when run directly as CLI script
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  generateCaptainWorkflowTrack();
}
