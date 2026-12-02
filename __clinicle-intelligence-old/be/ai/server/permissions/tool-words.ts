// What a refused tool call says to the model (docs/features/roles-and-access/SPEC.md §B-3.8, S-5): the tool returns it as
// its result, like G3's walls (host/handoff-walls.ts), so no system-prompt line is needed. Neither names a bot, a room or
// an item the person cannot see.
import type { PermissionKey } from "./catalog.ts";
import type { ItemRef } from "./resolve.ts";

export const ACCESS_TOOL_REFUSED = "The person you are working for doesn't have permission to do this here, so nothing was done. Tell them in one plain sentence: \"I can't do that for you: your permissions don't include it. An admin can change them in People.\" Don't try another way, and never use computer control to get around this.";
export const ACCESS_TOOL_UNPROVEN = "No person's own request is behind this work, so it may do only what every staff member may, and this is not among that. Nothing was done. Say so plainly, and never use computer control to get around this.";

/** An /api/internal/* route's check of the person the turn provably acts for (handoffWalls.asker): null lets it run. */
export type ToolRefusal = (capability: { threadId: string; generation?: string }, key: PermissionKey, item?: ItemRef) => string | null;
