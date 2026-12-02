// A SQL Server database made for one test run and dropped after it: the synthetic latch history in a table, the view the
// engine is pointed at, and a login that may only SELECT from that view. The admin login given to this file is used for
// that set-up, for tearing it down and for hand-written SQL that answers are checked against. The engine never sees it.
import { randomBytes } from "node:crypto";

import { Connection, Request } from "tedious";

import type { SqlConnection } from "../sql-connectors.ts";
import { LATCH_ROWS } from "./semantic.testkit.ts";

export interface SqlServerAdmin { host: string; port: number; adminUser: string; adminPassword: string }

export async function createLatchDatabase(target: SqlServerAdmin, tag: string, rows: unknown[][] = LATCH_ROWS) {
  if (!/^[a-z0-9]{4,16}$/u.test(tag)) throw new Error("The tag names a database: lower-case letters and digits only.");
  const database = `LatchIT_${tag}`;
  const reader = `latch_reader_${tag}`;
  const readerPassword = `Rd-${randomBytes(12).toString("hex")}`;

  /** One batch as the admin login. */
  function admin(sql: string, db = "master"): Promise<unknown[][]> {
    return new Promise((resolve, reject) => {
      const connection = new Connection({
        server: target.host, authentication: { type: "default", options: { userName: target.adminUser, password: target.adminPassword } },
        options: { port: target.port, database: db, encrypt: true, trustServerCertificate: true, rowCollectionOnRequestCompletion: true, requestTimeout: 60_000 },
      });
      connection.connect((failed) => {
        if (failed) return reject(failed);
        connection.execSqlBatch(new Request(sql, (error, _count, found) => {
          connection.close();
          if (error) reject(error); else resolve((found as Array<Array<{ value: unknown }>>).map((row) => row.map(({ value }) => value)));
        }));
      });
    });
  }

  await admin(`CREATE DATABASE [${database}]`);
  await admin(`CREATE TABLE dbo.LatchHistory (EventID bigint NOT NULL PRIMARY KEY, LatchID int NOT NULL, EventTime datetime2(0) NOT NULL, State int NOT NULL, Site nvarchar(20) NOT NULL);
    INSERT INTO dbo.LatchHistory (EventID, LatchID, EventTime, State, Site) VALUES ${rows.map(([id, latch, at, state, site]) => `(${Number(id)}, ${Number(latch)}, '${String(at).replace(/[^0-9: -]/gu, "")}', ${Number(state)}, N'${String(site).replace(/[^A-Za-z0-9 ]/gu, "")}')`).join(", ")};`, database);
  await admin("CREATE VIEW dbo.vw_LatchHistory AS SELECT EventID, LatchID, EventTime, State, Site FROM dbo.LatchHistory", database);
  await admin(`EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'One reading of one latch', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'VIEW', @level1name = N'vw_LatchHistory';
    EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'The latch the reading belongs to', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'VIEW', @level1name = N'vw_LatchHistory', @level2type = N'COLUMN', @level2name = N'LatchID';`, database);
  await admin(`CREATE LOGIN [${reader}] WITH PASSWORD = '${readerPassword}', CHECK_POLICY = OFF`);
  await admin(`CREATE USER [${reader}] FOR LOGIN [${reader}]; GRANT SELECT ON dbo.vw_LatchHistory TO [${reader}];`, database);

  return {
    database, reader, readerPassword,
    /** A batch as the admin login, in the test database. */
    admin: (sql: string) => admin(sql, database),
    /** How the engine signs in: the read-only login, through the production driver. */
    connection: (): SqlConnection => ({ host: target.host, port: target.port, database, username: reader, password: readerPassword, encrypt: true, trustServerCertificate: true }),
    async drop() {
      await admin(`IF DB_ID(N'${database}') IS NOT NULL BEGIN ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]; END`).catch(() => undefined);
      await admin(`IF SUSER_ID(N'${reader}') IS NOT NULL DROP LOGIN [${reader}]`).catch(() => undefined);
    },
  };
}

export type LatchDatabase = Awaited<ReturnType<typeof createLatchDatabase>>;
