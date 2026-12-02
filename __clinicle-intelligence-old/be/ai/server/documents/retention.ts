// Files made in a conversation that loaded restricted clinic data go when its data goes (D4, B-3.10): recorded at
// publish time, swept on the hourly clinic-data timer. This server is the record's only writer.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { removeSource } from "./sources.ts";

export interface RetentionEntry { path: string; preview?: string; threadId: string; botId: string; since: string }

const DAY_MS = 24 * 60 * 60_000;
const recordFile = (dataDir: string) => join(dataDir, "documents", "retention.json");

function entries(dataDir: string): RetentionEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(recordFile(dataDir), "utf8")) as { entries?: unknown } | null;
    return Array.isArray(parsed?.entries) ? parsed.entries.filter((entry): entry is RetentionEntry =>
      typeof entry?.path === "string" && typeof entry.since === "string" && (entry.preview === undefined || typeof entry.preview === "string")) : [];
  } catch {
    return [];
  }
}

function write(dataDir: string, list: RetentionEntry[]): void {
  mkdirSync(join(dataDir, "documents"), { recursive: true });
  writeFileAtomic(recordFile(dataDir), JSON.stringify({ version: 1, entries: list }));
}

type Conversation = { botId: string; threadId: string };
/** The parts of a transcript row that show handed work reporting back (the result row the server writes). */
type HandedRow = { roomRequest?: { phase?: string }; threadRef?: Conversation; comm?: { threadId?: string; withBotId?: string } };

/** When the restricted clock of a file made `here` starts: the earliest restricted load of this conversation, of the one
 * that handed it the work (one hop), and of every conversation whose result either of them holds (their teammates' too),
 * since a reply carries its data on; undefined when none loaded restricted data. */
export function restrictedSinceOf(markers: (botId: string, threadId: string) => string | undefined, messages: (threadId: string) => readonly HandedRow[], here: Conversation, from?: Conversation): string | undefined {
  const sources: Conversation[] = [here, ...(from ? [from] : [])];
  const seen = new Set(sources.map(({ threadId }) => threadId));
  for (let i = 0; i < sources.length; i++) {
    for (const row of messages(sources[i]!.threadId)) {
      if (row.roomRequest?.phase !== "result") continue;
      // Work answered from a room links the room's conversation instead.
      const child = row.threadRef ?? (row.comm?.threadId && row.comm.withBotId ? { botId: row.comm.withBotId, threadId: row.comm.threadId } : undefined);
      if (child && !seen.has(child.threadId)) { seen.add(child.threadId); sources.push(child); }
    }
  }
  return sources.map(({ botId, threadId }) => markers(botId, threadId))
    .filter((at): at is string => at !== undefined && Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

export function recordRestricted(dataDir: string, entry: RetentionEntry): void {
  write(dataDir, [...entries(dataDir).filter((other) => other.path !== entry.path), entry]);
}

/** Deletes each file (with its preview and its source) recorded `retentionDays` or more ago, the clock being the conversation's first
 * restricted load, and forgets files already gone. */
export function sweepRestrictedDocuments(deps: { dataDir: string; now: number; retentionDays: number; remove: (path: string) => void; log?: (line: string) => void }): number {
  const list = entries(deps.dataDir);
  if (!list.length) return 0;
  const cutoff = deps.now - deps.retentionDays * DAY_MS;
  const kept: RetentionEntry[] = [];
  let removed = 0;
  for (const entry of list) {
    if (!existsSync(entry.path)) { removeSource(deps.dataDir, entry.path); continue; }
    if (Date.parse(entry.since) > cutoff) { kept.push(entry); continue; }
    deps.remove(entry.path);
    if (entry.preview) deps.remove(entry.preview);
    removeSource(deps.dataDir, entry.path);
    removed++;
  }
  if (kept.length !== list.length) write(deps.dataDir, kept);
  if (removed) deps.log?.(`documents: removed ${removed} file(s) made from restricted clinic data`);
  return removed;
}
