// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

// Advanced bot settings list Capabilities, V1's per-bot Bot Builder editor, for an administrator only.
const fixture = vi.hoisted(() => ({ admin: true as boolean | null }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("./bot-settings/useSlackManagement", () => ({ useSlackManagementUrl: () => null }));
vi.mock("./bot-settings/useBotSettingsDerived", () => ({ useBotSettingsDerived: () => ({}) }));
vi.mock("./bot-builder/BotBuilder", () => ({ BotBuilder: ({ botId }: { botId?: string }) => createElement("div", { "data-stub-bot-builder": botId }) }));
vi.mock("@/state/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/state/store")>();
  const state = { ...store.initialState, botSettingsSection: "capabilities", botSettingsExpandAccordion: true };
  return { ...store, useStore: () => ({ state, dispatch: vi.fn(), flushBotPatches: vi.fn() }) };
});
import { BotSettingsDialog } from "./BotSettingsDialog";
import { DesktopCapabilitiesProvider } from "./DesktopCapabilities";

const bot = { id: "bot-1", name: "Ops", threadId: "bot-1-main", messages: [], tasks: [] } as never as Bot;
const html = () => renderToStaticMarkup(createElement(DesktopCapabilitiesProvider, null, createElement(BotSettingsDialog, { bot })));

beforeEach(() => setLocale("en"));

describe("a bot's Capabilities section", () => {
  it("opens the Bot Builder's editor for this bot, after Model", () => {
    fixture.admin = true;
    const markup = html();
    expect(markup).toContain('data-bot-settings-section="capabilities"');
    expect(markup).toContain(">Capabilities<");
    expect(markup).toContain('data-stub-bot-builder="bot-1"');
    expect(markup.indexOf('data-bot-settings-section="model"')).toBeLessThan(markup.indexOf('data-bot-settings-section="capabilities"'));
  });

  it("is not listed for someone who is not an administrator", () => {
    for (const admin of [false, null]) {
      fixture.admin = admin;
      const markup = html();
      expect(markup).not.toContain('data-bot-settings-section="capabilities"');
      expect(markup).not.toContain("data-stub-bot-builder");
    }
  });
});
