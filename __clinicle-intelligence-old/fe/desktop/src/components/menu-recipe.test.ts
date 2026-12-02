import { describe, expect, it } from "vitest";

import { disclosureChevron } from "./menu-recipe";

describe("disclosure chevron", () => {
  it("points toward the line's end while closed and down while open, never with both rotations", () => {
    expect(disclosureChevron(false)).toBe("rtl:rotate-180");
    expect(disclosureChevron(true)).toBe("rotate-90");
    for (const open of [false, true]) {
      const tokens = disclosureChevron(open).split(/\s+/);
      expect(tokens.filter((token) => /rotate-/.test(token))).toHaveLength(1);
      expect(tokens.join(" ")).not.toMatch(/scale-x/);
    }
  });
});
