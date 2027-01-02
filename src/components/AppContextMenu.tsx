import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, FileCode2, Link2 } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openFileLink } from "../api";
import { isLocalBackend } from "../backend";
import { selectionToMarkdown } from "../utils/selectionToMarkdown";

export interface ResolvedLinkTarget {
  kind: "external" | "file";
  copyText: string;
  openTarget: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  kind: "editable" | "selection" | "link";
  editableEl: HTMLInputElement | HTMLTextAreaElement | null;
  selStart: number;
  selEnd: number;
  selectedText: string;
  selectedMarkdown: string | null;
  link: ResolvedLinkTarget | null;
}

interface PendingTouchCandidate {
  target: Element | null;
}

export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const TOUCH_SETTLE_MS = 350;

export function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  const matches = (query: string): boolean => {
    try {
      return Boolean(window.matchMedia(query)?.matches);
    } catch {
      return false;
    }
  };
  return matches("(pointer: coarse)") || matches("(hover: none)");
}

export function computeTouchMenuPosition(
  rect: AnchorRect,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  gap = 8,
  margin = 8,
): { x: number; y: number } {
  const centerX = (rect.left + rect.right) / 2;
  const maxX = Math.max(margin, viewportWidth - menuWidth - margin);
  const x = Math.max(margin, Math.min(centerX - menuWidth / 2, maxX));

  const belowY = rect.bottom + gap;
  const aboveY = rect.top - gap - menuHeight;
  const maxY = Math.max(margin, viewportHeight - menuHeight - margin);
  const fitsBelow = belowY + menuHeight <= viewportHeight - margin;
  const y = Math.max(margin, Math.min(fitsBelow ? belowY : aboveY, maxY));

  return { x, y };
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(
    navigator.platform || navigator.userAgent || "",
  );
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function resolveAnchorLink(
  anchor: HTMLAnchorElement,
): ResolvedLinkTarget | null {
  const rawHref = anchor.getAttribute("href")?.trim() ?? "";
  if (!rawHref || rawHref === "#" || rawHref.startsWith("#")) {
    return null;
  }

  if (/^helix-file:\/\//i.test(rawHref)) {
    const withoutScheme = rawHref.slice("helix-file://".length);
    const hashIdx = withoutScheme.indexOf("#");
    const rawPath = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
    const decoded = decodeSafely(rawPath).trim();
    if (!decoded) return null;
    if (/^https?:\/\//i.test(decoded)) {
      return { kind: "external", copyText: decoded, openTarget: decoded };
    }
    return { kind: "file", copyText: decoded, openTarget: decoded };
  }

  if (/^file:\/\//i.test(rawHref)) {
    const withoutFragment = rawHref.split("#")[0];
    let path = withoutFragment.slice("file://".length);
    if (/^\/[A-Za-z]:/.test(path)) {
      path = path.slice(1);
    }
    const decoded = decodeSafely(path).trim();
    if (!decoded) return null;
    return { kind: "file", copyText: decoded, openTarget: decoded };
  }

  if (/^mailto:.+/i.test(rawHref)) {
    return { kind: "external", copyText: rawHref, openTarget: rawHref };
  }

  if (/^https?:\/\//i.test(rawHref)) {
    try {
      const parsed = new URL(rawHref);
      if (!parsed.host) return null;
    } catch {
      return null;
    }
    return { kind: "external", copyText: rawHref, openTarget: rawHref };
  }

  return null;
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return typeof document.execCommand === "function"
      ? document.execCommand("copy")
      : false;
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  fallbackCopyText(text);
}

function clampMenuPosition(
  clientX: number,
  clientY: number,
  menuWidth: number,
  menuHeight: number,
): { x: number; y: number } {
  const maxX = Math.max(8, window.innerWidth - menuWidth);
  const maxY = Math.max(8, window.innerHeight - menuHeight);
  return {
    x: Math.max(8, Math.min(clientX, maxX)),
    y: Math.max(8, Math.min(clientY, maxY)),
  };
}

interface SelectionLinkMenuContent {
  kind: "selection" | "link";
  selectedText: string;
  selectedMarkdown: string | null;
  link: ResolvedLinkTarget | null;
}

function selectionRangeRect(selection: Selection | null): AnchorRect | null {
  if (
    !selection ||
    typeof selection.rangeCount !== "number" ||
    selection.rangeCount === 0 ||
    typeof selection.getRangeAt !== "function"
  ) {
    return null;
  }
  try {
    const range = selection.getRangeAt(0);
    if (!range || typeof range.getBoundingClientRect !== "function") {
      return null;
    }
    const rect = range.getBoundingClientRect();
    if (!rect) return null;
    const anchor = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    };
    const hasBounds =
      anchor.left !== 0 ||
      anchor.top !== 0 ||
      anchor.right !== 0 ||
      anchor.bottom !== 0;
    return hasBounds ? anchor : null;
  } catch {
    return null;
  }
}

function elementAnchorRect(element: Element | null): AnchorRect | null {
  if (!element || typeof element.getBoundingClientRect !== "function") {
    return null;
  }
  const rect = element.getBoundingClientRect();
  if (!rect) return null;
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  };
}

function resolveSelectionLinkMenu(
  selection: Selection | null,
  target: Element | null,
): SelectionLinkMenuContent | null {
  const selectedText = selection?.toString() ?? "";
  const hasSelectedText = selectedText.trim().length > 0;
  const capturedMarkdown = hasSelectedText
    ? selectionToMarkdown(selection, target)
    : null;
  const selectedMarkdown = capturedMarkdown?.isRichOrMarkdown
    ? capturedMarkdown.markdown
    : null;

  const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
  const resolvedLink = anchor ? resolveAnchorLink(anchor) : null;
  if (resolvedLink) {
    return {
      kind: "link",
      selectedText: hasSelectedText ? selectedText : "",
      selectedMarkdown: hasSelectedText ? selectedMarkdown : null,
      link: resolvedLink,
    };
  }
  if (hasSelectedText) {
    return {
      kind: "selection",
      selectedText,
      selectedMarkdown,
      link: null,
    };
  }
  return null;
}

function contextMenuSize(
  kind: ContextMenuState["kind"],
  hasSelection: boolean,
  hasMarkdown: boolean,
): { width: number; height: number } {
  switch (kind) {
    case "editable":
      return { width: 196, height: 170 };
    case "link":
      if (!hasSelection) return { width: 196, height: 96 };
      return hasMarkdown
        ? { width: 196, height: 184 }
        : { width: 196, height: 148 };
    case "selection":
      return hasMarkdown
        ? { width: 196, height: 96 }
        : { width: 180, height: 60 };
  }
}

function resolveTouchAnchorRect(
  selection: Selection | null,
  hasSelectedText: boolean,
  kind: SelectionLinkMenuContent["kind"],
  anchor: HTMLAnchorElement | null,
  target: Element | null,
): AnchorRect | null {
  if (hasSelectedText) {
    return (
      selectionRangeRect(selection) ??
      elementAnchorRect(anchor) ??
      elementAnchorRect(target)
    );
  }
  if (kind === "link") {
    return elementAnchorRect(anchor) ?? elementAnchorRect(target);
  }
  return null;
}

function setReactInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
  caretPos: number,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.focus();
  try {
    el.setSelectionRange(caretPos, caretPos);
  } catch {
    // Some input types (e.g. email/number) do not support setSelectionRange
  }
}

export default function AppContextMenu() {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const touchActiveRef = useRef(false);
  const lastTouchTimeRef = useRef(0);
  const pendingTouchCandidateRef = useRef<PendingTouchCandidate | null>(null);
  const settleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearSettleTimer = () => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };

    const cancelPendingTouchShow = () => {
      clearSettleTimer();
      pendingTouchCandidateRef.current = null;
    };

    const showSettledTouchMenu = () => {
      const candidate = pendingTouchCandidateRef.current;
      if (!candidate) return;
      pendingTouchCandidateRef.current = null;

      const target =
        candidate.target && candidate.target.isConnected
          ? candidate.target
          : null;
      const selection = window.getSelection();
      const content = resolveSelectionLinkMenu(selection, target);
      if (!content) return;

      const hasSelection = content.selectedText.length > 0;
      const size = contextMenuSize(
        content.kind,
        hasSelection,
        content.selectedMarkdown !== null,
      );
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      const rect =
        resolveTouchAnchorRect(
          selection,
          hasSelection,
          content.kind,
          anchor,
          target,
        ) ?? { left: 0, top: 0, right: 0, bottom: 0 };
      const pos = computeTouchMenuPosition(
        rect,
        size.width,
        size.height,
        window.innerWidth,
        window.innerHeight,
      );
      setMenu({
        x: pos.x,
        y: pos.y,
        kind: content.kind,
        editableEl: null,
        selStart: 0,
        selEnd: 0,
        selectedText: content.selectedText,
        selectedMarkdown: content.selectedMarkdown,
        link: content.link,
      });
    };

    const scheduleSettledTouchShow = () => {
      clearSettleTimer();
      if (!pendingTouchCandidateRef.current) return;
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null;
        if (!pendingTouchCandidateRef.current) return;
        if (touchActiveRef.current) return;
        showSettledTouchMenu();
      }, TOUCH_SETTLE_MS);
    };

    const onTouchStart = () => {
      touchActiveRef.current = true;
      lastTouchTimeRef.current = Date.now();
      cancelPendingTouchShow();
    };

    const onTouchEndOrCancel = (e: TouchEvent) => {
      lastTouchTimeRef.current = Date.now();
      const touches = e.touches;
      touchActiveRef.current = Boolean(
        touches && typeof touches.length === "number" && touches.length > 0,
      );
      if (pendingTouchCandidateRef.current) {
        scheduleSettledTouchShow();
      }
    };

    const onSelectionChange = () => {
      if (!pendingTouchCandidateRef.current) return;
      scheduleSettledTouchShow();
    };

    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) {
        cancelPendingTouchShow();
        setMenu(null);
        return;
      }
      const rawTarget = e.target;
      const target =
        rawTarget instanceof Element
          ? rawTarget
          : rawTarget instanceof Node
            ? rawTarget.parentElement
            : null;
      if (target?.closest?.('[data-allow-native-context-menu="true"]')) {
        cancelPendingTouchShow();
        setMenu(null);
        return;
      }

      const editable = target?.closest?.("input, textarea") as
        | HTMLInputElement
        | HTMLTextAreaElement
        | null;
      const isTextInput =
        editable &&
        !(
          editable instanceof HTMLInputElement &&
          [
            "button",
            "checkbox",
            "color",
            "file",
            "hidden",
            "image",
            "radio",
            "range",
            "reset",
            "submit",
          ].includes((editable.type || "text").toLowerCase())
        );

      const coarsePointer = isCoarsePointerDevice();

      if (isTextInput && editable) {
        if (coarsePointer) {
          cancelPendingTouchShow();
          setMenu(null);
          return;
        }
        e.preventDefault();
        const start = editable.selectionStart ?? 0;
        const end = editable.selectionEnd ?? start;
        const selectedText = editable.value.slice(start, end);
        const size = contextMenuSize("editable", selectedText.length > 0, false);
        const pos = clampMenuPosition(
          e.clientX,
          e.clientY,
          size.width,
          size.height,
        );
        setMenu({
          x: pos.x,
          y: pos.y,
          kind: "editable",
          editableEl: editable,
          selStart: start,
          selEnd: end,
          selectedText,
          selectedMarkdown: null,
          link: null,
        });
        return;
      }

      if (coarsePointer) {
        e.preventDefault();
        clearSettleTimer();
        pendingTouchCandidateRef.current = { target };
        setMenu(null);
        scheduleSettledTouchShow();
        return;
      }

      const selection = window.getSelection();
      const content = resolveSelectionLinkMenu(selection, target);
      if (content) {
        e.preventDefault();
        const size = contextMenuSize(
          content.kind,
          content.selectedText.length > 0,
          content.selectedMarkdown !== null,
        );
        const pos = clampMenuPosition(
          e.clientX,
          e.clientY,
          size.width,
          size.height,
        );
        setMenu({
          x: pos.x,
          y: pos.y,
          kind: content.kind,
          editableEl: null,
          selStart: 0,
          selEnd: 0,
          selectedText: content.selectedText,
          selectedMarkdown: content.selectedMarkdown,
          link: content.link,
        });
        return;
      }

      // Suppress default WebView2/browser context menu on non-editable app chrome
      e.preventDefault();
      setMenu(null);
    };

    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEndOrCancel, { passive: true });
    window.addEventListener("touchcancel", onTouchEndOrCancel, {
      passive: true,
    });
    window.addEventListener("selectionchange", onSelectionChange, true);
    return () => {
      cancelPendingTouchShow();
      touchActiveRef.current = false;
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEndOrCancel);
      window.removeEventListener("touchcancel", onTouchEndOrCancel);
      window.removeEventListener("selectionchange", onSelectionChange, true);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const handleTouchStart = (e: TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    const handleDismiss = () => setMenu(null);

    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("touchstart", handleTouchStart, { passive: true });
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("blur", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("touchstart", handleTouchStart);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("blur", handleDismiss);
    };
  }, [menu]);

  if (!menu || typeof document === "undefined") return null;

  const mod = isMacPlatform() ? "⌘" : "Ctrl+";
  const hasSelection = menu.selectedText.length > 0;
  const isReadOnly = Boolean(
    menu.editableEl && (menu.editableEl.readOnly || menu.editableEl.disabled),
  );

  const handleCut = () => {
    const { editableEl, selStart, selEnd, selectedText } = menu;
    setMenu(null);
    if (!editableEl || !selectedText || isReadOnly) return;
    void copyTextToClipboard(selectedText);
    const next =
      editableEl.value.slice(0, selStart) + editableEl.value.slice(selEnd);
    setReactInputValue(editableEl, next, selStart);
  };

  const handleCopy = () => {
    const { selectedText, editableEl } = menu;
    setMenu(null);
    if (!selectedText) return;
    void copyTextToClipboard(selectedText);
    editableEl?.focus();
  };

  const handleCopyAsMarkdown = () => {
    const { selectedMarkdown, selectedText } = menu;
    setMenu(null);
    const toCopy = selectedMarkdown ?? selectedText;
    if (!toCopy) return;
    void copyTextToClipboard(toCopy);
  };

  const handleCopyLink = () => {
    const targetLink = menu.link;
    setMenu(null);
    if (!targetLink) return;
    void copyTextToClipboard(targetLink.copyText);
  };

  const handleOpenLink = () => {
    const targetLink = menu.link;
    setMenu(null);
    if (!targetLink) return;
    if (targetLink.kind === "external") {
      if (isLocalBackend()) {
        void openUrl(targetLink.openTarget).catch(() => {});
      } else {
        window.open(targetLink.openTarget, "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (isLocalBackend()) {
      void openFileLink(targetLink.openTarget).catch(() => {});
    } else {
      void copyTextToClipboard(targetLink.copyText);
    }
  };

  const handlePaste = () => {
    const { editableEl, selStart, selEnd } = menu;
    setMenu(null);
    if (!editableEl || isReadOnly || !navigator.clipboard?.readText) return;
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (typeof text !== "string") return;
        const next =
          editableEl.value.slice(0, selStart) +
          text +
          editableEl.value.slice(selEnd);
        setReactInputValue(editableEl, next, selStart + text.length);
      })
      .catch(() => {});
  };

  const handleSelectAll = () => {
    const { editableEl } = menu;
    setMenu(null);
    if (!editableEl) return;
    editableEl.focus();
    editableEl.select();
  };

  const menuAriaLabel =
    menu.kind === "link" && !hasSelection ? "Link actions" : "Edit actions";

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={menuAriaLabel}
      style={{ left: menu.x, top: menu.y }}
      className="fixed z-[100] min-w-[180px] rounded-xl border border-border bg-card text-card-foreground shadow-xl py-1.5 text-xs select-none"
    >
      {menu.kind === "editable" ? (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={!hasSelection || isReadOnly}
            onClick={handleCut}
            className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors text-left"
          >
            <span>Cut</span>
            <span className="text-[11px] text-muted-foreground font-mono">
              {mod}X
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!hasSelection}
            onClick={handleCopy}
            className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors text-left"
          >
            <span>Copy</span>
            <span className="text-[11px] text-muted-foreground font-mono">
              {mod}C
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={isReadOnly}
            onClick={handlePaste}
            className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors text-left"
          >
            <span>Paste</span>
            <span className="text-[11px] text-muted-foreground font-mono">
              {mod}V
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!menu.editableEl?.value.length}
            onClick={handleSelectAll}
            className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors text-left"
          >
            <span>Select All</span>
            <span className="text-[11px] text-muted-foreground font-mono">
              {mod}A
            </span>
          </button>
        </>
      ) : menu.kind === "link" && menu.link ? (
        <>
          {hasSelection && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={handleCopy}
                className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <span className="inline-flex items-center gap-2.5">
                  <Copy className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>Copy</span>
                </span>
                <span className="text-[11px] text-muted-foreground font-mono">
                  {mod}C
                </span>
              </button>
              {menu.selectedMarkdown !== null && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleCopyAsMarkdown}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                >
                  <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>Copy as Markdown</span>
                </button>
              )}
              <div
                role="separator"
                className="my-1 border-t border-border/70"
              />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={handleCopyLink}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
          >
            <Link2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span>Copy Link</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={handleOpenLink}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
          >
            <ExternalLink className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span>Open Link</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={handleCopy}
            className="w-full flex items-center justify-between gap-4 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
          >
            <span className="inline-flex items-center gap-2.5">
              <Copy className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>Copy</span>
            </span>
            <span className="text-[11px] text-muted-foreground font-mono">
              {mod}C
            </span>
          </button>
          {menu.selectedMarkdown !== null && (
            <button
              type="button"
              role="menuitem"
              onClick={handleCopyAsMarkdown}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
            >
              <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>Copy as Markdown</span>
            </button>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}
