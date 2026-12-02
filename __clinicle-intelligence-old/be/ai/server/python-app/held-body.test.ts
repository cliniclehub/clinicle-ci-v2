// A body's secrets held back from the Python app: each stand-in keeps the value's JSON type and which side of each
// length the routes check it is on, and nothing else (not its length), and the routes that read those fields answer a
// stand-in exactly as they answer the value.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";

import { connectorInput, taskToolInput } from "../agent-platform/schemas.ts";
import { platformFixture } from "../agent-platform/platform.testkit.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createSqlServerConnectionRoutes } from "../routes/sqlserver-connections.ts";
import { platformSecretTarget } from "./groups.ts";
import { HELD_CHARACTER, heldBody, heldLength, standIn } from "./held-body.ts";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.close(done); server.closeAllConnections(); }))); });

/** Every kind of value a client can put in a secret's field. */
const VALUES: unknown[] = [
  "", "p", "Synthetic-pass", "x".repeat(15), "x".repeat(16), "x".repeat(17), "x".repeat(511), "x".repeat(512), "x".repeat(513), "\u{1F511}".repeat(256), "\u{1F511}".repeat(257), "\uD800lone",
  " padded ", "\u0000", 0, 7, -1.5, true, false, null, [], ["a"], ["x".repeat(600)], Array(15).fill("x"), Array(16).fill("x"), Array(512).fill("x"), Array(600).fill("x"), {}, { a: 1 },
  { length: 600 }, { length: 0.5 }, { length: 15.5 }, { length: 16 }, { length: 512.5 }, { length: -3 }, { length: "x" }, { length: [1] }, { length: "700" }, { length: null }, { length: "Infinity" }, { length: "-Infinity" },
];

/** What the app reads: the stand-in after JSON, as the host socket sends it. */
const sent = (body: unknown, fields: readonly string[]) => JSON.parse(JSON.stringify(heldBody(body, fields).shown)) as unknown;
const issues = (parsed: z.ZodSafeParseResult<unknown>) => (parsed.success ? null : parsed.error.issues.map(({ code, path, message }) => ({ code, path, message })));

describe("a stand-in", () => {
  it("keeps the value's JSON type and the side of each checked length it is on, and none of its characters", () => {
    for (const value of VALUES) {
      const held = standIn(value);
      expect(typeof held).toBe(typeof value);
      expect(Array.isArray(held)).toBe(Array.isArray(value));
      expect(held === null).toBe(value === null);
      if (typeof value === "string") {
        expect([...(held as string)].length).toBe(heldLength([...value].length));
        expect(held).toBe(HELD_CHARACTER.repeat(heldLength([...value].length)));
      }
      if (Array.isArray(value)) expect(held).toEqual(Array(heldLength(value.length)).fill(null));
      else if (typeof value === "object" && value !== null) expect(Object.keys(held as object)).toEqual(Object.hasOwn(value, "length") ? ["length"] : []);
    }
  });

  it("shows no length but the least of its class: under 1, under 16, at most 512, or more", () => {
    expect([0, 1, 15, 16, 17, 511, 512, 513, 10_000].map(heldLength)).toEqual([0, 1, 1, 16, 16, 16, 16, 513, 513]);
    expect([-1, 0.5, 15.5, 512.5].map(heldLength)).toEqual([0, 0, 1, 513]);
    expect(standIn("Synthetic-signing-secret-0042")).toBe(standIn("x".repeat(500)));
    expect(standIn("Fresh-pass")).toBe(standIn("p"));
    expect(standIn({ length: 20 })).toEqual(standIn({ length: 400 }));
  });

  it("replaces only the named fields of an object body, in place, and keeps the values aside", () => {
    expect(heldBody({ a: 1, password: "Synthetic-pass", b: 2 }, ["password"])).toEqual({ shown: { a: 1, password: HELD_CHARACTER, b: 2 }, held: { password: "Synthetic-pass" } });
    expect(Object.keys(heldBody({ a: 1, password: "p", b: 2 }, ["password"]).shown as object)).toEqual(["a", "password", "b"]);
    expect(heldBody({ a: 1 }, ["password"])).toEqual({ shown: { a: 1 }, held: {} });
    const proto = JSON.parse('{"__proto__": {"password": "p"}, "password": "q"}') as unknown;
    expect(JSON.stringify(heldBody(proto, ["password"]).shown)).toBe(`{"__proto__":{"password":"p"},"password":"${HELD_CHARACTER}"}`);
    for (const body of [["password"], "password", 7, null]) expect(heldBody(body, ["password"])).toEqual({ shown: body, held: {} });
    expect(heldBody({ password: "p" }, [])).toEqual({ shown: { password: "p" }, held: {} });
  });
});

describe("the routes that read a secret's field", () => {
  it("parse a stand-in as they parse the value: the platform's connections and task tools", () => {
    const connector = { name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader" };
    const tool = { name: "Ticketing", kind: "webhook", url: "https://hooks.clinic.test/x" };
    for (const value of VALUES) {
      const asSent = { ...connector, password: value };
      expect(issues(connectorInput.safeParse(sent(asSent, ["password"]))), JSON.stringify(value)).toEqual(issues(connectorInput.safeParse(asSent)));
      const toolSent = { ...tool, signingSecret: value };
      expect(issues(taskToolInput.safeParse(sent(toolSent, ["signingSecret"]))), JSON.stringify(value)).toEqual(issues(taskToolInput.safeParse(toolSent)));
    }
  });

  it("answer a stand-in as they answer the value: Settings → Databases' create and edit, whole", async () => {
    const answer = async (method: string, path: string, body: unknown) => {
      const fixture = platformFixture();
      fixture.platform.sql.saveConnector({ name: "kept", slug: "kept", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "old-Synthetic" }, fixture.people.admin);
      const route = createSqlServerConnectionRoutes({ registry: fixture.platform.sql, principalOf: () => fixture.people.owner });
      const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth, json, readBody });
      });
      servers.push(server);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as AddressInfo;
      const reply = await new Promise<string>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json" } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve(`${res.statusCode} ${Buffer.concat(chunks).toString("utf8")}`));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
      const stored = fixture.platform.sql.connectorBySlug("kept")!.hasCredential;
      fixture.platform.close();
      return `${reply.replace(/"id":"sc_[\w-]+"/gu, '"id":"sc"')} ${stored}`;
    };
    const fields = { server: "sql.clinic.test", database: "Reporting", user: "reader" };
    let compared = 0;
    for (const value of VALUES) {
      for (const [method, path, body] of [["POST", "/api/sqlserver-connections", { name: "fresh", ...fields, password: value }], ["PUT", "/api/sqlserver-connections/kept", { ...fields, password: value }]] as const) {
        const target = platformSecretTarget(method, path)!;
        expect(await answer(method, path, sent(body, target.fields)), `${method} ${JSON.stringify(value)}`).toBe(await answer(method, path, body));
        compared += 1;
      }
    }
    expect(compared).toBe(VALUES.length * 2);
  }, 60_000);
});
