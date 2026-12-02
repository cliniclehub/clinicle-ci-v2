import { describe, expect, it } from "vitest";

import { createPasswordVerifier, hashPassword, parsePasswordHash, PASSWORD_HASH_DEFAULTS } from "./password-hash.ts";

const CHEAP = { logN: 14 } as const;

describe("password hashes", () => {
  it("round-trips, stores its parameters, and never repeats a salt", async () => {
    const one = await hashPassword("correct horse battery", CHEAP);
    const two = await hashPassword("correct horse battery", CHEAP);
    expect(one).toMatch(/^scrypt\$14\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(one).not.toBe(two);
    const verifier = createPasswordVerifier({ dummyHash: one });
    expect(await verifier.verify("correct horse battery", one)).toBe(true);
    expect(await verifier.verify("correct horse batterz", one)).toBe(false);
  });

  it("uses N=2^17, r=8, p=1 by default", () => {
    expect(PASSWORD_HASH_DEFAULTS).toEqual({ logN: 17, r: 8, p: 1 });
  });

  it("refuses parameters a tampered file could use to make one request allocate gigabytes", async () => {
    const good = await hashPassword("correct horse battery", CHEAP);
    const [, , , , salt, key] = good.split("$");
    for (const tampered of [
      `scrypt$24$8$1$${salt}$${key}`,
      `scrypt$14$64$1$${salt}$${key}`,
      `scrypt$14$8$16$${salt}$${key}`,
      `scrypt$4$8$1$${salt}$${key}`,
      `scrypt$14$8$1$${salt}$${key}AAAA`,
      `scrypt$14$8$1$AA$${key}`,
      `bcrypt$14$8$1$${salt}$${key}`,
      "",
    ]) {
      expect(parsePasswordHash(tampered), tampered).toBeNull();
    }
    const verifier = createPasswordVerifier({ dummyHash: good });
    expect(await verifier.verify("correct horse battery", `scrypt$24$8$1$${salt}$${key}`)).toBe(false);
  });

  it("checks an unknown account against the dummy hash, at the same cost as a wrong password", async () => {
    const dummy = await hashPassword("not anybody's password", CHEAP);
    const seen: string[] = [];
    const verifier = createPasswordVerifier({ dummyHash: dummy, onDerive: (stored) => seen.push(stored) });
    expect(await verifier.verify("anything at all", undefined)).toBe(false);
    expect(seen).toEqual([dummy]);
  });

  it("runs only a few derivations at once and refuses when too many are waiting", async () => {
    const dummy = await hashPassword("not anybody's password", CHEAP);
    let running = 0;
    let most = 0;
    const verifier = createPasswordVerifier({
      dummyHash: dummy, concurrency: 2, maxWaiting: 3,
      onDerive: () => { running += 1; most = Math.max(most, running); },
      onDerived: () => { running -= 1; },
    });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => verifier.verify("guess", dummy)));
    expect(most).toBeLessThanOrEqual(2);
    expect(results.filter((r) => r.status === "rejected").length).toBe(3);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason?.code === "busy")).toBe(true);
  });
});
