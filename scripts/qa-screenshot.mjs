import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER_SCRIPT = path.join(SCRIPT_DIR, "qa-mock-server.mjs");

const SCENARIO_PRELUDE = `
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (selector, timeout = 12000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const el = typeof selector === "function" ? selector() : document.querySelector(selector);
      if (el) return el;
      await sleep(80);
    }
    throw new Error("Scenario wait timed out: " + selector);
  };
  const click = (el) => {
    if (!el) throw new Error("Missing click target");
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  };
  const clickText = (root, selector, text) => {
    const nodes = Array.from(root.querySelectorAll(selector));
    const match = nodes.find((node) => (node.textContent || "").trim().includes(text));
    if (!match) throw new Error("Missing text target: " + text);
    click(match);
  };
  const setValue = (el, value) => {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const dismissWizard = async () => {
    await sleep(500);
    const skip = document.querySelector('[data-testid="wizard-skip-button"]');
    if (skip) {
      click(skip);
      await sleep(500);
    }
    const modal = document.querySelector('[data-testid="first-run-wizard-modal"]');
    if (modal) {
      const next = modal.querySelector('[data-testid="wizard-finish-button"]') || modal.querySelector('[data-testid="wizard-skip-project"]');
      if (next) {
        click(next);
        await sleep(500);
      }
    }
  };
  const isVisibleInViewport = (el) => {
    if (!el) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return (
      rect.right > 0 &&
      rect.left < window.innerWidth &&
      rect.bottom > 0 &&
      rect.top < window.innerHeight
    );
  };
  const sidebarProbe = () =>
    document.querySelector('[data-testid="sidebar-workspace-nav"]') ||
    document.querySelector('[data-session-id="cap-ws-active"]');
  const ensureSidebarOpen = async () => {
    if (isVisibleInViewport(sidebarProbe())) return;
    const titlebarToggle = document.querySelector('[aria-label="Toggle sidebar"]');
    if (isVisibleInViewport(titlebarToggle)) {
      click(titlebarToggle);
      await sleep(520);
      return;
    }
    const mobileSessions = document.querySelector('[data-testid="advanced-bottom-sessions"]');
    if (isVisibleInViewport(mobileSessions)) {
      click(mobileSessions);
      await sleep(520);
      return;
    }
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "b",
        code: "KeyB",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await sleep(520);
  };
`;

const SCENARIO_SCRIPTS = {
  "library-all": `
    await ensureSidebarOpen();
    click(await waitFor('[data-testid="sidebar-nav-workflows"]'));
    await waitFor('[data-testid="workflow-library-view"]');
    await waitFor('[data-testid="workflow-card-cloud-deploy"]');
    await waitFor('[data-testid="workflow-card-feature-ship"]');
    await sleep(400);
  `,
  "editor-new-project": `
    await ensureSidebarOpen();
    click(await waitFor('[data-testid="sidebar-nav-workflows"]'));
    await waitFor('[data-testid="workflow-library-view"]');
    click(await waitFor('[data-testid="workflow-library-new-btn"]'));
    await waitFor('[data-testid="workflow-editor-modal"]');
    const projectTrigger = await waitFor('[data-testid="workflow-editor-project-select"]');
    click(projectTrigger);
    const projectList = await waitFor('[data-searchable-select-popover="true"] [role="listbox"]');
    clickText(projectList, "button", "cloud-workers");
    await sleep(700);
  `,
  "editor-ai-builder": `
    await ensureSidebarOpen();
    click(await waitFor('[data-testid="sidebar-nav-workflows"]'));
    await waitFor('[data-testid="workflow-library-view"]');
    click(await waitFor('[data-testid="workflow-library-generate-ai-btn"]'));
    await waitFor('[data-testid="workflow-editor-modal"]');
    await waitFor('[data-testid="workflow-ai-builder-panel"]:not([hidden])');
    const projectTrigger = await waitFor('[data-testid="workflow-editor-project-select"]');
    click(projectTrigger);
    const projectList = await waitFor('[data-searchable-select-popover="true"] [role="listbox"]');
    clickText(projectList, "button", "cloud-workers");
    await sleep(500);
    const aiTrigger = await waitFor('[data-testid="workflow-ai-builder-panel"] [data-testid="unified-model-picker-trigger"]');
    click(aiTrigger);
    await waitFor('[data-testid="model-picker-models-list"]');
    await sleep(600);
  `,
  "actor-picker": `
    await ensureSidebarOpen();
    click(await waitFor('[data-testid="sidebar-nav-workflows"]'));
    await waitFor('[data-testid="workflow-library-view"]');
    click(await waitFor('[data-testid="workflow-edit-btn-feature-ship"]'));
    await waitFor('[data-testid="workflow-editor-modal"]');
    const actorTrigger = await waitFor('[data-testid="inspector-binding-picker"] [data-testid="unified-model-picker-trigger"]');
    click(actorTrigger);
    await waitFor('[data-testid="model-picker-models-list"]');
    await sleep(700);
  `,
  "composer-picker": `
    await ensureSidebarOpen();
    const sessionRow = await waitFor('[data-session-id="cap-ws-active"]');
    click(sessionRow);
    await waitFor('[data-testid="teamwork-composer-trigger"]');
    await sleep(1200);
    click(document.querySelector('[data-testid="teamwork-composer-trigger"]'));
    await waitFor(() =>
      document.querySelector('[data-testid="orchestration-popover"]') ||
      document.querySelector('[data-testid="orchestration-mobile-sheet"]'),
    );
    const workflowsTab = document.querySelector('[data-testid="orchestration-tab-workflows"]');
    if (workflowsTab) click(workflowsTab);
    await sleep(600);
  `,
  "slash-wf": `
    await ensureSidebarOpen();
    const sessionRow = await waitFor('[data-session-id="cap-ws-active"]');
    click(sessionRow);
    const composerTextarea = await waitFor('textarea[data-allow-native-context-menu="true"]');
    setValue(composerTextarea, "/wf ");
    composerTextarea.focus();
    await waitFor('[data-testid="slash-workflow-picker"]');
    await sleep(600);
  `,
};

async function runScenario(cdp, scenario) {
  if (!scenario || scenario === "default") return;
  const body = SCENARIO_SCRIPTS[scenario];
  if (!body) {
    throw new Error(
      `Unknown scenario "${scenario}". Expected one of: default, ${Object.keys(SCENARIO_SCRIPTS).join(", ")}`,
    );
  }
  const expression = `(async () => {${SCENARIO_PRELUDE}\nawait dismissWizard();\n${body}\nreturn "ok";})()`;
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text ||
      "Scenario script failed";
    throw new Error(`Scenario "${scenario}" failed: ${detail}`);
  }
  await sleep(400);
}

function printUsage() {
  console.log(`Usage: node scripts/qa-screenshot.mjs [options]

Zero-dependency headless Chrome/Edge CDP screenshot capture for Helix QA.

Options:
  --url <URL>          Target URL to capture (default: spawns qa-mock-server.mjs --port 0)
  --out <DIR>          Output directory for PNG screenshots (default: ./qa-screenshots)
  --theme <MODE>       Theme(s) to capture: dark | light | both (default: both)
  --viewport <WxH>     Viewport size in pixels (default: 1440x900)
  --wait-ms <MS>       Extra milliseconds to wait after load (default: 1200)
  --scenario <NAME>    UI scenario to navigate before capture (default: default)
  --browser <PATH>     Explicit path to Chrome/Edge/Chromium executable
  -h, --help           Show this help message
`);
}

export function parseArgs(argv) {
  const opts = {
    url: null,
    outDir: path.resolve("qa-screenshots"),
    theme: "both",
    width: 1440,
    height: 900,
    waitMs: 1200,
    scenario: "default",
    browser: process.env.HELIX_BROWSER_PATH || process.env.CHROME_PATH || null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    }
    // pnpm 10 forwards the standalone `--` separator verbatim into script argv
    // (`pnpm run qa:screenshot -- --theme dark`), so treat it as a no-op.
    if (arg === "--") continue;
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    const nextVal = () => {
      if (eqIdx !== -1) return arg.slice(eqIdx + 1);
      i += 1;
      if (i >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      return argv[i];
    };

    switch (flag) {
      case "--url":
        opts.url = nextVal();
        break;
      case "--out":
        opts.outDir = path.resolve(nextVal());
        break;
      case "--theme": {
        const val = nextVal().toLowerCase();
        if (!["dark", "light", "both"].includes(val)) {
          throw new Error(`Invalid --theme "${val}". Expected dark, light, or both.`);
        }
        opts.theme = val;
        break;
      }
      case "--viewport": {
        const raw = nextVal().toLowerCase();
        const m = /^(\d+)x(\d+)$/.exec(raw);
        if (!m) {
          throw new Error(`Invalid --viewport "${raw}". Expected <width>x<height>, e.g. 1440x900.`);
        }
        opts.width = Number(m[1]);
        opts.height = Number(m[2]);
        if (opts.width < 320 || opts.height < 240) {
          throw new Error(`Viewport ${raw} is too small (minimum 320x240).`);
        }
        break;
      }
      case "--wait-ms": {
        const val = Number(nextVal());
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`Invalid --wait-ms "${val}". Expected a non-negative number.`);
        }
        opts.waitMs = Math.round(val);
        break;
      }
      case "--browser":
        opts.browser = nextVal();
        break;
      case "--scenario":
        opts.scenario = nextVal().trim().toLowerCase() || "default";
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function findInPath(names) {
  const cmd = process.platform === "win32" ? "where" : "which";
  for (const name of names) {
    const res = spawnSync(cmd, [name], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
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

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  const fromPath = findInPath(
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"],
  );
  if (fromPath) return fromPath;

  throw new Error(
    "Could not find Chrome, Edge, or Chromium. Install one or pass --browser <path> / CHROME_PATH.",
  );
}

function startMockServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MOCK_SERVER_SCRIPT, "--port", "0"], {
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
    }, 15_000);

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
        reject(
          new Error(
            `qa-mock-server.mjs exited early with code ${code}.\n${stderrBuf || stdoutBuf}`,
          ),
        );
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-qa-cdp-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--mute-audio",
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
        const wsUrl = match[1];
        const parsed = new URL(wsUrl);
        resolve({ child, userDataDir, cdpPort: Number(parsed.port), browserWsUrl: wsUrl });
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
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) {
            p.reject(new Error(`CDP ${p.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
          } else {
            p.resolve(msg.result);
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
      for (const [, p] of this.pending) {
        p.reject(new Error("CDP WebSocket closed unexpectedly"));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl) {
    if (typeof WebSocket !== "function") {
      return Promise.reject(
        new Error("Global WebSocket API is required (Node.js 22+ recommended)."),
      );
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

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      let listeners = this.eventListeners.get(method);
      if (!listeners) {
        listeners = new Set();
        this.eventListeners.set(method, listeners);
      }
      const timer = setTimeout(() => {
        listeners.delete(handler);
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        listeners.delete(handler);
        resolve(params);
      };
      listeners.add(handler);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function fetchPageWsUrl(cdpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  if (!res.ok) {
    throw new Error(`Failed to query CDP /json/list (HTTP ${res.status})`);
  }
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) {
    throw new Error("No inspectable page target found in headless browser.");
  }
  return page.webSocketDebuggerUrl;
}

async function captureTheme(cdp, { url, theme, width, height, waitMs, scenario, outPath }) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: theme }],
  });

  // Inject theme preference before page scripts execute so the initial paint matches the requested theme.
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      try {
        localStorage.removeItem("helix_appearance");
        localStorage.setItem("helix_theme", ${JSON.stringify(theme)});
      } catch (e) {}
    `,
  });

  try {
    const loadPromise = cdp.waitForEvent("Page.loadEventFired", 20_000);
    await cdp.send("Page.navigate", { url });
    await loadPromise;
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    await runScenario(cdp, scenario);
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(outPath, Buffer.from(data, "base64"));
  } finally {
    await cdp
      .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
      .catch(() => {});
  }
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const browserPath = discoverBrowser(opts.browser);
  fs.mkdirSync(opts.outDir, { recursive: true });

  let mockServer = null;
  let browser = null;
  let cdp = null;

  const cleanup = () => {
    if (cdp) {
      cdp.close();
      cdp = null;
    }
    if (browser) {
      killChild(browser.child);
      const dir = browser.userDataDir;
      browser = null;
      // Best-effort cleanup of temp Chrome profile directory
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

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanup();
      process.exit(130);
    });
  }

  try {
    let targetUrl = opts.url;
    if (!targetUrl) {
      mockServer = await startMockServer();
      targetUrl = mockServer.url;
    }

    browser = await launchHeadlessBrowser(browserPath, opts.width, opts.height);
    const pageWsUrl = await fetchPageWsUrl(browser.cdpPort);
    cdp = await CdpClient.connect(pageWsUrl);
    await cdp.send("Page.enable");

    const themes = opts.theme === "both" ? ["dark", "light"] : [opts.theme];
    const outputs = [];
    for (const theme of themes) {
      const fileName =
        opts.scenario && opts.scenario !== "default"
          ? `qa-${opts.scenario}-${theme}.png`
          : `qa-${theme}.png`;
      const outPath = path.join(opts.outDir, fileName);
      await captureTheme(cdp, {
        url: targetUrl,
        theme,
        width: opts.width,
        height: opts.height,
        waitMs: opts.waitMs,
        scenario: opts.scenario,
        outPath,
      });
      outputs.push(outPath);
      console.log(`QA_SCREENSHOT_SAVED ${theme} ${outPath}`);
    }
  } finally {
    cleanup();
  }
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
  main().catch((err) => {
    console.error(`qa:screenshot error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
