export const VOICE_TARGET_SAMPLE_RATE = 16_000;
export const VOICE_STREAM_FRAME_MS = 200;
export const VOICE_STREAM_FRAME_SAMPLES =
  (VOICE_TARGET_SAMPLE_RATE * VOICE_STREAM_FRAME_MS) / 1000; // 3,200 samples = 6,400 bytes PCM16
export const VOICE_MAX_DURATION_MS = 5 * 60 * 1000;
export const PREFERRED_MICROPHONE_STORAGE_KEY = "helix_voice_mic_device_id";
export const VOICE_MICROPHONE_CHANGED_EVENT = "helix:voice-microphone-changed";

export function hasBrowserMicrophoneSupport(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices) &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

export type MicrophonePermissionState =
  | "granted"
  | "denied"
  | "prompt"
  | "unknown";

export interface MicrophoneDevice {
  deviceId: string;
  label: string;
  isDefault: boolean;
}

export function getPreferredMicrophoneId(): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem(PREFERRED_MICROPHONE_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setPreferredMicrophoneId(deviceId: string): void {
  if (typeof window === "undefined") return;
  const normalized = deviceId.trim();
  try {
    if (!normalized || normalized === "default") {
      localStorage.removeItem(PREFERRED_MICROPHONE_STORAGE_KEY);
    } else {
      localStorage.setItem(PREFERRED_MICROPHONE_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(
    new CustomEvent(VOICE_MICROPHONE_CHANGED_EVENT, {
      detail: { deviceId: normalized === "default" ? "" : normalized },
    }),
  );
}

export async function getMicrophonePermissionState(): Promise<MicrophonePermissionState> {
  if (
    typeof navigator === "undefined" ||
    !navigator.permissions ||
    typeof navigator.permissions.query !== "function"
  ) {
    return "unknown";
  }
  try {
    const status = await navigator.permissions.query({
      name: "microphone" as PermissionName,
    });
    if (
      status.state === "granted" ||
      status.state === "denied" ||
      status.state === "prompt"
    ) {
      return status.state;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function listMicrophoneDevices(): Promise<MicrophoneDevice[]> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== "function"
  ) {
    return [];
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = all.filter((d) => d.kind === "audioinput");
    const seen = new Set<string>();
    const result: MicrophoneDevice[] = [];
    let unnamedCounter = 0;

    for (const dev of audioInputs) {
      const id = dev.deviceId || "";
      if (!id || id === "default" || id === "communications" || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const rawLabel = (dev.label || "").trim();
      const label = rawLabel || `Microphone ${++unnamedCounter}`;
      result.push({
        deviceId: id,
        label,
        isDefault: false,
      });
    }
    return result;
  } catch {
    return [];
  }
}

export async function requestMicrophoneAccess(
  deviceId?: string,
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    throw new Error(
      "Microphone access requires HTTPS or localhost (or the desktop app).",
    );
  }
  const trimmedId = (deviceId ?? "").trim();
  const audioConstraint: MediaTrackConstraints | boolean =
    trimmedId && trimmedId !== "default"
      ? { deviceId: { ideal: trimmedId } }
      : true;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: audioConstraint,
  });
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

export interface VoiceStreamChunk {
  pcm16: Int16Array;
  base64: string;
  sampleRate: number;
  durationMs: number;
}

export interface VoiceRecorderCallbacks {
  onLevel?: (level: number) => void;
  onDurationMs?: (durationMs: number) => void;
  onMaxDurationReached?: () => void;
  onChunk?: (chunk: VoiceStreamChunk) => void;
}

export interface RecordedVoiceAudio {
  pcm16: Int16Array;
  base64: string;
  sampleRate: number;
  durationMs: number;
}

/**
 * Linearly resample a mono Float32 buffer from `inputSampleRate` to `targetSampleRate`
 * and quantize to signed 16-bit PCM.
 */
export function resampleTo16kPcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = VOICE_TARGET_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0 || inputSampleRate <= 0) {
    return new Int16Array(0);
  }
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);

  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const low = Math.floor(srcIndex);
    const high = Math.min(low + 1, input.length - 1);
    const frac = srcIndex - low;
    const sample = input[low] * (1 - frac) + input[high] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  // Apply gentle perceptual gain so normal speech fills 0.2..0.95 cleanly
  return Math.max(0, Math.min(1, Math.pow(rms * 3.8, 0.72)));
}

export function concatInt16Arrays(chunks: Int16Array[]): Int16Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const merged = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export function encodePcm16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(
    samples.buffer,
    samples.byteOffset,
    samples.byteLength,
  );
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const WORKLET_PROCESSOR_SOURCE = `
class HelixVoiceCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}
registerProcessor("helix-voice-capture", HelixVoiceCaptureProcessor);
`;

export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private workletUrl: string | null = null;
  private chunks: Int16Array[] = [];
  private streamBuffer: Int16Array[] = [];
  private streamBufferedSamples = 0;
  private startedAt = 0;
  private durationTimer: number | null = null;
  private callbacks: VoiceRecorderCallbacks = {};
  private stopped = false;

  async start(
    callbacks: VoiceRecorderCallbacks = {},
    options: { deviceId?: string } = {},
  ): Promise<void> {
    this.callbacks = callbacks;
    this.chunks = [];
    this.streamBuffer = [];
    this.streamBufferedSamples = 0;
    this.stopped = false;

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
    const requestedDeviceId = (
      options.deviceId ?? getPreferredMicrophoneId()
    ).trim();

    let stream: MediaStream;
    try {
      if (requestedDeviceId && requestedDeviceId !== "default") {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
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
            // Selected mic was unplugged/unavailable — fall back to system default
            stream = await navigator.mediaDevices.getUserMedia({
              audio: baseAudioConstraints,
            });
          } else {
            throw exactErr;
          }
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: baseAudioConstraints,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/denied|notallowed|permission/i.test(msg)) {
        throw new Error(
          "Microphone permission was denied. Open Settings → Voice to allow or reset microphone access.",
        );
      }
      if (/notfound|no audio|device/i.test(msg)) {
        throw new Error("No microphone was found on this device.");
      }
      throw new Error(`Could not access microphone: ${msg}`);
    }

    this.stream = stream;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const ctx = new AudioCtx();
    this.audioContext = ctx;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    this.sinkGain = silentGain;
    silentGain.connect(ctx.destination);

    const handleFrame = (frame: Float32Array) => {
      if (this.stopped) return;
      const pcm = resampleTo16kPcm16(frame, ctx.sampleRate, VOICE_TARGET_SAMPLE_RATE);
      if (pcm.length > 0) {
        this.chunks.push(pcm);
        if (this.callbacks.onChunk) {
          this.streamBuffer.push(pcm);
          this.streamBufferedSamples += pcm.length;
          this.drainStreamFrames(false);
        }
      }
      this.callbacks.onLevel?.(computeRmsLevel(frame));
    };

    let attachedWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        const blob = new Blob([WORKLET_PROCESSOR_SOURCE], {
          type: "application/javascript",
        });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        await ctx.audioWorklet.addModule(url);
        const worklet = new AudioWorkletNode(ctx, "helix-voice-capture");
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
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        handleFrame(new Float32Array(channel));
      };
      source.connect(processor);
      processor.connect(silentGain);
      this.scriptNode = processor;
    }

    this.startedAt = Date.now();
    this.durationTimer = window.setInterval(() => {
      if (this.stopped) return;
      const elapsed = Date.now() - this.startedAt;
      this.callbacks.onDurationMs?.(elapsed);
      if (elapsed >= VOICE_MAX_DURATION_MS) {
        this.callbacks.onMaxDurationReached?.();
      }
    }, 100);
  }

  stop(): RecordedVoiceAudio {
    this.stopped = true;
    const durationMs = this.startedAt > 0 ? Date.now() - this.startedAt : 0;
    this.cleanup();
    if (this.callbacks.onChunk && this.streamBufferedSamples > 0) {
      this.drainStreamFrames(true);
    }
    this.streamBuffer = [];
    this.streamBufferedSamples = 0;
    const pcm16 = concatInt16Arrays(this.chunks);
    this.chunks = [];
    return {
      pcm16,
      base64: encodePcm16ToBase64(pcm16),
      sampleRate: VOICE_TARGET_SAMPLE_RATE,
      durationMs,
    };
  }

  cancel(): void {
    this.stopped = true;
    this.chunks = [];
    this.streamBuffer = [];
    this.streamBufferedSamples = 0;
    this.cleanup();
  }

  private drainStreamFrames(flushPartial: boolean): void {
    const onChunk = this.callbacks.onChunk;
    if (!onChunk || this.streamBufferedSamples === 0) return;

    if (!flushPartial && this.streamBufferedSamples < VOICE_STREAM_FRAME_SAMPLES) {
      return;
    }

    const merged = concatInt16Arrays(this.streamBuffer);
    let offset = 0;

    while (merged.length - offset >= VOICE_STREAM_FRAME_SAMPLES) {
      const frame = merged.slice(offset, offset + VOICE_STREAM_FRAME_SAMPLES);
      offset += VOICE_STREAM_FRAME_SAMPLES;
      onChunk({
        pcm16: frame,
        base64: encodePcm16ToBase64(frame),
        sampleRate: VOICE_TARGET_SAMPLE_RATE,
        durationMs: VOICE_STREAM_FRAME_MS,
      });
    }

    const remaining = merged.length - offset;
    if (remaining > 0) {
      const tail = merged.slice(offset);
      if (flushPartial) {
        onChunk({
          pcm16: tail,
          base64: encodePcm16ToBase64(tail),
          sampleRate: VOICE_TARGET_SAMPLE_RATE,
          durationMs: Math.round((tail.length / VOICE_TARGET_SAMPLE_RATE) * 1000),
        });
        this.streamBuffer = [];
        this.streamBufferedSamples = 0;
      } else {
        this.streamBuffer = [tail];
        this.streamBufferedSamples = tail.length;
      }
    } else {
      this.streamBuffer = [];
      this.streamBufferedSamples = 0;
    }
  }

  private cleanup(): void {
    if (this.durationTimer !== null) {
      window.clearInterval(this.durationTimer);
      this.durationTimer = null;
    }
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
