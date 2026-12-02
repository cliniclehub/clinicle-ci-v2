import { useEffect, useState } from "react";

import type { KnowledgeBaseSummary, KnowledgeBaseView } from "../../../../be/ai/shared/knowledge-base";
import { t } from "@/lib/i18n";
import { api, useStore } from "@/state/store";
import { SettingsGroup, Switch } from "./SettingsPrimitives";

const ROW = "flex min-w-0 items-center gap-3 px-4 py-2.5";
const LIST = "flex flex-col divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card";

const filesLine = (summary: KnowledgeBaseSummary) => summary.documents === 0 ? t("knowledgeBases.noFiles")
  : summary.documents === 1 ? t("knowledgeBases.fileOne") : t("knowledgeBases.fileMany", { count: summary.documents });

/** Settings → Knowledge Bases: every agent's Knowledge Base this person looks after, by department. Each one can be
 * switched off (questions and new files stop; the files are kept) or opened to add, edit, replace or remove files. */
export function KnowledgeBasesOverview() {
  const { dispatch } = useStore();
  const [rows, setRows] = useState<KnowledgeBaseSummary[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  useEffect(() => {
    const cancel = new AbortController();
    void api<{ knowledgeBases: KnowledgeBaseSummary[] }>("/api/knowledge-bases", { signal: cancel.signal })
      .then((body) => { if (!cancel.signal.aborted) setRows(body.knowledgeBases); })
      .catch((cause: unknown) => { if (!cancel.signal.aborted) setError(cause instanceof Error ? cause.message : t("knowledgeBase.failed")); });
    return () => cancel.abort();
  }, []);

  const toggle = async (summary: KnowledgeBaseSummary) => {
    setBusy(summary.botId);
    setError("");
    try {
      const view = await api<KnowledgeBaseView>(`/api/bots/${encodeURIComponent(summary.botId)}/knowledge/enabled`, {
        method: "PUT", body: JSON.stringify({ enabled: !summary.enabled }),
      });
      setRows((current) => current?.map((row) => row.botId === summary.botId ? { ...row, enabled: view.enabled, documents: view.documents.length } : row) ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("knowledgeBase.failed"));
    } finally {
      setBusy("");
    }
  };

  const departments = [...new Set((rows ?? []).map((row) => row.section))].sort((a, b) => a === "" ? -1 : b === "" ? 1 : a.localeCompare(b));
  return (
    <div className="flex min-w-0 flex-col gap-4" data-knowledge-overview="">
      <p className="ps-4 text-[13px] leading-relaxed text-ink-secondary">{t("knowledgeBases.intro")}</p>
      {error && <p role="alert" className="ps-4 text-[13px] text-danger">{error}</p>}
      {rows === null ? (!error && <p role="status" className="ps-4 text-[13px] text-ink-secondary">{t("knowledgeBases.loading")}</p>)
        : rows.length === 0 ? <p className="ps-4 text-[13px] text-ink-secondary">{t("knowledgeBases.empty")}</p>
          : departments.map((department) => (
            <SettingsGroup key={department || "general"} label={department || t("teamSettings.general")} block={`knowledge-${department || "general"}`}>
              <div className={LIST}>
                {rows.filter((row) => row.section === department).sort((a, b) => a.name.localeCompare(b.name)).map((row) => (
                  <div key={row.botId} className={ROW} data-knowledge-base={row.botId}>
                    <div className="min-w-0 flex-1">
                      <bdi className="block truncate text-[14px] text-ink">{row.name}</bdi>
                      <p className="text-[12px] text-ink-secondary">{row.enabled ? filesLine(row) : t("knowledgeBases.offLine", { files: filesLine(row) })}</p>
                    </div>
                    <button type="button" className="shrink-0 rounded-lg px-3 py-1.5 text-[13px] text-accent hover:bg-raised"
                      aria-label={t("knowledgeBases.openAria", { name: row.name })}
                      onClick={() => dispatch({ type: "toggleSettings", botId: row.botId, open: true, section: "knowledge" })}>{t("knowledgeBases.open")}</button>
                    {row.canSwitch && <Switch checked={row.enabled} disabled={busy === row.botId} aria-label={t("knowledgeBases.switchAria", { name: row.name })}
                      onClick={() => void toggle(row)} />}
                  </div>
                ))}
              </div>
            </SettingsGroup>
          ))}
    </div>
  );
}
