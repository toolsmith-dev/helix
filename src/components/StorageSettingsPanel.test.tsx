import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import StorageSettingsPanel, { formatBytes } from "./StorageSettingsPanel";
import * as api from "../api";
import type {
  AutoRetentionConfig,
  StorageCleanupPreview,
  StorageCleanupResult,
  StorageStats,
} from "../types";

vi.mock("../api", () => ({
  getStorageStats: vi.fn(),
  getStorageRetentionConfig: vi.fn(),
  updateStorageRetentionConfig: vi.fn(),
  previewStorageCleanup: vi.fn(),
  runStorageCleanup: vi.fn(),
  compactDatabase: vi.fn(),
}));

const SAMPLE_STATS: StorageStats = {
  dbPath: "C:\\Users\\dev\\AppData\\Roaming\\helix\\helix.db",
  dbBytes: 120 * 1024 * 1024, // 120 MB
  walBytes: 15 * 1024 * 1024, // 15 MB
  shmBytes: 32 * 1024, // 32 KB
  totalDbBytes: 135 * 1024 * 1024 + 32 * 1024,
  pageSize: 4096,
  pageCount: 30720,
  freelistCount: 4096,
  freelistReclaimableBytes: 16 * 1024 * 1024, // 16 MB
  totalSessions: 42,
  totalMessages: 1280,
  breakdown: {
    tool: {
      rowCount: 450,
      totalBytes: 50 * 1024 * 1024,
      prunedCount: 12,
    },
    changes: {
      rowCount: 210,
      totalBytes: 30 * 1024 * 1024,
      prunedCount: 5,
    },
    chat: {
      rowCount: 600,
      totalBytes: 15 * 1024 * 1024,
      prunedCount: 0,
    },
    inlineAttachments: 2 * 1024 * 1024,
    inlineAttachmentRows: 4,
    other: {
      rowCount: 20,
      totalBytes: 3 * 1024 * 1024,
      prunedCount: 0,
    },
  },
  attachments: {
    totalCount: 18,
    uniqueBlobCount: 12,
    totalBlobBytes: 24 * 1024 * 1024,
    totalThumbBytes: 1 * 1024 * 1024,
    rootDir: "C:\\Users\\dev\\AppData\\Roaming\\helix\\attachments",
  },
  totalBytes: 160 * 1024 * 1024 + 32 * 1024,
};

const DEFAULT_RETENTION: AutoRetentionConfig = {
  enabled: true,
  retentionDays: 30,
  lastRunAt: "2026-12-19T12:00:00Z",
};

describe("StorageSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getStorageStats).mockResolvedValue(SAMPLE_STATS);
    vi.mocked(api.getStorageRetentionConfig).mockResolvedValue(
      DEFAULT_RETENTION,
    );
    vi.mocked(api.updateStorageRetentionConfig).mockImplementation(
      async (enabled, retentionDays) => ({
        enabled,
        retentionDays,
        lastRunAt: DEFAULT_RETENTION.lastRunAt,
      }),
    );
  });

  it("formats byte sizes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(16 * 1024 * 1024)).toBe("16.0 MB");
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
  });

  it("renders DB + WAL/SHM size, reclaimable space, attachments, and segmented breakdown legend", async () => {
    render(<StorageSettingsPanel />);

    expect(await screen.findByTestId("storage-total-db-size")).toHaveTextContent(
      "135 MB",
    );
    expect(screen.getByTestId("storage-reclaimable-size")).toHaveTextContent(
      "16.0 MB",
    );
    expect(screen.getByTestId("storage-attachments-size")).toHaveTextContent(
      "25.0 MB",
    );

    expect(
      screen.getByRole("img", { name: "Storage breakdown bar" }),
    ).toBeInTheDocument();

    // All 5 breakdown legend categories
    expect(screen.getByText("Tool outputs")).toBeInTheDocument();
    expect(screen.getByText("Git diffs")).toBeInTheDocument();
    expect(screen.getByText("Chat history")).toBeInTheDocument();
    expect(screen.getAllByText("Attachments").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Other")).toBeInTheDocument();

    // DB path and WAL/SHM breakdown
    expect(screen.getByText(SAMPLE_STATS.dbPath)).toBeInTheDocument();
    expect(screen.getByText(/120 MB DB/)).toBeInTheDocument();
    expect(screen.getByText(/15\.0 MB WAL\/SHM/)).toBeInTheDocument();
  });

  it("toggles automatic retention and updates retention period (7 / 30 / 90 days)", async () => {
    const user = userEvent.setup();
    render(<StorageSettingsPanel />);

    const autoToggle = await screen.findByRole("switch", {
      name: "Enable automatic cleanup",
    });
    expect(autoToggle).toHaveAttribute("aria-checked", "true");

    const ageGroup = screen.getByRole("radiogroup", {
      name: "Automatic retention age",
    });
    expect(
      within(ageGroup).getByRole("radio", { name: "30 days" }),
    ).toHaveAttribute("aria-checked", "true");

    // Switch to 7 days
    await user.click(within(ageGroup).getByRole("radio", { name: "7 days" }));
    await waitFor(() => {
      expect(api.updateStorageRetentionConfig).toHaveBeenCalledWith(true, 7);
    });

    // Switch to 90 days
    await user.click(within(ageGroup).getByRole("radio", { name: "90 days" }));
    await waitFor(() => {
      expect(api.updateStorageRetentionConfig).toHaveBeenCalledWith(true, 90);
    });

    // Disable automatic retention -> age buttons become disabled
    await user.click(autoToggle);
    await waitFor(() => {
      expect(api.updateStorageRetentionConfig).toHaveBeenCalledWith(false, 90);
    });
    expect(
      within(ageGroup).getByRole("radio", { name: "90 days" }),
    ).toBeDisabled();
  });

  it("runs on-demand Compact Database and displays summary feedback", async () => {
    const user = userEvent.setup();
    const compactResult: StorageCleanupResult = {
      operation: "compact_database",
      affectedSessions: 0,
      affectedMessages: 0,
      affectedAttachmentRows: 0,
      affectedAttachmentFiles: 0,
      skippedActiveSessions: 0,
      reclaimedBytes: 16 * 1024 * 1024,
      compacted: true,
      dbBytesBefore: 135 * 1024 * 1024,
      dbBytesAfter: 119 * 1024 * 1024,
    };
    vi.mocked(api.compactDatabase).mockResolvedValue(compactResult);

    render(<StorageSettingsPanel />);

    const compactBtn = await screen.findByRole("button", {
      name: "Compact Database",
    });
    await user.click(compactBtn);

    await waitFor(() => {
      expect(api.compactDatabase).toHaveBeenCalledTimes(1);
    });

    expect(await screen.findByRole("status")).toHaveTextContent(
      /Database compacted.*16\.0 MB reclaimed/,
    );
    // Refreshed stats after compact
    expect(api.getStorageStats).toHaveBeenCalledTimes(2);
  });

  it("opens a portal confirmation modal with live preview, skipped active sessions, age filter, and executes cleanup", async () => {
    const user = userEvent.setup();
    const initialPreview: StorageCleanupPreview = {
      operation: "prune_tool_payloads",
      affectedSessions: 8,
      affectedMessages: 145,
      affectedAttachmentRows: 0,
      affectedAttachmentFiles: 0,
      skippedActiveSessions: 2,
      estimatedReclaimableBytes: 42 * 1024 * 1024,
    };
    const sevenDayPreview: StorageCleanupPreview = {
      operation: "prune_tool_payloads",
      affectedSessions: 14,
      affectedMessages: 310,
      affectedAttachmentRows: 0,
      affectedAttachmentFiles: 0,
      skippedActiveSessions: 2,
      estimatedReclaimableBytes: 48 * 1024 * 1024,
    };
    const cleanupResult: StorageCleanupResult = {
      operation: "prune_tool_payloads",
      affectedSessions: 14,
      affectedMessages: 310,
      affectedAttachmentRows: 0,
      affectedAttachmentFiles: 0,
      skippedActiveSessions: 2,
      reclaimedBytes: 46 * 1024 * 1024,
      compacted: true,
      dbBytesBefore: 135 * 1024 * 1024,
      dbBytesAfter: 89 * 1024 * 1024,
    };

    vi.mocked(api.previewStorageCleanup)
      .mockResolvedValueOnce(initialPreview)
      .mockResolvedValueOnce(sevenDayPreview);
    vi.mocked(api.runStorageCleanup).mockResolvedValue(cleanupResult);

    const { container } = render(<StorageSettingsPanel />);
    await screen.findByTestId("storage-total-db-size");

    // Click first "Prune…" button (Prune tool outputs)
    const pruneButtons = screen.getAllByRole("button", { name: "Prune…" });
    await user.click(pruneButtons[0]);

    // Portal dialog rendered in document.body (outside component container)
    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Prune tool outputs",
    });
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);

    expect(api.previewStorageCleanup).toHaveBeenCalledWith({
      operation: "prune_tool_payloads",
      olderThanDays: 30,
    });

    expect(
      await within(dialog).findByTestId("cleanup-preview-estimated-bytes"),
    ).toHaveTextContent("42.0 MB");
    expect(
      within(dialog).getByTestId("cleanup-preview-sessions"),
    ).toHaveTextContent("8");
    expect(
      within(dialog).getByTestId("cleanup-preview-messages"),
    ).toHaveTextContent("145");
    expect(
      within(dialog).getByText(/2 active sessions will be skipped/i),
    ).toBeInTheDocument();

    // Change age threshold in modal to 7 days -> re-fetches preview
    const modalAgeGroup = within(dialog).getByRole("radiogroup", {
      name: "Cleanup age threshold",
    });
    await user.click(
      within(modalAgeGroup).getByRole("radio", { name: "7 days" }),
    );

    await waitFor(() => {
      expect(api.previewStorageCleanup).toHaveBeenCalledWith({
        operation: "prune_tool_payloads",
        olderThanDays: 7,
      });
    });
    expect(
      await within(dialog).findByTestId("cleanup-preview-estimated-bytes"),
    ).toHaveTextContent("48.0 MB");

    // Confirm cleanup
    await user.click(
      within(dialog).getByRole("button", { name: "Prune Tool Outputs" }),
    );

    await waitFor(() => {
      expect(api.runStorageCleanup).toHaveBeenCalledWith({
        operation: "prune_tool_payloads",
        olderThanDays: 7,
      });
    });

    // Modal closes and post-cleanup summary appears
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Confirm Prune tool outputs" }),
      ).not.toBeInTheDocument();
    });

    expect(await screen.findByRole("status")).toHaveTextContent(
      /Cleanup complete: pruned 310 messages \(46\.0 MB freed · database compacted · 2 active sessions skipped\)/,
    );
    expect(api.getStorageStats).toHaveBeenCalledTimes(2);
  });

  it("shows attachment counts for Clean attachments and disables confirm when nothing matches", async () => {
    const user = userEvent.setup();
    vi.mocked(api.previewStorageCleanup).mockResolvedValueOnce({
      operation: "clean_attachments",
      affectedSessions: 0,
      affectedMessages: 0,
      affectedAttachmentRows: 0,
      affectedAttachmentFiles: 0,
      skippedActiveSessions: 0,
      estimatedReclaimableBytes: 0,
    });

    render(<StorageSettingsPanel />);
    await screen.findByTestId("storage-total-db-size");

    await user.click(screen.getByRole("button", { name: "Clean…" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Clean attachments",
    });
    expect(api.previewStorageCleanup).toHaveBeenCalledWith({
      operation: "clean_attachments",
    });

    expect(
      await within(dialog).findByTestId("cleanup-preview-attachment-files"),
    ).toHaveTextContent("0");
    expect(
      within(dialog).getByTestId("cleanup-preview-attachment-rows"),
    ).toHaveTextContent("0");
    expect(
      within(dialog).getByText(/Nothing matches this cleanup criteria/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Clean Attachments" }),
    ).toBeDisabled();

    // Escape closes the portal modal
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Confirm Clean attachments" }),
      ).not.toBeInTheDocument();
    });
  });

  it("retries failed preview requests inside the confirmation modal", async () => {
    const user = userEvent.setup();
    vi.mocked(api.previewStorageCleanup)
      .mockRejectedValueOnce(new Error("Database is busy"))
      .mockResolvedValueOnce({
        operation: "delete_old_sessions",
        affectedSessions: 3,
        affectedMessages: 45,
        affectedAttachmentRows: 0,
        affectedAttachmentFiles: 0,
        skippedActiveSessions: 1,
        estimatedReclaimableBytes: 5 * 1024 * 1024,
      });

    render(<StorageSettingsPanel />);
    await screen.findByTestId("storage-total-db-size");

    await user.click(screen.getByRole("button", { name: "Delete…" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Delete old sessions",
    });
    expect(
      await within(dialog).findByText("Database is busy"),
    ).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole("button", { name: "Retry Preview" }),
    );
    expect(
      await within(dialog).findByTestId("cleanup-preview-estimated-bytes"),
    ).toHaveTextContent("5.00 MB");
  });

  it("renders safe defaults when storage stats and retention responses are null or malformed", async () => {
    vi.mocked(api.getStorageStats)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ breakdown: null } as never);
    vi.mocked(api.getStorageRetentionConfig)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ enabled: "nope", retentionDays: NaN } as never);

    const first = render(<StorageSettingsPanel />);

    expect(
      await screen.findByTestId("storage-total-db-size"),
    ).toHaveTextContent("0 B");
    expect(
      screen.getByRole("switch", { name: "Enable automatic cleanup" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("radio", { name: "30 days" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(document.body.textContent).not.toMatch(
      /Cannot read properties|NaN/,
    );

    first.unmount();

    render(<StorageSettingsPanel />);
    expect(
      await screen.findByTestId("storage-total-db-size"),
    ).toHaveTextContent("0 B");
    expect(
      screen.getByRole("switch", { name: "Enable automatic cleanup" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("radio", { name: "30 days" }),
    ).toHaveAttribute("aria-checked", "true");
  });
});
