/**
 * Settings / side-panel overview live demos: automations, skills and macros,
 * memory, browser, terminal, worktrees, remote workers, agent connections,
 * appearance, and the Theme Generator.
 */

const SIMPLE_BAR = '[data-testid="simple-mode-bar"]';

async function openSettings(driver) {
  await driver.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  // Simple mode has no sidebar Settings button; open Settings from the
  // always-available Helix app menu instead of switching to Advanced mode.
  await driver.clickAriaLabel({
    selector: "button",
    label: "Helix menu",
    exact: true,
    moveMs: 420,
  });
  await driver.waitForSelector('[data-testid="helix-app-menu"]', {
    label: "Helix app menu",
  });
  await driver.clickText({
    selector: '[role="menuitem"]',
    root: '[data-testid="helix-app-menu"]',
    text: "Settings",
    moveMs: 340,
    label: "Settings menu item",
  });
  await driver.waitForSelector('[role="dialog"][aria-label="Settings"]', {
    label: "Settings dialog",
  });
  await driver.hold(230);
}

async function openSettingsTab(driver, tabId, { waitMs = 250 } = {}) {
  await openSettings(driver);
  await driver.clickSelector(`[data-settings-tab="${tabId}"]`, {
    moveMs: 380,
    label: `Settings tab ${tabId}`,
  });
  await driver.waitForExpression(
    `document.querySelector('[data-settings-tab="${tabId}"]')?.getAttribute("aria-selected") === "true"`,
    { label: `Settings tab ${tabId} selected` },
  );
  if (waitMs > 0) await driver.hold(waitMs);
}

export async function runAutomationsFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "automations");
  await d.waitForText("Nightly QA Sweep", {
    label: "seeded automation",
    timeoutMs: 12_000,
  });
  await d.waitForSelector('button[aria-label="Toggle Nightly QA Sweep"]', {
    label: "automation toggle switch",
  });
  await d.hold(1100, "automations-open");

  await d.clickSelector('button[aria-label="Toggle Nightly QA Sweep"]', {
    moveMs: 400,
    label: "automation toggle switch",
  });
  await d.waitForExpression(
    `document.querySelector('button[aria-label="Toggle Nightly QA Sweep"]')?.getAttribute("aria-checked") === "false"`,
    { label: "automation paused state" },
  );
  await d.hold(900, "automation-paused");

  await d.clickSelector('button[aria-label="Toggle Nightly QA Sweep"]', {
    moveMs: 360,
    label: "automation toggle switch",
  });
  await d.waitForExpression(
    `document.querySelector('button[aria-label="Toggle Nightly QA Sweep"]')?.getAttribute("aria-checked") === "true"`,
    { label: "automation enabled state" },
  );
  await d.hold(900, "automation-enabled");
  await d.hold(400, "recording-complete");
}

export async function runSkillsMacrosFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "skills");
  await d.waitForText("/release-notes", {
    label: "seeded agent skill",
    timeoutMs: 12_000,
  });
  await d.waitForSelector('button[aria-label="Toggle /release-notes"]', {
    label: "release-notes skill switch",
  });
  await d.hold(900, "skills-open");

  await d.clickSelector('button[aria-label="Toggle /release-notes"]', {
    moveMs: 400,
    label: "release-notes skill switch",
  });
  await d.waitForExpression(
    `document.querySelector('button[aria-label="Toggle /release-notes"]')?.getAttribute("aria-checked") === "false"`,
    { label: "skill toggled state" },
  );
  await d.hold(800, "skill-toggled");

  await d.clickSelector('[data-settings-tab="macros"]', {
    moveMs: 400,
    label: "Macros tab",
  });
  await d.waitForText("!review", {
    label: "seeded chat macro",
    timeoutMs: 12_000,
  });
  await d.hold(900, "macros-open");

  await d.clickSelector('button[aria-label="Edit !review"]', {
    moveMs: 400,
    label: "edit review macro button",
  });
  await d.waitForSelector('[role="dialog"][aria-label="Edit macro"]', {
    label: "macro editor dialog",
  });
  await d.waitForSelector("#macro-template-input", {
    label: "macro template input",
  });
  await d.hold(1100, "macro-editor");

  await d.clickSelector(
    '[role="dialog"][aria-label="Edit macro"] button[aria-label="Close macro modal"]',
    { moveMs: 360, label: "close macro editor" },
  );
  await d.waitForGone('[role="dialog"][aria-label="Edit macro"]', {
    label: "macro editor dialog",
  });
  await d.hold(400, "recording-complete");
}

export async function runMemoryFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "memory");
  await d.waitForText("Memory Provider", {
    label: "Memory settings panel",
    timeoutMs: 12_000,
  });
  await d.clickText({
    selector: "button",
    text: "Open Memory Explorer",
    moveMs: 420,
    label: "Open Memory Explorer button",
  });
  await d.waitForSelector('[data-testid="memory-modal"]', {
    label: "Memory Explorer modal",
    timeoutMs: 12_000,
  });
  await d.waitForText("Prefer SearchableConfigSelect", {
    label: "seeded memory item",
    timeoutMs: 12_000,
  });
  await d.hold(1000, "memory-explorer");

  await d.clickText({
    selector: "button[aria-expanded]",
    text: "Reflect over memories",
    moveMs: 340,
    label: "reflect over memories toggle",
  });
  await d.sleep(180);

  const memoryText = "Keep overview promo clips under ten seconds each.";
  await d.typeInto('textarea[placeholder^="Store a fact"]', memoryText);
  await d.waitForExpression(
    `document.querySelector('textarea[placeholder^="Store a fact"]')?.value === ${JSON.stringify(memoryText)}`,
    { label: "typed memory text" },
  );
  await d.hold(320, "memory-typed");

  await d.clickText({
    selector: "button",
    text: "Save memory",
    moveMs: 360,
    label: "Save memory button",
  });
  await d.waitForText(memoryText, {
    label: "saved memory item",
    timeoutMs: 12_000,
  });
  await d.scrollTextIntoView({ selector: "p", text: memoryText });
  await d.sleep(320);
  await d.hold(1400, "memory-saved");
  await d.hold(400, "recording-complete");
}

export async function runBrowserFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="captain-workstreams-toggle"]', {
    label: "Simple Captain session header",
    timeoutMs: 15_000,
  });
  await d.hold(350, "simple-captain");

  const composerSelector = 'textarea[data-allow-native-context-menu="true"]';
  await d.clickSelector(composerSelector, {
    moveMs: 380,
    label: "Simple Captain composer",
  });
  await d.waitForExpression(
    `document.activeElement === document.querySelector(${JSON.stringify(composerSelector)})`,
    { label: "composer focus" },
  );
  const command = "/browse https://docs.helix.dev/";
  await d.typeText(command);
  await d.waitForExpression(
    `document.querySelector(${JSON.stringify(composerSelector)})?.value === ${JSON.stringify(command)}`,
    { label: "typed /browse command" },
  );
  await d.hold(360, "browse-command-typed");

  await d.waitForExpression(
    `(() => {
      const btn = document.querySelector('[data-testid="composer-column"] button[aria-label="Send"]') ||
        document.querySelector('button[aria-label="Send"]');
      return Boolean(btn) && !btn.disabled;
    })()`,
    { label: "browser command send button enabled", timeoutMs: 10_000 },
  );
  const sendRect =
    (await d.findSelectorRect('[data-testid="composer-column"] button[aria-label="Send"]')) ||
    (await d.waitForRect(() => d.findSelectorRect('button[aria-label="Send"]'), {
      label: "send button",
    }));
  await d.moveCursor(sendRect, { durationMs: 340 });
  await d.sleep(100);
  await d.click(sendRect);
  await d.waitForSelector('[data-testid="browser-viewport"]', {
    label: "browser viewport",
    timeoutMs: 15_000,
  });
  await d.hold(950, "browser-loaded");

  await d.clickSelector('[data-testid="browser-viewport"]', {
    moveMs: 420,
    label: "browser viewport",
  });
  await d.waitForExpression(
    `Boolean(document.querySelector('[data-testid="browser-agent-cursor"]'))`,
    { label: "browser agent cursor", timeoutMs: 8000 },
  );
  await d.hold(1200, "browser-cursor");
  await d.hold(350, "recording-complete");
}

export async function runTerminalFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="captain-workstreams-toggle"]', {
    label: "Simple Captain session header",
    timeoutMs: 15_000,
  });
  await d.hold(350);

  // Stay in Simple mode; expand the Simple session toolbar to reach the
  // terminal button without switching app modes.
  await d.clickSelector('[data-testid="simple-expand-controls-toggle"]', {
    moveMs: 360,
    label: "Simple session tools toggle",
  });
  await d.waitForExpression(
    `document.querySelector('[data-testid="simple-expand-controls-toggle"]')?.getAttribute("aria-expanded") === "true"`,
    { label: "Simple session tools expanded" },
  );
  await d.hold(220);

  await d.clickAriaLabel({
    selector: "button",
    label: "Open terminal",
    exact: true,
    moveMs: 420,
  });
  await d.waitForSelector('[data-testid="terminal-panel"]', {
    label: "terminal panel",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="terminal-tab-pty-1"]', {
    label: "first terminal tab",
    timeoutMs: 12_000,
  });
  await d.waitForSelector('[data-testid="terminal-viewport"]', {
    label: "terminal viewport",
  });
  await d.hold(1100, "terminal-open");

  await d.clickAriaLabel({
    selector: '[data-testid="terminal-tabbar"] button',
    label: "New terminal tab",
    exact: true,
    moveMs: 400,
  });
  await d.waitForSelector('[data-testid="terminal-tab-pty-2"]', {
    label: "second terminal tab",
    timeoutMs: 12_000,
  });
  await d.hold(1300, "terminal-second-tab");
  await d.hold(400, "recording-complete");
}

export async function runWorktreesFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "worktrees");
  await d.waitForSelector('[data-testid="worktree-settings-panel"]', {
    label: "Worktrees settings panel",
    timeoutMs: 12_000,
  });
  await d.hold(650);

  await d.scrollSelectorIntoView(
    '[data-testid="settings-worktree-storage-section"]',
    { block: "center" },
  );
  await d.waitForSelector('[data-testid="worktree-storage-summary"]', {
    label: "worktree storage summary",
    timeoutMs: 12_000,
  });
  await d.waitForSelector('[data-testid="clean-merged-worktrees-button"]', {
    label: "clean merged worktrees button",
  });
  await d.hold(1100, "worktree-storage");

  await d.clickSelector('[data-testid="clean-merged-worktrees-button"]', {
    moveMs: 440,
    label: "clean merged worktrees button",
  });
  await d.waitForSelector('[role="dialog"][aria-label="Clean merged worktrees"]', {
    label: "cleanup confirmation dialog",
    timeoutMs: 10_000,
  });
  await d.waitForSelector('[data-testid="confirm-clean-merged-worktrees"]', {
    label: "cleanup confirm button",
  });
  await d.hold(900, "cleanup-confirm");

  await d.clickSelector('[data-testid="confirm-clean-merged-worktrees"]', {
    moveMs: 400,
    label: "cleanup confirm button",
  });
  await d.waitForSelector('[data-testid="worktree-cleanup-result"]', {
    label: "cleanup result",
    timeoutMs: 12_000,
  });
  await d.scrollSelectorIntoView('[data-testid="worktree-cleanup-result"]', {
    block: "center",
  });
  await d.sleep(250);
  await d.hold(1400, "cleanup-result");
  await d.hold(400, "recording-complete");
}

export async function runRemoteWorkersFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "worker_nodes");
  await d.waitForText("Server Linux", {
    label: "seeded remote worker node",
    timeoutMs: 12_000,
  });
  await d.waitForSelector(
    '[data-testid="worker-telemetry-pills-node-server-linux"]',
    { label: "worker node telemetry pills", timeoutMs: 12_000 },
  );
  await d.hold(1100, "worker-node");

  await d.clickSelector('button[aria-label="Edit Server Linux"]', {
    moveMs: 420,
    label: "edit Server Linux button",
  });
  await d.waitForSelector('[role="dialog"][aria-label="Edit Worker Node"]', {
    label: "Edit Worker Node dialog",
    timeoutMs: 10_000,
  });
  await d.waitForSelector("#wn-name", { label: "worker node name input" });
  await d.hold(1200, "worker-node-modal");

  await d.clickSelector(
    '[role="dialog"][aria-label="Edit Worker Node"] button[aria-label="Close"]',
    { moveMs: 360, label: "close worker node dialog" },
  );
  await d.waitForGone('[role="dialog"][aria-label="Edit Worker Node"]', {
    label: "Edit Worker Node dialog",
  });
  await d.hold(400, "recording-complete");
}

export async function runAgentConnectionsFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "agents");
  await d.waitForText("Claude Code", {
    label: "seeded agent connection",
    timeoutMs: 12_000,
  });
  await d.waitForSelector('[data-testid="agent-kind-badge-agent-claude"]', {
    label: "agent kind badge",
    timeoutMs: 12_000,
  });
  await d.hold(900, "agents-open");

  await d.clickText({
    selector: "button",
    text: "Scan Installed",
    moveMs: 440,
    label: "scan installed agents button",
  });
  await d.waitForText("Detected ACP Agents", {
    label: "detected ACP agents panel",
    timeoutMs: 12_000,
  });
  await d.waitForText("Antigravity", {
    label: "detected agent row",
    timeoutMs: 12_000,
  });
  await d.scrollTextIntoView({ selector: "h4", text: "Detected ACP Agents" });
  await d.sleep(300);
  await d.hold(1400, "agents-scanned");
  await d.hold(400, "recording-complete");
}

export async function runAppearanceFlow({ driver, theme = "dark" }) {
  const d = driver;
  const presetLabel = theme === "light" ? "Warm Alabaster" : "Tokyo Night";
  const presetSelector = `[role="radio"][aria-label=${JSON.stringify(presetLabel)}]`;

  await openSettingsTab(d, "appearance");
  await d.waitForSelector('[data-setting-id="setting-appearance-theme-preset"]', {
    label: "appearance theme presets",
    timeoutMs: 12_000,
  });
  await d.waitForSelector(presetSelector, {
    label: `theme preset ${presetLabel}`,
    timeoutMs: 12_000,
  });
  await d.hold(900, "appearance-open");

  await d.clickSelector(presetSelector, {
    moveMs: 420,
    label: `theme preset ${presetLabel}`,
  });
  await d.waitForExpression(
    `document.querySelector(${JSON.stringify(presetSelector)})?.getAttribute("aria-checked") === "true"`,
    { label: "theme preset selected" },
  );
  await d.hold(1200, "preset-applied");

  await d.scrollSelectorIntoView('[data-setting-id="setting-appearance-accent-color"]', {
    block: "center",
  });
  await d.waitForSelector('[role="radio"][aria-label="Violet"]', {
    label: "Violet accent swatch",
  });
  await d.clickSelector('[role="radio"][aria-label="Violet"]', {
    moveMs: 400,
    label: "Violet accent swatch",
  });
  await d.waitForExpression(
    `document.querySelector('[role="radio"][aria-label="Violet"]')?.getAttribute("aria-checked") === "true"`,
    { label: "accent color selected" },
  );
  await d.hold(1000, "accent-applied");

  await d.scrollSelectorIntoView('[data-setting-id="setting-appearance-theme-preset"]', {
    block: "center",
  });
  await d.sleep(320);
  await d.hold(900, "final-view");
  await d.hold(400, "recording-complete");
}

export async function runThemeGeneratorFlow({ driver }) {
  const d = driver;
  await openSettingsTab(d, "appearance");
  await d.waitForSelector('[data-setting-id="setting-appearance-custom-themes"]', {
    label: "custom themes section",
    timeoutMs: 12_000,
  });
  await d.scrollSelectorIntoView(
    '[data-setting-id="setting-appearance-custom-themes"]',
    { block: "center" },
  );
  await d.sleep(200);

  await d.clickText({
    selector: '[data-setting-id="setting-appearance-custom-themes"] button',
    text: "Create custom theme",
    moveMs: 420,
    label: "create custom theme button",
  });
  await d.waitForSelector('[role="dialog"][aria-label="Create Custom Theme"]', {
    label: "Create Custom Theme dialog",
    timeoutMs: 10_000,
  });
  await d.waitForSelector("#custom-theme-ai-prompt", {
    label: "AI theme prompt input",
  });
  await d.hold(900, "theme-editor-open");

  const prompt = "Aurora glass dashboard with violet accents and soft neon glow";
  await d.typeInto("#custom-theme-ai-prompt", prompt);
  await d.waitForExpression(
    `document.querySelector('#custom-theme-ai-prompt')?.value === ${JSON.stringify(prompt)}`,
    { label: "typed theme prompt" },
  );
  await d.waitForExpression(
    `(() => {
      const btn = Array.from(document.querySelectorAll('section[aria-label="Generate with AI"] button'))
        .find((node) => (node.textContent || "").trim() === "Generate");
      return Boolean(btn) && !btn.disabled;
    })()`,
    { label: "Generate button enabled", timeoutMs: 8000 },
  );
  await d.hold(320, "theme-prompt-typed");

  await d.clickText({
    selector: 'section[aria-label="Generate with AI"] button',
    text: "Generate",
    exact: true,
    moveMs: 400,
    label: "Generate theme button",
  });
  await d.waitForExpression(
    `document.querySelector('#custom-theme-name')?.value === "Aurora Glass"`,
    { label: "generated theme draft", timeoutMs: 12_000 },
  );
  await d.hold(1300, "theme-generated");

  await d.clickText({
    selector: '[role="dialog"] button[type="submit"]',
    text: "Save & Apply",
    moveMs: 400,
    label: "Save and Apply button",
  });
  await d.waitForGone('[role="dialog"][aria-label="Create Custom Theme"]', {
    label: "Create Custom Theme dialog",
  });
  await d.waitForSelector('button[aria-label="Select custom theme Aurora Glass"]', {
    label: "applied custom theme card",
    timeoutMs: 12_000,
  });
  await d.scrollSelectorIntoView(
    'button[aria-label="Select custom theme Aurora Glass"]',
    { block: "center" },
  );
  await d.sleep(320);
  await d.hold(1500, "theme-applied");
  await d.hold(400, "recording-complete");
}
