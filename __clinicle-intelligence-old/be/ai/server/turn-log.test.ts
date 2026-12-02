import { describe, expect, it } from "vitest";
import { turnFailedLogLine, turnStartLogLine } from "./turn-log.ts";

describe("turnStartLogLine", () => {
  const turn = { botId: "bot-1", images: 0, depth: 0, card: false };

  it("names the turn, so a stuck one can be traced", () => {
    expect(turnStartLogLine(turn)).toBe("[omb-turn] bot=bot-1 images=0 depth=0 card=false");
  });

  it("never logs the message, even when a caller hands it over", () => {
    const line = turnStartLogLine({ ...turn, text: "what is six times seven" } as typeof turn);
    expect(line).toBe("[omb-turn] bot=bot-1 images=0 depth=0 card=false");
  });
});

describe("turnFailedLogLine", () => {
  const row = { botId: "bot-1", instanceId: "openaiCompat", model: "m-1" };

  it("names a failed turn and the class of its error, never the error's text", () => {
    const line = turnFailedLogLine({ ...row, outcome: { status: "error", reason: "request timed out while reading SECRET-NOTE" } });
    expect(line).toBe('[omb-turn-failed] bot=bot-1 engine=openaiCompat model="m-1" reason=timeout');
  });

  it("calls an unrecognised or missing reason other", () => {
    expect(turnFailedLogLine({ ...row, outcome: { status: "error" } })).toContain(" reason=other");
  });

  it("says nothing about a turn that did not fail", () => {
    for (const outcome of [undefined, { status: "ok" as const }, { status: "interrupted" as const }]) {
      expect(turnFailedLogLine({ ...row, outcome })).toBeNull();
    }
  });
});
