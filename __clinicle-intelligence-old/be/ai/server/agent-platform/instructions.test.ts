import { describe, expect, it } from "vitest";

import { PLATFORM_INSTRUCTIONS, PLATFORM_SQL_INSTRUCTIONS, platformInstructions } from "./instructions.ts";

describe("the governed capabilities prompt", () => {
  it("tells a bot granted live SQL to ask the catalog first and never to answer from an old sqlserver:// copy", () => {
    expect(platformInstructions(false)).toBe(PLATFORM_INSTRUCTIONS);
    expect(platformInstructions(true)).toBe(`${PLATFORM_INSTRUCTIONS}\n${PLATFORM_SQL_INSTRUCTIONS}`);
    expect(PLATFORM_SQL_INSTRUCTIONS).toMatch(/call data_ask first/);
    expect(PLATFORM_SQL_INSTRUCTIONS).toMatch(/never answer a question about the live database from it/);
  });
});
