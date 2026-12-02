// The cards only an owner or admin answers on a clinic server (roles-and-access SPEC-P6 §0.R R-D6). A custom clinic role
// holding bots.approve at `all` raises the card routes to the admin scope (permissions/gate.ts); that scope alone never
// approves these, the person's own role must be owner or admin too. index.ts cardAnswerRefusal and clinicSetupCardRefusal.

interface AnsweredCard {
  teamSetupRequest?: unknown; webhookRequest?: unknown; appTriggerRequest?: unknown; mcpRequest?: unknown;
  teamMemoryRequest?: unknown; outsideWrite?: unknown;
}

/** MCP server, webhook, team setup and app trigger cards: a bot set up to reach further. */
export const adminsOnlyCard = (card: AnsweredCard | undefined): boolean =>
  Boolean(card && (card.teamSetupRequest || card.webhookRequest || card.appTriggerRequest || card.mcpRequest));

/** Shared team memory to review, and what came in from outside to save: a workspace admin's. */
export const adminReviewedCard = (card: AnsweredCard | undefined): boolean => Boolean(card && (card.teamMemoryRequest || card.outsideWrite));

/** The admin scope and an owner's or admin's own role (peopleHost.roleOf), not the scope a custom role raises a route to. */
export const answersAsAdmin = (scopes: readonly string[], role: string): boolean => scopes.includes("admin") && (role === "owner" || role === "admin");
