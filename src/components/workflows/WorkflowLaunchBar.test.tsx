import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import WorkflowLaunchBar, {
  type WorkflowLaunchBarHandle,
} from "./WorkflowLaunchBar";
import type {
  TeamPreset,
  WorkflowBindingPreview,
  WorkflowSummary,
} from "../../types";

const featureShipWorkflow: WorkflowSummary = {
  workflowId: "repo:feature-ship",
  slug: "feature-ship",
  name: "Feature Ship Pipeline",
  description: "Spec -> Gate -> Parallel Impl -> Check -> Review Loop -> PR",
  category: "shipping",
  version: 1,
  mode: "strict",
  sourceKind: "repo",
  format: "yaml",
  isReadOnly: false,
  hasUncommittedChanges: false,
  stageCount: 6,
  stepCount: 8,
  agentCount: 4,
  checkCount: 2,
  gateCount: 1,
  loopCount: 1,
  valid: true,
  inputs: {
    issue: {
      type: "string",
      label: "issue",
      placeholder: "#364 or URL",
      default: "#364",
      required: true,
    },
    branch: {
      type: "enum",
      label: "branch",
      default: "main",
      required: true,
      values: ["main", "release/v0.2", "develop"],
    },
    gate: {
      type: "enum",
      label: "gate",
      default: "Before PR",
      required: false,
      values: ["Before PR", "After Spec", "None"],
    },
    max_passes: {
      type: "number",
      label: "passes",
      default: 3,
      required: false,
    },
    include_ui: {
      type: "boolean",
      label: "UI Changes",
      default: true,
      required: false,
    },
    notes: {
      type: "text",
      label: "Extra Notes",
      placeholder: "Optional notes...",
      required: false,
    },
    goal: {
      type: "text",
      label: "Feature Requirements",
      placeholder: "Describe the feature...",
      required: true,
      primary: true,
    },
  },
};

const primaryOnlyWorkflow: WorkflowSummary = {
  ...featureShipWorkflow,
  workflowId: "repo:simple-prompt",
  slug: "simple-prompt",
  name: "Simple Prompt Workflow",
  inputs: {
    goal: {
      type: "text",
      label: "Goal",
      required: true,
      primary: true,
    },
  },
};

const samplePresets: TeamPreset[] = [
  {
    id: "preset-fullstack",
    name: "Full-Stack Squad",
    description: "End-to-end feature delivery",
    roles_json: "[]",
    max_parallel_workers: 3,
    max_retries: 5,
    auto_run_plan: false,
    auto_approve_workers: true,
    is_default: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "preset-security",
    name: "Security & Audit Team",
    description: "Security-focused review squad",
    roles_json: "[]",
    max_parallel_workers: 2,
    max_retries: 3,
    auto_run_plan: false,
    auto_approve_workers: true,
    is_default: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const originalMatchMedia = window.matchMedia;

function mockSmallViewport(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("639px") ? matches : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("WorkflowLaunchBar", () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it("renders all secondary input types on desktop, omits primary: true input, and uses zero native <select> elements", () => {
    const onChangeValue = vi.fn();
    const { container } = render(
      <WorkflowLaunchBar
        workflow={featureShipWorkflow}
        values={{
          issue: "#364",
          branch: "main",
          gate: "Before PR",
          max_passes: 3,
          include_ui: true,
          notes: "Check dark mode",
        }}
        onChangeValue={onChangeValue}
        isMobile={false}
      />,
    );

    expect(screen.getByTestId("workflow-launch-bar")).toHaveAttribute(
      "data-mobile",
      "false",
    );

    // Primary text input (goal) MUST be omitted from the launch bar itself
    expect(
      screen.queryByTestId("workflow-param-input-goal"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Feature Requirements/i),
    ).not.toBeInTheDocument();

    // Zero native <select> elements
    expect(container.querySelectorAll("select")).toHaveLength(0);

    // Required fields and the first optional field stay visible; the rest live in More options.
    expect(screen.getByTestId("workflow-param-input-issue")).toHaveValue(
      "#364",
    );
    expect(screen.getByTestId("workflow-param-select-branch")).toHaveTextContent(
      "main",
    );
    expect(screen.getByTestId("workflow-param-select-gate")).toHaveTextContent(
      "Before PR",
    );
    expect(
      screen.queryByTestId("workflow-param-input-notes"),
    ).not.toBeInTheDocument();
    const moreBtn = screen.getByTestId("workflow-more-options-btn");
    expect(moreBtn).toHaveTextContent("More options (+3)");
    fireEvent.click(moreBtn);
    expect(
      document.querySelector('[data-workflow-more-popover="true"]'),
    ).toBeInTheDocument();

    // String input
    const issueInput = screen.getByTestId("workflow-param-input-issue");
    fireEvent.change(issueInput, { target: { value: "#412" } });
    expect(onChangeValue).toHaveBeenCalledWith("issue", "#412");

    // Non-primary text input lives in the overflow popover
    const notesInput = screen.getByTestId("workflow-param-input-notes");
    expect(notesInput).toHaveValue("Check dark mode");
    fireEvent.change(notesInput, { target: { value: "Verify mobile 375px" } });
    expect(onChangeValue).toHaveBeenCalledWith("notes", "Verify mobile 375px");

    // Number input converts valid numeric string to JS number and empty to ""
    const passesInput = screen.getByTestId("workflow-param-input-max_passes");
    expect(passesInput).toHaveValue(3);
    fireEvent.change(passesInput, { target: { value: "5" } });
    expect(onChangeValue).toHaveBeenCalledWith("max_passes", 5);
    fireEvent.change(passesInput, { target: { value: "" } });
    expect(onChangeValue).toHaveBeenCalledWith("max_passes", "");

    // Enum input uses SearchableConfigSelect (button with aria-haspopup="listbox")
    const branchTrigger = screen.getByTestId("workflow-param-select-branch");
    expect(branchTrigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(branchTrigger).toHaveTextContent("main");
    fireEvent.click(branchTrigger);

    const branchListbox = screen.getByRole("listbox", {
      name: /branch options/i,
    });
    fireEvent.click(
      within(branchListbox).getByRole("option", { name: "release/v0.2" }),
    );
    expect(onChangeValue).toHaveBeenCalledWith("branch", "release/v0.2");

    // Gate enum shows warm warning-token styling when active
    const gateTrigger = screen.getByTestId("workflow-param-select-gate");
    expect(gateTrigger).toHaveTextContent("Before PR");
    expect(gateTrigger.className).toContain("text-warning");

    // Boolean toggle shows explicit On/Off state and a switch pill
    const uiToggle = screen.getByTestId("workflow-param-toggle-include_ui");
    expect(uiToggle).toHaveAttribute("aria-pressed", "true");
    expect(uiToggle).toHaveTextContent("UI Changes");
    expect(uiToggle).toHaveTextContent("On");
    expect(screen.getByTestId("workflow-param-switch-include_ui")).toBeInTheDocument();
    fireEvent.click(uiToggle);
    expect(onChangeValue).toHaveBeenCalledWith("include_ui", false);
  });

  it("renders null (0px overhead) when workflow has 0 secondary inputs and no preset override", () => {
    const { container } = render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        isMobile={false}
      />,
    );

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("workflow-launch-bar")).not.toBeInTheDocument();
  });

  it("highlights missing required fields with amber ring and focuses the first missing field via focusFirstMissing()", () => {
    const ref = createRef<WorkflowLaunchBarHandle>();

    const { rerender } = render(
      <WorkflowLaunchBar
        ref={ref}
        workflow={featureShipWorkflow}
        values={{
          issue: "",
          branch: "",
          gate: "Before PR",
          include_ui: true,
        }}
        onChangeValue={vi.fn()}
        missingKeys={["issue", "branch"]}
        showValidationErrors={true}
        isMobile={false}
      />,
    );

    const issuePill = screen.getByTestId("workflow-param-pill-issue");
    expect(issuePill).toHaveAttribute("data-missing", "true");
    expect(issuePill.className).toContain("ring-warning/70");
    expect(issuePill.className).toContain("border-warning/60");

    const issueInput = screen.getByTestId("workflow-param-input-issue");
    expect(issueInput).toHaveAttribute("aria-invalid", "true");

    // First missing field is `issue` (string input)
    let focused = false;
    act(() => {
      focused = ref.current?.focusFirstMissing() ?? false;
    });
    expect(focused).toBe(true);
    expect(document.activeElement).toBe(issueInput);

    // Once `issue` is filled, next missing field is `branch` (enum SearchableConfigSelect trigger)
    rerender(
      <WorkflowLaunchBar
        ref={ref}
        workflow={featureShipWorkflow}
        values={{
          issue: "#370",
          branch: "",
          gate: "Before PR",
          include_ui: true,
        }}
        onChangeValue={vi.fn()}
        missingKeys={["branch"]}
        showValidationErrors={true}
        isMobile={false}
      />,
    );

    const branchTrigger = screen.getByTestId("workflow-param-select-branch");
    act(() => {
      focused = ref.current?.focusFirstMissing() ?? false;
    });
    expect(focused).toBe(true);
    expect(document.activeElement).toBe(branchTrigger);

    // When all required fields are satisfied, focusFirstMissing() returns false
    rerender(
      <WorkflowLaunchBar
        ref={ref}
        workflow={featureShipWorkflow}
        values={{
          issue: "#370",
          branch: "main",
          gate: "Before PR",
          include_ui: true,
        }}
        onChangeValue={vi.fn()}
        missingKeys={[]}
        showValidationErrors={false}
        isMobile={false}
      />,
    );

    act(() => {
      focused = ref.current?.focusFirstMissing() ?? false;
    });
    expect(focused).toBe(false);
  });

  it("supports per-run Team Preset override using SearchableConfigSelect (never native <select>)", () => {
    const onChangePresetOverride = vi.fn();

    const { container, rerender } = render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        presets={samplePresets}
        presetOverrideId={null}
        onChangePresetOverride={onChangePresetOverride}
        isMobile={false}
      />,
    );

    expect(container.querySelectorAll("select")).toHaveLength(0);

    const presetTrigger = screen.getByTestId("workflow-param-preset-override");
    expect(presetTrigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(presetTrigger).toHaveTextContent("Workflow default");

    fireEvent.click(presetTrigger);
    const listbox = screen.getByRole("listbox", { name: /team options/i });
    fireEvent.click(
      within(listbox).getByRole("option", { name: /Security & Audit Team/i }),
    );
    expect(onChangePresetOverride).toHaveBeenCalledWith("preset-security");

    // Re-render with override selected, then switch back to Workflow default
    rerender(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        presets={samplePresets}
        presetOverrideId="preset-security"
        onChangePresetOverride={onChangePresetOverride}
        isMobile={false}
      />,
    );

    const updatedTrigger = screen.getByTestId("workflow-param-preset-override");
    expect(updatedTrigger).toHaveTextContent("Security & Audit Team");

    fireEvent.click(updatedTrigger);
    const reopenedListbox = screen.getByRole("listbox", {
      name: /team options/i,
    });
    fireEvent.click(
      within(reopenedListbox).getByRole("option", {
        name: /Workflow default/i,
      }),
    );
    expect(onChangePresetOverride).toHaveBeenCalledWith(null);
  });

  it("collapses into a compact tap-to-edit bar on mobile and opens a z-[60] portaled bottom sheet with working z-[100] SearchableConfigSelect controls", () => {
    const onChangePresetOverride = vi.fn();

    function ControlledMobileHarness() {
      const [values, setValues] = useState<Record<string, unknown>>({
        issue: "#364",
        branch: "main",
        gate: "Before PR",
        max_passes: 3,
        include_ui: true,
        notes: "",
      });
      const [presetId, setPresetId] = useState<string | null>(null);
      const [primaryValue, setPrimaryValue] = useState("");

      return (
        <div data-testid="composer-mount-root">
          <WorkflowLaunchBar
            workflow={featureShipWorkflow}
            values={values}
            onChangeValue={(key, value) =>
              setValues((prev) => ({ ...prev, [key]: value }))
            }
            presets={samplePresets}
            presetOverrideId={presetId}
            onChangePresetOverride={(next) => {
              setPresetId(next);
              onChangePresetOverride(next);
            }}
            primaryInput={{
              label: "Feature Requirements",
              value: primaryValue,
              placeholder: "Describe the feature...",
              required: true,
              testId: "workflow-param-primary-input",
              onChange: setPrimaryValue,
            }}
            validationMessage="Enter Feature Requirements before launching this workflow."
            isMobile={true}
          />
        </div>
      );
    }

    render(<ControlledMobileHarness />);

    const launchBar = screen.getByTestId("workflow-launch-bar");
    expect(launchBar).toHaveAttribute("data-mobile", "true");

    const trigger = screen.getByTestId("workflow-launch-bar-mobile-trigger");
    expect(trigger).toHaveTextContent("Feature Requirements needed");
    expect(trigger).toHaveTextContent("Tap to edit");

    // Sheet is closed initially
    expect(
      screen.queryByTestId("workflow-launch-bar-mobile-sheet"),
    ).not.toBeInTheDocument();

    // Tap to open portaled bottom sheet
    fireEvent.click(trigger);

    const backdrop = screen.getByTestId(
      "workflow-launch-bar-mobile-sheet-backdrop",
    );
    const sheet = screen.getByTestId("workflow-launch-bar-mobile-sheet");

    // Verify portal to document.body at z-[60] (outside composer-mount-root)
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.className).toContain("fixed");
    expect(backdrop.className).toContain("inset-0");
    expect(backdrop.className).toContain("z-[60]");
    expect(sheet.className).toContain("rounded-t-2xl");
    expect(sheet.className).toContain("max-h-[80dvh]");

    // Zero native <select> elements anywhere in document.body
    expect(document.body.querySelectorAll("select")).toHaveLength(0);

    // Validation alert is mirrored inside the sheet header
    expect(
      within(sheet).getByTestId("workflow-launch-bar-sheet-alert"),
    ).toHaveTextContent(
      "Enter Feature Requirements before launching this workflow.",
    );

    // Primary textarea is editable inside the sheet and drives the footer status
    const sheetPrimary = within(sheet).getByTestId(
      "workflow-param-primary-input",
    );
    expect(sheetPrimary).toHaveValue("");
    const sheetStatus = within(sheet).getByTestId(
      "workflow-launch-bar-sheet-status",
    );
    expect(sheetStatus).toHaveTextContent("Add Feature Requirements to launch");
    fireEvent.change(sheetPrimary, { target: { value: "Ship it" } });
    expect(sheetStatus).toHaveTextContent("Ready to launch");
    expect(
      within(sheet).queryByTestId("workflow-param-input-goal"),
    ).not.toBeInTheDocument();

    // Edit string input inside sheet
    const sheetIssueInput = within(sheet).getByTestId(
      "workflow-param-input-issue",
    );
    fireEvent.change(sheetIssueInput, { target: { value: "#370" } });
    expect(sheetIssueInput).toHaveValue("#370");

    // Open SearchableConfigSelect inside the z-[60] sheet -> popover renders at z-[100]
    const sheetBranchSelect = within(sheet).getByTestId(
      "workflow-param-select-branch",
    );
    fireEvent.click(sheetBranchSelect);
    const selectPopover = document.querySelector(
      '[data-searchable-select-popover="true"]',
    );
    expect(selectPopover).toBeInTheDocument();
    expect(selectPopover?.className).toContain("z-[100]");

    // Pressing Escape inside the select popover closes ONLY the select popover, NOT the sheet
    fireEvent.keyDown(selectPopover!, { key: "Escape" });
    expect(
      document.querySelector('[data-searchable-select-popover="true"]'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-launch-bar-mobile-sheet"),
    ).toBeInTheDocument();

    // Re-open select and pick an enum option cleanly
    fireEvent.click(sheetBranchSelect);
    const branchList = screen.getByRole("listbox", { name: /branch options/i });
    fireEvent.click(
      within(branchList).getByRole("option", { name: "develop" }),
    );
    expect(sheetBranchSelect).toHaveTextContent("develop");

    // Toggle boolean inside sheet (clear switch control + On/Off wording)
    const sheetToggle = within(sheet).getByTestId(
      "workflow-param-toggle-include_ui",
    );
    expect(sheetToggle).toHaveAttribute("aria-pressed", "true");
    expect(sheetToggle).toHaveTextContent("On");
    expect(
      within(sheet).getByTestId("workflow-param-switch-include_ui"),
    ).toBeInTheDocument();
    fireEvent.click(sheetToggle);
    expect(sheetToggle).toHaveAttribute("aria-pressed", "false");
    expect(sheetToggle).toHaveTextContent("Off");

    // Change Team Preset override inside sheet
    const sheetPreset = within(sheet).getByTestId(
      "workflow-param-preset-override",
    );
    fireEvent.click(sheetPreset);
    const teamList = screen.getByRole("listbox", { name: /team options/i });
    fireEvent.click(
      within(teamList).getByRole("option", { name: /Full-Stack Squad/i }),
    );
    expect(onChangePresetOverride).toHaveBeenCalledWith("preset-fullstack");

    // Click Done closes the sheet and reflects updated values in the compact mobile bar
    fireEvent.click(screen.getByTestId("workflow-launch-bar-sheet-done"));
    expect(
      screen.queryByTestId("workflow-launch-bar-mobile-sheet"),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("#370");
    expect(trigger).toHaveTextContent("develop");
  });

  it("opens the mobile sheet and focuses the first missing field when focusFirstMissing() is called on mobile", () => {
    mockSmallViewport(true);
    const ref = createRef<WorkflowLaunchBarHandle>();

    render(
      <WorkflowLaunchBar
        ref={ref}
        workflow={featureShipWorkflow}
        values={{
          issue: "",
          branch: "main",
          gate: "Before PR",
          include_ui: true,
        }}
        onChangeValue={vi.fn()}
        missingKeys={["issue"]}
        showValidationErrors={true}
      />,
    );

    // Responsive < 640px fallback automatically switches to mobile bar
    expect(screen.getByTestId("workflow-launch-bar")).toHaveAttribute(
      "data-mobile",
      "true",
    );
    expect(
      screen.getByTestId("workflow-launch-bar-mobile-missing"),
    ).toHaveTextContent("Issue needed");

    let focused = false;
    act(() => {
      focused = ref.current?.focusFirstMissing() ?? false;
    });

    expect(focused).toBe(true);
    const sheet = screen.getByTestId("workflow-launch-bar-mobile-sheet");
    const issueInput = within(sheet).getByTestId("workflow-param-input-issue");
    expect(document.activeElement).toBe(issueInput);

    // Pressing Escape when no select popover is open closes the sheet
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByTestId("workflow-launch-bar-mobile-sheet"),
    ).not.toBeInTheDocument();

    // openMobileSheet() imperative handle reopens it cleanly
    act(() => {
      ref.current?.openMobileSheet();
    });
    expect(
      screen.getByTestId("workflow-launch-bar-mobile-sheet"),
    ).toBeInTheDocument();
  });

  it("renders binding preflight actor summary, skipped layers, and blocks on hard errors", () => {
    const preview: WorkflowBindingPreview = {
      policy: "strict",
      requiresFallbackConfirmation: false,
      bindingReport: [
        {
          actor: "stages[0].steps[0] (role: implementer)",
          role: "implementer",
          agent: {
            refKind: "kind",
            ref: "omp",
            resolvedId: "agent-omp",
            resolvedName: "Oh My Pi (OMP)",
            resolvedKind: "omp",
            source: "workflowRole:implementer",
            pinned: false,
            status: "resolved",
          },
          model: {
            ref: "homelab/auto",
            resolvedValue: "homelab/auto",
            displayName: "Auto (Homelab)",
            source: "workflowRole:implementer",
            status: "canonical",
          },
          warnings: [
            {
              code: "AGENT_LAYER_SKIPPED",
              layer: "presetRole:reviewer",
              reference: "claude-code",
              reason: "unknown agent kind 'claude-code'",
            },
          ],
        },
      ],
      bindingWarnings: [
        {
          code: "UNKNOWN_AGENT_KIND",
          layer: "workflowRole:reviewer",
          reference: "claude-code",
          reason: "no local agent connection has kind 'claude-code'",
        },
      ],
      errors: [
        {
          code: "BINDING_UNRESOLVED",
          path: "roles.reviewer.agentKind",
          actor: "reviewer",
          message: "could not resolve reviewer binding",
        },
      ],
    };
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onOpenAgentSettings = vi.fn();
    const onEditWorkflow = vi.fn();

    render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview,
          confirmedFallback: false,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm,
          onCancel,
          onOpenAgentSettings,
          onEditWorkflow,
        }}
      />,
    );

    const panel = screen.getByTestId("workflow-launch-preflight");
    expect(panel).toHaveAttribute("data-blocked", "true");
    expect(panel).toHaveTextContent("Can't launch this workflow yet");
    expect(panel).toHaveTextContent(
      "Cannot launch: Reviewer needs an agent that isn't configured on this machine.",
    );
    expect(panel).toHaveTextContent(
      "Implementer: Oh My Pi (OMP) · Auto (Homelab)",
    );
    expect(panel).not.toHaveTextContent("AGENT_LAYER_SKIPPED");
    expect(
      screen.queryByTestId("workflow-preflight-technical-details"),
    ).not.toBeInTheDocument();
    expect(panel).not.toHaveTextContent("BINDING_UNRESOLVED");

    const infoBtn = screen.getByTestId("workflow-preflight-actor-0-info-btn");
    expect(infoBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(
      screen.getByTestId("workflow-preflight-technical-toggle"),
    );
    expect(panel).toHaveTextContent("UNKNOWN_AGENT_KIND");
    expect(panel).toHaveTextContent(
      "claude-code is not installed on this machine",
    );
    expect(panel).toHaveTextContent("could not resolve reviewer binding");
    expect(panel).toHaveTextContent("BINDING_UNRESOLVED");
    expect(panel).not.toHaveTextContent("unknown agent kind 'claude-code'");

    fireEvent.mouseEnter(infoBtn);
    expect(infoBtn).toHaveAttribute("aria-expanded", "true");
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Oh My Pi (OMP)");
    expect(tooltip).toHaveTextContent("omp");
    expect(tooltip).toHaveTextContent("Auto (Homelab)");
    expect(tooltip).toHaveTextContent("workflowRole:implementer");
    expect(tooltip).toHaveTextContent("AGENT_LAYER_SKIPPED");
    expect(tooltip).toHaveTextContent("unknown agent kind 'claude-code'");
    expect(tooltip).toHaveTextContent("presetRole:reviewer");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-preflight-confirm-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-preflight-fallback-confirm"),
    ).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByTestId("workflow-preflight-open-agent-settings-btn"),
    );
    expect(onOpenAgentSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("workflow-preflight-edit-workflow-btn"));
    expect(onEditWorkflow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("workflow-preflight-cancel-btn"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("requires the explicit fallback checkbox for strict preflight confirmation and skips it for fallback policy", () => {
    const strictPreview: WorkflowBindingPreview = {
      policy: "strict",
      requiresFallbackConfirmation: true,
      bindingReport: [
        {
          actor: "stages[0].steps[0]",
          agent: {
            refKind: "id",
            ref: "missing-uuid",
            resolvedId: "agent-omp",
            resolvedName: "Oh My Pi (OMP)",
            resolvedKind: "omp",
            source: "projectDefault",
            pinned: false,
            status: "resolved",
          },
          model: {
            ref: null,
            resolvedValue: null,
            displayName: null,
            source: "runtimeProjectDefault",
            status: "default",
          },
        },
      ],
      bindingWarnings: [],
      errors: [
        {
          code: "UNKNOWN_AGENT_CONNECTION",
          message: "pinned agent UUID is not local",
        },
      ],
    };
    const onConfirmedFallbackChange = vi.fn();
    const onConfirm = vi.fn();
    const { rerender } = render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview: strictPreview,
          confirmedFallback: false,
          onConfirmedFallbackChange,
          onConfirm,
          onCancel: vi.fn(),
        }}
      />,
    );

    const panel = screen.getByTestId("workflow-launch-preflight");
    expect(panel).toHaveAttribute("data-requires-confirmation", "true");
    const checkbox = screen.getByTestId("workflow-preflight-fallback-confirm");
    expect(checkbox).not.toBeChecked();
    const confirmBtn = screen.getByTestId("workflow-preflight-confirm-btn");
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveTextContent("Launch with defaults");
    expect(screen.getByTestId("workflow-preflight-fallback-confirm").parentElement)
      .toHaveTextContent("Allow local defaults for this launch");

    fireEvent.click(checkbox);
    expect(onConfirmedFallbackChange).toHaveBeenCalledWith(true);
    expect(onConfirm).not.toHaveBeenCalled();

    rerender(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview: strictPreview,
          confirmedFallback: true,
          onConfirmedFallbackChange,
          onConfirm,
          onCancel: vi.fn(),
        }}
      />,
    );
    expect(
      screen.getByTestId("workflow-preflight-fallback-confirm"),
    ).toBeChecked();
    expect(screen.getByTestId("workflow-preflight-confirm-btn")).toBeEnabled();
    fireEvent.click(screen.getByTestId("workflow-preflight-confirm-btn"));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Workflow-level `bindingPolicy: fallback`: summary/warnings without checkbox.
    const fallbackPreview: WorkflowBindingPreview = {
      policy: "fallback",
      requiresFallbackConfirmation: false,
      bindingReport: strictPreview.bindingReport,
      bindingWarnings: [
        {
          code: "UNRESOLVED_TEAM_PRESET",
          layer: "team.preset",
          reference: "missing-preset",
          reason: "team preset was not found locally",
        },
      ],
      errors: [],
    };
    const fallbackConfirm = vi.fn();
    rerender(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview: fallbackPreview,
          confirmedFallback: false,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm: fallbackConfirm,
          onCancel: vi.fn(),
        }}
      />,
    );
    expect(
      screen.queryByTestId("workflow-preflight-fallback-confirm"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-launch-preflight"),
    ).toHaveTextContent(
      "Actor: Oh My Pi (OMP) · Agent default",
    );
    expect(
      screen.queryByTestId("workflow-preflight-technical-details"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByTestId("workflow-preflight-technical-toggle"),
    );
    expect(
      screen.getByTestId("workflow-launch-preflight"),
    ).toHaveTextContent("UNRESOLVED_TEAM_PRESET");
    expect(
      screen.getByTestId("workflow-launch-preflight"),
    ).toHaveTextContent(
      "Team preset missing-preset isn't available on this machine",
    );
    const fallbackBtn = screen.getByTestId("workflow-preflight-confirm-btn");
    expect(fallbackBtn).toBeEnabled();
    fireEvent.click(fallbackBtn);
    expect(fallbackConfirm).toHaveBeenCalledTimes(1);
  });

  it("shows a compact fallback summary and raw binding details behind the info tooltip", () => {
    const agentWarning = {
      code: "UNKNOWN_AGENT_KIND",
      layer: "workflowRole:ux_reviewer",
      reference: "copilot",
      reason:
        "unknown agent kind 'copilot'; available kinds on this machine: antigravity, claude-code, deepseek-harness, devin-desktop, gemini-cli, hermes, jcode, omp, opencode",
    };
    const modelWarning = {
      code: "MODEL_FALLBACK",
      layer: "workflowRole:ux_reviewer",
      reference: "gemini-4-hydrogen",
      reason:
        "model 'gemini-4-hydrogen' is not available on agent Oh My Pi (OMP) (omp). Valid models: nvidia/... and 205 more (skipping this model layer under bindingPolicy: fallback)",
    };
    const preview: WorkflowBindingPreview = {
      policy: "strict",
      requiresFallbackConfirmation: true,
      bindingReport: [
        {
          actor: "stages[3].steps[0] (role: ux_reviewer)",
          role: "ux_reviewer",
          agent: {
            refKind: "kind",
            ref: "copilot",
            resolvedId: "agent-omp",
            resolvedName: "Oh My Pi (OMP)",
            resolvedKind: "omp",
            source: "teamDefaults",
            pinned: false,
            status: "resolved",
          },
          model: {
            ref: "gemini-4-hydrogen",
            resolvedValue: "homelab/auto",
            displayName: "Auto (Homelab)",
            source: "teamDefaults",
            status: "unknown",
          },
          warnings: [agentWarning, modelWarning],
        },
      ],
      bindingWarnings: [agentWarning, modelWarning],
      errors: [],
    };
    const onConfirm = vi.fn();
    const { rerender } = render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview,
          confirmedFallback: false,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm,
          onCancel: vi.fn(),
        }}
      />,
    );

    const panel = screen.getByTestId("workflow-launch-preflight");
    expect(panel).toHaveTextContent("Local defaults needed for this launch");
    expect(
      screen.getByTestId("workflow-preflight-summary-line-0"),
    ).toHaveTextContent(
      "UX Reviewer: copilot + gemini-4-hydrogen not found → Oh My Pi (OMP) · Auto (Homelab)",
    );
    expect(
      screen.getAllByTestId(/^workflow-preflight-summary-line-/),
    ).toHaveLength(1);
    expect(panel).not.toHaveTextContent("Valid models:");
    expect(panel).not.toHaveTextContent("available kinds on this machine");
    expect(panel).not.toHaveTextContent("UNKNOWN_AGENT_KIND");
    expect(panel).not.toHaveTextContent("MODEL_FALLBACK");
    expect(
      screen.queryByTestId("workflow-preflight-technical-toggle"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const infoBtn = screen.getByTestId("workflow-preflight-actor-0-info-btn");
    expect(infoBtn).toHaveAttribute(
      "aria-label",
      "Show binding details for UX Reviewer",
    );
    expect(infoBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.mouseEnter(infoBtn);
    expect(infoBtn).toHaveAttribute("aria-expanded", "true");
    expect(infoBtn).toHaveAttribute(
      "aria-label",
      "Hide binding details for UX Reviewer",
    );
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Requested agent");
    expect(tooltip).toHaveTextContent("copilot (kind)");
    expect(tooltip).toHaveTextContent("Requested model");
    expect(tooltip).toHaveTextContent("gemini-4-hydrogen");
    expect(tooltip).toHaveTextContent("Layers");
    expect(tooltip).toHaveTextContent("workflowRole:ux_reviewer");
    expect(tooltip).toHaveTextContent("Resolved agent");
    expect(tooltip).toHaveTextContent("Oh My Pi (OMP)");
    expect(tooltip).toHaveTextContent("Auto (Homelab)");
    expect(tooltip).toHaveTextContent("workflow default (teamDefaults)");
    expect(tooltip).toHaveTextContent("UNKNOWN_AGENT_KIND");
    expect(tooltip).toHaveTextContent("MODEL_FALLBACK");
    expect(tooltip).toHaveTextContent("Valid models:");
    expect(tooltip).toHaveTextContent("available kinds on this machine");
    const agentWarningRow = within(tooltip).getByTestId(
      "workflow-preflight-actor-0-warning-0",
    );
    expect(agentWarningRow).toHaveTextContent(
      "UNKNOWN_AGENT_KIND · workflowRole:ux_reviewer · copilot",
    );
    expect(agentWarningRow).toHaveTextContent(
      "unknown agent kind 'copilot'",
    );
    expect(agentWarningRow).toHaveTextContent(
      "available kinds on this machine: antigravity, claude-code, deepseek-harness, devin-desktop, gemini-cli, hermes, jcode, omp, opencode",
    );
    const modelWarningRow = within(tooltip).getByTestId(
      "workflow-preflight-actor-0-warning-1",
    );
    expect(modelWarningRow).toHaveTextContent(
      "MODEL_FALLBACK · workflowRole:ux_reviewer · gemini-4-hydrogen",
    );
    expect(modelWarningRow).toHaveTextContent(
      "model 'gemini-4-hydrogen' is not available on agent Oh My Pi (OMP)",
    );
    expect(modelWarningRow).toHaveTextContent("Valid models:");
    expect(panel).not.toHaveTextContent("Valid models:");
    expect(panel).not.toHaveTextContent("available kinds on this machine");
    expect(
      screen.queryByTestId("workflow-preflight-warning-0"),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(infoBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.focus(infoBtn);
    expect(infoBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.click(infoBtn);
    expect(infoBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseLeave(infoBtn);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.click(infoBtn);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const confirmBtn = screen.getByTestId("workflow-preflight-confirm-btn");
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveTextContent("Launch with defaults");
    fireEvent.click(
      screen.getByTestId("workflow-preflight-fallback-confirm"),
    );

    rerender(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview,
          confirmedFallback: true,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm,
          onCancel: vi.fn(),
        }}
      />,
    );
    expect(
      screen.getByTestId("workflow-preflight-confirm-btn"),
    ).toBeEnabled();
    fireEvent.click(screen.getByTestId("workflow-preflight-confirm-btn"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("covers agent-only, model-only, and unverified model fallback summaries", () => {
    type ReportEntry = NonNullable<
      WorkflowBindingPreview["bindingReport"]
    >[number];
    const baseEntry: ReportEntry = {
      actor: "stages[3].steps[0] (role: ux_reviewer)",
      role: "ux_reviewer",
      agent: {
        refKind: "kind",
        ref: "copilot",
        resolvedId: "agent-omp",
        resolvedName: "Oh My Pi (OMP)",
        resolvedKind: "omp",
        source: "teamDefaults",
        pinned: false,
        status: "resolved",
      },
      model: {
        ref: "gemini-4-hydrogen",
        resolvedValue: "homelab/auto",
        displayName: "Auto (Homelab)",
        source: "teamDefaults",
        status: "canonical",
      },
      warnings: [],
    };
    const agentWarning = {
      code: "UNKNOWN_AGENT_KIND",
      layer: "workflowRole:ux_reviewer",
      reference: "copilot",
      reason: "unknown agent kind 'copilot'",
    };
    const modelWarning = {
      code: "MODEL_FALLBACK",
      layer: "workflowRole:ux_reviewer",
      reference: "gemini-4-hydrogen",
      reason: "model is not available on agent Oh My Pi (OMP)",
    };
    const makePreview = (entry: ReportEntry): WorkflowBindingPreview => ({
      policy: "fallback",
      requiresFallbackConfirmation: false,
      bindingReport: [entry],
      bindingWarnings: [],
      errors: [],
    });
    const renderWithPreview = (preview: WorkflowBindingPreview) => (
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview,
          confirmedFallback: false,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
        }}
      />
    );

    const { rerender } = render(
      renderWithPreview(
        makePreview({
          ...baseEntry,
          warnings: [agentWarning],
        }),
      ),
    );
    expect(
      screen.getByTestId("workflow-preflight-summary-line-0"),
    ).toHaveTextContent(
      "UX Reviewer: copilot not found → Oh My Pi (OMP) · Auto (Homelab)",
    );

    rerender(
      renderWithPreview(
        makePreview({
          ...baseEntry,
          warnings: [modelWarning],
        }),
      ),
    );
    expect(
      screen.getByTestId("workflow-preflight-summary-line-0"),
    ).toHaveTextContent(
      "UX Reviewer: gemini-4-hydrogen not found → Oh My Pi (OMP) · Auto (Homelab)",
    );

    rerender(
      renderWithPreview(
        makePreview({
          ...baseEntry,
          model: {
            ref: "gemini-4-hydrogen",
            resolvedValue: "gemini-4-hydrogen",
            displayName: null,
            source: "teamDefaults",
            status: "unverified",
          },
          warnings: [
            {
              code: "MODEL_UNVERIFIED",
              layer: "workflowRole:ux_reviewer",
              reference: "gemini-4-hydrogen",
              reason:
                "agent Oh My Pi (OMP) has no cached model catalog yet; model 'gemini-4-hydrogen' was passed through unverified",
            },
          ],
        }),
      ),
    );
    expect(
      screen.getByTestId("workflow-preflight-summary-line-0"),
    ).toHaveTextContent(
      "UX Reviewer: gemini-4-hydrogen could not be verified → Oh My Pi (OMP) · gemini-4-hydrogen",
    );
    expect(
      screen.getByTestId("workflow-launch-preflight"),
    ).not.toHaveTextContent("not found");
  });

  it("marks unavailable presets in the Team dropdown and renders mobile preflight as a bottom sheet", () => {
    const { rerender } = render(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        presets={samplePresets}
        presetOverrideId="preset-security"
        onChangePresetOverride={vi.fn()}
        presetUnavailableReasons={{
          "preset-security": "team preset is not available on this host",
        }}
        isMobile={false}
      />,
    );

    const presetTrigger = screen.getByTestId("workflow-param-preset-override");
    expect(presetTrigger).toHaveTextContent("Unavailable");
    fireEvent.click(presetTrigger);
    const option = screen.getByRole("option", {
      name: /Security & Audit Team/i,
    });
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("Unavailable");
    expect(option).toHaveTextContent(
      "team preset is not available on this host",
    );

    const onCancel = vi.fn();
    rerender(
      <WorkflowLaunchBar
        workflow={primaryOnlyWorkflow}
        values={{}}
        onChangeValue={vi.fn()}
        preflight={{
          preview: {
            policy: "strict",
            requiresFallbackConfirmation: true,
            bindingReport: [],
            bindingWarnings: [],
            errors: [
              {
                code: "UNKNOWN_AGENT_KIND",
                actor: "reviewer",
                message: "no local agent connection has kind 'claude-code'",
              },
            ],
          },
          confirmedFallback: false,
          onConfirmedFallbackChange: vi.fn(),
          onConfirm: vi.fn(),
          onCancel,
        }}
        isMobile={true}
      />,
    );
    const sheet = screen.getByTestId("workflow-preflight-mobile-sheet");
    expect(sheet).toBeInTheDocument();
    expect(
      within(sheet).getByTestId("workflow-preflight-cancel-btn"),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByTestId("workflow-preflight-confirm-btn"),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByTestId("workflow-preflight-fallback-confirm"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(sheet).getByTestId("workflow-preflight-cancel-btn"),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
