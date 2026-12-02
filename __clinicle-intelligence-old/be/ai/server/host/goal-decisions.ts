// A goal lead's decision recorded with goal_decide, bound to one coordinator turn of one goal run.
// Security invariant: only the turn the slot was opened for can record into it. The slot names the run, the bot and the
// conversation; the turn's capability generation is bound at dispatch, and a call is honoured only from a capability of
// that same bot, conversation and generation while the slot is open. A worker turn, a later turn, another bot or another
// conversation finds no slot, and a closed slot takes nothing.
import { goalDecisionFromFields, type GroupGoalDecision } from "../group-goal-run.ts";

export type GoalDecisionSlot = {
  readonly runId: string;
  readonly botId: string;
  readonly threadId: string;
  /** A room's goal: hand-offs go only through the decision, so coordinate_bots is not this turn's. */
  readonly room: boolean;
  generation?: string;
  decision?: GroupGoalDecision;
  closed: boolean;
};

export type GoalDecisionTurn = { botId: string; threadId: string; generation: string };

export const GOAL_DECIDE_REFUSAL = "goal_decide works only on a goal lead's own turn while its goal runs. Carry on without it.";
export const GOAL_DECIDE_USAGE = 'goal_decide needs status "continue" with next (a member id) and instruction (the concrete next step), or status "completed", "needs-input" or "blocked" with detail. Copy no placeholder.';
export const GOAL_TURN_COORDINATE_REFUSAL = "On a team goal turn, hand work on only through goal_decide (status continue, next, instruction). Do not start other jobs.";

export function createGoalDecisions() {
  const byGeneration = new Map<string, GoalDecisionSlot>();

  function open(slot: { runId: string; botId: string; threadId: string; room: boolean }): GoalDecisionSlot {
    return { ...slot, closed: false };
  }

  /** The turn's generation, once its capability exists; a setup retry binds its new generation in place of the old. */
  function bind(slot: GoalDecisionSlot, turn: GoalDecisionTurn): boolean {
    if (slot.closed || slot.botId !== turn.botId || slot.threadId !== turn.threadId) return false;
    if (slot.generation) byGeneration.delete(slot.generation);
    slot.generation = turn.generation;
    byGeneration.set(turn.generation, slot);
    return true;
  }

  function forTurn(turn: GoalDecisionTurn): GoalDecisionSlot | undefined {
    const slot = byGeneration.get(turn.generation);
    return slot && !slot.closed && slot.botId === turn.botId && slot.threadId === turn.threadId ? slot : undefined;
  }

  /** Last call wins; the same validator as the envelope. */
  function record(turn: GoalDecisionTurn, fields: unknown): { ok: true; decision: GroupGoalDecision } | { ok: false; status: 400 | 403; error: string } {
    const slot = forTurn(turn);
    if (!slot) return { ok: false, status: 403, error: GOAL_DECIDE_REFUSAL };
    const decision = fields && typeof fields === "object" && !Array.isArray(fields) ? goalDecisionFromFields(fields as Record<string, unknown>) : null;
    if (!decision) return { ok: false, status: 400, error: GOAL_DECIDE_USAGE };
    slot.decision = decision;
    return { ok: true, decision };
  }

  /** The step is over: nothing records into it again, and what it recorded is the caller's to read. */
  function close(slot: GoalDecisionSlot): GroupGoalDecision | undefined {
    slot.closed = true;
    if (slot.generation && byGeneration.get(slot.generation) === slot) byGeneration.delete(slot.generation);
    return slot.decision;
  }

  return { open, bind, forTurn, record, close };
}

export type GoalDecisions = ReturnType<typeof createGoalDecisions>;
