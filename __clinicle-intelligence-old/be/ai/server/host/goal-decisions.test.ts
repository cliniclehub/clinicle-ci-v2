import { describe, expect, it } from "vitest";
import { createGoalDecisions, GOAL_DECIDE_REFUSAL } from "./goal-decisions.ts";

const lead = { botId: "lead", threadId: "room-thread", generation: "gen-1" };

describe("a goal_decide decision is bound to one coordinator turn", () => {
  it("records only from the bound turn's bot, conversation and generation, last call winning", () => {
    const decisions = createGoalDecisions();
    const slot = decisions.open({ runId: "goal-1", botId: "lead", threadId: "room-thread", room: true });
    // Before dispatch binds a generation nothing can record.
    expect(decisions.record(lead, { status: "completed", detail: "early" })).toMatchObject({ ok: false, status: 403 });
    expect(decisions.bind(slot, { ...lead, botId: "worker" })).toBe(false);
    expect(decisions.bind(slot, lead)).toBe(true);
    for (const other of [{ ...lead, botId: "worker" }, { ...lead, threadId: "other" }, { ...lead, generation: "gen-2" }]) {
      expect(decisions.record(other, { status: "completed", detail: "steal" }), JSON.stringify(other)).toEqual({ ok: false, status: 403, error: GOAL_DECIDE_REFUSAL });
    }
    expect(decisions.record(lead, { status: "blocked", detail: "first" })).toMatchObject({ ok: true });
    expect(decisions.record(lead, { status: "continue", next: "scout", instruction: "Check the figures" })).toMatchObject({ ok: true });
    expect(decisions.close(slot)).toEqual({ status: "continue", next: "scout", instruction: "Check the figures" });
    // A closed slot takes nothing, from the same turn either.
    expect(decisions.record(lead, { status: "completed", detail: "late" })).toMatchObject({ ok: false, status: 403 });
    expect(slot.decision).toEqual({ status: "continue", next: "scout", instruction: "Check the figures" });
  });

  it("holds a call to the envelope's rules, placeholders included, and keeps the earlier decision", () => {
    const decisions = createGoalDecisions();
    const slot = decisions.open({ runId: "goal-1", botId: "lead", threadId: "room-thread", room: false });
    decisions.bind(slot, lead);
    decisions.record(lead, { status: "completed", detail: "Done." });
    for (const bad of [{ status: "continue", next: "scout" }, { status: "continue", next: "scout", instruction: "Your next step" }, { status: "completed" }, { status: "done", detail: "x" }, null, ["completed"]]) {
      expect(decisions.record(lead, bad), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    }
    expect(decisions.close(slot)).toEqual({ status: "completed", detail: "Done." });
  });

  it("follows a setup retry to the turn's new generation", () => {
    const decisions = createGoalDecisions();
    const slot = decisions.open({ runId: "goal-1", botId: "lead", threadId: "room-thread", room: true });
    decisions.bind(slot, lead);
    decisions.bind(slot, { ...lead, generation: "gen-retry" });
    expect(decisions.record(lead, { status: "completed", detail: "x" })).toMatchObject({ ok: false, status: 403 });
    expect(decisions.record({ ...lead, generation: "gen-retry" }, { status: "completed", detail: "x" })).toMatchObject({ ok: true });
  });
});
