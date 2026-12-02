// The SQL guard in shadow (Slice 5a): its answer is the same with a shadow, which sees the statement and the policy as
// data, and python-app/shadow.ts never sends a statement a held secret is in, nor logs one.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { createShadow } from "../python-app/shadow.ts";
import type { PythonAppStatus } from "../python-app/sidecar.ts";
import { setShadowHook, type ShadowHook, type ShadowLibrary } from "../shadow-hook.ts";
import { HeldSecrets, VaultStore } from "../vault-store.ts";
import { guardSqlQuery, type SqlGuardPolicy } from "./sql-guard.ts";

const policy: SqlGuardPolicy = {
  maxRows: 100,
  objects: [
    { name: "dbo.vw_DeliveryDaily", columns: ["Day", "Delivered", "Failed", "Channel"], rowFilter: { column: "TenantId", parameter: "rf_tenant" } },
    { name: "reporting.vw_Channels", columns: ["Channel", "Label"] },
  ],
  parameters: ["from"],
};
const SQL = "SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel WHERE d.Day >= @from";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setShadowHook(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Held as the server holds a saved password: every form of each value (as it is, JSON- and HTML-escaped,
 * percent-encoded), matched case for case. */
function holding(...values: string[]): void {
  const held = new HeldSecrets({ version: 1, secretValues: () => values });
  // Registered as the server registers its own scrubbers: with what it holds. A scrubber that cannot list what it masks
  // makes the shadow skip every input that carries a list of texts.
  cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state()));
}

// Each held value in each T-SQL escaping: as held, and written in the other case, which the guard folds back to it. A
// value held in mixed case is rebuilt by no fold; one may hold another quoting's escape as plain text.
const HELD = ["it's-zq7", "IT'S-UP-ZQ7", "br]ck-zq7", "BR]CK-UP-ZQ7", "qu\"te-zq7", "QU\"TE-UP-ZQ7", "Mi'Xed-Zq7",
  "Mi]Xed-Zq7", "Mi\"Xed-Zq7", "it's]]zq7", "br]ck\"\"zq7", "qu\"te''zq7"];
const HOLDING_HELD = [
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s]]zq7'",
  "SELECT d.[br]]ck\"\"zq7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.\"qu\"\"te''zq7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'Mi''Xed-Zq7'",
  "SELECT d.[Mi]]Xed-Zq7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.\"Mi\"\"Xed-Zq7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s-zq7'",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = N'IT''S-ZQ7'",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s-up-zq7'",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'x' + 'IT''S-UP-ZQ7'",
  "SELECT d.[br]]ck-zq7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.Day AS [BR]]CK-ZQ7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.[br]]ck-up-zq7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT [BR]]CK-UP-ZQ7].Day FROM dbo.vw_DeliveryDaily AS [BR]]CK-UP-ZQ7]",
  "SELECT d.\"qu\"\"te-zq7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.Day AS \"QU\"\"TE-ZQ7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.\"qu\"\"te-up-zq7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT \"QU\"\"TE-UP-ZQ7\".Day FROM dbo.vw_DeliveryDaily AS \"QU\"\"TE-UP-ZQ7\"",
];
// Near misses: another value, a case no fold gives, the value cut short or split by the statement itself.
const NOT_HOLDING = [
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s-zq8'",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'mi''xed-zq7'",
  "SELECT d.[MI]]XED-ZQ7] FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.\"mi\"\"xed-zq7\" FROM dbo.vw_DeliveryDaily AS d",
  "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it' + '''s-zq7'",
  "SELECT d.[br]]ck-zq] FROM dbo.vw_DeliveryDaily AS d",
];

function watching(wants: ShadowLibrary[] = ["sql"]) {
  const seen: Array<{ library: ShadowLibrary; input: unknown; output: unknown }> = [];
  const skipped: ShadowLibrary[] = [];
  const hook: ShadowHook = (library, input, output) => { seen.push({ library, input, output }); };
  hook.wants = (library) => wants.includes(library);
  hook.skipped = (library) => { skipped.push(library); };
  setShadowHook(hook);
  return { seen, skipped };
}

describe("the SQL guard in shadow", () => {
  it("shows the statement and what it reads of the policy, then returns the very answer it gave", () => {
    const alone = guardSqlQuery(SQL, policy);
    const { seen } = watching();
    const shown = guardSqlQuery(SQL, policy);
    expect(shown).toEqual(alone);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.library).toBe("sql");
    expect(seen[0]!.output).toBe(shown);
    expect(seen[0]!.input).toEqual({ text: SQL, policy: JSON.parse(JSON.stringify(policy)) });
    const refused = guardSqlQuery("DELETE FROM dbo.vw_DeliveryDaily", { objects: [], maxRows: Number.NaN });
    expect(refused).toEqual({ ok: false, reason: "This agent has no row limit configured." });
    expect(seen[1]!.input).toEqual({ text: "DELETE FROM dbo.vw_DeliveryDaily", policy: { objects: [], maxRows: Number.NaN } });
    const cased: SqlGuardPolicy = { ...policy, objects: [{ ...policy.objects[0]!, rowFilter: { column: "TenantId", parameter: "RF_Tenant" } }], parameters: ["From"] };
    guardSqlQuery(SQL, cased);
    expect(seen[2]!.input).toEqual({ text: SQL, policy: JSON.parse(JSON.stringify(cased)) });
  });

  it("shows every decision, each refusal the guard can give and its acceptances, with the answer it returned", () => {
    const clinic: SqlGuardPolicy = {
      maxRows: 100,
      parameters: ["rf_dbo_ci_patients", "rf_dbo_ci_visits"],
      objects: [
        { name: "dbo.ci_patients", columns: ["patient_id", "gender", "birth_year"], rowFilter: { column: "clinic_email", parameter: "rf_dbo_ci_patients" } },
        { name: "dbo.ci_visits", columns: ["visit_id", "patient_id", "visit_date", "status"], rowFilter: { column: "clinic_email", parameter: "rf_dbo_ci_visits" } },
      ],
    };
    const statements = [
      "WITH x AS (SELECT y.patient_id FROM y), y AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT x.patient_id FROM x",
      "WITH n (k) AS (SELECT n.k FROM n) SELECT n.k FROM n",
      "WITH ci_visits AS (SELECT v.visit_id FROM dbo.ci_visits AS v) SELECT c.visit_id FROM ci_visits AS c",
      "WITH a AS (SELECT 1 AS k), a AS (SELECT 2 AS k) SELECT a.k FROM a",
      "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id, dbo.ci_visits",
      "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.status = d.city JOIN (SELECT 1 AS city) AS d ON 1 = 1",
      "SELECT a.patient_id FROM dbo.ci_patients AS a JOIN (SELECT a.patient_id FROM dbo.ci_visits AS b) AS d ON d.patient_id = a.patient_id",
      "SELECT v.status FROM dbo.ci_patients AS p WHERE EXISTS (SELECT 1 FROM dbo.ci_visits AS v)",
      "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS p ON 1 = 1",
      "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v JOIN dbo.ci_patients AS w ON 1 = 1 ON 1 = 1",
      "SELECT p.patient_id FROM dbo.ci_patients AS p CROSS JOIN dbo.ci_visits AS v ON 1 = 1",
      "SELECT p.patient_id FROM (dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON 1 = 1)",
      "SELECT x.gender FROM dbo.ci_patients AS x (patient_id, gender)",
      "SELECT p.[gender](1) AS g FROM dbo.ci_patients AS p",
      "SELECT [LEN](p.gender) AS g FROM dbo.ci_patients AS p",
      "SELECT TOP ((5)) p.patient_id FROM dbo.ci_patients AS p",
      "SELECT p.patient_id FROM dbo.ci_patients AS p ORDER BY p.patient_id END CONVERSATION @rf_dbo_ci_patients",
      "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.gender = 'F' ELSE 1",
      "SELECT (CASE WHEN p.gender = 'F' THEN 1) AS f FROM dbo.ci_patients AS p",
      "SELECT p.patient_id FROM dbo.ci_patients AS p ((SELECT 1 AS a))",
      "SELECT TRIM('x' FROM p.gender) AS g FROM dbo.ci_patients AS p",
      "SELECT rows, partition FROM dbo.ci_patients",
      "WITH chain (patient_id, lvl) AS (SELECT p.patient_id, 0 FROM dbo.ci_patients AS p UNION ALL SELECT c.patient_id, c.lvl + 1 FROM chain AS c WHERE c.lvl < 3) SELECT c.patient_id, c.lvl FROM chain AS c",
      "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM dbo.ci_visits AS a WHERE a.status = 'done')",
      "SELECT p.patient_id, ROW_NUMBER() OVER (ORDER BY p.birth_year) AS rn FROM dbo.ci_patients AS p ORDER BY rn",
    ];
    const alone = statements.map((sql) => guardSqlQuery(sql, clinic));
    expect(new Set(alone.map((answer) => (answer.ok ? "accepted" : answer.reason))).size).toBe(statements.length - 2);
    const { seen, skipped } = watching();
    const shown = statements.map((sql) => guardSqlQuery(sql, clinic));
    expect(shown).toEqual(alone);
    expect(skipped).toEqual([]);
    expect(seen.map(({ input }) => (input as { text: string }).text)).toEqual(statements);
    expect(seen.map(({ output }) => output)).toEqual(shown);
  });

  it("shows nothing to a hook that does not compare sql, and a hook that throws changes nothing", () => {
    const { seen } = watching(["route"]);
    expect(guardSqlQuery(SQL, policy)).toEqual(guardSqlQuery(SQL, { ...policy }));
    expect(seen).toEqual([]);
    const hook: ShadowHook = () => { throw new Error("the shadow broke"); };
    setShadowHook(hook);
    setShadowHook(Object.assign(hook, { wants: () => { throw new Error("so did wants"); } }));
    const result = guardSqlQuery(SQL, policy);
    expect(result.ok).toBe(true);
  });

  it("shows no call whose policy has a row filter of several parameters (SPEC-P34 P4 §3.2 F4), counts it skipped, and still answers", () => {
    const byDepartment: SqlGuardPolicy = { ...policy, objects: [{ ...policy.objects[0]!, rowFilter: { column: "TenantId", parameters: ["rf_tenant_0", "rf_tenant_1"] } }, policy.objects[1]!] };
    const alone = guardSqlQuery(SQL, byDepartment);
    expect(alone.ok).toBe(true);
    const { seen, skipped } = watching();
    expect(guardSqlQuery(SQL, byDepartment)).toEqual(alone);
    expect(seen).toEqual([]);
    expect(skipped).toEqual(["sql"]);
  });

  it("counts an input it cannot show as data as skipped, and still answers", () => {
    const { seen, skipped } = watching();
    expect(guardSqlQuery(" ", { maxRows: 1 } as unknown as SqlGuardPolicy)).toEqual({ ok: false, reason: "Send one SELECT statement." });
    expect(seen).toEqual([]);
    expect(skipped).toEqual(["sql"]);
  });
});

describe("the SQL guard in shadow with held secrets", () => {
  it("skips a statement holding a held secret in any T-SQL escaping, as held or folded back to it, and counts it", () => {
    holding(...HELD);
    const { seen, skipped } = watching();
    for (const sql of HOLDING_HELD) guardSqlQuery(sql, policy);
    expect(seen).toEqual([]);
    expect(skipped).toEqual(HOLDING_HELD.map(() => "sql"));
    for (const sql of NOT_HOLDING) guardSqlQuery(sql, policy);
    expect(seen.map(({ input }) => (input as { text: string }).text)).toEqual(NOT_HOLDING);
    expect(skipped).toHaveLength(HOLDING_HELD.length);
  });

  it("answers the same whether or not it skipped the shadow", () => {
    const statements = [...HOLDING_HELD, ...NOT_HOLDING];
    const alone = statements.map((sql) => guardSqlQuery(sql, policy));
    expect(alone.filter(({ ok }) => ok)).not.toHaveLength(0);
    holding(...HELD);
    watching();
    expect(statements.map((sql) => guardSqlQuery(sql, policy))).toEqual(alone);
  });
});

const withObject = (object: SqlGuardPolicy["objects"][number], parameters?: string[]): SqlGuardPolicy =>
  ({ ...policy, objects: [...policy.objects, object], ...(parameters ? { parameters } : {}) });

describe("the SQL guard in shadow with held secrets the port would derive", () => {
  it("skips a policy whose names hold a held secret as the port folds and joins them", () => {
    holding("zq7secret", "zq7.secret", "rf_zq7secret", "Zq7Mixed");
    const { seen, skipped } = watching();
    const holdingHeld: SqlGuardPolicy[] = [
      withObject({ name: "dbo.ZQ7SECRET", columns: ["x"] }),
      { ...policy, parameters: ["from", "ZQ7SECRET"] },
      withObject({ name: "dbo.Other", columns: ["y", "ZQ7SECRET"] }),
      withObject({ name: "[zq7].[secret]", columns: ["x"] }),
      withObject({ name: "zq7 .secret", columns: ["x"] }),
      withObject({ name: "ZQ7.Secret", columns: ["x"] }),
      withObject({ name: "dbo.Other", columns: ["y"], rowFilter: { column: "T", parameter: "RF_ZQ7SECRET" } }),
    ];
    for (const shown of holdingHeld) guardSqlQuery(SQL, shown);
    expect(seen).toEqual([]);
    expect(skipped).toHaveLength(holdingHeld.length);
    const notHolding: SqlGuardPolicy[] = [
      withObject({ name: "dbo.ZQ7SECRE", columns: ["ZQ7SECRE"] }),
      withObject({ name: "zq7 secret", columns: ["x"] }),
      withObject({ name: "dbo.ZQ7MIXED", columns: ["ZQ7MIXED"] }, ["from", "zq7mixed"]),
    ];
    for (const shown of notHolding) guardSqlQuery(SQL, shown);
    expect(seen.map(({ input }) => (input as { policy: unknown }).policy)).toEqual(notHolding.map((one) => JSON.parse(JSON.stringify(one))));
    expect(skipped).toHaveLength(holdingHeld.length);
  });

  it("skips a statement whose names the port joins, keys or folds into a held secret", () => {
    holding("Ops.Daily", "dbo.zq7view", "\u03bb\u03bf\u03b3\u03bf\u03c2", "cte:zq7c");
    const ops = withObject({ name: "ops.daily", columns: ["Day"] });
    const { seen, skipped } = watching();
    const holdingHeld: Array<[string, SqlGuardPolicy]> = [
      ["SELECT TOP (5) o.Day FROM [Ops].[Daily] AS o", ops],
      ["SELECT TOP (5) o.Day FROM Ops . Daily AS o", ops],
      ["SELECT TOP (5) o.Day FROM \"Ops\".\"Daily\" AS o", ops],
      ["SELECT TOP (5) o.Day FROM [Ops] .Daily AS o", ops],
      ["SELECT d.Day FROM ZQ7VIEW AS d", policy],
      ["SELECT d.Day FROM [ZQ7VIEW ] AS d", policy],
      ["SELECT \u039b\u039f\u0393\u039f\u03a3.Day FROM dbo.vw_DeliveryDaily AS d", policy],
      ["SELECT d.x.\u039b\u039f\u0393\u039f\u03a3.y FROM dbo.vw_DeliveryDaily AS d", policy],
      ["WITH ZQ7C AS (SELECT 1 AS k) SELECT z.k FROM zq7c AS z", policy],
    ];
    for (const [sql, shown] of holdingHeld) guardSqlQuery(sql, shown);
    expect(seen).toEqual([]);
    expect(skipped).toHaveLength(holdingHeld.length);
    const notHolding: Array<[string, SqlGuardPolicy]> = [
      ["SELECT TOP (5) o.Day FROM [Ops].[Dailies] AS o", ops],
      ["SELECT TOP (5) o.Day FROM [ops].[daily] AS o", ops],
      ["SELECT d.Day FROM other.ZQ7VIEW AS d", policy],
      ["SELECT \u039b\u039f\u0393\u039f\u03a3\u03a3.Day FROM dbo.vw_DeliveryDaily AS d", policy],
    ];
    for (const [sql, shown] of notHolding) guardSqlQuery(sql, shown);
    expect(seen.map(({ input }) => (input as { text: string }).text)).toEqual(notHolding.map(([sql]) => sql));
  });

  it("skips a held secret escaped past where the guard stops reading, and one as long as the mask", () => {
    holding("b]c-zq7", "q\"r-zq7", "zq'7ab");
    const { seen, skipped } = watching();
    const holdingHeld = [
      "SELECT [x]]y] FROM dbo.vw_DeliveryDaily WHERE # [b]]c-zq7]",
      "SELECT \"x\"\"y\" FROM dbo.vw_DeliveryDaily WHERE # \"q\"\"r-zq7\"",
      "SELECT 'it''s' AS a FROM dbo.vw_DeliveryDaily WHERE # [b]]c-zq7]",
      "SELECT 'it''s' AS a, [x]]y] FROM dbo.vw_DeliveryDaily WHERE # \"q\"\"r-zq7\"",
      "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'zq''7ab'",
    ];
    for (const sql of holdingHeld) guardSqlQuery(sql, policy);
    expect(seen).toEqual([]);
    expect(skipped).toHaveLength(holdingHeld.length);
  });
});

/** A Python app on a socket of its own that records each body it is sent and answers `reply`. */
async function fakeApp(reply: object = { match: true, differs: [] }) {
  const dir = mkdtempSync("/tmp/omb-sql-shadow-");
  const socketPath = join(dir, "app.sock");
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(`${req.url} ${Buffer.concat(chunks).toString("utf8")}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
  return { socketPath, bodies };
}

/** The app's sidecar as the shadow sees it, in `status`; one that starts is ready once `go` is called. */
function sidecar(socketPath: string, initial: PythonAppStatus = "ready") {
  let status = initial;
  let ready: (value: boolean) => void = () => {};
  return {
    sidecar: {
      status: () => status,
      socketPath: () => socketPath,
      signInternal: (claims: object) => `s1.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.mac`,
      whenReady: () => (status === "ready" ? Promise.resolve(true) : new Promise<boolean>((resolve) => { ready = resolve; })),
    },
    go: () => { status = "ready"; ready(true); },
  };
}

describe.runIf(process.platform !== "win32")("the SQL guard shadowed by the Python app", () => {
  it("sends the statement as data, never one a held secret is in, and logs no SQL", async () => {
    const { socketPath, bodies } = await fakeApp({ match: false, differs: ["sql"] });
    const lines: string[] = [];
    const shadow = createShadow({ sidecar: sidecar(socketPath).sidecar, libraries: ["sql"], log: (line) => lines.push(line) });
    setShadowHook(shadow.hook);
    const answer = guardSqlQuery(SQL, policy);
    await shadow.settled();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.startsWith("/internal/shadow/sql ")).toBe(true);
    expect(JSON.parse(bodies[0]!.slice("/internal/shadow/sql ".length))).toEqual({ input: { text: SQL, policy }, output: answer });

    cleanups.push(addHeldSecretScrubber((text) => text.replaceAll("Zq7-held-pass", "\u2022".repeat(6)), () => ({ generation: 1, holds: true, forms: ["Zq7-held-pass"] })));
    guardSqlQuery("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'Zq7-held-pass'", policy);
    guardSqlQuery("SELECT Day FROM dbo.vw_Zq7-held-pass", policy); // refused, and the reason names it
    await shadow.settled();
    expect(bodies).toHaveLength(1);
    expect(bodies.join("\n")).not.toContain("Zq7-held-pass");
    expect(shadow.counts().sql).toMatchObject({ compared: 1, differed: 1, skipped: 2, failed: 0, dropped: 0 });

    holding(...HELD);
    for (const sql of HOLDING_HELD) guardSqlQuery(sql, policy);
    await shadow.settled();
    expect(bodies).toHaveLength(1);
    expect(shadow.counts().sql).toMatchObject({ compared: 1, skipped: 2 + HOLDING_HELD.length, failed: 0, dropped: 0 });
    for (const sql of NOT_HOLDING) guardSqlQuery(sql, policy);
    await shadow.settled();
    // The shadow also keeps back a held value in another case, and one the statement builds from two literals.
    const respelled = NOT_HOLDING.slice(1, 5);
    const near = NOT_HOLDING.filter((sql) => !respelled.includes(sql));
    expect(bodies.slice(1).map((body) => (JSON.parse(body.slice("/internal/shadow/sql ".length)) as { input: { text: string } }).input.text).sort()).toEqual([...near].sort());
    expect(shadow.counts().sql).toMatchObject({ compared: 1 + near.length, skipped: 2 + HOLDING_HELD.length + respelled.length, failed: 0, dropped: 0 });
    const sent = bodies.join("\n");
    for (const value of HELD) {
      // As held, and in the case a fold of the guard gives it back from.
      const folding = [value === value.toLowerCase() ? value.toUpperCase() : "", value === value.toUpperCase() ? value.toLowerCase() : ""];
      for (const form of [value, ...folding.filter(Boolean)]) {
        for (const escaped of [form, form.replaceAll("'", "''"), form.replaceAll("]", "]]"), form.replaceAll("\"", "\"\""), JSON.stringify(form).slice(1, -1)]) {
          expect(sent, escaped).not.toContain(escaped);
        }
      }
    }
    expect(lines.join("\n")).toContain("python-app: shadow sql differed (sql; input ");
    expect(lines.join("\n")).not.toContain("SELECT");
    expect(lines.join("\n")).not.toContain("vw_DeliveryDaily");
  });
});

describe.runIf(process.platform !== "win32")("the SQL guard asking the shadow for room first", () => {
  it("makes no held check of a statement the shadow has no room for, and counts it dropped once", async () => {
    let scrubs = 0;
    cleanups.push(addHeldSecretScrubber((text) => { scrubs += 1; return text; }, () => ({ generation: 1, holds: false })));
    const alone = guardSqlQuery(SQL, policy);
    const asked: ShadowLibrary[] = [];
    const told: unknown[] = [];
    let shown = 0;
    const full: ShadowHook = () => { shown += 1; };
    full.wants = () => true;
    full.room = (library) => { asked.push(library); return false; };
    full.skipped = (library, reason) => { told.push([library, reason]); };
    setShadowHook(full);
    expect(guardSqlQuery(SQL, policy)).toEqual(alone);
    expect([asked, told, shown, scrubs]).toEqual([["sql"], [], 0, 0]);

    const { socketPath, bodies } = await fakeApp();
    const stopped = createShadow({ sidecar: sidecar(socketPath, "stopped").sidecar, libraries: ["sql"], log: () => {} });
    const busy = createShadow({ sidecar: sidecar(socketPath).sidecar, libraries: ["sql"], log: () => {}, maxInFlight: 0 });
    for (const shadow of [stopped, busy]) {
      setShadowHook(shadow.hook);
      expect(guardSqlQuery(SQL, policy)).toEqual(alone);
      await shadow.settled();
      expect(shadow.counts().sql).toEqual({ compared: 0, differed: 0, dropped: 1, failed: 0, skipped: 0 });
    }
    expect(scrubs).toBe(0);

    const app = sidecar(socketPath, "starting");
    const starting = createShadow({ sidecar: app.sidecar, libraries: ["sql"], log: () => {} });
    setShadowHook(starting.hook);
    for (let call = 0; call < 9; call += 1) expect(guardSqlQuery(SQL, policy)).toEqual(alone);
    expect(scrubs).toBe(0);
    app.go();
    await starting.settled();
    expect(scrubs).toBeGreaterThan(0);
    expect(bodies).toHaveLength(8);
    expect(starting.counts().sql).toEqual({ compared: 8, differed: 0, dropped: 1, failed: 0, skipped: 0 });
  });

  it("checks a statement queued while the app starts against a secret saved meanwhile, folded or in each T-SQL escape, as it was sent", async () => {
    const dir = mkdtempSync("/tmp/omb-sql-shadow-vault-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new VaultStore({ dataDir: dir });
    const held = new HeldSecrets(store);
    cleanups.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state()));
    const { socketPath, bodies } = await fakeApp();
    const app = sidecar(socketPath, "starting");
    const shadow = createShadow({ sidecar: app.sidecar, libraries: ["sql"], log: () => {} });
    const parameters = ["from", "ZQ7PARAM"];
    const saved = ["zq7folded", "it's-zq7", "br]ck-zq7", "qu\"te-zq7", "zq7param"];
    const holdingSaved: Array<[string, SqlGuardPolicy]> = [
      ["SELECT d.[ZQ7FOLDED] FROM dbo.vw_DeliveryDaily AS d", policy],
      ["SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s-zq7'", policy],
      ["SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = N'IT''S-ZQ7'", policy],
      ["SELECT d.[br]]ck-zq7] FROM dbo.vw_DeliveryDaily AS d", policy],
      ["SELECT d.\"qu\"\"te-zq7\" FROM dbo.vw_DeliveryDaily AS d", policy],
      [SQL, { ...policy, parameters }],
    ];
    const statements: Array<[string, SqlGuardPolicy]> = [...holdingSaved, [SQL, policy]];
    const alone = statements.map(([sql, shown]) => guardSqlQuery(sql, shown));
    setShadowHook(shadow.hook);
    expect(statements.map(([sql, shown]) => guardSqlQuery(sql, shown))).toEqual(alone);
    parameters[1] = "other";
    for (const [at, value] of saved.entries()) store.saveSecret({ name: `S${at}`, value, source: "card", bots: ["b"] });
    app.go();
    await shadow.settled();
    expect(bodies.map((body) => (JSON.parse(body.slice(body.indexOf(" ") + 1)) as { input: unknown }).input)).toEqual([{ text: SQL, policy }]);
    const sent = bodies.join("\n");
    for (const value of saved) {
      for (const form of [value, value.toUpperCase()]) {
        for (const escaped of [form, form.replaceAll("'", "''"), form.replaceAll("]", "]]"), form.replaceAll("\"", "\"\""), JSON.stringify(form).slice(1, -1)]) {
          expect(sent, escaped).not.toContain(escaped);
        }
      }
    }
    expect(shadow.counts().sql).toEqual({ compared: 1, differed: 0, dropped: 0, failed: 0, skipped: holdingSaved.length });
  });
});
