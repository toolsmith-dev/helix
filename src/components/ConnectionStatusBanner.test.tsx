import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ConnectionStatusBanner from "./ConnectionStatusBanner";
import type { RemoteConnectionState } from "../backend";
import { setLanguagePreference } from "../i18n";

const baseState: RemoteConnectionState = {
  phase: "connected",
  backendId: "remote-1",
  backendName: "windows (100.117.71.85)",
  attempt: 0,
  maxAttempts: 3,
  offline: false,
  lastError: null,
};

describe("ConnectionStatusBanner", () => {
  beforeEach(async () => {
    await setLanguagePreference("en");
  });

  afterEach(async () => {
    await setLanguagePreference("en");
  });

  it("renders nothing when local, connecting, or connected", () => {
    for (const phase of ["local", "connecting", "connected"] as const) {
      const { container, unmount } = render(
        <ConnectionStatusBanner
          status={{ ...baseState, phase }}
          serverName="windows (100.117.71.85)"
          onRetry={vi.fn()}
        />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("renders reconnecting banner with attempt counter and Retry now action", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <ConnectionStatusBanner
        status={{ ...baseState, phase: "reconnecting", attempt: 2, maxAttempts: 3 }}
        serverName="windows (100.117.71.85)"
        onRetry={onRetry}
      />,
    );

    const banner = screen.getByTestId("connection-status-banner");
    expect(banner).toHaveAttribute("data-connection-phase", "reconnecting");
    expect(banner).toHaveTextContent("Disconnected — Reconnecting (2/3)…");

    await user.click(screen.getByTestId("connection-retry-now-button"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders disconnected banner with server name and prominent Retry button", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <ConnectionStatusBanner
        status={{ ...baseState, phase: "disconnected", attempt: 3, maxAttempts: 3 }}
        serverName="windows (100.117.71.85)"
        onRetry={onRetry}
      />,
    );

    const banner = screen.getByTestId("connection-status-banner");
    expect(banner).toHaveAttribute("data-connection-phase", "disconnected");
    expect(banner).toHaveTextContent("Disconnected from windows (100.117.71.85)");

    await user.click(screen.getByTestId("connection-retry-button"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders offline copy when browser is offline and localizes cleanly", async () => {
    render(
      <ConnectionStatusBanner
        status={{
          ...baseState,
          phase: "disconnected",
          attempt: 3,
          offline: true,
        }}
        serverName="windows (100.117.71.85)"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Offline — Disconnected from windows (100.117.71.85)",
    );

    await setLanguagePreference("zh-CN");
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "离线 — 已与 windows (100.117.71.85) 断开连接",
    );
  });
});
