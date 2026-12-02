import { inlineArrowKey } from "../lib/direction";
import type { EnvironmentDescriptor, SignInMethods } from "../lib/session";

export type SignInTab = "password" | "code";

const TABS: readonly SignInTab[] = ["password", "code"];

/** Absent on the Cloud, a team's Cloud, a hosted workspace and older servers: their page stays the pairing form. */
export function signInMethodsOf(environment: EnvironmentDescriptor | null): SignInMethods | null {
  const capabilities = environment?.capabilities;
  if (!capabilities || capabilities.cloudHome || capabilities.cloudTeam) return null;
  return capabilities.signInMethods ?? null;
}

/** A link that brought a code or an invited email came for the pairing tab; so does a server with no password saved. */
export function defaultSignInTab({ initialCode, initialEmail, methods }: { initialCode: string | null; initialEmail: string | null; methods: SignInMethods }): SignInTab {
  return initialCode || initialEmail || !(methods.password || methods.accounts) ? "code" : "password";
}

/** The tab a key moves to in the tab list (arrows wrap; Home and End go to the ends), or null for any other key. */
export function nextTab(current: SignInTab, key: string, rtl = false): SignInTab | null {
  const index = TABS.indexOf(current);
  key = inlineArrowKey(key, rtl);
  if (key === "ArrowRight") return TABS[(index + 1) % TABS.length]!;
  if (key === "ArrowLeft") return TABS[(index - 1 + TABS.length) % TABS.length]!;
  if (key === "Home") return TABS[0]!;
  if (key === "End") return TABS[TABS.length - 1]!;
  return null;
}

export const SIGN_IN_TABS = TABS;
