// Runs the Node server's own SQL guard (be/ai/server/agent-platform/sql-guard.ts) over the cases
// test_sql_guard_parity.py sends: each statement with its policy through guardSqlQuery, and each name through
// sqlObjectKey. Prints every answer as JSON.stringify writes it, or the class and message of what was thrown.
import { readFileSync } from "node:fs";

import { guardSqlQuery, sqlObjectKey, type SqlGuardPolicy } from "../../../ai/server/agent-platform/sql-guard.ts";

const request = JSON.parse(readFileSync(0, "utf8")) as { policies: SqlGuardPolicy[]; cases: [string, number][]; names: string[] };

const shown = (answer: () => unknown) => {
  try {
    return JSON.stringify(answer());
  } catch (error) {
    return `threw ${(error as Error).constructor.name}: ${(error as Error).message}`;
  }
};

process.stdout.write(JSON.stringify({
  answers: request.cases.map(([text, policy]) => shown(() => guardSqlQuery(text, request.policies[policy]!))),
  keys: request.names.map((name) => shown(() => sqlObjectKey(name))),
}));
