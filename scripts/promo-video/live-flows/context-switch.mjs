/**
 * Context-switch live demo in Simple mode: open the Workspace Captain's
 * workstreams drawer, open the seeded chat in a Simple workstream drawer,
 * switch models with a context handoff, choose the transfer mode, confirm,
 * expand the handoff divider, type a follow-up, and show the assistant reply
 * that uses the carried context.
 */
export async function runContextSwitchFlow({ driver }) {
  const d = driver;
  const DRAWER = '[data-testid="simple-workstream-drawer"]';
  const composerSelector = `${DRAWER} textarea[data-allow-native-context-menu="true"]`;

  // 1. Start from the default Simple mode Captain experience and open the
  //    seeded retry workstream through the workstreams drawer.
  await d.waitForSelector('[data-testid="simple-mode-bar"]', {
    label: "Simple mode bar",
    timeoutMs: 15_000,
  });
  await d.waitForSelector('[data-testid="captain-workstreams-toggle"]', {
    label: "Captain workstreams toggle",
    timeoutMs: 15_000,
  });
  await d.hold(700, "simple-captain-open");

  await d.clickSelector('[data-testid="captain-workstreams-toggle"]', {
    moveMs: 460,
    label: "Captain workstreams toggle",
  });
  await d.waitForSelector('[data-testid="captain-workstreams-drawer"]', {
    label: "Active Workstreams drawer",
  });
  await d.waitForSelector('[data-testid="captain-workstream-switch-demo"]', {
    label: "seeded webhook workstream card",
    timeoutMs: 12_000,
  });
  await d.hold(650, "workstreams-drawer");

  await d.clickSelector('[data-testid="captain-workstream-switch-demo"]', {
    moveMs: 520,
    label: "seeded webhook workstream card",
  });
  await d.waitForSelector(DRAWER, {
    label: "Simple workstream drawer",
    timeoutMs: 12_000,
  });
  await d.waitForExpression(
    `(() => {
      const drawer = document.querySelector(${JSON.stringify(DRAWER)});
      const trigger = drawer?.querySelector('[data-testid="unified-model-picker-trigger"]');
      return Boolean(drawer?.querySelector('[data-message-id="sd-m6"]')) &&
        Boolean(trigger) && (trigger.textContent || "").includes("Claude Sonnet 4.5");
    })()`,
    { label: "seeded chat and initial model", timeoutMs: 15_000 },
  );
  await d.hold(1200, "session-opened");

  // 2. Open the model picker popover inside the Simple workstream drawer.
  const triggerSelector = `${DRAWER} [data-testid="unified-model-picker-trigger"]`;
  await d.clickSelector(triggerSelector, {
    moveMs: 520,
    label: "model picker trigger",
  });
  await d.waitForRect(() => d.findSelectorRect('[data-model-picker-popover="true"]'), {
    label: "model picker popover",
  });
  const handoffButton = await d.waitForRect(
    () =>
      d.findSelectorRect('button[aria-label="Switch to Claude Opus 4.1 with handoff"]'),
    { label: "Claude Opus handoff action" },
  );
  await d.hold(1050, "model-picker-open");

  // 3. Hover the Opus row so its handoff action is visible, then click it.
  await d.moveCursor(handoffButton, { durationMs: 540 });
  await d.sleep(220);
  await d.click(handoffButton);
  await d.waitForText("Switch Model with Handoff");
  await d.waitForExpression(
    `Boolean(document.querySelector('[role="dialog"]'))`,
    { label: "context transfer modal" },
  );
  await d.hold(800, "handoff-modal-open");

  // 4. Choose the Recent context mode.
  await d.clickText({
    selector: '[role="dialog"] [role="radiogroup"] [role="radio"]',
    root: null,
    text: "Transfer recent context",
    moveMs: 420,
    label: "Transfer recent context option",
  });
  await d.waitForExpression(
    `(() => {
      const nodes = Array.from(document.querySelectorAll('[role="dialog"] [role="radio"]'));
      const recent = nodes.find((node) => (node.textContent || "").includes("Transfer recent context"));
      return Boolean(recent) && recent.getAttribute("aria-checked") === "true";
    })()`,
    { label: "Recent context selection" },
  );
  await d.hold(950, "recent-mode-selected");

  // 5. Confirm the switch and show the handoff divider + pending context indicator.
  await d.clickText({
    selector: '[role="dialog"] button',
    exact: true,
    text: "Switch",
    moveMs: 440,
    label: "Switch confirm button",
  });
  await d.waitForExpression(
    `(() => {
      const drawer = document.querySelector(${JSON.stringify(DRAWER)});
      const trigger = drawer?.querySelector('[data-testid="unified-model-picker-trigger"]');
      return !document.querySelector('[role="dialog"]') &&
        Boolean(drawer?.querySelector('[data-testid="pending-context-indicator"]')) &&
        Boolean(trigger) && (trigger.textContent || "").includes("Claude Opus 4.1") &&
        Boolean(drawer?.querySelector('[role="separator"]'));
    })()`,
    { label: "switched model, handoff divider, and pending context indicator" },
  );
  const noticeDismiss = await d.findSelectorRect(
    `${DRAWER} button[aria-label="Dismiss context transfer notice"]`,
  );
  if (noticeDismiss) {
    await d.moveCursor(noticeDismiss, { durationMs: 320 });
    await d.sleep(100);
    await d.click(noticeDismiss);
    await d.waitForExpression(
      `!document.querySelector(${JSON.stringify(DRAWER)})?.querySelector('button[aria-label="Dismiss context transfer notice"]')`,
      { label: "dismissed empty context transfer notice" },
    );
    await d.sleep(160);
  }
  await d.scrollSelectorIntoView(`${DRAWER} [role="separator"]`, { block: "center" });
  await d.sleep(420);
  await d.hold(1100, "context-switched");

  // 6. Expand the handoff details so the from/to model and message count are visible.
  const detailsToggle = `${DRAWER} [role="separator"] button[aria-expanded="false"]`;
  if (await d.findSelectorRect(detailsToggle)) {
    await d.clickSelector(detailsToggle, {
      moveMs: 340,
      label: "handoff details toggle",
    });
    await d.waitForExpression(
      `Boolean(document.querySelector(${JSON.stringify(DRAWER)})?.querySelector('[role="separator"] button[aria-expanded="true"]'))`,
      { label: "expanded handoff details" },
    );
    await d.hold(1100, "handoff-details-expanded");
  }

  // 7. Focus the drawer composer and type a short follow-up.
  await d.clickSelector(composerSelector, {
    moveMs: 440,
    label: "workstream composer textarea",
  });
  await d.waitForExpression(
    `document.activeElement === document.querySelector(${JSON.stringify(composerSelector)})`,
    { label: "composer focus" },
  );
  const followUp = "Great, pick up from the handoff and finish the retry fix.";
  await d.typeText(followUp);
  await d.waitForExpression(
    `document.querySelector(${JSON.stringify(composerSelector)})?.value === ${JSON.stringify(followUp)}`,
    { label: "typed follow-up" },
  );
  await d.hold(340, "follow-up-typed");

  // 8. Send the follow-up and wait for the assistant reply that uses the handoff.
  const sendRect =
    (await d.findSelectorRect(`${DRAWER} [data-testid="composer-column"] button[aria-label="Send"]`)) ||
    (await d.waitForRect(
      () => d.findSelectorRect(`${DRAWER} button[aria-label="Send"]`),
      { label: "send button" },
    ));
  await d.moveCursor(sendRect, { durationMs: 360 });
  await d.sleep(110);
  await d.click(sendRect);
  await d.waitForText("Picking up the recent context from Claude Sonnet 4.5", {
    timeoutMs: 10_000,
  });
  await d.evaluate(
    `(() => {
      const drawer = document.querySelector(${JSON.stringify(DRAWER)});
      const nodes = Array.from(drawer?.querySelectorAll('[data-message-id]') ?? []);
      const reply = nodes.find((node) => (node.textContent || "").includes("Picking up the recent context from Claude Sonnet 4.5"));
      if (reply) reply.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
      return Boolean(reply);
    })()`,
  );
  await d.sleep(450);
  await d.hold(1800, "response-shown");
  await d.hold(800, "recording-complete");
}
