import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import VoiceLivePill from "./VoiceLivePill";
import type { VoiceLiveSnapshot } from "../voiceLive/types";

function makeSnapshot(
  overrides: Partial<VoiceLiveSnapshot> = {},
): VoiceLiveSnapshot {
  return {
    state: "listening",
    provider: "gemini",
    model: "gemini-2.5-flash-native-audio-preview-09-2025",
    voice: "Puck",
    inputMode: "continuous",
    muted: false,
    pushToTalkActive: false,
    audioLevel: 0.5,
    runningSessionCount: 1,
    pendingConfirmations: [],
    transcript: [],
    lastError: null,
    lastStatusNote: "Listening",
    resumptionHandle: null,
    config: null,
    ...overrides,
  };
}

function makeHandlers() {
  return {
    onStart: vi.fn(),
    onStop: vi.fn(),
    onSleep: vi.fn(),
    onWake: vi.fn(),
    onToggleMute: vi.fn(),
    onToggleInputMode: vi.fn(),
    onPushToTalkChange: vi.fn(),
    onInterrupt: vi.fn(),
    onConfirmAction: vi.fn(),
    onOpenSettings: vi.fn(),
  };
}

describe("VoiceLivePill", () => {
  it("renders nothing when state is idle", () => {
    const handlers = makeHandlers();
    const { container } = render(
      <VoiceLivePill snapshot={makeSnapshot({ state: "idle" })} {...handlers} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders listening controls, live waveform, mute, PTT mode toggle, sleep, and disconnect", async () => {
    const user = userEvent.setup();
    const handlers = makeHandlers();
    render(<VoiceLivePill snapshot={makeSnapshot()} {...handlers} />);

    expect(
      screen.getByRole("region", { name: "Live Voice Controller" }),
    ).toHaveAttribute("data-voice-live-state", "listening");
    expect(screen.getByText("Listening")).toBeInTheDocument();
    expect(screen.getByTestId("voice-live-waveform")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(handlers.onToggleMute).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Switch to push-to-talk" }),
    );
    expect(handlers.onToggleInputMode).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Sleep live voice" }));
    expect(handlers.onSleep).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Disconnect live voice" }),
    );
    expect(handlers.onStop).toHaveBeenCalledTimes(1);
  });

  it("supports push-to-talk hold button when inputMode is push_to_talk", () => {
    const handlers = makeHandlers();
    render(
      <VoiceLivePill
        snapshot={makeSnapshot({
          inputMode: "push_to_talk",
          pushToTalkActive: false,
        })}
        {...handlers}
      />,
    );

    const holdBtn = screen.getByRole("button", { name: "Hold to talk" });
    fireEvent.mouseDown(holdBtn);
    expect(handlers.onPushToTalkChange).toHaveBeenCalledWith(true);

    fireEvent.mouseUp(holdBtn);
    expect(handlers.onPushToTalkChange).toHaveBeenCalledWith(false);
  });

  it("shows interrupt button while speaking, wake button while sleeping, and retry button on error", async () => {
    const user = userEvent.setup();
    const handlers = makeHandlers();

    const { rerender } = render(
      <VoiceLivePill
        snapshot={makeSnapshot({ state: "speaking" })}
        {...handlers}
      />,
    );
    expect(screen.getByText("Speaking")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Interrupt response" }),
    );
    expect(handlers.onInterrupt).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceLivePill
        snapshot={makeSnapshot({ state: "sleeping" })}
        {...handlers}
      />,
    );
    expect(screen.getByText("Sleeping")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Wake live voice" }));
    expect(handlers.onWake).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceLivePill
        snapshot={makeSnapshot({
          state: "error",
          lastError: "Missing GEMINI_API_KEY",
        })}
        {...handlers}
      />,
    );
    expect(screen.getByText("Voice Error")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry live voice" }));
    expect(handlers.onStart).toHaveBeenCalledTimes(1);
  });

  it("renders pending confirmation cards and dispatches Confirm / Deny", async () => {
    const user = userEvent.setup();
    const handlers = makeHandlers();
    render(
      <VoiceLivePill
        snapshot={makeSnapshot({
          pendingConfirmations: [
            {
              callId: "call-42",
              toolName: "delete_session",
              args: { sessionId: "sess-1" },
              actionSummary: "Delete session 'Old Chat'",
              message: "Please confirm deleting this session.",
              createdAt: Date.now(),
            },
          ],
        })}
        {...handlers}
      />,
    );

    expect(
      screen.getByText(/Confirm: Delete session 'Old Chat'/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Confirm/i }));
    expect(handlers.onConfirmAction).toHaveBeenCalledWith("call-42", true);

    await user.click(screen.getByRole("button", { name: /Deny/i }));
    expect(handlers.onConfirmAction).toHaveBeenCalledWith("call-42", false);
  });

  it("expands the transcript and tool-call drawer with filtering and settings shortcut", async () => {
    const user = userEvent.setup();
    const handlers = makeHandlers();
    const now = Date.now();
    render(
      <VoiceLivePill
        snapshot={makeSnapshot({
          provider: "openai",
          model: "gpt-realtime",
          voice: "alloy",
          transcript: [
            { id: "t1", role: "user", text: "List my projects", timestamp: now },
            {
              id: "t2",
              role: "tool",
              toolName: "list_projects",
              text: "Executed list_projects",
              timestamp: now + 100,
            },
            {
              id: "t3",
              role: "assistant",
              text: "You have 2 projects.",
              timestamp: now + 200,
            },
          ],
        })}
        {...handlers}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Expand voice drawer" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Live Voice transcript and tool log" }),
    ).toBeInTheDocument();
    expect(screen.getByText("OpenAI Realtime")).toBeInTheDocument();
    expect(screen.getByText("List my projects")).toBeInTheDocument();
    expect(screen.getByText("Executed list_projects")).toBeInTheDocument();
    expect(screen.getByText("You have 2 projects.")).toBeInTheDocument();

    // Filter to Tools only
    await user.click(screen.getByRole("tab", { name: /Tools/i }));
    expect(screen.getByText("Executed list_projects")).toBeInTheDocument();
    expect(screen.queryByText("List my projects")).not.toBeInTheDocument();

    // Filter to Transcript only
    await user.click(screen.getByRole("tab", { name: /^Transcript/i }));
    expect(screen.getByText("List my projects")).toBeInTheDocument();
    expect(screen.getByText("You have 2 projects.")).toBeInTheDocument();
    expect(
      screen.queryByText("Executed list_projects"),
    ).not.toBeInTheDocument();

    // Settings shortcut
    await user.click(
      screen.getByRole("button", { name: "Open Voice Settings" }),
    );
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
