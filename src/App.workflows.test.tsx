import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import { resetAppMocks } from "./appTestHelpers";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "./settings";
import { DEFAULT_APPEARANCE } from "./themes";
import type {
  AgentConnection,
  Project,
  Session,
  TeamworkRun,
  TeamworkTask,
  WorkflowRecord,
  WorkflowSummary,
} from "./types";

vi.mock("./utils/soundAlerts", () => ({
  SOUND_ALERT_COOLDOWN_MS: 800,
  playSoundAlert: vi.fn(() => true),
  resetSoundAlertState: vi.fn(),
}));

vi.mock("./utils/desktopNotifications", () => ({
  isDesktopNotificationSupported: vi.fn(() => true),
  getDesktopNotificationPermission: vi.fn(() => "granted"),
  requestDesktopNotificationPermission: vi.fn().mockResolvedValue("granted"),
  focusHelixWindow: vi.fn().mockResolvedValue(undefined),
  showSessionNotification: vi.fn(() => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("./backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: vi.fn(() => "local"),
    getActiveRemoteBackend: vi.fn(() => null),
    pairRemoteBackend: vi.fn(),
  };
});

vi.mock("./updater", () => ({
  FALLBACK_APP_VERSION: "0.1.1",
  getAppVersion: vi.fn().mockResolvedValue("0.1.1"),
  checkForAppUpdate: vi.fn(),
}));

vi.mock("./api", async () => {
  const { createAppApiMock } = await import("./appTestHelpers");
  return createAppApiMock();
});

const sampleProject: Project = {
  id: "p1",
  name: "helix-acp",
  description: "Main app",
  instructions: "",
  working_dir: "C:/dev/helix-acp",
  default_agent_connection_id: "a1",
  default_config_options: "{}",
  permission_policy: "ask",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleAgent: AgentConnection = {
  id: "a1",
  name: "Claude Code",
  transport: "stdio",
  config: "{}",
  is_default: true,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

const sampleSession: Session = {
  id: "s1",
  project_id: "p1",
  title: "Ship Wave 4",
  agent_connection_id: "a1",
  acp_session_id: null,
  session_kind: "standard",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const featureShipSummary: WorkflowSummary = {
  workflowId: "repo:feature-ship",
  slug: "feature-ship",
  name: "Feature Ship Pipeline",
  projectId: "p1",
  description: "Spec -> Gate -> Parallel Impl -> Check -> Loop -> PR",
  category: "shipping",
  version: 1,
  mode: "strict",
  sourceKind: "repo",
  format: "yaml",
  filePath: ".helix/workflows/feature-ship.yaml",
  isReadOnly: false,
  hasUncommittedChanges: false,
  stageCount: 3,
  stepCount: 3,
  agentCount: 2,
  checkCount: 1,
  gateCount: 0,
  loopCount: 0,
  valid: true,
  stages: [
    { id: "spec", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
    { id: "impl", name: "Impl", stepCount: 1, stepKinds: ["agent"] },
    { id: "verify", name: "Verify", stepCount: 1, stepKinds: ["check"] },
  ],
  inputs: {
    issue: {
      type: "string",
      label: "issue",
      default: "#371",
      required: true,
    },
    goal: {
      type: "text",
      label: "Goal",
      required: true,
      primary: true,
    },
  },
};

const featureShipRecord: WorkflowRecord = {
  summary: featureShipSummary,
  rawContent: `apiVersion: helix.workflow/v1
id: feature-ship
name: Feature Ship Pipeline
description: Spec -> Impl -> Verify
category: shipping
mode: strict
stages:
  - id: spec
    name: Spec
    steps:
      - id: draft_spec
        kind: agent
        title: Draft Spec
        role: architect
        prompt: Draft the technical spec.
`,
  definition: {
    apiVersion: "helix.workflow/v1",
    id: "feature-ship",
    name: "Feature Ship Pipeline",
    description: "Spec -> Impl -> Verify",
    category: "shipping",
    version: 1,
    mode: "strict",
    inputs: {},
    stages: [
      {
        id: "spec",
        name: "Spec",
        steps: [
          {
            id: "draft_spec",
            kind: "agent",
            title: "Draft Spec",
            role: "architect",
            prompt: "Draft the technical spec.",
            skills: [],
            useWorktree: false,
            dependsOn: [],
          },
        ],
      },
    ],
  },
};

describe("App — Workflow Library, Editor, Composer & Save-as-Workflow integration", () => {
  beforeEach(() => {
    resetAppMocks({ api, backend, updater, listen });
    vi.mocked(api.listProjects).mockResolvedValue([sampleProject]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([sampleAgent]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([sampleSession]);
    vi.mocked(api.listWorkflows).mockResolvedValue([featureShipSummary]);
    vi.mocked(api.getWorkflow).mockResolvedValue(featureShipRecord);
    vi.mocked(api.validateWorkflow).mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: featureShipRecord.definition,
    });
    vi.mocked(api.saveWorkflow).mockResolvedValue(featureShipRecord);
  });

  it("navigates to Workflow Library from sidebar, opens Editor on Edit/Save, and runs workflow into SessionView Composer", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open Workflows from desktop sidebar nav
    const sidebarWorkflowsBtn = await screen.findByTestId("sidebar-nav-workflows");
    await user.click(sidebarWorkflowsBtn);

    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();
    expect(await screen.findByTestId("workflow-card-feature-ship")).toBeInTheDocument();
    expect(api.listWorkflows).toHaveBeenCalledWith(null, { allProjects: true });
    expect(screen.getByTestId("workflow-library-project-select")).toHaveTextContent(
      "All projects",
    );

    // Edit workflow -> fetches full record and opens z-[60] WorkflowEditorModal
    await user.click(screen.getByTestId("workflow-edit-btn-feature-ship"));
    expect(await screen.findByTestId("workflow-editor-modal")).toBeInTheDocument();
    expect(api.getWorkflow).toHaveBeenCalledWith("repo:feature-ship", "p1");

    // Save triggers catalog refresh and closes the editor modal automatically
    const listCallsBeforeSave = vi.mocked(api.listWorkflows).mock.calls.length;
    await user.click(screen.getByTestId("workflow-save-btn"));
    await waitFor(() => {
      expect(api.saveWorkflow).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(vi.mocked(api.listWorkflows).mock.calls.length).toBeGreaterThan(
        listCallsBeforeSave,
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-editor-modal")).not.toBeInTheDocument();
    });

    // Click Run -> switches to chat session and pre-selects workflow in Composer
    await user.click(screen.getByTestId("workflow-run-btn-feature-ship"));

    expect(
      await screen.findByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Feature Ship Pipeline");
    expect(screen.getByTestId("workflow-param-input-issue")).toHaveValue("#371");
  });

  it("wires Composer Browse Library and + New directly to WorkflowLibraryView and WorkflowEditorModal", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open session s1 from sidebar
    await user.click(await screen.findByRole("button", { name: "Ship Wave 4" }));

    // Open Orchestration Picker in Composer and click + New
    await user.click(await screen.findByTestId("teamwork-composer-trigger"));
    await user.click(await screen.findByTestId("orchestration-new-workflow"));

    const editorModal = await screen.findByTestId("workflow-editor-modal");
    expect(editorModal).toBeInTheDocument();
    expect(screen.getByTestId("workflow-editor-backdrop").className).toContain(
      "z-[60]",
    );

    await user.click(screen.getByTestId("workflow-editor-close-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-editor-modal")).not.toBeInTheDocument();
    });

    // Reopen Orchestration Picker and click Browse Library -> switches to WorkflowLibraryView
    await user.click(screen.getByTestId("teamwork-composer-trigger"));
    await user.click(await screen.findByTestId("orchestration-browse-library"));

    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();
  });

  it("supports Command Palette 'Open Workflow Library' and 'New Workflow' actions", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId("sidebar-nav-workflows");

    // Open Command Palette via Ctrl+K
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteInput = await screen.findByRole("textbox", {
      name: /search commands/i,
    });

    await user.type(paletteInput, "Open Workflow Library");
    await user.click(await screen.findByText("Open Workflow Library"));
    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();

    // Open Command Palette again and launch New Workflow
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteDialog = await screen.findByRole("dialog", {
      name: /command palette/i,
    });
    const paletteInput2 = within(paletteDialog).getByRole("textbox", {
      name: /search commands/i,
    });
    await user.type(paletteInput2, "New Workflow");
    await user.click(within(paletteDialog).getByText("New Workflow"));
    const editorModal = await screen.findByTestId("workflow-editor-modal");
    expect(editorModal).toBeInTheDocument();
    // Command palette New Workflow does not silently pin a project in All scope.
    expect(within(editorModal).getByTestId("workflow-editor-project-select")).toBeInTheDocument();
    expect(within(editorModal).queryByTestId("workflow-editor-project-chip")).not.toBeInTheDocument();
    expect(within(editorModal).getByTestId("workflow-save-btn")).toBeDisabled();
    expect(
      within(editorModal).getByTestId("workflow-editor-project-required-hint"),
    ).toBeInTheDocument();
  });

  it("opens All-scope New Workflow and Generate with AI without preselecting a project, and selecting a project refreshes team presets", async () => {
    const user = userEvent.setup();
    const secondProject: Project = {
      ...sampleProject,
      id: "p2",
      name: "cloud-workers",
      description: "Cloud workers",
      working_dir: "C:/dev/cloud-workers",
      default_agent_connection_id: null,
    };
    vi.mocked(api.listProjects).mockResolvedValue([sampleProject, secondProject]);
    vi.mocked(api.listWorkflows).mockResolvedValue([featureShipSummary]);
    vi.mocked(api.listTeamPresets).mockResolvedValue([]);
    render(<App />);

    await user.click(await screen.findByTestId("sidebar-nav-workflows"));
    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();
    expect(api.listWorkflows).toHaveBeenCalledWith(null, { allProjects: true });

    // + New Workflow opens with no project preselection.
    await user.click(screen.getByTestId("workflow-library-new-btn"));
    let modal = await screen.findByTestId("workflow-editor-modal");
    expect(within(modal).getByTestId("workflow-editor-project-select")).toBeInTheDocument();
    expect(within(modal).getByTestId("workflow-save-btn")).toBeDisabled();
    expect(
      within(modal).getByTestId("workflow-editor-project-required-hint"),
    ).toBeInTheDocument();
    await user.click(within(modal).getByTestId("workflow-editor-close-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-editor-modal")).not.toBeInTheDocument();
    });

    // Generate with AI in All scope also opens the editor with no preselection.
    await user.click(screen.getByTestId("workflow-library-generate-ai-btn"));
    modal = await screen.findByTestId("workflow-editor-modal");
    expect(within(modal).queryByTestId("workflow-editor-project-chip")).not.toBeInTheDocument();
    expect(within(modal).getByTestId("workflow-editor-project-select")).toBeInTheDocument();
    expect(within(modal).getByTestId("workflow-ai-builder-panel")).not.toHaveAttribute("hidden");

    // Edit the draft before selecting a project; App flipping hasGitProject on selection
    // must not reset the editor back to a fresh starter.
    fireEvent.change(within(modal).getByTestId("workflow-editor-name-input"), {
      target: { value: "My Release Flow" },
    });

    // Selecting a project refreshes team presets, updates the save target, and enables Save.
    fireEvent.click(within(modal).getByTestId("workflow-editor-project-select"));
    const listbox = document.querySelector(
      '[data-searchable-select-popover="true"] [role="listbox"]',
    ) as HTMLElement | null;
    expect(listbox).not.toBeNull();
    fireEvent.click(within(listbox!).getByText("cloud-workers"));
    await waitFor(() => {
      expect(api.listTeamPresets).toHaveBeenCalledWith("p2");
    });
    expect(within(modal).getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "cloud-workers · .helix/workflows/",
    );
    expect(within(modal).getByTestId("workflow-editor-project-select")).toHaveTextContent(
      "cloud-workers",
    );
    await waitFor(() => {
      expect(within(modal).getByTestId("workflow-save-btn")).not.toBeDisabled();
    });
    expect(within(modal).getByTestId("workflow-editor-name-input")).toHaveValue(
      "My Release Flow",
    );
  });

  it("edits an All-scope repo card with its projectId and composite workflowId", async () => {
    const user = userEvent.setup();
    const compositeSummary: WorkflowSummary = {
      ...featureShipSummary,
      workflowId: "repo:p1:feature-ship",
      projectId: "p1",
    };
    const compositeRecord: WorkflowRecord = {
      ...featureShipRecord,
      summary: compositeSummary,
    };
    vi.mocked(api.listWorkflows).mockResolvedValue([compositeSummary]);
    vi.mocked(api.getWorkflow).mockResolvedValue(compositeRecord);
    render(<App />);

    await user.click(await screen.findByTestId("sidebar-nav-workflows"));
    const editBtn = await screen.findByTestId("workflow-edit-btn-feature-ship");
    await user.click(editBtn);
    await waitFor(() => {
      expect(api.getWorkflow).toHaveBeenCalledWith("repo:p1:feature-ship", "p1");
    });
    const modal = await screen.findByTestId("workflow-editor-modal");
    expect(within(modal).getByTestId("workflow-editor-project-chip")).toHaveTextContent(
      "helix-acp",
    );
    expect(within(modal).getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "helix-acp · .helix/workflows/feature-ship.yaml",
    );
  });

  it("launches an All-scope repo workflow from the Workspace Captain composer against its own project", async () => {
    const skywardProject: Project = {
      ...sampleProject,
      id: "p2",
      name: "Skyward Salvage",
      description: "Skyward app",
      working_dir: "C:/dev/skyward-salvage",
      default_agent_connection_id: null,
    };
    const workspaceCaptain: Session = {
      id: "cap-app-ws",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: "a1",
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const skywardSummary: WorkflowSummary = {
      ...featureShipSummary,
      workflowId: "repo:p2:skyward-release",
      slug: "skyward-release",
      name: "Skyward Release",
      projectId: "p2",
      description: "Skyward release pipeline",
      inputs: {
        goal: {
          type: "text",
          label: "Goal",
          required: true,
          primary: true,
        },
      },
    };
    vi.mocked(api.listProjects).mockResolvedValue([sampleProject, skywardProject]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listWorkflows).mockImplementation(async (_projectId, options) =>
      options?.allProjects ? [featureShipSummary, skywardSummary] : [],
    );
    const childSession: Session = {
      ...workspaceCaptain,
      id: "child-app-ws",
      project_id: "p2",
      parent_session_id: "cap-app-ws",
      session_kind: "standard",
      title: "Skyward Release: Ship skyward",
    };
    vi.mocked(api.createSession).mockResolvedValue(childSession);
    vi.mocked(api.startWorkflowRun).mockResolvedValue({
      id: "run-app-ws-1",
      session_id: "child-app-ws",
      preset_id: null,
      goal_prompt: "Ship skyward",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });

    render(<App />);

    await waitFor(() => {
      expect(
        document.querySelector('[data-session-id="cap-app-ws"]'),
      ).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-session-id="cap-app-ws"]') as HTMLElement);
    const trigger = await screen.findByTestId("teamwork-composer-trigger");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith(null, { allProjects: true });
    });
    const textarea = document.querySelector(
      'textarea[data-allow-native-context-menu="true"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();

    // Set a dispatch target project (helix-acp) through /p.
    fireEvent.change(textarea, { target: { value: "/p helix" } });
    fireEvent.click(await screen.findByTestId("slash-project-option-p1"));
    expect(screen.getByTestId("captain-project-target-chip")).toHaveTextContent(
      "helix-acp",
    );
    fireEvent.change(textarea, { target: { value: "" } });

    fireEvent.click(trigger);
    const skywardCard = await screen.findByTestId(
      "workflow-option-skyward-release",
    );
    expect(
      within(skywardCard).getByTestId("workflow-project-badge"),
    ).toHaveTextContent("Skyward Salvage");
    fireEvent.click(skywardCard);
    expect(
      await screen.findByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Skyward Release");

    fireEvent.change(textarea, { target: { value: "Ship skyward" } });
    expect(textarea.value).toBe("Ship skyward");
    expect(screen.getByTestId("composer-workflow-launch-btn")).toBeEnabled();
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "child-app-ws",
          workflowId: "repo:p2:skyward-release",
          projectId: "p2",
          workingDir: "C:/dev/skyward-salvage",
        }),
      );
    });
    expect(api.createSession).toHaveBeenCalledWith(
      "p2",
      "Skyward Release: Ship skyward",
      undefined,
      undefined,
      undefined,
      "cap-app-ws",
    );
    expect(api.previewWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "repo:p2:skyward-release",
        projectId: "p2",
        workingDir: "C:/dev/skyward-salvage",
      }),
    );
  });

  it("narrows the library to the session project when browsing from a project session composer", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Ship Wave 4" }));
    await user.click(await screen.findByTestId("teamwork-composer-trigger"));
    await user.click(await screen.findByTestId("orchestration-browse-library"));
    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("p1", { allProjects: false });
    });
    expect(
      screen.getByRole("heading", { name: "Workflow Library · helix-acp" }),
    ).toBeInTheDocument();
  });

  it("exposes Workflows tab in Simple Mode navigation", async () => {
    const user = userEvent.setup();
    const captainSession: Session = {
      id: "cap-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: "a1",
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );
    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: {
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      },
      hasSavedSettings: true,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([captainSession]);

    render(<App />);

    const simpleWfTab = await screen.findByTestId("simple-view-workflows");
    await user.click(simpleWfTab);
    expect(await screen.findByTestId("workflow-library-view")).toBeInTheDocument();
    expect(simpleWfTab).toHaveAttribute("aria-current", "page");
  });

  it("runs a repo workflow from the Simple-mode library in a newly created project-bound Captain session", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-workspace",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: "a1",
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const createdProjectCaptain: Session = {
      id: "cap-p1",
      project_id: "p1",
      title: "helix-acp Captain",
      agent_connection_id: "a1",
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const simpleSettings = {
      ...DEFAULT_SETTINGS,
      onboardingCompleted: true,
      uiMode: "simple" as const,
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(simpleSettings));
    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: simpleSettings,
      hasSavedSettings: true,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);
    vi.mocked(api.createSession).mockResolvedValue(createdProjectCaptain);

    render(<App />);

    await user.click(await screen.findByTestId("simple-view-workflows"));
    expect(
      await screen.findByTestId("workflow-library-view"),
    ).toBeInTheDocument();
    await user.click(await screen.findByTestId("workflow-run-btn-feature-ship"));

    await waitFor(() => {
      expect(api.createSession).toHaveBeenCalledTimes(1);
    });
    expect(api.createSession).toHaveBeenCalledWith(
      "p1",
      "helix-acp Captain",
      "a1",
      undefined,
      "captain",
    );

    const chip = await screen.findByTestId("composer-workflow-active-chip");
    expect(chip).toHaveTextContent("Feature Ship Pipeline");
    expect(chip.closest("[data-tile-session-id]")).toHaveAttribute(
      "data-tile-session-id",
      "cap-p1",
    );
  });

  it("opens WorkflowEditorModal pre-populated with extracted YAML when clicking Save as Workflow on a completed run", async () => {
    const user = userEvent.setup();
    const completedRun: TeamworkRun = {
      id: "run-done-1",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Refactor auth middleware and add integration tests",
      status: "completed",
      config_json: JSON.stringify({ maxParallelWorkers: 2 }),
      error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const completedTasks: TeamworkTask[] = [
      {
        id: "task-1",
        run_id: "run-done-1",
        task_key: "T1",
        title: "Implement auth middleware",
        description: "Update middleware for strict JWT validation",
        acceptance_criteria: "All auth middleware tests pass",
        assigned_role: "implementer",
        status: "completed",
        depends_on_json: "[]",
        use_worktree: false,
        worktree_merged: false,
        retry_count: 0,
        max_retries: 2,
        position: 0,
        result_summary: "Implemented middleware",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:02:00Z",
      },
      {
        id: "task-2",
        run_id: "run-done-1",
        task_key: "T2",
        title: "Verify test suite",
        description: "Run vitest",
        acceptance_criteria: "Exit 0",
        assigned_role: "qa",
        status: "completed",
        depends_on_json: '["T1"]',
        use_worktree: false,
        worktree_merged: false,
        retry_count: 0,
        max_retries: 2,
        position: 1,
        node_kind: "check",
        node_config_json: JSON.stringify({
          command: "pnpm test",
          expect: "exit_0",
        }),
        result_summary: "All tests passed",
        created_at: "2026-01-01T00:02:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      },
    ];

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([completedRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
      run: completedRun,
      tasks: completedTasks,
      notes: [],
      stats: undefined,
      artifacts: [],
    });

    render(<App />);

    // Open session s1
    await user.click(await screen.findByRole("button", { name: "Ship Wave 4" }));

    // Click Save as Workflow button on the completed TeamworkMissionCard
    const saveBtn = await screen.findByTestId("mission-card-save-as-workflow-btn");
    await user.click(saveBtn);

    const modal = await screen.findByTestId("workflow-editor-modal");
    expect(modal).toBeInTheDocument();

    // Switch to YAML view to inspect the extracted helix.workflow/v1 YAML draft
    await user.click(within(modal).getByTestId("workflow-mode-yaml-btn"));
    const yamlInput = within(modal).getByTestId(
      "workflow-yaml-textarea",
    ) as HTMLTextAreaElement;
    expect(yamlInput.value).toContain("apiVersion: helix.workflow/v1");
    expect(yamlInput.value).toContain("pnpm test");
  });

  it("surfaces an error banner instead of opening a blank editor when getWorkflow fails on Edit", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listWorkflows).mockResolvedValue([featureShipSummary]);
    vi.mocked(api.getWorkflow).mockRejectedValueOnce(
      new Error("Permission denied reading .helix/workflows/feature-ship.yaml"),
    );

    render(<App />);

    await user.click(await screen.findByTestId("sidebar-nav-workflows"));
    const editBtn = await screen.findByTestId(
      "workflow-edit-btn-feature-ship",
    );
    await user.click(editBtn);

    const toast = await screen.findByTestId("popout-error-toast");
    expect(toast).toHaveTextContent(
      /Permission denied reading \.helix\/workflows\/feature-ship\.yaml/,
    );
    expect(
      screen.queryByTestId("workflow-editor-modal"),
    ).not.toBeInTheDocument();
  });

  it("opens WorkflowEditorModal with the inline AI Workflow Builder expanded when clicking Generate with AI in Workflow Library", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByTestId("sidebar-nav-workflows"));
    expect(
      await screen.findByTestId("workflow-library-view"),
    ).toBeInTheDocument();

    await user.click(screen.getByTestId("workflow-library-generate-ai-btn"));

    const modal = await screen.findByTestId("workflow-editor-modal");
    expect(modal).toBeInTheDocument();
    expect(
      within(modal).getByTestId("workflow-ai-builder-panel"),
    ).not.toHaveAttribute("hidden");
    expect(
      within(modal).getByTestId("workflow-ai-prompt-textarea"),
    ).toBeInTheDocument();
  });
});
