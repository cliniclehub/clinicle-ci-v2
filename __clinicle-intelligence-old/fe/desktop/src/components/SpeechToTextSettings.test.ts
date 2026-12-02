// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null, api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));
const { SpeechToTextSettings } = await import("./SpeechToTextSettings");

/** What the server sends for a default install (be/ai/server/stt-config.ts); the server module cannot load in the browser's test environment. */
const STT_DEFAULTS = {
  provider: "local", model: "cohere-transcribe-arabic", languages: ["ar", "en"], defaultLanguage: "auto", maxClipSeconds: 300, timeoutMs: 60_000,
  chunkSeconds: 30, stretchLanguages: ["en"], retries: 1, runawayRatio: 0.5, splitMinSeconds: 1, mergeSeconds: 1, tokensPerSecond: 12, tokensExtra: 10, capWarningSeconds: 15, livePauseMs: 900, phraseFilter: true,
  vad: { threshold: 0.5, endThreshold: 0.35, minGapSeconds: 0.3, minSpeechSeconds: 0.25, padSeconds: 0.1 },
  lid: { minSeconds: 2, shortSeconds: 1, sureMargin: 6, maxSeconds: 10 },
  repeats: { charMax: 5, wordMax: 3, phraseMax: 3 },
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLElement;

async function mount(stt: Record<string, unknown> = {}) {
  fixture.config = { stt: { ...STT_DEFAULTS, serviceUrl: "http://speech:8000", engineUrl: "http://stt:8651/v1", ready: true, ...stt } } as unknown as ConfigStatus;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(SpeechToTextSettings)); });
}
const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.blur(); input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
}
async function choose(label: string, value: string) {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
}
const sent = () => fixture.api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT").map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);
const status = () => container.querySelector('[role="status"]')?.textContent;

beforeEach(() => { fixture.api.mockReset().mockResolvedValue({}); fixture.dispatch.mockReset(); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; container.remove(); });

describe("SpeechToTextSettings", () => {
  it.each([
    [{}, "Ready"],
    [{ ready: false, reason: "off" }, "Off"],
    [{ ready: false, reason: "not-configured" }, "Set the speech service address."],
    [{ ready: false, reason: "no-key" }, "Add a Fish Audio key."],
    [{ ready: false, reason: "data-protection", hop: "speech:engine" }, "Data protection does not allow the speech engine."],
    [{ ready: false, reason: "data-protection", hop: "speech:local" }, "Data protection does not allow the speech service."],
    [{ ready: false, reason: "data-protection", hop: "speech:fish" }, "Data protection does not allow Fish Audio."],
  ])("shows %j as %s", async (stt, text) => {
    await mount(stt);
    expect(status()).toBe(text);
  });

  it("saves the provider, and shows the two addresses only for the local one", async () => {
    await mount();
    expect(field("Speech service address")).not.toBeNull();
    expect(field("Speech engine address")).not.toBeNull();
    await choose("Provider", "fish");
    expect(sent()).toEqual([["/api/config", { stt: { provider: "fish" } }]]);
    await act(async () => root!.unmount());
    container.remove();
    await mount({ provider: "fish" });
    expect(field("Speech service address")).toBeNull();
    expect(field("Speech engine address")).toBeNull();
  });

  it("saves an address when it changes", async () => {
    await mount();
    await type("Speech service address", "http://127.0.0.1:9000");
    expect(sent()).toEqual([["/api/config", { stt: { serviceUrl: "http://127.0.0.1:9000" } }]]);
  });

  it("saves the languages as a list, and offers Auto and those languages as the default", async () => {
    await mount();
    expect([...container.querySelectorAll<HTMLOptionElement>('select[aria-label="Default language"] option')].map((option) => option.value)).toEqual(["auto", "ar", "en"]);
    await type("Languages", " ar, en ,fr ");
    expect(sent()).toEqual([["/api/config", { stt: { languages: ["ar", "en", "fr"] } }]]);
    await choose("Default language", "ar");
    expect(sent()[1]).toEqual(["/api/config", { stt: { defaultLanguage: "ar" } }]);
  });

  it("shows the timeout in seconds and saves milliseconds", async () => {
    await mount();
    expect(field("Timeout (seconds)").value).toBe("60");
    await type("Timeout (seconds)", "45");
    expect(sent()).toEqual([["/api/config", { stt: { timeoutMs: 45_000 } }]]);
  });

  it("sends a whole nested object when one of its numbers changes, because the merge is shallow", async () => {
    await mount({ vad: { ...STT_DEFAULTS.vad, threshold: 0.6 } });
    expect(field("VAD threshold")).toBeNull();
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Fine tuning"))!.click(); });
    await type("VAD threshold", "0.7");
    expect(sent()).toEqual([["/api/config", { stt: { vad: { ...STT_DEFAULTS.vad, threshold: 0.7 } } }]]);
    await type("Repeated characters allowed", "4");
    expect(sent()[1]).toEqual(["/api/config", { stt: { repeats: { ...STT_DEFAULTS.repeats, charMax: 4 } } }]);
  });

  it("tunes how chunks are cut, how often a chunk is sent again, and when a runaway is split", async () => {
    await mount();
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Fine tuning"))!.click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="One chunk per stretch of speech: en"]')!.click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="One chunk per stretch of speech: ar"]')!.click(); });
    await type("Times a failed chunk is sent again", "0");
    await type("Shortest text share before a chunk counts as runaway", "0.4");
    await type("Shortest runaway chunk to split (seconds)", "2");
    await type("Shortest stretch sent alone (seconds)", "0.5");
    expect(sent().map(([, body]) => body)).toEqual([
      { stt: { stretchLanguages: [] } }, { stt: { stretchLanguages: ["en", "ar"] } }, { stt: { retries: 0 } }, { stt: { runawayRatio: 0.4 } }, { stt: { splitMinSeconds: 2 } }, { stt: { mergeSeconds: 0.5 } },
    ]);
  });

  it("sets how many seconds before the cap the recording warns, from 0 to 120", async () => {
    await mount();
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Fine tuning"))!.click(); });
    await type("Warn before the cap (seconds)", "30");
    expect(sent()).toEqual([["/api/config", { stt: { capWarningSeconds: 30 } }]]);
  });

  it("sets the pause that sends a phrase while recording, from 0 (off) to 10 000 ms", async () => {
    await mount();
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Fine tuning"))!.click(); });
    await type("Pause that sends a phrase (ms, 0 = off)", "0");
    await type("Pause that sends a phrase (ms, 0 = off)", "10001");
    expect(sent()).toEqual([["/api/config", { stt: { livePauseMs: 0 } }]]);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a number from 0 to 10000.");
  });

  it("refuses a recording length out of range without sending it", async () => {
    await mount();
    await type("Longest recording (seconds)", "0");
    expect(sent()).toEqual([]);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a number from 1 to 3600.");
  });

  describe("Test", () => {
    const verdict = () => container.querySelectorAll('[role="status"]')[1]?.textContent;
    const test = async () => {
      await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Test")!.click(); });
    };
    const allowed = [{ id: "speech:local", allowed: true }, { id: "speech:engine", allowed: true }];

    it("asks the server and shows the languages the speech engine supports", async () => {
      await mount();
      fixture.api.mockResolvedValue({ ok: true, version: "1.2.3", supportedLanguages: ["ar", "en"], hops: allowed });
      await test();
      expect(fixture.api).toHaveBeenCalledWith("/api/speech/test", { method: "POST" });
      expect(verdict()).toBe("Working. Languages: ar, en.");
    });

    it("says Fish Audio works when it has a key, with no languages to list", async () => {
      await mount({ provider: "fish" });
      fixture.api.mockResolvedValue({ ok: true });
      await test();
      expect(verdict()).toBe("Working.");
    });

    it("names the hop data protection refuses, else says the service did not answer", async () => {
      await mount();
      fixture.api.mockResolvedValue({ ok: false, hops: [allowed[0], { id: "speech:engine", allowed: false, reason: "local-only" }] });
      await test();
      expect(verdict()).toBe("Data protection does not allow the speech engine.");
      fixture.api.mockResolvedValue({ ok: false, hops: allowed });
      await test();
      expect(verdict()).toBe("The speech service did not answer.");
      fixture.api.mockResolvedValue({ ok: false });
      await test();
      expect(verdict()).toBe("The speech service did not answer.");
    });

    it("shows the server's own words when it refuses the test", async () => {
      await mount();
      fixture.api.mockRejectedValue(new Error("Speech to text is turned off here."));
      await test();
      expect(verdict()).toBe("Speech to text is turned off here.");
    });
  });
});
