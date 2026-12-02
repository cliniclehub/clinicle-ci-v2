// The gate, pure (SPEC §B-3.6, §B-4 tests 10, 19, 20, 23, 24): what a clinic person session's permissions make of a
// declared route, the default for a route no rule declares, and the fail-closed answer when the tables cannot be read
// (S-8). The table here is a small declared one; T3 (equivalence.test.ts) runs the gate over every route sample.
import { describe, expect, it } from "vitest";

import type { PermissionKey } from "./catalog.ts";
import { personFacts, type PersonFacts } from "./facts.ts";
import { routeDecision } from "./gate.ts";
import { NO_GRANTS, resolveGrants, type GrantSource } from "./resolve.ts";
import type { RouteAccess } from "./routes.ts";
import type { StoredGrant } from "./store.ts";

const TABLE: readonly RouteAccess[] = [
  { methods: ["GET"], path: /^\/api\/auth\/session$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/bots$/, client: true, need: "bots.view" },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+$/, client: true, need: "bots.view", full: "bots.edit" },
  { methods: ["GET"], path: /^\/api\/admin-activity$/, need: "activity.view" },
  { methods: ["GET"], path: /^\/api\/teams$/, need: "departments.view" },
  { methods: ["GET"], path: /^\/api\/config\/ai$/, need: "settings-ai.view" },
  { methods: ["GET"], path: /^\/api\/access\/roles$/, need: "access.view" },
  { methods: ["GET"], path: /^\/api\/shared-computers$/, client: true, need: "self", feature: "sharedComputers" },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/export$/, need: "activity.view", content: true },
];

const facts = (id: string, appRole: PersonFacts["appRole"], more: Partial<PersonFacts> = {}): PersonFacts => ({
  ...personFacts({ id, email: `${id}@clinic.example`, role: appRole, status: "active" }, { ownerSet: true, heads: [], departments: ["Ops"], clinicRoles: [] }),
  ...more,
});
const ADMIN = facts("u_admin", "admin");
const OWNER = facts("u_owner", "owner");
const STAFF = facts("u_nurse", "staff");
const HEAD = facts("u_head", "staff", { heads: ["Ops"] });
const personal = (id: string, ...grants: StoredGrant[]): GrantSource => ({ grantsOf: (kind, subject) => (kind === "person" && subject === id ? grants : []) });
const allow = (key: PermissionKey): StoredGrant => ({ key, scope: "all", effect: "allow" });
const deny = (key: PermissionKey): StoredGrant => ({ key, scope: "all", effect: "deny" });
const decide = (who: PersonFacts, grants: GrantSource, method: string, path: string, features = {}) =>
  routeDecision(who, resolveGrants(who, grants), method, path, features, TABLE);
const allowed = (...scopes: string[]) => ({ kind: "allow", scopes });
const refused = (key: PermissionKey) => ({ kind: "refuse", status: 403, code: "permission_denied", key });

describe("routeDecision", () => {
  it("leaves every request that is not a clinic person session to today's rule (tests 10, 23)", () => {
    for (const path of ["/api/bots", "/api/admin-activity", "/api/no-such-route"]) expect(routeDecision(null, null, "GET", path, {}, TABLE)).toEqual({ kind: "legacy" });
  });

  it("elevates for a key held at all and refuses it narrower (test 19)", () => {
    expect(decide(STAFF, personal("u_nurse", allow("activity.view")), "GET", "/api/admin-activity")).toEqual(allowed("admin", "client"));
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/admin-activity")).toEqual(refused("activity.view"));
    expect(decide(HEAD, NO_GRANTS, "GET", "/api/teams")).toEqual(refused("departments.view"));
    expect(decide(STAFF, personal("u_nurse", allow("settings-ai.view")), "GET", "/api/config/ai")).toEqual(refused("settings-ai.view"));
  });

  it("refuses an admin a route whose key is unticked, and gives the client scope where only `full` is (test 20)", () => {
    expect(decide(ADMIN, personal("u_admin", deny("access.view")), "GET", "/api/access/roles")).toEqual(refused("access.view"));
    expect(decide(ADMIN, personal("u_admin", deny("bots.edit")), "PATCH", "/api/bots/x0")).toEqual(allowed("client"));
    expect(decide(ADMIN, NO_GRANTS, "PATCH", "/api/bots/x0")).toEqual(allowed("admin", "client"));
    // A department-scoped grant never elevates: a head holding bots.edit for Ops gets no admin scope.
    expect(decide(HEAD, NO_GRANTS, "PATCH", "/api/bots/x0")).toEqual(allowed("client"));
  });

  it("asks a client route's key at any scope, and gives `self` and key-only client routes the session's own scopes", () => {
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/bots")).toEqual(allowed("client"));
    expect(decide(STAFF, personal("u_nurse", deny("bots.view")), "GET", "/api/bots")).toEqual(refused("bots.view"));
    expect(decide(STAFF, personal("u_nurse", deny("bots.view")), "GET", "/api/auth/session")).toEqual(allowed("client"));
    expect(decide(ADMIN, NO_GRANTS, "GET", "/api/bots")).toEqual(allowed("admin", "client"));
  });

  it("never elevates on a conversation-content route: the session's own scopes (S-4)", () => {
    expect(decide(STAFF, personal("u_nurse", allow("activity.view")), "GET", "/api/threads/x0/export")).toEqual(allowed("client"));
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/threads/x0/export")).toEqual(refused("activity.view"));
    expect(decide(ADMIN, NO_GRANTS, "GET", "/api/threads/x0/export")).toEqual(allowed("admin", "client"));
  });

  it("sends a route no rule declares, or one whose feature is off, to the default key: Admin's", () => {
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/no-such-route")).toEqual(refused("system.unlisted"));
    expect(decide(ADMIN, NO_GRANTS, "GET", "/api/no-such-route")).toEqual(allowed("admin", "client"));
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/shared-computers")).toEqual(refused("system.unlisted"));
    expect(decide(STAFF, NO_GRANTS, "GET", "/api/shared-computers", { sharedComputers: true })).toEqual(allowed("client"));
  });

  it("answers 503 when the tables cannot be read, except to ownerAuthority (test 24)", () => {
    const unavailable = { kind: "refuse", status: 503, code: "access_unavailable" };
    expect(routeDecision(STAFF, null, "GET", "/api/auth/session", {}, TABLE)).toEqual(unavailable);
    expect(routeDecision(ADMIN, null, "GET", "/api/bots", {}, TABLE)).toEqual(unavailable);
    expect(routeDecision(OWNER, null, "GET", "/api/admin-activity", {}, TABLE)).toEqual(allowed("admin", "client"));
    expect(routeDecision(facts("u_admin", "admin", { ownerAuthority: true }), null, "GET", "/api/no-such-route", {}, TABLE)).toEqual(allowed("admin", "client"));
  });
});
