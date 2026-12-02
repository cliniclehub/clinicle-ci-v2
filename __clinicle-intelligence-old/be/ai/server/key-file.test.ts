// BLOCKERS row 42: only a missing key file gets a new key. One that cannot be read, or holds no key, is left as it is
// and refused, since a new one would make everything sealed under the old key unreadable.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { verificationServerEnvironment } from "../../../devops/scripts/agent-app/control-omb.ts";
import { loginPlace } from "../shared/logins.ts";
import { browserEngineEncryptionKey } from "./browser-engine.ts";
import { createEmailService } from "./email/service.ts";
import { EMAIL_FILE, EMAIL_KEY_FILE, EmailStore, type EmailAccount } from "./email/store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { HeldSecrets, LOGINS_FILE, LOGINS_KEY_FILE, LOGINS_REMOVALS_FILE, LOGINS_REMOVALS_SPARE_FILE, MEMBER_SECRETS_FILE, TEAM_READER, VaultStore } from "./vault-store.ts";
import { excludedWorkspaceAuthPath } from "./workspace-backup-policy.ts";

/** The next `times` reads of `path` fail as a busy machine's do. */
const failing = vi.hoisted(() => ({ path: "", times: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) => {
    if (failing.times > 0 && String(path) === failing.path) {
      failing.times -= 1;
      throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    }
    return fs.readFileSync(path, options);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});
const failOnce = (path: string) => Object.assign(failing, { path, times: 1 });

// Obvious fakes only.
const PASSWORD = "fake-Pa55word-kept";
const MEMBER = `p_${"a".repeat(22)}`;
const MAILBOX: EmailAccount = { address: "ops@example.com", username: "ops@example.com", password: "fake-mail-pass-kept", imap: { host: "imap.example.com", port: 993, secure: true }, connectedAt: 1 };

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-key-file-")); warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(() => { failing.times = 0; warn.mockRestore(); rmSync(dir, { recursive: true, force: true }); });

/** The two ways a key file that is there gives no key, and how the owner puts the key back. */
const BROKEN = [
  { how: "holds no key", refusal: /file is damaged/u, break: (path: string) => writeFileSync(path, "not a key\n") },
  { how: "is empty", refusal: /file is damaged/u, break: (path: string) => writeFileSync(path, "") },
  { how: "cannot be read", refusal: /file could not be read/u, break: (path: string) => { rmSync(path); mkdirSync(path); } },
] as const;

const bytes = (path: string) => { try { return readFileSync(path).toString("hex"); } catch { return "a folder"; } };
const repair = (path: string, key: string) => { rmSync(path, { recursive: true, force: true }); writeFileSync(path, key); };

describe.each(BROKEN)("a key file that $how", (broken) => {
  it("keeps the saved logins, says why nothing can be saved, and opens them once it is repaired", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.create({ ...loginPlace("example.com", [], false), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    saver.saveSecret({ name: "Mine", value: "fake-member-secret", source: "card", bots: "all", person: MEMBER });
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    broken.break(keyFile);
    const kept = [keyFile, join(dir, LOGINS_FILE), join(dir, MEMBER_SECRETS_FILE)].map(bytes);

    const store = new VaultStore({ dataDir: dir });
    // Reading never fails a turn or a scrub: it opens nothing, and says so once.
    expect(store.list()).toEqual([]);
    expect(new HeldSecrets(store).scrub("plain text")).toBe("plain text");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(LOGINS_KEY_FILE);
    expect(String(warn.mock.calls[0])).not.toContain(PASSWORD);
    expect(() => store.create({ ...loginPlace("example.org", [], false), username: "bob", password: "fake-other-pass", source: "settings", bots: "all" })).toThrow(broken.refusal);
    expect(() => store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" })).toThrow(broken.refusal);
    expect(() => store.setOnePasswordToken("ops_fake-token")).toThrow(broken.refusal);
    // Deleting a saved login: it is still on disk, so it is not reported gone.
    expect(() => store.remove(id)).toThrow(broken.refusal);
    expect([keyFile, join(dir, LOGINS_FILE), join(dir, MEMBER_SECRETS_FILE)].map(bytes)).toEqual(kept);
    expect(readdirSync(dir).sort()).toEqual([LOGINS_FILE, LOGINS_KEY_FILE, MEMBER_SECRETS_FILE].sort());

    repair(keyFile, key);
    // The same running store: nothing read without the key was kept.
    expect(store.list().map((login) => login.username)).toEqual(["alice"]);
    expect(store.secretValues().sort()).toEqual([PASSWORD, "fake-member-secret"].sort());
    store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    expect(new VaultStore({ dataDir: dir }).listSecrets(TEAM_READER).map((secret) => secret.name)).toEqual(["New"]);
    expect(new VaultStore({ dataDir: dir }).list().map((login) => login.username)).toEqual(["alice"]);
  });

  it.each(["before the server started", "while it runs"])("removes the secrets of a member who left while it was broken %s, once repaired", (when) => {
    const saver = new VaultStore({ dataDir: dir });
    saver.saveSecret({ name: "Team", value: "fake-team-secret", source: "settings", bots: "all" });
    saver.saveSecret({ name: "Mine", value: "fake-member-secret", source: "card", bots: "all", person: MEMBER });
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    const store = new VaultStore({ dataDir: dir });
    if (when === "while it runs") store.list();
    broken.break(keyFile);
    const sealed = bytes(join(dir, MEMBER_SECRETS_FILE));
    // Before the server started nothing of theirs can be read: the caller is told it was not removed yet.
    if (when === "while it runs") expect(store.forgetPerson(MEMBER)).toBe(1);
    else expect(() => store.forgetPerson(MEMBER)).toThrow(broken.refusal);
    expect(bytes(join(dir, MEMBER_SECRETS_FILE))).toBe(sealed);
    expect(JSON.parse(readFileSync(join(dir, LOGINS_REMOVALS_FILE), "utf8"))).toEqual([{ person: MEMBER }]);
    repair(keyFile, key);
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual(["fake-team-secret"]);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual(["fake-team-secret"]);
  });

  it("saves no first login under it, and leaves it as it is", () => {
    const keyFile = join(dir, LOGINS_KEY_FILE);
    writeFileSync(keyFile, "x");
    broken.break(keyFile);
    const before = bytes(keyFile);
    const store = new VaultStore({ dataDir: dir });
    expect(() => store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" })).toThrow(broken.refusal);
    expect(bytes(keyFile)).toBe(before);
    expect(readdirSync(dir)).toEqual([LOGINS_KEY_FILE]);
  });

  it("keeps the saved mailboxes, refuses to save over them, and opens them once it is repaired", () => {
    new EmailStore(dir).put(MAILBOX);
    const keyFile = join(dir, EMAIL_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    broken.break(keyFile);
    const kept = [keyFile, join(dir, EMAIL_FILE)].map(bytes);

    const store = new EmailStore(dir);
    expect(store.list()).toEqual([]);
    expect(store.secretValues()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(EMAIL_KEY_FILE);
    expect(() => store.put({ ...MAILBOX, address: "new@example.com" })).toThrow(broken.refusal);
    // Disconnect: the mailbox is still on disk, so it is not reported gone.
    expect(() => store.remove(MAILBOX.address)).toThrow(broken.refusal);
    expect([keyFile, join(dir, EMAIL_FILE)].map(bytes)).toEqual(kept);

    repair(keyFile, key);
    expect(store.secretValues()).toEqual([MAILBOX.password]);
  });

  it("fails no mail call that only records how it went, when it breaks while the server runs", () => {
    const store = new EmailStore(dir);
    const mailbox = { ...MAILBOX, smtp: { host: "smtp.example.com", port: 465, secure: true } };
    store.put(mailbox);
    const keyFile = join(dir, EMAIL_KEY_FILE);
    broken.break(keyFile);
    const kept = [keyFile, join(dir, EMAIL_FILE)].map(bytes);
    expect(() => store.markProblem(mailbox.address, mailbox.password, "The mail server stopped accepting this password.")).not.toThrow();
    expect(() => store.markSendingProblem(mailbox, "The server refused to send.")).not.toThrow();
    expect(store.secretValues()).toEqual([mailbox.password]);
    expect([keyFile, join(dir, EMAIL_FILE)].map(bytes)).toEqual(kept);
    expect(String(warn.mock.calls.at(-1))).toContain(EMAIL_KEY_FILE);
    // A save the person asked for is still refused.
    expect(() => store.put(mailbox)).toThrow(broken.refusal);
  });

  it.each(["before the server started", "while it runs"])("remembers a removal asked while it was broken %s, and applies it once repaired", (when) => {
    const saver = new VaultStore({ dataDir: dir });
    const secret = (name: string, bots: "all" | string[]) => saver.saveSecret({ name, value: `fake-value-of-${name}`, source: "settings", bots }).id;
    const gone = secret("Gone", "all");
    const shared = secret("Shared", ["bot-gone", "bot-kept"]);
    const only = secret("Only", ["bot-gone"]);
    const kept = secret("Kept", ["bot-kept"]);
    saver.grantMcpKeys("mail", [kept]);
    saver.grantMcpKeys("crm", [kept]);
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    const changed: string[] = [];
    const store = new VaultStore({ dataDir: dir, secretChanged: (id) => changed.push(id) });
    if (when === "while it runs") store.list();
    broken.break(keyFile);
    const sealed = bytes(join(dir, LOGINS_FILE));
    store.forgetMcpServer("mail");
    store.forgetBot("bot-gone");
    store.removeSecret(gone);
    store.forgetMcpServer("mail");
    expect(bytes(join(dir, LOGINS_FILE))).toBe(sealed);
    // The removals file names what goes, once each, and holds no value.
    expect(JSON.parse(readFileSync(join(dir, LOGINS_REMOVALS_FILE), "utf8"))).toEqual([{ server: "mail" }, { bot: "bot-gone" }, { secret: gone }]);
    if (when === "while it runs") {
      expect(store.mcpServerKeys("mail")).toEqual([]);
      expect(store.secret(gone)).toBeNull();
      expect(changed.sort()).toEqual([shared, only, gone].sort());
    }

    repair(keyFile, key);
    // Another store, as after a restart, and the one that was asked.
    for (const reader of when === "while it runs" ? [new VaultStore({ dataDir: dir })] : [store, new VaultStore({ dataDir: dir })]) {
      expect(reader.mcpServerKeys("mail")).toEqual([]);
      expect(reader.mcpServerKeys("crm")).toEqual([kept]);
      expect(reader.listSecrets(TEAM_READER).map((one) => [one.name, one.bots])).toEqual([["Kept", ["bot-kept"]], ["Shared", ["bot-kept"]]]);
    }
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
    // Applied once: the same name granted again afterwards stays.
    store.grantMcpKeys("mail", [kept]);
    expect(new VaultStore({ dataDir: dir }).mcpServerKeys("mail")).toEqual([kept]);
  });

  it("keeps a removal until the saved files open, under no key and a restored one", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    broken.break(keyFile);
    new VaultStore({ dataDir: dir }).removeSecret(id);
    // Moved aside: nothing opens, and what is owed stays owed.
    rmSync(keyFile, { recursive: true, force: true });
    expect(new VaultStore({ dataDir: dir }).listSecrets(TEAM_READER)).toEqual([]);
    expect(readdirSync(dir)).toContain(LOGINS_REMOVALS_FILE);
    repair(keyFile, key);
    expect(new VaultStore({ dataDir: dir }).secret(id)).toBeNull();
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  });

  it("is refused for the browser's saved sign-ins, and left as it is", () => {
    const first = browserEngineEncryptionKey(dir);
    const keyFile = join(dir, "browser-engine-key");
    broken.break(keyFile);
    const before = bytes(keyFile);
    expect(() => browserEngineEncryptionKey(dir)).toThrow(broken.refusal);
    expect(() => browserEngineEncryptionKey(dir)).toThrow(/browser-engine-key/u);
    expect(bytes(keyFile)).toBe(before);
    repair(keyFile, `${first}\n`);
    expect(browserEngineEncryptionKey(dir)).toBe(first);
  });
});

describe("a missing key file", () => {
  it("gets a new key, as before", () => {
    const first = browserEngineEncryptionKey(dir);
    rmSync(join(dir, "browser-engine-key"));
    expect(browserEngineEncryptionKey(dir)).not.toBe(first);
    const store = new VaultStore({ dataDir: dir });
    store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    new EmailStore(dir).put(MAILBOX);
    for (const name of [LOGINS_KEY_FILE, EMAIL_KEY_FILE, "browser-engine-key"]) expect(readFileSync(join(dir, name), "utf8"), name).toMatch(/^[0-9a-f]{64}\n$/u);
  });
});

describe("a key file read that fails once", () => {
  const MEMBER_VALUE = "fake-member-secret";
  const saved = () => {
    const saver = new VaultStore({ dataDir: dir });
    const login = saver.create({ ...loginPlace("example.com", [], false), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    const one = saver.saveSecret({ name: "One", value: "fake-secret-one", source: "settings", bots: ["bot-kept"] });
    saver.saveSecret({ name: "Two", value: "fake-secret-two", source: "settings", bots: "all" });
    saver.saveSecret({ name: "Mine", value: MEMBER_VALUE, source: "card", bots: "all", person: MEMBER });
    saver.setOnePasswordToken("ops_fake-token");
    saver.setOnePasswordGrant("vault-a", ["bot-kept"]);
    saver.setOnePasswordItemGrants({ "vault-a/item-a": ["bot-kept"] });
    saver.grantMcpKeys("mail", [one.id]);
    return { login: login.id, secret: one.id };
  };
  const sealed = () => [LOGINS_FILE, MEMBER_SECRETS_FILE].map((name) => bytes(join(dir, name)));
  const place = loginPlace("example.org", [], false);
  const saves: Array<[string, (store: VaultStore, ids: { login: string; secret: string }) => unknown]> = [
    ["a new login", (store) => store.create({ ...place, username: "bob", password: "fake-other-pass", source: "settings", bots: "all" })],
    ["a changed login", (store, ids) => store.update(ids.login, { password: "fake-other-pass" })],
    ["a deleted login", (store, ids) => store.remove(ids.login)],
    ["a new secret", (store) => store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" })],
    ["an added secret", (store) => store.addSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: [] })],
    ["a received secret", (store) => store.receiveSecret({ id: "moved-1", name: "New", value: "fake-new-secret", source: "settings", bots: "all" })],
    ["a changed secret", (store, ids) => store.updateSecret(ids.secret, { bots: "all" })],
    ["a key grant", (store, ids) => store.grantMcpKeys("crm", [ids.secret])],
    ["a 1Password token", (store) => store.setOnePasswordToken(null)],
    ["a 1Password vault's bots", (store) => store.setOnePasswordGrant("vault-b", [])],
    ["a 1Password item's bots", (store) => store.setOnePasswordItemGrant("vault-a/item-b", [])],
    ["every 1Password item's bots", (store) => store.setOnePasswordItemGrants({ "vault-a/item-b": [] })],
    ["more 1Password items' bots", (store) => store.setOnePasswordItemGrants({ "vault-a/item-b": [] }, true)],
  ];

  it.each(saves)("saves nothing over the saved logins: %s", (_what, save) => {
    const ids = saved();
    const before = sealed();
    const store = new VaultStore({ dataDir: dir });
    failOnce(join(dir, LOGINS_KEY_FILE));
    expect(() => save(store, ids)).toThrow(/logins-key file could not be read/u);
    expect(failing.times).toBe(0);
    expect(sealed()).toEqual(before);
    // The next try, with the file read again, saves beside what was there.
    save(store, ids);
    const after = new VaultStore({ dataDir: dir });
    expect(after.onePasswordGrants()).toMatchObject({ "vault-a": ["bot-kept"] });
    expect(after.secretValues()).toContain("fake-secret-two");
  });

  it("keeps the other 1Password items' bots when some are added", () => {
    saved();
    const store = new VaultStore({ dataDir: dir });
    store.setOnePasswordItemGrants({ "vault-a/item-b": [] }, true);
    expect(new VaultStore({ dataDir: dir }).onePasswordItemGrants()).toEqual({ "vault-a/item-a": ["bot-kept"], "vault-a/item-b": [] });
  });

  it.each([
    ["a deleted secret", (store: VaultStore, ids: { secret: string }) => { store.removeSecret(ids.secret); }],
    ["a deleted bot", (store: VaultStore) => { store.forgetBot("bot-kept"); }],
    ["a deleted server", (store: VaultStore) => { store.forgetMcpServer("mail"); }],
    ["a member who left", (store: VaultStore) => { expect(() => store.forgetPerson(MEMBER)).toThrow(/logins-key file could not be read/u); }],
  ])("owes %s instead of writing, and makes it on the next read", (_what, remove) => {
    const ids = saved();
    const before = sealed();
    const store = new VaultStore({ dataDir: dir });
    failOnce(join(dir, LOGINS_KEY_FILE));
    remove(store, ids);
    expect(sealed()).toEqual(before);
    expect(readdirSync(dir)).toContain(LOGINS_REMOVALS_FILE);
    expect(store.list()).toHaveLength(1);
    expect(sealed()).not.toEqual(before);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  });

  it("saves and removes no mailbox over the saved ones", () => {
    new EmailStore(dir).put(MAILBOX);
    const keyFile = join(dir, EMAIL_KEY_FILE);
    const before = bytes(join(dir, EMAIL_FILE));
    const other = { ...MAILBOX, address: "new@example.com" };
    for (const save of [(store: EmailStore) => store.put(other), (store: EmailStore) => store.remove(MAILBOX.address)]) {
      const store = new EmailStore(dir);
      failOnce(keyFile);
      expect(() => save(store)).toThrow(/email-key file could not be read/u);
      expect(failing.times).toBe(0);
      expect(bytes(join(dir, EMAIL_FILE))).toBe(before);
    }
    const store = new EmailStore(dir);
    failOnce(keyFile);
    expect(store.list()).toEqual([]);
    store.put(other);
    expect(new EmailStore(dir).list().map((account) => account.address)).toEqual([MAILBOX.address, other.address]);
  });

  it("replaces no mailbox with one that moved in", () => {
    new EmailStore(dir).put(MAILBOX);
    const before = bytes(join(dir, EMAIL_FILE));
    const service = createEmailService({ dataDir: dir, publicOnly: false, refusal: null });
    failOnce(join(dir, EMAIL_KEY_FILE));
    expect(() => service.adopt([{ ...MAILBOX, password: "fake-moved-pass" }])).toThrow(/email-key file could not be read/u);
    expect(bytes(join(dir, EMAIL_FILE))).toBe(before);
    expect(service.adopt([{ ...MAILBOX, password: "fake-moved-pass" }])).toEqual({ adopted: 0, kept: 1 });
  });
});

/** Reads of `path` fail until it is made readable again. */
const unreadable = (path: string) => Object.assign(failing, { path, times: Number.POSITIVE_INFINITY });
const readable = () => { failing.times = 0; };
const DAMAGE = [
  { how: "cannot be read", damage: (path: string) => { unreadable(path); return readable; } },
  { how: "cannot be parsed", damage: (path: string) => { const held = readFileSync(path); writeFileSync(path, "[{\"secret\":"); return () => writeFileSync(path, held); } },
] as const;

describe.each(DAMAGE)("a removals file that $how", ({ damage }) => {
  /** Two saved secrets, and the removal of the first still owed (asked while the key file was refused). */
  const owedOne = () => {
    const saver = new VaultStore({ dataDir: dir });
    const gone = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" }).id;
    const other = saver.saveSecret({ name: "Other", value: "fake-value-of-other", source: "settings", bots: "all" }).id;
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    writeFileSync(keyFile, "not a key\n");
    new VaultStore({ dataDir: dir }).removeSecret(gone);
    repair(keyFile, key);
    return { gone, other, keyFile, key, file: join(dir, LOGINS_REMOVALS_FILE) };
  };
  const values = () => new VaultStore({ dataDir: dir }).secretValues();

  it("is neither deleted nor written over by a read or a save, and is made once it can be read", () => {
    const { gone, file } = owedOne();
    const owed = readFileSync(file, "utf8");
    const mend = damage(file);
    // What setting this up said is not counted.
    warn.mockClear();
    const store = new VaultStore({ dataDir: dir });
    store.list();
    store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    store.markUsed(gone);
    expect(readdirSync(dir)).toContain(LOGINS_REMOVALS_FILE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(LOGINS_REMOVALS_FILE);
    mend();
    expect(readFileSync(file, "utf8")).toBe(owed);
    expect(values().sort()).toEqual(["fake-new-secret", "fake-value-of-other"]);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  });

  it("is made by a save once it can be read, never dropped by it", () => {
    const { file } = owedOne();
    const mend = damage(file);
    const store = new VaultStore({ dataDir: dir });
    store.list();
    mend();
    store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    expect(store.secretValues().sort()).toEqual(["fake-new-secret", "fake-value-of-other"]);
    expect(values().sort()).toEqual(["fake-new-secret", "fake-value-of-other"]);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  });

  it("keeps a new removal beside it, and makes both", () => {
    const { other, keyFile, key, file } = owedOne();
    writeFileSync(keyFile, "not a key\n");
    const mend = damage(file);
    new VaultStore({ dataDir: dir }).removeSecret(other);
    new VaultStore({ dataDir: dir }).forgetBot("bot-gone");
    expect(JSON.parse(readFileSync(join(dir, LOGINS_REMOVALS_SPARE_FILE), "utf8"))).toEqual([{ secret: other }, { bot: "bot-gone" }]);
    mend();
    repair(keyFile, key);
    expect(values()).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.startsWith("logins-removals"))).toEqual([]);
  });

  it("says so when neither file can keep a removal", () => {
    const { other, keyFile, file } = owedOne();
    writeFileSync(keyFile, "not a key\n");
    damage(file);
    const spare = join(dir, LOGINS_REMOVALS_SPARE_FILE);
    mkdirSync(spare);
    expect(() => new VaultStore({ dataDir: dir }).removeSecret(other)).toThrow(/this removal was not kept/u);
  });
});

describe("a removal already made in a running Vault, whose key is repaired", () => {
  type Ids = { id: string };
  /** A running store asked to remove something while the key file was refused, then the key put back: the removal is
   * made in memory and still owed on disk. */
  const owedWhileRunning = (remove: (store: VaultStore, ids: Ids) => void) => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    saver.saveSecret({ name: "Mine", value: "fake-member-secret", source: "card", bots: "all", person: MEMBER });
    saver.grantMcpKeys("mail", [id]);
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    const store = new VaultStore({ dataDir: dir });
    store.list();
    writeFileSync(keyFile, "not a key\n");
    remove(store, { id });
    expect(readdirSync(dir)).toContain(LOGINS_REMOVALS_FILE);
    repair(keyFile, key);
    return { store, id };
  };

  it.each<[string, (store: VaultStore, ids: Ids) => void, (store: VaultStore, ids: Ids) => void, (store: VaultStore, ids: Ids) => void]>([
    ["a key granted to a deleted server's name", (store) => store.forgetMcpServer("mail"),
      (store, { id }) => store.grantMcpKeys("mail", [id]),
      (store, { id }) => expect(store.mcpServerKeys("mail")).toEqual([id])],
    ["a secret received under a deleted one's id", (store, { id }) => { store.removeSecret(id); },
      (store, { id }) => { expect(store.receiveSecret({ id, name: "Back", value: "fake-value-back", source: "settings", bots: "all" })).toMatchObject({ id }); },
      (store, { id }) => expect(store.secret(id)).toMatchObject({ value: "fake-value-back" })],
    ["a secret saved for a person who was removed", (store) => { store.forgetPerson(MEMBER); },
      (store) => { store.saveSecret({ name: "Again", value: "fake-member-again", source: "card", bots: "all", person: MEMBER }); },
      (store) => expect(store.secretValues()).toContain("fake-member-again")],
  ])("keeps what is saved afterwards: %s", (_what, remove, save, kept) => {
    const { store, id } = owedWhileRunning(remove);
    save(store, { id });
    kept(store, { id });
    kept(new VaultStore({ dataDir: dir }), { id });
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  });
});

describe.each(DAMAGE)("a removals file that $how until a save", ({ damage }) => {
  it("is made before that save, and takes nothing the save adds", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    writeFileSync(join(dir, LOGINS_REMOVALS_FILE), JSON.stringify([{ secret: id }]));
    const mend = damage(join(dir, LOGINS_REMOVALS_FILE));
    const changed: string[] = [];
    const store = new VaultStore({ dataDir: dir, secretChanged: (one) => changed.push(one) });
    store.list();
    mend();
    expect(store.receiveSecret({ id, name: "Back", value: "fake-value-back", source: "settings", bots: "all" })).toMatchObject({ id });
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual(["fake-value-back"]);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
    // Told once that it went, and once that it came.
    expect(changed).toEqual([id, id]);
  });

  it("reports a deletion asked for just then as made", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    writeFileSync(join(dir, LOGINS_REMOVALS_FILE), JSON.stringify([{ secret: id }]));
    const mend = damage(join(dir, LOGINS_REMOVALS_FILE));
    const store = new VaultStore({ dataDir: dir });
    store.list();
    mend();
    expect(store.removeSecret(id)).toBe(true);
    expect(store.secret(id)).toBeNull();
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual([]);
    expect(store.removeSecret(id)).toBe(false);
  });

  it("is warned about when the Vault, already open, next saves or keeps a removal", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    writeFileSync(join(dir, LOGINS_REMOVALS_FILE), "[]");
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    const open = new VaultStore({ dataDir: dir });
    open.list();
    const mend = damage(join(dir, LOGINS_REMOVALS_FILE));
    expect(warn).not.toHaveBeenCalled();
    open.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(LOGINS_REMOVALS_FILE);
    // A removal kept while the key is refused, by a store that has read nothing.
    writeFileSync(keyFile, "not a key\n");
    warn.mockClear();
    new VaultStore({ dataDir: dir }).removeSecret(id);
    expect(warn.mock.calls.filter((call: unknown[]) => String(call).includes(LOGINS_REMOVALS_SPARE_FILE))).toHaveLength(1);
    repair(keyFile, key);
    mend();
  });
});

it("never backs up either removals file", () => {
  for (const name of [LOGINS_REMOVALS_FILE, LOGINS_REMOVALS_SPARE_FILE]) {
    expect(excludedWorkspaceAuthPath(name)).toBe(true);
    expect(excludedWorkspaceAuthPath(`${name}.12.05a7b3e0-1234.tmp`)).toBe(true);
  }
});

// The server keeps its warnings for @devs reports, redacting each with the stores themselves (recent-log.ts).
describe("a warning that is redacted with the store that says it", () => {
  const redactedWith = (read: () => unknown) => warn.mockImplementation(() => { read(); });
  const brokenKey = (name: string) => writeFileSync(join(dir, name), "not a key\n");
  const garbled = (name: string) => writeFileSync(join(dir, name), "garbled");

  it.each([
    ["a refused key", () => brokenKey(LOGINS_KEY_FILE)],
    ["a logins file that does not open", () => garbled(LOGINS_FILE)],
    ["a members' file that does not open", () => garbled(MEMBER_SECRETS_FILE)],
    ["a removals file that cannot be parsed", () => garbled(LOGINS_REMOVALS_FILE)],
  ])("is said once by the Vault: %s", (_what, damage) => {
    const saver = new VaultStore({ dataDir: dir });
    saver.saveSecret({ name: "Team", value: "fake-team-secret", source: "settings", bots: "all" });
    saver.saveSecret({ name: "Mine", value: "fake-member-secret", source: "card", bots: "all", person: MEMBER });
    damage();
    const store = new VaultStore({ dataDir: dir });
    redactedWith(() => store.secretValues());
    store.list();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("leaves the Vault without a removed secret, read again while it warns", () => {
    const saver = new VaultStore({ dataDir: dir });
    const { id } = saver.saveSecret({ name: "Gone", value: "fake-value-of-gone", source: "settings", bots: "all" });
    garbled(LOGINS_REMOVALS_FILE);
    writeFileSync(join(dir, LOGINS_REMOVALS_SPARE_FILE), JSON.stringify([{ secret: id }]));
    const store = new VaultStore({ dataDir: dir });
    redactedWith(() => store.secretValues());
    expect(store.secretValues()).toEqual([]);
    store.saveSecret({ name: "New", value: "fake-new-secret", source: "settings", bots: "all" });
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual(["fake-new-secret"]);
  });

  it.each([
    ["a refused key", () => brokenKey(EMAIL_KEY_FILE)],
    ["a mailboxes file that does not open", () => garbled(EMAIL_FILE)],
  ])("is said once by the mailboxes: %s", (_what, damage) => {
    new EmailStore(dir).put(MAILBOX);
    damage();
    const store = new EmailStore(dir);
    redactedWith(() => store.secretValues());
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/** The real server on the test's data folder, answering; `stop` ends it. */
async function startServer(config: object) {
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(root, "be/ai/server/index.ts")], {
    cwd: root, env: { ...verificationServerEnvironment(process.env, dir, port), VITEST: "true" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const stop = () => waitForExit(child, { signal: "SIGTERM" });
  try {
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
      try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
    }, { timeout: 30_000, interval: 100 }).toBe(true);
  } catch (error) {
    await stop();
    throw new Error(`the server did not start:\n${output}`, { cause: error });
  }
  return { base, stop };
}

describe("the real server and the saved secrets", () => {
  it.each(["a deleted bot", "a deleted secret"])("starts with a removal still owed, and makes it: %s", async (what) => {
    const first = new VaultStore({ dataDir: dir });
    const { id } = first.saveSecret({ name: "Kept to one bot", value: "fake-one-bot-secret", source: "settings", bots: ["bot-x"] });
    const keyFile = join(dir, LOGINS_KEY_FILE);
    const key = readFileSync(keyFile, "utf8");
    writeFileSync(keyFile, "not a key\n");
    // The removal asked while the key was refused, then the key repaired and the server started.
    if (what === "a deleted bot") new VaultStore({ dataDir: dir }).forgetBot("bot-x");
    else new VaultStore({ dataDir: dir }).removeSecret(id);
    repair(keyFile, key);
    await (await startServer({ instances: { held: { driver: "unknown-fixture-driver", displayName: "Fixture" } } })).stop();
    expect(new VaultStore({ dataDir: dir }).secretValues()).toEqual([]);
    expect(readdirSync(dir)).not.toContain(LOGINS_REMOVALS_FILE);
  }, 60_000);

  it("checks an MCP server again once its key changes", async () => {
    const vault = new VaultStore({ dataDir: dir });
    const { id } = vault.saveSecret({ name: "Mail key", value: "fake-mail-key-one", source: "settings", bots: "all" });
    vault.grantMcpKeys("mail", [id]);
    // A server that never answers: each check of it writes one line.
    const starts = join(dir, "starts.log");
    const fake = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
    const config = {
      instances: { claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: fake } } },
      mcpServers: { mail: { command: process.execPath, args: ["-e", `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "start\\n")`], env: { MAIL_KEY: `vault:${id}` }, enabled: true } },
    };
    // A first start makes the starter bot, so the next one checks the server as it starts.
    await (await startServer(config)).stop();
    rmSync(starts, { force: true });
    const server = await startServer(config);
    const count = () => { try { return readFileSync(starts, "utf8").split("\n").length - 1; } catch { return 0; } };
    try {
      await expect.poll(count, { timeout: 20_000, interval: 100 }).toBe(1);
      const changed = await fetch(`${server.base}/api/vault/secrets/${id}`, {
        method: "PATCH", headers: { origin: server.base, "content-type": "application/json" }, body: JSON.stringify({ value: "fake-mail-key-two" }),
      });
      expect(changed.status).toBe(200);
      await expect.poll(count, { timeout: 20_000, interval: 100 }).toBe(2);
    } finally {
      await server.stop();
    }
  }, 90_000);
});
