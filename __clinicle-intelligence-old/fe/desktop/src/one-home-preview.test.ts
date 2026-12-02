import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./one-home-preview.tsx", import.meta.url)), "utf8");

it("mounts the window's rail in a block as wide as the rail, as ChromeRail does, so its mr-auto cannot pull it off-centre", () => {
  const at = source.indexOf("<PlacesRail chrome />");
  expect(at).toBeGreaterThan(-1);
  const parent = source.slice(source.lastIndexOf("<div", at), at);
  const classes = /className="([^"]*)"/.exec(parent)?.[1].split(" ") ?? [];
  // A flex parent makes the strip's auto margin a cross-axis margin, which beats items-center.
  expect(classes, parent).not.toContain("flex");
  expect(classes, parent).toContain("w-9");
});
