import { describe, expect, it } from "vitest";

import { inlineStartLeft } from "@/lib/direction";
import { teamMenuButtonAnchor } from "./Sidebar";

// The department menu is w-[256px] and placed with inlineStartLeft(at, 258, …) (Sidebar.tsx openTeamMenu).
const box = (button: { left: number; right: number }, vw: number, rtl: boolean) => {
  const left = inlineStartLeft(teamMenuButtonAnchor(button), 258, vw, rtl);
  return { left, right: left + 256 };
};

describe("the department menu opened from its header's ⋯ button", () => {
  it("left to right, keeps the old place: its right edge on the button's right edge", () => {
    const button = { left: 250, right: 272 };
    expect(box(button, 1400, false)).toEqual({ left: 16, right: 272 });
    expect(box(button, 1400, false).left).toBe(Math.max(8, Math.min(button.right - 256, 1400 - 266)));
  });

  it("right to left, hangs from the button back into the mirrored sidebar: its left edge on the button's left edge", () => {
    // A widened sidebar mirrored to [1292,1600]; the ⋯ sits at its inline end (left side).
    expect(box({ left: 1300, right: 1322 }, 1600, true)).toEqual({ left: 1300, right: 1556 });
  });

  it("right to left, stays 8px inside the window when the button is near its right edge", () => {
    expect(box({ left: 1016, right: 1038 }, 1280, true).left).toBe(1280 - 266);
  });
});
