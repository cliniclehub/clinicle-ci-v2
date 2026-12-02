import { useEffect, useState } from "react";

import type { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { KnowledgeBaseView, KnowledgeDocument } from "../../../../../be/ai/shared/knowledge-base";
import { buttonCls, NoteRow } from "../bot-panel/rows";

const fieldCls = "w-full rounded-lg border border-hairline bg-inset px-2.5 py-2";

/** Renames one source file and edits its text in place. A file added before texts were kept shows no text: pasting its
 * whole new text changes it, and leaving the box empty renames it only. */
export function KnowledgeFileEditor({ path, file, request, disabled, onSaved, onCancel }: {
  path: string;
  file: KnowledgeDocument;
  request: typeof api;
  disabled?: boolean;
  onSaved(view: KnowledgeBaseView, editedId: string): void;
  onCancel(): void;
}) {
  const [name, setName] = useState(file.name);
  const [original, setOriginal] = useState<string | null>(file.editable ? null : "");
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!file.editable) return;
    const cancel = new AbortController();
    void request<{ text: string | null }>(`${path}/${file.id}`, { signal: cancel.signal }).then((body) => {
      if (cancel.signal.aborted) return;
      setOriginal(body.text ?? "");
      setText(body.text ?? "");
    }).catch((cause: unknown) => {
      if (!cancel.signal.aborted) setError(cause instanceof Error ? cause.message : t("knowledgeBase.failed"));
    });
    return () => cancel.abort();
  }, [request, path, file.id, file.editable]);

  const loading = original === null && !error;
  const changes = {
    ...(name.trim() && name.trim() !== file.name ? { name: name.trim() } : {}),
    ...(original !== null && text !== original && text.trim() ? { text } : {}),
  };
  const changed = Object.keys(changes).length > 0;

  async function save() {
    if (!changed || saving) return;
    setSaving(true);
    setError("");
    try {
      const body = await request<KnowledgeBaseView & { editedId: string }>(`${path}/${file.id}`, { method: "PATCH", body: JSON.stringify(changes) });
      const { editedId, ...view } = body;
      onSaved(view, editedId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("knowledgeBase.failed"));
      setSaving(false);
    }
  }

  return (
    <form data-knowledge-editor={file.id} className="flex flex-col gap-3 px-3.5 py-3" onSubmit={(event) => {
      event.preventDefault();
      void save();
    }}>
      <label className="flex flex-col gap-1 text-[13px] text-ink">
        {t("knowledgeBase.fileName")}
        <input dir="auto" value={name} maxLength={180} disabled={disabled || saving} onChange={(event) => setName(event.target.value)} className={fieldCls} />
        <span className="text-[12px] text-ink-secondary">{t("knowledgeBase.typeHint")}</span>
      </label>
      {loading ? <div role="status"><NoteRow>{t("knowledgeBase.loadingText")}</NoteRow></div> : (
        <label className="flex flex-col gap-1 text-[13px] text-ink">
          {t("knowledgeBase.fileText")}
          <textarea dir="auto" value={text} rows={10} disabled={disabled || saving || original === null} onChange={(event) => setText(event.target.value)}
            className={`${fieldCls} font-mono text-[12px]`} />
          <span className="text-[12px] text-ink-secondary">{file.editable ? t("knowledgeBase.fileTextHint") : t("knowledgeBase.fileTextOld")}</span>
        </label>
      )}
      {error && <div role="alert"><NoteRow tone="warn">{error}</NoteRow></div>}
      <div className="flex justify-end gap-1">
        <button className={buttonCls} type="button" disabled={saving} onClick={onCancel}>{t("knowledgeBase.cancel")}</button>
        <button className={buttonCls} type="submit" disabled={disabled || saving || loading || !changed}>{saving ? t("knowledgeBase.saving") : t("knowledgeBase.save")}</button>
      </div>
    </form>
  );
}
