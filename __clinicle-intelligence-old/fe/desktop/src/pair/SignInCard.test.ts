import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import en from "../locales/en.json";
import type { EnvironmentDescriptor } from "../lib/session";
import { SignInCard, type SignInCardProps } from "./SignInCard";
import { defaultSignInTab, nextTab, signInMethodsOf } from "./sign-in-tabs";
import { waitingNote } from "./SignInProviders";

const all = { password: true, google: true, microsoft: true };
const none = { password: false, google: false, microsoft: false };
const descriptor = (capabilities: Record<string, unknown>) => ({
  environmentId: "e", label: "hetzner-1", platform: "linux", version: "0.1.138",
  capabilities: { remoteSessions: true, selfUpdate: "operator", ...capabilities },
}) as unknown as EnvironmentDescriptor;

const render = (props: Partial<SignInCardProps> = {}) => renderToStaticMarkup(createElement(SignInCard, {
  version: "0.1.138", platform: "linux", methods: all, tab: "password", onTab: () => {}, intro: "Pairing intro", label: "Chrome on Mac",
  codePanel: createElement("form", { "data-code-form": "" }), ...props,
}));

it("opens on the pairing code when the link brought a code or an invited email, or no password is saved; else on the password", () => {
  expect(defaultSignInTab({ initialCode: null, initialEmail: null, methods: all })).toBe("password");
  expect(defaultSignInTab({ initialCode: "ABCD-EFGH-JK23", initialEmail: null, methods: all })).toBe("code");
  expect(defaultSignInTab({ initialCode: null, initialEmail: "ada@example.test", methods: all })).toBe("code");
  expect(defaultSignInTab({ initialCode: null, initialEmail: null, methods: { ...all, password: false } })).toBe("code");
});

it("arrow keys, Home and End move between the two tabs; other keys do nothing", () => {
  expect(nextTab("password", "ArrowRight")).toBe("code");
  expect(nextTab("code", "ArrowRight")).toBe("password");
  expect(nextTab("code", "ArrowLeft")).toBe("password");
  expect(nextTab("password", "ArrowLeft")).toBe("code");
  expect(nextTab("code", "Home")).toBe("password");
  expect(nextTab("password", "End")).toBe("code");
  expect(nextTab("password", "ArrowLeft", true), "right to left, the left arrow goes on").toBe("code");
  expect(nextTab("code", "ArrowRight", true)).toBe("password");
  expect(nextTab("password", "Home", true)).toBe("password");
  expect(nextTab("password", "Enter")).toBeNull();
  expect(nextTab("password", "a")).toBeNull();
});

it("only a server the person runs themselves offers the new sign-in methods", () => {
  expect(signInMethodsOf(descriptor({ signInMethods: all }))).toEqual(all);
  expect(signInMethodsOf(descriptor({}))).toBeNull();
  expect(signInMethodsOf(descriptor({ cloudHome: true }))).toBeNull();
  expect(signInMethodsOf(descriptor({ cloudHome: true, cloudTeam: true, signInMethods: all }))).toBeNull();
  expect(signInMethodsOf(null)).toBeNull();
});

it("says which providers still wait for OAuth credentials, in one note", () => {
  expect(waitingNote(none)).toBe(en["pair.oauthWaitingBoth"]);
  expect(waitingNote({ ...all, google: false })).toBe(en["pair.oauthWaitingOne"].replace("{provider}", "Google"));
  expect(waitingNote({ ...all, microsoft: false })).toBe(en["pair.oauthWaitingOne"].replace("{provider}", "Microsoft"));
  expect(waitingNote(all)).toBeNull();
});

it("lays out the card like the reference: title, version, intro, providers, note, OR, tabs, then the password form", () => {
  const html = render({ methods: { ...all, google: false, microsoft: false } });
  const order = [en["pair.signIn"], "v0.1.138 · linux", en["pair.intro.password"], en["pair.google"], en["pair.microsoft"], en["pair.oauthWaitingBoth"],
    `>${en["pair.or"]}<`, 'role="tablist"', en["pair.username"], 'type="password"'];
  const at = order.map((text) => html.indexOf(text));
  expect(at.every((index) => index >= 0), JSON.stringify(at)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  expect(html.match(/<h1/g)).toHaveLength(1);
  expect(html.match(/<button[^>]*disabled=""[^>]*>[^]*?Continue with/g)).toHaveLength(2);
  expect(html.match(/<svg aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(2);
});

it("builds the two segments as tabs, the selected one in the tab order, each naming its panel", () => {
  const html = render({ tab: "password" });
  expect(html).toContain('aria-selected="true"');
  expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*tabindex="0"[^>]*>Password</);
  expect(html).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*tabindex="-1"[^>]*>Pairing code</);
  expect(html).toMatch(/role="tabpanel"[^>]*aria-labelledby="signin-tab-password"/);
  expect(html).not.toContain("data-code-form");
  expect(render({ tab: "code" })).toContain("data-code-form");
  expect(render({ tab: "code" })).toContain("Pairing intro");
});

it("asks for a username and password the way password managers expect", () => {
  const html = render();
  expect(html).toMatch(/<input[^>]*id="signin-username"[^>]*autoComplete="username"|<input[^>]*autocomplete="username"/i);
  expect(html).toMatch(/autocapitalize="none"/i);
  expect(html).toMatch(/spellcheck="false"/i);
  expect(html).toMatch(/type="password"[^>]*autocomplete="current-password"|autocomplete="current-password"[^>]*type="password"/i);
  expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>.*Sign in<\/button>/);
});

it("with no password saved, the tab says how to make the first account instead of showing fields that cannot work", () => {
  const html = render({ methods: { ...all, password: false } });
  expect(html).toContain(en["serverError.password.noPeople"]);
  expect(html).not.toContain("openmausbot password set");
  expect(html).not.toContain('type="password"');
  expect(html).not.toContain(en["pair.intro.password"]);
});

it("D18: on a clinic server (signInMethods.accounts) the form asks for an email and offers to change a password", () => {
  const html = render({ methods: { ...all, accounts: true } });
  expect(html).toContain(en["pair.accounts.intro"]);
  expect(html).not.toContain(en["pair.intro.password"]);
  expect(html).toMatch(new RegExp(`<label[^>]*for="signin-username"[^>]*>${en["pair.accounts.email"]}</label>`));
  expect(html).toMatch(/id="signin-username"[^>]*autoComplete="username"[^>]*inputMode="email"|inputMode="email"[^>]*autoComplete="username"/i);
  expect(html).toContain(`>${en["passwordChange.link"]}</button>`);
  // Accounts alone are enough for the password tab and the form.
  expect(defaultSignInTab({ initialCode: null, initialEmail: null, methods: { ...none, accounts: true } })).toBe("password");
  expect(render({ methods: { ...none, accounts: true } })).toContain('autoComplete="current-password"');
  const plain = render();
  expect(plain).toContain(en["pair.username"]);
  expect(plain).not.toContain(en["passwordChange.link"]);
  expect(plain).not.toContain('inputMode="email"');
});

it("shows the sign-in problem the server sent back above the provider buttons, and no note when both are ready", () => {
  const html = render({ problem: "Google sign-in was cancelled" });
  expect(html).toMatch(/role="alert"[^>]*>Google sign-in was cancelled</);
  expect(html.indexOf("Google sign-in was cancelled")).toBeLessThan(html.indexOf(en["pair.google"]));
  expect(html).not.toContain("waiting for OAuth");
  expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[^]*?Continue with/);
});
