// @vitest-environment happy-dom
// E3 fix: a receipt belongs to the conversation it sits in, not to the viewer's own open conversation. In a room two members
// may each hold a different `c_1`; the chip must read, draw and open the room's.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { dataKey } from "@/lib/data-scope";

const dispatch = vi.fn();
const store = vi.hoisted(() => ({ state: { bots: [{ id: "bot", threadId: "mine" }], dataSheets: {} as Record<string, unknown> } }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: store.state, dispatch }) }));
vi.mock("./data/DataChart", () => ({
  DataChart: (props: { rowCount?: number }) => createElement("div", { "data-testid": "data-chart", "data-rows": String(props.rowCount) }),
}));
import { DataResultChip } from "./DataResultChip";

const chart = (rows: number) => ({
  id: "c_1", kind: "chart", title: "Revenue", sql: "SELECT 1", result: "r", rowCount: rows, status: "ready", vegaLite: { mark: "bar" },
  by: "bot", createdAt: "2026-11-18T00:00:00Z", updatedAt: "2026-11-18T00:00:00Z",
});
const sheet = (threadId: string, rows: number) => ({ version: 1, botId: "bot", threadId, cards: [chart(rows)], sources: [], updatedAt: "2026-11-18T00:00:00Z" });
const message = { id: "m", at: 1, role: "bot", kind: "activity", tool: { name: "data_show", ok: true }, dataResult: { botId: "bot", cardId: "c_1", title: "Revenue", kind: "chart" } } as Message;

describe("a receipt in a room", () => {
  it("draws the room conversation's c_1, not the member's own, and opens that conversation's Data", () => {
    store.state.dataSheets = { [dataKey("bot", "mine")]: sheet("mine", 111), [dataKey("bot", "room")]: sheet("room", 222) };
    dispatch.mockClear();
    const container = document.createElement("div");
    const root = createRoot(container);
    flushSync(() => root.render(createElement(DataResultChip, { message, threadId: "room" })));
    expect(container.querySelector<HTMLElement>("[data-testid=data-chart]")!.dataset.rows).toBe("222");
    flushSync(() => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Open"))!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "openDataResult", botId: "bot", cardId: "c_1", threadId: "room" });
    flushSync(() => root.unmount());
  });

  it("asks for the room conversation's sheet when it is not loaded", () => {
    store.state.dataSheets = { [dataKey("bot", "mine")]: sheet("mine", 111) };
    dispatch.mockClear();
    const container = document.createElement("div");
    const root = createRoot(container);
    flushSync(() => root.render(createElement(DataResultChip, { message, threadId: "room-2" })));
    expect(dispatch.mock.calls.map(([action]) => [action.type, action.threadId])).toEqual([["loadDataSheet", "room-2"]]);
    flushSync(() => root.unmount());
  });
});
