import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { OrbitHalo } from "./OrbitHalo";

it("draws the orbit around what it holds without being read, clicked or laid out", () => {
  const html = renderToStaticMarkup(createElement(OrbitHalo, { spread: 1.5, children: createElement("img", { alt: "Ada" }) }));
  expect(html).toMatch(/<svg aria-hidden="true" data-orbit-halo=""[^>]*class="pointer-events-none absolute overflow-visible" style="inset:-25%"/);
  expect(html.indexOf("data-orbit-halo")).toBeLessThan(html.indexOf('alt="Ada"'));
  expect(html.match(/class="cl-orbit"/g)).toHaveLength(3);
});
