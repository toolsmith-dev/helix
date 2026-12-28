import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PendingMessagesBar from "./PendingMessagesBar";
import type { PendingMessage } from "../utils/pendingMessages";

const makePending = (overrides: Partial<PendingMessage> = {}): PendingMessage => ({
  id: "p1",
  text: "Follow up question",
  attachments: [],
  quotedSnippets: [],
  browserComments: [],
  createdAt: 1700000000000,
  ...overrides,
});

describe("PendingMessagesBar", () => {
  it("renders nothing when there are no pending messages", () => {
    const { container } = render(
      <PendingMessagesBar
        messages={[]}
        onSendNow={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders queued messages with attachment, quote, and browser comment indicators", () => {
    const messages: PendingMessage[] = [
      makePending({
        id: "p1",
        text: "First queued message",
        attachments: [
          {
            kind: "image",
            name: "screen.png",
            mimeType: "image/png",
            data: "abc",
          },
        ],
        quotedSnippets: ["quoted line"],
        browserComments: [
          {
            id: "c1",
            tag: "button",
            selector: "#save",
            text: "Save",
            url: "http://localhost:3000",
            title: "App",
            comment: "Make it larger",
          },
        ],
      }),
      makePending({
        id: "p2",
        text: "Second queued message",
      }),
    ];

    render(
      <PendingMessagesBar
        messages={messages}
        onSendNow={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(screen.getByText("2 pending messages")).toBeInTheDocument();
    expect(screen.getByText("First queued message")).toBeInTheDocument();
    expect(screen.getByText("Second queued message")).toBeInTheDocument();
    expect(screen.getByTitle("1 attachment")).toBeInTheDocument();
    expect(screen.getByTitle("1 quote")).toBeInTheDocument();
    expect(screen.getByTitle("1 comment")).toBeInTheDocument();
  });

  it("invokes onSendNow and onRemove with the item id", async () => {
    const user = userEvent.setup();
    const onSendNow = vi.fn();
    const onRemove = vi.fn();
    const messages = [
      makePending({ id: "p1", text: "Msg 1" }),
      makePending({ id: "p2", text: "Msg 2" }),
    ];

    render(
      <PendingMessagesBar
        messages={messages}
        onSendNow={onSendNow}
        onRemove={onRemove}
      />,
    );

    const sendNowButtons = screen.getAllByRole("button", { name: /send now/i });
    await user.click(sendNowButtons[1]);
    expect(onSendNow).toHaveBeenCalledWith("p2");

    const removeButtons = screen.getAllByRole("button", {
      name: /remove pending message/i,
    });
    await user.click(removeButtons[0]);
    expect(onRemove).toHaveBeenCalledWith("p1");
  });

  it("shows paused badge and promoting state when priorityId matches", () => {
    render(
      <PendingMessagesBar
        messages={[makePending({ id: "p1", text: "Priority msg" })]}
        paused
        priorityId="p1"
        onSendNow={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(screen.getByText("Paused")).toBeInTheDocument();
    const sendingBtn = screen.getByRole("button", { name: /sending/i });
    expect(sendingBtn).toBeDisabled();
  });

  it("clarifies non-interrupting queue hint and interrupt tooltip on Send now when busy", () => {
    render(
      <PendingMessagesBar
        messages={[makePending({ id: "p1", text: "Queued follow-up" })]}
        isBusy
        onSendNow={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(
      screen.getByText("Queued — will send next when current turn finishes"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("pending-send-now-btn")).toHaveAttribute(
      "title",
      "Interrupt current turn and send now",
    );
  });
});
