// The Node the Python app follows (sidecar.ts appKnowsThisNode): Node 24 with one of the app's Unicode and ICU pairs
// (NODE_TABLES). Beside any other, only the routes with no TypeScript twin are forwarded, nothing is shadowed, and this
// server stays the writer and owner of every store.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { createPythonApp } from "./index.ts";

const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const APP_DIR = fileURLToPath(new URL("../../../app", import.meta.url));
const FAKE = fileURLToPath(new URL("../testing/fake-python-app.mjs", import.meta.url));
const ROUTES = "knowledge-read,knowledge-write,automation-waits,automation-webhooks,automation-app-events,platform-read,feature-notes";
/** One request of each forwarded group that has a TypeScript handler. */
const TWINS = [["GET", "/api/knowledge-bases"], ["POST", "/api/bots/b1/knowledge"], ["GET", "/api/agent-platform/overview"]] as const;
const OWN = [["GET", "/api/python/health"], ["GET", "/api/features/notes"]] as const;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** What the fake app saw of its launch; null for a request this server did not forward. */
interface Answer { zoneRules: [string | null, string | null]; nodeUnicode: string | null; launch: { groups: string[]; knowledgeWriter: string } }

async function start(versions: { node: string; icu?: string; unicode?: string }) {
  const dir = mkdtempSync("/tmp/omb-node-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const python = join(dir, "python");
  writeFileSync(python, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" happy\n`);
  chmodSync(python, 0o755);
  const logs: string[] = [];
  const app = createPythonApp({
    dataDir: mkdtempSync(join(dir, "d-")),
    // The server's own environment never names the child's tables: only its Node does.
    env: { OMB_PYTHON_APP: "1", OMB_PYTHON_APP_DIR: APP_DIR, OMB_PYTHON_BIN: python, OMB_PYTHON_ROUTES: ROUTES, OMB_PYTHON_SHADOW: "grants", CLINICLE_NODE_UNICODE: "18.0" },
    log: (line) => logs.push(line),
    contexts: { platform: () => ({}) },
    preludes: { "knowledge-write": async () => true },
    versions: { ...process.versions, tz: "2026e", ...versions } as NodeJS.ProcessVersions,
  });
  cleanups.push(() => app.close());
  const front = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const out = await app.routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: OWNER, json, readBody });
    if (out === PASS && !res.headersSent) json(res, 299, { passed: true });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { front.closeAllConnections(); front.close(() => resolve()); }));
  expect(await app.sidecar!.whenReady(10_000)).toBe(true);
  const ask = ([method, path]: readonly [string, string]) => new Promise<Answer | null>((resolve, reject) => {
    const body = method === "POST" ? "{}" : "";
    const req = request({ host: "127.0.0.1", port: (front.address() as AddressInfo).port, method, path, headers: body ? { "content-type": "application/json", "content-length": "2" } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode === 299) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error(`${method} ${path} answered ${res.statusCode}`));
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Answer);
      });
    });
    req.on("error", reject);
    req.end(body);
  });
  const about = () => logs.filter((line) => line.includes("this Node"));
  return { app, ask, about };
}

describe.runIf(process.platform !== "win32")("the Node the Python app follows", () => {
  it.each([
    ["a newer Node", { node: "24.99.0", icu: "80.1", unicode: "19.0" }],
    ["another major with a supported pair", { node: "22.23.4", icu: "78.3", unicode: "17.0" }],
    ["a supported Unicode with another ICU", { node: "24.22.3", icu: "79.1", unicode: "17.0" }],
    ["a Node without Intl", { node: "24.22.3", icu: undefined, unicode: undefined }],
  ])("keeps every store and forwards only the app's own routes beside %s", async (_name, versions) => {
    const { app, ask, about } = await start(versions);
    expect([app.knowledgeWriter, app.platformWriter, app.waitsOwner, app.webhooksOwner, app.appEventsOwner]).toEqual(["here", "here", "here", "here", "here"]);
    expect([app.waitsLink, app.webhooksLink, app.appEventsLink, app.vectors]).toEqual([null, null, null, null]);
    expect(app.shadowCounts()).toBeNull();
    expect(app.featureGroupsOn).toBe(true);
    for (const twin of TWINS) expect(await ask(twin), twin[1]).toBeNull();
    for (const own of OWN) {
      const answer = await ask(own);
      expect(answer, own[1]).not.toBeNull();
      expect(answer!.launch).toEqual({ groups: ["python-health", "feature-notes"], knowledgeWriter: "here" });
      expect(answer!.nodeUnicode).toBeNull();
      expect(answer!.zoneRules).toEqual(["2026e", versions.icu ?? null]);
    }
    expect(about()).toEqual([`python-app: this Node (${versions.node}, ICU ${versions.icu}, Unicode ${versions.unicode}) is none the Python app was built for: only python-health and feature routes are forwarded, and this server stays the writer and owner of every store`]);
  });

  it.each([
    { node: "24.22.3", icu: "78.3", unicode: "17.0" },
    { node: "24.22.3", icu: "79.1", unicode: "18.0" },
  ])("forwards everything named, with its tables, beside Node $node with Unicode $unicode", async (versions) => {
    const { app, ask, about } = await start(versions);
    expect([app.knowledgeWriter, app.platformWriter, app.waitsOwner, app.webhooksOwner, app.appEventsOwner]).toEqual(["app", "here", "app", "app", "app"]);
    expect(app.shadowCounts()).not.toBeNull();
    for (const route of [...TWINS, ...OWN]) {
      const answer = await ask(route);
      expect(answer, route[1]).not.toBeNull();
      expect(answer!.nodeUnicode).toBe(versions.unicode);
      expect(answer!.zoneRules).toEqual(["2026e", versions.icu]);
      expect(answer!.launch.knowledgeWriter).toBe("app");
    }
    expect(about()).toEqual([]);
  });
});
