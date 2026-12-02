import { describe, expect, it } from "vitest";

import { quickDialogLeft } from "./quick-dialog-place";

const WIDTH = 400, VIEW = 1200;

describe("where the quick dialog opens from a click on the calendar", () => {
  it("left to right, to the right of the click, and to its left when that runs out of window", () => {
    expect(quickDialogLeft(300, WIDTH, VIEW, false)).toBe(312);
    expect(quickDialogLeft(800, WIDTH, VIEW, false)).toBe(800 - WIDTH - 12);
    expect(quickDialogLeft(1190, WIDTH, VIEW, false)).toBe(778);
  });

  it("right to left, to the left of the click, and to its right when that runs out of window", () => {
    expect(quickDialogLeft(800, WIDTH, VIEW, true)).toBe(800 - WIDTH - 12);
    expect(quickDialogLeft(300, WIDTH, VIEW, true)).toBe(312);
    expect(quickDialogLeft(5, WIDTH, VIEW, true)).toBe(17);
  });

  it("keeps 12px inside the window", () => {
    expect(quickDialogLeft(100, 1190, VIEW, false)).toBe(12);
    expect(quickDialogLeft(1000, 1190, VIEW, true)).toBe(12);
  });
});
