import { describe, expect, it } from "vitest";
import type {
  AcpListedSession,
  AgentSkill,
  AvailableCommand,
  CaptainWorkstreamSummary,
  Project,
  Session,
  SessionConfigOption,
  WorkflowSummary,
} from "../types";
import {
  buildLinkableSourceControlItems,
  buildSlashCommands,
  filterConfigChoices,
  filterProjectsForPicker,
  filterResumeSessions,
  filterResumeTargets,
  findActiveSlashToken,
  formatExternalSessionTitle,
  matchConfigChoice,
  parseSlashArgAutocomplete,
  parseSlashLinkAutocomplete,
  parseSlashProjectAutocomplete,
  parseSlashResumeAutocomplete,
  parseSlashWorkflowAutocomplete,
  parseSlashWorkstreamAutocomplete,
  resolveAgentSlashCommandInvocation,
  resolveConfigOptionForCommand,
  stripActiveSlashToken,
} from "./slashCommands";

const sampleConfigOptions: SessionConfigOption[] = [
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "lite/gpt-4o-mini",
    options: [
      { value: "lite/gpt-4o-mini", name: "GPT-4o mini" },
      { value: "lite/Kimi-K2.7-Code-Inceptron", name: "Kimi K2.7 Code" },
      { value: "llamacpp/Qwen4-35B", name: "Qwen4 35B" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "auto",
    options: [
      { value: "off", name: "Off" },
      { value: "auto", name: "Auto" },
      { value: "high", name: "High" },
    ],
  },
];

describe("slashCommands", () => {
  it("resolves config options by command name and alias", () => {
    expect(
      resolveConfigOptionForCommand("model", sampleConfigOptions)?.id,
    ).toBe("model");
    expect(
      resolveConfigOptionForCommand("switch", sampleConfigOptions)?.id,
    ).toBe("model");
    expect(resolveConfigOptionForCommand("mode", sampleConfigOptions)?.id).toBe(
      "mode",
    );
    expect(
      resolveConfigOptionForCommand("effort", sampleConfigOptions)?.id,
    ).toBe("thinking");
    expect(
      resolveConfigOptionForCommand("thinking", sampleConfigOptions)?.id,
    ).toBe("thinking");
    expect(resolveConfigOptionForCommand("unknown", sampleConfigOptions)).toBeNull();
  });

  it("ranks exact, prefix, and substring matches in filterConfigChoices", () => {
    const modelOpt = sampleConfigOptions[1];
    expect(filterConfigChoices(modelOpt, "").map((c) => c.value)).toEqual([
      "lite/gpt-4o-mini",
      "lite/Kimi-K2.7-Code-Inceptron",
      "llamacpp/Qwen4-35B",
    ]);

    expect(filterConfigChoices(modelOpt, "kimi")[0]?.value).toBe(
      "lite/Kimi-K2.7-Code-Inceptron",
    );
    expect(matchConfigChoice(modelOpt, "qwen4")?.value).toBe(
      "llamacpp/Qwen4-35B",
    );
    expect(matchConfigChoice(modelOpt, "   ")).toBeNull();
    expect(matchConfigChoice(modelOpt, "nonexistent")).toBeNull();
  });

  it("builds deduplicated slash commands with config, helix, and agent sources", () => {
    const availableCommands: AvailableCommand[] = [
      { name: "model", description: "Show current model selection" },
      { name: "switch", description: "Switch model for this session only" },
      { name: "effort", description: "Set reasoning effort" },
      { name: "rename", description: "Rename session" },
      { name: "new", description: "New session" },
      { name: "compact", description: "Compact conversation" },
    ];

    const items = buildSlashCommands({
      availableCommands,
      configOptions: sampleConfigOptions,
      hasBtw: true,
      hasNewSession: true,
    });

    const byName = new Map(items.map((item) => [item.name, item]));
    expect(byName.get("model")?.source).toBe("config");
    expect(byName.get("model")?.description).toContain("GPT-4o mini");
    expect(byName.get("mode")?.source).toBe("config");
    expect(byName.get("effort")?.source).toBe("config");
    expect(byName.has("switch")).toBe(false);
    expect(byName.get("rename")?.source).toBe("helix");
    expect(byName.get("helix:new")?.source).toBe("helix");
    expect(byName.get("clear")?.source).toBe("helix");
    expect(byName.get("clear")?.localAction).toBe("new");
    expect(byName.get("copy")?.source).toBe("helix");
    expect(byName.get("browse")?.source).toBe("helix");
    expect(byName.get("btw")?.source).toBe("helix");
    expect(byName.get("compact")?.source).toBe("agent");
  });

  it("parses inline config argument autocomplete", () => {
    const match = parseSlashArgAutocomplete("/model kimi", sampleConfigOptions);
    expect(match).not.toBeNull();
    expect(match?.configOption.id).toBe("model");
    expect(match?.choices.map((c) => c.value)).toEqual([
      "lite/Kimi-K2.7-Code-Inceptron",
    ]);

    expect(
      parseSlashArgAutocomplete("/compact handoff", sampleConfigOptions),
    ).toBeNull();
  });

  it("filters and ranks resumable sessions and builds /resume command", () => {
    const sessions: Session[] = [
      {
        id: "s1",
        project_id: "p1",
        title: "Current Session",
        agent_connection_id: "a1",
        acp_session_id: "",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-05T00:00:00Z",
      },
      {
        id: "s2",
        project_id: "p1",
        title: "Auth Bugfix",
        agent_connection_id: "a1",
        acp_session_id: "",
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-03T00:00:00Z",
      },
      {
        id: "s3",
        project_id: "p2",
        title: "Refactor Auth",
        agent_connection_id: "a1",
        acp_session_id: "",
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-04T00:00:00Z",
      },
    ];

    expect(filterResumeSessions(sessions, "s1", "").map((s) => s.id)).toEqual([
      "s3",
      "s2",
    ]);
    expect(
      filterResumeSessions(sessions, "s1", "auth").map((s) => s.id),
    ).toEqual(["s2", "s3"]);

    const parsed = parseSlashResumeAutocomplete("/resume ref", sessions, "s1");
    expect(parsed?.targets.map((t) => t.id)).toEqual(["s3"]);

    const external: AcpListedSession[] = [
      {
        sessionId: "acp-ext-1",
        cwd: "C:\\dev\\pinpongtest",
        updatedAt: "2026-12-13T17:04:56Z",
      },
      {
        sessionId: "acp-already-in-helix",
        cwd: "C:\\dev\\helix-acp",
        title: "Duplicate",
        updatedAt: "2026-12-13T18:00:00Z",
      },
    ];
    const sessionsWithAcp: Session[] = [
      ...sessions,
      {
        id: "s4",
        project_id: "p1",
        title: "Already Imported",
        agent_connection_id: "a1",
        acp_session_id: "acp-already-in-helix",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      },
    ];
    expect(formatExternalSessionTitle(external[0])).toBe("pinpongtest (acp-ext-)");
    const merged = filterResumeTargets(sessionsWithAcp, external, "s1", "");
    expect(merged.map((t) => t.id)).toEqual(["acp-ext-1", "s3", "s2", "s4"]);

    const items = buildSlashCommands({
      availableCommands: [{ name: "resume", description: "Agent resume" }],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      hasResume: true,
    });
    expect(items.find((i) => i.name === "resume")?.source).toBe("helix");
    expect(items.find((i) => i.name === "team")?.localAction).toBe("team");
  });

  it("includes /link and /pr when hasSourceControl is true and filters linkable items", () => {
    const commands = buildSlashCommands({
      availableCommands: [{ name: "pr", description: "Agent PR" }],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      hasSourceControl: true,
    });
    expect(commands.find((c) => c.localAction === "link")?.name).toBe("link");
    expect(commands.find((c) => c.localAction === "pr")?.name).toBe("helix:pr");

    const items = buildLinkableSourceControlItems(
      [
        {
          provider: "github",
          key: "1",
          displayKey: "#1",
          title: "Fix sidebar timestamp",
          state: "open",
          stateCategory: "open",
          url: "https://github.com/org/repo/issues/1",
          author: { login: "alice" },
          assignees: [],
          labels: [],
          commentCount: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        {
          provider: "github",
          key: "12",
          displayKey: "#12",
          title: "Add macro autocomplete",
          state: "open",
          stateCategory: "open",
          url: "https://github.com/org/repo/issues/12",
          author: { login: "bob" },
          assignees: [],
          labels: [],
          commentCount: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      [
        {
          provider: "github",
          number: 2,
          title: "Test PR workflow",
          state: "open",
          isDraft: false,
          headBranch: "test/pr",
          baseBranch: "main",
          url: "https://github.com/org/repo/pull/2",
          author: { login: "alice" },
          labels: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    );

    expect(
      parseSlashLinkAutocomplete("/link #1", items)?.items.map((i) => i.key),
    ).toEqual(["1", "12"]);
    expect(
      parseSlashLinkAutocomplete("/link macro", items)?.items.map((i) => i.key),
    ).toEqual(["12"]);
    expect(
      parseSlashLinkAutocomplete("/link pr 2", items)?.items.map(
        (i) => i.displayKey,
      ),
    ).toEqual(["PR #2"]);
    expect(parseSlashLinkAutocomplete("/other 1", items)).toBeNull();
  });

  it("filters agent-advertised skills out of slash commands so skills stay in the $ picker", () => {
    const makeSkill = (overrides: Partial<AgentSkill>): AgentSkill => ({
      skillKey: "global:agents:default",
      name: "default",
      description: "Default skill",
      scope: "global",
      source: "agents",
      isWritable: true,
      enabled: true,
      shadowedBy: null,
      filePath: "/home/.agents/skills/default/SKILL.md",
      baseDir: "/home/.agents/skills/default",
      paths: [],
      metadata: {},
      disableModelInvocation: false,
      resources: { scripts: [], references: [], assets: [] },
      warnings: [],
      ...overrides,
    });

    const availableCommands: AvailableCommand[] = [
      { name: "deploy", description: "Native agent deploy command" },
      { name: "compact", description: "Compact conversation" },
    ];

    const agentSkills: AgentSkill[] = [
      makeSkill({
        skillKey: "project:agents:code-review",
        name: "code-review",
        description: "Review pull requests",
        scope: "project",
      }),
      makeSkill({
        skillKey: "global:agents:deploy",
        name: "deploy",
        description: "Skill version of deploy",
      }),
    ];

    const items = buildSlashCommands({
      availableCommands,
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      agentSkills,
    });

    const byName = new Map(items.map((item) => [item.name, item]));
    // Non-skill native agent command stays in /
    expect(byName.get("compact")?.source).toBe("agent");
    // Skills (including agent-advertised duplicates) are excluded from /
    expect(byName.has("code-review")).toBe(false);
    expect(byName.has("deploy")).toBe(false);
  });

  it("finds and strips active /slash tokens even when existing prompt text is present", () => {
    // Empty input with just /
    expect(findActiveSlashToken("/", 1)).toEqual({
      start: 0,
      end: 1,
      query: "",
    });

    // Prepending /sw before an already-typed prompt
    const prepended = "/sw Audit this repository";
    const tok = findActiveSlashToken(prepended, 3);
    expect(tok).toEqual({ start: 0, end: 3, query: "sw" });
    expect(stripActiveSlashToken(prepended, tok!)).toEqual({
      nextInput: "Audit this repository",
      nextCursor: 0,
    });

    // Inserting /pl after whitespace mid-prompt
    const mid = "Please check /pl this carefully";
    const midTok = findActiveSlashToken(mid, 16);
    expect(midTok).toEqual({ start: 13, end: 16, query: "pl" });
    expect(stripActiveSlashToken(mid, midTok!)).toEqual({
      nextInput: "Please check this carefully",
      nextCursor: 13,
    });

    // Does NOT trigger inside URLs or file paths
    expect(findActiveSlashToken("https://example.com/foo", 23)).toBeNull();
    expect(findActiveSlashToken("src/components/App.tsx", 15)).toBeNull();
  });

  it("resolves agent slash command from attached chip or inline leading /command", () => {
    const agentCmds = buildSlashCommands({
      availableCommands: [
        { name: "swarm", description: "Run parallel workers" },
        { name: "plan", description: "Plan before coding" },
      ],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
    });

    const swarmCmd = agentCmds.find((c) => c.name === "swarm")!;
    expect(
      resolveAgentSlashCommandInvocation(swarmCmd, "Audit this repo", agentCmds),
    ).toEqual({ command: swarmCmd, remainingText: "Audit this repo" });

    expect(
      resolveAgentSlashCommandInvocation(null, "/plan Refactor auth", agentCmds),
    ).toEqual({
      command: agentCmds.find((c) => c.name === "plan"),
      remainingText: "Refactor auth",
    });

    expect(
      resolveAgentSlashCommandInvocation(null, "/unknown test", agentCmds),
    ).toEqual({ command: null, remainingText: "/unknown test" });
  });

  it("registers /ws and /workstream only for Captain sessions with helix: fallback and argument autocomplete", () => {
    const standardCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: false,
    });
    expect(standardCommands.some((c) => c.localAction === "workstream")).toBe(
      false,
    );

    const captainCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: true,
    });
    const wsCommands = captainCommands.filter(
      (c) => c.localAction === "workstream",
    );
    expect(wsCommands.map((c) => c.name)).toEqual(["ws", "workstream"]);
    expect(wsCommands.every((c) => c.source === "helix")).toBe(true);

    // Fallback to helix: prefix when agent claims ws or workstream
    const conflictCommands = buildSlashCommands({
      availableCommands: [
        { name: "ws", description: "Agent ws" },
        { name: "workstream", description: "Agent workstream" },
      ],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: true,
    });
    expect(
      conflictCommands
        .filter((c) => c.localAction === "workstream")
        .map((c) => c.name),
    ).toEqual(["helix:ws", "helix:workstream"]);
    expect(conflictCommands.find((c) => c.name === "ws")?.source).toBe("agent");

    const sampleWorkstreams: CaptainWorkstreamSummary[] = [
      {
        sessionId: "ws-active",
        title: "Fix OAuth login",
        projectId: "p1",
        projectName: "Helix",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt1",
        worktreeBranch: "feat/oauth",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        lastMessagePreview: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      {
        sessionId: "ws-archived",
        title: "Old OAuth cleanup",
        projectId: "p1",
        projectName: "Helix",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt2",
        worktreeBranch: "chore/old-oauth",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        dismissedAt: "2026-01-01T12:00:00Z",
        lastMessagePreview: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T12:00:00Z",
      },
    ];

    expect(
      parseSlashWorkstreamAutocomplete("/ws ", sampleWorkstreams)?.workstreams.map(
        (w) => w.sessionId,
      ),
    ).toEqual(["ws-active"]);

    expect(
      parseSlashWorkstreamAutocomplete(
        "/workstream oauth",
        sampleWorkstreams,
      )?.workstreams.map((w) => w.sessionId),
    ).toEqual(["ws-active", "ws-archived"]);

    expect(
      parseSlashWorkstreamAutocomplete("/helix:ws old", sampleWorkstreams)?.commandName,
    ).toBe("helix:ws");

    expect(
      parseSlashWorkstreamAutocomplete("/other oauth", sampleWorkstreams),
    ).toBeNull();
  });

  it("registers /wf and /workflow commands with helix: conflict fallback and workflow autocomplete", () => {
    const defaultCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
    });
    const wfCommands = defaultCommands.filter(
      (c) => c.localAction === "workflow",
    );
    expect(wfCommands.map((c) => c.name)).toEqual(["wf", "workflow"]);
    expect(wfCommands.every((c) => c.source === "helix")).toBe(true);

    // Can be disabled via hasWorkflows: false
    const disabledCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      hasWorkflows: false,
    });
    expect(disabledCommands.some((c) => c.localAction === "workflow")).toBe(
      false,
    );

    // Fallback to helix: prefix when agent already claims wf or workflow
    const conflictCommands = buildSlashCommands({
      availableCommands: [
        { name: "wf", description: "Agent wf" },
        { name: "workflow", description: "Agent workflow" },
      ],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
    });
    expect(
      conflictCommands
        .filter((c) => c.localAction === "workflow")
        .map((c) => c.name),
    ).toEqual(["helix:wf", "helix:workflow"]);
    expect(conflictCommands.find((c) => c.name === "wf")?.source).toBe("agent");

    const sampleWorkflows: WorkflowSummary[] = [
      {
        workflowId: "repo:feature-ship",
        slug: "feature-ship",
        name: "Feature Ship Pipeline",
        description: "End-to-end feature delivery",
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
      },
      {
        workflowId: "repo:pr-review-fix",
        slug: "pr-review-fix",
        name: "PR Review & Fix Loop",
        description: "Automated PR review and fix loop",
        category: "review",
        version: 1,
        mode: "strict",
        sourceKind: "repo",
        format: "yaml",
        isReadOnly: false,
        hasUncommittedChanges: false,
        stageCount: 4,
        stepCount: 6,
        agentCount: 4,
        checkCount: 1,
        gateCount: 0,
        loopCount: 1,
        valid: true,
      },
    ];

    expect(parseSlashWorkflowAutocomplete("/wf", sampleWorkflows)).toEqual({
      commandName: "wf",
      query: "",
      workflows: sampleWorkflows,
    });

    expect(
      parseSlashWorkflowAutocomplete("/wf feat", sampleWorkflows)?.workflows.map(
        (w) => w.slug,
      ),
    ).toEqual(["feature-ship"]);

    expect(
      parseSlashWorkflowAutocomplete(
        "/workflow review",
        sampleWorkflows,
      )?.workflows.map((w) => w.slug),
    ).toEqual(["pr-review-fix"]);

    expect(
      parseSlashWorkflowAutocomplete("/helix:wf pr", sampleWorkflows),
    ).toEqual({
      commandName: "helix:wf",
      query: "pr",
      workflows: [sampleWorkflows[1]],
    });

    expect(parseSlashWorkflowAutocomplete("/w", sampleWorkflows)).toBeNull();
    expect(parseSlashWorkflowAutocomplete("/wfoo", sampleWorkflows)).toBeNull();
    expect(
      parseSlashWorkflowAutocomplete("/other feat", sampleWorkflows),
    ).toBeNull();
  });

  it("matches /wf rows by project name and keeps duplicate slugs from different projects distinct", () => {
    const projects = [
      {
        id: "proj-helix",
        name: "Helix",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix-acp",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask" as const,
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
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const baseWorkflow: WorkflowSummary = {
      workflowId: "repo:feature-ship",
      slug: "feature-ship",
      name: "Feature Ship Pipeline",
      description: "Spec, impl, check, PR",
      category: "shipping",
      version: 1,
      mode: "strict",
      sourceKind: "repo",
      format: "yaml",
      isReadOnly: false,
      projectId: "proj-helix",
      hasUncommittedChanges: false,
      stageCount: 3,
      stepCount: 3,
      agentCount: 2,
      checkCount: 1,
      gateCount: 0,
      loopCount: 0,
      valid: true,
    };
    const skyward: WorkflowSummary = {
      ...baseWorkflow,
      workflowId: "repo:proj-skyward:skyward-release",
      slug: "skyward-release",
      name: "Skyward Release",
      projectId: "proj-skyward",
    };
    const duplicateA: WorkflowSummary = {
      ...baseWorkflow,
      workflowId: "repo:proj-helix:shared",
      slug: "shared",
      name: "Shared Pipeline",
      projectId: "proj-helix",
    };
    const duplicateB: WorkflowSummary = {
      ...baseWorkflow,
      workflowId: "repo:proj-skyward:shared",
      slug: "shared",
      name: "Shared Pipeline",
      projectId: "proj-skyward",
    };
    const mixed = [duplicateA, skyward, duplicateB];

    expect(
      parseSlashWorkflowAutocomplete("/wf sky", mixed, projects)
        ?.workflows.map((w) => w.workflowId),
    ).toEqual([
      "repo:proj-skyward:skyward-release",
      "repo:proj-skyward:shared",
    ]);
    expect(
      parseSlashWorkflowAutocomplete("/wf shared", mixed, projects)?.workflows.map(
        (w) => ({ workflowId: w.workflowId, projectId: w.projectId }),
      ),
    ).toEqual([
      { workflowId: "repo:proj-helix:shared", projectId: "proj-helix" },
      { workflowId: "repo:proj-skyward:shared", projectId: "proj-skyward" },
    ]);
    // Two-argument behavior stays identical: project names do not match, so the
    // Skyward-owned "shared" workflow is omitted while the slug match remains.
    expect(
      parseSlashWorkflowAutocomplete("/wf sky", mixed)?.workflows.map(
        (w) => w.workflowId,
      ),
    ).toEqual(["repo:proj-skyward:skyward-release"]);
  });

  it("registers /p and /project only for Workspace Captain with helix: fallback and ranks/strips project autocomplete", () => {
    // Hidden for standard sessions and project-scoped Captain
    const standardCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: false,
      isWorkspaceCaptain: false,
    });
    expect(standardCommands.some((c) => c.localAction === "project")).toBe(false);

    const projectScopedCaptainCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: true,
      isWorkspaceCaptain: false,
    });
    expect(
      projectScopedCaptainCommands.some((c) => c.localAction === "project"),
    ).toBe(false);

    // Registered for Workspace Captain
    const wsCaptainCommands = buildSlashCommands({
      availableCommands: [],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: true,
      isWorkspaceCaptain: true,
    });
    const projectCommands = wsCaptainCommands.filter(
      (c) => c.localAction === "project",
    );
    expect(projectCommands.map((c) => c.name)).toEqual(["p", "project"]);
    expect(projectCommands.every((c) => c.source === "helix")).toBe(true);

    // Conflict fallback to helix:p / helix:project when agent claims them
    const conflictCommands = buildSlashCommands({
      availableCommands: [
        { name: "p", description: "Agent p" },
        { name: "project", description: "Agent project" },
      ],
      configOptions: [],
      hasBtw: false,
      hasNewSession: false,
      isCaptain: true,
      hasProjectTarget: true,
    });
    expect(
      conflictCommands
        .filter((c) => c.localAction === "project")
        .map((c) => c.name),
    ).toEqual(["helix:p", "helix:project"]);
    expect(conflictCommands.find((c) => c.name === "p")?.source).toBe("agent");

    const sampleProjects: Project[] = [
      {
        id: "proj-alpha",
        name: "Alpha Tools",
        description: "",
        instructions: "",
        working_dir: "C:/dev/alpha-tools",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#38bdf8",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "proj-helix",
        name: "Helix",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix-acp",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#f59e0b",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "proj-skyward",
        name: "Skyward Salvage",
        description: "",
        instructions: "",
        working_dir: "/home/dev/repos/skyward-game",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#10b981",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "proj-sub-helix",
        name: "Docs Portal",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix-docs/portal",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    // Ranking: exact > prefix > substring on name/repo > working_dir > fuzzy subsequence
    expect(
      filterProjectsForPicker(sampleProjects, "helix").map((p) => p.id),
    ).toEqual(["proj-helix", "proj-sub-helix"]);
    expect(
      filterProjectsForPicker(sampleProjects, "skyward-game").map((p) => p.id),
    ).toEqual(["proj-skyward"]);
    expect(
      filterProjectsForPicker(sampleProjects, "hlx").map((p) => p.id),
    ).toEqual(["proj-helix"]);

    // Matches bare /p, /p <query>, /project <query>, /helix:p <query>
    expect(
      parseSlashProjectAutocomplete("/p", sampleProjects)?.projects.map(
        (p) => p.id,
      ),
    ).toEqual(["proj-alpha", "proj-helix", "proj-skyward", "proj-sub-helix"]);

    expect(
      parseSlashProjectAutocomplete("/project sky", sampleProjects)?.projects.map(
        (p) => p.id,
      ),
    ).toEqual(["proj-skyward"]);

    expect(
      parseSlashProjectAutocomplete("/helix:p acp", sampleProjects),
    ).toMatchObject({
      commandName: "helix:p",
      query: "acp",
      projects: [sampleProjects[1]],
      token: { start: 0, end: 12, query: "acp" },
    });

    // Mid-message /p token strips cleanly via stripActiveSlashToken while preserving text
    const midPrompt = "Investigate flaky CI /p sky";
    const midMatch = parseSlashProjectAutocomplete(
      midPrompt,
      sampleProjects,
      midPrompt.length,
    );
    expect(midMatch?.projects.map((p) => p.id)).toEqual(["proj-skyward"]);
    expect(stripActiveSlashToken(midPrompt, midMatch!.token)).toEqual({
      nextInput: "Investigate flaky CI ",
      nextCursor: 21,
    });

    // Prepended /p token with trailing prompt text
    const prepended = "/p hel Ship PR #42";
    const prepMatch = parseSlashProjectAutocomplete(prepended, sampleProjects, 6);
    expect(prepMatch?.projects.map((p) => p.id)).toEqual([
      "proj-helix",
      "proj-sub-helix",
    ]);
    expect(stripActiveSlashToken(prepended, prepMatch!.token)).toEqual({
      nextInput: "Ship PR #42",
      nextCursor: 0,
    });

    // Zero collision with other slash commands, @ file mentions, or URLs
    expect(parseSlashProjectAutocomplete("/plan", sampleProjects)).toBeNull();
    expect(parseSlashProjectAutocomplete("/pr 12", sampleProjects)).toBeNull();
    expect(
      parseSlashProjectAutocomplete("Check @src/pages/app.tsx", sampleProjects),
    ).toBeNull();
    expect(
      parseSlashProjectAutocomplete("https://example.com/p/test", sampleProjects),
    ).toBeNull();
  });
});
