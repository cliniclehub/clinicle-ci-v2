import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FileKey2, Upload } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { formatLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { Card } from "../../SettingsPrimitives";

const endpoint = "/api/licensing";
const maxFile = 32 * 1024;
const button = "inline-flex min-h-9 items-center justify-center gap-2 rounded-md border border-(--settings-edge) px-3 py-1.5 text-sm font-medium text-ink hover:bg-menu-hover focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

export interface LicenseAccess { read: boolean; import: boolean; exportRequest: boolean; audit: boolean }
const statuses = {
  unlicensed: "licensing.status.unlicensed", pending_activation: "licensing.status.pending",
  active: "licensing.status.active", expiring_soon: "licensing.status.expiring", grace_period: "licensing.status.grace",
  expired: "licensing.status.expired", restricted: "licensing.status.restricted", invalid_license: "licensing.status.invalid",
  installation_mismatch: "licensing.status.mismatch", clock_anomaly: "licensing.status.clock", revoked: "licensing.status.revoked",
} as const;
interface Claims {
  licenseId: string; organization: string; plan?: string; validFrom: string; expiresAt: string; sequence: number;
  features: string[]; graceDays?: number; usageLimits?: Record<string, number>; maxUsers?: number; deployment?: string;
  compatibility?: { min?: string; max?: string };
}
interface Snapshot {
  status: keyof typeof statuses; reason: string | null; license: Claims | null; installationId: string;
  activatedAt: string | null; graceEndsAt: string | null; remainingDays: number | null;
  productId: string; sequence: number; entitlements: { id: string; enabled: boolean }[];
}
interface HistoryRow { sequence: number; license_id: string; actor: string; imported_at: string; valid_from: string; expires_at: string }
interface AuditRow { id: number; at: string | null; actor: string | null; event: string; result: string; license_id: string | null }
interface Page<T> { rows: T[]; next: number | null }

const request = <T,>(path: string, signal?: AbortSignal) => api<T>(endpoint + path, { signal, timeoutMs: 10_000 });
const send = <T,>(path: string, data: object) => api<T>(endpoint + path, {
  method: "POST", body: JSON.stringify(data), timeoutMs: 20_000,
});
const date = (value: string) => new Date(value).toLocaleString(formatLocale(), { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

function errorText(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return t("licensing.forbidden");
    return error.message;
  }
  return t("licensing.loadError");
}

function download(body: object, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Line({ label, value }: { label: string; value: string | number }) {
  return <div className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,1.4fr)] items-baseline gap-3 py-1">
    <dt className="text-ink-secondary">{label}</dt><dd dir="auto" className="min-w-0 break-words text-ink">{value}</dd>
  </div>;
}

function LicenseDetails({ license }: { license: Claims }) {
  return <dl>
    <Line label={t("licensing.organization")} value={license.organization} />
    {license.plan && <Line label={t("licensing.plan")} value={license.plan} />}
    <Line label={t("licensing.id")} value={license.licenseId} />
    <Line label={t("licensing.validFrom")} value={date(license.validFrom)} />
    <Line label={t("licensing.expires")} value={date(license.expiresAt)} />
    <Line label={t("licensing.sequence")} value={license.sequence} />
  </dl>;
}

export function LicensingPage() {
  const [access, setAccess] = useState<LicenseAccess>();
  const [status, setStatus] = useState<Snapshot>();
  const [history, setHistory] = useState<Page<HistoryRow>>();
  const [audit, setAudit] = useState<Page<AuditRow>>();
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [fault, setFault] = useState("");
  const [notice, setNotice] = useState("");
  const [candidate, setCandidate] = useState<{ license: Claims; artifact: string }>();
  const input = useRef<HTMLInputElement>(null);
  const copy = useCopyFeedback(status?.installationId ?? "");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const granted = await request<LicenseAccess>("/access", signal);
    setAccess(granted);
    if (!granted.read) return;
    const state = await request<Snapshot>("", signal);
    setStatus(state);
    if (granted.audit) {
      const [records, events] = await Promise.all([request<Page<HistoryRow>>("/history", signal), request<Page<AuditRow>>("/audit", signal)]);
      setHistory(records);
      setAudit(events);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(error => { if (!controller.signal.aborted) setFault(errorText(error)); });
    return () => controller.abort();
  }, [refresh]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setFault("");
    setNotice("");
    try { await action(); }
    catch (error) { setFault(errorText(error)); }
    finally { setBusy(false); }
  }

  async function select(file?: File) {
    if (!file || busy) return;
    setCandidate(undefined);
    setNotice("");
    if (!file.name.toLowerCase().endsWith(".license") || file.size === 0) {
      setFault(t("licensing.fileType"));
      return;
    }
    if (file.size > maxFile) {
      setFault(t("licensing.fileSize"));
      return;
    }
    await perform(async () => {
      const artifact = (await file.text()).trim();
      const { license } = await send<{ license: Claims }>("/preview", { artifact });
      setCandidate({ artifact, license });
    });
  }

  if (access && !access.read) return <p className="text-sm text-ink-secondary" role="status">{t("licensing.forbidden")}</p>;
  if (!status) return <p className="text-sm text-ink-secondary" role={fault ? "alert" : "status"}>{fault || t("licensing.loading")}</p>;
  const available = status.status === "active" || status.status === "expiring_soon" || status.status === "grace_period";

  return <div className="flex flex-col gap-5 text-sm">
    <button type="button" className={`${button} self-end`} disabled={busy} onClick={() => void perform(refresh)}>{t("licensing.refresh")}</button>
    <Card title={t("licensing.overview")}>
      <div className="flex items-center gap-2" role="status">
        <FileKey2 size={16} aria-hidden="true" />
        <strong>{t(statuses[status.status])}</strong>
      </div>
      {status.reason === "trust_rollback" && <p className="text-ink-secondary">{t("licensing.trustRollback")}</p>}
      {status.reason === "compatibility" && <p className="text-ink-secondary">{t("licensing.incompatible")}</p>}
      {status.license && <LicenseDetails license={status.license} />}
      <dl className="border-t border-(--settings-edge) pt-2">
        <Line label={t("licensing.product")} value="Clinicle Intelligence" />
        {status.activatedAt && <Line label={t("licensing.activated")} value={date(status.activatedAt)} />}
        {status.remainingDays !== null && status.remainingDays >= 0 && <Line label={t("licensing.daysRemaining")} value={status.remainingDays} />}
        {status.graceEndsAt && <Line label={t("licensing.graceEnds")} value={date(status.graceEndsAt)} />}
      </dl>
    </Card>

    <Card title={t("licensing.activation")} subtitle={t("licensing.offline")}>
      <dl><Line label={t("licensing.installation")} value={status.installationId} /></dl>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={copy.copy}>{t(copy.state === "copied" ? "licensing.copied" : copy.state === "failed" ? "licensing.copyFailed" : "licensing.copy")}</button>
        {access?.exportRequest && <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
          const activation = await send<object>("/request", {});
          download(activation, "clinicle-activation-request.json");
          await refresh();
        })}><Download size={15} aria-hidden="true" />{t("licensing.export")}</button>}
      </div>
    </Card>

    {access?.import && <Card title={t("licensing.renewal")}>
      <input ref={input} type="file" accept=".license" className="hidden" onChange={event => {
        void select(event.currentTarget.files?.[0]);
        event.currentTarget.value = "";
      }} />
      <button type="button" className={`${button} min-h-24 flex-col border-dashed ${drag ? "bg-menu-active" : ""}`} disabled={busy}
        onClick={() => input.current?.click()} onDragOver={event => { event.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)} onDrop={event => {
          event.preventDefault();
          setDrag(false);
          void select(event.dataTransfer.files[0]);
        }}>
        <Upload size={19} aria-hidden="true" />{t(busy ? "licensing.working" : "licensing.drop")}
      </button>
      {candidate && <section className="rounded-lg bg-ink/[0.05] p-3" aria-label={t("licensing.preview")}>
        <h4 className="mb-2 font-semibold">{t("licensing.preview")}</h4>
        <LicenseDetails license={candidate.license} />
        <p className="my-2 text-ink-secondary">{candidate.license.features.join(", ") || t("licensing.noFeatures")}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
            await send("/import", { artifact: candidate.artifact });
            setCandidate(undefined);
            setNotice(t("licensing.imported"));
            await refresh();
          })}>{t("licensing.confirm")}</button>
          <button type="button" className={button} disabled={busy} onClick={() => setCandidate(undefined)}>{t("licensing.cancel")}</button>
        </div>
      </section>}
    </Card>}
    {fault && <p role="alert" className="rounded-lg bg-ink/[0.06] p-3 text-ink">{fault}</p>}
    {notice && <p role="status" className="rounded-lg bg-ink/[0.06] p-3 text-ink">{notice}</p>}

    <Card title={t("licensing.features")} subtitle={available ? undefined : t("licensing.featuresRestricted")}>
      {status.entitlements.length === 0 ? <p className="text-ink-secondary">{t("licensing.noFeatures")}</p>
        : <dl>{status.entitlements.map(({ id, enabled }) => <Line key={id} label={id === "agent.run" ? t("licensing.agentRun") : id} value={t(enabled ? "licensing.enabled" : "licensing.disabled")} />)}</dl>}
      {status.license && <dl>
        {status.license.maxUsers !== undefined && <Line label={t("licensing.maxUsers")} value={status.license.maxUsers} />}
        {status.license.deployment && <Line label={t("licensing.deployment")} value={t("licensing.onPremises")} />}
        {status.license.compatibility?.min && <Line label={t("licensing.minVersion")} value={status.license.compatibility.min} />}
        {status.license.compatibility?.max && <Line label={t("licensing.maxVersion")} value={status.license.compatibility.max} />}
        {Object.entries(status.license.usageLimits ?? {}).map(([id, limit]) => <Line key={id} label={id} value={limit} />)}
      </dl>}
    </Card>

    {history && audit && <Card title={t("licensing.history")}>
      {history.rows.length ? <ul className="divide-y divide-(--settings-edge)">
        {history.rows.map(row => <li key={row.license_id} className="py-2">
          <b dir="auto" className="break-all">{row.license_id}</b>
          <dl>
            <Line label={t("licensing.activated")} value={date(row.imported_at)} />
            <Line label={t("licensing.validFrom")} value={date(row.valid_from)} />
            <Line label={t("licensing.expires")} value={date(row.expires_at)} />
            <Line label={t("licensing.actor")} value={row.actor} />
            <Line label={t("licensing.result")} value={t(row.sequence === status.sequence ? statuses[status.status] : "licensing.status.replaced")} />
          </dl>
        </li>)}
      </ul> : <p className="text-ink-secondary">{t("licensing.noHistory")}</p>}
      {history.next && <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
        const next = await request<Page<HistoryRow>>(`/history?before=${history.next}`);
        setHistory({ rows: [...history.rows, ...next.rows], next: next.next });
      })}>{t("licensing.moreHistory")}</button>}
      <details>
        <summary className="cursor-pointer font-medium">{t("licensing.audit")}</summary>
        {audit.rows.length ? <ul className="divide-y divide-(--settings-edge)">
          {audit.rows.map(row => <li key={row.id} className="flex flex-wrap gap-x-3 py-2 text-ink-secondary">
            {row.at && <span>{date(row.at)}</span>}<span>{row.event}</span><span>{row.result}</span>{row.actor && <span>{row.actor}</span>}
          </li>)}
        </ul> : <p className="my-2 text-ink-secondary">{t("licensing.noHistory")}</p>}
        {audit.next && <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
          const next = await request<Page<AuditRow>>(`/audit?before=${audit.next}`);
          setAudit({ rows: [...audit.rows, ...next.rows], next: next.next });
        })}>{t("licensing.moreHistory")}</button>}
      </details>
    </Card>}
  </div>;
}
