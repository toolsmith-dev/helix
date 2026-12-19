import type {
  VoiceLiveConfig,
  VoiceLiveInputMode,
  VoiceLiveProviderKind,
  VoiceLiveSessionToken,
  VoiceLiveToolResult,
  VoiceLiveUiAction,
} from "../types";

export type VoiceLiveState =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "sleeping"
  | "error";

export interface VoiceLiveToolDeclaration {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

export interface VoiceLiveToolCallRequest {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

export interface VoiceLiveTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  timestamp: number;
  toolName?: string;
  confirmationRequired?: boolean;
}

export interface VoiceLivePendingConfirmation {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  actionSummary: string;
  message: string;
  data?: unknown;
  createdAt: number;
}

export interface RealtimeProviderConnectOptions {
  token: VoiceLiveSessionToken;
  systemInstruction: string;
  tools: VoiceLiveToolDeclaration[];
  inputMode: VoiceLiveInputMode;
  micDeviceId?: string;
  resumptionHandle?: string | null;
}

export interface RealtimeProviderCallbacks {
  onConnected?: () => void;
  onDisconnected?: (reason?: {
    code?: number;
    reason?: string;
    wasClean?: boolean;
    goAway?: boolean;
  }) => void;
  onAudioLevel?: (level: number) => void;
  onUserSpeechStart?: () => void;
  onUserSpeechEnd?: () => void;
  onAssistantSpeechStart?: () => void;
  onAssistantSpeechEnd?: () => void;
  onTranscript?: (entry: {
    role: "user" | "assistant";
    text: string;
    isFinal?: boolean;
  }) => void;
  onToolCall?: (call: VoiceLiveToolCallRequest) => void | Promise<void>;
  onSessionResumptionHandle?: (handle: string) => void;
  onError?: (error: Error) => void;
}

export interface RealtimeVoiceProvider {
  readonly kind: VoiceLiveProviderKind;
  connect(
    options: RealtimeProviderConnectOptions,
    callbacks: RealtimeProviderCallbacks,
  ): Promise<void>;
  disconnect(): Promise<void>;
  setMuted(muted: boolean): void;
  setInputMode?(mode: VoiceLiveInputMode): void | Promise<void>;
  setPushToTalkActive(active: boolean): void;
  sendToolResponse(callId: string, toolName: string, result: unknown): void;
  sendTextContext(
    text: string,
    options?: { triggerResponse?: boolean; interrupt?: boolean },
  ): void;
  interrupt(): void;
}

export interface VoiceLiveSnapshot {
  state: VoiceLiveState;
  provider: VoiceLiveProviderKind;
  model: string;
  voice: string;
  inputMode: VoiceLiveInputMode;
  muted: boolean;
  pushToTalkActive: boolean;
  audioLevel: number;
  runningSessionCount: number;
  pendingConfirmations: VoiceLivePendingConfirmation[];
  transcript: VoiceLiveTranscriptEntry[];
  lastError: string | null;
  lastStatusNote: string | null;
  resumptionHandle: string | null;
  config: VoiceLiveConfig | null;
}

export interface VoiceLiveToolExecutionEvent {
  call: VoiceLiveToolCallRequest;
  result: VoiceLiveToolResult;
}

export type VoiceLiveUiActionHandler = (action: VoiceLiveUiAction) => void | Promise<void>;
