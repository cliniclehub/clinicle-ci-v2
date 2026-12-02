// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeAnswer, KnowledgeBaseView, KnowledgeSource } from "../../../../../be/ai/shared/knowledge-base";
import { BotEditorContext } from "./BotEditorContext";
import { KnowledgeBaseSection } from "./KnowledgeBaseSection";

// Drawing a real PDF page is checked in a browser; here the page is only a marker.
vi.mock("./KnowledgePdfPage", () => ({ default: ({ page }: { page: number }) => createElement("div", { "data-pdf-page": page }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const READY: KnowledgeBaseView["readiness"] = { answers: { ready: true }, meaning: { ready: true, model: "qwen3-embedding:0.6b" } };
const text: KnowledgeSource = { id: "t".repeat(64), name: "Leave.md", passage: 2, quote: "five days", context: "Vacation needs five days of notice." };
const pdf: KnowledgeSource = { id: "p".repeat(64), name: "Policy.pdf", passage: 1, quote: "30 days", context: "Notice is 30 days.", page: 4, revision: "rev1", link: "https://drive.example/p" };
let answer: KnowledgeAnswer = { parts: [{ question: "Notice?", source: text, conflict: pdf }], status: "conflict" };
const sheet: KnowledgeSource = { id: "x".repeat(64), name: "Fees.xlsx", passage: 1, quote: "10 SAR", context: "| Visit | Fee |\n| Clinic | 10 SAR |", page: 2, label: "Prices", kind: "xlsx", revision: "rev2" };
const slide: KnowledgeSource = { id: "s".repeat(64), name: "Deck.pptx", passage: 3, quote: "Open at 8", context: "Hours: Open at 8.", page: 5, kind: "pptx", revision: "rev3" };
const word: KnowledgeSource = { id: "w".repeat(64), name: "Leave.docx", passage: 4, quote: "two weeks", context: "Ask two weeks ahead.", page: 1, kind: "docx", revision: "rev4" };
const image: KnowledgeSource = { id: "i".repeat(64), name: "Scan.png", passage: 1, quote: "Room 4", context: "Clinic B, Room 4", page: 1, kind: "image", revision: "rev5" };
const tiff: KnowledgeSource = { id: "f".repeat(64), name: "Fax.TIF", passage: 1, quote: "Room 9", context: "Clinic C, Room 9", page: 2, kind: "image", revision: "rev6" };
const citeAll = () => { answer = { parts: [{ question: "Fee?", source: sheet }, { question: "Hours?", source: slide }, { question: "Leave?", source: word }, { question: "Room?", source: image }], status: "answered" } as KnowledgeAnswer; };

let root: Root;
let host: HTMLElement;
const request = vi.fn(async (_path: string, init?: RequestInit) => init?.method === "POST" ? answer
  : { canEdit: false, canAsk: true, enabled: true, canSwitch: false, documents: [{ id: "t".repeat(64), name: "Leave.md", passages: 2 }], readiness: READY });
const fetchMock = vi.fn();

beforeEach(() => {
  // happy-dom may not implement the modal dialog methods.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) { this.removeAttribute("open"); };
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  answer = { parts: [{ question: "Notice?", source: text, conflict: pdf }], status: "conflict" };
});

async function asked() {
  await act(async () => {
    root.render(createElement(BotEditorContext.Provider, { value: { request: request as never } }, createElement(KnowledgeBaseSection, { botId: "b1" })));
  });
  await vi.waitFor(() => expect(host.querySelector("textarea")).not.toBeNull());
  const textarea = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Notice?");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
const citation = (label: string) => [...host.querySelectorAll("button")].find((button) => button.textContent === label)!;
const dialog = () => host.querySelector("dialog[data-knowledge-source-dialog]");

describe("opening a cited source", () => {
  it("shows a text file's passage with the quote marked", async () => {
    await asked();
    await act(async () => { citation("⁨Leave.md⁩, passage 2").click(); });
    expect(dialog()?.querySelector("mark")?.textContent).toBe("five days");
    expect(dialog()?.querySelector("blockquote")?.textContent).toBe("Vacation needs five days of notice.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens a PDF source on its page, with a link to Drive", async () => {
    fetchMock.mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { "content-type": "application/pdf" } }));
    await asked();
    await act(async () => { citation("⁨Policy.pdf⁩, page 4").click(); });
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-pdf-page]")?.getAttribute("data-pdf-page")).toBe("4"));
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bots/b1/knowledge/${"p".repeat(64)}/original?revision=rev1`);
    expect(dialog()?.textContent).toContain("Page 4");
    expect(dialog()?.querySelector("a")?.getAttribute("href")).toBe("https://drive.example/p");
  });

  it("says a changed file changed, and still shows the passage", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: "knowledge_source_changed" }), { status: 409, headers: { "content-type": "application/json" } }));
    await asked();
    await act(async () => { citation("⁨Policy.pdf⁩, page 4").click(); });
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-knowledge-source-changed]")).not.toBeNull());
    expect(dialog()?.textContent).toContain("This file changed since the answer. Ask again");
    expect(dialog()?.querySelector("mark")?.textContent).toBe("30 days");
  });

  it("closes only itself on Escape", async () => {
    await asked();
    await act(async () => { citation("⁨Leave.md⁩, passage 2").click(); });
    const reachedWindow = vi.fn();
    window.addEventListener("keydown", reachedWindow);
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    window.removeEventListener("keydown", reachedWindow);
    expect(dialog()).toBeNull();
    expect(reachedWindow).not.toHaveBeenCalled();
    expect(host.querySelector("textarea")).not.toBeNull();
  });

  it("cites an Excel file by sheet and a PowerPoint file by slide, showing the passage with a download of the original", async () => {
    citeAll();
    await asked();
    await act(async () => { citation("⁨Fees.xlsx⁩, sheet ⁨Prices⁩").click(); });
    expect(dialog()?.querySelector("[data-knowledge-source-place]")?.textContent).toBe("Sheet ⁨Prices⁩");
    expect(dialog()?.querySelector("mark")?.textContent).toBe("10 SAR");
    expect(fetchMock).not.toHaveBeenCalled();

    const created = vi.fn(() => "blob:original");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }));
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response(new Uint8Array([80, 75]), { status: 200 }));
    const download = [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Download original")!;
    await act(async () => { download.click(); });
    await vi.waitFor(() => expect(clicked).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bots/b1/knowledge/${"x".repeat(64)}/original?revision=rev2`);
    expect((clicked.mock.contexts[0] as HTMLAnchorElement).download).toBe("Fees.xlsx");
    clicked.mockRestore();

    await act(async () => { citation("⁨Fees.xlsx⁩, sheet ⁨Prices⁩").click(); });
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await act(async () => { citation("⁨Deck.pptx⁩, slide 5").click(); });
    expect(dialog()?.querySelector("[data-knowledge-source-place]")?.textContent).toBe("Slide 5");
  });

  it("cites a Word file by passage and says when its original changed on download", async () => {
    citeAll();
    await asked();
    await act(async () => { citation("⁨Leave.docx⁩, passage 4").click(); });
    expect(dialog()?.querySelector("[data-knowledge-source-place]")).toBeNull();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: "knowledge_source_changed" }), { status: 409, headers: { "content-type": "application/json" } }));
    const download = [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Download original")!;
    await act(async () => { download.click(); });
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-knowledge-source-changed]")).not.toBeNull());
    expect(dialog()?.querySelector("mark")?.textContent).toBe("two weeks");
  });

  it("shows an image beside its quote, and the quote alone when the image cannot be drawn", async () => {
    citeAll();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:image"), revokeObjectURL: vi.fn() }));
    fetchMock.mockResolvedValue(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }));
    await asked();
    await act(async () => { citation("⁨Scan.png⁩, page 1").click(); });
    await vi.waitFor(() => expect(dialog()?.querySelector("img")?.getAttribute("src")).toBe("blob:image"));
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bots/b1/knowledge/${"i".repeat(64)}/original?revision=rev5`);
    expect(dialog()?.querySelector("img")?.getAttribute("alt")).toBe("The original image of ⁨Scan.png⁩");
    expect(dialog()?.querySelector("mark")?.textContent).toBe("Room 4");
    expect([...dialog()!.querySelectorAll("button")].some((button) => button.textContent === "Download original")).toBe(false);
    await act(async () => { dialog()!.querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(dialog()?.querySelector("img")).toBeNull();
    expect(dialog()?.textContent).toContain("The original image could not be displayed.");
    expect(dialog()?.querySelector("mark")?.textContent).toBe("Room 4");
  });

  it("isolates a sheet's name, and cites a sheet without one by its number", async () => {
    answer = { parts: [{ question: "Fee?", source: { ...sheet, label: "أسعار" } }, { question: "Fee?", source: { ...sheet, id: "y".repeat(64), label: undefined } }], status: "answered" } as KnowledgeAnswer;
    await asked();
    expect(citation("⁨Fees.xlsx⁩, sheet ⁨أسعار⁩")).toBeDefined();
    await act(async () => { citation("⁨Fees.xlsx⁩, sheet 2").click(); });
    expect(dialog()?.querySelector("[data-knowledge-source-place]")?.textContent).toBe("Sheet 2");
  });

  it("shows a TIFF's passage with a note and its download, never trying to draw it", async () => {
    answer = { parts: [{ question: "Room?", source: tiff }], status: "answered" } as KnowledgeAnswer;
    await asked();
    await act(async () => { citation("⁨Fax.TIF⁩, page 2").click(); });
    expect(dialog()?.querySelector("img")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dialog()?.querySelector("[data-knowledge-source-tiff]")?.textContent).toBe("A TIFF image cannot be shown here. The quoted passage is below; download the original to see the image.");
    expect(dialog()?.querySelector("mark")?.textContent).toBe("Room 9");
    expect([...dialog()!.querySelectorAll("button")].some((button) => button.textContent === "Download original")).toBe(true);
  });
});
