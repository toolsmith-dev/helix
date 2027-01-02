import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { WorkflowDefinition, WorkflowStagePreview } from "../../types";
import { WorkflowMiniPipelineStrip } from "./WorkflowMiniPipelineStrip";

describe("WorkflowMiniPipelineStrip", () => {
  it("renders color-coded stage pills for agent, gate, parallel, check, and loop stages", () => {
    const stages: WorkflowStagePreview[] = [
      { id: "design", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
      { id: "gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
      {
        id: "impl",
        name: "Parallel Impl",
        stepCount: 2,
        stepKinds: ["agent", "agent"],
      },
      { id: "verify", name: "Check", stepCount: 2, stepKinds: ["check", "check"] },
      { id: "loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "ship", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ];

    const { container } = render(<WorkflowMiniPipelineStrip stages={stages} />);

    expect(screen.getByText("Spec")).toBeInTheDocument();
    expect(screen.getByText("Gate")).toBeInTheDocument();
    expect(screen.getByText("2|| Impl")).toBeInTheDocument();
    expect(screen.getByText("Check")).toBeInTheDocument();
    expect(screen.getByText("3 Loop")).toBeInTheDocument();
    expect(screen.getByText("PR")).toBeInTheDocument();

    const tones = Array.from(
      container.querySelectorAll("[data-pipeline-node-tone]"),
    ).map((el) => el.getAttribute("data-pipeline-node-tone"));
    expect(tones).toEqual(["agent", "gate", "parallel", "check", "loop", "agent"]);

    // Stage pills are differentiated through semantic theme tokens, not
    // raw palette/hex literals.
    const byTone = (tone: string) =>
      container.querySelector(`[data-pipeline-node-tone="${tone}"]`) as
        | HTMLElement
        | null;
    expect(byTone("agent")?.className).toContain("bg-secondary");
    expect(byTone("parallel")?.className).toContain("bg-info/12");
    expect(byTone("gate")?.className).toContain("bg-warning/12");
    expect(byTone("check")?.className).toContain("bg-success/12");
    expect(byTone("loop")?.className).toContain("bg-loop/12");
  });

  it("pairs every separator arrow with the stage pill that follows it so wrapped lines never end with a dangling arrow", () => {
    const stages: WorkflowStagePreview[] = [
      { id: "changelog", name: "Changelog", stepCount: 1, stepKinds: ["agent"] },
      { id: "build", name: "3-OS Build", stepCount: 1, stepKinds: ["agent"] },
      { id: "gate", name: "Go/No-Go Gate", stepCount: 1, stepKinds: ["human_gate"] },
      { id: "tag", name: "Tag", stepCount: 1, stepKinds: ["agent"] },
    ];

    render(<WorkflowMiniPipelineStrip stages={stages} />);

    const strip = screen.getByTestId("workflow-mini-pipeline-strip");
    const items = Array.from(strip.children) as HTMLElement[];
    expect(items).toHaveLength(4);

    items.forEach((item, index) => {
      const text = item.textContent ?? "";
      if (index === 0) {
        expect(text).toBe("Changelog");
      } else {
        // The arrow leads its stage pill inside the same nowrap flex item, so
        // wrapping moves the arrow and pill to the next line together.
        expect(text).toBe(`→${stages[index].name}`);
        expect(item.querySelector("span")?.textContent).toBe("→");
      }
      expect(text.endsWith("→")).toBe(false);
    });
  });

  it("renders from a full WorkflowDefinition with inverted check and loop maxIterations", () => {
    const definition: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "bug-repro-fix",
      name: "Bug Repro Fix",
      description: "Test",
      version: 1,
      category: "debugging",
      mode: "strict",
      stages: [
        {
          id: "repro_check",
          name: "Fail",
          steps: [
            {
              id: "confirm",
              kind: "check",
              title: "Confirm Fails",
              command: "cargo test",
              expect: "exit_nonzero",
            },
          ],
        },
        {
          id: "review",
          name: "Fix",
          steps: [
            {
              id: "fix_loop",
              kind: "loop",
              title: "Fix Loop",
              maxIterations: 3,
              evaluator: { prompt: "Eval" },
              optimizer: { prompt: "Opt" },
            },
          ],
        },
      ],
    };

    render(<WorkflowMiniPipelineStrip definition={definition} size="sm" bare />);
    expect(screen.getByText("Fail!")).toBeInTheDocument();
    expect(screen.getByText("3 Fix")).toBeInTheDocument();
  });

  it("falls back to workflow summary counts when stages preview is omitted", () => {
    render(
      <WorkflowMiniPipelineStrip
        workflow={{
          stageCount: 4,
          agentCount: 2,
          checkCount: 1,
          gateCount: 1,
          loopCount: 1,
        }}
      />,
    );

    expect(screen.getByText("2|| Agents")).toBeInTheDocument();
    expect(screen.getByText("Gate")).toBeInTheDocument();
    expect(screen.getByText("Check")).toBeInTheDocument();
    expect(screen.getByText("Loop")).toBeInTheDocument();
  });

  it("returns null when no stages or counts are provided", () => {
    const { container } = render(<WorkflowMiniPipelineStrip stages={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
