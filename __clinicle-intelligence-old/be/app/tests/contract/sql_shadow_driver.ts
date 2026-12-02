// The SQL guard shadowed end to end: the Node server's own python-app module starts the real Python app with
// OMB_PYTHON_SHADOW=sql, the server's guard judges each batch test_sql_shadow_contract.py sends back to back (as a
// mapping set's templates are fenced), with the values it sends held as the Vault holds a saved password, and after
// each batch this waits for the server's shadow to have finished with it (compared, or skipped, dropped or failed).
// Prints the server's own counts after each batch, the app's shadow counts and the module's log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import { guardSqlQuery, type SqlGuardPolicy } from "../../../ai/server/agent-platform/sql-guard.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import type { ShadowCounts } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { HeldSecrets } from "../../../ai/server/vault-store.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";

interface Request { dataDir: string; held: string[]; batches: [string, SqlGuardPolicy][][] }
type Counts = Record<string, { compared: number; differed: number }>;

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<Counts> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: Counts }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

/** Waits until the server's shadow has finished with `count` statements, whatever became of each. */
async function finished(count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  const done = () => {
    const { compared, dropped, failed, skipped } = app.shadowCounts()!.sql!;
    return compared + dropped + failed + skipped;
  };
  while (done() < count) {
    if (Date.now() > deadline) throw new Error(`the shadow finished with fewer than ${count} statements`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const out: { batches: ShadowCounts[]; counts: Counts | null; serverCounts: Record<string, ShadowCounts> | null; logs: string[] } = {
  batches: [], counts: null, serverCounts: null, logs,
};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  const held = new HeldSecrets({ version: 1, secretValues: () => request.held });
  // Saying what it masks, as the server's scrubbers do (python-app/shadow.ts reads a list of strings on across them for one).
  addHeldSecretScrubber((text) => held.scrub(text), () => held.state());
  let judged = 0;
  for (const batch of request.batches) {
    for (const [sql, policy] of batch) guardSqlQuery(sql, policy);
    judged += batch.length;
    await finished(judged);
    out.batches.push(structuredClone(app.shadowCounts()!.sql!));
  }
  out.counts = await health();
  out.serverCounts = app.shadowCounts();
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(out));
