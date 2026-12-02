// SPEC-P6 D §4 tests 10, 11, 12 and the pure halves of 16, 17, 23 and 24: what can be handed over, how a time arrives, the
// order of the create refusals, who may end a hand-over early, and the state a list shows.
import { describe, expect, it } from "vitest";

import type { PersonRole } from "../people-store.ts";
import { PERMISSIONS } from "./catalog.ts";
import type { DelegationRow } from "./delegation-store.ts";
import { CLOCK_SKEW_MS, createRefusal, DAY_MS, DELEGABLE_KEYS, NOT_DELEGABLE, parseInstant, revokeRefusal, stateOf } from "./delegations.ts";
import { personFacts } from "./facts.ts";
import { NO_GRANTS, resolveGrants, type GrantSource } from "./resolve.ts";

const NOW = Date.parse("2026-12-01T08:00:00Z");
const held = (id: string, role: PersonRole, grants: GrantSource = NO_GRANTS) =>
  resolveGrants(personFacts({ id, email: `${id}@clinic.example`, role, status: "active" }, { ownerSet: true, heads: [], departments: [], clinicRoles: [] }), grants);
const owner = held("u_owner", "owner"), admin = held("u_admin", "admin"), staff = held("u_staff", "staff");
const ok: Parameters<typeof createRefusal>[0] = { me: admin, heldByDelegation: false, key: "departments.approve", delegate: { id: "u_bob", role: "staff", status: "active" },
  startsAt: NOW, endsAt: NOW + DAY_MS, now: NOW, maxDays: 30 };
const code = (input: Partial<typeof ok>) => createRefusal({ ...ok, ...input });
const row = (more: Partial<DelegationRow> = {}): DelegationRow => ({ id: "dl_aaaaaaaaaaaaaaaa", key: "departments.approve", delegatorId: "u_admin", delegateId: "u_staff",
  startsAt: NOW, endsAt: NOW + DAY_MS, createdAt: NOW, revokedAt: null, revokedBy: null, ...more });

describe("SPEC-P6 D: the hand-over rules", () => {
  it("10: hands over only approve keys a non-admin may hold, and names why every other approve key is not delegable", () => {
    const approve = [...PERMISSIONS.values()].filter((def) => def.action === "approve");
    for (const key of DELEGABLE_KEYS) {
      expect(approve.find((def) => def.key === key), key).toMatchObject({ key });
      expect(PERMISSIONS.get(key)).not.toHaveProperty("ownerOnly");
      expect(PERMISSIONS.get(key)).not.toHaveProperty("adminsOnly");
      expect(PERMISSIONS.get(key)).not.toHaveProperty("hidden");
    }
    expect(Object.keys(NOT_DELEGABLE).sort()).toEqual(approve.map((def) => def.key).filter((key) => !(DELEGABLE_KEYS as readonly string[]).includes(key)).sort());
    expect(NOT_DELEGABLE).toEqual({ "bots.approve": "no_single_decision_point", "bot-tools.approve": "admins_only", "data-sources.approve": "admins_only",
      "settings-builder.approve": "admins_only" });
  });

  it("11: reads an instant only with Z or an offset", () => {
    expect(parseInstant("2026-12-01T08:00:00Z")).toBe(NOW);
    expect(parseInstant("2026-12-01T11:00:00+03:00")).toBe(parseInstant("2026-12-01T08:00Z"));
    expect(parseInstant("2026-12-01T08:00:00.500Z")).toBe(NOW + 500);
    for (const value of ["2026-12-01T08:00", "2026-12-01", "", NOW, null, "2026-13-01T00:00Z", "2026-02-30T00:00Z", "2026-12-01T24:00Z", " 2026-12-01T08:00Z"]) {
      expect([value, parseInstant(value)]).toEqual([value, null]);
    }
  });

  it("12: refuses a create in order: key, self, own hold, delegate, window, length", () => {
    expect(code({})).toBeNull();
    expect(code({ key: "bots.approve" })).toEqual({ status: 400, code: "delegation_key" });
    expect(code({ key: "nope", delegate: undefined, startsAt: null })).toEqual({ status: 400, code: "delegation_key" });
    expect(code({ delegate: { id: "u_admin", role: "admin", status: "active" } })).toEqual({ status: 400, code: "delegation_self" });
    expect(code({ me: staff })).toEqual({ status: 403, code: "delegation_not_held" });
    expect(code({ me: staff, heldByDelegation: true })).toEqual({ status: 403, code: "delegation_chain" });
    expect(code({ delegate: undefined })).toEqual({ status: 404, code: "person_not_found" });
    expect(code({ delegate: { id: "u_support", role: "platform", status: "active" } }), "the platform account is never a delegate (24)").toEqual({ status: 404, code: "person_not_found" });
    expect(code({ delegate: { id: "u_bob", role: "staff", status: "disabled" } })).toEqual({ status: 409, code: "delegate_inactive" });
    const time = { status: 400, code: "delegation_time" };
    expect(code({ startsAt: null })).toEqual(time);
    expect(code({ endsAt: null })).toEqual(time);
    expect(code({ startsAt: NOW - CLOCK_SKEW_MS - 1_000 }), "61 s in the past").toEqual(time);
    expect(code({ startsAt: NOW - CLOCK_SKEW_MS }), "60 s in the past: a browser clock a little behind").toBeNull();
    expect(code({ endsAt: NOW })).toEqual(time);
    expect(code({ startsAt: NOW + 2 * DAY_MS, endsAt: NOW + DAY_MS })).toEqual(time);
    expect(code({ startsAt: NOW - 30_000, endsAt: NOW - 1 })).toEqual(time);
    expect(code({ endsAt: NOW + 30 * DAY_MS })).toBeNull();
    expect(code({ endsAt: NOW + 30 * DAY_MS + 1 })).toEqual({ status: 400, code: "delegation_too_long", params: { max: "30" } });
    expect(code({ maxDays: 7, endsAt: NOW + 7 * DAY_MS + 1 })).toEqual({ status: 400, code: "delegation_too_long", params: { max: "7" } });
    expect(code({ me: owner, delegate: { id: "u_admin", role: "admin", status: "active" } }), "the owner hands over too").toBeNull();
  });

  it("23: ends early for the delegator, the delegate and whoever holds access.edit at all; an owner's only for the owner or the delegate", () => {
    const revoke = (me: typeof admin, more: Partial<DelegationRow> = {}, delegatorRole: PersonRole = "admin") => revokeRefusal({ row: row(more), me, delegatorRole, now: NOW });
    const admin2 = held("u_admin2", "admin"), other = held("u_other", "staff");
    expect(revoke(admin)).toEqual({ by: "delegator" });
    expect(revoke(staff)).toEqual({ by: "delegate" });
    expect(revoke(admin2)).toEqual({ by: "admin" });
    expect(revoke(owner)).toEqual({ by: "admin" });
    expect(revoke(other)).toEqual({ refused: { status: 403, code: "access_forbidden" } });
    const editor = held("u_editor", "staff", { grantsOf: (kind, id) => (kind === "person" && id === "u_editor" ? [{ key: "access.edit", scope: "all", effect: "allow" }] : []) });
    expect(revoke(editor), "access.edit at all, by their own permissions").toEqual({ by: "admin" });
    const fromOwner = { delegatorId: "u_owner" };
    expect(revoke(admin2, fromOwner, "owner")).toEqual({ refused: { status: 403, code: "delegation_owner" } });
    expect(revoke(staff, fromOwner, "owner")).toEqual({ by: "delegate" });
    expect(revoke(owner, fromOwner, "owner")).toEqual({ by: "delegator" });
    expect(revoke(admin, { revokedAt: NOW - 1, revokedBy: "u_admin" })).toEqual({ refused: { status: 409, code: "delegation_ended" } });
    expect(revoke(staff, { endsAt: NOW })).toEqual({ refused: { status: 409, code: "delegation_ended" } });
    expect(revoke(other, { endsAt: NOW }), "a stranger learns nothing of it").toEqual({ refused: { status: 403, code: "access_forbidden" } });
  });

  it("16: lists a row as upcoming before it starts, paused while its delegator does not hold the key, else active", () => {
    expect(stateOf(row({ startsAt: NOW + 1 }), NOW, true)).toBe("upcoming");
    expect(stateOf(row(), NOW, true)).toBe("active");
    expect(stateOf(row(), NOW, false)).toBe("paused");
    expect(stateOf(row({ startsAt: NOW + 1 }), NOW, false)).toBe("paused");
  });
});
