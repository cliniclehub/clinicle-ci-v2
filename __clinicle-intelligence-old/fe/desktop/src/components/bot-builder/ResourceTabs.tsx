import { useEffect, useState } from "react";

import { emptyAudience, GROUP_COLORS, type AccessTeam, type Audience, type GroupColor, type SqlMappingDefinition, type SqlMappingSet } from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import { Segmented } from "../SettingsPrimitives";
import { Select } from "../Select";
import { GroupManagersEditor } from "../ScopedGroups";
import { platformApi, type PlatformOverview } from "./api";
import { RowFilterEditor } from "./RowFilterEditor";
import { areaCls, AudiencePicker, Badge, buttonCls, Checklist, dangerCls, Field, inputCls, Panel, primaryCls, Problem, useRunner } from "./ui";

/** Schema mappings, V1's editor unchanged. Connections are added, tested and turned off in Settings → Databases, so the
 * tab lists them and links there instead of V1's connection form. */
export function SqlTab({ overview, onChanged, onOpenDatabases }: { overview: PlatformOverview; onChanged: () => void; onOpenDatabases?: () => void }) {
  const [run, busy, problem] = useRunner(onChanged);
  const [mapping, setMapping] = useState<SqlMappingSet | "new" | null>(null);

  return (
    <div className="flex flex-col gap-3">
      <Panel title={t("botBuilder.sql.connectionsTitle")} subtitle={t("botBuilder.sql.connectionsManaged")} testId="sql-connections"
        actions={onOpenDatabases && <button type="button" className={buttonCls} data-testid="open-databases" onClick={onOpenDatabases}>{t("botBuilder.sql.openDatabases")}</button>}>
        {overview.connectors.length === 0 ? <p className="text-[12px] text-ink-secondary">{t("botBuilder.catalog.noConnections")}</p> : (
          <ul className="flex flex-col gap-1">
            {overview.connectors.map((item) => (
              <li key={item.id} data-testid={`connector-${item.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[13px]">
                <span className="min-w-0">
                  <span className="font-medium text-ink">{item.name}</span>
                  <span className="text-[12px] text-ink-secondary"> · {item.host}:{item.port}/{item.database} · {item.username}</span>
                  {" "}{item.hasCredential ? <Badge tone="good">{t("botBuilder.sql.credentialStored")}</Badge> : <Badge tone="warn">{t("botBuilder.sql.noCredential")}</Badge>}
                  {item.disabled && <> <Badge tone="warn">{t("botBuilder.state.disabled")}</Badge></>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title={t("botBuilder.sql.mappingTitle")} subtitle={t("botBuilder.sql.mappingHint")}
        actions={<button type="button" className={primaryCls} disabled={!overview.connectors.length} onClick={() => setMapping("new")}>{t("botBuilder.sql.newMapping")}</button>}>
        <Problem text={problem} />
        <ul className="flex flex-col gap-1">
          {overview.mappingSets.map((set) => (
            <li key={set.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[13px]">
              <span className="min-w-0">
                <span className="font-medium text-ink">{set.name}</span>
                <span className="text-[12px] text-ink-secondary"> · v{set.version} · {t("botBuilder.sql.objectCount", { count: set.definition.objects.length })}</span>
                {" "}<Badge tone={set.status === "approved" ? "good" : set.status === "draft" ? "warn" : "neutral"}>{set.status}</Badge>
                {set.approvedBy && <span className="block text-[11px] text-ink-secondary">{t("botBuilder.sql.approvedBy", { who: set.approvedBy })}</span>}
              </span>
              <span className="flex flex-wrap gap-2">
                <button type="button" className={buttonCls} onClick={() => setMapping(set)}>{t("botBuilder.common.edit")}</button>
                {set.status === "draft" && <button type="button" className={primaryCls} disabled={busy} data-testid={`approve-${set.id}`} onClick={() => run(() => platformApi.approveMappingSet(set.id, ""))}>{t("botBuilder.sql.approve")}</button>}
                {set.status === "approved" && <button type="button" className={dangerCls} disabled={busy} onClick={() => run(() => platformApi.retireMappingSet(set.id))}>{t("botBuilder.sql.retire")}</button>}
              </span>
            </li>
          ))}
        </ul>
      </Panel>
      {mapping && <MappingForm key={mapping === "new" ? "new" : mapping.id} overview={overview} set={mapping === "new" ? null : mapping} onDone={() => { setMapping(null); onChanged(); }} />}
    </div>
  );
}

function MappingForm({ overview, set, onDone }: { overview: PlatformOverview; set: SqlMappingSet | null; onDone: () => void }) {
  const [run, busy, problem] = useRunner(() => {});
  const [name, setName] = useState(set?.name ?? "");
  const [connectorId, setConnectorId] = useState(set?.connectorId ?? overview.connectors[0]?.id ?? "");
  const [definition, setDefinition] = useState(JSON.stringify(set?.definition ?? {
    domain: "", objects: [], entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  } satisfies SqlMappingDefinition, null, 2));
  const [audience, setAudience] = useState<Audience>(set?.audience ?? { ...emptyAudience(), everyone: true });
  const [discovered, setDiscovered] = useState<Array<{ name: string; type: string; columns: Array<{ name: string; type: string }> }>>([]);
  const [picked, setPicked] = useState<string[]>([]);
  // A row filter maps departments and clinic roles; off a clinic, or without the right to read them, the lists stay empty.
  const [keys, setKeys] = useState<{ departments: string[]; roles: Array<{ id: string; name: string }> }>({ departments: [], roles: [] });
  useEffect(() => {
    let live = true;
    void Promise.allSettled([platformApi.sections(), platformApi.clinicRoles()]).then(([sections, roles]) => {
      if (live) setKeys({ departments: sections.status === "fulfilled" ? sections.value.sections ?? [] : [],
        roles: roles.status === "fulfilled" ? (roles.value.roles ?? []).filter(({ kind }) => kind === "clinic").map(({ id, name }) => ({ id, name })) : [] });
    });
    return () => { live = false; };
  }, []);

  const addPicked = () => {
    try {
      const current = JSON.parse(definition) as SqlMappingDefinition;
      const names = new Set(current.objects.map(({ name: objectName }) => objectName.toLowerCase()));
      for (const object of discovered.filter(({ name: objectName }) => picked.includes(objectName) && !names.has(objectName.toLowerCase()))) {
        current.objects.push({ name: object.name, description: "", columns: object.columns.map(({ name: column, type }) => ({ name: column, description: "", type })) });
      }
      setDefinition(JSON.stringify(current, null, 2));
      setPicked([]);
    } catch {
      setDefinition(definition);
    }
  };

  return (
    <Panel title={set ? t("botBuilder.sql.editMapping", { name: set.name }) : t("botBuilder.sql.newMapping")} subtitle={t("botBuilder.sql.mappingFormHint")} testId="mapping-form">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("botBuilder.common.name")}><input className={inputCls} value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label={t("botBuilder.sql.connection")}>
          <Select aria-label={t("botBuilder.sql.connection")} value={connectorId} onChange={(event) => setConnectorId(event.target.value)}>
            {overview.connectors.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </Field>
      </div>
      <div className="flex flex-col gap-2">
        <button type="button" className={buttonCls} disabled={busy || !connectorId} onClick={() => run(async () => setDiscovered((await platformApi.discover(connectorId)).objects))}>{t("botBuilder.sql.discover")}</button>
        {discovered.length > 0 && <>
          <Checklist label={t("botBuilder.sql.discovered")} empty="" value={picked} onChange={setPicked}
            items={discovered.map((object) => ({ id: object.name, label: object.name, detail: `${object.type} · ${object.columns.map(({ name: column }) => column).join(", ")}` }))} />
          <button type="button" className={buttonCls} disabled={!picked.length} onClick={addPicked}>{t("botBuilder.sql.addObjects")}</button>
        </>}
      </div>
      <Field label={t("botBuilder.sql.definition")} hint={t("botBuilder.sql.definitionHint")}>
        <textarea className={areaCls} rows={14} spellCheck={false} value={definition} onChange={(event) => setDefinition(event.target.value)} data-testid="mapping-definition" />
      </Field>
      <RowFilterEditor definition={definition} onChange={setDefinition} departments={keys.departments} roles={keys.roles} />
      <Field label={t("botBuilder.spaces.audience")}>
        <AudiencePicker label={t("botBuilder.spaces.audience")} value={audience} onChange={setAudience} teams={overview.teams} people={overview.people} />
      </Field>
      <Problem text={problem} />
      <div className="flex gap-2">
        <button type="button" className={primaryCls} disabled={busy || !name.trim() || !connectorId}
          onClick={() => run(async () => {
            let parsed: unknown;
            try { parsed = JSON.parse(definition); } catch { throw new Error(t("botBuilder.sql.badJson")); }
            await platformApi.saveMappingSet({ connectorId, name, definition: parsed, audience }, set?.id);
          }).then((ok) => { if (ok) onDone(); })}>{t("botBuilder.sql.saveDraft")}</button>
        <button type="button" className={buttonCls} onClick={onDone}>{t("botBuilder.common.cancel")}</button>
      </div>
    </Panel>
  );
}

export function ToolsTab({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [run, busy, problem] = useRunner(onChanged);
  const [tool, setTool] = useState({ name: "", description: "", kind: "follow_up" as "follow_up" | "webhook", url: "", signingSecret: "" });
  return (
    <Panel title={t("botBuilder.tools.title")} subtitle={t("botBuilder.tools.hint")}>
      <ul className="flex flex-col gap-1">
        {overview.tools.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[13px]">
            <span className="min-w-0">
              <span className="font-medium text-ink">{item.name}</span>
              <span className="text-[12px] text-ink-secondary"> · {item.kind === "webhook" ? item.url : t("botBuilder.tools.followUp")}</span>
              {item.disabled && <> <Badge tone="warn">{t("botBuilder.state.disabled")}</Badge></>}
            </span>
            <button type="button" className={item.disabled ? buttonCls : dangerCls} disabled={busy} onClick={() => run(() => platformApi.setToolDisabled(item.id, !item.disabled))}>{item.disabled ? t("botBuilder.editor.enable") : t("botBuilder.editor.disable")}</button>
          </li>
        ))}
      </ul>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("botBuilder.common.name")}><input className={inputCls} value={tool.name} onChange={(event) => setTool({ ...tool, name: event.target.value })} /></Field>
        <Field label={t("botBuilder.tools.kind")}>
          <Segmented label={t("botBuilder.tools.kind")} value={tool.kind} onChange={(kind) => setTool({ ...tool, kind })}
            options={[{ value: "follow_up", label: t("botBuilder.tools.followUp") }, { value: "webhook", label: t("botBuilder.tools.webhook") }]} />
        </Field>
        <Field label={t("botBuilder.common.description")}><input className={inputCls} value={tool.description} onChange={(event) => setTool({ ...tool, description: event.target.value })} /></Field>
        {tool.kind === "webhook" && <>
          <Field label={t("botBuilder.tools.url")} hint={t("botBuilder.tools.urlHint")}><input className={inputCls} value={tool.url} onChange={(event) => setTool({ ...tool, url: event.target.value })} /></Field>
          <Field label={t("botBuilder.tools.secret")} hint={t("botBuilder.tools.secretHint")}><input type="password" autoComplete="new-password" className={inputCls} value={tool.signingSecret} onChange={(event) => setTool({ ...tool, signingSecret: event.target.value })} /></Field>
        </>}
      </div>
      <Problem text={problem} />
      <div>
        <button type="button" className={primaryCls} disabled={busy || !tool.name.trim()} onClick={() => run(async () => {
          await platformApi.saveTool({ name: tool.name, description: tool.description, kind: tool.kind, ...(tool.kind === "webhook" ? { url: tool.url } : {}), ...(tool.signingSecret ? { signingSecret: tool.signingSecret } : {}) });
          setTool({ name: "", description: "", kind: "follow_up", url: "", signingSecret: "" });
        })}>{t("botBuilder.tools.add")}</button>
      </div>
    </Panel>
  );
}

type TeamDraft = { name: string; members: string; description: string; color: GroupColor | null };
const emptyTeam: TeamDraft = { name: "", members: "", description: "", color: null };
const isGroupColor = (value: string): value is GroupColor => (GROUP_COLORS as readonly string[]).includes(value);

function Swatch({ color }: { color: GroupColor }) {
  return <span aria-hidden data-swatch={color} className="inline-block size-3 shrink-0 rounded-full" style={{ background: `var(--identity-${color})` }} />;
}

export function TeamsTab({ overview, onChanged }: { overview: PlatformOverview; onChanged: () => void }) {
  const [run, busy, problem] = useRunner(onChanged);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<TeamDraft>(emptyTeam);
  const edit = (change: Partial<TeamDraft>) => setDraft((current) => ({ ...current, ...change }));
  const reset = () => { setEditing(null); setDraft(emptyTeam); };
  const open = (team: AccessTeam) => {
    setEditing(team.id);
    setDraft({ name: team.name, members: team.members.join(", "), description: team.description, color: team.color });
  };
  const known = overview.people.flatMap(({ email }) => email ? [email] : []);
  return (
    <Panel title={t("botBuilder.teams.title")} subtitle={t("botBuilder.teams.hint")}>
      <ul className="flex flex-col gap-1">
        {overview.teams.map((team) => (
          <li key={team.id} data-testid={`team-${team.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-app px-2 py-1.5 text-[13px]">
            <span className="flex min-w-0 items-start gap-2">
              {team.color && <span className="pt-1"><Swatch color={team.color} /></span>}
              <span className="min-w-0">
                <span className="font-medium text-ink">{team.name}</span>
                {team.description && <span className="block text-[12px] text-ink">{team.description}</span>}
                <span className="block text-[12px] text-ink-secondary">{team.members.join(", ") || t("botBuilder.teams.noMembers")}</span>
              </span>
            </span>
            <span className="flex gap-2">
              <button type="button" className={buttonCls} onClick={() => open(team)}>{t("botBuilder.common.edit")}</button>
              <button type="button" className={dangerCls} disabled={busy} onClick={() => run(() => platformApi.archiveTeam(team.id))}>{t("botBuilder.common.archive")}</button>
            </span>
          </li>
        ))}
      </ul>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("botBuilder.common.name")}><input className={inputCls} data-testid="team-name" value={draft.name} onChange={(event) => edit({ name: event.target.value })} /></Field>
        <Field label={t("botBuilder.teams.color")}>
          <span className="flex items-center gap-2">
            <Select aria-label={t("botBuilder.teams.color")} data-testid="team-color" className="flex-1" value={draft.color ?? ""}
              onChange={(event) => edit({ color: isGroupColor(event.target.value) ? event.target.value : null })}>
              <option value="">{t("botBuilder.teams.noColor")}</option>
              {GROUP_COLORS.map((color) => <option key={color} value={color}>{t(`botBuilder.teams.colors.${color}`)}</option>)}
            </Select>
            {draft.color && <Swatch color={draft.color} />}
          </span>
        </Field>
        <Field label={t("botBuilder.common.description")} hint={t("botBuilder.teams.descriptionHint")}>
          <input className={inputCls} data-testid="team-description" maxLength={500} value={draft.description} onChange={(event) => edit({ description: event.target.value })} />
        </Field>
        <Field label={t("botBuilder.teams.members")} hint={known.length ? t("botBuilder.teams.known", { people: known.join(", ") }) : t("botBuilder.teams.membersHint")}>
          <input className={inputCls} data-testid="team-members" value={draft.members} onChange={(event) => edit({ members: event.target.value })} placeholder="alice@example.com, bob@example.com" />
        </Field>
      </div>
      <Problem text={problem} />
      <div className="flex gap-2">
        <button type="button" className={primaryCls} disabled={busy || !draft.name.trim()} onClick={() => run(async () => {
          await platformApi.saveTeam({
            name: draft.name, members: draft.members.split(/[,\s]+/u).map((entry) => entry.trim()).filter(Boolean), description: draft.description.trim(), color: draft.color,
          }, editing ?? undefined);
          reset();
        })}>{editing ? t("botBuilder.common.save") : t("botBuilder.teams.add")}</button>
        {editing && <button type="button" className={buttonCls} onClick={reset}>{t("botBuilder.common.cancel")}</button>}
      </div>
      {editing && <GroupManagersEditor key={editing} teamId={editing} busy={busy} />}
    </Panel>
  );
}
