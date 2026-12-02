import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { FakeDataDatabase } from "../testing/fake-data-database.ts";
import { DATA_PAGE_AUDIT_MS, createDataRoutes, dataErrorStatus, type DataRouteDeps } from "./routes.ts";
import { createDataEngine } from "./engine.ts";
import { DataSheetRegistry } from "./sheet.ts";
import { DataFailure } from "./types.ts";

const servers: Server[] = [];
const dirs: string[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(overrides: Partial<DataRouteDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-data-routes-"));
  dirs.push(dir);
  const database = new FakeDataDatabase("bot-1");
  database.tables.set("orders", { columns: [{ name: "id", type: "INTEGER" }, { name: "total", type: "DOUBLE" }], rows: [[1, 9.5], [2, 3.25], [3, 7]] });
  const frames: unknown[] = [];
  const sheets = new DataSheetRegistry({ broadcast: (frame) => frames.push(frame), dropResult: (_bot, name) => database.dropResult(name), dir: (botId) => join(dir, "bots", botId) });
  const routes = [createDataRoutes({
    bot: (id) => (id === "bot-1" ? { id, cwd: join(dir, "work") } : undefined),
    engine: { unavailable: () => null, forBot: async () => database },
    sheets,
    compileChart: (spec, _columns, from) => ({ sql: `SELECT ${spec.x} AS x, count(*) AS y FROM ${from} GROUP BY ALL`, vegaLite: { mark: spec.type }, reduction: { method: "group" } }),
    validateVegaLite: async (spec) => spec as Record<string, unknown>,
    renderer: { svg: async (_s, rows) => `<svg>${rows.length}</svg>`, png: async (_s, rows, _c, options) => Buffer.from(`png ${rows.length} ${options.theme} ${options.width ?? "-"} ${options.scale ?? "-"}`) },
    exportRoots: (bot) => [bot.cwd ?? dir],
    ...overrides,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin"] } as never, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, type, body: type.startsWith("image/") ? Buffer.from(await response.arrayBuffer()) : await response.json() as any };
  };
  return { call, database, sheets, frames, dir, base };
}

describe("the Data routes", () => {
  it("passes on other paths and answers the sheet with the loaded tables", async () => {
    const { call } = await serve();
    expect((await call("GET", "/api/bots/bot-1/memory")).body).toEqual({ from: "inline routes" });
    expect((await call("GET", "/api/bots/bot-1/browser/live")).body).toEqual({ from: "inline routes" });
    const sheet = await call("GET", "/api/bots/bot-1/data");
    expect(sheet.status).toBe(200);
    expect(sheet.body.sheet).toMatchObject({ version: 1, botId: "bot-1", cards: [], sources: [] });
    expect(sheet.body.tables).toEqual([{ name: "orders", rowCount: 3, columns: [{ name: "id", type: "INTEGER" }, { name: "total", type: "DOUBLE" }] }]);
    expect((await call("GET", "/api/bots/nobody/data")).status).toBe(404);
    expect((await call("GET", "/api/bots/bot-1/data/nothing")).status).toBe(400);
  });

  it("reads the sheet without writing it or telling every client about the catalog", async () => {
    const { call, frames, dir } = await serve();
    await call("GET", "/api/bots/bot-1/data");
    const read = await call("GET", "/api/bots/bot-1/data");
    expect(read.body.sheet).not.toHaveProperty("tables");
    expect(read.body.tables.map((table: { name: string }) => table.name)).toEqual(["orders"]);
    expect(frames).toEqual([]);
    expect(existsSync(join(dir, "bots", "bot-1", "sheet.json"))).toBe(false);
  });

  it("answers 503 engine_unavailable before touching anything when DuckDB cannot run", async () => {
    const { call, database } = await serve({ engine: { unavailable: () => "the DuckDB binding did not load", forBot: async () => { throw new Error("never"); } } });
    const reply = await call("GET", "/api/bots/bot-1/data");
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual({ error: { code: "engine_unavailable", message: "the DuckDB binding did not load" } });
    expect(database.calls).toEqual([]);
  });

  it("turns the person's SQL into a card on the panel's connection, then edits, pages and deletes it", async () => {
    const { call, database, sheets, frames } = await serve();
    database.next = { columns: [{ name: "id", type: "INTEGER" }], rows: [[1], [2]], rowCount: 2 };
    const run = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT id FROM orders", title: "Ids" });
    expect(run.status).toBe(200);
    expect(run.body.card).toMatchObject({ id: "c_1", by: "person", status: "ready", title: "Ids", result: "c_1", rowCount: 2 });
    expect(run.body.result).toMatchObject({ id: "c_1", rowCount: 2 });
    expect(database.calls.filter((entry) => entry.method === "materialise")).toEqual([expect.objectContaining({ connection: "panel", name: "c_1" })]);
    expect(frames.length).toBeGreaterThan(0);
    const page = await call("POST", "/api/bots/bot-1/data/page", { cardId: "c_1", offset: 0, limit: 10 });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ rowCount: 2, offset: 0, rows: [[1], [2]] });
    expect(database.calls.at(-1)).toMatchObject({ method: "page", target: 'omb_results."c_1"' });

    const chart = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT * FROM orders", chart: { type: "bar", x: "id" }, cardId: "c_1" });
    expect(chart.status).toBe(200);
    expect(chart.body.card).toMatchObject({ id: "c_1", kind: "chart", vegaLite: { mark: "bar" }, title: "Ids" });
    expect(sheets.for("bot-1").cards()).toHaveLength(1);

    const patched = await call("PATCH", "/api/bots/bot-1/data/cards/c_1", { title: "Orders by id", pinned: true });
    expect(patched.body.card).toMatchObject({ title: "Orders by id", pinned: true });
    expect((await call("PATCH", "/api/bots/bot-1/data/cards/c_1", { sql: "nope" })).status).toBe(400);

    const tablePage = await call("POST", "/api/bots/bot-1/data/page", { table: "orders", offset: 1, limit: 1 });
    expect(tablePage.body.rows).toEqual([[2, 3.25]]);
    expect((await call("POST", "/api/bots/bot-1/data/page", { table: "orders", cardId: "c_1", offset: 0, limit: 1 })).status).toBe(400);
    expect((await call("POST", "/api/bots/bot-1/data/page", { table: "orders", offset: 0, limit: 5000 })).status).toBe(400);
    expect((await call("POST", "/api/bots/bot-1/data/page", { cardId: "c_8", offset: 0, limit: 5 })).status).toBe(404);

    expect((await call("DELETE", "/api/bots/bot-1/data/cards/c_1")).body).toEqual({ ok: true });
    expect(database.calls.at(-1)).toMatchObject({ method: "dropResult", name: chart.body.card.result });
    expect((await call("DELETE", "/api/bots/bot-1/data/cards/c_1")).status).toBe(404);
  });

  it("pages column-filtered results through real DuckDB and rejects stale column names even with no text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-data-column-filter-"));
    dirs.push(dir);
    const engine = createDataEngine({ dataDir: dir, botFolder: (id) => join(dir, id) });
    try {
      const { call } = await serve({ engine });
      const created = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT range::INTEGER AS id, CASE WHEN range % 2 = 0 THEN 'needle' ELSE 'other' END AS label, CASE WHEN range % 2 = 1 THEN 'needle' ELSE 'other' END AS notes FROM range(30)" });
      expect(created.status).toBe(200);
      const query = { cardId: created.body.card.id, offset: 1, limit: 2, filter: "needle", sort: { column: "id", direction: "desc" } };
      const scoped = await call("POST", "/api/bots/bot-1/data/page", { ...query, filterColumn: "label" });
      expect(scoped).toMatchObject({ status: 200, body: { rowCount: 15, offset: 1, rows: [[26, "needle", "other"], [24, "needle", "other"]] } });
      expect((await call("POST", "/api/bots/bot-1/data/page", query)).body.rowCount).toBe(30);
      for (const filter of [undefined, ""]) {
        expect(await call("POST", "/api/bots/bot-1/data/page", { ...query, filter, filterColumn: "removed" })).toMatchObject({ status: 400, body: { error: { code: "invalid_input", message: expect.stringContaining("removed") } } });
      }
      for (const filterColumn of ["", "x".repeat(301), 1, null]) {
        expect((await call("POST", "/api/bots/bot-1/data/page", { ...query, filterColumn })).status).toBe(400);
      }
      expect((await call("POST", "/api/bots/bot-1/data/page", { ...query, filter: "", filterColumn: "label" })).body.rowCount).toBe(30);
    } finally {
      await engine.closeAll();
    }
  });

  it("maps refused SQL, missing tables and engine errors to the error envelope", async () => {
    const { call, database } = await serve();
    const refused = await call("POST", "/api/bots/bot-1/data/run", { sql: "DELETE FROM orders" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "write_refused", sql: "DELETE FROM orders" });
    const missing = await call("GET", "/api/bots/bot-1/data/tables/nope/stats");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatchObject({ code: "table_not_found", candidates: ["orders"] });
    database.failNext = new DataFailure({ code: "sql_error", message: "Binder Error: no", line: 1 });
    const failed = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT nope FROM orders" });
    expect(failed.status).toBe(422);
    expect(failed.body.error).toMatchObject({ code: "sql_error", line: 1 });
    expect((await call("POST", "/api/bots/bot-1/data/run", { sql: "" })).status).toBe(400);
    expect((await call("POST", "/api/bots/bot-1/data/run", "not json")).status).toBe(400);
    expect(dataErrorStatus("output_too_large")).toBe(422);
    expect(dataErrorStatus("timeout")).toBe(503);
  });

  it("marks an orphan running card cancelled without interrupting another card's query", async () => {
    const { call, database, sheets } = await serve();
    const sheet = sheets.for("bot-1");
    const running = await sheet.addCard({ kind: "table", title: "Slow", sql: "SELECT 1", by: "person" });
    const cancelled = await call("POST", "/api/bots/bot-1/data/cancel", { cardId: running.id });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.card).toMatchObject({ id: running.id, status: "failed", error: { code: "cancelled" } });
    expect(database.interrupted).toEqual([]);
    expect((await call("POST", "/api/bots/bot-1/data/cancel", { cardId: "c_77" })).status).toBe(404);
  });

  it("keeps simple and raw chart specs when live SQL edits omit them, with no intermediate frames", async () => {
    const { call, sheets, frames } = await serve();
    for (const spec of [{ chart: { type: "bar", x: "id" } }, { vegaLite: { mark: "point" } }]) {
      const created = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT * FROM orders", ...spec });
      expect(created.status).toBe(200);
      const id = created.body.card.id;
      const before = frames.length;
      const edited = await call("POST", "/api/bots/bot-1/data/run", { cardId: id, sql: "SELECT * FROM orders LIMIT 2", live: true });
      expect(edited.status).toBe(200);
      expect(edited.body.card).toMatchObject({ id, kind: "chart", status: "ready", ...spec });
      expect(frames.length - before).toBe(1);
      const good = sheets.for("bot-1").card(id);
      expect((await call("POST", "/api/bots/bot-1/data/run", { cardId: id, sql: "", live: true })).status).toBe(400);
      expect(sheets.for("bot-1").card(id)).toBe(good);
      expect(frames.length - before).toBe(1);
    }
    expect((await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT 1", live: true })).status).toBe(400);
  });

  it("cancels superseded native queries and disconnected edits while preserving the last committed result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-data-live-native-"));
    dirs.push(dir);
    const engine = createDataEngine({ dataDir: dir, botFolder: (id) => join(dir, id) });
    try {
      const database = await engine.forBot("bot-1");
      const { call, sheets, base } = await serve({ engine });
      const initial = await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT 1 AS n" });
      expect(initial.status).toBe(200);
      let started = deferred();
      const materialise = database.materialise.bind(database);
      database.materialise = (sql, name, options) => {
        if (sql.includes("100000000")) started.resolve();
        return materialise(sql, name, options);
      };
      const slowSql = "SELECT count(*) AS n FROM range(100000000) x, range(100000000) y";
      const older = call("POST", "/api/bots/bot-1/data/run", { cardId: "c_1", sql: slowSql, live: true });
      await started.promise;
      const latest = await call("POST", "/api/bots/bot-1/data/run", { cardId: "c_1", sql: "SELECT 9 AS n", live: true });
      expect(latest.status).toBe(200);
      expect((await older).body.error.code).toBe("cancelled");
      expect((await call("POST", "/api/bots/bot-1/data/page", { cardId: "c_1", offset: 0, limit: 10 })).body.rows).toEqual([[9]]);
      const good = sheets.for("bot-1").card("c_1");

      started = deferred();
      const abort = new AbortController();
      const disconnected = fetch(`${base}/api/bots/bot-1/data/run`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: abort.signal,
        body: JSON.stringify({ cardId: "c_1", sql: slowSql, live: true }),
      }).catch((error: Error) => error);
      await started.promise;
      abort.abort();
      expect(await disconnected).toBeInstanceOf(Error);
      // The queued health query can finish only after the abandoned native query is interrupted.
      await database.run("SELECT 1", { connection: "panel", timeoutMs: 1_000 });
      expect(sheets.for("bot-1").card("c_1")).toBe(good);
      await expect.poll(async () => (await database.run("SELECT table_name FROM information_schema.tables WHERE table_schema = 'omb_results'", { connection: "bot" })).rows).toEqual([[good!.result]]);
    } finally {
      await engine.closeAll();
    }
  }, 15_000);

  it("serves the explorer's stats and histograms by resolved table", async () => {
    const { call, database } = await serve();
    const stats = await call("GET", "/api/bots/bot-1/data/tables/ORDERS/stats");
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({ rowCount: 3 });
    expect(database.calls.at(-1)).toMatchObject({ method: "stats", target: '"orders"' });
    const histogram = await call("GET", "/api/bots/bot-1/data/tables/orders/histogram?column=total&bins=10");
    expect(histogram.status).toBe(200);
    expect(histogram.body.bins).toHaveLength(2);
    expect((await call("GET", "/api/bots/bot-1/data/tables/orders/histogram")).status).toBe(400);
  });

  it("exports under the bot's working folder and renders a chart card's image", async () => {
    const { call, dir } = await serve();
    await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT id FROM orders", title: "Ids" });
    const exported = await call("POST", "/api/bots/bot-1/data/export", { cardId: "c_1", format: "csv" });
    expect(exported.status).toBe(200);
    expect(exported.body.path).toBe(join(dir, "work", "ids.csv"));
    expect(existsSync(exported.body.path)).toBe(true);
    expect((await call("POST", "/api/bots/bot-1/data/export", { cardId: "c_1", format: "csv", path: "/tmp/x.csv" })).status).toBe(400);
    const notChart = await call("GET", "/api/bots/bot-1/data/cards/c_1/image");
    expect(notChart.status).toBe(400);

    await call("POST", "/api/bots/bot-1/data/run", { sql: "SELECT * FROM orders", chart: { type: "pie", x: "id" }, title: "Share" });
    const png = await call("GET", "/api/bots/bot-1/data/cards/c_2/image?theme=dark&width=640&scale=2");
    expect(png.status).toBe(200);
    expect(png.type).toBe("image/png");
    expect((png.body as Buffer).toString()).toBe("png 3 dark 640 2");
    const svg = await call("GET", "/api/bots/bot-1/data/cards/c_2/image?format=svg");
    expect(svg.type).toContain("image/svg+xml");
    expect((svg.body as Buffer).toString()).toBe("<svg>3</svg>");
    expect((await call("GET", "/api/bots/bot-1/data/cards/c_9/image")).status).toBe(404);
  });

  // E9, E10, E28 (E§2.6, §2.7, EK-C6, C11, C12): a clinic server's Data belongs to one conversation at a time.
  it("on a clinic server serves one conversation's own Data, named by ?threadId=, to its readers alone, and audits without file names", async () => {
    const exportsDir = mkdtempSync(join(tmpdir(), "omb-data-conversation-exports-"));
    dirs.push(exportsDir);
    const databases = new Map<string, FakeDataDatabase>();
    const opened: Array<string | undefined> = [];
    const forBot = async (_botId: string, scope?: { threadId?: string }) => {
      opened.push(scope?.threadId);
      const key = scope?.threadId ?? "(bot)";
      let db = databases.get(key);
      if (!db) {
        db = new FakeDataDatabase("bot-1");
        db.tables.set("orders", { columns: [{ name: "id", type: "INTEGER" }], rows: [[1], [2]] });
        databases.set(key, db);
      }
      return db;
    };
    const audit: Array<{ action: string; botId: string; after: Record<string, unknown> }> = [];
    const state = { on: true, locked: false, now: 1_000 };
    const { call, frames, dir } = await serve({
      engine: { unavailable: () => null, forBot },
      exportRoots: (bot, threadId) => (threadId ? [join(exportsDir, bot.id, threadId)] : [join(exportsDir, "everyone")]),
      clinic: {
        on: () => state.on,
        conversation: (_auth, botId, threadId) => botId === "bot-1" && threadId === "t-ada",
        hasDatabase: (_botId, threadId) => databases.has(threadId),
        locked: () => state.locked,
        audit: (_auth, action, botId, after) => { audit.push({ action, botId, after }); },
        now: () => state.now,
      },
    });
    const ada = (path: string) => `/api/bots/bot-1/data${path}${path.includes("?") ? "&" : "?"}threadId=t-ada`;

    const none = await call("GET", "/api/bots/bot-1/data");
    expect(none.status).toBe(400);
    expect(none.body).toMatchObject({ error: { code: "data_thread_required" }, errorKey: "serverError.data.pickConversation" });
    for (const threadId of ["t-bob", "..%2Fx", ""]) {
      expect((await call("GET", `/api/bots/bot-1/data?threadId=${threadId}`)).status, threadId).toBe(threadId ? 404 : 400);
      expect((await call("POST", `/api/bots/bot-1/data/run?threadId=${threadId}`, { sql: "SELECT 1" })).status, threadId).toBe(threadId ? 404 : 400);
    }
    expect(opened).toEqual([]);

    // An empty Data tab makes no database file and no sheet.
    const empty = await call("GET", ada(""));
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ sheet: expect.objectContaining({ botId: "bot-1", threadId: "t-ada", cards: [] }), tables: [] });
    expect(opened).toEqual([]);
    expect(existsSync(join(dir, "bots", "bot-1", "conversations"))).toBe(false);

    const run = await call("POST", ada("/run"), { sql: "SELECT id FROM orders", title: "Ada Lovelace's visits" });
    expect(run.status).toBe(200);
    expect(opened).toEqual(["t-ada"]);
    expect(existsSync(join(dir, "bots", "bot-1", "conversations", "t-ada", "sheet.json"))).toBe(true);
    expect(existsSync(join(dir, "bots", "bot-1", "sheet.json"))).toBe(false);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatchObject({ kind: "data", botId: "bot-1", threadId: "t-ada" });
    expect((await call("GET", ada(""))).body.tables.map((table: { name: string }) => table.name)).toEqual(["orders"]);
    expect(audit, "a bot without finance or restricted data: no query rows").toEqual([]);

    // An export goes to the conversation's folder; its row names the format, rows and bytes, never the file.
    const exported = await call("POST", ada("/export"), { cardId: "c_1", format: "csv" });
    expect(exported.status).toBe(200);
    expect(exported.body.path.startsWith(join(exportsDir, "bot-1", "t-ada"))).toBe(true);
    expect(audit).toEqual([{ action: "data.export", botId: "bot-1", after: { format: "csv", bytes: exported.body.bytes, threadId: "t-ada", ...(exported.body.rowCount === undefined ? {} : { rows: exported.body.rowCount }) } }]);
    expect(JSON.stringify(audit)).not.toMatch(/Lovelace|\.csv|SELECT/);

    // A locked bot's panel queries are audited: run, stats and histogram each time, a page once per table per 10 minutes.
    state.locked = true;
    audit.length = 0;
    await call("POST", ada("/run"), { sql: "SELECT id FROM orders", cardId: "c_1" });
    expect((await call("POST", ada("/page"), { table: "orders", offset: 0, limit: 10 })).status).toBe(200);
    await call("POST", ada("/page"), { table: "orders", offset: 1, limit: 10 });
    await call("POST", ada("/page"), { cardId: "c_1", offset: 0, limit: 10 });
    state.now += DATA_PAGE_AUDIT_MS;
    await call("POST", ada("/page"), { table: "orders", offset: 0, limit: 10 });
    await call("GET", ada("/tables/orders/stats"));
    expect(audit.map(({ action, after }) => [action, after.tool, after.threadId])).toEqual([
      ["data.query", "run", "t-ada"], ["data.query", "page", "t-ada"], ["data.query", "page", "t-ada"], ["data.query", "page", "t-ada"], ["data.query", "stats", "t-ada"],
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/SELECT|orders|Lovelace/);

    // Off a clinic server the bot's own Data, as before.
    state.on = false;
    const plain = await call("GET", "/api/bots/bot-1/data");
    expect(plain.status).toBe(200);
    expect(plain.body.sheet).not.toHaveProperty("threadId");
    expect(opened.at(-1)).toBeUndefined();
  });
});

describe("the Data tab of a locked bot (E§2.5, E7, E13)", () => {
  it("answers 403 not_in_department in the contract form while anyone is outside, and names the tiers in data.query rows", async () => {
    const audit: Array<{ action: string; after: Record<string, unknown> }> = [];
    const state = { outside: true };
    const { call } = await serve({
      clinic: {
        on: () => true,
        conversation: (_auth, botId, threadId) => botId === "bot-1" && threadId === "t-ada",
        hasDatabase: () => true,
        locked: () => true,
        tiers: () => ["restricted"],
        refusal: () => (state.outside ? { bot: "Doctors bot", department: "Doctors" } : null),
        audit: (_auth, action, _botId, after) => { audit.push({ action, after }); },
      },
    });
    for (const [method, path, body] of [["GET", "/api/bots/bot-1/data?threadId=t-ada"], ["POST", "/api/bots/bot-1/data/run?threadId=t-ada", { sql: "SELECT 1" }], ["POST", "/api/bots/bot-1/data/page?threadId=t-ada", { table: "orders", offset: 0, limit: 5 }]] as const) {
      const refused = await call(method, path, body);
      expect(refused.status, path).toBe(403);
      expect(refused.body).toEqual({
        error: { code: "not_in_department", message: "Doctors bot's clinic data stays in Doctors. Only people in Doctors can use it." },
        errorKey: "serverError.data.notInDepartment", errorParams: { bot: "Doctors bot", department: "Doctors" },
      });
    }
    expect((await call("GET", "/api/bots/bot-1/data?threadId=t-bob")).status, "someone else's conversation is still not found").toBe(404);
    expect(audit).toEqual([]);
    state.outside = false;
    expect((await call("POST", "/api/bots/bot-1/data/run?threadId=t-ada", { sql: "SELECT id FROM orders" })).status).toBe(200);
    expect(audit).toEqual([{ action: "data.query", after: { tool: "run", rows: 3, threadId: "t-ada", tiers: ["restricted"] } }]);
  });

  it("answers 403 role_data_shared on a conversation holding role data someone behind it does not hold (SPEC-P34 S34-1)", async () => {
    const state = { shared: true };
    const { call } = await serve({
      clinic: {
        on: () => true,
        conversation: (_auth, botId, threadId) => botId === "bot-1" && threadId === "t-ada",
        hasDatabase: () => true,
        refusal: () => (state.shared ? { roleData: true } : null),
        audit: () => {},
      },
    });
    for (const [method, path, body] of [["GET", "/api/bots/bot-1/data?threadId=t-ada"], ["POST", "/api/bots/bot-1/data/run?threadId=t-ada", { sql: "SELECT 1" }], ["POST", "/api/bots/bot-1/data/page?threadId=t-ada", { table: "orders", offset: 0, limit: 5 }]] as const) {
      const refused = await call(method, path, body);
      expect(refused.status, path).toBe(403);
      expect(refused.body).toEqual({
        error: { code: "role_data_shared", message: "This conversation holds data that not everyone who can read it may see, so its data tools are off here. Ask in a new conversation of your own." },
        errorKey: "serverError.data.roleDataShared",
      });
    }
    state.shared = false;
    expect((await call("POST", "/api/bots/bot-1/data/run?threadId=t-ada", { sql: "SELECT id FROM orders" })).status).toBe(200);
  });
});
