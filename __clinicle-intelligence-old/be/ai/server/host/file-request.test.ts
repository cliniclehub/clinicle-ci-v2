import { describe, expect, it } from "vitest";

import { asksForNewFile } from "./file-request.ts";

describe("a request for a new file", () => {
  it.each([
    "Make me a PDF report of this week's clinic visits by day.",
    "please create a power point about our appointments today",
    "Prepare an Excel sheet of the stock",
    "Draft a letter to the insurer.",
    "Send me a PDF of the rota",
    "Put the totals in a table as a PDF",
    "اعمل لي ملف PDF فيه تقرير زيارات العيادة",
    "جهّزلي عرض تقديمي عن المواعيد",
    "واكتب خطاب للمريض",
    'the user asked: "Make me a Word document of the visits". This is your task.',
  ])("is one: %s", (line) => expect(asksForNewFile(line)).toBe(true));

  it.each([
    "What does the radiology report say about Ahmad?",
    "ما هو تقرير الأشعة للمريض أحمد؟",
    "Summarize the attached presentation",
    "Give me today's visit numbers",
    "Is there a report on the lab totals?",
    "كم عدد الشرائح في العرض؟",
    "Make the appointment for Tuesday.",
  ])("is not one: %s", (line) => expect(asksForNewFile(line)).toBe(false));
});
