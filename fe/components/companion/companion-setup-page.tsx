"use client"

import { PublicOrgPageShell } from "@/components/site/public-org-page-shell"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { pairCompanionDevice } from "@/lib/actions/companion/companion-actions"
import { createClientLogger } from "@/lib/utils/logger-client"
import { AlertCircle, CheckCircle2, Loader2, Smartphone } from "lucide-react"
import Link from "next/link"
import { useMemo, useState } from "react"

const logger = createClientLogger("CompanionSetupPage")

const PLATFORMS = ["ios", "android", "web", "desktop", "unknown"] as const

type PairSuccess = {
  deviceId: string
  organizationId: string
  label: string
  deviceToken: string
}

function normalizeCodeInput(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8)
}

function formatCodeDisplay(raw: string): string {
  const code = normalizeCodeInput(raw)
  if (code.length <= 4) return code
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

export function CompanionSetupPage() {
  const [code, setCode] = useState("")
  const [deviceName, setDeviceName] = useState("")
  const [platform, setPlatform] = useState<string>("web")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PairSuccess | null>(null)

  const normalized = useMemo(() => normalizeCodeInput(code), [code])
  const isValid = normalized.length === 8

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!isValid || saving) return
    setSaving(true)
    setError(null)
    try {
      const response = await pairCompanionDevice<PairSuccess>({
        code: formatCodeDisplay(normalized),
        deviceName: deviceName.trim() || undefined,
        platform,
        appVersion: "web-setup",
      })
      if (response.status === "error") {
        setError(response.message || "Pairing failed")
        return
      }
      if (!response.data?.deviceToken) {
        setError("Unexpected response from pairing service")
        return
      }
      setResult(response.data)
      try {
        window.localStorage.setItem(
          "clinicle.companion.deviceToken",
          response.data.deviceToken
        )
      } catch {
        // Ignore storage failures (private mode); pairing still succeeded.
      }
    } catch (err) {
      logger.forMethod("onSubmit").error("Pairing failed", err as Error)
      setError("Pairing failed. Check the code and try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <PublicOrgPageShell showFooter={false}>
      <div className="mx-auto max-w-md space-y-6">
        <div className="space-y-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border bg-muted">
            <Smartphone className="h-6 w-6 text-muted-foreground" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Pair this device</h1>
          <p className="text-sm text-muted-foreground">
            Enter the one-time code from your organization&apos;s Companion page. No local network
            discovery is required.
          </p>
        </div>

        {result ? (
          <div className="space-y-4" data-testid="pair-success">
            <Alert>
              <CheckCircle2 className="h-4 w-4" />
              <AlertTitle>Paired successfully</AlertTitle>
              <AlertDescription>
                <span className="font-medium">{result.label}</span> is connected to this
                organization. Keep this browser/tab private — the device token is stored locally for
                this page.
              </AlertDescription>
            </Alert>
            <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground space-y-1">
              <div>
                Device ID: <code className="select-all">{result.deviceId}</code>
              </div>
              <div>
                Token prefix:{" "}
                <code className="select-all">{result.deviceToken.slice(0, 8)}…</code>
              </div>
            </div>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => {
                setResult(null)
                setCode("")
                setDeviceName("")
              }}
            >
              Pair another device
            </Button>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(event) => void onSubmit(event)}>
            <div className="space-y-2">
              <Label htmlFor="pairing-code">Pairing code</Label>
              <Input
                id="pairing-code"
                data-testid="pairing-code-input"
                inputMode="text"
                autoComplete="one-time-code"
                placeholder="ABCD-EFGH"
                value={formatCodeDisplay(code)}
                onChange={(event) => setCode(event.target.value)}
                className="font-mono text-center text-lg tracking-widest"
                maxLength={9}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="device-name">Device name (optional)</Label>
              <Input
                id="device-name"
                value={deviceName}
                maxLength={255}
                placeholder="My phone"
                onChange={(event) => setDeviceName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="device-platform">Platform</Label>
              <Select value={platform} onValueChange={setPlatform}>
                <SelectTrigger id="device-platform">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PLATFORMS.map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {error ? (
              <Alert variant="destructive" data-testid="pair-error">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Pairing failed</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            <Button type="submit" className="w-full" disabled={!isValid || saving}>
              {saving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Pairing…
                </>
              ) : (
                "Pair device"
              )}
            </Button>
          </form>
        )}

        <p className="text-center text-xs text-muted-foreground">
          Staff manage codes at{" "}
          <Link href="/companion" className="underline-offset-2 hover:underline">
            /companion
          </Link>
          .
        </p>
      </div>
    </PublicOrgPageShell>
  )
}
