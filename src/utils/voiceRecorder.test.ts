import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeRmsLevel,
  concatInt16Arrays,
  encodePcm16ToBase64,
  getMicrophonePermissionState,
  getPreferredMicrophoneId,
  hasBrowserMicrophoneSupport,
  listMicrophoneDevices,
  resampleTo16kPcm16,
  setPreferredMicrophoneId,
  VOICE_MICROPHONE_CHANGED_EVENT,
  VOICE_STREAM_FRAME_SAMPLES,
  VoiceRecorder,
  type VoiceStreamChunk,
} from "./voiceRecorder";

describe("voiceRecorder helpers", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("resamples 48kHz audio down to 16kHz PCM16", () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i++) {
      input[i] = 0.5;
    }
    const resampled = resampleTo16kPcm16(input, 48_000, 16_000);
    expect(resampled.length).toBe(160);
    expect(resampled[0]).toBeGreaterThan(16_000);
    expect(resampled[0]).toBeLessThan(16_500);
  });

  it("clamps out-of-range samples when quantizing at native 16kHz", () => {
    const input = new Float32Array([-1.5, 0, 1.5]);
    const pcm = resampleTo16kPcm16(input, 16_000, 16_000);
    expect(Array.from(pcm)).toEqual([-32768, 0, 32767]);
  });

  it("concatenates Int16 chunks and encodes to base64", () => {
    const merged = concatInt16Arrays([
      new Int16Array([0, 1]),
      new Int16Array([-1, 32767]),
    ]);
    expect(Array.from(merged)).toEqual([0, 1, -1, 32767]);

    const b64 = encodePcm16ToBase64(merged);
    const decoded = atob(b64);
    expect(decoded.length).toBe(8);
  });

  it("computes normalized RMS levels in [0, 1]", () => {
    expect(computeRmsLevel(new Float32Array(0))).toBe(0);
    expect(computeRmsLevel(new Float32Array([0, 0, 0]))).toBe(0);
    const loud = computeRmsLevel(new Float32Array([0.5, -0.5, 0.5, -0.5]));
    expect(loud).toBeGreaterThan(0.5);
    expect(loud).toBeLessThanOrEqual(1);
  });

  it("persists preferred microphone device id and notifies listeners", () => {
    const listener = vi.fn();
    window.addEventListener(VOICE_MICROPHONE_CHANGED_EVENT, listener);

    expect(getPreferredMicrophoneId()).toBe("");
    setPreferredMicrophoneId("usb-mic-1");
    expect(getPreferredMicrophoneId()).toBe("usb-mic-1");
    expect(listener).toHaveBeenCalledTimes(1);

    setPreferredMicrophoneId("default");
    expect(getPreferredMicrophoneId()).toBe("");
    window.removeEventListener(VOICE_MICROPHONE_CHANGED_EVENT, listener);
  });

  it("enumerates audioinput devices skipping virtual default/communications entries", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: "audioinput", deviceId: "default", label: "Default - USB Mic" },
          { kind: "audioinput", deviceId: "communications", label: "Communications" },
          { kind: "audioinput", deviceId: "mic-1", label: "Blue Yeti USB" },
          { kind: "audioinput", deviceId: "mic-2", label: "" },
          { kind: "audiooutput", deviceId: "spk-1", label: "Speakers" },
        ]),
      },
    });

    const devices = await listMicrophoneDevices();
    expect(devices).toEqual([
      { deviceId: "mic-1", label: "Blue Yeti USB", isDefault: false },
      { deviceId: "mic-2", label: "Microphone 1", isDefault: false },
    ]);
  });

  it("queries microphone permission state with safe fallback", async () => {
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: vi.fn().mockResolvedValue({ state: "denied" }),
      },
    });
    expect(await getMicrophonePermissionState()).toBe("denied");
  });

  it("detects browser microphone support via navigator.mediaDevices.getUserMedia", () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });
    expect(hasBrowserMicrophoneSupport()).toBe(false);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(),
      },
    });
    expect(hasBrowserMicrophoneSupport()).toBe(true);
  });
});

describe("VoiceRecorder 200ms chunk streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupMockAudioCapture(sampleRate = 16_000) {
    let capturedOnAudioProcess:
      | ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void)
      | null = null;
    const stopTrack = vi.fn();
    const closeCtx = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack }],
        }),
      },
    });

    class MockAudioContext {
      sampleRate = sampleRate;
      state = "running";
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeCtx;
      createMediaStreamSource = vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(
            fn:
              | ((event: {
                  inputBuffer: { getChannelData: (ch: number) => Float32Array };
                }) => void)
              | null,
          ) {
            capturedOnAudioProcess = fn;
          },
        };
        return node;
      });
    }

    vi.stubGlobal("AudioContext", MockAudioContext);

    const pushSamples = (samples: Float32Array) => {
      capturedOnAudioProcess?.({
        inputBuffer: {
          getChannelData: () => samples,
        },
      });
    };

    return { pushSamples, stopTrack, closeCtx };
  }

  it("emits 200ms 16kHz PCM16 frames (3200 samples / 6.4 KB), computes RMS levels, and flushes tail on stop", async () => {
    const { pushSamples } = setupMockAudioCapture(16_000);
    const recorder = new VoiceRecorder();
    const chunks: VoiceStreamChunk[] = [];
    const levels: number[] = [];

    await recorder.start({
      onChunk: (chunk) => chunks.push(chunk),
      onLevel: (level) => levels.push(level),
    });

    // Push 2000 samples (not enough for a 3200-sample 200ms frame yet)
    const first = new Float32Array(2000).fill(0.25);
    pushSamples(first);
    expect(chunks.length).toBe(0);
    expect(levels.length).toBe(1);
    expect(levels[0]).toBeGreaterThan(0);

    // Push 5000 samples -> total 7000 samples -> should emit 2 full 3200-sample frames (6400 samples) and retain 600
    const second = new Float32Array(5000).fill(-0.5);
    pushSamples(second);
    expect(chunks.length).toBe(2);
    expect(chunks[0].pcm16.length).toBe(VOICE_STREAM_FRAME_SAMPLES);
    expect(chunks[0].pcm16.byteLength).toBe(6400);
    expect(chunks[0].sampleRate).toBe(16_000);
    expect(chunks[0].durationMs).toBe(200);
    expect(atob(chunks[0].base64).length).toBe(6400);

    expect(chunks[1].pcm16.length).toBe(VOICE_STREAM_FRAME_SAMPLES);
    expect(chunks[1].pcm16.byteLength).toBe(6400);
    expect(levels.length).toBe(2);
    expect(levels[1]).toBeGreaterThan(levels[0]);

    // Stop should flush the trailing 600 samples
    const recorded = recorder.stop();
    expect(chunks.length).toBe(3);
    expect(chunks[2].pcm16.length).toBe(600);
    expect(atob(chunks[2].base64).length).toBe(1200);
    expect(recorded.pcm16.length).toBe(7000);
  });

  it("discards buffered partial samples without emitting on cancel", async () => {
    const { pushSamples } = setupMockAudioCapture(16_000);
    const recorder = new VoiceRecorder();
    const onChunk = vi.fn();

    await recorder.start({ onChunk });
    pushSamples(new Float32Array(1500).fill(0.3));
    expect(onChunk).not.toHaveBeenCalled();

    recorder.cancel();
    expect(onChunk).not.toHaveBeenCalled();
  });
});
