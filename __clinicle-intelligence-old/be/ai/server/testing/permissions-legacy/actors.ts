// The actor grid of the permission equivalence proof (docs/features/roles-and-access/SPEC.md §D-3.3): who asks, as one fact
// record each, read by the frozen oracle in this folder and by the new permission code. Made-up people only. The facts
// are today's, at roles/phase0-base: oracle.test.ts checks each against a real people host.
import type { Actor } from "./people-rules.ts";
import type { RequestRole } from "../../host/people-host.ts";
import type { PersonRole } from "../../people-store.ts";
import type { ScopeFeatures } from "./scope.ts";
import type { Scope } from "../../sessions.ts";

/** `person`: a session with a people.db row (or one whose row is gone). The others are today's non-person credentials:
 * a paired device, a script's access token, a Team Cloud move-in sign-in, loopback on an owner-trust server, loopback on a
 * shared (service-trust) server, and the command line, whose HTTP calls carry `openmausbot serve`'s owner token. */
export type Credential = "person" | "paired" | "script" | "move-in" | "loopback" | "service" | "cli";

export interface GridPerson {
  email: string;
  appRole: PersonRole;
  /** Departments they manage (team-roles.json `managers`). */
  heads: readonly string[];
  /** Departments they are in. */
  departments: readonly string[];
}

export interface GridActor {
  name: string;
  credential: Credential;
  /** A person session's row; null when the row is gone. Absent for every other credential. */
  person?: GridPerson | null;
  /** What the credential carries: people-store.ts scopesOf for a person, the pairing's scopes for a device or token. */
  scopes: readonly Scope[];
  /** host/people-host.ts roleOf. */
  role: RequestRole;
  /** host/people-host.ts ownerAuthority. */
  ownerAuthority: boolean;
  /** The people rules' actor (host/people-host.ts actorFor; `openmausbot people` is `cli`). Ids are the person's email. */
  actor: Actor;
  /** Whether the clinic this actor is in has an owner. */
  ownerSet: boolean;
  /** Edited data, for the safety tests only (§S): never part of the equality layer, whose data is the seeds. */
  edits?: "every-grantable-key" | "clinic-role-every-key" | "every-key-unticked";
}

const BOTH: readonly Scope[] = ["admin", "client"];
const CLIENT: readonly Scope[] = ["client"];

const person = (email: string, appRole: PersonRole, heads: readonly string[] = [], departments: readonly string[] = heads): GridPerson =>
  ({ email, appRole, heads, departments });

const OWNER = person("owner@clinic.example", "owner");
const ADMIN = person("admin@clinic.example", "admin");
const HEAD = person("head@clinic.example", "staff", ["Ops"]);
const STAFF = person("nurse@clinic.example", "staff", [], ["Ops"]);
/** Finance: a department whose bots hold finance or restricted clinic data (E-K6): GRID_BOTS' finance-bot is locked. */
const LOCKED = person("clerk@clinic.example", "staff", [], ["Finance"]);

/** A bot of the grid: what headsBot reads (its department, '' is General; Chief; a person's own) and whether it holds
 * finance or restricted clinic data (index.ts lockedDataBot: E-D1, E-K6). */
export interface GridBot { section: string; chiefOfStaff?: boolean; defaultBot?: { person: string }; locked?: boolean }

/** The bots the handler layer asks about, per actor × bot (approvalCap, heads, item checks). */
export const GRID_BOTS: Readonly<Record<string, GridBot>> = {
  "ops-bot": { section: "Ops" },
  "ops-chief": { section: "Ops", chiefOfStaff: true },
  "ops-own": { section: "Ops", defaultBot: { person: HEAD.email } },
  "general-bot": { section: "" },
  "finance-bot": { section: "Finance", locked: true },
};

/** Every actor of the equality layer, in a fixed order. */
export const ACTORS: readonly GridActor[] = [
  { name: "owner", credential: "person", person: OWNER, scopes: BOTH, role: "owner", ownerAuthority: true, actor: { kind: "owner", id: OWNER.email }, ownerSet: true },
  { name: "admin", credential: "person", person: ADMIN, scopes: BOTH, role: "admin", ownerAuthority: false, actor: { kind: "admin", id: ADMIN.email, ownerless: false }, ownerSet: true },
  { name: "ownerless admin", credential: "person", person: ADMIN, scopes: BOTH, role: "admin", ownerAuthority: true, actor: { kind: "admin", id: ADMIN.email, ownerless: true }, ownerSet: false },
  { name: "head of Ops", credential: "person", person: HEAD, scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "head", id: HEAD.email, heads: ["Ops"] }, ownerSet: true },
  { name: "staff in Ops", credential: "person", person: STAFF, scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: STAFF.email }, ownerSet: true },
  { name: "staff in a locked department", credential: "person", person: LOCKED, scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: LOCKED.email }, ownerSet: true },
  { name: "platform", credential: "person", person: person("support@clinicle.example", "platform"), scopes: CLIENT, role: "platform", ownerAuthority: false, actor: { kind: "platform" }, ownerSet: true },
  { name: "person whose row is gone", credential: "person", person: null, scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: null }, ownerSet: true },
  { name: "paired admin device", credential: "paired", scopes: BOTH, role: "admin", ownerAuthority: false, actor: { kind: "admin", id: null, ownerless: false }, ownerSet: true },
  { name: "paired client device", credential: "paired", scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: null }, ownerSet: true },
  { name: "script token", credential: "script", scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: null }, ownerSet: true },
  { name: "move-in session", credential: "move-in", scopes: CLIENT, role: "staff", ownerAuthority: false, actor: { kind: "staff", id: null }, ownerSet: true },
  { name: "loopback owner", credential: "loopback", scopes: BOTH, role: "local", ownerAuthority: true, actor: { kind: "local" }, ownerSet: true },
  { name: "service", credential: "service", scopes: CLIENT, role: "service", ownerAuthority: false, actor: { kind: "staff", id: null }, ownerSet: true },
  { name: "cli", credential: "cli", scopes: BOTH, role: "local", ownerAuthority: true, actor: { kind: "cli" }, ownerSet: true },
];

/** The safety tests' actors (§D-3.3 [fix]): today's facts plus edited permissions, which the new code reads. */
export const EDITED_ACTORS: readonly GridActor[] = [
  { ...ACTORS[4]!, name: "staff with every grantable key at all", edits: "every-grantable-key" },
  { ...ACTORS[4]!, name: "staff holding a clinic role with every grantable key", edits: "clinic-role-every-key" },
  { ...ACTORS[1]!, name: "admin with every key unticked", edits: "every-key-unticked" },
];

export interface GridContext {
  /** host/people-host.ts clinicShared: a shared clinic server. */
  clinicShared: boolean;
  features: Required<ScopeFeatures>;
}

/** `clinicShared`, `features.sharedComputers` and `features.pythonApp`, each on and off. */
export const CONTEXTS: readonly GridContext[] = [false, true].flatMap((clinicShared) => [false, true].flatMap((sharedComputers) =>
  [false, true].map((pythonApp) => ({ clinicShared, features: { sharedComputers, pythonApp } }))));
