// SPEC-P6 §0.R R-D6: which cards only an owner or admin answers, whatever scope a custom role raises the card routes to.
// admin-only-cards.e2e.test.ts answers the MCP, webhook, team setup and team-memory cards on a real server; the app trigger
// and the outside-write save card, which need a connected app or a Cloud guest to appear, are pinned here.
import { describe, expect, it } from "vitest";

import { adminReviewedCard, adminsOnlyCard, answersAsAdmin } from "./admin-only-cards.ts";

describe("admins-only cards (R-D6)", () => {
  it("are the MCP server, webhook, team setup and app trigger cards", () => {
    for (const kind of ["mcpRequest", "webhookRequest", "teamSetupRequest", "appTriggerRequest"]) expect([kind, adminsOnlyCard({ [kind]: {} })]).toEqual([kind, true]);
    for (const kind of ["profileRequest", "modelRequest", "skillRequest", "teamMemoryRequest", "outsideWrite"]) expect([kind, adminsOnlyCard({ [kind]: {} } as never)]).toEqual([kind, false]);
    expect(adminsOnlyCard(undefined)).toBe(false);
  });

  it("leave team-memory review and the outside-write save card to a workspace admin", () => {
    expect([adminReviewedCard({ teamMemoryRequest: {} }), adminReviewedCard({ outsideWrite: {} }), adminReviewedCard({ appTriggerRequest: {} }), adminReviewedCard(undefined)])
      .toEqual([true, true, false, false]);
  });

  it("are answered by the owner and an admin, not by staff whose custom role raised them to the admin scope", () => {
    expect([answersAsAdmin(["admin", "client"], "owner"), answersAsAdmin(["admin", "client"], "admin")]).toEqual([true, true]);
    expect([answersAsAdmin(["admin", "client"], "staff"), answersAsAdmin(["admin", "client"], "platform"), answersAsAdmin(["client"], "admin")])
      .toEqual([false, false, false]);
  });
});
