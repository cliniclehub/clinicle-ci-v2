import { describe, expect, it } from "vitest";

import { cardPlace } from "./Spotlight";

const VIEW = { width: 1200, height: 800 };
const target = { x: 600, y: 100, w: 50, h: 40 };

describe("where the spotlight's card sits", () => {
  it("left to right, beside the target is to its right, level with its middle", () => {
    expect(cardPlace(target, "right", VIEW, 320, false)).toEqual({ transform: "translate3d(662px, 50px, 0)", beside: true, below: true });
  });

  it("right to left, beside the target is to its left", () => {
    expect(cardPlace(target, "right", VIEW, 320, true)).toEqual({ transform: "translate3d(268px, 50px, 0)", beside: true, below: true });
  });

  it("falls back below the target when the side it was asked for has no room", () => {
    const near = { ...target, x: 100 };
    expect(cardPlace(near, "right", VIEW, 320, true)).toMatchObject({ beside: false, below: true, transform: "translate3d(12px, 152px, 0)" });
    const far = { ...target, x: 1100 };
    expect(cardPlace(far, "right", VIEW, 320, false)).toMatchObject({ beside: false, below: true, transform: "translate3d(868px, 152px, 0)" });
  });

  it("below or above, left to right lines the card's start with the target's, right to left lines its end with the target's", () => {
    expect(cardPlace(target, "below", VIEW, 320, false)).toMatchObject({ below: true, transform: "translate3d(600px, 152px, 0)" });
    expect(cardPlace(target, "below", VIEW, 320, true)).toMatchObject({ below: true, transform: "translate3d(330px, 152px, 0)" });
    expect(cardPlace({ ...target, y: 600 }, "above", VIEW, 320, true)).toMatchObject({ below: false, transform: "translate3d(330px, calc(588px - 100%), 0)" });
    expect(cardPlace({ ...target, x: 20 }, "below", VIEW, 320, true).transform).toBe("translate3d(12px, 152px, 0)");
  });

  it("with no room above or below, sits over the target near its start edge", () => {
    const short = { width: 1200, height: 200 };
    const tight = { x: 600, y: 20, w: 50, h: 40 };
    expect(cardPlace(tight, "below", short, 320, false).transform).toBe("translate3d(306px, 44px, 0)");
    expect(cardPlace(tight, "below", short, 320, true).transform).toBe("translate3d(624px, 44px, 0)");
  });

  it("centres a card that has no target", () => {
    expect(cardPlace(null, "below", VIEW, 320, true)).toEqual({ transform: "translate3d(calc(50vw - 50%), calc(50vh - 50%), 0)", beside: false, below: true });
  });
});
