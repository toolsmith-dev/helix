#!/usr/bin/env node
/**
 * Royalty-free warm ambient synth / electric-piano backing track generator.
 *
 * Synthesizes a smooth stereo 16-bit PCM WAV featuring:
 *  - Lush major-7th / add9 chord pad progression with subtle stereo detune
 *  - Soft Rhodes-like electric piano arpeggio voicings
 *  - Warm sub-bass root layer
 *  - Gentle low-pass warmth filter + airy stereo delay reverb
 *  - Smooth fade-in and fade-out
 *
 * Usage:
 *   node scripts/demo-video/generate-ambient-music.mjs --duration 38 --out ambient.wav
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_SAMPLE_RATE = 44100;

/** Convert MIDI note number to frequency in Hz. */
function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Warm, uplifting lo-fi / ambient major-7th progression (4 seconds per chord):
 *   Fmaj7 -> G6 -> Em7 -> Am9 -> Dm9 -> G13 -> Cmaj9 -> Cmaj9
 */
const PROGRESSION = [
  { root: 41, pad: [53, 57, 60, 64, 67], arp: [64, 67, 72, 69] }, // Fmaj9
  { root: 43, pad: [55, 59, 62, 64, 69], arp: [67, 71, 74, 69] }, // G6/9
  { root: 40, pad: [52, 55, 59, 62, 67], arp: [67, 71, 74, 71] }, // Em7
  { root: 45, pad: [57, 60, 64, 67, 71], arp: [69, 72, 76, 71] }, // Am9
  { root: 38, pad: [50, 53, 57, 60, 64], arp: [65, 69, 72, 69] }, // Dm9
  { root: 43, pad: [55, 59, 62, 65, 69], arp: [67, 71, 74, 72] }, // G9sus
  { root: 36, pad: [48, 52, 55, 59, 62], arp: [64, 67, 71, 74] }, // Cmaj9
  { root: 36, pad: [48, 52, 55, 59, 64], arp: [67, 71, 72, 76] }, // Cmaj7
];

/**
 * Smooth cosine-eased envelope for pad voices.
 */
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

/**
 * Soft electric-piano / Rhodes pluck envelope.
 */
function epianoEnvelope(t) {
  if (t < 0) return 0;
  const attack = 0.025;
  const envAttack = t < attack ? t / attack : 1.0;
  return envAttack * Math.exp(-t * 1.15);
}

/**
 * Simple one-pole low-pass filter to keep timbre silky and warm.
 */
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
 * Subtle stereo feedback delay network for spacious ambient tail.
 */
function applyAmbientReverb(left, right, sampleRate) {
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
        // Cross-feed slightly for lush stereo image
        wetL += (left[i - tap.delay] * 0.75 + right[i - tap.delay] * 0.25) * tap.gain;
      }
    }
    for (const tap of tapsR) {
      if (i >= tap.delay) {
        wetR += (right[i - tap.delay] * 0.75 + left[i - tap.delay] * 0.25) * tap.gain;
      }
    }
    outL[i] = left[i] * 0.82 + wetL * 0.55;
    outR[i] = right[i] * 0.82 + wetR * 0.55;
  }

  return { left: outL, right: outR };
}

/**
 * Write stereo Float32 arrays (-1..1) as a 16-bit PCM WAV file.
 */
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
 * Generate a warm ambient stereo WAV file of the requested duration.
 *
 * @param {object} options
 * @param {number} [options.durationSec=38] - Track length in seconds.
 * @param {string} options.outputPath - Destination WAV file path.
 * @param {number} [options.sampleRate=44100] - Sample rate in Hz.
 * @returns {string} Resolved output path.
 */
export function generateAmbientMusic({
  durationSec = 38,
  outputPath,
  sampleRate = DEFAULT_SAMPLE_RATE,
}) {
  if (!outputPath) {
    throw new Error("outputPath is required");
  }
  const totalSamples = Math.ceil(durationSec * sampleRate);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  const chordDur = 4.5; // seconds per chord
  const chordOverlap = 0.9; // gentle crossfade overlap between chords
  const numChords = Math.ceil(durationSec / chordDur) + 1;

  for (let c = 0; c < numChords; c++) {
    const chord = PROGRESSION[c % PROGRESSION.length];
    const startSec = c * chordDur;
    const voiceDur = chordDur + chordOverlap;
    const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
    const endIdx = Math.min(totalSamples, Math.ceil((startSec + voiceDur) * sampleRate));

    // 1. Warm sub-bass root
    const bassFreq = midiToFreq(chord.root);
    for (let i = startIdx; i < endIdx; i++) {
      const t = i / sampleRate - startSec;
      const env = padEnvelope(t, voiceDur) * 0.16;
      const sample =
        Math.sin(2 * Math.PI * bassFreq * t) +
        0.15 * Math.sin(2 * Math.PI * bassFreq * 2 * t);
      left[i] += sample * env;
      right[i] += sample * env;
    }

    // 2. Lush detuned stereo pad chord
    const padGain = 0.085;
    for (let nIdx = 0; nIdx < chord.pad.length; nIdx++) {
      const freq = midiToFreq(chord.pad[nIdx]);
      const detuneHz = 0.35 + (nIdx % 3) * 0.12;
      const pan = -0.35 + (nIdx / Math.max(1, chord.pad.length - 1)) * 0.7;
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);
      const phaseOffset = nIdx * 1.13;

      for (let i = startIdx; i < endIdx; i++) {
        const t = i / sampleRate - startSec;
        const env = padEnvelope(t, voiceDur) * padGain;
        const slowLfo = 0.92 + 0.08 * Math.sin(2 * Math.PI * 0.18 * (i / sampleRate) + phaseOffset);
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
    const arpSpacing = 0.95;
    for (let aIdx = 0; aIdx < chord.arp.length; aIdx++) {
      const noteStart = startSec + 0.25 + aIdx * arpSpacing;
      if (noteStart >= durationSec) break;
      const noteDur = 3.2;
      const nStartIdx = Math.max(0, Math.floor(noteStart * sampleRate));
      const nEndIdx = Math.min(totalSamples, Math.ceil((noteStart + noteDur) * sampleRate));
      const freq = midiToFreq(chord.arp[aIdx]);
      const pan = aIdx % 2 === 0 ? -0.32 : 0.32;
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);

      for (let i = nStartIdx; i < nEndIdx; i++) {
        const t = i / sampleRate - noteStart;
        const env = epianoEnvelope(t) * 0.075;
        // Classic gentle tine + warm fundamental
        const tineEnv = Math.exp(-t * 9.0);
        const sample =
          Math.sin(2 * Math.PI * freq * t) +
          0.22 * Math.sin(2 * Math.PI * freq * 2 * t) * Math.exp(-t * 2.5) +
          0.08 * Math.sin(2 * Math.PI * freq * 4 * t) * tineEnv;
        left[i] += sample * env * gainL;
        right[i] += sample * env * gainR;
      }
    }
  }

  // Apply gentle low-pass warmth
  applyLowPass(left, 1850, sampleRate);
  applyLowPass(right, 1850, sampleRate);

  // Add subtle spacious stereo reverb
  const wet = applyAmbientReverb(left, right, sampleRate);

  // Smooth fade-in (1.4s) & fade-out (2.4s) + gentle soft-clip & normalization
  const fadeInSamples = Math.min(totalSamples, Math.floor(1.4 * sampleRate));
  const fadeOutSamples = Math.min(totalSamples, Math.floor(2.4 * sampleRate));

  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    let env = 1.0;
    if (i < fadeInSamples) {
      const x = i / fadeInSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }
    if (i > totalSamples - fadeOutSamples) {
      const x = (totalSamples - i) / fadeOutSamples;
      env *= 0.5 - 0.5 * Math.cos(Math.PI * x);
    }
    wet.left[i] = Math.tanh(wet.left[i] * env);
    wet.right[i] = Math.tanh(wet.right[i] * env);
    const absMax = Math.max(Math.abs(wet.left[i]), Math.abs(wet.right[i]));
    if (absMax > peak) peak = absMax;
  }

  const targetPeak = 0.72; // ~ -2.8 dBFS headroom
  const norm = peak > 1e-6 ? targetPeak / peak : 1.0;
  for (let i = 0; i < totalSamples; i++) {
    wet.left[i] *= norm;
    wet.right[i] *= norm;
  }

  const resolved = path.resolve(outputPath);
  writeStereoWav(resolved, wet.left, wet.right, sampleRate);
  return resolved;
}

function parseCliArgs(argv) {
  let durationSec = 38;
  let outputPath = "ambient-music.wav";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--duration" || arg === "-d") && argv[i + 1]) {
      durationSec = Number(argv[++i]);
    } else if ((arg === "--out" || arg === "-o") && argv[i + 1]) {
      outputPath = argv[++i];
    }
  }
  return { durationSec, outputPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { durationSec, outputPath } = parseCliArgs(process.argv.slice(2));
  const written = generateAmbientMusic({ durationSec, outputPath });
  console.log(`Generated warm ambient backing track (${durationSec}s): ${written}`);
}
