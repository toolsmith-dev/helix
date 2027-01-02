import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import UsageReportModal from "./UsageReportModal";
import * as api from "../api";
import type { ProviderQuotaReport, UsageReport } from "../types";

vi.mock("../api", () => ({
  getUsageReport: vi.fn(),
  getProviderQuotas: vi.fn(),
}));

const sampleQuotaReport: ProviderQuotaReport = {
  updatedAt: "2026-12-22T12:00:00Z",
  providers: [
    {
      provider: "claude",
      label: "Claude",
      status: "ok",
      plan: "Pro",
      source: "oauth_api",
      windows: [
        {
          id: "five_hour",
          label: "5-hour window",
          usedPercent: 28,
          remainingPercent: 72,
          resetInSeconds: 5400,
        },
      ],
      primaryUsedPercent: 28,
      primaryRemainingPercent: 72,
      fetchedAt: "2026-12-22T12:00:00Z",
      cached: false,
    },
    {
      provider: "codex",
      label: "Codex",
      status: "unavailable",
      source: "unavailable",
      windows: [],
      fetchedAt: "2026-12-22T12:00:00Z",
      cached: false,
      error: "No local Codex credentials",
    },
  ],
};

const sampleReport7d: UsageReport = {
  timeframe: "7d",
  totalSessions: 3,
  totalTurns: 12,
  totalSteps: 34,
  totalLlmMs: 20000,
  totalToolMs: 5000,
  avgTtftMs: 320,
  avgTps: 215,
  inputTokens: 10000,
  outputTokens: 4300,
  cachedReadTokens: 8000,
  totalTokens: 14300,
  cacheHitPercent: 44,
  daily: [
    {
      date: "2026-12-12",
      turns: 5,
      steps: 14,
      inputTokens: 4200,
      outputTokens: 1800,
      cachedReadTokens: 3000,
      totalTokens: 6000,
      cacheHitPercent: 42,
      llmMs: 8000,
      toolMs: 2000,
    },
    {
      date: "2026-12-13",
      turns: 7,
      steps: 20,
      inputTokens: 5800,
      outputTokens: 2500,
      cachedReadTokens: 5000,
      totalTokens: 8300,
      cacheHitPercent: 46,
      llmMs: 12000,
      toolMs: 3000,
    },
  ],
  byAgent: [
    {
      agentName: "OMP",
      modelId: "kimi-k2.7",
      turns: 12,
      steps: 34,
      inputTokens: 10000,
      outputTokens: 4300,
      cachedReadTokens: 8000,
      totalTokens: 14300,
      cacheHitPercent: 44,
      llmMs: 20000,
      avgTps: 215,
    },
  ],
  topSessions: [
    {
      sessionId: "s-top",
      sessionTitle: "Build Usage Report",
      projectName: "Helix",
      turns: 8,
      steps: 22,
      totalTokens: 10500,
      llmMs: 14000,
      toolMs: 3500,
      lastActiveAt: "2026-12-13T17:00:00Z",
    },
  ],
};

describe("UsageReportModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getUsageReport).mockResolvedValue(sampleReport7d);
    vi.mocked(api.getProviderQuotas).mockResolvedValue(sampleQuotaReport);
  });

  it("renders global statistics, switches timeframes, and opens top sessions", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onOpenSessionById = vi.fn();

    render(
      <UsageReportModal
        onClose={onClose}
        onOpenSessionById={onOpenSessionById}
      />,
    );

    expect(await screen.findByText("12 turns · 34 steps")).toBeInTheDocument();
    const reportedTotal = screen.getByTestId("usage-kpi-reported-total");
    expect(reportedTotal).toHaveTextContent("Reported Total");
    expect(reportedTotal).toHaveTextContent("14.3K tok");
    expect(reportedTotal).toHaveTextContent(
      "Provider-reported; cache inclusion varies",
    );
    const cacheRead = screen.getByTestId("usage-kpi-cache-read");
    expect(cacheRead).toHaveTextContent("Cache Read");
    expect(cacheRead).toHaveTextContent("8K tok");
    const cacheShare = screen.getByTestId("usage-kpi-cache-share");
    expect(cacheShare).toHaveTextContent("Cache Share");
    expect(cacheShare).toHaveTextContent("44%");
    expect(screen.getByText("215 tok/s")).toBeInTheDocument();
    expect(screen.getByText("OMP")).toBeInTheDocument();
    expect(screen.getByText("Build Usage Report")).toBeInTheDocument();
    expect(
      screen.getByTitle(
        "2026-12-12: 5 turns, 14 steps, 6K tok, Input 4.2K tok, Output 1.8K tok, Cache Read 3K tok, Cache Share 42%",
      ),
    ).toBeInTheDocument();
    const agentBreakdown = screen.getByTestId("usage-agent-breakdown");
    expect(within(agentBreakdown).getByText("10K")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("4.3K")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("8K")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("44%")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("14.3K")).toBeInTheDocument();

    vi.mocked(api.getUsageReport).mockResolvedValueOnce({
      ...sampleReport7d,
      timeframe: "30d",
      totalTurns: 25,
      totalSteps: 60,
    });
    await user.click(screen.getByRole("button", { name: "30d" }));

    await waitFor(() => {
      expect(api.getUsageReport).toHaveBeenCalledWith("30d");
      expect(screen.getByText("25 turns · 60 steps")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Build Usage Report/ }));
    expect(onOpenSessionById).toHaveBeenCalledWith("s-top");
    expect(onClose).toHaveBeenCalled();
  });

  it("renders token breakdown and formats large totals across units", async () => {
    vi.mocked(api.getUsageReport).mockResolvedValueOnce({
      ...sampleReport7d,
      inputTokens: 1_500_000_000,
      outputTokens: 590_000_000,
      cachedReadTokens: 1_000_000_000,
      totalTokens: 2_090_000_000,
      cacheHitPercent: 40,
      byAgent: [
        {
          ...sampleReport7d.byAgent[0],
          inputTokens: 1_500_000_000,
          outputTokens: 590_000_000,
          cachedReadTokens: 1_000_000_000,
          totalTokens: 2_090_000_000,
          cacheHitPercent: 40,
        },
      ],
    });

    render(<UsageReportModal onClose={vi.fn()} />);

    const breakdown = await screen.findByTestId("usage-modal-token-breakdown");
    expect(within(breakdown).getByText("Token Breakdown")).toBeInTheDocument();
    expect(
      within(breakdown).getByText("Reported Total: 2.09B tok"),
    ).toBeInTheDocument();
    expect(within(breakdown).getByText("Input")).toBeInTheDocument();
    expect(within(breakdown).getByText("1.5B tok")).toBeInTheDocument();
    expect(within(breakdown).getByText("Output")).toBeInTheDocument();
    expect(within(breakdown).getByText("590M tok")).toBeInTheDocument();
    expect(within(breakdown).getByText("Cache Read")).toBeInTheDocument();
    expect(within(breakdown).getByText("1B tok")).toBeInTheDocument();
    expect(
      within(breakdown).queryByText(/Cache Write|Reasoning/i),
    ).not.toBeInTheDocument();
    expect(screen.getByText("2.09B tok")).toBeInTheDocument();
    expect(screen.getByTestId("usage-kpi-cache-share")).toHaveTextContent(
      "40%",
    );
    const agentBreakdown = screen.getByTestId("usage-agent-breakdown");
    expect(within(agentBreakdown).getByText("1.5B")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("590M")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("1B")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("40%")).toBeInTheDocument();
    expect(within(agentBreakdown).getByText("2.09B")).toBeInTheDocument();
  });

  it("renders empty state when no turns are recorded", async () => {
    vi.mocked(api.getUsageReport).mockResolvedValueOnce({
      ...sampleReport7d,
      totalSessions: 0,
      totalTurns: 0,
      totalSteps: 0,
      totalTokens: 0,
      daily: [],
      byAgent: [],
      topSessions: [],
    });

    render(<UsageReportModal onClose={vi.fn()} />);

    expect(
      await screen.findByText("No recorded turns yet"),
    ).toBeInTheDocument();
  });

  it("renders an explicit unavailable state when the backend returns no usage report", async () => {
    vi.mocked(api.getUsageReport).mockResolvedValueOnce(
      null as unknown as UsageReport,
    );

    render(<UsageReportModal onClose={vi.fn()} />);

    const unavailable = await screen.findByTestId("usage-report-unavailable");
    expect(unavailable).toHaveTextContent("No usage report data");
    expect(unavailable).toHaveTextContent(
      "No usage statistics were returned for this timeframe.",
    );
  });

  it("renders an error state when the usage report fails to load", async () => {
    vi.mocked(api.getUsageReport).mockRejectedValueOnce(new Error("boom"));

    render(<UsageReportModal onClose={vi.fn()} />);

    const unavailable = await screen.findByTestId("usage-report-unavailable");
    expect(unavailable).toHaveTextContent("Unable to load usage report");
    expect(screen.getByText("Error: boom")).toBeInTheDocument();
  });

  it("renders provider rate-limit & quota breakdown and supports manual refresh", async () => {
    const user = userEvent.setup();
    render(<UsageReportModal onClose={vi.fn()} />);

    expect(
      await screen.findByText("Provider Rate Limits & Quotas"),
    ).toBeInTheDocument();
    expect(await screen.findByTestId("quota-card-claude")).toBeInTheDocument();
    expect(screen.getByText("5-hour window")).toBeInTheDocument();
    expect(screen.getByText("72% left")).toBeInTheDocument();
    expect(screen.getByText("28% used · resets in 1h 30m")).toBeInTheDocument();
    expect(screen.getByText("Codex")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Refresh provider quotas" }),
    );
    await waitFor(() => {
      expect(api.getProviderQuotas).toHaveBeenCalledWith(true);
    });
  });
});
