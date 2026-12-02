import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseArgs } from "./cli.ts";
import { runPassword, type PasswordIo } from "./cli-password.ts";
import { createPasswordAccounts, PASSWORD_ACCOUNTS_FILE } from "./password-accounts.ts";
import { createPasswordVerifier } from "./password-hash.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-cli-password-")); });
afterEach(async () => { await removeTempDir(dir); });

function io(answers: { passwords?: string[]; username?: string; interactive?: boolean } = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const passwords = [...(answers.passwords ?? [])];
  const asked: string[] = [];
  const value: PasswordIo = {
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
    interactive: answers.interactive ?? true,
    ask: async (question) => { asked.push(question); return answers.username ?? ""; },
    secret: async (question) => { asked.push(question); return passwords.shift() ?? ""; },
    piped: async () => passwords.shift() ?? "",
  };
  return { value, lines, errors, asked };
}

const CHEAP = { logN: 14 } as const;
const store = () => createPasswordAccounts(join(dir, PASSWORD_ACCOUNTS_FILE));

describe("openmausbot password arguments", () => {
  it("parses set, list and remove", () => {
    expect(parseArgs(["password", "set", "her", "--member"], {})).toMatchObject({ command: "password", passwordAction: "set", username: "her", member: true });
    expect(parseArgs(["password", "set"], {})).toMatchObject({ command: "password", passwordAction: "set", member: false });
    expect(parseArgs(["password", "list"], {})).toMatchObject({ command: "password", passwordAction: "list" });
    expect(parseArgs(["password", "remove", "her"], {})).toMatchObject({ command: "password", passwordAction: "remove", username: "her" });
    expect(parseArgs(["password"], {})).toMatchObject({ error: expect.stringContaining("password needs one of") });
    expect(parseArgs(["password", "remove"], {})).toMatchObject({ error: expect.stringContaining("remove USERNAME") });
    expect(parseArgs(["password", "list", "--member"], {})).toMatchObject({ error: expect.stringContaining("--member") });
  });
});

describe("openmausbot password", () => {
  it("saves a password asked for twice without echo, with full access by default", async () => {
    const term = io({ passwords: ["a long enough password", "a long enough password"] });
    expect(await runPassword({ action: "set", username: "Her", member: false, dataDir: dir }, term.value, CHEAP)).toBe(0);
    const saved = store().find("her")!;
    expect(saved.scopes).toEqual(["admin", "client"]);
    expect(await createPasswordVerifier({ dummyHash: saved.hash }).verify("a long enough password", saved.hash)).toBe(true);
    expect(term.lines.join("\n")).toMatch(/her can sign in .*full access/);
  });

  it("asks for the username when none is given, and gives --member chat and approvals only", async () => {
    const term = io({ username: "staff", passwords: ["another long password", "another long password"] });
    expect(await runPassword({ action: "set", member: true, dataDir: dir }, term.value, CHEAP)).toBe(0);
    expect(store().find("staff")?.scopes).toEqual(["client"]);
  });

  it("reads the password from stdin when it is piped", async () => {
    const piped = io({ interactive: false, passwords: ["piped long password"] });
    expect(await runPassword({ action: "set", username: "bot", member: false, dataDir: dir }, piped.value, CHEAP)).toBe(0);
    expect(store().find("bot")).toBeDefined();
    const nameless = io({ interactive: false, passwords: ["piped long password"] });
    expect(await runPassword({ action: "set", member: false, dataDir: dir }, nameless.value, CHEAP)).toBe(2);
  });

  it("refuses a short password, a mismatch and a bad username, saving nothing", async () => {
    for (const [username, passwords] of [["her", ["short", "short"]], ["her", ["a long enough password", "a different password"]], ["has space", ["a long enough password", "a long enough password"]]] as const) {
      const term = io({ passwords: [...passwords] });
      expect(await runPassword({ action: "set", username, member: false, dataDir: dir }, term.value, CHEAP)).toBe(2);
      expect(term.errors.length).toBe(1);
    }
    expect(store().enabled()).toBe(false);
  });

  it("lists and removes accounts", async () => {
    const empty = io();
    expect(await runPassword({ action: "list", member: false, dataDir: dir }, empty.value)).toBe(0);
    expect(empty.lines.join("\n")).toMatch(/no password is saved/);
    store().set({ username: "her", hash: "x", scopes: ["admin", "client"] });
    store().set({ username: "staff", hash: "y", scopes: ["client"] });
    const listed = io();
    await runPassword({ action: "list", member: false, dataDir: dir }, listed.value);
    expect(listed.lines).toEqual([expect.stringMatching(/^her\s+full access$/), expect.stringMatching(/^staff\s+chat and approvals$/)]);
    const removed = io();
    expect(await runPassword({ action: "remove", username: "her", member: false, dataDir: dir }, removed.value)).toBe(0);
    expect(store().find("her")).toBeUndefined();
    expect(await runPassword({ action: "remove", username: "her", member: false, dataDir: dir }, io().value)).toBe(1);
  });
});
