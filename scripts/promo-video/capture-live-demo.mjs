#!/usr/bin/env node
/**
 * Helix Live Promo Capture
 *
 * Zero-dependency live UI capture for Helix promo videos:
 *   - resolves requested views or flow ids through the live flow registry
 *     (`scripts/promo-video/live-demo-flows.mjs`)
 *   - launches the built frontend against the seeded QA mock scenario for each
 *     flow (or an existing app URL with `--url`)
 *   - drives real interaction sessions through headless Chrome/Edge CDP
 *     (Input.dispatchMouseEvent / Input.insertText / Input.dispatchKeyEvent)
 *     with a synthetic cursor and click-ripple overlay injected into the page
 *   - records real frames with `Page.startScreencast`, acknowledges every
 *     screencast frame, and turns the wall-clock timeline into a constant-fps
 *     1920x1080 H.264 clip per flow
 *   - writes per-flow capture manifests with milestones and suggested trims,
 *     extracts representative still frames plus a contact sheet for planner
 *     review, and writes a combined `manifest.json`
 *
 * Usage:
 *   node scripts/promo-video/capture-live-demo.mjs --out <dir>
 *     [--plan <capture-plan.json>] [--flows-module <custom-flows.mjs>]
 *     [--views "Chat, Captain, Mission Control"]
 *     [--flow context-switch] [--all] [--list-flows] [--json]
 *     [--theme dark|light] [--scenario <name>]
 *     [--url <http://host:port>] [--viewport 1440x900]
 *     [--device-scale-factor 1.2] [--fps 30] [--pace 1]
 *     [--no-stills] [--browser <path>]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIVE_CAPTURE_MODE_POLICY,
  computeSuggestedTrim,
  createLiveFlowRegistry,
  formatFlowListing,
  getFlowModePlan,
  getLiveFlow,
  getPlanUnsupported,
  loadFlowsModule,
  resolvePlanFlows,
  validateCapturePlan,
} from "./live-demo-flows.mjs";
import { createLiveDriver } from "./live-driver.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const MOCK_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts", "qa-mock-server.mjs");

export const DEFAULT_FPS = 30;
export const DEFAULT_VIEWPORT_WIDTH = 1440;
export const DEFAULT_VIEWPORT_HEIGHT = 900;
export const DEFAULT_DEVICE_SCALE_FACTOR = 1.2;
export const OUTPUT_WIDTH = 1920;
export const OUTPUT_HEIGHT = 1080;
export const LIVE_FLOW = "context-switch";
export const LIVE_CAPTURE_START_MODE = LIVE_CAPTURE_MODE_POLICY.startMode;

/**
 * Deterministic browser seed for every live capture: force Simple mode and
 * onboarding completion before the app boots so the recording always starts in
 * the default Helix experience. Mock scenarios seed the same value server-side.
 */
export function buildBrowserSeedScript(theme = "dark") {
  return `
        try {
          localStorage.removeItem("helix_appearance");
          localStorage.removeItem("helix_custom_themes");
          localStorage.setItem("helix_theme", ${JSON.stringify(theme)});
          localStorage.setItem("helix_settings", ${JSON.stringify(
            JSON.stringify({ uiMode: LIVE_CAPTURE_START_MODE, onboardingCompleted: true }),
          )});
          localStorage.setItem("helix_sidebar_expanded_projects", ${JSON.stringify(JSON.stringify(["proj-1", "proj-2"]))});
          localStorage.setItem("helix_sidebar_captains_expanded", "true");
          localStorage.setItem("helix_sidebar_quick_chats_expanded", "true");
        } catch (e) {}
      `;
}

const CURSOR_OVERLAY_SCRIPT = `
(() => {
  if (window.__helixCursor) return;
  const style = document.createElement("style");
  style.id = "__helix_demo_cursor_style";
  style.textContent = [
    "#__helix_demo_cursor { position: fixed; left: 0; top: 0; width: 22px; height: 22px; margin-left: -11px; margin-top: -11px; border-radius: 9999px; background: rgba(56, 189, 248, 0.94); border: 2px solid #ffffff; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(15, 23, 42, 0.28); z-index: 2147483647; pointer-events: none; transform: scale(1); transition: transform 90ms ease-out, background-color 90ms ease-out; will-change: left, top, transform; }",
    "#__helix_demo_cursor.is-down { transform: scale(0.82); background: rgba(14, 165, 233, 0.98); }",
    ".__helix_demo_ripple { position: fixed; left: 0; top: 0; width: 18px; height: 18px; margin-left: -9px; margin-top: -9px; border-radius: 9999px; border: 3px solid rgba(56, 189, 248, 0.95); background: rgba(56, 189, 248, 0.18); z-index: 2147483646; pointer-events: none; animation: __helix_demo_ripple 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards; }",
    "@keyframes __helix_demo_ripple { 0% { transform: scale(0.55); opacity: 0.95; } 100% { transform: scale(3.4); opacity: 0; } }",
  ].join("\\n");
  document.head.appendChild(style);
  const cursor = document.createElement("div");
  cursor.id = "__helix_demo_cursor";
  document.body.appendChild(cursor);
  let x = 48;
  let y = 200;
  const setPos = (px, py) => {
    x = px;
    y = py;
    cursor.style.left = px + "px";
    cursor.style.top = py + "px";
  };
  const pulse = () => {
    const ripple = document.createElement("div");
    ripple.className = "__helix_demo_ripple";
    ripple.style.left = x + "px";
    ripple.style.top = y + "px";
    document.body.appendChild(ripple);
    setTimeout(() => ripple.remove(), 560);
  };
  const press = () => {
    cursor.classList.add("is-down");
    pulse();
  };
  const release = () => cursor.classList.remove("is-down");
  setPos(x, y);
  window.__helixCursor = {
    setPos,
    press,
    release,
    getPosition: () => ({ x, y }),
  };
})();
`;

/** Print flow metadata as the JSON array consumed by the capture planner. */
export function listLiveFlowsJson(registry = createLiveFlowRegistry([])) {
  return registry.listFlows().map((flow) => ({
    ...flow,
    custom: registry.isCustom(flow.id),
  }));
}

function applyFlowSelections(opts, registry, selectionEntries) {
  const selectedFlowIds = [];
  for (const selection of selectionEntries ?? []) {
    if (selection.type === "flow") {
      for (const part of selection.parts) {
        const flow = registry.getFlow(part);
        if (!flow) {
          throw new Error(
            `Invalid --flow "${part}" (supported: ${registry.flows.map((item) => item.id).join(", ")})`,
          );
        }
        selectedFlowIds.push(flow.id);
      }
    } else if (selection.type === "views") {
      const { flows, unmatched } = registry.resolveFlowsForViews(selection.raw);
      if (unmatched.length > 0) {
        throw new Error(
          `Unknown --views ${unmatched.map((item) => `"${item}"`).join(", ")} (no live flow matches; supported: ${registry.flows.map((item) => item.id).join(", ")})`,
        );
      }
      for (const flow of flows) selectedFlowIds.push(flow.id);
    } else if (selection.type === "all") {
      for (const flow of registry.flows) selectedFlowIds.push(flow.id);
    }
  }
  const deduped = [];
  const seen = new Set();
  for (const flowId of selectedFlowIds) {
    if (seen.has(flowId)) continue;
    seen.add(flowId);
    deduped.push(flowId);
  }
  return deduped;
}

function resolveOptionsAgainstRegistry(opts, registry, { allowDefault = true } = {}) {
  opts.registry = registry;
  if (opts.plan) {
    const entries = resolvePlanFlows(opts.plan, registry);
    opts.planEntries = entries;
    opts.flowEntries = entries;
    opts.flows = entries.map((entry) => entry.flow.id);
    opts.flow = opts.flows[0] ?? null;
    return opts;
  }
  const deduped = applyFlowSelections(opts, registry, opts.flowSelections);
  if (deduped.length === 0 && allowDefault) deduped.push(LIVE_FLOW);
  opts.flows = deduped;
  opts.flow = deduped[0] ?? null;
  opts.planEntries = null;
  opts.flowEntries = deduped.map((flowId) => ({
    flow: registry.getFlow(flowId),
    flowId,
    custom: registry.isCustom(flowId),
  }));
  return opts;
}

/**
 * Load an optional per-run custom flows module and resolve selections/plan
 * against the merged registry. Fails fast before any browser launches.
 */
export async function prepareCaptureOptions(opts) {
  if (opts.registry) return opts;
  const extraFlows = opts.flowsModulePath ? await loadFlowsModule(opts.flowsModulePath) : [];
  const registry = createLiveFlowRegistry(extraFlows);
  return resolveOptionsAgainstRegistry(opts, registry, {
    allowDefault: !opts.listFlows && !opts.help,
  });
}

export function parseArgs(argv) {
  const opts = {
    outDir: path.resolve("live-demo-capture"),
    url: null,
    scenario: null,
    flows: [],
    flow: null,
    views: null,
    unmatchedViews: [],
    theme: "dark",
    width: DEFAULT_VIEWPORT_WIDTH,
    height: DEFAULT_VIEWPORT_HEIGHT,
    deviceScaleFactor: DEFAULT_DEVICE_SCALE_FACTOR,
    fps: DEFAULT_FPS,
    pace: 1,
    browser: process.env.HELIX_BROWSER_PATH || process.env.CHROME_PATH || null,
    stills: true,
    listFlows: false,
    json: false,
    planPath: null,
    plan: null,
    planEntries: null,
    flowsModulePath: null,
    registry: null,
    flowEntries: null,
    flowSelections: [],
    help: false,
    entryMode: LIVE_CAPTURE_START_MODE,
  };
  const flowSelections = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    const nextVal = () => {
      if (eqIdx !== -1) return arg.slice(eqIdx + 1);
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[i];
    };

    switch (flag) {
      case "--out":
        opts.outDir = path.resolve(nextVal());
        break;
      case "--url":
        opts.url = nextVal();
        break;
      case "--scenario":
        opts.scenario = nextVal().trim() || null;
        break;
      case "--flow": {
        const raw = nextVal();
        const parts = raw
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        if (parts.length === 0) {
          throw new Error(`Invalid --flow "${raw}"`);
        }
        flowSelections.push({ type: "flow", parts });
        break;
      }
      case "--views": {
        const raw = nextVal();
        opts.views = raw;
        flowSelections.push({ type: "views", raw });
        break;
      }
      case "--all":
        flowSelections.push({ type: "all" });
        break;
      case "--list-flows":
        opts.listFlows = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--plan": {
        const planPath = path.resolve(nextVal());
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(planPath, "utf-8"));
        } catch (err) {
          throw new Error(
            `Failed to read --plan "${planPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        validateCapturePlan(parsed);
        opts.planPath = planPath;
        opts.plan = parsed;
        break;
      }
      case "--flows-module": {
        const modulePath = path.resolve(nextVal());
        if (!fs.existsSync(modulePath)) {
          throw new Error(`Flows module not found: ${modulePath}`);
        }
        opts.flowsModulePath = modulePath;
        break;
      }
      case "--theme": {
        const value = nextVal().trim().toLowerCase();
        if (value !== "dark" && value !== "light") {
          throw new Error(`Invalid --theme "${value}" (expected dark or light)`);
        }
        opts.theme = value;
        break;
      }
      case "--viewport": {
        const raw = nextVal().toLowerCase();
        const match = /^(\d+)x(\d+)$/.exec(raw);
        if (!match) {
          throw new Error(`Invalid --viewport "${raw}". Expected <width>x<height>, e.g. 1440x900.`);
        }
        opts.width = Number(match[1]);
        opts.height = Number(match[2]);
        if (opts.width < 320 || opts.height < 240) {
          throw new Error(`Viewport ${raw} is too small (minimum 320x240).`);
        }
        break;
      }
      case "--device-scale-factor":
      case "--dsf": {
        const value = Number(nextVal());
        if (!Number.isFinite(value) || value <= 0 || value > 3) {
          throw new Error("Invalid --device-scale-factor (expected a number in (0, 3])");
        }
        opts.deviceScaleFactor = value;
        break;
      }
      case "--fps": {
        const value = Number(nextVal());
        if (!Number.isInteger(value) || value < 10 || value > 60) {
          throw new Error("Invalid --fps (expected an integer 10-60)");
        }
        opts.fps = value;
        break;
      }
      case "--pace": {
        const value = Number(nextVal());
        if (!Number.isFinite(value) || value < 0.25 || value > 3) {
          throw new Error("Invalid --pace (expected a number 0.25-3)");
        }
        opts.pace = value;
        break;
      }
      case "--no-stills":
        opts.stills = false;
        break;
      case "--browser":
        opts.browser = nextVal();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  opts.flowSelections = flowSelections;
  if (opts.json && !opts.listFlows) {
    throw new Error("--json is only supported with --list-flows");
  }
  if (opts.plan && flowSelections.length > 0) {
    throw new Error("--plan cannot be combined with --views, --flow, or --all");
  }
  if (opts.help) {
    opts.flows = [];
    opts.flow = null;
    return opts;
  }
  if (opts.listFlows || opts.flowsModulePath) {
    if (!opts.flowsModulePath) {
      resolveOptionsAgainstRegistry(opts, createLiveFlowRegistry([]), {
        allowDefault: false,
      });
    }
    return opts;
  }
  resolveOptionsAgainstRegistry(opts, createLiveFlowRegistry([]));
  return opts;
}

/**
 * Map raw screencast frames (arriving at variable wall-clock timestamps) onto
 * a constant-fps output timeline. Each output frame picks the newest captured
 * frame at or before its timestamp, holding the previous frame across static
 * pauses and repeating the first frame if the stream starts late.
 */
export function selectFramesForConstantFps({
  frameTimestampsMs,
  startMs,
  durationSeconds,
  fps,
}) {
  if (!Array.isArray(frameTimestampsMs) || frameTimestampsMs.length === 0) {
    throw new Error("selectFramesForConstantFps requires at least one captured frame");
  }
  if (!Number.isFinite(startMs)) {
    throw new Error("selectFramesForConstantFps requires a finite startMs");
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("selectFramesForConstantFps requires a positive durationSeconds");
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("selectFramesForConstantFps requires a positive fps");
  }

  const frames = frameTimestampsMs
    .map((timestampMs, index) => ({ timestampMs, index }))
    .filter((frame) => Number.isFinite(frame.timestampMs))
    .sort((a, b) => a.timestampMs - b.timestampMs || a.index - b.index);
  if (frames.length === 0) {
    throw new Error("selectFramesForConstantFps requires at least one finite frame timestamp");
  }

  const totalFrames = Math.max(1, Math.round(durationSeconds * fps));
  const plan = new Array(totalFrames);
  let cursor = 0;
  let selected = frames[0].index;
  for (let i = 0; i < totalFrames; i += 1) {
    const targetMs = startMs + (i * 1000) / fps;
    while (cursor < frames.length && frames[cursor].timestampMs <= targetMs + 0.5) {
      selected = frames[cursor].index;
      cursor += 1;
    }
    plan[i] = selected;
  }
  return plan;
}

/**
 * Build the capture run plan: one isolated output directory per flow with the
 * flow metadata, scenario, theme, clip path, and per-flow manifest path.
 */
export function planCaptureRuns({
  outDir,
  flowIds = [],
  entries = null,
  theme = "dark",
  scenarioOverride = null,
}) {
  let resolvedEntries = [];
  if (Array.isArray(entries) && entries.length > 0) {
    resolvedEntries = entries;
  } else {
    const list = Array.isArray(flowIds) ? flowIds : [];
    if (list.length === 0) {
      throw new Error("planCaptureRuns requires at least one flow id");
    }
    for (const raw of list) {
      const flow = getLiveFlow(raw);
      if (!flow) throw new Error(`Unknown live flow: ${raw}`);
      resolvedEntries.push({ flow, flowId: flow.id, custom: false });
    }
  }
  if (resolvedEntries.length === 0) {
    throw new Error("planCaptureRuns requires at least one flow id");
  }
  const runs = [];
  const seen = new Set();
  for (const entry of resolvedEntries) {
    const flow = entry?.flow;
    if (!flow) throw new Error(`Unknown live flow: ${entry?.flowId ?? ""}`);
    if (seen.has(flow.id)) continue;
    seen.add(flow.id);
    const runDir = path.join(outDir, flow.slug);
    runs.push({
      flowId: flow.id,
      flow,
      slug: flow.slug,
      view: flow.view,
      scenario: entry.scenario ?? scenarioOverride ?? flow.scenario,
      theme,
      outDir: runDir,
      clipPath: path.join(runDir, "live-clip.mp4"),
      captureManifestPath: path.join(runDir, "capture-manifest.json"),
      entryMode: flow.entryMode,
      modePolicy: getFlowModePlan(flow),
      custom: Boolean(entry.custom),
      pace: entry.pace ?? null,
      trimStartSeconds: entry.trimStartSeconds ?? null,
      trimEndSeconds: entry.trimEndSeconds ?? null,
      label: entry.label ?? null,
      note: entry.note ?? null,
      aliases: entry.aliases ?? null,
    });
  }
  return runs;
}

function printUsage() {
  console.log(`Usage: node scripts/promo-video/capture-live-demo.mjs [options]

Zero-dependency live UI capture (CDP Page.startScreencast + synthetic cursor).

Selection:
  --plan <path>                  JSON capture plan ({ clips: [...] }) captured in
                                 the explicit plan order with per-clip overrides
  --flows-module <path>          ESM module exporting per-run custom flows
                                 (default-export array or named 'flows')
  --views <list>                 Comma-separated requested views/features;
                                 aliases are resolved through the flow registry
  --flow <id[,id...]>            One or more flow ids or aliases
  --all                          Capture every registered live flow
  --list-flows                   Print the available live flows and exit
  --json                         With --list-flows, print flow metadata JSON

Output:
  --out <DIR>                    Root output directory. Each flow writes
                                 <DIR>/<slug>/{live-clip.mp4,capture-manifest.json,
                                 raw-frames/,stills/,contact-sheet.jpg}; the
                                 combined manifest is <DIR>/manifest.json
                                 (default: ./live-demo-capture)
  --theme <dark|light>           App theme for the capture (default: dark)
  --no-stills                    Skip still frames and contact sheets
  --fps <n>                      Output clip frame rate (default: ${DEFAULT_FPS})
  --pace <n>                     Scale pauses and cursor moves (default: 1)

Environment:
  --url <URL>                    Existing app URL (default: spawns qa-mock-server)
  --scenario <NAME>              Override the QA mock scenario for all flows
  --viewport <WxH>               CSS viewport (default: ${DEFAULT_VIEWPORT_WIDTH}x${DEFAULT_VIEWPORT_HEIGHT})
  --device-scale-factor <n>      Device pixel ratio (default: ${DEFAULT_DEVICE_SCALE_FACTOR})
  --browser <PATH>               Explicit Chrome/Edge/Chromium executable
  -h, --help                     Show this help message
`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function findInPath(names) {
  const cmd = process.platform === "win32" ? "where" : "which";
  for (const name of names) {
    const res = spawnSync(cmd, [name], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
      if (first && fs.existsSync(first.trim())) return first.trim();
    }
  }
  return null;
}

function discoverBrowser(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Configured browser path does not exist: ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      localApp ? path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  const fromPath = findInPath(
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"],
  );
  if (fromPath) return fromPath;
  throw new Error("Could not find Chrome, Edge, or Chromium. Pass --browser <path> or set CHROME_PATH.");
}

function startMockServer(scenario) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MOCK_SERVER_SCRIPT, "--port", "0", "--scenario", scenario], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for qa-mock-server.mjs. stderr:\n${stderrBuf}`));
      }
    }, 20_000);
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
      const match = /QA_SERVER_READY\s+(http:\/\/[^\s]+)/.exec(stdoutBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({ child, url: match[1] });
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`qa-mock-server.mjs exited early (code ${code}).\n${stderrBuf || stdoutBuf}`));
      }
    });
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });
  });
}

function launchHeadlessBrowser(browserPath, width, height) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-live-capture-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--mute-audio",
    "--force-color-profile=srgb",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ];
  if (process.platform === "linux" && process.getuid && process.getuid() === 0) {
    args.push("--no-sandbox");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(browserPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderrBuf = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for headless browser DevTools.\n${stderrBuf}`));
      }
    }, 20_000);
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        const parsed = new URL(match[1]);
        resolve({ child, userDataDir, cdpPort: Number(parsed.port), browserWsUrl: match[1] });
      }
    });
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Headless browser exited early (code ${code}).\n${stderrBuf}`));
      }
    });
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id !== undefined) {
        const pending = this.pending.get(msg.id);
        if (pending) {
          this.pending.delete(msg.id);
          if (msg.error) {
            pending.reject(
              new Error(`CDP ${pending.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`),
            );
          } else {
            pending.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const fn of [...listeners]) fn(msg.params || {});
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const [, pending] of this.pending) {
        pending.reject(new Error("CDP WebSocket closed unexpectedly"));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl) {
    if (typeof WebSocket !== "function") {
      return Promise.reject(new Error("Global WebSocket API is required (Node.js 22+ recommended)."));
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve(new CdpClient(ws));
      };
      const onError = (err) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`Failed to connect to CDP WebSocket ${wsUrl}: ${err?.message || err}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
  }

  on(method, handler) {
    let listeners = this.eventListeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.eventListeners.set(method, listeners);
    }
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function fetchPageWsUrl(cdpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  if (!res.ok) throw new Error(`Failed to query CDP /json/list (HTTP ${res.status})`);
  const targets = await res.json();
  const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!page) throw new Error("No inspectable page target found in headless browser.");
  return page.webSocketDebuggerUrl;
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, 1500).unref();
}

async function evaluate(cdp, expression, { awaitPromise = true } = {}) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text ||
      "Page evaluation failed";
    throw new Error(detail);
  }
  return result.result?.value;
}

async function waitForExpression(cdp, expression, { timeoutMs = 12_000, label = "condition" } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(cdp, expression)) return true;
    await sleep(80);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForFirstScreencastFrame(statePromise, timeoutMs = 8000) {
  let timer = null;
  try {
    return await Promise.race([
      statePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Timed out waiting for the first Page.screencastFrame"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function encodeLiveClip({ outDir, frames, startMs, stoppedAtMs, fps }) {
  const durationSeconds = Math.max(0.2, (stoppedAtMs - startMs) / 1000);
  const plan = selectFramesForConstantFps({
    frameTimestampsMs: frames.map((frame) => frame.timestampMs),
    startMs,
    durationSeconds,
    fps,
  });
  const scratchDir = path.join(outDir, "live-frames");
  fs.rmSync(scratchDir, { recursive: true, force: true });
  fs.mkdirSync(scratchDir, { recursive: true });
  let index = 0;
  for (const rawIndex of plan) {
    index += 1;
    const source = frames[rawIndex]?.file;
    if (!source) throw new Error(`Missing raw frame for output frame ${index}`);
    const target = path.join(scratchDir, `frame-${String(index).padStart(6, "0")}.jpg`);
    try {
      fs.linkSync(source, target);
    } catch {
      fs.copyFileSync(source, target);
    }
  }
  const clipPath = path.join(outDir, "live-clip.mp4");
  const res = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-framerate",
      String(fps),
      "-i",
      path.join(scratchDir, "frame-%06d.jpg"),
      "-vf",
      `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=lanczos`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      "-movflags",
      "+faststart",
      "-an",
      clipPath,
    ],
    { encoding: "utf-8" },
  );
  fs.rmSync(scratchDir, { recursive: true, force: true });
  if (res.status !== 0 || !fs.existsSync(clipPath)) {
    throw new Error(`ffmpeg failed to encode live clip: ${res.stderr || res.stdout}`);
  }
  return {
    clipPath,
    outputFrameCount: plan.length,
    durationSeconds: Number((plan.length / fps).toFixed(3)),
  };
}

function probeClip(clipPath) {
  const res = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      clipPath,
    ],
    { encoding: "utf-8" },
  );
  if (res.status !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const video = (parsed.streams || []).find((stream) => stream.codec_type === "video") || {};
    return {
      durationSeconds: parsed.format?.duration ? Number(parsed.format.duration) : null,
      width: video.width ?? null,
      height: video.height ?? null,
      codec: video.codec_name ?? null,
      fps: video.r_frame_rate ?? video.avg_frame_rate ?? null,
      sizeBytes: parsed.format?.size ? Number(parsed.format.size) : null,
    };
  } catch {
    return null;
  }
}

function extractStillsAndContactSheet(clipPath, runDir, trim) {
  const stillsDir = path.join(runDir, "stills");
  fs.rmSync(stillsDir, { recursive: true, force: true });
  fs.mkdirSync(stillsDir, { recursive: true });
  const span = Math.max(0, trim.endSeconds - trim.startSeconds);
  const specs = [
    { label: "opening", fraction: 0.12 },
    { label: "interaction", fraction: 0.38 },
    { label: "result", fraction: 0.66 },
    { label: "final", fraction: 0.9 },
  ];
  const stills = [];
  for (let i = 0; i < specs.length; i += 1) {
    const atSeconds = trim.startSeconds + span * specs[i].fraction;
    const file = path.join(stillsDir, `still-${String(i + 1).padStart(2, "0")}.jpg`);
    const res = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        Math.max(0, atSeconds).toFixed(3),
        "-i",
        clipPath,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        file,
      ],
      { encoding: "utf-8" },
    );
    if (res.status !== 0 || !fs.existsSync(file)) continue;
    stills.push({
      label: specs[i].label,
      atSeconds: Number(atSeconds.toFixed(3)),
      file,
    });
  }

  let contactSheet = null;
  if (stills.length === specs.length) {
    const sheetPath = path.join(runDir, "contact-sheet.jpg");
    const res = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-framerate",
        "1",
        "-i",
        "still-%02d.jpg",
        "-vf",
        "scale=480:-2,tile=2x2",
        "-frames:v",
        "1",
        sheetPath,
      ],
      { cwd: stillsDir, encoding: "utf-8" },
    );
    if (res.status === 0 && fs.existsSync(sheetPath)) {
      contactSheet = sheetPath;
    }
  }
  return { stills, contactSheet };
}

let activeCleanup = null;

async function captureSingleFlow({ run, opts, browserPath }) {
  const flow = run.flow;
  const pace = run.pace ?? opts.pace;
  fs.rmSync(run.outDir, { recursive: true, force: true });
  fs.mkdirSync(run.outDir, { recursive: true });
  const rawDir = path.join(run.outDir, "raw-frames");
  fs.mkdirSync(rawDir, { recursive: true });

  let mockServer = null;
  let browser = null;
  let cdp = null;
  let frameCollector = null;

  const cleanup = () => {
    if (frameCollector) {
      frameCollector.dispose();
      frameCollector = null;
    }
    if (cdp) {
      cdp.close();
      cdp = null;
    }
    if (browser) {
      killChild(browser.child);
      const dir = browser.userDataDir;
      browser = null;
      setTimeout(() => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }, 250);
    }
    if (mockServer) {
      killChild(mockServer.child);
      mockServer = null;
    }
  };
  activeCleanup = cleanup;

  try {
    let targetUrl = opts.url;
    if (!targetUrl) {
      console.log(
        `LIVE_CAPTURE_SERVER flow=${flow.id} scenario=${run.scenario}`,
      );
      mockServer = await startMockServer(run.scenario);
      targetUrl = mockServer.url;
    }
    console.log(`LIVE_CAPTURE_URL ${targetUrl}`);

    browser = await launchHeadlessBrowser(browserPath, opts.width, opts.height);
    const pageWsUrl = await fetchPageWsUrl(browser.cdpPort);
    cdp = await CdpClient.connect(pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: opts.deviceScaleFactor,
      mobile: false,
    });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: run.theme }],
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildBrowserSeedScript(run.theme),
    });

    const loadPromise = cdp.waitForEvent("Page.loadEventFired", 30_000);
    await cdp.send("Page.navigate", { url: targetUrl });
    await loadPromise;
    await waitForExpression(
      cdp,
      `(() => {
        const titleBar = document.querySelector('[data-testid="title-bar"]');
        const wizard = document.querySelector('[data-testid="first-run-wizard-modal"]');
        const nav = document.querySelector('[data-testid="sidebar-workspace-nav"]');
        const session = document.querySelector('[data-session-id]');
        const simpleBar = document.querySelector('[data-testid="simple-mode-bar"]');
        return Boolean(titleBar) && !wizard && (Boolean(nav) || Boolean(session) || Boolean(simpleBar));
      })()`,
      { label: "app shell after load", timeoutMs: 25_000 },
    );
    await sleep(650);

    await evaluate(cdp, CURSOR_OVERLAY_SCRIPT, { awaitPromise: false });
    // Deterministic Simple-mode start: seeded in localStorage/mock scenarios,
    // with a UI fallback toggle if an external backend reports Advanced mode.
    const bootstrapDriver = createLiveDriver(cdp, { pace: 1 });
    await bootstrapDriver.ensureSimpleMode();
    const entryMode = (await bootstrapDriver.isSimpleMode()) ? "simple" : "advanced";
    if (entryMode !== LIVE_CAPTURE_START_MODE) {
      throw new Error(
        `Live capture must start in ${LIVE_CAPTURE_START_MODE} mode (got ${entryMode})`,
      );
    }
    console.log(
      `LIVE_CAPTURE_MODE flow=${flow.id} entry=${entryMode} requiresAdvanced=${Boolean(flow.requiresAdvanced)}`,
    );
    await cdp.send("Page.bringToFront");

    const frames = [];
    let firstFrameResolve;
    const firstFramePromise = new Promise((resolve) => {
      firstFrameResolve = resolve;
    });
    let recordingStartMs = null;
    const tag = `frame-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const offFrame = cdp.on("Page.screencastFrame", (params) => {
      const buffer = Buffer.from(params.data || "", "base64");
      const timestampMs = Date.now();
      const index = frames.length + 1;
      const file = path.join(rawDir, `${tag}-${String(index).padStart(6, "0")}.jpg`);
      fs.writeFileSync(file, buffer);
      frames.push({ file, timestampMs });
      if (recordingStartMs === null) recordingStartMs = timestampMs;
      cdp
        .send("Page.screencastFrameAck", { sessionId: params.sessionId })
        .catch(() => {});
      if (firstFrameResolve) {
        firstFrameResolve(timestampMs);
        firstFrameResolve = null;
      }
    });
    frameCollector = { dispose: offFrame };

    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 90,
      maxWidth: OUTPUT_WIDTH,
      maxHeight: OUTPUT_HEIGHT,
      everyNthFrame: 1,
    });
    await waitForFirstScreencastFrame(firstFramePromise);
    if (recordingStartMs === null) recordingStartMs = frames[0].timestampMs;

    const milestones = [];
    const mark = (name) => {
      const atSeconds = Number(((Date.now() - recordingStartMs) / 1000).toFixed(3));
      milestones.push({ name, atSeconds });
      console.log(`LIVE_CAPTURE_MILESTONE ${name} ${atSeconds.toFixed(2)}s`);
    };

    const driver = createLiveDriver(cdp, { pace, mark });
    console.log(`LIVE_CAPTURE_FLOW ${flow.id} start`);
    await flow.run({ driver, cdp, theme: run.theme, flow });
    const finalMode = (await driver.isSimpleMode()) ? "simple" : "advanced";
    const modePlan = getFlowModePlan(flow);
    if (modePlan.returnsToSimple && finalMode !== "simple") {
      console.warn(
        `LIVE_CAPTURE_MODE_WARN flow=${flow.id} finished in ${finalMode} mode; expected Simple mode unless requiresAdvanced/returnsToSimple says otherwise`,
      );
    }
    const stoppedAtMs = Date.now();
    await cdp.send("Page.stopScreencast").catch(() => {});
    await sleep(200);

    if (frames.length === 0) {
      throw new Error("No screencast frames were captured");
    }
    const encoded = encodeLiveClip({
      outDir: run.outDir,
      frames,
      startMs: recordingStartMs,
      stoppedAtMs,
      fps: opts.fps,
    });
    const probe = probeClip(encoded.clipPath);
    const suggestedTrim = computeSuggestedTrim({
      milestones,
      clipDurationSeconds: encoded.durationSeconds,
    });
    const trimStartOverride = run.trimStartSeconds ?? null;
    const trimEndOverride = run.trimEndSeconds ?? null;
    const trimOverridden = trimStartOverride !== null || trimEndOverride !== null;
    let effectiveStart = trimStartOverride ?? suggestedTrim.startSeconds;
    let effectiveEnd = trimEndOverride ?? suggestedTrim.endSeconds;
    effectiveStart = Math.min(Math.max(0, effectiveStart), encoded.durationSeconds);
    effectiveEnd = Math.min(Math.max(effectiveStart, effectiveEnd), encoded.durationSeconds);
    if (effectiveEnd <= effectiveStart) {
      effectiveStart = suggestedTrim.startSeconds;
      effectiveEnd = suggestedTrim.endSeconds;
    }
    const round3 = (value) => Number(value.toFixed(3));
    const effectiveTrim = {
      startSeconds: round3(effectiveStart),
      endSeconds: round3(effectiveEnd),
      durationSeconds: round3(effectiveEnd - effectiveStart),
    };
    let stills = [];
    let contactSheet = null;
    if (opts.stills) {
      try {
        const extracted = extractStillsAndContactSheet(
          encoded.clipPath,
          run.outDir,
          effectiveTrim,
        );
        stills = extracted.stills;
        contactSheet = extracted.contactSheet;
      } catch (err) {
        console.warn(
          `LIVE_CAPTURE_STILLS_WARN flow=${flow.id} ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const manifest = {
      flow: flow.id,
      view: flow.view,
      slug: flow.slug,
      description: flow.description,
      plannedBy: opts.plan ? "plan" : null,
      custom: Boolean(run.custom),
      ...(run.label != null ? { label: run.label } : {}),
      ...(run.note != null ? { note: run.note } : {}),
      ...(run.aliases != null ? { aliases: run.aliases } : {}),
      capturedAt: new Date().toISOString(),
      url: targetUrl,
      scenario: opts.url ? null : run.scenario,
      theme: run.theme,
      entryMode,
      finalMode,
      modePolicy: modePlan,
      capture: {
        method: "Page.startScreencast",
        browser: path.basename(browserPath),
        viewportCss: { width: opts.width, height: opts.height },
        deviceScaleFactor: opts.deviceScaleFactor,
        requestedFrameSize: { width: OUTPUT_WIDTH, height: OUTPUT_HEIGHT },
        fps: opts.fps,
        pace,
        theme: run.theme,
        entryMode,
      },
      rawFrameCount: frames.length,
      rawFramesDir: rawDir,
      outputFrameCount: encoded.outputFrameCount,
      clipDurationSeconds: encoded.durationSeconds,
      liveClip: encoded.clipPath,
      clip: encoded.clipPath,
      trimStartSeconds: effectiveTrim.startSeconds,
      trimEndSeconds: effectiveTrim.endSeconds,
      durationSeconds: effectiveTrim.durationSeconds,
      suggestedTrim,
      trimOverridden,
      trimOverride: trimOverridden
        ? { trimStartSeconds: trimStartOverride, trimEndSeconds: trimEndOverride }
        : null,
      probe,
      milestones: milestones.map((entry) => ({
        name: entry.name,
        atSeconds: entry.atSeconds,
        atSceneSeconds: entry.atSeconds,
      })),
      stills: stills.map((entry) => ({
        label: entry.label,
        atSeconds: entry.atSeconds,
        path: entry.file,
      })),
      contactSheet,
      notes:
        "live-clip.mp4 is encoded from real Page.startScreencast frames mapped onto a constant-fps timeline; static pauses hold the last captured frame. raw-frames holds the original variable-cadence screencast JPEGs. trimStartSeconds/trimEndSeconds is a suggested trim window computed from interaction milestones. entryMode is always simple; requiresAdvanced indicates a flow with an explicit Advanced-only interaction and finalMode records where the clip ends.",
    };
    fs.writeFileSync(run.captureManifestPath, JSON.stringify(manifest, null, 2), "utf-8");

    console.log(`LIVE_CAPTURE_LIVE_CLIP ${encoded.clipPath}`);
    console.log(`LIVE_CAPTURE_MANIFEST ${run.captureManifestPath}`);
    console.log(`LIVE_CAPTURE_DURATION_SECONDS ${encoded.durationSeconds.toFixed(3)}`);
    console.log(`LIVE_CAPTURE_RAW_FRAMES ${frames.length}`);
    return manifest;
  } finally {
    cleanup();
    if (activeCleanup === cleanup) activeCleanup = null;
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printUsage();
    return;
  }
  await prepareCaptureOptions(opts);
  if (opts.listFlows) {
    if (opts.json) {
      console.log(JSON.stringify(listLiveFlowsJson(opts.registry), null, 2));
    } else {
      console.log(formatFlowListing(opts.registry.flows));
    }
    return;
  }
  const browserPath = discoverBrowser(opts.browser);
  const runs = planCaptureRuns({
    outDir: opts.outDir,
    flowIds: opts.flows,
    entries: opts.plan ? opts.planEntries : opts.flowEntries,
    theme: opts.theme,
    scenarioOverride: opts.scenario,
  });
  fs.mkdirSync(opts.outDir, { recursive: true });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (activeCleanup) activeCleanup();
      process.exit(130);
    });
  }

  const captured = [];
  for (const run of runs) {
    console.log(`LIVE_CAPTURE_RUN ${run.flowId} scenario=${run.scenario}`);
    const manifest = await captureSingleFlow({ run, opts, browserPath });
    captured.push(manifest);
  }

  const unsupportedViews = [
    ...new Set([...opts.unmatchedViews, ...getPlanUnsupported(opts.plan)]),
  ];
  const rootManifest = {
    capturedAt: new Date().toISOString(),
    ...(opts.plan ? { plannedBy: "plan", planPath: opts.planPath } : {}),
    entryMode: LIVE_CAPTURE_START_MODE,
    theme: opts.theme,
    viewportCss: { width: opts.width, height: opts.height },
    deviceScaleFactor: opts.deviceScaleFactor,
    fps: opts.fps,
    pace: opts.pace,
    clips: captured.map((manifest) => ({
      flow: manifest.flow,
      view: manifest.view,
      slug: manifest.slug,
      scenario: manifest.scenario,
      theme: manifest.theme,
      entryMode: manifest.entryMode,
      finalMode: manifest.finalMode,
      modePolicy: manifest.modePolicy,
      custom: manifest.custom,
      ...(manifest.label != null ? { label: manifest.label } : {}),
      ...(manifest.note != null ? { note: manifest.note } : {}),
      ...(manifest.aliases != null ? { aliases: manifest.aliases } : {}),
      clip: manifest.liveClip,
      relativeClipPath: path.relative(opts.outDir, manifest.liveClip),
      captureManifest: path.join(path.dirname(manifest.liveClip), "capture-manifest.json"),
      clipDurationSeconds: manifest.clipDurationSeconds,
      trimStartSeconds: manifest.trimStartSeconds,
      trimEndSeconds: manifest.trimEndSeconds,
      durationSeconds: manifest.durationSeconds,
      trimOverridden: manifest.trimOverridden,
      trimOverride: manifest.trimOverride,
      pace: manifest.capture?.pace ?? opts.pace,
      suggestedTrim: manifest.suggestedTrim,
      probe: manifest.probe,
      milestones: manifest.milestones,
      stills: manifest.stills,
      contactSheet: manifest.contactSheet,
    })),
    unsupported_views: unsupportedViews,
  };
  const rootManifestPath = path.join(opts.outDir, "manifest.json");
  fs.writeFileSync(rootManifestPath, JSON.stringify(rootManifest, null, 2), "utf-8");
  console.log(`LIVE_CAPTURE_CLIPS_MANIFEST ${rootManifestPath}`);
  console.log(`LIVE_CAPTURE_CLIPS ${captured.length}`);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = path.resolve(entry);
  const scriptPath = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? resolvedEntry.toLowerCase() === scriptPath.toLowerCase()
    : resolvedEntry === scriptPath;
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`live-capture error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
