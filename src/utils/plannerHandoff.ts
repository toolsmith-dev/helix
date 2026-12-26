import type { IssueDetail, IssueSummary, QueuedTask } from "../types";

export type CaptainPlanPrefillMode = "grill_me" | "spec" | "freeform";

export interface CaptainPlanPrefill {
  requestId: string;
  projectId?: string | null;
  title?: string;
  topic: string;
  starterMode?: CaptainPlanPrefillMode;
}

const MAX_BODY_CHARS = 2400;

let requestSeq = 0;

export function createPlanPrefillRequestId(): string {
  requestSeq += 1;
  return `plan-prefill-${Date.now()}-${requestSeq}`;
}

function truncateText(text: string, maxChars = MAX_BODY_CHARS): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function priorityLabel(priority: number): string {
  if (priority >= 2) return "Urgent";
  if (priority === 1) return "High";
  if (priority < 0) return "Low";
  return "Normal";
}

function isIssueDetail(
  issue: IssueSummary | IssueDetail,
): issue is IssueDetail {
  return "summary" in issue && typeof issue.summary === "object";
}

export interface FormatIssueForPlannerOptions {
  body?: string | null;
  repository?: string | null;
  projectName?: string | null;
}

/**
 * Formats an issue summary or full issue detail into a concise, structured topic
 * suitable for pre-filling the Captain Plan Drawer.
 */
export function formatIssueForPlanner(
  issue: IssueSummary | IssueDetail,
  options?: FormatIssueForPlannerOptions,
): string {
  const summary = isIssueDetail(issue) ? issue.summary : issue;
  const rawBody =
    options?.body !== undefined
      ? options.body
      : isIssueDetail(issue)
        ? issue.body
        : null;

  const keyLabel = (summary.displayKey || `#${summary.key}`).trim();
  const title = (summary.title || "").trim();
  const header = title ? `${keyLabel}: ${title}` : keyLabel;

  const lines: string[] = [header];

  const metaLines: string[] = [];
  const repo = options?.repository?.trim() || options?.projectName?.trim();
  if (repo) {
    metaLines.push(`Repository: ${repo}`);
  }
  if (summary.url?.trim()) {
    metaLines.push(`URL: ${summary.url.trim()}`);
  }
  const labelNames = (summary.labels ?? [])
    .map((l) => l.name?.trim())
    .filter((name): name is string => Boolean(name));
  if (labelNames.length > 0) {
    metaLines.push(`Labels: ${labelNames.join(", ")}`);
  }

  if (metaLines.length > 0) {
    lines.push("", ...metaLines);
  }

  const trimmedBody = rawBody ? truncateText(rawBody) : "";
  if (trimmedBody) {
    lines.push("", trimmedBody);
  }

  return lines.join("\n");
}

export interface FormatTaskForPlannerOptions {
  projectName?: string | null;
}

/**
 * Formats a Task Queue work item into a concise, structured topic
 * suitable for pre-filling the Captain Plan Drawer.
 */
export function formatTaskForPlanner(
  task: QueuedTask,
  options?: FormatTaskForPlannerOptions,
): string {
  const title = (task.title || "").trim() || "Queued Task";
  const lines: string[] = [title];

  const metaParts: string[] = [
    `Priority: ${priorityLabel(task.priority)}`,
    `Status: ${task.status}`,
  ];
  if (options?.projectName?.trim()) {
    metaParts.push(`Project: ${options.projectName.trim()}`);
  }
  if (task.sourceIssueKey?.trim()) {
    metaParts.push(`Issue: ${task.sourceIssueKey.trim()}`);
  }
  if (task.executionMode?.trim()) {
    metaParts.push(`Mode: ${task.executionMode.trim()}`);
  }
  if (task.originPlatform?.trim()) {
    metaParts.push(`Origin: ${task.originPlatform.trim()}`);
  }
  lines.push("", metaParts.join(" · "));

  const trimmedDescription = task.description
    ? truncateText(task.description, 1000)
    : "";
  const trimmedPrompt = task.prompt ? truncateText(task.prompt) : "";

  if (trimmedDescription) {
    lines.push("", trimmedDescription);
  }
  if (trimmedPrompt && trimmedPrompt !== trimmedDescription) {
    lines.push("", `Prompt:\n${trimmedPrompt}`);
  }

  return lines.join("\n");
}

export function buildIssuePlanPrefill(opts: {
  projectId?: string | null;
  issue: IssueSummary | IssueDetail;
  body?: string | null;
  repository?: string | null;
  projectName?: string | null;
  starterMode?: CaptainPlanPrefillMode;
}): CaptainPlanPrefill {
  const summary = isIssueDetail(opts.issue) ? opts.issue.summary : opts.issue;
  const keyLabel = (summary.displayKey || `#${summary.key}`).trim();
  const title = summary.title?.trim()
    ? `${keyLabel}: ${summary.title.trim()}`
    : keyLabel;

  return {
    requestId: createPlanPrefillRequestId(),
    projectId: opts.projectId ?? null,
    title,
    topic: formatIssueForPlanner(opts.issue, {
      body: opts.body,
      repository: opts.repository,
      projectName: opts.projectName,
    }),
    starterMode: opts.starterMode ?? "spec",
  };
}

export function buildTaskPlanPrefill(opts: {
  projectId?: string | null;
  task: QueuedTask;
  projectName?: string | null;
  starterMode?: CaptainPlanPrefillMode;
}): CaptainPlanPrefill {
  return {
    requestId: createPlanPrefillRequestId(),
    projectId: opts.projectId ?? opts.task.projectId ?? null,
    title: opts.task.title?.trim() || undefined,
    topic: formatTaskForPlanner(opts.task, { projectName: opts.projectName }),
    starterMode: opts.starterMode ?? "spec",
  };
}
