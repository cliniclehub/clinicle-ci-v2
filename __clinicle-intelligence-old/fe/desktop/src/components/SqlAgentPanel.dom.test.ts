// @vitest-environment happy-dom
// A reader's SQL agent panel: the department rule's refusal (409 data_department) reads as a calm notice in the app's
// words, not a raw error, and it never takes the agent away from the person (no access change).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlAgentSummary } from "../../../../be/ai/shared/agent-platform";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ask = vi.hoisted(() => vi.fn());
vi.mock("./bot-builder/api", async (original) => ({ ...await original<typeof import("./bot-builder/api")>(), platformApi: { ask } }));
vi.mock("./DesktopCapabilities", async (original) => ({ ...await original<typeof import("./DesktopCapabilities")>(), useCaptionChrome: () => ({ dragProps: {} }) }));

const { SqlAgentPanel } = await import("./SqlAgentPanel");
const { ApiError } = await import("@/state/api");
const { t } = await import("@/lib/i18n");
const { serverErrorText } = await import("@/lib/server-error");

const agent = { id: "bot_1", name: "Finance reader", description: "" } as SqlAgentSummary;
let host: HTMLElement;
let root: Root;
const changed = vi.fn();
beforeEach(() => { ask.mockReset(); changed.mockReset(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function askOnce() {
  await act(async () => root.render(createElement(SqlAgentPanel, { agent, onAccessChanged: changed })));
  const input = host.querySelector<HTMLInputElement>("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "How much did we bill?");
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await act(async () => { await Promise.resolve(); });
}

describe("SqlAgentPanel department refusal", () => {
  it("shows the department rule in the app's words, calmly, and keeps the person's access", async () => {
    ask.mockRejectedValue(new ApiError("raw server text", 409, { code: "data_department", errorKey: "serverError.data.department", error: "raw server text" }));
    await askOnce();
    const notice = host.querySelector("[data-sql-agent-department]")!;
    expect(notice).toBeTruthy();
    // Through the server's errorKey (its own wording once the key exists), else the app's fallback sentence.
    expect(notice.textContent).toBe(serverErrorText({ errorKey: "serverError.data.department" }, t("sqlAgent.department")));
    expect(notice.textContent).not.toContain("raw server text");
    expect(notice.getAttribute("role")).toBe("status");
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("any other failure keeps the generic message", async () => {
    ask.mockRejectedValue(new ApiError("boom", 500, {}));
    await askOnce();
    expect(host.querySelector("[role=alert]")!.textContent).toBe(t("sqlAgent.failed"));
    expect(host.querySelector("[data-sql-agent-department]")).toBeNull();
  });

  it("a 409 that is not the department rule is not worded as one", async () => {
    ask.mockRejectedValue(new ApiError("busy", 409, { code: "other" }));
    await askOnce();
    expect(host.querySelector("[data-sql-agent-department]")).toBeNull();
  });
});
