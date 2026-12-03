"use client"

import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Field, OptionSelect, SectionCard } from "./settings-fields"
import {
  parseList,
  toNumberOrNull,
  type UsageHooks,
  type UsageSummary,
  type VaultConfig,
} from "./settings-types"

type Props = {
  value: UsageHooks
  vault: VaultConfig
  summary: UsageSummary | null
  readOnly: boolean
  onChange: (next: UsageHooks) => void
}

export function UsageSection({ value, vault, summary, readOnly, onChange }: Props) {
  const patch = (next: Partial<UsageHooks>) => onChange({ ...value, ...next })
  const secretOptions = vault.secrets.map((s) => ({ value: s.ref, label: `${s.label} (${s.ref})` }))
  const eventTypes = summary ? Object.entries(summary.byEventType) : []

  return (
    <div className="space-y-6">
      <SectionCard
        title="Usage & spend hooks"
        description="Tracking, budget alerts and outbound webhook for usage events."
      >
        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex items-center justify-between rounded-md border p-3 text-sm">
            Track usage events
            <Switch
              checked={value.trackUsage}
              disabled={readOnly}
              onCheckedChange={(v) => patch({ trackUsage: v })}
              aria-label="Track usage events"
            />
          </label>
          <label className="flex items-center justify-between rounded-md border p-3 text-sm">
            Per-agent breakdown
            <Switch
              checked={value.perAgentBreakdown}
              disabled={readOnly}
              onCheckedChange={(v) => patch({ perAgentBreakdown: v })}
              aria-label="Per-agent breakdown"
            />
          </label>
          <Field id="uh-budget" label="Monthly budget (USD)" hint="Blank for no budget.">
            <Input
              id="uh-budget"
              type="number"
              min={0}
              step="0.01"
              value={value.monthlyBudgetUsd ?? ""}
              readOnly={readOnly}
              onChange={(e) => patch({ monthlyBudgetUsd: toNumberOrNull(e.target.value) })}
            />
          </Field>
          <Field id="uh-threshold" label="Alert threshold (%)" hint="1 – 100 of budget.">
            <Input
              id="uh-threshold"
              type="number"
              min={1}
              max={100}
              value={value.alertThresholdPct}
              readOnly={readOnly}
              onChange={(e) =>
                patch({ alertThresholdPct: Math.trunc(Number(e.target.value)) || value.alertThresholdPct })
              }
            />
          </Field>
          <Field id="uh-emails" label="Alert emails" hint="Comma or newline separated.">
            <Input
              id="uh-emails"
              value={value.alertEmails.join(", ")}
              readOnly={readOnly}
              onChange={(e) => patch({ alertEmails: parseList(e.target.value) })}
            />
          </Field>
          <Field id="uh-retention" label="Retention (days)" hint="7 – 3650">
            <Input
              id="uh-retention"
              type="number"
              min={7}
              max={3650}
              value={value.retentionDays}
              readOnly={readOnly}
              onChange={(e) => patch({ retentionDays: Math.trunc(Number(e.target.value)) || value.retentionDays })}
            />
          </Field>
          <Field id="uh-webhook" label="Webhook URL" hint="https only.">
            <Input
              id="uh-webhook"
              value={value.webhookUrl ?? ""}
              readOnly={readOnly}
              placeholder="https://"
              onChange={(e) => patch({ webhookUrl: e.target.value || null })}
            />
          </Field>
          <Field id="uh-webhook-secret" label="Webhook signing secret" hint="Reference from the Vault tab.">
            <OptionSelect
              id="uh-webhook-secret"
              value={value.webhookSecretRef}
              options={secretOptions}
              allowNone
              disabled={readOnly}
              onChange={(v) => patch({ webhookSecretRef: v })}
            />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Recent usage"
        description={summary ? `Last ${summary.windowDays} days (saved settings).` : "Usage summary unavailable."}
      >
        {summary ? (
          <div className="space-y-2">
            <p className="text-sm">
              <span className="font-semibold" data-testid="usage-total">
                {summary.totalEvents}
              </span>{" "}
              events
            </p>
            {eventTypes.length === 0 ? (
              <p className="text-sm text-muted-foreground">No usage events recorded.</p>
            ) : (
              <ul className="text-sm space-y-1">
                {eventTypes.map(([type, count]) => (
                  <li key={type} className="flex justify-between border-b py-1">
                    <code className="text-xs">{type}</code>
                    <span>{count}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </SectionCard>
    </div>
  )
}
