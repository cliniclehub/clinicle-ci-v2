// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeBaseView } from "../../../../../be/ai/shared/knowledge-base";
import { knowledgeDocumentKind } from "../../../../../be/ai/shared/knowledge-document";
import { BotEditorContext } from "./BotEditorContext";
import { KnowledgeBaseSection } from "./KnowledgeBaseSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const READY: KnowledgeBaseView["readiness"] = { answers: { ready: true }, meaning: { ready: true, model: "qwen3-embedding:0.6b" } };
const view = (documents: KnowledgeBaseView["documents"], extra: Partial<KnowledgeBaseView> = {}): KnowledgeBaseView =>
  ({ canEdit: true, canAsk: true, enabled: true, canSwitch: false, documents, readiness: READY, ...extra });

let root: Root;
let host: HTMLElement;
let current: KnowledgeBaseView;
const calls: Array<[string, RequestInit | undefined]> = [];
let refuse: ((name: string) => string | null) = () => null;
let refuseDocument: ((name: string) => string | null) = () => null;
let gate: Promise<void> | null = null;
const idFor = (name: string) => createHash("sha256").update(name).digest("hex");
const request = vi.fn(async (path: string, init?: RequestInit) => {
  calls.push([path, init]);
  if (init?.method === "POST" && path.endsWith("/ask")) {
    const { scope } = JSON.parse(String(init.body)) as { scope?: { mode: "only" | "except"; documentIds: string[] } };
    return {
      parts: [{ question: "How much notice?", source: null }],
      ...(scope ? { scope: { mode: scope.mode, files: current.documents.filter(({ id }) => scope.documentIds.includes(id)).map(({ id, name }) => ({ id, name })) } } : {}),
    };
  }
  if (init?.method === "POST" && path.includes("/knowledge/document?")) {
    const query = new URL(path, "http://app").searchParams;
    const name = query.get("name")!;
    const code = refuseDocument(name);
    if (code) throw Object.assign(new Error("English text from the server"), { body: { code } });
    const kind = knowledgeDocumentKind(name);
    current = view([...current.documents.filter(({ id }) => id !== query.get("replaces")), { id: idFor(name), name, passages: 1, ...(kind && kind !== "pdf" ? { kind } : {}) }]);
    return name.startsWith("Long") ? { ...current, ocrStopped: true } : current;
  }
  if (init?.method === "POST" && path.endsWith("/knowledge")) {
    if (gate) await gate;
    const { name, replaces } = JSON.parse(String(init.body)) as { name: string; replaces?: string };
    const refusal = refuse(name);
    if (refusal) throw new Error(refusal);
    current = view([...current.documents.filter(({ id }) => id !== replaces), { id: idFor(name), name, passages: 2 }]);
  }
  return current;
});

beforeEach(() => {
  sessionStorage.clear();
  calls.length = 0;
  refuse = () => null;
  refuseDocument = () => null;
  gate = null;
  current = view([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show() {
  await act(async () => {
    root.render(createElement(BotEditorContext.Provider, { value: { request: request as never } }, createElement(KnowledgeBaseSection, { botId: "b1" })));
  });
}

const texts = (selector: string) => [...host.querySelectorAll(selector)].map((element) => element.textContent);

describe("Knowledge Base readiness on the files", () => {
  it("says whether Ask can answer from the files, and what each file holds", async () => {
    current = view([
      { id: "a".repeat(64), name: "Leave policy v1.md", passages: 3, supersededBy: "Leave policy v2.md" },
      { id: "b".repeat(64), name: "Leave policy v2.md", passages: 1 },
    ]);
    await show();
    expect(host.querySelector("[data-knowledge-readiness]")?.getAttribute("data-knowledge-readiness")).toBe("ready");
    expect(texts("[data-knowledge-file] p")).toEqual([
      "3 passages · Older edition: Ask answers from ⁨Leave policy v2.md⁩ unless a question names this edition.",
      "1 passage",
    ]);
  });

  it("says why passages are found by words only, with the command that fixes it", async () => {
    current = view([{ id: "a".repeat(64), name: "Leave.md", passages: 1 }], {
      readiness: { answers: { ready: true }, meaning: { ready: false, model: "nomic-embed-text", reason: "model-not-pulled" } },
    });
    await show();
    expect(host.querySelector("[data-knowledge-readiness]")?.getAttribute("data-knowledge-readiness")).toBe("words-only");
    expect(host.querySelector("[data-knowledge-readiness] code")?.textContent).toBe("ollama pull nomic-embed-text");
  });

  it("shows no readiness before there is a file to answer from", async () => {
    await show();
    expect(host.querySelector("[data-knowledge-readiness]")).toBeNull();
    expect(host.textContent).toContain("There are no source files yet.");
  });

});

async function choose(files: File[], folder = false) {
  const input = host.querySelector(folder ? "input[webkitdirectory]" : 'input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await vi.waitFor(() => expect(host.querySelector('[aria-label="Files to add"]')).not.toBeNull());
}
const clickButton = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find((element) => element.textContent === label);
  if (!button) throw new Error(`no button ${label}`);
  await act(async () => { button.click(); });
};
const rowLines = () => [...host.querySelectorAll("[data-batch-row]")].map((row) => [row.querySelector("bdi")?.textContent, row.querySelector("span")?.textContent]);
const posted = () => calls.filter(([path, init]) => init?.method === "POST" && !path.includes("/knowledge/document?")).map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

describe("adding several files or a folder", () => {
  it("says what each chosen file will do, then adds them one after another", async () => {
    current = view([{ id: "a".repeat(64), name: "Leave.md", passages: 1 }]);
    await show();
    await choose([new File(["Vacation needs 5 days."], "Leave.md"), new File(["Fees are 10 SAR."], "Fees.md"), new File(["{\\rtf1"], "notes.rtf")]);
    expect(rowLines()).toEqual([
      ["Fees.md", "New file."],
      ["Leave.md", "Replaces \u2068Leave.md\u2069, which will no longer be searched."],
      ["notes.rtf", "Skipped: this kind of file is not accepted. Add PDF, Word, Excel, PowerPoint, HTML, image, TXT, Markdown or CSV files."],
    ]);
    await clickButton("Add 2 files");
    await vi.waitFor(() => expect(host.textContent).toContain("Added 1, replaced 1, unchanged 0, not added 0, skipped 1, not sent 0."));
    expect(posted()).toEqual([
      { name: "Fees.md", text: "Fees are 10 SAR." },
      { name: "Leave.md", text: "Vacation needs 5 days.", replaces: "a".repeat(64) },
    ]);
    expect(rowLines().map(([, line]) => line)).toEqual(["Added.", "Replaced the file of the same name.", "Skipped: this kind of file is not accepted. Add PDF, Word, Excel, PowerPoint, HTML, image, TXT, Markdown or CSV files."]);
    expect(texts("[data-knowledge-file] bdi")).toEqual(["Fees.md", "Leave.md"]);
  });

  it("sends documents as raw bytes to the document route, names each kind, and says why the server refused one", async () => {
    current = view([{ id: "a".repeat(64), name: "Fees.xlsx", passages: 1, kind: "xlsx" }]);
    await show();
    expect(host.querySelector('input[type="file"]:not([webkitdirectory])')?.getAttribute("accept")).toContain(".docx");
    refuseDocument = (name) => ({ "Scan.png": "knowledge_doc_no_text", "Old.pdf": "knowledge_pdf_too_many_pages", "Odd.pptx": "knowledge_new_code" }[name] ?? null);
    await choose([new File(["PK"], "Fees.xlsx"), new File(["PK"], "Leave.docx"), new File(["x"], "Scan.png"), new File(["%PDF"], "Old.pdf"), new File(["PK"], "Odd.pptx")]);
    await clickButton("Add 5 files");
    await vi.waitFor(() => expect(host.textContent).toContain("not added 3"));
    const sent = calls.filter(([path]) => path.includes("/knowledge/document?"));
    expect(sent.map(([path, init]) => [path, (init!.headers as Record<string, string>)["content-type"], init!.body instanceof ArrayBuffer])).toEqual([
      [`/api/bots/b1/knowledge/document?name=Fees.xlsx&replaces=${"a".repeat(64)}`, "application/octet-stream", true],
      ["/api/bots/b1/knowledge/document?name=Leave.docx", "application/octet-stream", true],
      ["/api/bots/b1/knowledge/document?name=Odd.pptx", "application/octet-stream", true],
      ["/api/bots/b1/knowledge/document?name=Old.pdf", "application/octet-stream", true],
      ["/api/bots/b1/knowledge/document?name=Scan.png", "application/octet-stream", true],
    ]);
    expect(rowLines().map(([, line]) => line)).toEqual([
      "Replaced the file of the same name.", "Added.",
      "Not added: English text from the server",
      "Not added: A PDF can have up to 200 pages. Split it into smaller PDFs.",
      "Not added: No text was found in this file, not even in its pictures.",
    ]);
    expect([...host.querySelectorAll("[data-knowledge-kind]")].map((badge) => [badge.getAttribute("data-knowledge-kind"), badge.textContent])).toEqual([["xlsx", "Excel"], ["docx", "Word"]]);
  });

  it("says a file was added with scanned pages left unread, and why a file took too long", async () => {
    await show();
    refuseDocument = (name) => (name === "Slow.tiff" ? "knowledge_doc_too_slow" : null);
    await choose([new File(["%PDF"], "Long.pdf"), new File(["II*"], "Slow.tiff"), new File(["%PDF"], "Short.pdf")]);
    await clickButton("Add 3 files");
    await vi.waitFor(() => expect(host.textContent).toContain("not added 1"));
    expect(rowLines().map(([, line]) => line)).toEqual([
      "Added. Some scanned pages were not read: reading them took too long. Split the file to read them all.",
      "Added.",
      "Not added: Reading this file took too long. Split it into smaller files and upload them one at a time.",
    ]);
    const rows = [...host.querySelectorAll("[data-batch-row] span")];
    expect(rows.map((row) => row.className)).toEqual(["text-warning", "text-success", "text-warning"]);
  });

  it("skips a document over its kind's size limit, saying the limit", async () => {
    await show();
    const big = new File(["<p>"], "Big.html");
    Object.defineProperty(big, "size", { value: 5 * 1024 * 1024 + 1 });
    await choose([big]);
    expect(rowLines()).toEqual([["Big.html", "Skipped: over 5 MB."]]);
  });

  it("takes a whole folder, leaving out system files and naming same-name files after their folder", async () => {
    await show();
    const inFolder = (path: string, text: string) => Object.defineProperty(new File([text], path.split("/").at(-1)!), "webkitRelativePath", { value: path });
    await choose([inFolder("Policies/HR/Annual leave.md", "HR."), inFolder("Policies/Ward/Annual leave.md", "Ward."), inFolder("Policies/.DS_Store", "x")], true);
    expect(rowLines()).toEqual([
      ["Policies/HR/Annual leave.md", "New file. Added as \u2068Annual leave (HR).md\u2069, because another chosen file has the same name."],
      ["Policies/Ward/Annual leave.md", "New file. Added as \u2068Annual leave (Ward).md\u2069, because another chosen file has the same name."],
    ]);
  });

  it("shows the server's reason for a file it refused, and stops after the file being added", async () => {
    await show();
    refuse = (name) => name === "Copy.md" ? "A source with the same content is already in this Knowledge Base." : null;
    await choose([new File(["One."], "A.md"), new File(["Two."], "Copy.md"), new File(["Three."], "Z.md")]);
    await clickButton("Add 3 files");
    await vi.waitFor(() => expect(host.textContent).toContain("not added 1"));
    expect(rowLines().map(([, line]) => line)).toEqual(["Added.", "Not added: A source with the same content is already in this Knowledge Base.", "Added."]);

    await clickButton("Clear the list");
    let open: () => void = () => {};
    gate = new Promise<void>((done) => { open = done; });
    await choose([new File(["Four."], "B.md"), new File(["Five."], "C.md")]);
    await clickButton("Add 2 files");
    await vi.waitFor(() => expect(host.textContent).toContain("File 1 of 2"));
    await clickButton("Stop after this file");
    await act(async () => { open(); });
    await vi.waitFor(() => expect(host.textContent).toContain("Added 1, replaced 0, unchanged 0, not added 0, skipped 0, not sent 1."));
    expect(rowLines().map(([, line]) => line)).toEqual(["Added.", "Not sent: stopped before this file."]);
  });
});

describe("what Ask searches", () => {
  const LEAVE = { id: "a".repeat(64), name: "Leave.md", passages: 1 };
  const FEES = { id: "b".repeat(64), name: "Fees.md", passages: 1 };
  const choose = async (mode: string, names: string[]) => {
    const select = [...host.querySelectorAll("select")].find((element) => [...element.options].some((option) => option.value === "only"))!;
    await act(async () => { select.value = mode; select.dispatchEvent(new Event("change", { bubbles: true })); });
    for (const name of names) {
      const box = [...host.querySelectorAll("fieldset label")].find((label) => label.textContent === name)?.querySelector("input") as HTMLInputElement;
      await act(async () => { box.click(); });
    }
  };
  const ask = async () => {
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "How much notice?");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };

  it("says what Ask will search, and with the answer what it searched", async () => {
    current = view([LEAVE, FEES]);
    await show();
    await choose("only", ["Leave.md"]);
    expect(host.querySelector("[data-knowledge-scope-summary]")?.textContent).toBe("Ask searches only: \u2068Leave.md\u2069. This choice stays for your next questions in this tab.");
    await ask();
    await vi.waitFor(() => expect(host.querySelector("[data-knowledge-searched]")?.textContent).toBe("Searched only: \u2068Leave.md\u2069."));
    const sent = calls.filter(([path]) => path.endsWith("/ask")).map(([, init]) => JSON.parse(String(init?.body)) as { scope?: unknown });
    expect(sent.at(-1)?.scope).toEqual({ mode: "only", documentIds: [LEAVE.id] });
  });

  it("keeps the choice for the next visit in this tab, drops a file removed since, and forgets it on All source files", async () => {
    current = view([LEAVE, FEES]);
    await show();
    await choose("except", ["Fees.md"]);
    expect(JSON.parse(sessionStorage.getItem("omb.knowledge.scope.b1")!)).toEqual({ mode: "except", documentIds: [FEES.id] });
    act(() => root.unmount());
    root = createRoot(host);
    await show();
    expect(host.querySelector("[data-knowledge-scope-summary]")?.textContent).toContain("Ask searches every file except: \u2068Fees.md\u2069.");

    act(() => root.unmount());
    root = createRoot(host);
    current = view([LEAVE, { ...FEES, id: "c".repeat(64) }]);
    await show();
    expect(host.querySelector("[data-knowledge-scope-summary]")).toBeNull();
    expect(host.textContent).toContain("Choose files and leave at least one file in the search.");
    await choose("all", []);
    expect(sessionStorage.getItem("omb.knowledge.scope.b1")).toBeNull();
  });
});

describe("an answer whose sources disagree", () => {
  it("shows both quotes with their files, and says the sources disagree", async () => {
    current = view([{ id: "a".repeat(64), name: "Leave policy.md", passages: 1 }, { id: "b".repeat(64), name: "Ward handbook.md", passages: 1 }]);
    request.mockImplementationOnce(async () => current);
    request.mockImplementationOnce((async () => ({
      status: "conflict",
      parts: [{
        question: "How much notice?",
        source: { id: "a".repeat(64), name: "Leave policy.md", passage: 1, quote: "Vacation requests need at least 5 days of notice." },
        conflict: { id: "b".repeat(64), name: "Ward handbook.md", passage: 1, quote: "Vacation requests need at least 10 days of notice on the ward." },
      }],
    })) as never);
    await show();
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "How much notice?");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await vi.waitFor(() => expect(host.querySelector("[data-knowledge-conflict]")).not.toBeNull());
    expect(host.querySelector("[data-knowledge-status]")?.textContent).toContain("The sources disagree.");
    expect(host.querySelector("[data-knowledge-conflict]")?.textContent).toContain("Vacation requests need at least 10 days of notice on the ward.");
    expect(host.querySelector("[data-knowledge-conflict]")?.textContent).toContain("\u2068Ward handbook.md\u2069, passage 1");
  });
});

describe("when the files change while answering", () => {
  it("says the files changed, even if reloading the file list fails as well", async () => {
    const { ApiError } = await import("@/state/store");
    current = view([{ id: "a".repeat(64), name: "Leave.md", passages: 1 }]);
    request.mockImplementationOnce(async () => current);
    request.mockImplementationOnce(async () => { throw new ApiError("The source files changed while answering. Check the current files and ask again.", 409, { code: "knowledge_scope_changed" }); });
    request.mockImplementationOnce(async () => { throw new Error("Network error"); });
    await show();
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "How much notice?");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("The source files changed while answering."));
    expect(host.textContent).not.toContain("Network error");
  });

  it("brings a failed question's reason into view, since it sits at the top of the panel", async () => {
    current = view([{ id: "a".repeat(64), name: "Leave.md", passages: 1 }]);
    const scrolled: string[] = [];
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { scrolled.push(this.textContent ?? ""); });
    request.mockImplementationOnce(async () => current);
    request.mockImplementationOnce(async () => { throw new Error("The model took too long to check the sources. Try one question or select fewer files."); });
    await show();
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "How much notice?");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await vi.waitFor(() => expect(scrolled.some((text) => text.includes("took too long"))).toBe(true));
    scroll.mockRestore();
  });
});
