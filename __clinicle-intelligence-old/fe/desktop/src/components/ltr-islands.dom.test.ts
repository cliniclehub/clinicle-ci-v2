// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { instances: [], bots: [] }, dispatch: () => {} }),
  api: async () => ({}),
}));
import { setLocale, t } from "@/lib/i18n";
import { ClaudeEndpoints } from "./ClaudeEndpoints";
import { McpServerEditor } from "./McpServerEditor";
import { SignInScreen } from "./cloud-buy/SignInScreen";
import { SqlEditor } from "./data/SqlEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setLocale("ar");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  setLocale("en");
});

const dirOf = (selector: string) => host.querySelector(selector)?.getAttribute("dir");

describe("fields say what they hold, in an Arabic page", () => {
  it("an endpoint's URL, token and model read left to right, its name does not claim a direction", async () => {
    await act(async () => root.render(createElement(ClaudeEndpoints)));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === t("claudeEndpoints.add"))!.click());
    const fields = [...host.querySelectorAll("input")];
    expect(fields.length).toBeGreaterThanOrEqual(4);
    const [name, url, token, model] = fields;
    expect(name!.hasAttribute("dir")).toBe(false);
    for (const field of [url, token, model]) expect(field!.getAttribute("dir")).toBe("ltr");
  });

  it("an MCP server's paste box, URL, OAuth and command fields read left to right", async () => {
    await act(async () => root.render(createElement(McpServerEditor, { taken: [], team: false, busy: false, onCancel: () => {}, onSubmit: () => {} })));
    expect(host.querySelector("textarea")!.getAttribute("dir")).toBe("ltr");
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const ltr = (selector: string) => expect(host.querySelector(selector)?.getAttribute("dir"), selector).toBe("ltr");
    for (const selector of ['input[placeholder="github"]', 'input[placeholder="https://mcp.example.com/mcp"]', 'input[autocomplete="off"]:not([aria-label])',
      'input[type="password"][autocomplete="new-password"]', 'input[placeholder^="offline_access"]']) ltr(selector);
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role=radio]")].find((radio) => radio.textContent === t("mcp.transport.stdio"))!.click());
    for (const selector of ['input[placeholder="npx"]', 'textarea[placeholder^="-y"]']) ltr(selector);
  });

  it("the sign-in email, and the one-time code row, read left to right", () => {
    const base = { code: "", profileEmail: null, busy: false, now: 0, onBack() {}, onEmail() {}, onSend() {}, onChangeEmail() {}, onCode() {}, onResend() {}, onBrowser() {} };
    host.innerHTML = renderToStaticMarkup(createElement(SignInScreen, { ...base, phase: { step: "email", intent: false, problem: null }, email: "a@b.co" }));
    expect(dirOf("#cloud-add-email")).toBe("ltr");
    host.innerHTML = renderToStaticMarkup(createElement(SignInScreen, { ...base, phase: { step: "code", intent: false, problem: null } as never, email: "a@b.co" }));
    expect(dirOf('[role="group"]')).toBe("ltr");
  });

  it("the SQL editor is code, so its box reads left to right", async () => {
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect());
    await act(async () => root.render(createElement(SqlEditor, { sql: "SELECT 1", onChange: () => {} })));
    expect(dirOf('[data-testid="sql-editor"]')).toBe("ltr");
  });
});
