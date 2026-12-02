// @vitest-environment happy-dom
// The approvals panel says why an approved action was not sent (DECISIONS 109): the part that held a saved value, and
// never that part itself.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionView } from "../../../../../be/ai/shared/agent-platform";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ actions: [] as unknown[] }));
vi.mock("@/state/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/api")>(),
  api: async (path: string) => (path.endsWith("/runs") ? { runs: [] } : { actions: fixture.actions }),
}));

const { RunsTab } = await import("./ActivityTabs");

const action = (id: string, over: Partial<ActionView>): ActionView => ({ id, runId: null, stepId: null, toolId: "t", toolName: `Tool ${id}`, status: "failed",
  summary: `Summary ${id}`, requestedBy: "alice@clinic.test", decidedBy: "alice@clinic.test", createdAt: 0, ...over });

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async (...actions: ActionView[]) => {
  fixture.actions = actions;
  flushSync(() => root.render(createElement(RunsTab)));
  await settle();
  return host.querySelector<HTMLElement>("[data-testid=\"approvals\"]")!;
};

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("an action refused for holding a saved value", () => {
  it.each([
    ["title", "Not sent: the action's title contains a saved password or other secret."],
    ["detail", "Not sent: the action's details contain a saved password or other secret."],
    ["data", "Not sent: the action's data contains a saved password or other secret."],
    ["tool", "Not sent: the task tool's name contains a saved password or other secret."],
    ["requester", "Not sent: the requester's name contains a saved password or other secret."],
    ["id", "Not sent: the action's id contains a saved password or other secret."],
    ["request", "Not sent: the action's request contains a saved password or other secret."],
  ] as const)("says why in the approvals panel (%s)", async (heldField, words) => {
    const panel = await show(action("a1", { heldField }));
    expect(panel.textContent).toContain(words);
    // The named part's own text is not shown; where the whole request held the value, none of its texts is.
    const shown = (text: string, part: string) => expect([text, panel.textContent!.includes(text)]).toEqual([text, heldField !== part && heldField !== "request"]);
    shown("Summary a1", "title");
    shown("Tool a1", "tool");
    shown("alice@clinic.test", "requester");
    // No separator is left standing beside a hidden name.
    expect([...panel.querySelectorAll("li span")].map((span) => span.textContent!.trim()).filter((text) => text.startsWith("·") || text.endsWith("·"))).toEqual([]);
    expect([...panel.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Refresh"]);
  });

  it("lists no other finished action there", async () => {
    const panel = await show(action("a2", {}), action("a3", { status: "done" }), action("a4", { status: "rejected" }));
    expect(panel.textContent).not.toMatch(/Summary|Not sent/);
    expect(panel.textContent).toContain("Nothing is waiting for approval.");
  });
});
