// Whether a line asks for a NEW file. Deliberately narrower than the file skills' trigger words: a hit here changes who
// is asked and which tools a teammate gets, so a question about a report or a presentation must not count. It needs an
// action next to a file word, or "as a PDF" and the like.
const KIND = "pdf|word|docx|power ?point|pptx|excel|xlsx|spreadsheet|workbook";
const NOUN = `(?:${KIND}|presentation|slide ?deck|slides|report|letter|memo|document|handout|file)`;
const ENGLISH = [
  new RegExp(`\\b(?:make|create|prepare|generate|write|draft|build|produce|design|export)\\b[^.?!\\n]{0,60}\\b${NOUN}\\b`, "i"),
  new RegExp(`\\b(?:send|give) me (?:a |an )[^.?!\\n]{0,20}\\b(?:${KIND})\\b`, "i"),
  new RegExp(`\\bas (?:a |an )?(?:${KIND})\\b`, "i"),
];
// An Arabic verb at a word start (an attached "and" allowed), then a file word within the same sentence.
const ARABIC = /(?<![\p{L}])و?(?:اعمل|أعمل|إعمل|اعملي|اعمللي|أنشئ|انشئ|جهز|جهّز|حضر|حضّر|اكتب|أكتب|صمم|صمّم|سوي|سوّي)[^.؟?!\n]{0,60}(?:ملف|pdf|بي دي اف|وورد|باوربوينت|بوربوينت|عرض|تقرير|خطاب|اكسل|إكسل|إكسيل|مستند|شرائح)/iu;

export function asksForNewFile(text: string): boolean {
  return [...ENGLISH, ARABIC].some((pattern) => pattern.test(text));
}
