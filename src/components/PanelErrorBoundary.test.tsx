import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PanelErrorBoundary from "./PanelErrorBoundary";

function ThrowingChild({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error("Simulated panel render crash");
  }
  return <div>Panel content</div>;
}

describe("PanelErrorBoundary", () => {
  it("contains render errors and recovers when the user retries", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    let shouldThrow = true;

    function Harness() {
      return <ThrowingChild shouldThrow={shouldThrow} />;
    }

    try {
      render(
        <PanelErrorBoundary label="Test panel">
          <Harness />
        </PanelErrorBoundary>,
      );

      expect(screen.getByTestId("panel-error-fallback")).toBeInTheDocument();
      expect(screen.getByText("Section unavailable")).toBeInTheDocument();

      shouldThrow = false;
      await user.click(screen.getByRole("button", { name: "Try again" }));

      expect(await screen.findByText("Panel content")).toBeInTheDocument();
      expect(
        screen.queryByTestId("panel-error-fallback"),
      ).not.toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("renders a fixed overlay fallback when used for modal boundaries", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      render(
        <PanelErrorBoundary label="Test modal" overlay>
          <ThrowingChild shouldThrow />
        </PanelErrorBoundary>,
      );

      expect(screen.getByTestId("panel-error-overlay")).toHaveClass(
        "fixed",
        "inset-0",
      );
      expect(screen.getByTestId("panel-error-fallback")).toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
