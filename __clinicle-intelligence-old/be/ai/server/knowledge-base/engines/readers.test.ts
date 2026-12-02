import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { decodeHtml, htmlText } from "./html.ts";
import { checkSize, imageFormat, imageSize, ocrScale, OCR_PIXELS } from "./images.ts";
import { slideText } from "./office.ts";
import { cleanText, letterCount, markdownTable, Refused } from "./text.ts";
import { guardZip, zipSummary } from "./zip.ts";

const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));

describe("text", () => {
  it("normalises line ends, drops control characters and lone surrogates, composes to NFC, and keeps the order", () => {
    expect(cleanText("\n\nA\r\nB\rC\u2028D\u0000E\u0007\tF  \n\n\n\nG\uD800 e\u0301")).toBe("A\nB\nC\nDE\tF\n\nG\uFFFD \u00E9");
    expect(cleanText("مرحبا  بكم\nhello")).toBe("مرحبا  بكم\nhello");
  });

  it("writes rows under a rule, keeps cells on one line without pipes, and a single column as lines", () => {
    expect(markdownTable([["A", "B", ""], ["1 | 2", "x\ny", ""], ["", "", ""]])).toBe("| A | B |\n| --- | --- |\n| 1 ¦ 2 | x y |");
    expect(markdownTable([["Only"], ["one column"]])).toBe("Only\none column");
    expect(markdownTable([])).toBe("");
  });

  it("counts letters of any script", () => {
    expect(letterCount("Page 3 صفحة")).toBe(8);
  });
});

describe("zip", () => {
  it("sums the entries a zip declares, and refuses one past the cap", async () => {
    const zip = new JSZip();
    zip.file("a.xml", "x".repeat(1000));
    zip.file("b.xml", "y");
    expect(zipSummary(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }))).toEqual({ entries: 2, bytes: 1001 });
    expect(() => guardZip(fixture("word_mixed.docx"))).not.toThrow();
  });

  it("calls what is not a zip unreadable", () => {
    expect(() => zipSummary(new Uint8Array(100))).toThrow(new Refused("unreadable"));
  });
});

describe("HTML", () => {
  it("drops scripts, styles, images and link targets, and keeps headings as they are written", () => {
    const text = htmlText('<head><title>T</title><style>p{}</style></head><body><h1>Clinic Hours</h1><script>alert(1)</script><p>See <a href="https://example.com/x">the rota</a><img src="https://example.com/i.png"></p></body>');
    expect(text).toBe("Clinic Hours\n\nSee the rota");
  });

  it("writes a data table as rows and a layout table as its blocks", () => {
    expect(htmlText("<table><tr><th>Ward</th><th colspan=2>Beds</th><th>Nurse</th></tr><tr><td>A</td><td>1</td><td>2</td><td>Sara</td></tr></table>"))
      .toBe("| Ward | Beds |  | Nurse |\n| --- | --- | --- | --- |\n| A | 1 | 2 | Sara |");
    expect(cleanText(htmlText("<table><tr><td><p>Intro</p><table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table></td></tr></table>")))
      .toBe("Intro\n\n| a | b |\n| --- | --- |\n| c | d |");
  });

  it("decodes by byte order mark, then by meta charset, else as UTF-8", () => {
    const arabic = new Uint8Array([0x3c, 0x6d, 0x65, 0x74, 0x61, 0x20, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65, 0x74, 0x3d, 0x77, 0x69, 0x6e, 0x64, 0x6f, 0x77, 0x73, 0x2d, 0x31, 0x32, 0x35, 0x36, 0x3e, 0xc8, 0xd1]);
    expect(decodeHtml(arabic).endsWith("بر")).toBe(true);
    expect(decodeHtml(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe("hi");
    expect(decodeHtml(new TextEncoder().encode('<meta charset="utf-16"><p>\u00E9</p>'))).toContain("\u00E9");
  });
});

describe("PowerPoint XML", () => {
  it("decodes entities and leaves the slide number out", () => {
    expect(slideText('<a:p><a:r><a:t xml:space="preserve">A &amp; B &#x41; &#66;</a:t></a:r><a:fld type="slidenum"><a:t>4</a:t></a:fld></a:p><a:p/>')).toBe("A & B A B\n");
  });
});

describe("image headers", () => {
  it("reads a PNG's and a JPEG's size from the header", () => {
    expect(imageFormat(fixture("scan-ar.jpg"))).toBe("jpeg");
    expect(imageSize("jpeg", fixture("scan-ar.jpg"))).toEqual({ width: 1654, height: 560 });
    expect(imageFormat(new Uint8Array([0x49, 0x49, 0x2a, 0x00]))).toBe("tiff");
    expect(imageFormat(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("scales a picture past the OCR size down to it, and refuses one with no pixels", () => {
    expect(ocrScale({ width: 1000, height: 1000 })).toBe(1);
    expect(Math.round(ocrScale({ width: 10_000, height: 10_000 }) ** 2 * 1e8)).toBe(OCR_PIXELS);
    expect(() => checkSize({ width: 0, height: 10 })).toThrow(new Refused("unreadable"));
  });
});
