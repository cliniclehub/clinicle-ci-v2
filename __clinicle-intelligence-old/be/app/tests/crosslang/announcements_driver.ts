// Runs the Node server's own announcements code over the inputs test_announcements_parity.py sends on stdin, and
// prints what it answered, so the test can compare the Python port with it byte for byte. Run in a throwaway HOME and
// OMB_DATA_DIR (feed.ts loads the server's config module); it never reaches the network: every fetch is scripted.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { AnnouncementStore, announcementsCachePath } from "../../../ai/server/announcements/feed.ts";
import { isAnnouncementImageUrl, isHttpsUrl, liveCards, parseAnnouncementFeed, type AnnouncementFeed } from "../../../ai/shared/announcements.ts";

interface Answer { status?: number; headers?: Record<string, string>; body?: string; bodyBase64?: string; throw?: string; hang?: boolean }
type Step =
  | { do: "store"; env?: Record<string, string>; bundled?: AnnouncementFeed; timeoutMs?: number; maxBytes?: number }
  | { do: "respond"; with: Answer[] }
  | { do: "advance"; ms: number }
  | { do: "cardsForPage"; firstWaitMs?: number }
  | { do: "refresh"; force?: boolean; ttlMs?: number }
  | { do: "cards" }
  | { do: "settle" }
  | { do: "writeCache"; text?: string; bodyBase64?: string }
  | { do: "readCache" }
  | { do: "fetches" };
interface Scenario { name: string; startMs: number; bundled: AnnouncementFeed; steps: Step[] }
interface Request {
  nowMs: number;
  feeds: string[];
  urls: string[];
  dates: string[];
  decode: string[];
  numbers: string[];
  trims: string[];
  json: string[];
  scenarios: Scenario[];
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const datetime = z.iso.datetime({ offset: true });

function feedResult(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "SyntaxError";
  }
  const parsed = parseAnnouncementFeed(value, { nowMs: request.nowMs });
  return JSON.stringify({ result: parsed, live: parsed.ok ? liveCards(parsed.feed.cards, request.nowMs) : null });
}

async function runScenario(scenario: Scenario): Promise<{ records: unknown[]; logs: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "omb-parity-"));
  const cachePath = announcementsCachePath(dir);
  let time = scenario.startMs;
  let fetches = 0;
  let queue: Answer[] = [];
  const logs: string[] = [];
  const records: unknown[] = [];
  const scripted = async (_url: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
    fetches += 1;
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    if (!answer) throw new Error("the store fetched, and the scenario scripted no answer");
    if (answer.hang) {
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (answer.throw !== undefined) throw new TypeError(answer.throw);
    const body = answer.bodyBase64 !== undefined ? Buffer.from(answer.bodyBase64, "base64") : (answer.body ?? "");
    return new Response(body, { status: answer.status ?? 200, headers: answer.headers ?? {} });
  };
  let store: AnnouncementStore | undefined;
  const current = (): AnnouncementStore => {
    if (!store) throw new Error("a step needs a store; start the scenario with { do: \"store\" }");
    return store;
  };
  try {
    for (const step of scenario.steps) {
      switch (step.do) {
        case "store":
          store = new AnnouncementStore({
            dataDir: dir, env: step.env ?? {}, fetch: scripted as typeof fetch, now: () => time, bundled: step.bundled ?? scenario.bundled,
            timeoutMs: step.timeoutMs, maxBytes: step.maxBytes, log: (line) => logs.push(line),
          });
          break;
        case "respond": queue = [...step.with]; break;
        case "advance": time += step.ms; break;
        case "cardsForPage": records.push({ step: step.do, cards: JSON.stringify(await current().cardsForPage(step.firstWaitMs)) }); break;
        case "refresh": records.push({ step: step.do, feed: JSON.stringify(await current().refresh({ force: step.force, ttlMs: step.ttlMs })) }); break;
        case "cards": records.push({ step: step.do, cards: JSON.stringify(current().cards()) }); break;
        case "settle": await (current() as unknown as { inflight?: Promise<unknown> }).inflight; break;
        case "writeCache":
          mkdirSync(dirname(cachePath), { recursive: true });
          writeFileSync(cachePath, step.bodyBase64 !== undefined ? Buffer.from(step.bodyBase64, "base64") : (step.text ?? ""));
          break;
        case "readCache": records.push({ step: step.do, text: existsSync(cachePath) ? readFileSync(cachePath, "utf8") : null }); break;
        case "fetches": records.push({ step: step.do, count: fetches }); break;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { records, logs };
}

const scenarios: Array<{ records: unknown[]; logs: string[] }> = [];
for (const scenario of request.scenarios) scenarios.push(await runScenario(scenario));

const output = {
  feeds: request.feeds.map(feedResult),
  urls: request.urls.map((url) => [isHttpsUrl(url), isAnnouncementImageUrl(url)]),
  dates: request.dates.map((value) => {
    const parsed = Date.parse(value);
    return [datetime.safeParse(value).success, Number.isNaN(parsed) ? null : parsed];
  }),
  decode: request.decode.map((base64) => {
    const bytes = Buffer.from(base64, "base64");
    return [new TextDecoder().decode(bytes), bytes.toString("utf8")];
  }),
  numbers: request.numbers.map((text) => {
    const value = Number(text);
    return Number.isNaN(value) ? "NaN" : Object.is(value, -0) ? "-0" : String(value);
  }),
  trims: request.trims.map((text) => [text.trim(), /\s/.test(text)]),
  json: request.json.map((text) => {
    try {
      return JSON.stringify(JSON.parse(text)) ?? "undefined";
    } catch {
      return "SyntaxError";
    }
  }),
  scenarios,
};
process.stdout.write(JSON.stringify(output));
