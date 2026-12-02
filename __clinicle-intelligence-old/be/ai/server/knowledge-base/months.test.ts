import { describe, expect, it } from "vitest";

import { askedYears, matchesQuestionMonth, monthsIn } from "./months.ts";

describe("reporting months", () => {
  it("reads months in English, Spanish and Arabic as the same numbers", () => {
    expect([...monthsIn("Admissions in November 2026")]).toEqual([11]);
    expect([...monthsIn("ingresos de noviembre")]).toEqual([11]);
    expect([...monthsIn("عدد حالات الدخول في نوفمبر")]).toEqual([11]);
    expect([...monthsIn("تقرير تشرين الثاني")]).toEqual([11]);
    expect([...monthsIn("October and November figures")]).toEqual([10, 11]);
  });

  it("counts may as a month only in a month's company", () => {
    expect(monthsIn("May patients eat before surgery?").size).toBe(0);
    expect(monthsIn("Visitors may bring flowers.").size).toBe(0);
    expect([...monthsIn("How many falls in May?")]).toEqual([5]);
    expect([...monthsIn("May 2026 report")]).toEqual([5]);
    expect([...monthsIn("Ward audit, 5 May")]).toEqual([5]);
    expect(monthsIn("مارس الطبيب المهنة لعشر سنوات").size).toBe(0);
    expect([...monthsIn("في مارس 2026")]).toEqual([3]);
  });

  it("refuses a quote from another month, and looks at the passage and the file's name when the quote names none", () => {
    expect(matchesQuestionMonth("How many admissions in November?", "Admissions in October: 412.", "")).toBe(false);
    expect(matchesQuestionMonth("How many admissions in November?", "Admissions: 412.", "October update. Admissions: 412.")).toBe(false);
    expect(matchesQuestionMonth("How many admissions in November?", "Admissions: 412.", "Admissions: 412.", "Ward report October 2026.md")).toBe(false);
    expect(matchesQuestionMonth("كم عدد حالات الدخول في أكتوبر؟", "Admissions in October: 412.", "")).toBe(true);
    expect(matchesQuestionMonth("How many admissions in November?", "October and November admissions: 830.", "")).toBe(true);
  });

  it("leaves a question that names no month, or several, alone", () => {
    expect(matchesQuestionMonth("May patients eat before surgery?", "Patients fast from midnight.", "October update. Patients fast from midnight.")).toBe(true);
    expect(matchesQuestionMonth("Compare October and November admissions", "Admissions in October: 412.", "")).toBe(true);
    expect(matchesQuestionMonth("How many admissions?", "Admissions in October: 412.", "")).toBe(true);
  });

  it("refuses a figure from another year when the question names one reporting year", () => {
    expect([...askedYears("How many admissions in November 2026?")]).toEqual(["2026"]);
    expect([...askedYears("Total visits for 2025, please")]).toEqual(["2025"]);
    expect([...askedYears("ingresos de noviembre 2026")]).toEqual(["2026"]);
    expect([...askedYears("عدد المراجعين لعام 2026")]).toEqual(["2026"]);
    expect([...askedYears("Which rules apply since 2020 under policy 2019-04?")]).toEqual([]);
    expect(matchesQuestionMonth("Admissions in November 2026?", "November 2025 admissions: 412.", "")).toBe(false);
    expect(matchesQuestionMonth("Admissions in November 2026?", "November 2026 admissions: 430.", "")).toBe(true);
    expect(matchesQuestionMonth("Admissions in November 2026?", "Admissions: 412.", "Census, November 2025", "")).toBe(false);
    expect(matchesQuestionMonth("Admissions in November 2026?", "Admissions: 430.", "", "census-2026-11.md")).toBe(true);
    expect(matchesQuestionMonth("Admissions in November?", "November 2025 admissions: 412.", "")).toBe(true);
    expect(matchesQuestionMonth("Visits in 2026?", "Visits: 9,000.", "No year here.")).toBe(true);
  });
});
