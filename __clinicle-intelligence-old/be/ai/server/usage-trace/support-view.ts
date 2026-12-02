// Clinicle support's view of a trace (docs/features/roles-and-access/SPEC-P34.md P3 §3.6, S34-7): the same tree without a
// tool's detail or error, or a turn's reason. A failure keeps its class, read from the text by a fixed classifier; the text
// itself is read only to classify and never returned. Pure: it builds new objects, so the live nodes stay as they are.
import type { TraceErrorClass, TraceGroup, TraceNode, TraceStep, TraceTool, TraceTurn } from "../../shared/usage-trace.ts";

/** In this order: the first that matches is the class. */
const CLASSES: ReadonlyArray<readonly [TraceErrorClass, RegExp]> = [
  ["timeout", /\btim(?:ed|e)[ -]?out\b|\btimeout\b|deadline exceeded|ETIMEDOUT/i],
  ["rate_limited", /rate[ -]?limit|\b429\b|too many requests|quota|usage limit/i],
  ["context_too_long", /context (?:length|window)|too many tokens|prompt is too long|maximum context/i],
  ["auth_failed", /\b40[13]\b|unauthori[sz]ed|forbidden|authenticat|api key|credential|not signed in/i],
  ["engine_unavailable", /unavailable|overloaded|\b50[234]\b|ECONNREFUSED|ECONNRESET|connection refused|not running|could not (?:start|reach|connect)/i],
  ["policy_refused", /polic(?:y|ies)|refused|not allowed|denied|blocked/i],
  ["cancelled", /cancel|abort|interrupt/i],
];

/** The class of an error or reason; `fallback` when none matches. */
export function errorClass(text: string, fallback: TraceErrorClass): TraceErrorClass {
  return CLASSES.find(([, pattern]) => pattern.test(text))?.[0] ?? fallback;
}

function supportTool(tool: TraceTool): TraceTool {
  const { detail, error, ...rest } = tool;
  return { ...rest, ...(error !== undefined || tool.status === "error" ? { errorClass: errorClass(error ?? "", "tool_failed") } : {}),
    ...(detail !== undefined ? { detailChars: detail.length } : {}) };
}

function supportNode(node: TraceNode): TraceNode {
  if (node.kind === "tool") return supportTool(node);
  if (node.kind === "group") return { ...node, children: node.children.map((child): TraceTool | TraceStep => (child.kind === "tool" ? supportTool(child) : { ...child })) } satisfies TraceGroup;
  if (node.kind === "turn") return supportTrace(node);
  return { ...node };
}

/** A turn and everything under it as support sees it. */
export function supportTrace(turn: TraceTurn): TraceTurn {
  const { reason, ...rest } = turn;
  return { ...rest, ...(reason !== undefined ? { reasonClass: errorClass(reason, "other") } : {}), children: turn.children.map(supportNode) };
}
