import { describe, expect, it } from "vitest";

import { lexicalScores, searchablePassages } from "./answer.ts";
import { arabicReadingOrder } from "./arabic-pdf.ts";

describe("Arabic read from a PDF", () => {
  it("puts a visual-order line of presentation forms back into reading order and ordinary letters", () => {
    // What pdf.js returns for "ساعات العمل في رمضان" from a Chrome-made PDF.
    expect(arabicReadingOrder("نﺎﺿﻣر ﻲﻓ لﻣﻌﻟا تﺎﻋﺎﺳ")).toBe("ساعات العمل في رمضان");
  });

  it("handles the runs of ordinary letters pdf.js already put in reading order inside such a line", () => {
    // "الفروع" and "يوم" from the same PDF: رو ع and وم come logical, the presentation forms visual.
    expect(arabicReadingOrder("روعﻔﻟا")).toBe("الفروع");
    expect(arabicReadingOrder("ومﯾ").replace("\u06CC", "\u064A")).toBe("يوم");
  });

  it("keeps numbers and Latin words left to right inside an Arabic line, and mirrors brackets", () => {
    // On screen, left to right: the Latin and the time read normally, then "فرع" as reversed presentation forms.
    expect(arabicReadingOrder("(Allure Riyadh) 22:00 ﻉﺮﻓ")).toBe("فرع 22:00 (Allure Riyadh)");
  });

  it("reads a whole line from a Chrome-made PDF", () => {
    const line = ".ﺔﻌﻣﺟﻟا ومﯾ قﻠﻐﺗو ،ًﺎﺣﺎﺑﺻ 2 ﺔﻋﺎﺳﻟا ﻰﺗﺣ ً ءﺎﺳﻣ 8 ﺔﻋﺎﺳﻟا نﻣ روعﻔﻟا ﻊﯾﻣﺟ لﻣﻌﺗ نﺎﺿﻣر رﮭﺷ لﻼﺧ";
    expect(arabicReadingOrder(line).replace(/ی/gu, "ي").replace(/ھ/gu, "ه"))
      .toBe("خلال شهر رمضان تعمل جميع الفروع من الساعة 8 مساء ً حتى الساعة 2 صباحاً، وتغلق يوم الجمعة.");
  });

  it("leaves English, and Arabic already in reading order, exactly as they are", () => {
    const page = "During Ramadan all branches open from 8 pm.\nساعات العمل في رمضان";
    expect(arabicReadingOrder(page)).toBe(page);
  });

  it("finds a PDF's Persian-shaped yeh and heh from a question typed with the Arabic letters", () => {
    // Only the folded words match: شھر/شهر and جمیع/جميع.
    const passages = searchablePassages([{ id: "p", name: "hours.pdf", passages: ["خلال شھر الصيام جمیع"] }]);
    expect(lexicalScores("شهر جميع", passages)[0]).toBeGreaterThan(0);
  });
});
