import { describe, expect, it } from "vitest";

import { routineCronText } from "./routine-cron-text.ts";
import "./server-line-packs.ts";

// The template comes from the pack and the weekday, month and zone from the code: in Arabic, with the Gregorian
// calendar and Western digits. No English word may be left once ar.json has the server.routines.cron keys.
const weekly = { type: "cron" as const, expression: "0 9 * * 1", timeZone: "Asia/Riyadh" };
const yearly = { type: "cron" as const, expression: "0 9 1 3 *", timeZone: "Asia/Riyadh" };
const ARABIC_DIGIT = /[٠-٩۰-۹]/;

describe("a routine line in Arabic", () => {
  it("names Monday in Arabic, with Western digits", () => {
    for (const language of ["ar", "ar-SA"]) {
      const line = routineCronText(weekly, language);
      expect(line).toContain("الاثنين");
      expect(line).not.toContain("Monday");
      expect(line).toContain("09:00");
      expect(line).not.toMatch(ARABIC_DIGIT);
      expect(line).toBe("أسبوعيًا يوم الاثنين الساعة 09:00 توقيت المملكة العربية السعودية");
    }
  });

  it("names the Gregorian month in Arabic", () => {
    const line = routineCronText(yearly, "ar");
    expect(line).toContain("مارس");
    expect(line).not.toContain("March");
    expect(line).not.toMatch(ARABIC_DIGIT);
    expect(line).not.toMatch(/\p{Script=Latin}/u);
  });
});
