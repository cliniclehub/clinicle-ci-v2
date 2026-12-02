// Runs the Node server's own prompt assembly and prompt-split receipts over the cases of prompt_corpus.py, for
// tests/contract/test_prompt_core_golden.py. OMB_DATA_DIR is a folder of the test's own.
//
// stdin: {calls: [{fn, args}], sessions: [{steps}]}. stdout: {calls: [result], sessions: [[observation]]}.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "../../../ai/server/config.ts";
import * as split from "../../../ai/server/drivers/prompt-split.ts";
import * as prompt from "../../../ai/server/system-prompt.ts";

type Step = { op: "split" | "write" | "read" | "delete" | "plant"; scope: string; key: string; stable?: string; volatile?: string; system?: string; text?: string; perTurn?: boolean; reAnchor?: number; usage?: Record<string, number>; raw?: string };
const request = JSON.parse(readFileSync(0, "utf8")) as { calls: { fn: string; args: unknown[] }[]; sessions: { steps: Step[] }[] };

const library: Record<string, unknown> = { ...prompt, ...split, buildSystemPrompt: (persona: string, soul: string, parts: prompt.PromptPart[], bridged: boolean, opts: { replyStyle?: never; rules?: string }) => {
  const built = prompt.buildSystemPrompt(persona, soul, parts, bridged ? { env: { OMB_AGENTS_TOOL_BRIDGE: "1" } } : undefined, opts);
  return { ...built, heavy: prompt.heavyPrompt(built.sections) };
} };
const calls = request.calls.map(({ fn, args }) => {
  const found = library[fn];
  if (typeof found === "function") return found(...args.map((arg) => (arg === null ? undefined : arg)));
  if (typeof found === "string") return found;
  throw new Error(`no such function: ${fn}`);
});

const folder = join(DATA_DIR, "prompt-split");
const files = () => {
  try {
    return readdirSync(folder).sort().map((name) => ({ name, mode: (statSync(join(folder, name)).mode & 0o777).toString(8), bytes: readFileSync(join(folder, name), "utf8") }));
  } catch {
    return [];
  }
};
const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
const sessions = request.sessions.map(({ steps }) => {
  rmSync(folder, { recursive: true, force: true });
  return steps.map((step) => {
    const { scope, key } = step;
    const previous = split.readPromptSplitReceipt(scope, key);
    if (step.op === "split") {
      const result = split.splitSessionPrompt(step.stable!, step.volatile!, previous, step.system, step.text!, step.perTurn, step.reAnchor);
      split.writePromptSplitReceipt(scope, key, { ...result.receipt, ...step.usage });
      return { previous, ...result, files: files() };
    }
    if (step.op === "write") split.writePromptSplitReceipt(scope, key, JSON.parse(step.raw!) as split.PromptSplitReceipt);
    if (step.op === "plant") {
      // A receipt someone else wrote at this key: what the reader accepts of it.
      split.writePromptSplitReceipt(scope, key, { stable: "", volatile: "" });
      const mine = files().find((file) => file.bytes === JSON.stringify({ stable: "", volatile: "" }))!;
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, mine.name), step.raw!);
    }
    if (step.op === "delete") split.deletePromptSplitReceipt(scope, key);
    return { read: split.readPromptSplitReceipt(scope, key), files: files() };
  });
});

process.stdout.write(JSON.stringify({ calls, sessions }));
