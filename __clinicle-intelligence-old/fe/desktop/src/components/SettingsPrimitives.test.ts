import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card, SettingRow, SettingsFoldRow, Switch } from "./SettingsPrimitives";

describe("settings primitives", () => {
  it("lays out a labeled setting and keeps its status outside the control column", () => {
    const html = renderToStaticMarkup(createElement(SettingRow, {
      title: "Language",
      subtitle: "Choose your app language.",
      children: createElement("select", { "aria-label": "App language" }, createElement("option", null, "English")),
      message: createElement("p", { role: "alert" }, "Could not save"),
    }));
    expect(html).toMatch(/role="group" aria-labelledby="[^"]+"/);
    expect(html).toContain("sm:grid-cols-[minmax(0,1fr)_auto]");
    expect(html).toContain('aria-label="App language"');
    expect(html).toContain('<p role="alert">Could not save</p>');
    expect(html).not.toContain("bg-card");
  });

  it("keeps the form card surface and native switch semantics", () => {
    const html = renderToStaticMarkup(createElement(Card, {
      title: "Profile",
      children: createElement(Switch, { checked: true, disabled: true, "aria-label": "Analytics" }),
    }));
    expect(html).toContain("bg-card");
    expect(html).toContain('type="button" role="switch" aria-checked="true"');
    expect(html).toContain('aria-label="Analytics"');
    expect(html).toContain('disabled=""');
    expect(html).toContain("motion-reduce:transition-none");
  });

  it("slides the switch's knob along the line: toward the inline end when on, in either direction", () => {
    const knob = (checked: boolean) => renderToStaticMarkup(createElement(Switch, { checked, "aria-label": "Analytics" }))
      .match(/<span class="([^"]*)"/)![1]!.split(" ");
    expect(knob(false)).toEqual(expect.arrayContaining(["inset-s-[3px]", "transition-[inset-inline-start]"]));
    expect(knob(true)).toEqual(expect.arrayContaining(["inset-s-[21px]", "transition-[inset-inline-start]"]));
    expect(knob(true).join(" ")).not.toMatch(/(^|\s)(left-|transition-\[left\])/);
  });

  it("turns a fold row's chevron toward the line's end while closed and down while open, never mirrored and turned", () => {
    const chevron = (open: boolean) => renderToStaticMarkup(createElement(SettingsFoldRow, { id: "more", title: "More", open, onToggle: () => {} }))
      .match(/<svg[^>]*class="([^"]*)"/)![1]!.split(" ");
    expect(chevron(false)).toContain("rtl:rotate-180");
    expect(chevron(false)).not.toContain("rotate-90");
    expect(chevron(true)).toContain("rotate-90");
    expect(chevron(true)).not.toContain("rtl:rotate-180");
    for (const open of [false, true]) expect(chevron(open).join(" ")).not.toMatch(/scale-x-100/);
  });
});
