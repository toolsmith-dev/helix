import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionWakeupBar from "./SessionWakeupBar";
import type { CaptainWakeup } from "../types";
import enChat from "../locales/en/chat.json";
import deChat from "../locales/de/chat.json";
import esChat from "../locales/es/chat.json";
import frChat from "../locales/fr/chat.json";
import zhChat from "../locales/zh-CN/chat.json";

function makeWakeup(overrides: Partial<CaptainWakeup> = {}): CaptainWakeup {
  const now = Date.now();
  return {
    id: "wk-1",
    sessionId: "sess-normal-1",
    dedupeKey: "pr-ci",
    reason: "Wait for PR #272 CI checks to pass",
    fireAt: new Date(now + 45_000).toISOString(),
    intervalSeconds: 30,
    maxFires: null,
    fireCount: 0,
    status: "pending",
    createdAt: new Date(now - 5_000).toISOString(),
    updatedAt: new Date(now - 5_000).toISOString(),
    lastFiredAt: null,
    checkCommand: "gh pr checks 272",
    checkCwd: null,
    wakeOn: "exit_0",
    lastCheckOutputHash: null,
    checkCount: 2,
    maxChecks: 60,
    checkTimeoutSeconds: 15,
    ...overrides,
  };
}

describe("SessionWakeupBar", () => {
  it("renders nothing when there are no pending wakeups", () => {
    const { container } = render(
      <SessionWakeupBar wakeups={[]} onCancel={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders waiting indicator with reason, countdown, conditional badge, and working cancel button", async () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const wakeup = makeWakeup();
    render(<SessionWakeupBar wakeups={[wakeup]} onCancel={onCancel} />);

    expect(screen.getByTestId("session-wakeup-bar")).toBeInTheDocument();
    expect(screen.getByText("Waiting on wakeup:")).toBeInTheDocument();
    expect(screen.getByTestId("session-wakeup-reason")).toHaveTextContent(
      "Wait for PR #272 CI checks to pass",
    );
    expect(
      screen.getByTestId("session-wakeup-conditional-badge"),
    ).toHaveTextContent("2/60");
    expect(screen.getByTestId("session-wakeup-countdown")).toBeInTheDocument();

    const cancelBtn = screen.getByTestId("session-wakeup-cancel-wk-1");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledWith("wk-1");
    });
  });

  it("sorts soonest-first and lets users expand and cancel additional wakeups", async () => {
    const now = Date.now();
    const later = makeWakeup({
      id: "wk-later",
      reason: "Check deploy health",
      fireAt: new Date(now + 300_000).toISOString(),
      checkCommand: null,
      wakeOn: null,
    });
    const sooner = makeWakeup({
      id: "wk-sooner",
      reason: "Wait for unit tests",
      fireAt: new Date(now + 20_000).toISOString(),
    });
    const onCancel = vi.fn().mockResolvedValue(undefined);

    render(<SessionWakeupBar wakeups={[later, sooner]} onCancel={onCancel} />);

    expect(screen.getByTestId("session-wakeup-reason")).toHaveTextContent(
      "Wait for unit tests",
    );
    const expandBtn = screen.getByTestId("session-wakeup-expand");
    expect(expandBtn).toHaveTextContent("+1 more");

    fireEvent.click(expandBtn);
    expect(screen.getByTestId("session-wakeup-list")).toBeInTheDocument();
    expect(
      screen.getByTestId("session-wakeup-item-wk-later"),
    ).toHaveTextContent("Check deploy health");

    fireEvent.click(screen.getByTestId("session-wakeup-cancel-wk-later"));
    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledWith("wk-later");
    });
  });

  it("defines all wakeup i18n keys across all 5 locales", () => {
    const requiredKeys = [
      "waitingLabel",
      "cancel",
      "cancelling",
      "cancelAria",
      "moreCount",
      "expandAria",
      "collapseAria",
      "zeroTokenBadge",
      "regionAria",
    ] as const;

    const locales = {
      en: enChat,
      de: deChat,
      es: esChat,
      fr: frChat,
      "zh-CN": zhChat,
    };

    for (const [locale, bundle] of Object.entries(locales)) {
      const wakeupDict = (bundle as { wakeup?: Record<string, string> }).wakeup;
      expect(wakeupDict, `missing wakeup section in ${locale}`).toBeDefined();
      for (const key of requiredKeys) {
        expect(
          wakeupDict?.[key]?.trim(),
          `missing chat.wakeup.${key} in ${locale}`,
        ).toBeTruthy();
      }
    }
  });
});
