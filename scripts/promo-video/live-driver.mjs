/**
 * Shared CDP interaction driver for scripted live promo captures.
 *
 * Zero dependencies: uses Runtime.evaluate plus Input.dispatchMouseEvent /
 * Input.insertText / Input.dispatchKeyEvent, and moves the synthetic cursor
 * overlay injected by `capture-live-demo.mjs`.
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function easeInOutCubic(k) {
  return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
}

function rectFromClientRectExpr(elVar = "el") {
  return `(() => { const rect = ${elVar}.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }; })()`;
}

export const SIMPLE_MODE_BAR_SELECTOR = '[data-testid="simple-mode-bar"]';
export const UI_MODE_SIMPLE_SELECTOR = '[data-testid="ui-mode-simple"]';
export const UI_MODE_ADVANCED_SELECTOR = '[data-testid="ui-mode-advanced"]';

const KEY_CODES = {
  Escape: 27,
  Enter: 13,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
};

export function createLiveDriver(cdp, { pace = 1, mark = () => {} } = {}) {
  const scaled = (ms) => ms * pace;

  const evaluate = async (expression, { awaitPromise = true } = {}) => {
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
  };

  const findSelectorRect = async (selector) => {
    const expression = `(() => {
      const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const el = nodes.find((node) => {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      });
      if (!el) return null;
      return ${rectFromClientRectExpr("el")};
    })()`;
    return evaluate(expression);
  };

  const findTextRect = async ({ selector, text, root = null, exact = false }) => {
    const expression = `(() => {
      const root = ${root ? `document.querySelector(${JSON.stringify(root)})` : "document"};
      if (!root) return null;
      const wanted = ${JSON.stringify(text)};
      const exact = ${JSON.stringify(exact)};
      const nodes = Array.from(root.querySelectorAll(${JSON.stringify(selector)}));
      const match = nodes.find((node) => {
        const content = (node.textContent || "").replace(/\\s+/g, " ").trim();
        const okText = exact ? content === wanted : content.includes(wanted);
        if (!okText) return false;
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      });
      if (!match) return null;
      return ${rectFromClientRectExpr("match")};
    })()`;
    return evaluate(expression);
  };

  const findAriaLabelRect = async ({
    selector = "button",
    label,
    exact = true,
  }) => {
    const expression = `(() => {
      const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const wanted = ${JSON.stringify(label)};
      const exact = ${JSON.stringify(exact)};
      const match = nodes.find((node) => {
        const aria = (node.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
        const title = (node.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
        const ok = exact
          ? (aria === wanted || title === wanted)
          : (aria.includes(wanted) || title.includes(wanted));
        if (!ok) return false;
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      });
      if (!match) return null;
      return ${rectFromClientRectExpr("match")};
    })()`;
    return evaluate(expression);
  };

  const waitForRect = async (finder, { timeoutMs = 12_000, label = "element" } = {}) => {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
      try {
        const rect = await finder();
        if (rect) return rect;
      } catch (err) {
        lastError = err;
      }
      await sleep(80);
    }
    throw new Error(
      `Timed out waiting for ${label}${lastError ? `: ${lastError.message || lastError}` : ""}`,
    );
  };

  const waitForExpression = async (
    expression,
    { timeoutMs = 12_000, label = "condition" } = {},
  ) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(80);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  const waitForSelector = async (selector, options = {}) =>
    waitForRect(() => findSelectorRect(selector), {
      label: options.label || `selector ${selector}`,
      timeoutMs: options.timeoutMs,
    });

  const waitForGone = async (selector, { timeoutMs = 12_000, label = selector } = {}) =>
    waitForExpression(
      `!document.querySelector(${JSON.stringify(selector)})`,
      { timeoutMs, label: `${label} to close` },
    );

  const waitForText = async (text, { timeoutMs = 12_000, label = `text "${text}"` } = {}) =>
    waitForExpression(
      `document.body.innerText.includes(${JSON.stringify(text)})`,
      { timeoutMs, label },
    );

  const scrollSelectorIntoView = async (selector, { block = "center" } = {}) => {
    const moved = await evaluate(
      `(() => {
        const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const el = nodes.find((node) => {
          const rect = node.getBoundingClientRect();
          const style = window.getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
        });
        if (!el) return false;
        el.scrollIntoView({ block: ${JSON.stringify(block)}, inline: "nearest", behavior: "auto" });
        return true;
      })()`,
    );
    return Boolean(moved);
  };

  const scrollTextIntoView = async ({ selector = "*", text, block = "center" } = {}) => {
    const moved = await evaluate(
      `(() => {
        const wanted = ${JSON.stringify(String(text ?? ""))};
        const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const matches = nodes.filter((node) => {
          const rect = node.getBoundingClientRect();
          const content = (node.textContent || "").replace(/\\s+/g, " ").trim();
          return rect.width > 0 && rect.height > 0 && content.includes(wanted);
        });
        if (matches.length === 0) return false;
        matches.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
        matches[0].scrollIntoView({ block: ${JSON.stringify(block)}, inline: "nearest", behavior: "auto" });
        return true;
      })()`,
    );
    return Boolean(moved);
  };

  const ensureVisible = async (selector, { timeoutMs = 12_000, label = selector } = {}) => {
    await waitForSelector(selector, { timeoutMs, label });
    // Bring the element into view inside any scrollable ancestor (modal bodies,
    // sidebars, settings nav) without moving the page when it is already visible.
    await scrollSelectorIntoView(selector, { block: "nearest" });
    await sleep(scaled(120));
    let rect = await waitForSelector(selector, { timeoutMs, label });
    const viewport = await evaluate("({ width: window.innerWidth, height: window.innerHeight })");
    if (rect.top < 0 || rect.bottom > viewport.height || rect.left < 0 || rect.right > viewport.width) {
      await scrollSelectorIntoView(selector, { block: "center" });
      await sleep(scaled(250));
      rect = await waitForSelector(selector, { timeoutMs, label });
    }
    return rect;
  };

  const moveCursor = async (pos, { durationMs = 450 } = {}) => {
    const duration = scaled(durationMs);
    const start = await evaluate("window.__helixCursor.getPosition()");
    const steps = Math.max(8, Math.round(duration / 22));
    for (let step = 1; step <= steps; step += 1) {
      const k = step / steps;
      const eased = easeInOutCubic(k);
      const px = start.x + (pos.x - start.x) * eased;
      const py = start.y + (pos.y - start.y) * eased;
      await evaluate(`window.__helixCursor.setPos(${px.toFixed(2)}, ${py.toFixed(2)})`);
      await sleep(duration / steps);
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
  };

  const click = async (pos, { holdMs = 80 } = {}) => {
    await evaluate("window.__helixCursor.press()");
    await sleep(scaled(35));
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: pos.x,
      y: pos.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await sleep(scaled(holdMs));
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: pos.x,
      y: pos.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await evaluate("window.__helixCursor.release()");
  };

  const clickSelector = async (
    selector,
    { moveMs = 450, holdMs = 80, label = selector } = {},
  ) => {
    const rect = await ensureVisible(selector, { label });
    await moveCursor(rect, { durationMs: moveMs });
    await sleep(scaled(120));
    await click(rect, { holdMs });
    return rect;
  };

  const clickText = async ({
    selector,
    text,
    root = null,
    exact = false,
    moveMs = 450,
    label = text,
  }) => {
    const rect = await waitForRect(
      () => findTextRect({ selector, text, root, exact }),
      { label },
    );
    await moveCursor(rect, { durationMs: moveMs });
    await sleep(scaled(120));
    await click(rect);
    return rect;
  };

  const clickAriaLabel = async ({
    selector = "button",
    label,
    exact = true,
    moveMs = 450,
    holdMs = 80,
  } = {}) => {
    const rect = await waitForRect(
      () => findAriaLabelRect({ selector, label, exact }),
      { label: `aria-label "${label}"` },
    );
    await moveCursor(rect, { durationMs: moveMs });
    await sleep(scaled(120));
    await click(rect, { holdMs });
    return rect;
  };

  const typeText = async (text, { chunkDelayMs = 85 } = {}) => {
    const chunks = String(text).match(/\S+\s*/g) || [String(text)];
    for (const chunk of chunks) {
      await cdp.send("Input.insertText", { text: chunk });
      await sleep(scaled(chunkDelayMs));
    }
  };

  const typeInto = async (selector, text, { replace = true } = {}) => {
    await clickSelector(selector, { moveMs: 360, label: `input ${selector}` });
    await waitForExpression(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el) && (document.activeElement === el || el.contains(document.activeElement)); })()`,
      { label: `focus on ${selector}` },
    );
    if (replace) {
      await evaluate(
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          if (typeof el.select === "function") {
            el.select();
            return true;
          }
          if (typeof el.setSelectionRange === "function") {
            el.setSelectionRange(0, String(el.value ?? "").length);
            return true;
          }
          return false;
        })()`,
      );
      await sleep(scaled(60));
    }
    await typeText(text);
  };

  const pressKey = async (key) => {
    const vk = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const params = {
      key,
      code: key,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    };
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  };

  const hold = async (ms, label = null) => {
    await sleep(scaled(ms));
    if (label) mark(label);
  };

  const isSimpleMode = async () =>
    Boolean(await findSelectorRect(SIMPLE_MODE_BAR_SELECTOR));

  const ensureSimpleMode = async ({
    holdMs = 0,
    label = "simple-mode",
  } = {}) => {
    if (await isSimpleMode()) {
      if (holdMs > 0) await hold(holdMs, label);
      return { already: true, mode: "simple" };
    }
    await clickSelector(UI_MODE_SIMPLE_SELECTOR, {
      moveMs: 340,
      holdMs: 75,
      label: "Simple mode toggle",
    });
    await waitForSelector(SIMPLE_MODE_BAR_SELECTOR, {
      label: "Simple mode bar",
    });
    await waitForExpression(
      `document.querySelector(${JSON.stringify(UI_MODE_SIMPLE_SELECTOR)})?.getAttribute("aria-pressed") === "true"`,
      { label: "Simple mode selected" },
    );
    await sleep(scaled(160));
    if (holdMs > 0) await hold(holdMs, label);
    return { already: false, mode: "simple" };
  };

  const enterAdvancedMode = async ({
    holdMs = 0,
    label = "advanced-mode",
  } = {}) => {
    if (!(await isSimpleMode())) {
      if (holdMs > 0) await hold(holdMs, label);
      return { already: true, mode: "advanced" };
    }
    await clickSelector(UI_MODE_ADVANCED_SELECTOR, {
      moveMs: 340,
      holdMs: 75,
      label: "Advanced mode toggle",
    });
    await waitForExpression(
      `!document.querySelector(${JSON.stringify(SIMPLE_MODE_BAR_SELECTOR)})`,
      { label: "Simple mode bar to close" },
    );
    await waitForExpression(
      `document.querySelector(${JSON.stringify(UI_MODE_ADVANCED_SELECTOR)})?.getAttribute("aria-pressed") === "true"`,
      { label: "Advanced mode selected" },
    );
    await sleep(scaled(180));
    if (holdMs > 0) await hold(holdMs, label);
    return { already: false, mode: "advanced" };
  };

  const returnToSimpleMode = async ({
    holdMs = 0,
    label = "simple-mode-restored",
  } = {}) =>
    ensureSimpleMode({ holdMs, label });

  /**
   * Explicit per-flow helper for the rare interaction that requires Advanced
   * mode. Capture always starts in Simple mode; only wrap the Advanced-only
   * steps, and always restore Simple mode afterwards unless `restore` is false.
   */
  const withAdvancedMode = async (
    fn,
    {
      holdMs = 600,
      restoreHoldMs = 420,
      label = "advanced-mode",
      restoreLabel = "simple-mode-restored",
      restore = true,
    } = {},
  ) => {
    const wasSimple = await isSimpleMode();
    if (wasSimple) await enterAdvancedMode({ holdMs, label });
    try {
      return await fn();
    } finally {
      if (wasSimple && restore) {
        await returnToSimpleMode({ holdMs: restoreHoldMs, label: restoreLabel });
      }
    }
  };

  return {
    cdp,
    scaled,
    sleep,
    hold,
    mark,
    evaluate: (expression, options) => evaluate(expression, options),
    findSelectorRect,
    findTextRect,
    findAriaLabelRect,
    waitForRect,
    waitForSelector,
    waitForGone,
    waitForExpression,
    waitForText,
    scrollSelectorIntoView,
    scrollTextIntoView,
    ensureVisible,
    moveCursor,
    click,
    clickSelector,
    clickText,
    clickAriaLabel,
    typeText,
    typeInto,
    pressKey,
    isSimpleMode,
    ensureSimpleMode,
    enterAdvancedMode,
    returnToSimpleMode,
    withAdvancedMode,
  };
}
