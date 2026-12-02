import { afterEach, describe, expect, it } from "vitest";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore } from "./store.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { custom, FakeRunner, type ChildSpec, type TurnContext } from "./testing/fake-runner.ts";
import type { Assignment, EnqueueResult, Limits, Origin } from "./types.ts";

const BOTS = { a: { name: "Ada", chief: true }, b: { name: "Bea" }, c: { name: "Cy" }, d: { name: "Dee" }, e: { name: "Eli" } };
const T = "thread-a";
const open: Array<{ rt: Runtime; store: ReturnType<typeof openRuntimeStore> }> = [];
afterEach(() => { for (const w of open.splice(0)) { w.rt.close(); w.store.close(); } });
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

function mk(limits: Partial<Limits> = { requests: 64, executions: 96 }) {
  const store = openRuntimeStore(":memory:");
  const runner = new FakeRunner(BOTS);
  const rt = new Runtime(store, runner, { clock: new FakeClock(), limits });
  runner.attach(rt); runner.lookup = (id) => store.get(id); rt.open();
  open.push({ rt, store });
  return { store, runner, rt };
}
type W = ReturnType<typeof mk>;
const rounds = (w: W, root: Assignment): Record<string, number> =>
  Object.fromEntries(Object.entries(w.store.get(root.id)!.handoffs?.rounds ?? {}).map(([k, v]) => [k, v.length]));
const origin = (): Origin => ({ kind: "person", source: "chat", ref: T, quote: "go" });
const begin = (w: W): Assignment => w.rt.begin({ origin: origin(), requester: { kind: "person", threadId: T, chief: true },
  assignee: { botId: "a", destination: { kind: "standing_thread", threadId: T } }, brief: "go", level: "auto" });
let seq = 0;
const spec = (bot: string, brief: string, over: Partial<ChildSpec> = {}): ChildSpec => { seq++;
  return { assignee: { botId: bot, destination: { kind: "work_thread", threadId: `w-${bot}-${seq}` } }, brief, ...over }; };
const req = (w: W, p: Assignment, s: ChildSpec) => w.rt.enqueue(w.runner.childRequest(p, s));
async function drain(w: W, rounds = 400) { for (let i = 0; i < rounds; i++) { await flush(); w.rt.tick(); await flush(); } }
const refusal = (r: EnqueueResult): string => { if (r.ok) throw new Error("expected a refusal"); expect(r.outcome).toBe("refused"); return r.reason; };
const accepted = (r: EnqueueResult): Assignment => { if (!r.ok) throw new Error(r.reason); return r.assignment; };

/** The root `a` asks `target` once, then asks again each time it is woken, until refused. */
async function pingPong(extra: (n: number) => Partial<ChildSpec>, brief: (n: number) => string) {
  const w = mk();
  const root = begin(w);
  const results: EnqueueResult[] = [req(w, root, spec("b", brief(1), extra(1)))];
  let round = 1;
  w.runner.script("a", ...Array.from({ length: 60 }, () => custom((ctx) => {
    round++;
    const r = ctx.handOut(spec("b", brief(round), extra(round)));
    results.push(r);
    return { kind: "completed", text: r.ok ? "asked again" : "gave up" };
  })));
  w.rt.end(root.id, { ok: true, text: "asked" });
  await drain(w);
  return { w, root, results };
}

describe("R1 hand-offs per request never renew", () => {
  it("consult ping-pong stops at 3 rounds to the same teammate, and settlements do not reset it", async () => {
    const { w, root, results } = await pingPong(() => ({ mode: "consult" }), (n) => `question ${n}`);
    const refusals = results.filter((r) => !r.ok);
    expect(results.filter((r) => r.ok)).toHaveLength(3); // the first asked outside a turn counts too
    expect(refusals).toHaveLength(1);
    expect(refusal(refusals[0]!)).toContain("You have already handed Bea requests 3 times for this one request");
    expect(rounds(w, root)).toEqual({ "a->b": 3 });
    expect(w.runner.callsOf("run").filter((c) => c.a?.assignee.botId === "b")).toHaveLength(3);
  });

  it("rework ping-pong in the same words stops at the first repeat: the answered request stands", async () => {
    const { w, results } = await pingPong(() => ({ rework: true, assignee: { botId: "b", destination: { kind: "work_thread", threadId: "w-b-fixed" } } }), () => "same words");
    const refusals = results.filter((r) => !r.ok);
    expect(refusals).toHaveLength(1);
    expect(refusal(refusals[0]!)).toContain("already answered this exact request");
    expect(w.runner.callsOf("run").filter((c) => c.a?.assignee.botId === "b")).toHaveLength(1);
  });

  it("rework ping-pong in changing words stops at the pair limit", async () => {
    const { w, results } = await pingPong(() => ({ rework: true, assignee: { botId: "b", destination: { kind: "work_thread", threadId: "w-b-fixed" } } }), (n) => `same work, correction ${n}`);
    const refusals = results.filter((r) => !r.ok);
    expect(refusals).toHaveLength(1);
    expect(refusal(refusals[0]!)).toContain("3 times");
    expect(w.runner.callsOf("run").filter((c) => c.a?.assignee.botId === "b")).toHaveLength(3);
  });

  it("a settlement renews the budgets but not the hand-off count: asks in separate turns each count", async () => {
    const { w, root } = await pingPong(() => ({ mode: "consult" }), (n) => `ask ${n}`);
    expect(rounds(w, root)).toEqual({ "a->b": 3 });
    expect(w.store.get(root.id)!.budgets!.requests).toBeLessThan(3);
  });

  it("two nodes of one bot that interleave their turns count their own rounds: 2, not 4", async () => {
    const w = mk();
    const root = begin(w);
    const ctxs: TurnContext[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    w.runner.script("b", ...[1, 2].map(() => custom(async (ctx) => { ctxs.push(ctx); await gate; return { kind: "completed", text: "." }; })));
    accepted(req(w, root, spec("b", "job X")));
    accepted(req(w, root, spec("b", "job Y")));
    w.rt.end(root.id, { ok: true, text: "" });
    for (let i = 0; i < 40 && ctxs.length < 2; i++) { await flush(); w.rt.tick(); await flush(); }
    expect(ctxs).toHaveLength(2);
    const [x, y] = ctxs as [TurnContext, TurnContext];
    for (const [ctx, brief] of [[x, "x1"], [y, "y1"], [x, "x2"], [y, "y2"], [x, "x3"]] as const) accepted(ctx.handOut(spec("d", brief, { mode: "consult" })));
    expect(rounds(w, root)["b->d"]).toBe(2);
    release();
  });

  it("a duplicate does not count", () => {
    const w = mk();
    const root = begin(w);
    const first = req(w, root, spec("b", "same", { mode: "consult", assignee: { botId: "b", destination: { kind: "work_thread", threadId: "w-fixed" } } }));
    const again = req(w, root, spec("b", "same", { mode: "consult", assignee: { botId: "b", destination: { kind: "work_thread", threadId: "w-fixed" } } }));
    expect(first.ok && again.ok && again.duplicate).toBe(true);
    expect(rounds(w, root)).toEqual({ "a->b": 1 });
  });

  it("one fan-out call counts one round per target", () => {
    const w = mk();
    const root = begin(w);
    for (const bot of ["b", "c", "d"]) accepted(req(w, root, spec(bot, "everyone", { fanOut: "f1" })));
    expect(rounds(w, root)).toEqual({ "a->b": 1, "a->c": 1, "a->d": 1 });
  });

  it("five work hand-offs to one bot in one turn are allowed and count as one round", () => {
    const w = mk();
    const root = begin(w);
    for (let i = 0; i < 5; i++) accepted(req(w, root, spec("b", `job ${i}`)));
    expect(rounds(w, root)).toEqual({ "a->b": 1 });
  });

  it("a 4th wake round is refused", async () => {
    const { w, results } = await pingPong(() => ({ mode: "consult" }), (n) => `ask ${n}`);
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
    expect(w.runner.callsOf("run").filter((c) => c.a?.assignee.botId === "a")).toHaveLength(3); // three wakes: asks 2 and 3 sent, the fourth round refused
  });
});

/** Two branches under the root: B holds a job from the root; C runs (held) and can hand work out. */
async function branches() {
  const w = mk();
  const root = begin(w);
  const ctxs = new Map<string, TurnContext>();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  w.runner.script("c", custom(async (ctx) => { ctxs.set("c", ctx); await gate; return { kind: "completed", text: "." }; }));
  w.runner.script("b", custom(async () => { await gate; return { kind: "completed", text: "." }; }));
  accepted(req(w, root, spec("c", "branch C")));
  const job = accepted(req(w, root, spec("b", "job for B")));
  w.rt.end(root.id, { ok: true, text: "" });
  for (let i = 0; i < 40 && !ctxs.has("c"); i++) { await flush(); w.rt.tick(); await flush(); }
  return { w, root, c: ctxs.get("c")!, job, release };
}

describe("R2 one job per bot per request", () => {
  it("a cascade where two branches give the same bot work: the second is refused with the reason", async () => {
    const { w, c, release } = await branches();
    const reason = refusal(c.handOut(spec("b", "more for B")));
    expect(reason).toContain("Bea is already working on part of this request for");
    expect(reason).not.toContain("consult");
    release();
    void w;
  });

  it("a consult from another branch to a busy bot is refused", async () => {
    const { c, release } = await branches();
    expect(refusal(c.handOut(spec("b", "a question", { mode: "consult" })))).toContain("Bea is already working on part of this request for");
    release();
  });

  it("a notify from another branch to a busy bot is refused", async () => {
    const { c, release } = await branches();
    expect(refusal(c.handOut(spec("b", "fyi", { mode: "notify", reply: "none" })))).toContain("is already working on part of this request");
    release();
  });

  it("a consult to a bot whose job is completed is allowed; more work is not", async () => {
    const w = mk();
    const root = begin(w);
    accepted(req(w, root, spec("b", "job for B")));
    const ctxs: TurnContext[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    w.runner.script("c", custom(async (ctx) => { ctxs.push(ctx); await gate; return { kind: "completed", text: "." }; }));
    accepted(req(w, root, spec("c", "branch C")));
    w.rt.end(root.id, { ok: true, text: "" });
    for (let i = 0; i < 60 && ctxs.length < 1; i++) { await flush(); w.rt.tick(); await flush(); }
    await drain(w, 20);
    expect([...w.store.all()].find((n) => n.assignee.botId === "b")!.status).toBe("completed");
    accepted(ctxs[0]!.handOut(spec("b", "what did you find?", { mode: "consult" })));
    expect(refusal(ctxs[0]!.handOut(spec("b", "now do more")))).toContain("is already working on part of this request");
    release();
  });

  it("a consult from the same parent to a busy bot is allowed", () => {
    const w = mk();
    const root = begin(w);
    accepted(req(w, root, spec("b", "job")));
    accepted(req(w, root, spec("b", "a question", { mode: "consult" })));
  });

  it("several jobs from the same parent are allowed", () => {
    const w = mk();
    const root = begin(w);
    accepted(req(w, root, spec("b", "job one")));
    accepted(req(w, root, spec("b", "job two")));
  });

  it("exemption: a job that was cancelled does not count", async () => {
    const { w, c, job, release } = await branches();
    refusal(c.handOut(spec("b", "before the cancel")));
    w.rt.cancel(job.id);
    expect(w.store.get(job.id)!.status).toBe("cancelled");
    accepted(c.handOut(spec("b", "after the cancel")));
    release();
  });

  it("exemption: a job refused after it was queued does not count", async () => {
    const { w, c, job, release } = await branches();
    refusal(c.handOut(spec("b", "before the refusal")));
    w.runner.validateReasons.set(job.id, "access closed");
    w.rt.tick();
    expect(w.store.get(job.id)).toMatchObject({ status: "failed", outcome: "refused" });
    accepted(c.handOut(spec("b", "after the refusal")));
    release();
  });

  it("exemption: a bot opening its own thread (ownThread, and its own chain) is not blocked", async () => {
    const { c, release } = await branches();
    accepted(c.handOut({ ...spec("c", "own thread"), ownThread: true }));
    release();
  });
});

/** Starts `bot` on a job from the root and holds its turn, handing its context back. */
async function held(w: W, root: Assignment, bot: string, over: Partial<ChildSpec> = {}) {
  let got: TurnContext | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  w.runner.script(bot, custom(async (ctx) => { got = ctx; await gate; return { kind: "completed", text: "." }; }));
  const node = accepted(req(w, root, spec(bot, "the job", over)));
  w.rt.end(root.id, { ok: true, text: "" });
  for (let i = 0; i < 40 && !got; i++) { await flush(); w.rt.tick(); await flush(); }
  return { ctx: got!, node, release };
}

describe("D1 a consult node hands nothing on", () => {
  it("refuses work, consult and notify from a consult job", async () => {
    const w = mk();
    const { ctx, release } = await held(w, begin(w), "b", { mode: "consult" });
    for (const mode of ["work", "consult", "notify"] as const) {
      expect(refusal(ctx.handOut(spec("c", `try ${mode}`, { mode, ...(mode === "notify" ? { reply: "none" as const } : {}) })))).toContain("You were asked a question by");
    }
    release();
  });

  it("a consult cannot send a notice anywhere, except back to the conversation that sent it the work (answersSender)", async () => {
    const notice = { assignee: { botId: "a", destination: { kind: "standing_thread" as const, threadId: T } }, brief: "done", mode: "notify" as const, reply: "none" as const };
    const w = mk();
    const asked = await held(w, begin(w), "b", { mode: "consult" });
    refusal(asked.ctx.handOut(notice)); // a consult that expects an answer: refused (the ancestor rule sees it first)
    refusal(asked.ctx.handOut(spec("c", "pass it on", { mode: "notify", reply: "none" })));
    asked.release();
    const w2 = mk();
    const oneWay = await held(w2, begin(w2), "b", { mode: "consult", reply: "none" });
    refusal(oneWay.ctx.handOut(spec("c", "pass it on", { mode: "notify", reply: "none" })));
    accepted(oneWay.ctx.handOut(notice));
    oneWay.release();
  });

  it("a delegated job cannot open its own thread either", async () => {
    const w = mk();
    const { ctx, release } = await held(w, begin(w), "b", { mode: "consult" });
    refusal(ctx.handOut({ ...spec("b", "own thread"), ownThread: true }));
    release();
  });
});

describe("D2 a delegated job involves at most 2 teammates", () => {
  it("refuses the third teammate, allows more to one already involved", async () => {
    const w = mk();
    const { ctx, release } = await held(w, begin(w), "b");
    accepted(ctx.handOut(spec("c", "one")));
    accepted(ctx.handOut(spec("d", "two", { mode: "consult" })));
    accepted(ctx.handOut(spec("c", "one again")));
    expect(refusal(ctx.handOut(spec("e", "three", { mode: "notify", reply: "none" })))).toContain("you have already involved 2 teammates in it");
    release();
  });

  it("a notify node may involve 2 others, and the 3rd is refused with the notify text", async () => {
    const w = mk();
    const { ctx, release } = await held(w, begin(w), "b", { mode: "notify", reply: "none" });
    accepted(ctx.handOut(spec("c", "one", { mode: "notify", reply: "none" })));
    accepted(ctx.handOut(spec("d", "two", { mode: "notify", reply: "none" })));
    const reason = refusal(ctx.handOut(spec("e", "three", { mode: "notify", reply: "none" })));
    expect(reason).toContain("as a one-way request");
    expect(reason).not.toContain("goes back automatically");
    release();
  });

  it("keeps the count when the job is resumed", async () => {
    const w = mk();
    const root = begin(w);
    const results: EnqueueResult[] = [];
    w.runner.script("b",
      custom((ctx) => { results.push(ctx.handOut(spec("c", "one")), ctx.handOut(spec("d", "two"))); return { kind: "completed", text: "waiting" }; }),
      custom((ctx) => { results.push(ctx.handOut(spec("e", "three"))); return { kind: "completed", text: "done" }; }));
    accepted(req(w, root, spec("b", "the job")));
    w.rt.end(root.id, { ok: true, text: "" });
    await drain(w, 80);
    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
  });

  it("the job's own bot and its own-thread jobs are not counted", async () => {
    const w = mk();
    const { ctx, release } = await held(w, begin(w), "b");
    accepted(ctx.handOut({ ...spec("b", "own thread"), ownThread: true }));
    accepted(ctx.handOut(spec("c", "one")));
    accepted(ctx.handOut(spec("d", "two")));
    expect(refusal(ctx.handOut(spec("e", "three")))).toContain("involved 2 teammates");
    release();
  });

  it("does not limit a root", () => {
    const w = mk();
    const root = begin(w);
    for (const bot of ["b", "c", "d", "e"]) accepted(req(w, root, spec(bot, "job")));
  });
});
