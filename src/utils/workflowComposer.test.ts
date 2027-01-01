import { describe, expect, it } from "vitest";
import type { Project, WorkflowSummary } from "../types";
import {
  buildInitialWorkflowInputs,
  collectWorkflowLaunchInputs,
  deriveWorkflowRunTitle,
  filterWorkflowsForPicker,
  findPrimaryWorkflowInput,
  formatWorkflowPipelineSummary,
  getSecondaryWorkflowInputs,
  resolveComposerWorkflowListScope,
  resolveWorkflowLaunchProject,
  resolveWorkflowProjectName,
  validateWorkflowInputs,
  WORKFLOW_RUN_TITLE_MAX_CHARS,
} from "./workflowComposer";

function makeWorkflow(overrides: Partial<WorkflowSummary> = {}): WorkflowSummary {
  return {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship Pipeline",
    description: "Spec -> Gate -> Parallel Impl -> Check -> Loop -> PR",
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
    hasUncommittedChanges: false,
    stageCount: 6,
    stepCount: 8,
    agentCount: 4,
    checkCount: 2,
    gateCount: 1,
    loopCount: 1,
    valid: true,
    diagnostics: [],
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
      include_ui: {
        type: "boolean",
        label: "UI Changes",
        default: true,
        required: false,
      },
      retries: {
        type: "number",
        label: "Max Passes",
        required: false,
      },
      goal: {
        type: "text",
        label: "Feature Requirements",
        placeholder: "Describe requirements...",
        required: true,
        primary: true,
      },
    },
    stages: [
      { id: "design", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
      { id: "spec_gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
      {
        id: "implement",
        name: "Parallel Impl",
        stepCount: 2,
        stepKinds: ["agent", "agent"],
      },
      { id: "verify", name: "Check", stepCount: 2, stepKinds: ["check", "check"] },
      { id: "quality_loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "ship", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ],
    ...overrides,
  };
}

describe("workflowComposer", () => {
  it("finds primary text/string input and returns secondary inputs in order", () => {
    const wf = makeWorkflow();
    const primary = findPrimaryWorkflowInput(wf);
    expect(primary?.key).toBe("goal");
    expect(primary?.spec.type).toBe("text");

    const secondary = getSecondaryWorkflowInputs(wf);
    expect(secondary.map(([k]) => k)).toEqual([
      "issue",
      "branch",
      "gate",
      "include_ui",
      "retries",
    ]);

    expect(findPrimaryWorkflowInput(null)).toBeNull();
    expect(getSecondaryWorkflowInputs(undefined)).toEqual([]);

    const noPrimary = makeWorkflow({
      inputs: {
        issue: { type: "string", required: true },
        flag: { type: "boolean", primary: true }, // non-text/string primary ignored
      },
    });
    expect(findPrimaryWorkflowInput(noPrimary)).toBeNull();
    expect(getSecondaryWorkflowInputs(noPrimary).map(([k]) => k)).toEqual([
      "issue",
      "flag",
    ]);
  });

  it("builds initial input values from defaults with clean boolean/number/string fallbacks", () => {
    const wf = makeWorkflow({
      inputs: {
        issue: { type: "string", default: "#364", required: true },
        title: { type: "string", required: true },
        include_ui: { type: "boolean", default: true },
        dry_run: { type: "boolean" },
        passes: { type: "number", default: 3 },
        port: { type: "number", default: "8080" },
        optional_num: { type: "number" },
        branch: { type: "enum", default: "main", values: ["main", "develop"] },
      },
    });

    expect(buildInitialWorkflowInputs(wf)).toEqual({
      issue: "#364",
      title: "",
      include_ui: true,
      dry_run: false,
      passes: 3,
      port: 8080,
      optional_num: "",
      branch: "main",
    });

    expect(buildInitialWorkflowInputs(null)).toEqual({});
  });

  it("validates required secondary inputs and primary textarea separately", () => {
    const wf = makeWorkflow({
      inputs: {
        issue: { type: "string", required: true },
        branch: { type: "enum", required: true, values: ["main", "develop"] },
        max_workers: { type: "number", required: true },
        include_ui: { type: "boolean", required: true },
        notes: { type: "string", required: false },
        goal: { type: "text", required: true, primary: true },
      },
    });

    const invalid = validateWorkflowInputs(
      wf,
      {
        issue: "   ",
        branch: "main",
        max_workers: "",
        include_ui: false,
      },
      "   ",
    );
    expect(invalid).toEqual({
      valid: false,
      missingKeys: ["issue", "max_workers"],
      missingPrimary: true,
    });

    // Zero is a valid number; false is a valid boolean
    const valid = validateWorkflowInputs(
      wf,
      {
        issue: "#364",
        branch: "main",
        max_workers: 0,
        include_ui: false,
      },
      "Ship composer workflow chips",
    );
    expect(valid).toEqual({
      valid: true,
      missingKeys: [],
      missingPrimary: false,
    });

    expect(validateWorkflowInputs(null, {}, "")).toEqual({
      valid: true,
      missingKeys: [],
      missingPrimary: false,
    });
  });

  it("collects typed launch inputs with primary textarea binding and numeric coercion", () => {
    const wf = makeWorkflow();
    const payload = collectWorkflowLaunchInputs(
      wf,
      {
        issue: " #364 ",
        branch: "main",
        gate: "Before PR",
        include_ui: true,
        retries: "3",
      },
      "  Ship workflow chips  ",
    );

    expect(payload).toEqual({
      issue: "#364",
      branch: "main",
      gate: "Before PR",
      include_ui: true,
      retries: 3,
      goal: "Ship workflow chips",
    });
  });

  it("formats concise inline pipeline summaries from stage previews or count fallback", () => {
    const featureShip = makeWorkflow();
    expect(formatWorkflowPipelineSummary(featureShip)).toBe(
      "Spec → Gate → 2|| Impl → Check → Loop(3) → PR",
    );

    const releaseCut = makeWorkflow({
      stages: [
        { id: "changelog", name: "Changelog", stepCount: 1, stepKinds: ["agent"] },
        {
          id: "build",
          name: "3-OS Build",
          stepCount: 3,
          stepKinds: ["agent", "agent", "agent"],
        },
        {
          id: "gate",
          name: "Go/No-Go Gate",
          stepCount: 1,
          stepKinds: ["human_gate"],
        },
        { id: "tag", name: "Tag", stepCount: 1, stepKinds: ["agent"] },
      ],
    });
    expect(formatWorkflowPipelineSummary(releaseCut)).toBe(
      "Changelog → 3-OS Build → Go/No-Go Gate → Tag",
    );

    const fallback = makeWorkflow({
      stages: [],
      stageCount: 4,
      gateCount: 1,
      checkCount: 2,
      loopCount: 1,
    });
    expect(formatWorkflowPipelineSummary(fallback)).toBe(
      "4 stages · 1 gate · 2 checks · 1 loop",
    );
  });

  it("ranks workflows by exact, prefix, word-prefix, substring, description, and fuzzy match", () => {
    const workflows: WorkflowSummary[] = [
      makeWorkflow({
        workflowId: "repo:feature-ship",
        slug: "feature-ship",
        name: "Feature Ship Pipeline",
        category: "shipping",
        description: "End-to-end issue shipping with parallel workers",
      }),
      makeWorkflow({
        workflowId: "repo:pr-review-fix",
        slug: "pr-review-fix",
        name: "PR Review & Fix Loop",
        category: "review",
        description: "Fetch PR diff and fix blocking findings",
      }),
      makeWorkflow({
        workflowId: "repo:bug-repro-fix",
        slug: "bug-repro-fix",
        name: "Bug Repro → Fix → Verify",
        category: "debugging",
        description: "Triage bug with failing reproduction test",
      }),
      makeWorkflow({
        workflowId: "workspace:release-cut",
        slug: "release-cut",
        name: "Release Cut & Smoke Test",
        category: "release",
        description: "Multi-OS build and Go/No-Go release gate",
      }),
    ];

    expect(filterWorkflowsForPicker(workflows, "").map((w) => w.slug)).toEqual([
      "feature-ship",
      "pr-review-fix",
      "bug-repro-fix",
      "release-cut",
    ]);

    // Prefix on slug
    expect(
      filterWorkflowsForPicker(workflows, "feat").map((w) => w.slug),
    ).toEqual(["feature-ship"]);

    // Word prefix ("fix") matches both review-fix and bug-repro-fix in order
    expect(
      filterWorkflowsForPicker(workflows, "fix").map((w) => w.slug),
    ).toEqual(["pr-review-fix", "bug-repro-fix"]);

    // Category match
    expect(
      filterWorkflowsForPicker(workflows, "debugging").map((w) => w.slug),
    ).toEqual(["bug-repro-fix"]);

    // Description match
    expect(
      filterWorkflowsForPicker(workflows, "multi-os").map((w) => w.slug),
    ).toEqual(["release-cut"]);

    // Fuzzy subsequence match ("fsp" -> Feature Ship Pipeline)
    expect(
      filterWorkflowsForPicker(workflows, "fsp").map((w) => w.slug),
    ).toEqual(["feature-ship"]);

    expect(filterWorkflowsForPicker(workflows, "zzzz-nonexistent")).toEqual([]);
  });

  it("resolves composer workflow list scope for Workspace Captain, project Captain, and regular sessions", () => {
    expect(
      resolveComposerWorkflowListScope({
        isWorkspaceCaptain: true,
        sessionProjectId: null,
      }),
    ).toEqual({ projectId: null, allProjects: true });

    expect(
      resolveComposerWorkflowListScope({
        isWorkspaceCaptain: false,
        sessionProjectId: "proj-helix",
      }),
    ).toEqual({ projectId: "proj-helix", allProjects: false });

    expect(
      resolveComposerWorkflowListScope({
        isWorkspaceCaptain: false,
        sessionProjectId: null,
      }),
    ).toEqual({ projectId: null, allProjects: false });
  });

  describe("project attribution and launch resolution", () => {
    const projects: Project[] = [
      {
        id: "proj-a",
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
        id: "proj-b",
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

    it("resolves repo workflow project names and returns null for workspace/builtin/missing", () => {
      const repoB = makeWorkflow({
        workflowId: "repo:proj-b:skyward-release",
        slug: "skyward-release",
        projectId: "proj-b",
        sourceKind: "repo",
      });
      expect(resolveWorkflowProjectName(repoB, projects)).toBe(
        "Skyward Salvage",
      );
      expect(
        resolveWorkflowProjectName(
          makeWorkflow({ sourceKind: "workspace", projectId: "proj-b" }),
          projects,
        ),
      ).toBeNull();
      expect(
        resolveWorkflowProjectName(
          makeWorkflow({ sourceKind: "builtin", projectId: "proj-b" }),
          projects,
        ),
      ).toBeNull();
      expect(
        resolveWorkflowProjectName(
          makeWorkflow({
            sourceKind: "repo",
            projectId: "proj-unknown",
          }),
          projects,
        ),
      ).toBeNull();
    });

    it("launches repo workflows against their own project even with a dispatch override", () => {
      const repoB = makeWorkflow({
        workflowId: "repo:proj-b:skyward-release",
        slug: "skyward-release",
        projectId: "proj-b",
        sourceKind: "repo",
      });
      expect(
        resolveWorkflowLaunchProject({
          workflow: repoB,
          dispatchProjectId: "proj-a",
          sessionProjectId: "proj-a",
          projects,
        }),
      ).toEqual({
        projectId: "proj-b",
        workingDir: "C:/dev/skyward-salvage",
        projectName: "Skyward Salvage",
      });
    });

    it("uses dispatch then session project for builtin/workspace workflows and falls back to owning project last", () => {
      const builtin = makeWorkflow({
        sourceKind: "builtin",
        projectId: null,
      });
      expect(
        resolveWorkflowLaunchProject({
          workflow: builtin,
          dispatchProjectId: "proj-b",
          sessionProjectId: "proj-a",
          projects,
        }).projectId,
      ).toBe("proj-b");
      expect(
        resolveWorkflowLaunchProject({
          workflow: builtin,
          sessionProjectId: "proj-a",
          projects,
        }).projectId,
      ).toBe("proj-a");

      const workspaceScoped = makeWorkflow({
        workflowId: "workspace:row-1",
        sourceKind: "workspace",
        projectId: "proj-b",
      });
      expect(
        resolveWorkflowLaunchProject({
          workflow: workspaceScoped,
          dispatchProjectId: null,
          sessionProjectId: null,
          projects,
        }),
      ).toEqual({
        projectId: "proj-b",
        workingDir: "C:/dev/skyward-salvage",
        projectName: "Skyward Salvage",
      });
      expect(
        resolveWorkflowLaunchProject({
          workflow: workspaceScoped,
          dispatchProjectId: "proj-a",
          sessionProjectId: null,
          projects,
        }).projectId,
      ).toBe("proj-a");
      expect(
        resolveWorkflowLaunchProject({
          workflow: makeWorkflow({
            sourceKind: "repo",
            projectId: "proj-missing",
          }),
          projects,
        }),
      ).toEqual({ projectId: "proj-missing", workingDir: null, projectName: null });
    });

    it("matches repo workflows by project name only when projects are provided", () => {
      const workflows = [
        makeWorkflow({
          workflowId: "repo:proj-a:deploy",
          slug: "deploy",
          name: "Deploy Pipeline",
          projectId: "proj-a",
          description: "Generic deployment",
        }),
        makeWorkflow({
          workflowId: "repo:proj-b:cloud-deploy",
          slug: "cloud-deploy",
          name: "Cloud Release",
          projectId: "proj-b",
          description: "Generic deployment",
        }),
      ];
      expect(filterWorkflowsForPicker(workflows, "sky").map((w) => w.slug)).toEqual(
        [],
      );
      expect(
        filterWorkflowsForPicker(workflows, "sky", projects).map((w) => w.slug),
      ).toEqual(["cloud-deploy"]);
      expect(
        filterWorkflowsForPicker(workflows, "skyward", projects).map((w) => w.slug),
      ).toEqual(["cloud-deploy"]);
      expect(
        filterWorkflowsForPicker(workflows, "deploy", projects).map((w) => w.slug),
      ).toEqual(["deploy", "cloud-deploy"]);
    });
  });

  describe("deriveWorkflowRunTitle", () => {
    it("prefers the primary input fragment over required secondary inputs", () => {
      const wf = makeWorkflow();
      expect(
        deriveWorkflowRunTitle(wf, {
          issue: "#370",
          goal: "Ship the workflow in a child workstream",
        }),
      ).toBe("Feature Ship Pipeline: Ship the workflow in a child workstr…");
      expect(
        deriveWorkflowRunTitle(wf, { issue: "#370", goal: "Build title helper" }),
      ).toBe("Feature Ship Pipeline: Build title helper");
    });

    it("uses goalOverride ahead of primary input and required inputs", () => {
      const wf = makeWorkflow();
      expect(
        deriveWorkflowRunTitle(
          wf,
          { issue: "#370", goal: "Primary goal" },
          { goalOverride: "  Override   goal. " },
        ),
      ).toBe("Feature Ship Pipeline: Override goal");
      expect(
        deriveWorkflowRunTitle(
          wf,
          { issue: "#370", goal: "Primary goal" },
          { goalOverride: "   " },
        ),
      ).toBe("Feature Ship Pipeline: Primary goal");
    });

    it("falls back to the first required string or text input and ignores booleans and numbers", () => {
      const wf = makeWorkflow({
        name: "Runtime Check Flow",
        inputs: {
          a_flag: { type: "boolean", required: true },
          b_count: { type: "number", required: true },
          c_tag: { type: "string", label: "Build Tag", required: true },
          d_notes: { type: "text", required: true },
        },
      });
      expect(
        deriveWorkflowRunTitle(wf, {
          a_flag: true,
          b_count: 3,
          c_tag: "mcp-e2e",
          d_notes: "Later",
        }),
      ).toBe("Runtime Check Flow: mcp-e2e");
    });

    it("returns the generic Workflow fallback when no inputs or values exist", () => {
      expect(deriveWorkflowRunTitle(makeWorkflow({ inputs: {} }), {})).toBe(
        "Workflow: Feature Ship Pipeline",
      );
      expect(deriveWorkflowRunTitle(null, null)).toBe("Workflow: Workflow");
      const emptyValues = makeWorkflow({
        name: "Empty Flow",
        inputs: {
          flag: { type: "boolean", required: true },
          count: { type: "number", required: true },
          note: { type: "string", required: true },
        },
      });
      expect(
        deriveWorkflowRunTitle(emptyValues, {
          flag: true,
          count: 4,
          note: "   ",
        }),
      ).toBe("Workflow: Empty Flow");
    });

    it("normalizes whitespace, quotes, and trailing punctuation in the fragment", () => {
      const wf = makeWorkflow({
        inputs: { goal: { type: "text", primary: true } },
      });
      expect(
        deriveWorkflowRunTitle(wf, {
          goal: '  "Ship\n  the\tworkflow."  ',
        }),
      ).toBe("Feature Ship Pipeline: Ship the workflow");
      expect(
        deriveWorkflowRunTitle(wf, { goal: "`  Fix   the   loop  `" }),
      ).toBe("Feature Ship Pipeline: Fix the loop");
      expect(
        deriveWorkflowRunTitle(wf, { goal: "'Tag release.,:;'" }),
      ).toBe("Feature Ship Pipeline: Tag release");
    });

    it("uses primary or required defaults when supplied values are absent", () => {
      const primaryDefault = makeWorkflow({
        inputs: {
          goal: {
            type: "text",
            primary: true,
            default: "Default primary goal",
          },
        },
      });
      expect(deriveWorkflowRunTitle(primaryDefault, {})).toBe(
        "Feature Ship Pipeline: Default primary goal",
      );
      expect(deriveWorkflowRunTitle(primaryDefault, { goal: "   " })).toBe(
        "Feature Ship Pipeline: Default primary goal",
      );

      const requiredDefault = makeWorkflow({
        name: "Deploy Flow",
        inputs: {
          version: { type: "string", required: true, default: "v0.4.0" },
        },
      });
      expect(deriveWorkflowRunTitle(requiredDefault, {})).toBe(
        "Deploy Flow: v0.4.0",
      );
    });

    it("skips bracketed and internal fragment values", () => {
      const wf = makeWorkflow({
        name: "Internal Guard",
        inputs: {
          goal: { type: "text", primary: true },
          note: { type: "string", required: true },
        },
      });
      expect(
        deriveWorkflowRunTitle(wf, {
          goal: "[Host Environment]",
          note: "Helix 0-Token Wakeups",
        }),
      ).toBe("Workflow: Internal Guard");
    });

    it("truncates to 60 code points with the ellipsis inside the budget", () => {
      expect(
        "Feature Ship Pipeline: Ship the workflow in a child workstr…".length,
      ).toBe(60);
      const wf = makeWorkflow({
        inputs: { goal: { type: "text", primary: true } },
      });
      const emojiGoal = "🚀".repeat(80);
      const title = deriveWorkflowRunTitle(wf, { goal: emojiGoal });
      expect([...title].length).toBe(WORKFLOW_RUN_TITLE_MAX_CHARS);
      expect(title.endsWith("…")).toBe(true);
      expect([...title][WORKFLOW_RUN_TITLE_MAX_CHARS - 2]).toBe("🚀");
      const ascii = deriveWorkflowRunTitle(wf, { goal: "a".repeat(120) });
      expect([...ascii].length).toBe(60);
      expect(ascii.endsWith("…")).toBe(true);
      expect(
        deriveWorkflowRunTitle(
          makeWorkflow({
            name: "N".repeat(50),
            inputs: { goal: { type: "text", primary: true } },
          }),
          { goal: "Ship it" },
        ),
      ).toBe(`${"N".repeat(50)}: Ship it`);
    });

    it("falls back to Workflow: {name} truncated when the name leaves too little fragment budget", () => {
      const longName = "Q".repeat(70);
      const wf = makeWorkflow({
        name: longName,
        inputs: { goal: { type: "text", primary: true } },
      });
      const title = deriveWorkflowRunTitle(wf, { goal: "Ship it" });
      expect(title).toBe(`Workflow: ${"Q".repeat(49)}…`);
      expect([...title].length).toBe(WORKFLOW_RUN_TITLE_MAX_CHARS);
      expect(title).not.toContain("Ship it");

      const overBudget = "N".repeat(51);
      expect(
        deriveWorkflowRunTitle(
          makeWorkflow({
            name: overBudget,
            inputs: { goal: { type: "text", primary: true } },
          }),
          { goal: "Ship it" },
        ),
      ).toBe(`Workflow: ${"N".repeat(49)}…`);
    });

    it("falls back to the workflowId tail when the workflow name is blank or missing", () => {
      expect(
        deriveWorkflowRunTitle(
          { name: "  ", inputs: {} },
          {},
          { workflowId: "repo:p2:release-cut" },
        ),
      ).toBe("Workflow: release-cut");
      expect(
        deriveWorkflowRunTitle(null, null, {
          workflowId: "repo:p2:skyward-release",
        }),
      ).toBe("Workflow: skyward-release");
    });
  });
});
