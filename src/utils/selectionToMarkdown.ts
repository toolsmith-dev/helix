export interface CapturedSelectionMarkdown {
  /** Converted GitHub-Flavored Markdown (falling back to plain text when unformatted). */
  markdown: string;
  /** True when the selection comes from a Markdown container or contains rich HTML formatting. */
  isRichOrMarkdown: boolean;
}

const RICH_ELEMENT_SELECTOR = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "strike",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "hr",
  "a[href]",
  "img",
  "[data-math-source]",
  "[data-mermaid-source]",
  "[data-markdown-inline-code='true']",
].join(",");

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TFOOT",
  "THEAD",
  "TR",
  "UL",
]);

const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

const INLINE_FORMAT_TAGS = new Set([
  "STRONG",
  "B",
  "EM",
  "I",
  "DEL",
  "S",
  "STRIKE",
  "CODE",
  "A",
]);

const IGNORED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE"]);

interface SerializeContext {
  inTableCell: boolean;
  listDepth: number;
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE;
}

function isTextNode(node: Node): node is Text {
  return node.nodeType === Node.TEXT_NODE;
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  if (isElementNode(node)) return node;
  return node.parentElement;
}

function isIgnoredElement(el: Element): boolean {
  if (el.getAttribute("data-copy-ignore") === "true") return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (IGNORED_TAGS.has(el.tagName)) return true;
  if (
    el.tagName === "BUTTON" &&
    el.getAttribute("data-markdown-inline-code") !== "true" &&
    !el.querySelector("img")
  ) {
    return true;
  }
  return false;
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractVisibleText(node: Node): string {
  if (isTextNode(node)) {
    return node.nodeValue ?? "";
  }
  if (!isElementNode(node)) {
    return "";
  }
  if (
    node.getAttribute("data-copy-ignore") === "true" ||
    node.getAttribute("aria-hidden") === "true" ||
    IGNORED_TAGS.has(node.tagName)
  ) {
    return "";
  }
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    out += extractVisibleText(child);
  }
  return out;
}

function formatInlineCode(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\n+/g, " ");
  if (!normalized) return "";
  let maxRun = 0;
  for (const match of normalized.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPadding =
    normalized.startsWith("`") ||
    normalized.endsWith("`") ||
    (normalized.startsWith(" ") &&
      normalized.endsWith(" ") &&
      normalized.trim().length > 0);
  return needsPadding ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function formatCodeFence(raw: string, language: string): string {
  const code = raw.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  let maxRun = 0;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  const lang = language.trim();
  if (!code) {
    return `${fence}${lang}\n${fence}`;
  }
  return `${fence}${lang}\n${code}\n${fence}`;
}

function extractCodeLanguage(el: Element): string {
  const explicit =
    el.getAttribute("data-language") ?? el.getAttribute("data-lang");
  if (explicit?.trim()) return explicit.trim();
  const className = el.getAttribute("class") ?? "";
  const match = className.match(/\blanguage-([^\s]+)/i);
  return match ? match[1] : "";
}

function wrapInlineMarker(content: string, marker: string): string {
  if (!content.trim()) return content;
  const leading = content.match(/^\s*/)?.[0] ?? "";
  const trailing = content.match(/\s*$/)?.[0] ?? "";
  const core = content.slice(leading.length, content.length - trailing.length);
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function normalizeInlineText(text: string): string {
  return text.replace(/[\r\n\t ]+/g, " ");
}

function trimLines(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // Preserve intentional Markdown two-space hard break at line end
      const hasHardBreak = /  $/.test(line);
      const trimmed = line.trim();
      return hasHardBreak && trimmed ? `${trimmed}  ` : trimmed;
    })
    .join("\n")
    .trim();
}

function serializeLink(el: Element, ctx: SerializeContext): string {
  const rawLabel = serializeInlineChildren(el, ctx);
  const href = el.getAttribute("href")?.trim() ?? "";

  if (!href || href === "#") {
    return rawLabel;
  }

  if (/^helix-file:\/\//i.test(href)) {
    const withoutScheme = href.slice("helix-file://".length);
    const hashIdx = withoutScheme.indexOf("#");
    const rawTarget = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
    const decoded = decodeSafely(rawTarget).trim();
    if (/^https?:\/\//i.test(decoded)) {
      const label = rawLabel.trim() || decoded;
      return `[${label}](${formatLinkDestination(decoded)})`;
    }
    return rawLabel;
  }

  if (!rawLabel.trim()) {
    return `<${href}>`;
  }

  const leading = rawLabel.match(/^\s*/)?.[0] ?? "";
  const trailing = rawLabel.match(/\s*$/)?.[0] ?? "";
  const core = rawLabel.slice(leading.length, rawLabel.length - trailing.length);
  return `${leading}[${core}](${formatLinkDestination(href)})${trailing}`;
}

function formatLinkDestination(href: string): string {
  if (/[\s()]/.test(href)) {
    return `<${href}>`;
  }
  return href;
}

function serializeImage(el: Element): string {
  const alt = (el.getAttribute("alt") ?? "").replace(/\]/g, "\\]");
  const src =
    el.getAttribute("data-markdown-src")?.trim() ??
    el.getAttribute("src")?.trim() ??
    "";
  if (!src) return alt;
  return `![${alt}](${formatLinkDestination(src)})`;
}

function serializePre(el: Element): string {
  const codeEl = el.querySelector("code");
  const lang =
    (codeEl ? extractCodeLanguage(codeEl) : "") || extractCodeLanguage(el);
  const rawText = extractVisibleText(codeEl ?? el);
  return formatCodeFence(rawText, lang);
}

function isCheckboxInput(node: Node): node is HTMLInputElement {
  return (
    isElementNode(node) &&
    node.tagName === "INPUT" &&
    (node.getAttribute("type") ?? "").toLowerCase() === "checkbox"
  );
}

function findTaskCheckbox(li: Element): HTMLInputElement | null {
  for (const child of Array.from(li.childNodes)) {
    if (isCheckboxInput(child)) return child;
    if (isTextNode(child) && !(child.nodeValue ?? "").trim()) continue;
    if (isElementNode(child) && child.tagName === "P") {
      for (const pChild of Array.from(child.childNodes)) {
        if (isCheckboxInput(pChild)) return pChild;
        if (isTextNode(pChild) && !(pChild.nodeValue ?? "").trim()) continue;
        break;
      }
    }
    break;
  }
  return null;
}

function isCheckboxChecked(checkbox: HTMLInputElement): boolean {
  const dataChecked = checkbox.getAttribute("data-checked");
  if (dataChecked === "true") return true;
  if (dataChecked === "false") return false;
  return checkbox.checked || checkbox.hasAttribute("checked");
}

function serializeListItem(
  li: Element,
  prefix: string,
  indent: string,
  ctx: SerializeContext,
): string {
  const checkbox = findTaskCheckbox(li);
  const effectivePrefix = checkbox
    ? `- [${isCheckboxChecked(checkbox) ? "x" : " "}] `
    : prefix;

  const segments: Array<{ kind: "inline" | "block" | "list"; content: string }> =
    [];
  let inlineBuffer = "";

  const flushInline = () => {
    const cleaned = trimLines(inlineBuffer);
    if (cleaned) {
      segments.push({ kind: "inline", content: cleaned });
    }
    inlineBuffer = "";
  };

  for (const child of Array.from(li.childNodes)) {
    if (child === checkbox) continue;
    if (isElementNode(child)) {
      if (isIgnoredElement(child)) continue;
      if (child.tagName === "UL" || child.tagName === "OL") {
        flushInline();
        const nested = serializeList(child, {
          ...ctx,
          listDepth: ctx.listDepth + 1,
        });
        if (nested) {
          segments.push({ kind: "list", content: nested });
        }
        continue;
      }
      if (BLOCK_TAGS.has(child.tagName)) {
        flushInline();
        const blockText = serializeBlockElement(child, ctx, checkbox);
        if (blockText) {
          segments.push({ kind: "block", content: blockText });
        }
        continue;
      }
    }
    inlineBuffer += serializeInlineNode(child, ctx);
  }
  flushInline();

  if (segments.length === 0) {
    return effectivePrefix.trimEnd();
  }

  let out = "";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lines = seg.content.split("\n");
    if (i === 0) {
      out +=
        effectivePrefix +
        lines
          .map((line, idx) => (idx === 0 ? line : line ? `${indent}${line}` : ""))
          .join("\n");
    } else {
      const separator = seg.kind === "list" ? "\n" : "\n\n";
      out +=
        separator +
        lines.map((line) => (line ? `${indent}${line}` : "")).join("\n");
    }
  }
  return out;
}

function serializeList(listEl: Element, ctx: SerializeContext): string {
  const isOrdered = listEl.tagName === "OL";
  const parsedStart = Number.parseInt(listEl.getAttribute("start") ?? "1", 10);
  let counter = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 1;

  const items: string[] = [];
  for (const child of Array.from(listEl.children)) {
    if (isIgnoredElement(child)) continue;
    if (child.tagName === "LI") {
      const prefix = isOrdered ? `${counter}. ` : "- ";
      const indent = isOrdered ? " ".repeat(prefix.length) : "  ";
      items.push(serializeListItem(child, prefix, indent, ctx));
      counter += 1;
    } else if (child.tagName === "UL" || child.tagName === "OL") {
      const nested = serializeList(child, {
        ...ctx,
        listDepth: ctx.listDepth + 1,
      });
      if (nested) {
        items.push(
          nested
            .split("\n")
            .map((line) => (line ? `  ${line}` : ""))
            .join("\n"),
        );
      }
    }
  }
  return items.join("\n");
}

function serializeBlockquote(el: Element, ctx: SerializeContext): string {
  const inner = serializeChildrenAsBlocks(el, ctx);
  if (!inner) return "";
  return inner
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function getColumnAlignment(cell: Element | undefined): string {
  if (!cell) return "---";
  const alignAttr = (cell.getAttribute("align") ?? "").toLowerCase();
  const styleAlign =
    cell instanceof HTMLElement ? cell.style.textAlign.toLowerCase() : "";
  const align = alignAttr || styleAlign;
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  if (align === "left") return ":---";
  return "---";
}

function serializeTableCell(cell: Element, ctx: SerializeContext): string {
  const raw = serializeInlineChildren(cell, { ...ctx, inTableCell: true });
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\n+/g, "<br>")
    .replace(/(?<!\\)\|/g, "\\|")
    .trim();
}

function serializeTable(table: Element, ctx: SerializeContext): string {
  const headRows: Element[] = [];
  const bodyRows: Element[] = [];

  for (const child of Array.from(table.children)) {
    if (isIgnoredElement(child)) continue;
    if (child.tagName === "THEAD") {
      for (const tr of Array.from(child.children)) {
        if (tr.tagName === "TR") headRows.push(tr);
      }
    } else if (child.tagName === "TBODY" || child.tagName === "TFOOT") {
      for (const tr of Array.from(child.children)) {
        if (tr.tagName === "TR") bodyRows.push(tr);
      }
    } else if (child.tagName === "TR") {
      bodyRows.push(child);
    }
  }

  let headerRow: Element | undefined = headRows[0];
  let remainingRows: Element[] = [...headRows.slice(1), ...bodyRows];

  if (!headerRow && remainingRows.length > 0) {
    headerRow = remainingRows[0];
    remainingRows = remainingRows.slice(1);
  }

  if (!headerRow) return "";

  const headerCells = Array.from(headerRow.children).filter(
    (c) => (c.tagName === "TH" || c.tagName === "TD") && !isIgnoredElement(c),
  );
  const bodyCellRows = remainingRows.map((tr) =>
    Array.from(tr.children).filter(
      (c) => (c.tagName === "TH" || c.tagName === "TD") && !isIgnoredElement(c),
    ),
  );

  const colCount = Math.max(
    headerCells.length,
    ...bodyCellRows.map((r) => r.length),
    0,
  );
  if (colCount === 0) return "";

  const formatRow = (cells: string[]) => {
    const padded = Array.from({ length: colCount }, (_, i) => cells[i] ?? "");
    return `| ${padded.join(" | ")} |`;
  };

  const headerValues = headerCells.map((cell) => serializeTableCell(cell, ctx));
  const alignments = Array.from({ length: colCount }, (_, i) =>
    getColumnAlignment(headerCells[i]),
  );

  const lines = [formatRow(headerValues), `| ${alignments.join(" | ")} |`];
  for (const row of bodyCellRows) {
    lines.push(formatRow(row.map((cell) => serializeTableCell(cell, ctx))));
  }
  return lines.join("\n");
}

function serializeInlineNode(node: Node, ctx: SerializeContext): string {
  if (isTextNode(node)) {
    return normalizeInlineText(node.nodeValue ?? "");
  }
  if (!isElementNode(node)) {
    return "";
  }

  const mermaidSource = node.getAttribute("data-mermaid-source");
  if (mermaidSource !== null) {
    return formatCodeFence(mermaidSource, "mermaid");
  }

  const mathSource = node.getAttribute("data-math-source");
  if (mathSource !== null) {
    if (node.getAttribute("data-math-display") === "block") {
      return `$$\n${mathSource}\n$$`;
    }
    return `$${mathSource}$`;
  }

  if (node.getAttribute("data-markdown-inline-code") === "true") {
    return formatInlineCode(extractVisibleText(node));
  }

  if (isIgnoredElement(node)) {
    return "";
  }

  switch (node.tagName) {
    case "BR":
      return ctx.inTableCell ? "<br>" : "  \n";
    case "STRONG":
    case "B":
      return wrapInlineMarker(serializeInlineChildren(node, ctx), "**");
    case "EM":
    case "I":
      return wrapInlineMarker(serializeInlineChildren(node, ctx), "*");
    case "DEL":
    case "S":
    case "STRIKE":
      return wrapInlineMarker(serializeInlineChildren(node, ctx), "~~");
    case "CODE":
      return formatInlineCode(extractVisibleText(node));
    case "A":
      return serializeLink(node, ctx);
    case "IMG":
      return serializeImage(node);
    case "INPUT":
      return "";
    default:
      return serializeInlineChildren(node, ctx);
  }
}

function serializeInlineChildren(
  parent: Node,
  ctx: SerializeContext,
  skipNode?: Node | null,
): string {
  let out = "";
  for (const child of Array.from(parent.childNodes)) {
    if (skipNode && child === skipNode) continue;
    out += serializeInlineNode(child, ctx);
  }
  return out;
}

function serializeBlockElement(
  el: Element,
  ctx: SerializeContext,
  skipNode?: Node | null,
): string {
  const mermaidSource = el.getAttribute("data-mermaid-source");
  if (mermaidSource !== null) {
    return formatCodeFence(mermaidSource, "mermaid");
  }

  const mathSource = el.getAttribute("data-math-source");
  if (mathSource !== null) {
    if (el.getAttribute("data-math-display") === "block") {
      return `$$\n${mathSource}\n$$`;
    }
    return `$${mathSource}$`;
  }

  if (isIgnoredElement(el)) {
    return "";
  }

  const tag = el.tagName;

  if (HEADING_TAGS.has(tag)) {
    const level = Number(tag.slice(1));
    const text = serializeInlineChildren(el, ctx, skipNode)
      .replace(/\s*\n\s*/g, " ")
      .trim();
    return text ? `${"#".repeat(level)} ${text}` : "";
  }

  if (tag === "P") {
    return trimLines(serializeInlineChildren(el, ctx, skipNode));
  }

  if (tag === "HR") {
    return "---";
  }

  if (tag === "PRE") {
    return serializePre(el);
  }

  if (tag === "UL" || tag === "OL") {
    return serializeList(el, ctx);
  }

  if (tag === "BLOCKQUOTE") {
    return serializeBlockquote(el, ctx);
  }

  if (tag === "TABLE") {
    return serializeTable(el, ctx);
  }

  if (tag === "LI") {
    return serializeListItem(el, "- ", "  ", ctx);
  }

  return serializeChildrenAsBlocks(el, ctx);
}

function serializeChildrenAsBlocks(
  container: Node,
  ctx: SerializeContext,
): string {
  const blocks: string[] = [];
  let inlineBuffer = "";

  const flushInline = () => {
    const cleaned = trimLines(inlineBuffer);
    if (cleaned) {
      blocks.push(cleaned);
    }
    inlineBuffer = "";
  };

  for (const child of Array.from(container.childNodes)) {
    if (isElementNode(child)) {
      if (
        child.getAttribute("data-mermaid-source") !== null ||
        (child.getAttribute("data-math-source") !== null &&
          child.getAttribute("data-math-display") === "block")
      ) {
        flushInline();
        const block = serializeBlockElement(child, ctx);
        if (block) blocks.push(block);
        continue;
      }

      if (isIgnoredElement(child)) {
        continue;
      }

      if (BLOCK_TAGS.has(child.tagName)) {
        flushInline();
        const block = serializeBlockElement(child, ctx);
        if (block) blocks.push(block);
        continue;
      }
    }

    inlineBuffer += serializeInlineNode(child, ctx);
  }

  flushInline();
  return blocks.join("\n\n");
}

function isCustomRichElement(el: Element): boolean {
  return (
    el.getAttribute("data-mermaid-source") !== null ||
    el.getAttribute("data-math-source") !== null ||
    el.getAttribute("data-markdown-inline-code") === "true"
  );
}

function hasRichMarkdownNodes(container: DocumentFragment | Element): boolean {
  if (isElementNode(container)) {
    if (isCustomRichElement(container) || container.matches(RICH_ELEMENT_SELECTOR)) {
      return true;
    }
  }
  const matches = container.querySelectorAll(RICH_ELEMENT_SELECTOR);
  for (const el of Array.from(matches)) {
    if (!isIgnoredElement(el) && !el.closest('[data-copy-ignore="true"]')) {
      return true;
    }
  }
  return false;
}

function computeOrderedListStart(ol: Element, range: Range): number {
  const baseStart = Number.parseInt(ol.getAttribute("start") ?? "1", 10);
  const startOffset = Number.isFinite(baseStart) && baseStart > 0 ? baseStart : 1;
  const startLi = closestElement(range.startContainer)?.closest("li");
  if (!startLi || startLi.parentElement !== ol) {
    return startOffset;
  }
  const items = Array.from(ol.children).filter((c) => c.tagName === "LI");
  const idx = items.indexOf(startLi);
  return idx >= 0 ? startOffset + idx : startOffset;
}

function cloneShellElement(el: Element, doc: Document): Element {
  const clone = doc.createElement(el.tagName.toLowerCase());
  const attrsToCopy = [
    "href",
    "class",
    "align",
    "start",
    "data-language",
    "data-lang",
    "data-mermaid-source",
    "data-math-source",
    "data-math-display",
    "data-markdown-inline-code",
  ];
  for (const attr of attrsToCopy) {
    const val = el.getAttribute(attr);
    if (val !== null) {
      clone.setAttribute(attr, val);
    }
  }
  if (el instanceof HTMLElement && el.style.textAlign) {
    (clone as HTMLElement).style.textAlign = el.style.textAlign;
  }
  return clone;
}

function wrapFragmentWithAncestorContext(
  fragment: DocumentFragment,
  range: Range,
  selectedText: string,
): DocumentFragment {
  const doc = fragment.ownerDocument ?? document;
  const commonEl = closestElement(range.commonAncestorContainer);
  if (!commonEl) return fragment;

  // Collect ancestors from commonEl up to (but not including) data-markdown-root / body
  const ancestors: Element[] = [];
  let current: Element | null = commonEl;
  while (
    current &&
    current.tagName !== "BODY" &&
    current.tagName !== "HTML" &&
    current.getAttribute("data-markdown-root") !== "true"
  ) {
    ancestors.push(current);
    current = current.parentElement;
  }

  // Handle selection entirely inside a math expression
  const mathAncestor = ancestors.find(
    (el) => el.getAttribute("data-math-source") !== null,
  );
  if (mathAncestor) {
    const wrapped = doc.createDocumentFragment();
    wrapped.appendChild(cloneShellElement(mathAncestor, doc));
    return wrapped;
  }

  // Handle selection inside a rendered Mermaid SVG diagram (not source <pre>)
  const mermaidAncestor = ancestors.find(
    (el) => el.getAttribute("data-mermaid-source") !== null,
  );
  const insidePre = ancestors.some((el) => el.tagName === "PRE");
  if (mermaidAncestor && !insidePre) {
    const wrapped = doc.createDocumentFragment();
    wrapped.appendChild(cloneShellElement(mermaidAncestor, doc));
    return wrapped;
  }

  // Determine which ancestors need to wrap the cloned fragment
  let wrappedContent: Node = fragment;
  const wrapWith = (shell: Element) => {
    shell.appendChild(wrappedContent);
    wrappedContent = shell;
  };

  // Track if fragment already contains a <table> / <pre> / <ul> / <ol>
  const hasDirectListItems = Array.from(fragment.childNodes).some(
    (n) => isElementNode(n) && n.tagName === "LI",
  );
  const hasTableRowsOrSections = Array.from(fragment.childNodes).some(
    (n) =>
      isElementNode(n) &&
      (n.tagName === "TR" ||
        n.tagName === "THEAD" ||
        n.tagName === "TBODY" ||
        n.tagName === "TFOOT" ||
        n.tagName === "TD" ||
        n.tagName === "TH"),
  );
  const insideTableCell =
    commonEl.tagName === "TD" ||
    commonEl.tagName === "TH" ||
    Boolean(commonEl.closest("td, th"));

  for (const ancestor of ancestors) {
    const tag = ancestor.tagName;

    if (ancestor.getAttribute("data-markdown-inline-code") === "true") {
      wrapWith(cloneShellElement(ancestor, doc));
      continue;
    }

    if (INLINE_FORMAT_TAGS.has(tag)) {
      if (tag === "A") {
        const href = ancestor.getAttribute("href")?.trim();
        if (!href || href === "#") continue;
      }
      wrapWith(cloneShellElement(ancestor, doc));
      continue;
    }

    if (tag === "PRE") {
      wrapWith(cloneShellElement(ancestor, doc));
      continue;
    }

    if (HEADING_TAGS.has(tag)) {
      wrapWith(cloneShellElement(ancestor, doc));
      continue;
    }

    if (tag === "BLOCKQUOTE") {
      wrapWith(cloneShellElement(ancestor, doc));
      continue;
    }

    if (tag === "LI") {
      // Only wrap a single list item when the selection spans the full item text
      const itemText = extractVisibleText(ancestor).trim();
      if (itemText && selectedText.trim() === itemText) {
        const liShell = cloneShellElement(ancestor, doc);
        const checkbox = findTaskCheckbox(ancestor);
        const alreadyHasCheckbox =
          wrappedContent instanceof DocumentFragment || isElementNode(wrappedContent)
            ? Boolean(wrappedContent.querySelector('input[type="checkbox"]'))
            : false;
        if (checkbox && !alreadyHasCheckbox) {
          const cbClone = doc.createElement("input");
          cbClone.type = "checkbox";
          if (isCheckboxChecked(checkbox)) {
            cbClone.setAttribute("checked", "");
            cbClone.setAttribute("data-checked", "true");
          } else {
            cbClone.setAttribute("data-checked", "false");
          }
          liShell.appendChild(cbClone);
        }
        wrapWith(liShell);
      }
      continue;
    }

    if (tag === "UL" || tag === "OL") {
      const needsListWrapper =
        (isElementNode(wrappedContent) && wrappedContent.tagName === "LI") ||
        (wrappedContent === fragment && hasDirectListItems);
      if (needsListWrapper) {
        const listShell = cloneShellElement(ancestor, doc);
        if (tag === "OL") {
          listShell.setAttribute(
            "start",
            String(computeOrderedListStart(ancestor, range)),
          );
        }
        wrapWith(listShell);
      }
      continue;
    }

    if (
      !insideTableCell &&
      (tag === "TR" ||
        tag === "THEAD" ||
        tag === "TBODY" ||
        tag === "TFOOT" ||
        tag === "TABLE")
    ) {
      const needsTableWrapper =
        (wrappedContent === fragment && hasTableRowsOrSections) ||
        (isElementNode(wrappedContent) &&
          (wrappedContent.tagName === "TR" ||
            wrappedContent.tagName === "THEAD" ||
            wrappedContent.tagName === "TBODY" ||
            wrappedContent.tagName === "TFOOT" ||
            wrappedContent.tagName === "TD" ||
            wrappedContent.tagName === "TH"));
      if (needsTableWrapper) {
        wrapWith(cloneShellElement(ancestor, doc));
      }
    }
  }

  if (wrappedContent === fragment) {
    return fragment;
  }
  const out = doc.createDocumentFragment();
  out.appendChild(wrappedContent);
  return out;
}

function isNodeInMarkdownRoot(node: Node | null): boolean {
  const el = closestElement(node);
  return Boolean(el?.closest('[data-markdown-root="true"]'));
}

/**
 * Converts a cloned DOM fragment (or element) into clean GitHub-Flavored Markdown.
 */
export function fragmentToMarkdown(
  root: DocumentFragment | Element,
  fallbackText = "",
): string {
  const ctx: SerializeContext = { inTableCell: false, listDepth: 0 };
  const raw = isElementNode(root)
    ? BLOCK_TAGS.has(root.tagName) || isCustomRichElement(root)
      ? serializeBlockElement(root, ctx)
      : trimLines(serializeInlineNode(root, ctx))
    : serializeChildrenAsBlocks(root, ctx);

  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return normalized || fallbackText;
}

/**
 * Captures the current DOM Selection and converts it to GitHub-Flavored Markdown.
 * Returns `null` when there is no non-empty text selection.
 */
export function selectionToMarkdown(
  selection: Selection | null,
  target?: Element | null,
): CapturedSelectionMarkdown | null {
  const selectedText = selection?.toString() ?? "";
  if (selectedText.trim().length === 0) {
    return null;
  }

  const targetInMarkdownRoot = Boolean(
    target?.closest?.('[data-markdown-root="true"]'),
  );

  if (
    !selection ||
    typeof selection.rangeCount !== "number" ||
    selection.rangeCount === 0 ||
    typeof selection.getRangeAt !== "function"
  ) {
    return {
      markdown: selectedText,
      isRichOrMarkdown: targetInMarkdownRoot,
    };
  }

  try {
    const range = selection.getRangeAt(0);
    const cloned = range.cloneContents();
    const wrapped = wrapFragmentWithAncestorContext(cloned, range, selectedText);

    const inMarkdownRoot =
      targetInMarkdownRoot ||
      isNodeInMarkdownRoot(range.commonAncestorContainer) ||
      isNodeInMarkdownRoot(range.startContainer) ||
      isNodeInMarkdownRoot(range.endContainer) ||
      Boolean(wrapped.querySelector('[data-markdown-root="true"]'));

    const hasRich = hasRichMarkdownNodes(wrapped);
    const markdown = fragmentToMarkdown(wrapped, selectedText);

    return {
      markdown,
      isRichOrMarkdown: inMarkdownRoot || hasRich,
    };
  } catch {
    return {
      markdown: selectedText,
      isRichOrMarkdown: targetInMarkdownRoot,
    };
  }
}
