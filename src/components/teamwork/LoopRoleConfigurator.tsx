import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { probeAgentConfigOptions } from "../../api";
import type {
  AgentConnection,
  LoopRoleOverridePatch,
  SessionConfigOption,
  TeamworkTask,
  UpdateTeamworkRoleOverrides,
  UpdateTeamworkTaskPatch,
  WorkerNode,
} from "../../types";
import { formatRoleLabel } from "../../utils/roleLabels";
import { resolveConfigOptionForCommand } from "../../utils/slashCommands";
import { resolveLoopActorMeta } from "../../utils/teamworkConfig";
import type { LoopExecutionSummary } from "../../utils/workflowTaskMeta";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";

export type LoopRoleKey = "evaluator" | "optimizer";

export interface LoopRoleConfiguratorProps {
  task: TeamworkTask;
  loopSummary: LoopExecutionSummary;
  runConfigJson?: string | null;
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  onCancel: () => void;
  onUpdateTask?: (taskId: string, patch: UpdateTeamworkTaskPatch) => void;
  onRetryTask?: (
    taskId: string,
    role?: string | null,
    agentId?: string | null,
    configOptions?: Record<string, string> | null,
    roleOverrides?: UpdateTeamworkRoleOverrides | null,
  ) => void;
}

/**
 * Role-scoped bounded-loop Switch flow: choose Evaluator or Optimizer first,
 * then edit only that role's agent/model/target override.
 */
export default function LoopRoleConfigurator({
  task,
  loopSummary,
  runConfigJson,
  agents,
  workerNodes = [],
  onCancel,
  onUpdateTask,
  onRetryTask,
}: LoopRoleConfiguratorProps) {
  const { t } = useTranslation(["workflows", "teamwork"]);
  const [selectedRole, setSelectedRole] = useState<LoopRoleKey | null>(null);
  const [draftAgentId, setDraftAgentId] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftTargetNodeId, setDraftTargetNodeId] = useState("");
  const [probedByAgent, setProbedByAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});

  const phaseLabelFor = (role: LoopRoleKey) =>
    role === "evaluator"
      ? t("workflows:liveRun.loop.phaseEvaluator")
      : t("workflows:liveRun.loop.phaseOptimizer");

  const roleNameFor = (role: LoopRoleKey) => {
    const spec =
      role === "evaluator" ? loopSummary.evaluatorSpec : loopSummary.optimizerSpec;
    const actor = resolveLoopActorMeta(spec, agents, runConfigJson);
    const roleKey = actor?.role ?? spec?.role ?? null;
    return roleKey
      ? formatRoleLabel(roleKey)
      : phaseLabelFor(role);
  };

  const actorFor = (role: LoopRoleKey) =>
    resolveLoopActorMeta(
      role === "evaluator" ? loopSummary.evaluatorSpec : loopSummary.optimizerSpec,
      agents,
      runConfigJson,
    );

  const ensureAgentProbed = (agentId: string) => {
    if (!agentId || probedByAgent[agentId]) return;
    Promise.resolve(probeAgentConfigOptions?.(agentId))
      .then((opts) => {
        if (Array.isArray(opts)) {
          setProbedByAgent((prev) => ({ ...prev, [agentId]: opts }));
        }
      })
      .catch(() => {
        // ignore probe errors
      });
  };

  useEffect(() => {
    if (!selectedRole) return;
    const spec =
      selectedRole === "evaluator"
        ? loopSummary.evaluatorSpec
        : loopSummary.optimizerSpec;
    const actor = resolveLoopActorMeta(spec, agents, runConfigJson);
    const initialAgent = actor?.agentId ?? agents[0]?.id ?? "";
    setDraftAgentId(initialAgent);
    setDraftModel(actor?.model ?? "");
    setDraftTargetNodeId(spec?.targetNodeId ?? "");
    if (initialAgent) ensureAgentProbed(initialAgent);
    // Seed only when the user picks a role (or task changes), not on every
    // live task refresh while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRole, task.id]);

  const selectedSpec =
    selectedRole === "evaluator"
      ? loopSummary.evaluatorSpec
      : selectedRole === "optimizer"
        ? loopSummary.optimizerSpec
        : null;
  const selectedActor = selectedRole ? actorFor(selectedRole) : null;
  const selectedRoleName = selectedRole ? roleNameFor(selectedRole) : "";
  const modelConfigOpt = resolveConfigOptionForCommand(
    "model",
    probedByAgent[draftAgentId] ?? [],
  );

  const buildRoleOverrides = (): UpdateTeamworkRoleOverrides | null => {
    if (!selectedRole) return null;
    const nextOpts: Record<string, string> = {
      ...(selectedActor?.configOptions ?? {}),
    };
    const trimmedModel = draftModel.trim();
    if (trimmedModel) {
      nextOpts.model = trimmedModel;
    } else {
      delete nextOpts.model;
    }
    const patch: LoopRoleOverridePatch = {
      agentConnectionId: draftAgentId || null,
      model: trimmedModel || null,
      configOptions: nextOpts,
    };
    if (draftTargetNodeId !== (selectedSpec?.targetNodeId ?? "")) {
      patch.targetNodeId = draftTargetNodeId || null;
    }
    return { [selectedRole]: patch };
  };

  const isPending = task.status === "pending";
  const isRunning =
    task.status === "in_progress" || task.status === "running";
  const isDoneOrSkipped =
    task.status === "completed" || task.status === "skipped";

  return (
    <div
      data-testid="loop-role-configurator"
      onClick={(e) => e.stopPropagation()}
      className="rounded-lg border border-border bg-background/90 p-2.5 space-y-2 text-[11px]"
    >
      {!selectedRole ? (
        <>
          <div className="font-medium text-foreground">
            {t("teamwork:dag.switchLoopRoleTitle")}
          </div>
          <div
            role="group"
            aria-label={t("teamwork:dag.switchLoopRoleAria", {
              taskKey: task.task_key,
            })}
            className="space-y-1.5"
          >
            {(["evaluator", "optimizer"] as LoopRoleKey[]).map((role) => {
              const actor = actorFor(role);
              return (
                <button
                  key={role}
                  type="button"
                  data-testid={`loop-switch-role-${role}`}
                  onClick={() => setSelectedRole(role)}
                  className="w-full text-left rounded-md border border-border/80 hover:border-loop/50 hover:bg-loop/5 px-2.5 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-semibold text-foreground min-w-0">
                    <RefreshCw className="h-3 w-3 shrink-0 text-loop" />
                    <span>
                      {phaseLabelFor(role)} — {roleNameFor(role)}
                    </span>{" "}
                    <span className="font-mono font-normal text-[10px] text-muted-foreground break-words [overflow-wrap:anywhere]">
                      {actor
                        ? `(${t("teamwork:dag.loopRoleCurrent", {
                            actor: actor.readout,
                          })})`
                        : `(${t("teamwork:dag.loopRoleNotConfigured")})`}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={onCancel}
            >
              {t("teamwork:dag.switchLoopRoleCancel")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="font-medium text-foreground min-w-0 truncate">
              {t("teamwork:dag.switchLoopRoleHeader", {
                role: phaseLabelFor(selectedRole),
                name: selectedRoleName,
              })}
            </div>
            <button
              type="button"
              aria-label={t("teamwork:dag.switchLoopRoleBack")}
              onClick={() => setSelectedRole(null)}
              className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground shrink-0"
            >
              <ArrowLeft className="h-3 w-3" />
              {t("teamwork:dag.switchLoopRoleBack")}
            </button>
          </div>
          {agents.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("teamwork:dag.loopRoleAgentFieldLabel")}
              </div>
              <SearchableConfigSelect
                ariaLabel={t("teamwork:dag.switchLoopRoleAgentAria", {
                  role: selectedRoleName,
                })}
                optionName={t("teamwork:dag.loopRoleAgentLabel")}
                choices={agents.map((a) => ({
                  value: a.id,
                  name: a.name,
                }))}
                value={draftAgentId}
                placeholder={t("teamwork:dag.selectAgentPlaceholder")}
                variant="compact"
                stopPropagation
                onChange={(val) => {
                  setDraftAgentId(val);
                  setDraftModel("");
                  ensureAgentProbed(val);
                }}
              />
            </div>
          )}
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("teamwork:dag.loopRoleModelFieldLabel")}
            </div>
            {modelConfigOpt && modelConfigOpt.options.length > 0 ? (
              <SearchableConfigSelect
                ariaLabel={t("teamwork:dag.switchLoopRoleModelAria", {
                  role: selectedRoleName,
                })}
                optionName={t("teamwork:dag.loopRoleModelLabel")}
                choices={modelConfigOpt.options.map((o) => ({
                  value: o.value,
                  name: o.name,
                }))}
                value={draftModel}
                placeholder={t("teamwork:dag.selectModelPlaceholder")}
                variant="compact"
                stopPropagation
                onChange={(val) => setDraftModel(val)}
              />
            ) : (
              <input
                type="text"
                aria-label={t("teamwork:dag.switchLoopRoleModelAria", {
                  role: selectedRoleName,
                })}
                value={draftModel}
                onChange={(e) => setDraftModel(e.target.value)}
                placeholder={t("teamwork:dag.modelOverridePlaceholder")}
                className="w-full h-7 rounded-md border border-input bg-background px-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              />
            )}
          </div>
          {workerNodes.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("teamwork:dag.loopRoleTargetFieldLabel")}
              </div>
              <SearchableConfigSelect
                ariaLabel={t("teamwork:dag.switchLoopRoleTargetAria", {
                  role: selectedRoleName,
                })}
                optionName={t("teamwork:dag.loopRoleTargetLabel")}
                choices={workerNodes
                  .filter((n) => n.enabled)
                  .map((n) => ({
                    value: n.id,
                    name: n.os
                      ? `${n.name} (${n.os}${n.arch ? `/${n.arch}` : ""})`
                      : n.name,
                  }))}
                value={draftTargetNodeId}
                emptyOptionLabel={t("teamwork:dag.loopRoleTargetLocal")}
                variant="compact"
                stopPropagation
                onChange={(val) => setDraftTargetNodeId(val)}
              />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={onCancel}
            >
              {t("teamwork:dag.switchLoopRoleCancel")}
            </Button>
            {onUpdateTask && (isPending || isDoneOrSkipped || isRunning) && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const overrides = buildRoleOverrides();
                  if (overrides) {
                    onUpdateTask(task.id, { roleOverrides: overrides });
                  }
                  onCancel();
                }}
              >
                {isRunning
                  ? t("teamwork:dag.switchLoopRoleSaveNextPass")
                  : t("teamwork:dag.switchLoopRoleSave")}
              </Button>
            )}
            {onRetryTask && isDoneOrSkipped && (
              <Button
                type="button"
                size="sm"
                className="h-6 px-2.5 text-[11px]"
                onClick={() => {
                  const overrides = buildRoleOverrides();
                  onRetryTask(task.id, null, null, null, overrides);
                  onCancel();
                }}
              >
                <RefreshCw className="h-3 w-3 mr-1" />
                {t("teamwork:dag.switchLoopRoleSaveAndRerun")}
              </Button>
            )}
            {onRetryTask && isRunning && (
              <Button
                type="button"
                size="sm"
                className="h-6 px-2.5 text-[11px]"
                onClick={() => {
                  const overrides = buildRoleOverrides();
                  onRetryTask(task.id, null, null, null, overrides);
                  onCancel();
                }}
              >
                <RefreshCw className="h-3 w-3 mr-1" />
                {t("teamwork:dag.switchLoopRoleRestart")}
              </Button>
            )}
            {onRetryTask && !isPending && !isDoneOrSkipped && !isRunning && (
              <Button
                type="button"
                size="sm"
                className="h-6 px-2.5 text-[11px]"
                onClick={() => {
                  const overrides = buildRoleOverrides();
                  onRetryTask(task.id, null, null, null, overrides);
                  onCancel();
                }}
              >
                <RefreshCw className="h-3 w-3 mr-1" />
                {t("teamwork:dag.switchLoopRoleApplyRetry")}
              </Button>
            )}
            {!onRetryTask && onUpdateTask && !(isPending || isDoneOrSkipped || isRunning) && (
              <Button
                type="button"
                size="sm"
                className="h-6 px-2.5 text-[11px]"
                onClick={() => {
                  const overrides = buildRoleOverrides();
                  if (overrides) {
                    onUpdateTask(task.id, { roleOverrides: overrides });
                  }
                  onCancel();
                }}
              >
                {t("teamwork:dag.switchLoopRoleSave")}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
