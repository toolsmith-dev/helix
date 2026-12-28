import { useEffect, useState } from "react";
import {
  AlertCircle,
  Ban,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  RefreshCw,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  AcpSubagentState,
  Message,
  SubagentActivitySnapshot,
  SwarmMemberSnapshot,
  ToolCallState,
} from "../types";
import { readSubagentActivity } from "../api";
import { cn } from "../lib/utils";
import { capLiveSubagentState } from "../utils/payloadCaps";
import MarkdownMessage from "./MarkdownMessage";
import { Button } from "./ui/button";

export interface SubagentMetric {
  label: string;
  value: string;
}

export interface SubagentRun {
  toolCallId: string;
  role: string;
  typeName: string;
  prompt: string;
  conversationId: string | null;
  status: string;
  output?: string;
  description?: string;
  error?: string;
  cwd?: string;
  model?: string;
  metrics?: SubagentMetric[];
  source?: "acp" | "tool";
}

function extractConversationId(output?: string): string | null {
  if (!output) return null;
  try {
    const parsed = JSON.parse(output);
    if (typeof parsed?.conversationId === "string" && parsed.conversationId) {
      return parsed.conversationId;
    }
    if (typeof parsed?.conversation_id === "string" && parsed.conversation_id) {
      return parsed.conversation_id;
    }
    if (
      typeof parsed?.metadata?.sessionID === "string" &&
      parsed.metadata.sessionID
    ) {
      return parsed.metadata.sessionID;
    }
    if (
      typeof parsed?.metadata?.sessionId === "string" &&
      parsed.metadata.sessionId
    ) {
      return parsed.metadata.sessionId;
    }
  } catch {
    // fallback to UUID regex below
  }
  const uuidMatch = output.match(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  );
  return uuidMatch ? uuidMatch[0] : null;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return String(tokens);
}

function buildOmpJobMetrics(job: Record<string, unknown>): SubagentMetric[] {
  const metrics: SubagentMetric[] = [];
  if (typeof job.durationMs === "number" && Number.isFinite(job.durationMs)) {
    metrics.push({
      label: "Time",
      value: `${(job.durationMs / 1000).toFixed(1)}s`,
    });
  }
  if (typeof job.requests === "number" && Number.isFinite(job.requests)) {
    metrics.push({ label: "Req", value: String(job.requests) });
  }
  if (
    typeof job.contextTokens === "number" &&
    typeof job.contextWindow === "number" &&
    job.contextWindow > 0
  ) {
    metrics.push({
      label: "Ctx",
      value: `${formatCompactTokens(job.contextTokens)}/${formatCompactTokens(job.contextWindow)}`,
    });
  }
  const widget = job.widget as { blocks?: Array<Record<string, unknown>> } | undefined;
  if (Array.isArray(widget?.blocks)) {
    for (const block of widget.blocks) {
      if (block?.kind === "stat" && Array.isArray(block.items)) {
        for (const item of block.items) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).label === "string" &&
            typeof (item as Record<string, unknown>).text === "string"
          ) {
            metrics.push({
              label: (item as Record<string, string>).label,
              value: (item as Record<string, string>).text,
            });
          }
        }
      }
    }
  }
  return metrics;
}

function parseXmlAttr(attrs: string, key: string): string | undefined {
  const match = attrs.match(new RegExp(`${key}=["']([^"']+)["']`, "i"));
  return match ? match[1] : undefined;
}

function parseOmpTaskResultBlocks(
  contentBlocks: unknown,
): Array<{
  id: string;
  agent?: string;
  status?: string;
  model?: string;
  duration?: string;
  output: string;
}> {
  if (!Array.isArray(contentBlocks)) return [];
  const results: Array<{
    id: string;
    agent?: string;
    status?: string;
    model?: string;
    duration?: string;
    output: string;
  }> = [];
  for (const block of contentBlocks) {
    const text =
      block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string"
        ? (block as Record<string, string>).text
        : "";
    if (!text) continue;
    const regex = /<task-result\b([^>]*)>([\s\S]*?)<\/task-result>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const attrs = match[1] ?? "";
      const body = match[2] ?? "";
      const id = parseXmlAttr(attrs, "id");
      if (!id) continue;
      const outMatch = body.match(/<output>([\s\S]*?)<\/output>/i);
      const output = (outMatch ? outMatch[1] : body).trim();
      results.push({
        id,
        agent: parseXmlAttr(attrs, "agent"),
        status: parseXmlAttr(attrs, "status"),
        model: parseXmlAttr(attrs, "model"),
        duration: parseXmlAttr(attrs, "duration"),
        output,
      });
    }
  }
  return results;
}

function parseSubagentRunsFromToolCall(tc: ToolCallState): SubagentRun[] {
  const nameLower = (tc.name ?? "").toLowerCase();
  const titleLower = (tc.title ?? "").toLowerCase();
  const label = `${nameLower} ${titleLower}`;

  // 1. Oh My Pi (OMP) `wait` tool with `details.jobs` and/or `<task-result>` content blocks
  if (nameLower === "wait" || titleLower === "wait") {
    if (tc.output) {
      try {
        const parsed = JSON.parse(tc.output) as {
          content?: unknown;
          details?: { jobs?: Array<Record<string, unknown>> };
        };
        const runsById = new Map<string, SubagentRun>();
        const jobs = parsed?.details?.jobs;
        if (Array.isArray(jobs) && jobs.length > 0) {
          jobs.forEach((job, idx) => {
            const agentUrlId =
              typeof job.agentUrlId === "string"
                ? job.agentUrlId
                : typeof job.id === "string"
                  ? job.id
                  : undefined;
            const role =
              (typeof job.label === "string" && job.label) ||
              agentUrlId ||
              (typeof job.name === "string" && job.name) ||
              `OMP Worker ${idx + 1}`;
            const prompt =
              typeof job.prompt === "string"
                ? job.prompt
                : typeof job.task === "string"
                  ? job.task
                  : "";
            const status =
              typeof job.status === "string"
                ? job.status
                : tc.status || "running";
            const output =
              typeof job.output === "string"
                ? job.output
                : typeof job.result === "string"
                  ? job.result
                  : typeof job.text === "string"
                    ? job.text
                    : undefined;
            const model =
              typeof job.resolvedModel === "string"
                ? job.resolvedModel
                : typeof job.resolvedModelIdentity === "string"
                  ? job.resolvedModelIdentity
                  : undefined;
            const metrics = buildOmpJobMetrics(job);
            const key = `omp-job-${agentUrlId || `${tc.toolCallId}-${idx}`}`;
            runsById.set(key, {
              toolCallId: key,
              role,
              typeName: "omp",
              prompt,
              conversationId: extractConversationId(output),
              status,
              output,
              model,
              metrics: metrics.length > 0 ? metrics : undefined,
            });
          });
        }

        for (const tr of parseOmpTaskResultBlocks(parsed?.content)) {
          const key = `omp-job-${tr.id}`;
          const prev = runsById.get(key);
          const metrics = prev?.metrics ? [...prev.metrics] : [];
          if (tr.duration && !metrics.some((m) => m.label === "Time")) {
            metrics.unshift({ label: "Time", value: tr.duration });
          }
          runsById.set(key, {
            toolCallId: key,
            role: prev?.role || tr.id,
            typeName: tr.agent || prev?.typeName || "omp",
            prompt: prev?.prompt || "",
            conversationId:
              prev?.conversationId || extractConversationId(tr.output),
            status: tr.status || prev?.status || "completed",
            output: tr.output || prev?.output,
            model: tr.model || prev?.model,
            metrics: metrics.length > 0 ? metrics : undefined,
          });
        }

        if (runsById.size > 0) {
          return Array.from(runsById.values());
        }
      } catch {
        // ignore invalid wait JSON
      }
    }
    return [];
  }

  // 2. Antigravity native `swarm` (`action: "add"`)
  if ((nameLower === "swarm" || /\bswarm\b/i.test(titleLower)) && tc.command) {
    try {
      const parsed = JSON.parse(tc.command) as Record<string, unknown>;
      if (
        typeof parsed.action === "string" &&
        parsed.action.trim().toLowerCase() === "add"
      ) {
        const baseName =
          typeof parsed.name === "string"
            ? parsed.name.trim().replace(/^@/, "")
            : "";
        const brief = typeof parsed.brief === "string" ? parsed.brief.trim() : "";
        const rawRole =
          typeof parsed.role === "string" ? parsed.role.trim() : "";
        const roleSuffix =
          rawRole && rawRole !== "worker" ? ` (${rawRole})` : "";
        const tasks = Array.isArray(parsed.tasks)
          ? parsed.tasks.filter((t): t is string => typeof t === "string")
          : [];
        const requestedN =
          typeof parsed.n === "number" && Number.isFinite(parsed.n)
            ? Math.trunc(parsed.n)
            : 0;
        const count = Math.min(Math.max(tasks.length, requestedN, 1), 64);

        if (count === 1) {
          const task = tasks[0]?.trim() ?? "";
          const prompt =
            brief && task ? `${brief}\n\n${task}` : brief || task;
          return [
            {
              toolCallId: tc.toolCallId,
              role: baseName
                ? `@${baseName}${roleSuffix}`
                : `Swarm worker${roleSuffix}`,
              typeName: "swarm",
              prompt,
              conversationId: extractConversationId(tc.output),
              status: tc.status || "running",
              output: tc.output,
            },
          ];
        }

        return Array.from({ length: count }, (_, idx) => {
          const task = tasks[idx]?.trim() ?? "";
          const prompt =
            brief && task ? `${brief}\n\n${task}` : task || brief;
          const role = baseName
            ? `@${baseName}-${idx + 1}${roleSuffix}`
            : `Swarm worker ${idx + 1}${roleSuffix}`;
          return {
            toolCallId: `${tc.toolCallId}-swarm-${idx}`,
            role,
            typeName: "swarm",
            prompt,
            conversationId: null,
            status: tc.status || "running",
            output: tc.output,
          };
        });
      }
    } catch {
      // ignore invalid swarm JSON
    }
  }

  // 3. OMP multi-task `task` tool call (`command.tasks` array)
  if ((nameLower === "task" || titleLower === "task") && tc.command) {
    try {
      const parsedCmd = JSON.parse(tc.command) as Record<string, unknown>;
      if (Array.isArray(parsedCmd.tasks) && parsedCmd.tasks.length > 0) {
        let progressList: Array<Record<string, unknown>> = [];
        if (tc.output) {
          try {
            const parsedOut = JSON.parse(tc.output) as {
              details?: { progress?: Array<Record<string, unknown>> };
            };
            if (Array.isArray(parsedOut?.details?.progress)) {
              progressList = parsedOut.details.progress;
            }
          } catch {
            // ignore non-JSON output
          }
        }
        return parsedCmd.tasks.map((rawTask, idx) => {
          const item =
            rawTask && typeof rawTask === "object"
              ? (rawTask as Record<string, unknown>)
              : {};
          const name =
            typeof item.name === "string" && item.name.trim()
              ? item.name.trim()
              : `Worker ${idx + 1}`;
          const agent =
            typeof item.agent === "string" && item.agent.trim()
              ? item.agent.trim()
              : "omp";
          const prompt = typeof item.task === "string" ? item.task : "";
          const prog =
            progressList.find((p) => p.id === name) ?? progressList[idx];
          const status =
            prog && typeof prog.status === "string"
              ? prog.status
              : tc.status || "running";
          const metrics = prog ? buildOmpJobMetrics(prog) : [];
          const model =
            prog && typeof prog.resolvedModel === "string"
              ? prog.resolvedModel
              : undefined;
          return {
            toolCallId: `omp-job-${name}`,
            role: name,
            typeName: agent,
            prompt,
            conversationId: null,
            status,
            model,
            metrics: metrics.length > 0 ? metrics : undefined,
          };
        });
      }
    } catch {
      // fall through to generic single-subagent parser
    }
  }

  // 4. GitHub Copilot CLI subagent (`command.agent_type` + `command.prompt`)
  if (tc.command) {
    try {
      const parsed = JSON.parse(tc.command) as Record<string, unknown>;
      if (
        typeof parsed.agent_type === "string" &&
        typeof parsed.prompt === "string"
      ) {
        const background = parsed.mode === "background";
        const status =
          tc.status === "failed"
            ? "failed"
            : tc.status === "completed" && !background
              ? "completed"
              : "running";
        let output: string | undefined;
        if (status !== "running" && tc.output) {
          try {
            const parsedOut = JSON.parse(tc.output) as Record<string, unknown>;
            output =
              typeof parsedOut.content === "string"
                ? parsedOut.content
                : tc.output;
          } catch {
            output = tc.output;
          }
        }
        return [
          {
            toolCallId: tc.toolCallId,
            role:
              typeof parsed.description === "string" && parsed.description.trim()
                ? parsed.description.trim()
                : parsed.agent_type,
            typeName: parsed.agent_type,
            prompt: parsed.prompt,
            model:
              typeof parsed.model === "string" && parsed.model.trim()
                ? parsed.model.trim()
                : undefined,
            conversationId: `copilot-task:${tc.toolCallId}`,
            status,
            output,
          },
        ];
      }
    } catch {
      // ignore non-JSON command
    }
  }

  // 5. Antigravity `invoke_subagent`, OpenCode `subagent`, Claude/Codex `Task`/`Agent`/`spawn_agent`
  const isSubagentTool =
    /invoke_subagent/i.test(label) ||
    nameLower === "subagent" ||
    titleLower === "subagent" ||
    nameLower === "task" ||
    titleLower === "task" ||
    nameLower === "agent" ||
    nameLower === "spawn_agent";
  if (!isSubagentTool) return [];

  let role = tc.title || "Subagent";
  let typeName = nameLower === "task" ? "omp" : "subagent";
  let prompt = "";
  let model: string | undefined;
  let runInBackground = false;
  if (tc.command) {
    try {
      const parsed = JSON.parse(tc.command) as Record<string, unknown>;
      const r =
        parsed.Role ?? parsed.role ?? parsed.description ?? parsed.name;
      if (typeof r === "string" && r.trim()) role = r.trim();
      const t =
        parsed.TypeName ?? parsed.typeName ?? parsed.subagent_type ?? parsed.agent;
      if (typeof t === "string" && t.trim()) typeName = t.trim();
      const p = parsed.Prompt ?? parsed.prompt ?? parsed.task;
      if (typeof p === "string") prompt = p;
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        model = parsed.model.trim();
      }
      if (parsed.run_in_background === true) {
        runInBackground = true;
      }
    } catch {
      prompt = tc.command;
    }
  }

  let cleanOutput = tc.output;
  if (tc.output) {
    try {
      const parsedOut = JSON.parse(tc.output) as Record<string, unknown>;
      const meta = parsedOut?.metadata as Record<string, unknown> | undefined;
      if (
        meta &&
        (typeof meta.sessionID === "string" || typeof meta.sessionId === "string")
      ) {
        if (meta.status === "running") {
          runInBackground = true;
        }
        const textOut =
          typeof parsedOut.output === "string"
            ? parsedOut.output
            : typeof parsedOut.result === "string"
              ? parsedOut.result
              : typeof parsedOut.text === "string"
                ? parsedOut.text
                : undefined;
        cleanOutput = textOut;
      }
    } catch {
      // keep raw output when not OpenCode metadata JSON
    }
  }

  const status =
    tc.status === "failed"
      ? "failed"
      : tc.status === "completed" && !runInBackground
        ? "completed"
        : runInBackground
          ? "running"
          : tc.status || "pending";

  return [
    {
      toolCallId: tc.toolCallId,
      role,
      typeName,
      prompt,
      model,
      conversationId: extractConversationId(tc.output),
      status,
      output: cleanOutput,
    },
  ];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTerminalSubagentStatus(status: string | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return (
    s === "completed" ||
    s === "done" ||
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "killed" ||
    s === "stopped"
  );
}

function isNonTerminalSubagentStatus(status: string | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s === "" || s === "pending" || s === "in_progress" || s === "running";
}

function parseSwarmKillTarget(tc: ToolCallState): string | null {
  const nameLower = (tc.name ?? "").toLowerCase();
  const titleLower = (tc.title ?? "").toLowerCase();
  if (!((nameLower === "swarm" || /\bswarm\b/i.test(titleLower)) && tc.command)) {
    return null;
  }
  const statusLower = (tc.status ?? "").toLowerCase();
  if (statusLower === "failed" || statusLower === "error") {
    return null;
  }
  try {
    const parsed = JSON.parse(tc.command) as Record<string, unknown>;
    if (
      typeof parsed.action === "string" &&
      parsed.action.trim().toLowerCase() === "kill" &&
      typeof parsed.name === "string"
    ) {
      const target = parsed.name.trim().replace(/^@/, "").toLowerCase();
      return target || null;
    }
  } catch {
    // ignore invalid swarm JSON
  }
  return null;
}

function matchesSwarmKillTarget(role: string, target: string): boolean {
  if (target === "all") return true;
  const normalized = role.trim().replace(/^@/, "").toLowerCase();
  const baseRole = normalized.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return baseRole === target || baseRole.startsWith(`${target}-`);
}

function mergeSubagentRun(
  existing: SubagentRun | undefined,
  incoming: SubagentRun,
): SubagentRun {
  if (!existing) return incoming;
  const preserveTerminalStatus =
    isTerminalSubagentStatus(existing.status) &&
    isNonTerminalSubagentStatus(incoming.status);
  return {
    ...existing,
    ...incoming,
    status: preserveTerminalStatus ? existing.status : incoming.status || existing.status,
    role:
      incoming.role && incoming.role !== "Subagent"
        ? incoming.role
        : existing.role,
    typeName:
      incoming.typeName && incoming.typeName !== "omp"
        ? incoming.typeName
        : existing.typeName || incoming.typeName,
    prompt: incoming.prompt || existing.prompt,
    conversationId: incoming.conversationId || existing.conversationId,
    output:
      incoming.output && incoming.output.trim()
        ? incoming.output
        : existing.output,
    model: incoming.model || existing.model,
    metrics:
      incoming.metrics && incoming.metrics.length > 0
        ? incoming.metrics
        : existing.metrics,
  };
}

export function extractSubagentRuns(
  messages: Message[],
  liveToolCalls: ToolCallState[],
  liveSubagents: AcpSubagentState[] = [],
  swarmMembers: SwarmMemberSnapshot[] = [],
  sessionIsActive = false,
): SubagentRun[] {
  const byId = new Map<string, SubagentRun>();
  const assistantTexts: string[] = [];
  const acpSubagentsById = new Map<string, AcpSubagentState>();
  const childToolsBySession = new Map<string, ToolCallState[]>();

  const recordToolCall = (tc: ToolCallState) => {
    const killTarget = parseSwarmKillTarget(tc);
    if (killTarget) {
      for (const [id, run] of byId.entries()) {
        if (run.typeName === "swarm" && matchesSwarmKillTarget(run.role, killTarget)) {
          byId.set(id, { ...run, status: "killed" });
        }
      }
      return;
    }
    const parsedRuns = parseSubagentRunsFromToolCall(tc);
    if (parsedRuns.length > 0) {
      for (const run of parsedRuns) {
        byId.set(run.toolCallId, mergeSubagentRun(byId.get(run.toolCallId), run));
      }
      return;
    }
    const colonIdx = tc.toolCallId.indexOf(":");
    if (colonIdx > 0) {
      const prefix = tc.toolCallId.slice(0, colonIdx);
      const list = childToolsBySession.get(prefix) ?? [];
      const existingIdx = list.findIndex((c) => c.toolCallId === tc.toolCallId);
      if (existingIdx >= 0) {
        list[existingIdx] = tc;
      } else {
        list.push(tc);
      }
      childToolsBySession.set(prefix, list);
    }
  };

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.content) {
      assistantTexts.push(msg.content);
      continue;
    }
    if (msg.role === "subagent") {
      try {
        const parsed = JSON.parse(msg.content) as AcpSubagentState;
        if (parsed && typeof parsed.sessionId === "string" && parsed.sessionId) {
          const sub = capLiveSubagentState(parsed);
          acpSubagentsById.set(sub.sessionId, sub);
        }
      } catch {
        // ignore invalid subagent JSON
      }
      continue;
    }
    if (msg.role !== "tool") continue;
    try {
      const tc = JSON.parse(msg.content) as ToolCallState;
      recordToolCall(tc);
    } catch {
      // ignore invalid tool JSON
    }
  }

  for (const tc of liveToolCalls) {
    recordToolCall(tc);
  }

  for (const rawSub of liveSubagents) {
    if (rawSub && rawSub.sessionId) {
      const sub = capLiveSubagentState(rawSub);
      acpSubagentsById.set(sub.sessionId, sub);
    }
  }

  const runs = Array.from(byId.values());
  if (runs.some((r) => !r.conversationId) && assistantTexts.length > 0) {
    const combined = assistantTexts.join("\n");
    const uuidPattern =
      "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
    const usedIds = new Set(
      runs.map((r) => r.conversationId).filter((v): v is string => Boolean(v)),
    );

    for (const run of runs) {
      if (run.conversationId) continue;
      const roleRegex = new RegExp(
        `${escapeRegExp(run.role)}[^\\n]{0,40}?${uuidPattern}`,
        "i",
      );
      const match = combined.match(roleRegex);
      if (match?.[1] && !usedIds.has(match[1])) {
        run.conversationId = match[1];
        usedIds.add(match[1]);
      }
    }

    const allUuids = Array.from(
      combined.matchAll(new RegExp(uuidPattern, "gi")),
      (m) => m[1],
    ).filter((id) => !usedIds.has(id));
    let fallbackIdx = 0;
    for (const run of runs) {
      if (!run.conversationId && fallbackIdx < allUuids.length) {
        run.conversationId = allUuids[fallbackIdx++];
      }
    }
  }

  for (const sub of acpSubagentsById.values()) {
    const existing = runs.find((r) => r.conversationId === sub.sessionId);
    if (existing) {
      existing.status = sub.status || existing.status;
      if (sub.error !== undefined) existing.error = sub.error;
      if (sub.cwd !== undefined) existing.cwd = sub.cwd;
      if (sub.description !== undefined) existing.description = sub.description;
      if (sub.output && sub.output.trim()) existing.output = sub.output;
      if (
        sub.title &&
        (!existing.role ||
          existing.role === "Subagent" ||
          existing.role === "Run invoke_subagent")
      ) {
        existing.role = sub.title;
      }
      if (!existing.prompt && (sub.prompt || sub.description)) {
        existing.prompt = sub.prompt || sub.description || "";
      }
      existing.source = "acp";
    } else {
      runs.push({
        toolCallId: `acp-subagent-${sub.sessionId}`,
        role:
          sub.title ||
          sub.description ||
          `Subagent ${sub.sessionId.slice(0, 8)}`,
        typeName: "acp",
        prompt: sub.prompt || sub.description || "",
        conversationId: sub.sessionId,
        status: sub.status || "running",
        output: sub.output,
        description: sub.description,
        error: sub.error,
        cwd: sub.cwd,
        source: "acp",
      });
    }
  }

  for (const member of swarmMembers) {
    if (!member.conversationId) continue;
    const expectedTag = `@${member.name}`;
    const memberNameLower = member.name.trim().toLowerCase();
    const existing = runs.find(
      (r) =>
        r.conversationId === member.conversationId ||
        r.role.trim().toLowerCase() === memberNameLower ||
        r.role === expectedTag ||
        r.role.startsWith(`${expectedTag} (`),
    );
    if (existing) {
      if (!existing.conversationId) {
        existing.conversationId = member.conversationId;
      }
      if (member.status) {
        const existingIsTerminalAcp =
          existing.source === "acp" && isTerminalSubagentStatus(existing.status);
        if (!(existingIsTerminalAcp && isNonTerminalSubagentStatus(member.status))) {
          existing.status = member.status;
        }
      }
    } else {
      const isSwarmWorker = member.role === "worker";
      runs.push({
        toolCallId: `swarm-member-${member.conversationId}`,
        role: isSwarmWorker ? expectedTag : member.name,
        typeName: isSwarmWorker ? "swarm" : member.role || "subagent",
        prompt: "",
        conversationId: member.conversationId,
        status: member.status || (sessionIsActive ? "running" : "completed"),
        source: "tool",
      });
    }
  }

  for (const run of runs) {
    if (!run.output && run.conversationId) {
      const childTools = childToolsBySession.get(run.conversationId);
      if (childTools && childTools.length > 0) {
        run.output = childTools
          .map((ct) => {
            const label = ct.name || ct.title || "tool";
            const arg = ct.command ? `: \`${ct.command}\`` : "";
            return `- \`${label}\` (${ct.status})${arg}`;
          })
          .join("\n");
      }
    }
  }

  return runs;
}

interface SubagentPanelProps {
  runs: SubagentRun[];
  selectedId: string | null;
  onSelect: (toolCallId: string) => void;
  sessionId?: string;
}

export function SubagentPanel({
  runs,
  selectedId,
  onSelect,
  sessionId,
}: SubagentPanelProps) {
  const activeRun =
    runs.find((r) => r.toolCallId === selectedId) ?? runs[runs.length - 1] ?? null;

  const [snapshot, setSnapshot] = useState<SubagentActivitySnapshot | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [expandedEntries, setExpandedEntries] = useState<
    Record<string, boolean>
  >({});

  useEffect(() => {
    setExpandedEntries({});
  }, [activeRun?.toolCallId]);

  const activeIsRunning = ["running", "pending", "in_progress"].includes(
    (activeRun?.status ?? "").toLowerCase(),
  );

  useEffect(() => {
    const convId = activeRun?.conversationId;
    if (!convId) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const next = sessionId
          ? await readSubagentActivity(convId, sessionId)
          : await readSubagentActivity(convId);
        if (cancelled) return;
        setSnapshot(next);
        const shouldContinue =
          activeIsRunning &&
          (activeRun?.source === "acp" || next.status === "running");
        if (shouldContinue) {
          timer = setTimeout(poll, 2000);
        }
      } catch {
        if (!cancelled) {
          setSnapshot(null);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeRun?.conversationId, activeRun?.status, activeRun?.source, activeIsRunning, refreshTick, sessionId]);

  if (runs.length === 0 || !activeRun) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <Bot className="h-6 w-6 opacity-50" />
        <p>No subagents invoked in this session yet.</p>
      </div>
    );
  }

  const effectiveStatus =
    snapshot &&
    snapshot.entries.length > 0 &&
    activeRun.source !== "acp" &&
    activeIsRunning
      ? snapshot.status
      : activeRun.status;
  const statusLower = effectiveStatus.toLowerCase();
  const isRunning = ["running", "pending", "in_progress"].includes(statusLower);
  const isWaiting = statusLower === "waiting";
  const isFailed = statusLower === "failed" || statusLower === "error";
  const isCancelled =
    statusLower === "cancelled" ||
    statusLower === "killed" ||
    statusLower === "stopped";

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 text-xs">
      <div className="flex flex-nowrap sm:flex-wrap items-center gap-1.5 sm:gap-1 p-2 border-b border-border bg-muted/40 overflow-x-auto no-scrollbar">
        {runs.map((run) => {
          const isSelected = run.toolCallId === activeRun.toolCallId;
          return (
            <button
              key={run.toolCallId}
              type="button"
              onClick={() => onSelect(run.toolCallId)}
              className={cn(
                "px-2.5 py-1.5 sm:px-2 sm:py-1 rounded text-[11px] font-medium transition-colors truncate max-w-[160px] shrink-0 cursor-pointer",
                isSelected
                  ? "bg-primary/20 text-primary border border-primary/40"
                  : "bg-muted/70 text-foreground/80 hover:bg-accent",
              )}
            >
              {run.role}
            </button>
          );
        })}
      </div>

      <div className="p-3 border-b border-border space-y-1.5 bg-background">
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {isRunning ? (
              <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
            ) : isWaiting ? (
              <Clock className="h-3.5 w-3.5 text-sky-400 shrink-0" />
            ) : isFailed ? (
              <XCircle className="h-3.5 w-3.5 text-red-400 shrink-0" />
            ) : isCancelled ? (
              <Ban className="h-3.5 w-3.5 text-amber-400 shrink-0" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
            )}
            <span className="font-semibold text-foreground truncate max-w-full">
              {activeRun.role}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-muted text-foreground/80 font-mono text-[10px]">
              {activeRun.typeName}
            </span>
            {activeRun.model && (
              <span className="px-1.5 py-0.5 rounded bg-muted/60 border border-border text-muted-foreground font-mono text-[10px] truncate max-w-[180px]">
                {activeRun.model}
              </span>
            )}
          </div>
          {activeRun.conversationId && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label="Refresh subagent output"
              onClick={() => setRefreshTick((t) => t + 1)}
              className="h-9 w-9 sm:h-6 sm:w-auto sm:px-2 shrink-0 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
            </Button>
          )}
        </div>
        {activeRun.prompt && (
          <p className="text-[11px] text-muted-foreground line-clamp-3">
            {activeRun.prompt}
          </p>
        )}
        {activeRun.metrics && activeRun.metrics.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {activeRun.metrics.map((m, idx) => (
              <span
                key={`${m.label}-${idx}`}
                className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/80"
              >
                <span className="text-muted-foreground">{m.label}:</span>
                <span className="font-mono">{m.value}</span>
              </span>
            ))}
          </div>
        )}
        {activeRun.cwd && (
          <p className="text-[10px] font-mono text-muted-foreground truncate">
            {activeRun.cwd}
          </p>
        )}
        {activeRun.error && (
          <div className="flex items-start gap-1.5 rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[11px] text-red-300">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-red-400" />
            <span className="break-words">{activeRun.error}</span>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-auto p-3 space-y-2.5 text-xs">
        {snapshot && snapshot.entries.length > 0 ? (
          snapshot.entries.map((entry, idx) => {
            if (entry.kind === "response") {
              return (
                <div
                  key={`${entry.stepIndex}-${entry.kind}-${idx}`}
                  className="rounded-lg border border-border/90 bg-muted/30 p-3"
                >
                  <MarkdownMessage content={entry.text} />
                </div>
              );
            }

            const entryKey = `${entry.stepIndex}-${entry.kind}-${idx}`;
            const isExpanded = !!expandedEntries[entryKey];
            const firstLine =
              entry.text
                .split("\n")
                .map((l) => l.trim())
                .find(
                  (l) =>
                    l.length > 0 &&
                    !l.startsWith("Created At:") &&
                    !l.startsWith("Completed At:"),
                ) ?? "";

            return (
              <div
                key={entryKey}
                className="rounded-md border border-border bg-muted/40 overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedEntries((prev) => ({
                      ...prev,
                      [entryKey]: !prev[entryKey],
                    }))
                  }
                  className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] text-foreground/80 hover:bg-accent/50 cursor-pointer text-left"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    {isExpanded ? (
                      <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                    )}
                    {entry.kind === "thought" ? (
                      <Brain className="h-3 w-3 text-purple-400 shrink-0" />
                    ) : entry.kind === "tool" ? (
                      <Wrench className="h-3 w-3 text-sky-400 shrink-0" />
                    ) : (
                      <Terminal className="h-3 w-3 text-emerald-400 shrink-0" />
                    )}
                    <span className="font-mono font-medium uppercase tracking-wider text-[10px] shrink-0">
                      {entry.title}
                    </span>
                    {!isExpanded && firstLine && (
                      <span className="truncate text-[10px] text-muted-foreground font-mono">
                        {firstLine}
                      </span>
                    )}
                  </span>
                  <span className="text-[10px] text-muted-foreground shrink-0">
                    {entry.status}
                  </span>
                </button>
                {isExpanded && (
                  <pre className="border-t border-border/80 p-2.5 font-mono text-[11px] whitespace-pre-wrap break-words text-foreground/90 max-h-64 overflow-auto">
                    {entry.text}
                  </pre>
                )}
              </div>
            );
          })
        ) : activeRun.output ? (
          <div className="rounded-lg border border-border/90 bg-muted/30 p-3">
            <MarkdownMessage content={activeRun.output} />
          </div>
        ) : (
          <p className="text-muted-foreground">
            {isRunning
              ? "Running… waiting for subagent output."
              : "Subagent finished with no captured output."}
          </p>
        )}
      </div>
    </div>
  );
}
