import { t } from "@/lib/i18n";
import type { KnowledgeAnswer, KnowledgeSource } from "../../../../../be/ai/shared/knowledge-base";

/** A PDF or image cites its page, an Excel file its sheet, a PowerPoint file its slide; the rest their passage. */
function citationLabel(source: KnowledgeSource, name: string): string {
  const { kind, page, label } = source;
  if (kind === "xlsx" && (label || page !== undefined)) return t("knowledgeBase.sheetCitation", { name, label: label ? `⁨${label}⁩` : String(page) });
  if (kind === "pptx" && page !== undefined) return t("knowledgeBase.slideCitation", { name, page });
  if (page !== undefined && kind !== "docx" && kind !== "html") return t("knowledgeBase.pageCitation", { name, page });
  return t("knowledgeBase.citation", { name, passage: source.passage });
}

/** A citation: a button that opens the source; a synced source also links to the original file. The name is
 * isolated so a Latin file name keeps its order inside Arabic words. */
export function Citation({ source, onOpen }: { source: KnowledgeSource; onOpen(source: KnowledgeSource): void }) {
  const name = `⁨${source.name}⁩`;
  const label = citationLabel(source, name);
  return <>
    <button type="button" data-knowledge-citation className="text-start underline" onClick={() => onOpen(source)}>{label}</button>
    {source.location && <span dir="auto"> · {source.location}</span>}
    {source.link && <>{" "}<a className="underline" href={source.link} target="_blank" rel="noopener noreferrer">{t("knowledgeSources.drive.open")}</a></>}
  </>;
}

/** An answer as Ask shows it: what it searched, whether it is whole, and each part's quote with its citation (and a
 * second source that disagrees). Used by the Knowledge Base's Ask panel and by a bot's answer in a conversation. */
export function KnowledgeAnswerParts({ answer, onOpen, retrieved = false }: { answer: KnowledgeAnswer; onOpen(source: KnowledgeSource): void; retrieved?: boolean }) {
  return <>
    {answer.scope && (
      <p data-knowledge-searched className="break-words px-3.5 pt-3 text-[12px] text-ink-secondary">
        {t(answer.scope.mode === "only" ? "knowledgeBase.searchedOnly" : "knowledgeBase.searchedExcept", { names: answer.scope.files.map(({ name }) => `⁨${name}⁩`).join(", ") })}
      </p>
    )}
    {(answer.status === "conflict" || answer.status === "partial") && (
      <p data-knowledge-status={answer.status} className="break-words px-3.5 pt-3 text-[12px] text-warning">
        {answer.status === "conflict" ? t("knowledgeBase.statusConflict")
          : t("knowledgeBase.statusPartial", { answered: answer.parts.filter(({ source }) => source).length, total: answer.parts.length })}
      </p>
    )}
    {answer.parts.map(({ question: asked, source, conflict }, index) => (
      <article key={`${index}:${asked}`} className="space-y-2 px-3.5 py-3 text-[13px] text-ink">
        {!retrieved && <h4 dir="auto" className="break-words font-medium">{asked}</h4>}
        {source ? <>
          <blockquote dir="auto" className="break-words">{source.quote}</blockquote>
          <p className="break-words text-[12px] text-ink-secondary"><Citation source={source} onOpen={onOpen} /></p>
          {conflict && <div data-knowledge-conflict className="space-y-2 border-s-2 border-warning ps-2.5">
            <p className="text-[12px] font-medium text-warning">{t("knowledgeBase.conflictLabel")}</p>
            <blockquote dir="auto" className="break-words">{conflict.quote}</blockquote>
            <p className="break-words text-[12px] text-ink-secondary"><Citation source={conflict} onOpen={onOpen} /></p>
          </div>}
        </> : <p className="text-ink-secondary">{t("knowledgeBase.noAnswer")}</p>}
      </article>
    ))}
  </>;
}
