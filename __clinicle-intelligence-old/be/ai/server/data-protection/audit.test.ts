import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { outboundAuditLog, type OutboundRecord } from "./audit.ts";
import { createDataProtection } from "./guard.ts";
import type { DataProtectionPolicy } from "./policy.ts";

/** The real file system, with writes and syncs a test can cut short. */
const faults = vi.hoisted(() => ({ writes: [] as Array<number | string>, synced: [] as string[], syncError: "" }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const failed = (code: string) => Object.assign(new Error(code), { code });
  return {
    ...real,
    writeSync: ((fd: number, data: Buffer, offset = 0, ...rest: never[]) => {
      const fault = faults.writes.shift();
      if (fault === undefined) return real.writeSync(fd, data, offset, ...rest);
      if (typeof fault === "string") throw failed(fault);
      return real.writeSync(fd, data, offset, fault < 0 ? data.length - Number(offset) + fault : fault);
    }) as typeof real.writeSync,
    fsyncSync: (fd: number) => {
      faults.synced.push(real.fstatSync(fd).isDirectory() ? "folder" : `file:${real.fstatSync(fd).size}`);
      if (faults.syncError) throw failed(faults.syncError);
      real.fsyncSync(fd);
    },
  };
});

const RECORD: OutboundRecord = { at: "2026-11-15T12:00:00Z", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent" };
const hash = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 32);
const LIMIT = 5 * 1024 * 1024;

let dir: string;
let file: string;
let anchors: string[];
let warnings: unknown[][];
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "omb-audit-log-"));
  file = join(dir, "audit", "ai-outbound.jsonl");
  anchors = [];
  warnings = [];
  faults.writes = [];
  faults.synced = [];
  faults.syncError = "";
  vi.spyOn(console, "warn").mockImplementation((...args) => { warnings.push(args); });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const writer = () => outboundAuditLog(file, (line) => anchors.push(line));
const lines = (path = file) => fs.readFileSync(path, "utf8").split("\n").slice(0, -1);
const rows = (count: number) => {
  const write = writer();
  for (let index = 0; index < count; index++) write(RECORD);
  return lines();
};
const row = (line: string) => JSON.parse(line) as { seq: number; prev: string };
// `dir` is already a plain absolute path, so this is the audit folder's path as the writer is given it.
const folderId = () => createHash("sha256").update(join(dir, "audit")).digest("hex").slice(0, 16);
/** The chain went on after `before`: the line is the next row. */
const follows = (line: string, before: string) => expect(row(line)).toMatchObject({ seq: row(before).seq + 1, prev: hash(before) });

describe("a log that ends in part of a row", () => {
  it("keeps the torn line apart and continues the chain after the last whole row", () => {
    const [first, second] = rows(2);
    fs.appendFileSync(file, '{"seq":3,"prev":"0123');
    anchors = [];
    writer()(RECORD);
    const after = lines();
    expect(after.slice(0, 3)).toEqual([first, second, '{"seq":3,"prev":"0123']);
    expect(after).toHaveLength(4);
    follows(after[3]!, second!);
    expect(anchors).toEqual([`audit chain opened at seq=2 head=${hash(second!)} folder=${folderId()}`]);
    expect(warnings).toEqual([]);
  });

  it("continues a log an older server restarted on the torn line", () => {
    rows(3);
    const old = JSON.stringify({ seq: 1, prev: "none", ...RECORD });
    const cut = '{"seq":4,"prev":"';
    fs.appendFileSync(file, `${cut}${old}\n`);
    writer()(RECORD);
    follows(lines().at(-1)!, old);
  });

  // An older server on a filling disk: a row whole but for its newline, then rows cut before the end of their `{"seq":`.
  it.each([['{"se{', 2], ["{".repeat(64), 2], ["{".repeat(65), 1]])("goes back to the row before very short partial writes (%s)", (cuts, seq) => {
    const before = rows(2);
    fs.truncateSync(file, fs.statSync(file).size - 1);
    fs.appendFileSync(file, cuts);
    anchors = [];
    writer()(RECORD);
    follows(lines().at(-1)!, before[seq - 1]!);
    expect(anchors).toEqual([`audit chain opened at seq=${seq} head=${hash(before[seq - 1]!)} folder=${folderId()}`]);
  });

  it("ends a whole row that lost its newline before writing the next", () => {
    const [first] = rows(1);
    fs.truncateSync(file, fs.statSync(file).size - 1);
    writer()(RECORD);
    expect(lines()[0]).toBe(first);
    follows(lines()[1]!, first!);
  });

  it("steps back over several lines that are not rows", () => {
    const [first] = rows(1);
    fs.appendFileSync(file, 'noise\n{"seq":"9"}\n\n{"seq":2,"pr');
    writer()(RECORD);
    follows(lines().at(-1)!, first!);
  });
});

describe("rotation", () => {
  const rotate = (write: (record: OutboundRecord) => void) => {
    fs.appendFileSync(file, `${" ".repeat(LIMIT)}\n`);
    write(RECORD);
  };

  it("keeps twenty older logs, the newest as .1, and replaces only the oldest", () => {
    const write = writer();
    write(RECORD);
    const firsts = [lines()[0]!];
    for (let index = 0; index < 20; index++) {
      rotate(write);
      firsts.push(lines()[0]!);
    }
    for (let n = 1; n <= 20; n++) expect(lines(`${file}.${n}`)[0], `.${n}`).toBe(firsts[20 - n]);
    rotate(write);
    expect(fs.existsSync(`${file}.21`)).toBe(false);
    expect(lines(`${file}.20`)[0]).toBe(firsts[1]);
    expect(row(lines()[0]!).seq).toBe(22);
    expect(warnings).toEqual([]);
  });

  it("moves logs up only as far as the first free number", () => {
    const write = writer();
    write(RECORD);
    for (let index = 0; index < 3; index++) rotate(write);
    const oldest = fs.readFileSync(`${file}.3`);
    fs.renameSync(`${file}.2`, join(dir, "audit", "aside"));
    rotate(write);
    expect(fs.readFileSync(`${file}.3`).equals(oldest)).toBe(true);
    expect(fs.existsSync(`${file}.4`)).toBe(false);
  });

  it.each([
    ["no live log", undefined],
    ["an empty live log", ""],
    ["only part of a row in the live log", '{"seq":3,"pre'],
  ])("continues the newest older log when there is %s", (_, live) => {
    const [, second] = rows(2);
    fs.renameSync(file, `${file}.1`);
    if (live !== undefined) fs.writeFileSync(file, live);
    anchors = [];
    writer()(RECORD);
    follows(lines().at(-1)!, second!);
    expect(anchors).toEqual([`audit chain opened at seq=2 head=${hash(second!)} folder=${folderId()}`]);
  });
});

describe("a row's way to the disk", () => {
  it("syncs each row before going on, and the folder when the log is new", () => {
    const write = writer();
    write(RECORD);
    const size = fs.statSync(file).size;
    expect(faults.synced).toEqual([`file:${size}`, "folder"]);
    faults.synced = [];
    write(RECORD);
    expect(faults.synced).toEqual([`file:${fs.statSync(file).size}`]);
  });

  it("keeps the chain and its anchors when a sync fails, and warns", () => {
    const write = writer();
    faults.syncError = "EIO";
    for (let index = 0; index < 50; index++) write(RECORD);
    const after = lines();
    expect(after).toHaveLength(50);
    follows(after[49]!, after[48]!);
    expect(anchors.at(-1)).toBe(`audit chain seq=50 head=${hash(after[49]!)} folder=${folderId()}`);
    expect(warnings).toEqual([["data-protection: the outbound audit log could not be written", "EIO"]]);
  });

  it("syncs the folder with the next row when a new log's first sync failed", () => {
    const write = writer();
    faults.syncError = "EIO";
    write(RECORD);
    faults.syncError = "";
    faults.synced = [];
    write(RECORD);
    expect(faults.synced).toEqual([`file:${fs.statSync(file).size}`, "folder"]);
    faults.synced = [];
    write(RECORD);
    expect(faults.synced).toEqual([`file:${fs.statSync(file).size}`]);
  });

  it("still warns of a lost row after a failed sync, once each", () => {
    const write = writer();
    faults.syncError = "EIO";
    write(RECORD);
    write(RECORD);
    faults.syncError = "";
    faults.writes = ["ENOSPC", "EDQUOT"];
    write(RECORD);
    write(RECORD);
    expect(warnings.map((args) => args[1])).toEqual(["EIO", "ENOSPC"]);
    expect(lines()).toHaveLength(2);
  });

  it("writes the rest of a row after a short write", () => {
    const write = writer();
    write(RECORD);
    faults.writes = [10, 7];
    write(RECORD);
    follows(lines()[1]!, lines()[0]!);
    expect(warnings).toEqual([]);
  });

  it("does not move the chain past a row written in part, and starts the next on a new line", () => {
    const write = writer();
    write(RECORD);
    faults.writes = [20, "ENOSPC"];
    write({ ...RECORD, instanceId: "lost" });
    expect(warnings).toEqual([["data-protection: the outbound audit log could not be written", "ENOSPC"]]);
    write(RECORD);
    const after = lines();
    expect(after).toHaveLength(3);
    expect(after[1]).toHaveLength(20);
    follows(after[2]!, after[0]!);
  });

  it("counts a row whose newline alone was not written", () => {
    const write = writer();
    write(RECORD);
    faults.writes = [-1, "ENOSPC"];
    write({ ...RECORD, instanceId: "kept" });
    write(RECORD);
    const after = lines();
    expect(after.map((line) => row(line).seq)).toEqual([1, 2, 3]);
    follows(after[2]!, after[1]!);
    expect(warnings).toHaveLength(1);
  });
});

describe("a log that is a symlink", () => {
  it("is not read for the chain: no anchor takes its head, and the chain opens once it is gone", () => {
    fs.mkdirSync(join(dir, "audit"));
    const planted = '{"seq":4000,"prev":"none"}\n';
    fs.writeFileSync(join(dir, "planted.jsonl"), planted);
    fs.symlinkSync(join(dir, "planted.jsonl"), file);
    const write = writer();
    write(RECORD);
    expect(anchors).toEqual([]);
    expect(warnings).toEqual([["data-protection: the outbound audit log could not be written", "ELOOP"]]);
    expect(fs.readFileSync(join(dir, "planted.jsonl"), "utf8")).toBe(planted);
    fs.unlinkSync(file);
    write(RECORD);
    expect(anchors).toEqual([`audit chain opened at seq=0 head=none folder=${folderId()}`]);
    expect(row(lines()[0]!)).toMatchObject({ seq: 1, prev: "none" });
  });

  it("is not rotated, however big the file it points to, so planted links cannot push the older logs out", () => {
    const write = writer();
    write(RECORD);
    fs.writeFileSync(`${file}.1`, "older\n");
    const big = join(dir, "big");
    fs.writeFileSync(big, "x".repeat(LIMIT + 1));
    fs.unlinkSync(file);
    fs.symlinkSync(big, file);
    write(RECORD);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(lines(`${file}.1`)).toEqual(["older"]);
    expect(fs.existsSync(`${file}.2`)).toBe(false);
    expect(warnings).toEqual([["data-protection: the outbound audit log could not be written", "ELOOP"]]);
  });

  it("is not read as the older log either", () => {
    fs.mkdirSync(join(dir, "audit"));
    fs.writeFileSync(join(dir, "planted.jsonl"), '{"seq":4000,"prev":"none"}\n');
    fs.symlinkSync(join(dir, "planted.jsonl"), `${file}.1`);
    writer()(RECORD);
    expect(row(lines()[0]!)).toMatchObject({ seq: 1, prev: "none" });
  });
});

describe("anchors", () => {
  it("name the log's path, links not followed: a link put in its place keeps the id, another path another", () => {
    const write = writer();
    for (let index = 0; index < 50; index++) write(RECORD);
    fs.appendFileSync(file, `${" ".repeat(LIMIT)}\n`);
    write(RECORD);
    const id = folderId();
    expect(anchors.map((line) => line.replace(/head=[0-9a-f]{32}/u, "head=H"))).toEqual([
      `audit chain opened at seq=0 head=none folder=${id}`, `audit chain seq=50 head=H folder=${id}`, `audit log rotated at seq=50 head=H folder=${id}`,
    ]);
    // A program of the same user swaps the folder for a link to an empty one: the new chain is still this path's.
    fs.renameSync(join(dir, "audit"), join(dir, "aside"));
    fs.mkdirSync(join(dir, "empty"));
    fs.symlinkSync(join(dir, "empty"), join(dir, "audit"));
    anchors = [];
    outboundAuditLog(`${dir}//./audit/ai-outbound.jsonl`, (line) => anchors.push(line))(RECORD);
    outboundAuditLog(join(dir, "empty", "ai-outbound.jsonl"), (line) => anchors.push(line))(RECORD);
    expect(anchors[0]).toBe(`audit chain opened at seq=0 head=none folder=${id}`);
    expect(anchors[1]!.endsWith(` folder=${id}`)).toBe(false);
    expect(anchors[1]).toMatch(/ folder=[0-9a-f]{16}$/u);
  });
});

describe("the row for identifiers left in a prompt", () => {
  it("records the destination the pin gives, not the configured one", async () => {
    const records: OutboundRecord[] = [];
    const entry = { driver: "openai-compat", displayName: "Ollama", config: { url: "http://127.0.0.1:11434/v1" } };
    const policy: DataProtectionPolicy = {
      knowledgeBase: "local-only", conversations: "local-only", speech: "local-only", approvedInstances: [],
      pinned: [{ id: "ollama", origin: "http://127.0.0.1:11434", destination: "hosted" }],
    };
    const protection = createDataProtection({ policy: () => policy, audit: (record) => records.push(record) });
    const send = protection.guardKnowledgeText("b1", "ollama", entry, async () => "{}");
    await expect(send("Patient: Layla Haddad MRN: 00482913")).rejects.toMatchObject({ reason: "unmasked-identifiers", engine: "Ollama" });
    expect(records).toMatchObject([{ destination: "hosted", decision: "refused", reason: "unmasked-identifiers" }]);
  });
});
