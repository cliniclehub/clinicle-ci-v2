import { randomBytes } from "node:crypto";

import { passwordProblem } from "./password-accounts.ts";
import { createPasswordVerifier, hashPassword, PasswordVerifierBusy, type PasswordVerifier } from "./password-hash.ts";
import type { PeopleStore, Person } from "./people-store.ts";

/** Anything longer is refused before it is hashed. */
export const SIGN_IN_PASSWORD_MAX_LENGTH = 1024;

type Refused = "missing" | "wrong" | "busy" | "change_required" | "temporary_expired";
export type PasswordCheck = { ok: true; person: Person } | { ok: false; reason: Refused };
export type PasswordChange = { ok: true; person: Person } | { ok: false; reason: Exclude<Refused, "change_required"> | "weak" | "same" };

export interface PasswordSignIn {
  enabled(): boolean;
  /** By email. A temporary password that matched is not a sign-in: the person chooses a new one first. */
  check(username: string, password: string): Promise<PasswordCheck>;
  /** Signed out: the current password (a temporary one too, unless expired), then the new one. */
  change(username: string, password: string, newPassword: string): Promise<PasswordChange>;
}

type People = Pick<PeopleStore, "anyPassword" | "byEmail" | "get" | "passwordHash" | "setPassword">;

export function createPasswordSignIn(options: {
  people: People;
  dummyHash?: string | Promise<string>;
  verifier?: PasswordVerifier;
  hash?: (password: string) => Promise<string>;
  now?: () => number;
}): PasswordSignIn {
  const { people } = options;
  const now = options.now ?? Date.now;
  const hash = options.hash ?? ((password: string) => hashPassword(password));
  // An unknown email is checked against this, at the cost of a real one.
  const dummy = options.verifier ? null : Promise.resolve(options.dummyHash ?? hashPassword(randomBytes(24).toString("base64url")));
  let verifier: Promise<PasswordVerifier> | null = options.verifier ? Promise.resolve(options.verifier) : null;
  const verify = (password: string, stored: string | undefined) => {
    verifier ??= dummy!.then((dummyHash) => createPasswordVerifier({ dummyHash }));
    return verifier.then((ready) => ready.verify(password, stored));
  };

  /** The person this password belongs to, as they are after the hash ran. */
  const matched = async (rawUsername: string, password: string): Promise<{ ok: true; person: Person } | { ok: false; reason: "missing" | "wrong" | "busy" | "temporary_expired" }> => {
    if (!rawUsername.trim() || !password) return { ok: false, reason: "missing" };
    if (password.length > SIGN_IN_PASSWORD_MAX_LENGTH) return { ok: false, reason: "wrong" };
    const person = people.byEmail(rawUsername);
    const stored = person && person.status === "active" ? people.passwordHash(person.id) : undefined;
    let same: boolean;
    try {
      same = await verify(password, stored);
    } catch (error) {
      if (error instanceof PasswordVerifierBusy) return { ok: false, reason: "busy" };
      throw error;
    }
    if (!same || !person) return { ok: false, reason: "wrong" };
    // The row may have changed while the hash ran: sign in only to the person as they are now.
    const current = people.get(person.id);
    if (!current || current.status !== "active" || people.passwordHash(current.id) !== stored) return { ok: false, reason: "wrong" };
    if (current.mustChangePassword && current.tempPasswordExpiresAt !== null && current.tempPasswordExpiresAt < now()) return { ok: false, reason: "temporary_expired" };
    return { ok: true, person: current };
  };

  return {
    enabled: () => people.anyPassword(),
    async check(username, password) {
      const found = await matched(username, password);
      if (found.ok && found.person.mustChangePassword) return { ok: false, reason: "change_required" };
      return found;
    },
    async change(username, password, newPassword) {
      const found = await matched(username, password);
      if (!found.ok) return found;
      if (passwordProblem(newPassword)) return { ok: false, reason: "weak" };
      if (newPassword === password) return { ok: false, reason: "same" };
      const stored = people.passwordHash(found.person.id);
      const next = await hash(newPassword);
      if (people.passwordHash(found.person.id) !== stored) return { ok: false, reason: "wrong" };
      people.setPassword(found.person.id, next, { mustChange: false });
      const person = people.get(found.person.id);
      return person && person.status === "active" ? { ok: true, person } : { ok: false, reason: "wrong" };
    },
  };
}
