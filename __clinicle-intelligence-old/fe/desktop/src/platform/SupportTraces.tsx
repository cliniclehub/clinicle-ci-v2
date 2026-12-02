// Support's Traces tab (SPEC-P34.md P3 §3.9, S34-7): a plain list of the last week's roots, and for one root its turns with
// their tools and steps as times, names and error classes. The server leaves out every title, detail and reason in support's
// view; this page shows none of those fields either. It is not TraceWaterfall, which needs the store.
import { useEffect, useState } from "react";

import type { TraceDetail, TraceErrorClass, TraceList, TraceNode, TraceRootSummary, TraceTool } from "../../../../be/ai/shared/usage-trace";
import { formatNumber, intlLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { call, TABLE_BOX, TD, TH } from "./platform-parts";

const DAY_MS = 86_400_000;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const when = (at: number) => new Date(at).toLocaleString(intlLocale());
const seconds = (ms: number) => `${formatNumber(Math.round(ms / 100) / 10)} s`;
const classText = (value: TraceErrorClass) => t(`platform.traces.class.${value}` as LocaleKey);
/** The tools of a node, groups opened, in order. */
const toolsOf = (nodes: TraceNode[]): TraceTool[] => nodes.flatMap((node) => (node.kind === "tool" ? [node] : node.kind === "group" ? toolsOf(node.children) : []));

function Detail({ id, onBack }: { id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<TraceDetail | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => { void call<TraceDetail>(`/api/usage/traces/${encodeURIComponent(id)}`).then(setDetail, (cause: Error) => setFailed(cause.message)); }, [id]);
  return (
    <section className="flex flex-col gap-3">
      <div><button type="button" onClick={onBack} className="ui-button">{t("platform.traces.back")}</button></div>
      {failed && <p role="alert" className="text-[13px] text-danger">{failed}</p>}
      {detail?.turns.map((turn) => (
        <div key={turn.id} className="rounded-xl border border-hairline/40 bg-card p-4">
          <p className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
            <bdi dir="auto" className="font-medium text-ink">{turn.botName}</bdi>
            <bdi dir="ltr" className="text-ink-secondary">{turn.driverKind} · {turn.model}</bdi>
            <span className="tabular-nums text-ink-secondary">{when(turn.startedAt)}{turn.endedAt ? ` · ${seconds(turn.endedAt - turn.startedAt)}` : ""}</span>
            {turn.reasonClass && <span className="text-danger">{classText(turn.reasonClass)}</span>}
          </p>
          <ul className="mt-2 text-[13px]">
            {toolsOf(turn.children).map((tool) => (
              <li key={tool.id} className="flex items-baseline justify-between gap-3 border-t border-hairline/20 py-2 first:border-t-0">
                <bdi dir="ltr" className="min-w-0 break-all">{tool.name}</bdi>
                <span className={tool.errorClass ? "text-danger" : "tabular-nums text-ink-secondary"}>
                  {tool.errorClass ? classText(tool.errorClass) : tool.endedAt ? seconds(tool.endedAt - tool.startedAt) : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function SupportTraces() {
  const [roots, setRoots] = useState<TraceRootSummary[] | null>(null);
  const [opened, setOpened] = useState("");
  const [failed, setFailed] = useState("");
  useEffect(() => {
    const now = Date.now();
    void call<TraceList>(`/api/usage/traces?from=${day(now - 6 * DAY_MS)}&to=${day(now)}`).then((answer) => setRoots(answer.roots), (cause: Error) => setFailed(cause.message));
  }, []);
  if (failed) return <p role="alert" className="text-[13px] text-danger">{failed}</p>;
  if (opened) return <Detail id={opened} onBack={() => setOpened("")} />;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] text-ink-secondary">{t("platform.traces.noText")}</p>
      {roots && (roots.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("platform.traces.empty")}</p> : (
        <div className={TABLE_BOX}>
          <table className="w-full text-[13px]">
            <thead><tr>{(["when", "bots", "duration", "calls"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.traces.col.${key}`)}</th>)}<th className={TH} /></tr></thead>
            <tbody>
              {roots.map((root) => (
                <tr key={root.id} className="border-t border-hairline/25">
                  <td className={`${TD} whitespace-nowrap tabular-nums text-ink-secondary`}>{when(root.startedAt)}</td>
                  <td className={TD}><bdi dir="auto">{root.bots.map(({ name }) => name).join(", ")}</bdi></td>
                  <td className={`${TD} tabular-nums`}>{seconds(root.durationMs)}</td>
                  <td className={`${TD} tabular-nums`}>{formatNumber(root.steps)} · {formatNumber(root.tools)}</td>
                  <td className={`${TD} text-end`}><button type="button" onClick={() => setOpened(root.id)} className="ui-button">{t("platform.traces.open")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}
