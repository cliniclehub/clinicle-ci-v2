// Server-side helpers for clinic data (spec Part E §2.5, §2.9; merge E1/E2): the department rule for locked bots (a bot
// whose published SQL grant uses a finance or restricted connector) and the retention sweep of the copies such data left.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { RESTRICTED_DATA_DAYS } from "../../shared/clinic-data.ts";
import { CONVERSATION_ID, CONVERSATIONS_DIR } from "./paths.ts";
/** sheet.ts SHEET_FILE; not imported, so this module stays free of the sheet's config import. */
const SHEET_FILE = "sheet.json";

export type DataRefusal = { code: "not_in_department" | "no_person"; department: string };

/**
 * E-D1: a locked bot's Data is used only when every person behind the conversation is in its department. Null when the
 * bot is not locked; a refusal when it has no department, the conversation belongs to nobody (a room, a webhook's, a
 * child of a shared conversation), or anyone behind it (an inactive person counts as in no department) is outside it.
 * Owners and admins get no shortcut (E-D3).
 */
export function lockedRefusal(input: {
  locked: boolean;
  department: string;
  people: readonly string[] | null;
  departmentsOf(personKey: string): readonly string[] | null;
}): DataRefusal | null {
  if (!input.locked) return null;
  const { department } = input;
  if (!input.people?.length) return { code: "no_person", department };
  if (department === "") return { code: "not_in_department", department };
  return input.people.every((person) => input.departmentsOf(person)?.includes(department) === true) ? null : { code: "not_in_department", department };
}

/** What the model reads when a locked bot's Data refuses (E§2.5). */
export function lockedRefusalText(department: string): string {
  return `This bot's clinic data stays in the ${department || "bot's"} department, and this conversation belongs to someone outside it (or to nobody). Data tools can't be used here; other help is fine.`;
}

/** A database the model names itself (a postgres://, mysql:// or sqlite source) on a clinic server. */
export const CLINIC_RAW_REFUSED = "On this clinic server, database data comes only from SQL Server connections an admin saved on this server and granted this bot: use data_load with source sqlserver://NAME.";

/** The markers a conversation's sheet keeps for the retention sweep (EK-C5, C7). */
export interface ClinicLoadMarkers { clinicLoadedAt?: string; restrictedSince?: string }

export interface ClinicSweepDeps {
  botsDir: string;
  now: number;
  /** The engine's: false (nothing removed) while that database is open. */
  deleteConversation(botId: string, threadId: string, options: { ifIdle: true }): Promise<boolean>;
  /** The bot's own database (a server without per-conversation Data, EK-C14): false while it is open. */
  deleteBotDatabase(botId: string, options: { ifIdle: true }): Promise<boolean>;
  /** The sheet (the conversation's, or with no thread the bot's own) says its results are gone, and drops its markers. */
  expire(botId: string, threadId: string | undefined, restricted: boolean): void;
  log?(line: string): void;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Removes every Data database that has held clinic data for RESTRICTED_DATA_DAYS: restricted (P1) tables, and general or
 * finance `sqlserver://` copies after the same period (EK-C7). That is each conversation's database on a clinic server, and the
 * bot's own one where clinic data was loaded without per-conversation Data (EK-C14). The whole database goes (derived
 * tables can't be told apart), then its sheet says so. A database still open is left for the next run, and the sheet
 * expires only once the database is gone (EK-C9). Keyed on the sheet's markers, so data loaded before a grant was removed
 * expires too.
 */
export async function sweepClinicData(deps: ClinicSweepDeps): Promise<number> {
  let swept = 0;
  const cutoff = deps.now - RESTRICTED_DATA_DAYS * DAY_MS;
  const due = (markers: ClinicLoadMarkers) => {
    const since = [markers.clinicLoadedAt, markers.restrictedSince].map((at) => (at ? Date.parse(at) : NaN)).filter(Number.isFinite);
    return since.length > 0 && Math.min(...since) <= cutoff;
  };
  for (const botId of listed(deps.botsDir)) {
    const conversations = join(deps.botsDir, botId, CONVERSATIONS_DIR);
    let removed = 0;
    const sweep = async (threadId: string | undefined, file: string) => {
      const markers = readMarkers(file);
      if (!due(markers)) return;
      try {
        const gone = threadId === undefined ? await deps.deleteBotDatabase(botId, { ifIdle: true }) : await deps.deleteConversation(botId, threadId, { ifIdle: true });
        if (!gone) return;
        deps.expire(botId, threadId, markers.restrictedSince !== undefined);
        removed++;
      } catch (error) {
        deps.log?.(`data: could not remove the clinic data of ${botId} (${error instanceof Error ? error.name : "error"})`);
      }
    };
    await sweep(undefined, join(deps.botsDir, botId, SHEET_FILE));
    for (const threadId of listed(conversations)) {
      if (CONVERSATION_ID.test(threadId)) await sweep(threadId, join(conversations, threadId, SHEET_FILE));
    }
    if (removed) deps.log?.(`data: removed clinic data from ${removed} database(s) of ${botId}`);
    swept += removed;
  }
  return swept;
}

/** The markers that hold for a conversation: its own sheet's and its bot's, the earlier of each (B-3.10). */
export function clinicMarkersOf(botsDir: string, botId: string, threadId: string): ClinicLoadMarkers {
  const sheets = [readMarkers(join(botsDir, botId, SHEET_FILE)), ...(CONVERSATION_ID.test(threadId) ? [readMarkers(join(botsDir, botId, CONVERSATIONS_DIR, threadId, SHEET_FILE))] : [])];
  const earliest = (key: keyof ClinicLoadMarkers) => sheets.map((markers) => markers[key]).filter((at): at is string => at !== undefined && Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const [restrictedSince, clinicLoadedAt] = [earliest("restrictedSince"), earliest("clinicLoadedAt")];
  return { ...(restrictedSince ? { restrictedSince } : {}), ...(clinicLoadedAt ? { clinicLoadedAt } : {}) };
}

function listed(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function readMarkers(file: string): ClinicLoadMarkers {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as ClinicLoadMarkers | null;
    return {
      ...(typeof parsed?.clinicLoadedAt === "string" ? { clinicLoadedAt: parsed.clinicLoadedAt } : {}),
      ...(typeof parsed?.restrictedSince === "string" ? { restrictedSince: parsed.restrictedSince } : {}),
    };
  } catch {
    return {};
  }
}
