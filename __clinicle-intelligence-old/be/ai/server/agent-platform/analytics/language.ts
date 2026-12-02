// The two languages the engine answers in. Everything a person reads (answers, clarifying questions, refusals) comes
// from here, so an Arabic question gets an Arabic answer and an English one stays exactly as it was.

export type Language = "en" | "ar";

const ARABIC_LETTER = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/u;
const ARABIC_WORD = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]+/gu;
const LATIN_WORD = /[A-Za-z]+/gu;

export const hasArabic = (text: string) => ARABIC_LETTER.test(text);

/** Arabic when the question starts in Arabic or has at least as many Arabic words as Latin ones, so an Arabic question that
 * names an English value ("كم زيارة في Cardiology؟") is still Arabic. */
export function languageOf(text: string): Language {
  const first = /[\p{L}]/u.exec(text)?.[0];
  if (first && ARABIC_LETTER.test(first)) return "ar";
  const arabic = text.match(ARABIC_WORD)?.length ?? 0;
  const latin = text.match(LATIN_WORD)?.length ?? 0;
  return arabic > 0 && arabic >= latin ? "ar" : "en";
}

/** A catalog label for an Arabic answer: the first Arabic synonym a person approved, else the name as it is. */
export function labelIn(language: Language, name: string, synonyms: readonly string[] | undefined): string {
  if (language === "en") return name;
  return synonyms?.find((word) => hasArabic(word)) ?? name;
}

const quoteList = (words: readonly string[], language: Language) => words.map((word) => `"${word}"`).join(language === "ar" ? "، " : ", ");

export const READ_ONLY_REFUSAL = "This agent only reads approved metrics. It cannot change, add or delete data.";
export const READ_ONLY_REFUSAL_AR = "هذا الوكيل يقرأ المقاييس المعتمدة فقط، ولا يمكنه تغيير البيانات أو إضافتها أو حذفها.";

export function messages(language: Language) {
  const ar = language === "ar";
  return {
    readOnly: ar ? READ_ONLY_REFUSAL_AR : READ_ONLY_REFUSAL,
    noCatalog: ar ? "لا يوجد كتالوج معتمد فيه مقاييس مسموح به لهذا الوكيل ولك." : "No approved catalog with metrics is granted to this bot for this person.",
    noMetric: (names: string) => ar
      ? `لا يوجد مقياس معتمد يطابق هذا السؤال. المقاييس المعتمدة: ${names || "لا شيء"}.`
      : `No approved metric matches this question. Approved metrics: ${names || "none"}.`,
    noAnswer: ar ? "لا يوجد مقياس معتمد يجيب عن هذا السؤال." : "No approved metric answers this question.",
    whichMetric: ar ? "أيّ هذه تقصد؟" : "Which of these do you mean?",
    conflict: (metric: string, column: string, negated: boolean, values: string[], asked: string) => ar
      ? `${metric} يعني أصلاً أن ${column} ${negated ? "ليس" : "هو"} ${values.join(" أو ")}، لكن السؤال يذكر أيضاً ${asked}.`
      : `${metric} already means ${column} ${negated ? "is not" : "is"} ${values.join(" or ")}, but the question also says ${asked}.`,
    unclearPeriod: (words: string[]) => ar
      ? `لم أفهم أي فترة تقصد بـ ${quoteList(words, language)}. اسأل عن فترة مثل اليوم، أو هذا الشهر، أو الأسبوع الماضي، أو 2026، أو منذ 2026-01-01.`
      : `I could not tell which period ${quoteList(words, language)} means. Ask for a period such as today, this month, last week, 2026 or since 2026-01-01.`,
    manyPeriods: ar
      ? "يذكر السؤال أكثر من فترة. اسأل عن فترة واحدة في كل مرة."
      : "The question names more than one period. Ask about one period at a time.",
    needStart: (until: string) => ar
      ? `من أي تاريخ؟ اذكر بداية الفترة أيضاً، مثل: بين 2026-01-01 و ${until}.`
      : `From when? Give the start of the period too, for example between 2026-01-01 and ${until}.`,
    noTimeColumn: (metric: string) => ar
      ? `${metric} ليس له عمود زمني معتمد، لذلك لا يمكن حصره في فترة أو عرضه عبر الزمن.`
      : `${metric} has no approved time column, so it cannot be limited to a period or shown over time.`,
    noData: ar ? "لا توجد بيانات" : "no data",
    noRate: (metric: string, denominator: string) => ar
      ? `${metric}: لا توجد ${denominator} في هذه الفترة، لذلك لا توجد نسبة`
      : `${metric}: no ${denominator.toLowerCase()} in this period, so there is no rate`,
    rate: (metric: string, share: string, numerator: string, numeratorName: string, denominator: string, denominatorName: string) => ar
      ? `${metric}: ${share} (${numeratorName}: ${numerator} من أصل ${denominatorName}: ${denominator})`
      : `${metric}: ${share} (${numerator} ${numeratorName.toLowerCase()} of ${denominator} ${denominatorName.toLowerCase()})`,
    noRateShort: ar ? "لا نسبة" : "no rate",
    none: ar ? "(فارغ)" : "(none)",
    by: (metric: string, group: string) => ar ? `${metric} حسب ${group}` : `${metric} by ${group}`,
    ranked: (order: "asc" | "desc") => ar ? (order === "desc" ? "، الأعلى أولاً" : "، الأقل أولاً") : (order === "desc" ? ", highest first" : ", lowest first"),
    more: (count: number) => ar ? `، و${count} غيرها` : `, and ${count} more`,
    cut: ar ? " (اقتُطعت عند حد الصفوف)" : " (cut at the row limit)",
    separator: ar ? "، " : ", ",
    where: (labels: string[]) => ar ? `حيث ${labels.join(" و")}` : `where ${labels.join(" and ")}`,
    is: (column: string, values: string[]) => ar
      ? `${column}: ${values.join(" أو ")}`
      : (values.length > 1 ? `${column} is one of ${values.join(", ")}` : `${column} is ${values[0]}`),
    on: (day: string, timezone: string) => ar ? `في ${day} (${timezone})` : `on ${day} (${timezone})`,
    range: (from: string, to: string, timezone: string) => ar ? `من ${from} إلى ${to} (${timezone})` : `from ${from} to ${to} (${timezone})`,
    period: (series: "day" | "week" | "month") => ar ? { day: "اليوم", week: "الأسبوع", month: "الشهر" }[series] : series,
    /** A word the catalog has no alias for, used as the approved value it was matched to: always said, never silent. */
    readAs: (said: string, value: string, column: string) => ar
      ? ` قُرئت "${said}" على أنها ${value} (${column}).`
      : ` Read "${said}" as ${value} (${column}).`,
    closestValues: (words: string[]) => ar
      ? `البيانات المعتمدة لا تعرّف ${quoteList(words, language)}. هل تقصد أحد هذه؟`
      : `The approved data does not define ${quoteList(words, language)}. Did you mean one of these?`,
    unseenBefore: (count: number, days: number, counted: boolean, windowed: boolean) => ar
      ? `${count} من الأحداث لم تُعرف حالتها السابقة${windowed ? ` خلال ${days} يوماً قبل الفترة` : ""}، ${counted ? "وقد احتُسبت" : "ولم تُحتسب"}.`
      : `${count} ${count === 1 ? "event has" : "events have"} no earlier state ${windowed ? `in the ${days} days read before the period` : "on record"}, so ${count === 1 ? "it is" : "they are"} ${counted ? "counted" : "not counted"}.`,
    notDefined: (terms: string[]) => ar
      ? `${quoteList(terms, language)} ${terms.length === 1 ? "غير معرّفة" : "غير معرّفة"} بعد في بيانات المؤسسة. أُرسل سؤال إلى فريق البيانات، وستتوفر الإجابة بعد اعتماد التعريف.`
      : `${quoteList(terms, language)} ${terms.length === 1 ? "is" : "are"} not defined for this organization's data yet. The data team has been asked; this can be answered once the definition is approved.`,
    awaitingApproval: (term: string) => ar
      ? `تم شرح "${term}" وينتظر التعريف اعتماد مالك البيانات.`
      : `"${term}" has been explained and the definition is waiting for a data owner's approval.`,
    understoodNoSource: (concept: string, meaning: string, missing: string) => ar
      ? `المقياس المطلوب مفهوم (${concept}${meaning ? `: ${meaning}` : ""})، لكن المصدر المتاح لا يثبته${missing ? `: ${missing}` : "."}`
      : `The requested metric is understood (${concept}${meaning ? `: ${meaning}` : ""}), but the available source does not establish it${missing ? `: ${missing}` : "."}`,
    understoodNoRule: (concept: string) => ar
      ? `"${concept}" معرّف، لكن لم تُعتمد بعد طريقة حسابه من البيانات المتاحة.`
      : `"${concept}" is defined, but no calculation of it from the available data has been approved yet.`,
    didYouMean: ar ? "هل تقصد أحد هذه؟" : "Did you mean one of these?",
    alsoAbout: (concept: string) => ar
      ? `السؤال يذكر أيضاً "${concept}"، وهو غير محسوب من البيانات المتاحة، لذلك لم أُجب بمقياس آخر بدلاً منه.`
      : `The question is also about "${concept}", which the available data does not establish, so no other metric was given in its place.`,
    modelFailed: (reason: string) => ar ? `تعذّر تحليل السؤال: ${reason}` : `The question could not be planned: ${reason}`,
    notRunnable: (reason: string) => ar ? `تعذّر تشغيل الاستعلام: ${reason}` : `The query could not be run: ${reason}`,
    changedMeanwhile: ar ? "تغيّر التعريف الذي بُني عليه هذا الجواب أثناء تحضيره، فلم يُشغَّل أي استعلام. اطرح السؤال مرة أخرى." : "The definition this answer was planned from changed while the answer was being prepared, so no query was run. Ask again.",
    ignored: (words: string[]) => ar
      ? ` لا يعرّف الكتالوج ${quoteList(words, language)}، لذلك لم تستخدم الإجابة ${words.length === 1 ? "هذه الكلمة" : "هذه الكلمات"}.`
      : ` The catalog does not define ${quoteList(words, language)}, so the answer does not use ${words.length === 1 ? "it" : "them"}.`,
  };
}
