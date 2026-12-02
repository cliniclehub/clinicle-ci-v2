import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { createShadow } from "../python-app/shadow.ts";
import { setShadowHook, type HeldCheck } from "../shadow-hook.ts";
import { destinationOf } from "./destination.ts";
import { createDataProtection } from "./guard.ts";
import { policyReader, type DataProtectionPolicy } from "./policy.ts";
import { jsonStrings, originsIn, POLICY_TEXT_MAX, rebuiltUrl, showRead } from "./policy-shadow.ts";
import type { CodeProtection } from "./trust.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setShadowHook(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OTHER_USER = { uid: 4_242_424, groups: [], platform: process.platform };
const PROTECTED = (): CodeProtection => ({ protected: true });
const HELD = "s3cret-value.example";
const ADMIN = { version: 2, knowledgeBase: { allow: "approved" }, instances: [
  { id: "openai-main", origin: "https://api.openai.com", destination: "hosted" },
  { id: "ollama", origin: "http://127.0.0.1:11434", destination: "local" },
] };
const DEFAULTS = (): DataProtectionPolicy => ({ knowledgeBase: "local-only", conversations: "any", speech: "local-only", approvedInstances: [] });
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** A scrubber state that says nothing is held while its scrubber still masks, so a test reaches the checks of the
 * text itself, behind the rule that holds back every administrator file and pinned origin while a value is held. */
const NOTHING_HELD = () => ({ generation: 1, holds: false });

function folder(codeProtection = PROTECTED) {
  const dir = mkdtempSync(join(tmpdir(), "omb-policy-shadow-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "admin"), { mode: 0o755 });
  const admin = join(dir, "admin", "data-protection.json");
  const own = join(dir, "data-protection.json");
  const reader = () => policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection });
  return { dir, admin: (text: string) => writeFileSync(admin, text, { mode: 0o644 }), own: (text: string) => writeFileSync(own, text), reader };
}

function recorder(room = true) {
  const shown: Array<{ input: { kind: string; [key: string]: unknown }; output: unknown; held: ReturnType<HeldCheck> }> = [];
  const skipped: string[] = [];
  const hook = Object.assign((library: string, input: unknown, output: unknown, held?: HeldCheck) => {
    if (library !== "policy") return;
    const sent = JSON.parse(JSON.stringify({ input, output })) as (typeof shown)[number];
    shown.push({ ...sent, held: held ? held(sent.input) : false });
  }, { wants: (library: string) => library === "policy", room: () => room, skipped: (_library: string, reason = "held") => { skipped.push(reason); } });
  setShadowHook(hook);
  return { shown, skipped };
}

async function app() {
  const dir = mkdtempSync("/tmp/omb-policy-shadow-");
  const socketPath = join(dir, "app.sock");
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ match: false, differs: ["decision"] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
  const sidecar = { status: () => "ready" as const, socketPath: () => socketPath, signInternal: () => "s1.x.mac", whenReady: async () => true };
  const lines: string[] = [];
  const shadow = createShadow({ sidecar, libraries: ["policy"], log: (line) => lines.push(line), maxInFlight: 64 });
  setShadowHook(shadow.hook);
  return { bodies, shadow, lines };
}

const openai = { driver: "openai-compat", displayName: " Proxy ", config: { url: "https://api.openai.com/v1?project=p1#x", apiKey: "sk-live-abcdefghijklmnopqrstuvwx", headers: { authorization: "Bearer abcdefghijklmnop" } } };
const local = { driver: "openai-compat", displayName: "Ollama", config: { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "local-key-value" } };

function decisions(policy: () => DataProtectionPolicy) {
  const rows: unknown[] = [];
  const protection = createDataProtection({ policy, audit: (row) => rows.push({ ...row, at: "" }), now: () => new Date(0) });
  const answers = [
    protection.decide("knowledge-base", "openai-main", openai, "gpt-4o"),
    protection.decide("conversation", "ollama", local),
    protection.authorizeKnowledge("bot", "ollama", local, "llama3:cloud"),
    protection.authorizeHelper("decider"),
    protection.decide("knowledge-base", "unlisted", undefined),
  ];
  return { answers, rows };
}

async function heldOfRead(files: ReturnType<typeof folder>, shown: ReturnType<typeof recorder>["shown"], file: "admin" | "own", text: string) {
  files.admin(JSON.stringify(ADMIN));
  files.own("{}");
  (file === "admin" ? files.admin : files.own)(text);
  shown.length = 0;
  files.reader()();
  await turn();
  return shown[0]!.held;
}

describe("the policy shadow", () => {
  it("leaves every read and decision as it is with the shadow off, recording, or throwing", async () => {
    const files = folder();
    files.admin(JSON.stringify(ADMIN));
    files.own(JSON.stringify({ version: 1, conversations: { allow: "approved" } }));
    const off = decisions(files.reader());
    recorder();
    const recorded = decisions(files.reader());
    await turn();
    setShadowHook(Object.assign(() => { throw new Error("broken"); }, { room: () => { throw new Error("broken"); }, wants: () => true }));
    const throwing = decisions(files.reader());
    await turn();
    expect(recorded).toEqual(off);
    expect(throwing).toEqual(off);
    expect(off.answers.map((answer) => typeof answer === "boolean" ? answer : answer.allowed)).toEqual([true, true, true, false, false]);
  });

  it("does nothing costly inside the guarded call: what is shown is serialised and checked on the next turn", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: folder().reader(), audit: () => {} });
    protection.decide("conversation", "x", { driver: "claude" });
    expect(shown).toEqual([]);
    await turn();
    expect(shown.map(({ input }) => input.kind)).toEqual(["read", "decide"]);
  });

  it("leaves a decision as it is when the shadow's own read of the entry throws", async () => {
    recorder();
    let reads = 0;
    const config = { get url() { reads += 1; if (reads > 1) throw new Error("gone"); return "http://127.0.0.1:11434/v1"; } };
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    expect(protection.decide("knowledge-base", "ollama", { driver: "openai-compat", config })).toMatchObject({ allowed: true, destination: { kind: "local" } });
    expect(reads).toBe(2);
    await turn();
  });

  it("asks for room before any other work, and counts nothing else when there is none", async () => {
    const { shown, skipped } = recorder(false);
    let reads = 0;
    const config = { get url() { reads += 1; return "http://127.0.0.1:11434/v1"; } };
    createDataProtection({ policy: DEFAULTS, audit: () => {} }).decide("conversation", "x", { driver: "openai-compat", config }, 5 as unknown as string);
    let built = 0;
    showRead(() => { built += 1; throw new Error("not built without room"); });
    await turn();
    expect({ reads, built, shown, skipped }).toEqual({ reads: 1, built: 0, shown: [], skipped: [] });
  });

  it("shows a read with the files' text and a decision with the entry's driver, display name and rebuilt URL only", async () => {
    const files = folder();
    files.admin(JSON.stringify(ADMIN));
    const { shown } = recorder();
    decisions(files.reader());
    await turn();
    const reads = shown.filter(({ input }) => input.kind === "read");
    const decided = shown.filter(({ input }) => input.kind === "decide");
    expect(reads).toHaveLength(5);
    expect(reads[0]!.input).toMatchObject({ administrator: { trusted: true, content: JSON.stringify(ADMIN) }, overridden: false, code: { protected: true }, file: { state: "absent" }, kept: null });
    expect(decided.map(({ input }) => input.entry)).toEqual([
      { driver: "openai-compat", displayName: " Proxy ", config: { url: "https://api.openai.com/" } },
      { driver: "openai-compat", displayName: "Ollama", config: { baseUrl: "http://127.0.0.1:11434/" } },
      { driver: "openai-compat", displayName: "Ollama", config: { baseUrl: "http://127.0.0.1:11434/" } },
      { driver: "decider", displayName: "decider" },
      undefined,
    ]);
    expect(JSON.stringify(shown)).not.toMatch(/sk-live|local-key-value|Bearer|apiKey|headers|project|v1/u);
    expect(decided[2]!.input.model).toBe("llama3:cloud");
    expect(decided.every(({ held }) => !held)).toBe(true);
  });

  it("never sends the enforcing code's path, and shows the restriction kept from before the read", async () => {
    const files = folder(() => ({ protected: false, reason: "writable-by-server", path: "/Users/someone-synthetic/app/trust.ts" }));
    const { shown } = recorder();
    const read = files.reader();
    files.own(JSON.stringify({ version: 1, approvedInstances: ["first"] }));
    read();
    files.own(JSON.stringify({ version: 1, approvedInstances: ["second"] }));
    read();
    await turn();
    expect(JSON.stringify(shown)).not.toContain("someone-synthetic");
    expect(shown[1]!.input.code).toEqual({ protected: false, reason: "writable-by-server" });
    expect(shown[1]!.input.kept).toMatchObject({ restriction: { approvedInstances: ["first"] } });
  });

  it("shows the Knowledge Base text guard's own decision as well as the one its check records", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    await expect(protection.guardKnowledgeText("bot", "ollama", local, async () => "answered")("A synthetic prompt.")).resolves.toBe("answered");
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide")).toHaveLength(2);
  });

  it("sends a URL as its scheme and host only, and holds back one with @ in any reading", async () => {
    const { shown, skipped } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const token = "Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz";
    const sent = [`https://proxy.example/v1?key=${token}`, `https://proxy.example/v1?sig=${token}`, `https://proxy.example/v1?code=${token}`,
      `https://proxy.example/v1#access=${token}`, "https://proxy.example/0123456789abcdef0123456789abcdef/v1"];
    const held = ["http://user:pw@127.0.0.1:11434/v1", "http://user@localhost/", "http://:pw@localhost/", "user:pw@localhost:11434",
      "//user:pw@localhost/", "http:user:pw@localhost/", "http://user:pw@[::1/", "blob:http://user:pw@127.0.0.1/x"];
    for (const url of [...sent, ...held]) protection.decide("conversation", "x", { driver: "openai-compat", config: { url } });
    await turn();
    const decided = shown.filter(({ input }) => input.kind === "decide");
    expect(decided.map(({ input }) => (input.entry as { config: unknown }).config)).toEqual(sent.map(() => ({ url: "https://proxy.example/" })));
    expect(skipped).toEqual(held.map(() => "held"));
    expect(JSON.stringify(shown)).not.toMatch(/Zx9Q|0123456789abcdef|user|pw@/u);
  });

  it("rebuilds only what destinationOf reads: a scheme and host, a blob URL's inner origin, x: for an opaque origin, nothing for one that does not parse", () => {
    expect(["https://a.example:8443/x?y#z", "blob:https://a.example:443/x", "blob:ftp://x/y", "mailto:a", "http:\\\\127.0.0.1\\v1", "not a url", ""].map(rebuiltUrl))
      .toEqual(["https://a.example:8443/", "blob:https://a.example", "x:", "x:", "http://127.0.0.1/", "", ""]);
  });

  it("sends nothing of a URL with an opaque origin, and destinationOf answers the same for what it sends", () => {
    const opaque = ["s3cret-scheme://private-host.example/v1", "mailto:private-host.example", "data:text/plain,private-host", "file://private-host.example/x",
      "blob:ftp://private-host.example/y", "blob:null/private-host", "localhost:11434", "private-host:11434"];
    for (const url of opaque) {
      expect(rebuiltUrl(url)).toBe("x:");
      for (const key of ["url", "baseUrl"]) {
        const answer = (value: string) => destinationOf({ driver: "openai-compat", config: { [key]: value } }, "llama3");
        expect(answer("x:")).toEqual(answer(url));
      }
    }
  });

  it("holds back a decision whose instance, model, driver or display name has a credential's shape", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";
    protection.decide("conversation", key, { driver: "claude" });
    protection.decide("conversation", "x", { driver: "claude" }, "sk-proj-abcdefghijklmnopqrstuvwxyz");
    protection.decide("conversation", "x", { driver: key });
    for (const displayName of [key, "Bearer abcdefghijklmnopqrstu", "api_key=abcdefgh12345678", "Synthetic engine"]) {
      protection.decide("conversation", "x", { driver: "openai-compat", displayName, config: { url: "https://api.example/v1" } });
    }
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held)).toEqual([true, true, true, true, true, true, false]);
  });

  it("holds back a decision whose config.baseUrl has a held or credential-shaped host", async () => {
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(HELD, "•".repeat(6))));
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const hosts = [HELD, HELD.toUpperCase(), "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345.example", "api.example"];
    for (const host of hosts) protection.decide("conversation", "x", { driver: "openai-compat", config: { baseUrl: `https://${host}/v1` } });
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held)).toEqual([true, true, true, false]);
  });

  it("holds back a read from whose text the port could build a held secret: escaped, in broken JSON, or in an origin as a URL parses it", async () => {
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(HELD, "•".repeat(6)).replaceAll("s3cret�value", "•"), NOTHING_HELD));
    const { shown } = recorder();
    const files = folder();
    const escaped = HELD.replace("v", "\\u0076");
    const origin = (value: string) => JSON.stringify(ADMIN).replace("https://api.openai.com", value);
    const cases: Array<["admin" | "own", string]> = [
      ["admin", JSON.stringify(ADMIN)],
      ["admin", JSON.stringify(ADMIN).replace("openai-main", HELD)],
      ["admin", JSON.stringify(ADMIN).replace("openai-main", escaped)],
      ["admin", origin(`https://${HELD.toUpperCase()}`)],
      ["admin", origin("https://s3cret-value.ｅｘａｍｐｌｅ")],
      ["admin", origin("https://s3cret-value.%65xample")],
      ["admin", origin("blob:https://S3CRET-VALUE.example/x")],
      ["admin", origin("https:S3CRET-VALUE.example")],
      ["admin", JSON.stringify({ ...ADMIN, instances: [{ id: "x", origin: "s3cret\ud800value", destination: "hosted" }] })],
      ["own", `{"version":1,"approvedInstances":["${escaped}"`],
      ["own", `{"version":1,"approvedInstances":["${HELD.slice(0, 5)}\\u${HELD.charCodeAt(5).toString(16).padStart(4, "0")}${HELD.slice(6)}"],"oops"`],
      ["own", JSON.stringify({ version: 1, approvedInstances: ["https:S3CRET-VALUE.example"] })],
    ];
    const held: Array<ReturnType<HeldCheck>> = [];
    for (const [file, text] of cases) held.push(await heldOfRead(files, shown, file, text));
    expect(held).toEqual([false, true, true, true, true, true, true, true, true, true, true, false]);
  });

  it("parses as URLs only the origins, at any depth, of a text that is JSON", () => {
    expect(originsIn(JSON.stringify({ origin: "a", x: [{ origin: "b", y: { origin: 3 } }, "https://c"], url: "https://d" }))).toEqual(["a", "b"]);
    expect(originsIn('{"origin":"a"')).toEqual([]);
    expect(originsIn(`${"[".repeat(100_000)}${"]".repeat(100_000)}`)).toEqual([]);
  });

  it("holds back a decision whose URL folds to a held secret, and remembers no verdict past a change in what is held", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const url = "http://S3CRET-VALUE.%65xample/v1";
    protection.decide("conversation", "x", { driver: "openai-compat", config: { url } });
    await turn();
    const state = { generation: 1, holds: true };
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(HELD, "•".repeat(6)), () => state));
    protection.decide("conversation", "x", { driver: "openai-compat", config: { url } });
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held)).toEqual([false, true]);
  });

  it("shows a read whose files hold exactly the text cap, drops one a unit past it, and skips a model that is not a string", async () => {
    const { shown, skipped } = recorder();
    const files = folder();
    const own = (units: number) => { const head = '{"version":1,"approvedInstances":["'; files.own(`${head}${"x".repeat(units - head.length - 3)}"]}`); };
    const read = files.reader();
    own(POLICY_TEXT_MAX);
    read();
    own(POLICY_TEXT_MAX + 1);
    read();
    createDataProtection({ policy: DEFAULTS, audit: () => {} }).decide("conversation", "x", { driver: "claude" }, 5 as unknown as string);
    await turn();
    expect(shown.map(({ input }) => (input.file as { content: string }).content.length)).toEqual([POLICY_TEXT_MAX]);
    expect(skipped).toEqual(["large", "held"]);
  });

  it("holds back a decision or a recording whose host URL parsing changed, so a held value in it matches no scrub", async () => {
    const values = ["S3cretTenant42", "p\u00e4ssw\u00f6rt1234", "held-tenant-77"];
    cleanups.push(addHeldSecretScrubber((text) => values.reduce((out, value) => out.replaceAll(value, "\u2022".repeat(6)), text)));
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const changed = [
      "https://S3cretTenant42.example.com/v1", "https://p\u00e4ssw\u00f6rt1234.example.com/v1", "wss://S3cretTenant42.example.com",
      "blob:https://S3cretTenant42.example.com/x", "https:S3cretTenant42.example.com", "https://s3cret%54enant42.example.com/",
      "https://s3cret\ttenant42.example.com/", "https://S3cretTenant42.example.com/?next=s3crettenant42.example.com",
    ];
    const asWritten = ["https://tenant.example.com:443/V1?Key=A", "  http://127.0.0.1:11434/v1", "blob:https://tenant.example.com/X", "mailto:Someone", "Not A Url"];
    for (const url of [...changed, ...asWritten]) {
      for (const key of ["url", "baseUrl"]) protection.decide("conversation", "x", { driver: "openai-compat", config: { [key]: url } });
    }
    for (const url of ["https://S3cretTenant42.example.com/v1", "https://p\u00e4ssw\u00f6rt1234.example.com/v1", "https://stt.example.com/v1"]) {
      protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: url });
      protection.authorizeSpeech({ provider: "local", serviceUrl: url, engineUrl: "http://127.0.0.1:8651/v1" });
    }
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held))
      .toEqual([...changed.flatMap(() => [true, true]), ...asWritten.flatMap(() => [false, false])]);
    expect(shown.filter(({ input }) => input.kind === "speech").map(({ held }) => held)).toEqual([true, true, true, true, false, false]);
  });

  it("holds back a changed host with a credential's shape while nothing is held", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    protection.decide("conversation", "x", { driver: "openai-compat", config: { url: "https://AKIAABCDEFGHIJKLMNOP.example/v1" } });
    protection.decide("conversation", "x", { driver: "openai-compat", config: { url: "https://API.example/v1" } });
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held)).toEqual([true, false]);
  });

  it("holds back a decision whose instance, model, driver or display name holds URL syntax", async () => {
    const { shown } = recorder();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    const labels = ["https://host.example/p/patient-123", "bob@host.example", "model?mrn=42", "model#patient-123"];
    for (const label of labels) {
      protection.decide("conversation", label, { driver: "claude" });
      protection.decide("conversation", "x", { driver: "claude" }, label);
      protection.decide("conversation", "x", { driver: label });
      protection.decide("conversation", "x", { driver: "claude", displayName: label });
    }
    protection.decide("conversation", "speech:engine", { driver: "claude", displayName: "Local speech-to-text" }, "meta-llama/Llama-3.1:cloud");
    await turn();
    expect(shown.filter(({ input }) => input.kind === "decide").map(({ held }) => held)).toEqual([...labels.flatMap(() => [true, true, true, true]), false]);
  });

  it("holds back a read whose text shows a credential's shape or more of a URL than its scheme and host", async () => {
    const { shown } = recorder();
    const files = folder();
    const origin = (value: string) => JSON.stringify(ADMIN).replace("https://api.openai.com", value);
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";
    const own = (id: string) => JSON.stringify({ version: 1, approvedInstances: [id] });
    const cases: Array<["admin" | "own", string]> = [
      ["admin", JSON.stringify(ADMIN)],
      ["admin", origin("https://api.openai.com/")],
      ["admin", origin("https://bob:hunter2pass@host.example/p/patient-123?mrn=99")],
      ["admin", origin("https://bob@host.example")],
      ["admin", origin("https://host.example/p/patient-123")],
      ["admin", origin("https://host.example?mrn=99")],
      ["admin", origin("https://host.example#patient-123")],
      ["admin", origin("host.example/p/patient-123")],
      ["admin", origin("https:\\\\\\\\host.example\\\\patient-123")],
      ["admin", `${origin("https://host.example/p/patient-123").slice(0, -1)}`],
      ["own", own(key)],
      ["own", own(key).replace("-", "\\u002d")],
      ["own", `{"version":1,"note":"https://bob@host.example`],
      ["own", own("plain-id")],
    ];
    const held: Array<ReturnType<HeldCheck>> = [];
    for (const [file, text] of cases) held.push(await heldOfRead(files, shown, file, text));
    expect(held).toEqual([false, false, true, true, true, true, true, true, true, true, true, true, true, false]);
  });

  it("shows a read with the install's conversations setting as given, only while one is set, and holds back one shaped like a credential", async () => {
    const { shown } = recorder();
    const files = folder();
    const read = (conversationsSetting?: string) =>
      policyReader({ dataDir: files.dir, administratorFile: join(files.dir, "admin", "missing.json"), identity: OTHER_USER, codeProtection: PROTECTED, ...(conversationsSetting === undefined ? {} : { conversationsSetting }) })();
    read();
    read("local-only");
    read("Local-Only");
    read("sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345");
    read("https://bob@host.example");
    await turn();
    expect(shown.map(({ input }) => input.conversationsSetting)).toEqual([undefined, "local-only", "Local-Only", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345", "https://bob@host.example"]);
    expect(shown.map(({ output }) => (output as { change: { conversationsSetting?: string } }).change.conversationsSetting)).toEqual([undefined, "local-only", "invalid", "invalid", "invalid"]);
    expect(shown.map(({ held }) => held)).toEqual([false, false, false, true, true]);
  });

  it("holds back a read that shows only the kept restriction's credential shape, once the file is gone", async () => {
    const { shown } = recorder();
    const files = folder();
    const read = files.reader();
    files.own(JSON.stringify({ version: 1, approvedInstances: ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345"] }));
    read();
    rmSync(join(files.dir, "data-protection.json"));
    read();
    await turn();
    expect(shown.map(({ input, held }) => [(input.file as { state: string }).state, held])).toEqual([["read", true], ["absent", true]]);
  });

  it("holds back a decision or a recording whose policy pins an instance named like a credential", async () => {
    const { shown } = recorder();
    const id = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";
    const policy = (): DataProtectionPolicy => ({ ...DEFAULTS(), pinned: [{ id, destination: "hosted" }], approvedInstances: [id] });
    const protection = createDataProtection({ policy, audit: () => {} });
    protection.decide("conversation", "x", { driver: "claude" });
    protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: "http://127.0.0.1:8651/v1" });
    await turn();
    expect(shown.map(({ held }) => held)).toEqual([true, true]);
  });

  it("while a value is held, holds back every administrator file's read and every decision or recording whose policy pins an origin", async () => {
    const state = { generation: 1, holds: true };
    cleanups.push(addHeldSecretScrubber((text) => text, () => state));
    const { shown } = recorder();
    const files = folder();
    const protection = createDataProtection({ policy: files.reader(), audit: () => {} });
    const heldOf = async () => {
      shown.length = 0;
      protection.decide("conversation", "other", { driver: "claude" });
      protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: "http://127.0.0.1:8651/v1" });
      await turn();
      return shown.map(({ input, held }) => `${input.kind} ${held}`);
    };
    const all = (read: boolean, decided: boolean) => [`read ${read}`, `decide ${decided}`, `read ${read}`, `speech ${decided}`];
    files.own(JSON.stringify({ version: 1, conversations: { allow: "approved" } }));
    expect(await heldOf()).toEqual(all(false, false)); // no administrator file: nothing pinned
    files.admin(JSON.stringify(ADMIN));
    expect(await heldOf()).toEqual(all(true, true));
    state.holds = false;
    expect(await heldOf()).toEqual(all(false, false));
    state.holds = true;
    files.admin(JSON.stringify({ ...ADMIN, instances: [{ id: "claude", destination: "hosted" }, ...ADMIN.instances] }));
    expect(await heldOf()).toEqual(all(true, true)); // one pin with an origin is enough
    files.admin(JSON.stringify({ version: 2, instances: [{ id: "claude", destination: "hosted" }] }));
    expect(await heldOf()).toEqual(all(true, false)); // a pin with no origin
    files.admin('{"version":2,"origin":"https://tenant.example.com",'); // unusable, its text still shown
    expect(await heldOf()).toEqual(all(true, false));
    cleanups.push(addHeldSecretScrubber((text) => text)); // one that cannot say what it holds
    state.holds = false;
    files.admin(JSON.stringify(ADMIN));
    expect(await heldOf()).toEqual(all(true, true));
  });

  it("holds back a decision or a recording whose policy pins or approves an instance named with URL syntax", async () => {
    const { shown } = recorder();
    const ids = ["https://bob@host.example/p/patient-123?mrn=42", "https://host.example", "bob@host.example", "model?mrn=42", "model#patient-123"];
    const policies = [...ids.flatMap((id): DataProtectionPolicy[] => [
      { ...DEFAULTS(), pinned: [{ id, destination: "hosted" }] }, { ...DEFAULTS(), approvedInstances: [id] },
    ]), { ...DEFAULTS(), pinned: [{ id: "speech:engine", destination: "local" as const }], approvedInstances: ["meta-llama/Llama-3.1:cloud"] }];
    for (const policy of policies) {
      const protection = createDataProtection({ policy: () => policy, audit: () => {} });
      protection.decide("conversation", "x", { driver: "claude" });
      protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: "http://127.0.0.1:8651/v1" });
    }
    await turn();
    expect(shown.map(({ held }) => held)).toEqual([...ids.flatMap(() => [true, true, true, true]), false, false]);
  });

  it("holds back a read whose malformed text shows a user name or more of a URL outside any string", async () => {
    const { shown } = recorder();
    const files = folder();
    const cases: Array<["admin" | "own", string]> = [
      ["admin", "{version:2, origin: https://bob@host.example/p/x?mrn=1}"],
      ["admin", "{version:2, origin: https://host.example/p/patient-123}"],
      ["admin", "{version:2, origin: bob@host.example}"],
      ["admin", "{version:2, origin: https://host.example?mrn=1}"],
      ["admin", "{version:2, origin: https:\\\\host.example\\patient-123}"],
      ["own", "{version:1, note: https://host.example/p/patient-123}"],
      ["own", "note bob@host.example"],
      ["own", '{"version":1,"approvedInstances":["bob\\u0040host.example"]}'],
      ["own", '{"version":1,"approvedInstances":["https://host.example\\u002fpatient-123"]}'],
      ["admin", "{version:2, origin: https://host.example/ }"],
      ["own", '{"version":1,"approvedInstances":["https://host.example/","x"'],
    ];
    const held: Array<ReturnType<HeldCheck>> = [];
    for (const [file, text] of cases) held.push(await heldOfRead(files, shown, file, text));
    expect(held).toEqual([true, true, true, true, true, true, true, true, true, false, false]);
  });

  it("reads every string literal JSON.parse would decode, and on past what it refuses", () => {
    expect(jsonStrings(String.raw`{"ab":"\"q\"\\\/\b\f\n\r\t","x":"😀","bad":"\x41\u00zz","tail":"open`)).toEqual([
      "ab", "\"q\"\\/\b\f\n\r\t", "x", "😀", "bad", "\\x41\\u00zz", "tail", "open",
    ]);
  });
});

describe.runIf(process.platform !== "win32")("the policy shadow over the shadow client", () => {
  it("sends the comparisons, never what it held back, and never lets the app's answer change a decision", async () => {
    const files = folder();
    files.admin(JSON.stringify(ADMIN));
    const off = decisions(files.reader());
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(HELD, "•".repeat(6)), NOTHING_HELD));
    const { bodies, shadow, lines } = await app();
    const on = decisions(files.reader());
    files.admin(JSON.stringify(ADMIN).replace("openai-main", HELD.replace("v", "\\u0076")));
    const reader = files.reader();
    reader();
    createDataProtection({ policy: reader, audit: () => {} }).decide("conversation", "x", { driver: "openai-compat", config: { url: "http://a:b@localhost/" } });
    await turn();
    await shadow.settled();
    expect(on).toEqual(off);
    expect(bodies).toHaveLength(10);
    expect(bodies.join("\n")).not.toMatch(/s3cret|u0076alue|a:b@|sk-live|local-key-value/u);
    expect(shadow.counts().policy).toEqual({ compared: 10, differed: 10, dropped: 0, failed: 0, skipped: 3 });
    expect(lines.join("\n")).not.toMatch(/openai|ollama|Proxy|127\.0\.0\.1/u);
  });

  it("never sends a held value that URL parsing lowercased or made punycode of, from a decision or a recording", async () => {
    const values = ["S3cretTenant42", "p\u00e4ssw\u00f6rt1234"];
    cleanups.push(addHeldSecretScrubber((text) => values.reduce((out, value) => out.replaceAll(value, "\u2022".repeat(6)), text)));
    const { bodies, shadow } = await app();
    const protection = createDataProtection({ policy: DEFAULTS, audit: () => {} });
    for (const value of values) {
      protection.decide("conversation", "x", { driver: "openai-compat", config: { url: `https://${value}.example.com/v1` } });
      protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: `https://${value}.example.com/v1` });
    }
    await turn();
    await shadow.settled();
    expect(bodies.join("\n")).not.toMatch(/s3crettenant42|xn--/iu);
    expect(shadow.counts().policy).toEqual({ compared: 0, differed: 0, dropped: 0, failed: 0, skipped: 4 });
  });

  it("never sends a pinned origin while a value is held, though its host is that value lowercased or in punycode", async () => {
    const values = ["S3cretTenant42", "pässwört1234"];
    // It lists what it masks, as the server's scrubbers do: without that the search across a list's strings holds every
    // comparison here back, whether or not the pinned origin does.
    const state = { generation: 1, holds: true, forms: values };
    cleanups.push(addHeldSecretScrubber((text) => values.reduce((out, value) => out.replaceAll(value, "•".repeat(6)), text), () => state));
    const urls = values.map((value) => `https://${value}.example.com/v1`);
    const files = folder();
    files.admin(JSON.stringify({ version: 2, conversations: { allow: "approved" }, speech: { allow: "approved" },
      instances: urls.map((url, index) => ({ id: ["tenant", "idn"][index], origin: new URL(url).origin, destination: "hosted" })) }));
    const { bodies, shadow } = await app();
    const protection = createDataProtection({ policy: files.reader(), audit: () => {} });
    expect(protection.decide("conversation", "idn", { driver: "openai-compat", config: { url: urls[1] } })).toMatchObject({ allowed: true });
    protection.decide("conversation", "other", { driver: "claude" });
    protection.authorizeSpeech({ provider: "local", serviceUrl: "http://127.0.0.1:8652", engineUrl: "http://127.0.0.1:8651/v1" });
    await turn();
    await shadow.settled();
    expect(bodies.join("\n")).not.toMatch(/s3crettenant42|xn--/iu);
    expect(shadow.counts().policy).toEqual({ compared: 0, differed: 0, dropped: 0, failed: 0, skipped: 6 });
  });

  it("counts as dropped a call given room whose next turn has not come when the shadow is taken away", async () => {
    const { bodies, shadow } = await app();
    createDataProtection({ policy: DEFAULTS, audit: () => {} }).decide("conversation", "x", { driver: "claude" });
    setShadowHook(null); // what the app's close does, before it waits for what is settling
    await shadow.settled();
    expect(shadow.counts().policy).toEqual({ compared: 0, differed: 0, dropped: 1, failed: 0, skipped: 0 });
    await turn();
    await shadow.settled();
    expect(bodies).toEqual([]);
    expect(shadow.counts().policy).toEqual({ compared: 0, differed: 0, dropped: 1, failed: 0, skipped: 0 });
  });
});

describe("the policy shadow and a recording", () => {
  const LOCAL = { provider: "local" as const, serviceUrl: "http://127.0.0.1:8652/private-path?key=synthetic#frag", engineUrl: "https://stt.example/v1/private-engine" };

  function authorize(target: Parameters<ReturnType<typeof createDataProtection>["authorizeSpeech"]>[0]) {
    const rows: unknown[] = [];
    const protection = createDataProtection({ policy: DEFAULTS, audit: (row) => rows.push(row), now: () => new Date(0) });
    return { decision: protection.authorizeSpeech(target), rows };
  }

  it("leaves a recording's decision and row as they are with the shadow off, recording, or throwing", async () => {
    const off = authorize(LOCAL);
    recorder();
    const recorded = authorize(LOCAL);
    await turn();
    setShadowHook(Object.assign(() => { throw new Error("broken"); }, { room: () => { throw new Error("broken"); }, wants: () => true }));
    const throwing = authorize(LOCAL);
    await turn();
    expect(recorded).toEqual(off);
    expect(throwing).toEqual(off);
    expect(off.rows).toMatchObject([{ call: "transcribe", instanceId: "speech:engine", decision: "refused", reason: "local-only" }]);
  });

  it("shows one comparison for a recording: each hop as its scheme and host, what each got, and the row's instance", async () => {
    const { shown } = recorder();
    authorize(LOCAL);
    expect(shown).toEqual([]);
    await turn();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.input).toMatchObject({ kind: "speech", hops: [
      { instanceId: "speech:local", entry: { driver: "speech-local", displayName: "Local speech-to-text", config: { url: "http://127.0.0.1:8652/" } } },
      { instanceId: "speech:engine", entry: { driver: "speech-local", displayName: "Local speech-to-text", config: { url: "https://stt.example/" } } },
    ] });
    expect(shown[0]!.output).toMatchObject({ instanceId: "speech:engine", decision: { allowed: false, reason: "local-only" }, hops: [
      { configured: { kind: "local" }, decision: { allowed: true } }, { configured: { kind: "hosted" }, decision: { allowed: false } },
    ] });
    expect(shown[0]!.held).toBe(false);
    expect(JSON.stringify(shown)).not.toMatch(/private|synthetic|frag|v1/u);
  });

  it("shows Fish Audio's one hop", async () => {
    const { shown } = recorder();
    authorize({ provider: "fish", serviceUrl: "", engineUrl: "" });
    await turn();
    expect(shown[0]!.input).toMatchObject({ hops: [{ instanceId: "speech:fish", entry: { driver: "fish-audio", displayName: "Fish Audio" } }] });
    expect(shown[0]!.output).toMatchObject({ instanceId: "speech:fish", decision: { allowed: false, reason: "local-only" } });
  });

  it("counts a whole recording skipped, once, when either hop's URL holds @, and holds back one with a held host", async () => {
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(HELD, "•".repeat(6))));
    const { shown, skipped } = recorder();
    authorize({ ...LOCAL, serviceUrl: "http://user:pw@127.0.0.1:8652" });
    authorize({ ...LOCAL, engineUrl: "http://user:pw@127.0.0.1:8651/v1" });
    authorize({ ...LOCAL, engineUrl: `https://${HELD}/v1` });
    await turn();
    expect(skipped).toEqual(["held", "held"]);
    expect(shown.map(({ held }) => held)).toEqual([true]);
  });

  it("asks for room before it reads a hop", async () => {
    const { shown, skipped } = recorder(false);
    authorize(LOCAL);
    await turn();
    expect({ shown, skipped }).toEqual({ shown: [], skipped: [] });
  });
});
