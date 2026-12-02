// Slice 4d2: OMB_PYTHON_VECTORS, the launch line and the preparation the Python app runs (vectors.ts,
// knowledge-base/embeddings.ts knowledgePreparation).
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { heldCutSinceTexts, heldInText, knowledgePassageTexts, LOCAL_MASKING } from "../knowledge-base/answer.ts";
import { knowledgePreparation, prepareKnowledgeVectors } from "../knowledge-base/embeddings.ts";
import { createMemoryVectorStore } from "../knowledge-base/vector-store.testing.ts";
import { collectionFor } from "../knowledge-base/vector-store.ts";
import { HeldSecrets } from "../vault-store.ts";
import { KNOWLEDGE_ASK_GROUP, KNOWLEDGE_VECTORS_GROUP, PYTHON_ROUTE_GROUPS, activeGroups } from "./groups.ts";
import type { InflightRequests } from "./host.ts";
import { createPythonApp } from "./index.ts";
import { childEnvironment, startPythonSidecar } from "./sidecar.ts";
import { createAppVectors, preparationQuestions, vectorsSettings, type VectorJob } from "./vectors.ts";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const removals: Array<() => void> = [];
afterEach(() => {
  for (const remove of removals.splice(0)) remove();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const dir = () => { const made = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-vec-")); dirs.push(made); return made; };

describe("OMB_PYTHON_VECTORS", () => {
  const ask = [{ name: KNOWLEDGE_ASK_GROUP }];
  const on = (env: NodeJS.ProcessEnv, groups = ask, writer: "here" | "app" = "here") => vectorsSettings({ OMB_PYTHON_VECTORS: "1", ...env }, groups, writer);

  it("is off unless it is 1, and then gives the app the vector database's origin only", () => {
    for (const value of [undefined, "", "0", "true", "yes"]) {
      expect(vectorsSettings({ OMB_PYTHON_VECTORS: value }, ask, "app"), `${value}`).toEqual({ vectors: null });
    }
    expect(vectorsSettings({ OMB_PYTHON_VECTORS: " 1 " }, ask, "here").vectors).toEqual({ milvus: "http://127.0.0.1:19530", rank: true, prepare: false });
    expect(on({ OMB_MILVUS_URL: "" }).vectors?.milvus).toBe("http://127.0.0.1:19530");
    expect(on({ OMB_MILVUS_URL: "http://milvus:19530/some/path?token=abc#x" }).vectors?.milvus).toBe("http://milvus:19530");
    expect(on({ OMB_MILVUS_URL: "https://MILVUS.example:443/" }).vectors?.milvus).toBe("https://milvus.example");
  });

  it("ranks only with knowledge-ask on, and prepares only while the app writes the Knowledge Base", () => {
    const read = [{ name: "knowledge-read" }, { name: "knowledge-write" }];
    expect(on({}, read, "app").vectors).toMatchObject({ rank: false, prepare: true });
    expect(on({}, [...ask, ...read], "app").vectors).toMatchObject({ rank: true, prepare: true });
    expect(on({}, ask, "here").vectors).toMatchObject({ rank: true, prepare: false });
    expect(on({}, [{ name: "knowledge-read" }], "here")).toEqual({ vectors: null, refusal: "it needs knowledge-ask, or knowledge-write with knowledge-read" });
    // No route group turns the preparation's own group on.
    expect(activeGroups([KNOWLEDGE_VECTORS_GROUP]).groups.map(({ name }) => name)).not.toContain(KNOWLEDGE_VECTORS_GROUP);
    expect(PYTHON_ROUTE_GROUPS.map(({ name }) => name)).not.toContain(KNOWLEDGE_VECTORS_GROUP);
  });

  it("stays off while a Milvus token is configured, or the address holds a credential, or is not http", () => {
    for (const token of ["root:Milvus", " "]) {
      const found = on({ OMB_MILVUS_TOKEN: token });
      expect(found).toEqual({ vectors: null, refusal: "a Milvus token is configured (OMB_MILVUS_TOKEN), which the app is never given" });
    }
    // An empty token is none, as Node's own store reads it.
    expect(on({ OMB_MILVUS_TOKEN: "" }).vectors).not.toBeNull();
    for (const url of ["http://root:Milvus@milvus:19530", "http://root@milvus:19530", "https://:secret@milvus"]) {
      expect(on({ OMB_MILVUS_URL: url }), url).toEqual({ vectors: null, refusal: "OMB_MILVUS_URL holds a user name or password, which the app is never given" });
    }
    expect(on({ OMB_MILVUS_URL: "milvus:19530" }).refusal).toBe("OMB_MILVUS_URL is not an http address");
    expect(on({ OMB_MILVUS_URL: "data:text/plain,x" }).refusal).toBe("OMB_MILVUS_URL is not an http address");
    expect(on({ OMB_MILVUS_URL: "http://" }).refusal).toBe("OMB_MILVUS_URL is not an address");
  });

  it("stays off while this server's fetch takes its proxy from the environment, whatever the proxy would apply to", () => {
    const refusal = "this server's fetch takes its proxy from the environment (NODE_USE_ENV_PROXY=1 or --use-env-proxy), and the app sends nothing through a proxy";
    const proxy = "http://proxy.example:3128";
    for (const env of [
      { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy }, { NODE_OPTIONS: "--use-env-proxy", https_proxy: proxy },
      { NODE_OPTIONS: "--use-env-proxy=true", HTTP_PROXY: proxy }, { NODE_OPTIONS: '"--use-env-proxy"', HTTP_PROXY: proxy },
      // Fails closed: also where no proxy would be used, since an agent's Ollama address is not known at start.
      { NODE_USE_ENV_PROXY: "1" }, { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, NO_PROXY: "*" },
    ]) expect(on(env), JSON.stringify(env)).toEqual({ vectors: null, refusal });
    // Without the switch Node's fetch ignores the proxy variables, and the app is not given them.
    expect(on({ NODE_USE_ENV_PROXY: "0", HTTP_PROXY: proxy }).vectors).not.toBeNull();
    expect(on({ HTTP_PROXY: proxy }).vectors).not.toBeNull();
  });

  it.runIf(posix)("says once why it is off, and then does nothing of the vectors", async () => {
    const logs: string[] = [];
    const env = { OMB_PYTHON_APP: "1", OMB_PYTHON_ROUTES: KNOWLEDGE_ASK_GROUP, OMB_PYTHON_VECTORS: "1", OMB_MILVUS_TOKEN: "root:very-secret",
      OMB_PYTHON_APP_DIR: fileURLToPath(new URL("../../../app", import.meta.url)), OMB_PYTHON_BIN: "/nowhere/python" };
    const app = createPythonApp({ dataDir: dir(), env, log: (line) => logs.push(line) });
    try {
      expect(app.vectors).toBeNull();
      expect(logs.filter((line) => line.includes("OMB_PYTHON_VECTORS"))).toEqual(["python-app: OMB_PYTHON_VECTORS is off: a Milvus token is configured (OMB_MILVUS_TOKEN), which the app is never given"]);
      expect(logs.join("\n")).not.toContain("very-secret");
    } finally {
      await app.close();
    }
    const off = createPythonApp({ dataDir: dir(), env: { OMB_PYTHON_VECTORS: "1" }, log: () => {} });
    expect(off.vectors).toBeNull();
  });

  it.runIf(posix)("puts the address on the launch line only when the vectors are on, and never a Milvus setting in the child's environment", async () => {
    const line = async (vectors?: { milvus: string }) => {
      const data = dir();
      const out = join(data, "line");
      const sidecar = startPythonSidecar({
        settings: { python: process.execPath, appDir: process.cwd() }, dataDir: data, log: () => {}, backoffMs: [60_000],
        command: { file: process.execPath, args: ["-e", "let got='';process.stdin.on('data',d=>{got+=d;if(got.includes('\\n'))require('fs').writeFileSync(process.argv[1],got)})", out] },
        ...(vectors ? { vectors } : {}),
      });
      try {
        await vi.waitFor(() => expect(existsSync(out)).toBe(true), { timeout: 10_000 });
        return JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
      } finally {
        await sidecar.close();
      }
    };
    const without = await line();
    expect("vectors" in without).toBe(false);
    const given = await line({ milvus: "http://milvus:19530" });
    expect(given.vectors).toEqual({ milvus: "http://milvus:19530" });
    expect(Object.keys(given)).toEqual([...Object.keys(without), "vectors"]);
    const child = childEnvironment({ OMB_MILVUS_URL: "http://milvus:19530", OMB_MILVUS_TOKEN: "root:very-secret", OMB_PYTHON_VECTORS: "1" }, "/data", "/app");
    expect(Object.keys(child).filter((key) => /MILVUS|VECTORS/u.test(key))).toEqual([]);
  });
});

const id = (text: string) => createHash("sha256").update(text).digest("hex");
const URL_ = "http://127.0.0.1:11434/api/embed";

describe("a preparation's questions", () => {
  const job = (over: Partial<VectorJob> = {}, texts = ["one", "two", "one"]) => preparationQuestions({
    url: URL_, model: "m", preparation: knowledgePreparation(texts, "m", () => new Set(), () => false), stopped: () => false, ...over,
  });

  it("are answered in turn, once", () => {
    const ask = job({ keepAlive: "30m" });
    expect(ask("/v1/kb-vector-texts", { known: [false, false] })).toBeNull();
    expect(ask("/v1/kb-vector-store", {})).toBeNull();
    expect(ask("/v1/kb-vector-job", { more: 1 })).toBeNull();
    expect(ask("/v1/kb-vector-job", {})).toEqual({ url: URL_, model: "m", keepAlive: "30m", ids: [id("one"), id("two")] });
    expect(ask("/v1/kb-vector-job", {})).toBeNull();
    for (const bad of [{}, { known: [false] }, { known: [false, 0] }, { known: "no" }, { known: [false, false], more: 1 }, null, [], "x"]) {
      expect(ask("/v1/kb-vector-texts", bad), JSON.stringify(bad)).toBeNull();
    }
    expect(ask("/v1/kb-vector-texts", { known: [true, false] })).toEqual({ texts: ["two"] });
    expect(ask("/v1/kb-vector-texts", {})).toBeNull();
    expect(ask("/v1/kb-vector-store", { places: [0] })).toBeNull();
    expect(ask("/v1/kb-vector-store", {})).toEqual({ places: [0] });
    expect(ask("/v1/kb-vector-store", {})).toBeNull();
    expect(ask("/v1/kb-vector-texts", { known: [false, false] })).toBeNull();
    expect(ask("/v1/kb-vector-texts", {})).toEqual({ done: true });
    for (const path of ["/v1/kb-vector-texts", "/v1/kb-vector-store", "/v1/kb-vector-job", "/v1/kb-facts"]) expect(ask(path, {}), path).toBeNull();
    // Without keep_alive there is none, never a null one.
    expect(Object.keys(job()("/v1/kb-vector-job", {})!)).toEqual(["url", "model", "ids"]);
  });

  it("are answered no further once the app may be given nothing more", () => {
    let stopped = false;
    const ask = job({ stopped: () => stopped });
    expect(ask("/v1/kb-vector-job", {})).not.toBeNull();
    stopped = true;
    expect(ask("/v1/kb-vector-texts", { known: [false, false] })).toBeNull();
  });

  it("run in the app only while it is ready, in the vectors' group, and say only a status when they fail", async () => {
    const inflight: InflightRequests = new Map();
    const logs: string[] = [];
    let status: "ready" | "restarting" = "restarting";
    const vectors = createAppVectors({ milvus: "http://m", rank: false, prepare: true },
      { sidecar: { status: () => status, socketPath: () => join(dir(), "none.sock"), signInternal: () => "s1.x.y" }, inflight, log: (line) => logs.push(line) });
    const given: VectorJob = { url: URL_, model: "m", preparation: knowledgePreparation(["secret text"], "m", () => new Set(), () => false), stopped: () => false };
    expect(vectors.prepare!(given)).toBeNull();
    status = "ready";
    const running = vectors.prepare!(given)!;
    expect([...inflight.values()].map(({ group, path }) => [group, path])).toEqual([[KNOWLEDGE_VECTORS_GROUP, "/internal/kb-vectors"]]);
    await running;
    expect(inflight.size).toBe(0);
    expect(logs).toEqual(["python-app: a preparation of the vectors failed in the app (503)"]);
    expect(createAppVectors({ milvus: "http://m", rank: true, prepare: false }, { sidecar: { status: () => "ready", socketPath: () => "", signInternal: () => "" }, inflight, log: () => {} }).prepare).toBeUndefined();
  });
});

describe("knowledgePreparation sends and stores what prepareKnowledgeVectors does", () => {
  const CODES = ["Kestrel9Harbour", "Osprey7Quarry", "Heron5Meadow"];
  /** Sixty to ninety passages, some alike once masked, some with a value, one value cut across two. */
  function library(seed: number): string[] {
    let state = seed;
    const next = (below: number) => { state = (state * 48271) % 2147483647; return state % below; };
    const passages = Array.from({ length: 60 + next(30) }, (_, index) => {
      const kind = next(9);
      if (kind === 0) return `The code is ${CODES[next(3)]} today.`;
      if (kind === 1) return `Passage ${next(20)} about the rota.`;
      return `Passage ${index} about ward ${next(1000)}.`;
    });
    const at = next(passages.length - 1);
    passages[at] = `The cupboard opens with Kestrel9`;
    passages[at + 1] = "Harbour and closes.";
    return passages;
  }

  it("over seeded libraries, with values held before it and while batches are embedded", async () => {
    let held = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const documents = [{ id: "d".repeat(64), name: "Wards.txt", passages: library(seed) }];
      /** The values held at the nth embedding request, chosen by the seed. */
      const plan = new Map<number, string>([[seed % 4, CODES[seed % 3]!], [(seed % 3) + 1, CODES[(seed + 1) % 3]!]]);
      const run = async (stepped: boolean) => {
        const values: string[] = [];
        const vault = { version: 0, secretValues: () => values };
        const secrets = new HeldSecrets(vault);
        const remove = addHeldSecretScrubber((text) => secrets.scrub(text), () => secrets.state());
        const hold = (value: string | undefined) => { if (value) { values.push(value); vault.version += 1; } };
        const sent: string[][] = [];
        const store = createMemoryVectorStore();
        const stored: Array<Array<[string, string]>> = [];
        const put = store.put.bind(store);
        store.put = async (collection, rows) => { stored.push(rows.map((row) => [row.id, row.text])); await put(collection, rows); };
        const embed = async (inputs: string[]) => { sent.push(inputs); hold(plan.get(sent.length)); return inputs.map(() => [1, 0]); };
        try {
          hold(plan.get(0));
          const texts = knowledgePassageTexts(documents, false);
          const heldCut = heldCutSinceTexts(documents, LOCAL_MASKING);
          if (stepped) {
            const preparation = knowledgePreparation(texts, "m", heldCut, () => false);
            preparation.known(await store.has(collectionFor("m"), preparation.ids));
            for (let batch = preparation.next(); batch; batch = preparation.next()) {
              const vectors = await embed(batch);
              const rows = preparation.store().map((place) => ({ id: id(batch![place]!), text: batch![place]!, vector: Float32Array.from(vectors[place]!) }));
              if (rows.length) await store.put(collectionFor("m"), rows);
            }
          } else {
            const send = (async (_url: string, init: RequestInit) => Response.json({ embeddings: await embed((JSON.parse(String(init.body)) as { input: string[] }).input) })) as typeof fetch;
            await prepareKnowledgeVectors(`${URL_}?${seed}`, texts, { model: "m", store, send, heldCut });
          }
          return { sent, stored };
        } finally {
          remove();
        }
      };
      const whole = await run(false);
      const stepped = await run(true);
      expect(stepped, `seed ${seed}`).toEqual(whole);
      if (JSON.stringify(whole.sent).includes("••••••")) held += 1;
      expect(whole.sent.length, `seed ${seed}`).toBeGreaterThan(1);
    }
    expect(held, "values held while batches were embedded reached the later ones masked").toBeGreaterThan(30);
  });

  it("never gives out a text its caller withholds", () => {
    const values = ["kestrel9harbour"];
    const secrets = new HeldSecrets({ version: 1, secretValues: () => values });
    removals.push(addHeldSecretScrubber((text) => secrets.scrub(text), () => secrets.state()));
    const texts = ["A passage.", "The code is KESTREL9HARBOUR.", "Another."];
    const preparation = knowledgePreparation(texts, "m", () => new Set(), heldInText);
    preparation.known(texts.map(() => false));
    expect(preparation.next()).toEqual(["A passage.", "Another."]);
    expect(preparation.store()).toEqual([0, 1]);
    expect(preparation.next()).toBeNull();
    expect(preparation.store()).toEqual([]);
  });
});
