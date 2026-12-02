// Who writes the Knowledge Base is one value: worked out once, in
// python-app/index.ts knowledgeWriterFor, from whether the app runs at all and the groups it serves, never from
// OMB_PYTHON_ROUTES itself; the store's mode, the launch line, the forward and the host socket all take that value, and
// the server checks at start that the store was made in it.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { createKnowledgeStore } from "../knowledge-base/store.ts";
import type { RouteContext } from "../routes/table.ts";
import { createPythonForwardRoutes } from "./forward.ts";
import { KNOWLEDGE_READ_GROUP, KNOWLEDGE_WRITE_GROUP, type PythonRouteGroup } from "./groups.ts";
import { createPythonApp, knowledgeWriterFor } from "./index.ts";
import { pythonAppSettings, startPythonSidecar, type PythonSidecar } from "./sidecar.ts";

const SERVER = fileURLToPath(new URL("../", import.meta.url));
const FAKE = fileURLToPath(new URL("../testing/fake-python-app.mjs", import.meta.url));
const posix = process.platform !== "win32";
const both = [{ name: KNOWLEDGE_WRITE_GROUP }, { name: KNOWLEDGE_READ_GROUP }];
const open: PythonSidecar[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((sidecar) => sidecar.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the Knowledge Base's writer", () => {
  it("is the app only when it runs and serves both the writes and the reads", () => {
    expect(knowledgeWriterFor({ enabled: true }, both)).toBe("app");
    expect(knowledgeWriterFor({ enabled: false }, both)).toBe("here");
    expect(knowledgeWriterFor({ enabled: true }, [{ name: KNOWLEDGE_WRITE_GROUP }])).toBe("here");
    expect(knowledgeWriterFor({ enabled: true }, [{ name: KNOWLEDGE_READ_GROUP }])).toBe("here");
    // Windows refuses the app (a Unix socket), so it is never the writer there.
    const windows = pythonAppSettings({ OMB_PYTHON_APP: "1", OMB_PYTHON_ROUTES: "knowledge-write,knowledge-read" }, "win32");
    expect(knowledgeWriterFor(windows, both)).toBe("here");
  });

  it("is this server while the app is off, whatever OMB_PYTHON_ROUTES says, and the start-up check holds the store to it", async () => {
    const logs: string[] = [];
    const app = createPythonApp({ dataDir: "/nowhere", env: { OMB_PYTHON_ROUTES: "knowledge-write,knowledge-read" }, log: (line) => logs.push(line) });
    expect(app.knowledgeWriter).toBe("here");
    const dir = mkdtempSync("/tmp/omb-kb-one-");
    dirs.push(dir);
    expect(() => app.assertKnowledgeWriter(createKnowledgeStore(dir))).not.toThrow();
    expect(() => app.assertKnowledgeWriter(createKnowledgeStore(dir, { writer: "app" }))).toThrow('The Knowledge Base store is in "app" mode, but its writer is "here"');
    await app.close();
  });

  it("is read from OMB_PYTHON_ROUTES nowhere but the settings, and worked out nowhere but knowledgeWriterFor", () => {
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (name !== "node_modules") walk(path); }
        else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".testing.ts")) sources.push(path);
      }
    };
    walk(SERVER);
    const code = (path: string) => readFileSync(path, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/u.test(line)).join("\n");
    const where = (pattern: RegExp) => sources.filter((path) => pattern.test(code(path))).map((path) => relative(SERVER, path)).sort();
    // Read (as env.OMB_PYTHON_ROUTES or env["OMB_PYTHON_ROUTES"]): only the settings do.
    expect(where(/\.OMB_PYTHON_ROUTES|\[["']OMB_PYTHON_ROUTES["']\]/u)).toEqual(["python-app/sidecar.ts"]);
    expect(where(/knowledgeWriterOf\(/u)).toEqual(["python-app/groups.ts", "python-app/index.ts"]);
    expect(where(/knowledgeWriterFor\(/u)).toEqual(["python-app/index.ts"]);
    const index = readFileSync(join(SERVER, "index.ts"), "utf8");
    expect(index).toContain("createKnowledgeStore(DATA_DIR, { writer: pythonApp.knowledgeWriter }); pythonApp.assertKnowledgeWriter(knowledgeBase);");
    expect(index.match(/createKnowledgeStore\(/gu)).toHaveLength(1);
  });

  it("refuses a Knowledge Base write in the forward unless the app is the writer", async () => {
    const group: PythonRouteGroup = { name: KNOWLEDGE_WRITE_GROUP, matches: () => true, body: "none", fallback: false, timeoutMs: 1_000, noStore: true };
    const answered: Array<{ status: number; body: unknown }> = [];
    const routes = createPythonForwardRoutes({ sidecar: { status: () => "ready", socketPath: () => "/tmp/omb-nowhere.sock", sign: () => "v1.x.y" }, groups: [group] });
    const headers: Record<string, string> = {};
    const ctx = {
      req: { headers: {} }, res: { headersSent: false, setHeader: (name: string, value: string) => { headers[name] = value; } }, url: new URL("http://x/api/bots/b1/knowledge"),
      path: "/api/bots/b1/knowledge", method: "DELETE", auth: { kind: "loopback", scopes: ["admin"] },
      json: (_res: unknown, status: number, body: unknown) => { answered.push({ status, body }); }, readBody: async () => ({}),
    } as unknown as RouteContext;
    await routes(ctx);
    expect(answered).toEqual([{ status: 503, body: { error: "The Python app is not running." } }]);
    expect(headers["cache-control"]).toBe("private, no-store");
  });
});

describe.runIf(posix)("the launch line", () => {
  it("tells the child the one value and the groups it serves", async () => {
    const dir = mkdtempSync("/tmp/omb-kb-one-");
    dirs.push(dir);
    const launch = async (knowledgeWriter?: "here" | "app") => {
      const sidecar = startPythonSidecar({
        settings: { python: process.execPath, appDir: process.cwd() }, dataDir: dir, command: { file: process.execPath, args: [FAKE, "happy"] },
        log: () => {}, groups: ["python-health", "knowledge-read"], ...(knowledgeWriter ? { knowledgeWriter } : {}),
      });
      open.push(sidecar);
      expect(await sidecar.whenReady(10_000)).toBe(true);
      const principal = sidecar.sign({ rid: `r-${knowledgeWriter}`, iat: Date.now(), method: "GET", path: "/verify", auth: { kind: "loopback", scopes: ["admin"] } });
      const answer = await new Promise<{ launch: unknown }>((resolve, reject) => {
        const req = request({ socketPath: sidecar.socketPath(), path: "/verify", headers: { "x-clinicle-principal": principal } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { launch: unknown }));
        });
        req.on("error", reject);
        req.end();
      });
      await sidecar.close();
      return answer.launch;
    };
    expect(await launch("app")).toEqual({ groups: ["python-health", "knowledge-read"], knowledgeWriter: "app" });
    expect(await launch()).toEqual({ groups: ["python-health", "knowledge-read"], knowledgeWriter: "here" });
  });
});
