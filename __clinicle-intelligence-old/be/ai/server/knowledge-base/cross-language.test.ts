import { describe, expect, it, vi } from "vitest";

import { answerFromKnowledge, lexicalScores, numberDisagreements, searchablePassages, translatedQueries } from "./answer.ts";
import { asciiDigits, dominantScript, textLanguage } from "./language.ts";
import { matchesQuestionMonth } from "./months.ts";
import { pagePassages, runningLines, withoutRunningLines } from "./pdf.ts";
import { chunk } from "./store.ts";

type Generate = (prompt: string) => Promise<string>;

const brochure = [{
  id: "who",
  name: "hand-hygiene.pdf",
  passages: [
    "Rub hands for hand hygiene. Handrub takes 20-30 seconds.",
    "Wash hands when visibly soiled. Handwashing with soap and water lasts 40-60 seconds.",
    "The use of gloves does not replace the need for cleaning your hands.",
  ],
  pages: [2, 3, 6],
  revision: "a".repeat(64),
}];

describe("Knowledge Base questions in another script than the files", () => {
  it("tells scripts apart", () => {
    expect(dominantScript("كم تستغرق مدة غسل اليدين (40 seconds)?")).toBe("Arabic");
    expect(dominantScript("Combien de temps dure le lavage ?")).toBe("Latin");
    expect(dominantScript("手洗いは何秒ですか")).toBe("Han");
    expect(dominantScript("123 456 ?")).toBeUndefined();
  });

  it("names the files' language", () => {
    expect(textLanguage("The use of gloves does not replace the need for cleaning your hands with soap and water.")).toBe("English");
    expect(textLanguage("Le port des gants ne remplace pas la nécessité de se laver les mains avec du savon et de l'eau pour les soins.")).toBe("French");
    expect(textLanguage("لا يغني ارتداء القفازات عن تنظيف اليدين")).toBe("Arabic");
    expect(textLanguage("手洗いは石けんと流水で行います")).toBe("Japanese");
    expect(textLanguage("用肥皂和水洗手")).toBe("Chinese");
    expect(textLanguage("WHO 2009")).toBeUndefined();
  });

  it("translates only a question in another script, naming the files' language", async () => {
    const passages = searchablePassages(brochure);
    const generate = vi.fn<Generate>(async () => JSON.stringify({ translations: ["How long does handwashing take?"] }));
    expect(await translatedQueries(["How long does washing take?"], passages, generate)).toBeUndefined();
    expect(await translatedQueries(["Combien de temps dure le lavage ?"], passages, generate)).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
    expect(await translatedQueries(["Why?", "كم تستغرق مدة غسل اليدين؟"], passages, generate)).toEqual([undefined, "How long does handwashing take?"]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[0]).toContain("Translate each search query into English");
    expect(generate.mock.calls[0]?.[0]).toContain(JSON.stringify({ queries: ["كم تستغرق مدة غسل اليدين؟"] }));
  });

  it("keeps the question as asked when the translation is unreadable, the wrong length, or still in its script", async () => {
    const passages = searchablePassages(brochure);
    expect(await translatedQueries(["سؤال؟"], passages, async () => "not json")).toBeUndefined();
    expect(await translatedQueries(["سؤال؟"], passages, async () => JSON.stringify({ translations: ["a", "b"] }))).toBeUndefined();
    expect(await translatedQueries(["سؤال؟"], passages, async () => JSON.stringify({ translations: ["سؤال؟"] }))).toBeUndefined();
  });

  it("does not translate when the files' language cannot be told", async () => {
    const generate = vi.fn<Generate>();
    expect(await translatedQueries(["سؤال؟"], [{ quote: "WHO 2009" }], generate)).toBeUndefined();
    expect(await translatedQueries(["سؤال؟"], [], generate)).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
  });

  it("finds the English passage for an Arabic question that shares no word with it, and gives the model the translation", async () => {
    const question = "كم تستغرق مدة غسل اليدين بالماء والصابون؟";
    const translation = "How long does handwashing with soap and water take?";
    expect(lexicalScores(question, searchablePassages(brochure)).every((score) => score === 0)).toBe(true);
    const generate = vi.fn<Generate>()
      .mockResolvedValueOnce(JSON.stringify({ translations: [translation] }))
      .mockImplementationOnce(async (prompt) => {
        expect(prompt).toContain(`"questionInDocumentLanguage":"${translation}"`);
        expect(prompt).toContain("Handwashing with soap and water lasts 40-60 seconds.");
        const source = Number(/"source":(\d+),"text":"Wash hands/u.exec(prompt)?.[1]);
        return JSON.stringify({ parts: [{ source, quote: "Handwashing with soap and water lasts 40-60 seconds." }] });
      })
      .mockImplementationOnce(async (prompt) => {
        expect(prompt).toContain(`"questionInDocumentLanguage":"${translation}"`);
        return JSON.stringify({ supported: [true] });
      });
    const answer = await answerFromKnowledge(question, brochure, generate);
    expect(answer.status).toBe("answered");
    expect(answer.parts[0]?.source).toMatchObject({ id: "who", passage: 2, quote: "Handwashing with soap and water lasts 40-60 seconds." });
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("ranks each passage by the closer of the question's two meanings, and checks one question at a time with the translation", async () => {
    const question = "هل يغني ارتداء القفازات عن تنظيف اليدين؟";
    const rank = vi.fn(async (queries: string[]) => queries.map((_, index) => index ? [0, 0, 0.8] : [0, 0, 0]));
    const generate = vi.fn<Generate>()
      .mockResolvedValueOnce(JSON.stringify({ translations: ["Do gloves take the place of cleaning hands?"] }))
      .mockImplementationOnce(async (prompt) => {
        expect(prompt).toContain('"questionInDocumentLanguage":"Do gloves take the place of cleaning hands?"');
        expect(prompt).toContain("questionInDocumentLanguage, when given");
        return JSON.stringify({ source: 1, quote: "The use of gloves does not replace the need for cleaning your hands." });
      })
      .mockResolvedValueOnce(JSON.stringify({ supported: true }));
    const answer = await answerFromKnowledge(question, brochure, generate, rank, true, { deidentify: false });
    expect(rank).toHaveBeenCalledWith([question, "Do gloves take the place of cleaning hands?"], expect.any(Array));
    expect(answer.parts[0]?.source?.passage).toBe(3);
  });
});

describe("Arabic-Indic digits", () => {
  it("reads them as ASCII digits", () => {
    expect(asciiDigits("٤٠–٦٠ ثانية، ۲۰ و ٣٫٥ و ١٬٢٠٠")).toBe("40–60 ثانية، 20 و 3.5 و 1,200");
  });

  it("match the numbers of an English passage", () => {
    const passages = searchablePassages(brochure);
    expect(lexicalScores("٤٠-٦٠ seconds", passages)[1]).toBeGreaterThan(lexicalScores("٤٠-٦٠ seconds", passages)[0]!);
  });

  it("limit the question to the year or the figure they name", () => {
    expect(matchesQuestionMonth("كم عدد حالات الدخول في عام ٢٠٢٥؟", "Admissions in 2026: 412.", "")).toBe(false);
    expect(matchesQuestionMonth("كم عدد حالات الدخول في عام ٢٠٢٦؟", "Admissions in 2026: 412.", "")).toBe(true);
    const chosen = { id: "a", name: "a.md", passage: 1, quote: "Room 4 needs 7 days of notice." };
    const other = { id: "b", name: "b.md", passage: 1, quote: "Room 5 needs 9 days of notice." };
    expect(numberDisagreements("كم يوماً تحتاج الغرفة 4؟", chosen, [other])).toEqual([]);
    expect(numberDisagreements("كم يوماً تحتاج الغرفة ٤؟", chosen, [other])).toEqual([]);
  });
});

describe("running headers and footers of a PDF", () => {
  const disclaimer = "WHO acknowledges the Hôpitaux Universitaires de Genève (HUG).";
  const texts = [1, 2, 3, 4, 5].map((page) =>
    [disclaimer, `Hand Hygiene brochure, page ${page} of 5`, `${["Why", "How", "When", "Who", "Gloves"][page - 1]} to clean hands.`, `PAGE ${page} OF 5`].join("\n"));

  it("are lines repeated on most pages, page numbers aside", () => {
    const running = runningLines(texts);
    expect(withoutRunningLines(texts[2]!, running)).toBe("When to clean hands.\nPAGE 3 OF 5");
  });

  it("are not lines repeated on too few pages", () => {
    expect(runningLines(texts.slice(0, 2)).size).toBe(0);
    expect(runningLines(texts.map((text, index) => index < 2 ? text : `Body ${index}`)).size).toBe(0);
  });

  it("count only pages that have text", () => {
    expect(runningLines([...texts.slice(0, 3), "", "", "", ""]).size).toBe(2);
  });

  it("are left out of the passages, which keep their pages", () => {
    expect(pagePassages("brochure.pdf", ["", ...texts])).toEqual({
      passages: ["Why to clean hands.\nPAGE 1 OF 5", "How to clean hands.\nPAGE 2 OF 5", "When to clean hands.\nPAGE 3 OF 5", "Who to clean hands.\nPAGE 4 OF 5", "Gloves to clean hands.\nPAGE 5 OF 5"],
      pages: [2, 3, 4, 5, 6],
    });
  });
});

describe("balanced passages of a long PDF page", () => {
  const care = Array.from({ length: 16 }, (_, index) => `Hand care rule ${index + 1} keeps skin healthy.`).join(" ");
  const poster = `WASH HANDS WHEN VISIBLY SOILED! ${Array.from({ length: 20 }, (_, index) => `Wash step ${index + 1} covers every surface.`).join(" ")}`;
  const page = `${care} ${poster}`;

  it("cut it into near-equal passages at sentence ends", () => {
    const pieces = chunk("page.pdf", page, { balanced: true });
    expect(pieces).toHaveLength(2);
    expect(pieces.join(" ")).toBe(page);
    expect(pieces.every((piece) => /[.!?]$/u.test(piece) && piece.length <= 1100)).toBe(true);
    expect(Math.abs(pieces[0]!.length - pieces[1]!.length)).toBeLessThan(100);
  });

  it("are as many as filling each passage would make", () => {
    const long = Array.from({ length: 150 }, (_, index) => `Sentence number ${index + 1} is here.`).join(" ");
    const filled = chunk("notes.txt", long);
    const balanced = chunk("page.pdf", long, { balanced: true });
    expect(balanced).toHaveLength(filled.length);
    expect(Math.max(...balanced.map(({ length }) => length)) - Math.min(...balanced.map(({ length }) => length))).toBeLessThan(60);
  });

  it("leave a page that fits in one passage whole, and files fill each passage", () => {
    expect(chunk("page.pdf", care, { balanced: true })).toEqual([care]);
    expect(chunk("notes.txt", page)[0]!.length).toBeGreaterThan(1050);
  });
});
