// @vitest-environment happy-dom
// Part D tests 18 and 19: the clinic sign-in form, the first sign-in with a temporary password, and the signed-out change.
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import en from "@/locales/en.json";
import { pairedDestination } from "../lib/phone-pairing";
import { NEW_PASSWORD_MAX_LENGTH, newPasswordProblem } from "./ChangePasswordForm";
import { PasswordSignIn } from "./PasswordSignIn";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEMPORARY = "Temp-abcdefgh-2026";
const CHOSEN = "my very own password";

type Sent = { path: string; body: Record<string, unknown> };
let host: HTMLDivElement;
let root: Root;
let sent: Sent[];
let answers: Array<[number, Record<string, unknown>]>;
let replace: ReturnType<typeof vi.fn<(url: string | URL) => void>>;

beforeEach(() => {
  sent = [];
  answers = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    sent.push({ path, body: JSON.parse(String(init.body)) });
    const [status, body] = answers.shift() ?? [500, {}];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
  replace = vi.fn<(url: string | URL) => void>();
  vi.spyOn(window.location, "replace").mockImplementation(replace);
  localStorage.clear();
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(PasswordSignIn, { label: "Chrome on Mac", accounts: true })));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const field = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`);
const labelOf = (id: string) => host.querySelector(`label[for="${id}"]`)?.textContent;
function type(id: string, value: string) {
  const input = field(id);
  if (!input) throw new Error(`no #${id}`);
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) ?? null;
async function submit() {
  await act(async () => { host.querySelector("form")!.requestSubmit(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const alertText = () => host.querySelector('[role="alert"]')?.textContent ?? null;
/** No password typed on the page stays in a field, the address or the browser's storage once its request is answered. */
function nothingKept(...passwords: string[]) {
  const values = [...host.querySelectorAll("input")].map((input) => input.value);
  const stored = [localStorage, sessionStorage].flatMap((store) => Object.keys(store).map((key) => store.getItem(key) ?? ""));
  for (const password of passwords) {
    expect(values.filter((value) => value.includes(password)), "a field").toEqual([]);
    expect(stored.filter((value) => value.includes(password)), "storage").toEqual([]);
    expect(location.href).not.toContain(password);
  }
}

async function signInWithTemporary() {
  type("signin-username", " nurse@clinic.example ");
  type("signin-password", TEMPORARY);
  answers.push([409, { error: en["serverError.password.changeRequired"], errorKey: "serverError.password.changeRequired", code: "password_change_required" }]);
  await submit();
}

it("D18: asks for an email; a 409 swaps to the change form with no current-password field", async () => {
  expect(labelOf("signin-username")).toBe(en["pair.accounts.email"]);
  expect(field("signin-username")!.getAttribute("autocomplete")).toBe("username");
  expect(field("signin-username")!.getAttribute("inputmode")).toBe("email");
  // An address reads left to right in an Arabic page too, like the change form's email field.
  expect(field("signin-username")!.getAttribute("dir")).toBe("ltr");
  expect(field("signin-password")!.getAttribute("autocomplete")).toBe("current-password");
  await signInWithTemporary();
  expect(sent).toEqual([{ path: "/api/auth/password", body: { username: "nurse@clinic.example", password: TEMPORARY, label: "Chrome on Mac" } }]);
  expect(host.querySelector("[data-change-password]")).not.toBeNull();
  expect(host.textContent).toContain(en["passwordChange.firstTime"]);
  expect(field("change-current")).toBeNull();
  expect(field("change-email")).toBeNull();
  expect(field("change-next")!.getAttribute("autocomplete")).toBe("new-password");
  expect(field("change-again")!.getAttribute("autocomplete")).toBe("new-password");
  expect(replace).not.toHaveBeenCalled();
});

it("D18: short, mismatched and unchanged new passwords are refused before any request; 200 goes to pairedDestination", async () => {
  await signInWithTemporary();
  sent = [];
  for (const [next, again, sentence] of [
    ["short", "short", en["passwordChange.rule"].replace("{count}", "12")],
    [CHOSEN, `${CHOSEN}!`, en["passwordChange.mismatch"]],
    [TEMPORARY, TEMPORARY, en["passwordChange.same"]],
  ]) {
    type("change-next", next!);
    type("change-again", again!);
    await submit();
    expect(alertText(), sentence).toBe(sentence);
  }
  expect(sent).toEqual([]);

  // The server's own refusal comes in this app's words, through its errorKey, and the new passwords are cleared.
  type("change-next", CHOSEN);
  type("change-again", CHOSEN);
  answers.push([400, { error: "server words", errorKey: "serverError.password.weak", code: "password_weak" }]);
  await submit();
  expect(alertText()).toBe(en["serverError.password.weak"]);
  expect(field("change-next")!.value).toBe("");

  type("change-next", CHOSEN);
  type("change-again", CHOSEN);
  answers.push([200, { session: {} }]);
  await submit();
  expect(sent.at(-1)).toEqual({ path: "/api/auth/password/change", body: { username: "nurse@clinic.example", password: TEMPORARY, newPassword: CHOSEN, label: "Chrome on Mac" } });
  expect(replace).toHaveBeenCalledWith(pairedDestination(location.search));
  nothingKept(TEMPORARY, CHOSEN);
});

it("an expired temporary password says so: on sign-in, and from the change form back on the sign-in form", async () => {
  type("signin-username", "nurse@clinic.example");
  type("signin-password", TEMPORARY);
  answers.push([401, { error: "x", errorKey: "serverError.password.temporaryExpired", code: "temporary_expired" }]);
  await submit();
  expect(alertText()).toBe(en["serverError.password.temporaryExpired"]);
  expect(field("signin-password")!.value).toBe("");
  nothingKept(TEMPORARY);

  await signInWithTemporary();
  type("change-next", CHOSEN);
  type("change-again", CHOSEN);
  answers.push([401, { error: "x", errorKey: "serverError.password.temporaryExpired", code: "temporary_expired" }]);
  await submit();
  expect(host.querySelector("[data-change-password]")).toBeNull();
  expect(alertText()).toBe(en["serverError.password.temporaryExpired"]);
  nothingKept(TEMPORARY, CHOSEN);
});

it("says nobody can sign in yet in the server's words (no_people)", async () => {
  type("signin-username", "owner@clinic.example");
  type("signin-password", "whatever it is");
  answers.push([404, { error: "x", errorKey: "serverError.password.noPeople", code: "no_people" }]);
  await submit();
  expect(alertText()).toBe(en["serverError.password.noPeople"]);
});

it("D19: signed out, Change password asks for email, current, new and again, posts K26's body; 401 shows the server's text; Back returns", async () => {
  await act(async () => { button(en["passwordChange.link"])!.click(); });
  expect(host.textContent).toContain(en["passwordChange.intro"]);
  expect(field("change-email")!.getAttribute("autocomplete")).toBe("username");
  expect(field("change-current")!.getAttribute("autocomplete")).toBe("current-password");
  type("change-email", "nurse@clinic.example");
  type("change-current", "the current password");
  type("change-next", CHOSEN);
  type("change-again", CHOSEN);
  answers.push([401, { error: "x", errorKey: "serverError.password.wrong", code: "password_wrong" }]);
  await submit();
  expect(sent).toEqual([{ path: "/api/auth/password/change", body: { username: "nurse@clinic.example", password: "the current password", newPassword: CHOSEN, label: "Chrome on Mac" } }]);
  expect(alertText()).toBe(en["serverError.password.wrong"]);
  expect(host.querySelector("[data-change-password]")).not.toBeNull();
  nothingKept("the current password", CHOSEN);

  await act(async () => { button(en["passwordChange.back"])!.click(); });
  expect(host.querySelector("[data-change-password]")).toBeNull();
  expect(field("signin-username")).not.toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it("refuses a new password longer than the server takes before sending it", () => {
  const long = "x".repeat(NEW_PASSWORD_MAX_LENGTH + 1);
  expect(newPasswordProblem(long, long, "old-password-123")).toBe(en["serverError.password.weak"]);
  const longest = "x".repeat(NEW_PASSWORD_MAX_LENGTH);
  expect(newPasswordProblem(longest, longest, "old-password-123")).toBeNull();
});
