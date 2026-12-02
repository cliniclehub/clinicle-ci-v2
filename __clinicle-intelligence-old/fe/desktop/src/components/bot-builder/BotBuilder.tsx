import { useCallback, useEffect, useState } from "react";

import { BOT_TYPES, builderDefaults, sqlAgentTemplateAvailable, type BotType, type BuilderPolicyView } from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { cn } from "@/lib/cn";
import { Select } from "../Select";
import { AuditTab, RunsTab } from "./ActivityTabs";
import { platformApi, problemOf, type PlatformOverview } from "./api";
import { BotEditor, stateBadge } from "./BotEditor";
import { BuilderPolicyTab, BuilderTemplatesTab } from "./BuilderPolicyTab";
import { DataCatalogTab } from "./DataCatalogTab";
import { withoutDocumentKnowledge } from "./knowledge";
import { SqlTab, TeamsTab, ToolsTab } from "./ResourceTabs";
import { SemanticTab } from "./SemanticTab";
import { buttonCls, Field, inputCls, Panel, primaryCls, Problem } from "./ui";

// V1's Knowledge tab is left out: this version has no governed knowledge spaces (knowledge.ts).
const TABS = ["bots", "sql", "catalog", "meaning", "tools", "teams", "runs", "audit", "templates", "policy"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, LocaleKey> = {
  bots: "botBuilder.tab.bots", sql: "botBuilder.tab.sql", catalog: "botBuilder.tab.catalog", meaning: "botBuilder.tab.meaning", tools: "botBuilder.tab.tools",
  teams: "botBuilder.tab.teams", runs: "botBuilder.tab.runs", audit: "botBuilder.tab.audit", policy: "botBuilder.policy.title",
  templates: "botBuilder.templates.title",
};
const TYPE_LABEL: Record<BotType, LocaleKey> = {
  document: "botBuilder.type.document", analytics: "botBuilder.type.analytics", workflow: "botBuilder.type.workflow",
  hybrid: "botBuilder.type.hybrid", orchestrator: "botBuilder.type.orchestrator", custom: "botBuilder.type.custom",
};

/** Settings → Bot Builder, or with `botId` the one bot's editor (its Capabilities section). Connections are kept in
 * Settings → Databases: `onOpenDatabases` opens it from the SQL Server tab. */
export function BotBuilder({ botId: only, onOpenDatabases }: { botId?: string; onOpenDatabases?: () => void }) {
  const admin = useOwnerOrAdmin();
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [selectedTab, setTab] = useState<Tab>("bots");
  const [selected, setSelected] = useState<string | null>(only ?? null);

  const refresh = useCallback(() => {
    platformApi.overview().then((next) => { setOverview(next); setProblem(null); }, (error) => setProblem(problemOf(error).message));
  }, []);
  useEffect(() => { if (admin) refresh(); }, [admin, refresh]);

  if (admin === false) return <Panel title={t("botBuilder.title")}><p className="text-[13px] text-ink-secondary">{t("botBuilder.adminOnly")}</p></Panel>;
  if (!overview) return <Panel title={t("botBuilder.title")}><Problem text={problem} />{!problem && <p className="text-[13px] text-ink-secondary">{t("botBuilder.editor.loading")}</p>}</Panel>;
  if (only) return <BotEditor botId={only} overview={overview} onChanged={refresh} />;
  const policy = overview.builderPolicy;
  const tabs = TABS.filter((id) => (id !== "policy" || policy?.canManage) && (id !== "templates" || policy?.canManageTemplates));
  const tab = tabs.includes(selectedTab) ? selectedTab : "bots";

  return (
    <div className="flex flex-col gap-3" data-testid="bot-builder">
      <div role="tablist" aria-label={t("botBuilder.title")} className="flex flex-wrap gap-1">
        {tabs.map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} data-testid={`tab-${id}`} onClick={() => setTab(id)}
            className={cn("h-8 rounded-full px-3 text-[13px]", tab === id ? "bg-accent font-medium text-white" : "bg-control text-ink hover:bg-raised-hover")}>
            {t(TAB_LABEL[id])}
          </button>
        ))}
      </div>
      <Problem text={problem} />
      {tab === "bots" && <BotsTab overview={overview} selected={selected} onSelect={setSelected} onChanged={refresh} />}
      {tab === "sql" && <SqlTab overview={overview} onChanged={refresh} onOpenDatabases={onOpenDatabases} />}
      {tab === "catalog" && <DataCatalogTab overview={overview} onChanged={refresh} />}
      {tab === "meaning" && <SemanticTab overview={overview} onChanged={refresh} />}
      {tab === "tools" && <ToolsTab overview={overview} onChanged={refresh} />}
      {tab === "teams" && <TeamsTab overview={overview} onChanged={refresh} />}
      {tab === "runs" && <RunsTab />}
      {tab === "audit" && <AuditTab />}
      {tab === "templates" && policy?.canManageTemplates && <BuilderTemplatesTab key={policy.revision} policy={policy} onSaved={refresh} />}
      {tab === "policy" && policy?.canManage && <BuilderPolicyTab key={policy.revision} policy={policy} onSaved={refresh} />}
    </div>
  );
}

function BotsTab({ overview, selected, onSelect, onChanged }: { overview: PlatformOverview; selected: string | null; onSelect: (id: string | null) => void; onChanged: () => void }) {
  const [creating, setCreating] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <Panel title={t("botBuilder.bots.title")} subtitle={t("botBuilder.bots.hint")}
        actions={<button type="button" className={primaryCls} data-testid="create-bot" onClick={() => setCreating(true)}>{t("botBuilder.bots.create")}</button>}>
        {creating && <CreateBotForm policy={overview.builderPolicy} onCancel={() => setCreating(false)} onCreated={(id) => { setCreating(false); onChanged(); onSelect(id); }} />}
        <ul className="flex flex-col gap-1" data-testid="bot-list">
          {overview.bots.map((bot) => (
            <li key={bot.id}>
              <button type="button" onClick={() => onSelect(selected === bot.id ? null : bot.id)} aria-expanded={selected === bot.id}
                className={cn("flex w-full flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-[13px] hover:bg-ink/[0.04]", selected === bot.id ? "bg-ink/[0.06]" : "bg-app")}>
                <span className="min-w-0">
                  <span className="font-medium text-ink">{bot.name}</span>
                  <span className="text-[12px] text-ink-secondary"> · {bot.botType ? t(TYPE_LABEL[bot.botType]) : t("botBuilder.bots.notConfigured")}</span>
                </span>
                {stateBadge(bot)}
              </button>
            </li>
          ))}
        </ul>
      </Panel>
      {selected && overview.bots.some(({ id }) => id === selected) && <BotEditor key={selected} botId={selected} overview={overview} onChanged={onChanged} />}
    </div>
  );
}

function CreateBotForm({ policy, onCancel, onCreated }: { policy?: BuilderPolicyView; onCancel: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<BotType>("document");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const create = async (sqlAgent = false) => {
    setBusy(true);
    setProblem(null);
    try {
      const { bot } = sqlAgent
        ? await platformApi.createSqlAgentDraft(name.trim() || t("sqlAgent.title"), description.trim() || t("botBuilder.templates.draftDescription"))
        : await platformApi.createBot(name.trim(), description.trim());
      if (!sqlAgent) await platformApi.saveDraft(bot.id, withoutDocumentKnowledge(builderDefaults(type, policy)), t("botBuilder.bots.createdNote"));
      onCreated(bot.id);
    } catch (error) {
      setProblem(problemOf(error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-app p-3" data-testid="create-bot-form">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t("botBuilder.common.name")}><input className={inputCls} value={name} onChange={(event) => setName(event.target.value)} data-testid="new-bot-name" /></Field>
        <Field label={t("botBuilder.common.description")}><input className={inputCls} value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
        <Field label={t("botBuilder.basics.type")}>
          <Select aria-label={t("botBuilder.basics.type")} value={type} onChange={(event) => setType(event.target.value as BotType)}>
            {BOT_TYPES.map((value) => <option key={value} value={value}>{t(TYPE_LABEL[value])}</option>)}
          </Select>
        </Field>
      </div>
      <Problem text={problem} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryCls} disabled={busy || !name.trim()} onClick={() => void create()} data-testid="create-bot-submit">{t("botBuilder.bots.createSubmit")}</button>
        {sqlAgentTemplateAvailable(policy) && <button type="button" className={buttonCls} disabled={busy}
          onClick={() => void create(true)} data-testid="create-sql-agent">{t("botBuilder.templates.createDraft")}</button>}
        <button type="button" className={buttonCls} disabled={busy} onClick={onCancel}>{t("botBuilder.common.cancel")}</button>
      </div>
    </div>
  );
}
