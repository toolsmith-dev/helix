#!/usr/bin/env node
/**
 * Royalty-free dynamic 2-act soundtrack generator for Helix Captain Demo Video.
 *
 * Synthesizes a launch-grade stereo 16-bit PCM WAV timed precisely to the
 * split-screen wipe center-cross timestamp (--wipe-at / --transition):
 *
 *  - Act 1 (0s -> wipe): Energetic, slightly tense 122 BPM pulsing synth
 *    arpeggio, rhythmic bass pulse, and crisp electronic percussion groove,
 *    with a smooth low-pass filter sweep anticipation into the wipe.
 *  - Transition (centered at wipe): Airy stereo filtered white-noise
 *    shimmer/whoosh + crystalline harmonic bloom + equal-power crossfade.
 *  - Act 2+ (wipe -> end): Warm, blissful, peaceful major-7th electric piano
 *    + lush detuned stereo pad + warm sub-bass + spacious ambient reverb,
 *    resolving on Cmaj9/Cmaj7 with a smooth cosine fade-out.
 *
 * Usage:
 *   node scripts/demo-video/generate-ambient-music.mjs --duration 38 --wipe-at 8.8 --out soundtrack.wav
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_SAMPLE_RATE = 44100;
const DEFAULT_DURATION_SEC = 38;
const DEFAULT_WIPE_AT_SEC = 8.8;

/** Convert MIDI note number to frequency in Hz. */
function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Deterministic PRNG (Mulberry32) so synthesized noise/percussion is reproducible. */
function createRng(seed = 0x48454c58) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Clamp value into [min, max]. */
function clamp(x, min, max) {
  return x < min ? min : x > max ? max : x;
}

/** Smoothstep interpolation on [0, 1]. */
function smoothstep(x) {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Compute RMS energy of a stereo buffer slice [startIdx, endIdx). */
function computeStereoRms(left, right, startIdx, endIdx) {
  const s = clamp(Math.floor(startIdx), 0, left.length);
  const e = clamp(Math.floor(endIdx), s, left.length);
  const count = e - s;
  if (count <= 0) return 0;
  let sumSq = 0;
  for (let i = s; i < e; i++) {
    sumSq += 0.5 * (left[i] * left[i] + right[i] * right[i]);
  }
  return Math.sqrt(sumSq / count);
}

/**
 * Act 1 ("The Chaos") chord progression (122 BPM, 1 bar = 1.967s).
 * Restless minor / sus2 / sus4 voicings that build tension into G11sus4 right
 * before resolving into Act 2's warm Cmaj9.
 */
const ACT1_PROGRESSION = [
  // Bar 1: Am9 (restless, energetic)
  { root: 45, bass: 33, arp: [57, 64, 71, 72, 64, 71, 69, 64, 57, 64, 72, 76, 71, 64, 69, 64] },
  // Bar 2: Dm9 (urgent forward push)
  { root: 50, bass: 38, arp: [62, 69, 72, 76, 69, 72, 69, 65, 62, 69, 76, 77, 72, 69, 65, 69] },
  // Bar 3: Em7 / E7sus4 (rising harmonic tension)
  { root: 52, bass: 40, arp: [64, 71, 74, 79, 71, 76, 74, 71, 64, 71, 76, 79, 74, 71, 67, 71] },
  // Bar 4: Fadd9 -> G11sus4 (pre-wipe lift & anticipation)
  { root: 53, bass: 41, arp: [65, 72, 76, 79, 72, 76, 74, 72, 67, 72, 74, 79, 76, 74, 72, 74] },
  // Bar 5+: G11sus4 suspended pulse during low-pass sweep into Cmaj9
  { root: 55, bass: 43, arp: [67, 72, 74, 79, 74, 79, 76, 74, 67, 72, 74, 79, 76, 74, 72, 67] },
];

/**
 * Act 2+ ("Pure Calm / Bliss") warm major-7th / add9 progression (4.2s per chord):
 *   Cmaj9 -> Fmaj9 -> Am9 -> G6/9 -> Fmaj9 -> Dm9 -> Cmaj9 -> Cmaj7
 */
const ACT2_PROGRESSION = [
  { root: 36, pad: [48, 52, 55, 59, 62], arp: [64, 67, 71, 74] }, // Cmaj9 (blissful arrival!)
  { root: 41, pad: [53, 57, 60, 64, 67], arp: [64, 67, 72, 69] }, // Fmaj9
  { root: 45, pad: [57, 60, 64, 67, 71], arp: [69, 72, 76, 71] }, // Am9
  { root: 43, pad: [55, 59, 62, 64, 69], arp: [67, 71, 74, 69] }, // G6/9
  { root: 41, pad: [53, 57, 60, 64, 67], arp: [67, 72, 76, 72] }, // Fmaj9
  { root: 38, pad: [50, 53, 57, 60, 64], arp: [65, 69, 72, 76] }, // Dm9
  { root: 36, pad: [48, 52, 55, 59, 62], arp: [64, 67, 71, 74] }, // Cmaj9 (Act 5 resolution)
  { root: 36, pad: [48, 52, 55, 59, 64], arp: [67, 71, 72, 76] }, // Cmaj7 (serene outro)
];

/** Smooth cosine-eased envelope for pad voices. */
function padEnvelope(t, dur) {
  const attack = 1.15;
  const release = 1.35;
  if (t < 0 || t > dur) return 0;
  if (t < attack) {
    const x = t / attack;
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
  }
  if (t > dur - release) {
    const x = (dur - t) / release;
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
  }
  return 1.0;
}

/** Soft electric-piano / Rhodes pluck envelope. */
function epianoEnvelope(t) {
  if (t < 0) return 0;
  const attack = 0.022;
  const envAttack = t < attack ? t / attack : 1.0;
  return envAttack * Math.exp(-t * 1.12);
}

/** Simple one-pole low-pass filter to keep timbre silky and warm. */
function applyLowPass(buffer, cutoffHz, sampleRate) {
  const rc = 1.0 / (2 * Math.PI * cutoffHz);
  const dt = 1.0 / sampleRate;
  const alpha = dt / (rc + dt);
  let prev = 0;
  for (let i = 0; i < buffer.length; i++) {
    prev = prev + alpha * (buffer[i] - prev);
    buffer[i] = prev;
  }
}

/**
 * Time-varying 2-pole Chamberlin State-Variable Low-Pass Filter.
 * Smoothly sweeps Act 1's energetic synth bus down into warm water right
 * before and during the split-screen wipe transition.
 */
function applyDynamicLowPassSweep(buffer, sampleRate, wipeSec) {
  let low = 0;
  let band = 0;
  const q = 0.88; // gentle, non-shrill warmth resonance
  const sweepStart = Math.max(0, wipeSec - 2.0);
  const sweepEnd = wipeSec + 1.0;

  for (let i = 0; i < buffer.length; i++) {
    const t = i / sampleRate;
    let cutoffHz;
    if (t < sweepStart) {
      // Subtle upward energy build through Act 1
      const progress = sweepStart > 0 ? t / sweepStart : 1;
      cutoffHz = 2800 + 1800 * smoothstep(progress);
    } else if (t < sweepEnd) {
      // Exponential low-pass sweep down from 4600 Hz -> 260 Hz across the wipe
      const u = smoothstep((t - sweepStart) / Math.max(0.01, sweepEnd - sweepStart));
      cutoffHz = 4600 * Math.pow(260 / 4600, u);
    } else {
      cutoffHz = 260;
    }

    const f = 2 * Math.sin((Math.PI * clamp(cutoffHz, 60, sampleRate * 0.22)) / sampleRate);
    low += f * band;
    const high = buffer[i] - low - q * band;
    band += f * high;
    buffer[i] = low;
  }
}

/** Subtle stereo feedback delay network for spacious ambient tail. */
function applyAmbientReverb(left, right, sampleRate, wetMix = 0.55) {
  const tapsL = [
    { delay: Math.round(0.19 * sampleRate), gain: 0.24 },
    { delay: Math.round(0.37 * sampleRate), gain: 0.16 },
    { delay: Math.round(0.59 * sampleRate), gain: 0.11 },
  ];
  const tapsR = [
    { delay: Math.round(0.23 * sampleRate), gain: 0.24 },
    { delay: Math.round(0.41 * sampleRate), gain: 0.16 },
    { delay: Math.round(0.63 * sampleRate), gain: 0.11 },
  ];

  const outL = new Float32Array(left.length);
  const outR = new Float32Array(right.length);

  for (let i = 0; i < left.length; i++) {
    let wetL = 0;
    let wetR = 0;
    for (const tap of tapsL) {
      if (i >= tap.delay) {
        wetL += (left[i - tap.delay] * 0.75 + right[i - tap.delay] * 0.25) * tap.gain;
      }
    }
    for (const tap of tapsR) {
      if (i >= tap.delay) {
        wetR += (right[i - tap.delay] * 0.75 + left[i - tap.delay] * 0.25) * tap.gain;
      }
    }
    outL[i] = left[i] * 0.82 + wetL * wetMix;
    outR[i] = right[i] * 0.82 + wetR * wetMix;
  }

  return { left: outL, right: outR };
}

/**
 * Synthesize Act 1 ("The Chaos"): energetic 122 BPM pulsing synth arpeggio,
 * rhythmic sub/mid bass pulse, and crisp electronic percussion groove.
 */
function synthesizeAct1(totalSamples, durationSec, wipeSec, sampleRate) {
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  if (wipeSec <= 0.1) {
    return { left, right };
  }

  const rng = createRng(0x122b0001);
  const bpm = 122;
  const beatSec = 60 / bpm;
  const stepSec = beatSec / 4; // 16th-note (~0.12295s)
  const barSec = beatSec * 4;
  const act1EndSec = Math.min(durationSec, wipeSec + 1.4);
  const totalSteps = Math.ceil(act1EndSec / stepSec);

  // 1. Pulsing 16th-note synth arpeggio (band-limited warm saw+triangle pluck)
  for (let step = 0; step < totalSteps; step++) {
    const noteStart = step * stepSec;
    if (noteStart >= act1EndSec) break;

    const barIdx = Math.floor(noteStart / barSec);
    const chord = ACT1_PROGRESSION[Math.min(barIdx, ACT1_PROGRESSION.length - 1)];
    const stepInBar = step % 16;
    const midi = chord.arp[stepInBar];
    const freq = midiToFreq(midi);

    // Syncopated velocity accent pattern for kinetic drive
    const accent =
      stepInBar % 4 === 0 ? 1.0 : stepInBar % 4 === 2 ? 0.78 : stepInBar === 14 ? 0.88 : 0.56;
    const noteDur = stepSec * 1.85;
    const startIdx = Math.floor(noteStart * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));

    // Alternating stereo ping-pong width
    const pan = (step % 2 === 0 ? -0.42 : 0.42) * (stepInBar % 4 === 0 ? 0.65 : 1.0);
    const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
    const gainR = Math.sin(((pan + 1) * Math.PI) / 4);

    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - noteStart;
      const atk = t < 0.006 ? t / 0.006 : 1.0;
      const ampEnv = atk * Math.exp(-t * 14.5) * accent * 0.135;
      const brightEnv = Math.exp(-t * 24.0);
      const w = 2 * Math.PI * freq * t;

      // Band-limited harmonic stack (warm analog pluck without harsh aliasing)
      const sig =
        Math.sin(w) +
        0.52 * Math.sin(2 * w) * (0.4 + 0.6 * brightEnv) +
        0.28 * Math.sin(3 * w) * brightEnv +
        0.16 * Math.sin(4 * w) * brightEnv +
        0.08 * Math.sin(5 * w) * brightEnv * brightEnv;

      left[i] += sig * ampEnv * gainL;
      right[i] += sig * ampEnv * gainR;
    }
  }

  // 2. Driving 8th-note rhythmic synth bass pulse
  const eighthSec = beatSec / 2;
  const totalEighths = Math.ceil(act1EndSec / eighthSec);
  for (let e = 0; e < totalEighths; e++) {
    const startSec = e * eighthSec;
    if (startSec >= act1EndSec) break;
    const barIdx = Math.floor(startSec / barSec);
    const chord = ACT1_PROGRESSION[Math.min(barIdx, ACT1_PROGRESSION.length - 1)];
    const isOffbeat = e % 2 === 1;
    // Octave jump on every 4th offbeat for energetic pulse
    const midi = isOffbeat && e % 4 === 3 ? chord.bass + 12 : chord.bass;
    const freq = midiToFreq(midi);
    const dur = eighthSec * 0.92;
    const startIdx = Math.floor(startSec * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((startSec + dur) * sampleRate));
    const accent = isOffbeat ? 0.78 : 1.0;

    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - startSec;
      const atk = t < 0.008 ? t / 0.008 : 1.0;
      const env = atk * Math.exp(-t * 7.2) * accent * 0.22;
      const w = 2 * Math.PI * freq * t;
      const sig =
        Math.sin(w) +
        0.35 * Math.sin(2 * w) * Math.exp(-t * 10.0) +
        0.12 * Math.sin(3 * w) * Math.exp(-t * 16.0);
      left[i] += sig * env;
      right[i] += sig * env;
    }
  }

  // 3. Subtle tense mid-range synth pad bed (adds urgency under the arpeggio)
  const numBars = Math.ceil(act1EndSec / barSec);
  for (let b = 0; b < numBars; b++) {
    const chord = ACT1_PROGRESSION[Math.min(b, ACT1_PROGRESSION.length - 1)];
    const barStart = b * barSec;
    const barDur = barSec + 0.3;
    const startIdx = Math.floor(barStart * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((barStart + barDur) * sampleRate));
    const padNotes = [chord.root, chord.root + 7, chord.root + 14];

    for (let nIdx = 0; nIdx < padNotes.length; nIdx++) {
      const freq = midiToFreq(padNotes[nIdx]);
      const pan = nIdx === 0 ? 0 : nIdx === 1 ? -0.35 : 0.35;
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);
      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - barStart;
        const atk = t < 0.15 ? t / 0.15 : 1.0;
        const rel = t > barDur - 0.25 ? clamp((barDur - t) / 0.25, 0, 1) : 1.0;
        // Subtle 8th-note rhythmic tremolo pulse
        const pulse = 0.72 + 0.28 * Math.sin(2 * Math.PI * (bpm / 60) * t);
        const env = atk * rel * pulse * 0.055;
        const sig =
          Math.sin(2 * Math.PI * freq * t) + 0.2 * Math.sin(2 * Math.PI * freq * 2 * t);
        left[i] += sig * env * gainL;
        right[i] += sig * env * gainR;
      }
    }
  }

  // 4. Crisp electronic percussion groove (tight muted kick + 16th hi-hats + rim ticks)
  for (let step = 0; step < totalSteps; step++) {
    const hitStart = step * stepSec;
    if (hitStart >= act1EndSec) break;
    const stepInBar = step % 16;

    // Kick on beats 1, 2, 3, 4 (plus syncopated ghost on step 14)
    if (stepInBar % 4 === 0 || stepInBar === 14) {
      const kickAccent = stepInBar === 14 ? 0.58 : 1.0;
      const kickDur = 0.18;
      const startIdx = Math.floor(hitStart * sampleRate);
      const endIdx = Math.min(totalSamples, Math.ceil((hitStart + kickDur) * sampleRate));
      let phase = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - hitStart;
        const freq = 46 + 92 * Math.exp(-t * 36);
        phase += (2 * Math.PI * freq) / sampleRate;
        const env = Math.exp(-t * 17.5) * kickAccent * 0.29;
        const click = Math.exp(-t * 220) * 0.12 * kickAccent;
        const sample = Math.sin(phase) * env + click;
        left[i] += sample;
        right[i] += sample;
      }
    }

    // Crisp 16th-note closed hi-hat shaker (busy tech texture)
    const hatAccent =
      stepInBar % 4 === 2 ? 0.95 : stepInBar % 2 === 1 ? 0.55 : 0.35;
    const hatDur = stepInBar % 4 === 2 ? 0.065 : 0.038;
    const hStart = Math.floor(hitStart * sampleRate);
    const hEnd = Math.min(totalSamples, Math.ceil((hitStart + hatDur) * sampleRate));
    const hatPan = step % 2 === 0 ? -0.22 : 0.22;
    const hGainL = Math.cos(((hatPan + 1) * Math.PI) / 4);
    const hGainR = Math.sin(((hatPan + 1) * Math.PI) / 4);
    let prevN = 0;
    for (let i = hStart; i < hEnd; i++) {
      const t = i / sampleRate - hitStart;
      const raw = rng() * 2 - 1;
      // Simple high-pass differentiator for crisp metallic hat sheen
      const hp = raw - 0.85 * prevN;
      prevN = raw;
      const env = Math.exp(-t / (hatDur * 0.32)) * hatAccent * 0.062;
      left[i] += hp * env * hGainL;
      right[i] += hp * env * hGainR;
    }

    // Subtle muted electronic rim/tick on beats 2 & 4
    if (stepInBar === 4 || stepInBar === 12) {
      const rimDur = 0.055;
      const rStart = Math.floor(hitStart * sampleRate);
      const rEnd = Math.min(totalSamples, Math.ceil((hitStart + rimDur) * sampleRate));
      for (let i = rStart; i < rEnd; i++) {
        const t = i / sampleRate - hitStart;
        const env = Math.exp(-t * 62) * 0.085;
        const sig =
          Math.sin(2 * Math.PI * 820 * t) * 0.6 +
          Math.sin(2 * Math.PI * 1680 * t) * 0.4;
        left[i] += sig * env * 0.9;
        right[i] += sig * env * 1.05;
      }
    }
  }

  // Subtle tight rhythmic delay on Act 1 for stereo motion
  const delayL = Math.round(stepSec * 3 * sampleRate); // dotted-8th
  const delayR = Math.round(stepSec * 2 * sampleRate); // 8th
  const delayedL = new Float32Array(totalSamples);
  const delayedR = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const dL = i >= delayL ? right[i - delayL] * 0.22 : 0;
    const dR = i >= delayR ? left[i - delayR] * 0.22 : 0;
    delayedL[i] = left[i] + dL;
    delayedR[i] = right[i] + dR;
  }

  // Apply dynamic low-pass sweep closing smoothly across the wipe transition
  applyDynamicLowPassSweep(delayedL, sampleRate, wipeSec);
  applyDynamicLowPassSweep(delayedR, sampleRate, wipeSec);

  return { left: delayedL, right: delayedR };
}

/**
 * Synthesize Transition FX (centered precisely at wipeSec):
 *  - Airy stereo filtered white-noise whoosh / shimmer sweeping upward to peak at wipeSec
 *  - Crystalline harmonic bloom (Cmaj9 airy chime swell) releasing tension into Act 2
 */
function synthesizeTransitionFx(totalSamples, wipeSec, sampleRate) {
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  if (wipeSec <= 0.1) {
    return { left, right };
  }

  const rngL = createRng(0x57495045);
  const rngR = createRng(0x57495046);

  // 1. Airy stereo band-pass swept white-noise whoosh/shimmer
  const whooshStart = Math.max(0, wipeSec - 1.15);
  const whooshEnd = Math.min(totalSamples / sampleRate, wipeSec + 1.55);
  const wStartIdx = Math.floor(whooshStart * sampleRate);
  const wEndIdx = Math.min(totalSamples, Math.ceil(whooshEnd * sampleRate));

  let lowL = 0;
  let bandL = 0;
  let lowR = 0;
  let bandR = 0;
  const q = 0.55; // smooth, airy wide shimmer

  for (let i = wStartIdx; i < wEndIdx; i++) {
    const t = i / sampleRate;
    const rel = t - wipeSec; // negative before center, positive after center

    // Smooth asymmetric bell peaking right at wipeSec
    let env;
    if (rel < 0) {
      const u = clamp((t - whooshStart) / Math.max(0.01, wipeSec - whooshStart), 0, 1);
      env = Math.pow(Math.sin((Math.PI * u) / 2), 2.1);
    } else {
      const u = clamp(rel / Math.max(0.01, whooshEnd - wipeSec), 0, 1);
      env = Math.pow(Math.cos((Math.PI * u) / 2), 1.65);
    }

    // Center frequency glides smoothly from 340 Hz -> 2650 Hz (at wipeSec) -> 820 Hz
    let centerHz;
    if (rel < 0) {
      const u = smoothstep((t - whooshStart) / Math.max(0.01, wipeSec - whooshStart));
      centerHz = 340 * Math.pow(2650 / 340, u);
    } else {
      const u = smoothstep(rel / Math.max(0.01, whooshEnd - wipeSec));
      centerHz = 2650 * Math.pow(820 / 2650, u);
    }

    const f = 2 * Math.sin((Math.PI * clamp(centerHz, 120, sampleRate * 0.22)) / sampleRate);
    const nL = rngL() * 2 - 1;
    const nR = rngR() * 2 - 1;

    lowL += f * bandL;
    const highL = nL - lowL - q * bandL;
    bandL += f * highL;

    lowR += f * bandR;
    const highR = nR - lowR - q * bandR;
    bandR += f * highR;

    // Gentle stereo swirl across the wipe (left -> right)
    const pan = clamp(rel * 0.45, -0.55, 0.55);
    const gL = Math.cos(((pan + 1) * Math.PI) / 4);
    const gR = Math.sin(((pan + 1) * Math.PI) / 4);

    // Mix band-pass whoosh + subtle airy high shimmer
    const gain = env * 0.145;
    left[i] += (bandL * 0.85 + highL * 0.08) * gain * (0.65 + 0.5 * gL);
    right[i] += (bandR * 0.85 + highR * 0.08) * gain * (0.65 + 0.5 * gR);
  }

  // 2. Crystalline Cmaj9 harmonic shimmer bloom right at wipeSec
  const shimmerNotes = [79, 83, 86, 88, 91]; // G5, B5, D6, E6, G6
  for (let nIdx = 0; nIdx < shimmerNotes.length; nIdx++) {
    const noteStart = Math.max(0, wipeSec - 0.12 + nIdx * 0.055);
    const noteDur = 2.6;
    const startIdx = Math.floor(noteStart * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));
    const freq = midiToFreq(shimmerNotes[nIdx]);
    const pan = -0.5 + (nIdx / Math.max(1, shimmerNotes.length - 1)) * 1.0;
    const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
    const gainR = Math.sin(((pan + 1) * Math.PI) / 4);

    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - noteStart;
      const atk = t < 0.08 ? 0.5 - 0.5 * Math.cos((Math.PI * t) / 0.08) : 1.0;
      const env = atk * Math.exp(-t * 1.55) * 0.036;
      const sig =
        Math.sin(2 * Math.PI * freq * t) +
        0.18 * Math.sin(2 * Math.PI * freq * 2 * t) * Math.exp(-t * 3.5);
      left[i] += sig * env * gainL;
      right[i] += sig * env * gainR;
    }
  }

  return applyAmbientReverb(left, right, sampleRate, 0.62);
}

/**
 * Synthesize Act 2+ ("Pure Calm / Bliss"): lush major-7th stereo pad,
 * warm Rhodes-like electric piano arpeggios, and silky sub-bass root.
 */
function synthesizeAct2(totalSamples, durationSec, wipeSec, sampleRate) {
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // Start the first blissful Cmaj9 chord slightly before wipe center so it
  // blooms seamlessly right as the crossfade opens at wipeSec.
  const act2OriginSec = wipeSec > 0.5 ? Math.max(0, wipeSec - 0.4) : 0;
  const remainingSec = Math.max(0.5, durationSec - act2OriginSec);

  const chordDur = 4.2; // 7 chords ~= 29.4s (lands cleanly on Cmaj9/Cmaj7 outro)
  const chordOverlap = 0.95;
  const numChords = Math.ceil(remainingSec / chordDur) + 1;

  for (let c = 0; c < numChords; c++) {
    const chord = ACT2_PROGRESSION[c % ACT2_PROGRESSION.length];
    const startSec = act2OriginSec + c * chordDur;
    if (startSec >= durationSec) break;
    const voiceDur = chordDur + chordOverlap;
    const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
    const endIdx = Math.min(totalSamples, Math.ceil((startSec + voiceDur) * sampleRate));

    // 1. Warm sub-bass root
    const bassFreq = midiToFreq(chord.root);
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - startSec;
      const env = padEnvelope(t, voiceDur) * 0.165;
      const sample =
        Math.sin(2 * Math.PI * bassFreq * t) +
        0.16 * Math.sin(2 * Math.PI * bassFreq * 2 * t);
      left[i] += sample * env;
      right[i] += sample * env;
    }

    // 2. Lush detuned stereo pad chord
    const padGain = 0.088;
    for (let nIdx = 0; nIdx < chord.pad.length; nIdx++) {
      const freq = midiToFreq(chord.pad[nIdx]);
      const detuneHz = 0.32 + (nIdx % 3) * 0.12;
      const pan = -0.38 + (nIdx / Math.max(1, chord.pad.length - 1)) * 0.76;
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);
      const phaseOffset = nIdx * 1.13;

      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - startSec;
        const env = padEnvelope(t, voiceDur) * padGain;
        const slowLfo =
          0.92 + 0.08 * Math.sin(2 * Math.PI * 0.19 * (i / sampleRate) + phaseOffset);
        const w1 = 2 * Math.PI * (freq - detuneHz) * t + phaseOffset;
        const w2 = 2 * Math.PI * (freq + detuneHz) * t + phaseOffset * 0.7;

        const sigL =
          (Math.sin(w1) + 0.14 * Math.sin(2 * w1) + 0.03 * Math.sin(3 * w1)) *
          env *
          slowLfo;
        const sigR =
          (Math.sin(w2) + 0.14 * Math.sin(2 * w2) + 0.03 * Math.sin(3 * w2)) *
          env *
          slowLfo;

        left[i] += sigL * gainL + sigR * (1 - gainL) * 0.35;
        right[i] += sigR * gainR + sigL * (1 - gainR) * 0.35;
      }
    }

    // 3. Soft Rhodes electric-piano arpeggio notes
    const arpSpacing = 0.92;
    for (let aIdx = 0; aIdx < chord.arp.length; aIdx++) {
      const noteStart = startSec + 0.32 + aIdx * arpSpacing;
      if (noteStart >= durationSec) break;
      const noteDur = 3.2;
      const nStartIdx = Math.max(0, Math.floor(noteStart * sampleRate));
      const nEndIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));
      const freq = midiToFreq(chord.arp[aIdx]);
      const pan = aIdx % 2 === 0 ? -0.32 : 0.32;
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);
      // Gentle human velocity contour
      const vel = aIdx === 0 ? 1.0 : aIdx === 2 ? 0.92 : 0.82;

      for (let i = nStartIdx; i < nEndIdx; i++) {
        const t = i / sampleRate - noteStart;
        const env = epianoEnvelope(t) * 0.082 * vel;
        const tineEnv = Math.exp(-t * 8.5);
        const sample =
          Math.sin(2 * Math.PI * freq * t) +
          0.22 * Math.sin(2 * Math.PI * freq * 2 * t) * Math.exp(-t * 2.4) +
          0.085 * Math.sin(2 * Math.PI * freq * 4 * t) * tineEnv;
        left[i] += sample * env * gainL;
        right[i] += sample * env * gainR;
      }
    }
  }

  // Apply gentle low-pass warmth
  applyLowPass(left, 1950, sampleRate);
  applyLowPass(right, 1950, sampleRate);

  // Add spacious stereo ambient reverb
  return applyAmbientReverb(left, right, sampleRate, 0.56);
}

/** Write stereo Float32 arrays (-1..1) as a 16-bit PCM WAV file. */
function writeStereoWav(outputPath, left, right, sampleRate) {
  const numSamples = left.length;
  const numChannels = 2;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = numSamples * blockAlign;
  const headerSize = 44;

  const buf = Buffer.alloc(headerSize + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = headerSize;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), offset);
    buf.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buf);
}

/**
 * Generate a dynamic 2-act stereo WAV soundtrack timed to the split-screen wipe.
 *
 * @param {object} options
 * @param {number} [options.durationSec=38] - Track length in seconds.
 * @param {number} [options.wipeAtSec=8.8] - Wipe center-cross timestamp in seconds.
 * @param {number} [options.transitionSec] - Alias for wipeAtSec.
 * @param {string} options.outputPath - Destination WAV file path.
 * @param {number} [options.sampleRate=44100] - Sample rate in Hz.
 * @returns {string} Resolved output path.
 */
export function generateAmbientMusic({
  durationSec = DEFAULT_DURATION_SEC,
  wipeAtSec,
  transitionSec,
  outputPath,
  sampleRate = DEFAULT_SAMPLE_RATE,
}) {
  if (!outputPath) {
    throw new Error("outputPath is required");
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Invalid durationSec: ${durationSec}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  const rawWipe =
    wipeAtSec !== undefined
      ? wipeAtSec
      : transitionSec !== undefined
        ? transitionSec
        : DEFAULT_WIPE_AT_SEC;
  const wipeSec = Number.isFinite(rawWipe) ? clamp(rawWipe, 0, durationSec) : DEFAULT_WIPE_AT_SEC;

  const totalSamples = Math.round(durationSec * sampleRate);

  // Synthesize the three musical layers
  const act1 = synthesizeAct1(totalSamples, durationSec, wipeSec, sampleRate);
  const fx = synthesizeTransitionFx(totalSamples, wipeSec, sampleRate);
  const act2 = synthesizeAct2(totalSamples, durationSec, wipeSec, sampleRate);

  // Balance Act 1 vs Act 2 perceived RMS loudness so the crossfade feels lush
  // and cohesive (Act 1 ~+0.8 dB more energetic than serene Act 2).
  let act1Gain = 1.0;
  let act2Gain = 1.0;
  if (wipeSec > 1.5 && durationSec - wipeSec > 4.0) {
    const rms1 = computeStereoRms(
      act1.left,
      act1.right,
      Math.floor(0.8 * sampleRate),
      Math.floor(Math.max(1.2, wipeSec - 1.5) * sampleRate),
    );
    const rms2 = computeStereoRms(
      act2.left,
      act2.right,
      Math.floor((wipeSec + 1.8) * sampleRate),
      Math.floor(Math.max(wipeSec + 2.5, durationSec - 3.0) * sampleRate),
    );
    if (rms1 > 1e-5 && rms2 > 1e-5) {
      const targetAct1Rms = rms2 * 1.1; // +0.8 dB perceived energy in Act 1
      act1Gain = clamp(targetAct1Rms / rms1, 0.5, 2.0);
    }
  }

  // Equal-power crossfade centered precisely at wipeSec (window: wipeSec +/- 0.9s)
  const xfadeHalfSec = 0.9;
  const xfadeStart = Math.max(0, wipeSec - xfadeHalfSec);
  const xfadeEnd = Math.min(durationSec, wipeSec + xfadeHalfSec);
  const xfadeSpan = Math.max(0.01, xfadeEnd - xfadeStart);

  const fadeInSec = wipeSec > 0.1 ? 0.6 : 1.4;
  const fadeOutSec = Math.min(2.6, durationSec * 0.25);
  const fadeInSamples = Math.min(totalSamples, Math.floor(fadeInSec * sampleRate));
  const fadeOutSamples = Math.min(totalSamples, Math.floor(fadeOutSec * sampleRate));

  const masterL = new Float32Array(totalSamples);
  const masterR = new Float32Array(totalSamples);

  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;

    let g1;
    let g2;
    if (wipeSec <= 0.1) {
      g1 = 0;
      g2 = 1;
    } else if (t <= xfadeStart) {
      g1 = 1;
      g2 = 0;
    } else if (t >= xfadeEnd) {
      g1 = 0;
      g2 = 1;
    } else {
      const u = (t - xfadeStart) / xfadeSpan;
      // Equal-power cosine/sine crossfade
      g1 = Math.cos(u * Math.PI * 0.5);
      g2 = Math.sin(u * Math.PI * 0.5);
    }

    let mixL = act1.left[i] * act1Gain * g1 + act2.left[i] * act2Gain * g2 + fx.left[i];
    let mixR = act1.right[i] * act1Gain * g1 + act2.right[i] * act2Gain * g2 + fx.right[i];

    // Smooth global fade-in & cosine fade-out
    let env = 1.0;
    if (i < fadeInSamples) {
      const x = i / fadeInSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }
    if (i > totalSamples - fadeOutSamples) {
      const x = (totalSamples - i) / fadeOutSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }

    // Gentle analog-style soft-clip glue
    mixL = Math.tanh(mixL * env * 1.12);
    mixR = Math.tanh(mixR * env * 1.12);

    masterL[i] = mixL;
    masterR[i] = mixR;

    const absMax = Math.max(Math.abs(mixL), Math.abs(mixR));
    if (absMax > peak) peak = absMax;
  }

  // Normalize to -2.2 dBFS peak headroom (zero clipping)
  const targetPeak = 0.775;
  const norm = peak > 1e-6 ? targetPeak / peak : 1.0;
  for (let i = 0; i < totalSamples; i++) {
    masterL[i] *= norm;
    masterR[i] *= norm;
  }

  const resolved = path.resolve(outputPath);
  writeStereoWav(resolved, masterL, masterR, sampleRate);
  return resolved;
}

function parseCliArgs(argv) {
  let durationSec = DEFAULT_DURATION_SEC;
  let wipeAtSec = DEFAULT_WIPE_AT_SEC;
  let outputPath = "ambient-music.wav";
  let sampleRate = DEFAULT_SAMPLE_RATE;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--duration" || arg === "-d") && argv[i + 1]) {
      durationSec = Number(argv[++i]);
    } else if (
      (arg === "--wipe-at" || arg === "--transition" || arg === "-w" || arg === "-t") &&
      argv[i + 1]
    ) {
      wipeAtSec = Number(argv[++i]);
    } else if ((arg === "--out" || arg === "-o") && argv[i + 1]) {
      outputPath = argv[++i];
    } else if (arg === "--sample-rate" && argv[i + 1]) {
      sampleRate = Number(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    }
  }
  return { durationSec, wipeAtSec, outputPath, sampleRate, help };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { durationSec, wipeAtSec, outputPath, sampleRate, help } = parseCliArgs(
    process.argv.slice(2),
  );
  if (help) {
    console.log(`Usage: node generate-ambient-music.mjs [options]
Options:
  -d, --duration <sec>      Track duration in seconds (default: ${DEFAULT_DURATION_SEC})
  -w, --wipe-at <sec>       Wipe center-cross timestamp in seconds (alias: --transition, default: ${DEFAULT_WIPE_AT_SEC})
  -o, --out <path>          Output WAV file path (default: ambient-music.wav)
      --sample-rate <hz>    Sample rate in Hz (default: ${DEFAULT_SAMPLE_RATE})
  -h, --help                Show help`);
    process.exit(0);
  }
  const written = generateAmbientMusic({ durationSec, wipeAtSec, outputPath, sampleRate });
  console.log(
    `Generated 2-act dynamic soundtrack (${durationSec}s, wipe@${wipeAtSec}s): ${written}`,
  );
}
