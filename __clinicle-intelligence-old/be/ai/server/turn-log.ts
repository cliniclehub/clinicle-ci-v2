// The server's own log never holds what was said: it names the turn, not its text (it may be patient data).
import type { TraceStatus } from "../shared/usage-trace.ts";
import { errorClass } from "./usage-trace/support-view.ts";

export interface TurnStartLog {
  botId: string;
  images: number;
  depth: number;
  card: boolean;
}

export function turnStartLogLine(turn: TurnStartLog): string {
  return `[omb-turn] bot=${turn.botId} images=${turn.images} depth=${turn.depth} card=${turn.card}`;
}

/** The line of a turn that failed, or null: the class of its error, never its text (it may quote the message). */
export function turnFailedLogLine(row: { botId: string; instanceId: string; model: string; outcome?: { status: TraceStatus; reason?: string } }): string | null {
  if (row.outcome?.status !== "error") return null;
  return `[omb-turn-failed] bot=${row.botId} engine=${row.instanceId} model=${JSON.stringify(row.model)} reason=${errorClass(row.outcome.reason ?? "", "other")}`;
}
