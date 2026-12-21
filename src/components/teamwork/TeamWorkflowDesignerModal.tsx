import {
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  GitBranch,
  GripVertical,
  LayoutGrid,
  Plus,
  RotateCcw,
  Save,
  Server,
  Sparkles,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  TeamRoleConfig,
  TeamWorkflowDefinition,
  TeamWorkflowEdge,
  TeamWorkflowMode,
  TeamWorkflowNode,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { getRoleVisualMeta } from "./TeamworkSetupPanel";
import {
  WORKFLOW_STARTER_TEMPLATES,
  layoutWorkflowNodes,
  nextWorkflowNodeKey,
  validateWorkflowDag,
} from "./workflowTemplates";

const EMPTY_WORKER_NODES: WorkerNode[] = [];

export interface TeamWorkflowDesignerModalProps {
  isOpen: boolean;
  teamName?: string;
  roles: TeamRoleConfig[];
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  initialWorkflowMode: TeamWorkflowMode;
  initialWorkflow: TeamWorkflowDefinition | null;
  onClose: () => void;
  onSave: (
    workflowMode: TeamWorkflowMode,
    workflow: TeamWorkflowDefinition | null,
  ) => void;
}

interface WorkflowStepNodeData extends Record<string, unknown> {
  step: TeamWorkflowNode;
  roleLabel: string;
  agentOverrideName: string | null;
  nodeOverrideName: string | null;
  hasCycleError: boolean;
  isSelected: boolean;
}

type WorkflowFlowNode = Node<WorkflowStepNodeData, "workflowStep">;

function getRoleAccentHex(roleKey: string): string {
  const key = roleKey.toLowerCase();
  if (key === "planner" || /plan|architect|producer|design/.test(key)) {
    return "#a78bfa";
  }
  if (key === "tester" || /test|qa|playtest|verify/.test(key)) {
    return "#34d399";
  }
  if (key === "reviewer" || /review|audit|critic/.test(key)) {
    return "#fbbf24";
  }
  if (
    key === "implementer" ||
    /implement|engineer|dev|code|gameplay|system/.test(key)
  ) {
    return "#38bdf8";
  }
  return "#818cf8";
}

function getRoleTopBarClass(roleKey: string): string {
  const key = roleKey.toLowerCase();
  if (key === "planner" || /plan|architect|producer|design/.test(key)) {
    return "bg-violet-500";
  }
  if (key === "tester" || /test|qa|playtest|verify/.test(key)) {
    return "bg-emerald-500";
  }
  if (key === "reviewer" || /review|audit|critic/.test(key)) {
    return "bg-amber-500";
  }
  if (
    key === "implementer" ||
    /implement|engineer|dev|code|gameplay|system/.test(key)
  ) {
    return "bg-sky-500";
  }
  return "bg-primary";
}

/**
 * Returns true if adding directed edge `source -> target` would introduce a cycle.
 */
export function wouldCreateCycle(
  source: string,
  target: string,
  edges: TeamWorkflowEdge[],
): boolean {
  if (!source || !target) return false;
  if (source === target) return true;

  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adj.get(edge.source) ?? [];
    list.push(edge.target);
    adj.set(edge.source, list);
  }

  // If `source` is reachable from `target`, then `source -> target` closes a cycle.
  const visited = new Set<string>();
  const stack = [target];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === source) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of adj.get(curr) ?? []) {
      if (!visited.has(next)) {
        stack.push(next);
      }
    }
  }
  return false;
}

function getUpstreamAncestors(
  nodeKey: string,
  edges: TeamWorkflowEdge[],
): Set<string> {
  const parents = new Map<string, string[]>();
  for (const e of edges) {
    const list = parents.get(e.target) ?? [];
    list.push(e.source);
    parents.set(e.target, list);
  }
  const ancestors = new Set<string>();
  const stack = [...(parents.get(nodeKey) ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (ancestors.has(curr)) continue;
    ancestors.add(curr);
    for (const p of parents.get(curr) ?? []) {
      if (!ancestors.has(p)) stack.push(p);
    }
  }
  return ancestors;
}

function WorkflowStepNode({ data }: NodeProps<WorkflowFlowNode>) {
  const {
    step,
    roleLabel,
    agentOverrideName,
    nodeOverrideName,
    hasCycleError,
    isSelected,
  } = data;
  const visual = getRoleVisualMeta(step.role);
  const RoleIcon = visual.Icon;

  return (
    <div
      data-testid={`workflow-node-${step.nodeKey}`}
      className={cn(
        "relative w-[256px] rounded-xl border bg-card/95 text-card-foreground shadow-md backdrop-blur-sm transition-all overflow-hidden",
        hasCycleError
          ? "border-destructive ring-2 ring-destructive/40"
          : isSelected
            ? "border-primary ring-2 ring-primary/35 shadow-lg"
            : "border-border/80 hover:border-primary/45",
      )}
    >
      {/* Role Accent Strip */}
      <div className={cn("h-1 w-full", getRoleTopBarClass(step.role))} />

      <Handle
        type="target"
        position={Position.Left}
        aria-label={`Incoming dependency handle for ${step.nodeKey}`}
        className="!w-3 !h-3 !rounded-full !bg-card !border-2 !border-primary/75 !-left-1.5"
      />
      <Handle
        type="source"
        position={Position.Right}
        aria-label={`Outgoing dependency handle for ${step.nodeKey}`}
        className="!w-3 !h-3 !rounded-full !bg-primary !border-2 !border-card !-right-1.5"
      />

      <div className="p-3 space-y-2">
        {/* Top Row: Step Key + Role Pill */}
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center px-1.5 py-0.5 rounded-md font-mono text-[10px] font-bold tracking-tight bg-primary/15 text-primary border border-primary/25 shrink-0">
            {step.nodeKey}
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium truncate max-w-[170px]",
              visual.activePillClass,
            )}
          >
            <RoleIcon className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{roleLabel}</span>
          </span>
        </div>

        {/* Title & Instructions Preview */}
        <div className="space-y-0.5">
          <div className="text-[13px] font-semibold text-foreground leading-snug truncate">
            {step.title || "Untitled Step"}
          </div>
          {step.instructions?.trim() ? (
            <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
              {step.instructions}
            </p>
          ) : (
            <p className="text-[11px] text-muted-foreground/60 italic">
              Inherits role instructions
            </p>
          )}
        </div>

        {/* Metadata Badges */}
        {(step.useWorktree ||
          agentOverrideName ||
          nodeOverrideName ||
          step.reworkTargetNodeKey) && (
          <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-border/50">
            {step.useWorktree && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-400 text-[10px] font-medium">
                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                Worktree
              </span>
            )}
            {agentOverrideName && (
              <span
                title={`Agent override: ${agentOverrideName}`}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border bg-muted/70 text-foreground/85 text-[10px] font-medium max-w-[115px]"
              >
                <Cpu className="h-2.5 w-2.5 shrink-0 text-primary" />
                <span className="truncate">{agentOverrideName}</span>
              </span>
            )}
            {nodeOverrideName && (
              <span
                title={`Worker node override: ${nodeOverrideName}`}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-400 text-[10px] font-medium max-w-[110px]"
              >
                <Server className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{nodeOverrideName}</span>
              </span>
            )}
            {step.reworkTargetNodeKey && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-amber-500/35 bg-amber-500/15 text-amber-400 text-[10px] font-medium">
                <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                Rework → {step.reworkTargetNodeKey}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ReworkLoopEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
}: EdgeProps) {
  const dx = Math.abs(sourceX - targetX);
  const archDrop = Math.min(150, Math.max(78, dx * 0.28 + 56));
  const controlY = Math.max(sourceY, targetY) + archDrop;
  const path = `M ${sourceX} ${sourceY} C ${sourceX} ${controlY}, ${targetX} ${controlY}, ${targetX} ${targetY}`;
  const labelX = (sourceX + targetX) / 2;
  const labelY = 0.25 * sourceY + 0.5 * controlY + 0.25 * targetY;

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke: "#f59e0b",
          strokeWidth: 2,
          strokeDasharray: "6 4",
        }}
      />
      <EdgeLabelRenderer>
        <div
          style={{
            position: "absolute",
            transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
            pointerEvents: "none",
          }}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-amber-500/45 bg-card/95 text-amber-400 text-[10px] font-semibold shadow-sm backdrop-blur-sm"
        >
          <RotateCcw className="h-2.5 w-2.5" />
          <span>Rework</span>
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const NODE_TYPES = {
  workflowStep: WorkflowStepNode,
};

const EDGE_TYPES = {
  rework: ReworkLoopEdge,
};

const MODE_OPTIONS: Array<{
  value: TeamWorkflowMode;
  label: string;
  hint: string;
}> = [
  {
    value: "dynamic",
    label: "Dynamic",
    hint: "Planner creates the task DAG dynamically at run time",
  },
  {
    value: "direct",
    label: "Direct Run",
    hint: "Executes this exact workflow DAG immediately without a planner",
  },
  {
    value: "planner_hydrated",
    label: "Planner-Hydrated",
    hint: "Planner fills in step details while keeping this DAG topology",
  },
];

interface StudioInnerProps extends Omit<TeamWorkflowDesignerModalProps, "isOpen"> {}

function TeamWorkflowDesignerStudio({
  teamName,
  roles,
  agents,
  workerNodes = EMPTY_WORKER_NODES,
  initialWorkflowMode,
  initialWorkflow,
  onClose,
  onSave,
}: StudioInnerProps) {
  const { screenToFlowPosition, fitView } = useReactFlow();
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null);

  const [workflowMode, setWorkflowMode] =
    useState<TeamWorkflowMode>(initialWorkflowMode);
  const [workflowNodes, setWorkflowNodes] = useState<TeamWorkflowNode[]>(() => {
    if (!initialWorkflow || initialWorkflow.nodes.length === 0) return [];
    const hasMissingPositions = initialWorkflow.nodes.some((n) => !n.position);
    return hasMissingPositions
      ? layoutWorkflowNodes(initialWorkflow).nodes
      : initialWorkflow.nodes.map((n) => ({
          ...n,
          configOptions: { ...(n.configOptions ?? {}) },
          position: n.position ? { ...n.position } : { x: 80, y: 80 },
        }));
  });
  const [workflowEdges, setWorkflowEdges] = useState<TeamWorkflowEdge[]>(() =>
    initialWorkflow?.edges
      ? initialWorkflow.edges.map((e) => ({ ...e }))
      : [],
  );
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(
    () => initialWorkflow?.nodes?.[0]?.nodeKey ?? null,
  );
  const [cycleNotice, setCycleNotice] = useState<string | null>(null);
  const [showIssuesPopover, setShowIssuesPopover] = useState(false);

  const cycleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerCycleNotice = useCallback((msg: string) => {
    setCycleNotice(msg);
    if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
    cycleTimerRef.current = setTimeout(() => setCycleNotice(null), 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const roleLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of roles) {
      map.set(r.role, r.label || r.role);
    }
    return map;
  }, [roles]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) map.set(a.id, a.name);
    return map;
  }, [agents]);

  const workerNodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of workerNodes) map.set(n.id, n.name);
    return map;
  }, [workerNodes]);

  const roleStepCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of workflowNodes) {
      counts.set(n.role, (counts.get(n.role) ?? 0) + 1);
    }
    return counts;
  }, [workflowNodes]);

  const validation = useMemo(() => {
    if (workflowMode === "dynamic" && workflowNodes.length === 0) {
      return {
        valid: true,
        errors: [],
        warnings: [],
        issues: [],
        cycleNodeKeys: [],
      };
    }
    return validateWorkflowDag(
      { nodes: workflowNodes, edges: workflowEdges },
      roles,
    );
  }, [workflowMode, workflowNodes, workflowEdges, roles]);

  const cycleNodeKeySet = useMemo(
    () => new Set(validation.cycleNodeKeys),
    [validation.cycleNodeKeys],
  );

  const selectedNode = useMemo(
    () => workflowNodes.find((n) => n.nodeKey === selectedNodeKey) ?? null,
    [workflowNodes, selectedNodeKey],
  );

  const rfNodes = useMemo<WorkflowFlowNode[]>(() => {
    return workflowNodes.map((step, idx) => ({
      id: step.nodeKey,
      type: "workflowStep",
      position: step.position ?? {
        x: 80 + (idx % 3) * 320,
        y: 80 + Math.floor(idx / 3) * 160,
      },
      selected: step.nodeKey === selectedNodeKey,
      data: {
        step,
        roleLabel: roleLabelByKey.get(step.role) ?? step.role,
        agentOverrideName: step.agentConnectionId
          ? (agentNameById.get(step.agentConnectionId) ??
            step.agentConnectionId)
          : null,
        nodeOverrideName: step.targetNodeId
          ? (workerNodeNameById.get(step.targetNodeId) ?? step.targetNodeId)
          : null,
        hasCycleError: cycleNodeKeySet.has(step.nodeKey),
        isSelected: step.nodeKey === selectedNodeKey,
      },
    }));
  }, [
    workflowNodes,
    selectedNodeKey,
    roleLabelByKey,
    agentNameById,
    workerNodeNameById,
    cycleNodeKeySet,
  ]);

  const rfEdges = useMemo<Edge[]>(() => {
    const nodeKeys = new Set(workflowNodes.map((n) => n.nodeKey));
    const depEdges: Edge[] = workflowEdges
      .filter((e) => nodeKeys.has(e.source) && nodeKeys.has(e.target))
      .map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: "smoothstep",
        animated: false,
        style: {
          stroke: "hsl(var(--muted-foreground) / 0.65)",
          strokeWidth: 2,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 16,
          height: 16,
          color: "hsl(var(--muted-foreground))",
        },
      }));

    const reworkEdges: Edge[] = workflowNodes
      .filter(
        (n) =>
          n.reworkTargetNodeKey &&
          n.reworkTargetNodeKey !== n.nodeKey &&
          nodeKeys.has(n.reworkTargetNodeKey),
      )
      .map((n) => ({
        id: `rework-${n.nodeKey}-${n.reworkTargetNodeKey}`,
        source: n.nodeKey,
        target: n.reworkTargetNodeKey!,
        type: "rework",
        selectable: false,
        deletable: false,
        focusable: false,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 16,
          height: 16,
          color: "#f59e0b",
        },
      }));

    return [...depEdges, ...reworkEdges];
  }, [workflowNodes, workflowEdges]);

  const addRoleStep = useCallback(
    (roleCfg: TeamRoleConfig, explicitPos?: { x: number; y: number }) => {
      setWorkflowNodes((prev) => {
        const nodeKey = nextWorkflowNodeKey(prev);
        const existingCount = prev.filter((n) => n.role === roleCfg.role).length;
        const baseTitle = roleCfg.label?.trim() || roleCfg.role;
        const title =
          existingCount > 0 ? `${baseTitle} ${existingCount + 1}` : baseTitle;
        const position = explicitPos ?? {
          x: 80 + (prev.length % 4) * 300,
          y: 80 + Math.floor(prev.length / 4) * 160,
        };
        const nextNode: TeamWorkflowNode = {
          nodeKey,
          role: roleCfg.role,
          title,
          instructions: roleCfg.instructions ?? "",
          acceptanceCriteria: "",
          useWorktree: false,
          agentConnectionId: null,
          configOptions: {},
          targetNodeId: null,
          reworkTargetNodeKey: null,
          position,
        };
        setSelectedNodeKey(nodeKey);
        return [...prev, nextNode];
      });
      setWorkflowMode((prev) => (prev === "dynamic" ? "direct" : prev));
    },
    [],
  );

  const updateSelectedNode = useCallback(
    (patch: Partial<TeamWorkflowNode>) => {
      if (!selectedNodeKey) return;
      setWorkflowNodes((prev) =>
        prev.map((n) =>
          n.nodeKey === selectedNodeKey ? { ...n, ...patch } : n,
        ),
      );
    },
    [selectedNodeKey],
  );

  const deleteStep = useCallback((nodeKey: string) => {
    setWorkflowNodes((prev) =>
      prev
        .filter((n) => n.nodeKey !== nodeKey)
        .map((n) =>
          n.reworkTargetNodeKey === nodeKey
            ? { ...n, reworkTargetNodeKey: null }
            : n,
        ),
    );
    setWorkflowEdges((prev) =>
      prev.filter((e) => e.source !== nodeKey && e.target !== nodeKey),
    );
    setSelectedNodeKey((prev) => (prev === nodeKey ? null : prev));
  }, []);

  const handleNodesChange: OnNodesChange<WorkflowFlowNode> = useCallback(
    (changes) => {
      const removedKeys = new Set<string>();
      const positionUpdates = new Map<string, { x: number; y: number }>();

      for (const change of changes) {
        if (change.type === "position" && change.position) {
          positionUpdates.set(change.id, {
            x: Math.round(change.position.x),
            y: Math.round(change.position.y),
          });
        } else if (change.type === "select" && change.selected) {
          setSelectedNodeKey(change.id);
        } else if (change.type === "remove") {
          removedKeys.add(change.id);
        }
      }

      if (removedKeys.size > 0) {
        setWorkflowNodes((prev) =>
          prev
            .filter((n) => !removedKeys.has(n.nodeKey))
            .map((n) =>
              n.reworkTargetNodeKey && removedKeys.has(n.reworkTargetNodeKey)
                ? { ...n, reworkTargetNodeKey: null }
                : n,
            ),
        );
        setWorkflowEdges((prev) =>
          prev.filter(
            (e) => !removedKeys.has(e.source) && !removedKeys.has(e.target),
          ),
        );
        setSelectedNodeKey((prev) =>
          prev && removedKeys.has(prev) ? null : prev,
        );
      } else if (positionUpdates.size > 0) {
        setWorkflowNodes((prev) =>
          prev.map((n) => {
            const pos = positionUpdates.get(n.nodeKey);
            return pos ? { ...n, position: pos } : n;
          }),
        );
      }
    },
    [],
  );

  const handleEdgesChange: OnEdgesChange<Edge> = useCallback((changes) => {
    const removedIds = new Set<string>();
    for (const change of changes) {
      if (change.type === "remove") {
        removedIds.add(change.id);
      }
    }
    if (removedIds.size > 0) {
      setWorkflowEdges((prev) => prev.filter((e) => !removedIds.has(e.id)));
    }
  }, []);

  const isValidConnection = useCallback(
    (connection: Edge | Connection) => {
      const source = connection.source;
      const target = connection.target;
      if (!source || !target || source === target) return false;
      if (
        workflowEdges.some((e) => e.source === source && e.target === target)
      ) {
        return false;
      }
      return !wouldCreateCycle(source, target, workflowEdges);
    },
    [workflowEdges],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      const source = connection.source;
      const target = connection.target;
      if (!source || !target) return;
      if (source === target) {
        triggerCycleNotice(
          `Step ${source} cannot depend on itself.`,
        );
        return;
      }
      if (
        workflowEdges.some((e) => e.source === source && e.target === target)
      ) {
        return;
      }
      if (wouldCreateCycle(source, target, workflowEdges)) {
        triggerCycleNotice(
          `Cannot connect ${source} → ${target}: dependency cycles are not allowed. Use Rework Target in the inspector for loop-backs.`,
        );
        return;
      }
      setWorkflowEdges((prev) => [
        ...prev,
        { id: `e-${source}-${target}`, source, target },
      ]);
    },
    [workflowEdges, triggerCycleNotice],
  );

  const handleAutoLayout = useCallback(() => {
    if (workflowNodes.length === 0) return;
    const laidOut = layoutWorkflowNodes({
      nodes: workflowNodes,
      edges: workflowEdges,
    });
    setWorkflowNodes(laidOut.nodes);
    setTimeout(() => {
      try {
        fitView({ padding: 0.22, duration: 240 });
      } catch {
        // ignore in test environments without layout metrics
      }
    }, 20);
  }, [workflowNodes, workflowEdges, fitView]);

  const handleApplyTemplate = useCallback(
    (templateId: (typeof WORKFLOW_STARTER_TEMPLATES)[number]["id"]) => {
      const tpl = WORKFLOW_STARTER_TEMPLATES.find((t) => t.id === templateId);
      if (!tpl) return;
      const built = tpl.build(roles);
      setWorkflowNodes(built.nodes);
      setWorkflowEdges(built.edges);
      setSelectedNodeKey(built.nodes[0]?.nodeKey ?? null);
      setWorkflowMode((prev) => (prev === "dynamic" ? "direct" : prev));
      setCycleNotice(null);
      setTimeout(() => {
        try {
          fitView({ padding: 0.22, duration: 240 });
        } catch {
          // ignore in test environments
        }
      }, 20);
    },
    [roles, fitView],
  );

  const handleClear = useCallback(() => {
    setWorkflowNodes([]);
    setWorkflowEdges([]);
    setSelectedNodeKey(null);
    setCycleNotice(null);
  }, []);

  const handlePaletteDragStart = (
    e: DragEvent<HTMLDivElement>,
    roleKey: string,
  ) => {
    e.dataTransfer.setData("application/x-helix-role", roleKey);
    e.dataTransfer.effectAllowed = "copy";
  };

  const handleCanvasDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleCanvasDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const roleKey = e.dataTransfer.getData("application/x-helix-role");
    if (!roleKey) return;
    const roleCfg = roles.find((r) => r.role === roleKey);
    if (!roleCfg) return;
    let position = { x: 160, y: 120 };
    try {
      const projected = screenToFlowPosition({
        x: e.clientX,
        y: e.clientY,
      });
      position = {
        x: Math.round(projected.x / 20) * 20,
        y: Math.round(projected.y / 20) * 20,
      };
    } catch {
      // fallback if ReactFlow viewport is not measured
    }
    addRoleStep(roleCfg, position);
  };

  const handleSave = () => {
    if (!validation.valid) return;
    if (workflowNodes.length === 0) {
      onSave("dynamic", null);
      return;
    }
    onSave(workflowMode, {
      nodes: workflowNodes.map((n) => ({ ...n })),
      edges: workflowEdges.map((e) => ({ ...e })),
    });
  };

  const roleChoices = useMemo<SelectChoice[]>(() => {
    const list: SelectChoice[] = roles.map((r) => ({
      value: r.role,
      name: r.label || r.role,
      description: r.role,
    }));
    if (
      selectedNode &&
      !list.some((c) => c.value === selectedNode.role) &&
      selectedNode.role
    ) {
      list.push({
        value: selectedNode.role,
        name: selectedNode.role,
        description: "custom role",
      });
    }
    return list;
  }, [roles, selectedNode]);

  const agentChoices = useMemo<SelectChoice[]>(
    () =>
      agents
        .filter((a) => a.transport !== "hermes-gateway")
        .map((a) => ({
          value: a.id,
          name: a.name,
          description: a.is_default ? `${a.transport} · default` : a.transport,
        })),
    [agents],
  );

  const workerNodeChoices = useMemo<SelectChoice[]>(
    () =>
      workerNodes
        .filter((n) => n.enabled)
        .map((n) => ({
          value: n.id,
          name: n.os ? `${n.name} (${n.os})` : n.name,
          description: n.kind,
        })),
    [workerNodes],
  );

  const reworkTargetChoices = useMemo<SelectChoice[]>(() => {
    if (!selectedNode) return [];
    const ancestors = getUpstreamAncestors(selectedNode.nodeKey, workflowEdges);
    return workflowNodes
      .filter((n) => n.nodeKey !== selectedNode.nodeKey)
      .sort((a, b) => {
        const aAnc = ancestors.has(a.nodeKey) ? 0 : 1;
        const bAnc = ancestors.has(b.nodeKey) ? 0 : 1;
        if (aAnc !== bAnc) return aAnc - bAnc;
        return a.nodeKey.localeCompare(b.nodeKey);
      })
      .map((n) => ({
        value: n.nodeKey,
        name: `${n.nodeKey} — ${n.title || n.role}`,
        description: ancestors.has(n.nodeKey)
          ? "Upstream dependency"
          : "Other step",
      }));
  }, [selectedNode, workflowNodes, workflowEdges]);

  const incomingEdgesForSelected = useMemo(() => {
    if (!selectedNode) return [];
    return workflowEdges.filter((e) => e.target === selectedNode.nodeKey);
  }, [selectedNode, workflowEdges]);

  const addDependencyChoices = useMemo<SelectChoice[]>(() => {
    if (!selectedNode) return [];
    const existingSources = new Set(
      incomingEdgesForSelected.map((e) => e.source),
    );
    return workflowNodes
      .filter(
        (n) =>
          n.nodeKey !== selectedNode.nodeKey &&
          !existingSources.has(n.nodeKey) &&
          !wouldCreateCycle(n.nodeKey, selectedNode.nodeKey, workflowEdges),
      )
      .map((n) => ({
        value: n.nodeKey,
        name: `${n.nodeKey} — ${n.title || n.role}`,
        description: roleLabelByKey.get(n.role) ?? n.role,
      }));
  }, [
    selectedNode,
    incomingEdgesForSelected,
    workflowNodes,
    workflowEdges,
    roleLabelByKey,
  ]);

  const reworkCount = useMemo(
    () => workflowNodes.filter((n) => Boolean(n.reworkTargetNodeKey)).length,
    [workflowNodes],
  );

  const saveDisabled = !validation.valid;

  return (
    <div
      data-testid="workflow-designer-backdrop"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-[2px] p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Visual Workflow Designer"
        onClick={(e) => e.stopPropagation()}
        className="w-full h-full max-w-[1600px] max-h-[96dvh] flex flex-col rounded-2xl border border-border bg-background text-foreground shadow-2xl overflow-hidden"
      >
        {/* Top Studio Bar */}
        <header className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 border-b border-border bg-card/80 backdrop-blur-sm">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg border border-primary/30 bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <Workflow className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground leading-tight truncate">
                {teamName ? `${teamName} — Workflow Studio` : "Workflow Studio"}
              </h2>
              <p className="text-[11px] text-muted-foreground truncate">
                Design custom multi-agent DAGs, parallel tracks, and rework loops
              </p>
            </div>
          </div>

          {/* Execution Mode Segmented Control */}
          <div
            role="radiogroup"
            aria-label="Workflow execution mode"
            className="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5"
          >
            {MODE_OPTIONS.map((opt) => {
              const active = workflowMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={opt.hint}
                  onClick={() => setWorkflowMode(opt.value)}
                  className={cn(
                    "px-2.5 py-1 rounded-md text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                    active
                      ? "bg-card text-foreground shadow-sm border border-border/80"
                      : "text-muted-foreground hover:text-foreground border border-transparent",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Validation Pill + Canvas Actions + Cancel/Save */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {/* Validation Status Pill */}
            <div className="relative">
              <button
                type="button"
                data-testid="workflow-validation-pill"
                onClick={() => setShowIssuesPopover((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[11px] font-medium transition-colors",
                  !validation.valid
                    ? "border-destructive/45 bg-destructive/15 text-destructive hover:bg-destructive/20"
                    : validation.warnings.length > 0
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-400 hover:bg-amber-500/20"
                      : "border-emerald-500/35 bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/20",
                )}
              >
                {!validation.valid ? (
                  <>
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {validation.errors.length} error
                      {validation.errors.length === 1 ? "" : "s"}
                    </span>
                  </>
                ) : validation.warnings.length > 0 ? (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {validation.warnings.length} warning
                      {validation.warnings.length === 1 ? "" : "s"}
                    </span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {workflowNodes.length === 0
                        ? "Dynamic Ready"
                        : `Valid · ${workflowNodes.length} step${workflowNodes.length === 1 ? "" : "s"}`}
                    </span>
                  </>
                )}
              </button>

              {showIssuesPopover && validation.issues.length > 0 && (
                <div
                  role="status"
                  className="absolute right-0 top-full mt-1.5 z-30 w-80 rounded-xl border border-border bg-popover p-3 shadow-xl space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground">
                      Validation Diagnostics
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowIssuesPopover(false)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <ul className="space-y-1 max-h-48 overflow-y-auto">
                    {validation.issues.map((issue, idx) => (
                      <li
                        key={`${issue.code}-${idx}`}
                        className={cn(
                          "rounded-md px-2 py-1 text-[11px] leading-snug",
                          issue.severity === "error"
                            ? "bg-destructive/10 text-destructive"
                            : "bg-amber-500/10 text-amber-300",
                        )}
                      >
                        {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="h-4 w-px bg-border/80 mx-0.5 hidden sm:block" />

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={workflowNodes.length === 0}
              onClick={handleAutoLayout}
              className="h-7 px-2.5 text-xs gap-1.5"
              title="Automatically arrange steps left-to-right by stage"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span>Auto-layout</span>
            </Button>

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={workflowNodes.length === 0}
              onClick={handleClear}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive gap-1"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Clear</span>
            </Button>

            <div className="h-4 w-px bg-border/80 mx-0.5 hidden sm:block" />

            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onClose}
              className="h-7 px-2.5 text-xs"
            >
              Cancel
            </Button>

            <Button
              type="button"
              size="sm"
              disabled={saveDisabled}
              onClick={handleSave}
              className="h-7 px-3 text-xs gap-1.5"
            >
              <Save className="h-3.5 w-3.5" />
              <span>Save Workflow</span>
            </Button>
          </div>
        </header>

        {/* 3-Pane Studio Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Pane: Role Palette & Starter Templates */}
          <aside
            aria-label="Role Palette and Starter Templates"
            className="w-[268px] shrink-0 border-r border-border bg-card/45 flex flex-col min-h-0 overflow-y-auto"
          >
            {/* Role Palette */}
            <div className="p-3.5 space-y-2.5 border-b border-border/70">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Role Palette
                </span>
                <span className="text-[10px] text-muted-foreground">
                  Drag or +
                </span>
              </div>

              <div className="space-y-1.5">
                {roles.map((roleCfg) => {
                  const visual = getRoleVisualMeta(roleCfg.role);
                  const RoleIcon = visual.Icon;
                  const count = roleStepCounts.get(roleCfg.role) ?? 0;

                  return (
                    <div
                      key={roleCfg.role}
                      draggable
                      onDragStart={(e) =>
                        handlePaletteDragStart(e, roleCfg.role)
                      }
                      className="group flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/80 hover:border-primary/45 hover:bg-card px-2.5 py-2 transition-colors cursor-grab active:cursor-grabbing"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <GripVertical className="h-3.5 w-3.5 text-muted-foreground/50 group-hover:text-muted-foreground shrink-0" />
                        <span
                          className={cn(
                            "h-6 w-6 rounded-md border flex items-center justify-center shrink-0",
                            visual.iconBgClass,
                          )}
                        >
                          <RoleIcon className="h-3.5 w-3.5" />
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground truncate">
                            {roleCfg.label || roleCfg.role}
                          </div>
                          <div className="text-[10px] text-muted-foreground font-mono truncate">
                            {roleCfg.role}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {count > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-mono text-[10px] tabular-nums">
                            {count}
                          </span>
                        )}
                        <button
                          type="button"
                          aria-label={`Add ${roleCfg.label || roleCfg.role} step`}
                          title={`Add ${roleCfg.label || roleCfg.role} step`}
                          onClick={() => addRoleStep(roleCfg)}
                          className="h-6 w-6 rounded-md border border-border/70 bg-card hover:bg-primary hover:text-primary-foreground hover:border-primary flex items-center justify-center text-muted-foreground transition-colors"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <p className="text-[10px] text-muted-foreground leading-relaxed">
                Add multiple steps per role for parallel tracks or multi-stage
                pipelines.
              </p>
            </div>

            {/* Starter Templates */}
            <div className="p-3.5 space-y-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <Sparkles className="h-3 w-3 text-primary" />
                <span>Starter Templates</span>
              </div>

              <div className="space-y-1.5">
                {WORKFLOW_STARTER_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => handleApplyTemplate(tpl.id)}
                    className="w-full text-left rounded-lg border border-border/80 bg-background/75 hover:border-primary/50 hover:bg-primary/5 px-2.5 py-2 transition-all space-y-0.5 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                  >
                    <div className="text-xs font-semibold text-foreground group-hover:text-primary transition-colors">
                      {tpl.name}
                    </div>
                    <p className="text-[10px] text-muted-foreground leading-snug">
                      {tpl.description}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          </aside>

          {/* Center Pane: @xyflow/react Canvas */}
          <main
            ref={canvasWrapperRef}
            onDragOver={handleCanvasDragOver}
            onDrop={handleCanvasDrop}
            className="helix-workflow-canvas relative flex-1 min-w-0 min-h-0 bg-background"
          >
            {cycleNotice && (
              <div
                role="alert"
                className="absolute top-3 left-1/2 -translate-x-1/2 z-20 max-w-lg flex items-center gap-2 rounded-xl border border-amber-500/45 bg-card/95 backdrop-blur-md px-3.5 py-2 text-xs text-amber-300 shadow-xl"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span className="leading-snug">{cycleNotice}</span>
                <button
                  type="button"
                  aria-label="Dismiss cycle warning"
                  onClick={() => setCycleNotice(null)}
                  className="text-amber-300/70 hover:text-amber-200 ml-1"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              onNodesChange={handleNodesChange}
              onEdgesChange={handleEdgesChange}
              onConnect={handleConnect}
              isValidConnection={isValidConnection}
              onNodeClick={(_, node) => setSelectedNodeKey(node.id)}
              onPaneClick={() => setSelectedNodeKey(null)}
              snapToGrid
              snapGrid={[20, 20]}
              fitView
              fitViewOptions={{ padding: 0.24 }}
              deleteKeyCode={["Backspace", "Delete"]}
              proOptions={{ hideAttribution: true }}
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={20}
                size={1.2}
                color="hsl(var(--muted-foreground) / 0.24)"
              />
              <Controls showInteractive={false} position="bottom-left" />
              <MiniMap
                position="bottom-right"
                pannable
                zoomable
                nodeColor={(node) => {
                  const data = node.data as WorkflowStepNodeData | undefined;
                  return data?.step?.role
                    ? getRoleAccentHex(data.step.role)
                    : "#818cf8";
                }}
                maskColor="hsl(var(--background) / 0.65)"
              />
            </ReactFlow>

            {/* Empty Canvas Onboarding Overlay */}
            {workflowNodes.length === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                <div className="pointer-events-auto max-w-md rounded-2xl border border-border/80 bg-card/90 backdrop-blur-md p-6 text-center shadow-xl space-y-3">
                  <div className="mx-auto h-10 w-10 rounded-xl border border-primary/30 bg-primary/15 text-primary flex items-center justify-center">
                    <Workflow className="h-5 w-5" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-foreground">
                      Start Designing Your Workflow DAG
                    </h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Drag roles from the left palette onto the canvas, click{" "}
                      <span className="font-semibold text-foreground">+</span>{" "}
                      to add steps, or pick a 1-click starter template.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => handleApplyTemplate("linear_pipeline")}
                      className="h-7 px-3 text-xs gap-1.5"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Linear Pipeline
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => handleApplyTemplate("auto_from_roles")}
                      className="h-7 px-3 text-xs gap-1.5"
                    >
                      <LayoutGrid className="h-3.5 w-3.5" />
                      Auto-layout from Roles
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Subtle Canvas Legend */}
            {workflowNodes.length > 0 && (
              <div className="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-3 rounded-lg border border-border/70 bg-card/85 backdrop-blur-sm px-2.5 py-1 text-[10px] text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-4 h-0.5 bg-muted-foreground/70 rounded-full" />
                  Dependency
                </span>
                <span className="inline-flex items-center gap-1.5 text-amber-400">
                  <span className="w-4 border-t-2 border-dashed border-amber-500" />
                  Rework Loop
                </span>
              </div>
            )}
          </main>

          {/* Right Pane: Selected Step Inspector */}
          <aside
            aria-label="Step Inspector"
            className="w-[336px] shrink-0 border-l border-border bg-card/45 flex flex-col min-h-0"
          >
            {selectedNode ? (
              <>
                <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-border/70 bg-card/60">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="px-1.5 py-0.5 rounded-md font-mono text-[11px] font-bold bg-primary/15 text-primary border border-primary/25 shrink-0">
                      {selectedNode.nodeKey}
                    </span>
                    <span className="text-xs font-semibold text-foreground truncate">
                      Step Inspector
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label="Deselect step"
                    onClick={() => setSelectedNodeKey(null)}
                    className="h-6 w-6 rounded-md inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-3.5 text-xs">
                  {/* Title */}
                  <div className="space-y-1">
                    <label
                      htmlFor="workflow-step-title"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      Step Title
                    </label>
                    <Input
                      id="workflow-step-title"
                      aria-label="Step title"
                      value={selectedNode.title}
                      onChange={(e) =>
                        updateSelectedNode({ title: e.target.value })
                      }
                      placeholder="e.g. Implement API endpoints"
                      className="h-8 text-xs"
                    />
                  </div>

                  {/* Role Selector */}
                  <div className="space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground block">
                      Assigned Role
                    </span>
                    <SearchableConfigSelect
                      ariaLabel="Step role"
                      optionName="Assigned role"
                      choices={roleChoices}
                      value={selectedNode.role}
                      onChange={(val) => {
                        if (val) updateSelectedNode({ role: val });
                      }}
                      variant="compact"
                    />
                  </div>

                  {/* Instructions */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="workflow-step-instructions"
                        className="text-[11px] font-medium text-muted-foreground"
                      >
                        Step Instructions
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          const curr = selectedNode.instructions ?? "";
                          const sep =
                            curr.length > 0 && !curr.endsWith(" ") ? " " : "";
                          updateSelectedNode({
                            instructions: `${curr}${sep}{{goal}}`,
                          });
                        }}
                        className="px-1.5 py-0.5 rounded border border-primary/30 bg-primary/10 text-primary font-mono text-[10px] hover:bg-primary/20 transition-colors"
                        title="Insert {{goal}} placeholder"
                      >
                        + {"{{goal}}"}
                      </button>
                    </div>
                    <Textarea
                      id="workflow-step-instructions"
                      aria-label="Step instructions"
                      rows={4}
                      value={selectedNode.instructions ?? ""}
                      onChange={(e) =>
                        updateSelectedNode({ instructions: e.target.value })
                      }
                      placeholder="Describe what this step should accomplish. Use {{goal}} to inject the run goal..."
                      className="text-xs leading-relaxed resize-y"
                    />
                    <p className="text-[10px] text-muted-foreground">
                      Tip: Use{" "}
                      <code className="px-1 py-0.5 rounded bg-muted font-mono text-[10px] text-foreground">
                        {"{{goal}}"}
                      </code>{" "}
                      to interpolate the user&apos;s prompt at run time.
                    </p>
                  </div>

                  {/* Acceptance Criteria */}
                  <div className="space-y-1">
                    <label
                      htmlFor="workflow-step-criteria"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      Acceptance Criteria
                    </label>
                    <Textarea
                      id="workflow-step-criteria"
                      aria-label="Acceptance criteria"
                      rows={2}
                      value={selectedNode.acceptanceCriteria ?? ""}
                      onChange={(e) =>
                        updateSelectedNode({
                          acceptanceCriteria: e.target.value,
                        })
                      }
                      placeholder="Concrete checks required before marking complete..."
                      className="text-xs leading-relaxed resize-y"
                    />
                  </div>

                  {/* Worktree Isolation Switch */}
                  <div className="rounded-lg border border-border/80 bg-background/70 px-3 py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                        <GitBranch className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                        <span>Isolated Git Worktree</span>
                      </div>
                      <p className="text-[10px] text-muted-foreground">
                        Run this step on its own branch to avoid parallel edit
                        conflicts.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(selectedNode.useWorktree)}
                      aria-label="Use isolated git worktree"
                      onClick={() =>
                        updateSelectedNode({
                          useWorktree: !selectedNode.useWorktree,
                        })
                      }
                      className={cn(
                        "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                        selectedNode.useWorktree
                          ? "bg-primary"
                          : "bg-muted-foreground/30",
                      )}
                    >
                      <span
                        className={cn(
                          "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                          selectedNode.useWorktree
                            ? "translate-x-3.5"
                            : "translate-x-0.5",
                        )}
                      />
                    </button>
                  </div>

                  {/* Rework Target Loop-Back */}
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-1.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-400">
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Rework Loop-Back Target</span>
                    </div>
                    <p className="text-[10px] text-muted-foreground leading-snug">
                      If this step reports{" "}
                      <code className="font-mono text-foreground">
                        needs_rework
                      </code>
                      , automatically route feedback back to this upstream step.
                    </p>
                    <SearchableConfigSelect
                      ariaLabel="Rework target step"
                      optionName="Rework target"
                      choices={reworkTargetChoices}
                      value={selectedNode.reworkTargetNodeKey ?? ""}
                      emptyOptionLabel="None (no automatic rework loop)"
                      onChange={(val) =>
                        updateSelectedNode({
                          reworkTargetNodeKey: val || null,
                        })
                      }
                      variant="compact"
                    />
                  </div>

                  {/* Dependencies (Incoming Edges) */}
                  <div className="space-y-1.5 pt-1 border-t border-border/60">
                    <span className="text-[11px] font-medium text-muted-foreground block">
                      Depends On ({incomingEdgesForSelected.length})
                    </span>
                    {incomingEdgesForSelected.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {incomingEdgesForSelected.map((edge) => (
                          <span
                            key={edge.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border bg-muted/60 text-[10px] font-mono text-foreground"
                          >
                            {edge.source}
                            <button
                              type="button"
                              aria-label={`Remove dependency from ${edge.source}`}
                              onClick={() =>
                                setWorkflowEdges((prev) =>
                                  prev.filter((e) => e.id !== edge.id),
                                )
                              }
                              className="text-muted-foreground hover:text-destructive"
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    {addDependencyChoices.length > 0 && (
                      <SearchableConfigSelect
                        ariaLabel="Add upstream dependency"
                        optionName="Add dependency"
                        choices={addDependencyChoices}
                        value=""
                        placeholder="Add upstream dependency…"
                        onChange={(val) => {
                          if (!val) return;
                          handleConnect({
                            source: val,
                            target: selectedNode.nodeKey,
                            sourceHandle: null,
                            targetHandle: null,
                          });
                        }}
                        variant="compact"
                      />
                    )}
                  </div>

                  {/* Execution Overrides */}
                  <div className="space-y-2.5 pt-1 border-t border-border/60">
                    <span className="text-[11px] font-semibold text-foreground block">
                      Execution Overrides (Optional)
                    </span>
                    <div className="space-y-1">
                      <span className="text-[10px] text-muted-foreground block">
                        Agent Override
                      </span>
                      <SearchableConfigSelect
                        ariaLabel="Step agent override"
                        optionName="Agent override"
                        choices={agentChoices}
                        value={selectedNode.agentConnectionId ?? ""}
                        emptyOptionLabel="Inherit from role"
                        onChange={(val) =>
                          updateSelectedNode({
                            agentConnectionId: val || null,
                          })
                        }
                        variant="compact"
                      />
                    </div>

                    {(workerNodeChoices.length > 0 ||
                      selectedNode.targetNodeId) && (
                      <div className="space-y-1">
                        <span className="text-[10px] text-muted-foreground flex items-center gap-1">
                          <Server className="h-2.5 w-2.5" />
                          Worker Node Override
                        </span>
                        <SearchableConfigSelect
                          ariaLabel="Step worker node override"
                          optionName="Worker node override"
                          choices={workerNodeChoices}
                          value={selectedNode.targetNodeId ?? ""}
                          emptyOptionLabel="Inherit from role / Local"
                          onChange={(val) =>
                            updateSelectedNode({ targetNodeId: val || null })
                          }
                          variant="compact"
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Inspector Footer: Delete Step */}
                <div className="shrink-0 px-4 py-3 border-t border-border/70 bg-card/60">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => deleteStep(selectedNode.nodeKey)}
                    className="w-full h-8 text-xs text-destructive border-destructive/35 hover:bg-destructive/10 hover:text-destructive gap-1.5"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete Step {selectedNode.nodeKey}</span>
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-3">
                <div className="h-10 w-10 rounded-xl border border-border bg-muted/60 text-muted-foreground flex items-center justify-center">
                  <Workflow className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-foreground">
                    Select a Step to Inspect
                  </h3>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    Click any step card on the canvas to edit its title, role,
                    instructions, worktree isolation, agent override, or rework
                    loop-back target.
                  </p>
                </div>
                <div className="w-full rounded-lg border border-border/70 bg-background/70 p-3 text-left space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Execution mode</span>
                    <span className="font-medium text-foreground">
                      {MODE_OPTIONS.find((m) => m.value === workflowMode)?.label}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Steps</span>
                    <span className="font-mono text-foreground">
                      {workflowNodes.length}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Dependencies</span>
                    <span className="font-mono text-foreground">
                      {workflowEdges.length}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Rework loops</span>
                    <span className="font-mono text-amber-400">
                      {reworkCount}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}

export default function TeamWorkflowDesignerModal(
  props: TeamWorkflowDesignerModalProps,
) {
  if (!props.isOpen) return null;

  const { isOpen: _isOpen, ...innerProps } = props;
  return createPortal(
    <ReactFlowProvider>
      <TeamWorkflowDesignerStudio {...innerProps} />
    </ReactFlowProvider>,
    document.body,
  );
}
