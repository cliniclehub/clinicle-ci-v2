// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TableDialog } from "./RichTable";

// Like a browser: showModal opens; close() shuts the dialog and fires `close` a task later.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
});

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));

describe("TableDialog", () => {
  it("stays open through React's development double mount, whose first close event arrives late", async () => {
    const onClose = vi.fn();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(createElement(StrictMode, null, createElement(TableDialog, { title: "report.docx", onClose, returnFocus: null, children: "page" }))));
    await tick();

    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector("dialog")?.hasAttribute("open")).toBe(true);
  });

  it("closes the preview when the dialog itself closes", async () => {
    const onClose = vi.fn();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(createElement(TableDialog, { title: "report.docx", onClose, returnFocus: null, children: "page" })));
    await tick();
    act(() => document.querySelector("dialog")!.close());
    await tick();

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
