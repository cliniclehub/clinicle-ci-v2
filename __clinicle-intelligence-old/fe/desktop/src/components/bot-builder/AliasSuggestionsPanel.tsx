import { useCallback, useEffect, useState } from "react";

import type { AliasSuggestion, CatalogEntryKind, CatalogIndexStatus } from "../../../../../be/ai/shared/catalog-search";
import { formatLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { platformApi, problemOf, type PlatformOverview } from "./api";
import { Badge, buttonCls, Panel, primaryCls, Problem, useRunner } from "./ui";

const KIND_LABEL: Record<CatalogEntryKind, LocaleKey> = {
  value: "botBuilder.catalog.words.kind.value", metric: "botBuilder.catalog.words.kind.metric", column: "botBuilder.catalog.words.kind.column",
};
const cellCls = "px-2 py-1 align-top";
const headCls = `${cellCls} text-start font-medium`;
const keyOf = ({ mappingSetId, kind, ref, phrase }: AliasSuggestion) => `${mappingSetId}|${kind}|${ref}|${phrase}`;

/** Words people asked with that the catalog has no synonym for, each beside the entry the search index matched it to.
 * An administrator approves a word into a draft of its mapping set, or dismisses it; nothing here applies by itself. */
export function AliasSuggestionsPanel({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [suggestions, setSuggestions] = useState<AliasSuggestion[]>([]);
  const [index, setIndex] = useState<CatalogIndexStatus | null>(null);
  const [catalogs, setCatalogs] = useState<Record<string, CatalogIndexStatus>>({});
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [run, busy, problem] = useRunner(onChanged);
  const setIds = overview.mappingSets.map(({ id }) => id).join("|");

  const load = useCallback(async () => {
    try {
      const listed = await platformApi.aliasSuggestions();
      setSuggestions(listed.suggestions);
      setIndex(listed.index);
      setLoadProblem(null);
      if (listed.index.model) {
        const statuses = await Promise.all(setIds.split("|").filter(Boolean).map(async (id) => [id, await platformApi.catalogIndex(id)] as const));
        setCatalogs(Object.fromEntries(statuses));
      }
    } catch (error) {
      setLoadProblem(problemOf(error).message);
    }
  }, [setIds]);
  useEffect(() => { void load(); }, [load]);

  const nameOf = (id: string) => overview.mappingSets.find((set) => set.id === id)?.name ?? id;
  const decide = (suggestion: AliasSuggestion, approve: boolean) => run(async () => {
    setNote(null);
    const decided = await platformApi.decideAliasSuggestion(suggestion, approve);
    if (decided.draftVersion) setNote(t("botBuilder.catalog.words.added", { word: suggestion.phrase, version: decided.draftVersion, catalog: nameOf(suggestion.mappingSetId) }));
    await load();
  });
  // Only an approved version has entries to index; a set that is still a first draft is left out.
  const indexed = Object.entries(catalogs).filter(([, status]) => status.entries !== null);

  return (
    <Panel title={t("botBuilder.catalog.words.title")} subtitle={t("botBuilder.catalog.words.hint")} testId="catalog-words"
      actions={<button type="button" className={buttonCls} onClick={() => void load()}>{t("botBuilder.common.refresh")}</button>}>
      <Problem text={loadProblem} />
      {index && (
        <p className="text-[12px] text-ink-secondary" data-testid="catalog-words-index">
          {index.model
            ? (index.available ? t("botBuilder.catalog.words.model", { model: index.model }) : t("botBuilder.catalog.words.unavailable", { detail: index.problem ?? "" }))
            : t("botBuilder.catalog.words.noModel")}
        </p>
      )}
      {indexed.length > 0 && (
        <ul className="flex flex-col gap-1">
          {indexed.map(([id, status]) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[12px]">
              <span className="min-w-0">
                <span className="font-medium text-ink">{nameOf(id)}</span>{" "}
                <span className="text-ink-secondary">{t("botBuilder.catalog.words.indexed", { indexed: status.indexed ?? 0, entries: status.entries ?? 0 })}</span>
              </span>
              {(status.indexed ?? 0) < (status.entries ?? 0) && (
                <button type="button" className={buttonCls} disabled={busy} data-testid={`build-index-${id}`}
                  onClick={() => run(async () => { await platformApi.buildCatalogIndex(id); await load(); })}>{t("botBuilder.catalog.words.build")}</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Problem text={problem} />
      {note && <p className="text-[12px] text-ink-secondary" role="status" data-testid="catalog-words-note">{note}</p>}
      {suggestions.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.words.none")}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-start text-[12px]">
            <thead className="text-ink-secondary">
              <tr>
                <th className={headCls}>{t("botBuilder.catalog.words.word")}</th>
                <th className={headCls}>{t("botBuilder.catalog.words.matched")}</th>
                <th className={headCls}>{t("botBuilder.catalog.words.seen")}</th>
                <th className={headCls}><span className="sr-only">{t("botBuilder.catalog.words.decide")}</span></th>
              </tr>
            </thead>
            <tbody>
              {suggestions.map((suggestion) => (
                <tr key={keyOf(suggestion)} className="border-t border-hairline" data-testid={`word-${suggestion.phrase}`}>
                  <td className={cellCls}>
                    <span className="block font-medium text-ink">{suggestion.phrase}</span>
                    <Badge tone={suggestion.how === "read" ? "good" : "warn"}>{t(suggestion.how === "read" ? "botBuilder.catalog.words.how.read" : "botBuilder.catalog.words.how.offered")}</Badge>
                  </td>
                  <td className={cellCls}>
                    <span className="text-ink">{suggestion.label}</span>{" "}
                    <Badge tone="neutral">{t(KIND_LABEL[suggestion.kind])}</Badge>
                    <span className="block text-[11px] text-ink-secondary">{nameOf(suggestion.mappingSetId)}</span>
                  </td>
                  <td className={cellCls}>
                    {suggestion.timesSeen}
                    <span className="block text-[11px] text-ink-secondary">{new Date(suggestion.lastAt).toLocaleDateString(formatLocale())}</span>
                  </td>
                  <td className={cellCls}>
                    <div className="flex justify-end gap-1 whitespace-nowrap">
                      <button type="button" className={primaryCls} disabled={busy} data-testid={`approve-word-${suggestion.phrase}`}
                        aria-label={t("botBuilder.catalog.words.approveLabel", { word: suggestion.phrase, entry: suggestion.label })}
                        onClick={() => void decide(suggestion, true)}>{t("botBuilder.sql.approve")}</button>
                      <button type="button" className={buttonCls} disabled={busy} data-testid={`dismiss-word-${suggestion.phrase}`}
                        aria-label={t("botBuilder.catalog.words.dismissLabel", { word: suggestion.phrase })}
                        onClick={() => void decide(suggestion, false)}>{t("botBuilder.catalog.words.dismiss")}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
