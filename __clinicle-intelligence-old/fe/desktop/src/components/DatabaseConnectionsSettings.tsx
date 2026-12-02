import { useCallback, useEffect, useState } from "react";
import { Check, Database, Minus, TriangleAlert, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { KEY_FIELD } from "./keys/KeyRow";
import { SettingsGroup, Switch } from "./SettingsPrimitives";
import { OrdinaryWordNote } from "./OrdinaryWordNote";

/** One saved connection, as routes/sqlserver-connections.ts answers it: never a password. */
export interface DatabaseConnection {
  id: string;
  name: string;
  displayName: string;
  server: string;
  port: number;
  database: string;
  user: string;
  hasPassword: boolean;
  encrypt: boolean;
  trustServerCertificate: boolean;
  maxRows: number;
  timeoutSeconds: number;
  disabled: boolean;
  /** Absent from a server that predates tiers: shown as no badge, edited as General. */
  tier?: Tier;
  usedBy: { mappingSets: number; snapshots: number; bots: number };
}
export type Tier = "general" | "finance" | "restricted";
const TIERS = ["general", "finance", "restricted"] as const satisfies readonly Tier[];
type CheckId = "network" | "login" | "tls" | "database" | "metadata" | "read_only" | "approved_views" | "query";
type CheckStatus = "pass" | "warn" | "fail" | "skip";
interface ConnectionCheck { id: CheckId; status: CheckStatus; detail: string }
type Checked = { ok: boolean; checks: ConnectionCheck[] } | { error: string };
type Schema = { ok: true; total: number; views: number; objects: Array<{ name: string; type: "view" | "table"; columns: Array<{ name: string; type: string }> }> }
  | { ok: false; error: string };
interface Draft {
  name: string; displayName: string; server: string; port: string; database: string; user: string; password: string;
  maxRows: string; timeout: string; encrypt: boolean; trust: boolean;
  /** Undefined while editing a connection the server sent no tier for: a save then leaves the tier out. */
  tier?: Tier;
}

const BASE = "/api/sqlserver-connections";
const EMPTY: Draft = { name: "", displayName: "", server: "", port: "1433", database: "", user: "", password: "", maxRows: "500", timeout: "30", encrypt: true, trust: false, tier: "general" };
const INPUT = cn(KEY_FIELD, "font-sans");
const ROW = "flex min-w-0 flex-col gap-2 px-4 py-3";
const LIST = "flex flex-col divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card";
const OBJECTS_SHOWN = 12;
const STATUS_ICON: Record<CheckStatus, { icon: typeof Check; tone: string }> = {
  pass: { icon: Check, tone: "text-success" },
  warn: { icon: TriangleAlert, tone: "text-warning" },
  fail: { icon: X, tone: "text-danger" },
  skip: { icon: Minus, tone: "text-ink-tertiary" },
};
const reason = (cause: unknown) => (cause instanceof Error ? cause.message : t("databases.failed"));
const path = (name: string, verb?: string) => `${BASE}/${encodeURIComponent(name)}${verb ? `/${verb}` : ""}`;
const whole = (text: string, min: number, max: number) => { const value = Number(text); return Number.isInteger(value) && value >= min && value <= max ? value : null; };

/** What an agent is told to load: the saved name, never a host or a password. */
export const sourceFor = (name: string) => `sqlserver://${name}`;

/** Settings → Databases: the one list of SQL Server and Azure SQL connections. Settings → Bot Builder grants them to
 * bots; a password is sent once, kept in the Vault on the server, and never shown again (routes/sqlserver-connections.ts). */
export function DatabaseConnectionsSettings() {
  const [connections, setConnections] = useState<DatabaseConnection[] | null>(null);
  const [notMigrated, setNotMigrated] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Checked>>({});
  const [schemas, setSchemas] = useState<Record<string, Schema>>({});
  const [removing, setRemoving] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const body = await api<{ connections: DatabaseConnection[]; notMigrated?: string[] }>(BASE, { signal });
    if (signal?.aborted) return;
    setConnections(body.connections);
    setNotMigrated(body.notMigrated ?? []);
  }, []);

  useEffect(() => {
    const cancel = new AbortController();
    void load(cancel.signal).catch((cause: unknown) => { if (!cancel.signal.aborted) setError(reason(cause)); });
    return () => cancel.abort();
  }, [load]);

  const forget = (name: string) => {
    setChecks(({ [name]: _gone, ...rest }) => rest);
    setSchemas(({ [name]: _gone, ...rest }) => rest);
  };
  const startAdd = () => { setDraft({ ...EMPTY }); setEditing(null); setFormError(""); };
  const startEdit = (connection: DatabaseConnection) => {
    setDraft({
      name: connection.name, displayName: connection.displayName === connection.name ? "" : connection.displayName, server: connection.server,
      port: String(connection.port), database: connection.database, user: connection.user, password: "", maxRows: String(connection.maxRows),
      timeout: String(connection.timeoutSeconds), encrypt: connection.encrypt, trust: connection.trustServerCertificate, tier: connection.tier,
    });
    setEditing(connection.name);
    setFormError("");
  };
  const close = () => { setDraft(null); setEditing(null); setFormError(""); };

  const test = async (name: string) => {
    setBusy(`checks:${name}`);
    try {
      const result = await api<Checked>(path(name, "checks"), { method: "POST", body: "{}" });
      setChecks((all) => ({ ...all, [name]: result }));
    } catch (cause) {
      setChecks((all) => ({ ...all, [name]: { error: reason(cause) } }));
    } finally {
      setBusy(null);
    }
  };

  const readSchema = async (name: string) => {
    setBusy(`schema:${name}`);
    try {
      const result = await api<Schema>(path(name, "schema"), { method: "POST", body: "{}" });
      setSchemas((all) => ({ ...all, [name]: result }));
    } catch (cause) {
      setSchemas((all) => ({ ...all, [name]: { ok: false, error: reason(cause) } }));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!draft) return;
    const port = whole(draft.port || "1433", 1, 65_535);
    const maxRows = whole(draft.maxRows, 1, 5000);
    const timeoutSeconds = whole(draft.timeout, 1, 120);
    if (port === null) { setFormError(t("databases.form.portInvalid")); return; }
    if (maxRows === null) { setFormError(t("databases.form.maxRowsInvalid")); return; }
    if (timeoutSeconds === null) { setFormError(t("databases.form.timeoutInvalid")); return; }
    setBusy("save");
    setFormError("");
    try {
      const name = editing ?? draft.name.trim().toLowerCase();
      const body = {
        ...(editing ? {} : { name }), displayName: draft.displayName.trim(), server: draft.server.trim(), port, database: draft.database.trim(), user: draft.user.trim(),
        ...(draft.password ? { password: draft.password } : {}), encrypt: draft.encrypt, trustServerCertificate: draft.trust, maxRows, timeoutSeconds, ...(draft.tier ? { tier: draft.tier } : {}),
      };
      const saved = await api<{ connection: DatabaseConnection }>(editing ? path(editing) : BASE, { method: editing ? "PUT" : "POST", body: JSON.stringify(body) });
      close();
      forget(saved.connection.name);
      await load();
      // A fresh save is checked straight away: the person sees at once whether the login and firewall let it in.
      void test(saved.connection.name);
    } catch (cause) {
      setFormError(reason(cause));
    } finally {
      setBusy((current) => (current === "save" ? null : current));
    }
  };

  const toggle = async (connection: DatabaseConnection) => {
    setBusy(`toggle:${connection.name}`);
    try {
      await api(path(connection.name, connection.disabled ? "enable" : "disable"), { method: "POST", body: "{}" });
      forget(connection.name);
      await load();
    } catch (cause) {
      setError(reason(cause));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (name: string) => {
    setBusy(`remove:${name}`);
    try {
      await api(path(name), { method: "DELETE" });
      setRemoving(null);
      forget(name);
      if (editing === name) close();
      await load();
    } catch (cause) {
      setRemoving(null);
      setError(reason(cause));
    } finally {
      setBusy(null);
    }
  };

  const field = (key: "name" | "displayName" | "server" | "port" | "database" | "user" | "password" | "maxRows" | "timeout", label: string,
    extra: { type?: string; placeholder?: string; inputMode?: "numeric"; disabled?: boolean; ltr?: boolean } = {}) => (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] leading-4 text-ink-secondary">{label}</span>
      <input value={draft![key]} onChange={(event) => setDraft((current) => current && { ...current, [key]: event.target.value })}
        type={extra.type ?? "text"} placeholder={extra.placeholder} inputMode={extra.inputMode} dir={extra.ltr === false ? undefined : "ltr"}
        autoComplete={extra.type === "password" ? "new-password" : "off"} spellCheck={false} disabled={busy !== null || extra.disabled}
        data-database-field={key} className={INPUT} />
    </label>
  );
  const toggleRow = (key: "encrypt" | "trust", label: string, hint: string) => (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[13px] text-ink">{label}</p>
        <p className="text-[12px] leading-4 text-ink-secondary">{hint}</p>
      </div>
      <Switch checked={draft![key]} aria-label={label} disabled={busy !== null} data-database-switch={key}
        onClick={() => setDraft((current) => current && { ...current, [key]: !current[key] })} />
    </div>
  );

  const ready = draft && draft.name.trim() && draft.server.trim() && draft.database.trim() && draft.user.trim() && (editing || draft.password);

  return (
    <SettingsGroup label={t("databases.sqlServer.title")} block="sql-server" description={t("databases.sqlServer.description")}
      actions={!draft && <button type="button" className="ui-button" onClick={startAdd} disabled={busy !== null}>{t("databases.add")}</button>}>
      <div className="flex min-w-0 flex-col gap-3" data-database-connections="">
        {error && <p role="alert" className="ps-4 text-[13px] text-danger">{error}</p>}
        {notMigrated.length > 0 && <p role="alert" className="ps-4 text-[13px] text-danger">{t("databases.notMigrated", { names: notMigrated.join(", ") })}</p>}
        {connections === null ? (!error && <p role="status" className="ps-4 text-[13px] text-ink-secondary">{t("databases.loading")}</p>)
          : connections.length === 0 && !draft ? <p className="ps-4 text-[13px] leading-relaxed text-ink-secondary">{t("databases.empty")}</p>
            : connections.length > 0 && (
              <div className={LIST}>
                {connections.map((connection) => {
                  const checked = checks[connection.name];
                  const schema = schemas[connection.name];
                  const inUse = connection.usedBy.mappingSets + connection.usedBy.snapshots + connection.usedBy.bots > 0;
                  const facts = [
                    t("databases.summary", { rows: connection.maxRows, seconds: connection.timeoutSeconds }),
                    connection.encrypt ? t("databases.encrypted") : t("databases.notEncrypted"),
                    ...(connection.encrypt && connection.trustServerCertificate ? [t("databases.trusted")] : []),
                  ];
                  return (
                    <div key={connection.name} className={ROW} data-database-connection={connection.name} data-disabled={connection.disabled || undefined}>
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <Database aria-hidden className={cn("size-4 shrink-0", connection.disabled ? "text-ink-tertiary" : "text-ink-secondary")} />
                        <div className="min-w-0 flex-1">
                          <p className="flex min-w-0 items-center gap-2">
                            <bdi className={cn("truncate text-[14px]", connection.disabled ? "text-ink-secondary" : "text-ink")}>{connection.displayName}</bdi>
                            {connection.tier && <span data-database-tier-badge={connection.tier}
                              className={cn("shrink-0 rounded px-1.5 text-[11px] leading-4", connection.tier === "general" ? "bg-inset text-ink-secondary" : "bg-warning/15 text-warning")}>{t(`databases.tier.${connection.tier}`)}</span>}
                            {connection.disabled && <span className="rounded bg-inset px-1.5 text-[11px] leading-4 text-ink-secondary">{t("databases.off")}</span>}
                            {!connection.hasPassword && <span className="rounded bg-danger/15 px-1.5 text-[11px] leading-4 text-danger">{t("databases.noPassword")}</span>}
                          </p>
                          <p dir="ltr" className="truncate text-start text-[12px] text-ink-secondary">{connection.user} @ {connection.server}:{connection.port} / {connection.database}</p>
                          <p className="text-[12px] leading-4 text-ink-secondary">
                            <code dir="ltr" className="rounded bg-inset px-1 font-mono text-ink">{sourceFor(connection.name)}</code> · {facts.join(" · ")}
                          </p>
                        </div>
                        {removing === connection.name ? <div className="flex gap-2">
                          <button type="button" className="ui-button text-danger" disabled={busy !== null} onClick={() => void remove(connection.name)}>{t("databases.removeConfirm")}</button>
                          <button type="button" className="ui-button" disabled={busy !== null} onClick={() => setRemoving(null)}>{t("common.cancel")}</button>
                        </div> : <div className="flex flex-wrap gap-2">
                          {!connection.disabled && <>
                            <button type="button" className="ui-button" disabled={busy !== null} onClick={() => void test(connection.name)}>
                              {busy === `checks:${connection.name}` ? t("databases.testing") : t("databases.test")}
                            </button>
                            <button type="button" className="ui-button" disabled={busy !== null} onClick={() => void readSchema(connection.name)}>
                              {busy === `schema:${connection.name}` ? t("databases.readingSchema") : t("databases.readSchema")}
                            </button>
                          </>}
                          <button type="button" className="ui-button" disabled={busy !== null} onClick={() => startEdit(connection)}>{t("databases.edit")}</button>
                          <button type="button" className="ui-button" disabled={busy !== null} onClick={() => void toggle(connection)}>
                            {connection.disabled ? t("databases.turnOn") : t("databases.turnOff")}
                          </button>
                          {!inUse && <button type="button" className="ui-button hover:text-danger" disabled={busy !== null} onClick={() => setRemoving(connection.name)}>{t("databases.remove")}</button>}
                        </div>}
                      </div>
                      {connection.disabled && <p className="text-[12px] leading-4 text-ink-secondary" data-database-note="off">{t("databases.offHint")}</p>}
                      {inUse && <p className="text-[12px] leading-4 text-ink-secondary" data-database-note="in-use">{t("databases.inUse")}</p>}
                      {checked && ("error" in checked
                        ? <p role="alert" className="text-[12px] leading-4 text-danger" data-database-test="failed">{t("databases.test.failed", { error: checked.error })}</p>
                        : <CheckList checked={checked} name={connection.name} />)}
                      {schema && (schema.ok ? (
                        <div role="status" className="flex flex-col gap-1 text-[12px] leading-4 text-ink-secondary" data-database-schema="ok">
                          <p>{t("databases.schema.ok", { total: schema.total, views: schema.views })}</p>
                          {schema.objects.length > 0 && <p dir="ltr" className="text-start font-mono">
                            {schema.objects.slice(0, OBJECTS_SHOWN).map((object) => `${object.name} (${object.columns.length})`).join(", ")}
                            {schema.total > OBJECTS_SHOWN ? ` … +${schema.total - OBJECTS_SHOWN}` : ""}
                          </p>}
                        </div>
                      ) : <p role="alert" className="text-[12px] leading-4 text-danger" data-database-schema="failed">{t("databases.schema.failed", { error: schema.error })}</p>)}
                    </div>
                  );
                })}
              </div>
            )}
        {draft && (
          <form className={cn(LIST, "gap-3 p-4")} data-database-form={editing ? "edit" : "add"} onSubmit={(event) => { event.preventDefault(); if (ready) void save(); }}>
            <p className="text-[13px] font-medium text-ink">{editing ? t("databases.form.editTitle", { name: editing }) : t("databases.form.addTitle")}</p>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              {field("name", t("databases.form.name"), { placeholder: "clinic-reporting", disabled: editing !== null })}
              {field("displayName", t("databases.form.displayName"), { placeholder: t("databases.form.displayNamePlaceholder"), ltr: false })}
              {field("server", t("databases.form.server"), { placeholder: "myserver.database.windows.net" })}
              {field("port", t("databases.form.port"), { inputMode: "numeric", placeholder: "1433" })}
              {field("database", t("databases.form.database"), { placeholder: "Reporting" })}
              {field("user", t("databases.form.user"), { placeholder: "app.reader" })}
              {field("password", t("databases.form.password"), { type: "password", placeholder: editing ? t("databases.form.passwordKept") : "" })}
            </div>
            <OrdinaryWordNote value={draft.password} />
            <p className="text-[12px] leading-4 text-ink-secondary">{t("databases.form.readOnlyHint")}</p>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              {field("maxRows", t("databases.form.maxRows"), { inputMode: "numeric", placeholder: "500" })}
              {field("timeout", t("databases.form.timeout"), { inputMode: "numeric", placeholder: "30" })}
            </div>
            <p className="text-[12px] leading-4 text-ink-secondary">{t("databases.form.limitsHint")}</p>
            <fieldset className="flex min-w-0 flex-col gap-2" data-database-tiers="">
              <legend className="mb-1 text-[12px] leading-4 text-ink-secondary">{t("databases.form.tier")}</legend>
              {TIERS.map((tier) => (
                <label key={tier} className="flex min-w-0 items-start gap-2">
                  <input type="radio" name="database-tier" className="mt-1" checked={(draft.tier ?? "general") === tier} disabled={busy !== null} data-database-tier={tier}
                    onChange={() => setDraft((current) => current && { ...current, tier })} />
                  <span className="min-w-0">
                    <span className="block text-[13px] text-ink">{t(`databases.tier.${tier}`)}</span>
                    <span className="block text-[12px] leading-4 text-ink-secondary">{t(`databases.tier.${tier}Hint`)}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {toggleRow("encrypt", t("databases.form.encrypt"), draft.encrypt ? t("databases.form.encryptHint") : t("databases.form.encryptOffHint"))}
            {toggleRow("trust", t("databases.form.trust"), t("databases.form.trustHint"))}
            {formError && <p role="alert" className="text-[12px] leading-4 text-danger">{formError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className="ui-button" onClick={close} disabled={busy === "save"}>{t("common.cancel")}</button>
              <button type="submit" className="ui-button" disabled={!ready || busy !== null}>{busy === "save" ? t("databases.form.saving") : t("databases.form.save")}</button>
            </div>
          </form>
        )}
      </div>
    </SettingsGroup>
  );
}

/** V1's connection checks in plain words: what was checked, how it went, and the server's own reason. */
function CheckList({ checked, name }: { checked: { ok: boolean; checks: ConnectionCheck[] }; name: string }) {
  const warned = checked.checks.some(({ status }) => status === "warn");
  return (
    <div role="status" className="flex flex-col gap-1.5 text-[12px] leading-4" data-database-test={checked.ok ? "ok" : "failed"}>
      <p className={checked.ok ? "text-success" : "text-danger"}>
        {checked.ok ? (warned ? t("databases.checks.warned") : t("databases.checks.ok")) : t("databases.checks.failed")}
      </p>
      <ul className="flex flex-col gap-1">
        {checked.checks.map((check) => {
          const { icon: Icon, tone } = STATUS_ICON[check.status];
          return (
            <li key={check.id} className="flex min-w-0 items-start gap-2" data-database-check={check.id} data-status={check.status}>
              <Icon aria-hidden className={cn("mt-px size-3.5 shrink-0", tone)} />
              <span className="min-w-0">
                <span className="text-ink">{t(`databases.check.${check.id}`)}</span>
                <span className="text-ink-secondary"> · {t(`databases.status.${check.status}`)}</span>
                <span dir="ltr" className="block text-start text-ink-secondary">{check.detail}</span>
              </span>
            </li>
          );
        })}
      </ul>
      {checked.ok && <p className="text-ink-secondary">{t("databases.useIt")} <code dir="ltr" className="rounded bg-inset px-1 font-mono text-ink">{sourceFor(name)}</code></p>}
    </div>
  );
}
