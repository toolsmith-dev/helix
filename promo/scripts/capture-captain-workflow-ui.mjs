#!/usr/bin/env node
/**
 * Automated Helix Captain Workflow UI Capture Script (Chrome CDP + QA Mock Server)
 *
 * 1. Builds `dist/` via `pnpm run build` if missing or stale.
 * 2. Boots `scripts/qa-mock-server.mjs --scenario captain-workflow --port 0` (ephemeral port).
 * 3. Drives headless Chrome/Edge via CDP at 2x Retina for:
 *      - Landscape: 1440x900 (@2x -> 2880x1800)
 *      - Vertical:   430x840 (@2x ->  860x1680)
 * 4. Captures all 6-act UI states, 16 live typing frames, and the Jump highlight ring
 *    within ~250ms of clicking Jump into `promo/public/media/captain-workflow/`.
 * 5. Emits `promo/public/media/captain-workflow/manifest.json` with exact normalized
 *    bounding boxes for every clickable target.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMO_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PROMO_DIR, "..");
const OUT_DIR = path.join(PROMO_DIR, "public", "media", "captain-workflow");
const QA_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts", "qa-mock-server.mjs");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.html");

const PROMPT_TEXT =
  "Run 5 workstreams: OAuth PKCE via Agent Teamwork + Stripe idempotency, Rate-limit, OTel & PR #412";
const TYPING_FRAME_COUNT = 16;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getLatestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = stat.mtimeMs;
  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") {
          continue;
        }
        stack.push(full);
      } else {
        const s = fs.statSync(full);
        if (s.mtimeMs > latest) latest = s.mtimeMs;
      }
    }
  }
  return latest;
}

function ensureDistBuilt(forceBuild = false) {
  const distMtime = fs.existsSync(DIST_INDEX) ? fs.statSync(DIST_INDEX).mtimeMs : 0;
  const srcLatest = Math.max(
    getLatestMtimeMs(path.join(REPO_ROOT, "src")),
    getLatestMtimeMs(path.join(REPO_ROOT, "index.html")),
    getLatestMtimeMs(path.join(REPO_ROOT, "package.json")),
    getLatestMtimeMs(path.join(REPO_ROOT, "vite.config.ts")),
  );

  if (!forceBuild && distMtime > 0 && distMtime >= srcLatest) {
    console.log("[capture-captain-workflow] dist/ is up to date — skipping build.");
    return;
  }

  console.log("[capture-captain-workflow] dist/ missing or stale — running `pnpm run build`...");
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const res = spawnSync(pnpmCmd, ["run", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    throw new Error(`pnpm run build failed with exit code ${res.status}`);
  }
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(`Expected built frontend at ${DIST_INDEX} after pnpm run build.`);
  }
}

function findChromeBinary() {
  const candidates = [
    process.env.HELIX_BROWSER_PATH,
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : null,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ].filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }

  const remotionDir = path.join(PROMO_DIR, "node_modules", ".remotion");
  if (fs.existsSync(remotionDir)) {
    const stack = [remotionDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/chrome-headless-shell(\.exe)?$/i.test(entry.name)) return full;
      }
    }
  }

  throw new Error(
    "Could not find Chrome, Edge, or Remotion chrome-headless-shell for UI capture.",
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startQaServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [QA_SERVER_SCRIPT, "--scenario", "captain-workflow", "--port", "0"],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`QA mock server timed out starting.\n${stderrBuf}`));
      }
    }, 15000);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
      const match = /QA_SERVER_READY\s+(http:\/\/[^\s]+)/.exec(stdoutBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, url: match[1] });
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`QA mock server exited early (${code}): ${stderrBuf || stdoutBuf}`));
      }
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`,
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchChromeCdp(chromeBin, debugPort) {
  const userDataDir = path.join(
    os.tmpdir(),
    `helix-cw-cdp-${process.pid}-${Date.now()}`,
  );
  fs.mkdirSync(userDataDir, { recursive: true });

  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--force-color-profile=srgb",
    `--remote-debugging-port=${debugPort}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
  const proc = spawn(chromeBin, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let wsUrl = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const pages = await res.json();
      const target = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
      if (target) {
        wsUrl = target.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // still booting
    }
    await sleep(150);
  }
  if (!wsUrl) {
    proc.kill();
    throw new Error("Timed out waiting for Chrome CDP endpoint.");
  }

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return { proc, cdp, userDataDir };
}

async function setViewport(cdp, width, height, deviceScaleFactor = 2) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor,
    mobile: width < 640,
  });
}

async function capturePng(cdp, filename) {
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
  });
  const outPath = path.join(OUT_DIR, filename);
  fs.writeFileSync(outPath, Buffer.from(data, "base64"));
  return outPath;
}

async function measureSelectorRect(cdp, selector, viewportW, viewportH) {
  return await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Number((r.left / ${viewportW}).toFixed(4)),
      y: Number((r.top / ${viewportH}).toFixed(4)),
      w: Number((r.width / ${viewportW}).toFixed(4)),
      h: Number((r.height / ${viewportH}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${viewportW}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${viewportH}).toFixed(4)),
    };
  })()`);
}

async function clickSelector(cdp, selector) {
  return await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
}

async function clickButtonByText(cdp, exactOrSub, { partial = false } = {}) {
  return await cdp.eval(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const needle = ${JSON.stringify(exactOrSub.toLowerCase())};
    const target = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const text = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      const title = (b.getAttribute('title') || '').trim().toLowerCase();
      const hay = [text, aria, title].filter(Boolean);
      return ${JSON.stringify(partial)}
        ? hay.some((s) => s.includes(needle))
        : hay.some((s) => s === needle);
    });
    if (!target) return null;
    target.click();
    return (target.textContent || target.getAttribute('aria-label') || 'clicked').trim();
  })()`);
}

async function measureButtonByText(cdp, exactOrSub, viewportW, viewportH, { partial = false } = {}) {
  return await cdp.eval(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const needle = ${JSON.stringify(exactOrSub.toLowerCase())};
    const target = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const text = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      const title = (b.getAttribute('title') || '').trim().toLowerCase();
      const hay = [text, aria, title].filter(Boolean);
      return ${JSON.stringify(partial)}
        ? hay.some((s) => s.includes(needle))
        : hay.some((s) => s === needle);
    });
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return {
      x: Number((r.left / ${viewportW}).toFixed(4)),
      y: Number((r.top / ${viewportH}).toFixed(4)),
      w: Number((r.width / ${viewportW}).toFixed(4)),
      h: Number((r.height / ${viewportH}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${viewportW}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${viewportH}).toFixed(4)),
    };
  })()`);
}

async function measureToggleRects(cdp, viewportW, viewportH) {
  const desktopSimple = await measureSelectorRect(cdp, '[data-testid="ui-mode-simple"]', viewportW, viewportH);
  const desktopAdvanced = await measureSelectorRect(cdp, '[data-testid="ui-mode-advanced"]', viewportW, viewportH);
  if (desktopSimple || desktopAdvanced) {
    return { simple: desktopSimple, advanced: desktopAdvanced };
  }
  const mobileToggle = await measureSelectorRect(cdp, '[data-testid="ui-mode-toggle-mobile"]', viewportW, viewportH);
  return { simple: mobileToggle, advanced: mobileToggle };
}

async function setUiMode(cdp, targetMode) {
  const selector = targetMode === "simple" ? '[data-testid="ui-mode-simple"]' : '[data-testid="ui-mode-advanced"]';
  const clickedDesktop = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    el.click();
    return true;
  })()`);
  if (clickedDesktop) return true;

  return await cdp.eval(`(() => {
    const btn = document.querySelector('[data-testid="ui-mode-toggle-mobile"]');
    if (!btn) return false;
    const isCurrentlySimple = btn.getAttribute('aria-pressed') === 'true';
    const wantSimple = ${JSON.stringify(targetMode === "simple")};
    if (isCurrentlySimple !== wantSimple) {
      btn.click();
    }
    return true;
  })()`);
}

async function waitForAppReady(cdp) {
  for (let i = 0; i < 40; i++) {
    const ready = await cdp.eval(`(() => {
      return !!(
        document.querySelector('[data-testid="ui-mode-simple"]') ||
        document.querySelector('[data-testid="ui-mode-toggle-mobile"]')
      );
    })()`);
    if (ready) return;
    await sleep(250);
  }
  throw new Error("Timed out waiting for Helix UI to render.");
}

async function hideInstallButton(cdp) {
  await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    for (const b of btns) {
      if ((b.textContent || '').trim().toLowerCase() === 'install') {
        b.style.display = 'none';
      }
    }
  })()`);
}

async function findAndMeasureWorkstreamsBtn(cdp, viewportW, viewportH) {
  return await cdp.eval(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const wsBtn = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim();
      const title = (b.getAttribute('title') || '').toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return (
        title.includes('workstream') ||
        aria.includes('workstream') ||
        /^workstreams/i.test(t) ||
        t === '5'
      );
    });
    if (!wsBtn) return null;
    const r = wsBtn.getBoundingClientRect();
    return {
      x: Number((r.left / ${viewportW}).toFixed(4)),
      y: Number((r.top / ${viewportH}).toFixed(4)),
      w: Number((r.width / ${viewportW}).toFixed(4)),
      h: Number((r.height / ${viewportH}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${viewportW}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${viewportH}).toFixed(4)),
    };
  })()`);
}

async function clickWorkstreamsBtn(cdp) {
  return await cdp.eval(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const wsBtn = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim();
      const title = (b.getAttribute('title') || '').toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return (
        title.includes('workstream') ||
        aria.includes('workstream') ||
        /^workstreams/i.test(t) ||
        t === '5'
      );
    });
    if (!wsBtn) return false;
    wsBtn.click();
    return true;
  })()`);
}

async function captureSuite(cdp, baseUrl, { width, height, prefix }) {
  const isDesktop = width >= 1000;
  await setViewport(cdp, width, height, 2);
  await cdp.send("Page.navigate", { url: baseUrl });
  await waitForAppReady(cdp);
  await sleep(650);

  // Dismiss First-Run Setup Wizard if visible
  const skipped = await clickButtonByText(cdp, "Skip setup");
  if (skipped) await sleep(450);

  // Hide the PWA "Install" button in the TitleBar for cleaner framing
  await hideInstallButton(cdp);
  await sleep(150);

  // =========================================================================
  // ACT 1: Chaos -> Exhale (4-Pane Advanced Mode Grid -> Simple Mode Toggle)
  // =========================================================================
  await setUiMode(cdp, "advanced");
  await sleep(500);

  if (isDesktop) {
    const sidebarOpen = await cdp.eval(`(() => {
      return !!document.querySelector('aside, [data-testid="sidebar"]') ||
        Array.from(document.querySelectorAll('button')).some((b) => (b.textContent || '').includes('New chat'));
    })()`);
    if (!sidebarOpen) {
      await clickButtonByText(cdp, "Toggle sidebar");
      await sleep(350);
    }

    // Expand QUICK CHATS and "5 workstreams" in sidebar, then open 4 active sessions
    await cdp.eval(`(() => {
      const clickSidebarMatch = (needle) => {
        const btns = Array.from(document.querySelectorAll('aside button, nav button, button'));
        const el = btns.find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.left < 280 && (b.textContent || '').toLowerCase().includes(needle);
        });
        if (el) { el.click(); return true; }
        return false;
      };
      clickSidebarMatch('quick chats');
      setTimeout(() => clickSidebarMatch('workstream'), 120);
    })()`);
    await sleep(450);

    // Open Workspace Captain + 3 workstreams to populate a dense 4-pane grid
    await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const cap = btns.find((b) => {
        const r = b.getBoundingClientRect();
        const t = (b.textContent || '').toLowerCase();
        return r.width > 0 && r.left < 280 && t.includes('workspace captain');
      });
      if (cap) cap.click();
    })()`);
    await sleep(220);
    await clickButtonByText(cdp, "OAuth PKCE token refresh", { partial: true });
    await sleep(220);
    await clickButtonByText(cdp, "Stripe webhook idempotency", { partial: true });
    await sleep(220);
    await clickButtonByText(cdp, "Rate-limit middleware", { partial: true });
    await sleep(320);
  }

  const switchedToGrid = isDesktop ? await clickButtonByText(cdp, "Grid view") : false;
  if (!switchedToGrid) {
    await clickButtonByText(cdp, "Mission Control");
  }
  await sleep(550);

  const toggleRects = await measureToggleRects(cdp, width, height);
  const act1AdvancedTiled = `${prefix}-act1-advanced-tiled.png`;
  await capturePng(cdp, act1AdvancedTiled);

  // =========================================================================
  // ACT 2: Dispatch to Captain (Clean Simple Mode + 16 Live Typing Frames)
  // =========================================================================
  await setUiMode(cdp, "simple");
  await sleep(650);
  await hideInstallButton(cdp);

  const simpleModeToggleRects = await measureToggleRects(cdp, width, height);
  const composerRect = await measureSelectorRect(cdp, "textarea", width, height);

  const act2CaptainClean = `${prefix}-act2-captain-clean.png`;
  await capturePng(cdp, act2CaptainClean);

  // Capture 16 live typing frames in the real Helix composer
  const typingFrames = [];
  await cdp.eval(`(() => {
    const ta = document.querySelector('textarea');
    if (ta) ta.focus();
  })()`);
  for (let step = 0; step < TYPING_FRAME_COUNT; step++) {
    const charCount = Math.round(((step + 1) / TYPING_FRAME_COUNT) * PROMPT_TEXT.length);
    const slice = PROMPT_TEXT.slice(0, charCount);
    await cdp.eval(`(() => {
      const ta = document.querySelector('textarea');
      if (!ta) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(slice)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(40);
    const fname = `${prefix}-act2-typing-${String(step).padStart(2, "0")}.png`;
    await capturePng(cdp, fname);
    typingFrames.push(fname);
  }

  // Clear composer before Act 3
  await cdp.eval(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(80);

  // =========================================================================
  // ACT 3: Workstreams (5) Drawer + 0-Token Wakeup Popover
  // =========================================================================
  const workstreamsBtnRect = await findAndMeasureWorkstreamsBtn(cdp, width, height);
  const wakeupsPillRect = await measureSelectorRect(
    cdp,
    '[data-testid="captain-wakeups-pill"]',
    width,
    height,
  );

  const openedDrawer = await clickWorkstreamsBtn(cdp);
  await sleep(550);
  const act3WorkstreamsDrawer = `${prefix}-act3-workstreams-drawer.png`;
  await capturePng(cdp, act3WorkstreamsDrawer);

  // On narrow vertical viewports, close the drawer before opening the wakeups popover
  // if the drawer covers the pill; on desktop keep the drawer open so both shine!
  if (!isDesktop) {
    const pillStillVisible = await measureSelectorRect(
      cdp,
      '[data-testid="captain-wakeups-pill"]',
      width,
      height,
    );
    if (!pillStillVisible && openedDrawer) {
      await clickWorkstreamsBtn(cdp);
      await sleep(300);
    }
  }

  const clickedWakeups = await clickSelector(cdp, '[data-testid="captain-wakeups-pill"]');
  await sleep(450);
  const wakeupsPopoverRect = await measureSelectorRect(
    cdp,
    '[data-testid="captain-wakeups-popover"]',
    width,
    height,
  );
  const act3WakeupsPopover = `${prefix}-act3-wakeups-popover.png`;
  await capturePng(cdp, act3WakeupsPopover);

  // Close Wakeups popover & Workstreams drawer cleanly before Act 4
  if (clickedWakeups) {
    await clickSelector(cdp, '[data-testid="captain-wakeups-pill"]');
    await sleep(250);
  }
  // Ensure drawer is closed
  const drawerStillOpen = await cdp.eval(`(() => {
    return !!Array.from(document.querySelectorAll('h3, h2, span')).find(
      (el) => (el.textContent || '').trim() === 'Active workstreams' && el.getBoundingClientRect().height > 0
    );
  })()`);
  if (drawerStillOpen) {
    await clickWorkstreamsBtn(cdp);
    await sleep(300);
  }

  // =========================================================================
  // ACT 4: Unified Inbox -> Jump -> Amber Alert Highlight Ring -> 1-Click Unblock
  // =========================================================================
  const inboxNavSelector = isDesktop
    ? '[data-testid="simple-view-inbox"]'
    : '[data-testid="simple-bottom-inbox"]';
  const needsAttentionBtnRect =
    (await measureSelectorRect(cdp, '[data-testid="simple-needs-attention-btn"]', width, height)) ??
    (await measureSelectorRect(cdp, inboxNavSelector, width, height));
  const inboxNavBtnRect = await measureSelectorRect(cdp, inboxNavSelector, width, height);

  await clickSelector(cdp, inboxNavSelector);
  await sleep(600);

  // Locate the Stripe webhook idempotency card in Unified Inbox, reveal Jump button, and measure Jump & Snooze
  const inboxCardTargets = await cdp.eval(`(() => {
    const card =
      document.querySelector('[data-testid="action-needed-card-notif:notif-cw-alert-stripe"]') ||
      document.querySelector('[data-testid^="action-needed-card-"]');
    if (!card) return { jumpRect: null, snoozeRect: null, cardId: null };
    const norm = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return {
        x: Number((r.left / ${width}).toFixed(4)),
        y: Number((r.top / ${height}).toFixed(4)),
        w: Number((r.width / ${width}).toFixed(4)),
        h: Number((r.height / ${height}).toFixed(4)),
        cx: Number(((r.left + r.width / 2) / ${width}).toFixed(4)),
        cy: Number(((r.top + r.height / 2) / ${height}).toFixed(4)),
      };
    };
    const btns = Array.from(card.querySelectorAll('button'));
    const jumpBtn = btns.find((b) => {
      const t = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return t.includes('jump') || aria.includes('jump');
    });
    if (jumpBtn) {
      jumpBtn.focus();
      jumpBtn.style.opacity = '1';
    }
    const snoozeBtn = btns.find((b) => {
      const t = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      const title = (b.getAttribute('title') || '').toLowerCase();
      return t.includes('snooze') || aria.includes('snooze') || title.includes('snooze');
    });
    return {
      cardId: card.getAttribute('data-testid'),
      jumpRect: norm(jumpBtn),
      snoozeRect: norm(snoozeBtn),
    };
  })()`);
  await sleep(120);

  const act4UnifiedInbox = `${prefix}-act4-unified-inbox.png`;
  await capturePng(cdp, act4UnifiedInbox);

  // Click Jump on the Stripe alert card and capture within ~250ms while highlight ring is active!
  await cdp.eval(`(() => {
    const card =
      document.querySelector('[data-testid="action-needed-card-notif:notif-cw-alert-stripe"]') ||
      document.querySelector('[data-testid^="action-needed-card-"]');
    if (!card) return false;
    const btns = Array.from(card.querySelectorAll('button'));
    const jumpBtn = btns.find((b) => {
      const t = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return t.includes('jump') || aria.includes('jump');
    });
    if (!jumpBtn) return false;
    jumpBtn.click();
    return true;
  })()`);

  // Poll rapidly (every 30ms up to 700ms) for data-highlighted="true" so we catch the crisp highlight ring!
  let highlightFound = false;
  const jumpStartMs = Date.now();
  while (Date.now() - jumpStartMs < 700) {
    const isHighlighted = await cdp.eval(`(() => {
      const el = document.querySelector('[data-highlighted="true"]');
      if (!el) return false;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      return true;
    })()`);
    if (isHighlighted) {
      highlightFound = true;
      break;
    }
    await sleep(30);
  }
  await sleep(80);
  const highlightCaptureElapsedMs = Date.now() - jumpStartMs;
  const act4AlertJumpHighlight = `${prefix}-act4-alert-jump-highlight.png`;
  await capturePng(cdp, act4AlertJumpHighlight);

  // Measure the 1-click decision pill on the amber Alert card
  const alertDecisionPillRect = await cdp.eval(`(() => {
    const alertCard = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="alert"]');
    if (!alertCard) return null;
    alertCard.scrollIntoView({ behavior: 'instant', block: 'center' });
    const btns = Array.from(alertCard.querySelectorAll('button'));
    const pill = btns.find((b) => (b.textContent || '').toLowerCase().includes('postgres'));
    const target = pill || alertCard.querySelector('[data-testid="captain-message-acknowledge-btn"]');
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Number((r.left / ${width}).toFixed(4)),
      y: Number((r.top / ${height}).toFixed(4)),
      w: Number((r.width / ${width}).toFixed(4)),
      h: Number((r.height / ${height}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${width}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${height}).toFixed(4)),
    };
  })()`);

  // Click the 1-click decision pill to unblock Stripe idempotency
  await cdp.eval(`(() => {
    const alertCard = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="alert"]');
    if (!alertCard) return false;
    const btns = Array.from(alertCard.querySelectorAll('button'));
    const pill = btns.find((b) => (b.textContent || '').toLowerCase().includes('postgres'));
    const target = pill || alertCard.querySelector('[data-testid="captain-message-acknowledge-btn"]');
    if (!target) return false;
    target.click();
    return true;
  })()`);
  await sleep(500);
  const act4AlertResolved = `${prefix}-act4-alert-resolved.png`;
  await capturePng(cdp, act4AlertResolved);

  // =========================================================================
  // ACT 5: Milestone Card -> Acknowledged -> Side-Panel Branch Diff Viewer & PR Ready
  // =========================================================================
  // Scroll emerald Milestone card into view
  const milestoneCtaRect = await cdp.eval(`(() => {
    const card = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="milestone"]');
    if (!card) return null;
    card.scrollIntoView({ behavior: 'instant', block: 'center' });
    const ackBtn = card.querySelector('[data-testid="captain-message-acknowledge-btn"]');
    const ctaBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      (b.textContent || '').toLowerCase().includes('merge pr #412')
    );
    const target = ctaBtn || ackBtn;
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Number((r.left / ${width}).toFixed(4)),
      y: Number((r.top / ${height}).toFixed(4)),
      w: Number((r.width / ${width}).toFixed(4)),
      h: Number((r.height / ${height}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${width}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${height}).toFixed(4)),
    };
  })()`);
  await sleep(250);
  const act5MilestoneCard = `${prefix}-act5-milestone-card.png`;
  await capturePng(cdp, act5MilestoneCard);

  // Acknowledge the Milestone card so its emerald Acknowledged state is shown
  await cdp.eval(`(() => {
    const card = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="milestone"]');
    if (!card) return false;
    const ackBtn = card.querySelector('[data-testid="captain-message-acknowledge-btn"]');
    if (ackBtn) { ackBtn.click(); return true; }
    return false;
  })()`);
  await sleep(450);
  const act5MilestoneAcknowledged = `${prefix}-act5-milestone-acknowledged.png`;
  await capturePng(cdp, act5MilestoneAcknowledged);

  // Open API caching PR #412 workstream from the Milestone card to show its side-panel Branch Diff Viewer
  const milestoneWorkstreamBtnRect = await cdp.eval(`(() => {
    const card = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="milestone"]');
    if (!card) return null;
    const btns = Array.from(card.querySelectorAll('button'));
    const wsBtn = btns.find((b) => (b.textContent || '').includes('API caching PR #412'));
    if (!wsBtn) return null;
    const r = wsBtn.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Number((r.left / ${width}).toFixed(4)),
      y: Number((r.top / ${height}).toFixed(4)),
      w: Number((r.width / ${width}).toFixed(4)),
      h: Number((r.height / ${height}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${width}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${height}).toFixed(4)),
    };
  })()`);
  await cdp.eval(`(() => {
    const card = document.querySelector('[data-testid="captain-message-card"][data-captain-kind="milestone"]');
    if (!card) return false;
    const btns = Array.from(card.querySelectorAll('button'));
    const wsBtn = btns.find((b) => (b.textContent || '').includes('API caching PR #412'));
    if (wsBtn) { wsBtn.click(); return true; }
    return false;
  })()`);
  await sleep(600);

  // Click "Open in Advanced" inside the slide-over (if present) so the full side-panel Diff Viewer is available
  const openedInAdvanced = await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      const title = (b.getAttribute('title') || '').toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return t.includes('open in advanced') || title.includes('open in advanced') || aria.includes('open in advanced');
    });
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (openedInAdvanced) {
    await sleep(600);
    if (isDesktop) {
      await clickButtonByText(cdp, "Single view");
      await sleep(300);
    }
  }

  // Open side-panel Branch/Worktree Diff Viewer (Review tab) on API caching PR #412
  const sidePanelBtnRect = await measureSelectorRect(
    cdp,
    'button[aria-label="Toggle side panel"]',
    width,
    height,
  );
  let openedSidePanel = await clickSelector(cdp, 'button[aria-label="Toggle side panel"]');
  if (!openedSidePanel) {
    // On compact/mobile header, open overflow menu ("More actions" or "..." button) and click "Side panel"
    const openedMenu =
      (await clickButtonByText(cdp, "More actions", { partial: true })) ||
      (await clickSelector(cdp, 'button[aria-haspopup="menu"]'));
    if (openedMenu) {
      await sleep(250);
      openedSidePanel = Boolean(await clickButtonByText(cdp, "Side panel", { partial: true }));
    }
  }
  await sleep(450);
  // Click "Review" in the side panel launcher to open DiffReviewPanel
  await cdp.eval(`(() => {
    const launcher = document.querySelector('[aria-label="Side panel launcher"]');
    if (!launcher) return false;
    const btns = Array.from(launcher.querySelectorAll('button'));
    const reviewBtn = btns.find((b) => (b.textContent || '').trim().toLowerCase().startsWith('review'));
    if (reviewBtn) { reviewBtn.click(); return true; }
    return false;
  })()`);
  await sleep(700);
  const act5DiffViewer = `${prefix}-act5-diff-viewer.png`;
  await capturePng(cdp, act5DiffViewer);

  // Switch back to Simple Mode before capturing PR #412 ready-to-merge view
  await setUiMode(cdp, "simple");
  await sleep(450);

  // Also capture PR #412 ready-to-merge state via PRs view
  const prsNavSelector = isDesktop
    ? '[data-testid="simple-view-prs"]'
    : '[data-testid="simple-bottom-prs"]';
  const prsNavBtnRect = await measureSelectorRect(cdp, prsNavSelector, width, height);
  await clickSelector(cdp, prsNavSelector);
  await sleep(600);
  // Click PR #412 row to open PullRequestDetailView (checks green + Merge PR ready)
  await cdp.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('button, [role="button"]'));
    const pr412 = rows.find((el) => (el.textContent || '').includes('412'));
    if (pr412) { pr412.click(); return true; }
    return false;
  })()`);
  await sleep(650);

  // Scroll the exact "Merge PR" CTA button into view BEFORE measuring & capturing act5PrReady
  const prMergeBtnRect = await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const exact = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      return t === 'merge pr' || t === 'merge pull request';
    });
    const fallback = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      return t.startsWith('merge pr') && !t.includes('merged') && !t.includes('ready to merge');
    });
    const target = exact || fallback;
    if (!target) return null;
    target.scrollIntoView({ behavior: 'instant', block: 'center' });
    const r = target.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Number((r.left / ${width}).toFixed(4)),
      y: Number((r.top / ${height}).toFixed(4)),
      w: Number((r.width / ${width}).toFixed(4)),
      h: Number((r.height / ${height}).toFixed(4)),
      cx: Number(((r.left + r.width / 2) / ${width}).toFixed(4)),
      cy: Number(((r.top + r.height / 2) / ${height}).toFixed(4)),
    };
  })()`);
  await sleep(200);
  const act5PrReady = `${prefix}-act5-pr-ready.png`;
  await capturePng(cdp, act5PrReady);

  // Click the exact "Merge PR" CTA button to trigger merge_pull_request and capture the real Merged state
  await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const exact = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      return t === 'merge pr' || t === 'merge pull request';
    });
    const fallback = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      return t.startsWith('merge pr') && !t.includes('merged') && !t.includes('ready to merge');
    });
    const target = exact || fallback;
    if (target) { target.click(); return true; }
    return false;
  })()`);
  await sleep(300);
  await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const confirm = btns.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (b.textContent || '').trim().toLowerCase();
      return t.includes('confirm merge') || t === 'confirm';
    });
    if (confirm) { confirm.click(); return true; }
    return false;
  })()`);
  await sleep(600);
  const act5PrMerged = `${prefix}-act5-pr-merged.png`;
  await capturePng(cdp, act5PrMerged);

  return {
    width,
    height,
    scale: 2,
    highlightFound,
    highlightCaptureElapsedMs,
    toggleRects: toggleRects.simple ? toggleRects : simpleModeToggleRects,
    simpleModeToggleRects: simpleModeToggleRects.simple ? simpleModeToggleRects : toggleRects,
    workstreamsBtnRect,
    targets: {
      simpleToggle: toggleRects.simple ?? simpleModeToggleRects.simple,
      advancedToggle: toggleRects.advanced ?? simpleModeToggleRects.advanced,
      composer: composerRect,
      workstreamsBtn: workstreamsBtnRect,
      wakeupsPill: wakeupsPillRect,
      wakeupsPopover: wakeupsPopoverRect,
      needsAttentionBtn: needsAttentionBtnRect,
      inboxNavBtn: inboxNavBtnRect,
      inboxJumpBtn: inboxCardTargets.jumpRect,
      inboxSnoozeBtn: inboxCardTargets.snoozeRect,
      alertDecisionPill: alertDecisionPillRect,
      milestoneCta: milestoneCtaRect,
      milestoneWorkstreamBtn: milestoneWorkstreamBtnRect,
      sidePanelBtn: sidePanelBtnRect,
      prsNavBtn: prsNavBtnRect,
      prMergeBtn: prMergeBtnRect,
    },
    typingFrames,
    captures: {
      advancedTiled: act1AdvancedTiled,
      simpleCaptainClean: act2CaptainClean,
      workstreamsDrawer: act3WorkstreamsDrawer,
      wakeupsPopover: act3WakeupsPopover,
      unifiedInbox: act4UnifiedInbox,
      alertJumpHighlight: act4AlertJumpHighlight,
      alertResolved: act4AlertResolved,
      milestoneCard: act5MilestoneCard,
      milestoneAcknowledged: act5MilestoneAcknowledged,
      diffViewer: act5DiffViewer,
      prReadyToMerge: act5PrReady,
      prMerged: act5PrMerged,
    },
  };
}

function validateSuite(name, suite) {
  const missingPngs = [];
  for (const [key, fname] of Object.entries(suite.captures)) {
    const full = path.join(OUT_DIR, fname);
    if (!fs.existsSync(full) || fs.statSync(full).size < 1024) {
      missingPngs.push(`${name}.captures.${key} (${fname})`);
    }
  }
  for (const fname of suite.typingFrames) {
    const full = path.join(OUT_DIR, fname);
    if (!fs.existsSync(full) || fs.statSync(full).size < 1024) {
      missingPngs.push(`${name}.typingFrames (${fname})`);
    }
  }
  const requiredTargets = [
    "simpleToggle",
    "composer",
    "workstreamsBtn",
    "wakeupsPill",
    "inboxNavBtn",
    "inboxJumpBtn",
    "alertDecisionPill",
    "milestoneCta",
  ];
  const missingTargets = [];
  for (const key of requiredTargets) {
    const rect = suite.targets[key];
    if (!rect || rect.w <= 0 || rect.h <= 0) {
      missingTargets.push(`${name}.targets.${key}`);
    }
  }
  return { missingPngs, missingTargets };
}

async function main() {
  const forceBuild = process.argv.includes("--force-build");
  ensureDistBuilt(forceBuild);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const chromeBin = findChromeBinary();
  const debugPort = await getFreePort();

  console.log(`[capture-captain-workflow] Chrome: ${chromeBin}`);
  console.log("[capture-captain-workflow] Starting QA mock server (--scenario captain-workflow --port 0)...");
  const { child: qaServer, url: baseUrl } = await startQaServer();
  console.log(`[capture-captain-workflow] Mock server ready at ${baseUrl}`);

  let activeQaServer = qaServer;
  let chrome = null;
  const cleanup = async () => {
    if (chrome) {
      chrome.cdp.close();
      try {
        chrome.proc.kill();
      } catch {}
      await sleep(250);
      try {
        fs.rmSync(chrome.userDataDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows Crashpad temp lock
      }
      chrome = null;
    }
    if (activeQaServer) {
      try {
        activeQaServer.kill();
      } catch {}
      activeQaServer = null;
    }
  };

  process.once("SIGINT", async () => {
    await cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", async () => {
    await cleanup();
    process.exit(143);
  });

  try {
    chrome = await launchChromeCdp(chromeBin, debugPort);

    console.log("[capture-captain-workflow] Capturing Landscape (1440x900 @2x)...");
    const landscape = await captureSuite(chrome.cdp, baseUrl, {
      width: 1440,
      height: 900,
      prefix: "landscape",
    });

    // Launch a fresh mock server instance for vertical so notification/ack state resets cleanly!
    qaServer.kill();
    const { child: qaServerVertical, url: baseUrlVertical } = await startQaServer();
    activeQaServer = qaServerVertical;
    try {
      console.log("[capture-captain-workflow] Capturing Vertical (430x840 @2x)...");
      const vertical = await captureSuite(chrome.cdp, baseUrlVertical, {
        width: 430,
        height: 840,
        prefix: "vertical",
      });

      const manifest = {
        schemaVersion: 1,
        scenario: "captain-workflow",
        generatedAt: new Date().toISOString(),
        promptText: PROMPT_TEXT,
        landscape,
        vertical,
      };
      const manifestPath = path.join(OUT_DIR, "manifest.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

      const valL = validateSuite("landscape", landscape);
      const valV = validateSuite("vertical", vertical);
      const allMissingPngs = [...valL.missingPngs, ...valV.missingPngs];
      const allMissingTargets = [...valL.missingTargets, ...valV.missingTargets];

      console.log(
        `[capture-captain-workflow] Landscape highlight ring: found=${landscape.highlightFound} (${landscape.highlightCaptureElapsedMs}ms)`,
      );
      console.log(
        `[capture-captain-workflow] Vertical  highlight ring: found=${vertical.highlightFound} (${vertical.highlightCaptureElapsedMs}ms)`,
      );

      if (allMissingPngs.length > 0) {
        throw new Error(`Missing/empty PNGs: ${allMissingPngs.join(", ")}`);
      }
      if (allMissingTargets.length > 0) {
        throw new Error(`Missing/zero bounding boxes: ${allMissingTargets.join(", ")}`);
      }

      console.log(`[capture-captain-workflow] Done! Wrote manifest to ${manifestPath}`);
    } finally {
      try {
        qaServerVertical.kill();
      } catch {}
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error("[capture-captain-workflow] FAILED:", err);
  process.exit(1);
});
