import { afterEach, expect, it, vi } from "vitest";

import en from "../locales/en.json";
import { dropSignInErrorFromLocation, signInErrorFromSearch } from "./sign-in-error";

afterEach(() => vi.unstubAllGlobals());

const read = (code: string, provider = "google") => signInErrorFromSearch(`?signin_error=${encodeURIComponent(code)}&provider=${provider}`);

it("names the provider in each sign-in problem the server sends back", () => {
  expect(read("oauth.notSetUp")).toBe(en["serverError.oauth.notSetUp"].replace("{provider}", "Google"));
  expect(read("oauth.cancelled", "microsoft")).toBe(en["serverError.oauth.cancelled"].replace("{provider}", "Microsoft"));
  expect(read("oauth.expired")).toBe(en["serverError.oauth.expired"]);
  expect(read("oauth.failed", "microsoft")).toBe(en["serverError.oauth.failed"].replace("{provider}", "Microsoft"));
  expect(read("oauth.unverified")).toBe(en["serverError.oauth.unverified"].replace("{provider}", "Google"));
});

it("says who may sign in, and to wait after too many tries, in the lines the other sign-ins use", () => {
  expect(read("oauth.notAllowed")).toBe(en["serverError.email.notAllowed"]);
  expect(read("signIn.tooMany", "microsoft")).toBe(en["serverError.signIn.tooManyShort"]);
});

it("shows nothing for a code or provider it does not know, and never shows text from the address", () => {
  expect(read("oauth.somethingNew")).toBeNull();
  expect(read("oauth.failed", "github")).toBeNull();
  expect(signInErrorFromSearch("?signin_error=oauth.failed")).toBeNull();
  expect(read("Your account is locked, call 555-0100")).toBeNull();
  expect(read("serverError.email.notAllowed")).toBeNull();
  expect(read("oauth.failed", "google<script>")).toBeNull();
  expect(signInErrorFromSearch("")).toBeNull();
  expect(signInErrorFromSearch("?email=a%40b.test")).toBeNull();
});

it("takes the two parameters off the address bar and keeps everything else", () => {
  const replaceState = vi.fn();
  vi.stubGlobal("history", { replaceState });
  vi.stubGlobal("location", { pathname: "/pair", search: "?signin_error=oauth.failed&provider=google&next=%2Fx", hash: "#h" });
  dropSignInErrorFromLocation();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/pair?next=%2Fx#h");
  replaceState.mockClear();
  vi.stubGlobal("location", { pathname: "/pair", search: "?next=%2Fx", hash: "" });
  dropSignInErrorFromLocation();
  expect(replaceState).not.toHaveBeenCalled();
});
