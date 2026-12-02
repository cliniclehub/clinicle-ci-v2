// A clinic server's people (people.db) as the agent platform's principals (R1): the one identity source wherever people
// are accounts. The owner, or an admin while no owner is set, holds the platform's owner powers (builder policy, the SQL
// Agent template); an admin is an admin; staff and heads are people without admin; a disabled account and Clinicle
// support are nobody, so no audience, not even Everyone, grants them a governed tool. Elsewhere (a Team Cloud, a hosted
// workspace, the desktop app) `active()` is false and agent-platform-host.ts keeps its own sources.
import type { AccessMapPerson } from "../../shared/access-map.ts";
import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { SEES_EVERYTHING, type Viewer } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import { PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { PeopleHost } from "./people-host.ts";

/** The principals a clinic refuses outright, whatever the audience: a disabled (or removed) account and Clinicle support. */
export const CLINIC_REFUSED: ReadonlySet<string> = new Set(["system:inactive", "system:platform"]);

export interface ClinicPrincipals {
  /** People are people.db accounts on this server, and someone has one or several people sign in (fail closed: a shared
   * server with no rows makes everyone without one nobody): the adapter decides who a request or a turn is. */
  active(): boolean;
  /** A clinic's rules hold (walls on bot use, own-only work, no environment platform owner, no group managers): wherever
   * the adapter is active, and wherever our walls do (a shared clinic, migrated or not). */
  guarded(): boolean;
  /** A session's principal, or null when the adapter has no say (a loopback caller, an address with no row and no
   * person session): agent-platform-host.ts then decides as main does, without the environment's platform owner. */
  principalOf(auth: RequestAuth, workspaceId: string): Principal | null;
  /** A turn's proven requester by person key: the active account's, else nobody. */
  personFor(key: string, workspaceId: string): Principal;
  /** The Access Map's and View-as's people: the active owner, admin and staff rows, nobody else. */
  directory(): AccessMapPerson[];
}

const nobody = (workspaceId: string, label: "inactive" | "platform"): Principal => ({ workspaceId, kind: "system", id: `system:${label}`, email: null, admin: false });

export function clinicPrincipals(host: Pick<PeopleHost, "keepsAccounts" | "hasAccounts" | "clinicShared" | "personOf" | "isPlatform" | "emailOfPerson" | "adminPerson">,
  people: Pick<PeopleStore, "list" | "owner" | "workspaceId">, options: { teamCloud?: boolean } = {}): ClinicPrincipals {
  // A server whose people.db holds no one yet and nobody else signs in to (a fresh self-hosted install, its owner at this
  // computer) is main's.
  const active = () => !options.teamCloud && host.keepsAccounts() && (host.hasAccounts() || host.clinicShared());
  const guarded = () => !options.teamCloud && (active() || host.clinicShared());
  // Fails closed (SPEC-P6 S6-7): the people of one organisation are never principals of another's platform.
  let told = false;
  const mismatch = (workspaceId: string) => {
    if (people.workspaceId === workspaceId) return false;
    if (!told) {
      told = true;
      console.error(`people: people.db belongs to ${people.workspaceId} but agent-platform.db to ${workspaceId}; nobody can use the agent platform until they match (restart the server).`);
    }
    return true;
  };
  const principalOfRow = (row: Person, workspaceId: string, ownerPowers: boolean): Principal => {
    if (mismatch(workspaceId) || row.status !== "active") return nobody(workspaceId, "inactive");
    if (row.role === "platform") return nobody(workspaceId, "platform");
    const email = row.email.trim().toLowerCase();
    const admin = row.role === "owner" || row.role === "admin";
    const owner = ownerPowers && (row.role === "owner" || (row.role === "admin" && people.owner() === null));
    return { workspaceId, kind: "person", id: personKey({ id: "", email }), email, admin,
      ...(owner ? { platformOwner: true as const, organizationOwner: true as const } : {}) };
  };
  const personFor = (key: string, workspaceId: string): Principal => {
    const email = host.emailOfPerson(key);
    if (!email || mismatch(workspaceId)) return nobody(workspaceId, "inactive");
    return { workspaceId, kind: "person", id: key, email, admin: host.adminPerson(key) };
  };
  return {
    active,
    guarded,
    principalOf(auth, workspaceId) {
      if (!active() || auth.kind === "loopback") return null;
      if (host.isPlatform(auth)) return nobody(workspaceId, "platform");
      const { session } = auth;
      const row = host.personOf(session);
      // As main: a script token or a move-in session never holds the owner's powers.
      if (row) return principalOfRow(row, workspaceId, !session.token && !session.moveIn);
      // A person session whose row is gone is being signed out: nobody meanwhile.
      if (session.userId?.startsWith(PERSON_SESSION_PREFIX)) return nobody(workspaceId, "inactive");
      // An address with no row is who its turns are (personFor): a named sign-in list address, else (an @domain entry)
      // nobody. A session with no address (a paired device) is left to main's rule.
      if (session.email) return personFor(personKey(session), workspaceId);
      return null;
    },
    personFor,
    directory() {
      const role = (person: Person): AccessMapPerson["role"] => person.role === "owner" ? "owner" : person.role === "admin" ? "admin" : "member";
      return people.list().filter((person) => person.status === "active" && person.role !== "platform")
        .map((person) => ({ email: person.email.trim().toLowerCase(), name: person.name.trim() || person.email, role: role(person) }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
    },
  };
}

/** The viewer a principal is to bot-visibility.ts, as visibility-host.ts viewerFor makes one for that person's session:
 * on an active clinic from the person's permissions (`viewerKind`, S-3), so an admin's untick holds in governed tools and
 * hand-offs too; elsewhere, and for an address no person has, from `admin`. */
export function viewerOfPrincipal(principal: Principal, perPerson: boolean, viewerKind?: (email: string) => Viewer["kind"] | null): Viewer {
  if (principal.kind === "owner") return SEES_EVERYTHING;
  const email = principal.email ?? undefined;
  const person = perPerson ? { person: principal.id } : {};
  const kind = (principal.kind === "person" && email ? viewerKind?.(email) : null) ?? (principal.admin ? "all" : "member");
  if (kind === "all") return perPerson ? { kind: "all", ...(email ? { email } : {}), ...person } : SEES_EVERYTHING;
  return { kind: "member", ...(email ? { email } : {}), ...person };
}

/** R3: on a clinic server a bot's governed tools (SQL agents, analytics questions, delegation, the runtime tools) are
 * for someone our own visibility lets chat with it (department walls, `visibility`, sharing levels) AND the published
 * audience includes; this is the first half, the authorizer's `usable` hook. A disabled account and Clinicle support
 * never; a turn with no proven person (a routine, a service) is left to the audience, as main does. */
export function clinicBotUse(deps: { active(): boolean; perPerson(): boolean; level(viewer: Viewer, botId: string): BotAccessLevel;
  viewerKind?(email: string): Viewer["kind"] | null }) {
  return (principal: Principal, botId: string): boolean => {
    if (!deps.active()) return true;
    if (principal.kind === "system") return !CLINIC_REFUSED.has(principal.id);
    const level = deps.level(viewerOfPrincipal(principal, deps.perPerson(), deps.viewerKind), botId);
    return level === "chat" || level === "edit";
  };
}
