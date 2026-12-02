import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { KNOWLEDGE_ROUTE } from "../routes/bot-knowledge.ts";
import { TRACE } from "../routes/usage.ts";
import { activeGroups, knowledgeReadTarget, PYTHON_ROUTE_GROUPS } from "./groups.ts";
import { principalAuth, signPrincipal } from "./principal.ts";

const session = {
  id: "s_1", tokenHash: "f".repeat(64), label: "Phone", scopes: ["client" as const], createdAt: 1, lastSeenAt: 2, expiresAt: 3,
  email: "staff@example.test", teamRole: "member" as const, cookieOnly: true as const,
};

describe("principal claims", () => {
  it("describes a loopback caller", () => {
    expect(principalAuth({ kind: "loopback", scopes: ["admin", "client"] })).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(principalAuth({ kind: "loopback", scopes: ["client"], trust: "service", companionDevice: "d1" }))
      .toEqual({ kind: "loopback", scopes: ["client"], trust: "service", companionDevice: "d1" });
  });

  it("describes a session without its token hash or any other secret", () => {
    const auth: RequestAuth = { kind: "session", session, via: "cookie", scopes: ["client"] };
    const claims = principalAuth(auth);
    expect(claims).toEqual({
      kind: "session", via: "cookie", scopes: ["client"],
      session: { id: "s_1", email: "staff@example.test", teamRole: "member", cookieOnly: true },
    });
    expect(JSON.stringify(claims)).not.toContain("f".repeat(64));
  });

  it("signs v1.<payload>.<hmac> over the payload", () => {
    const key = Buffer.alloc(32, 1);
    const claims = { rid: "r", iat: 1, method: "GET", path: "/api/python/health", auth: principalAuth({ kind: "loopback", scopes: ["admin"] }) };
    const header = signPrincipal(key, claims);
    const [version, payload, mac] = header.split(".");
    expect(version).toBe("v1");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"))).toEqual(claims);
    expect(mac).toBe(createHmac("sha256", key).update(`v1.${payload}`).digest("base64url"));
    expect(() => signPrincipal(Buffer.alloc(16), claims)).toThrow(/32 bytes/);
  });
});

describe("route groups", () => {
  it("forwards only always-on groups and the ones named", () => {
    const groups = [...PYTHON_ROUTE_GROUPS, { name: "reports", matches: () => true, body: "none" as const, fallback: true, timeoutMs: 1 }];
    expect(activeGroups([], groups).groups.map((group) => group.name)).toEqual(["python-health"]);
    expect(activeGroups(["reports", "nope"], groups)).toMatchObject({ unknown: ["nope"] });
    expect(activeGroups(["reports"], groups).groups.map((group) => group.name)).toEqual(["python-health", "reports"]);
  });

  it("has the app's own health check, announcements (slice 1), records (slice 2a), usage (slice 2b), traces (slice 2c), knowledge-read (slice 4a), knowledge-ask (slice 4b2), knowledge-write (slice 4c, two entries: with a body and without), automation-read (slice 7c), the platform reads (slice 5d), the owners (7d, 7e, 7f) and the first feature (feature-notes); nothing moves unless named", () => {
    expect(PYTHON_ROUTE_GROUPS.map((group) => group.name)).toEqual(["python-health", "announcements", "records", "usage", "traces", "knowledge-read", "knowledge-ask", "knowledge-write", "knowledge-write", "automation-read", "platform-read", "access-map-read", "sqlserver-read", "automation-waits", "automation-webhooks", "automation-app-events", "feature-notes"]);
    const [health, announcements] = PYTHON_ROUTE_GROUPS;
    expect(health!.matches("GET", "/api/python/health")).toBe(true);
    expect(health!.matches("GET", "/api/announcements")).toBe(false);
    expect(announcements!.always).toBeUndefined();
    expect(activeGroups([]).groups.map((group) => group.name)).toEqual(["python-health"]);
    expect(activeGroups(["announcements"]).groups.map((group) => group.name)).toEqual(["python-health", "announcements"]);
  });

  it("forwards every announcements method but HEAD, without a body, and falls back to TypeScript", () => {
    const announcements = PYTHON_ROUTE_GROUPS.find((group) => group.name === "announcements")!;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) expect(announcements.matches(method, "/api/announcements")).toBe(true);
    expect(announcements.matches("HEAD", "/api/announcements")).toBe(false);
    expect(announcements.matches("GET", "/api/announcements/x")).toBe(false);
    expect(announcements.matches("GET", "/api/announcement")).toBe(false);
    expect(announcements).toMatchObject({ body: "none", fallback: true });
    expect(announcements.timeoutMs).toBeGreaterThan(3_000);
  });

  it("forwards the four records reports on GET alone, with the records context, and falls back to TypeScript", () => {
    const records = PYTHON_ROUTE_GROUPS.find((group) => group.name === "records")!;
    for (const path of ["/api/decisions", "/api/decisions.csv", "/api/admin-activity", "/api/admin-activity.csv"]) {
      expect(records.matches("GET", path)).toBe(true);
      for (const method of ["HEAD", "POST", "PUT", "DELETE"]) expect(records.matches(method, path)).toBe(false);
    }
    for (const path of ["/api/usage", "/api/usage.csv", "/api/decisions/x", "/api/bots/b/activity"]) expect(records.matches("GET", path)).toBe(false);
    expect(records).toMatchObject({ body: "none", fallback: true, context: "records" });
    expect(records.always).toBeUndefined();
  });

  it("forwards usage and its CSV on GET alone, after the ledger flush, and leaves the traces to TypeScript", () => {
    const usage = PYTHON_ROUTE_GROUPS.find((group) => group.name === "usage")!;
    for (const path of ["/api/usage", "/api/usage.csv"]) {
      expect(usage.matches("GET", path)).toBe(true);
      for (const method of ["HEAD", "POST", "PUT", "DELETE"]) expect(usage.matches(method, path)).toBe(false);
    }
    for (const path of ["/api/usage/traces", "/api/usage/traces/t-1", "/api/usage/", "/api/usage.json", "/api/usages"]) expect(usage.matches("GET", path)).toBe(false);
    expect(usage).toMatchObject({ body: "none", fallback: true, prepare: "usage" });
    expect(usage.context).toBeUndefined();
    expect(usage.always).toBeUndefined();
  });

  it("forwards the trace list and one trace on GET alone, on exactly the paths routes/usage.ts answers", () => {
    const traces = PYTHON_ROUTE_GROUPS.find((group) => group.name === "traces")!;
    const id = "t-1~turn-1";
    for (const path of ["/api/usage/traces", `/api/usage/traces/${id}`, "/api/usage/traces/row~a%7Cb", `/api/usage/traces/${"x".repeat(600)}`]) {
      expect(traces.matches("GET", path)).toBe(TRACE.test(path) || path === "/api/usage/traces");
      expect(traces.matches("GET", path)).toBe(true);
      for (const method of ["HEAD", "POST", "DELETE"]) expect(traces.matches(method, path)).toBe(false);
    }
    for (const path of ["/api/usage/traces/", "/api/usage/traces/a/b", `/api/usage/traces/${"x".repeat(601)}`, "/api/usage/tracesx", "/api/usage"]) {
      expect(traces.matches("GET", path)).toBe(false);
      expect(TRACE.test(path)).toBe(false);
    }
    expect(traces).toMatchObject({ body: "none", fallback: true, prepare: "usage" });
    expect(traces.always).toBeUndefined();
  });

  it("forwards the Knowledge Base overview, view and one file's text on GET alone, and leaves HEAD, originals, Ask and writes to TypeScript", () => {
    const knowledge = PYTHON_ROUTE_GROUPS.find((group) => group.name === "knowledge-read")!;
    const id = "0123456789abcdef".repeat(4);
    const reads = ["/api/knowledge-bases", "/api/bots/b-1/knowledge", `/api/bots/b_2/knowledge/${id}`, `/api/bots/${"b".repeat(128)}/knowledge`];
    for (const path of reads) {
      expect(knowledge.matches("GET", path)).toBe(true);
      for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE"]) expect(knowledge.matches(method, path)).toBe(false);
      // routes/bot-knowledge.ts answers each of them: the overview, or its route with no target or a file's id.
      const match = KNOWLEDGE_ROUTE.exec(path);
      expect(path === "/api/knowledge-bases" || (match !== null && (match[2] === undefined || match[2] === id) && match[3] === undefined)).toBe(true);
    }
    const kept = [
      `/api/bots/b-1/knowledge/${id}/original`, "/api/bots/b-1/knowledge/ask", "/api/bots/b-1/knowledge/enabled", "/api/bots/b-1/knowledge/damaged",
      "/api/bots/b-1/knowledge/pdf", `/api/bots/b-1/knowledge/${id.toUpperCase()}`, `/api/bots/b-1/knowledge/${id}0`, "/api/bots/b-1/knowledge/",
      `/api/bots/${"b".repeat(129)}/knowledge`, "/api/bots/b%2D1/knowledge", "/api/bots//knowledge", "/api/knowledge-bases/", "/api/bots/b-1/knowledgex",
    ];
    for (const path of kept) expect(knowledge.matches("GET", path)).toBe(false);
    // Its request runs to its end after the caller left, as the TypeScript route's does, and this server's own answers
    // Its request runs to its end after the caller left, as the TypeScript route's does, and this server's own answers
    // on its paths are private, as that route's are. No other group but the writes runs to its end, and only they and
    // the platform reads (slice 5d), whose TypeScript handlers answer privately too, change what a client may cache.
    expect(knowledge).toMatchObject({ body: "none", fallback: true, runsToEnd: true, noStore: true });
    expect(knowledge.context ?? knowledge.prepare ?? knowledge.always).toBeUndefined();
    // Ask (slice 4b2) is private too, but stops when its caller leaves, as the TypeScript route's answer does.
    const ask = PYTHON_ROUTE_GROUPS.find((group) => group.name === "knowledge-ask")!;
    expect([ask.noStore, ask.runsToEnd]).toEqual([true, undefined]);
    for (const other of PYTHON_ROUTE_GROUPS.filter((group) => group !== knowledge && group.name !== "knowledge-write")) expect(other.runsToEnd).toBeUndefined();
    expect(PYTHON_ROUTE_GROUPS.filter((group) => group.noStore !== undefined).map((group) => group.name)).toEqual(["knowledge-read", "knowledge-ask", "knowledge-write", "knowledge-write", "platform-read", "access-map-read", "sqlserver-read", "feature-notes"]);
    // The agent and file the host socket's Knowledge Base questions are bound to.
    expect(reads.map(knowledgeReadTarget)).toEqual([null, { bot: "b-1" }, { bot: "b_2", file: id }, { bot: "b".repeat(128) }]);
    expect(knowledgeReadTarget(`/api/bots/b-1/knowledge/${id}/original`)).toBeNull();
  });
});
