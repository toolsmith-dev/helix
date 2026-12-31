import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generatePromoMusic, promoMusicProgression } from "./generate-promo-music.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-music-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function parseWav(filePath) {
  const buf = fs.readFileSync(filePath);
  expect(buf.toString("ascii", 0, 4)).toBe("RIFF");
  expect(buf.toString("ascii", 8, 12)).toBe("WAVE");
  expect(buf.toString("ascii", 12, 16)).toBe("fmt ");
  const fmtChunkSize = buf.readUInt32LE(16);
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28);
  const blockAlign = buf.readUInt16LE(32);
  const bitsPerSample = buf.readUInt16LE(34);
  expect(buf.toString("ascii", 36, 40)).toBe("data");
  const dataSize = buf.readUInt32LE(40);
  expect(fmtChunkSize).toBe(16);
  expect(byteRate).toBe((sampleRate * channels * bitsPerSample) / 8);
  expect(blockAlign).toBe((channels * bitsPerSample) / 8);
  expect(buf.length).toBe(44 + dataSize);
  expect(buf.readUInt32LE(4)).toBe(36 + dataSize);

  const sampleCount = dataSize / blockAlign;
  const left = new Float32Array(sampleCount);
  const right = new Float32Array(sampleCount);
  let peak = 0;
  let clipped = 0;
  for (let i = 0; i < sampleCount; i++) {
    const l = buf.readInt16LE(44 + i * 4);
    const r = buf.readInt16LE(44 + i * 4 + 2);
    left[i] = l / 32768;
    right[i] = r / 32768;
    const absMax = Math.max(Math.abs(l), Math.abs(r));
    if (absMax > peak) peak = absMax;
    if (absMax >= 32767) clipped += 1;
  }
  return {
    buf,
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    dataSize,
    sampleCount,
    left,
    right,
    peak,
    clipped,
  };
}

function rmsDbfs(left, right, sampleRate, startSec, endSec) {
  const start = Math.max(0, Math.floor(startSec * sampleRate));
  const end = Math.min(left.length, Math.floor(endSec * sampleRate));
  if (end <= start) return -Infinity;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    sumSq += 0.5 * (left[i] * left[i] + right[i] * right[i]);
  }
  return 20 * Math.log10(Math.sqrt(sumSq / (end - start)) + 1e-12);
}

describe("generatePromoMusic", () => {
  it("writes a valid stereo 16-bit 44.1 kHz WAV with exact requested duration", () => {
    const dir = makeTempDir();
    const out = path.join(dir, "promo-6s.wav");
    const durationSec = 6;
    const result = generatePromoMusic({
      durationSec,
      musicDirection: { tempoBpm: 118 },
      outputPath: out,
    });
    expect(result.outputPath).toBe(path.resolve(out));
    expect(result.sampleRate).toBe(44100);
    expect(result.tempoBpm).toBe(118);

    const wav = parseWav(out);
    expect(wav.audioFormat).toBe(1);
    expect(wav.channels).toBe(2);
    expect(wav.sampleRate).toBe(44100);
    expect(wav.bitsPerSample).toBe(16);
    expect(wav.sampleCount).toBe(Math.round(durationSec * 44100));
    expect(wav.dataSize).toBe(Math.round(durationSec * 44100) * 4);
  });

  it("produces a stereo, non-silent mix with sane RMS and no clipping", () => {
    const dir = makeTempDir();
    const out = path.join(dir, "promo-20s.wav");
    generatePromoMusic({
      durationSec: 20,
      introSec: 3.5,
      outroStartSec: 16.5,
      musicDirection: { tempoBpm: 118 },
      outputPath: out,
    });
    const wav = parseWav(out);

    // Both channels carry energy and are not identical mono copies.
    let diffSq = 0;
    let leftSq = 0;
    let rightSq = 0;
    for (let i = 0; i < wav.sampleCount; i++) {
      leftSq += wav.left[i] * wav.left[i];
      rightSq += wav.right[i] * wav.right[i];
      const d = wav.left[i] - wav.right[i];
      diffSq += d * d;
    }
    expect(leftSq).toBeGreaterThan(1);
    expect(rightSq).toBeGreaterThan(1);
    expect(diffSq / wav.sampleCount).toBeGreaterThan(1e-5);

    // Overall RMS target ~ -16 to -18 dBFS pre-encode; peak safely below -1 dBFS.
    const overallRms = rmsDbfs(wav.left, wav.right, wav.sampleRate, 0, 20);
    expect(overallRms).toBeGreaterThan(-18.5);
    expect(overallRms).toBeLessThan(-15.5);
    expect(wav.peak / 32768).toBeLessThanOrEqual(Math.pow(10, -1 / 20));
    expect(wav.clipped).toBe(0);

    // Groove body is clearly louder than the fading outro tail.
    const bodyRms = rmsDbfs(wav.left, wav.right, wav.sampleRate, 6, 12);
    const outroTailRms = rmsDbfs(wav.left, wav.right, wav.sampleRate, 18.5, 20);
    expect(bodyRms).toBeGreaterThan(-19);
    expect(outroTailRms).toBeLessThan(-22);
    expect(bodyRms - outroTailRms).toBeGreaterThan(5);
  });

  it("fades in cleanly and fades out to silence at the exact end", () => {
    const dir = makeTempDir();
    const out = path.join(dir, "promo-fade.wav");
    generatePromoMusic({
      durationSec: 12,
      introSec: 2,
      outroStartSec: 10,
      outputPath: out,
    });
    const wav = parseWav(out);
    const last = wav.sampleCount - 1;
    // First and last samples sit at exact zero.
    expect(wav.buf.readInt16LE(44)).toBe(0);
    expect(wav.buf.readInt16LE(46)).toBe(0);
    expect(wav.buf.readInt16LE(44 + last * 4)).toBe(0);
    expect(wav.buf.readInt16LE(44 + last * 4 + 2)).toBe(0);
    // Final 100ms is effectively silent, while the body is audible.
    const tailRms = rmsDbfs(wav.left, wav.right, wav.sampleRate, 11.9, 12);
    expect(tailRms).toBeLessThan(-40);
    const bodyRms = rmsDbfs(wav.left, wav.right, wav.sampleRate, 2.5, 8.5);
    expect(bodyRms).toBeGreaterThan(-22);
    // Fade-in: the very start is quieter than the intro peak just before the drop.
    const firstChunk = rmsDbfs(wav.left, wav.right, wav.sampleRate, 0, 0.15);
    const introPeak = rmsDbfs(wav.left, wav.right, wav.sampleRate, 1.3, 1.95);
    expect(introPeak - firstChunk).toBeGreaterThan(3);
  });

  it("is deterministic: identical calls produce byte-identical WAV files", () => {
    const dir = makeTempDir();
    const outA = path.join(dir, "a.wav");
    const outB = path.join(dir, "b.wav");
    const args = {
      durationSec: 8,
      introSec: 1.5,
      outroStartSec: 6.5,
      musicDirection: { tempoBpm: 118, mood: "crisp" },
    };
    generatePromoMusic({ ...args, outputPath: outA });
    generatePromoMusic({ ...args, outputPath: outB });
    const a = fs.readFileSync(outA);
    const b = fs.readFileSync(outB);
    expect(a.length).toBe(b.length);
    expect(Buffer.compare(a, b)).toBe(0);
  });

  it("respects musicDirection.tempoBpm (different tempo changes the rendered bytes)", () => {
    const dir = makeTempDir();
    const base = { durationSec: 8, introSec: 1.5, outroStartSec: 6.5 };
    const outA = path.join(dir, "tempo-118.wav");
    const outB = path.join(dir, "tempo-132.wav");
    const a = generatePromoMusic({
      ...base,
      musicDirection: { tempoBpm: 118 },
      outputPath: outA,
    });
    const b = generatePromoMusic({
      ...base,
      musicDirection: { tempoBpm: 132 },
      outputPath: outB,
    });
    expect(a.tempoBpm).toBe(118);
    expect(b.tempoBpm).toBe(132);
    const wavA = parseWav(outA);
    const wavB = parseWav(outB);
    expect(wavA.sampleCount).toBe(wavB.sampleCount);
    expect(Buffer.compare(wavA.buf, wavB.buf)).not.toBe(0);
    // Default tempo when no direction is supplied.
    const outDefault = path.join(dir, "tempo-default.wav");
    const def = generatePromoMusic({ ...base, outputPath: outDefault });
    expect(def.tempoBpm).toBe(118);
    expect(Buffer.compare(wavA.buf, fs.readFileSync(outDefault))).toBe(0);
  });

  it("exports the major-family progression and validates required inputs", () => {
    expect(promoMusicProgression.length).toBe(8);
    expect(promoMusicProgression[0].name).toBe("Cmaj9");
    for (const chord of promoMusicProgression) {
      expect(chord.pad.length).toBeGreaterThanOrEqual(4);
      expect(chord.epiano.length).toBeGreaterThanOrEqual(4);
      expect(chord.arp.length).toBeGreaterThanOrEqual(6);
    }
    const dir = makeTempDir();
    expect(() => generatePromoMusic({ durationSec: 5 })).toThrow(/outputPath is required/);
    expect(() =>
      generatePromoMusic({ durationSec: 0, outputPath: path.join(dir, "x.wav") }),
    ).toThrow(/Invalid durationSec/);
    expect(() =>
      generatePromoMusic({
        durationSec: 5,
        sampleRate: 4000,
        outputPath: path.join(dir, "x.wav"),
      }),
    ).toThrow(/Invalid sampleRate/);
  });
});
