// The internal MCP route (routes/agent-platform-internal.ts) while the Python app writes agent-platform.db: this
// server's own checks are made first and its runtime is never asked; the app is told who the call is for; a workflow
// the call starts is recorded here under an id this server names, so a tick may run its steps. While this server writes
// the store, the app is never asked.
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { unscoped } from "../agent-platform/platform.testkit.ts";
import { workflowCallAgents, type TurnIdentity } from "../agent-platform/runtime-tools.ts";
import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "../python-app/forward.ts";
import type { PlatformMcpClient, PlatformToolAnswer, PlatformToolCall } from "../python-app/platform-mcp.ts";
import { PLATFORM_INTERNAL_MCP_PATH, type PlatformDataRule } from "../routes/agent-platform-internal.ts";
import { PASS } from "../routes/table.ts";
import { createAgentPlatformHost, type AgentPlatformHost } from "./agent-platform-host.ts";
import { platformWorld, recordingWrites, type PlatformWorld } from "./agent-platform-world.testkit.ts";

let world: PlatformWorld | null = null;
const hosts: AgentPlatformHost[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) host.platform.close(); await world?.close(); world = null; });

const TURN: TurnIdentity = { botId: "orchestrator", threadId: "t-1", generation: "g-1" };
const ALICE_KEY = "alice@clinic.test";
const STEP = { id: "q", agent_id: "sql-bot", kind: "sql_query", input: { sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily" } };
const START = { name: "start_workflow", arguments: { goal: "Synthetic", steps: [STEP] } };
const STARTED: PlatformToolAnswer = { result: { content: [{ type: "text", text: "{}" }] } };

interface Options { answer?: (call: PlatformToolCall) => PlatformToolAnswer | Promise<PlatformToolAnswer>; rule?: PlatformDataRule; writer?: "here" | "app"; mcp?: false }

/** The app: starts the run under the id the server names (here, as the store's writer would) and leases its step. */
function startUnder(call: PlatformToolCall) {
  const { db, engine } = world!.here.platform;
  const started = engine.start(call.principal, call.turn.botId, (call.params as typeof START).arguments);
  db.transaction(() => {
    db.run("PRAGMA defer_foreign_keys = ON");
    unscoped(db).run("UPDATE workflow_runs SET id = ? WHERE id = ?", call.run!, started.id);
    for (const table of ["workflow_steps", "workflow_checkpoints"]) unscoped(db).run(`UPDATE ${table} SET run_id = ? WHERE run_id = ?`, call.run!, started.id);
  });
  unscoped(db).run("UPDATE workflow_steps SET status = 'running', attempts = 1, lease_until = ? WHERE run_id = ?", Date.now() + 60_000, call.run!);
}

async function subject(options: Options = {}) {
  world ??= await platformWorld();
  const calls: PlatformToolCall[] = [];
  const mcp: PlatformMcpClient = { call: async (call) => { calls.push(call); return await (options.answer?.(call) ?? STARTED); } };
  const recorded = recordingWrites();
  const writer = options.writer ?? "app";
  const person = world.app.principalOf({ kind: "session", via: "cookie", scopes: ["client"], session: { id: "s", email: ALICE_KEY, membershipAuthority: "local" } } as never);
  const host = createAgentPlatformHost({
    ...world.hostDeps, writer, writes: recorded.writes, ticks: recorded.ticks, warn: () => {}, ...(options.mcp === false ? {} : { mcp }),
    provenPerson: () => person.id, signIn: () => ({ admins: ["admin@clinic.test"], members: [ALICE_KEY] }),
    ...(options.rule ? { dataRules: { platformTools: () => options.rule! } } : {}),
  });
  hosts.push(host);
  const runtime = vi.spyOn(host.platform.runtime, "handle");
  const post = async (body: unknown, extra: { method?: string; requireActive?: () => void; turn?: TurnIdentity; path?: string } = {}) => {
    let answered: { status: number; body: any } | undefined;
    const outcome = await host.internalRoute({
      method: extra.method ?? "POST", path: extra.path ?? PLATFORM_INTERNAL_MCP_PATH, res: {} as ServerResponse, turn: extra.turn ?? TURN,
      requireActive: extra.requireActive ?? (() => {}), readBody: async () => body,
      json: ((_res: ServerResponse, status: number, value: unknown) => { answered = { status, body: value }; }) as never,
    });
    return outcome === PASS ? PASS : answered!;
  };
  return { host, calls, post, runtime, person, recorded };
}

describe("the internal MCP route while the app writes the store", () => {
  it("runs the call in the app for the principal this server proved, never in this server's runtime", async () => {
    const { post, calls, runtime, person, host } = await subject({ answer: () => ({ result: { tools: [] } }) });
    expect(await post({ method: "tools/list", params: {} })).toEqual({ status: 200, body: { result: { tools: [] } } });
    expect(person).toMatchObject({ kind: "person", email: ALICE_KEY, admin: false });
    expect(calls).toEqual([{ turn: TURN, principal: host.turnPrincipal(TURN), method: "tools/list", params: {} }]);
    expect(calls[0]!.principal).toEqual(person);
    expect(runtime).not.toHaveBeenCalled();
  });

  it("makes this server's own checks first, and asks the app nothing when one refuses", async () => {
    const { post, calls, runtime } = await subject();
    expect(await post({}, { path: "/api/internal/data/mcp" })).toBe(PASS);
    expect(await post({ method: "tools/list" }, { method: "GET" })).toMatchObject({ status: 405 });
    expect(await post({ method: "resources/list" })).toMatchObject({ status: 400 });
    expect(await post(null)).toMatchObject({ status: 400 });
    await expect(post({ method: "tools/call", params: START }, { requireActive: () => { throw Object.assign(new Error("ended"), { status: 401 }); } })).rejects.toThrow("ended");
    expect(calls).toEqual([]);
    expect(runtime).not.toHaveBeenCalled();
    expect(world!.app.ledger!.run("anything")).toBeNull();
  });

  it("keeps the department rule here: a refusal never reaches the app, and only a success is told", async () => {
    let refuse: string | null = "This bot's clinic data stays in the Finance department.";
    let answer: PlatformToolAnswer = STARTED;
    const marks: string[] = [];
    const rule: PlatformDataRule = { tools: new Set(["sql_query"]), refusal: () => refuse, succeeded: (turn, tool) => { marks.push(`${turn.threadId} ${tool}`); } };
    const { post, calls } = await subject({ rule, answer: () => answer });
    const query = { method: "tools/call", params: { name: "sql_query", arguments: { sql: "SELECT 1" } } };
    expect(await post(query)).toEqual({ status: 200, body: { result: { content: [{ type: "text", text: refuse }], isError: true } } });
    expect(calls).toHaveLength(0);
    refuse = null;
    expect(await post(query)).toMatchObject({ status: 200 });
    answer = { result: { content: [], isError: true } };
    await post(query);
    answer = { failed: 504, error: PYTHON_APP_TIMEOUT };
    expect(await post(query)).toEqual({ status: 504, body: { error: PYTHON_APP_TIMEOUT } });
    expect(calls).toHaveLength(3);
    expect(marks).toEqual(["t-1 sql_query"]);
  });

  it("answers the app's failure as its own, and never falls back to this server's runtime", async () => {
    for (const failed of [{ failed: 413, error: "body too large", unstarted: true }, { failed: 502, error: PYTHON_APP_BAD_REPLY }, { failed: 503, error: PYTHON_APP_UNAVAILABLE, unstarted: true }] as const) {
      const { post, runtime } = await subject({ answer: () => failed });
      expect(await post({ method: "tools/call", params: { name: "memory_save", arguments: {} } })).toEqual({ status: failed.failed, body: { error: failed.error } });
      expect(runtime).not.toHaveBeenCalled();
    }
    const without = await subject({ mcp: false });
    expect(await without.post({ method: "tools/list" })).toEqual({ status: 503, body: { error: PYTHON_APP_UNAVAILABLE } });
    expect(await without.post({ method: "tools/call", params: START })).toEqual({ status: 503, body: { error: PYTHON_APP_UNAVAILABLE } });
    expect(without.runtime).not.toHaveBeenCalled();
  });

  it("records a workflow before the app starts it, under an id of its own, so a tick runs its SQL step", async () => {
    world = await platformWorld();
    const { driver } = world;
    let seenBefore: unknown;
    const { host, post, calls } = await subject({
      answer: (call) => {
        seenBefore = host.ledger!.run(call.run!);
        startUnder(call);
        return STARTED;
      },
    });
    expect(await post({ method: "tools/call", params: START })).toMatchObject({ status: 200 });
    const run = calls[0]!.run!;
    expect(run).toMatch(/^run_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    expect(seenBefore).toMatchObject({ principal: calls[0]!.principal, orchestrator: "orchestrator" });
    expect(Object.keys(host.ledger!.run(run)!.pinned)).toEqual(["orchestrator", "sql-bot"]);
    expect(await host.hostSources.sqlRun({ kind: "tick", tick: "work" }, { run, step: "q" })).toMatchObject({ outcome: "allowed" });
    expect(driver.calls).toHaveLength(1);
  });

  it("names a new id for each call", async () => {
    const { post, calls } = await subject();
    await post({ method: "tools/call", params: START });
    await post({ method: "tools/call", params: START });
    expect(calls[1]!.run).toMatch(/^run_/u);
    expect(calls[1]!.run).not.toBe(calls[0]!.run);
  });

  it("reads the steps as the tool does, whether the arguments or the steps are JSON text", async () => {
    const { post, calls, host } = await subject();
    for (const params of [
      { name: "start_workflow", arguments: JSON.stringify(START.arguments) },
      { name: "start_workflow", arguments: { goal: "Synthetic", steps: JSON.stringify([STEP]) } },
      { name: "start_workflow", arguments: { goal: "Synthetic", steps: [JSON.stringify(STEP)] } },
    ]) {
      await post({ method: "tools/call", params });
      expect(host.ledger!.run(calls.at(-1)!.run!), JSON.stringify(params)).toMatchObject({ orchestrator: "orchestrator" });
      expect(workflowCallAgents(params)).toEqual(["sql-bot"]);
    }
  });

  it("forwards and records nothing the engine would not start, and records nothing for another call", async () => {
    const { post, calls, recorded } = await subject();
    const refused = (text: RegExp) => ({ status: 200, body: { result: { content: [{ type: "text", text: expect.stringMatching(text) }], isError: true } } });
    for (const params of [
      { name: "start_workflow", arguments: { goal: "", steps: [STEP] } },
      { name: "start_workflow", arguments: { goal: "g", steps: "not json" } },
      { name: "start_workflow" },
    ]) expect(await post({ method: "tools/call", params }), JSON.stringify(params)).toEqual(refused(/^Send \{goal, steps:/u));
    expect(await post({ method: "tools/call", params: { name: "start_workflow", arguments: { goal: "g", steps: [{ ...STEP, agent_id: "orchestrator" }] } } }))
      .toEqual(refused(/^This person may not use orchestrator through this orchestrator\.$/u));
    // An orchestrator that may not delegate.
    expect(await post({ method: "tools/call", params: START }, { turn: { ...TURN, botId: "task-bot" } })).toEqual(refused(/^This orchestrator may not delegate for this person\.$/u));
    expect(calls).toEqual([]);
    expect(recorded.calls.filter(({ op }) => op === "audit").map(({ fields }) => fields)).toEqual(Array.from({ length: 5 }, () =>
      expect.objectContaining({ action: "workflow.start", targetKind: "bot", outcome: "denied" })));
    for (const body of [
      { method: "tools/call", params: { name: "workflow_status", arguments: START.arguments } },
      { method: "tools/list", params: START },
    ]) await post(body);
    expect(calls).toHaveLength(2);
    expect(calls.filter((call) => "run" in call)).toEqual([]);
  });

  it("forgets a run the app did not start, and keeps the pins when the app may have", async () => {
    const cases: Array<[PlatformToolAnswer, boolean]> = [
      [STARTED, true],
      [{ result: { content: [{ type: "text", text: "refused" }], isError: true } }, false],
      [{ failed: 413, error: "body too large", unstarted: true }, false],
      [{ failed: 503, error: PYTHON_APP_UNAVAILABLE, unstarted: true }, false],
      [{ failed: 502, error: PYTHON_APP_BAD_REPLY, unstarted: true }, false],
      [{ failed: 502, error: PYTHON_APP_BAD_REPLY }, true],
      [{ failed: 504, error: PYTHON_APP_TIMEOUT }, true],
    ];
    for (const [answer, kept] of cases) {
      const { post, calls, host } = await subject({ answer: () => answer });
      await post({ method: "tools/call", params: START });
      const pins = (of: AgentPlatformHost) => { const run = of.ledger!.run(calls[0]!.run!); return run && Object.keys(run.pinned); };
      expect(pins(host), JSON.stringify(answer)).toEqual(kept ? ["orchestrator", "sql-bot"] : null);
      // As written to disk: a host started again reads the same.
      const again = await subject();
      expect(pins(again.host), JSON.stringify(answer)).toEqual(kept ? ["orchestrator", "sql-bot"] : null);
    }
  });

  it("runs no step of a run the app answered it did not start, though its store holds one under that id", async () => {
    world = await platformWorld();
    const { here, driver } = world;
    // An app that starts and leases the run, then says it did not.
    const { host, post, calls } = await subject({
      answer: (call) => {
        startUnder(call);
        return { result: { content: [{ type: "text", text: "refused" }], isError: true } };
      },
    });
    await post({ method: "tools/call", params: START });
    expect(here.platform.engine.view(calls[0]!.run!)?.status).toBe("running");
    expect(await host.hostSources.sqlRun({ kind: "tick", tick: "work" }, { run: calls[0]!.run!, step: "q" })).toHaveProperty("refused");
    expect(driver.calls).toHaveLength(0);
  });
});

describe("the internal MCP route while this server writes the store", () => {
  it("runs the call in this server's runtime and never asks the app", async () => {
    const { post, calls, runtime, host } = await subject({ writer: "here", answer: () => { throw new Error("the app must not be asked"); } });
    const listed = await post({ method: "tools/list", params: {} });
    expect(listed).toMatchObject({ status: 200 });
    expect((listed as { body: { result: { tools: Array<{ name: string }> } } }).body.result.tools.map(({ name }) => name)).toContain("start_workflow");
    const started = await post({ method: "tools/call", params: START });
    expect((started as { body: { result: { isError?: boolean; content: Array<{ text: string }> } } }).body.result.content[0]!.text).toContain("run_id");
    expect(calls).toEqual([]);
    expect(runtime).toHaveBeenCalledTimes(2);
    expect(host.ledger).toBeNull();
  });
});
