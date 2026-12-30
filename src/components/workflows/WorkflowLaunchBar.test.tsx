import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import WorkflowLaunchBar, {
  type WorkflowLaunchBarHandle,
} from "./WorkflowLaunchBar";
import type { TeamPreset, WorkflowSummary } from "../../types";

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

    // Primary text input (goal) MUST be omitted
    expect(
      screen.queryByTestId("workflow-param-input-goal"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Feature Requirements/i),
    ).not.toBeInTheDocument();

    // Zero native <select> elements
    expect(container.querySelectorAll("select")).toHaveLength(0);

    // String input
    const issueInput = screen.getByTestId("workflow-param-input-issue");
    expect(issueInput).toHaveValue("#364");
    fireEvent.change(issueInput, { target: { value: "#412" } });
    expect(onChangeValue).toHaveBeenCalledWith("issue", "#412");

    // Non-primary text input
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

    // Boolean toggle chip
    const uiToggle = screen.getByTestId("workflow-param-toggle-include_ui");
    expect(uiToggle).toHaveAttribute("aria-pressed", "true");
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
            isMobile={true}
          />
        </div>
      );
    }

    render(<ControlledMobileHarness />);

    const launchBar = screen.getByTestId("workflow-launch-bar");
    expect(launchBar).toHaveAttribute("data-mobile", "true");

    const trigger = screen.getByTestId("workflow-launch-bar-mobile-trigger");
    expect(trigger).toHaveTextContent("#364");
    expect(trigger).toHaveTextContent("main");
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

    // Primary goal input is omitted inside the sheet as well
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

    // Toggle boolean inside sheet
    const sheetToggle = within(sheet).getByTestId(
      "workflow-param-toggle-include_ui",
    );
    expect(sheetToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sheetToggle);
    expect(sheetToggle).toHaveAttribute("aria-pressed", "false");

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
    ).toHaveTextContent("1 field needed");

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
});
