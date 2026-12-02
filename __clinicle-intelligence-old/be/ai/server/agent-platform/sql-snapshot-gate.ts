// Security invariant: a `sqlserver://` load is decided by the same grantsFor as the platform's own sql_query, for the
// person the server proved for that turn and the bot version pinned at the turn's first load. Only a published
// configuration with "Live SQL queries" on this very connection, and at least one approved view the person may read,
// lets anything through; the policy it returns is what the registry then copies, never more.
import type { SqlServerGate, SqlServerGrant, SqlServerTurn } from "../data/sqlserver.ts";
import type { Audit } from "./audit.ts";
import type { Authorizer } from "./authorization.ts";
import type { Principal } from "./principal.ts";
import type { Registry } from "./registry.ts";
import type { SqlPolicy } from "./sql-connectors.ts";

const HOW = "An admin grants it in Settings → Bot Builder: turn on Live SQL queries for this bot with this connection and its approved views, then publish.";

export function createSqlSnapshotGate(deps: {
  registry: Pick<Registry, "published">;
  authorizer: Pick<Authorizer, "evaluate">;
  audit: Pick<Audit, "record">;
  /** The person this turn acts for (host/agent-platform-host.ts `turnPrincipal`). */
  principal: (turn: SqlServerTurn) => Principal;
  /** S34-1: the host's rule on a copy of role-scoped data (host/conversation-data.ts), asked with the policy before the
   * copy: it marks the conversation, or gives the words of a refusal. */
  roleData?: (turn: SqlServerTurn, principal: Principal, policy: SqlPolicy) => string | null;
  now?: () => number;
}): SqlServerGate {
  const now = deps.now ?? Date.now;
  const pins = new Map<string, { botId: string; version: number; at: number }>();

  /** The version this turn's first load saw: a later publish never widens a running turn. */
  function pinned(turn: SqlServerTurn): number | null {
    const pin = pins.get(turn.generation);
    if (pin && pin.botId === turn.botId) return pin.version;
    const published = deps.registry.published(turn.botId);
    if (!published) return null;
    const cutoff = now() - 24 * 3_600_000;
    for (const [key, entry] of pins) if (entry.at < cutoff) pins.delete(key);
    while (pins.size >= 5_000) pins.delete(pins.keys().next().value!);
    pins.set(turn.generation, { botId: turn.botId, version: published.version, at: now() });
    return published.version;
  }

  return {
    authorize(connectorId, turn): SqlServerGrant {
      const principal = deps.principal(turn);
      const deny = (reason: string): SqlServerGrant => {
        deps.audit.record({ actor: principal, action: "sql.snapshot", targetKind: "bot", targetId: turn.botId, outcome: "denied", detail: { connector: connectorId, reason } });
        return { ok: false, reason };
      };
      const version = pinned(turn);
      if (version === null) return deny(`This bot has no published configuration, so it may not read SQL Server data. ${HOW}`);
      const { grants, view } = deps.authorizer.evaluate(principal, turn.botId, version);
      if (!grants) return deny(`${view.invoke.allowed ? "This bot may not read SQL Server data." : "The person this turn is for may not use this bot."} ${HOW}`);
      if (!grants.sql) {
        const why = view.capabilities.sqlExecution.allowed ? "" : view.capabilities.sqlExecution.reason ?? "";
        return deny(`This bot is not granted SQL Server data${why ? ` (${why.replace(/\.$/u, "")})` : ""}. ${HOW}`);
      }
      if (grants.sql.connectorId !== connectorId) return deny(`This bot is not granted this SQL Server connection. ${HOW}`);
      const refused = deps.roleData?.(turn, principal, grants.sql);
      if (refused) return deny(refused);
      return { ok: true, policy: grants.sql, principal };
    },
  };
}
