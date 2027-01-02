/**
 * Core overview live demos in Simple mode: chat, Captain workstreams, Mission
 * Control, Workflows, Inbox, and source control (PRs + Issues).
 *
 * Every flow starts from the default Simple mode shell. None of these features
 * require switching to Advanced mode: the Simple mode view switcher, Captain
 * workstreams drawer, and Simple workstream overlay expose the real UI.
 */

const SIMPLE_BAR = '[data-testid="simple-mode-bar"]';
const SIMPLE_DRAWER = '[data-testid="simple-workstream-drawer"]';

async function openWorkstreamInSimpleDrawer(driver, sessionId) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="captain-workstreams-toggle"]', {
    label: "Captain workstreams toggle",
    timeoutMs: 15_000,
  });
  await d.hold(450);

  await d.clickSelector('[data-testid="captain-workstreams-toggle"]', {
    moveMs: 460,
    label: "Captain workstreams toggle",
  });
  await d.waitForSelector('[data-testid="captain-workstreams-drawer"]', {
    label: "Active Workstreams drawer",
  });
  const cardSelector = `[data-testid="captain-workstream-${sessionId}"]`;
  await d.waitForSelector(cardSelector, {
    label: `workstream card ${sessionId}`,
    timeoutMs: 12_000,
  });
  await d.hold(520, "workstreams-drawer");

  await d.clickSelector(cardSelector, {
    moveMs: 520,
    label: `workstream card ${sessionId}`,
  });
  await d.waitForSelector(SIMPLE_DRAWER, {
    label: "Simple workstream drawer",
    timeoutMs: 12_000,
  });
}

export async function runChatFlow({ driver }) {
  const d = driver;
  const composerSelector = `${SIMPLE_DRAWER} textarea[data-allow-native-context-menu="true"]`;

  await openWorkstreamInSimpleDrawer(d, "overview-chat");
  await d.waitForText("The dark mode contrast fixes pass", {
    label: "seeded workspace chat messages",
    timeoutMs: 15_000,
  });
  await d.waitForSelector(composerSelector, {
    label: "chat composer in Simple workstream drawer",
    timeoutMs: 12_000,
  });
  await d.hold(820, "session-opened");

  await d.clickSelector(composerSelector, {
    moveMs: 420,
    label: "chat composer",
  });
  await d.waitForExpression(
    `document.activeElement === document.querySelector(${JSON.stringify(composerSelector)})`,
    { label: "composer focus" },
  );
  const followUp = "Add a light mode regression test for the unread badge.";
  await d.typeText(followUp);
  await d.waitForExpression(
    `document.querySelector(${JSON.stringify(composerSelector)})?.value === ${JSON.stringify(followUp)}`,
    { label: "typed follow-up prompt" },
  );
  await d.hold(340, "follow-up-typed");

  await d.waitForExpression(
    `(() => {
      const btn = document.querySelector(${JSON.stringify(`${SIMPLE_DRAWER} [data-testid="composer-column"] button[aria-label="Send"]`)}) ||
        document.querySelector(${JSON.stringify(`${SIMPLE_DRAWER} button[aria-label="Send"]`)});
      return Boolean(btn) && !btn.disabled;
    })()`,
    { label: "send button enabled" },
  );
  const sendRect =
    (await d.findSelectorRect(
      `${SIMPLE_DRAWER} [data-testid="composer-column"] button[aria-label="Send"]`,
    )) ||
    (await d.waitForRect(
      () => d.findSelectorRect(`${SIMPLE_DRAWER} button[aria-label="Send"]`),
      { label: "send button" },
    ));
  await d.moveCursor(sendRect, { durationMs: 360 });
  await d.sleep(110);
  await d.click(sendRect);
  await d.waitForText("Added a light mode regression test", {
    label: "assistant reply",
    timeoutMs: 15_000,
  });
  await d.evaluate(
    `(() => {
      const drawer = document.querySelector(${JSON.stringify(SIMPLE_DRAWER)});
      const nodes = Array.from(drawer?.querySelectorAll('[data-message-id]') ?? []);
      const reply = nodes.find((node) => (node.textContent || "").includes("Added a light mode regression test"));
      if (reply) reply.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
      return Boolean(reply);
    })()`,
  );
  await d.sleep(420);
  await d.hold(1200, "response-shown");
  await d.hold(320, "recording-complete");
}

export async function runCaptainFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.waitForText("isolated workstreams", {
    label: "Captain chat summary",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="captain-workstreams-toggle"]', {
    label: "workstreams toggle",
  });
  await d.hold(850, "workspace-captain");

  await d.clickSelector('[data-testid="simple-captain-switcher"]', {
    moveMs: 460,
    label: "Simple Captain threads switcher",
  });
  await d.waitForSelector('[data-testid="simple-captain-switcher-menu"]', {
    label: "Captain threads menu",
  });
  await d.hold(900, "captain-threads");
  await d.pressKey("Escape");
  await d.waitForGone('[data-testid="simple-captain-switcher-menu"]', {
    label: "Captain threads menu",
  });
  await d.sleep(180);

  await d.clickSelector('[data-testid="captain-workstreams-toggle"]', {
    moveMs: 440,
    label: "workstreams toggle",
  });
  await d.waitForSelector('[data-testid="captain-workstreams-drawer"]', {
    label: "Active Workstreams drawer",
  });
  await d.waitForSelector('[data-testid="captain-workstream-ws-2"]', {
    label: "active workstream card",
  });
  await d.hold(1400, "workstreams-open");
  await d.hold(420, "recording-complete");
}

export async function runMissionControlFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.clickSelector('[data-testid="simple-view-mission-control"]', {
    moveMs: 500,
    label: "Mission Control Simple view switcher",
  });
  await d.waitForSelector('[data-testid="mission-control-view"]', {
    label: "Mission Control view",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="mc-kanban-board"]', {
    label: "Mission Control Kanban board",
  });
  await d.hold(1250, "mission-control-open");

  await d.clickSelector('[data-testid="mc-layout-toggle-list"]', {
    moveMs: 420,
    label: "list layout toggle",
  });
  await d.waitForSelector('[data-testid="mc-project-card-proj-1"]', {
    label: "Mission Control project card",
  });
  await d.hold(1250, "list-view");
  await d.hold(420, "recording-complete");
}

export async function runWorkflowsFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.clickSelector('[data-testid="simple-view-workflows"]', {
    moveMs: 500,
    label: "Workflows Simple view switcher",
  });
  await d.waitForSelector('[data-testid="workflow-library-view"]', {
    label: "Workflow library view",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="workflow-card-feature-ship"]', {
    label: "Feature Ship workflow card",
  });
  await d.hold(480, "library-open");

  await d.clickSelector('[data-testid="workflow-card-open-feature-ship"]', {
    moveMs: 440,
    label: "Feature Ship workflow card",
  });
  await d.waitForSelector('[data-testid="workflow-editor-modal"]', {
    label: "Workflow editor modal",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="workflow-editor-dag-canvas"]', {
    label: "Workflow DAG canvas",
  });
  await d.hold(820, "editor-dag");

  await d.clickSelector('[data-testid="workflow-editor-close-btn"]', {
    moveMs: 340,
    label: "Workflow editor close button",
  });
  await d.waitForGone('[data-testid="workflow-editor-modal"]', {
    label: "Workflow editor modal",
  });
  await d.sleep(220);

  await d.clickSelector('[data-testid="workflow-run-btn-feature-ship"]', {
    moveMs: 440,
    label: "Feature Ship run button",
  });
  await d.waitForSelector('[data-testid="workflow-launch-bar"]', {
    label: "Workflow launch bar",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="composer-workflow-active-chip"]', {
    label: "active workflow composer chip",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('textarea[data-allow-native-context-menu="true"]', {
    label: "workflow run composer",
  });
  await d.hold(460, "run-launch-bar");

  const prompt = "Add live clip scenes to the promo video workflow.";
  await d.typeInto('textarea[data-allow-native-context-menu="true"]', prompt);
  await d.waitForExpression(
    `document.querySelector('textarea[data-allow-native-context-menu="true"]')?.value === ${JSON.stringify(prompt)}`,
    { label: "typed workflow run prompt" },
  );
  await d.hold(380, "workflow-prompt-typed");

  await d.clickSelector('[data-testid="composer-workflow-launch-btn"]', {
    moveMs: 360,
    label: "workflow launch button",
  });
  await d.waitForExpression(
    `Boolean(document.querySelector('[data-testid="workflow-launch-preflight"]')) || !document.querySelector('[data-testid="composer-workflow-launch-btn"]')`,
    { label: "workflow launch preflight", timeoutMs: 10_000 },
  );
  if (await d.findSelectorRect('[data-testid="workflow-launch-preflight"]')) {
    await d.waitForSelector('[data-testid="workflow-preflight-fallback-confirm"]', {
      label: "fallback confirmation checkbox",
    });
    await d.clickSelector('[data-testid="workflow-preflight-fallback-confirm"]', {
      moveMs: 280,
      label: "fallback confirmation checkbox",
    });
    await d.waitForExpression(
      `(() => {
        const btn = document.querySelector('[data-testid="workflow-preflight-confirm-btn"]');
        return Boolean(btn) && !btn.disabled;
      })()`,
      { label: "workflow preflight confirm enabled", timeoutMs: 8000 },
    );
    await d.hold(280);
    await d.clickSelector('[data-testid="workflow-preflight-confirm-btn"]', {
      moveMs: 300,
      label: "workflow preflight confirm button",
    });
  }

  // Simple mode opens the spawned workflow run session in a Simple workstream
  // drawer. Open its Teamwork board so the running DAG and tasks are visible.
  await d.waitForSelector(SIMPLE_DRAWER, {
    label: "Simple workflow run drawer",
    timeoutMs: 15_000,
  });
  await d.waitForSelector(`${SIMPLE_DRAWER} [data-testid="mission-card-workflow-badge"]`, {
    label: "workflow run mission card",
    timeoutMs: 15_000,
  });
  await d.hold(340, "workflow-run-card");

  const openBoardRect = await d.findTextRect({
    selector: "button",
    root: SIMPLE_DRAWER,
    text: "Open Board",
  });
  if (openBoardRect) {
    await d.clickText({
      selector: "button",
      root: SIMPLE_DRAWER,
      text: "Open Board",
      moveMs: 360,
      label: "Open Board button",
    });
    await d.waitForSelector('aside[aria-label="Teamwork drawer"]', {
      label: "Teamwork run drawer",
      timeoutMs: 12_000,
    });
  }
  await d.hold(1000, "workflow-run-started");
  await d.hold(280, "recording-complete");
}

export async function runInboxFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.clickSelector('[data-testid="simple-view-inbox"]', {
    moveMs: 500,
    label: "Inbox Simple view switcher",
  });
  await d.waitForSelector('[data-testid="unified-inbox-view"]', {
    label: "Unified Inbox view",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="inbox-action-list"]', {
    label: "action needed list",
  });
  await d.waitForExpression(
    `Boolean(document.querySelector('[data-testid^="action-needed-card-"]'))`,
    { label: "action needed card" },
  );
  await d.hold(1350, "action-needed");

  await d.clickText({
    selector: '[data-testid="unified-inbox-view"] [role="tab"]',
    text: "Notifications",
    moveMs: 420,
    label: "Notifications tab",
  });
  await d.waitForSelector('[data-testid="inbox-notifications-list"]', {
    label: "notifications list",
  });
  await d.waitForExpression(
    `Boolean(document.querySelector('[data-testid^="inbox-notification-"]'))`,
    { label: "notification card" },
  );
  await d.hold(1400, "notifications");
  await d.hold(420, "recording-complete");
}

export async function runSourceControlFlow({ driver }) {
  const d = driver;
  await d.waitForSelector(SIMPLE_BAR, {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.clickSelector('[data-testid="simple-view-prs"]', {
    moveMs: 500,
    label: "Pull Requests Simple view switcher",
  });
  await d.waitForSelector('[data-testid="pr-primary-filter-row"]', {
    label: "Pull Requests view",
    timeoutMs: 15_000,
  });
  await d.waitForText("Dark mode contrast polish", {
    label: "seeded pull request row",
    timeoutMs: 15_000,
  });
  await d.hold(600);

  await d.clickText({
    selector: '[role="button"]',
    text: "Dark mode contrast polish",
    moveMs: 440,
    label: "seeded pull request row",
  });
  await d.waitForSelector('[data-testid="pr-detail-title"]', {
    label: "pull request detail",
    timeoutMs: 15_000,
  });
  await d.hold(1400, "pr-detail");

  await d.clickSelector('[data-testid="simple-view-issues"]', {
    moveMs: 460,
    label: "Issues Simple view switcher",
  });
  await d.waitForSelector('[data-testid="issues-list-pane"]', {
    label: "Issues list pane",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="issue-row-proj-1-142"]', {
    label: "seeded issue row",
  });
  await d.hold(850, "issues-list");

  await d.clickSelector('[data-testid="issue-row-proj-1-142"]', {
    moveMs: 420,
    label: "seeded issue row",
  });
  await d.waitForSelector('[data-testid="issues-preview-pane"]', {
    label: "issue preview pane",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="issue-detail-root"]', {
    label: "issue detail view",
  });
  await d.hold(1400, "issue-detail");
  await d.hold(380, "recording-complete");
}
