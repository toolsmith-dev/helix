import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainInternalLogPanel, {
  CAPTAIN_LOG_ENTRIES_CHUNK,
  INITIAL_CAPTAIN_LOG_ENTRIES,
} from "./CaptainInternalLogPanel";
import type {
  CaptainInternalMessageItem,
  CaptainInternalTraceEvent,
} from "../../types";

function makePersistedToolItem(
  index: number,
  overrides?: Partial<CaptainInternalMessageItem>,
): CaptainInternalMessageItem {
  const createdAt = new Date(1_700_000_000_000 + index * 1000).toISOString();
  const content = JSON.stringify({
    name: `tool_${index}`,
    status: "completed",
    output: `payload-${index}`,
  });
  return {
    id: `msg-${index}`,
    sessionId: "cap-1",
    role: "tool",
    content,
    attachments: "[]",
    visibility: "internal",
    metadataJson: null,
    createdAt,
    summary: `tool_${index} (completed)`,
    contentTruncated: false,
    contentBytes: content.length,
    ...overrides,
  };
}

describe("CaptainInternalLogPanel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("windows 1,200+ entries to the initial tail without eager JSON.stringify", () => {
    const items: CaptainInternalMessageItem[] = Array.from(
      { length: 1200 },
      (_, idx) => makePersistedToolItem(idx + 1),
    );
    const stringifySpy = vi.spyOn(JSON, "stringify");

    render(
      <CaptainInternalLogPanel
        sessionId="cap-1"
        internalMessages={items}
        liveTraces={[]}
        totalPersistedCount={1200}
      />,
    );

    // Only the trailing window is mounted in the DOM
    const renderedRows = screen.getAllByTestId("captain-internal-log-entry");
    expect(renderedRows).toHaveLength(INITIAL_CAPTAIN_LOG_ENTRIES);
    expect(screen.getByTestId("captain-internal-log-count")).toHaveTextContent(
      "1200",
    );
    // No eager JSON.stringify(..., null, 2) formatting while collapsed
    const prettyPrintCalls = () =>
      stringifySpy.mock.calls.filter(
        (call) => call[1] === null && call[2] === 2,
      );
    expect(prettyPrintCalls()).toHaveLength(0);

    // Reveals the next chunk on "Load earlier"
    const loadEarlierBtn = screen.getByTestId(
      "captain-internal-log-load-earlier",
    );
    expect(loadEarlierBtn).toHaveTextContent(
      `Load earlier (${1200 - INITIAL_CAPTAIN_LOG_ENTRIES} hidden)`,
    );
    fireEvent.click(loadEarlierBtn);
    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(
      INITIAL_CAPTAIN_LOG_ENTRIES + CAPTAIN_LOG_ENTRIES_CHUNK,
    );

    // Expanding a single row lazily formats only that row
    const rowsAfterLoad = screen.getAllByTestId("captain-internal-log-entry");
    const lastRowButton =
      rowsAfterLoad[rowsAfterLoad.length - 1].querySelector("button")!;
    fireEvent.click(lastRowButton);
    expect(prettyPrintCalls()).toHaveLength(1);
    expect(screen.getByTestId("captain-internal-log-detail")).toHaveTextContent(
      '"name": "tool_1200"',
    );
  });

  it("lazy-loads full content on expand for truncated entries and caches it", async () => {
    const truncatedItem = makePersistedToolItem(1, {
      id: "heavy-1",
      content: '{"name":"app_inspect","status":"completed","output":"preview',
      summary: "app_inspect (completed)",
      contentTruncated: true,
      contentBytes: 128_000,
    });
    const onLoadFullMessage = vi.fn().mockResolvedValue(
      JSON.stringify({
        name: "app_inspect",
        status: "completed",
        output: "FULL_LAZY_PAYLOAD_CONTENT",
      }),
    );

    render(
      <CaptainInternalLogPanel
        sessionId="cap-1"
        internalMessages={[truncatedItem]}
        liveTraces={[]}
        onLoadFullMessage={onLoadFullMessage}
      />,
    );

    expect(onLoadFullMessage).not.toHaveBeenCalled();
    const rowButton = screen
      .getByTestId("captain-internal-log-entry")
      .querySelector("button")!;

    // First expand triggers lazy fetch
    fireEvent.click(rowButton);
    expect(onLoadFullMessage).toHaveBeenCalledTimes(1);
    expect(onLoadFullMessage).toHaveBeenCalledWith("heavy-1");

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-internal-log-detail"),
      ).toHaveTextContent("FULL_LAZY_PAYLOAD_CONTENT");
    });

    // Collapse and re-expand uses cached detail without refetching
    fireEvent.click(rowButton);
    fireEvent.click(rowButton);
    expect(onLoadFullMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("captain-internal-log-detail")).toHaveTextContent(
      "FULL_LAZY_PAYLOAD_CONTENT",
    );
  });

  it("invokes onLoadMore for server pagination when local window is exhausted", () => {
    const items = Array.from({ length: 10 }, (_, idx) =>
      makePersistedToolItem(idx + 1),
    );
    const onLoadMore = vi.fn();

    render(
      <CaptainInternalLogPanel
        sessionId="cap-1"
        internalMessages={items}
        liveTraces={[]}
        hasMore={true}
        totalPersistedCount={250}
        onLoadMore={onLoadMore}
      />,
    );

    const loadOlderBtn = screen.getByTestId(
      "captain-internal-log-load-earlier",
    );
    expect(loadOlderBtn).toHaveTextContent("Load older history");
    fireEvent.click(loadOlderBtn);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("filters categories and appends live traces without re-stringifying persisted rows", () => {
    const items: CaptainInternalMessageItem[] = [
      makePersistedToolItem(1),
      {
        id: "thought-1",
        sessionId: "cap-1",
        role: "thought",
        content: "Checking workstream state",
        attachments: "[]",
        visibility: "internal",
        metadataJson: null,
        createdAt: new Date(1_700_000_010_000).toISOString(),
        summary: "Checking workstream state",
        contentTruncated: false,
        contentBytes: 25,
      },
    ];
    const stringifySpy = vi.spyOn(JSON, "stringify");

    const { rerender } = render(
      <CaptainInternalLogPanel
        sessionId="cap-1"
        internalMessages={items}
        liveTraces={[]}
      />,
    );

    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(2);

    const liveTrace: CaptainInternalTraceEvent = {
      sessionId: "cap-1",
      turnId: "turn-1",
      turnKind: "wakeup",
      traceType: "wakeup",
      summary: "Workstream completed",
      payload: { workstreamId: "ws-1" },
      timestamp: new Date(1_700_000_020_000).toISOString(),
    };

    rerender(
      <CaptainInternalLogPanel
        sessionId="cap-1"
        internalMessages={items}
        liveTraces={[liveTrace]}
      />,
    );

    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(3);
    const prettyPrintCalls = stringifySpy.mock.calls.filter(
      (call) => call[1] === null && call[2] === 2,
    );
    expect(prettyPrintCalls).toHaveLength(0);

    // Filter to Thoughts only
    fireEvent.click(screen.getByRole("button", { name: "Thoughts" }));
    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(1);
    expect(screen.getByText("Checking workstream state")).toBeInTheDocument();
  });
});
