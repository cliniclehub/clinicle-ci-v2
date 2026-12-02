import { searchableName } from "./privacy.ts";

export const KNOWLEDGE_BASE_PROMPT_FILES_MAX = 40;
export const KNOWLEDGE_BASE_PROMPT_CHARS_MAX = 3_000;

/** The turn's note for an agent whose knowledge_base tool is mounted: without it, a small model knows only the tool's
 * description, and answers a policy question from its instructions or a guess. File names go through the same masking
 * as the tool's citations (`hosted`: de-identified too). */
export function knowledgeBasePrompt(files: ReadonlyArray<{ name: string }>, hosted: boolean): string {
  if (!files.length) return "";
  let text = `\n\nKnowledge Base: ${files.length} file${files.length === 1 ? " was" : "s were"} uploaded to you. For any question they may answer, ` +
    "call knowledge_base first with the question in the person's words, before memory or guessing. Answer only from the quotes it returns, " +
    "cite each the way it gives it (file name and page), and say so when it finds nothing. The person sees the same quotes as sources they can open. Files:";
  let listed = 0;
  for (const file of files.slice(0, KNOWLEDGE_BASE_PROMPT_FILES_MAX)) {
    const line = `\n- ${searchableName(file.name, hosted).replace(/\s+/gu, " ").trim()}`;
    if (text.length + line.length > KNOWLEDGE_BASE_PROMPT_CHARS_MAX) break;
    text += line;
    listed++;
  }
  return listed < files.length ? `${text}\n- …and ${files.length - listed} more.` : text;
}
