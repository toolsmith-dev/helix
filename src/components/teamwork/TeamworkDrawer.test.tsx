import { describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import TeamworkDrawer from "./TeamworkDrawer";
import TeamworkWorkerStream from "./TeamworkWorkerStream";
import type { TeamworkNote, TeamworkRun, TeamworkTask } from "../../types";

vi.mock("../../api", () => ({
  listMessagesForSession: vi.fn().mockResolvedValue([]),
  resolveWorkflowGate: vi.fn().mockResolvedValue({
    runId: "run-1",
    taskId: "t-gate",
    taskKey: "merge_gate",
    decision: "approve",
    note: null,
    routedToTaskKey: null,
    resetTaskKeys: [],
    alreadyResolved: false,
    taskStatus: "completed",
    runStatus: "running",
    run: {},
    task: {},
  }),
}));

vi.mock("./TeamworkWorkerStream", () => ({
  default: vi.fn(() => null),
}));

const run: TeamworkRun = {
  id: "run-1",
  session_id: "s1",
  preset_id: null,
  goal_prompt: "Build feature",
  status: "paused",
  config_json: "{}",
  error: null,
  created_at: "",
  updated_at: "",
};

const tasks: TeamworkTask[] = [
  {
    id: "t1",
    run_id: "run-1",
    task_key: "T1",
    title: "Fix tests",
    description: "Ensure all green",
    acceptance_criteria: "",
    assigned_role: "tester",
    agent_connection_id: null,
    depends_on_json: "[]",
    status: "blocked",
    use_worktree: false,
    worker_session_id: "ws1",
    worktree_branch: null,
    worktree_merged: false,
    retry_count: 2,
    max_retries: 2,
    result_summary: "Failed",
    rework_feedback: "Assertion failed",
    position: 0,
    created_at: "",
    updated_at: "",
  },
];

const notes: TeamworkNote[] = [
  {
    id: "n1",
    run_id: "run-1",
    task_id: "t1",
    author_role: "tester",
    author_label: "tester (T1)",
    kind: "finding",
    content: "69/69 tests passed across mdnotes/search.py and tests/test_search.py",
    created_at: "",
  },
];

describe("TeamworkDrawer", () => {
  it("scopes board, task counts, and task modal Blocks to the drawer run", () => {
    const ownRoot: TeamworkTask = {
      ...tasks[0],
      id: "t-root",
      task_key: "T1",
      title: "Own root task",
      status: "completed",
      depends_on_json: "[]",
    };
    const ownDownstream: TeamworkTask = {
      ...tasks[0],
      id: "t-down",
      task_key: "T2",
      title: "Own downstream task",
      status: "pending",
      depends_on_json: JSON.stringify(["T1"]),
    };
    const foreignTask: TeamworkTask = {
      ...tasks[0],
      id: "t-foreign",
      run_id: "run-2",
      task_key: "FOREIGN_CAPTURE",
      title: "Foreign run task",
      status: "pending",
      depends_on_json: JSON.stringify(["T1"]),
    };

    render(
      <TeamworkDrawer
        run={run}
        tasks={[ownRoot, ownDownstream, foreignTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("Own root task")).toBeInTheDocument();
    expect(screen.getByText("Own downstream task")).toBeInTheDocument();
    expect(screen.queryByText("Foreign run task")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /tasks \(2\)/i })).toBeInTheDocument();

    fireEvent.click(screen.getByText("Own root task"));
    const dialog = screen.getByRole("dialog", { name: "T1 task details" });
    expect(dialog).toHaveTextContent("Blocks T2");
    expect(dialog).not.toHaveTextContent("FOREIGN_CAPTURE");
  });

  it("forwards autoScrollChat to TeamworkWorkerStream", () => {
    const workerStream = vi.mocked(TeamworkWorkerStream);
    workerStream.mockClear();

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={[tasks[0]]}
        notes={[]}
        agents={[]}
        autoScrollChat={false}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /workers \(1\)/i }));
    expect(workerStream).toHaveBeenCalled();
    const props = workerStream.mock.calls[workerStream.mock.calls.length - 1]?.[0];
    expect(props).toMatchObject({
      task: expect.objectContaining({ id: "t1" }),
      autoScrollChat: false,
    });
  });

  it("supports Retry/Skip on blocked tasks and Feed note submission", () => {
    const onRetry = vi.fn();
    const onSkip = vi.fn();
    const onAddNote = vi.fn();

    render(
      <TeamworkDrawer
        run={run}
        tasks={tasks}
        notes={notes}
        stats={{
          runId: "run-1",
          totalTurns: 2,
          totalSteps: 3,
          inputTokens: 3000,
          outputTokens: 500,
          cachedReadTokens: 0,
          totalTokens: 3500,
          totalLlmMs: 3000,
          totalToolMs: 1000,
          plannerTokens: 1000,
          byTask: {
            t1: {
              taskId: "t1",
              turns: 1,
              steps: 2,
              inputTokens: 2100,
              outputTokens: 400,
              cachedReadTokens: 0,
              totalTokens: 2500,
              llmMs: 2000,
              toolMs: 500,
            },
          },
        }}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={onRetry}
        onSkipTask={onSkip}
        onMergeWorktree={vi.fn()}
        onAddNote={onAddNote}
      />,
    );

    expect(screen.getByText(/3\.5k tok/i)).toBeInTheDocument();
    expect(screen.getByText(/2\.5k tok/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith("t1");

    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onSkip).toHaveBeenCalledWith("t1");

    fireEvent.click(screen.getByRole("tab", { name: /feed \(1\)/i }));
    expect(screen.getByText("69/69 tests")).toBeInTheDocument();
    expect(screen.getByText("mdnotes/search.py")).toBeInTheDocument();
    expect(screen.getByText("tests/test_search.py")).toBeInTheDocument();

    const input = screen.getByPlaceholderText(/post steering note/i);
    fireEvent.change(input, { target: { value: "Try mocking the clock" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(onAddNote).toHaveBeenCalledWith("run-1", "Try mocking the clock");
  });

  it("hides stale rework_feedback banner once task is completed", () => {
    const completedTask: TeamworkTask = {
      ...tasks[0],
      status: "completed",
      rework_feedback: "Old rework feedback",
    };

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={[completedTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.queryByText("Old rework feedback")).not.toBeInTheDocument();
  });

  it("populates task role dropdowns with custom roles from run.config_json when awaiting approval", () => {
    const customRun: TeamworkRun = {
      ...run,
      status: "awaiting_approval",
      config_json: JSON.stringify({
        roles: [
          { role: "planner", label: "Planner", enabled: true },
          { role: "gameplay_implementer", label: "Gameplay", enabled: true },
          { role: "visual_audio_designer", label: "Visuals", enabled: true },
          { role: "qa_playtester", label: "QA", enabled: true },
        ],
      }),
    };
    const customTask: TeamworkTask = {
      ...tasks[0],
      status: "pending",
      assigned_role: "visual_audio_designer",
      rework_feedback: null,
    };

    render(
      <TeamworkDrawer
        run={customRun}
        tasks={[customTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    const roleTrigger = screen.getByLabelText("Role for T1");
    expect(roleTrigger).toHaveTextContent("visual_audio_designer");
    fireEvent.click(roleTrigger);
    const optionValues = screen
      .getAllByRole("option")
      .map((o) => o.textContent?.trim());
    expect(optionValues).toEqual([
      "gameplay_implementer",
      "visual_audio_designer",
      "qa_playtester",
    ]);
  });

  it("keeps sidebar task cards compact without inline More/Less and opens Task Inspector Modal on card click", () => {
    const onOpenWorkerSession = vi.fn();
    const onOpenWorkspaceFile = vi.fn();

    const t1: TeamworkTask = {
      ...tasks[0],
      id: "t1",
      task_key: "T1",
      title: "Scaffold Vite + TypeScript + Vitest project",
      description:
        "Initialize the Vite project. Key details: - Configure `package.json` with `npm test` and `vite.config.ts`. - Keep timer logic in `src/timer.ts` cleanly decoupled.",
      acceptance_criteria:
        "- All unit tests pass with `npm test`\n- TypeScript compiles cleanly",
      assigned_role: "ui_logic_implementer",
      depends_on_json: "[]",
      status: "completed",
      worker_session_id: "ws-t1",
      result_summary:
        "Scaffolded project and verified 38/38 tests in src/timer.test.ts and src/audio.ts.",
      rework_feedback: null,
    };
    const t2: TeamworkTask = {
      ...tasks[0],
      id: "t2",
      task_key: "T2",
      title: "Implement neon-styled Pomodoro UI",
      description: "Build the neon UI.",
      assigned_role: "ui_logic_implementer",
      depends_on_json: JSON.stringify(["T1"]),
      status: "completed",
      worker_session_id: "ws-t2",
      result_summary: "UI built.",
      rework_feedback: null,
      position: 1,
    };

    render(
      <TeamworkDrawer
        run={{ ...run, status: "completed" }}
        tasks={[t1, t2]}
        notes={[
          {
            id: "n-t1",
            run_id: "run-1",
            task_id: "t1",
            author_role: "ui_logic_implementer",
            author_label: "ui_logic_implementer (T1)",
            kind: "handoff",
            content: "Created vite.config.ts and src/app.ts",
            created_at: "",
          },
        ]}
        stats={{
          runId: "run-1",
          totalTurns: 2,
          totalSteps: 4,
          inputTokens: 400000,
          outputTokens: 48000,
          cachedReadTokens: 0,
          totalTokens: 448000,
          totalLlmMs: 160000,
          totalToolMs: 6000,
          plannerTokens: 0,
          byTask: {
            t1: {
              taskId: "t1",
              turns: 1,
              steps: 2,
              inputTokens: 400000,
              outputTokens: 48000,
              cachedReadTokens: 0,
              totalTokens: 448000,
              llmMs: 160000,
              toolMs: 6000,
            },
          },
        }}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
        onOpenWorkerSession={onOpenWorkerSession}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />,
    );

    // No inline More/Less expand controls or redundant Details button on sidebar cards
    expect(screen.queryByRole("button", { name: /^more$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^less$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Details for T1" })).not.toBeInTheDocument();

    // Keyboard: Enter on a focused task card opens the Task Inspector
    fireEvent.keyDown(
      screen.getByRole("button", { name: /Scaffold Vite/i }),
      { key: "Enter" },
    );
    expect(
      screen.getByRole("dialog", { name: "T1 task details" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Clicking View Output directly on card switches to Workers tab without opening modal
    const viewOutputBtns = screen.getAllByRole("button", {
      name: "View Output",
    });
    fireEvent.click(viewOutputBtns[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Switch back to Tasks tab and click the T1 card body to open Task Inspector Modal
    fireEvent.click(screen.getByRole("tab", { name: /tasks \(2\)/i }));
    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));

    const dialog = screen.getByRole("dialog", { name: "T1 task details" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Stage 1 · Blocks T2");
    expect(dialog).toHaveTextContent("448K tok");
    expect(dialog).toHaveTextContent("2m 46s");
    expect(dialog).toHaveTextContent("Acceptance Criteria");
    expect(dialog).toHaveTextContent("Files (4)");

    // Markdown formatting rendered inline code chips & list items
    expect(screen.getByText("vite.config.ts", { selector: "code" })).toBeInTheDocument();

    // Clicking a file chip opens workspace file and closes modal
    fireEvent.click(screen.getByRole("button", { name: "src/timer.test.ts" }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith("src/timer.test.ts");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Re-open by clicking card and test Open in Chat handoff
    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));
    expect(screen.getByRole("dialog", { name: "T1 task details" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /open in chat/i }));
    expect(onOpenWorkerSession).toHaveBeenCalledWith("ws-t1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Re-open and test Escape key closes modal, and View Output inside modal switches to Workers tab
    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));
    const modalDialog = screen.getByRole("dialog", { name: "T1 task details" });
    const modalViewOutput = Array.from(
      modalDialog.querySelectorAll("button"),
    ).find((b) => /view output/i.test(b.textContent ?? ""))!;
    fireEvent.click(modalViewOutput);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("notifies onTabChange so parent can re-open Workers tab after manual switch to Tasks", () => {
    const onTabChange = vi.fn();
    const { rerender } = render(
      <TeamworkDrawer
        run={{ ...run, status: "completed" }}
        tasks={tasks}
        notes={[]}
        agents={[]}
        initialTab="workers"
        onTabChange={onTabChange}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    // User manually switches to Tasks tab
    fireEvent.click(screen.getByRole("tab", { name: /tasks \(1\)/i }));
    expect(onTabChange).toHaveBeenCalledWith("board");
    expect(screen.getByText("Ensure all green")).toBeInTheDocument();

    // Parent updates initialTab back to "board" (from onTabChange) and then to "workers" on DAG View Output
    rerender(
      <TeamworkDrawer
        run={{ ...run, status: "completed" }}
        tasks={tasks}
        notes={[]}
        agents={[]}
        initialTab="board"
        onTabChange={onTabChange}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );
    rerender(
      <TeamworkDrawer
        run={{ ...run, status: "completed" }}
        tasks={tasks}
        notes={[]}
        agents={[]}
        initialTab="workers"
        onTabChange={onTabChange}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.queryByText("Ensure all green")).not.toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: /workers \(1\)/i }).className,
    ).toContain("text-violet-400");
  });

  it("keeps Feed cards compact without Show more and opens TeamworkNoteModal on card click", () => {
    const onOpenWorkspaceFile = vi.fn();
    const longNote: TeamworkNote = {
      id: "n-long",
      run_id: "run-1",
      task_id: "t1",
      author_role: "tester",
      author_label: "Tester (T1)",
      kind: "handoff",
      content:
        "Handoff summary for the team:\n- Added `src/timer.ts` and `tests/timer.test.ts`\n- Verified **69/69 tests** pass cleanly with zero regressions across all modules and edge cases.",
      created_at: "2026-12-14T18:20:00Z",
    };

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={tasks}
        notes={[longNote]}
        agents={[]}
        initialTab="feed"
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /show more/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/Handoff summary for the team/i));

    const dialog = screen.getByRole("dialog", { name: /Tester \(T1\) handoff note/i });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("Note Content")).toBeInTheDocument();
    expect(within(dialog).getByText("Referenced Files (2)")).toBeInTheDocument();

    // Open Task hands off to the Task Inspector modal
    fireEvent.click(within(dialog).getByRole("button", { name: /Open Task \(T1\)/i }));
    expect(
      screen.queryByRole("dialog", { name: /Tester \(T1\) handoff note/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("dialog", { name: /T1 task details/i }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: /T1 task details/i }),
    ).not.toBeInTheDocument();

    // Re-open the note: clicking a referenced file opens the viewer and closes the modal
    fireEvent.click(screen.getByText(/Handoff summary for the team/i));
    const noteDialog = screen.getByRole("dialog", {
      name: /Tester \(T1\) handoff note/i,
    });
    fireEvent.click(within(noteDialog).getByRole("button", { name: "src/timer.ts" }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith("src/timer.ts");
    expect(
      screen.queryByRole("dialog", { name: /Tester \(T1\) handoff note/i }),
    ).not.toBeInTheDocument();
  });

  it("highlights rework_request Feed cards and preserves Rework History in completed task modal", () => {
    const completedReworkedTask: TeamworkTask = {
      ...tasks[0],
      status: "completed",
      retry_count: 1,
      max_retries: 2,
      rework_feedback: "Fix edge case in timer reset",
    };
    const reworkNote: TeamworkNote = {
      id: "n-rework",
      run_id: "run-1",
      task_id: "t1",
      author_role: "qa_reviewer",
      author_label: "qa_reviewer (T3)",
      kind: "rework_request",
      content: "Auto-routing T3 back to T1 (retry 1/2): Fix edge case in timer reset",
      created_at: "2026-12-14T18:22:00Z",
    };

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={[completedReworkedTask]}
        notes={[reworkNote]}
        agents={[]}
        initialTab="feed"
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("REWORK")).toBeInTheDocument();
    expect(screen.getByText("T3 → T1 · retry 1/2")).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Auto-routing T3 back to T1/i));
    const noteDialog = screen.getByRole("dialog", {
      name: /qa_reviewer \(T3\) rework_request note/i,
    });
    expect(within(noteDialog).getByText("REWORK")).toBeInTheDocument();
    expect(within(noteDialog).getByText("T3 → T1 · retry 1/2")).toBeInTheDocument();

    fireEvent.click(within(noteDialog).getByRole("button", { name: /Open Task \(T1\)/i }));
    const taskDialog = screen.getByRole("dialog", { name: /T1 task details/i });
    expect(within(taskDialog).getByText("Reworked ×1")).toBeInTheDocument();
    expect(within(taskDialog).getByText("Rework History (1)")).toBeInTheDocument();
  });

  it("shows the steering hint in Feed and hides the note input while the team is active", () => {
    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={[]}
        notes={[]}
        agents={[]}
        initialTab="feed"
        hideNoteInput={true}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/send steering instructions from the chat composer/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText(/post steering note/i),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/no handoff notes yet/i)).toBeInTheDocument();
  });

  it("overlays the chat column below xl while docked as a sibling at xl", () => {
    const props = {
      run,
      tasks: [] as TeamworkTask[],
      notes: [] as TeamworkNote[],
      agents: [],
      onClose: vi.fn(),
      onApprove: vi.fn(),
      onUpdateTask: vi.fn(),
      onAddTask: vi.fn(),
      onDeleteTask: vi.fn(),
      onRetryTask: vi.fn(),
      onSkipTask: vi.fn(),
      onMergeWorktree: vi.fn(),
      onAddNote: vi.fn(),
    };
    const { container } = render(<TeamworkDrawer {...props} />);
    const asideClass = container.querySelector("aside")?.className ?? "";
    expect(asideClass).toContain("fixed");
    expect(asideClass).toContain("md:absolute");
    expect(asideClass).toContain("lg:static");
    expect(asideClass).toContain("xl:static");
    const embedded = render(<TeamworkDrawer {...props} embedded />);
    const embeddedClass = embedded.container.querySelector("aside")?.className ?? "";
    expect(embeddedClass).not.toContain("fixed");
    expect(embeddedClass).not.toContain("md:absolute");
  });

  it("gates Merge on completed tasks, wraps worker pills, ambers needs_rework, and strips markdown headings in Feed", () => {
    const onMerge = vi.fn();
    const inProgressTask: TeamworkTask = {
      ...tasks[0],
      id: "t2",
      task_key: "T2",
      title: "Implement API",
      status: "in_progress",
      worktree_branch: "helix-tw-run1-t2",
      worker_session_id: "ws2",
    };
    const completedTask: TeamworkTask = {
      ...tasks[0],
      id: "t3",
      task_key: "T3",
      title: "Review docs",
      status: "completed",
      worktree_branch: "helix-tw-run1-t3",
      worker_session_id: "ws3",
    };
    const reworkTask: TeamworkTask = {
      ...tasks[0],
      id: "t4",
      task_key: "T4",
      title: "Audit auth",
      status: "needs_rework",
      retry_count: 1,
    };
    const headingNote: TeamworkNote = {
      id: "n2",
      run_id: "run-1",
      task_id: "t2",
      author_role: "tester",
      author_label: "tester (T2)",
      kind: "handoff",
      content:
        "### Auth Audit Handoff · Token refresh endpoint\n- refreshes tokens",
      created_at: "",
    };

    render(
      <TeamworkDrawer
        run={run}
        tasks={[inProgressTask, completedTask, reworkTask]}
        notes={[headingNote]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
        onAddNote={vi.fn()}
      />,
    );

    // Merge only offered on completed worktree tasks; in_progress is passive
    const t2Card = screen.getByText("Implement API").closest(
      '[role="button"]',
    ) as HTMLElement;
    expect(
      within(t2Card).queryByRole("button", { name: /^merge$/i }),
    ).toBeNull();
    expect(within(t2Card).getByText("active branch")).toBeInTheDocument();

    const t3Card = screen.getByText("Review docs").closest(
      '[role="button"]',
    ) as HTMLElement;
    const mergeBtn = within(t3Card).getByRole("button", {
      name: /^merge$/i,
    });
    fireEvent.click(mergeBtn);
    expect(onMerge).toHaveBeenCalledWith("t3");

    // needs_rework gets warning-token styling instead of neutral gray
    expect(screen.getByText("needs rework").className).toContain(
      "bg-warning/15",
    );

    // Worker pills wrap (no horizontal scrollbar) and default to the active worker
    fireEvent.click(screen.getByRole("tab", { name: /workers \(3\)/i }));
    const t2Pill = screen.getByText("T2 · Tester").closest("button")!;
    const strip = t2Pill.parentElement!;
    expect(strip.className).toContain("flex-wrap");
    expect(strip.className).not.toContain("overflow-x-auto");
    expect(t2Pill.className).toContain("border-success/60");

    // Feed previews strip leading markdown heading markers
    fireEvent.click(screen.getByRole("tab", { name: /feed \(1\)/i }));
    const preview = screen.getByText(/Auth Audit Handoff/);
    expect(preview.textContent).not.toContain("#");
    expect(preview.textContent).toContain("Token refresh endpoint");
  });

  it("relabels status notes as UPDATE and renders HANDOFF and REWORK badges", () => {
    const notes: TeamworkNote[] = [
      {
        id: "n-status",
        run_id: "run-1",
        task_id: "t1",
        author_role: "coder",
        author_label: "app_auditor (T1)",
        kind: "status",
        content: "Starting codebase audit",
        created_at: "",
      },
      {
        id: "n-handoff",
        run_id: "run-1",
        task_id: "t1",
        author_role: "coder",
        author_label: "app_auditor (T1)",
        kind: "handoff",
        content: "Published spec",
        created_at: "",
      },
      {
        id: "n-rework",
        run_id: "run-1",
        task_id: "t1",
        author_role: "qa",
        author_label: "qa (T1)",
        kind: "rework_request",
        content: "Missing edge case",
        created_at: "",
      },
    ];

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={tasks}
        notes={notes}
        agents={[]}
        initialTab="feed"
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("UPDATE")).toBeInTheDocument();
    expect(screen.getByText("HANDOFF")).toBeInTheDocument();
    expect(screen.getByText("REWORK")).toBeInTheDocument();
    expect(screen.queryByText(/^status$/i)).not.toBeInTheDocument();

    // Opening the status note modal also shows UPDATE badge
    fireEvent.click(screen.getByText("Starting codebase audit"));
    const dialog = screen.getByRole("dialog", {
      name: /app_auditor \(T1\) status note/i,
    });
    expect(within(dialog).getByText("UPDATE")).toBeInTheDocument();
  });

  it("renders full-page mobile overlay classes and Back-to-chat navigation when not embedded", () => {
    const onClose = vi.fn();
    render(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={tasks}
        notes={[]}
        agents={[]}
        onClose={onClose}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    const aside = screen.getByRole("complementary", { name: "Teamwork drawer" });
    expect(aside.className).toContain("fixed");
    expect(aside.className).toContain("inset-0");
    expect(aside.className).toContain("h-dvh");
    expect(aside.className).toContain("max-w-none");
    expect(aside.className).toContain("pt-[env(safe-area-inset-top)]");

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders Generated Team strip during awaiting_approval with role editing and Save as Preset", async () => {
    const onUpdateRunRoles = vi.fn();
    const onSaveRunTeamAsPreset = vi.fn();
    const autoRun: TeamworkRun = {
      ...run,
      status: "awaiting_approval",
      config_json: JSON.stringify({
        autoRoles: true,
        maxParallelWorkers: 3,
        maxRetries: 10,
        autoRunPlan: false,
        autoApproveWorkers: true,
        roles: [
          {
            role: "planner",
            label: "Planner",
            instructions: "Plan",
            enabled: true,
          },
          {
            role: "backend_engineer",
            label: "Backend Engineer",
            agentConnectionId: "a1",
            configOptions: { model: "gemini-4-neon" },
            instructions: "Build APIs",
            enabled: true,
          },
          {
            role: "qa_tester",
            label: "QA Tester",
            agentConnectionId: "a1",
            configOptions: { model: "gemini-4-neon" },
            instructions: "Verify everything",
            enabled: true,
          },
        ],
      }),
    };

    render(
      <TeamworkDrawer
        run={autoRun}
        tasks={tasks}
        notes={[]}
        agents={[
          {
            id: "a1",
            name: "Antigravity",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
        onUpdateRunRoles={onUpdateRunRoles}
        onSaveRunTeamAsPreset={onSaveRunTeamAsPreset}
      />,
    );

    expect(screen.getByText("Generated Team")).toBeInTheDocument();
    expect(screen.getByText("Backend Engineer")).toBeInTheDocument();
    expect(screen.getByText("QA Tester")).toBeInTheDocument();

    // Expand role editor and update instructions
    fireEvent.click(screen.getByRole("button", { name: /edit roles/i }));
    const instrInput = screen.getByLabelText("Instructions for role Backend Engineer");
    fireEvent.change(instrInput, { target: { value: "Build Rust APIs with tests" } });
    fireEvent.blur(instrInput);
    expect(onUpdateRunRoles).toHaveBeenCalledWith(
      autoRun.id,
      expect.arrayContaining([
        expect.objectContaining({
          role: "backend_engineer",
          instructions: "Build Rust APIs with tests",
        }),
      ]),
    );

    // Save generated team as a preset
    fireEvent.click(screen.getByRole("button", { name: /save as preset/i }));
    const nameInput = screen.getByLabelText("Team preset name");
    fireEvent.change(nameInput, { target: { value: "Fullstack Auto Squad" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onSaveRunTeamAsPreset).toHaveBeenCalledWith(
      "Fullstack Auto Squad",
      expect.arrayContaining([
        expect.objectContaining({ role: "backend_engineer" }),
        expect.objectContaining({ role: "qa_tester" }),
      ]),
    );
  });

  it("surfaces Resume and Cancel actions for interrupted/paused and failed runs", () => {
    const onResume = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <TeamworkDrawer
        run={{
          ...run,
          status: "paused",
          error: "Interrupted by app close or restart. Click Resume to continue.",
        }}
        tasks={[{ ...tasks[0], status: "pending" }]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onResume={onResume}
        onCancel={onCancel}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("Interrupted by app restart")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Interrupted by app close or restart. Click Resume to continue.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledWith("run-1");

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onCancel).toHaveBeenCalledWith("run-1");

    rerender(
      <TeamworkDrawer
        run={{
          ...run,
          status: "failed",
          error: "Worker T1 failed",
        }}
        tasks={[{ ...tasks[0], status: "failed" }]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onResume={onResume}
        onCancel={onCancel}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("Run failed")).toBeInTheDocument();
    expect(screen.getByText("Worker T1 failed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^cancel$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it("wraps long unbreakable failure output in the failed-run banner and task cards", () => {
    const longToken =
      "workflows_webhooks_http_tests::http_inbound_webhook_enforces_body_limit_rate_limit_401_cap_and_project_isolation";
    const failedTask: TeamworkTask = {
      ...tasks[0],
      status: "failed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: `Merge conflict in src/app.ts: ${longToken}`,
      rework_feedback: `Shell Check failed.\n\n${longToken}`,
    };

    render(
      <TeamworkDrawer
        run={{
          ...run,
          status: "failed",
          error: `Shell Check failed on check_rust_core_server (onFail.action=fail).\n\n${longToken}`,
        }}
        tasks={[failedTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    const banner = screen.getByText(
      /Shell Check failed on check_rust_core_server/,
    );
    expect(banner.textContent).toContain(longToken);
    expect(banner.className).toContain("whitespace-pre-wrap");
    expect(banner.className).toContain("break-words");
    expect(banner.className).toContain("[overflow-wrap:anywhere]");
    expect(banner.className).toContain("max-h-48");
    expect(banner.className).toContain("overflow-y-auto");

    const mergeAlert = screen.getByText(/Merge conflict in src\/app\.ts/);
    expect(mergeAlert.textContent).toContain(longToken);
    expect(mergeAlert.className).toContain("break-words");
    expect(mergeAlert.className).toContain("[overflow-wrap:anywhere]");
    expect(mergeAlert.className).toContain("line-clamp-3");

    const feedback = screen.getByText(/Shell Check failed\./);
    expect(feedback.textContent).toContain(longToken);
    expect(feedback.className).toContain("whitespace-pre-wrap");
    expect(feedback.className).toContain("break-words");
    expect(feedback.className).toContain("[overflow-wrap:anywhere]");
    expect(feedback.className).toContain("line-clamp-3");
  });

  it("shows subtle Merged badge for merged branches and conflict alert with Resolve / Merge for conflicted branches", () => {
    const onMerge = vi.fn();
    const mergedTask: TeamworkTask = {
      ...tasks[0],
      id: "t-merged",
      task_key: "T1",
      title: "Merged task",
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: true,
      worktree_merge_error: null,
    };
    const conflictedTask: TeamworkTask = {
      ...tasks[0],
      id: "t-conflict",
      task_key: "T2",
      title: "Conflicted task",
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t2",
      worktree_merged: false,
      worktree_merge_error: "Conflict in README.md",
    };

    render(
      <TeamworkDrawer
        run={{ ...run, status: "paused" }}
        tasks={[mergedTask, conflictedTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
        onAddNote={vi.fn()}
      />,
    );

    const mergedCard = screen
      .getByText("Merged task")
      .closest('[role="button"]') as HTMLElement;
    expect(
      within(mergedCard).getByTestId("worktree-merged-badge"),
    ).toHaveTextContent("Merged");
    expect(
      within(mergedCard).queryByRole("button", { name: /merge/i }),
    ).toBeNull();

    const conflictCard = screen
      .getByText("Conflicted task")
      .closest('[role="button"]') as HTMLElement;
    expect(within(conflictCard).getByRole("alert")).toHaveTextContent(
      /Conflict in README\.md/i,
    );
    fireEvent.click(
      within(conflictCard).getByRole("button", { name: /resolve \/ merge/i }),
    );
    expect(onMerge).toHaveBeenCalledWith("t-conflict");
  });

  it("renders the collapsible initial prompt in the Tasks tab only", () => {
    render(
      <TeamworkDrawer
        run={{ ...run, goal_prompt: "Refactor auth flow\nAdd integration tests" }}
        tasks={tasks}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    // Visible in Tasks (board) tab, collapsed by default
    expect(screen.getByTestId("teamwork-goal-prompt-preview")).toHaveTextContent(
      "Refactor auth flow Add integration tests",
    );
    fireEvent.click(
      screen.getByRole("button", { name: /expand initial prompt/i }),
    );
    expect(screen.getByTestId("teamwork-goal-prompt-body").textContent).toBe(
      "Refactor auth flow\nAdd integration tests",
    );

    // Not rendered in Workers tab
    fireEvent.click(screen.getByRole("tab", { name: /workers/i }));
    expect(
      screen.queryByTestId("teamwork-goal-prompt"),
    ).not.toBeInTheDocument();

    // Not rendered in Feed tab
    fireEvent.click(screen.getByRole("tab", { name: /feed/i }));
    expect(
      screen.queryByTestId("teamwork-goal-prompt"),
    ).not.toBeInTheDocument();
  });

  it("shows merge loading state, inline error feedback on failure, and Merged badge on success", async () => {
    let rejectConflict!: (err: Error) => void;
    let resolveClean!: () => void;
    const onMerge = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectConflict = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveClean = resolve;
          }),
      );

    const conflictedTask: TeamworkTask = {
      ...tasks[0],
      id: "t-conflict",
      task_key: "T1",
      title: "Conflicted task",
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: "Conflict in README.md",
    };
    const cleanTask: TeamworkTask = {
      ...tasks[0],
      id: "t-clean",
      task_key: "T2",
      title: "Clean task",
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t2",
      worktree_merged: false,
      worktree_merge_error: null,
    };

    const { rerender } = render(
      <TeamworkDrawer
        run={{ ...run, status: "paused" }}
        tasks={[conflictedTask, cleanTask]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
        onAddNote={vi.fn()}
      />,
    );

    const conflictCard = screen
      .getByText("Conflicted task")
      .closest('[role="button"]') as HTMLElement;
    fireEvent.click(
      within(conflictCard).getByRole("button", { name: /resolve \/ merge/i }),
    );
    const resolvingBtn = within(conflictCard).getByRole("button", {
      name: /resolving\.\.\./i,
    });
    expect(resolvingBtn).toBeDisabled();
    expect(resolvingBtn.querySelector(".animate-spin")).toBeTruthy();

    fireEvent.click(resolvingBtn);
    expect(onMerge).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectConflict(new Error("Merge failed: git index locked"));
    });
    await waitFor(() => {
      expect(
        within(conflictCard).getByTestId("worktree-merge-error"),
      ).toHaveTextContent("Merge failed: git index locked");
    });
    expect(
      within(conflictCard).getByRole("button", { name: /resolve \/ merge/i }),
    ).not.toBeDisabled();

    const cleanCard = screen
      .getByText("Clean task")
      .closest('[role="button"]') as HTMLElement;
    fireEvent.click(within(cleanCard).getByRole("button", { name: /^merge$/i }));
    const mergingBtn = within(cleanCard).getByRole("button", {
      name: /merging\.\.\./i,
    });
    expect(mergingBtn).toBeDisabled();
    expect(mergingBtn.querySelector(".animate-spin")).toBeTruthy();

    await act(async () => {
      resolveClean();
    });

    rerender(
      <TeamworkDrawer
        run={{ ...run, status: "running" }}
        tasks={[
          {
            ...conflictedTask,
            worktree_merged: true,
            worktree_merge_error: null,
          },
          {
            ...cleanTask,
            worktree_merged: true,
            worktree_merge_error: null,
          },
        ]}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
        onAddNote={vi.fn()}
      />,
    );

    expect(
      within(conflictCard).getByTestId("worktree-merged-badge"),
    ).toHaveTextContent("Merged");
    expect(
      within(conflictCard).queryByTestId("worktree-merge-error"),
    ).toBeNull();
    expect(
      within(cleanCard).getByTestId("worktree-merged-badge"),
    ).toHaveTextContent("Merged");
  });

  it("renders Save as Workflow CTA on completed runs, Outputs tab, and workflow node badges", () => {
    const onSaveAsWorkflow = vi.fn();
    const onOpenWorkspaceFile = vi.fn();
    const completedRun: TeamworkRun = {
      ...run,
      status: "completed",
      workflow_id: "repo:feature-ship",
    };
    const wfTasks: TeamworkTask[] = [
      {
        ...tasks[0],
        id: "t-check",
        task_key: "verify",
        title: "Shell Check",
        status: "completed",
        node_kind: "check",
        outputs_json: JSON.stringify({
          exit_code: 0,
          passed: true,
          tests_passed: 180,
          report_path: "artifacts/report.md",
        }),
      },
      {
        ...tasks[0],
        id: "t-loop",
        task_key: "review_fix",
        title: "Review ⇄ Fix",
        status: "completed",
        node_kind: "loop",
        loop_iteration: 2,
        loop_max_iterations: 3,
        outputs_json: JSON.stringify({
          verdict: "APPROVE",
          passed: true,
          iterationsUsed: 2,
          maxIterations: 3,
        }),
      },
    ];

    render(
      <TeamworkDrawer
        run={completedRun}
        tasks={wfTasks}
        notes={notes}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onSaveAsWorkflow={onSaveAsWorkflow}
      />,
    );

    // Check and Loop badges in board list
    expect(screen.getByText(/local check/i)).toBeInTheDocument();
    expect(screen.getByText("EXIT 0")).toBeInTheDocument();
    expect(screen.getByText("Pass 2/3")).toBeInTheDocument();

    // Save as Workflow button invokes callback
    fireEvent.click(screen.getByTestId("drawer-save-as-workflow-btn"));
    expect(onSaveAsWorkflow).toHaveBeenCalledWith(completedRun, wfTasks, notes);

    // Outputs tab renders structured outputs and opens workspace files
    fireEvent.click(screen.getByRole("tab", { name: /outputs \(5\)/i }));
    expect(screen.getByTestId("drawer-outputs-tab-panel")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /artifacts\/report\.md/i }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith("artifacts/report.md");
  });

  it("renders non-passing loop verdict pill in amber tone", () => {
    const wfTasks: TeamworkTask[] = [
      {
        ...tasks[0],
        id: "t-loop-fail",
        task_key: "review_fix",
        title: "Review ⇄ Fix",
        status: "in_progress",
        node_kind: "loop",
        loop_iteration: 2,
        loop_max_iterations: 3,
        outputs_json: JSON.stringify({
          verdict: "NEEDS_REWORK",
          passed: false,
          iterationsUsed: 2,
          maxIterations: 3,
        }),
      },
    ];

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running", workflow_id: "repo:feature-ship" }}
        tasks={wfTasks}
        notes={[]}
        agents={[]}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    const verdictPill = screen.getByText("NEEDS_REWORK");
    expect(verdictPill.className).toContain("amber");
    expect(verdictPill.className).not.toContain("emerald");
  });

  it("renders bounded-loop role actors and the live executing phase in the board task list", () => {
    const agents = [
      {
        id: "agent-copilot",
        name: "GitHub Copilot CLI",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
      {
        id: "agent-omp",
        name: "Oh My Pi (OMP)",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
    ];
    const wfTasks: TeamworkTask[] = [
      {
        ...tasks[0],
        id: "t-loop-live",
        task_key: "review_fix",
        title: "Review ⇄ Fix",
        assigned_role: "ux_engineer",
        status: "in_progress",
        node_kind: "loop",
        loop_iteration: 2,
        loop_max_iterations: 6,
        node_config_json: JSON.stringify({
          maxIterations: 6,
          onExhausted: "human_gate",
          evaluator: {
            role: "ux_reviewer",
            agentConnectionId: "agent-copilot",
            agentName: "GitHub Copilot CLI",
            model: "gemini-4-hydrogen",
            prompt: "Review",
          },
          optimizer: {
            role: "ux_engineer",
            agentConnectionId: "agent-omp",
            agentName: "Oh My Pi (OMP)",
            model: "homelab/auto",
            prompt: "Fix",
          },
          postFixCheck: { command: "pnpm run build", expect: "exit_0" },
        }),
        outputs_json: JSON.stringify({
          currentPhase: "optimizer",
          phaseStartedAt: "2026-12-31T12:50:00Z",
          // Stale counter from pass 1 must not regress the badge to Pass 1/6.
          iterationsUsed: 1,
          verdict: "NEEDS WORK",
          passed: false,
          maxIterations: 6,
        }),
      },
    ];

    render(
      <TeamworkDrawer
        run={{ ...run, status: "running", workflow_id: "repo:feature-ship" }}
        tasks={wfTasks}
        notes={[]}
        agents={agents}
        onClose={vi.fn()}
        onApprove={vi.fn()}
        onUpdateTask={vi.fn()}
        onAddTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onAddNote={vi.fn()}
      />,
    );

    expect(screen.getByText("Pass 2/6")).toBeInTheDocument();
    expect(screen.queryByText("NEEDS WORK")).toBeNull();
    const roles = screen.getByTestId("drawer-loop-roles-review_fix");
    expect(roles).toHaveTextContent("UX Reviewer");
    expect(roles).toHaveTextContent("GitHub Copilot CLI · gemini-4-hydrogen");
    expect(roles).toHaveTextContent("UX Engineer");
    expect(roles).toHaveTextContent("Oh My Pi (OMP) · homelab/auto");
    const live = screen.getByTestId("drawer-loop-live-phase-review_fix");
    expect(live).toHaveTextContent(
      "Currently executing: Optimizer — UX Engineer (Oh My Pi (OMP) · homelab/auto)",
    );
    expect(live).toHaveTextContent("then: post-fix check");
  });
});
