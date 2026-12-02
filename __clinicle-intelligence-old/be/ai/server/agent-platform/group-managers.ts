import { writesHere, type PlatformDb } from "./db.ts";

export function createGroupManagerStore(platform: PlatformDb) {
  const workspaceId = platform.workspaceId;
  if (writesHere(platform)) platform.db.exec(`
    CREATE TABLE IF NOT EXISTS access_team_managers (
      workspace_id TEXT NOT NULL,
      team_id TEXT NOT NULL REFERENCES access_teams(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      PRIMARY KEY (workspace_id, team_id, email)
    );
    CREATE INDEX IF NOT EXISTS access_team_managers_by_person ON access_team_managers(workspace_id, email);
  `);

  return {
    list(teamId: string): string[] {
      return platform.all<{ email: string }>("SELECT email FROM access_team_managers WHERE workspace_id = ? AND team_id = ? ORDER BY email", workspaceId, teamId)
        .map(({ email }) => email);
    },
    groupsFor(email: string): string[] {
      return platform.all<{ team_id: string }>("SELECT team_id FROM access_team_managers WHERE workspace_id = ? AND email = ?", workspaceId, email)
        .map(({ team_id }) => team_id);
    },
    set(teamId: string, email: string, manager: boolean): boolean {
      const result = manager
        ? platform.run("INSERT OR IGNORE INTO access_team_managers (workspace_id, team_id, email) VALUES (?, ?, ?)", workspaceId, teamId, email)
        : platform.run("DELETE FROM access_team_managers WHERE workspace_id = ? AND team_id = ? AND email = ?", workspaceId, teamId, email);
      return Number(result.changes) > 0;
    },
    keepMembers(teamId: string, members: readonly string[]): void {
      platform.run("DELETE FROM access_team_managers WHERE workspace_id = ? AND team_id = ? AND email NOT IN (SELECT value FROM json_each(?))",
        workspaceId, teamId, JSON.stringify(members));
    },
    removeEverywhere(email: string): void {
      platform.run("DELETE FROM access_team_managers WHERE workspace_id = ? AND email = ?", workspaceId, email);
    },
  };
}
