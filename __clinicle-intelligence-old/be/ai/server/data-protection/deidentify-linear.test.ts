import { expect, it } from "vitest";

import { pagePassages } from "../knowledge-base/pdf.ts";
import { searchableText } from "../knowledge-base/privacy.ts";
import { redactSecretsInText } from "../redact.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { deidentify, maskEmails, type Deidentified, type IdentifierKind } from "./deidentify.ts";
import { KEEP_MATRIX, NOT_REMOVED, PHI_MATRIX } from "./deidentify-matrix.ts";

const ORACLE_EMAIL = /[\p{L}\p{N}_.%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

const oracleDeidentify = (() => {
  const PROTECTED = /(\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b|\[[\da-z][\w.-]{0,79}[#:]v\d{1,6}:\d{1,6}\]|\b(?:19|20)\d{2}([-/.])\d{1,2}\2\d{1,2}\b|\b\d{1,2}([-/.])\d{1,2}\3(?:19|20)\d{2}\b)/gi;
  const LONG_ID = /(?<![\p{L}\p{N}_+])(?<!\d\.)\d{9,}(?![\p{L}\p{N}_])(?!\.\d)/gu;
  const PHONE = /(?<![\p{L}\p{N}_])(?:\+|\(\+?)?\d[\d \t().–-]*\d(?![\p{L}\p{N}_])/gu;
  const RANGE = /^([1-9]\d*(?:\.\d+)?)\s*[-–]\s*([1-9]\d*(?:\.\d+)?)$/u;
  const RANGE_BEFORE = /\b(?:cpt|icd(?:-?1[01])?|hcpcs|codes?|range|ranges|between|ages?|doses?|levels?)\s*:?\s*$|[$€£]\s*$/iu;
  const RANGE_AFTER = /^\s*(?:%|\/|[x×]\s?10\^?|(?:per|mg|mcg|µg|g|kg|ng|ml|l|dl|mmol|µmol|umol|meq|iu|units?|cells|mm|cm|m|km|mmhg|bpm|kcal|cal|°c|°f|seconds?|minutes?|hours?|days?|weeks?|months?|years?|usd|sar|aed|jod|eur|gbp|patients|beds|visits|steps)\b(?!-))/iu;
  const SEP = String.raw`\s*[:#=]\s*|\s+`;
  const CODE = String.raw`(?=[A-Za-z/-]*\d)[A-Za-z0-9][A-Za-z0-9/-]{2,24}`;
  const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
  const DATE = String.raw`(?:[\d٠-٩]{4}[-/.][\d٠-٩]{1,2}[-/.][\d٠-٩]{1,2}|[\d٠-٩]{1,2}[-/.][\d٠-٩]{1,2}[-/.][\d٠-٩]{2,4}|\d{1,2}\s+(?:${MONTH})\.?,?\s+\d{4}|(?:${MONTH})\.?\s+\d{1,2},?\s+\d{4})`;
  const labels = (...phrases: string[]) => {
    const word = (text: string) => text.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`).replace(/'/gu, "['’]").replace(/\./gu, "\\.");
    return phrases.map((phrase) => phrase.split(" ").map(word).join(String.raw`\s+`)).join("|");
  };
  const NAME_WORD = String.raw`(?:[\p{Lu}]\.|[\p{Lu}][\p{L}'’-]*)`;
  const PERSON = String.raw`(?:${NAME_WORD}|\p{Script=Arabic}+)(?:\s+(?:${NAME_WORD}|\p{Script=Arabic}+|(?:bin|bint|ibn|al|el|abu|van|de|da)(?=\s))){0,5}`;
  const NOT_A_NAME = new Set(["Safety", "Education", "Care", "Record", "Records", "Portal", "Information", "Rights", "Experience", "Service",
    "Services", "Transport", "Identification", "Name", "Names", "Note", "Notes", "Leaflet", "Leaflets", "Satisfaction", "Flow", "Advocacy",
    "Liaison", "Relations", "Handover", "Consent", "Form", "Forms", "Policy", "Guide", "Guidelines", "Pathway", "Feedback", "Journey",
    "Admission", "Discharge", "Transfer", "Data", "Privacy", "Access", "Safety.", "Centre", "Center", "Support", "Group", "Groups", "Day"]);
  const NOT_A_NAME_LOWER = new Set([...NOT_A_NAME].map((word) => word.toLowerCase()));
  const NOT_AN_ARABIC_NAME = new Set(["يجب", "الذي", "التي", "في", "من", "على", "لديه", "لديها", "كان", "كانت", "أن", "لا", "قد", "عند",
    "يعاني", "تعاني", "هو", "هي", "مع", "إلى", "بعد", "قبل", "يحتاج", "تحتاج", "يمكن", "لم", "لن"]);
  const firstWord = (value: string) => value.trim().split(/\s+/u)[0] ?? "";
  const IDENTIFIED_LINE = /\[(?:MRN|DOB|ID|DATE)\]/u;
  const lineAround = (text: string, at: number) => text.slice(text.lastIndexOf("\n", at) + 1, (text.indexOf("\n", at) + 1 || text.length + 1) - 1);
  const LABELLED: { kind: IdentifierKind; pattern: RegExp; token: string; keep?(value: string, text: string, at: number): boolean }[] = [
    { kind: "mrn", pattern: new RegExp(String.raw`(\b(?:mrn|medical\s+record(?:\s+(?:number|no\.?|#))?|file\s+(?:number|no\.?|#)|patient\s+(?:id|number|no\.?|#)|hospital\s+(?:number|no\.?|#)|chart\s+(?:number|no\.?|#))(?:${SEP})|(?:رقم\s+الملف|الرقم\s+الطبي|رقم\s+المريض)\s*[:#=]?\s*)(${CODE})`, "giu"), token: "[MRN]" },
    { kind: "mrn", pattern: /(\b(?:[Ff]ile|[Rr]ecord|[Cc]ase)\s*(?:[Nn]o\.?|[Nn]umber|#)?\s*[:#=]?\s*)(\d{5,}[A-Za-z0-9-]*)/gu, token: "[MRN]" },
    { kind: "id", pattern: new RegExp(String.raw`(\b(?:national\s+id(?:\s+(?:number|no\.?))?|civil\s+id|iqama(?:\s+(?:number|no\.?))?|emirates\s+id|passport(?:\s+(?:number|no\.?|#))?|ssn|social\s+security(?:\s+number)?)(?:${SEP})|(?:رقم\s+الهوية|الهوية\s+الوطنية|رقم\s+الإقامة)\s*[:#=]?\s*)(${CODE})`, "giu"), token: "[ID]" },
    { kind: "dob", pattern: new RegExp(String.raw`(\b(?:dob|d\.o\.b\.?|date\s+of\s+birth|birth\s*date|born(?:\s+on)?)(?:${SEP})|\bbirth\s*[:=]\s*|تاريخ\s+الميلاد\s*[:=]?\s*)(${DATE})`, "giu"), token: "[DOB]" },
    { kind: "dob", pattern: /(\b[Bb]orn\s+in\s+)((?:19|20)\d{2})\b/gu, token: "[DOB]" },
    { kind: "date", pattern: new RegExp(String.raw`(\b(?:admitted(?:\s+on)?|admission(?:\s+date)?|discharged(?:\s+on)?|discharge\s+date|visit\s+date|date\s+of\s+(?:visit|service|admission|discharge)|seen\s+on|appointment(?:\s+date)?)(?:${SEP})|تاريخ\s+(?:الدخول|الخروج|الزيارة)\s*[:=]?\s*)(${DATE})`, "giu"), token: "[DATE]" },
    { kind: "address", pattern: /(\b(?:home\s+address|address|residence)\s*[:=]\s*|العنوان\s*[:=]\s*)([^;\n|[]{3,160})/giu, token: "[ADDRESS]" },
    { kind: "address", pattern: /(\b)((?:P\.?\s?O\.?\s?Box|ص\.?\s?ب\.?)\s*\d{2,8}|(?:Building|Bldg\.?|House|Villa|Flat|Apt\.?)\s+\d+[A-Za-z]?,?\s+[\p{L}\d' -]{2,60}?\b(?:Street|St|Road|Rd|Avenue|Ave|District)\b\.?)/gu, token: "[ADDRESS]" },
    { kind: "address", pattern: /(\b(?:lives|living|resides|residing)\s+(?:at|in|on)\s+|\b[Rr]esident\s+of\s+|\bhome\s+is\s+(?:at|in)\s+)(\d[^;\n|.[]{2,120})/gu, token: "[ADDRESS]" },
    { kind: "name", pattern: new RegExp(String.raw`(\b(?:${labels("patient's name", "patient name", "name of the patient", "name of patient", "full name", "next of kin", "guardian's name", "guardian", "mother's name", "patient", "pt")})\s*[:=]\s*|(?:اسم\s+المريض|المريض|اسم\s+الأم)\s*[:=]\s*)(${PERSON})`, "gu"), token: "[NAME]" },
    { kind: "name", pattern: new RegExp(String.raw`(\b(?:Patient|PATIENT|Pt\.?|PT\.?|Next\s+of\s+kin)\s+)(${PERSON})`, "gu"), token: "[NAME]", keep: (value) => NOT_A_NAME_LOWER.has(firstWord(value).toLowerCase()) },
    { kind: "name", pattern: /((?:المريض|المريضة)\s+)(\p{Script=Arabic}+(?:\s+\p{Script=Arabic}+){0,3})/gu, token: "[NAME]", keep: (value, text, at) => NOT_AN_ARABIC_NAME.has(firstWord(value)) || !IDENTIFIED_LINE.test(lineAround(text, at)) },
    { kind: "name", pattern: new RegExp(String.raw`(\b(?:Dr|DR|Prof|Nurse|Sister)\.?\s+)(${PERSON})`, "gu"), token: "[NAME]" },
    { kind: "name", pattern: new RegExp(String.raw`(\b(?:belongs\s+to|named|for\s+patient)\s+)(${PERSON})`, "gu"), token: "[NAME]" },
    { kind: "name", pattern: new RegExp(String.raw`(\b(?:Mr|Mrs|Ms|Miss|Mx|MR|MRS|MS)\.?\s+)(${PERSON})`, "gu"), token: "[NAME]" },
  ];
  const PATIENT_CONTEXT = /\[(?:MRN|DOB|ID)\]|\b(?:age|sex|gender|diagnosis|ward|bed)\s*[:=]|(?:العمر|الجنس|التشخيص|الجناح|السرير)\s*[:=]?\s*[\d٠-٩\p{Script=Arabic}]/iu;
  const BARE_NAME = new RegExp(String.raw`(\b(?:${labels("first name", "last name", "family name", "surname", "name")})\s*[:=]\s*|(?:الاسم|اسم\s+العائلة)\s*[:=]\s*)(${PERSON})`, "gu");
  const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/gu;
  const isNumericRange = (run: string, before: string, after: string) => {
    const range = RANGE.exec(run);
    if (!range || Number(range[1]) >= Number(range[2])) return false;
    if (/^\d{2,4}$/u.test(range[1]!) && /^\d{7}$/u.test(range[2]!)) return false;
    return RANGE_BEFORE.test(before.slice(-24)) || RANGE_AFTER.test(after.slice(0, 24));
  };
  return (text: string): Deidentified => {
    const found: Deidentified["found"] = {};
    const count = (kind: IdentifierKind) => {
      found[kind] = (found[kind] ?? 0) + 1;
    };
    let masked = redactSecretsInText(text);
    if (masked !== text) count("secret");
    masked = masked.replace(ORACLE_EMAIL, () => {
      count("email");
      return "[EMAIL]";
    });
    for (const { kind, pattern, token, keep } of LABELLED) {
      masked = masked.replace(pattern, (match: string, label: string, value: string, at: number, whole: string) => {
        if (keep?.(value, whole, at)) return match;
        count(kind);
        return `${label}${token}`;
      });
    }
    masked = masked.split("\n").map((line) => PATIENT_CONTEXT.test(line) ? line.replace(BARE_NAME, (_match, label: string) => {
      count("name");
      return `${label}[NAME]`;
    }) : line).join("\n");
    masked = masked.replace(IBAN, (match) => {
      if (!/\d{4}/u.test(match.slice(4))) return match;
      count("iban");
      return "[IBAN]";
    });
    let result = "";
    let offset = 0;
    const maskNumbers = (part: string) => part.replace(LONG_ID, () => {
      count("id");
      return "[ID]";
    }).replace(PHONE, (run: string, at: number, whole: string) => {
      if (run.replace(/\D/g, "").length < 7 || /^\d+(?:\.\d+)?$/.test(run) ||
          isNumericRange(run, whole.slice(0, at), whole.slice(at + run.length))) return run;
      count("phone");
      return `${run.startsWith("(") && !run.includes(")") ? "(" : ""}[PHONE]`;
    });
    for (const match of masked.matchAll(PROTECTED)) {
      result += maskNumbers(masked.slice(offset, match.index)) + match[0];
      offset = match.index + match[0].length;
    }
    return { text: result + maskNumbers(masked.slice(offset)), found };
  };
})();

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LETTERS = ["a", "Z", "é", "ß", "ع", "中", "\u00aa", "\u02c1", "\u017f", "\u212a", "\u{1d400}", "\u{10400}", "\u{20000}"];
const NUMBERS = ["0", "9", "٣", "۵", "²", "Ⅻ", "\u{1d7d8}", "\u{10107}"];
const LOCAL_ONLY = ["_", ".", "%", "+"];
const NEITHER = [" ", "\t", "\n", "\u00a0", "\u2028", "!", "#", "/", ":", ";", "<", ">", "(", ")", "[", "]", "\"", "'", "`", "~", "\u0301", "\u200d", "\ufeff",
  "\u{1f600}", "\u{e0001}", "\u{10ffff}", "\ud800", "\udc00", "\udbff", "\udfff", "\uff20", "\ufe6b"];
const EMAIL_PIECES = ["@", "@", "@", "@@", "-", "-", ".", "..", "a@b.c", "x@y", "a.b+c@d-e.f", "layla@example.test", "ops@clinic.example.sa", "ü@ex.de",
  "a@b.c@d.e", ".@.", "a@b.", "a@b..c", "a@-.-", "a@b.c.", "@example.com", "a@", "-@-.-", "%@1.2", "\u{1d400}@\u{1d7d8}.\u{1d400}", "\ud800@a.b", "a@b\ud800.c", "a\uff20b.cd @"];

function emailText(random: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const classes = [LETTERS, NUMBERS, LOCAL_ONLY, NEITHER, EMAIL_PIECES, EMAIL_PIECES];
  let text = random() < 0.1 ? "@" : "";
  for (let parts = Math.floor(random() * 20); parts > 0; parts--) {
    const piece = pick(pick(classes));
    text += random() < 0.06 ? piece.repeat(2 + Math.floor(random() * 30)) : piece;
  }
  return random() < 0.1 ? `${text}@` : text;
}

function* everyText(alphabet: readonly string[], length: number, prefix = ""): Generator<string> {
  yield prefix;
  if (length) for (const symbol of alphabet) yield* everyText(alphabet, length - 1, prefix + symbol);
}

const AT_LOOKALIKES = ["a\uff20b.cd @", "a\ufe6bb.cd @", "x@y a\uff20b.cd", "a\uff20b.cd@e.fg"];

function oracleEmails(text: string): { text: string; count: number } {
  let count = 0;
  return { text: text.replace(ORACLE_EMAIL, () => { count++; return "[EMAIL]"; }), count };
}

function actualEmails(text: string): { text: string; count: number } {
  let count = 0;
  return { text: maskEmails(text, () => { count++; }), count };
}

it("masks exactly the e-mail addresses the regular expression matched, over a million generated texts", { timeout: hostTimeout(120_000) }, () => {
  const differences: { text: string; expected: unknown; actual: unknown }[] = [];
  const compare = (text: string) => {
    const expected = oracleEmails(text);
    const actual = actualEmails(text);
    if ((actual.text !== expected.text || actual.count !== expected.count) && differences.length < 5) differences.push({ text, expected, actual });
    return expected.count;
  };
  let exhaustive = 0;
  for (const text of everyText(["a", "1", "_", ".", "%", "+", "-", "@", " ", "\u{1d400}", "\ud800"], 5)) {
    compare(text);
    exhaustive++;
  }
  for (const text of AT_LOOKALIKES) compare(text);
  const random = seeded(0xe7a11);
  let emails = 0;
  for (let index = 0; index < 1_000_000; index++) emails += compare(emailText(random));
  expect(differences).toEqual([]);
  expect(exhaustive).toBe(177_156);
  expect(emails).toBeGreaterThan(500_000);
});

const CARRIAGE_RETURN = "رقم الملف: 12345\rالمريض محمد علي";
const CLINICAL = ["MRN: ", "mrn", "Medical Record Number:", "File No. ", "file number = ", "File", "Record #", "record:", "case number", "Case No.", "No.", "Number",
  "رقم الملف", "رقم الملف:", "الرقم الطبي", "رقم المريض =", "رقم الهوية:", "الهوية الوطنية", "رقم الإقامة", "تاريخ الميلاد", "تاريخ الميلاد:",
  "تاريخ الدخول", "تاريخ الخروج:", "تاريخ الزيارة", "العمر", "الجنس:", "التشخيص", "الجناح", "السرير", "المريض", "المريضة", "اسم المريض:", "الاسم:",
  "محمد", "علي", "عبدالله القحطاني", "يجب", "يعاني", "National ID ", "passport no. ", "SSN ", "DOB: ", "Born on ", "Born in ", "birth:", "Admitted on ",
  "Visit date: ", "seen on ", "Address: ", "lives at ", "P.O. Box ", "Building ", "Patient: ", "Patient ", "Pt. ", "Dr. ", "Nurse ", "Mrs. ", "Name: ",
  "first name = ", "Age: ", "Diagnosis: ", "Ward:", "[MRN]", "[DOB]", "[ID]", "[DATE]", "Ahmed Saleh", "Layla Haddad", "Safety", "K. Haddad", "\u017fam",
  "00482913", "A-77812", "12-345/67", "5521873", "12345", "123456789", "1234567890123", "2026-03-14", "12/03/1980", "3 March 1990", "January 3, 2026",
  "٢٠٢٥/٠٢/١٤", "1958", "050-1234567", "+966 55 123 4567", "(055) 765-4321", "4500 – 11000", "10-20 mg", "CPT 1000-2000", "SA03 8000 0000 6080 1016 7519",
  "GB82WEST12345698765432", "6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c", "[doc:v2:3]", "sk-ant-abcdefghijklmnopqrst", "password=hunter22", "44 Olaya St", "Street",
  "layla@example.test", "a@b.c", "@", ":", "=", "#", ".", ",", ";", "-", "/", "|", "\n", " ", "  ", "\t", "\u00a0", "\u2028", "\u3000", "\u{1f600}", "\ud800", "\r", "\r\n"];
const STRETCHES = [" ", "\u00a0", "\t", "\n", "\r", "a", "1", "ع", "-", ":", "المريض علي "];
const LABELS = ["MRN", "File", "file", "Record", "Case", "رقم الملف", "الرقم الطبي", "رقم المريض", "رقم الهوية", "الهوية الوطنية", "رقم الإقامة",
  "تاريخ الميلاد", "تاريخ الدخول", "تاريخ الخروج", "تاريخ الزيارة", "العمر", "الجنس", "التشخيص", "الجناح", "السرير", "DOB", "Admitted on", "Name", "Patient"];
const GLUE = [" ", " ", "\t", "\u00a0", "\n", "\r", "\u3000", ":", "#", "=", "No", "No.", "no", "Number", "number"];
const VALUES = ["5521873", "00482913", "12345", "A12345", "ab-12", "x9", "2026-03-14", "٢٠٢٥/٠٢/١٤", "3 Jan 2026", "January 3, 2026", "45", "ذكر", "محمد",
  "Ahmed Saleh", "x", ""];

function clinicalText(random: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  let text = "";
  for (let parts = Math.floor(random() * 16); parts > 0; parts--) {
    const roll = random();
    if (roll < 0.08) text += pick(STRETCHES).repeat(2 + Math.floor(random() * 40));
    else if (roll < 0.2) text += emailText(random);
    else if (roll < 0.4) {
      text += pick(LABELS);
      for (let glue = Math.floor(random() * 5); glue > 0; glue--) text += pick(GLUE);
      text += pick(VALUES);
    } else text += pick(CLINICAL);
  }
  return text;
}

it("de-identifies byte for byte as the regular expressions did", { timeout: hostTimeout(120_000) }, () => {
  const differences: { text: string; expected: string; actual: string }[] = [];
  const compare = (text: string) => {
    const expected = JSON.stringify(oracleDeidentify(text));
    const actual = JSON.stringify(deidentify(text));
    if (actual !== expected && differences.length < 5) differences.push({ text, expected, actual });
    return expected;
  };
  for (const text of [...PHI_MATRIX.map((row) => row.text), ...KEEP_MATRIX, ...NOT_REMOVED, CARRIAGE_RETURN]) compare(text);
  const random = seeded(0xd1d);
  let masked = 0;
  for (let index = 0; index < 300_000; index++) if (!compare(clinicalText(random)).endsWith('"found":{}}')) masked++;
  expect(differences).toEqual([]);
  expect(masked).toBeGreaterThan(150_000);
});

it("masks only an ASCII @, never a full-width or small commercial at", () => {
  for (const text of AT_LOOKALIKES) {
    expect(actualEmails(text), text).toEqual(oracleEmails(text));
    expect(deidentify(text), text).toEqual(oracleDeidentify(text));
  }
  expect(deidentify("a\uff20b.cd @").text).toBe("a\uff20b.cd @");
});

it("reads an Arabic name's line as the regular expressions did, ended by \\n alone", () => {
  expect(deidentify(CARRIAGE_RETURN).text).toBe("رقم الملف: [MRN]\rالمريض [NAME]");
  expect(deidentify(CARRIAGE_RETURN)).toEqual(oracleDeidentify(CARRIAGE_RETURN));
});

const KiB = 1024;
const filled = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

it("takes time linear in the text on runs crafted to make the regular expressions backtrack", () => {
  const crafted = [
    filled("a", 64 * KiB),
    `${filled("a", 64 * KiB)}@`,
    `${filled("a", 32 * KiB)}@${filled("b", 32 * KiB)}`,
    `a@${filled("b", 64 * KiB)}`,
    `${filled("\u{1d400}", 64 * KiB)}@`,
    `رقم الملف${filled(" ", 64 * KiB)}x`,
    `رقم الهوية${filled(" ", 64 * KiB)}x`,
    `تاريخ الميلاد${filled(" ", 64 * KiB)}x`,
    `تاريخ الدخول${filled(" ", 64 * KiB)}x`,
    `File${filled(" ", 64 * KiB)}x`,
    `العمر${filled(" ", 64 * KiB)}x`,
    filled("المريض محمد علي. ", 64 * KiB),
    `[MRN] ${filled("المريض محمد ", 512 * KiB)}`,
  ];
  for (const text of crafted) {
    const started = performance.now();
    deidentify(text);
    searchableText(text);
    expect(performance.now() - started, text.slice(0, 40)).toBeLessThan(hostTimeout(1000));
  }
});

it("chunks a PDF page whose table header is a long run of letters in time that grows with the passages it makes", () => {
  const size = 64 * KiB;
  const chunked = (head: string) => {
    const header = `${head}\n|---|`;
    const page = `${header}\n${filled("| x |\n", size - header.length - 1).replace(/\n?[^\n]*$/u, "")}`;
    const started = performance.now();
    const { passages } = pagePassages("crafted.pdf", [page]);
    expect(performance.now() - started, `a header of ${header.length} characters`).toBeLessThan(hostTimeout(1000));
    return passages;
  };
  // A header too long to repeat in each passage leaves the table out (knowledge-base/store.ts TABLE_HEADER_MAX).
  expect(chunked(`| ${filled("a", Math.floor((size * 2) / 3))} |`)).toEqual([]);
  // One about as long as is repeated: eight column names of 540 letters.
  const longest = `| ${Array.from({ length: 8 }, () => filled("a", 540)).join(" | ")} |`;
  const passages = chunked(longest);
  expect(passages.length).toBeGreaterThan(30);
  expect(passages.filter((passage) => !passage.startsWith(`${longest}\n|---|\n| x |`))).toEqual([]);
});
