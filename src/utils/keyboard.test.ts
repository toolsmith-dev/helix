import { afterEach, describe, expect, it } from "vitest";
import {
  findShortcutConflicts,
  formatShortcutForDisplay,
  formatShortcutTokens,
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
  isShortcutRecorderActive,
  isTerminalFocused,
} from "./keyboard";

describe("keyboard utility", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("detects IME composing events across standard, React nativeEvent, keyCode 229, and Process key", () => {
    expect(isComposingEvent({ isComposing: true })).toBe(true);
    expect(isComposingEvent({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isComposingEvent({ keyCode: 229 })).toBe(true);
    expect(isComposingEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isComposingEvent({ key: "Process" })).toBe(true);
    expect(isComposingEvent({ isComposing: false, keyCode: 65, key: "a" })).toBe(
      false,
    );
    expect(isComposingEvent(null)).toBe(false);
  });

  it("detects editable elements including inputs, textareas, selects, contentEditable, and role=textbox", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    const childInTextbox = document.createElement("span");
    textbox.appendChild(childInTextbox);
    const button = document.createElement("button");

    expect(isEditableElement(input)).toBe(true);
    expect(isEditableElement(textarea)).toBe(true);
    expect(isEditableElement(select)).toBe(true);
    expect(isEditableElement(editable)).toBe(true);
    expect(isEditableElement(childInTextbox)).toBe(true);
    expect(isEditableElement(button)).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });

  it("detects terminal focus via xterm classes and data-terminal-panel attributes", () => {
    const xtermWrapper = document.createElement("div");
    xtermWrapper.className = "xterm";
    const helper = document.createElement("textarea");
    helper.className = "xterm-helper-textarea";
    xtermWrapper.appendChild(helper);
    document.body.appendChild(xtermWrapper);

    const panel = document.createElement("div");
    panel.setAttribute("data-terminal-panel", "true");
    const inner = document.createElement("div");
    panel.appendChild(inner);
    document.body.appendChild(panel);

    const outside = document.createElement("button");
    document.body.appendChild(outside);

    expect(isTerminalFocused(helper)).toBe(true);
    expect(isTerminalFocused(inner)).toBe(true);
    expect(isTerminalFocused(outside)).toBe(false);

    helper.focus();
    expect(isTerminalFocused(null)).toBe(true);
  });

  it("detects open modal dialogs and active shortcut recorders", () => {
    expect(hasOpenModalDialog()).toBe(false);
    expect(isShortcutRecorderActive()).toBe(false);

    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    document.body.appendChild(dlg);
    expect(hasOpenModalDialog()).toBe(true);

    const recorder = document.createElement("button");
    recorder.setAttribute("data-shortcut-recorder-active", "true");
    document.body.appendChild(recorder);
    expect(isShortcutRecorderActive()).toBe(true);
  });

  it("formats shortcut tokens and inline strings per platform (macOS vs Win/Linux)", () => {
    expect(formatShortcutTokens("Ctrl+Shift+[", false)).toEqual([
      "Ctrl",
      "Shift",
      "[",
    ]);
    expect(formatShortcutTokens("Ctrl+Shift+[", true)).toEqual(["⌘", "⇧", "["]);
    expect(formatShortcutTokens("Ctrl+Alt+M", true)).toEqual(["⌘", "⌥", "M"]);
    expect(formatShortcutTokens("Shift+Tab", true)).toEqual(["⇧", "⇥"]);
    expect(formatShortcutTokens("Escape", false)).toEqual(["Esc"]);

    expect(formatShortcutForDisplay("Ctrl+B", false)).toBe("Ctrl+B");
    expect(formatShortcutForDisplay("Ctrl+B", true)).toBe("⌘B");
    expect(formatShortcutForDisplay("Mod+Alt+D", true)).toBe("⌘⌥D");
    expect(formatShortcutForDisplay("", false)).toBe("");
  });

  it("detects shortcut conflicts across bindings while ignoring empty bindings", () => {
    const conflicts = findShortcutConflicts({
      a: "Ctrl+B",
      b: "Ctrl+J",
      c: "ctrl+b",
      d: "",
      e: "",
    });
    expect(conflicts).toEqual({
      a: ["c"],
      c: ["a"],
    });
  });
});
