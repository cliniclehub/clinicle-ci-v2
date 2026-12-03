export type ProviderEntry = {
  id: string
  label: string
  kind: string
  baseUrl: string | null
  enabled: boolean
  keyRef: string | null
  defaultModel: string | null
  models: string[]
}

export type ProvidersConfig = {
  items: ProviderEntry[]
  defaultProviderId: string | null
  legacy?: Record<string, unknown>
}

export type EngineEntry = {
  id: string
  label: string
  providerId: string
  model: string
  purpose: string
  enabled: boolean
  temperature: number | null
  maxOutputTokens: number | null
}

export type EnginesConfig = {
  items: EngineEntry[]
  defaultEngineId: string | null
  legacy?: Record<string, unknown>
}

export type BotDefaults = {
  approvalMode: string
  defaultEngineId: string | null
  fallbackEngineIds: string[]
  replyStyle: string
  browserEnabled: boolean
  memoryEnabled: boolean
  maxToolSteps: number
  maxTurnSeconds: number
  maxConcurrentRuns: number
  dailyTokenLimit: number | null
  monthlySpendLimitUsd: number | null
  legacy?: Record<string, unknown>
}

export type DesktopProfile = {
  id: string
  label: string
  kind: string
  startUrl: string | null
  allowedDomains: string[]
  viewportWidth: number
  viewportHeight: number
  headless: boolean
  recordSteps: boolean
  /** Per-session browser action budget (navigate/click/type/screenshot/extract). */
  maxActions: number
  cwd: string | null
}

export type DesktopsConfig = {
  enabled: boolean
  profiles: DesktopProfile[]
  defaultProfileId: string | null
  legacy?: Record<string, unknown>
}

export type SecretRef = {
  ref: string
  label: string
  kind: string
  source: string
  locator: string
  resolved?: boolean | null
}

export type VaultConfig = {
  secrets: SecretRef[]
  legacy?: Record<string, unknown>
}

export type UsageHooks = {
  trackUsage: boolean
  perAgentBreakdown: boolean
  monthlyBudgetUsd: number | null
  alertThresholdPct: number
  alertEmails: string[]
  webhookUrl: string | null
  webhookSecretRef: string | null
  retentionDays: number
  legacy?: Record<string, unknown>
}

export type SettingsData = {
  providers: ProvidersConfig
  engines: EnginesConfig
  botDefaults: BotDefaults
  desktops: DesktopsConfig
  vault: VaultConfig
  usageHooks: UsageHooks
}

export type SectionKey = keyof SettingsData

export const SECTION_KEYS: SectionKey[] = [
  "providers",
  "engines",
  "botDefaults",
  "desktops",
  "vault",
  "usageHooks",
]

export type SettingsCatalog = {
  providerKinds: string[]
  enginePurposes: string[]
  approvalModes: string[]
  replyStyles: string[]
  desktopKinds: string[]
  secretKinds: string[]
  secretSources: string[]
}

export type UsageSummary = {
  windowDays: number
  totalEvents: number
  byEventType: Record<string, number>
  monthlyBudgetUsd: number | null
  alertThresholdPct: number
  trackUsage: boolean
}

export const DEFAULT_CATALOG: SettingsCatalog = {
  providerKinds: ["openai", "anthropic", "google", "azure_openai", "openrouter", "ollama", "custom_openai"],
  enginePurposes: ["chat", "fast", "reasoning", "embedding", "vision"],
  approvalModes: ["ask", "edits", "auto", "full", "custom"],
  replyStyles: ["default", "concise", "detailed"],
  desktopKinds: ["browser", "computer"],
  secretKinds: ["api_key", "oauth", "webhook", "db_password", "other"],
  secretSources: ["env", "external"],
}

export const EMPTY_SETTINGS: SettingsData = {
  providers: { items: [], defaultProviderId: null },
  engines: { items: [], defaultEngineId: null },
  botDefaults: {
    approvalMode: "ask",
    defaultEngineId: null,
    fallbackEngineIds: [],
    replyStyle: "default",
    browserEnabled: false,
    memoryEnabled: true,
    maxToolSteps: 12,
    maxTurnSeconds: 120,
    maxConcurrentRuns: 5,
    dailyTokenLimit: null,
    monthlySpendLimitUsd: null,
  },
  desktops: { enabled: false, profiles: [], defaultProfileId: null },
  vault: { secrets: [] },
  usageHooks: {
    trackUsage: true,
    perAgentBreakdown: true,
    monthlyBudgetUsd: null,
    alertThresholdPct: 80,
    alertEmails: [],
    webhookUrl: null,
    webhookSecretRef: null,
    retentionDays: 90,
  },
}

/** Pick only the editable sections from an API payload (drops organizationId/updatedAt). */
export function pickSettings(data: Partial<SettingsData> | null | undefined): SettingsData {
  return {
    providers: data?.providers ?? EMPTY_SETTINGS.providers,
    engines: data?.engines ?? EMPTY_SETTINGS.engines,
    botDefaults: data?.botDefaults ?? EMPTY_SETTINGS.botDefaults,
    desktops: data?.desktops ?? EMPTY_SETTINGS.desktops,
    vault: data?.vault ?? EMPTY_SETTINGS.vault,
    usageHooks: data?.usageHooks ?? EMPTY_SETTINGS.usageHooks,
  }
}

export function uniqueId(base: string, taken: string[]): string {
  const slug =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56) || "item"
  if (!taken.includes(slug)) return slug
  let n = 2
  while (taken.includes(`${slug}-${n}`)) n += 1
  return `${slug}-${n}`
}

export function parseList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export function toNumberOrNull(text: string): number | null {
  if (!text.trim()) return null
  const n = Number(text)
  return Number.isFinite(n) ? n : null
}

/** Client-side checks mirroring the most common server validation failures. */
export function validateSettings(s: SettingsData): string | null {
  const refs = new Set(s.vault.secrets.map((x) => x.ref))
  const providerIds = new Set(s.providers.items.map((x) => x.id))
  const engineIds = new Set(s.engines.items.map((x) => x.id))
  for (const p of s.providers.items) {
    if (!p.label.trim()) return `Provider "${p.id}" needs a label`
    if (p.keyRef && !refs.has(p.keyRef)) return `Provider "${p.label}" uses an unknown secret reference`
  }
  for (const e of s.engines.items) {
    if (!e.label.trim() || !e.model.trim()) return `Engine "${e.id}" needs a label and model`
    if (!providerIds.has(e.providerId)) return `Engine "${e.label}" needs a valid provider`
  }
  if (s.botDefaults.defaultEngineId && !engineIds.has(s.botDefaults.defaultEngineId)) {
    return "Bot default engine is not configured"
  }
  for (const secret of s.vault.secrets) {
    if (!secret.label.trim() || !secret.locator.trim()) return `Secret "${secret.ref}" needs a label and locator`
  }
  for (const d of s.desktops.profiles) {
    if (!d.label.trim()) return `Desktop profile "${d.id}" needs a label`
  }
  return null
}
