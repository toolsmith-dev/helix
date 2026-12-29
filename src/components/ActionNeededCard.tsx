import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  Send,
  Shield,
  ShieldAlert,
  Terminal,
  Users,
  X,
  XCircle,
} from "lucide-react";
import {
  answerSessionQuestion,
  approveQueuedTask,
  cancelQueuedTask,
  dismissInboxActionItem,
  dismissNotification,
  markNotificationRead,
  replyToNotification,
  resolvePermissionAction,
  resolveWorkflowGate,
  respondPermission,
  resumeTeamworkRun,
  retryTeamworkTask,
  snoozeSession,
} from "../api";
import type {
  ActionNeededItem,
  AgentNotificationActionPayload,
  InboxSummary,
  PendingPermissionActionPayload,
  PendingQuestionActionPayload,
  PermissionDecision,
  PermissionRequestEvent,
  Project,
  ProjectActivitySummary,
  ProjectHealthState,
  TaskNeedsReviewActionPayload,
  TeamworkBlockedActionPayload,
  WorkflowApprovalGateActionPayload,
  WorkflowGateArtifactPreview,
  WorkflowGateDecision,
  WorkflowGateSummaryPill,
} from "../types";
import { cn } from "../lib/utils";
import { markActedCaptainCard } from "../utils/actedCaptainCards";
import { stripMarkdownToPlainText } from "../utils/stripMarkdown";
import MarkdownMessage from "./MarkdownMessage";
import { computeSnoozePresetIso, formatRelativeTime } from "./ProjectSidebar";
import OriginPlatformBadge, { getOriginPlatform } from "./OriginPlatformBadge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export const DISMISSED_ACTION_ITEMS_KEY = "helix_dismissed_action_items";
export const DISMISSED_ACTION_ITEMS_EVENT =
  "helix-dismissed-action-items-changed";

export function loadDismissedActionItemIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_ACTION_ITEMS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

export function saveDismissedActionItemIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    const trimmed = Array.from(ids).slice(-200);
    window.localStorage.setItem(
      DISMISSED_ACTION_ITEMS_KEY,
      JSON.stringify(trimmed),
    );
    window.dispatchEvent(new CustomEvent(DISMISSED_ACTION_ITEMS_EVENT));
  } catch {
    // ignore storage errors
  }
}

export function subscribeDismissedActionItemIds(
  onChange: (ids: Set<string>) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => onChange(loadDismissedActionItemIds());
  const storageHandler = (e: StorageEvent) => {
    if (e.key === DISMISSED_ACTION_ITEMS_KEY) handler();
  };
  window.addEventListener(DISMISSED_ACTION_ITEMS_EVENT, handler);
  window.addEventListener("storage", storageHandler);
  return () => {
    window.removeEventListener(DISMISSED_ACTION_ITEMS_EVENT, handler);
    window.removeEventListener("storage", storageHandler);
  };
}

/**
 * Remove dismissed IDs that are no longer present in the full active Action Needed
 * list from the backend, so deterministic IDs (`teamwork:<taskId>`, `task_review:<taskId>`)
 * are not suppressed forever if the same task later fails or needs review again.
 */
export function pruneDismissedActionItemIds(
  activeIds: Iterable<string>,
): Set<string> {
  const current = loadDismissedActionItemIds();
  if (current.size === 0) return current;
  const activeSet = new Set(activeIds);
  const next = new Set<string>();
  let changed = false;
  for (const id of current) {
    if (activeSet.has(id)) {
      next.add(id);
    } else {
      changed = true;
    }
  }
  if (changed) {
    saveDismissedActionItemIds(next);
  }
  return next;
}

const pendingDismissActionItemIds = new Set<string>();

function areStringSetsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

/**
 * Sync local dismissed action-item IDs from the authoritative backend list
 * (SQLite) while preserving any in-flight optimistic dismissals.
 */
export function syncDismissedActionItemIds(
  backendIds: Iterable<string>,
): Set<string> {
  const next = new Set<string>();
  for (const id of backendIds) {
    if (typeof id === "string" && id.trim().length > 0) {
      next.add(id);
    }
  }
  for (const pendingId of pendingDismissActionItemIds) {
    next.add(pendingId);
  }
  const current = loadDismissedActionItemIds();
  if (!areStringSetsEqual(current, next)) {
    saveDismissedActionItemIds(next);
  }
  return next;
}

/**
 * Hydrate dismissed action-item IDs from an authoritative `InboxSummary`
 * payload when `dismissedActionItemIds` is provided by the backend, falling
 * back to `pruneDismissedActionItemIds` for older/mocked responses.
 */
export function syncDismissedActionItemIdsFromSummary(
  summary: Pick<InboxSummary, "actionNeeded" | "dismissedActionItemIds">,
): Set<string> {
  if (Array.isArray(summary.dismissedActionItemIds)) {
    return syncDismissedActionItemIds(summary.dismissedActionItemIds);
  }
  return pruneDismissedActionItemIds(
    (summary.actionNeeded ?? []).map((item) => item.id),
  );
}

/**
 * Optimistically dismiss an action item locally and persist the dismissal to
 * the Helix backend so SQLite stores it and broadcasts `inbox:updated` to all
 * connected devices. Falls back gracefully to localStorage when offline or in
 * mocked unit tests.
 */
export function dismissActionItemAndSync(itemId: string): Set<string> {
  const current = loadDismissedActionItemIds();
  const next = new Set(current);
  next.add(itemId);
  pendingDismissActionItemIds.add(itemId);
  saveDismissedActionItemIds(next);

  let rpcPromise: Promise<string[]> | null = null;
  try {
    if (typeof dismissInboxActionItem === "function") {
      rpcPromise = Promise.resolve(dismissInboxActionItem(itemId));
    }
  } catch {
    // Graceful fallback when tests partially mock ../api without dismissInboxActionItem
  }

  if (rpcPromise) {
    void rpcPromise
      .then((persistedIds) => {
        pendingDismissActionItemIds.delete(itemId);
        if (Array.isArray(persistedIds)) {
          syncDismissedActionItemIds(persistedIds);
        }
      })
      .catch(() => {
        pendingDismissActionItemIds.delete(itemId);
      });
  } else {
    pendingDismissActionItemIds.delete(itemId);
  }

  return next;
}

export function deriveProjectHealthState(
  lifecycleStatus: string,
  needsAttentionCount: number,
  runningSessionsCount: number,
  runningTasksCount: number,
  queuedTasksCount: number,
  autoStart: boolean,
  globalQueuePaused = false,
): ProjectHealthState {
  if (lifecycleStatus === "archived") return "archived";
  if (lifecycleStatus === "paused") return "paused";
  if (needsAttentionCount > 0) return "needs_you";
  if (runningSessionsCount > 0 || runningTasksCount > 0) return "busy";
  if (queuedTasksCount > 0 && (!autoStart || globalQueuePaused)) {
    return "queued_paused";
  }
  return "idle";
}

/**
 * Reconcile a backend ProjectActivitySummary against client-side dismissed Action Needed IDs
 * so dismissing pending questions, failed teamwork runs, notifications, or review items
 * clears the project's `needsAttentionCount` and `healthState` ("needs_you") consistently.
 */
export function reconcileProjectActivitySummary(
  summary: ProjectActivitySummary,
  rawActionItems: ActionNeededItem[] | null | undefined,
  dismissedActionIds: Set<string>,
  globalQueuePaused = false,
): ProjectActivitySummary {
  if (!rawActionItems || rawActionItems.length === 0 || dismissedActionIds.size === 0) {
    return summary;
  }

  let dismissedPerms = 0;
  let dismissedGates = 0;
  let dismissedReviews = 0;
  let dismissedQuestions = 0;
  let dismissedTeamwork = 0;
  let dismissedNotifs = 0;

  for (const item of rawActionItems) {
    if (item.projectId !== summary.projectId) continue;
    if (!dismissedActionIds.has(item.id)) continue;
    switch (item.kind) {
      case "pending_permission":
        dismissedPerms += 1;
        break;
      case "workflow_approval_gate":
        dismissedGates += 1;
        break;
      case "task_needs_review":
        dismissedReviews += 1;
        break;
      case "pending_question":
        dismissedQuestions += 1;
        break;
      case "teamwork_blocked":
        dismissedTeamwork += 1;
        break;
      case "agent_notification":
        dismissedNotifs += 1;
        break;
    }
  }

  const totalDismissed =
    dismissedPerms +
    dismissedGates +
    dismissedReviews +
    dismissedQuestions +
    dismissedTeamwork +
    dismissedNotifs;

  if (totalDismissed === 0) {
    return summary;
  }

  const needsReviewTasks =
    dismissedReviews > 0
      ? summary.needsReviewTasks.filter(
          (t) => !dismissedActionIds.has(`task_review:${t.taskId}`),
        )
      : summary.needsReviewTasks;
  const pendingPermissions =
    dismissedPerms > 0
      ? summary.pendingPermissions.filter(
          (p) => !dismissedActionIds.has(`perm:${p.requestId}`),
        )
      : summary.pendingPermissions;

  const needsReviewTasksCount = Math.max(
    0,
    summary.needsReviewTasksCount - dismissedReviews,
  );
  const pendingPermissionsCount = Math.max(
    0,
    summary.pendingPermissionsCount - dismissedPerms,
  );
  const workflowGatesCount =
    summary.workflowGatesCount !== undefined
      ? Math.max(0, summary.workflowGatesCount - dismissedGates)
      : undefined;
  const pendingQuestionsCount =
    summary.pendingQuestionsCount !== undefined
      ? Math.max(0, summary.pendingQuestionsCount - dismissedQuestions)
      : undefined;
  const blockedTeamworkCount =
    summary.blockedTeamworkCount !== undefined
      ? Math.max(0, summary.blockedTeamworkCount - dismissedTeamwork)
      : undefined;
  const actionNotificationsCount =
    summary.actionNotificationsCount !== undefined
      ? Math.max(0, summary.actionNotificationsCount - dismissedNotifs)
      : undefined;
  const needsAttentionCount = Math.max(
    0,
    summary.needsAttentionCount - totalDismissed,
  );

  const healthState = deriveProjectHealthState(
    summary.lifecycleStatus,
    needsAttentionCount,
    summary.runningSessionsCount,
    summary.runningTasksCount,
    summary.queuedTasksCount,
    summary.autoStart,
    globalQueuePaused,
  );

  return {
    ...summary,
    needsReviewTasks,
    pendingPermissions,
    needsReviewTasksCount,
    pendingPermissionsCount,
    ...(workflowGatesCount !== undefined ? { workflowGatesCount } : {}),
    ...(pendingQuestionsCount !== undefined ? { pendingQuestionsCount } : {}),
    ...(blockedTeamworkCount !== undefined ? { blockedTeamworkCount } : {}),
    ...(actionNotificationsCount !== undefined
      ? { actionNotificationsCount }
      : {}),
    needsAttentionCount,
    healthState,
  };
}

export interface CaptainMilestoneSuggestedAction {
  label: string;
  prompt: string;
}

export interface OpenSessionTargetOptions {
  messageId?: string | null;
  notificationId?: string | null;
}

export interface CaptainMilestoneActionMetadata {
  captainSessionId: string | null;
  messageId: string | null;
  suggestedActions: CaptainMilestoneSuggestedAction[];
  workstreamStatus: string | null;
}

export function parseCaptainMilestoneActionPayload(
  actionPayloadJson?: string | null,
): CaptainMilestoneActionMetadata {
  if (!actionPayloadJson || typeof actionPayloadJson !== "string") {
    return {
      captainSessionId: null,
      messageId: null,
      suggestedActions: [],
      workstreamStatus: null,
    };
  }
  try {
    const parsed = JSON.parse(actionPayloadJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return {
        captainSessionId: null,
        messageId: null,
        suggestedActions: [],
        workstreamStatus: null,
      };
    }
    const captainSessionId =
      typeof parsed.captainSessionId === "string" &&
      parsed.captainSessionId.trim()
        ? parsed.captainSessionId.trim()
        : null;
    const messageId =
      typeof parsed.messageId === "string" && parsed.messageId.trim()
        ? parsed.messageId.trim()
        : null;
    const workstreamStatus =
      typeof parsed.workstreamStatus === "string" &&
      parsed.workstreamStatus.trim()
        ? parsed.workstreamStatus.trim()
        : null;
    const rawActions = Array.isArray(parsed.suggestedActions)
      ? parsed.suggestedActions
      : [];
    const suggestedActions: CaptainMilestoneSuggestedAction[] = [];
    for (const entry of rawActions) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
      if (label && prompt) {
        suggestedActions.push({ label, prompt });
        if (suggestedActions.length >= 6) break;
      }
    }
    return { captainSessionId, messageId, suggestedActions, workstreamStatus };
  } catch {
    return {
      captainSessionId: null,
      messageId: null,
      suggestedActions: [],
      workstreamStatus: null,
    };
  }
}

export interface ActionNeededCardProps {
  item: ActionNeededItem;
  originPlatform?: string | null;
  selected?: boolean;
  compact?: boolean;
  hoverJumpButton?: boolean;
  testId?: string;
  onSelect?: () => void;
  onOpenSession: (
    sessionId: string,
    projectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => void;
  onOpenTaskReview?: (taskId: string, projectId?: string | null) => void;
  onDismissItem?: (item: ActionNeededItem) => void;
  onResolved?: () => Promise<void> | void;
  onError?: (message: string) => void;
  onResolveWorkflowGate?: (
    item: ActionNeededItem,
    decision: WorkflowGateDecision,
    note?: string,
    routeTo?: string | null,
  ) => Promise<void> | void;
  onCaptainCardAction?: (args: {
    sessionId: string;
    messageId: string;
    notificationId: string;
    prompt: string;
    label?: string;
    title?: string | null;
    kind?: string | null;
  }) => Promise<void> | void;
}

function resolveFallbackAllowOptionId(
  payload: PendingPermissionActionPayload,
): string {
  const evt = payload.eventPayload as Partial<PermissionRequestEvent> | null;
  const options = Array.isArray(evt?.options) ? evt.options : [];
  const allowOpt =
    options.find((o) => o.kind?.toLowerCase().startsWith("allow")) ??
    options.find(
      (o) =>
        o.optionId?.toLowerCase().includes("allow") ||
        o.name?.toLowerCase().includes("allow"),
    ) ??
    options[0];
  return allowOpt?.optionId ?? "allow_once";
}

function extractPermissionPreview(
  payload: PendingPermissionActionPayload,
): string | null {
  const evt = payload.eventPayload as Partial<PermissionRequestEvent> | null;
  const raw = evt?.rawInput;
  if (!raw) return null;
  if (typeof raw === "string") return raw.slice(0, 140);
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const candidate =
      obj.command ??
      obj.cmd ??
      obj.path ??
      obj.file_path ??
      obj.filePath ??
      obj.url;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 140);
    }
  }
  return null;
}

export interface QuestionOptionChip {
  label: string;
  value: string;
  title?: string;
  recommended?: boolean;
}

const NUMBERED_OPTION_LINE_RE =
  /^\s*(?:[-*•]\s+)?(?:\[(\d+)\]|(\d+)[.)])\s+(.+?)\s*$/;

function stripBasicMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractNumberedOptionsFromText(
  text: string | null | undefined,
): QuestionOptionChip[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  let current: Array<{ num: number; text: string }> = [];
  let best: Array<{ num: number; text: string }> = [];

  const flush = () => {
    if (current.length >= 2 && current.length >= best.length) {
      best = current;
    }
    current = [];
  };

  for (const line of lines) {
    const m = line.match(NUMBERED_OPTION_LINE_RE);
    if (!m) {
      if (line.trim() === "") continue;
      if (current.length > 0) flush();
      continue;
    }
    const num = Number(m[1] ?? m[2]);
    const body = stripBasicMarkdown(m[3] ?? "");
    if (!Number.isFinite(num) || num <= 0 || !body) continue;

    if (current.length === 0) {
      if (num === 1) {
        current.push({ num, text: body });
      }
    } else if (num === current[current.length - 1].num + 1) {
      current.push({ num, text: body });
    } else {
      flush();
      if (num === 1) {
        current.push({ num, text: body });
      }
    }
  }
  flush();

  if (best.length < 2) return [];

  return best.slice(0, 6).map(({ num, text: rawText }) => {
    const recommended = /\(recommended\)/i.test(rawText);
    const shortBody =
      rawText.length > 52 ? `${rawText.slice(0, 51).trimEnd()}…` : rawText;
    return {
      label: `[${num}] ${shortBody}`,
      value: String(num),
      title: rawText,
      recommended,
    };
  });
}

function normalizeQuestionEntries(
  raw: PendingQuestionActionPayload["questions"],
): Array<
  | string
  | {
      question?: string;
      header?: string;
      options?: Array<
        string | { label?: string; value?: string; description?: string }
      >;
      multiSelect?: boolean;
    }
> {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.questions)) return raw.questions;
    if (
      typeof raw.question === "string" ||
      typeof raw.header === "string" ||
      Array.isArray(raw.options)
    ) {
      return [raw];
    }
  }
  return [];
}

export function countPendingQuestions(
  payload: PendingQuestionActionPayload | null | undefined,
): number {
  if (!payload) return 0;
  return normalizeQuestionEntries(payload.questions).length;
}

function extractQuestionLines(
  payload: PendingQuestionActionPayload,
): {
  questionCount: number;
  prompts: string[];
  options: QuestionOptionChip[];
} {
  const list = normalizeQuestionEntries(payload.questions);
  const prompts: string[] = [];
  const options: QuestionOptionChip[] = [];

  for (const q of list) {
    if (typeof q === "string") {
      if (q.trim()) prompts.push(q.trim());
    } else if (q && typeof q === "object") {
      const text = (q.question ?? q.header ?? "").trim();
      if (text) prompts.push(text);
      if (list.length <= 1 && Array.isArray(q.options)) {
        for (const opt of q.options) {
          if (typeof opt === "string" && opt.trim()) {
            const trimmed = opt.trim();
            options.push({
              label: trimmed,
              value: trimmed,
              title: trimmed,
              recommended: /\(recommended\)/i.test(trimmed),
            });
          } else if (opt && typeof opt === "object") {
            const label = (opt.label ?? opt.value ?? "").trim();
            const value = (opt.value ?? opt.label ?? "").trim();
            const desc = (opt.description ?? "").trim();
            if (label && value) {
              options.push({
                label,
                value,
                title: desc ? `${label} — ${desc}` : label,
                recommended: /\(recommended\)/i.test(label),
              });
            }
          }
        }
      }
    }
  }

  if (list.length <= 1 && options.length === 0) {
    const parsedFromPrompts = extractNumberedOptionsFromText(
      prompts.join("\n"),
    );
    if (parsedFromPrompts.length > 0) {
      options.push(...parsedFromPrompts);
    }
  }

  return { questionCount: list.length, prompts, options };
}

export async function runPermissionResolution(
  payload: PendingPermissionActionPayload,
  decision: PermissionDecision,
): Promise<void> {
  if (typeof resolvePermissionAction === "function") {
    await resolvePermissionAction(payload.requestId, decision);
    return;
  }
  if (decision === "deny") {
    await respondPermission(payload.requestId, null);
  } else {
    const scope =
      decision === "allow_session_all"
        ? "session_all"
        : decision === "allow_session"
          ? "session_tool"
          : "once";
    await respondPermission(
      payload.requestId,
      resolveFallbackAllowOptionId(payload),
      scope,
    );
  }
}

export function canQuickApproveActionNeededItem(
  item: ActionNeededItem | null | undefined,
): boolean {
  if (!item) return false;
  if (item.kind === "pending_permission" || item.kind === "task_needs_review") {
    return true;
  }
  if (item.kind === "workflow_approval_gate") {
    const payload = item.payload as WorkflowApprovalGateActionPayload;
    return payload.availableActions?.approve?.enabled !== false;
  }
  if (item.kind === "teamwork_blocked") {
    const payload = item.payload as TeamworkBlockedActionPayload;
    return Boolean((payload.canRetry && payload.taskId) || payload.canResume);
  }
  return false;
}

export async function quickApproveActionNeededItem(
  item: ActionNeededItem,
): Promise<boolean> {
  if (item.kind === "pending_permission") {
    const payload = item.payload as PendingPermissionActionPayload;
    await runPermissionResolution(payload, "allow_once");
    return true;
  }
  if (item.kind === "workflow_approval_gate") {
    const payload = item.payload as WorkflowApprovalGateActionPayload;
    if (payload.availableActions?.approve?.enabled === false) {
      return false;
    }
    await resolveWorkflowGate({
      runId: payload.runId,
      taskId: payload.taskId,
      decision: "approve",
    });
    return true;
  }
  if (item.kind === "task_needs_review") {
    const payload = item.payload as TaskNeedsReviewActionPayload;
    await approveQueuedTask(payload.taskId, false);
    return true;
  }
  if (item.kind === "teamwork_blocked") {
    const payload = item.payload as TeamworkBlockedActionPayload;
    if (payload.canRetry && payload.taskId) {
      await retryTeamworkTask(payload.taskId);
      return true;
    }
    if (payload.canResume) {
      await resumeTeamworkRun(payload.runId);
      return true;
    }
    return false;
  }
  return false;
}

export function buildActionNeededFallbackFromActivity(
  projects: Project[],
  activityById: Record<string, ProjectActivitySummary>,
): ActionNeededItem[] {
  const items: ActionNeededItem[] = [];
  for (const project of projects) {
    const summary = activityById[project.id];
    if (!summary) continue;
    for (const perm of summary.pendingPermissions) {
      items.push({
        id: `perm:${perm.requestId}`,
        kind: "pending_permission",
        projectId: project.id,
        projectName: project.name,
        projectAccentColor: project.accent_color ?? null,
        sessionId: perm.sessionId,
        sessionTitle:
          summary.activeSessions.find((s) => s.sessionId === perm.sessionId)
            ?.title ?? null,
        title: perm.toolName,
        subtitle: i18n.t("inbox:card.fallback.toolPermissionRequested"),
        createdAt: summary.lastActivityAt,
        payload: {
          requestId: perm.requestId,
          sessionId: perm.sessionId,
          toolName: perm.toolName,
          eventPayload: perm.eventPayload,
        } satisfies PendingPermissionActionPayload,
      });
    }
    for (const task of summary.needsReviewTasks) {
      items.push({
        id: `task_review:${task.taskId}`,
        kind: "task_needs_review",
        projectId: project.id,
        projectName: project.name,
        projectAccentColor: project.accent_color ?? null,
        sessionId: task.sessionId,
        sessionTitle: null,
        title: task.title,
        subtitle: task.worktreeBranch
          ? i18n.t("inbox:card.fallback.branchNeedsReview", {
              branch: task.worktreeBranch,
            })
          : i18n.t("inbox:card.fallback.needsReview"),
        createdAt: summary.lastActivityAt,
        payload: {
          taskId: task.taskId,
          title: task.title,
          status: task.status,
          sessionId: task.sessionId,
          worktreeBranch: task.worktreeBranch,
          prUrl: task.prUrl,
        } satisfies TaskNeedsReviewActionPayload,
      });
    }
  }
  return items;
}

function formatArtifactSize(sizeBytes?: number | null): string | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null;
  }
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function flattenUpstreamOutputs(
  outputs: Record<string, unknown> | null | undefined,
): Array<{ key: string; value: string }> {
  if (!outputs || typeof outputs !== "object") return [];
  const entries: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(outputs)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nestedEntries = Object.entries(v as Record<string, unknown>);
      if (nestedEntries.length > 0 && nestedEntries.length <= 6) {
        for (const [nk, nv] of nestedEntries) {
          entries.push({
            key: `${k}.${nk}`,
            value: typeof nv === "string" ? nv : JSON.stringify(nv),
          });
        }
        continue;
      }
    }
    entries.push({
      key: k,
      value: typeof v === "string" ? v : JSON.stringify(v),
    });
  }
  return entries.slice(0, 12);
}

function getSummaryPillStyles(pill: WorkflowGateSummaryPill): {
  card: string;
  badge: string;
  value: string;
  statusTag: string | null;
} {
  const tone = (pill.tone || "").toLowerCase();
  const kind = (pill.kind || "").toLowerCase();

  let statusTag: string | null = null;
  if (typeof pill.exitCode === "number") {
    statusTag = `EXIT ${pill.exitCode}`;
  } else if (
    typeof pill.iteration === "number" &&
    typeof pill.maxIterations === "number"
  ) {
    statusTag = `PASS ${pill.iteration}/${pill.maxIterations}`;
  } else if (pill.verdict) {
    statusTag = pill.verdict;
  }

  if (tone === "failed") {
    return {
      card: "border-rose-500/35 bg-rose-500/[0.06] dark:bg-rose-950/30",
      badge: "text-rose-700 dark:text-rose-300",
      value: "text-rose-700 dark:text-rose-300",
      statusTag,
    };
  }
  if (tone === "warning") {
    return {
      card: "border-amber-500/40 bg-amber-500/[0.07] dark:bg-amber-950/30",
      badge: "text-amber-700 dark:text-amber-300",
      value: "text-amber-700 dark:text-amber-300",
      statusTag,
    };
  }
  if (kind === "review" || kind === "loop") {
    return {
      card: "border-violet-500/35 bg-violet-500/[0.06] dark:bg-slate-950/65",
      badge: "text-violet-700 dark:text-violet-300",
      value:
        tone === "passed"
          ? "text-emerald-700 dark:text-emerald-300"
          : "text-violet-700 dark:text-violet-300",
      statusTag,
    };
  }
  if (tone === "passed") {
    return {
      card: "border-emerald-500/35 bg-emerald-500/[0.06] dark:bg-slate-950/65",
      badge: "text-emerald-700 dark:text-emerald-300",
      value: "text-emerald-700 dark:text-emerald-300",
      statusTag,
    };
  }
  return {
    card: "border-border/80 bg-muted/40 dark:bg-slate-950/60",
    badge: "text-muted-foreground",
    value: "text-foreground",
    statusTag,
  };
}

export default function ActionNeededCard({
  item,
  originPlatform,
  selected = false,
  compact = false,
  hoverJumpButton = false,
  testId,
  onSelect,
  onOpenSession,
  onOpenTaskReview,
  onDismissItem,
  onResolved,
  onError,
  onResolveWorkflowGate,
  onCaptainCardAction,
}: ActionNeededCardProps) {
  const { t } = useTranslation("inbox");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [inlineInput, setInlineInput] = useState("");
  const [expandedArtifactPath, setExpandedArtifactPath] = useState<
    string | null
  >(null);
  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const [abortConfirming, setAbortConfirming] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [customSnoozeValue, setCustomSnoozeValue] = useState("");
  const [customSnoozeError, setCustomSnoozeError] = useState<string | null>(
    null,
  );
  const [snoozeMenuPos, setSnoozeMenuPos] = useState<{
    top: number;
    left: number;
    openUpward: boolean;
  } | null>(null);
  const snoozeRef = useRef<HTMLDivElement>(null);
  const snoozeMenuRef = useRef<HTMLDivElement>(null);
  const captainActionDispatchedRef = useRef(false);
  const gateActionInFlightRef = useRef(false);

  useEffect(() => {
    captainActionDispatchedRef.current = false;
    gateActionInFlightRef.current = false;
    setExpandedArtifactPath(null);
    setOutputsExpanded(false);
    setAbortConfirming(false);
  }, [item.id]);

  useLayoutEffect(() => {
    if (!snoozeOpen) {
      setSnoozeMenuPos(null);
      return;
    }
    const updatePosition = () => {
      const anchor = snoozeRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const menuWidth = 200;
      const estimatedMenuHeight = 230;
      const openUpward =
        rect.bottom + estimatedMenuHeight > window.innerHeight &&
        rect.top > estimatedMenuHeight;
      const left = Math.max(
        8,
        Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8),
      );
      const top = openUpward ? rect.top - 4 : rect.bottom + 4;
      setSnoozeMenuPos({ top, left, openUpward });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [snoozeOpen]);

  useEffect(() => {
    if (!snoozeOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        snoozeRef.current?.contains(target) ||
        snoozeMenuRef.current?.contains(target)
      ) {
        return;
      }
      setSnoozeOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSnoozeOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [snoozeOpen]);

  const isBusy = busyAction !== null;

  const runAction = async (actionKey: string, fn: () => Promise<void>) => {
    setBusyAction(actionKey);
    try {
      await fn();
      await onResolved?.();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const notifPayload =
    item.kind === "agent_notification"
      ? (item.payload as AgentNotificationActionPayload)
      : null;
  const isCaptainMilestone = notifPayload?.kind === "captain_milestone";
  const notifMeta = notifPayload
    ? parseCaptainMilestoneActionPayload(notifPayload.actionPayloadJson)
    : null;
  const milestoneMeta = isCaptainMilestone ? notifMeta : null;

  const kindMeta = (() => {
    switch (item.kind) {
      case "pending_permission":
        return {
          label: t("card.kinds.permission"),
          icon: ShieldAlert,
          iconClass: "text-amber-500",
          badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-500",
          cardBorder: "border-amber-500/30",
        };
      case "workflow_approval_gate":
        return {
          label: t("card.kinds.workflowGate"),
          icon: Shield,
          iconClass: "text-amber-600 dark:text-amber-400",
          badgeClass:
            "border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300",
          cardBorder: "border-amber-500/55 dark:border-amber-400/55",
        };
      case "pending_question":
        return {
          label: t("card.kinds.question"),
          icon: HelpCircle,
          iconClass: "text-violet-400",
          badgeClass: "border-violet-500/40 bg-violet-500/15 text-violet-400",
          cardBorder: "border-violet-500/30",
        };
      case "teamwork_blocked":
        return {
          label: t("card.kinds.error"),
          icon: Users,
          iconClass: "text-rose-400",
          badgeClass: "border-rose-500/40 bg-rose-500/15 text-rose-400",
          cardBorder: "border-rose-500/30",
        };
      case "task_needs_review":
        return {
          label: t("card.kinds.review"),
          icon: FileDiff,
          iconClass: "text-emerald-400",
          badgeClass: "border-emerald-500/40 bg-emerald-500/15 text-emerald-400",
          cardBorder: "border-emerald-500/30",
        };
      case "agent_notification":
      default:
        if (isCaptainMilestone) {
          return {
            label: t("card.kinds.milestone"),
            icon: CheckCircle2,
            iconClass: "text-emerald-600 dark:text-emerald-400",
            badgeClass:
              "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
            cardBorder: "border-emerald-500/35",
          };
        }
        if (notifPayload?.urgency === "info") {
          return {
            label: t("notifications.badges.info"),
            icon: BellRing,
            iconClass: "text-sky-500 dark:text-sky-400",
            badgeClass:
              "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
            cardBorder: "border-sky-500/30",
          };
        }
        return {
          label: t("card.kinds.agentAlert"),
          icon: BellRing,
          iconClass: "text-sky-400",
          badgeClass: "border-sky-500/40 bg-sky-500/15 text-sky-400",
          cardBorder: "border-sky-500/30",
        };
    }
  })();

  const Icon = kindMeta.icon;
  const relTime = formatRelativeTime(item.createdAt);

  const targetQuestionMessageId =
    item.kind === "pending_question"
      ? (() => {
          const mid = (item.payload as PendingQuestionActionPayload)?.messageId;
          return typeof mid === "string" && mid.trim() ? mid.trim() : null;
        })()
      : null;
  const targetMessageId = notifMeta?.messageId ?? targetQuestionMessageId ?? null;
  const targetNotificationId = notifPayload?.notificationId ?? null;

  const handleJump = () => {
    if (item.kind === "teamwork_blocked") {
      const p = item.payload as TeamworkBlockedActionPayload;
      const targetSession = p.workerSessionId || p.sessionId || item.sessionId;
      if (targetSession) {
        onOpenSession(targetSession, item.projectId);
      }
      return;
    }
    if (item.kind === "task_needs_review") {
      const p = item.payload as TaskNeedsReviewActionPayload;
      if (p.sessionId || item.sessionId) {
        onOpenSession((p.sessionId || item.sessionId)!, item.projectId);
      } else if (onOpenTaskReview) {
        onOpenTaskReview(p.taskId, item.projectId);
      }
      return;
    }
    if (item.kind === "workflow_approval_gate") {
      const p = item.payload as WorkflowApprovalGateActionPayload;
      const targetSession = item.sessionId || p.sessionId;
      if (targetSession) {
        onOpenSession(targetSession, item.projectId);
      }
      return;
    }
    const targetSession = item.sessionId || notifMeta?.captainSessionId;
    if (targetSession) {
      if (targetMessageId || targetNotificationId) {
        const opts: OpenSessionTargetOptions = {};
        if (targetMessageId) opts.messageId = targetMessageId;
        if (targetNotificationId) opts.notificationId = targetNotificationId;
        onOpenSession(targetSession, item.projectId, opts);
      } else {
        onOpenSession(targetSession, item.projectId);
      }
    }
  };

  const canJump = Boolean(
    item.sessionId ||
      notifMeta?.captainSessionId ||
      (item.kind === "workflow_approval_gate" &&
        Boolean((item.payload as WorkflowApprovalGateActionPayload).sessionId)) ||
      (item.kind === "teamwork_blocked" &&
        ((item.payload as TeamworkBlockedActionPayload).workerSessionId ||
          (item.payload as TeamworkBlockedActionPayload).sessionId)) ||
      (item.kind === "task_needs_review" && onOpenTaskReview),
  );

  const permPayload =
    item.kind === "pending_permission"
      ? (item.payload as PendingPermissionActionPayload)
      : null;
  const workflowGatePayload =
    item.kind === "workflow_approval_gate"
      ? (item.payload as WorkflowApprovalGateActionPayload)
      : null;
  const questionPayload =
    item.kind === "pending_question"
      ? (item.payload as PendingQuestionActionPayload)
      : null;
  const teamworkPayload =
    item.kind === "teamwork_blocked"
      ? (item.payload as TeamworkBlockedActionPayload)
      : null;
  const reviewPayload =
    item.kind === "task_needs_review"
      ? (item.payload as TaskNeedsReviewActionPayload)
      : null;

  const permissionPreview = permPayload
    ? extractPermissionPreview(permPayload)
    : null;
  const parsedQuestions = questionPayload
    ? extractQuestionLines(questionPayload)
    : null;
  const isMultiQuestion = (parsedQuestions?.questionCount ?? 0) > 1;
  const rawDisplayTitle =
    item.title?.trim() || notifPayload?.title?.trim() || "";
  const displayTitle = questionPayload
    ? rawDisplayTitle.replace(/^\s*\d+[.)]\s+/, "")
    : rawDisplayTitle;
  const showNotifBody = Boolean(
    notifPayload?.body &&
      stripMarkdownToPlainText(notifPayload.body).toLowerCase() !==
        stripMarkdownToPlainText(displayTitle).toLowerCase(),
  );
  const visibleQuestionPrompts = parsedQuestions
    ? parsedQuestions.prompts.filter((line) => {
        const trimmed = line.trim();
        return (
          trimmed !== item.title.trim() &&
          trimmed.replace(/^\s*\d+[.)]\s+/, "") !== displayTitle.trim()
        );
      })
    : [];

  const snoozeSessionId =
    item.sessionId ||
    workflowGatePayload?.sessionId ||
    milestoneMeta?.captainSessionId ||
    teamworkPayload?.workerSessionId ||
    teamworkPayload?.sessionId ||
    reviewPayload?.sessionId ||
    null;
  const projectLabel =
    item.projectName || (snoozeSessionId ? t("card.quickChat") : null);
  const fullTimestamp = (() => {
    const d = new Date(item.createdAt);
    return Number.isNaN(d.getTime()) ? item.createdAt : d.toLocaleString();
  })();

  const handleSnoozeUntil = (untilIso: string) => {
    if (!snoozeSessionId) return;
    setSnoozeOpen(false);
    void runAction("snooze", async () => {
      await snoozeSession(snoozeSessionId, untilIso);
    });
  };

  const handleDismissCard = () => {
    if (notifPayload) {
      void runAction("dismiss", async () => {
        const targetSessionId =
          notifMeta?.captainSessionId ?? item.sessionId;
        if (targetSessionId && notifMeta?.messageId) {
          markActedCaptainCard(targetSessionId, notifMeta.messageId);
        }
        await dismissNotification(notifPayload.notificationId);
      });
      return;
    }
    if (reviewPayload) {
      void runAction("dismiss", async () => {
        await cancelQueuedTask(reviewPayload.taskId);
      });
      return;
    }
    onDismissItem?.(item);
  };

  const handleWorkflowGateDecision = (decision: WorkflowGateDecision) => {
    if (!workflowGatePayload) return;
    if (gateActionInFlightRef.current || isBusy) return;
    gateActionInFlightRef.current = true;
    const trimmedNote = inlineInput.trim();
    const routeTo =
      decision === "request_changes"
        ? (workflowGatePayload.availableActions?.requestChanges?.routeTo ??
          undefined)
        : undefined;

    setBusyAction(decision);
    const exec = async () => {
      if (onResolveWorkflowGate) {
        await onResolveWorkflowGate(
          item,
          decision,
          trimmedNote || undefined,
          routeTo,
        );
      } else {
        await resolveWorkflowGate({
          runId: workflowGatePayload.runId,
          taskId: workflowGatePayload.taskId,
          decision,
          note: trimmedNote || undefined,
          routeTo,
        });
        await onResolved?.();
      }
      setInlineInput("");
      setAbortConfirming(false);
    };

    void exec()
      .catch((err) => {
        onError?.(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        gateActionInFlightRef.current = false;
        setBusyAction(null);
      });
  };

  if (workflowGatePayload) {
    const summaryPills = Array.isArray(workflowGatePayload.summaryPills)
      ? workflowGatePayload.summaryPills
      : [];
    const previewArtifacts = Array.isArray(workflowGatePayload.previewArtifacts)
      ? workflowGatePayload.previewArtifacts
      : [];
    const imageArtifacts = previewArtifacts.filter(
      (a) => a.kind === "image",
    );
    const docArtifacts = previewArtifacts.filter((a) => a.kind !== "image");
    const flattenedOutputs = flattenUpstreamOutputs(
      workflowGatePayload.upstreamOutputs,
    );
    const activeArtifact: WorkflowGateArtifactPreview | null =
      expandedArtifactPath
        ? (previewArtifacts.find((a) => a.path === expandedArtifactPath) ??
          null)
        : null;

    const gateTitle =
      workflowGatePayload.title?.trim() || displayTitle || item.title;
    const gatePrompt = workflowGatePayload.prompt?.trim() || "";
    const gateSummary = workflowGatePayload.summary?.trim() || "";
    const showGateSummary = Boolean(
      gateSummary &&
        stripMarkdownToPlainText(gateSummary).toLowerCase() !==
          stripMarkdownToPlainText(gateTitle).toLowerCase(),
    );
    const showGatePrompt = Boolean(
      gatePrompt &&
        stripMarkdownToPlainText(gatePrompt).toLowerCase() !==
          stripMarkdownToPlainText(gateTitle).toLowerCase() &&
        stripMarkdownToPlainText(gatePrompt).toLowerCase() !==
          stripMarkdownToPlainText(gateSummary).toLowerCase(),
    );

    const actions = workflowGatePayload.availableActions;
    const approveEnabled = actions?.approve?.enabled !== false;
    const approveLabel =
      actions?.approve?.label?.trim() || t("card.workflowGate.approve");
    const requestChangesEnabled = Boolean(actions?.requestChanges?.enabled);
    const requestChangesLabel =
      actions?.requestChanges?.label?.trim() ||
      t("card.workflowGate.requestChanges");
    const abortEnabled = actions?.abort?.enabled !== false;
    const abortLabel =
      actions?.abort?.label?.trim() || t("card.workflowGate.abort");

    const workflowStageLabel = [
      workflowGatePayload.workflowName?.trim(),
      workflowGatePayload.stageName?.trim(),
    ]
      .filter(Boolean)
      .join(" · ");

    return (
      <div
        data-testid={testId ?? `action-needed-card-${item.id}`}
        data-action-kind="workflow_approval_gate"
        data-selected={selected ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "group rounded-xl border-[1.5px] border-amber-500/55 dark:border-amber-400/55 bg-gradient-to-br from-amber-500/[0.08] via-card to-card dark:from-amber-500/[0.12] dark:via-card/95 dark:to-card shadow-[0_10px_28px_-18px_rgba(245,158,11,0.42)] transition-colors min-w-0 max-w-full overflow-hidden",
          compact ? "p-3 space-y-2.5" : "p-3.5 sm:p-4 space-y-3",
          selected && "ring-2 ring-amber-500/55 dark:ring-amber-400/65 border-amber-500/80 dark:border-amber-400/85",
        )}
      >
        {/* Top Badge & Metadata Header */}
        <div
          data-testid={`action-needed-header-${item.id}`}
          className="flex flex-wrap items-center justify-between gap-2 min-w-0"
        >
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span
              data-testid={`workflow-gate-badge-${item.id}`}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300 text-[10px] font-bold uppercase tracking-wide shrink-0"
            >
              <Shield className="h-3 w-3 shrink-0" />
              <span>
                {compact
                  ? t("card.kinds.workflowGate")
                  : t("card.workflowGate.headerBadge")}
              </span>
            </span>

            {workflowStageLabel && (
              <span
                data-testid={`workflow-gate-stage-${item.id}`}
                title={workflowStageLabel}
                className="inline-flex items-center px-2 py-0.5 rounded-full border border-sky-500/35 bg-sky-500/10 text-sky-800 dark:text-sky-300 text-[10px] font-medium truncate max-w-[210px] sm:max-w-[280px]"
              >
                {workflowStageLabel}
              </span>
            )}

            {!compact && (
              <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full border border-border/80 bg-muted/60 text-muted-foreground text-[10px] font-mono shrink-0">
                {t("card.workflowGate.durablePause")}
              </span>
            )}

            {(originPlatform ?? getOriginPlatform(item)) && (
              <OriginPlatformBadge
                platform={originPlatform ?? getOriginPlatform(item)}
                compact
                testId={`inbox-origin-badge-${item.id}`}
              />
            )}
          </div>

          <div
            data-testid={`action-needed-actions-${item.id}`}
            className="flex items-center gap-1.5 text-[11px] text-muted-foreground shrink-0 ml-auto"
          >
            {projectLabel && (
              <span className="font-medium text-foreground/80 truncate max-w-[110px] sm:max-w-[160px]">
                {projectLabel}
              </span>
            )}
            {relTime && (
              <>
                {projectLabel && <span aria-hidden="true">·</span>}
                <span
                  title={fullTimestamp}
                  className="font-mono text-[10.5px] whitespace-nowrap"
                >
                  {relTime}
                </span>
              </>
            )}
            {canJump && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={(e) => {
                  e.stopPropagation();
                  handleJump();
                }}
                className="h-6 px-2 text-[11px]"
              >
                {t("card.actions.jump")}
                <ArrowUpRight className="h-3 w-3 ml-0.5" />
              </Button>
            )}
          </div>
        </div>

        {/* Title & Interpolated Prompt */}
        <div className="space-y-1 min-w-0">
          <MarkdownMessage
            content={gateTitle}
            variant="inline"
            stopLinkPropagation
            sessionId={snoozeSessionId ?? undefined}
            title={stripMarkdownToPlainText(gateTitle)}
            className={cn(
              "font-bold tracking-tight text-foreground leading-snug break-words",
              compact ? "text-[13px]" : "text-sm sm:text-[15px]",
            )}
          />
          {showGateSummary && (
            <MarkdownMessage
              content={gateSummary}
              variant="compact"
              preserveLineBreaks
              stopLinkPropagation
              sessionId={snoozeSessionId ?? undefined}
              className="text-xs text-foreground/85 leading-relaxed break-words"
            />
          )}
          {showGatePrompt && (
            <MarkdownMessage
              content={gatePrompt}
              variant="compact"
              preserveLineBreaks
              stopLinkPropagation
              sessionId={snoozeSessionId ?? undefined}
              className={cn(
                "text-xs text-muted-foreground leading-relaxed break-words",
                compact ? "line-clamp-3" : "line-clamp-5",
              )}
            />
          )}
        </div>

        {/* Inline Shell Check & Review Verdict Summary Pills */}
        {summaryPills.length > 0 && (
          <div
            data-testid={`workflow-gate-pills-${item.id}`}
            className={cn(
              "grid grid-cols-1 gap-2 min-w-0",
              !compact && summaryPills.length === 2 && "sm:grid-cols-2",
              !compact && summaryPills.length >= 3 && "sm:grid-cols-2 lg:grid-cols-3",
            )}
          >
            {summaryPills.map((pill, idx) => {
              const styles = getSummaryPillStyles(pill);
              const kindKicker =
                pill.kind === "check"
                  ? t("card.workflowGate.pillKinds.check")
                  : pill.kind === "review"
                    ? t("card.workflowGate.pillKinds.review")
                    : pill.kind === "loop"
                      ? t("card.workflowGate.pillKinds.loop")
                      : t("card.workflowGate.pillKinds.step");
              return (
                <div
                  key={`${pill.stepId}-${idx}`}
                  data-testid={`workflow-gate-pill-${pill.stepId}`}
                  data-pill-kind={pill.kind}
                  data-pill-tone={pill.tone}
                  className={cn(
                    "rounded-lg border px-2.5 py-2 space-y-1 min-w-0",
                    styles.card,
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground min-w-0">
                    <span className="inline-flex items-center gap-1 truncate">
                      {pill.kind === "check" ? (
                        <Terminal className="h-3 w-3 shrink-0" />
                      ) : pill.tone === "failed" ? (
                        <XCircle className="h-3 w-3 shrink-0 text-rose-500" />
                      ) : (
                        <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
                      )}
                      <span className="truncate">{kindKicker}</span>
                    </span>
                    {styles.statusTag && (
                      <span
                        className={cn(
                          "font-mono text-[10px] font-bold shrink-0 whitespace-nowrap",
                          styles.badge,
                        )}
                      >
                        {styles.statusTag}
                      </span>
                    )}
                  </div>
                  <div
                    className={cn(
                      "text-xs font-semibold leading-snug break-words",
                      styles.value,
                    )}
                  >
                    {pill.label}
                  </div>
                  {pill.detail && (
                    <div className="text-[11px] text-muted-foreground leading-snug break-words line-clamp-2">
                      {pill.detail}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Artifact & Structured Output Preview Strip */}
        {(previewArtifacts.length > 0 || flattenedOutputs.length > 0) && (
          <div
            data-testid={`workflow-gate-artifacts-${item.id}`}
            onClick={(e) => e.stopPropagation()}
            className="space-y-2 min-w-0"
          >
            {imageArtifacts.length > 0 && (
              <div className="grid grid-cols-2 gap-1.5 min-w-0">
                {imageArtifacts.map((art) => {
                  const isDarkThumb = /dark/i.test(art.name);
                  const isLightThumb = /light/i.test(art.name);
                  const isExpanded = expandedArtifactPath === art.path;
                  return (
                    <button
                      key={art.path}
                      type="button"
                      data-testid={`workflow-gate-artifact-chip-${art.name}`}
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedArtifactPath((prev) =>
                          prev === art.path ? null : art.path,
                        )
                      }
                      className={cn(
                        "rounded-lg border px-2.5 py-2 text-left transition-all cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70",
                        isLightThumb
                          ? "bg-gradient-to-br from-slate-100 to-white border-slate-300/90 text-cyan-800 hover:border-cyan-500/70"
                          : isDarkThumb
                            ? "bg-gradient-to-br from-slate-900 to-slate-800 border-sky-500/35 text-cyan-300 hover:border-cyan-400/70"
                            : "bg-muted/50 border-border/80 text-foreground hover:border-amber-400/60",
                        isExpanded && "ring-2 ring-amber-400/70",
                      )}
                    >
                      <div className="space-y-1 mb-1.5" aria-hidden="true">
                        <div
                          className={cn(
                            "h-1 rounded-full w-3/4",
                            isLightThumb ? "bg-cyan-600/65" : "bg-cyan-400/65",
                          )}
                        />
                        <div
                          className={cn(
                            "h-1 rounded-full w-11/12 opacity-50",
                            isLightThumb ? "bg-cyan-600/55" : "bg-cyan-400/55",
                          )}
                        />
                        <div
                          className={cn(
                            "h-1 rounded-full w-3/5",
                            isLightThumb ? "bg-violet-600/70" : "bg-violet-400/75",
                          )}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-1 min-w-0">
                        <span className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold truncate">
                          <ImageIcon className="h-3 w-3 shrink-0 opacity-80" />
                          <span className="truncate">{art.name}</span>
                        </span>
                        {isExpanded ? (
                          <ChevronUp className="h-3 w-3 shrink-0 opacity-75" />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0 opacity-75" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {(docArtifacts.length > 0 || flattenedOutputs.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {docArtifacts.map((art) => {
                  const isExpanded = expandedArtifactPath === art.path;
                  const sizeLabel = formatArtifactSize(art.sizeBytes);
                  return (
                    <button
                      key={art.path}
                      type="button"
                      data-testid={`workflow-gate-artifact-chip-${art.name}`}
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedArtifactPath((prev) =>
                          prev === art.path ? null : art.path,
                        )
                      }
                      className={cn(
                        "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer max-w-full min-w-0",
                        isExpanded
                          ? "border-amber-500/55 bg-amber-500/15 text-amber-900 dark:text-amber-200"
                          : "border-border/80 bg-background/75 hover:bg-accent text-foreground/90",
                      )}
                    >
                      <FileText className="h-3 w-3 shrink-0 text-sky-600 dark:text-sky-400" />
                      <span className="font-mono truncate">{art.name}</span>
                      {sizeLabel && (
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {sizeLabel}
                        </span>
                      )}
                      {isExpanded ? (
                        <ChevronUp className="h-3 w-3 shrink-0 opacity-70" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                      )}
                    </button>
                  );
                })}

                {flattenedOutputs.length > 0 && (
                  <button
                    type="button"
                    data-testid={`workflow-gate-outputs-toggle-${item.id}`}
                    aria-expanded={outputsExpanded}
                    onClick={() => setOutputsExpanded((v) => !v)}
                    className={cn(
                      "inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer shrink-0",
                      outputsExpanded
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                        : "border-border/80 bg-background/75 hover:bg-accent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>
                      {t("card.workflowGate.outputsToggle", {
                        count: flattenedOutputs.length,
                      })}
                    </span>
                    {outputsExpanded ? (
                      <ChevronUp className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronDown className="h-3 w-3 shrink-0" />
                    )}
                  </button>
                )}
              </div>
            )}

            {activeArtifact && (
              <div
                data-testid={`workflow-gate-artifact-preview-${item.id}`}
                className="rounded-lg border border-border/80 bg-background/85 dark:bg-slate-950/75 p-2.5 space-y-1.5 min-w-0 overflow-hidden"
              >
                <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono text-muted-foreground min-w-0">
                  <span className="truncate">{activeArtifact.path}</span>
                  {activeArtifact.truncated && (
                    <span className="shrink-0 text-amber-600 dark:text-amber-400">
                      {t("card.workflowGate.previewTruncated")}
                    </span>
                  )}
                </div>
                {activeArtifact.snippet ? (
                  activeArtifact.kind === "markdown" ? (
                    <MarkdownMessage
                      content={activeArtifact.snippet}
                      variant="compact"
                      preserveLineBreaks
                      stopLinkPropagation
                      sessionId={snoozeSessionId ?? undefined}
                      className="text-xs text-foreground/90 max-h-48 overflow-y-auto break-words"
                    />
                  ) : (
                    <pre className="text-[11px] font-mono text-foreground/90 whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                      {activeArtifact.snippet}
                    </pre>
                  )
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {activeArtifact.exists
                      ? t("card.workflowGate.artifactReady", {
                          name: activeArtifact.name,
                        })
                      : t("card.workflowGate.artifactMissing", {
                          name: activeArtifact.name,
                        })}
                  </p>
                )}
              </div>
            )}

            {outputsExpanded && flattenedOutputs.length > 0 && (
              <div
                data-testid={`workflow-gate-outputs-${item.id}`}
                className="rounded-lg border border-border/80 bg-background/85 dark:bg-slate-950/75 p-2 space-y-1 min-w-0"
              >
                {flattenedOutputs.map((entry) => (
                  <div
                    key={entry.key}
                    className="flex items-center justify-between gap-2 rounded bg-muted/40 dark:bg-slate-900/80 px-2 py-1 font-mono text-[10.5px] min-w-0"
                  >
                    <span className="text-muted-foreground truncate">
                      {entry.key}
                    </span>
                    <span className="text-emerald-700 dark:text-emerald-300 font-semibold truncate max-w-[55%] text-right">
                      {entry.value}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Optional Steering Note Input */}
        <div onClick={(e) => e.stopPropagation()} className="min-w-0">
          <Input
            data-action-inline-input="true"
            data-testid={`workflow-gate-note-${item.id}`}
            value={inlineInput}
            onChange={(e) => setInlineInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (inlineInput.trim() && requestChangesEnabled) {
                  handleWorkflowGateDecision("request_changes");
                }
              }
            }}
            disabled={isBusy}
            placeholder={t("card.workflowGate.notePlaceholder")}
            aria-label={t("card.workflowGate.noteAriaLabel", {
              title: stripMarkdownToPlainText(gateTitle),
            })}
            className="h-8 text-xs bg-background/80 dark:bg-slate-950/70 border-border/85 focus-visible:border-amber-500/70"
          />
        </div>

        {/* 1-Tap Approve / Request Changes / Abort Controls */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex flex-wrap items-center justify-between gap-2 pt-0.5 min-w-0"
        >
          <div className="flex flex-wrap items-center gap-2 flex-1 sm:flex-none min-w-0">
            {approveEnabled && (
              <button
                type="button"
                data-testid={`workflow-gate-approve-${item.id}`}
                disabled={isBusy}
                onClick={() => handleWorkflowGateDecision("approve")}
                className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white dark:bg-emerald-500 dark:hover:bg-emerald-400 dark:text-slate-950 text-xs font-semibold shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex-1 sm:flex-none whitespace-nowrap"
              >
                {busyAction === "approve" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{approveLabel}</span>
              </button>
            )}

            {requestChangesEnabled && (
              <button
                type="button"
                data-testid={`workflow-gate-rework-${item.id}`}
                disabled={isBusy}
                onClick={() => handleWorkflowGateDecision("request_changes")}
                className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-amber-500/50 bg-amber-500/12 hover:bg-amber-500/22 text-amber-800 dark:text-amber-300 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex-1 sm:flex-none whitespace-nowrap"
              >
                {busyAction === "request_changes" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <Pencil className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{requestChangesLabel}</span>
              </button>
            )}

            {abortEnabled && !abortConfirming && (
              <button
                type="button"
                data-testid={`workflow-gate-abort-${item.id}`}
                data-workflow-gate-abort-trigger="true"
                disabled={isBusy}
                onClick={() => setAbortConfirming(true)}
                className="inline-flex items-center justify-center gap-1 h-8 px-2.5 rounded-lg border border-border/80 bg-background/70 hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive text-muted-foreground text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <X className="h-3.5 w-3.5 shrink-0" />
                <span>{abortLabel}</span>
              </button>
            )}

            {abortEnabled && abortConfirming && (
              <div
                data-testid={`workflow-gate-abort-confirm-bar-${item.id}`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/45 bg-destructive/10 px-2 py-1"
              >
                <button
                  type="button"
                  data-testid={`workflow-gate-abort-confirm-${item.id}`}
                  disabled={isBusy}
                  onClick={() => handleWorkflowGateDecision("abort")}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded-md bg-destructive hover:bg-destructive/90 text-destructive-foreground text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  {busyAction === "abort" && (
                    <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                  )}
                  <span>{t("card.workflowGate.confirmAbort")}</span>
                </button>
                <button
                  type="button"
                  data-testid={`workflow-gate-abort-cancel-${item.id}`}
                  disabled={isBusy}
                  onClick={() => setAbortConfirming(false)}
                  className="inline-flex items-center h-6 px-2 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-background/70 transition-colors cursor-pointer whitespace-nowrap"
                >
                  {t("card.workflowGate.cancelAbort")}
                </button>
              </div>
            )}
          </div>

          {!compact && (
            <span className="hidden sm:inline text-[11px] text-muted-foreground">
              {t("card.workflowGate.syncHint")}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId ?? `action-needed-card-${item.id}`}
      data-action-kind={item.kind}
      data-selected={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "group rounded-lg border bg-card/90 transition-colors",
        compact ? "px-3 py-2 space-y-2" : "p-3.5 space-y-2.5",
        kindMeta.cardBorder,
        selected && "ring-2 ring-primary/70 border-primary/60 bg-card",
      )}
    >
      {/* Header Row */}
      <div
        data-testid={`action-needed-header-${item.id}`}
        className={cn(
          "flex flex-col gap-2",
          !compact && "sm:flex-row sm:items-start sm:justify-between",
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-start gap-1.5 min-w-0">
            <Icon
              className={cn("h-3.5 w-3.5 shrink-0 mt-0.5", kindMeta.iconClass)}
            />
            <MarkdownMessage
              content={displayTitle}
              variant="inline"
              stopLinkPropagation
              sessionId={questionPayload?.sessionId ?? snoozeSessionId ?? undefined}
              title={stripMarkdownToPlainText(displayTitle)}
              className={cn(
                "font-semibold text-foreground leading-snug break-words line-clamp-2",
                compact ? "text-xs" : "text-[13px]",
              )}
            />
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground flex-wrap">
            <span
              className={cn(
                "px-1.5 py-0 rounded-full border font-medium shrink-0",
                compact ? "text-[9.5px]" : "text-[10px]",
                kindMeta.badgeClass,
              )}
            >
              {kindMeta.label}
            </span>
            {(originPlatform ?? getOriginPlatform(item)) && (
              <OriginPlatformBadge
                platform={originPlatform ?? getOriginPlatform(item)}
                compact={compact}
                testId={`inbox-origin-badge-${item.id}`}
              />
            )}
            {teamworkPayload?.taskKey && (
              <span className="px-1.5 py-0 rounded bg-muted text-[10px] font-mono text-muted-foreground shrink-0">
                {teamworkPayload.role
                  ? `${teamworkPayload.taskKey} · ${teamworkPayload.role}`
                  : teamworkPayload.taskKey}
              </span>
            )}
            {permPayload?.parentSessionId &&
              (() => {
                const ev = permPayload.eventPayload as
                  | PermissionRequestEvent
                  | undefined;
                const wsTitle = ev?.childSessionTitle;
                const wsBranch = ev?.childWorktreeBranch;
                if (!wsTitle && !wsBranch) return null;
                return (
                  <span
                    data-testid={`inbox-workstream-badge-${item.id}`}
                    className="inline-flex items-center gap-1 px-1.5 py-0 rounded bg-primary/15 text-primary text-[10px] font-medium shrink-0"
                  >
                    {wsTitle
                      ? t("card.workstreamWithTitle", { title: wsTitle })
                      : t("card.workstream")}
                    {wsBranch ? ` · ${wsBranch}` : ""}
                  </span>
                );
              })()}
            {projectLabel && (
              <span className="font-medium text-foreground/80">
                {projectLabel}
              </span>
            )}
            {item.sessionTitle && (
              <>
                {projectLabel && <span>·</span>}
                <span className="truncate max-w-[220px]">
                  {item.sessionTitle}
                </span>
              </>
            )}
            {reviewPayload?.worktreeBranch && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-0.5 font-mono text-[10px]">
                  <GitBranch className="h-2.5 w-2.5" />
                  {reviewPayload.worktreeBranch}
                </span>
              </>
            )}
            {relTime && (
              <>
                <span>·</span>
                <span title={fullTimestamp}>{relTime}</span>
              </>
            )}
          </div>
        </div>

        {/* Top-right Jump & Quick Buttons for compact / non-form kinds */}
        <div
          data-testid={`action-needed-actions-${item.id}`}
          className={cn(
            "flex flex-wrap items-center gap-1",
            !compact && "sm:shrink-0 sm:justify-end",
          )}
        >
          {canJump && !isMultiQuestion && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={(e) => {
                e.stopPropagation();
                handleJump();
              }}
              className={cn(
                hoverJumpButton &&
                  !isCaptainMilestone &&
                  "sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus:opacity-100 transition-opacity",
              )}
            >
              {targetMessageId
                ? t("card.actions.jumpToMessage")
                : isCaptainMilestone
                  ? t("card.actions.jumpToCaptain")
                  : t("card.actions.jump")}
              {!compact && <ArrowUpRight className="h-3 w-3 ml-0.5" />}
            </Button>
          )}

          {permPayload && (
            <>
              <Button
                type="button"
                size="xs"
                disabled={isBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void runAction("allow_once", () =>
                    runPermissionResolution(permPayload, "allow_once"),
                  );
                }}
              >
                {busyAction === "allow_once" ? (
                  <Loader2 className="h-3 w-3 animate-spin mr-1" />
                ) : (
                  <Check className="h-3 w-3 mr-1" />
                )}
                {compact
                  ? t("card.actions.quickApprove")
                  : t("card.actions.allowOnce")}
              </Button>
              {!compact && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction("allow_session", () =>
                      runPermissionResolution(permPayload, "allow_session"),
                    );
                  }}
                >
                  {busyAction === "allow_session" && (
                    <Loader2 className="h-3 w-3 animate-spin mr-1" />
                  )}
                  {t("card.actions.allowSession")}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                aria-label={t("card.actions.denyAriaLabel", {
                  tool: permPayload.toolName,
                })}
                onClick={(e) => {
                  e.stopPropagation();
                  void runAction("deny", () =>
                    runPermissionResolution(permPayload, "deny"),
                  );
                }}
              >
                <X className="h-3.5 w-3.5 text-destructive" />
              </Button>
            </>
          )}

          {reviewPayload && (
            <>
              <Button
                type="button"
                size="xs"
                disabled={isBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void runAction("approve", async () => {
                    await approveQueuedTask(reviewPayload.taskId, false);
                  });
                }}
              >
                {busyAction === "approve" ? (
                  <Loader2 className="h-3 w-3 animate-spin mr-1" />
                ) : (
                  <Check className="h-3 w-3 mr-1" />
                )}
                {t("card.actions.quickApprove")}
              </Button>
              {!compact && reviewPayload.worktreeBranch && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction("approve_merge", async () => {
                      await approveQueuedTask(reviewPayload.taskId, true);
                    });
                  }}
                >
                  {busyAction === "approve_merge" ? (
                    <Loader2 className="h-3 w-3 animate-spin mr-1" />
                  ) : (
                    <GitMerge className="h-3 w-3 mr-1" />
                  )}
                  {t("card.actions.approveAndMerge")}
                </Button>
              )}
            </>
          )}

          {teamworkPayload && (
            <>
              {teamworkPayload.canRetry && teamworkPayload.taskId && (
                <Button
                  type="button"
                  size="xs"
                  disabled={isBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    const taskId = teamworkPayload.taskId;
                    if (!taskId) return;
                    void runAction("retry", async () => {
                      await retryTeamworkTask(taskId);
                    });
                  }}
                >
                  {busyAction === "retry" ? (
                    <Loader2 className="h-3 w-3 animate-spin mr-1" />
                  ) : (
                    <RotateCcw className="h-3 w-3 mr-1" />
                  )}
                  {t("card.actions.retry")}
                </Button>
              )}
              {teamworkPayload.canResume && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction("resume", async () => {
                      await resumeTeamworkRun(teamworkPayload.runId);
                    });
                  }}
                >
                  {busyAction === "resume" ? (
                    <Loader2 className="h-3 w-3 animate-spin mr-1" />
                  ) : (
                    <Play className="h-3 w-3 mr-1" />
                  )}
                  {t("card.actions.resume")}
                </Button>
              )}
            </>
          )}

          {notifPayload &&
            notifPayload.urgency === "info" &&
            !notifPayload.readAt &&
            typeof markNotificationRead === "function" && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={isBusy}
                aria-label={t("notifications.markAsReadAriaLabel", {
                  title: stripMarkdownToPlainText(
                    notifPayload.title || item.title,
                  ),
                })}
                title={t("notifications.markAsReadTitle")}
                onClick={(e) => {
                  e.stopPropagation();
                  void runAction("mark_read", async () => {
                    const targetSessionId =
                      notifMeta?.captainSessionId ?? item.sessionId;
                    if (targetSessionId && notifMeta?.messageId) {
                      markActedCaptainCard(
                        targetSessionId,
                        notifMeta.messageId,
                        t("notifications.markAsReadTitle"),
                      );
                    }
                    await markNotificationRead(notifPayload.notificationId);
                  });
                }}
              >
                {busyAction === "mark_read" ? (
                  <Loader2 className="h-3 w-3 animate-spin mr-1" />
                ) : (
                  <Check className="h-3 w-3 mr-1" />
                )}
                {t("notifications.markAsReadTitle")}
              </Button>
            )}

          {snoozeSessionId && typeof snoozeSession === "function" && (
            <div ref={snoozeRef} className="relative">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                aria-label={t("card.actions.snoozeAriaLabel", {
                  title: stripMarkdownToPlainText(item.title),
                })}
                aria-expanded={snoozeOpen}
                title={snoozeOpen ? undefined : t("card.actions.snoozeTitle")}
                onClick={(e) => {
                  e.stopPropagation();
                  setSnoozeOpen((v) => !v);
                }}
                className="px-1.5 text-muted-foreground hover:text-foreground"
              >
                {busyAction === "snooze" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Clock className="h-3.5 w-3.5" />
                )}
              </Button>
              {snoozeOpen &&
                typeof document !== "undefined" &&
                createPortal(
                  <div
                    ref={snoozeMenuRef}
                    role="menu"
                    aria-label={t("card.actions.snoozePresetsAriaLabel")}
                    onClick={(e) => e.stopPropagation()}
                    style={
                      snoozeMenuPos
                        ? {
                            position: "fixed",
                            top: snoozeMenuPos.top,
                            left: snoozeMenuPos.left,
                            transform: snoozeMenuPos.openUpward
                              ? "translateY(-100%)"
                              : undefined,
                          }
                        : { position: "fixed", top: -9999, left: -9999 }
                    }
                    className="z-[70] w-50 max-w-[calc(100vw-1rem)] rounded-lg border border-border bg-popover p-1.5 shadow-xl space-y-1 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() =>
                        handleSnoozeUntil(computeSnoozePresetIso("15m"))
                      }
                      className="w-full text-left px-2 py-1 rounded hover:bg-accent cursor-pointer"
                    >
                      {t("card.actions.snooze15m")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() =>
                        handleSnoozeUntil(computeSnoozePresetIso("1h"))
                      }
                      className="w-full text-left px-2 py-1 rounded hover:bg-accent cursor-pointer"
                    >
                      {t("card.actions.snooze1h")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() =>
                        handleSnoozeUntil(computeSnoozePresetIso("tomorrow"))
                      }
                      className="w-full text-left px-2 py-1 rounded hover:bg-accent cursor-pointer"
                    >
                      {t("card.actions.snoozeTomorrow")}
                    </button>
                    <div className="pt-1 border-t border-border/60 space-y-1 px-1">
                      <input
                        type="datetime-local"
                        aria-label={t("card.actions.customSnoozeAriaLabel")}
                        value={customSnoozeValue}
                        onChange={(e) => {
                          setCustomSnoozeValue(e.target.value);
                          setCustomSnoozeError(null);
                        }}
                        className="w-full rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
                      />
                      {customSnoozeError && (
                        <p
                          role="alert"
                          className="text-[10px] text-destructive px-0.5"
                        >
                          {customSnoozeError}
                        </p>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        className="w-full h-6 text-[11px]"
                        disabled={!customSnoozeValue}
                        onClick={() => {
                          const ts = Date.parse(customSnoozeValue);
                          if (!Number.isFinite(ts) || ts <= Date.now()) {
                            setCustomSnoozeError(
                              t("card.actions.customSnoozeFutureError"),
                            );
                            return;
                          }
                          setCustomSnoozeError(null);
                          handleSnoozeUntil(new Date(ts).toISOString());
                        }}
                      >
                        {t("card.actions.setCustomSnooze")}
                      </Button>
                    </div>
                  </div>,
                  document.body,
                )}
            </div>
          )}

          {(notifPayload || reviewPayload || onDismissItem) && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isBusy}
              aria-label={t("card.actions.dismissAriaLabel", {
                title: stripMarkdownToPlainText(
                  notifPayload?.title ?? item.title,
                ),
              })}
              title={
                notifPayload || reviewPayload
                  ? t("card.actions.dismissTitle")
                  : t("card.actions.archiveDismissTitle")
              }
              onClick={(e) => {
                e.stopPropagation();
                handleDismissCard();
              }}
              className="px-1.5 text-muted-foreground hover:text-foreground"
            >
              {busyAction === "dismiss" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : notifPayload || reviewPayload ? (
                <X className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Body / Details */}
      {permissionPreview && (
        <pre className="text-[11px] font-mono bg-muted/60 border border-border/60 rounded px-2 py-1 text-muted-foreground overflow-x-auto whitespace-pre-wrap break-all">
          {permissionPreview}
        </pre>
      )}

      {teamworkPayload &&
        (teamworkPayload.worktreeMergeError ||
          teamworkPayload.reworkFeedback ||
          teamworkPayload.runError ||
          teamworkPayload.resultSummary) && (
          <div className="flex items-start gap-1.5 text-[11px] text-rose-400/90 bg-rose-500/8 border border-rose-500/20 rounded px-2 py-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <MarkdownMessage
              content={
                teamworkPayload.worktreeMergeError ||
                teamworkPayload.reworkFeedback ||
                teamworkPayload.runError ||
                teamworkPayload.resultSummary ||
                ""
              }
              variant="compact"
              preserveLineBreaks
              stopLinkPropagation
              sessionId={snoozeSessionId ?? undefined}
              className="text-[11px] text-rose-400/90 line-clamp-3"
            />
          </div>
        )}

      {reviewPayload?.summary && !compact && (
        <MarkdownMessage
          content={reviewPayload.summary}
          variant="compact"
          preserveLineBreaks
          stopLinkPropagation
          sessionId={snoozeSessionId ?? undefined}
          className="text-xs text-muted-foreground line-clamp-3"
        />
      )}

      {showNotifBody && notifPayload?.body && (
        <MarkdownMessage
          content={notifPayload.body}
          variant="compact"
          preserveLineBreaks
          stopLinkPropagation
          sessionId={snoozeSessionId ?? undefined}
          className={cn(
            "text-xs text-muted-foreground",
            compact ? "line-clamp-3" : "line-clamp-6",
          )}
        />
      )}

      {/* Pending Question Inline Answer */}
      {questionPayload && parsedQuestions && (
        <div
          className="space-y-2"
          onClick={(e) => e.stopPropagation()}
        >
          {parsedQuestions.questionCount > 1 ? (
            <div
              data-testid={`multi-question-summary-${item.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs"
            >
              <span className="text-muted-foreground">
                {t("card.questions.multiWaiting", {
                  count: parsedQuestions.questionCount,
                })}
              </span>
              {canJump && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={handleJump}
                >
                  {t("card.questions.answerInChat")}
                  <ArrowUpRight className="h-3 w-3 ml-0.5" />
                </Button>
              )}
            </div>
          ) : (
            <>
              {visibleQuestionPrompts.length > 0 && (
                <div className="text-xs text-foreground/90 space-y-1.5">
                  {visibleQuestionPrompts.slice(0, 2).map((line, idx) => (
                    <MarkdownMessage
                      key={idx}
                      content={line}
                      variant="compact"
                      preserveLineBreaks
                      stopLinkPropagation
                      sessionId={questionPayload.sessionId}
                      className={cn(
                        "text-xs text-foreground/90",
                        compact && "line-clamp-3",
                      )}
                    />
                  ))}
                </div>
              )}
              {parsedQuestions.options.length > 0 && (
                <div
                  data-testid={`question-option-chips-${item.id}`}
                  className="flex flex-wrap gap-1.5"
                >
                  {parsedQuestions.options.slice(0, 6).map((opt) => {
                    const submitOption = () =>
                      void runAction("answer_option", async () => {
                        await answerSessionQuestion(
                          questionPayload.sessionId,
                          opt.value,
                        );
                      });
                    return (
                      <div
                        key={`${opt.value}:${opt.label}`}
                        role="button"
                        tabIndex={isBusy ? -1 : 0}
                        aria-disabled={isBusy || undefined}
                        title={stripMarkdownToPlainText(opt.title ?? opt.label)}
                        onClick={(e) => {
                          if (isBusy) return;
                          if (
                            e.target instanceof HTMLElement &&
                            e.target.closest("a, button")
                          ) {
                            return;
                          }
                          submitOption();
                        }}
                        onKeyDown={(e) => {
                          if (isBusy) return;
                          if (
                            e.target instanceof HTMLElement &&
                            e.target.closest("a, button")
                          ) {
                            return;
                          }
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            submitOption();
                          }
                        }}
                        className={cn(
                          "px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors max-w-full truncate text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          isBusy
                            ? "opacity-50 pointer-events-none"
                            : "cursor-pointer",
                          opt.recommended
                            ? "border-primary/45 bg-primary/15 hover:bg-primary/25 text-primary"
                            : "border-sky-500/35 bg-sky-500/10 hover:bg-sky-500/20 text-sky-400",
                        )}
                      >
                        <MarkdownMessage
                          content={opt.label}
                          variant="inline"
                          stopLinkPropagation
                          sessionId={questionPayload.sessionId}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const answer = inlineInput.trim();
                  if (!answer) return;
                  void runAction("answer", async () => {
                    await answerSessionQuestion(questionPayload.sessionId, answer);
                    setInlineInput("");
                  });
                }}
                className="flex items-center gap-1.5"
              >
                <Input
                  data-action-inline-input="true"
                  value={inlineInput}
                  onChange={(e) => setInlineInput(e.target.value)}
                  placeholder={t("card.questions.answerPlaceholder")}
                  aria-label={t("card.questions.answerAriaLabel", {
                    target:
                      item.sessionTitle ??
                      stripMarkdownToPlainText(item.title),
                  })}
                  className="h-7 text-xs flex-1"
                />
                <Button
                  type="submit"
                  size="xs"
                  disabled={isBusy || !inlineInput.trim()}
                >
                  {busyAction === "answer" ? (
                    <Loader2 className="h-3 w-3 animate-spin mr-1" />
                  ) : (
                    <Send className="h-3 w-3 mr-1" />
                  )}
                  {t("card.questions.answer")}
                </Button>
              </form>
            </>
          )}
        </div>
      )}

      {/* Captain Milestone Suggested Quick-Reply Actions */}
      {isCaptainMilestone &&
        notifPayload &&
        milestoneMeta &&
        milestoneMeta.suggestedActions.length > 0 && (
          <div
            data-testid={`milestone-suggested-actions-${item.id}`}
            onClick={(e) => e.stopPropagation()}
            className="flex flex-wrap gap-1.5"
          >
            {milestoneMeta.suggestedActions.map((action, idx) => {
              const actionKey = `suggested_action:${idx}`;
              return (
                <button
                  key={`${action.label}:${idx}`}
                  type="button"
                  disabled={isBusy}
                  title={stripMarkdownToPlainText(action.prompt)}
                  onClick={() => {
                    const targetSessionId =
                      milestoneMeta.captainSessionId ?? item.sessionId;
                    if (
                      onCaptainCardAction &&
                      targetSessionId &&
                      milestoneMeta.messageId
                    ) {
                      if (captainActionDispatchedRef.current) return;
                      captainActionDispatchedRef.current = true;
                      markActedCaptainCard(
                        targetSessionId,
                        milestoneMeta.messageId,
                        action.label,
                      );
                      const handleDispatchError = (err: unknown) => {
                        captainActionDispatchedRef.current = false;
                        onError?.(
                          err instanceof Error ? err.message : String(err),
                        );
                      };
                      try {
                        const res = onCaptainCardAction({
                          sessionId: targetSessionId,
                          messageId: milestoneMeta.messageId,
                          notificationId: notifPayload.notificationId,
                          prompt: action.prompt,
                          label: action.label,
                          title: notifPayload.title,
                          kind: notifPayload.kind,
                        });
                        if (
                          res &&
                          typeof (res as Promise<void>).catch === "function"
                        ) {
                          void (res as Promise<void>).catch(
                            handleDispatchError,
                          );
                        }
                      } catch (err) {
                        handleDispatchError(err);
                      }
                      void onResolved?.();
                      return;
                    }
                    void runAction(actionKey, async () => {
                      if (targetSessionId && milestoneMeta.messageId) {
                        markActedCaptainCard(
                          targetSessionId,
                          milestoneMeta.messageId,
                          action.label,
                        );
                      }
                      await replyToNotification(
                        notifPayload.notificationId,
                        action.prompt,
                      );
                    });
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                >
                  {busyAction === actionKey && (
                    <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                  )}
                  <span>{action.label}</span>
                </button>
              );
            })}
          </div>
        )}

      {/* Agent Notification Inline Reply */}
      {notifPayload && (item.sessionId || milestoneMeta?.captainSessionId) && (
        <form
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            const msg = inlineInput.trim();
            if (!msg) return;
            const targetSessionId =
              milestoneMeta?.captainSessionId ?? item.sessionId;
            if (
              onCaptainCardAction &&
              targetSessionId &&
              milestoneMeta?.messageId
            ) {
              if (captainActionDispatchedRef.current) return;
              captainActionDispatchedRef.current = true;
              markActedCaptainCard(targetSessionId, milestoneMeta.messageId);
              setInlineInput("");
              const handleDispatchError = (err: unknown) => {
                captainActionDispatchedRef.current = false;
                onError?.(err instanceof Error ? err.message : String(err));
              };
              try {
                const res = onCaptainCardAction({
                  sessionId: targetSessionId,
                  messageId: milestoneMeta.messageId,
                  notificationId: notifPayload.notificationId,
                  prompt: msg,
                  title: notifPayload.title,
                  kind: notifPayload.kind,
                });
                if (res && typeof (res as Promise<void>).catch === "function") {
                  void (res as Promise<void>).catch(handleDispatchError);
                }
              } catch (err) {
                handleDispatchError(err);
              }
              void onResolved?.();
              return;
            }
            void runAction("reply", async () => {
              if (targetSessionId && milestoneMeta?.messageId) {
                markActedCaptainCard(targetSessionId, milestoneMeta.messageId);
              }
              await replyToNotification(notifPayload.notificationId, msg);
              setInlineInput("");
            });
          }}
          className="flex items-center gap-1.5"
        >
          <Input
            data-action-inline-input="true"
            value={inlineInput}
            onChange={(e) => setInlineInput(e.target.value)}
            placeholder={
              isCaptainMilestone
                ? t("card.reply.captainPlaceholder")
                : t("card.reply.agentPlaceholder")
            }
            aria-label={t("card.reply.ariaLabel", {
              title: stripMarkdownToPlainText(notifPayload.title),
            })}
            className="h-7 text-xs flex-1"
          />
          <Button
            type="submit"
            size="xs"
            disabled={isBusy || !inlineInput.trim()}
          >
            {busyAction === "reply" ? (
              <Loader2 className="h-3 w-3 animate-spin mr-1" />
            ) : (
              <Send className="h-3 w-3 mr-1" />
            )}
            {t("card.reply.submit")}
          </Button>
        </form>
      )}
    </div>
  );
}
