import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import LiveTranscriptPreview, {
  formatVoiceDuration,
} from "./LiveTranscriptPreview";

describe("LiveTranscriptPreview", () => {
  it("formats duration in m:ss", () => {
    expect(formatVoiceDuration(0)).toBe("0:00");
    expect(formatVoiceDuration(5_400)).toBe("0:05");
    expect(formatVoiceDuration(65_000)).toBe("1:05");
  });

  it("renders committed text in normal foreground and tentative text dimmed alongside waveform and timer", () => {
    render(
      <LiveTranscriptPreview
        committed="Fix the flaky test"
        tentative="in voice streaming"
        levels={[0.1, 0.4, 0.8]}
        durationMs={12_300}
        phase="recording"
        onCancel={vi.fn()}
      />,
    );

    const committed = screen.getByTestId("live-transcript-committed");
    const tentative = screen.getByTestId("live-transcript-tentative");
    expect(committed).toHaveTextContent("Fix the flaky test");
    expect(committed.className).toContain("text-foreground");
    expect(tentative).toHaveTextContent("in voice streaming");
    expect(tentative.className).toContain("text-muted-foreground/60");

    expect(screen.getByTestId("voice-waveform-compact")).toBeInTheDocument();
    expect(screen.getByTestId("live-transcript-timer")).toHaveTextContent(
      "0:12",
    );
  });

  it("renders listening placeholder when no transcript has arrived yet", () => {
    render(
      <LiveTranscriptPreview
        committed=""
        tentative=""
        levels={[]}
        durationMs={0}
        phase="recording"
      />,
    );

    expect(screen.getByTestId("live-transcript-placeholder")).toHaveTextContent(
      "Listening…",
    );
  });

  it("invokes onCancel when clicking the cancel button", () => {
    const onCancel = vi.fn();
    render(
      <LiveTranscriptPreview
        committed="Hello"
        tentative="world"
        levels={[0.2]}
        durationMs={2_000}
        phase="recording"
        onCancel={onCancel}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Cancel voice recording" }),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
