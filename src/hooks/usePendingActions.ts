import { useEffect, useMemo, useState } from "react";
import type {
  ActionNeededItem,
  AgentNotificationActionPayload,
  CaptainMessageKind,
  CaptainSuggestedAction,
  Notification,
  PendingPermissionActionPayload,
  PendingQuestionActionPayload,
  PermissionRequestEvent,
  WorkflowApprovalGateActionPayload,
} from "../types";
import {
  loadDismissedActionItemIds,
  parseCaptainMilestoneActionPayload,
  subscribeDismissedActionItemIds,
} from "../components/ActionNeededCard";
import type { ParsedQuestion } from "../components/QuestionChoiceCard";
import {
  CAPTAIN_ACTED_CARDS_EVENT,
  CAPTAIN_ACTED_CARDS_STORAGE_PREFIX,
  loadActedCaptainCards,
  type ActedCaptainCardsMap,
} from "../utils/actedCaptainCards";
import { stripMarkdownToPlainText } from "../utils/stripMarkdown";

export type PendingActionTier = 0 | 1 | 2 | 3 | 4;

export type PendingActionKind =
  | "permission"
  | "workflow_gate"
  | "question"
  | "teamwork_blocked"
  | "task_review"
  | "milestone"
  | "decision"
  | "alert"
  | "fyi";

export type PendingActionFilterKind =
  | "all"
  | "questions"
  | "permissions"
  | "milestones";

export type PendingActionFilterBucket =
  | "questions"
  | "permissions"
  | "milestones";

export interface CaptainThreadCardInput {
  messageId: string;
  createdAt: string;
  kind: CaptainMessageKind;
  title?: string | null;
  content: string;
  notificationId?: string | null;
  notificationStatus?: "active" | "acknowledged" | null;
  isActed?: boolean;
  suggestedActions?: CaptainSuggestedAction[];
}

export interface PendingActionItem {
  id: string;
  tier: PendingActionTier;
  kind: PendingActionKind;
  filterBucket: PendingActionFilterBucket;
  title: string;
  summary: string;
  createdAt: string;
  sessionId: string | null;
  sessionTitle: string | null;
  projectId: string | null;
  projectName: string | null;
  projectAccentColor: string | null;
  messageId: string | null;
  notificationId: string | null;
  permissionRequestId?: string | null;
  suggestedActions: CaptainSuggestedAction[];
  captainMessageKind: CaptainMessageKind | null;
  permissionEvent?: PermissionRequestEvent;
  workflowGatePayload?: WorkflowApprovalGateActionPayload;
  extractedQuestions?: ParsedQuestion[];
  actionNeededItem?: ActionNeededItem;
}

export interface PendingActionProjectMeta {
  name: string;
  accentColor?: string | null;
}

export interface BuildPendingActionsInput {
  actionNeededItems?: ActionNeededItem[] | null;
  unreadNotifications?: Notification[] | null;
  projectMetaById?: Readonly<Record<string, PendingActionProjectMeta>> | null;
  sessionTitleById?: Readonly<Record<string, string>> | null;
  dismissedActionItemIds?: ReadonlySet<string>;
  actedCaptainCardsBySession?: Readonly<Record<string, ActedCaptainCardsMap>>;
  activeSessionId?: string | null;
  activeSessionTitle?: string | null;
  activeProjectId?: string | null;
  activeProjectName?: string | null;
  activeProjectAccentColor?: string | null;
  pendingPermissions?: PermissionRequestEvent[];
  pendingQuestions?: ParsedQuestion[];
  pendingQuestionMessageId?: string | null;
  pendingQuestionCreatedAt?: string | null;
  captainCards?: CaptainThreadCardInput[];
  /**
   * When explicitly `false`, active-session Captain cards are held back until
   * notifications & backend acted-card hydration complete, preventing a
   * transient actionable flash for old dismissed cards on fresh devices.
   */
  captainNotificationsLoaded?: boolean;
}

export interface PendingActionsResult {
  allItems: PendingActionItem[];
  sessionItems: PendingActionItem[];
  otherItems: PendingActionItem[];
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Classify a Captain milestone/alert/question card or agent notification into
 * a deterministic urgency tier (0–4) and PendingActionKind.
 */
export function classifyCaptainItem(opts: {
  captainKind?: CaptainMessageKind | string | null;
  notificationKind?: string | null;
  suggestedActions?: CaptainSuggestedAction[];
}): {
  tier: PendingActionTier;
  kind: PendingActionKind;
  filterBucket: PendingActionFilterBucket;
} {
  const actionsCount = opts.suggestedActions?.length ?? 0;
  const rawKind = (opts.captainKind ?? opts.notificationKind ?? "").toLowerCase();

  if (rawKind === "question" || rawKind === "captain_question") {
    return { tier: 1, kind: "question", filterBucket: "questions" };
  }
  if (actionsCount >= 3) {
    return {
      tier: 3,
      kind: rawKind === "alert" ? "alert" : "decision",
      filterBucket: "milestones",
    };
  }
  if (actionsCount > 0) {
    return {
      tier: 2,
      kind: rawKind === "alert" ? "alert" : "milestone",
      filterBucket: "milestones",
    };
  }
  if (rawKind === "alert" || rawKind === "loop_guard") {
    return { tier: 3, kind: "alert", filterBucket: "milestones" };
  }
  return { tier: 4, kind: "fyi", filterBucket: "milestones" };
}

/**
 * Deterministic urgency sort shared across Concept B (Slide-Over Drawer) and
 * Concept D (Focus Triage Deck):
 * - Tier 0: Blocking permissions / tool approvals (Amber) — FIFO (oldest first)
 * - Tier 1: Unanswered questions / blocked Teamwork (Sky/Violet) — FIFO (oldest first)
 * - Tier 2: Ready-to-merge PR / actionable milestones (1–2 choices) (Emerald) — LIFO (newest first)
 * - Tier 3: Multi-choice decision / audit milestones (3+ choices) / alerts — LIFO (newest first)
 * - Tier 4: FYI milestones (acknowledge-only) — LIFO (newest first)
 */
export function sortPendingActions(
  items: readonly PendingActionItem[],
): PendingActionItem[] {
  return [...items].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const aMs = parseTimestampMs(a.createdAt);
    const bMs = parseTimestampMs(b.createdAt);
    if (aMs !== bMs) {
      // Tiers 0–1: FIFO (oldest first to unblock stalled workers first)
      if (a.tier <= 1) return aMs - bMs;
      // Tiers 2–4: LIFO (newest first for freshest context)
      return bMs - aMs;
    }
    return a.id.localeCompare(b.id);
  });
}

export function filterPendingActionsByKind(
  items: readonly PendingActionItem[],
  filter: PendingActionFilterKind,
): PendingActionItem[] {
  if (filter === "all") return [...items];
  return items.filter((item) => item.filterBucket === filter);
}

function isMessageActed(
  sessionId: string | null | undefined,
  messageId: string | null | undefined,
  actedBySession?: Readonly<Record<string, ActedCaptainCardsMap>>,
): boolean {
  if (!sessionId || !messageId) return false;
  const sessionMap = actedBySession?.[sessionId];
  if (sessionMap && Boolean(sessionMap[messageId])) {
    return true;
  }
  return false;
}

function convertActionNeededItem(
  item: ActionNeededItem,
): PendingActionItem {
  if (item.kind === "pending_permission") {
    const payload = item.payload as PendingPermissionActionPayload;
    const targetSessionId =
      item.sessionId ?? payload.parentSessionId ?? payload.sessionId ?? null;
    const evt =
      payload.eventPayload && typeof payload.eventPayload === "object"
        ? (payload.eventPayload as PermissionRequestEvent)
        : undefined;
    return {
      id: item.id,
      tier: 0,
      kind: "permission",
      filterBucket: "permissions",
      title: item.title || payload.toolName,
      summary: item.subtitle ?? "",
      createdAt: item.createdAt,
      sessionId: targetSessionId,
      sessionTitle: item.sessionTitle,
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      messageId: null,
      notificationId: null,
      permissionRequestId: payload.requestId,
      suggestedActions: [],
      captainMessageKind: null,
      permissionEvent: evt,
      actionNeededItem: item,
    };
  }

  if (item.kind === "workflow_approval_gate") {
    const payload = item.payload as WorkflowApprovalGateActionPayload;
    const targetSessionId = item.sessionId ?? payload.sessionId ?? null;
    const rawTitle = payload.title?.trim() || item.title;
    const rawSummary =
      payload.summary?.trim() ||
      payload.prompt?.trim() ||
      item.subtitle?.trim() ||
      "";
    return {
      id: item.id,
      tier: 0,
      kind: "workflow_gate",
      filterBucket: "permissions",
      title: stripMarkdownToPlainText(rawTitle) || rawTitle,
      summary: stripMarkdownToPlainText(rawSummary),
      createdAt: item.createdAt || payload.createdAt,
      sessionId: targetSessionId,
      sessionTitle: item.sessionTitle,
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      messageId: null,
      notificationId: null,
      suggestedActions: [],
      captainMessageKind: null,
      workflowGatePayload: payload,
      actionNeededItem: item,
    };
  }

  if (item.kind === "pending_question") {
    const payload = item.payload as PendingQuestionActionPayload;
    return {
      id: item.id,
      tier: 1,
      kind: "question",
      filterBucket: "questions",
      title: stripMarkdownToPlainText(item.title) || item.title,
      summary: stripMarkdownToPlainText(item.subtitle ?? ""),
      createdAt: item.createdAt,
      sessionId: item.sessionId ?? payload.sessionId ?? null,
      sessionTitle: item.sessionTitle,
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      messageId: payload.messageId ?? null,
      notificationId: null,
      suggestedActions: [],
      captainMessageKind: "question",
      actionNeededItem: item,
    };
  }

  if (item.kind === "teamwork_blocked") {
    return {
      id: item.id,
      tier: 1,
      kind: "teamwork_blocked",
      filterBucket: "questions",
      title: stripMarkdownToPlainText(item.title) || item.title,
      summary: stripMarkdownToPlainText(item.subtitle ?? ""),
      createdAt: item.createdAt,
      sessionId: item.sessionId,
      sessionTitle: item.sessionTitle,
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      messageId: null,
      notificationId: null,
      suggestedActions: [],
      captainMessageKind: null,
      actionNeededItem: item,
    };
  }

  if (item.kind === "task_needs_review") {
    return {
      id: item.id,
      tier: 2,
      kind: "task_review",
      filterBucket: "milestones",
      title: stripMarkdownToPlainText(item.title) || item.title,
      summary: stripMarkdownToPlainText(item.subtitle ?? ""),
      createdAt: item.createdAt,
      sessionId: item.sessionId,
      sessionTitle: item.sessionTitle,
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      messageId: null,
      notificationId: null,
      suggestedActions: [],
      captainMessageKind: null,
      actionNeededItem: item,
    };
  }

  // agent_notification (including Captain milestones / alerts / questions)
  const payload = item.payload as AgentNotificationActionPayload;
  const milestoneMeta = parseCaptainMilestoneActionPayload(
    payload.actionPayloadJson,
  );
  const resolvedSessionId =
    milestoneMeta.captainSessionId ?? item.sessionId ?? null;
  const suggestedActions = milestoneMeta.suggestedActions;
  const classified = classifyCaptainItem({
    notificationKind: payload.kind,
    suggestedActions,
  });
  const captainKind: CaptainMessageKind | null =
    payload.kind === "captain_milestone"
      ? "milestone"
      : payload.kind === "captain_question"
        ? "question"
        : payload.kind === "captain_alert"
          ? "alert"
          : null;

  return {
    id: item.id,
    tier: classified.tier,
    kind: classified.kind,
    filterBucket: classified.filterBucket,
    title: stripMarkdownToPlainText(payload.title || item.title),
    summary: stripMarkdownToPlainText(payload.body || item.subtitle || ""),
    createdAt: item.createdAt,
    sessionId: resolvedSessionId,
    sessionTitle: item.sessionTitle,
    projectId: item.projectId,
    projectName: item.projectName,
    projectAccentColor: item.projectAccentColor,
    messageId: milestoneMeta.messageId,
    notificationId: payload.notificationId,
    suggestedActions,
    captainMessageKind: captainKind,
    actionNeededItem: item,
  };
}

/**
 * Build a unified, deduplicated, deterministically sorted pending actions list
 * from global `inboxSummary.actionNeeded` plus optional active-session live state.
 */
export function buildPendingActions(
  input: BuildPendingActionsInput,
): PendingActionsResult {
  const {
    actionNeededItems = [],
    unreadNotifications = [],
    projectMetaById = null,
    sessionTitleById = null,
    dismissedActionItemIds,
    actedCaptainCardsBySession,
    activeSessionId = null,
    activeSessionTitle = null,
    activeProjectId = null,
    activeProjectName = null,
    activeProjectAccentColor = null,
    pendingPermissions = [],
    pendingQuestions = [],
    pendingQuestionMessageId = null,
    pendingQuestionCreatedAt = null,
    captainCards = [],
    captainNotificationsLoaded = true,
  } = input;

  const items: PendingActionItem[] = [];
  const seenNotificationIds = new Set<string>();
  const seenMessageKeys = new Set<string>();
  const seenPermissionRequestIds = new Set<string>();
  const seenQuestionSessionIds = new Set<string>();

  const makeMessageKey = (sid: string | null, mid: string | null) =>
    sid && mid ? `${sid}:${mid}` : null;

  // 1. Ingest global inboxSummary.actionNeeded items
  for (const raw of actionNeededItems ?? []) {
    if (dismissedActionItemIds?.has(raw.id)) continue;
    const converted = convertActionNeededItem(raw);

    // Filter out notifications whose linked Captain card was already acted or dismissed
    if (
      converted.messageId &&
      dismissedActionItemIds?.has(`captain-card:${converted.messageId}`)
    ) {
      continue;
    }
    if (
      converted.messageId &&
      converted.sessionId &&
      isMessageActed(
        converted.sessionId,
        converted.messageId,
        actedCaptainCardsBySession,
      )
    ) {
      continue;
    }

    if (converted.notificationId) {
      if (seenNotificationIds.has(converted.notificationId)) continue;
      seenNotificationIds.add(converted.notificationId);
    }
    const msgKey = makeMessageKey(converted.sessionId, converted.messageId);
    if (msgKey) {
      if (seenMessageKeys.has(msgKey)) continue;
      seenMessageKeys.add(msgKey);
    }
    if (converted.permissionRequestId) {
      if (seenPermissionRequestIds.has(converted.permissionRequestId)) continue;
      seenPermissionRequestIds.add(converted.permissionRequestId);
    }
    if (converted.kind === "question" && converted.sessionId && !converted.notificationId) {
      seenQuestionSessionIds.add(converted.sessionId);
    }

    items.push(converted);
  }

  // 1b. Ingest active/unread notifications (including urgency: "info" FYI milestones)
  // that are not already represented in inboxSummary.actionNeeded.
  for (const notif of unreadNotifications ?? []) {
    if (notif.readAt || notif.dismissedAt) continue;
    const itemId = `notif:${notif.id}`;
    if (dismissedActionItemIds?.has(itemId)) continue;
    if (seenNotificationIds.has(notif.id)) continue;

    const milestoneMeta = parseCaptainMilestoneActionPayload(
      notif.actionPayloadJson,
    );
    const resolvedSessionId =
      milestoneMeta.captainSessionId ?? notif.sessionId ?? null;
    const messageId = milestoneMeta.messageId;

    if (
      messageId &&
      dismissedActionItemIds?.has(`captain-card:${messageId}`)
    ) {
      continue;
    }
    if (
      messageId &&
      resolvedSessionId &&
      isMessageActed(resolvedSessionId, messageId, actedCaptainCardsBySession)
    ) {
      continue;
    }

    const msgKey = makeMessageKey(resolvedSessionId, messageId);
    if (msgKey && seenMessageKeys.has(msgKey)) continue;

    seenNotificationIds.add(notif.id);
    if (msgKey) seenMessageKeys.add(msgKey);

    const suggestedActions = milestoneMeta.suggestedActions;
    const classified = classifyCaptainItem({
      notificationKind: notif.kind,
      suggestedActions,
    });
    const captainKind: CaptainMessageKind | null =
      notif.kind === "captain_milestone"
        ? "milestone"
        : notif.kind === "captain_question"
          ? "question"
          : notif.kind === "captain_alert"
            ? "alert"
            : null;

    const projectMeta =
      notif.projectId && projectMetaById
        ? projectMetaById[notif.projectId]
        : undefined;
    const projectName =
      projectMeta?.name ??
      (notif.projectId && notif.projectId === activeProjectId
        ? activeProjectName
        : null);
    const projectAccentColor =
      projectMeta?.accentColor ??
      (notif.projectId && notif.projectId === activeProjectId
        ? activeProjectAccentColor
        : null);
    const sessionTitle =
      (resolvedSessionId && sessionTitleById
        ? sessionTitleById[resolvedSessionId]
        : undefined) ??
      (resolvedSessionId && resolvedSessionId === activeSessionId
        ? activeSessionTitle
        : null);

    const actionNeededItem: ActionNeededItem = {
      id: itemId,
      kind: "agent_notification",
      projectId: notif.projectId ?? null,
      projectName,
      projectAccentColor,
      sessionId: resolvedSessionId,
      sessionTitle,
      title: notif.title,
      subtitle: notif.body || null,
      createdAt: notif.createdAt,
      payload: {
        notificationId: notif.id,
        kind: notif.kind,
        urgency: notif.urgency,
        title: notif.title,
        body: notif.body,
        actionPayloadJson: notif.actionPayloadJson,
        readAt: notif.readAt,
      } satisfies AgentNotificationActionPayload,
    };

    items.push({
      id: itemId,
      tier: classified.tier,
      kind: classified.kind,
      filterBucket: classified.filterBucket,
      title: stripMarkdownToPlainText(notif.title),
      summary: stripMarkdownToPlainText(notif.body || ""),
      createdAt: notif.createdAt,
      sessionId: resolvedSessionId,
      sessionTitle,
      projectId: notif.projectId ?? null,
      projectName,
      projectAccentColor,
      messageId,
      notificationId: notif.id,
      suggestedActions,
      captainMessageKind: captainKind,
      actionNeededItem,
    });
  }

  // 2. Merge active-session live pending permissions (Tier 0)
  if (activeSessionId) {
    for (const perm of pendingPermissions) {
      const permItemId = `perm:${perm.requestId}`;
      if (dismissedActionItemIds?.has(permItemId)) continue;
      if (seenPermissionRequestIds.has(perm.requestId)) {
        // Enrich existing inbox item with live permissionEvent if missing
        const existing = items.find(
          (it) => it.permissionRequestId === perm.requestId,
        );
        if (existing && !existing.permissionEvent) {
          existing.permissionEvent = perm;
        }
        continue;
      }
      seenPermissionRequestIds.add(perm.requestId);
      const rawPreview =
        typeof perm.rawInput === "string"
          ? perm.rawInput.slice(0, 140)
          : perm.rawInput && typeof perm.rawInput === "object"
            ? String(
                (perm.rawInput as Record<string, unknown>).command ??
                  (perm.rawInput as Record<string, unknown>).cmd ??
                  (perm.rawInput as Record<string, unknown>).path ??
                  "",
              ).slice(0, 140)
            : "";
      items.push({
        id: permItemId,
        tier: 0,
        kind: "permission",
        filterBucket: "permissions",
        title: perm.title || perm.toolName || "Permission request",
        summary: rawPreview,
        createdAt: new Date().toISOString(),
        sessionId: activeSessionId,
        sessionTitle: activeSessionTitle,
        projectId: activeProjectId,
        projectName: activeProjectName,
        projectAccentColor: activeProjectAccentColor,
        messageId: null,
        notificationId: null,
        permissionRequestId: perm.requestId,
        suggestedActions: [],
        captainMessageKind: null,
        permissionEvent: perm,
      });
    }

    // 3. Merge active-session live pending questions (Tier 1)
    if (pendingQuestions.length > 0) {
      const qMsgKey = makeMessageKey(activeSessionId, pendingQuestionMessageId);
      const alreadyTracked =
        seenQuestionSessionIds.has(activeSessionId) ||
        (qMsgKey !== null && seenMessageKeys.has(qMsgKey));
      if (!alreadyTracked) {
        seenQuestionSessionIds.add(activeSessionId);
        if (qMsgKey) seenMessageKeys.add(qMsgKey);
        const firstQ = pendingQuestions[0];
        const rawTitle =
          firstQ?.header?.trim() ||
          firstQ?.question?.trim() ||
          "Question awaiting answer";
        const title = stripMarkdownToPlainText(rawTitle) || rawTitle;
        const summary =
          firstQ?.header?.trim() && firstQ?.question?.trim()
            ? firstQ.question.trim()
            : pendingQuestions
                .slice(1)
                .map((q) => q.question?.trim())
                .filter(Boolean)
                .join(" · ");
        const optionActions: CaptainSuggestedAction[] =
          pendingQuestions.length === 1 && Array.isArray(firstQ?.options)
            ? firstQ.options.slice(0, 4).map((opt) => ({
                label: stripMarkdownToPlainText(opt) || opt,
                prompt: opt,
              }))
            : [];
        items.push({
          id: `question:${activeSessionId}:${pendingQuestionMessageId ?? "latest"}`,
          tier: 1,
          kind: "question",
          filterBucket: "questions",
          title,
          summary: stripMarkdownToPlainText(summary),
          createdAt: pendingQuestionCreatedAt ?? new Date().toISOString(),
          sessionId: activeSessionId,
          sessionTitle: activeSessionTitle,
          projectId: activeProjectId,
          projectName: activeProjectName,
          projectAccentColor: activeProjectAccentColor,
          messageId: pendingQuestionMessageId ?? null,
          notificationId: null,
          suggestedActions: optionActions,
          captainMessageKind: "question",
          extractedQuestions: pendingQuestions,
        });
      } else {
        // Enrich existing inbox question item with parsed questions & messageId
        const existing = items.find(
          (it) =>
            it.kind === "question" &&
            it.sessionId === activeSessionId &&
            !it.notificationId,
        );
        if (existing) {
          if (!existing.extractedQuestions) {
            existing.extractedQuestions = pendingQuestions;
          }
          if (!existing.messageId && pendingQuestionMessageId) {
            existing.messageId = pendingQuestionMessageId;
          }
          if (
            existing.suggestedActions.length === 0 &&
            pendingQuestions.length === 1 &&
            Array.isArray(pendingQuestions[0]?.options)
          ) {
            existing.suggestedActions = pendingQuestions[0].options
              .slice(0, 4)
              .map((opt) => ({
                label: stripMarkdownToPlainText(opt) || opt,
                prompt: opt,
              }));
          }
        }
      }
    }

    // 4. Merge active-session unacknowledged Captain milestone/alert/question cards.
    // Hold back until initial notification + acted-card hydration finishes so
    // old dismissed cards never transiently flash as actionable on fresh devices.
    if (captainNotificationsLoaded !== false) {
      for (const card of captainCards) {
        if (card.isActed || card.notificationStatus === "acknowledged") {
          continue;
        }
        if (
          isMessageActed(
            activeSessionId,
            card.messageId,
            actedCaptainCardsBySession,
          )
        ) {
          continue;
        }
        if (
          dismissedActionItemIds?.has(`captain-card:${card.messageId}`) ||
          (card.notificationId &&
            dismissedActionItemIds?.has(`notif:${card.notificationId}`))
        ) {
          continue;
        }
        // Never treat a card with a linked notificationId whose status is still
        // unresolved (`null`) as actionable (prevents flashing old dismissed cards
        // while notifications load or while verifying IDs outside the 200-row window).
        if (card.notificationId && card.notificationStatus == null) {
          continue;
        }

        const actions = card.suggestedActions ?? [];
        const isActionable =
          card.notificationStatus === "active" ||
          ((card.kind === "milestone" ||
            card.kind === "alert" ||
            card.kind === "question") &&
            actions.length > 0);
        if (!isActionable) continue;

        const msgKey = makeMessageKey(activeSessionId, card.messageId);
        const matchedExisting = items.find(
          (it) =>
            (card.notificationId && it.notificationId === card.notificationId) ||
            (msgKey !== null &&
              makeMessageKey(it.sessionId, it.messageId) === msgKey),
        );
        if (matchedExisting) {
          // Enrich existing inbox item with in-thread card metadata
          if (!matchedExisting.messageId) {
            matchedExisting.messageId = card.messageId;
          }
          if (matchedExisting.suggestedActions.length === 0 && actions.length > 0) {
            matchedExisting.suggestedActions = actions;
          }
          if (!matchedExisting.captainMessageKind) {
            matchedExisting.captainMessageKind = card.kind;
          }
          if (!matchedExisting.title && card.title?.trim()) {
            matchedExisting.title = stripMarkdownToPlainText(card.title);
          }
          if (!matchedExisting.summary && card.content) {
            matchedExisting.summary = stripMarkdownToPlainText(card.content);
          }
          continue;
        }

        if (card.notificationId) seenNotificationIds.add(card.notificationId);
        if (msgKey) seenMessageKeys.add(msgKey);

        const classified = classifyCaptainItem({
          captainKind: card.kind,
          suggestedActions: actions,
        });
        const plainContent = stripMarkdownToPlainText(card.content);
        const explicitTitle = stripMarkdownToPlainText(card.title?.trim() || "");
        let fallbackTitle = "";
        if (!explicitTitle && plainContent) {
          if (plainContent.length <= 80) {
            fallbackTitle = plainContent;
          } else {
            const cut = plainContent.slice(0, 80);
            const lastSpace = cut.lastIndexOf(" ");
            fallbackTitle =
              lastSpace > 24 ? cut.slice(0, lastSpace).trimEnd() : cut.trimEnd();
          }
        }
        const resolvedTitle =
          explicitTitle ||
          fallbackTitle ||
          (card.kind === "question"
            ? "Captain Question"
            : card.kind === "alert"
              ? "Captain Alert"
              : "Captain Milestone");

        items.push({
          id: card.notificationId
            ? `notif:${card.notificationId}`
            : `captain-card:${card.messageId}`,
          tier: classified.tier,
          kind: classified.kind,
          filterBucket: classified.filterBucket,
          title: resolvedTitle,
          summary: plainContent,
          createdAt: card.createdAt,
          sessionId: activeSessionId,
          sessionTitle: activeSessionTitle,
          projectId: activeProjectId,
          projectName: activeProjectName,
          projectAccentColor: activeProjectAccentColor,
          messageId: card.messageId,
          notificationId: card.notificationId ?? null,
          suggestedActions: actions,
          captainMessageKind: card.kind,
        });
      }
    }
  }

  const sorted = sortPendingActions(items);
  if (!activeSessionId) {
    return {
      allItems: sorted,
      sessionItems: [],
      otherItems: sorted,
    };
  }
  const sessionItems: PendingActionItem[] = [];
  const otherItems: PendingActionItem[] = [];
  for (const item of sorted) {
    if (item.sessionId === activeSessionId) {
      sessionItems.push(item);
    } else {
      otherItems.push(item);
    }
  }
  return {
    allItems: sorted,
    sessionItems,
    otherItems,
  };
}

export interface UsePendingActionsOptions
  extends Omit<
    BuildPendingActionsInput,
    "dismissedActionItemIds" | "actedCaptainCardsBySession"
  > {
  dismissedActionItemIds?: ReadonlySet<string>;
  actedCaptainCards?: ActedCaptainCardsMap;
}

/**
 * React hook that subscribes to local dismissed-action-item and acted-Captain-card
 * stores so all surfaces (in-thread cards, Focus Triage Deck, Slide-Over Drawer)
 * stay strictly synchronized in real time.
 */
export function usePendingActions(
  options: UsePendingActionsOptions,
): PendingActionsResult {
  const [localDismissedIds, setLocalDismissedIds] = useState<Set<string>>(() =>
    loadDismissedActionItemIds(),
  );
  const [actedVersion, setActedVersion] = useState(0);

  useEffect(() => {
    return subscribeDismissedActionItemIds((next) => {
      setLocalDismissedIds(next);
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onActedChanged = () => setActedVersion((v) => v + 1);
    const onStorage = (e: StorageEvent) => {
      if (e.key?.startsWith(CAPTAIN_ACTED_CARDS_STORAGE_PREFIX)) {
        setActedVersion((v) => v + 1);
      }
    };
    window.addEventListener(CAPTAIN_ACTED_CARDS_EVENT, onActedChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CAPTAIN_ACTED_CARDS_EVENT, onActedChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const mergedDismissed = useMemo(() => {
    if (!options.dismissedActionItemIds) return localDismissedIds;
    const merged = new Set(localDismissedIds);
    for (const id of options.dismissedActionItemIds) merged.add(id);
    return merged;
  }, [localDismissedIds, options.dismissedActionItemIds]);

  const actedCaptainCardsBySession = useMemo(() => {
    void actedVersion;
    const sessionIds = new Set<string>();
    if (options.activeSessionId) sessionIds.add(options.activeSessionId);
    for (const item of options.actionNeededItems ?? []) {
      if (item.sessionId) sessionIds.add(item.sessionId);
      if (item.kind === "agent_notification") {
        const meta = parseCaptainMilestoneActionPayload(
          (item.payload as AgentNotificationActionPayload).actionPayloadJson,
        );
        if (meta.captainSessionId) sessionIds.add(meta.captainSessionId);
      }
    }
    for (const notif of options.unreadNotifications ?? []) {
      if (notif.sessionId) sessionIds.add(notif.sessionId);
      const meta = parseCaptainMilestoneActionPayload(notif.actionPayloadJson);
      if (meta.captainSessionId) sessionIds.add(meta.captainSessionId);
    }
    const map: Record<string, ActedCaptainCardsMap> = {};
    for (const sid of sessionIds) {
      map[sid] = loadActedCaptainCards(sid);
    }
    if (options.activeSessionId && options.actedCaptainCards) {
      map[options.activeSessionId] = {
        ...(map[options.activeSessionId] ?? {}),
        ...options.actedCaptainCards,
      };
    }
    return map;
  }, [
    actedVersion,
    options.activeSessionId,
    options.actedCaptainCards,
    options.actionNeededItems,
    options.unreadNotifications,
  ]);

  return useMemo(
    () =>
      buildPendingActions({
        actionNeededItems: options.actionNeededItems,
        unreadNotifications: options.unreadNotifications,
        projectMetaById: options.projectMetaById,
        sessionTitleById: options.sessionTitleById,
        dismissedActionItemIds: mergedDismissed,
        actedCaptainCardsBySession,
        activeSessionId: options.activeSessionId,
        activeSessionTitle: options.activeSessionTitle,
        activeProjectId: options.activeProjectId,
        activeProjectName: options.activeProjectName,
        activeProjectAccentColor: options.activeProjectAccentColor,
        pendingPermissions: options.pendingPermissions,
        pendingQuestions: options.pendingQuestions,
        pendingQuestionMessageId: options.pendingQuestionMessageId,
        pendingQuestionCreatedAt: options.pendingQuestionCreatedAt,
        captainCards: options.captainCards,
        captainNotificationsLoaded: options.captainNotificationsLoaded,
      }),
    [
      options.actionNeededItems,
      options.unreadNotifications,
      options.projectMetaById,
      options.sessionTitleById,
      mergedDismissed,
      actedCaptainCardsBySession,
      options.activeSessionId,
      options.activeSessionTitle,
      options.activeProjectId,
      options.activeProjectName,
      options.activeProjectAccentColor,
      options.pendingPermissions,
      options.pendingQuestions,
      options.pendingQuestionMessageId,
      options.pendingQuestionCreatedAt,
      options.captainCards,
      options.captainNotificationsLoaded,
    ],
  );
}
