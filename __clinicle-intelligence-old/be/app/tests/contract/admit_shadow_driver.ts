// Webhook admission, app-event batches and wait settling shadowed end to end: the server's python-app module starts
// the real Python app, the server's own shadow client is installed over its sidecar for `admit`, and the server's own
// managers run the seeded states of ../crosslang/admit_states.ts. After each step the client has finished with every
// comparison it made (settled). Prints the client's counts, the app's and the log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { runState, type Kind } from "../crosslang/admit_states.ts";

const request = JSON.parse(readFileSync(0, "utf8")) as { dataDir: string; seed: number; counts: Record<Kind, number> };

const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<unknown> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: unknown }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

const out: { counts: unknown; appCounts: unknown; logs: string[]; states: number; seconds: number } = { counts: null, appCounts: null, logs, states: 0, seconds: 0 };
const began = performance.now();
const quiet = console.error;
console.error = () => {};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  const shadow = createShadow({ sidecar, libraries: ["admit"], log: (line) => logs.push(line) });
  for (const [kind, count] of Object.entries(request.counts) as Array<[Kind, number]>) {
    for (let index = 0; index < count; index += 1) {
      await runState(kind, request, index, shadow.hook, () => shadow.settled());
      out.states += 1;
    }
  }
  await shadow.settled();
  out.counts = shadow.counts();
  out.appCounts = await health();
} finally {
  console.error = quiet;
  await app.close();
}
out.seconds = (performance.now() - began) / 1000;
process.stdout.write(JSON.stringify(out));
