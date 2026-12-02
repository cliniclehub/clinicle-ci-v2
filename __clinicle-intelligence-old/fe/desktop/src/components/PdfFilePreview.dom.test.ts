// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PdfFilePreview from "./PdfFilePreview";
import { PREVIEW_MAX_BYTES } from "@/lib/composer-attachments";

// Drawing a real page is checked in a browser; here pdf.js is a two-page stand-in that records what it drew.
// Like pdf.js, a canvas takes one render at a time until that render finishes or is cancelled.
const drawn = vi.hoisted(() => ({ pages: [] as number[], failLoad: false, slow: false, busy: null as null | { fail: (reason: Error) => void } }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker.js" }));
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: drawn.failLoad ? Promise.reject(new Error("bad pdf")) : Promise.resolve({
      numPages: 2,
      getPage: async (page: number) => ({
        getViewport: () => ({ width: 100, height: 140 }),
        render: () => {
          if (drawn.busy) return { promise: Promise.reject(new Error("Cannot use the same canvas during multiple render() operations.")), cancel: () => {} };
          drawn.pages.push(page);
          if (!drawn.slow) return { promise: Promise.resolve(), cancel: () => {} };
          let fail: (reason: Error) => void = () => {};
          const promise = new Promise<void>((_, reject) => { fail = reject; });
          const task = { fail };
          drawn.busy = task;
          return { promise, cancel: () => { if (drawn.busy === task) drawn.busy = null; fail(Object.assign(new Error("Rendering cancelled"), { name: "RenderingCancelledException" })); } };
        },
      }),
    }),
    destroy: async () => undefined,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const message = { threadId: "t", messageId: "m" };
let root: Root;
let host: HTMLElement;
const fetchMock = vi.fn();

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) { this.removeAttribute("open"); };
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async () => new Response(new Uint8Array([37, 80, 68, 70])));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  drawn.pages = [];
  drawn.failLoad = false;
  drawn.slow = false;
  drawn.busy = null;
});

const show = async () => {
  await act(async () => { root.render(createElement(PdfFilePreview, { path: "/store/a.pdf", name: "a.pdf", message })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

describe("PdfFilePreview", () => {
  it("draws page 1, then page 2 with Next, and stops at the ends", async () => {
    await show();
    expect(host.textContent).toContain("Page 1 of 2");
    expect(drawn.pages).toEqual([1]);
    expect(button("Previous page")!.disabled).toBe(true);
    await act(async () => { button("Next page")!.click(); });
    expect(host.textContent).toContain("Page 2 of 2");
    expect(drawn.pages).toEqual([1, 2]);
    expect(button("Next page")!.disabled).toBe(true);
  });

  it("moves to the next page while the current one is still drawing", async () => {
    drawn.slow = true;
    await show();
    expect(drawn.pages).toEqual([1]);
    drawn.slow = false;
    await act(async () => { button("Next page")!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.textContent).not.toContain("This PDF could not be shown.");
    expect(host.textContent).toContain("Page 2 of 2");
    expect(drawn.pages).toEqual([1, 2]);
  });

  it("asks for the file by its path on the message", async () => {
    await show();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ path: "/store/a.pdf" });
  });

  it("refuses a PDF over the preview limit and still offers Save", async () => {
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([1]), { headers: { "content-length": String(PREVIEW_MAX_BYTES + 1) } }));
    await show();
    expect(host.textContent).toContain("This PDF is too large to preview. You can still save it.");
    expect(button("Save a copy of a.pdf")).not.toBeNull();
    expect(drawn.pages).toEqual([]);
  });

  it("shows a failure for a broken PDF and still offers Save", async () => {
    drawn.failLoad = true;
    await show();
    expect(host.textContent).toContain("This PDF could not be shown. You can still save it.");
    expect(button("Save a copy of a.pdf")).not.toBeNull();
  });
});
