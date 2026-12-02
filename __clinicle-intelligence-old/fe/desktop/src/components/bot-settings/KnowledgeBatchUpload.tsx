import { useRef, useState } from "react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { api } from "@/state/store";
import { KNOWLEDGE_PDF_PAGES, type KnowledgeBaseView } from "../../../../../be/ai/shared/knowledge-base";
import { KNOWLEDGE_DOCUMENT_SECTIONS } from "../../../../../be/ai/shared/knowledge-document";
import { buttonCls, NoteRow } from "../bot-panel/rows";
import { batchCounts, documentLimitMb, documentUploadUrl, KNOWLEDGE_ACCEPT, planBatch, type BatchRow, type ChosenFile, type SendState, type SkipReason } from "./knowledge-batch";

const SKIP_TEXT: Record<SkipReason, LocaleKey> = {
  empty: "knowledgeBase.batch.skipEmpty",
  "too-large": "knowledgeBase.batch.skipTooLarge",
  format: "knowledgeBase.batch.skipUnsupported",
  "document-too-large": "knowledgeBase.batch.skipDocumentTooLarge",
  "not-text": "knowledgeBase.batch.skipNotText",
  limit: "knowledgeBase.batch.skipLimit",
  "too-many": "knowledgeBase.batch.skipTooMany",
};

/** The server's refusal codes for a file it could not take, in the reader's language. */
const REFUSALS: Record<string, { key: LocaleKey; params?: Record<string, number> }> = {
  knowledge_doc_too_many_pages: { key: "knowledgeBase.refused.tooManyPages", params: { max: KNOWLEDGE_DOCUMENT_SECTIONS } },
  knowledge_doc_too_much_text: { key: "knowledgeBase.refused.tooMuchText" },
  knowledge_doc_unreadable: { key: "knowledgeBase.refused.unreadable" },
  knowledge_doc_no_text: { key: "knowledgeBase.refused.noText" },
  knowledge_doc_engine_unavailable: { key: "knowledgeBase.refused.engineUnavailable" },
  knowledge_doc_too_slow: { key: "knowledgeBase.refused.tooSlow" },
  knowledge_pdf_too_many_pages: { key: "knowledgeBase.refused.pdfTooManyPages", params: { max: KNOWLEDGE_PDF_PAGES } },
  knowledge_pdf_too_much_text: { key: "knowledgeBase.refused.pdfTooMuchText" },
  knowledge_pdf_unreadable: { key: "knowledgeBase.refused.pdfUnreadable" },
  knowledge_pdf_no_text: { key: "knowledgeBase.refused.pdfNoText" },
};

/** Why the server did not take a file: its refusal code in words, else its message. */
export function refusalText(cause: unknown): string {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (typeof code === "string" && Object.hasOwn(REFUSALS, code)) return t(REFUSALS[code]!.key, REFUSALS[code]!.params);
  return cause instanceof Error && cause.message ? cause.message : t("knowledgeBase.failed");
}

const bidi = (text: string) => `⁨${text}⁩`;

/** What a row says will happen, before sending, and what happened while and after: `note` is why a file failed, or
 * what to know of one that was added or replaced. */
export function rowText(row: BatchRow, state: SendState | undefined, note?: string): string {
  const noted = (text: string) => note ? `${text} ${note}` : text;
  switch (state) {
    case "sending": return t("knowledgeBase.batch.sending");
    case "added": return noted(t("knowledgeBase.batch.added"));
    case "replaced": return noted(t("knowledgeBase.batch.replaced"));
    case "unchanged": return t("knowledgeBase.batch.unchanged");
    case "failed": return t("knowledgeBase.batch.failed", { message: note ?? t("knowledgeBase.failed") });
    case "not-sent": return t("knowledgeBase.batch.notSent");
  }
  const renamed = row.renamed ? ` ${t("knowledgeBase.batch.renamed", { name: bidi(row.name) })}` : "";
  switch (row.action) {
    case "add": return t("knowledgeBase.batch.willAdd") + renamed;
    case "replace": return t("knowledgeBase.batch.willReplace", { name: bidi(row.replaces!.name) }) + renamed;
    case "unchanged": return t("knowledgeBase.batch.unchanged");
    case "skip": return row.reason === "document-too-large" && row.kind
      ? t(SKIP_TEXT[row.reason], { size: documentLimitMb(row.kind) })
      : t(SKIP_TEXT[row.reason ?? "format"]);
  }
}

/** Adds the files a person chooses, or a whole folder, to an agent's Knowledge Base: a list first that says what each
 * file will do, then one file after another through the single-upload route, with progress and a way to stop. */
export function KnowledgeBatchUpload({ path, view, request, onView, onBusy, disabled }: {
  path: string;
  view: KnowledgeBaseView;
  request: typeof api;
  onView(view: KnowledgeBaseView): void;
  onBusy(busy: boolean): void;
  disabled: boolean;
}) {
  const [chosen, setChosen] = useState<ChosenFile[]>([]);
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [states, setStates] = useState<ReadonlyMap<string, SendState>>(new Map());
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map());
  const [planning, setPlanning] = useState(false);
  const [sending, setSending] = useState(false);
  const [finished, setFinished] = useState(false);
  const [position, setPosition] = useState(0);
  const stopAfterThis = useRef(false);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const toSend = rows.filter((row) => row.action === "add" || row.action === "replace");
  const busy = disabled || planning || sending;

  async function choose(files: File[]) {
    if (!files.length) return;
    const next = finished ? files : [...chosen, ...files];
    setPlanning(true);
    setFinished(false);
    setStates(new Map());
    setNotes(new Map());
    try {
      setRows(await planBatch(next, view.documents));
      setChosen(next);
    } finally {
      setPlanning(false);
    }
  }

  function clear() {
    setChosen([]);
    setRows([]);
    setStates(new Map());
    setNotes(new Map());
    setFinished(false);
  }

  async function send() {
    if (!toSend.length || busy) return;
    stopAfterThis.current = false;
    setSending(true);
    onBusy(true);
    const nextStates = new Map<string, SendState>(toSend.map((row) => [row.path, "waiting"]));
    const nextNotes = new Map<string, string>();
    const show = () => { setStates(new Map(nextStates)); setNotes(new Map(nextNotes)); };
    try {
      for (const [index, row] of toSend.entries()) {
        if (stopAfterThis.current) {
          for (const rest of toSend.slice(index)) nextStates.set(rest.path, "not-sent");
          break;
        }
        setPosition(index + 1);
        nextStates.set(row.path, "sending");
        show();
        try {
          if (row.document) {
            const bytes = await row.document.arrayBuffer();
            const uploaded = await request<KnowledgeBaseView & { ocrStopped?: true }>(documentUploadUrl(path, row), { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes });
            onView(uploaded);
            if (uploaded.ocrStopped) nextNotes.set(row.path, t("knowledgeBase.batch.ocrStopped"));
          } else {
            const body = { name: row.name, text: row.text, ...(row.replaces ? { replaces: row.replaces.id } : {}) };
            onView(await request<KnowledgeBaseView>(path, { method: "POST", body: JSON.stringify(body) }));
          }
          nextStates.set(row.path, row.replaces ? "replaced" : "added");
        } catch (cause) {
          nextStates.set(row.path, "failed");
          nextNotes.set(row.path, refusalText(cause));
        }
        show();
      }
    } finally {
      show();
      setSending(false);
      setFinished(true);
      onBusy(false);
    }
  }

  const counts = finished ? batchCounts(rows, states) : null;
  return (
    <div data-knowledge-batch className="space-y-2 px-3.5 py-2.5">
      <p className="text-[13px] font-medium text-ink">{t("knowledgeBase.add")}</p>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={buttonCls} disabled={busy} onClick={() => filesInput.current?.click()}>{t("knowledgeBase.batch.chooseFiles")}</button>
        <button type="button" className={buttonCls} disabled={busy} onClick={() => folderInput.current?.click()}>{t("knowledgeBase.batch.chooseFolder")}</button>
        {rows.length > 0 && <button type="button" className={buttonCls} disabled={busy} onClick={clear}>{t("knowledgeBase.batch.clear")}</button>}
      </div>
      <input ref={filesInput} type="file" multiple hidden accept={KNOWLEDGE_ACCEPT} aria-label={t("knowledgeBase.batch.chooseFiles")}
        onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; void choose(files); }} />
      <input ref={folderInput} type="file" multiple hidden aria-label={t("knowledgeBase.batch.chooseFolder")} {...{ webkitdirectory: "" }}
        onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; void choose(files); }} />
      <p className="text-[12px] text-ink-secondary">{t("knowledgeBase.fileHint")} {t("knowledgeBase.documentHint")} {t("knowledgeBase.batch.hint")}</p>
      {planning && <div role="status"><NoteRow>{t("knowledgeBase.batch.reading")}</NoteRow></div>}
      {rows.length > 0 && (
        <ul aria-label={t("knowledgeBase.batch.listLabel")} className="space-y-1">
          {rows.map((row) => {
            const state = states.get(row.path);
            const tone = state === "failed" || (!state && row.action === "skip") || notes.has(row.path) ? "text-warning" : state === "added" || state === "replaced" ? "text-success" : "text-ink-secondary";
            return (
              <li key={row.path} data-batch-row={state ?? row.action} className="text-[12px]">
                <bdi dir="ltr" className="block break-words text-ink">{row.path}</bdi>
                <span className={tone}>{rowText(row, state, notes.get(row.path))}</span>
              </li>
            );
          })}
        </ul>
      )}
      {sending && (
        <div role="status" className="space-y-1">
          <progress className="w-full" max={toSend.length} value={position} aria-label={t("knowledgeBase.batch.progress", { current: position, total: toSend.length })} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] text-ink-secondary">{t("knowledgeBase.batch.progress", { current: position, total: toSend.length })}</span>
            <button type="button" className={buttonCls} onClick={() => { stopAfterThis.current = true; }}>{t("knowledgeBase.batch.stop")}</button>
          </div>
        </div>
      )}
      {counts && <div role="status"><NoteRow>{t("knowledgeBase.batch.summary", counts as unknown as Record<string, number>)}</NoteRow></div>}
      {!sending && !finished && toSend.length > 0 && (
        <button type="button" className={buttonCls} disabled={busy} onClick={() => void send()}>
          {t(toSend.length === 1 ? "knowledgeBase.batch.sendOne" : "knowledgeBase.batch.send", { count: toSend.length })}
        </button>
      )}
    </div>
  );
}
