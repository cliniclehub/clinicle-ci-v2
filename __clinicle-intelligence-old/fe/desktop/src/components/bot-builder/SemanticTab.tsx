import { useCallback, useEffect, useState } from "react";

import type { Audience } from "../../../../../be/ai/shared/agent-platform";
import type {
  IndexStatus,
  AnswerInput, BusinessConcept, ClarificationRequest, ColumnMapping, DefinitionStatus, MetricDefinition, RelationshipDefinition, SemanticDefinition, SemanticOverview,
  SemanticRoles, SemanticRun,
} from "../../../../../be/ai/shared/semantic";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Select } from "../Select";
import { platformApi, problemOf, type PlatformOverview } from "./api";
import { areaCls, AudiencePicker, Badge, buttonCls, dangerCls, Field, inputCls, Panel, primaryCls, Problem, Toggle, useRunner, type Run } from "./ui";

const STATUS_LABEL: Record<DefinitionStatus, LocaleKey> = {
  proposed: "botBuilder.meaning.status.proposed", pending_approval: "botBuilder.meaning.status.pending_approval", approved: "botBuilder.meaning.status.approved",
  rejected: "botBuilder.meaning.status.rejected", stale: "botBuilder.meaning.status.stale", blocked: "botBuilder.meaning.status.blocked",
  deprecated: "botBuilder.meaning.status.deprecated", superseded: "botBuilder.meaning.status.superseded",
};
const STATUS_TONE: Record<DefinitionStatus, "neutral" | "good" | "warn" | "bad"> = {
  proposed: "neutral", pending_approval: "warn", approved: "good", rejected: "bad", stale: "bad", blocked: "warn", deprecated: "neutral", superseded: "neutral",
};
const KIND_LABEL: Record<SemanticDefinition["kind"], LocaleKey> = {
  concept: "botBuilder.meaning.kind.concept", mapping: "botBuilder.meaning.kind.mapping", metric: "botBuilder.meaning.kind.metric", relationship: "botBuilder.meaning.kind.relationship",
};
const RUN_LABEL: Record<SemanticRun["status"], LocaleKey> = {
  running: "botBuilder.meaning.run.running", needs_clarification: "botBuilder.meaning.run.needs_clarification", pending_approval: "botBuilder.meaning.run.pending_approval",
  completed: "botBuilder.meaning.run.completed", blocked: "botBuilder.meaning.run.blocked", failed: "botBuilder.meaning.run.failed", cancelled: "botBuilder.meaning.run.cancelled",
  expired: "botBuilder.meaning.run.expired",
};
const NOBODY: Audience = { everyone: false, teams: [], people: [] };

/** A definition in one line: what it is called and what it says. The words are the registry's own, not interface copy. */
function describe(definition: SemanticDefinition): { title: string; detail: string } {
  if (definition.kind === "concept") { const body = definition.body as BusinessConcept; return { title: body.name, detail: body.description }; }
  if (definition.kind === "metric") {
    const { metric } = definition.body as MetricDefinition;
    const rule = metric.transition ? `${metric.transition.state}: ${metric.transition.from.join(", ")} / ${metric.transition.to.join(", ")} · ${metric.transition.entity}` : [metric.aggregation, metric.column].filter(Boolean).join(" ");
    return { title: metric.name, detail: `${metric.object} · ${rule}` };
  }
  if (definition.kind === "mapping") {
    const body = definition.body as ColumnMapping;
    return { title: body.value ? `${body.column} = ${body.value.stored}: ${body.value.label}` : `${body.object}${body.column ? `.${body.column}` : ""}`, detail: body.missing ?? body.conceptKey.replace(/_/gu, " ") };
  }
  const body = definition.body as RelationshipDefinition;
  return { title: `${body.from.object} · ${body.to.object}`, detail: body.description };
}

/** Where the search by meaning stands: how much of the glossary the vector database holds, what waits, and what failed. */
function IndexLine({ index, canManage, run, busy }: { index: IndexStatus; canManage: boolean; run: Run; busy: boolean }) {
  const waiting = index.pending + index.processing + index.retryable;
  const store = index.store === "milvus" ? "Milvus" : index.store ?? "";
  const text = index.vectors === "off" ? t("botBuilder.meaning.index.off")
    : index.vectors === "unavailable" ? t("botBuilder.meaning.index.unavailable", { problem: index.problem ?? "" })
    : index.failed ? t("botBuilder.meaning.index.failed", { failed: index.failed, problem: index.problem ?? "" })
    : waiting ? t("botBuilder.meaning.index.waiting", { synced: index.synced, entries: index.entries, waiting, store })
    : t("botBuilder.meaning.index.inStep", { synced: index.synced, entries: index.entries, store, model: index.model ?? "" });
  const behind = index.vectors !== "off" && (index.failed > 0 || waiting > 0 || index.vectors === "unavailable");
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary" data-testid="meaning-index">
      <span className={index.failed || index.vectors === "unavailable" ? "text-danger" : ""}>{text}</span>
      {canManage && behind && <button type="button" className={buttonCls} disabled={busy} data-testid="meaning-index-retry" onClick={() => run(() => platformApi.semanticIndexAction(index.failed ? "retry" : "sync"))}>{t("botBuilder.meaning.index.retry")}</button>}
    </div>
  );
}

/** Bot Builder → Meaning: the questions that need a person, what was proposed from the answers, and the approved glossary. */
export function SemanticTab({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [semantic, setSemantic] = useState<SemanticOverview | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const reload = useCallback(() => {
    platformApi.semanticOverview().then((next) => { setSemantic(next); setLoadProblem(null); }, (error) => setLoadProblem(problemOf(error).message));
  }, []);
  useEffect(reload, [reload]);
  const [run, busy, problem] = useRunner(() => { reload(); onChanged(); });

  if (!semantic) return <Panel title={t("botBuilder.meaning.title")}><Problem text={loadProblem} />{!loadProblem && <p className="text-[13px] text-ink-secondary">{t("botBuilder.editor.loading")}</p>}</Panel>;
  const waiting = semantic.clarifications.filter(({ status }) => ["open", "answered", "conflict", "pending_approval"].includes(status));
  const { counts } = semantic;
  return (
    <div className="flex flex-col gap-3" data-testid="meaning-tab">
      <Panel title={t("botBuilder.meaning.title")} subtitle={t("botBuilder.meaning.hint")} testId="meaning-summary">
        <Problem text={problem ?? loadProblem} />
        <div className="flex flex-wrap gap-1.5">
          <Badge tone="good">{t("botBuilder.meaning.count.approved", { count: counts.approved })}</Badge>
          <Badge tone={counts.pendingApproval ? "warn" : "neutral"}>{t("botBuilder.meaning.count.pending", { count: counts.pendingApproval })}</Badge>
          <Badge tone={counts.openClarifications ? "warn" : "neutral"}>{t("botBuilder.meaning.count.questions", { count: counts.openClarifications })}</Badge>
          <Badge tone={counts.stale ? "bad" : "neutral"}>{t("botBuilder.meaning.count.stale", { count: counts.stale })}</Badge>
          <Badge tone="neutral">{t("botBuilder.meaning.count.blocked", { count: counts.blocked })}</Badge>
        </div>
        {semantic.index && <IndexLine index={semantic.index} canManage={semantic.can.manage} run={run} busy={busy} />}
      </Panel>
      <Panel title={t("botBuilder.meaning.questions.title")} subtitle={t("botBuilder.meaning.questions.hint")} testId="meaning-questions">
        {!waiting.length && <p className="text-[13px] text-ink-secondary">{t("botBuilder.meaning.questions.none")}</p>}
        {waiting.map((request) => <Question key={request.id} request={request} definitions={semantic.definitions} can={semantic.can} run={run} busy={busy} />)}
      </Panel>
      <Definitions semantic={semantic} run={run} busy={busy} />
      {semantic.can.manage && <Onboarding overview={overview} runs={semantic.runs} run={run} busy={busy} />}
      {semantic.can.manage && <Roles key={JSON.stringify(semantic.roles)} overview={overview} roles={semantic.roles} run={run} busy={busy} />}
    </div>
  );
}

function Question({ request, definitions, can, run, busy }: { request: ClarificationRequest; definitions: SemanticDefinition[]; can: SemanticOverview["can"]; run: Run; busy: boolean }) {
  const [text, setText] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [column, setColumn] = useState(request.options[0]?.id ?? "");
  const [storedAs, setStoredAs] = useState<"utc" | "local">("utc");
  const [timezone, setTimezone] = useState("UTC");
  const coded = request.ambiguityType === "coded_values";
  const timed = request.ambiguityType === "time_basis";
  const last = request.answers.at(-1);
  const send = (input: AnswerInput) => run(() => platformApi.answerClarification(request.id, input));
  const answer = (): AnswerInput => timed ? { kind: "option", optionId: column, time: { column, storedAs, timezone: timezone.trim() }, ...(text.trim() ? { text: text.trim() } : {}) }
    : coded ? { kind: "definition", values: Object.fromEntries(Object.entries(values).filter(([, label]) => label.trim())), ...(text.trim() ? { text: text.trim() } : {}) }
    : request.options.length && column && !text.trim() ? { kind: "option", optionId: column } : { kind: "definition", text: text.trim() };
  const ready = timed ? Boolean(column && timezone.trim()) : coded ? Object.values(values).some((label) => label.trim()) || Boolean(text.trim()) : Boolean(text.trim()) || Boolean(request.options.length && column);
  const proposed = definitions.filter(({ id }) => request.definitionIds.includes(id));
  return (
    <article className="flex flex-col gap-2 rounded-lg bg-app p-3 shadow-[inset_0_0_0_0.5px_var(--color-hairline)]" data-testid={`question-${request.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h4 className="min-w-0 text-[13px] font-medium text-ink">{request.question}</h4>
        {request.timesAsked > 1 && <Badge>{t("botBuilder.meaning.questions.asked", { count: request.timesAsked })}</Badge>}
      </div>
      <p className="text-[12px] leading-4 text-ink-secondary">{request.why}</p>
      {request.context.askedQuestions?.length ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.meaning.questions.askedAs")} {request.context.askedQuestions.join(" · ")}</p> : null}
      {last?.validation.followUp && request.status === "open" && <p className="rounded-md bg-warning/10 px-2 py-1 text-[12px] text-warning">{t("botBuilder.meaning.questions.followUp")} {last.validation.followUp}</p>}
      {request.status === "conflict" && <>
        <p className="rounded-md bg-warning/10 px-2 py-1 text-[12px] text-warning">{t("botBuilder.meaning.questions.conflict")}</p>
        {request.answers.filter(({ status }) => status !== "superseded").map((given) => (
          <div key={given.id} className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink">
            <span className="min-w-0">{given.actor}: {given.text || Object.entries(given.input.values ?? {}).map(([stored, label]) => `${stored} = ${label}`).join(", ")}</span>
            {can.approve && <button type="button" className={buttonCls} disabled={busy} data-testid={`stands-${given.id}`} onClick={() => run(() => platformApi.resolveClarificationConflict(request.id, given.id))}>{t("botBuilder.meaning.questions.choose")}</button>}
          </div>
        ))}
      </>}
      {request.status === "pending_approval" && <>
        <p className="text-[12px] text-ink-secondary">{t("botBuilder.meaning.questions.read")}</p>
        <ul className="flex flex-col gap-0.5 text-[12px] text-ink">{proposed.map((definition) => <li key={definition.id}>{t(KIND_LABEL[definition.kind])}: {describe(definition).title}</li>)}</ul>
        {can.approve ? <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryCls} disabled={busy} data-testid={`approve-${request.id}`} onClick={() => run(() => platformApi.decideClarification(request.id, true))}>{t("botBuilder.meaning.approve")}</button>
          <button type="button" className={dangerCls} disabled={busy} data-testid={`reject-${request.id}`} onClick={() => run(() => platformApi.decideClarification(request.id, false))}>{t("botBuilder.meaning.reject")}</button>
        </div> : <p className="text-[12px] text-ink-secondary">{t("botBuilder.meaning.questions.waitingOwner")}</p>}
      </>}
      {(request.status === "open" || request.status === "answered") && can.answer && <>
        {coded && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(request.context.values ?? []).map(({ value }) => (
            <Field key={value} label={t("botBuilder.meaning.questions.valueMeaning", { value: `${request.context.column ?? ""} = ${value}` })}>
              <input className={inputCls} data-testid={`value-${request.id}-${value}`} value={values[value] ?? ""} onChange={(event) => setValues({ ...values, [value]: event.target.value })} />
            </Field>
          ))}
        </div>}
        {(timed || (!coded && request.options.length > 0)) && <Field label={timed ? t("botBuilder.meaning.questions.timeColumn") : t("botBuilder.meaning.questions.answer")}>
          <Select value={column} onChange={(event) => setColumn(event.target.value)} data-testid={`option-${request.id}`} aria-label={timed ? t("botBuilder.meaning.questions.timeColumn") : t("botBuilder.meaning.questions.answer")}>
            {request.options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </Field>}
        {timed && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label={t("botBuilder.meaning.questions.storedAs")}>
            <Select value={storedAs} onChange={(event) => setStoredAs(event.target.value === "local" ? "local" : "utc")} aria-label={t("botBuilder.meaning.questions.storedAs")}>
              <option value="utc">{t("botBuilder.meaning.questions.storedUtc")}</option>
              <option value="local">{t("botBuilder.meaning.questions.storedLocal")}</option>
            </Select>
          </Field>
          <Field label={t("botBuilder.meaning.questions.timezone")}><input className={inputCls} value={timezone} placeholder="Asia/Amman" onChange={(event) => setTimezone(event.target.value)} /></Field>
        </div>}
        {!timed && <Field label={t("botBuilder.meaning.questions.answer")} hint={coded ? undefined : t("botBuilder.meaning.questions.answerHint")}>
          <textarea className={areaCls} data-testid={`answer-${request.id}`} value={text} onChange={(event) => setText(event.target.value)} />
        </Field>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryCls} disabled={busy || !ready} data-testid={`send-${request.id}`} onClick={() => { void send(answer()).then((ok) => { if (ok) { setText(""); setValues({}); } }); }}>{t("botBuilder.meaning.questions.send")}</button>
          <button type="button" className={buttonCls} disabled={busy} data-testid={`unknown-${request.id}`} onClick={() => send({ kind: "unknown" })}>{t("botBuilder.meaning.questions.unknown")}</button>
          <button type="button" className={buttonCls} disabled={busy} onClick={() => send({ kind: "ask_owner" })}>{t("botBuilder.meaning.questions.askOwner")}</button>
          <button type="button" className={buttonCls} disabled={busy} onClick={() => send({ kind: "skip" })}>{t("botBuilder.meaning.questions.skip")}</button>
        </div>
      </>}
    </article>
  );
}

function Definitions({ semantic, run, busy }: { semantic: SemanticOverview; run: Run; busy: boolean }) {
  return (
    <Panel title={t("botBuilder.meaning.definitions.title")} subtitle={t("botBuilder.meaning.definitions.hint")} testId="meaning-definitions">
      {!semantic.definitions.length && <p className="text-[13px] text-ink-secondary">{t("botBuilder.meaning.definitions.none")}</p>}
      <ul className="flex flex-col divide-y divide-hairline">
        {semantic.definitions.map((definition) => {
          const { title, detail } = describe(definition);
          const undecided = definition.status === "pending_approval" || definition.status === "proposed";
          return (
            <li key={definition.id} className="flex flex-wrap items-start justify-between gap-2 py-2" data-testid={`definition-${definition.id}`}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                  <span className="font-medium">{title}</span>
                  <Badge>{t(KIND_LABEL[definition.kind])}</Badge>
                  <Badge tone={STATUS_TONE[definition.status]}>{t(STATUS_LABEL[definition.status])}</Badge>
                  <span className="text-[11px] text-ink-secondary">{t("botBuilder.meaning.definitions.version", { version: definition.version })}</span>
                </div>
                {(definition.staleReason ?? detail) && <p className="text-[12px] leading-4 text-ink-secondary">{definition.staleReason ?? detail}</p>}
              </div>
              {semantic.can.approve && <div className="flex flex-wrap gap-2">
                {undecided && <button type="button" className={primaryCls} disabled={busy} data-testid={`approve-${definition.id}`} onClick={() => run(() => platformApi.decideDefinition(definition.id, definition.version, true))}>{t("botBuilder.meaning.approve")}</button>}
                {undecided && <button type="button" className={dangerCls} disabled={busy} onClick={() => run(() => platformApi.decideDefinition(definition.id, definition.version, false))}>{t("botBuilder.meaning.reject")}</button>}
                {definition.status === "stale" && <button type="button" className={buttonCls} disabled={busy} data-testid={`revalidate-${definition.id}`} onClick={() => run(() => platformApi.revalidateDefinition(definition.id))}>{t("botBuilder.meaning.definitions.revalidate")}</button>}
                {definition.status === "approved" && <button type="button" className={dangerCls} disabled={busy} onClick={() => run(() => platformApi.deprecateDefinition(definition.id))}>{t("botBuilder.meaning.definitions.deprecate")}</button>}
              </div>}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function Onboarding({ overview, runs, run, busy }: { overview: PlatformOverview; runs: SemanticRun[]; run: Run; busy: boolean }) {
  const connectors = overview.connectors.filter(({ disabled }) => !disabled);
  const [connectorId, setConnectorId] = useState(connectors[0]?.id ?? "");
  const [views, setViews] = useState("");
  const [audience, setAudience] = useState<Audience>(NOBODY);
  const objects = views.split(/[,\n]/u).map((name) => name.trim()).filter(Boolean);
  return (
    <Panel title={t("botBuilder.meaning.onboard.title")} subtitle={t("botBuilder.meaning.onboard.hint")} testId="meaning-onboard">
      {!connectors.length ? <p className="text-[13px] text-ink-secondary">{t("botBuilder.meaning.onboard.noConnections")}</p> : <>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label={t("botBuilder.meaning.onboard.connection")}>
            <Select value={connectorId} onChange={(event) => setConnectorId(event.target.value)} aria-label={t("botBuilder.meaning.onboard.connection")}>
              {connectors.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </Field>
          <Field label={t("botBuilder.meaning.onboard.views")} hint={t("botBuilder.meaning.onboard.viewsHint")}>
            <input className={inputCls} data-testid="onboard-views" value={views} placeholder="dbo.vw_Messages" onChange={(event) => setViews(event.target.value)} />
          </Field>
        </div>
        <AudiencePicker label={t("botBuilder.meaning.onboard.audience")} value={audience} onChange={setAudience} teams={overview.teams} people={overview.people} />
        <div><button type="button" className={primaryCls} disabled={busy || !connectorId || !objects.length} data-testid="onboard-start"
          onClick={() => run(() => platformApi.startOnboarding({ connectorId, objects, audience }))}>{t("botBuilder.meaning.onboard.start")}</button></div>
      </>}
      <ul className="flex flex-col divide-y divide-hairline">
        {runs.map((entry) => (
          <li key={entry.id} className="flex flex-col gap-1 py-2 text-[12px] text-ink" data-testid={`run-${entry.id}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{entry.objects.join(", ")}</span>
              <Badge tone={entry.status === "completed" ? "good" : entry.status === "failed" || entry.status === "blocked" ? "bad" : "warn"}>{t(RUN_LABEL[entry.status])}</Badge>
              {entry.summary.reused ? <span className="text-ink-secondary">{t("botBuilder.meaning.onboard.reused", { count: entry.summary.reused })}</span> : null}
              {entry.status === "failed" && <button type="button" className={buttonCls} disabled={busy} onClick={() => run(() => platformApi.retryOnboarding(entry.id))}>{t("botBuilder.meaning.onboard.retry")}</button>}
            </div>
            {entry.error && <p className="text-danger">{entry.error.message}</p>}
            {entry.summary.blocked?.map(({ subject, reason }) => <p key={subject} className="text-ink-secondary">{t("botBuilder.meaning.onboard.blocked")} {reason}</p>)}
            {entry.summary.warnings?.map((warning) => <p key={warning} className="text-warning">{warning}</p>)}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Roles({ overview, roles, run, busy }: { overview: PlatformOverview; roles: SemanticRoles; run: Run; busy: boolean }) {
  const [draft, setDraft] = useState(roles);
  return (
    <Panel title={t("botBuilder.meaning.roles.title")} subtitle={t("botBuilder.meaning.roles.hint")} testId="meaning-roles"
      actions={<button type="button" className={primaryCls} disabled={busy} data-testid="roles-save" onClick={() => run(() => platformApi.saveSemanticRoles(draft))}>{t("botBuilder.meaning.roles.save")}</button>}>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Field label={t("botBuilder.meaning.roles.stewards")}><AudiencePicker label={t("botBuilder.meaning.roles.stewards")} value={draft.stewards} onChange={(stewards) => setDraft({ ...draft, stewards })} teams={overview.teams} people={overview.people} /></Field>
        <Field label={t("botBuilder.meaning.roles.approvers")}><AudiencePicker label={t("botBuilder.meaning.roles.approvers")} value={draft.approvers} onChange={(approvers) => setDraft({ ...draft, approvers })} teams={overview.teams} people={overview.people} /></Field>
      </div>
      <Toggle label={t("botBuilder.meaning.roles.fourEyes")} description={t("botBuilder.meaning.roles.fourEyesHint")} checked={draft.fourEyes} onChange={(fourEyes) => setDraft({ ...draft, fourEyes })} testId="roles-four-eyes" />
    </Panel>
  );
}
