// T3 (SPEC §D-3.3 layers 1 and 5, §D-4): over every route sample × actor × context, the frozen oracle's gate and the new
// pure gate (routeDecision on the seeds, no I/O) give the same answer. A credential that is not a clinic person session
// takes today's path unchanged (R6, S-9); a person session gets the scopes, or the refusal, today's rule gives, and
// through resolveRequestAuth's access hook the refusal's body word for word (S-11).
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import { PERSON_SESSION_PREFIX, scopesOf } from "../people-store.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { ACTORS, CONTEXTS, type GridActor } from "../testing/permissions-legacy/actors.ts";
import { routeSamples } from "../testing/permissions-legacy/route-samples.ts";
import { legacyGate, type LegacyDecision } from "../testing/permissions-legacy/scope.ts";
import { personFacts, type PersonFacts } from "./facts.ts";
import { routeDecision, type RouteDecision } from "./gate.ts";
import { NO_GRANTS, resolveGrants } from "./resolve.ts";

/** Rows where today and now may differ, each tied to a decision (G2: decision 11, G4: decision 9). G2 is a handler check
 * (host/bot-access-gate.ts), so the gate has none of it. G4's department requests are new client routes: a head reaches
 * the list and their own withdrawal; whoever the gate refuses there is told the edit's words, since today has no such
 * route to keep the words of (S-11: a row whose answer is the same and whose body is not). */
const G4_REQUESTS = ["GET /api/access/requests", "DELETE /api/access/requests/x0", "POST /api/access/requests/x0/approve", "POST /api/access/requests/x0/deny"];
const G4_DECISION = "decision 9, G4: a head's department addition becomes a pending request";
/** The permission editor's routes (step 6) are new client routes as well, with no today either: everyone signed in reads the
 * catalog and their own permissions; on the rest, which need access.*, staff and heads are refused in the edit's words. */
const EDITOR_OWN = ["GET /api/access/catalog", "GET /api/access/me"];
const EDITOR = [...EDITOR_OWN, ...["GET", "PATCH"].map((method) => `${method} /api/access/people/u_${"a".repeat(16)}`), "POST /api/access/people/bulk",
  "GET /api/access/roles", "POST /api/access/roles", ...["GET", "PATCH", "DELETE"].map((method) => `${method} /api/access/roles/x0`),
  "GET /api/access/roles/x0/people", "GET /api/access/roles/x0/history"];
const EDITOR_DECISION = "PLAN C5: the permission editor's routes are new (§B-3.11 A1 to A12)";
/** The approval hand-over's routes (SPEC-P6 D §3.6) are new client routes, with no today: every signed-in person reaches them and the
 * handler weighs who may do what (the owner alone sets the limit), so a head and staff, whom today refuses, are let in. */
const DELEGATIONS = ["GET /api/access/delegations", "POST /api/access/delegations", "PUT /api/access/delegations/limit", `POST /api/access/delegations/dl_${"a".repeat(16)}/revoke`];
const DELEGATION_DECISION = "decision 2 (2026-11-30): approval hand-over";
/** The support log is the owner's (SPEC-P34 P3 §3.2, owner-support-log.view, owner-only): an admin under an owner, who reached
 * every unlisted route today, is refused it. The route is new, so there is no today to keep. */
const SUPPORT_LOG_DECISION = "SPEC-P34 P3 S34-7: the support log is the owner's alone";
const EQUIVALENCE_EXCEPTIONS: ReadonlyArray<{ sample: string; actor: string; legacy: string; now: string; decision: string }> = [
  ...G4_REQUESTS.slice(0, 2).map((sample) => ({ sample, actor: "head of Ops", legacy: "refuse 403", now: "allow client", decision: G4_DECISION })),
  ...G4_REQUESTS.slice(2).map((sample) => ({ sample, actor: "head of Ops", legacy: "refuse 403", now: "refuse 403", decision: G4_DECISION })),
  ...["staff in Ops", "staff in a locked department"].flatMap((actor) => G4_REQUESTS.map((sample) => ({ sample, actor, legacy: "refuse 403", now: "refuse 403", decision: G4_DECISION }))),
  ...["head of Ops", "staff in Ops", "staff in a locked department"].flatMap((actor) => EDITOR.map((sample) => ({ sample, actor, legacy: "refuse 403",
    now: EDITOR_OWN.includes(sample) ? "allow client" : "refuse 403", decision: EDITOR_DECISION }))),
  ...["head of Ops", "staff in Ops", "staff in a locked department"].flatMap((actor) => DELEGATIONS.map((sample) => ({ sample, actor, legacy: "refuse 403", now: "allow client", decision: DELEGATION_DECISION }))),
  ...["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => ({ sample: `${method} /api/support-log`, actor: "admin", legacy: "allow admin+client", now: "refuse 403", decision: SUPPORT_LOG_DECISION })),
];
const excepted = (sample: string, actor: string) => EQUIVALENCE_EXCEPTIONS.some((row) => row.sample === sample && row.actor === actor);

/** S-9: only a person session with a row whose role is owner, admin or staff has facts; everyone else is null. */
function factsOf(actor: GridActor): PersonFacts | null {
  const person = actor.credential === "person" ? actor.person : null;
  if (!person || person.appRole === "platform") return null;
  return personFacts({ id: `u_${actor.name.replaceAll(" ", "-")}`, email: person.email, role: person.appRole, status: "active" },
    { ownerSet: actor.ownerSet, heads: person.heads, departments: person.departments, clinicRoles: [] });
}

const today = (decision: LegacyDecision) => (decision.allow ? `allow ${decision.scopes.join("+")}` : `refuse ${decision.status}`);
const now = (decision: RouteDecision) => (decision.kind === "allow" ? `allow ${decision.scopes.join("+")}` : decision.kind === "refuse" ? `refuse ${decision.status}` : "legacy");

describe("T3: the gate on the seeds equals the oracle", () => {
  const samples = routeSamples();

  it("builds today's facts for each person of the grid, and none for anyone else", () => {
    for (const actor of ACTORS) {
      const facts = factsOf(actor);
      const person = actor.credential === "person" && actor.person && actor.person.appRole !== "platform";
      expect(facts === null, actor.name).toBe(!person);
      if (facts) expect([facts.ownerAuthority, scopesOf(facts.appRole)], actor.name).toEqual([actor.ownerAuthority, actor.scopes]);
    }
  });

  it("on every sample × actor × context", () => {
    const differ: string[] = [];
    let compared = 0;
    for (const actor of ACTORS) {
      const facts = factsOf(actor);
      const resolved = facts && resolveGrants(facts, NO_GRANTS);
      for (const context of CONTEXTS) {
        for (const { method, path } of samples) {
          const decision = routeDecision(facts, resolved, method, path, context.features);
          const legacy = today(legacyGate(actor, method, path, context));
          const answer = facts ? now(decision) : decision.kind === "legacy" ? legacy : now(decision);
          compared += 1;
          if (answer === legacy) continue;
          const sample = `${method} ${path}`;
          if (EQUIVALENCE_EXCEPTIONS.some((row) => row.sample === sample && row.actor === actor.name && row.legacy === legacy && row.now === answer)) continue;
          differ.push(`${actor.name} ${sample} ${JSON.stringify(context)}: today ${legacy}, now ${answer}`);
        }
      }
    }
    expect(differ).toEqual([]);
    expect(compared).toBe(ACTORS.length * CONTEXTS.length * samples.length);
  });

  it("through resolveRequestAuth, gives each person session today's scopes or today's refusal body (S-11, test 24b)", () => {
    const differ: string[] = [];
    let asked = 0;
    for (const actor of ACTORS) {
      const facts = factsOf(actor);
      if (!facts) continue;
      const resolved = resolveGrants(facts, NO_GRANTS);
      const session: SessionRecord = { id: "s-1", tokenHash: "0".repeat(64), label: actor.name, scopes: [...actor.scopes], createdAt: 0, lastSeenAt: 0,
        expiresAt: Number.MAX_SAFE_INTEGER, userId: `${PERSON_SESSION_PREFIX}${facts.id}`, email: facts.email };
      const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
      for (const context of CONTEXTS) {
        for (const { method, path } of samples) {
          const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_equivalence" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
          const { auth, ...refusal } = resolveRequestAuth(req, {
            sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"), features: context.features,
            clinic: context.clinicShared, access: (_session, m, p, features) => (asked += 1, routeDecision(facts, resolved, m, p, features)),
          });
          const got = JSON.stringify(auth ? { allow: true, scopes: auth.scopes } : { allow: false, ...refusal });
          const want = JSON.stringify(legacyGate(actor, method, path, context));
          if (got !== want && !excepted(`${method} ${path}`, actor.name)) differ.push(`${actor.name} ${method} ${path} ${JSON.stringify(context)}: ${got} != ${want}`);
        }
      }
    }
    expect(differ).toEqual([]);
    expect(asked).toBeGreaterThan(0);
  });
});
