// Security: a Team Cloud's export holds only what is listed here. A file or folder nobody listed, one added later too,
// cannot be shown to be the team's, so it stays out. A listed file that holds many agents' rows is sent with the team's.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { AppDocs } from "./app-docs.ts";
import type { TeamExportPrivacy } from "./workspace-backup-team-private.ts";

export type Row = Record<string, unknown>;
export const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
export function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
export const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(record) : []);

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

/** Stores filtered by whose name they carry or by what refers to them, and the team's own shared stores. */
const FOLDERS = words(`
  attachments documents bots workspaces task-workspaces box-uploads knowledge-base memory-journal skill-state events native tool-results vm-home vm-homes
  app-docs meetings decisions
  skills skills-library imported-skills org-library data-room usage admin-activity audit ssh`);

/** The team's definitions, settings and server state. Not here: whatever holds a person's words or their own things. */
const FILES = words(`
  bots.json groups.json routines.json webhooks.json app-triggers.json calendar-calls.json bot-api.json published-pages.json team-memory.json
  config.json thread-starters.json messages.db runtime.db agent-platform.db decisions.ndjson decisions.ndjson.1
  section-contexts.json brand.json workspace-banner.json time-zone.json data-protection.json
  team-people.json team-roles.json team-access.json team-connection-scopes.json team-memory-saves.json team-move-ins.json
  published-library.json published-teams.json default-bot.json bot-orders.json room-reads.json person-languages.json handed-people.json
  hosted-model-policy.json composio-auth-configs.json sqlserver-connections.json email.json.enc email-key phones.json owner-routines.json
  phone-relay-key.json phone-relay-phones.json tailscale-serve.marker server-update.json cloud-sleep.json cloud-plan-tier.json
  moved.json moved-from.json places-elsewhere.json lending-memory.json lending-routines.json lent-computers.json
  limit-holds.json limit-notices.json limit-failovers.json limit-takeover-holds.json routine-holds.json alerts.json image-generation-day.json
  claude-cost-history.json boat-replacements.json box-create-requests.json box-delete-requests.json browser-cleanups.json
  refused-quick-models.json skill-review.json asked-at-filled thread-model-copies-cleared starter-awake.json app-suggestions.json
  no-ai-notices.json connection-health.json connectors-stayed-told.json mcp-bot-servers.json mcp-health.json mcp-app-catalog.json`);

/** A conversation's transcript from before messages.db (store.ts); whose it is, its name says. */
const OLD_TRANSCRIPT = /^messages-[^/]+\.json(?:\.imported)?$/;
const DECISION_LOG = /^(?:decisions\.ndjson(?:\.1)?|decisions\/\d{4}-\d{2}\.ndjson)$/;
const SPAN_LOG = /^usage\/spans\/\d{4}-\d{2}-\d{2}\.jsonl$/;
const USAGE_LOG = /^usage\/\d{4}-\d{2}\.jsonl$/;
const APP_DOC_FOLDER = /^app-docs(?:\/(?:doc|html|data|file))?$/;
const ROW_FILE = /^(?:(?:app-triggers|calendar-calls|bot-api|published-pages|team-memory)\.json|meetings\/meetings\.json)$/;

/** Whether the export knows this path as one it may send. `referenced`: the files a team conversation points at. */
export function listedForTeam(path: string, referenced: ReadonlySet<string> | undefined): boolean {
  const slash = path.indexOf("/");
  if (slash === -1) return FILES.has(path) || FOLDERS.has(path) || OLD_TRANSCRIPT.test(path);
  const folder = path.slice(0, slash);
  if (folder === "decisions") return DECISION_LOG.test(path);
  if (folder === "app-docs") return APP_DOC_FOLDER.test(path) || referenced?.has(path) === true;
  if (folder === "meetings") return path === "meetings/meetings.json" || referenced?.has(path) === true;
  if (folder === "usage" && path !== "usage/alerts.json") return path === "usage/spans" || SPAN_LOG.test(path) || USAGE_LOG.test(path);
  return FOLDERS.has(folder);
}

/** The transcripts of meetings held in the team's conversations, and the files of the app documents shown in them. */
export function teamReferenced(root: string, messages: string, privacy: TeamExportPrivacy): ReadonlySet<string> {
  const { bots, threads } = privacy.shared;
  const saved = readJson(join(root, "meetings", "meetings.json"));
  const found = new Set(rows(record(saved) ? saved.meetings : null)
    .filter((meeting) => bots.has(String(meeting.botId)) && threads.has(String(meeting.threadId))).map((meeting) => `meetings/${String(meeting.id)}.jsonl`));
  const docs: string[] = [];
  if (existsSync(messages)) {
    const db = new DatabaseSync(messages, { readOnly: true });
    try {
      for (const row of db.prepare("SELECT thread_id AS thread, json FROM messages WHERE kind = 'app'").all()) {
        if (!threads.has(String(row.thread))) continue;
        const { app } = JSON.parse(String(row.json)) as { app?: { doc?: unknown; history?: unknown } };
        for (const doc of [app?.doc, ...(Array.isArray(app?.history) ? app.history : [])]) if (typeof doc === "string") docs.push(doc);
      }
    } finally { db.close(); }
  }
  for (const path of new AppDocs(join(root, "app-docs")).filesOf(docs)) found.add(`app-docs/${path}`);
  return found;
}

const THREAD_KEYS = ["threadId", "sourceThreadId", "resultsThreadId"] as const;
/** A deleted definition is kept inside its row. */
const definition = (row: Row): Row => (record(row.webhook) ? row.webhook : record(row.trigger) ? row.trigger : row);

/** Every agent the row names is the team's, and no conversation it names is a member's. */
function teamsRow(row: Row, privacy: TeamExportPrivacy): boolean {
  const own = definition(row);
  const bots = [own.botId, ...(Array.isArray(own.botIds) ? own.botIds : [])].filter((id) => id !== undefined);
  const threads = [own, ...rows(own.cards)].flatMap((at) => THREAD_KEYS.map((key) => at[key]));
  return bots.every((id) => privacy.shared.bots.has(String(id))) && !threads.some((id) => typeof id === "string" && privacy.threads.has(id));
}

/** Each list in a definitions file with the team's rows only; an attempt goes only with the webhook or automation it was for. */
export function withoutTeamRows(value: Row, privacy: TeamExportPrivacy): Row {
  const lists = Object.entries(value).flatMap(([key, list]) => (Array.isArray(list) ? [[key, rows(list).filter((row) => teamsRow(row, privacy))] as const] : []));
  const sent = new Set(lists.flatMap(([, list]) => list.map((row) => definition(row).id)));
  const parented = (row: Row) => [row.webhookId, row.triggerId].every((id) => id === undefined || sent.has(id));
  return { ...value, ...Object.fromEntries(lists.map(([key, list]) => [key, list.filter(parented)])) };
}

/** Team notes are the team's; the words quoted from the conversation one came from go only when that conversation is. */
function withoutPrivateQuotes(value: Row, privacy: TeamExportPrivacy): Row {
  if (!record(value.sections)) return { ...value, sections: {} };
  const unquoted = (entry: Row) => {
    if (!record(entry.source) || privacy.shared.threads.has(String(entry.source.threadId))) return entry;
    const { quote: _quote, ...source } = entry.source;
    return { ...entry, source };
  };
  return { ...value, sections: Object.fromEntries(Object.entries(value.sections).map(([section, list]) => [section, rows(list).map(unquoted)])) };
}

/** A log's lines, each as `sent` gives it; a line nobody can read is left out. */
function teamLines(text: string, sent: (row: Row) => Row | null): string {
  return text.split("\n").map((line) => {
    let row: unknown;
    try { row = JSON.parse(line); } catch { return ""; }
    const kept = record(row) ? sent(row) : null;
    return kept ? `${JSON.stringify(kept)}\n` : "";
  }).join("");
}

/** A decision's summary and a span's detail say what was asked or done, so such a line goes only when its agent and its
 * conversation are the team's. A usage row is what the team is billed for: it stays, without a private turn's reason. */
function teamLog(path: string, text: string, privacy: TeamExportPrivacy): string {
  const { bots, threads } = privacy.shared;
  if (DECISION_LOG.test(path)) return teamLines(text, (row) => ((row.botId === undefined || bots.has(String(row.botId))) && (row.threadId === "" || threads.has(String(row.threadId))) ? row : null));
  if (SPAN_LOG.test(path)) return teamLines(text, (row) => (threads.has(String(row.threadId)) ? row : null));
  return teamLines(text, (row) => {
    if (threads.has(String(row.threadId)) || !record(row.outcome)) return row;
    const { reason: _reason, ...outcome } = row.outcome;
    return { ...row, outcome };
  });
}

const isLog = (path: string): boolean => DECISION_LOG.test(path) || SPAN_LOG.test(path) || USAGE_LOG.test(path);
export const holdsTeamRows = (path: string): boolean => ROW_FILE.test(path) || isLog(path);

/** The team's rows of such a file, written beside the backup's snapshots; "" when it cannot be read, so it stays out. */
export function teamRowsCopy(path: string, source: string, scratch: string, privacy: TeamExportPrivacy): string {
  const text = teamRowsText(path, readFileSync(source, "utf8"), privacy);
  if (text === null) return "";
  const copy = join(scratch, "team-rows");
  writeFileSync(copy, text, { mode: 0o600 });
  return copy;
}

function teamRowsText(path: string, text: string, privacy: TeamExportPrivacy): string | null {
  if (isLog(path)) return teamLog(path, text, privacy);
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!record(value)) return null;
  if (path === "team-memory.json") return JSON.stringify(withoutPrivateQuotes(value, privacy));
  if (path === "meetings/meetings.json") {
    return JSON.stringify({ meetings: rows(value.meetings).filter((meeting) => privacy.referenced?.has(`meetings/${String(meeting.id)}.jsonl`)) });
  }
  return JSON.stringify(withoutTeamRows(value, privacy));
}
