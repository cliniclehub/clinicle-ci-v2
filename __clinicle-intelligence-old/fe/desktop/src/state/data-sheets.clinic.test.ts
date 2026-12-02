// E3 (E-K10): a clinic server keeps one Data sheet per conversation. A frame for one conversation never replaces another's,
// and a sheet read for a conversation is filed under it.
import { describe, expect, it } from "vitest";
import type { DataSheet } from "../../../../be/ai/shared/data-surface";
import { dataKey, dataRoute } from "@/lib/data-scope";
import { dataSheetFromResponse, initialState, reducer } from "./store";

const sheet = (ids: string[], threadId?: string): DataSheet => ({
  version: 1, botId: "bot", ...(threadId ? { threadId } : {}), updatedAt: "2026-11-18T10:00:00.000Z", sources: [],
  cards: ids.map((id) => ({ id, kind: "table", title: id, status: "ready", by: "bot", createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z" })),
});

describe("data sheets by conversation", () => {
  it("keeps each conversation's sheet apart, and the bot's own sheet off a clinic server", () => {
    let state = reducer(initialState, { type: "dataSheet", sheet: sheet(["a"], "t1"), threadId: "t1" });
    state = reducer(state, { type: "dataSheet", sheet: sheet(["b"], "t2"), threadId: "t2" });
    state = reducer(state, { type: "dataSheet", sheet: sheet(["plain"]) });
    expect(state.dataSheets[dataKey("bot", "t1")]!.cards.map((card) => card.id)).toEqual(["a"]);
    expect(state.dataSheets[dataKey("bot", "t2")]!.cards.map((card) => card.id)).toEqual(["b"]);
    expect(state.dataSheets.bot!.cards.map((card) => card.id)).toEqual(["plain"]);
    state = reducer(state, { type: "dataSheet", sheet: sheet(["a2"], "t1") });
    expect(state.dataSheets[dataKey("bot", "t1")]!.cards.map((card) => card.id), "a frame's own sheet names its conversation").toEqual(["a2"]);
    expect(state.dataSheets[dataKey("bot", "t2")]!.cards.map((card) => card.id)).toEqual(["b"]);
  });

  it("files a read sheet under the conversation the server names on it, and under the bot when it names none", () => {
    expect(dataSheetFromResponse({ sheet: sheet(["x"], "t9") }, "bot").threadId).toBe("t9");
    expect(dataSheetFromResponse({ sheet: sheet(["x"]) }, "bot").threadId, "a server off clinic mode names none, whatever was asked").toBeUndefined();
    const state = reducer(initialState, { type: "dataSheet", sheet: dataSheetFromResponse({ sheet: sheet(["x"]) }, "bot") });
    expect(Object.keys(state.dataSheets)).toEqual(["bot"]);
  });

  it("puts the conversation on a route, after any query already there", () => {
    expect(dataRoute("/api/bots/b/data", "t 1")).toBe("/api/bots/b/data?threadId=t%201");
    expect(dataRoute("/api/bots/b/data/tables/x/histogram?column=c", "t1")).toBe("/api/bots/b/data/tables/x/histogram?column=c&threadId=t1");
    expect(dataRoute("/api/bots/b/data")).toBe("/api/bots/b/data");
  });
});
