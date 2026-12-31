import type {
  AcpListedSession,
  AgentSkill,
  AvailableCommand,
  CaptainWorkstreamSummary,
  ConfigOptionChoice,
  IssueSummary,
  Project,
  PullRequestSummary,
  Session,
  SessionConfigOption,
  WorkflowSummary,
} from "../types";
import { filterWorkstreamsForPicker } from "./captainWorkstreamRefs";
import { filterWorkflowsForPicker } from "./workflowComposer";

export type SlashCommandSource = "config" | "helix" | "agent" | "skill";

export interface SlashCommandItem extends AvailableCommand {
  source: SlashCommandSource;
  configOptionId?: string;
  localAction?:
    | "browse"
    | "btw"
    | "rename"
    | "new"
    | "copy"
    | "resume"
    | "team"
    | "workflow"
    | "link"
    | "pr"
    | "workstream"
    | "project";
}

export interface SlashArgMatch {
  commandName: string;
  configOption: SessionConfigOption;
  query: string;
  choices: ConfigOptionChoice[];
}

const THOUGHT_OPTION_IDS = new Set([
  "thinking",
  "effort",
  "thought_level",
  "reasoning_effort",
]);

function isModelOption(opt: SessionConfigOption): boolean {
  return opt.category === "model" || opt.id.toLowerCase() === "model";
}

function isModeOption(opt: SessionConfigOption): boolean {
  return opt.category === "mode" || opt.id.toLowerCase() === "mode";
}

function isThoughtOption(opt: SessionConfigOption): boolean {
  return (
    opt.category === "thought_level" ||
    THOUGHT_OPTION_IDS.has(opt.id.toLowerCase())
  );
}

export function resolveConfigOptionForCommand(
  commandName: string,
  configOptions: SessionConfigOption[],
): SessionConfigOption | null {
  const name = commandName.trim().toLowerCase();
  if (!name) return null;

  if (name === "model" || name === "switch") {
    return configOptions.find(isModelOption) ?? null;
  }
  if (name === "mode") {
    return configOptions.find(isModeOption) ?? null;
  }
  if (name === "effort" || name === "thinking" || name === "thought_level") {
    return configOptions.find(isThoughtOption) ?? null;
  }

  return configOptions.find((opt) => opt.id.toLowerCase() === name) ?? null;
}

export function filterConfigChoices(
  option: SessionConfigOption,
  rawQuery: string,
): ConfigOptionChoice[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return option.options;

  const ranked: Array<{ choice: ConfigOptionChoice; rank: number; index: number }> = [];

  option.options.forEach((choice, index) => {
    const val = choice.value.toLowerCase();
    const name = choice.name.toLowerCase();
    const slashIdx = val.lastIndexOf("/");
    const tail = slashIdx >= 0 ? val.slice(slashIdx + 1) : val;

    const candidates = [val, name, tail];
    let rank: number | null = null;

    if (candidates.some((c) => c === query)) {
      rank = 0;
    } else if (candidates.some((c) => c.startsWith(query))) {
      rank = 1;
    } else if (candidates.some((c) => c.includes(query))) {
      rank = 2;
    }

    if (rank !== null) {
      ranked.push({ choice, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((r) => r.choice);
}

export function matchConfigChoice(
  option: SessionConfigOption,
  rawQuery: string,
): ConfigOptionChoice | null {
  if (!rawQuery.trim()) return null;
  return filterConfigChoices(option, rawQuery)[0] ?? null;
}

export function buildSlashCommands(params: {
  availableCommands: AvailableCommand[];
  configOptions: SessionConfigOption[];
  hasBtw: boolean;
  hasNewSession: boolean;
  hasResume?: boolean;
  hasSourceControl?: boolean;
  hasWorkflows?: boolean;
  isCaptain?: boolean;
  isWorkspaceCaptain?: boolean;
  hasProjectTarget?: boolean;
  projectCommandDescription?: string;
  projectAliasDescription?: string;
  agentSkills?: AgentSkill[];
}): SlashCommandItem[] {
  const {
    availableCommands,
    configOptions,
    hasBtw,
    hasNewSession,
    hasResume = false,
    hasSourceControl = false,
    hasWorkflows = true,
    isCaptain = false,
    isWorkspaceCaptain = false,
    hasProjectTarget,
    projectCommandDescription = "Target a workspace project for this message",
    projectAliasDescription = "Target a workspace project for this message (alias for /p)",
    agentSkills = [],
  } = params;
  const enableProjectTarget = Boolean(hasProjectTarget ?? isWorkspaceCaptain);
  const agentNames = new Set(
    availableCommands.map((cmd) => cmd.name.toLowerCase()),
  );
  const claimed = new Set<string>();

  const configItems: SlashCommandItem[] = [];
  for (const opt of configOptions) {
    const activeChoice = opt.options.find((c) => c.value === opt.currentValue);
    const activeLabel = activeChoice?.name ?? opt.currentValue;

    let name: string;
    let inputHint: string;
    let description: string;

    if (isModelOption(opt)) {
      name = "model";
      inputHint = "[model]";
      description = `Switch model (current: ${activeLabel})`;
    } else if (isModeOption(opt)) {
      name = "mode";
      inputHint = "[mode]";
      description = `Switch mode (current: ${activeLabel})`;
    } else if (isThoughtOption(opt)) {
      name = agentNames.has("effort") ? "effort" : "thinking";
      inputHint = "[level]";
      description = `Set ${opt.name.toLowerCase()} (current: ${activeLabel})`;
    } else {
      name = opt.id;
      inputHint = "[value]";
      description = `Set ${opt.name.toLowerCase()} (current: ${activeLabel})`;
    }

    const lower = name.toLowerCase();
    if (claimed.has(lower)) continue;
    claimed.add(lower);

    configItems.push({
      name,
      description,
      inputHint,
      source: "config",
      configOptionId: opt.id,
    });
  }

  const helixItems: SlashCommandItem[] = [];

  const browseName = agentNames.has("browse") ? "helix:browse" : "browse";
  claimed.add(browseName.toLowerCase());
  helixItems.push({
    name: browseName,
    description: "Open URL in integrated browser (<url>)",
    source: "helix",
    localAction: "browse",
  });

  if (hasBtw) {
    const btwName = agentNames.has("btw") ? "helix:btw" : "btw";
    claimed.add(btwName.toLowerCase());
    helixItems.push({
      name: btwName,
      description:
        "Ask a quick question in a new side session without interrupting this chat (<question>)",
      source: "helix",
      localAction: "btw",
    });
  }

  claimed.add("rename");
  helixItems.push({
    name: "rename",
    description: "Rename this session (<title>)",
    inputHint: "[title]",
    source: "helix",
    localAction: "rename",
  });

  if (hasNewSession) {
    const newName = agentNames.has("new") ? "helix:new" : "new";
    claimed.add(newName.toLowerCase());
    helixItems.push({
      name: newName,
      description: "Start a new session",
      source: "helix",
      localAction: "new",
    });

    const clearName = agentNames.has("clear") ? "helix:clear" : "clear";
    claimed.add(clearName.toLowerCase());
    helixItems.push({
      name: clearName,
      description: "Start a fresh session (alias for /new)",
      source: "helix",
      localAction: "new",
    });
  }

  const copyName = agentNames.has("copy") ? "helix:copy" : "copy";
  claimed.add(copyName.toLowerCase());
  helixItems.push({
    name: copyName,
    description: "Copy the last assistant reply",
    source: "helix",
    localAction: "copy",
  });

  if (hasResume) {
    claimed.add("resume");
    helixItems.push({
      name: "resume",
      description: "Resume a previous session ([query])",
      inputHint: "[session]",
      source: "helix",
      localAction: "resume",
    });
  }

  const teamName = agentNames.has("team") ? "helix:team" : "team";
  claimed.add(teamName.toLowerCase());
  helixItems.push({
    name: teamName,
    description: "Enable agent teamwork & open role roster",
    inputHint: "[goal]",
    source: "helix",
    localAction: "team",
  });

  if (hasWorkflows !== false) {
    const wfName = agentNames.has("wf") ? "helix:wf" : "wf";
    claimed.add(wfName.toLowerCase());
    helixItems.push({
      name: wfName,
      description: "Attach a workflow pipeline to this message",
      inputHint: "[workflow]",
      source: "helix",
      localAction: "workflow",
    });

    const workflowName = agentNames.has("workflow")
      ? "helix:workflow"
      : "workflow";
    claimed.add(workflowName.toLowerCase());
    helixItems.push({
      name: workflowName,
      description: "Attach a workflow pipeline to this message (alias for /wf)",
      inputHint: "[workflow]",
      source: "helix",
      localAction: "workflow",
    });
  }

  if (hasSourceControl) {
    const linkName = agentNames.has("link") ? "helix:link" : "link";
    claimed.add(linkName.toLowerCase());
    helixItems.push({
      name: linkName,
      description: "Link a GitHub/ADO issue or PR to this session",
      inputHint: "[#key or title]",
      source: "helix",
      localAction: "link",
    });

    const prName = agentNames.has("pr") ? "helix:pr" : "pr";
    claimed.add(prName.toLowerCase());
    helixItems.push({
      name: prName,
      description: "Create a pull request from this session's branch",
      inputHint: "[title]",
      source: "helix",
      localAction: "pr",
    });
  }

  if (isCaptain) {
    const wsName = agentNames.has("ws") ? "helix:ws" : "ws";
    claimed.add(wsName.toLowerCase());
    helixItems.push({
      name: wsName,
      description: "Reference a Captain workstream in this message",
      inputHint: "[workstream]",
      source: "helix",
      localAction: "workstream",
    });

    const workstreamName = agentNames.has("workstream")
      ? "helix:workstream"
      : "workstream";
    claimed.add(workstreamName.toLowerCase());
    helixItems.push({
      name: workstreamName,
      description: "Reference a Captain workstream in this message (alias for /ws)",
      inputHint: "[workstream]",
      source: "helix",
      localAction: "workstream",
    });
  }

  if (enableProjectTarget) {
    const pName = agentNames.has("p") ? "helix:p" : "p";
    claimed.add(pName.toLowerCase());
    helixItems.push({
      name: pName,
      description: projectCommandDescription,
      inputHint: "[project]",
      source: "helix",
      localAction: "project",
    });

    const projectName = agentNames.has("project")
      ? "helix:project"
      : "project";
    claimed.add(projectName.toLowerCase());
    helixItems.push({
      name: projectName,
      description: projectAliasDescription,
      inputHint: "[project]",
      source: "helix",
      localAction: "project",
    });
  }

  const knownSkillNames = new Set(
    agentSkills.map((skill) => skill.name.toLowerCase()),
  );

  const agentItems: SlashCommandItem[] = [];
  for (const cmd of availableCommands) {
    const lower = cmd.name.toLowerCase();
    if (claimed.has(lower)) continue;
    // Filter out agent-advertised skills from `/` since skills have their own `$` picker
    if (knownSkillNames.has(lower)) continue;
    if (resolveConfigOptionForCommand(cmd.name, configOptions) !== null) {
      continue;
    }
    claimed.add(lower);
    agentItems.push({
      ...cmd,
      source: "agent",
    });
  }

  return [...agentItems, ...configItems, ...helixItems];
}

export function parseSlashArgAutocomplete(
  input: string,
  configOptions: SessionConfigOption[],
): SlashArgMatch | null {
  const match = input.match(/^\/([a-zA-Z0-9:_-]+)\s+(.*)$/);
  if (!match) return null;

  const commandName = match[1];
  const query = match[2];
  const configOption = resolveConfigOptionForCommand(
    commandName,
    configOptions,
  );
  if (!configOption) return null;

  return {
    commandName,
    configOption,
    query,
    choices: filterConfigChoices(configOption, query),
  };
}

export function filterResumeSessions(
  sessions: Session[],
  currentSessionId: string,
  rawQuery: string,
): Session[] {
  const others = sessions
    .filter((s) => s.id !== currentSessionId)
    .sort((a, b) => {
      const aTime = a.updated_at || a.created_at || "";
      const bTime = b.updated_at || b.created_at || "";
      return bTime.localeCompare(aTime);
    });

  const query = rawQuery.trim().toLowerCase();
  if (!query) return others;

  const ranked: Array<{ session: Session; rank: number; index: number }> = [];
  others.forEach((session, index) => {
    const title = session.title.toLowerCase();
    const id = session.id.toLowerCase();
    let rank: number | null = null;
    if (title === query || id === query) {
      rank = 0;
    } else if (title.startsWith(query) || id.startsWith(query)) {
      rank = 1;
    } else if (title.includes(query) || id.includes(query)) {
      rank = 2;
    }
    if (rank !== null) {
      ranked.push({ session, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((r) => r.session);
}

export type ResumeTarget =
  | {
      kind: "helix";
      id: string;
      title: string;
      updatedAt: string;
      session: Session;
    }
  | {
      kind: "external";
      id: string;
      title: string;
      updatedAt: string;
      acpSession: AcpListedSession;
      cwdLabel: string;
    };

function pathBasename(rawPath: string): string {
  const normalized = rawPath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const idx = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function formatExternalSessionTitle(s: AcpListedSession): string {
  const trimmed = s.title?.trim();
  if (trimmed) return trimmed;
  const base = pathBasename(s.cwd);
  const shortId = s.sessionId.slice(0, 8);
  if (base && shortId) return `${base} (${shortId})`;
  if (base) return base;
  return shortId ? `Session ${shortId}` : "External session";
}

export function filterResumeTargets(
  sessions: Session[],
  externalSessions: AcpListedSession[],
  currentSessionId: string,
  rawQuery: string,
): ResumeTarget[] {
  const knownAcpIds = new Set(
    sessions
      .map((s) => s.acp_session_id?.trim())
      .filter((id): id is string => Boolean(id)),
  );

  const helixTargets: ResumeTarget[] = sessions
    .filter((s) => s.id !== currentSessionId)
    .map((session) => ({
      kind: "helix",
      id: session.id,
      title: session.title,
      updatedAt: session.updated_at || session.created_at || "",
      session,
    }));

  const externalTargets: ResumeTarget[] = externalSessions
    .filter((s) => s.sessionId && !knownAcpIds.has(s.sessionId))
    .map((acpSession) => ({
      kind: "external",
      id: acpSession.sessionId,
      title: formatExternalSessionTitle(acpSession),
      updatedAt: acpSession.updatedAt || "",
      acpSession,
      cwdLabel: pathBasename(acpSession.cwd) || acpSession.cwd,
    }));

  const combined = [...helixTargets, ...externalTargets].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );

  const query = rawQuery.trim().toLowerCase();
  if (!query) return combined;

  const ranked: Array<{ target: ResumeTarget; rank: number; index: number }> = [];
  combined.forEach((target, index) => {
    const title = target.title.toLowerCase();
    const id = target.id.toLowerCase();
    const cwd =
      target.kind === "external" ? target.acpSession.cwd.toLowerCase() : "";
    let rank: number | null = null;
    if (title === query || id === query) {
      rank = 0;
    } else if (title.startsWith(query) || id.startsWith(query)) {
      rank = 1;
    } else if (
      title.includes(query) ||
      id.includes(query) ||
      (cwd && cwd.includes(query))
    ) {
      rank = 2;
    }
    if (rank !== null) {
      ranked.push({ target, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((r) => r.target);
}

export function parseSlashResumeAutocomplete(
  input: string,
  sessions: Session[],
  currentSessionId: string,
  externalSessions: AcpListedSession[] = [],
): { query: string; targets: ResumeTarget[] } | null {
  const match = input.match(/^\/resume\s+(.*)$/i);
  if (!match) return null;

  return {
    query: match[1],
    targets: filterResumeTargets(
      sessions,
      externalSessions,
      currentSessionId,
      match[1],
    ),
  };
}

export interface LinkableSourceControlItem {
  kind: "issue" | "pull_request";
  key: string;
  displayKey: string;
  title: string;
  url: string;
  state: string;
  provider: string;
}

export function buildLinkableSourceControlItems(
  issues: IssueSummary[],
  pullRequests: PullRequestSummary[],
): LinkableSourceControlItem[] {
  const issueItems: LinkableSourceControlItem[] = issues.map((issue) => ({
    kind: "issue",
    key: issue.key,
    displayKey: issue.displayKey || `#${issue.key}`,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    provider: issue.provider,
  }));

  const prItems: LinkableSourceControlItem[] = pullRequests.map((pr) => ({
    kind: "pull_request",
    key: String(pr.number),
    displayKey: `PR #${pr.number}`,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    provider: pr.provider,
  }));

  return [...issueItems, ...prItems];
}

export function filterLinkableSourceControlItems(
  items: LinkableSourceControlItem[],
  rawQuery: string,
): LinkableSourceControlItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return items;

  const stripped = query.replace(/^pr\s*/i, "").replace(/^#/, "").trim();
  const wantsPr = /^pr\b/i.test(query);

  const ranked: Array<{
    item: LinkableSourceControlItem;
    rank: number;
    index: number;
  }> = [];

  items.forEach((item, index) => {
    const keyLower = item.key.toLowerCase();
    const displayLower = item.displayKey.toLowerCase();
    const titleLower = item.title.toLowerCase();

    if (wantsPr && item.kind !== "pull_request" && !titleLower.includes(query)) {
      return;
    }

    let rank: number | null = null;
    if (
      keyLower === query ||
      displayLower === query ||
      (stripped && keyLower === stripped)
    ) {
      rank = 0;
    } else if (
      displayLower.startsWith(query) ||
      keyLower.startsWith(query) ||
      (stripped && keyLower.startsWith(stripped)) ||
      titleLower.startsWith(query)
    ) {
      rank = 1;
    } else if (
      titleLower.includes(query) ||
      displayLower.includes(query) ||
      keyLower.includes(query) ||
      (stripped && (keyLower.includes(stripped) || titleLower.includes(stripped)))
    ) {
      rank = 2;
    }

    if (rank !== null) {
      ranked.push({ item, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((r) => r.item);
}

export function parseSlashLinkAutocomplete(
  input: string,
  items: LinkableSourceControlItem[],
): { commandName: string; query: string; items: LinkableSourceControlItem[] } | null {
  const match = input.match(/^\/((?:helix:)?link)\s+(.*)$/i);
  if (!match) return null;

  return {
    commandName: match[1],
    query: match[2],
    items: filterLinkableSourceControlItems(items, match[2]),
  };
}

export function parseSlashWorkstreamAutocomplete(
  input: string,
  workstreams: CaptainWorkstreamSummary[],
  options?: { excludeSessionIds?: Iterable<string> },
): {
  commandName: string;
  query: string;
  workstreams: CaptainWorkstreamSummary[];
} | null {
  const match = input.match(/^\/((?:helix:)?(?:ws|workstream))\s+(.*)$/i);
  if (!match) return null;

  return {
    commandName: match[1],
    query: match[2],
    workstreams: filterWorkstreamsForPicker(workstreams, match[2], options),
  };
}

export interface SlashWorkflowMatch {
  commandName: string;
  query: string;
  workflows: WorkflowSummary[];
}

export function parseSlashWorkflowAutocomplete(
  input: string,
  workflows: WorkflowSummary[],
  projects?: Project[] | null,
): SlashWorkflowMatch | null {
  const match = input.match(/^\/((?:helix:)?(?:wf|workflow))(?:\s+(.*))?$/i);
  if (!match) return null;

  const query = match[2] ?? "";
  return {
    commandName: match[1],
    query,
    workflows: filterWorkflowsForPicker(workflows, query, projects),
  };
}

function isFuzzySubsequence(needle: string, haystack: string): boolean {
  if (!needle || !haystack) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      ni++;
    }
  }
  return ni === needle.length;
}

export function filterProjectsForPicker(
  projects: Project[],
  rawQuery: string,
): Project[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return projects;

  const queryTokens = query.split(/\s+/).filter(Boolean);
  const ranked: Array<{ project: Project; rank: number; index: number }> = [];

  projects.forEach((project, index) => {
    const name = project.name.toLowerCase();
    const workingDir = (project.working_dir ?? "").toLowerCase();
    const repoBase = pathBasename(project.working_dir ?? "").toLowerCase();

    let rank: number | null = null;
    if (
      name === query ||
      (repoBase && repoBase === query) ||
      (workingDir && workingDir === query)
    ) {
      rank = 0;
    } else if (
      name.startsWith(query) ||
      (repoBase && repoBase.startsWith(query))
    ) {
      rank = 1;
    } else if (
      name.includes(query) ||
      (repoBase && repoBase.includes(query))
    ) {
      rank = 2;
    } else if (workingDir && workingDir.includes(query)) {
      rank = 3;
    } else if (
      queryTokens.length > 1 &&
      queryTokens.every(
        (tok) =>
          name.includes(tok) ||
          (repoBase && repoBase.includes(tok)) ||
          (workingDir && workingDir.includes(tok)),
      )
    ) {
      rank = 3;
    } else if (
      isFuzzySubsequence(query, name) ||
      (repoBase && isFuzzySubsequence(query, repoBase))
    ) {
      rank = 4;
    }

    if (rank !== null) {
      ranked.push({ project, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((r) => r.project);
}

export interface SlashProjectMatch {
  commandName: string;
  query: string;
  projects: Project[];
  token: ActiveSlashToken;
}

/**
 * Parse `/p`, `/project`, `/helix:p`, or `/helix:project` with an optional query
 * at start-of-input or after whitespace so Workspace Captain users can target a
 * project from anywhere in the composer without colliding with `@` file mentions
 * or URLs/paths.
 */
export function parseSlashProjectAutocomplete(
  input: string,
  projects: Project[],
  cursorPos: number = input.length,
): SlashProjectMatch | null {
  if (cursorPos <= 0 || cursorPos > input.length) return null;
  const beforeCursor = input.slice(0, cursorPos);
  const match = beforeCursor.match(
    /(?:^|\s)\/((?:helix:)?(?:p|project))(?:\s+([^\r\n]*))?$/i,
  );
  if (!match) return null;

  const fullMatch = match[0];
  const leadingOffset = fullMatch.startsWith("/") ? 0 : 1;
  const start = (match.index ?? 0) + leadingOffset;
  if (start < 0 || input[start] !== "/") return null;

  const commandName = match[1];
  const query = match[2] ?? "";
  return {
    commandName,
    query,
    projects: filterProjectsForPicker(projects, query),
    token: {
      start,
      end: cursorPos,
      query,
    },
  };
}

export interface ActiveSlashToken {
  start: number;
  end: number;
  query: string;
}

/**
 * Detect an active `/command` token at the cursor position.
 * Works both on an empty input and when prepending/inserting `/` into existing text
 * (only triggers at start-of-input or immediately after whitespace so URLs/paths don't trigger it).
 */
export function findActiveSlashToken(
  input: string,
  cursorPos: number,
): ActiveSlashToken | null {
  if (cursorPos <= 0 || cursorPos > input.length) return null;
  const beforeCursor = input.slice(0, cursorPos);
  const match = beforeCursor.match(/(?:^|\s)\/([a-zA-Z0-9:_-]*)$/);
  if (!match) return null;
  const query = match[1];
  const slashIndex = cursorPos - query.length - 1;
  if (slashIndex < 0 || input[slashIndex] !== "/") return null;
  return {
    start: slashIndex,
    end: cursorPos,
    query,
  };
}

export function stripActiveSlashToken(
  input: string,
  token: ActiveSlashToken,
): { nextInput: string; nextCursor: number } {
  const before = input.slice(0, token.start);
  const after = input.slice(token.end);
  if (before.endsWith(" ") && after.startsWith(" ")) {
    return {
      nextInput: `${before}${after.slice(1)}`,
      nextCursor: before.length,
    };
  }
  if (!before && after.startsWith(" ")) {
    return {
      nextInput: after.slice(1),
      nextCursor: 0,
    };
  }
  return {
    nextInput: `${before}${after}`,
    nextCursor: before.length,
  };
}

/**
 * Resolve an agent slash command invocation from either an attached composer chip
 * or an inline leading `/command [args]` typed directly into the composer.
 */
export function resolveAgentSlashCommandInvocation(
  attachedCommand: SlashCommandItem | null,
  rawText: string,
  agentCommands: SlashCommandItem[],
): { command: SlashCommandItem | null; remainingText: string } {
  const trimmed = rawText.trim();
  if (attachedCommand) {
    return { command: attachedCommand, remainingText: trimmed };
  }

  const leading = trimmed.match(/^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/);
  if (leading) {
    const [, rawName, rest = ""] = leading;
    const matched = agentCommands.find(
      (c) => c.source === "agent" && c.name.toLowerCase() === rawName.toLowerCase(),
    );
    if (matched) {
      return { command: matched, remainingText: rest.trim() };
    }
  }

  return { command: null, remainingText: trimmed };
}
