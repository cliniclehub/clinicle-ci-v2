import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { recordRestricted, restrictedSinceOf, sweepRestrictedDocuments } from "./retention.ts";
import { keepSource, sourceOf, sweepOrphanSources } from "./sources.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "omb-doc-retention-")); dirs.push(dir); return dir; };
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

describe("documents made from restricted clinic data (D4)", () => {
  it("records each file once, the last record of a path winning", () => {
    const dataDir = scratch();
    recordRestricted(dataDir, { path: "/a/report.docx", preview: "/a/report.pdf", threadId: "t-1", botId: "b", since: ago(1) });
    recordRestricted(dataDir, { path: "/a/report.docx", threadId: "t-1", botId: "b", since: ago(2) });
    expect(JSON.parse(readFileSync(join(dataDir, "documents", "retention.json"), "utf8"))).toEqual({
      version: 1, entries: [{ path: "/a/report.docx", threadId: "t-1", botId: "b", since: ago(2) }],
    });
  });

  it("deletes a file, its preview and its source once retentionDays have passed since the data was loaded, and keeps younger ones", () => {
    const dataDir = scratch();
    const file = (name: string) => { const path = join(dataDir, name); writeFileSync(path, name); return path; };
    const [old, oldPreview, young] = [file("old.docx"), file("old.pdf"), file("young.xlsx")];
    keepSource(dataDir, old, { tool: "create_file" });
    keepSource(dataDir, young, { tool: "create_file" });
    recordRestricted(dataDir, { path: old, preview: oldPreview, threadId: "t-1", botId: "b", since: ago(8) });
    recordRestricted(dataDir, { path: young, threadId: "t-2", botId: "b", since: ago(6) });
    recordRestricted(dataDir, { path: join(dataDir, "gone.pptx"), threadId: "t-3", botId: "b", since: ago(1) });
    const removed: string[] = [];
    const lines: string[] = [];
    const swept = sweepRestrictedDocuments({ dataDir, now: NOW, retentionDays: 7, remove: (path) => { removed.push(path); rmSync(path, { force: true }); }, log: (line) => lines.push(line) });
    expect(swept).toBe(1);
    expect(removed).toEqual([old, oldPreview]);
    expect([existsSync(old), existsSync(oldPreview), existsSync(young)]).toEqual([false, false, true]);
    expect([existsSync(sourceOf(dataDir, old)), existsSync(sourceOf(dataDir, young))]).toEqual([false, true]);
    expect(JSON.parse(readFileSync(join(dataDir, "documents", "retention.json"), "utf8")).entries.map((entry: { path: string }) => entry.path)).toEqual([young]);
    expect(lines).toEqual(["documents: removed 1 file(s) made from restricted clinic data"]);
    expect(sweepRestrictedDocuments({ dataDir, now: NOW + DAY / 2, retentionDays: 7, remove: (path) => rmSync(path, { force: true }) })).toBe(0);
    expect(sweepRestrictedDocuments({ dataDir, now: NOW + DAY / 2, retentionDays: 5, remove: (path) => rmSync(path, { force: true }) })).toBe(1);
  });

  it("removes the stored input of a recorded file that was already deleted some other way", () => {
    const dataDir = scratch();
    const gone = join(dataDir, "gone.docx");
    keepSource(dataDir, gone, { tool: "create_file" });
    recordRestricted(dataDir, { path: gone, threadId: "t-1", botId: "b", since: ago(1) });
    sweepRestrictedDocuments({ dataDir, now: NOW, retentionDays: 7, remove: () => {} });
    expect(existsSync(sourceOf(dataDir, gone))).toBe(false);
  });

  it("removes a stored input whose file is no longer in the attachment store", () => {
    const dataDir = scratch();
    const store = join(dataDir, "attachments");
    mkdirSync(store);
    const kept = join(store, "kept.docx");
    writeFileSync(kept, "x");
    keepSource(dataDir, kept, { tool: "create_file" });
    keepSource(dataDir, join(store, "orphan.docx"), { tool: "create_file" });
    expect(sweepOrphanSources(dataDir, store)).toBe(1);
    expect([existsSync(sourceOf(dataDir, kept)), existsSync(sourceOf(dataDir, join(store, "orphan.docx")))]).toEqual([true, false]);
  });

  it("sweeps nothing and writes nothing when no file was recorded, and reads a broken record as empty", () => {
    const dataDir = scratch();
    expect(sweepRestrictedDocuments({ dataDir, now: NOW, retentionDays: 7, remove: () => undefined })).toBe(0);
    expect(existsSync(join(dataDir, "documents"))).toBe(false);
    recordRestricted(dataDir, { path: "/a/x.pdf", threadId: "t", botId: "b", since: ago(1) });
    writeFileSync(join(dataDir, "documents", "retention.json"), "{");
    expect(sweepRestrictedDocuments({ dataDir, now: NOW, retentionDays: 7, remove: () => undefined })).toBe(0);
  });
});

describe("the restricted clock of handed work", () => {
  const markers: Record<string, string> = { chief: "2026-11-22T00:00:00.000Z", billing: "2026-11-20T00:00:00.000Z", records: "2026-11-18T00:00:00.000Z", bad: "not a date" };
  const of = (botId: string) => markers[botId];
  const at = (botId: string) => ({ botId, threadId: `t-${botId}` });
  /** A result row, as the server writes it in the requester's conversation when handed work reports back. */
  const result = (botId: string) => ({ roomRequest: { phase: "result" }, threadRef: { botId, threadId: `t-${botId}` } });
  const rows: Record<string, object[]> = {
    "t-desk": [result("care")], "t-care": [result("records"), result("desk")], "t-lead": [result("billing")],
    "t-asked": [{ roomRequest: { phase: "request" }, threadRef: { botId: "records", threadId: "t-records" } }],
  };
  const messages = (threadId: string) => rows[threadId] ?? [];

  it("starts at the earliest restricted load of the conversation, the one that handed it work, and those whose results it holds", () => {
    expect(restrictedSinceOf(of, messages, at("desk0"))).toBeUndefined();
    expect(restrictedSinceOf(of, messages, at("chief"))).toBe(markers.chief);
    expect(restrictedSinceOf(of, messages, at("desk0"), at("chief"))).toBe(markers.chief);
    // A teammate's reply put its data here, so the file made from it goes when that data goes.
    expect(restrictedSinceOf(of, messages, at("lead"))).toBe(markers.billing);
    // Two hops down (desk <- care <- records), and a loop back does not hang.
    expect(restrictedSinceOf(of, messages, at("desk"))).toBe(markers.records);
    // Work only sent out has brought nothing back, and an unreadable date is no clock.
    expect(restrictedSinceOf(of, messages, at("asked"))).toBeUndefined();
    expect(restrictedSinceOf(of, messages, at("desk0"), at("bad"))).toBeUndefined();
    // What was handed to the one who briefed this conversation counts too: its brief can carry those figures.
    expect(restrictedSinceOf(of, messages, at("desk0"), at("lead"))).toBe(markers.billing);
    // Work answered from a room leaves a room link on its result row instead of a conversation link.
    rows["t-roomed"] = [{ roomRequest: { phase: "result" }, comm: { threadId: "t-records", withBotId: "records" } }];
    expect(restrictedSinceOf(of, messages, at("roomed"))).toBe(markers.records);
  });
});
