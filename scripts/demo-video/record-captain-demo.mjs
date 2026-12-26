#!/usr/bin/env node
/**
 * Helix Captain Demo Video Generator (v2)
 *
 * Records launch-grade 16:9 desktop (1920x1080) and/or 9:16 mobile (1080x1920)
 * Captain release demo videos (38.0s @ 30fps, H.264 +faststart) using
 * `qa:serve` + Playwright + ffmpeg, complete with:
 *  - Deterministic 5-act storyboard:
 *      Act 1 (0:00-0:06.5): "The Chaos" — Advanced Mode multi-project sidebar & workstreams
 *      Act 2 (0:06.5-0:13.5): Hero vertical split-screen before/after wipe slider
 *                             (Advanced -> Simple) with glowing divider & ◄ ► pill handle
 *      Act 3 (0:13.5-0:21.5): Serene Simple Mode — Workspace & Project Captains chain of command
 *      Act 4 (0:21.5-0:31.5): Clean Mission Control Kanban Board (ZERO NEEDS YOU banner)
 *      Act 5 (0:31.5-0:38.0): Best of Both Worlds & clean closing brand outro
 *  - Dynamic 2-act soundtrack (--music auto) synced to the wipe center-cross (8.8s),
 *    or custom audio (--music <path>), or silent (--music none)
 *  - Timed frosted-glass explanatory caption overlays
 *
 * Usage:
 *   node scripts/demo-video/record-captain-demo.mjs [options]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateAmbientMusic } from "./generate-ambient-music.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const QA_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts", "qa-mock-server.mjs");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.html");

const FPS = 30;
const ACT1_DURATION_SEC = 6.5;
const ACT2_DURATION_SEC = 7.0;
const ACT345_DURATION_SEC = 24.5;
const TOTAL_DURATION_SEC = ACT1_DURATION_SEC + ACT2_DURATION_SEC + ACT345_DURATION_SEC; // 38.0s
const WIPE_CENTER_CROSS_SEC = 8.8; // Exact 50% wipe center-cross & music transition anchor

const FORMAT_PROFILES = {
  desktop: {
    key: "desktop",
    viewport: { width: 1600, height: 900 },
    outputWidth: 1920,
    outputHeight: 1080,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    defaultFileName: "helix-captain-demo.mp4",
  },
  mobile: {
    key: "mobile",
    viewport: { width: 540, height: 960 },
    outputWidth: 1080,
    outputHeight: 1920,
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    defaultFileName: "helix-captain-demo-mobile.mp4",
  },
};

function printHelp() {
  console.log(`
Helix Captain Demo Video Generator (v2)

Usage:
  node scripts/demo-video/record-captain-demo.mjs [options]

Options:
  --format <desktop|mobile|both>   Output format(s) to record (default: both)
  --music <auto|none|path>         Background music mode or path to audio file (default: auto)
  --out-dir <dir>                  Output directory for MP4s (default: current working directory)
  --desktop-name <file.mp4>        Desktop MP4 filename (default: helix-captain-demo.mp4)
  --mobile-name <file.mp4>         Mobile MP4 filename (default: helix-captain-demo-mobile.mp4)
  --port <number>                  Port for temporary qa:serve instance (default: 4197)
  --keep-temp                      Keep temporary segment / .webm / .wav artifacts for debugging
  -h, --help                       Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    format: "both",
    music: "auto",
    outDir: process.cwd(),
    desktopName: FORMAT_PROFILES.desktop.defaultFileName,
    mobileName: FORMAT_PROFILES.mobile.defaultFileName,
    port: 4197,
    keepTemp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--format":
      case "-f":
        opts.format = (argv[++i] || "").toLowerCase();
        break;
      case "--music":
      case "-m":
        opts.music = argv[++i] || "auto";
        break;
      case "--out-dir":
      case "-o":
        opts.outDir = argv[++i] || process.cwd();
        break;
      case "--desktop-name":
        opts.desktopName = argv[++i] || opts.desktopName;
        break;
      case "--mobile-name":
        opts.mobileName = argv[++i] || opts.mobileName;
        break;
      case "--port":
        opts.port = Number(argv[++i] || 4197);
        break;
      case "--keep-temp":
        opts.keepTemp = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg} (use --help for usage)`);
    }
  }

  if (!["desktop", "mobile", "both"].includes(opts.format)) {
    throw new Error(`Invalid --format "${opts.format}". Expected desktop, mobile, or both.`);
  }
  if (!Number.isFinite(opts.port) || opts.port <= 0) {
    throw new Error(`Invalid --port "${opts.port}".`);
  }
  if (opts.music !== "auto" && opts.music !== "none") {
    const resolvedMusic = path.resolve(opts.music);
    if (!fs.existsSync(resolvedMusic)) {
      throw new Error(`Custom music file not found: ${resolvedMusic}`);
    }
    opts.music = resolvedMusic;
  }

  return opts;
}

/**
 * Dynamically load Playwright from local node_modules, env override, or npm _npx cache.
 */
async function loadPlaywright() {
  for (const modName of ["playwright", "playwright-core"]) {
    try {
      const mod = await import(modName);
      if (mod?.chromium) return mod;
    } catch {
      // try next
    }
  }

  if (process.env.PLAYWRIGHT_MODULE && fs.existsSync(process.env.PLAYWRIGHT_MODULE)) {
    const mod = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
    if (mod?.chromium) return mod;
  }

  const cacheCandidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "npm-cache", "_npx"),
    path.join(os.homedir(), ".npm", "_npx"),
  ].filter(Boolean);

  for (const npxDir of cacheCandidates) {
    if (!fs.existsSync(npxDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(npxDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(npxDir, entry.name, "node_modules", "playwright", "index.mjs");
      const candidateCjs = path.join(npxDir, entry.name, "node_modules", "playwright", "index.js");
      const target = fs.existsSync(candidate)
        ? candidate
        : fs.existsSync(candidateCjs)
          ? candidateCjs
          : null;
      if (!target) continue;
      try {
        const mod = await import(pathToFileURL(target).href);
        if (mod?.chromium) return mod;
      } catch {
        // continue scanning
      }
    }
  }

  throw new Error(
    [
      "Could not load Playwright.",
      "Run via npx or install Playwright first:",
      "  npx --package=playwright node scripts/demo-video/record-captain-demo.mjs",
      "  # or: npm install --no-save playwright && npx playwright install chromium",
    ].join("\n"),
  );
}

function assertBinary(name) {
  const res = spawnSync(name, ["-version"], { encoding: "utf-8" });
  if (res.error || res.status !== 0) {
    throw new Error(`Required binary "${name}" was not found in PATH.`);
  }
}

/**
 * Start scripts/qa-mock-server.mjs and wait until it prints QA_SERVER_READY.
 */
function startQaServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [QA_SERVER_SCRIPT, "--port", String(port)], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for qa-mock-server on port ${port}.\n${stderr}`));
      }
    }, 15000);

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
      if (!settled && text.includes("QA_SERVER_READY")) {
        settled = true;
        clearTimeout(timeout);
        resolve(child);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`qa-mock-server exited early (code ${code}).\n${stderr}`));
      }
    });
  });
}

async function stopQaServer(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function setMockUiSettings(baseUrl, settings) {
  const res = await fetch(`${baseUrl}/api/rpc/update_ui_settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  });
  if (!res.ok) {
    throw new Error(`Failed to update mock UI settings: HTTP ${res.status}`);
  }
}

/**
 * Install Playwright RPC route interceptors so the demo video has:
 *  - ZERO `NEEDS YOU` / Action Needed banner clutter (`actionNeeded: []`)
 *  - Clean, balanced 4-column Mission Control Kanban Board (Queued -> In Progress -> Ready -> Done)
 *    with crisp `Merged` & `Done` pills and zero failure/warning noise
 *  - Calm Workspace Captain chat featuring the Milestone summary card + workstream chips
 */
async function installCleanDemoRpcInterceptor(page) {
  await page.route("**/api/rpc/**", async (route) => {
    const url = new URL(route.request().url());
    const cmd = decodeURIComponent(url.pathname.slice("/api/rpc/".length));

    const fulfillJson = (data) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(data),
      });

    // 1. Zero out all NEEDS YOU / Action Needed sources
    if (
      cmd === "list_action_needed_items" ||
      cmd === "list_inbox_items" ||
      cmd === "list_pending_permissions" ||
      cmd === "list_pending_questions"
    ) {
      return fulfillJson([]);
    }

    if (cmd === "get_inbox_summary") {
      return fulfillJson({
        actionNeededCount: 0,
        unreadNotificationsCount: 0,
        totalBadgeCount: 0,
        snoozedSessionsCount: 0,
        actionNeeded: [],
        snoozedSessions: [],
      });
    }

    if (cmd === "list_active_sessions") {
      const resp = await route.fetch();
      const data = await resp.json();
      return fulfillJson({
        ...data,
        promptSessionIds: ["ws-2", "ws-3"],
        pendingPermissionSessionIds: [],
      });
    }

    if (cmd === "get_project_activity_rollup") {
      const resp = await route.fetch();
      const list = await resp.json();
      if (!Array.isArray(list)) return fulfillJson(list);
      const cleaned = list.map((p) => ({
        ...p,
        pendingPermissions: [],
        pendingPermissionsCount: 0,
        pendingQuestionsCount: 0,
        actionNotificationsCount: 0,
        needsAttentionCount: 0,
        healthState: (p.runningSessionsCount || 0) > 0 ? "busy" : "idle",
      }));
      return fulfillJson(cleaned);
    }

    // Keep host resource snapshot calm so no orange RAM pressure alert banner appears
    if (cmd === "get_host_resource_snapshot") {
      const resp = await route.fetch();
      const data = await resp.json();
      return fulfillJson({
        ...data,
        ramUsedPercent: 54.0,
        ramPressure: false,
        cpuPressure: false,
      });
    }

    // 2. Polish Kanban Board & Workstreams cards across all 4 columns
    if (cmd === "list_all_workstreams" || cmd === "list_captain_workstreams") {
      const resp = await route.fetch();
      const list = await resp.json();
      if (!Array.isArray(list)) return fulfillJson(list);
      const cleaned = list
        .filter((w) => !(w.sessionId === "ws-4" && w.isQueued)) // avoid duplicate ws-4 id
        .map((w) => {
          if (w.sessionId === "ws-3") {
            return {
              ...w,
              hasPendingPermission: false,
              hasPendingQuestion: false,
              isRunning: true,
              state: "running",
              lastMessagePreview:
                "Migrating auth middleware guards and verifying workspace test suite.",
            };
          }
          if (w.sessionId === "ws-5") {
            return {
              ...w,
              hasPendingPermission: false,
              hasPendingQuestion: false,
              isRunning: false,
              state: "ready",
              workstreamStatus: "ready",
              lastMessagePreview:
                "SQLite FTS5 migration verified cleanly; ready for review.",
            };
          }
          if (w.sessionId === "ws-6") {
            return {
              ...w,
              hasPendingPermission: false,
              hasPendingQuestion: false,
              isRunning: false,
              state: "merged",
              workstreamStatus: "merged",
              dismissedAt: null,
              prUrl: null,
              worktreeBranch: null,
              lastMessagePreview:
                "Polished 3-step onboarding wizard copy and screenshots.",
            };
          }
          return w;
        });
      return fulfillJson(cleaned);
    }

    // 3. Calm Workspace Captain chat: filter out alert message m4 so Milestone card shines
    if (cmd === "list_messages" || cmd === "list_messages_for_session") {
      let postBody = {};
      try {
        postBody = route.request().postDataJSON() || {};
      } catch {
        // ignore
      }
      if (postBody?.sessionId === "cap-ws-active") {
        const resp = await route.fetch();
        const list = await resp.json();
        if (Array.isArray(list)) {
          return fulfillJson(list.filter((m) => m.id !== "m4"));
        }
      }
    }

    return route.continue();
  });
}

/**
 * Inject the frosted-glass caption overlay container and helper API into the page.
 */
async function installCaptionOverlay(page, isMobile) {
  await page.evaluate((mobile) => {
    const existing = document.getElementById("helix-demo-caption-root");
    if (existing) existing.remove();
    const existingStyle = document.getElementById("helix-demo-caption-style");
    if (existingStyle) existingStyle.remove();

    const style = document.createElement("style");
    style.id = "helix-demo-caption-style";
    style.textContent = `
      #helix-demo-caption-root {
        position: fixed;
        left: 50%;
        transform: translateX(-50%) translateY(10px);
        z-index: 2147483647;
        pointer-events: none;
        opacity: 0;
        transition: opacity 320ms cubic-bezier(0.22, 1, 0.36, 1),
                    transform 320ms cubic-bezier(0.22, 1, 0.36, 1),
                    bottom 300ms cubic-bezier(0.22, 1, 0.36, 1);
        max-width: ${mobile ? "calc(100vw - 24px)" : "min(820px, calc(100vw - 64px))"};
        width: ${mobile ? "calc(100vw - 24px)" : "auto"};
      }
      #helix-demo-caption-root.visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      .helix-demo-caption-pill {
        display: flex;
        flex-direction: column;
        align-items: ${mobile ? "flex-start" : "center"};
        gap: ${mobile ? "4px" : "5px"};
        padding: ${mobile ? "10px 14px" : "12px 24px"};
        border-radius: ${mobile ? "14px" : "16px"};
        background: rgba(10, 14, 24, 0.88);
        backdrop-filter: blur(18px) saturate(170%);
        -webkit-backdrop-filter: blur(18px) saturate(170%);
        border: 1px solid rgba(148, 163, 184, 0.26);
        box-shadow:
          0 16px 40px rgba(0, 0, 0, 0.52),
          0 0 0 1px rgba(56, 189, 248, 0.18) inset;
        text-align: ${mobile ? "left" : "center"};
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      }
      .helix-demo-caption-tag {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: ${mobile ? "10px" : "11px"};
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        color: #7dd3fc;
        line-height: 1.2;
      }
      .helix-demo-caption-dot {
        width: 6px;
        height: 6px;
        border-radius: 9999px;
        background: #22d3ee;
        box-shadow: 0 0 10px rgba(34, 211, 238, 0.9);
      }
      .helix-demo-caption-text {
        font-size: ${mobile ? "13.5px" : "17px"};
        font-weight: 600;
        line-height: 1.35;
        letter-spacing: -0.01em;
        color: #f8fafc;
        text-wrap: balance;
      }
    `;
    document.head.appendChild(style);

    const root = document.createElement("div");
    root.id = "helix-demo-caption-root";
    root.style.bottom = mobile ? "104px" : "132px";
    root.innerHTML = `
      <div class="helix-demo-caption-pill">
        <div class="helix-demo-caption-tag">
          <span class="helix-demo-caption-dot"></span>
          <span id="helix-demo-caption-tag-text"></span>
        </div>
        <div id="helix-demo-caption-text" class="helix-demo-caption-text"></div>
      </div>
    `;
    document.body.appendChild(root);

    window.__setDemoCaption = (tag, text, bottomPx) => {
      const el = document.getElementById("helix-demo-caption-root");
      const tagEl = document.getElementById("helix-demo-caption-tag-text");
      const textEl = document.getElementById("helix-demo-caption-text");
      if (!el || !tagEl || !textEl) return;
      if (typeof bottomPx === "number") {
        el.style.bottom = `${bottomPx}px`;
      }
      if (!text) {
        el.classList.remove("visible");
        return;
      }
      el.classList.remove("visible");
      setTimeout(() => {
        tagEl.textContent = tag || "HELIX CAPTAIN";
        textEl.textContent = text;
        el.classList.add("visible");
      }, 140);
    };
  }, isMobile);
}

async function showCaption(page, tag, text, bottomPx) {
  await page.evaluate(
    ([t, msg, b]) => {
      if (typeof window.__setDemoCaption === "function") {
        window.__setDemoCaption(t, msg, b);
      }
    },
    [tag, text, bottomPx],
  );
}

async function sleepUntil(page, startMs, targetOffsetMs) {
  const remaining = targetOffsetMs - (Date.now() - startMs);
  if (remaining > 15) {
    await page.waitForTimeout(remaining);
  }
}

async function smoothScrollContainer(page, selector, { left = 0, top = 0, durationMs = 1400 }) {
  await page.evaluate(
    async ({ sel, targetLeft, targetTop, dur }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const startLeft = el.scrollLeft;
      const startTop = el.scrollTop;
      const startTime = performance.now();
      await new Promise((resolve) => {
        function step(now) {
          const t = Math.min(1, (now - startTime) / dur);
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          el.scrollLeft = startLeft + (targetLeft - startLeft) * eased;
          el.scrollTop = startTop + (targetTop - startTop) * eased;
          if (t < 1) requestAnimationFrame(step);
          else resolve();
        }
        requestAnimationFrame(step);
      });
    },
    { sel: selector, targetLeft: left, targetTop: top, dur: durationMs },
  );
}

/**
 * Launch Chromium with graceful fallbacks to cached ms-playwright revisions or system Chrome/Edge.
 */
async function launchChromium(playwright) {
  const launchArgs = [
    "--disable-gpu-vsync",
    "--font-render-hinting=none",
    "--force-color-profile=srgb",
  ];

  try {
    return await playwright.chromium.launch({ headless: true, args: launchArgs });
  } catch (primaryErr) {
    const msPlaywrightDirs = [
      process.env.PLAYWRIGHT_BROWSERS_PATH,
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "ms-playwright"),
      path.join(os.homedir(), ".cache", "ms-playwright"),
      path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    ].filter(Boolean);

    const relExecutables = [
      path.join("chrome-win64", "chrome.exe"),
      path.join("chrome-win", "chrome.exe"),
      path.join("chrome-linux", "chrome"),
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];

    for (const rootDir of msPlaywrightDirs) {
      if (!fs.existsSync(rootDir)) continue;
      let dirs = [];
      try {
        dirs = fs
          .readdirSync(rootDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
      } catch {
        continue;
      }
      for (const rev of dirs) {
        for (const rel of relExecutables) {
          const candidate = path.join(rootDir, rev, rel);
          if (fs.existsSync(candidate)) {
            return await playwright.chromium.launch({
              headless: true,
              executablePath: candidate,
              args: launchArgs,
            });
          }
        }
      }
    }

    for (const channel of ["chrome", "msedge"]) {
      try {
        return await playwright.chromium.launch({
          headless: true,
          channel,
          args: launchArgs,
        });
      } catch {
        // try next channel
      }
    }

    throw primaryErr;
  }
}

async function clearHover(page) {
  await page.mouse.move(4, 4).catch(() => {});
}

/**
 * Record Act 1 ("The Chaos", 0.0s - 6.5s) in Advanced Mode and capture the
 * clean ending screenshot (`before-advanced.png`) for Act 2's split-screen wipe.
 */
async function recordAct1(browser, baseUrl, profile, tempDir) {
  await setMockUiSettings(baseUrl, {
    uiMode: "advanced",
    onboardingCompleted: true,
    captainAutoOpenWorkstreams: true,
  });

  const videoDir = path.join(tempDir, `raw-act1-${profile.key}`);
  fs.mkdirSync(videoDir, { recursive: true });

  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    colorScheme: "dark",
    recordVideo: {
      dir: videoDir,
      size: { width: profile.viewport.width, height: profile.viewport.height },
    },
  });

  const recCreatedMs = Date.now();
  const page = await context.newPage();

  await installCleanDemoRpcInterceptor(page);
  await page.addInitScript(() => {
    try {
      localStorage.setItem("helix_dark_mode", "true");
      localStorage.setItem("helix_mc_layout_mode", "board");
    } catch {
      // ignore
    }
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);

  // Open the Workspace Captain session + expand sidebar sections so Act 1 showcases
  // multi-project / multi-workstream Advanced Mode density without spoiling Mission Control.
  if (profile.isMobile) {
    const sidebarBtn = page.locator('button[aria-label="Toggle sidebar"]');
    if (await sidebarBtn.isVisible().catch(() => false)) {
      await sidebarBtn.click().catch(() => {});
      await page.waitForTimeout(280);
    }
  }

  // Expand "7 workstreams" under Workspace Captain and expand project trees in the sidebar
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    for (const btn of buttons) {
      const txt = (btn.textContent || "").trim();
      if (/^\d+\s+workstreams/i.test(txt)) {
        btn.click();
      }
    }
    // Expand project trees only on desktop (on mobile, clicking a project row opens & closes the drawer)
    if (window.innerWidth >= 900) {
      for (const name of ["helix-acp", "cloud-workers"]) {
        const el = Array.from(document.querySelectorAll("button, div[role='button']")).find(
          (node) => {
            const t = (node.textContent || "").trim();
            return t.includes(name) && t.length < 40;
          },
        );
        if (el) el.click();
      }
    }
  });
  await page.waitForTimeout(250);

  // Select the first "Workspace Captain" session in the sidebar so the main pane shows Captain chat + Active Workstreams drawer
  await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll("aside button, aside [role='button'], nav button"));
    const target = candidates.find((el) => (el.textContent || "").includes("Workspace Captain"));
    if (target) target.click();
  });
  await page.waitForTimeout(400);

  // On mobile, close the sidebar before starting Act 1 (we will slide it open at 0.5s -> 4.5s)
  if (profile.isMobile) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(200);
    const backdrop = page.locator("div.fixed.inset-0").first();
    if (await backdrop.isVisible().catch(() => false)) {
      await page.mouse.click(profile.viewport.width - 24, 120).catch(() => {});
      await page.waitForTimeout(200);
    }
  }

  // Ensure Active Workstreams drawer is open so Advanced Mode looks rich & busy
  const workstreamsToggle = page.locator('[data-testid="captain-workstreams-toggle"]');
  if (await workstreamsToggle.isVisible().catch(() => false)) {
    const expanded = await workstreamsToggle.getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") {
      await workstreamsToggle.click().catch(() => {});
      await clearHover(page);
      await page.waitForTimeout(300);
    }
  }

  await installCaptionOverlay(page, profile.isMobile);
  await clearHover(page);
  await page.waitForTimeout(250);

  // Mark exact start of Act 1 trim window
  const actStartMs = Date.now();
  const trimStartSec = Math.max(0, (actStartMs - recCreatedMs) / 1000);

  const act1CaptionBottom = profile.isMobile ? 136 : 168;
  const act1Text = profile.isMobile
    ? "Running parallel AI agents across repos gets loud fast…"
    : "Running parallel AI agents across every repo can get loud fast…";

  // 0.4s: Show Act 1 caption
  await sleepUntil(page, actStartMs, 400);
  await showCaption(page, "ADVANCED MODE · PARALLEL AGENTS", act1Text, act1CaptionBottom);

  // On Mobile, slide open the multi-project CAPTAINS sidebar drawer (0.5s -> 4.5s) then close cleanly
  if (profile.isMobile) {
    await sleepUntil(page, actStartMs, 650);
    const sidebarToggle = page.locator('button[aria-label="Toggle sidebar"]');
    if (await sidebarToggle.isVisible().catch(() => false)) {
      await sidebarToggle.click().catch(() => {});
      await clearHover(page);
      await sleepUntil(page, actStartMs, 4500);
      // Close sidebar drawer via Escape or backdrop/toggle
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(200);
      // Verify sidebar closed; if toggle still indicates open, click backdrop/button
      const backdrop = page.locator('div.fixed.inset-0').first();
      if (await backdrop.isVisible().catch(() => false)) {
        await page.mouse.click(profile.viewport.width - 24, 120).catch(() => {});
      }
      await clearHover(page);
    }
  }

  // 5.95s: Fade caption out cleanly before Act 2 wipe begins at 6.5s
  await sleepUntil(page, actStartMs, 5950);
  await showCaption(page, "", "", act1CaptionBottom);

  // 6.45s: Capture the exact clean Advanced Mode frame for Act 2's left side
  await sleepUntil(page, actStartMs, 6450);
  const beforePngPath = path.join(tempDir, `before-advanced-${profile.key}.png`);
  await page.screenshot({ path: beforePngPath, type: "png" });

  // Small tail cushion so ffmpeg -t 6.5 never runs short
  await sleepUntil(page, actStartMs, 7150);

  const video = page.video();
  await context.close();
  const rawWebmPath = await video.path();

  return { rawWebmPath, trimStartSec, beforePngPath };
}

/**
 * Record Acts 3, 4 & 5 (13.5s - 38.0s, duration 24.5s) in Simple Mode and capture
 * the clean starting screenshot (`after-simple.png`) for Act 2's right side.
 */
async function recordActs345(browser, baseUrl, profile, tempDir) {
  await setMockUiSettings(baseUrl, {
    uiMode: "simple",
    onboardingCompleted: true,
    captainAutoOpenWorkstreams: false,
  });

  const videoDir = path.join(tempDir, `raw-act345-${profile.key}`);
  fs.mkdirSync(videoDir, { recursive: true });

  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    colorScheme: "dark",
    recordVideo: {
      dir: videoDir,
      size: { width: profile.viewport.width, height: profile.viewport.height },
    },
  });

  const recCreatedMs = Date.now();
  const page = await context.newPage();

  await installCleanDemoRpcInterceptor(page);
  await page.addInitScript(() => {
    try {
      localStorage.setItem("helix_dark_mode", "true");
      localStorage.setItem("helix_mc_layout_mode", "board");
    } catch {
      // ignore
    }
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="simple-mode-bar"]', { timeout: 15000 });
  await page.waitForTimeout(600);
  await clearHover(page);

  // Capture the exact serene Simple Mode frame for Act 2's right side BEFORE captions appear
  const afterPngPath = path.join(tempDir, `after-simple-${profile.key}.png`);
  await page.screenshot({ path: afterPngPath, type: "png" });

  await installCaptionOverlay(page, profile.isMobile);

  // Mark exact start of Acts 3-5 trim window (global t = 13.5s)
  const segStartMs = Date.now();
  const trimStartSec = Math.max(0, (segStartMs - recCreatedMs) / 1000);

  const chatCaptionBottom = profile.isMobile ? 104 : 132;
  const boardCaptionBottom = profile.isMobile ? 24 : 26;

  // ---------------------------------------------------------------------------
  // ACT 3 (rel 0.0s - 8.0s | global 13.5s - 21.5s): Workspace & Project Captains
  // ---------------------------------------------------------------------------
  await sleepUntil(page, segStartMs, 300);
  await showCaption(
    page,
    "WORKSPACE & PROJECT CAPTAINS",
    profile.isMobile
      ? "One chat to orchestrate every project & Project Captain."
      : "One chat to orchestrate every project — and coordinate Project Captains behind the scenes.",
    chatCaptionBottom,
  );

  // 3.0s rel (16.5s global): Open Captain selector dropdown
  await sleepUntil(page, segStartMs, 3000);
  const switcherBtn = page.locator('[data-testid="simple-captain-switcher"]');
  if (await switcherBtn.isVisible().catch(() => false)) {
    await switcherBtn.click();
    await clearHover(page);
    await page
      .waitForSelector('[data-testid="simple-captain-switcher-menu"]', { timeout: 4000 })
      .catch(() => {});
  }

  // 7.3s rel (20.8s global): Close switcher menu cleanly
  await sleepUntil(page, segStartMs, 7300);
  await page.keyboard.press("Escape");

  // ---------------------------------------------------------------------------
  // ACT 4 (rel 8.0s - 18.0s | global 21.5s - 31.5s): Clean Mission Control Board
  // ---------------------------------------------------------------------------
  await sleepUntil(page, segStartMs, 8000);
  const missionControlTab = page.locator('[data-testid="simple-view-mission-control"]');
  await missionControlTab.click();
  await clearHover(page);
  await page.waitForTimeout(250);

  const boardToggle = page.locator('[data-testid="mc-layout-toggle-board"]');
  if (await boardToggle.isVisible().catch(() => false)) {
    const pressed = await boardToggle.getAttribute("aria-pressed");
    if (pressed !== "true") {
      await boardToggle.click();
      await clearHover(page);
    }
  }
  await page.waitForSelector('[data-testid="mc-kanban-board"]', { timeout: 6000 }).catch(() => {});

  // 8.3s rel (21.8s global): Mission Control caption
  await sleepUntil(page, segStartMs, 8300);
  await showCaption(
    page,
    "MISSION CONTROL",
    profile.isMobile
      ? "Track every workstream live on Mission Control."
      : "Track every workstream live on the Mission Control Board.",
    boardCaptionBottom,
  );

  // 13.1s rel (26.6s global): Live Kanban Pipeline caption + gentle scroll
  await sleepUntil(page, segStartMs, 13100);
  await showCaption(
    page,
    "LIVE KANBAN PIPELINE",
    profile.isMobile
      ? "Queued → In Progress → Ready → Done at a glance."
      : "Queued → In Progress → Ready → Done, all at a glance.",
    boardCaptionBottom,
  );

  if (profile.isMobile) {
    // Smoothly scroll down so Ready & Done columns (with Merged & Done pills) come into view
    await page.evaluate(async () => {
      const candidates = Array.from(
        document.querySelectorAll('[data-testid="mc-kanban-board"], main, [class*="overflow-y-auto"]'),
      );
      const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 80);
      if (!scroller) return;
      const target = Math.min(scroller.scrollHeight - scroller.clientHeight, 1080);
      const start = scroller.scrollTop;
      const startTime = performance.now();
      await new Promise((resolve) => {
        function step(now) {
          const t = Math.min(1, (now - startTime) / 2500);
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          scroller.scrollTop = start + (target - start) * eased;
          if (t < 1) requestAnimationFrame(step);
          else resolve();
        }
        requestAnimationFrame(step);
      });
    });
  } else {
    // Gently pan horizontally if the Kanban board overflows, otherwise hold cleanly
    const hasHorizOverflow = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="mc-kanban-board"]');
      return Boolean(el && el.scrollWidth > el.clientWidth + 24);
    });
    if (hasHorizOverflow) {
      await smoothScrollContainer(page, '[data-testid="mc-kanban-board"]', {
        left: 220,
        durationMs: 1600,
      });
      await sleepUntil(page, segStartMs, 16000);
      await smoothScrollContainer(page, '[data-testid="mc-kanban-board"]', {
        left: 0,
        durationMs: 1300,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // ACT 5 (rel 18.0s - 24.5s | global 31.5s - 38.0s): Best of Both Worlds & Outro
  // ---------------------------------------------------------------------------
  await sleepUntil(page, segStartMs, 18000);
  const chatTab = page.locator('[data-testid="simple-view-chat"]');
  if (await chatTab.isVisible().catch(() => false)) {
    await chatTab.click();
    await clearHover(page);
  }

  // 18.3s rel (31.8s global): Best of Both Worlds caption
  await sleepUntil(page, segStartMs, 18300);
  await showCaption(
    page,
    "BEST OF BOTH WORLDS",
    profile.isMobile
      ? "Full power when you need it. Pure calm when you don't."
      : "Full power in Advanced Mode whenever you need it. Calm in Simple Mode when you don't.",
    chatCaptionBottom,
  );

  // 18.6s rel (32.1s global): Quick toggle to Advanced Mode
  await sleepUntil(page, segStartMs, 18600);
  if (profile.isMobile) {
    await page.locator('[data-testid="ui-mode-toggle-mobile"]').click().catch(() => {});
  } else {
    await page.locator('[data-testid="ui-mode-advanced"]').click().catch(() => {});
  }
  await clearHover(page);

  // 20.0s rel (33.5s global): Return crisply to Simple Mode
  await sleepUntil(page, segStartMs, 20000);
  if (profile.isMobile) {
    await page.locator('[data-testid="ui-mode-toggle-mobile"]').click().catch(() => {});
  } else {
    await page.locator('[data-testid="ui-mode-simple"]').click().catch(() => {});
  }
  await clearHover(page);

  // 21.9s rel (35.4s global): Closing brand caption
  await sleepUntil(page, segStartMs, 21900);
  await showCaption(page, "HELIX", "Helix — Ship calmer.", chatCaptionBottom);

  // Hold through 24.5s + 0.8s cushion so ffmpeg -t 24.5 has plenty of frames
  await sleepUntil(page, segStartMs, 25300);

  const video = page.video();
  await context.close();
  const rawWebmPath = await video.path();

  return { rawWebmPath, trimStartSec, afterPngPath };
}

/**
 * Compute exact wipe state for a given local timestamp tSec in [0, 7.0] (global 6.5s - 13.5s).
 * Guarantees:
 *  - tLocal = 0.0s (6.5s global): x = 1.00, uiAlpha = 0 (seamless match with Act 1 end)
 *  - tLocal = 1.4s (7.9s global): x ≈ 0.75 (25% wiped)
 *  - tLocal = 2.3s (8.8s global): x = 0.5000 (EXACT 50% center-cross — locked to music!)
 *  - tLocal = 3.2s (9.7s global): x ≈ 0.25 (75% wiped)
 *  - tLocal = 4.1s-4.9s (10.6s-11.4s): subtle back-peek 0.08 -> 0.28
 *  - tLocal = 4.9s-6.1s (11.4s-12.6s): final settle 0.28 -> 0.00
 *  - tLocal = 6.1s-6.6s (12.6s-13.1s): divider, handle & labels fade out
 *  - tLocal = 7.0s (13.5s global): x = 0.00, uiAlpha = 0 (seamless match with Act 3 start)
 */
function evaluateWipeFrame(tLocal) {
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const smoothstep = (u) => {
    const t = clamp(u, 0, 1);
    return t * t * (3 - 2 * t);
  };
  const easeOutCubic = (u) => 1 - Math.pow(1 - clamp(u, 0, 1), 3);
  const easeInOutSine = (u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1));

  let x = 1.0;
  let uiAlpha = 0.0;

  if (tLocal < 0.5) {
    // 6.5s - 7.0s: Fade in divider/handle/labels while gently entering from 100% -> 92%
    const u = tLocal / 0.5;
    uiAlpha = smoothstep(u);
    x = 1.0 - 0.08 * easeOutCubic(u);
  } else if (tLocal < 4.1) {
    // 7.0s - 10.6s (3.6s): Primary smooth sweep 92% -> 8%, hitting EXACT 50.0% at tLocal = 2.3s (8.8s global)
    const u = (tLocal - 0.5) / 3.6;
    const eased = 0.5 * easeInOutSine(u) + 0.5 * u;
    x = 0.92 - 0.84 * eased;
    uiAlpha = 1.0;
  } else if (tLocal < 4.9) {
    // 10.6s - 11.4s (0.8s): Subtle interactive back-peek 8% -> 28%
    const u = (tLocal - 4.1) / 0.8;
    x = 0.08 + 0.20 * easeInOutSine(u);
    uiAlpha = 1.0;
  } else if (tLocal < 6.1) {
    // 11.4s - 12.6s (1.2s): Final ease-out settle 28% -> 0%
    const u = (tLocal - 4.9) / 1.2;
    x = 0.28 * (1 - easeOutCubic(u));
    uiAlpha = 1.0;
  } else if (tLocal < 6.6) {
    // 12.6s - 13.1s (0.5s): Fade out divider, handle, and corner labels cleanly
    const u = (tLocal - 6.1) / 0.5;
    x = 0.0;
    uiAlpha = 1.0 - smoothstep(u);
  } else {
    // 13.1s - 13.5s (0.4s): Clean 100% Simple Mode hold
    x = 0.0;
    uiAlpha = 0.0;
  }

  // Caption visible 7.0s - 13.2s (tLocal 0.5s - 6.7s) with crisp 0.35s fade-in/out
  let captionAlpha = 0.0;
  if (tLocal >= 0.5 && tLocal <= 6.7) {
    if (tLocal < 0.85) {
      captionAlpha = smoothstep((tLocal - 0.5) / 0.35);
    } else if (tLocal > 6.35) {
      captionAlpha = 1.0 - smoothstep((tLocal - 6.35) / 0.35);
    } else {
      captionAlpha = 1.0;
    }
  }

  // Subtle glow bloom as divider crosses center (tLocal = 2.3s = 8.8s global)
  const distFromCenter = Math.abs(tLocal - 2.3);
  const centerGlow = clamp(1 - distFromCenter / 0.9, 0, 1);
  const bloom = centerGlow * centerGlow;

  // Hide corner badges gracefully when divider approaches their edge so they never collide
  const advLabelAlpha = uiAlpha * smoothstep((x - 0.08) / 0.14);
  const simpleLabelAlpha = uiAlpha * smoothstep((0.92 - x) / 0.14);

  return { x, uiAlpha, captionAlpha, bloom, advLabelAlpha, simpleLabelAlpha };
}

/**
 * Deterministically render Act 2 (210 frames @ 30fps = 7.000s) at native output
 * resolution (1920x1080 or 1080x1920) via a Playwright HTML/CSS compositor piped
 * directly to ffmpeg. 100% tear-free, crisp anti-aliased graphics & frosted glass.
 */
async function renderAct2WipeSegment({
  browser,
  profile,
  beforePngPath,
  afterPngPath,
  outputSegmentPath,
}) {
  const { outputWidth: W, outputHeight: H, isMobile } = profile;
  const totalFrames = Math.round(ACT2_DURATION_SEC * FPS); // 210 frames

  const beforeDataUri = `data:image/png;base64,${fs.readFileSync(beforePngPath).toString("base64")}`;
  const afterDataUri = `data:image/png;base64,${fs.readFileSync(afterPngPath).toString("base64")}`;

  // Match caption proportions cleanly to the scaled viewport (1.2x desktop, 2.0x mobile)
  const uiScale = W / profile.viewport.width;
  const handleSize = isMobile ? 84 : 64;
  const handleTopPct = 46;
  const labelTop = isMobile ? 120 : 62;
  const labelSide = isMobile ? 36 : 36;
  const captionBottom = isMobile ? Math.round(104 * uiScale) : Math.round(132 * uiScale);

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${W}px;
    height: ${H}px;
    overflow: hidden;
    background: #090d16;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    position: relative;
    width: ${W}px;
    height: ${H}px;
    overflow: hidden;
  }
  .layer {
    position: absolute;
    inset: 0;
    width: ${W}px;
    height: ${H}px;
    object-fit: fill;
    user-select: none;
  }
  #layer-advanced {
    clip-path: inset(0 0% 0 0);
  }
  #divider-wrap {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 100%;
    width: 0;
    z-index: 20;
    opacity: 0;
    pointer-events: none;
  }
  .divider-aura {
    position: absolute;
    top: 0;
    bottom: 0;
    left: -18px;
    width: 36px;
    background: linear-gradient(
      90deg,
      rgba(34, 211, 238, 0) 0%,
      rgba(34, 211, 238, 0.28) 44%,
      rgba(255, 255, 255, 0.55) 50%,
      rgba(34, 211, 238, 0.28) 56%,
      rgba(34, 211, 238, 0) 100%
    );
    filter: blur(4px);
  }
  .divider-line {
    position: absolute;
    top: 0;
    bottom: 0;
    left: -1.5px;
    width: 3px;
    background: linear-gradient(
      180deg,
      rgba(103, 232, 249, 0.85) 0%,
      rgba(255, 255, 255, 0.98) 46%,
      rgba(103, 232, 249, 0.85) 100%
    );
    box-shadow:
      0 0 14px rgba(34, 211, 238, 0.95),
      0 0 32px rgba(56, 189, 248, 0.65);
  }
  #handle-pill {
    position: absolute;
    top: ${handleTopPct}%;
    left: 0;
    width: ${handleSize}px;
    height: ${handleSize}px;
    transform: translate(-50%, -50%);
    border-radius: 9999px;
    background: rgba(10, 16, 28, 0.86);
    backdrop-filter: blur(18px) saturate(180%);
    -webkit-backdrop-filter: blur(18px) saturate(180%);
    border: 2px solid rgba(165, 243, 252, 0.92);
    box-shadow:
      0 10px 30px rgba(0, 0, 0, 0.6),
      0 0 22px rgba(34, 211, 238, 0.72),
      0 0 0 1px rgba(255, 255, 255, 0.25) inset;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: ${isMobile ? 10 : 8}px;
    color: #f0fdfa;
  }
  .handle-arrow {
    width: ${isMobile ? 14 : 11}px;
    height: ${isMobile ? 14 : 11}px;
    fill: #e0f2fe;
    filter: drop-shadow(0 0 6px rgba(34, 211, 238, 0.85));
  }
  .corner-badge {
    position: absolute;
    top: ${labelTop}px;
    z-index: 25;
    display: inline-flex;
    align-items: center;
    gap: ${isMobile ? 12 : 9}px;
    padding: ${isMobile ? "14px 24px" : "10px 18px"};
    border-radius: 9999px;
    background: rgba(10, 14, 24, 0.82);
    backdrop-filter: blur(16px) saturate(165%);
    -webkit-backdrop-filter: blur(16px) saturate(165%);
    border: 1px solid rgba(148, 163, 184, 0.30);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.45);
    color: #f8fafc;
    font-size: ${isMobile ? 22 : 16}px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    opacity: 0;
  }
  #badge-advanced {
    left: ${labelSide}px;
  }
  #badge-simple {
    right: ${labelSide}px;
    border-color: rgba(34, 211, 238, 0.45);
    box-shadow:
      0 12px 28px rgba(0, 0, 0, 0.45),
      0 0 18px rgba(34, 211, 238, 0.22);
  }
  .badge-dot {
    width: ${isMobile ? 11 : 8}px;
    height: ${isMobile ? 11 : 8}px;
    border-radius: 9999px;
  }
  .dot-adv {
    background: #fb923c;
    box-shadow: 0 0 10px rgba(251, 146, 60, 0.9);
  }
  .dot-simple {
    background: #22d3ee;
    box-shadow: 0 0 12px rgba(34, 211, 238, 0.95);
  }
  #wipe-caption {
    position: absolute;
    left: 50%;
    bottom: ${captionBottom}px;
    transform: translateX(-50%) translateY(10px);
    z-index: 30;
    opacity: 0;
    max-width: ${isMobile ? `${W - 48}px` : `${Math.round(820 * uiScale)}px`};
    width: ${isMobile ? `${W - 48}px` : "auto"};
  }
  .wipe-caption-pill {
    display: flex;
    flex-direction: column;
    align-items: ${isMobile ? "flex-start" : "center"};
    gap: ${Math.round((isMobile ? 4 : 5) * uiScale)}px;
    padding: ${Math.round((isMobile ? 10 : 12) * uiScale)}px ${Math.round((isMobile ? 14 : 24) * uiScale)}px;
    border-radius: ${Math.round((isMobile ? 14 : 16) * uiScale)}px;
    background: rgba(10, 14, 24, 0.88);
    backdrop-filter: blur(${Math.round(18 * uiScale)}px) saturate(170%);
    -webkit-backdrop-filter: blur(${Math.round(18 * uiScale)}px) saturate(170%);
    border: 1px solid rgba(148, 163, 184, 0.26);
    box-shadow:
      0 18px 46px rgba(0, 0, 0, 0.54),
      0 0 0 1px rgba(56, 189, 248, 0.22) inset;
    text-align: ${isMobile ? "left" : "center"};
  }
  .wipe-caption-tag {
    display: inline-flex;
    align-items: center;
    gap: ${Math.round(6 * uiScale)}px;
    font-size: ${Math.round((isMobile ? 10 : 11) * uiScale)}px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: #7dd3fc;
    line-height: 1.2;
  }
  .wipe-caption-dot {
    width: ${Math.round(6 * uiScale)}px;
    height: ${Math.round(6 * uiScale)}px;
    border-radius: 9999px;
    background: #22d3ee;
    box-shadow: 0 0 12px rgba(34, 211, 238, 0.95);
  }
  .wipe-caption-text {
    font-size: ${Math.round((isMobile ? 13.5 : 17) * uiScale)}px;
    font-weight: 600;
    line-height: 1.35;
    letter-spacing: -0.01em;
    color: #f8fafc;
    text-wrap: balance;
  }
</style>
</head>
<body>
  <div class="stage">
    <img id="layer-simple" class="layer" src="${afterDataUri}" alt="Simple Mode" />
    <img id="layer-advanced" class="layer" src="${beforeDataUri}" alt="Advanced Mode" />

    <div id="badge-advanced" class="corner-badge">
      <span class="badge-dot dot-adv"></span>
      <span>Advanced</span>
    </div>
    <div id="badge-simple" class="corner-badge">
      <span class="badge-dot dot-simple"></span>
      <span>Simple</span>
    </div>

    <div id="divider-wrap">
      <div id="divider-aura" class="divider-aura"></div>
      <div class="divider-line"></div>
      <div id="handle-pill">
        <svg class="handle-arrow" viewBox="0 0 12 12"><polygon points="9,1.5 2.5,6 9,10.5"/></svg>
        <svg class="handle-arrow" viewBox="0 0 12 12"><polygon points="3,1.5 9.5,6 3,10.5"/></svg>
      </div>
    </div>

    <div id="wipe-caption">
      <div class="wipe-caption-pill">
        <div class="wipe-caption-tag">
          <span class="wipe-caption-dot"></span>
          <span>ONE CLICK · PURE CALM</span>
        </div>
        <div class="wipe-caption-text">One click. Pure calm. Meet the Helix Captain.</div>
      </div>
    </div>
  </div>
  <script>
    window.__setWipeState = ({ x, uiAlpha, captionAlpha, bloom, advLabelAlpha, simpleLabelAlpha }) => {
      const adv = document.getElementById("layer-advanced");
      const divider = document.getElementById("divider-wrap");
      const aura = document.getElementById("divider-aura");
      const handle = document.getElementById("handle-pill");
      const badgeAdv = document.getElementById("badge-advanced");
      const badgeSimple = document.getElementById("badge-simple");
      const caption = document.getElementById("wipe-caption");

      const xPct = (x * 100).toFixed(4);
      const rightClipPct = ((1 - x) * 100).toFixed(4);
      adv.style.clipPath = "inset(0 " + rightClipPct + "% 0 0)";

      divider.style.left = xPct + "%";
      divider.style.opacity = uiAlpha.toFixed(4);

      const auraOpacity = (0.72 + 0.28 * bloom).toFixed(4);
      aura.style.opacity = auraOpacity;
      const handleScale = (1 + 0.06 * bloom).toFixed(4);
      handle.style.transform = "translate(-50%, -50%) scale(" + handleScale + ")";
      handle.style.boxShadow =
        "0 10px 30px rgba(0,0,0,0.6), 0 0 " +
        Math.round(22 + 24 * bloom) +
        "px rgba(34,211,238," +
        (0.72 + 0.25 * bloom).toFixed(2) +
        "), 0 0 0 1px rgba(255,255,255,0.28) inset";

      badgeAdv.style.opacity = advLabelAlpha.toFixed(4);
      badgeSimple.style.opacity = simpleLabelAlpha.toFixed(4);

      caption.style.opacity = captionAlpha.toFixed(4);
      const yShift = ((1 - captionAlpha) * 12).toFixed(2);
      caption.style.transform = "translateX(-50%) translateY(" + yShift + "px)";
    };
  </script>
</body>
</html>`;

  const context = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 1,
    colorScheme: "dark",
  });
  const page = await context.newPage();
  await page.setContent(html, { waitUntil: "load" });

  // Spawn ffmpeg to receive PNG frames via stdin and write a crisp 30fps Act 2 MP4 segment
  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-framerate",
      String(FPS),
      "-i",
      "-",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "16",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(FPS),
      outputSegmentPath,
    ],
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
  );

  let ffmpegStderr = "";
  ffmpeg.stderr.on("data", (chunk) => {
    ffmpegStderr += chunk.toString("utf-8");
  });

  const ffmpegExitPromise = new Promise((resolve, reject) => {
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg Act 2 compositor failed (code ${code}):\n${ffmpegStderr}`));
    });
  });

  try {
    for (let f = 0; f < totalFrames; f++) {
      const tLocal = f / FPS;
      const state = evaluateWipeFrame(tLocal);
      await page.evaluate((s) => window.__setWipeState(s), state);
      const pngBuf = await page.screenshot({ type: "png" });
      if (!ffmpeg.stdin.write(pngBuf)) {
        await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
      }
    }
    ffmpeg.stdin.end();
    await ffmpegExitPromise;
  } finally {
    await context.close();
  }
}

/**
 * Normalize & trim a recorded WebM segment to exact duration, 30fps, target WxH.
 */
function normalizeWebmSegment({ inputWebm, trimStartSec, durationSec, width, height, outputPath }) {
  const args = [
    "-y",
    "-ss",
    trimStartSec.toFixed(3),
    "-i",
    inputWebm,
    "-t",
    durationSec.toFixed(3),
    "-vf",
    `fps=${FPS},scale=${width}:${height}:flags=lanczos,setsar=1`,
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
    "-an",
    outputPath,
  ];
  const res = spawnSync("ffmpeg", args, { encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg segment normalization failed:\n${res.stderr}`);
  }
}

/**
 * Probe media duration in seconds using ffprobe.
 */
function probeDurationSeconds(filePath) {
  const res = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { encoding: "utf-8" },
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  }
  const dur = parseFloat(res.stdout.trim());
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`Could not determine valid duration for ${filePath}`);
  }
  return dur;
}

/**
 * Concatenate Act 1 + Act 2 (wipe) + Acts 3-5 into the final 38.0s 30fps H.264 +faststart
 * MP4 and mux the dynamic 2-act soundtrack (or custom audio / silent).
 */
function assembleFinalMp4({
  act1Mp4,
  act2Mp4,
  act345Mp4,
  outputPath,
  width,
  height,
  musicMode,
  tempDir,
}) {
  const concatListPath = path.join(tempDir, `concat-${width}x${height}.txt`);
  const escapeForConcat = (p) => p.replace(/\\/g, "/").replace(/'/g, "'\\''");
  fs.writeFileSync(
    concatListPath,
    [act1Mp4, act2Mp4, act345Mp4].map((p) => `file '${escapeForConcat(p)}'`).join("\n") + "\n",
    "utf-8",
  );

  let audioPath = null;
  let loopAudio = false;
  let audioFilter = "";

  if (musicMode === "auto") {
    audioPath = path.join(tempDir, `soundtrack-v2-${width}x${height}.wav`);
    generateAmbientMusic({
      durationSec: TOTAL_DURATION_SEC,
      wipeAtSec: WIPE_CENTER_CROSS_SEC,
      outputPath: audioPath,
    });
    // Track already has smooth 0.6s fade-in, 8.8s wipe crossfade, and 2.6s cosine fade-out
    audioFilter = "volume=-10dB";
  } else if (musicMode !== "none") {
    audioPath = musicMode;
    loopAudio = true;
    const fadeOutStart = Math.max(0.5, TOTAL_DURATION_SEC - 2.6);
    audioFilter = `volume=-14dB,afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.6`;
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });

  const args = ["-y", "-f", "concat", "-safe", "0", "-i", concatListPath];
  if (audioPath) {
    if (loopAudio) {
      args.push("-stream_loop", "-1");
    }
    args.push("-i", audioPath);
  }

  args.push(
    "-vf",
    `fps=${FPS},scale=${width}:${height}:flags=lanczos,setsar=1`,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-t",
    TOTAL_DURATION_SEC.toFixed(3),
  );

  if (audioPath) {
    args.push(
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-af",
      audioFilter,
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
    );
  } else {
    args.push("-an");
  }

  args.push(outputPath);

  const res = spawnSync("ffmpeg", args, { encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg final assembly failed:\n${res.stderr}`);
  }

  return {
    outputPath: path.resolve(outputPath),
    durationSec: probeDurationSeconds(outputPath),
    sizeBytes: fs.statSync(outputPath).size,
  };
}

/**
 * Run the full 5-act capture & assembly pipeline for a single format profile.
 */
async function produceFormatVideo(playwright, baseUrl, profile, opts, tempDir) {
  const browser = await launchChromium(playwright);
  try {
    console.log(`  [1/4] Recording Act 1 (Advanced Mode, ${ACT1_DURATION_SEC}s)...`);
    const act1 = await recordAct1(browser, baseUrl, profile, tempDir);

    console.log(`  [2/4] Recording Acts 3–5 (Simple Mode & Clean Mission Control, ${ACT345_DURATION_SEC}s)...`);
    const act345 = await recordActs345(browser, baseUrl, profile, tempDir);

    const act1Mp4 = path.join(tempDir, `seg-act1-${profile.key}.mp4`);
    const act2Mp4 = path.join(tempDir, `seg-act2-${profile.key}.mp4`);
    const act345Mp4 = path.join(tempDir, `seg-act345-${profile.key}.mp4`);

    console.log(
      `  [3/4] Rendering deterministic 30fps Act 2 split-screen wipe (${ACT2_DURATION_SEC}s, center-cross @ ${WIPE_CENTER_CROSS_SEC}s)...`,
    );
    await renderAct2WipeSegment({
      browser,
      profile,
      beforePngPath: act1.beforePngPath,
      afterPngPath: act345.afterPngPath,
      outputSegmentPath: act2Mp4,
    });

    normalizeWebmSegment({
      inputWebm: act1.rawWebmPath,
      trimStartSec: act1.trimStartSec,
      durationSec: ACT1_DURATION_SEC,
      width: profile.outputWidth,
      height: profile.outputHeight,
      outputPath: act1Mp4,
    });

    normalizeWebmSegment({
      inputWebm: act345.rawWebmPath,
      trimStartSec: act345.trimStartSec,
      durationSec: ACT345_DURATION_SEC,
      width: profile.outputWidth,
      height: profile.outputHeight,
      outputPath: act345Mp4,
    });

    const fileName = profile.key === "desktop" ? opts.desktopName : opts.mobileName;
    const outPath = path.resolve(opts.outDir, fileName);

    console.log(`  [4/4] Assembling final MP4 (music=${opts.music}) -> ${outPath}`);
    const encoded = assembleFinalMp4({
      act1Mp4,
      act2Mp4,
      act345Mp4,
      outputPath: outPath,
      width: profile.outputWidth,
      height: profile.outputHeight,
      musicMode: opts.music,
      tempDir,
    });

    return { format: profile.key, ...encoded };
  } finally {
    await browser.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(
      `Missing built frontend at ${DIST_INDEX}.\nRun \`npm run build\` first, then re-run this script.`,
    );
  }

  assertBinary("ffmpeg");
  assertBinary("ffprobe");
  const playwright = await loadPlaywright();

  const profiles =
    opts.format === "both"
      ? [FORMAT_PROFILES.desktop, FORMAT_PROFILES.mobile]
      : [FORMAT_PROFILES[opts.format]];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-demo-video-v2-"));
  const baseUrl = `http://127.0.0.1:${opts.port}`;
  let qaServer = null;

  const cleanup = async () => {
    await stopQaServer(qaServer);
    if (!opts.keepTemp) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } else {
      console.log(`Kept temp artifacts in: ${tempDir}`);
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
    console.log(`Starting seeded qa:serve on ${baseUrl}...`);
    qaServer = await startQaServer(opts.port);

    const results = [];
    for (const profile of profiles) {
      console.log(
        `\nBuilding ${profile.key} demo v2 (${profile.outputWidth}x${profile.outputHeight}, ${TOTAL_DURATION_SEC.toFixed(1)}s @ ${FPS}fps)...`,
      );
      const res = await produceFormatVideo(playwright, baseUrl, profile, opts, tempDir);
      results.push(res);
    }

    console.log("\nDone! Rendered Helix Captain v2 demo video(s):");
    for (const r of results) {
      const mb = (r.sizeBytes / (1024 * 1024)).toFixed(2);
      console.log(`  - [${r.format}] ${r.outputPath} (${r.durationSec.toFixed(2)}s, ${mb} MB)`);
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
