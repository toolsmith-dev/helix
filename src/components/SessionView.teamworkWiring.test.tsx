import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import TeamworkDrawer from "./teamwork/TeamworkDrawer";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import { baseSession, resetSessionViewMocks, sampleOptions } from "./sessionViewTestHelpers";
import type { Session, SessionConfigOption } from "../types";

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

vi.mock("./teamwork/TeamworkDrawer", () => ({
  default: vi.fn(() => null),
}));

describe("SessionView teamwork auto-scroll wiring", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("forwards activeSettings.autoScrollChat through TeamworkDrawer", async () => {
    vi.mocked(listen).mockImplementation(async () => () => {});
    const run = {
      id: "tw-run-wiring",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "completed",
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([run]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run,
      tasks: [],
      notes: [],
      stats: {
        runId: run.id,
        totalTurns: 1,
        totalSteps: 1,
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 0,
        totalTokens: 150,
        totalLlmMs: 500,
        totalToolMs: 0,
        plannerTokens: 150,
        byTask: {},
      },
    });
    const drawer = vi.mocked(TeamworkDrawer);
    drawer.mockClear();

    render(
      <SessionView
        session={baseSession}
        settings={{ ...DEFAULT_SETTINGS, autoScrollChat: false }}
        onBack={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Team Board" }));
    await waitFor(() => expect(drawer).toHaveBeenCalled());
    const props = drawer.mock.calls[drawer.mock.calls.length - 1]?.[0];
    expect(props).toMatchObject({ autoScrollChat: false });
  });

  it("displays thinking/effort level from live configOptions (display name & raw currentValue fallback) in read-only child session footer", async () => {
    vi.mocked(listen).mockImplementation(async () => () => {});
    const childSession: Session = {
      ...baseSession,
      id: "s-child-thinking-live",
      title: "[Worker] Live thinking footer",
      parent_session_id: "s-parent-1",
      agent_connection_id: "a1",
    };

    vi.mocked(api.connectAcpSession).mockResolvedValueOnce(sampleOptions);

    const { unmount } = render(
      <SessionView
        session={childSession}
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    const footer = await screen.findByTestId("readonly-child-session-footer");
    await waitFor(() => {
      expect(footer).toHaveTextContent(
        "Agent: Antigravity · Model: Gemini 4 Neon · Thinking: High",
      );
    });
    const mobileMeta = within(footer).getByTestId(
      "readonly-child-session-footer-meta-mobile",
    );
    expect(mobileMeta.className).toContain("sm:hidden");
    expect(mobileMeta.textContent).toBe(
      "Agent: Antigravity · Model: Gemini 4 Neon · Thinking: High",
    );
    expect(mobileMeta.textContent?.startsWith(" · ")).toBe(false);
    const summarySpan = footer.querySelector("span[title]");
    expect(summarySpan).not.toBeNull();
    expect(summarySpan).toHaveAttribute(
      "title",
      expect.stringContaining("Model: Gemini 4 Neon · Thinking: High"),
    );
    expect(footer.textContent?.trim().endsWith(".")).toBe(false);
    unmount();

    // Raw currentValue fallback when choice name is absent
    const rawOptions: SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "claude-opus-4",
        options: [{ value: "claude-opus-4", name: "Claude Opus 4" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        type: "select",
        category: "reasoning",
        currentValue: "xhigh",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ],
      },
    ];
    vi.mocked(api.connectAcpSession).mockResolvedValueOnce(rawOptions);

    render(
      <SessionView
        session={{ ...childSession, id: "s-child-thinking-raw" }}
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    const rawFooter = await screen.findByTestId("readonly-child-session-footer");
    await waitFor(() => {
      expect(rawFooter).toHaveTextContent(
        "Model: Claude Opus 4 · Thinking: xhigh",
      );
    });
  });

  it("falls back to persisted resolved_thought_level and resolved_effort_level when disconnected and omits cleanly when unset", async () => {
    vi.mocked(listen).mockImplementation(async () => () => {});
    vi.mocked(api.connectAcpSession).mockResolvedValue([]);

    // 1. Persisted resolved_thought_level (even when agent & model are unresolved -> no trailing period)
    const { unmount: unmount1 } = render(
      <SessionView
        session={{
          ...baseSession,
          id: "s-child-persisted-thought",
          parent_session_id: "s-parent-1",
          agent_connection_id: "unknown-agent",
          resolved_thought_level: "max",
          resolved_effort_level: "medium",
        }}
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    const footer1 = await screen.findByTestId("readonly-child-session-footer");
    await waitFor(() => {
      expect(footer1).toHaveTextContent("· Thinking: max");
    });
    const mobileMeta1 = within(footer1).getByTestId(
      "readonly-child-session-footer-meta-mobile",
    );
    expect(mobileMeta1.textContent).toBe("Thinking: max");
    expect(mobileMeta1.textContent?.startsWith(" · ")).toBe(false);
    expect(footer1.textContent?.trim().endsWith(".")).toBe(false);
    unmount1();

    // 2. Persisted resolved_effort_level fallback when resolved_thought_level is absent
    const { unmount: unmount2 } = render(
      <SessionView
        session={{
          ...baseSession,
          id: "s-child-persisted-effort",
          parent_session_id: "s-parent-1",
          agent_connection_id: "unknown-agent",
          resolved_thought_level: null,
          resolved_effort_level: "high",
        }}
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    const footer2 = await screen.findByTestId("readonly-child-session-footer");
    await waitFor(() => {
      expect(footer2).toHaveTextContent("· Thinking: high");
    });
    expect(footer2.textContent?.trim().endsWith(".")).toBe(false);
    unmount2();

    // 3. Unset agent, model, and thinking -> omits Thinking and keeps trailing period
    render(
      <SessionView
        session={{
          ...baseSession,
          id: "s-child-unset-all",
          parent_session_id: "s-parent-1",
          agent_connection_id: "unknown-agent",
          resolved_thought_level: null,
          resolved_effort_level: null,
        }}
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    const footer3 = await screen.findByTestId("readonly-child-session-footer");
    await waitFor(() => {
      expect(footer3).toHaveTextContent(
        "Read-only subtask output — control this run from the parent session.",
      );
    });
    expect(footer3).not.toHaveTextContent("Thinking:");
    expect(
      within(footer3).queryByTestId(
        "readonly-child-session-footer-meta-mobile",
      ),
    ).not.toBeInTheDocument();
  });
});
