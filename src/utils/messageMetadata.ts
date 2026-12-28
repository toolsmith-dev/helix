/**
 * Returns true only when message metadata explicitly opts a user message into
 * markdown rendering (`{"renderMarkdown": true}`). Malformed or non-object
 * metadata fails closed to plain-text rendering.
 */
export function isMarkdownUserMessage(metadataJson?: string | null): boolean {
  if (!metadataJson || typeof metadataJson !== "string") return false;
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    return (parsed as Record<string, unknown>).renderMarkdown === true;
  } catch {
    return false;
  }
}
