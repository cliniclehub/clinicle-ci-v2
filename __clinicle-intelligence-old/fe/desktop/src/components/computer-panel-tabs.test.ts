import type { KeyboardEvent, WheelEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { moveBetweenTabs, scrollTabsWithWheel } from "./computer-panel-tabs";

function wheel(row: { scrollWidth: number; clientWidth: number; scrollLeft: number }, deltaX: number, deltaY: number) {
  scrollTabsWithWheel({ currentTarget: row, deltaX, deltaY } as unknown as WheelEvent<HTMLElement>);
  return row.scrollLeft;
}

describe("the computer panel's tab row under a mouse wheel", () => {
  it("scrolls sideways when its tabs do not fit", () => {
    expect(wheel({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 }, 0, 40)).toBe(40);
    expect(wheel({ scrollWidth: 600, clientWidth: 300, scrollLeft: 100 }, 0, -40)).toBe(60);
  });

  it("leaves a row that fits, and a sideways gesture the browser already handles, alone", () => {
    expect(wheel({ scrollWidth: 300, clientWidth: 300, scrollLeft: 0 }, 0, 40)).toBe(0);
    expect(wheel({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 }, 50, 10)).toBe(0);
  });
});

describe("the tab row under a mouse wheel in a right-to-left page", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("scrolls toward the end of the row: its scrollLeft runs from zero down into the negatives", () => {
    vi.stubGlobal("getComputedStyle", () => ({ direction: "rtl" }));
    expect(wheel({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 }, 0, 40)).toBe(-40);
    expect(wheel({ scrollWidth: 600, clientWidth: 300, scrollLeft: -100 }, 0, -40)).toBe(-60);
  });
});

describe("the tab row's arrow keys", () => {
  afterEach(() => vi.unstubAllGlobals());
  const tabs = ["computer", "routines", "android"] as const;

  function press(key: string, direction: "ltr" | "rtl") {
    vi.stubGlobal("getComputedStyle", () => ({ direction }));
    vi.stubGlobal("document", { getElementById: () => null });
    const select = vi.fn();
    moveBetweenTabs({ key, currentTarget: {}, target: { id: "computer-panel-tabs-tab-routines" }, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {} } as unknown as KeyboardEvent<HTMLElement>, tabs, select);
    return select.mock.calls[0]?.[0];
  }

  it("step toward the end of the row: ArrowRight left to right, ArrowLeft right to left", () => {
    expect(press("ArrowRight", "ltr")).toBe("android");
    expect(press("ArrowLeft", "ltr")).toBe("computer");
    expect(press("ArrowLeft", "rtl")).toBe("android");
    expect(press("ArrowRight", "rtl")).toBe("computer");
  });
});
