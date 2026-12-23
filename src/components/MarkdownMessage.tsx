import {
  isValidElement,
  lazy,
  memo,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, Download, Eye, FileText, FolderOpen, Image as ImageIcon } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  openFileLink,
  readSessionWorkspaceFile,
  revealSessionWorkspaceFile,
} from "../api";
import { isLocalBackend } from "../backend";
import { copyImageToClipboard } from "../utils/clipboardImage";
import { startWorkspaceFileDownload } from "../utils/fileDownloads";
import { getUnclosedMermaidSource } from "../utils/mermaidRenderer";
import {
  extractSafeMath,
  remarkRestoreSafeMath,
  type ExtractedMath,
} from "../utils/remarkSafeMath";
import MathExpression from "./MathExpression";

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

interface MarkdownMessageProps {
  content: string;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  onDownloadFile?: (path: string) => void;
  onRevealFile?: (path: string) => void;
  knownFiles?: Array<{ name: string; path: string }>;
  isStreaming?: boolean;
  className?: string;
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

const inlineImageDataUrlCache = new Map<string, string>();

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

  const cacheKey = localPath && sessionId ? `${sessionId}::${localPath}` : null;
  const [dataUrl, setDataUrl] = useState<string | null>(() =>
    cacheKey ? (inlineImageDataUrlCache.get(cacheKey) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!localPath || !sessionId) return;
    const key = `${sessionId}::${localPath}`;
    const cached = inlineImageDataUrlCache.get(key);
    if (cached) {
      setDataUrl(cached);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setFailed(false);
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
      .catch(() => {
        if (!cancelled) setFailed(true);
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
    return (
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
        className={`my-2 max-w-full max-h-[460px] rounded-lg border border-border object-contain ${
          onOpenFile ? "cursor-pointer hover:opacity-95 transition-opacity" : ""
        }`}
      />
    );
  }

  if (failed || !sessionId) {
    return (
      <button
        type="button"
        onClick={() => {
          if (onOpenFile) {
            onOpenFile(localPath);
          } else {
            void openFileLink(localPath).catch(() => {});
          }
        }}
        className="my-1 inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-primary hover:bg-accent transition-colors"
      >
        <FileText className="h-3.5 w-3.5 shrink-0" />
        <span>{alt || localPath}</span>
      </button>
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
): Components {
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
  h1: ({ children }) => (
    <h1 className="text-lg font-bold mt-3 mb-1.5">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-base font-bold mt-3 mb-1.5">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-sm font-semibold mt-2.5 mb-1">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="text-sm font-medium mt-2 mb-1">{children}</h4>
  ),
  p: ({ children }) => <p className="leading-relaxed">{children}</p>,
  ul: ({ className, children }) => (
    <ul
      className={
        className?.includes("contains-task-list")
          ? "list-none pl-1 space-y-1"
          : "list-disc pl-5 space-y-1"
      }
    >
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal pl-5 space-y-1">{children}</ol>
  ),
  li: ({ className, children }) => (
    <li
      className={
        className?.includes("task-list-item")
          ? "leading-relaxed flex items-start gap-2"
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
    <blockquote className="border-l-4 border-border pl-3 italic text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => (
    <hr className="border-border my-3" />
  ),
  a: ({ href, children }) => {
    const fileTarget = href ? parseFileUrlTarget(href) : null;
    const isWeb =
      Boolean(href?.startsWith("http://")) ||
      Boolean(href?.startsWith("https://")) ||
      Boolean(href?.startsWith("mailto:"));
    return (
      <a
        href={href || "#"}
        title={
          fileTarget
            ? fileTarget.range
              ? `${fileTarget.path} (L${fileTarget.range.startLine}${fileTarget.range.endLine ? `-L${fileTarget.range.endLine}` : ""})`
              : fileTarget.path
            : href
        }
        onClick={(e) => {
          e.preventDefault();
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
        onContextMenu={(e) => {
          if (fileTarget) {
            onFileContextMenuRef.current?.(e, fileTarget.path, fileTarget.range);
          }
        }}
        className="text-primary hover:underline font-medium cursor-pointer break-words [overflow-wrap:anywhere]"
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
            onClick={() => {
              if (resolved.range) {
                onOpenFileRef.current?.(resolved.path, resolved.range);
              } else {
                onOpenFileRef.current?.(resolved.path);
              }
            }}
            onContextMenu={(e) => {
              onFileContextMenuRef.current?.(e, resolved.path, resolved.range);
            }}
            className="inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded bg-primary/10 hover:bg-primary/20 text-primary  border border-primary/25 font-mono text-xs cursor-pointer transition-colors align-baseline break-all text-left"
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
      <code className="px-1.5 py-0.5 rounded bg-muted font-mono text-xs break-words [overflow-wrap:anywhere]">
        {children}
      </code>
    );
  },
  table: ({ children }) => (
    <div className="overflow-x-auto my-2 rounded-lg border border-border">
      <table className="w-full border-collapse text-xs text-left">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-muted text-foreground">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-neutral-200 dark:divide-neutral-700">
      {children}
    </tbody>
  ),
  tr: ({ children }) => (
    <tr className="hover:bg-muted/60 ">
      {children}
    </tr>
  ),
  th: ({ children }) => (
    <th className="px-3 py-2 font-semibold border-b border-border whitespace-nowrap">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="px-3 py-2 align-top">{children}</td>,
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
  const unclosedMermaidSourceRef = useRef<string | null>(null);
  unclosedMermaidSourceRef.current = getUnclosedMermaidSource(content);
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
      ),
    [],
  );
  const processedContent = useMemo(() => {
    const cleaned = stripHtmlCommentsOutsideCode(content);
    const { text: mathProtected, expressions } = extractSafeMath(cleaned);
    mathExpressionsRef.current = expressions;
    return onOpenFile
      ? linkifyFileAndLineReferences(mathProtected)
      : mathProtected;
  }, [content, Boolean(onOpenFile)]);
  const canDownload = Boolean(onDownloadFile || sessionId);

  return (
    <div
      data-markdown-root="true"
      className={
        className
          ? `space-y-2.5 leading-relaxed break-words [overflow-wrap:anywhere] min-w-0 ${className}`
          : "space-y-2.5 text-sm leading-relaxed break-words [overflow-wrap:anywhere] min-w-0"
      }
    >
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
    </div>
  );
});

export default MarkdownMessage;
