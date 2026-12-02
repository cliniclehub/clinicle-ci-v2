import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { activePackComplete, setLocale } from "@/lib/i18n";

import ar from "./ar.json";
import en from "./en.json";

// The Arabic pack, checked key by key for what the generator's own checks let through: Arabic-Indic digits, direction
// marks, English left in place, arrows that point the wrong way in a right-to-left line, and the fixed terms of the
// glossary (generate-locale.mjs LOCALE_TERMS.ar). Each check covers the keys ar.json has; the pack fills in group by group.
const english = en as Record<string, string>;
const arabic = ar as Record<string, string>;
const translated = Object.keys(arabic);

const GENERATOR = fileURLToPath(new URL("../../../../devops/scripts/agent-app/generate-locale.mjs", import.meta.url));
const { validateTranslationCatalog } = (await import(GENERATOR)) as {
  validateTranslationCatalog(source: object, translation: object): string[];
};

/** Keys whose Arabic is rightly all Latin letters: a name, code, or a unit, exactly as English writes it. */
const LATIN_ONLY: Record<string, "name" | "code" | "unit"> = {
  "accounts.chatgpt": "name",
  "accounts.claude": "name",
  "activity.what.bot-api": "name",
  "apps.x.title": "name",
  "dataRoom.coneshare": "name",
  "botAccess.cloud.boat": "name",
  "botAccess.cloud.serverPlaceholder": "code",
  "botApi.title": "name",
  "botPanel.page.slack": "name",
  "call.live.provider.azure": "name",
  "call.live.provider.fish": "name",
  "call.live.provider.openai": "name",
  "chat.activity.sizeKb": "unit",
  "chat.activity.sizeMb": "unit",
  "claudeBedrock.rowSubtitle": "code",
  "claudeBedrock.title": "name",
  "cloudBuy.applePay": "name",
  "cloudBuy.googlePay": "name",
  "cloudSend.list.onePassword": "name",
  "cloudSignIn.claude": "name",
  "cloudSignIn.codex": "name",
  "cloudSignIn.grok": "name",
  "common.emailPlaceholder": "code",
  "computer.android.usb": "code",
  "computer.tab.android": "name",
  "connect.found": "name",
  "connect.found.https": "code",
  "connect.found.tailscale": "name",
  "data.card.exportCsv": "code",
  "data.card.exportParquet": "code",
  "data.card.exportXlsx": "code",
  "data.card.sql": "code",
  "data.editor.label": "code",
  "data.grid.null": "code",
  "decider.provider.jev": "name",
  "decider.provider.openrouter": "name",
  "desktopViewer.keyCtrlAltDel": "code",
  "desktopViewer.keyEscape": "code",
  "desktopViewer.keyTab": "code",
  "email.securityStarttls": "code",
  "email.securityTls": "code",
  "keys.cerebras.link": "name",
  "keys.meta.link": "name",
  "keys.purpose.deepseek": "name",
  "knowledgeBase.kind.docx": "name",
  "knowledgeBase.kind.html": "name",
  "knowledgeBase.kind.pdf": "name",
  "knowledgeBase.kind.pptx": "name",
  "knowledgeBase.kind.xlsx": "name",
  "lmStudio.title": "name",
  "logins.sitePlaceholder": "code",
  "modelgoOffer.name": "name",
  "ollama.title": "name",
  "onboarding.import.source.claudeCode": "name",
  "onboarding.import.source.claudeDesktop": "name",
  "onboarding.import.source.codex": "name",
  "onboarding.import.source.cursor": "name",
  "onboarding.import.source.gemini": "name",
  "pair.versionLine": "code",
  "phone.code.e2e.relay": "name",
  "phone.code.e2e.tailscale": "name",
  "pro.name": "name",
  "remote.devices.route.tailscale": "name",
  "remote.devices.route.wifi": "name",
  "remote.phones.platform.android": "name",
  "remote.phones.platform.ios": "name",
  "servers.transport.https": "code",
  "servers.transport.tailscale": "name",
  "settings.font.inter": "name",
  "settings.font.poppins": "name",
  "settings.knowledge.enginePython": "name",
  "settings.logins.onePassword.title": "name",
  "settings.section.cloudAccount": "name",
  "settings.threadCleanup.cap.unit": "unit",
  "templates.githubPlaceholder": "code",
  "vm.host.mac": "name",
  "voice.chatterboxLabel": "name",
  "voice.elevenlabs.label": "name",
  "voice.fish.label": "name",
  "voice.grok.label": "name",
};

const PLACEHOLDER = /\{\w+\}/g;
const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u;
const LATIN_LETTER = /(?=\p{L})\p{Script=Latin}/u;
const ARABIC_DIGIT = /[٠-٩۰-۹]/;
// Left-to-right and right-to-left marks, the Arabic letter mark, embeddings, overrides and isolates.
const DIRECTION_CONTROL = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;
// Arabic presentation forms A and B: shaping is the font's job, never the text's.
const PRESENTATION_FORM = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;

const count = (text: string, mark: string) => text.split(mark).length - 1;

/** The nearest letter before and after each `mark`, skipping spaces, punctuation and placeholders. */
function neighbours(text: string, mark: string): Array<[string | undefined, string | undefined]> {
  const letters = [...text.replace(PLACEHOLDER, " ")];
  const found: Array<[string | undefined, string | undefined]> = [];
  letters.forEach((character, index) => {
    if (character !== mark) return;
    const before = letters.slice(0, index).reverse().find((c) => /\p{L}/u.test(c));
    const after = letters.slice(index + 1).find((c) => /\p{L}/u.test(c));
    found.push([before, after]);
  });
  return found;
}

describe("the Arabic pack", () => {
  it("has the placeholders English has, under keys English has", () => {
    expect(validateTranslationCatalog(english, arabic)).toEqual([]);
  });

  it("has every English key, so the language picker shows it as complete", () => {
    expect(Object.keys(english).filter((key) => !Object.hasOwn(arabic, key))).toEqual([]);
    setLocale("ar");
    try {
      expect(activePackComplete()).toBe(true);
    } finally {
      setLocale("en");
    }
  });

  it("writes digits 0-9, and no direction marks or presentation forms", () => {
    const problems = translated.flatMap((key) => {
      const value = arabic[key]!;
      return [
        ARABIC_DIGIT.test(value) && !ARABIC_DIGIT.test(english[key]!) ? `${key}: Arabic-Indic digit` : "",
        DIRECTION_CONTROL.test(value) ? `${key}: direction control character` : "",
        PRESENTATION_FORM.test(value) ? `${key}: Arabic presentation form` : "",
      ].filter(Boolean);
    });
    expect(problems).toEqual([]);
  });

  it("is in Arabic wherever English has words, but for names, code and units", () => {
    const untranslated = translated.filter((key) =>
      /\p{L}/u.test(english[key]!.replace(PLACEHOLDER, "")) && !ARABIC_LETTER.test(arabic[key]!) && !Object.hasOwn(LATIN_ONLY, key));
    expect(untranslated).toEqual([]);
    const stale = Object.keys(LATIN_ONLY).filter((key) => !Object.hasOwn(english, key) || ARABIC_LETTER.test(arabic[key] ?? ""));
    expect(stale).toEqual([]);
  });

  it("points an arrow between Arabic words to the left, and keeps another product's English menu path as written", () => {
    const problems = translated.flatMap((key) => {
      const value = arabic[key]!;
      const source = english[key]!;
      const wrong: string[] = [];
      if (count(value, "←") + count(value, "→") !== count(source, "→")) wrong.push(`${key}: ← and → do not add up to English's →`);
      if (count(value, "‹") + count(value, "›") !== count(source, "›")) wrong.push(`${key}: ‹ and › do not add up to English's ›`);
      for (const mark of ["→", "›"]) {
        if (neighbours(value, mark).some(([before, after]) => before && after && ARABIC_LETTER.test(before) && ARABIC_LETTER.test(after))) {
          wrong.push(`${key}: ${mark} between Arabic words`);
        }
      }
      for (const mark of ["←", "‹"]) {
        if (neighbours(value, mark).some(([before, after]) => before && after && LATIN_LETTER.test(before) && LATIN_LETTER.test(after))) {
          wrong.push(`${key}: ${mark} between Latin words`);
        }
      }
      return wrong;
    });
    expect(problems).toEqual([]);
  });

  it("uses the glossary's words for the approval levels and buttons, access levels, the Chief of Staff and the Knowledge Base", () => {
    const fixed: Record<string, string> = {
      "approvalMode.ask.label": "طلب الموافقة",
      "approvalMode.edits.label": "قبول التعديلات تلقائيًا",
      "approvalMode.auto.label": "الموافقة نيابةً عني",
      "approvalMode.full.label": "وصول كامل",
      "approvalMode.custom.label": "مخصص (config.toml)",
      "departmentPeople.access.view": "يمكن العرض",
      "departmentPeople.access.chat": "يمكن المحادثة",
      "departmentPeople.access.edit": "يمكن التعديل",
      "sidebar.bot.chiefOfStaff": "كبير الموظفين",
      "chat.chiefOfStaff": "كبير الموظفين",
      "permissions.chief.title": "كبير الموظفين",
      "knowledgeBase.title": "قاعدة المعرفة",
      "approval.action.allowOnce": "السماح مرة واحدة",
      "approval.action.alwaysAllow": "السماح دائمًا",
      "approval.action.deny": "رفض",
      "approval.status.denied": "مرفوض",
    };
    const present = Object.keys(fixed).filter((key) => Object.hasOwn(arabic, key));
    expect(Object.fromEntries(present.map((key) => [key, arabic[key]]))).toEqual(Object.fromEntries(present.map((key) => [key, fixed[key]])));
    if (Object.hasOwn(arabic, "approvalMode.antigravity.label")) expect(arabic["approvalMode.antigravity.label"]).toContain("وصول كامل");

    const buttons = ["allowOnce", "alwaysAllow", "alwaysAllowCommand", "alwaysAllowSession", "deny", "cancelTurn"]
      .map((name) => arabic[`approval.action.${name}`]).filter((value) => value !== undefined);
    expect(new Set(buttons).size).toBe(buttons.length);
  });

  it("never joins an Arabic letter to a Latin word or a placeholder", () => {
    // These placeholders are filled with text that starts with its own space (" (…)"), so English writes them straight
    // after a letter («usage limit{detail}») and the Arabic must too. Every other placeholder needs a space before it.
    const selfSpaced = new Set(["{detail}", "{details}", "{said}"]);
    const joined = translated.filter((key) => [...arabic[key]!.matchAll(/(?=\p{L})\p{Script=Arabic}\p{M}*(?:(?=\p{L})\p{Script=Latin}|(\{\w+\}))/gu)]
      .some(([, placeholder]) => placeholder === undefined || !selfSpaced.has(placeholder)));
    expect(joined).toEqual([]);
  });

  it("keeps the product and brand names as English writes them", () => {
    const names = ["Clinicle Intelligence", "Claude", "Codex", "Ollama", "MCP", "GitHub"];
    const lost = translated.flatMap((key) =>
      names.filter((name) => english[key]!.includes(name) && !arabic[key]!.includes(name)).map((name) => `${key}: ${name}`));
    expect(lost).toEqual([]);
  });
});
