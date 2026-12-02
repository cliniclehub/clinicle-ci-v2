import { redactSecretsInText } from "../redact.ts";
import { shadowed } from "../shadow-hook.ts";

export type IdentifierKind = "secret" | "email" | "name" | "mrn" | "dob" | "date" | "address" | "id" | "iban" | "phone";

export interface Deidentified {
  text: string;
  found: Partial<Record<IdentifierKind, number>>;
}

const EMAIL_LOCAL = /[\p{L}\p{N}_.%+-]+/gu;
const EMAIL_DOMAIN = /[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/uy;

/** Security invariant: replaces exactly what `/[\p{L}\p{N}_.%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu` matches, in
 * time linear in the text. */
export function maskEmails(text: string, onEmail: () => void): string {
  if (!text.includes("@")) return text;
  let out = "";
  let kept = 0;
  EMAIL_LOCAL.lastIndex = 0;
  for (let local = EMAIL_LOCAL.exec(text); local; local = EMAIL_LOCAL.exec(text)) {
    const at = EMAIL_LOCAL.lastIndex;
    if (text[at] !== "@") continue;
    EMAIL_DOMAIN.lastIndex = at + 1;
    if (!EMAIL_DOMAIN.test(text)) continue;
    out += `${text.slice(kept, local.index)}[EMAIL]`;
    kept = EMAIL_LOCAL.lastIndex = EMAIL_DOMAIN.lastIndex;
    onEmail();
  }
  return out + text.slice(kept);
}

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
function labels(...phrases: string[]): string {
  const word = (text: string) => text.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`).replace(/'/gu, "['’]").replace(/\./gu, "\\.");
  return phrases.map((phrase) => phrase.split(" ").map(word).join(String.raw`\s+`)).join("|");
}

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
function identifiedLineAt(text: string): (at: number) => boolean {
  let start = 0;
  let end = -1;
  let identified = false;
  return (at) => {
    if (at < start || at >= end) {
      start = text.lastIndexOf("\n", at) + 1;
      end = text.indexOf("\n", at);
      if (end < 0) end = text.length;
      identified = IDENTIFIED_LINE.test(text.slice(start, end));
    }
    return identified;
  };
}

const LABELLED: { kind: IdentifierKind; pattern: RegExp; token: string; keep?(value: string, identifiedLine: () => boolean): boolean }[] = [
  {
    kind: "mrn",
    pattern: new RegExp(String.raw`(\b(?:mrn|medical\s+record(?:\s+(?:number|no\.?|#))?|file\s+(?:number|no\.?|#)|patient\s+(?:id|number|no\.?|#)|hospital\s+(?:number|no\.?|#)|chart\s+(?:number|no\.?|#))(?:${SEP})|(?:رقم\s+الملف|الرقم\s+الطبي|رقم\s+المريض)\s*(?:[:#=]\s*)?)(${CODE})`, "giu"),
    token: "[MRN]",
  },
  {
    kind: "mrn",
    pattern: /(\b(?:[Ff]ile|[Rr]ecord|[Cc]ase)\s*(?:(?:[Nn]o\.?|[Nn]umber|#)\s*)?(?:[:#=]\s*)?)(\d{5,}[A-Za-z0-9-]*)/gu,
    token: "[MRN]",
  },
  {
    kind: "id",
    pattern: new RegExp(String.raw`(\b(?:national\s+id(?:\s+(?:number|no\.?))?|civil\s+id|iqama(?:\s+(?:number|no\.?))?|emirates\s+id|passport(?:\s+(?:number|no\.?|#))?|ssn|social\s+security(?:\s+number)?)(?:${SEP})|(?:رقم\s+الهوية|الهوية\s+الوطنية|رقم\s+الإقامة)\s*(?:[:#=]\s*)?)(${CODE})`, "giu"),
    token: "[ID]",
  },
  {
    kind: "dob",
    pattern: new RegExp(String.raw`(\b(?:dob|d\.o\.b\.?|date\s+of\s+birth|birth\s*date|born(?:\s+on)?)(?:${SEP})|\bbirth\s*[:=]\s*|تاريخ\s+الميلاد\s*(?:[:=]\s*)?)(${DATE})`, "giu"),
    token: "[DOB]",
  },
  {
    kind: "dob",
    pattern: /(\b[Bb]orn\s+in\s+)((?:19|20)\d{2})\b/gu,
    token: "[DOB]",
  },
  {
    kind: "date",
    pattern: new RegExp(String.raw`(\b(?:admitted(?:\s+on)?|admission(?:\s+date)?|discharged(?:\s+on)?|discharge\s+date|visit\s+date|date\s+of\s+(?:visit|service|admission|discharge)|seen\s+on|appointment(?:\s+date)?)(?:${SEP})|تاريخ\s+(?:الدخول|الخروج|الزيارة)\s*(?:[:=]\s*)?)(${DATE})`, "giu"),
    token: "[DATE]",
  },
  {
    kind: "address",
    pattern: /(\b(?:home\s+address|address|residence)\s*[:=]\s*|العنوان\s*[:=]\s*)([^;\n|[]{3,160})/giu,
    token: "[ADDRESS]",
  },
  {
    kind: "address",
    pattern: /(\b)((?:P\.?\s?O\.?\s?Box|ص\.?\s?ب\.?)\s*\d{2,8}|(?:Building|Bldg\.?|House|Villa|Flat|Apt\.?)\s+\d+[A-Za-z]?,?\s+[\p{L}\d' -]{2,60}?\b(?:Street|St|Road|Rd|Avenue|Ave|District)\b\.?)/gu,
    token: "[ADDRESS]",
  },
  {
    kind: "address",
    pattern: /(\b(?:lives|living|resides|residing)\s+(?:at|in|on)\s+|\b[Rr]esident\s+of\s+|\bhome\s+is\s+(?:at|in)\s+)(\d[^;\n|.[]{2,120})/gu,
    token: "[ADDRESS]",
  },
  {
    kind: "name",
    pattern: new RegExp(String.raw`(\b(?:${labels("patient's name", "patient name", "name of the patient", "name of patient", "full name", "next of kin", "guardian's name", "guardian", "mother's name", "patient", "pt")})\s*[:=]\s*|(?:اسم\s+المريض|المريض|اسم\s+الأم)\s*[:=]\s*)(${PERSON})`, "gu"),
    token: "[NAME]",
  },
  {
    kind: "name",
    pattern: new RegExp(String.raw`(\b(?:Patient|PATIENT|Pt\.?|PT\.?|Next\s+of\s+kin)\s+)(${PERSON})`, "gu"),
    token: "[NAME]",
    keep: (value) => NOT_A_NAME_LOWER.has(firstWord(value).toLowerCase()),
  },
  {
    kind: "name",
    pattern: /((?:المريض|المريضة)\s+)(\p{Script=Arabic}+(?:\s+\p{Script=Arabic}+){0,3})/gu,
    token: "[NAME]",
    keep: (value, identifiedLine) => NOT_AN_ARABIC_NAME.has(firstWord(value)) || !identifiedLine(),
  },
  {
    kind: "name",
    pattern: new RegExp(String.raw`(\b(?:Dr|DR|Prof|Nurse|Sister)\.?\s+)(${PERSON})`, "gu"),
    token: "[NAME]",
  },
  {
    kind: "name",
    pattern: new RegExp(String.raw`(\b(?:belongs\s+to|named|for\s+patient)\s+)(${PERSON})`, "gu"),
    token: "[NAME]",
  },
  {
    kind: "name",
    pattern: new RegExp(String.raw`(\b(?:Mr|Mrs|Ms|Miss|Mx|MR|MRS|MS)\.?\s+)(${PERSON})`, "gu"),
    token: "[NAME]",
  },
];
const PATIENT_CONTEXT = /\[(?:MRN|DOB|ID)\]|\b(?:age|sex|gender|diagnosis|ward|bed)\s*[:=]|(?:العمر|الجنس|التشخيص|الجناح|السرير)\s*(?:[:=]\s*)?[\d٠-٩\p{Script=Arabic}]/iu;
const BARE_NAME = new RegExp(String.raw`(\b(?:${labels("first name", "last name", "family name", "surname", "name")})\s*[:=]\s*|(?:الاسم|اسم\s+العائلة)\s*[:=]\s*)(${PERSON})`, "gu");
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/gu;

function isNumericRange(run: string, before: string, after: string): boolean {
  const range = RANGE.exec(run);
  if (!range || Number(range[1]) >= Number(range[2])) return false;
  if (/^\d{2,4}$/u.test(range[1]!) && /^\d{7}$/u.test(range[2]!)) return false;
  return RANGE_BEFORE.test(before.slice(-24)) || RANGE_AFTER.test(after.slice(0, 24));
}

export function deidentify(text: string): Deidentified {
  const found: Deidentified["found"] = {};
  const count = (kind: IdentifierKind) => {
    found[kind] = (found[kind] ?? 0) + 1;
  };
  let masked = redactSecretsInText(text);
  if (masked !== text) count("secret");
  masked = maskEmails(masked, () => count("email"));
  for (const { kind, pattern, token, keep } of LABELLED) {
    const identifiedLine = identifiedLineAt(masked);
    masked = masked.replace(pattern, (match: string, label: string, value: string, at: number) => {
      if (keep?.(value, () => identifiedLine(at))) return match;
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
  return shadowed("deidentify", text, { text: result + maskNumbers(masked.slice(offset)), found });
}
