"use client"

import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  getIntelligenceSettings,
  getIntelligenceSettingsCatalog,
  getIntelligenceUsageSummary,
  updateIntelligenceSettings,
} from "@/lib/actions/intelligence-settings/intelligence-settings-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2 } from "lucide-react"
import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { BotDefaultsSection } from "./bot-defaults-section"
import { DesktopsSection } from "./desktops-section"
import { ProvidersSection } from "./providers-section"
import {
  DEFAULT_CATALOG,
  EMPTY_SETTINGS,
  pickSettings,
  validateSettings,
  type SettingsCatalog,
  type SettingsData,
  type UsageSummary,
} from "./settings-types"
import { TransferSection } from "./transfer-section"
import { UsageSection } from "./usage-section"
import { VaultSection } from "./vault-section"

const logger = createClientLogger("IntelligenceSettingsPage")

export function IntelligenceSettingsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const mounted = useRef(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<SettingsData>(EMPTY_SETTINGS)
  const [saved, setSaved] = useState<SettingsData>(EMPTY_SETTINGS)
  const [catalog, setCatalog] = useState<SettingsCatalog>(DEFAULT_CATALOG)
  const [summary, setSummary] = useState<UsageSummary | null>(null)

  const load = useCallback(async () => {
    const method = logger.forMethod("load")
    try {
      const [settingsRes, catalogRes, usageRes] = await Promise.all([
        getIntelligenceSettings<Partial<SettingsData>>(),
        getIntelligenceSettingsCatalog<SettingsCatalog>(),
        getIntelligenceUsageSummary<UsageSummary>(),
      ])
      if (handleApiErrorResponse(settingsRes, "Failed to load settings")) return
      if (settingsRes.status === "success") {
        const next = pickSettings(settingsRes.data)
        setDraft(next)
        setSaved(next)
      }
      if (catalogRes.status === "success" && catalogRes.data) setCatalog(catalogRes.data)
      if (usageRes.status === "success" && usageRes.data) setSummary(usageRes.data)
    } catch (error) {
      method.error("Load failed", error as Error)
      toast.error("Failed to load settings")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void load()
  }, [load])

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved)
  const problem = validateSettings(draft)

  function patch<K extends keyof SettingsData>(key: K, value: SettingsData[K]) {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  function removeSecret(ref: string) {
    setDraft((prev) => ({
      ...prev,
      vault: { ...prev.vault, secrets: prev.vault.secrets.filter((s) => s.ref !== ref) },
      providers: {
        ...prev.providers,
        items: prev.providers.items.map((p) => (p.keyRef === ref ? { ...p, keyRef: null } : p)),
      },
      usageHooks: {
        ...prev.usageHooks,
        webhookSecretRef: prev.usageHooks.webhookSecretRef === ref ? null : prev.usageHooks.webhookSecretRef,
      },
    }))
  }

  async function onSave() {
    if (problem) {
      toast.error(problem)
      return
    }
    setSaving(true)
    try {
      const response = await updateIntelligenceSettings<Partial<SettingsData>>({ ...draft })
      if (handleApiErrorResponse(response, "Failed to save settings")) return
      if (response.status === "success") {
        toast.success("Settings saved")
        const next = pickSettings(response.data)
        setDraft(next)
        setSaved(next)
        const usageRes = await getIntelligenceUsageSummary<UsageSummary>()
        if (usageRes.status === "success" && usageRes.data) setSummary(usageRes.data)
      }
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  const readOnly = !canWrite

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Intelligence settings</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Organization-wide AI providers, bot defaults, desktops, vault references and usage hooks. Phone
            pairing lives under{" "}
            <Link href="/companion" className="underline-offset-2 hover:underline">
              Companion
            </Link>
            .
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => void onSave()} disabled={saving || loading || !dirty}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Save
          </Button>
        ) : null}
      </div>

      {canWrite && dirty && problem ? <p className="text-xs text-destructive">{problem}</p> : null}

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : (
        <Tabs defaultValue="ai" className="space-y-4">
          <TabsList className="flex-wrap h-auto">
            <TabsTrigger value="ai">AI &amp; engines</TabsTrigger>
            <TabsTrigger value="bots">Bot defaults</TabsTrigger>
            <TabsTrigger value="desktops">Desktops</TabsTrigger>
            <TabsTrigger value="vault">Vault</TabsTrigger>
            <TabsTrigger value="usage">Usage</TabsTrigger>
            <TabsTrigger value="transfer">Transfer</TabsTrigger>
          </TabsList>
          <TabsContent value="ai">
            <ProvidersSection
              providers={draft.providers}
              engines={draft.engines}
              vault={draft.vault}
              catalog={catalog}
              readOnly={readOnly}
              onProviders={(v) => patch("providers", v)}
              onEngines={(v) => patch("engines", v)}
            />
          </TabsContent>
          <TabsContent value="bots">
            <BotDefaultsSection
              value={draft.botDefaults}
              engines={draft.engines}
              catalog={catalog}
              readOnly={readOnly}
              onChange={(v) => patch("botDefaults", v)}
            />
          </TabsContent>
          <TabsContent value="desktops">
            <DesktopsSection
              value={draft.desktops}
              catalog={catalog}
              readOnly={readOnly}
              onChange={(v) => patch("desktops", v)}
            />
          </TabsContent>
          <TabsContent value="vault">
            <VaultSection
              value={draft.vault}
              catalog={catalog}
              readOnly={readOnly}
              onChange={(v) => patch("vault", v)}
              onRemoveSecret={removeSecret}
            />
          </TabsContent>
          <TabsContent value="usage">
            <UsageSection
              value={draft.usageHooks}
              vault={draft.vault}
              summary={summary}
              readOnly={readOnly}
              onChange={(v) => patch("usageHooks", v)}
            />
          </TabsContent>
          <TabsContent value="transfer">
            <TransferSection
              readOnly={readOnly}
              dirty={dirty}
              onImported={async () => {
                setLoading(true)
                await load()
              }}
            />
          </TabsContent>
        </Tabs>
      )}
    </div>
  )
}
