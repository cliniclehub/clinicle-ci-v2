import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { clinicMarkersOf, lockedRefusal, lockedRefusalText, sweepClinicData } from "./clinic-data.ts";
import { DataSheetRegistry } from "./sheet.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("lockedRefusal (E-D1)", () => {
  const departments: Record<string, string[] | null> = { ada: ["Doctors"], dan: ["Doctors", "Nursing"], bob: ["Front Desk"], boss: [], gone: null };
  const check = (people: string[] | null, locked = true, department = "Doctors") =>
    lockedRefusal({ locked, department, people, departmentsOf: (key) => departments[key] ?? null });

  it("lets a bot without finance or restricted data run for anyone", () => {
    expect(check(null, false)).toBeNull();
    expect(check(["bob"], false)).toBeNull();
  });

  it("runs only when everyone behind the conversation is in the bot's department", () => {
    expect(check(["ada"])).toBeNull();
    expect(check(["ada", "dan"])).toBeNull();
    expect(check(["ada", "bob"]), "one reader outside is enough to refuse").toEqual({ code: "not_in_department", department: "Doctors" });
    expect(check(["boss"]), "an admin outside the department gets no shortcut (E-D3)").toEqual({ code: "not_in_department", department: "Doctors" });
    expect(check(["gone"]), "a disabled person is in no department").toEqual({ code: "not_in_department", department: "Doctors" });
  });

  it("refuses a conversation that belongs to nobody, and a bot in no department", () => {
    expect(check(null)).toEqual({ code: "no_person", department: "Doctors" });
    expect(check([])).toEqual({ code: "no_person", department: "Doctors" });
    expect(check(["ada"], true, "")).toEqual({ code: "not_in_department", department: "" });
  });

  it("tells the model why, without naming anyone", () => {
    expect(lockedRefusalText("Doctors")).toBe("This bot's clinic data stays in the Doctors department, and this conversation belongs to someone outside it (or to nobody). Data tools can't be used here; other help is fine.");
  });
});

describe("sweepClinicData (E14, EK-C5, C7)", () => {
  const DAY = 24 * 60 * 60_000;
  const NOW = Date.parse("2026-11-18T12:00:00.000Z");

  function harness() {
    const botsDir = mkdtempSync(join(tmpdir(), "omb-clinic-sweep-"));
    dirs.push(botsDir);
    const frames: unknown[] = [];
    const sheets = new DataSheetRegistry({ broadcast: (frame) => frames.push(frame), dropResult: async () => {}, dir: (botId) => join(botsDir, botId) });
    const open = new Set<string>();
    const deleted: string[] = [];
    const conversation = (botId: string, threadId: string | undefined, markers: { clinicLoadedAt?: number; restrictedSince?: number }) => {
      const dir = threadId === undefined ? join(botsDir, botId) : join(botsDir, botId, "conversations", threadId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "data.duckdb"), "db");
      const iso = (at?: number) => (at === undefined ? undefined : new Date(at).toISOString());
      writeFileSync(join(dir, "sheet.json"), JSON.stringify({
        version: 1, botId, cards: [{ id: "c_1", kind: "table", title: "Contacts of Ada Lovelace", sql: "SELECT * FROM ci_patient_contacts", result: "c_1", status: "ready", by: "bot", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
        sources: [{ name: "ci_patient_contacts", kind: "connector", source: "sqlserver://weller-restricted", rowCount: 2, columns: [], loadedAt: "2026-11-01T00:00:00.000Z" }],
        updatedAt: "2026-11-01T00:00:00.000Z", seq: 1, clinicLoadedAt: iso(markers.clinicLoadedAt), restrictedSince: iso(markers.restrictedSince),
      }));
      return dir;
    };
    const sweep = () => sweepClinicData({
      botsDir, now: NOW,
      deleteConversation: async (botId, threadId) => {
        if (open.has(`${botId}/${threadId}`)) return false;
        deleted.push(`${botId}/${threadId}`);
        rmSync(join(botsDir, botId, "conversations", threadId, "data.duckdb"), { force: true });
        return true;
      },
      deleteBotDatabase: async (botId) => {
        if (open.has(botId)) return false;
        deleted.push(botId);
        rmSync(join(botsDir, botId, "data.duckdb"), { force: true });
        return true;
      },
      expire: (botId, threadId, restricted) => sheets.for(botId, threadId).expire({ code: "expired", message: restricted ? "restricted" : "clinic", errorKey: restricted ? "serverError.data.expired" : "serverError.data.expiredClinic" }),
    });
    return { botsDir, sheets, frames, open, deleted, conversation, sweep };
  }

  it("removes a conversation's database after 7 days of clinic data and says so on its cards", async () => {
    const { sheets, frames, deleted, conversation, sweep } = harness();
    const old = conversation("doc", "t-old", { clinicLoadedAt: NOW - 8 * DAY, restrictedSince: NOW - 8 * DAY });
    conversation("doc", "t-new", { clinicLoadedAt: NOW - 6 * DAY, restrictedSince: NOW - 6 * DAY });
    conversation("doc", "t-plain", {});
    expect(await sweep()).toBe(1);
    expect(deleted).toEqual(["doc/t-old"]);
    const sheet = sheets.for("doc", "t-old").sheet();
    expect(sheet.sources).toEqual([]);
    expect(sheet.cards[0]).toMatchObject({ result: null, status: "failed", error: { code: "expired", errorKey: "serverError.data.expired" } });
    expect(sheet.cards[0]).not.toHaveProperty("sql");
    expect(frames).toHaveLength(1);
    const stored = JSON.parse(readFileSync(join(old, "sheet.json"), "utf8"));
    expect(stored).not.toHaveProperty("restrictedSince");
    expect(stored).not.toHaveProperty("clinicLoadedAt");
    expect(await sweep(), "an expired conversation is not swept again").toBe(0);
  });

  it("removes general and finance clinic loads after the same period (EK-C7)", async () => {
    const { sheets, deleted, conversation, sweep } = harness();
    conversation("fin", "t-1", { clinicLoadedAt: NOW - 7 * DAY - 1 });
    expect(await sweep()).toBe(1);
    expect(deleted).toEqual(["fin/t-1"]);
    expect(sheets.for("fin", "t-1").sheet().cards[0]!.error).toMatchObject({ errorKey: "serverError.data.expiredClinic" });
  });

  it("EK-C14: sweeps a bot's own database where clinic data was loaded off a clinic server, idle only", async () => {
    const { botsDir, sheets, open, deleted, conversation, sweep } = harness();
    const dir = conversation("solo", undefined, { clinicLoadedAt: NOW - 8 * DAY });
    conversation("fresh", undefined, { clinicLoadedAt: NOW - 2 * DAY });
    open.add("solo");
    expect(await sweep()).toBe(0);
    expect(existsSync(join(dir, "data.duckdb"))).toBe(true);
    open.clear();
    expect(await sweep()).toBe(1);
    expect(deleted).toEqual(["solo"]);
    expect(existsSync(join(dir, "data.duckdb"))).toBe(false);
    expect(existsSync(join(botsDir, "fresh", "data.duckdb"))).toBe(true);
    expect(sheets.for("solo").sheet().cards[0]).toMatchObject({ status: "failed", error: { errorKey: "serverError.data.expiredClinic" } });
    expect(sheets.for("solo").sheet()).not.toHaveProperty("threadId");
  });

  it("leaves an open database for the next run, and expires the sheet only once it is gone (EK-C9)", async () => {
    const { sheets, open, deleted, conversation, sweep, frames } = harness();
    conversation("doc", "t-busy", { clinicLoadedAt: NOW - 9 * DAY, restrictedSince: NOW - 9 * DAY });
    open.add("doc/t-busy");
    expect(await sweep()).toBe(0);
    expect(deleted).toEqual([]);
    expect(frames).toEqual([]);
    expect(sheets.for("doc", "t-busy").sheet().cards[0]).toMatchObject({ status: "ready" });
    open.clear();
    expect(await sweep()).toBe(1);
    expect(sheets.for("doc", "t-busy").sheet().cards[0]).toMatchObject({ status: "failed" });
  });
});

describe("clinicMarkersOf", () => {
  it("reads the conversation's sheet and the bot's own, the earlier restricted load first", () => {
    const botsDir = mkdtempSync(join(tmpdir(), "omb-markers-"));
    dirs.push(botsDir);
    const sheet = (dir: string, markers: object) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "sheet.json"), JSON.stringify(markers)); };
    expect(clinicMarkersOf(botsDir, "bot", "t-1")).toEqual({});
    sheet(join(botsDir, "bot", "conversations", "t-1"), { restrictedSince: "2026-11-20T00:00:00.000Z" });
    expect(clinicMarkersOf(botsDir, "bot", "t-1")).toEqual({ restrictedSince: "2026-11-20T00:00:00.000Z" });
    sheet(join(botsDir, "bot"), { restrictedSince: "2026-11-18T00:00:00.000Z", clinicLoadedAt: "2026-11-17T00:00:00.000Z" });
    expect(clinicMarkersOf(botsDir, "bot", "t-1")).toEqual({ restrictedSince: "2026-11-18T00:00:00.000Z", clinicLoadedAt: "2026-11-17T00:00:00.000Z" });
    expect(clinicMarkersOf(botsDir, "bot", "../../etc")).toEqual({ restrictedSince: "2026-11-18T00:00:00.000Z", clinicLoadedAt: "2026-11-17T00:00:00.000Z" });
  });
});
