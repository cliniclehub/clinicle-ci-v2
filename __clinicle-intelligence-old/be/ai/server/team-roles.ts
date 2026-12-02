// Each department's people (docs/agent-app/teams.md): who is in it, who manages it, and what its people may do with its
// bots. Kept in <data dir>/team-roles.json, keyed by department name (General is ""). The server moves an entry when its
// department is renamed, drops it when the department is deleted, and takes a person out of every entry when they leave
// (host/team-roles-host.ts). What a department grants on its bots is folded into their sharing by team-access.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { levelRank } from "../shared/bot-access.ts";
import {
  DEFAULT_TEAM_ACCESS, MAX_TEAM_MANAGERS, MAX_TEAM_MEMBERS, type TeamAccess, type TeamPeopleChange, type TeamRolesEntry, type WireTeamRoles,
} from "../shared/team-roles.ts";
import { writeFileAtomic } from "./atomic.ts";

export const TEAM_ROLES_FILE = "team-roles.json";
/** More than any place has departments; it only bounds what a damaged or hand-made file can make the server hold. */
const MAX_DEPARTMENTS = 1_000;
const DEPARTMENT_NAME_MAX = 60;

/** One address: lowercased, trimmed, and a whole address (an `@domain` entry names nobody in particular). */
export const teamEmailSchema = z.string().trim().toLowerCase().min(3).max(254).regex(/^[^\s@]+@[^\s@]+$/, "an email address");
export const teamAccessSchema = z.enum(["view", "chat", "edit"]) satisfies z.ZodType<TeamAccess>;

const entrySchema = z.object({
  members: z.array(teamEmailSchema).max(MAX_TEAM_MEMBERS),
  managers: z.array(teamEmailSchema).max(MAX_TEAM_MANAGERS),
  access: teamAccessSchema,
});

const fileSchema = z.object({
  version: z.literal(1),
  teams: z.array(entrySchema.extend({ department: z.string().max(DEPARTMENT_NAME_MAX) })).max(MAX_DEPARTMENTS),
});

export const emptyEntry = (): TeamRolesEntry => ({ members: [], managers: [], access: DEFAULT_TEAM_ACCESS });

const address = (email: string) => email.trim().toLowerCase();
const unique = (emails: readonly string[]) => [...new Set(emails.map(address).filter(Boolean))].sort();

/** Deduplicated and sorted, with every manager among the members. Throws past the caps, the managers counted in. */
export function normalizeEntry(entry: TeamRolesEntry): TeamRolesEntry {
  const managers = unique(entry.managers);
  const members = unique([...entry.members, ...managers]);
  if (managers.length > MAX_TEAM_MANAGERS) throw new RangeError(`A department has at most ${MAX_TEAM_MANAGERS} managers.`);
  if (members.length > MAX_TEAM_MEMBERS) throw new RangeError(`A department has at most ${MAX_TEAM_MEMBERS} people.`);
  return { members, managers, access: entry.access };
}

const isEmpty = (entry: TeamRolesEntry) => entry.members.length === 0 && entry.access === DEFAULT_TEAM_ACCESS;
const copy = (entry: TeamRolesEntry): TeamRolesEntry => ({ members: [...entry.members], managers: [...entry.managers], access: entry.access });

export function createTeamRoles(dataDir: string) {
  const file = join(dataDir, TEAM_ROLES_FILE);
  // A Map, not an object: a department may be called "__proto__".
  const teams = new Map<string, TeamRolesEntry>();
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) {
      for (const { department, ...entry } of parsed.data.teams) {
        try { teams.set(department, normalizeEntry(entry)); } catch { /* past a cap with its managers counted in: left out */ }
      }
    } else console.warn(`team roles: ${file} is not a team roles file; starting fresh`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`team roles: ${file} is unreadable; starting fresh`);
  }
  const listeners = new Set<() => void>();
  /** Applies `change` and saves it; a save that fails puts every entry back and throws, so nothing claims a lost change. */
  const commit = (change: () => boolean): void => {
    const before = new Map(teams);
    if (!change()) return;
    try {
      const rows = [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([department, entry]) => ({ department, ...entry }));
      writeFileAtomic(file, `${JSON.stringify({ version: 1, teams: rows })}\n`, { mode: 0o600 });
    } catch (error) {
      teams.clear();
      for (const [department, entry] of before) teams.set(department, entry);
      throw error;
    }
    for (const listener of listeners) {
      try { listener(); } catch (error) { console.warn(`team roles: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  /** Entries are replaced whole, never changed in place, so `before` above stays a true copy. */
  const put = (department: string, entry: TeamRolesEntry) => {
    if (isEmpty(entry)) teams.delete(department);
    else teams.set(department, entry);
  };

  return {
    /** Every department that has people or an access level of its own, by name. */
    list(): WireTeamRoles[] {
      return [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([department, entry]) => ({ department, ...copy(entry) }));
    },
    /** A department's people; nobody and the default access for one never set. */
    get(department: string): TeamRolesEntry {
      return copy(teams.get(department) ?? emptyEntry());
    },
    /** Replaces a department's people. Throws a RangeError past the caps. */
    set(department: string, entry: TeamRolesEntry): TeamRolesEntry {
      const next = normalizeEntry(entry);
      // The same people again saves nothing and tells nobody.
      commit(() => {
        if (JSON.stringify(teams.get(department) ?? emptyEntry()) === JSON.stringify(next)) return false;
        put(department, next);
        return true;
      });
      return copy(next);
    },
    /** Adds and takes out people, applied to the department's people as they are now (removals first), so a change made
     * from a stale read never undoes another. Throws a RangeError past the caps. A change that changes nothing saves
     * nothing and tells nobody. */
    change(department: string, op: TeamPeopleChange): { before: TeamRolesEntry; after: TeamRolesEntry } {
      const current = teams.get(department) ?? emptyEntry();
      const gone = new Set((op.remove?.members ?? []).map(address));
      const notManaging = new Set([...gone, ...(op.remove?.managers ?? []).map(address)]);
      const next = normalizeEntry({
        members: [...current.members.filter((email) => !gone.has(email)), ...op.add?.members ?? []],
        managers: [...current.managers.filter((email) => !notManaging.has(email)), ...op.add?.managers ?? []],
        access: current.access,
      });
      commit(() => {
        if (JSON.stringify(current) === JSON.stringify(next)) return false;
        put(department, next);
        return true;
      });
      return { before: copy(current), after: copy(next) };
    },
    /** The department `from` is now called `to`: its people go with it. */
    rename(from: string, to: string): void {
      if (from === to) return;
      commit(() => {
        const entry = teams.get(from);
        // Whatever was kept under the new name belonged to a department that no longer exists.
        const stale = teams.delete(to);
        if (!entry) return stale;
        teams.delete(from);
        teams.set(to, entry);
        return true;
      });
    },
    remove(department: string): void {
      commit(() => teams.delete(department));
    },
    /** The person left: out of every department, as member and as manager. The departments they were in. */
    dropPerson(email: string): string[] {
      const gone = address(email);
      const changed = [...teams].filter(([, entry]) => entry.members.includes(gone)).map(([department]) => department);
      commit(() => {
        for (const department of changed) {
          const entry = teams.get(department)!;
          put(department, { members: entry.members.filter((one) => one !== gone), managers: entry.managers.filter((one) => one !== gone), access: entry.access });
        }
        return changed.length > 0;
      });
      return changed;
    },
    /** Everyone in any department. */
    everyone(): string[] {
      return unique([...teams.values()].flatMap((entry) => entry.members));
    },
    managersOf(department: string): string[] {
      return [...(teams.get(department)?.managers ?? [])];
    },
    isManager(email: string, department: string): boolean {
      return teams.get(department)?.managers.includes(address(email)) ?? false;
    },
    departmentsManagedBy(email: string): string[] {
      const person = address(email);
      return [...teams].filter(([, entry]) => entry.managers.includes(person)).map(([department]) => department);
    },
    departmentsOf(email: string): string[] {
      const person = address(email);
      return [...teams].filter(([, entry]) => entry.members.includes(person)).map(([department]) => department);
    },
    /** What being in this department gives the person on its bots: its access level, and at least chat for a manager.
     * Null for someone not in it. */
    teamLevelFor(email: string, department: string): TeamAccess | null {
      const entry = teams.get(department);
      const person = address(email);
      if (!entry?.members.includes(person)) return null;
      return entry.managers.includes(person) && levelRank(entry.access) < levelRank("chat") ? "chat" : entry.access;
    },
    /** Called after every saved change, whoever made it. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type TeamRoles = ReturnType<typeof createTeamRoles>;
