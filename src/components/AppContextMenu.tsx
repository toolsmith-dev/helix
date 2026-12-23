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

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) {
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

      if (isTextInput && editable) {
        e.preventDefault();
        const start = editable.selectionStart ?? 0;
        const end = editable.selectionEnd ?? start;
        const selectedText = editable.value.slice(start, end);
        const pos = clampMenuPosition(e.clientX, e.clientY, 196, 170);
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

      const selection = window.getSelection();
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
        e.preventDefault();
        const menuHeight = hasSelectedText
          ? selectedMarkdown !== null
            ? 184
            : 148
          : 96;
        const pos = clampMenuPosition(e.clientX, e.clientY, 196, menuHeight);
        setMenu({
          x: pos.x,
          y: pos.y,
          kind: "link",
          editableEl: null,
          selStart: 0,
          selEnd: 0,
          selectedText: hasSelectedText ? selectedText : "",
          selectedMarkdown: hasSelectedText ? selectedMarkdown : null,
          link: resolvedLink,
        });
        return;
      }

      if (hasSelectedText) {
        e.preventDefault();
        const hasMarkdown = selectedMarkdown !== null;
        const pos = clampMenuPosition(
          e.clientX,
          e.clientY,
          hasMarkdown ? 196 : 180,
          hasMarkdown ? 96 : 60,
        );
        setMenu({
          x: pos.x,
          y: pos.y,
          kind: "selection",
          editableEl: null,
          selStart: 0,
          selEnd: 0,
          selectedText,
          selectedMarkdown,
          link: null,
        });
        return;
      }

      // Suppress default WebView2/browser context menu on non-editable app chrome
      e.preventDefault();
      setMenu(null);
    };

    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    const handleDismiss = () => setMenu(null);

    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("blur", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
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
