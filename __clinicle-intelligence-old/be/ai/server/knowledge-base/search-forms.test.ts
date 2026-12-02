// Ported in part from V1 `be/ai/server/knowledge-base/search-forms.test.ts` (cliniclehub/Clinicle-Intelligence-V1, PR #29):
// the Arabic article, the feminine endings and the irregular plurals. V2's own stem() already folds the Latin forms.
import { describe, expect, it } from "vitest";

import { stem } from "./answer.ts";

const SAME_KEY: readonly (readonly [string, string])[] = [
  ["child", "children"], ["tooth", "teeth"], ["woman", "women"], ["person", "people"], ["mes", "meses"],
  ["جلسة", "جلسات"], ["جلسة", "الجلسات"], ["استرداد", "الاسترداد"], ["مريض", "للمريض"], ["أطفال", "الأطفال"],
  ["مستشفى", "بالمستشفى"], ["ساعة", "ساعات"], ["عيادة", "العيادة"],
];

const DIFFERENT_KEY: readonly (readonly [string, string])[] = [
  ["مات", "م"], ["بالغ", "غ"], ["news", "new"], ["this", "thi"],
];

describe("Knowledge Base search keys", () => {
  it.each(SAME_KEY)("matches %s with %s", (word, other) => {
    expect(stem(other)).toBe(stem(word));
  });

  it.each(DIFFERENT_KEY)("keeps %s apart from %s", (word, other) => {
    expect(stem(word)).not.toBe(stem(other));
  });

  it("leaves an Arabic word of three letters, or one whose article leaves fewer than three, as it is", () => {
    expect(stem("ألم")).toBe("ألم");
    expect(stem("الم")).toBe("الم");
    expect(stem("لله")).toBe("لله");
  });
});
