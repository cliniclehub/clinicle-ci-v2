import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { place } from "./CitationUI";

const popover = (width: number, height = 100) => ({ style: {} as Record<string, string>, getBoundingClientRect: () => ({ width, height }) }) as unknown as HTMLElement & { style: Record<string, string> };

beforeEach(() => vi.stubGlobal("window", { innerWidth: 1000, innerHeight: 800 }));
afterEach(() => vi.unstubAllGlobals());

describe("a popover placed at its anchor", () => {
  it("left to right, starts at the anchor's left edge and keeps 8px inside the window", () => {
    const at = popover(200);
    place(at, { left: 300, right: 340, top: 50 }, false);
    expect(at.style).toMatchObject({ left: "300px", top: "50px" });
    place(at, { left: 950, right: 990, top: 790 }, false);
    expect(at.style).toMatchObject({ left: "792px", top: "692px" });
    place(at, { left: 2, right: 40, top: 2 }, false);
    expect(at.style).toMatchObject({ left: "8px", top: "8px" });
  });

  it("right to left, ends at the anchor's right edge and keeps 8px inside the window", () => {
    const at = popover(200);
    place(at, { left: 300, right: 340, top: 50 }, true);
    expect(at.style).toMatchObject({ left: "140px", top: "50px" });
    place(at, { left: 20, right: 60, top: 50 }, true);
    expect(at.style.left).toBe("8px");
    place(at, { left: 950, right: 990, top: 50 }, true);
    expect(at.style.left).toBe("790px");
  });
});
