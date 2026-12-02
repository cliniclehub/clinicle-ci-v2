// T5, owner sites (SPEC §B-3.7 items 8 and 9, §D-3.3 layer 2, §D-3.4 step 5a): every ownerOrAdmin and ownerAuthority site
// of the frozen list now asks allows(auth, key, item, legacy), or is kept with its reason. On the seeds, each converted site
// answers every actor of the grid exactly as the oracle does; a credential that is not a clinic person session, and every
// session off a clinic, gets the legacy expression (S-8, S-9). An edit is what changes an answer.
import type { IncomingMessage } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import { allows, ownerOrAdmin, resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ACTORS, type GridActor } from "../testing/permissions-legacy/actors.ts";
import { OWNER_SITES, type OwnerSite } from "../testing/permissions-legacy/owner-sites.ts";
import { permission, type PermissionKey } from "./catalog.ts";
import { PLATFORM_GRANTS } from "./platform.ts";

/** Per site of the oracle (`file:line`): the key it now asks (`at`: the file the call is in, when another file passes the
 * check on), or why it keeps today's expression. */
const SITES: Readonly<Record<string, { key: PermissionKey; at?: string } | { kept: string }>> = {
  "host/agent-platform-host.ts:243": { key: "data-sources.edit" },
  "host/brief.ts:548": { key: "bots.approve" },
  "host/helper-suggestion.ts:86": { key: "settings-ai.edit" },
  "host/phones.ts:79": { kept: "whose phones these are: the desktop owner's, offered only off a shared server" },
  "host/phones.ts:144": { key: "settings-desktops.edit" },
  "host/phones.ts:160": { kept: "whose routine it is for the desktop owner's phones: authorship, not a permission" },
  "index.ts:3107": { kept: "passes the check on to host/phones.ts, whose sites are listed there" },
  "index.ts:12855": { key: "activity.view" },
  "index.ts:12857": { kept: "whose arrival it is (the brief's person): identity, not a permission" },
  "index.ts:15305": { kept: "whose phones a new routine keeps: authorship, not a permission" },
  "index.ts:15314": { kept: "whose run it is for the owner's phones: authorship, not a permission" },
  "routes/access-map.ts:34": { key: "access-map.view" },
  "routes/agent-platform.ts:72": { kept: "R10: isPlatformAdmin, Python's signed isAdmin, keeps its formula (post-gate admin scope and Principal.admin)" },
  "routes/bot-knowledge.ts:182": { key: "knowledge.edit" },
  "routes/bot-knowledge.ts:183": { key: "knowledge.use" },
  "routes/bot-knowledge.ts:184": { key: "knowledge.edit" },
  "routes/clinic-conversations.ts:29": { key: "activity.view", at: "index.ts" },
  "routes/data-room.ts:14": { key: "data-sources.view" },
  "routes/group-managers.ts:40": { key: "access-map.view" },
  "routes/instances.ts:128": { key: "settings-ai.view" },
  "routes/instances.ts:138": { key: "settings-ai.view" },
  "routes/notifications.ts:36": { key: "activity.view" },
  "routes/setup-request.ts:44": { key: "bots.approve" },
  "routes/sqlserver-connections.ts:97": { key: "data-sources.view" },
  "routes/tasks.ts:297": { key: "bots.edit" },
  "routes/team-roles.ts:90": { key: "departments.edit" },
  "host/people-host.ts:408": { key: "owner-ownership.edit" },
  "host/people-host.ts:433": { key: "owner-clinic-rules.edit" },
  "index.ts:12512": { key: "owner-backups.export" },
  "index.ts:12543": { key: "owner-backups.view" },
  "index.ts:13442": { key: "owner-ownership.edit" },
};

const SERVER = fileURLToPath(new URL("../", import.meta.url));
const nameOf = (site: OwnerSite) => `${site.file}:${site.line}`;
const converted = OWNER_SITES.flatMap((site) => {
  const entry = SITES[nameOf(site)];
  return entry && "key" in entry ? [{ site, key: entry.key, at: entry.at ?? site.file }] : [];
});

/** The oracle's answer: the frozen check, on the actor's facts at the phase base. */
function oracle(check: OwnerSite["check"], actor: GridActor): boolean {
  if (check === "ownerAuthority") return actor.ownerAuthority;
  if (check === "ownerOrAdminRole") return actor.role === "owner" || actor.role === "admin";
  if (actor.credential === "loopback" || actor.credential === "cli") return true;
  return actor.credential !== "service" && actor.scopes.includes("admin");
}

let dir: string;
let stores: PeopleStore[];
const ownedHost = { current: null as unknown as PeopleHost };
const ownerlessHost = { current: null as unknown as PeopleHost };
const rows = new Map<string, Person>();

function hostWith(people: PeopleStore, excluded = false) {
  const persons = ACTORS.flatMap((actor) => (actor.person ? [actor.person] : []));
  return createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => excluded, tripwire: false,
    roles: () => ({
      departmentsOf: (email) => persons.find((one) => one.email === email)?.departments.slice() ?? [],
      departmentsManagedBy: (email) => persons.find((one) => one.email === email)?.heads.slice() ?? [],
      isManager: () => false,
    }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-owner-sites-"));
  const owned = createPeopleStore(join(dir, `owned-${PEOPLE_FILE}`), { now: () => 1_000 });
  const ownerless = createPeopleStore(join(dir, `ownerless-${PEOPLE_FILE}`), { now: () => 1_000 });
  stores = [owned, ownerless];
  rows.clear();
  for (const actor of ACTORS) {
    if (actor.credential !== "person" || !actor.person) continue;
    const people = actor.ownerSet ? owned : ownerless;
    if (!people.byEmail(actor.person.email)) people.create({ email: actor.person.email, role: actor.person.appRole });
    rows.set(actor.name, people.byEmail(actor.person.email)!);
  }
  for (const people of stores) people.setMeta("migrated_at", "1");
  ownedHost.current = hostWith(owned);
  ownerlessHost.current = hostWith(ownerless);
});
afterEach(async () => {
  for (const people of stores) people.close();
  await removeTempDir(dir);
});

const sessionOf = (actor: GridActor, more: Partial<SessionRecord> = {}): SessionRecord => {
  const row = rows.get(actor.name);
  const email = row?.email ?? (actor.credential === "person" ? "gone@clinic.example" : undefined);
  return {
    id: `s-${actor.name.replaceAll(" ", "-")}`, tokenHash: "0".repeat(64), label: actor.name, scopes: [...actor.scopes], createdAt: 0, lastSeenAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER, ...(email ? { email, userId: `${PERSON_SESSION_PREFIX}${row?.id ?? "u_gone000000000000"}` } : {}), ...more,
  };
};

/** The actor's auth as a handler at `route` sees it, through the gate; null when the gate refuses (T3 covers that). */
function authAt(host: PeopleHost, actor: GridActor, route: OwnerSite["route"]): RequestAuth | null {
  if (actor.credential === "loopback" || actor.credential === "cli") return { kind: "loopback", scopes: ["admin", "client"] };
  if (actor.credential === "service") return { kind: "loopback", scopes: ["client"], trust: "service" };
  const nurse = ACTORS.find((one) => one.name === "staff in Ops")!;
  const session = actor.credential === "paired" ? { ...sessionOf(actor), email: undefined, userId: undefined }
    : actor.credential === "script" ? sessionOf(nurse, { token: true, scopes: [...actor.scopes] })
    : actor.credential === "move-in" ? sessionOf(nurse, { moveIn: "x0", scopes: [...actor.scopes] })
    : sessionOf(actor);
  const { method, path } = route ?? { method: "GET", path: "/api/auth/session" };
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_owner_sites" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, {
    sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: host.routeAccess, allows: host.allows,
  }).auth;
}

/** The site's legacy expression, live. */
function legacyOf(host: PeopleHost, check: OwnerSite["check"], auth: RequestAuth): () => boolean {
  if (check === "ownerAuthority") return () => host.ownerAuthority(auth);
  if (check === "ownerOrAdminRole") return () => ["owner", "admin"].includes(host.roleOf(auth));
  return () => ownerOrAdmin(auth);
}

describe("T5: the owner sites", () => {
  it("names every site of the oracle once: the key it asks, or why it keeps today's check", () => {
    expect(Object.keys(SITES).sort()).toEqual(OWNER_SITES.map(nameOf).sort());
    for (const { key, site } of converted) {
      expect([nameOf(site), permission(key) !== null]).toEqual([nameOf(site), true]);
      // ownerAuthority sites ask an owner-only key; the others a key Admin holds at `all`.
      expect([nameOf(site), permission(key)!.ownerOnly === true]).toEqual([nameOf(site), site.check === "ownerAuthority"]);
    }
  });

  it("asks allows with the site's key and keeps its legacy check in the call", () => {
    for (const { site, key, at } of converted) {
      const legacy = site.check === "ownerAuthority" ? "ownerAuthority" : "ownerOrAdmin";
      const calls = readFileSync(`${SERVER}${at}`, "utf8").split("\n")
        .filter((line) => line.includes("allows(") && line.includes(`"${key}"`) && line.includes(legacy));
      expect([nameOf(site), calls.length > 0]).toEqual([nameOf(site), true]);
    }
  });

  it("answers every actor of the grid as the oracle does, on the seeds", () => {
    const differ: string[] = [];
    let asked = 0;
    for (const { site, key } of converted) {
      for (const actor of ACTORS) {
        const host = actor.ownerSet ? ownedHost.current : ownerlessHost.current;
        const auth = authAt(host, actor, site.route);
        if (!auth) continue;
        asked += 1;
        const now = allows(auth, key, undefined, legacyOf(host, site.check, auth));
        const direct = host.allows(auth, key, undefined, legacyOf(host, site.check, auth));
        // SPEC-P34 P3-2: Clinicle support's session now reaches the Access Map's read (decision 12), and answers it from its
        // fixed role, which holds access-map.view. Every other site and actor unchanged.
        const support = site.file === "routes/access-map.ts" && actor.credential === "person" && actor.person?.appRole === "platform";
        const want = support ? PLATFORM_GRANTS.includes(key) : oracle(site.check, actor);
        if (now !== want || direct !== want) differ.push(`${nameOf(site)} ${actor.name}: today ${want}, now ${now} (host ${direct})`);
      }
    }
    expect(differ).toEqual([]);
    expect(asked).toBeGreaterThan(converted.length * 5);
  });

  it("gives every credential that is not a clinic person session, and everyone off a clinic, the legacy answer (S-8, S-9)", () => {
    const offClinic = hostWith(stores[0]!, true);
    for (const actor of ACTORS) {
      for (const [where, host] of [["clinic", actor.ownerSet ? ownedHost.current : ownerlessHost.current], ["off a clinic", offClinic]] as const) {
        const auth = authAt(host, actor, null)!;
        const person = where === "clinic" && actor.credential === "person" && actor.person && actor.person.appRole !== "platform";
        if (person) continue;
        // SPEC-P34 P3 §3.1: Clinicle support's session on a clinic answers from its fixed role, which holds activity.view.
        const support = where === "clinic" && actor.credential === "person" && actor.person?.appRole === "platform";
        for (const legacy of [true, false]) {
          const want = support ? PLATFORM_GRANTS.includes("activity.view") : legacy;
          expect([where, actor.name, legacy, host.allows(auth, "activity.view", undefined, () => legacy)]).toEqual([where, actor.name, legacy, want]);
          expect([where, actor.name, legacy, allows(auth, "activity.view", undefined, () => legacy)]).toEqual([where, actor.name, legacy, want]);
        }
      }
    }
  });

  it("follows the person's permissions, not the session's scopes: an admin unticked from a site's key is refused there", () => {
    const admin = ACTORS.find((actor) => actor.name === "admin")!;
    const nurse = ACTORS.find((actor) => actor.name === "staff in Ops")!;
    const people = stores[0]!;
    const keys = [...new Set(converted.map(({ key }) => key).filter((key) => !permission(key)!.ownerOnly))];
    const first = people.permissions.write(0, { kind: "grants", subject: { kind: "person", id: rows.get(admin.name)!.id },
      set: keys.map((key) => ({ key, scope: "all" as const, effect: "deny" as const })) }, rows.get("owner")!.id);
    const auth = authAt(ownedHost.current, admin, null)!;
    for (const key of keys) expect([key, allows(auth, key, undefined, () => ownerOrAdmin(auth))]).toEqual([key, false]);
    // A staff member given one of them at `all` holds it at the site; a narrower scope is not the admin branch.
    const staff = { kind: "person" as const, id: rows.get(nurse.name)!.id };
    const version = people.permissions.write(first, { kind: "grants", subject: staff, set: [{ key: "activity.view", scope: "all", effect: "allow" }] }, rows.get("owner")!.id);
    const nurseAuth = authAt(ownedHost.current, nurse, null)!;
    expect(allows(nurseAuth, "activity.view", undefined, () => ownerOrAdmin(nurseAuth))).toBe(true);
    people.permissions.write(version, { kind: "grants", subject: staff, set: [{ key: "departments.edit", scope: "headed", effect: "allow" }] }, rows.get("owner")!.id);
    const headed = authAt(ownedHost.current, nurse, null)!;
    expect(allows(headed, "departments.edit", undefined, () => ownerOrAdmin(headed))).toBe(false);
  });
});
