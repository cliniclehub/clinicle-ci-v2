// goal_decide's internal call: a goal lead records its turn's decision (host/goal-decisions.ts). Runs inside index.ts's
// /api/internal/ block, after the capability bearer is checked; the capability's bot, conversation and generation are the
// turn, never anything the body says.
import type { ServerResponse } from "node:http";

import type { GoalDecisions, GoalDecisionTurn } from "../host/goal-decisions.ts";
import type { json as sendJson } from "../harness/http.ts";
import { PASS } from "./table.ts";

export interface GoalDecideRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  turn: GoalDecisionTurn;
  readBody: () => Promise<unknown>;
}

export function createGoalDecideRoute(decisions: Pick<GoalDecisions, "record">) {
  return async ({ method, path, res, json, turn, readBody }: GoalDecideRouteContext): Promise<typeof PASS | void> => {
    if (method !== "POST" || path !== "/api/internal/goal-decide") return PASS;
    const recorded = decisions.record(turn, await readBody());
    return recorded.ok ? json(res, 201, { recorded: true, status: recorded.decision.status }) : json(res, recorded.status, { error: recorded.error });
  };
}
