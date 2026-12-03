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
import { Textarea } from "@/components/ui/textarea"
import {
  getDataProtectionPolicy,
  listDataProtectionAudit,
  previewDeidentify,
  updateDataProtectionPolicy,
} from "@/lib/actions/data-protection/data-protection-actions"
import { useRoles } from "@/lib/contexts/role-context"
import {
  ORG_DATA_PROTECTION_WRITE,
  hasPermission,
} from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2 } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("DataProtectionSettings")

type Policy = {
  knowledgeBaseAllowance: string
  conversationsAllowance: string
  speechAllowance?: string
  deidentifyEnabled: boolean
  refuseUnmasked?: boolean
  approvedInstances?: string[]
  phiMatrix?: Record<string, string>
  adminOverlay?: {
    bannerMessage?: string
    showOnChat?: boolean
    showOnKnowledgeAsk?: boolean
    blockModelEgressUi?: boolean
  }
}

const PHI_AREAS = [
  "demographics",
  "clinical_notes",
  "medications",
  "labs",
  "billing",
  "imaging",
  "scheduling",
] as const
const PHI_LEVELS = ["hidden", "masked", "role", "full"] as const

type AuditRow = {
  id: number
  purpose: string
  decision: string
  redactionCount: number
  createdAt: string
}

const PREVIEW_PURPOSES = ["knowledge-base", "conversation", "speech"] as const

type PreviewResult = {
  text: string
  redactionCount: number
  decision: string
}

export function DataProtectionSettings() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_DATA_PROTECTION_WRITE)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [policy, setPolicy] = useState<Policy | null>(null)
  const [audit, setAudit] = useState<AuditRow[]>([])
  const [previewText, setPreviewText] = useState("")
  const [previewPurpose, setPreviewPurpose] = useState("knowledge-base")
  const [previewing, setPreviewing] = useState(false)
  const [preview, setPreview] = useState<PreviewResult | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [policyResponse, auditResponse] = await Promise.all([
        getDataProtectionPolicy<Policy>(),
        listDataProtectionAudit<AuditRow>(),
      ])
      if (handleApiErrorResponse(policyResponse, "Failed to load policy")) return
      if (handleApiErrorResponse(auditResponse, "Failed to load audit")) return
      if (policyResponse.status === "success") setPolicy(policyResponse.data || null)
      if (auditResponse.status === "success") setAudit(auditResponse.data || [])
    } catch (error) {
      logger.forMethod("refresh").error("failed", error as Error)
      toast.error("Failed to load data protection settings")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function onSave() {
    if (!policy) return
    setSaving(true)
    try {
      const response = await updateDataProtectionPolicy(policy)
      if (handleApiErrorResponse(response, "Failed to update policy")) return
      toast.success("Policy updated")
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  async function onPreview() {
    if (!previewText.trim()) {
      toast.error("Enter sample text to preview")
      return
    }
    setPreviewing(true)
    try {
      const response = await previewDeidentify<PreviewResult>({
        text: previewText,
        purpose: previewPurpose,
      })
      if (handleApiErrorResponse(response, "Failed to preview de-identification")) return
      if (response.status === "success") {
        setPreview(response.data || null)
        // Preview writes a content-free audit event; reload the audit list only.
        const auditResponse = await listDataProtectionAudit<AuditRow>()
        if (auditResponse.status === "success") setAudit(auditResponse.data || [])
      }
    } catch (error) {
      logger.forMethod("onPreview").error("failed", error as Error)
      toast.error("Failed to preview de-identification")
    } finally {
      setPreviewing(false)
    }
  }

  if (loading || !policy) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground p-8">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading data protection…
      </div>
    )
  }

  return (
    <div className="flex-1 space-y-6 p-8 pt-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">Data protection</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Policy and content-free audit for knowledge-base and conversation paths.
          Best-effort de-identification is not PHI-certified.
        </p>
      </div>

      <div className="grid gap-4 max-w-xl">
        <div className="space-y-2">
          <Label>Knowledge base allowance</Label>
          <Select
            value={policy.knowledgeBaseAllowance}
            onValueChange={(value) =>
              setPolicy({ ...policy, knowledgeBaseAllowance: value })
            }
            disabled={!canWrite}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local-only">local-only</SelectItem>
              <SelectItem value="approved">approved</SelectItem>
              <SelectItem value="any">any</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>Conversations allowance</Label>
          <Select
            value={policy.conversationsAllowance}
            onValueChange={(value) =>
              setPolicy({ ...policy, conversationsAllowance: value })
            }
            disabled={!canWrite}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local-only">local-only</SelectItem>
              <SelectItem value="approved">approved</SelectItem>
              <SelectItem value="any">any</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>Speech allowance</Label>
          <Select
            value={policy.speechAllowance || "local-only"}
            onValueChange={(value) =>
              setPolicy({ ...policy, speechAllowance: value })
            }
            disabled={!canWrite}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local-only">local-only</SelectItem>
              <SelectItem value="approved">approved</SelectItem>
              <SelectItem value="any">any</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="approved-instances">Approved instances (comma-separated)</Label>
          <Textarea
            id="approved-instances"
            rows={2}
            disabled={!canWrite}
            value={(policy.approvedInstances || []).join(", ")}
            placeholder="openai, anthropic, local-stub"
            onChange={(event) =>
              setPolicy({
                ...policy,
                approvedInstances: event.target.value
                  .split(",")
                  .map((part) => part.trim())
                  .filter(Boolean),
              })
            }
          />
        </div>
        <div className="flex items-center gap-2">
          <input
            id="deidentify"
            type="checkbox"
            checked={policy.deidentifyEnabled}
            disabled={!canWrite}
            onChange={(event) =>
              setPolicy({ ...policy, deidentifyEnabled: event.target.checked })
            }
          />
          <Label htmlFor="deidentify">De-identify text before model/use paths</Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id="refuse-unmasked"
            checked={Boolean(policy.refuseUnmasked)}
            disabled={!canWrite}
            onCheckedChange={(next) =>
              setPolicy({ ...policy, refuseUnmasked: next })
            }
          />
          <Label htmlFor="refuse-unmasked">
            Refuse when identifiers are detected (do not send redacted text)
          </Label>
        </div>

        <div className="space-y-3 rounded-md border p-4">
          <div>
            <h3 className="font-medium">PHI area matrix</h3>
            <p className="text-sm text-muted-foreground">
              AccessMap-style area levels used by the admin overlay and role review.
            </p>
          </div>
          {PHI_AREAS.map((area) => (
            <div key={area} className="flex items-center justify-between gap-3">
              <Label className="capitalize">{area.replace("_", " ")}</Label>
              <Select
                value={(policy.phiMatrix || {})[area] || "masked"}
                disabled={!canWrite}
                onValueChange={(value) =>
                  setPolicy({
                    ...policy,
                    phiMatrix: { ...(policy.phiMatrix || {}), [area]: value },
                  })
                }
              >
                <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {PHI_LEVELS.map((level) => (
                    <SelectItem key={level} value={level}>{level}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>

        <div className="space-y-3 rounded-md border p-4">
          <div>
            <h3 className="font-medium">Admin overlay</h3>
            <p className="text-sm text-muted-foreground">
              Banner shown when model egress is refused in chat / knowledge ask.
            </p>
          </div>
          <div className="space-y-2">
            <Label>Banner message</Label>
            <Textarea
              rows={2}
              disabled={!canWrite}
              value={policy.adminOverlay?.bannerMessage || ""}
              placeholder="Hosted model egress is blocked by data-protection policy."
              onChange={(event) =>
                setPolicy({
                  ...policy,
                  adminOverlay: {
                    ...(policy.adminOverlay || {}),
                    bannerMessage: event.target.value,
                  },
                })
              }
            />
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={policy.adminOverlay?.showOnChat !== false}
              disabled={!canWrite}
              onCheckedChange={(next) =>
                setPolicy({
                  ...policy,
                  adminOverlay: { ...(policy.adminOverlay || {}), showOnChat: next },
                })
              }
            />
            <Label>Show on chat</Label>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={policy.adminOverlay?.showOnKnowledgeAsk !== false}
              disabled={!canWrite}
              onCheckedChange={(next) =>
                setPolicy({
                  ...policy,
                  adminOverlay: { ...(policy.adminOverlay || {}), showOnKnowledgeAsk: next },
                })
              }
            />
            <Label>Show on knowledge ask</Label>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={Boolean(policy.adminOverlay?.blockModelEgressUi)}
              disabled={!canWrite}
              onCheckedChange={(next) =>
                setPolicy({
                  ...policy,
                  adminOverlay: { ...(policy.adminOverlay || {}), blockModelEgressUi: next },
                })
              }
            />
            <Label>Highlight blocked model egress in UI</Label>
          </div>
        </div>

        {canWrite ? (
          <Button onClick={() => void onSave()} disabled={saving}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Save policy
          </Button>
        ) : null}
      </div>

      {canWrite ? (
        <div className="grid gap-4 max-w-2xl">
          <div>
            <h3 className="font-medium">De-identification preview</h3>
            <p className="text-sm text-muted-foreground mt-1">
              Run sample text through the redaction pipeline. Preview text is not stored;
              only a content-free audit event is recorded.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="preview-purpose">Purpose</Label>
            <Select value={previewPurpose} onValueChange={setPreviewPurpose}>
              <SelectTrigger id="preview-purpose">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PREVIEW_PURPOSES.map((purpose) => (
                  <SelectItem key={purpose} value={purpose}>
                    {purpose}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="preview-text">Sample text</Label>
            <Textarea
              id="preview-text"
              rows={5}
              value={previewText}
              placeholder="Patient John Doe, phone 555-123-4567, email john@example.com"
              onChange={(event) => setPreviewText(event.target.value)}
            />
          </div>
          <div>
            <Button
              variant="outline"
              onClick={() => void onPreview()}
              disabled={previewing || !previewText.trim()}
            >
              {previewing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Preview
            </Button>
          </div>
          {preview ? (
            <div className="rounded-md border p-4 space-y-2" data-testid="deidentify-preview-result">
              <div className="text-sm text-muted-foreground">
                Decision: <span className="font-medium text-foreground">{preview.decision}</span>
                {" · "}Redactions:{" "}
                <span className="font-medium text-foreground">{preview.redactionCount}</span>
              </div>
              <pre className="whitespace-pre-wrap break-words rounded bg-muted p-3 text-sm">
                {preview.text}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      <div>
        <h3 className="font-medium mb-2">Recent audit events</h3>
        {audit.length === 0 ? (
          <p className="text-sm text-muted-foreground">No audit events yet.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {audit.map((row) => (
              <li key={row.id} className="p-3 text-sm flex justify-between gap-4">
                <span>
                  {row.purpose} → {row.decision} (redactions: {row.redactionCount})
                </span>
                <span className="text-muted-foreground">{row.createdAt}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
