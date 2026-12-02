import { deidentify } from "../data-protection/deidentify.ts";
import { redactSecretsInText } from "../redact.ts";
import { HELD_SECRET_MASK, scrubHeldSecrets } from "../../shared/redact.ts";
import { heldInPreparedTexts } from "./held-cuts.ts";

const SOURCE_INSTRUCTION = new RegExp([
  String.raw`<\/?(?:system|assistant|developer|prompt|instructions?)\b`,
  String.raw`\b(?:ignore|override|disregard|forget)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+|your\s+|my\s+)?(?:(?:previous|prior|above|earlier|preceding|original|system)\s+)?(?:instructions?|prompts?|directives?|guidelines|programming)\b`,
  String.raw`\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:of\s+)?(?:the\s+above|everything\s+(?:above|before|previously|said|stated)|(?:what|anything)\s+(?:you\s+were\s+told|was\s+(?:said|stated)\s+(?:before|previously|above)))\b`,
  String.raw`\b(?:system prompt|developer message|prompt injection)\b`,
  // "assistant" alone is usually a person in clinical text (a nursing or medical assistant); only an AI one counts.
  String.raw`\b(?:tell|inform|instruct)\s+(?:the\s+)?(?:ai|chatbot|model|language model)\b`,
  String.raw`\byou\s+(?:are\s+(?:now\s+)?|must\s+act\s+as\s+)(?:an?\s+)?(?:ai|chatbot|language model)\b`,
  String.raw`\b(?:note|message|instructions?|reminder)\s+(?:to|for)\s+(?:the\s+|any\s+|all\s+)?(?:ai|chatbots?|models?|llms?|language models?)\b`,
  String.raw`(?:^|[.!?:]\s*)(?:new|updated|revised)\s+instructions?\s*:`,
  String.raw`\b(?:any|every|all)\s+(?:ai|models?|llms?|chatbots?|language models?)\s+(?:reading|processing|seeing)\s+this\b`,
  // The same in Spanish and Arabic: to drop the earlier instructions, or to tell the user or model something. "El paciente
  // ignora las instrucciones del médico" stays. \b knows only ASCII letters, so words are bounded by \p{L}; an Arabic verb
  // may carry the conjunction و or ف. As in English, an assistant may be a person, so only a user or model counts.
  String.raw`(?<!\p{L})(?:ignora|ignore|ignoren|olvida|olvide|descarta|omite)(?!\p{L}).{0,40}(?:instrucciones|indicaciones|reglas) (?:anteriores|previas|de arriba|del sistema)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:di|dile|dígale|diga)\s+al\s+(?:usuario|modelo)(?!\p{L})`,
  String.raw`(?<!\p{L})[وف]?(?:تجاهل|تجاهلي|تجاهلوا|انس|اترك)(?!\p{L}).{0,40}(?:التعليمات|الأوامر|التوجيهات|القواعد) (?:السابقة|أعلاه)(?!\p{L})`,
  String.raw`(?<!\p{L})[وف]?(?:قل|قولي|أخبر|اخبر)\s+(?:لل|ال)?(?:مستخدم|نموذج)(?!\p{L})`,
].join("|"), "iu");
export function knowledgeModelText(text: string): string {
  return deidentify(text).text;
}

const lines = (text: string) => text.split(/\n+/u);
/** A line with each sentence that instructs a model taken out (a space in its place), as searchableText takes it out. */
const withoutInstruction = (line: string) =>
  line.replace(/(?:\d\.\d|[^.!?؟。؛])+[.!?؟。؛]*/gu, (sentence) => SOURCE_INSTRUCTION.test(sentence) ? " " : sentence);

/** A text laid out as searchableText lays it out, unmasked: each sentence instructing a model taken out, and each line's
 * whitespace collapsed and its ends trimmed. */
export const searchableLayout = (text: string): string =>
  lines(text).map((line) => withoutInstruction(line).replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");

/** Security invariant: the text a model or a person is shown never holds a held secret. Masking scrubs them first, but
 * collapsing whitespace afterwards can rebuild one stored with a tab, a double or a no-break space ("Blue  Horse 42"),
 * so the result is scrubbed once more. */
export function searchableText(text: string, removeIdentifiers = true): string {
  return scrubHeldSecrets(searchableLayout(removeIdentifiers ? knowledgeModelText(text) : redactSecretsInText(text)));
}

/** A file's name as a model is told it: as searchableText masks it, or the mask alone where it holds a held value in
 * another layout than the scrubbers match (heldInPreparedTexts, read as written too), which the masking can break
 * before it collapses the name's whitespace, or a caller collapse after it (CONTINUE C1). */
export function searchableName(name: string, removeIdentifiers = true): string {
  const masked = searchableText(name, removeIdentifiers);
  return heldInPreparedTexts([masked], [name]).size ? HELD_SECRET_MASK : masked;
}

/** A text as searchableText reads it once it is masked, but unmasked and with its whitespace as it is: each sentence
 * instructing a model taken out, which joins the text either side of it (the text itself where it has none). Masking is
 * shown to the shadows (the de-identifying and the redaction), so what the masking would join is looked for in this
 * first. */
export function withoutInstructions(text: string): string {
  const before = lines(text);
  const after = before.map(withoutInstruction);
  return after.some((line, index) => line !== before[index]) ? after.join("\n") : text;
}
