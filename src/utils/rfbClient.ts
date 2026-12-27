/**
 * Lightweight, zero-dependency RFB 3.8 WebSocket client for Helix's embedded
 * Screen viewer (compatible with TigerVNC / Xvnc / x11vnc + websockify).
 *
 * Supports:
 * - RFB 3.3 / 3.7 / 3.8 handshake (Security Type 1: None — authenticated by Helix's WS proxy)
 * - 32-bit true-color RGBA pixel format (direct ImageData blitting)
 * - Encodings: Raw (0), CopyRect (1), Hextile (5), DesktopSize (-223)
 * - View-only mode (default) and interactive keyboard + mouse + scroll + touch input
 */

export type RfbConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface RfbDesktopInfo {
  width: number;
  height: number;
  name: string;
}

export interface RfbClientOptions {
  canvas: HTMLCanvasElement;
  url: string;
  protocols?: string[];
  viewOnly?: boolean;
  onStateChange?: (state: RfbConnectionState, detail?: string) => void;
  onDesktopInfo?: (info: RfbDesktopInfo) => void;
  onClipboard?: (text: string) => void;
}

type HandshakeStage =
  | "version"
  | "security-types"
  | "security-result"
  | "server-init"
  | "normal";

const ENC_RAW = 0;
const ENC_COPY_RECT = 1;
const ENC_HEXTILE = 5;
const ENC_DESKTOP_SIZE = -223;

const HEXTILE_RAW = 1 << 0;
const HEXTILE_BG_SPECIFIED = 1 << 1;
const HEXTILE_FG_SPECIFIED = 1 << 2;
const HEXTILE_ANY_SUBRECTS = 1 << 3;
const HEXTILE_SUBRECTS_COLOURED = 1 << 4;

class ByteQueue {
  private buf = new Uint8Array(0);
  private offset = 0;

  get length(): number {
    return this.buf.length - this.offset;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    const remaining = this.length;
    if (remaining === 0) {
      this.buf = new Uint8Array(chunk);
      this.offset = 0;
      return;
    }
    const merged = new Uint8Array(remaining + chunk.length);
    merged.set(this.buf.subarray(this.offset), 0);
    merged.set(chunk, remaining);
    this.buf = merged;
    this.offset = 0;
  }

  peekU8(at = 0): number {
    return this.buf[this.offset + at];
  }

  peekU16(at = 0): number {
    const i = this.offset + at;
    return (this.buf[i] << 8) | this.buf[i + 1];
  }

  peekU32(at = 0): number {
    const i = this.offset + at;
    return (
      ((this.buf[i] << 24) |
        (this.buf[i + 1] << 16) |
        (this.buf[i + 2] << 8) |
        this.buf[i + 3]) >>>
      0
    );
  }

  peekS32(at = 0): number {
    const i = this.offset + at;
    return (
      (this.buf[i] << 24) |
      (this.buf[i + 1] << 16) |
      (this.buf[i + 2] << 8) |
      this.buf[i + 3]
    );
  }

  peekSlice(start: number, len: number): Uint8Array {
    return this.buf.subarray(this.offset + start, this.offset + start + len);
  }

  consume(n: number): Uint8Array {
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    if (this.offset > 65536 && this.offset > this.buf.length / 2) {
      this.buf = this.buf.slice(this.offset);
      this.offset = 0;
    }
    return out;
  }

  clear(): void {
    this.buf = new Uint8Array(0);
    this.offset = 0;
  }
}

const KEYSYM_MAP: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Insert: 0xff63,
  Delete: 0xffff,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift: 0xffe1,
  Control: 0xffe3,
  Meta: 0xffe7,
  Alt: 0xffe9,
  CapsLock: 0xffe5,
};

export function domKeyToX11Keysym(key: string): number | null {
  if (key in KEYSYM_MAP) {
    return KEYSYM_MAP[key];
  }
  if (key.length === 1) {
    const code = key.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      return code;
    }
    if (code >= 0xa0 && code <= 0xff) {
      return code;
    }
    if (code > 0xff) {
      return 0x01000000 | code;
    }
  }
  return null;
}

export class RfbClient {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly url: string;
  private readonly protocols?: string[];
  private readonly onStateChange?: (
    state: RfbConnectionState,
    detail?: string,
  ) => void;
  private readonly onDesktopInfo?: (info: RfbDesktopInfo) => void;
  private readonly onClipboard?: (text: string) => void;

  private ws: WebSocket | null = null;
  private queue = new ByteQueue();
  private stage: HandshakeStage = "version";
  private serverMinorVersion = 8;
  private fbWidth = 0;
  private fbHeight = 0;
  private desktopName = "";
  private viewOnly: boolean;
  private state: RfbConnectionState = "disconnected";
  private disposed = false;

  // FramebufferUpdate streaming state
  private fbuRemainingRects = 0;
  private pendingRect: {
    x: number;
    y: number;
    w: number;
    h: number;
    encoding: number;
  } | null = null;
  private hextileState: {
    tx: number;
    ty: number;
    bg: string;
    fg: string;
  } | null = null;

  constructor(options: RfbClientOptions) {
    this.canvas = options.canvas;
    this.ctx = options.canvas.getContext("2d");
    this.url = options.url;
    this.protocols = options.protocols;
    this.viewOnly = options.viewOnly ?? true;
    this.onStateChange = options.onStateChange;
    this.onDesktopInfo = options.onDesktopInfo;
    this.onClipboard = options.onClipboard;
  }

  getState(): RfbConnectionState {
    return this.state;
  }

  getDesktopSize(): { width: number; height: number } {
    return { width: this.fbWidth, height: this.fbHeight };
  }

  setViewOnly(viewOnly: boolean): void {
    this.viewOnly = viewOnly;
  }

  connect(): void {
    if (this.disposed) return;
    this.cleanupSocket();
    this.queue.clear();
    this.stage = "version";
    this.fbuRemainingRects = 0;
    this.pendingRect = null;
    this.hextileState = null;
    this.setState("connecting");

    let ws: WebSocket;
    try {
      ws =
        this.protocols && this.protocols.length > 0
          ? new WebSocket(this.url, this.protocols)
          : new WebSocket(this.url);
    } catch (err) {
      this.setState(
        "error",
        err instanceof Error ? err.message : "Failed to open WebSocket",
      );
      return;
    }

    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onmessage = (event) => {
      if (this.ws !== ws || this.disposed) return;
      const data = event.data;
      if (
        data instanceof ArrayBuffer ||
        Object.prototype.toString.call(data) === "[object ArrayBuffer]"
      ) {
        this.queue.push(new Uint8Array(data as ArrayBuffer));
        this.processQueue();
      } else if (ArrayBuffer.isView(data)) {
        this.queue.push(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        );
        this.processQueue();
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        void data.arrayBuffer().then((buf) => {
          if (this.ws !== ws || this.disposed) return;
          this.queue.push(new Uint8Array(buf));
          this.processQueue();
        });
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws || this.disposed) return;
      this.setState("error", "WebSocket connection error");
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.disposed) return;
      if (this.state !== "error") {
        const reason =
          ev.reason ||
          (ev.code && ev.code !== 1000
            ? `Closed (code ${ev.code})`
            : undefined);
        this.setState("disconnected", reason);
      }
    };
  }

  disconnect(): void {
    this.disposed = true;
    this.cleanupSocket();
    this.queue.clear();
    if (this.state !== "disconnected") {
      this.setState("disconnected");
    }
  }

  requestFramebufferUpdate(incremental: boolean): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.fbWidth <= 0 || this.fbHeight <= 0) return;
    const msg = new Uint8Array(10);
    msg[0] = 3; // FramebufferUpdateRequest
    msg[1] = incremental ? 1 : 0;
    msg[2] = 0;
    msg[3] = 0;
    msg[4] = 0;
    msg[5] = 0;
    msg[6] = (this.fbWidth >> 8) & 0xff;
    msg[7] = this.fbWidth & 0xff;
    msg[8] = (this.fbHeight >> 8) & 0xff;
    msg[9] = this.fbHeight & 0xff;
    this.ws.send(msg);
  }

  sendPointerEvent(x: number, y: number, buttonMask: number): void {
    if (this.viewOnly || this.state !== "connected") return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const cx = Math.max(0, Math.min(this.fbWidth - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this.fbHeight - 1, Math.round(y)));
    const msg = new Uint8Array(6);
    msg[0] = 5; // PointerEvent
    msg[1] = buttonMask & 0xff;
    msg[2] = (cx >> 8) & 0xff;
    msg[3] = cx & 0xff;
    msg[4] = (cy >> 8) & 0xff;
    msg[5] = cy & 0xff;
    this.ws.send(msg);
  }

  sendKeyEvent(keysym: number, down: boolean): void {
    if (this.viewOnly || this.state !== "connected") return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const msg = new Uint8Array(8);
    msg[0] = 4; // KeyEvent
    msg[1] = down ? 1 : 0;
    msg[2] = 0;
    msg[3] = 0;
    msg[4] = (keysym >>> 24) & 0xff;
    msg[5] = (keysym >>> 16) & 0xff;
    msg[6] = (keysym >>> 8) & 0xff;
    msg[7] = keysym & 0xff;
    this.ws.send(msg);
  }

  private setState(next: RfbConnectionState, detail?: string): void {
    this.state = next;
    this.onStateChange?.(next, detail);
  }

  private fail(reason: string): void {
    this.setState("error", reason);
    this.cleanupSocket();
  }

  private cleanupSocket(): void {
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (
          this.ws.readyState === WebSocket.OPEN ||
          this.ws.readyState === WebSocket.CONNECTING
        ) {
          this.ws.close(1000);
        }
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private sendBytes(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes as BufferSource);
    }
  }

  private processQueue(): void {
    while (this.ws && !this.disposed) {
      if (this.stage === "version") {
        if (this.queue.length < 12) return;
        const raw = this.queue.consume(12);
        const text = new TextDecoder().decode(raw);
        if (!text.startsWith("RFB ")) {
          this.fail("Invalid RFB server banner");
          return;
        }
        const minor = parseInt(text.slice(8, 11), 10);
        this.serverMinorVersion = Number.isFinite(minor) ? minor : 8;
        const reply =
          this.serverMinorVersion >= 8
            ? "RFB 003.008\n"
            : this.serverMinorVersion >= 7
              ? "RFB 003.007\n"
              : "RFB 003.003\n";
        this.stage = "security-types";
        this.sendBytes(new TextEncoder().encode(reply));
        continue;
      }

      if (this.stage === "security-types") {
        if (this.serverMinorVersion < 7) {
          if (this.queue.length < 4) return;
          const secType = this.queue.peekU32(0);
          if (secType === 0) {
            if (this.queue.length < 8) return;
            const reasonLen = this.queue.peekU32(4);
            if (this.queue.length < 8 + reasonLen) return;
            this.queue.consume(8);
            const reason = new TextDecoder().decode(
              this.queue.consume(reasonLen),
            );
            this.fail(reason || "RFB security handshake rejected");
            return;
          }
          this.queue.consume(4);
          if (secType !== 1) {
            this.fail(`Unsupported VNC security type (${secType})`);
            return;
          }
          this.stage = "server-init";
          this.sendClientInit();
          continue;
        }

        if (this.queue.length < 1) return;
        const count = this.queue.peekU8(0);
        if (count === 0) {
          if (this.queue.length < 5) return;
          const reasonLen = this.queue.peekU32(1);
          if (this.queue.length < 5 + reasonLen) return;
          this.queue.consume(5);
          const reason = new TextDecoder().decode(
            this.queue.consume(reasonLen),
          );
          this.fail(reason || "RFB server rejected connection");
          return;
        }
        if (this.queue.length < 1 + count) return;
        this.queue.consume(1);
        const types = this.queue.consume(count);
        let supportsNone = false;
        for (let i = 0; i < types.length; i++) {
          if (types[i] === 1) {
            supportsNone = true;
            break;
          }
        }
        if (!supportsNone) {
          this.fail("VNC server requires password auth not supported by proxy");
          return;
        }
        if (this.serverMinorVersion >= 8) {
          this.stage = "security-result";
          this.sendBytes(new Uint8Array([1])); // Security Type 1: None
        } else {
          this.stage = "server-init";
          this.sendBytes(new Uint8Array([1])); // Security Type 1: None
          this.sendClientInit();
        }
        continue;
      }

      if (this.stage === "security-result") {
        if (this.queue.length < 4) return;
        const status = this.queue.peekU32(0);
        if (status !== 0) {
          if (this.queue.length >= 8) {
            const reasonLen = this.queue.peekU32(4);
            if (this.queue.length < 8 + reasonLen) return;
            this.queue.consume(8);
            const reason = new TextDecoder().decode(
              this.queue.consume(reasonLen),
            );
            this.fail(reason || "RFB security handshake failed");
            return;
          }
          this.queue.consume(4);
          this.fail("RFB security handshake failed");
          return;
        }
        this.queue.consume(4);
        this.stage = "server-init";
        this.sendClientInit();
        continue;
      }

      if (this.stage === "server-init") {
        if (this.queue.length < 24) return;
        const nameLen = this.queue.peekU32(20);
        if (this.queue.length < 24 + nameLen) return;
        const width = this.queue.peekU16(0);
        const height = this.queue.peekU16(2);
        this.queue.consume(24);
        const nameBytes = this.queue.consume(nameLen);
        this.desktopName = new TextDecoder().decode(nameBytes);
        this.applyDesktopSize(width, height);
        this.stage = "normal";
        this.setState("connected");
        this.sendPixelFormatAndEncodings();
        this.requestFramebufferUpdate(false);
        continue;
      }

      // Normal protocol message loop
      if (this.fbuRemainingRects > 0 || this.pendingRect) {
        if (!this.processFramebufferRect()) {
          return;
        }
        continue;
      }

      if (this.queue.length < 1) return;
      const msgType = this.queue.peekU8(0);
      if (msgType === 0) {
        // FramebufferUpdate
        if (this.queue.length < 4) return;
        const numRects = this.queue.peekU16(2);
        this.queue.consume(4);
        this.fbuRemainingRects = numRects;
        if (numRects === 0) {
          this.requestFramebufferUpdate(true);
        }
        continue;
      }
      if (msgType === 1) {
        // SetColourMapEntries
        if (this.queue.length < 6) return;
        const numColors = this.queue.peekU16(4);
        const total = 6 + numColors * 6;
        if (this.queue.length < total) return;
        this.queue.consume(total);
        continue;
      }
      if (msgType === 2) {
        // Bell
        this.queue.consume(1);
        continue;
      }
      if (msgType === 3) {
        // ServerCutText
        if (this.queue.length < 8) return;
        const len = this.queue.peekU32(4);
        if (this.queue.length < 8 + len) return;
        this.queue.consume(8);
        const text = new TextDecoder("latin1").decode(this.queue.consume(len));
        this.onClipboard?.(text);
        continue;
      }

      this.fail(`Unknown RFB server message type ${msgType}`);
      return;
    }
  }

  private applyDesktopSize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.fbWidth = width;
    this.fbHeight = height;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.onDesktopInfo?.({
      width,
      height,
      name: this.desktopName,
    });
  }

  private sendClientInit(): void {
    this.sendBytes(new Uint8Array([1])); // shared-flag = 1
  }

  private sendPixelFormatAndEncodings(): void {
    // SetPixelFormat: 32bpp, depth 24, little-endian, true-color, R@0, G@8, B@16 (RGBA)
    const pf = new Uint8Array(20);
    pf[0] = 0; // SetPixelFormat
    pf[4] = 32; // bits-per-pixel
    pf[5] = 24; // depth
    pf[6] = 0; // big-endian-flag = false
    pf[7] = 1; // true-colour-flag = true
    pf[8] = 0;
    pf[9] = 255; // red-max
    pf[10] = 0;
    pf[11] = 255; // green-max
    pf[12] = 0;
    pf[13] = 255; // blue-max
    pf[14] = 0; // red-shift
    pf[15] = 8; // green-shift
    pf[16] = 16; // blue-shift
    this.sendBytes(pf);

    // SetEncodings: CopyRect, Hextile, Raw, DesktopSize
    const encodings = [ENC_COPY_RECT, ENC_HEXTILE, ENC_RAW, ENC_DESKTOP_SIZE];
    const enc = new Uint8Array(4 + encodings.length * 4);
    const view = new DataView(enc.buffer);
    enc[0] = 2; // SetEncodings
    view.setUint16(2, encodings.length, false);
    encodings.forEach((code, idx) => {
      view.setInt32(4 + idx * 4, code, false);
    });
    this.sendBytes(enc);
  }

  private processFramebufferRect(): boolean {
    if (!this.pendingRect) {
      if (this.queue.length < 12) return false;
      const x = this.queue.peekU16(0);
      const y = this.queue.peekU16(2);
      const w = this.queue.peekU16(4);
      const h = this.queue.peekU16(6);
      const encoding = this.queue.peekS32(8);
      this.queue.consume(12);
      this.pendingRect = { x, y, w, h, encoding };
      this.hextileState = null;
    }

    const rect = this.pendingRect;
    if (rect.encoding === ENC_DESKTOP_SIZE) {
      this.applyDesktopSize(rect.w, rect.h);
      this.finishRect();
      return true;
    }

    if (rect.encoding === ENC_RAW) {
      const needed = rect.w * rect.h * 4;
      if (this.queue.length < needed) return false;
      const pixels = this.queue.consume(needed);
      if (this.ctx && rect.w > 0 && rect.h > 0) {
        const img = this.ctx.createImageData(rect.w, rect.h);
        const dst = img.data;
        dst.set(pixels);
        for (let i = 3; i < dst.length; i += 4) {
          dst[i] = 255;
        }
        this.ctx.putImageData(img, rect.x, rect.y);
      }
      this.finishRect();
      return true;
    }

    if (rect.encoding === ENC_COPY_RECT) {
      if (this.queue.length < 4) return false;
      const srcX = this.queue.peekU16(0);
      const srcY = this.queue.peekU16(2);
      this.queue.consume(4);
      if (this.ctx && rect.w > 0 && rect.h > 0) {
        this.ctx.drawImage(
          this.canvas,
          srcX,
          srcY,
          rect.w,
          rect.h,
          rect.x,
          rect.y,
          rect.w,
          rect.h,
        );
      }
      this.finishRect();
      return true;
    }

    if (rect.encoding === ENC_HEXTILE) {
      return this.processHextileRect(rect);
    }

    this.fail(`Unsupported RFB encoding ${rect.encoding}`);
    return false;
  }

  private processHextileRect(rect: {
    x: number;
    y: number;
    w: number;
    h: number;
  }): boolean {
    if (!this.hextileState) {
      this.hextileState = {
        tx: 0,
        ty: 0,
        bg: "rgb(0,0,0)",
        fg: "rgb(255,255,255)",
      };
    }

    const st = this.hextileState;
    while (st.ty < rect.h) {
      const th = Math.min(16, rect.h - st.ty);
      while (st.tx < rect.w) {
        const tw = Math.min(16, rect.w - st.tx);
        if (this.queue.length < 1) return false;
        const subenc = this.queue.peekU8(0);
        let pos = 1;

        if (subenc & HEXTILE_RAW) {
          const needed = pos + tw * th * 4;
          if (this.queue.length < needed) return false;
          this.queue.consume(1);
          const pixels = this.queue.consume(tw * th * 4);
          if (this.ctx) {
            const img = this.ctx.createImageData(tw, th);
            img.data.set(pixels);
            for (let i = 3; i < img.data.length; i += 4) {
              img.data[i] = 255;
            }
            this.ctx.putImageData(img, rect.x + st.tx, rect.y + st.ty);
          }
          st.tx += 16;
          continue;
        }

        let nextBg = st.bg;
        let nextFg = st.fg;

        if (subenc & HEXTILE_BG_SPECIFIED) {
          if (this.queue.length < pos + 4) return false;
          const p = this.queue.peekSlice(pos, 4);
          nextBg = `rgb(${p[0]},${p[1]},${p[2]})`;
          pos += 4;
        }

        if (subenc & HEXTILE_FG_SPECIFIED) {
          if (this.queue.length < pos + 4) return false;
          const p = this.queue.peekSlice(pos, 4);
          nextFg = `rgb(${p[0]},${p[1]},${p[2]})`;
          pos += 4;
        }

        let numSubrects = 0;
        const coloured = Boolean(subenc & HEXTILE_SUBRECTS_COLOURED);
        if (subenc & HEXTILE_ANY_SUBRECTS) {
          if (this.queue.length < pos + 1) return false;
          numSubrects = this.queue.peekU8(pos);
          pos += 1;
          const perSubrect = coloured ? 6 : 2;
          if (this.queue.length < pos + numSubrects * perSubrect) return false;
        }

        // Complete tile is buffered — commit state & paint
        st.bg = nextBg;
        st.fg = nextFg;
        const tileBytes = this.queue.consume(
          pos + numSubrects * (coloured ? 6 : 2),
        );

        if (this.ctx) {
          this.ctx.fillStyle = st.bg;
          this.ctx.fillRect(rect.x + st.tx, rect.y + st.ty, tw, th);

          let offset = pos;
          for (let i = 0; i < numSubrects; i++) {
            if (coloured) {
              this.ctx.fillStyle = `rgb(${tileBytes[offset]},${tileBytes[offset + 1]},${tileBytes[offset + 2]})`;
              offset += 4;
            } else {
              this.ctx.fillStyle = st.fg;
            }
            const xy = tileBytes[offset++];
            const wh = tileBytes[offset++];
            const sx = (xy >> 4) & 0x0f;
            const sy = xy & 0x0f;
            const sw = ((wh >> 4) & 0x0f) + 1;
            const sh = (wh & 0x0f) + 1;
            this.ctx.fillRect(
              rect.x + st.tx + sx,
              rect.y + st.ty + sy,
              sw,
              sh,
            );
          }
        }

        st.tx += 16;
      }
      st.tx = 0;
      st.ty += 16;
    }

    this.hextileState = null;
    this.finishRect();
    return true;
  }

  private finishRect(): void {
    this.pendingRect = null;
    this.fbuRemainingRects = Math.max(0, this.fbuRemainingRects - 1);
    if (this.fbuRemainingRects === 0) {
      this.requestFramebufferUpdate(true);
    }
  }
}
