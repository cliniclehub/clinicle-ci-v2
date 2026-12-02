// @vitest-environment happy-dom
// A bot's answer from its own Knowledge Base, in the chat: the same quotes and citations as Ask, and a citation opens the
// original PDF on the cited page with the quote passed on to be boxed.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { isToolStep } from "@/lib/activity-runs";
import { roomActivityVisible } from "@/lib/room-activity";
import { quietRow } from "./chat-bubble";

const pages = vi.hoisted(() => [] as Array<{ page: number; quote: string; anchor?: string; bytes: number }>);
vi.mock("./bot-settings/KnowledgePdfPage", () => ({
  default: (props: { bytes: ArrayBuffer; page: number; quote: string; anchor?: string }) => {
    pages.push({ page: props.page, quote: props.quote, anchor: props.anchor, bytes: props.bytes.byteLength });
    return createElement("div", { "data-testid": "pdf-page", "data-page": String(props.page) });
  },
}));
const { KnowledgeAnswerChip } = await import("./KnowledgeAnswerChip");
const { loadLocale, setLocale } = await import("@/lib/i18n");

const FILE = "cdc-outpatient-infection-prevention-guide.pdf";
const quote = "Multi-dose vials are dated when first opened and discarded within 28 days.";
const message = (question = "How long can we keep using an opened multi-dose vial?"): Message => ({
  id: "kb", at: 1, role: "bot", kind: "activity", tool: { name: "knowledge_base", ok: true },
  knowledgeAnswer: { botId: "policies", answer: { status: "answered", parts: [{ question, source: {
    id: "a".repeat(64), name: FILE, passage: 40, quote, context: `Safe injection practices. ${quote}`, page: 33, revision: "b".repeat(64) } }] } },
});

function mount(entry: Message) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(KnowledgeAnswerChip, { message: entry })));
  return { container, unmount: () => { root.unmount(); container.remove(); } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  pages.length = 0;
  setLocale("en");
});

describe("a Knowledge Base answer in the chat", () => {
  it("shows each quote with a citation of its file and page, and opens the original on that page with the quote", async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { "content-type": "application/pdf" } }));
    vi.stubGlobal("fetch", fetch);
    const { container, unmount } = mount(message());
    try {
      expect(container.querySelector("blockquote")!.textContent).toBe(quote);
      const citation = container.querySelector<HTMLButtonElement>("[data-knowledge-citation]")!;
      expect(citation.textContent).toBe(`⁨${FILE}⁩, page 33`);
      flushSync(() => citation.click());
      expect(document.querySelector("[data-knowledge-source-dialog]")).not.toBeNull();
      expect(fetch).toHaveBeenCalledWith(`/api/bots/policies/knowledge/${"a".repeat(64)}/original?revision=${"b".repeat(64)}`, expect.objectContaining({ credentials: "same-origin" }));
      await vi.waitFor(() => expect(pages.at(-1)).toEqual({ page: 33, quote, anchor: `Safe injection practices. ${quote}`, bytes: 4 }));
    } finally { unmount(); }
  });

  it("opens a highlighted Data Room excerpt and links separately to the exact external file", () => {
    const entry = message();
    const result = entry.knowledgeAnswer!;
    result.retrieved = true;
    const link = "https://share.example/documents/w1?from_dataroom=r1&from_folder=f1";
    result.answer.parts[0]!.source = { id: "a".repeat(64), name: "Cost.xlsx", passage: 2, quote: "Supplies cost 28 dollars.", link };
    const { container, unmount } = mount(entry);
    try {
      expect(container.textContent).toContain("Passages retrieved from the Data Room");
      expect(container.querySelector("a")?.getAttribute("href")).toBe(link);
      const citation = container.querySelector<HTMLButtonElement>("[data-knowledge-citation]")!;
      expect(citation.textContent).toBe("⁨Cost.xlsx⁩, passage 2");
      flushSync(() => citation.click());
      const dialog = container.querySelector("[data-knowledge-source-dialog]");
      expect(dialog?.querySelector("mark")?.textContent).toBe("Supplies cost 28 dollars.");
      expect(dialog?.querySelector("a")?.getAttribute("href")).toBe(link);
    } finally { unmount(); }
  });

  it("reads in Arabic with the file name kept in its own direction", async () => {
    await loadLocale("ar");
    const { container, unmount } = mount(message("إلى متى يمكن استخدام قارورة متعددة الجرعات بعد فتحها؟"));
    try {
      expect(container.querySelector("h4")!.getAttribute("dir")).toBe("auto");
      expect(container.querySelector("[data-knowledge-citation]")!.textContent).toBe(`⁨${FILE}⁩، الصفحة 33`);
      expect(container.textContent).toContain("من قاعدة المعرفة");
    } finally { unmount(); }
  });

  it("stays in the transcript when tool steps are hidden, in a chat and in a room", () => {
    const row = message();
    expect(quietRow(row, false)).toBe(false);
    expect(isToolStep(row)).toBe(false);
    expect(roomActivityVisible(row, false)).toBe(true);
  });
});
