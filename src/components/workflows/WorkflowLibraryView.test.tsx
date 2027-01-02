import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { Project, WorkflowRecord, WorkflowSummary } from "../../types";
import WorkflowLibraryView from "./WorkflowLibraryView";

const mockApi = vi.hoisted(() => ({
  listWorkflows: vi.fn(),
  getWorkflow: vi.fn(),
  forkWorkflow: vi.fn(),
  deleteWorkflow: vi.fn(),
}));

vi.mock("../../api", () => ({
  listWorkflows: mockApi.listWorkflows,
  getWorkflow: mockApi.getWorkflow,
  forkWorkflow: mockApi.forkWorkflow,
  deleteWorkflow: mockApi.deleteWorkflow,
}));

const sampleWorkflows: WorkflowSummary[] = [
  {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship Pipeline",
    description:
      "Spec approval, parallel FE/BE worktrees, deterministic shell suite, bounded review-fix loop & PR.",
    category: "shipping",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    filePath: "C:\\dev\\helix-acp\\.helix\\workflows\\feature-ship.yaml",
    relativePath: ".helix/workflows/feature-ship.yaml",
    shadowedBy: null,
    hasUncommittedChanges: true,
    stageCount: 6,
    stepCount: 8,
    agentCount: 4,
    checkCount: 2,
    gateCount: 1,
    loopCount: 1,
    valid: true,
    diagnostics: [],
    stages: [
      { id: "design", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
      { id: "spec_gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
      {
        id: "implement",
        name: "Parallel Impl",
        stepCount: 2,
        stepKinds: ["agent", "agent"],
      },
      { id: "verify", name: "Check", stepCount: 1, stepKinds: ["check"] },
      { id: "quality_loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "ship", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ],
  },
  {
    workflowId: "repo:pr-review-fix",
    slug: "pr-review-fix",
    name: "PR Review & Fix Loop",
    description:
      "Runs parallel security, correctness & test lenses, patches blocking findings, and re-checks build.",
    category: "review",
    version: 2,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    relativePath: ".helix/workflows/pr-review-fix.yaml",
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 4,
    stepCount: 6,
    agentCount: 4,
    checkCount: 1,
    gateCount: 0,
    loopCount: 1,
    valid: true,
    diagnostics: [],
    stages: [
      { id: "diff", name: "Diff", stepCount: 1, stepKinds: ["check"] },
      {
        id: "review",
        name: "Parallel Review",
        stepCount: 3,
        stepKinds: ["agent", "agent", "agent"],
      },
      { id: "fix", name: "Fix(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "push", name: "Push", stepCount: 1, stepKinds: ["agent"] },
    ],
  },
  {
    workflowId: "workspace:ci-auto-healer",
    slug: "ci-auto-healer",
    name: "CI Failure Auto-Healer",
    description:
      "Pulls failing CI logs via shell check, separates flakes from regressions, patches & requests push approval.",
    category: "ops",
    version: 1,
    mode: "guided",
    sourceKind: "workspace",
    format: "yaml",
    isReadOnly: false,
    projectId: null,
    relativePath: null,
    shadowedBy: "repo",
    hasUncommittedChanges: false,
    stageCount: 5,
    stepCount: 5,
    agentCount: 2,
    checkCount: 2,
    gateCount: 1,
    loopCount: 0,
    valid: true,
    diagnostics: [],
    stages: [
      { id: "logs", name: "Logs", stepCount: 1, stepKinds: ["check"] },
      { id: "classify", name: "Classify", stepCount: 1, stepKinds: ["agent"] },
      { id: "push_gate", name: "Push", stepCount: 1, stepKinds: ["human_gate"] },
    ],
  },
  {
    workflowId: "builtin:design-mockup-build",
    slug: "design-mockup-build",
    name: "Design Mockup → Approval → Build",
    description:
      "Generates dark/light UI mockups, pauses in Inbox for visual sign-off, then builds with screenshot QA loop.",
    category: "qa",
    version: 1,
    mode: "strict",
    sourceKind: "builtin",
    format: "yaml",
    isReadOnly: true,
    projectId: null,
    relativePath: null,
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 5,
    stepCount: 5,
    agentCount: 2,
    checkCount: 1,
    gateCount: 1,
    loopCount: 1,
    valid: true,
    diagnostics: [],
    stages: [
      { id: "mockup", name: "Mockup", stepCount: 1, stepKinds: ["agent"] },
      { id: "design", name: "Design", stepCount: 1, stepKinds: ["human_gate"] },
      { id: "qa", name: "QA(2)", stepCount: 1, stepKinds: ["loop"] },
    ],
  },
  {
    workflowId: "repo:broken-pipeline",
    slug: "broken-pipeline",
    name: "Broken YAML Pipeline",
    description: "Invalid draft with syntax diagnostic.",
    category: "shipping",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    relativePath: ".helix/workflows/broken-pipeline.yaml",
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 1,
    stepCount: 1,
    agentCount: 1,
    checkCount: 0,
    gateCount: 0,
    loopCount: 0,
    valid: false,
    diagnostics: [
      {
        path: "stages[0].steps[0].command",
        line: 14,
        severity: "error",
        code: "missing_command",
        message: "Shell check step requires a non-empty command.",
      },
    ],
    stages: [{ id: "s1", name: "Draft", stepCount: 1, stepKinds: ["agent"] }],
  },
];

const sampleProjects: Project[] = [
  {
    id: "proj-1",
    name: "helix-acp",
    description: "Main repo",
    instructions: "",
    working_dir: "C:\\dev\\helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "proj-2",
    name: "helix-docs",
    description: "Docs repo",
    instructions: "",
    working_dir: "C:\\dev\\helix-docs",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

// jsdom has no CSS layout engine, so the 390px mobile overflow regression test
// resolves the card footer's flexbox layout from the rendered Tailwind classes
// and estimates button max-content widths from their padding, icon and label.
// This mirrors what a 390px browser does: `sm:` variants (>= 640px) do not apply.
const SM_BREAKPOINT = 640;
const MOBILE_VIEWPORT_WIDTH = 390;
const LIBRARY_PADDING_X = 16; // p-4
const CARD_BORDER = 1; // border
const CARD_PADDING_X = 14; // p-3.5
const FOOTER_COLUMN_GAP = 12; // gap-x-3
const FOOTER_ACTION_GAP = 6; // gap-1.5

function classTokenSet(el: HTMLElement): Set<string> {
  return new Set(el.className.split(/\s+/).filter(Boolean));
}

function estimateFooterButtonWidth(button: HTMLElement): number {
  const tokens = classTokenSet(button);
  if (tokens.has("w-[26px]")) return 26;
  const paddingX = tokens.has("px-2.5") ? 20 : tokens.has("px-2") ? 16 : 0;
  const icon = button.querySelector("svg");
  const iconClass = icon?.getAttribute("class") ?? "";
  const iconWidth = icon ? (/\\bh-2\\.5\\b/.test(iconClass) ? 10 : 12) : 0;
  const label = (button.textContent ?? "").trim();
  const gap = icon && label ? 4 : 0; // gap-1
  const fontSize = tokens.has("text-[11.5px]") ? 11.5 : 11;
  return paddingX + iconWidth + gap + label.length * fontSize * 0.6;
}

function simulateFooterButtonRectsAtMobile(
  card: HTMLElement,
): { cardRight: number; rects: Map<HTMLElement, { left: number; right: number }> } {
  if (window.innerWidth >= SM_BREAKPOINT) {
    throw new Error("Expected a mobile viewport below the sm breakpoint");
  }
  const rects = new Map<HTMLElement, { left: number; right: number }>();
  const cardLeft = LIBRARY_PADDING_X;
  const cardWidth = MOBILE_VIEWPORT_WIDTH - LIBRARY_PADDING_X * 2;
  const cardRight = cardLeft + cardWidth;
  const contentLeft = cardLeft + CARD_BORDER + CARD_PADDING_X;
  const contentWidth =
    cardWidth - CARD_BORDER * 2 - CARD_PADDING_X * 2;

  // The card-level overlay opener is `absolute inset-0` inside the card.
  const opener = card.querySelector<HTMLElement>(
    '[data-testid^="workflow-card-open-"]',
  );
  if (opener) rects.set(opener, { left: cardLeft, right: cardRight });

  for (const path of Array.from(
    card.querySelectorAll<HTMLElement>('[data-testid^="workflow-path-"]'),
  )) {
    const actions = path.nextElementSibling as HTMLElement | null;
    if (!actions) continue;
    const rowTokens = classTokenSet(path.parentElement as HTMLElement);
    const pathTokens = classTokenSet(path);
    const actionTokens = classTokenSet(actions);
    const buttons = Array.from(actions.querySelectorAll<HTMLElement>("button"));
    const widths = buttons.map(estimateFooterButtonWidth);
    const actionsMaxContent =
      widths.reduce((sum, width) => sum + width, 0) +
      FOOTER_ACTION_GAP * Math.max(0, buttons.length - 1);

    let wrapperLeft: number;
    let wrapperWidth: number;
    if (rowTokens.has("flex-col")) {
      wrapperLeft = contentLeft;
      wrapperWidth = contentWidth;
    } else {
      let pathMinWidth = 0;
      for (const token of pathTokens) {
        const match = /^min-w-\\[(\\d+(?:\\.\\d+)?)px\\]$/.exec(token);
        if (match) {
          pathMinWidth = Number(match[1]);
          break;
        }
      }
      const pathWidth = Math.max(
        pathMinWidth,
        contentWidth - FOOTER_COLUMN_GAP - actionsMaxContent,
      );
      const actionsLocked =
        actionTokens.has("shrink-0") || actionTokens.has("flex-none");
      wrapperLeft = contentLeft + pathWidth + FOOTER_COLUMN_GAP;
      wrapperWidth = actionsLocked
        ? actionsMaxContent
        : Math.max(0, contentWidth - FOOTER_COLUMN_GAP - pathWidth);
    }

    const wraps = actionTokens.has("flex-wrap");
    const lineEnd = wrapperLeft + wrapperWidth;
    let cursorX = wrapperLeft;
    for (let i = 0; i < buttons.length; i += 1) {
      const width = widths[i];
      if (wraps && cursorX > wrapperLeft && cursorX + width > lineEnd) {
        cursorX = wrapperLeft;
      }
      rects.set(buttons[i], { left: cursorX, right: cursorX + width });
      cursorX += width + FOOTER_ACTION_GAP;
    }
  }

  return { cardRight, rects };
}

describe("WorkflowLibraryView", () => {
  const writeTextMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectAccessibleCardStructure(
    card: HTMLElement,
    editButton: HTMLElement,
    expectedLabel: string,
    visibleTitle: string,
  ) {
    // The card itself is not a widget role and does not mask its visible content.
    expect(card.tagName).toBe("ARTICLE");
    expect(card).not.toHaveAttribute("role");
    expect(card).not.toHaveAttribute("tabindex");
    expect(card).not.toHaveAttribute("aria-label");
    expect(
      within(card).getByRole("heading", { name: visibleTitle }),
    ).toBeInTheDocument();

    // Each card exposes exactly one focusable edit target: the visible footer button.
    expect(
      card.querySelector('[data-testid^="workflow-card-open-"]'),
    ).toBeNull();
    expect(editButton.tagName).toBe("BUTTON");
    expect(editButton).toHaveAttribute("type", "button");
    expect(editButton).toHaveAttribute("aria-label", expectedLabel);
    expect(editButton.className).toContain("focus-visible:ring-2");
    expect(editButton.querySelector("button")).toBeNull();

    // No interactive widget ancestor may contain another interactive control.
    const nestedRoleWidgets = card.querySelectorAll(
      '[role="button"] button, [role="button"] a, [role="link"] button, [role="link"] a',
    );
    expect(nestedRoleWidgets).toHaveLength(0);
    expect(card.querySelectorAll("button button")).toHaveLength(0);
  }

  function renderControlled(
    overrides: Partial<React.ComponentProps<typeof WorkflowLibraryView>> = {},
  ) {
    const props: React.ComponentProps<typeof WorkflowLibraryView> = {
      projectId: "proj-1",
      projectName: "helix-acp",
      hasGitProject: true,
      workflows: sampleWorkflows,
      onNewWorkflow: vi.fn(),
      onEditWorkflow: vi.fn(),
      onRunWorkflow: vi.fn(),
      onImportYaml: vi.fn(),
      onRefresh: vi.fn(),
      ...overrides,
    };
    return {
      ...render(<WorkflowLibraryView {...props} />),
      props,
    };
  }

  function openCardMenu(slug: string): HTMLElement {
    fireEvent.click(screen.getByTestId(`workflow-card-menu-btn-${slug}`));
    return screen.getByTestId(`workflow-card-menu-${slug}`);
  }

  function mockNarrowViewport(matches: boolean): () => void {
    const original = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(max-width: 639px)" ? matches : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    return () => {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: original,
      });
    };
  }

  it("uses placeholder counts while loading and suppresses native title tooltips on card menu triggers", () => {
    const { props, rerender } = renderControlled({
      workflows: [],
      loading: true,
    });
    expect(screen.getByTestId("workflow-library-loading")).toBeInTheDocument();
    for (const key of ["all", "repo", "workspace", "builtin"]) {
      expect(
        screen.getByTestId(`workflow-tab-count-${key}`),
      ).toHaveTextContent("–");
      expect(screen.getByTestId(`workflow-tab-${key}`)).toBeDisabled();
    }
    // Filter controls are disabled while the initial list is loading.
    expect(screen.getByTestId("workflow-library-search")).toBeDisabled();
    expect(screen.getByTestId("workflow-category-all")).toBeDisabled();
    expect(screen.getByTestId("workflow-library-category-select")).toBeDisabled();

    rerender(
      <WorkflowLibraryView
        {...props}
        workflows={sampleWorkflows}
        loading={false}
      />,
    );
    expect(screen.getByTestId("workflow-library-search")).not.toBeDisabled();
    expect(screen.getByTestId("workflow-category-all")).not.toBeDisabled();
    const trigger = screen.getByTestId("workflow-card-menu-btn-feature-ship");
    expect(trigger).not.toHaveAttribute("title");
    expect(trigger).toHaveAttribute(
      "aria-label",
      "More actions for Feature Ship Pipeline",
    );
  });

  it("renders header, source tabs with live counts, category pills, cards, provenance badges, and mini-pipeline strips", () => {
    const { container } = renderControlled();

    expect(screen.getByRole("heading", { name: "Workflow Library" })).toBeInTheDocument();
    expect(screen.getByTestId("workflow-library-project-badge")).toHaveTextContent(
      "helix-acp",
    );

    // Dynamic source tab counts
    expect(screen.getByTestId("workflow-tab-count-all")).toHaveTextContent("5");
    expect(screen.getByTestId("workflow-tab-count-repo")).toHaveTextContent("3");
    expect(screen.getByTestId("workflow-tab-count-workspace")).toHaveTextContent("1");
    expect(screen.getByTestId("workflow-tab-count-builtin")).toHaveTextContent("1");

    // Required category pills
    expect(screen.getByTestId("workflow-category-all")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-category-shipping")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-category-review")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-category-qa")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-category-ops")).toBeInTheDocument();

    // Feature Ship card provenance, badges, and mini-pipeline strip
    const featureCard = screen.getByTestId("workflow-card-feature-ship");
    expect(
      within(featureCard).getByTestId("workflow-source-badge-feature-ship"),
    ).toHaveTextContent("Repo · git-tracked");
    expect(
      within(featureCard).getByTestId("workflow-path-feature-ship"),
    ).toHaveTextContent(".helix/workflows/feature-ship.yaml");
    expect(within(featureCard).getByText("Modified")).toBeInTheDocument();
    expect(within(featureCard).getByText("Spec")).toBeInTheDocument();
    expect(within(featureCard).getByText("2|| Impl")).toBeInTheDocument();
    expect(within(featureCard).getByText("3 Loop")).toBeInTheDocument();

    // Shadowed badge on workspace workflow
    const ciCard = screen.getByTestId("workflow-card-ci-auto-healer");
    expect(
      within(ciCard).getByTestId("workflow-source-badge-ci-auto-healer"),
    ).toHaveTextContent("Workspace");
    expect(
      within(ciCard).getByTestId("workflow-shadowed-badge-ci-auto-healer"),
    ).toHaveTextContent("Shadowed by repo");
    expect(
      within(ciCard).getByTestId("workflow-path-ci-auto-healer"),
    ).toHaveTextContent("Workspace · Shared across local projects");

    // Workflow cards expose a non-interactive article with a single visible,
    // focusable edit button — no widget-role container nesting inner controls.
    expectAccessibleCardStructure(
      featureCard,
      within(featureCard).getByTestId("workflow-edit-btn-feature-ship"),
      "Edit workflow Feature Ship Pipeline",
      "Feature Ship Pipeline",
    );
    expect(featureCard.className).toContain("cursor-pointer");
    expect(featureCard.className).toContain("hover:border-");
    expect(
      within(featureCard).getByTestId("workflow-edit-btn-feature-ship"),
    ).toHaveTextContent("Edit workflow");

    // Blueprint card is read-only (Open in editor, no Delete button)
    const blueprintCard = screen.getByTestId("workflow-card-design-mockup-build");
    expect(
      within(blueprintCard).getByTestId("workflow-source-badge-design-mockup-build"),
    ).toHaveTextContent("Blueprint");
    expectAccessibleCardStructure(
      blueprintCard,
      within(blueprintCard).getByTestId("workflow-edit-btn-design-mockup-build"),
      "Open Design Mockup → Approval → Build in editor",
      "Design Mockup → Approval → Build",
    );
    expect(
      within(blueprintCard).getByTestId("workflow-edit-btn-design-mockup-build"),
    ).toHaveTextContent("Open in editor");
    expect(
      within(blueprintCard).queryByTestId("workflow-delete-btn-design-mockup-build"),
    ).not.toBeInTheDocument();

    // Invalid workflow card shows diagnostic badge and disables Run
    const brokenCard = screen.getByTestId("workflow-card-broken-pipeline");
    expect(
      within(brokenCard).getByTestId("workflow-invalid-badge-broken-pipeline"),
    ).toHaveTextContent("Invalid");
    expect(
      within(brokenCard).getByText(/L14: Shell check step requires/),
    ).toBeInTheDocument();
    expect(
      within(brokenCard).getByTestId("workflow-run-btn-broken-pipeline"),
    ).toBeDisabled();

    // Zero native <select> elements per AGENTS.md
    expect(container.querySelectorAll("select")).toHaveLength(0);
  });

  it("shows binding policy badges and marks non-portable repo workflows for review", () => {
    const workflows: WorkflowSummary[] = sampleWorkflows.map((wf) =>
      wf.slug === "feature-ship"
        ? {
            ...wf,
            bindingPolicy: "fallback",
            diagnostics: [
              {
                path: "roles.reviewer.agentConnectionId",
                line: 9,
                severity: "warning",
                code: "NON_PORTABLE_AGENT_ID",
                message:
                  "UUID pin '11111111-2222-4333-8444-555555555555' pins a local agent connection; use agentKind/agentName.",
              },
            ],
          }
        : wf,
    );
    const { container } = renderControlled({ workflows });

    const featureCard = screen.getByTestId("workflow-card-feature-ship");
    const policyBadge = within(featureCard).getByTestId(
      "workflow-policy-badge-feature-ship",
    );
    expect(policyBadge).toHaveTextContent("Fallback bindings");
    expect(policyBadge).toHaveAttribute("data-policy", "fallback");
    expect(
      within(featureCard).getByTestId("workflow-needs-review-badge-feature-ship"),
    ).toHaveTextContent("Needs review");
    const warning = within(featureCard).getByTestId(
      "workflow-needs-review-warning-feature-ship",
    );
    expect(warning).toHaveTextContent(/UUID pin/);
    expect(warning).toHaveTextContent(/Make portable/);
    expect(featureCard.querySelectorAll("button button")).toHaveLength(0);

    const workspaceCard = screen.getByTestId("workflow-card-ci-auto-healer");
    expect(
      within(workspaceCard).getByTestId("workflow-policy-badge-ci-auto-healer"),
    ).toHaveTextContent("Strict bindings");
    expect(
      within(workspaceCard).queryByTestId(
        "workflow-needs-review-badge-ci-auto-healer",
      ),
    ).not.toBeInTheDocument();
    expect(container.querySelectorAll("select")).toHaveLength(0);
  });

  it("shows a right-edge scroll fade on the category strip only when categories overflow", () => {
    renderControlled();
    const strip = screen.getByTestId("workflow-library-category-strip");
    expect(strip.className).not.toContain("helix-scroll-mask-fade-right");

    Object.defineProperty(strip, "scrollWidth", {
      value: 900,
      configurable: true,
    });
    Object.defineProperty(strip, "clientWidth", {
      value: 390,
      configurable: true,
    });
    fireEvent.scroll(strip);
    expect(strip.className).toContain("helix-scroll-mask-fade-right");
  });

  it("filters workflows accurately by source tab, category pill, and search query, with clear-filters recovery", () => {
    renderControlled();

    // Source tab: Workspace
    fireEvent.click(screen.getByTestId("workflow-tab-workspace"));
    expect(screen.getByTestId("workflow-card-ci-auto-healer")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-card-feature-ship")).not.toBeInTheDocument();

    // Source tab: Blueprints
    fireEvent.click(screen.getByTestId("workflow-tab-builtin"));
    expect(screen.getByTestId("workflow-card-design-mockup-build")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-card-ci-auto-healer")).not.toBeInTheDocument();

    // Back to All, filter by Category: PR & Review
    fireEvent.click(screen.getByTestId("workflow-tab-all"));
    fireEvent.click(screen.getByTestId("workflow-category-review"));
    expect(screen.getByTestId("workflow-card-pr-review-fix")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-card-feature-ship")).not.toBeInTheDocument();

    // Category: Ops
    fireEvent.click(screen.getByTestId("workflow-category-ops"));
    expect(screen.getByTestId("workflow-card-ci-auto-healer")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-card-pr-review-fix")).not.toBeInTheDocument();

    // Category: QA
    fireEvent.click(screen.getByTestId("workflow-category-qa"));
    expect(screen.getByTestId("workflow-card-design-mockup-build")).toBeInTheDocument();

    // Category: All + Search by description / stage / path
    fireEvent.click(screen.getByTestId("workflow-category-all"));
    const searchInput = screen.getByTestId("workflow-library-search");
    fireEvent.change(searchInput, { target: { value: "worktrees" } });
    expect(screen.getByTestId("workflow-card-feature-ship")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-card-pr-review-fix")).not.toBeInTheDocument();

    // Non-matching search shows empty matches + Clear filters button
    fireEvent.change(searchInput, { target: { value: "nonexistent-xyz" } });
    expect(screen.getByTestId("workflow-library-no-matches")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-library-clear-filters-btn"));
    expect(screen.getByTestId("workflow-card-feature-ship")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-card-design-mockup-build")).toBeInTheDocument();
  });

  it("shows a filtered result indicator when category or search narrows the list and clears it", () => {
    renderControlled();
    expect(
      screen.queryByTestId("workflow-library-filtered-indicator"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workflow-category-review"));
    expect(
      screen.getByTestId("workflow-library-filtered-indicator"),
    ).toHaveTextContent("Showing 1 of 5");

    fireEvent.click(screen.getByTestId("workflow-category-all"));
    const search = screen.getByTestId("workflow-library-search");
    fireEvent.change(search, { target: { value: "worktrees" } });
    expect(
      screen.getByTestId("workflow-library-filtered-indicator"),
    ).toHaveTextContent("Showing 1 of 5");

    fireEvent.click(
      within(screen.getByTestId("workflow-library-filtered-indicator")).getByRole(
        "button",
      ),
    );
    expect(
      screen.queryByTestId("workflow-library-filtered-indicator"),
    ).not.toBeInTheDocument();
    expect(search).toHaveValue("");
  });

  it("keeps the mobile category dropdown in sync with the desktop chips", () => {
    renderControlled();
    const mobileSelect = screen.getByTestId("workflow-library-category-select");
    fireEvent.click(mobileSelect);
    const listbox = document.querySelector(
      '[data-searchable-select-popover="true"] [role="listbox"]',
    ) as HTMLElement | null;
    expect(listbox).not.toBeNull();
    fireEvent.click(within(listbox!).getByText("PR & Review"));
    expect(screen.getByTestId("workflow-category-review")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("workflow-card-pr-review-fix")).toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-library-filtered-indicator"),
    ).toHaveTextContent("Showing 1 of 5");
  });

  it("renders the project selector without a redundant popover heading or title suffix", () => {
    renderControlled({ projects: sampleProjects, onSelectProject: vi.fn() });
    expect(
      screen.getByRole("heading", { name: "Workflow Library" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /helix-acp/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-library-project-select"),
    ).toHaveTextContent("helix-acp");

    fireEvent.click(screen.getByTestId("workflow-library-project-select"));
    const popover = document.querySelector(
      '[data-searchable-select-popover="true"]',
    ) as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover).not.toHaveTextContent("Workflow Library");
    expect(popover).not.toHaveTextContent("Project");
    expect(within(popover!).getByText("All projects")).toBeInTheDocument();
  });

  it("rebalances the mobile header: title + New on row 1, project selector + labeled AI/Import actions on row 2", () => {
    const restoreMatchMedia = mockNarrowViewport(true);
    try {
      const onNewWorkflow = vi.fn();
      const onGenerateWithAi = vi.fn();
      renderControlled({
        projects: sampleProjects,
        onSelectProject: vi.fn(),
        onNewWorkflow,
        onGenerateWithAi,
      });

      const header = screen.getByTestId("workflow-library-header");
      const title = within(header).getByRole("heading", {
        name: "Workflow Library",
      });
      const newBtn = screen.getByTestId("workflow-library-new-btn");
      const aiBtn = screen.getByTestId("workflow-library-generate-ai-btn");
      const importBtn = screen.getByTestId("workflow-library-import-btn");
      const projectSelect = screen.getByTestId(
        "workflow-library-project-select",
      );

      const row1 = title.parentElement as HTMLElement;
      const row2 = projectSelect.parentElement?.parentElement as HTMLElement;
      expect(row1).toContainElement(newBtn);
      expect(row1).not.toContainElement(projectSelect);
      expect(row1).not.toContainElement(aiBtn);
      expect(row2).toContainElement(projectSelect);
      expect(row2).toContainElement(aiBtn);
      expect(row2).toContainElement(importBtn);
      expect(row2).not.toContainElement(title);
      expect(row2).not.toContainElement(newBtn);

      // Mobile actions keep compact but human-readable labels.
      expect(aiBtn).toHaveTextContent(/^AI$/);
      expect(aiBtn).toHaveAttribute("aria-label", "Generate with AI");
      expect(importBtn).toHaveTextContent(/^Import$/);
      expect(importBtn).toHaveAttribute("aria-label", "Import YAML");
      expect(newBtn).toHaveTextContent(/^New$/);

      fireEvent.click(aiBtn);
      expect(onGenerateWithAi).toHaveBeenCalledTimes(1);
      fireEvent.click(importBtn);
      expect(screen.getByTestId("workflow-import-modal")).toBeInTheDocument();
      fireEvent.click(newBtn);
      expect(onNewWorkflow).toHaveBeenCalledTimes(1);
    } finally {
      restoreMatchMedia();
    }
  });

  it("keeps guided DAG metadata but drops the redundant Strict DAG chip", () => {
    renderControlled();
    const featureCard = screen.getByTestId("workflow-card-feature-ship");
    expect(within(featureCard).queryByText("Strict DAG")).not.toBeInTheDocument();
    const guidedCard = screen.getByTestId("workflow-card-ci-auto-healer");
    expect(within(guidedCard).getByText("Guided DAG")).toBeInTheDocument();
  });

  it("floats success feedback and auto-dismisses it after four seconds", async () => {
    mockApi.getWorkflow.mockResolvedValue({
      summary: sampleWorkflows[0],
      rawContent: "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      definition: null,
    } satisfies WorkflowRecord);
    renderControlled();
    vi.useFakeTimers();
    try {
      openCardMenu("feature-ship");
      fireEvent.click(screen.getByTestId("workflow-copy-btn-feature-ship"));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const banner = screen.getByTestId("workflow-library-feedback");
      expect(banner).toHaveTextContent(/Copied YAML/);
      expect(banner.className).toContain("fixed");
      expect(banner.className).not.toContain("shrink-0");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(
        screen.queryByTestId("workflow-library-feedback"),
      ).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wires + New Workflow, Edit workflow / Open in editor, and Run callbacks", () => {
    const { props } = renderControlled();

    fireEvent.click(screen.getByTestId("workflow-library-new-btn"));
    expect(props.onNewWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("workflow-edit-btn-feature-ship"));
    expect(props.onEditWorkflow).toHaveBeenCalledWith(sampleWorkflows[0]);

    fireEvent.click(screen.getByTestId("workflow-edit-btn-design-mockup-build"));
    expect(props.onEditWorkflow).toHaveBeenCalledWith(sampleWorkflows[3]);

    fireEvent.click(screen.getByTestId("workflow-run-btn-feature-ship"));
    expect(props.onRunWorkflow).toHaveBeenCalledWith(sampleWorkflows[0]);
  });

  it("opens the editor from the card surface and the single visible Edit workflow button (click + Enter/Space)", async () => {
    const user = userEvent.setup();
    const onEditWorkflow = vi.fn();
    renderControlled({ onEditWorkflow });

    const featureCard = screen.getByTestId("workflow-card-feature-ship");
    const editButton = within(featureCard).getByTestId(
      "workflow-edit-btn-feature-ship",
    );
    expectAccessibleCardStructure(
      featureCard,
      editButton,
      "Edit workflow Feature Ship Pipeline",
      "Feature Ship Pipeline",
    );
    expect(featureCard.className).toContain("cursor-pointer");
    expect(featureCard.className).toContain("hover:border-");

    // Clicking non-interactive card content opens the editor exactly once.
    fireEvent.click(within(featureCard).getByText("Feature Ship Pipeline"));
    expect(onEditWorkflow).toHaveBeenCalledTimes(1);
    expect(onEditWorkflow).toHaveBeenLastCalledWith(sampleWorkflows[0]);

    // Clicking the card surface opens once; clicking the visible edit button does not double-fire.
    fireEvent.click(featureCard);
    expect(onEditWorkflow).toHaveBeenCalledTimes(2);
    fireEvent.click(editButton);
    expect(onEditWorkflow).toHaveBeenCalledTimes(3);
    expect(onEditWorkflow).toHaveBeenLastCalledWith(sampleWorkflows[0]);

    // Keyboard Enter/Space on the visible edit button opens the editor.
    editButton.focus();
    expect(editButton).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onEditWorkflow).toHaveBeenCalledTimes(4);
    await user.keyboard(" ");
    expect(onEditWorkflow).toHaveBeenCalledTimes(5);
    expect(onEditWorkflow).toHaveBeenLastCalledWith(sampleWorkflows[0]);

    // Read-only blueprint card keeps renamed label and remains openable from its surface.
    const blueprintCard = screen.getByTestId("workflow-card-design-mockup-build");
    const blueprintEditButton = within(blueprintCard).getByTestId(
      "workflow-edit-btn-design-mockup-build",
    );
    expectAccessibleCardStructure(
      blueprintCard,
      blueprintEditButton,
      "Open Design Mockup → Approval → Build in editor",
      "Design Mockup → Approval → Build",
    );
    expect(blueprintEditButton).toHaveTextContent("Open in editor");
    fireEvent.click(
      within(blueprintCard).getByText("Design Mockup → Approval → Build"),
    );
    expect(onEditWorkflow).toHaveBeenCalledTimes(6);
    expect(onEditWorkflow).toHaveBeenLastCalledWith(sampleWorkflows[3]);
    blueprintEditButton.focus();
    await user.keyboard("{Enter}");
    expect(onEditWorkflow).toHaveBeenCalledTimes(7);
    expect(onEditWorkflow).toHaveBeenLastCalledWith(sampleWorkflows[3]);
  });

  it("never lets inner card controls or their keyboard activation trigger the card edit handler", async () => {
    const onEditWorkflow = vi.fn();
    const onRunWorkflow = vi.fn();
    mockApi.getWorkflow.mockResolvedValue({
      summary: sampleWorkflows[0],
      rawContent: "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      definition: null,
    } satisfies WorkflowRecord);
    mockApi.forkWorkflow.mockResolvedValue({
      summary: sampleWorkflows[0],
      rawContent: "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      definition: null,
    } satisfies WorkflowRecord);
    mockApi.deleteWorkflow.mockResolvedValue(undefined);

    const { container } = renderControlled({ onEditWorkflow, onRunWorkflow });

    const featureCard = screen.getByTestId("workflow-card-feature-ship");
    expectAccessibleCardStructure(
      featureCard,
      within(featureCard).getByTestId("workflow-edit-btn-feature-ship"),
      "Edit workflow Feature Ship Pipeline",
      "Feature Ship Pipeline",
    );

    // Keyboard Enter/Space on directly visible footer buttons must not bubble into card activation
    for (const testId of [
      "workflow-edit-btn-feature-ship",
      "workflow-card-menu-btn-feature-ship",
      "workflow-run-btn-feature-ship",
    ]) {
      const innerButton = within(featureCard).getByTestId(testId);
      fireEvent.keyDown(innerButton, { key: "Enter" });
      fireEvent.keyDown(innerButton, { key: " " });
    }
    expect(onEditWorkflow).not.toHaveBeenCalled();

    // Secondary actions live in the portaled overflow menu. Opening it never opens the editor.
    openCardMenu("feature-ship");
    expect(onEditWorkflow).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("workflow-card-menu-feature-ship"),
    ).not.toBeInTheDocument();

    // Copy YAML runs its handler and closes the menu.
    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-copy-btn-feature-ship"));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      );
    });
    expect(
      screen.queryByTestId("workflow-card-menu-feature-ship"),
    ).not.toBeInTheDocument();

    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-fork-primary-btn-feature-ship"));
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledTimes(1);
    });
    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-duplicate-repo-btn-feature-ship"));
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(
      within(featureCard).getByTestId("workflow-run-btn-feature-ship"),
    );
    expect(onRunWorkflow).toHaveBeenCalledWith(sampleWorkflows[0]);
    expect(onEditWorkflow).not.toHaveBeenCalled();

    // Blueprint secondary fork action in the overflow menu also does not open the editor
    openCardMenu("design-mockup-build");
    fireEvent.click(
      screen.getByTestId("workflow-fork-workspace-btn-design-mockup-build"),
    );
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledTimes(3);
    });

    // Delete flow: menu item -> inline confirm cancel/confirm never edits
    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-feature-ship"));
    const confirmBar = screen.getByTestId(
      "workflow-delete-confirm-feature-ship",
    );
    // Clicking the confirmation surface itself must not open the editor either.
    fireEvent.click(confirmBar);
    expect(onEditWorkflow).not.toHaveBeenCalled();
    fireEvent.click(within(confirmBar).getByText("Cancel"));
    expect(
      screen.queryByTestId("workflow-delete-confirm-feature-ship"),
    ).not.toBeInTheDocument();
    expect(onEditWorkflow).not.toHaveBeenCalled();

    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-feature-ship"));
    const confirmBtn = screen.getByTestId(
      "workflow-delete-confirm-btn-feature-ship",
    );
    fireEvent.keyDown(confirmBtn, { key: "Enter" });
    fireEvent.keyDown(confirmBtn, { key: " " });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(mockApi.deleteWorkflow).toHaveBeenCalledWith(
        "repo:feature-ship",
        "proj-1",
      );
    });
    expect(onEditWorkflow).not.toHaveBeenCalled();

    // Disabled Run button (invalid workflow) must never open the editor
    const brokenCard = screen.getByTestId("workflow-card-broken-pipeline");
    const disabledRun = within(brokenCard).getByTestId(
      "workflow-run-btn-broken-pipeline",
    );
    expect(disabledRun).toBeDisabled();
    fireEvent.click(disabledRun);
    fireEvent.keyDown(disabledRun, { key: "Enter" });
    expect(onEditWorkflow).not.toHaveBeenCalled();

    // Inner edit button itself still invokes onEditWorkflow exactly once (no double-fire)
    const innerEditBtn = within(featureCard).getByTestId(
      "workflow-edit-btn-feature-ship",
    );
    fireEvent.click(innerEditBtn);
    expect(onEditWorkflow).toHaveBeenCalledTimes(1);
    expect(onEditWorkflow).toHaveBeenCalledWith(sampleWorkflows[0]);

    // Zero native <select> and zero nested <button> controls
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.querySelectorAll("button button")).toHaveLength(0);
  });

  it("fetches and copies workflow YAML to clipboard via Copy YAML", async () => {
    mockApi.getWorkflow.mockResolvedValue({
      summary: sampleWorkflows[0],
      rawContent: "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      definition: null,
    } satisfies WorkflowRecord);

    renderControlled();
    openCardMenu("feature-ship");

    fireEvent.click(screen.getByTestId("workflow-copy-btn-feature-ship"));

    await waitFor(() => {
      expect(mockApi.getWorkflow).toHaveBeenCalledWith("repo:feature-ship", "proj-1");
      expect(writeTextMock).toHaveBeenCalledWith(
        "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      );
    });

    expect(screen.getByTestId("workflow-library-feedback")).toHaveTextContent(
      /Copied YAML/,
    );
  });

  it("supports Fork to Repo, Promote to Repo, and Fork to Workspace actions", async () => {
    const forkedRecord: WorkflowRecord = {
      summary: {
        ...sampleWorkflows[2],
        workflowId: "repo:ci-auto-healer",
        sourceKind: "repo",
        projectId: "proj-1",
        relativePath: ".helix/workflows/ci-auto-healer.yaml",
      },
      rawContent: "apiVersion: helix.workflow/v1\nid: ci-auto-healer\n",
      definition: null,
    };
    mockApi.forkWorkflow.mockResolvedValue(forkedRecord);

    const onWorkflowForked = vi.fn();
    const onRefresh = vi.fn();
    renderControlled({ onWorkflowForked, onRefresh });

    // Workspace workflow displays Promote to Repo when hasGitProject is true
    openCardMenu("ci-auto-healer");
    const promoteBtn = screen.getByTestId("workflow-fork-primary-btn-ci-auto-healer");
    expect(promoteBtn).toHaveTextContent("Promote to Repo");
    fireEvent.click(promoteBtn);

    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledWith({
        sourceWorkflowId: "workspace:ci-auto-healer",
        targetScope: "repo",
        projectId: "proj-1",
      });
      expect(onWorkflowForked).toHaveBeenCalledWith(forkedRecord, "repo");
      expect(onRefresh).toHaveBeenCalled();
    });

    expect(screen.getByTestId("workflow-library-feedback")).toHaveTextContent(
      "Forked CI Failure Auto-Healer to .helix/workflows/",
    );

    // Secondary Fork to Workspace action on Blueprint lives in the overflow menu
    openCardMenu("design-mockup-build");
    fireEvent.click(
      screen.getByTestId("workflow-fork-workspace-btn-design-mockup-build"),
    );

    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledWith({
        sourceWorkflowId: "builtin:design-mockup-build",
        targetScope: "workspace",
        projectId: "proj-1",
      });
    });
  });

  it("adds a source suffix to a Blueprint forked into Repo so the copy and source stay distinguishable", async () => {
    const blueprint = sampleWorkflows[3];
    const forkedSummary: WorkflowSummary = {
      ...blueprint,
      workflowId: "repo:design-mockup-build",
      sourceKind: "repo",
      isReadOnly: false,
      projectId: "proj-1",
      relativePath: ".helix/workflows/design-mockup-build.yaml",
    };
    mockApi.listWorkflows
      .mockResolvedValueOnce([blueprint])
      .mockResolvedValueOnce([forkedSummary, blueprint]);
    mockApi.forkWorkflow.mockResolvedValue({
      summary: forkedSummary,
      rawContent: "apiVersion: helix.workflow/v1\nid: design-mockup-build\n",
      definition: null,
    } satisfies WorkflowRecord);

    render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        hasGitProject={true}
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    await screen.findByTestId("workflow-card-design-mockup-build");
    expect(
      screen.getByRole("heading", { name: "Design Mockup → Approval → Build" }),
    ).toBeInTheDocument();

    openCardMenu("design-mockup-build");
    fireEvent.click(
      screen.getByTestId("workflow-fork-primary-btn-design-mockup-build"),
    );

    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: "Design Mockup → Approval → Build (Repo)",
        }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("heading", {
        name: "Design Mockup → Approval → Build (Blueprint)",
      }),
    ).toBeInTheDocument();
  });

  it("falls back to Fork to Workspace as primary fork button when no git project is active", () => {
    renderControlled({ hasGitProject: false, projectId: null, projectName: null });

    openCardMenu("design-mockup-build");
    const forkBtn = screen.getByTestId("workflow-fork-primary-btn-design-mockup-build");
    expect(forkBtn).toHaveTextContent("Fork to Workspace");
  });

  it("requires inline confirmation before deleting non-readonly workflows", async () => {
    mockApi.deleteWorkflow.mockResolvedValue(undefined);
    const onWorkflowDeleted = vi.fn();
    const onRefresh = vi.fn();
    renderControlled({ onWorkflowDeleted, onRefresh });

    openCardMenu("pr-review-fix");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-pr-review-fix"));
    const confirmBar = screen.getByTestId("workflow-delete-confirm-pr-review-fix");
    expect(confirmBar).toHaveTextContent('Delete "PR Review & Fix Loop"?');

    // Cancel dismisses without deleting
    fireEvent.click(within(confirmBar).getByText("Cancel"));
    expect(mockApi.deleteWorkflow).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("workflow-delete-confirm-pr-review-fix"),
    ).not.toBeInTheDocument();

    // Open again and confirm delete
    openCardMenu("pr-review-fix");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-pr-review-fix"));
    fireEvent.click(
      screen.getByTestId("workflow-delete-confirm-btn-pr-review-fix"),
    );

    await waitFor(() => {
      expect(mockApi.deleteWorkflow).toHaveBeenCalledWith(
        "repo:pr-review-fix",
        "proj-1",
      );
      expect(onWorkflowDeleted).toHaveBeenCalledWith(sampleWorkflows[1]);
      expect(onRefresh).toHaveBeenCalled();
    });

    expect(screen.getByTestId("workflow-library-feedback")).toHaveTextContent(
      "Deleted workflow PR Review & Fix Loop",
    );
  });

  it("disambiguates same-named workflows across sources and keeps the source suffix in delete feedback", async () => {
    mockApi.deleteWorkflow.mockResolvedValue(undefined);
    const workspaceCopy: WorkflowSummary = {
      ...sampleWorkflows[0],
      workflowId: "workspace:feature-ship",
      slug: "feature-ship-workspace",
      sourceKind: "workspace",
      projectId: null,
      relativePath: null,
    };
    renderControlled({ workflows: [sampleWorkflows[0], workspaceCopy] });

    expect(
      screen.getByRole("heading", { name: "Feature Ship Pipeline (Repo)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Feature Ship Pipeline (Workspace)" }),
    ).toBeInTheDocument();

    openCardMenu("feature-ship-workspace");
    fireEvent.click(
      screen.getByTestId("workflow-delete-btn-feature-ship-workspace"),
    );
    expect(
      screen.getByTestId("workflow-delete-confirm-feature-ship-workspace"),
    ).toHaveTextContent(
      'Delete "Feature Ship Pipeline (Workspace)"? This cannot be undone.',
    );
    fireEvent.click(
      screen.getByTestId("workflow-delete-confirm-btn-feature-ship-workspace"),
    );

    await waitFor(() => {
      expect(mockApi.deleteWorkflow).toHaveBeenCalledWith(
        "workspace:feature-ship",
        "proj-1",
      );
    });
    expect(screen.getByTestId("workflow-library-feedback")).toHaveTextContent(
      "Deleted workflow Feature Ship Pipeline (Workspace)",
    );
  });

  it("imports workflow YAML via hidden file input and via the Import YAML paste modal", async () => {
    const { props } = renderControlled();

    // 1. Direct file input upload
    const fileInput = screen.getByTestId("workflow-import-file-input");
    const yamlContent =
      "apiVersion: helix.workflow/v1\nid: custom-deploy\nname: Custom Deploy\n";
    const file = new File([yamlContent], "Custom-Deploy.yaml", {
      type: "text/yaml",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(props.onImportYaml).toHaveBeenCalledWith(
        yamlContent,
        "custom-deploy",
      );
    });

    // 2. Import modal paste flow
    fireEvent.click(screen.getByTestId("workflow-library-import-btn"));
    expect(screen.getByTestId("workflow-import-modal")).toBeInTheDocument();

    // Empty submit is disabled until content is pasted or loaded.
    const submitBtn = screen.getByTestId("workflow-import-submit-btn");
    expect(submitBtn).toBeDisabled();
    fireEvent.click(submitBtn);
    expect(
      screen.queryByText("Paste or load workflow content before continuing."),
    ).not.toBeInTheDocument();

    const pastedYaml =
      "apiVersion: helix.workflow/v1\nid: nightly-audit\nname: Nightly Audit\n";
    fireEvent.change(screen.getByTestId("workflow-import-textarea"), {
      target: { value: pastedYaml },
    });
    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);

    expect(props.onImportYaml).toHaveBeenCalledWith(pastedYaml, "nightly-audit");
    expect(
      screen.queryByTestId("workflow-import-modal"),
    ).not.toBeInTheDocument();
  });

  it("self-loads via listWorkflows when uncontrolled, handles error + retry, and renders empty state", async () => {
    mockApi.listWorkflows
      .mockRejectedValueOnce(new Error("RPC connection lost"))
      .mockResolvedValueOnce([]);

    render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workflow-library-error")).toHaveTextContent(
        "RPC connection lost",
      );
    });
    const errorPanel = screen.getByTestId("workflow-library-error");
    expect(errorPanel).toBeInTheDocument();
    expect(errorPanel).toHaveTextContent("Couldn't load workflows");
    expect(
      within(errorPanel).getByTestId("workflow-library-retry-btn"),
    ).toBeInTheDocument();
    // Error recovery panel replaces the blank canvas (not a lone top alert bar).
    expect(
      within(errorPanel).getByRole("heading", {
        name: "Couldn't load workflows",
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workflow-library-retry-btn"));

    await waitFor(() => {
      expect(mockApi.listWorkflows).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("workflow-library-empty")).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("workflow-library-empty-new-btn"),
    ).toHaveTextContent("New Workflow");
  });

  it("renders SearchableConfigSelect (no native select) when multiple projects are provided", () => {
    const onSelectProject = vi.fn();
    const { container } = renderControlled({
      projects: sampleProjects,
      onSelectProject,
    });

    expect(container.querySelectorAll("select")).toHaveLength(0);
    const selectTrigger = screen.getByTestId("workflow-library-project-select");
    expect(selectTrigger).toBeInTheDocument();
  });

  it("loads All scope with allProjects and renders repo project attribution badges", async () => {
    const cloudWorkflow: WorkflowSummary = {
      ...sampleWorkflows[0],
      workflowId: "repo:proj-2:cloud-deploy",
      slug: "cloud-deploy",
      name: "Cloud Deploy Pipeline",
      projectId: "proj-2",
      relativePath: ".helix/workflows/cloud-deploy.yaml",
    };
    mockApi.listWorkflows.mockResolvedValue([
      ...sampleWorkflows,
      cloudWorkflow,
    ]);
    const onSelectProject = vi.fn();

    render(
      <WorkflowLibraryView
        projectId={null}
        projects={sampleProjects}
        onSelectProject={onSelectProject}
        hasGitProject={false}
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mockApi.listWorkflows).toHaveBeenCalledWith(null, {
        allProjects: true,
      });
    });
    expect(
      await screen.findByTestId("workflow-card-project-feature-ship"),
    ).toHaveTextContent("helix-acp");
    expect(
      screen.getByTestId("workflow-card-project-feature-ship"),
    ).toHaveAttribute("data-project-id", "proj-1");
    expect(
      screen.getByTestId("workflow-card-project-cloud-deploy"),
    ).toHaveTextContent("helix-docs");
    expect(
      screen.getByTestId("workflow-card-project-cloud-deploy"),
    ).toHaveAttribute("data-project-id", "proj-2");
    // Workspace and builtin cards never show a project attribution badge.
    expect(
      screen.queryByTestId("workflow-card-project-ci-auto-healer"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-card-project-design-mockup-build"),
    ).not.toBeInTheDocument();
    // All scope title has no project suffix.
    expect(
      screen.getByRole("heading", { name: "Workflow Library" }),
    ).toBeInTheDocument();
  });

  it("always includes an All choice in the library project selector and selects projects or All", () => {
    const onSelectProject = vi.fn();
    renderControlled({ projects: sampleProjects, onSelectProject });

    fireEvent.click(screen.getByTestId("workflow-library-project-select"));
    const listbox = document.querySelector(
      '[data-searchable-select-popover="true"] [role="listbox"]',
    ) as HTMLElement | null;
    expect(listbox).not.toBeNull();
    fireEvent.click(within(listbox!).getByText("All projects"));
    expect(onSelectProject).toHaveBeenCalledWith(null);

    fireEvent.click(screen.getByTestId("workflow-library-project-select"));
    const listbox2 = document.querySelector(
      '[data-searchable-select-popover="true"] [role="listbox"]',
    ) as HTMLElement | null;
    fireEvent.click(within(listbox2!).getByText("helix-docs"));
    expect(onSelectProject).toHaveBeenCalledWith("proj-2");
  });

  it("uses each card's own project for copy, fork, and delete in All scope", async () => {
    const cloudWorkflow: WorkflowSummary = {
      ...sampleWorkflows[0],
      workflowId: "repo:proj-2:cloud-deploy",
      slug: "cloud-deploy",
      name: "Cloud Deploy Pipeline",
      projectId: "proj-2",
      relativePath: ".helix/workflows/cloud-deploy.yaml",
    };
    mockApi.getWorkflow.mockResolvedValue({
      summary: cloudWorkflow,
      rawContent: "apiVersion: helix.workflow/v1\nid: cloud-deploy\n",
      definition: null,
    } satisfies WorkflowRecord);
    mockApi.forkWorkflow.mockResolvedValue({
      summary: cloudWorkflow,
      rawContent: "apiVersion: helix.workflow/v1\nid: cloud-deploy\n",
      definition: null,
    } satisfies WorkflowRecord);
    mockApi.deleteWorkflow.mockResolvedValue(undefined);

    renderControlled({
      projectId: null,
      projectName: null,
      projects: sampleProjects,
      workflows: [...sampleWorkflows, cloudWorkflow],
      hasGitProject: true,
    });

    openCardMenu("cloud-deploy");
    fireEvent.click(screen.getByTestId("workflow-copy-btn-cloud-deploy"));
    await waitFor(() => {
      expect(mockApi.getWorkflow).toHaveBeenCalledWith(
        "repo:proj-2:cloud-deploy",
        "proj-2",
      );
    });

    openCardMenu("cloud-deploy");
    fireEvent.click(
      screen.getByTestId("workflow-fork-primary-btn-cloud-deploy"),
    );
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledWith({
        sourceWorkflowId: "repo:proj-2:cloud-deploy",
        targetScope: "workspace",
        projectId: "proj-2",
      });
    });
    expect(screen.getByTestId("workflow-card-project-cloud-deploy")).toHaveTextContent(
      "helix-docs",
    );

    openCardMenu("cloud-deploy");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-cloud-deploy"));
    fireEvent.click(screen.getByTestId("workflow-delete-confirm-btn-cloud-deploy"));
    await waitFor(() => {
      expect(mockApi.deleteWorkflow).toHaveBeenCalledWith(
        "repo:proj-2:cloud-deploy",
        "proj-2",
      );
    });
  });

  it("shows Fork to Workspace + Duplicate in Repo on Repo cards and preserves projectId when forking Repo -> Workspace", async () => {
    const forkedRecord: WorkflowRecord = {
      summary: {
        ...sampleWorkflows[0],
        workflowId: "workspace:feature-ship",
        sourceKind: "workspace",
        projectId: null,
        relativePath: null,
      },
      rawContent: "apiVersion: helix.workflow/v1\nid: feature-ship\n",
      definition: null,
    };
    mockApi.forkWorkflow.mockResolvedValue(forkedRecord);

    renderControlled();

    openCardMenu("feature-ship");
    const primaryBtn = screen.getByTestId(
      "workflow-fork-primary-btn-feature-ship",
    );
    expect(primaryBtn).toHaveTextContent("Fork to Workspace");

    const duplicateBtn = screen.getByTestId(
      "workflow-duplicate-repo-btn-feature-ship",
    );
    expect(duplicateBtn).toHaveTextContent("Duplicate in Repo");

    fireEvent.click(primaryBtn);
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenCalledWith({
        sourceWorkflowId: "repo:feature-ship",
        targetScope: "workspace",
        projectId: "proj-1",
      });
    });

    openCardMenu("feature-ship");
    fireEvent.click(screen.getByTestId("workflow-duplicate-repo-btn-feature-ship"));
    await waitFor(() => {
      expect(mockApi.forkWorkflow).toHaveBeenLastCalledWith({
        sourceWorkflowId: "repo:feature-ship",
        targetScope: "repo",
        projectId: "proj-1",
      });
    });
  });

  it("ignores stale listWorkflows responses and resets delete/feedback state when projectId changes", async () => {
    let resolveFirst!: (val: WorkflowSummary[]) => void;
    let resolveSecond!: (val: WorkflowSummary[]) => void;
    mockApi.listWorkflows
      .mockImplementationOnce(
        () =>
          new Promise<WorkflowSummary[]>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<WorkflowSummary[]>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { rerender } = render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    // Switch project before first request finishes
    rerender(
      <WorkflowLibraryView
        projectId="proj-2"
        projectName="helix-docs"
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    // Second request resolves first with proj-2 workflow
    resolveSecond([sampleWorkflows[2]]);
    await waitFor(() => {
      expect(
        screen.getByTestId("workflow-card-ci-auto-healer"),
      ).toBeInTheDocument();
    });

    // Stale first request resolves later -> MUST NOT overwrite proj-2 list
    resolveFirst([sampleWorkflows[0]]);
    await waitFor(() => {
      expect(
        screen.getByTestId("workflow-card-ci-auto-healer"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("workflow-card-feature-ship"),
      ).not.toBeInTheDocument();
    });

    // Open delete confirm on proj-2, then switch project -> confirmation resets
    openCardMenu("ci-auto-healer");
    fireEvent.click(screen.getByTestId("workflow-delete-btn-ci-auto-healer"));
    expect(
      screen.getByTestId("workflow-delete-confirm-ci-auto-healer"),
    ).toBeInTheDocument();

    mockApi.listWorkflows.mockResolvedValueOnce([sampleWorkflows[2]]);
    rerender(
      <WorkflowLibraryView
        projectId="proj-3"
        projectName="helix-other"
        onNewWorkflow={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("workflow-delete-confirm-ci-auto-healer"),
      ).not.toBeInTheDocument();
    });
  });

  it("renders Generate with AI CTA in header and a single New Workflow CTA in the empty state", () => {
    const onGenerateWithAi = vi.fn();
    const onNewWorkflow = vi.fn();
    const { container, rerender } = render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        hasGitProject={true}
        workflows={sampleWorkflows}
        onNewWorkflow={onNewWorkflow}
        onGenerateWithAi={onGenerateWithAi}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    const headerAiBtn = screen.getByTestId("workflow-library-generate-ai-btn");
    expect(headerAiBtn).toHaveTextContent("Generate with AI");
    expect(headerAiBtn).toHaveAttribute("aria-label", "Generate with AI");
    fireEvent.click(headerAiBtn);
    expect(onGenerateWithAi).toHaveBeenCalledTimes(1);
    expect(onNewWorkflow).not.toHaveBeenCalled();

    // Zero native <select> and zero nested <button> elements
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.querySelectorAll("button button")).toHaveLength(0);

    // Empty state exposes only the primary New Workflow CTA and does not
    // duplicate the full set of header actions.
    rerender(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        hasGitProject={true}
        workflows={[]}
        onNewWorkflow={onNewWorkflow}
        onGenerateWithAi={onGenerateWithAi}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    const emptyNewBtn = screen.getByTestId("workflow-library-empty-new-btn");
    expect(emptyNewBtn).toHaveTextContent("New Workflow");
    expect(
      screen.queryByTestId("workflow-library-empty-generate-ai-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-library-empty").querySelectorAll("button"),
    ).toHaveLength(1);
    fireEvent.click(emptyNewBtn);
    expect(onNewWorkflow).toHaveBeenCalledTimes(1);
    expect(onGenerateWithAi).toHaveBeenCalledTimes(1);
  });

  it("keeps every workflow card button inside the card right edge at 390px mobile width", () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: MOBILE_VIEWPORT_WIDTH,
    });

    try {
      const { container } = render(
        <WorkflowLibraryView
          projectId="proj-1"
          projectName="helix-acp"
          hasGitProject={true}
          workflows={sampleWorkflows}
          onNewWorkflow={vi.fn()}
          onGenerateWithAi={vi.fn()}
          onEditWorkflow={vi.fn()}
          onRunWorkflow={vi.fn()}
          onImportYaml={vi.fn()}
        />,
      );

      const cards = Array.from(
        container.querySelectorAll<HTMLElement>(
          'article[data-testid^="workflow-card-"]',
        ),
      );
      expect(cards.length).toBeGreaterThan(0);

      for (const card of cards) {
        const cardId = card.dataset.testid ?? "";

        // Structural contract for < 640px: stack the provenance path above the
        // actions row, let the actions wrapper take (and shrink within) the card
        // width, and wrap its buttons instead of locking it with `shrink-0`.
        for (const path of Array.from(
          card.querySelectorAll<HTMLElement>('[data-testid^="workflow-path-"]'),
        )) {
          const row = path.parentElement as HTMLElement;
          const actions = path.nextElementSibling as HTMLElement;
          expect(actions?.tagName, `${cardId} footer actions wrapper`).toBe("DIV");

          expect(row.className, `${cardId} footer row stacks on mobile`).toContain(
            "flex-col",
          );
          expect(row.className, `${cardId} footer row returns to horizontal on sm`).toContain(
            "sm:flex-row",
          );
          expect(row.className, `${cardId} footer row can shrink`).toContain(
            "min-w-0",
          );

          expect(path.className, `${cardId} path spans mobile width`).toContain(
            "w-full",
          );
          expect(path.className, `${cardId} path grows on sm`).toContain(
            "sm:flex-1",
          );
          expect(path.className, `${cardId} path can truncate`).toContain(
            "min-w-0",
          );
          expect(path.className, `${cardId} path no longer pins 140px on mobile`).not.toContain(
            "min-w-[140px]",
          );

          expect(
            actions.className,
            `${cardId} actions wrapper stays a single row`,
          ).not.toContain("flex-wrap");
          expect(actions.className, `${cardId} actions wrapper spans mobile width`).toContain(
            "w-full",
          );
          expect(actions.className, `${cardId} actions wrapper auto width on sm`).toContain(
            "sm:w-auto",
          );
          expect(actions.className, `${cardId} actions wrapper can shrink`).toContain(
            "min-w-0",
          );
          expect(actions.className, `${cardId} actions wrapper must not be locked`).not.toMatch(
            /(?:^|\s)(?:sm:)?(?:shrink-0|flex-none)(?:\s|$)/,
          );
        }

        const { cardRight, rects } = simulateFooterButtonRectsAtMobile(card);
        const buttons = Array.from(card.querySelectorAll<HTMLElement>("button"));
        expect(buttons.length, `${cardId} buttons`).toBeGreaterThan(0);
        for (const button of buttons) {
          const rect = rects.get(button);
          expect(
            rect,
            `${cardId} measured ${button.dataset.testid ?? button.textContent?.trim()}`,
          ).toBeDefined();
          expect(
            rect!.right,
            `${cardId} ${button.dataset.testid ?? "button"} right edge ${rect!.right} overflows card right edge ${cardRight}`,
          ).toBeLessThanOrEqual(cardRight);
          expect(rect!.right).toBeLessThanOrEqual(MOBILE_VIEWPORT_WIDTH);
        }
      }
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("bounds the full-height root so the inner workflow list is the scroll container", () => {
    render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        hasGitProject={true}
        workflows={sampleWorkflows}
        onNewWorkflow={vi.fn()}
        onGenerateWithAi={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    const root = screen.getByTestId("workflow-library-view");
    // App mounts this view directly inside <main className="flex-1 min-h-0
    // overflow-hidden relative">, which is not a flex container. `flex-1` is
    // inert there, so without `h-full` the root grows to its content height
    // and <main>'s overflow-hidden clips the list with nothing to scroll.
    expect(root.className).toContain("h-full");
    expect(root.className).toContain("min-h-0");
    expect(root.className).toContain("flex-col");
    expect(root.className).toContain("overflow-hidden");

    const scroll = screen.getByTestId("workflow-library-scroll");
    expect(scroll).not.toBe(root);
    expect(root.contains(scroll)).toBe(true);
    expect(scroll.className).toContain("flex-1");
    expect(scroll.className).toContain("min-h-0");
    expect(scroll.className).toContain("overflow-y-auto");
    expect(scroll.className).toContain("overflow-x-hidden");

    const grid = screen.getByTestId("workflow-library-grid");
    expect(scroll.contains(grid)).toBe(true);
  });

  it("renders workflow surfaces and stage tones with semantic theme tokens", () => {
    const { container } = render(
      <WorkflowLibraryView
        projectId="proj-1"
        projectName="helix-acp"
        hasGitProject={true}
        workflows={sampleWorkflows}
        onNewWorkflow={vi.fn()}
        onGenerateWithAi={vi.fn()}
        onEditWorkflow={vi.fn()}
        onRunWorkflow={vi.fn()}
        onImportYaml={vi.fn()}
      />,
    );

    const newBtn = screen.getByTestId("workflow-library-new-btn");
    expect(newBtn.className).toContain("bg-primary");
    expect(newBtn.className).toContain("text-primary-foreground");

    const runBtn = screen.getByTestId("workflow-run-btn-feature-ship");
    expect(runBtn.className).toContain("bg-primary");
    expect(runBtn.className).toContain("text-primary-foreground");

    const card = screen.getByTestId("workflow-card-feature-ship");
    expect(card.className).toContain("bg-card");
    expect(card.className).not.toMatch(/dark:bg-\[#/);

    const gatePill = container.querySelector(
      '[data-pipeline-node-tone="gate"]',
    );
    expect(gatePill?.className).toContain("bg-warning/12");
    const checkPill = container.querySelector(
      '[data-pipeline-node-tone="check"]',
    );
    expect(checkPill?.className).toContain("bg-success/12");

    for (const el of Array.from(container.querySelectorAll("[class]"))) {
      const className =
        typeof el.className === "string"
          ? el.className
          : el.getAttribute("class") ?? "";
      expect(className).not.toMatch(
        /#[0-9a-fA-F]{3,8}\b|dark:bg-\[#|dark:border-\[#|dark:text-\[#/,
      );
    }
  });
});
