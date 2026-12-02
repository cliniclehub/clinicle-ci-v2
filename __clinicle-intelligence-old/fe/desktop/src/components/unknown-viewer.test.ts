// Spec D test 10 (F2): while the app does not yet know who is looking, it offers no admin control anywhere it used to
// assume an admin. (The Sidebar's + menu: Sidebar.plus-menu.test.ts.)
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ admin: null as boolean | null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: original.initialState, dispatch: vi.fn() }) };
});

const { AdminOnly } = await import("./AdminOnly");
const { ApprovalCard } = await import("./ApprovalCard");
const { mayActOn } = await import("./SharedQueueLine");
const { useMayMoveBots } = await import("./bot-sections");
const { BrowserLogins } = await import("./bot-panel/browser-logins");

const saved: Message = {
  id: "applied-card", role: "bot", kind: "options", at: 1,
  card: {
    title: "Remember", subtitle: "Person: Ada Lovelace — Runs the payroll review.", options: [], answered: "allow", dismissed: true,
    autoApplied: true, requestId: "memory-request", tool: "propose_team_memory",
    teamMemoryRequest: { section: "", entryId: "e", kind: "person", revision: "v1" },
  },
};
const bot = { id: "scout", name: "Scout", threadId: "t", messages: [], tasks: [] } as unknown as Bot;
const drawn = () => ({
  adminOnly: renderToStaticMarkup(createElement(AdminOnly, null, createElement("button", null, "Delete everything"))),
  approval: renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Luna" }, message: saved, threadId: "thread-1" })),
  logins: renderToStaticMarkup(createElement(BrowserLogins, { bot, browserEnabled: true, onOpenBrowser: () => {} })),
});

beforeEach(() => { fixture.admin = null; });

describe("a viewer not known yet", () => {
  it("is offered no admin control: settings, team memory review, stopping others' runs, moving bots, a browser's sign-ins", () => {
    const unknown = drawn();
    fixture.admin = true;
    const admin = drawn();
    expect(admin.adminOnly).toContain("Delete everything");
    expect(unknown.adminOnly).not.toContain("Delete everything");
    expect(admin.approval).toContain(">Undo<");
    expect(unknown.approval).not.toContain(">Undo<");
    expect(admin.logins).not.toBe(unknown.logins);
    fixture.admin = false;
    expect(drawn().logins).toBe(unknown.logins);

    const priya = { id: "p_priya", name: "Priya" };
    expect(mayActOn(priya, "p_tom", null)).toBe(false);
    expect(mayActOn(priya, "p_priya", null)).toBe(true);
    fixture.admin = null;
    expect(useMayMoveBots()).toBe(false);
    fixture.admin = true;
    expect(useMayMoveBots()).toBe(true);
  });
});
