// A7: who may do what to whom (spec A§3.7), one case per cell of the matrix, plus the guards.
import { describe, expect, it } from "vitest";

import { assignRefusal, changeRefusal, createRefusal, resetRefusal, transferRefusal, type Actor } from "./people-rules.ts";
import type { PersonRole, PersonStatus } from "./people-store.ts";

const PLATFORM: Actor = { kind: "platform" };
const OWNER: Actor = { kind: "owner", id: "u_owner" };
const ADMIN: Actor = { kind: "admin", id: "u_admin", ownerless: false };
const OWNERLESS_ADMIN: Actor = { kind: "admin", id: "u_admin", ownerless: true };
const HEAD: Actor = { kind: "head", id: "u_head", heads: ["Nursing"] };
const STAFF: Actor = { kind: "staff", id: "u_staff" };
const LOCAL: Actor = { kind: "local" };
const CLI: Actor = { kind: "cli" };

const person = (id: string, role: PersonRole, status: PersonStatus = "active") => ({ id, role, status });
const staffRow = person("u_s2", "staff");
const adminRow = person("u_a2", "admin");
const ownerRow = person("u_owner", "owner");
const platformRow = person("u_plat", "platform");
const withOwner = { ownerSet: true, activeAdmins: 2 };
const codeOf = (refusal: { code: string } | null) => refusal?.code ?? null;

describe("creating a person", () => {
  it("staff: owner, admin and a head with their own departments; never the platform admin or staff", () => {
    expect(codeOf(createRefusal(PLATFORM, "staff", []))).toBe("admin_only");
    expect(codeOf(createRefusal(OWNER, "staff", []))).toBeNull();
    expect(codeOf(createRefusal(ADMIN, "staff", []))).toBeNull();
    expect(codeOf(createRefusal(HEAD, "staff", ["Nursing"]))).toBeNull();
    expect(codeOf(createRefusal(STAFF, "staff", []))).toBe("admin_only");
  });

  it("a head names at least one department, and only ones they head", () => {
    expect(codeOf(createRefusal(HEAD, "staff", []))).toBe("not_your_department");
    const elsewhere = createRefusal(HEAD, "staff", ["Nursing", "Front Desk"]);
    expect([elsewhere?.status, elsewhere?.code, elsewhere?.errorParams]).toEqual([403, "not_your_department", { department: "Front Desk" }]);
  });

  it("an admin account: the owner only (or an admin while there is no owner)", () => {
    expect(codeOf(createRefusal(PLATFORM, "admin", []))).toBe("admin_only");
    expect(codeOf(createRefusal(OWNER, "admin", []))).toBeNull();
    const admin = createRefusal(ADMIN, "admin", []);
    expect([admin?.status, admin?.code, admin?.errorKey]).toEqual([403, "owner_only", "serverError.people.ownerOnly"]);
    expect(codeOf(createRefusal(OWNERLESS_ADMIN, "admin", []))).toBeNull();
    expect(codeOf(createRefusal(HEAD, "admin", ["Nursing"]))).toBe("owner_only");
    expect(codeOf(createRefusal(STAFF, "admin", []))).toBe("admin_only");
  });

  it("never an owner or a platform admin, for anyone", () => {
    for (const actor of [PLATFORM, OWNER, ADMIN, OWNERLESS_ADMIN, HEAD, STAFF, LOCAL]) {
      for (const role of ["owner", "platform"] as const) {
        const refused = createRefusal(actor, role, []);
        expect([refused?.status, refused?.code], `${actor.kind} ${role}`).toEqual([400, "invalid_role"]);
      }
    }
  });

  it("the machine's owner on an unshared server and the command line act as the owner", () => {
    expect(codeOf(createRefusal(LOCAL, "admin", []))).toBeNull();
    expect(codeOf(createRefusal(CLI, "admin", []))).toBeNull();
  });
});

describe("changing a person", () => {
  it("rename: the owner anyone but the platform admin, an admin staff and themselves", () => {
    expect(codeOf(changeRefusal(PLATFORM, staffRow, { name: "x" }, withOwner))).toBe("admin_only");
    for (const target of [staffRow, adminRow, ownerRow]) expect(codeOf(changeRefusal(OWNER, target, { name: "x" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, staffRow, { name: "x" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, person("u_admin", "admin"), { name: "x" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, adminRow, { name: "x" }, withOwner))).toBe("owner_only");
    expect(codeOf(changeRefusal(ADMIN, ownerRow, { name: "x" }, withOwner))).toBe("owner_only");
    expect(codeOf(changeRefusal(HEAD, staffRow, { name: "x" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(STAFF, staffRow, { name: "x" }, withOwner))).toBe("admin_only");
  });

  it("staff <-> admin: the owner only", () => {
    expect(codeOf(changeRefusal(PLATFORM, staffRow, { role: "admin" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(OWNER, staffRow, { role: "admin" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(OWNER, adminRow, { role: "staff" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, staffRow, { role: "admin" }, withOwner))).toBe("owner_only");
    expect(codeOf(changeRefusal(ADMIN, adminRow, { role: "staff" }, withOwner))).toBe("owner_only");
    expect(codeOf(changeRefusal(HEAD, staffRow, { role: "admin" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(STAFF, staffRow, { role: "admin" }, withOwner))).toBe("admin_only");
  });

  it("disable or enable staff: owner and admins", () => {
    expect(codeOf(changeRefusal(PLATFORM, staffRow, { status: "disabled" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(OWNER, staffRow, { status: "disabled" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, staffRow, { status: "disabled" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, person("u_s3", "staff", "disabled"), { status: "active" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(HEAD, staffRow, { status: "disabled" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(STAFF, staffRow, { status: "disabled" }, withOwner))).toBe("admin_only");
  });

  it("disable or enable an admin: the owner only", () => {
    expect(codeOf(changeRefusal(PLATFORM, adminRow, { status: "disabled" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(OWNER, adminRow, { status: "disabled" }, withOwner))).toBeNull();
    expect(codeOf(changeRefusal(ADMIN, adminRow, { status: "disabled" }, withOwner))).toBe("owner_only");
    expect(codeOf(changeRefusal(HEAD, adminRow, { status: "disabled" }, withOwner))).toBe("admin_only");
    expect(codeOf(changeRefusal(STAFF, adminRow, { status: "disabled" }, withOwner))).toBe("admin_only");
  });

  it("the owner's role and status change only through a transfer", () => {
    for (const change of [{ role: "staff" as const }, { role: "admin" as const }, { status: "disabled" as const }]) {
      const refused = changeRefusal(OWNER, ownerRow, change, withOwner);
      expect([refused?.status, refused?.code], JSON.stringify(change)).toEqual([409, "owner_protected"]);
      expect(codeOf(changeRefusal(LOCAL, ownerRow, change, withOwner))).toBe("owner_protected");
    }
  });

  it("nobody demotes or disables themselves", () => {
    const self = person("u_admin", "admin");
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, self, { status: "disabled" }, { ownerSet: false, activeAdmins: 3 }))).toBe("self");
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, self, { role: "staff" }, { ownerSet: false, activeAdmins: 3 }))).toBe("self");
  });

  it("with no owner, the last active admin is never disabled or demoted", () => {
    const refused = changeRefusal(OWNERLESS_ADMIN, adminRow, { status: "disabled" }, { ownerSet: false, activeAdmins: 1 });
    expect([refused?.status, refused?.code]).toEqual([409, "last_admin"]);
    expect(codeOf(changeRefusal(LOCAL, adminRow, { role: "staff" }, { ownerSet: false, activeAdmins: 1 }))).toBe("last_admin");
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, adminRow, { status: "disabled" }, { ownerSet: false, activeAdmins: 2 }))).toBeNull();
    expect(codeOf(changeRefusal(OWNER, adminRow, { status: "disabled" }, { ownerSet: true, activeAdmins: 1 }))).toBeNull();
  });

  it("an ownerless admin acts as the owner", () => {
    const ownerless = { ownerSet: false, activeAdmins: 3 };
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, staffRow, { role: "admin" }, ownerless))).toBeNull();
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, adminRow, { status: "disabled" }, ownerless))).toBeNull();
    expect(codeOf(changeRefusal(OWNERLESS_ADMIN, adminRow, { name: "x" }, ownerless))).toBeNull();
  });

  it("a platform admin's row is never changed here", () => {
    for (const actor of [OWNER, ADMIN, LOCAL, PLATFORM]) expect(codeOf(changeRefusal(actor, platformRow, { name: "x" }, withOwner))).toBe("admin_only");
  });
});

describe("resetting a password", () => {
  it("staff: owner and admins", () => {
    expect(codeOf(resetRefusal(PLATFORM, staffRow))).toBe("owner_or_admin_only");
    expect(codeOf(resetRefusal(OWNER, staffRow))).toBeNull();
    expect(codeOf(resetRefusal(ADMIN, staffRow))).toBeNull();
    expect(codeOf(resetRefusal(HEAD, staffRow))).toBe("admin_only");
    expect(codeOf(resetRefusal(STAFF, staffRow))).toBe("admin_only");
  });

  it("an admin: the platform admin and the owner", () => {
    expect(codeOf(resetRefusal(PLATFORM, adminRow))).toBeNull();
    expect(codeOf(resetRefusal(OWNER, adminRow))).toBeNull();
    expect(codeOf(resetRefusal(ADMIN, adminRow))).toBe("owner_only");
    expect(codeOf(resetRefusal(OWNERLESS_ADMIN, adminRow))).toBeNull();
    expect(codeOf(resetRefusal(HEAD, adminRow))).toBe("admin_only");
    expect(codeOf(resetRefusal(STAFF, adminRow))).toBe("admin_only");
  });

  it("the owner: the platform admin only (the owner changes their own)", () => {
    expect(codeOf(resetRefusal(PLATFORM, ownerRow))).toBeNull();
    expect(codeOf(resetRefusal(OWNER, ownerRow))).toBe("self");
    expect(codeOf(resetRefusal(ADMIN, ownerRow))).toBe("owner_protected");
    expect(codeOf(resetRefusal(LOCAL, ownerRow))).toBe("owner_protected");
    expect(codeOf(resetRefusal(HEAD, ownerRow))).toBe("admin_only");
    expect(codeOf(resetRefusal(STAFF, ownerRow))).toBe("admin_only");
  });

  it("nobody resets their own here, and nobody a platform admin's", () => {
    expect(codeOf(resetRefusal(ADMIN, person("u_admin", "admin")))).toBe("self");
    for (const actor of [OWNER, ADMIN, PLATFORM]) expect(codeOf(resetRefusal(actor, platformRow))).toBe("admin_only");
  });
});

describe("handing over ownership", () => {
  it("transfer: the owner only, to an active admin", () => {
    expect(codeOf(transferRefusal(PLATFORM, adminRow, { ownerSet: true }))).toBe("owner_only");
    expect(codeOf(transferRefusal(OWNER, adminRow, { ownerSet: true }))).toBeNull();
    expect(codeOf(transferRefusal(ADMIN, adminRow, { ownerSet: true }))).toBe("owner_only");
    expect(codeOf(transferRefusal(HEAD, adminRow, { ownerSet: true }))).toBe("owner_only");
    expect(codeOf(transferRefusal(STAFF, adminRow, { ownerSet: true }))).toBe("owner_only");
    const toStaff = transferRefusal(OWNER, staffRow, { ownerSet: true });
    expect([toStaff?.status, toStaff?.code]).toEqual([409, "not_admin"]);
    expect(codeOf(transferRefusal(OWNER, person("u_a3", "admin", "disabled"), { ownerSet: true }))).toBe("not_admin");
  });

  it("with no owner yet, nobody in the app makes one by transfer (the ownerless admin acts as owner except here)", () => {
    expect(codeOf(transferRefusal(OWNERLESS_ADMIN, adminRow, { ownerSet: false }))).toBe("owner_only");
    expect(codeOf(transferRefusal(LOCAL, adminRow, { ownerSet: false }))).toBe("owner_only");
    expect(codeOf(transferRefusal(LOCAL, adminRow, { ownerSet: true }))).toBeNull();
  });

  it("assign: the platform admin only, to an active admin", () => {
    expect(codeOf(assignRefusal(PLATFORM, adminRow))).toBeNull();
    for (const actor of [OWNER, ADMIN, OWNERLESS_ADMIN, HEAD, STAFF, LOCAL]) {
      const refused = assignRefusal(actor, adminRow);
      expect([refused?.status, refused?.code], actor.kind).toEqual([403, "platform_only"]);
    }
    expect(codeOf(assignRefusal(PLATFORM, staffRow))).toBe("not_admin");
    expect(codeOf(assignRefusal(PLATFORM, person("u_a3", "admin", "disabled")))).toBe("not_admin");
  });
});
