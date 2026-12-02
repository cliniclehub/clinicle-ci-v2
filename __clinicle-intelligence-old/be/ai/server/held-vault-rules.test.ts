// The two rules for what may be saved (DECISIONS 110 and 111): a password or secret of only spaces and quote marks is
// refused by every path that saves one, existing ones keep working and are named to their owner, and an ordinary word is
// warned about, never refused. Every value is made up, and none is in a test's name.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CUSTOM_SECRET_TARGET } from "../shared/credential-request.ts";
import { addHeldSecretScrubber, maskHeld, scrubHeldSecrets } from "../shared/redact.ts";
import { looksLikeOrdinaryWord, onlySpacesAndQuotes } from "../shared/vault.ts";
import { createAudit } from "./agent-platform/audit.ts";
import { openPlatformDb, platformDbPath } from "./agent-platform/db.ts";
import { platformFixture, recordingDriver } from "./agent-platform/platform.testkit.ts";
import { createSqlConnectors, vaultSecrets } from "./agent-platform/sql-connectors.ts";
import { BotLogins } from "./bot-logins.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import type { PasswordIo } from "./cli-password.ts";
import { runSqlServerCli } from "./cli-sqlserver.ts";
import { migrateLegacySqlServerConnections, SQLSERVER_CONNECTIONS_FILE } from "./data/sqlserver.ts";
import type { DiscoverDeps } from "./email/discover.ts";
import { openGuard } from "./email/client.ts";
import { createEmailService } from "./email/service.ts";
import { json, readBody } from "./harness/http.ts";
import { createAgentPlatformHost } from "./host/agent-platform-host.ts";
import { createSecretCards } from "./host/secret-cards.ts";
import { OWNER, platformWorld, recordingWrites, type PlatformWorld } from "./host/agent-platform-world.testkit.ts";
import { heldInText } from "./knowledge-base/answer.ts";
import { heldCutPassages } from "./knowledge-base/held-cuts.ts";
import { OnePasswordLogins, sdkOnePasswordClient } from "./onepassword.ts";
import { PhoneSecretError } from "./phone-secret.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createCloudConnectionRoutes } from "./routes/cloud-connections.ts";
import { createLoginRoutes, parseLoginFields } from "./routes/logins.ts";
import { createSqlServerConnectionRoutes } from "./routes/sqlserver-connections.ts";
import { dispatchRoutes, type RouteHandler } from "./routes/table.ts";
import { createVaultRoutes } from "./routes/vault.ts";
import type { BotRecord, Message } from "./store.ts";
import { fakeOnePasswordSdk } from "./testing/fake-onepassword.ts";
import { userError } from "./user-errors.ts";
import { HeldSecrets, LOGINS_FILE, LOGINS_KEY_FILE, secretForms, TEAM_READER, VaultStore } from "./vault-store.ts";

const REFUSAL = userError("serverError.vault.onlySpacesAndQuotes");
/** Made only of spaces and quote marks: straight, curly, low, angle, corner and full-width ones, and every kind of space. */
const BLANK = [
  "\"\"\"\"", "''''", "  \t  ", " \" ' ", "\u201c\u201d\u2018\u2019", "\u201e\u201a\u201f\u201b", "\u00ab\u00bb\u2039\u203a",
  "\u300c\u300d\u300e\u300f", "\uff02\uff07\uff02\uff07", "\u00a0\u2003\u3000\r\n",
];
/** One that no sentence of the app holds, so finding it in an answer means it was echoed. */
const MARKED = "\u201e\u2039\u300e\u201f\u203a";
/** Read as spaces and quote marks by whoever sees them: the backtick, the acute accent and the modifier apostrophe, which
 * other code reads as quotes, and quote marks with a character that is not seen (a soft hyphen, zero-width characters,
 * the word joiner, a variation selector, a control character) or that only marks another (combining marks). */
const LOOK_ALIKE = [
  "````", "\u00b4\u00b4\u00b4\u00b4", "\u02bc\u02bc\u02bc\u02bc", "`\u00b4\u02bc \"", "``a``".replace("a", "'"),
  ...["\u00ad", "\u200b", "\u200c", "\u200d", "\u2060", "\u2063", "\u180e", "\u3164", "\ufe0f", "\u{e0041}", "\u0001", "\u009f", "\u0301", "\u20e3", "\u093e"].map((extra) => `""${extra}""`),
  "  \u200b  ", "\u0301\"\"\"\"",
];
/** The last two: with nothing a person reads as a space or a quote mark, the rule (DECISIONS 110) does not speak. */
const NOT_BLANK = [
  "a    ", "\"x\"\"", "''.''", "quiet quartz", "....", "\"\"a\u200b\"\"", "e\u0301e\u0301", "``x``", "\u00a8\u00a8\u00a8\u00a8", "\u200b\u200b\u200b\u200b", "\u0301\u0301\u0301\u0301",
];
const GOOD = "fake-good-pass-91";

const dirs: string[] = [];
const servers: Server[] = [];
let world: PlatformWorld | null = null;
afterEach(async () => {
  await world?.close();
  world = null;
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-held-vault-rules-")); dirs.push(dir); return dir; };

/** A Vault saved before the rule: a login and a secret whose values are only spaces and quote marks, beside good ones. */
function oldVault() {
  const dir = freshDir();
  const first = new VaultStore({ dataDir: dir });
  const login = first.create({ site: "example.com", hosts: ["example.com"], exactHost: false, username: "alice", password: GOOD, source: "settings", bots: "all" });
  first.create({ site: "example.org", hosts: ["example.org"], exactHost: false, username: "bob", password: GOOD, source: "settings", bots: "all" });
  const secret = first.saveSecret({ name: "Old key", value: GOOD, source: "settings", bots: "all" });
  first.saveSecret({ name: "Good key", value: GOOD, source: "settings", bots: "all" });
  const own = first.saveSecret({ name: "Ada's key", value: GOOD, source: "card", bots: ["ledger"], person: `p_${"a".repeat(22)}` });
  const key = readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim();
  const rewrite = (name: string, change: (disk: { logins?: Array<{ id: string; password: string }>; secrets?: Array<{ id: string; value: string }> }) => void) => {
    const disk = JSON.parse(decryptBrowserState(readFileSync(join(dir, name)), key));
    change(disk);
    writeFileSync(join(dir, name), encryptBrowserState(JSON.stringify(disk), key));
  };
  rewrite(LOGINS_FILE, (disk) => {
    disk.logins!.find((one) => one.id === login.id)!.password = MARKED;
    disk.secrets!.find((one) => one.id === secret.id)!.value = MARKED;
  });
  rewrite("member-secrets.json.enc", (disk) => { disk.secrets!.find((one) => one.id === own.id)!.value = MARKED; });
  return { dir, store: new VaultStore({ dataDir: dir }), login, secret, own };
}

describe("what counts", () => {
  it("only spaces and quote marks, of any kind, in any mix", () => {
    for (const [index, value] of [...BLANK, MARKED].entries()) expect(onlySpacesAndQuotes(value), `blank ${index}`).toBe(true);
    for (const [index, value] of LOOK_ALIKE.entries()) expect(onlySpacesAndQuotes(value), `look-alike ${index}`).toBe(true);
    // Whitespace that Unicode also calls ignorable or a control character stays whitespace.
    for (const [index, value] of ["\ufeff\ufeff\ufeff\ufeff", "\t\t\t\t", "\u0085\"\""].entries()) expect(onlySpacesAndQuotes(value), `space ${index}`).toBe(true);
    for (const [index, value] of ["", ...NOT_BLANK].entries()) expect(onlySpacesAndQuotes(value), `not blank ${index}`).toBe(false);
  });

  it("an ordinary word: one word made only of 4 to 15 letters, whatever its capitals", () => {
    const words = ["Summer", "summer", "SUMMER", "sUmMeR", "wind", "fifteenletterss", " winter ", "\u00c9l\u00e9phant", "e\u0301le\u0301phant", "\u0645\u0641\u062a\u0627\u062d", "\u092a\u093e\u0938\u0935\u0930\u094d\u0921"];
    for (const [index, value] of words.entries()) expect(looksLikeOrdinaryWord(value), `word ${index}`).toBe(true);
    const others = ["", "abc", "abcdefghijklmnop", "Summer2024", "two words", "sum-mer", "p@ssword", "123456", "Summer!", "sum_mer", "\u0301\u0301\u0301\u0301", ...BLANK];
    for (const [index, value] of others.entries()) expect(looksLikeOrdinaryWord(value), `other ${index}`).toBe(false);
  });
});

describe("masking an ordinary word saved as a password, which the warning does not change", () => {
  // Pins what DECISIONS 111 records: another capitalisation is not masked, and a lower-cased comparison finds only a
  // value saved in lower case in other capitals.
  it("masks it as written only, and finds other capitals by lower-casing a compared text alone", () => {
    const spellings = ["Marigold", "marigold", "MARIGOLD"];
    for (const [index, saved] of spellings.entries()) {
      const store = new VaultStore({ dataDir: freshDir() });
      store.saveSecret({ name: "K", value: saved, source: "settings", bots: "all" });
      const held = new HeldSecrets(store);
      const remove = addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts());
      try {
        for (const [other, written] of spellings.entries()) {
          const text = `a ${written} b`;
          expect(scrubHeldSecrets(text) !== text, `saved ${index}, written ${other}`).toBe(written === saved);
          expect(heldInText(text), `saved ${index}, compared ${other}`).toBe(written === saved || saved === saved.toLowerCase());
        }
      } finally {
        remove();
      }
    }
  });
});

describe("the Vault refuses to save a value of only spaces and quote marks", () => {
  const login = { site: "example.com", hosts: ["example.com"], exactHost: false, username: "alice", source: "settings" as const, bots: "all" as const };

  it("in every way it saves one, and saves nothing", () => {
    const store = new VaultStore({ dataDir: freshDir() });
    const kept = store.create({ ...login, password: GOOD });
    const secret = store.saveSecret({ name: "K", value: GOOD, source: "settings", bots: "all" });
    const before = JSON.stringify([store.list(), store.listSecrets(TEAM_READER), store.secretValues()]);
    for (const value of [...BLANK, MARKED, ...LOOK_ALIKE]) {
      const ways: Array<() => unknown> = [
        () => store.create({ ...login, username: "new", password: value }),
        () => store.create({ ...login, password: value }),
        () => store.update(kept.id, { password: value }),
        () => store.saveSecret({ name: "New", value, source: "card", bots: "all" }),
        () => store.saveSecret({ name: "K", value, source: "settings", bots: "all" }),
        () => store.addSecret({ name: "Added", value, source: "settings", bots: [] }),
        () => store.receiveSecret({ id: "55555555-5555-4555-8555-555555555555", name: "Moved", value, source: "settings", bots: "all" }),
        () => store.updateSecret(secret.id, { value }),
      ];
      for (const [index, way] of ways.entries()) expect(way, `way ${index}`).toThrow(REFUSAL.error);
    }
    expect(JSON.stringify([store.list(), store.listSecrets(TEAM_READER), store.secretValues()])).toBe(before);
    let said: unknown;
    try { store.updateSecret(secret.id, { value: MARKED }); } catch (error) { said = error; }
    expect(said).toMatchObject({ message: REFUSAL.error, errorKey: REFUSAL.errorKey });
    expect(JSON.stringify([String(said), said, (said as Error).stack])).not.toContain(MARKED);
  });

  it("but moves one this server already had, without keeping that it moved it", () => {
    const store = new VaultStore({ dataDir: freshDir() });
    for (const save of [store.saveSecret.bind(store), store.addSecret.bind(store)]) {
      const saved = save({ name: "Old", value: MARKED, source: "settings", bots: [], refOnly: true, moved: true });
      expect(store.secret(saved.id)?.value).toBe(MARKED);
      expect(JSON.stringify([saved, store.secret(saved.id)])).not.toContain("moved");
    }
  });

  it("keeps an existing one working and masked as before, and names it as one to change to whoever may see it", () => {
    const { store, login: weakLogin, secret, own } = oldVault();
    const ada = `p_${"a".repeat(22)}`;
    expect(store.needsChange(TEAM_READER).sort()).toEqual([weakLogin.id, secret.id].sort());
    expect(store.needsChange({ person: ada, team: true }).sort()).toEqual([weakLogin.id, secret.id, own.id].sort());
    expect(store.needsChange({ person: ada, team: false })).toEqual([own.id]);
    expect(store.needsChange({ person: null, team: false })).toEqual([]);
    expect(JSON.stringify([store.list(), store.listSecrets(TEAM_READER)])).not.toContain("needsChange");
    expect(store.usableFor("example.com", "pepper")[0]?.password).toBe(MARKED);
    expect(store.usableSecret("Old key", "pepper", "ref", TEAM_READER)?.value).toBe(MARKED);
    store.markUsed(weakLogin.id);
    store.update(weakLogin.id, { bots: ["pepper"] });
    store.updateSecret(secret.id, { bots: ["pepper"], name: "Old key, renamed" });
    expect(store.secret(secret.id)?.value).toBe(MARKED);
    const held = new HeldSecrets(store);
    expect(held.scrub(`a ${MARKED} b`)).toBe(maskHeld(`a ${MARKED} b`, [{ forms: secretForms(MARKED) }]));
    expect(held.scrub(`a ${MARKED} b`)).not.toContain(MARKED);
    // Changed, it is no longer asked about.
    store.update(weakLogin.id, { password: "fake-better-pass" });
    store.updateSecret(secret.id, { value: "fake-better-key" });
    expect(store.needsChange(TEAM_READER)).toEqual([]);
  });

  it("asks about nothing while nothing is saved", () => {
    expect(new VaultStore({ dataDir: freshDir() }).needsChange(TEAM_READER)).toEqual([]);
  });

  // One saved before the rule took such characters in keeps working, is asked to be changed, and is masked as it is.
  it("keeps one that also has an invisible character or a combining mark, asks to change it, and finds it as it is, also across a cut", () => {
    // A soft hyphen, the zero-width space, non-joiner and joiner, the word joiner and a combining accent.
    for (const [index, extra] of ["\u00ad", "\u200b", "\u200c", "\u200d", "\u2060", "\u0301"].entries()) {
      const value = `""${extra}""`;
      const store = new VaultStore({ dataDir: freshDir() });
      expect(() => store.saveSecret({ name: "K", value, source: "settings", bots: "all" }), `character ${index}`).toThrow(REFUSAL.error);
      const saved = store.saveSecret({ name: "K", value, source: "settings", bots: "all", moved: true });
      expect(store.needsChange(TEAM_READER), `character ${index}`).toEqual([saved.id]);
      const held = new HeldSecrets(store);
      const remove = addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts());
      try {
        expect(heldInText(`a ${value} b`), `character ${index}`).toBe(true);
        expect([...heldCutPassages([`a ""${extra}`, `"" b`])], `character ${index}`).toEqual([0, 1]);
        // A text without that character has only the quote marks left, which are not the held value.
        expect(heldInText(`a """" b`), `character ${index}`).toBe(false);
      } finally {
        remove();
      }
    }
  });
});

async function serve(routes: RouteHandler[]) {
  const answers: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) };
  };
  return { call, answers };
}

async function vaultRoutes(store: VaultStore) {
  const { sdk } = fakeOnePasswordSdk({ token: "ops_fake-rules-token", vaults: {} });
  const onePassword = new OnePasswordLogins({ token: () => null, grants: () => ({}), connect: (token) => sdkOnePasswordClient(sdk, token, "0.0.0") });
  const logins = new BotLogins(store, onePassword).routes(() => true);
  return serve([createLoginRoutes(logins), createVaultRoutes({ logins, secrets: store })]);
}

describe("the Vault and login routes", () => {
  it("refuse it in plain words, with the app's key for them, and never answer with it", async () => {
    const store = new VaultStore({ dataDir: freshDir() });
    const { call, answers } = await vaultRoutes(store);
    const refused = { status: 400, body: REFUSAL };
    const login = (await call("POST", "/api/logins", { site: "example.com", username: "alice", password: GOOD })).body.login;
    const secret = (await call("POST", "/api/vault/secrets", { name: "K", value: GOOD })).body.secret;
    const before = JSON.stringify(store.secretValues());
    for (const value of [MARKED, "\"\"\"\"", ` ${MARKED} `]) {
      expect(await call("POST", "/api/logins", { site: "new.example", password: value })).toEqual(refused);
      expect(await call("PATCH", `/api/logins/${login.id}`, { password: value })).toEqual(refused);
      expect(await call("POST", "/api/vault/secrets", { name: "New", value })).toEqual(refused);
      expect(await call("POST", "/api/vault/secrets", { id: "55555555-5555-4555-8555-555555555555", name: "Moved", value })).toEqual(refused);
      expect(await call("PATCH", `/api/vault/secrets/${secret.id}`, { value })).toEqual(refused);
    }
    // A login's password is not trimmed: spaces alone are refused too.
    expect(await call("POST", "/api/logins", { site: "new.example", password: "      " })).toEqual(refused);
    expect(JSON.stringify(store.secretValues())).toBe(before);
    for (const answer of answers) expect(answer).not.toContain(MARKED);
    // The sign-in card's save reads its fields here too.
    expect(parseLoginFields({ password: MARKED }, { passwordRequired: true })).toEqual({ ok: false, ...REFUSAL });
  });

  it("name the saved ones to change, by id alone, and answer as before when there is none", async () => {
    const clean = new VaultStore({ dataDir: freshDir() });
    clean.saveSecret({ name: "K", value: GOOD, source: "settings", bots: "all" });
    const first = await vaultRoutes(clean);
    expect(Object.keys((await first.call("GET", "/api/vault")).body)).toEqual(["logins", "secrets", "onePassword"]);

    const { store, login, secret } = oldVault();
    const old = await vaultRoutes(store);
    const listed = (await old.call("GET", "/api/vault")).body;
    expect(Object.keys(listed)).toEqual(["logins", "secrets", "onePassword", "changeNeeded"]);
    expect(listed.changeNeeded.sort()).toEqual([login.id, secret.id].sort());
    for (const answer of old.answers) expect(answer).not.toContain(MARKED);
  });

  it("tell a member only about their own", async () => {
    const { store, own } = oldVault();
    const logins = { list: () => [], botExists: () => true, onePassword: {} as never };
    const routes = [createVaultRoutes({ logins, secrets: store, reader: () => ({ person: `p_${"a".repeat(22)}`, team: false }) })];
    expect((await (await serve(routes)).call("GET", "/api/vault")).body.changeNeeded).toEqual([own.id]);
  });
});

function cardFixture(opened = GOOD, email?: Parameters<typeof createSecretCards>[0]["email"]) {
  const dataDir = freshDir();
  const lines: Message[] = [];
  let ids = 0;
  const store = {
    activePath: () => [...lines], messagesFor: () => lines,
    appendMessage: (_threadId: string, message: Omit<Message, "id" | "at">) => { const full = { id: `m${++ids}`, at: Date.now(), ...message } as Message; lines.push(full); return full; },
    patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(lines.find((one) => one.id === id)!, patch),
    botByThread: () => null, groupByThread: () => undefined, onChange: () => () => {},
  };
  const bot = { id: "ledger", name: "Ledger" } as BotRecord;
  const vaultStore = new VaultStore({ dataDir });
  const phone = { value: opened };
  const cards = createSecretCards({
    store: store as never, cfg: {} as never, vaultStore, vaultReader: () => ({ person: null, team: true }),
    botLogins: { credentialConfig: (config) => ({ ...config, onePassword: { connected: false } }), linkedSecret: async () => null },
    phoneSecrets: { provide: async () => {}, open: async () => phone.value } as never,
    phoneSecretSubmissions: { has: () => false, run: async (_card: unknown, _id: string, work: () => Promise<void>) => work() } as never,
    connectorThread: () => ({ bot, group: undefined }), answerCardNode: () => true, followCard: () => {}, dataDir, providerKeysRefused: false,
    layerFolder: () => dataDir, turnVm: () => undefined, ...(email ? { email } : {}),
  });
  const ask = async () => String((await cards.requestCredential(bot, "t1", { label: "Stripe secret key", reason: "For test charges.", delivery: "ref" })).body.messageId);
  const fromPhone = (messageId: string) => {
    const secret = lines.find((one) => one.id === messageId)!.secret!;
    return cards.provideSecretFromPhone({
      version: 1, botId: "ledger", threadId: "t1", messageId, deviceId: "phone-1", keyId: "k".repeat(22), target: CUSTOM_SECRET_TARGET,
      requestKey: secret.requestKey, encapsulatedKey: "e".repeat(87), ciphertext: "c".repeat(64),
    }, "phone-1");
  };
  return { cards, lines, vaultStore, phone, ask, fromPhone };
}

describe("a bot's secure card", () => {
  it("refuses it typed in the app, stays open, and takes a good one after", async () => {
    const one = cardFixture();
    const id = await one.ask();
    expect(one.cards.saveCustomSecret("ledger", "t1", id, MARKED)).toEqual({ status: 400, body: REFUSAL });
    expect(one.vaultStore.listSecrets(TEAM_READER)).toEqual([]);
    expect(one.lines[0]!.secret!.savedAt).toBeUndefined();
    expect(one.cards.saveCustomSecret("ledger", "t1", id, GOOD).status).toBe(200);
  });

  it("refuses it sealed by a phone, and takes a good one after", async () => {
    const one = cardFixture(MARKED);
    const id = await one.ask();
    for (const value of [MARKED, "      "]) {
      one.phone.value = value;
      const refused = await one.fromPhone(id).then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(PhoneSecretError);
      expect(refused).toMatchObject({ status: 400, message: REFUSAL.error });
    }
    expect(one.vaultStore.listSecrets(TEAM_READER)).toEqual([]);
    one.phone.value = GOOD;
    expect(await one.fromPhone(id)).toMatchObject({ provided: true });
  });

  it("still hands over an existing one picked from the Vault", async () => {
    const one = cardFixture();
    const saved = one.vaultStore.saveSecret({ name: "Stripe key", value: MARKED, source: "settings", bots: [], moved: true });
    const id = await one.ask();
    expect((await one.cards.useSavedSecret("ledger", "t1", id, saved.id)).status).toBe(200);
  });
});

const NOWHERE: DiscoverDeps = { fetchText: async () => null, mx: async () => [], srv: async () => [], cname: async () => [], reverse: async () => [] };
const SERVER = { host: "imap.shop.example", port: 993, secure: true };

function mail() {
  const reached: string[] = [];
  const email = createEmailService({ dataDir: freshDir(), publicOnly: false, discover: NOWHERE, guard: openGuard, test: {
    mailbox: (async () => { reached.push("read"); return { messages: 1 }; }) as never,
    sending: (async (login: unknown) => { reached.push(login ? "sign-in" : "reach"); }) as never,
  } });
  return { email, reached };
}
const typed = { address: "me@shop.example", imapHost: "imap.shop.example", smtpHost: "smtp.shop.example", smtpPort: 587 };
const moved = (address: string, password: string, smtpPassword?: string) => ({ address, username: address, password, ...(smtpPassword ? { smtpPassword } : {}), imap: SERVER, connectedAt: 1 });

describe("the mailbox", () => {
  it("refuses it typed as either password, before any server is reached", async () => {
    const { email, reached } = mail();
    const refused = { ok: false, error: REFUSAL.error };
    expect(await email.connect({ ...typed, password: MARKED })).toEqual(refused);
    expect(await email.connect({ ...typed, password: GOOD, smtpPassword: MARKED })).toEqual(refused);
    expect(reached).toEqual([]);
    expect(email.store.list()).toEqual([]);
    expect((await email.connect({ ...typed, password: GOOD })).ok).toBe(true);
    reached.length = 0;
    expect(await email.checkOutgoing("me@shop.example", { smtpPassword: MARKED })).toEqual(refused);
    expect(reached).toEqual([]);
  });

  it("asks for a saved one to be changed, either password, and says nothing of the others", () => {
    const { email } = mail();
    email.store.put(moved("old@shop.example", MARKED));
    email.store.put(moved("sends@shop.example", GOOD, "``\u200b``"));
    email.store.put(moved("good@shop.example", GOOD, GOOD));
    const status = email.status();
    expect(status.accounts.map(({ address, passwordChangeNeeded }) => [address, passwordChangeNeeded])).toEqual([
      ["old@shop.example", true], ["sends@shop.example", true], ["good@shop.example", undefined],
    ]);
    expect(status.accounts[2]).not.toHaveProperty("passwordChangeNeeded");
    for (const value of [MARKED, "``\u200b``", GOOD]) expect(JSON.stringify(status)).not.toContain(value);
  });

  it("keeps using an existing one", async () => {
    const { email, reached } = mail();
    email.store.put(moved("old@shop.example", MARKED));
    expect((await email.checkOutgoing("old@shop.example", { smtpHost: "smtp.shop.example", smtpPort: 587 })).ok).toBe(true);
    expect(reached).toContain("sign-in");
    expect(email.scrub(`x ${MARKED}`)).not.toContain(MARKED);
  });

  it("does not take one moved from another computer, and says so", async () => {
    const { email } = mail();
    email.store.put(moved("here@shop.example", GOOD));
    expect(email.adopt([moved("here@shop.example", MARKED), moved("a@shop.example", MARKED), moved("b@shop.example", GOOD, MARKED), moved("c@shop.example", GOOD)]))
      .toEqual({ adopted: 1, kept: 1, refused: ["a@shop.example", "b@shop.example"] });
    expect(email.store.list().map(({ address }) => address).sort()).toEqual(["c@shop.example", "here@shop.example"]);
    const routes = [createCloudConnectionRoutes({ cloudHome: true, adoptEmail: (accounts: unknown[]) => email.adopt(accounts) } as never)];
    const { call, answers } = await serve(routes);
    expect(await call("PUT", "/api/cloud-connections/email", { accounts: [moved("d@shop.example", MARKED), moved("e@shop.example", GOOD), moved("f@shop.example", "````")] }))
      .toEqual({ status: 400, body: userError("serverError.vault.mailboxesRefused", { addresses: "d@shop.example, f@shop.example" }) });
    expect(answers.at(-1)).toContain("d@shop.example, f@shop.example");
    // The move keeps 300 characters of the reason with its own words in front: every address it names is whole, and the rest are counted.
    const many = Array.from({ length: 9 }, (_, index) => `mailbox-number-${index}@a-rather-long-practice-name.example`);
    const other = mail();
    const second = await serve([createCloudConnectionRoutes({ cloudHome: true, adoptEmail: (accounts: unknown[]) => other.email.adopt(accounts) } as never)]);
    const said = (await second.call("PUT", "/api/cloud-connections/email", { accounts: many.map((address) => moved(address, MARKED)) })).body.error as string;
    expect(`My Cloud said: ${said}`.length).toBeLessThanOrEqual(300);
    expect(said).toContain(`${many[0]}, ${many[1]} (+7)`);
    expect(await call("PUT", "/api/cloud-connections/email", { accounts: [moved("d@shop.example", GOOD)] })).toEqual({ status: 200, body: { adopted: 1, kept: 0 } });
    for (const answer of answers) expect(answer).not.toContain(MARKED);
  });
});

const connection = { name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader" };
const screen = { name: "reporting", server: "sql.clinic.test", database: "Reporting", user: "reader" };

describe("a database connection and a task tool", () => {
  it("refuse it as a new password or an edit's, keep nothing, and leave an edit without one as it was", () => {
    const fixture = platformFixture();
    const admin = fixture.people.admin;
    const before = fixture.secrets.values.size;
    expect(() => fixture.platform.sql.saveConnector({ ...connection, password: MARKED }, admin)).toThrow(expect.objectContaining({ status: 400, message: REFUSAL.error, errorKey: REFUSAL.errorKey }));
    expect(fixture.platform.sql.listConnectors()).toEqual([]);
    const saved = fixture.platform.sql.saveConnector({ ...connection, password: GOOD }, admin);
    expect(() => fixture.platform.sql.saveConnector({ ...connection, password: "    " }, admin, saved.id)).toThrow(REFUSAL.error);
    expect([...fixture.secrets.values.values()].filter((value) => value !== GOOD)).toHaveLength(before);
    expect(fixture.platform.sql.saveConnector({ ...connection, maxRows: 9 }, admin, saved.id).maxRows).toBe(9);
    const tool = { name: "Ticketing", kind: "webhook", url: "https://hooks.clinic.test/p" };
    expect(() => fixture.platform.actions.saveTool({ ...tool, signingSecret: MARKED.repeat(4) }, admin)).toThrow(expect.objectContaining({ status: 400, message: REFUSAL.error, errorKey: REFUSAL.errorKey }));
    expect(fixture.platform.actions.listTools()).toEqual([]);
    fixture.platform.close();
  });

  it("Settings \u2192 Databases answers with the app's words", async () => {
    const fixture = platformFixture({ sqlDriver: recordingDriver() });
    const { call, answers } = await serve([createSqlServerConnectionRoutes({ registry: fixture.platform.sql, principalOf: () => fixture.people.admin })]);
    const refused = { status: 400, body: { ...REFUSAL, field: "password" } };
    expect(await call("POST", "/api/sqlserver-connections", { ...screen, password: MARKED })).toEqual(refused);
    expect((await call("POST", "/api/sqlserver-connections", { ...screen, password: GOOD })).status).toBe(201);
    expect(await call("PUT", "/api/sqlserver-connections/reporting", { ...screen, password: MARKED })).toEqual(refused);
    for (const answer of answers) expect(answer).not.toContain(MARKED);
    fixture.platform.close();
  });

  const io = (piped: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const value: PasswordIo = { log: (line) => out.push(line), error: (line) => err.push(line), interactive: false, ask: async () => "", secret: async () => "", piped: async () => piped };
    return { value, out, err };
  };
  const add = ["add", "clinic", "--server", "sql.clinic.test", "--database", "D", "--user", "u"];

  it("the command line refuses it, saving nothing", async () => {
    const dataDir = freshDir();
    const term = io(MARKED);
    expect(await runSqlServerCli(add, { dataDir, io: term.value })).toBe(1);
    expect(term.err).toEqual([REFUSAL.error]);
    expect(term.out).toEqual([]);
    expect(new VaultStore({ dataDir }).secretValues()).toEqual([]);
  });

  it("the command line saves an ordinary word and warns, without repeating it", async () => {
    const dataDir = freshDir();
    const term = io("Marigold");
    expect(await runSqlServerCli(add, { dataDir, io: term.value })).toBe(0);
    expect(term.out.filter((line) => line.includes("looks like an ordinary word"))).toHaveLength(1);
    expect(term.out.join("\n")).not.toContain("Marigold");
    expect(new VaultStore({ dataDir }).secretValues()).toEqual(["Marigold"]);
    const plain = io(GOOD);
    expect(await runSqlServerCli(add, { dataDir, io: plain.value })).toBe(0);
    expect(plain.out.join("\n")).not.toContain("ordinary word");
    const kept = io("");
    expect(await runSqlServerCli(add, { dataDir, io: kept.value })).toBe(0);
    expect(kept.out.join("\n")).not.toContain("ordinary word");
  });

  it("an old connections file's password moves into the Vault as it is", () => {
    const dataDir = freshDir();
    writeFileSync(join(dataDir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections: [{ name: "clinic", server: "sql.clinic.test", database: "D", user: "u", password: MARKED }] }));
    const platform = openPlatformDb(platformDbPath(dataDir));
    const vault = new VaultStore({ dataDir });
    const registry = createSqlConnectors({ platform, audit: createAudit(platform), secrets: vaultSecrets(vault), driver: recordingDriver(), teams: () => [] });
    const actor = { workspaceId: platform.workspaceId, kind: "system" as const, id: "system:sqlserver-migration", email: null, admin: true };
    expect(migrateLegacySqlServerConnections({ dataDir, registry, actor })).toMatchObject({ migrated: ["clinic"], failed: [] });
    expect(vault.secretValues()).toEqual([MARKED]);
    expect(vault.needsChange(TEAM_READER)).toHaveLength(1);
    platform.close();
  });

  it("while the Python app writes the store, a request's secret is not kept", async () => {
    world = await platformWorld();
    const { app, vault } = world;
    const before = vault.secrets.values.size;
    const creating = { form: "connector", fields: ["password"] } as const;
    expect(app.hostSources.keepSecret(OWNER, creating, "password", MARKED, { ...connection, password: "\u2022" }, "sc_new")).toEqual({ refused: REFUSAL.error });
    expect(app.hostSources.keepSecret(OWNER, { form: "tool", fields: ["signingSecret"] }, "signingSecret", MARKED.repeat(4),
      { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "\u2022" }, "tool_new")).toEqual({ refused: REFUSAL.error });
    expect(vault.secrets.values.size).toBe(before);
  });

  it("the server's own move of an old connections file takes its password as it is, whoever writes the store", async () => {
    world = await platformWorld();
    for (const writer of ["here", "app"] as const) {
      const dir = freshDir();
      const vault = new VaultStore({ dataDir: dir });
      const { writes, ticks } = recordingWrites();
      const host = createAgentPlatformHost({ ...world.hostDeps, ...(writer === "here" ? { dataDir: dir } : {}), vault, writer, writes, ticks, warn: () => {} });
      if (writer === "here") {
        writeFileSync(join(dir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections: [{ name: "clinic", server: "sql.clinic.test", database: "D", user: "u", password: MARKED }] }));
        const actor = { workspaceId: host.platform.workspaceId, kind: "system" as const, id: "system:sqlserver-migration", email: null, admin: true };
        expect(migrateLegacySqlServerConnections({ dataDir: dir, registry: host.platform.sql, actor })).toMatchObject({ migrated: ["clinic"], failed: [] });
      } else {
        expect(vault.secret(host.connectorWrites!.keep("sc_old", { ...connection }, MARKED))?.value).toBe(MARKED);
      }
      expect(vault.secretValues(), writer).toEqual([MARKED]);
      host.platform.close();
    }
  });
});
