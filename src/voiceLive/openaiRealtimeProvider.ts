import { acquireMicrophoneStream } from "./audio";
import type {
  RealtimeProviderCallbacks,
  RealtimeProviderConnectOptions,
  RealtimeVoiceProvider,
  VoiceLiveToolDeclaration,
} from "./types";

export interface OpenAIRealtimeProviderDeps {
  createPeerConnection?: () => RTCPeerConnection;
  acquireMic?: (deviceId?: string) => Promise<MediaStream>;
  fetchFn?: typeof fetch;
  createAudioElement?: () => HTMLAudioElement;
  channelOpenTimeoutMs?: number;
}

function formatOpenAITools(
  tools: VoiceLiveToolDeclaration[],
): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

export class OpenAIRealtimeProvider implements RealtimeVoiceProvider {
  readonly kind = "openai" as const;

  private readonly deps: OpenAIRealtimeProviderDeps;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private localStream: MediaStream | null = null;
  private remoteAudio: HTMLAudioElement | null = null;
  private callbacks: RealtimeProviderCallbacks = {};
  private inputMode: "continuous" | "push_to_talk" = "continuous";
  private muted = false;
  private pushToTalkActive = false;
  private intentionalClose = false;
  private assistantSpeaking = false;

  constructor(deps: OpenAIRealtimeProviderDeps = {}) {
    this.deps = deps;
  }

  async connect(
    options: RealtimeProviderConnectOptions,
    callbacks: RealtimeProviderCallbacks,
  ): Promise<void> {
    await this.disconnect();

    this.callbacks = callbacks;
    this.inputMode = options.inputMode;
    this.pushToTalkActive = false;
    this.intentionalClose = false;
    this.assistantSpeaking = false;

    const acquireMic = this.deps.acquireMic ?? acquireMicrophoneStream;
    const localStream = await acquireMic(options.micDeviceId);
    this.localStream = localStream;
    this.applyTrackEnabledState();

    const pc = this.deps.createPeerConnection
      ? this.deps.createPeerConnection()
      : new RTCPeerConnection();
    this.pc = pc;

    // Attach remote audio playback element (native browser AEC & barge-in)
    if (typeof document !== "undefined" || this.deps.createAudioElement) {
      const audioEl = this.deps.createAudioElement
        ? this.deps.createAudioElement()
        : document.createElement("audio");
      audioEl.autoplay = true;
      this.remoteAudio = audioEl;
      pc.ontrack = (event) => {
        const [stream] = event.streams;
        if (stream && this.remoteAudio) {
          this.remoteAudio.srcObject = stream;
        }
      };
    }

    for (const track of localStream.getAudioTracks()) {
      pc.addTrack(track, localStream);
    }

    const dc = pc.createDataChannel("oai-events");
    this.dc = dc;

    const channelOpenTimeoutMs = this.deps.channelOpenTimeoutMs ?? 15_000;

    const channelReady = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Timed out waiting for OpenAI Realtime data channel"));
        }
      }, channelOpenTimeoutMs);

      dc.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.sendSessionUpdate(options);
        resolve();
      };

      dc.onerror = () => {
        const err = new Error("OpenAI Realtime data channel error");
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        } else {
          this.callbacks.onError?.(err);
        }
      };

      dc.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("OpenAI Realtime data channel closed before open"));
          return;
        }
        if (!this.intentionalClose) {
          this.callbacks.onDisconnected?.({
            reason: "OpenAI Realtime data channel closed",
            wasClean: false,
          });
        }
      };

      dc.onmessage = (event) => {
        this.handleServerEvent(event.data);
      };
    });

    pc.onconnectionstatechange = () => {
      if (this.intentionalClose) return;
      if (
        pc.connectionState === "failed" ||
        pc.connectionState === "disconnected" ||
        pc.connectionState === "closed"
      ) {
        this.callbacks.onDisconnected?.({
          reason: `WebRTC connection ${pc.connectionState}`,
          wasClean: pc.connectionState === "closed",
        });
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const fetchFn = this.deps.fetchFn ?? fetch;
      const endpoint = options.token.endpointUrl;
      const resp = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token.token}`,
          "Content-Type": "application/sdp",
        },
        body: offer.sdp ?? "",
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(
          `OpenAI Realtime SDP exchange failed (HTTP ${resp.status}): ${errText || resp.statusText}`,
        );
      }

      const answerSdp = await resp.text();
      await pc.setRemoteDescription({
        type: "answer",
        sdp: answerSdp,
      });

      await channelReady;
    } catch (err) {
      await this.disconnect();
      throw err instanceof Error ? err : new Error(String(err));
    }

    this.callbacks.onConnected?.();
  }

  private sendSessionUpdate(options: RealtimeProviderConnectOptions): void {
    const turnDetection =
      options.inputMode === "push_to_talk"
        ? null
        : {
            type: "server_vad",
            create_response: true,
            interrupt_response: true,
          };

    this.sendEvent({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: options.systemInstruction,
        tools: formatOpenAITools(options.tools),
        tool_choice: "auto",
        audio: {
          input: {
            transcription: { model: "gpt-4o-mini-transcribe" },
            turn_detection: turnDetection,
          },
          output: {
            voice: options.token.voice || "alloy",
          },
        },
      },
    });
  }

  private handleServerEvent(raw: unknown): void {
    if (typeof raw !== "string") return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof evt.type === "string" ? evt.type : "";
    switch (type) {
      case "input_audio_buffer.speech_started": {
        this.callbacks.onUserSpeechStart?.();
        if (this.assistantSpeaking) {
          this.assistantSpeaking = false;
          this.callbacks.onAssistantSpeechEnd?.();
        }
        break;
      }
      case "input_audio_buffer.speech_stopped": {
        this.callbacks.onUserSpeechEnd?.();
        break;
      }
      case "output_audio_buffer.started":
      case "response.audio.delta":
      case "response.output_audio.delta": {
        if (!this.assistantSpeaking) {
          this.assistantSpeaking = true;
          this.callbacks.onAssistantSpeechStart?.();
        }
        break;
      }
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
      case "response.done": {
        if (this.assistantSpeaking) {
          this.assistantSpeaking = false;
          this.callbacks.onAssistantSpeechEnd?.();
        }
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const transcript =
          typeof evt.transcript === "string" ? evt.transcript.trim() : "";
        if (transcript) {
          this.callbacks.onTranscript?.({
            role: "user",
            text: transcript,
            isFinal: true,
          });
        }
        break;
      }
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done": {
        const transcript =
          typeof evt.transcript === "string" ? evt.transcript.trim() : "";
        if (transcript) {
          this.callbacks.onTranscript?.({
            role: "assistant",
            text: transcript,
            isFinal: true,
          });
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const name = typeof evt.name === "string" ? evt.name : "";
        const callId =
          typeof evt.call_id === "string"
            ? evt.call_id
            : `oai-call-${Date.now()}`;
        if (!name) break;

        let args: Record<string, unknown> = {};
        if (typeof evt.arguments === "string" && evt.arguments.trim()) {
          try {
            const parsed = JSON.parse(evt.arguments);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            args = {};
          }
        } else if (
          evt.arguments &&
          typeof evt.arguments === "object" &&
          !Array.isArray(evt.arguments)
        ) {
          args = evt.arguments as Record<string, unknown>;
        }

        void this.callbacks.onToolCall?.({ callId, name, args });
        break;
      }
      case "error": {
        const errObj = evt.error as { message?: string } | undefined;
        const message =
          errObj?.message ||
          (typeof evt.message === "string" ? evt.message : "OpenAI Realtime error");
        this.callbacks.onError?.(new Error(message));
        break;
      }
      default:
        break;
    }
  }

  private applyTrackEnabledState(): void {
    if (!this.localStream) return;
    const enabled =
      !this.muted &&
      (this.inputMode === "continuous" || this.pushToTalkActive);
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = enabled;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyTrackEnabledState();
  }

  setInputMode(mode: "continuous" | "push_to_talk"): void {
    if (this.inputMode === mode) return;
    this.inputMode = mode;
    this.pushToTalkActive = false;
    this.applyTrackEnabledState();
    const turnDetection =
      mode === "push_to_talk"
        ? null
        : {
            type: "server_vad",
            create_response: true,
            interrupt_response: true,
          };
    this.sendEvent({
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            turn_detection: turnDetection,
          },
        },
      },
    });
  }

  setPushToTalkActive(active: boolean): void {
    const prev = this.pushToTalkActive;
    this.pushToTalkActive = active;
    this.applyTrackEnabledState();

    if (this.inputMode === "push_to_talk") {
      if (active && !prev) {
        this.callbacks.onUserSpeechStart?.();
      } else if (!active && prev) {
        this.callbacks.onUserSpeechEnd?.();
        this.sendEvent({ type: "input_audio_buffer.commit" });
        this.sendEvent({ type: "response.create" });
      }
    }
  }

  sendToolResponse(callId: string, _toolName: string, result: unknown): void {
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
    this.sendEvent({ type: "response.create" });
  }

  sendTextContext(
    text: string,
    options?: { triggerResponse?: boolean; interrupt?: boolean },
  ): void {
    if (options?.interrupt) {
      this.interrupt();
    }
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    if (options?.triggerResponse !== false) {
      this.sendEvent({ type: "response.create" });
    }
  }

  interrupt(): void {
    this.sendEvent({ type: "response.cancel" });
    this.sendEvent({ type: "output_audio_buffer.clear" });
    if (this.assistantSpeaking) {
      this.assistantSpeaking = false;
      this.callbacks.onAssistantSpeechEnd?.();
    }
  }

  async disconnect(): Promise<void> {
    this.intentionalClose = true;
    const dc = this.dc;
    this.dc = null;
    if (dc) {
      try {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onerror = null;
        dc.onclose = null;
        dc.close();
      } catch {
        // ignore
      }
    }

    const pc = this.pc;
    this.pc = null;
    if (pc) {
      try {
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.close();
      } catch {
        // ignore
      }
    }

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }

    if (this.remoteAudio) {
      try {
        this.remoteAudio.pause();
        this.remoteAudio.srcObject = null;
      } catch {
        // ignore
      }
      this.remoteAudio = null;
    }

    this.assistantSpeaking = false;
  }

  private sendEvent(payload: Record<string, unknown>): void {
    if (!this.dc || this.dc.readyState !== "open") return;
    try {
      this.dc.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing channel
    }
  }
}
