"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { FormFooter } from "@/components/ui/form-footer"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  createCompanionPairing,
  deleteCompanionDevice,
  enqueueCompanionCommand,
  listCompanionDevices,
  regenerateCompanionPairing,
  revokeCompanionDevice,
} from "@/lib/actions/companion/companion-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Bell, Loader2, Plus, RefreshCw, ShieldOff, Smartphone, Trash2 } from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("CompanionPage")

const PLATFORMS = ["ios", "android", "web", "desktop", "unknown"] as const

type DeviceRow = {
  id: string
  label: string
  platform: string
  status: "pending" | "paired" | "revoked" | "expired"
  pairingExpiresAt: string | null
  pairedAt: string | null
  lastSeenAt: string | null
  createdAt: string | null
}

type PairingResult = {
  device: DeviceRow
  pairingCode: string
  expiresAt: string
}

const STATUS_VARIANT: Record<DeviceRow["status"], "default" | "secondary" | "outline" | "destructive"> = {
  paired: "default",
  pending: "secondary",
  expired: "outline",
  revoked: "destructive",
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "—"
}

function useCountdown(expiresAt: string | null): number {
  const [remaining, setRemaining] = useState(0)
  useEffect(() => {
    if (!expiresAt) return
    const tick = () => setRemaining(Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000)))
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [expiresAt])
  return remaining
}

function PairingDialog({ pairing, onClose }: { pairing: PairingResult | null; onClose: () => void }) {
  const remaining = useCountdown(pairing?.expiresAt ?? null)
  const minutes = Math.floor(remaining / 60)
  const seconds = String(remaining % 60).padStart(2, "0")
  return (
    <Dialog open={pairing !== null} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pair {pairing?.device.label}</DialogTitle>
          <DialogDescription>
            Enter this one-time code in the Clinicle companion app. It is shown only once and expires in 10
            minutes.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-center">
          <div
            className="rounded-md border bg-muted py-4 font-mono text-3xl tracking-widest"
            data-testid="pairing-code"
          >
            {pairing?.pairingCode}
          </div>
          <p className="text-sm text-muted-foreground">
            {remaining > 0 ? `Expires in ${minutes}:${seconds}` : "Code expired. Close and re-pair to get a new one."}
          </p>
          <p className="text-xs text-muted-foreground text-left">
            Open the hosted setup page on the device and enter this code (or share{" "}
            <Link href="/companion/setup" className="underline-offset-2 hover:underline">
              /companion/setup
            </Link>
            ). The page calls <code>POST /api/v1/companion/pair</code>; paired devices later use{" "}
            <code>POST /api/v1/companion/heartbeat</code>. No local network discovery is required.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" asChild>
            <Link href="/companion/setup" target="_blank" rel="noreferrer">
              Open setup page
            </Link>
          </Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function CompanionPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<DeviceRow>(
    () => listCompanionDevices<DeviceRow>(),
    "devices"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [label, setLabel] = useState("")
  const [platform, setPlatform] = useState<string>("ios")
  const [pairing, setPairing] = useState<PairingResult | null>(null)

  const isValid = Boolean(label.trim())

  function openCreate() {
    setLabel("")
    setPlatform("ios")
    setOpen(true)
  }

  async function onCreate() {
    if (!isValid) {
      toast.error("Device name is required")
      return
    }
    setSaving(true)
    try {
      const response = await createCompanionPairing<PairingResult>({ label: label.trim(), platform })
      if (handleApiErrorResponse(response, "Failed to create pairing")) return
      if (response.status === "success" && response.data) {
        setOpen(false)
        setPairing(response.data)
        await refresh()
      }
    } catch (error) {
      logger.forMethod("onCreate").error("Create pairing failed", error as Error)
      toast.error("Failed to create pairing")
    } finally {
      setSaving(false)
    }
  }

  async function onRepair(id: string) {
    try {
      const response = await regenerateCompanionPairing<PairingResult>(id)
      if (handleApiErrorResponse(response, "Failed to re-pair device")) return
      if (response.status === "success" && response.data) {
        setPairing(response.data)
        await refresh()
      }
    } catch (error) {
      logger.forMethod("onRepair").error("Re-pair failed", error as Error)
      toast.error("Failed to re-pair device")
    }
  }

  async function onRevoke(id: string) {
    try {
      const response = await revokeCompanionDevice(id)
      if (handleApiErrorResponse(response, "Failed to revoke device")) return
      toast.success("Device revoked")
      await refresh()
    } catch (error) {
      logger.forMethod("onRevoke").error("Revoke failed", error as Error)
      toast.error("Failed to revoke device")
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteCompanionDevice(id)
      if (handleApiErrorResponse(response, "Failed to remove device")) return
      toast.success("Device removed")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Failed to remove device")
    }
  }

  async function onPing(id: string, label: string) {
    try {
      const response = await enqueueCompanionCommand(id, {
        kind: "show_notification",
        payload: { title: "Hello from Clinicle", body: `Ping for ${label}` },
      })
      if (handleApiErrorResponse(response, "Failed to queue command")) return
      toast.success("Notification queued for the device")
    } catch (error) {
      logger.forMethod("onPing").error("Enqueue failed", error as Error)
      toast.error("Failed to queue command")
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Companion</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Pair phones and other devices with this organization through the hosted companion relay.
            Devices enter the code at{" "}
            <Link href="/companion/setup" className="underline-offset-2 hover:underline">
              /companion/setup
            </Link>
            .
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" asChild>
            <Link href="/companion/setup">Device setup</Link>
          </Button>
          {canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              Pair a device
            </Button>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No devices paired yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-center justify-between gap-4 p-4" data-testid={`device-${row.id}`}>
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <Smartphone className="h-4 w-4 text-muted-foreground" />
                  <span className="font-medium">{row.label}</span>
                  <Badge variant="outline">{row.platform}</Badge>
                  <Badge variant={STATUS_VARIANT[row.status]}>{row.status}</Badge>
                </div>
                <div className="text-xs text-muted-foreground">
                  Paired {formatDate(row.pairedAt)} · Last seen {formatDate(row.lastSeenAt)}
                </div>
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Re-pair ${row.label}`}
                    onClick={() => void onRepair(row.id)}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </Button>
                  {row.status === "paired" ? (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Notify ${row.label}`}
                        onClick={() => void onPing(row.id, row.label)}
                      >
                        <Bell className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Revoke ${row.label}`}
                        onClick={() => void onRevoke(row.id)}
                      >
                        <ShieldOff className="h-4 w-4" />
                      </Button>
                    </>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${row.label}`}
                    onClick={() => void onDelete(row.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pair a device</DialogTitle>
            <DialogDescription>Creates a one-time pairing code valid for 10 minutes.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="device-label">Device name</Label>
              <Input
                id="device-label"
                value={label}
                maxLength={255}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="device-platform">Platform</Label>
              <Select value={platform} onValueChange={setPlatform}>
                <SelectTrigger id="device-platform">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PLATFORMS.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onCreate()}
              saveLabel="Generate code"
              isSaving={saving}
              isDirty={isValid}
              isValid={isValid}
            />
          </div>
        </DialogContent>
      </Dialog>

      <PairingDialog pairing={pairing} onClose={() => setPairing(null)} />
    </div>
  )
}
