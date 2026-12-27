import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import VoiceInputButton from "./VoiceInputButton";
import * as api from "../api";
import * as backend from "../backend";
import type { VoiceModelStatus } from "../types";

const mockRecorderStart = vi.fn();
const mockRecorderStop = vi.fn();
const mockRecorderCancel = vi.fn();

vi.mock("../utils/voiceRecorder", () => ({
  VOICE_TARGET_SAMPLE_RATE: 16000,
  VoiceRecorder: class {
    start = mockRecorderStart;
    stop = mockRecorderStop;
    cancel = mockRecorderCancel;
  },
}));

const installedStatus: VoiceModelStatus = {
  modelId: "parakeet-tdt-0.6b-v3-int8",
  modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
  installed: true,
  loaded: false,
  downloading: false,
  downloadedBytes: 670_000_000,
  totalBytes: 670_000_000,
  sizeOnDiskBytes: 670_000_000,
  modelDir: "/tmp/models",
};

describe("VoiceInputButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(backend, "backendListen").mockResolvedValue(() => {});
    mockRecorderStart.mockResolvedValue(undefined);
    mockRecorderStop.mockReturnValue({
      pcm16: new Int16Array(3200),
      base64: "AAAA",
      sampleRate: 16000,
      durationMs: 200,
    });
  });

  it("downloads the model on demand on first click, then starts recording and transcribes via batch fallback when streaming is unavailable", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue({
      ...installedStatus,
      installed: false,
      downloadedBytes: 0,
      sizeOnDiskBytes: 0,
    });
    vi.spyOn(api, "voiceStreamStart").mockRejectedValue(
      new Error("streaming unsupported"),
    );
    const downloadSpy = vi
      .spyOn(api, "downloadVoiceModel")
      .mockResolvedValue(installedStatus);
    const transcribeSpy = vi
      .spyOn(api, "transcribeVoiceAudio")
      .mockResolvedValue({ text: "Hello Helix", durationMs: 120 });

    const onTranscript = vi.fn();
    render(<VoiceInputButton onTranscript={onTranscript} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));

    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => {
      expect(transcribeSpy).toHaveBeenCalledWith("AAAA", 16000);
      expect(onTranscript).toHaveBeenCalledWith("Hello Helix");
    });
  });

  it("streams 200ms audio chunks, surfaces live partial updates, and finishes via voiceStreamFinish", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installedStatus);
    const streamStartSpy = vi
      .spyOn(api, "voiceStreamStart")
      .mockResolvedValue({ streamId: "stream-1" });
    const streamChunkSpy = vi
      .spyOn(api, "voiceStreamChunk")
      .mockResolvedValue(undefined);
    const streamFinishSpy = vi
      .spyOn(api, "voiceStreamFinish")
      .mockResolvedValue({ text: "Hello streaming world", durationMs: 600 });

    const partialHolder: {
      cb:
        | ((event: {
            sessionId: string;
            streamId: string;
            revision: number;
            committed: string;
            tentative: string;
          }) => void)
        | null;
    } = { cb: null };
    vi.spyOn(api, "onVoiceTranscriptPartial").mockImplementation(
      async (cb) => {
        partialHolder.cb = cb;
        return () => {
          partialHolder.cb = null;
        };
      },
    );

    const chunkHolder: {
      cb?: (chunk: {
        pcm16: Int16Array;
        base64: string;
        sampleRate: number;
        durationMs: number;
      }) => void;
    } = {};
    mockRecorderStart.mockImplementation(async (callbacks) => {
      chunkHolder.cb = callbacks?.onChunk;
    });

    const onTranscript = vi.fn();
    const onVoiceStateChange = vi.fn();
    render(
      <VoiceInputButton
        sessionId="sess-42"
        liveStreaming={true}
        onTranscript={onTranscript}
        onVoiceStateChange={onVoiceStateChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));

    await waitFor(() => {
      expect(streamStartSpy).toHaveBeenCalledWith("sess-42", 16000);
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });

    chunkHolder.cb?.({
      pcm16: new Int16Array(3200),
      base64: "CHUNK1",
      sampleRate: 16000,
      durationMs: 200,
    });
    await waitFor(() => {
      expect(streamChunkSpy).toHaveBeenCalledWith("stream-1", "CHUNK1");
    });

    partialHolder.cb?.({
      sessionId: "sess-42",
      streamId: "stream-1",
      revision: 1,
      committed: "Hello",
      tentative: "streaming",
    });

    await waitFor(() => {
      expect(onVoiceStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          phase: "recording",
          committedText: "Hello",
          tentativeText: "streaming",
          streaming: true,
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => {
      expect(streamFinishSpy).toHaveBeenCalledWith("stream-1");
      expect(onTranscript).toHaveBeenCalledWith("Hello streaming world");
    });
  });

  it("cancels active stream without emitting transcript on discard", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installedStatus);
    vi.spyOn(api, "voiceStreamStart").mockResolvedValue({
      streamId: "stream-cancel",
    });
    const streamCancelSpy = vi
      .spyOn(api, "voiceStreamCancel")
      .mockResolvedValue(undefined);

    const onTranscript = vi.fn();
    const ref = { current: null as import("./VoiceInputButton").VoiceInputHandle | null };
    render(
      <VoiceInputButton
        ref={ref}
        sessionId="sess-99"
        liveStreaming={true}
        onTranscript={onTranscript}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });

    ref.current?.discard();

    await waitFor(() => {
      expect(streamCancelSpy).toHaveBeenCalledWith("stream-cancel");
      expect(
        screen.getByRole("button", { name: "Voice input" }),
      ).toBeInTheDocument();
    });
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("skips download when model is already installed", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installedStatus);
    const downloadSpy = vi
      .spyOn(api, "downloadVoiceModel")
      .mockResolvedValue(installedStatus);

    render(<VoiceInputButton onTranscript={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it("surfaces errors via onNotice when download fails", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue({
      ...installedStatus,
      installed: false,
      downloadedBytes: 0,
      sizeOnDiskBytes: 0,
    });
    vi.spyOn(api, "downloadVoiceModel").mockRejectedValue(
      new Error("network offline"),
    );

    const onNotice = vi.fn();
    render(<VoiceInputButton onTranscript={vi.fn()} onNotice={onNotice} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));

    await waitFor(() => {
      expect(onNotice).toHaveBeenCalledWith({
        kind: "error",
        text: "Failed to download voice model: network offline",
      });
    });
  });

  it("uses classic record-then-transcribe by default when liveStreaming is off", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installedStatus);
    const streamStartSpy = vi
      .spyOn(api, "voiceStreamStart")
      .mockResolvedValue({ streamId: "stream-unused" });
    const transcribeSpy = vi
      .spyOn(api, "transcribeVoiceAudio")
      .mockResolvedValue({ text: "Classic batch transcript", durationMs: 250 });

    const onTranscript = vi.fn();
    render(<VoiceInputButton sessionId="sess-batch" onTranscript={onTranscript} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });
    expect(streamStartSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => {
      expect(transcribeSpy).toHaveBeenCalledWith("AAAA", 16000);
      expect(onTranscript).toHaveBeenCalledWith("Classic batch transcript");
    });
  });

  it("does not cancel an in-flight voiceStreamFinish if unmounted while transcribing", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installedStatus);
    vi.spyOn(api, "voiceStreamStart").mockResolvedValue({
      streamId: "stream-finish-mobile",
    });
    const streamCancelSpy = vi
      .spyOn(api, "voiceStreamCancel")
      .mockResolvedValue(undefined);

    let resolveFinish!: (val: { text: string; durationMs: number }) => void;
    const finishPromise = new Promise<{ text: string; durationMs: number }>(
      (resolve) => {
        resolveFinish = resolve;
      },
    );
    const streamFinishSpy = vi
      .spyOn(api, "voiceStreamFinish")
      .mockReturnValue(finishPromise);

    const onTranscript = vi.fn();
    const { unmount } = render(
      <VoiceInputButton
        sessionId="sess-mobile"
        liveStreaming={true}
        onTranscript={onTranscript}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
    await waitFor(() => {
      expect(streamFinishSpy).toHaveBeenCalledWith("stream-finish-mobile");
    });

    // Simulate mobile layout collapsing while transcribing
    unmount();
    expect(streamCancelSpy).not.toHaveBeenCalled();

    resolveFinish({ text: "Mobile PWA dictation", durationMs: 300 });
    await waitFor(() => {
      expect(onTranscript).toHaveBeenCalledWith("Mobile PWA dictation");
    });
  });
});
