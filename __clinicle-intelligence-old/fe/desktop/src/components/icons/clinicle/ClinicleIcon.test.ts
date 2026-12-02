import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ClinicleIcon, clinicleNavIcon } from "./ClinicleIcon";
import labels from "./icons.json";
import type { ClinicleIconName } from "./icon-types";

const names = Object.keys(labels) as ClinicleIconName[];

describe("ClinicleIcon", () => {
  it("covers all 28 Motion System icons", () => {
    expect(names).toHaveLength(28);
  });

  it.each(names)("renders %s on the 24px grid with one accent", (name) => {
    const html = renderToStaticMarkup(createElement(ClinicleIcon, { name }));
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain(`data-clinicle-icon="${name}"`);
    expect(html).toMatch(/<(path|circle|rect|ellipse)\b/);
    expect(html.match(/data-accent=""/g)).toHaveLength(1);
    expect(html).toContain("var(--cl-accent, #5EDEC8)");
  });

  it("is decorative without a label", () => {
    const html = renderToStaticMarkup(createElement(ClinicleIcon, { name: "search" }));
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("role=");
    expect(html).not.toContain("<title>");
  });

  it("is announced with its label when given one", () => {
    const html = renderToStaticMarkup(createElement(ClinicleIcon, { name: "patients", label: labels.patients }));
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Patients"');
    expect(html).toContain("<title>Patients</title>");
    expect(html).not.toContain("aria-hidden");
  });

  it("takes the size and stroke width a nav list passes", () => {
    const Icon = clinicleNavIcon("people");
    const html = renderToStaticMarkup(createElement(Icon, { size: 16, strokeWidth: 1.5, className: "text-ink", "aria-hidden": "true" }));
    expect(html).toContain('width="16"');
    expect(html).toContain('stroke-width="1.5"');
    expect(html).toContain('class="text-ink"');
    expect(html).toContain('data-clinicle-icon="people"');
  });
});
