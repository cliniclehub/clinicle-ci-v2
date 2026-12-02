// Runs the Node server's own pieces of the Knowledge Base answer's model path over the cases
// test_kb_ask_functions_parity.py sends, so each is checked against the Python port (knowledgebase/answer.py,
// language.py, months.py) one function at a time: locateQuote and looselyLocated, parseModelJson and each zod schema
// of answer.ts, COORDINATION, numberDisagreements, quotedSentence, translatedQueries (the prompt it writes from its
// sample), dominantScript and textLanguage, monthsIn, askedYears and matchesQuestionMonth.
//
// answer.ts keeps some of these to itself; a module hook appends one `export { ... }` line to the module's source as
// Node loads it, so they are the server's own, unchanged (as kb_rank_driver.ts does).
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const ANSWER = "/knowledge-base/answer.ts";
const HIDDEN = "parseModelJson, looselyLocated, COORDINATION, SELECT, RESPONSE, SINGLE_ANSWER, CONFLICT, SINGLE_VERDICT, PAIR, PLAN, PLAN_VERDICT, VERDICT, TRANSLATION";
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    return url.endsWith(ANSWER) ? { ...loaded, source: `${String(loaded.source)}\nexport { ${HIDDEN} };\n` } : loaded;
  },
});

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown }; refine(check: (value: never) => boolean): Schema };
type Evidence = { id: string; name: string; passage: number; quote: string };
const answer = await import(`../../../ai/server${ANSWER}`) as Record<string, unknown> & {
  locateQuote(passage: string, quote: string): string | null;
  looselyLocated(passage: string, quote: string): string | null;
  parseModelJson(raw: string): unknown;
  COORDINATION: RegExp;
  numberDisagreements(question: string, chosen: Evidence, evidence: Evidence[]): unknown;
  quotedSentence(chosen: Evidence, evidence: Evidence[]): string;
  translatedQueries(queries: string[], passages: { quote: string }[], generate: (prompt: string) => Promise<string>): Promise<unknown>;
};
const language = await import("../../../ai/server/knowledge-base/language.ts") as {
  dominantScript(text: string): string | undefined;
  textLanguage(text: string): string | undefined;
};
const months = await import("../../../ai/server/knowledge-base/months.ts") as {
  monthsIn(text: string): Set<number>;
  askedYears(question: string): Set<string>;
  matchesQuestionMonth(asked: string, quote: string, passage: string, fileName?: string): boolean;
};

type Case = Record<string, unknown> & { fn: string };
const cases = (JSON.parse(readFileSync(0, "utf8")) as { cases: Case[] }).cases;

/** A schema as answer.ts uses it, with the refine it adds for `rows` (RESPONSE, VERDICT, TRANSLATION). */
function schema(name: string, rows: number): Schema {
  const base = answer[name] as Schema;
  if (name === "RESPONSE") return base.refine(({ parts }: { parts: unknown[] }) => parts.length === rows);
  if (name === "TRANSLATION") return base.refine(({ translations }: { translations: unknown[] }) => translations.length === rows);
  if (name === "VERDICT") {
    return base.refine(({ supported, conflicts }: { supported: unknown[]; conflicts?: unknown[] | null }) => supported.length === rows && (!conflicts || conflicts.length === rows));
  }
  return base;
}

async function one(asked: Case): Promise<unknown> {
  switch (asked.fn) {
    case "locate": return answer.locateQuote(asked.passage as string, asked.quote as string);
    case "loose": return answer.looselyLocated(asked.passage as string, asked.quote as string);
    case "parse": return JSON.stringify(answer.parseModelJson(asked.raw as string)) ?? "undefined";
    case "schema": {
      const parsed = schema(asked.name as string, asked.rows as number).safeParse(answer.parseModelJson(asked.raw as string));
      return parsed.success ? { success: true, data: JSON.stringify(parsed.data) ?? "undefined" } : { success: false };
    }
    case "coordination": return answer.COORDINATION.test(asked.text as string);
    case "disagreements": return answer.numberDisagreements(asked.question as string, asked.chosen as Evidence, asked.evidence as Evidence[]);
    case "sentence": return answer.quotedSentence(asked.chosen as Evidence, asked.evidence as Evidence[]);
    case "translate": {
      const prompts: string[] = [];
      const replies = asked.replies as string[];
      const result = await answer.translatedQueries(asked.queries as string[], (asked.quotes as string[]).map((quote) => ({ quote })), async (prompt) => {
        prompts.push(prompt);
        return replies[Math.min(prompts.length - 1, replies.length - 1)]!;
      });
      return { prompts, result: result === undefined ? "undefined" : JSON.stringify(result) };
    }
    case "script": return language.dominantScript(asked.text as string) ?? null;
    case "language": return language.textLanguage(asked.text as string) ?? null;
    case "months": return [...months.monthsIn(asked.text as string)];
    case "years": return [...months.askedYears(asked.text as string)];
    case "matches": return months.matchesQuestionMonth(asked.asked as string, asked.quote as string, asked.passage as string, asked.file as string);
    default: throw new Error(`no function ${asked.fn}`);
  }
}

const out: unknown[] = [];
for (const asked of cases) {
  try {
    out.push({ value: await one(asked) });
  } catch (error) {
    out.push({ threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
  }
}
process.stdout.write(JSON.stringify(out));
