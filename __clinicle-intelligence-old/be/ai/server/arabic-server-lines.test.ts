import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { briefWords } from "./host/brief-words.ts";
import { firstHourWords } from "./host/first-hour-words.ts";
import { initialGreeting, setupChoices, setupRequestLine } from "./initial-greeting.ts";
import { ensureWorkspace } from "./workspace.ts";

// The Arabic lines the server writes from its own tables (spec §3.3): Western digits, no direction controls, and never
// an Arabic letter joined straight onto a Latin word or a filled-in name.
const ARABIC_DIGIT = /[٠-٩۰-۹]/;
const DIRECTION_CONTROL = /[‎‏؜‪-‮⁦-⁩]/;
const PRESENTATION_FORM = /[ﭐ-﷿ﹰ-﻿]/;
const JOINED = /(?=\p{L})\p{Script=Arabic}\p{M}*(?=\p{L})\p{Script=Latin}/u;

function lines(): Record<string, string> {
  const first = firstHourWords("ar");
  const brief = briefWords("ar");
  const out: Record<string, string> = {
    greeting: initialGreeting("Atlas", "ar", "Sara"),
    greetingNoName: initialGreeting("Atlas", "ar"),
    setupRequest: setupRequestLine("ar"),
    memorySeed: readFileSync(join(ensureWorkspace("arabic-lines", "ar"), "MEMORY.md"), "utf8"),
    "firstHour.greeting": first.greeting("Sam", "Clinicle Intelligence"),
    "firstHour.recap": first.recap(first.list([first.sorted(40), first.drafted(6), first.prepped(4), first.routines(3)]), first.time(110)),
    "firstHour.overnight": first.overnight(first.list([first.sorted(1)])),
  };
  setupChoices("ar").forEach((choice, index) => { out[`setupChoice.${index}`] = choice; });
  for (const key of ["connect", "connected", "briefOn", "phoneTitle", "phoneBody", "phoneButton", "firstLookReady", "firstBriefReady"] as const) {
    out[`firstHour.${key}`] = first[key];
  }
  for (const [key, value] of Object.entries(brief)) {
    if (typeof value === "string") out[`brief.${key}`] = value;
    else if (typeof value === "function") out[`brief.${key}`] = (value as (...args: unknown[]) => string)(...(value.length === 2 ? ["Planning", "Review"] : ["Gmail"]));
  }
  const { lead, separator, ...summaryParts } = brief.summary;
  for (const [key, value] of Object.entries(summaryParts)) {
    out[`brief.summary.${key}`] = typeof value === "string" ? value : value(7);
  }
  // The lead and separator are punctuation; they are checked inside the line they build.
  out["brief.summary.line"] = `${brief.title}${lead ?? ": "}${[summaryParts.needs(2), summaryParts.meetings(3)].join(separator ?? ", ")}`;
  for (const [key, value] of Object.entries({ more: brief.more, waitingCount: brief.waitingCount, noticedAcross: brief.noticedAcross })) {
    out[`brief.${key}`] = value(7);
  }
  return out;
}

describe("the server's own Arabic lines", () => {
  it("are Arabic, with Western digits and no direction marks or presentation forms", () => {
    const problems = Object.entries(lines()).flatMap(([key, line]) => [
      /\p{Script=Arabic}/u.test(line) ? "" : `${key}: no Arabic`,
      ARABIC_DIGIT.test(line) ? `${key}: Arabic-Indic digit` : "",
      DIRECTION_CONTROL.test(line) ? `${key}: direction control` : "",
      PRESENTATION_FORM.test(line) ? `${key}: presentation form` : "",
    ].filter(Boolean));
    expect(problems).toEqual([]);
  });

  it("never join an Arabic letter to a Latin word or a filled-in name", () => {
    expect(Object.entries(lines()).filter(([, line]) => JOINED.test(line)).map(([key]) => key)).toEqual([]);
  });
});
