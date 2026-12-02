import { t } from "@/lib/i18n";
import type { KnowledgeDocument, KnowledgeReadiness } from "../../../../../be/ai/shared/knowledge-base";
import { NoteRow } from "../bot-panel/rows";

export interface ReadinessLine {
  tone?: "warn";
  text: string;
  /** A command that fixes it, shown as one line to copy. */
  command?: string;
}

/** What the readiness says, in the order it matters: whether Ask can answer at all, then how it finds passages. A model
 * the data-protection settings refuse is said by the Ask card itself, so it isn't repeated here. */
export function readinessLines(readiness: KnowledgeReadiness): ReadinessLine[] {
  const lines: ReadinessLine[] = [];
  if (!readiness.answers.ready && readiness.answers.reason === "no-model") lines.push({ tone: "warn", text: t("knowledgeBase.notReadyNoModel") });
  const { meaning } = readiness;
  if (meaning.ready) {
    lines.push({ text: t(readiness.answers.ready ? "knowledgeBase.readyMeaning" : "knowledgeBase.meaningReady") });
    return lines;
  }
  lines.push({ text: t("knowledgeBase.wordsOnly") });
  switch (meaning.reason) {
    case "not-local-ollama": lines.push({ text: t("knowledgeBase.meaningNotLocal") }); break;
    case "ollama-not-running": lines.push({ text: t("knowledgeBase.meaningNotRunning") }); break;
    case "model-not-pulled": lines.push({ text: t("knowledgeBase.meaningNotPulled"), command: `ollama pull ${meaning.model}` }); break;
    case "unreachable": lines.push({ text: t("knowledgeBase.meaningUnreachable") }); break;
  }
  return lines;
}

export function KnowledgeReadinessNote({ readiness }: { readiness: KnowledgeReadiness }) {
  const lines = readinessLines(readiness);
  return (
    <div data-knowledge-readiness={readiness.answers.ready ? readiness.meaning.ready ? "ready" : "words-only" : "not-ready"} role="status" className="space-y-1">
      {lines.map((line) => (
        <div key={line.text}>
          <NoteRow tone={line.tone}>{line.text}</NoteRow>
          {line.command && <code className="ms-3.5 inline-block rounded-md bg-inset px-2 py-1 font-mono text-[12px] leading-4 text-ink select-all">{line.command}</code>}
        </div>
      ))}
    </div>
  );
}

/** A file's own line: how many passages Ask searches in it, and the newer edition Ask answers from instead. */
export function documentDetail(document: KnowledgeDocument): string {
  const passages = document.passages === 1 ? t("knowledgeBase.passage") : t("knowledgeBase.passages", { count: document.passages });
  return document.supersededBy
    ? `${passages} · ${t("knowledgeBase.superseded", { name: `⁨${document.supersededBy}⁩` })}`
    : passages;
}
