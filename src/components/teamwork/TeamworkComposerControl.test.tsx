import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import TeamworkComposerControl, {
  buildDefaultTeamRoles,
} from "./TeamworkComposerControl";

describe("TeamworkComposerControl", () => {
  it("renders compact inline Teamwork pill and toggles setup drawer trigger", () => {
    const onToggleEnabled = vi.fn();
    const onToggleSetup = vi.fn();

    const { rerender } = render(
      <TeamworkComposerControl
        enabled={false}
        onToggleEnabled={onToggleEnabled}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        presets={[]}
        setupOpen={false}
        onToggleSetup={onToggleSetup}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: /enable agent teamwork/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveTextContent("");
    fireEvent.click(toggle);
    expect(onToggleEnabled).toHaveBeenCalledWith(true);

    rerender(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={onToggleEnabled}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        presets={[]}
        setupOpen={true}
        onToggleSetup={onToggleSetup}
      />,
    );

    const btn = screen.getByRole("button", { name: /configure team setup/i });
    expect(btn).toHaveTextContent("4 roles");
    fireEvent.click(btn);
    expect(onToggleSetup).toHaveBeenCalled();
  });

  it("counts only enabled roles in the setup trigger and shows preset names with truncation", () => {
    const roles = buildDefaultTeamRoles("a1");
    const baseConfig = {
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: false,
      autoApproveWorkers: false,
    };
    const { rerender } = render(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{ presetId: "p1", roles, ...baseConfig }}
        presets={[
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
        ]}
        setupOpen={false}
        onToggleSetup={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /configure team setup/i,
    });
    expect(trigger).toHaveTextContent(
      "Extremely Long Preset Name That Should Truncate",
    );
    expect(trigger.querySelector("span.truncate")).toHaveClass(
      "max-w-[110px]",
      "whitespace-nowrap",
    );

    // Without a preset, the trigger counts only enabled (non-skipped) roles
    rerender(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{
          presetId: null,
          roles: roles.map((r, i) => (i === 3 ? { ...r, enabled: false } : r)),
          ...baseConfig,
        }}
        presets={[]}
        setupOpen={false}
        onToggleSetup={vi.fn()}
      />,
    );
    expect(trigger).toHaveTextContent("3 roles");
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

    render(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        presets={[preset]}
        onSelectPreset={onSelectPreset}
        onEditTeam={onEditTeam}
        onCreateNewTeam={onCreateNewTeam}
      />,
    );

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
    render(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
          autoRoles: true,
        }}
        presets={[]}
        onSelectAuto={onSelectAuto}
        onSelectPreset={onSelectPreset}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /configure team setup/i,
    });
    expect(trigger).toHaveTextContent("Auto");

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

    render(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
          autoRoles: true,
        }}
        presets={[preset]}
        onSelectPreset={onSelectPreset}
        onEditPreset={onEditPreset}
        onCreateNewTeam={onCreateNewTeam}
      />,
    );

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

    render(
      <TeamworkComposerControl
        enabled={true}
        onToggleEnabled={vi.fn()}
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
          autoRoles: true,
        }}
        presets={[builtInPreset]}
        onSelectAuto={vi.fn()}
        onSelectPreset={vi.fn()}
        onEditPreset={onEditPreset}
        onDuplicatePreset={onDuplicatePreset}
        onCreateNewTeam={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /configure team setup/i }));
    fireEvent.click(
      screen.getByRole("button", { name: /duplicate standard squad/i }),
    );
    expect(onDuplicatePreset).toHaveBeenCalledWith(builtInPreset);
    expect(onEditPreset).not.toHaveBeenCalled();
  });
});
