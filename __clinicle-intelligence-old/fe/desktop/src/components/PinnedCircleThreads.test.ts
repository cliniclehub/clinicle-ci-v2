import { describe, expect, it } from "vitest";

import { pinnedCircleDragClass } from "./PinnedCircleThreads";

describe("the pinned circles' drop mark", () => {
  const mark = (place: "before" | "after", axis: "x" | "y") => pinnedCircleDragClass({ drop: { id: "atlas", place, axis } }).split(" ");

  it("draws before and after on the line's start and end sides: right to left, the shadow swaps sides with the order", () => {
    expect(mark("before", "x")).toEqual(["shadow-[-2px_0_var(--color-accent)]", "rtl:shadow-[2px_0_var(--color-accent)]"]);
    expect(mark("after", "x")).toEqual(["shadow-[2px_0_var(--color-accent)]", "rtl:shadow-[-2px_0_var(--color-accent)]"]);
  });

  it("draws above and below the same in both directions", () => {
    expect(mark("before", "y")).toEqual(["shadow-[0_-2px_var(--color-accent)]"]);
    expect(mark("after", "y")).toEqual(["shadow-[0_2px_var(--color-accent)]"]);
  });
});
