/**
 * Shared keyboard guards, focus detection, and platform-aware keycap formatting.
 */

export interface ComposingLikeEvent {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

/**
 * Detect macOS / iOS platforms for rendering ⌘ / ⌥ / ⇧ keycaps vs Ctrl / Alt / Shift.
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const platform =
    nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Returns true if the keyboard event is part of an active IME composition
 * (critical for CJK input so shortcuts never fire mid-composition).
 */
export function isComposingEvent(e: ComposingLikeEvent | null | undefined): boolean {
  if (!e) return false;
  if (e.isComposing || e.nativeEvent?.isComposing) return true;
  if (e.keyCode === 229 || e.nativeEvent?.keyCode === 229) return true;
  if (e.key === "Process") return true;
  return false;
}

/**
 * Returns true if the event target is an editable text input, textarea, select,
 * or contentEditable surface.
 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined") return false;
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (target.isContentEditable) return true;
  if (
    typeof target.closest === "function" &&
    target.closest('[contenteditable="true"], [role="textbox"]')
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true if the event target (or currently focused element) is inside an
 * xterm / interactive terminal surface so terminal control chords (e.g. Ctrl+B for tmux)
 * are yielded cleanly.
 */
export function isTerminalFocused(target?: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined") return false;
  const resolveEl = (node: EventTarget | null | undefined): HTMLElement | null => {
    if (node instanceof HTMLElement) return node;
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      return document.activeElement;
    }
    return null;
  };
  const el = resolveEl(target);
  if (!el) return false;
  if (
    el.classList?.contains("xterm-helper-textarea") ||
    el.classList?.contains("xterm")
  ) {
    return true;
  }
  if (typeof el.closest === "function") {
    return Boolean(
      el.closest(
        '.xterm, .xterm-helper-textarea, [data-terminal-container="true"], [data-terminal-panel="true"]',
      ),
    );
  }
  return false;
}

/**
 * Returns true if a modal dialog or alertdialog is currently open in the DOM.
 */
export function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [data-modal-dialog="true"]',
    ),
  );
}

/**
 * Returns true if a shortcut recorder input in Settings is currently active.
 */
export function isShortcutRecorderActive(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[data-shortcut-recorder-active="true"]'));
}

/**
 * Split a normalized shortcut string (e.g. "Ctrl+Shift+[", "Mod+Alt+M", "Escape")
 * into platform-appropriate display tokens for rendering <kbd> keycaps.
 */
export function formatShortcutTokens(
  shortcut: string | null | undefined,
  mac: boolean = isMacPlatform(),
): string[] {
  if (!shortcut || !shortcut.trim()) return [];
  const rawParts = shortcut
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);

  return rawParts.map((part) => {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "mod" || lower === "cmd" || lower === "meta") {
      return mac ? "⌘" : "Ctrl";
    }
    if (lower === "alt" || lower === "option") {
      return mac ? "⌥" : "Alt";
    }
    if (lower === "shift") {
      return mac ? "⇧" : "Shift";
    }
    if (lower === "escape" || lower === "esc") {
      return "Esc";
    }
    if (lower === "enter") {
      return mac ? "↵" : "Enter";
    }
    if (lower === "tab") {
      return mac ? "⇥" : "Tab";
    }
    if (lower === "arrowup") return "↑";
    if (lower === "arrowdown") return "↓";
    if (lower === "arrowleft") return "←";
    if (lower === "arrowright") return "→";
    if (lower === "backspace") return mac ? "⌫" : "Backspace";
    if (lower === "delete") return mac ? "⌦" : "Del";
    if (lower === "space") return "Space";
    return part;
  });
}

/**
 * Format a shortcut string for compact inline display (e.g. "⌘B" on macOS, "Ctrl+B" on Win/Linux).
 */
export function formatShortcutForDisplay(
  shortcut: string | null | undefined,
  mac: boolean = isMacPlatform(),
): string {
  const tokens = formatShortcutTokens(shortcut, mac);
  if (tokens.length === 0) return "";
  return mac ? tokens.join("") : tokens.join("+");
}

/**
 * Detect conflicting shortcut bindings across a registry map.
 * Returns a map of shortcutId -> array of other shortcutIds sharing the same chord.
 */
export function findShortcutConflicts<K extends string>(
  shortcuts: Record<K, string>,
): Partial<Record<K, K[]>> {
  const byChord = new Map<string, K[]>();
  for (const [id, chord] of Object.entries(shortcuts) as Array<[K, string]>) {
    const trimmed = typeof chord === "string" ? chord.trim().toLowerCase() : "";
    if (!trimmed) continue;
    const list = byChord.get(trimmed);
    if (list) {
      list.push(id);
    } else {
      byChord.set(trimmed, [id]);
    }
  }
  const conflicts: Partial<Record<K, K[]>> = {};
  for (const ids of byChord.values()) {
    if (ids.length > 1) {
      for (const id of ids) {
        conflicts[id] = ids.filter((other) => other !== id);
      }
    }
  }
  return conflicts;
}
