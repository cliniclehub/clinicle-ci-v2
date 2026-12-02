import { useCallback, useEffect, useState } from "react";

import type { ActionView, AuditRow, WorkflowRunView } from "../../../../../be/ai/shared/agent-platform";
import { formatLocale, t } from "@/lib/i18n";
import { platformApi, problemOf } from "./api";
import { Badge, buttonCls, dangerCls, Panel, primaryCls, Problem } from "./ui";

const tone = (status: string) => status === "completed" || status === "done" ? "good" as const
  : status === "failed" || status === "rejected" || status === "cancelled" ? "bad" as const
  : status === "waiting_approval" || status === "awaiting_approval" ? "warn" as const : "neutral" as const;

export function RunsTab() {
  const [runs, setRuns] = useState<WorkflowRunView[]>([]);
  const [actions, setActions] = useState<ActionView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<Array<{ seq: number; step_id: string | null; state: string; detail: string; at: number }>>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [nextRuns, nextActions] = await Promise.all([platformApi.runs(), platformApi.actions()]);
    setRuns(nextRuns.runs);
    setActions(nextActions.actions);
  }, []);
  useEffect(() => { load().catch((error) => setProblem(problemOf(error).message)); }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(null);
    try { await work(); await load(); } catch (error) { setProblem(problemOf(error).message); } finally { setBusy(false); }
  };

  const waiting = actions.filter(({ status }) => status === "awaiting_approval");
  // Approved, then not sent because it held a saved secret: kept here with the reason.
  const refused = actions.filter(({ heldField }) => heldField);
  // The named part's own text is not shown; where only the whole request held the value, none of its texts is.
  const shown = (action: ActionView, part: ActionView["heldField"], text: string) => (action.heldField === part || action.heldField === "request" ? "" : text);
  return (
    <div className="flex flex-col gap-3">
      <Panel title={t("botBuilder.runs.approvals")} subtitle={t("botBuilder.runs.approvalsHint")} testId="approvals"
        actions={<button type="button" className={buttonCls} onClick={() => act(async () => {})}>{t("botBuilder.common.refresh")}</button>}>
        <Problem text={problem} />
        {waiting.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.runs.noApprovals")}</p> : (
          <ul className="flex flex-col gap-1">
            {waiting.map((action) => (
              <li key={action.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[13px]">
                <span className="min-w-0"><span className="font-medium text-ink">{action.summary}</span><span className="block text-[12px] text-ink-secondary">{action.toolName} · {action.requestedBy}</span></span>
                <span className="flex gap-2">
                  <button type="button" className={primaryCls} disabled={busy} onClick={() => act(() => platformApi.decide(action.id, true))}>{t("botBuilder.runs.approve")}</button>
                  <button type="button" className={dangerCls} disabled={busy} onClick={() => act(() => platformApi.decide(action.id, false))}>{t("botBuilder.runs.reject")}</button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {refused.length > 0 && (
          <ul className="mt-1 flex flex-col gap-1">
            {refused.map((action) => (
              <li key={action.id} className="rounded-md bg-app px-2 py-1.5 text-[13px]">
                <span className="font-medium text-ink">{shown(action, "title", action.summary)}</span>
                <span className="block text-[12px] text-ink-secondary">{[shown(action, "tool", action.toolName), shown(action, "requester", action.requestedBy)].filter(Boolean).join(" · ")}</span>
                <span className="block text-[12px] text-danger">{t(`botBuilder.runs.held.${action.heldField!}`)}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel title={t("botBuilder.runs.title")} subtitle={t("botBuilder.runs.hint")}>
        {runs.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.runs.none")}</p> : (
          <ul className="flex flex-col gap-1">
            {runs.map((run) => (
              <li key={run.id} className="rounded-md bg-app px-2 py-1.5 text-[13px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0"><span className="font-medium text-ink">{run.goal}</span>
                    <span className="block text-[12px] text-ink-secondary">{run.requestedBy} · {new Date(run.createdAt).toLocaleString(formatLocale())} · {Object.entries(run.pinned).map(([bot, version]) => `${bot}@v${version}`).join(", ")}</span></span>
                  <span className="flex items-center gap-2">
                    <Badge tone={tone(run.status)}>{run.status}</Badge>
                    <button type="button" className={buttonCls} onClick={() => act(async () => {
                      if (open === run.id) { setOpen(null); return; }
                      setCheckpoints((await platformApi.run(run.id)).checkpoints);
                      setOpen(run.id);
                    })}>{open === run.id ? t("botBuilder.common.hide") : t("botBuilder.runs.details")}</button>
                    {(run.status === "running" || run.status === "waiting_approval") && <button type="button" className={dangerCls} disabled={busy} onClick={() => act(() => platformApi.cancelRun(run.id))}>{t("botBuilder.runs.cancel")}</button>}
                  </span>
                </div>
                {open === run.id && <div className="mt-2 flex flex-col gap-2">
                  <ul className="flex flex-col gap-0.5 text-[12px]">
                    {run.steps.map((step) => (
                      <li key={step.id} className="flex flex-wrap items-center gap-2">
                        <Badge tone={tone(step.status)}>{step.status}</Badge>
                        <span className="text-ink">{step.id}</span>
                        <span className="text-ink-secondary">{step.kind} · {step.agentId}{step.dependsOn.length ? ` · ${t("botBuilder.runs.after", { steps: step.dependsOn.join(", ") })}` : ""} · {t("botBuilder.runs.attempts", { count: step.attempts })}</span>
                        {step.error && <span className="text-danger">{step.error}</span>}
                      </li>
                    ))}
                  </ul>
                  <details className="text-[11px] text-ink-secondary">
                    <summary className="cursor-pointer">{t("botBuilder.runs.checkpoints", { count: checkpoints.length })}</summary>
                    <ol className="mt-1 flex flex-col gap-0.5 font-mono">
                      {checkpoints.map((point) => <li key={point.seq}>{new Date(point.at).toLocaleTimeString(formatLocale())} {point.state}{point.step_id ? ` [${point.step_id}]` : ""} {point.detail}</li>)}
                    </ol>
                  </details>
                </div>}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

export function AuditTab() {
  const [events, setEvents] = useState<AuditRow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => platformApi.audit().then(({ events: rows }) => setEvents(rows), (error) => setProblem(problemOf(error).message)), []);
  useEffect(() => { void load(); }, [load]);
  return (
    <Panel title={t("botBuilder.audit.title")} subtitle={t("botBuilder.audit.hint")} actions={<button type="button" className={buttonCls} onClick={() => void load()}>{t("botBuilder.common.refresh")}</button>}>
      <Problem text={problem} />
      <div className="overflow-x-auto">
        <table className="w-full text-start text-[12px]" data-testid="audit-table">
          <thead className="text-ink-secondary">
            <tr><th className="py-1 pe-2 font-medium">{t("botBuilder.audit.when")}</th><th className="py-1 pe-2 font-medium">{t("botBuilder.audit.who")}</th><th className="py-1 pe-2 font-medium">{t("botBuilder.audit.what")}</th><th className="py-1 pe-2 font-medium">{t("botBuilder.audit.target")}</th><th className="py-1 font-medium">{t("botBuilder.audit.outcome")}</th></tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.id} className="border-t-[0.5px] border-hairline align-top">
                <td className="whitespace-nowrap py-1 pe-2 text-ink-secondary">{new Date(event.at).toLocaleString(formatLocale())}</td>
                <td className="py-1 pe-2 text-ink">{event.actor}</td>
                <td className="py-1 pe-2 font-mono text-ink">{event.action}</td>
                <td className="py-1 pe-2 text-ink-secondary">{event.targetKind}:{event.targetId}</td>
                <td className="py-1"><Badge tone={event.outcome === "allowed" ? "good" : event.outcome === "denied" ? "warn" : "bad"}>{event.outcome}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
