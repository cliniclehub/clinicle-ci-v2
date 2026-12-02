import { randomUUID } from "node:crypto";

import { GROUP_COLORS, type AccessTeam, type Audience, type GroupColor } from "../../shared/agent-platform.ts";
import type { GroupManagersView, ManagedGroupRoster } from "../../shared/group-managers.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { createGroupManagerStore } from "./group-managers.ts";
import { PlatformError, type Principal } from "./principal.ts";
import { MAX_TEAM_MEMBERS, teamInput, teamMemberEmail } from "./schemas.ts";

export type Teams = ReturnType<typeof createTeams>;
type VerifiedPeople = ReadonlySet<string>;

const nameKey = (name: string) => name.trim().toLowerCase();

export function liveAudience(next: Audience, stored: Audience | null, teams: readonly AccessTeam[]): Audience {
  const live = new Set(teams.map(({ id }) => id));
  const before = new Set(stored?.teams ?? []);
  const unknown = next.teams.filter((id) => !live.has(id) && !before.has(id));
  if (unknown.length) {
    throw new PlatformError(400, `Team ${unknown[0]} does not exist.`, unknown.map((id) => ({ path: "audience.teams", message: `Team ${id} does not exist.` })));
  }
  return { ...next, teams: next.teams.filter((id) => live.has(id)) };
}

export function createTeams(deps: { platform: PlatformDb; audit: Audit; leftTeam?: (email: string) => boolean; now?: () => number }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const managers = createGroupManagerStore(platform);
  type Row = { id: string; name: string; members_json: string; description: string; color: string | null };
  const toView = (row: Row): AccessTeam => ({
    id: row.id, name: row.name, members: JSON.parse(row.members_json) as string[], description: row.description,
    color: GROUP_COLORS.includes(row.color as GroupColor) ? row.color as GroupColor : null,
  });
  const COLUMNS = "id, name, members_json, description, color";
  const leftTeam = (email: string) => deps.leftTeam?.(email) ?? false;

  function list(): AccessTeam[] {
    return platform.all<Row>(`SELECT ${COLUMNS} FROM access_teams WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name`, ws).map(toView);
  }

  function get(id: string): AccessTeam | null {
    const row = platform.get<Row>(`SELECT ${COLUMNS} FROM access_teams WHERE workspace_id = ? AND id = ? AND archived_at IS NULL`, ws, id);
    return row ? toView(row) : null;
  }

  function refuseNameClash(name: string, except: string | undefined) {
    const clash = list().find((team) => team.id !== except && nameKey(team.name) === nameKey(name));
    if (clash) throw new PlatformError(409, `There is already a team called ${clash.name}.`);
  }

  function save(input: unknown, actor: Principal, id?: string): AccessTeam {
    const parsed = teamInput.safeParse(input);
    if (!parsed.success) {
      throw new PlatformError(400, "Name the team, list its members by email address and keep the description under 500 characters.",
        parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
    }
    const { name } = parsed.data;
    const members = parsed.data.members.filter((email) => !leftTeam(email));
    const leavers = parsed.data.members.length - members.length;
    return platform.transaction(() => {
      const previous = id ? get(id) : null;
      if (id && !previous) throw new PlatformError(404, "No such team.");
      if (!previous || nameKey(previous.name) !== nameKey(name)) refuseNameClash(name, id);
      const description = parsed.data.description ?? previous?.description ?? "";
      const color = parsed.data.color === undefined ? previous?.color ?? null : parsed.data.color;
      const at = now();
      const teamId = id ?? `team_${randomUUID().slice(0, 12)}`;
      if (previous) {
        platform.run("UPDATE access_teams SET name = ?, members_json = ?, description = ?, color = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
          name, JSON.stringify(members), description, color, at, ws, teamId);
        managers.keepMembers(teamId, members);
      } else {
        platform.run("INSERT INTO access_teams (id, workspace_id, name, members_json, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          teamId, ws, name, JSON.stringify(members), description, color, at, at);
      }
      audit.record({ actor, action: "team.save", targetKind: "team", targetId: teamId, outcome: "allowed", detail: { members: members.length, color, ...(leavers ? { leavers } : {}) } });
      return get(teamId)!;
    });
  }

  function memberEmail(raw: string): string {
    const parsed = teamMemberEmail.safeParse(raw);
    if (!parsed.success) throw new PlatformError(400, "Use the person's email address.");
    return parsed.data;
  }

  function setMember(teamId: string, email: string, member: boolean, actor: Principal): AccessTeam {
    return platform.transaction(() => {
      const team = get(teamId);
      if (!team) throw new PlatformError(404, "No such team.");
      if (!member) managers.set(teamId, email, false);
      if (team.members.includes(email) === member) return team;
      if (member && leftTeam(email)) throw new PlatformError(409, `${email} has left the team, so they cannot be added.`);
      if (member && team.members.length >= MAX_TEAM_MEMBERS) throw new PlatformError(400, `A team has at most ${MAX_TEAM_MEMBERS} members.`);
      const members = member ? [...team.members, email] : team.members.filter((entry) => entry !== email);
      platform.run("UPDATE access_teams SET members_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?", JSON.stringify(members), now(), ws, teamId);
      audit.record({ actor, action: member ? "team.member.add" : "team.member.remove", targetKind: "team", targetId: teamId, outcome: "allowed",
        detail: { member: email, members: members.length } });
      return { ...team, members };
    });
  }

  function verified(email: string, people: VerifiedPeople): boolean {
    return people.has(email) && !leftTeam(email);
  }

  function roster(team: AccessTeam, people: VerifiedPeople): ManagedGroupRoster {
    const members = team.members.filter((email) => verified(email, people));
    const liveMembers = new Set(members);
    return { id: team.id, name: team.name, members, managers: managers.list(team.id).filter((email) => liveMembers.has(email)) };
  }

  function adminTeam(teamId: string, actor: Principal): AccessTeam {
    if (actor.workspaceId !== ws || !actor.admin || actor.kind === "system") {
      throw new PlatformError(403, "Only a workspace administrator can manage group managers.");
    }
    const team = get(teamId);
    if (!team) throw new PlatformError(404, "No such group.");
    return team;
  }

  function managerView(team: AccessTeam, people: VerifiedPeople): GroupManagersView {
    const { managers: assigned, members } = roster(team, people);
    return { managers: assigned, eligibleMembers: members };
  }

  function managerEmail(actor: Principal, people: VerifiedPeople): string | null {
    return actor.workspaceId === ws && actor.kind === "person" && actor.email && verified(actor.email, people) ? actor.email : null;
  }

  return {
    list,
    get,
    save,
    addMember: (teamId: string, email: string, actor: Principal) => setMember(teamId, memberEmail(email), true, actor),
    removeMember: (teamId: string, email: string, actor: Principal) => setMember(teamId, memberEmail(email), false, actor),
    managerAssignments: (teamId: string, actor: Principal, people: VerifiedPeople) => managerView(adminTeam(teamId, actor), people),
    setManager(teamId: string, rawEmail: string, manager: boolean, actor: Principal, people: VerifiedPeople): GroupManagersView {
      return platform.transaction(() => {
        const team = adminTeam(teamId, actor);
        const email = memberEmail(rawEmail);
        if (manager && (!team.members.includes(email) || !verified(email, people))) {
          throw new PlatformError(409, "Choose a verified workspace member who is already in this group.");
        }
        if (managers.set(teamId, email, manager)) {
          audit.record({ actor, action: manager ? "team.manager.assign" : "team.manager.remove", targetKind: "team", targetId: teamId,
            outcome: "allowed", detail: { member: email } });
        }
        return managerView(team, people);
      });
    },
    managedGroups(actor: Principal, people: VerifiedPeople): ManagedGroupRoster[] {
      const email = managerEmail(actor, people);
      if (!email) return [];
      return managers.groupsFor(email).flatMap((id) => {
        const team = get(id);
        if (!team?.members.includes(email)) return [];
        const view = roster(team, people);
        return view.managers.includes(email) ? [view] : [];
      }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    setManagedMember(teamId: string, rawEmail: string, member: boolean, actor: Principal, people: VerifiedPeople): ManagedGroupRoster {
      return platform.transaction(() => {
        const email = managerEmail(actor, people);
        const team = email ? get(teamId) : null;
        if (!email || !team?.members.includes(email)) throw new PlatformError(404, "No such managed group.");
        const assigned = managers.list(teamId);
        if (!assigned.includes(email)) throw new PlatformError(404, "No such managed group.");
        const target = memberEmail(rawEmail);
        if (!verified(target, people)) throw new PlatformError(409, "Use the email of a verified workspace member.");
        if (!member && assigned.includes(target)) throw new PlatformError(409, "Only a workspace administrator can remove a group manager.");
        return roster(setMember(teamId, target, member, actor), people);
      });
    },
    removeEverywhere(email: string, actor: Principal): string[] {
      const parsed = teamMemberEmail.safeParse(email);
      if (!parsed.success) return [];
      const address = parsed.data;
      return platform.transaction(() => {
        managers.removeEverywhere(address);
        return list().filter(({ members }) => members.includes(address))
          .map(({ id }) => setMember(id, address, false, actor).id);
      });
    },
    describe(id: string, look: { color: GroupColor | null; description: string }, actor: Principal): AccessTeam {
      const changed = platform.run("UPDATE access_teams SET color = ?, description = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND archived_at IS NULL",
        look.color, look.description, now(), ws, id);
      if (!Number(changed.changes)) throw new PlatformError(404, "No such team.");
      audit.record({ actor, action: "team.describe", targetKind: "team", targetId: id, outcome: "allowed", detail: { color: look.color } });
      return this.get(id)!;
    },
    archive(id: string, actor: Principal) {
      platform.transaction(() => {
        const changed = platform.run("UPDATE access_teams SET archived_at = ? WHERE workspace_id = ? AND id = ? AND archived_at IS NULL", now(), ws, id);
        if (!Number(changed.changes)) throw new PlatformError(404, "No such team.");
        managers.keepMembers(id, []);
        audit.record({ actor, action: "team.archive", targetKind: "team", targetId: id, outcome: "allowed" });
      });
    },
  };
}

/** What a clinic bot's audience reads, as one value that changes when it does (index.ts clinicBotAudience.stamp): this
 * workspace's publications and access teams, never another's (SPEC-P6 T test 17). */
export const AUDIENCE_STAMP = `SELECT (SELECT count(*) || ':' || COALESCE(sum(version), 0) || ':' || COALESCE(sum(updated_at), 0) || ':' || COALESCE(group_concat(state), '') FROM bot_publications WHERE workspace_id = :ws)
        || '|' || (SELECT count(*) || ':' || COALESCE(sum(updated_at), 0) || ':' || COALESCE(sum(archived_at), 0) FROM access_teams WHERE workspace_id = :ws) AS stamp`;
