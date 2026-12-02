// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ stt: undefined as unknown, speechStart: vi.fn(), transcribing: undefined as undefined | (() => void) }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], config: { stt: fixture.stt }, instances: [{
      instanceId: "fake", driverKind: "claude", displayName: "Fake", capabilities: {},
    }] },
    dispatch: vi.fn(),
  }) };
});
vi.mock("@/lib/server-speech", () => ({
  serverSpeech: {
    speechStart: fixture.speechStart,
    speechStop: vi.fn().mockResolvedValue(undefined),
    speechFinish: vi.fn().mockResolvedValue(undefined),
    onSpeechTranscript: () => () => {},
    onSpeechTranscribing: (cb: () => void) => { fixture.transcribing = cb; return () => {}; },
    onSpeechEnd: () => () => {},
  },
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-slash-skills", () => ({ useSlashSkills: () => [] }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./DesktopCapabilities", async () => {
  const { initialDesktopCapabilities } = await import("@/lib/desktop");
  return { useDesktopCapabilities: () => ({ capabilities: initialDesktopCapabilities(), ready: true }) };
});

import { Composer } from "./Composer";

const bot: Bot = {
  id: "language-bot", threadId: "language-thread", name: "Fixture", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const STT = { ready: true, provider: "local", languages: ["ar", "en"], defaultLanguage: "auto", maxClipSeconds: 300, timeoutMs: 60_000 };

describe("the dictation language button in the real composer", () => {
  let root: Root;
  let container: HTMLDivElement;
  const autoName = () => t("composer.dictation.language", { name: t("composer.dictation.languageAuto") });
  const languageButton = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Dictation language"]');
  const mount = (stt: unknown) => {
    fixture.stt = stt;
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
    Object.assign(window, { isSecureContext: true });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
    fixture.speechStart.mockReset().mockResolvedValue(undefined);
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("cycles Auto, then each language the server offers, naming it in the app's language", () => {
    mount(STT);
    expect(languageButton()!.textContent).toBe(t("composer.dictation.autoShort"));
    expect(languageButton()!.getAttribute("aria-label")).toBe(autoName());
    flushSync(() => languageButton()!.click());
    expect(languageButton()!.textContent).toBe("AR");
    expect(languageButton()!.getAttribute("aria-label")).toBe(t("composer.dictation.language", { name: "Arabic" }));
    expect(languageButton()!.title).toBe(t("composer.dictation.language", { name: "Arabic" }));
    flushSync(() => languageButton()!.click());
    expect(languageButton()!.textContent).toBe("EN");
    flushSync(() => languageButton()!.click());
    expect(languageButton()!.textContent).toBe(t("composer.dictation.autoShort"));
  });

  it("starts dictation in the chosen language and cannot be changed while recording", () => {
    mount(STT);
    flushSync(() => languageButton()!.click());
    flushSync(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.dictation.start")}"]`)!.click());
    expect(fixture.speechStart).toHaveBeenCalledWith({ language: "ar", maxMs: 300_000, uploadTimeoutMs: 70_000, livePauseMs: 900, minPhraseMs: 2000 });
    expect(languageButton()!.disabled).toBe(true);
  });

  it("turns the mic into a disabled Transcribing button while the clip is converted, and warns before the cap", async () => {
    vi.useFakeTimers();
    mount({ ...STT, maxClipSeconds: 30 });
    flushSync(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.dictation.start")}"]`)!.click());
    await act(async () => {}); // the mic is open once speechStart resolves; the countdown starts there
    flushSync(() => { vi.advanceTimersByTime(20_000); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("composer.dictation.capWarning", { seconds: 10 }));
    flushSync(() => fixture.transcribing!());
    const mic = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.dictation.transcribing")}"]`)!;
    expect(mic.disabled).toBe(true);
    expect(mic.querySelector(".animate-spin")).not.toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    vi.useRealTimers();
  });

  it("is not shown for a single language, or when the server is not the listener", () => {
    mount({ ...STT, languages: ["ar"] });
    expect(languageButton()).toBeNull();
    flushSync(() => root.unmount());
    mount({ ...STT, ready: false });
    expect(languageButton()).toBeNull();
  });
});
