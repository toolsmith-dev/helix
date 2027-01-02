import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import type {
  Message,
  Session,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunStats,
  TeamworkTask,
} from "../types";
import {
  baseSession,
  resetSessionViewMocks,
  sampleOptions,
} from "./sessionViewTestHelpers";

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

describe("SessionView (teamwork & captain)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("shows Team Board toggle in header toolbar only for teamwork sessions and toggles Teamwork drawer", async () => {
    const user = userEvent.setup();

    // Normal session without teamwork run: no Team Board button
    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    const { unmount } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );
    await waitFor(() => {
      expect(api.listTeamworkRunsForSession).toHaveBeenCalledWith("s1");
    });
    expect(
      screen.queryByRole("button", { name: "Team Board" }),
    ).not.toBeInTheDocument();
    unmount();

    // Teamwork session: Team Board button appears in header toolbar and toggles drawer
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
      tasks: [],
      notes: [],
      stats: {
        runId: "tw-run-1",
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

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const teamBoardBtn = await screen.findByRole("button", {
      name: "Team Board",
    });
    // Below lg the text label collapses to icon-only so the title keeps width
    expect(teamBoardBtn.textContent?.trim()).toBe("");
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();

    await user.click(teamBoardBtn);
    expect(
      screen.getByRole("complementary", { name: "Teamwork drawer" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close teamwork board" }),
    ).toBeInTheDocument();

    await user.click(teamBoardBtn);
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();
  });

  it("resumes an interrupted teamwork run from MissionCard and refreshes snapshot state", async () => {
    const user = userEvent.setup();
    const pausedRun = {
      id: "tw-run-paused",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build resilient teamwork",
      status: "paused" as const,
      config_json: "{}",
      error: "Interrupted by app close or restart. Click Resume to continue.",
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:05:00Z",
    };
    const runningRun = {
      ...pausedRun,
      status: "running" as const,
      error: null,
      updated_at: "2026-12-14T00:06:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([pausedRun]);
    vi.mocked(api.getTeamworkRunSnapshot)
      .mockResolvedValueOnce({
        run: pausedRun,
        tasks: [],
        notes: [],
      })
      .mockResolvedValueOnce({
        run: runningRun,
        tasks: [],
        notes: [],
      });
    vi.mocked(api.resumeTeamworkRun).mockResolvedValueOnce(runningRun);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(
      await screen.findByText("Teamwork session interrupted"),
    ).toBeInTheDocument();

    const resumeBtn = screen.getByRole("button", { name: /^resume$/i });
    await user.click(resumeBtn);

    await waitFor(() => {
      expect(api.resumeTeamworkRun).toHaveBeenCalledWith("tw-run-paused");
    });
    await waitFor(() => {
      expect(api.getTeamworkRunSnapshot).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText("running")).toBeInTheDocument();
    expect(
      screen.queryByText("Teamwork session interrupted"),
    ).not.toBeInTheDocument();
  });

  it("opens TeamPresetModal from empty state and sends follow-up questions as normal chat after completion", async () => {
    const user = userEvent.setup();
    const planningRun = {
      id: "run-new",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build timer app",
      status: "planning" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce(planningRun);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    // Enable Team mode from empty state -> opens shared TeamPresetModal (no left sidebar)
    const teamToggle = await screen.findByRole("button", { name: /team/i });
    await user.click(teamToggle);
    expect(
      screen.getByRole("dialog", { name: /create team preset/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: /team setup & guardrails/i }),
    ).not.toBeInTheDocument();

    // Close modal to launch with default/auto team
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Context-aware submit CTA for a new team run
    expect(
      screen.getByRole("button", { name: "Launch Team" }),
    ).toBeInTheDocument();

    // Submitting a goal starts teamwork run
    const composer = screen.getByPlaceholderText(
      /describe a complex task for the team/i,
    );
    await user.type(composer, "Build timer app{Enter}");

    await waitFor(() => {
      expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
    });
    // Human composer-started Teamwork goals must not opt into markdown rendering.
    expect(vi.mocked(api.startTeamworkRun).mock.calls[0][0]).not.toHaveProperty(
      "renderMarkdown",
    );

    // Simulate teamwork:run_updated -> completed
    act(() => {
      listeners["teamwork:run_updated"]?.({
        payload: { ...planningRun, status: "completed" },
      });
    });

    // Composer disarms Team mode so follow-up question goes to normal orchestrator chat
    const followUpInput = await screen.findByPlaceholderText(
      /Ask a follow-up question/i,
    );
    expect(
      screen.getByRole("button", { name: "Team Board" }),
    ).toBeInTheDocument();

    await user.type(followUpInput, "How do I run the tests?{Enter}");

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "How do I run the tests?",
        undefined,
      );
    });
    expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
  });

  it("prompts for confirmation before overwriting an existing teamwork run when Team mode is on", async () => {
    const user = userEvent.setup();
    const awaitingRun = {
      id: "run-await",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Initial goal",
      status: "awaiting_approval" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      awaitingRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: awaitingRun,
      tasks: [],
      notes: [],
    });
    vi.mocked(api.refineTeamworkPlan).mockResolvedValueOnce(awaitingRun);
    vi.mocked(api.cancelTeamworkRun).mockResolvedValueOnce({
      ...awaitingRun,
      status: "cancelled",
    });
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      ...awaitingRun,
      id: "run-2",
      status: "planning",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = await screen.findByPlaceholderText(/follow up with team/i);
    await user.type(composer, "Split T1 into two tasks{Enter}");

    // Confirmation dialog appears instead of immediately calling startTeamworkRun
    expect(api.startTeamworkRun).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    expect(dialog).toBeInTheDocument();

    // Cancel restores the typed text in the composer
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
    expect(composer).toHaveValue("Split T1 into two tasks");

    // Submit again and click Refine Current Plan
    await user.type(composer, "{Enter}");
    const dialog2 = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    await user.click(
      within(dialog2).getByRole("button", { name: "Refine Current Plan" }),
    );
    await waitFor(() => {
      expect(api.refineTeamworkPlan).toHaveBeenCalledWith(
        "run-await",
        "Split T1 into two tasks",
      );
    });
    expect(api.startTeamworkRun).not.toHaveBeenCalled();

    // Submit a new goal and confirm Start New Run
    await user.type(composer, "Start fresh goal{Enter}");
    const dialog3 = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    await user.click(
      within(dialog3).getByRole("button", { name: "Start New Run" }),
    );
    await waitFor(() => {
      expect(api.cancelTeamworkRun).toHaveBeenCalledWith("run-await");
      expect(api.startTeamworkRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s1",
          goalPrompt: "Start fresh goal",
        }),
      );
    });
  });

  it("dismisses the teamwork run confirmation modal with Escape and restores composer text", async () => {
    const user = userEvent.setup();
    const awaitingRun = {
      id: "run-await",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Initial goal",
      status: "awaiting_approval" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      awaitingRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: awaitingRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = await screen.findByPlaceholderText(/follow up with team/i);
    await user.type(composer, "Replace the plan{Enter}");

    const dialog = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    expect(dialog).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
    expect(composer).toHaveValue("Replace the plan");
    expect(api.startTeamworkRun).not.toHaveBeenCalled();
  });

  it("exposes Chat and Execution Graph as tabs with aria-selected state", async () => {
    const user = userEvent.setup();

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const tablist = await screen.findByRole("tablist", {
      name: "Session views",
    });
    const dagTab = await within(tablist).findByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    expect(within(tablist).getAllByRole("tab")).toHaveLength(2);

    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });
    expect(chatTab).toHaveAttribute("aria-selected", "true");
    expect(dagTab).toHaveAttribute("aria-selected", "false");

    await user.click(dagTab);
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");
  });

  it("remembers selected Chat / Execution Graph view per session when switching tabs", async () => {
    const user = userEvent.setup();

    const makeTeamworkRun = (id: string, sessionId: string) => ({
      id,
      session_id: sessionId,
      preset_id: null,
      goal_prompt: "Build app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    });

    const runS1 = makeTeamworkRun("tw-run-s1", "s1");
    const runS2 = makeTeamworkRun("tw-run-s2", "s2");

    vi.mocked(api.listTeamworkRunsForSession).mockImplementation(async (sid) => {
      if (sid === "s1") return [runS1];
      if (sid === "s2") return [runS2];
      return [];
    });
    vi.mocked(api.getTeamworkRunSnapshot).mockImplementation(async (runId) => ({
      run: runId === "tw-run-s2" ? runS2 : runS1,
      tasks: [],
      notes: [],
    }));

    const otherSession = {
      ...baseSession,
      id: "s2",
      title: "Other Teamwork Session",
    };

    try {
      // Mount session s1 and switch to Execution Graph
      const firstMount = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      const firstTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      const firstDagTab = await within(firstTablist).findByRole("tab", {
        name: /^(execution )?graph$/i,
      });
      const firstChatTab = within(firstTablist).getByRole("tab", {
        name: /^chat$/i,
      });
      expect(firstChatTab).toHaveAttribute("aria-selected", "true");

      await user.click(firstDagTab);
      expect(firstDagTab).toHaveAttribute("aria-selected", "true");
      expect(firstChatTab).toHaveAttribute("aria-selected", "false");

      // Switch away to session s2 (unmount/remount) — s2 should default to Chat
      firstMount.unmount();
      const secondMount = render(
        <SessionView session={otherSession} onBack={vi.fn()} />,
      );
      const secondTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      expect(
        within(secondTablist).getByRole("tab", { name: /^chat$/i }),
      ).toHaveAttribute("aria-selected", "true");
      expect(
        within(secondTablist).getByRole("tab", { name: /^(execution )?graph$/i }),
      ).toHaveAttribute("aria-selected", "false");

      // Switch back to session s1 — Execution Graph should be remembered
      secondMount.unmount();
      const thirdMount = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      const thirdTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      const thirdDagTab = within(thirdTablist).getByRole("tab", {
        name: /^(execution )?graph$/i,
      });
      const thirdChatTab = within(thirdTablist).getByRole("tab", {
        name: /^chat$/i,
      });
      expect(thirdDagTab).toHaveAttribute("aria-selected", "true");
      expect(thirdChatTab).toHaveAttribute("aria-selected", "false");

      // In-place session prop switch to s2 and back to s1 also preserves each tab
      thirdMount.rerender(
        <SessionView session={otherSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        const tablist = screen.getByRole("tablist", { name: "Session views" });
        expect(
          within(tablist).getByRole("tab", { name: /^chat$/i }),
        ).toHaveAttribute("aria-selected", "true");
      });

      thirdMount.rerender(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        const tablist = screen.getByRole("tablist", { name: "Session views" });
        expect(
          within(tablist).getByRole("tab", { name: /^(execution )?graph$/i }),
        ).toHaveAttribute("aria-selected", "true");
      });

      // Switching s1 back to Chat is also remembered on remount
      await user.click(
        within(screen.getByRole("tablist", { name: "Session views" })).getByRole(
          "tab",
          { name: /^chat$/i },
        ),
      );
      thirdMount.unmount();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      const fourthTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      expect(
        within(fourthTablist).getByRole("tab", { name: /^chat$/i }),
      ).toHaveAttribute("aria-selected", "true");
      expect(
        within(fourthTablist).getByRole("tab", { name: /^(execution )?graph$/i }),
      ).toHaveAttribute("aria-selected", "false");
    } finally {
      vi.mocked(api.listTeamworkRunsForSession).mockReset();
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([]);
      vi.mocked(api.getTeamworkRunSnapshot).mockReset();
    }
  });

  it("switches to the DAG view and closes the board drawer when clicking Open DAG on TeamworkMissionCard", async () => {
    const user = userEvent.setup();

    const completedRun = {
      id: "tw-run-open-dag",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "completed" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      completedRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: completedRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const openBoardBtn = await screen.findByRole("button", {
      name: /open board/i,
    });
    await user.click(openBoardBtn);
    expect(
      await screen.findByRole("complementary", { name: "Teamwork drawer" }),
    ).toBeInTheDocument();

    const openDagBtn = screen.getByRole("button", { name: /open dag/i });
    await user.click(openDagBtn);

    const tablist = screen.getByRole("tablist", { name: "Session views" });
    const dagTab = within(tablist).getByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();
  });

  it("scrolls chat to the bottom when submitting a Teamwork prompt with existing history", async () => {
    const user = userEvent.setup();

    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
      {
        id: "m-hist-1",
        session_id: "s1",
        role: "user",
        content: "Earlier question",
        created_at: "2026-12-14T00:00:00Z",
      },
      {
        id: "m-hist-2",
        session_id: "s1",
        role: "assistant",
        content: "Earlier answer",
        created_at: "2026-12-14T00:01:00Z",
      },
    ]);
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      id: "tw-run-scroll",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Plan and build feature",
      status: "planning",
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:02:00Z",
      updated_at: "2026-12-14T00:02:00Z",
    });

    render(
      <SessionView
        session={baseSession}
        initialTeamwork={true}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();

    const readingCol = screen.getByTestId("reading-column");
    const viewport = readingCol.parentElement?.parentElement as HTMLDivElement;
    let currentScrollTop = 100;
    Object.defineProperty(viewport, "scrollHeight", {
      value: 1800,
      configurable: true,
    });
    Object.defineProperty(viewport, "clientHeight", {
      value: 500,
      configurable: true,
    });
    Object.defineProperty(viewport, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        currentScrollTop = val;
      },
      configurable: true,
    });
    fireEvent.scroll(viewport);
    expect(currentScrollTop).toBe(100);

    const composer = screen.getByPlaceholderText(
      "Describe a complex task for the team to coordinate on...",
    );
    await user.type(composer, "Plan and build feature");
    await user.click(screen.getByRole("button", { name: "Launch Team" }));

    expect(
      await screen.findByLabelText("Agent teamwork mission"),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(currentScrollTop).toBe(1800);
    });
  });

  it("switches from DAG view back to Chat and scrolls to the bottom when submitting a prompt", async () => {
    const user = userEvent.setup();

    const runningRun = {
      id: "tw-run-dag-switch",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-dag-1",
        session_id: "s1",
        role: "user",
        content: "Initial prompt",
        created_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      runningRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: runningRun,
      tasks: [],
      notes: [],
    });
    vi.mocked(api.createMessage).mockResolvedValueOnce({
      id: "m-dag-2",
      session_id: "s1",
      role: "user",
      content: "Check status from DAG",
      created_at: "2026-12-14T00:02:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValueOnce(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const tablist = await screen.findByRole("tablist", {
      name: "Session views",
    });
    const dagTab = within(tablist).getByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });

    await user.click(dagTab);
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");

    const scrollIntoViewSpy = vi.spyOn(
      window.HTMLElement.prototype,
      "scrollIntoView",
    );

    try {
      const composer = screen.getByPlaceholderText(/message|goal|prompt/i);
      await user.type(composer, "Check status from DAG");
      await user.keyboard("{Enter}");

      await waitFor(() => {
        expect(chatTab).toHaveAttribute("aria-selected", "true");
        expect(dagTab).toHaveAttribute("aria-selected", "false");
      });

      await waitFor(() => {
        expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "auto" });
      });
    } finally {
      scrollIntoViewSpy.mockRestore();
    }
  });

  it("invokes onTeamworkStarted when submitting the first teamwork prompt", async () => {
    const user = userEvent.setup();
    const onTeamworkStarted = vi.fn();
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      id: "tw-1",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build feature",
      status: "planning",
      config_json: "{}",
      error: null,
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    });

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        initialTeamwork={true}
        onTeamworkStarted={onTeamworkStarted}
      />,
    );

    expect(
      screen.queryByRole("complementary", { name: /team setup & guardrails/i }),
    ).not.toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(
        "Describe a complex task for the team to coordinate on...",
      ),
      "Build feature",
    );
    await user.click(screen.getByRole("button", { name: "Launch Team" }));

    expect(onTeamworkStarted).toHaveBeenCalledTimes(1);
  });

  it("routes main chat messages to sendPrompt (live orchestrator) when teamwork run is running", async () => {
    const user = userEvent.setup();
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
    const runningRun = {
      id: "run-live",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build and test app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    };
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([runningRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: runningRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.connectAcpSession).toHaveBeenCalled();
    });

    const composer = await screen.findByPlaceholderText(
      "Message the orchestrator (e.g. restart QA, adjust tasks, check progress)...",
    );
    await user.type(composer, "Hey get QA step to start again{Enter}");

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Hey get QA step to start again",
        undefined,
      );
    });
    expect(api.addTeamworkNote).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
  });

  describe("Teamwork overall run wall-clock duration in main chat area", () => {
    it("surfaces live overall run duration in the main chat header/status bar, freezes on completion, and restores across tab switches, reload, and reconnect", async () => {
      const listeners = new Map<string, (event: { payload: unknown }) => void>();
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners.set(eventName, cb as (event: { payload: unknown }) => void);
        return () => {
          listeners.delete(eventName);
        };
      });

      const baseNowMs = Date.now();
      const startedAtIso = new Date(baseNowMs - 65_000).toISOString();
      const activeRun = {
        id: "tw-dur-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Surface teamwork durations",
        status: "running" as const,
        config_json: "{}",
        error: null,
        started_at: startedAtIso,
        completed_at: null,
        created_at: startedAtIso,
        updated_at: startedAtIso,
      };
      const sampleTask = {
        id: "task-1",
        run_id: "tw-dur-1",
        task_key: "T1",
        title: "Implement timers",
        description: "",
        acceptance_criteria: "",
        assigned_role: "frontend",
        agent_connection_id: null,
        depends_on_json: "[]",
        status: "in_progress" as const,
        use_worktree: false,
        worker_session_id: null,
        worktree_branch: null,
        worktree_merged: false,
        retry_count: 0,
        max_retries: 2,
        result_summary: null,
        rework_feedback: null,
        position: 0,
        started_at: startedAtIso,
        completed_at: null,
        created_at: startedAtIso,
        updated_at: startedAtIso,
      };

      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([activeRun]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: activeRun,
        tasks: [sampleTask],
        notes: [],
      });

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      const headerBadge = await screen.findByTestId(
        "session-teamwork-run-duration",
      );
      expect(headerBadge).toHaveAttribute("data-live", "true");
      expect(headerBadge.textContent).toMatch(/1m 0[5-9]s/);

      const missionDuration = screen.getByTestId("mission-run-duration");
      expect(missionDuration).toHaveAttribute("data-live", "true");

      // Switch to Execution Graph tab and back to Chat tab: header duration stays accurate
      fireEvent.click(screen.getByRole("tab", { name: /execution graph/i }));
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveAttribute("data-live", "true");
      fireEvent.click(screen.getByRole("tab", { name: /^chat$/i }));
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveAttribute("data-live", "true");

      // Simulate teamwork:run_updated transitioning to completed with persisted completed_at
      const completedAtIso = new Date(
        Date.parse(startedAtIso) + 135_000,
      ).toISOString();
      const completedRun = {
        ...activeRun,
        status: "completed" as const,
        completed_at: completedAtIso,
        updated_at: completedAtIso,
      };

      await act(async () => {
        listeners.get("teamwork:run_updated")?.({ payload: completedRun });
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-teamwork-run-duration"),
        ).toHaveAttribute("data-live", "false");
      });
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveTextContent("2m 15s");
      expect(screen.getByTestId("mission-run-duration")).toHaveAttribute(
        "data-live",
        "false",
      );
      expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
        "2m 15s",
      );

      // Simulate reload (unmount + remount) with persisted timestamps from backend
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([completedRun]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: completedRun,
        tasks: [{ ...sampleTask, status: "completed", completed_at: completedAtIso }],
        notes: [],
      });

      unmount();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const restoredBadge = await screen.findByTestId(
        "session-teamwork-run-duration",
      );
      expect(restoredBadge).toHaveAttribute("data-live", "false");
      expect(restoredBadge).toHaveTextContent("2m 15s");

      // Simulate remote worker reconnect updating run snapshot with latest timestamps
      const updatedCompletedAtIso = new Date(
        Date.parse(startedAtIso) + 185_000,
      ).toISOString();
      const reconnectedRun = {
        ...completedRun,
        completed_at: updatedCompletedAtIso,
        updated_at: updatedCompletedAtIso,
      };
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([
        reconnectedRun,
      ]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: reconnectedRun,
        tasks: [
          {
            ...sampleTask,
            status: "completed",
            completed_at: updatedCompletedAtIso,
          },
        ],
        notes: [],
      });

      await act(async () => {
        listeners.get("ws-reconnected")?.({ payload: null });
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-teamwork-run-duration"),
        ).toHaveTextContent("3m 05s");
      });
      expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
        "3m 05s",
      );
    });

    it("does not render the teamwork duration badge for normal non-teamwork sessions", async () => {
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(api.listTeamworkRunsForSession).toHaveBeenCalledWith("s1");
      });

      expect(
        screen.queryByTestId("session-teamwork-run-duration"),
      ).not.toBeInTheDocument();
    });

    it("renders the initial prompt as a user bubble in Chat for historical runs without duplicating persisted messages", async () => {
      const historicalRun = {
        id: "run-hist-prompt",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Audit database indexes and optimize slow queries",
        status: "completed" as const,
        config_json: JSON.stringify({ roles: [] }),
        error: null,
        started_at: "2026-12-24T10:00:00Z",
        completed_at: "2026-12-24T10:05:00Z",
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:05:00Z",
      };

      // Case 1: historical run with only assistant reply in messages -> fallback user bubble appears
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([
        historicalRun,
      ]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: historicalRun,
        tasks: [],
        notes: [],
      });
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-plan",
          session_id: "s1",
          role: "assistant",
          content: "Created index audit plan.",
          created_at: "2026-12-24T10:01:00Z",
        },
      ]);

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      await waitFor(() => {
        expect(
          document.querySelector('[data-message-id="teamwork-goal-run-hist-prompt"]'),
        ).toBeInTheDocument();
      });
      const fallbackBubble = document.querySelector(
        '[data-message-id="teamwork-goal-run-hist-prompt"]',
      ) as HTMLElement;
      expect(fallbackBubble).toHaveTextContent(
        "Audit database indexes and optimize slow queries",
      );

      unmount();

      // Case 2: persisted user message exists -> no duplicate synthetic bubble
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-user-persisted",
          session_id: "s1",
          role: "user",
          content: "Audit database indexes and optimize slow queries",
          created_at: "2026-12-24T10:00:00Z",
        },
        {
          id: "m-plan",
          session_id: "s1",
          role: "assistant",
          content: "Created index audit plan.",
          created_at: "2026-12-24T10:01:00Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(
          document.querySelector('[data-message-id="m-user-persisted"]'),
        ).toBeInTheDocument();
      });
      expect(
        document.querySelector('[data-message-id="teamwork-goal-run-hist-prompt"]'),
      ).not.toBeInTheDocument();
    });

    it("shows Teamwork subtask context banner with breadcrumb and navigates back to parent Teamwork session", async () => {
      const user = userEvent.setup();
      const onOpenSession = vi.fn();

      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t2",
        title: "[T2] Update Mission Control UI",
        parent_session_id: "s-parent-tw",
      };

      const parentRun = {
        id: "run-parent-44",
        session_id: "s-parent-tw",
        preset_id: null,
        goal_prompt: "Fix Mission Control Teamwork nesting",
        status: "running" as const,
        config_json: JSON.stringify({ roles: [] }),
        error: null,
        started_at: "2026-12-24T10:00:00Z",
        completed_at: null,
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:01:00Z",
      };

      const matchingTask = {
        id: "task-t2",
        run_id: "run-parent-44",
        task_key: "T2",
        title: "Update Mission Control UI",
        description: "Nest subtasks under parent session",
        acceptance_criteria: "Tests pass",
        assigned_role: "frontend_engineer",
        agent_connection_id: null,
        depends_on_json: "[]",
        status: "in_progress" as const,
        use_worktree: false,
        worker_session_id: "s-worker-t2",
        worktree_branch: null,
        worktree_merged: false,
        worktree_merge_error: null,
        retry_count: 0,
        max_retries: 2,
        result_summary: null,
        rework_feedback: null,
        position: 1,
        started_at: "2026-12-24T10:01:00Z",
        completed_at: null,
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:01:00Z",
      };

      vi.mocked(api.getSession).mockResolvedValue({
        ...baseSession,
        id: "s-parent-tw",
        title: "Ship Mission Control improvements",
      });
      vi.mocked(api.listTeamworkRunsForSession).mockImplementation(async (sid) =>
        sid === "s-parent-tw" ? [parentRun] : [],
      );
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: parentRun,
        tasks: [matchingTask],
        notes: [],
      });

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={onOpenSession}
        />,
      );

      const banner = await screen.findByTestId("teamwork-child-session-banner");
      expect(banner).toHaveTextContent("Teamwork Subtask");

      await waitFor(() => {
        expect(screen.getByTestId("teamwork-child-task-key")).toHaveTextContent(
          "T2",
        );
      });
      expect(banner).toHaveTextContent("frontend engineer");
      expect(banner).toHaveTextContent("Ship Mission Control improvements");
      expect(banner).toHaveTextContent("Update Mission Control UI");

      // Clicking "Back to Parent Teamwork" navigates back to the parent session
      await user.click(screen.getByTestId("teamwork-back-to-parent-btn"));
      expect(onOpenSession).toHaveBeenCalledWith("s-parent-tw");

      // Clicking the parent breadcrumb link also navigates to the parent session
      await user.click(
        within(banner).getByRole("button", {
          name: "Ship Mission Control improvements",
        }),
      );
      expect(onOpenSession).toHaveBeenCalledTimes(2);
      expect(onOpenSession).toHaveBeenLastCalledWith("s-parent-tw");
    });

    it("does not render Teamwork child session banner for top-level sessions without parent_session_id", async () => {
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalled();
      });
      expect(
        screen.queryByTestId("teamwork-child-session-banner"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("readonly-child-session-footer"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("What would you like to work on?"),
      ).toBeInTheDocument();
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });

    it("hides empty-chat prompt and composer on Teamwork child sessions and renders a read-only footer", async () => {
      const user = userEvent.setup();
      const onOpenSession = vi.fn();

      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t3",
        title: "[T3] Implement new Telegram slash commands",
        parent_session_id: "s-parent-tw",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={onOpenSession}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith("s-worker-t3");
      });

      // Top starter prompt and quick chips should not appear
      expect(
        screen.queryByText("What would you like to work on?"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Explain this codebase"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Coordinate a multi-agent team"),
      ).not.toBeInTheDocument();

      // Composer input/form should not be rendered
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(document.querySelector("form")).not.toBeInTheDocument();

      // Read-only empty state and slim footer should be shown
      expect(
        screen.getByTestId("readonly-child-empty-state"),
      ).toHaveTextContent("No output recorded yet.");
      const footer = screen.getByTestId("readonly-child-session-footer");
      expect(footer).toHaveTextContent("Read-only subtask output");

      // Clicking "parent session" in the read-only footer navigates to parent
      await user.click(
        within(footer).getByRole("button", { name: "parent session" }),
      );
      expect(onOpenSession).toHaveBeenCalledWith("s-parent-tw");
    });

    it("renders resolved agent name and model next to the turns/steps chip in the read-only footer", async () => {
      const childSession: Session = {
        ...baseSession,
        id: "s-worker-agent-model",
        title: "[Worker] Resolve agent + model footer",
        parent_session_id: "s-parent-am",
        agent_connection_id: "a1",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.getSessionStats).mockResolvedValue({
        turns: 0,
        steps: 3,
        llmMs: 0,
        toolMs: 0,
        ttftSumMs: 0,
        ttftCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        totalTokens: 0,
        contextUsed: null,
        contextSize: null,
      });

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith("s-worker-agent-model");
        expect(api.connectAcpSession).toHaveBeenCalledWith("s-worker-agent-model");
      });

      const footer = screen.getByTestId("readonly-child-session-footer");
      await waitFor(() => {
        expect(footer).toHaveTextContent("Read-only subtask output");
        expect(footer).toHaveTextContent("Agent: Antigravity");
        expect(footer).toHaveTextContent("Model: Gemini 4 Neon");
      });
      const mobileMeta = within(footer).getByTestId(
        "readonly-child-session-footer-meta-mobile",
      );
      expect(mobileMeta.className).toContain("sm:hidden");
      expect(mobileMeta.textContent).toBe(
        "Agent: Antigravity · Model: Gemini 4 Neon · Thinking: High",
      );
      expect(mobileMeta.textContent?.startsWith(" · ")).toBe(false);
      const telemetryBar = screen.getByTestId("session-telemetry-bar");
      expect(telemetryBar).toHaveTextContent("0 turns 3 steps");
      // The footer row sits directly adjacent to the telemetry chip
      expect(footer.nextElementSibling).toBe(telemetryBar);
      // Footer remains read-only: the only control is the parent-session link
      expect(
        Array.from(
          footer.querySelectorAll(
            "button, select, input, [role='combobox'], [role='listbox']",
          ),
        ),
      ).toHaveLength(1);
      expect(
        within(footer).getByRole("button", { name: "parent session" }),
      ).toBeInTheDocument();
    });

    it("hides agent and model parts when they cannot be resolved", async () => {
      const childSession: Session = {
        ...baseSession,
        id: "s-worker-no-agent",
        title: "[Worker] No agent/model",
        parent_session_id: "s-parent-na",
        agent_connection_id: "unknown-agent",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
      vi.mocked(api.connectAcpSession).mockResolvedValue([]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith("s-worker-no-agent");
        expect(api.listAgentConnections).toHaveBeenCalled();
        expect(api.connectAcpSession).toHaveBeenCalledWith("s-worker-no-agent");
      });

      // Flush the resolved agent-list/config-options state commits before
      // asserting: a fallback that renders the raw agent id or model value
      // must not slip past while the lookups are still pending.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const footer = screen.getByTestId("readonly-child-session-footer");
      expect(footer).toHaveTextContent(
        "Read-only subtask output — control this run from the parent session.",
      );
      expect(footer).not.toHaveTextContent("Agent:");
      expect(footer).not.toHaveTextContent("Model:");
      expect(
        within(footer).queryByTestId(
          "readonly-child-session-footer-meta-mobile",
        ),
      ).not.toBeInTheDocument();
    });

    it("displays output messages on a read-only Teamwork child session without Quote action or composer", async () => {
      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t4",
        title: "[T4] Verify worker output",
        parent_session_id: "s-parent-tw",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "msg-worker-1",
          session_id: "s-worker-t4",
          role: "assistant",
          content: "Implemented slash commands and verified all unit tests.",
          created_at: "2026-12-24T10:02:00Z",
        },
      ]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      expect(
        await screen.findByText(
          "Implemented slash commands and verified all unit tests.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("readonly-child-empty-state"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("What would you like to work on?"),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Quote message" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("readonly-child-session-footer"),
      ).toBeInTheDocument();
    });

    it("hides Restore Checkpoint, inline rename, Fork, Quote, and Remember while keeping Copy and inspection controls in read-only child sessions", async () => {
      const user = userEvent.setup();
      const childSession: Session = {
        ...baseSession,
        id: "s-captain-child-ro",
        title: "Captain Child: Fix auth",
        parent_session_id: "s-captain-parent",
        worktree_path: "/repos/helix/.helix-worktrees/fix-auth",
        worktree_branch: "helix/fix-auth",
      };

      const checkpoint = {
        id: "cp-child-turn-1",
        sessionId: childSession.id,
        turnId: "turn-1",
        messageId: "msg-child-user-1",
        worktreePath: "/repos/helix/.helix-worktrees/fix-auth",
        repoRoot: "/repos/helix",
        gitRef: "refs/helix/checkpoints/s-captain-child-ro/turn-1",
        commitSha: "abcdef1234567890",
        headSha: "1111111111111111",
        treeSha: "2222222222222222",
        promptPreview: "Fix auth regression",
        changedFilesCount: 2,
        createdAt: "2026-12-27T10:00:00Z",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "msg-child-user-1",
          session_id: childSession.id,
          role: "user",
          content: "Fix auth regression",
          attachments: "[]",
          created_at: "2026-12-27T10:00:00Z",
        },
        {
          id: "msg-child-asst-1",
          session_id: childSession.id,
          role: "assistant",
          content: "Patched token refresh and verified tests.",
          created_at: "2026-12-27T10:01:00Z",
        },
      ]);
      vi.mocked(api.listWorktreeCheckpoints).mockResolvedValue([checkpoint]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
          inDrawer={true}
        />,
      );

      expect(
        await screen.findByText("Patched token refresh and verified tests."),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(api.listWorktreeCheckpoints).toHaveBeenCalledWith(childSession.id);
      });

      // Mutating & composer-dependent controls are hidden
      expect(
        screen.queryByTestId("timeline-restore-checkpoint-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Rename chat" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Fork from here" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Quote message" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Remember message" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Create git worktree" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

      // Double-clicking the session title must not open an inline rename input
      await user.dblClick(
        screen.getByRole("heading", { name: "Captain Child: Fix auth" }),
      );
      expect(screen.queryByLabelText("Rename chat")).not.toBeInTheDocument();

      // Pure inspection controls remain intact
      expect(
        screen.getByRole("button", { name: "Copy message" }),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("readonly-child-session-footer"),
      ).toBeInTheDocument();
    });

    it("also hides mutating controls when explicit readOnly={true} prop is passed on a standalone session", async () => {
      const user = userEvent.setup();
      const standaloneSession: Session = {
        ...baseSession,
        id: "s-explicit-ro",
        title: "Inspectable Standalone Session",
        worktree_path: "/repos/helix/.helix-worktrees/ro-check",
        worktree_branch: "helix/ro-check",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "msg-ro-user-1",
          session_id: standaloneSession.id,
          role: "user",
          content: "Audit endpoints",
          attachments: "[]",
          created_at: "2026-12-27T11:00:00Z",
        },
        {
          id: "msg-ro-asst-1",
          session_id: standaloneSession.id,
          role: "assistant",
          content: "Completed audit of all endpoints.",
          created_at: "2026-12-27T11:01:00Z",
        },
      ]);
      vi.mocked(api.listWorktreeCheckpoints).mockResolvedValue([
        {
          id: "cp-ro-1",
          sessionId: standaloneSession.id,
          turnId: "turn-1",
          messageId: "msg-ro-user-1",
          worktreePath: "/repos/helix/.helix-worktrees/ro-check",
          repoRoot: "/repos/helix",
          gitRef: "refs/helix/checkpoints/s-explicit-ro/turn-1",
          commitSha: "fedcba0987654321",
          headSha: "1111111111111111",
          treeSha: "2222222222222222",
          promptPreview: "Audit endpoints",
          changedFilesCount: 1,
          createdAt: "2026-12-27T11:00:00Z",
        },
      ]);

      render(
        <SessionView
          session={standaloneSession}
          readOnly={true}
          onBack={vi.fn()}
        />,
      );

      expect(
        await screen.findByText("Completed audit of all endpoints."),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(api.listWorktreeCheckpoints).toHaveBeenCalledWith(
          standaloneSession.id,
        );
      });

      expect(
        screen.queryByTestId("timeline-restore-checkpoint-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Rename chat" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Fork from here" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Quote message" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Remember message" }),
      ).not.toBeInTheDocument();
      await user.dblClick(screen.getByText("Inspectable Standalone Session"));
      expect(screen.queryByLabelText("Rename chat")).not.toBeInTheDocument();

      // Copy stays available
      expect(
        screen.getByRole("button", { name: "Copy message" }),
      ).toBeInTheDocument();
    });

    it("retains Restore Checkpoint, inline rename, Fork, Quote, Remember, and Copy on normal editable sessions", async () => {
      const editableSession: Session = {
        ...baseSession,
        id: "s-editable-normal",
        title: "Editable Session",
        worktree_path: "/repos/helix/.helix-worktrees/editable",
        worktree_branch: "helix/editable",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "msg-ed-user-1",
          session_id: editableSession.id,
          role: "user",
          content: "Implement feature",
          attachments: "[]",
          created_at: "2026-12-27T12:00:00Z",
        },
        {
          id: "msg-ed-asst-1",
          session_id: editableSession.id,
          role: "assistant",
          content: "Feature implemented.",
          created_at: "2026-12-27T12:01:00Z",
        },
      ]);
      vi.mocked(api.listWorktreeCheckpoints).mockResolvedValue([
        {
          id: "cp-ed-1",
          sessionId: editableSession.id,
          turnId: "turn-1",
          messageId: "msg-ed-user-1",
          worktreePath: "/repos/helix/.helix-worktrees/editable",
          repoRoot: "/repos/helix",
          gitRef: "refs/helix/checkpoints/s-editable-normal/turn-1",
          commitSha: "1234567890abcdef",
          headSha: "1111111111111111",
          treeSha: "2222222222222222",
          promptPreview: "Implement feature",
          changedFilesCount: 1,
          createdAt: "2026-12-27T12:00:00Z",
        },
      ]);

      render(
        <SessionView
          session={editableSession}
          onBack={vi.fn()}
        />,
      );

      expect(await screen.findByText("Feature implemented.")).toBeInTheDocument();
      expect(
        await screen.findByTestId("timeline-restore-checkpoint-btn"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Rename chat" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Fork from here" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Quote message" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Remember message" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Copy message" }),
      ).toBeInTheDocument();
    });
  });

  describe("Captain subagent composer chip and TTL cleanup", () => {
    it("hides the 'N subagents' composer chip in Captain sessions while rendering it in standard sessions", async () => {
      const nowIso = new Date().toISOString();
      const subagentMessages: Message[] = [
        {
          id: "m-sub-1",
          session_id: "s1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-recent-1",
            title: "Image Generator",
            status: "completed",
          }),
          created_at: nowIso,
        },
        {
          id: "m-sub-2",
          session_id: "s1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-running-1",
            title: "Research Worker",
            status: "running",
          }),
          created_at: nowIso,
        },
      ];

      vi.mocked(api.listMessagesForSession).mockResolvedValue(subagentMessages);

      // Standard non-Captain session: composer chip MUST be visible
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /2 subagents/i }),
        ).toBeInTheDocument();
      });
      unmount();

      // Captain session: composer chip MUST be hidden
      const captainSession: Session = {
        ...baseSession,
        id: "captain-sub-1",
        title: "Captain",
        session_kind: "captain",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        subagentMessages.map((m) => ({ ...m, session_id: captainSession.id })),
      );

      render(<SessionView session={captainSession} onBack={vi.fn()} />);
      await screen.findByTestId("session-captain-badge");
      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith(
          captainSession.id,
        );
      });
      expect(
        screen.queryByRole("button", { name: /\d+\s+subagent/i }),
      ).not.toBeInTheDocument();
    });

    it("prunes expired completed subagents in Captain sessions but retains them in standard sessions", async () => {
      const expiredIso = new Date(Date.now() - 45 * 60 * 1000).toISOString();
      const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

      const mixedSubagentMessages: Message[] = [
        {
          id: "m-sub-old",
          session_id: "s-old",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-old-1",
            title: "Stale Worker",
            status: "completed",
          }),
          created_at: expiredIso,
        },
        {
          id: "m-sub-recent",
          session_id: "s-old",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-recent-2",
            title: "Fresh Worker",
            status: "completed",
          }),
          created_at: recentIso,
        },
      ];

      // Standard session keeps both old and recent completed subagents (2 subagents)
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        mixedSubagentMessages.map((m) => ({ ...m, session_id: baseSession.id })),
      );
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /2 subagents/i }),
        ).toBeInTheDocument();
      });
      unmount();

      // Captain session prunes the 45-minute-old completed subagent, keeping only Fresh Worker
      const captainSession: Session = {
        ...baseSession,
        id: "captain-prune-1",
        title: "Captain",
        session_kind: "captain",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        mixedSubagentMessages.map((m) => ({
          ...m,
          session_id: captainSession.id,
        })),
      );

      render(<SessionView session={captainSession} onBack={vi.fn()} />);
      await screen.findByTestId("session-captain-badge");
      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith(
          captainSession.id,
        );
      });

      // Open the inspector/tools drawer to verify only the non-expired subagent remains
      const toolsToggle = screen.getByRole("button", {
        name: "Toggle side panel",
      });
      fireEvent.click(toolsToggle);

      await waitFor(() => {
        expect(screen.getByText("Fresh Worker")).toBeInTheDocument();
      });
      expect(screen.queryByText("Stale Worker")).not.toBeInTheDocument();
    });

    it("renders Teamwork toggle + Team Preset picker in Captain composer (even in Simple Mode), passes executionPreference cleanly, and auto-resets after send", async () => {
      const user = userEvent.setup();
      const savedPreset = {
        id: "preset-fullstack",
        name: "Full-Stack Squad",
        description: "Frontend + Backend + QA",
        roles_json: JSON.stringify([
          { role: "planner", label: "Planner", enabled: true },
          { role: "implementer", label: "Implementer", enabled: true },
          { role: "tester", label: "Tester", enabled: true },
        ]),
        max_parallel_workers: 3,
        max_retries: 4,
        auto_run_plan: true,
        auto_approve_workers: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([savedPreset]);
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
      vi.mocked(api.startTeamworkRun).mockClear();

      const captainSession: Session = {
        ...baseSession,
        id: "captain-tw-1",
        project_id: null,
        title: "Workspace Captain",
        session_kind: "captain",
      };

      render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        />,
      );

      await screen.findByTestId("captain-workstreams-toggle");
      expect(
        screen.queryByTestId("session-captain-badge"),
      ).not.toBeInTheDocument();

      // Teamwork toggle is rendered in Captain composer even in Simple Mode, defaulting to Off
      const toggle = screen.getByRole("switch", {
        name: /enable agent teamwork/i,
      });
      expect(toggle).toHaveAttribute("aria-checked", "false");

      // Toggle Teamwork On -> defaults to Auto, does NOT show local Execution Graph tab bar
      await user.click(toggle);
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.queryByRole("tablist", { name: "Session views" }),
      ).not.toBeInTheDocument();

      const presetTrigger = screen.getByRole("button", {
        name: /configure team setup/i,
      });
      expect(presetTrigger).toHaveTextContent("Auto");

      // Send a message with default Teamwork (Auto, no preset selected)
      const textarea = screen.getByPlaceholderText(
        /describe a goal for captain to run with agent teamwork/i,
      );
      fireEvent.change(textarea, {
        target: { value: "Build the billing dashboard" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Build the billing dashboard",
          undefined,
          {
            requestTeamwork: true,
            teamPresetId: null,
            teamPresetName: null,
          },
        );
      });
      // Must NOT launch a local Teamwork run on the Captain session itself
      expect(api.startTeamworkRun).not.toHaveBeenCalled();
      // User's persisted visible chat message stays 100% clean
      expect(api.createMessage).toHaveBeenCalledWith(
        "captain-tw-1",
        "user",
        "Build the billing dashboard",
      );
      // Auto-resets back to Off after send
      await waitFor(() => {
        expect(
          screen.getByRole("switch", { name: /enable agent teamwork/i }),
        ).toHaveAttribute("aria-checked", "false");
      });

      // Now toggle On again, pick a specific saved Team Preset, and verify menu hides local-only setup items
      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      expect(
        within(menu).queryByRole("menuitem", {
          name: /edit team & guardrails/i,
        }),
      ).not.toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      ).toBeInTheDocument();

      await user.click(
        within(menu).getByRole("menuitem", { name: /Full-Stack Squad/i }),
      );
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Full-Stack Squad");

      fireEvent.change(textarea, {
        target: { value: "Refactor auth middleware" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Refactor auth middleware",
          undefined,
          {
            requestTeamwork: true,
            teamPresetId: "preset-fullstack",
            teamPresetName: "Full-Stack Squad",
          },
        );
      });
      expect(api.startTeamworkRun).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(
          screen.getByRole("switch", { name: /enable agent teamwork/i }),
        ).toHaveAttribute("aria-checked", "false");
      });

      // Next quick message sends normally without executionPreference
      fireEvent.change(textarea, { target: { value: "Status check?" } });
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Status check?",
          undefined,
        );
      });
    });

    it("applies global Captain delegation preference when Teamwork toggle is off, omits it for auto, and lets composer Teamwork override", async () => {
      const user = userEvent.setup();
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
      const captainSession: Session = {
        ...baseSession,
        id: "captain-delegation-1",
        project_id: null,
        title: "Workspace Captain",
        session_kind: "captain",
      };

      // Standard global preference
      const standardView = render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            captainDelegationPreference: "standard",
          }}
        />,
      );
      await screen.findByTestId("session-captain-badge");
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Quick one-line fix" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-delegation-1",
          "Quick one-line fix",
          undefined,
          { requestTeamwork: false, delegationPreference: "standard" },
        );
      });
      standardView.unmount();
      vi.mocked(api.sendPrompt).mockClear();

      // Teamwork global preference
      const teamworkView = render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            captainDelegationPreference: "teamwork",
          }}
        />,
      );
      await screen.findByTestId("session-captain-badge");
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Build the dashboard" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-delegation-1",
          "Build the dashboard",
          undefined,
          { requestTeamwork: false, delegationPreference: "teamwork" },
        );
      });
      teamworkView.unmount();
      vi.mocked(api.sendPrompt).mockClear();

      // Auto preference sends a normal prompt without executionPreference
      const autoView = render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, captainDelegationPreference: "auto" }}
        />,
      );
      await screen.findByTestId("session-captain-badge");
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Status check?" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-delegation-1",
          "Status check?",
          undefined,
        );
      });
      autoView.unmount();
      vi.mocked(api.sendPrompt).mockClear();

      // Composer Teamwork toggle takes precedence over the global standard preference
      render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            captainDelegationPreference: "standard",
          }}
        />,
      );
      await screen.findByTestId("session-captain-badge");
      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      fireEvent.change(
        screen.getByPlaceholderText(
          /describe a goal for captain to run with agent teamwork/i,
        ),
        { target: { value: "Refactor auth layers" } },
      );
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-delegation-1",
          "Refactor auth layers",
          undefined,
          {
            requestTeamwork: true,
            teamPresetId: null,
            teamPresetName: null,
          },
        );
      });
    });

    it("embeds the shared execution_preference block in queued Captain prompts for global preference and Teamwork toggle", async () => {
      const user = userEvent.setup();
      const captainSession: Session = {
        ...baseSession,
        id: "captain-delegation-queue-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };
      const mockBusyCaptain = () => {
        vi.mocked(api.getCaptainLiveState).mockResolvedValue({
          sessionId: captainSession.id,
          state: "thinking",
          summary: "Reviewing workstream updates…",
          activeChildCount: 1,
          activeTurnKind: "wakeup",
          consecutiveWakeups: 1,
          loopGuardPaused: false,
          recentTraces: [],
          updatedAt: "2026-12-28T00:00:00Z",
        });
      };
      const queueResponse = {
        items: [],
        paused: false,
        priorityId: null,
      };

      // Global teamwork preference queued while Captain is reviewing updates
      mockBusyCaptain();
      vi.mocked(api.enqueuePendingMessage).mockResolvedValueOnce(queueResponse);
      const globalView = render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            captainDelegationPreference: "teamwork",
          }}
        />,
      );
      const queuedTextarea = (await screen.findByPlaceholderText(
        "Reviewing updates… send anytime to queue next",
      )) as HTMLTextAreaElement;
      await user.type(queuedTextarea, "Ship the feature");
      await user.click(screen.getByRole("button", { name: "Queue message" }));
      await waitFor(() => {
        expect(api.enqueuePendingMessage).toHaveBeenCalledWith(
          captainSession.id,
          expect.objectContaining({
            text: "Ship the feature",
            persistedUserContent: "Ship the feature",
            promptText: expect.stringContaining(
              "global Captain delegation preference is **Agent Teamwork**",
            ),
          }),
        );
      });
      const globalQueuedInput = vi.mocked(api.enqueuePendingMessage).mock
        .calls[0][1];
      expect(globalQueuedInput.promptText).toContain("<execution_preference>");
      expect(globalQueuedInput.promptText?.endsWith("Ship the feature")).toBe(
        true,
      );
      expect(globalQueuedInput.persistedUserContent).not.toContain(
        "<execution_preference>",
      );
      globalView.unmount();
      vi.mocked(api.enqueuePendingMessage).mockClear();

      // Composer Teamwork toggle queued while Captain is reviewing updates
      mockBusyCaptain();
      vi.mocked(api.enqueuePendingMessage).mockResolvedValueOnce(queueResponse);
      render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, captainDelegationPreference: "auto" }}
        />,
      );
      const toggleTextarea = (await screen.findByPlaceholderText(
        "Reviewing updates… send anytime to queue next",
      )) as HTMLTextAreaElement;
      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.type(toggleTextarea, "Plan and build the feature");
      await user.click(screen.getByRole("button", { name: "Queue message" }));
      await waitFor(() => {
        expect(api.enqueuePendingMessage).toHaveBeenCalledWith(
          captainSession.id,
          expect.objectContaining({
            text: "Plan and build the feature",
            persistedUserContent: "Plan and build the feature",
            promptText: expect.stringContaining(
              "No specific Team Preset was selected; pass `autoTeam: true` to `app_start_teamwork` so the Planner designs tailored roles automatically.",
            ),
          }),
        );
      });
      const teamworkQueuedInput = vi.mocked(api.enqueuePendingMessage).mock
        .calls[0][1];
      expect(teamworkQueuedInput.promptText).toContain(
        "explicitly enabled **Agent Teamwork**",
      );
      expect(
        teamworkQueuedInput.promptText?.match(/Honor this preference/g),
      ).toHaveLength(1);
      expect(teamworkQueuedInput.promptText?.endsWith("Plan and build the feature")).toBe(
        true,
      );
      expect(teamworkQueuedInput.persistedUserContent).not.toContain(
        "<execution_preference>",
      );
    });

    it("opens TeamPresetModal from Captain Teamwork picker, auto-selects created preset, preserves draft, and supports editing presets", async () => {
      const user = userEvent.setup();
      const captainSession: Session = {
        ...baseSession,
        id: "captain-tw-modal-1",
        title: "Captain",
        session_kind: "captain",
      };
      const existingPreset = {
        id: "preset-existing",
        name: "Core Squad",
        description: "Existing preset",
        project_id: "p1",
        roles_json: JSON.stringify([
          {
            role: "planner",
            label: "Planner",
            agentConnectionId: "a1",
            configOptions: {},
            instructions: "Plan it",
          },
        ]),
        max_parallel_workers: 3,
        max_retries: 5,
        auto_run_plan: false,
        auto_approve_workers: true,
        auto_merge_worktrees: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };
      const createdPreset = {
        ...existingPreset,
        id: "preset-created-captain",
        name: "Captain Strike Team",
        description: "Fast parallel team",
      };
      const updatedPreset = {
        ...existingPreset,
        name: "Core Squad Renamed",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([existingPreset]);
      vi.mocked(api.createTeamPreset).mockResolvedValue(createdPreset);
      vi.mocked(api.updateTeamPreset).mockResolvedValue(updatedPreset);

      render(<SessionView session={captainSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByRole(
        "textbox",
      )) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: "Keep this Captain draft intact!" },
      });

      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      await user.click(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      );

      const dialog = screen.getByRole("dialog", {
        name: /create team preset/i,
      });
      await user.type(
        within(dialog).getByLabelText(/team name/i),
        "Captain Strike Team",
      );
      await user.click(
        within(dialog).getByRole("button", { name: /save & select/i }),
      );

      await waitFor(() => {
        expect(api.createTeamPreset).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      // Auto-selected, Teamwork stays ON, and draft text is untouched
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Captain Strike Team");
      expect(textarea.value).toBe("Keep this Captain draft intact!");

      // Quick-edit existing preset from picker
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /edit core squad/i }),
      );
      const editDialog = screen.getByRole("dialog", {
        name: /edit team preset/i,
      });
      const editNameInput = within(editDialog).getByLabelText(/team name/i);
      await user.clear(editNameInput);
      await user.type(editNameInput, "Core Squad Renamed");
      await user.click(
        within(editDialog).getByRole("button", { name: /save changes/i }),
      );

      await waitFor(() => {
        expect(api.updateTeamPreset).toHaveBeenCalledWith(
          "preset-existing",
          expect.objectContaining({ name: "Core Squad Renamed" }),
        );
      });
      expect(textarea.value).toBe("Keep this Captain draft intact!");
    });

    it("opens TeamPresetModal from normal chat Teamwork picker, auto-selects created preset, and preserves draft", async () => {
      const user = userEvent.setup();
      const createdPreset = {
        id: "preset-normal-1",
        name: "Normal Chat Squad",
        description: "Custom team",
        project_id: "p1",
        roles_json: JSON.stringify([
          {
            role: "planner",
            label: "Planner",
            agentConnectionId: "a1",
            configOptions: {},
            instructions: "Plan",
          },
        ]),
        max_parallel_workers: 3,
        max_retries: 10,
        auto_run_plan: false,
        auto_approve_workers: true,
        auto_merge_worktrees: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([]);
      vi.mocked(api.createTeamPreset).mockResolvedValue(createdPreset);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByRole(
        "textbox",
      )) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: "Preserve my normal chat draft" },
      });

      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      await user.click(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      );

      const dialog = screen.getByRole("dialog", {
        name: /create team preset/i,
      });
      await user.type(
        within(dialog).getByLabelText(/team name/i),
        "Normal Chat Squad",
      );
      await user.click(
        within(dialog).getByRole("button", { name: /save & select/i }),
      );

      await waitFor(() => {
        expect(api.createTeamPreset).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Normal Chat Squad");
      expect(textarea.value).toBe("Preserve my normal chat draft");
    });

    it("keeps normal non-Captain Teamwork launch behavior unchanged when Teamwork toggle is enabled", async () => {
      const user = userEvent.setup();
      vi.mocked(api.startTeamworkRun).mockClear();
      vi.mocked(api.sendPrompt).mockClear();
      vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
        id: "tw-normal-1",
        session_id: baseSession.id,
        preset_id: null,
        goal_prompt: "Implement dark mode",
        status: "planning",
        config_json: "{}",
        error: null,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const toggle = await screen.findByRole("switch", {
        name: /enable agent teamwork/i,
      });
      await user.click(toggle);

      // Normal session still shows local Execution Graph tab strip and Launch Team button
      expect(
        screen.getByRole("tablist", { name: "Session views" }),
      ).toBeInTheDocument();

      const textarea = screen.getByPlaceholderText(
        /describe a complex task for the team/i,
      );
      fireEvent.change(textarea, {
        target: { value: "Implement dark mode" },
      });
      await user.click(screen.getByRole("button", { name: /launch team/i }));

      await waitFor(() => {
        expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
      });
      expect(api.sendPrompt).not.toHaveBeenCalled();
    });

    it("lets users type and queue a message immediately while Captain is reviewing workstream updates", async () => {
      const user = userEvent.setup();
      const captainSession = {
        ...baseSession,
        id: "captain-wakeup-queue-1",
        title: "Workspace Captain",
        session_kind: "captain" as const,
      };
      vi.mocked(api.getCaptainLiveState).mockResolvedValue({
        sessionId: captainSession.id,
        state: "thinking",
        summary: "Reviewing workstream updates…",
        activeChildCount: 1,
        activeTurnKind: "wakeup",
        consecutiveWakeups: 1,
        loopGuardPaused: false,
        recentTraces: [],
        updatedAt: "2026-12-28T00:00:00Z",
      });
      vi.mocked(api.enqueuePendingMessage).mockResolvedValueOnce({
        items: [
          {
            id: "pending-captain-1",
            text: "Please prioritize PR #420 next",
            attachments: [],
            quotedSnippets: [],
            browserComments: [],
            diffComments: [],
            createdAt: Date.now(),
          },
        ],
        paused: false,
        priorityId: null,
      });

      render(<SessionView session={captainSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Reviewing updates… send anytime to queue next",
      )) as HTMLTextAreaElement;
      expect(textarea).not.toBeDisabled();

      await user.type(textarea, "Please prioritize PR #420 next");
      const queueBtn = screen.getByRole("button", { name: "Queue message" });
      expect(queueBtn).toBeEnabled();
      expect(queueBtn).toHaveAttribute(
        "title",
        "Queue message — sends right after review",
      );

      await user.click(queueBtn);

      await waitFor(() => {
        expect(api.enqueuePendingMessage).toHaveBeenCalledWith(
          captainSession.id,
          expect.objectContaining({
            text: "Please prioritize PR #420 next",
          }),
        );
      });
      expect(textarea.value).toBe("");
      expect(
        await screen.findByText(
          "Queued — sends right after Captain finishes reviewing",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Please prioritize PR #420 next"),
      ).toBeInTheDocument();
    });

    it("counts only active/in-flight workstreams (excluding merged) on the Captain Workstreams header badge", async () => {
      const captainSession: Session = {
        ...baseSession,
        id: "captain-badge-count-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };
      const baseWs = {
        projectId: "p1",
        projectName: "helix-acp",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt",
        worktreeBranch: "feat/test",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        dismissedAt: null,
        lastMessagePreview: "Working...",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:01:00Z",
      };
      const mergedItems = Array.from({ length: 18 }, (_, i) => ({
        ...baseWs,
        sessionId: `ws-merged-${i + 1}`,
        title: `Merged PR #${i + 1}`,
        state: "merged" as const,
        workstreamStatus: "merged",
      }));
      vi.mocked(api.listCaptainWorkstreams).mockResolvedValueOnce([
        {
          ...baseWs,
          sessionId: "ws-running-1",
          title: "Running workstream",
          state: "running",
          isRunning: true,
        },
        {
          ...baseWs,
          sessionId: "ws-ready-1",
          title: "Ready workstream",
          state: "ready",
          workstreamStatus: "ready",
        },
        {
          ...baseWs,
          sessionId: "ws-failed-1",
          title: "Failed workstream",
          state: "failed",
          workstreamStatus: "failed",
        },
        {
          ...baseWs,
          sessionId: "ws-queued-1",
          title: "Queued workstream",
          state: "idle",
          isQueued: true,
          queuePosition: 1,
        },
        ...mergedItems,
      ]);

      render(<SessionView session={captainSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(
          screen.getByTestId("captain-workstreams-toggle-count"),
        ).toHaveTextContent("4");
      });
    });

    it("expands windowed messages, scrolls to exact target messageId, highlights it, and clears highlight after timeout", async () => {
      const captainSession: Session = {
        ...baseSession,
        id: "captain-jump-window-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };
      // 95 messages > INITIAL_VISIBLE_MESSAGES (80), so message #5 starts outside the initial window
      const manyMessages = Array.from({ length: 95 }, (_, idx) => ({
        id: `cap-msg-${idx + 1}`,
        session_id: captainSession.id,
        role: (idx % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
        content: `Captain timeline message #${idx + 1}`,
        metadata_json:
          idx === 4
            ? JSON.stringify({
                captainMessageKind: "milestone",
                title: "Early Milestone #5",
                notificationId: "notif-early-5",
              })
            : null,
        created_at: `2026-12-28T00:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}Z`,
      }));
      vi.mocked(api.listMessagesForSession).mockResolvedValueOnce(manyMessages);

      const scrollIntoViewMock = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

      const onScrollToMessageHandled = vi.fn();

      try {
        render(
          <SessionView
            session={captainSession}
            onBack={vi.fn()}
            scrollToMessageId="cap-msg-5"
            scrollToNotificationId="notif-early-5"
            scrollToMessageToken={1}
            onScrollToMessageHandled={onScrollToMessageHandled}
          />,
        );

        await waitFor(
          () => {
            const targetEl = document.querySelector(
              '[data-message-id="cap-msg-5"]',
            );
            expect(targetEl).toBeInTheDocument();
            expect(targetEl).toHaveAttribute("data-highlighted", "true");
            expect(targetEl).toHaveAttribute(
              "data-notification-id",
              "notif-early-5",
            );
          },
          { timeout: 4000 },
        );

        expect(scrollIntoViewMock).toHaveBeenCalledWith({
          behavior: "smooth",
          block: "center",
        });
        expect(onScrollToMessageHandled).toHaveBeenCalledWith(1);

        // Highlight clears automatically after ~2s
        await waitFor(
          () => {
            const targetEl = document.querySelector(
              '[data-message-id="cap-msg-5"]',
            );
            expect(targetEl).not.toHaveAttribute("data-highlighted", "true");
          },
          { timeout: 3500 },
        );
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    });

    it("resolves target message by scrollToNotificationId when scrollToMessageId is absent and falls back gracefully when missing", async () => {
      const captainSession: Session = {
        ...baseSession,
        id: "captain-jump-notif-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "cap-msg-legacy",
          session_id: captainSession.id,
          role: "assistant",
          content: "Milestone matched via notificationId",
          metadata_json: JSON.stringify({
            captainMessageKind: "milestone",
            title: "Legacy Notification Milestone",
            notificationId: "notif-legacy-77",
          }),
          created_at: "2026-12-28T01:00:00Z",
        },
      ]);

      const scrollIntoViewMock = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

      try {
        const { rerender } = render(
          <SessionView
            session={captainSession}
            onBack={vi.fn()}
            scrollToMessageId={null}
            scrollToNotificationId="notif-legacy-77"
            scrollToMessageToken={2}
          />,
        );

        await waitFor(() => {
          const targetEl = document.querySelector(
            '[data-message-id="cap-msg-legacy"]',
          );
          expect(targetEl).toBeInTheDocument();
          expect(targetEl).toHaveAttribute("data-highlighted", "true");
        });
        expect(scrollIntoViewMock).toHaveBeenCalledWith({
          behavior: "smooth",
          block: "center",
        });

        // Graceful fallback when targeting a non-existent messageId (no errors thrown)
        scrollIntoViewMock.mockClear();
        rerender(
          <SessionView
            session={captainSession}
            onBack={vi.fn()}
            scrollToMessageId="deleted-msg-999"
            scrollToNotificationId={null}
            scrollToMessageToken={3}
          />,
        );

        await waitFor(() => {
          expect(
            document.querySelector('[data-message-id="cap-msg-legacy"]'),
          ).toBeInTheDocument();
        });
        expect(scrollIntoViewMock).not.toHaveBeenCalled();
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    });

    it("clears unmatched scrollToNotificationId once messages finish loading without wedging auto-scroll-to-bottom", async () => {
      const captainSession: Session = {
        ...baseSession,
        id: "captain-jump-unmatched-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };

      const listeners: Record<string, (e: { payload: unknown }) => void> = {};
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners[eventName] = cb as (e: { payload: unknown }) => void;
        return () => {};
      });

      let resolveMessages!: (msgs: Message[]) => void;
      vi.mocked(api.listMessagesForSession).mockImplementationOnce(
        () =>
          new Promise<Message[]>((resolve) => {
            resolveMessages = resolve;
          }),
      );

      const onScrollToMessageHandled = vi.fn();
      const scrollIntoViewMock = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

      try {
        const { container } = render(
          <SessionView
            session={captainSession}
            onBack={vi.fn()}
            scrollToMessageId={null}
            scrollToNotificationId="notif-system-no-card"
            scrollToMessageToken={7}
            onScrollToMessageHandled={onScrollToMessageHandled}
          />,
        );

        const viewport = container.querySelector(".overflow-y-auto") as HTMLElement;
        expect(viewport).toBeTruthy();
        let mockScrollHeight = 1200;
        Object.defineProperty(viewport, "scrollHeight", {
          configurable: true,
          get: () => mockScrollHeight,
        });
        Object.defineProperty(viewport, "clientHeight", {
          configurable: true,
          get: () => 400,
        });
        viewport.scrollTop = 0;

        // While listMessagesForSession is still pending, do NOT prematurely mark handled.
        expect(onScrollToMessageHandled).not.toHaveBeenCalled();

        // Finish loading messages that do NOT contain notif-system-no-card.
        await act(async () => {
          resolveMessages([
            {
              id: "cap-plain-1",
              session_id: captainSession.id,
              role: "assistant",
              content: "Plain message without matching notificationId",
              created_at: "2026-12-28T02:00:00Z",
            },
          ]);
        });

        await waitFor(() => {
          expect(onScrollToMessageHandled).toHaveBeenCalledWith(7);
        });
        expect(scrollIntoViewMock).not.toHaveBeenCalled();
        // Auto-scroll-to-bottom was NOT permanently suppressed: initial scroll landed at bottom.
        expect(viewport.scrollTop).toBe(1200);

        // Subsequent incoming messages continue to auto-scroll to bottom normally.
        mockScrollHeight = 1600;
        await act(async () => {
          listeners["captain-message"]?.({
            payload: {
              sessionId: captainSession.id,
              message: {
                id: "cap-plain-2",
                session_id: captainSession.id,
                role: "assistant",
                content: "Follow-up message",
                created_at: "2026-12-28T02:01:00Z",
              },
            },
          });
        });

        await waitFor(() => {
          expect(
            document.querySelector('[data-message-id="cap-plain-2"]'),
          ).toBeInTheDocument();
        });
        expect(viewport.scrollTop).toBe(1600);
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    });

    it("retries and completes scroll, highlight, and onScrollToMessageHandled when a streaming message arrives before requestAnimationFrame fires", async () => {
      const captainSession: Session = {
        ...baseSession,
        id: "captain-jump-raf-race-1",
        title: "Workspace Captain",
        session_kind: "captain",
      };

      const listeners: Record<string, (e: { payload: unknown }) => void> = {};
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners[eventName] = cb as (e: { payload: unknown }) => void;
        return () => {};
      });

      vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
        {
          id: "cap-target-1",
          session_id: captainSession.id,
          role: "assistant",
          content: "Target milestone card",
          metadata_json: JSON.stringify({
            captainMessageKind: "milestone",
            title: "Target Milestone",
            notificationId: "notif-target-1",
          }),
          created_at: "2026-12-28T03:00:00Z",
        },
      ]);

      let nextRafId = 1;
      const pendingRafs = new Map<number, FrameRequestCallback>();
      const cancelledRafIds: number[] = [];
      const rafSpy = vi
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb: FrameRequestCallback) => {
          const id = nextRafId++;
          pendingRafs.set(id, cb);
          return id;
        });
      const cancelRafSpy = vi
        .spyOn(window, "cancelAnimationFrame")
        .mockImplementation((id: number) => {
          cancelledRafIds.push(id);
          pendingRafs.delete(id);
        });

      const scrollIntoViewMock = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
      const onScrollToMessageHandled = vi.fn();

      try {
        render(
          <SessionView
            session={captainSession}
            onBack={vi.fn()}
            scrollToMessageId="cap-target-1"
            scrollToNotificationId="notif-target-1"
            scrollToMessageToken={9}
            onScrollToMessageHandled={onScrollToMessageHandled}
          />,
        );

        await waitFor(() => {
          expect(
            document.querySelector('[data-message-id="cap-target-1"]'),
          ).toBeInTheDocument();
          expect(pendingRafs.size).toBeGreaterThan(0);
        });

        // Before the first RAF fires, neither scrollIntoView nor onScrollToMessageHandled has executed.
        expect(scrollIntoViewMock).not.toHaveBeenCalled();
        expect(onScrollToMessageHandled).not.toHaveBeenCalled();

        // Simulate a streaming/incoming message arriving before RAF fires, cancelling the queued frame.
        await act(async () => {
          listeners["captain-message"]?.({
            payload: {
              sessionId: captainSession.id,
              message: {
                id: "cap-streaming-2",
                session_id: captainSession.id,
                role: "assistant",
                content: "Concurrent update arriving pre-paint",
                created_at: "2026-12-28T03:00:01Z",
              },
            },
          });
        });

        await waitFor(() => {
          expect(
            document.querySelector('[data-message-id="cap-streaming-2"]'),
          ).toBeInTheDocument();
        });
        expect(cancelledRafIds.length).toBeGreaterThan(0);
        expect(pendingRafs.size).toBeGreaterThan(0);

        // Now flush the rescheduled RAF callback(s): scroll, highlight, and handled MUST still execute.
        await act(async () => {
          const entries = Array.from(pendingRafs.entries());
          pendingRafs.clear();
          for (const [, cb] of entries) {
            cb(performance.now());
          }
        });

        expect(scrollIntoViewMock).toHaveBeenCalledWith({
          behavior: "smooth",
          block: "center",
        });
        expect(
          document.querySelector('[data-message-id="cap-target-1"]'),
        ).toHaveAttribute("data-highlighted", "true");
        expect(onScrollToMessageHandled).toHaveBeenCalledWith(9);
      } finally {
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    });
  });

  it("ignores teamwork task events from other runs and keeps the active run tasks live", async () => {
    const listeners = new Map<
      string,
      Array<(event: { payload: unknown }) => void>
    >();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = listeners.get(eventName) ?? [];
      list.push(cb as (event: { payload: unknown }) => void);
      listeners.set(eventName, list);
      return () => {};
    });

    const activeRun = {
      id: "tw-run-active",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Run release QA",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-31T00:00:00Z",
      updated_at: "2026-12-31T00:00:00Z",
    };
    const activeTask = {
      id: "task-active",
      run_id: "tw-run-active",
      task_key: "check_node_deps",
      title: "Active run task",
      description: "",
      acceptance_criteria: "",
      assigned_role: "check",
      agent_connection_id: null,
      depends_on_json: "[]",
      status: "in_progress",
      use_worktree: false,
      worker_session_id: null,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 0,
      result_summary: null,
      rework_feedback: null,
      position: 0,
      created_at: "2026-12-31T00:00:00Z",
      updated_at: "2026-12-31T00:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([activeRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
      run: activeRun,
      tasks: [activeTask],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(api.getTeamworkRunSnapshot).toHaveBeenCalledWith("tw-run-active");
    });
    await waitFor(() => {
      expect(listeners.get("teamwork:task_updated")?.length ?? 0).toBeGreaterThan(0);
    });

    fireEvent.click(await screen.findByRole("tab", { name: /execution graph/i }));
    expect(await screen.findByText("Active run task")).toBeInTheDocument();

    const emitTaskUpdated = async (payload: Record<string, unknown>) => {
      await act(async () => {
        for (const cb of listeners.get("teamwork:task_updated") ?? []) {
          cb({ payload });
        }
      });
    };

    // A task event from a concurrent run/workflow must not leak into this run's tasks.
    await emitTaskUpdated({
      ...activeTask,
      id: "task-foreign",
      run_id: "tw-run-other",
      task_key: "capture_baseline",
      title: "Foreign run task",
    });
    expect(screen.queryByText("Foreign run task")).not.toBeInTheDocument();

    // A task event for the active run still updates the DAG live.
    await emitTaskUpdated({
      ...activeTask,
      id: "task-active-2",
      task_key: "check_build",
      title: "Active run updated task",
      position: 1,
    });
    expect(await screen.findByText("Active run updated task")).toBeInTheDocument();
  });

  it("isolates concurrent runs across sessions so foreign task, note, stats, and run events never leak into the active DAG, badge, or mission card", async () => {
    const listeners = new Map<
      string,
      Array<(event: { payload: unknown }) => void>
    >();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = listeners.get(eventName) ?? [];
      list.push(cb as (event: { payload: unknown }) => void);
      listeners.set(eventName, list);
      return () => {};
    });

    const runA: TeamworkRun = {
      id: "tw-run-ux",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "UX Review Iteration",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-12-31T00:00:00Z",
      updated_at: "2026-12-31T00:00:00Z",
    };
    const runB: TeamworkRun = {
      id: "tw-run-promo",
      session_id: "s2",
      preset_id: null,
      goal_prompt: "Promo Video",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-12-31T00:00:00Z",
      updated_at: "2026-12-31T00:00:00Z",
    };
    const makeTask = (
      id: string,
      runId: string,
      taskKey: string,
      title: string,
      status: string,
      position = 0,
    ): TeamworkTask => ({
      id,
      run_id: runId,
      task_key: taskKey,
      title,
      description: "",
      acceptance_criteria: "",
      assigned_role: "implementer",
      agent_connection_id: null,
      depends_on_json: "[]",
      status,
      use_worktree: false,
      worker_session_id: null,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 0,
      result_summary: null,
      rework_feedback: null,
      position,
      created_at: "2026-12-31T00:00:00Z",
      updated_at: "2026-12-31T00:00:00Z",
    });
    const taskA = makeTask(
      "task-ux",
      runA.id,
      "extract_components",
      "UX audit components",
      "completed",
    );
    const taskB = makeTask(
      "task-promo",
      runB.id,
      "render_promo",
      "Promo render step",
      "in_progress",
    );
    const noteA: TeamworkNote = {
      id: "note-ux",
      run_id: runA.id,
      task_id: taskA.id,
      author_role: "implementer",
      author_label: "Implementer",
      kind: "handoff",
      content: "Active UX handoff note",
      created_at: "2026-12-31T00:01:00Z",
    };
    const foreignNote: TeamworkNote = {
      id: "note-promo-foreign",
      run_id: runB.id,
      // Deliberately reuse the active run's task id to prove run scoping.
      task_id: taskA.id,
      author_role: "implementer",
      author_label: "Promo Implementer",
      kind: "handoff",
      content: "Foreign promo note must not leak",
      created_at: "2026-12-31T00:02:00Z",
    };
    const statsA: TeamworkRunStats = {
      runId: runA.id,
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
    };
    const statsB: TeamworkRunStats = {
      runId: runB.id,
      totalTurns: 4,
      totalSteps: 8,
      inputTokens: 600000,
      outputTokens: 399000,
      cachedReadTokens: 0,
      totalTokens: 999000,
      totalLlmMs: 5000,
      totalToolMs: 0,
      plannerTokens: 999000,
      byTask: {},
    };

    vi.mocked(api.listTeamworkRunsForSession).mockImplementation(async (sid) => {
      if (sid === "s1") return [runA];
      if (sid === "s2") return [runB];
      return [];
    });
    vi.mocked(api.getTeamworkRunSnapshot).mockImplementation(async (runId) => {
      if (runId === runA.id) {
        return {
          run: runA,
          tasks: [taskA],
          notes: [noteA],
          stats: statsA,
          artifacts: [],
        };
      }
      if (runId === runB.id) {
        return {
          run: runB,
          tasks: [taskB],
          notes: [],
          stats: statsB,
          artifacts: [],
        };
      }
      return { run: runA, tasks: [], notes: [] };
    });

    const sessionB: Session = {
      ...baseSession,
      id: "s2",
      title: "Promo Video Session",
    };

    const viewA = render(<SessionView session={baseSession} onBack={vi.fn()} />);
    const viewB = render(<SessionView session={sessionB} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.getTeamworkRunSnapshot).toHaveBeenCalledWith(runA.id);
      expect(api.getTeamworkRunSnapshot).toHaveBeenCalledWith(runB.id);
    });
    await waitFor(() => {
      expect(within(viewA.container).getByText("1/1 tasks")).toBeInTheDocument();
      expect(within(viewB.container).getByText("0/1 tasks")).toBeInTheDocument();
    });
    expect(within(viewA.container).getByText("150 tok")).toBeInTheDocument();
    expect(within(viewB.container).getByText("999K tok")).toBeInTheDocument();

    const emit = async (eventName: string, payload: unknown) => {
      await act(async () => {
        for (const cb of listeners.get(eventName) ?? []) {
          cb({ payload });
        }
      });
    };

    // Session A board feed: shows only its own snapshot note.
    fireEvent.click(
      within(viewA.container).getByRole("button", { name: "Team Board" }),
    );
    const drawerA = await within(viewA.container).findByRole("complementary", {
      name: "Teamwork drawer",
    });
    fireEvent.click(within(drawerA).getByRole("tab", { name: /feed \(1\)/i }));
    expect(
      within(drawerA).getByText("Active UX handoff note"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(drawerA).getByRole("button", { name: "Close teamwork drawer" }),
    );

    // Switch both sessions to Execution Graph.
    const dagTabA = await within(viewA.container).findByRole("tab", {
      name: /execution graph/i,
    });
    fireEvent.click(dagTabA);
    const dagTabB = await within(viewB.container).findByRole("tab", {
      name: /execution graph/i,
    });
    fireEvent.click(dagTabB);

    expect(
      await within(viewA.container).findByText("UX audit components"),
    ).toBeInTheDocument();
    expect(within(viewA.container).getByText(/1 stage · 1 task/)).toBeInTheDocument();
    expect(within(viewA.container).getByText("150 tok")).toBeInTheDocument();
    expect(
      within(viewA.container).queryByText("Promo render step"),
    ).not.toBeInTheDocument();
    expect(within(viewA.container).queryByText(/999K tok/)).not.toBeInTheDocument();
    expect(within(dagTabA).getByText("1")).toBeInTheDocument();
    expect(within(viewB.container).getByText("Promo render step")).toBeInTheDocument();
    expect(within(dagTabB).getByText("1")).toBeInTheDocument();

    // 1. Foreign task event (session B) arrives while viewing session A.
    await emit("teamwork:task_updated", {
      ...taskB,
      id: "task-promo-2",
      task_key: "compose_audio",
      title: "Promo foreign overlay step",
      position: 1,
      depends_on_json: JSON.stringify(["render_promo"]),
    });
    // Session B owns the task; session A must never render or count it.
    expect(
      await within(viewB.container).findByText("Promo foreign overlay step"),
    ).toBeInTheDocument();
    expect(within(viewB.container).getByText(/2 stages · 2 tasks/)).toBeInTheDocument();
    expect(within(dagTabB).getByText("2")).toBeInTheDocument();
    expect(
      within(viewA.container).queryByText("Promo foreign overlay step"),
    ).not.toBeInTheDocument();
    expect(within(viewA.container).getByText(/1 stage · 1 task/)).toBeInTheDocument();
    expect(within(dagTabA).getByText("1")).toBeInTheDocument();

    // 2. Active run task still updates live while foreign events interleave.
    await emit("teamwork:task_updated", {
      ...taskA,
      title: "UX audit components updated",
    });
    expect(
      await within(viewA.container).findByText("UX audit components updated"),
    ).toBeInTheDocument();
    expect(
      within(viewB.container).queryByText("UX audit components updated"),
    ).not.toBeInTheDocument();

    // 3. Foreign note must not enter session A's feed; active notes still do.
    await emit("teamwork:note_added", foreignNote);
    fireEvent.click(
      within(viewA.container).getByRole("button", { name: "Team Board" }),
    );
    const drawerAfterForeign = await within(viewA.container).findByRole(
      "complementary",
      { name: "Teamwork drawer" },
    );
    fireEvent.click(
      within(drawerAfterForeign).getByRole("tab", { name: /feed \(1\)/i }),
    );
    expect(
      within(drawerAfterForeign).queryByText("Foreign promo note must not leak"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(drawerAfterForeign).getByRole("button", {
        name: "Close teamwork drawer",
      }),
    );

    await emit("teamwork:note_added", {
      ...noteA,
      id: "note-ux-live",
      content: "Live UX handoff note",
      created_at: "2026-12-31T00:03:00Z",
    });
    fireEvent.click(
      within(viewA.container).getByRole("button", { name: "Team Board" }),
    );
    const drawerAfterActive = await within(viewA.container).findByRole(
      "complementary",
      { name: "Teamwork drawer" },
    );
    fireEvent.click(
      within(drawerAfterActive).getByRole("tab", { name: /feed \(2\)/i }),
    );
    expect(
      within(drawerAfterActive).getByText("Live UX handoff note"),
    ).toBeInTheDocument();
    expect(
      within(drawerAfterActive).queryByText("Foreign promo note must not leak"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(drawerAfterActive).getByRole("button", {
        name: "Close teamwork drawer",
      }),
    );

    // 4. Foreign stats must not change session A's token readout.
    await emit("teamwork:stats_updated", {
      ...statsB,
      totalTokens: 888000,
      runId: runB.id,
    });
    expect(within(viewA.container).getByText("150 tok")).toBeInTheDocument();
    expect(within(viewA.container).queryByText(/888K tok/)).not.toBeInTheDocument();
    expect(within(viewB.container).getByText("888K tok")).toBeInTheDocument();

    // Active stats still update session A without touching session B.
    await emit("teamwork:stats_updated", { ...statsA, totalTokens: 250 });
    expect(await within(viewA.container).findByText("250 tok")).toBeInTheDocument();
    expect(within(viewA.container).queryByText(/150 tok/)).not.toBeInTheDocument();
    expect(within(viewB.container).getByText("888K tok")).toBeInTheDocument();

    // 5. Foreign run_updated from the other session must not switch/end session A's run.
    await emit("teamwork:run_updated", {
      ...runB,
      status: "completed",
      completed_at: "2026-12-31T00:05:00Z",
    });
    expect(
      within(viewA.container).getByText("UX audit components updated"),
    ).toBeInTheDocument();
    expect(within(viewA.container).getByText(/1 stage · 1 task/)).toBeInTheDocument();
    expect(within(viewA.container).queryByText("Promo Video")).not.toBeInTheDocument();
    expect(within(dagTabA).getByText("1")).toBeInTheDocument();

    // 6. Mission card stays scoped to the active run when returning to Chat.
    fireEvent.click(within(viewA.container).getByRole("tab", { name: /^chat$/i }));
    const cardA = await within(viewA.container).findByLabelText(
      "Agent teamwork mission",
    );
    expect(within(cardA).getByText("1/1 tasks")).toBeInTheDocument();
    expect(within(cardA).getByText("250 tok")).toBeInTheDocument();
    expect(within(cardA).getByText("running")).toBeInTheDocument();
    expect(within(cardA).queryByText(/1\/2 tasks/)).not.toBeInTheDocument();
    expect(within(cardA).queryByText(/888K tok/)).not.toBeInTheDocument();
    expect(within(cardA).queryByText("Promo Video")).not.toBeInTheDocument();
  });
});
