// The data-protection policy shadowed end to end: the server's python-app module starts the real Python app, the
// server's own shadow client is installed over its sidecar for `policy`, and the server's own policyReader and
// guard (createDataProtection) read and decide over each scenario the test sends: policy files written between calls,
// read as another user would own them, and decisions for engine entries and models. Each comparison is shown on the
// next turn, and the client has finished with every one after each call, so none is dropped for want of a slot.
// Prints each decision, the client's counts, the app's and the module's log lines; with `shadow` false, the decisions.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";

import { createDataProtection, type SpeechTarget } from "../../../ai/server/data-protection/guard.ts";
import { policyReader } from "../../../ai/server/data-protection/policy.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";

type Step = ["admin" | "own", string] | ["gone", "admin" | "own"] | ["decide" | "knowledge" | "helper", string, string, unknown, unknown]
  | ["speech", SpeechTarget & { fishApi?: string }];
interface Request { dataDir: string; shadow: boolean; protectedCode: boolean[]; scenarios: Step[][] }

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const OTHER_USER = { uid: 4_242_424, groups: [], platform: process.platform };
const revive = (value: unknown) => value && typeof value === "object" && "$js" in value ? undefined : value;

/** A recording's target with the OMB_FISH_AUDIO_API in force for it (`fishApi` absent: unset). */
function speechTarget({ fishApi, ...target }: SpeechTarget & { fishApi?: string }): SpeechTarget {
  if (fishApi === undefined) delete process.env.OMB_FISH_AUDIO_API;
  else process.env.OMB_FISH_AUDIO_API = fishApi;
  return target;
}

const logs: string[] = [];
const app = request.shadow ? createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) }) : null;
const sidecar = app?.sidecar as PythonSidecar | undefined;

function health(): Promise<unknown> {
  const path = "/api/python/health";
  const principal = sidecar!.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar!.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: unknown }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

const out: { decisions: string[]; counts: unknown; appCounts: unknown; logs: string[] } = { decisions: [], counts: null, appCounts: null, logs };
try {
  if (sidecar && !await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  const shadow = sidecar ? createShadow({ sidecar, libraries: ["policy"], log: (line) => logs.push(line) }) : null;
  if (shadow) setShadowHook(shadow.hook);
  for (const [index, steps] of request.scenarios.entries()) {
    const dir = join(request.dataDir, `s${index}`);
    mkdirSync(join(dir, "admin"), { recursive: true, mode: 0o755 });
    const admin = join(dir, "admin", "data-protection.json");
    const own = join(dir, "data-protection.json");
    const code = request.protectedCode[index] ? { protected: true as const } : { protected: false as const, reason: "writable-by-server" as const, path: "/app" };
    const read = policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: () => code });
    const protection = createDataProtection({ policy: read, audit: () => {} });
    for (const step of steps) {
      if (step[0] === "admin" || step[0] === "own") writeFileSync(step[0] === "admin" ? admin : own, step[1], { mode: 0o644 });
      else if (step[0] === "gone") rmSync(step[1] === "admin" ? admin : own, { force: true });
      else {
        const [call, purpose, id, entry, model] = step as ["decide" | "knowledge" | "helper", string, string, unknown, unknown];
        const decided = step[0] === "speech" ? protection.authorizeSpeech(speechTarget(step[1]))
          : call === "helper" ? protection.authorizeHelper(id)
          : call === "knowledge" ? protection.authorizeKnowledge("bot", id, revive(entry) as never, revive(model) as string)
            : protection.decide(purpose as "conversation", id, revive(entry) as never, revive(model) as string);
        out.decisions.push(JSON.stringify(decided));
        await new Promise((resolve) => setImmediate(resolve));
        await shadow?.settled();
      }
    }
  }
  if (shadow) {
    await shadow.settled();
    out.counts = shadow.counts();
    out.appCounts = await health();
  }
} finally {
  setShadowHook(null);
  await app?.close();
}
process.stdout.write(JSON.stringify(out));
