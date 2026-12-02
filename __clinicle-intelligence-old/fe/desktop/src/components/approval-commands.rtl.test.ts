// @vitest-environment happy-dom
// In Arabic the page reads right to left, but a command, a path, a URL or a tool name in an approval reads left to
// right: each element that shows one says dir="ltr" itself (never dir="auto"), so its order never depends on the
// sentence around it or on the first letter it happens to start with.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ rules: [] as Array<{ id: string; command: string; cwd: string; providerInstanceId: string }> }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { instances: [] }, dispatch: vi.fn() }),
  api: async () => ({ rules: fixture.rules, context: { providerInstanceId: "claude", cwd: "/work" }, supported: false }),
}));

import { loadLocale, setLocale } from "@/lib/i18n";
import { ApprovalCard } from "./ApprovalCard";
import { CommandAllowlistDialog } from "./CommandAllowlistDialog";
import { pendingApprovals, PendingApprovalPanel } from "./PendingApproval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
beforeAll(async () => { await loadLocale("ar"); });
afterAll(() => { setLocale("en"); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host?.remove(); });

async function mount(element: ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
}
const click = async (element: Element | null) => { expect(element).toBeTruthy(); await act(async () => (element as HTMLElement).click()); };
/** The element's direction and its whole text. */
const shown = (element: Element | null) => [element?.getAttribute("dir"), element?.textContent];

const card = (extra: Partial<NonNullable<Message["card"]>>): Message => ({
  id: "card", role: "bot", kind: "options", at: 1,
  card: { title: "Approval needed", subtitle: "", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", ...extra },
});
const modelRequest = {
  version: 1 as const, requestId: "m", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
  createdAt: 1, reason: "asked", selection: { instanceId: "codex", model: "gpt-fixture" }, before: { instanceId: "claude", model: "sonnet" },
};

describe("approval surfaces in Arabic", () => {
  it("the page is Arabic, right to left", () => {
    expect([document.documentElement.lang, document.documentElement.dir]).toEqual(["ar", "rtl"]);
  });

  it.each([
    ["a shell command", "Bash", "cd /"],
    ["a shell command that starts with a flag", "Bash", "--force rm x"],
    ["a file write", "Write", "/home/me/notes/plan.md"],
    ["a fetch", "WebFetch", "https://example.com/a?b=1"],
  ])("shows %s left to right, as a chip and opened, once answered", async (_kind, tool, subtitle) => {
    await mount(createElement(ApprovalCard, { message: card({ tool, subtitle, answered: "allow" }) }));
    const chip = host.querySelector("[role='group'] button[aria-expanded]");
    expect(shown(chip)).toEqual(["ltr", subtitle]);
    await click(chip);
    expect(shown(host.querySelector("pre"))).toEqual(["ltr", subtitle]);
  });

  it("shows a proposal's tool name and its details left to right", async () => {
    await mount(createElement(ApprovalCard, { message: card({ tool: "update_model", subtitle: "--force rm x", modelRequest }) }));
    expect(shown(host.querySelector("span.font-mono"))).toEqual(["ltr", "update_model"]);
    expect(shown(host.querySelector("pre"))).toEqual(["ltr", "--force rm x"]);
  });

  it("shows what was applied left to right once opened", async () => {
    await mount(createElement(ApprovalCard, { message: card({ tool: "update_model", subtitle: "cd /", modelRequest, autoApplied: true, answered: "allow" }) }));
    await click(host.querySelector("button[aria-expanded]"));
    expect(shown(host.querySelector("pre"))).toEqual(["ltr", "cd /"]);
  });

  it("shows the waiting approval's details left to right", async () => {
    const pending = pendingApprovals([card({ tool: "update_model", subtitle: "--force rm x", modelRequest })])[0]!;
    await mount(createElement(PendingApprovalPanel, { pending, count: 1, index: 0 }));
    await click(host.querySelector("button[aria-expanded]"));
    expect(shown(host.querySelector("pre"))).toEqual(["ltr", "--force rm x"]);
  });

  it("lists remembered commands and their folders left to right", async () => {
    fixture.rules = [{ id: "rule-1", command: "--force rm x", cwd: "/work/project", providerInstanceId: "claude" }];
    await mount(createElement(CommandAllowlistDialog, { botId: "bot-1", botName: "Scout", onClose: () => {} }));
    const row = document.body.querySelector("li")!;
    expect(shown(row.querySelector("pre"))).toEqual(["ltr", "--force rm x"]);
    expect(shown(row.querySelector("p.font-mono"))).toEqual(["ltr", "/work/project"]);
  });

  it("never lets the first letter decide: no command element says dir=\"auto\"", async () => {
    await mount(createElement("div", null,
      createElement(ApprovalCard, { message: card({ subtitle: "cd /", answered: "deny" }) }),
      createElement(ApprovalCard, { message: card({ tool: "update_model", subtitle: "cd /", modelRequest }) })));
    for (const element of host.querySelectorAll("pre, .font-mono")) expect(element.getAttribute("dir"), element.outerHTML).toBe("ltr");
  });
});
