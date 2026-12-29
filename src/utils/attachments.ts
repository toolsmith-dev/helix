import {
  getAttachmentData,
  getAttachmentRemoteUrl,
  uploadAttachmentFile,
} from "../api";
import type { PromptAttachment } from "../types";
import { attachmentDataUrlCache } from "./attachmentDataUrlCache";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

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

export async function processFilesToAttachments(
  files: FileList | File[],
  sessionId: string,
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
      try {
        const uploaded = await uploadAttachmentFile(file, sessionId);
        if (uploaded && (uploaded.id || uploaded.data)) {
          return uploaded;
        }
      } catch {
        // Fall back to inline base64 (e.g. mocked/legacy backends)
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
