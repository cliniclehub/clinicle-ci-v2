// Clinicle support's traces (docs/features/roles-and-access/SPEC-P34.md P3 §4 tests 22, 23 and 28): the trace service in
// support mode never reads a conversation, titles a root by its routine's name or not at all, and keeps a failure's class
// in place of its text.
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TraceTool, TraceTurn } from "../../shared/usage-trace.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { monthKey, type UsageRow } from "../usage-ledger.ts";
import { createTraceService, type TraceServiceDeps } from "./service.ts";
import { appendSpans, flushSpans, type SpanRecord } from "./spans.ts";
import { errorClass, supportTrace } from "./support-view.ts";

const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

const turn = (threadId: string, botId: string, turnId: string, start: number, end: number, extra: Partial<UsageRow> = {}): UsageRow => ({
  at: iso(end), botId, botName: botId, instanceId: "claude", driverKind: "claude", model: "claude-sonnet-5-5", input: 10, output: 5, cachedInput: 0,
  costUsd: 0.01, threadId, turnId, startedAt: iso(start), endedAt: iso(end), steps: 1, tools: 0, toolErrors: 0, usageStatus: "complete", trigger: { kind: "owner" }, ...extra,
});
const tool = (threadId: string, turnId: string, id: string, start: number, extra: Partial<SpanRecord & { kind: "tool" }> = {}): SpanRecord =>
  ({ kind: "tool", id: `${threadId}:${turnId}:${id}`, threadId, turnId, name: "web_search", startedAt: T0 + start, endedAt: T0 + start + 10, status: "ok", timedBy: "engine", ...extra });

async function clinic() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-support-traces-"));
  dirs.push(dataDir);
  mkdirSync(join(dataDir, "usage"), { recursive: true });
  const ledger = join(dataDir, "usage", `${monthKey(new Date(T0))}.jsonl`);
  for (const row of [
    turn("nurse-private", "helper", "p1", 0, 5_000, { tools: 2, toolErrors: 1, outcome: { status: "error", reason: "CANARY-timeout after 30s" }, trigger: { kind: "user", label: "nurse@clinic.example" } }),
    turn("routine-thread", "helper", "r1", 10_000, 12_000, { trigger: { kind: "routine", routineId: "rt_1", label: "Morning summary" } }),
  ]) appendFileSync(ledger, `${JSON.stringify(row)}\n`);
  appendSpans(dataDir, [
    tool("nurse-private", "p1", "a", 1_000, { detail: "CANARY-the patient's name", status: "error", error: "CANARY-timeout after 30s" }),
    tool("nurse-private", "p1", "b", 2_000, { detail: "CANARY-another query" }),
  ], true);
  await flushSpans(dataDir);
  const messages = vi.fn<TraceServiceDeps["messages"]>(() => [{ id: "m1", role: "user", kind: "text", text: "CANARY-what the nurse asked", at: T0 - 100 }]);
  const service = createTraceService({ dataDir, recorder: { liveTurns: () => [] }, liveBot: () => null, messages, now: () => T0 + 60_000 });
  return { service, messages, range: { from: new Date(Date.UTC(2026, 9, 22)), to: new Date(T0 + 60_000) } };
}

const toolsOf = (node: TraceTurn): TraceTool[] => node.children.flatMap((child) => child.kind === "tool" ? [child] : child.kind === "group" ? child.children.filter((inner): inner is TraceTool => inner.kind === "tool") : []);

describe("the trace service in support mode", () => {
  it("never reads a conversation, titles only a routine's root, and lists another person's private conversation (tests 22, 23)", async () => {
    const { service, messages, range } = await clinic();
    // The support caller sees every thread: the route passes visible = () => true (routes/usage.ts).
    const list = await service.list(range, { offset: 0, limit: 50 }, () => true, "support");
    expect(list.roots.map((root) => [root.id, root.title])).toEqual([["routine-thread~r1", "Morning summary"], ["nurse-private~p1", ""]]);
    const detail = await service.detail("nurse-private~p1", T0, () => true, "support");
    expect(messages).not.toHaveBeenCalled();
    expect(detail!.root.title).toBe("");
    const [root] = detail!.turns;
    expect(root).toMatchObject({ status: "error", reasonClass: "timeout" });
    expect(root).not.toHaveProperty("reason");
    expect(toolsOf(root!).map(({ status, errorClass: kind, detailChars }) => [status, kind, detailChars])).toEqual([
      ["error", "timeout", "CANARY-the patient's name".length], ["ok", undefined, "CANARY-another query".length],
    ]);
    for (const one of toolsOf(root!)) expect(Object.keys(one)).not.toEqual(expect.arrayContaining(["detail"]));
    expect(JSON.stringify([list, detail])).not.toMatch(/CANARY-|nurse@clinic/);
  });

  it("leaves the viewer's mode as it was: the asked message's title, the detail, error and reason", async () => {
    const { service, messages, range } = await clinic();
    const list = await service.list(range, { offset: 0, limit: 50 }, () => true);
    expect(list.roots.find((root) => root.id === "nurse-private~p1")!.title).toBe("CANARY-what the nurse asked");
    const detail = await service.detail("nurse-private~p1", T0, () => true);
    expect(messages).toHaveBeenCalled();
    expect(detail!.turns[0]).toMatchObject({ reason: "CANARY-timeout after 30s" });
    expect(detail!.turns[0]).not.toHaveProperty("reasonClass");
    expect(toolsOf(detail!.turns[0]!)[0]).toMatchObject({ detail: "CANARY-the patient's name", error: "CANARY-timeout after 30s" });
  });
});

describe("support's error classes (test 28)", () => {
  it("names a fixed class from the text, and the fallback when none fits", () => {
    for (const [text, kind] of [
      ["CANARY-timeout after 30s", "timeout"], ["Request timed out", "timeout"], ["429 Too Many Requests", "rate_limited"],
      ["You've hit your usage limit", "rate_limited"], ["prompt is too long: 210000 tokens", "context_too_long"],
      ["401 Unauthorized", "auth_failed"], ["Invalid API key", "auth_failed"], ["ECONNREFUSED 127.0.0.1:8080", "engine_unavailable"],
      ["The engine is overloaded", "engine_unavailable"], ["Blocked by the data protection policy", "policy_refused"],
      ["The person cancelled the turn", "cancelled"], ["exit code 2", "tool_failed"],
    ] as const) expect([text, errorClass(text, "tool_failed")]).toEqual([text, kind]);
    expect(errorClass("something odd", "other")).toBe("other");
  });

  it("builds new objects and leaves the tree it read as it was", () => {
    const tool: TraceTool = { kind: "tool", id: "t", name: "bash", icon: "terminal", detail: "CANARY-rm -rf", startedAt: 1, endedAt: 2, status: "error", error: "CANARY-exit 1", timedBy: "engine" };
    const live: TraceTurn = { kind: "turn", id: "x:y", threadId: "x", botId: "b", botName: "B", model: "m", driverKind: "d", startedAt: 0, timed: true, status: "error",
      reason: "CANARY-boom", costUsd: null, tokens: { input: 0, cachedInput: 0, output: 0 }, usageStatus: "unavailable",
      children: [tool, { kind: "group", id: "g", icon: "terminal", name: "bash", count: 1, errors: 0, startedAt: 3, children: [{ ...tool, status: "ok", error: undefined }] }] };
    const before = JSON.stringify(live);
    const seen = supportTrace(live);
    expect(JSON.stringify(live)).toBe(before);
    expect(JSON.stringify(seen)).not.toContain("CANARY-");
    expect(seen).toMatchObject({ reasonClass: "other", children: [{ errorClass: "tool_failed", detailChars: 13 }, { children: [{ detailChars: 13 }] }] });
  });
});
