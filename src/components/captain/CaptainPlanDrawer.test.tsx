import { useEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainPlanDrawer, {
  buildCaptainPlanHandoffPrompt,
  buildPlanningStarterPrompt,
  derivePlanTitle,
  extractLatestSubstantiveAssistantMessage,
  type PlanningSessionRenderProps,
} from "./CaptainPlanDrawer";
import type {
  AgentConnection,
  AgentSkill,
  ChatMacro,
  Message,
  Project,
  Session,
  SessionConfigOption,
} from "../../types";

const createSessionMock = vi.fn();
const deleteSessionMock = vi.fn();
const listAgentConnectionsMock = vi.fn();
const listAgentSkillsMock = vi.fn();
const listChatMacrosMock = vi.fn();
const listProjectWorkspaceFilesMock = vi.fn();
const listSessionWorkspaceFilesMock = vi.fn();
const probeAgentConfigOptionsMock = vi.fn();
const setSessionConfigOptionMock = vi.fn();
const uploadAttachmentFileMock = vi.fn();
const backendListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock("../../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../backend")>();
  return {
    ...actual,
    backendListen: vi.fn(
      (event: string, cb: (evt: { payload: unknown }) => void) => {
        let set = backendListeners.get(event);
        if (!set) {
          set = new Set();
          backendListeners.set(event, set);
        }
        set.add(cb);
        return Promise.resolve(() => {
          backendListeners.get(event)?.delete(cb);
        });
      },
    ),
  };
});

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  return {
    ...actual,
    createSession: (...args: unknown[]) => createSessionMock(...args),
    deleteSession: (...args: unknown[]) => deleteSessionMock(...args),
    listAgentConnections: (...args: unknown[]) =>
      listAgentConnectionsMock(...args),
    listAgentSkills: (...args: unknown[]) => listAgentSkillsMock(...args),
    listChatMacros: (...args: unknown[]) => listChatMacrosMock(...args),
    listProjectWorkspaceFiles: (...args: unknown[]) =>
      listProjectWorkspaceFilesMock(...args),
    listSessionWorkspaceFiles: (...args: unknown[]) =>
      listSessionWorkspaceFilesMock(...args),
    probeAgentConfigOptions: (...args: unknown[]) =>
      probeAgentConfigOptionsMock(...args),
    setSessionConfigOption: (...args: unknown[]) =>
      setSessionConfigOptionMock(...args),
    uploadAttachmentFile: (...args: unknown[]) =>
      uploadAttachmentFileMock(...args),
    onVoiceTranscriptPartial: vi.fn(() => Promise.resolve(() => {})),
  };
});

const sampleAgents: AgentConnection[] = [
  {
    id: "agent-main",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-12-20T00:00:00Z",
  },
  {
    id: "agent-codex",
    name: "Codex ACP",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-12-20T00:00:00Z",
  },
];

const sampleConfigOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4-5",
    options: [
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { value: "claude-opus-4-1", name: "Claude Opus 4.1" },
      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const codexConfigOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gpt-5.4",
    options: [
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "o3", name: "o3" },
    ],
  },
  {
    id: "thought_level",
    name: "Reasoning Effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const sampleSkills: AgentSkill[] = [
  {
    skillKey: "global:architect",
    name: "architect",
    description: "Design system architecture and trade-offs",
    scope: "global",
    source: "agents",
    isWritable: true,
    enabled: true,
    disableModelInvocation: false,
    filePath: "/skills/architect/SKILL.md",
    baseDir: "/skills/architect",
    paths: [],
    metadata: {},
    resources: { scripts: [], references: [], assets: [] },
    warnings: [],
  },
  {
    skillKey: "project:db-migrations",
    name: "db-migrations",
    description: "Plan safe schema migrations",
    scope: "project",
    source: "claude",
    isWritable: true,
    enabled: true,
    disableModelInvocation: false,
    filePath: "/proj/skills/db-migrations/SKILL.md",
    baseDir: "/proj/skills/db-migrations",
    paths: [],
    metadata: {},
    resources: { scripts: [], references: [], assets: [] },
    warnings: [],
  },
];

const sampleMacros: ChatMacro[] = [
  {
    id: "macro-1",
    trigger: "brief",
    description: "Keep response concise",
    template: "Keep the plan concise with clear bullet points.",
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  },
];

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
      {props.initialAutoSendPrompt?.attachments &&
        props.initialAutoSendPrompt.attachments.length > 0 && (
          <div data-testid="stub-auto-send-attachments">
            {props.initialAutoSendPrompt.attachments
              .map((a) => a.name ?? a.mimeType)
              .join(",")}
          </div>
        )}
    </div>
  );
}

describe("CaptainPlanDrawer helpers", () => {
  it("sends only the trimmed topic as the visible starter prompt", () => {
    const prompt = buildPlanningStarterPrompt({
      topic: "  Refactor auth middleware  ",
    });
    expect(prompt).toBe("Refactor auth middleware");
    expect(prompt).not.toContain("/grill-me");
    expect(prompt).not.toContain("Alpha API");
    expect(prompt).not.toContain("Guidelines");
    expect(prompt).not.toContain("Target project");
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
    listAgentConnectionsMock.mockResolvedValue(sampleAgents);
    listAgentSkillsMock.mockResolvedValue([]);
    listChatMacrosMock.mockResolvedValue([]);
    listProjectWorkspaceFilesMock.mockResolvedValue([]);
    listSessionWorkspaceFilesMock.mockResolvedValue([]);
    probeAgentConfigOptionsMock.mockResolvedValue([]);
    setSessionConfigOptionMock.mockResolvedValue([]);
    uploadAttachmentFileMock.mockRejectedValue(new Error("inline fallback"));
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

    // Embedded planning chat mounts with the auto-send starter prompt = topic only
    expect(
      await screen.findByTestId("stub-planning-chat-plan-freeform-1"),
    ).toBeInTheDocument();
    const autoSendEl = screen.getByTestId("stub-auto-send-prompt");
    expect(autoSendEl.textContent).toBe("Event bus architecture");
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

  it("supports pasting images, attaching files, removing chips, selecting ACP agent/model/thinking, and forwarding them on Start Planning", async () => {
    const createdSession: Session = {
      id: "plan-rich-1",
      project_id: "proj-alpha",
      parent_session_id: "cap-workspace",
      title: "Grill Me: Review architecture diagram",
      agent_connection_id: "agent-codex",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-28T12:00:00Z",
      updated_at: "2026-12-28T12:00:00Z",
    };
    createSessionMock.mockResolvedValue(createdSession);
    probeAgentConfigOptionsMock.mockImplementation(async (agentId: string) =>
      agentId === "agent-codex" ? codexConfigOptions : sampleConfigOptions,
    );
    uploadAttachmentFileMock.mockImplementation(async (file: File) => ({
      id: `att-${file.name}`,
      kind: file.type.startsWith("image/") ? "image" : "file",
      mimeType: file.type || "application/octet-stream",
      name: file.name,
      size: file.size,
      data: "ZHVtbXk=",
    }));

    const { rerender } = render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        agents={sampleAgents}
        defaultAgentId="agent-main"
        configOptions={sampleConfigOptions}
        voiceSupported={true}
        onPlansChange={(nextPlans) => {
          rerender(
            <CaptainPlanDrawer
              captainSession={workspaceCaptain}
              plans={nextPlans}
              projects={sampleProjects}
              agents={sampleAgents}
              defaultAgentId="agent-main"
              configOptions={sampleConfigOptions}
              voiceSupported={true}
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

    const drawer = screen.getByTestId("captain-plan-drawer");
    // No native <select> elements
    expect(drawer.querySelector("select")).toBeNull();

    // Teamwork & MCP controls must stay hidden in Plan & Brainstorm
    expect(
      screen.queryByRole("button", { name: /Session MCP servers/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Teamwork/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/MCP \(/i)).not.toBeInTheDocument();

    // Voice dictation button renders when supported
    expect(
      screen.getByRole("button", { name: /Voice input/i }),
    ).toBeInTheDocument();

    // Real UnifiedModelPicker renders with ACP agent + model + thinking options
    const pickerTrigger = screen.getByRole("button", { name: "Model" });
    expect(pickerTrigger).toHaveTextContent("Claude Sonnet 4.5");
    fireEvent.click(pickerTrigger);

    // Switch ACP agent to Codex ACP -> probes Codex config options (GPT-5.4 + Reasoning Effort)
    fireEvent.click(await screen.findByRole("button", { name: "Agent Codex ACP" }));
    await waitFor(() => {
      expect(probeAgentConfigOptionsMock).toHaveBeenCalledWith(
        "agent-codex",
        undefined,
      );
    });

    // Wait for Codex model to appear (popover stays open after agent switch), then pick "o3" + Reasoning Effort "Low"
    fireEvent.click(await screen.findByText("o3"));
    // Change reasoning effort to Low inside the UnifiedModelPicker popover
    fireEvent.click(await screen.findByRole("button", { name: "Low" }));

    // Attach a file via file picker
    const specFile = new File(["spec contents"], "spec.md", {
      type: "text/markdown",
    });
    const fileInput = screen.getByTestId("captain-plan-file-input");
    fireEvent.change(fileInput, { target: { files: [specFile] } });

    // Paste an image via clipboard
    const pastedImage = new File(["pngbytes"], "diagram.png", {
      type: "image/png",
    });
    const topicInput = screen.getByTestId("captain-plan-topic-input");
    fireEvent.paste(topicInput, {
      clipboardData: {
        items: [
          {
            kind: "file",
            getAsFile: () => pastedImage,
          },
        ],
      },
    });

    await waitFor(() => {
      expect(screen.getByText("spec.md")).toBeInTheDocument();
      expect(screen.getByText("diagram.png")).toBeInTheDocument();
    });

    // Remove the markdown chip, keeping diagram.png
    fireEvent.click(screen.getByRole("button", { name: "Remove spec.md" }));
    expect(screen.queryByText("spec.md")).not.toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();

    // Enter topic and click Start Planning
    fireEvent.change(topicInput, {
      target: { value: "Review architecture diagram" },
    });
    fireEvent.click(screen.getByTestId("captain-plan-start-btn"));

    await waitFor(() => {
      expect(createSessionMock).toHaveBeenCalledWith(
        null,
        "Grill Me: Review architecture diagram",
        "agent-codex",
        undefined,
        "planning",
        "cap-workspace",
      );
    });
    expect(setSessionConfigOptionMock).toHaveBeenCalledWith(
      "plan-rich-1",
      "model",
      "o3",
    );
    expect(setSessionConfigOptionMock).toHaveBeenCalledWith(
      "plan-rich-1",
      "thought_level",
      "low",
    );

    // Embedded planning chat receives both starter prompt and attachments
    expect(
      await screen.findByTestId("stub-planning-chat-plan-rich-1"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("stub-auto-send-prompt")).toHaveTextContent(
      "Review architecture diagram",
    );
    expect(screen.getByTestId("stub-auto-send-attachments")).toHaveTextContent(
      "diagram.png",
    );
  });

  it("supports $ skills, ! macros, and @ project file mentions identically to normal chats", async () => {
    listAgentSkillsMock.mockResolvedValue(sampleSkills);
    listChatMacrosMock.mockResolvedValue(sampleMacros);
    listProjectWorkspaceFilesMock.mockResolvedValue([
      "src/auth/login.ts",
      "src/auth/tokens.ts",
    ]);
    const createdSession: Session = {
      id: "plan-rich-2",
      project_id: "proj-alpha",
      parent_session_id: "cap-workspace",
      title: "Grill Me: Redesign @src/auth/login.ts flow",
      agent_connection_id: "agent-main",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-28T12:00:00Z",
      updated_at: "2026-12-28T12:00:00Z",
    };
    createSessionMock.mockResolvedValue(createdSession);

    const { rerender } = render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        agents={sampleAgents}
        defaultAgentId="agent-main"
        configOptions={sampleConfigOptions}
        voiceSupported={false}
        onPlansChange={(nextPlans) => {
          rerender(
            <CaptainPlanDrawer
              captainSession={workspaceCaptain}
              plans={nextPlans}
              projects={sampleProjects}
              agents={sampleAgents}
              defaultAgentId="agent-main"
              configOptions={sampleConfigOptions}
              voiceSupported={false}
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

    // Select Target Project so @ mentions query that project's files
    fireEvent.click(screen.getByRole("button", { name: /Target project/i }));
    fireEvent.click(await screen.findByText("Alpha API"));
    await waitFor(() => {
      expect(listAgentSkillsMock).toHaveBeenCalledWith("proj-alpha");
    });

    const topicInput = screen.getByTestId(
      "captain-plan-topic-input",
    ) as HTMLTextAreaElement;

    // 1. $ Skills picker + removable chip
    fireEvent.change(topicInput, {
      target: { value: "$arch", selectionStart: 5 },
    });
    const skillOption = await screen.findByRole("option", {
      name: /\$architect/i,
    });
    fireEvent.click(skillOption);
    expect(
      screen.getByRole("button", { name: "Remove skill $architect" }),
    ).toBeInTheDocument();

    // 2. ! Macros picker + removable chip
    fireEvent.change(topicInput, {
      target: { value: "!bri", selectionStart: 4 },
    });
    const macroOption = await screen.findByRole("option", { name: /!brief/i });
    fireEvent.click(macroOption);
    expect(
      screen.getByRole("button", { name: "Remove macro !brief" }),
    ).toBeInTheDocument();

    // 3. @ Workspace file mentions scoped to Target Project
    fireEvent.change(topicInput, {
      target: { value: "Redesign @auth", selectionStart: 14 },
    });
    await waitFor(() => {
      expect(listProjectWorkspaceFilesMock).toHaveBeenCalledWith(
        "proj-alpha",
        "auth",
      );
    });
    const fileOption = await screen.findByRole("option", {
      name: "src/auth/login.ts",
    });
    fireEvent.click(fileOption);
    expect(topicInput.value).toBe("Redesign @src/auth/login.ts ");

    // Finish typing and submit with Enter (just like normal chats)
    fireEvent.change(topicInput, {
      target: { value: "Redesign @src/auth/login.ts flow", selectionStart: 32 },
    });
    fireEvent.keyDown(topicInput, { key: "Enter" });

    await waitFor(() => {
      expect(createSessionMock).toHaveBeenCalledWith(
        "proj-alpha",
        "Grill Me: Redesign @src/auth/login.ts flow",
        "agent-main",
        undefined,
        "planning",
        "cap-workspace",
      );
    });

    // Prompt injected into planning session includes /architect skill + expanded macro + @file text
    const autoSend = await screen.findByTestId("stub-auto-send-prompt");
    expect(autoSend.textContent).toContain("/architect");
    expect(autoSend.textContent).toContain(
      "Keep the plan concise with clear bullet points.",
    );
    expect(autoSend.textContent).toContain("Redesign @src/auth/login.ts flow");
  });

  it("probes agent config options when configOptions prop is omitted and hides voice mic when unsupported", async () => {
    probeAgentConfigOptionsMock.mockResolvedValue(sampleConfigOptions);

    render(
      <CaptainPlanDrawer
        captainSession={workspaceCaptain}
        plans={[]}
        projects={sampleProjects}
        agents={sampleAgents}
        defaultAgentId="agent-main"
        voiceSupported={false}
        onPlansChange={vi.fn()}
        onSendToCaptain={vi.fn()}
        onInsertIntoComposer={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /Voice input/i }),
    ).not.toBeInTheDocument();

    const modelTrigger = await screen.findByRole("button", { name: "Model" });
    expect(modelTrigger).toHaveTextContent("Claude Sonnet 4.5");
    expect(probeAgentConfigOptionsMock).toHaveBeenCalledWith(
      "agent-main",
      undefined,
    );
  });

  it("updates active plan header and saved plans list live when session-updated arrives", async () => {
    backendListeners.clear();
    const initialPlan: Session = {
      id: "plan-voice-1",
      project_id: "proj-alpha",
      title: "Grill Me: investigate maybe adding voice mode",
      agent_connection_id: "agent-main",
      acp_session_id: "acp-plan-voice-1",
      session_kind: "planning",
      parent_session_id: "cap-workspace",
      created_at: "2026-12-29T09:00:00Z",
      updated_at: "2026-12-29T09:00:00Z",
    };

    function StatefulDrawer() {
      const [plans, setPlans] = useState<Session[]>([initialPlan]);
      return (
        <CaptainPlanDrawer
          captainSession={workspaceCaptain}
          plans={plans}
          projects={sampleProjects}
          agents={sampleAgents}
          defaultAgentId="agent-main"
          configOptions={sampleConfigOptions}
          onPlansChange={setPlans}
          onSendToCaptain={vi.fn()}
          onInsertIntoComposer={vi.fn()}
          onClose={vi.fn()}
        />
      );
    }

    render(<StatefulDrawer />);

    expect(screen.getByTestId("captain-plan-active-title")).toHaveTextContent(
      "Grill Me: investigate maybe adding voice mode",
    );
    expect(
      screen.getByTestId("captain-plan-draft-tab-plan-voice-1"),
    ).toHaveTextContent("Grill Me: investigate maybe adding voice mode");

    await waitFor(() => {
      expect((backendListeners.get("session-updated")?.size ?? 0) > 0).toBe(
        true,
      );
    });

    // Unrelated session update is ignored
    act(() => {
      for (const cb of backendListeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...initialPlan,
            id: "other-session-id",
            title: "Other Chat",
          },
        });
      }
    });
    expect(screen.getByTestId("captain-plan-active-title")).toHaveTextContent(
      "Grill Me: investigate maybe adding voice mode",
    );

    // Backend emits session-updated with generated concise title
    act(() => {
      for (const cb of backendListeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...initialPlan,
            title: "Voice Mode",
            updated_at: "2026-12-29T09:00:05Z",
          },
        });
      }
    });

    // Both active plan header and saved plans list update live without reopen/refresh
    expect(screen.getByTestId("captain-plan-active-title")).toHaveTextContent(
      "Voice Mode",
    );
    expect(
      screen.getByTestId("captain-plan-draft-tab-plan-voice-1"),
    ).toHaveTextContent("Voice Mode");
  });
});
