import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CompactionDivider, {
  parsePersistedCompaction,
} from "./CompactionDivider";

describe("CompactionDivider", () => {
  it("renders in-progress compaction state", () => {
    render(
      <CompactionDivider
        item={{ compactionId: "c-1", status: "in_progress" }}
      />,
    );
    expect(
      screen.getByRole("separator", { name: /Compacting context/i }),
    ).toBeInTheDocument();
  });

  it("renders completed compaction with token delta and expandable summary", async () => {
    const user = userEvent.setup();
    render(
      <CompactionDivider
        item={{
          compactionId: "c-2",
          status: "completed",
          beforeTokens: 142000,
          afterTokens: 18500,
          summary: "Retained key design decisions.",
        }}
      />,
    );

    expect(
      screen.getByRole("separator", {
        name: /Context compacted 142K to 18\.5K tokens/i,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Retained key design decisions.")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Summary/i }));
    expect(
      screen.getByText("Retained key design decisions."),
    ).toBeInTheDocument();
  });

  it("renders failed compaction with error detail", () => {
    render(
      <CompactionDivider
        item={{
          compactionId: "c-3",
          status: "failed",
          error: "Model overloaded",
        }}
      />,
    );
    expect(
      screen.getByRole("separator", {
        name: /Context compaction failed: Model overloaded/i,
      }),
    ).toBeInTheDocument();
  });

  it("parses persisted compaction JSON safely", () => {
    expect(parsePersistedCompaction("not json")).toBeNull();
    expect(
      parsePersistedCompaction(
        JSON.stringify({
          compactionId: "c-4",
          status: "completed",
          beforeTokens: 100000,
          afterTokens: 15000,
          summary: "Short summary",
        }),
      ),
    ).toEqual({
      compactionId: "c-4",
      status: "completed",
      beforeTokens: 100000,
      afterTokens: 15000,
      summary: "Short summary",
      error: null,
    });
  });
});
