import { describe, expect, it } from "vitest";

import { suggestedName } from "./WebhookTrigger";

describe("a webhook's name when the person gives none", () => {
  it("is the instructions' first sentence, cut at a whole word when it runs long", () => {
    expect(suggestedName("Draft a short note. Then file it")).toBe("Draft a short note");
    expect(suggestedName("Draft a two-line invoice note for the made-up visit in the event data.")).toBe("Draft a two-line invoice note for the made-up visit in the…");
    expect(suggestedName("Draft a two-line invoice note for the made-up visit in thee event")).toBe("Draft a two-line invoice note for the made-up visit in thee…");
    expect(suggestedName("")).toBe("Bot automation");
  });
});
