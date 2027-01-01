import {
  getAttachmentData,
  getAttachmentRemoteUrl,
  uploadAttachmentFile,
} from "../api";
import type { PromptAttachment, WorkflowAiAttachment } from "../types";
import { attachmentDataUrlCache } from "./attachmentDataUrlCache";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Per-file byte cap for inline text sent to the AI workflow generator. */
export const AI_ATTACHMENT_TEXT_LIMIT_BYTES = 32 * 1024;
/** Total byte cap across all inline attachment text sent to the AI generator. */
export const AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES = 96 * 1024;

const TEXT_ATTACHMENT_MIME_TYPES: Record<string, true> = {
  "application/json": true,
  "application/xml": true,
  "application/javascript": true,
  "application/x-yaml": true,
  "application/yaml": true,
  "application/toml": true,
  "application/sql": true,
  "application/x-sh": true,
};

const TEXT_ATTACHMENT_EXTENSIONS = [
  ".md",
  ".txt",
  ".yaml",
  ".yml",
  ".json",
  ".toml",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".sh",
  ".ps1",
  ".sql",
  ".html",
  ".css",
];

export function isTextLikeAttachment(att: PromptAttachment): boolean {
  const mime = (att.mimeType ?? "").toLowerCase().split(";")[0].trim();
  if (mime.startsWith("text/")) return true;
  if (TEXT_ATTACHMENT_MIME_TYPES[mime]) return true;
  const name = (att.name ?? "").toLowerCase();
  return TEXT_ATTACHMENT_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function base64ToBytes(raw: string): Uint8Array | null {
  const data = raw.startsWith("data:")
    ? raw.slice(raw.indexOf(",") + 1)
    : raw;
  if (!data) return null;
  try {
    const binary = globalThis.atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    let out = "";
    for (let i = 0; i < bytes.length; i += 1) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }
}

function utf8CodePointLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** UTF-8 byte length matching Rust's `String::len` after serialization. */
function utf8ByteLength(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += utf8CodePointLength(ch.codePointAt(0) ?? 0);
  }
  return total;
}

/**
 * Largest prefix length `<= maxBytes` that ends on a UTF-8 code point boundary.
 * When `maxBytes` lands inside a multi-byte sequence, walk back to its lead byte.
 */
function utf8PrefixLength(bytes: Uint8Array, maxBytes: number): number {
  if (bytes.length <= maxBytes) return bytes.length;
  if (maxBytes <= 0) return 0;
  if ((bytes[maxBytes] & 0xc0) !== 0x80) return maxBytes;
  let end = maxBytes - 1;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return end;
}

/**
 * Clamp text to a UTF-8 byte budget. Decoding invalid bytes can expand them into
 * U+FFFD replacement characters, so the decoded text can exceed the byte prefix.
 */
function truncateUtf8Text(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const size = utf8CodePointLength(ch.codePointAt(0) ?? 0);
    if (used + size > maxBytes) break;
    used += size;
    end += ch.length;
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Serialize composer attachments for the text-only AI workflow generator.
 * Text-like files carry decoded UTF-8 text capped at 32 KiB each and 96 KiB
 * total; images and binaries are sent as metadata-only references.
 */
export function serializePromptAttachmentsForAi(
  attachments: PromptAttachment[],
): WorkflowAiAttachment[] {
  let remaining = AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES;
  return attachments.map((att) => {
    const name =
      (att.name ?? "").trim() ||
      (att.kind === "image" ? "pasted-image.png" : "attachment");
    const mimeType = att.mimeType || "application/octet-stream";
    const metadata: WorkflowAiAttachment = { name, mimeType };
    if (!isTextLikeAttachment(att) || !att.data || remaining <= 0) {
      return metadata;
    }
    const bytes = base64ToBytes(att.data);
    if (!bytes || bytes.length === 0) return metadata;
    const budget = Math.min(AI_ATTACHMENT_TEXT_LIMIT_BYTES, remaining);
    const prefixLength = utf8PrefixLength(bytes, budget);
    if (prefixLength <= 0) return metadata;
    const text = truncateUtf8Text(
      decodeUtf8(bytes.subarray(0, prefixLength)),
      budget,
    );
    if (!text) return metadata;
    remaining -= utf8ByteLength(text);
    return { ...metadata, text };
  });
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export function isImageAttachment(att: PromptAttachment): boolean {
  return att.kind === "image" || att.mimeType.startsWith("image/");
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function resolveAttachmentSrc(
  att: PromptAttachment,
  variant: "thumb" | "full",
): Promise<string | null> {
  if (att.data) {
    return `data:${att.mimeType || "application/octet-stream"};base64,${att.data}`;
  }
  if (!att.id) return null;
  const remoteUrl = getAttachmentRemoteUrl(att.id, variant);
  if (remoteUrl) return remoteUrl;
  const cacheKey = `${att.id}:${variant}`;
  if (variant === "thumb") {
    const cached = attachmentDataUrlCache.get(cacheKey);
    if (cached) {
      return cached;
    }
  }
  try {
    const res = await getAttachmentData(att.id, variant);
    if (res?.dataUrl) {
      if (variant === "thumb") {
        attachmentDataUrlCache.set(cacheKey, res.dataUrl);
      }
      return res.dataUrl;
    }
  } catch {
    // ignore fetch error
  }
  return null;
}

export function extractClipboardFiles(
  dataTransfer: DataTransfer | null | undefined,
): File[] {
  const items = dataTransfer?.items;
  if (!items) return [];
  const files: File[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].kind === "file") {
      const f = items[i].getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

export interface ProcessedAttachmentsResult {
  loaded: PromptAttachment[];
  oversizedNames: string[];
  failedNames: string[];
}

export interface ProcessFilesToAttachmentsOptions {
  /** Skip backend upload and embed base64 data inline (used where no session exists). */
  inlineOnly?: boolean;
}

export async function processFilesToAttachments(
  files: FileList | File[],
  sessionId: string | null | undefined,
  options: ProcessFilesToAttachmentsOptions = {},
): Promise<ProcessedAttachmentsResult> {
  const list = Array.from(files);
  if (list.length === 0) {
    return { loaded: [], oversizedNames: [], failedNames: [] };
  }
  const oversizedNames = list
    .filter((f) => f.size > MAX_ATTACHMENT_BYTES)
    .map((f) => f.name || "file");
  const valid = list.filter((f) => f.size <= MAX_ATTACHMENT_BYTES);
  if (valid.length === 0) {
    return { loaded: [], oversizedNames, failedNames: [] };
  }

  const failedNames: string[] = [];
  const results = await Promise.all(
    valid.map(async (file): Promise<PromptAttachment | null> => {
      const isImg = file.type.startsWith("image/");
      if (!options.inlineOnly && sessionId) {
        try {
          const uploaded = await uploadAttachmentFile(file, sessionId);
          if (uploaded && (uploaded.id || uploaded.data)) {
            return uploaded;
          }
        } catch {
          // Fall back to inline base64 (e.g. mocked/legacy backends)
        }
      }
      try {
        return {
          kind: (isImg ? "image" : "file") as "image" | "file",
          data: await fileToBase64(file),
          mimeType: file.type || "application/octet-stream",
          name: file.name || (isImg ? "pasted-image.png" : "attachment"),
          size: file.size,
        };
      } catch {
        failedNames.push(file.name || "file");
        return null;
      }
    }),
  );

  const loaded = results.filter(
    (att): att is PromptAttachment => att !== null,
  );
  return { loaded, oversizedNames, failedNames };
}
