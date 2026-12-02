// @vitest-environment happy-dom
// Spec D test 22 (K25): counts, owner, the owner/admin list with Reset password, Make owner only on active admins,
// the audit list, and no link or control that opens a conversation, file or Knowledge Base.
// Platform support spec: each action asks for a written reason in a dialog (10..500 characters after trimming), sends
// `{ personId, reason }` / `{ reason }`, shows the server's refusal in the app's words, and the temporary password card
// has a Copy button.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { loadLocale, setLocale } from "@/lib/i18n";
import { serverErrorText } from "@/lib/server-error";
import { seedViewer } from "@/lib/viewer";
import { en } from "@/locales";
import ar from "@/locales/ar.json";
import { PlatformHome, REASON_MAX, REASON_MIN } from "./PlatformHome";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const overview = {
  version: "9.9.9", startedAt: 1_700_000_000_000, shared: true,
  owner: { id: "u_owner0000000000a", email: "olivia@clinic.example", name: "Olivia", status: "active", lastSignInAt: null },
  admins: [
    { id: "u_admin0000000000a", email: "adam@clinic.example", name: "Adam", status: "active", lastSignInAt: null },
    { id: "u_admin0000000000b", email: "dana@clinic.example", name: "Dana", status: "disabled", lastSignInAt: null },
  ],
  counts: { staff: 11, disabled: 2, departments: 3, bots: 17, conversations: 421 },
  usage: { month: "2026-11", turns: 333 },
};
const audit = { entries: [{ at: "2026-11-17T10:00:00.000Z", category: "people", action: "account.password-reset", target: { kind: "person", id: "x", name: "adam@clinic.example" }, actor: "Support" }], total: 1, retentionDays: 90 };
const REFUSAL = { error: "A reason is needed", errorKey: "serverError.platform.reasonRequired", code: "reason_required" };
const REASON = "Adam is locked out and phoned us";

const calls: Array<{ path: string; method: string; body?: string }> = [];
let refuse = false;
// While set, a POST waits until the test lets it answer (a send in flight).
let holdPost: Promise<void> | null = null;
let root: Root;
beforeEach(() => {
  calls.length = 0;
  refuse = false;
  holdPost = null;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    calls.push({ path, method: init?.method ?? "GET", body: init?.body });
    if (holdPost && init?.method === "POST") await holdPost;
    if (refuse && init?.method === "POST") return { ok: false, status: 400, json: async () => REFUSAL };
    const body = path === "/api/platform/overview" ? overview : path === "/api/platform/audit" ? audit
      : path.endsWith("/password-reset") ? { temporaryPassword: "Temp-Pass-1234", expiresAt: 1_700_600_000_000 } : {};
    return { ok: true, status: 200, json: async () => body };
  }));
  seedViewer({
    kind: "session", id: "s", label: "Chrome", scopes: ["client"], expiresAt: 1, email: "support@clinic.example", role: "platform", platform: true,
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
  } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setLocale("en");
});
const render = async () => { await act(async () => { root.render(createElement(PlatformHome)); }); await act(async () => {}); };
const rowButtons = (id: string) => [...document.querySelectorAll(`[data-platform-person="${id}"] button`)].map((b) => b.textContent);
const rowButton = (id: string, text: string) => [...document.querySelectorAll<HTMLButtonElement>(`[data-platform-person="${id}"] button`)].find((b) => b.textContent === text)!;
const buttonIn = (selector: string, text: string) => [...document.querySelectorAll<HTMLButtonElement>(`${selector} button`)].find((b) => b.textContent === text)!;
const confirmIn = (selector: string) => document.querySelector<HTMLButtonElement>(`${selector} [data-platform-dialog-confirm]`)!;
const type = async (value: string) => {
  const field = document.querySelector<HTMLTextAreaElement>("[data-platform-reason]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it("shows the counts, owner and admins, the audit rows, and reaches only the platform routes", async () => {
  await render();
  const text = document.body.textContent ?? "";
  for (const value of ["9.9.9", "421", "333", "17", "olivia@clinic.example", "adam@clinic.example", "Reset a password", "Support"]) expect(text).toContain(value);
  expect(text).not.toContain("account.password-reset");
  // The audit table scrolls inside its own box, never the page.
  expect(document.querySelector("[data-platform-audit-scroll]")!.className).toContain("overflow-x-auto");
  expect(calls.map((call) => call.path).sort()).toEqual(["/api/licensing/access", "/api/platform/audit", "/api/platform/overview"]);
  expect(document.querySelectorAll("a, [href]").length).toBe(0);
});

it("scrolls in its own box: the app's body never scrolls", async () => {
  await render();
  const page = document.querySelector("[data-platform-home]")!.className.split(" ");
  expect(page).toContain("h-full");
  expect(page).toContain("overflow-y-auto");
});

it("offers Make owner only on active admins and Reset password on the owner and every admin", async () => {
  await render();
  // The Reset label ends in "…" on purpose now: like Make owner, it opens a dialog that asks for a reason.
  expect(rowButtons("u_owner0000000000a")).toEqual(["Reset password…"]);
  expect(rowButtons("u_admin0000000000a")).toEqual(["Make owner…", "Reset password…"]);
  expect(rowButtons("u_admin0000000000b")).toEqual(["Reset password…"]);
});

it("resets a password only after a confirmation, and shows the temporary password once", async () => {
  await render();
  const reset = rowButton("u_admin0000000000a", "Reset password…");
  await act(async () => { reset.click(); });
  expect(calls.some((call) => call.path.endsWith("/password-reset")), "one click signs nobody out").toBe(false);
  const confirm = document.querySelector("[data-platform-confirm-reset]")!;
  expect(confirm.textContent).toContain("Reset Adam's password?");
  // A labelled modal dialog that says plainly what happens.
  expect(confirm.getAttribute("role")).toBe("dialog");
  expect(confirm.getAttribute("aria-modal")).toBe("true");
  expect(document.getElementById(confirm.getAttribute("aria-labelledby")!)?.textContent).toBe("Reset Adam's password?");
  expect(confirm.textContent).toContain(en["platformHome.resetEffect"]);
  expect(confirm.textContent).toContain(en["platformHome.toldEffect"]);
  await act(async () => { buttonIn("[data-platform-confirm-reset]", "Cancel").click(); });
  expect(document.querySelector("[data-platform-confirm-reset]")).toBeNull();
  await act(async () => { reset.click(); });
  await type(REASON);
  await act(async () => { confirmIn("[data-platform-confirm-reset]").click(); });
  const post = calls.find((call) => call.method === "POST" && call.path === "/api/platform/people/u_admin0000000000a/password-reset");
  expect(post).toBeTruthy();
  expect(JSON.parse(post!.body!)).toEqual({ reason: REASON });
  expect(document.querySelector("[data-platform-confirm-reset]")).toBeNull();
  expect(document.querySelector("[data-platform-temporary]")?.textContent).toContain("Temp-Pass-1234");
  await act(async () => { buttonIn("[data-platform-temporary]", "Done").click(); });
  expect(document.body.textContent).not.toContain("Temp-Pass-1234");
});

it("makes an owner only after a confirmation, with the person's id and the reason", async () => {
  await render();
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-platform-person="u_admin0000000000a"] button')!.click(); });
  expect(calls.some((call) => call.path === "/api/platform/owner")).toBe(false);
  expect(document.querySelector("[data-platform-confirm]")!.textContent).toContain("Make Adam the owner?");
  await type(`  ${REASON}\n`);
  await act(async () => { confirmIn("[data-platform-confirm]").click(); });
  const post = calls.find((call) => call.path === "/api/platform/owner")!;
  expect(post.method).toBe("POST");
  expect(JSON.parse(post.body!)).toEqual({ personId: "u_admin0000000000a", reason: REASON });
  expect(document.querySelector("[data-platform-confirm]")).toBeNull();
});

it("keeps Confirm disabled until the trimmed reason is 10 to 500 characters, with a live count", async () => {
  expect([REASON_MIN, REASON_MAX]).toEqual([10, 500]);
  await render();
  await act(async () => { rowButton("u_admin0000000000a", "Reset password…").click(); });
  const confirm = () => confirmIn("[data-platform-confirm-reset]");
  expect(confirm().disabled).toBe(true);
  await type("   too short   ");
  expect(confirm().disabled).toBe(true);
  expect(document.querySelector("[data-platform-reason-count]")!.textContent).toBe("9/500");
  await type("ten chars!");
  expect(confirm().disabled).toBe(false);
  await type("x".repeat(501));
  expect(confirm().disabled).toBe(true);
  await type(`  ${"x".repeat(500)}  `);
  expect(confirm().disabled).toBe(false);
  // Submitting the form while the reason is short sends nothing.
  await type("short");
  await act(async () => { document.querySelector<HTMLFormElement>("[data-platform-confirm-reset] form")!.requestSubmit(); });
  expect(calls.some((call) => call.method === "POST")).toBe(false);
});

it("shows the server's refusal in the app's words and keeps the dialog open", async () => {
  await render();
  refuse = true;
  await act(async () => { rowButton("u_admin0000000000a", "Make owner…").click(); });
  await type(REASON);
  await act(async () => { confirmIn("[data-platform-confirm]").click(); });
  await act(async () => {});
  expect(document.querySelector("[data-platform-confirm]")).not.toBeNull();
  expect(document.querySelector("[data-platform-confirm] [role=alert]")!.textContent).toBe(serverErrorText(REFUSAL, REFUSAL.error));
  expect(document.querySelector("[data-platform-temporary]")).toBeNull();
});

it("closes the dialog on Escape without sending anything", async () => {
  await render();
  await act(async () => { rowButton("u_owner0000000000a", "Reset password…").click(); });
  const dialog = document.querySelector<HTMLElement>("[data-platform-confirm-reset]")!;
  await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector("[data-platform-confirm-reset]")).toBeNull();
  expect(calls.some((call) => call.method === "POST")).toBe(false);
});

it("copies the temporary password and says so", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await render();
  await act(async () => { rowButton("u_admin0000000000a", "Reset password…").click(); });
  await type(REASON);
  await act(async () => { confirmIn("[data-platform-confirm-reset]").click(); });
  const card = document.querySelector("[data-platform-temporary]")!;
  expect(card.querySelector("code")!.getAttribute("dir")).toBe("ltr");
  await act(async () => { buttonIn("[data-platform-temporary]", "Copy").click(); });
  await act(async () => {});
  expect(writeText).toHaveBeenCalledWith("Temp-Pass-1234");
  expect(card.querySelector("[data-platform-copy]")!.textContent).toBe("Copied");
});

it("renders in Arabic from the Arabic pack, the dialog included", async () => {
  await loadLocale("ar");
  await render();
  await act(async () => { rowButton("u_admin0000000000a", ar["platformHome.resetPassword"]).click(); });
  const text = document.body.textContent ?? "";
  for (const key of ["platformHome.title", "platformHome.overview", "platformHome.people", "platformHome.audit", "platformHome.reason", "platformHome.toldEffect", "platformHome.resetEffect"] as const) {
    expect(text, key).toContain(ar[key]);
    expect(text, key).not.toContain(en[key]);
  }
});

it("keeps focus inside the dialog while sending and puts it back in the reason after a refusal", async () => {
  await render();
  refuse = true;
  let answer!: () => void;
  holdPost = new Promise<void>((resolve) => { answer = resolve; });
  await act(async () => { rowButton("u_admin0000000000a", "Make owner…").click(); });
  await type(REASON);
  const dialog = document.querySelector<HTMLElement>("[data-platform-confirm]")!;
  const confirm = confirmIn("[data-platform-confirm]");
  confirm.focus();
  await act(async () => { confirm.click(); });
  // Sending: nothing that may hold focus is disabled (a browser would drop focus to <body>, outside the trap).
  const field = document.querySelector<HTMLTextAreaElement>("[data-platform-reason]")!;
  expect(field.disabled).toBe(false);
  expect(field.readOnly).toBe(true);
  expect(confirm.disabled).toBe(false);
  expect(confirm.getAttribute("aria-disabled")).toBe("true");
  expect([...dialog.querySelectorAll("button")].every((button) => !button.disabled)).toBe(true);
  expect(dialog.contains(document.activeElement)).toBe(true);
  // Escape and a second click do nothing while it sends.
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await act(async () => { confirm.click(); });
  expect(document.querySelector("[data-platform-confirm]")).not.toBeNull();
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  await act(async () => { answer(); });
  await act(async () => {});
  expect(document.querySelector("[data-platform-confirm] [role=alert]")).not.toBeNull();
  expect(document.activeElement).toBe(field);
  expect(field.readOnly).toBe(false);
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector("[data-platform-confirm]")).toBeNull();
});

it("keeps Confirm disabled, and says why, for a reason with control or direction characters the server refuses", async () => {
  await render();
  await act(async () => { rowButton("u_admin0000000000a", "Reset password…").click(); });
  const confirm = () => confirmIn("[data-platform-confirm-reset]");
  const warning = () => document.querySelector("[data-platform-reason-invalid]");
  for (const bad of [`${REASON}\u0000`, `${REASON}\u0007`, `${REASON}\u007f`, `${REASON}\u202e`, `${REASON}\u2066x\u2069`, `${REASON}\u202a`]) {
    await type(bad);
    expect(confirm().disabled, JSON.stringify(bad)).toBe(true);
    expect(warning()?.textContent).toBe(en["platformHome.reasonInvisible"]);
  }
  // Tabs, newlines and carriage returns are fine.
  await type(`${REASON}\n\tsecond line\r\n`);
  expect(confirm().disabled).toBe(false);
  expect(warning()).toBeNull();
});
