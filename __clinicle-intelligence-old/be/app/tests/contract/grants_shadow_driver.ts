// The grants shadowed end to end (Slice 5 step c): the Node server's own python-app module starts the real Python app
// with OMB_PYTHON_SHADOW=grants (the launch line carries this process's collation), and the platform's own
// authorizer, registry, Access Map and discovery (platform.testkit.ts's store, written through its API) decide, hash,
// map and fingerprint; the module's shadow client (python-app/shadow.ts, on the sidecar the module started) shows each
// to the app, and this waits for it after each step. A bot allowed `[DBO].[Held_View]` and one named `HELD Desk` are
// in the platform, and `dbo.held_view` and `held desk` are held secrets: only the port's folds (sqlObjectKey, the map's
// lower-casing) would rebuild them, so what shows them must be skipped, never sent. Prints each answer with the shadow
// on and off, the app's counts, the client's counts and the module's log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import { fingerprint } from "../../../ai/server/agent-platform/analytics/discovery.ts";
import { platformFixture } from "../../../ai/server/agent-platform/platform.testkit.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../../ai/shared/redact.ts";

interface Request { dataDir: string; held: string[]; rounds: number }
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

const NAMES = ["\u00c4rzte desk", "a_x", "a-x", "Zo\u00eb", "zoe", "\u4e2d\u6587", "\ua7cb desk", "HELD Desk", "Front desk"];

async function run(shadow: ReturnType<typeof createShadow> | null): Promise<string[]> {
  const fixture = platformFixture({ workspaceId: "ws_contract" });
  const { platform, people } = fixture;
  const out: string[] = [];
  const settle = async () => { if (shadow) await shadow.settled(); };
  try {
    const { ops, opsSpace } = fixture.knowledgeSetup();
    const { connector, mapping } = fixture.sqlSetup();
    const everyone = { everyone: true, teams: [], people: [] };
    const heldObjects = [{ name: "[DBO].[Held_View]", description: "", columns: [{ name: "Day", description: "" }] }];
    const held = platform.sql.approveMappingSet(platform.sql.saveMappingSet({
      connectorId: connector.id, name: "Held", audience: everyone, definition: { domain: "Messaging", objects: heldObjects, definitions: [], templates: [] },
    }, people.admin).id, people.admin, "Reviewed");
    const team = platform.teams.save({ name: "\u00c4rzte", members: ["alice@clinic.test", "bob@clinic.test"] }, people.admin);
    const ids = NAMES.map((name, index) => fixture.addBot(`bot_${index}`, name));
    for (const [index, id] of ids.entries()) {
      try {
        fixture.publish(id, (config) => {
          config.access = index % 3 === 0 ? everyone : { everyone: false, teams: [index % 2 ? ops.id : team.id], people: ["carol@clinic.test"] };
          config.capabilities.rag = { ...config.capabilities.rag, enabled: index % 2 === 0, knowledgeSpaceIds: [opsSpace.id] };
          config.capabilities.sqlExecution = { ...config.capabilities.sqlExecution, enabled: true, connectorId: connector.id,
            mappingSetIds: index === 1 ? [mapping.id, held.id] : [mapping.id],
            allowedObjects: index === 1 ? ["[DBO].[Held_View]", "dbo.vw_DeliveryDaily"] : ["[dbo].[vw_DeliveryDaily]", "VW_PATIENTS"] };
          config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, scopes: ["user", "team"], access: "read_write" };
          if (index === 0) config.capabilities.delegation = { enabled: true, agentIds: [], scope: "accessible" };
        }, index === 0 ? "orchestrator" : "custom");
      } catch (error) {
        out.push(`${id} not published: ${error instanceof Error ? error.message : String(error)}`);
      }
      await settle();
    }
    await settle();
    const listed = () => [{ email: "alice@clinic.test", name: "Alice", role: "member" as const }];
    const named = platform.accessMap({ bots: () => [...fixture.bots.values()].filter(({ name }) => name !== "HELD Desk"), people: listed });
    for (let round = 0; round < request.rounds; round += 1) {
      for (const principal of [people.owner, people.admin, people.alice, people.bob, people.carol, people.stranger, people.routine]) {
        for (const id of ids) {
          out.push(JSON.stringify(platform.authorizer.simulate(principal, id)));
          await settle();
          out.push(JSON.stringify(platform.authorizer.invokable(principal, id)));
          await settle();
        }
      }
      out.push(JSON.stringify(named.view()));
      await settle();
      const objects = [{ name: "dbo.Visits", type: "view" as const, columns: NAMES.filter((name) => name !== "HELD Desk").map((name, index) => ({ name: `${name} ${round}`, type: index % 2 ? "INT" : "decimal", precision: 10, scale: 2, nullable: index % 3 === 0 })) }];
      out.push(fingerprint(objects));
      await settle();
      platform.registry.saveDraft(ids[round % ids.length]!, platform.registry.published(ids[round % ids.length]!)!.config, people.admin, `round ${round}`);
      await settle();
    }
    out.push(JSON.stringify(platform.accessMap({ bots: () => [...fixture.bots.values()], people: listed }).view()));
    await settle();
  } finally {
    platform.close();
  }
  return numbered(out);
}

/** The run's own ids and the map revisions they hash into, numbered by first appearance. */
function numbered(lines: string[]): string[] {
  const seen = new Map<string, string>();
  const mark = (kind: string) => (found: string) => seen.get(found) ?? (seen.set(found, `<${kind}:${seen.size + 1}>`), seen.get(found)!);
  return lines.map((line) => line.replaceAll(/\b(?:ks|tool|sc|ms|team)_[0-9a-f-]{12}/gu, mark("id")).replaceAll(/"revision":"[0-9a-f]{32}"/gu, mark("revision")));
}

const result: { alone: string[] | null; shadowed: string[] | null; counts: Counts | null; clientCounts: unknown; logs: string[] } = {
  alone: null, shadowed: null, counts: null, clientCounts: null, logs,
};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  // Saying what it masks, as the server's scrubbers do (python-app/shadow.ts reads a list of strings on across them for one).
  addHeldSecretScrubber((text) => request.held.reduce((out, held) => out.split(held).join(HELD_SECRET_MASK), text), () => ({ generation: 1, holds: request.held.length > 0, forms: request.held }));
  const shadow = createShadow({ sidecar, libraries: ["grants"], log: (line) => logs.push(line) });
  setShadowHook(shadow.hook);
  result.shadowed = await run(shadow);
  result.counts = await health();
  result.clientCounts = shadow.counts();
  setShadowHook(null);
  result.alone = await run(null);
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(result));
