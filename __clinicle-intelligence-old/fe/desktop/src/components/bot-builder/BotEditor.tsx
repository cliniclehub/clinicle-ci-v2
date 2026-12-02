import { useCallback, useEffect, useMemo, useState } from "react";

import {
  BOT_TYPES, CAPABILITY_TYPES, builderCapabilityMode, builderDefaults, defaultCapabilityConfig, type BotCapabilityConfig, type BotType, type BuilderCapabilityMode,
  type BuilderPolicyView, type CapabilityKey, type ConfigVersion, type DelegationScope, type EffectiveAccess,
  type LongTermScope, type PlatformBotDetail, type ValidationIssue,
} from "../../../../../be/ai/shared/agent-platform";
import { formatLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Segmented } from "../SettingsPrimitives";
import { Select } from "../Select";
import { platformApi, problemOf, type PlatformOverview } from "./api";
import { UNAVAILABLE_CAPABILITIES, withoutDocumentKnowledge } from "./knowledge";
import { AudiencePicker, Badge, buttonCls, Checklist, dangerCls, Field, inputCls, Issues, NumberField, Panel, primaryCls, Problem, Toggle } from "./ui";

const TYPE_LABEL: Record<BotType, LocaleKey> = {
  document: "botBuilder.type.document", analytics: "botBuilder.type.analytics", workflow: "botBuilder.type.workflow",
  hybrid: "botBuilder.type.hybrid", orchestrator: "botBuilder.type.orchestrator", custom: "botBuilder.type.custom",
};
const SCOPE_LABEL: Record<LongTermScope, LocaleKey> = { user: "botBuilder.memory.scopeUser", team: "botBuilder.memory.scopeTeam", organization: "botBuilder.memory.scopeOrganization" };
export const CAPABILITY_LABEL: Record<CapabilityKey, LocaleKey> = {
  conversationMemory: "botBuilder.cap.conversation", longTermMemory: "botBuilder.cap.longTerm", rag: "botBuilder.cap.rag", sqlKnowledge: "botBuilder.cap.sqlKnowledge",
  sqlExecution: "botBuilder.cap.sqlExecution", workflowContext: "botBuilder.cap.workflow", episodicMemory: "botBuilder.cap.episodic",
  sharedTaskMemory: "botBuilder.cap.shared", taskExecution: "botBuilder.cap.tasks", delegation: "botBuilder.cap.delegation",
};

export function stateBadge(detail: { state: string | null; publishedVersion: number | null; draftVersion: number | null }) {
  return <span className="flex flex-wrap gap-1">
    {detail.state === "active" && <Badge tone="good">{t("botBuilder.state.published", { version: detail.publishedVersion ?? 0 })}</Badge>}
    {detail.state === "disabled" && <Badge tone="warn">{t("botBuilder.state.disabled")}</Badge>}
    {detail.state === "archived" && <Badge tone="bad">{t("botBuilder.state.archived")}</Badge>}
    {detail.draftVersion !== null && <Badge>{t("botBuilder.state.draft", { version: detail.draftVersion })}</Badge>}
    {detail.state === null && detail.draftVersion === null && <Badge>{t("botBuilder.state.legacy")}</Badge>}
  </span>;
}

export function BotEditor({ botId, overview, onChanged, onOpenAccessMap }: {
  botId: string; overview: PlatformOverview; onChanged: () => void; onOpenAccessMap?: () => void;
}) {
  const [detail, setDetail] = useState<PlatformBotDetail | null>(null);
  const [config, setConfig] = useState<BotCapabilityConfig | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [issues, setIssues] = useState<ValidationIssue[] | null>(null);
  const [versions, setVersions] = useState<ConfigVersion[]>([]);
  const [person, setPerson] = useState("");
  const [access, setAccess] = useState<EffectiveAccess | null>(null);

  const load = useCallback(async () => {
    const [next, history] = await Promise.all([platformApi.bot(botId), platformApi.versions(botId)]);
    setDetail(next);
    setConfig(structuredClone((next.draft ?? next.published)?.config ?? defaultCapabilityConfig("custom")));
    setIssues(next.draft?.issues ?? null);
    setVersions(history.versions.filter((version): version is ConfigVersion => version !== null));
    setDirty(false);
  }, [botId]);

  useEffect(() => {
    setProblem(null);
    setAccess(null);
    load().catch((error) => setProblem(problemOf(error).message));
  }, [load]);

  const act = async (work: () => Promise<PlatformBotDetail | unknown>, after?: (result: unknown) => void) => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await work();
      after?.(result);
      await load();
      onChanged();
    } catch (error) {
      const { message, issues: sent } = problemOf(error);
      setProblem(message);
      if (sent.length) setIssues(sent);
    } finally {
      setBusy(false);
    }
  };

  const edit = (change: (draft: BotCapabilityConfig) => void) => {
    setConfig((current) => {
      if (!current) return current;
      const next = structuredClone(current);
      change(next);
      return next;
    });
    setDirty(true);
  };

  const approvedSets = useMemo(() => overview.mappingSets.filter(({ status, history }) => status === "approved" || history.some(({ action }) => action === "approve")), [overview.mappingSets]);
  const orchestrators = overview.bots.filter((bot) => bot.id !== botId && bot.botType === "orchestrator" && bot.state === "active");
  const delegates = overview.bots.filter((bot) => bot.id !== botId && bot.state === "active");

  if (!detail || !config) return <Panel title={t("botBuilder.editor.loading")}><Problem text={problem} /></Panel>;
  const caps = config.capabilities;
  const policy = overview.builderPolicy;
  const mode = (key: CapabilityKey) => builderCapabilityMode(policy, key);
  const restricted = CAPABILITY_TYPES.filter(({ key }) => caps[key].enabled && mode(key) !== "publish");
  const sqlSets = approvedSets.filter(({ connectorId }) => connectorId === caps.sqlExecution.connectorId);
  const objects = [...new Set(sqlSets.filter(({ id }) => caps.sqlExecution.mappingSetIds.includes(id)).flatMap(({ definition }) => definition.objects.map(({ name }) => name)))];
  const hasPublished = detail.publishedVersion !== null;
  const orchestrator = config.botType === "orchestrator";
  const scope: DelegationScope = caps.delegation.scope ?? "listed";
  const saveDraft = () => platformApi.saveDraft(botId, config, undefined, detail.publishedVersion);

  return (
    <div className="flex flex-col gap-3" data-testid="bot-editor">
      <Panel title={detail.name} subtitle={detail.description || undefined}
        actions={<>
          {stateBadge(detail)}
        </>}>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonCls} disabled={busy || !dirty} data-testid="save-draft"
            onClick={() => act(saveDraft)}>{t("botBuilder.editor.saveDraft")}</button>
          <button type="button" className={buttonCls} disabled={busy} data-testid="validate"
            onClick={() => act(async () => { if (dirty || !detail.draft) await saveDraft(); return platformApi.validate(botId); })}>{t("botBuilder.editor.validate")}</button>
          <button type="button" className={primaryCls} disabled={busy || restricted.length > 0} data-testid="publish"
            onClick={() => act(async () => { if (dirty || !detail.draft) await saveDraft(); return platformApi.publish(botId, detail.publishedVersion); })}>{t("botBuilder.editor.publish")}</button>
          {detail.draft && <button type="button" className={buttonCls} disabled={busy} onClick={() => act(() => platformApi.discardDraft(botId))}>{t("botBuilder.editor.discard")}</button>}
          {!hasPublished && !detail.draft && <button type="button" className={buttonCls} disabled={busy} onClick={() => act(() => platformApi.fromCurrent(botId))}>{t("botBuilder.editor.fromCurrent")}</button>}
          {detail.state === "active" && <button type="button" className={dangerCls} disabled={busy} onClick={() => act(() => platformApi.setState(botId, "disabled"))}>{t("botBuilder.editor.disable")}</button>}
          {detail.state === "disabled" && <button type="button" className={buttonCls} disabled={busy} onClick={() => act(() => platformApi.setState(botId, "active"))}>{t("botBuilder.editor.enable")}</button>}
        </div>
        {dirty && <p className="text-[12px] text-ink-secondary">{t("botBuilder.editor.unsaved")}</p>}
        {restricted.length > 0 && <div className="flex flex-wrap items-center gap-2" data-testid="restricted-capabilities">
          <p className="text-[12px] text-ink-secondary">{t("botBuilder.policy.reviewNote")}</p>
          <button type="button" className={buttonCls} disabled={busy} onClick={() => edit((draft) => {
            for (const { key } of restricted) draft.capabilities[key].enabled = false;
          })}>{t("botBuilder.policy.disableRestricted")}</button>
        </div>}
        <Problem text={problem} />
        <Issues issues={issues} />
        {issues && !issues.some(({ level }) => level === "error") && <p className="text-[12px] text-success" data-testid="valid">{t("botBuilder.editor.valid")}</p>}
      </Panel>

      <Panel title={t("botBuilder.section.basics")}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("botBuilder.basics.type")}>
            <Select aria-label={t("botBuilder.basics.type")} value={config.botType} onChange={(event) => edit((draft) => { draft.botType = event.target.value as BotType; })}>
              {BOT_TYPES.map((type) => <option key={type} value={type}>{t(TYPE_LABEL[type])}</option>)}
            </Select>
          </Field>
          <Field label={t("botBuilder.basics.orchestrator")} hint={t("botBuilder.basics.orchestratorHint")}>
            <Select aria-label={t("botBuilder.basics.orchestrator")} value={config.orchestratorId ?? ""} onChange={(event) => edit((draft) => { draft.orchestratorId = event.target.value || null; })}>
              <option value="">{t("botBuilder.basics.noOrchestrator")}</option>
              {orchestrators.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </Select>
          </Field>
        </div>
        <FieldIssues issues={issues} path="orchestratorId" />
        {orchestrator && (onOpenAccessMap
          ? <button type="button" className="self-start text-[13px] text-accent-text hover:underline focus-visible:underline" data-testid="open-access-map" onClick={onOpenAccessMap}>{t("botBuilder.basics.accessMap")}</button>
          : <p className="text-[13px] text-ink-secondary" data-testid="open-access-map">{t("botBuilder.basics.accessMap")}</p>)}
        <div>
          <button type="button" className={buttonCls} onClick={() => { const access = config.access; setConfig({ ...withoutDocumentKnowledge(builderDefaults(config.botType, policy)), access, orchestratorId: config.orchestratorId }); setDirty(true); }}>
            {t("botBuilder.basics.applyDefaults")}
          </button>
        </div>
      </Panel>

      <Panel title={t("botBuilder.section.memory")} subtitle={t("botBuilder.section.memoryHint")} testId="memory-capabilities">
        <CapabilityBlock mode={mode("conversationMemory")}>
          <Toggle testId="cap-conversation" label={t("botBuilder.cap.conversation")} description={t("botBuilder.cap.conversationHint")} checked={caps.conversationMemory.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.conversationMemory.enabled = enabled; })} />
          {caps.conversationMemory.enabled && <div className="grid gap-3 sm:grid-cols-3">
            <NumberField label={t("botBuilder.memory.recent")} min={1} max={200} value={caps.conversationMemory.recentMessageLimit}
              onChange={(value) => edit((draft) => { draft.capabilities.conversationMemory.recentMessageLimit = value ?? 1; })} />
            <Field label={t("botBuilder.memory.summaries")}>
              <Segmented label={t("botBuilder.memory.summaries")} value={caps.conversationMemory.summaryStrategy}
                options={[{ value: "rolling", label: t("botBuilder.memory.rolling") }, { value: "none", label: t("botBuilder.memory.none") }]}
                onChange={(value) => edit((draft) => { draft.capabilities.conversationMemory.summaryStrategy = value; })} />
            </Field>
            <NumberField nullable label={t("botBuilder.memory.retention")} min={1} max={3650} value={caps.conversationMemory.retentionDays}
              onChange={(value) => edit((draft) => { draft.capabilities.conversationMemory.retentionDays = value; })} />
          </div>}
        </CapabilityBlock>

        <CapabilityBlock mode={mode("longTermMemory")}>
          <Toggle testId="cap-long-term" label={t("botBuilder.cap.longTerm")} description={t("botBuilder.cap.longTermHint")} checked={caps.longTermMemory.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.longTermMemory.enabled = enabled; })} />
          {caps.longTermMemory.enabled && <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("botBuilder.memory.access")}>
              <Segmented label={t("botBuilder.memory.access")} value={caps.longTermMemory.access}
                options={[{ value: "read", label: t("botBuilder.common.read") }, { value: "read_write", label: t("botBuilder.common.readWrite") }]}
                onChange={(value) => edit((draft) => { draft.capabilities.longTermMemory.access = value; })} />
            </Field>
            <Field label={t("botBuilder.memory.scope")}>
              <Checklist label={t("botBuilder.memory.scope")} empty="" value={caps.longTermMemory.scopes}
                items={(["user", "team", "organization"] as const).map((scope) => ({ id: scope, label: t(SCOPE_LABEL[scope]) }))}
                onChange={(ids) => edit((draft) => { draft.capabilities.longTermMemory.scopes = ids as LongTermScope[]; })} />
            </Field>
            <Field label={t("botBuilder.memory.collections")} hint={t("botBuilder.memory.collectionsHint")}>
              <input className={inputCls} value={caps.longTermMemory.collections.join(", ")}
                onChange={(event) => edit((draft) => { draft.capabilities.longTermMemory.collections = event.target.value.split(",").map((part) => part.trim()).filter(Boolean); })} />
            </Field>
            <NumberField nullable label={t("botBuilder.memory.retention")} min={1} max={3650} value={caps.longTermMemory.retentionDays}
              onChange={(value) => edit((draft) => { draft.capabilities.longTermMemory.retentionDays = value; })} />
          </div>}
        </CapabilityBlock>

        {/* No governed knowledge spaces in this version (knowledge.ts): a note instead of V1's RAG controls, and a way to
            turn RAG off in a draft that already has it on. */}
        {mode("rag") !== "hidden" && <div className="flex flex-col gap-2 border-t-[0.5px] border-hairline pt-3 first:border-t-0 first:pt-0" data-testid="rag-unavailable">
          <p className="text-[12px] text-ink-secondary">{t("botBuilder.knowledge.unavailable")}</p>
          {caps.rag.enabled && <div>
            <button type="button" className={buttonCls} data-testid="rag-turn-off" onClick={() => edit((draft) => { withoutDocumentKnowledge(draft); })}>{t("botBuilder.knowledge.turnOff")}</button>
          </div>}
        </div>}

        <CapabilityBlock mode={mode("sqlKnowledge")}>
          <Toggle testId="cap-sql-knowledge" label={t("botBuilder.cap.sqlKnowledge")} description={t("botBuilder.cap.sqlKnowledgeHint")} checked={caps.sqlKnowledge.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.sqlKnowledge.enabled = enabled; })} />
          {caps.sqlKnowledge.enabled && <Field label={t("botBuilder.sql.mappingSets")}>
            <Checklist label={t("botBuilder.sql.mappingSets")} empty={t("botBuilder.sql.noApproved")} value={caps.sqlKnowledge.mappingSetIds}
              items={approvedSets.map((set) => ({ id: set.id, label: set.name, detail: set.definition.domain || undefined }))}
              onChange={(ids) => edit((draft) => { draft.capabilities.sqlKnowledge.mappingSetIds = ids; })} />
          </Field>}
        </CapabilityBlock>

        <CapabilityBlock mode={mode("sqlExecution")}>
          <Toggle testId="cap-sql-execution" label={t("botBuilder.cap.sqlExecution")} description={t("botBuilder.cap.sqlExecutionHint")} checked={caps.sqlExecution.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.sqlExecution.enabled = enabled; })} />
          {caps.sqlExecution.enabled && <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("botBuilder.sql.connection")}>
              <Select aria-label={t("botBuilder.sql.connection")} value={caps.sqlExecution.connectorId ?? ""}
                onChange={(event) => edit((draft) => { draft.capabilities.sqlExecution.connectorId = event.target.value || null; draft.capabilities.sqlExecution.mappingSetIds = []; draft.capabilities.sqlExecution.allowedObjects = []; })}>
                <option value="">{t("botBuilder.sql.chooseConnection")}</option>
                {overview.connectors.filter(({ disabled }) => !disabled).map((connector) => <option key={connector.id} value={connector.id}>{connector.name}</option>)}
              </Select>
            </Field>
            <div className="flex items-end"><Badge tone="good">{t("botBuilder.sql.readOnly")}</Badge></div>
            <Field label={t("botBuilder.sql.mappingSets")}>
              <Checklist label={t("botBuilder.sql.mappingSets")} empty={t("botBuilder.sql.noApprovedForConnection")} value={caps.sqlExecution.mappingSetIds}
                items={sqlSets.map((set) => ({ id: set.id, label: set.name }))}
                onChange={(ids) => edit((draft) => { draft.capabilities.sqlExecution.mappingSetIds = ids; })} />
            </Field>
            <Field label={t("botBuilder.sql.views")}>
              <Checklist label={t("botBuilder.sql.views")} empty={t("botBuilder.sql.noViews")} value={caps.sqlExecution.allowedObjects}
                items={objects.map((name) => ({ id: name, label: name }))}
                onChange={(ids) => edit((draft) => { draft.capabilities.sqlExecution.allowedObjects = ids; })} />
            </Field>
            <NumberField label={t("botBuilder.sql.maxRows")} min={1} max={5000} value={caps.sqlExecution.maxRows}
              onChange={(value) => edit((draft) => { draft.capabilities.sqlExecution.maxRows = value ?? 1; })} />
            <NumberField label={t("botBuilder.sql.timeout")} min={1} max={120} value={Math.round(caps.sqlExecution.timeoutMs / 1000)}
              onChange={(value) => edit((draft) => { draft.capabilities.sqlExecution.timeoutMs = (value ?? 1) * 1000; })} />
          </div>}
        </CapabilityBlock>

        <CapabilityBlock mode={mode("workflowContext")}>
          <Toggle testId="cap-workflow" label={t("botBuilder.cap.workflow")} description={t("botBuilder.cap.workflowHint")} checked={caps.workflowContext.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.workflowContext.enabled = enabled; })} />
          {caps.workflowContext.enabled && <Field label={t("botBuilder.workflow.history")}>
            <Segmented label={t("botBuilder.workflow.history")} value={caps.workflowContext.history}
              options={[{ value: "own", label: t("botBuilder.common.own") }, { value: "team", label: t("botBuilder.common.team") }]}
              onChange={(value) => edit((draft) => { draft.capabilities.workflowContext.history = value; })} />
          </Field>}
        </CapabilityBlock>

        <CapabilityBlock mode={mode("episodicMemory")}>
          <Toggle testId="cap-episodic" label={t("botBuilder.cap.episodic")} description={t("botBuilder.cap.episodicHint")} checked={caps.episodicMemory.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.episodicMemory.enabled = enabled; })} />
          {caps.episodicMemory.enabled && <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t("botBuilder.memory.access")}>
              <Segmented label={t("botBuilder.memory.access")} value={caps.episodicMemory.access}
                options={[{ value: "read", label: t("botBuilder.common.read") }, { value: "read_write", label: t("botBuilder.common.readWrite") }]}
                onChange={(value) => edit((draft) => { draft.capabilities.episodicMemory.access = value; })} />
            </Field>
            <Field label={t("botBuilder.memory.scope")}>
              <Segmented label={t("botBuilder.memory.scope")} value={caps.episodicMemory.scope}
                options={[{ value: "own", label: t("botBuilder.common.own") }, { value: "team", label: t("botBuilder.common.team") }]}
                onChange={(value) => edit((draft) => { draft.capabilities.episodicMemory.scope = value; })} />
            </Field>
            <NumberField nullable label={t("botBuilder.memory.retention")} min={1} max={3650} value={caps.episodicMemory.retentionDays}
              onChange={(value) => edit((draft) => { draft.capabilities.episodicMemory.retentionDays = value; })} />
          </div>}
        </CapabilityBlock>

        <CapabilityBlock mode={mode("sharedTaskMemory")}>
          <Toggle testId="cap-shared" label={t("botBuilder.cap.shared")} description={t("botBuilder.cap.sharedHint")} checked={caps.sharedTaskMemory.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.sharedTaskMemory.enabled = enabled; })} />
          {caps.sharedTaskMemory.enabled && <Field label={t("botBuilder.memory.access")}>
            <Segmented label={t("botBuilder.memory.access")} value={caps.sharedTaskMemory.access}
              options={[{ value: "read", label: t("botBuilder.common.read") }, { value: "read_publish", label: t("botBuilder.shared.readPublish") }]}
              onChange={(value) => edit((draft) => { draft.capabilities.sharedTaskMemory.access = value; })} />
          </Field>}
        </CapabilityBlock>
      </Panel>

      <Panel title={t("botBuilder.section.tools")} subtitle={t("botBuilder.section.toolsHint")}>
        <CapabilityBlock mode={mode("taskExecution")}>
          <Toggle testId="cap-tasks" label={t("botBuilder.cap.tasks")} description={t("botBuilder.cap.tasksHint")} checked={caps.taskExecution.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.taskExecution.enabled = enabled; })} />
          {caps.taskExecution.enabled && <Checklist label={t("botBuilder.cap.tasks")} empty={t("botBuilder.tools.none")} value={caps.taskExecution.toolIds}
            items={overview.tools.map((tool) => ({ id: tool.id, label: tool.name, detail: tool.kind === "webhook" ? tool.url : t("botBuilder.tools.followUp"), disabled: tool.disabled }))}
            onChange={(ids) => edit((draft) => { draft.capabilities.taskExecution.toolIds = ids; })} />}
        </CapabilityBlock>
        <CapabilityBlock mode={mode("delegation")}>
          <Toggle testId="cap-delegation" label={t("botBuilder.cap.delegation")} description={t("botBuilder.cap.delegationHint")} checked={caps.delegation.enabled}
            onChange={(enabled) => edit((draft) => { draft.capabilities.delegation.enabled = enabled; })} />
          {caps.delegation.enabled && (orchestrator || scope === "accessible") && <Field label={t("botBuilder.delegation.scope")}>
            <Segmented label={t("botBuilder.delegation.scope")} value={scope}
              options={[{ value: "accessible", label: t("botBuilder.delegation.accessible") }, { value: "listed", label: t("botBuilder.delegation.listed") }]}
              onChange={(value) => edit((draft) => { draft.capabilities.delegation.scope = value; })} />
          </Field>}
          {caps.delegation.enabled && <FieldIssues issues={issues} path="capabilities.delegation.scope" />}
          {caps.delegation.enabled && (scope === "accessible"
            ? <p className="text-[12px] text-ink-secondary" data-testid="delegation-accessible">{t("botBuilder.delegation.accessibleHint")}</p>
            : <Checklist label={t("botBuilder.cap.delegation")} empty={t("botBuilder.delegation.none")} value={caps.delegation.agentIds}
              items={delegates.map((bot) => ({ id: bot.id, label: bot.name, detail: bot.botType ? t(TYPE_LABEL[bot.botType]) : undefined }))}
              onChange={(ids) => edit((draft) => { draft.capabilities.delegation.agentIds = ids; })} />)}
          {caps.delegation.enabled && scope === "listed" && <FieldIssues issues={issues} path="capabilities.delegation.agentIds" />}
          <FieldIssues issues={issues} path="capabilities.delegation" />
        </CapabilityBlock>
      </Panel>

      <Panel title={t("botBuilder.section.access")} subtitle={t("botBuilder.section.accessHint")} testId="access-control">
        <AudiencePicker label={t("botBuilder.section.access")} value={config.access} teams={overview.teams} people={overview.people}
          onChange={(value) => edit((draft) => { draft.access = value; })} />
      </Panel>

      <Panel title={t("botBuilder.section.preview")} subtitle={t("botBuilder.section.previewHint")} testId="access-preview">
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t("botBuilder.preview.person")}>
            <Select aria-label={t("botBuilder.preview.person")} value={person} onChange={(event) => setPerson(event.target.value)}>
              <option value="">{t("botBuilder.preview.choose")}</option>
              {overview.people.map(({ key, email, name }) => <option key={key} value={email ?? key}>{name}</option>)}
            </Select>
          </Field>
          <button type="button" className={buttonCls} disabled={!person || busy || !hasPublished}
            onClick={() => act(() => platformApi.simulate(botId, person), (result) => setAccess(result as EffectiveAccess))}>{t("botBuilder.preview.check")}</button>
        </div>
        {!hasPublished && <p className="text-[12px] text-ink-secondary">{t("botBuilder.preview.publishFirst")}</p>}
        {access && <AccessView access={access} policy={policy} />}
      </Panel>

      <Panel title={t("botBuilder.section.versions")}>
        {versions.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.versions.none")}</p> : (
          <ul className="flex flex-col gap-1">
            {versions.map((version) => (
              <li key={version.version} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[12px]">
                <span className="min-w-0">
                  <span className="font-medium text-ink">{t("botBuilder.versions.version", { version: version.version })}</span>
                  <span className="text-ink-secondary"> · {version.status} · {version.publishedBy ?? version.createdBy} · {new Date(version.publishedAt ?? version.createdAt).toLocaleString(formatLocale())}</span>
                  {version.note && <span className="block text-ink-secondary">{version.note}</span>}
                </span>
                {version.status === "superseded" && <button type="button" className={buttonCls} disabled={busy || Boolean(detail.draft)}
                  onClick={() => act(() => platformApi.rollback(botId, version.version))}>{t("botBuilder.versions.restore")}</button>}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

function FieldIssues({ issues, path }: { issues: readonly ValidationIssue[] | null; path: string }) {
  const mine = issues?.filter((issue) => issue.path === path) ?? [];
  if (!mine.length) return null;
  return (
    <ul className="flex flex-col gap-1" data-testid={`issues-${path}`}>
      {mine.map((issue, index) => (
        <li key={index} className={issue.level === "error" ? "text-[12px] text-danger" : "text-[12px] text-warning"}>{issue.message}</li>
      ))}
    </ul>
  );
}

function CapabilityBlock({ children, mode }: { children: React.ReactNode; mode: BuilderCapabilityMode }) {
  if (mode === "hidden") return null;
  return <div className="flex flex-col gap-3 border-t-[0.5px] border-hairline pt-3 first:border-t-0 first:pt-0">
    {mode === "review" && <span className="text-[12px] text-ink-secondary">{t("botBuilder.policy.review")}</span>}
    {children}
  </div>;
}

export function AccessView({ access, policy }: { access: EffectiveAccess; policy?: BuilderPolicyView }) {
  return (
    <div className="flex flex-col gap-2 text-[12px]" data-testid="effective-access">
      <div className="flex items-center gap-2">
        <span className="font-medium text-ink">{t("botBuilder.preview.invoke")}</span>
        {access.invoke.allowed ? <Badge tone="good">{t("botBuilder.preview.allowed")}</Badge> : <Badge tone="bad">{access.invoke.reason}</Badge>}
      </div>
      <ul className="grid gap-1 sm:grid-cols-2">
        {(Object.keys(access.capabilities) as CapabilityKey[]).filter((key) => builderCapabilityMode(policy, key) !== "hidden" && !UNAVAILABLE_CAPABILITIES.has(key)).map((key) => {
          const decision = access.capabilities[key];
          return (
            <li key={key} className="flex items-start justify-between gap-2 rounded-md bg-app px-2 py-1">
              <span className="text-ink">{t(CAPABILITY_LABEL[key])}</span>
              <span className={decision.allowed ? "text-success" : "text-ink-secondary"}>{decision.allowed ? decision.detail ?? t("botBuilder.preview.allowed") : decision.reason}</span>
            </li>
          );
        })}
      </ul>
      {access.sqlObjects.length > 0 && <p className="text-ink-secondary">{t("botBuilder.preview.views")}: {access.sqlObjects.join(", ")}</p>}
      <p className="text-ink-secondary">{t("botBuilder.preview.tools")}: <span className="font-mono">{access.runtimeTools.join(", ") || t("botBuilder.preview.noTools")}</span></p>
    </div>
  );
}
