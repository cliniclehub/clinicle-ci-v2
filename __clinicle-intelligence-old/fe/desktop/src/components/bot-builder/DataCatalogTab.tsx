import { useCallback, useEffect, useState } from "react";

import {
  emptyAudience, type AnalyticsAnswer, type AnalyticsQueryRecord, type AnalyticsSettings, type Audience, type Classification, type ColumnProfile,
  type ConnectionCheck, type DriftImpact, type ProfileStrategy, type ProposalView, type SchemaSnapshot, type SnapshotTaken,
} from "../../../../../be/ai/shared/agent-platform";
import { cn } from "@/lib/cn";
import { randomUuid } from "@/lib/random-uuid";
import { formatLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Select } from "../Select";
import { AliasSuggestionsPanel } from "./AliasSuggestionsPanel";
import { AnalyticsAnswerView } from "./AnalyticsAnswerView";
import { Segmented } from "../SettingsPrimitives";
import { platformApi, problemOf, type PlatformOverview } from "./api";
import { AudiencePicker, Badge, buttonCls, dangerCls, Field, inputCls, Panel, primaryCls, Problem, Toggle, useRunner } from "./ui";

const CHECK_LABEL: Record<ConnectionCheck["id"], LocaleKey> = {
  network: "botBuilder.catalog.check.network", login: "botBuilder.catalog.check.login", tls: "botBuilder.catalog.check.tls",
  database: "botBuilder.catalog.check.database", metadata: "botBuilder.catalog.check.metadata", read_only: "botBuilder.catalog.check.readOnly",
  approved_views: "botBuilder.catalog.check.approvedViews", query: "botBuilder.catalog.check.query",
};
const STRATEGY_LABEL: Record<ProfileStrategy, LocaleKey> = {
  schema_only: "botBuilder.catalog.strategy.schemaOnly", identifier: "botBuilder.catalog.strategy.identifier", free_text: "botBuilder.catalog.strategy.freeText",
  categorical: "botBuilder.catalog.strategy.categorical", numeric: "botBuilder.catalog.strategy.numeric", temporal: "botBuilder.catalog.strategy.temporal",
};
const PLANNER_HINT: Record<AnalyticsSettings["planner"], LocaleKey> = {
  deterministic: "botBuilder.catalog.planner.deterministicHint", auto: "botBuilder.catalog.planner.autoHint", ollama: "botBuilder.catalog.planner.ollamaHint",
};
const STATUS_TONE = { pass: "good", warn: "warn", fail: "bad", skip: "neutral" } as const;
const TEMPORAL_TYPE = /^(?:date|datetime|datetime2|smalldatetime|datetimeoffset)$/iu;
const cellCls = "px-2 py-1 align-top";
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const newConversation = () => `ui-${randomUuid()}`;

export function DataCatalogTab({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [connectorId, setConnectorId] = useState(overview.connectors[0]?.id ?? "");
  const [proposalsKey, setProposalsKey] = useState(0);
  return (
    <div className="flex flex-col gap-3" data-testid="data-catalog">
      <ModelPanel />
      {overview.connectors.length === 0
        ? <Panel title={t("botBuilder.catalog.sourceTitle")}><p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.noConnections")}</p></Panel>
        : <SourcePanel overview={overview} connectorId={connectorId} onConnector={setConnectorId} onProposed={() => setProposalsKey((key) => key + 1)} />}
      <ProposalsPanel key={proposalsKey} overview={overview} onChanged={onChanged} />
      <AliasSuggestionsPanel overview={overview} onChanged={onChanged} />
      <AskPanel overview={overview} />
      <HistoryPanel overview={overview} />
    </div>
  );
}

function ModelPanel() {
  const [settings, setSettings] = useState<AnalyticsSettings | null>(null);
  const [saved, setSaved] = useState(false);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [run, busy, problem] = useRunner(() => setSaved(true));
  useEffect(() => { platformApi.analyticsSettings().then(setSettings, (error) => setLoadProblem(problemOf(error).message)); }, []);
  const change = (next: Partial<AnalyticsSettings>) => { setSaved(false); setSettings((current) => current && { ...current, ...next }); };
  return (
    <Panel title={t("botBuilder.catalog.modelTitle")} subtitle={t("botBuilder.catalog.modelHint")} testId="catalog-model">
      <Problem text={loadProblem} />
      {settings && <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t("botBuilder.catalog.ollamaUrl")} hint={t("botBuilder.catalog.ollamaUrlHint")}>
          <input className={inputCls} value={settings.ollamaUrl} onChange={(event) => change({ ollamaUrl: event.target.value })} />
        </Field>
        <Field label={t("botBuilder.catalog.model")} hint={t("botBuilder.catalog.modelNameHint")}>
          <input className={inputCls} value={settings.model} placeholder="qwen2.5:7b-instruct" data-testid="catalog-model-name" onChange={(event) => change({ model: event.target.value })} />
        </Field>
        <Field label={t("botBuilder.catalog.searchModel")} hint={t("botBuilder.catalog.searchModelHint")}>
          <input className={inputCls} value={settings.embeddingModel ?? ""} placeholder="qwen3-embedding:0.6b" data-testid="catalog-search-model"
            onChange={(event) => change({ embeddingModel: event.target.value })} />
        </Field>
        <Field label={t("botBuilder.catalog.planner")} hint={t(PLANNER_HINT[settings.planner])}>
          <Segmented label={t("botBuilder.catalog.planner")} value={settings.planner} onChange={(planner) => change({ planner })}
            options={[
              { value: "deterministic", label: t("botBuilder.catalog.planner.deterministic") },
              { value: "auto", label: t("botBuilder.catalog.planner.auto") },
              { value: "ollama", label: t("botBuilder.catalog.planner.ollama") },
            ]} />
        </Field>
      </div>}
      <Problem text={problem} />
      <div className="flex items-center gap-2">
        <button type="button" className={primaryCls} disabled={busy || !settings} data-testid="catalog-model-save"
          onClick={() => settings && run(async () => setSettings(await platformApi.saveAnalyticsSettings(settings)))}>{t("botBuilder.common.save")}</button>
        {saved && <span className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.saved")}</span>}
      </div>
    </Panel>
  );
}

function SourcePanel({ overview, connectorId, onConnector, onProposed }: {
  overview: PlatformOverview; connectorId: string; onConnector: (id: string) => void; onProposed: () => void;
}) {
  const [run, busy, problem] = useRunner(() => {});
  const [checks, setChecks] = useState<ConnectionCheck[] | null>(null);
  const [taken, setTaken] = useState<SnapshotTaken | null>(null);
  const [snapshot, setSnapshot] = useState<SchemaSnapshot | null>(null);
  const [impact, setImpact] = useState<DriftImpact[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);

  useEffect(() => {
    setChecks(null); setTaken(null); setSnapshot(null); setImpact([]); setOpen(null); setLoadProblem(null);
    if (!connectorId) return;
    let live = true;
    const latest = async () => {
      const [summary] = (await platformApi.snapshots(connectorId)).snapshots;
      return summary ? platformApi.snapshot(summary.id) : null;
    };
    latest().then((detail) => {
      if (live && detail) { setSnapshot(detail.snapshot); setImpact(detail.impact); }
    }, (error) => { if (live) setLoadProblem(problemOf(error).message); });
    return () => { live = false; };
  }, [connectorId]);

  return (
    <Panel title={t("botBuilder.catalog.sourceTitle")} subtitle={t("botBuilder.catalog.sourceHint")} testId="catalog-source">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <Field label={t("botBuilder.sql.connection")}>
            <Select aria-label={t("botBuilder.sql.connection")} value={connectorId} onChange={(event) => onConnector(event.target.value)}>
              {overview.connectors.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
        </div>
        <button type="button" className={buttonCls} disabled={busy} data-testid="catalog-check"
          onClick={() => run(async () => setChecks((await platformApi.checkConnection(connectorId)).checks))}>{t("botBuilder.catalog.check")}</button>
        <button type="button" className={primaryCls} disabled={busy} data-testid="catalog-snapshot"
          onClick={() => run(async () => { const next = await platformApi.takeSnapshot(connectorId); setTaken(next); setSnapshot(next.snapshot); setImpact(next.impact); })}>
          {t("botBuilder.catalog.snapshot")}
        </button>
      </div>
      <Problem text={problem ?? loadProblem} />
      {checks && <ul className="flex flex-col gap-1" data-testid="catalog-checks">
        {checks.map((check) => (
          <li key={check.id} className="flex flex-wrap items-baseline gap-2 rounded-md bg-app px-2 py-1 text-[12px]">
            <Badge tone={STATUS_TONE[check.status]}>{check.status}</Badge>
            <span className="font-medium text-ink">{t(CHECK_LABEL[check.id])}</span>
            <span className="min-w-0 break-words text-ink-secondary">{check.detail}</span>
          </li>
        ))}
      </ul>}
      {taken && <p className="text-[12px] text-ink-secondary" data-testid="catalog-diff">
        {taken.unchanged || !taken.previous ? t(taken.previous ? "botBuilder.catalog.unchanged" : "botBuilder.catalog.firstSnapshot")
          : t("botBuilder.catalog.changed", { added: taken.diff.addedObjects.length, removed: taken.diff.removedObjects.length, columns: taken.diff.changedColumns.length })}
      </p>}
      {impact.map((entry) => (
        <p key={entry.mappingSetId} role="alert" className="rounded-md bg-warning/10 px-2 py-1 text-[12px] text-warning">
          {t("botBuilder.catalog.drift", { name: entry.name, version: entry.version, missing: entry.missing.join(", ") })}
        </p>
      ))}
      {snapshot && <>
        <p className="text-[12px] text-ink-secondary">
          {t("botBuilder.catalog.snapshotLine", { when: new Date(snapshot.takenAt).toLocaleString(formatLocale()), who: snapshot.takenBy, count: snapshot.objects.length, print: snapshot.fingerprint.slice(0, 12) })}
        </p>
        <ul className="flex flex-col gap-1" data-testid="catalog-objects">
          {snapshot.objects.map((object) => (
            <li key={object.name} className="rounded-md bg-app px-2 py-1.5 text-[13px]">
              <button type="button" className="flex w-full flex-wrap items-baseline justify-between gap-2 text-start" aria-expanded={open === object.name}
                onClick={() => setOpen(open === object.name ? null : object.name)}>
                <span className="min-w-0">
                  <span className="font-medium text-ink">{object.name}</span>
                  <span className="text-[12px] text-ink-secondary"> · {object.type} · {t("botBuilder.catalog.columns", { count: object.columns.length })}</span>
                  {object.description && <span className="block text-[12px] text-ink-secondary">{object.description}</span>}
                </span>
              </button>
              {open === object.name && <ObjectDetail snapshot={snapshot} object={object.name} onProposed={onProposed} />}
            </li>
          ))}
        </ul>
      </>}
    </Panel>
  );
}

function ObjectDetail({ snapshot, object, onProposed }: { snapshot: SchemaSnapshot; object: string; onProposed: () => void }) {
  const [run, busy, problem] = useRunner(() => {});
  const [profiles, setProfiles] = useState<ColumnProfile[]>([]);
  const [sampleRows, setSampleRows] = useState(10_000);
  const [hidden, setHidden] = useState<string[]>([]);
  const [proposed, setProposed] = useState(false);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const columns = snapshot.objects.find(({ name }) => name === object)?.columns ?? [];

  useEffect(() => {
    let live = true;
    platformApi.profiles(snapshot.id, object).then(({ profiles: next }) => { if (live) setProfiles(next); }, (error) => { if (live) setLoadProblem(problemOf(error).message); });
    return () => { live = false; };
  }, [snapshot.id, object]);

  const profileOf = (column: string) => profiles.find((entry) => entry.column === column);
  const classifications = Object.fromEntries(hidden.map((column) => [column, "restricted" as Classification]));
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid="catalog-object">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-start text-[12px]">
          <thead className="text-ink-secondary">
            <tr>
              <th className={cellCls}>{t("botBuilder.catalog.column")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.type")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.how")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.nulls")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.distinct")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.seen")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.neverSample")}</th>
            </tr>
          </thead>
          <tbody>
            {columns.map((column) => {
              const profile = profileOf(column.name);
              return (
                <tr key={column.name} className="border-t border-hairline">
                  <td className={cn(cellCls, "font-medium text-ink")}>{column.name}{column.description && <span className="block font-normal text-ink-secondary">{column.description}</span>}</td>
                  <td className={cn(cellCls, "font-mono text-ink-secondary")}>{column.type}</td>
                  <td className={cellCls}>{profile ? <><Badge tone={profile.strategy === "schema_only" ? "warn" : "neutral"}>{t(STRATEGY_LABEL[profile.strategy])}</Badge><span className="block text-ink-secondary">{profile.reason}</span></> : <span className="text-ink-tertiary">—</span>}</td>
                  <td className={cellCls}>{profile?.nullFraction === undefined ? "—" : `${Math.round(profile.nullFraction * 100)}%`}</td>
                  <td className={cellCls}>{profile?.distinctInSample ?? "—"}</td>
                  <td className={cn(cellCls, "break-words text-ink-secondary")}>{profile ? seenOf(profile) : "—"}</td>
                  <td className={cellCls}>
                    <input type="checkbox" aria-label={t("botBuilder.catalog.neverSampleColumn", { column: column.name })} checked={hidden.includes(column.name)}
                      onChange={(event) => setHidden(event.target.checked ? [...hidden, column.name] : hidden.filter((name) => name !== column.name))} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {profiles[0] && <p className="text-[11px] text-ink-secondary">{t("botBuilder.catalog.sampled", { rows: profiles[0].sampled })}</p>}
      <Problem text={problem ?? loadProblem} />
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-36">
          <Field label={t("botBuilder.catalog.sampleRows")}>
            <input type="number" min={1} max={100_000} className={inputCls} value={sampleRows} onChange={(event) => setSampleRows(Number(event.target.value))} />
          </Field>
        </div>
        <button type="button" className={buttonCls} disabled={busy} data-testid="catalog-profile"
          onClick={() => run(async () => setProfiles((await platformApi.profile(snapshot.id, object, { sampleRows, topValues: 20, ...(hidden.length ? { classifications } : {}) })).profiles))}>
          {t("botBuilder.catalog.profile")}
        </button>
        <button type="button" className={primaryCls} disabled={busy || !profiles.length} data-testid="catalog-propose"
          onClick={() => run(async () => { await platformApi.propose(snapshot.id, object); setProposed(true); onProposed(); })}>
          {t("botBuilder.catalog.propose")}
        </button>
        {proposed && <span className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.proposed")}</span>}
      </div>
      {!profiles.length && <p className="text-[11px] text-ink-secondary">{t("botBuilder.catalog.profileFirst")}</p>}
    </div>
  );
}

function seenOf(profile: ColumnProfile): string {
  if (profile.topValues?.length) return profile.topValues.map(({ value, count }) => `${value} (${count})`).join(", ");
  if (profile.min !== undefined && profile.min !== null) return `${profile.min} … ${profile.max}`;
  if (profile.averageLength !== undefined && profile.averageLength !== null) return t("botBuilder.catalog.averageLength", { length: Math.round(profile.averageLength) });
  return "—";
}

function ProposalsPanel({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [proposals, setProposals] = useState<ProposalView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => platformApi.proposals().then(({ proposals: next }) => setProposals(next), (error) => setProblem(problemOf(error).message)), []);
  useEffect(() => { void load(); }, [load]);
  const pending = proposals.filter(({ status }) => status === "pending");
  const done = proposals.filter(({ status }) => status !== "pending").slice(0, 10);
  return (
    <Panel title={t("botBuilder.catalog.proposalsTitle")} subtitle={t("botBuilder.catalog.proposalsHint")} testId="catalog-proposals">
      <Problem text={problem} />
      {proposals.length === 0 && <p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.noProposals")}</p>}
      <ul className="flex flex-col gap-1">
        {[...pending, ...done].map((proposal) => (
          <li key={proposal.id} className="rounded-md bg-app px-2 py-1.5 text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="font-medium text-ink">{proposal.object}</span>{" "}
                <Badge tone={proposal.status === "accepted" ? "good" : proposal.status === "rejected" ? "neutral" : "warn"}>{proposal.status}</Badge>
                <span className="block text-[11px] text-ink-secondary">
                  {t("botBuilder.catalog.proposalLine", { model: proposal.provenance.model, prompt: proposal.provenance.promptVersion, when: new Date(proposal.createdAt).toLocaleString(formatLocale()) })}
                </span>
              </span>
              {proposal.status === "pending" && <button type="button" className={buttonCls} aria-expanded={open === proposal.id} data-testid={`review-${proposal.id}`}
                onClick={() => setOpen(open === proposal.id ? null : proposal.id)}>{t("botBuilder.catalog.review")}</button>}
            </div>
            {open === proposal.id && <ProposalReview proposal={proposal} overview={overview} onSaved={onChanged} onDone={() => { setOpen(null); void load(); }} />}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function ProposalReview({ proposal, overview, onSaved, onDone }: { proposal: ProposalView; overview: PlatformOverview; onSaved: () => void; onDone: () => void }) {
  const [run, busy, problem] = useRunner(onSaved);
  const [snapshot, setSnapshot] = useState<SchemaSnapshot | null>(null);
  const [profiles, setProfiles] = useState<ColumnProfile[]>([]);
  const [target, setTarget] = useState("new");
  const [name, setName] = useState(`${proposal.object} catalog`);
  const [timeColumn, setTimeColumn] = useState("");
  const [storedAs, setStoredAs] = useState<"utc" | "local">("utc");
  const [timezone, setTimezone] = useState(localZone);
  const [rowColumn, setRowColumn] = useState("");
  const [rowSource, setRowSource] = useState<"workspace" | "person_email">("workspace");
  const [synonyms, setSynonyms] = useState(true);
  const [audience, setAudience] = useState<Audience>(emptyAudience());
  const [accepted, setAccepted] = useState<{ name: string; version: number } | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const { proposal: body } = proposal;

  useEffect(() => {
    const failed = (error: unknown) => setLoadProblem(problemOf(error).message);
    platformApi.snapshot(proposal.snapshotId).then(({ snapshot: next }) => setSnapshot(next), failed);
    platformApi.profiles(proposal.snapshotId, proposal.object).then(({ profiles: next }) => setProfiles(next), failed);
  }, [proposal.snapshotId, proposal.object]);
  const leftOut = new Set([...profiles.filter(({ strategy }) => strategy === "schema_only").map(({ column }) => column), ...(rowColumn ? [rowColumn] : [])]);
  const columns = snapshot?.objects.find(({ name: objectName }) => objectName === proposal.object)?.columns ?? [];
  const temporal = columns.filter(({ type }) => TEMPORAL_TYPE.test(type));
  const drafts = overview.mappingSets.filter((set) => set.connectorId === proposal.connectorId && set.status !== "retired");

  const accept = () => run(async () => {
    const saved = await platformApi.acceptProposal(proposal.id, {
      ...(target === "new" ? { name, audience } : { mappingSetId: target }),
      includeSynonyms: synonyms,
      ...(timeColumn ? { time: { column: timeColumn, storedAs, timezone } } : {}),
      ...(rowColumn ? { rowFilter: { column: rowColumn, source: rowSource } } : {}),
    });
    setAccepted({ name: saved.name, version: saved.version });
  });

  if (accepted) {
    return (
      <div className="mt-2 flex flex-col gap-2 rounded-md bg-success/10 p-2 text-[12px] text-ink" data-testid="catalog-accepted">
        <p>{t("botBuilder.catalog.acceptedDraft", { name: accepted.name, version: accepted.version })}</p>
        <div><button type="button" className={buttonCls} onClick={onDone}>{t("botBuilder.catalog.close")}</button></div>
      </div>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-3" data-testid="catalog-review">
      <div className="text-[12px] text-ink">
        <p>{body.objectDescription}</p>
        {body.grain && <p className="text-ink-secondary">{t("botBuilder.catalog.grain", { grain: body.grain })}</p>}
      </div>
      {body.warnings.map((warning) => <p key={warning} className="rounded-md bg-warning/10 px-2 py-1 text-[12px] text-warning">{warning}</p>)}
      {body.rejected.length > 0 && <details className="text-[12px] text-ink-secondary">
        <summary>{t("botBuilder.catalog.dropped", { count: body.rejected.length })}</summary>
        <ul className="ms-4 list-disc">{body.rejected.map((reason) => <li key={reason}>{reason}</li>)}</ul>
      </details>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-start text-[12px]">
          <thead className="text-ink-secondary">
            <tr>
              <th className={cellCls}>{t("botBuilder.catalog.column")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.role")}</th>
              <th className={cellCls}>{t("botBuilder.common.description")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.synonyms")}</th>
              <th className={cellCls}>{t("botBuilder.catalog.values")}</th>
            </tr>
          </thead>
          <tbody>
            {body.columns.map((column) => (
              <tr key={column.name} className="border-t border-hairline">
                <td className={cn(cellCls, "font-medium text-ink")}>{column.name}</td>
                <td className={cellCls}>{leftOut.has(column.name) ? <Badge tone="warn">{t("botBuilder.catalog.leftOut")}</Badge> : column.role}</td>
                <td className={cellCls}>{column.description}{column.unresolvedQuestions.map((question) => <span key={question} className="block text-warning">{question}</span>)}</td>
                <td className={cn(cellCls, "text-ink-secondary")}>{column.synonyms.join(", ")}</td>
                <td className={cn(cellCls, "text-ink-secondary")}>{column.observedValues.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {body.candidateMetrics.length > 0 && <div className="text-[12px]">
        <p className="font-medium text-ink">{t("botBuilder.catalog.metrics")}</p>
        <ul className="ms-4 list-disc text-ink-secondary">
          {body.candidateMetrics.map((metric) => (
            <li key={metric.name}>
              <span className="text-ink">{metric.name}</span>: {metric.aggregation}{metric.column ? `(${metric.column})` : ""}
              {metric.filterColumn ? ` · ${metric.filterColumn} = ${metric.filterValues.join(" | ")}` : ""}{metric.description ? ` — ${metric.description}` : ""}
            </li>
          ))}
        </ul>
      </div>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("botBuilder.catalog.target")}>
          <Select aria-label={t("botBuilder.catalog.target")} value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="new">{t("botBuilder.catalog.newSet")}</option>
            {drafts.map((set) => <option key={set.id} value={set.id}>{`${set.name} · v${set.version} · ${set.status}`}</option>)}
          </Select>
        </Field>
        {target === "new" && <Field label={t("botBuilder.common.name")}><input className={inputCls} value={name} onChange={(event) => setName(event.target.value)} /></Field>}
        <Field label={t("botBuilder.catalog.timeColumn")} hint={t("botBuilder.catalog.timeColumnHint")}>
          <Select aria-label={t("botBuilder.catalog.timeColumn")} value={timeColumn} onChange={(event) => setTimeColumn(event.target.value)}>
            <option value="">{t("botBuilder.catalog.noTime")}</option>
            {temporal.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}
          </Select>
        </Field>
        {timeColumn && <>
          <Field label={t("botBuilder.catalog.storedAs")}>
            <Segmented label={t("botBuilder.catalog.storedAs")} value={storedAs} onChange={setStoredAs}
              options={[{ value: "utc", label: t("botBuilder.catalog.storedUtc") }, { value: "local", label: t("botBuilder.catalog.storedLocal") }]} />
          </Field>
          <Field label={t("botBuilder.catalog.timezone")} hint={t("botBuilder.catalog.timezoneHint")}>
            <input className={inputCls} value={timezone} data-testid="catalog-timezone" onChange={(event) => setTimezone(event.target.value)} />
          </Field>
        </>}
        <Field label={t("botBuilder.catalog.rowFilter")} hint={t("botBuilder.catalog.rowFilterHint")}>
          <Select aria-label={t("botBuilder.catalog.rowFilter")} value={rowColumn} onChange={(event) => setRowColumn(event.target.value)}>
            <option value="">{t("botBuilder.catalog.noRowFilter")}</option>
            {columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}
          </Select>
        </Field>
        {rowColumn && <Field label={t("botBuilder.catalog.rowSource")}>
          <Segmented label={t("botBuilder.catalog.rowSource")} value={rowSource} onChange={setRowSource}
            options={[{ value: "workspace", label: t("botBuilder.catalog.rowWorkspace") }, { value: "person_email", label: t("botBuilder.catalog.rowPerson") }]} />
        </Field>}
      </div>
      <Toggle label={t("botBuilder.catalog.includeSynonyms")} description={t("botBuilder.catalog.includeSynonymsHint")} checked={synonyms} onChange={setSynonyms} />
      {target === "new" && <Field label={t("botBuilder.spaces.audience")}>
        <AudiencePicker label={t("botBuilder.spaces.audience")} value={audience} onChange={setAudience} teams={overview.teams} people={overview.people} />
      </Field>}
      <Problem text={problem ?? loadProblem} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryCls} disabled={busy || (target === "new" && !name.trim())} data-testid="catalog-accept" onClick={accept}>{t("botBuilder.catalog.accept")}</button>
        <button type="button" className={dangerCls} disabled={busy} onClick={() => run(async () => { await platformApi.rejectProposal(proposal.id); onDone(); })}>{t("botBuilder.catalog.reject")}</button>
      </div>
    </div>
  );
}

interface Exchange { question: string; answer: AnalyticsAnswer | null; problem: string | null }

function AskPanel({ overview }: { overview: PlatformOverview }) {
  const published = overview.bots.filter(({ publishedVersion, state }) => publishedVersion !== null && state === "active");
  const [botId, setBotId] = useState(published[0]?.id ?? "");
  const [question, setQuestion] = useState("");
  const [conversation, setConversation] = useState(newConversation);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [busy, setBusy] = useState(false);

  const ask = async (text: string) => {
    const asked = text.trim();
    if (!asked || !botId) return;
    setBusy(true);
    setQuestion("");
    try {
      const answer = await platformApi.ask(botId, asked, conversation);
      setExchanges((current) => [...current, { question: asked, answer, problem: null }]);
    } catch (error) {
      setExchanges((current) => [...current, { question: asked, answer: null, problem: problemOf(error).message }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t("botBuilder.catalog.askTitle")} subtitle={t("botBuilder.catalog.askHint")} testId="catalog-ask"
      actions={<button type="button" className={buttonCls} onClick={() => { setConversation(newConversation()); setExchanges([]); }}>{t("botBuilder.catalog.newConversation")}</button>}>
      {published.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.noPublished")}</p> : <>
        <Field label={t("botBuilder.catalog.bot")}>
          <Select aria-label={t("botBuilder.catalog.bot")} value={botId} onChange={(event) => { setBotId(event.target.value); setConversation(newConversation()); setExchanges([]); }}>
            {published.map((bot) => <option key={bot.id} value={bot.id}>{`${bot.name} · v${bot.publishedVersion}`}</option>)}
          </Select>
        </Field>
        <ol className="flex flex-col gap-2" data-testid="catalog-exchanges">
          {exchanges.map((exchange, index) => (
            <li key={index} className="flex flex-col gap-1 rounded-md bg-app p-2 text-[13px]">
              <p className="font-medium text-ink">{exchange.question}</p>
              <Problem text={exchange.problem} />
              {exchange.answer && <AnalyticsAnswerView admin answer={exchange.answer} onPick={(option) => void ask(`${exchange.question} (${option})`)} />}
            </li>
          ))}
        </ol>
        <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void ask(question); }}>
          <input className={inputCls} value={question} placeholder={t("botBuilder.catalog.askPlaceholder")} aria-label={t("botBuilder.catalog.askTitle")} data-testid="catalog-question"
            onChange={(event) => setQuestion(event.target.value)} />
          <button type="submit" className={primaryCls} disabled={busy || !question.trim()} data-testid="catalog-ask-submit">{t("botBuilder.catalog.ask")}</button>
        </form>
      </>}
    </Panel>
  );
}

function HistoryPanel({ overview }: { overview: PlatformOverview }) {
  const [queries, setQueries] = useState<AnalyticsQueryRecord[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => platformApi.analyticsHistory().then(({ queries: next }) => { setQueries(next); setProblem(null); }, (error) => setProblem(problemOf(error).message)), []);
  useEffect(() => { void load(); }, [load]);
  const botName = (id: string) => overview.bots.find((bot) => bot.id === id)?.name ?? id;
  return (
    <Panel title={t("botBuilder.catalog.historyTitle")} subtitle={t("botBuilder.catalog.historyHint")} testId="catalog-history"
      actions={<button type="button" className={buttonCls} onClick={() => void load()}>{t("botBuilder.common.refresh")}</button>}>
      <Problem text={problem} />
      {queries.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.noHistory")}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-start text-[12px]">
            <thead className="text-ink-secondary">
              <tr>
                <th className={cellCls}>{t("botBuilder.catalog.when")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.bot")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.status")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.how.planner")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.how.catalog")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.how.rows")}</th>
                <th className={cellCls}>{t("botBuilder.catalog.detail")}</th>
              </tr>
            </thead>
            <tbody>
              {queries.map((query) => (
                <tr key={query.id} className="border-t border-hairline">
                  <td className={cellCls}>{new Date(query.createdAt).toLocaleString(formatLocale())}</td>
                  <td className={cellCls}>{botName(query.botId)}</td>
                  <td className={cellCls}><Badge tone={query.status === "answered" ? "good" : query.status === "clarify" ? "warn" : query.status === "unsupported" ? "neutral" : "bad"}>{query.status}</Badge></td>
                  <td className={cellCls}>{query.planner}</td>
                  <td className={cellCls}>{query.mappingSetId ? `${query.mappingSetId} · v${query.semanticVersion}` : "—"}</td>
                  <td className={cellCls}>{query.rows === null ? "—" : t("botBuilder.catalog.how.rowsLine", { rows: query.rows, ms: query.durationMs ?? 0 })}</td>
                  <td className={cn(cellCls, "text-ink-secondary")}>{query.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
