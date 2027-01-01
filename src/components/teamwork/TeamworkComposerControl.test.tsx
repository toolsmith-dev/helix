import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import AppTooltipLayer from "../AppTooltipLayer";
import TeamworkComposerControl, {
  TeamworkActiveChip,
  WorkflowActiveChip,
  buildDefaultTeamRoles,
  type TeamworkDraftConfig,
} from "./TeamworkComposerControl";
import type { Project, TeamPreset, WorkflowSummary } from "../../types";

const SAMPLE_WORKFLOWS: WorkflowSummary[] = [
  {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship Pipeline",
    description: "Spec, gate, parallel implementation, check, loop, and PR.",
    category: "feature",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "p1",
    relativePath: ".helix/workflows/feature-ship.yaml",
    hasUncommittedChanges: false,
    stageCount: 6,
    stepCount: 8,
    agentCount: 4,
    checkCount: 2,
    gateCount: 1,
    loopCount: 1,
    valid: true,
    stages: [
      { id: "spec", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
      { id: "gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
      {
        id: "impl",
        name: "Parallel Impl",
        stepCount: 2,
        stepKinds: ["agent", "agent"],
      },
      { id: "check", name: "Check", stepCount: 2, stepKinds: ["check", "check"] },
      { id: "loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "pr", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ],
  },
  {
    workflowId: "workspace:release-cut",
    slug: "release-cut",
    name: "Release Cut & Smoke Test",
    description: "Build 3-OS release artifacts and gate before tagging.",
    category: "release",
    version: 1,
    mode: "strict",
    sourceKind: "workspace",
    format: "yaml",
    isReadOnly: false,
    hasUncommittedChanges: false,
    stageCount: 4,
    stepCount: 6,
    agentCount: 4,
    checkCount: 1,
    gateCount: 1,
    loopCount: 0,
    valid: true,
    stages: [
      { id: "changelog", name: "Changelog", stepCount: 1, stepKinds: ["agent"] },
      { id: "build", name: "3-OS Build", stepCount: 3, stepKinds: ["agent", "agent", "agent"] },
      { id: "gate", name: "Go/No-Go Gate", stepCount: 1, stepKinds: ["human_gate"] },
      { id: "tag", name: "Tag", stepCount: 1, stepKinds: ["agent"] },
    ],
  },
  {
    workflowId: "builtin:bug-repro",
    slug: "bug-repro",
    name: "Bug Repro → Fix → Verify",
    description: "Reproduce bug with a failing test, patch, and verify suite.",
    category: "debugging",
    version: 1,
    mode: "strict",
    sourceKind: "builtin",
    format: "yaml",
    isReadOnly: true,
    hasUncommittedChanges: false,
    stageCount: 5,
    stepCount: 5,
    agentCount: 3,
    checkCount: 2,
    gateCount: 0,
    loopCount: 0,
    valid: false,
  },
];

function renderControlWithChip(props: {
  enabled: boolean;
  onToggleEnabled: (next: boolean) => void;
  config: TeamworkDraftConfig;
  presets: TeamPreset[];
  setupOpen?: boolean;
  onToggleSetup?: () => void;
  onSelectAuto?: () => void;
  onSelectPreset?: (preset: TeamPreset) => void;
  onEditPreset?: (preset: TeamPreset) => void;
  onDuplicatePreset?: (preset: TeamPreset) => void;
  onEditTeam?: () => void;
  onCreateNewTeam?: () => void;
}) {
  function Harness(p: typeof props) {
    const [menuOpen, setMenuOpen] = useState(false);
    const hasMenu = Boolean(p.onSelectPreset || p.onEditTeam || p.onCreateNewTeam);
    return (
      <div>
        {p.enabled && (
          <TeamworkActiveChip
            config={p.config}
            presets={p.presets}
            setupOpen={p.setupOpen}
            menuOpen={hasMenu ? menuOpen : undefined}
            onConfigure={() => {
              if (hasMenu) {
                setMenuOpen((prev) => !prev);
              } else {
                p.onToggleSetup?.();
              }
            }}
            onDisable={() => {
              setMenuOpen(false);
              p.onToggleEnabled(false);
            }}
          />
        )}
        <TeamworkComposerControl
          {...p}
          menuOpen={hasMenu ? menuOpen : undefined}
          onMenuOpenChange={hasMenu ? setMenuOpen : undefined}
        />
      </div>
    );
  }
  const rendered = render(<Harness {...props} />);
  return {
    ...rendered,
    rerenderWith: (next: typeof props) => rendered.rerender(<Harness {...next} />),
  };
}

describe("TeamworkComposerControl", () => {
  it("renders compact icon-only Teamwork button with violet active dot and floating chip", () => {
    const onToggleEnabled = vi.fn();
    const onToggleSetup = vi.fn();

    const baseProps = {
      enabled: false,
      onToggleEnabled,
      config: {
        presetId: null,
        roles: buildDefaultTeamRoles("a1"),
        maxParallelWorkers: 3,
        maxRetries: 2,
        autoRunPlan: false,
        autoApproveWorkers: false,
      },
      presets: [] as TeamPreset[],
      setupOpen: false,
      onToggleSetup,
    };

    const { rerenderWith } = renderControlWithChip(baseProps);

    const toggle = screen.getByRole("switch", {
      name: /enable agent teamwork/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveAttribute("data-active", "false");
    expect(toggle).toHaveTextContent("");
    expect(screen.queryByTestId("teamwork-active-dot")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("composer-teamwork-active-chip"),
    ).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(onToggleEnabled).toHaveBeenCalledWith(true);

    rerenderWith({
      ...baseProps,
      enabled: true,
      setupOpen: true,
    });

    const activeToggle = screen.getByRole("switch", {
      name: /enable agent teamwork/i,
    });
    expect(activeToggle).toHaveAttribute("aria-checked", "true");
    expect(activeToggle).toHaveAttribute("data-active", "true");
    expect(activeToggle).toHaveTextContent("");
    expect(screen.getByTestId("teamwork-active-dot")).toBeInTheDocument();

    const chip = screen.getByTestId("composer-teamwork-active-chip");
    expect(chip).toHaveTextContent("Teamwork · 4 roles");

    const btn = screen.getByRole("button", { name: /configure team setup/i });
    expect(btn).toHaveTextContent("Teamwork · 4 roles");
    fireEvent.click(btn);
    expect(onToggleSetup).toHaveBeenCalled();

    // Clicking × on the floating chip disables Teamwork independently
    fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
    expect(onToggleEnabled).toHaveBeenCalledWith(false);
  });

  it("counts only enabled roles in the floating chip and shows preset names with truncation", () => {
    const roles = buildDefaultTeamRoles("a1");
    const baseConfig = {
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: false,
      autoApproveWorkers: false,
    };
    const presets: TeamPreset[] = [
      {
        id: "p1",
        name: "Extremely Long Preset Name That Should Truncate",
        description: "",
        roles_json: "[]",
        max_parallel_workers: 3,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: false,
        is_default: false,
        created_at: "",
        updated_at: "",
      },
    ];
    const { rerenderWith } = renderControlWithChip({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: { presetId: "p1", roles, ...baseConfig },
      presets,
      setupOpen: false,
      onToggleSetup: vi.fn(),
    });

    const trigger = screen.getByRole("button", {
      name: /configure team setup/i,
    });
    expect(trigger).toHaveTextContent(
      "Teamwork · Extremely Long Preset Name That Should Truncate",
    );
    expect(trigger.querySelector("span.truncate")).toHaveClass("min-w-0");

    // Without a preset, the chip counts only enabled (non-skipped) roles
    rerenderWith({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: {
        presetId: null,
        roles: roles.map((r, i) => (i === 3 ? { ...r, enabled: false } : r)),
        ...baseConfig,
      },
      presets: [],
      setupOpen: false,
      onToggleSetup: vi.fn(),
    });
    expect(trigger).toHaveTextContent("Teamwork · 3 roles");
  });

  it("hides the tooltip immediately when clicking the teamwork toggle", () => {
    const onToggleEnabled = vi.fn();
    render(
      <TeamworkComposerControl
        enabled={false}
        onToggleEnabled={onToggleEnabled}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        presets={[]}
        setupOpen={false}
        onToggleSetup={vi.fn()}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: /enable agent teamwork/i,
    });
    fireEvent.mouseEnter(toggle);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onToggleEnabled).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("renders a single custom tooltip on the legacy teamwork switch without a duplicate native title", () => {
    vi.useFakeTimers();
    try {
      render(
        <>
          <AppTooltipLayer />
          <TeamworkComposerControl
            enabled={false}
            onToggleEnabled={vi.fn()}
            config={{
              presetId: null,
              roles: buildDefaultTeamRoles("a1"),
              maxParallelWorkers: 3,
              maxRetries: 10,
              autoRunPlan: false,
              autoApproveWorkers: true,
            }}
            presets={[]}
            setupOpen={false}
            onToggleSetup={vi.fn()}
          />
        </>,
      );

      const trigger = screen.getByTestId("teamwork-composer-trigger");
      expect(trigger).not.toHaveAttribute("title");
      expect(trigger).toHaveAttribute("aria-label", "Enable agent teamwork");

      fireEvent.mouseEnter(trigger);
      fireEvent.mouseOver(trigger);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent(
        "Coordinate work and progress across agents with a shared task board for better results on complex tasks, with correspondingly higher token costs.",
      );

      fireEvent.click(trigger);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a single custom tooltip on the unified workflow picker trigger without a duplicate native title", () => {
    vi.useFakeTimers();
    try {
      const onSelectWorkflow = vi.fn();
      render(
        <>
          <AppTooltipLayer />
          <TeamworkComposerControl
            enabled={false}
            onToggleEnabled={vi.fn()}
            config={{
              presetId: null,
              roles: buildDefaultTeamRoles("a1"),
              maxParallelWorkers: 3,
              maxRetries: 10,
              autoRunPlan: false,
              autoApproveWorkers: true,
            }}
            presets={[]}
            workflows={SAMPLE_WORKFLOWS}
            selectedWorkflow={null}
            onSelectWorkflow={onSelectWorkflow}
            isMobile={false}
          />
        </>,
      );

      const trigger = screen.getByTestId("teamwork-composer-trigger");
      expect(trigger).not.toHaveAttribute("title");
      expect(trigger).toHaveAttribute("aria-label", "Orchestration and workflows");

      fireEvent.mouseEnter(trigger);
      fireEvent.mouseOver(trigger);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent(
        "Launch a deterministic workflow, toggle Auto Team, or pick a saved Team Preset.",
      );

      fireEvent.click(trigger);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(screen.getByTestId("orchestration-popover")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens preset dropdown menu to select saved teams, edit team, or create new team", () => {
    const onSelectPreset = vi.fn();
    const onEditTeam = vi.fn();
    const onCreateNewTeam = vi.fn();
    const preset = {
      id: "p1",
      name: "UX Polish Squad",
      description: "",
      roles_json: JSON.stringify(buildDefaultTeamRoles("a1")),
      max_parallel_workers: 3,
      max_retries: 10,
      auto_run_plan: false,
      auto_approve_workers: true,
      is_default: false,
      created_at: "",
      updated_at: "",
    };

    renderControlWithChip({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: {
        presetId: null,
        roles: buildDefaultTeamRoles("a1"),
        maxParallelWorkers: 3,
        maxRetries: 10,
        autoRunPlan: false,
        autoApproveWorkers: true,
      },
      presets: [preset],
      onSelectPreset,
      onEditTeam,
      onCreateNewTeam,
    });

    const dropdownBtn = screen.getByRole("button", {
      name: /configure team setup/i,
    });
    fireEvent.click(dropdownBtn);
    expect(
      screen.getByRole("menu", { name: "Team preset menu" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: /UX Polish Squad/i }));
    expect(onSelectPreset).toHaveBeenCalledWith(preset);

    fireEvent.click(dropdownBtn);
    fireEvent.click(
      screen.getByRole("menuitem", { name: /edit team & guardrails/i }),
    );
    expect(onEditTeam).toHaveBeenCalled();

    fireEvent.click(dropdownBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /create new team/i }));
    expect(onCreateNewTeam).toHaveBeenCalled();
  });

  it("displays Auto in the pill when autoRoles is enabled and allows selecting Auto from the menu", () => {
    const onSelectAuto = vi.fn();
    const onSelectPreset = vi.fn();
    renderControlWithChip({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: {
        presetId: null,
        roles: buildDefaultTeamRoles("a1"),
        maxParallelWorkers: 3,
        maxRetries: 10,
        autoRunPlan: false,
        autoApproveWorkers: true,
        autoRoles: true,
      },
      presets: [],
      onSelectAuto,
      onSelectPreset,
    });

    const trigger = screen.getByRole("button", {
      name: /configure team setup/i,
    });
    expect(trigger).toHaveTextContent("Teamwork · Auto");

    fireEvent.click(trigger);
    const autoItem = screen.getByRole("menuitem", {
      name: /auto.*generate roles for prompt/i,
    });
    fireEvent.click(autoItem);
    expect(onSelectAuto).toHaveBeenCalledTimes(1);
  });

  it("renders Create New Team and per-preset edit buttons in the picker menu", () => {
    const onSelectPreset = vi.fn();
    const onEditPreset = vi.fn();
    const onCreateNewTeam = vi.fn();

    const preset = {
      id: "p-custom",
      name: "Security Audit",
      description: "Audit auth and deps",
      roles_json: JSON.stringify(buildDefaultTeamRoles("a1")),
      max_parallel_workers: 3,
      max_retries: 4,
      auto_run_plan: false,
      auto_approve_workers: true,
      is_default: false,
      created_at: "",
      updated_at: "",
    };

    renderControlWithChip({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: {
        presetId: null,
        roles: buildDefaultTeamRoles("a1"),
        maxParallelWorkers: 3,
        maxRetries: 10,
        autoRunPlan: false,
        autoApproveWorkers: true,
        autoRoles: true,
      },
      presets: [preset],
      onSelectPreset,
      onEditPreset,
      onCreateNewTeam,
    });

    fireEvent.click(screen.getByRole("button", { name: /configure team setup/i }));
    expect(screen.getByRole("menu", { name: /team preset menu/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /edit security audit/i }));
    expect(onEditPreset).toHaveBeenCalledWith(preset);
    expect(onSelectPreset).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /configure team setup/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /create new team/i }));
    expect(onCreateNewTeam).toHaveBeenCalledTimes(1);
  });

  it("shows Duplicate button for built-in presets and Edit button for custom presets", () => {
    const onEditPreset = vi.fn();
    const onDuplicatePreset = vi.fn();
    const builtInPreset = {
      id: "builtin:standard",
      name: "Standard Squad",
      description: "Default built-in",
      roles_json: JSON.stringify(buildDefaultTeamRoles("a1")),
      max_parallel_workers: 3,
      max_retries: 10,
      auto_run_plan: false,
      auto_approve_workers: true,
      is_default: true,
      created_at: "",
      updated_at: "",
    };

    renderControlWithChip({
      enabled: true,
      onToggleEnabled: vi.fn(),
      config: {
        presetId: null,
        roles: buildDefaultTeamRoles("a1"),
        maxParallelWorkers: 3,
        maxRetries: 10,
        autoRunPlan: false,
        autoApproveWorkers: true,
        autoRoles: true,
      },
      presets: [builtInPreset],
      onSelectAuto: vi.fn(),
      onSelectPreset: vi.fn(),
      onEditPreset,
      onDuplicatePreset,
      onCreateNewTeam: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: /configure team setup/i }));
    fireEvent.click(
      screen.getByRole("button", { name: /duplicate standard squad/i }),
    );
    expect(onDuplicatePreset).toHaveBeenCalledWith(builtInPreset);
    expect(onEditPreset).not.toHaveBeenCalled();
  });

  describe("Unified Orchestration Picker & Workflows", () => {
    const baseConfig: TeamworkDraftConfig = {
      presetId: null,
      roles: buildDefaultTeamRoles("a1"),
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: false,
      autoApproveWorkers: true,
      autoRoles: true,
    };

    const samplePresets: TeamPreset[] = [
      {
        id: "builtin:fullstack",
        name: "FullStack Eng",
        description: "Architect, frontend, backend, reviewer",
        roles_json: JSON.stringify(buildDefaultTeamRoles("a1")),
        max_parallel_workers: 3,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: true,
        is_default: true,
        created_at: "",
        updated_at: "",
      },
      {
        id: "custom:security",
        name: "Security Audit Squad",
        description: "Threat analyst and patch engineer",
        roles_json: JSON.stringify(buildDefaultTeamRoles("a1").slice(0, 2)),
        max_parallel_workers: 2,
        max_retries: 2,
        auto_run_plan: false,
        auto_approve_workers: true,
        is_default: false,
        created_at: "",
        updated_at: "",
      },
    ];

    it("opens unified 3-tab popover without forcing Auto Team on when workflows are available", () => {
      const onToggleEnabled = vi.fn();
      const onSelectWorkflow = vi.fn();

      render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={onToggleEnabled}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={null}
          onSelectWorkflow={onSelectWorkflow}
          isMobile={false}
        />,
      );

      const trigger = screen.getByTestId("teamwork-composer-trigger");
      expect(trigger).toHaveAttribute("data-active", "false");
      expect(trigger).toHaveAttribute("data-orchestration-mode", "none");
      expect(trigger).toHaveTextContent("");

      fireEvent.click(trigger);
      expect(onToggleEnabled).not.toHaveBeenCalled();

      const popover = screen.getByTestId("orchestration-popover");
      expect(popover).toBeInTheDocument();
      expect(screen.getByTestId("orchestration-wf-shortcut")).toHaveTextContent(
        "/wf",
      );

      // 3 segmented tabs share one semantic active/inactive treatment
      const workflowsTab = screen.getByTestId("orchestration-tab-workflows");
      const autoTab = screen.getByTestId("orchestration-tab-auto");
      const presetsTab = screen.getByTestId("orchestration-tab-presets");
      expect(workflowsTab).toHaveAttribute("aria-selected", "true");
      expect(workflowsTab).toHaveClass("bg-primary/12", "text-primary");
      expect(workflowsTab).toHaveTextContent("Workflows");
      expect(autoTab).toHaveAttribute("aria-selected", "false");
      expect(autoTab).toHaveClass("text-muted-foreground");
      expect(autoTab).toHaveTextContent("Auto Team");
      expect(presetsTab).toHaveAttribute("aria-selected", "false");
      expect(presetsTab).toHaveClass("text-muted-foreground");
      expect(presetsTab).toHaveTextContent("Team Presets");

      // Grouped source sections, .helix/workflows/ path, source badges, pipeline summaries, and invalid badge
      expect(screen.getByText(".helix/workflows/")).toBeInTheDocument();
      expect(screen.getByTestId("workflow-source-badge-repo")).toHaveTextContent(
        "Repo",
      );
      expect(
        screen.getByTestId("workflow-source-badge-workspace"),
      ).toHaveTextContent("Workspace");
      expect(
        screen.getByTestId("workflow-source-badge-builtin"),
      ).toHaveTextContent("Blueprint");
      expect(
        screen.getByTestId("workflow-description-feature-ship"),
      ).toHaveTextContent("Spec, gate, parallel implementation, check, loop, and PR.");
      expect(screen.getByTestId("workflow-meta-feature-ship")).toHaveTextContent(
        "8 steps · 1 approval",
      );
      expect(
        screen.getByTestId("workflow-option-feature-ship"),
      ).not.toHaveAttribute("title");
      expect(screen.getByText("Invalid")).toBeInTheDocument();

      // Selecting a workflow calls onSelectWorkflow and closes popover
      fireEvent.click(screen.getByTestId("workflow-option-feature-ship"));
      expect(onSelectWorkflow).toHaveBeenCalledWith(SAMPLE_WORKFLOWS[0]);
      expect(
        screen.queryByTestId("orchestration-popover"),
      ).not.toBeInTheDocument();
    });

    it("shows emerald active dot on trigger and check circle on selected workflow", () => {
      render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={vi.fn()}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={SAMPLE_WORKFLOWS[0]}
          onSelectWorkflow={vi.fn()}
          isMobile={false}
        />,
      );

      const trigger = screen.getByTestId("teamwork-composer-trigger");
      expect(trigger).toHaveAttribute("data-active", "true");
      expect(trigger).toHaveAttribute("data-orchestration-mode", "workflow");
      expect(screen.getByTestId("workflow-active-dot")).toBeInTheDocument();
      expect(
        screen.queryByTestId("teamwork-active-dot"),
      ).not.toBeInTheDocument();

      fireEvent.click(trigger);
      const selectedRow = screen.getByTestId("workflow-option-feature-ship");
      expect(selectedRow).toHaveAttribute("data-selected", "true");
      expect(
        within(selectedRow).getByTestId("workflow-selected-check"),
      ).toBeInTheDocument();
    });

    it("filters workflows via search input and handles empty search results", () => {
      const onBrowseWorkflowLibrary = vi.fn();
      const onCreateNewWorkflow = vi.fn();
      render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={vi.fn()}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={null}
          onSelectWorkflow={vi.fn()}
          onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
          onCreateNewWorkflow={onCreateNewWorkflow}
          isMobile={false}
        />,
      );

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      const searchInput = screen.getByTestId("orchestration-workflow-search");

      fireEvent.change(searchInput, { target: { value: "release" } });
      expect(
        screen.getByTestId("workflow-option-release-cut"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("workflow-option-feature-ship"),
      ).not.toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: "nonexistent-xyz" } });
      expect(
        screen.getByTestId("orchestration-workflows-empty"),
      ).toHaveTextContent('No workflows match "nonexistent-xyz".');
      expect(
        screen.getByTestId("orchestration-empty-clear-search"),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("orchestration-empty-clear-search"));
      expect(searchInput).toHaveValue("");
      expect(
        screen.getByTestId("workflow-option-feature-ship"),
      ).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: "nonexistent-xyz" } });
      fireEvent.click(
        screen.getByTestId("orchestration-empty-browse-library"),
      );
      expect(onBrowseWorkflowLibrary).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByTestId("orchestration-popover"),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.change(screen.getByTestId("orchestration-workflow-search"), {
        target: { value: "nonexistent-xyz" },
      });
      fireEvent.click(screen.getByTestId("orchestration-empty-new-workflow"));
      expect(onCreateNewWorkflow).toHaveBeenCalledTimes(1);
    });

    it("explains the Auto Team switch, shows full preset descriptions, and adds Default/Select cues", () => {
      render(
        <TeamworkComposerControl
          enabled={true}
          onToggleEnabled={vi.fn()}
          config={{
            ...baseConfig,
            presetId: null,
            autoRoles: true,
          }}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={null}
          onSelectWorkflow={vi.fn()}
          isMobile={false}
        />,
      );

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-tab-workflows"));
      expect(
        screen.getByTestId("orchestration-workflow-auto-note"),
      ).toHaveTextContent(
        "Auto Team is on. Choosing a workflow switches from Auto Team to this workflow.",
      );

      fireEvent.click(screen.getByTestId("orchestration-tab-presets"));
      expect(
        screen.getByTestId("team-preset-default-badge-builtin:fullstack"),
      ).toHaveTextContent("Default");
      const presetMenu = screen.getByRole("menu", {
        name: /custom teams|saved|team preset/i,
      });
      expect(within(presetMenu).getAllByText("Select")).toHaveLength(2);
      const descriptions = within(presetMenu)
        .getAllByText(/Architect, frontend, backend, reviewer|Threat analyst and patch engineer/)
        .map((node) => node.className);
      expect(descriptions.every((cls) => cls.includes("line-clamp-2"))).toBe(
        true,
      );
    });

    it("switches cleanly between Auto Team and Team Presets tabs and triggers callbacks", () => {
      const onToggleEnabled = vi.fn();
      const onSelectAuto = vi.fn();
      const onSelectPreset = vi.fn();
      const onClearWorkflow = vi.fn();
      const onEditPreset = vi.fn();
      const onDuplicatePreset = vi.fn();
      const onEditTeam = vi.fn();
      const onCreateNewTeam = vi.fn();

      render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={onToggleEnabled}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={SAMPLE_WORKFLOWS[0]}
          onSelectWorkflow={vi.fn()}
          onClearWorkflow={onClearWorkflow}
          onSelectAuto={onSelectAuto}
          onSelectPreset={onSelectPreset}
          onEditPreset={onEditPreset}
          onDuplicatePreset={onDuplicatePreset}
          onEditTeam={onEditTeam}
          onCreateNewTeam={onCreateNewTeam}
          isMobile={false}
        />,
      );

      // Open popover -> switch to Auto Team tab
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-tab-auto"));
      expect(screen.getByTestId("orchestration-tab-auto")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByTestId("orchestration-tab-auto")).toHaveClass(
        "bg-primary/12",
        "text-primary",
      );
      expect(screen.getByTestId("orchestration-tab-workflows")).toHaveClass(
        "text-muted-foreground",
      );
      expect(
        screen.getByText(/auto team \(dynamic planner\)/i),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("orchestration-auto-action"));
      expect(onClearWorkflow).toHaveBeenCalledTimes(1);
      expect(onToggleEnabled).toHaveBeenCalledWith(true);
      expect(onSelectAuto).toHaveBeenCalledTimes(1);

      // Reopen popover -> switch to Team Presets tab
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-tab-presets"));
      expect(screen.getByTestId("orchestration-tab-presets")).toHaveAttribute(
        "aria-selected",
        "true",
      );

      // Duplicate built-in preset
      fireEvent.click(
        screen.getByRole("button", { name: /duplicate fullstack eng/i }),
      );
      expect(onDuplicatePreset).toHaveBeenCalledWith(samplePresets[0]);

      // Edit custom preset
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-tab-presets"));
      fireEvent.click(
        screen.getByRole("button", { name: /edit security audit squad/i }),
      );
      expect(onEditPreset).toHaveBeenCalledWith(samplePresets[1]);

      // Select preset clears workflow, enables teamwork, and selects preset
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-tab-presets"));
      fireEvent.click(
        screen.getByRole("menuitem", { name: /security audit squad/i }),
      );
      expect(onClearWorkflow).toHaveBeenCalledTimes(2);
      expect(onToggleEnabled).toHaveBeenCalledWith(true);
      expect(onSelectPreset).toHaveBeenCalledWith(samplePresets[1]);
    });

    it("supports footer Auto Team toggle, Browse Library, + New, and Escape dismiss", () => {
      const onToggleEnabled = vi.fn();
      const onSelectAuto = vi.fn();
      const onClearWorkflow = vi.fn();
      const onBrowseWorkflowLibrary = vi.fn();
      const onCreateNewWorkflow = vi.fn();

      const { rerender } = render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={onToggleEnabled}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={SAMPLE_WORKFLOWS[0]}
          onSelectWorkflow={vi.fn()}
          onClearWorkflow={onClearWorkflow}
          onSelectAuto={onSelectAuto}
          onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
          onCreateNewWorkflow={onCreateNewWorkflow}
          isMobile={false}
        />,
      );

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      const footerSwitch = screen.getByTestId(
        "orchestration-footer-auto-toggle",
      );
      expect(footerSwitch).toHaveAttribute("aria-checked", "false");
      expect(footerSwitch).toHaveTextContent("Auto Team");
      expect(footerSwitch).toHaveAttribute("aria-label", "Toggle Auto Team");
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle-track"),
      ).toHaveClass("bg-muted");
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle-track"),
      ).not.toHaveClass("bg-primary");
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle-thumb"),
      ).toHaveClass("translate-x-0.5");

      const browseButton = screen.getByTestId("orchestration-browse-library");
      expect(browseButton).toHaveTextContent("Browse Library");
      expect(browseButton).toHaveClass("text-primary");
      const newWorkflowButton = screen.getByTestId(
        "orchestration-new-workflow",
      );
      expect(newWorkflowButton).toHaveTextContent("+ New");
      expect(newWorkflowButton).toHaveClass("text-primary");

      fireEvent.click(footerSwitch);
      expect(onClearWorkflow).toHaveBeenCalledTimes(1);
      expect(onToggleEnabled).toHaveBeenCalledWith(true);
      expect(onSelectAuto).toHaveBeenCalledTimes(1);

      // When Auto Team is active, clicking the footer toggle turns it off
      rerender(
        <TeamworkComposerControl
          enabled={true}
          onToggleEnabled={onToggleEnabled}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={null}
          onSelectWorkflow={vi.fn()}
          onClearWorkflow={onClearWorkflow}
          onSelectAuto={onSelectAuto}
          onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
          onCreateNewWorkflow={onCreateNewWorkflow}
          isMobile={false}
        />,
      );
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle"),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle-track"),
      ).toHaveClass("bg-primary");
      expect(
        screen.getByTestId("orchestration-footer-auto-toggle-thumb"),
      ).toHaveClass("translate-x-4");
      fireEvent.click(screen.getByTestId("orchestration-footer-auto-toggle"));
      expect(onToggleEnabled).toHaveBeenCalledWith(false);

      // Browse Library & + New footer actions
      fireEvent.click(screen.getByTestId("orchestration-browse-library"));
      expect(onBrowseWorkflowLibrary).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByTestId("orchestration-popover"),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-new-workflow"));
      expect(onCreateNewWorkflow).toHaveBeenCalledTimes(1);

      // Escape dismisses open popover
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      expect(screen.getByTestId("orchestration-popover")).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(
        screen.queryByTestId("orchestration-popover"),
      ).not.toBeInTheDocument();
    });

    it("renders portaled mobile bottom sheet at z-[60] when isMobile is true", () => {
      const onSelectWorkflow = vi.fn();

      const { container } = render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={vi.fn()}
          config={baseConfig}
          presets={samplePresets}
          workflows={SAMPLE_WORKFLOWS}
          selectedWorkflow={SAMPLE_WORKFLOWS[0]}
          onSelectWorkflow={onSelectWorkflow}
          isMobile={true}
        />,
      );

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));

      const backdrop = screen.getByTestId("orchestration-mobile-backdrop");
      const sheet = screen.getByTestId("orchestration-mobile-sheet");
      expect(backdrop).toHaveClass("z-[60]");
      expect(container.contains(sheet)).toBe(false);
      expect(document.body.contains(sheet)).toBe(true);
      expect(within(sheet).getByText("Pick Workflow")).toBeInTheDocument();
      // Compact Auto tab label on mobile
      expect(within(sheet).getByTestId("orchestration-tab-auto")).toHaveTextContent(
        "Auto",
      );

      // Clicking close button dismisses mobile sheet
      fireEvent.click(screen.getByTestId("orchestration-mobile-close"));
      expect(
        screen.queryByTestId("orchestration-mobile-sheet"),
      ).not.toBeInTheDocument();

      // Reopen and click backdrop to dismiss
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(screen.getByTestId("orchestration-mobile-backdrop"));
      expect(
        screen.queryByTestId("orchestration-mobile-sheet"),
      ).not.toBeInTheDocument();
    });

    it("anchors the desktop popover above the enclosing composer form so chips and inputs stay unobstructed", () => {
      render(
        <form data-testid="composer-form">
          <TeamworkComposerControl
            enabled={false}
            onToggleEnabled={vi.fn()}
            config={baseConfig}
            presets={samplePresets}
            workflows={SAMPLE_WORKFLOWS}
            selectedWorkflow={SAMPLE_WORKFLOWS[0]}
            onSelectWorkflow={vi.fn()}
            isMobile={false}
          />
        </form>,
      );

      const form = screen.getByTestId("composer-form");
      const trigger = screen.getByTestId("teamwork-composer-trigger");
      const triggerContainer = trigger.parentElement as HTMLElement;

      vi.spyOn(form, "getBoundingClientRect").mockReturnValue({
        top: 560,
        bottom: 746,
        left: 366,
        right: 1206,
        width: 840,
        height: 186,
        x: 366,
        y: 560,
        toJSON: () => ({}),
      });
      vi.spyOn(triggerContainer, "getBoundingClientRect").mockReturnValue({
        top: 706,
        bottom: 734,
        left: 443,
        right: 471,
        width: 28,
        height: 28,
        x: 443,
        y: 706,
        toJSON: () => ({}),
      });

      fireEvent.click(trigger);

      const popover = screen.getByTestId("orchestration-popover");
      // containerRect.top (706) - formRect.top (560) = 146px + 8px gap = 154px above container
      expect(popover.style.bottom).toBe("calc(100% + 154px)");
      // formRect.left (366) - containerRect.left (443) = -77px (aligned to composer left edge)
      expect(popover.style.left).toBe("-77px");
      expect(popover.style.maxHeight).toBe("544px");
    });

    it("renders repo project attribution badges, matches project names in search, and selects cross-project cards", () => {
      const projects: Project[] = [
        {
          id: "proj-helix",
          name: "Helix",
          description: "",
          instructions: "",
          working_dir: "C:/dev/helix-acp",
          default_agent_connection_id: null,
          default_config_options: "{}",
          permission_policy: "ask",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "proj-skyward",
          name: "Skyward Salvage",
          description: "",
          instructions: "",
          working_dir: "C:/dev/skyward-salvage",
          default_agent_connection_id: null,
          default_config_options: "{}",
          permission_policy: "ask",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ];
      const sharedA: WorkflowSummary = {
        ...SAMPLE_WORKFLOWS[0],
        workflowId: "repo:proj-helix:shared",
        slug: "shared",
        name: "Shared Pipeline",
        projectId: "proj-helix",
      };
      const sharedB: WorkflowSummary = {
        ...SAMPLE_WORKFLOWS[0],
        workflowId: "repo:proj-skyward:shared",
        slug: "shared",
        name: "Shared Pipeline",
        projectId: "proj-skyward",
      };
      const skywardRelease: WorkflowSummary = {
        ...SAMPLE_WORKFLOWS[0],
        workflowId: "repo:proj-skyward:skyward-release",
        slug: "skyward-release",
        name: "Skyward Release",
        projectId: "proj-skyward",
      };
      const workspace: WorkflowSummary = {
        ...SAMPLE_WORKFLOWS[1],
        projectId: "proj-skyward",
      };
      const builtin = SAMPLE_WORKFLOWS[2];
      const onSelectWorkflow = vi.fn();

      render(
        <TeamworkComposerControl
          enabled={false}
          onToggleEnabled={vi.fn()}
          config={baseConfig}
          presets={samplePresets}
          workflows={[sharedA, sharedB, skywardRelease, workspace, builtin]}
          projects={projects}
          selectedWorkflow={null}
          onSelectWorkflow={onSelectWorkflow}
          isMobile={false}
        />,
      );

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      expect(screen.getByTestId("orchestration-popover")).toBeInTheDocument();

      const sharedCards = screen.getAllByTestId("workflow-option-shared");
      expect(sharedCards).toHaveLength(2);
      const helixCard = sharedCards.find(
        (card) => card.getAttribute("data-workflow-id") === "repo:proj-helix:shared",
      ) as HTMLElement;
      const skywardCard = screen
        .getAllByTestId("workflow-option-shared")
        .find(
          (card) =>
            card.getAttribute("data-workflow-id") === "repo:proj-skyward:shared",
        ) as HTMLElement;
      expect(helixCard).toBeDefined();
      expect(skywardCard).toBeDefined();
      expect(helixCard.getAttribute("data-project-id")).toBe("proj-helix");
      expect(skywardCard.getAttribute("data-project-id")).toBe("proj-skyward");
      expect(within(helixCard).getByTestId("workflow-project-badge")).toHaveTextContent(
        "Helix",
      );
      expect(
        within(skywardCard).getByTestId("workflow-project-badge"),
      ).toHaveTextContent("Skyward Salvage");

      const workspaceCard = screen.getByTestId("workflow-option-release-cut");
      expect(
        within(workspaceCard).getByTestId("workflow-source-badge-workspace"),
      ).toHaveTextContent("Workspace");
      expect(
        within(workspaceCard).queryByTestId("workflow-project-badge"),
      ).not.toBeInTheDocument();

      const builtinCard = screen.getByTestId("workflow-option-bug-repro");
      expect(
        within(builtinCard).getByTestId("workflow-source-badge-builtin"),
      ).toHaveTextContent("Blueprint");
      expect(
        within(builtinCard).queryByTestId("workflow-project-badge"),
      ).not.toBeInTheDocument();

      // Searching by project name matches only Skyward repo workflows.
      fireEvent.change(screen.getByTestId("orchestration-workflow-search"), {
        target: { value: "sky" },
      });
      expect(
        screen
          .getAllByTestId(/^workflow-option-/)
          .map((card) => card.getAttribute("data-workflow-id")),
      ).toEqual([
        "repo:proj-skyward:shared",
        "repo:proj-skyward:skyward-release",
      ]);

      // Duplicate slugs are independently selectable by composite workflowId.
      fireEvent.click(
        document.querySelector('[data-workflow-id="repo:proj-skyward:shared"]') as HTMLElement,
      );
      expect(onSelectWorkflow).toHaveBeenLastCalledWith(sharedB);

      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.change(screen.getByTestId("orchestration-workflow-search"), {
        target: { value: "helix" },
      });
      fireEvent.click(
        document.querySelector('[data-workflow-id="repo:proj-helix:shared"]') as HTMLElement,
      );
      expect(onSelectWorkflow).toHaveBeenLastCalledWith(sharedA);
    });
  });

  describe("WorkflowActiveChip", () => {
    it("renders emerald/indigo chip with stage count and handles edit/clear independently", () => {
      const onConfigure = vi.fn();
      const onClear = vi.fn();
      const onParentClick = vi.fn();

      const { rerender } = render(
        <div onClick={onParentClick}>
          <WorkflowActiveChip
            workflow={SAMPLE_WORKFLOWS[0]}
            menuOpen={false}
            onConfigure={onConfigure}
            onClear={onClear}
          />
        </div>,
      );

      const chip = screen.getByTestId("composer-workflow-active-chip");
      expect(chip).toHaveTextContent("Feature Ship Pipeline · 6 stages");
      expect(chip).toHaveClass("h-6");

      const editBtn = screen.getByTestId("composer-workflow-chip-edit");
      expect(editBtn).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(editBtn);
      expect(onConfigure).toHaveBeenCalledTimes(1);
      expect(onClear).not.toHaveBeenCalled();
      expect(onParentClick).not.toHaveBeenCalled();

      const clearBtn = screen.getByTestId("composer-workflow-clear");
      fireEvent.click(clearBtn);
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(onConfigure).toHaveBeenCalledTimes(1);
      expect(onParentClick).not.toHaveBeenCalled();

      // Compact mobile rendering shows concise stage count
      rerender(
        <WorkflowActiveChip
          workflow={SAMPLE_WORKFLOWS[0]}
          menuOpen={true}
          compact={true}
          onConfigure={onConfigure}
          onClear={onClear}
        />,
      );
      expect(
        screen.getByTestId("composer-workflow-active-chip"),
      ).toHaveTextContent("Feature Ship Pipeline");
      expect(
        screen.getByTestId("composer-workflow-active-chip"),
      ).not.toHaveTextContent("6");
      expect(
        screen.getByTestId("composer-workflow-chip-edit"),
      ).toHaveAttribute("aria-expanded", "true");
    });

    it("disables chip actions when disabled prop is true", () => {
      const onConfigure = vi.fn();
      const onClear = vi.fn();

      render(
        <WorkflowActiveChip
          workflow={SAMPLE_WORKFLOWS[0]}
          disabled={true}
          onConfigure={onConfigure}
          onClear={onClear}
        />,
      );

      expect(screen.getByTestId("composer-workflow-chip-edit")).toBeDisabled();
      expect(screen.getByTestId("composer-workflow-clear")).toBeDisabled();
    });
  });
});
