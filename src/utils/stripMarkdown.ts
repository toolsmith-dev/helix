/**
 * Strip common Markdown syntax into clean, single-line-friendly plain text
 * suitable for compact previews (e.g., Active Workstreams 2-line cards).
 */
export function stripMarkdown(input: string): string {
  if (!input) return "";

  let text = input.replace(/\r\n?/g, "\n");

  // Unwrap fenced code blocks (```lang ... ``` or ~~~lang ... ~~~), keeping inner text
  text = text.replace(/^[ \t]*(?:```|~~~)[^\n]*\n?([\s\S]*?)^[ \t]*(?:```|~~~)[ \t]*$/gm, "$1");
  // Strip any leftover unclosed code fence opening/closing markers
  text = text.replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, "");

  // Remove horizontal rules (---, ***, ___)
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, " ");

  // Remove markdown table separator rows (e.g., | --- | :---: |)
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, " ");

  // Strip blockquotes (> , >> )
  text = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");

  // Strip ATX headings (# through ######) and optional trailing hashes
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/[ \t]+#+[ \t]*$/gm, "");

  // Strip task list checkboxes (- [x], * [ ])
  text = text.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "");

  // Strip unordered list markers (- , * , + ) and ordered list markers (1. , 1) )
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, "");
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gm, "");

  // Replace images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");

  // Replace inline links [label](url "optional title") -> label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Replace reference links [label][ref] -> label
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");

  // Remove reference link definitions [ref]: url
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]+\S+.*$/gm, "");

  // Unwrap inline code (`code` or ``code``)
  text = text.replace(/`+([^`\n]+?)`+/g, "$1");

  // Unwrap bold+italic, bold, italic, strikethrough
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1");
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
  text = text.replace(/\*([^*\n]+?)\*/g, "$1");
  text = text.replace(/~~([^~\n]+?)~~/g, "$1");

  // Underscore emphasis only when bounded so snake_case_identifiers stay intact
  text = text.replace(/(^|[\s([{"'])___([^_\n]+?)___(?=[\s)\]}"'.,!?:;]|$)/g, "$1$2");
  text = text.replace(/(^|[\s([{"'])__([^_\n]+?)__(?=[\s)\]}"'.,!?:;]|$)/g, "$1$2");
  text = text.replace(/(^|[\s([{"'])_([^_\n]+?)_(?=[\s)\]}"'.,!?:;]|$)/g, "$1$2");

  // Strip simple HTML line breaks
  text = text.replace(/<br\s*\/?>/gi, " ");

  // Unescape common markdown backslash escapes (\*, \_, \`, \#, \[, \])
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1");

  // Collapse pipes from table rows into spaces
  text = text.replace(/^[ \t]*\|(.+?)\|[ \t]*$/gm, (_m, inner: string) =>
    inner.replace(/\|/g, " · "),
  );

  // Normalize whitespace and newlines into single spaces
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Strip Markdown formatting into clean plain text suitable for hover tooltips
 * (`title` / `data-tooltip`), aria-labels, and single-line summaries.
 */
export function stripMarkdownToPlainText(
  input: string | null | undefined,
): string {
  if (!input) return "";
  return stripMarkdown(input);
}
