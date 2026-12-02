// Departments' people, wired for the server (docs/agent-app/teams.md): who this place knows, and keeping each department's
// entry true when the department is renamed or deleted and when a person leaves. On a Team Cloud the people are the
// members the Admin paired (team-people.ts); elsewhere they are a clinic's people accounts (people-store.ts) and the sign-in
// list's addresses (Settings → People), plus whoever signed in through one of its @domain entries.
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { PersonRole, PersonStatus } from "../people-store.ts";
import type { DepartmentRequests } from "../permissions/requests.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createTeamRoleRoutes, sessionPerson, type TeamPeopleDirectory } from "../routes/team-roles.ts";
import { onDepartmentChange } from "../section-context.ts";
import type { TeamPeople } from "../team-people.ts";
import { createTeamRoles } from "../team-roles.ts";

export interface TeamRolesHostDeps {
  dataDir: string;
  /** True on a Team Cloud: its people come from `people`, never from the sign-in list. */
  teamCloud: boolean;
  people: Pick<TeamPeople, "list" | "has" | "onChange"> | null;
  signInList(): SignInAllowList;
  /** Signed-in people's addresses, for an @domain entry that names nobody until they sign in. */
  signedIn(): Array<{ email?: string }>;
  /** Named departments; General is always there too. */
  sections(): string[];
  nameOf?(email: string): string | undefined;
  /** Called after any department's people changed, for the app to read them again. */
  changed(): void;
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** G4: heads' additions that wait for approval (host/people-host.ts requests); they follow a department's rename and
   * deletion as its people do. */
  requests?: Pick<DepartmentRequests, "approves" | "open" | "renamed" | "removed">;
  /** Settings saves: the sign-in list may have lost someone. */
  onConfigSaved(listener: () => void): void;
  /** Off a Team Cloud: a clinic's people accounts. `scopes` is the one membership resolver (a row first, then the list),
   * and a change to the accounts may have disabled someone. */
  accounts?: {
    people(): Array<{ email: string; name: string; role: PersonRole; status: PersonStatus }>;
    scopes(email: string): readonly unknown[] | null;
    onChange(listener: () => void): void;
  };
}

export function createTeamRolesHost(deps: TeamRolesHostDeps) {
  const roles = createTeamRoles(deps.dataDir);
  roles.onChange(deps.changed);
  const follow = (what: string, run: () => void) => {
    try { run(); } catch (error) { console.warn(`team roles: could not ${what}: ${error instanceof Error ? error.message : String(error)}`); }
  };
  onDepartmentChange((change) => {
    if (change.kind === "renamed") {
      follow("move a renamed department's people", () => roles.rename(change.from, change.to));
      follow("move a renamed department's requests", () => deps.requests?.renamed(change.from, change.to));
      return;
    }
    // A new department starts with nobody and nothing waiting, even under a name an older, deleted department had.
    follow("drop a department's people", () => roles.remove(change.name));
    follow("withdraw a department's requests", () => deps.requests?.removed(change.name));
  });

  const named = (entry: string) => entry.includes("@") && !entry.startsWith("@");
  const directory = (): TeamPeopleDirectory | null => {
    if (deps.teamCloud) {
      const people = deps.people;
      return people ? {
        people: () => people.list().map(({ email }) => ({ email, ...(deps.nameOf?.(email) ? { name: deps.nameOf(email) } : {}) })),
        knows: (email) => people.has(email),
      } : null;
    }
    const list = deps.signInList();
    const accounts = (deps.accounts?.people() ?? []).filter((person) => person.status === "active" && person.role !== "platform");
    if (list.admins.length + list.members.length === 0 && accounts.length === 0) return null;
    const knows = knowsNow(list);
    const names = new Map(accounts.filter((person) => person.name).map((person) => [person.email, person.name]));
    return {
      people: () => {
        const listed = [...list.admins, ...list.members].filter(named).filter(knows);
        const signedIn = deps.signedIn().flatMap(({ email }) => (email && knows(email) ? [email.trim().toLowerCase()] : []));
        return [...new Set([...listed, ...signedIn, ...accounts.map((person) => person.email)])].sort().map((email) => {
          const name = names.get(email) ?? deps.nameOf?.(email);
          return { email, ...(name ? { name } : {}) };
        });
      },
      knows,
    };
  };
  const knowsNow = (list: SignInAllowList) => (email: string) => (deps.accounts ? deps.accounts.scopes(email) : allowedScopes(email, list)) !== null;

  // A person who leaves is out of every department, so coming back gives them nothing they had.
  if (deps.teamCloud) deps.people?.onChange((email, change) => { if (change === "left") follow("drop a person who left", () => roles.dropPerson(email)); });
  else {
    const listKey = () => { const list = deps.signInList(); return JSON.stringify([list.admins, list.members]); };
    let lastList = listKey();
    const dropUnknown = () => {
      const knows = knowsNow(deps.signInList());
      for (const email of roles.everyone()) if (!knows(email)) follow("drop a person who no longer signs in", () => roles.dropPerson(email));
    };
    deps.onConfigSaved(() => {
      dropUnknown();
      // Someone invited (or removed) changes who the pickers offer even when no department changed: read them again.
      const key = listKey();
      if (key !== lastList) { lastList = key; deps.changed(); }
    });
    deps.accounts?.onChange(dropUnknown);
  }

  const routes = createTeamRoleRoutes({
    roles,
    // General is where every bot without a department lives, a Team Cloud member's private bots included: it is not a
    // team, so it has no people, managers or access of its own (team-access.ts never shares a General bot).
    // A department only team-roles.json has (no sidebar section yet) is one too.
    departments: () => [...new Set([...deps.sections(), ...roles.list().map(({ department }) => department)])].filter(Boolean),
    directory,
    personOf: (auth) => sessionPerson(auth, deps.teamCloud),
    ...(deps.record ? { record: deps.record } : {}),
    byAddress: !deps.teamCloud,
    ...(deps.requests ? { requests: deps.requests } : {}),
  });
  return { roles, routes, directory };
}

export type TeamRolesHost = ReturnType<typeof createTeamRolesHost>;
