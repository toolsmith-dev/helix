import type {
  TeamworkRun,
  TeamworkTask,
  WorkflowApprovalGateActionPayload,
} from "../types";
import type { PendingActionItem } from "../hooks/usePendingActions";
import { getTaskNodeKind } from "./workflowTaskMeta";

/**
 * Stable identity for a workflow human gate: the owning run plus the gate task.
 * Used to match the inline gate card with the docked Focus Triage Deck card.
 */
export function workflowGateIdentity(runId: string, taskId: string): string {
  return `${runId}:${taskId}`;
}

/**
 * Resolves the human-gate task currently rendered inline for a teamwork run.
 * Mirrors the condition used by `TeamworkMissionCard`.
 */
export function resolveInlineGateTask(
  run: TeamworkRun | null | undefined,
  tasks: TeamworkTask[],
): TeamworkTask | null {
  if (!run) return null;
  return (
    tasks.find((item) => item.status === "awaiting_gate") ??
    (run.status === "awaiting_gate"
      ? (tasks.find((item) => getTaskNodeKind(item) === "human_gate") ?? null)
      : null)
  );
}

/**
 * Extracts the gate identity from a pending action item when it represents a
 * workflow approval gate. Returns null for all other pending action kinds.
 */
export function pendingItemGateIdentity(
  item: PendingActionItem | null | undefined,
): string | null {
  if (!item || item.kind !== "workflow_gate") return null;
  const payload =
    item.workflowGatePayload ??
    (item.actionNeededItem?.kind === "workflow_approval_gate"
      ? (item.actionNeededItem.payload as WorkflowApprovalGateActionPayload)
      : undefined);
  if (!payload?.runId || !payload?.taskId) return null;
  return workflowGateIdentity(payload.runId, payload.taskId);
}
