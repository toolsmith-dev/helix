import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Home,
  Image as ImageIcon,
  Link2,
  Loader2,
  MoreVertical,
  Music,
  Quote,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  listSessionRemoteDirectory,
  listSessionWorkspaceDirectory,
  listSessionWorkspaceFiles,
  openExternalBrowserUrl,
  openFileInDefaultApp,
  readSessionWorkspaceFile,
  revealSessionWorkspaceFile,
} from "../api";
import { buildWorkspaceMediaStreamUrl, isLocalBackend } from "../backend";
import { copyImageToClipboard } from "../utils/clipboardImage";
import { startWorkspaceFileDownload } from "../utils/fileDownloads";
import { detectDesktopOs } from "../utils/platform";
import type {
  SessionRemoteDirectoryEntry,
  WorkspaceDirectoryEntry,
  WorkspaceFileContent,
} from "../types";
import { cn } from "../lib/utils";
import { highlightCodeToLines } from "../utils/highlightCode";
import {
  getThemeRevision,
  subscribeToThemeChanges,
} from "../themes";
import MarkdownMessage from "./MarkdownMessage";
import WorkspaceMediaPlayer from "./WorkspaceMediaPlayer";
import { subscribeWorkerStreamStore } from "./teamwork/workerStreamStore";
import { getWorkerKindStyle } from "./SessionWorkerPill";

type PreviewKind = "markdown" | "svg" | "html" | "json" | "csv" | null;

const IMAGE_ZOOM_MIN = 0.25;
const IMAGE_ZOOM_MAX = 4.0;
const IMAGE_ZOOM_STEP = 0.25;

function clampImageZoom(scale: number): number {
  return Math.min(
    IMAGE_ZOOM_MAX,
    Math.max(IMAGE_ZOOM_MIN, Math.round(scale * 100) / 100),
  );
}

function clampContextMenuPosition(
  clientX: number,
  clientY: number,
  menuWidth = 216,
  menuHeight = 200,
): { x: number; y: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const maxX = Math.max(8, vw - menuWidth - 8);
  const maxY = Math.max(8, vh - menuHeight - 8);
  return {
    x: Math.max(8, Math.min(clientX, maxX)),
    y: Math.max(8, Math.min(clientY, maxY)),
  };
}

function getPreviewKind(path: string, language?: string): PreviewKind {
  const lower = path.toLowerCase();
  if (language === "markdown" || /\.(md|markdown|mdx)$/.test(lower)) {
    return "markdown";
  }
  if (lower.endsWith(".svg")) return "svg";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (language === "json" || lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv")) return "csv";
  return null;
}

function getFileIconMeta(name: string): {
  Icon: typeof FileCode2;
  colorClass: string;
} {
  const lower = name.toLowerCase();
  if (/\.(ts|tsx|mts|cts)$/.test(lower)) {
    return { Icon: FileCode2, colorClass: "text-sky-400" };
  }
  if (/\.(js|jsx|mjs|cjs)$/.test(lower)) {
    return { Icon: FileCode2, colorClass: "text-amber-300" };
  }
  if (/\.(json|jsonc|toml|yml|yaml)$/.test(lower)) {
    return { Icon: FileJson, colorClass: "text-amber-400" };
  }
  if (/\.(md|markdown|mdx)$/.test(lower)) {
    return { Icon: FileText, colorClass: "text-violet-400" };
  }
  if (/\.(css|scss)$/.test(lower)) {
    return { Icon: FileCode2, colorClass: "text-pink-400" };
  }
  if (/\.(html|htm)$/.test(lower)) {
    return { Icon: FileCode2, colorClass: "text-orange-400" };
  }
  if (lower.endsWith(".rs")) {
    return { Icon: FileCode2, colorClass: "text-orange-300" };
  }
  if (lower.endsWith(".py")) {
    return { Icon: FileCode2, colorClass: "text-emerald-400" };
  }
  if (lower.endsWith(".svg")) {
    return { Icon: ImageIcon, colorClass: "text-cyan-400" };
  }
  if (lower.endsWith(".csv")) {
    return { Icon: FileSpreadsheet, colorClass: "text-emerald-400" };
  }
  if (/\.(mp4|webm|mov|m4v|ogv|mkv)$/.test(lower)) {
    return { Icon: Film, colorClass: "text-fuchsia-400" };
  }
  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(lower)) {
    return { Icon: Music, colorClass: "text-teal-400" };
  }
  return { Icon: FileCode2, colorClass: "text-muted-foreground" };
}

function parseCsvRows(text: string): string[][] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
    .slice(0, 200);
  return lines.map((line) => {
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  });
}

interface OpenFileTab {
  key: string;
  label: string;
  loading: boolean;
  error: string | null;
  data: WorkspaceFileContent | null;
  viewMode: "preview" | "code";
  highlightRange?: {
    startLine: number;
    endLine: number;
    nonce: number;
  } | null;
}

export interface ModifiedFileBadge {
  taskKey: string;
  op: string;
}

interface WorkspaceFilesViewProps {
  sessionId: string;
  workspaceDir?: string | null;
  remoteWorkerName?: string | null;
  remoteWorkerKind?: string | null;
  isRemoteHermes?: boolean;
  requestedFile?: {
    path: string;
    startLine?: number;
    endLine?: number;
    nonce: number;
  } | null;
  isVisible?: boolean;
  modifiedFiles?: Record<string, ModifiedFileBadge>;
  onConsumeRequestedFile?: () => void;
  onClose?: () => void;
  onQuoteSelection?: (selection: {
    text: string;
    filePath: string;
    fileLabel: string;
  }) => void;
}

function fileBasename(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function normalizeForKey(p: string, workspaceDir?: string | null): string {
  let clean = p.trim().replace(/\\/g, "/");
  if (/^\/[a-zA-Z]:\//.test(clean)) {
    clean = clean.slice(1);
  }
  if (workspaceDir) {
    const root = workspaceDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (clean.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      clean = clean.slice(root.length + 1);
    }
  }
  return clean;
}

function renderHighlightedSearchLine(
  line: string,
  query: string,
  activeOccurrenceIndex: number | null,
): React.ReactNode {
  const lowerLine = line.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return line || " ";

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let occurrence = 0;
  while (cursor <= lowerLine.length) {
    const idx = lowerLine.indexOf(lowerQuery, cursor);
    if (idx === -1) {
      if (cursor < line.length) {
        parts.push(line.slice(cursor));
      }
      break;
    }
    if (idx > cursor) {
      parts.push(line.slice(cursor, idx));
    }
    const isActive = activeOccurrenceIndex === occurrence;
    parts.push(
      <mark
        key={`${idx}-${occurrence}`}
        data-active-match={isActive ? "true" : "false"}
        className={cn(
          "rounded-xs px-0.5 text-foreground",
          isActive
            ? "bg-amber-400/80 dark:bg-amber-400/70 text-neutral-950 font-medium"
            : "bg-yellow-300/45 dark:bg-yellow-500/35",
        )}
      >
        {line.slice(idx, idx + query.length)}
      </mark>,
    );
    occurrence += 1;
    cursor = idx + query.length;
  }
  return parts.length > 0 ? parts : " ";
}

function ShikiCodeBlock({
  code,
  language,
  highlightRange,
  searchQuery,
  activeMatch,
}: {
  code: string;
  language: string;
  highlightRange?: { startLine: number; endLine: number } | null;
  searchQuery?: string;
  activeMatch?: { line: number; occurrenceInLine: number } | null;
}) {
  const [shikiLines, setShikiLines] = useState<string[] | null>(null);

  const [themeRevision, setThemeRevision] = useState(getThemeRevision);

  useEffect(() => {
    return subscribeToThemeChanges((revision) => setThemeRevision(revision));
  }, []);

  useEffect(() => {
    let active = true;
    setShikiLines(null);
    highlightCodeToLines(code, language).then((res) => {
      if (active) setShikiLines(res);
    });
    return () => {
      active = false;
    };
  }, [code, language, themeRevision]);

  const rawLines = useMemo(() => code.split(/\r?\n/), [code]);
  const trimmedSearch = searchQuery?.trim() ?? "";

  return (
    <pre className="font-mono text-xs leading-relaxed text-foreground/95 overflow-x-auto">
      {rawLines.map((line, i) => {
        const lineNum = i + 1;
        const isRangeHighlighted = Boolean(
          highlightRange &&
            lineNum >= highlightRange.startLine &&
            lineNum <= highlightRange.endLine,
        );
        const activeOcc =
          activeMatch && activeMatch.line === lineNum
            ? activeMatch.occurrenceInLine
            : null;
        const shikiLineHtml = !trimmedSearch ? shikiLines?.[i] : undefined;

        return (
          <div
            key={lineNum}
            data-line={lineNum}
            data-highlighted={isRangeHighlighted ? "true" : "false"}
            className={cn(
              "flex border-l-2 transition-colors duration-700",
              isRangeHighlighted
                ? "bg-amber-500/20 border-l-amber-400"
                : "border-l-transparent hover:bg-muted/30",
            )}
          >
            <span className="select-none w-11 shrink-0 pr-3 text-right text-muted-foreground/50 tabular-nums">
              {lineNum}
            </span>
            {shikiLineHtml !== undefined ? (
              <span
                className="flex-1 whitespace-pre"
                // Shiki escapes code tokens safely
                dangerouslySetInnerHTML={{ __html: shikiLineHtml || " " }}
              />
            ) : trimmedSearch ? (
              <span className="flex-1 whitespace-pre">
                {renderHighlightedSearchLine(line, trimmedSearch, activeOcc)}
              </span>
            ) : (
              <span className="flex-1 whitespace-pre">{line || " "}</span>
            )}
          </div>
        );
      })}
    </pre>
  );
}

export default function WorkspaceFilesView({
  sessionId,
  workspaceDir,
  remoteWorkerName = null,
  remoteWorkerKind = null,
  isRemoteHermes = false,
  requestedFile,
  isVisible = true,
  modifiedFiles,
  onConsumeRequestedFile,
  onQuoteSelection,
}: WorkspaceFilesViewProps) {
  const { t } = useTranslation("workspace");
  const [browseMode, setBrowseMode] = useState<"remote" | "local">(
    isRemoteHermes ? "remote" : "local",
  );
  const [dirEntriesByPath, setDirEntriesByPath] = useState<
    Record<string, WorkspaceDirectoryEntry[]>
  >({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [searchResults, setSearchResults] = useState<string[]>([]);
  const [loadingSearch, setLoadingSearch] = useState(false);
  const [remotePath, setRemotePath] = useState<string | null>(null);
  const [remotePathInput, setRemotePathInput] = useState("");
  const [remoteParentPath, setRemoteParentPath] = useState<string | null>(null);
  const [remoteDefaultPath, setRemoteDefaultPath] = useState<string | null>(null);
  const [remoteEntries, setRemoteEntries] = useState<
    SessionRemoteDirectoryEntry[]
  >([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const expandedDirsRef = useRef<Record<string, boolean>>({});
  const searchReqIdRef = useRef(0);
  const [openTabs, setOpenTabs] = useState<OpenFileTab[]>([]);
  const [activeTab, setActiveTab] = useState<string>("__files__");
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [copiedImage, setCopiedImage] = useState(false);
  const [viewerToast, setViewerToast] = useState<{
    id: number;
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const [imageZoomMode, setImageZoomMode] = useState<"fit" | "custom">("fit");
  const [imageZoom, setImageZoom] = useState(1);
  const [imagePan, setImagePan] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [isImagePanning, setIsImagePanning] = useState(false);
  const imageStageRef = useRef<HTMLDivElement | null>(null);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedImageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [justUpdatedKey, setJustUpdatedKey] = useState<string | null>(null);
  const [fileTabContextMenu, setFileTabContextMenu] = useState<{
    key: string;
    x: number;
    y: number;
  } | null>(null);
  const [fileContextMenu, setFileContextMenu] = useState<{
    path: string;
    copyPath?: string;
    isDir: boolean;
    inViewer: boolean;
    isBinary?: boolean;
    cachedContent?: string;
    imageDataUrl?: string;
    x: number;
    y: number;
  } | null>(null);
  const [showHeaderActionsMenu, setShowHeaderActionsMenu] = useState(false);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const fileContextMenuRef = useRef<HTMLDivElement | null>(null);
  const headerActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileBodyRef = useRef<HTMLDivElement | null>(null);
  const fileSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [showFileSearch, setShowFileSearch] = useState(false);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [fileSearchIndex, setFileSearchIndex] = useState(0);
  const [fileSelectionAction, setFileSelectionAction] = useState<{
    text: string;
    left: number;
    top: number;
    filePath: string;
    fileLabel: string;
  } | null>(null);

  const effectiveRemoteMode = isRemoteHermes && browseMode === "remote";

  useEffect(() => {
    expandedDirsRef.current = expandedDirs;
  }, [expandedDirs]);

  useEffect(() => {
    setBrowseMode(isRemoteHermes ? "remote" : "local");
    setDirEntriesByPath({});
    setLoadingDirs({});
    setDirErrors({});
    setExpandedDirs({});
    setSearchResults([]);
    setRemotePath(null);
    setRemotePathInput("");
    setRemoteParentPath(null);
    setRemoteDefaultPath(null);
    setRemoteEntries([]);
    setListError(null);
  }, [sessionId, isRemoteHermes, workspaceDir]);

  const loadDirectory = useCallback(
    async (dirPath: string, opts?: { silent?: boolean }) => {
      const isRoot = dirPath === "";
      if (isRoot) {
        if (!opts?.silent) setLoadingList(true);
        setListError(null);
      } else {
        if (!opts?.silent) {
          setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
        }
        setDirErrors((prev) => {
          if (!(dirPath in prev)) return prev;
          const next = { ...prev };
          delete next[dirPath];
          return next;
        });
      }
      try {
        const entries = await listSessionWorkspaceDirectory(
          sessionId,
          isRoot ? undefined : dirPath,
        );
        setDirEntriesByPath((prev) => ({
          ...prev,
          [dirPath]: Array.isArray(entries) ? entries : [],
        }));
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : String(err || "Failed to list files");
        if (isRoot) {
          setListError(msg);
        } else {
          setDirErrors((prev) => ({ ...prev, [dirPath]: msg }));
        }
      } finally {
        if (isRoot) {
          if (!opts?.silent) setLoadingList(false);
        } else {
          if (!opts?.silent) {
            setLoadingDirs((prev) => {
              if (!prev[dirPath]) return prev;
              const next = { ...prev };
              delete next[dirPath];
              return next;
            });
          }
        }
      }
    },
    [sessionId],
  );

  const loadFiles = useCallback(async () => {
    const openPaths = Object.entries(expandedDirsRef.current)
      .filter(([, isOpen]) => isOpen)
      .map(([path]) => path);
    await Promise.all([
      loadDirectory(""),
      ...openPaths.map((p) => loadDirectory(p, { silent: true })),
    ]);
  }, [loadDirectory]);

  const toggleDir = useCallback(
    (dirPath: string) => {
      const wasOpen = Boolean(expandedDirsRef.current[dirPath]);
      const nextOpen = !wasOpen;
      setExpandedDirs((prev) => ({
        ...prev,
        [dirPath]: nextOpen,
      }));
      if (nextOpen && (dirEntriesByPath[dirPath] === undefined || dirErrors[dirPath])) {
        void loadDirectory(dirPath);
      }
    },
    [dirEntriesByPath, dirErrors, loadDirectory],
  );

  const loadRemoteDirectory = useCallback(
    async (targetPath?: string | null) => {
      setLoadingList(true);
      setListError(null);
      try {
        const res = await listSessionRemoteDirectory(
          sessionId,
          targetPath ?? undefined,
        );
        setRemotePath(res.path);
        setRemotePathInput(res.path);
        setRemoteParentPath(res.parentPath ?? null);
        setRemoteDefaultPath(res.defaultPath);
        setRemoteEntries(Array.isArray(res.entries) ? res.entries : []);
      } catch (err) {
        setListError(
          err instanceof Error
            ? err.message
            : String(err || "Failed to list remote directory"),
        );
      } finally {
        setLoadingList(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (effectiveRemoteMode) {
      void loadRemoteDirectory();
    } else {
      void loadFiles();
    }
  }, [effectiveRemoteMode, loadFiles, loadRemoteDirectory, workspaceDir, remoteWorkerName]);

  const resetImageView = useCallback(() => {
    setImageZoomMode("fit");
    setImageZoom(1);
    setImagePan({ x: 0, y: 0 });
    setIsImagePanning(false);
    panDragRef.current = null;
  }, []);

  const setActualSizeImageView = useCallback(() => {
    setImageZoomMode("custom");
    setImageZoom(1);
    setImagePan({ x: 0, y: 0 });
    setIsImagePanning(false);
    panDragRef.current = null;
  }, []);

  const stepImageZoom = useCallback((delta: number) => {
    setImageZoomMode("custom");
    setImageZoom((prev) => {
      const next = clampImageZoom(prev + delta);
      if (next < 1) {
        setImagePan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const showViewerToast = useCallback(
    (kind: "success" | "error", message: string) => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      setViewerToast({ id: Date.now(), kind, message });
      toastTimerRef.current = setTimeout(() => {
        setViewerToast(null);
      }, 2800);
    },
    [],
  );

  const getRevealInOsLabel = useCallback(() => {
    switch (detectDesktopOs()) {
      case "macos":
        return t("files.contextMenu.revealInFinder");
      case "windows":
        return t("files.contextMenu.revealInExplorer");
      default:
        return t("files.contextMenu.revealInFileManager");
    }
  }, [t]);

  const openFile = useCallback(
    async (
      rawPath: string,
      opts?: {
        background?: boolean;
        startLine?: number;
        endLine?: number;
        nonce?: number;
      },
    ) => {
      const key = normalizeForKey(rawPath, workspaceDir);
      if (!key) return;
      const label = fileBasename(key);
      const previewKind = getPreviewKind(label);
      const hasRange = typeof opts?.startLine === "number" && opts.startLine > 0;
      const highlightRange = hasRange
        ? {
            startLine: opts!.startLine!,
            endLine: Math.max(opts!.startLine!, opts!.endLine ?? opts!.startLine!),
            nonce: opts?.nonce ?? Date.now(),
          }
        : undefined;
      const defaultMode: "preview" | "code" =
        hasRange || (previewKind !== "markdown" && previewKind !== "svg")
          ? "code"
          : "preview";

      if (!opts?.background) {
        setActiveTab(key);
        resetImageView();
        setOpenTabs((prev) => {
          const exists = prev.some((t) => t.key === key);
          if (exists) {
            return prev.map((t) =>
              t.key === key
                ? {
                    ...t,
                    loading: true,
                    error: null,
                    ...(hasRange
                      ? { viewMode: "code" as const, highlightRange }
                      : {}),
                  }
                : t,
            );
          }
          return [
            ...prev,
            {
              key,
              label,
              loading: true,
              error: null,
              data: null,
              viewMode: defaultMode,
              ...(highlightRange ? { highlightRange } : {}),
            },
          ];
        });
      }

      try {
        const data = await readSessionWorkspaceFile(sessionId, rawPath);
        setOpenTabs((prev) =>
          prev.map((t) => {
            if (t.key !== key) return t;
            const changed = t.data && t.data.content !== data.content;
            if (changed) {
              setJustUpdatedKey(key);
              setTimeout(() => setJustUpdatedKey(null), 1500);
            }
            return { ...t, loading: false, data, error: null };
          }),
        );
      } catch (err) {
        if (!opts?.background) {
          const msg =
            err instanceof Error
              ? err.message
              : String(err || "Failed to read file");
          setOpenTabs((prev) =>
            prev.map((t) =>
              t.key === key ? { ...t, loading: false, error: msg } : t,
            ),
          );
        }
      }
    },
    [sessionId, workspaceDir, resetImageView],
  );

  useEffect(() => {
    if (requestedFile?.path) {
      void openFile(requestedFile.path, {
        startLine: requestedFile.startLine,
        endLine: requestedFile.endLine,
        nonce: requestedFile.nonce,
      });
      onConsumeRequestedFile?.();
    }
  }, [
    requestedFile?.nonce,
    requestedFile?.path,
    requestedFile?.startLine,
    requestedFile?.endLine,
    openFile,
    onConsumeRequestedFile,
  ]);

  useEffect(() => {
    if (!fileTabContextMenu && !fileContextMenu && !showHeaderActionsMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        fileTabContextMenu &&
        contextMenuRef.current &&
        !contextMenuRef.current.contains(target)
      ) {
        setFileTabContextMenu(null);
      }
      if (
        fileContextMenu &&
        fileContextMenuRef.current &&
        !fileContextMenuRef.current.contains(target)
      ) {
        setFileContextMenu(null);
      }
      if (
        showHeaderActionsMenu &&
        headerActionsMenuRef.current &&
        !headerActionsMenuRef.current.contains(target)
      ) {
        setShowHeaderActionsMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFileTabContextMenu(null);
        setFileContextMenu(null);
        setShowHeaderActionsMenu(false);
      }
    };
    const handleScroll = () => {
      setFileTabContextMenu(null);
      setFileContextMenu(null);
    };
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [fileTabContextMenu, fileContextMenu, showHeaderActionsMenu]);

  // Live follow: auto-refresh active file / explorer when worker stream updates
  useEffect(() => {
    if (openTabs.length === 0 && activeTab === "__files__") return;
    return subscribeWorkerStreamStore(() => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        if (activeTab === "__files__") {
          void loadFiles();
        } else {
          void openFile(activeTab, { background: true });
        }
      }, 600);
    });
  }, [activeTab, openTabs.length, loadFiles, openFile]);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (copiedImageTimerRef.current) {
        clearTimeout(copiedImageTimerRef.current);
      }
    };
  }, []);

  const closeTabs = (keys: string[]) => {
    if (keys.length === 0) return;
    const keySet = new Set(keys);
    setOpenTabs((prev) => {
      const next = prev.filter((t) => !keySet.has(t.key));
      if (keySet.has(activeTab)) {
        setActiveTab(next.length > 0 ? next[next.length - 1].key : "__files__");
      }
      return next;
    });
  };

  const closeTab = (key: string) => {
    closeTabs([key]);
  };

  const handleCopyPath = useCallback(
    async (path: string) => {
      try {
        if (!navigator.clipboard?.writeText) {
          throw new Error("Clipboard API unavailable");
        }
        await navigator.clipboard.writeText(path);
        setCopiedPath(path);
        setTimeout(() => setCopiedPath(null), 1500);
        showViewerToast("success", t("files.viewer.copyPathSuccess"));
      } catch {
        showViewerToast("error", t("files.viewer.copyPathFailed"));
      }
    },
    [showViewerToast, t],
  );

  const handleCopyImage = useCallback(
    async (src: string) => {
      try {
        await copyImageToClipboard(src);
        setCopiedImage(true);
        if (copiedImageTimerRef.current) {
          clearTimeout(copiedImageTimerRef.current);
        }
        copiedImageTimerRef.current = setTimeout(() => {
          setCopiedImage(false);
        }, 1500);
        showViewerToast("success", t("files.viewer.copyImageSuccess"));
      } catch {
        showViewerToast("error", t("files.viewer.copyImageFailed"));
      }
    },
    [showViewerToast, t],
  );

  const handleCopyContent = useCallback(
    async (path: string, cachedContent?: string) => {
      try {
        if (cachedContent !== undefined) {
          void navigator.clipboard?.writeText(cachedContent);
          setCopiedPath(path);
          setTimeout(() => setCopiedPath(null), 1500);
          return;
        }
        const data = await readSessionWorkspaceFile(sessionId, path);
        if (!data.isBinary) {
          void navigator.clipboard?.writeText(data.content);
          setCopiedPath(path);
          setTimeout(() => setCopiedPath(null), 1500);
        }
      } catch {
        // Ignore clipboard/read failures
      }
    },
    [sessionId],
  );

  const handleDownloadFile = useCallback(
    (path: string) => {
      void startWorkspaceFileDownload(sessionId, path);
    },
    [sessionId],
  );

  const handleRevealInExplorer = useCallback(
    (path: string) => {
      void revealSessionWorkspaceFile(sessionId, path).catch(() => {});
    },
    [sessionId],
  );

  const openInFileSearch = useCallback(() => {
    setShowFileSearch(true);
    setTimeout(() => {
      fileSearchInputRef.current?.focus();
      fileSearchInputRef.current?.select();
    }, 0);
  }, []);

  useEffect(() => {
    if (effectiveRemoteMode) {
      setSearchResults([]);
      setLoadingSearch(false);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      setLoadingSearch(false);
      return;
    }
    const reqId = ++searchReqIdRef.current;
    setLoadingSearch(true);
    const timer = setTimeout(() => {
      void listSessionWorkspaceFiles(sessionId, q)
        .then((list) => {
          if (searchReqIdRef.current !== reqId) return;
          setSearchResults(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (searchReqIdRef.current !== reqId) return;
          setSearchResults([]);
        })
        .finally(() => {
          if (searchReqIdRef.current !== reqId) return;
          setLoadingSearch(false);
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [effectiveRemoteMode, searchQuery, sessionId]);

  const rootEntries = dirEntriesByPath[""] ?? [];

  const filteredRemoteEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return remoteEntries;
    return remoteEntries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        entry.path.toLowerCase().includes(q),
    );
  }, [remoteEntries, searchQuery]);

  const activeFileTab =
    activeTab !== "__files__"
      ? openTabs.find((t) => t.key === activeTab) ?? null
      : null;

  const activeImageSrc = activeFileTab?.data?.imageDataUrl ?? null;
  const isImageViewerActive = Boolean(activeImageSrc);
  const canPanImage = imageZoomMode === "custom" && imageZoom >= 1;

  // openFile resets synchronously, and the initial null -> dataURL image arrival must
  // not schedule a late reset that can swallow an early Zoom-in click; tab/session changes still reset.
  useEffect(() => {
    resetImageView();
  }, [activeTab, sessionId, resetImageView]);

  useEffect(() => {
    if (!isImageViewerActive) return;
    const stageEl = imageStageRef.current;
    if (!stageEl) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      stepImageZoom(e.deltaY < 0 ? IMAGE_ZOOM_STEP : -IMAGE_ZOOM_STEP);
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [isImageViewerActive, activeFileTab?.key, stepImageZoom]);

  useEffect(() => {
    if (!isVisible || !isImageViewerActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepImageZoom(IMAGE_ZOOM_STEP);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        stepImageZoom(-IMAGE_ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        resetImageView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVisible, isImageViewerActive, stepImageZoom, resetImageView]);

  useEffect(() => {
    if (!isImagePanning) return;
    const onMouseMove = (e: MouseEvent) => {
      const drag = panDragRef.current;
      if (!drag) return;
      setImagePan({
        x: drag.originX + (e.clientX - drag.startX),
        y: drag.originY + (e.clientY - drag.startY),
      });
    };
    const onMouseUp = () => {
      panDragRef.current = null;
      setIsImagePanning(false);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("blur", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("blur", onMouseUp);
    };
  }, [isImagePanning]);

  const handleImageMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!canPanImage || e.button !== 0) return;
      e.preventDefault();
      panDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        originX: imagePan.x,
        originY: imagePan.y,
      };
      setIsImagePanning(true);
    },
    [canPanImage, imagePan.x, imagePan.y],
  );

  const handleImageTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!canPanImage || e.touches.length !== 1) return;
      const touch = e.touches[0];
      panDragRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        originX: imagePan.x,
        originY: imagePan.y,
      };
      setIsImagePanning(true);
    },
    [canPanImage, imagePan.x, imagePan.y],
  );

  const handleImageTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const drag = panDragRef.current;
      if (!drag || e.touches.length !== 1) return;
      const touch = e.touches[0];
      setImagePan({
        x: drag.originX + (touch.clientX - drag.startX),
        y: drag.originY + (touch.clientY - drag.startY),
      });
    },
    [],
  );

  const handleImageTouchEnd = useCallback(() => {
    panDragRef.current = null;
    setIsImagePanning(false);
  }, []);

  const clearFileSelection = useCallback(() => {
    setFileSelectionAction(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore in non-browser environments
    }
  }, []);

  const updateFileSelectionAction = useCallback(() => {
    const container = fileBodyRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (
      !onQuoteSelection ||
      !activeFileTab?.data ||
      !container ||
      !sel ||
      sel.isCollapsed ||
      sel.rangeCount === 0
    ) {
      setFileSelectionAction(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setFileSelectionAction(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const inside =
      container.contains(range.commonAncestorContainer) ||
      (Boolean(sel.anchorNode && container.contains(sel.anchorNode)) &&
        Boolean(sel.focusNode && container.contains(sel.focusNode)));
    if (!inside) {
      setFileSelectionAction(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const viewportWidth =
      typeof window !== "undefined" ? window.innerWidth : 0;
    const viewportHeight =
      typeof window !== "undefined" ? window.innerHeight : 0;
    const pillWidth = 150;
    const left =
      viewportWidth > 0
        ? Math.max(
            8,
            Math.min(
              Math.max(rect.left, rect.right - pillWidth),
              viewportWidth - pillWidth - 8,
            ),
          )
        : rect.left;
    const top =
      viewportHeight > 0 && rect.bottom + 44 > viewportHeight
        ? Math.max(8, rect.top - 40)
        : rect.bottom + 6;
    setFileSelectionAction({
      text,
      left,
      top,
      filePath: activeFileTab.data.relativePath || activeFileTab.data.path,
      fileLabel: activeFileTab.label,
    });
  }, [activeFileTab, onQuoteSelection]);

  useEffect(() => {
    setFileSelectionAction(null);
  }, [activeTab]);

  const activeTabHighlight = activeFileTab?.highlightRange ?? null;
  const activeTabHasData = Boolean(activeFileTab?.data);
  useEffect(() => {
    if (!activeTabHighlight || !activeTabHasData || !activeFileTab) return;
    const targetLine = activeTabHighlight.startLine;
    const container = fileBodyRef.current;
    const lineEl = container?.querySelector<HTMLElement>(
      `[data-line="${targetLine}"]`,
    );
    lineEl?.scrollIntoView?.({ block: "center", behavior: "smooth" });

    const tabKey = activeFileTab.key;
    const nonce = activeTabHighlight.nonce;
    const timer = setTimeout(() => {
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.key === tabKey && t.highlightRange?.nonce === nonce
            ? { ...t, highlightRange: null }
            : t,
        ),
      );
    }, 2500);
    return () => clearTimeout(timer);
  }, [activeTabHighlight?.nonce, activeTabHasData, activeFileTab?.key]);

  const fileSearchMatches = useMemo(() => {
    const q = fileSearchQuery.trim().toLowerCase();
    const content = activeFileTab?.data?.content;
    if (!q || !content || activeFileTab?.data?.isBinary) return [];
    const lines = content.split(/\r?\n/);
    const matches: Array<{ line: number; occurrenceInLine: number }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const lowerLine = lines[i].toLowerCase();
      let cursor = 0;
      let occurrenceInLine = 0;
      while (cursor <= lowerLine.length) {
        const idx = lowerLine.indexOf(q, cursor);
        if (idx === -1) break;
        matches.push({ line: i + 1, occurrenceInLine });
        occurrenceInLine += 1;
        cursor = idx + q.length;
      }
    }
    return matches;
  }, [fileSearchQuery, activeFileTab?.data?.content, activeFileTab?.data?.isBinary]);

  const normalizedSearchIndex =
    fileSearchMatches.length > 0
      ? ((fileSearchIndex % fileSearchMatches.length) + fileSearchMatches.length) %
        fileSearchMatches.length
      : 0;
  const activeSearchMatch =
    fileSearchMatches.length > 0
      ? fileSearchMatches[normalizedSearchIndex]
      : null;

  useEffect(() => {
    setFileSearchIndex(0);
  }, [fileSearchQuery, activeTab]);

  useEffect(() => {
    if (!showFileSearch || !fileSearchQuery.trim() || !activeFileTab) return;
    if (activeFileTab.viewMode === "preview") {
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.key === activeFileTab.key ? { ...t, viewMode: "code" } : t,
        ),
      );
    }
  }, [showFileSearch, fileSearchQuery, activeFileTab?.key, activeFileTab?.viewMode]);

  useEffect(() => {
    if (!activeSearchMatch || !fileBodyRef.current) return;
    const el = fileBodyRef.current.querySelector<HTMLElement>(
      `[data-line="${activeSearchMatch.line}"]`,
    );
    el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [activeSearchMatch?.line, normalizedSearchIndex]);

  useEffect(() => {
    if (!isVisible || !activeFileTab?.data || activeFileTab.data.isBinary) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setShowFileSearch(true);
        setTimeout(() => {
          fileSearchInputRef.current?.focus();
          fileSearchInputRef.current?.select();
        }, 0);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isVisible, activeFileTab?.key, activeFileTab?.data]);

  useEffect(() => {
    const onSelectionChange = () => {
      const container = fileBodyRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setFileSelectionAction(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        setFileSelectionAction(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () =>
      document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  useEffect(() => {
    if (!fileSelectionAction || !onQuoteSelection) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFileSelectionAction(null);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
        e.preventDefault();
        onQuoteSelection({
          text: fileSelectionAction.text,
          filePath: fileSelectionAction.filePath,
          fileLabel: fileSelectionAction.fileLabel,
        });
        clearFileSelection();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fileSelectionAction, onQuoteSelection, clearFileSelection]);

  const activePreviewKind = activeFileTab
    ? getPreviewKind(
        activeFileTab.label,
        activeFileTab.data?.language,
      )
    : null;

  const renderFileRowActions = (filePath: string) => {
    const norm = filePath.replace(/\\/g, "/");
    const mod = modifiedFiles?.[norm];
    return (
      <span className="ml-auto flex items-center gap-1.5 shrink-0">
        {mod && (
          <span className="px-1.5 py-0 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[10px] font-medium">
            {mod.taskKey} · {mod.op}
          </span>
        )}
        <button
          type="button"
          aria-label={t("files.tree.copyPathAria", { path: filePath })}
          title={t("files.tree.copyRelativePathTitle")}
          onClick={(e) => {
            e.stopPropagation();
            void navigator.clipboard?.writeText(filePath);
            setCopiedPath(filePath);
            setTimeout(() => setCopiedPath(null), 1200);
          }}
          className="opacity-70 md:opacity-0 md:group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring p-1.5 md:p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity"
        >
          {copiedPath === filePath ? (
            <Check className="h-3 w-3 text-emerald-500" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>
      </span>
    );
  };

  const renderDirectoryEntries = (entries: WorkspaceDirectoryEntry[], depth = 0) =>
    entries.map((entry) => {
      if (entry.isDir) {
        const isOpen = Boolean(expandedDirs[entry.path]);
        const isLoadingDir = Boolean(loadingDirs[entry.path]);
        const dirError = dirErrors[entry.path];
        const children = dirEntriesByPath[entry.path];
        const dirTitle = [
          entry.path,
          entry.isSymlink ? t("files.tree.symlink") : null,
          entry.isIgnored ? t("files.tree.ignoredBySearch") : null,
        ]
          .filter(Boolean)
          .join(" · ");

        return (
          <div key={entry.path}>
            <button
              type="button"
              title={dirTitle}
              data-ignored={entry.isIgnored ? "true" : undefined}
              data-symlink={entry.isSymlink ? "true" : undefined}
              onClick={() => toggleDir(entry.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setFileContextMenu({
                  path: entry.path,
                  isDir: true,
                  inViewer: false,
                  x: Math.min(e.clientX, window.innerWidth - 210),
                  y: Math.min(e.clientY, window.innerHeight - 160),
                });
              }}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              className={cn(
                "w-full flex items-center gap-1.5 py-2 md:py-1 pr-2 rounded hover:bg-accent/60 text-left text-xs",
                entry.isIgnored
                  ? "text-muted-foreground opacity-60 hover:opacity-90"
                  : "text-foreground",
              )}
            >
              {isLoadingDir ? (
                <Loader2 className="h-3.5 w-3.5 text-muted-foreground shrink-0 animate-spin" />
              ) : isOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              )}
              {isOpen ? (
                <FolderOpen
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    entry.isIgnored ? "text-muted-foreground/80" : "text-amber-400",
                  )}
                />
              ) : (
                <Folder
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    entry.isIgnored ? "text-muted-foreground/80" : "text-amber-400",
                  )}
                />
              )}
              <span className="truncate font-medium">{entry.name}</span>
              {entry.isSymlink && (
                <Link2
                  aria-label={t("files.tree.symlinkedFolderAria")}
                  className="h-3 w-3 text-muted-foreground/70 shrink-0"
                />
              )}
            </button>
            {isOpen && (
              <>
                {dirError && (
                  <div
                    style={{ paddingLeft: `${26 + (depth + 1) * 14}px` }}
                    className="py-1 pr-2 text-[11px] text-destructive/80 truncate"
                    title={dirError}
                  >
                    {dirError}
                  </div>
                )}
                {!dirError &&
                  children !== undefined &&
                  children.length === 0 &&
                  !isLoadingDir && (
                    <div
                      style={{ paddingLeft: `${26 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-[11px] italic text-muted-foreground/60"
                    >
                      {t("files.tree.emptyFolder")}
                    </div>
                  )}
                {!dirError &&
                  children !== undefined &&
                  children.length > 0 &&
                  renderDirectoryEntries(children, depth + 1)}
              </>
            )}
          </div>
        );
      }

      const { Icon, colorClass } = getFileIconMeta(entry.name);
      return (
        <div
          key={entry.path}
          role="button"
          tabIndex={0}
          title={
            entry.isSymlink
              ? `${entry.path} · ${t("files.tree.symlink")}`
              : entry.path
          }
          data-symlink={entry.isSymlink ? "true" : undefined}
          onClick={() => void openFile(entry.path)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setFileContextMenu({
              path: entry.path,
              isDir: false,
              inViewer: false,
              x: Math.min(e.clientX, window.innerWidth - 210),
              y: Math.min(e.clientY, window.innerHeight - 210),
            });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              void openFile(entry.path);
            }
          }}
          style={{ paddingLeft: `${26 + depth * 14}px` }}
          className="group w-full flex items-center gap-1.5 py-2 md:py-1 pr-2 rounded hover:bg-accent/60 text-left text-xs text-foreground/90 cursor-pointer"
        >
          <Icon className={cn("h-3.5 w-3.5 shrink-0", colorClass)} />
          <span className="truncate">{entry.name}</span>
          {entry.isSymlink && (
            <Link2
              aria-label={t("files.tree.symlinkedFileAria")}
              className="h-3 w-3 text-muted-foreground/70 shrink-0"
            />
          )}
          {renderFileRowActions(entry.path)}
        </div>
      );
    });

  return (
    <div
      className="flex-1 flex flex-col min-w-0 min-h-0 bg-background"
      aria-label={t("files.explorerAria")}
    >
      {/* Tab Bar — hidden while no file tabs are open (SessionView already
          exposes the Chat/Files switch) */}
      {openTabs.length > 0 && (
      <div className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 border-b border-border bg-card/40 overflow-x-auto no-scrollbar text-xs">
        <button
          type="button"
          onClick={() => setActiveTab("__files__")}
          className={cn(
            "inline-flex items-center gap-1.5 px-2.5 py-2 md:py-1 rounded-md font-medium shrink-0 transition-colors",
            activeTab === "__files__"
              ? "bg-card text-foreground shadow-xs border border-border/70"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
          <span>{t("files.tabs.files")}</span>
        </button>

        {openTabs.map((tab) => {
          const { Icon, colorClass } = getFileIconMeta(tab.label);
          return (
            <div
              key={tab.key}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault();
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closeTab(tab.key);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setFileTabContextMenu({
                  key: tab.key,
                  x: Math.min(e.clientX, window.innerWidth - 196),
                  y: Math.min(e.clientY, window.innerHeight - 160),
                });
              }}
              className={cn(
                "inline-flex items-center gap-1 pl-2.5 pr-1 py-1.5 md:py-1 rounded-md shrink-0 transition-colors",
                activeTab === tab.key
                  ? "bg-card text-foreground shadow-xs border border-border/70"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/40",
              )}
            >
              <button
                type="button"
                onClick={() => setActiveTab(tab.key)}
                className="inline-flex items-center gap-1.5 max-w-[160px]"
                title={tab.key}
              >
                <Icon className={cn("h-3 w-3 shrink-0", colorClass)} />
                <span className="truncate">{tab.label}</span>
              </button>
              <button
                type="button"
                aria-label={t("files.tabs.closeFileAria", { name: tab.label })}
                onClick={() => closeTab(tab.key)}
                className="p-1.5 md:p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>
      )}

      {activeTab === "__files__" ? (
        <div className="flex-1 flex flex-col min-h-0">
          {/* Explorer Toolbar */}
          {effectiveRemoteMode ? (
            <div className="shrink-0 flex flex-col gap-1.5 px-3 py-2 border-b border-border/60 bg-card/20 text-xs">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-primary/15 text-primary border border-primary/25 text-[10px] font-medium shrink-0">
                  <Server className="h-3 w-3" />
                  Hermes
                </span>
                {remoteWorkerName && (
                <span
                  data-testid="workspace-remote-worker-badge"
                  title={
                    workspaceDir
                      ? t("files.toolbar.remoteWorkerTitleWithDir", {
                          name: remoteWorkerName,
                          dir: workspaceDir,
                        })
                      : t("files.toolbar.remoteWorkerTitle", {
                          name: remoteWorkerName,
                        })
                  }
                  className={cn(
                    "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 max-w-[140px]",
                    getWorkerKindStyle(remoteWorkerKind).sidebarBadge,
                  )}
                >
                  <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{remoteWorkerName}</span>
                </span>
              )}
              {workspaceDir && (
                  <div
                    role="group"
                    aria-label={t("files.toolbar.filesystemSourceAria")}
                    className="inline-flex rounded-md border border-border/70 overflow-hidden shrink-0"
                  >
                    <button
                      type="button"
                      aria-pressed={true}
                      onClick={() => setBrowseMode("remote")}
                      className="px-2 py-0.5 text-[10px] bg-primary/15 text-primary font-medium"
                    >
                      {t("files.toolbar.remote")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={false}
                      onClick={() => {
                        setSearchQuery("");
                        setBrowseMode("local");
                      }}
                      className="px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      {t("files.toolbar.local")}
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  aria-label={t("files.toolbar.parentDirectoryAria")}
                  title={
                    remoteParentPath
                      ? t("files.toolbar.upTo", { path: remoteParentPath })
                      : t("files.toolbar.atRoot")
                  }
                  disabled={!remoteParentPath || loadingList}
                  onClick={() => {
                    if (remoteParentPath) {
                      setSearchQuery("");
                      void loadRemoteDirectory(remoteParentPath);
                    }
                  }}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40 shrink-0"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t("files.toolbar.remoteHomeAria")}
                  title={
                    remoteDefaultPath
                      ? t("files.toolbar.goTo", { path: remoteDefaultPath })
                      : t("files.toolbar.defaultDirectory")
                  }
                  disabled={!remoteDefaultPath || loadingList}
                  onClick={() => {
                    if (remoteDefaultPath) {
                      setSearchQuery("");
                      void loadRemoteDirectory(remoteDefaultPath);
                    }
                  }}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40 shrink-0"
                >
                  <Home className="h-3.5 w-3.5" />
                </button>
                <form
                  className="flex-1 min-w-0"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = remotePathInput.trim();
                    if (trimmed) {
                      setSearchQuery("");
                      void loadRemoteDirectory(trimmed);
                    }
                  }}
                >
                  <input
                    type="text"
                    aria-label={t("files.toolbar.remotePathAria")}
                    placeholder="/home/user"
                    value={remotePathInput}
                    onChange={(e) => setRemotePathInput(e.target.value)}
                    className="w-full h-7 px-2 rounded-md border border-input bg-background font-mono text-[11px] focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                </form>
                <button
                  type="button"
                  aria-label={t("files.toolbar.refreshRemoteAria")}
                  onClick={() => void loadRemoteDirectory(remotePath)}
                  disabled={loadingList}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50 shrink-0"
                >
                  <RefreshCw
                    className={cn("h-3.5 w-3.5", loadingList && "animate-spin")}
                  />
                </button>
              </div>
              <div className="relative flex-1 min-w-0">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  aria-label={t("files.toolbar.filterRemoteAria")}
                  placeholder={t("files.toolbar.filterRemotePlaceholder")}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full h-8 md:h-7 pl-7 pr-2 rounded-md border border-input bg-background text-base md:text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
            </div>
          ) : (
            <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-border/60 bg-card/20 text-xs">
              {isRemoteHermes && (
                <div
                  role="group"
                  aria-label={t("files.toolbar.filesystemSourceAria")}
                  className="inline-flex rounded-md border border-border/70 overflow-hidden shrink-0"
                >
                  <button
                    type="button"
                    aria-pressed={false}
                    onClick={() => {
                      setSearchQuery("");
                      setBrowseMode("remote");
                    }}
                    className="px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                  >
                    {t("files.toolbar.remote")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={true}
                    onClick={() => setBrowseMode("local")}
                    className="px-2 py-0.5 text-[10px] bg-primary/15 text-primary font-medium"
                  >
                    {t("files.toolbar.local")}
                  </button>
                </div>
              )}
              {remoteWorkerName && (
                <span
                  data-testid="workspace-remote-worker-badge"
                  title={
                    workspaceDir
                      ? t("files.toolbar.remoteWorkerTitleWithDir", {
                          name: remoteWorkerName,
                          dir: workspaceDir,
                        })
                      : t("files.toolbar.remoteWorkerTitle", {
                          name: remoteWorkerName,
                        })
                  }
                  className={cn(
                    "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 max-w-[140px]",
                    getWorkerKindStyle(remoteWorkerKind).sidebarBadge,
                  )}
                >
                  <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{remoteWorkerName}</span>
                </span>
              )}
              {workspaceDir && (
                <span
                  title={workspaceDir}
                  className="hidden sm:inline-block font-mono text-[11px] text-muted-foreground truncate max-w-[240px]"
                >
                  {workspaceDir}
                </span>
              )}
              {modifiedFiles && Object.keys(modifiedFiles).length > 0 && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[10px] font-medium shrink-0 whitespace-nowrap">
                  {t("files.toolbar.modifiedByTeam", {
                    count: Object.keys(modifiedFiles).length,
                  })}
                </span>
              )}
              <div className="relative flex-1 min-w-0">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  aria-label={t("files.toolbar.filterWorkspaceAria")}
                  placeholder={t("files.toolbar.filterWorkspacePlaceholder")}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full h-9 md:h-7 pl-7 pr-2 rounded-md border border-input bg-background text-base md:text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
              <button
                type="button"
                aria-label={t("files.toolbar.refreshWorkspaceAria")}
                onClick={() => void loadFiles()}
                disabled={loadingList}
                className="h-9 w-9 md:h-7 md:w-7 inline-flex items-center justify-center rounded-md border border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50 shrink-0"
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", loadingList && "animate-spin")}
                />
              </button>
            </div>
          )}

          {/* File Tree / Remote Directory / Filtered List */}
          <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
            {listError && (
              <div className="p-2 rounded border border-destructive/40 bg-destructive/10 text-destructive text-xs">
                {listError}
              </div>
            )}
            {effectiveRemoteMode ? (
              <>
                {!loadingList &&
                  filteredRemoteEntries.length === 0 &&
                  !listError && (
                    <div className="text-center text-muted-foreground text-xs py-10">
                      {searchQuery.trim()
                        ? t("files.empty.noMatchingRemote")
                        : t("files.empty.emptyRemoteDir")}
                    </div>
                  )}
                {filteredRemoteEntries.map((entry) => {
                  if (entry.isDirectory) {
                    return (
                      <div
                        key={entry.path}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setSearchQuery("");
                          void loadRemoteDirectory(entry.path);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSearchQuery("");
                            void loadRemoteDirectory(entry.path);
                          }
                        }}
                        className="group w-full flex items-center gap-2 px-2.5 py-2 md:py-1 rounded hover:bg-accent/60 text-left text-xs font-mono text-foreground/90 cursor-pointer"
                      >
                        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <Folder className="h-3.5 w-3.5 text-amber-400/90 shrink-0" />
                        <span className="truncate">{entry.name}</span>
                      </div>
                    );
                  }
                  const { Icon, colorClass } = getFileIconMeta(entry.name);
                  return (
                    <div
                      key={entry.path}
                      role="button"
                      tabIndex={0}
                      onClick={() => void openFile(entry.path)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setFileContextMenu({
                          path: entry.path,
                          isDir: false,
                          inViewer: false,
                          x: Math.min(e.clientX, window.innerWidth - 210),
                          y: Math.min(e.clientY, window.innerHeight - 210),
                        });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openFile(entry.path);
                        }
                      }}
                      className="group w-full flex items-center gap-2 px-2.5 py-2 md:py-1 rounded hover:bg-accent/60 text-left text-xs font-mono text-foreground/90 cursor-pointer"
                    >
                      <span className="w-3.5 shrink-0" />
                      <Icon className={cn("h-3.5 w-3.5 shrink-0", colorClass)} />
                      <span className="truncate">{entry.name}</span>
                      {renderFileRowActions(entry.path)}
                    </div>
                  );
                })}
              </>
            ) : (
              <>
                {searchQuery.trim() ? (
                  <>
                    {loadingSearch && (
                      <div className="flex items-center justify-center gap-1.5 text-muted-foreground text-xs py-6">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{t("files.empty.searchingWorkspace")}</span>
                      </div>
                    )}
                    {!loadingSearch && searchResults.length === 0 && !listError && (
                      <div className="text-center text-muted-foreground text-xs py-10">
                        {t("files.empty.noMatchingFiles")}
                      </div>
                    )}
                    {searchResults.map((filePath) => {
                      const { Icon, colorClass } = getFileIconMeta(filePath);
                      return (
                        <div
                          key={filePath}
                          role="button"
                          tabIndex={0}
                          onClick={() => void openFile(filePath)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setFileContextMenu({
                              path: filePath,
                              isDir: false,
                              inViewer: false,
                              x: Math.min(e.clientX, window.innerWidth - 210),
                              y: Math.min(e.clientY, window.innerHeight - 210),
                            });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void openFile(filePath);
                            }
                          }}
                          className="group w-full flex items-center gap-2 px-2.5 py-2 md:py-1 rounded hover:bg-accent/60 text-left text-xs font-mono text-foreground/90 cursor-pointer"
                        >
                          <Icon className={cn("h-3.5 w-3.5 shrink-0", colorClass)} />
                          <span className="truncate">{filePath}</span>
                          {renderFileRowActions(filePath)}
                        </div>
                      );
                    })}
                  </>
                ) : (
                  <>
                    {!loadingList && rootEntries.length === 0 && !listError && (
                      <div className="text-center text-muted-foreground text-xs py-10">
                        {t("files.empty.noFilesInWorkspace")}
                      </div>
                    )}
                    {renderDirectoryEntries(rootEntries)}
                  </>
                )}
              </>
            )}
          </div>
        </div>
      ) : activeFileTab ? (
        <div className="flex-1 flex flex-col min-h-0">
          {/* File Viewer Sub-header */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-2.5 sm:px-3 py-1.5 border-b border-border/60 bg-card/20 text-xs">
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
              <button
                type="button"
                aria-label={t("files.viewer.backToFilesAria")}
                onClick={() => setActiveTab("__files__")}
                className="md:hidden h-8 w-8 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <span
                title={activeFileTab.data?.path ?? activeFileTab.key}
                className="font-mono text-[11px] text-muted-foreground truncate"
              >
                {activeFileTab.data?.relativePath ?? activeFileTab.key}
              </span>
              {activeFileTab.data && (
                <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 text-[10px] font-medium shrink-0">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  {justUpdatedKey === activeFileTab.key
                    ? t("files.viewer.updated")
                    : t("files.viewer.synced")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {(activeFileTab.data?.mediaKind || activeFileTab.data?.language) && (
                <span className="hidden sm:inline-block px-1.5 py-0.5 rounded bg-muted text-[10px] text-muted-foreground capitalize">
                  {activeFileTab.data.mediaKind ?? activeFileTab.data.language}
                </span>
              )}
              {activePreviewKind && (
                <div className="inline-flex rounded-md border border-border/80 overflow-hidden">
                  <button
                    type="button"
                    aria-pressed={activeFileTab.viewMode === "preview"}
                    onClick={() =>
                      setOpenTabs((prev) =>
                        prev.map((tab) =>
                          tab.key === activeFileTab.key
                            ? { ...tab, viewMode: "preview" }
                            : tab,
                        ),
                      )
                    }
                    className={cn(
                      "inline-flex items-center gap-1 px-2.5 py-1 sm:px-2 sm:py-0.5 text-[11px] sm:text-[10px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                      activeFileTab.viewMode === "preview"
                        ? "bg-primary/15 text-primary font-medium"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {activePreviewKind === "csv" ? (
                      <Table2 className="h-3 w-3" />
                    ) : (
                      <Eye className="h-3 w-3" />
                    )}
                    {activePreviewKind === "json"
                      ? t("files.viewer.formatted")
                      : activePreviewKind === "csv"
                        ? t("files.viewer.table")
                        : t("files.viewer.preview")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={activeFileTab.viewMode === "code"}
                    onClick={() =>
                      setOpenTabs((prev) =>
                        prev.map((tab) =>
                          tab.key === activeFileTab.key
                            ? { ...tab, viewMode: "code" }
                            : tab,
                        ),
                      )
                    }
                    className={cn(
                      "inline-flex items-center gap-1 px-2.5 py-1 sm:px-2 sm:py-0.5 text-[11px] sm:text-[10px] border-l border-border/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                      activeFileTab.viewMode === "code"
                        ? "bg-primary/15 text-primary font-medium"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Code2 className="h-3 w-3" />
                    {activePreviewKind === "markdown"
                      ? t("files.viewer.raw")
                      : t("files.viewer.code")}
                  </button>
                </div>
              )}
              <button
                type="button"
                aria-label={t("files.viewer.reloadFileAria")}
                onClick={() => void openFile(activeFileTab.key)}
                className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground"
              >
                <RefreshCw
                  className={cn(
                    "h-3.5 w-3.5",
                    activeFileTab.loading && "animate-spin",
                  )}
                />
              </button>
              {activeFileTab.data && !activeFileTab.data.isBinary && (
                <>
                  <button
                    type="button"
                    aria-label={t("files.viewer.findInFileAria")}
                    title={t("files.viewer.findInFileTitle")}
                    onClick={() => {
                      setShowFileSearch((v) => {
                        const next = !v;
                        if (next) {
                          setTimeout(() => {
                            fileSearchInputRef.current?.focus();
                            fileSearchInputRef.current?.select();
                          }, 0);
                        }
                        return next;
                      });
                    }}
                    className={cn(
                      "h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground",
                      showFileSearch && "bg-primary/15 text-primary",
                    )}
                  >
                    <Search className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("files.viewer.copyFileContentAria")}
                    onClick={() => {
                      void navigator.clipboard?.writeText(
                        activeFileTab.data?.content ?? "",
                      );
                      setCopiedPath(activeFileTab.key);
                      setTimeout(() => setCopiedPath(null), 1500);
                    }}
                    className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                  >
                    {copiedPath === activeFileTab.key ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </>
              )}
              {activeImageSrc && (
                <button
                  type="button"
                  aria-label={t("files.viewer.copyImageAria")}
                  title={t("files.viewer.copyImageTitle")}
                  onClick={() => void handleCopyImage(activeImageSrc)}
                  className="h-8 w-8 sm:h-6 sm:w-auto sm:px-2 inline-flex items-center justify-center gap-1 rounded border border-transparent sm:border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground text-[11px] font-medium transition-colors"
                >
                  {copiedImage ? (
                    <Check className="h-3.5 w-3.5 sm:h-3 sm:w-3 text-emerald-500 shrink-0" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 sm:h-3 sm:w-3 shrink-0" />
                  )}
                  <span className="hidden sm:inline whitespace-nowrap">
                    {t("files.viewer.copyImageTitle")}
                  </span>
                </button>
              )}
              <div ref={headerActionsMenuRef} className="relative">
                <button
                  type="button"
                  aria-label={t("files.viewer.fileActionsAria")}
                  aria-haspopup="menu"
                  aria-expanded={showHeaderActionsMenu}
                  onClick={() => setShowHeaderActionsMenu((v) => !v)}
                  className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                >
                  <MoreVertical className="h-3.5 w-3.5" />
                </button>
                {showHeaderActionsMenu && (
                  <div
                    role="menu"
                    aria-label={t("files.viewer.fileActionsMenuAria")}
                    className="absolute right-0 top-full mt-1 z-[60] min-w-[190px] rounded-xl border border-border bg-card text-card-foreground shadow-xl py-1.5 text-xs"
                  >
                    {activeFileTab.data && !activeFileTab.data.isBinary && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowHeaderActionsMenu(false);
                          void handleCopyContent(
                            activeFileTab.key,
                            activeFileTab.data?.content ?? "",
                          );
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                      >
                        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>{t("files.contextMenu.copyContent")}</span>
                      </button>
                    )}
                    {activeImageSrc && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowHeaderActionsMenu(false);
                          void handleCopyImage(activeImageSrc);
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                      >
                        <ImageIcon className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>{t("files.contextMenu.copyImage")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderActionsMenu(false);
                        void handleDownloadFile(activeFileTab.key);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                    >
                      <Download className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>{t("files.contextMenu.downloadFile")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderActionsMenu(false);
                        void handleCopyPath(
                          activeFileTab.data?.path ?? activeFileTab.key,
                        );
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                    >
                      <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>{t("files.contextMenu.copyPath")}</span>
                    </button>
                    {activeFileTab.data && !activeFileTab.data.isBinary && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowHeaderActionsMenu(false);
                          openInFileSearch();
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                      >
                        <Search className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>{t("files.contextMenu.search")}</span>
                      </button>
                    )}
                    {(!activeImageSrc || isLocalBackend()) && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowHeaderActionsMenu(false);
                          handleRevealInExplorer(activeFileTab.key);
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                        <span>
                          {activeImageSrc
                            ? getRevealInOsLabel()
                            : t("files.contextMenu.showInFileExplorer")}
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {showFileSearch &&
            activeFileTab.data &&
            !activeFileTab.data.isBinary && (
              <div className="shrink-0 flex flex-wrap sm:flex-nowrap items-center gap-1.5 px-2.5 sm:px-3 py-1.5 border-b border-border/60 bg-muted/30 text-xs">
                <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <input
                  ref={fileSearchInputRef}
                  type="text"
                  aria-label={t("files.viewer.findInFileAria")}
                  placeholder={t("files.viewer.findInFilePlaceholder")}
                  value={fileSearchQuery}
                  onChange={(e) => setFileSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setShowFileSearch(false);
                    } else if (e.key === "Enter" && fileSearchMatches.length > 0) {
                      e.preventDefault();
                      setFileSearchIndex((prev) =>
                        e.shiftKey ? prev - 1 : prev + 1,
                      );
                    }
                  }}
                  className="flex-1 min-w-[120px] h-8 sm:h-6 px-2 rounded border border-input bg-background text-base sm:text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                />
                <span className="text-[11px] text-muted-foreground tabular-nums shrink-0 min-w-[54px] text-right">
                  {fileSearchQuery.trim()
                    ? fileSearchMatches.length > 0
                      ? t("files.viewer.searchMatches", {
                          current: normalizedSearchIndex + 1,
                          total: fileSearchMatches.length,
                        })
                      : t("files.viewer.noResults")
                    : ""}
                </span>
                <button
                  type="button"
                  aria-label={t("files.viewer.previousMatchAria")}
                  disabled={fileSearchMatches.length === 0}
                  onClick={() => setFileSearchIndex((prev) => prev - 1)}
                  className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t("files.viewer.nextMatchAria")}
                  disabled={fileSearchMatches.length === 0}
                  onClick={() => setFileSearchIndex((prev) => prev + 1)}
                  className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t("files.viewer.closeSearchAria")}
                  onClick={() => setShowFileSearch(false)}
                  className="h-8 w-8 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

          {/* File Body */}
          <div
            ref={fileBodyRef}
            onMouseUp={updateFileSelectionAction}
            onKeyUp={updateFileSelectionAction}
            onScroll={() => setFileSelectionAction(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              const pos = clampContextMenuPosition(e.clientX, e.clientY, 216, 230);
              setFileContextMenu({
                path: activeFileTab.key,
                copyPath: activeFileTab.data?.path ?? activeFileTab.key,
                isDir: false,
                inViewer: true,
                isBinary: activeFileTab.data?.isBinary ?? false,
                cachedContent: activeFileTab.data?.isBinary
                  ? undefined
                  : activeFileTab.data?.content,
                imageDataUrl: activeFileTab.data?.imageDataUrl ?? undefined,
                x: pos.x,
                y: pos.y,
              });
            }}
            className="flex-1 overflow-auto p-3"
          >
            {activeFileTab.loading && !activeFileTab.data ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                <span>{t("files.viewer.readingFile")}</span>
              </div>
            ) : activeFileTab.error ? (
              <div className="p-3 rounded-lg border border-destructive/40 bg-destructive/10 text-destructive text-xs">
                {activeFileTab.error}
              </div>
            ) : activeFileTab.data?.imageDataUrl ? (
              <div
                data-testid="workspace-image-viewer"
                className="flex flex-col gap-2.5 min-h-full"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border border-border/70 bg-card/60 text-xs">
                  <div
                    role="toolbar"
                    aria-label={t("files.viewer.zoomToolbarAria")}
                    className="flex flex-wrap items-center gap-1"
                  >
                    <button
                      type="button"
                      aria-label={t("files.viewer.zoomOutAria")}
                      title={t("files.viewer.zoomOutTitle")}
                      disabled={
                        imageZoomMode === "custom" && imageZoom <= IMAGE_ZOOM_MIN
                      }
                      onClick={() => stepImageZoom(-IMAGE_ZOOM_STEP)}
                      className="h-7 w-7 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded-md border border-border/70 bg-background/70 hover:bg-accent text-foreground/85 hover:text-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <span
                      data-testid="image-zoom-readout"
                      aria-live="polite"
                      className="min-w-[3rem] px-1 text-center font-mono text-[11px] tabular-nums text-foreground/90 select-none"
                    >
                      {Math.round(imageZoom * 100)}%
                    </span>
                    <button
                      type="button"
                      aria-label={t("files.viewer.zoomInAria")}
                      title={t("files.viewer.zoomInTitle")}
                      disabled={
                        imageZoomMode === "custom" && imageZoom >= IMAGE_ZOOM_MAX
                      }
                      onClick={() => stepImageZoom(IMAGE_ZOOM_STEP)}
                      className="h-7 w-7 sm:h-6 sm:w-6 inline-flex items-center justify-center rounded-md border border-border/70 bg-background/70 hover:bg-accent text-foreground/85 hover:text-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                    <div className="inline-flex rounded-md border border-border/80 bg-background/70 overflow-hidden ml-0.5">
                      <button
                        type="button"
                        aria-pressed={imageZoomMode === "fit"}
                        title={t("files.viewer.zoomFitTitle")}
                        onClick={resetImageView}
                        className={cn(
                          "px-2 py-1 sm:py-0.5 text-[11px] sm:text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                          imageZoomMode === "fit"
                            ? "bg-primary/15 text-primary"
                            : "text-muted-foreground hover:text-foreground hover:bg-accent/50",
                        )}
                      >
                        {t("files.viewer.zoomFit")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={
                          imageZoomMode === "custom" && imageZoom === 1
                        }
                        title={t("files.viewer.zoomActualSizeTitle")}
                        onClick={setActualSizeImageView}
                        className={cn(
                          "px-2 py-1 sm:py-0.5 text-[11px] sm:text-[10px] font-medium border-l border-border/80 tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                          imageZoomMode === "custom" && imageZoom === 1
                            ? "bg-primary/15 text-primary"
                            : "text-muted-foreground hover:text-foreground hover:bg-accent/50",
                        )}
                      >
                        {t("files.viewer.zoomActualSize")}
                      </button>
                    </div>
                    <button
                      type="button"
                      title={t("files.viewer.zoomResetTitle")}
                      disabled={
                        imageZoomMode === "fit" &&
                        imageZoom === 1 &&
                        imagePan.x === 0 &&
                        imagePan.y === 0
                      }
                      onClick={resetImageView}
                      className="h-7 sm:h-6 inline-flex items-center gap-1 px-2 rounded-md border border-border/70 bg-background/70 hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:pointer-events-none text-[11px] sm:text-[10px] font-medium transition-colors"
                    >
                      <RotateCcw className="h-3 w-3 shrink-0" />
                      <span>{t("files.viewer.zoomReset")}</span>
                    </button>
                  </div>
                  <span className="text-[11px] text-muted-foreground font-mono truncate max-w-full">
                    {activeFileTab.data.relativePath} ·{" "}
                    {(activeFileTab.data.sizeBytes / 1024).toFixed(1)} KB
                  </span>
                </div>

                <div
                  ref={imageStageRef}
                  data-testid="workspace-image-stage"
                  data-zoom-mode={imageZoomMode}
                  data-zoom-scale={imageZoom}
                  data-pan-x={imagePan.x}
                  data-pan-y={imagePan.y}
                  onMouseDown={handleImageMouseDown}
                  onTouchStart={handleImageTouchStart}
                  onTouchMove={handleImageTouchMove}
                  onTouchEnd={handleImageTouchEnd}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const pos = clampContextMenuPosition(
                      e.clientX,
                      e.clientY,
                      220,
                      190,
                    );
                    setFileContextMenu({
                      path: activeFileTab.key,
                      copyPath: activeFileTab.data?.path ?? activeFileTab.key,
                      isDir: false,
                      inViewer: true,
                      isBinary: true,
                      imageDataUrl: activeFileTab.data?.imageDataUrl ?? undefined,
                      x: pos.x,
                      y: pos.y,
                    });
                  }}
                  className={cn(
                    "relative flex-1 min-h-[240px] max-h-[75vh] w-full overflow-hidden flex items-center justify-center p-4 rounded-xl border border-border/70 bg-card/40 select-none",
                    canPanImage
                      ? isImagePanning
                        ? "cursor-grabbing touch-none"
                        : "cursor-grab touch-none"
                      : "cursor-default",
                  )}
                >
                  <img
                    src={activeFileTab.data.imageDataUrl}
                    alt={activeFileTab.label}
                    draggable={false}
                    style={
                      imageZoomMode === "custom"
                        ? {
                            transform: `translate3d(${imagePan.x}px, ${imagePan.y}px, 0) scale(${imageZoom})`,
                            transformOrigin: "center center",
                          }
                        : undefined
                    }
                    className={cn(
                      "rounded-lg border border-border/60 select-none",
                      imageZoomMode === "fit"
                        ? "max-w-full max-h-[70vh] object-contain"
                        : "max-w-none max-h-none",
                      !isImagePanning && "transition-transform duration-100",
                    )}
                  />
                </div>
              </div>
            ) : activeFileTab.data?.mediaKind === "video" ||
              activeFileTab.data?.mediaKind === "audio" ? (
              <WorkspaceMediaPlayer
                file={activeFileTab.data}
                label={activeFileTab.label}
                streamUrl={buildWorkspaceMediaStreamUrl(
                  sessionId,
                  activeFileTab.key,
                )}
                isLocal={isLocalBackend()}
                onDownload={() => handleDownloadFile(activeFileTab.key)}
                onRevealInExplorer={() =>
                  handleRevealInExplorer(activeFileTab.key)
                }
                onOpenExternally={(filePath) => {
                  void openFileInDefaultApp(filePath).catch(() => {});
                }}
              />
            ) : activeFileTab.data?.isBinary ? (
              <div className="text-center py-12 text-xs text-muted-foreground">
                {t("files.viewer.binaryPreviewUnavailable", {
                  size: activeFileTab.data.sizeBytes,
                })}
              </div>
            ) : activeFileTab.data ? (
              <>
                {activeFileTab.data.truncated && (
                  <div className="mb-2 px-2.5 py-1.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300 text-[11px]">
                    {t("files.viewer.fileTruncated", {
                      size: activeFileTab.data.sizeBytes,
                    })}
                  </div>
                )}
                {activeFileTab.viewMode === "preview" &&
                activePreviewKind === "markdown" ? (
                  <div className="max-w-4xl mx-auto text-sm">
                    <MarkdownMessage content={activeFileTab.data.content} />
                  </div>
                ) : activeFileTab.viewMode === "preview" &&
                  activePreviewKind === "svg" ? (
                  <div className="flex items-center justify-center p-6 rounded-xl border border-border/70 bg-card/40">
                    <img
                      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(activeFileTab.data.content)}`}
                      alt={activeFileTab.label}
                      className="max-w-full max-h-[70vh] object-contain"
                    />
                  </div>
                ) : activeFileTab.viewMode === "preview" &&
                  activePreviewKind === "html" ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-border/70 bg-muted/40 text-[11px] text-muted-foreground">
                      <span>{t("files.viewer.htmlScriptsDisabled")}</span>
                      {isLocalBackend() && activeFileTab.data.path && (
                        <button
                          type="button"
                          onClick={() => {
                            void openExternalBrowserUrl(
                              activeFileTab.data!.path,
                            ).catch((err) => {
                              console.error(
                                "Failed to open in external browser:",
                                err,
                              );
                            });
                          }}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background text-foreground hover:bg-accent transition-colors text-[11px] font-medium shrink-0"
                        >
                          <ExternalLink className="h-3 w-3" />
                          {t("files.viewer.openInExternalBrowser")}
                        </button>
                      )}
                    </div>
                    <iframe
                      sandbox=""
                      srcDoc={activeFileTab.data.content}
                      title={activeFileTab.label}
                      className="w-full h-[70vh] rounded-lg border border-border bg-white"
                    />
                  </div>
                ) : activeFileTab.viewMode === "preview" &&
                  activePreviewKind === "json" ? (
                  <ShikiCodeBlock
                    code={(() => {
                      try {
                        return JSON.stringify(
                          JSON.parse(activeFileTab.data.content),
                          null,
                          2,
                        );
                      } catch {
                        return activeFileTab.data.content;
                      }
                    })()}
                    language="json"
                  />
                ) : activeFileTab.viewMode === "preview" &&
                  activePreviewKind === "csv" ? (
                  <div className="overflow-auto rounded-lg border border-border">
                    <table className="w-full text-xs text-left border-collapse">
                      <tbody>
                        {parseCsvRows(activeFileTab.data.content).map(
                          (row, rIdx) => (
                            <tr
                              key={rIdx}
                              className={cn(
                                "border-b border-border/50",
                                rIdx === 0 &&
                                  "bg-muted/50 font-semibold text-foreground",
                              )}
                            >
                              {row.map((cell, cIdx) => (
                                <td
                                  key={cIdx}
                                  className="px-2.5 py-1.5 border-r border-border/40 last:border-r-0 font-mono"
                                >
                                  {cell}
                                </td>
                              ))}
                            </tr>
                          ),
                        )}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <ShikiCodeBlock
                    code={activeFileTab.data.content}
                    language={activeFileTab.data.language}
                    highlightRange={activeFileTab.highlightRange}
                    searchQuery={showFileSearch ? fileSearchQuery : undefined}
                    activeMatch={showFileSearch ? activeSearchMatch : null}
                  />
                )}
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {fileTabContextMenu &&
        (() => {
          const targetIdx = openTabs.findIndex(
            (t) => t.key === fileTabContextMenu.key,
          );
          if (targetIdx === -1) return null;
          const otherKeys = openTabs
            .filter((t) => t.key !== fileTabContextMenu.key)
            .map((t) => t.key);
          const rightKeys = openTabs.slice(targetIdx + 1).map((t) => t.key);
          const allKeys = openTabs.map((t) => t.key);

          return (
            <div
              ref={contextMenuRef}
              role="menu"
              aria-label={t("files.contextMenu.tabActionsAria")}
              style={{ left: fileTabContextMenu.x, top: fileTabContextMenu.y }}
              className="fixed z-50 min-w-[180px] rounded-lg border border-border bg-card text-card-foreground shadow-xl py-1 text-xs"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const key = fileTabContextMenu.key;
                  setFileTabContextMenu(null);
                  void handleDownloadFile(key);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Download className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.downloadFile")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const key = fileTabContextMenu.key;
                  setFileTabContextMenu(null);
                  handleCopyPath(key);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.copyPath")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const key = fileTabContextMenu.key;
                  setFileTabContextMenu(null);
                  handleRevealInExplorer(key);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                <span>{t("files.contextMenu.showInFileExplorer")}</span>
              </button>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const key = fileTabContextMenu.key;
                  setFileTabContextMenu(null);
                  closeTab(key);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                {t("files.contextMenu.close")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={otherKeys.length === 0}
                onClick={() => {
                  setFileTabContextMenu(null);
                  closeTabs(otherKeys);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("files.contextMenu.closeOtherTabs")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={rightKeys.length === 0}
                onClick={() => {
                  setFileTabContextMenu(null);
                  closeTabs(rightKeys);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("files.contextMenu.closeTabsToRight")}
              </button>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileTabContextMenu(null);
                  closeTabs(allKeys);
                }}
                className="w-full text-left px-3 py-1.5 text-destructive hover:bg-destructive/10 transition-colors"
              >
                {t("files.contextMenu.closeAllTabs")}
              </button>
            </div>
          );
        })()}

      {fileContextMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={fileContextMenuRef}
            role="menu"
            aria-label={
              fileContextMenu.imageDataUrl
                ? t("files.contextMenu.imageActionsAria")
                : t("files.contextMenu.workspaceFileActionsAria")
            }
            style={{ left: fileContextMenu.x, top: fileContextMenu.y }}
            className="fixed z-[70] min-w-[200px] rounded-xl border border-border bg-card text-card-foreground shadow-xl py-1.5 text-xs select-none"
          >
            {!fileContextMenu.isDir && !fileContextMenu.inViewer && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileContextMenu.path;
                  setFileContextMenu(null);
                  void openFile(target);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.open")}</span>
              </button>
            )}
            {!fileContextMenu.isDir && !fileContextMenu.isBinary && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileContextMenu.path;
                  const cached = fileContextMenu.cachedContent;
                  setFileContextMenu(null);
                  void handleCopyContent(target, cached);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.copyContent")}</span>
              </button>
            )}
            {fileContextMenu.imageDataUrl && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const src = fileContextMenu.imageDataUrl!;
                  setFileContextMenu(null);
                  void handleCopyImage(src);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <ImageIcon className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.copyImage")}</span>
              </button>
            )}
            {!fileContextMenu.isDir && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileContextMenu.path;
                  setFileContextMenu(null);
                  void handleDownloadFile(target);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Download className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.downloadFile")}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = fileContextMenu.copyPath ?? fileContextMenu.path;
                setFileContextMenu(null);
                void handleCopyPath(target);
              }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
            >
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{t("files.contextMenu.copyPath")}</span>
            </button>
            {fileContextMenu.inViewer && !fileContextMenu.isBinary && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileContextMenu(null);
                  openInFileSearch();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <Search className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{t("files.contextMenu.search")}</span>
              </button>
            )}
            {(!fileContextMenu.imageDataUrl || isLocalBackend()) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = fileContextMenu.path;
                  setFileContextMenu(null);
                  handleRevealInExplorer(target);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left"
              >
                <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                <span>
                  {fileContextMenu.imageDataUrl
                    ? getRevealInOsLabel()
                    : t("files.contextMenu.showInFileExplorer")}
                </span>
              </button>
            )}
          </div>,
          document.body,
        )}

      {viewerToast &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[80] pointer-events-none max-w-[calc(100vw-2rem)]">
            <div
              key={viewerToast.id}
              data-testid="workspace-viewer-toast"
              role={viewerToast.kind === "error" ? "alert" : "status"}
              aria-live={viewerToast.kind === "error" ? "assertive" : "polite"}
              className={cn(
                "pointer-events-auto inline-flex items-center gap-2 px-3 py-2 rounded-xl border bg-card/95 backdrop-blur-sm shadow-xl text-xs font-medium",
                viewerToast.kind === "error"
                  ? "border-destructive/40 text-destructive"
                  : "border-emerald-500/40 text-foreground",
              )}
            >
              {viewerToast.kind === "error" ? (
                <AlertCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
              ) : (
                <Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
              )}
              <span className="truncate">{viewerToast.message}</span>
            </div>
          </div>,
          document.body,
        )}

      {fileSelectionAction && onQuoteSelection && (
        <div
          role="toolbar"
          aria-label={t("files.viewer.fileSelectionActionsAria")}
          style={{ left: fileSelectionAction.left, top: fileSelectionAction.top }}
          className="fixed z-50 rounded-full border border-border bg-card/95 backdrop-blur-sm shadow-lg overflow-hidden text-xs flex items-center"
        >
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onQuoteSelection({
                text: fileSelectionAction.text,
                filePath: fileSelectionAction.filePath,
                fileLabel: fileSelectionAction.fileLabel,
              });
              clearFileSelection();
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 hover:bg-accent text-foreground transition-colors"
          >
            <Quote className="h-3.5 w-3.5 text-primary" />
            <span>{t("files.viewer.quote")}</span>
            <kbd className="text-[10px] text-muted-foreground font-mono">
              Ctrl+L
            </kbd>
          </button>
        </div>
      )}
    </div>
  );
}
