import { describe, expect, it } from "vitest";
import type { WorkflowSummary } from "../types";
import {
  buildInitialWorkflowInputs,
  collectWorkflowLaunchInputs,
  filterWorkflowsForPicker,
  findPrimaryWorkflowInput,
  formatWorkflowPipelineSummary,
  getSecondaryWorkflowInputs,
  validateWorkflowInputs,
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
});
