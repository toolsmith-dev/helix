import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import { DEFAULT_SETTINGS, type AppSettings } from "../settings";
import type { Message } from "../types";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
  };
});

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return createSessionViewApiMock();
});

const INITIAL_MESSAGES: Message[] = [
  {
    id: "m-u1",
    session_id: "s1",
    role: "user",
    content: "Initial question",
    attachments: "[]",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "m-a1",
    session_id: "s1",
    role: "assistant",
    content: "Initial answer",
    attachments: "[]",
    created_at: "2026-01-01T00:00:01Z",
  },
];

const CLIENT_HEIGHT = 500;

type Listener = (event: { payload: unknown }) => void;

async function renderStreamingTranscript(settings?: AppSettings) {
  const listeners: Record<string, Listener> = {};
  vi.mocked(listen).mockImplementation(async (eventName, cb) => {
    listeners[eventName] = cb as Listener;
    return () => {};
  });
  vi.mocked(api.listMessagesForSession).mockResolvedValue(INITIAL_MESSAGES);

  const onBack = vi.fn();
  const view = render(
    <SessionView session={baseSession} settings={settings} onBack={onBack} />,
  );
  expect(await screen.findByText("Initial answer")).toBeInTheDocument();
  await waitFor(() => {
    expect(listeners["prompt-update"]).toBeDefined();
  });

  const readingColumn = screen.getByTestId("reading-column");
  const viewport = readingColumn.parentElement?.parentElement as HTMLDivElement;

  // Layout grows only with the streaming assistant message so unrelated text
  // swaps (status pill, etc.) do not change scrollHeight.
  const measureScrollHeight = () => {
    const streamingMessage = readingColumn.querySelector(
      '[data-message-id^="streaming-"]',
    );
    const streamedLength = streamingMessage?.textContent?.length ?? 0;
    return 700 + streamedLength * 2;
  };
  const maxScrollTop = () => Math.max(0, measureScrollHeight() - CLIENT_HEIGHT);
  let currentScrollTop = 0;
  Object.defineProperty(viewport, "clientHeight", {
    configurable: true,
    get: () => CLIENT_HEIGHT,
  });
  Object.defineProperty(viewport, "scrollHeight", {
    configurable: true,
    get: measureScrollHeight,
  });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = Math.max(0, Math.min(value, maxScrollTop()));
    },
  });

  // Start pinned to the bottom of the overflowed history.
  currentScrollTop = maxScrollTop();
  fireEvent.scroll(viewport);

  const streamDelta = async (delta: string) => {
    listeners["prompt-update"]({
      payload: { session_id: "s1", type: "delta", delta },
    });
    await waitFor(() => {
      expect(readingColumn.textContent).toContain(delta.trim());
    });
  };

  return {
    view,
    onBack,
    viewport,
    maxScrollTop,
    streamDelta,
    getScrollTop: () => currentScrollTop,
    setScrollTop: (value: number) => {
      currentScrollTop = Math.max(0, Math.min(value, maxScrollTop()));
    },
  };
}

function jumpButton() {
  return screen.queryByRole("button", { name: "Jump to latest messages" });
}

describe("SessionView chat scroll follow", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("keeps auto-following streaming deltas when idle at or near the bottom", async () => {
    const transcript = await renderStreamingTranscript();
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("First streaming chunk. ");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());

    // Slightly above the bottom but inside the near-bottom threshold: still follows.
    transcript.setScrollTop(transcript.maxScrollTop() - 40);
    fireEvent.scroll(transcript.viewport);
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop() - 40);

    await transcript.streamDelta("Second streaming chunk with more text.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
    expect(jumpButton()).not.toBeInTheDocument();
  });

  it("pauses immediately on wheel-up, marks unread on new deltas, and jump-to-latest resumes following", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const pausedTop = transcript.getScrollTop();
    expect(pausedTop).toBeGreaterThan(0);

    fireEvent.wheel(transcript.viewport, { deltaY: -120 });
    expect(jumpButton()).toBeInTheDocument();
    expect(jumpButton()).toHaveTextContent("Jump to latest");

    await transcript.streamDelta("Second streaming chunk while paused.");
    expect(transcript.getScrollTop()).toBe(pausedTop);
    expect(jumpButton()).toBeInTheDocument();
    expect(jumpButton()).toHaveTextContent("New messages");

    // Clicking Jump to latest scrolls to bottom, hides the affordance, and resumes follow.
    fireEvent.click(jumpButton()!);
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });

    await transcript.streamDelta("Third streaming chunk after jump.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("resumes follow when sending a message after a wheel-up pause", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createMessage).mockImplementation(
      async (_sid, role, content) => ({
        id: "m-user-sent",
        session_id: "s1",
        role,
        content,
        attachments: "[]",
        created_at: "2026-01-01T00:00:02Z",
      }),
    );
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    const transcript = await renderStreamingTranscript();
    fireEvent.wheel(transcript.viewport, { deltaY: -120 });
    expect(jumpButton()).toBeInTheDocument();

    const composer = screen.getByPlaceholderText("Type a message...");
    await user.type(composer, "Follow up question");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });

    await transcript.streamDelta("Reply after sending a new message.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("detects a scrollTop decrease without a scroll event before a streaming commit", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());

    // Simulate a native scrollbar drag / touch / wheel that changed scrollTop
    // but whose scroll event has not reached the handler yet.
    transcript.setScrollTop(100);
    await transcript.streamDelta("Second streaming chunk after manual scroll.");

    expect(transcript.getScrollTop()).toBe(100);
    expect(jumpButton()).toBeInTheDocument();
    expect(jumpButton()).toHaveTextContent("New messages");

    // Reaching the true bottom clears the pause and resumes auto-follow.
    transcript.setScrollTop(transcript.maxScrollTop());
    fireEvent.scroll(transcript.viewport);
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });

    await transcript.streamDelta("Third streaming chunk after returning to bottom.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("does not auto-scroll while the scrollbar thumb is being dragged, and resumes once released at the bottom", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const topBeforeInteraction = transcript.getScrollTop();

    const thumb = screen.getByTestId("overlay-scrollbar-thumb");
    fireEvent.pointerDown(thumb, { clientY: 20 });

    await transcript.streamDelta("Second streaming chunk during scrollbar drag.");
    expect(transcript.getScrollTop()).toBe(topBeforeInteraction);
    expect(jumpButton()).toBeInTheDocument();

    // Drag ends at the new true bottom.
    transcript.setScrollTop(transcript.maxScrollTop());
    fireEvent.pointerUp(window);
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());

    await transcript.streamDelta("Third streaming chunk after scrollbar release.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("does not yank on pointer release over the transcript and resumes follow on the next streaming commit", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const topBeforeInteraction = transcript.getScrollTop();

    fireEvent.pointerDown(transcript.viewport, { clientY: 200 });
    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(topBeforeInteraction);

    // Releasing a plain click/selection must not scroll synchronously.
    fireEvent.pointerUp(window);
    expect(transcript.getScrollTop()).toBe(topBeforeInteraction);
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Third chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("does not clear a scrollbar-drag pause when the drag passes through the bottom and ends away from it", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();
    expect(transcript.getScrollTop()).toBe(max);

    const thumb = screen.getByTestId("overlay-scrollbar-thumb");
    fireEvent.pointerDown(thumb, { clientY: 20 });

    // Drag through the bottom, then back up and release.
    transcript.setScrollTop(max);
    fireEvent.scroll(transcript.viewport);
    transcript.setScrollTop(max - 40);
    fireEvent.scroll(transcript.viewport);
    fireEvent.pointerUp(window);

    expect(transcript.getScrollTop()).toBe(max - 40);
    expect(jumpButton()).toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(max - 40);
    expect(jumpButton()).toHaveTextContent("New messages");
  });

  it("keeps follow paused for a small wheel-up that lands inside the bottom epsilon", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    fireEvent.wheel(transcript.viewport, { deltaY: -12 });
    transcript.setScrollTop(max - 5);
    fireEvent.scroll(transcript.viewport);
    expect(transcript.getScrollTop()).toBe(max - 5);
    expect(jumpButton()).toBeInTheDocument();

    // Clicking the overlay thumb without moving must not clear the
    // pre-existing user pause.
    const thumb = screen.getByTestId("overlay-scrollbar-thumb");
    fireEvent.pointerDown(thumb, { clientY: 20 });
    fireEvent.pointerUp(window);
    expect(transcript.getScrollTop()).toBe(max - 5);
    expect(jumpButton()).toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(max - 5);
    expect(jumpButton()).toHaveTextContent("New messages");

    // Moving down to the true bottom still resumes follow.
    transcript.setScrollTop(transcript.maxScrollTop());
    fireEvent.scroll(transcript.viewport);
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });
  });

  it("keeps follow paused when a touch pan ends inside the bottom epsilon after moving up", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    fireEvent.touchStart(transcript.viewport, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(transcript.viewport, { touches: [{ clientY: 250 }] });
    expect(jumpButton()).toBeInTheDocument();

    transcript.setScrollTop(max - 5);
    fireEvent.scroll(transcript.viewport);
    fireEvent.touchEnd(window);

    expect(transcript.getScrollTop()).toBe(max - 5);
    expect(jumpButton()).toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(max - 5);
    expect(jumpButton()).toHaveTextContent("New messages");
  });

  it("clears an interaction-created pause on a thumb click at the bottom without movement", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    const thumb = screen.getByTestId("overlay-scrollbar-thumb");
    fireEvent.pointerDown(thumb, { clientY: 20 });
    fireEvent.pointerUp(window);

    expect(transcript.getScrollTop()).toBe(max);
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
    expect(jumpButton()).not.toBeInTheDocument();
  });

  it("clears an interaction-created pause on a track click landing at the current bottom", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    const track = screen.getByTestId("overlay-scrollbar-track");
    Object.defineProperty(track, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 0,
        left: 0,
        right: 12,
        bottom: 500,
        width: 12,
        height: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    });
    fireEvent.pointerDown(track, { clientY: 498 });

    expect(transcript.getScrollTop()).toBe(max);
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("clears an interaction-created pause on touch jitter at the bottom with no movement", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    fireEvent.touchStart(transcript.viewport, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(transcript.viewport, { touches: [{ clientY: 288 }] });
    expect(jumpButton()).toBeInTheDocument();

    fireEvent.touchEnd(window);
    expect(transcript.getScrollTop()).toBe(max);
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });

  it("ignores zoom and horizontal-dominant wheel gestures", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");

    fireEvent.wheel(transcript.viewport, { deltaX: 40, deltaY: -12 });
    expect(jumpButton()).not.toBeInTheDocument();
    fireEvent.wheel(transcript.viewport, { deltaY: -12, ctrlKey: true });
    expect(jumpButton()).not.toBeInTheDocument();
    fireEvent.wheel(transcript.viewport, { deltaY: -12, metaKey: true });
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
    expect(jumpButton()).not.toBeInTheDocument();

    // Vertical-dominant wheel-up still pauses.
    const afterFollow = transcript.getScrollTop();
    fireEvent.wheel(transcript.viewport, { deltaX: 2, deltaY: -40 });
    expect(jumpButton()).toBeInTheDocument();
    await transcript.streamDelta("Third chunk.");
    expect(transcript.getScrollTop()).toBe(afterFollow);
  });

  it("recomputes near-bottom state when autoScrollChat is toggled off while paused", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const max = transcript.maxScrollTop();

    fireEvent.wheel(transcript.viewport, { deltaY: -100 });
    transcript.setScrollTop(max - 40);
    fireEvent.scroll(transcript.viewport);
    expect(jumpButton()).toBeInTheDocument();

    transcript.view.rerender(
      <SessionView
        session={baseSession}
        settings={{ ...DEFAULT_SETTINGS, autoScrollChat: false }}
        onBack={transcript.onBack}
      />,
    );
    expect(jumpButton()).not.toBeInTheDocument();

    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(max - 40);
    expect(jumpButton()).not.toBeInTheDocument();
  });

  it("keeps legacy behavior when autoScrollChat is disabled", async () => {
    const transcript = await renderStreamingTranscript({
      ...DEFAULT_SETTINGS,
      autoScrollChat: false,
    });
    const topBefore = transcript.getScrollTop();

    fireEvent.wheel(transcript.viewport, { deltaY: -120 });
    expect(jumpButton()).not.toBeInTheDocument();
    await transcript.streamDelta("First chunk with auto-scroll off.");
    expect(transcript.getScrollTop()).toBe(topBefore);
    expect(jumpButton()).not.toBeInTheDocument();

    fireEvent.pointerDown(transcript.viewport, { clientY: 100 });
    fireEvent.pointerUp(window);
    fireEvent.wheel(transcript.viewport, { deltaY: -120 });
    expect(jumpButton()).not.toBeInTheDocument();
    await transcript.streamDelta("Second chunk with auto-scroll off.");
    expect(transcript.getScrollTop()).toBe(topBefore);
  });

  it("clears pointer interaction on pointercancel, blur, and unmount", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");
    const before = transcript.getScrollTop();

    fireEvent.pointerDown(transcript.viewport, { clientY: 200 });
    await transcript.streamDelta("Second chunk.");
    expect(transcript.getScrollTop()).toBe(before);

    fireEvent.pointerCancel(window);
    expect(transcript.getScrollTop()).toBe(before);
    await transcript.streamDelta("Third chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());

    const afterFollow = transcript.getScrollTop();
    fireEvent.pointerDown(transcript.viewport, { clientY: 200 });
    await transcript.streamDelta("Fourth chunk.");
    expect(transcript.getScrollTop()).toBe(afterFollow);

    fireEvent.blur(window);
    await transcript.streamDelta("Fifth chunk.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());

    // Unmounting during an active pointer interaction removes window listeners.
    const removeSpy = vi.spyOn(window, "removeEventListener");
    fireEvent.pointerDown(transcript.viewport, { clientY: 200 });
    transcript.view.unmount();
    for (const eventName of [
      "pointerup",
      "pointercancel",
      "touchend",
      "touchcancel",
      "blur",
    ]) {
      expect(
        removeSpy.mock.calls.some(([type]) => type === eventName),
      ).toBe(true);
    }
    removeSpy.mockRestore();
    expect(() => fireEvent.pointerUp(window)).not.toThrow();
  });

  it("pauses follow when touch pans upward and stays paused until the bottom is reached", async () => {
    const transcript = await renderStreamingTranscript();
    await transcript.streamDelta("First streaming chunk. ");

    fireEvent.touchStart(transcript.viewport, {
      touches: [{ clientY: 300 }],
    });
    fireEvent.touchMove(transcript.viewport, {
      touches: [{ clientY: 200 }],
    });
    expect(jumpButton()).toBeInTheDocument();

    // User panned up in the transcript.
    transcript.setScrollTop(100);
    fireEvent.touchEnd(window);

    await transcript.streamDelta("Second streaming chunk after touch scroll.");
    expect(transcript.getScrollTop()).toBe(100);
    expect(jumpButton()).toHaveTextContent("New messages");

    transcript.setScrollTop(transcript.maxScrollTop());
    fireEvent.scroll(transcript.viewport);
    await waitFor(() => {
      expect(jumpButton()).not.toBeInTheDocument();
    });
    await transcript.streamDelta("Third streaming chunk after returning to bottom.");
    expect(transcript.getScrollTop()).toBe(transcript.maxScrollTop());
  });
});
