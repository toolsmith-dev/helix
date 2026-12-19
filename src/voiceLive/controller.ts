import {
  createVoiceLiveSessionToken,
  executeVoiceLiveTool,
  getVoiceLiveConfig,
  listActiveSessions,
} from "../api";
import type { AppShellControlContext } from "../appControl";
import { backendListen } from "../backend";
import type {
  ActiveSessionsSummary,
  CreateVoiceLiveTokenRequest,
  PermissionRequestEvent,
  TeamworkRun,
  VoiceLiveConfig,
  VoiceLiveInputMode,
  VoiceLiveProviderKind,
  VoiceLiveSessionToken,
  VoiceLiveToolResult,
  VoiceLiveUiAction,
} from "../types";
import { GeminiLiveProvider } from "./geminiLiveProvider";
import { OpenAIRealtimeProvider } from "./openaiRealtimeProvider";
import {
  VOICE_LIVE_TOOL_DECLARATIONS,
  applyVoiceLiveUiAction,
  buildVoiceLiveSystemInstruction,
} from "./tools";
import type {
  RealtimeVoiceProvider,
  VoiceLivePendingConfirmation,
  VoiceLiveSnapshot,
  VoiceLiveState,
  VoiceLiveToolCallRequest,
  VoiceLiveTranscriptEntry,
  VoiceLiveUiActionHandler,
} from "./types";

type UnlistenFn = () => void;

export interface PromptUpdateEventPayload {
  session_id?: string;
  type?: string;
  toolCallId?: string;
  name?: string;
  title?: string;
  status?: string;
  output?: string;
  stop_reason?: string;
  message?: string;
  error?: string;
}

export interface AcpErrorEventPayload {
  sessionId?: string;
  session_id?: string;
  error?: string;
  message?: string;
}

export interface VoiceLiveControllerDeps {
  getConfig?: () => Promise<VoiceLiveConfig>;
  createSessionToken?: (
    req?: CreateVoiceLiveTokenRequest,
  ) => Promise<VoiceLiveSessionToken>;
  executeTool?: (
    toolName: string,
    args?: Record<string, unknown>,
  ) => Promise<VoiceLiveToolResult>;
  listActiveSessions?: () => Promise<ActiveSessionsSummary>;
  listen?: <T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ) => Promise<UnlistenFn>;
  createProvider?: (kind: VoiceLiveProviderKind) => RealtimeVoiceProvider;
  getAppControlContext?: () => AppShellControlContext | null | undefined;
  onUiAction?: VoiceLiveUiActionHandler;
  now?: () => number;
  idleCheckIntervalMs?: number;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
}

const DEFAULT_CONFIG: VoiceLiveConfig = {
  enabled: false,
  provider: "gemini",
  model: "gemini-2.5-flash-native-audio-preview-09-2025",
  voice: "Puck",
  geminiSecretName: "GEMINI_API_KEY",
  openaiSecretName: "OPENAI_API_KEY",
  proactiveEvents: {
    permissions: true,
    questions: true,
    completions: true,
    errors: true,
    toolChatter: false,
  },
  idleTimeoutSeconds: 300,
  inputMode: "continuous",
};

const MAX_TRANSCRIPT_ENTRIES = 100;

function isTeamworkWorkingStatus(status: string | undefined): boolean {
  const s = (status ?? "").toLowerCase();
  return s === "planning" || s === "running" || s === "synthesizing";
}

function truncateText(text: string, maxLen = 180): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}...`;
}

export class VoiceLiveController {
  private readonly deps: VoiceLiveControllerDeps;
  private readonly listeners = new Set<(snapshot: VoiceLiveSnapshot) => void>();
  private readonly audioLevelListeners = new Set<(level: number) => void>();
  private lastAudioLevelEmitAt = 0;

  private state: VoiceLiveState = "idle";
  private config: VoiceLiveConfig = { ...DEFAULT_CONFIG };
  private provider: RealtimeVoiceProvider | null = null;
  private muted = false;
  private pushToTalkActive = false;
  private audioLevel = 0;
  private lastError: string | null = null;
  private lastStatusNote: string | null = null;
  private resumptionHandle: string | null = null;
  private micDeviceId: string | undefined = undefined;

  private transcript: VoiceLiveTranscriptEntry[] = [];
  private streamingEntryId: string | null = null;
  private streamingRole: "user" | "assistant" | null = null;
  private pendingConfirmations: VoiceLivePendingConfirmation[] = [];
  private runningSessionIds = new Set<string>();
  private unlisteners: UnlistenFn[] = [];

  private lastActivityAt = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private disposed = false;

  // Deduplication sets/maps
  private seenPermissionIds = new Set<string>();
  private seenQuestionIds = new Set<string>();
  private seenToolChatterKeys = new Set<string>();
  private seenTeamworkTerminalKeys = new Set<string>();
  private recentUiActions = new Map<string, number>();
  private recentSessionErrors = new Map<string, number>();

  constructor(deps: VoiceLiveControllerDeps = {}) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  subscribe(listener: (snapshot: VoiceLiveSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeAudioLevel(listener: (level: number) => void): () => void {
    this.audioLevelListeners.add(listener);
    listener(this.audioLevel);
    return () => {
      this.audioLevelListeners.delete(listener);
    };
  }

  private emitAudioLevel(level: number, force = false): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 0));
    const now = this.now();
    const changed = Math.abs(clamped - this.audioLevel) >= 0.01;
    if (!force) {
      if (!changed && clamped === 0) return;
      if (now - this.lastAudioLevelEmitAt < 66) return;
    }
    this.audioLevel = clamped;
    this.lastAudioLevelEmitAt = now;
    for (const listener of this.audioLevelListeners) {
      try {
        listener(clamped);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  getSnapshot(): VoiceLiveSnapshot {
    return {
      state: this.state,
      provider: this.config.provider,
      model: this.config.model,
      voice: this.config.voice,
      inputMode: this.config.inputMode,
      muted: this.muted,
      pushToTalkActive: this.pushToTalkActive,
      audioLevel: this.audioLevel,
      runningSessionCount: this.runningSessionIds.size,
      pendingConfirmations: [...this.pendingConfirmations],
      transcript: [...this.transcript],
      lastError: this.lastError,
      lastStatusNote: this.lastStatusNote,
      resumptionHandle: this.resumptionHandle,
      config: {
        ...this.config,
        proactiveEvents: { ...this.config.proactiveEvents },
      },
    };
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private setState(next: VoiceLiveState, note?: string | null): void {
    this.state = next;
    if (note !== undefined) {
      this.lastStatusNote = note;
    }
    this.emitSnapshot();
  }

  private finalizeStreamingTranscript(role?: "user" | "assistant"): void {
    if (!this.streamingEntryId) return;
    if (role && this.streamingRole !== role) return;
    this.streamingEntryId = null;
    this.streamingRole = null;
  }

  private appendTranscript(
    entry: Omit<VoiceLiveTranscriptEntry, "id" | "timestamp">,
  ): void {
    this.finalizeStreamingTranscript();
    const next: VoiceLiveTranscriptEntry = {
      ...entry,
      id: `vl-${this.now()}-${Math.random().toString(16).slice(2, 8)}`,
      timestamp: this.now(),
    };
    this.transcript = [...this.transcript.slice(-(MAX_TRANSCRIPT_ENTRIES - 1)), next];
    this.emitSnapshot();
  }

  private handleProviderTranscript(entry: {
    role: "user" | "assistant";
    text: string;
    isFinal?: boolean;
  }): void {
    const raw = entry.text;
    if (!raw || raw.trim().length === 0) return;

    const isFinal = entry.isFinal === true;
    const last = this.transcript[this.transcript.length - 1];
    const canCoalesce =
      Boolean(this.streamingEntryId) &&
      this.streamingRole === entry.role &&
      last?.id === this.streamingEntryId &&
      last?.role === entry.role;

    if (canCoalesce && last) {
      const mergedText = isFinal ? raw.trim() : `${last.text}${raw}`;
      const updated: VoiceLiveTranscriptEntry = {
        ...last,
        text: mergedText,
        timestamp: this.now(),
      };
      this.transcript = [...this.transcript.slice(0, -1), updated];
      if (isFinal) {
        this.finalizeStreamingTranscript();
      }
      this.emitSnapshot();
      return;
    }

    this.finalizeStreamingTranscript();
    const id = `vl-${this.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const next: VoiceLiveTranscriptEntry = {
      id,
      role: entry.role,
      text: isFinal ? raw.trim() : raw.trimStart(),
      timestamp: this.now(),
    };
    this.transcript = [...this.transcript.slice(-(MAX_TRANSCRIPT_ENTRIES - 1)), next];
    if (!isFinal) {
      this.streamingEntryId = id;
      this.streamingRole = entry.role;
    }
    this.emitSnapshot();
  }

  private markActivity(): void {
    this.lastActivityAt = this.now();
  }

  updateConfig(config: VoiceLiveConfig): void {
    this.config = {
      ...config,
      proactiveEvents: { ...config.proactiveEvents },
    };
    this.emitSnapshot();
  }

  async start(options?: {
    config?: VoiceLiveConfig;
    micDeviceId?: string;
    resume?: boolean;
  }): Promise<void> {
    this.disposed = false;
    this.clearReconnectTimer();
    this.lastError = null;
    this.micDeviceId = options?.micDeviceId;

    if (options?.config) {
      this.config = {
        ...options.config,
        proactiveEvents: { ...options.config.proactiveEvents },
      };
    } else {
      const fetchConfig = this.deps.getConfig ?? getVoiceLiveConfig;
      this.config = await fetchConfig();
    }

    if (!options?.resume) {
      this.resumptionHandle = null;
      this.reconnectAttempts = 0;
    }

    this.setState("connecting", "Connecting to voice provider...");

    try {
      await this.ensureHelixEventSubscriptions();
      await this.seedRunningSessions();
      await this.connectProvider(options?.resume ? this.resumptionHandle : null);

      this.reconnectAttempts = 0;
      this.markActivity();
      this.startIdleWatchdog();
      this.setState("listening", "Listening");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      await this.disconnectProviderOnly();
      this.stopIdleWatchdog();
      this.setState("error", msg);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  async wake(): Promise<void> {
    await this.start({
      config: this.config,
      micDeviceId: this.micDeviceId,
      resume: Boolean(this.resumptionHandle && this.config.provider === "gemini"),
    });
  }

  async sleep(reason = "Voice controller sleeping"): Promise<void> {
    this.clearReconnectTimer();
    this.stopIdleWatchdog();
    await this.disconnectProviderOnly();
    this.emitAudioLevel(0, true);
    this.pushToTalkActive = false;
    this.appendTranscript({
      role: "system",
      text: reason,
    });
    this.setState("sleeping", reason);
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.clearReconnectTimer();
    this.stopIdleWatchdog();
    await this.disconnectProviderOnly();
    this.teardownHelixEventSubscriptions();
    this.emitAudioLevel(0, true);
    this.pushToTalkActive = false;
    this.resumptionHandle = null;
    this.pendingConfirmations = [];
    this.runningSessionIds.clear();
    this.lastError = null;
    this.setState("idle", null);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.provider?.setMuted(muted);
    this.emitSnapshot();
  }

  async setInputMode(mode: VoiceLiveInputMode): Promise<void> {
    if (this.config.inputMode === mode) return;
    this.config = {
      ...this.config,
      inputMode: mode,
    };
    this.pushToTalkActive = false;
    this.emitSnapshot();

    const isActive =
      this.provider !== null &&
      (this.state === "listening" || this.state === "speaking");
    if (!isActive || !this.provider) return;

    if (typeof this.provider.setInputMode === "function") {
      await this.provider.setInputMode(mode);
      return;
    }

    // Providers like Gemini Live configure automaticActivityDetection at setup time,
    // so reconnect cleanly (preserving session resumption handle) with the new mode.
    this.setState(
      "connecting",
      mode === "push_to_talk"
        ? "Switching to Push-to-Talk..."
        : "Switching to hands-free listening...",
    );
    try {
      await this.disconnectProviderOnly();
      await this.connectProvider(this.resumptionHandle);
      this.markActivity();
      this.setState("listening", "Listening");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      await this.disconnectProviderOnly();
      this.stopIdleWatchdog();
      this.setState("error", msg);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  setPushToTalkActive(active: boolean): void {
    this.pushToTalkActive = active;
    if (active) {
      this.markActivity();
    }
    this.provider?.setPushToTalkActive(active);
    this.emitSnapshot();
  }

  interrupt(): void {
    this.markActivity();
    this.provider?.interrupt();
    if (this.state === "speaking") {
      this.setState("listening", "Listening");
    }
  }

  /**
   * Optional helper allowing UI confirmation buttons to directly confirm or
   * deny a pending guardrailed action without waiting for another voice turn.
   */
  async confirmPendingAction(callId: string, approved: boolean): Promise<VoiceLiveToolResult | null> {
    const pending = this.pendingConfirmations.find((p) => p.callId === callId);
    if (!pending) return null;

    this.pendingConfirmations = this.pendingConfirmations.filter(
      (p) => p.callId !== callId,
    );
    this.emitSnapshot();

    if (!approved) {
      this.appendTranscript({
        role: "system",
        text: `Cancelled: ${pending.actionSummary}`,
      });
      this.provider?.sendTextContext(
        `[Helix Event] User declined confirmation for ${pending.toolName}: ${pending.actionSummary}. Do not execute it.`,
        { triggerResponse: true },
      );
      return null;
    }

    const executeTool = this.deps.executeTool ?? executeVoiceLiveTool;
    const result = await executeTool(pending.toolName, {
      ...pending.args,
      confirmed: true,
    });
    this.markActivity();
    if (result.ok && result.uiAction) {
      this.dispatchUiAction(result.uiAction);
    }
    this.appendTranscript({
      role: "tool",
      toolName: pending.toolName,
      text: result.ok
        ? `Confirmed and executed ${pending.toolName}`
        : result.error || result.message || `${pending.toolName} failed`,
    });
    this.provider?.sendTextContext(
      `[Helix Event] User confirmed ${pending.toolName} (${pending.actionSummary}). Result: ${JSON.stringify(result)}`,
      { triggerResponse: true },
    );
    return result;
  }

  private async connectProvider(resumptionHandle: string | null): Promise<void> {
    const createToken =
      this.deps.createSessionToken ?? createVoiceLiveSessionToken;
    const token = await createToken({
      provider: this.config.provider,
      model: this.config.model,
      voice: this.config.voice,
    });

    const provider = this.deps.createProvider
      ? this.deps.createProvider(token.provider)
      : token.provider === "openai"
        ? new OpenAIRealtimeProvider()
        : new GeminiLiveProvider();

    this.provider = provider;
    provider.setMuted(this.muted);

    const ctx = this.deps.getAppControlContext?.();
    const focusedSessionId = ctx?.getFocusedSessionId() ?? null;
    const focusedSession = focusedSessionId
      ? ctx?.getOpenSessions().find((s) => s.id === focusedSessionId) ??
        ctx?.getAllSessions().find((s) => s.id === focusedSessionId)
      : undefined;
    const selectedProjectId = ctx?.getSelectedProjectId() ?? null;
    const selectedProject = selectedProjectId
      ? ctx?.getProjects().find((p) => p.id === selectedProjectId)
      : undefined;

    const projects = (ctx?.getProjects() ?? []).map((p) => ({
      id: p.id,
      name: p.name,
    }));

    const systemInstruction = buildVoiceLiveSystemInstruction({
      focusedSessionId,
      focusedSessionTitle: focusedSession?.title ?? null,
      selectedProjectName: selectedProject?.name ?? null,
      projects,
    });

    await provider.connect(
      {
        token,
        systemInstruction,
        tools: VOICE_LIVE_TOOL_DECLARATIONS,
        inputMode: this.config.inputMode,
        micDeviceId: this.micDeviceId,
        resumptionHandle,
      },
      {
        onConnected: () => {
          this.markActivity();
        },
        onAudioLevel: (level) => {
          this.emitAudioLevel(level);
        },
        onUserSpeechStart: () => {
          this.markActivity();
          if (this.state === "speaking") {
            this.setState("listening", "Listening");
          }
        },
        onUserSpeechEnd: () => {
          this.markActivity();
          this.finalizeStreamingTranscript("user");
        },
        onAssistantSpeechStart: () => {
          this.markActivity();
          this.finalizeStreamingTranscript("user");
          if (this.state === "listening" || this.state === "connecting") {
            this.setState("speaking", "Speaking");
          }
        },
        onAssistantSpeechEnd: () => {
          this.markActivity();
          this.finalizeStreamingTranscript("assistant");
          if (this.state === "speaking") {
            this.setState("listening", "Listening");
          }
        },
        onTranscript: (entry) => {
          this.markActivity();
          this.handleProviderTranscript(entry);
        },
        onToolCall: (call) => {
          void this.handleToolCall(call);
        },
        onSessionResumptionHandle: (handle) => {
          this.resumptionHandle = handle;
          this.emitSnapshot();
        },
        onError: (err) => {
          this.lastError = err.message;
          this.emitSnapshot();
        },
        onDisconnected: (info) => {
          this.handleUnexpectedDisconnect(info);
        },
      },
    );
  }

  private handleUnexpectedDisconnect(info?: {
    code?: number;
    reason?: string;
    wasClean?: boolean;
    goAway?: boolean;
  }): void {
    if (
      this.disposed ||
      this.state === "idle" ||
      this.state === "sleeping"
    ) {
      return;
    }

    const maxAttempts = this.deps.maxReconnectAttempts ?? 3;
    if (this.reconnectAttempts >= maxAttempts) {
      this.lastError =
        info?.reason || "Voice live session disconnected unexpectedly";
      this.stopIdleWatchdog();
      this.setState("error", this.lastError);
      return;
    }

    this.reconnectAttempts += 1;
    const delayMs = this.deps.reconnectDelayMs ?? 1500;
    this.setState(
      "connecting",
      info?.goAway
        ? "Resuming live voice session..."
        : `Reconnecting (${this.reconnectAttempts}/${maxAttempts})...`,
    );

    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.state === "idle" || this.state === "sleeping") {
        return;
      }
      void this.reconnectActiveSession();
    }, delayMs);
  }

  private async reconnectActiveSession(): Promise<void> {
    try {
      await this.disconnectProviderOnly();
      await this.connectProvider(this.resumptionHandle);
      this.reconnectAttempts = 0;
      this.markActivity();
      this.setState("listening", "Reconnected");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.handleUnexpectedDisconnect({ reason: msg, wasClean: false });
    }
  }

  private async handleToolCall(call: VoiceLiveToolCallRequest): Promise<void> {
    this.markActivity();
    const executeTool = this.deps.executeTool ?? executeVoiceLiveTool;

    let result: VoiceLiveToolResult;
    try {
      result = await executeTool(call.name, call.args);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      result = {
        ok: false,
        tool: call.name,
        confirmationRequired: false,
        error: errorMsg,
      };
    }

    if (result.confirmationRequired) {
      const actionSummary =
        result.actionSummary || `Execute ${call.name}`;
      const message =
        result.message ||
        `Explicit user confirmation is required before executing '${call.name}'.`;

      this.pendingConfirmations = [
        ...this.pendingConfirmations.filter(
          (p) => !(p.toolName === call.name && p.actionSummary === actionSummary),
        ),
        {
          callId: call.callId,
          toolName: call.name,
          args: call.args,
          actionSummary,
          message,
          data: result.data,
          createdAt: this.now(),
        },
      ];
      this.appendTranscript({
        role: "tool",
        toolName: call.name,
        text: `Confirmation needed: ${actionSummary}`,
        confirmationRequired: true,
      });
    } else if (result.ok) {
      // Clear any pending confirmation for this tool once confirmed & executed
      this.pendingConfirmations = this.pendingConfirmations.filter(
        (p) => p.toolName !== call.name,
      );
      if (result.uiAction) {
        this.dispatchUiAction(result.uiAction);
      }
      this.appendTranscript({
        role: "tool",
        toolName: call.name,
        text: formatToolExecutionSummary(call.name, result.data),
      });
    } else {
      this.appendTranscript({
        role: "tool",
        toolName: call.name,
        text: `${call.name} error: ${result.error || result.message || "failed"}`,
      });
    }

    this.provider?.sendToolResponse(call.callId, call.name, result);
  }

  private dispatchUiAction(uiAction: VoiceLiveUiAction): void {
    const dedupeKey = JSON.stringify(uiAction);
    const now = this.now();
    const prev = this.recentUiActions.get(dedupeKey);
    if (prev !== undefined && now - prev < 1500) {
      return;
    }
    this.recentUiActions.set(dedupeKey, now);
    if (this.recentUiActions.size > 32) {
      for (const [k, ts] of this.recentUiActions) {
        if (now - ts >= 5000) this.recentUiActions.delete(k);
      }
    }

    if (this.deps.onUiAction) {
      void this.deps.onUiAction(uiAction);
      return;
    }
    const ctx = this.deps.getAppControlContext?.();
    if (ctx) {
      applyVoiceLiveUiAction(uiAction, ctx);
    }
  }

  // -------------------------------------------------------------------------
  // Proactive Helix Event Subscriptions & Smart Filtering
  // -------------------------------------------------------------------------

  private async seedRunningSessions(): Promise<void> {
    const fetchActive = this.deps.listActiveSessions ?? listActiveSessions;
    try {
      const summary = await fetchActive();
      this.runningSessionIds.clear();
      for (const id of summary.promptSessionIds ?? []) {
        this.runningSessionIds.add(id);
      }
      for (const id of summary.teamworkSessionIds ?? []) {
        this.runningSessionIds.add(id);
      }
      this.emitSnapshot();
    } catch {
      // ignore if unsupported or offline
    }
  }

  private async ensureHelixEventSubscriptions(): Promise<void> {
    if (this.unlisteners.length > 0) return;

    const listenFn = this.deps.listen ?? backendListen;

    const u1 = await listenFn<PermissionRequestEvent>(
      "acp-permission-request",
      (evt) => {
        this.handlePermissionEvent(evt.payload);
      },
    );

    const u2 = await listenFn<PromptUpdateEventPayload>(
      "prompt-update",
      (evt) => {
        this.handlePromptUpdateEvent(evt.payload);
      },
    );

    const u3 = await listenFn<AcpErrorEventPayload>("acp-error", (evt) => {
      this.handleAcpErrorEvent(evt.payload);
    });

    const u4 = await listenFn<TeamworkRun>("teamwork:run_updated", (evt) => {
      this.handleTeamworkRunEvent(evt.payload);
    });

    const u5 = await listenFn<VoiceLiveUiAction>(
      "voice-live-ui-action",
      (evt) => {
        if (evt.payload) {
          this.dispatchUiAction(evt.payload);
        }
      },
    );

    this.unlisteners = [u1, u2, u3, u4, u5];
  }

  private teardownHelixEventSubscriptions(): void {
    for (const unlisten of this.unlisteners) {
      try {
        unlisten();
      } catch {
        // ignore
      }
    }
    this.unlisteners = [];
    this.seenPermissionIds.clear();
    this.seenQuestionIds.clear();
    this.seenToolChatterKeys.clear();
    this.seenTeamworkTerminalKeys.clear();
    this.recentSessionErrors.clear();
  }

  private canInjectProactiveEvent(): boolean {
    return (
      this.provider !== null &&
      (this.state === "listening" || this.state === "speaking")
    );
  }

  private injectProactiveEvent(
    text: string,
    options: { triggerResponse: boolean; interrupt?: boolean },
  ): void {
    if (!this.canInjectProactiveEvent()) return;
    this.markActivity();
    this.provider?.sendTextContext(text, options);
  }

  private handlePermissionEvent(payload: PermissionRequestEvent | undefined): void {
    if (!payload?.requestId) return;
    if (!this.config.proactiveEvents.permissions) return;
    if (this.seenPermissionIds.has(payload.requestId)) return;
    this.seenPermissionIds.add(payload.requestId);

    const toolLabel = payload.toolName || payload.title || "a tool";
    const summary = `[Helix Event — Permission Request] Session ${payload.sessionId} is asking permission to run "${toolLabel}" (requestId: ${payload.requestId}). Alert the user immediately and ask if they want to allow or deny it.`;
    this.injectProactiveEvent(summary, { triggerResponse: true });
  }

  private handlePromptUpdateEvent(
    payload: PromptUpdateEventPayload | undefined,
  ): void {
    if (!payload?.session_id || !payload.type) return;
    const sid = payload.session_id;

    // Maintain running session set for idle auto-sleep gating
    if (
      payload.type === "turnStarted" ||
      payload.type === "delta" ||
      payload.type === "thoughtDelta" ||
      payload.type === "toolCall" ||
      payload.type === "plan"
    ) {
      if (!this.runningSessionIds.has(sid)) {
        this.runningSessionIds.add(sid);
        this.emitSnapshot();
      }
    } else if (payload.type === "stop" || payload.type === "error") {
      if (this.runningSessionIds.delete(sid)) {
        this.emitSnapshot();
      }
    }

    // 1. Agent ask_question tool calls -> immediate when questions toggle is on
    if (payload.type === "toolCall") {
      const nameLower = (payload.name ?? "").toLowerCase();
      const titleLower = (payload.title ?? "").toLowerCase();
      const isAskQuestion =
        nameLower === "ask_question" || titleLower === "ask_question";

      if (isAskQuestion) {
        if (!this.config.proactiveEvents.questions) return;
        const qKey = payload.toolCallId || `${sid}:ask_question:${payload.output ?? ""}`;
        if (this.seenQuestionIds.has(qKey)) return;
        this.seenQuestionIds.add(qKey);

        const detail = payload.output
          ? ` Details: ${truncateText(payload.output, 220)}`
          : "";
        this.injectProactiveEvent(
          `[Helix Event — Agent Question] The agent in session ${sid} is asking the user a question.${detail} Let the user know right away so they can answer.`,
          { triggerResponse: true },
        );
        return;
      }

      // 2. Normal tool chatter -> silent unless explicitly enabled
      if (!this.config.proactiveEvents.toolChatter) return;
      const chatterKey = `${sid}:${payload.toolCallId ?? payload.name ?? payload.title ?? ""}:${payload.status ?? ""}`;
      if (this.seenToolChatterKeys.has(chatterKey)) return;
      this.seenToolChatterKeys.add(chatterKey);

      const label = payload.title || payload.name || "tool";
      const status = payload.status ? ` (${payload.status})` : "";
      this.injectProactiveEvent(
        `[Helix Event — Tool Activity] Session ${sid}: ${label}${status}.`,
        { triggerResponse: false },
      );
      return;
    }

    // 3. Session completion -> brief summary when completions toggle is on
    if (payload.type === "stop") {
      if (!this.config.proactiveEvents.completions) return;
      const reason = payload.stop_reason ? ` (${payload.stop_reason})` : "";
      this.injectProactiveEvent(
        `[Helix Event — Session Completed] The agent turn in session ${sid} finished${reason}. Give the user a brief one-sentence heads-up.`,
        { triggerResponse: true },
      );
      return;
    }

    // 4. Session error -> brief summary when errors toggle is on
    if (payload.type === "error") {
      if (!this.config.proactiveEvents.errors) return;
      const errText = truncateText(
        payload.message || payload.error || "Unknown agent error",
      );
      if (this.isDuplicateSessionError(sid, errText)) return;
      this.injectProactiveEvent(
        `[Helix Event — Session Error] Session ${sid} encountered an error: ${errText}. Briefly inform the user.`,
        { triggerResponse: true },
      );
    }
  }

  private isDuplicateSessionError(sid: string, errText: string): boolean {
    const key = `${sid}:${errText}`;
    const now = this.now();
    const prev = this.recentSessionErrors.get(key);
    if (prev !== undefined && now - prev < 2000) {
      return true;
    }
    this.recentSessionErrors.set(key, now);
    if (this.recentSessionErrors.size > 32) {
      for (const [k, ts] of this.recentSessionErrors) {
        if (now - ts >= 5000) this.recentSessionErrors.delete(k);
      }
    }
    return false;
  }

  private handleAcpErrorEvent(payload: AcpErrorEventPayload | undefined): void {
    if (!payload) return;
    const sid = payload.sessionId || payload.session_id || "unknown";
    if (this.runningSessionIds.delete(sid)) {
      this.emitSnapshot();
    }
    if (!this.config.proactiveEvents.errors) return;
    const errText = truncateText(
      payload.error || payload.message || "Unknown ACP error",
    );
    if (this.isDuplicateSessionError(sid, errText)) return;
    this.injectProactiveEvent(
      `[Helix Event — Session Error] Session ${sid} reported an error: ${errText}. Briefly inform the user.`,
      { triggerResponse: true },
    );
  }

  private handleTeamworkRunEvent(run: TeamworkRun | undefined): void {
    if (!run?.session_id) return;
    const working = isTeamworkWorkingStatus(run.status);
    let changed = false;
    if (working) {
      if (!this.runningSessionIds.has(run.session_id)) {
        this.runningSessionIds.add(run.session_id);
        changed = true;
      }
    } else if (this.runningSessionIds.delete(run.session_id)) {
      changed = true;
    }
    if (changed) {
      this.emitSnapshot();
    }

    const status = (run.status ?? "").toLowerCase();
    const termKey = `${run.id}:${status}`;
    if (this.seenTeamworkTerminalKeys.has(termKey)) return;

    if (status === "completed" && this.config.proactiveEvents.completions) {
      this.seenTeamworkTerminalKeys.add(termKey);
      this.injectProactiveEvent(
        `[Helix Event — Teamwork Completed] Teamwork run in session ${run.session_id} completed. Give the user a brief update.`,
        { triggerResponse: true },
      );
    } else if (status === "failed" && this.config.proactiveEvents.errors) {
      this.seenTeamworkTerminalKeys.add(termKey);
      const err = run.error ? `: ${truncateText(run.error)}` : "";
      this.injectProactiveEvent(
        `[Helix Event — Teamwork Failed] Teamwork run in session ${run.session_id} failed${err}. Briefly inform the user.`,
        { triggerResponse: true },
      );
    }
  }

  // -------------------------------------------------------------------------
  // Idle Auto-Sleep Timer
  // -------------------------------------------------------------------------

  private startIdleWatchdog(): void {
    this.stopIdleWatchdog();
    const intervalMs = this.deps.idleCheckIntervalMs ?? 1000;
    this.idleTimer = setInterval(() => {
      this.checkIdleAutoSleep();
    }, intervalMs);
  }

  private stopIdleWatchdog(): void {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private checkIdleAutoSleep(): void {
    if (this.state !== "listening") return;
    // Stay awake while any agent is actively running
    if (this.runningSessionIds.size > 0) {
      this.markActivity();
      return;
    }
    const timeoutMs = Math.max(30, this.config.idleTimeoutSeconds) * 1000;
    if (this.now() - this.lastActivityAt >= timeoutMs) {
      void this.sleep("Auto-slept after inactivity");
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async disconnectProviderOnly(): Promise<void> {
    const provider = this.provider;
    this.provider = null;
    if (provider) {
      await provider.disconnect();
    }
  }
}

function formatToolExecutionSummary(
  toolName: string,
  rawData?: unknown,
): string {
  if (!rawData || typeof rawData !== "object") return `Executed ${toolName}`;
  const data = rawData as Record<string, unknown>;
  if (toolName === "create_session") {
    const session = data.session as Record<string, unknown> | undefined;
    const title = typeof session?.title === "string" ? session.title : "";
    const promptSent = data.promptDispatched === true;
    if (title) {
      return promptSent
        ? `Created "${title}" & sent prompt`
        : `Created "${title}"`;
    }
  }
  if (toolName === "switch_session") {
    const title = typeof data.title === "string" ? data.title : "";
    if (title) return `Switched to "${title}"`;
  }
  if (toolName === "send_prompt") {
    const title = typeof data.title === "string" ? data.title : "";
    if (title) return `Sent prompt to "${title}"`;
  }
  if (toolName === "list_sessions") {
    const count = typeof data.count === "number" ? data.count : null;
    if (count !== null) return `Listed ${count} session${count === 1 ? "" : "s"}`;
  }
  if (toolName === "list_projects") {
    const count = typeof data.count === "number" ? data.count : null;
    if (count !== null) return `Listed ${count} project${count === 1 ? "" : "s"}`;
  }
  return `Executed ${toolName}`;
}
