// Written by person whatever adminActivityRecording() says, except in the desktop app (A§3.10, K28, K29): a records
// download, a workspace backup or restore, and a conversation's export or deletion (its bot's name, never its title).
// Not a route: index.ts calls it for every request after the gate, and it only watches the answer the routes give.
import type { ServerResponse } from "node:http";

import type { AdminActionRow } from "../admin-activity.ts";
import { onJsonBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";

const RECORDS_CSV: Readonly<Record<string, string>> = { "/api/usage.csv": "usage", "/api/admin-activity.csv": "activity", "/api/decisions.csv": "decisions" };
const BACKUP = /^\/api\/workspace-backup\/(export|restore)$/;
const THREAD_EXPORT = /^\/api\/threads\/([\w-]+)\/export$/;
const TASK = /^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)$/;
const TASKS_DELETE = /^\/api\/(bots|groups)\/([\w-]+)\/tasks\/delete$/;

type Row = Omit<AdminActionRow, "at" | "actor">;

export interface AlwaysOnAuditDeps {
  desktopManaged: boolean;
  botName(botId: string): string | undefined;
  groupName(groupId: string): string | undefined;
  /** The bot's or the room's name, for a thread. */
  threadName(threadId: string): string | undefined;
  append(auth: RequestAuth, row: Row): void;
}

export function createAlwaysOnAudit(deps: AlwaysOnAuditDeps): (res: ServerResponse, method: string, path: string, auth: RequestAuth) => void {
  return (res, method, path, auth) => {
    if (deps.desktopManaged) return;
    const done = (rows: () => Row[]) => {
      res.once("finish", () => { if (res.statusCode === 200) for (const row of rows()) deps.append(auth, row); });
    };
    const conversation = (id: string, name: string | undefined) => ({ kind: "conversation", id, ...(name ? { name } : {}) });
    const records = method === "GET" ? RECORDS_CSV[path] : undefined;
    if (records) return done(() => [{ category: "data", action: "records.export", target: { kind: "records", id: records } }]);
    let m = BACKUP.exec(path);
    if (m && method === "POST") {
      return done(() => [{ category: "data", action: m![1] === "export" ? "backup.export" : "backup.restore", target: { kind: "workspace" } }]);
    }
    m = THREAD_EXPORT.exec(path);
    if (m && method === "GET") {
      const threadId = m[1]!, name = deps.threadName(threadId);
      return done(() => [{ category: "conversation", action: "conversation.export", target: conversation(threadId, name) }]);
    }
    m = TASK.exec(path);
    if (m && method === "DELETE") {
      const threadId = m[2]!, name = deps.botName(m[1]!);
      return done(() => [{ category: "conversation", action: "conversation.delete", target: conversation(threadId, name) }]);
    }
    m = TASKS_DELETE.exec(path);
    if (m && method === "POST") {
      const name = m[1] === "bots" ? deps.botName(m[2]!) : deps.groupName(m[2]!);
      let deleted: string[] = [];
      onJsonBody(res, (body) => {
        const listed = body && typeof body === "object" ? (body as { deleted?: unknown }).deleted : undefined;
        deleted = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === "string") : [];
        return body;
      });
      return done(() => deleted.map((threadId) => ({ category: "conversation", action: "conversation.delete", target: conversation(threadId, name) })));
    }
  };
}
