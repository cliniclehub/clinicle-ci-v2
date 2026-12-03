"use client"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  exportIntelligenceSettings,
  importIntelligenceSettings,
} from "@/lib/actions/intelligence-settings/intelligence-settings-actions"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Download, Loader2, Upload } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { SectionCard } from "./settings-fields"

const logger = createClientLogger("IntelligenceSettingsTransfer")

type Props = {
  readOnly: boolean
  dirty: boolean
  onImported: () => Promise<void>
}

export function TransferSection({ readOnly, dirty, onImported }: Props) {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)

  async function onExport() {
    setBusy(true)
    try {
      const response = await exportIntelligenceSettings<Record<string, unknown>>()
      if (handleApiErrorResponse(response, "Failed to export settings")) return
      if (response.status === "success") {
        const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: "application/json" })
        const url = URL.createObjectURL(blob)
        const link = document.createElement("a")
        link.href = url
        link.download = "intelligence-settings.json"
        link.click()
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      logger.forMethod("onExport").error("Export failed", error as Error)
      toast.error("Export failed")
    } finally {
      setBusy(false)
    }
  }

  async function onImport() {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      toast.error("Import must be valid JSON")
      return
    }
    if (!parsed || typeof parsed !== "object" || !("settings" in (parsed as Record<string, unknown>))) {
      toast.error('Import document must contain a "settings" object')
      return
    }
    setBusy(true)
    try {
      const response = await importIntelligenceSettings({ settings: (parsed as { settings: unknown }).settings })
      if (handleApiErrorResponse(response, "Failed to import settings")) return
      if (response.status === "success") {
        toast.success("Settings imported")
        setText("")
        await onImported()
      }
    } catch (error) {
      logger.forMethod("onImport").error("Import failed", error as Error)
      toast.error("Import failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Transfer"
      description="Export or import settings as JSON. Documents contain secret references only, never secret values."
    >
      <div className="flex gap-2">
        <Button variant="outline" onClick={() => void onExport()} disabled={busy}>
          <Download className="mr-2 h-4 w-4" /> Export settings
        </Button>
      </div>
      {!readOnly ? (
        <div className="space-y-2">
          <Label htmlFor="settings-import">Import document</Label>
          <Textarea
            id="settings-import"
            className="font-mono text-xs min-h-[160px]"
            value={text}
            spellCheck={false}
            placeholder='{"version":1,"settings":{...}}'
            onChange={(e) => setText(e.target.value)}
          />
          {dirty ? (
            <p className="text-xs text-muted-foreground">
              Importing replaces the sections in the document and discards unsaved edits.
            </p>
          ) : null}
          <Button onClick={() => void onImport()} disabled={busy || !text.trim()}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
            Import
          </Button>
        </div>
      ) : null}
    </SectionCard>
  )
}
