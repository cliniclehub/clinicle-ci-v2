// Security: every member reads "only you, not Acme's admins", and a Team Cloud's export is its Owner's. So the export leaves
// out what is one member's alone, decided from the records of who opened each conversation, never from a line's text.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { baseBotId, isLayerId, layerAudience } from "./audience.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import { routineHome } from "./routine-home.ts";
import { listedForTeam, readJson, record, rows, teamReferenced, type Row } from "./workspace-backup-team-files.ts";

export { holdsTeamRows, teamRowsCopy, withoutTeamRows } from "./workspace-backup-team-files.ts";

const PERSON = /^p_[\w-]{22}$/;
const MARKERS: ReadonlySet<string> = new Set([CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY]);
const IN_CHUNK = 500;

export interface TeamPrivacy {
  /** The conversations that are one member's alone. */
  threads: ReadonlySet<string>;
  /** Each member's own MausBot: everything of it is theirs. */
  bots: ReadonlySet<string>;
  /** Files in attachments/ only those conversations, or a member's unsent uploads, use. */
  attachments: ReadonlySet<string>;
}

/** What is known to be the team's: a file named for an agent or a conversation goes only when it is named for one of
 * these. One deleted since is on no list, and nothing says whose it was. */
export interface TeamExportPrivacy extends TeamPrivacy {
  shared: { bots: ReadonlySet<string>; threads: ReadonlySet<string>; vmHomes: ReadonlySet<string> };
  /** Meeting transcripts and app documents a team conversation points at (teamReferenced); none are sent without it. */
  referenced?: ReadonlySet<string>;
}

const ownBot = (bot: Row): boolean => record(bot.defaultBot) && typeof bot.defaultBot.person === "string" && bot.defaultBot.person.trim() !== "";

/** What a Team Cloud's export must leave out; null anywhere else, where nothing is left out. */
export function teamPrivateThreads(files: { starters: string; groups: string; bots: string }, env: NodeJS.ProcessEnv = process.env): TeamExportPrivacy | null {
  if (env.OMB_CLOUD_ROLE !== "team") return null;
  const rooms = new Set<string>();
  for (const group of rows(readJson(files.groups))) {
    if (typeof group.threadId === "string") rooms.add(group.threadId);
    for (const task of rows(group.tasks)) if (typeof task.threadId === "string") rooms.add(task.threadId);
  }
  const threads = new Set<string>();
  const starters = readJson(files.starters);
  for (const [threadId, person] of Object.entries(record(starters) ? starters : {})) {
    if (typeof person === "string" && PERSON.test(person) && !MARKERS.has(person) && !rooms.has(threadId)) threads.add(threadId);
  }
  const bots = new Set<string>();
  const sharedBots = new Set<string>();
  const live = new Set(rooms);
  for (const bot of rows(readJson(files.bots))) {
    if (typeof bot.id !== "string") continue;
    const own = ownBot(bot);
    (own ? bots : sharedBots).add(bot.id);
    for (const { threadId } of [bot, ...rows(bot.tasks)]) if (typeof threadId === "string") (own ? threads : live).add(threadId);
  }
  // container-computer.ts perBotLocalVmTarget names an agent's computer folder by this digest.
  const vmHomes = new Set([...sharedBots].map((id) => createHash("sha256").update(id).digest("hex").slice(0, 16)));
  const shared = { bots: sharedBots, threads: new Set([...live].filter((id) => !threads.has(id))), vmHomes };
  return { threads, bots, attachments: new Set(), shared };
}

/** Everything a Team Cloud's export filters by, read from the data folder and the snapshot of its messages. */
export function teamExportPrivacy(root: string, messages: string): TeamExportPrivacy | null {
  const found = teamPrivateThreads({ starters: join(root, "thread-starters.json"), groups: join(root, "groups.json"), bots: join(root, "bots.json") });
  return found && { ...found, attachments: teamPrivateAttachments(root, messages, found), referenced: teamReferenced(root, messages, found) };
}

const memberLayer = (id: string): boolean => isLayerId(id) && layerAudience(id).startsWith("member:");

/** Where an entry is named for an agent or one of its layers, for a conversation, or for the digest of an agent's id.
 * The first group is that name, up to its first dot: a damaged copy and a crash's temp file carry the same one. */
const AGENT_ENTRY = /^(?:bots|workspaces|task-workspaces|box-uploads|knowledge-base|memory-journal|skill-state(?!\/imported-skills\.json))\/([^/.]*)/;
const THREAD_ENTRY = /^(?:(?:events|native|tool-results)\/|messages-(?=[^/]*\.json))([^/.]*)/;
const VM_HOME = /^vm-homes\/([0-9a-f]{16})(?:\/|$)/;
/** What a file in attachments/ was made from (documents/sources.ts), its temp file too: it goes where the file goes. */
const SOURCE = /^documents\/sources\/([^/]+?)\.json(?:\.\d+\.[0-9a-f-]+\.tmp)?$/;

/** A path in the data folder that is not the team's to export: anything the export does not list
 * (workspace-backup-team-files.ts), a file only a member's chats use, an upload a crash cut off, anything named for one
 * of their conversations, their layers or their own bot, wherever it is kept, and anything named for an agent or a
 * conversation that is not known to be the team's. */
export function omittedAsTeamPrivate(path: string, privacy: TeamExportPrivacy): boolean {
  if (!listedForTeam(path, privacy.referenced) || path.startsWith("attachments/.")) return true;
  const attachment = /^attachments\/([^/]+)$/.exec(path)?.[1] ?? SOURCE.exec(path)?.[1];
  if (attachment && privacy.attachments.has(attachment)) return true;
  const agent = AGENT_ENTRY.exec(path)?.[1];
  if (agent !== undefined && !privacy.shared.bots.has(baseBotId(agent))) return true;
  const thread = THREAD_ENTRY.exec(path)?.[1];
  if (thread !== undefined && !privacy.shared.threads.has(thread)) return true;
  const vmHome = VM_HOME.exec(path)?.[1];
  if (vmHome !== undefined && !privacy.shared.vmHomes.has(vmHome)) return true;
  // Every part between dots and slashes: an id holds neither, so a longer name still shows whose it is.
  return path.split(/[/.]/).some((name) => memberLayer(name) || privacy.bots.has(name) || privacy.threads.has(name));
}

/** bots.json without members' own bots and without the private conversations' tasks. */
export function withoutTeamPrivate(bots: unknown, privacy: TeamPrivacy): unknown {
  if (!Array.isArray(bots)) return bots;
  return bots.filter((bot) => !(record(bot) && typeof bot.id === "string" && privacy.bots.has(bot.id))).map((bot) => (record(bot) && Array.isArray(bot.tasks)
    ? { ...bot, tasks: bot.tasks.filter((task) => !(record(task) && typeof task.threadId === "string" && privacy.threads.has(task.threadId))) }
    : bot));
}

/** routines.json without the routines that live in a member's private chat (routine-home.ts) and without any run that
 * names a private conversation: a run carries its prompt and what it wrote. `bots` is bots.json, as stored. */
export function routinesWithoutTeamPrivate(value: unknown, bots: unknown, privacy: TeamPrivacy): unknown {
  if (!record(value)) return value;
  const tasks = new Map<string, { title: string; askedAt?: number }>();
  for (const bot of rows(bots)) for (const task of rows(bot.tasks)) {
    if (typeof task.threadId === "string" && typeof task.title === "string") tasks.set(task.threadId, { title: task.title, ...(typeof task.askedAt === "number" ? { askedAt: task.askedAt } : {}) });
  }
  const privateTo = (threadId: string) => (privacy.threads.has(threadId) ? threadId : null);
  const names = (row: Row, keys: readonly string[]) => keys.some((key) => typeof row[key] === "string" && privacy.threads.has(row[key] as string));
  const routines = rows(value.routines).filter((routine) => !privacy.bots.has(String(routine.botId)) && routineHome(routine, { privateTo, task: (_bot, threadId) => tasks.get(threadId) }) === null);
  const kept = new Set(routines.map((routine) => routine.id));
  const runs = rows(value.runs).filter((run) => kept.has(run.routineId) && !names(run, ["threadId", "resultsThreadId", "sourceThreadId", "executionThreadId"]));
  return { ...value, ...(Array.isArray(value.routines) ? { routines } : {}), ...(Array.isArray(value.runs) ? { runs } : {}) };
}

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let at = 0; at < ids.length; at += IN_CHUNK) out.push(ids.slice(at, at + IN_CHUNK));
  return out;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function deleteWhereIn(db: DatabaseSync, table: string, column: string, ids: readonly string[]): void {
  if (!hasTable(db, table)) return;
  for (const chunk of chunks(ids)) db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(", ")})`).run(...chunk);
}

function selectWhereIn(db: DatabaseSync, table: string, select: string, column: string, ids: readonly string[]): string[] {
  if (!hasTable(db, table)) return [];
  const found: string[] = [];
  for (const chunk of chunks(ids)) {
    for (const row of db.prepare(`SELECT ${select} AS id FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(", ")})`).all(...chunk)) {
      if (typeof row.id === "string") found.push(row.id);
    }
  }
  return found;
}

/** A snapshot database with the private conversations' rows gone, then rebuilt so neither a search index nor a freed page
 * still holds their words. Only ever a snapshot copy, never the live database. */
function strip(file: string, remove: (db: DatabaseSync) => void): void {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    try { remove(db); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
    for (const index of ["messages_fts", "memory_fts"]) if (hasTable(db, index)) db.exec(`INSERT INTO ${index}(${index}) VALUES('rebuild')`);
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

const ATTACHMENT = /attachments(?:\/|\\)+([A-Za-z0-9][\w.-]{0,200})/g;
const attachmentsIn = (text: string): string[] => [...text.matchAll(ATTACHMENT)].map((match) => match[1]!);

const uploadNames = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);

function uploadedByMembers(root: string): string[] {
  const people = join(root, "people");
  if (!existsSync(people)) return [];
  return readdirSync(people).flatMap((person) => uploadNames(readJson(join(people, person, "uploads.json"))));
}

/** A member's file stays only if something the team keeps uses it: a line left in the snapshot, or a bot's or room's picture. */
export function teamPrivateAttachments(root: string, messages: string, privacy: TeamPrivacy): ReadonlySet<string> {
  const candidates = new Set(uploadedByMembers(root));
  const kept = new Set<string>();
  for (const file of ["bots.json", "groups.json"]) {
    try { for (const name of attachmentsIn(readFileSync(join(root, file), "utf8"))) kept.add(name); } catch { /* none yet */ }
  }
  if (existsSync(messages)) {
    const db = new DatabaseSync(messages, { readOnly: true });
    try {
      for (const row of db.prepare("SELECT thread_id AS thread, json FROM messages").all()) {
        const names = attachmentsIn(String(row.json));
        for (const name of names) (privacy.threads.has(String(row.thread)) ? candidates : kept).add(name);
      }
    } finally { db.close(); }
  }
  // A source whose file is gone (documents/sources.ts): whose it was cannot be told.
  const sources = join(root, "documents", "sources");
  const orphans = (existsSync(sources) ? readdirSync(sources) : []).flatMap((entry) => SOURCE.exec(`documents/sources/${entry}`)?.[1] ?? [])
    .filter((name) => !existsSync(join(root, "attachments", name)));
  return new Set([...orphans, ...[...candidates].filter((name) => !kept.has(name))]);
}

/** The snapshot copies of the message, runtime and agent platform databases, without what is one member's alone. */
export function stripTeamPrivate(snapshot: { messages: string; runtime: string; platform: string }, privacy: TeamPrivacy): void {
  const threads = [...privacy.threads];
  strip(snapshot.messages, (db) => {
    for (const table of ["messages", "thread_state", "chat_followups", "notification_log"]) deleteWhereIn(db, table, "thread_id", threads);
    // A tool's saved answer, kept only so a retried call repeats it: nothing says whose chat it came from.
    if (hasTable(db, "command_receipts")) db.exec("DELETE FROM command_receipts");
    if (!hasTable(db, "memory_files")) return;
    const indexed = db.prepare("SELECT DISTINCT bot_id AS id FROM memory_files").all().map((row) => String(row.id));
    deleteWhereIn(db, "memory_files", "bot_id", indexed.filter((id) => memberLayer(id) || privacy.bots.has(baseBotId(id))));
  });
  strip(snapshot.runtime, (db) => {
    const assignments = [...new Set([
      ...selectWhereIn(db, "assignments", "id", "requester_thread_id", threads),
      ...selectWhereIn(db, "assignments", "id", "assignee_thread_id", threads),
    ])];
    deleteWhereIn(db, "assignment_events", "assignment_id", assignments);
    deleteWhereIn(db, "inbox", "assignment_id", assignments);
    deleteWhereIn(db, "inbox", "owner_thread_id", threads);
    deleteWhereIn(db, "assignments", "id", assignments);
  });
  // Governed memory a bot keeps for one person (scope "user", long-term or episodic) is theirs, as their chats are; and a
  // workflow's findings are what was gathered for the one person who asked. The team's and organization's memory stay.
  strip(snapshot.platform, (db) => {
    if (hasTable(db, "memory_records")) db.exec("DELETE FROM memory_records WHERE scope = 'user'");
    if (hasTable(db, "task_findings")) db.exec("DELETE FROM task_findings");
  });
}

export const TEAM_PRIVATE_NOTE = "Members' private chats are theirs alone and are not in this export: their conversations, what bots remember from them, their own Clinicle Intelligence and their About you stay out. So does what cannot be shown to be the team's: files of agents and conversations deleted since, folder snapshots (checkpoints), handoff notes, server logs, feature databases and any file the export does not know.";
