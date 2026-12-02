// Runs the Node server's own WebhookManager, AppTriggerManager and WaitManager over the seeded states of
// admit_states.ts for test_admit_parity.py, with the admit shadow's hook set, and prints every decision shown. With
// `identity`, each state runs again with no hook and its transcript must be the same. With `mutant`, one text of one
// server module is replaced as it loads, so a deliberate bug in the managers or their recorders can be tried.
// `leaks` counts the shown decisions holding a text no decision may show.
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";

interface Request { seed: number; kind: "webhook" | "app" | "wait"; first: number; count: number; identity: boolean; mutant?: { file: string; old: string; new: string } }
const request = JSON.parse(readFileSync(0, "utf8")) as Request;

if (request.mutant) {
  const { file, old, new: replacement } = request.mutant;
  const target = new URL(`../../../ai/server/${file}`, import.meta.url).href;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== target) return result;
      const source = String(result.source);
      if (source.split(old).length !== 2) throw new Error(`the mutant's text is not in ${file} exactly once`);
      return { ...result, source: source.replace(old, replacement) };
    },
  });
}

const states = await import("./admit_states.ts");
const { addHeldSecretScrubber } = await import("../../../ai/shared/redact.ts");
addHeldSecretScrubber((text) => states.HELD.reduce((out, held) => out.replaceAll(held, "••••••"), text), () => ({ generation: 1, holds: true }));
let ids = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${(ids++).toString(16).padStart(12, "0")}`;
(crypto as { randomBytes: unknown }).randomBytes = (size: number) => states.seededBytes(size);
syncBuiltinESMExports();

const FORBIDDEN = ["whsec", "wh_", "trigger-", "evt-", "run-", "wait-", "bot-", "thread-", "card-", "ca_", "ti_", "Synthetic hook", "Synthetic stored",
  "Synthetic automation", "Synthetic wait", "Synthetic instructions", "Summarize", "Tell the synthetic", "example.test", "/synthetic/", "synthd",
  "Synth.exe", "Synthetic peer", "Synthetic problem", " failure", "updates-", "room-thread", "group-1", "\"d-", "\" d-", "\"D-", "\"f-", "xxxxxxxxxx", "😀"];

const out = { shows: [] as unknown[], skipped: [] as string[], states: 0, identical: 0, different: [] as number[], leaks: [] as string[] };
const quiet = { error: console.error, warn: console.warn };
console.error = () => {};
console.warn = () => {};
for (let index = request.first; index < request.first + request.count; index += 1) {
  const shown: unknown[] = [];
  const hook = ((library: string, input: unknown, output: unknown, held?: (sent: unknown) => boolean) => {
    if (library !== "admit") return;
    const copy = JSON.parse(JSON.stringify({ input, output })) as { input: unknown };
    if (held?.(copy.input)) out.skipped.push("held");
    else shown.push(copy);
  }) as Parameters<typeof states.runState>[3] & object;
  hook.wants = (library) => library === "admit";
  hook.room = (library) => library === "admit";
  hook.skipped = (library, reason) => { if (library === "admit") out.skipped.push(reason ?? "held"); };
  ids = 0;
  states.resetBytes();
  const on = await states.runState(request.kind, request, index, hook);
  out.states += 1;
  for (const show of shown) {
    const text = JSON.stringify(show);
    const lower = text.toLowerCase();
    const found = FORBIDDEN.find((forbidden) => text.includes(forbidden))
      ?? [...on.secrets, ...states.HELD, "whsec"].find((forbidden) => lower.includes(forbidden.toLowerCase()));
    if (found) out.leaks.push(`${request.kind} ${index}: ${found}`);
  }
  out.shows.push(...shown);
  if (!request.identity) continue;
  ids = 0;
  states.resetBytes();
  const off = await states.runState(request.kind, request, index, null);
  if (states.numbered(on.transcript) === states.numbered(off.transcript)) out.identical += 1;
  else out.different.push(index);
}
console.error = quiet.error;
console.warn = quiet.warn;
process.stdout.write(JSON.stringify(out));
