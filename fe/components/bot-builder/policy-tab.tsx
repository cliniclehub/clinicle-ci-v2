"use client"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { getBotTypes, saveBuilderPolicy } from "@/lib/actions/bot-builder/bot-builder-actions"
import { useEffect, useRef, useState } from "react"
import { LoadingRow, TabHeader, callApi, type BotTypes, type PolicyView } from "./builder-shared"

const MODE_HELP: Record<string, string> = {
  publish: "Builders can publish directly.",
  review: "Builders save drafts; an administrator publishes.",
  hidden: "Hidden from non-administrators.",
}

export function PolicyTab({ onChanged }: { onChanged?: (policy: PolicyView) => void }) {
  const [types, setTypes] = useState<BotTypes | null>(null)
  const [modes, setModes] = useState<Record<string, string>>({})
  const [sqlAgent, setSqlAgent] = useState(true)
  const [saving, setSaving] = useState(false)
  const mounted = useRef(false)

  async function load() {
    const result = await callApi(() => getBotTypes<BotTypes>(), "Failed to load policy")
    if (result.ok) {
      setTypes(result.data)
      setModes(result.data.policy.modes)
      setSqlAgent(result.data.policy.sqlAgentTemplate)
    }
  }

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void load()
  }, [])

  if (!types) return <LoadingRow />
  const canManage = types.policy.canManage

  async function onSave() {
    if (!types) return
    setSaving(true)
    const result = await callApi(
      () => saveBuilderPolicy<PolicyView>({ revision: types.policy.revision, modes, sqlAgentTemplate: sqlAgent }),
      "Failed to save policy",
      "Policy saved"
    )
    setSaving(false)
    if (result.ok) {
      onChanged?.(result.data)
      setTypes({ ...types, policy: result.data })
    }
  }

  return (
    <div className="space-y-4">
      <TabHeader
        title="Policy"
        description="Controls which capabilities builders can publish, send for review, or hide. Administrators are never restricted."
        actions={
          canManage ? (
            <Button onClick={() => void onSave()} disabled={saving}>
              {saving ? "Saving…" : "Save policy"}
            </Button>
          ) : null
        }
      />
      <ul className="divide-y rounded-md border" data-testid="policy-modes">
        {types.capabilities.map((capability) => (
          <li key={capability.key} className="flex items-center justify-between gap-4 p-4">
            <div>
              <Label htmlFor={`policy-${capability.key}`} className="font-medium">
                {capability.title}
              </Label>
              <p className="text-xs text-muted-foreground">{capability.description}</p>
            </div>
            <div className="w-56">
              <Select
                value={modes[capability.key] ?? "publish"}
                disabled={!canManage}
                onValueChange={(mode) => setModes({ ...modes, [capability.key]: mode })}
              >
                <SelectTrigger id={`policy-${capability.key}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {types.policyModes.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {mode} — {MODE_HELP[mode] ?? ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between rounded-md border p-4">
        <div>
          <Label htmlFor="policy-sql-agent" className="font-medium">
            SQL agent template
          </Label>
          <p className="text-xs text-muted-foreground">Offer the SQL agent starter template to builders.</p>
        </div>
        <Switch id="policy-sql-agent" checked={sqlAgent} disabled={!canManage} onCheckedChange={setSqlAgent} />
      </div>
    </div>
  )
}
