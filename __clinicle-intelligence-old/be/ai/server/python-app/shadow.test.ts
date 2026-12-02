import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { join } from "node:path";
import { domainToASCII } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { clinicCatalog } from "../agent-platform/analytics/clinic.testkit.ts";
import { compilePlan } from "../agent-platform/analytics/compiler.ts";
import { passagesForBrief } from "../chief-router/passages.ts";
import { routeQuestion } from "../chief-router/router.ts";
import { deidentify } from "../data-protection/deidentify.ts";
import { createEmailService } from "../email/service.ts";
import { HOSTED_MASKING, LOCAL_MASKING, answerFromKnowledge, heldAcrossPassages, heldInLabelledPassages, searchablePassages } from "../knowledge-base/answer.ts";
import { chunk, unshadowedChunk } from "../knowledge-base/store.ts";
import { redactSecretsInText } from "../redact.ts";
import { SecretVault } from "../secret-vault.ts";
import { setShadowHook, shadowed } from "../shadow-hook.ts";
import { HeldSecrets, VaultStore } from "../vault-store.ts";
import { HELD_SECRET_MASK, addHeldSecretScrubber } from "../../shared/redact.ts";
import { createShadow, shadowLibraries } from "./shadow.ts";
import type { PythonAppStatus } from "./sidecar.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setShadowHook(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Asked { path: string; principal: string; body: { text: string; heldChanged: boolean; output: unknown } }

async function app(answer: (asked: Asked) => { status?: number; body: unknown; delayMs?: number }) {
  const dir = mkdtempSync("/tmp/omb-shadow-");
  const socketPath = join(dir, "app.sock");
  const asked: Asked[] = [];
  let open = 0, peak = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const one = { path: req.url ?? "", principal: String(req.headers["x-clinicle-principal"]), body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      asked.push(one);
      peak = Math.max(peak, ++open);
      const reply = answer(one);
      setTimeout(() => {
        open -= 1;
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
  return { socketPath, asked, peak: () => peak };
}

const turns = async (count = 20) => { for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fns = (asked: Asked[]) => asked.map((one) => (one.body as unknown as { input: { fn: string } }).input.fn);

/** A sidecar whose readiness is resolved by the test (`ready`), its status set as the test goes. */
function startingSidecar(socketPath: string) {
  const state: { status: PythonAppStatus; ready: (value: boolean) => void } = { status: "starting", ready: () => {} };
  return { state, sidecar: { ...sidecar(socketPath), status: () => state.status, whenReady: () => new Promise<boolean>((resolve) => { state.ready = resolve; }) } };
}

const sidecar = (socketPath: string, status: "ready" | "starting" = "ready") => ({
  status: () => status,
  socketPath: () => socketPath,
  signInternal: (claims: object) => `s1.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.mac`,
  whenReady: async () => status === "ready",
});

describe("the shadow hook", () => {
  it("never changes a library's answer, even when the hook throws", () => {
    const answer = { text: "x", found: {} };
    expect(shadowed("deidentify", "x", answer)).toBe(answer);
    setShadowHook(() => { throw new Error("the shadow broke"); });
    expect(shadowed("deidentify", "x", answer)).toBe(answer);
    expect(deidentify("Patient Name: John Smith").text).toBe("Patient Name: [NAME]");
    expect(redactSecretsInText("token=abcdefghijkl")).toBe(redactSecretsInText("token=abcdefghijkl"));
  });

  it("names only the libraries it shadows", () => {
    expect(shadowLibraries(["redact", "cron", "deidentify", "redact"])).toEqual({ libraries: ["deidentify", "redact"], unknown: ["cron"] });
    expect(shadowLibraries(["chunk", "route"])).toEqual({ libraries: ["route", "chunk"], unknown: [] });
  });

  it("says which libraries it compares, so the router keeps its model's replies only for a route shadow", () => {
    const shadow = createShadow({ sidecar: sidecar("/tmp/omb-shadow-nobody.sock"), libraries: ["route"], log: () => {} });
    expect(shadow.hook.wants?.("route")).toBe(true);
    expect(shadow.hook.wants?.("redact")).toBe(false);
  });
});

describe.runIf(process.platform !== "win32")("shadowing the Python app", () => {
  it("sends each answer with its input as the held scrub left it, signed for its path, and counts what matched", async () => {
    const odd = (one: Asked) => one.path.endsWith("/deidentify") && one.body.text.includes("odd");
    const { socketPath, asked } = await app((one) => ({ body: { match: !odd(one), differs: odd(one) ? ["text"] : [] } }));
    const lines: string[] = [];
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["deidentify", "redact"], log: (line) => lines.push(line) });
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("hunter2-pass", "•".repeat(6))));
    setShadowHook(shadow.hook);
    const answer = deidentify("Patient Name: Omar Saleh; password hunter2-pass");
    deidentify("an odd sentence");
    await shadow.settled();
    const deidentified = asked.filter((one) => one.path === "/internal/shadow/deidentify");
    expect(deidentified.map((one) => one.body.text)).toEqual(["Patient Name: Omar Saleh; password ••••••", "an odd sentence"]);
    expect(deidentified[0]!.body).toMatchObject({ heldChanged: true, output: answer });
    expect(JSON.stringify(asked)).not.toContain("hunter2-pass");
    const claims = JSON.parse(Buffer.from(deidentified[0]!.principal.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(claims).toMatchObject({ method: "POST", path: "/internal/shadow/deidentify", auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
    // Signed as this server's own call, which forwarding never signs (signInternal, `s1.`).
    expect(deidentified.every((one) => one.principal.startsWith("s1."))).toBe(true);
    // deidentify's own redaction is shadowed as well.
    expect(asked.some((one) => one.path === "/internal/shadow/redact")).toBe(true);
    const counts = shadow.counts();
    expect(counts.deidentify).toMatchObject({ compared: 2, differed: 1, dropped: 0, failed: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^python-app: shadow deidentify differed \(text; input 15 chars\); 1 of 2 so far$/);
    expect(lines[0]).not.toContain("odd");
  });

  it("drops what it cannot compare at once rather than queue it, and counts a failure without throwing", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] }, delayMs: 100 }));
    const busy = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact"], log: () => {}, maxInFlight: 2 });
    for (let index = 0; index < 5; index += 1) busy.hook("redact", `text ${index}`, `text ${index}`);
    await busy.settled();
    expect(busy.counts().redact).toMatchObject({ compared: 2, dropped: 3 });
    expect(asked).toHaveLength(2);

    const starting = createShadow({ sidecar: sidecar(socketPath, "starting"), libraries: ["redact"], log: () => {} });
    starting.hook("redact", "x", "x");
    expect(starting.counts().redact).toMatchObject({ dropped: 1, compared: 0 });

    const refusing = await app(() => ({ status: 500, body: { error: "no" } }));
    const failing = createShadow({ sidecar: sidecar(refusing.socketPath), libraries: ["redact"], log: () => {} });
    failing.hook("redact", "x", "x");
    const gone = createShadow({ sidecar: sidecar("/tmp/omb-shadow-nobody.sock"), libraries: ["redact"], log: () => {} });
    gone.hook("redact", "x", "x");
    await Promise.all([failing.settled(), gone.settled()]);
    expect(failing.counts().redact).toMatchObject({ failed: 1, compared: 0 });
    expect(gone.counts().redact).toMatchObject({ failed: 1, compared: 0 });

    const tooLong = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact"], log: () => {} });
    tooLong.hook("redact", "x".repeat(256 * 1024 + 1), "x");
    expect(tooLong.counts().redact).toMatchObject({ dropped: 1, compared: 0 });

    const unshadowed = createShadow({ sidecar: sidecar(socketPath), libraries: ["deidentify"], log: () => {} });
    unshadowed.hook("redact", "x", "x");
    await unshadowed.settled();
    expect(asked).toHaveLength(2);
  });

  it("sends a routed question as data, every string as the held scrub leaves it, and skips one a held secret was in", async () => {
    const { socketPath, asked } = await app((one) => ({ body: { match: false, differs: ["decision"], echo: one.path } }));
    const lines: string[] = [];
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["route"], log: (line) => lines.push(line) });
    const input = { question: "Dose?", candidates: [{ botId: "dosage", name: "Dosage", description: "Doses.", documents: [] }], history: [] };
    const output = { calls: [{ prompt: "Pick…", maxOutputTokens: 120, reply: '{"specialist":1}' }], decision: { kind: "single", botId: "dosage" } };
    shadow.hook("route", input, output);
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.path).toBe("/internal/shadow/route");
    expect(asked[0]!.body).toEqual({ input, output });
    expect(shadow.counts().route).toMatchObject({ compared: 1, differed: 1, skipped: 0 });
    const size = Buffer.byteLength(JSON.stringify({ input, output }));
    expect(lines).toEqual([`python-app: shadow route differed (decision; input ${size} bytes); 1 of 1 so far`]);

    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("hunter2-pass", "•".repeat(6))));
    shadow.hook("route", { ...input, question: "Dose for hunter2-pass?" }, output);
    shadow.hook("route", input, { ...output, calls: [{ ...output.calls[0], reply: "hunter2-pass" }] });
    shadow.hook("route", { ...input, history: [{ botId: "dosage", subject: "x", ["hunter2-pass"]: 1 }] }, output);
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(shadow.counts().route).toMatchObject({ compared: 1, skipped: 3 });

    const huge = { ...input, candidates: [{ ...input.candidates[0], documents: [{ id: "d", name: "d", passages: ["x".repeat(8 * 1024 * 1024)] }] }] };
    shadow.hook("route", huge, output);
    const cyclic: Record<string, unknown> = { question: "Dose?" };
    cyclic.self = cyclic;
    shadow.hook("route", cyclic, output);
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(shadow.counts().route).toMatchObject({ compared: 1, dropped: 1, failed: 1 });
  });

  it("counts a route the app is busy with (503) as dropped, not failed", async () => {
    const { socketPath, asked } = await app(() => ({ status: 503, body: { error: "busy" } }));
    const lines: string[] = [];
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["route"], log: (line) => lines.push(line) });
    shadow.hook("route", { question: "Dose for Layla Haddad?", candidates: [], history: [] }, { calls: [], decision: { kind: "none" } });
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(shadow.counts().route).toEqual({ compared: 0, differed: 0, dropped: 1, failed: 0, skipped: 0 });
    expect(lines).toEqual(["python-app: shadow route not compared (skipped 0, dropped 1, failed 0 so far)"]);
  });

  it("logs a comparison not made as counts only, at most once in 10 s for each library, and never instead of a difference", async () => {
    const { socketPath } = await app((one) => one.body.text === "busy"
      ? { status: 503, body: { error: "busy" } }
      : { body: { match: false, differs: ["text"] } });
    const lines: string[] = [];
    let clock = 1_000_000;
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact", "route"], log: (line) => lines.push(line), now: () => clock });
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("hunter2-pass", "•".repeat(6))));
    const route = (question: string) => shadow.hook("route", { question, candidates: [], history: [] }, { calls: [], decision: { kind: "none" } });
    route("Dose for hunter2-pass?"); // skipped
    route("Dose for hunter2-pass again?");
    shadow.hook("redact", "x".repeat(256 * 1024 + 1), "x"); // dropped: too long
    shadow.hook("redact", "busy", "busy"); // dropped by the app
    await shadow.settled();
    shadow.hook("redact", "Patient Layla Haddad", "Patient Layla Haddad"); // compared, differed
    await shadow.settled();
    expect(lines).toEqual([
      "python-app: shadow route not compared (skipped 1, dropped 0, failed 0 so far)",
      "python-app: shadow redact not compared (skipped 0, dropped 1, failed 0 so far)",
      "python-app: shadow redact differed (text; input 20 chars); 1 of 1 so far",
    ]);
    clock += 9_999;
    route("hunter2-pass, a third time");
    expect(lines).toHaveLength(3);
    clock += 1;
    route("hunter2-pass, a fourth time");
    const gone = createShadow({ sidecar: sidecar("/tmp/omb-shadow-nobody.sock"), libraries: ["route"], log: (line) => lines.push(line), now: () => clock });
    gone.hook("route", { question: "Dose?", candidates: [], history: [] }, { calls: [], decision: { kind: "none" } });
    await gone.settled();
    expect(lines.slice(3)).toEqual([
      "python-app: shadow route not compared (skipped 4, dropped 0, failed 0 so far)",
      "python-app: shadow route not compared (skipped 0, dropped 0, failed 1 so far)",
    ]);
    expect(shadow.counts().redact).toMatchObject({ compared: 1, differed: 1, dropped: 2, failed: 0 });
    expect(lines.join("\n")).not.toMatch(/hunter2|Layla|Dose|busy/);
  });

  it("gives each library its own budget, so a file's de-identified passages never crowd out its chunks", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] }, delayMs: 100 }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["deidentify", "redact", "chunk"], log: () => {}, maxInFlight: 2 });
    for (let index = 0; index < 3; index += 1) shadow.hook("deidentify", `text ${index}`, { text: `text ${index}`, found: {} });
    shadow.hook("chunk", { kind: "text", name: "a.md", text: "x", balanced: false }, { passages: ["x"] });
    await shadow.settled();
    expect(shadow.counts().deidentify).toMatchObject({ compared: 2, dropped: 1 });
    expect(shadow.counts().chunk).toMatchObject({ compared: 1, dropped: 0 });
    expect(asked.map(({ path }) => path).filter((path) => path.endsWith("/chunk"))).toHaveLength(1);
  });

  it("sends a file's chunks as data, skips a file a held secret was in, and drops one over 8 MB", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["chunk"], log: () => {} });
    const input = { kind: "text", name: "guide.md", text: "Fasting rules apply.", balanced: false };
    shadow.hook("chunk", input, { passages: ["Fasting rules apply."] });
    await shadow.settled();
    expect(asked.map(({ body }) => body)).toEqual([{ input, output: { passages: ["Fasting rules apply."] } }]);

    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("hunter2-pass", "\u2022".repeat(6))));
    shadow.hook("chunk", { ...input, text: "The code is hunter2-pass." }, { passages: ["The code is hunter2-pass."] });
    shadow.hook("chunk", { kind: "pages", name: "hunter2-pass.pdf", texts: ["x"] }, { passages: ["x"], pages: [1] });
    shadow.hook("chunk", { ...input, text: "x".repeat(8 * 1024 * 1024) }, { passages: [] });
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).not.toContain("hunter2-pass");
    expect(shadow.counts().chunk).toMatchObject({ compared: 1, skipped: 2, dropped: 1 });
  });

  it("counts a call a library did not show (a held secret its input hides) as skipped, for the libraries it compares", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const lines: string[] = [];
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["rank"], log: (line) => lines.push(line) });
    shadow.hook.skipped?.("rank");
    shadow.hook.skipped?.("chunk");
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts().rank).toMatchObject({ skipped: 1, compared: 0 });
    expect(shadow.counts().chunk).toBeUndefined();
    expect(lines).toEqual(["python-app: shadow rank not compared (skipped 1, dropped 0, failed 0 so far)"]);
  });

  it("sends a whole answer and its calls as data, and skips one a held secret was in", async () => {
    expect(shadowLibraries(["answer", "rank"])).toEqual({ libraries: ["rank", "answer"], unknown: [] });
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["answer"], log: () => {} });
    const input = {
      question: "How much notice?", documents: [{ id: "a", name: "a.md", passages: ["Allow 5 days."] }], individual: false, hosted: true,
      ranking: true, cached: false, calls: [{ kind: "rank", queries: ["How much notice?"], passages: "ab12", output: [[0.5]] }, { kind: "generate", prompt: "Answer.", reply: "{}" }],
    };
    const output = { error: "InvalidKnowledgeReply" };
    shadow.hook("answer", input, output);
    await shadow.settled();
    expect(asked.map(({ path, body }) => [path, body])).toEqual([["/internal/shadow/answer", { input, output }]]);
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("hunter2-pass", "\u2022".repeat(6))));
    shadow.hook("answer", { ...input, calls: [{ kind: "generate", prompt: "Answer.", reply: "The code is hunter2-pass." }] }, output);
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).not.toContain("hunter2-pass");
    expect(shadow.counts().answer).toMatchObject({ compared: 1, skipped: 1 });
  });

  it("drops a structured input whose strings alone pass 8 MB before scrubbing it, and counts a large skip as dropped", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["rank"], log: () => {} });
    let scrubs = 0;
    cleanups.push(addHeldSecretScrubber((text) => { scrubs += 1; return text; }));
    shadow.hook("rank", { kind: "brief", question: "q", hosted: true, documents: [{ id: "a", name: "a", passages: ["x".repeat(8 * 1024 * 1024 + 1)] }] }, { brief: "" });
    shadow.hook.skipped?.("rank", "large");
    await shadow.settled();
    expect(scrubs).toBe(0);
    expect(asked).toEqual([]);
    expect(shadow.counts().rank).toMatchObject({ dropped: 2, skipped: 0, compared: 0 });
  });

  it("counts an answer the app cannot know (a zone outside Node's rules) as skipped, not compared", async () => {
    const { socketPath } = await app(() => ({ body: { match: true, differs: [], skipped: "zone" } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["schedule"], log: () => {} });
    shadow.hook("schedule", { fn: "nextOccurrence", schedule: { type: "once", at: 2 }, after: 1, zone: "Etc/Unknown" }, { next: 2 });
    await shadow.settled();
    expect(shadow.counts().schedule).toMatchObject({ compared: 0, skipped: 1, failed: 0 });
  });

  it("skips a library whose passages hold a held secret only across the chunker's cut, which no one passage holds (security review)", async () => {
    const SECRET = "correct horse battery staple";
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(SECRET, "******"), () => ({ generation: 1, holds: true, forms: [SECRET] })));
    // The review's file: one long sentence, the passphrase in it, at the first offset where the chunker cuts inside it.
    let passages: string[] = [];
    for (let filler = 1_060; filler < 1_110; filler += 1) {
      passages = chunk("notes.txt", `${"word ".repeat(filler / 5)}the passphrase is ${SECRET} and ${"more ".repeat(300)}`);
      if (!passages.some((passage) => passage.includes(SECRET)) && passages.some((passage) => /correct( horse)?( battery)?$/.test(passage))) break;
    }
    expect(passages.some((passage) => passage.includes(SECRET))).toBe(false);
    expect(passages.join(" ")).toContain(SECRET);
    expect(heldAcrossPassages(passages)).toBe(true);
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["rank", "route", "chunk"], log: () => {} });
    setShadowHook(shadow.hook);
    // A teammate's brief over the file (the rank shadow), and a routed question carrying it (the route shadow, guarded
    // only by the shadow's own scrub).
    passagesForBrief("what is the passphrase", [{ id: "doc1", name: "notes.txt", passages }], true);
    shadow.hook("route", { question: "q", candidates: [{ botId: "b", name: "B", documents: [{ id: "doc1", name: "notes.txt", passages }] }], history: [], notes: "" }, { calls: [], decision: null });
    // A PDF's pages cut the same way.
    shadow.hook("chunk", { kind: "pages", name: "p.pdf", texts: ["the passphrase is correct horse", "battery staple"] }, { passages: [], pages: [] });
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts()).toMatchObject({ rank: { compared: 0, skipped: 1 }, route: { compared: 0, skipped: 1 }, chunk: { compared: 0, skipped: 1 } });
  });

  it("sends a comparison once more when its kept-alive connection is reset before any reply, rather than count it failed", async () => {
    const dir = mkdtempSync("/tmp/omb-shadow-");
    const socketPath = join(dir, "app.sock");
    const sockets = new Set<Socket>();
    const reply = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 27\r\nconnection: keep-alive\r\n\r\n{"match":true,"differs":[]}';
    // Each connection answers its first comparison and resets on the next, as the app closing an idle one would.
    const server = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      let buffered = "";
      let count = 0;
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("latin1");
        const end = buffered.indexOf("\r\n\r\n");
        const length = Number(/content-length: (\d+)/i.exec(buffered.slice(0, end))?.[1] ?? 0);
        if (end === -1 || buffered.length < end + 4 + length) return;
        buffered = buffered.slice(end + 4 + length);
        if (count++ === 0) socket.write(reply);
        else socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact"], log: () => {} });
    shadow.hook("redact", "first", "first");
    await shadow.settled();
    shadow.hook("redact", "second", "second");
    await shadow.settled();
    expect(shadow.counts().redact).toMatchObject({ compared: 2, failed: 0 });
    expect(sockets.size).toBe(2);
  });

  it("sends a text to de-identify scrubbed as redaction scrubs it, so no held mask cuts a key shape short", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact", "deidentify"], log: () => {} });
    const held = new HeldSecrets({ version: 1, secretValues: () => ["Harbour-pass-4711"] });
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    setShadowHook(shadow.hook);
    for (const text of ["The login token: Harbour-pass-4711. Keep it.", "send Authorization: Bearer Harbour-pass-4711/x now", "db postgres://u:Harbour-pass-4711x@db.test/x"]) {
      asked.length = 0;
      redactSecretsInText(text);
      deidentify(text);
      await shadow.settled();
      const sent = (library: string) => asked.filter((one) => one.path.endsWith(`/${library}`)).at(-1)!.body.text;
      expect(sent("deidentify")).toBe(sent("redact"));
      expect(JSON.stringify(asked)).not.toContain("Harbour");
    }
  });

  it("skips a text that spells a held value another way beside the value itself, whatever the masks cut", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact", "deidentify"], log: () => {} });
    // "Horse" is held too: its exact mask must not hide the other spelling of the longer value around it.
    const held = new HeldSecrets({ version: 1, secretValues: () => ["correct-horse-battery-staple", "Horse"] });
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    setShadowHook(shadow.hook);
    const saved = "saved correct-horse-battery-staple.";
    const respelled = [
      `${saved} retry token: Correct- Horse Battery Staple`,
      `${saved} send Bearer CORRECT-HORSE- Battery Staple`,
      `${saved} api_key=Correct-Horse Battery Staple`,
      "retry token: Correct- Horse Battery Staple",
    ];
    for (const text of respelled) {
      redactSecretsInText(text);
      deidentify(text);
    }
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts()).toMatchObject({ redact: { compared: 0 }, deidentify: { compared: 0, skipped: respelled.length } });
    // The values as they are saved are masked, and that text is compared.
    redactSecretsInText(`${saved} Ask the Horse.`);
    await shadow.settled();
    expect(asked.map((one) => one.body.text)).toEqual(["saved \u2022\u2022\u2022\u2022\u2022\u2022. Ask the \u2022\u2022\u2022\u2022\u2022\u2022."]);
  });

  it.each([
    ["another held value inside the spelling", "retry Correct Horse (Zebra9) Battery Staple"],
    ["a one-time code inside the spelling", "retry Correct-Horse 448812 Battery-Staple"],
    ["a key-shape mask cutting the spelling with another held value in it", "retry token: Correct-Horse Zebra9 Battery-Staple"],
    ["a held part of the value beside another held value inside the spelling", "retry Correct Horse (Zebra9) Battery Staple, says Horse"],
    ["a spelling sharing letters with the value itself", "alpha-beta-alpha BETA ALPHA"],
    ["a spelling running into the value from before", "ALPHA BETA alpha-beta-alpha"],
  ])("skips a held value spelled another way: %s", async (_what, text) => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact"], log: () => {} });
    const held = new HeldSecrets({ version: 1, secretValues: () => ["correct-horse-battery-staple", "Zebra9", "alpha-beta-alpha", ...(text.endsWith("says Horse") ? ["Horse"] : [])] });
    held.remember("448812", "code");
    cleanups.push(addHeldSecretScrubber((one) => held.scrub(one), () => held.state(), () => held.texts()));
    shadow.hook("redact", text, "answer");
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts().redact).toMatchObject({ compared: 0, skipped: 1 });
    // The values as they are saved, one running into itself too, are masked, and that text is compared.
    shadow.hook("redact", "alpha-beta-alpha-beta-alpha, Zebra9, 448812 and correct-horse-battery-staple.", "answer");
    await shadow.settled();
    expect(asked.map((one) => one.body.text)).toEqual([`${HELD_SECRET_MASK}, ${HELD_SECRET_MASK}, ${HELD_SECRET_MASK} and ${HELD_SECRET_MASK}.`]);
  });

  it("skips a text holding a held value in another layout (its whitespace rewritten), and sends one near it (CONTINUE C1)", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact", "deidentify", "analytics"], log: () => {} });
    const SECRET = "Blue  Horse 42x";
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(SECRET, "******"), () => ({ generation: 1, holds: true, forms: [SECRET] })));
    shadow.hook("redact", "The door code is Blue Horse 42x for the store.", "The door code is Blue Horse 42x for the store.");
    shadow.hook("deidentify", "The door code is Blue\nHorse\t42x for the store.", { text: "The door code is Blue\nHorse\t42x for the store.", found: [] });
    shadow.hook("redact", "The door code is Blue Horse 41x for the store.", "The door code is Blue Horse 41x for the store.");
    shadow.hook("analytics", { kind: "render", result: { title: "Blue Horse 42x" } }, { text: "Door" });
    shadow.hook("analytics", { kind: "render", result: { title: "Blue Horse 41x" } }, { text: "Door" });
    await shadow.settled();
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(asked)).not.toContain("42x");
    expect(shadow.counts()).toMatchObject({ redact: { compared: 1, skipped: 1 }, deidentify: { compared: 0, skipped: 1 }, analytics: { compared: 1, skipped: 1 } });
  });

  it("skips a text holding a held value in another layout that another held value lies inside or overlaps (CONTINUE C1)", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["redact", "deidentify"], log: () => {} });
    const saved = ["Kestrel  Harbour 8812", "Osprey\tQuay"];
    const held = new HeldSecrets({ version: 1, secretValues: () => saved });
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    const cards = new SecretVault();
    cards.mintRef({ botId: "b", threadId: "t" }, "card", "Harbour");
    cards.mintRef({ botId: "b", threadId: "t" }, "card", "Quay 4471");
    cleanups.push(addHeldSecretScrubber((text) => cards.scrub(text), () => cards.heldState(), () => cards.texts()));
    shadow.hook("redact", "The gate code is Kestrel Harbour 8812 now.", "The gate code is Kestrel Harbour 8812 now.");
    shadow.hook("deidentify", "The store code is Osprey Quay 4471 now.", { text: "The store code is Osprey Quay 4471 now.", found: [] });
    // Held words alone, and as the scrubbers match the value: masked and sent.
    shadow.hook("redact", "The gate code is Kestrel  Harbour 8812 now, and Harbour is open.", "x");
    await shadow.settled();
    expect(JSON.stringify(asked)).not.toMatch(/Kestrel|8812|Osprey|4471/u);
    expect(shadow.counts()).toMatchObject({ redact: { compared: 1, skipped: 1 }, deidentify: { compared: 0, skipped: 1 } });
  });

  it("sends the Python app no piece of a Knowledge Base value in another layout as the masking is shown it (CONTINUE C1)", async () => {
    const filler = (count: number) => Array.from({ length: count }, (_, index) => `Ward round ${index} starts after the morning handover.`).join(" ");
    const rows = Array.from({ length: 30 }, (_, index) => `${index},Ward ${index},short note ${index} for the ward round`);
    const files = [
      { name: "notes.txt", value: "Blue  Horse 42x", near: "Blue Horse 41x", text: (value: string) => `${filler(20)}\n\nThe door code is ${value} for the store.\n\n${filler(20)}` },
      { name: "notes.txt", value: "Kestrel\t9 Harbour", near: "Kestrel 9 Osprey", text: (value: string) => `${filler(20)}\n\nThe door code is ${value} for the store.\n\n${filler(20)}` },
      { name: "staff.csv", value: "line one\r\nline two-Zq81", near: "line one\nline two-Zq80", text: (value: string) => ["id,owner,notes", ...rows, `99,Admin,"door ${value} end"`].join("\r\n") },
    ];
    for (const { name, value, near, text } of files) {
      for (const hosted of [true, false]) {
        const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
        const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["deidentify", "redact"], log: () => {} });
        const values: string[] = [value];
        const held = new HeldSecrets({ version: 1, secretValues: () => values });
        const remove = addHeldSecretScrubber((scrubbed) => held.scrub(scrubbed), () => held.state());
        try {
          setShadowHook(shadow.hook);
          searchablePassages([{ id: `${name}-${hosted}`, name, passages: unshadowedChunk(name, text(value)) } as never], hosted ? HOSTED_MASKING : LOCAL_MASKING);
          searchablePassages([{ id: `${name}-${hosted}-near`, name, passages: unshadowedChunk(name, text(near)) } as never], hosted ? HOSTED_MASKING : LOCAL_MASKING);
          await shadow.settled();
        } finally {
          setShadowHook(null);
          remove();
        }
        const sent = JSON.stringify(asked).replace(/\\[rnt]|\s+/gu, "");
        expect(sent).not.toContain(value.replace(/\s+/gu, "").slice(-8));
        expect(sent).toContain(near.replace(/\s+/gu, "").slice(-8));
        expect(Object.values(shadow.counts()).reduce((sum, { skipped }) => sum + skipped, 0)).toBeGreaterThan(0);
      }
    }
  });

  it("reads a CSV's or a table's passages on without the header each repeats, and any file's stored text", () => {
    const SECRET = "Tr0ub4dor&3-long-key";
    // Saying what it masks, as the server's scrubbers do: a search across passages cannot read one that does not.
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(SECRET, "******"), () => ({ generation: 1, holds: true, forms: [SECRET] })));
    // A long cell cut in two: the second passage starts again with the header.
    expect(heldAcrossPassages(["name,note\nada,the key is Tr0ub4dor", "name,note\n&3-long-key and more"])).toBe(true);
    expect(heldAcrossPassages(["name,note\nada,the key is Tr0ub", "name,note\nbob,4dor&3-long-key"])).toBe(false);
    expect(heldAcrossPassages([SECRET])).toBe(false);
    // A held value with a line or a paragraph break in it, cut there: read on as the chunker joined it.
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("Line one of the key\nline two of the key", "******"), () => ({ generation: 1, holds: true, forms: ["Line one of the key\nline two of the key"] })));
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("Part one of the note\n\npart two of the note", "******"), () => ({ generation: 1, holds: true, forms: ["Part one of the note\n\npart two of the note"] })));
    expect(heldAcrossPassages(["the key: Line one of the key", "line two of the key, kept"])).toBe(true);
    expect(heldAcrossPassages(["the note: Part one of the note", "part two of the note, kept"])).toBe(true);
    expect(heldInLabelledPassages([{ name: "a.txt", passages: ["nothing", "here"], text: `saved with ${SECRET}` }])).toBe(true);
    expect(heldInLabelledPassages([{ name: "a.txt", passages: ["nothing", "here"], text: "saved plainly" }])).toBe(false);
  });

  it("holds up to 8 structured comparisons of a library while the app starts, and sends them, one at a time, once it is ready", async () => {
    const { socketPath, asked, peak } = await app(() => ({ body: { match: true, differs: [] }, delayMs: 5 }));
    let status: PythonAppStatus = "starting";
    let ready: (value: boolean) => void = () => {};
    const starting = { ...sidecar(socketPath), status: () => status, whenReady: () => new Promise<boolean>((resolve) => { ready = resolve; }) };
    const shadow = createShadow({ sidecar: starting, libraries: ["tick", "redact"], log: () => {} });
    expect(shadow.hook.room?.("tick")).toBe(true);
    for (let index = 0; index < 10; index += 1) shadow.hook("tick", { fn: "tick", index }, { segments: [] });
    shadow.hook("redact", "x", "x");
    expect(shadow.hook.room?.("tick")).toBe(false);
    expect(shadow.counts().tick).toMatchObject({ compared: 0, dropped: 3 });
    expect(shadow.counts().redact).toMatchObject({ dropped: 1 });
    expect(asked).toEqual([]);
    status = "ready";
    ready(true);
    await shadow.settled();
    expect(asked.map((one) => (one.body as unknown as { input: { index: number } }).input.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(peak()).toBe(1);
    expect(shadow.counts().tick).toMatchObject({ compared: 8, dropped: 3, failed: 0 });
  });

  it("drops what it held once it is 30 s old or the app stops, and holds no more than 8 MB", async () => {
    let clock = 1_000_000;
    let status: PythonAppStatus = "starting";
    const late = { ...sidecar("/tmp/omb-shadow-nobody.sock"), status: () => status, whenReady: async () => { clock += 30_000; return false; } };
    const shadow = createShadow({ sidecar: late, libraries: ["tick", "rank"], log: () => {}, now: () => clock });
    shadow.hook("tick", { fn: "recover" }, { segments: [] });
    shadow.hook("tick", { fn: "startup" }, { segments: [] });
    for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(shadow.counts().tick).toMatchObject({ compared: 0, dropped: 2 });
    const half = "x".repeat(4.5 * 1024 * 1024);
    shadow.hook("rank", { half }, {});
    shadow.hook("rank", { half }, {});
    expect(shadow.counts().rank).toMatchObject({ dropped: 1 });
    status = "stopped";
    expect(shadow.hook.room?.("rank")).toBe(false);
    await shadow.settled();
    expect(shadow.counts().rank).toMatchObject({ compared: 0, dropped: 3 });
  });

  it("never leaves its wait while anything is held, though the app's timer fires early", async () => {
    let clock = 1_000_000, early = 1;
    const late = { ...sidecar("/tmp/omb-shadow-nobody.sock"), status: () => "starting" as const, whenReady: async (ms: number) => { clock += Math.max(0, ms - early); return false; } };
    const shadow = createShadow({ sidecar: late, libraries: ["tick"], log: () => {}, now: () => clock });
    for (let index = 0; index < 8; index += 1) shadow.hook("tick", { fn: "tick", index }, { segments: [] });
    await turns();
    expect(shadow.counts().tick).toMatchObject({ dropped: 8 });
    expect(shadow.hook.room?.("tick")).toBe(true);
    early = 1_000; // a second early, past any slack: each wait still takes the oldest
    for (let index = 0; index < 8; index += 1) shadow.hook("tick", { fn: "tick", index }, { segments: [] });
    await turns();
    expect(shadow.counts().tick).toMatchObject({ dropped: 16, compared: 0 });
    expect(shadow.hook.room?.("tick")).toBe(true);
  });

  it("drops only what has expired when a wait runs out, and sends the rest once the app is ready", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    let clock = 1_000_000, waits = 0;
    let status: PythonAppStatus = "starting";
    const slow = { ...sidecar(socketPath), status: () => status, whenReady: async (ms: number) => {
      if (++waits === 1) { clock += ms; return false; }
      status = "ready";
      return true;
    } };
    const shadow = createShadow({ sidecar: slow, libraries: ["tick"], log: () => {}, now: () => clock });
    shadow.hook("tick", { fn: "recover" }, { segments: [] });
    clock += 10_000;
    shadow.hook("tick", { fn: "startup" }, { segments: [] });
    await turns();
    await shadow.settled();
    expect(fns(asked)).toEqual(["startup"]);
    expect(shadow.counts().tick).toMatchObject({ compared: 1, dropped: 1 });
  });

  it("sends nothing it held for 30 s or more once the app is ready", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const { state, sidecar: starting } = startingSidecar(socketPath);
    let clock = 1_000_000;
    const shadow = createShadow({ sidecar: starting, libraries: ["tick"], log: () => {}, now: () => clock });
    shadow.hook("tick", { fn: "recover" }, { segments: [] });
    clock += 10_000;
    shadow.hook("tick", { fn: "startup" }, { segments: [] });
    clock += 20_000;
    state.status = "ready";
    state.ready(true);
    await shadow.settled();
    expect(fns(asked)).toEqual(["startup"]);
    expect(shadow.counts().tick).toMatchObject({ compared: 1, dropped: 1 });
  });

  it("drops a held comparison it has no slot for when the app is ready, rather than pass the in-flight cap", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] }, delayMs: 50 }));
    const { state, sidecar: starting } = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: starting, libraries: ["tick"], log: () => {}, maxInFlight: 1 });
    shadow.hook("tick", { fn: "recover" }, { segments: [] });
    state.status = "ready";
    shadow.hook("tick", { fn: "tick" }, { segments: [] });
    state.ready(true);
    await shadow.settled();
    expect(fns(asked)).toEqual(["tick"]);
    expect(shadow.counts().tick).toMatchObject({ compared: 1, dropped: 1 });
  });

  it("holds again while the app restarts after a crash, with the bytes what it sent gave back", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const { state, sidecar: starting } = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: starting, libraries: ["rank"], log: () => {} });
    const large = "x".repeat(5 * 1024 * 1024);
    shadow.hook("rank", { large, launch: 1 }, {});
    state.status = "ready";
    state.ready(true);
    await shadow.settled();
    state.status = "restarting";
    expect(shadow.hook.room?.("rank")).toBe(true);
    shadow.hook("rank", { large, launch: 2 }, {});
    expect(asked).toHaveLength(1);
    state.status = "ready";
    state.ready(true);
    await shadow.settled();
    expect(asked.map((one) => (one.body as unknown as { input: { launch: number } }).input.launch)).toEqual([1, 2]);
    expect(shadow.counts().rank).toMatchObject({ compared: 2, dropped: 0 });
  });

  it("skips a structure holding a held secret as a number's text", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["analytics"], log: () => {} });
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("4321", "\u2022".repeat(6))));
    shadow.hook("analytics", { kind: "render", result: { rows: [["Clinic", 4321]] } }, { text: "Clinic 4,321" });
    shadow.hook("analytics", { kind: "render", result: { rows: [["Clinic", 4.321e3]] } }, { text: "Clinic 4,321" });
    shadow.hook("analytics", { kind: "render", result: { rows: [["Clinic", 4320]] } }, { text: "Clinic 4,320" });
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).not.toContain("4321");
    expect(shadow.counts().analytics).toMatchObject({ compared: 1, skipped: 2 });
  });

  it("asks a library's own held check only once it would send the comparison, and counts what it holds as skipped", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    let checks = 0;
    const check = (held: boolean) => () => { checks += 1; return held; };
    const starting = createShadow({ sidecar: sidecar(socketPath, "starting"), libraries: ["analytics"], log: () => {} });
    starting.hook("analytics", { kind: "plan" }, {}, check(false));
    const full = createShadow({ sidecar: sidecar(socketPath), libraries: ["analytics"], log: () => {}, maxInFlight: 0 });
    full.hook("analytics", { kind: "plan" }, {}, check(false));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["analytics"], log: () => {} });
    shadow.hook("analytics", { kind: "plan", text: "x".repeat(8 * 1024 * 1024 + 1) }, {}, check(false));
    shadow.hook("analytics", { kind: "plan", text: "\u0639".repeat(4.5 * 1024 * 1024) }, {}, check(false));
    expect(checks).toBe(0);
    shadow.hook("analytics", { kind: "plan", n: 1 }, {}, check(true));
    shadow.hook("analytics", { kind: "plan", n: 2 }, {}, check(false));
    setShadowHook(shadow.hook);
    shadowed("analytics", { kind: "plan", n: 3 }, {}, () => { throw new Error("the check failed"); });
    await shadow.settled();
    expect(checks).toBe(2);
    expect(asked.map(({ body }) => body)).toEqual([{ input: { kind: "plan", n: 2 }, output: {} }]);
    expect(starting.counts().analytics).toMatchObject({ dropped: 1, skipped: 0 });
    expect(full.counts().analytics).toMatchObject({ dropped: 1, skipped: 0 });
    expect(shadow.counts().analytics).toMatchObject({ compared: 1, dropped: 2, skipped: 2 });
  });

  it("scrubs nothing while no held secret is, and each distinct text once while one is", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["analytics"], log: () => {} });
    const scrubbed: string[] = [];
    const state = { generation: 1, holds: false };
    cleanups.push(addHeldSecretScrubber((text) => { scrubbed.push(text); return text; }, () => state));
    const input = { kind: "plan", rows: [["a", 1], ["a", 1]] };
    shadow.hook("analytics", input, {});
    expect(scrubbed).toEqual([]);
    state.holds = true;
    shadow.hook("analytics", input, {});
    await shadow.settled();
    expect(scrubbed.sort()).toEqual(["1", "a", "input", "kind", "output", "plan", "rows"]);
    expect(asked).toHaveLength(2);
  });

  it("scrubs a text once across comparisons while the held secrets stay the same, and again once they change", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["analytics"], log: () => {} });
    const held = new Set<string>();
    const state = { generation: 1, holds: true };
    let scrubs = 0;
    cleanups.push(addHeldSecretScrubber((text) => {
      if (text === "Amman clinic") scrubs += 1;
      return held.has(text) ? "•".repeat(6) : text;
    }, () => state));
    for (const kind of ["plan", "compile", "render"]) shadow.hook("analytics", { kind, catalog: "Amman clinic" }, {});
    expect(scrubs).toBe(1);
    held.add("Amman clinic");
    state.generation = 2;
    shadow.hook("analytics", { kind: "plan", catalog: "Amman clinic" }, {});
    await shadow.settled();
    expect(scrubs).toBe(2);
    expect(asked).toHaveLength(3);
    expect(shadow.counts().analytics).toMatchObject({ compared: 3, skipped: 1 });
  });

  it("checks what it queued while the app started only as it sends it: against the secrets held then, its library's check last", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    let status: PythonAppStatus = "starting";
    let ready: (value: boolean) => void = () => {};
    const starting = { ...sidecar(socketPath), status: () => status, whenReady: () => new Promise<boolean>((resolve) => { ready = resolve; }) };
    const shadow = createShadow({ sidecar: starting, libraries: ["analytics", "tick"], log: () => {}, maxInFlight: 1 });
    let checks = 0;
    const check = (held: boolean) => () => { checks += 1; return held; };
    shadow.hook("analytics", { kind: "plan", n: 1 }, {}, check(false));
    shadow.hook("analytics", { kind: "plan", n: 2 }, {}, check(true));
    shadow.hook("analytics", { kind: "plan", n: 3, note: "saved while it started" }, {}, check(false));
    shadow.hook("tick", { fn: "startup", note: "saved while it started" }, { segments: [] });
    expect(checks).toBe(0);
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("saved while it started", "•".repeat(6))));
    status = "ready";
    ready(true);
    await shadow.settled();
    expect(checks).toBe(2);
    expect(asked.map(({ body }) => body)).toEqual([{ input: { kind: "plan", n: 1 }, output: {} }]);
    expect(JSON.stringify(asked)).not.toContain("saved while it started");
    expect(shadow.counts()).toMatchObject({ analytics: { compared: 1, skipped: 2, dropped: 0 }, tick: { compared: 0, skipped: 1, dropped: 0 } });
  });
});

describe("the shadow client's own faults", () => {
  it("counts a comparison queued as its wait ends, whichever turn it comes in", async () => {
    const dropped: number[] = [];
    for (let depth = 0; depth < 8; depth += 1) {
      let clock = 1_000_000;
      const late = { ...sidecar("/tmp/omb-shadow-nobody.sock"), status: () => "starting" as const, whenReady: async () => { clock += 30_000; return false; } };
      const shadow = createShadow({ sidecar: late, libraries: ["tick"], log: () => {}, now: () => clock });
      shadow.hook("tick", { fn: "tick", index: 0 }, { segments: [] });
      let turn: Promise<unknown> = Promise.resolve();
      for (let at = 0; at < depth; at += 1) turn = turn.then(() => undefined);
      void turn.then(() => shadow.hook("tick", { fn: "tick", index: 1 }, { segments: [] }));
      for (let wait = 0; wait < 10; wait += 1) await new Promise((resolve) => setImmediate(resolve));
      dropped.push(shadow.counts().tick!.dropped);
      await shadow.settled();
    }
    expect(dropped).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
  });

  it("sends nothing a scrub could not check, counting it skipped", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["route"], log: () => {} });
    cleanups.push(addHeldSecretScrubber(() => { throw new Error("the scrub broke"); }, () => ({ generation: 1, holds: true })));
    shadow.hook("route", { question: "Dose?", candidates: [], history: [] }, { calls: [], decision: null });
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts().route).toMatchObject({ compared: 0, skipped: 1, failed: 0 });
  });

  it("drops what it queued once it is 30 s old, though the app is ready by then", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    let clock = 1_000_000;
    let status: PythonAppStatus = "starting";
    const slow = { ...sidecar(socketPath), status: () => status, whenReady: async () => { clock += 30_000; status = "ready"; return true; } };
    const shadow = createShadow({ sidecar: slow, libraries: ["tick"], log: () => {}, now: () => clock });
    shadow.hook("tick", { fn: "startup" }, { segments: [] });
    for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts().tick).toMatchObject({ compared: 0, dropped: 1 });
  });

  it("counts a comparison once though its log throws", async () => {
    const shadow = createShadow({ sidecar: sidecar("/tmp/omb-shadow-nobody.sock"), libraries: ["rank"], log: () => { throw new Error("the log broke"); } });
    shadow.hook("rank", { passages: ["x".repeat(8 * 1024 * 1024 + 1)] }, {});
    shadow.hook("rank", { passages: ["y"] }, {});
    await shadow.settled();
    expect(shadow.counts().rank).toMatchObject({ dropped: 1, failed: 1, skipped: 0, compared: 0 });
  });
});

describe.runIf(process.platform !== "win32")("a secret saved while the app starts", () => {
  /** A sidecar that starts, and is ready once `go` is called. */
  const startingSidecar = (socketPath: string) => {
    let status: PythonAppStatus = "starting";
    let ready: (value: boolean) => void = () => {};
    return {
      sidecar: { ...sidecar(socketPath), status: () => status, whenReady: () => status === "ready" ? Promise.resolve(true) : new Promise<boolean>((resolve) => { ready = resolve; }) },
      go: () => { status = "ready"; ready(true); },
    };
  };
  /** The Vault's own held secrets, as index.ts registers them. */
  const vault = () => {
    const dir = mkdtempSync("/tmp/omb-shadow-vault-");
    const store = new VaultStore({ dataDir: dir });
    const held = new HeldSecrets(store);
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state()));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return (value: string) => { store.saveSecret({ name: "Archive", value, source: "card", bots: ["notes"] }); };
  };
  const sent = (asked: Asked[], text: string) => asked.filter((one) => JSON.stringify(one.body).includes(text)).map((one) => one.path);

  it("checks a Knowledge Base answer's queued rank and answer comparisons for it, in another case too", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const save = vault();
    const app2 = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: app2.sidecar, libraries: ["rank", "answer"], log: () => {} });
    setShadowHook(shadow.hook);
    const replies = [JSON.stringify({ parts: [{ source: 1, quote: "The archive code is ZEBRAPASS99 for the clinic." }] }), JSON.stringify({ supported: [true] })];
    const generate = async () => replies.shift() ?? JSON.stringify({ parts: [null] });
    await answerFromKnowledge("What is the archive code?", [{ id: "codes", name: "Codes.md", passages: ["The archive code is ZEBRAPASS99 for the clinic.", "Send expense claims to Finance."] }], generate);
    save("zebrapass99");
    app2.go();
    await shadow.settled();
    expect(sent(asked, "ZEBRAPASS99")).toEqual([]);
    expect(shadow.counts()).toMatchObject({ rank: { compared: 0, skipped: 1 }, answer: { compared: 0, skipped: 1 } });
  });

  it("checks a teammate's queued brief for it, in another case too", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const save = vault();
    const app2 = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: app2.sidecar, libraries: ["rank"], log: () => {} });
    setShadowHook(shadow.hook);
    passagesForBrief("what is the archive code", [{ id: "d1", name: "notes.txt", passages: ["The archive code is ZEBRAPASS99 for the clinic."] }], true);
    save("zebrapass99");
    app2.go();
    await shadow.settled();
    expect(sent(asked, "ZEBRAPASS99")).toEqual([]);
    expect(shadow.counts().rank).toMatchObject({ compared: 0, skipped: 1 });
  });

  it("skips a queued comparison with no check of its own once a secret is held that was not when it was queued", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const state = { generation: 1, holds: true };
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("zebrapass99", "•".repeat(6)), () => state));
    const app2 = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: app2.sidecar, libraries: ["tick"], log: () => {} });
    shadow.hook("tick", { fn: "tick", note: "ZEBRAPASS99" }, { segments: [] });
    state.generation = 2;
    shadow.hook("tick", { fn: "tick", note: "after" }, { segments: [] });
    app2.go();
    await shadow.settled();
    expect(asked.map(({ body }) => body)).toEqual([{ input: { fn: "tick", note: "after" }, output: { segments: [] } }]);
    expect(shadow.counts().tick).toMatchObject({ compared: 1, skipped: 1 });
  });

  it("sends a queued comparison with no check of its own though a scrubber that holds nothing registers meanwhile", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const app2 = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: app2.sidecar, libraries: ["tick"], log: () => {} });
    shadow.hook("tick", { fn: "recover" }, { segments: [] });
    cleanups.push(addHeldSecretScrubber((text) => text, () => ({ generation: 0, holds: false })));
    app2.go();
    await shadow.settled();
    expect(asked).toHaveLength(1);
    expect(shadow.counts().tick).toMatchObject({ compared: 1, skipped: 0 });
  });

  it("checks a queued analytics comparison as it was sent, not as its plan was changed after", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    vault()("zebrapass99");
    const app2 = startingSidecar(socketPath);
    const shadow = createShadow({ sidecar: app2.sidecar, libraries: ["analytics"], log: () => {} });
    setShadowHook(shadow.hook);
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [{ column: "clinic", values: ["ZEBRAPASS99"] }], time: { preset: "all_time" as const } };
    try {
      compilePlan(plan as never, clinicCatalog, Date.UTC(2026, 10, 18, 6));
    } catch {
      // A refusal is shown too.
    }
    plan.filters[0]!.values[0] = "Amman";
    app2.go();
    await shadow.settled();
    expect(sent(asked, "ZEBRAPASS99")).toEqual([]);
    expect(shadow.counts().analytics).toMatchObject({ compared: 0, skipped: 1 });
  });
});

describe.runIf(process.platform !== "win32")("the held secrets' generation, with the scrubbers the server registers", () => {
  const dataDir = () => {
    const dir = mkdtempSync("/tmp/omb-shadow-held-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const vault = () => {
    const store = new VaultStore({ dataDir: dataDir() });
    const held = new HeldSecrets(store);
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state()));
    return { store, held };
  };
  const mailbox = () => {
    const email = createEmailService({ dataDir: dataDir(), publicOnly: false, refusal: null });
    cleanups.push(addHeldSecretScrubber((text) => email.scrub(text), email.heldState));
    const account = (password: string) => ({ address: "a@example.test", username: "a", password, connectedAt: 1, imap: { host: "imap.example.test", port: 993, secure: true } }) as never;
    return { put: (password: string) => email.store.put(account(password)) };
  };
  /** Shows the chunk shadow, which has no check of its own, one text, and says what became of it. */
  const chunkOnce = async (shadow: ReturnType<typeof createShadow>, text: string): Promise<string> => {
    const before = shadow.counts().chunk!;
    shadow.hook("chunk", { kind: "text", name: "notes.txt", text, balanced: false }, { passages: [text] });
    await shadow.settled();
    const after = shadow.counts().chunk!;
    return after.compared > before.compared ? "sent" : after.skipped > before.skipped ? "skipped" : "other";
  };
  const ready = async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    return { asked, shadow: createShadow({ sidecar: sidecar(socketPath), libraries: ["chunk"], log: () => {} }) };
  };

  it("checks again a text it found clean once a mailbox's password is saved, or changed", async () => {
    const { shadow } = await ready();
    vault().held.remember("unrelated-pw-1", "password");
    const email = mailbox();
    expect(await chunkOnce(shadow, "mailbox password mailpass-1111")).toBe("sent");
    email.put("mailpass-1111");
    expect(await chunkOnce(shadow, "mailbox password mailpass-1111")).toBe("skipped");
    expect(await chunkOnce(shadow, "new mailbox password mailpass-2222")).toBe("sent");
    email.put("mailpass-2222");
    expect(await chunkOnce(shadow, "new mailbox password mailpass-2222")).toBe("skipped");
  });

  it("holds a one-time code it alone holds", async () => {
    const { shadow, asked } = await ready();
    vault().held.remember("482913", "code");
    expect(await chunkOnce(shadow, "Your code is 482913")).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it("checks again a text it found clean once another scrubber holds a value at the same generation the first one held", async () => {
    const { shadow } = await ready();
    const { store } = vault();
    const saved = store.saveSecret({ name: "A", value: "aval-1111", source: "card", bots: ["b"] });
    const secrets = new SecretVault();
    cleanups.push(addHeldSecretScrubber((text) => secrets.scrub(text), () => secrets.heldState()));
    expect(await chunkOnce(shadow, "the vault said vvalue-2222")).toBe("sent");
    store.removeSecret(saved.id);
    secrets.mintRef({ botId: "b", threadId: "t1" }, "v", "vvalue-2222");
    expect(await chunkOnce(shadow, "the vault said vvalue-2222")).toBe("skipped");
  });

  it("skips a held text every time, and no text a scrubber that cannot say what it holds holds", async () => {
    const { shadow, asked } = await ready();
    const { store } = vault();
    store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
    expect([await chunkOnce(shadow, "code zebrapass99"), await chunkOnce(shadow, "code zebrapass99")]).toEqual(["skipped", "skipped"]);
    expect(await chunkOnce(shadow, "statelessheld-77 here")).toBe("sent");
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("statelessheld-77", "•".repeat(6))));
    expect(await chunkOnce(shadow, "statelessheld-77 here")).toBe("skipped");
    expect(asked).toHaveLength(1);
  });

  it("skips a queued comparison with no check of its own while a scrubber cannot say what it holds, a fold saved meanwhile", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const { store } = vault();
    cleanups.push(addHeldSecretScrubber((text) => text, () => { throw new Error("state broke"); }));
    let status: PythonAppStatus = "starting";
    let go: (value: boolean) => void = () => {};
    const starting = { ...sidecar(socketPath), status: () => status, whenReady: () => new Promise<boolean>((resolve) => { go = resolve; }) };
    const shadow = createShadow({ sidecar: starting, libraries: ["chunk"], log: () => {} });
    shadow.hook("chunk", { kind: "text", name: "n", text: "Archive ZEBRAPASS99", balanced: false }, { passages: ["Archive ZEBRAPASS99"] });
    store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
    status = "ready";
    go(true);
    await shadow.settled();
    expect(asked).toEqual([]);
    expect(shadow.counts().chunk).toMatchObject({ compared: 0, skipped: 1 });
  });

  it("checks again a text it found clean once a Vault value it holds is saved, saved again after its removal, or edited to it", async () => {
    const { shadow } = await ready();
    const { store } = vault();
    store.saveSecret({ name: "Other", value: "unrelated-1234", source: "card", bots: ["b"] });
    const steps: string[] = [await chunkOnce(shadow, "The archive word is zebrapass99.")];
    const saved = store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
    steps.push(await chunkOnce(shadow, "The archive word is zebrapass99."));
    store.removeSecret(saved.id);
    steps.push(await chunkOnce(shadow, "The archive word is zebrapass99."));
    store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
    steps.push(await chunkOnce(shadow, "The archive word is zebrapass99."));
    const item = store.saveSecret({ name: "Edit", value: "firstvalue-11", source: "card", bots: ["b"] });
    steps.push(await chunkOnce(shadow, "it was secondvalue-22"));
    store.updateSecret(item.id, { value: "secondvalue-22" });
    steps.push(await chunkOnce(shadow, "it was secondvalue-22"));
    store.updateSecret(item.id, { value: "firstvalue-11" });
    steps.push(await chunkOnce(shadow, "it was secondvalue-22"));
    store.updateSecret(item.id, { value: "secondvalue-22" });
    steps.push(await chunkOnce(shadow, "it was secondvalue-22"));
    expect(steps).toEqual(["sent", "skipped", "sent", "skipped", "sent", "skipped", "sent", "skipped"]);
  });

  it("checks again a text it found clean once a scrubber holding it registers again", async () => {
    const { shadow } = await ready();
    vault().held.remember("unrelated-pw-1", "password");
    const store = new VaultStore({ dataDir: dataDir() });
    const held = new HeldSecrets(store);
    const scrub = (text: string) => held.scrub(text);
    const remove = addHeldSecretScrubber(scrub, () => held.state());
    store.saveSecret({ name: "B", value: "bvalue-4242", source: "card", bots: ["b"] });
    expect(await chunkOnce(shadow, "value kept by B: bvalue-4242")).toBe("skipped");
    remove();
    expect(await chunkOnce(shadow, "value kept by B: bvalue-4242")).toBe("sent");
    cleanups.push(addHeldSecretScrubber(scrub, () => held.state()));
    expect(await chunkOnce(shadow, "value kept by B: bvalue-4242")).toBe("skipped");
  });

  it("skips a queued comparison with no check of its own once a fold of it is saved while it waits, and sends it otherwise", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const { store } = vault();
    store.saveSecret({ name: "Other", value: "unrelated-1234", source: "card", bots: ["b"] });
    const counts: unknown[] = [];
    for (const save of [false, true]) {
      let status: PythonAppStatus = "starting";
      let go: (value: boolean) => void = () => {};
      const starting = { ...sidecar(socketPath), status: () => status, whenReady: () => new Promise<boolean>((resolve) => { go = resolve; }) };
      const shadow = createShadow({ sidecar: starting, libraries: ["chunk"], log: () => {} });
      shadow.hook("chunk", { kind: "text", name: "n", text: "Archive ZEBRAPASS99", balanced: false }, { passages: ["Archive ZEBRAPASS99"] });
      if (save) store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
      status = "ready";
      go(true);
      await shadow.settled();
      counts.push(shadow.counts().chunk);
    }
    expect(counts).toMatchObject([{ compared: 1, skipped: 0 }, { compared: 0, skipped: 1 }]);
    expect(asked).toHaveLength(1);
  });

  it("sends no routing whose documents hold a fold of a held value, saved before it or while it waits for the app", async () => {
    const { socketPath, asked } = await app(() => ({ body: { match: true, differs: [] } }));
    const candidates = [
      { botId: "b", name: "B", description: "Archive records.", documents: [{ id: "d", name: "n", passages: ["The archive code is ZEBRAPASS99."] }] },
      { botId: "c", name: "C", description: "Medication doses.", documents: [] },
    ];
    const counts: unknown[] = [];
    for (const during of [false, true]) {
      const { store } = vault();
      let status: PythonAppStatus = during ? "starting" : "ready";
      let go: (value: boolean) => void = () => {};
      const app2 = { ...sidecar(socketPath), status: () => status, whenReady: () => status === "ready" ? Promise.resolve(true) : new Promise<boolean>((resolve) => { go = resolve; }) };
      const shadow = createShadow({ sidecar: app2, libraries: ["route"], log: () => {} });
      setShadowHook(shadow.hook);
      if (!during) store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
      await routeQuestion({ question: "archive code?", candidates, history: [], generate: async () => JSON.stringify({ specialist: 1 }), signal: new AbortController().signal });
      if (during) {
        store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
        status = "ready";
        go(true);
      }
      await shadow.settled();
      setShadowHook(null);
      counts.push(shadow.counts().route);
    }
    expect(asked).toEqual([]);
    expect(counts).toMatchObject([{ compared: 0, skipped: 1 }, { compared: 0, skipped: 1 }]);
  });

  it("asks a Knowledge Base answer's library check again for the answer once a secret is saved after its rank comparison was sent", async () => {
    const { store } = vault();
    store.saveSecret({ name: "Other", value: "unrelated-1234", source: "card", bots: ["b"] });
    const { socketPath, asked } = await app((one) => {
      if (one.path.endsWith("/rank")) store.saveSecret({ name: "Archive", value: "zebrapass99", source: "card", bots: ["b"] });
      return { body: { match: true, differs: [] } };
    });
    let status: PythonAppStatus = "starting";
    let go: (value: boolean) => void = () => {};
    const starting = { ...sidecar(socketPath), status: () => status, whenReady: () => status === "ready" ? Promise.resolve(true) : new Promise<boolean>((resolve) => { go = resolve; }) };
    const shadow = createShadow({ sidecar: starting, libraries: ["rank", "answer"], log: () => {} });
    setShadowHook(shadow.hook);
    const sources = [{ id: "codes", name: "Codes.md", passages: ["The archive code is ZEBRAPASS99 for the clinic.", "Send expense claims to Finance."] }];
    const replies = [JSON.stringify({ parts: [{ source: 1, quote: "Send expense claims to Finance." }] })];
    await answerFromKnowledge("Where do expense claims go?", sources, async () => replies.shift() ?? JSON.stringify({ supported: [true] }));
    status = "ready";
    go(true);
    await shadow.settled();
    expect(asked.map(({ path }) => path)).toEqual(["/internal/shadow/rank"]);
    expect(shadow.counts()).toMatchObject({ rank: { compared: 1 }, answer: { compared: 0, skipped: 1 } });
  });
});

describe.skipIf(process.platform === "win32")("a held value spelled another way", () => {
  const HELD = ["S3cretTenant42", "p\u00e4ssw\u00f6rt1234", "Hunter-Pass-9", "zq7SecretValue"];
  const CODE = "482913";

  /** A shadow of every library with HELD and a one-time code held, none of them masked by the scrub (a respelling is
   * masked by none), and what it sends of each call. */
  async function watching(state = () => ({ generation: 1, holds: true, forms: [...HELD, CODE] })) {
    const { socketPath, asked } = await app(() => ({ body: { match: true } }));
    const shadow = createShadow({ sidecar: sidecar(socketPath), libraries: ["route", "policy", "sql", "redact"], log: () => {} });
    cleanups.push(addHeldSecretScrubber((text) => text, state));
    const sentOf = async (library: "route" | "policy" | "sql" | "redact", inputs: unknown[]) => {
      const sent: unknown[] = [];
      for (const input of inputs) {
        const before = asked.length;
        shadow.hook(library, input, "answer");
        await shadow.settled();
        if (asked.length > before) sent.push(input);
      }
      return sent;
    };
    return { shadow, sentOf };
  }

  const RESPELLED = [
    "https://s3crettenant42.example.com/v1",
    `https://${domainToASCII("p\u00e4ssw\u00f6rt1234")}.example.com/v1`,
    "pa\u0308sswo\u0308rt1234",
    "PASSWORT1234",
    "HUNTER-PASS-9",
    "the hunter pass 9 here",
    "\uff28\uff55\uff4e\uff54\uff45\uff52\uff0d\uff30\uff41\uff53\uff53\uff0d\uff19",
    "Hunter\u200b-Pass\u00ad-9",
    "\u0664\u0668\u0662\u0669\u0661\u0663",
    "ref 14829130",
    "48-29-13",
  ];

  it("shows no comparison holding one: another case, NFD, compatibility forms, punycode, a code beside a digit", async () => {
    const { shadow, sentOf } = await watching();
    for (const text of RESPELLED) {
      expect(await sentOf("route", [{ question: text }]), JSON.stringify(text)).toEqual([]);
      expect(await sentOf("policy", [{ labels: { [text]: "a" } }]), JSON.stringify(text)).toEqual([]);
      expect(await sentOf("redact", [text]), JSON.stringify(text)).toEqual([]);
    }
    expect(await sentOf("route", [{ parts: ["s3cret", "TENANT42"] }, { parts: ["x", "hunter ", "PASS 9"] }])).toEqual([]);
    expect(shadow.counts().route).toEqual({ compared: 0, differed: 0, dropped: 0, failed: 0, skipped: RESPELLED.length + 2 });
  });

  it("still shows what holds none", async () => {
    const { sentOf } = await watching();
    const near = [{ question: "https://s3crettenant43.example.com/v1" }, { parts: ["hunter", "pass"] }, { n: 4829, text: "xn--not-a-label-" }];
    expect(await sentOf("route", near)).toEqual(near);
    expect(await sentOf("redact", ["a secret tenant, 42 of them"])).toHaveLength(1);
  });

  it("shows no SQL that can build a text from pieces while a value is held", async () => {
    const { sentOf } = await watching();
    const statements = [
      "SELECT a FROM t WHERE b = 'zq7Secret' + 'Value'",
      "SELECT a FROM t WHERE b = 'zq7Secret' || 'Value'",
      "SELECT a FROM t WHERE b = CONCAT('zq7Sec', 'retValue')",
      "SELECT a FROM t WHERE b = concat_ws('', 'zq7Sec', 'retValue')",
      "SELECT a FROM t WHERE b = CHAR(122) + CHAR(113)",
      "SELECT a FROM t WHERE b = NCHAR (122)",
      "SELECT a FROM t WHERE b = [char](122)",
      "SELECT a FROM t WHERE b = 0x7A7137536563726574",
      "SELECT a FROM t WHERE b = 'zq7Secret' /* Value */",
      "SELECT a FROM t -- zq7Secret",
    ];
    expect(await sentOf("sql", statements.map((text) => ({ text, policy: {} })))).toEqual([]);
    expect(await sentOf("sql", [{ policy: {} }])).toEqual([]);
    const plain = ["SELECT a, b + c AS d FROM t", "SELECT CAST(a AS varchar(10)) FROM t WHERE b = 'open'"].map((text) => ({ text, policy: {} }));
    expect(await sentOf("sql", plain)).toEqual(plain);
  });

  it("shows everything as before while nothing is held", async () => {
    const { sentOf } = await watching(() => ({ generation: 1, holds: false, forms: [] }));
    const inputs = [{ question: RESPELLED[0] }, { text: "SELECT 'a' + 'b' -- c", policy: {} }];
    expect(await sentOf("route", [inputs[0]])).toEqual([inputs[0]]);
    expect(await sentOf("sql", [inputs[1]])).toEqual([inputs[1]]);
  });

  it("shows nothing while a scrubber fails to say what it holds", async () => {
    const { sentOf } = await watching(() => { throw new Error("state broke"); });
    expect(await sentOf("route", [{ question: "buy milk" }])).toEqual([]);
    expect(await sentOf("redact", ["buy milk"])).toEqual([]);
  });
});
