import { describe, expect, it, vi } from "vitest";
import {
  GeminiLiveProvider,
  buildGeminiLiveWsUrl,
  type GeminiAudioPlayerLike,
  type GeminiAudioStreamerLike,
} from "./geminiLiveProvider";
import type { PcmAudioStreamerCallbacks } from "./audio";
import { VOICE_LIVE_TOOL_DECLARATIONS } from "./tools";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean: true } as CloseEvent);
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

class FakeStreamer implements GeminiAudioStreamerLike {
  callbacks: PcmAudioStreamerCallbacks | null = null;
  muted = false;
  gatedClosed = false;
  stopped = false;

  async start(callbacks: PcmAudioStreamerCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.stopped = false;
  }
  setMuted(muted: boolean): void {
    this.muted = muted;
  }
  setGatedClosed(closed: boolean): void {
    this.gatedClosed = closed;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakePlayer implements GeminiAudioPlayerLike {
  enqueued: string[] = [];
  clearedCount = 0;
  disposed = false;
  private readonly onPlaybackStart?: () => void;
  private readonly onPlaybackEnd?: () => void;

  constructor(cb: { onPlaybackStart?: () => void; onPlaybackEnd?: () => void }) {
    this.onPlaybackStart = cb.onPlaybackStart;
    this.onPlaybackEnd = cb.onPlaybackEnd;
  }

  enqueueBase64(data: string): void {
    this.enqueued.push(data);
    this.onPlaybackStart?.();
  }

  clear(): void {
    this.clearedCount += 1;
    this.onPlaybackEnd?.();
  }

  dispose(): void {
    this.disposed = true;
  }
}

describe("GeminiLiveProvider", () => {
  it("builds constrained WebSocket URL with access_token", () => {
    expect(
      buildGeminiLiveWsUrl(
        "wss://generativelanguage.googleapis.com/ws/Bidi",
        "auth_tokens/abc+123",
      ),
    ).toBe(
      "wss://generativelanguage.googleapis.com/ws/Bidi?access_token=auth_tokens%2Fabc%2B123",
    );
  });

  it("performs setup handshake, streams PCM audio, handles barge-in, tool calls, and session resumption", async () => {
    let fakeWs!: FakeWebSocket;
    let fakeStreamer!: FakeStreamer;
    let fakePlayer!: FakePlayer;

    const provider = new GeminiLiveProvider({
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs as unknown as WebSocket;
      },
      createStreamer: () => {
        fakeStreamer = new FakeStreamer();
        return fakeStreamer;
      },
      createPlayer: (cb) => {
        fakePlayer = new FakePlayer(cb);
        return fakePlayer;
      },
    });

    const onConnected = vi.fn();
    const onAssistantSpeechStart = vi.fn();
    const onAssistantSpeechEnd = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const onSessionResumptionHandle = vi.fn();
    const onDisconnected = vi.fn();

    const connectPromise = provider.connect(
      {
        token: {
          provider: "gemini",
          token: "auth_tokens/ephemeral-1",
          model: "gemini-2.5-flash-native-audio-preview-09-2025",
          voice: "Puck",
          endpointUrl: "wss://example.test/bidi",
        },
        systemInstruction: "You are Helix Live Voice.",
        tools: VOICE_LIVE_TOOL_DECLARATIONS,
        inputMode: "continuous",
        resumptionHandle: "handle-prev-123",
      },
      {
        onConnected,
        onAssistantSpeechStart,
        onAssistantSpeechEnd,
        onTranscript,
        onToolCall,
        onSessionResumptionHandle,
        onDisconnected,
      },
    );

    await Promise.resolve();
    expect(fakeWs.url).toBe(
      "wss://example.test/bidi?access_token=auth_tokens%2Fephemeral-1",
    );

    // Open socket -> verify setup payload
    fakeWs.emitOpen();
    expect(fakeWs.sent.length).toBe(1);
    const setupMsg = JSON.parse(fakeWs.sent[0]);
    expect(setupMsg.setup.model).toBe(
      "models/gemini-2.5-flash-native-audio-preview-09-2025",
    );
    expect(
      setupMsg.setup.generationConfig.speechConfig.voiceConfig
        .prebuiltVoiceConfig.voiceName,
    ).toBe("Puck");
    expect(setupMsg.setup.sessionResumption).toEqual({
      handle: "handle-prev-123",
    });
    expect(setupMsg.setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        prefixPaddingMs: 200,
        silenceDurationMs: 1200,
      },
    });
    expect(setupMsg.setup.tools[0].functionDeclarations.length).toBe(11);
    const createDecl = setupMsg.setup.tools[0].functionDeclarations.find(
      (d: { name: string }) => d.name === "create_session",
    );
    expect(createDecl.parameters.type).toBe("OBJECT");
    expect(createDecl.parameters.properties.title.type).toBe("STRING");
    expect(createDecl.parameters.properties.prompt.type).toBe("STRING");
    expect(createDecl.parameters.required).toEqual(["title"]);

    // Complete setup
    fakeWs.emitJson({ setupComplete: {} });
    await connectPromise;
    expect(onConnected).toHaveBeenCalledTimes(1);

    // Stream mic PCM chunk
    fakeStreamer.callbacks?.onPcmChunk("AQIDBA==", 16000);
    const audioMsg = JSON.parse(fakeWs.sent[1]);
    expect(audioMsg.realtimeInput.audio).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AQIDBA==",
    });

    // Receive audio chunk + output transcript
    fakeWs.emitJson({
      serverContent: {
        outputTranscription: { text: "Listing your projects." },
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: "AAAA",
              },
            },
          ],
        },
      },
    });
    expect(fakePlayer.enqueued).toEqual(["AAAA"]);
    expect(onAssistantSpeechStart).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith({
      role: "assistant",
      text: "Listing your projects.",
      isFinal: false,
    });

    // Barge-in interruption clears audio queue immediately
    fakeWs.emitJson({
      serverContent: { interrupted: true },
    });
    expect(fakePlayer.clearedCount).toBe(1);
    expect(onAssistantSpeechEnd).toHaveBeenCalledTimes(1);

    // Session resumption handle update
    fakeWs.emitJson({
      sessionResumptionUpdate: { newHandle: "handle-next-456", resumable: true },
    });
    expect(onSessionResumptionHandle).toHaveBeenCalledWith("handle-next-456");

    // Tool call + tool response
    fakeWs.emitJson({
      toolCall: {
        functionCalls: [
          {
            id: "fc-1",
            name: "list_projects",
            args: {},
          },
        ],
      },
    });
    expect(onToolCall).toHaveBeenCalledWith({
      callId: "fc-1",
      name: "list_projects",
      args: {},
    });

    provider.sendToolResponse("fc-1", "list_projects", { ok: true, count: 2 });
    const toolResp = JSON.parse(fakeWs.sent[fakeWs.sent.length - 1]);
    expect(toolResp.toolResponse.functionResponses[0]).toEqual({
      id: "fc-1",
      name: "list_projects",
      response: { result: { ok: true, count: 2 } },
    });

    // Proactive text context
    provider.sendTextContext("[Helix Event] Permission requested", {
      triggerResponse: true,
    });
    const textMsg = JSON.parse(fakeWs.sent[fakeWs.sent.length - 1]);
    expect(textMsg.clientContent.turnComplete).toBe(true);
    expect(textMsg.clientContent.turns[0].parts[0].text).toContain(
      "Permission requested",
    );

    // Server goAway signals clean resumption disconnect
    fakeWs.emitJson({ goAway: { timeLeft: "5s" } });
    expect(onDisconnected).toHaveBeenCalledWith(
      expect.objectContaining({ goAway: true }),
    );

    await provider.disconnect();
    expect(fakeStreamer.stopped).toBe(true);
    expect(fakePlayer.disposed).toBe(true);
  });

  it("supports push-to-talk gating with activityStart/activityEnd", async () => {
    let fakeWs!: FakeWebSocket;
    let fakeStreamer!: FakeStreamer;

    const provider = new GeminiLiveProvider({
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs as unknown as WebSocket;
      },
      createStreamer: () => {
        fakeStreamer = new FakeStreamer();
        return fakeStreamer;
      },
      createPlayer: (cb) => new FakePlayer(cb),
    });

    const p = provider.connect(
      {
        token: {
          provider: "gemini",
          token: "tok",
          model: "gemini-2.5-flash-native-audio-preview-09-2025",
          voice: "Puck",
          endpointUrl: "wss://example.test/bidi",
        },
        systemInstruction: "sys",
        tools: [],
        inputMode: "push_to_talk",
      },
      {},
    );

    await Promise.resolve();
    fakeWs.emitOpen();
    const setupMsg = JSON.parse(fakeWs.sent[0]);
    expect(
      setupMsg.setup.realtimeInputConfig.automaticActivityDetection.disabled,
    ).toBe(true);

    fakeWs.emitJson({ setupComplete: {} });
    await p;

    expect(fakeStreamer.gatedClosed).toBe(true);

    provider.setPushToTalkActive(true);
    expect(fakeStreamer.gatedClosed).toBe(false);
    expect(JSON.parse(fakeWs.sent[fakeWs.sent.length - 1])).toEqual({
      realtimeInput: { activityStart: {} },
    });

    provider.setPushToTalkActive(false);
    expect(fakeStreamer.gatedClosed).toBe(true);
    expect(JSON.parse(fakeWs.sent[fakeWs.sent.length - 1])).toEqual({
      realtimeInput: { activityEnd: {} },
    });

    await provider.disconnect();
  });
});
