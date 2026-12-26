#!/usr/bin/env node
/**
 * Helix Captain Demo Video Generator
 *
 * Records crisp 16:9 desktop (1920x1080) and/or 9:16 mobile (1080x1920)
 * release demo videos using `qa:serve` + Playwright + ffmpeg, complete with:
 *  - Timed frosted-glass explanatory caption overlays
 *  - Warm royalty-free ambient music (--music auto) or custom audio (--music <path>)
 *  - Smooth 3-scene Captain walkthrough:
 *      1. Simple Mode & Workspace/Project Captains
 *      2. Mission Control Kanban Board (Queued -> In Progress -> Ready -> Done)
 *      3. Simple -> Advanced Mode with CAPTAINS sidebar & Active Workstreams drawer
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
Helix Captain Demo Video Generator

Usage:
  node scripts/demo-video/record-captain-demo.mjs [options]

Options:
  --format <desktop|mobile|both>   Output format(s) to record (default: both)
  --music <auto|none|path>         Background music mode or path to audio file (default: auto)
  --out-dir <dir>                  Output directory for MP4s (default: current working directory)
  --desktop-name <file.mp4>        Desktop MP4 filename (default: helix-captain-demo.mp4)
  --mobile-name <file.mp4>         Mobile MP4 filename (default: helix-captain-demo-mobile.mp4)
  --port <number>                  Port for temporary qa:serve instance (default: 4197)
  --keep-temp                      Keep temporary .webm / .wav artifacts for debugging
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

  // Fallback: check npm's _npx cache so running without modifying package.json works seamlessly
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
 * Inject the frosted-glass caption overlay container and helper API into the page.
 */
async function installCaptionOverlay(page, isMobile) {
  await page.evaluate((mobile) => {
    const existing = document.getElementById("helix-demo-caption-root");
    if (existing) existing.remove();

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
        transition: opacity 360ms cubic-bezier(0.22, 1, 0.36, 1),
                    transform 360ms cubic-bezier(0.22, 1, 0.36, 1),
                    bottom 320ms cubic-bezier(0.22, 1, 0.36, 1);
        max-width: ${mobile ? "calc(100vw - 24px)" : "min(760px, calc(100vw - 64px))"};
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
        padding: ${mobile ? "10px 14px" : "12px 22px"};
        border-radius: ${mobile ? "14px" : "16px"};
        background: rgba(12, 15, 24, 0.86);
        backdrop-filter: blur(16px) saturate(165%);
        -webkit-backdrop-filter: blur(16px) saturate(165%);
        border: 1px solid rgba(148, 163, 184, 0.24);
        box-shadow:
          0 14px 36px rgba(0, 0, 0, 0.48),
          0 0 0 1px rgba(99, 102, 241, 0.22) inset;
        text-align: ${mobile ? "left" : "center"};
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      }
      .helix-demo-caption-tag {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: ${mobile ? "10px" : "11px"};
        font-weight: 700;
        letter-spacing: 0.09em;
        text-transform: uppercase;
        color: #a5b4fc;
        line-height: 1.2;
      }
      .helix-demo-caption-dot {
        width: 6px;
        height: 6px;
        border-radius: 9999px;
        background: #818cf8;
        box-shadow: 0 0 10px rgba(129, 140, 248, 0.9);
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
    root.style.bottom = mobile ? "96px" : "118px";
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
      }, 160);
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

/**
 * Smoothly scroll a scrollable container horizontally or vertically.
 */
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
    // 1. Scan local ms-playwright cache for any installed chromium revision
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

    // 2. Fall back to system Chrome or Edge channels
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
 * Record a single format (desktop or mobile) walkthrough to a raw WebM file.
 */
async function recordWalkthrough(playwright, baseUrl, profile, tempDir) {
  // Always reset mock server to Simple Mode + onboarding completed so each take starts identically
  await setMockUiSettings(baseUrl, {
    uiMode: "simple",
    onboardingCompleted: true,
    captainAutoOpenWorkstreams: false,
  });

  const browser = await launchChromium(playwright);

  const videoDir = path.join(tempDir, `raw-${profile.key}`);
  fs.mkdirSync(videoDir, { recursive: true });

  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    colorScheme: "dark",
    recordVideo: {
      dir: videoDir,
      // Match viewport 1:1 so Playwright records full-bleed with zero gray padding;
      // ffmpeg Lanczos-scales cleanly to the target output dimensions.
      size: { width: profile.viewport.width, height: profile.viewport.height },
    },
  });

  const page = await context.newPage();

  // Pre-seed localStorage so the app boots immediately in dark mode & Mission Control defaults to Board view
  await page.addInitScript(() => {
    try {
      localStorage.setItem("helix_dark_mode", "true");
      localStorage.setItem("helix_mc_layout_mode", "board");
    } catch {
      // ignore
    }
  });

  try {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="simple-mode-bar"]', { timeout: 15000 });
    await page.waitForTimeout(600);

    await installCaptionOverlay(page, profile.isMobile);

    const chatCaptionBottom = profile.isMobile ? 104 : 132;
    const boardCaptionBottom = profile.isMobile ? 24 : 26;
    const advCaptionBottom = profile.isMobile ? 136 : 188;

    // -------------------------------------------------------------------------
    // SCENE 1A (0:00 - 0:05): Simple Mode — Workspace Captain Chat
    // -------------------------------------------------------------------------
    await showCaption(
      page,
      "CAPTAIN · SIMPLE MODE",
      "The Captain has arrived — orchestrate every project from one clean chat.",
      chatCaptionBottom,
    );
    await page.waitForTimeout(4800);

    // -------------------------------------------------------------------------
    // SCENE 1B (0:05 - 0:10): Workspace & Project Captains switcher
    // -------------------------------------------------------------------------
    await showCaption(
      page,
      "CHAIN OF COMMAND",
      "Coordinate Workspace & Project Captains as a chain of command.",
      chatCaptionBottom,
    );
    const switcherBtn = page.locator('[data-testid="simple-captain-switcher"]');
    if (await switcherBtn.isVisible()) {
      await switcherBtn.click();
      await clearHover(page);
      await page.waitForSelector('[data-testid="simple-captain-switcher-menu"]', {
        timeout: 4000,
      }).catch(() => {});
    }
    await page.waitForTimeout(4300);

    // Close the switcher menu cleanly before transitioning to Mission Control
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);

    // -------------------------------------------------------------------------
    // SCENE 2A (0:10 - 0:17): Mission Control Kanban Board
    // -------------------------------------------------------------------------
    const missionControlTab = page.locator('[data-testid="simple-view-mission-control"]');
    await missionControlTab.click();
    await clearHover(page);
    await page.waitForTimeout(500);

    // Ensure the Board (Kanban) layout is active
    const boardToggle = page.locator('[data-testid="mc-layout-toggle-board"]');
    if (await boardToggle.isVisible()) {
      const pressed = await boardToggle.getAttribute("aria-pressed");
      if (pressed !== "true") {
        await boardToggle.click();
        await clearHover(page);
      }
    }
    await page.waitForSelector('[data-testid="mc-kanban-board"]', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(400);

    await showCaption(
      page,
      "MISSION CONTROL",
      "Track every workstream live on the Mission Control Board.",
      boardCaptionBottom,
    );
    await page.waitForTimeout(5600);

    // -------------------------------------------------------------------------
    // SCENE 2B (0:17 - 0:23): Queued -> In Progress -> Ready -> Done
    // -------------------------------------------------------------------------
    await showCaption(
      page,
      "LIVE KANBAN PIPELINE",
      "Queued → In Progress → Ready → Done, all at a glance.",
      boardCaptionBottom,
    );

    if (profile.isMobile) {
      // On 9:16 mobile, smoothly scroll down the Kanban board so Ready & Done columns come into view
      await page.evaluate(async () => {
        const candidates = Array.from(
          document.querySelectorAll('[data-testid="mc-kanban-board"], main, [class*="overflow-y-auto"]'),
        );
        const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 80);
        if (!scroller) return;
        const target = Math.min(scroller.scrollHeight - scroller.clientHeight, 620);
        const start = scroller.scrollTop;
        const startTime = performance.now();
        await new Promise((resolve) => {
          function step(now) {
            const t = Math.min(1, (now - startTime) / 2600);
            const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            scroller.scrollTop = start + (target - start) * eased;
            if (t < 1) requestAnimationFrame(step);
            else resolve();
          }
          requestAnimationFrame(step);
        });
      });
      await page.waitForTimeout(3000);
    } else {
      // On desktop, gently pan horizontally across the Kanban board if it overflows
      await smoothScrollContainer(page, '[data-testid="mc-kanban-board"]', {
        left: 240,
        durationMs: 1800,
      });
      await page.waitForTimeout(2000);
      await smoothScrollContainer(page, '[data-testid="mc-kanban-board"]', {
        left: 0,
        durationMs: 1400,
      });
      await page.waitForTimeout(1000);
    }

    // -------------------------------------------------------------------------
    // SCENE 3A (0:23 - 0:30): Flip Simple Mode -> Advanced Mode in one click
    // -------------------------------------------------------------------------
    const chatTab = page.locator('[data-testid="simple-view-chat"]');
    if (await chatTab.isVisible()) {
      await chatTab.click();
      await clearHover(page);
      await page.waitForTimeout(450);
    }

    await showCaption(
      page,
      "ONE-CLICK MODE SWITCH",
      "Flip from Simple Mode to Advanced Mode anytime in one click.",
      advCaptionBottom,
    );
    await page.waitForTimeout(1400);

    if (profile.isMobile) {
      const mobileToggle = page.locator('[data-testid="ui-mode-toggle-mobile"]');
      await mobileToggle.click();
    } else {
      const advToggle = page.locator('[data-testid="ui-mode-advanced"]');
      await advToggle.click();
    }
    await clearHover(page);
    await page.waitForTimeout(5000);

    // -------------------------------------------------------------------------
    // SCENE 3B (0:30 - 0:36): Dedicated CAPTAINS sidebar & live Workstreams drawer
    // -------------------------------------------------------------------------
    await showCaption(
      page,
      "ADVANCED MODE",
      "Dedicated CAPTAINS sidebar & live workstreams — stay focused on shipping.",
      advCaptionBottom,
    );

    // Open Active Workstreams drawer in the active Captain session
    const workstreamsToggle = page.locator('[data-testid="captain-workstreams-toggle"]');
    if (await workstreamsToggle.isVisible()) {
      await workstreamsToggle.click();
      await clearHover(page);
      await page.waitForTimeout(profile.isMobile ? 2200 : 5400);
    } else {
      await page.waitForTimeout(profile.isMobile ? 2200 : 5400);
    }

    // On mobile, also briefly slide open the dedicated CAPTAINS sidebar drawer so viewers see it
    if (profile.isMobile) {
      const sidebarToggle = page.locator('button[aria-label="Toggle sidebar"]');
      if (await sidebarToggle.isVisible()) {
        await sidebarToggle.click();
        await clearHover(page);
        await page.waitForTimeout(3200);
      } else {
        await page.waitForTimeout(3200);
      }
    }

    // Smoothly fade caption out for a clean ending hold
    await showCaption(page, "", "", advCaptionBottom);
    await page.waitForTimeout(900);

    const video = page.video();
    await context.close();
    const rawWebmPath = await video.path();
    return rawWebmPath;
  } finally {
    await browser.close();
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
 * Transcode WebM to crisp H.264 MP4 and optionally mux ambient or custom audio.
 */
function encodeFinalMp4({ rawWebmPath, outputPath, width, height, musicMode, tempDir }) {
  const durationSec = probeDurationSeconds(rawWebmPath);
  const fadeOutStart = Math.max(0.5, durationSec - 2.2);

  let audioPath = null;
  let loopAudio = false;

  if (musicMode === "auto") {
    audioPath = path.join(tempDir, `ambient-${width}x${height}.wav`);
    generateAmbientMusic({
      durationSec: Math.ceil(durationSec) + 2,
      outputPath: audioPath,
    });
  } else if (musicMode !== "none") {
    audioPath = musicMode;
    loopAudio = true;
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });

  const args = ["-y", "-i", rawWebmPath];
  if (audioPath) {
    if (loopAudio) {
      args.push("-stream_loop", "-1");
    }
    args.push("-i", audioPath);
  }

  // Exact resolution + Lanczos scaling + universal yuv420p compatibility
  args.push(
    "-vf",
    `scale=${width}:${height}:flags=lanczos,fps=30`,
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
  );

  if (audioPath) {
    const audioFilter = `volume=-14dB,afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.2`;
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
    throw new Error(`ffmpeg failed:\n${res.stderr}`);
  }

  return {
    outputPath: path.resolve(outputPath),
    durationSec: probeDurationSeconds(outputPath),
    sizeBytes: fs.statSync(outputPath).size,
  };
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

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-demo-video-"));
  const baseUrl = `http://127.0.0.1:${opts.port}`;
  let qaServer = null;

  const cleanup = async () => {
    await stopQaServer(qaServer);
    if (!opts.keepTemp) {
      fs.rmSync(tempDir, { recursive: true, force: true });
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
      const fileName =
        profile.key === "desktop" ? opts.desktopName : opts.mobileName;
      const outPath = path.resolve(opts.outDir, fileName);

      console.log(
        `\nRecording ${profile.key} demo (${profile.outputWidth}x${profile.outputHeight})...`,
      );
      const rawWebm = await recordWalkthrough(playwright, baseUrl, profile, tempDir);

      console.log(
        `Encoding MP4 with music=${opts.music} -> ${outPath}`,
      );
      const encoded = encodeFinalMp4({
        rawWebmPath: rawWebm,
        outputPath: outPath,
        width: profile.outputWidth,
        height: profile.outputHeight,
        musicMode: opts.music,
        tempDir,
      });
      results.push({ format: profile.key, ...encoded });
    }

    console.log("\nDone! Rendered Helix Captain demo video(s):");
    for (const r of results) {
      const mb = (r.sizeBytes / (1024 * 1024)).toFixed(2);
      console.log(
        `  - [${r.format}] ${r.outputPath} (${r.durationSec.toFixed(1)}s, ${mb} MB)`,
      );
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
