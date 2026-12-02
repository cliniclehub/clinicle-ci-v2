// HTML (uploaded, or Word's body as mammoth writes it) to plain text. Nothing in it is run or fetched: scripts, styles,
// frames, images and link targets are dropped, and only the text of the document is kept.
import { compile, type DomNode, type FormatCallback } from "html-to-text";

import { markdownTable } from "./text.ts";

const tag = (node: DomNode, ...names: string[]) => node.type === "tag" && names.includes(node.name ?? "");

/** Descendants named `names`, not looking inside a nested table. */
function within(node: DomNode, names: string[], found: DomNode[] = []): DomNode[] {
  for (const child of node.children ?? []) {
    if (tag(child, ...names)) found.push(child);
    else if (!tag(child, "table")) within(child, names, found);
  }
  return found;
}

function hasNestedTable(node: DomNode): boolean {
  return (node.children ?? []).some((child) => tag(child, "table") || hasNestedTable(child));
}

function plainText(node: DomNode): string {
  if (node.type === "text") return node.data ?? "";
  if (node.type !== "tag" || tag(node, "script", "style", "template")) return "";
  return (node.children ?? []).map(plainText).join(tag(node, "p", "div", "br", "li") ? " " : "");
}

/** A table's rows and cells; a spanned cell is followed by empty ones, so each column stays under its header. */
function tableRows(table: DomNode): string[][] {
  return within(table, ["tr"]).map((row) => within(row, ["td", "th"]).flatMap((cell) => {
    const span = Math.min(Math.max(Number.parseInt(cell.attribs?.colspan ?? "1", 10) || 1, 1), 64);
    return [plainText(cell), ...Array<string>(span - 1).fill("")];
  }));
}

/** A table of data becomes markdown rows; one used for layout (a single row or column, or holding another table) is
 * read as the blocks inside it. */
const formatTable: FormatCallback = (elem, walk, builder) => {
  const rows = tableRows(elem);
  const isData = !hasNestedTable(elem) && rows.length >= 2 && rows.some((row) => row.length >= 2);
  const table = isData ? markdownTable(rows) : "";
  builder.openBlock({ leadingLineBreaks: 2 });
  if (table) builder.addLiteral(table);
  else walk(elem.children, builder);
  builder.closeBlock({ trailingLineBreaks: 2 });
};

const heading = (level: number) => ({ selector: `h${level}`, format: "block", options: { leadingLineBreaks: 2, trailingLineBreaks: 1 } });
const skip = (selector: string) => ({ selector, format: "skip" });
const block = (selector: string) => ({ selector, format: "block", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } });

const convert = compile({
  wordwrap: false,
  decodeEntities: true,
  limits: { maxInputLength: Number.MAX_SAFE_INTEGER },
  formatters: { markdownTable: formatTable },
  selectors: [
    { selector: "a", options: { ignoreHref: true } },
    { selector: "img", format: "skip" },
    { selector: "table", format: "markdownTable" },
    ...[1, 2, 3, 4, 5, 6].map(heading),
    ...["head", "script", "style", "noscript", "template", "iframe", "frame", "object", "embed", "svg", "canvas", "video", "audio", "map", "button", "select", "input", "textarea"].map(skip),
    ...["tr", "td", "th", "li", "dt", "dd", "figcaption", "caption"].map(block),
  ],
});

export function htmlText(html: string): string {
  return convert(html);
}

const BOM: readonly [number[], string][] = [[[0xef, 0xbb, 0xbf], "utf-8"], [[0xff, 0xfe], "utf-16le"], [[0xfe, 0xff], "utf-16be"]];

/** The page's text encoding: its byte order mark, else a `<meta charset>` near the top (Arabic pages are often
 * windows-1256), else UTF-8. */
export function decodeHtml(bytes: Uint8Array): string {
  for (const [mark, encoding] of BOM) {
    if (mark.every((byte, index) => bytes[index] === byte)) return new TextDecoder(encoding).decode(bytes.subarray(mark.length));
  }
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const declared = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/iu.exec(head)?.[1];
  try {
    return new TextDecoder(!declared || /^utf-?16/iu.test(declared) ? "utf-8" : declared).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
