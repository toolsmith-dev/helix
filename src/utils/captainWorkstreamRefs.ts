import type {
  CaptainWorkstreamState,
  CaptainWorkstreamSummary,
} from "../types";

export type WorkstreamPickerState =
  | "needs_you"
  | "failed"
  | "running"
  | "queued"
  | "ready"
  | "idle"
  | "merged";

export const WORKSTREAM_PICKER_PRIORITY: Record<WorkstreamPickerState, number> =
  {
    needs_you: 0,
    failed: 1,
    running: 2,
    queued: 3,
    ready: 4,
    idle: 5,
    merged: 6,
  };

export interface CaptainWorkstreamRef {
  sessionId: string;
  title: string;
  state?: WorkstreamPickerState;
  projectId?: string | null;
  projectName?: string | null;
  worktreeBranch?: string | null;
  isProjectCaptain?: boolean;
  workerNodeId?: string | null;
  workerNodeName?: string | null;
  dismissedAt?: string | null;
}

export interface SentWorkstreamBadge {
  sessionId: string;
  title: string;
  projectName?: string;
  worktreeBranch?: string;
  isProjectCaptain?: boolean;
}

export interface ActiveWorkstreamToken {
  start: number;
  end: number;
  query: string;
}

export interface FormatWorkstreamPromptOptions {
  workerNodeNames?: Record<string, string> | Map<string, string>;
}

export interface FilterWorkstreamsForPickerOptions {
  excludeSessionIds?: Iterable<string>;
}

function resolveTeamworkFallbackState(
  teamworkStatus?: string | null,
): CaptainWorkstreamState | null {
  const normalized = teamworkStatus?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "awaiting_approval") return "needs_you";
  if (
    normalized === "planning" ||
    normalized === "running" ||
    normalized === "synthesizing"
  ) {
    return "running";
  }
  if (normalized === "failed" || normalized === "blocked") return "failed";
  return null;
}

function resolveWorkstreamState(
  ws: CaptainWorkstreamSummary,
): CaptainWorkstreamState {
  const teamworkFallback = resolveTeamworkFallbackState(ws.teamworkStatus);
  if (ws.state) {
    if (ws.state === "idle" && teamworkFallback) {
      return teamworkFallback;
    }
    return ws.state;
  }
  if (ws.hasPendingPermission || ws.hasPendingQuestion) {
    return "needs_you";
  }
  if (teamworkFallback === "needs_you") {
    return "needs_you";
  }
  if (ws.isRunning || teamworkFallback === "running") {
    return "running";
  }
  const explicit = ws.workstreamStatus?.trim().toLowerCase();
  if (explicit === "failed" || teamworkFallback === "failed") return "failed";
  if (explicit === "merged") return "merged";
  if (explicit === "ready") return "ready";
  return "idle";
}

export function resolveWorkstreamPickerState(
  ws: CaptainWorkstreamSummary,
): WorkstreamPickerState {
  if (ws.isQueued && !ws.hasPendingPermission && !ws.hasPendingQuestion) {
    return "queued";
  }
  return resolveWorkstreamState(ws);
}

function parseTimestampMs(ts?: string | null): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

export function compareWorkstreamsByPriority(
  a: CaptainWorkstreamSummary,
  b: CaptainWorkstreamSummary,
): number {
  const pa = WORKSTREAM_PICKER_PRIORITY[resolveWorkstreamPickerState(a)];
  const pb = WORKSTREAM_PICKER_PRIORITY[resolveWorkstreamPickerState(b)];
  if (pa !== pb) return pa - pb;
  const timeDiff =
    parseTimestampMs(b.updatedAt || b.createdAt) -
    parseTimestampMs(a.updatedAt || a.createdAt);
  if (timeDiff !== 0) return timeDiff;
  return a.sessionId.localeCompare(b.sessionId);
}

function lookupWorkerNodeName(
  workerNodeId: string | null | undefined,
  workerNodeNames?: Record<string, string> | Map<string, string>,
): string | null {
  if (!workerNodeId || !workerNodeNames) return null;
  const raw =
    workerNodeNames instanceof Map
      ? workerNodeNames.get(workerNodeId)
      : workerNodeNames[workerNodeId];
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

export function toWorkstreamRef(
  ws: CaptainWorkstreamSummary,
  options?: { workerNodeName?: string | null },
): CaptainWorkstreamRef {
  return {
    sessionId: ws.sessionId,
    title: ws.title,
    state: resolveWorkstreamPickerState(ws),
    projectId: ws.projectId ?? null,
    projectName: ws.projectName ?? null,
    worktreeBranch: ws.worktreeBranch ?? null,
    isProjectCaptain: Boolean(ws.isProjectCaptain),
    workerNodeId: ws.workerNodeId ?? null,
    workerNodeName: options?.workerNodeName?.trim() || null,
    dismissedAt: ws.dismissedAt ?? null,
  };
}

export function toSentWorkstreamBadge(
  ws: CaptainWorkstreamRef | CaptainWorkstreamSummary,
): SentWorkstreamBadge {
  const badge: SentWorkstreamBadge = {
    sessionId: ws.sessionId,
    title: ws.title.trim() || ws.sessionId,
  };
  const projectName = ws.projectName?.trim();
  if (projectName) {
    badge.projectName = projectName;
  }
  const worktreeBranch = ws.worktreeBranch?.trim();
  if (worktreeBranch) {
    badge.worktreeBranch = worktreeBranch;
  }
  if (ws.isProjectCaptain) {
    badge.isProjectCaptain = true;
  }
  return badge;
}

/**
 * Format a workstream reference for copying to the clipboard.
 * Format: `Workstream "<title>" (session_id: <sessionId>)`
 */
export function formatWorkstreamClipboardRef(
  ws: Pick<CaptainWorkstreamRef, "sessionId" | "title">,
): string {
  const title = ws.title.trim() || ws.sessionId;
  return `Workstream "${title}" (session_id: ${ws.sessionId})`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Build a `<referenced_workstreams>` XML context block to prepend to the outbound
 * Captain prompt. Each reference is enriched with live state/metadata from
 * `liveWorkstreams` when available, falling back to the chip snapshot if the
 * workstream was dismissed or removed.
 */
export function formatWorkstreamPromptContext(
  refs: CaptainWorkstreamRef[],
  liveWorkstreams: CaptainWorkstreamSummary[] = [],
  options?: FormatWorkstreamPromptOptions,
): string {
  if (refs.length === 0) return "";

  const liveById = new Map<string, CaptainWorkstreamSummary>();
  for (const ws of liveWorkstreams) {
    liveById.set(ws.sessionId, ws);
  }

  const seen = new Set<string>();
  const lines: string[] = [];

  for (const ref of refs) {
    const sessionId = ref.sessionId.trim();
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);

    const live = liveById.get(sessionId);
    const title = live?.title?.trim() || ref.title.trim() || sessionId;
    const state = live ? resolveWorkstreamPickerState(live) : ref.state;
    const projectName = (live?.projectName ?? ref.projectName)?.trim() || null;
    const worktreeBranch =
      (live?.worktreeBranch ?? ref.worktreeBranch)?.trim() || null;
    const isProjectCaptain = Boolean(
      live?.isProjectCaptain ?? ref.isProjectCaptain,
    );
    const workerNodeId = live?.workerNodeId ?? ref.workerNodeId ?? null;
    const workerNodeName =
      lookupWorkerNodeName(workerNodeId, options?.workerNodeNames) ??
      ref.workerNodeName?.trim() ??
      null;

    const attrs: string[] = [
      `session_id="${escapeXmlAttr(sessionId)}"`,
      `title="${escapeXmlAttr(title)}"`,
    ];
    if (state) {
      attrs.push(`state="${escapeXmlAttr(state)}"`);
    }
    if (projectName) {
      attrs.push(`project_name="${escapeXmlAttr(projectName)}"`);
    }
    if (worktreeBranch) {
      attrs.push(`worktree_branch="${escapeXmlAttr(worktreeBranch)}"`);
    }
    if (isProjectCaptain) {
      attrs.push(`is_project_captain="true"`);
    }
    if (workerNodeName) {
      attrs.push(`worker_node_name="${escapeXmlAttr(workerNodeName)}"`);
    }

    lines.push(`<workstream ${attrs.join(" ")} />`);
  }

  if (lines.length === 0) return "";

  return [
    "<referenced_workstreams>",
    "The user explicitly referenced the following workstream(s) in this message. Use their session_id(s) when inspecting status, logs, or taking action:",
    ...lines,
    "</referenced_workstreams>",
  ].join("\n");
}

export function prependWorkstreamPromptContext(
  prompt: string,
  refs: CaptainWorkstreamRef[],
  liveWorkstreams: CaptainWorkstreamSummary[] = [],
  options?: FormatWorkstreamPromptOptions,
): string {
  const context = formatWorkstreamPromptContext(refs, liveWorkstreams, options);
  if (!context) return prompt;
  const trimmedPrompt = prompt.trim();
  return trimmedPrompt ? `${context}\n\n${trimmedPrompt}` : context;
}

/**
 * Detect an active `#workstream` mention token at the cursor position.
 * Only triggers at start-of-input or immediately after whitespace so mid-word
 * hashes (`PR#123`), URL fragments (`https://example.com#section`), Markdown
 * headings (`## Title`), and other trigger sigils (`@`, `!`, `$`) never collide.
 */
export function findActiveWorkstreamToken(
  input: string,
  cursorPos: number,
): ActiveWorkstreamToken | null {
  if (cursorPos <= 0 || cursorPos > input.length) return null;
  const beforeCursor = input.slice(0, cursorPos);
  const match = beforeCursor.match(/(?:^|\s)#([^\s#@!$]*)$/);
  if (!match) return null;
  const query = match[1];
  const hashIndex = cursorPos - query.length - 1;
  if (hashIndex < 0 || input[hashIndex] !== "#") return null;
  return {
    start: hashIndex,
    end: cursorPos,
    query,
  };
}

export function stripActiveWorkstreamToken(
  input: string,
  token: ActiveWorkstreamToken,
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
 * Filter and sort workstreams for the `#` and `/ws` pickers.
 * - Empty query: active (non-dismissed) workstreams only, sorted by drawer
 *   priority (`needs_you` -> `failed` -> `running` -> `queued` -> `ready` ->
 *   `idle` -> `merged`) then recency.
 * - Non-empty query: matches `title`, `projectName`, `worktreeBranch`, or
 *   `sessionId` prefix across both active and dismissed/archived workstreams,
 *   keeping active matches ahead of dismissed matches.
 */
export function filterWorkstreamsForPicker(
  workstreams: CaptainWorkstreamSummary[],
  rawQuery: string,
  options?: FilterWorkstreamsForPickerOptions,
): CaptainWorkstreamSummary[] {
  const excluded = options?.excludeSessionIds
    ? new Set(options.excludeSessionIds)
    : null;
  const query = rawQuery.trim().toLowerCase();

  if (!query) {
    return workstreams
      .filter((ws) => !ws.dismissedAt && (!excluded || !excluded.has(ws.sessionId)))
      .sort(compareWorkstreamsByPriority);
  }

  const activeMatches: CaptainWorkstreamSummary[] = [];
  const dismissedMatches: CaptainWorkstreamSummary[] = [];

  for (const ws of workstreams) {
    if (excluded && excluded.has(ws.sessionId)) continue;
    const title = ws.title.toLowerCase();
    const projectName = (ws.projectName ?? "").toLowerCase();
    const branch = (ws.worktreeBranch ?? "").toLowerCase();
    const sessionId = ws.sessionId.toLowerCase();

    const matches =
      title.includes(query) ||
      projectName.includes(query) ||
      branch.includes(query) ||
      sessionId.startsWith(query);

    if (!matches) continue;

    if (ws.dismissedAt) {
      dismissedMatches.push(ws);
    } else {
      activeMatches.push(ws);
    }
  }

  activeMatches.sort(compareWorkstreamsByPriority);
  dismissedMatches.sort(compareWorkstreamsByPriority);

  return [...activeMatches, ...dismissedMatches];
}
