import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppShellControlContext } from "../appControl";
import type {
  VoiceLiveConfig,
  VoiceLiveProviderKind,
  VoiceLiveSessionToken,
  VoiceLiveToolResult,
} from "../types";
import { VoiceLiveController } from "./controller";
import type {
  RealtimeProviderCallbacks,
  RealtimeProviderConnectOptions,
  RealtimeVoiceProvider,
} from "./types";

class MockRealtimeProvider implements RealtimeVoiceProvider {
  readonly kind: VoiceLiveProviderKind;
  connectCalls: RealtimeProviderConnectOptions[] = [];
  callbacks: RealtimeProviderCallbacks = {};
  toolResponses: Array<{ callId: string; toolName: string; result: unknown }> =
    [];
  textContexts: Array<{
    text: string;
    options?: { triggerResponse?: boolean; interrupt?: boolean };
  }> = [];
  muted = false;
  pushToTalkActive = false;
  disconnectedCount = 0;
  interruptCount = 0;

  constructor(kind: VoiceLiveProviderKind = "gemini") {
    this.kind = kind;
  }

  async connect(
    options: RealtimeProviderConnectOptions,
    callbacks: RealtimeProviderCallbacks,
  ): Promise<void> {
    this.connectCalls.push(options);
    this.callbacks = callbacks;
    callbacks.onConnected?.();
  }

  async disconnect(): Promise<void> {
    this.disconnectedCount += 1;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  setPushToTalkActive(active: boolean): void {
    this.pushToTalkActive = active;
  }

  sendToolResponse(callId: string, toolName: string, result: unknown): void {
    this.toolResponses.push({ callId, toolName, result });
  }

  sendTextContext(
    text: string,
    options?: { triggerResponse?: boolean; interrupt?: boolean },
  ): void {
    this.textContexts.push({ text, options });
  }

  interrupt(): void {
    this.interruptCount += 1;
  }
}

function createEventBus() {
  const handlers = new Map<string, Array<(evt: { payload: unknown }) => void>>();
  const listen = async <T,>(
    event: string,
    handler: (evt: { payload: T }) => void,
  ) => {
    const list = handlers.get(event) ?? [];
    list.push(handler as (evt: { payload: unknown }) => void);
    handlers.set(event, list);
    return () => {
      const cur = handlers.get(event) ?? [];
      handlers.set(
        event,
        cur.filter((h) => h !== (handler as unknown)),
      );
    };
  };
  const emit = (event: string, payload: unknown) => {
    for (const h of handlers.get(event) ?? []) {
      h({ payload });
    }
  };
  return { listen, emit };
}

function makeConfig(overrides: Partial<VoiceLiveConfig> = {}): VoiceLiveConfig {
  return {
    enabled: true,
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
      ...(overrides.proactiveEvents ?? {}),
    },
    idleTimeoutSeconds: overrides.idleTimeoutSeconds ?? 300,
    inputMode: overrides.inputMode ?? "continuous",
    ...overrides,
  };
}

describe("VoiceLiveController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("manages lifecycle transitions (idle -> connecting -> listening -> speaking -> sleeping -> wake -> idle)", async () => {
    const bus = createEventBus();
    const providers: MockRealtimeProvider[] = [];
    const seenStates: string[] = [];

    const controller = new VoiceLiveController({
      getConfig: async () => makeConfig(),
      createSessionToken: async () =>
        ({
          provider: "gemini",
          token: "tok-1",
          model: "gemini-2.5-flash-native-audio-preview-09-2025",
          voice: "Puck",
          endpointUrl: "wss://example.test/bidi",
        }) satisfies VoiceLiveSessionToken,
      listActiveSessions: async () => ({
        promptSessionIds: [],
        teamworkSessionIds: [],
      }),
      listen: bus.listen,
      createProvider: (kind) => {
        const p = new MockRealtimeProvider(kind);
        providers.push(p);
        return p;
      },
    });

    controller.subscribe((snap) => {
      if (seenStates[seenStates.length - 1] !== snap.state) {
        seenStates.push(snap.state);
      }
    });

    expect(controller.getSnapshot().state).toBe("idle");

    await controller.start();
    expect(controller.getSnapshot().state).toBe("listening");

    // Simulate assistant speaking & finishing
    providers[0].callbacks.onAssistantSpeechStart?.();
    expect(controller.getSnapshot().state).toBe("speaking");
    providers[0].callbacks.onAssistantSpeechEnd?.();
    expect(controller.getSnapshot().state).toBe("listening");

    // Save resumption handle then sleep and wake
    providers[0].callbacks.onSessionResumptionHandle?.("resume-handle-99");
    await controller.sleep("Manual sleep");
    expect(controller.getSnapshot().state).toBe("sleeping");
    expect(providers[0].disconnectedCount).toBe(1);

    await controller.wake();
    expect(controller.getSnapshot().state).toBe("listening");
    expect(providers[1].connectCalls[0].resumptionHandle).toBe(
      "resume-handle-99",
    );

    await controller.stop();
    expect(controller.getSnapshot().state).toBe("idle");
    expect(seenStates).toEqual([
      "idle",
      "connecting",
      "listening",
      "speaking",
      "listening",
      "sleeping",
      "connecting",
      "listening",
      "idle",
    ]);
  });

  it("bridges tool execution, applies UI actions via AppShellControlContext, and enforces tiered confirmation guardrails", async () => {
    const bus = createEventBus();
    const provider = new MockRealtimeProvider("gemini");

    const focusSession = vi.fn();
    const openModal = vi.fn();
    const closeSession = vi.fn();

    const appCtx = {
      getFocusedSessionId: () => "sess-1",
      getSelectedProjectId: () => "proj-1",
      getOpenSessions: () => [
        { id: "sess-1", project_id: "proj-1", title: "Alpha" },
        { id: "sess-2", project_id: "proj-1", title: "Beta" },
      ],
      getAllSessions: () => [
        { id: "sess-1", project_id: "proj-1", title: "Alpha" },
        { id: "sess-2", project_id: "proj-1", title: "Beta" },
      ],
      getProjects: () => [{ id: "proj-1", name: "Helix" }],
      focusSession,
      openModal,
      closeSession,
    } as unknown as AppShellControlContext;

    const executeTool = vi.fn(
      async (
        toolName: string,
        args?: Record<string, unknown>,
      ): Promise<VoiceLiveToolResult> => {
        if (toolName === "switch_session") {
          return {
            ok: true,
            tool: "switch_session",
            confirmationRequired: false,
            data: { sessionId: args?.sessionId },
            uiAction: {
              action: "switch_session",
              sessionId: String(args?.sessionId ?? ""),
            },
          };
        }
        if (toolName === "delete_session") {
          if (args?.confirmed !== true) {
            return {
              ok: false,
              tool: "delete_session",
              confirmationRequired: true,
              actionSummary: "Delete session 'Beta' (sess-2)",
              message: "Please confirm deletion first.",
              data: { sessionId: "sess-2" },
            };
          }
          return {
            ok: true,
            tool: "delete_session",
            confirmationRequired: false,
            data: { deleted: true, sessionId: "sess-2" },
            uiAction: { action: "session_deleted", sessionId: "sess-2" },
          };
        }
        throw new Error(`Unexpected tool ${toolName}`);
      },
    );

    const controller = new VoiceLiveController({
      getConfig: async () => makeConfig(),
      createSessionToken: async () => ({
        provider: "gemini",
        token: "tok",
        model: "m",
        voice: "Puck",
        endpointUrl: "wss://example.test/bidi",
      }),
      executeTool,
      listActiveSessions: async () => ({
        promptSessionIds: [],
        teamworkSessionIds: [],
      }),
      listen: bus.listen,
      createProvider: () => provider,
      getAppControlContext: () => appCtx,
    });

    await controller.start();

    // 1. Low-risk tool executes immediately and applies UI action
    await provider.callbacks.onToolCall?.({
      callId: "c1",
      name: "switch_session",
      args: { sessionId: "sess-2" },
    });
    expect(focusSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sess-2" }),
    );
    expect(provider.toolResponses[0]).toEqual(
      expect.objectContaining({ callId: "c1", toolName: "switch_session" }),
    );

    // Duplicate voice-live-ui-action event from backend within dedupe window should not double-call
    bus.emit("voice-live-ui-action", {
      action: "switch_session",
      sessionId: "sess-2",
    });
    expect(focusSession).toHaveBeenCalledTimes(1);

    // 2. High-risk tool without confirmed:true returns confirmationRequired and records pending confirmation
    await provider.callbacks.onToolCall?.({
      callId: "c2",
      name: "delete_session",
      args: { sessionId: "sess-2" },
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(controller.getSnapshot().pendingConfirmations).toHaveLength(1);
    expect(controller.getSnapshot().pendingConfirmations[0]).toMatchObject({
      callId: "c2",
      toolName: "delete_session",
      actionSummary: "Delete session 'Beta' (sess-2)",
    });

    // 3. Retrying with confirmed:true executes, clears pending confirmation, and closes session in UI
    await provider.callbacks.onToolCall?.({
      callId: "c3",
      name: "delete_session",
      args: { sessionId: "sess-2", confirmed: true },
    });
    expect(closeSession).toHaveBeenCalledWith("sess-2");
    expect(controller.getSnapshot().pendingConfirmations).toHaveLength(0);

    await controller.stop();
  });

  it("filters proactive Helix events according to smart rules and per-event toggles", async () => {
    const bus = createEventBus();
    const provider = new MockRealtimeProvider("openai");

    const controller = new VoiceLiveController({
      getConfig: async () =>
        makeConfig({
          provider: "openai",
          proactiveEvents: {
            permissions: true,
            questions: true,
            completions: true,
            errors: true,
            toolChatter: false,
          },
        }),
      createSessionToken: async () => ({
        provider: "openai",
        token: "ek_1",
        model: "gpt-realtime",
        voice: "alloy",
        endpointUrl: "https://api.openai.com/v1/realtime/calls",
      }),
      listActiveSessions: async () => ({
        promptSessionIds: [],
        teamworkSessionIds: [],
      }),
      listen: bus.listen,
      createProvider: () => provider,
    });

    await controller.start();

    // Streaming delta & normal tool chatter -> SILENT
    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "delta",
      delta: "Working on it...",
    });
    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "toolCall",
      toolCallId: "tc-read",
      name: "read_file",
      title: "Read src/App.tsx",
      status: "completed",
    });
    expect(provider.textContexts).toHaveLength(0);

    // Permission request -> IMMEDIATE (triggerResponse: true)
    bus.emit("acp-permission-request", {
      requestId: "perm-1",
      sessionId: "sess-1",
      title: "Run cargo test",
      toolName: "run_command",
      options: [],
    });
    expect(provider.textContexts).toHaveLength(1);
    expect(provider.textContexts[0].text).toContain("Permission Request");
    expect(provider.textContexts[0].options?.triggerResponse).toBe(true);

    // Agent ask_question -> IMMEDIATE (triggerResponse: true)
    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "toolCall",
      toolCallId: "tc-q1",
      name: "ask_question",
      title: "ask_question",
      output: "Should I deploy to staging?",
    });
    expect(provider.textContexts).toHaveLength(2);
    expect(provider.textContexts[1].text).toContain("Agent Question");
    expect(provider.textContexts[1].options?.triggerResponse).toBe(true);

    // Completion -> brief summary (triggerResponse: true)
    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "stop",
      stop_reason: "end_turn",
    });
    expect(provider.textContexts).toHaveLength(3);
    expect(provider.textContexts[2].text).toContain("Session Completed");

    // Error -> brief summary (triggerResponse: true)
    bus.emit("acp-error", {
      sessionId: "sess-1",
      error: "Connection reset",
    });
    expect(provider.textContexts).toHaveLength(4);
    expect(provider.textContexts[3].text).toContain("Session Error");

    // Disable permissions/completions and enable toolChatter
    controller.updateConfig(
      makeConfig({
        provider: "openai",
        proactiveEvents: {
          permissions: false,
          questions: false,
          completions: false,
          errors: false,
          toolChatter: true,
        },
      }),
    );

    bus.emit("acp-permission-request", {
      requestId: "perm-2",
      sessionId: "sess-1",
      title: "Run rm",
      toolName: "run_command",
      options: [],
    });
    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "stop",
    });
    expect(provider.textContexts).toHaveLength(4); // ignored!

    bus.emit("prompt-update", {
      session_id: "sess-1",
      type: "toolCall",
      toolCallId: "tc-edit",
      name: "edit_file",
      title: "Edit controller.ts",
      status: "in_progress",
    });
    expect(provider.textContexts).toHaveLength(5);
    expect(provider.textContexts[4].text).toContain("Tool Activity");
    expect(provider.textContexts[4].options?.triggerResponse).toBe(false);

    await controller.stop();
  });

  it("auto-sleeps after idle timeout only when no agents are running", async () => {
    vi.useFakeTimers();
    let currentTime = 1_000_000;
    const bus = createEventBus();
    const provider = new MockRealtimeProvider("gemini");

    const controller = new VoiceLiveController({
      getConfig: async () => makeConfig({ idleTimeoutSeconds: 30 }),
      createSessionToken: async () => ({
        provider: "gemini",
        token: "tok",
        model: "m",
        voice: "Puck",
        endpointUrl: "wss://example.test/bidi",
      }),
      listActiveSessions: async () => ({
        promptSessionIds: ["sess-running"],
        teamworkSessionIds: [],
      }),
      listen: bus.listen,
      createProvider: () => provider,
      now: () => currentTime,
      idleCheckIntervalMs: 1000,
    });

    await controller.start();
    expect(controller.getSnapshot().runningSessionCount).toBe(1);

    // Advance 60s while agent is running -> must stay awake!
    currentTime += 60_000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(controller.getSnapshot().state).toBe("listening");

    // Agent finishes -> runningSessionCount becomes 0
    bus.emit("prompt-update", {
      session_id: "sess-running",
      type: "stop",
    });
    expect(controller.getSnapshot().runningSessionCount).toBe(0);

    // Advance 20s (under 30s timeout) -> still listening
    currentTime += 20_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().state).toBe("listening");

    // Advance another 15s (total 35s >= 30s) -> auto-sleeps!
    currentTime += 15_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().state).toBe("sleeping");
    expect(provider.disconnectedCount).toBe(1);

    await controller.stop();
  });

  it("resumes automatically with saved resumption handle on Gemini goAway", async () => {
    vi.useFakeTimers();
    const bus = createEventBus();
    const providers: MockRealtimeProvider[] = [];

    const controller = new VoiceLiveController({
      getConfig: async () => makeConfig(),
      createSessionToken: async () => ({
        provider: "gemini",
        token: `tok-${providers.length + 1}`,
        model: "m",
        voice: "Puck",
        endpointUrl: "wss://example.test/bidi",
      }),
      listActiveSessions: async () => ({
        promptSessionIds: [],
        teamworkSessionIds: [],
      }),
      listen: bus.listen,
      createProvider: (kind) => {
        const p = new MockRealtimeProvider(kind);
        providers.push(p);
        return p;
      },
      reconnectDelayMs: 500,
    });

    await controller.start();
    providers[0].callbacks.onSessionResumptionHandle?.("gem-resume-xyz");

    // Simulate Gemini server goAway
    providers[0].callbacks.onDisconnected?.({
      goAway: true,
      wasClean: false,
      reason: "goAway",
    });
    expect(controller.getSnapshot().state).toBe("connecting");

    await vi.advanceTimersByTimeAsync(600);
    expect(controller.getSnapshot().state).toBe("listening");
    expect(providers).toHaveLength(2);
    expect(providers[1].connectCalls[0].resumptionHandle).toBe("gem-resume-xyz");

    await controller.stop();
  });
});
