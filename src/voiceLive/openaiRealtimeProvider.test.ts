import { describe, expect, it, vi } from "vitest";
import { OpenAIRealtimeProvider } from "./openaiRealtimeProvider";
import { VOICE_LIVE_TOOL_DECLARATIONS } from "./tools";

class FakeDataChannel {
  label: string;
  readyState: RTCDataChannelState = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = "closed";
    this.onclose?.();
  }

  emitOpen(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

class FakePeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  addedTracks: MediaStreamTrack[] = [];
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  dataChannel: FakeDataChannel | null = null;
  closed = false;

  addTrack(track: MediaStreamTrack): RTCRtpSender {
    this.addedTracks.push(track);
    return {} as RTCRtpSender;
  }

  createDataChannel(label: string): RTCDataChannel {
    this.dataChannel = new FakeDataChannel(label);
    return this.dataChannel as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\no=helix-offer\r\n" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    // Open data channel once remote answer is applied
    queueMicrotask(() => {
      this.dataChannel?.emitOpen();
    });
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

function createFakeMicStream() {
  const track = {
    enabled: true,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

describe("OpenAIRealtimeProvider", () => {
  it("establishes WebRTC SDP session, sends session.update, handles tool calls and barge-in", async () => {
    const fakePc = new FakePeerConnection();
    const { stream, track } = createFakeMicStream();
    const fakeAudio = {
      autoplay: false,
      srcObject: null as MediaStream | null,
      pause: vi.fn(),
    } as unknown as HTMLAudioElement;

    const fetchMock = vi.fn(async () => {
      return new Response("v=0\r\no=openai-answer\r\n", { status: 200 });
    });

    const provider = new OpenAIRealtimeProvider({
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      acquireMic: async () => stream,
      fetchFn: fetchMock as unknown as typeof fetch,
      createAudioElement: () => fakeAudio,
    });

    const onConnected = vi.fn();
    const onUserSpeechStart = vi.fn();
    const onAssistantSpeechStart = vi.fn();
    const onAssistantSpeechEnd = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();

    await provider.connect(
      {
        token: {
          provider: "openai",
          token: "ek_test_ephemeral_secret",
          model: "gpt-realtime",
          voice: "alloy",
          endpointUrl: "https://api.openai.com/v1/realtime/calls",
        },
        systemInstruction: "You are Helix Live Voice.",
        tools: VOICE_LIVE_TOOL_DECLARATIONS,
        inputMode: "continuous",
      },
      {
        onConnected,
        onUserSpeechStart,
        onAssistantSpeechStart,
        onAssistantSpeechEnd,
        onTranscript,
        onToolCall,
      },
    );

    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(fakePc.addedTracks).toHaveLength(1);
    expect(track.enabled).toBe(true);

    // Verify SDP exchange used ephemeral Bearer token
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/realtime/calls",
      expect.objectContaining({
        method: "POST",
        headers: {
          Authorization: "Bearer ek_test_ephemeral_secret",
          "Content-Type": "application/sdp",
        },
        body: "v=0\r\no=helix-offer\r\n",
      }),
    );

    // Verify session.update over oai-events data channel
    const dc = fakePc.dataChannel!;
    expect(dc.label).toBe("oai-events");
    const sessionUpdate = JSON.parse(dc.sent[0]);
    expect(sessionUpdate.type).toBe("session.update");
    expect(sessionUpdate.session.tools).toHaveLength(11);
    expect(sessionUpdate.session.tools[0].type).toBe("function");
    expect(sessionUpdate.session.audio.output.voice).toBe("alloy");
    expect(sessionUpdate.session.audio.input.turn_detection.type).toBe(
      "server_vad",
    );

    // Simulate assistant speaking + user barge-in
    dc.emitJson({ type: "output_audio_buffer.started" });
    expect(onAssistantSpeechStart).toHaveBeenCalledTimes(1);

    dc.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(onUserSpeechStart).toHaveBeenCalledTimes(1);
    expect(onAssistantSpeechEnd).toHaveBeenCalledTimes(1);

    // Simulate transcripts
    dc.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Switch to the backend session",
    });
    expect(onTranscript).toHaveBeenCalledWith({
      role: "user",
      text: "Switch to the backend session",
      isFinal: true,
    });

    // Simulate tool call & tool response
    dc.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call_abc",
      name: "switch_session",
      arguments: JSON.stringify({ sessionId: "sess-42" }),
    });
    expect(onToolCall).toHaveBeenCalledWith({
      callId: "call_abc",
      name: "switch_session",
      args: { sessionId: "sess-42" },
    });

    provider.sendToolResponse("call_abc", "switch_session", {
      ok: true,
      sessionId: "sess-42",
    });
    const itemCreate = JSON.parse(dc.sent[dc.sent.length - 2]);
    const respCreate = JSON.parse(dc.sent[dc.sent.length - 1]);
    expect(itemCreate.type).toBe("conversation.item.create");
    expect(itemCreate.item.type).toBe("function_call_output");
    expect(itemCreate.item.call_id).toBe("call_abc");
    expect(respCreate.type).toBe("response.create");

    // Interrupt sends response.cancel & output_audio_buffer.clear
    provider.interrupt();
    expect(JSON.parse(dc.sent[dc.sent.length - 2])).toEqual({
      type: "response.cancel",
    });
    expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
      type: "output_audio_buffer.clear",
    });

    // Mute disables mic track
    provider.setMuted(true);
    expect(track.enabled).toBe(false);

    await provider.disconnect();
    expect(fakePc.closed).toBe(true);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("gates mic track and commits buffer in push-to-talk mode", async () => {
    const fakePc = new FakePeerConnection();
    const { stream, track } = createFakeMicStream();

    const provider = new OpenAIRealtimeProvider({
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      acquireMic: async () => stream,
      fetchFn: (async () => new Response("v=0\r\n", { status: 200 })) as unknown as typeof fetch,
      createAudioElement: () =>
        ({ autoplay: false, srcObject: null, pause: vi.fn() }) as unknown as HTMLAudioElement,
    });

    await provider.connect(
      {
        token: {
          provider: "openai",
          token: "ek_ptt",
          model: "gpt-realtime",
          voice: "alloy",
          endpointUrl: "https://api.openai.com/v1/realtime/calls",
        },
        systemInstruction: "sys",
        tools: [],
        inputMode: "push_to_talk",
      },
      {},
    );

    const dc = fakePc.dataChannel!;
    const sessionUpdate = JSON.parse(dc.sent[0]);
    expect(sessionUpdate.session.audio.input.turn_detection).toBeNull();
    expect(track.enabled).toBe(false);

    provider.setPushToTalkActive(true);
    expect(track.enabled).toBe(true);

    provider.setPushToTalkActive(false);
    expect(track.enabled).toBe(false);
    expect(JSON.parse(dc.sent[dc.sent.length - 2])).toEqual({
      type: "input_audio_buffer.commit",
    });
    expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
      type: "response.create",
    });

    // Switching back to continuous mid-session re-enables mic track and server_vad
    provider.setInputMode("continuous");
    expect(track.enabled).toBe(true);
    const liveUpdate = JSON.parse(dc.sent[dc.sent.length - 1]);
    expect(liveUpdate.type).toBe("session.update");
    expect(liveUpdate.session.audio.input.turn_detection).toMatchObject({
      type: "server_vad",
    });

    await provider.disconnect();
  });
});
