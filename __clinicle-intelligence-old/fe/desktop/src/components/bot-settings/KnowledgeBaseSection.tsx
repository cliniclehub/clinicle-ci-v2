import { useEffect, useRef, useState } from "react";

import { ApiError } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import type { KnowledgeAnswer, KnowledgeBaseView, KnowledgeDocument, KnowledgeScope, KnowledgeSource } from "../../../../../be/ai/shared/knowledge-base";
import { knowledgeDocumentKind } from "../../../../../be/ai/shared/knowledge-document";
import { buttonCls, Card, NoteRow, RowText, rowCls } from "../bot-panel/rows";
import { Switch } from "../SettingsPrimitives";
import { Select } from "../Select";
import { useBotEditor } from "./BotEditorContext";
import { KnowledgeBatchUpload } from "./KnowledgeBatchUpload";
import { KnowledgeAnswerParts } from "./KnowledgeAnswerParts";
import { KnowledgeSourceDialog } from "./KnowledgeSourceDialog";
import { KnowledgeFileEditor } from "./KnowledgeFileEditor";
import { savedScope, saveScope } from "./knowledge-scope";
import { documentDetail, KnowledgeReadinessNote } from "./KnowledgeReadiness";

/** A small badge naming what a file is, for every file that is not plain text. A PDF has no `kind`. */
function KindBadge({ file }: { file: KnowledgeDocument }) {
  const kind = file.kind ?? (knowledgeDocumentKind(file.name) === "pdf" ? "pdf" : null);
  if (!kind) return null;
  return <span data-knowledge-kind={kind} className="me-1.5 rounded bg-control px-1.5 py-0.5 text-[11px]">{t(`knowledgeBase.kind.${kind}`)}</span>;
}

export function KnowledgeBaseSection({ botId }: { botId: string }) {
  return <KnowledgeBaseEditor key={botId} botId={botId} />;
}

function KnowledgeBaseEditor({ botId }: { botId: string }) {
  const { request } = useBotEditor();
  const path = `/api/bots/${encodeURIComponent(botId)}/knowledge`;
  const [view, setView] = useState<KnowledgeBaseView | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);
  const [searching, setSearching] = useState(false);
  const [question, setQuestion] = useState("");
  const [scopeMode, setScopeMode] = useState<"all" | KnowledgeScope["mode"]>(() => savedScope(botId)?.mode ?? "all");
  const [fileIds, setFileIds] = useState<string[]>(() => savedScope(botId)?.documentIds ?? []);
  const [answer, setAnswer] = useState<KnowledgeAnswer | null>(null);
  const [removeId, setRemoveId] = useState("");
  const [editId, setEditId] = useState("");
  const [openSource, setOpenSource] = useState<KnowledgeSource | null>(null);
  const activeSearch = useRef<AbortController | null>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  const askFiles = view ? [...view.documents, ...(view.dataRoom?.documents ?? [])] : [];
  const scopeReady = scopeMode === "all" || (fileIds.length > 0 && (scopeMode !== "except" || fileIds.length < askFiles.length));

  function showError(cause: unknown) {
    setError(cause instanceof Error ? cause.message : t("knowledgeBase.failed"));
  }

  useEffect(() => {
    const cancel = new AbortController();
    void request<KnowledgeBaseView>(path, { signal: cancel.signal }).then((body) => {
      if (!cancel.signal.aborted) setView(body);
    }).catch((cause: unknown) => {
      if (!cancel.signal.aborted) showError(cause);
    });
    return () => {
      cancel.abort();
      activeSearch.current?.abort();
    };
  }, [request, path, reload]);

  useEffect(() => {
    if (answer) answerRef.current?.scrollIntoView({ block: "nearest" });
  }, [answer]);

  // The message sits at the top of the panel; an Ask or upload far below would otherwise fail with nothing in view.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  // A kept choice names files by id: one removed since is dropped, so the summary and the request agree with the list.
  useEffect(() => {
    if (!view) return;
    const present = new Set([...view.documents, ...(view.dataRoom?.documents ?? [])].map(({ id }) => id));
    setFileIds((ids) => ids.every((id) => present.has(id)) ? ids : ids.filter((id) => present.has(id)));
  }, [view]);

  useEffect(() => {
    saveScope(botId, scopeMode === "all" ? null : { mode: scopeMode, documentIds: fileIds });
  }, [botId, scopeMode, fileIds]);

  const chosenNames = (ids: readonly string[]) => askFiles.filter(({ id }) => ids.includes(id)).map(({ name }) => `\u2068${name}\u2069`).join(", ");

  async function run(work: () => Promise<void>) {
    setPending(true);
    setError("");
    setAnswer(null);
    try {
      await work();
    } catch (cause) {
      showError(cause);
    } finally {
      setPending(false);
    }
  }

  async function remove(sourceId: string) {
    setView(await request<KnowledgeBaseView>(`${path}/${sourceId}`, { method: "DELETE" }));
    setFileIds((ids) => ids.filter((id) => id !== sourceId));
    setRemoveId("");
  }

  async function setEnabled(enabled: boolean) {
    setView(await request<KnowledgeBaseView>(`${path}/enabled`, { method: "PUT", body: JSON.stringify({ enabled }) }));
  }

  /** A renamed or edited file has a new id: a kept choice of files follows it. */
  function edited(next: KnowledgeBaseView, from: string, to: string) {
    setView(next);
    setFileIds((ids) => ids.map((id) => id === from ? to : id));
    setEditId("");
    setAnswer(null);
  }

  async function clearDamaged() {
    setView(await request<KnowledgeBaseView>(`${path}/damaged`, { method: "DELETE" }));
  }

  function refresh() {
    setError("");
    setReload((version) => version + 1);
  }

  async function ask() {
    const cancel = new AbortController();
    activeSearch.current = cancel;
    setSearching(true);
    const scope: KnowledgeScope | undefined = scopeMode === "all" ? undefined : { mode: scopeMode, documentIds: fileIds };
    try {
      const result = await request<KnowledgeAnswer>(`${path}/ask`, {
        method: "POST",
        timeoutMs: 125_000, // the server's ASK_TIMEOUT_MS plus a margin
        signal: cancel.signal,
        body: JSON.stringify({ question: question.trim(), scope }),
      });
      if (!cancel.signal.aborted) setAnswer(result);
    } catch (cause) {
      if (cancel.signal.aborted) return;
      if (cause instanceof ApiError && cause.body?.code === "knowledge_scope_changed") {
        // Refresh the file list, but say why the question was not answered even if the refresh fails too.
        try {
          const current = await request<KnowledgeBaseView>(path, { signal: cancel.signal });
          const currentIds = new Set([...current.documents, ...(current.dataRoom?.documents ?? [])].map(({ id }) => id));
          setFileIds((ids) => ids.filter((id) => currentIds.has(id)));
          setView(current);
        } catch {
          // The original message stays; the next visit reloads the list.
        }
      }
      throw cause;
    } finally {
      activeSearch.current = null;
      setSearching(false);
    }
  }

  return (
    <div>
      {error && <div ref={errorRef} role="alert" className="whitespace-pre-line"><NoteRow tone="warn">{error}</NoteRow></div>}
      {view === null ? (
        error ? <button className={`${buttonCls} ms-3.5 mt-2`} type="button" onClick={refresh}>{t("knowledgeBase.retry")}</button>
          : <div role="status"><NoteRow>{t("knowledgeBase.loading")}</NoteRow></div>
      ) : (
        <>
          {(view.canSwitch || !view.enabled) && (
            <Card>
              {view.canSwitch && (
                <div className={rowCls} data-knowledge-switch="">
                  <RowText title={t("knowledgeBase.switchLabel")} hint={t("knowledgeBase.switchHint")} />
                  <Switch checked={view.enabled} disabled={pending} aria-label={t("knowledgeBase.switchLabel")}
                    onClick={() => void run(() => setEnabled(!view.enabled))} />
                </div>
              )}
              {!view.enabled && <div role="status"><NoteRow tone="warn">{t("knowledgeBase.off")}</NoteRow></div>}
            </Card>
          )}
          <Card label={t("knowledgeBase.sources")}>
            {view.damaged && (
              <div role="alert" className="space-y-2">
                <NoteRow tone="warn">{t("knowledgeBase.damaged", { count: view.damaged.copies, date: new Date(view.damaged.latestAt).toLocaleString(intlLocale()) })}</NoteRow>
                {view.canEdit && <button className={`${buttonCls} ms-3.5`} type="button" disabled={pending} onClick={() => void run(clearDamaged)}>{t("knowledgeBase.deleteDamaged")}</button>}
              </div>
            )}
            {!view.canAsk && !view.canEdit && <NoteRow>{t("knowledgeBase.noAccess")}</NoteRow>}
            {(view.canAsk || view.canEdit) && view.documents.length === 0 && <NoteRow>{t("knowledgeBase.empty")}</NoteRow>}
            {view.readiness && askFiles.length > 0 && <KnowledgeReadinessNote readiness={view.readiness} />}
            {view.documents.map((file) => editId === file.id ? (
              <KnowledgeFileEditor key={file.id} path={path} file={file} request={request} disabled={pending}
                onSaved={(next, editedId) => edited(next, file.id, editedId)} onCancel={() => setEditId("")} />
            ) : (
              <div key={file.id} data-knowledge-file={file.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                <div className="min-w-0">
                  <bdi className="block break-words text-[13px] text-ink">{file.name}</bdi>
                  <p className="break-words text-[12px] text-ink-secondary"><KindBadge file={file} />{documentDetail(file)}</p>
                </div>
                {view.canEdit && (removeId === file.id ? (
                  <div className="flex shrink-0 gap-1">
                    <button className={buttonCls} type="button" disabled={pending} onClick={() => void run(() => remove(file.id))}>{t("knowledgeBase.confirmRemove")}</button>
                    <button className={buttonCls} type="button" disabled={pending} onClick={() => setRemoveId("")}>{t("knowledgeBase.cancel")}</button>
                  </div>
                ) : (
                  <div className="flex shrink-0 gap-1">
                    <button className={buttonCls} type="button" disabled={pending} aria-label={t("knowledgeBase.editFile", { name: file.name })} onClick={() => { setRemoveId(""); setEditId(file.id); }}>{t("knowledgeBase.edit")}</button>
                    <button className={buttonCls} type="button" disabled={pending} aria-label={t("knowledgeBase.removeFile", { name: file.name })} onClick={() => setRemoveId(file.id)}>{t("knowledgeBase.remove")}</button>
                  </div>
                ))}
              </div>
            ))}
            {view.canEdit && view.enabled && <KnowledgeBatchUpload path={path} view={view} request={request} onView={setView} onBusy={setPending} disabled={pending} />}
          </Card>
          {view.dataRoom && (
            <Card label={t("knowledgeSources.drive.cardTitle")}>
              {view.dataRoom.documents.length === 0 && <NoteRow>{t("knowledgeSources.drive.empty")}</NoteRow>}
              {view.dataRoom.documents.map((file) => (
                <div key={file.id} data-data-room-file={file.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <bdi className="block break-words text-[13px] text-ink">{file.name}</bdi>
                    <p className="break-words text-[12px] text-ink-secondary">
                      <span className="me-1.5 rounded bg-control px-1.5 py-0.5 text-[11px]">{t("knowledgeSources.drive.badge")}</span>
                      {documentDetail(file)}
                    </p>
                  </div>
                  {file.link && <a className={`${buttonCls} shrink-0`} href={file.link} target="_blank" rel="noopener noreferrer">{t("knowledgeSources.drive.open")}</a>}
                </div>
              ))}
              <NoteRow>{view.dataRoom.syncedAt ? t("knowledgeSources.drive.synced", { when: localizedRelativeTime(view.dataRoom.syncedAt, intlLocale()) }) : t("knowledgeSources.drive.notSynced")}</NoteRow>
            </Card>
          )}
          {view.canAsk && view.enabled && (view.documents.length > 0 || (view.dataRoom?.documents.length ?? 0) > 0) && (
            <Card label={t("knowledgeBase.askTitle")}>
              {view.model && (
                <div role={view.model.allowed ? undefined : "alert"}>
                  <NoteRow tone={view.model.allowed ? undefined : "warn"}>
                    {t(!view.model.allowed ? "knowledgeBase.modelBlocked" : view.model.destination === "local" ? "knowledgeBase.modelLocal" : "knowledgeBase.modelHosted", { engine: `\u2068${view.model.engine}\u2069` })}
                  </NoteRow>
                  {!view.model.enforced && <NoteRow>{t("knowledgeBase.protectionNotEnforced")}</NoteRow>}
                </div>
              )}
              <form className="flex flex-col gap-3 px-3.5 py-3" onSubmit={(event) => {
                event.preventDefault();
                if (!pending && question.trim() && scopeReady) void run(ask);
              }}>
                <label className="flex flex-col gap-1 text-[13px] text-ink">
                  {t("knowledgeBase.question")}
                  <textarea dir="auto" value={question} onChange={(event) => {
                    setQuestion(event.target.value);
                    setAnswer(null);
                  }} maxLength={2000}
                    rows={3} required disabled={pending} className="w-full rounded-lg border border-hairline bg-inset px-2.5 py-2" />
                </label>
                <label className="flex flex-col gap-1 text-[13px] text-ink">
                  {t("knowledgeBase.searchFiles")}
                  <Select value={scopeMode} onChange={(event) => {
                    const mode = event.target.value;
                    if (mode === "all" || mode === "only" || mode === "except") {
                      setScopeMode(mode);
                      setFileIds([]);
                      setAnswer(null);
                    }
                  }} disabled={pending}>
                    <option value="all">{t("knowledgeBase.allFiles")}</option>
                    <option value="only">{t("knowledgeBase.onlyFiles")}</option>
                    <option value="except">{t("knowledgeBase.exceptFiles")}</option>
                  </Select>
                </label>
                {scopeMode !== "all" && (
                  <fieldset className="space-y-1 text-[13px] text-ink">
                    <legend>{t(scopeMode === "only" ? "knowledgeBase.include" : "knowledgeBase.exclude")}</legend>
                    {askFiles.map(({ id, name }) => (
                      <label key={id} className="flex items-center gap-2 break-words">
                        <input type="checkbox" checked={fileIds.includes(id)} disabled={pending} onChange={(event) => {
                          const checked = event.target.checked;
                          setFileIds((ids) => checked ? [...ids, id] : ids.filter((selected) => selected !== id));
                          setAnswer(null);
                        }} />
                        <span className="min-w-0 break-words">{name}</span>
                      </label>
                    ))}
                    {!scopeReady && <p className="text-[12px] text-ink-secondary">{t("knowledgeBase.scopeHint")}</p>}
                  </fieldset>
                )}
                {scopeMode !== "all" && scopeReady && (
                  <p data-knowledge-scope-summary className="break-words text-[12px] text-ink-secondary">
                    {t(scopeMode === "only" ? "knowledgeBase.scopeOnlySummary" : "knowledgeBase.scopeExceptSummary", { names: chosenNames(fileIds) })}
                  </p>
                )}
                {searching ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span role="status" className="text-[13px] text-ink-secondary">{t("knowledgeBase.working")}</span>
                    <button type="button" className={buttonCls} onClick={() => activeSearch.current?.abort()}>{t("knowledgeBase.stop")}</button>
                  </div>
                ) : (
                  <button type="submit" disabled={pending || !question.trim() || !scopeReady || view.model?.allowed === false} className={`${buttonCls} self-end`}>{t("knowledgeBase.ask")}</button>
                )}
              </form>
            </Card>
          )}
        </>
      )}
      {answer && (
        <div ref={answerRef} role="status">
          <Card label={t("knowledgeBase.answer")}>
            <KnowledgeAnswerParts answer={answer} onOpen={setOpenSource} />
          </Card>
        </div>
      )}
      {openSource && <KnowledgeSourceDialog path={path} source={openSource} onClose={() => setOpenSource(null)} />}
    </div>
  );
}
