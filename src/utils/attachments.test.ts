import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptAttachment } from "../types";

vi.mock("../api", () => ({
  getAttachmentData: vi.fn(),
  getAttachmentRemoteUrl: vi.fn(),
  uploadAttachmentFile: vi.fn(),
}));

import {
  AI_ATTACHMENT_TEXT_LIMIT_BYTES,
  AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES,
  MAX_ATTACHMENT_BYTES,
  isTextLikeAttachment,
  processFilesToAttachments,
  serializePromptAttachmentsForAi,
} from "./attachments";

function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

describe("isTextLikeAttachment", () => {
  it("classifies text MIME types, known text extensions, and images/binaries", () => {
    expect(
      isTextLikeAttachment({
        kind: "file",
        name: "notes.md",
        mimeType: "text/markdown",
      }),
    ).toBe(true);
    expect(
      isTextLikeAttachment({
        kind: "file",
        name: "config.yaml",
        mimeType: "application/x-yaml",
      }),
    ).toBe(true);
    expect(
      isTextLikeAttachment({
        kind: "file",
        name: "script.ts",
        mimeType: "application/octet-stream",
      }),
    ).toBe(true);
    expect(
      isTextLikeAttachment({
        kind: "file",
        name: "photo.png",
        mimeType: "image/png",
      }),
    ).toBe(false);
    expect(
      isTextLikeAttachment({
        kind: "file",
        name: "archive.bin",
        mimeType: "application/octet-stream",
      }),
    ).toBe(false);
  });
});

describe("serializePromptAttachmentsForAi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("decodes text-like attachments and preserves name and MIME type", () => {
    const result = serializePromptAttachmentsForAi([
      {
        kind: "file",
        name: "spec.md",
        mimeType: "text/markdown",
        data: btoa("# Spec\nBuild the release"),
      },
      {
        kind: "file",
        name: "data.json",
        mimeType: "application/json",
        data: `data:application/json;base64,${btoa('{"ok":true}')}`,
      },
    ]);
    expect(result).toEqual([
      {
        name: "spec.md",
        mimeType: "text/markdown",
        text: "# Spec\nBuild the release",
      },
      {
        name: "data.json",
        mimeType: "application/json",
        text: '{"ok":true}',
      },
    ]);
  });

  it("serializes images and unrecognized binaries as metadata only", () => {
    const result = serializePromptAttachmentsForAi([
      {
        kind: "image",
        name: "diagram.png",
        mimeType: "image/png",
        data: btoa("PNGDATA"),
      },
      {
        kind: "file",
        name: "archive.bin",
        mimeType: "application/octet-stream",
        data: btoa("binarypayload"),
      },
      {
        kind: "image",
        mimeType: "image/png",
      },
      {
        kind: "file",
        name: "",
        mimeType: "",
        data: btoa("whatever"),
      },
    ]);
    expect(result).toEqual([
      { name: "diagram.png", mimeType: "image/png" },
      { name: "archive.bin", mimeType: "application/octet-stream" },
      { name: "pasted-image.png", mimeType: "image/png" },
      { name: "attachment", mimeType: "application/octet-stream" },
    ]);
    for (const item of result) {
      expect(item).not.toHaveProperty("text");
    }
  });

  it("omits text when a text-like attachment has no inline data or invalid base64", () => {
    const result = serializePromptAttachmentsForAi([
      {
        id: "att-remote",
        kind: "file",
        name: "remote.md",
        mimeType: "text/markdown",
      },
      {
        kind: "file",
        name: "broken.txt",
        mimeType: "text/plain",
        data: "%%%not-base64%%%",
      },
      {
        kind: "file",
        name: "empty.txt",
        mimeType: "text/plain",
        data: "",
      },
    ]);
    expect(result).toEqual([
      { name: "remote.md", mimeType: "text/markdown" },
      { name: "broken.txt", mimeType: "text/plain" },
      { name: "empty.txt", mimeType: "text/plain" },
    ]);
  });

  it("truncates each file at AI_ATTACHMENT_TEXT_LIMIT_BYTES", () => {
    const content = "x".repeat(AI_ATTACHMENT_TEXT_LIMIT_BYTES + 5000);
    const attachment: PromptAttachment = {
      kind: "file",
      name: "big.txt",
      mimeType: "text/plain",
      data: btoa(content),
    };
    const [result] = serializePromptAttachmentsForAi([attachment]);
    expect(result.text).toBe("x".repeat(AI_ATTACHMENT_TEXT_LIMIT_BYTES));
    expect(result.text?.length).toBe(AI_ATTACHMENT_TEXT_LIMIT_BYTES);
  });

  it("truncates multi-byte UTF-8 at a code point boundary without exceeding AI_ATTACHMENT_TEXT_LIMIT_BYTES", () => {
    const content = `a${"é".repeat(20_000)}`;
    const [result] = serializePromptAttachmentsForAi([
      {
        kind: "file",
        name: "unicode.txt",
        mimeType: "text/plain",
        data: base64Bytes(new TextEncoder().encode(content)),
      },
    ]);
    const expectedChars = (AI_ATTACHMENT_TEXT_LIMIT_BYTES - 1) >> 1;
    expect(result.text).toBe(`a${"é".repeat(expectedChars)}`);
    expect(new TextEncoder().encode(result.text ?? "").byteLength).toBe(
      AI_ATTACHMENT_TEXT_LIMIT_BYTES - 1,
    );
    expect(result.text).not.toContain("\uFFFD");
  });

  it("clamps decoded invalid UTF-8 replacement characters to the text byte budget", () => {
    const invalid = new Uint8Array(AI_ATTACHMENT_TEXT_LIMIT_BYTES + 4096).fill(
      0xff,
    );
    const [result] = serializePromptAttachmentsForAi([
      {
        kind: "file",
        name: "noisy.txt",
        mimeType: "text/plain",
        data: base64Bytes(invalid),
      },
    ]);
    expect(result.text?.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(result.text ?? "").byteLength).toBeLessThanOrEqual(
      AI_ATTACHMENT_TEXT_LIMIT_BYTES,
    );
  });

  it("accounts for actual UTF-8 byte lengths when capping total attachment text", () => {
    const content = `a${"é".repeat(20_000)}`;
    const attachments: PromptAttachment[] = Array.from(
      { length: 5 },
      (_, index) => ({
        kind: "file",
        name: `unicode-${index}.txt`,
        mimeType: "text/plain",
        data: base64Bytes(new TextEncoder().encode(content)),
      }),
    );
    const result = serializePromptAttachmentsForAi(attachments);
    const bytesPerItem = result.map((item) =>
      item.text ? new TextEncoder().encode(item.text).byteLength : 0,
    );
    for (const bytes of bytesPerItem) {
      expect(bytes).toBeLessThanOrEqual(AI_ATTACHMENT_TEXT_LIMIT_BYTES);
    }
    // 3 full prefix chunks (32767 bytes each), then only 3 bytes fit "aé" in the
    // remaining budget; the fifth attachment stays metadata-only.
    expect(bytesPerItem).toEqual([32767, 32767, 32767, 3, 0]);
    expect(bytesPerItem.reduce((sum, bytes) => sum + bytes, 0)).toBe(
      AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES,
    );
    expect(result[4]).not.toHaveProperty("text");
    expect(result.every((item) => !item.text?.includes("\uFFFD"))).toBe(true);
  });

  it("caps shared text at AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES and stops after the budget is spent", () => {
    const chunkSize = 20 * 1024;
    const chunk = "a".repeat(chunkSize);
    const attachments: PromptAttachment[] = Array.from(
      { length: 6 },
      (_, index) => ({
        kind: "file",
        name: `chunk-${index}.txt`,
        mimeType: "text/plain",
        data: btoa(chunk),
      }),
    );

    const result = serializePromptAttachmentsForAi(attachments);
    expect(result).toHaveLength(6);
    for (let index = 0; index < 4; index += 1) {
      expect(result[index].text).toHaveLength(chunkSize);
    }
    expect(result[4].text).toHaveLength(
      AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES - 4 * chunkSize,
    );
    expect(result[5]).toEqual({
      name: "chunk-5.txt",
      mimeType: "text/plain",
    });
    expect(result[5]).not.toHaveProperty("text");
    const totalTextBytes = result.reduce(
      (sum, item) => sum + (item.text?.length ?? 0),
      0,
    );
    expect(totalTextBytes).toBe(AI_ATTACHMENT_TOTAL_TEXT_LIMIT_BYTES);
  });
});

describe("processFilesToAttachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports oversized files by name while still loading valid files inline", async () => {
    const oversized = new File(["x"], "huge.bin", {
      type: "application/octet-stream",
    });
    Object.defineProperty(oversized, "size", {
      value: MAX_ATTACHMENT_BYTES + 1,
    });
    const small = new File(["details"], "small.txt", { type: "text/plain" });

    const result = await processFilesToAttachments(
      [oversized, small],
      undefined,
      { inlineOnly: true },
    );

    expect(result.oversizedNames).toEqual(["huge.bin"]);
    expect(result.failedNames).toEqual([]);
    expect(result.loaded).toHaveLength(1);
    expect(result.loaded[0]).toMatchObject({
      kind: "file",
      name: "small.txt",
      mimeType: "text/plain",
      data: btoa("details"),
    });
  });
});
