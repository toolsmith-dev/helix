import {
  VOICE_TARGET_SAMPLE_RATE,
  computeRmsLevel,
  encodePcm16ToBase64,
  getPreferredMicrophoneId,
  resampleTo16kPcm16,
} from "../utils/voiceRecorder";

export const GEMINI_INPUT_SAMPLE_RATE = VOICE_TARGET_SAMPLE_RATE; // 16kHz
export const GEMINI_OUTPUT_SAMPLE_RATE = 24_000; // 24kHz

const LIVE_CAPTURE_WORKLET_SOURCE = `
class HelixLiveVoiceCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}
registerProcessor("helix-live-voice-capture", HelixLiveVoiceCaptureProcessor);
`;

export function decodeBase64ToPcm16(base64: string): Int16Array {
  if (!base64) return new Int16Array(0);
  const binary = atob(base64);
  const byteLen = binary.length;
  const alignedLen = byteLen - (byteLen % 2);
  const bytes = new Uint8Array(alignedLen);
  for (let i = 0; i < alignedLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, bytes.byteOffset, alignedLen / 2);
}

export function pcm16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i];
    out[i] = sample < 0 ? sample / 32768 : sample / 32767;
  }
  return out;
}

/**
 * Acquire a microphone MediaStream honoring the user's preferred microphone
 * from `src/utils/voiceRecorder.ts`, with automatic fallback if unplugged.
 */
export async function acquireMicrophoneStream(
  deviceId?: string,
): Promise<MediaStream> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    throw new Error(
      "Microphone access requires HTTPS or localhost (or the desktop app).",
    );
  }

  const baseAudioConstraints: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };

  const requestedDeviceId = (deviceId ?? getPreferredMicrophoneId()).trim();

  try {
    if (requestedDeviceId && requestedDeviceId !== "default") {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: {
            ...baseAudioConstraints,
            deviceId: { exact: requestedDeviceId },
          },
        });
      } catch (exactErr) {
        const exactName =
          exactErr instanceof Error ? exactErr.name : String(exactErr);
        const exactMsg =
          exactErr instanceof Error ? exactErr.message : String(exactErr);
        if (/overconstrained|notfound/i.test(`${exactName} ${exactMsg}`)) {
          return await navigator.mediaDevices.getUserMedia({
            audio: baseAudioConstraints,
          });
        }
        throw exactErr;
      }
    }
    return await navigator.mediaDevices.getUserMedia({
      audio: baseAudioConstraints,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/denied|notallowed|permission/i.test(msg)) {
      throw new Error(
        "Microphone permission was denied. Open Settings -> Voice to allow microphone access.",
      );
    }
    if (/notfound|no audio|device/i.test(msg)) {
      throw new Error("No microphone was found on this device.");
    }
    throw new Error(`Could not access microphone: ${msg}`);
  }
}

export interface PcmAudioStreamerCallbacks {
  onPcmChunk: (base64Pcm16: string, sampleRate: number) => void;
  onLevel?: (level: number) => void;
  onSpeechStart?: () => void;
  onSpeechEnd?: () => void;
}

export interface PcmAudioStreamerOptions {
  deviceId?: string;
  targetSampleRate?: number;
  speechThreshold?: number;
  speechHangoverMs?: number;
  resumeTimeoutMs?: number;
}

/**
 * Streams mono 16kHz PCM16 audio frames from the user's microphone using
 * AudioWorklet (with ScriptProcessorNode fallback).
 */
export class PcmAudioStreamer {
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private workletUrl: string | null = null;
  private stopped = true;
  private muted = false;
  private gatedClosed = false;
  private speaking = false;
  private lastAboveThresholdAt = 0;

  async start(
    callbacks: PcmAudioStreamerCallbacks,
    options: PcmAudioStreamerOptions = {},
  ): Promise<void> {
    this.stop();
    this.stopped = false;
    this.speaking = false;
    this.lastAboveThresholdAt = 0;

    const targetSampleRate = options.targetSampleRate ?? GEMINI_INPUT_SAMPLE_RATE;
    const speechThreshold = options.speechThreshold ?? 0.14;
    const speechHangoverMs = options.speechHangoverMs ?? 600;

    const stream = await acquireMicrophoneStream(options.deviceId);
    this.stream = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const ctx = new AudioCtx();
    this.audioContext = ctx;
    if (ctx.state === "suspended") {
      const resumeTimeoutMs = options.resumeTimeoutMs ?? 3000;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          ctx.resume(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(
                  "Audio context remained suspended. Click anywhere in the app and try starting Live Voice again.",
                ),
              );
            }, resumeTimeoutMs);
          }),
        ]);
      } catch (err) {
        this.stop();
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    this.sinkGain = silentGain;
    silentGain.connect(ctx.destination);

    let lastReportedLevel = -1;
    const reportLevel = (lvl: number) => {
      if (lvl === 0 && lastReportedLevel === 0) return;
      lastReportedLevel = lvl;
      callbacks.onLevel?.(lvl);
    };

    const handleFrame = (frame: Float32Array) => {
      if (this.stopped) return;
      if (this.muted || this.gatedClosed) {
        reportLevel(0);
        if (this.speaking) {
          this.speaking = false;
          callbacks.onSpeechEnd?.();
        }
        return;
      }

      const level = computeRmsLevel(frame);
      reportLevel(level);

      const now = Date.now();
      if (level >= speechThreshold) {
        this.lastAboveThresholdAt = now;
        if (!this.speaking) {
          this.speaking = true;
          callbacks.onSpeechStart?.();
        }
      } else if (this.speaking && now - this.lastAboveThresholdAt >= speechHangoverMs) {
        this.speaking = false;
        callbacks.onSpeechEnd?.();
      }

      const pcm = resampleTo16kPcm16(frame, ctx.sampleRate, targetSampleRate);
      if (pcm.length > 0) {
        callbacks.onPcmChunk(encodePcm16ToBase64(pcm), targetSampleRate);
      }
    };

    let attachedWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        const blob = new Blob([LIVE_CAPTURE_WORKLET_SOURCE], {
          type: "application/javascript",
        });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        await ctx.audioWorklet.addModule(url);
        const worklet = new AudioWorkletNode(ctx, "helix-live-voice-capture");
        worklet.port.onmessage = (event) => {
          if (event.data instanceof Float32Array) {
            handleFrame(event.data);
          }
        };
        source.connect(worklet);
        worklet.connect(silentGain);
        this.workletNode = worklet;
        attachedWorklet = true;
      } catch {
        // Fall through to ScriptProcessorNode fallback
      }
    }

    if (!attachedWorklet) {
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        handleFrame(new Float32Array(channel));
      };
      source.connect(processor);
      processor.connect(silentGain);
      this.scriptNode = processor;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  setGatedClosed(closed: boolean): void {
    this.gatedClosed = closed;
  }

  stop(): void {
    this.stopped = true;
    this.speaking = false;
    try {
      this.workletNode?.port.close();
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;
    try {
      this.scriptNode?.disconnect();
    } catch {
      // ignore
    }
    this.scriptNode = null;
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    this.sourceNode = null;
    try {
      this.sinkGain?.disconnect();
    } catch {
      // ignore
    }
    this.sinkGain = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }
}

export interface Pcm24kAudioPlayerCallbacks {
  onPlaybackStart?: () => void;
  onPlaybackEnd?: () => void;
}

/**
 * Low-latency 24kHz PCM16 WebAudio playback queue with instant barge-in `clear()`.
 */
export class Pcm24kAudioPlayer {
  private audioContext: AudioContext | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private isPlaying = false;
  private readonly sampleRate: number;
  private readonly callbacks: Pcm24kAudioPlayerCallbacks;

  constructor(
    callbacks: Pcm24kAudioPlayerCallbacks = {},
    sampleRate = GEMINI_OUTPUT_SAMPLE_RATE,
  ) {
    this.callbacks = callbacks;
    this.sampleRate = sampleRate;
  }

  private ensureContext(): AudioContext {
    if (!this.audioContext) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.audioContext = new AudioCtx({ sampleRate: this.sampleRate });
    }
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume().catch(() => {});
    }
    return this.audioContext;
  }

  enqueueBase64(base64Pcm16: string): void {
    const pcm = decodeBase64ToPcm16(base64Pcm16);
    if (pcm.length === 0) return;
    this.enqueuePcm16(pcm);
  }

  enqueuePcm16(pcm: Int16Array): void {
    if (pcm.length === 0) return;
    const ctx = this.ensureContext();
    const floatSamples = pcm16ToFloat32(pcm);
    const buffer = ctx.createBuffer(1, floatSamples.length, this.sampleRate);
    buffer.getChannelData(0).set(floatSamples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.01, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;

    this.activeSources.add(source);
    if (!this.isPlaying) {
      this.isPlaying = true;
      this.callbacks.onPlaybackStart?.();
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.isPlaying) {
        this.isPlaying = false;
        this.nextStartTime = 0;
        this.callbacks.onPlaybackEnd?.();
      }
    };

    source.start(startAt);
  }

  clear(): void {
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // ignore already stopped sources
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    if (this.isPlaying) {
      this.isPlaying = false;
      this.callbacks.onPlaybackEnd?.();
    }
  }

  dispose(): void {
    this.clear();
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }
}
