// @vitest-environment happy-dom
// The mapping form's "Rows each person may see" panel (SPEC-P34 P4 §3.6, §4 test 32): it reads and writes one object's
// rowFilter in the definition JSON, which stays the source of truth.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import { RowFilterEditor } from "./RowFilterEditor";

const ROLES = [{ id: "r_financexxxxxxxxx", name: "Finance clerk" }];
const definition = (rowFilter?: unknown) => JSON.stringify({
  domain: "", objects: [
    { name: "dbo.vw_Visits", description: "", columns: [{ name: "Day", description: "" }, { name: "ClinicId", description: "", type: "int" }], ...(rowFilter ? { rowFilter } : {}) },
    { name: "dbo.vw_Payments", description: "", columns: [{ name: "Amount", description: "" }] },
  ],
}, null, 2);

let host: HTMLDivElement;
let root: Root;
let current: string;
const render = (text: string) => {
  current = text;
  flushSync(() => root.render(createElement(RowFilterEditor, { definition: current, departments: ["Reception", "Finance"], roles: ROLES, onChange: (next: string) => render(next) })));
};
const find = <T extends HTMLElement = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const radio = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("[role=radio]")].find((button) => button.textContent === label)!;
const filterOf = (index = 0) => (JSON.parse(current) as { objects: Array<{ rowFilter?: unknown }> }).objects[index]!.rowFilter;
const enter = (element: HTMLElement | null, value: string) => {
  const input = element as HTMLInputElement | HTMLSelectElement;
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })));
  flushSync(() => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
};

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("the row filter panel", () => {
  it("writes a department filter with its values and Sees every row into the definition JSON", () => {
    render(definition());
    enter(find("row-column"), "ClinicId");
    expect(filterOf()).toEqual({ column: "ClinicId", source: "workspace" });
    flushSync(() => radio("Their departments").click());
    enter(find("row-values-Reception"), "12, 13 ,");
    flushSync(() => find<HTMLInputElement>("row-all-Finance")!.click());
    expect(filterOf()).toEqual({ column: "ClinicId", source: "department", values: { Reception: ["12", "13"] }, allRows: ["Finance"] });
    expect(filterOf(1)).toBeUndefined();
    flushSync(() => radio("Their clinic roles").click());
    expect(find("row-values-r_financexxxxxxxxx")?.closest("label")?.textContent).toContain("Finance clerk");
    enter(find("row-values-r_financexxxxxxxxx"), "12");
    expect(filterOf()).toEqual({ column: "ClinicId", source: "clinic_role", values: { r_financexxxxxxxxx: ["12"] }, allRows: [] });
    enter(find("row-column"), "");
    expect(filterOf()).toBeUndefined();
  });

  it("reads the filter already in the JSON, for the object picked", () => {
    render(definition({ column: "ClinicId", source: "department", values: { Finance: ["7"] }, allRows: ["Reception"] }));
    expect(find<HTMLInputElement>("row-column")!.value).toBe("ClinicId");
    expect(radio("Their departments").getAttribute("aria-checked")).toBe("true");
    expect(find<HTMLInputElement>("row-values-Finance")!.value).toBe("7");
    expect(find<HTMLInputElement>("row-all-Reception")!.checked).toBe(true);
    enter(find("row-object"), "1");
    expect(find<HTMLInputElement>("row-column")!.value).toBe("");
  });

  it("says a numeric column takes numbers", () => {
    render(definition({ column: "ClinicId", source: "department", values: { Finance: ["seven"] }, allRows: [] }));
    expect(host.textContent).toContain("ClinicId is numeric: give numbers only.");
    enter(find("row-values-Finance"), "7");
    expect(host.textContent).not.toContain("is numeric");
  });

  it("is disabled while the JSON does not parse", () => {
    render("{ not json");
    expect(find<HTMLFieldSetElement>("row-filter")!.disabled).toBe(true);
    expect(host.textContent).toContain("The mapping is not valid JSON.");
  });
});
