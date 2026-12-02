import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPasswordVerifier, hashPassword, type PasswordVerifier } from "./password-hash.ts";
import { createPasswordSignIn, type PasswordSignIn } from "./password-signin.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "./people-store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const CHEAP = { logN: 14 } as const;
const PASSWORD = "a long enough password";
let dir: string;
let clock: number;
let people: PeopleStore;
let stored: Array<string | undefined>;
let signIn: PasswordSignIn;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-password-signin-"));
  clock = 10_000;
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock });
  stored = [];
  const real = createPasswordVerifier({ dummyHash: await hashPassword("nobody has this password", CHEAP) });
  const verifier: PasswordVerifier = { verify: (password, hash) => { stored.push(hash); return real.verify(password, hash); } };
  signIn = createPasswordSignIn({ people, verifier, hash: (password) => hashPassword(password, CHEAP), now: () => clock });
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const person = async (email: string, role: "owner" | "admin" | "staff" | "platform", options: { password?: string | null; mustChange?: boolean; tempExpiresAt?: number } = {}) => {
  const password = options.password === undefined ? PASSWORD : options.password;
  return people.create({ email, role, ...(password === null ? {} : { passwordHash: await hashPassword(password, CHEAP) }), mustChange: options.mustChange, tempExpiresAt: options.tempExpiresAt });
};

describe("password sign-in by email", () => {
  it("is on once any active person has a password", async () => {
    expect(signIn.enabled()).toBe(false);
    await person("nopass@clinic.example", "staff", { password: null });
    expect(signIn.enabled()).toBe(false);
    const ada = await person("ada@clinic.example", "staff");
    expect(signIn.enabled()).toBe(true);
    people.update(ada.id, { status: "disabled" });
    expect(signIn.enabled()).toBe(false);
  });

  it("signs in the person by their email, whatever its case", async () => {
    const ada = await person("ada@clinic.example", "admin");
    const checked = await signIn.check("  ADA@clinic.example ", PASSWORD);
    expect(checked).toMatchObject({ ok: true, person: { id: ada.id, email: "ada@clinic.example", role: "admin" } });
  });

  it("checks an unknown email, a disabled person and one without a password against the dummy hash, and says wrong", async () => {
    const off = await person("off@clinic.example", "staff");
    people.update(off.id, { status: "disabled" });
    await person("nopass@clinic.example", "staff", { password: null });
    await person("support@clinicle.example", "platform");
    for (const email of ["nobody@clinic.example", "off@clinic.example", "nopass@clinic.example"]) {
      stored = [];
      expect(await signIn.check(email, PASSWORD)).toEqual({ ok: false, reason: "wrong" });
      expect(stored).toEqual([undefined]);
    }
    stored = [];
    expect(await signIn.check("support@clinicle.example", "not the password")).toEqual({ ok: false, reason: "wrong" });
    expect(stored).toHaveLength(1);
    expect(await signIn.check("support@clinicle.example", PASSWORD)).toMatchObject({ ok: true, person: { role: "platform" } });
  });

  it("asks for a new password after a matching temporary one, and refuses an expired one, only once it matched", async () => {
    await person("new@clinic.example", "staff", { mustChange: true, tempExpiresAt: 20_000 });
    expect(await signIn.check("new@clinic.example", "not the password")).toEqual({ ok: false, reason: "wrong" });
    expect(await signIn.check("new@clinic.example", PASSWORD)).toEqual({ ok: false, reason: "change_required" });
    clock = 20_001;
    expect(await signIn.check("new@clinic.example", "not the password")).toEqual({ ok: false, reason: "wrong" });
    expect(await signIn.check("new@clinic.example", PASSWORD)).toEqual({ ok: false, reason: "temporary_expired" });
  });

  it("refuses a missing field, and an oversized password before hashing it", async () => {
    await person("ada@clinic.example", "staff");
    expect(await signIn.check(" ", PASSWORD)).toEqual({ ok: false, reason: "missing" });
    expect(await signIn.check("ada@clinic.example", "")).toEqual({ ok: false, reason: "missing" });
    stored = [];
    expect(await signIn.check("ada@clinic.example", "x".repeat(1025))).toEqual({ ok: false, reason: "wrong" });
    expect(stored).toEqual([]);
  });

  it("signs in only to the account as it is after the hash ran", async () => {
    const ada = await person("ada@clinic.example", "staff");
    const verify = vi.fn(async (password: string, hash: string | undefined) => {
      people.update(ada.id, { status: "disabled" });
      return hash !== undefined && password === PASSWORD;
    });
    const racing = createPasswordSignIn({ people, verifier: { verify }, now: () => clock });
    expect(await racing.check("ada@clinic.example", PASSWORD)).toEqual({ ok: false, reason: "wrong" });
  });
});

describe("choosing a new password", () => {
  it("takes the current password, refuses a weak or unchanged one, then saves it and clears the temporary flag", async () => {
    const ada = await person("ada@clinic.example", "staff", { mustChange: true, tempExpiresAt: 20_000 });
    expect(await signIn.change("ada@clinic.example", "not the password", "a brand new password")).toEqual({ ok: false, reason: "wrong" });
    expect(await signIn.change("ada@clinic.example", PASSWORD, "short")).toEqual({ ok: false, reason: "weak" });
    expect(await signIn.change("ada@clinic.example", PASSWORD, "x".repeat(257))).toEqual({ ok: false, reason: "weak" });
    expect(await signIn.change("ada@clinic.example", PASSWORD, PASSWORD)).toEqual({ ok: false, reason: "same" });
    clock = 15_000;
    expect(await signIn.change("ada@clinic.example", PASSWORD, "a brand new password")).toMatchObject({ ok: true, person: { id: ada.id, mustChangePassword: false, tempPasswordExpiresAt: null, sessionsValidAfter: 15_000 } });
    expect(await signIn.check("ada@clinic.example", "a brand new password")).toMatchObject({ ok: true });
    expect(await signIn.check("ada@clinic.example", PASSWORD)).toEqual({ ok: false, reason: "wrong" });
  });

  it("refuses an expired temporary password", async () => {
    await person("ada@clinic.example", "staff", { mustChange: true, tempExpiresAt: 20_000 });
    clock = 30_000;
    expect(await signIn.change("ada@clinic.example", PASSWORD, "a brand new password")).toEqual({ ok: false, reason: "temporary_expired" });
  });
});
