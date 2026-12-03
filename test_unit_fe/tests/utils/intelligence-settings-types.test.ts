import { describe, expect, it } from "vitest"

import {
  EMPTY_SETTINGS,
  parseList,
  pickSettings,
  toNumberOrNull,
  uniqueId,
  validateSettings,
  type SettingsData,
} from "@/components/intelligence-settings/settings-types"

function withSettings(patch: Partial<SettingsData>): SettingsData {
  return { ...EMPTY_SETTINGS, ...patch }
}

describe("intelligence settings helpers", () => {
  it("builds unique slug ids", () => {
    expect(uniqueId("OpenAI Prod", [])).toBe("openai-prod")
    expect(uniqueId("openai", ["openai", "openai-2"])).toBe("openai-3")
    expect(uniqueId("!!!", [])).toBe("item")
  })

  it("parses lists and numbers", () => {
    expect(parseList("a, b\n c,,")).toEqual(["a", "b", "c"])
    expect(toNumberOrNull("")).toBeNull()
    expect(toNumberOrNull("2.5")).toBe(2.5)
    expect(toNumberOrNull("abc")).toBeNull()
  })

  it("fills defaults when sections are missing (legacy payloads)", () => {
    const picked = pickSettings({ providers: { items: [], defaultProviderId: null } })
    expect(picked.botDefaults.approvalMode).toBe("ask")
    expect(picked.vault.secrets).toEqual([])
  })

  it("accepts the empty settings", () => {
    expect(validateSettings(EMPTY_SETTINGS)).toBeNull()
  })

  it("flags dangling secret and provider references", () => {
    const provider = {
      id: "openai",
      label: "OpenAI",
      kind: "openai",
      baseUrl: null,
      enabled: true,
      keyRef: "missing",
      defaultModel: null,
      models: [],
    }
    expect(
      validateSettings(withSettings({ providers: { items: [provider], defaultProviderId: "openai" } }))
    ).toMatch(/unknown secret/)

    const engine = {
      id: "main",
      label: "Main",
      providerId: "nope",
      model: "m",
      purpose: "chat",
      enabled: true,
      temperature: null,
      maxOutputTokens: null,
    }
    expect(validateSettings(withSettings({ engines: { items: [engine], defaultEngineId: "main" } }))).toMatch(
      /valid provider/
    )
  })
})
