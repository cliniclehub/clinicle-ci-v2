import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { selector: string; body: string; within: string[]; at: number };

/** Every block of the sheet, in source order, with the at-rules it sits in. */
const rules: Rule[] = [];
{
  const open: { prelude: string; at: number }[] = [];
  let from = 0;
  for (let i = 0; i < css.length; i++) {
    const char = css[i];
    if (char === "{") {
      open.push({ prelude: css.slice(from, i).trim().replace(/\s+/g, " "), at: i + 1 });
      from = i + 1;
    } else if (char === "}") {
      const block = open.pop();
      if (block) rules.push({ selector: block.prelude, body: css.slice(block.at, i), within: open.map(({ prelude }) => prelude), at: block.at });
      from = i + 1;
    } else if (char === ";") from = i + 1;
  }
  rules.sort((a, b) => a.at - b.at);
}

const declarations = (body: string) =>
  Object.fromEntries([...body.matchAll(/(--[\w-]+|[a-z-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim().replace(/\s+/g, " ")]));
const only = (selector: string, within: string[] = []) => {
  const found = rules.filter((rule) => rule.selector === selector && rule.within.join(" > ") === within.join(" > "));
  expect(found, selector).toHaveLength(1);
  return found[0];
};

describe("right-to-left page rules", () => {
  it("swaps the rail and safe-area start and end tokens under <html dir=rtl>", () => {
    const ltr = declarations(rules.find((rule) => rule.selector === ":root" && rule.within.length === 0 && rule.body.includes("--rail-start"))?.body ?? "");
    expect(ltr).toMatchObject({
      "--rail-start": "var(--rail-beside, 0px)",
      "--rail-end": "0px",
      "--safe-start": "env(safe-area-inset-left, 0px)",
      "--safe-end": "env(safe-area-inset-right, 0px)",
    });
    expect(declarations(only(':root[dir="rtl"]').body)).toEqual({
      "--rail-start": "0px",
      "--rail-end": "var(--rail-beside, 0px)",
      "--safe-start": "env(safe-area-inset-right, 0px)",
      "--safe-end": "env(safe-area-inset-left, 0px)",
    });
  });

  it("signs the line +1 left to right and -1 right to left, the right-to-left rule last, and slides panels by it", () => {
    const ltr = only(':root, [dir="ltr"]');
    const rtl = only('[dir="rtl"]');
    expect(declarations(ltr.body)).toEqual({ "--inline-sign": "1" });
    expect(declarations(rtl.body)).toEqual({ "--inline-sign": "-1" });
    expect(ltr.at).toBeLessThan(rtl.at);
    expect(declarations(only("from", ["@keyframes panel-in"]).body)).toEqual({ transform: "translateX(calc(28px * var(--inline-sign, 1)))", opacity: "0" });
    expect(declarations(only("to", ["@keyframes panel-in"]).body)).toEqual({ transform: "translateX(0)", opacity: "1" });
  });

  it("drops the tracking between joined Arabic letters, unlayered, but not in code or monospaced runs", () => {
    const rule = only(":root:lang(ar) :not(:is(code, kbd, pre, samp, .font-mono), :is(code, kbd, pre, samp, .font-mono) *)");
    expect(declarations(rule.body)).toEqual({ "letter-spacing": "normal" });
  });

  it("makes code, mono runs and machine-value fields left-to-right islands in a right-to-left page, in the base layer", () => {
    const rule = only(
      ':root[dir="rtl"] :where(code, kbd, samp, pre, .font-mono):not([dir], input, textarea), ' +
        ':root[dir="rtl"] :where(input:is([type="email"], [type="url"], [type="tel"], [type="password"])):not([dir])',
      ["@layer base"],
    );
    expect(declarations(rule.body)).toEqual({ direction: "ltr", "unicode-bidi": "isolate" });
  });

  it("lets a left-to-right field's translated placeholder take its own direction, in the base layer", () => {
    const rule = only(
      ':root[dir="rtl"] :is(input, textarea)[dir="ltr"]::placeholder, ' +
        ':root[dir="rtl"] input:is([type="email"], [type="url"], [type="tel"], [type="password"]):not([dir])::placeholder',
      ["@layer base"],
    );
    expect(declarations(rule.body)).toEqual({ "unicode-bidi": "plaintext" });
  });

  it("lays out an empty auto-direction field's placeholder right to left, in the base layer", () => {
    const rule = only(':root[dir="rtl"] :is(input, textarea)[dir="auto"]:placeholder-shown', ["@layer base"]);
    expect(declarations(rule.body)).toEqual({ direction: "rtl" });
  });

  it("writes the menu row, the Settings switch knob and the glass rail's edge with logical sides", () => {
    const menuRows = rules.filter((rule) => rule.selector === ".ui-menu-row");
    expect(menuRows.map((rule) => declarations(rule.body)["text-align"]).filter(Boolean)).toEqual(["start"]);
    const knob = declarations(only("[data-settings-look] [data-switch] > span").body);
    expect(knob["inset-inline-start"]).toBe("2px");
    expect(knob).not.toHaveProperty("left");
    const knobOn = declarations(only('[data-settings-look] [data-switch][aria-checked="true"] > span').body);
    expect(knobOn["inset-inline-start"]).toBe("14px");
    expect(knobOn).not.toHaveProperty("left");
    const rail = declarations(only(':root:is([data-skin="midnight"], [data-skin="daylight"]) [data-settings-look] .glass-rail').body);
    expect(rail["border-inline-end"]).toBe("0.5px solid var(--settings-edge)");
    expect(rail).not.toHaveProperty("border-right");
  });
});

describe("Arabic in monospace labels", () => {
  it("leads every mono stack with the Arabic face, whose range keeps Latin and code in the mono font", () => {
    const stacks = [...css.matchAll(/--font-mono:\s*([^;]+);/g)].map(([, stack]) => stack);
    expect(stacks).toHaveLength(3);
    for (const stack of stacks) expect(stack).toMatch(/^"omb-arabic", /);
    const face = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => body).find((body) => body.includes('"omb-arabic"')) ?? "";
    const range = face.match(/unicode-range:\s*([^;]+);/)?.[1] ?? "";
    expect(range).not.toBe("");
    expect(range).not.toContain("U+0000");
  });
});
