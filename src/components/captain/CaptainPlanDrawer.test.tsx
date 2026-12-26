import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainPlanDrawer, {
  buildCaptainPlanHandoffPrompt,
  buildPlanningStarterPrompt,
  derivePlanTitle,
  extractLatestSubstantiveAssistantMessage,
  type PlanningSessionRenderProps,
} from "./CaptainPlanDrawer";
import type { Message, Project, Session } from "../../types";

const createSessionMock = vi.fn();
const deleteSessionMock = vi.fn();

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  return {
    ...actual,
    createSession: (...args: unknown[]) => createSessionMock(...args),
    deleteSession: (...args: unknown[]) => deleteSessionMock(...args),
  };
});

const sampleProjects: Project[] = [
  {
    id: "proj-alpha",
    name: "Alpha API",
    description: "Backend service",
    instructions: "",
    working_dir: "C:\\dev\\alpha",
    default_agent_connection_id: "agent-alpha",
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  },
  {
    id: "proj-beta",
    name: "Beta Web",
    description: "Frontend app",
    instructions: "",
    working_dir: "C:\\dev\\beta",
    default_agent_connection_id: "agent-beta",
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  },
];

const workspaceCaptain: Session = {
  id: "cap-workspace",
  project_id: null,
  title: "Captain · Workspace",
  agent_connection_id: "agent-main",
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

const projectCaptain: Session = {
  id: "cap-proj",
  project_id: "proj-alpha",
  title: "Captain · Alpha API",
  agent_connection_id: "agent-main",
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

const existingPlan1: Session = {
  id: "plan-1",
  project_id: "proj-alpha",
  parent_session_id: "cap-workspace",
  title: "Grill Me: OAuth refresh flow",
  agent_connection_id: "agent-main",
  acp_session_id: null,
  session_kind: "planning",
  created_at: "2026-12-26T10:00:00Z",
  updated_at: "2026-12-26T10:05:00Z",
};

const existingPlan2: Session = {
  id: "plan-2",
  project_id: "proj-beta",
  parent_session_id: "cap-workspace",
  title: "Spec: Dark theme polish",
  agent_connection_id: "agent-main",
  acp_session_id: null,
  session_kind: "planning",
  created_at: "2026-12-26T09:00:00Z",
  updated_at: "2026-12-26T09:10:00Z",
};

const EMPTY_MESSAGES: Message[] = [];

function StubPlanningChat({
  props,
  messages,
}: {
  props: PlanningSessionRenderProps;
  messages: Message[];
}) {
  const onMessagesChange = props.onMessagesChange;
  useEffect(() => {
    onMessagesChange(messages);
  }, [props.session.id, messages, onMessagesChange]);

  return (
    <div data-testid={`stub-planning-chat-${props.session.id}`}>
      <div data-testid="stub-planning-session-title">{props.session.title}</div>
      {props.initialAutoSendPrompt && (
        <div data-testid="stub-auto-send-prompt">
          {props.initialAutoSendPrompt.text}
        </div>
      )}
    </div>
  );
}

describe("CaptainPlanDrawer helpers", () => {
  it("builds starter prompts for grill_me, draft_spec, and freeform modes", () => {
    const grill = buildPlanningStarterPrompt({
      mode: "grill_me",
      topic: "Refactor auth middleware",
      projectName: "Alpha API",
    });
    expect(grill).toContain("/grill-me");
    expect(grill).toContain("Alpha API");
    expect(grill).toContain("Refactor auth middleware");
    expect(grill).toContain("read-only");

    const spec = buildPlanningStarterPrompt({
      mode: "draft_spec",
      topic: "Add webhook retries",
      projectName: "Alpha API",
    });
    expect(spec).toContain("concrete implementation plan");
    expect(spec).toContain("Add webhook retries");

    const freeform = buildPlanningStarterPrompt({
      mode: "freeform",
      topic: "Explore caching options",
    });
    expect(freeform).toBe("Explore caching options");
  });

  it("extracts latest substantive visible assistant message and formats handoff", () => {
    const msgs: Message[] = [
      {
        id: "m1",
        session_id: "plan-1",
        role: "user",
        content: "Plan OAuth",
        created_at: "2026-12-26T10:00:00Z",
      },
      {
        id: "m2",
        session_id: "plan-1",
        role: "assistant",
        content: "Step 1: Add PKCE verifier.\nStep 2: Rotate refresh tokens.",
        created_at: "2026-12-26T10:01:00Z",
      },
      {
        id: "m3",
        session_id: "plan-1",
        role: "assistant",
        visibility: "internal",
        content: "Internal trace",
        created_at: "2026-12-26T10:02:00Z",
      },
    ];
    const latest = extractLatestSubstantiveAssistantMessage(msgs);
    expect(latest?.id).toBe("m2");

    const handoff = buildCaptainPlanHandoffPrompt({
      planTitle: "Grill Me: OAuth refresh flow",
      projectName: "Alpha API",
      planContent: latest!.content,
    });
    expect(handoff).toContain("## Plan Handoff: Grill Me: OAuth refresh flow");
    expect(handoff).toContain("**Target Project:** Alpha API");
    expect(handoff).toContain("Step 1: Add PKCE verifier.");
  });

  it("derives concise plan titles", () => {
    expect(derivePlanTitle("  Add dark mode  ", "draft_spec")).toBe(
      "Spec: Add dark mode",
    );
  });
});

describe("CaptainPlanDrawer component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteSessionMock.mockResolvedValue(undefined);
  });

  it("renders Workspace Captain project picker via SearchableConfigSelect (no native <select>) and creates a Grill Me plan", async () => {
    const createdSession: Session = {
      id: "plan-new-1",
      project_id: "proj-beta",
      parent_session_id: "cap-workspace",
      title: "Grill Me: Redesign checkout flow",
      agent_connection_id: "agent-main",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-26T12:00:00Z",
      updated_at: "2026-12-26T12:00:00Z",
    };
    createSessionMock.mockResolvedValue(createdSession);
    const onPlansChange = vi.fn();

    render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        defaultAgentId="agent-main"
        onPlansChange={onPlansChange}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
        renderPlanningSession={(p) => (
          <StubPlanningChat props={p} messages={EMPTY_MESSAGES} />
        )}
      />,
    );

    const drawer = screen.getByTestId("captain-plan-drawer");
    expect(drawer).toBeInTheDocument();
    // Never use native <select>
    expect(drawer.querySelector("select")).toBeNull();

    // Open SearchableConfigSelect project picker and select Beta Web
    const projectTrigger = screen.getByRole("button", {
      name: /Target project/i,
    });
    fireEvent.click(projectTrigger);
    const betaOption = await screen.findByText("Beta Web");
    fireEvent.click(betaOption);

    // Grill Me is selected by default
    expect(screen.getByTestId("captain-plan-mode-grill_me")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.change(screen.getByTestId("captain-plan-topic-input"), {
      target: { value: "Redesign checkout flow" },
    });
    fireEvent.click(screen.getByTestId("captain-plan-start-btn"));

    await waitFor(() => {
      expect(createSessionMock).toHaveBeenCalledWith(
        "proj-beta",
        "Grill Me: Redesign checkout flow",
        "agent-main",
        undefined,
        "planning",
        "cap-workspace",
      );
    });
    expect(onPlansChange).toHaveBeenCalledWith([createdSession]);
  });

  it("creates a Freeform Brainstorm plan via Ctrl+Enter and passes starter prompt to embedded chat", async () => {
    const createdSession: Session = {
      id: "plan-freeform-1",
      project_id: "proj-alpha",
      parent_session_id: "cap-workspace",
      title: "Brainstorm: Event bus architecture",
      agent_connection_id: "agent-main",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-26T12:00:00Z",
      updated_at: "2026-12-26T12:00:00Z",
    };
    createSessionMock.mockResolvedValue(createdSession);

    const { rerender } = render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        defaultAgentId="agent-main"
        onPlansChange={(nextPlans) => {
          rerender(
            <CaptainPlanDrawer
              captainSession={workspaceCaptain}
              plans={nextPlans}
              projects={sampleProjects}
              defaultAgentId="agent-main"
              onPlansChange={vi.fn()}
              onSendToCaptain={vi.fn()}
              onInsertIntoComposer={vi.fn()}
              onClose={vi.fn()}
              renderPlanningSession={(p) => (
                <StubPlanningChat props={p} messages={EMPTY_MESSAGES} />
              )}
            />,
          );
        }}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
        renderPlanningSession={(p) => (
          <StubPlanningChat props={p} messages={EMPTY_MESSAGES} />
        )}
      />,
    );

    // Select Alpha API in Workspace Captain project picker
    fireEvent.click(screen.getByRole("button", { name: /Target project/i }));
    fireEvent.click(await screen.findByText("Alpha API"));

    // Select Freeform Brainstorm mode
    fireEvent.click(screen.getByTestId("captain-plan-mode-freeform"));
    expect(screen.getByTestId("captain-plan-mode-freeform")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    const topicInput = screen.getByTestId("captain-plan-topic-input");
    fireEvent.change(topicInput, {
      target: { value: "Event bus architecture" },
    });
    // Submit via Ctrl+Enter
    fireEvent.keyDown(topicInput, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(createSessionMock).toHaveBeenCalledWith(
        "proj-alpha",
        "Brainstorm: Event bus architecture",
        "agent-main",
        undefined,
        "planning",
        "cap-workspace",
      );
    });

    // Embedded planning chat mounts with the auto-send starter prompt
    expect(
      await screen.findByTestId("stub-planning-chat-plan-freeform-1"),
    ).toBeInTheDocument();
    const autoSendEl = screen.getByTestId("stub-auto-send-prompt");
    expect(autoSendEl.textContent).toContain("Alpha API");
    expect(autoSendEl.textContent).toContain("Event bus architecture");
    expect(autoSendEl.textContent).toContain("do not edit files");
  });

  it("auto-defaults to current project in Project Captain and supports Draft Spec & Freeform modes", async () => {
    const createdSession: Session = {
      id: "plan-new-2",
      project_id: "proj-alpha",
      parent_session_id: "cap-proj",
      title: "Spec: Add rate limiting",
      agent_connection_id: "agent-main",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-26T12:00:00Z",
      updated_at: "2026-12-26T12:00:00Z",
    };
    createSessionMock.mockResolvedValue(createdSession);

    render(
      <CaptainPlanDrawer
        captainSession={projectCaptain}
        plans={[]}
        projects={sampleProjects}
        currentProjectName="Alpha API"
        defaultAgentId="agent-main"
        onPlansChange={vi.fn()}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId("captain-plan-locked-project")).toHaveTextContent(
      "Alpha API",
    );
    expect(
      screen.queryByRole("button", { name: /Target project/i }),
    ).not.toBeInTheDocument();

    // Switch to Freeform then Draft Spec
    fireEvent.click(screen.getByTestId("captain-plan-mode-freeform"));
    expect(screen.getByTestId("captain-plan-mode-freeform")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByTestId("captain-plan-mode-draft_spec"));
    expect(screen.getByTestId("captain-plan-mode-draft_spec")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.change(screen.getByTestId("captain-plan-topic-input"), {
      target: { value: "Add rate limiting" },
    });
    fireEvent.click(screen.getByTestId("captain-plan-start-btn"));

    await waitFor(() => {
      expect(createSessionMock).toHaveBeenCalledWith(
        "proj-alpha",
        "Spec: Add rate limiting",
        "agent-main",
        undefined,
        "planning",
        "cap-proj",
      );
    });
  });

  it("switches between drafts, opens + New Plan, deletes a draft, and closes on Escape", async () => {
    const onPlansChange = vi.fn();
    const onClose = vi.fn();

    render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[existingPlan1, existingPlan2]}
        projects={sampleProjects}
        onPlansChange={onPlansChange}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={onClose}
        renderPlanningSession={(p) => (
          <StubPlanningChat props={p} messages={EMPTY_MESSAGES} />
        )}
      />,
    );

    // First draft is selected initially
    expect(screen.getByTestId("stub-planning-chat-plan-1")).toBeInTheDocument();

    // Switch to second draft
    fireEvent.click(screen.getByRole("tab", { name: /Spec: Dark theme polish/i }));
    expect(screen.getByTestId("stub-planning-chat-plan-2")).toBeInTheDocument();

    // Click + New Plan
    fireEvent.click(screen.getByTestId("captain-plan-new-btn"));
    expect(screen.getByTestId("captain-plan-starter-view")).toBeInTheDocument();

    // Delete plan-2
    fireEvent.click(screen.getByTestId("captain-plan-delete-plan-2"));
    await waitFor(() => {
      expect(deleteSessionMock).toHaveBeenCalledWith("plan-2");
    });
    expect(onPlansChange).toHaveBeenCalledWith([existingPlan1]);

    // Escape closes drawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows 1-click Handoff Bar once assistant responds and supports both Send to Captain and Insert into Composer", async () => {
    const onSendToCaptain = vi.fn();
    const onInsertIntoComposer = vi.fn();
    const onClose = vi.fn();
    const assistantMessages: Message[] = [
      {
        id: "pm-1",
        session_id: "plan-1",
        role: "user",
        content: "Plan OAuth",
        created_at: "2026-12-26T10:00:00Z",
      },
      {
        id: "pm-2",
        session_id: "plan-1",
        role: "assistant",
        content: "Finalized plan: 1) Add PKCE. 2) Rotate tokens.",
        created_at: "2026-12-26T10:01:00Z",
      },
    ];

    render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[existingPlan1]}
        projects={sampleProjects}
        onPlansChange={vi.fn()}
        onSendToCaptain={onSendToCaptain}
        onInsertIntoComposer={onInsertIntoComposer}
        onClose={onClose}
        renderPlanningSession={(p) => (
          <StubPlanningChat props={p} messages={assistantMessages} />
        )}
      />,
    );

    const handoffBar = await screen.findByTestId("captain-plan-handoff-bar");
    expect(handoffBar).toBeInTheDocument();
    // Helper copy hides on < sm mobile so Insert & Send buttons never crush/truncate
    const helperText = screen.getByText("Ready to hand off to Captain");
    expect(helperText.parentElement?.className).toContain("hidden");
    expect(helperText.parentElement?.className).toContain("sm:block");

    fireEvent.click(screen.getByTestId("captain-plan-insert-composer-btn"));
    expect(onInsertIntoComposer).toHaveBeenCalledTimes(1);
    expect(onInsertIntoComposer.mock.calls[0][0]).toContain(
      "## Plan Handoff: Grill Me: OAuth refresh flow",
    );
    expect(onInsertIntoComposer.mock.calls[0][0]).toContain(
      "**Target Project:** Alpha API",
    );
    expect(onInsertIntoComposer.mock.calls[0][0]).toContain(
      "Finalized plan: 1) Add PKCE. 2) Rotate tokens.",
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("captain-plan-send-captain-btn"));
    expect(onSendToCaptain).toHaveBeenCalledTimes(1);
    expect(onSendToCaptain.mock.calls[0][0]).toContain(
      "Finalized plan: 1) Add PKCE. 2) Rotate tokens.",
    );
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("hides handoff bar when no substantive assistant response exists and falls back to starter view when deleting the last draft", async () => {
    const onClose = vi.fn();
    let currentPlans = [existingPlan1];
    const userOnlyMessages: Message[] = [
      {
        id: "pm-u1",
        session_id: "plan-1",
        role: "user",
        content: "Plan OAuth",
        created_at: "2026-12-26T10:00:00Z",
      },
      {
        id: "pm-internal",
        session_id: "plan-1",
        role: "assistant",
        visibility: "internal",
        content: "Internal reasoning",
        created_at: "2026-12-26T10:00:30Z",
      },
    ];

    const { rerender } = render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={currentPlans}
        projects={sampleProjects}
        onPlansChange={(nextPlans) => {
          currentPlans = nextPlans;
          rerender(
            <CaptainPlanDrawer
              captainSession={workspaceCaptain}
              plans={currentPlans}
              projects={sampleProjects}
              onPlansChange={vi.fn()}
              onSendToCaptain={vi.fn()}
              onInsertIntoComposer={vi.fn()}
              onClose={onClose}
              renderPlanningSession={(p) => (
                <StubPlanningChat props={p} messages={userOnlyMessages} />
              )}
            />,
          );
        }}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={onClose}
        renderPlanningSession={(p) => (
          <StubPlanningChat props={p} messages={userOnlyMessages} />
        )}
      />,
    );

    expect(screen.getByTestId("stub-planning-chat-plan-1")).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-plan-handoff-bar"),
    ).not.toBeInTheDocument();

    // Deleting the last draft returns to the New Plan starter view
    fireEvent.click(screen.getByTestId("captain-plan-delete-plan-1"));
    await waitFor(() => {
      expect(deleteSessionMock).toHaveBeenCalledWith("plan-1");
    });
    expect(screen.getByTestId("captain-plan-starter-view")).toBeInTheDocument();

    // Clicking backdrop closes drawer
    fireEvent.click(screen.getByTestId("captain-plan-drawer-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close drawer on Escape while SearchableConfigSelect popover is open and surfaces creation errors", async () => {
    const onClose = vi.fn();
    createSessionMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        onPlansChange={vi.fn()}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={onClose}
      />,
    );

    // Open project picker popover
    fireEvent.click(screen.getByRole("button", { name: /Target project/i }));
    expect(await screen.findByText("Alpha API")).toBeInTheDocument();

    // Escape should close the select popover without closing the drawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Trigger createSession failure -> alert banner shown and dismissible
    fireEvent.change(screen.getByTestId("captain-plan-topic-input"), {
      target: { value: "Plan failing creation" },
    });
    fireEvent.click(screen.getByTestId("captain-plan-start-btn"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Backend unavailable");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("opens + New Plan pre-filled with project, topic, and spec starter mode when prefill arrives", async () => {
    const onPrefillConsumed = vi.fn();
    const existingPlan: Session = {
      id: "plan-existing-1",
      project_id: "proj-alpha",
      parent_session_id: "cap-workspace",
      title: "Grill Me: Existing plan",
      agent_connection_id: "agent-main",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-26T10:00:00Z",
      updated_at: "2026-12-26T10:00:00Z",
    };

    const { rerender } = render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[existingPlan]}
        projects={sampleProjects}
        onPlansChange={vi.fn()}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
        prefill={{
          requestId: "req-1",
          projectId: "proj-beta",
          title: "#144: Send to Planner",
          topic: "#144: Send to Planner\n\nAdd prefill support.",
        }}
        onPrefillConsumed={onPrefillConsumed}
      />,
    );

    // Even with existing drafts, prefill switches to + New Plan starter view
    expect(screen.getByTestId("captain-plan-starter-view")).toBeInTheDocument();
    expect(screen.getByTestId("captain-plan-topic-input")).toHaveValue(
      "#144: Send to Planner\n\nAdd prefill support.",
    );
    // Defaults to Draft Spec ("spec") and pre-selects target project in Workspace Captain
    expect(screen.getByTestId("captain-plan-mode-draft_spec")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByRole("button", { name: /Target project/i }),
    ).toHaveTextContent("Beta Web");
    expect(onPrefillConsumed).toHaveBeenCalledTimes(1);

    // User can still switch to Grill Me in 1 click before starting
    fireEvent.click(screen.getByTestId("captain-plan-mode-grill_me"));
    expect(screen.getByTestId("captain-plan-mode-grill_me")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // A second prefill with a new requestId updates the form again
    rerender(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[existingPlan]}
        projects={sampleProjects}
        onPlansChange={vi.fn()}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
        prefill={{
          requestId: "req-2",
          projectId: "proj-alpha",
          topic: "Task: Fix retry queue",
          starterMode: "freeform",
        }}
        onPrefillConsumed={onPrefillConsumed}
      />,
    );

    expect(screen.getByTestId("captain-plan-topic-input")).toHaveValue(
      "Task: Fix retry queue",
    );
    expect(screen.getByTestId("captain-plan-mode-freeform")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByRole("button", { name: /Target project/i }),
    ).toHaveTextContent("Alpha API");
    expect(onPrefillConsumed).toHaveBeenCalledTimes(2);
  });
});
