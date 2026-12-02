// @vitest-environment happy-dom
// K30: Settings → Data → Conversations, a read-only table for the owner and admins of a clinic server. Bot · Started by ·
// Started · Last activity, a filter by bot and by person, "Load more" by `next`, and no way into a conversation.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({
  urls: [] as string[],
  answer: (_url: URL): unknown => ({ conversations: [], next: null }),
  refusal: null as null | { status: number; message: string },
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string) => {
      server.urls.push(path);
      if (server.refusal) throw new actual.ApiError(server.refusal.message, server.refusal.status);
      return server.answer(new URL(path, "http://x"));
    }),
  };
});
const { ClinicConversationsSection } = await import("./ClinicConversationsSection");

const row = (n: number, over: Record<string, unknown> = {}) => ({
  threadId: `t${n}`, botId: n % 2 ? "b1" : "b2", botName: n % 2 ? "Reception" : "Billing",
  starter: n === 3 ? null : { email: n % 2 ? "ada@clinic.example" : "bob@clinic.example", name: n % 2 ? "Ada" : "Bob" },
  createdAt: 1_700_000_000_000 + n, lastActivityAt: 1_700_000_100_000 - n * 1000, ...over,
});

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async () => { flushSync(() => root.render(createElement(ClinicConversationsSection))); await settle(); };
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-clinic-conversation]")];
const pick = async (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};

beforeEach(() => {
  setLocale("en");
  server.urls.length = 0;
  server.refusal = null;
  server.answer = () => ({ conversations: [row(1), row(2), row(3)], next: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("lists the conversations: bot, who started it, when, last activity; nobody's are named so; no link into any", async () => {
  await show();
  expect(server.urls[0]).toMatch(/^\/api\/clinic\/conversations\?/);
  expect(host.textContent).toContain("Conversations");
  expect(host.textContent).toContain("Nobody but the people in a conversation can read it.");
  for (const heading of ["Bot", "Started by", "Started", "Last activity"]) expect(host.textContent).toContain(heading);
  expect(rows()).toHaveLength(3);
  expect(rows()[0]!.textContent).toContain("Reception");
  expect(rows()[0]!.textContent).toContain("Ada");
  expect(rows()[2]!.textContent).toContain("Nobody (from before accounts)");
  expect(host.querySelector("a, [role='link'], button[data-open-conversation]")).toBeNull();
  expect(host.textContent).not.toContain("t1");
  expect(host.querySelector("[data-clinic-conversations-more]")).toBeNull();
});

it("filters by bot and by person (from what the list shows) and asks the server again", async () => {
  await show();
  const bot = host.querySelector<HTMLSelectElement>('[data-clinic-filter="bot"]')!;
  expect([...bot.options].map((option) => option.textContent)).toEqual(["All bots", "Billing", "Reception"]);
  await pick(bot, "b1");
  expect(server.urls.at(-1)).toContain("botId=b1");
  const person = host.querySelector<HTMLSelectElement>('[data-clinic-filter="starter"]')!;
  expect([...person.options].map((option) => option.value)).toEqual(["", "ada@clinic.example", "bob@clinic.example"]);
  await pick(person, "ada@clinic.example");
  expect(server.urls.at(-1)).toContain("botId=b1");
  expect(server.urls.at(-1)).toContain("starter=ada%40clinic.example");
});

it("loads more by `next`, appending to the rows and dropping the button at the end", async () => {
  server.answer = (url) => url.searchParams.get("before") ? { conversations: [row(4), row(5)], next: null } : { conversations: [row(1), row(2)], next: 1_700_000_098_000 };
  await show();
  expect(rows()).toHaveLength(2);
  host.querySelector<HTMLButtonElement>("[data-clinic-conversations-more]")!.click();
  await settle();
  expect(server.urls.at(-1)).toContain("before=1700000098000");
  expect(rows()).toHaveLength(4);
  expect(host.querySelector("[data-clinic-conversations-more]")).toBeNull();
});

it("shows the server's refusal as an alert and says so when there are none", async () => {
  server.answer = () => ({ conversations: [], next: null });
  await show();
  expect(host.textContent).toContain("No conversations yet.");
  server.refusal = { status: 403, message: "forbidden: only the clinic's owner and admins see this list" };
  await show();
  flushSync(() => root.unmount());
  root = createRoot(host);
  await show();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("only the clinic's owner and admins");
});
