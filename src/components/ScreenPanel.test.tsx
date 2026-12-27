import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ScreenPanel from "./ScreenPanel";
import type { ScreenStatus, ScreenWsConnectionInfo } from "../types";

const mockScreenGetStatus = vi.fn<(sessionId: string) => Promise<ScreenStatus>>();
const mockScreenStart = vi.fn<
  (sessionId: string, resolution?: string) => Promise<ScreenStatus>
>();
const mockScreenStop = vi.fn<(sessionId: string) => Promise<ScreenStatus>>();
const mockScreenGetWsUrl = vi.fn<
  (sessionId: string, status?: ScreenStatus) => Promise<ScreenWsConnectionInfo>
>();

vi.mock("../api", () => ({
  screenGetStatus: (...args: [string]) => mockScreenGetStatus(...args),
  screenStart: (...args: [string, string?]) => mockScreenStart(...args),
  screenStop: (...args: [string]) => mockScreenStop(...args),
  screenGetWsUrl: (...args: [string, ScreenStatus?]) =>
    mockScreenGetWsUrl(...args),
}));

class MockRfbWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockRfbWebSocket[] = [];

  url: string;
  protocols?: string | string[];
  binaryType = "blob";
  readyState = MockRfbWebSocket.OPEN;
  sent: Uint8Array[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  private stage: "version" | "security" | "client-init" | "normal" = "version";

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockRfbWebSocket.instances.push(this);

    queueMicrotask(() => {
      this.emitBytes(new TextEncoder().encode("RFB 003.008\n"));
    });
  }

  emitBytes(bytes: Uint8Array) {
    if (this.readyState !== MockRfbWebSocket.OPEN) return;
    const copy = bytes.slice().buffer;
    this.onmessage?.({ data: copy } as MessageEvent);
  }

  send(data: ArrayBufferView | ArrayBuffer | string) {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sent.push(bytes.slice());

    if (this.stage === "version") {
      this.stage = "security";
      this.emitBytes(new Uint8Array([1, 1])); // 1 security type: None
    } else if (this.stage === "security") {
      this.stage = "client-init";
      this.emitBytes(new Uint8Array([0, 0, 0, 0])); // SecurityResult OK
    } else if (this.stage === "client-init") {
      this.stage = "normal";
      const name = new TextEncoder().encode("Helix :11");
      const init = new Uint8Array(24 + name.length);
      const view = new DataView(init.buffer);
      view.setUint16(0, 1280, false);
      view.setUint16(2, 720, false);
      init[4] = 32;
      init[5] = 24;
      init[7] = 1;
      view.setUint32(20, name.length, false);
      init.set(name, 24);
      this.emitBytes(init);
    }
  }

  close() {
    this.readyState = MockRfbWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: "" } as CloseEvent);
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalGetContext = HTMLCanvasElement.prototype.getContext;

describe("ScreenPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    MockRfbWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: typeof MockRfbWebSocket }).WebSocket =
      MockRfbWebSocket;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it("connects in view-only mode by default and toggles to interactive control", async () => {
    const activeStatus: ScreenStatus = {
      available: true,
      active: true,
      display: ":11",
      resolution: "1280x720",
      backend: "xvnc",
      wsPath: "/api/sessions/sess-1/screen/ws",
      remote: true,
      workerName: "Linux Worker (Proxmox)",
    };

    mockScreenGetStatus.mockResolvedValue(activeStatus);
    mockScreenGetWsUrl.mockResolvedValue({
      wsUrl: "wss://worker.example.com/api/sessions/sess-1/screen/ws?ticket=abc",
      protocols: ["binary"],
      status: activeStatus,
    });

    render(<ScreenPanel sessionId="sess-1" isVisible />);

    await waitFor(() => {
      expect(screen.getByTestId("screen-connection-badge")).toHaveTextContent(
        "Connected",
      );
    });

    // Shows display, resolution, and remote worker badge
    expect(screen.getByText(":11")).toBeInTheDocument();
    expect(screen.getByText("1280×720")).toBeInTheDocument();
    expect(screen.getByText("Linux Worker (Proxmox)")).toBeInTheDocument();

    const ws = MockRfbWebSocket.instances[0];
    expect(ws.url).toBe(
      "wss://worker.example.com/api/sessions/sess-1/screen/ws?ticket=abc",
    );
    expect(ws.protocols).toEqual(["binary"]);

    const controlToggle = screen.getByTestId("screen-control-toggle");
    expect(controlToggle).toHaveTextContent("Take Control");
    expect(controlToggle).toHaveAttribute("aria-pressed", "false");

    const canvas = screen.getByTestId("screen-rfb-canvas") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      right: 640,
      bottom: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const sentBefore = ws.sent.length;
    // In view-only mode, clicks and keys are ignored
    fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, buttons: 1 });
    fireEvent.keyDown(canvas, { key: "a" });
    expect(ws.sent.length).toBe(sentBefore);

    // Click Take Control
    fireEvent.click(controlToggle);
    expect(controlToggle).toHaveTextContent("View Only");
    expect(controlToggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("screen-interactive-banner")).toBeInTheDocument();

    // Now pointer and keyboard events transmit RFB PointerEvent (5) and KeyEvent (4)
    fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, buttons: 1 });
    fireEvent.keyDown(canvas, { key: "Enter" });

    const sentAfter = ws.sent.slice(sentBefore);
    expect(sentAfter.some((pkt) => pkt[0] === 5 && pkt[1] === 1)).toBe(true);
    expect(
      sentAfter.some(
        (pkt) => pkt[0] === 4 && pkt[1] === 1 && pkt[6] === 0xff && pkt[7] === 0x0d,
      ),
    ).toBe(true);
  });

  it("supports Start Screen and Stop Screen lifecycle", async () => {
    const stoppedStatus: ScreenStatus = {
      available: true,
      active: false,
      remote: false,
    };
    const startedStatus: ScreenStatus = {
      available: true,
      active: true,
      display: ":12",
      resolution: "1280x720",
      backend: "xvnc",
      wsPath: "/api/sessions/sess-2/screen/ws",
    };

    mockScreenGetStatus.mockResolvedValue(stoppedStatus);
    mockScreenStart.mockResolvedValue(startedStatus);
    mockScreenStop.mockResolvedValue(stoppedStatus);
    mockScreenGetWsUrl.mockResolvedValue({
      wsUrl: "ws://127.0.0.1:7878/api/sessions/sess-2/screen/ws?ticket=t2",
      protocols: ["binary"],
      status: startedStatus,
    });

    const onStatusChange = vi.fn();
    render(
      <ScreenPanel
        sessionId="sess-2"
        isVisible
        onStatusChange={onStatusChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("screen-stopped-state")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("screen-empty-start-btn"));

    await waitFor(() => {
      expect(mockScreenStart).toHaveBeenCalledWith("sess-2");
    });

    await waitFor(() => {
      expect(screen.getByTestId("screen-connection-badge")).toHaveTextContent(
        "Connected",
      );
    });

    fireEvent.click(screen.getByTestId("screen-stop-btn"));

    await waitFor(() => {
      expect(mockScreenStop).toHaveBeenCalledWith("sess-2");
      expect(screen.getByTestId("screen-stopped-state")).toBeInTheDocument();
    });
    expect(onStatusChange).toHaveBeenLastCalledWith(stoppedStatus);
  });

  it("renders unavailable state with setup reason when host lacks helix-space", async () => {
    mockScreenGetStatus.mockResolvedValue({
      available: false,
      active: false,
      reason:
        "helix-space is not installed on this host. Run helix-worker-setup.sh on a Linux worker.",
    });

    render(<ScreenPanel sessionId="sess-win" isVisible />);

    await waitFor(() => {
      expect(screen.getByTestId("screen-unavailable-state")).toBeInTheDocument();
    });
    expect(
      screen.getByText(/helix-space is not installed on this host/i),
    ).toBeInTheDocument();
  });

  it("toggles Fit to window, Fullscreen fallback, and mobile touch input", async () => {
    const activeStatus: ScreenStatus = {
      available: true,
      active: true,
      display: ":11",
      resolution: "1280x720",
      wsPath: "/api/sessions/sess-mobile/screen/ws",
    };
    mockScreenGetStatus.mockResolvedValue(activeStatus);
    mockScreenGetWsUrl.mockResolvedValue({
      wsUrl: "wss://helix.example.com/api/sessions/sess-mobile/screen/ws?ticket=m1",
      protocols: ["binary"],
      status: activeStatus,
    });

    render(<ScreenPanel sessionId="sess-mobile" isVisible />);

    await waitFor(() => {
      expect(screen.getByTestId("screen-connection-badge")).toHaveTextContent(
        "Connected",
      );
    });

    const fitToggle = screen.getByTestId("screen-fit-toggle");
    const canvas = screen.getByTestId("screen-rfb-canvas") as HTMLCanvasElement;
    expect(fitToggle).toHaveAttribute("aria-pressed", "true");
    expect(canvas.className).toContain("max-w-full");

    fireEvent.click(fitToggle);
    expect(fitToggle).toHaveAttribute("aria-pressed", "false");
    expect(canvas.className).toContain("max-w-none");

    // Fullscreen fallback overlay (important for Mobile Safari PWA)
    const panel = screen.getByTestId("screen-panel");
    const fsBtn = screen.getByTestId("screen-fullscreen-toggle");
    fireEvent.click(fsBtn);
    expect(panel.className).toContain("fixed inset-0 z-50");
    fireEvent.click(fsBtn);
    expect(panel.className).not.toContain("fixed inset-0 z-50");

    // Touch tap -> RFB left click when interactive
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 320,
      height: 180,
      right: 320,
      bottom: 180,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.click(screen.getByTestId("screen-control-toggle"));
    const ws = MockRfbWebSocket.instances[0];
    const beforeTouch = ws.sent.length;
    fireEvent.touchStart(canvas, {
      touches: [{ clientX: 160, clientY: 90 }],
    });
    fireEvent.touchEnd(canvas, {
      changedTouches: [{ clientX: 160, clientY: 90 }],
    });
    const touchPackets = ws.sent.slice(beforeTouch);
    expect(touchPackets.some((pkt) => pkt[0] === 5 && pkt[1] === 1)).toBe(true);
    expect(touchPackets.some((pkt) => pkt[0] === 5 && pkt[1] === 0)).toBe(true);
  });
});
