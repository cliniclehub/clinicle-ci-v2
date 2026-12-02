import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../shared/redact.ts";
import { AppTriggerManager, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { AppEventBatch, heldInAdmit, under, WaitSettle, WebhookAdmit } from "./automation-admit-shadow.ts";
import { createShadow } from "./python-app/shadow.ts";
import { setShadowHook, type ShadowHook } from "./shadow-hook.ts";
import { WaitManager, type WaitManagerOptions } from "./waits.ts";
import { listenWebhookIngress } from "./webhook-ingress.ts";
import { unmatchedPayloadField, WebhookManager, type WebhookEvent, type WebhookManagerOptions } from "./webhooks.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setShadowHook(null);
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-admit-shadow-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A comparison is checked and shown on the turn after its decision. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Shown { input: Record<string, unknown>; output: Record<string, unknown> }

function capture(): { hook: ShadowHook; shown: Shown[]; skipped: string[] } {
  const shown: Shown[] = [];
  const skipped: string[] = [];
  const hook: ShadowHook = (library, input, output, held) => {
    if (library !== "admit") return;
    const copy = JSON.parse(JSON.stringify({ input, output })) as Shown;
    if (held?.(copy.input)) skipped.push("held");
    else shown.push(copy);
  };
  hook.wants = (library) => library === "admit";
  hook.room = () => true;
  hook.skipped = (_library, reason) => skipped.push(reason ?? "held");
  return { hook, shown, skipped };
}

function webhookOptions(dir: string, log: unknown[] = []): WebhookManagerOptions {
  let runs = 0;
  return {
    file: join(dir, "webhooks.json"),
    botState: (botId) => { log.push(["botState", botId]); return "ready"; },
    enqueue: (input) => { log.push(["enqueue", input.deliveryId]); return { id: `run-${++runs}` }; },
    findRun: () => null,
    pendingRuns: () => 0,
    emit: (event) => log.push(["emit", event.kind]),
  };
}

/** An app-trigger manager over one synthetic trigger for each filter: `trigger-synthetic-N` on `remote-N`; the first two
 * accounts have long ids, the rest short ones. */
function appsWith(dir: string, filters: Array<Record<string, string>>): AppTriggerManager {
  const file = join(dir, "app-triggers.json");
  const accounts = ["ca_SyntheticAcct1", "ca_SyntheticAcct2", "ca_3"];
  const triggers = [...filters, {}].map((filter, index) => ({ id: `trigger-synthetic-${index + 1}`, name: "Synthetic", prompt: "", botId: "bot-a", runOn: "maus", enabled: true, app: "slack", appName: "Slack",
    event: "E", eventName: "E", delivery: "instant", accountId: accounts[index] ?? "ca_3", config: {}, filter,
    remote: { triggerId: index === 1 ? "ti_remote_synthetic" : `remote-${index + 1}`, state: "active" }, received: 0, filtered: 0, createdAt: 0, updatedAt: 0 }));
  writeFileSync(file, JSON.stringify({ version: 1, pollerId: "synthetic-poller", cursor: 0, triggers }));
  return new AppTriggerManager({
    file, broker: {} as AppTriggerManagerOptions["broker"], service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}), botState: () => "ready",
    runs: { enqueue: () => ({ id: "run-1" }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
  });
}

describe("the admit shadow", () => {
  it("decides a delivery exactly as without it, and shows its admission", async () => {
    const run = async (hook: ShadowHook | null) => {
      setShadowHook(hook);
      const log: unknown[] = [];
      const manager = new WebhookManager({ ...webhookOptions(folder(), log), now: () => 1_000 });
      const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { action: "opened" } });
      const results = ["opened", "closed", "opened"].map((action, index) => {
        try { return manager.receive(webhook.endpointId, secret, { payload: { action }, deliveryId: `d-${index % 2}` }); } catch (error) { return String(error); }
      });
      await turn();
      setShadowHook(null);
      return JSON.stringify([results, log]).replace(/[0-9a-f-]{36}/g, "#");
    };
    const { hook, shown } = capture();
    expect(await run(hook)).toBe(await run(null));
    expect(shown.map((one) => Object.keys(one.output).filter((key) => key !== "calls" && key !== "rate"))).toEqual([["admitted"], ["receipt"], ["receipt"]]);
  });

  it("builds no recorder while the shadow is off or has no room", () => {
    const open = vi.spyOn(WebhookAdmit, "open");
    const batch = vi.spyOn(AppEventBatch, "open");
    const settle = vi.spyOn(WaitSettle, "open");
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a" });
    manager.receive(webhook.endpointId, secret, { payload: {} });
    const { hook } = capture();
    hook.room = () => false;
    setShadowHook(hook);
    manager.receive(webhook.endpointId, secret, { payload: {} });
    expect(open).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("counts a decision whose recorder cannot be made as skipped, and decides it with the manager's own options", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const options = webhookOptions(folder());
    let reads = 0;
    const findRun = options.findRun!;
    Object.defineProperty(options, "findRun", { get: () => { reads += 1; if (reads === 2) throw new Error("Synthetic recorder fault"); return findRun; } });
    const manager = new WebhookManager(options);
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a" });
    expect(manager.receive(webhook.endpointId, secret, { payload: {}, deliveryId: "d-1" })).toMatchObject({ runId: "run-1", duplicate: false });
    expect(skipped).toEqual(["held"]);
    expect(shown).toEqual([]);
    expect(manager.receive(webhook.endpointId, secret, { payload: {}, deliveryId: "d-1" })).toMatchObject({ runId: "run-1", duplicate: true });
    await turn();
    expect(shown).toHaveLength(1);
  });

  it("lets a callback's throw out of the decision unchanged, and shows where it threw", async () => {
    const { hook, shown } = capture();
    setShadowHook(hook);
    const failure = Object.assign(new Error("Synthetic lookup failure"), { status: 503 });
    const manager = new WebhookManager({ ...webhookOptions(folder()), findRun: () => { throw failure; } });
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a" });
    expect(() => manager.receive(webhook.endpointId, secret, { payload: {}, deliveryId: "d-1" })).toThrow(failure);
    await turn();
    expect(shown[0]!.output).toMatchObject({ threw: "call", calls: [["botState", 1, "ready"], ["findRun", 1, { threw: null }]] });
    expect(JSON.stringify(shown)).not.toContain("Synthetic lookup failure");
  });

  it("shows an app-event batch and a wait's settling with no id, name, label or text of theirs", async () => {
    const { hook, shown } = capture();
    setShadowHook(hook);
    const dir = folder();
    const options: AppTriggerManagerOptions = {
      file: join(dir, "app-triggers.json"), now: () => Date.UTC(2026, 10, 25),
      broker: {} as AppTriggerManagerOptions["broker"], service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}),
      botState: () => "ready",
      runs: { enqueue: () => ({ id: "run-secret-id" }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
    };
    writeFileSync(options.file!, JSON.stringify({ version: 1, pollerId: "synthetic-poller", cursor: 0, triggers: [{ id: "trigger-secret-id", name: "Synthetic automation", prompt: "Synthetic instructions", botId: "bot-secret-id",
      runOn: "maus", enabled: true, app: "slack", appName: "Slack", event: "E", eventName: "E", delivery: "instant", accountId: "account-secret-id", config: {},
      remote: { triggerId: "remote-secret-id", state: "active" }, received: 0, filtered: 0, createdAt: 0, updatedAt: 0 }] }));
    const apps = new AppTriggerManager(options);
    apps.receive([{ seq: 1, id: "event-secret-id", kind: "message", triggerId: "remote-secret-id", receivedAt: 5, event: { data: { subject: "Synthetic patient note" } } }], 1);
    writeFileSync(join(dir, "waits.json"), JSON.stringify({ version: 1, waits: [{ id: "wait-secret-id", botId: "bot-secret-id", threadId: "thread-secret-id", label: "Synthetic label",
      condition: { kind: "file_exists", path: "/synthetic/secret-path" }, followUp: "Synthetic follow-up", createdAt: 0, expiresAt: 3_600_000, nextCheckAt: 0, errors: 0 }] }));
    const waits = new WaitManager({
      file: join(dir, "waits.json"), now: () => 10_000, probes: { stamp: async () => ({ size: 1, mtimeMs: 1 }) },
      sourceAlive: () => true, botBusy: () => false, post: () => true, followUp: () => {}, showCard: () => undefined, settleCard: () => {},
    } satisfies WaitManagerOptions);
    await waits.tick();
    await turn();
    expect(shown.map((one) => one.input.kind)).toEqual(["app", "wait"]);
    const text = JSON.stringify(shown);
    for (const hidden of ["secret-id", "Synthetic automation", "Synthetic instructions", "Synthetic patient note", "Synthetic label", "secret-path", "Synthetic follow-up"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("finds the secret mark, the delivery's own secret and a held secret lower-cased, and in an app event's JSON", () => {
    expect(heldInAdmit({ note: "WHSEC_x" }, "")).toBe(true);
    expect(heldInAdmit({ ["WhSec_key"]: 1 }, "")).toBe(true);
    expect(heldInAdmit({ note: "A-PLAIN-KEY" }, "a-plain-key")).toBe(true);
    expect(heldInAdmit({ note: "nothing" }, "a-plain-key")).toBe(false);
    const remove = addHeldSecretScrubber((text) => text.replaceAll("vault-value", "••••••").replaceAll("subject\":\"re", "••••••"), () => ({ generation: 1, holds: true }));
    cleanups.push(remove);
    expect(heldInAdmit({ note: "VAULT-VALUE" }, "")).toBe(true);
    expect(heldInAdmit([true, null, 7], "")).toBe(false);
    expect(heldInAdmit({ subject: "Re: x" }, "")).toBe(false);
    expect(heldInAdmit({}, "", [{ subject: "Re: x" }])).toBe(true);
  });

  it("checks a held secret in a number's text", () => {
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("918273645", "••••••"), () => ({ generation: 1, holds: true })));
    expect(heldInAdmit({ count: 918_273_645 }, "")).toBe(true);
    expect(heldInAdmit({ count: 7 }, "")).toBe(false);
  });

  it("finds the delivery's secret without its mark, and any run of 32 base64url characters", () => {
    expect(heldInAdmit({ note: "SHORT-own-key" }, "whsec_short-OWN-key")).toBe(true);
    expect(heldInAdmit({ note: "whsec short-own-key" }, "whsec_short-own-key")).toBe(true);
    expect(heldInAdmit({ note: `see ${"aB3_-xY9".repeat(4)}.` }, "")).toBe(true);
    expect(heldInAdmit({ ["a".repeat(32)]: 1 }, "")).toBe(true);
    expect(heldInAdmit({ note: `${"a".repeat(31)} ${"b".repeat(31)}` }, "")).toBe(false);
  });

  it("takes a text of 12 characters or more of the delivery's secret for a piece of it", () => {
    const secret = "whsec_Qr7-Ab3_Kd9mPz2xWn5tLc8v";
    expect(heldInAdmit({ note: "QR7-ab3_kd9m" }, secret)).toBe(true);
    expect(heldInAdmit({ Pz2xWn5tLc8v: 1 }, secret)).toBe(true);
    expect(heldInAdmit(["Qr7-Ab3_Kd9", "mPz2xWn5tLc"], secret)).toBe(true);
    expect(heldInAdmit({ note: "Qr7-Ab3_Kd9X" }, secret)).toBe(false);
    expect(heldInAdmit({ note: "a plain note of some length" }, "")).toBe(false);
  });

  it("finds a part of the delivery's secret inside longer text, and a secret split across fields", () => {
    const secret = "whsec_Qr7-Ab3_Kd9mPz2xWn5tLc8v";
    expect(heldInAdmit({ note: "see Kd9mPz2xWn5t, ok" }, secret)).toBe(true);
    expect(heldInAdmit({ a: "Qr7-Ab", b: "3_Kd9m" }, secret)).toBe(true);
    expect(heldInAdmit({ a: "Kd9mPz", b: { c: "2xWn5t" } }, secret)).toBe(true);
    expect(heldInAdmit({}, secret, [{ a: "Qr7-Ab", b: "3_Kd9m" }])).toBe(true);
    expect(heldInAdmit(["whs", "ec_x"], "")).toBe(true);
    expect(heldInAdmit({ a: "short-own", b: "-key" }, "short-own-key")).toBe(true);
    expect(heldInAdmit({ a: "Qr7-Ab", b: "3_Kd9X", c: "see Kd9mPz2xWn5, ok" }, secret)).toBe(false);
    // Many short fields in a row are no run of characters a secret could be.
    expect(heldInAdmit(Array.from({ length: 40 }, (_, at) => `f${at}`), "")).toBe(false);
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("vault-value", "••••••").replaceAll("two words", "••••••"), () => ({ generation: 1, holds: true })));
    expect(heldInAdmit(["VAULT-", "value"], "")).toBe(true);
    expect(heldInAdmit({ a: "two", b: "words" }, "")).toBe(true);
    expect(heldInAdmit({}, "", [["vault-", "value"]])).toBe(true);
    expect(heldInAdmit(["vault", "valve"], "")).toBe(false);
  });

  it("does not show a delivery's own secret split across two fields, items or keys", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { action: "opened", other: "x", "items.state": "x" } });
    const bare = secret.slice("whsec_".length);
    const [one, two] = [bare.slice(0, 22), bare.slice(22)];
    const payloads: Array<WebhookEvent["payload"]> = [{ action: one, other: two }, { items: [{ state: one }, { state: two }] }, { items: [{ state: [one.toUpperCase()] }] }, { other: two }];
    for (const payload of payloads) manager.receive(webhook.endpointId, secret, { payload });
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held", "held", "held", "held"]);
  });

  it("stops a projection past its budget inside the decision, and counts the delivery dropped as too large", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const tenPaths = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`items.f${index}`, "x"]));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: tenPaths });
    // About 255 KB of JSON, which projects to a body under the cap.
    let reads = 0;
    const items = new Proxy(Array.from({ length: 85_000 }, () => ({})), { get: (own, key, receiver) => { if (typeof key === "string" && key !== "length") reads += 1; return Reflect.get(own, key, receiver) as unknown; } });
    setShadowHook(null);
    expect(() => manager.receive(webhook.endpointId, secret, { payload: { items } })).not.toThrow();
    const without = reads;
    reads = 0;
    setShadowHook(hook);
    expect(manager.receive(webhook.endpointId, secret, { payload: { items } })).toMatchObject({ ignored: true });
    // The projection read about a tenth of a budget's worth of items (ten paths each), not all of them.
    expect(reads - without).toBeLessThan(27_000);
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["large"]);
  });

  it("charges a projection for each path it reads on and each character it keeps", () => {
    const empties = Array.from({ length: 30_000 }, () => ({}));
    const paths = (count: number) => Array.from({ length: count }, (_, index) => ["items", `f${index}`]);
    expect(() => under({ items: empties }, paths(10))).toThrow();
    expect(() => under({ items: empties.slice(0, 2_000) }, paths(1))).not.toThrow();
    // Far under what the places alone may cost, many paths still cost for each item they come to.
    expect(() => under({ items: empties.slice(0, 750) }, paths(100))).toThrow();
    expect(() => under({ items: empties.slice(0, 750) }, paths(1))).not.toThrow();
    expect(() => under({ items: Array.from({ length: 750 }, () => 1) }, paths(100))).toThrow();
    // An item that is not read further costs as much, for each path that comes to it.
    expect(() => under({ items: Array.from({ length: 30_000 }, () => 1) }, paths(10))).toThrow();
    expect(() => under({ action: "y".repeat(270_000) }, [["action"]])).toThrow();
    expect(() => under({ items: Array.from({ length: 300 }, () => "y".repeat(1_000)) }, [["items"]])).toThrow();
    expect(() => under({ items: Array.from({ length: 20 }, () => ({ state: "y".repeat(15_000) })) }, [["items", "state"]])).toThrow();
    // A key it keeps, over and over.
    const key = "k".repeat(100);
    expect(() => under({ items: Array.from({ length: 750 }, () => ({ [key]: 1 })) }, [["items", key]])).toThrow();
  });

  it("charges each place in a list enough that one path over a long list drops the delivery before walking it", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const cases: Array<[string, () => WebhookEvent["payload"]]> = [["items.x", () => []], ["items.x", () => ({})], ["items.x.0", () => ({ x: [1] })], ["items", () => 0]];
    for (const [path, item] of cases) {
      const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { [path]: "v" } });
      let reads = 0;
      const items = new Proxy(Array.from({ length: 40_000 }, item), { get: (own, key, receiver) => { if (typeof key === "string" && key !== "length") reads += 1; return Reflect.get(own, key, receiver) as unknown; } });
      setShadowHook(null);
      manager.receive(webhook.endpointId, secret, { payload: { items } });
      const without = reads;
      reads = 0;
      setShadowHook(hook);
      manager.receive(webhook.endpointId, secret, { payload: { items } });
      // Not one item is read for the projection: the whole list is charged first.
      expect(reads).toBe(without);
    }
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["large", "large", "large", "large"]);
    // About 2,000 places in all, nested ones and an app event's lists among them.
    const places = (count: number) => Array.from({ length: count }, () => []);
    expect(() => under({ items: places(2_000) }, [["items", "x"]])).not.toThrow();
    expect(() => under({ items: places(2_100) }, [["items", "x"]])).toThrow();
    // An index charges the places up to it, not the whole list.
    expect(() => under({ items: places(20_000) }, [["items", "9", "x"]])).not.toThrow();
    expect(() => under({ items: places(20_000) }, [["items", "2100", "x"]])).toThrow();
    expect(() => under({ items: [places(1_100), places(1_100)] }, [["items", "x"]])).toThrow();
    expect(() => under({ items: Array.from({ length: 2_100 }, () => 1) }, [["items"]])).toThrow();
  });

  it("charges each step into an object enough that ten paths over deep object chains in a list drop early", async () => {
    const letters = "bcdefghijk".split("");
    // Each item holds ten chains 28 objects deep, and each of the filter's paths walks one of them to its end.
    const chain = (key: string, depth: number): unknown => (depth ? { [key]: chain(key, depth - 1) } : 0);
    const items = (count: number) => Array.from({ length: count }, () => Object.fromEntries(letters.map((key) => [key, chain(key, 27)])));
    const filter = Object.fromEntries(letters.map((key) => [`a${`.${key}`.repeat(28)}`, "v"]));
    const paths = Object.keys(filter).map((field) => field.split("."));
    // The most that fits: about 38 such items, some 10,000 steps into objects.
    expect(() => under({ a: items(36) }, paths)).not.toThrow();
    expect(() => under({ a: items(40) }, paths)).toThrow();
    // One path down one chain an item stops at about as many steps.
    const single = (count: number) => ({ a: Array.from({ length: count }, () => chain("b", 28)) });
    expect(() => under(single(300), [paths[0]!])).not.toThrow();
    expect(() => under(single(350), [paths[0]!])).toThrow();
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: filter });
    // 255 KB of JSON.
    expect(manager.receive(webhook.endpointId, secret, { payload: { a: items(150) } as unknown as WebhookEvent["payload"] })).toMatchObject({ ignored: true });
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["large"]);
  });

  it("does not serialise app data shown whole whose texts alone pass the cap", async () => {
    const { hook, shown, skipped } = capture();
    const apps = appsWith(folder(), [{ text: "nobody" }]);
    setShadowHook(hook);
    const stringify = vi.spyOn(JSON, "stringify");
    apps.receive([{ seq: 1, id: "event-1", kind: "message", triggerId: "remote-1", receivedAt: 5, event: { data: { text: "x ".repeat(140_000) } } }], 1);
    expect(stringify.mock.calls.filter(([value]) => Boolean((value as { output?: unknown } | null)?.output))).toEqual([]);
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["large"]);
  });

  it("charges an app event's list of values as it charges a payload's", async () => {
    const { hook, shown, skipped } = capture();
    const apps = appsWith(folder(), [{ from: "nobody" }]);
    setShadowHook(hook);
    const event = (seq: number, from: unknown) => ({ seq, id: `event-${seq}`, kind: "message" as const, triggerId: "remote-1", receivedAt: 5, event: { data: { from } } });
    apps.receive([event(1, Array.from({ length: 1_900 }, () => "p"))], 1);
    apps.receive([event(2, Array.from({ length: 2_020 }, () => "p"))], 2);
    apps.receive([event(3, [Array.from({ length: 1_100 }, () => 1), Array.from({ length: 1_100 }, () => 1)])], 3);
    await turn();
    expect(shown).toHaveLength(1);
    expect(skipped).toEqual(["large", "large"]);
  });

  it("holds back an app batch whose data shows a trigger's, a connected account's or a remote trigger's id", async () => {
    const { hook, shown, skipped } = capture();
    const apps = appsWith(folder(), [{ text: "hello" }, { text: "nobody" }]);
    setShadowHook(hook);
    let seq = 0;
    const receive = (data: Record<string, unknown>, extra: Array<{ kind: "message" | "account_expired"; triggerId: string | null; data: Record<string, unknown> }> = []) => {
      const events = [{ kind: "message" as const, triggerId: "remote-1" as string | null, data }, ...extra].map((one) => ({ seq: (seq += 1), id: `event-${seq}`, kind: one.kind, triggerId: one.triggerId, receivedAt: 5, event: { data: one.data } }));
      apps.receive(events, seq);
    };
    // The trigger's own, another trigger's, as a value, inside a text and as a key.
    receive({ text: "hello", connected_account_id: "ca_SyntheticAcct1" });
    receive({ text: "hello", trigger_id: "ti_remote_synthetic" });
    receive({ text: "hello", note: "from CA_SYNTHETICACCT2 today" });
    receive({ text: "hello", "remote-3": true });
    receive({ text: "hello", note: "see trigger-synthetic-1" });
    // A short one as a whole text.
    receive({ text: "hello", short: "ca_3" });
    // An id only this batch's events name: another event's remote trigger, and the account it says expired.
    receive({ text: "hello", note: "ti_unbound_synthetic" }, [{ kind: "message", triggerId: "ti_unbound_synthetic", data: {} }]);
    receive({ text: "hello", note: "ca_expired_synthetic" }, [{ kind: "account_expired", triggerId: null, data: { connected_account_id: "ca_expired_synthetic" } }]);
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(Array.from({ length: 8 }, () => "held"));
    receive({ text: "hello", short: "ca_30", note: "a synthetic note" });
    await turn();
    expect(shown).toHaveLength(1);
  });

  it("stops reading an app batch's named fields at the budget, whatever its events hold", async () => {
    const { hook, shown, skipped } = capture();
    const dir = folder();
    const file = join(dir, "app-triggers.json");
    writeFileSync(file, JSON.stringify({ version: 1, pollerId: "synthetic-poller", cursor: 0, triggers: [{ id: "trigger-1", name: "Synthetic", prompt: "", botId: "bot-a", runOn: "maus", enabled: true, app: "slack",
      appName: "Slack", event: "E", eventName: "E", delivery: "instant", accountId: "account-a", config: {}, filter: { from: "nobody" }, remote: { triggerId: "remote-1", state: "active" }, received: 0, filtered: 0, createdAt: 0, updatedAt: 0 }] }));
    const apps = new AppTriggerManager({
      file, broker: {} as AppTriggerManagerOptions["broker"], service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}), botState: () => "ready",
      runs: { enqueue: () => ({ id: "run-1" }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
    });
    let reads = 0;
    const from = new Proxy(Array.from({ length: 600_000 }, () => null), { get: (own, key, receiver) => { if (typeof key === "string" && key !== "length") reads += 1; return Reflect.get(own, key, receiver) as unknown; } });
    const event = (seq: number, data: Record<string, unknown>) => ({ seq, id: `event-${seq}`, kind: "message" as const, triggerId: "remote-1", receivedAt: 5, event: { data } });
    apps.receive([event(1, { from })], 1);
    const without = reads;
    reads = 0;
    setShadowHook(hook);
    apps.receive([event(2, { from })], 2);
    // The manager read what it reads without the shadow; the projection, nothing: the whole list is charged first.
    expect(reads).toBe(without);
    // Keys no filter names cost a unit each too, and the budget is the batch's, not each event's.
    const others = Object.fromEntries(Array.from({ length: 35_000 }, (_, index) => [`k${index}`, 1]));
    apps.receive([event(3, others), event(4, others)], 4);
    apps.receive([event(5, others)], 5);
    await turn();
    expect(skipped).toEqual(["large", "large"]);
    expect(shown.map((one) => (one.input.events as Array<{ data: unknown }>).map((each) => each.data))).toEqual([[{}]]);
  });

  it("does not show an unmarked secret, its own or another webhook's, in a payload or as the event name", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const one = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { action: "opened" }, eventTypes: ["push"] });
    const other = manager.create({ name: "Synthetic other", prompt: "", botId: "bot-a" });
    const bare = (secret: string) => secret.slice("whsec_".length);
    const events = [
      { payload: { action: bare(one.secret) }, eventName: "push" },
      { payload: { action: `whsec ${bare(one.secret)}` }, eventName: "push" },
      { payload: { action: bare(other.secret) }, eventName: "push" },
      { payload: { action: "opened" }, eventName: bare(one.secret) },
      { payload: { action: "opened" }, eventName: bare(other.secret) },
    ];
    for (const event of events) manager.receive(one.webhook.endpointId, one.secret, event);
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held", "held", "held", "held", "held"]);
  });

  it("only snapshots inside the decision: the check and the hook run on the next turn", async () => {
    const { hook, shown } = capture();
    const held = vi.spyOn(JSON, "parse");
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a" });
    held.mockClear();
    manager.receive(webhook.endpointId, secret, { payload: {} });
    expect(held).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    await turn();
    setShadowHook(null);
    expect(shown).toHaveLength(1);
  });

  it("counts once, dropped, a comparison decided as the app stops, and never shows it to the removed hook", async () => {
    const bodies: string[] = [];
    const socketPath = await appSocket(bodies);
    const shadow = createShadow({
      sidecar: { status: () => "ready", socketPath: () => socketPath, signInternal: () => "s1.x.mac", whenReady: async () => true },
      libraries: ["admit"], log: () => {},
    });
    setShadowHook(shadow.hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a" });
    manager.receive(webhook.endpointId, secret, { payload: {} });
    // As python-app/index.ts closes: the hook is unset, then what is in hand is awaited.
    setShadowHook(null);
    await shadow.settled();
    await turn();
    expect(shadow.counts().admit).toEqual({ compared: 0, differed: 0, dropped: 1, failed: 0, skipped: 0 });
    expect(bodies).toEqual([]);
  });

  it("counts a comparison past 256 KiB dropped, and sends none of it", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { action: "opened" } });
    // Over the cap by its texts alone, and only once serialised (each of these characters is six bytes of JSON).
    const stringify = vi.spyOn(JSON, "stringify");
    manager.receive(webhook.endpointId, secret, { payload: { action: "x ".repeat(140_000) } });
    // The first comparison is never serialised at all (the manager serialises the payload for itself).
    expect(stringify.mock.calls.filter(([value]) => Boolean((value as { output?: unknown } | null)?.output))).toEqual([]);
    stringify.mockRestore();
    manager.receive(webhook.endpointId, secret, { payload: { action: "\u0001".repeat(50_000) } });
    await turn();
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["large", "large"]);
  });

  it("keeps of a payload only what the filter's paths read, with the same answer", () => {
    const payload = {
      action: " Opened ", patient: "Synthetic patient", items: [{ state: "closed", note: "Synthetic note" }, { state: "open", tags: ["a", { b: 1 }] }, null],
      list: ["x", { deep: "Synthetic deep" }, ["y"]], nested: { "0": { v: 1 }, other: 2 }, text: "Synthetic text",
    };
    const filters: Array<Record<string, string>> = [
      { action: "opened" }, { "items.state": "open" }, { "items.1.state": "open", "items.state": "closed" }, { "items.1.tags": "a" },
      { "items.1.tags.1.b": "1" }, { list: "x" }, { "list.2": "y" }, { "list.1.deep": "synthetic deep" }, { "nested.0.v": "1" }, { "items.2": "null" },
      { "items.9.state": "open" }, { "text.length": "14" }, { "items.01.state": "open" }, { missing: "x" }, { items: "x" }, { "items.state": "null", items: "null" },
    ];
    for (const filter of filters) {
      // As the port reads it: after JSON.
      const kept = JSON.parse(JSON.stringify(under(payload, Object.keys(filter).map((field) => field.split("."))))) as Record<string, unknown>;
      expect(unmatchedPayloadField(filter, kept), JSON.stringify(filter)).toBe(unmatchedPayloadField(filter, payload));
    }
    expect(under(payload, [["action"]])).toEqual({ action: " Opened " });
    expect(under(payload, [["items", "1", "state"]])).toEqual({ items: [null, { state: "open" }] });
    // An item an index names is read by the paths every item is read by, too.
    expect(under(payload, [["items", "1", "state"], ["items", "tags"]])).toEqual({ items: [{}, { tags: ["a", {}], state: "open" }, null] });
    expect(JSON.stringify(under(payload, [["items", "state"], ["list"]]))).not.toContain("Synthetic");
  });

  it("shows a webhook's payload only under its filter's paths, and not one holding a delivery, endpoint or webhook id", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager(webhookOptions(folder()));
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { ref: "nothing" } });
    const other = manager.create({ name: "Synthetic other", prompt: "", botId: "bot-a" });
    const receive = (ref: string, deliveryId?: string) => manager.receive(webhook.endpointId, secret, { payload: { ref, patient: "Synthetic patient" }, ...(deliveryId ? { deliveryId } : {}) });
    receive("plain", "evt_1Q2w3E4r5T6y");
    receive("short", "d-1");
    await turn();
    expect(shown.map((one) => (one.input.event as { payload: unknown }).payload)).toEqual([{ ref: "plain" }, { ref: "short" }]);
    receive("echo of EVT_9z8y7x6w", "evt_9z8y7x6w");
    receive("d-2", "d-2");
    receive(`https://hooks.example.test/hooks/${webhook.endpointId}`);
    receive(other.webhook.endpointId);
    receive(`id ${webhook.id}`);
    await turn();
    expect(shown).toHaveLength(2);
    expect(skipped).toEqual(["held", "held", "held", "held", "held"]);
  });

  it("does not show an earlier delivery's id of the endpoint, repeated in a payload", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const manager = new WebhookManager({ ...webhookOptions(folder()), findRun: () => null });
    const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", payloadFilter: { ref: "go" } });
    manager.receive(webhook.endpointId, secret, { payload: { ref: "go" }, deliveryId: "d-7" });
    manager.receive(webhook.endpointId, secret, { payload: { ref: "D-7" } });
    await turn();
    expect(shown).toHaveLength(1);
    expect(skipped).toEqual(["held"]);
  });

  it("shows of an app event only the fields the set filter keys name, and all of it only for a text filter", async () => {
    const { hook, shown, skipped } = capture();
    setShadowHook(hook);
    const dir = folder();
    const file = join(dir, "app-triggers.json");
    const trigger = (n: number, filter: Record<string, string>) => ({ id: `trigger-${n}`, name: "Synthetic", prompt: "", botId: "bot-a", runOn: "maus", enabled: true, app: "slack", appName: "Slack",
      event: "E", eventName: "E", delivery: "instant", accountId: "account-a", config: {}, filter, remote: { triggerId: `remote-${n}`, state: "active" }, received: 0, filtered: 0, createdAt: 0, updatedAt: 0 });
    writeFileSync(file, JSON.stringify({ version: 1, pollerId: "synthetic-poller", cursor: 0,
      triggers: [trigger(1, { from: "ada", subject: "  " }), trigger(2, { text: "invoice" }), trigger(3, { label: "urgent" })] }));
    const apps = new AppTriggerManager({
      file, broker: {} as AppTriggerManagerOptions["broker"], service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}), botState: () => "ready",
      runs: { enqueue: () => ({ id: "run-1" }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
    });
    const data = { user: { name: "Synthetic profile" }, sender: "Ada", subject: "Synthetic subject", labels: ["urgent", 3, { x: "Synthetic" }], body: "invoice" };
    const event = (seq: number, remote: number, id = `event-${seq}`) => ({ seq, id, kind: "message" as const, triggerId: `remote-${remote}`, receivedAt: 5, event: { data } });
    apps.receive([event(1, 1), event(2, 2), event(3, 3)], 3);
    await turn();
    expect((shown[0]!.input.events as Array<{ data: unknown }>).map((one) => one.data))
      .toEqual([{ user: null, sender: "Ada" }, data, { labels: ["urgent", 3, null] }]);
    apps.receive([{ ...event(4, 2, "evt_9z8y7x6w5v"), event: { data: { body: "invoice evt_9z8y7x6w5v" } } }], 4);
    await turn();
    expect(shown).toHaveLength(1);
    expect(skipped).toEqual(["held"]);
  });

  it("calls an option it does not record with its own this, even while a decision runs", async () => {
    class Options {
      #cancelled = 0;
      count = 0;
      once = true;
      file = join(folder(), "webhooks.json");
      manager: WebhookManager | null = null;
      botState() { return "ready" as const; }
      enqueue() { return { id: "run-1" }; }
      cancelQueued() { this.count += 1; this.#cancelled += 1; }
      cancelled() { return this.#cancelled; }
      emit(event: { kind: string }) {
        if (event.kind !== "webhook.attempt" || !this.once) return;
        this.once = false;
        this.manager!.removeForBot("bot-b");
      }
    }
    const run = (hook: ShadowHook | null) => {
      setShadowHook(hook);
      const options = new Options();
      const manager = new WebhookManager(options);
      options.manager = manager;
      const { webhook, secret } = manager.create({ name: "A", prompt: "", botId: "bot-a", eventTypes: ["push"] });
      manager.create({ name: "B", prompt: "", botId: "bot-b" });
      manager.receive(webhook.endpointId, secret, { payload: {}, eventName: "pull" });
      setShadowHook(null);
      return [options.count, options.cancelled(), manager.list().length];
    };
    expect(run(capture().hook)).toEqual(run(null));
    expect(run(null)).toEqual([1, 1, 1]);
  });

  it("counts a decision another interrupts as skipped, shows the inner one, and gives the options back after each", async () => {
    const run = async (hook: ShadowHook | null) => {
      setShadowHook(hook);
      const log: unknown[] = [];
      const options = webhookOptions(folder(), log);
      let again: (() => void) | null = null;
      const own = { ...options, emit: (event: Parameters<NonNullable<WebhookManagerOptions["emit"]>>[0]) => { options.emit!(event); const once = again; again = null; once?.(); } };
      const manager = new WebhookManager(own);
      const { webhook, secret } = manager.create({ name: "Synthetic", prompt: "", botId: "bot-a", eventTypes: ["push"] });
      const receive = (eventName: string) => {
        manager.receive(webhook.endpointId, secret, { payload: {}, eventName });
        expect((manager as unknown as { options: unknown }).options).toBe(own);
      };
      again = () => receive("inner");
      receive("outer");
      receive("after");
      await turn();
      setShadowHook(null);
      return JSON.stringify(log).replace(/[0-9a-f-]{36}/g, "#");
    };
    const { hook, shown, skipped } = capture();
    expect(await run(hook)).toBe(await run(null));
    expect(shown.map((one) => (one.input.event as { eventName: string }).eventName)).toEqual(["inner", "after"]);
    expect(skipped).toEqual(["held"]);
  });

  it("gives an app-trigger and a wait manager their own options back after each decision", async () => {
    setShadowHook(capture().hook);
    const dir = folder();
    const appOptions: AppTriggerManagerOptions = {
      file: join(dir, "app-triggers.json"), broker: {} as AppTriggerManagerOptions["broker"], service: () => ({ available: false, reason: "off" }), connectedApps: async () => ({}),
      botState: () => "ready", runs: { enqueue: () => ({ id: "run-1" }), merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
    };
    const apps = new AppTriggerManager(appOptions);
    apps.receive([], 1);
    expect((apps as unknown as { options: unknown }).options).toBe(appOptions);
    const waitOptions: WaitManagerOptions = { file: join(dir, "waits.json"), sourceAlive: () => true, botBusy: () => false, post: () => true, followUp: () => {}, showCard: () => undefined, settleCard: () => {} };
    const waits = new WaitManager(waitOptions);
    await waits.tick();
    expect((waits as unknown as { options: unknown }).options).toBe(waitOptions);
  });

  it("shows no verdict of a wait removed while its probe ran", async () => {
    const { hook, shown } = capture();
    setShadowHook(hook);
    const file = join(folder(), "waits.json");
    const wait = (id: string) => ({ id, botId: "bot-a", threadId: "thread-a", label: "Synthetic", condition: { kind: "file_exists", path: `/synthetic/${id}` }, createdAt: 0, expiresAt: 3_600_000, nextCheckAt: 0, errors: 0 });
    writeFileSync(file, JSON.stringify({ version: 1, waits: [wait("wait-a"), wait("wait-b")] }));
    const waits: WaitManager = new WaitManager({
      file, now: () => 10_000, sourceAlive: () => true, botBusy: () => false, post: () => true, followUp: () => {}, showCard: () => undefined, settleCard: () => {},
      probes: { stamp: async (path) => { if (path.endsWith("wait-a")) waits.cancel("wait-a", "bot-a"); return null; } },
    });
    await waits.tick();
    await turn();
    expect(shown[0]!.input.waits).toHaveLength(1);
    expect(shown[0]!.input.verdicts).toEqual([[1, { met: false }]]);
  });
});

async function appSocket(bodies: string[]): Promise<string> {
  const dir = mkdtempSync("/tmp/omb-admit-app-");
  const socketPath = join(dir, "app.sock");
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ match: true, differs: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
  return socketPath;
}

describe("the admit shadow's secrets, with the real webhook key store and receiver", () => {
  it("never sends a webhook's secret, hash, sealed copy, key, endpoint or delivery id, nor a held secret", async () => {
    const bodies: string[] = [];
    const socketPath = await appSocket(bodies);
    const shadow = createShadow({
      sidecar: { status: () => "ready", socketPath: () => socketPath, signInternal: () => "s1.x.mac", whenReady: async () => true },
      libraries: ["admit"], log: () => {},
    });
    setShadowHook(shadow.hook);
    const held = "vault-held-value-9";
    // Saying what it masks, as the server's scrubbers do: a search across a list's strings cannot read one that does not.
    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(held, "••••••"), () => ({ generation: 1, holds: true, forms: [held] })));
    const dir = folder();
    const manager = new WebhookManager(webhookOptions(dir));
    const filtered = manager.create({ name: "Synthetic filtered", prompt: "", botId: "bot-a", payloadFilter: { action: "opened", note: "synthetic" }, eventTypes: ["push"] });
    const plain = manager.create({ name: "Synthetic plain", prompt: "", botId: "bot-a" });
    const other = manager.create({ name: "Synthetic other", prompt: "", botId: "bot-a" });
    const ingress = await listenWebhookIngress(manager, { port: 0 });
    cleanups.push(() => new Promise<void>((resolve) => ingress.server.close(() => resolve())));
    const post = (endpointId: string, secret: string, body: unknown, headers: Record<string, string> = {}, inPath = false) =>
      fetch(`${ingress.baseUrl}/hooks/${endpointId}${inPath ? `/${encodeURIComponent(secret)}` : ""}`, {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...(inPath ? {} : { authorization: `Bearer ${secret}` }), ...headers },
      });
    const deliveries: Array<[string, string, unknown, Record<string, string>, boolean]> = [
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: "synthetic", patient: "unfiltered-patient" }, { "x-github-event": "push", "x-github-delivery": "delivery-plain-1" }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: filtered.secret }, { "x-github-event": "push", "idempotency-key": "delivery-in-body" }, true],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: filtered.secret.toUpperCase() }, { "x-github-event": "push" }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: other.secret }, { "x-github-event": "push" }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: held.toUpperCase() }, { "x-github-event": "push" }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened" }, { "x-github-event": filtered.secret }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "closed" }, { "x-github-event": "push", "webhook-id": "delivery-closed" }, false],
      [plain.webhook.endpointId, plain.secret, { note: plain.secret }, { "x-webhook-id": "delivery-plain-2" }, true],
      [plain.webhook.endpointId, "whsec_wrong", { action: "opened" }, {}, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened", note: filtered.secret.slice(6) }, { "x-github-event": "push" }, false],
      [filtered.webhook.endpointId, filtered.secret, { action: "opened" }, { "x-github-event": other.secret.slice(6) }, false],
    ];
    const statuses: number[] = [];
    for (const [endpointId, secret, body, headers, inPath] of deliveries) statuses.push((await post(endpointId, secret, body, headers, inPath)).status);
    await shadow.settled();
    expect(statuses).toEqual([202, 202, 202, 202, 202, 202, 202, 202, 401, 202, 202]);
    const store = JSON.parse(readFileSync(join(dir, "webhooks.json"), "utf8")) as { webhooks: Array<{ id: string; endpointId: string; secretHash: string; sealedSecret: string }> };
    const key = readFileSync(join(dir, "webhook-key"), "utf8").trim();
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    const forbidden = [filtered.secret, plain.secret, other.secret, ...[filtered, plain, other].map((one) => one.secret.slice(6)), key, held, "whsec_", "delivery-", "unfiltered-patient",
      ...store.webhooks.flatMap((one) => [one.id, one.endpointId, one.secretHash, one.sealedSecret])];
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    const sent = bodies.join("\n").toLowerCase();
    for (const value of forbidden) expect(sent).not.toContain(value.toLowerCase());
    expect(shadow.counts().admit).toMatchObject({ compared: bodies.length, skipped: 7, failed: 0 });
  });
});
