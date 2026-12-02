// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeBaseView } from "../../../../../be/ai/shared/knowledge-base";
import { BotEditorContext } from "./BotEditorContext";
import { KnowledgeBaseSection } from "./KnowledgeBaseSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEAVE = { id: "a".repeat(64), name: "Leave.md", passages: 1, editable: true as const };
const OLD = { id: "b".repeat(64), name: "Old policy.txt", passages: 2 };
const EDITED = "c".repeat(64);
const view = (extra: Partial<KnowledgeBaseView> = {}): KnowledgeBaseView => ({
  canEdit: true, canAsk: true, enabled: true, canSwitch: true, documents: [LEAVE, OLD],
  readiness: { answers: { ready: true }, meaning: { ready: true, model: "qwen3-embedding:0.6b" } }, ...extra,
});

let root: Root;
let host: HTMLElement;
let current: KnowledgeBaseView;
const calls: Array<{ path: string; method: string; body?: unknown }> = [];
const request = vi.fn(async (path: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
  calls.push({ path, method, ...(body ? { body } : {}) });
  if (path.endsWith("/enabled")) current = { ...current, enabled: body!.enabled as boolean, ...(body!.enabled ? {} : { readiness: undefined }) };
  if (method === "GET" && path.endsWith(LEAVE.id)) return { id: LEAVE.id, name: LEAVE.name, text: "Leave needs 5 days of notice." };
  if (method === "PATCH") {
    const target = path.slice(-64);
    current = { ...current, documents: current.documents.map((file) => file.id === target ? { ...file, id: EDITED, name: (body!.name as string) ?? file.name } : file) };
    return { ...current, editedId: EDITED };
  }
  return current;
});

beforeEach(() => {
  sessionStorage.clear();
  calls.length = 0;
  current = view();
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
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent === label) as HTMLButtonElement | undefined;
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("an admin's Knowledge Base controls", () => {
  it("switches the Knowledge Base off, keeping the files but not Ask or adding files, and on again", async () => {
    await show();
    expect(host.querySelector("[data-knowledge-batch]")).not.toBeNull();
    expect(host.textContent).toContain("Ask Knowledge Base");
    await act(async () => { button("Use this Knowledge Base")!.click(); });
    expect(calls.at(-1)).toEqual({ path: "/api/bots/b1/knowledge/enabled", method: "PUT", body: { enabled: false } });
    expect(host.querySelector("[role=status]")?.textContent).toContain("This Knowledge Base is switched off");
    expect(button("Use this Knowledge Base")!.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-knowledge-batch]")).toBeNull();
    expect(host.textContent).not.toContain("Ask Knowledge Base");
    expect(host.querySelectorAll("[data-knowledge-file]")).toHaveLength(2);
    await act(async () => { button("Use this Knowledge Base")!.click(); });
    expect(host.textContent).toContain("Ask Knowledge Base");
  });

  it("shows the switch's state to someone who cannot change it, and no switch", async () => {
    current = view({ canSwitch: false, enabled: false, canEdit: false });
    await show();
    expect(button("Use this Knowledge Base")).toBeUndefined();
    expect(host.textContent).toContain("This Knowledge Base is switched off");
  });

  it("renames and edits a file in place, with its text loaded, and follows its new id", async () => {
    await show();
    await act(async () => { button("Edit Leave.md")!.click(); });
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("Leave needs 5 days of notice."));
    expect(calls.some(({ path, method }) => method === "GET" && path === `/api/bots/b1/knowledge/${LEAVE.id}`)).toBe(true);
    const editor = host.querySelector(`[data-knowledge-editor="${LEAVE.id}"]`)!;
    await type(editor.querySelector("input")!, "Annual leave.md");
    await type(editor.querySelector("textarea")!, "Leave needs 10 days of notice.");
    await act(async () => { (editor as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(calls.at(-1)).toEqual({ path: `/api/bots/b1/knowledge/${LEAVE.id}`, method: "PATCH", body: { name: "Annual leave.md", text: "Leave needs 10 days of notice." } });
    expect(host.querySelector("[data-knowledge-editor]")).toBeNull();
    expect(host.querySelector(`[data-knowledge-file="${EDITED}"] bdi`)?.textContent).toBe("Annual leave.md");
  });

  it("renames a file added before texts were kept without loading or sending any text", async () => {
    await show();
    await act(async () => { button("Edit Old policy.txt")!.click(); });
    const editor = host.querySelector(`[data-knowledge-editor="${OLD.id}"]`)!;
    expect(editor.textContent).toContain("added before files could be edited here");
    expect(calls.some(({ method, path }) => method === "GET" && path.endsWith(OLD.id))).toBe(false);
    const save = [...editor.querySelectorAll("button")].find((element) => element.textContent === "Save")!;
    expect(save.disabled).toBe(true);
    await type(editor.querySelector("input")!, "Policy 2025.txt");
    await act(async () => { (editor as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(calls.at(-1)).toEqual({ path: `/api/bots/b1/knowledge/${OLD.id}`, method: "PATCH", body: { name: "Policy 2025.txt" } });
  });
});
