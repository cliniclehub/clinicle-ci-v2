// Node's event-loop time per decision of the admit shadow: a webhook delivery (small; a 200 KiB payload a filter
// reads, one filter path over 85,000 items and ten paths over 255 KB of deep object chains in a list, all dropped by
// the projection's budget; and about the most it keeps: one path over 2,000 items, ten paths over 38 such items of
// chains), an app-event batch and a wait check, with the shadow off, and with the server's shadow client sending every
// comparison to a socket that answers at once (as a ready app with room does). With `held`, a held secret is
// registered, so every text shown is also scrubbed lower-cased. Prints the milliseconds each decision holds Node's loop
// (median and p95): `inside` is the decision itself (recording and snapshot), `total` also the next turn of the loop,
// where the comparison is checked and sent; its answer is awaited before the next decision and not counted. The files' fsync is left out: it blocks the loop for as long as the disk takes, with or
// without the shadow.
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

fs.fsyncSync = () => {};
syncBuiltinESMExports();
const { addHeldSecretScrubber } = await import("../../../ai/shared/redact.ts");
const { AppTriggerManager } = await import("../../../ai/server/app-triggers.ts");
const { createShadow } = await import("../../../ai/server/python-app/shadow.ts");
const { setShadowHook } = await import("../../../ai/server/shadow-hook.ts");
const { WaitManager } = await import("../../../ai/server/waits.ts");
const { WebhookManager } = await import("../../../ai/server/webhooks.ts");

const ROUNDS = Number(process.argv[2] ?? 400);
const dir = mkdtempSync(join(tmpdir(), "omb-admit-cost-"));
const socketPath = join(mkdtempSync("/tmp/omb-cost-"), "app.sock");
const app = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"match":true,"differs":[]}'); }); });
await new Promise<void>((resolve) => app.listen(socketPath, () => resolve()));
const shadow = createShadow({ sidecar: { status: () => "ready", socketPath: () => socketPath, signInternal: () => "s1.x.mac", whenReady: async () => true }, libraries: ["admit"], log: () => {} });

/** Off and on take turns, so what grows as deliveries are kept (the webhook file) costs both alike. */
async function measure(work: () => unknown | Promise<unknown>) {
  const took = { off: [] as number[], inside: [] as number[], total: [] as number[] };
  for (let round = -30; round < ROUNDS; round += 1) {
    for (const shadowed of [false, true]) {
      setShadowHook(shadowed ? shadow.hook : null);
      const began = performance.now();
      await work();
      const inside = performance.now() - began;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const total = performance.now() - began;
      await shadow.settled();
      if (round < 0) continue;
      if (shadowed) { took.inside.push(inside); took.total.push(total); } else took.off.push(inside);
    }
  }
  setShadowHook(null);
  const middle = (all: number[]): [number, number] => {
    all.sort((a, b) => a - b);
    return [all[Math.floor(all.length / 2)]!, all[Math.floor(all.length * 0.95)]!];
  };
  return { off: middle(took.off), inside: middle(took.inside), total: middle(took.total) };
}

let runs = 0;
const hooks = new WebhookManager({ file: join(dir, "webhooks.json"), botState: () => "ready", enqueue: () => ({ id: `run-${++runs}` }), findRun: () => null, pendingRuns: () => 0, emit: () => {} });
const plain = hooks.create({ name: "Cost plain", prompt: "", botId: "bot-a", maxPendingRuns: 50 });
const filtered = hooks.create({ name: "Cost filtered", prompt: "", botId: "bot-a", payloadFilter: { action: "opened", "items.state": "open" }, maxPendingRuns: 50 });
const big = { action: "opened", items: Array.from({ length: 2_000 }, (_, index) => ({ state: index % 2 ? "open" : "closed", text: "Synthetic item text ".repeat(4) })) };
const listed = hooks.create({ name: "Cost listed", prompt: "", botId: "bot-a", payloadFilter: { "items.x": "open" }, maxPendingRuns: 50 });
const empties = (count: number) => ({ items: Array.from({ length: count }, () => []) });
// Ten chains 28 objects deep in each item of a list, one for each of the filter's ten paths.
const letters = "bcdefghijk".split("");
const chain = (key: string, depth: number): unknown => (depth ? { [key]: chain(key, depth - 1) } : 0);
const chains = (count: number) => ({ a: Array.from({ length: count }, () => Object.fromEntries(letters.map((key) => [key, chain(key, 27)]))) });
const deep = hooks.create({ name: "Cost deep", prompt: "", botId: "bot-a", payloadFilter: Object.fromEntries(letters.map((key) => [`a${`.${key}`.repeat(28)}`, "open"])), maxPendingRuns: 50 });
let delivery = 0;
const deliver = (hook: { webhook: { endpointId: string }; secret: string }, payload: unknown) => () => {
  (hooks as unknown as { rate: Map<string, number[]> }).rate.clear();
  return hooks.receive(hook.webhook.endpointId, hook.secret, { payload: payload as never, deliveryId: `cost-${++delivery}`, eventName: "push" });
};

const appFile = join(dir, "app-triggers.json");
writeFileSync(appFile, JSON.stringify({ version: 1, pollerId: "cost-poller", cursor: 0, triggers: Array.from({ length: 6 }, (_, index) => ({
  id: `trigger-${index}`, name: "Cost", prompt: "", botId: "bot-a", runOn: "maus", enabled: true, app: index % 2 ? "slack" : "gmail", appName: "App", event: "E", eventName: "E",
  delivery: "instant", accountId: "ca_1", config: {}, ...(index % 3 ? { filter: { from: "acme", text: "invoice" } } : {}), remote: { triggerId: `ti_${index % 3}`, state: "active" },
  received: 0, filtered: 0, createdAt: 0, updatedAt: 0 })) }));
const apps = new AppTriggerManager({ file: appFile, broker: {} as never, service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}), botState: () => "ready",
  runs: { enqueue: () => ({ id: `run-${++runs}` }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} }, emit: () => {} });
let seq = 0;
const batch = () => apps.receive(Array.from({ length: 8 }, (_, index) => ({ seq: ++seq, id: `evt-${seq}`, kind: "message" as const, triggerId: `ti_${index % 3}`, receivedAt: 1,
  event: { data: { user: "Ada <ada@acme.com>", text: "the invoice is late", subject: "Synthetic subject" } } })), seq);

const waitFile = join(dir, "waits.json");
writeFileSync(waitFile, JSON.stringify({ version: 1, waits: Array.from({ length: 50 }, (_, index) => ({ id: `wait-${index}`, botId: "bot-a", threadId: "thread-a", label: "Cost wait",
  condition: { kind: "file_exists", path: `/synthetic/never-${index}` }, createdAt: 0, expiresAt: 9e15, nextCheckAt: 0, errors: 0 })) }));
let waitClock = 0;
const waits = new WaitManager({ file: waitFile, now: () => (waitClock += 10_000), probes: { stamp: async () => null }, sourceAlive: () => true, botBusy: () => false,
  post: () => true, followUp: () => {}, showCard: () => undefined, settleCard: () => {} });

const cases: Array<[string, () => unknown]> = [
  ["webhook delivery", deliver(plain, { action: "opened" })], ["webhook delivery, 200 KiB payload filtered", deliver(filtered, big)],
  ["webhook delivery, one path over 85,000 items", deliver(listed, empties(85_000))], ["webhook delivery, one path over 2,000 items", deliver(listed, empties(2_000))],
  ["webhook delivery, ten paths over 38 items of deep chains", deliver(deep, chains(38))], ["webhook delivery, ten paths over 150 items of deep chains", deliver(deep, chains(150))],
  ["app-event batch of 8", batch], ["wait check of 50", () => waits.tick()],
];
const rows: Record<string, Record<string, string>> = {};
for (const held of [false, true]) {
  const remove = held ? addHeldSecretScrubber((text) => text.replaceAll("cost-held-value", "••••••"), () => ({ generation: 1, holds: true })) : null;
  for (const [name, work] of cases) {
    const { off, inside, total } = await measure(work);
    const text = ([median, p95]: [number, number]) => `${median.toFixed(3)} (p95 ${p95.toFixed(3)})`;
    rows[`${name}${held ? " (a held secret registered)" : ""}`] = {
      off: text(off), inside: text(inside), total: text(total),
      addedInside: (inside[0] - off[0]).toFixed(3), addedTotal: (total[0] - off[0]).toFixed(3),
    };
  }
  remove?.();
}
console.log(JSON.stringify({ rounds: ROUNDS, msPerDecision: rows, counts: shadow.counts().admit }, null, 2));
app.close();
rmSync(dir, { recursive: true, force: true });
