// The writes' prelude: what the Python app's forward will run before a write's body
// is read is exactly what the TypeScript route answers before it reads the body (or, for a DELETE, before it writes),
// for every write and every caller; and the store's write questions for the app (`write`).
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createKnowledgeStore, nameKey, type KnowledgeStore } from "../knowledge-base/store.ts";
import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotKnowledge } from "./bot-knowledge.ts";
import type { RouteContext } from "./table.ts";

const OWNER = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] } as unknown as RequestAuth;
const NO_STORE = "private, no-store";
const ID = "a".repeat(64);
/** What the route would do next, once nothing refuses the write: read its body, or (a DELETE) write the store. */
const WENT_ON = Object.assign(new Error("went on"), { status: 499 });

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-prelude-")); });
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const WRITES: ReadonlyArray<[string, string]> = [
  ["PUT", "/api/bots/b1/knowledge/enabled"],
  ["POST", "/api/bots/b1/knowledge"],
  ["PATCH", `/api/bots/b1/knowledge/${ID}`],
  ["DELETE", `/api/bots/b1/knowledge/${ID}`],
  ["DELETE", "/api/bots/b1/knowledge/damaged"],
];

interface Caller { label: string; exists?: boolean; level: BotAccessLevel; switches: boolean; manages?: boolean; store?: "off" | "newer" | "folder" | "damaged" }
const CALLERS: Caller[] = [
  { label: "the owner", level: "edit", switches: true },
  { label: "a guest", level: "view", switches: false },
  { label: "someone who may chat", level: "chat", switches: false },
  { label: "an editor who may not switch", level: "edit", switches: false },
  { label: "a switcher who may not edit", level: "view", switches: true },
  { label: "a manager of its department", level: "none", switches: false, manages: true },
  { label: "anyone, for an agent that is gone", exists: false, level: "edit", switches: true },
  { label: "the owner, switched off", level: "edit", switches: true, store: "off" },
  { label: "a guest, switched off", level: "view", switches: false, store: "off" },
  { label: "the owner, a newer store", level: "edit", switches: true, store: "newer" },
  { label: "the owner, a folder for the file", level: "edit", switches: true, store: "folder" },
  { label: "the owner, a damaged file", level: "edit", switches: true, store: "damaged" },
];

function storeFor(caller: Caller): KnowledgeStore {
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice." });
  const file = join(dataDir, "knowledge-base", "b1.json");
  if (caller.store === "off") knowledge.setEnabled("b1", false);
  if (caller.store === "newer") writeFileSync(file, JSON.stringify({ version: 3, documents: [] }));
  if (caller.store === "folder") { rmSync(file); mkdirSync(file); }
  if (caller.store === "damaged") writeFileSync(file, "{ torn");
  return knowledge;
}

function response() {
  const headers = new Map<string, string>();
  const res = Object.assign(new EventEmitter(), { setHeader: (name: string, value: string) => { headers.set(name, value); } });
  return { res, headers };
}

/** One write by `caller`: the TypeScript route up to its body (or a DELETE's write), and the prelude. */
async function both(caller: Caller, method: string, path: string) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const run = async (prelude: boolean) => {
    rmSync(join(dataDir, "knowledge-base"), { recursive: true, force: true });
    const store = storeFor(caller);
    // A DELETE goes on to the store's write: stopped there.
    const knowledge = { ...store, remove: () => { throw WENT_ON; }, clearDamaged: () => { throw WENT_ON; } } as KnowledgeStore;
    const created = createBotKnowledge({
      knowledge, exists: (id) => id === "b1" && caller.exists !== false, levelOf: () => caller.level, sharedWorkspace: true, writer: () => null,
      canSwitch: () => caller.switches, managesKnowledge: () => caller.manages === true,
    });
    const { res, headers } = response();
    let reply: { status: number; body: unknown } | undefined;
    const url = new URL(`http://x${path}`);
    const readBody = vi.fn(async () => { throw WENT_ON; });
    const ctx = {
      req: {} as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method, auth: OWNER,
      json: ((_res: unknown, status: number, payload: unknown) => { reply = { status, body: payload }; }) as RouteContext["json"],
      readBody: readBody as unknown as RouteContext["readBody"],
    };
    let wentOn: boolean;
    if (prelude) {
      wentOn = await created.writePrelude(ctx);
      expect(readBody, "the prelude never reads the body").not.toHaveBeenCalled();
    } else {
      wentOn = await created.routes(ctx).then(() => false, (error: unknown) => {
        if (error !== WENT_ON) throw error;
        return true;
      });
    }
    // A damaged file the route's read set aside, the prelude's sets aside too: named for the time, so masked.
    const files = readdirSync(join(dataDir, "knowledge-base")).map((name) => name.replace(/\.damaged-\d{15}-[\da-f]{8}\.json$/u, ".damaged-<now>.json")).sort();
    return { wentOn, reply: wentOn ? undefined : reply, cache: headers.get("cache-control"), files };
  };
  return { route: await run(false), prelude: await run(true) };
}

describe("the writes' prelude", () => {
  it("answers every caller of every write as the TypeScript route answers before it reads the body, and goes on exactly where it goes on", async () => {
    const outcomes = new Set<string>();
    for (const [method, path] of WRITES) {
      for (const caller of CALLERS) {
        const { route, prelude } = await both(caller, method, path);
        expect(prelude, `${method} ${path} by ${caller.label}`).toEqual(route);
        expect(prelude.cache).toBe(NO_STORE);
        outcomes.add(prelude.wentOn ? "went on" : String(prelude.reply?.status));
      }
    }
    expect([...outcomes].sort()).toEqual(["403", "404", "409", "503", "went on"]);
  });

  it("checks the switch only for an upload, and reads the store for nothing else", async () => {
    const off: Caller = { label: "off", level: "edit", switches: true, store: "off" };
    const answers = await Promise.all(WRITES.map(async ([method, path]) => [`${method} ${path.split("/").at(-1)}`, (await both(off, method, path)).prelude.reply?.status ?? "went on"]));
    expect(Object.fromEntries(answers)).toEqual({
      "PUT enabled": "went on", "POST knowledge": 409, [`PATCH ${ID}`]: "went on", [`DELETE ${ID}`]: "went on", "DELETE damaged": "went on",
    });
  });

  it("leaves an upload over a damaged file that says it was switched off to the app that writes: it sets the file aside, then refuses", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    createKnowledgeStore(dataDir).add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice." });
    const knowledge = createKnowledgeStore(dataDir, { writer: "app" });
    const created = createBotKnowledge({ knowledge, exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => null });
    const goesOn = async (file: string) => {
      writeFileSync(join(dataDir, "knowledge-base", "b1.json"), file);
      const url = new URL("http://x/api/bots/b1/knowledge");
      const ctx = { req: {}, res: response().res, url, path: url.pathname, method: "POST", auth: OWNER, json: vi.fn(), readBody: vi.fn() } as unknown as RouteContext;
      const went = await created.writePrelude(ctx);
      expect(readFileSync(join(dataDir, "knowledge-base", "b1.json"), "utf8"), "never touched here").toBe(file);
      return went;
    };
    expect(await goesOn('{"version":1,"off":true,"documents":[{')).toBe(true);
    expect(await goesOn('{"version":1,"off":true,"documents":[]}')).toBe(false);
  });

  it("is for the Knowledge Base's writes only: the PDF upload, reads and Ask stay with the route", async () => {
    const { created } = { created: createBotKnowledge({ knowledge: createKnowledgeStore(dataDir), exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => null }) };
    const refused = [
      ["POST", "/api/bots/b1/knowledge/pdf"], ["GET", "/api/bots/b1/knowledge"], ["GET", `/api/bots/b1/knowledge/${ID}`], ["POST", "/api/bots/b1/knowledge/ask"],
      ["DELETE", "/api/bots/b1/knowledge/ask"], ["DELETE", "/api/bots/b1/knowledge/enabled"], ["DELETE", "/api/bots/b1/knowledge/pdf"], ["PATCH", "/api/bots/b1/knowledge/damaged"],
      ["PUT", "/api/bots/b1/knowledge"], ["DELETE", `/api/bots/b1/knowledge/${ID}/original`], ["POST", "/api/knowledge-bases"], ["PATCH", "/api/bots/b1/knowledge/ABC"],
    ];
    for (const [method, path] of refused) {
      const url = new URL(`http://x${path}`);
      const ctx = { req: {}, res: response().res, url, path: url.pathname, method, auth: OWNER, json: vi.fn(), readBody: vi.fn() } as unknown as RouteContext;
      await expect(created.writePrelude(ctx), `${method} ${path}`).rejects.toThrow("writePrelude: not a Knowledge Base write");
    }
  });
});

describe("what the Python app asks while it writes", () => {
  it("is the rights without the visibility gate, this server's name keys, and the file as read here, never set aside", () => {
    const here = createKnowledgeStore(dataDir);
    here.add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice." });
    writeFileSync(join(dataDir, "knowledge-base", "b-torn.json"), "{ torn");
    writeFileSync(join(dataDir, "knowledge-base", "b-new.json"), JSON.stringify({ version: 3, documents: [] }));
    mkdirSync(join(dataDir, "knowledge-base", "b-folder.json"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = createBotKnowledge({
      knowledge: createKnowledgeStore(dataDir, { writer: "app" }), exists: (id) => id !== "b-gone", levelOf: (_auth, id) => (id === "b-view" ? "view" : "edit"),
      sharedWorkspace: true, writer: () => null, canSwitch: () => false,
    }).write;
    expect(write.writer).toBe("app");
    expect(write.rights(OWNER, "b1", false)).toEqual({ exists: true, canEdit: true, canAsk: true, canSwitch: false });
    expect(write.rights(OWNER, "b-view", false)).toEqual({ exists: true, canEdit: false, canAsk: false, canSwitch: false });
    expect(write.rights(OWNER, "b-gone", false)).toEqual({ exists: false });
    expect(write.nameKeys(["\uFB01le.TXT", "Fi\u00ADle.txt", "\u1C89a.txt"])).toEqual(["file.txt", "file.txt", nameKey("\u1C8Aa.txt")]);
    // Confirmed by the bytes the app read: the same bytes parse, do not, or the file holds others (or none) now.
    const digest = (bot: string) => createHash("sha256").update(readFileSync(join(dataDir, "knowledge-base", `${bot}.json`))).digest("hex");
    expect(write.store("b1", digest("b1"))).toEqual({ documents: here.list("b1"), enabled: true });
    expect(write.store("b-torn", digest("b-torn"))).toEqual({ damaged: true });
    expect(write.store("b-torn", digest("b1"))).toEqual({ changed: true });
    expect(write.store("b1", digest("b-torn"))).toEqual({ changed: true });
    expect(write.store("b-absent", digest("b1"))).toEqual({ changed: true });
    expect(write.store("b-new", digest("b-new"))).toEqual({ refused: "newer" });
    expect(write.store("b-folder", "0".repeat(64))).toEqual({ refused: "unavailable" });
    expect(warn.mock.calls).toEqual([["knowledge: store unavailable", "EISDIR"]]);
    expect(readdirSync(join(dataDir, "knowledge-base")).sort()).toEqual(["b-folder.json", "b-new.json", "b-torn.json", "b1.json"]);
    // A store this server writes itself says so: the host socket then answers the app nothing (python-app/host.ts).
    expect(createBotKnowledge({ knowledge: here, exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => null }).write.writer).toBe("here");
  });
});
