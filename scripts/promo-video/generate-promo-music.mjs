#!/usr/bin/env node
/**
 * Royalty-free tech-forward promo soundtrack generator for Helix Feature Promo Videos.
 *
 * Synthesizes a deterministic stereo 16-bit PCM WAV driven by the storyboard's
 * music direction (tempo, energy arc, notes) and the video timeline:
 *
 *   Intro  (0 -> introSec):          airy Major-9 pad + rising 16th arp + filtered
 *                                    noise riser/shimmer, soft downbeat hit at introSec.
 *   Groove (introSec -> outroStart): one continuous ~118 BPM 4/4 groove:
 *                                    - 16th plucked saw/tri arpeggio (ping-pong stereo)
 *                                    - soft four-on-the-floor kick + muted clap/rim on 2 & 4
 *                                    - 16th shaker/closed hats
 *                                    - 8th/16th sub/mid bass pulse with octave pops
 *                                    - warm Rhodes-like e-piano stabs on chord changes
 *                                    - airy detuned pad bed
 *                                    - 8-bar lead hook with echo/delay (enters 4 bars in,
 *                                      reprised/varied each cycle)
 *                                    - subtle lift in the final ~20s + 1-bar fills every 8 bars
 *   Outro  (outroStart -> end):      drums/arp stop; warm pad + e-piano resolve
 *                                    Cmaj9 -> Cmaj7, hook echo tail, cosine fade to exact 0.
 *
 * Pure JS DSP (no dependencies, no samples). Deterministic: seeded PRNG only.
 *
 * Usage:
 *   node scripts/promo-video/generate-promo-music.mjs \
 *     --duration 85.5 --intro 3.5 --outro-start 81.5 --tempo 118 --out promo-music.wav
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_SAMPLE_RATE = 44100;
export const DEFAULT_TEMPO_BPM = 118;
export const DEFAULT_INTRO_SEC = 3.5;
export const DEFAULT_OUTRO_SEC = 3.5;
export const PROMO_MUSIC_SOURCE =
  "Synthesized tech-forward promo soundtrack (scripts/promo-video/generate-promo-music.mjs) driven by storyboard music direction";

/** Convert MIDI note number to frequency in Hz. */
function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Deterministic PRNG (Mulberry32) so noise/percussion is reproducible. */
function createRng(seed = 0x50524f4d) {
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

/** Equal-power stereo pan gains for pan in [-1, 1]. */
function panGains(pan) {
  const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  return [Math.cos(angle), Math.sin(angle)];
}

/** Smooth cosine attack/release envelope for sustained pad voices. */
function padEnvelope(t, dur, attack, release) {
  if (t < 0 || t > dur) return 0;
  if (t < attack) return 0.5 - 0.5 * Math.cos((Math.PI * t) / attack);
  if (t > dur - release) {
    const x = clamp((dur - t) / release, 0, 1);
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
  }
  return 1.0;
}

/** Soft Rhodes-like electric-piano envelope (quick attack, warm exponential decay). */
function epianoEnvelope(t, dur) {
  if (t < 0 || t > dur) return 0;
  const attack = 0.012;
  const atk = t < attack ? t / attack : 1.0;
  const release = 0.12;
  const rel = t > dur - release ? clamp((dur - t) / release, 0, 1) : 1.0;
  return atk * rel * Math.exp(-t * 1.75);
}

/** Lead-hook envelope: rounded attack, slight decay to sustain, quick release. */
function hookEnvelope(t, dur) {
  if (t < 0 || t > dur) return 0;
  const attack = 0.018;
  const atk = t < attack ? t / attack : 1.0;
  const release = 0.09;
  const rel = t > dur - release ? clamp((dur - t) / release, 0, 1) : 1.0;
  return atk * rel * (0.62 + 0.38 * Math.exp(-t * 4.0));
}

/**
 * Promo groove progression: bright, forward-looking major-family harmony.
 * Eight chords, two bars each (16-bar cycle at 4/4), cycling:
 *   Cmaj9 -> G6/9 -> Am9 -> Fmaj9 -> Dm9 -> G6/9 -> Cmaj9 -> Fmaj9
 * The outro resolves to Cmaj9 -> Cmaj7.
 *
 * Each chord carries: bassRoot (sub/mid bass), pad (airy pad voicing),
 * epiano (Rhodes chord voicing), arp (plucked 16th arpeggio tone bank).
 */
export const promoMusicProgression = [
  {
    name: "Cmaj9",
    bassRoot: 36, // C2
    pad: [48, 52, 55, 59, 62], // C3 E3 G3 B3 D4
    epiano: [60, 64, 67, 71, 74], // C4 E4 G4 B4 D5
    arp: [60, 64, 67, 71, 72, 74, 76, 79], // C4 E4 G4 B4 C5 D5 E5 G5
  },
  {
    name: "G6/9",
    bassRoot: 43, // G2
    pad: [55, 59, 62, 64, 69], // G3 B3 D4 E4 A4
    epiano: [62, 67, 69, 71, 74], // D4 G4 A4 B4 D5
    arp: [62, 64, 67, 69, 71, 74, 76, 79], // D4 E4 G4 A4 B4 D5 E5 G5
  },
  {
    name: "Am9",
    bassRoot: 45, // A2
    pad: [57, 60, 64, 67, 71], // A3 C4 E4 G4 B4
    epiano: [60, 64, 67, 69, 76], // C4 E4 G4 A4 E5
    arp: [57, 60, 64, 67, 71, 72, 76, 79], // A3 C4 E4 G4 B4 C5 E5 G5
  },
  {
    name: "Fmaj9",
    bassRoot: 41, // F2
    pad: [53, 57, 60, 64, 67], // F3 A3 C4 E4 G4
    epiano: [57, 60, 64, 65, 72], // A3 C4 E4 F4 C5
    arp: [57, 60, 64, 65, 67, 69, 72, 76], // A3 C4 E4 F4 G4 A4 C5 E5
  },
  {
    name: "Dm9",
    bassRoot: 38, // D2
    pad: [50, 53, 57, 60, 64], // D3 F3 A3 C4 E4
    epiano: [57, 60, 62, 65, 69], // A3 C4 D4 F4 A4
    arp: [57, 60, 62, 65, 69, 72, 74, 77], // A3 C4 D4 F4 A4 C5 D5 F5
  },
  {
    name: "G6/9",
    bassRoot: 43,
    pad: [55, 59, 62, 64, 69],
    epiano: [62, 67, 69, 71, 74],
    arp: [62, 64, 67, 69, 71, 74, 76, 79],
  },
  {
    name: "Cmaj9",
    bassRoot: 36,
    pad: [48, 52, 55, 59, 62],
    epiano: [60, 64, 67, 71, 74],
    arp: [60, 64, 67, 71, 72, 74, 76, 79],
  },
  {
    name: "Fmaj9",
    bassRoot: 41,
    pad: [53, 57, 60, 64, 67],
    epiano: [57, 60, 64, 65, 72],
    arp: [57, 60, 64, 65, 67, 69, 72, 76],
  },
];

/** Outro resolving chords: Cmaj9 -> Cmaj7 (warmer, open, settled). */
const C_MAJ9 = promoMusicProgression[0];
const C_MAJ7 = {
  name: "Cmaj7",
  bassRoot: 36,
  pad: [48, 52, 55, 59, 64], // C3 E3 G3 B3 E4
  epiano: [60, 64, 67, 71, 76], // C4 E4 G4 B4 E5
  arp: [60, 64, 67, 71, 72, 76, 79, 84],
};

/** 16-step arpeggio index pattern (two-bar rhythmic contour per chord). */
const ARP_PATTERN = [0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 4, 5, 4, 3];

/**
 * 8-bar lead hook motif, written in C-major pentatonic (C D E G A) so every
 * groove chord stays consonant. Each note is [stepInBar (16ths), midi, durSteps].
 * Six to seven notes per bar in the upper-mid register (C5–D6).
 */
const HOOK_MOTIF = [
  [[0, 76, 3], [4, 79, 2], [6, 81, 2], [8, 79, 3], [12, 74, 2], [14, 76, 2]],
  [[0, 79, 3], [3, 76, 2], [6, 74, 2], [8, 72, 4], [12, 74, 2], [14, 76, 2]],
  [[0, 76, 3], [4, 79, 2], [6, 81, 2], [8, 84, 4], [12, 81, 2], [14, 79, 2]],
  [[0, 76, 4], [6, 79, 2], [8, 81, 2], [10, 79, 2], [12, 76, 2], [14, 74, 2]],
  [[0, 72, 2], [2, 74, 2], [4, 76, 2], [6, 79, 2], [8, 76, 3], [12, 74, 2], [14, 72, 2]],
  [[0, 74, 2], [4, 76, 2], [6, 79, 2], [8, 81, 3], [12, 79, 2], [14, 76, 2]],
  [[0, 81, 2], [2, 79, 2], [4, 76, 2], [6, 79, 2], [8, 81, 2], [10, 84, 2], [12, 86, 4]],
  [[0, 84, 4], [4, 81, 2], [6, 79, 2], [8, 76, 4], [12, 74, 2], [14, 72, 2]],
];

/** Build the timing/chord context shared by all synth layers. */
function buildTimingContext({ durationSec, introSec, outroStartSec, tempoBpm }) {
  const beatSec = 60 / tempoBpm;
  const stepSec = beatSec / 4; // 16th note
  const barSec = beatSec * 4;
  const chordSpanSec = barSec * 2; // 2 bars per chord
  const grooveLen = Math.max(0, outroStartSec - introSec);
  // Subtle lift in the final ~20s (or last ~40% of a short groove).
  const liftStart = Math.max(
    introSec,
    outroStartSec - Math.min(20, grooveLen * 0.4),
  );
  const chordAt = (timeSec) => {
    if (timeSec < introSec) return C_MAJ9;
    const idx = Math.floor((timeSec - introSec) / chordSpanSec);
    const n = promoMusicProgression.length;
    return promoMusicProgression[((idx % n) + n) % n];
  };
  return {
    durationSec,
    introSec,
    outroStartSec,
    tempoBpm,
    beatSec,
    stepSec,
    barSec,
    chordSpanSec,
    grooveLen,
    liftStart,
    chordAt,
  };
}

/**
 * 1. Rhythmic backbone: 16th-note plucked synth arpeggio (warm saw/tri stack,
 * ping-pong stereo pan, syncopated accent pattern). Runs through the intro
 * (rising, softer) and the whole groove; stops at outroStartSec. During the
 * lift the arpeggio jumps an octave for extra brightness.
 */
function addArpeggio(left, right, ctx) {
  const { totalSamples, sampleRate, introSec, outroStartSec, liftStart, stepSec, chordAt } = ctx;
  const kStart = -Math.floor(introSec / stepSec);
  const kEnd = Math.ceil((outroStartSec - introSec) / stepSec) - 1;

  for (let k = kStart; k <= kEnd; k++) {
    const noteStart = introSec + k * stepSec;
    if (noteStart < 0 || noteStart >= outroStartSec - 1e-4) continue;

    const stepInBar = ((k % 16) + 16) % 16;
    const inIntro = noteStart < introSec;
    const isLift = noteStart >= liftStart;
    const chord = inIntro ? C_MAJ9 : chordAt(noteStart);
    const midi = chord.arp[ARP_PATTERN[stepInBar]] + (isLift ? 12 : 0);
    const freq = midiToFreq(midi);

    const accent =
      stepInBar % 4 === 0 ? 1.0 : stepInBar % 4 === 2 ? 0.8 : stepInBar === 14 ? 0.88 : 0.56;
    // Intro arp fades/rises toward the rhythmic drop; groove arp is steady.
    const sectionGain = inIntro
      ? 0.18 + 0.82 * smoothstep(noteStart / Math.max(0.05, introSec))
      : 1.0;
    const layerGain = (isLift ? 0.115 : 0.1) * sectionGain * accent;

    const pan = (k % 2 === 0 ? -0.44 : 0.44) * (stepInBar % 4 === 0 ? 0.7 : 1.0);
    const [gainL, gainR] = panGains(pan);

    const noteDur = stepSec * 1.9;
    const startIdx = Math.floor(noteStart * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - noteStart;
      const atk = t < 0.006 ? t / 0.006 : 1.0;
      const ampEnv = atk * Math.exp(-t * 13.0) * layerGain;
      const brightEnv = Math.exp(-t * 22.0);
      const w = 2 * Math.PI * freq * t;
      // Band-limited warm saw/tri harmonic stack (no harsh aliasing).
      const sig =
        Math.sin(w) +
        0.5 * Math.sin(2 * w) * (0.4 + 0.6 * brightEnv) +
        0.24 * Math.sin(3 * w) * brightEnv +
        0.12 * Math.sin(4 * w) * brightEnv +
        0.05 * Math.sin(5 * w) * brightEnv * brightEnv;
      left[i] += sig * ampEnv * gainL;
      right[i] += sig * ampEnv * gainR;
    }
  }
}

/** Muted clap/rim: band-passed noise burst(s) plus a short tonal rim tick. */
function addClap(left, right, ctx, rng, startSec, gain, double) {
  const { totalSamples, sampleRate } = ctx;
  const bursts = double ? [0, 0.032] : [0];
  for (const offset of bursts) {
    const start = startSec + offset;
    const dur = 0.06;
    const startIdx = Math.max(0, Math.floor(start * sampleRate));
    const endIdx = Math.min(totalSamples, Math.ceil((start + dur) * sampleRate));
    const f = 2 * Math.sin((Math.PI * 1150) / sampleRate);
    const q = 0.85;
    const burstGain = gain * (offset > 0 ? 0.55 : 1.0);
    const pan = offset > 0 ? 0.12 : -0.08;
    const [gainL, gainR] = panGains(pan);
    let low = 0;
    let band = 0;
    let prevRaw = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - start;
      const raw = rng() * 2 - 1;
      low += f * band;
      const high = raw - low - q * band;
      band += f * high;
      const hp = raw - prevRaw;
      prevRaw = raw;
      const env = Math.exp(-t * 55) * burstGain;
      const rim =
        (Math.sin(2 * Math.PI * 760 * t) * 0.55 + Math.sin(2 * Math.PI * 1520 * t) * 0.35) *
        Math.exp(-t * 62) *
        burstGain *
        0.55;
      const sig = band * 0.8 + hp * 0.16 + rim - high * 0.02;
      left[i] += sig * env * gainL;
      right[i] += sig * env * gainR;
    }
  }
}

/** Snare-roll hit for the 1-bar fills (band-passed noise + short body). */
function addSnareHit(left, right, ctx, rng, startSec, gain) {
  const { totalSamples, sampleRate } = ctx;
  const dur = 0.055;
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const endIdx = Math.min(totalSamples, Math.ceil((startSec + dur) * sampleRate));
  const f = 2 * Math.sin((Math.PI * 1900) / sampleRate);
  const q = 0.72;
  const pan = 0.06;
  const [gainL, gainR] = panGains(pan);
  let low = 0;
  let band = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const t = i / sampleRate - startSec;
    const raw = rng() * 2 - 1;
    low += f * band;
    const high = raw - low - q * band;
    band += f * high;
    const env = Math.exp(-t * 52) * gain;
    const sig = band * 0.85 + Math.sin(2 * Math.PI * 190 * t) * 0.25;
    left[i] += sig * env * gainL;
    right[i] += sig * env * gainR;
  }
}

/** Filtered noise riser over a fill (band-pass sweeping upward, quadratic swell). */
function addNoiseRiser(left, right, ctx, rngL, rngR, startSec, durSec, gain) {
  const { totalSamples, sampleRate } = ctx;
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const endIdx = Math.min(totalSamples, Math.ceil((startSec + durSec) * sampleRate));
  const q = 0.62;
  let lowL = 0;
  let bandL = 0;
  let lowR = 0;
  let bandR = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const t = i / sampleRate - startSec;
    const u = clamp(t / durSec, 0, 1);
    const centerHz = 520 * Math.pow(3200 / 520, smoothstep(u));
    const f = 2 * Math.sin((Math.PI * clamp(centerHz, 120, sampleRate * 0.22)) / sampleRate);
    const nL = rngL() * 2 - 1;
    const nR = rngR() * 2 - 1;
    lowL += f * bandL;
    const highL = nL - lowL - q * bandL;
    bandL += f * highL;
    lowR += f * bandR;
    const highR = nR - lowR - q * bandR;
    bandR += f * highR;
    const env = smoothstep(u) * smoothstep(u) * gain;
    const pan = -0.35 + 0.7 * u;
    const [gainL, gainR] = panGains(pan);
    left[i] += (bandL + highL * 0.08) * env * gainL;
    right[i] += (bandR + highR * 0.08) * env * gainR;
  }
}

/**
 * 2. Percussion: soft four-on-the-floor kick, muted clap/rim on beats 2 & 4
 * (doubled during the lift), 16th shaker/closed hats, and a small 1-bar fill
 * (snare roll + filtered riser) every 8 bars. Active introSec -> outroStartSec.
 */
function addDrums(left, right, ctx, rngs) {
  const { totalSamples, sampleRate, introSec, outroStartSec, liftStart, stepSec, barSec } = ctx;
  const { clap, hat, snare, riserL, riserR } = rngs;
  const grooveSteps = Math.max(0, Math.floor((outroStartSec - introSec) / stepSec));

  for (let n = 0; n < grooveSteps; n++) {
    const hitStart = introSec + n * stepSec;
    if (hitStart >= outroStartSec - 1e-4) break;
    const barIdx = Math.floor(n / 16);
    const stepInBar = n % 16;
    const isLift = hitStart >= liftStart;

    // Soft four-on-the-floor kick on each beat.
    if (stepInBar % 4 === 0) {
      const kickDur = 0.2;
      const startIdx = Math.floor(hitStart * sampleRate);
      const endIdx = Math.min(totalSamples, Math.ceil((hitStart + kickDur) * sampleRate));
      let phase = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - hitStart;
        const freq = 46 + 94 * Math.exp(-t * 34);
        phase += (2 * Math.PI * freq) / sampleRate;
        const env = Math.exp(-t * 15.5) * 0.17 * (isLift ? 1.08 : 1.0);
        const click = Math.exp(-t * 230) * 0.09;
        const sample = Math.sin(phase) * env + click;
        left[i] += sample;
        right[i] += sample;
      }
    }

    // Muted clap/rim on beats 2 & 4 (steps 4 and 12); doubled in the lift.
    if (stepInBar === 4 || stepInBar === 12) {
      addClap(left, right, ctx, clap, hitStart, isLift ? 0.105 : 0.088, isLift);
    }

    // 16th-note shaker / closed hats, with longer offbeat accents in the lift.
    {
      const offbeat = stepInBar % 4 === 2;
      const hatAccent = offbeat ? 0.9 : stepInBar % 2 === 1 ? 0.52 : 0.34;
      const hatDur = offbeat ? (isLift ? 0.1 : 0.072) : 0.034;
      const hatGain = 0.062 * (isLift ? 1.12 : 1.0) * hatAccent;
      const startIdx = Math.floor(hitStart * sampleRate);
      const endIdx = Math.min(totalSamples, Math.ceil((hitStart + hatDur) * sampleRate));
      const [gainL, gainR] = panGains(n % 2 === 0 ? -0.28 : 0.28);
      let prevRaw = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - hitStart;
        const raw = hat() * 2 - 1;
        const hp = raw - 0.86 * prevRaw;
        prevRaw = raw;
        const env = Math.exp(-t / (hatDur * 0.34)) * hatGain;
        left[i] += hp * env * gainL;
        right[i] += hp * env * gainR;
      }
    }

    // 1-bar fill every 8 bars: 16th snare roll crescendo on the last beat.
    if (barIdx % 8 === 7 && stepInBar >= 12) {
      const rollGain = 0.04 + 0.03 * ((stepInBar - 12) / 3);
      addSnareHit(left, right, ctx, snare, hitStart, rollGain);
    }
  }

  // Fill risers sweep over the second half of every 8th bar into the next cycle.
  for (let barIdx = 7; introSec + barIdx * barSec < outroStartSec - 0.05; barIdx += 8) {
    const riserStart = introSec + barIdx * barSec + 8 * stepSec;
    const riserEnd = Math.min(introSec + (barIdx + 1) * barSec, outroStartSec);
    const durSec = riserEnd - riserStart;
    if (durSec > 8 * stepSec * 0.5) {
      addNoiseRiser(left, right, ctx, riserL, riserR, riserStart, durSec, 0.036);
    }
  }
}

/**
 * 3. Sub/mid bass pulse: 8th-note root pulse with occasional octave pops
 * (and an extra pop during the lift), anchored to the groove grid.
 */
function addBass(left, right, ctx) {
  const { totalSamples, sampleRate, introSec, outroStartSec, liftStart, beatSec, chordAt } = ctx;
  const eighthSec = beatSec / 2;
  const count = Math.max(0, Math.floor((outroStartSec - introSec) / eighthSec));

  for (let e = 0; e < count; e++) {
    const startSec = introSec + e * eighthSec;
    if (startSec >= outroStartSec - 1e-4) break;
    const isLift = startSec >= liftStart;
    const chord = chordAt(startSec);
    const step8 = e % 8;
    const octavePop = step8 === 3 || step8 === 7 || (isLift && step8 === 5);
    const freq = midiToFreq(chord.bassRoot + (octavePop ? 12 : 0));
    const accent = (step8 % 2 === 0 ? 1.0 : 0.74) * (octavePop ? 0.92 : 1.0);
    const gain = 0.12 * accent * (isLift ? 1.08 : 1.0);

    const dur = eighthSec * 0.9;
    const startIdx = Math.floor(startSec * sampleRate);
    const endIdx = Math.min(totalSamples, Math.ceil((startSec + dur) * sampleRate));
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - startSec;
      const atk = t < 0.006 ? t / 0.006 : 1.0;
      const env = atk * Math.exp(-t * 7.0) * gain;
      const w = 2 * Math.PI * freq * t;
      const sig =
        Math.sin(w) +
        0.4 * Math.sin(2 * w) * Math.exp(-t * 8.0) +
        0.14 * Math.sin(3 * w) * Math.exp(-t * 14.0);
      left[i] += sig * env;
      right[i] += sig * env;
    }
  }
}

/** Lush detuned stereo pad chord (airy bed); two detuned sine pairs + slight 2nd harmonic. */
function addPadChord(left, right, ctx, startSec, durSec, chord, options = {}) {
  const { totalSamples, sampleRate } = ctx;
  const { gain = 1, brightness = 0.12, attack = 0.35, release = 0.9 } = options;
  if (durSec <= 0.02) return;
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const endIdx = Math.min(totalSamples, Math.ceil((startSec + durSec) * sampleRate));

  for (let nIdx = 0; nIdx < chord.pad.length; nIdx++) {
    const freq = midiToFreq(chord.pad[nIdx]);
    const detuneHz = 0.28 + (nIdx % 3) * 0.1;
    const pan = -0.42 + (nIdx / Math.max(1, chord.pad.length - 1)) * 0.84;
    const [gainL, gainR] = panGains(pan);
    const phaseOffset = nIdx * 1.13 + (startSec % 2.7) * 0.2;
    const w1c = 2 * Math.PI * (freq - detuneHz);
    const w2c = 2 * Math.PI * (freq + detuneHz);
    const h2 = brightness * 0.6;
    const noteGain = 0.032 * gain;

    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - startSec;
      const env = padEnvelope(t, durSec, attack, release);
      if (env <= 0) continue;
      const lfo = 0.9 + 0.1 * Math.sin(2 * Math.PI * 0.17 * (i / sampleRate) + phaseOffset);
      const w1 = w1c * t + phaseOffset;
      const w2 = w2c * t + phaseOffset * 0.7;
      const s1 = Math.sin(w1) + h2 * Math.sin(2 * w1);
      const s2 = Math.sin(w2) + h2 * Math.sin(2 * w2);
      const amp = env * lfo * noteGain;
      left[i] += (s1 * gainL + s2 * (1 - gainL) * 0.35) * amp;
      right[i] += (s2 * gainR + s1 * (1 - gainR) * 0.35) * amp;
    }
  }
}

/** 4a. Airy pad bed: Cmaj9 rise in the intro, chord-following groove pad, outro resolve. */
function addPad(left, right, ctx) {
  const { durationSec, introSec, outroStartSec, chordSpanSec, chordAt, liftStart } = ctx;

  // Intro: Cmaj9 blooms under the rising arp/riser.
  if (introSec > 0.05) {
    addPadChord(left, right, ctx, 0, introSec + 0.9, C_MAJ9, {
      gain: 0.95,
      brightness: 0.22,
      attack: 0.3,
      release: 0.9,
    });
  }

  // Groove: chord-following pad, brighter/warmer during the lift.
  for (let segStart = introSec; segStart < outroStartSec - 1e-4; segStart += chordSpanSec) {
    const chord = chordAt(segStart + 1e-6);
    const isLift = segStart + chordSpanSec > liftStart;
    const dur = Math.min(chordSpanSec + 0.9, outroStartSec - segStart + 0.9);
    addPadChord(left, right, ctx, segStart, dur, chord, {
      gain: isLift ? 1.0 : 0.84,
      brightness: isLift ? 0.42 : 0.26,
      attack: 0.35,
      release: 0.9,
    });
  }

  // Outro: Cmaj9 -> Cmaj7 warm resolved wash.
  const outroLen = Math.max(0, durationSec - outroStartSec);
  if (outroLen > 0.05) {
    addPadChord(left, right, ctx, outroStartSec, outroLen, C_MAJ9, {
      gain: 1.05,
      brightness: 0.26,
      attack: 0.15,
      release: Math.min(0.9, outroLen * 0.45),
    });
    const offset = Math.min(1.5, outroLen * 0.45);
    const dur2 = outroLen - offset;
    if (dur2 > 0.1) {
      addPadChord(left, right, ctx, outroStartSec + offset, dur2, C_MAJ7, {
        gain: 1.15,
        brightness: 0.28,
        attack: 0.3,
        release: Math.min(0.9, dur2 * 0.5),
      });
    }
  }
}

/** Warm Rhodes-like electric-piano chord stab (slight strum, per-note stereo spread). */
function addEpianoChord(left, right, ctx, startSec, voicing, options = {}) {
  const { totalSamples, sampleRate } = ctx;
  const { gainPerNote = 0.05, ringSec = 2.2, strumSec = 0.012 } = options;
  for (let j = 0; j < voicing.length; j++) {
    const noteStart = startSec + j * strumSec;
    const startIdx = Math.max(0, Math.floor(noteStart * sampleRate));
    const endIdx = Math.min(totalSamples, Math.ceil((noteStart + ringSec) * sampleRate));
    const freq = midiToFreq(voicing[j]);
    const pan = -0.36 + (j / Math.max(1, voicing.length - 1)) * 0.72;
    const [gainL, gainR] = panGains(pan);
    const vel = j === 0 ? 1.0 : 0.9;
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - noteStart;
      const env = epianoEnvelope(t, ringSec) * gainPerNote * vel;
      if (env <= 0) continue;
      const w = 2 * Math.PI * freq * t;
      const tineEnv = Math.exp(-t * 9.0);
      const sample =
        Math.sin(w) +
        0.26 * Math.sin(2 * w) * Math.exp(-t * 2.2) +
        0.085 * Math.sin(4 * w) * tineEnv;
      left[i] += sample * env * gainL;
      right[i] += sample * env * gainR;
    }
  }
}

/** 4b. E-piano chord stabs on chord changes + outro Cmaj9 -> Cmaj7 resolve. */
function addEpiano(left, right, ctx) {
  const { durationSec, introSec, outroStartSec, chordSpanSec, chordAt, liftStart } = ctx;
  for (let segStart = introSec; segStart < outroStartSec - 1e-4; segStart += chordSpanSec) {
    const chord = chordAt(segStart + 1e-6);
    const isLift = segStart >= liftStart;
    addEpianoChord(left, right, ctx, segStart, chord.epiano, {
      gainPerNote: isLift ? 0.072 : 0.062,
      ringSec: 2.1,
    });
  }
  const outroLen = Math.max(0, durationSec - outroStartSec);
  if (outroLen > 0.05) {
    addEpianoChord(left, right, ctx, outroStartSec, C_MAJ9.epiano, {
      gainPerNote: 0.072,
      ringSec: Math.min(3.2, Math.max(1.0, outroLen)),
    });
    const offset = Math.min(1.5, outroLen * 0.45);
    addEpianoChord(left, right, ctx, outroStartSec + offset, C_MAJ7.epiano, {
      gainPerNote: 0.078,
      ringSec: Math.min(3.2, Math.max(1.0, durationSec - outroStartSec - offset)),
    });
  }
}

/**
 * 5. Memorable lead "hook": an 8-bar triangle-wave motif with dotted-8th
 * ping-pong echo. Enters 4 bars after the intro, is reprised each 8-bar cycle
 * (odd cycles lift a few phrase-end notes an octave), and stops at outroStart
 * with its delay tail ringing into the outro.
 */
function addHook(left, right, ctx) {
  const { totalSamples, sampleRate, introSec, outroStartSec, liftStart, stepSec, barSec } = ctx;
  const hookStart = introSec + 4 * barSec;
  if (hookStart >= outroStartSec - barSec) return;

  const hookL = new Float32Array(totalSamples);
  const hookR = new Float32Array(totalSamples);

  for (let cycle = 0; ; cycle++) {
    const cycleStart = hookStart + cycle * 8 * barSec;
    if (cycleStart >= outroStartSec - 0.08) break;
    const variant = cycle % 2 === 1;
    for (let b = 0; b < 8; b++) {
      const barStart = cycleStart + b * barSec;
      if (barStart >= outroStartSec - 0.04) break;
      for (const [stepInBar, baseMidi, durSteps] of HOOK_MOTIF[b]) {
        const noteStart = barStart + stepInBar * stepSec;
        if (noteStart >= outroStartSec - 0.04) continue;
        const isLift = noteStart >= liftStart;
        let midi = baseMidi;
        // Variation: lift phrase-end notes an octave on odd cycles.
        if (variant && (b === 3 || b === 6 || b === 7) && midi <= 76) midi += 12;

        const freq = midiToFreq(midi);
        const accent = stepInBar === 0 ? 1.0 : 0.86;
        const gain = 0.085 * accent * (isLift ? 1.06 : 1.0) * (variant ? 1.03 : 1.0);
        const noteDur = durSteps * stepSec * 0.88;
        const startIdx = Math.max(0, Math.floor(noteStart * sampleRate));
        const endIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));
        const [gainL, gainR] = panGains(stepInBar === 0 ? -0.1 : 0.1);

        for (let i = startIdx; i < endIdx; i++) {
          const t = i / sampleRate - noteStart;
          const env = hookEnvelope(t, noteDur) * gain;
          if (env <= 0) continue;
          // Gentle vibrato + band-limited triangle stack.
          const w = 2 * Math.PI * freq * t + 0.2 * Math.sin(2 * Math.PI * 5.2 * t);
          const sig = Math.sin(w) - 0.11 * Math.sin(3 * w) + 0.04 * Math.sin(5 * w);
          hookL[i] += sig * env * gainL;
          hookR[i] += sig * env * gainR;
        }
      }
    }
  }

  // Ping-pong echo network (dotted-8th delay); keeps ringing after notes stop.
  const delaySamples = Math.max(1, Math.round(stepSec * 3 * sampleRate));
  const ringL = new Float32Array(delaySamples);
  const ringR = new Float32Array(delaySamples);
  const feedback = 0.42;
  const wet = 0.5;
  let pos = 0;
  for (let i = 0; i < totalSamples; i++) {
    const echoL = ringL[pos];
    const echoR = ringR[pos];
    const mono = 0.5 * (hookL[i] + hookR[i]);
    ringL[pos] = mono * 0.8 + echoR * feedback;
    ringR[pos] = echoL * 0.9;
    pos += 1;
    if (pos >= delaySamples) pos = 0;
    left[i] += hookL[i] + echoL * wet;
    right[i] += hookR[i] + echoR * wet;
  }
}

/**
 * 6. Intro transition FX: airy filtered-noise riser/shimmer swelling to
 * introSec plus a soft downbeat hit (sub drop + noise splash) exactly at the
 * rhythmic drop.
 */
function addIntroFx(left, right, ctx, rngs) {
  const { totalSamples, sampleRate, introSec } = ctx;
  const { riserL, riserR, splashL, splashR } = rngs;

  // Riser/shimmer from t=0, peaking at introSec, tiny release just after.
  const riserEndSec = Math.min(totalSamples / sampleRate, introSec + 0.14);
  const riserEndIdx = Math.max(0, Math.min(totalSamples, Math.ceil(riserEndSec * sampleRate)));
  const q = 0.58;
  let lowL = 0;
  let bandL = 0;
  let lowR = 0;
  let bandR = 0;
  let prevHL = 0;
  let prevHR = 0;
  for (let i = 0; i < riserEndIdx; i++) {
    const t = i / sampleRate;
    const u = introSec > 0 ? clamp(t / introSec, 0, 1) : 1;
    const centerHz = 380 * Math.pow(2800 / 380, smoothstep(u));
    const f = 2 * Math.sin((Math.PI * clamp(centerHz, 120, sampleRate * 0.22)) / sampleRate);
    const nL = riserL() * 2 - 1;
    const nR = riserR() * 2 - 1;
    lowL += f * bandL;
    const highL = nL - lowL - q * bandL;
    bandL += f * highL;
    lowR += f * bandR;
    const highR = nR - lowR - q * bandR;
    bandR += f * highR;
    const hpL = nL - 0.86 * prevHL;
    prevHL = nL;
    const hpR = nR - 0.86 * prevHR;
    prevHR = nR;
    let env = introSec > 0 ? Math.pow(u, 2.2) : 0;
    if (introSec > 0 && t > introSec) env *= Math.exp(-(t - introSec) * 24);
    const [gainL, gainR] = panGains(-0.35 + 0.7 * u);
    const amp = env * 0.065;
    left[i] += (bandL * 0.8 + hpL * 0.12) * amp * gainL;
    right[i] += (bandR * 0.8 + hpR * 0.12) * amp * gainR;
  }

  // Soft downbeat hit right at introSec (marks the rhythmic drop).
  if (introSec > 0 && introSec < totalSamples / sampleRate - 0.05) {
    const subDur = 0.5;
    const subStart = Math.floor(introSec * sampleRate);
    const subEnd = Math.min(totalSamples, Math.ceil((introSec + subDur) * sampleRate));
    let phase = 0;
    for (let i = subStart; i < subEnd; i++) {
      const t = i / sampleRate - introSec;
      const freq = 52 + 26 * Math.exp(-t * 20);
      phase += (2 * Math.PI * freq) / sampleRate;
      const sample = Math.sin(phase) * Math.exp(-t * 8.5) * 0.12;
      left[i] += sample;
      right[i] += sample;
    }

    const splashDur = 0.7;
    const sStart = Math.floor(introSec * sampleRate);
    const sEnd = Math.min(totalSamples, Math.ceil((introSec + splashDur) * sampleRate));
    const sf = 2 * Math.sin((Math.PI * 2800) / sampleRate);
    const sq = 0.7;
    let sLowL = 0;
    let sBandL = 0;
    let sLowR = 0;
    let sBandR = 0;
    for (let i = sStart; i < sEnd; i++) {
      const t = i / sampleRate - introSec;
      const rawL = splashL() * 2 - 1;
      const rawR = splashR() * 2 - 1;
      sLowL += sf * sBandL;
      const sHighL = rawL - sLowL - sq * sBandL;
      sBandL += sf * sHighL;
      sLowR += sf * sBandR;
      const sHighR = rawR - sLowR - sq * sBandR;
      sBandR += sf * sHighR;
      const env = Math.exp(-t * 7.5) * 0.055;
      const [gL, gR] = panGains(-0.25 + 0.5 * clamp(t / splashDur, 0, 1));
      left[i] += (sBandL * 0.85 + sHighL * 0.06) * env * gL;
      right[i] += (sBandR * 0.85 + sHighR * 0.06) * env * gR;
    }
  }
}

/** Gentle soft limiter: transparent below the knee, tanh-compresses toward the ceiling. */
function softClip(x, knee, ceiling) {
  const ax = Math.abs(x);
  if (ax <= knee) return x;
  const shaped = knee + (ceiling - knee) * Math.tanh((ax - knee) / (ceiling - knee));
  return x < 0 ? -shaped : shaped;
}

const TARGET_RMS_DBFS = -17.0;
const SOFT_LIMIT_KNEE = 0.58;
const SOFT_LIMIT_CEILING = 0.8; // sample peak never exceeds ~-1.94 dBFS

/**
 * Mastering: DC removal, 0.4s cosine fade-in, cosine fade-out to exact 0 in
 * the final ~1.8s, iterative RMS normalization to ~-16..-18 dBFS with a
 * gentle soft limiter keeping peaks below -1.5 dBFS.
 */
function finalizeAndWriteWav({ left, right, totalSamples, durationSec, sampleRate, outputPath }) {
  // 1. Remove DC offset.
  let sumL = 0;
  let sumR = 0;
  for (let i = 0; i < totalSamples; i++) {
    sumL += left[i];
    sumR += right[i];
  }
  const dcL = sumL / totalSamples;
  const dcR = sumR / totalSamples;

  // 2. Global fade-in (0.4s) and cosine fade-out to exact 0 (final ~1.8s).
  const fadeInSamples = Math.min(totalSamples, Math.max(1, Math.round(0.4 * sampleRate)));
  const fadeOutSec = Math.min(1.8, durationSec * 0.35);
  const fadeOutSamples = Math.min(totalSamples, Math.max(1, Math.round(fadeOutSec * sampleRate)));
  for (let i = 0; i < totalSamples; i++) {
    let env = 1.0;
    if (i < fadeInSamples) {
      const x = i / fadeInSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }
    const dist = totalSamples - 1 - i;
    if (dist < fadeOutSamples) {
      const x = dist / fadeOutSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }
    left[i] = (left[i] - dcL) * env;
    right[i] = (right[i] - dcR) * env;
  }

  // 3. Iterative gain to hit the pre-encode RMS target after soft limiting.
  const targetRms = Math.pow(10, TARGET_RMS_DBFS / 20);
  let sumSq = 0;
  for (let i = 0; i < totalSamples; i++) {
    sumSq += 0.5 * (left[i] * left[i] + right[i] * right[i]);
  }
  const initialRms = Math.sqrt(sumSq / totalSamples);
  let gain = initialRms > 1e-9 ? targetRms / initialRms : 1.0;
  for (let iter = 0; iter < 8; iter++) {
    let ss = 0;
    for (let i = 0; i < totalSamples; i++) {
      const l = softClip(left[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING);
      const r = softClip(right[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING);
      ss += 0.5 * (l * l + r * r);
    }
    const measured = Math.sqrt(ss / totalSamples);
    if (measured <= 1e-9) break;
    const errDb = 20 * Math.log10(measured / targetRms);
    if (Math.abs(errDb) < 0.02) break;
    gain *= targetRms / measured;
  }

  // 4. Measure final stats (post soft-limit, pre-quantization).
  let finalSq = 0;
  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const l = softClip(left[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING);
    const r = softClip(right[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING);
    finalSq += 0.5 * (l * l + r * r);
    const absMax = Math.max(Math.abs(l), Math.abs(r));
    if (absMax > peak) peak = absMax;
  }
  const finalRms = Math.sqrt(finalSq / totalSamples);
  writeStereoWav(outputPath, left, right, sampleRate, gain);
  return {
    rmsDbfs: finalRms > 1e-9 ? 20 * Math.log10(finalRms) : -Infinity,
    peakDbfs: peak > 1e-9 ? 20 * Math.log10(peak) : -Infinity,
  };
}

/** Write stereo float buffers (already at final gain) as a 16-bit PCM WAV file. */
function writeStereoWav(outputPath, left, right, sampleRate, gain) {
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
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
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
    const l = clamp(softClip(left[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING), -1, 1);
    const r = clamp(softClip(right[i] * gain, SOFT_LIMIT_KNEE, SOFT_LIMIT_CEILING), -1, 1);
    buf.writeInt16LE(Math.round(l * 32767), offset);
    buf.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buf);
}

/**
 * Generate the tech-forward promo soundtrack as a stereo 16-bit PCM WAV.
 *
 * @param {object} options
 * @param {number} [options.durationSec=85.5] - Exact track length in seconds.
 * @param {number} [options.introSec] - Rhythmic drop timestamp (default ~3.5s, scaled for short clips).
 * @param {number} [options.outroStartSec] - Outro start (drums/arp stop); defaults to durationSec - ~3.5s.
 * @param {object|null} [options.musicDirection] - Storyboard `music` block; `tempoBpm` drives tempo.
 * @param {string} options.outputPath - Destination WAV file path.
 * @param {number} [options.sampleRate=44100] - Sample rate in Hz.
 * @returns {object} Resolved output path plus synthesis stats (samples, RMS/peak dBFS, tempo, timeline).
 */
export function generatePromoMusic({
  durationSec = 85.5,
  introSec,
  outroStartSec,
  musicDirection = null,
  outputPath,
  sampleRate = DEFAULT_SAMPLE_RATE,
} = {}) {
  if (!outputPath) {
    throw new Error("outputPath is required");
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Invalid durationSec: ${durationSec}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  const rawTempo =
    musicDirection && Number.isFinite(musicDirection.tempoBpm) ? musicDirection.tempoBpm : undefined;
  const tempoBpm =
    rawTempo !== undefined && rawTempo > 0 ? clamp(rawTempo, 40, 220) : DEFAULT_TEMPO_BPM;

  const defaultSegment = Math.min(DEFAULT_INTRO_SEC, durationSec * 0.3);
  const intro = clamp(Number.isFinite(introSec) ? introSec : defaultSegment, 0, durationSec);
  const rawOutroStart = Number.isFinite(outroStartSec)
    ? outroStartSec
    : durationSec - Math.min(DEFAULT_OUTRO_SEC, durationSec * 0.3);
  const outroStart = clamp(rawOutroStart, intro, durationSec);

  const totalSamples = Math.round(durationSec * sampleRate);
  const timing = buildTimingContext({
    durationSec,
    introSec: intro,
    outroStartSec: outroStart,
    tempoBpm,
  });
  const ctx = { totalSamples, sampleRate, ...timing };

  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // Independent deterministic noise streams (order within each stream is fixed).
  const rngs = {
    clap: createRng(0x50524f4d),
    hat: createRng(0x48415431),
    snare: createRng(0x534e4152),
    riserL: createRng(0x5249534c),
    riserR: createRng(0x52495352),
    introL: createRng(0x494e5452),
    introR: createRng(0x494e5453),
    splashL: createRng(0x53504c4c),
    splashR: createRng(0x53504c52),
  };

  // Layer stack: rhythm backbone -> percussion -> bass -> harmony -> hook -> intro FX.
  addArpeggio(left, right, ctx);
  addDrums(left, right, ctx, {
    clap: rngs.clap,
    hat: rngs.hat,
    snare: rngs.snare,
    riserL: rngs.riserL,
    riserR: rngs.riserR,
  });
  addBass(left, right, ctx);
  addPad(left, right, ctx);
  addEpiano(left, right, ctx);
  addHook(left, right, ctx);
  addIntroFx(left, right, ctx, {
    riserL: rngs.introL,
    riserR: rngs.introR,
    splashL: rngs.splashL,
    splashR: rngs.splashR,
  });

  const resolved = path.resolve(outputPath);
  const stats = finalizeAndWriteWav({
    left,
    right,
    totalSamples,
    durationSec,
    sampleRate,
    outputPath: resolved,
  });

  return {
    outputPath: resolved,
    sampleRate,
    sampleCount: totalSamples,
    durationSeconds: totalSamples / sampleRate,
    tempoBpm,
    introSec: intro,
    outroStartSec: outroStart,
    ...stats,
  };
}

function parseCliArgs(argv) {
  const opts = {
    durationSec: 85.5,
    introSec: DEFAULT_INTRO_SEC,
    outroStartSec: undefined,
    tempoBpm: DEFAULT_TEMPO_BPM,
    outputPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "--duration":
        opts.durationSec = Number(nextVal());
        break;
      case "--intro":
        opts.introSec = Number(nextVal());
        break;
      case "--outro-start":
        opts.outroStartSec = Number(nextVal());
        break;
      case "--tempo":
        opts.tempoBpm = Number(nextVal());
        break;
      case "--out":
        opts.outputPath = nextVal();
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        "Usage: node scripts/promo-video/generate-promo-music.mjs --duration <sec> --intro <sec> --outro-start <sec> --tempo <bpm> --out <file.wav>",
      );
    } else {
      const result = generatePromoMusic({
        durationSec: opts.durationSec,
        introSec: opts.introSec,
        outroStartSec: opts.outroStartSec,
        musicDirection: { tempoBpm: opts.tempoBpm },
        outputPath: opts.outputPath,
      });
      console.log(`PROMO_MUSIC_WRITTEN ${result.outputPath}`);
      console.log(
        `PROMO_MUSIC_STATS duration=${result.durationSeconds.toFixed(3)}s tempo=${result.tempoBpm}bpm rms=${result.rmsDbfs.toFixed(2)}dBFS peak=${result.peakDbfs.toFixed(2)}dBFS`,
      );
    }
  } catch (err) {
    console.error(`promo-music error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
