import {
  isValidElement,
  lazy,
  memo,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, ChevronDown, Copy, Download, Eye, FileText, FolderOpen, Image as ImageIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  openFileLink,
  readSessionWorkspaceFile,
  revealSessionWorkspaceFile,
} from "../api";
import { isLocalBackend } from "../backend";
import { createAttachmentDataUrlCache } from "../utils/attachmentDataUrlCache";
import { copyImageToClipboard } from "../utils/clipboardImage";
import { startWorkspaceFileDownload } from "../utils/fileDownloads";
import { getUnclosedMermaidSource } from "../utils/mermaidRenderer";
import {
  extractSafeMath,
  remarkRestoreSafeMath,
  type ExtractedMath,
} from "../utils/remarkSafeMath";
import MathExpression from "./MathExpression";
import MarkdownTable, {
  MarkdownTableWrapContext,
  isShortTableCellText,
} from "./MarkdownTable";

const LazyMermaidDiagram = lazy(() => import("./MermaidDiagram"));

function CodeBlock({ children }: { children: React.ReactNode }) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const text = preRef.current?.textContent ?? "";
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="relative group my-2">
      <button
        type="button"
        aria-label="Copy code"
        title="Copy code"
        data-copy-ignore="true"
        onClick={handleCopy}
        className="absolute right-2 top-2 inline-flex items-center gap-1 px-2 py-1 sm:px-1.5 sm:py-0.5 rounded bg-muted/90 hover:bg-accent text-foreground/80 text-[10px] opacity-80 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity"
      >
        {copied ? (
          <>
            <Check className="h-3 w-3 text-emerald-400" />
            Copied
          </>
        ) : (
          <>
            <Copy className="h-3 w-3" />
            Copy
          </>
        )}
      </button>
      <pre
        ref={preRef}
        className="p-3 rounded-lg bg-[hsl(var(--code-bg))] border border-[hsl(var(--code-border))] text-foreground text-xs font-mono overflow-x-auto"
      >
        {children}
      </pre>
    </div>
  );
}

export interface FileOpenRange {
  startLine: number;
  endLine?: number;
}

export type MarkdownMessageVariant = "default" | "compact" | "inline";

interface MarkdownMessageProps {
  content: string;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  onDownloadFile?: (path: string) => void;
  onRevealFile?: (path: string) => void;
  knownFiles?: Array<{ name: string; path: string }>;
  isStreaming?: boolean;
  className?: string;
  title?: string;
  variant?: MarkdownMessageVariant;
  preserveLineBreaks?: boolean;
  stopLinkPropagation?: boolean;
}

const INLINE_FILE_EXT_RE =
  /\.(md|mdx|txt|ts|tsx|js|jsx|mjs|cjs|rs|toml|json|jsonl|yaml|yml|html|htm|css|scss|py|sh|ps1|sql|png|jpe?g|webp|gif|svg)$/i;
const PROSE_FILE_EXT_PATTERN =
  "(?:mdx|md|txt|tsx|ts|jsx|js|mjs|cjs|rs|toml|jsonl|json|yaml|yml|html|htm|scss|css|py|sh|ps1|sql|png|jpeg|jpg|webp|gif|svg)";

function extractInlineText(children: React.ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.every((c) => typeof c === "string")) {
    return children.join("");
  }
  return null;
}

function parseLineRangeFragment(fragment?: string): FileOpenRange | undefined {
  if (!fragment) return undefined;
  const m = fragment.match(/^L?(\d+)(?:[-–]L?(\d+))?$/i);
  if (!m) return undefined;
  const startLine = Number(m[1]);
  if (!Number.isFinite(startLine) || startLine <= 0) return undefined;
  const endLine = m[2] ? Number(m[2]) : undefined;
  return endLine && Number.isFinite(endLine) && endLine >= startLine
    ? { startLine, endLine }
    : { startLine };
}

export function resolveInlineFileTarget(
  raw: string,
  knownFiles?: Array<{ name: string; path: string }>,
): { path: string; range?: FileOpenRange } | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    /[*|?<>…]/.test(trimmed) ||
    trimmed.includes("...") ||
    /^(https?:|mailto:)/i.test(trimmed)
  ) {
    return null;
  }

  let range: FileOpenRange | undefined;
  let base = trimmed;
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    range = parseLineRangeFragment(trimmed.slice(hashIdx + 1));
    base = trimmed.slice(0, hashIdx);
  } else {
    const colonMatch = trimmed.match(/^(.*):(\d+(?:[-–]\d+)?)$/);
    if (colonMatch) {
      base = colonMatch[1];
      range = parseLineRangeFragment(colonMatch[2]);
    }
  }

  const normalized = base.replace(/\\/g, "/");
  if (knownFiles && knownFiles.length > 0) {
    const lower = normalized.toLowerCase();
    const match = knownFiles.find((f) => {
      const fName = f.name.replace(/\\/g, "/").toLowerCase();
      const fPath = f.path.replace(/\\/g, "/").toLowerCase();
      return fName === lower || fPath === lower || fPath.endsWith(`/${lower}`);
    });
    if (match) return { path: match.path, range };
  }

  if (
    (base.includes("/") || base.includes("\\")) &&
    INLINE_FILE_EXT_RE.test(base)
  ) {
    return { path: base, range };
  }
  return null;
}

export function resolveInlineFilePath(
  raw: string,
  knownFiles?: Array<{ name: string; path: string }>,
): string | null {
  return resolveInlineFileTarget(raw, knownFiles)?.path ?? null;
}

const DEVIN_ATTACHMENT_URL_RE =
  /^https:\/\/(?:app|api)\.devin\.ai\/(?:v1\/|v3\/organizations\/[^/]+\/)?attachments\/[^/]+\/([^/\s"'?#]+)/i;

export function isDevinAttachmentUrl(url: string): boolean {
  return DEVIN_ATTACHMENT_URL_RE.test(url.trim());
}

export function parseFileUrlTarget(
  href: string,
): { path: string; range?: FileOpenRange } | null {
  if (isDevinAttachmentUrl(href)) {
    return { path: href.trim() };
  }
  if (href.startsWith("helix-file://")) {
    const hashIdx = href.indexOf("#");
    const rawPath =
      hashIdx >= 0
        ? href.slice("helix-file://".length, hashIdx)
        : href.slice("helix-file://".length);
    const range =
      hashIdx >= 0 ? parseLineRangeFragment(href.slice(hashIdx + 1)) : undefined;
    try {
      return { path: decodeURIComponent(rawPath), range };
    } catch {
      return { path: rawPath, range };
    }
  }
  const filePath = fileUrlToPath(href);
  if (!filePath) return null;
  const hashIdx = href.indexOf("#");
  const range =
    hashIdx >= 0 ? parseLineRangeFragment(href.slice(hashIdx + 1)) : undefined;
  return { path: filePath, range };
}

export function fileUrlToPath(href: string): string | null {
  if (!href.startsWith("file://")) return null;
  const withoutFragment = href.split("#")[0];
  let path = withoutFragment.slice("file://".length);
  if (/^\/[A-Za-z]:/.test(path)) {
    path = path.slice(1);
  }
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function stripHtmlCommentsOutsideCode(content: string): string {
  const fencedParts = content.split(/(```[\s\S]*?```)/g);
  return fencedParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const inlineParts = part.split(/(`[^`]+`)/g);
      return inlineParts
        .map((seg, sIdx) =>
          sIdx % 2 === 1 ? seg : seg.replace(/<!--[\s\S]*?-->/g, ""),
        )
        .join("");
    })
    .join("");
}

const BLOCK_BOUNDARY_LINE_RE =
  /^\s{0,3}(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+|>|(?:[-*_]\s*){3,}$|\|)/;
const TABLE_SEPARATOR_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;

/**
 * Converts single newlines between consecutive prose lines (outside fenced code
 * blocks and Markdown block boundaries) into Markdown hard breaks (`  \n`) so
 * multi-line question strings don't collapse into a single wall of text.
 */
export function preserveSoftLineBreaks(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n");
  const fencedParts = normalized.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  return fencedParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const lines = part.split("\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const cur = lines[i];
        const next = lines[i + 1];
        if (!cur.trim() || !next.trim()) continue;
        if (cur.endsWith("  ") || cur.endsWith("\\")) continue;
        if (BLOCK_BOUNDARY_LINE_RE.test(cur) || BLOCK_BOUNDARY_LINE_RE.test(next)) {
          continue;
        }
        if (TABLE_SEPARATOR_RE.test(cur) || TABLE_SEPARATOR_RE.test(next)) {
          continue;
        }
        lines[i] = `${cur}  `;
      }
      return lines.join("\n");
    })
    .join("");
}

export function linkifyFileAndLineReferences(content: string): string {
  const fileOrLineRe = new RegExp(
    `(?<![\\w/\\\\.-])(?:((?:[A-Za-z0-9_.-]+[\\\\/])*[A-Za-z0-9_-]+\\.${PROSE_FILE_EXT_PATTERN})(?![A-Za-z0-9_])(?::(\\d+(?:[-–]\\d+)?)|#(L\\d+(?:[-–]L?\\d+)?))?|\\b(L\\d+(?:[-–]L?\\d+)?)\\b)`,
    "g",
  );
  const inlineFileCheckRe = new RegExp(
    `^(?:[A-Za-z0-9_.-]+[\\\\/])*[A-Za-z0-9_-]+\\.${PROSE_FILE_EXT_PATTERN}$`,
    "i",
  );

  let currentFile: string | null = null;
  const fencedParts = content.split(/(```[\s\S]*?```)/g);

  return fencedParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const tokenParts = part.split(
        /(\[[^\]]+\]\([^)]+\)|`[^`]+`|ATTACHMENT:"https:\/\/(?:app|api)\.devin\.ai\/(?:v1\/|v3\/organizations\/[^/]+\/)?attachments\/[^/]+\/[^/\s"'?#]+")/gi,
      );
      return tokenParts
        .map((seg, sIdx) => {
          if (sIdx % 2 === 1) {
            const devinMatch = seg.match(
              /^ATTACHMENT:"(https:\/\/(?:app|api)\.devin\.ai\/(?:v1\/|v3\/organizations\/[^/]+\/)?attachments\/[^/]+\/([^/\s"'?#]+))"$/i,
            );
            if (devinMatch) {
              const [, url, name] = devinMatch;
              return `[${name}](helix-file://${encodeURIComponent(url)})`;
            }
            if (seg.startsWith("`") && seg.endsWith("`")) {
              const inner = seg.slice(1, -1).trim();
              const stripped = inner
                .replace(/:\d+(?:[-–]\d+)?$/, "")
                .replace(/#L?\d+(?:[-–]L?\d+)?$/i, "");
              if (inlineFileCheckRe.test(stripped)) {
                currentFile = stripped;
              }
            }
            return seg;
          }
          return seg.replace(
            fileOrLineRe,
            (full, filePath, colonRange, hashRange, standaloneLine) => {
              if (filePath) {
                currentFile = filePath;
                const rangeStr = colonRange
                  ? `#L${colonRange.replace(/[-–]/g, "-L")}`
                  : hashRange
                    ? `#${hashRange.replace(/–/g, "-")}`
                    : "";
                return `[${full}](helix-file://${encodeURIComponent(filePath)}${rangeStr})`;
              }
              if (standaloneLine && currentFile) {
                const normLine = standaloneLine.replace(/–/g, "-");
                return `[${full}](helix-file://${encodeURIComponent(currentFile)}#${normLine})`;
              }
              return full;
            },
          );
        })
        .join("");
    })
    .join("");
}

function allowSafeAndFileUrls(url: string): string {
  const trimmed = url.trim();
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("helix-file://") ||
    trimmed.startsWith("data:image/")
  ) {
    return trimmed;
  }
  return "";
}

export const MAX_INLINE_IMAGE_CACHE_ENTRIES = 48;
export const MAX_INLINE_IMAGE_CACHE_BYTES = 24 * 1024 * 1024;

export const inlineImageDataUrlCache = createAttachmentDataUrlCache({
  maxEntries: MAX_INLINE_IMAGE_CACHE_ENTRIES,
  maxBytes: MAX_INLINE_IMAGE_CACHE_BYTES,
});

export function evictInlineImageCacheForSession(sessionId: string): number {
  if (!sessionId) return 0;
  return inlineImageDataUrlCache.deleteByPrefix(`${sessionId}::`);
}

export function clearInlineImageCache(): void {
  inlineImageDataUrlCache.clear();
}

function LocalMarkdownImage({
  src,
  alt,
  sessionId,
  onOpenFile,
  onImageContextMenu,
}: {
  src?: string;
  alt?: string;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  onImageContextMenu?: (
    e: React.MouseEvent,
    imageSrc: string,
    localPath?: string,
  ) => void;
}) {
  const localPath = useMemo(() => {
    if (!src) return null;
    const parsed = parseFileUrlTarget(src);
    if (parsed) return parsed.path;
    return null;
  }, [src]);

  const { t } = useTranslation("chat");
  const cacheKey = localPath && sessionId ? `${sessionId}::${localPath}` : null;
  const [dataUrl, setDataUrl] = useState<string | null>(() =>
    cacheKey ? (inlineImageDataUrlCache.get(cacheKey) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setCollapsed(false);
  }, [localPath]);

  useEffect(() => {
    if (!localPath || !sessionId) return;
    const key = `${sessionId}::${localPath}`;
    const cached = inlineImageDataUrlCache.get(key);
    if (cached) {
      setDataUrl(cached);
      setFailed(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setFailed(false);
    setLoadError(null);
    readSessionWorkspaceFile(sessionId, localPath)
      .then((res) => {
        if (cancelled) return;
        if (res?.imageDataUrl) {
          inlineImageDataUrlCache.set(key, res.imageDataUrl);
          setDataUrl(res.imageDataUrl);
        } else {
          setFailed(true);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [localPath, sessionId]);

  if (!src) return null;

  if (!localPath) {
    return (
      <img
        src={src}
        alt={alt ?? ""}
        onContextMenu={
          onImageContextMenu ? (e) => onImageContextMenu(e, src) : undefined
        }
        className="my-2 max-w-full max-h-[460px] rounded-lg border border-border object-contain"
      />
    );
  }

  if (dataUrl) {
    const fileName =
      localPath.split(/[\\/]/).filter(Boolean).pop() ||
      alt ||
      t("inlineImage.preview");
    return (
      <div
        data-testid="markdown-image-preview"
        className="my-2 max-w-full rounded-lg border border-border bg-card/40 overflow-hidden"
      >
        <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-border/60 bg-muted/30">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={
              collapsed ? t("inlineImage.expand") : t("inlineImage.collapse")
            }
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex items-center gap-1.5 min-w-0 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                collapsed ? "-rotate-90" : ""
              }`}
              aria-hidden="true"
            />
            <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide">
              {t("inlineImage.preview")}
            </span>
            <span className="truncate text-[11px] text-foreground/85">
              {fileName}
            </span>
          </button>
          {onOpenFile && (
            <button
              type="button"
              onClick={() => onOpenFile(localPath)}
              className="ml-auto shrink-0 inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Eye className="h-3 w-3" aria-hidden="true" />
              <span>{t("inlineImage.open")}</span>
            </button>
          )}
        </div>
        {!collapsed && (
          <div className="flex justify-center bg-muted/20 p-2">
            <img
              src={dataUrl}
              data-markdown-src={localPath}
              alt={alt ?? localPath}
              title={onOpenFile ? `Click to open ${localPath}` : alt ?? localPath}
              onClick={onOpenFile ? () => onOpenFile(localPath) : undefined}
              onContextMenu={
                onImageContextMenu
                  ? (e) => onImageContextMenu(e, dataUrl, localPath)
                  : undefined
              }
              className={`mx-auto block max-w-full max-h-[460px] rounded-md border border-border object-contain ${
                onOpenFile
                  ? "cursor-pointer hover:opacity-95 transition-opacity"
                  : ""
              }`}
            />
          </div>
        )}
      </div>
    );
  }

  if (failed || !sessionId) {
    return (
      <div
        data-testid="markdown-image-preview"
        className="my-2 max-w-full rounded-lg border border-border bg-muted/30 px-2.5 py-2 text-xs"
      >
        <button
          type="button"
          onClick={() => {
            if (onOpenFile) {
              onOpenFile(localPath);
            } else {
              void openFileLink(localPath).catch(() => {});
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-primary hover:bg-accent transition-colors"
        >
          <FileText className="h-3.5 w-3.5 shrink-0" />
          <span>{alt || localPath}</span>
        </button>
        {failed && loadError && (
          <p className="mt-1 text-[11px] text-danger break-words">
            {t("inlineImage.loadFailed")}: {loadError}
          </p>
        )}
      </div>
    );
  }

  return (
    <span
      data-copy-ignore="true"
      className="my-2 inline-flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
    >
      Loading image…
    </span>
  );
}

function extractCodeText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join("");
  if (isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractCodeText(node.props.children);
  }
  return "";
}

function createMarkdownComponents(
  onOpenFileRef: React.RefObject<
    ((path: string, range?: FileOpenRange) => void) | undefined
  >,
  knownFilesRef: React.RefObject<
    Array<{ name: string; path: string }> | undefined
  >,
  onFileContextMenuRef: React.RefObject<
    ((e: React.MouseEvent, path: string, range?: FileOpenRange) => void) | undefined
  >,
  sessionIdRef: React.RefObject<string | undefined>,
  onImageContextMenuRef: React.RefObject<
    ((e: React.MouseEvent, imageSrc: string, localPath?: string) => void) | undefined
  >,
  isStreamingRef: React.RefObject<boolean>,
  unclosedMermaidSourceRef: React.RefObject<string | null>,
  variant: MarkdownMessageVariant,
  stopLinkPropagationRef: React.RefObject<boolean>,
): Components {
  const isCompact = variant === "compact";
  const isInline = variant === "inline";

  return {
  div: ({ children, ...rest }) => {
    const attrs = rest as Record<string, unknown>;
    if (
      attrs["data-helix-math"] === "block" &&
      typeof attrs["data-math-source"] === "string"
    ) {
      return (
        <MathExpression
          source={attrs["data-math-source"]}
          displayMode={true}
        />
      );
    }
    return <div {...rest}>{children}</div>;
  },
  span: ({ children, ...rest }) => {
    const attrs = rest as Record<string, unknown>;
    if (
      attrs["data-helix-math"] === "inline" &&
      typeof attrs["data-math-source"] === "string"
    ) {
      return (
        <MathExpression
          source={attrs["data-math-source"]}
          displayMode={false}
        />
      );
    }
    return <span {...rest}>{children}</span>;
  },
  img: ({ src, alt }) => (
    <LocalMarkdownImage
      src={src}
      alt={alt}
      sessionId={sessionIdRef.current}
      onOpenFile={onOpenFileRef.current}
      onImageContextMenu={onImageContextMenuRef.current}
    />
  ),
  h1: ({ children }) =>
    isInline ? (
      <strong className="font-semibold">{children}</strong>
    ) : (
      <h1
        className={
          isCompact
            ? "text-base font-bold first:mt-0 mt-2 mb-1"
            : "text-lg font-bold mt-3 mb-1.5"
        }
      >
        {children}
      </h1>
    ),
  h2: ({ children }) =>
    isInline ? (
      <strong className="font-semibold">{children}</strong>
    ) : (
      <h2
        className={
          isCompact
            ? "text-sm font-bold first:mt-0 mt-1.5 mb-0.5"
            : "text-base font-bold mt-3 mb-1.5"
        }
      >
        {children}
      </h2>
    ),
  h3: ({ children }) =>
    isInline ? (
      <strong className="font-semibold">{children}</strong>
    ) : (
      <h3
        className={
          isCompact
            ? "text-sm font-semibold first:mt-0 mt-1.5 mb-0.5"
            : "text-sm font-semibold mt-2.5 mb-1"
        }
      >
        {children}
      </h3>
    ),
  h4: ({ children }) =>
    isInline ? (
      <strong className="font-semibold">{children}</strong>
    ) : (
      <h4
        className={
          isCompact
            ? "text-xs font-semibold first:mt-0 mt-1 mb-0.5"
            : "text-sm font-medium mt-2 mb-1"
        }
      >
        {children}
      </h4>
    ),
  p: ({ children }) =>
    isInline ? (
      <>{children}</>
    ) : (
      <p className={isCompact ? "m-0 leading-snug" : "leading-relaxed"}>
        {children}
      </p>
    ),
  strong: ({ children }) => <strong className="font-bold">{children}</strong>,
  ul: ({ className, children }) => (
    <ul
      className={
        className?.includes("contains-task-list")
          ? isCompact
            ? "list-none pl-1 space-y-0.5 font-normal"
            : "list-none pl-1 space-y-1"
          : isCompact
            ? "list-disc pl-4 space-y-0.5 font-normal"
            : "list-disc pl-5 space-y-1"
      }
    >
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol
      className={
        isCompact
          ? "list-decimal pl-4 space-y-0.5 font-normal"
          : "list-decimal pl-5 space-y-1"
      }
    >
      {children}
    </ol>
  ),
  li: ({ className, children }) => (
    <li
      className={
        className?.includes("task-list-item")
          ? isCompact
            ? "leading-snug flex items-start gap-1.5"
            : "leading-relaxed flex items-start gap-2"
          : isCompact
            ? "leading-snug"
            : "leading-relaxed"
      }
    >
      {children}
    </li>
  ),
  input: ({ type, checked, ...rest }) => {
    if (type === "checkbox") {
      return (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          data-checked={checked ? "true" : "false"}
          readOnly
          disabled
          className="mt-1 h-3.5 w-3.5 rounded border-border accent-primary shrink-0 cursor-default"
        />
      );
    }
    return <input type={type} checked={checked} {...rest} />;
  },
  blockquote: ({ children }) => (
    <blockquote
      className={
        isCompact
          ? "border-l-2 border-border pl-2.5 italic text-muted-foreground font-normal"
          : "border-l-4 border-border pl-3 italic text-muted-foreground"
      }
    >
      {children}
    </blockquote>
  ),
  hr: () => (
    <hr className={isCompact ? "border-border my-1.5" : "border-border my-3"} />
  ),
  a: ({ href, children }) => {
    const tableWrap = useContext(MarkdownTableWrapContext);
    const fileTarget = href ? parseFileUrlTarget(href) : null;
    const isExternalHttp =
      !fileTarget &&
      (Boolean(href?.startsWith("http://")) ||
        Boolean(href?.startsWith("https://")));
    const isWeb = isExternalHttp || Boolean(href?.startsWith("mailto:"));
    return (
      <a
        href={href || "#"}
        target={isExternalHttp ? "_blank" : undefined}
        rel={isExternalHttp ? "noopener noreferrer" : undefined}
        title={
          fileTarget
            ? fileTarget.range
              ? `${fileTarget.path} (L${fileTarget.range.startLine}${fileTarget.range.endLine ? `-L${fileTarget.range.endLine}` : ""})`
              : fileTarget.path
            : href
        }
        onClick={(e) => {
          e.preventDefault();
          if (stopLinkPropagationRef.current) {
            e.stopPropagation();
          }
          if (fileTarget) {
            if (onOpenFileRef.current) {
              if (fileTarget.range) {
                onOpenFileRef.current(fileTarget.path, fileTarget.range);
              } else {
                onOpenFileRef.current(fileTarget.path);
              }
            } else if (isLocalBackend()) {
              openFileLink(fileTarget.path).catch((err) =>
                console.error("Failed to open file link:", err),
              );
            } else if (navigator.clipboard) {
              navigator.clipboard.writeText(fileTarget.path).catch(() => {});
            }
          } else if (href && isWeb) {
            if (isLocalBackend()) {
              openUrl(href).catch((err) =>
                console.error("Failed to open URL:", err),
              );
            } else {
              window.open(href, "_blank", "noreferrer");
            }
          }
        }}
        onKeyDown={(e) => {
          if (
            stopLinkPropagationRef.current &&
            (e.key === "Enter" || e.key === " ")
          ) {
            e.stopPropagation();
          }
        }}
        onContextMenu={(e) => {
          if (fileTarget) {
            onFileContextMenuRef.current?.(e, fileTarget.path, fileTarget.range);
          }
        }}
        className={
          tableWrap !== null
            ? "text-primary hover:underline font-medium cursor-pointer break-words"
            : "text-primary hover:underline font-medium cursor-pointer break-words [overflow-wrap:anywhere]"
        }
      >
        {children}
      </a>
    );
  },
  pre: ({ children }) => {
    if (isValidElement<{ className?: string; children?: React.ReactNode }>(children)) {
      const cls = children.props.className ?? "";
      if (/\blanguage-mermaid\b/i.test(cls)) {
        const rawCode = extractCodeText(children.props.children).replace(/\n$/, "");
        const unclosed = unclosedMermaidSourceRef.current;
        const isIncomplete =
          unclosed !== null && unclosed === rawCode.trim();
        return (
          <Suspense fallback={<CodeBlock>{children}</CodeBlock>}>
            <LazyMermaidDiagram
              code={rawCode}
              isStreaming={isStreamingRef.current}
              isIncomplete={isIncomplete}
            />
          </Suspense>
        );
      }
    }
    return <CodeBlock>{children}</CodeBlock>;
  },
  code: ({ className, children }) => {
    const tableWrap = useContext(MarkdownTableWrapContext);
    const isBlock = Boolean(className?.includes("language-"));
    if (isBlock) {
      return <code className={className}>{children}</code>;
    }
    if (onOpenFileRef.current) {
      const rawText = extractInlineText(children);
      const resolved = rawText
        ? resolveInlineFileTarget(rawText, knownFilesRef.current)
        : null;
      if (resolved) {
        return (
          <button
            type="button"
            data-markdown-inline-code="true"
            title={`Open ${resolved.path}`}
            onClick={(e) => {
              if (stopLinkPropagationRef.current) {
                e.stopPropagation();
              }
              if (resolved.range) {
                onOpenFileRef.current?.(resolved.path, resolved.range);
              } else {
                onOpenFileRef.current?.(resolved.path);
              }
            }}
            onKeyDown={(e) => {
              if (
                stopLinkPropagationRef.current &&
                (e.key === "Enter" || e.key === " ")
              ) {
                e.stopPropagation();
              }
            }}
            onContextMenu={(e) => {
              onFileContextMenuRef.current?.(e, resolved.path, resolved.range);
            }}
            className={`inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded bg-primary/10 hover:bg-primary/20 text-primary  border border-primary/25 font-mono text-xs cursor-pointer transition-colors align-baseline text-left ${
              tableWrap !== null ? "break-words" : "break-all"
            }`}
          >
            <FileText
              aria-hidden="true"
              data-copy-ignore="true"
              className="h-3 w-3 shrink-0"
            />
            <span>{children}</span>
          </button>
        );
      }
    }
    return (
      <code
        className={
          (isCompact || isInline
            ? "px-1 py-px rounded bg-muted/90 border border-border/60 font-mono text-[0.88em] font-normal text-foreground break-words"
            : "px-1.5 py-0.5 rounded bg-muted font-mono text-xs break-words") +
          (tableWrap !== null ? "" : " [overflow-wrap:anywhere]")
        }
      >
        {children}
      </code>
    );
  },
  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
  thead: ({ children }) => (
    <thead className="bg-muted text-foreground">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-border">
      {children}
    </tbody>
  ),
  tr: ({ children }) => (
    <tr className="hover:bg-muted/60">
      {children}
    </tr>
  ),
  th: ({ children, style }) => (
    <th
      style={style}
      className="border-b border-border px-2.5 py-1.5 font-semibold whitespace-nowrap [overflow-wrap:normal] first:sticky first:left-0 first:z-20 first:border-r first:bg-muted"
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => {
    const wrap = useContext(MarkdownTableWrapContext) ?? true;
    const nowrap = !wrap || isShortTableCellText(extractCodeText(children));
    return (
      <td
        style={style}
        className={`px-2.5 py-1.5 align-top first:sticky first:left-0 first:z-10 first:border-r first:border-border/70 first:bg-card ${
          nowrap
            ? "whitespace-nowrap [overflow-wrap:normal]"
            : "whitespace-normal break-words"
        }`}
      >
        {wrap ? (
          <div className={nowrap ? "max-w-[260px]" : "max-w-[200px]"}>
            {children}
          </div>
        ) : (
          children
        )}
      </td>
    );
  },
};
}

const MarkdownMessage = memo(function MarkdownMessage({
  content,
  sessionId,
  onOpenFile,
  onDownloadFile,
  onRevealFile,
  knownFiles,
  isStreaming = false,
  className,
  title,
  variant = "default",
  preserveLineBreaks = false,
  stopLinkPropagation = false,
}: MarkdownMessageProps) {
  const [fileLinkMenu, setFileLinkMenu] = useState<{
    path?: string;
    imageSrc?: string;
    range?: FileOpenRange;
    x: number;
    y: number;
  } | null>(null);
  const fileLinkMenuRef = useRef<HTMLDivElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const knownFilesRef = useRef(knownFiles);
  knownFilesRef.current = knownFiles;
  const onFileContextMenuRef = useRef<
    ((e: React.MouseEvent, path: string, range?: FileOpenRange) => void) | undefined
  >(undefined);
  onFileContextMenuRef.current = (e, path, range) => {
    e.preventDefault();
    e.stopPropagation();
    setFileLinkMenu({
      path,
      range,
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 230),
    });
  };
  const onImageContextMenuRef = useRef<
    ((e: React.MouseEvent, imageSrc: string, localPath?: string) => void) | undefined
  >(undefined);
  onImageContextMenuRef.current = (e, imageSrc, localPath) => {
    e.preventDefault();
    e.stopPropagation();
    setFileLinkMenu({
      path: localPath,
      imageSrc,
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 230),
    });
  };

  useEffect(() => {
    if (!fileLinkMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (
        fileLinkMenuRef.current &&
        !fileLinkMenuRef.current.contains(e.target as Node)
      ) {
        setFileLinkMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFileLinkMenu(null);
    };
    const handleScroll = () => setFileLinkMenu(null);
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [fileLinkMenu]);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const stopLinkPropagationRef = useRef(stopLinkPropagation);
  stopLinkPropagationRef.current = stopLinkPropagation;
  const unclosedMermaidSource = useMemo(
    () => getUnclosedMermaidSource(content),
    [content],
  );
  const unclosedMermaidSourceRef = useRef<string | null>(null);
  unclosedMermaidSourceRef.current = unclosedMermaidSource;
  const mathExpressionsRef = useRef<Map<string, ExtractedMath>>(new Map());

  const remarkPlugins = useMemo(
    () => [remarkGfm, remarkRestoreSafeMath(mathExpressionsRef)],
    [],
  );

  const components = useMemo(
    () =>
      createMarkdownComponents(
        onOpenFileRef,
        knownFilesRef,
        onFileContextMenuRef,
        sessionIdRef,
        onImageContextMenuRef,
        isStreamingRef,
        unclosedMermaidSourceRef,
        variant,
        stopLinkPropagationRef,
      ),
    [variant],
  );
  const processedContent = useMemo(() => {
    const cleaned = stripHtmlCommentsOutsideCode(content);
    const normalized =
      variant === "inline" ? cleaned.replace(/\r?\n+/g, " ") : cleaned;
    const { text: mathProtected, expressions } = extractSafeMath(normalized);
    mathExpressionsRef.current = expressions;
    const withBreaks =
      preserveLineBreaks && variant !== "inline"
        ? preserveSoftLineBreaks(mathProtected)
        : mathProtected;
    return onOpenFile
      ? linkifyFileAndLineReferences(withBreaks)
      : withBreaks;
  }, [content, Boolean(onOpenFile), preserveLineBreaks, variant]);
  const canDownload = Boolean(onDownloadFile || sessionId);

  const rootClassName =
    variant === "inline"
      ? className
        ? `break-words [overflow-wrap:anywhere] min-w-0 ${className}`
        : "break-words [overflow-wrap:anywhere] min-w-0"
      : variant === "compact"
        ? className
          ? `space-y-1.5 leading-snug break-words [overflow-wrap:anywhere] min-w-0 ${className}`
          : "space-y-1.5 text-sm leading-snug break-words [overflow-wrap:anywhere] min-w-0"
        : className
          ? `space-y-2.5 leading-relaxed break-words [overflow-wrap:anywhere] min-w-0 ${className}`
          : "space-y-2.5 text-sm leading-relaxed break-words [overflow-wrap:anywhere] min-w-0";

  const RootTag = variant === "inline" ? "span" : "div";

  return (
    <RootTag data-markdown-root="true" title={title} className={rootClassName}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={allowSafeAndFileUrls}
        components={components}
      >
        {processedContent}
      </ReactMarkdown>
      {fileLinkMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={fileLinkMenuRef}
            role="menu"
            aria-label="Markdown file link actions"
            style={{ left: fileLinkMenu.x, top: fileLinkMenu.y }}
            className="fixed z-50 min-w-[195px] rounded-xl border border-border bg-card text-card-foreground shadow-xl py-1.5 text-xs"
          >
            {fileLinkMenu.imageSrc && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const src = fileLinkMenu.imageSrc!;
                  setFileLinkMenu(null);
                  void copyImageToClipboard(src).catch(() => {});
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <ImageIcon className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Copy Image</span>
              </button>
            )}
            {onOpenFile && fileLinkMenu.path && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const path = fileLinkMenu.path!;
                  const { range } = fileLinkMenu;
                  setFileLinkMenu(null);
                  onOpenFile(path, range);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Open in Files</span>
              </button>
            )}
            {canDownload && fileLinkMenu.path && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileLinkMenu.path!;
                  setFileLinkMenu(null);
                  if (onDownloadFile) {
                    onDownloadFile(target);
                  } else if (sessionId) {
                    void startWorkspaceFileDownload(sessionId, target);
                  }
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Download className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Download File</span>
              </button>
            )}
            {fileLinkMenu.path && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileLinkMenu.path!;
                  setFileLinkMenu(null);
                  if (onRevealFile) {
                    onRevealFile(target);
                  } else if (sessionId) {
                    void revealSessionWorkspaceFile(sessionId, target).catch(
                      () => {},
                    );
                  } else {
                    void openFileLink(target).catch(() => {});
                  }
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                <span>Show in File Explorer</span>
              </button>
            )}
            {(fileLinkMenu.path || fileLinkMenu.imageSrc) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileLinkMenu.path ?? fileLinkMenu.imageSrc!;
                  setFileLinkMenu(null);
                  void navigator.clipboard?.writeText(target);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{fileLinkMenu.path ? "Copy Path" : "Copy Image URL"}</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </RootTag>
  );
});

export default MarkdownMessage;
