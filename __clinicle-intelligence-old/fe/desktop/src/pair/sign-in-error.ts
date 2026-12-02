import { t } from "../lib/i18n";
import type { LocaleKey } from "../locales";

const ERROR_PARAM = "signin_error";
const PROVIDER_PARAM = "provider";

const PROVIDER_NAMES: Readonly<Record<string, string>> = { google: "Google", microsoft: "Microsoft" };

const CODE_KEYS: Readonly<Record<string, LocaleKey>> = {
  "oauth.notSetUp": "serverError.oauth.notSetUp",
  "oauth.cancelled": "serverError.oauth.cancelled",
  "oauth.expired": "serverError.oauth.expired",
  "oauth.failed": "serverError.oauth.failed",
  "oauth.unverified": "serverError.oauth.unverified",
  "oauth.notAllowed": "serverError.email.notAllowed",
  "signIn.tooMany": "serverError.signIn.tooManyShort",
};

/** The line for a failed Google or Microsoft sign-in the server redirected back with. Only known codes and providers
 * are read, so nothing written into the address can reach the page as text. */
export function signInErrorFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  const code = params.get(ERROR_PARAM) ?? "";
  const provider = params.get(PROVIDER_PARAM) ?? "";
  if (!Object.hasOwn(CODE_KEYS, code) || !Object.hasOwn(PROVIDER_NAMES, provider)) return null;
  return t(CODE_KEYS[code]!, { provider: PROVIDER_NAMES[provider]! });
}

export function signInErrorFromLocation(): string | null {
  return typeof location !== "undefined" && typeof location.search === "string" ? signInErrorFromSearch(location.search) : null;
}

/** Takes the two parameters off the address bar, so a reload or a shared link does not repeat the line. */
export function dropSignInErrorFromLocation(): void {
  if (typeof location === "undefined" || typeof location.search !== "string" || typeof history === "undefined") return;
  const params = new URLSearchParams(location.search);
  if (!params.has(ERROR_PARAM) && !params.has(PROVIDER_PARAM)) return;
  params.delete(ERROR_PARAM);
  params.delete(PROVIDER_PARAM);
  const search = params.toString();
  history.replaceState(null, "", location.pathname + (search ? `?${search}` : "") + (location.hash ?? ""));
}
