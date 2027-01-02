import { describe, expect, it } from "vitest";
import {
  LIVE_CAPTURE_MODE_POLICY,
  LIVE_FLOWS,
  computeSuggestedTrim,
  formatFlowListing,
  getFlowModePlan,
  getLiveFlow,
  listLiveFlows,
  resolveFlowsForViews,
} from "./live-demo-flows.mjs";

const OVERVIEW_VIEWS = [
  "Unified Chat & Workspace Sessions",
  "Captain & Workspace Captain",
  "Mission Control",
  "Workflows (library/editor/run)",
  "Inbox / Needs Attention / approvals",
  "PRs and Issues",
  "Automations",
  "Skills and Macros",
  "Memory",
  "Browser",
  "Terminal and Worktrees",
  "Remote Workers",
  "Agent connections",
  "Appearance and Theme Generator",
];

describe("live demo flow registry", () => {
  it("registers unique slugs and complete metadata for every flow", () => {
    const ids = new Set();
    const slugs = new Set();
    for (const flow of LIVE_FLOWS) {
      expect(ids.has(flow.id)).toBe(false);
      expect(slugs.has(flow.slug)).toBe(false);
      ids.add(flow.id);
      slugs.add(flow.slug);
      expect(flow.view.length).toBeGreaterThan(0);
      expect(flow.description.length).toBeGreaterThan(0);
      expect(flow.scenario === "live-context-switch" || flow.scenario === "live-overview").toBe(
        true,
      );
      expect(Array.isArray(flow.aliases)).toBe(true);
      expect(flow.aliases.length).toBeGreaterThan(0);
      expect(flow.defaultDurationSeconds).toBeGreaterThanOrEqual(4);
      if (flow.scenario === "live-overview") {
        expect(flow.defaultDurationSeconds).toBeLessThanOrEqual(12);
      } else {
        expect(flow.defaultDurationSeconds).toBeLessThanOrEqual(20);
      }
      expect(flow.entryMode).toBe("simple");
      expect(flow.requiresAdvanced).toBe(false);
      expect(flow.advancedReason).toBeNull();
      expect(flow.returnsToSimple).toBe(true);
      expect(typeof flow.run).toBe("function");
    }
    expect(ids.has("context-switch")).toBe(true);
    expect(ids.has("appearance")).toBe(true);
    expect(ids.has("theme-generator")).toBe(true);
  });

  it("exposes metadata without runner functions via listLiveFlows", () => {
    const listed = listLiveFlows();
    expect(listed).toHaveLength(LIVE_FLOWS.length);
    expect(listed[0]).not.toHaveProperty("run");
    expect(listed.map((flow) => flow.id)).toEqual(LIVE_FLOWS.map((flow) => flow.id));
  });

  it("resolves the full overview feature list into the expected live flows", () => {
    const { flows, unmatched } = resolveFlowsForViews(OVERVIEW_VIEWS.join(", "));
    expect(unmatched).toEqual([]);
    const ids = flows.map((flow) => flow.id);
    for (const expected of [
      "chat",
      "captain",
      "mission-control",
      "workflows",
      "inbox",
      "source-control",
      "automations",
      "skills-macros",
      "memory",
      "browser",
      "terminal",
      "worktrees",
      "remote-workers",
      "agent-connections",
      "appearance",
      "theme-generator",
    ]) {
      expect(ids).toContain(expected);
    }
    expect(ids.filter((id) => id === "appearance")).toHaveLength(1);
    expect(ids.filter((id) => id === "theme-generator")).toHaveLength(1);
  });

  it("resolves combined view phrases to the right flows without duplicates", () => {
    expect(
      resolveFlowsForViews("Appearance & Theme Generator").flows.map((flow) => flow.id),
    ).toEqual(["appearance", "theme-generator"]);
    expect(resolveFlowsForViews("Terminal/Worktrees").flows.map((flow) => flow.id)).toEqual([
      "terminal",
      "worktrees",
    ]);
    expect(resolveFlowsForViews("PRs/Issues").flows.map((flow) => flow.id)).toEqual([
      "source-control",
    ]);
    expect(
      resolveFlowsForViews("Skills/Macros, Chat, Unified Chat, Mission Control").flows.map(
        (flow) => flow.id,
      ),
    ).toEqual(["skills-macros", "chat", "mission-control"]);
    expect(resolveFlowsForViews("Workflows (library/editor/run)").flows.map((f) => f.id)).toEqual([
      "workflows",
    ]);
  });

  it("reports unmatched view entries and resolves flows by id or alias", () => {
    const { flows, unmatched } = resolveFlowsForViews(
      "Mission Control, Quantum Teleporter",
    );
    expect(flows.map((flow) => flow.id)).toEqual(["mission-control"]);
    expect(unmatched).toEqual(["Quantum Teleporter"]);
    expect(getLiveFlow("chat")?.id).toBe("chat");
    expect(getLiveFlow("Pull Requests")?.id).toBe("source-control");
    expect(getLiveFlow("theme generator")?.id).toBe("theme-generator");
    expect(getLiveFlow("missing")).toBeNull();
  });

  it("formats a readable CLI listing with Simple mode policy", () => {
    const listing = formatFlowListing();
    expect(listing).toContain("Available live flows:");
    expect(listing).toContain("context-switch");
    expect(listing).toContain("theme-generator");
    expect(listing).toContain("mode: simple");
  });

  it("starts every flow in Simple mode and exposes an explicit Advanced plan", () => {
    expect(LIVE_CAPTURE_MODE_POLICY.startMode).toBe("simple");
    expect(LIVE_CAPTURE_MODE_POLICY.rule).toContain("Simple mode");
    expect(LIVE_FLOWS.every((flow) => flow.entryMode === "simple")).toBe(true);
    expect(LIVE_FLOWS.every((flow) => flow.requiresAdvanced === false)).toBe(true);
    for (const flow of listLiveFlows()) {
      expect(flow.entryMode).toBe("simple");
      expect(flow.modePolicy).toBeUndefined();
      expect(flow.requiresAdvanced).toBe(false);
    }

    const advancedPlan = getFlowModePlan({
      requiresAdvanced: true,
      advancedReason: "Advanced-only split pane control",
    });
    expect(advancedPlan).toEqual({
      entryMode: "simple",
      requiresAdvanced: true,
      advancedReason: "Advanced-only split pane control",
      returnsToSimple: true,
    });
    expect(
      getFlowModePlan({
        requiresAdvanced: true,
        advancedReason: "Advanced-only view",
        returnsToSimple: false,
      }),
    ).toMatchObject({ requiresAdvanced: true, returnsToSimple: false });
    expect(getFlowModePlan({})).toEqual({
      entryMode: "simple",
      requiresAdvanced: false,
      advancedReason: null,
      returnsToSimple: true,
    });
  });
});

describe("computeSuggestedTrim", () => {
  it("keeps a lead-in before the first milestone and a tail after the last", () => {
    const trim = computeSuggestedTrim({
      milestones: [
        { name: "opened", atSeconds: 2 },
        { name: "result", atSeconds: 8 },
      ],
      clipDurationSeconds: 10,
    });
    expect(trim).toEqual({ startSeconds: 0.6, endSeconds: 8.5, durationSeconds: 7.9 });
  });

  it("clamps to clip bounds and falls back to the whole clip without milestones", () => {
    expect(
      computeSuggestedTrim({
        milestones: [{ name: "first", atSeconds: 0.2 }],
        clipDurationSeconds: 3,
      }),
    ).toEqual({ startSeconds: 0, endSeconds: 1, durationSeconds: 1 });
    expect(
      computeSuggestedTrim({
        milestones: [{ name: "last", atSeconds: 9.8 }],
        clipDurationSeconds: 10,
      }),
    ).toEqual({ startSeconds: 8.4, endSeconds: 10, durationSeconds: 1.6 });
    expect(
      computeSuggestedTrim({ milestones: [], clipDurationSeconds: 5 }),
    ).toEqual({ startSeconds: 0, endSeconds: 5, durationSeconds: 5 });
  });

  it("enforces a minimum duration when milestones sit close together", () => {
    const trim = computeSuggestedTrim({
      milestones: [{ name: "only", atSeconds: 1.6 }],
      clipDurationSeconds: 4,
      minDurationSeconds: 1.5,
    });
    expect(trim.durationSeconds).toBeGreaterThanOrEqual(1.5);
    expect(trim.startSeconds).toBe(0.2);
    expect(trim.endSeconds).toBe(2.1);
  });

  it("rejects invalid clip durations", () => {
    expect(() => computeSuggestedTrim({ clipDurationSeconds: 0 })).toThrow(
      /positive clipDurationSeconds/,
    );
    expect(() => computeSuggestedTrim({})).toThrow(/positive clipDurationSeconds/);
  });
});
