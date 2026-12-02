// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/desktop-connection", () => ({
  connectDesktop: async (_screen: HTMLElement, _target: string, options: { events: { connected: () => void } }) => {
    options.events.connected();
    return { disconnect: vi.fn() };
  },
  DesktopUnreachable: class extends Error {},
  typeOnDesktop: vi.fn(),
}));
const { DesktopViewer } = await import("./DesktopViewer");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(DesktopViewer)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the remote desktop's controls", () => {
  it("slide out past the inline start when hidden: right to left, out to the right", async () => {
    const card = () => host.querySelector("aside > div")!.className.split(" ");
    expect(card()).toEqual(expect.arrayContaining(["translate-x-0", "opacity-100"]));
    await act(async () => host.querySelector<HTMLButtonElement>("#hide-controls")!.click());
    expect(card()).toEqual(expect.arrayContaining(["-translate-x-12", "rtl:translate-x-12", "opacity-0"]));
  });

  it("keeps the notice and the panel clear of the device's safe areas on their own sides", async () => {
    const notice = host.querySelector<HTMLElement>("#viewer-notice")!;
    expect(notice.getAttribute("style")).toContain("margin-inline-end: var(--safe-end)");
    expect(notice.getAttribute("style")).not.toContain("margin-right");
    await act(async () => host.querySelector<HTMLButtonElement>("#keyboard")!.click());
    const panel = host.querySelector<HTMLElement>("section[aria-label]");
    expect(panel?.getAttribute("style")).toContain("margin-inline-start: var(--safe-start)");
    expect(panel?.getAttribute("style")).not.toContain("margin-left");
  });
});
