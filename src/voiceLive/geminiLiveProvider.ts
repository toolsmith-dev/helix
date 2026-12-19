import {
  GEMINI_INPUT_SAMPLE_RATE,
  Pcm24kAudioPlayer,
  PcmAudioStreamer,
  type PcmAudioStreamerCallbacks,
  type PcmAudioStreamerOptions,
} from "./audio";
import type {
  RealtimeProviderCallbacks,
  RealtimeProviderConnectOptions,
  RealtimeVoiceProvider,
  VoiceLiveToolDeclaration,
} from "./types";

export interface GeminiAudioStreamerLike {
  start(
    callbacks: PcmAudioStreamerCallbacks,
    options?: PcmAudioStreamerOptions,
  ): Promise<void>;
  setMuted(muted: boolean): void;
  setGatedClosed(closed: boolean): void;
  stop(): void;
}

export interface GeminiAudioPlayerLike {
  enqueueBase64(base64Pcm16: string): void;
  clear(): void;
  dispose(): void;
}

export interface GeminiLiveProviderDeps {
  createWebSocket?: (url: string) => WebSocket;
  createStreamer?: () => GeminiAudioStreamerLike;
  createPlayer?: (callbacks: {
    onPlaybackStart?: () => void;
    onPlaybackEnd?: () => void;
  }) => GeminiAudioPlayerLike;
  setupTimeoutMs?: number;
}

export function buildGeminiLiveWsUrl(endpointUrl: string, token: string): string {
  const separator = endpointUrl.includes("?") ? "&" : "?";
  return `${endpointUrl}${separator}access_token=${encodeURIComponent(token)}`;
}

function normalizeGeminiModelName(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "models/gemini-2.5-flash-native-audio-preview-12-2025";
  return trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
}

function normalizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type" && typeof value === "string") {
      out[key] = value.toUpperCase();
    } else if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] =
          propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)
            ? normalizeGeminiSchema(propSchema as Record<string, unknown>)
            : propSchema;
      }
      out[key] = props;
    } else if (key === "items" && value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = normalizeGeminiSchema(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function formatGeminiFunctionDeclarations(
  tools: VoiceLiveToolDeclaration[],
): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: normalizeGeminiSchema(t.parameters),
  }));
}

export class GeminiLiveProvider implements RealtimeVoiceProvider {
  readonly kind = "gemini" as const;

  private readonly deps: GeminiLiveProviderDeps;
  private ws: WebSocket | null = null;
  private streamer: GeminiAudioStreamerLike | null = null;
  private player: GeminiAudioPlayerLike | null = null;
  private callbacks: RealtimeProviderCallbacks = {};
  private inputMode: "continuous" | "push_to_talk" = "continuous";
  private muted = false;
  private pushToTalkActive = false;
  private intentionalClose = false;
  private assistantSpeaking = false;

  constructor(deps: GeminiLiveProviderDeps = {}) {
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

    const wsUrl = buildGeminiLiveWsUrl(
      options.token.endpointUrl,
      options.token.token,
    );
    const ws = this.deps.createWebSocket
      ? this.deps.createWebSocket(wsUrl)
      : new WebSocket(wsUrl);
    this.ws = ws;

    this.player = this.deps.createPlayer
      ? this.deps.createPlayer({
          onPlaybackStart: () => {
            if (!this.assistantSpeaking) {
              this.assistantSpeaking = true;
              this.callbacks.onAssistantSpeechStart?.();
            }
          },
          onPlaybackEnd: () => {
            if (this.assistantSpeaking) {
              this.assistantSpeaking = false;
              this.callbacks.onAssistantSpeechEnd?.();
            }
          },
        })
      : new Pcm24kAudioPlayer({
          onPlaybackStart: () => {
            if (!this.assistantSpeaking) {
              this.assistantSpeaking = true;
              this.callbacks.onAssistantSpeechStart?.();
            }
          },
          onPlaybackEnd: () => {
            if (this.assistantSpeaking) {
              this.assistantSpeaking = false;
              this.callbacks.onAssistantSpeechEnd?.();
            }
          },
        });

    const setupTimeoutMs = this.deps.setupTimeoutMs ?? 15_000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const err = new Error("Timed out waiting for Gemini Live setupComplete");
          void this.disconnect();
          reject(err);
        }
      }, setupTimeoutMs);

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      ws.onopen = () => {
        const setupPayload: Record<string, unknown> = {
          model: normalizeGeminiModelName(options.token.model),
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: options.token.voice || "Puck",
                },
              },
            },
          },
          systemInstruction: {
            parts: [{ text: options.systemInstruction }],
          },
          tools: [
            {
              functionDeclarations: formatGeminiFunctionDeclarations(
                options.tools,
              ),
            },
          ],
          sessionResumption: options.resumptionHandle
            ? { handle: options.resumptionHandle }
            : {},
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        };

        if (options.inputMode === "push_to_talk") {
          setupPayload.realtimeInputConfig = {
            automaticActivityDetection: { disabled: true },
          };
        } else {
          setupPayload.realtimeInputConfig = {
            automaticActivityDetection: {
              disabled: false,
              startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
              endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
              prefixPaddingMs: 200,
              silenceDurationMs: 1200,
            },
          };
        }

        this.sendJson({ setup: setupPayload });
      };

      ws.onerror = () => {
        const err = new Error("Gemini Live WebSocket connection error");
        if (!settled) {
          finishReject(err);
        } else {
          this.callbacks.onError?.(err);
        }
      };

      ws.onclose = (event) => {
        const wasClean = this.intentionalClose || event.wasClean;
        if (!settled) {
          finishReject(
            new Error(
              event.reason || `Gemini Live closed before setup (${event.code})`,
            ),
          );
          return;
        }
        this.cleanupAudioOnly();
        if (this.ws === ws) {
          this.ws = null;
        }
        if (!this.intentionalClose) {
          this.callbacks.onDisconnected?.({
            code: event.code,
            reason: event.reason,
            wasClean,
          });
        }
      };

      ws.onmessage = (event) => {
        void this.handleRawMessage(event.data, finishResolve);
      };
    });

    // Start mic streaming once setupComplete has succeeded
    const streamer = this.deps.createStreamer
      ? this.deps.createStreamer()
      : new PcmAudioStreamer();
    this.streamer = streamer;
    streamer.setMuted(this.muted);
    streamer.setGatedClosed(this.inputMode === "push_to_talk" && !this.pushToTalkActive);

    try {
      await streamer.start(
        {
          onPcmChunk: (base64Pcm16, sampleRate) => {
            this.sendJson({
              realtimeInput: {
                audio: {
                  mimeType: `audio/pcm;rate=${sampleRate}`,
                  data: base64Pcm16,
                },
              },
            });
          },
          onLevel: (level) => {
            this.callbacks.onAudioLevel?.(level);
          },
          onSpeechStart: () => {
            this.callbacks.onUserSpeechStart?.();
          },
          onSpeechEnd: () => {
            this.callbacks.onUserSpeechEnd?.();
          },
        },
        {
          deviceId: options.micDeviceId,
          targetSampleRate: GEMINI_INPUT_SAMPLE_RATE,
        },
      );
    } catch (err) {
      await this.disconnect();
      throw err instanceof Error ? err : new Error(String(err));
    }

    this.callbacks.onConnected?.();
  }

  private async handleRawMessage(
    data: unknown,
    onSetupComplete: () => void,
  ): Promise<void> {
    let text = "";
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof Blob) {
      text = await data.text();
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else {
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if ("setupComplete" in msg) {
      onSetupComplete();
      return;
    }

    const resumption = msg.sessionResumptionUpdate as
      | { newHandle?: string; resumable?: boolean }
      | undefined;
    if (resumption?.newHandle) {
      this.callbacks.onSessionResumptionHandle?.(resumption.newHandle);
    }

    if ("goAway" in msg) {
      this.callbacks.onDisconnected?.({
        reason: "Gemini Live server requested reconnect (goAway)",
        wasClean: false,
        goAway: true,
      });
      return;
    }

    const toolCall = msg.toolCall as
      | {
          functionCalls?: Array<{
            id?: string;
            name?: string;
            args?: Record<string, unknown>;
          }>;
        }
      | undefined;
    if (toolCall?.functionCalls && Array.isArray(toolCall.functionCalls)) {
      for (const fc of toolCall.functionCalls) {
        if (!fc.name) continue;
        const callId = fc.id || `gemini-call-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        void this.callbacks.onToolCall?.({
          callId,
          name: fc.name,
          args: fc.args && typeof fc.args === "object" ? fc.args : {},
        });
      }
    }

    const serverContent = msg.serverContent as
      | {
          interrupted?: boolean;
          turnComplete?: boolean;
          inputTranscription?: { text?: string };
          outputTranscription?: { text?: string };
          modelTurn?: {
            parts?: Array<{
              text?: string;
              inlineData?: { mimeType?: string; data?: string };
            }>;
          };
        }
      | undefined;

    if (!serverContent) return;

    if (serverContent.interrupted) {
      this.player?.clear();
      if (this.assistantSpeaking) {
        this.assistantSpeaking = false;
        this.callbacks.onAssistantSpeechEnd?.();
      }
    }

    if (typeof serverContent.inputTranscription?.text === "string" && serverContent.inputTranscription.text.length > 0) {
      this.callbacks.onTranscript?.({
        role: "user",
        text: serverContent.inputTranscription.text,
        isFinal: false,
      });
    }

    if (typeof serverContent.outputTranscription?.text === "string" && serverContent.outputTranscription.text.length > 0) {
      this.callbacks.onTranscript?.({
        role: "assistant",
        text: serverContent.outputTranscription.text,
        isFinal: false,
      });
    }

    const parts = serverContent.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (
          part.inlineData?.data &&
          (!part.inlineData.mimeType ||
            part.inlineData.mimeType.startsWith("audio/pcm"))
        ) {
          this.player?.enqueueBase64(part.inlineData.data);
        }
      }
    }

    if (serverContent.turnComplete) {
      if (this.assistantSpeaking) {
        this.assistantSpeaking = false;
        this.callbacks.onAssistantSpeechEnd?.();
      }
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.streamer?.setMuted(muted);
  }

  setPushToTalkActive(active: boolean): void {
    const prev = this.pushToTalkActive;
    this.pushToTalkActive = active;
    if (this.inputMode === "push_to_talk") {
      this.streamer?.setGatedClosed(!active);
      if (active && !prev) {
        this.sendJson({ realtimeInput: { activityStart: {} } });
        this.callbacks.onUserSpeechStart?.();
      } else if (!active && prev) {
        this.sendJson({ realtimeInput: { activityEnd: {} } });
        this.callbacks.onUserSpeechEnd?.();
      }
    }
  }

  sendToolResponse(callId: string, toolName: string, result: unknown): void {
    this.sendJson({
      toolResponse: {
        functionResponses: [
          {
            id: callId,
            name: toolName,
            response: { result },
          },
        ],
      },
    });
  }

  sendTextContext(
    text: string,
    options?: { triggerResponse?: boolean; interrupt?: boolean },
  ): void {
    if (options?.interrupt) {
      this.interrupt();
    }
    this.sendJson({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text }],
          },
        ],
        turnComplete: options?.triggerResponse !== false,
      },
    });
  }

  interrupt(): void {
    this.player?.clear();
    if (this.assistantSpeaking) {
      this.assistantSpeaking = false;
      this.callbacks.onAssistantSpeechEnd?.();
    }
  }

  async disconnect(): Promise<void> {
    this.intentionalClose = true;
    this.cleanupAudioOnly();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (
          ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING
        ) {
          ws.close(1000, "client disconnect");
        }
      } catch {
        // ignore close errors
      }
    }
    this.assistantSpeaking = false;
  }

  private cleanupAudioOnly(): void {
    if (this.streamer) {
      this.streamer.stop();
      this.streamer = null;
    }
    if (this.player) {
      this.player.dispose();
      this.player = null;
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing socket
    }
  }
}
