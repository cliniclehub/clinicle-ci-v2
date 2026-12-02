// Stored password hashes another implementation has to keep verifying, and the edges of what is accepted. The vectors
// were written with node:crypto alone: scrypt over the password's NFC form, 16 salt bytes, 32 key bytes, base64url.
// Lengths are counted in UTF-16 code units, so one astral character counts twice.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { passwordProblem } from "./password-accounts.ts";
import { createPasswordVerifier, parsePasswordHash } from "./password-hash.ts";
import { createPasswordSignIn } from "./password-signin.ts";

type Vector = { name: string; password: string; hash: string };
const vectors = JSON.parse(readFileSync(new URL("./testing/fixtures/password-hash-vectors.json", import.meta.url), "utf8")) as Vector[];
const first = vectors[0]!;
const verifier = createPasswordVerifier({ dummyHash: first.hash });

describe("stored password hashes", () => {
  it.each(vectors)("verifies $name", async ({ password, hash }) => {
    expect(await verifier.verify(password, hash)).toBe(true);
    expect(await verifier.verify(`${password}.`, hash)).toBe(false);
  });

  it("verifies the same text however its accents were typed", async () => {
    for (const { password, hash } of vectors) {
      for (const form of ["NFC", "NFD"] as const) expect(await verifier.verify(password.normalize(form), hash)).toBe(true);
    }
  });

  it("folds nothing else: case, outer spaces and compatibility forms all count", async () => {
    const padded = vectors.find((vector) => vector.password.startsWith(" "))!;
    expect(await verifier.verify(padded.password.trim(), padded.hash)).toBe(false);
    expect(await verifier.verify(first.password.toUpperCase(), first.hash)).toBe(false);
    // A fullwidth "a", which NFKC would turn into a plain one.
    expect(await verifier.verify(first.password.replace("a", String.fromCodePoint(0xff41)), first.hash)).toBe(false);
  });

  const parts = first.hash.split("$");
  const salt = parts[4]!;
  const key = parts[5]!;
  const bytes = (length: number) => Buffer.alloc(length, 0xfb).toString("base64url");
  it.each([
    [`scrypt$14$8$1$${salt}$${key}`, true], [`scrypt$17$1$1$${salt}$${key}`, true],
    // Two digits are enough, a leading zero included.
    [`scrypt$14$08$01$${salt}$${key}`, true],
    [`scrypt$13$8$1$${salt}$${key}`, false], [`scrypt$18$8$1$${salt}$${key}`, false], [`scrypt$014$8$1$${salt}$${key}`, false],
    [`scrypt$14$0$1$${salt}$${key}`, false], [`scrypt$14$9$1$${salt}$${key}`, false],
    [`scrypt$14$8$0$${salt}$${key}`, false], [`scrypt$14$8$2$${salt}$${key}`, false],
    [`scrypt$14$8$1$${bytes(15)}$${key}`, false], [`scrypt$14$8$1$${bytes(17)}$${key}`, false],
    [`scrypt$14$8$1$${salt}$${bytes(31)}`, false], [`scrypt$14$8$1$${salt}$${bytes(33)}`, false],
    [`scrypt$14$8$1$${salt}==$${key}`, false], [`scrypt$14$8$1$${salt}$${Buffer.alloc(32, 0xfb).toString("base64")}`, false],
    [`scrypt$14$8$1$${salt}$${key}$`, false], [`SCRYPT$14$8$1$${salt}$${key}`, false], [` scrypt$14$8$1$${salt}$${key}`, false],
  ])("reads %s: %s", (stored, usable) => {
    expect(parsePasswordHash(stored) !== null).toBe(usable);
  });
});

describe("password checks at once", () => {
  it("run or wait up to 34 by default (two and 32), and refuse the rest as busy", async () => {
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => verifier.verify("a guess", first.hash)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(34);
    expect(results.filter((result) => result.status === "rejected" && result.reason?.code === "busy")).toHaveLength(6);
  });
});

describe("password lengths", () => {
  const astral = (count: number) => String.fromCodePoint(0x1f511).repeat(count);

  it.each([
    ["11 characters", "x".repeat(11), false], ["12 characters", "x".repeat(12), true], ["6 astral characters", astral(6), true],
    ["256 characters", "x".repeat(256), true], ["128 astral characters", astral(128), true],
    ["257 characters", "x".repeat(257), false], ["128 astral characters and one more", `${astral(128)}x`, false],
  ])("judges a new password of %s", (_name, password, accepted) => {
    expect(passwordProblem(password) === null).toBe(accepted);
  });

  it.each([
    ["1024 plain characters", "x".repeat(1024), 1],
    ["512 astral characters", astral(512), 1],
    ["1025 plain characters", "x".repeat(1025), 0],
    ["513 astral characters", astral(513), 0],
  ])("hashes a sign-in attempt of %s only within the limit", async (_name, password, derivations) => {
    let derived = 0;
    const signIn = createPasswordSignIn({
      people: { anyPassword: () => true, byEmail: () => undefined, get: () => undefined, passwordHash: () => undefined, setPassword: () => {} },
      verifier: createPasswordVerifier({ dummyHash: first.hash, onDerive: () => { derived += 1; } }),
    });
    expect(await signIn.check("someone@clinic.example", password)).toEqual({ ok: false, reason: "wrong" });
    expect(derived).toBe(derivations);
  });
});
