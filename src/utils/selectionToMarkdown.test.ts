import { afterEach, describe, expect, it } from "vitest";
import { fragmentToMarkdown, selectionToMarkdown } from "./selectionToMarkdown";

function htmlToFragment(html: string): DocumentFragment {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.cloneNode(true) as DocumentFragment;
}

function selectRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
): Selection {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = window.getSelection();
  if (!sel) throw new Error("window.getSelection() unavailable");
  sel.removeAllRanges();
  sel.addRange(range);
  return sel;
}

describe("selectionToMarkdown", () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    document.body.innerHTML = "";
  });

  describe("fragmentToMarkdown", () => {
    it("serializes headings h1-h6, paragraphs, line breaks, and horizontal rules", () => {
      const frag = htmlToFragment(`
        <h1>Title</h1>
        <h2>Section</h2>
        <h3>Sub</h3>
        <h4>Level 4</h4>
        <h5>Level 5</h5>
        <h6>Level 6</h6>
        <p>First line<br />Second line</p>
        <hr />
        <p>After rule</p>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        [
          "# Title",
          "",
          "## Section",
          "",
          "### Sub",
          "",
          "#### Level 4",
          "",
          "##### Level 5",
          "",
          "###### Level 6",
          "",
          "First line  \nSecond line",
          "",
          "---",
          "",
          "After rule",
        ].join("\n"),
      );
    });

    it("serializes inline formatting, links, images, and code with embedded backticks", () => {
      const frag = htmlToFragment(`
        <p>
          <strong>Bold</strong>, <b>also bold</b>, <em>italic</em>, <i>also italic</i>,
          <del>removed</del>, <s>struck</s>, <code>const x = 1</code>,
          <code>use \`backticks\` here</code>,
          <a href="https://example.com/docs">Docs</a>,
          <a href="https://example.com/a(b)">Paren Link</a>,
          <img src="https://example.com/pic.png" alt="Diagram" />
        </p>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        "**Bold**, **also bold**, *italic*, *also italic*, ~~removed~~, ~~struck~~, `const x = 1`, ``use `backticks` here``, [Docs](https://example.com/docs), [Paren Link](<https://example.com/a(b)>), ![Diagram](https://example.com/pic.png)",
      );
    });

    it("moves whitespace outside inline formatting markers", () => {
      const frag = htmlToFragment(
        `<p>Hello<strong> bold </strong>and<em> italic </em>world</p>`,
      );
      expect(fragmentToMarkdown(frag)).toBe("Hello **bold** and *italic* world");
    });

    it("serializes fenced code blocks with language and ignores CodeBlock Copy button chrome", () => {
      const frag = htmlToFragment(`
        <div class="relative group my-2">
          <button type="button" aria-label="Copy code" data-copy-ignore="true">
            <svg><path d="M0 0"></path></svg>
            Copy
          </button>
          <pre><code class="language-typescript">const greet = (name: string) => {\n  return \`Hi \${name}\`;\n};\n</code></pre>
        </div>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        [
          "```typescript",
          "const greet = (name: string) => {",
          "  return `Hi ${name}`;",
          "};",
          "```",
        ].join("\n"),
      );
    });

    it("uses a longer fence when code contains triple backticks", () => {
      const frag = htmlToFragment(
        `<pre><code class="language-md">\`\`\`ts\nconst a = 1;\n\`\`\`</code></pre>`,
      );
      expect(fragmentToMarkdown(frag)).toBe(
        "````md\n```ts\nconst a = 1;\n```\n````",
      );
    });

    it("serializes unordered, ordered, nested, and task lists", () => {
      const frag = htmlToFragment(`
        <ul>
          <li>Parent one
            <ul>
              <li>Nested bullet</li>
            </ul>
          </li>
          <li>Parent two</li>
        </ul>
        <ol start="3">
          <li>Third item
            <ol>
              <li>Sub step</li>
            </ol>
          </li>
          <li>Fourth item</li>
        </ol>
        <ul class="contains-task-list">
          <li class="task-list-item"><input type="checkbox" data-checked="true" disabled />Done task</li>
          <li class="task-list-item"><input type="checkbox" data-checked="false" disabled />Open task</li>
        </ul>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        [
          "- Parent one",
          "  - Nested bullet",
          "- Parent two",
          "",
          "3. Third item",
          "   1. Sub step",
          "4. Fourth item",
          "",
          "- [x] Done task",
          "- [ ] Open task",
        ].join("\n"),
      );
    });

    it("serializes blockquotes including nested blockquotes", () => {
      const frag = htmlToFragment(`
        <blockquote>
          <p>Outer quote</p>
          <blockquote>
            <p>Inner <strong>nested</strong> quote</p>
          </blockquote>
        </blockquote>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        ["> Outer quote", ">", "> > Inner **nested** quote"].join("\n"),
      );
    });

    it("serializes GFM tables with alignment, inline formatting, and escaped pipes", () => {
      const frag = htmlToFragment(`
        <div>
          <table>
            <thead>
              <tr>
                <th align="left">Feature</th>
                <th align="center">Status</th>
                <th align="right">Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><code>Copy</code></td>
                <td><strong>Ready</strong></td>
                <td>Supports A | B</td>
              </tr>
              <tr>
                <td><a href="https://example.com">Link</a></td>
                <td>Done</td>
                <td>Line 1<br />Line 2</td>
              </tr>
            </tbody>
          </table>
        </div>
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        [
          "| Feature | Status | Notes |",
          "| :--- | :---: | ---: |",
          "| `Copy` | **Ready** | Supports A \\| B |",
          "| [Link](https://example.com) | Done | Line 1<br>Line 2 |",
        ].join("\n"),
      );
    });

    it("handles Helix file pills, helix-file auto-links, math, mermaid, and local images cleanly", () => {
      const frag = htmlToFragment(`
        <p>
          Check <button type="button" data-markdown-inline-code="true"><svg aria-hidden="true" data-copy-ignore="true"></svg><span>src/app.ts</span></button>
          and <a href="helix-file://src%2Findex.ts#L10">src/index.ts:10</a>
          with math <span data-math-source="E = mc^2" data-math-display="inline"><span aria-hidden="true">E=mc2</span></span>.
        </p>
        <div data-math-source="a^2 + b^2 = c^2" data-math-display="block">rendered</div>
        <div data-mermaid-source="graph LR\n  A --> B">
          <div data-copy-ignore="true">mermaid Source Expand Copy</div>
          <div><svg><text>A to B</text></svg></div>
        </div>
        <img src="data:image/png;base64,AAAA" data-markdown-src="docs/arch.png" alt="Architecture" />
      `);

      expect(fragmentToMarkdown(frag)).toBe(
        [
          "Check `src/app.ts` and src/index.ts:10 with math $E = mc^2$.",
          "",
          "$$",
          "a^2 + b^2 = c^2",
          "$$",
          "",
          "```mermaid",
          "graph LR",
          "  A --> B",
          "```",
          "",
          "![Architecture](docs/arch.png)",
        ].join("\n"),
      );
    });

    it("falls back to provided plain text when fragment only has ignored nodes", () => {
      const frag = htmlToFragment(
        `<button data-copy-ignore="true">Copy</button><span aria-hidden="true">icon</span>`,
      );
      expect(fragmentToMarkdown(frag, "fallback plain text")).toBe(
        "fallback plain text",
      );
    });
  });

  describe("selectionToMarkdown (DOM Selection)", () => {
    it("preserves ancestor context when selecting wholly within a heading, bold, code block, or link", () => {
      const root = document.createElement("div");
      root.setAttribute("data-markdown-root", "true");
      root.innerHTML = `
        <h2>Release Notes</h2>
        <p>Read the <strong>important</strong> <a href="https://helix.dev">guide</a>.</p>
        <div class="relative">
          <button data-copy-ignore="true">Copy</button>
          <pre><code class="language-rust">fn main() {}\n</code></pre>
        </div>
      `;
      document.body.appendChild(root);

      // Select inside h2
      const h2Text = root.querySelector("h2")!.firstChild!;
      let res = selectionToMarkdown(selectRange(h2Text, 0, h2Text, 13), root);
      expect(res).toEqual({
        markdown: "## Release Notes",
        isRichOrMarkdown: true,
      });

      // Select inside strong
      const strongText = root.querySelector("strong")!.firstChild!;
      res = selectionToMarkdown(selectRange(strongText, 0, strongText, 9), root);
      expect(res).toEqual({
        markdown: "**important**",
        isRichOrMarkdown: true,
      });

      // Select inside link
      const linkText = root.querySelector("a")!.firstChild!;
      res = selectionToMarkdown(selectRange(linkText, 0, linkText, 5), root);
      expect(res).toEqual({
        markdown: "[guide](https://helix.dev)",
        isRichOrMarkdown: true,
      });

      // Select inside fenced code block
      const codeText = root.querySelector("pre code")!.firstChild!;
      res = selectionToMarkdown(selectRange(codeText, 0, codeText, 12), root);
      expect(res).toEqual({
        markdown: "```rust\nfn main() {}\n```",
        isRichOrMarkdown: true,
      });
    });

    it("preserves starting number when selecting a subset of ordered list items", () => {
      const root = document.createElement("div");
      root.setAttribute("data-markdown-root", "true");
      root.innerHTML = `<ol><li>One</li><li>Two</li><li>Three</li></ol>`;
      document.body.appendChild(root);

      const items = root.querySelectorAll("li");
      const sel = selectRange(
        items[1].firstChild!,
        0,
        items[2].firstChild!,
        5,
      );
      const res = selectionToMarkdown(sel, root);
      expect(res).toEqual({
        markdown: "2. Two\n3. Three",
        isRichOrMarkdown: true,
      });
    });

    it("preserves table structure when selecting across multiple table rows", () => {
      const root = document.createElement("div");
      root.setAttribute("data-markdown-root", "true");
      root.innerHTML = `
        <table>
          <thead><tr><th>Key</th><th>Value</th></tr></thead>
          <tbody>
            <tr><td>Host</td><td>localhost</td></tr>
            <tr><td>Port</td><td>8080</td></tr>
          </tbody>
        </table>
      `;
      document.body.appendChild(root);

      const firstHeader = root.querySelector("th")!.firstChild!;
      const lastCell = root.querySelectorAll("td")[3].firstChild!;
      const sel = selectRange(firstHeader, 0, lastCell, 4);
      const res = selectionToMarkdown(sel, root);
      expect(res).toEqual({
        markdown: [
          "| Key | Value |",
          "| --- | --- |",
          "| Host | localhost |",
          "| Port | 8080 |",
        ].join("\n"),
        isRichOrMarkdown: true,
      });
    });

    it("returns isRichOrMarkdown=false for plain unformatted text outside a markdown root", () => {
      const div = document.createElement("div");
      div.innerHTML = `<p>Just plain chrome text</p>`;
      document.body.appendChild(div);

      const textNode = div.querySelector("p")!.firstChild!;
      const sel = selectRange(textNode, 5, textNode, 10);
      const res = selectionToMarkdown(sel, div.querySelector("p"));
      expect(res).toEqual({
        markdown: "plain",
        isRichOrMarkdown: false,
      });
    });

    it("returns isRichOrMarkdown=true for plain text inside a markdown root", () => {
      const div = document.createElement("div");
      div.setAttribute("data-markdown-root", "true");
      div.innerHTML = `<p>Plain sentence in chat</p>`;
      document.body.appendChild(div);

      const textNode = div.querySelector("p")!.firstChild!;
      const sel = selectRange(textNode, 0, textNode, 14);
      const res = selectionToMarkdown(sel, div.querySelector("p"));
      expect(res).toEqual({
        markdown: "Plain sentence",
        isRichOrMarkdown: true,
      });
    });

    it("returns null for empty or whitespace-only selection", () => {
      expect(selectionToMarkdown(null)).toBeNull();
      expect(
        selectionToMarkdown({ toString: () => "   \n  " } as Selection),
      ).toBeNull();
    });
  });
});
