import type { ReactNode } from "react";
import { useId, useState } from "react";

import type { AccessTeam, Audience, PlatformPerson, ValidationIssue } from "../../../../../be/ai/shared/agent-platform";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { Switch } from "../SettingsPrimitives";
import { problemOf } from "./api";

export const inputCls = "h-8 w-full rounded-lg bg-app px-2 text-[13px] text-ink shadow-[inset_0_0_0_0.5px_var(--color-hairline)] outline-none placeholder:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
export const areaCls = "min-h-20 w-full rounded-lg bg-app px-2 py-1.5 font-mono text-[12px] text-ink shadow-[inset_0_0_0_0.5px_var(--color-hairline)] outline-none focus-visible:outline-2 focus-visible:outline-focus";
export const buttonCls = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control px-3 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
export const primaryCls = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-[13px] font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";
export const dangerCls = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control px-3 text-[13px] font-medium text-danger hover:bg-raised-hover disabled:opacity-50";

export function Panel({ title, subtitle, actions, children, testId }: { title: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; testId?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid={testId} className="flex flex-col gap-3 rounded-xl bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id={id} className="text-[14px] font-semibold text-ink">{title}</h3>
          {subtitle && <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] font-medium text-ink">{label}</span>
      {children}
      {hint && <span className="text-[11px] leading-4 text-ink-secondary">{hint}</span>}
    </label>
  );
}

export function Toggle({ label, description, checked, onChange, disabled, testId }: {
  label: string; description?: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean; testId?: string;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div id={id} className="text-[13px] font-medium text-ink">{label}</div>
        {description && <div className="text-[12px] leading-4 text-ink-secondary">{description}</div>}
      </div>
      <Switch aria-labelledby={id} data-testid={testId} checked={checked} disabled={disabled} onClick={() => onChange(!checked)} />
    </div>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "good" | "warn" | "bad"; children: ReactNode }) {
  return (
    <span className={cn("inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium",
      tone === "good" && "bg-success/15 text-success",
      tone === "warn" && "bg-warning/15 text-warning",
      tone === "bad" && "bg-danger/15 text-danger",
      tone === "neutral" && "bg-ink/[0.06] text-ink-secondary")}>{children}</span>
  );
}

/** A list of choices, each a checkbox: the picked ids in their listed order. */
export function Checklist<T extends { id: string; label: string; detail?: string; disabled?: boolean }>({ items, value, onChange, empty, label }: {
  items: readonly T[]; value: readonly string[]; onChange: (ids: string[]) => void; empty: string; label: string;
}) {
  if (!items.length) return <p className="text-[12px] text-ink-secondary">{empty}</p>;
  return (
    <fieldset className="flex max-h-56 flex-col gap-1 overflow-auto rounded-lg bg-app p-2 shadow-[inset_0_0_0_0.5px_var(--color-hairline)]">
      <legend className="sr-only">{label}</legend>
      {items.map((item) => (
        <label key={item.id} className={cn("flex items-start gap-2 rounded-md px-1 py-0.5 text-[13px] text-ink", item.disabled && "opacity-50")}>
          <input type="checkbox" className="mt-0.5" aria-label={item.label} disabled={item.disabled} checked={value.includes(item.id)}
            onChange={(event) => onChange(event.target.checked ? [...value, item.id] : value.filter((id) => id !== item.id))} />
          <span className="min-w-0">
            <span className="break-words">{item.label}</span>
            {item.detail && <span className="block text-[11px] text-ink-secondary">{item.detail}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Who may use something: everyone, teams, people. The owner of a personal install is `owner`. */
export function AudiencePicker({ value, onChange, teams, people, label }: {
  value: Audience; onChange: (value: Audience) => void; teams: readonly AccessTeam[]; people: readonly PlatformPerson[]; label: string;
}) {
  return (
    <div className="flex flex-col gap-2" role="group" aria-label={label}>
      <Toggle label={t("botBuilder.access.everyone")} description={t("botBuilder.access.everyoneHint")} checked={value.everyone} onChange={(everyone) => onChange({ ...value, everyone })} />
      {!value.everyone && <>
        <Field label={t("botBuilder.access.teams")}>
          <Checklist label={t("botBuilder.access.teams")} empty={t("botBuilder.access.noTeams")} value={value.teams}
            items={teams.map(({ id, name, members }) => ({ id, label: name, detail: t("botBuilder.access.members", { count: members.length }) }))}
            onChange={(ids) => onChange({ ...value, teams: ids })} />
        </Field>
        <Field label={t("botBuilder.access.people")}>
          <Checklist label={t("botBuilder.access.people")} empty={t("botBuilder.access.noPeople")} value={value.people}
            items={people.map(({ key, email, name, admin }) => ({ id: email ?? key, label: name, detail: admin ? t("botBuilder.access.admin") : undefined }))}
            onChange={(ids) => onChange({ ...value, people: ids })} />
        </Field>
      </>}
    </div>
  );
}

export function Issues({ issues }: { issues: readonly ValidationIssue[] | null | undefined }) {
  if (!issues?.length) return null;
  return (
    <ul className="flex flex-col gap-1" data-testid="validation-issues">
      {issues.map((issue, index) => (
        <li key={`${issue.path}-${index}`} className={cn("rounded-md px-2 py-1 text-[12px]", issue.level === "error" ? "bg-danger/10 text-danger" : "bg-warning/10 text-warning")}>
          <span className="font-medium">{issue.level === "error" ? t("botBuilder.issues.error") : t("botBuilder.issues.warning")}</span>
          {issue.path && <span className="text-ink-secondary"> · {issue.path}</span>}: {issue.message}
        </li>
      ))}
    </ul>
  );
}

export function Problem({ text }: { text: string | null }) {
  if (!text) return null;
  return <p role="alert" className="rounded-md bg-danger/10 px-2 py-1 text-[12px] text-danger">{text}</p>;
}

export function NumberField({ label, value, onChange, min, max, hint, nullable, testId }: {
  label: string; value: number | null; onChange: (value: number | null) => void; min: number; max: number; hint?: string; nullable?: boolean; testId?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <input type="number" data-testid={testId} className={inputCls} min={min} max={max} value={value ?? ""} placeholder={nullable ? t("botBuilder.common.noLimit") : undefined}
        onChange={(event) => onChange(event.target.value === "" && nullable ? null : Number(event.target.value))} />
    </Field>
  );
}

export type Run = (work: () => Promise<unknown>) => Promise<boolean>;

export function useRunner(onChanged: () => void): [Run, boolean, string | null] {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run: Run = async (work) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
      onChanged();
      return true;
    } catch (error) {
      const { message, issues } = problemOf(error);
      setProblem(issues.length ? `${message} ${issues.map(({ path, message: detail }) => `${path}: ${detail}`).join("; ")}` : message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return [run, busy, problem];
}
