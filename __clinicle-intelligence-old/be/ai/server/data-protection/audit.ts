import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Purpose } from "./policy.ts";

export interface OutboundRecord {
  at: string;
  purpose: Purpose;
  call: "turn" | "steer" | "respond" | "text" | "memory-text" | "permission-review" | "keep-warm" | "helper" | "transcribe";
  instanceId: string;
  destination: "local" | "hosted";
  decision: "sent" | "refused";
  reason?: "not-approved" | "local-only" | "policy-unreadable" | "policy-untrusted" | "not-pinned" | "unmasked-identifiers";
  botId?: string;
  characters?: number;
  policy?: string;
}

const ROTATE_AT = 5 * 1024 * 1024;
/** How many older logs are kept beside the live one, `.1` the newest: with 5 MB each, about 105 MiB in all. */
const ROTATED_KEPT = 20;
const ANCHOR_EVERY = 50;
/** How many rows cut before the end of their `{"seq":`, one after another, are read as such (the verifier's too). */
const SHORT_CUTS = 64;
/** The start of a row as this log's writer writes one (the Python verifier reads rows by the same pattern). */
const ROW = /^\{"seq":(?:null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]\d+)?),"prev":"(?:none|[0-9a-f]{32})"(?=[,}])/u;

type Head = { seq: number; hash: string };

/** One line to the operating system's log (macOS unified log, syslog or journald), outside the data folder. */
export function systemLog(message: string): void {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  execFile("/usr/bin/logger", ["-t", "clinicle-data-protection", `clinicle-data-protection: ${message}`], { timeout: 5_000 }, () => {});
}

const hashOf = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 32);

/** The chain head after `line`: null when it is not JSON or has no numeric `seq`. */
function headOf(line: string): Head | null {
  try {
    const seq = (JSON.parse(line) as { seq?: unknown } | null)?.seq;
    return typeof seq === "number" ? { seq, hash: hashOf(line) } : null;
  } catch {
    return null;
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * `text` without the run that ends it of rows cut before the end of their `{"seq":` (an older server's very short
 * partial writes): the row it was appending to may be whole.
 */
function beforeShortCuts(text: string): string {
  let end = text.length;
  for (let cuts = 0; cuts < SHORT_CUTS && end > 0; cuts++) {
    const at = text.lastIndexOf("{", end - 1);
    if (at < 0 || end - at > 6 || !'{"seq":'.startsWith(text.slice(at, end))) break;
    end = at;
  }
  return text.slice(0, end);
}

/**
 * The head a new writer continues from in a log's bytes: its last line when that has a numeric `seq`, else the last
 * whole row before it, also one an older server appended to a torn row's line. null: begin again; undefined: no row.
 */
function headIn(log: Buffer): Head | null | undefined {
  let last = true;
  for (let end = log.length; end > 0;) {
    const start = log.lastIndexOf(0x0a, end - 1) + 1;
    const line = log.toString("utf8", start, end).trimEnd();
    end = start - 1;
    if (!line) continue;
    const head = last ? headOf(line) : null;
    if (head) return head;
    last = false;
    for (const part of [line, ...line.split(/(?=\{"seq":)/u).reverse()]) {
      const row = beforeShortCuts(part).trimEnd();
      if (ROW.test(row) && isJson(row)) return headOf(row);
    }
  }
  return undefined;
}

function readLog(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The live log's head, or the newest older log's when the live one is absent or holds no row (a row failed right after
 * a rotation, or the first one after it was torn). Throws when the live log is there but cannot be read, a symlink
 * among them, so a chain is never begun again over it.
 */
function openingHead(file: string): Head | null {
  try {
    const head = headIn(readLog(file));
    if (head !== undefined) return head;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    return headIn(readLog(`${file}.1`)) ?? null;
  } catch {
    return null;
  }
}

/** Moves each older log up one number, as far as the first free one; with none free the oldest is replaced. */
function makeRoom(file: string): void {
  let free = 1;
  while (free < ROTATED_KEPT && lstatSync(`${file}.${free}`, { throwIfNoEntry: false })) free++;
  for (; free > 1; free--) renameSync(`${file}.${free - 1}`, `${file}.${free}`);
}

/** A new or renamed file survives a power loss only once its folder is synced too (Windows cannot open one). */
function syncFolder(folder: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(folder, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `sync` is fsync (the drive's cache flushed too on macOS); only a test passes another. */
export function outboundAuditLog(file: string, anchor: (message: string) => void = systemLog, sync: (fd: number) => void = fsyncSync) {
  /** Warned of already: a row lost (false), or a row kept with a failure after it (true), so neither hides the other. */
  const warned = new Set<boolean>();
  let chain: Head | null | undefined;
  /** A new log whose folder entry is not yet known to be on disk. */
  let newFile = false;
  // Anchors name the log's folder, so the OS log's chains of several servers can be told apart: a hash of its path as
  // given, links not followed, so a link put in the folder's place cannot rename the chain.
  let folder = "";
  const at = (head: Head | null) => `seq=${head?.seq ?? 0} head=${head?.hash ?? "none"} folder=${folder}`;
  return (record: OutboundRecord) => {
    let kept = false;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      if (chain === undefined) {
        folder = createHash("sha256").update(resolve(dirname(file))).digest("hex").slice(0, 16);
        chain = openingHead(file);
        anchor(`audit chain opened at ${at(chain)}`);
      }
      try {
        // The size of the log itself: a link put in its place is not rotated, whatever it points to.
        if (lstatSync(file).size > ROTATE_AT) {
          makeRoom(file);
          renameSync(file, `${file}.1`);
          anchor(`audit log rotated at ${at(chain)}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const seq = (chain?.seq ?? 0) + 1;
      const line = JSON.stringify({ seq, prev: chain?.hash ?? "none", ...record });
      const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        const { size } = fstatSync(fd);
        if (size === 0) newFile = true;
        const end = Buffer.alloc(1);
        // A row a crash or a failed write left unfinished keeps its own line.
        const unfinished = size > 0 && readSync(fd, end, 0, 1, size - 1) === 1 && end[0] !== 0x0a;
        const bytes = Buffer.from(`${unfinished ? "\n" : ""}${line}\n`);
        let written = 0;
        let failure: unknown;
        try {
          while (written < bytes.length) {
            const wrote = writeSync(fd, bytes, written);
            if (wrote <= 0) throw Object.assign(new Error("the audit row was not written"), { code: "EIO" });
            written += wrote;
          }
        } catch (error) {
          failure = error;
        }
        // The chain moves on only past a row that is whole on disk; its newline can follow with the next row.
        if (written < bytes.length - 1) throw failure;
        chain = { seq, hash: hashOf(line) };
        kept = true;
        try {
          sync(fd);
          if (newFile) {
            syncFolder(dirname(file));
            newFile = false;
          }
        } catch (error) {
          failure = error;
        }
        if (seq % ANCHOR_EVERY === 0) anchor(`audit chain ${at(chain)}`);
        if (failure) throw failure;
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (!warned.has(kept)) console.warn("data-protection: the outbound audit log could not be written", (error as NodeJS.ErrnoException).code ?? "unknown");
      warned.add(kept);
    }
  };
}
