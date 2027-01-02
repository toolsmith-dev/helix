import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

function parseRequestedPort() {
  const eqArg = process.argv.find((a) => a.startsWith("--port="));
  const portArgIdx = process.argv.indexOf("--port");
  const raw =
    eqArg !== undefined
      ? eqArg.slice("--port=".length)
      : portArgIdx !== -1 && process.argv[portArgIdx + 1] !== undefined
        ? process.argv[portArgIdx + 1]
        : process.env.QA_PORT !== undefined && process.env.QA_PORT !== ""
          ? process.env.QA_PORT
          : process.env.PORT !== undefined && process.env.PORT !== ""
            ? process.env.PORT
            : "4177";
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    console.error(
      `Invalid port "${raw}". Expected an integer between 0 and 65535.`,
    );
    process.exit(1);
  }
  return parsed;
}

const REQUESTED_PORT = parseRequestedPort();

function parseRequestedScenario() {
  const eqArg = process.argv.find((a) => a.startsWith("--scenario="));
  const idx = process.argv.indexOf("--scenario");
  const raw =
    eqArg !== undefined
      ? eqArg.slice("--scenario=".length)
      : idx !== -1 && process.argv[idx + 1] !== undefined
        ? process.argv[idx + 1]
        : process.env.QA_SCENARIO !== undefined && process.env.QA_SCENARIO !== ""
          ? process.env.QA_SCENARIO
          : "default";
  return String(raw).trim().toLowerCase() || "default";
}

const SCENARIO = parseRequestedScenario();
const IS_CAPTAIN_WORKFLOW = SCENARIO === "captain-workflow";
const IS_INTERRUPTED_RECOVERY = SCENARIO === "interrupted-recovery";
const IS_LIVE_CONTEXT_SWITCH = SCENARIO === "live-context-switch";
const IS_LIVE_OVERVIEW = SCENARIO === "live-overview";
let boundPort = REQUESTED_PORT;
const DIST_DIR = fileURLToPath(new URL("../dist", import.meta.url));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

const nowMs = Date.now();
const nowIso = new Date(nowMs).toISOString();
const twoHoursAgoIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
const threeDaysAgoIso = new Date(nowMs - 3 * 24 * 60 * 60 * 1000).toISOString();
const fourteenDaysAgoIso = new Date(
  nowMs - 14 * 24 * 60 * 60 * 1000,
).toISOString();

let uiSettings = {
  uiMode: "advanced",
  onboardingCompleted: false,
  maxConcurrentLocalWorkstreams: 3,
  resourceGuardMaxRamPercent: 85,
  resourceGuardMaxCpuPercent: 90,
  autoCleanupMergedWorktrees: true,
  lowDiskSpaceWarningGb: 15,
  autoResumeInterruptedSessions: false,
};

let interruptedSessionsList = IS_INTERRUPTED_RECOVERY
  ? [
      {
        sessionId: "ws-1",
        title: "Refactor auth middleware",
        projectId: "proj-1",
        projectName: "helix-acp",
        parentSessionId: "cap-1",
        sessionKind: "standard",
        worktreeBranch: "feat/auth-middleware",
        completionError: "Interrupted by app restart or crash",
        interruptedTurnCount: 1,
        lastInterruptedAt: new Date(Date.now() - 120_000).toISOString(),
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
        crashLoopBlocked: false,
      },
      {
        sessionId: "ws-3",
        title: "Investigate flaky SQLite lock test",
        projectId: "proj-2",
        projectName: "cloud-workers",
        parentSessionId: "cap-1",
        sessionKind: "standard",
        worktreeBranch: "fix/sqlite-busy-timeout",
        completionError: "Interrupted by app restart or crash",
        interruptedTurnCount: 3,
        lastInterruptedAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
        crashLoopBlocked: true,
      },
    ]
  : [];

const GIB = 1024 * 1024 * 1024;
let mockHostFreeDiskBytes = Math.round(12.4 * GIB);
let mockWorktreeItems = [
  {
    projectId: "proj-1",
    projectName: "helix-acp",
    workingDir: "C:\\dev\\helix-acp",
    path: "C:\\dev\\helix-acp\\.helix-worktrees\\feat-contrast-polish",
    branch: "feat/contrast-polish",
    sizeBytes: Math.round(1.9 * GIB),
    isDirty: false,
    isMerged: true,
    hasUnpushedCommits: false,
    sessionId: "ws-2",
    sessionTitle: "Fix dark mode contrast",
    canClean: true,
  },
  {
    projectId: "proj-2",
    projectName: "cloud-workers",
    workingDir: "C:\\dev\\cloud-workers",
    path: "C:\\dev\\cloud-workers\\.helix-worktrees\\feat-otel-export",
    branch: "feat/otel-export",
    sizeBytes: Math.round(1.2 * GIB),
    isDirty: false,
    isMerged: true,
    hasUnpushedCommits: false,
    sessionId: "ws-4",
    sessionTitle: "Add telemetry exporter",
    canClean: true,
  },
  {
    projectId: "proj-1",
    projectName: "helix-acp",
    workingDir: "C:\\dev\\helix-acp",
    path: "C:\\dev\\helix-acp\\.helix-worktrees\\fix-pr-59-review",
    branch: "fix/pr-59-review",
    sizeBytes: Math.round(1.1 * GIB),
    isDirty: true,
    isMerged: false,
    hasUnpushedCommits: true,
    sessionId: "ws-1",
    sessionTitle: "Review PR #59",
    canClean: false,
  },
];

function buildMockWorktreeStorageSummary() {
  const projectMap = new Map();
  let totalSizeBytes = 0;
  let cleanableCount = 0;
  let cleanableSizeBytes = 0;
  for (const wt of mockWorktreeItems) {
    totalSizeBytes += wt.sizeBytes;
    if (wt.canClean) {
      cleanableCount += 1;
      cleanableSizeBytes += wt.sizeBytes;
    }
    const existing = projectMap.get(wt.projectId) || {
      projectId: wt.projectId,
      projectName: wt.projectName,
      workingDir: wt.workingDir,
      sizeBytes: 0,
      worktreeCount: 0,
      cleanableCount: 0,
      cleanableSizeBytes: 0,
    };
    existing.sizeBytes += wt.sizeBytes;
    existing.worktreeCount += 1;
    if (wt.canClean) {
      existing.cleanableCount += 1;
      existing.cleanableSizeBytes += wt.sizeBytes;
    }
    projectMap.set(wt.projectId, existing);
  }
  const thresholdGb =
    typeof uiSettings.lowDiskSpaceWarningGb === "number"
      ? uiSettings.lowDiskSpaceWarningGb
      : 15;
  const lowDiskWarning =
    thresholdGb > 0 && mockHostFreeDiskBytes < thresholdGb * GIB;
  return {
    totalSizeBytes,
    worktreeCount: mockWorktreeItems.length,
    cleanableCount,
    cleanableSizeBytes,
    hostFreeDiskBytes: mockHostFreeDiskBytes,
    lowDiskSpaceWarningGb: thresholdGb,
    lowDiskWarning,
    projects: Array.from(projectMap.values()),
    worktrees: mockWorktreeItems.map(({ workingDir: _wd, ...rest }) => rest),
  };
}

let projects = [
  {
    id: "proj-1",
    name: "helix-acp",
    description: "Helix ACP desktop & web harness",
    instructions: "",
    working_dir: "C:\\dev\\helix-acp",
    default_agent_connection_id: "agent-claude",
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    accent_color: "#6366f1",
    pinned: true,
    sort_order: 0,
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "proj-2",
    name: "cloud-workers",
    description: "Distributed remote worker nodes",
    instructions: "",
    working_dir: "C:\\dev\\cloud-workers",
    default_agent_connection_id: "agent-claude",
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    accent_color: "#10b981",
    pinned: false,
    sort_order: 1,
    created_at: nowIso,
    updated_at: nowIso,
  },
];

let teamPresets = [
  {
    id: "preset-fullstack",
    name: "Full-Stack Squad",
    description: "End-to-end feature delivery with planning, implementation, tests, and review",
    project_id: "proj-1",
    roles_json: JSON.stringify([
      {
        role: "planner",
        label: "Planner",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Decompose the goal into a clear DAG of tasks.",
        enabled: true,
      },
      {
        role: "implementer",
        label: "Implementer",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Implement backend and frontend changes cleanly.",
        enabled: true,
      },
      {
        role: "tester",
        label: "Tester",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Run Vitest, typecheck, and Rust tests.",
        enabled: true,
      },
      {
        role: "reviewer",
        label: "Reviewer",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Audit edge cases, accessibility, and regressions.",
        enabled: true,
      },
    ]),
    max_parallel_workers: 3,
    max_retries: 10,
    auto_run_plan: false,
    auto_approve_workers: true,
    auto_merge_worktrees: true,
    is_default: false,
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "preset-security",
    name: "Security & Audit Team",
    description: "Focused audit team for auth, permissions, and dependency checks",
    project_id: "proj-1",
    roles_json: JSON.stringify([
      {
        role: "planner",
        label: "Threat Modeler",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Map trust boundaries and prioritize high-risk areas.",
        enabled: true,
      },
      {
        role: "reviewer",
        label: "Security Reviewer",
        agentConnectionId: "agent-claude",
        configOptions: {},
        instructions: "Review code for injection, auth bypass, and data leaks.",
        enabled: true,
      },
    ]),
    max_parallel_workers: 2,
    max_retries: 5,
    auto_run_plan: false,
    auto_approve_workers: true,
    auto_merge_worktrees: true,
    is_default: false,
    created_at: nowIso,
    updated_at: nowIso,
  },
];

let seededWorkflows = [
  {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship Pipeline",
    description:
      "Plan the feature, get human approval on the spec, implement in parallel worktrees, run automated checks, then review, fix, and open a PR.",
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
    team: {
      preset: "preset-fullstack",
      maxParallelWorkers: 3,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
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
      goal: {
        type: "text",
        label: "Feature Requirements",
        placeholder:
          "Describe the feature requirements, constraints, and acceptance criteria...",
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
      {
        id: "verify",
        name: "Check",
        stepCount: 2,
        stepKinds: ["check", "check"],
      },
      { id: "quality_loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "ship", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ],
    updatedAt: nowIso,
  },
  {
    workflowId: "repo:pr-review-fix",
    slug: "pr-review-fix",
    name: "PR Review & Fix Loop",
    description:
      "Fetch PR diff and comments, run parallel review lenses, iterate fixes up to 3 passes, and push verified updates.",
    category: "review",
    version: 1,
    mode: "strict",
    bindingPolicy: "fallback",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    filePath: "C:\\dev\\helix-acp\\.helix\\workflows\\pr-review-fix.yaml",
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
    team: {
      preset: "preset-security",
      maxParallelWorkers: 3,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      pr_number: {
        type: "string",
        label: "PR",
        placeholder: "#368",
        default: "#368",
        required: true,
      },
      branch: {
        type: "enum",
        label: "branch",
        default: "feat/wf",
        required: false,
        values: ["feat/wf", "main", "develop"],
      },
      max_passes: {
        type: "number",
        label: "passes",
        default: 3,
        required: false,
      },
      auto_push: {
        type: "boolean",
        label: "Auto Push",
        default: false,
        required: false,
      },
      focus: {
        type: "text",
        label: "Review Focus",
        placeholder: "Optional areas or review comments to prioritize...",
        required: false,
        primary: true,
      },
    },
    stages: [
      { id: "fetch_context", name: "Diff", stepCount: 1, stepKinds: ["check"] },
      {
        id: "parallel_review",
        name: "Parallel Review",
        stepCount: 3,
        stepKinds: ["agent", "agent", "agent"],
      },
      {
        id: "fix_loop",
        name: "Fix Loop(3)",
        stepCount: 1,
        stepKinds: ["loop"],
      },
      { id: "push_reply", name: "Push", stepCount: 1, stepKinds: ["agent"] },
    ],
    updatedAt: nowIso,
  },
  {
    workflowId: "repo:bug-repro-fix",
    slug: "bug-repro-fix",
    name: "Bug Repro → Fix → Verify",
    description:
      "Triage root cause, write a failing reproduction test verified by shell check, implement the fix, and verify the full test suite.",
    category: "debugging",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    filePath: "C:\\dev\\helix-acp\\.helix\\workflows\\bug-repro-fix.yaml",
    relativePath: ".helix/workflows/bug-repro-fix.yaml",
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 5,
    stepCount: 5,
    agentCount: 3,
    checkCount: 2,
    gateCount: 0,
    loopCount: 0,
    valid: true,
    diagnostics: [
      {
        path: "roles.reviewer.agentConnectionId",
        line: 12,
        severity: "warning",
        code: "NON_PORTABLE_AGENT_ID",
        message:
          "'a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d' pins a local agent connection UUID; use agentKind/agentName so the workflow is portable across machines",
      },
    ],
    team: {
      preset: "preset-fullstack",
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      issue: {
        type: "string",
        label: "issue",
        placeholder: "#359 or bug link",
        default: "#359",
        required: true,
      },
      branch: {
        type: "enum",
        label: "branch",
        default: "main",
        required: false,
        values: ["main", "release/v0.2"],
      },
      symptom: {
        type: "text",
        label: "Bug Symptom",
        placeholder:
          "Describe reproduction steps and expected vs. actual behavior...",
        required: true,
        primary: true,
      },
    },
    stages: [
      { id: "triage", name: "Triage", stepCount: 1, stepKinds: ["agent"] },
      {
        id: "repro_test",
        name: "Failing Test",
        stepCount: 1,
        stepKinds: ["agent"],
      },
      {
        id: "repro_check",
        name: "Repro Check",
        stepCount: 1,
        stepKinds: ["check"],
      },
      { id: "patch", name: "Patch", stepCount: 1, stepKinds: ["agent"] },
      {
        id: "verify_suite",
        name: "Suite Check",
        stepCount: 1,
        stepKinds: ["check"],
      },
    ],
    updatedAt: nowIso,
  },
  {
    workflowId: "workspace:release-cut",
    slug: "release-cut",
    name: "Release Cut & Smoke Test",
    description:
      "Generate changelog, run parallel 3-OS builds, pause at Go/No-Go release sign-off gate, and publish tagged artifacts.",
    category: "release",
    version: 1,
    mode: "strict",
    sourceKind: "workspace",
    format: "yaml",
    isReadOnly: false,
    projectId: null,
    filePath: null,
    relativePath: null,
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 4,
    stepCount: 6,
    agentCount: 4,
    checkCount: 1,
    gateCount: 1,
    loopCount: 0,
    valid: true,
    diagnostics: [],
    team: {
      preset: "preset-fullstack",
      maxParallelWorkers: 3,
      autoMergeWorktrees: true,
      autoApproveWorkers: false,
    },
    inputs: {
      version: {
        type: "string",
        label: "version",
        placeholder: "v0.9.4",
        default: "v0.9.4",
        required: true,
      },
      branch: {
        type: "enum",
        label: "branch",
        default: "release",
        required: true,
        values: ["release", "main"],
      },
      gate: {
        type: "enum",
        label: "gate",
        default: "Go / No-Go",
        required: false,
        values: ["Go / No-Go", "Auto Tag"],
      },
      notes: {
        type: "text",
        label: "Release Notes Context",
        placeholder: "Highlight key features or migration notes...",
        required: false,
        primary: true,
      },
    },
    stages: [
      { id: "changelog", name: "Changelog", stepCount: 1, stepKinds: ["agent"] },
      {
        id: "build_matrix",
        name: "3-OS Build",
        stepCount: 3,
        stepKinds: ["agent", "agent", "agent"],
      },
      {
        id: "go_no_go",
        name: "Go/No-Go Gate",
        stepCount: 1,
        stepKinds: ["human_gate"],
      },
      { id: "tag_publish", name: "Tag", stepCount: 1, stepKinds: ["agent"] },
    ],
    updatedAt: nowIso,
  },
  {
    workflowId: "workspace:ci-auto-healer",
    slug: "ci-auto-healer",
    name: "CI Failure Auto-Healer",
    description:
      "Pulls failing CI logs via shell check, separates flakes from regressions, patches & requests push approval.",
    category: "ops",
    version: 1,
    mode: "strict",
    sourceKind: "workspace",
    format: "yaml",
    isReadOnly: false,
    projectId: null,
    filePath: null,
    relativePath: null,
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 5,
    stepCount: 5,
    agentCount: 2,
    checkCount: 2,
    gateCount: 1,
    loopCount: 0,
    valid: true,
    diagnostics: [],
    team: {
      preset: "preset-fullstack",
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      run_url: {
        type: "string",
        label: "CI Run URL",
        placeholder: "Paste Actions run URL…",
        required: true,
      },
      notes: {
        type: "text",
        label: "Failure Context",
        placeholder: "Optional hints about flaky jobs or recent merges...",
        required: false,
        primary: true,
      },
    },
    stages: [
      { id: "pull_logs", name: "Logs", stepCount: 1, stepKinds: ["check"] },
      { id: "classify", name: "Classify", stepCount: 1, stepKinds: ["agent"] },
      { id: "patch", name: "Patch", stepCount: 1, stepKinds: ["agent"] },
      { id: "repro_check", name: "Repro", stepCount: 1, stepKinds: ["check"] },
      { id: "push_gate", name: "Push", stepCount: 1, stepKinds: ["human_gate"] },
    ],
    updatedAt: nowIso,
  },
  {
    workflowId: "repo:proj-2:cloud-deploy",
    slug: "cloud-deploy",
    name: "Cloud Deploy Pipeline",
    description:
      "Build the worker image, run remote smoke checks, and request release approval.",
    category: "release",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-2",
    filePath: "C:\\dev\\cloud-workers\\.helix\\workflows\\cloud-deploy.yaml",
    relativePath: ".helix/workflows/cloud-deploy.yaml",
    shadowedBy: null,
    hasUncommittedChanges: false,
    stageCount: 3,
    stepCount: 3,
    agentCount: 2,
    checkCount: 1,
    gateCount: 1,
    loopCount: 0,
    valid: true,
    diagnostics: [],
    team: {
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      goal: {
        type: "text",
        label: "Deploy Goal",
        placeholder: "Describe what to deploy...",
        required: true,
        primary: true,
      },
    },
    stages: [
      { id: "build_image", name: "Build Image", stepCount: 1, stepKinds: ["agent"] },
      { id: "remote_smoke", name: "Smoke Check", stepCount: 1, stepKinds: ["check"] },
      { id: "release_gate", name: "Release Gate", stepCount: 1, stepKinds: ["human_gate"] },
    ],
    updatedAt: nowIso,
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
    filePath: null,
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
    team: {
      preset: "preset-fullstack",
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      brief: {
        type: "text",
        label: "Design Brief",
        placeholder: "Describe the target screen, user flows, and visual constraints...",
        required: true,
        primary: true,
      },
      include_mobile: {
        type: "boolean",
        label: "Mobile 375px",
        default: true,
        required: false,
      },
    },
    stages: [
      { id: "mockup", name: "Mockup", stepCount: 1, stepKinds: ["agent"] },
      { id: "design_gate", name: "Design", stepCount: 1, stepKinds: ["human_gate"] },
      { id: "build_ui", name: "Build UI", stepCount: 1, stepKinds: ["agent"] },
      { id: "build_check", name: "Build", stepCount: 1, stepKinds: ["check"] },
      { id: "qa_loop", name: "QA(2)", stepCount: 1, stepKinds: ["loop"] },
    ],
    updatedAt: nowIso,
  },
];

function buildDefaultDefinitionForSummary(summary) {
  if (summary.slug === "feature-ship") {
    return {
      apiVersion: "helix.workflow/v1",
      id: summary.slug,
      name: summary.name,
      description: summary.description,
      version: summary.version ?? 1,
      category: summary.category ?? "shipping",
      mode: summary.mode ?? "strict",
      team: summary.team ?? {
        preset: "preset-fullstack",
        maxParallelWorkers: 2,
        autoMergeWorktrees: true,
        autoApproveWorkers: true,
      },
      inputs: summary.inputs ?? {},
      stages: [
        {
          id: "design",
          name: "Spec & Plan",
          steps: [
            {
              id: "spec",
              kind: "agent",
              title: "Architect · Spec & Plan",
              role: "architect",
              useWorktree: false,
              prompt:
                "Draft technical spec, file plan, and test matrix for ${{ inputs.issue }}:\n${{ inputs.goal }}",
              outputs: {
                plan_path: { type: "file_path", required: true },
                risk_level: {
                  type: "enum",
                  values: ["low", "medium", "high"],
                  required: true,
                },
              },
            },
          ],
        },
        {
          id: "spec_gate",
          name: "Sign-Off",
          steps: [
            {
              id: "approve_plan",
              kind: "human_gate",
              title: "Approve Plan",
              prompt:
                "Review the technical spec for ${{ inputs.issue }} before parallel implementation begins.",
              previewArtifacts: ["${{ steps.spec.outputs.plan_path }}"],
              actions: {
                approve: { label: "Approve & Build", next: "continue" },
                rework: { label: "Revise Plan", routeTo: "spec" },
                reject: { label: "Cancel Run", next: "cancel" },
              },
              timeoutHours: 48,
            },
          ],
        },
        {
          id: "implement",
          name: "Parallel Impl",
          steps: [
            {
              id: "impl_frontend",
              kind: "agent",
              title: "Frontend Impl",
              role: "frontend_engineer",
              when: "${{ inputs.include_ui == true }}",
              useWorktree: true,
              prompt:
                "Implement the frontend UI components and Vitest suite following ${{ steps.spec.outputs.plan_path }}.",
              outputs: {
                changed_files: { type: "string_array", required: true },
                screenshots: { type: "file_path_array", required: false },
              },
            },
            {
              id: "impl_backend",
              kind: "agent",
              title: "Backend Impl",
              role: "backend_engineer",
              useWorktree: true,
              targetNodeId: "node-server-linux",
              prompt:
                "Implement the backend API and Rust integration tests following ${{ steps.spec.outputs.plan_path }}.",
              outputs: {
                changed_files: { type: "string_array", required: true },
              },
            },
          ],
        },
        {
          id: "verify",
          name: "Auto Check",
          steps: [
            {
              id: "verify_suite",
              kind: "check",
              title: "Verify Build & Tests",
              command: "pnpm exec tsc --noEmit && pnpm test && cargo nextest run --workspace",
              expect: "exit_0",
              timeoutSeconds: 600,
              onFail: { routeTo: "impl_frontend", maxIterations: 3 },
            },
          ],
        },
        {
          id: "quality_loop",
          name: "Quality Loop",
          steps: [
            {
              id: "review_fix",
              kind: "loop",
              title: "Review ⇄ Fix Loop",
              maxIterations: 3,
              onExhausted: "human_gate",
              evaluator: {
                kind: "agent",
                role: "reviewer",
                useWorktree: false,
                skills: ["code-review"],
                prompt:
                  "Review the merged diff against ${{ steps.spec.outputs.plan_path }} and Shell Check report. Verify edge cases, Rust tests, and UI contrast.",
                outputs: {
                  verdict: {
                    type: "enum",
                    values: ["APPROVE", "NEEDS_FIX"],
                    required: true,
                  },
                  findings: { type: "string_array", required: false },
                },
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                useWorktree: true,
                targetNodeId: "node-server-linux",
                prompt:
                  "Patch all review findings in an isolated worktree (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):\n${{ loop.lastEvaluatorOutputs.findings }}",
              },
              postFixCheck: {
                kind: "check",
                title: "Post-Fix Build Check",
                command: "pnpm run build",
                expect: "exit_0",
                timeoutSeconds: 300,
              },
            },
          ],
        },
        {
          id: "ship",
          name: "Ship",
          steps: [
            {
              id: "open_pr",
              kind: "agent",
              title: "Open PR & Summary",
              role: "release_engineer",
              useWorktree: false,
              prompt:
                "Push branch, attach test report, and open PR closing ${{ inputs.issue }}.",
              outputs: {
                pr_url: { type: "url", required: true },
                pr_number: { type: "number", required: true },
              },
            },
          ],
        },
      ],
    };
  }

  const stages = (summary.stages || []).map((st, idx) => {
    const kinds = st.stepKinds && st.stepKinds.length > 0 ? st.stepKinds : ["agent"];
    return {
      id: st.id || `stage_${idx + 1}`,
      name: st.name || `Stage ${idx + 1}`,
      steps: kinds.map((kind, sIdx) => {
        const sid = kinds.length > 1 ? `${st.id || "stage"}_${sIdx + 1}` : (st.id || `step_${idx + 1}`);
        if (kind === "check") {
          return {
            id: sid,
            kind: "check",
            title: st.name || "Shell Check",
            command: summary.slug === "bug-repro-fix" && idx === 2 ? "cargo test bug_repro" : "pnpm test",
            expect: summary.slug === "bug-repro-fix" && idx === 2 ? "exit_nonzero" : "exit_0",
            timeoutSeconds: 300,
          };
        }
        if (kind === "human_gate") {
          return {
            id: sid,
            kind: "human_gate",
            title: st.name || "Human Approval Gate",
            prompt: `Review upstream checks for ${summary.name} before continuing.`,
            actions: {
              approve: { label: "Approve", next: "continue" },
              reject: { label: "Abort", next: "cancel" },
            },
            timeoutHours: 24,
          };
        }
        if (kind === "loop") {
          return {
            id: sid,
            kind: "loop",
            title: st.name || "Review ⇄ Fix Loop",
            maxIterations: 3,
            onExhausted: "human_gate",
            evaluator: {
              kind: "agent",
              role: "reviewer",
              useWorktree: false,
              prompt: `Review changes for ${summary.name} and return verdict pass or needs_rework.`,
              outputs: {
                verdict: { type: "enum", values: ["pass", "needs_rework"], required: true },
                findings: { type: "string_array", required: false },
              },
            },
            optimizer: {
              kind: "agent",
              role: "implementer",
              useWorktree: true,
              prompt: "Fix each reported finding and re-verify.",
            },
          };
        }
        return {
          id: sid,
          kind: "agent",
          title: kinds.length > 1 ? `${st.name} Worker ${sIdx + 1}` : (st.name || "Execute Step"),
          role: sIdx === 0 ? "implementer" : "reviewer",
          useWorktree: idx > 0,
          prompt: `Execute ${st.name || sid} for ${summary.name}.`,
        };
      }),
    };
  });

  return {
    apiVersion: "helix.workflow/v1",
    id: summary.slug,
    name: summary.name,
    description: summary.description,
    version: summary.version ?? 1,
    category: summary.category ?? "general",
    mode: summary.mode ?? "strict",
    team: summary.team ?? null,
    inputs: summary.inputs ?? {},
    stages,
  };
}

function serializeMockWorkflowYaml(def) {
  const lines = [
    `apiVersion: ${def.apiVersion || "helix.workflow/v1"}`,
    `id: ${def.id}`,
    `name: ${def.name}`,
    `description: ${JSON.stringify(def.description || "")}`,
    `version: ${def.version ?? 1}`,
    `category: ${def.category || "general"}`,
    `mode: ${def.mode || "strict"}`,
  ];
  if (def.bindingPolicy === "fallback") {
    lines.push("bindingPolicy: fallback");
  }
  if (def.team) {
    lines.push("", "team:");
    if (def.team.preset) lines.push(`  preset: ${def.team.preset}`);
    if (def.team.maxParallelWorkers) {
      lines.push(`  maxParallelWorkers: ${def.team.maxParallelWorkers}`);
    }
    if (def.team.autoMergeWorktrees !== undefined) {
      lines.push(`  autoMergeWorktrees: ${def.team.autoMergeWorktrees}`);
    }
    if (def.team.autoApproveWorkers !== undefined) {
      lines.push(`  autoApproveWorkers: ${def.team.autoApproveWorkers}`);
    }
  }
  lines.push("", "stages:");
  for (const stage of def.stages || []) {
    lines.push(`  - id: ${stage.id}`);
    lines.push(`    name: ${JSON.stringify(stage.name)}`);
    lines.push("    steps:");
    for (const step of stage.steps || []) {
      lines.push(`      - id: ${step.id}`);
      lines.push(`        kind: ${step.kind}`);
      lines.push(`        title: ${JSON.stringify(step.title)}`);
      if (step.role) lines.push(`        role: ${step.role}`);
      if (step.agentKind) lines.push(`        agentKind: ${step.agentKind}`);
      if (step.agentName) lines.push(`        agentName: ${JSON.stringify(step.agentName)}`);
      if (step.agentConnectionId) {
        lines.push(`        agentConnectionId: ${step.agentConnectionId}`);
      }
      if (step.model) lines.push(`        model: ${step.model}`);
      if (step.targetNodeName) {
        lines.push(`        targetNodeName: ${JSON.stringify(step.targetNodeName)}`);
      }
      if (step.targetNodeId) lines.push(`        targetNodeId: ${step.targetNodeId}`);
      if (step.when) lines.push(`        when: ${JSON.stringify(step.when)}`);
      if (step.useWorktree !== undefined && step.useWorktree !== null) {
        lines.push(`        useWorktree: ${step.useWorktree}`);
      }
      if (step.command) lines.push(`        command: ${JSON.stringify(step.command)}`);
      if (step.expect) lines.push(`        expect: ${step.expect}`);
      if (step.timeoutSeconds) {
        lines.push(`        timeoutSeconds: ${step.timeoutSeconds}`);
      }
      if (step.maxIterations) {
        lines.push(`        maxIterations: ${step.maxIterations}`);
      }
      if (step.onExhausted) {
        lines.push(`        onExhausted: ${step.onExhausted}`);
      }
      if (step.prompt) {
        lines.push("        prompt: |");
        for (const pl of String(step.prompt).split("\n")) {
          lines.push(`          ${pl}`);
        }
      }
      if (step.evaluator?.prompt) {
        lines.push("        evaluator:");
        lines.push(`          role: ${step.evaluator.role || "reviewer"}`);
        lines.push(`          prompt: ${JSON.stringify(step.evaluator.prompt)}`);
      }
      if (step.optimizer?.prompt) {
        lines.push("        optimizer:");
        lines.push(`          role: ${step.optimizer.role || "implementer"}`);
        lines.push(`          prompt: ${JSON.stringify(step.optimizer.prompt)}`);
      }
      if (step.postFixCheck?.command) {
        lines.push("        postFixCheck:");
        lines.push(`          command: ${JSON.stringify(step.postFixCheck.command)}`);
        lines.push(`          expect: ${step.postFixCheck.expect || "exit_0"}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const seededWorkflowContentById = new Map();
for (const wf of seededWorkflows) {
  const def = buildDefaultDefinitionForSummary(wf);
  seededWorkflowContentById.set(wf.workflowId, {
    rawContent: serializeMockWorkflowYaml(def),
    definition: def,
  });
}

function parseMockYamlScalar(raw) {
  const t = String(raw ?? "").trim();
  if (!t) return "";
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'"))
  ) {
    try {
      return t.startsWith('"') ? JSON.parse(t) : t.slice(1, -1);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function validateWorkflowDraftMock(rawContent, options = {}) {
  const text = String(rawContent ?? "");
  const diagnostics = [];
  if (!text.trim()) {
    return {
      valid: false,
      diagnostics: [
        {
          path: "root",
          line: 1,
          severity: "error",
          code: "EMPTY_CONTENT",
          message: "Workflow YAML cannot be empty.",
        },
      ],
      definition: null,
    };
  }

  const lines = text.split(/\r?\n/);
  const topFields = {};
  const stages = [];
  let currentStage = null;
  let currentStep = null;
  let blockTarget = null;
  let blockIndent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;

    if (blockTarget) {
      if (trimmed === "" || indent >= blockIndent) {
        const chunk = trimmed === "" ? "" : rawLine.slice(blockIndent);
        blockTarget.obj[blockTarget.key] = blockTarget.obj[blockTarget.key]
          ? `${blockTarget.obj[blockTarget.key]}\n${chunk}`
          : chunk;
        continue;
      }
      blockTarget = null;
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    if (indent === 0) {
      const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) {
        const [, k, v] = m;
        if (k !== "stages" && k !== "inputs" && k !== "team" && k !== "triggers") {
          topFields[k] = { value: parseMockYamlScalar(v), line: lineNum };
        }
      }
      continue;
    }

    if (indent === 2 && trimmed.startsWith("- id:")) {
      const stageId = String(parseMockYamlScalar(trimmed.slice(5)));
      currentStage = { id: stageId, name: stageId, steps: [], _line: lineNum };
      currentStep = null;
      stages.push(currentStage);
      continue;
    }
    if (indent === 4 && currentStage && trimmed.startsWith("name:")) {
      currentStage.name = String(parseMockYamlScalar(trimmed.slice(5)));
      continue;
    }
    if (indent === 6 && currentStage && trimmed.startsWith("- id:")) {
      const stepId = String(parseMockYamlScalar(trimmed.slice(5)));
      currentStep = {
        id: stepId,
        kind: "agent",
        title: stepId,
        _line: lineNum,
      };
      currentStage.steps.push(currentStep);
      continue;
    }
    if (indent === 8 && currentStep) {
      const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) {
        const [, k, v] = m;
        if (v === "|" || v === ">") {
          currentStep[k] = "";
          blockTarget = { obj: currentStep, key: k };
          blockIndent = 10;
        } else if (v !== "") {
          currentStep[k] = parseMockYamlScalar(v);
        }
      }
    }
  }

  const apiVersion = String(topFields.apiVersion?.value ?? "");
  if (apiVersion !== "helix.workflow/v1") {
    diagnostics.push({
      path: "apiVersion",
      line: topFields.apiVersion?.line ?? 1,
      severity: "error",
      code: "INVALID_API_VERSION",
      message: `Unsupported apiVersion '${apiVersion || "(missing)"}'; expected 'helix.workflow/v1'`,
    });
  }

  const id = String(topFields.id?.value ?? "").trim();
  if (!id || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    diagnostics.push({
      path: "id",
      line: topFields.id?.line ?? 2,
      severity: "error",
      code: "INVALID_WORKFLOW_ID",
      message:
        "Workflow 'id' must be lowercase kebab-case (a-z, 0-9, and single hyphens).",
    });
  }

  const name = String(topFields.name?.value ?? "").trim();
  if (!name) {
    diagnostics.push({
      path: "name",
      line: topFields.name?.line ?? 3,
      severity: "error",
      code: "MISSING_WORKFLOW_NAME",
      message: "Workflow 'name' cannot be empty.",
    });
  }

  if (stages.length === 0) {
    diagnostics.push({
      path: "stages",
      line: lines.length,
      severity: "error",
      code: "EMPTY_STAGES",
      message: "Workflow must define at least one stage.",
    });
  }

  const cleanStages = stages.map((st, si) => {
    if (!st.steps || st.steps.length === 0) {
      diagnostics.push({
        path: `stages[${si}].steps`,
        line: st._line,
        severity: "error",
        code: "EMPTY_STAGE_STEPS",
        message: `Stage '${st.id}' must contain at least one step.`,
      });
    }
    const cleanSteps = (st.steps || []).map((step, ti) => {
      const validKinds = ["agent", "check", "human_gate", "loop"];
      if (!validKinds.includes(step.kind)) {
        diagnostics.push({
          path: `stages[${si}].steps[${ti}].kind`,
          line: step._line,
          severity: "error",
          code: "INVALID_STEP_KIND",
          message: `Invalid step kind '${step.kind}'. Expected agent, check, human_gate, or loop.`,
        });
      }
      if (step.kind === "check" && !String(step.command ?? "").trim()) {
        diagnostics.push({
          path: `stages[${si}].steps[${ti}].command`,
          line: step._line,
          severity: "error",
          code: "MISSING_CHECK_COMMAND",
          message: `Shell check step '${step.id}' must define a non-empty 'command'.`,
        });
      }
      if (
        step.kind === "loop" &&
        step.maxIterations !== undefined &&
        (Number(step.maxIterations) < 1 || Number(step.maxIterations) > 10)
      ) {
        diagnostics.push({
          path: `stages[${si}].steps[${ti}].maxIterations`,
          line: step._line,
          severity: "error",
          code: "INVALID_LOOP_MAX_ITERATIONS",
          message: `Loop step '${step.id}' maxIterations must be between 1 and 10.`,
        });
      }
      const { _line: _omitLine, ...restStep } = step;
      return restStep;
    });
    return {
      id: st.id,
      name: st.name,
      steps: cleanSteps,
    };
  });

  const existing = seededWorkflows.find((w) => w.slug === id);
  const existingDef = existing
    ? seededWorkflowContentById.get(existing.workflowId)?.definition
    : null;

  const definition = {
    apiVersion: apiVersion || "helix.workflow/v1",
    id: id || "untitled-workflow",
    name: name || "Untitled Workflow",
    description: String(topFields.description?.value ?? ""),
    version: Number(topFields.version?.value ?? 1) || 1,
    category: String(topFields.category?.value ?? "general") || "general",
    mode:
      String(topFields.mode?.value ?? "strict") === "guided"
        ? "guided"
        : "strict",
    ...(String(topFields.bindingPolicy?.value ?? "") === "fallback"
      ? { bindingPolicy: "fallback" }
      : {}),
    team: existingDef?.team ?? {
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: existingDef?.inputs ?? {},
    stages: cleanStages,
  };

  const scope = options.targetScope ?? null;
  if (scope === "repo") {
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rawLines = text.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i += 1) {
      const m = rawLines[i].match(/^\s*([A-Za-z0-9_-]+):\s*["']?([^"'#\s]+)["']?\s*$/);
      if (!m) continue;
      const [, key, value] = m;
      if (key === "agentConnectionId" && uuidRe.test(value)) {
        diagnostics.push({
          path: "agentConnectionId",
          line: i + 1,
          severity: "warning",
          code: "NON_PORTABLE_AGENT_ID",
          message: `'${value}' pins a local agent connection UUID; use agentKind/agentName so the workflow is portable across machines`,
        });
      } else if (key === "targetNodeId" && uuidRe.test(value)) {
        diagnostics.push({
          path: "targetNodeId",
          line: i + 1,
          severity: "warning",
          code: "NON_PORTABLE_TARGET_NODE",
          message: `'${value}' pins a local worker-node UUID; use targetNodeName (a node name) so the workflow is portable across machines`,
        });
      } else if (key === "preset" && indentLooksLikeTeamPreset(rawLines, i)) {
        diagnostics.push({
          path: "team.preset",
          line: i + 1,
          severity: "warning",
          code: "NON_PORTABLE_TEAM_PRESET",
          message: `Team preset '${value}' is local to this machine; inline the roles map instead of team.preset in shared repo workflows`,
        });
      }
    }
  }

  const valid = !diagnostics.some((d) => d.severity === "error");
  return { valid, diagnostics, definition };
}

function buildWorkflowPreviewFixture(input) {
  const wf =
    seededWorkflows.find(
      (item) =>
        item.workflowId === input.workflowId || item.slug === input.workflowId,
    ) ?? null;
  const workflowPolicy = wf?.bindingPolicy === "fallback" ? "fallback" : "strict";
  const fallbackOverride = input.bindingPolicyOverride === "fallback";
  const policy = fallbackOverride ? "fallback" : workflowPolicy;
  const sourceKind = wf?.sourceKind ?? "workspace";
  const requiresConfirmation =
    workflowPolicy === "strict" &&
    !fallbackOverride &&
    sourceKind === "repo";
  const explicitPresetId =
    typeof input.presetId === "string" && input.presetId.trim()
      ? input.presetId.trim()
      : null;
  const explicitPreset = explicitPresetId
    ? teamPresets.find((item) => item.id === explicitPresetId) ?? null
    : null;
  if (explicitPresetId && !explicitPreset) {
    return {
      policy,
      bindingReport: [],
      bindingWarnings: [],
      errors: [
        {
          code: "PRESET_NOT_FOUND",
          path: "team.preset",
          message: `Team preset '${explicitPresetId}' not found`,
        },
      ],
      requiresFallbackConfirmation: false,
    };
  }
  const defaultPresetRef = wf?.team?.preset ?? null;
  const defaultPreset = defaultPresetRef
    ? teamPresets.find((item) => item.id === defaultPresetRef) ?? null
    : null;
  const presetWarning =
    !explicitPresetId && defaultPresetRef && !defaultPreset
      ? {
          code: "UNRESOLVED_TEAM_PRESET",
          layer: "team.preset",
          reference: defaultPresetRef,
          reason: "team preset is not available on this host",
        }
      : null;
  const strictError = {
    code: "UNKNOWN_AGENT_KIND",
    path: "roles.reviewer.agentKind",
    actor: "reviewer",
    message:
      "no local agent connection has kind 'claude-code' on this host; set bindingPolicy: fallback or confirm launch with local defaults",
  };
  const localAgent = agents[0] ?? {
    id: "agent-claude",
    name: "Claude Code",
    agent_kind: "claude-code",
  };
  const localPlan = [
    {
      actor: "stages[0].steps[0] (role: architect)",
      role: "architect",
      agent: {
        refKind: "kind",
        ref: "claude-code",
        resolvedId: localAgent.id ?? "agent-claude",
        resolvedName: localAgent.name ?? "Claude Code",
        resolvedKind: localAgent.agent_kind ?? "claude-code",
        source: "projectDefault",
        pinned: false,
        status: "resolved",
      },
      model: {
        ref: "claude-sonnet-4-5",
        resolvedValue: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        source: "projectDefault",
        status: "canonical",
      },
    },
  ];
  const fallbackPlan = [
    {
      actor: "stages[0].steps[0] (role: architect)",
      role: "architect",
      agent: {
        refKind: "kind",
        ref: "claude-code",
        resolvedId: "worker-agent-claude",
        resolvedName: "Claude Code (Worker)",
        resolvedKind: "claude-code",
        source: "workflowRole:architect",
        pinned: false,
        status: "resolved",
      },
      model: {
        ref: "claude-opus-4-1",
        resolvedValue: "claude-opus-4-1",
        displayName: "Claude Opus 4.1",
        source: "workflowRole:architect",
        status: "canonical",
      },
      warnings: [
        {
          code: "PINNED_AGENT_ID_NOT_FOUND",
          layer: "workflowRole:architect",
          reference: "a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
          reason: "pinned agent connection id does not exist on this machine",
        },
      ],
    },
    {
      actor: "stages[2].steps[1] (role: backend_engineer)",
      role: "backend_engineer",
      agent: {
        refKind: "kind",
        ref: "omp",
        resolvedId: "worker-agent-omp",
        resolvedName: "OMP (Worker)",
        resolvedKind: "omp",
        source: "presetRole:backend_engineer",
        pinned: false,
        status: "resolved",
      },
      model: {
        ref: "homelab/auto",
        resolvedValue: "homelab/auto",
        displayName: "Auto (Homelab)",
        source: "presetRole:backend_engineer",
        status: "canonical",
      },
    },
  ];
  const explicitPresetRoles = explicitPreset
    ? (() => {
        try {
          const parsedRoles = JSON.parse(explicitPreset.roles_json || "[]");
          return Array.isArray(parsedRoles)
            ? parsedRoles.filter((role) => role && role.enabled !== false)
            : [];
        } catch {
          return [];
        }
      })()
    : [];
  const resolvedFallbackPlan =
    explicitPreset && explicitPresetRoles.length > 0
      ? explicitPresetRoles.map((role, idx) => {
          const matchedAgent =
            agents.find((agent) => agent.id === role.agentConnectionId) ??
            localAgent;
          return {
            actor: `stages[${idx}].steps[0] (role: ${role.role})`,
            role: role.role,
            agent: {
              refKind: "id",
              ref: role.agentConnectionId ?? "default",
              resolvedId: matchedAgent.id ?? "agent-claude",
              resolvedName: matchedAgent.name ?? "Claude Code",
              resolvedKind: matchedAgent.agent_kind ?? "claude-code",
              source: `presetRole:${role.role}`,
              pinned: false,
              status: "resolved",
            },
            model: {
              ref: "homelab/auto",
              resolvedValue: "homelab/auto",
              displayName: "Auto (Homelab)",
              source: `presetRole:${role.role}`,
              status: "canonical",
            },
          };
        })
      : fallbackPlan;
  const fallbackWarnings = presetWarning ? [presetWarning] : [];
  if (policy === "fallback") {
    return {
      policy: "fallback",
      bindingReport: resolvedFallbackPlan,
      bindingWarnings: fallbackWarnings,
      errors: [],
      requiresFallbackConfirmation: false,
    };
  }
  if (requiresConfirmation) {
    return {
      policy: "strict",
      bindingReport: resolvedFallbackPlan,
      bindingWarnings: fallbackWarnings,
      errors: [strictError],
      requiresFallbackConfirmation: true,
    };
  }
  return {
    policy: "strict",
    bindingReport: localPlan,
    bindingWarnings: [],
    errors: [],
    requiresFallbackConfirmation: false,
  };
}

function indentLooksLikeTeamPreset(lines, index) {
  for (let i = index; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if ((lines[i].match(/^\s*/) || [""])[0].length === 0) {
      return trimmed.startsWith("team:");
    }
  }
  return false;
}

function summarizeDefinition(def, prevMeta = {}) {
  let stepCount = 0;
  let agentCount = 0;
  let checkCount = 0;
  let gateCount = 0;
  let loopCount = 0;
  const stagePreviews = (def.stages || []).map((st) => {
    const kinds = (st.steps || []).map((s) => s.kind || "agent");
    stepCount += kinds.length;
    for (const k of kinds) {
      if (k === "check") checkCount += 1;
      else if (k === "human_gate") gateCount += 1;
      else if (k === "loop") loopCount += 1;
      else agentCount += 1;
    }
    return {
      id: st.id,
      name: st.name,
      stepCount: kinds.length,
      stepKinds: kinds,
    };
  });
  const sourceKind = prevMeta.sourceKind || "workspace";
  return {
    workflowId: prevMeta.workflowId || `${sourceKind}:${def.id}`,
    slug: def.id,
    name: def.name,
    description: def.description || "",
    category: def.category || "general",
    version: def.version || 1,
    mode: def.mode || "strict",
    bindingPolicy: def.bindingPolicy === "fallback" ? "fallback" : "strict",
    sourceKind,
    format: prevMeta.format || "yaml",
    isReadOnly: sourceKind === "builtin",
    projectId: sourceKind === "repo" ? (prevMeta.projectId ?? "proj-1") : null,
    filePath:
      sourceKind === "repo"
        ? `C:\\dev\\helix-acp\\.helix\\workflows\\${def.id}.yaml`
        : null,
    relativePath:
      sourceKind === "repo" ? `.helix/workflows/${def.id}.yaml` : null,
    shadowedBy: null,
    hasUncommittedChanges: sourceKind === "repo",
    stageCount: stagePreviews.length,
    stepCount,
    agentCount,
    checkCount,
    gateCount,
    loopCount,
    valid: true,
    diagnostics: [],
    team: def.team ?? null,
    inputs: def.inputs ?? {},
    stages: stagePreviews,
    updatedAt: new Date().toISOString(),
  };
}

let mockWorkflowRuns = [];
const mockWorkflowRunNotes = new Map();

let mockWorkflowGates = [
  {
    id: "workflow_gate:gate-task-pr-368",
    runId: "tw-wf-run-368",
    taskId: "gate-task-pr-368",
    taskKey: "merge_gate",
    projectId: "proj-1",
    sessionId: "cap-ws-active",
    status: "awaiting_gate",
    resolvedDecision: null,
    resolvedNote: null,
    routedToTaskKey: null,
    payload: {
      runId: "tw-wf-run-368",
      taskId: "gate-task-pr-368",
      taskKey: "merge_gate",
      sessionId: "cap-ws-active",
      workflowId: "repo:feature-ship",
      workflowSlug: "feature-ship",
      workflowName: "Feature Ship Pipeline",
      stageId: "ship_gate",
      stageName: "Merge PR #368",
      title: "Ready to Merge PR #368?",
      summary:
        "feat(workflows): add durable human approval gate sync · **+412 / −38** across 6 files · Closes #368",
      prompt:
        "Feature Ship Pipeline finished all 5 build, shell check, and review-fix stages. Review the checks and previews below before approving the merge.",
      previewArtifacts: [
        {
          path: "previews/dark-ui.png",
          name: "dark-ui.png",
          kind: "image",
          sizeBytes: 148290,
          snippet: null,
          truncated: false,
          exists: true,
        },
        {
          path: "previews/light-ui.png",
          name: "light-ui.png",
          kind: "image",
          sizeBytes: 142640,
          snippet: null,
          truncated: false,
          exists: true,
        },
        {
          path: "artifacts/diff.md",
          name: "diff.md",
          kind: "markdown",
          sizeBytes: 3420,
          snippet:
            "### PR #368 Diff Summary\n- `crates/helix-core/src/teamwork/engine.rs`: durable SQLite `awaiting_gate` pause & atomic `resolve_workflow_gate`\n- `src/components/ActionNeededCard.tsx`: amber Human Approval Gate card with inline checks & previews\n- `src/components/captain/CaptainFocusTriageDeck.tsx`: 1-tap Approve / Request Changes / Abort controls",
          truncated: false,
          exists: true,
        },
      ],
      upstreamOutputs: {
        verify: {
          tests_passed: 180,
          exit_code: 0,
        },
        review: {
          verdict: "APPROVE",
          blocking_issues: 0,
        },
        open_pr: {
          pr_number: 368,
        },
      },
      summaryPills: [
        {
          stepId: "verify",
          kind: "check",
          label: "✓ tsc + 180 tests passed",
          tone: "passed",
          detail: "tsc ✓ · vitest 142 ✓ · nextest 38 ✓ (28s)",
          exitCode: 0,
          verdict: null,
          iteration: null,
          maxIterations: null,
        },
        {
          stepId: "review_fix",
          kind: "review",
          label: "✓ APPROVE",
          tone: "passed",
          detail:
            "0 blocking issues · Pass 1 fixed mobile chip wrap & added unit tests · Re-verified clean.",
          exitCode: null,
          verdict: "APPROVE",
          iteration: 2,
          maxIterations: 3,
        },
      ],
      availableActions: {
        approve: {
          enabled: true,
          label: "Approve & Merge",
          routeTo: null,
        },
        requestChanges: {
          enabled: true,
          label: "Request Changes",
          routeTo: "implement",
        },
        abort: {
          enabled: true,
          label: "Abort",
          routeTo: null,
        },
      },
      timeoutHours: 24,
      createdAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
    },
  },
];

const sixMinsAgoIso = new Date(nowMs - 6 * 60 * 1000).toISOString();
const fiveMinsAgoIso = new Date(nowMs - 5 * 60 * 1000).toISOString();
const fourMinsAgoIso = new Date(nowMs - 4 * 60 * 1000).toISOString();
const twoMinsAgoIso = new Date(nowMs - 2 * 60 * 1000).toISOString();
const oneMinAgoIso = new Date(nowMs - 60 * 1000).toISOString();

let seededLiveWorkflowSnapshot = {
  run: {
    id: "tw-wf-run-368",
    session_id: "cap-ws-active",
    preset_id: "preset-fullstack",
    goal_prompt:
      "feat(workflows): add predictable workflow launcher chips & durable gate sync (#364)",
    status: "awaiting_gate",
    config_json: JSON.stringify({
      roles: [],
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: true,
      autoApproveWorkers: true,
      autoMergeWorktrees: true,
    }),
    error: null,
    worker_node_id: "worker-linux",
    integration_worktree_path:
      "C:\\dev\\helix-acp\\.helix-worktrees\\helix-wf-368",
    integration_branch: "helix/wf-368",
    workflow_id: "repo:feature-ship",
    workflow_slug: "feature-ship",
    workflow_version: 1,
    workflow_inputs_json: JSON.stringify({
      issue: "#364",
      branch: "main",
      gate: "Before PR",
      include_ui: true,
    }),
    execution_mode: "strict_workflow",
    started_at: sixMinsAgoIso,
    completed_at: null,
    created_at: sixMinsAgoIso,
    updated_at: nowIso,
  },
  tasks: [
    {
      id: "wf-368-spec",
      run_id: "tw-wf-run-368",
      task_key: "spec",
      title: "Spec & Plan",
      description:
        "Draft technical spec, file plan, and test matrix for issue #364.",
      acceptance_criteria: "Spec includes API contract and responsive layout plan.",
      assigned_role: "architect",
      agent_connection_id: "agent-claude",
      depends_on_json: "[]",
      status: "completed",
      use_worktree: false,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 2,
      result_summary: "Technical spec written to artifacts/spec.md (low risk).",
      position: 0,
      node_kind: "agent",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "design",
        stageName: "Spec",
        stageIndex: 0,
      }),
      outputs_json: JSON.stringify({
        plan_path: "artifacts/spec.md",
        risk_level: "low",
      }),
      output_schema_json: JSON.stringify({
        plan_path: { type: "file_path", required: true },
        risk_level: { type: "enum", values: ["low", "medium", "high"], required: true },
      }),
      started_at: sixMinsAgoIso,
      completed_at: new Date(nowMs - 5 * 60 * 1000 - 18 * 1000).toISOString(),
      created_at: sixMinsAgoIso,
      updated_at: fiveMinsAgoIso,
    },
    {
      id: "wf-368-spec-gate",
      run_id: "tw-wf-run-368",
      task_key: "approve_plan",
      title: "Approve Plan",
      description: "Review technical spec for #364 before launching parallel workers.",
      acceptance_criteria: "Human sign-off recorded.",
      assigned_role: "human_gate",
      depends_on_json: JSON.stringify(["spec"]),
      status: "completed",
      use_worktree: false,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 0,
      result_summary: "Approved on Desktop.",
      position: 1,
      node_kind: "human_gate",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "spec_gate",
        stageName: "Gate",
        stageIndex: 1,
        previewArtifacts: ["artifacts/spec.md"],
      }),
      outputs_json: JSON.stringify({ decision: "approve" }),
      started_at: fiveMinsAgoIso,
      completed_at: fiveMinsAgoIso,
      created_at: sixMinsAgoIso,
      updated_at: fiveMinsAgoIso,
    },
    {
      id: "wf-368-impl-fe",
      run_id: "tw-wf-run-368",
      task_key: "impl_frontend",
      title: "Frontend UI & Chips",
      description: "Implement workflow launcher chips, typed param bar, and Vitest coverage.",
      acceptance_criteria: "All frontend tests pass with 0px mobile overflow.",
      assigned_role: "frontend_engineer",
      agent_connection_id: "agent-claude",
      depends_on_json: JSON.stringify(["approve_plan"]),
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix/wf-368-fe",
      worktree_merged: true,
      retry_count: 0,
      max_retries: 2,
      result_summary: "Implemented launcher chips, dark/light screenshots verified.",
      position: 2,
      node_kind: "agent",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "implement",
        stageName: "2∥ Impl",
        stageIndex: 2,
        when: "${{ inputs.include_ui == true }}",
      }),
      outputs_json: JSON.stringify({
        changed_files: [
          "src/components/workflows/WorkflowActiveChip.tsx",
          "src/components/workflows/WorkflowLaunchBar.tsx",
        ],
        screenshots: ["previews/dark-ui.png", "previews/light-ui.png"],
      }),
      started_at: fiveMinsAgoIso,
      completed_at: fourMinsAgoIso,
      created_at: sixMinsAgoIso,
      updated_at: fourMinsAgoIso,
    },
    {
      id: "wf-368-impl-be",
      run_id: "tw-wf-run-368",
      task_key: "impl_backend",
      title: "Backend Gate Sync",
      description: "Implement durable SQLite awaiting_gate pause and cross-surface sync.",
      acceptance_criteria: "Cargo nextest integration suite passes cleanly.",
      assigned_role: "backend_engineer",
      agent_connection_id: "agent-claude",
      target_node_id: "worker-linux",
      resolved_os: "linux",
      depends_on_json: JSON.stringify(["approve_plan"]),
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix/wf-368-be",
      worktree_merged: true,
      retry_count: 0,
      max_retries: 2,
      result_summary: "Implemented durable human_gate state machine and PR #368.",
      position: 3,
      node_kind: "agent",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "implement",
        stageName: "2∥ Impl",
        stageIndex: 2,
      }),
      outputs_json: JSON.stringify({
        pr_number: 368,
        pr_url: "https://github.com/toolsmith-dev/helix/pull/368",
      }),
      output_schema_json: JSON.stringify({
        pr_number: { type: "number", required: true },
        pr_url: { type: "url", required: true },
      }),
      started_at: fiveMinsAgoIso,
      completed_at: fourMinsAgoIso,
      created_at: sixMinsAgoIso,
      updated_at: fourMinsAgoIso,
    },
    {
      id: "wf-368-verify",
      run_id: "tw-wf-run-368",
      task_key: "verify",
      title: "Shell Check",
      description: "Run TypeScript check, Vitest suite, and Cargo integration tests.",
      acceptance_criteria: "Command exits 0.",
      assigned_role: "check",
      depends_on_json: JSON.stringify(["impl_frontend", "impl_backend"]),
      status: "completed",
      use_worktree: false,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 3,
      result_summary: "Shell Check passed (exit 0, 28400ms): tsc + 180 tests passed.",
      position: 4,
      node_kind: "check",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "verify",
        stageName: "Check",
        stageIndex: 3,
        command: "pnpm exec tsc --noEmit && pnpm test && cargo nextest run --workspace",
        expect: "exit_0",
        timeoutSeconds: 600,
        onFail: { routeTo: "impl_frontend", maxIterations: 3 },
      }),
      outputs_json: JSON.stringify({
        exit_code: 0,
        exitCode: 0,
        duration_ms: 28400,
        durationMs: 28400,
        passed: true,
        timed_out: false,
        expect: "exit_0",
        command: "pnpm exec tsc --noEmit && pnpm test && cargo nextest run --workspace",
        tests_passed: 180,
        stdout_tail:
          "tsc --noEmit: 0 errors\nvitest: 142 passed (142 total)\ncargo nextest: 38 passed, 0 failed in 19.2s",
        stderr_tail: "",
      }),
      started_at: fourMinsAgoIso,
      completed_at: new Date(nowMs - 3 * 60 * 1000 - 32 * 1000).toISOString(),
      created_at: sixMinsAgoIso,
      updated_at: twoMinsAgoIso,
    },
    {
      id: "wf-368-loop",
      run_id: "tw-wf-run-368",
      task_key: "review_fix",
      title: "Review ⇄ Fix",
      description: "Bounded code review and automated fix verification loop.",
      acceptance_criteria: "Evaluator returns APPROVE with 0 blocking issues.",
      assigned_role: "reviewer",
      depends_on_json: JSON.stringify(["verify"]),
      status: "completed",
      use_worktree: false,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 3,
      loop_group_id: "review_fix",
      loop_iteration: 2,
      loop_max_iterations: 3,
      result_summary: "Review ⇄ Fix Loop passed on iteration 2/3 (verdict: APPROVE)",
      position: 5,
      node_kind: "loop",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "quality_loop",
        stageName: "Loop",
        stageIndex: 4,
        maxIterations: 3,
        onExhausted: "human_gate",
        evaluator: {
          kind: "agent",
          role: "reviewer",
          prompt: "Audit merged diff and screenshots.",
        },
        optimizer: {
          kind: "agent",
          role: "implementer",
          useWorktree: true,
          prompt: "Fix each reported finding.",
        },
        postFixCheck: {
          kind: "check",
          command: "pnpm run build",
          expect: "exit_0",
          timeoutSeconds: 300,
        },
      }),
      outputs_json: JSON.stringify({
        verdict: "APPROVE",
        passed: true,
        exhausted: false,
        findings: [],
        iterations: 2,
        iterationsUsed: 2,
        maxIterations: 3,
        totalDurationMs: 68200,
        history: [
          {
            iteration: 1,
            startedAt: twoMinsAgoIso,
            completedAt: oneMinAgoIso,
            verdict: "needs_rework",
            passed: false,
            findings: [
              "WorkflowActiveChip overflows horizontally at 375px when name exceeds 24 chars",
              "Add Vitest assertion for empty steering note on resolveWorkflowGate",
            ],
            evaluatorSummary:
              "Found 1 mobile wrapping issue and 1 missing unit test assertion.",
            evaluatorOutputs: { verdict: "needs_rework" },
            evaluatorDurationMs: 14800,
            optimizerSummary:
              "Added min-w-0 truncate guard on mobile chip and expanded resolveWorkflowGate unit tests.",
            optimizerWorktreeBranch: "helix/wf-368-fix-iter-1",
            optimizerDurationMs: 26400,
            postFixCheck: {
              command: "pnpm run build",
              expect: "exit_0",
              exitCode: 0,
              passed: true,
              timedOut: false,
              durationMs: 7400,
              stdoutTail: "vite build: dist/ ready in 4.62s",
              stderrTail: "",
              detail: "exit 0",
            },
            durationMs: 48600,
            totalTokens: 11200,
          },
          {
            iteration: 2,
            startedAt: oneMinAgoIso,
            completedAt: nowIso,
            verdict: "APPROVE",
            passed: true,
            findings: [],
            evaluatorSummary:
              "0 blocking issues · Pass 1 fixed mobile chip wrap & added unit tests · Re-verified clean.",
            evaluatorOutputs: { verdict: "APPROVE" },
            evaluatorDurationMs: 19600,
            durationMs: 19600,
            totalTokens: 5400,
          },
        ],
      }),
      started_at: twoMinsAgoIso,
      completed_at: oneMinAgoIso,
      created_at: sixMinsAgoIso,
      updated_at: oneMinAgoIso,
    },
    {
      id: "gate-task-pr-368",
      run_id: "tw-wf-run-368",
      task_key: "merge_gate",
      title: "Merge PR #368",
      description: mockWorkflowGates[0].payload.prompt,
      acceptance_criteria: "Human approval required before merge.",
      assigned_role: "human_gate",
      depends_on_json: JSON.stringify(["review_fix"]),
      status: "awaiting_gate",
      use_worktree: false,
      worktree_branch: null,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 0,
      result_summary: null,
      position: 6,
      node_kind: "human_gate",
      node_config_json: JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "ship_gate",
        stageName: "Gate",
        stageIndex: 5,
        previewArtifacts: [
          "previews/dark-ui.png",
          "previews/light-ui.png",
          "artifacts/diff.md",
        ],
        timeoutHours: 24,
      }),
      gate_payload_json: JSON.stringify(mockWorkflowGates[0].payload),
      started_at: oneMinAgoIso,
      completed_at: null,
      created_at: sixMinsAgoIso,
      updated_at: nowIso,
    },
  ],
  notes: [
    {
      id: "wf-368-note-1",
      run_id: "tw-wf-run-368",
      task_id: "wf-368-verify",
      author_role: "check",
      author_label: "Shell Check (verify)",
      kind: "status",
      content: "Shell Check Exited 0: tsc + 142 Vitest + 38 Cargo integration tests clean.",
      created_at: twoMinsAgoIso,
    },
    {
      id: "wf-368-note-2",
      run_id: "tw-wf-run-368",
      task_id: "wf-368-loop",
      author_role: "reviewer",
      author_label: "Review ⇄ Fix Loop",
      kind: "handoff",
      content: "Pass 2/3 returned APPROVE after Linux worker re-ran Shell Check.",
      created_at: oneMinAgoIso,
    },
  ],
};

const DAY_MS = 24 * 60 * 60 * 1000;

function buildMockUsageReport(timeframeRaw) {
  const normalized = String(timeframeRaw ?? "7d").trim().toLowerCase();
  const timeframe = ["24h", "7d", "30d"].includes(normalized)
    ? normalized
    : "all";
  const dayDate = (daysAgo) =>
    new Date(nowMs - daysAgo * DAY_MS).toISOString().slice(0, 10);
  const daily = [
    { daysAgo: 6, turns: 4, steps: 22, inputTokens: 1_200_000, outputTokens: 350_000, cachedReadTokens: 900_000, totalTokens: 1_550_000, cacheHitPercent: 43, llmMs: 42_000, toolMs: 11_000 },
    { daysAgo: 5, turns: 5, steps: 28, inputTokens: 1_400_000, outputTokens: 430_000, cachedReadTokens: 1_100_000, totalTokens: 1_830_000, cacheHitPercent: 44, llmMs: 51_000, toolMs: 13_500 },
    { daysAgo: 4, turns: 4, steps: 21, inputTokens: 1_000_000, outputTokens: 320_000, cachedReadTokens: 800_000, totalTokens: 1_320_000, cacheHitPercent: 44, llmMs: 36_000, toolMs: 9_500 },
    { daysAgo: 3, turns: 6, steps: 33, inputTokens: 1_700_000, outputTokens: 520_000, cachedReadTokens: 1_400_000, totalTokens: 2_220_000, cacheHitPercent: 45, llmMs: 62_000, toolMs: 17_000 },
    { daysAgo: 2, turns: 5, steps: 29, inputTokens: 1_500_000, outputTokens: 450_000, cachedReadTokens: 1_200_000, totalTokens: 1_950_000, cacheHitPercent: 44, llmMs: 54_000, toolMs: 14_000 },
    { daysAgo: 1, turns: 5, steps: 27, inputTokens: 1_400_000, outputTokens: 440_000, cachedReadTokens: 1_200_000, totalTokens: 1_840_000, cacheHitPercent: 46, llmMs: 50_000, toolMs: 13_000 },
    { daysAgo: 0, turns: 5, steps: 26, inputTokens: 1_400_000, outputTokens: 440_000, cachedReadTokens: 1_200_000, totalTokens: 1_840_000, cacheHitPercent: 46, llmMs: 47_000, toolMs: 13_000 },
  ].map(({ daysAgo, ...bucket }) => ({
    date: dayDate(daysAgo),
    ...bucket,
  }));

  return {
    timeframe,
    totalSessions: 3,
    totalTurns: 34,
    totalSteps: 186,
    totalLlmMs: 342_000,
    totalToolMs: 91_500,
    avgTtftMs: 410,
    avgTps: 184.6,
    inputTokens: 9_600_000,
    outputTokens: 2_950_000,
    cachedReadTokens: 7_800_000,
    totalTokens: 12_550_000,
    cacheHitPercent: 45,
    daily,
    byAgent: [
      {
        agentName: "Claude Code",
        modelId: "claude-sonnet-4-5",
        turns: 20,
        steps: 123,
        inputTokens: 4_800_000,
        outputTokens: 1_800_000,
        cachedReadTokens: 4_800_000,
        totalTokens: 6_600_000,
        cacheHitPercent: 50,
        llmMs: 210_000,
        avgTps: 192.3,
      },
      {
        agentName: "OMP",
        modelId: "kimi-k2.7",
        turns: 14,
        steps: 63,
        inputTokens: 4_800_000,
        outputTokens: 1_150_000,
        cachedReadTokens: 3_000_000,
        totalTokens: 5_950_000,
        cacheHitPercent: 38,
        llmMs: 132_000,
        avgTps: 176.8,
      },
    ],
    topSessions: [
      {
        sessionId: "cap-ws-active",
        sessionTitle: "Workspace Captain",
        projectName: null,
        turns: 20,
        steps: 123,
        totalTokens: 6_600_000,
        llmMs: 210_000,
        toolMs: 52_000,
        lastActiveAt: nowIso,
      },
      {
        sessionId: "ws-2",
        sessionTitle: "Fix dark mode contrast",
        projectName: "helix-acp",
        turns: 8,
        steps: 37,
        totalTokens: 3_400_000,
        llmMs: 78_000,
        toolMs: 24_500,
        lastActiveAt: twoHoursAgoIso,
      },
      {
        sessionId: "ws-4",
        sessionTitle: "Add telemetry exporter",
        projectName: "cloud-workers",
        turns: 6,
        steps: 26,
        totalTokens: 2_550_000,
        llmMs: 54_000,
        toolMs: 15_000,
        lastActiveAt: threeDaysAgoIso,
      },
    ],
  };
}

function buildMockProviderQuotaReport(providerFilter) {
  const requested =
    typeof providerFilter === "string"
      ? providerFilter.trim().toLowerCase()
      : "";
  const fiveHourResetAt = new Date(nowMs + 2 * 60 * 60 * 1000).toISOString();
  const sevenDayResetAt = new Date(nowMs + 3 * DAY_MS).toISOString();
  const codexResetAt = new Date(nowMs + 45 * 60 * 1000).toISOString();
  const allProviders = [
    {
      provider: "claude",
      label: "Claude",
      status: "ok",
      plan: "Max",
      source: "oauth_usage",
      windows: [
        {
          id: "five_hour",
          label: "5-hour window",
          usedPercent: 36,
          remainingPercent: 64,
          resetsAt: fiveHourResetAt,
          resetInSeconds: 7200,
        },
        {
          id: "seven_day",
          label: "7-day window",
          usedPercent: 58,
          remainingPercent: 42,
          resetsAt: sevenDayResetAt,
          resetInSeconds: 259200,
        },
      ],
      primaryUsedPercent: 36,
      primaryRemainingPercent: 64,
      primaryResetsAt: fiveHourResetAt,
      fetchedAt: nowIso,
      cached: false,
      backoffUntil: null,
      error: null,
    },
    {
      provider: "codex",
      label: "Codex",
      status: "warning",
      plan: "Plus",
      source: "codex_usage",
      windows: [
        {
          id: "five_hour",
          label: "5-hour window",
          usedPercent: 72,
          remainingPercent: 28,
          resetsAt: codexResetAt,
          resetInSeconds: 2700,
        },
      ],
      primaryUsedPercent: 72,
      primaryRemainingPercent: 28,
      primaryResetsAt: codexResetAt,
      fetchedAt: nowIso,
      cached: true,
      backoffUntil: null,
      error: null,
    },
    {
      provider: "gemini",
      label: "Gemini",
      status: "unavailable",
      plan: null,
      source: "gemini_cli",
      windows: [],
      fetchedAt: nowIso,
      cached: false,
      backoffUntil: null,
      error: "No Gemini CLI credentials found",
    },
    {
      provider: "antigravity",
      label: "Antigravity",
      status: "unavailable",
      plan: null,
      source: "antigravity_cli",
      windows: [],
      fetchedAt: nowIso,
      cached: false,
      backoffUntil: null,
      error: "No Antigravity credentials found",
    },
  ];
  const providers = requested
    ? allProviders.filter(
        (p) =>
          p.provider === requested || p.label.toLowerCase() === requested,
      )
    : allProviders;
  return { providers, updatedAt: nowIso };
}

const seededCompletedAutoDagSnapshot = {
  run: {
    id: "tw-run-completed-qa",
    session_id: "ws-4",
    preset_id: "preset-fullstack",
    goal_prompt: "Add OpenTelemetry exporter with batch retry and metrics dashboard",
    status: "completed",
    config_json: JSON.stringify({
      roles: [],
      maxParallelWorkers: 2,
      maxRetries: 2,
      autoRunPlan: true,
      autoApproveWorkers: true,
      autoMergeWorktrees: true,
    }),
    integration_branch: "feat/otel-export",
    execution_mode: "auto_dag",
    started_at: twoHoursAgoIso,
    completed_at: nowIso,
    created_at: twoHoursAgoIso,
    updated_at: nowIso,
  },
  tasks: [
    {
      id: "tw-done-t1",
      run_id: "tw-run-completed-qa",
      task_key: "T1",
      title: "Design OTel Exporter Config",
      description: "Define exporter batch intervals, endpoint schema, and retry backoff.",
      acceptance_criteria: "Config schema validates cleanly.",
      assigned_role: "planner",
      depends_on_json: "[]",
      status: "completed",
      use_worktree: false,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 2,
      result_summary: "Schema documented in docs/otel-config.md.",
      position: 0,
      started_at: twoHoursAgoIso,
      completed_at: nowIso,
      created_at: twoHoursAgoIso,
      updated_at: nowIso,
    },
    {
      id: "tw-done-t2",
      run_id: "tw-run-completed-qa",
      task_key: "T2",
      title: "Implement Batch Span Exporter",
      description: "Implement async batching exporter with exponential backoff.",
      acceptance_criteria: "Unit tests verify retry & flush on shutdown.",
      assigned_role: "backend_engineer",
      depends_on_json: JSON.stringify(["T1"]),
      status: "completed",
      use_worktree: true,
      worktree_branch: "feat/otel-export-be",
      worktree_merged: true,
      retry_count: 1,
      max_retries: 2,
      result_summary: "Exporter implemented and verified after addressing backpressure review.",
      position: 1,
      started_at: twoHoursAgoIso,
      completed_at: nowIso,
      created_at: twoHoursAgoIso,
      updated_at: nowIso,
    },
    {
      id: "tw-done-t3",
      run_id: "tw-run-completed-qa",
      task_key: "T3",
      title: "Build Telemetry Health Card",
      description: "Render exporter queue depth and drop rate in settings.",
      acceptance_criteria: "Dark and light contrast verified.",
      assigned_role: "frontend_engineer",
      depends_on_json: JSON.stringify(["T1"]),
      status: "completed",
      use_worktree: true,
      worktree_branch: "feat/otel-export-ui",
      worktree_merged: true,
      retry_count: 0,
      max_retries: 2,
      result_summary: "Health card added with Vitest coverage.",
      position: 2,
      started_at: twoHoursAgoIso,
      completed_at: nowIso,
      created_at: twoHoursAgoIso,
      updated_at: nowIso,
    },
    {
      id: "tw-done-t4",
      run_id: "tw-run-completed-qa",
      task_key: "T4",
      title: "Verify End-to-End Export Suite",
      description: "Run full Rust and Vitest test suite.",
      acceptance_criteria: "All tests pass.",
      assigned_role: "tester",
      depends_on_json: JSON.stringify(["T2", "T3"]),
      status: "completed",
      use_worktree: false,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 2,
      result_summary: "All 64 telemetry tests passed.",
      position: 3,
      started_at: twoHoursAgoIso,
      completed_at: nowIso,
      created_at: twoHoursAgoIso,
      updated_at: nowIso,
    },
  ],
  notes: [
    {
      id: "tw-done-n1",
      run_id: "tw-run-completed-qa",
      task_id: "tw-done-t2",
      author_role: "reviewer",
      author_label: "Reviewer",
      kind: "rework_request",
      content: "Cap in-memory queue at 2048 spans to prevent OOM under collector outage.",
      created_at: twoHoursAgoIso,
    },
  ],
};

let agents = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: JSON.stringify({
      command: "npx",
      args: ["-y", "@agentclientprotocol/claude-agent-acp"],
      presetId: "claude-code",
    }),
    is_default: true,
    default_config_options: JSON.stringify({ model: "claude-sonnet-4-5" }),
    agent_kind: "claude-code",
    created_at: nowIso,
  },
];

const detectedAgents = [
  {
    presetId: "claude-code",
    label: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    source: "binary",
    version: "1.0.34",
    alreadyConfigured: true,
    authHint: "Anthropic login or API key",
  },
  {
    presetId: "antigravity",
    label: "Antigravity",
    command: "agy",
    args: ["acp"],
    source: "binary",
    version: "0.9.2",
    alreadyConfigured: false,
    authHint: "Sign in with Google",
  },
  {
    presetId: "codex",
    label: "Codex",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
    source: "npx",
    version: "0.15.0",
    alreadyConfigured: false,
    authHint: "OpenAI login or API key",
  },
  {
    presetId: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    source: "binary",
    version: null,
    alreadyConfigured: false,
    authHint: "Provider API key",
  },
];

let sessions = [
  {
    id: "cap-ws-active",
    project_id: null,
    title: "Workspace Captain",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-cap-1",
    session_kind: "captain",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "cap-ws-empty",
    project_id: null,
    title: "Workspace Captain",
    agent_connection_id: "agent-claude",
    acp_session_id: null,
    session_kind: "captain",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "cap-proj-empty",
    project_id: "proj-1",
    title: "Captain · helix-acp",
    agent_connection_id: "agent-claude",
    acp_session_id: null,
    session_kind: "captain",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "plan-1",
    project_id: "proj-1",
    title: "Grill Me: Captain Plan Drawer UX",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-plan-1",
    session_kind: "planning",
    parent_session_id: "cap-ws-active",
    created_at: twoHoursAgoIso,
    updated_at: nowIso,
  },
  {
    id: "ws-1",
    project_id: "proj-1",
    title: "Review PR #59",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-1",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_path: "C:\\dev\\helix-acp\\.worktrees\\pr-59",
    worktree_branch: "fix/pr-59-review",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-2",
    project_id: "proj-1",
    title: "Fix dark mode contrast",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-2",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_path: "C:\\dev\\helix-acp\\.worktrees\\contrast",
    worktree_branch: "feat/contrast-polish",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-3",
    project_id: "proj-2",
    title: "Migrate auth middleware",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-3",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_branch: "refactor/auth-v2",
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-4",
    project_id: "proj-2",
    title: "Add telemetry exporter",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-4",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_branch: "feat/otel-export",
    workstream_status: "merged",
    workstream_dismissed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-5",
    project_id: "proj-1",
    title: "Upgrade SQLite FTS5 index",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-5",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_branch: "chore/fts5-upgrade",
    workstream_status: "failed",
    workstream_dismissed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-6",
    project_id: "proj-1",
    title: "Update onboarding copy",
    agent_connection_id: "agent-claude",
    acp_session_id: "acp-ws-6",
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_branch: "docs/onboarding-copy",
    workstream_status: "ready",
    workstream_dismissed_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  },
  {
    id: "ws-7",
    project_id: "proj-1",
    title: "Benchmark memory profiler",
    agent_connection_id: "agent-claude",
    acp_session_id: null,
    session_kind: "chat",
    parent_session_id: "cap-ws-active",
    worktree_branch: "perf/mem-profiler",
    workstream_status: null,
    workstream_dismissed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  },
];

let messagesBySession = {
  "cap-ws-active": [
    {
      id: "m1",
      session_id: "cap-ws-active",
      role: "user",
      content: "Review PR #59, polish dark mode contrast, and migrate auth middleware in parallel.",
      created_at: nowIso,
    },
    {
      id: "m2",
      session_id: "cap-ws-active",
      role: "assistant",
      content:
        "I've spun up **3 isolated workstreams** across `helix-acp` and `cloud-workers`:\n\n- **Review PR #59** — completed review on `fix/pr-59-review` (ready to approve).\n- **Fix dark mode contrast** — actively updating border tokens and running tests.\n- **Migrate auth middleware** — paused waiting for your approval to run `cargo test --workspace`.\n\nOpen the **Workstreams** drawer above to inspect or jump into any branch.",
      created_at: nowIso,
    },
    {
      id: "m3",
      session_id: "cap-ws-active",
      role: "assistant",
      visibility: "visible",
      content:
        "Review PR #59 passed all unit checks on `fix/pr-59-review`. Want me to merge it or open a follow-up PR for contrast polish?",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "PR #59 review ready to merge",
        relatedSessionIds: ["ws-1"],
        notificationId: "notif-milestone-1",
        suggestedActions: [
          {
            label: "Approve & merge #59 on green",
            prompt: "Approve and merge PR #59 once CI checks are green.",
          },
          {
            label: "Open follow-up PR",
            prompt: "Open a follow-up PR for the contrast polish fixes.",
          },
          {
            label: "Hold off",
            prompt: "Hold off on merging PR #59 for now.",
          },
        ],
      }),
      created_at: nowIso,
    },
    {
      id: "m4",
      session_id: "cap-ws-active",
      role: "assistant",
      visibility: "visible",
      content:
        "FTS5 upgrade workstream hit a migration conflict on `chore/fts5-upgrade`. Inspect the branch or acknowledge once triaged.",
      metadata_json: JSON.stringify({
        captainMessageKind: "alert",
        title: "FTS5 migration conflict",
        relatedSessionIds: ["ws-5"],
        notificationId: "notif-alert-1",
      }),
      created_at: nowIso,
    },
  ],
  "cap-ws-empty": [],
  "cap-proj-empty": [],
  "ws-1": [
    {
      id: "w1-m1",
      session_id: "ws-1",
      role: "user",
      content: "Review PR #59 and summarize verdict.",
      created_at: nowIso,
    },
    {
      id: "w1-m2",
      session_id: "ws-1",
      role: "assistant",
      content:
        "## Verdict: **Ready to Approve** *(pending Frontend CI green)*\n\nCommit `b081573` cleans up the workstream drawer and passes all unit tests.",
      created_at: nowIso,
    },
  ],
  "ws-2": [
    {
      id: "w2-m1",
      session_id: "ws-2",
      role: "assistant",
      content: "Updating border tokens in `SessionView.tsx` and verifying contrast ratios.",
      created_at: nowIso,
    },
  ],
  "ws-3": [
    {
      id: "w3-m1",
      session_id: "ws-3",
      role: "assistant",
      content: "Refactored auth middleware. Waiting for approval to run `cargo test --workspace`.",
      created_at: nowIso,
    },
  ],
  "ws-4": [
    {
      id: "w4-m1",
      session_id: "ws-4",
      role: "assistant",
      content: "Merged PR #104 into main after CI passed.",
      created_at: nowIso,
    },
  ],
  "ws-5": [
    {
      id: "w5-m1",
      session_id: "ws-5",
      role: "assistant",
      content: "Build failed: migration checksum mismatch on test fixture.",
      created_at: nowIso,
    },
  ],
  "plan-1": [
    {
      id: "p1-m1",
      session_id: "plan-1",
      role: "user",
      content: "/grill-me\n\nLet's design a first-class Plan / Grill-Me slide-over drawer in Captain & Simple Mode with 1-click Send to Captain handoff.",
      created_at: twoHoursAgoIso,
    },
    {
      id: "p1-m2",
      session_id: "plan-1",
      role: "assistant",
      content: "## Finalized Implementation Plan\n\n1. **Backend Isolation**: Add `session_kind = \"planning\"` and exclude planning drafts from `list_captain_workstreams`, Mission Control Kanban, `maxConcurrentLocalWorkstreams`, and `[Captain Event Batch]` rollup.\n2. **Slide-Over Drawer**: Mount `CaptainPlanDrawer` beside the Captain header with draft tabs, `+ New Plan` starter cards (`Grill Me`, `Draft Spec / Plan`, `Freeform Brainstorm`), and `SearchableConfigSelect` project picker.\n3. **1-Click Handoff**: Sticky footer bar with **Send to Captain** (direct dispatch) and **Insert into Composer** (review/edit before sending).",
      created_at: nowIso,
    },
  ],
  "ws-6": [
    {
      id: "w6-m1",
      session_id: "ws-6",
      role: "assistant",
      content: "Polished 3-step onboarding wizard copy and screenshots.",
      created_at: nowIso,
    },
  ],
};

let wakeupsByCaptain = {
  "cap-ws-active": [
    {
      id: "wakeup-pr-ci",
      sessionId: "cap-ws-active",
      dedupeKey: "pr-59-ci",
      reason: "Wake when PR #59 CI checks turn green",
      fireAt: new Date(nowMs + 45 * 1000).toISOString(),
      intervalSeconds: 60,
      maxFires: 1,
      fireCount: 0,
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastFiredAt: null,
      checkCommand: "gh pr checks 59 --watch=false",
      checkCwd: "C:\\dev\\helix-acp",
      wakeOn: "exit_0",
      lastCheckOutputHash: null,
      checkCount: 4,
      maxChecks: 60,
      checkTimeoutSeconds: 15,
    },
    {
      id: "wakeup-release-diff",
      sessionId: "cap-ws-active",
      dedupeKey: "staging-version",
      reason: "Wake when staging build version changes",
      fireAt: new Date(nowMs + 5 * 60 * 1000).toISOString(),
      intervalSeconds: 120,
      maxFires: 1,
      fireCount: 0,
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastFiredAt: null,
      checkCommand: "curl -sf https://staging.helix.internal/version",
      checkCwd: null,
      wakeOn: "output_changed",
      lastCheckOutputHash: "a3f5c9e1d2b40812",
      checkCount: 12,
      maxChecks: 30,
      checkTimeoutSeconds: 10,
    },
    {
      id: "wakeup-deploy-health",
      sessionId: "cap-ws-active",
      dedupeKey: "staging-health",
      reason: "Verify staging deployment health after auth migration",
      fireAt: new Date(nowMs + 12 * 60 * 1000).toISOString(),
      intervalSeconds: 300,
      maxFires: 5,
      fireCount: 1,
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastFiredAt: nowIso,
      checkCommand: null,
      checkCwd: null,
      wakeOn: null,
      lastCheckOutputHash: null,
      checkCount: 0,
      maxChecks: null,
      checkTimeoutSeconds: null,
    },
  ],
  "ws-1": [
    {
      id: "wakeup-ws1-ci",
      sessionId: "ws-1",
      dedupeKey: "pr-59-ci",
      reason: "Wait for PR #59 CI checks to pass",
      fireAt: new Date(nowMs + 42 * 1000).toISOString(),
      intervalSeconds: 30,
      maxFires: 1,
      fireCount: 0,
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastFiredAt: null,
      checkCommand: "gh pr checks 59 --watch=false",
      checkCwd: "C:\\dev\\helix-acp\\.worktrees\\pr-59",
      wakeOn: "exit_0",
      lastCheckOutputHash: null,
      checkCount: 3,
      maxChecks: 60,
      checkTimeoutSeconds: 15,
    },
  ],
};

let workstreamsByCaptain = {
  "cap-ws-active": [
    {
      sessionId: "ws-7",
      title: "Add WebSocket heartbeat metrics",
      projectId: "proj-2",
      projectName: "cloud-workers",
      projectAccentColor: "#10b981",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\cloud-workers\\.worktrees\\ws-heartbeat",
      worktreeBranch: "feat/ws-heartbeat",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "idle",
      workstreamStatus: null,
      dismissedAt: null,
      lastMessagePreview:
        "Queued behind auth middleware refactor; waiting for worker slot.",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      sessionId: "ws-3",
      title: "Migrate auth middleware",
      projectId: "proj-2",
      projectName: "cloud-workers",
      projectAccentColor: "#10b981",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\cloud-workers\\.worktrees\\auth-v2",
      worktreeBranch: "refactor/auth-v2",
      isRunning: false,
      hasPendingPermission: true,
      hasPendingQuestion: false,
      state: "needs_you",
      workstreamStatus: null,
      dismissedAt: null,
      lastMessagePreview:
        "Waiting for approval to run `cargo test --workspace` before pushing.",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      sessionId: "ws-2",
      title: "Fix dark mode contrast",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\contrast",
      worktreeBranch: "feat/contrast-polish",
      isRunning: true,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "running",
      workstreamStatus: null,
      dismissedAt: null,
      teamworkRunId: "tw-run-qa-1",
      teamworkRunStatus: "running",
      teamworkCompletedTasks: 2,
      teamworkTotalTasks: 4,
      lastMessagePreview:
        "### Progress\n- Updated **border tokens** in `SessionView.tsx`\n- Running *Vitest* suite now...",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      sessionId: "ws-release-139",
      title: "Release v0.1.139",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.helix-worktrees\\helix-5f255881",
      worktreeBranch: "helix/5f255881",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "merged",
      workstreamStatus: "merged",
      dismissedAt: null,
      activeWakeupCount: 1,
      nextWakeupAt: new Date(nowMs + 45 * 1000).toISOString(),
      nextWakeupLabel: "release-v0-1-139-ci",
      startedAt: new Date(nowMs - 32 * 60 * 1000).toISOString(),
      completedAt: new Date(nowMs - 14 * 60 * 1000).toISOString(),
      lastMessagePreview:
        "Pushed release v0.1.139 to main; watching GitHub Actions release workflow.",
      createdAt: new Date(nowMs - 32 * 60 * 1000).toISOString(),
      updatedAt: new Date(nowMs - 14 * 60 * 1000).toISOString(),
    },
    {
      sessionId: "ws-1",
      title: "Review PR #59",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\pr-59",
      worktreeBranch: "fix/pr-59-review",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "ready",
      workstreamStatus: "ready",
      dismissedAt: null,
      prUrl: "https://github.com/toolsmith-dev/helix/pull/59",
      lastMessagePreview:
        "## Verdict: **Ready to Approve** *(pending Frontend CI green)* Commit `b081573` cleans up the [workstream drawer](https://example.com) and passes all checks.",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      sessionId: "ws-4",
      title: "Add telemetry exporter",
      projectId: "proj-2",
      projectName: "cloud-workers",
      projectAccentColor: "#10b981",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\cloud-workers\\.worktrees\\otel",
      worktreeBranch: "feat/otel-export",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "merged",
      workstreamStatus: "merged",
      dismissedAt: null,
      prUrl: "https://github.com/toolsmith-dev/helix/pull/104",
      lastMessagePreview: "Merged PR #104 into main after CI passed.",
      createdAt: twoHoursAgoIso,
      updatedAt: twoHoursAgoIso,
    },
    {
      sessionId: "ws-5",
      title: "Upgrade SQLite FTS5 index",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\fts5",
      worktreeBranch: "chore/fts5-upgrade",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "failed",
      workstreamStatus: "failed",
      dismissedAt: null,
      lastMessagePreview:
        "Build failed: migration checksum mismatch on test fixture.",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      sessionId: "ws-6",
      title: "Update onboarding copy",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\onboarding-copy",
      worktreeBranch: "docs/onboarding-copy",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "ready",
      workstreamStatus: "ready",
      dismissedAt: threeDaysAgoIso,
      lastMessagePreview:
        "Polished 3-step onboarding wizard copy and screenshots.",
      createdAt: threeDaysAgoIso,
      updatedAt: threeDaysAgoIso,
    },
    {
      sessionId: "ws-8",
      title: "Refactor ACP stdio transport",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-ws-active",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\acp-stdio",
      worktreeBranch: "refactor/acp-stdio",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "merged",
      workstreamStatus: "merged",
      dismissedAt: null,
      prUrl: "https://github.com/toolsmith-dev/helix/pull/88",
      lastMessagePreview:
        "Merged PR #88: zero-copy framing for ACP stdio JSON-RPC messages.",
      createdAt: fourteenDaysAgoIso,
      updatedAt: fourteenDaysAgoIso,
    },
    {
      sessionId: "ws-4",
      title: "Benchmark memory profiler",
      projectId: "proj-1",
      projectName: "helix-acp",
      agentConnectionId: "agent-claude",
      worktreePath: "C:\\dev\\helix-acp\\.worktrees\\mem-profiler",
      worktreeBranch: "perf/mem-profiler",
      isRunning: false,
      isQueued: true,
      queueItemId: "queue-ws-4",
      queuePosition: 1,
      queueReason: "ram_pressure",
      queueReasonDetail: "Host RAM at 88% (limit 85%) — queued until resources drop",
      queuedAt: nowIso,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      lastMessagePreview:
        "Queued to run memory benchmarks across crates/helix-core once host RAM drops below 85%.",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ],
};

let pendingPermissions = [
  {
    requestId: "perm-1",
    sessionId: "ws-3",
    toolCallId: "tc-1",
    title: "Run cargo test --workspace",
    kind: "execute",
    rawInput: { command: "cargo test --workspace" },
    options: [
      { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
    createdAt: nowIso,
  },
];

let notifications = [
  {
    id: "notif-milestone-1",
    projectId: "proj-1",
    sessionId: "cap-ws-active",
    kind: "captain_milestone",
    urgency: "action_needed",
    title: "**PR #59** review ready to merge (`fix/pr-59-review`)",
    body: "Review **[PR #59](https://github.com/toolsmith-dev/helix/pull/59)** passed all unit checks on `fix/pr-59-review`:\n- Verified **Dark & Light** contrast polish\n- Zero regressions in `npm test`",
    actionPayloadJson: JSON.stringify({
      captainSessionId: "cap-ws-active",
      messageId: "m2",
      relatedSessionIds: ["ws-1"],
      workstreamStatus: "ready",
      needsAttention: true,
      suggestedActions: [
        { label: "Merge PR #59", prompt: "Go ahead and merge PR #59 into main." },
        { label: "Open draft PR", prompt: "Open a draft PR for the contrast polish branch." },
        { label: "Hold for QA", prompt: "Hold off merging until full QA finishes." },
      ],
    }),
    readAt: null,
    dismissedAt: null,
    createdAt: nowIso,
  },
  {
    id: "notif-milestone-2",
    projectId: "proj-2",
    sessionId: "cap-ws-active",
    kind: "captain_milestone",
    urgency: "info",
    title: "**Telemetry exporter** merged into `main`",
    body: "Shipped **[PR #104](https://github.com/toolsmith-dev/helix/pull/104)** (`feat/otel-export`):\n- All CI checks green\n- Cleaned up merged worktree automatically",
    actionPayloadJson: JSON.stringify({
      captainSessionId: "cap-ws-active",
      messageId: "w4-m1",
      relatedSessionIds: ["ws-4"],
      workstreamStatus: "merged",
      needsAttention: false,
      suggestedActions: [],
    }),
    readAt: null,
    dismissedAt: null,
    createdAt: nowIso,
  },
  {
    id: "notif-alert-1",
    projectId: "proj-1",
    sessionId: "cap-ws-active",
    kind: "error",
    urgency: "action_needed",
    title: "FTS5 migration conflict",
    body: "FTS5 upgrade workstream hit a migration conflict on `chore/fts5-upgrade`.",
    actionPayloadJson: JSON.stringify({
      captainSessionId: "cap-ws-active",
      messageId: "m4",
      captainMessageKind: "alert",
      relatedSessionIds: ["ws-5"],
      needsAttention: true,
    }),
    readAt: null,
    dismissedAt: null,
    createdAt: nowIso,
  },
];

let mockPullRequests = [];
let mockPullRequestDiffs = {};

if (IS_CAPTAIN_WORKFLOW) {
  uiSettings = {
    ...uiSettings,
    uiMode: "advanced",
    onboardingCompleted: true,
    maxConcurrentLocalWorkstreams: 3,
  };

  projects = [
    {
      id: "proj-1",
      name: "helix-api",
      description: "Core API gateway, auth, rate-limiting & response caching",
      instructions: "",
      working_dir: "C:\\dev\\helix-api",
      default_agent_connection_id: "agent-claude",
      default_config_options: "{}",
      permission_policy: "ask",
      lifecycle_status: "active",
      accent_color: "#6366f1",
      pinned: true,
      sort_order: 0,
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "proj-2",
      name: "cloud-workers",
      description: "Billing webhooks, telemetry & distributed workers",
      instructions: "",
      working_dir: "C:\\dev\\cloud-workers",
      default_agent_connection_id: "agent-claude",
      default_config_options: "{}",
      permission_policy: "ask",
      lifecycle_status: "active",
      accent_color: "#10b981",
      pinned: false,
      sort_order: 1,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];

  sessions = [
    {
      id: "cap-ws-active",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-cap-cw",
      session_kind: "captain",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "ws-oauth",
      project_id: "proj-1",
      title: "OAuth PKCE token refresh",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-ws-oauth",
      session_kind: "chat",
      parent_session_id: "cap-ws-active",
      worktree_path: "C:\\dev\\helix-api\\.helix-worktrees\\oauth-pkce",
      worktree_branch: "feat/oauth-pkce-refresh",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "ws-stripe",
      project_id: "proj-2",
      title: "Stripe webhook idempotency",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-ws-stripe",
      session_kind: "chat",
      parent_session_id: "cap-ws-active",
      worktree_path: "C:\\dev\\cloud-workers\\.helix-worktrees\\stripe-idempotency",
      worktree_branch: "fix/stripe-webhook-idempotency",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "ws-ratelimit",
      project_id: "proj-1",
      title: "Rate-limit middleware",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-ws-ratelimit",
      session_kind: "chat",
      parent_session_id: "cap-ws-active",
      worktree_path: "C:\\dev\\helix-api\\.helix-worktrees\\rate-limit",
      worktree_branch: "feat/rate-limit-middleware",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "ws-otel",
      project_id: "proj-2",
      title: "OpenTelemetry exporter",
      agent_connection_id: "agent-claude",
      acp_session_id: null,
      session_kind: "chat",
      parent_session_id: "cap-ws-active",
      worktree_path: "C:\\dev\\cloud-workers\\.helix-worktrees\\otel-exporter",
      worktree_branch: "feat/otel-exporter",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "ws-cache",
      project_id: "proj-1",
      title: "API caching PR #412",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-ws-cache",
      session_kind: "chat",
      parent_session_id: "cap-ws-active",
      worktree_path: "C:\\dev\\helix-api\\.helix-worktrees\\api-cache-412",
      worktree_branch: "feat/api-cache-pr-412",
      workstream_status: "ready",
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];

  messagesBySession = {
    "cap-ws-active": [
      {
        id: "m1",
        session_id: "cap-ws-active",
        role: "user",
        content:
          "Run our 5-workstream sprint: OAuth PKCE token refresh via Agent Teamwork, plus Standard worktrees for Stripe webhook idempotency, Rate-limit middleware, OpenTelemetry exporter, and API caching PR #412.",
        created_at: twoHoursAgoIso,
      },
      {
        id: "m2",
        session_id: "cap-ws-active",
        role: "assistant",
        content:
          "Dispatched **5 isolated workstreams** across `helix-api` and `cloud-workers`:\n\n- **OAuth PKCE token refresh** — **Agent Teamwork** squad active (`2/4` tasks complete).\n- **Stripe webhook idempotency** — paused for your replay-guard decision.\n- **Rate-limit middleware** — running sliding-window tests on `feat/rate-limit-middleware`.\n- **OpenTelemetry exporter** — queued for next local worker slot.\n- **API caching PR #412** — all 48 checks green; armed a **0-token wakeup** (`gh pr checks 412 · exit 0`).",
        created_at: twoHoursAgoIso,
      },
      {
        id: "m3",
        session_id: "cap-ws-active",
        role: "assistant",
        visibility: "visible",
        content:
          "**Stripe webhook idempotency** (`fix/stripe-webhook-idempotency`) is waiting on your storage choice before generating the migration. Pick a strategy to unblock the agent:",
        metadata_json: JSON.stringify({
          captainMessageKind: "alert",
          title: "Stripe webhook idempotency — decision needed",
          relatedSessionIds: ["ws-stripe"],
          notificationId: "notif-cw-alert-stripe",
          suggestedActions: [
            {
              label: "Postgres unique event_id (Recommended)",
              prompt:
                "Use a Postgres unique event_id table for Stripe webhook idempotency and resume.",
            },
            {
              label: "Redis 24h TTL",
              prompt:
                "Use Redis with a 24h TTL for Stripe webhook idempotency and resume.",
            },
          ],
        }),
        created_at: nowIso,
      },
      {
        id: "m4",
        session_id: "cap-ws-active",
        role: "assistant",
        visibility: "visible",
        content:
          "**API caching PR #412** (`feat/api-cache-pr-412`) passed all 48 unit & integration checks (`gh pr checks 412 · exit 0`). Diff is clean (+184 / -22 across 4 files) and ready to merge.",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #412 verified · Ready to merge",
          relatedSessionIds: ["ws-cache"],
          notificationId: "notif-cw-milestone-412",
          suggestedActions: [
            {
              label: "Merge PR #412 into main",
              prompt:
                "Squash and merge PR #412 into main and clean up the worktree.",
            },
            {
              label: "Inspect branch diff",
              prompt: "Open the branch diff for PR #412 before merging.",
            },
          ],
        }),
        created_at: nowIso,
      },
    ],
    "ws-oauth": [
      {
        id: "wo-m1",
        session_id: "ws-oauth",
        role: "user",
        content:
          "Implement OAuth PKCE token refresh with rotation & reuse detection using Agent Teamwork.",
        created_at: twoHoursAgoIso,
      },
      {
        id: "wo-m2",
        session_id: "ws-oauth",
        role: "assistant",
        content:
          "Teamwork run `2/4` complete: PKCE verifier schema and token rotation service merged; running security integration tests now.",
        created_at: nowIso,
      },
    ],
    "ws-stripe": [
      {
        id: "ws-m1",
        session_id: "ws-stripe",
        role: "assistant",
        content:
          "Paused before writing the idempotency migration: should we back replay guards with a Postgres unique `event_id` table or Redis 24h TTL?",
        created_at: nowIso,
      },
    ],
    "ws-ratelimit": [
      {
        id: "wr-m1",
        session_id: "ws-ratelimit",
        role: "assistant",
        content:
          "Implementing sliding-window token bucket middleware and burst-limit fixtures in `src/middleware/rateLimit.ts`.",
        created_at: nowIso,
      },
    ],
    "ws-otel": [
      {
        id: "wt-m1",
        session_id: "ws-otel",
        role: "assistant",
        content:
          "Queued for next local worker slot to wire OTLP trace batching and span attributes.",
        created_at: nowIso,
      },
    ],
    "ws-cache": [
      {
        id: "wc-m1",
        session_id: "ws-cache",
        role: "user",
        content:
          "Implement API response caching with ETag + stale-while-revalidate headers and verify PR #412.",
        created_at: twoHoursAgoIso,
      },
      {
        id: "wc-m2",
        session_id: "ws-cache",
        role: "assistant",
        content:
          "## PR #412 Verified · Ready to Merge\n\n- **48/48 tests passing** (`vitest run src/cache`)\n- **Cache hit-rate +64%**, p95 latency `-118ms`\n- `gh pr checks 412` exited `0` — open **Review** in the side panel to inspect the 4-file branch diff.",
        created_at: nowIso,
      },
    ],
  };

  wakeupsByCaptain = {
    "cap-ws-active": [
      {
        id: "wakeup-pr-412-ci",
        sessionId: "cap-ws-active",
        dedupeKey: "0 tokens",
        reason: "Watch PR #412 CI checks until green",
        fireAt: new Date(nowMs + 35 * 1000).toISOString(),
        intervalSeconds: 30,
        maxFires: 1,
        fireCount: 0,
        status: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
        lastFiredAt: null,
        checkCommand: "gh pr checks 412",
        checkCwd: "C:\\dev\\helix-api",
        wakeOn: "exit_0",
        lastCheckOutputHash: null,
        checkCount: 6,
        maxChecks: 60,
        checkTimeoutSeconds: 15,
      },
      {
        id: "wakeup-oauth-teamwork",
        sessionId: "cap-ws-active",
        dedupeKey: "oauth-teamwork",
        reason: "Wake when OAuth PKCE Teamwork squad reaches 4/4 tasks",
        fireAt: new Date(nowMs + 4 * 60 * 1000).toISOString(),
        intervalSeconds: 120,
        maxFires: 1,
        fireCount: 0,
        status: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
        lastFiredAt: null,
        checkCommand: null,
        checkCwd: null,
        wakeOn: "child_state_changed",
        lastCheckOutputHash: null,
        checkCount: 0,
        maxChecks: null,
        checkTimeoutSeconds: null,
      },
    ],
  };

  workstreamsByCaptain = {
    "cap-ws-active": [
      {
        sessionId: "ws-stripe",
        title: "Stripe webhook idempotency",
        projectId: "proj-2",
        projectName: "cloud-workers",
        projectAccentColor: "#10b981",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\cloud-workers\\.helix-worktrees\\stripe-idempotency",
        worktreeBranch: "fix/stripe-webhook-idempotency",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: true,
        state: "needs_you",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview:
          "Needs decision: Postgres unique event_id table vs Redis 24h TTL for replay guard.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        sessionId: "ws-oauth",
        title: "OAuth PKCE token refresh",
        projectId: "proj-1",
        projectName: "helix-api",
        projectAccentColor: "#6366f1",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\helix-api\\.helix-worktrees\\oauth-pkce",
        worktreeBranch: "feat/oauth-pkce-refresh",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        isTeamwork: true,
        teamworkStatus: "running",
        teamworkRunId: "tw-run-oauth",
        teamworkRunStatus: "running",
        teamworkCompletedTasks: 2,
        teamworkTotalTasks: 4,
        lastMessagePreview:
          "Implementing PKCE verifier rotation and refresh token reuse detection across auth tests.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        sessionId: "ws-ratelimit",
        title: "Rate-limit middleware",
        projectId: "proj-1",
        projectName: "helix-api",
        projectAccentColor: "#6366f1",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\helix-api\\.helix-worktrees\\rate-limit",
        worktreeBranch: "feat/rate-limit-middleware",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview:
          "Running sliding-window token bucket tests across burst & steady-state fixtures.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        sessionId: "ws-otel",
        title: "OpenTelemetry exporter",
        projectId: "proj-2",
        projectName: "cloud-workers",
        projectAccentColor: "#10b981",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\cloud-workers\\.helix-worktrees\\otel-exporter",
        worktreeBranch: "feat/otel-exporter",
        isRunning: false,
        isQueued: true,
        queueItemId: "queue-ws-otel",
        queuePosition: 1,
        queueReason: "concurrency_limit",
        queueReasonDetail: "3/3 local worker slots active — queued next",
        queuedAt: nowIso,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "idle",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview:
          "Queued for next worker slot to wire OTLP trace batching and span exporters.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        sessionId: "ws-cache",
        title: "API caching PR #412",
        projectId: "proj-1",
        projectName: "helix-api",
        projectAccentColor: "#6366f1",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\helix-api\\.helix-worktrees\\api-cache-412",
        worktreeBranch: "feat/api-cache-pr-412",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        workstreamStatus: "ready",
        dismissedAt: null,
        prUrl: "https://github.com/toolsmith-dev/helix/pull/412",
        lastMessagePreview:
          "PR #412 verified · 48/48 tests green, cache hit-rate +64%, ready to merge.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  };

  pendingPermissions = [
    {
      requestId: "perm-cw-1",
      sessionId: "ws-ratelimit",
      toolCallId: "tc-cw-1",
      title: "Run pnpm test -- rateLimit",
      kind: "execute",
      rawInput: { command: "pnpm test -- rateLimit" },
      options: [
        { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
      createdAt: nowIso,
    },
  ];

  notifications = [
    {
      id: "notif-cw-alert-stripe",
      projectId: "proj-2",
      sessionId: "cap-ws-active",
      kind: "error",
      urgency: "action_needed",
      title: "Stripe webhook idempotency — decision needed",
      body: "Paused before writing the migration on `fix/stripe-webhook-idempotency`. Pick Postgres unique `event_id` table or Redis 24h TTL.",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-ws-active",
        messageId: "m3",
        captainMessageKind: "alert",
        relatedSessionIds: ["ws-stripe"],
        needsAttention: true,
        suggestedActions: [
          {
            label: "Postgres unique event_id (Recommended)",
            prompt:
              "Use a Postgres unique event_id table for Stripe webhook idempotency and resume.",
          },
          {
            label: "Redis 24h TTL",
            prompt:
              "Use Redis with a 24h TTL for Stripe webhook idempotency and resume.",
          },
        ],
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: nowIso,
    },
    {
      id: "notif-cw-milestone-412",
      projectId: "proj-1",
      sessionId: "cap-ws-active",
      kind: "captain_milestone",
      urgency: "action_needed",
      title: "PR #412 verified · Ready to merge",
      body: "**API caching PR #412** (`feat/api-cache-pr-412`) passed all 48 tests (`gh pr checks 412 · exit 0`). Diff reviewed (+184 / -22) and ready to merge.",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-ws-active",
        messageId: "m4",
        captainMessageKind: "milestone",
        relatedSessionIds: ["ws-cache"],
        workstreamStatus: "ready",
        needsAttention: true,
        suggestedActions: [
          {
            label: "Merge PR #412 into main",
            prompt:
              "Squash and merge PR #412 into main and clean up the worktree.",
          },
          {
            label: "Inspect branch diff",
            prompt: "Open the branch diff for PR #412 before merging.",
          },
        ],
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: nowIso,
    },
  ];

  mockPullRequests = [
    {
      provider: "github",
      number: 412,
      title: "feat(cache): ETag & stale-while-revalidate API response caching",
      url: "https://github.com/toolsmith-dev/helix/pull/412",
      state: "open",
      isDraft: false,
      headBranch: "feat/api-cache-pr-412",
      baseBranch: "main",
      author: { login: "helix-captain", displayName: "Helix Captain" },
      labels: [
        { name: "ready-to-merge", color: "10b981" },
        { name: "performance", color: "6366f1" },
      ],
      checksState: "passing",
      reviewDecision: "approved",
      requestedReviewers: [],
      isAuthoredByViewer: true,
      isReviewRequested: false,
      commentCount: 2,
      changedFiles: 4,
      additions: 184,
      deletions: 22,
      mergeable: true,
      mergeStateStatus: "clean",
      createdAt: twoHoursAgoIso,
      updatedAt: nowIso,
    },
  ];

  mockPullRequestDiffs = {
    412: [
      {
        path: "src/cache/responseCache.ts",
        status: "modified",
        added: 86,
        removed: 14,
        diff: "@@ -18,9 +18,16 @@ export class ResponseCache {\n-  async get(key: string): Promise<CachedEntry | null> {\n-    return this.store.get(key) ?? null;\n+  async getWithSWR(key: string, revalidate: () => Promise<Response>): Promise<CachedEntry | null> {\n+    const entry = this.store.get(key);\n+    if (!entry) return null;\n+    if (entry.isStale && !this.inflight.has(key)) {\n+      this.inflight.set(key, revalidate().finally(() => this.inflight.delete(key)));\n+    }\n+    return entry;\n   }\n }",
      },
      {
        path: "src/middleware/cacheHeaders.ts",
        status: "added",
        added: 48,
        removed: 0,
        diff: "@@ -0,0 +1,10 @@\n+import crypto from \"node:crypto\";\n+\n+export function applyCacheHeaders(res: Response, body: string, maxAgeSec = 60) {\n+  const etag = `W/\"${crypto.createHash(\"sha256\").update(body).digest(\"hex\").slice(0, 16)}\"`;\n+  res.headers.set(\"ETag\", etag);\n+  res.headers.set(\"Cache-Control\", `public, max-age=${maxAgeSec}, stale-while-revalidate=300`);\n+  return etag;\n+}",
      },
      {
        path: "src/cache/responseCache.test.ts",
        status: "modified",
        added: 38,
        removed: 6,
        diff: "@@ -42,4 +42,9 @@ describe(\"ResponseCache\", () => {\n   it(\"serves stale entry while revalidating in background\", async () => {\n+    const revalidate = vi.fn().mockResolvedValue(freshResponse);\n+    const hit = await cache.getWithSWR(\"GET:/v1/projects\", revalidate);\n+    expect(hit?.status).toBe(200);\n+    expect(revalidate).toHaveBeenCalledTimes(1);\n   });\n });",
      },
      {
        path: "docs/api-caching.md",
        status: "modified",
        added: 12,
        removed: 2,
        diff: "@@ -10,2 +10,5 @@\n ## Caching Strategy\n-Responses are cached for 60s without revalidation.\n+Responses emit weak `ETag` headers and `stale-while-revalidate=300`.\n+Verified in PR #412 (+64% cache hit rate, -118ms p95).",
      },
    ],
  };
}

const LIVE_CONTEXT_SWITCH_MODELS = [
  {
    value: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    description: "Balanced speed and depth for day to day work",
  },
  {
    value: "claude-opus-4-1",
    name: "Claude Opus 4.1",
    description: "Deepest reasoning for complex debugging",
  },
  {
    value: "gemini-2-5-pro",
    name: "Gemini 2.5 Pro",
    description: "Long context analysis and review",
  },
  {
    value: "gpt-5-codex",
    name: "GPT-5 Codex",
    description: "Focused code generation",
  },
];

function buildSeededAgentConfigOptions() {
  return [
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
        { value: "gpt-5-codex", name: "GPT-5 Codex" },
      ],
    },
    {
      id: "thinking",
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
}

function buildLiveContextSwitchConfigOptions(currentValue = "claude-sonnet-4-5") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: LIVE_CONTEXT_SWITCH_MODELS,
    },
  ];
}

if (IS_LIVE_CONTEXT_SWITCH) {
  uiSettings = {
    ...uiSettings,
    uiMode: "simple",
    onboardingCompleted: true,
    contextTransferDefault: "ask",
  };

  projects = [
    {
      id: "proj-1",
      name: "helix-acp",
      description: "Helix ACP desktop & web harness",
      instructions: "",
      working_dir: "C:\\dev\\helix-acp",
      default_agent_connection_id: "agent-claude",
      default_config_options: "{}",
      permission_policy: "ask",
      lifecycle_status: "active",
      accent_color: "#6366f1",
      pinned: true,
      sort_order: 0,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];

  sessions = [
    {
      id: "switch-demo",
      project_id: "proj-1",
      title: "Stabilize webhook retries",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-switch-demo",
      session_kind: "standard",
      parent_session_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cap-switch",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-cap-switch",
      session_kind: "captain",
      parent_session_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];

  messagesBySession = {
    "cap-switch": [
      {
        id: "cs-m1",
        session_id: "cap-switch",
        role: "assistant",
        content:
          "Webhook retry workstream is ready. Open it from the Workstreams drawer to continue the conversation and hand it to a stronger model.",
        created_at: nowIso,
      },
    ],
    "switch-demo": [
      {
        id: "sd-m1",
        session_id: "switch-demo",
        role: "user",
        content:
          "Webhook retries are firing twice whenever Stripe times out. Can you trace the retry path?",
        created_at: nowIso,
      },
      {
        id: "sd-m2",
        session_id: "switch-demo",
        role: "assistant",
        content:
          "I traced the duplicate deliveries to `src/webhooks/retryWorker.ts`. The worker queues a retry before the first attempt settles, so a slow Stripe response leaves two jobs in flight. Next I will add a delivery idempotency key and keep the existing exponential backoff.",
        created_at: nowIso,
      },
      {
        id: "sd-m3",
        session_id: "switch-demo",
        role: "user",
        content:
          "Cap it at five attempts and drop duplicate events. Also add a little jitter so retries do not bunch up.",
        created_at: nowIso,
      },
      {
        id: "sd-m4",
        session_id: "switch-demo",
        role: "assistant",
        content:
          "Here is the plan:\n\n1. Persist a delivery key in `webhook_deliveries` and skip duplicate keys in the worker.\n2. Keep exponential backoff capped at five attempts.\n3. Add 0 to 250 ms jitter per attempt.\n4. Cover timeout, duplicate event, and jitter cases with worker tests.",
        created_at: nowIso,
      },
      {
        id: "sd-m5",
        session_id: "switch-demo",
        role: "user",
        content:
          "Good. Update the retry worker and make sure the tests cover the timeout path.",
        created_at: nowIso,
      },
      {
        id: "sd-m6",
        session_id: "switch-demo",
        role: "assistant",
        content:
          "Updated `src/webhooks/retryWorker.ts` with the delivery key guard and jittered backoff. Remaining work: finish the timeout retry test and run the webhook test suite.",
        created_at: nowIso,
      },
    ],
  };

  workstreamsByCaptain = {
    "cap-switch": [
      {
        sessionId: "switch-demo",
        title: "Stabilize webhook retries",
        projectId: "proj-1",
        projectName: "helix-acp",
        projectAccentColor: "#6366f1",
        parentSessionId: "cap-switch",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\helix-acp\\.worktrees\\webhook-retries",
        worktreeBranch: "fix/webhook-retries",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "idle",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview:
          "Updated retryWorker.ts with the delivery key guard and jittered backoff.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  };
  pendingPermissions = [];
  notifications = [];
  mockWorkflowGates = [];
}

// -- Live overview promo scenario -----------------------------------------
let mockPullRequestDetails = {};
let mockIssueEntries = [];
let mockIssueDetails = {};
let mockAutomations = [];
let mockAutomationRuns = {};
let mockChatMacros = [];
let mockAgentSkills = [];
let mockMemoryConfig = null;
let mockMemories = [];
let mockPtys = new Map();
let mockPtyCounter = 0;
let mockBrowserState = null;

function liveOverviewPngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(liveOverviewCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function liveOverviewCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildLiveOverviewBrowserScreenshotBase64() {
  const width = 960;
  const height = 600;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    const t = y / height;
    const r = Math.round(8 + t * 12);
    const g = Math.round(14 + t * 18);
    const b = Math.round(28 + t * 30);
    for (let x = 0; x < width; x += 1) {
      const idx = row + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }
  const fill = (x0, y0, w, h, color) => {
    const xs = Math.max(0, x0);
    const xe = Math.min(width, x0 + w);
    const ys = Math.max(0, y0);
    const ye = Math.min(height, y0 + h);
    for (let y = ys; y < ye; y += 1) {
      const row = y * stride + 1;
      for (let x = xs; x < xe; x += 1) {
        const idx = row + x * 3;
        raw[idx] = color[0];
        raw[idx + 1] = color[1];
        raw[idx + 2] = color[2];
      }
    }
  };
  fill(0, 0, width, 56, [16, 22, 40]);
  fill(24, 18, 120, 20, [56, 189, 248]);
  fill(640, 18, 120, 20, [51, 65, 85]);
  fill(772, 18, 160, 20, [99, 102, 241]);
  fill(0, 56, 220, height - 56, [11, 17, 32]);
  fill(24, 90, 172, 34, [30, 41, 72]);
  fill(24, 144, 172, 30, [20, 30, 54]);
  fill(24, 190, 172, 30, [20, 30, 54]);
  fill(24, 236, 172, 30, [20, 30, 54]);
  fill(24, 282, 140, 30, [20, 30, 54]);
  fill(24, 372, 172, 1, [40, 52, 78]);
  fill(24, 396, 120, 14, [148, 163, 184]);
  fill(24, 430, 172, 72, [24, 34, 58]);
  fill(260, 92, 660, 170, [26, 34, 62]);
  fill(286, 118, 360, 26, [226, 232, 240]);
  fill(286, 158, 460, 16, [100, 116, 139]);
  fill(286, 184, 390, 16, [100, 116, 139]);
  fill(286, 216, 150, 30, [139, 92, 246]);
  fill(452, 216, 120, 30, [34, 211, 238]);
  fill(260, 288, 200, 210, [20, 29, 52]);
  fill(484, 288, 200, 210, [20, 29, 52]);
  fill(708, 288, 212, 210, [20, 29, 52]);
  fill(280, 310, 100, 12, [148, 163, 184]);
  fill(280, 336, 160, 18, [226, 232, 240]);
  fill(280, 370, 140, 10, [100, 116, 139]);
  fill(280, 440, 150, 28, [16, 185, 129]);
  fill(504, 310, 100, 12, [148, 163, 184]);
  fill(504, 336, 160, 18, [226, 232, 240]);
  fill(504, 370, 140, 10, [100, 116, 139]);
  fill(504, 440, 150, 28, [56, 189, 248]);
  fill(728, 310, 100, 12, [148, 163, 184]);
  fill(728, 336, 172, 18, [226, 232, 240]);
  fill(728, 370, 136, 10, [100, 116, 139]);
  fill(728, 440, 150, 28, [245, 158, 11]);
  fill(260, 528, 660, 40, [13, 19, 36]);
  fill(286, 542, 220, 12, [100, 116, 139]);
  fill(760, 542, 130, 12, [56, 189, 248]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    liveOverviewPngChunk("IHDR", ihdr),
    liveOverviewPngChunk("IDAT", zlib.deflateSync(raw)),
    liveOverviewPngChunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

function buildLiveOverviewBrowserState(url, opts = {}) {
  const target = String(url || "https://docs.helix.dev/");
  return {
    sessionId: "overview-chat",
    url: target,
    title: opts.title || "Helix Docs: Live Promo Overview",
    screenshotBase64: buildLiveOverviewBrowserScreenshotBase64(),
    elements: [],
    logs: [
      {
        timestamp: new Date().toISOString(),
        action: "navigate",
        detail: target,
      },
    ],
    cursor: opts.cursor ?? null,
    isOpen: true,
    open: true,
    headless: true,
    visible: true,
  };
}

function liveOverviewIssueCapabilities() {
  return {
    create: true,
    comment: true,
    setState: true,
    labels: true,
    workItemTypes: true,
    linkedPullRequests: true,
  };
}

function buildLiveOverviewPullRequestPage() {
  return {
    items: mockPullRequests.map((pr) => {
      const cloud = pr.number === 104;
      return {
        projectId: cloud ? "proj-2" : "proj-1",
        projectName: cloud ? "cloud-workers" : "helix-acp",
        repoPath: "toolsmith-dev/helix",
        host: "github.com",
        pr,
        linkedSessionCount: 1,
      };
    }),
    errors: [],
    configuredProjectCount: 2,
    linkedProjects: [
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        provider: "github",
        host: "github.com",
        repoPath: "toolsmith-dev/helix",
        defaultBranch: "main",
        prCount: mockPullRequests.filter((pr) => pr.number !== 104).length,
        hasMore: false,
        nextCursor: null,
        totalCount: mockPullRequests.length,
      },
      {
        projectId: "proj-2",
        projectName: "cloud-workers",
        provider: "github",
        host: "github.com",
        repoPath: "toolsmith-dev/helix",
        defaultBranch: "main",
        prCount: mockPullRequests.filter((pr) => pr.number === 104).length,
        hasMore: false,
        nextCursor: null,
        totalCount: 1,
      },
    ],
    unlinkedProjects: [],
  };
}

function buildLiveOverviewIssuePage() {
  return {
    items: mockIssueEntries,
    errors: [],
    configuredProjectCount: 2,
    page: 1,
    hasMore: false,
    linkedProjects: [
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        provider: "github",
        host: "github.com",
        repoPath: "toolsmith-dev/helix",
        issueScope: "repo",
        issueCount: mockIssueEntries.filter((entry) => entry.projectId === "proj-1").length,
        hasMore: false,
        capabilities: liveOverviewIssueCapabilities(),
      },
      {
        projectId: "proj-2",
        projectName: "cloud-workers",
        provider: "github",
        host: "github.com",
        repoPath: "toolsmith-dev/helix",
        issueScope: "repo",
        issueCount: mockIssueEntries.filter((entry) => entry.projectId === "proj-2").length,
        hasMore: false,
        capabilities: liveOverviewIssueCapabilities(),
      },
    ],
    unlinkedProjects: [],
  };
}

function findLiveOverviewPty(args) {
  const id = args?.ptyId ?? args?.id ?? null;
  if (id && mockPtys.has(id)) return mockPtys.get(id);
  return null;
}

if (IS_LIVE_OVERVIEW) {
  uiSettings = {
    ...uiSettings,
    uiMode: "simple",
    onboardingCompleted: true,
    contextTransferDefault: "ask",
  };

  sessions = [
    {
      id: "overview-chat",
      project_id: "proj-1",
      title: "Contrast polish follow-up",
      agent_connection_id: "agent-claude",
      acp_session_id: "acp-overview-chat",
      session_kind: "chat",
      parent_session_id: null,
      worktree_branch: "fix/pr-59-review",
      created_at: nowIso,
      updated_at: nowIso,
    },
    ...sessions,
  ];

  messagesBySession = {
    ...messagesBySession,
    "overview-chat": [
      {
        id: "oc-m1",
        session_id: "overview-chat",
        role: "user",
        content: "Review PR #59 and check the sidebar contrast regressions.",
        created_at: nowIso,
      },
      {
        id: "oc-m2",
        session_id: "overview-chat",
        role: "assistant",
        content:
          "I reviewed **PR #59** on `fix/pr-59-review`. The dark mode contrast fixes pass across the sidebar, badges, and headers. One gap remains: the unread badge needs a light theme contrast check.",
        created_at: nowIso,
      },
      {
        id: "oc-m3",
        session_id: "overview-chat",
        role: "user",
        content: "Nice, keep the token changes minimal.",
        created_at: nowIso,
      },
    ],
  };

  mockPullRequests = [
    {
      provider: "github",
      number: 59,
      title: "Dark mode contrast polish for sidebar badges",
      url: "https://github.com/toolsmith-dev/helix/pull/59",
      state: "open",
      isDraft: false,
      headBranch: "fix/pr-59-review",
      baseBranch: "main",
      author: { login: "maya", displayName: "Maya Chen" },
      labels: [
        { name: "ready-to-merge", color: "10b981" },
        { name: "ui", color: "6366f1" },
      ],
      checksState: "passing",
      reviewDecision: "approved",
      requestedReviewers: [],
      isAuthoredByViewer: false,
      isReviewRequested: true,
      commentCount: 3,
      changedFiles: 5,
      additions: 142,
      deletions: 28,
      mergeable: true,
      mergeStateStatus: "clean",
      createdAt: twoHoursAgoIso,
      updatedAt: nowIso,
    },
    {
      provider: "github",
      number: 104,
      title: "OpenTelemetry exporter for remote workers",
      url: "https://github.com/toolsmith-dev/helix/pull/104",
      state: "open",
      isDraft: false,
      headBranch: "feat/otel-export",
      baseBranch: "main",
      author: { login: "helix-captain", displayName: "Helix Captain" },
      labels: [{ name: "observability", color: "0ea5e9" }],
      checksState: "pending",
      reviewDecision: "pending",
      requestedReviewers: [{ login: "maya", displayName: "Maya Chen" }],
      isAuthoredByViewer: true,
      isReviewRequested: false,
      commentCount: 1,
      changedFiles: 7,
      additions: 322,
      deletions: 44,
      mergeable: true,
      mergeStateStatus: "clean",
      createdAt: threeDaysAgoIso,
      updatedAt: nowIso,
    },
  ];

  mockPullRequestDetails = {
    59: {
      body: "Polishes sidebar badge contrast in dark and light themes.\n\n- Raises unread badge foreground to WCAG AA\n- Aligns active tab and channel header tokens\n- Adds contrast regression coverage\n\nReady to squash and merge into `main`.",
      mergeable: true,
      mergeStateStatus: "clean",
      unresolvedThreadCount: 0,
      headSha: "b081573f4a2c9d1e",
      reviewers: [
        {
          actor: { login: "reviewer-bot", displayName: "Review Bot" },
          status: "approved",
        },
      ],
      checks: [
        { name: "vitest / ui-theme", status: "passing", detail: "42/42 passed in 3.4s" },
        { name: "typecheck & build", status: "passing", detail: "0 errors" },
        { name: "cargo nextest", status: "passing", detail: "All checks green" },
      ],
      comments: [],
    },
    104: {
      body: "Adds an OpenTelemetry exporter to remote worker nodes.\n\n- OTLP trace batching with configurable endpoint\n- Span attributes for workflow stages and checks\n- Worker telemetry tests",
      mergeable: true,
      mergeStateStatus: "clean",
      unresolvedThreadCount: 1,
      headSha: "d4e5f6a7b8c9d0e1",
      reviewers: [
        {
          actor: { login: "maya", displayName: "Maya Chen" },
          status: "pending",
        },
      ],
      checks: [
        { name: "vitest / workers", status: "passing", detail: "18/18 passed in 2.2s" },
        { name: "cargo nextest", status: "pending", detail: "Running workspace tests" },
      ],
      comments: [],
    },
  };

  mockPullRequestDiffs = {
    59: [
      {
        path: "src/components/ProjectSidebar.tsx",
        status: "modified",
        added: 32,
        removed: 18,
        diff: "@@ -1730,7 +1730,7 @@\n-        className=\"text-amber-500 bg-amber-500/20\"\n+        className=\"text-warning bg-warning/15\"",
      },
      {
        path: "src/index.css",
        status: "modified",
        added: 12,
        removed: 4,
        diff: "@@ -88,6 +88,10 @@\n+  --warning: 38 92% 55%;\n+  --warning-foreground: 222 47% 8%;",
      },
    ],
    104: [
      {
        path: "crates/helix-core/src/workers/otel.rs",
        status: "added",
        added: 184,
        removed: 0,
        diff: "@@ -0,0 +1,6 @@\n+pub struct OtelExporter {\n+    endpoint: String,\n+    batch_size: usize,\n+}",
      },
    ],
  };

  const issue142 = {
    provider: "github",
    key: "142",
    displayKey: "#142",
    title: "Flaky webhook retry test on slow CI runners",
    url: "https://github.com/toolsmith-dev/helix/issues/142",
    state: "open",
    stateCategory: "open",
    workItemType: "issue",
    author: { login: "maya", displayName: "Maya Chen" },
    assignees: [{ login: "helix-captain", displayName: "Helix Captain" }],
    labels: [
      { name: "bug", color: "ef4444" },
      { name: "tests", color: "6366f1" },
    ],
    commentCount: 4,
    createdAt: twoHoursAgoIso,
    updatedAt: nowIso,
    isAssignedToViewer: true,
    isAuthoredByViewer: false,
    linkedSessionCount: 1,
  };
  const issue77 = {
    provider: "github",
    key: "77",
    displayKey: "#77",
    title: "Worker node heartbeat stalls after network blip",
    url: "https://github.com/toolsmith-dev/helix/issues/77",
    state: "open",
    stateCategory: "in_progress",
    workItemType: "issue",
    author: { login: "devon", displayName: "Devon Park" },
    assignees: [{ login: "maya", displayName: "Maya Chen" }],
    labels: [{ name: "remote-workers", color: "0ea5e9" }],
    commentCount: 2,
    createdAt: threeDaysAgoIso,
    updatedAt: nowIso,
    isAssignedToViewer: false,
    isAuthoredByViewer: false,
    linkedSessionCount: 1,
  };
  const issue153 = {
    provider: "github",
    key: "153",
    displayKey: "#153",
    title: "Add live clip scenes to the promo video pipeline",
    url: "https://github.com/toolsmith-dev/helix/issues/153",
    state: "open",
    stateCategory: "open",
    workItemType: "issue",
    author: { login: "helix-captain", displayName: "Helix Captain" },
    assignees: [{ login: "helix-captain", displayName: "Helix Captain" }],
    labels: [
      { name: "promo", color: "8b5cf6" },
      { name: "media", color: "f59e0b" },
    ],
    commentCount: 1,
    createdAt: oneMinAgoIso,
    updatedAt: nowIso,
    isAssignedToViewer: true,
    isAuthoredByViewer: true,
    linkedSessionCount: 0,
  };

  mockIssueEntries = [
    {
      projectId: "proj-1",
      projectName: "helix-acp",
      repoPath: "toolsmith-dev/helix",
      issueScope: "repo",
      host: "github.com",
      issue: issue142,
      linkedSessionCount: 1,
    },
    {
      projectId: "proj-2",
      projectName: "cloud-workers",
      repoPath: "toolsmith-dev/helix",
      issueScope: "repo",
      host: "github.com",
      issue: issue77,
      linkedSessionCount: 1,
    },
    {
      projectId: "proj-1",
      projectName: "helix-acp",
      repoPath: "toolsmith-dev/helix",
      issueScope: "repo",
      host: "github.com",
      issue: issue153,
      linkedSessionCount: 0,
    },
  ];

  mockIssueDetails = {
    "proj-1:142": {
      body: "The webhook retry test times out on slow CI runners because the retry worker advances before the first attempt settles.\n\nRepro: run `pnpm exec vitest run src/webhooks/retryWorker.test.ts` under CPU throttling.\n\nExpected: retries stop at five attempts with jitter and no duplicate deliveries.",
      states: [
        { name: "Open", category: "open" },
        { name: "In Progress", category: "in_progress" },
        { name: "Closed", category: "closed" },
      ],
      comments: [
        {
          id: "issue142-c1",
          author: { login: "maya", displayName: "Maya Chen" },
          body: "Captured a trace showing two jobs in flight for one Stripe timeout.",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      linkedPullRequests: [
        {
          number: 59,
          title: "Dark mode contrast polish for sidebar badges",
          url: "https://github.com/toolsmith-dev/helix/pull/59",
          state: "open",
        },
      ],
      capabilities: liveOverviewIssueCapabilities(),
    },
    "proj-2:77": {
      body: "Heartbeat frames stop arriving after a short network interruption and the coordinator marks the node offline.",
      states: [
        { name: "Open", category: "open" },
        { name: "In Progress", category: "in_progress" },
        { name: "Closed", category: "closed" },
      ],
      comments: [],
      linkedPullRequests: [],
      capabilities: liveOverviewIssueCapabilities(),
    },
    "proj-1:153": {
      body: "Promo videos should showcase genuine recorded UI interactions for every requested view instead of static screenshots.",
      states: [
        { name: "Open", category: "open" },
        { name: "In Progress", category: "in_progress" },
        { name: "Closed", category: "closed" },
      ],
      comments: [],
      linkedPullRequests: [],
      capabilities: liveOverviewIssueCapabilities(),
    },
  };

  mockAutomations = [
    {
      id: "auto-nightly-qa",
      name: "Nightly QA Sweep",
      description: "Run the release QA workflow against main every night at 02:00 UTC.",
      projectId: "proj-1",
      workingDir: "C:\\dev\\helix-acp",
      executionMode: "prompt",
      agentConnectionId: "agent-claude",
      configOptionsJson: "{}",
      teamPresetId: null,
      promptTemplate: "Run the release QA workflow, summarize failures, and open follow-up tasks.",
      cronExpression: "0 2 * * *",
      timezone: "UTC",
      enabled: true,
      targetNodeId: null,
      useWorktree: false,
      permissionPolicy: "ask",
      notifyOnCompletion: true,
      notifyOnFailure: true,
      triggerType: "schedule",
      webhookTriggerId: null,
      webhookProvider: null,
      hasWebhookSecret: false,
      webhookSecretPreview: null,
      eventFilterJson: null,
      rateLimitPerMinute: null,
      lastRunAt: sixMinsAgoIso,
      nextRunAt: new Date(nowMs + 6 * 60 * 60 * 1000).toISOString(),
      lastStatus: "success",
      createdAt: fourteenDaysAgoIso,
      updatedAt: nowIso,
    },
    {
      id: "auto-pr-triage",
      name: "PR Review Triage",
      description: "Start a review workstream whenever a labeled pull request opens.",
      projectId: "proj-1",
      workingDir: "C:\\dev\\helix-acp",
      executionMode: "teamwork",
      agentConnectionId: "agent-claude",
      configOptionsJson: "{}",
      teamPresetId: "preset-fullstack",
      promptTemplate: "Review PR ${{ pr.number }} for regressions and missing tests.",
      cronExpression: "",
      timezone: "UTC",
      enabled: true,
      targetNodeId: null,
      useWorktree: true,
      permissionPolicy: "ask",
      notifyOnCompletion: true,
      notifyOnFailure: true,
      triggerType: "webhook",
      webhookTriggerId: "whk_pr_triage_8f2a",
      webhookProvider: "github",
      hasWebhookSecret: true,
      webhookSecretPreview: "whsec_8f2a",
      eventFilterJson: JSON.stringify({ events: ["pull_request"], actions: ["opened", "labeled"] }),
      rateLimitPerMinute: 30,
      lastRunAt: fourMinsAgoIso,
      nextRunAt: null,
      lastStatus: "running",
      createdAt: fourteenDaysAgoIso,
      updatedAt: nowIso,
    },
    {
      id: "auto-morning-digest",
      name: "Morning Digest",
      description: "Summarize overnight workstreams for the workspace Captain.",
      projectId: null,
      workingDir: "C:\\dev\\helix-acp",
      executionMode: "prompt",
      agentConnectionId: "agent-claude",
      configOptionsJson: "{}",
      teamPresetId: null,
      promptTemplate: "Summarize completed and blocked workstreams since yesterday.",
      cronExpression: "0 9 * * 1-5",
      timezone: "America/New_York",
      enabled: false,
      targetNodeId: null,
      useWorktree: false,
      permissionPolicy: "ask",
      notifyOnCompletion: true,
      notifyOnFailure: true,
      triggerType: "schedule",
      webhookTriggerId: null,
      webhookProvider: null,
      hasWebhookSecret: false,
      webhookSecretPreview: null,
      eventFilterJson: null,
      rateLimitPerMinute: null,
      lastRunAt: twoHoursAgoIso,
      nextRunAt: null,
      lastStatus: "success",
      createdAt: fourteenDaysAgoIso,
      updatedAt: nowIso,
    },
  ];

  mockAutomationRuns = {
    "auto-nightly-qa": [
      {
        id: "auto-run-nightly-1",
        automationId: "auto-nightly-qa",
        trigger: "schedule",
        status: "success",
        sessionId: "ws-1",
        resolvedPrompt: "Run the release QA workflow, summarize failures, and open follow-up tasks.",
        outputSummary: "QA sweep passed with 2 minor flaky tests rerun.",
        startedAt: sixMinsAgoIso,
        finishedAt: fiveMinsAgoIso,
        createdAt: sixMinsAgoIso,
      },
    ],
    "auto-pr-triage": [
      {
        id: "auto-run-pr-1",
        automationId: "auto-pr-triage",
        trigger: "webhook",
        status: "running",
        sessionId: "ws-2",
        resolvedPrompt: "Review PR #59 for regressions and missing tests.",
        outputSummary: null,
        startedAt: fourMinsAgoIso,
        finishedAt: null,
        createdAt: fourMinsAgoIso,
      },
    ],
    "auto-morning-digest": [],
  };

  mockChatMacros = [
    {
      id: "macro-review",
      trigger: "review",
      description: "Review the current diff",
      template: "Review the current diff for bugs, regressions, and missing tests. Report findings by severity.",
      created_at: fourteenDaysAgoIso,
      updated_at: nowIso,
    },
    {
      id: "macro-ship",
      trigger: "ship",
      description: "Prepare the branch for merge",
      template: "Run the focused checks, summarize the diff, and prepare a concise PR description with a test plan.",
      created_at: fourteenDaysAgoIso,
      updated_at: nowIso,
    },
    {
      id: "macro-standup",
      trigger: "standup",
      description: "Summarize workstream status",
      template: "Summarize completed, running, and blocked workstreams since yesterday with the next action for each.",
      created_at: fourteenDaysAgoIso,
      updated_at: nowIso,
    },
  ];

  mockAgentSkills = [
    {
      skillKey: "agents:release-notes",
      name: "release-notes",
      description: "Draft release notes from merged pull requests and commit history.",
      scope: "global",
      source: "agents",
      isWritable: true,
      enabled: true,
      shadowedBy: null,
      filePath: "C:\\Users\\qa\\.agents\\skills\\release-notes\\SKILL.md",
      baseDir: "C:\\Users\\qa\\.agents\\skills\\release-notes",
      license: null,
      compatibility: null,
      allowedTools: null,
      paths: [],
      metadata: {},
      disableModelInvocation: false,
      resources: { scripts: [], references: [], assets: [] },
      warnings: [],
      body: "# Release Notes\n\nGroup merged PRs by feature, fix, and maintenance.",
    },
    {
      skillKey: "agents:frontend-audit",
      name: "frontend-audit",
      description: "Audit React surfaces for contrast, focus states, overflow, and theme token compliance.",
      scope: "global",
      source: "agents",
      isWritable: true,
      enabled: true,
      shadowedBy: null,
      filePath: "C:\\Users\\qa\\.agents\\skills\\frontend-audit\\SKILL.md",
      baseDir: "C:\\Users\\qa\\.agents\\skills\\frontend-audit",
      license: null,
      compatibility: null,
      allowedTools: null,
      paths: [],
      metadata: {},
      disableModelInvocation: false,
      resources: { scripts: [], references: ["checklist.md"], assets: [] },
      warnings: [],
      body: "# Frontend Audit\n\nCheck dark, light, and custom themes before shipping.",
    },
    {
      skillKey: "agents:rust-tests",
      name: "rust-tests",
      description: "Add focused Rust integration tests under tests/integration without inline test modules.",
      scope: "global",
      source: "agents",
      isWritable: true,
      enabled: false,
      shadowedBy: null,
      filePath: "C:\\Users\\qa\\.agents\\skills\\rust-tests\\SKILL.md",
      baseDir: "C:\\Users\\qa\\.agents\\skills\\rust-tests",
      license: null,
      compatibility: null,
      allowedTools: null,
      paths: [],
      metadata: {},
      disableModelInvocation: false,
      resources: { scripts: [], references: [], assets: [] },
      warnings: [],
      body: "# Rust Tests\n\nRegister new test modules in tests/integration/main.rs.",
    },
  ];

  mockMemoryConfig = {
    provider: "local",
    retrievalMode: "auto_recall",
    autoRetain: true,
    autoRetainEveryNTurns: 3,
    maxRecallItems: 12,
    hindsightBaseUrl: "",
    hindsightApiKey: "",
    hindsightDefaultBank: "helix",
    hindsightScoping: "tagged",
    hindsightRecallBudget: "mid",
    hindsightRecallMaxTokens: 2000,
    hindsightTimeouts: {
      requestSecs: 10,
      recallSecs: 10,
      retainSecs: 10,
      reflectSecs: 20,
    },
  };

  mockMemories = [
    {
      id: "mem-overview-1",
      scope: "global",
      projectId: null,
      content: "Prefer SearchableConfigSelect over native select elements in all settings panels.",
      tags: ["ui", "conventions"],
      source: "manual",
      pinned: true,
      createdAt: fourteenDaysAgoIso,
      updatedAt: nowIso,
    },
    {
      id: "mem-overview-2",
      scope: "global",
      projectId: null,
      content: "Run focused Vitest files during iteration, then the full suite once before finishing.",
      tags: ["testing", "workflow"],
      source: "manual",
      pinned: false,
      createdAt: threeDaysAgoIso,
      updatedAt: nowIso,
    },
    {
      id: "mem-overview-3",
      scope: "global",
      projectId: null,
      content: "Promo videos render deterministically from storyboards through headless Chrome CDP and ffmpeg.",
      tags: ["promo", "media"],
      source: "manual",
      pinned: false,
      createdAt: twoHoursAgoIso,
      updatedAt: nowIso,
    },
  ];

  mockBrowserState = null;
  mockPtys = new Map();
  mockPtyCounter = 0;

  // Expose the seeded follow-up chat through the Workspace Captain workstreams
  // drawer so Simple mode can open it as an editable session drawer. The chat
  // session itself keeps parent_session_id null so its composer stays active.
  workstreamsByCaptain = {
    ...workstreamsByCaptain,
    "cap-ws-active": [
      {
        sessionId: "overview-chat",
        title: "Contrast polish follow-up",
        projectId: "proj-1",
        projectName: "helix-acp",
        projectAccentColor: "#6366f1",
        parentSessionId: "cap-ws-active",
        agentConnectionId: "agent-claude",
        worktreePath: "C:\\dev\\helix-acp\\.worktrees\\contrast",
        worktreeBranch: "fix/pr-59-review",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview:
          "Reviewed PR #59 and flagged the unread badge light theme contrast check.",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      ...(workstreamsByCaptain["cap-ws-active"] ?? []),
    ],
  };
}

function buildActionNeededItems() {
  const items = [];
  for (const g of mockWorkflowGates) {
    if (g.status !== "awaiting_gate") continue;
    const proj = projects.find((p) => p.id === g.projectId);
    const sess = sessions.find((s) => s.id === g.sessionId);
    items.push({
      id: g.id,
      kind: "workflow_approval_gate",
      projectId: g.projectId ?? proj?.id ?? null,
      projectName: proj?.name ?? null,
      projectAccentColor: proj?.accent_color ?? null,
      sessionId: g.sessionId ?? null,
      sessionTitle: sess?.title ?? "Workspace Captain",
      title: g.payload.title,
      subtitle: g.payload.summary || g.payload.stageName || "Waiting for your approval",
      createdAt: g.payload.createdAt,
      payload: g.payload,
    });
  }
  for (const n of notifications) {
    if (n.dismissedAt || n.urgency !== "action_needed") continue;
    const proj = projects.find((p) => p.id === n.projectId);
    const sess = sessions.find((s) => s.id === n.sessionId);
    items.push({
      id: `notif:${n.id}`,
      kind: "agent_notification",
      projectId: n.projectId,
      projectName: proj?.name ?? null,
      projectAccentColor: null,
      sessionId: n.sessionId,
      sessionTitle: sess?.title ?? "Workspace Captain",
      title: n.title,
      subtitle: n.body,
      createdAt: n.createdAt,
      payload: {
        notificationId: n.id,
        kind: n.kind,
        urgency: n.urgency,
        title: n.title,
        body: n.body,
        actionPayloadJson: n.actionPayloadJson,
        readAt: n.readAt,
      },
    });
  }
  for (const p of pendingPermissions) {
    const sess = sessions.find((s) => s.id === p.sessionId);
    const proj = projects.find((pr) => pr.id === sess?.project_id);
    items.push({
      id: `perm:${p.requestId}`,
      kind: "pending_permission",
      projectId: proj?.id ?? null,
      projectName: proj?.name ?? null,
      projectAccentColor: null,
      sessionId: p.sessionId,
      sessionTitle: sess?.title ?? "Workstream",
      title: p.title,
      subtitle: "Waiting for approval to execute cargo test --workspace",
      createdAt: p.createdAt,
      payload: {
        requestId: p.requestId,
        sessionId: p.sessionId,
        parentSessionId: sess?.parent_session_id ?? null,
        toolName: p.title,
        eventPayload: p,
      },
    });
  }
  return items;
}

function buildProjectActivityRollup() {
  const allWorkstreams = Object.values(workstreamsByCaptain).flat();
  return projects.map((proj) => {
    const projReady = allWorkstreams
      .filter((w) => w.projectId === proj.id && !w.dismissedAt && w.state === "ready")
      .map((w) => ({
        sessionId: w.sessionId,
        parentSessionId: "cap-ws-active",
        title: w.title,
        worktreeBranch: w.worktreeBranch,
        worktreePath: w.worktreePath,
        updatedAt: w.updatedAt,
      }));
    const projRunning = allWorkstreams.filter(
      (w) => w.projectId === proj.id && !w.dismissedAt && w.isRunning,
    );
    const projPerms = pendingPermissions.filter((p) => {
      const s = sessions.find((x) => x.id === p.sessionId);
      return s?.project_id === proj.id;
    });
    const projGates = mockWorkflowGates.filter(
      (g) => g.status === "awaiting_gate" && g.projectId === proj.id,
    );
    const projActionNotifs = notifications.filter(
      (n) => !n.dismissedAt && n.urgency === "action_needed" && n.projectId === proj.id,
    );
    const needsAttentionCount =
      projPerms.length + projGates.length + projActionNotifs.length;
    const healthState =
      needsAttentionCount > 0
        ? "needs_you"
        : projRunning.length > 0
          ? "busy"
          : "idle";
    return {
      projectId: proj.id,
      lifecycleStatus: proj.lifecycle_status,
      pinned: proj.pinned,
      groupName: null,
      sortOrder: proj.sort_order,
      accentColor: null,
      runningSessionsCount: projRunning.length,
      runningTasksCount: 0,
      queuedTasksCount: 0,
      needsReviewTasksCount: 0,
      pendingPermissionsCount: projPerms.length,
      workflowGatesCount: projGates.length,
      pendingQuestionsCount: 0,
      blockedTeamworkCount: 0,
      actionNotificationsCount: projActionNotifs.length,
      needsAttentionCount,
      readyWorkstreamsCount: projReady.length,
      readyWorkstreams: projReady,
      lastActivityAt: nowIso,
      autoStart: true,
      maxConcurrency: 2,
      healthState,
      activeSessions: projRunning.map((w) => ({
        sessionId: w.sessionId,
        title: w.title,
        startedAtMs: Date.now() - 45000,
      })),
      runningTasks: [],
      needsReviewTasks: [],
      pendingPermissions: projPerms.map((p) => ({
        requestId: p.requestId,
        sessionId: p.sessionId,
        toolName: p.title,
        eventPayload: p,
      })),
    };
  });
}

const wsClients = new Set();
function broadcastWsEvent(event, payload) {
  const frameText = JSON.stringify({ event, payload });
  const dataBuf = Buffer.from(frameText, "utf8");
  let header;
  if (dataBuf.length < 126) {
    header = Buffer.from([0x81, dataBuf.length]);
  } else if (dataBuf.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(dataBuf.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(dataBuf.length), 2);
  }
  const frame = Buffer.concat([header, dataBuf]);
  for (const socket of wsClients) {
    if (!socket.destroyed) {
      try {
        socket.write(frame);
      } catch {
        wsClients.delete(socket);
      }
    } else {
      wsClients.delete(socket);
    }
  }
}

// Mirrors `helix_core::recovery::resolve_interrupted_session_selection`:
// requires either a non-empty `sessionIds` array or explicit `all: true`.
function resolveInterruptedSelection(args) {
  const rawIds = args?.sessionIds;
  const hasIds = rawIds !== undefined && rawIds !== null;
  const all = args?.all === true;
  if (hasIds) {
    if (all) {
      throw new Error("Provide either sessionIds or all: true, not both");
    }
    if (!Array.isArray(rawIds)) {
      throw new Error("sessionIds must be an array of session IDs");
    }
    const normalized = rawIds.map((s) => String(s).trim()).filter(Boolean);
    if (normalized.length === 0) {
      throw new Error("sessionIds must contain at least one non-empty session ID");
    }
    return new Set(normalized);
  }
  if (all) {
    return null;
  }
  throw new Error("Provide a non-empty sessionIds array or all: true");
}

function handleRpc(cmd, args) {
  switch (cmd) {
    case "get_ui_preferences":
      return {
        settings: uiSettings,
        hasSavedSettings: true,
        appearance: {
          mode: "dark",
          darkPreset: "helix-dark",
          lightPreset: "helix-light",
          accent: "default",
          customAccentHex: null,
          fontFamily: "system",
          codeFontFamily: "system",
          fontSize: "medium",
          density: "comfortable",
        },
        hasSavedAppearance: false,
        customThemes: [],
        hasSavedCustomThemes: false,
        pinnedSessionIds: [],
        hasSavedPinnedSessions: false,
      };
    case "get_ui_settings":
      return uiSettings;
    case "update_ui_settings":
    case "save_ui_settings":
    case "save_ui_preferences":
    case "set_ui_preferences":
      uiSettings = { ...uiSettings, ...(args?.settings ?? args?.preferences ?? args ?? {}) };
      return uiSettings;
    case "update_ui_appearance":
      return args?.appearance ?? null;
    case "get_custom_themes":
      return [];
    case "save_custom_themes":
      return Array.isArray(args?.themes) ? args.themes : [];
    case "export_custom_themes":
      return [];
    case "export_single_custom_theme":
      return { savedPath: "C:\\Users\\qa\\Downloads\\helix-custom-themes.json" };
    case "generate_custom_theme": {
      if (!IS_LIVE_OVERVIEW) return null;
      const input = args?.input ?? {};
      const polarity = input?.preferredPolarity === "light" ? "light" : "dark";
      const darkTokens = {
        background: "225 48% 6%",
        foreground: "210 40% 97%",
        card: "226 42% 10%",
        "card-foreground": "210 40% 97%",
        popover: "226 40% 11%",
        "popover-foreground": "210 40% 97%",
        primary: "265 85% 68%",
        "primary-foreground": "0 0% 100%",
        secondary: "225 32% 17%",
        "secondary-foreground": "210 40% 96%",
        muted: "225 30% 15%",
        "muted-foreground": "215 22% 72%",
        accent: "190 88% 56%",
        "accent-foreground": "225 48% 8%",
        destructive: "0 72% 58%",
        "destructive-foreground": "0 0% 100%",
        border: "225 28% 24%",
        input: "225 28% 27%",
        ring: "265 85% 68%",
        "code-bg": "226 50% 7%",
        "code-border": "225 28% 22%",
      };
      const lightTokens = {
        background: "250 40% 98%",
        foreground: "228 30% 12%",
        card: "0 0% 100%",
        "card-foreground": "228 30% 12%",
        popover: "0 0% 100%",
        "popover-foreground": "228 30% 12%",
        primary: "265 75% 54%",
        "primary-foreground": "0 0% 100%",
        secondary: "250 28% 93%",
        "secondary-foreground": "228 30% 16%",
        muted: "250 25% 94%",
        "muted-foreground": "228 16% 40%",
        accent: "190 80% 42%",
        "accent-foreground": "0 0% 100%",
        destructive: "0 72% 46%",
        "destructive-foreground": "0 0% 100%",
        border: "250 22% 84%",
        input: "250 22% 80%",
        ring: "265 75% 54%",
        "code-bg": "250 28% 96%",
        "code-border": "250 22% 84%",
      };
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve({
            name: "Aurora Glass",
            polarity,
            tokens: polarity === "light" ? lightTokens : darkTokens,
            glass: {
              enabled: true,
              surfaceOpacity: 0.82,
              popoverOpacity: 0.9,
              blurPx: 18,
              borderOpacity: 0.35,
              ambientGlow: 0.4,
            },
            warnings: [],
            agentId: input?.agentConnectionId ?? "agent-claude",
          });
        }, 900);
      });
    }
    case "list_projects":
      return projects;
    case "get_project":
      return projects.find((p) => p.id === args?.id) ?? projects[0];
    case "create_project": {
      const p = {
        id: `proj-${Date.now()}`,
        name: args?.name || "new-project",
        description: args?.description || "",
        instructions: "",
        working_dir: args?.workingDir || "C:\\dev\\new-project",
        default_agent_connection_id: args?.defaultAgentConnectionId ?? "agent-claude",
        default_config_options: "{}",
        permission_policy: "ask",
        lifecycle_status: "active",
        pinned: false,
        sort_order: projects.length,
        created_at: nowIso,
        updated_at: nowIso,
      };
      projects.push(p);
      return p;
    }
    case "list_agent_connections":
      return agents;
    case "create_agent_connection": {
      const next = {
        id: `agent-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        name: args?.name || "Agent",
        transport: args?.transport || "stdio",
        config: args?.config || "{}",
        is_default: agents.length === 0,
        default_config_options: args?.defaultConfigOptions || "{}",
        agent_kind: args?.agentKind || null,
        created_at: nowIso,
      };
      agents.push(next);
      return next;
    }
    case "detect_installed_agents":
      return detectedAgents;
    case "check_agent_runtime_prereqs": {
      const asSystem =
        process.env.QA_RUNNING_AS_SYSTEM === "1" ||
        process.env.QA_RUNNING_AS_SYSTEM === "true";
      return {
        os: "windows",
        nodeInstalled: true,
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        nodeVersion: "v22.14.0",
        npxInstalled: true,
        npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
        packageManager: "winget",
        canAutoInstallNode: true,
        installCommand: "winget install OpenJS.NodeJS.LTS",
        osUser: asSystem ? "NT AUTHORITY\\SYSTEM" : "DEVBOX\\justin",
        userProfile: asSystem
          ? "C:\\Windows\\System32\\config\\systemprofile"
          : "C:\\Users\\justin",
        runningAsSystem: asSystem,
      };
    }
    case "bulk_create_agent_connections": {
      const created = [];
      for (const a of args?.agents ?? []) {
        const next = {
          id: `agent-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          name: a.name,
          transport: a.transport || "stdio",
          config: a.config || "{}",
          is_default: Boolean(a.isDefault),
          default_config_options: "{}",
          agent_kind: a.presetId || null,
          created_at: nowIso,
        };
        agents.push(next);
        created.push(next);
      }
      return created;
    }
    case "set_default_agent_connection": {
      agents = agents.map((a) => ({ ...a, is_default: a.id === args?.id }));
      return agents.find((a) => a.id === args?.id) ?? agents[0];
    }
    case "update_agent_connection": {
      agents = agents.map((a) =>
        a.id === args?.id
          ? {
              ...a,
              name: args?.name ?? a.name,
              transport: args?.transport ?? a.transport,
              config: args?.config ?? a.config,
              default_config_options:
                args?.defaultConfigOptions ?? a.default_config_options,
              agent_kind: args?.agentKind ?? a.agent_kind ?? null,
            }
          : a,
      );
      return agents.find((a) => a.id === args?.id) ?? agents[0];
    }
    case "list_worker_agent_connections":
      return [
        {
          id: "worker-agent-omp",
          name: "OMP (Worker)",
          kind: "omp",
          isDefault: true,
        },
        {
          id: "worker-agent-claude",
          name: "Claude Code (Worker)",
          kind: "claude-code",
          isDefault: false,
        },
      ];
    case "probe_agent_config_options":
    case "probe_worker_agent_config_options":
      return buildSeededAgentConfigOptions();
    case "list_sessions_for_project":
      return sessions.filter((s) => s.project_id === args?.projectId);
    case "list_standalone_sessions":
      return sessions.filter((s) => s.project_id === null);
    case "get_session":
      return sessions.find((s) => s.id === args?.id) ?? null;
    case "update_session_title": {
      const session = sessions.find((s) => s.id === args?.id);
      if (!session) return null;
      session.title = args?.title ?? session.title;
      session.updated_at = new Date().toISOString();
      const updated = { ...session };
      broadcastWsEvent("session-updated", updated);
      return updated;
    }
    case "create_session": {
      const s = {
        id: `sess-${Date.now()}`,
        project_id: args?.projectId ?? null,
        title: args?.title || "Workspace Captain",
        agent_connection_id: args?.agentConnectionId ?? "agent-claude",
        acp_session_id: null,
        session_kind: args?.sessionKind ?? "standard",
        parent_session_id: args?.parentSessionId ?? null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      sessions.unshift(s);
      messagesBySession[s.id] = [];
      return s;
    }
    case "delete_session": {
      const targetId = args?.id;
      sessions = sessions.filter((s) => s.id !== targetId);
      delete messagesBySession[targetId];
      return true;
    }
    case "list_messages":
    case "list_messages_for_session":
      return messagesBySession[args?.sessionId] ?? [];
    case "create_message": {
      const sid = args?.sessionId;
      const msg = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        session_id: sid,
        role: args?.role ?? "user",
        content: args?.content ?? "",
        created_at: new Date().toISOString(),
      };
      if (sid) {
        messagesBySession[sid] = messagesBySession[sid] ?? [];
        messagesBySession[sid].push(msg);
      }
      return msg;
    }
    case "connect_acp_session":
      if (IS_LIVE_CONTEXT_SWITCH) {
        return buildLiveContextSwitchConfigOptions("claude-sonnet-4-5");
      }
      return buildSeededAgentConfigOptions();
    case "set_session_config_option": {
      if (!IS_LIVE_CONTEXT_SWITCH) return null;
      return buildLiveContextSwitchConfigOptions(args?.value || "claude-sonnet-4-5");
    }
    case "update_session_agent": {
      if (!IS_LIVE_CONTEXT_SWITCH) return null;
      const session = sessions.find((s) => s.id === args?.sessionId);
      if (!session) return null;
      if (args?.agentConnectionId) session.agent_connection_id = args.agentConnectionId;
      session.updated_at = new Date().toISOString();
      return { ...session };
    }
    case "generate_session_handoff_summary":
      if (!IS_LIVE_CONTEXT_SWITCH) return null;
      return "Handoff brief: duplicate webhook deliveries traced to retryWorker.ts. Keep exponential backoff capped at five attempts, add 0 to 250 ms jitter, persist delivery keys in webhook_deliveries, and finish the timeout retry test.";
    case "switch_session_context": {
      if (!IS_LIVE_CONTEXT_SWITCH) return null;
      const session = sessions.find((s) => s.id === args?.sessionId);
      if (!session) throw new Error(`Unknown session: ${args?.sessionId}`);
      const mode = String(args?.mode || "recent");
      const beforeMessages = messagesBySession[session.id] ?? [];
      const configOptions = buildLiveContextSwitchConfigOptions();
      const modelOpt = configOptions[0];
      const fromModelName =
        modelOpt.options.find((o) => o.value === modelOpt.currentValue)?.name ||
        modelOpt.currentValue;
      const targetValue = args?.targetModelValue || modelOpt.currentValue;
      const toModelName =
        modelOpt.options.find((o) => o.value === targetValue)?.name ||
        targetValue;
      if (args?.targetAgentConnectionId) {
        session.agent_connection_id = args.targetAgentConnectionId;
      }
      session.pending_context_mode = mode;
      session.updated_at = new Date().toISOString();
      const estimatedTokens = Math.max(
        1,
        Math.round(
          beforeMessages.reduce(
            (sum, msg) => sum + String(msg.content || "").length,
            0,
          ) / 4,
        ),
      );
      const handoffId = `handoff-${Date.now()}`;
      const handoffMessage = {
        id: handoffId,
        session_id: session.id,
        role: "handoff",
        content: JSON.stringify({
          handoffId,
          fromAgentName: "Claude Code",
          toAgentName: "Claude Code",
          fromModel: fromModelName,
          toModel: toModelName,
          mode,
          messageCount: beforeMessages.filter((m) => m.role !== "handoff").length,
          estimatedTokens,
          ...(mode === "compacted"
            ? {
                summary:
                  args?.summaryOverride ||
                  "Compacted handoff brief covering the webhook retry plan and remaining tests.",
              }
            : {}),
        }),
        created_at: new Date().toISOString(),
      };
      messagesBySession[session.id] = [...beforeMessages, handoffMessage];
      return {
        session: { ...session },
        configOptions: buildLiveContextSwitchConfigOptions(targetValue),
        handoffMessage,
        usedNativeCompact: false,
      };
    }
    case "list_action_needed_items":
      return buildActionNeededItems();
    case "get_project_activity_rollup":
      return buildProjectActivityRollup();
    case "get_host_resource_snapshot": {
      const queuedList = (workstreamsByCaptain["cap-ws-active"] ?? []).filter(
        (w) => w.isQueued,
      );
      if (IS_CAPTAIN_WORKFLOW) {
        return {
          cpuUsagePercent: 38.0,
          cpuCores: 16,
          ramUsedBytes: 19.8 * 1024 ** 3,
          ramAvailableBytes: 12.2 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          ramUsedGb: 19.8,
          ramAvailableGb: 12.2,
          ramTotalGb: 32.0,
          ramUsedPercent: 61.9,
          activeLocalWorkstreams: 3,
          queuedLocalWorkstreams: queuedList.length,
          maxConcurrentLocalWorkstreams:
            uiSettings.maxConcurrentLocalWorkstreams ?? 3,
          resourceGuardMaxRamPercent: uiSettings.resourceGuardMaxRamPercent ?? 85,
          resourceGuardMaxCpuPercent: uiSettings.resourceGuardMaxCpuPercent ?? 90,
          ramPressure: false,
          cpuPressure: false,
          sampledAt: new Date().toISOString(),
        };
      }
      return {
        cpuUsagePercent: 42.5,
        cpuCores: 16,
        ramUsedBytes: 28 * 1024 ** 3,
        ramAvailableBytes: 4 * 1024 ** 3,
        ramTotalBytes: 32 * 1024 ** 3,
        ramUsedGb: 28.0,
        ramAvailableGb: 4.0,
        ramTotalGb: 32.0,
        ramUsedPercent: 87.5,
        activeLocalWorkstreams: 1,
        queuedLocalWorkstreams: queuedList.length,
        maxConcurrentLocalWorkstreams:
          uiSettings.maxConcurrentLocalWorkstreams ?? 3,
        resourceGuardMaxRamPercent: uiSettings.resourceGuardMaxRamPercent ?? 85,
        resourceGuardMaxCpuPercent: uiSettings.resourceGuardMaxCpuPercent ?? 90,
        ramPressure: true,
        cpuPressure: false,
        sampledAt: new Date().toISOString(),
      };
    }
    case "list_queued_workstreams":
      return (workstreamsByCaptain["cap-ws-active"] ?? [])
        .filter((w) => w.isQueued)
        .map((w, idx) => ({
          id: w.queueItemId ?? `queue-${w.sessionId}`,
          sessionId: w.sessionId,
          title: w.title,
          projectId: w.projectId,
          projectName: w.projectName,
          parentSessionId: "cap-ws-active",
          kind: "session",
          status: "queued",
          reason: w.queueReason ?? "ram_pressure",
          reasonDetail: w.queueReasonDetail ?? "Waiting for resources",
          position: idx + 1,
          enqueuedAt: w.queuedAt ?? nowIso,
        }));
    case "force_start_queued_workstream": {
      const target = (workstreamsByCaptain["cap-ws-active"] ?? []).find(
        (w) => w.sessionId === args?.sessionId || w.queueItemId === args?.id,
      );
      if (target) {
        target.isQueued = false;
        target.isRunning = true;
      }
      return {
        queueItemId: target?.queueItemId ?? "queue-ws-7",
        sessionId: target?.sessionId ?? args?.sessionId ?? "ws-7",
        action: "force_started",
        ok: true,
      };
    }
    case "cancel_queued_workstream": {
      const target = (workstreamsByCaptain["cap-ws-active"] ?? []).find(
        (w) => w.sessionId === args?.sessionId || w.queueItemId === args?.id,
      );
      if (target) {
        target.isQueued = false;
        target.isRunning = false;
      }
      return {
        queueItemId: target?.queueItemId ?? "queue-ws-7",
        sessionId: target?.sessionId ?? args?.sessionId ?? "ws-7",
        action: "cancelled",
        ok: true,
      };
    }
    case "get_global_task_queue_state":
      return { globalPaused: false };
    case "list_all_queued_tasks":
      return [
        {
          id: "qa-task-queued-1",
          projectId: "proj-1",
          projectName: "helix-acp",
          projectLifecycleStatus: "active",
          projectAccentColor: "#6366f1",
          title: "Benchmark WebSocket reconnect jitter",
          description: "",
          prompt: "Add jittered backoff benchmarks for WebSocket reconnection",
          status: "queued",
          priority: 0,
          position: 0,
          executionMode: "prompt",
          configOptionsJson: "{}",
          useWorktree: true,
          worktreeBranch: "perf/ws-backoff",
          sessionId: null,
          attemptCount: 0,
          maxRetries: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ];
    case "session_supports_images":
      return true;
    case "get_session_git_branch":
      if (IS_CAPTAIN_WORKFLOW) {
        const cwBranches = {
          "ws-cache": "feat/api-cache-pr-412",
          "ws-oauth": "feat/oauth-pkce-refresh",
          "ws-stripe": "fix/stripe-webhook-idempotency",
          "ws-ratelimit": "feat/rate-limit-middleware",
          "ws-otel": "feat/otel-exporter",
          "cap-ws-active": "feat/api-cache-pr-412",
        };
        return cwBranches[args?.sessionId] ?? "main";
      }
      return args?.sessionId === "ws-1"
        ? "fix/pr-59-review"
        : args?.sessionId === "ws-2"
          ? "feat/contrast-polish"
          : "main";
    case "get_session_git_diff_view": {
      if (IS_CAPTAIN_WORKFLOW) {
        const cwBranches = {
          "ws-cache": "feat/api-cache-pr-412",
          "ws-oauth": "feat/oauth-pkce-refresh",
          "ws-stripe": "fix/stripe-webhook-idempotency",
          "ws-ratelimit": "feat/rate-limit-middleware",
          "cap-ws-active": "feat/api-cache-pr-412",
        };
        const branch = cwBranches[args?.sessionId] ?? "feat/api-cache-pr-412";
        const files = mockPullRequestDiffs[412] ?? [];
        const resolvedScope = args?.scope === "workingTree" ? "workingTree" : "branch";
        return {
          scope: resolvedScope,
          branch,
          baseBranch: "main",
          mergeBase: "a4f8c21d9e0b3f7123456789abcdef0123456789",
          hasWorktree: true,
          isGit: true,
          fileMeta: {
            "src/cache/responseCache.ts": { committed: true, uncommitted: false },
            "src/middleware/cacheHeaders.ts": { committed: true, uncommitted: false },
            "src/cache/responseCache.test.ts": { committed: true, uncommitted: false },
            "docs/api-caching.md": { committed: true, uncommitted: false },
          },
          files,
        };
      }
      const branchBySession = {
        "ws-1": "fix/pr-59-review",
        "ws-2": "feat/contrast-polish",
      };
      const branch = branchBySession[args?.sessionId] ?? "main";
      const isBranchSession = Boolean(branchBySession[args?.sessionId]);
      const branchFiles = [
        {
          path: "src/components/DiffReviewPanel.tsx",
          status: "modified",
          added: 4,
          removed: 1,
          diff: "@@ -512,3 +512,6 @@\n export const DiffReviewPanel = () => {\n-  const title = \"Files Changed\";\n+  const title = \"Changes\";\n+  const branchScope = \"branch\";\n+  const longSummaryDescription = \"This intentionally long line verifies unified horizontal scrolling without nested per-row scrollbars and clean wrapping when Word wrap is enabled\";\n   return <div>{title}</div>;\n }",
        },
        {
          path: "src/components/SessionView.tsx",
          status: "modified",
          added: 2,
          removed: 1,
          diff: "@@ -4044,2 +4044,3 @@\n-  setReviewChanges(event.payload.changes);\n+  setReviewChanges(event.payload.changes);\n+  void refreshSessionDiffRef.current(session.id);",
        },
        {
          path: "src/utils/branchDiff.ts",
          status: "added",
          added: 4,
          removed: 0,
          diff: "@@ -0,0 +1,4 @@\n+export function resolveBaseBranch() {\n+  return \"main\";\n+}\n+",
        },
        {
          path: "docs/diff-viewer.md",
          status: "deleted",
          added: 0,
          removed: 3,
          diff: "@@ -1,3 +1,0 @@\n-# Diff viewer\n-\n-Outdated notes.",
        },
        {
          path: "src/utils/new diff helper.ts",
          status: "renamed",
          added: 0,
          removed: 0,
          diff: "",
        },
        {
          path: "data/large-snapshot.json",
          status: "modified",
          added: 0,
          removed: 0,
          diff: "",
          diffOmittedReason: "File too large",
        },
      ];
      const workingTreeFiles = [
        {
          path: "src/components/SessionView.tsx",
          status: "modified",
          added: 1,
          removed: 0,
          diff: "@@ -4800,2 +4800,3 @@\n   if (!showSidePanel || sidePanelTab !== \"changes\") {\n     return;\n   }\n+  void refreshSessionDiffRef.current(session.id);",
        },
      ];
      const resolvedScope =
        isBranchSession && args?.scope !== "workingTree"
          ? "branch"
          : "workingTree";
      return {
        scope: resolvedScope,
        branch,
        baseBranch: isBranchSession ? "main" : null,
        mergeBase: isBranchSession
          ? "9f3c2a1b7d4e5f608192a3b4c5d6e7f8091a2b3c"
          : null,
        hasWorktree: isBranchSession,
        isGit: true,
        fileMeta:
          resolvedScope === "branch"
            ? {
                "src/components/DiffReviewPanel.tsx": {
                  committed: true,
                  uncommitted: false,
                },
                "src/components/SessionView.tsx": {
                  committed: true,
                  uncommitted: true,
                },
                "src/utils/branchDiff.ts": {
                  committed: false,
                  uncommitted: true,
                },
                "docs/diff-viewer.md": {
                  committed: true,
                  uncommitted: false,
                },
                "src/utils/new diff helper.ts": {
                  oldPath: "src/utils/old diff helper.ts",
                  committed: true,
                  uncommitted: false,
                },
              }
            : {
                "src/components/SessionView.tsx": {
                  committed: false,
                  uncommitted: true,
                },
              },
        files:
          resolvedScope === "branch" ? branchFiles : workingTreeFiles,
      };
    }
    case "get_session_git_file_diff": {
      const filePath = String(args?.filePath ?? "");
      if (filePath === "data/large-snapshot.json") {
        return {
          path: "data/large-snapshot.json",
          status: "modified",
          added: 3,
          removed: 1,
          diff: "@@ -1,3 +1,5 @@\n {\n-  \"version\": 1,\n+  \"version\": 2,\n+  \"loadedOnDemand\": true,\n+  \"entries\": 4096,\n   \"status\": \"ok\"\n }",
        };
      }
      return null;
    }
    case "browser_get_state":
      if (IS_LIVE_OVERVIEW) {
        return mockBrowserState ?? { open: false, visible: false, url: null };
      }
      return { open: false, visible: false, url: null };
    case "browser_open": {
      if (!IS_LIVE_OVERVIEW) return null;
      mockBrowserState = buildLiveOverviewBrowserState(args?.url);
      return mockBrowserState;
    }
    case "browser_back":
    case "browser_forward":
    case "browser_reload":
    case "browser_screenshot":
    case "browser_scroll":
    case "browser_send_key":
      if (!IS_LIVE_OVERVIEW) return null;
      return mockBrowserState ?? buildLiveOverviewBrowserState("https://docs.helix.dev/");
    case "browser_click_at": {
      if (!IS_LIVE_OVERVIEW) return null;
      const xRatio = Math.min(1, Math.max(0, Number(args?.xRatio) || 0.5));
      const yRatio = Math.min(1, Math.max(0, Number(args?.yRatio) || 0.5));
      const base =
        mockBrowserState ?? buildLiveOverviewBrowserState("https://docs.helix.dev/");
      mockBrowserState = {
        ...base,
        isOpen: true,
        open: true,
        cursor: {
          x: Math.round(xRatio * 960),
          y: Math.round(yRatio * 600),
          viewportWidth: 960,
          viewportHeight: 600,
          label: "Clicking",
        },
      };
      return mockBrowserState;
    }
    case "browser_close": {
      if (!IS_LIVE_OVERVIEW) return null;
      mockBrowserState = {
        sessionId: "ws-1",
        url: "",
        title: "",
        screenshotBase64: null,
        elements: [],
        logs: [],
        cursor: null,
        isOpen: false,
        open: false,
        headless: true,
        visible: false,
      };
      return mockBrowserState;
    }
    case "browser_manual_login":
      return IS_LIVE_OVERVIEW
        ? "Manual sign in is skipped in the QA mock server."
        : null;
    case "check_session_agent_auth":
      if (IS_CAPTAIN_WORKFLOW || IS_LIVE_CONTEXT_SWITCH) return false;
      return { authenticated: true, needsAuth: false };
    case "list_captain_workstreams":
      return workstreamsByCaptain[args?.sessionId] ?? [];
    case "list_captain_plans":
      return sessions.filter(
        (s) =>
          s.parent_session_id === args?.sessionId &&
          String(s.session_kind || "").toLowerCase() === "planning",
      );
    case "list_captain_wakeups":
      return (wakeupsByCaptain[args?.sessionId] ?? []).filter(
        (w) => w.status === "pending",
      );
    case "cancel_captain_wakeup": {
      const targetId = args?.wakeupId ?? args?.id;
      const targetSessionId = args?.sessionId;
      let cancelled = null;
      for (const [sid, list] of Object.entries(wakeupsByCaptain)) {
        if (targetSessionId && sid !== targetSessionId) continue;
        const idx = list.findIndex((w) => w.id === targetId);
        if (idx !== -1) {
          const [removed] = list.splice(idx, 1);
          cancelled = {
            ...removed,
            status: "cancelled",
            updatedAt: new Date().toISOString(),
          };
          broadcastWsEvent("captain-wakeups-updated", {
            sessionId: sid,
            timestamp: new Date().toISOString(),
          });
          break;
        }
      }
      return cancelled;
    }
    case "list_interrupted_sessions":
      return interruptedSessionsList;
    case "resume_interrupted_sessions": {
      const targetIds = resolveInterruptedSelection(args);
      const items = [];
      let resumedCount = 0;
      const remaining = [];
      for (const item of interruptedSessionsList) {
        if (!targetIds || targetIds.has(item.sessionId)) {
          resumedCount += 1;
          items.push({ sessionId: item.sessionId, status: "resumed", detail: null });
        } else {
          remaining.push(item);
        }
      }
      interruptedSessionsList = remaining;
      broadcastWsEvent("interrupted-sessions-updated", {
        reason: "resumed",
        timestamp: new Date().toISOString(),
      });
      return { resumedCount, queuedCount: 0, skippedCount: 0, items };
    }
    case "dismiss_interrupted_sessions": {
      const targetIds = resolveInterruptedSelection(args);
      const before = interruptedSessionsList.length;
      interruptedSessionsList = targetIds
        ? interruptedSessionsList.filter((item) => !targetIds.has(item.sessionId))
        : [];
      const dismissed = before - interruptedSessionsList.length;
      broadcastWsEvent("interrupted-sessions-updated", {
        reason: "dismissed",
        timestamp: new Date().toISOString(),
      });
      return dismissed;
    }
    case "list_all_workstreams": {
      const includeDismissed = args?.includeDismissed ?? true;
      const projectId = args?.projectId ?? null;
      return Object.values(workstreamsByCaptain)
        .flat()
        .filter((w) => {
          if (projectId && w.projectId !== projectId) return false;
          if (!includeDismissed && w.dismissedAt) return false;
          return true;
        });
    }
    case "dismiss_captain_workstream": {
      const sid = args?.sessionId;
      const ts = new Date().toISOString();
      for (const list of Object.values(workstreamsByCaptain)) {
        const w = list.find((item) => item.sessionId === sid);
        if (w) w.dismissedAt = ts;
      }
      const sess = sessions.find((s) => s.id === sid) ?? null;
      if (sess) sess.workstream_dismissed_at = ts;
      broadcastWsEvent("project:activity_updated", {});
      return sess;
    }
    case "restore_captain_workstream": {
      const sid = args?.sessionId;
      for (const list of Object.values(workstreamsByCaptain)) {
        const w = list.find((item) => item.sessionId === sid);
        if (w) w.dismissedAt = null;
      }
      const sess = sessions.find((s) => s.id === sid) ?? null;
      if (sess) sess.workstream_dismissed_at = null;
      broadcastWsEvent("project:activity_updated", {});
      return sess;
    }
    case "clear_completed_captain_workstreams": {
      const capId = args?.sessionId ?? args?.captainSessionId;
      const ts = new Date().toISOString();
      const cleared = [];
      for (const w of workstreamsByCaptain[capId] ?? []) {
        if (!w.dismissedAt && (w.state === "ready" || w.state === "merged")) {
          w.dismissedAt = ts;
          cleared.push(w.sessionId);
          const sess = sessions.find((s) => s.id === w.sessionId);
          if (sess) sess.workstream_dismissed_at = ts;
        }
      }
      broadcastWsEvent("project:activity_updated", {});
      return cleared;
    }
    case "set_captain_workstream_status": {
      const sid = args?.sessionId;
      const status = args?.status ?? null;
      for (const list of Object.values(workstreamsByCaptain)) {
        const w = list.find((item) => item.sessionId === sid);
        if (w) {
          w.workstreamStatus = status;
          if (status) w.state = status;
        }
      }
      const sess = sessions.find((s) => s.id === sid) ?? null;
      if (sess) sess.workstream_status = status;
      broadcastWsEvent("project:activity_updated", {});
      return sess;
    }
    case "forget_memory":
      if (IS_LIVE_OVERVIEW) {
        const id = args?.id ?? null;
        mockMemories = mockMemories.filter((item) => item.id !== id);
        return null;
      }
      return null;
    case "get_memory_config":
      return mockMemoryConfig;
    case "update_memory_config":
      if (IS_LIVE_OVERVIEW) {
        mockMemoryConfig = {
          ...(mockMemoryConfig ?? {}),
          ...(args?.config ?? {}),
        };
      }
      return mockMemoryConfig;
    case "get_memory_context":
      if (!IS_LIVE_OVERVIEW) return null;
      return {
        provider: "local",
        providerName: "Local SQLite",
        enabled: true,
        scope: args?.scope?.scope ?? "global",
        projectId: args?.scope?.projectId ?? null,
        bankId: null,
        tags: [],
        tagsMatch: null,
        scoping: "tagged",
        retrievalMode: mockMemoryConfig?.retrievalMode ?? "auto_recall",
        capabilities: {
          supportsReflect: true,
          supportsGraph: false,
          supportsList: true,
          supportsForget: true,
          supportsClear: false,
          supportsPin: true,
        },
      };
    case "list_memories": {
      if (!IS_LIVE_OVERVIEW) return [];
      const query = String(args?.query ?? "").trim().toLowerCase();
      const scope = args?.scope?.scope ?? "global";
      return mockMemories.filter((item) => {
        if (scope === "global" && item.scope !== "global") return false;
        if (
          scope === "project" &&
          item.scope === "project" &&
          item.projectId !== args?.scope?.projectId
        ) {
          return false;
        }
        if (!query) return true;
        return (
          item.content.toLowerCase().includes(query) ||
          item.tags.some((tag) => tag.toLowerCase().includes(query))
        );
      });
    }
    case "retain_memory": {
      if (!IS_LIVE_OVERVIEW) return null;
      const now = new Date().toISOString();
      const item = {
        id: `mem-${Date.now()}`,
        scope: args?.scope?.scope ?? "global",
        projectId: args?.scope?.projectId ?? null,
        content: String(args?.content ?? ""),
        tags: Array.isArray(args?.tags) ? args.tags : [],
        source: args?.source ?? "manual",
        pinned: Boolean(args?.pinned),
        createdAt: now,
        updatedAt: now,
      };
      mockMemories.unshift(item);
      return item;
    }
    case "set_memory_pinned": {
      if (!IS_LIVE_OVERVIEW) return null;
      const item = mockMemories.find((entry) => entry.id === args?.id);
      if (!item) return null;
      item.pinned = Boolean(args?.pinned);
      item.updatedAt = new Date().toISOString();
      return item;
    }
    case "reflect_memories": {
      if (!IS_LIVE_OVERVIEW) return null;
      const query = String(args?.query ?? "").trim();
      return {
        text: query
          ? `Helix remembers that ${query.replace(/[?.!]+$/, "")} is guided by stored conventions: focused tests during iteration, deterministic promo renders, and SearchableConfigSelect for dropdowns.`
          : "No query provided.",
        basedOn: mockMemories.slice(0, 2).map((item) => item.content),
      };
    }
    case "clear_memories":
      return 0;
    case "test_memory_connection":
      return IS_LIVE_OVERVIEW
        ? {
            ok: true,
            provider: "local",
            message: "Local memory store is ready.",
          }
        : null;
    case "get_agent_memory_status":
      return IS_LIVE_OVERVIEW
        ? {
            agentId: args?.agentId ?? "agent-claude",
            agentKind: "claude-code",
            configuredOwner: "auto",
            effectiveOwner: "helix",
            nativeMemoryDetected: false,
            nativeMemoryReason: null,
            helixMemoryActive: true,
          }
        : null;
    case "rollover_captain_session": {
      const fromSess = sessions.find((s) => s.id === args?.fromSessionId);
      const newId = `cap-rollover-${Date.now()}`;
      const newSession = {
        id: newId,
        project_id: fromSess?.project_id ?? null,
        title: args?.newTitle || "Workspace Captain 2",
        agent_connection_id: fromSess?.agent_connection_id ?? "agent-claude",
        acp_session_id: null,
        session_kind: "captain",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      sessions.unshift(newSession);
      workstreamsByCaptain[newId] = (
        workstreamsByCaptain[args?.fromSessionId] ?? []
      ).filter((w) => w.isRunning || w.hasPendingPermission || w.hasPendingQuestion);
      return {
        session: newSession,
        reparentedWorkstreamIds: workstreamsByCaptain[newId].map((w) => w.sessionId),
        savedMemories: [
          {
            sessionId: newId,
            memoryId: "mem-qa-1",
            content: "Prefer slide-overs in Simple Mode instead of tabs",
            scope: { scope: "global" },
            source: "auto-flush",
            createdAt: new Date().toISOString(),
          },
          {
            sessionId: newId,
            memoryId: "mem-qa-2",
            content: "Always use SearchableConfigSelect instead of native select",
            scope: { scope: "global" },
            source: "auto-flush",
            createdAt: new Date().toISOString(),
          },
        ],
      };
    }
    case "get_captain_live_state":
      if (IS_CAPTAIN_WORKFLOW) {
        return {
          sessionId: args?.sessionId,
          state: "idle",
          summary: "5 active workstreams",
          activeChildCount: args?.sessionId === "cap-ws-active" ? 5 : 0,
          activeTurnKind: null,
          consecutiveWakeups: 0,
          loopGuardPaused: false,
          recentTraces: [
            {
              sessionId: args?.sessionId ?? "cap-ws-active",
              turnId: "turn-cw-1",
              turnKind: "wakeup",
              traceType: "wakeup",
              summary: "PR #412 checks exited 0 (0 tokens spent polling)",
              payload: { workstreamId: "ws-cache", status: "ready", prNumber: 412 },
              timestamp: nowIso,
            },
          ],
          updatedAt: nowIso,
        };
      }
      return {
        sessionId: args?.sessionId,
        state: "idle",
        summary: "3 active workstreams",
        activeChildCount: args?.sessionId === "cap-ws-active" ? 3 : 0,
        activeTurnKind: null,
        consecutiveWakeups: 0,
        loopGuardPaused: false,
        recentTraces: [
          {
            sessionId: args?.sessionId ?? "cap-ws-active",
            turnId: "turn-live-1",
            turnKind: "wakeup",
            traceType: "wakeup",
            summary: "Workstream ws-1 reached ready state (PR #59)",
            payload: { workstreamId: "ws-1", status: "ready", prNumber: 59 },
            timestamp: nowIso,
          },
        ],
        updatedAt: nowIso,
      };
    case "list_captain_internal_messages": {
      const sid = args?.sessionId ?? "cap-ws-active";
      const limit = Math.max(1, Math.min(500, Number(args?.limit ?? 100)));
      const total = 140;
      const allInternal = Array.from({ length: total }, (_, idx) => {
        const i = idx + 1;
        const createdAt = new Date(
          Date.now() - (total - i) * 15_000,
        ).toISOString();
        const isTool = i % 3 !== 0;
        const isThought = i % 3 === 0 && i % 6 !== 0;
        const isHeavy = i === total || i === total - 10;
        if (isTool) {
          const toolName =
            i % 2 === 0 ? "app_list_sessions" : "app_inspect_workstream";
          const content = JSON.stringify({
            name: toolName,
            status: "completed",
            iteration: i,
            output: isHeavy
              ? "Heavy tool output preview… " + "x".repeat(240)
              : `Checked ${i} items cleanly.`,
          });
          return {
            id: `cap-int-${i}`,
            sessionId: sid,
            role: "tool",
            content,
            attachments: "[]",
            visibility: "internal",
            metadataJson: null,
            createdAt,
            summary: `${toolName} (completed)`,
            contentTruncated: isHeavy,
            contentBytes: isHeavy ? 48_120 : content.length,
          };
        }
        if (isThought) {
          return {
            id: `cap-int-${i}`,
            sessionId: sid,
            role: "thought",
            content: `Reviewing workstream progress checkpoint #${i} and verifying PR status before reporting to user.`,
            attachments: "[]",
            visibility: "internal",
            metadataJson: null,
            createdAt,
            summary: `Reviewing workstream progress checkpoint #${i}`,
            contentTruncated: false,
            contentBytes: 96,
          };
        }
        return {
          id: `cap-int-${i}`,
          sessionId: sid,
          role: "system",
          content: `[Captain Wakeup #${i}] Child session reported milestone update.`,
          attachments: "[]",
          visibility: "internal",
          metadataJson: null,
          createdAt,
          summary: `[Captain Wakeup #${i}] Child session reported milestone update.`,
          contentTruncated: false,
          contentBytes: 70,
        };
      });
      let endIdx = allInternal.length;
      if (args?.beforeId) {
        const idx = allInternal.findIndex((m) => m.id === args.beforeId);
        if (idx >= 0) endIdx = idx;
      }
      const startIdx = Math.max(0, endIdx - limit);
      const items = allInternal.slice(startIdx, endIdx);
      const hasMore = startIdx > 0;
      return {
        items,
        hasMore,
        totalCount: total,
        nextBeforeCreatedAt: hasMore && items[0] ? items[0].createdAt : null,
        nextBeforeId: hasMore && items[0] ? items[0].id : null,
      };
    }
    case "get_captain_internal_message": {
      const sid = args?.sessionId ?? "cap-ws-active";
      const mid = args?.messageId ?? "cap-int-140";
      return {
        id: mid,
        session_id: sid,
        role: "tool",
        content: JSON.stringify(
          {
            name: "app_inspect_workstream",
            status: "completed",
            messageId: mid,
            fullPayloadLoadedLazily: true,
            files: ["src/components/captain/CaptainInternalLogPanel.tsx"],
            metrics: { entriesRendered: 50, totalPersisted: 140 },
          },
          null,
          2,
        ),
        attachments: "[]",
        visibility: "internal",
        metadata_json: null,
        created_at: nowIso,
      };
    }
    case "get_session_live_state":
      if (IS_CAPTAIN_WORKFLOW) {
        const isRunning =
          args?.sessionId === "ws-oauth" || args?.sessionId === "ws-ratelimit";
        return {
          sessionId: args?.sessionId,
          isRunning,
          startedAtMs: isRunning ? Date.now() - 45000 : 0,
          streamingText: "",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          compactions: [],
          pendingPermissions: pendingPermissions.filter(
            (p) => p.sessionId === args?.sessionId,
          ),
          consoleEntries: [],
          acpLogs: [],
        };
      }
      return {
        sessionId: args?.sessionId,
        isRunning: args?.sessionId === "ws-2",
        startedAtMs: args?.sessionId === "ws-2" ? Date.now() - 45000 : 0,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        compactions: [],
        pendingPermissions: pendingPermissions.filter(
          (p) => p.sessionId === args?.sessionId,
        ),
        consoleEntries: [],
        acpLogs: [],
      };
    case "get_usage_report":
      return buildMockUsageReport(args?.timeframe);
    case "get_provider_quotas":
      return buildMockProviderQuotaReport(args?.provider);
    case "get_session_stats":
      return args?.sessionId === "cap-ws-active"
        ? {
            sessionId: "cap-ws-active",
            turnCount: 20,
            stepCount: 123,
            totalTokens: 6600000,
            inputTokens: 4800000,
            outputTokens: 1800000,
            cacheReadTokens: 4800000,
            cacheHitRate: 1.0,
            estimatedCostUsd: 0.42,
          }
        : {
            sessionId: args?.sessionId,
            turnCount: 0,
            stepCount: 0,
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheHitRate: 0,
            estimatedCostUsd: 0,
          };
    case "list_active_sessions":
      if (IS_CAPTAIN_WORKFLOW) {
        return {
          promptSessionIds: ["ws-oauth", "ws-ratelimit"],
          teamworkSessionIds: ["ws-oauth"],
          taskSessionIds: [],
          pendingPermissionSessionIds: ["ws-ratelimit"],
        };
      }
      return {
        promptSessionIds: ["ws-2"],
        teamworkSessionIds: [],
        taskSessionIds: [],
        pendingPermissionSessionIds: ["ws-3"],
      };
    case "read_swarm_members":
      return [];
    case "list_pending_permissions":
      return pendingPermissions;
    case "list_pending_questions":
      return [];
    case "list_inbox_items":
      return buildActionNeededItems();
    case "get_inbox_summary": {
      const actionNeeded = buildActionNeededItems();
      const unreadNotificationsCount = notifications.filter(
        (n) => !n.dismissedAt && !n.readAt,
      ).length;
      return {
        actionNeededCount: actionNeeded.length,
        unreadNotificationsCount,
        totalBadgeCount: actionNeeded.length + unreadNotificationsCount,
        snoozedSessionsCount: 0,
        actionNeeded,
        snoozedSessions: [],
      };
    }
    case "list_notifications": {
      const filter = args?.filter ?? {};
      return notifications.filter((n) => {
        if (!filter.includeDismissed && n.dismissedAt) return false;
        if (filter.unreadOnly && n.readAt) return false;
        if (filter.sessionId && n.sessionId !== filter.sessionId) return false;
        if (filter.projectId && n.projectId !== filter.projectId) return false;
        return true;
      });
    }
    case "dismiss_notification": {
      const id = args?.id ?? args?.notificationId;
      const n = notifications.find((x) => x.id === id);
      if (n) {
        const now = new Date().toISOString();
        n.dismissedAt = n.dismissedAt ?? now;
        n.readAt = n.readAt ?? now;
      }
      if (n) broadcastWsEvent("notification:updated", n);
      broadcastWsEvent("inbox:updated", { reason: "notification_dismissed" });
      broadcastWsEvent("project:activity_updated", {});
      return n ?? null;
    }
    case "mark_notification_read": {
      const id = args?.id ?? args?.notificationId;
      const n = notifications.find((x) => x.id === id);
      if (n) n.readAt = new Date().toISOString();
      broadcastWsEvent("inbox:updated", {});
      return n ?? null;
    }
    case "reply_to_notification": {
      const id = args?.id ?? args?.notificationId;
      const reply = args?.reply ?? args?.content ?? "";
      const n = notifications.find((x) => x.id === id);
      if (n) {
        n.dismissedAt = new Date().toISOString();
        n.readAt = n.readAt ?? new Date().toISOString();
        if (n.sessionId && reply) {
          messagesBySession[n.sessionId] = messagesBySession[n.sessionId] ?? [];
          messagesBySession[n.sessionId].push({
            id: `msg-${Date.now()}`,
            session_id: n.sessionId,
            role: "user",
            content: reply,
            created_at: new Date().toISOString(),
          });
        }
      }
      broadcastWsEvent("inbox:updated", {});
      broadcastWsEvent("project:activity_updated", {});
      return n ?? null;
    }
    case "list_remote_directory":
      return {
        path: args?.path || "C:\\dev",
        parent: "C:\\",
        entries: [
          { name: "helix-acp", path: "C:\\dev\\helix-acp", isDir: true },
          { name: "cloud-workers", path: "C:\\dev\\cloud-workers", isDir: true },
          { name: "docs-site", path: "C:\\dev\\docs-site", isDir: true },
        ],
      };
    case "list_skills_for_project":
      return [];
    case "list_agent_skills":
      return IS_LIVE_OVERVIEW ? mockAgentSkills : [];
    case "get_agent_skill":
      return IS_LIVE_OVERVIEW
        ? mockAgentSkills.find((skill) => skill.skillKey === args?.skillKey) ?? null
        : null;
    case "save_agent_skill": {
      if (!IS_LIVE_OVERVIEW) return null;
      const input = args?.input ?? {};
      const name = String(input.name ?? "").trim() || "untitled-skill";
      const key = `${input.scope === "project" ? `project:${input.projectId ?? "proj-1"}` : "agents"}:${name}`;
      const existing = mockAgentSkills.find((skill) => skill.skillKey === key);
      const now = new Date().toISOString();
      const skill = {
        skillKey: key,
        name,
        description: String(input.description ?? ""),
        scope: input.scope === "project" ? "project" : "global",
        source: "agents",
        isWritable: true,
        enabled: existing?.enabled ?? true,
        shadowedBy: null,
        filePath:
          input.scope === "project"
            ? `C:\\dev\\helix-acp\\.agents\\skills\\${name}\\SKILL.md`
            : `C:\\Users\\qa\\.agents\\skills\\${name}\\SKILL.md`,
        baseDir:
          input.scope === "project"
            ? `C:\\dev\\helix-acp\\.agents\\skills\\${name}`
            : `C:\\Users\\qa\\.agents\\skills\\${name}`,
        license: input.license ?? null,
        compatibility: input.compatibility ?? null,
        allowedTools: input.allowedTools ?? null,
        paths: Array.isArray(input.paths) ? input.paths : [],
        metadata: input.metadata ?? {},
        disableModelInvocation: Boolean(input.disableModelInvocation),
        resources: { scripts: [], references: [], assets: [] },
        warnings: [],
        body: String(input.body ?? ""),
      };
      if (existing) {
        Object.assign(existing, skill);
        return existing;
      }
      mockAgentSkills.push(skill);
      return skill;
    }
    case "delete_agent_skill": {
      if (!IS_LIVE_OVERVIEW) return null;
      const name = String(args?.name ?? "");
      mockAgentSkills = mockAgentSkills.filter((skill) => skill.name !== name);
      return null;
    }
    case "set_agent_skill_enabled": {
      if (!IS_LIVE_OVERVIEW) return null;
      const skill = mockAgentSkills.find(
        (entry) => entry.skillKey === args?.skillKey,
      );
      if (skill) skill.enabled = Boolean(args?.enabled);
      return null;
    }
    case "set_agent_skills_catalog_injection_enabled":
      return null;
    case "list_mcp_servers":
    case "list_secrets":
    case "list_permission_rules":
    case "list_tasks":
    case "list_project_tasks":
      return [];
    case "list_worker_nodes":
      return [
        {
          id: "node-server-linux",
          name: "Server Linux",
          kind: "helix_worker",
          url: "http://10.0.1.42:7080",
          hasToken: true,
          environmentId: "env-linux-build",
          maxPermissionMode: "full_auto",
          os: "linux",
          arch: "x86_64",
          version: "0.1.142",
          labels: ["linux", "rust", "ui-qa"],
          defaultAgentConnectionId: "worker-agent-omp",
          configJson: "{}",
          enabled: true,
          propagateSkills: true,
          lastSeenAt: nowIso,
          createdAt: fourteenDaysAgoIso,
          updatedAt: nowIso,
        },
      ];
    case "get_worker_nodes_telemetry":
      return [
        {
          nodeId: "node-server-linux",
          online: true,
          telemetry: {
            cpuUsagePercent: 18,
            ramUsedPercent: 41,
            activeWorkstreams: 1,
            queuedWorkstreams: 0,
            maxConcurrentWorkstreams: 4,
          },
          activeWorkstreams: 1,
          queuedWorkstreams: 0,
          error: null,
        },
      ];
    case "list_teamwork_runs_for_session": {
      const createdRuns = mockWorkflowRuns.filter(
        (r) => r.session_id === args?.sessionId,
      );
      if (args?.sessionId === "cap-ws-active") {
        return [...createdRuns, seededLiveWorkflowSnapshot.run];
      }
      if (args?.sessionId === "ws-4") {
        return [...createdRuns, seededCompletedAutoDagSnapshot.run];
      }
      if (IS_CAPTAIN_WORKFLOW && args?.sessionId === "ws-oauth") {
        return [
          ...createdRuns,
          {
            id: "tw-run-oauth",
            session_id: "ws-oauth",
            preset_id: "preset-fullstack",
            goal_prompt: "Implement OAuth PKCE token refresh with rotation and reuse detection",
            status: "running",
            config_json: "{}",
            started_at: twoHoursAgoIso,
            created_at: twoHoursAgoIso,
            updated_at: nowIso,
          },
        ];
      }
      if (args?.sessionId === "ws-2") {
        return [
          ...createdRuns,
          {
            id: "tw-run-qa-1",
            session_id: "ws-2",
            preset_id: "fullstack-team",
            goal_prompt: "Fix dark mode contrast tokens across headers and badges",
            status: "running",
            config_json: "{}",
            started_at: twoHoursAgoIso,
            created_at: twoHoursAgoIso,
            updated_at: nowIso,
          },
        ];
      }
      return createdRuns;
    }
    case "get_teamwork_run_snapshot": {
      if (args?.runId === "tw-wf-run-368") {
        return seededLiveWorkflowSnapshot;
      }
      if (args?.runId === "tw-run-completed-qa") {
        return seededCompletedAutoDagSnapshot;
      }
      const dynamicRun = mockWorkflowRuns.find((r) => r.id === args?.runId);
      if (dynamicRun) {
        return {
          run: dynamicRun,
          tasks: [],
          notes: mockWorkflowRunNotes.get(dynamicRun.id) ?? [],
        };
      }
      if (IS_CAPTAIN_WORKFLOW && args?.runId === "tw-run-oauth") {
        return {
          run: {
            id: "tw-run-oauth",
            session_id: "ws-oauth",
            preset_id: "preset-fullstack",
            goal_prompt: "Implement OAuth PKCE token refresh with rotation and reuse detection",
            status: "running",
            config_json: "{}",
            started_at: twoHoursAgoIso,
            created_at: twoHoursAgoIso,
            updated_at: nowIso,
          },
          tasks: [
            {
              id: "tw-oauth-t1",
              run_id: "tw-run-oauth",
              task_key: "T1",
              title: "PKCE verifier & refresh schema",
              description: "Add refresh_tokens table with family_id and reuse detection.",
              acceptance_criteria: "Migration applies cleanly with unique token hash index.",
              assigned_role: "planner",
              status: "completed",
              depends_on_json: "[]",
              use_worktree: true,
              worktree_branch: "feat/oauth-pkce-refresh",
              worktree_merged: true,
              retry_count: 0,
              max_retries: 2,
              position: 0,
              started_at: twoHoursAgoIso,
              completed_at: nowIso,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
            {
              id: "tw-oauth-t2",
              run_id: "tw-run-oauth",
              task_key: "T2",
              title: "Token rotation service",
              description: "Implement atomic refresh rotation and family revocation on reuse.",
              acceptance_criteria: "Reused refresh token revokes entire session family.",
              assigned_role: "implementer",
              status: "completed",
              depends_on_json: "[\"T1\"]",
              use_worktree: true,
              worktree_branch: "feat/oauth-pkce-refresh",
              worktree_merged: true,
              retry_count: 0,
              max_retries: 2,
              position: 1,
              started_at: twoHoursAgoIso,
              completed_at: nowIso,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
            {
              id: "tw-oauth-t3",
              run_id: "tw-run-oauth",
              task_key: "T3",
              title: "Security integration tests",
              description: "Verify PKCE S256 challenge and replay attack rejection.",
              acceptance_criteria: "All auth integration tests pass.",
              assigned_role: "tester",
              status: "in_progress",
              depends_on_json: "[\"T2\"]",
              use_worktree: true,
              worktree_branch: "feat/oauth-pkce-refresh",
              worktree_merged: false,
              retry_count: 0,
              max_retries: 2,
              position: 2,
              started_at: nowIso,
              completed_at: null,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
            {
              id: "tw-oauth-t4",
              run_id: "tw-run-oauth",
              task_key: "T4",
              title: "Security & edge-case review",
              description: "Audit timing attacks, clock skew, and error codes.",
              acceptance_criteria: "Zero high-severity review findings.",
              assigned_role: "reviewer",
              status: "pending",
              depends_on_json: "[\"T3\"]",
              use_worktree: false,
              worktree_branch: null,
              worktree_merged: false,
              retry_count: 0,
              max_retries: 2,
              position: 3,
              started_at: null,
              completed_at: null,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
          ],
          notes: [],
        };
      }
      if (args?.runId === "tw-run-qa-1") {
        return {
          run: {
            id: "tw-run-qa-1",
            session_id: "ws-2",
            preset_id: "fullstack-team",
            goal_prompt: "Fix dark mode contrast tokens across headers and badges",
            status: "running",
            config_json: "{}",
            started_at: twoHoursAgoIso,
            created_at: twoHoursAgoIso,
            updated_at: nowIso,
          },
          tasks: [
            {
              id: "tw-task-1",
              run_id: "tw-run-qa-1",
              task_key: "T1",
              title: "Audit theme contrast tokens",
              description: "Verify WCAG AA contrast in Dark and Light themes.",
              acceptance_criteria: "All header badges meet WCAG AA contrast ratios.",
              assigned_role: "frontend_auditor",
              status: "completed",
              depends_on_json: "[]",
              use_worktree: true,
              worktree_branch: "feat/contrast-polish",
              worktree_merged: false,
              retry_count: 0,
              max_retries: 1,
              position: 0,
              started_at: twoHoursAgoIso,
              completed_at: nowIso,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
            {
              id: "tw-task-2",
              run_id: "tw-run-qa-1",
              task_key: "T2",
              title: "Update header badge contrast",
              description: "Apply accessible emerald tokens in Light and Dark themes.",
              acceptance_criteria: "Header branch badge renders cleanly in Dark and Light themes.",
              assigned_role: "frontend_engineer",
              status: "in_progress",
              depends_on_json: "[\"T1\"]",
              use_worktree: true,
              worktree_branch: "feat/contrast-polish",
              worktree_merged: false,
              retry_count: 0,
              max_retries: 1,
              position: 1,
              started_at: twoHoursAgoIso,
              completed_at: null,
              created_at: twoHoursAgoIso,
              updated_at: nowIso,
            },
          ],
          notes: [],
        };
      }
      return null;
    }
    case "list_worktree_storage_summary":
      return buildMockWorktreeStorageSummary();
    case "cleanup_merged_worktrees": {
      const targetProjectId = args?.projectId || null;
      const targetPaths = Array.isArray(args?.paths) ? new Set(args.paths) : null;
      const force = Boolean(args?.force);
      let removedCount = 0;
      let reclaimedBytes = 0;
      let skippedDirtyCount = 0;
      const remaining = [];
      for (const wt of mockWorktreeItems) {
        const matchesProject = !targetProjectId || wt.projectId === targetProjectId;
        const matchesPath = !targetPaths || targetPaths.has(wt.path);
        if (matchesProject && matchesPath) {
          if (wt.canClean || force) {
            removedCount += 1;
            reclaimedBytes += wt.sizeBytes;
            mockHostFreeDiskBytes += wt.sizeBytes;
            continue;
          }
          if (wt.isDirty || wt.hasUnpushedCommits) {
            skippedDirtyCount += 1;
          }
        }
        remaining.push(wt);
      }
      mockWorktreeItems = remaining;
      return {
        removedCount,
        reclaimedBytes,
        skippedDirtyCount,
        errors: [],
      };
    }
    case "get_pending_messages":
      if (IS_CAPTAIN_WORKFLOW) {
        return { items: [], paused: false, priorityId: null };
      }
      return [];
    case "list_teamwork_runs":
    case "list_session_worktrees":
    case "get_session_git_diff":
    case "list_git_branches":
      if (IS_CAPTAIN_WORKFLOW) {
        return {
          items: mockPullRequests,
          hasMore: false,
          nextCursor: null,
          totalCount: mockPullRequests.length,
          capabilities: {
            create: true,
            comment: true,
            review: true,
            merge: true,
            diff: true,
            checks: true,
            draft: true,
          },
        };
      }
      return [];
    case "list_pull_requests":
      if (IS_CAPTAIN_WORKFLOW || IS_LIVE_OVERVIEW) {
        return {
          items: mockPullRequests,
          hasMore: false,
          nextCursor: null,
          totalCount: mockPullRequests.length,
          capabilities: {
            create: true,
            comment: true,
            review: true,
            merge: true,
            diff: true,
            checks: true,
            draft: true,
          },
        };
      }
      return [];
    case "list_all_pull_requests":
      if (IS_LIVE_OVERVIEW) {
        return buildLiveOverviewPullRequestPage();
      }
      if (IS_CAPTAIN_WORKFLOW) {
        return {
          items: mockPullRequests.map((pr) => ({
            projectId: "proj-1",
            projectName: "helix-api",
            repoPath: "toolsmith-dev/helix",
            host: "github.com",
            pr,
            linkedSessionCount: 1,
          })),
          errors: [],
          configuredProjectCount: 1,
          linkedProjects: [
            {
              projectId: "proj-1",
              projectName: "helix-api",
              provider: "github",
              host: "github.com",
            },
          ],
          unlinkedProjects: [],
        };
      }
      return { items: [], errors: [], configuredProjectCount: 0 };
    case "get_pull_request":
      if (IS_LIVE_OVERVIEW) {
        const pr =
          mockPullRequests.find((p) => p.number === Number(args?.number)) ??
          mockPullRequests[0];
        if (!pr) return null;
        const detail = mockPullRequestDetails[pr.number] ?? {};
        return {
          summary: pr,
          body: detail.body ?? "",
          mergeable: detail.mergeable ?? pr.mergeable ?? true,
          mergeStateStatus: detail.mergeStateStatus ?? pr.mergeStateStatus ?? "clean",
          unresolvedThreadCount: detail.unresolvedThreadCount ?? 0,
          headSha: detail.headSha ?? "b412e8f9a1c3d5e7",
          reviewers: detail.reviewers ?? [],
          checks: detail.checks ?? [],
          comments: detail.comments ?? [],
          capabilities: {
            create: true,
            comment: true,
            review: true,
            merge: true,
            diff: true,
            checks: true,
            draft: true,
          },
        };
      }
      if (IS_CAPTAIN_WORKFLOW) {
        const pr =
          mockPullRequests.find((p) => p.number === Number(args?.number)) ??
          mockPullRequests[0];
        if (!pr) return null;
        return {
          summary: pr,
          body: "Adds weak `ETag` generation and `stale-while-revalidate=300` response caching across read endpoints.\n\n- 48/48 unit & integration tests passing\n- Cache hit-rate +64%, p95 latency -118ms\n- Ready to squash & merge into `main`",
          mergeable: true,
          mergeStateStatus: "clean",
          unresolvedThreadCount: 0,
          headSha: "b412e8f9a1c3d5e7",
          reviewers: [
            {
              actor: { login: "security-reviewer", displayName: "Security Reviewer" },
              status: "approved",
            },
          ],
          checks: [
            { name: "vitest / cache-suite", status: "passing", detail: "48/48 passed in 4.2s" },
            { name: "typecheck & build", status: "passing", detail: "0 errors" },
            { name: "cargo nextest", status: "passing", detail: "All checks green" },
          ],
          comments: [],
          capabilities: {
            create: true,
            comment: true,
            review: true,
            merge: true,
            diff: true,
            checks: true,
            draft: true,
          },
        };
      }
      return null;
    case "get_pull_request_diff":
      if (IS_LIVE_OVERVIEW) {
        return mockPullRequestDiffs[Number(args?.number)] ?? [];
      }
      if (IS_CAPTAIN_WORKFLOW) {
        return mockPullRequestDiffs[Number(args?.number) || 412] ?? [];
      }
      return [];
    case "merge_pull_request": {
      if (IS_CAPTAIN_WORKFLOW) {
        const prNum = Number(args?.number) || 412;
        const pr = mockPullRequests.find((p) => p.number === prNum) ?? mockPullRequests[0];
        if (pr) {
          pr.state = "merged";
          pr.mergedAt = new Date().toISOString();
          pr.mergeable = false;
          pr.mergeStateStatus = "clean";
        }
        return {
          merged: true,
          sha: "e91a4c2d8f0b1a3e",
          message: `Pull Request #${prNum} successfully merged`,
        };
      }
      return null;
    }
    case "send_prompt": {
      if (IS_LIVE_CONTEXT_SWITCH) {
        return new Promise((resolve) => {
          setTimeout(() => {
            const sessionId = args?.sessionId;
            const session = sessions.find((s) => s.id === sessionId);
            const pendingMode = session?.pending_context_mode ?? null;
            const hasCarriedContext = Boolean(pendingMode && pendingMode !== "fresh");
            const reply = {
              id: `assistant-${Date.now()}`,
              session_id: sessionId,
              role: "assistant",
              content: hasCarriedContext
                ? "Picking up the recent context from Claude Sonnet 4.5. I kept the delivery key guard, the five attempt cap, and the jitter notes from the handoff. Next I will finish the timeout retry test in `retryWorker.test.ts` and run the webhook test suite."
                : "Got it. I will continue from here.",
              created_at: new Date().toISOString(),
            };
            if (session) {
              session.pending_context_mode = null;
              session.updated_at = new Date().toISOString();
            }
            if (sessionId) {
              messagesBySession[sessionId] = [
                ...(messagesBySession[sessionId] ?? []),
                reply,
              ];
            }
            resolve({ ok: true });
          }, 1400);
        });
      }
      if (IS_LIVE_OVERVIEW) {
        return new Promise((resolve) => {
          setTimeout(() => {
            const sessionId = args?.sessionId;
            const promptText = String(args?.content ?? "");
            const lower = promptText.toLowerCase();
            const replyContent =
              lower.includes("light mode") ||
              lower.includes("contrast") ||
              lower.includes("regression")
                ? "Added a light mode regression test for the unread badge. The contrast assertions cover both dark and light presets and pass in 2.1s."
                : "Done. I updated the workspace, ran the focused checks, and left the branch ready for review.";
            const reply = {
              id: `assistant-${Date.now()}`,
              session_id: sessionId,
              role: "assistant",
              content: replyContent,
              created_at: new Date().toISOString(),
            };
            if (sessionId) {
              messagesBySession[sessionId] = [
                ...(messagesBySession[sessionId] ?? []),
                reply,
              ];
            }
            resolve({ ok: true });
          }, 1100);
        });
      }
      if (IS_CAPTAIN_WORKFLOW) {
        return { ok: true };
      }
      return null;
    }
    case "snooze_session": {
      if (IS_CAPTAIN_WORKFLOW) {
        broadcastWsEvent("session:snooze_updated", {
          sessionId: args?.sessionId,
          snoozedUntil: args?.snoozedUntil,
        });
        broadcastWsEvent("inbox:updated", { reason: "session_snoozed" });
        return { ok: true };
      }
      return null;
    }
    case "list_issues": {
      if (IS_LIVE_OVERVIEW) {
        const projectId = args?.projectId;
        const items = mockIssueEntries
          .filter((entry) => !projectId || entry.projectId === projectId)
          .map((entry) => entry.issue);
        return {
          items,
          hasMore: false,
          nextCursor: null,
          totalCount: items.length,
          capabilities: liveOverviewIssueCapabilities(),
        };
      }
      return [];
    }
    case "list_all_issues":
      if (IS_LIVE_OVERVIEW) return buildLiveOverviewIssuePage();
      return [];
    case "get_issue": {
      if (!IS_LIVE_OVERVIEW) return null;
      const key = String(args?.key ?? "");
      const entry =
        mockIssueEntries.find(
          (item) =>
            item.issue.key === key &&
            (!args?.projectId || item.projectId === args.projectId),
        ) ?? mockIssueEntries[0];
      if (!entry) return null;
      const detail =
        mockIssueDetails[`${entry.projectId}:${entry.issue.key}`] ?? {};
      return {
        summary: entry.issue,
        body: detail.body ?? "",
        states: detail.states ?? [
          { name: "Open", category: "open" },
          { name: "Closed", category: "closed" },
        ],
        comments: detail.comments ?? [],
        linkedPullRequests: detail.linkedPullRequests ?? [],
        capabilities: detail.capabilities ?? liveOverviewIssueCapabilities(),
      };
    }
    case "list_scheduled_tasks":
    case "list_custom_themes":
    case "list_provider_quotas":
      return [];
    case "list_automations": {
      if (!IS_LIVE_OVERVIEW) return [];
      const projectId = args?.projectId ?? null;
      return mockAutomations.filter(
        (auto) => !projectId || !auto.projectId || auto.projectId === projectId,
      );
    }
    case "get_automation":
      return IS_LIVE_OVERVIEW
        ? mockAutomations.find((auto) => auto.id === args?.id) ?? null
        : null;
    case "create_automation": {
      if (!IS_LIVE_OVERVIEW) return null;
      const input = args?.input ?? {};
      const now = new Date().toISOString();
      const created = {
        id: `auto-${Date.now()}`,
        name: input.name || "New automation",
        description: input.description || "",
        projectId: input.projectId ?? null,
        workingDir: input.workingDir ?? null,
        executionMode: input.executionMode || "prompt",
        agentConnectionId: input.agentConnectionId ?? "agent-claude",
        configOptionsJson: input.configOptionsJson || "{}",
        teamPresetId: input.teamPresetId ?? null,
        promptTemplate: input.promptTemplate || "",
        cronExpression: input.cronExpression || "",
        timezone: input.timezone || "UTC",
        enabled: input.enabled !== false,
        targetNodeId: input.targetNodeId ?? null,
        useWorktree: Boolean(input.useWorktree),
        permissionPolicy: input.permissionPolicy || "ask",
        notifyOnCompletion: input.notifyOnCompletion !== false,
        notifyOnFailure: input.notifyOnFailure !== false,
        triggerType: input.triggerType || "schedule",
        webhookTriggerId: null,
        webhookProvider: input.webhookProvider ?? null,
        hasWebhookSecret: Boolean(input.webhookSecret),
        webhookSecretPreview: input.webhookSecret ? "configured" : null,
        eventFilterJson: input.eventFilterJson ?? null,
        rateLimitPerMinute: input.rateLimitPerMinute ?? null,
        lastRunAt: null,
        nextRunAt: now,
        lastStatus: null,
        createdAt: now,
        updatedAt: now,
      };
      mockAutomations.unshift(created);
      return created;
    }
    case "update_automation": {
      if (!IS_LIVE_OVERVIEW) return null;
      const auto = mockAutomations.find((item) => item.id === args?.id);
      if (!auto) return null;
      Object.assign(auto, args?.input ?? {}, {
        updatedAt: new Date().toISOString(),
      });
      return auto;
    }
    case "toggle_automation_enabled": {
      if (!IS_LIVE_OVERVIEW) return null;
      const auto = mockAutomations.find((item) => item.id === args?.id);
      if (!auto) return null;
      auto.enabled = Boolean(args?.enabled);
      auto.updatedAt = new Date().toISOString();
      return auto;
    }
    case "delete_automation":
      if (IS_LIVE_OVERVIEW) {
        mockAutomations = mockAutomations.filter((auto) => auto.id !== args?.id);
      }
      return null;
    case "list_automation_runs": {
      if (!IS_LIVE_OVERVIEW) return [];
      return mockAutomationRuns[args?.automationId] ?? [];
    }
    case "trigger_automation_now": {
      if (!IS_LIVE_OVERVIEW) return null;
      const auto = mockAutomations.find((item) => item.id === args?.automationId);
      if (!auto) return null;
      const now = new Date().toISOString();
      const run = {
        id: `auto-run-${Date.now()}`,
        automationId: auto.id,
        trigger: "manual",
        status: "running",
        sessionId: "ws-1",
        resolvedPrompt: auto.promptTemplate || auto.name,
        outputSummary: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      };
      mockAutomationRuns[auto.id] = [run, ...(mockAutomationRuns[auto.id] ?? [])];
      auto.lastRunAt = now;
      auto.lastStatus = "running";
      auto.updatedAt = now;
      return run;
    }
    case "preview_cron_schedule": {
      if (!IS_LIVE_OVERVIEW) {
        return {
          valid: false,
          description: "",
          nextRuns: [],
          error: "Unsupported in QA mock",
        };
      }
      const now = Date.now();
      return {
        valid: true,
        description: "Runs on the configured schedule",
        nextRuns: [1, 2, 3].map((offset) =>
          new Date(now + offset * 3600 * 1000).toISOString(),
        ),
        error: null,
      };
    }
    case "list_webhook_deliveries":
      return [];
    case "get_embedded_server_status":
      return {
        enabled: true,
        running: true,
        host: "127.0.0.1",
        port: boundPort,
        localUrl: `http://127.0.0.1:${boundPort}`,
        lanUrl: null,
        error: null,
      };
    case "list_chat_macros":
      return IS_LIVE_OVERVIEW ? mockChatMacros : [];
    case "create_chat_macro": {
      if (!IS_LIVE_OVERVIEW) return null;
      const now = new Date().toISOString();
      const macro = {
        id: `macro-${Date.now()}`,
        trigger: String(args?.trigger ?? "").replace(/^!/, ""),
        description: args?.description ?? "",
        template: args?.template ?? "",
        created_at: now,
        updated_at: now,
      };
      mockChatMacros.unshift(macro);
      return macro;
    }
    case "update_chat_macro": {
      if (!IS_LIVE_OVERVIEW) return null;
      const macro = mockChatMacros.find((item) => item.id === args?.id);
      if (!macro) return null;
      macro.trigger = String(args?.trigger ?? macro.trigger).replace(/^!/, "");
      macro.description = args?.description ?? macro.description;
      macro.template = args?.template ?? macro.template;
      macro.updated_at = new Date().toISOString();
      return macro;
    }
    case "delete_chat_macro":
      if (IS_LIVE_OVERVIEW) {
        mockChatMacros = mockChatMacros.filter((macro) => macro.id !== args?.id);
      }
      return null;
    case "list_available_shells":
      return IS_LIVE_OVERVIEW
        ? [{ id: "powershell", name: "PowerShell", executable: "pwsh.exe" }]
        : [];
    case "pty_list": {
      if (!IS_LIVE_OVERVIEW) return [];
      const sessionId = args?.sessionId ?? null;
      return Array.from(mockPtys.values())
        .filter((pty) => !sessionId || pty.sessionId === sessionId)
        .map(({ scrollback: _scrollback, seq: _seq, ...pty }) => pty);
    }
    case "pty_create": {
      if (!IS_LIVE_OVERVIEW) return null;
      mockPtyCounter += 1;
      const id = `pty-${mockPtyCounter}`;
      const sessionId = args?.sessionId ?? "ws-1";
      const cwd = args?.cwd || "C:\\dev\\helix-acp";
      const title =
        mockPtyCounter === 1 ? "PowerShell" : `PowerShell ${mockPtyCounter}`;
      const scrollback = [
        "\x1b[1;36mhelix-acp\x1b[0m \x1b[2m-\x1b[0m \x1b[35mfeat/live-promo-pipeline\x1b[0m",
        `\x1b[2m${cwd}\x1b[0m`,
        "",
        "$ git status --short",
        " M scripts/qa-mock-server.mjs",
        "?? scripts/promo-video/live-demo-flows.mjs",
        "$ pnpm exec vitest run scripts/promo-video",
        "\x1b[32mPASS\x1b[0m scripts/promo-video/render-promo-video.test.mjs",
        "\x1b[32mPASS\x1b[0m scripts/promo-video/capture-live-demo.test.mjs",
        "",
        "$ ",
      ].join("\r\n");
      const pty = {
        id,
        sessionId,
        title,
        shell: args?.shell || "powershell",
        cwd,
        cols: args?.cols ?? 80,
        rows: args?.rows ?? 24,
        running: true,
        exitCode: null,
        createdAt: new Date().toISOString(),
        scrollback,
        seq: 1,
      };
      mockPtys.set(id, pty);
      const { scrollback: _scrollback, seq: _seq, ...info } = pty;
      return info;
    }
    case "pty_get_scrollback": {
      const pty = findLiveOverviewPty(args);
      if (!pty) {
        return {
          ptyId: args?.ptyId ?? "",
          data: "",
          seq: 0,
          truncated: false,
          running: false,
          exitCode: null,
        };
      }
      return {
        ptyId: pty.id,
        data: pty.scrollback,
        seq: pty.seq,
        truncated: false,
        running: pty.running,
        exitCode: pty.exitCode,
      };
    }
    case "pty_write": {
      if (!IS_LIVE_OVERVIEW) return null;
      const pty = findLiveOverviewPty(args);
      if (!pty) return null;
      const data = String(args?.data ?? "");
      if (data) {
        pty.seq += 1;
        pty.scrollback += data;
        broadcastWsEvent("pty-output", {
          ptyId: pty.id,
          sessionId: pty.sessionId,
          data,
          seq: pty.seq,
        });
      }
      return null;
    }
    case "pty_resize":
      return null;
    case "pty_close": {
      const pty = findLiveOverviewPty(args);
      if (pty) {
        pty.running = false;
        mockPtys.delete(pty.id);
      }
      return null;
    }
    case "get_git_status":
      return { branch: "main", dirty: false, ahead: 0, behind: 0, changedFiles: 0 };
    case "get_app_info":
    case "get_host_info":
      return { os: process.platform === "win32" ? "windows" : process.platform, version: "0.1.104", homeDir: os.homedir() };
    case "get_agent_skills_catalog_injection_enabled":
      return IS_LIVE_OVERVIEW;
    case "voice_get_status":
    case "voice_prewarm":
      return {
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
        installed: true,
        loaded: true,
        downloading: false,
        downloadedBytes: 810000000,
        totalBytes: 810000000,
        modelDir: "C:\\Users\\qa\\.helix\\voice\\parakeet-tdt-0.6b-v3-int8",
        supported: true,
      };
    case "voice_stream_start":
      return { streamId: "qa-voice-stream-1" };
    case "voice_stream_chunk":
    case "voice_stream_cancel":
      return null;
    case "voice_stream_finish":
      return {
        text: "Refactor the live transcript engine to settle phrases cleanly at pauses without duplicating words across sliding windows.",
        durationMs: 4200,
      };
    case "screen_get_status":
      return getMockScreenStatus(args.sessionId);
    case "list_team_presets":
      return teamPresets;
    case "create_team_preset": {
      const inp = args?.input ?? {};
      const created = {
        id: `preset-${Date.now()}`,
        name: inp.name || "New Team",
        description: inp.description || "",
        project_id: inp.projectId ?? null,
        roles_json: JSON.stringify(inp.roles ?? []),
        max_parallel_workers: inp.maxParallelWorkers ?? 3,
        max_retries: inp.maxRetries ?? 10,
        auto_run_plan: Boolean(inp.autoRunPlan),
        auto_approve_workers: inp.autoApproveWorkers !== false,
        auto_merge_worktrees: inp.autoMergeWorktrees !== false,
        is_default: Boolean(inp.isDefault),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      teamPresets = [created, ...teamPresets];
      return created;
    }
    case "update_team_preset": {
      const id = args?.id;
      const inp = args?.input ?? {};
      let updated = null;
      teamPresets = teamPresets.map((p) => {
        if (p.id !== id) return p;
        updated = {
          ...p,
          name: inp.name ?? p.name,
          description: inp.description ?? p.description,
          roles_json: inp.roles ? JSON.stringify(inp.roles) : p.roles_json,
          max_parallel_workers: inp.maxParallelWorkers ?? p.max_parallel_workers,
          max_retries: inp.maxRetries ?? p.max_retries,
          auto_run_plan: inp.autoRunPlan ?? p.auto_run_plan,
          auto_approve_workers: inp.autoApproveWorkers ?? p.auto_approve_workers,
          auto_merge_worktrees: inp.autoMergeWorktrees ?? p.auto_merge_worktrees,
          updated_at: new Date().toISOString(),
        };
        return updated;
      });
      return updated;
    }
    case "delete_team_preset": {
      const id = args?.id;
      teamPresets = teamPresets.filter((p) => p.id !== id);
      return null;
    }
    case "list_workflows": {
      const projectId = args?.projectId ?? null;
      const allProjects = args?.allProjects === true;
      if (allProjects && !projectId) {
        return seededWorkflows;
      }
      if (!projectId) {
        // Legacy global scope: workspace + home + builtins only (no repo rows).
        return seededWorkflows.filter(
          (wf) =>
            wf.sourceKind === "builtin" ||
            (wf.sourceKind === "workspace" && !wf.projectId),
        );
      }
      return seededWorkflows.filter((wf) => {
        if (wf.sourceKind === "repo") return wf.projectId === projectId;
        if (wf.sourceKind === "workspace") {
          return !wf.projectId || wf.projectId === projectId;
        }
        return true;
      });
    }
    case "get_workflow": {
      const targetId = args?.workflowId;
      const projectIdArg = args?.projectId ?? null;
      const findSummary = () => {
        if (typeof targetId !== "string" || !targetId) return null;
        const exact = seededWorkflows.find((wf) => wf.workflowId === targetId);
        if (exact) return exact;
        if (targetId.startsWith("repo:")) {
          const rest = targetId.slice("repo:".length);
          const parts = rest.split(":");
          if (parts.length >= 2) {
            const projectId = parts[0];
            const slug = parts.slice(1).join(":");
            const composite = seededWorkflows.find(
              (wf) =>
                wf.sourceKind === "repo" &&
                wf.projectId === projectId &&
                (wf.slug === slug ||
                  wf.relativePath === `.helix/workflows/${slug}`),
            );
            if (composite) return composite;
            const legacy = seededWorkflows.find(
              (wf) =>
                wf.sourceKind === "repo" &&
                (wf.slug === rest || wf.slug === slug) &&
                (!projectIdArg || wf.projectId === projectIdArg),
            );
            if (legacy) return legacy;
          }
        }
        return (
          seededWorkflows.find((wf) => wf.slug === targetId) ?? null
        );
      };
      const summary = findSummary() ?? seededWorkflows[0];
      if (!summary) return null;
      const cached = seededWorkflowContentById.get(summary.workflowId);
      const definition = cached?.definition ?? buildDefaultDefinitionForSummary(summary);
      const rawContent = cached?.rawContent ?? serializeMockWorkflowYaml(definition);
      return {
        summary,
        rawContent,
        definition,
      };
    }
    case "validate_workflow": {
      return validateWorkflowDraftMock(args?.rawContent ?? "", {
        targetScope: args?.targetScope ?? null,
      });
    }
    case "preview_workflow_run":
      return buildWorkflowPreviewFixture(args?.input ?? {});
    case "generate_workflow_with_ai": {
      const inp =
        args?.input && typeof args.input === "object"
          ? args.input
          : (args ?? {});
      const promptText = String(inp.prompt ?? "").trim();
      if (!promptText) {
        throw new Error("Prompt is required to generate a workflow.");
      }
      const currentYaml =
        typeof inp.currentYaml === "string" && inp.currentYaml.trim()
          ? inp.currentYaml
          : null;
      const lowerPrompt = promptText.toLowerCase();
      const stackSignals = ["Rust (Cargo)", "Node (pnpm)", "TypeScript"];

      if (
        lowerPrompt.includes("exhausted") ||
        lowerPrompt.includes("conflicting requirement")
      ) {
        return {
          rawContent: "apiVersion: helix.workflow/v1\nid: retry-needed\nstages: [\n",
          format: "yaml",
          definition: null,
          diagnostics: [
            {
              path: "stages[0].steps[0].maxIterations",
              line: 8,
              severity: "error",
              code: "INVALID_LOOP_MAX_ITERATIONS",
              message: "maxIterations must be between 1 and 10",
            },
          ],
          valid: false,
          summary:
            "Generated workflow draft with validation diagnostics to review.",
          repairAttempts: 3,
          stackSignals,
          outcome: "invalid",
          assistantMessage:
            "I couldn't get this workflow into a valid state after 3 repair attempts. This usually means the request is unusually broad or has conflicting requirements. Retry generation to try again with a fresh repair budget, or edit and simplify your prompt below.",
          suggestions: [],
        };
      }

      if (
        lowerPrompt.includes("unsupported") ||
        lowerPrompt.includes("impossible") ||
        lowerPrompt.includes("slack dm") ||
        lowerPrompt.includes("host a web") ||
        lowerPrompt.includes("send an email")
      ) {
        return {
          rawContent: "",
          format: "yaml",
          definition: null,
          diagnostics: [],
          valid: false,
          summary:
            "Helix workflows can't host web dashboards or send direct messages.",
          repairAttempts: 0,
          stackSignals,
          outcome: "unsupported",
          assistantMessage:
            "Helix workflows run staged agent prompts, deterministic shell checks, human approval gates, and bounded review-fix loops — they can't host a web dashboard or send direct messages. They're a great fit for delivery pipelines like implementation, verification, and release sign-off.",
          suggestions: [
            "Build a CI check + human approval gate workflow.",
            "Create a release readiness workflow with verification checks and a sign-off gate.",
            "Build a spec → parallel implementation → review-fix loop workflow.",
          ],
        };
      }

      if (currentYaml) {
        const parsed = validateWorkflowDraftMock(currentYaml);
        if (parsed.valid && parsed.definition) {
          const refinedDef = JSON.parse(JSON.stringify(parsed.definition));
          const existingIds = new Set(
            (refinedDef.stages || []).flatMap((stage) =>
              (stage.steps || []).map((step) => step.id),
            ),
          );
          const uniqueId = (base) => {
            let candidate = base;
            let idx = 2;
            while (existingIds.has(candidate)) {
              candidate = `${base}_${idx}`;
              idx += 1;
            }
            existingIds.add(candidate);
            return candidate;
          };

          let summaryText =
            "Refined workflow with an additional verification check stage.";
          if (lowerPrompt.includes("gate") || lowerPrompt.includes("approv")) {
            const gateId = uniqueId("human_signoff");
            refinedDef.stages.push({
              id: gateId,
              name: "Approval Gate",
              steps: [
                {
                  id: gateId,
                  kind: "human_gate",
                  title: "Release Approval Gate",
                  prompt:
                    "Review verification output and approve before shipping.",
                  timeoutHours: 24,
                },
              ],
            });
            summaryText =
              "Refined workflow by adding a human approval gate stage.";
          } else if (
            lowerPrompt.includes("loop") ||
            lowerPrompt.includes("review")
          ) {
            const loopId = uniqueId("review_fix_loop");
            refinedDef.stages.push({
              id: loopId,
              name: "Review Loop",
              steps: [
                {
                  id: loopId,
                  kind: "loop",
                  title: "Bounded Review & Fix Loop",
                  maxIterations: 3,
                  onExhausted: "human_gate",
                  evaluator: {
                    role: "reviewer",
                    prompt: "Review diff for regressions and test gaps.",
                  },
                  optimizer: {
                    role: "implementer",
                    prompt: "Fix blocking findings reported by reviewer.",
                  },
                  postFixCheck: {
                    command: "pnpm test && cargo nextest run --workspace",
                    expect: "exit_0",
                  },
                },
              ],
            });
            summaryText =
              "Refined workflow by adding a bounded review-fix loop stage.";
          } else {
            const checkId = uniqueId("verify_ci_suite");
            refinedDef.stages.push({
              id: checkId,
              name: "Verify Suite",
              steps: [
                {
                  id: checkId,
                  kind: "check",
                  title: "Run Project Tests & Build",
                  command: "pnpm run build && cargo nextest run --workspace",
                  expect: "exit_0",
                  timeoutSeconds: 300,
                },
              ],
            });
          }

          const rawContent = serializeMockWorkflowYaml(refinedDef);
          return {
            rawContent,
            format: "yaml",
            definition: refinedDef,
            diagnostics: [],
            valid: true,
            summary: summaryText,
            repairAttempts: 0,
            stackSignals,
            outcome: "generated",
            suggestions: [],
          };
        }
      }

      let generatedDef;
      let summaryText;
      if (lowerPrompt.includes("bug") || lowerPrompt.includes("repro")) {
        generatedDef = {
          apiVersion: "helix.workflow/v1",
          id: "bugfix-repro-verify",
          name: "Bug Repro → Fix → Verify",
          description:
            "Reproduce bug with an inverted shell check, patch the root cause, and verify tests pass.",
          version: 1,
          category: "debugging",
          mode: "strict",
          team: {
            maxParallelWorkers: 2,
            autoMergeWorktrees: true,
            autoApproveWorkers: true,
          },
          stages: [
            {
              id: "repro",
              name: "Repro Check",
              steps: [
                {
                  id: "repro_failure",
                  kind: "check",
                  title: "Confirm Failing Test",
                  command: "pnpm test",
                  expect: "exit_nonzero",
                  timeoutSeconds: 180,
                },
              ],
            },
            {
              id: "fix",
              name: "Fix Bug",
              steps: [
                {
                  id: "implement_fix",
                  kind: "agent",
                  title: "Diagnose & Patch Root Cause",
                  role: "engineer",
                  useWorktree: true,
                  prompt:
                    "Diagnose the failing test output from ${{ steps.repro_failure.outputs.stderr }} and apply a minimal fix with regression tests.",
                },
              ],
            },
            {
              id: "verify",
              name: "Verify",
              steps: [
                {
                  id: "verify_suite",
                  kind: "check",
                  title: "Verify Tests & Build Pass",
                  command: "pnpm test && pnpm run build",
                  expect: "exit_0",
                  timeoutSeconds: 300,
                },
              ],
            },
          ],
        };
        summaryText =
          "Generated a 3-stage bugfix workflow with inverted repro check, worktree fix, and test verification.";
      } else if (
        lowerPrompt.includes("parallel") ||
        lowerPrompt.includes("frontend") ||
        lowerPrompt.includes("backend")
      ) {
        generatedDef = {
          apiVersion: "helix.workflow/v1",
          id: "parallel-feature-pr",
          name: "Parallel Backend & Frontend + PR",
          description:
            "Spec, parallel backend/frontend worktrees, deterministic CI check, bounded review loop, and PR.",
          version: 1,
          category: "shipping",
          mode: "strict",
          team: {
            maxParallelWorkers: 2,
            autoMergeWorktrees: true,
            autoApproveWorkers: true,
          },
          stages: [
            {
              id: "spec",
              name: "Spec",
              steps: [
                {
                  id: "draft_spec",
                  kind: "agent",
                  title: "Draft Contract & Plan",
                  role: "architect",
                  useWorktree: false,
                  prompt:
                    "Define shared JSON schema and file ownership for ${{ inputs.goal }}.",
                },
              ],
            },
            {
              id: "implement",
              name: "Parallel Build",
              steps: [
                {
                  id: "impl_backend",
                  kind: "agent",
                  title: "Backend Implementation",
                  role: "backend_engineer",
                  useWorktree: true,
                  prompt:
                    "Implement Rust backend endpoints and tests matching the agreed contract.",
                },
                {
                  id: "impl_frontend",
                  kind: "agent",
                  title: "Frontend Implementation",
                  role: "frontend_engineer",
                  useWorktree: true,
                  prompt:
                    "Implement React UI, TypeScript types, and Vitest coverage matching the agreed contract.",
                },
              ],
            },
            {
              id: "verify",
              name: "Verify",
              steps: [
                {
                  id: "ci_checks",
                  kind: "check",
                  title: "Run Cargo & Vitest Suites",
                  command: "cargo nextest run --workspace && pnpm test",
                  expect: "exit_0",
                  timeoutSeconds: 300,
                },
              ],
            },
            {
              id: "review_loop",
              name: "Review Loop",
              steps: [
                {
                  id: "quality_loop",
                  kind: "loop",
                  title: "Bounded Review & Fix",
                  maxIterations: 3,
                  onExhausted: "human_gate",
                  evaluator: {
                    role: "reviewer",
                    prompt: "Review merged diff for bugs, types, and UI polish.",
                  },
                  optimizer: {
                    role: "engineer",
                    prompt: "Fix blocking findings from the reviewer.",
                  },
                },
              ],
            },
            {
              id: "ship",
              name: "Open PR",
              steps: [
                {
                  id: "open_pr",
                  kind: "agent",
                  title: "Push Branch & Open PR",
                  role: "release",
                  prompt: "Push the integration branch and open a pull request.",
                },
              ],
            },
          ],
        };
        summaryText =
          "Generated a 5-stage parallel delivery workflow with Cargo/Vitest checks and a bounded review loop.";
      } else {
        generatedDef = {
          apiVersion: "helix.workflow/v1",
          id: "ci-checks-approval-gate",
          name: "CI Checks + Approval Gate",
          description:
            "Run repository test & build checks, pause for human approval, then prepare release notes.",
          version: 1,
          category: "release",
          mode: "strict",
          team: {
            maxParallelWorkers: 2,
            autoMergeWorktrees: true,
            autoApproveWorkers: true,
          },
          stages: [
            {
              id: "ci_verify",
              name: "CI Checks",
              steps: [
                {
                  id: "run_checks",
                  kind: "check",
                  title: "Run Repo Tests & Build",
                  command: "pnpm test && pnpm run build && cargo nextest run --workspace",
                  expect: "exit_0",
                  timeoutSeconds: 300,
                },
              ],
            },
            {
              id: "approval",
              name: "Approval Gate",
              steps: [
                {
                  id: "release_gate",
                  kind: "human_gate",
                  title: "Human Release Sign-Off",
                  prompt:
                    "Review CI check output and approve before publishing release notes.",
                  timeoutHours: 24,
                },
              ],
            },
            {
              id: "release_summary",
              name: "Release Summary",
              steps: [
                {
                  id: "summarize_release",
                  kind: "agent",
                  title: "Prepare Release Summary",
                  role: "release",
                  prompt:
                    "Summarize verified changes and prepare deployment notes.",
                },
              ],
            },
          ],
        };
        summaryText =
          "Generated a 3-stage CI checks + approval gate workflow tailored to Rust (Cargo) & Node (pnpm).";
      }

      const rawContent = serializeMockWorkflowYaml(generatedDef);
      return {
        rawContent,
        format: "yaml",
        definition: generatedDef,
        diagnostics: [],
        valid: true,
        summary: summaryText,
        repairAttempts: 0,
        stackSignals,
        outcome: "generated",
        suggestions: [],
      };
    }
    case "save_workflow": {
      const inp = args?.input ?? {};
      const validation = validateWorkflowDraftMock(inp.rawContent ?? "");
      if (!validation.valid || !validation.definition) {
        const firstErr =
          validation.diagnostics.find((d) => d.severity === "error")?.message ??
          "Workflow failed validation";
        throw new Error(firstErr);
      }
      const scope = inp.targetScope === "repo" ? "repo" : "workspace";
      const def = {
        ...validation.definition,
        id: inp.slug || validation.definition.id,
      };
      const workflowId = `${scope}:${def.id}`;
      const existingIdx = seededWorkflows.findIndex(
        (w) => w.workflowId === workflowId || (inp.workflowId && w.workflowId === inp.workflowId && w.sourceKind === scope),
      );
      const summary = summarizeDefinition(def, {
        workflowId,
        sourceKind: scope,
        projectId: inp.projectId ?? "proj-1",
        format: inp.format || "yaml",
      });
      if (existingIdx >= 0) {
        seededWorkflows[existingIdx] = summary;
      } else {
        seededWorkflows.unshift(summary);
      }
      seededWorkflowContentById.set(summary.workflowId, {
        rawContent: inp.rawContent,
        definition: def,
      });
      return {
        summary,
        rawContent: inp.rawContent,
        definition: def,
      };
    }
    case "fork_workflow": {
      const inp = args?.input ?? {};
      const source =
        seededWorkflows.find(
          (w) =>
            w.workflowId === inp.sourceWorkflowId ||
            w.slug === inp.sourceWorkflowId,
        ) ?? seededWorkflows[0];
      if (!source) {
        throw new Error(`Workflow not found: ${inp.sourceWorkflowId}`);
      }
      const scope = inp.targetScope === "repo" ? "repo" : "workspace";
      const baseSlug = (inp.slug || source.slug || "forked-workflow").trim();
      let slug = baseSlug;
      let suffix = 2;
      while (seededWorkflows.some((w) => w.workflowId === `${scope}:${slug}`)) {
        slug = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      const sourceCached = seededWorkflowContentById.get(source.workflowId);
      const sourceDef =
        sourceCached?.definition ?? buildDefaultDefinitionForSummary(source);
      const forkedDef = {
        ...sourceDef,
        id: slug,
        name:
          slug === source.slug
            ? source.name
            : `${source.name} (${scope === "repo" ? "Repo" : "Copy"})`,
      };
      const rawContent = serializeMockWorkflowYaml(forkedDef);
      const summary = summarizeDefinition(forkedDef, {
        workflowId: `${scope}:${slug}`,
        sourceKind: scope,
        projectId: inp.projectId ?? "proj-1",
      });
      seededWorkflows.unshift(summary);
      seededWorkflowContentById.set(summary.workflowId, {
        rawContent,
        definition: forkedDef,
      });
      return {
        summary,
        rawContent,
        definition: forkedDef,
      };
    }
    case "delete_workflow": {
      const targetId = args?.workflowId;
      const target = seededWorkflows.find(
        (w) => w.workflowId === targetId || w.slug === targetId,
      );
      if (target?.isReadOnly) {
        throw new Error("Cannot delete a built-in blueprint.");
      }
      if (target) {
        seededWorkflows = seededWorkflows.filter(
          (w) => w.workflowId !== target.workflowId,
        );
        seededWorkflowContentById.delete(target.workflowId);
      }
      return null;
    }
    case "start_workflow_run": {
      const inp = args?.input ?? {};
      const wf =
        seededWorkflows.find(
          (item) =>
            item.workflowId === inp.workflowId || item.slug === inp.workflowId,
        ) ?? seededWorkflows[0];
      const ts = new Date().toISOString();
      const bindingPreview = buildWorkflowPreviewFixture(inp);
      const bindingReport = bindingPreview.bindingReport ?? [];
      const bindingWarnings = bindingPreview.bindingWarnings ?? [];
      const inputMap = inp.inputs && typeof inp.inputs === "object" ? inp.inputs : {};
      const primaryEntry = wf?.inputs
        ? Object.entries(wf.inputs).find(([, spec]) => spec && spec.primary)
        : null;
      const primaryText =
        primaryEntry && typeof inputMap[primaryEntry[0]] === "string"
          ? inputMap[primaryEntry[0]].trim()
          : "";
      const run = {
        id: `tw-wf-${Date.now()}`,
        session_id: inp.sessionId || "cap-ws-active",
        preset_id: inp.presetId ?? wf?.team?.preset ?? null,
        goal_prompt: inp.goalOverride || primaryText || wf?.name || "Workflow run",
        status: "running",
        config_json: JSON.stringify({
          configOptions: inp.configOptions ?? {},
          agentConnectionId: inp.agentConnectionId ?? null,
          bindingReport,
          bindingWarnings,
        }),
        error: null,
        worker_node_id: inp.workerNodeId ?? null,
        workflow_id: wf?.workflowId ?? inp.workflowId ?? null,
        workflow_slug: wf?.slug ?? null,
        workflow_version: wf?.version ?? 1,
        workflow_inputs_json: JSON.stringify(inputMap),
        execution_mode:
          wf?.mode === "guided" ? "guided_workflow" : "strict_workflow",
        started_at: ts,
        completed_at: null,
        created_at: ts,
        updated_at: ts,
      };
      mockWorkflowRuns.unshift(run);
      mockWorkflowRunNotes.set(run.id, [
        {
          id: `note-${run.id}-bindings`,
          run_id: run.id,
          task_id: null,
          author_role: "system",
          author_label: "Workflow compiler",
          kind: "status",
          content: `Bindings resolved (${bindingPreview.policy}): ${
            bindingReport
              .map(
                (entry) =>
                  `${entry.actor} → ${entry.agent?.resolvedName ?? entry.agent?.ref ?? "default"}${
                    entry.model?.displayName ? ` / ${entry.model.displayName}` : ""
                  }`,
              )
              .join("; ") || "runtime defaults"
          }`,
          created_at: ts,
        },
        ...bindingWarnings.map((warning, idx) => ({
          id: `note-${run.id}-binding-warning-${idx}`,
          run_id: run.id,
          task_id: null,
          author_role: "system",
          author_label: "Bindings",
          kind: "status",
          content: `Binding warning ${warning.code} at ${warning.layer} (${warning.reference}): ${warning.reason}`,
          created_at: ts,
        })),
      ]);
      broadcastWsEvent("teamwork:updated", {
        runId: run.id,
        sessionId: run.session_id,
        status: run.status,
      });
      return run;
    }
    case "resolve_workflow_gate": {
      const inp = args?.input && typeof args.input === "object" ? args.input : (args ?? {});
      const runId = inp.runId ?? "";
      const taskId = inp.taskId ?? "";
      const rawDecision = String(inp.decision ?? "approve").trim().toLowerCase();
      const decision =
        rawDecision === "rework" || rawDecision === "request_changes"
          ? "request_changes"
          : rawDecision === "abort" || rawDecision === "reject" || rawDecision === "cancel"
            ? "abort"
            : "approve";
      const note = typeof inp.note === "string" && inp.note.trim() ? inp.note.trim() : null;
      const gate = mockWorkflowGates.find(
        (g) =>
          (taskId && g.taskId === taskId) ||
          (runId && g.runId === runId),
      );
      if (!gate) {
        throw new Error(`Workflow gate not found (${runId}/${taskId})`);
      }
      const alreadyResolved = gate.status !== "awaiting_gate";
      const routedToTaskKey =
        decision === "request_changes"
          ? (inp.routeTo ?? gate.payload.availableActions?.requestChanges?.routeTo ?? null)
          : null;
      if (!alreadyResolved) {
        gate.status =
          decision === "approve"
            ? "completed"
            : decision === "request_changes"
              ? "pending"
              : "cancelled";
        gate.resolvedDecision = decision;
        gate.resolvedNote = note;
        gate.routedToTaskKey = routedToTaskKey;
        if (gate.runId === seededLiveWorkflowSnapshot.run.id) {
          const nextRunStatus =
            decision === "abort"
              ? "cancelled"
              : decision === "approve"
                ? "completed"
                : "running";
          const nowTs = new Date().toISOString();
          seededLiveWorkflowSnapshot.run.status = nextRunStatus;
          seededLiveWorkflowSnapshot.run.updated_at = nowTs;
          seededLiveWorkflowSnapshot.run.completed_at =
            decision === "approve" || decision === "abort" ? nowTs : null;
          const gateTask = seededLiveWorkflowSnapshot.tasks.find(
            (t) => t.id === gate.taskId,
          );
          if (gateTask) {
            gateTask.status = gate.status;
            gateTask.updated_at = nowTs;
            if (decision === "approve") {
              gateTask.completed_at = nowTs;
              gateTask.result_summary = note
                ? `Approved (${note})`
                : "Approved & merged";
            } else if (decision === "request_changes") {
              gateTask.rework_feedback = note || "Changes requested at gate";
            }
          }
        }
      }
      const effectiveDecision = gate.resolvedDecision ?? decision;
      const runStatus =
        effectiveDecision === "abort"
          ? "cancelled"
          : effectiveDecision === "approve"
            ? "completed"
            : "running";
      const matchesSeededRun = gate.runId === seededLiveWorkflowSnapshot.run.id;
      const ts = matchesSeededRun
        ? seededLiveWorkflowSnapshot.run.updated_at
        : new Date().toISOString();
      const terminal = runStatus === "completed" || runStatus === "cancelled";
      const result = {
        runId: gate.runId,
        taskId: gate.taskId,
        taskKey: gate.taskKey,
        decision: effectiveDecision,
        note: gate.resolvedNote,
        routedToTaskKey: gate.routedToTaskKey,
        resetTaskKeys:
          effectiveDecision === "request_changes" && gate.routedToTaskKey
            ? [gate.routedToTaskKey, gate.taskKey]
            : [],
        alreadyResolved,
        taskStatus: gate.status,
        runStatus,
        run: {
          id: gate.runId,
          session_id: gate.sessionId,
          goal_prompt: gate.payload.title,
          status: runStatus,
          config_json: "{}",
          workflow_id: gate.payload.workflowId,
          workflow_slug: gate.payload.workflowSlug,
          created_at: gate.payload.createdAt,
          updated_at: ts,
          completed_at: matchesSeededRun
            ? seededLiveWorkflowSnapshot.run.completed_at
            : terminal
              ? ts
              : null,
        },
        task: {
          id: gate.taskId,
          run_id: gate.runId,
          task_key: gate.taskKey,
          title: gate.payload.title,
          description: gate.payload.prompt,
          acceptance_criteria: "",
          assigned_role: "human_gate",
          depends_on_json: "[]",
          status: gate.status,
          use_worktree: false,
          worktree_merged: false,
          retry_count: 0,
          max_retries: 0,
          position: 5,
          node_kind: "human_gate",
          created_at: gate.payload.createdAt,
          updated_at: ts,
          completed_at: gate.status === "completed" ? ts : null,
        },
      };
      if (!alreadyResolved) {
        broadcastWsEvent("workflow-gate-resolved", {
          runId: gate.runId,
          taskId: gate.taskId,
          taskKey: gate.taskKey,
          decision: effectiveDecision,
          note: gate.resolvedNote,
          routedToTaskKey: gate.routedToTaskKey,
          taskStatus: gate.status,
          runStatus,
          sessionId: gate.sessionId,
          projectId: gate.projectId,
        });
        broadcastWsEvent("teamwork:task_updated", result.task);
        broadcastWsEvent("teamwork:run_updated", result.run);
        broadcastWsEvent("inbox:updated", {
          reason: "workflow_gate_resolved",
          projectId: gate.projectId,
          sessionId: gate.sessionId,
        });
        broadcastWsEvent("project:activity_updated", {});
      }
      return result;
    }
    case "screen_start":
      return setMockScreenActive(args.sessionId, true, args.resolution);
    case "screen_stop":
      return setMockScreenActive(args.sessionId, false);
    case "screen_get_ws_url": {
      const st = getMockScreenStatus(args.sessionId);
      return {
        wsUrl: `ws://127.0.0.1:${boundPort}${st.wsPath}?ticket=qa-ws-ticket-1`,
        protocols: ["binary"],
        status: st,
      };
    }
    default:
      console.log("UNHANDLED_RPC:", cmd);
      if (cmd.startsWith("list_") || cmd.includes("_list")) return [];
      return null;
  }
}

const mockScreenStates = new Map();

function getMockScreenStatus(sessionId) {
  const sid = String(sessionId || "default");
  if (!mockScreenStates.has(sid)) {
    mockScreenStates.set(sid, {
      available: true,
      active: true,
      display: ":11",
      resolution: "640x400",
      backend: "xvnc",
      wsPath: `/api/sessions/${encodeURIComponent(sid)}/screen/ws`,
      remote: true,
      workerName: "Linux Worker (Proxmox)",
      reason: null,
    });
  }
  return mockScreenStates.get(sid);
}

function setMockScreenActive(sessionId, active, resolution) {
  const current = getMockScreenStatus(sessionId);
  const next = {
    ...current,
    active,
    display: active ? current.display || ":11" : null,
    resolution: active ? resolution || current.resolution || "640x400" : null,
  };
  mockScreenStates.set(String(sessionId || "default"), next);
  return next;
}

function encodeWsBinaryFrame(payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x82, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function buildMockDesktopRawFramebuffer(width, height) {
  // FramebufferUpdate header (4) + rect header (12) + RGBA pixels (w*h*4)
  const out = Buffer.alloc(16 + width * height * 4);
  out[0] = 0; // FramebufferUpdate
  out[1] = 0;
  out.writeUInt16BE(1, 2); // 1 rect
  out.writeUInt16BE(0, 4); // x
  out.writeUInt16BE(0, 6); // y
  out.writeUInt16BE(width, 8);
  out.writeUInt16BE(height, 10);
  out.writeInt32BE(0, 12); // Raw encoding

  const pxOffset = 16;
  const fillRect = (x0, y0, w, h, r, g, b) => {
    const x1 = Math.min(width, x0 + w);
    const y1 = Math.min(height, y0 + h);
    for (let y = Math.max(0, y0); y < y1; y++) {
      for (let x = Math.max(0, x0); x < x1; x++) {
        const idx = pxOffset + (y * width + x) * 4;
        out[idx] = r;
        out[idx + 1] = g;
        out[idx + 2] = b;
        out[idx + 3] = 255;
      }
    }
  };

  // Dark slate desktop wallpaper
  fillRect(0, 0, width, height, 15, 23, 42);
  // Top Openbox panel
  fillRect(0, 0, width, 26, 30, 41, 59);
  fillRect(10, 7, 12, 12, 16, 185, 129); // emerald status dot
  fillRect(30, 9, 90, 8, 148, 163, 184); // panel label bar
  // Left window: Terminal
  fillRect(24, 48, 280, 290, 9, 13, 22);
  fillRect(24, 48, 280, 24, 51, 65, 85); // titlebar
  fillRect(34, 56, 8, 8, 239, 68, 68);
  fillRect(48, 56, 8, 8, 245, 158, 11);
  fillRect(62, 56, 8, 8, 16, 185, 129);
  // Terminal prompt lines
  fillRect(38, 88, 140, 8, 52, 211, 153);
  fillRect(38, 108, 210, 7, 203, 213, 225);
  fillRect(38, 124, 180, 7, 148, 163, 184);
  fillRect(38, 146, 120, 8, 52, 211, 153);
  fillRect(38, 166, 230, 7, 226, 232, 240);
  // Right window: Chromium preview
  fillRect(324, 62, 292, 300, 248, 250, 252);
  fillRect(324, 62, 292, 28, 99, 102, 241); // indigo header
  fillRect(340, 106, 260, 44, 224, 231, 255);
  fillRect(340, 166, 122, 86, 226, 232, 240);
  fillRect(478, 166, 122, 86, 209, 250, 229);
  fillRect(340, 268, 260, 74, 241, 245, 249);

  return out;
}

function handleMockScreenWs(socket) {
  const width = 640;
  const height = 400;
  let stage = "version";
  let rawBuf = Buffer.alloc(0);

  const sendRfb = (buf) => {
    if (!socket.destroyed) {
      socket.write(encodeWsBinaryFrame(buf));
    }
  };

  sendRfb(Buffer.from("RFB 003.008\n", "ascii"));

  const onRfbClientBytes = (chunk) => {
    if (stage === "version" && chunk.length >= 12) {
      stage = "security";
      sendRfb(Buffer.from([1, 1])); // 1 security type: None (1)
      return;
    }
    if (stage === "security" && chunk.length >= 1) {
      stage = "client-init";
      sendRfb(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
      return;
    }
    if (stage === "client-init" && chunk.length >= 1) {
      stage = "normal";
      const name = Buffer.from("Helix Virtual Desktop (:11)", "utf-8");
      const init = Buffer.alloc(24 + name.length);
      init.writeUInt16BE(width, 0);
      init.writeUInt16BE(height, 2);
      init[4] = 32; // bpp
      init[5] = 24; // depth
      init[6] = 0; // big-endian
      init[7] = 1; // true-color
      init.writeUInt16BE(255, 8);
      init.writeUInt16BE(255, 10);
      init.writeUInt16BE(255, 12);
      init[14] = 0;
      init[15] = 8;
      init[16] = 16;
      init.writeUInt32BE(name.length, 20);
      name.copy(init, 24);
      sendRfb(init);
      return;
    }
    if (stage === "normal" && chunk.length >= 1) {
      // FramebufferUpdateRequest (type 3, non-incremental)
      if (chunk[0] === 3 && chunk[1] === 0) {
        sendRfb(buildMockDesktopRawFramebuffer(width, height));
      }
    }
  };

  socket.on("data", (data) => {
    rawBuf = Buffer.concat([rawBuf, data]);
    while (rawBuf.length >= 2) {
      const opcode = rawBuf[0] & 0x0f;
      const masked = (rawBuf[1] & 0x80) !== 0;
      let payloadLen = rawBuf[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (rawBuf.length < 4) return;
        payloadLen = rawBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rawBuf.length < 10) return;
        payloadLen = Number(rawBuf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (rawBuf.length < offset + maskLen + payloadLen) return;
      const maskKey = masked ? rawBuf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(
        rawBuf.subarray(offset + maskLen, offset + maskLen + payloadLen),
      );
      rawBuf = rawBuf.subarray(offset + maskLen + payloadLen);
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x2 || opcode === 0x1) {
        onRfbClientBytes(payload);
      }
    }
  });
}

function buildBootstrapScript(port) {
  return `<script>
(function() {
  try {
    if (!localStorage.getItem("helix_active_backend")) {
      var backend = {
        id: "qa-local-mock",
        name: ${IS_LIVE_CONTEXT_SWITCH ? '"Local Server"' : '"QA Mock Server"'},
        url: "http://127.0.0.1:${port}",
        token: "qa-token",
        os: "windows",
        version: "0.1.104"
      };
      localStorage.setItem("helix_remote_backends", JSON.stringify([backend]));
      localStorage.setItem("helix_active_backend", backend.id);
    }
  } catch (e) {}
})();
</script>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/api/auth/ws-ticket" && req.method === "POST") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ticket: "qa-ws-ticket-1" }));
    return;
  }

  const screenMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/screen(\/start)?$/);
  if (screenMatch) {
    const sid = decodeURIComponent(screenMatch[1]);
    const isStart = Boolean(screenMatch[2]);
    if (req.method === "GET" && !isStart) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getMockScreenStatus(sid)));
      return;
    }
    if (req.method === "POST" && isStart) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let parsed = {};
        try {
          parsed = body ? JSON.parse(body) : {};
        } catch {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(setMockScreenActive(sid, true, parsed.resolution)));
      });
      return;
    }
    if (req.method === "DELETE" && !isStart) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(setMockScreenActive(sid, false)));
      return;
    }
  }

  if (url.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, os: "windows", version: "0.1.104" }));
    return;
  }

  if (url.pathname === "/api/qa/emit" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        const { event, payload } = JSON.parse(body || "{}");
        if (event) broadcastWsEvent(event, payload);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, clients: wsClients.size }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(e) }));
      }
    });
    return;
  }

  if (url.pathname.startsWith("/api/rpc/")) {
    const cmd = decodeURIComponent(url.pathname.slice("/api/rpc/".length));
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let args = {};
      try {
        args = body ? JSON.parse(body) : {};
      } catch {}
      Promise.resolve()
        .then(() => handleRpc(cmd, args))
        .then((result) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result === undefined ? null : result));
        })
        .catch((e) => {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(e?.message || e) }));
        });
    });
    return;
  }

  let relPath = url.pathname === "/" ? "/index.html" : url.pathname;
  let filePath = path.join(DIST_DIR, relPath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, "index.html");
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || "application/octet-stream";
  let content = fs.readFileSync(filePath);
  if (filePath.endsWith("index.html")) {
    const html = content
      .toString("utf-8")
      .replace("</head>", `${buildBootstrapScript(boundPort)}</head>`);
    res.writeHead(200, { "Content-Type": mime });
    res.end(html);
    return;
  }
  res.writeHead(200, { "Content-Type": mime });
  res.end(content);
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const url = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  const isScreenWs = /^\/api\/sessions\/[^/]+\/screen\/ws$/.test(url.pathname);
  const reqProto = String(req.headers["sec-websocket-protocol"] || "");
  const protoHeader =
    isScreenWs && reqProto.includes("binary")
      ? "Sec-WebSocket-Protocol: binary\r\n"
      : "";
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      protoHeader +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (isScreenWs) {
    socket.on("error", () => {});
    handleMockScreenWs(socket);
    return;
  }
  wsClients.add(socket);
  socket.on("close", () => wsClients.delete(socket));
  socket.on("error", () => wsClients.delete(socket));
});

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = path.resolve(entry);
  const scriptPath = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? resolvedEntry.toLowerCase() === scriptPath.toLowerCase()
    : resolvedEntry === scriptPath;
}

if (isMainModule()) {
  if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
    console.error(
      `Missing built frontend at ${DIST_DIR}. Run \`pnpm run build\` before \`pnpm run qa:serve\`.`,
    );
    process.exit(1);
  }

  server.listen(REQUESTED_PORT, "127.0.0.1", () => {
    const addr = server.address();
    boundPort = typeof addr === "object" && addr ? addr.port : REQUESTED_PORT;
    console.log(`QA_SERVER_READY http://127.0.0.1:${boundPort}`);
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      for (const sock of wsClients) {
        try {
          sock.destroy();
        } catch {}
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    });
  }
}

export { handleRpc };
