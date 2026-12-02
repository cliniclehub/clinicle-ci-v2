import { useEffect, useState } from "react";

import type { AnalyticsAnswer } from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import { platformApi } from "./api";
import { Badge, buttonCls } from "./ui";

const cellCls = "px-2 py-1.5 align-top";

export function AnalyticsAnswerView({ answer: given, onPick, admin = false }: { answer: AnalyticsAnswer; onPick: (option: string) => void; admin?: boolean }) {
  // A question that waits for the data team can be looked at again in place: once its definition is approved, the same
  // run continues and this becomes the answer.
  const [answer, setAnswer] = useState(given);
  const [checking, setChecking] = useState(false);
  useEffect(() => { setAnswer(given); }, [given]);
  const waiting = Boolean(answer.runId && answer.clarificationId && (answer.outcome === "needs_clarification" || answer.outcome === "pending_approval"));
  const checkAgain = () => {
    setChecking(true);
    platformApi.resumeAsk(answer.runId!).then(setAnswer, () => undefined).finally(() => setChecking(false));
  };
  const provenance = answer.provenance;
  return (
    <div className="flex flex-col gap-1" data-testid="catalog-answer">
      <p className="text-ink">{answer.status !== "answered" && <><Badge tone={answer.status === "clarify" ? "warn" : "bad"}>{answer.status}</Badge>{" "}</>}{answer.text}</p>
      {waiting && <div><button type="button" className={buttonCls} disabled={checking} data-testid="answer-check-again" onClick={checkAgain}>{t("botBuilder.meaning.answer.checkAgain")}</button></div>}
      {answer.clarify && <div className="flex flex-wrap gap-1">
        {answer.clarify.options.map((option) => <button key={option} type="button" className={buttonCls} onClick={() => onPick(option)}>{option}</button>)}
      </div>}
      {answer.columns && answer.rows && answer.rows.length > 1 && <div className="overflow-x-auto">
        <table className="text-start text-[12px]">
          <thead className="text-ink-secondary"><tr>{answer.columns.map((column) => <th key={column} className={cellCls}>{column}</th>)}</tr></thead>
          <tbody>{answer.rows.slice(0, 50).map((row, index) => (
            <tr key={index} className="border-t border-hairline">{row.map((cell, cellIndex) => <td key={cellIndex} className={cellCls}>{cell === null ? "—" : String(cell)}</td>)}</tr>
          ))}</tbody>
        </table>
      </div>}
      {!admin && answer.sourceName && <p className="text-[12px] text-ink-secondary">
        {answer.sourceName} · {answer.sourceRange ? `${answer.sourceRange.from} → ${answer.sourceRange.to} (${answer.sourceRange.timezone})` : t("botBuilder.catalog.how.allTime")}
      </p>}
      {admin && provenance && <details className="text-[11px] text-ink-secondary">
        <summary>{t("botBuilder.catalog.how.title")}</summary>
        <dl className="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5">
          <dt>{t("botBuilder.catalog.how.catalog")}</dt><dd>{`${provenance.mappingSetId} · v${provenance.semanticVersion}`}</dd>
          <dt>{t("botBuilder.catalog.how.bot")}</dt><dd>{provenance.botVersion === null ? "—" : `v${provenance.botVersion}`}</dd>
          <dt>{t("botBuilder.catalog.how.planner")}</dt><dd>{provenance.planner}</dd>
          <dt>{t("botBuilder.catalog.how.window")}</dt><dd>{provenance.timeRange ? `${provenance.timeRange.from} → ${provenance.timeRange.to} (${provenance.timeRange.timezone})` : t("botBuilder.catalog.how.allTime")}</dd>
          <dt>{t("botBuilder.catalog.how.rows")}</dt><dd>{t("botBuilder.catalog.how.rowsLine", { rows: provenance.rows, ms: provenance.durationMs })}</dd>
          <dt>{t("botBuilder.catalog.how.query")}</dt><dd className="font-mono">{provenance.queryId}</dd>
        </dl>
        {answer.sql && <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded-md bg-card p-2 font-mono text-[11px] text-ink">{answer.sql}</pre>}
      </details>}
    </div>
  );
}
