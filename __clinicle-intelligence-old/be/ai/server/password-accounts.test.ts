import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPasswordAccounts, endStalePasswordSessions, normalizeUsername, passwordProblem, PASSWORD_ACCOUNTS_FILE, passwordUserId } from "./password-accounts.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-password-accounts-")); });
afterEach(async () => { await removeTempDir(dir); });

describe("usernames and passwords", () => {
  it("trims and lowercases a username of 1-64 allowed characters", () => {
    expect(normalizeUsername("  Her.Name@Example-1_x ")).toBe("her.name@example-1_x");
    expect(normalizeUsername("")).toBeNull();
    expect(normalizeUsername("a".repeat(65))).toBeNull();
    expect(normalizeUsername("has space")).toBeNull();
    expect(normalizeUsername("semi;colon")).toBeNull();
  });

  it("wants 12-256 characters in a new password", () => {
    expect(passwordProblem("short")).toMatch(/12/);
    expect(passwordProblem("x".repeat(257))).toMatch(/256/);
    expect(passwordProblem("twelve chars")).toBeNull();
  });
});

describe("the account store", () => {
  it("writes atomically, owner-only, and lists accounts without their hashes", () => {
    const file = join(dir, PASSWORD_ACCOUNTS_FILE);
    const store = createPasswordAccounts(file, { now: () => 1000 });
    expect(store.enabled()).toBe(false);
    store.set({ username: "Her", hash: "scrypt$hash", scopes: ["admin", "client"] });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, accounts: [{ username: "her", hash: "scrypt$hash", scopes: ["admin", "client"], updatedAt: 1000 }] });
    expect(store.list()).toEqual([{ username: "her", scopes: ["admin", "client"], updatedAt: 1000 }]);
    expect(store.enabled()).toBe(true);
    expect(store.remove("HER")).toBe(true);
    expect(store.remove("her")).toBe(false);
    expect(store.enabled()).toBe(false);
  });

  it("picks up a change another process made, without a restart", () => {
    const file = join(dir, PASSWORD_ACCOUNTS_FILE);
    const server = createPasswordAccounts(file);
    expect(server.find("her")).toBeUndefined();
    createPasswordAccounts(file, { now: () => 5 }).set({ username: "her", hash: "scrypt$one", scopes: ["client"] });
    expect(server.find("her")?.hash).toBe("scrypt$one");
    writeFileSync(file, JSON.stringify({ version: 1, accounts: [{ username: "her", hash: "scrypt$two", scopes: ["client"], updatedAt: 9 }] }));
    expect(server.find("her")?.hash).toBe("scrypt$two");
  });

  it("treats an unreadable file as no accounts, and refuses to overwrite it from the CLI", () => {
    const file = join(dir, PASSWORD_ACCOUNTS_FILE);
    writeFileSync(file, "{ not json");
    const store = createPasswordAccounts(file);
    expect(store.enabled()).toBe(false);
    expect(() => store.set({ username: "her", hash: "scrypt$x", scopes: ["client"] })).toThrow(/could not be read/);
    writeFileSync(file, JSON.stringify({ version: 1, accounts: [{ username: "Not Valid", hash: "x", scopes: ["client"], updatedAt: 1 }] }));
    expect(store.enabled()).toBe(false);
  });
});

describe("sessions of a changed account", () => {
  it("end when the account is removed or its password is set again, and only those", () => {
    let clock = 1_000;
    const file = join(dir, PASSWORD_ACCOUNTS_FILE);
    const store = createPasswordAccounts(file, { now: () => clock });
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
    store.set({ username: "her", hash: "scrypt$a", scopes: ["admin", "client"] });
    store.set({ username: "him", hash: "scrypt$b", scopes: ["client"] });
    clock = 2_000;
    const hers = sessions.issue({ label: "a", scopes: ["admin", "client"], userId: passwordUserId("her") });
    const his = sessions.issue({ label: "b", scopes: ["client"], userId: passwordUserId("him") });
    const paired = sessions.issue({ label: "c", scopes: ["admin", "client"] });
    expect(endStalePasswordSessions(store, sessions)).toBe(0);

    clock = 3_000;
    store.set({ username: "her", hash: "scrypt$new", scopes: ["admin", "client"] });
    expect(endStalePasswordSessions(store, sessions)).toBe(1);
    expect(sessions.authenticate(hers.token)).toBeNull();
    expect(sessions.authenticate(his.token)).not.toBeNull();

    store.remove("him");
    expect(endStalePasswordSessions(store, sessions)).toBe(1);
    expect(sessions.authenticate(his.token)).toBeNull();
    expect(sessions.authenticate(paired.token)).not.toBeNull();
    sessions.close();
  });
});
