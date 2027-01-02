// @vitest-environment node
import { describe, expect, it } from "vitest";
import { handleRpc } from "./qa-mock-server.mjs";

describe("qa-mock-server seeded workflow fixtures", () => {
  it("returns an agent-completed run and keeps snapshot/broadcast in agreement after approve", () => {
    const before = handleRpc("get_teamwork_run_snapshot", {
      runId: "tw-wf-run-368",
    });
    expect(before.run.status).toBe("awaiting_gate");
    expect(before.run.completed_at).toBeNull();

    const result = handleRpc("resolve_workflow_gate", {
      input: {
        runId: "tw-wf-run-368",
        taskId: "gate-task-pr-368",
        decision: "approve",
      },
    });

    expect(result.decision).toBe("approve");
    expect(result.runStatus).toBe("completed");
    expect(result.run.status).toBe("completed");
    expect(result.run.completed_at).toBeTruthy();
    expect(result.task.status).toBe("completed");
    expect(result.task.completed_at).toBe(result.run.completed_at);

    const after = handleRpc("get_teamwork_run_snapshot", {
      runId: "tw-wf-run-368",
    });
    expect(after.run.status).toBe("completed");
    expect(after.run.completed_at).toBe(result.run.completed_at);
    expect(after.run.updated_at).toBe(result.run.updated_at);

    const repeat = handleRpc("resolve_workflow_gate", {
      input: {
        runId: "tw-wf-run-368",
        taskId: "gate-task-pr-368",
        decision: "approve",
      },
    });
    expect(repeat.alreadyResolved).toBe(true);
    expect(repeat.runStatus).toBe("completed");
    expect(repeat.run.completed_at).toBe(result.run.completed_at);
  });
});

describe("qa-mock-server usage & provider quota fixtures", () => {
  it("serves a populated usage report whose totals match its breakdowns", () => {
    const report = handleRpc("get_usage_report", { timeframe: "30d" });

    expect(report.timeframe).toBe("30d");
    expect(report.totalSessions).toBe(3);
    expect(report.totalTurns).toBe(34);
    expect(report.totalSteps).toBe(186);
    expect(report.cachedReadTokens).toBe(7_800_000);
    expect(report.cacheHitPercent).toBe(45);
    expect(report.daily).toHaveLength(7);
    expect(report.daily.every((d) => Boolean(d.date))).toBe(true);
    expect(
      report.daily.reduce((sum, d) => sum + d.totalTokens, 0),
    ).toBe(report.totalTokens);
    expect(
      report.daily.reduce((sum, d) => sum + d.turns, 0),
    ).toBe(report.totalTurns);
    expect(report.byAgent).toHaveLength(2);
    expect(report.byAgent[0]).toMatchObject({
      agentName: "Claude Code",
      turns: 20,
    });
    expect(
      report.byAgent.reduce((sum, row) => sum + row.totalTokens, 0),
    ).toBe(report.totalTokens);
    expect(report.topSessions[0]).toMatchObject({
      sessionId: "cap-ws-active",
      sessionTitle: "Workspace Captain",
    });
    expect(
      report.topSessions.reduce((sum, row) => sum + row.totalTokens, 0),
    ).toBe(report.totalTokens);
  });

  it("normalizes unknown usage timeframes to all and renders the requested label otherwise", () => {
    expect(handleRpc("get_usage_report", { timeframe: "bogus" }).timeframe).toBe(
      "all",
    );
    expect(handleRpc("get_usage_report", { timeframe: "24h" }).timeframe).toBe(
      "24h",
    );
  });

  it("serves provider quota snapshots with active windows and unavailable providers", () => {
    const report = handleRpc("get_provider_quotas", {
      forceRefresh: true,
      provider: null,
    });

    expect(report.updatedAt).toBeTruthy();
    expect(report.providers).toHaveLength(4);
    const claude = report.providers.find((p) => p.provider === "claude");
    expect(claude).toMatchObject({ status: "ok", plan: "Max" });
    expect(claude.windows).toHaveLength(2);
    expect(claude.primaryRemainingPercent).toBe(64);
    const codex = report.providers.find((p) => p.provider === "codex");
    expect(codex).toMatchObject({ status: "warning", cached: true });
    expect(
      report.providers.filter((p) => p.status === "unavailable").map((p) => p.provider),
    ).toEqual(["gemini", "antigravity"]);

    const filtered = handleRpc("get_provider_quotas", { provider: "codex" });
    expect(filtered.providers.map((p) => p.provider)).toEqual(["codex"]);
  });
});

describe("qa-mock-server session fixtures", () => {
  it("handles update_session_title by returning and persisting the renamed session", () => {
    const updated = handleRpc("update_session_title", {
      id: "cap-ws-empty",
      title: "Renamed Captain",
    });

    expect(updated).not.toBeNull();
    expect(updated.id).toBe("cap-ws-empty");
    expect(updated.title).toBe("Renamed Captain");
    expect(updated.updated_at).toBeTruthy();
    expect(handleRpc("get_session", { id: "cap-ws-empty" }).title).toBe(
      "Renamed Captain",
    );
  });

  it("returns model and thinking options from connect_acp_session", () => {
    const options = handleRpc("connect_acp_session", { sessionId: "ws-1" });

    expect(options.map((o) => o.category)).toEqual(["model", "thought_level"]);
    const thinking = options.find((o) => o.id === "thinking");
    expect(thinking).toMatchObject({
      name: "Thinking",
      currentValue: "medium",
    });
    expect(thinking.options.map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
    ]);
  });
});
