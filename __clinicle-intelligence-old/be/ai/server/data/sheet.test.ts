import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DataBroadcast } from "../../shared/data-surface.ts";
import { DataSheetRegistry, DataSheetStore, SHEET_FILE } from "./sheet.ts";

const dirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-sheet-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function store(dir: string, extra: Partial<ConstructorParameters<typeof DataSheetStore>[0]> = {}) {
  const frames: DataBroadcast[] = [];
  const dropped: string[] = [];
  const sheet = new DataSheetStore({
    botId: "bot-1", dir,
    broadcast: (frame) => frames.push(frame),
    dropResult: async (name) => { dropped.push(name); },
    ...extra,
  });
  return { sheet, frames, dropped };
}

describe("DataSheetStore", () => {
  it("appends cards with increasing ids, updates in place and never reuses an id", async () => {
    const dir = freshDir();
    const { sheet, frames } = store(dir);
    const first = await sheet.addCard({ kind: "table", title: "Orders", sql: "SELECT 1", by: "bot" });
    const second = await sheet.addCard({ kind: "chart", title: "Revenue", sql: "SELECT 2", by: "bot", status: "ready" });
    expect([first.id, second.id]).toEqual(["c_1", "c_2"]);
    expect(first.status).toBe("running");
    expect(second.status).toBe("ready");

    const updated = sheet.updateCard("c_1", { title: "Orders (paid)", status: "ready", rowCount: 10, result: "c_1" });
    expect(updated).toMatchObject({ id: "c_1", title: "Orders (paid)", status: "ready", rowCount: 10, createdAt: first.createdAt });
    expect(sheet.cards().map((card) => card.id)).toEqual(["c_1", "c_2"]);
    expect(sheet.updateCard("c_9", { title: "x" })).toBeUndefined();

    await sheet.removeCard("c_2");
    const third = await sheet.addCard({ kind: "table", title: "Again", by: "person" });
    expect(third.id).toBe("c_3");
    expect(sheet.nextResultName()).toBe("q_4");
    expect(frames.length).toBe(5);
    expect(frames.at(-1)).toMatchObject({ kind: "data", botId: "bot-1" });
    expect((frames.at(-1)!.sheet as unknown as Record<string, unknown>).seq).toBeUndefined();
    expect(frames.at(-1)!.sheet.cards.map((card) => card.id)).toEqual(["c_1", "c_3"]);
  });

  it("persists across stores, keeps the counter, and fails a card left running by a restart", async () => {
    const dir = freshDir();
    const { sheet } = store(dir);
    await sheet.addCard({ kind: "table", title: "Running", sql: "SELECT 1", by: "bot" });
    await sheet.addCard({ kind: "table", title: "Done", sql: "SELECT 2", by: "bot", status: "ready" });
    await sheet.removeCard("c_2");
    const written = JSON.parse(readFileSync(join(dir, SHEET_FILE), "utf8"));
    expect(written.seq).toBe(2);

    const reopened = store(dir).sheet;
    const cards = reopened.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ id: "c_1", status: "failed", error: { code: "cancelled" } });
    const next = await reopened.addCard({ kind: "text", title: "Note", text: "hi", by: "person", status: "ready" });
    expect(next.id).toBe("c_3");
  });

  it("persists query-only allocations without changing or broadcasting the visible sheet", () => {
    const dir = freshDir();
    const { sheet, frames } = store(dir);
    const before = sheet.sheet();
    expect(sheet.nextResultName()).toBe("q_1");
    expect(sheet.nextResultName()).toBe("q_2");
    expect(sheet.sheet()).toEqual(before);
    expect(frames).toEqual([]);
    expect(store(dir).sheet.nextResultName()).toBe("q_3");
  });

  it("keeps result allocations made after the last visible card change", async () => {
    const dir = freshDir();
    const { sheet } = store(dir);
    await sheet.addCard({ kind: "text", title: "Note", text: "hi", by: "person", status: "ready" });
    expect(sheet.nextResultName()).toBe("q_2");
    const reopened = store(dir).sheet;
    expect(reopened.nextResultName()).toBe("q_3");
    expect((await reopened.addCard({ kind: "text", title: "Next", by: "person" })).id).toBe("c_4");
  });

  it("prunes the oldest unpinned card first and drops its result table", async () => {
    const dir = freshDir();
    const { sheet, dropped } = store(dir, { cardsMax: 3 });
    await sheet.addCard({ kind: "table", title: "a", by: "bot", status: "ready", result: "c_1", pinned: true });
    await sheet.addCard({ kind: "table", title: "b", by: "bot", status: "ready", result: "c_2" });
    await sheet.addCard({ kind: "table", title: "c", by: "bot", status: "ready", result: "c_3" });
    await sheet.addCard({ kind: "table", title: "d", by: "bot", status: "ready", result: "c_4" });
    expect(sheet.cards().map((card) => card.id)).toEqual(["c_1", "c_3", "c_4"]);
    expect(dropped).toEqual(["c_2"]);
    sheet.updateCard("c_3", { pinned: true });
    sheet.updateCard("c_4", { pinned: true });
    await sheet.addCard({ kind: "table", title: "e", by: "bot", status: "ready", result: "c_5" });
    expect(sheet.cards().map((card) => card.id)).toEqual(["c_3", "c_4", "c_5"]);
    expect(dropped).toEqual(["c_2", "c_1"]);
  });

  it("starts empty from an unreadable or foreign file instead of failing the turn", () => {
    const dir = freshDir();
    writeFileSync(join(dir, SHEET_FILE), "{not json");
    expect(store(dir).sheet.sheet()).toMatchObject({ version: 1, botId: "bot-1", cards: [], sources: [] });
    writeFileSync(join(dir, SHEET_FILE), JSON.stringify({ version: 2, cards: "nope" }));
    expect(store(dir).sheet.cards()).toEqual([]);
  });

  it("records sources by name, replacing an earlier load of the same table, and carries no catalog copy", () => {
    const dir = freshDir();
    const { sheet, frames } = store(dir);
    const base = { kind: "csv" as const, source: "/tmp/orders.csv", rowCount: 3, columns: [], loadedAt: "2026-10-09T00:00:00.000Z" };
    sheet.recordSource({ name: "orders", ...base });
    sheet.recordSource({ name: "orders", ...base, rowCount: 5 });
    sheet.recordSource({ name: "people", ...base });
    expect(frames).toHaveLength(3);
    expect(sheet.sheet().sources.map((source) => [source.name, source.rowCount])).toEqual([["orders", 5], ["people", 3]]);
    expect(sheet.sheet()).not.toHaveProperty("tables");
    expect(JSON.parse(readFileSync(join(dir, SHEET_FILE), "utf8"))).not.toHaveProperty("tables");
    sheet.removeSource("orders");
    expect(sheet.sheet().sources.map((source) => source.name)).toEqual(["people"]);
  });

  it("hands out one store per bot through the registry", async () => {
    const dir = freshDir();
    const dropped: string[] = [];
    const registry = new DataSheetRegistry({ broadcast: () => {}, dropResult: async (botId, name) => { dropped.push(`${botId}:${name}`); }, dir: (botId) => join(dir, botId) });
    expect(registry.for("b1")).toBe(registry.for("b1"));
    expect(registry.for("b1")).not.toBe(registry.for("b2"));
    await registry.for("b1").addCard({ kind: "table", title: "t", by: "bot", status: "ready", result: "c_1" });
    await registry.for("b1").removeCard("c_1");
    expect(dropped).toEqual(["b1:c_1"]);
    registry.forget("b1");
    expect(registry.for("b1").cards()).toEqual([]);
    await registry.for("b2").addCard({ kind: "text", title: "note", text: "x", by: "person", status: "ready" });
    expect(existsSync(join(dir, "b2", SHEET_FILE))).toBe(true);
    registry.delete("b2");
    expect(existsSync(join(dir, "b2", SHEET_FILE))).toBe(false);
    expect(registry.for("b2").cards()).toEqual([]);
  });

  // E§2.6 and EK-C8: on a clinic server each conversation has a sheet of its own, and its prunes touch only its database.
  it("keeps a sheet per conversation in conversations/<thread>, apart from the bot's own, with the thread on every frame", async () => {
    const dir = freshDir();
    const frames: DataBroadcast[] = [];
    const dropped: string[] = [];
    const registry = new DataSheetRegistry({ broadcast: (frame) => frames.push(frame), dropResult: async (botId, name, threadId) => { dropped.push(`${botId}/${threadId ?? "-"}:${name}`); }, dir: (botId) => join(dir, botId) });
    await registry.for("b1").addCard({ kind: "text", title: "the bot's own", text: "x", by: "person", status: "ready" });
    const legacy = readFileSync(join(dir, "b1", SHEET_FILE), "utf8");
    const ada = registry.for("b1", "t-ada");
    expect(registry.for("b1", "t-ada")).toBe(ada);
    expect(ada).not.toBe(registry.for("b1"));
    expect(ada).not.toBe(registry.for("b1", "t-bob"));
    expect(ada.cards()).toEqual([]);
    const card = await ada.addCard({ kind: "table", title: "Ada's", by: "bot", status: "ready", result: "q_1" });
    expect(existsSync(join(dir, "b1", "conversations", "t-ada", SHEET_FILE))).toBe(true);
    expect(frames.at(-1)).toMatchObject({ kind: "data", botId: "b1", threadId: "t-ada" });
    expect(frames.at(-1)!.sheet).toMatchObject({ botId: "b1", threadId: "t-ada" });
    expect(registry.for("b1", "t-bob").cards()).toEqual([]);
    await ada.removeCard(card.id);
    expect(dropped).toEqual(["b1/t-ada:q_1"]);
    expect(readFileSync(join(dir, "b1", SHEET_FILE), "utf8")).toBe(legacy);
    registry.delete("b1", "t-ada");
    expect(existsSync(join(dir, "b1", "conversations", "t-ada", SHEET_FILE))).toBe(false);
    expect(existsSync(join(dir, "b1", SHEET_FILE))).toBe(true);
    await registry.for("b1", "t-bob").addCard({ kind: "text", title: "Bob's", text: "x", by: "person", status: "ready" });
    registry.delete("b1");
    expect(registry.for("b1", "t-bob").cards(), "the bot's own sheet goes alone").toHaveLength(1);
  });

  it("refuses a conversation id that is not a folder name", () => {
    const registry = new DataSheetRegistry({ broadcast: () => {}, dropResult: async () => {}, dir: (botId) => join(freshDir(), botId) });
    for (const threadId of ["..", "a/b", ""]) expect(() => registry.for("b1", threadId), threadId).toThrow();
  });

  it("lets go of conversation sheets beyond its cap, oldest first, never one with a card still running", async () => {
    const dir = freshDir();
    const registry = new DataSheetRegistry({ broadcast: () => {}, dropResult: async () => {}, dir: (botId) => join(dir, botId), conversationsMax: 2 });
    const first = registry.for("b1", "t-1");
    await first.addCard({ kind: "table", title: "running", by: "bot", status: "running" });
    const second = registry.for("b1", "t-2");
    registry.for("b1", "t-3");
    expect(registry.for("b1", "t-1"), "a running card keeps its store").toBe(first);
    expect(registry.for("b1", "t-2")).not.toBe(second);
  });

  it("never lets go of a sheet someone holds, so one conversation never has two stores", async () => {
    const dir = freshDir();
    const registry = new DataSheetRegistry({ broadcast: () => {}, dropResult: async () => {}, dir: (botId) => join(dir, botId), conversationsMax: 1 });
    const held = registry.acquire("b1", "t-1");
    registry.for("b1", "t-2");
    registry.for("b1", "t-3");
    expect(registry.for("b1", "t-1"), "held through the trims").toBe(held);
    await held.addCard({ kind: "text", title: "from the long call", text: "x", by: "bot", status: "ready" });
    expect(registry.acquire("b1", "t-1")).toBe(held);
    registry.release(held);
    registry.release(held);
    registry.for("b1", "t-4");
    const again = registry.for("b1", "t-1");
    expect(again, "let go once nobody holds it").not.toBe(held);
    expect(again.cards().map((card) => card.title)).toEqual(["from the long call"]);
  });

  it("a deleted conversation's sheet writes nothing more, even from a store still held", async () => {
    const dir = freshDir();
    const frames: DataBroadcast[] = [];
    const registry = new DataSheetRegistry({ broadcast: (frame) => frames.push(frame), dropResult: async () => {}, dir: (botId) => join(dir, botId) });
    const sheet = registry.acquire("b1", "t-1");
    const card = await sheet.addCard({ kind: "table", title: "Ada's visits", sql: "SELECT 1", by: "bot", status: "running" });
    registry.delete("b1", "t-1");
    const before = frames.length;
    sheet.updateCard(card.id, { status: "failed" });
    sheet.nextResultName();
    await sheet.addCard({ kind: "text", title: "late", text: "x", by: "bot" });
    sheet.recordSource({ name: "s", kind: "file", source: "x" } as never);
    expect(existsSync(join(dir, "b1", "conversations", "t-1"))).toBe(false);
    expect(frames).toHaveLength(before);
    registry.release(sheet);
    expect(registry.for("b1", "t-2")).not.toBe(sheet);
  });

  // EK-C5: once a conversation's data is removed, no source, result, SQL or text is left on its sheet.
  it("expires every card and source, keeping titles and ids, and tells the conversation", async () => {
    const dir = freshDir();
    const { sheet, frames } = store(dir, { threadId: "t-1" });
    await sheet.addCard({ kind: "table", title: "Visits", sql: "SELECT name FROM patients", by: "bot", status: "ready", result: "c_1", rowCount: 4 });
    await sheet.addCard({ kind: "text", title: "Notes", text: "Ada Lovelace came twice", by: "bot", status: "ready" });
    sheet.recordSource({ name: "patients", kind: "connector", source: "clinic:x/y" } as never);
    const error = { code: "expired" as const, message: "removed", errorKey: "serverError.data.expired" };
    sheet.expire(error);
    expect(sheet.sheet().sources).toEqual([]);
    for (const card of sheet.cards()) {
      expect(card).toMatchObject({ status: "failed", result: null, error });
      expect(card).not.toHaveProperty("sql");
      expect(card).not.toHaveProperty("text");
      expect(card).not.toHaveProperty("rowCount");
    }
    expect(sheet.cards().map((card) => [card.id, card.title])).toEqual([["c_1", "Visits"], ["c_2", "Notes"]]);
    expect(readFileSync(join(dir, SHEET_FILE), "utf8")).not.toMatch(/patients|Lovelace/);
    expect(frames.at(-1)).toMatchObject({ kind: "data", threadId: "t-1" });
  });
});
