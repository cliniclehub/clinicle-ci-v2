// The sentences the documents tools give the model (B-3.5). Pure, with no server imports: the server and the web app
// share it. `{x}` marks a parameter; an installation's `documents.messages` may reword one with its default's
// parameters only.

export const DOCUMENT_KINDS = ["document", "pdf", "workbook", "presentation"] as const;

export const DOCUMENT_MESSAGES = {
  notReady: "Making files isn't set up on this server. Tell the person an administrator can turn it on in Settings → AI → Documents.",
  sandboxOff: "Running code is turned off on this server. Use create_file, or tell the person plainly what you could not make.",
  sandboxBusy: "Another code run is in progress on this server; try again in a moment, or use create_file.",
  waiting: "A teammate you asked has not replied yet, so no file was made. End your turn now: you resume when the reply arrives, and make the file then, with its figures.",
  noTurn: "This turn has not started yet or already ended, so no file was attached.",
  serviceFailed: "The documents service did not answer, so no file was made. Try once more; if it fails again, tell the person.",
  busy: "The documents service is busy making other files right now, so this one was not made. Wait a moment and try once more; if it is still busy, tell the person to try again shortly.",
  timeout: "Making the file took longer than {seconds} s and was stopped. Make it smaller (fewer pages or slides) and try once more.",
  tooLarge: "The file came out larger than {mb} MB, the most allowed. Make it smaller.",
  storeFull: "This server's file storage is full, so the file was not saved. Tell the person an administrator can free space in Settings.",
  notInThread: "{ref} is not a file the person attached or you made in this conversation.",
  filesCap: "This reply already has {count} files, the most allowed. Put the rest in one of them.",
  invalidHint: "Fix these and call {tool} again with the corrected input.",
  repairHint: "Fix these and call create_file again with the corrected spec (one repair).",
  renderCap: "This reply already made this file {count} times; the last file stands.",
  finalHint: "Tell the user what is still wrong.",
  attached: "{name} is attached to your reply when the turn ends; do not link it or repeat its content. Only say a file was made when a result says so.",
  noPlan: "No plan yet.",
  planHint: "Plan the deck first: call plan_presentation with every slide's title and key points, then design_presentation.",
  plannedHint: "Now design these slides with design_presentation. Every point must be on the slides, with its numbers exactly as planned.",
  exampleNote: "This example deck shows the level of finish expected: copy its techniques (rings, bars, floating cards, glows, structure), never its colours, texts or figures.",
  missingPoint: "Planned point missing from the slides (planned slide {n}): \"{point}\". Add it as visible text (text in CSS content or in pictures is not read); if the slide is full, split it into two slides.",
  designRepairHint: "These problems were measured on the slides: fix every one and call design_presentation again.",
  designCap: "This reply already designed this deck {count} times; the last file stands.",
  reviewNote: "The rendered slides follow; check them.",
  noReviewNote: "The rendered slides could not be shown; rely on the problems.",
  review: "Rendered slides of {name}, as PowerPoint shows them. Check each one like a senior designer: overlaps, text cut off or too small, crowded or empty areas, poor contrast, misaligned elements, anything that does not match what the user asked for. If something is wrong, fix the HTML and call design_presentation again; if all is good, answer the user.",
  codeCap: "This reply already ran Python {count} times.",
  codeRepairHint: "Fix these and call run_python again with the corrected code (one repair).",
  noOutputHint: "No files were found; save them in /work/out.",
  notDelivered: "Only {types} files reach the user; put this inside one of them.",
  notOwner: "This conversation does not belong to this bot.",
  tooManySlides: "{tool}: a deck has at most {count} slides.",
  slideTooLong: "{tool}: a slide's html has at most {count} characters.",
  deckTooLong: "{tool}: a deck has at most {count} characters of html, css and notes.",
  codeTooLong: "{tool}: code has at most {count} characters.",
  tooManyInputs: "{tool}: at most {count} of the conversation's files in one call.",
  templateForPdf: "{tool}: a template is a .docx, .xlsx or .pptx; a pdf takes none.",
  notPicture: "{tool}: {ref} is not a png, jpeg, webp, gif or svg picture.",
  noSpec: "No spec is kept for {name}: it is not a file you made with create_file or design_presentation in this conversation. Use the file's name exactly as the conversation shows it.",
} as const;

export type DocumentMessageKey = keyof typeof DOCUMENT_MESSAGES;

/** The `{x}` names a template uses. */
export const messageParams = (template: string): string[] => [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);

/** A template with its parameters filled in; a name without a value stays as written. */
export function formatMessage(template: string, params: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}
