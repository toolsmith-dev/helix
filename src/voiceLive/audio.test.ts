import { afterEach, describe, expect, it, vi } from "vitest";
import { PcmAudioStreamer } from "./audio";

describe("PcmAudioStreamer", () => {
  const originalAudioContext = window.AudioContext;
  const originalMediaDevices = navigator.mediaDevices;

  afterEach(() => {
    window.AudioContext = originalAudioContext;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: originalMediaDevices,
    });
    vi.restoreAllMocks();
  });

  it("times out cleanly instead of hanging forever if AudioContext.resume() stalls", async () => {
    const stopTrack = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream;

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
      },
    });

    const closeCtx = vi.fn(async () => {});
    class SuspendedAudioContext {
      state = "suspended";
      resume() {
        return new Promise<void>(() => {
          // intentionally never resolves
        });
      }
      close = closeCtx;
    }

    window.AudioContext = SuspendedAudioContext as unknown as typeof AudioContext;

    const streamer = new PcmAudioStreamer();
    await expect(
      streamer.start(
        { onPcmChunk: vi.fn() },
        { resumeTimeoutMs: 40 },
      ),
    ).rejects.toThrow(/Audio context remained suspended/i);

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalledTimes(1);
  });
});
