import { searchableName } from "../knowledge-base/privacy.ts";

export const DATA_ROOM_PROMPT_FILES_MAX = 40;
export const DATA_ROOM_PROMPT_CHARS_MAX = 3_000;

/** The turn's note for an agent that holds the Data Room, only when knowledge_search is mounted: without it, the agent
 * knows only the tool's one-line description, so it answers from tables it loaded, memory or guesses instead of the
 * clinic's documents. File names go through the same masking as search results (`hosted`: de-identified too). */
export function dataRoomPrompt(files: ReadonlyArray<{ name: string; modifiedTime: string; status: string }>, hosted: boolean): string {
  const indexed = files.filter(({ status }) => status === "indexed")
    .sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime) || a.name.localeCompare(b.name));
  if (!indexed.length) return "";
  let text = `\n\nData Room: you can read the clinic's Data Room, ${indexed.length} document${indexed.length === 1 ? "" : "s"} available to search. ` +
    "For any question about the clinic's documents, policies, reports, plans, campaigns, terms or lists, call knowledge_search first, " +
    "before data tables, memory or guessing, unless excerpts for the requested files are already supplied in the turn. If the user names a file, answer only from that file. Cite each file and page as the search gives them. If the passages do not support the answer, say what was not found. " +
    "Files, newest first:";
  let listed = 0;
  for (const file of indexed.slice(0, DATA_ROOM_PROMPT_FILES_MAX)) {
    const line = `\n- ${searchableName(file.name, hosted).replace(/\s+/gu, " ").trim()} (modified ${file.modifiedTime.slice(0, 10)})`;
    if (text.length + line.length > DATA_ROOM_PROMPT_CHARS_MAX) break;
    text += line;
    listed++;
  }
  return listed < indexed.length ? `${text}\n- …and ${indexed.length - listed} more: search to find them.` : text;
}
