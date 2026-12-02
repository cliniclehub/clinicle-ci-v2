// The Access Map as Ada (an Admin) and the per-person orchestrator as Dana and Rami, in the real app on the isolated
// Team Cloud of testing/access-map-fixture.ts. Every page is the whole app in a headless Chrome whose requests reach the
// Team Cloud as that person. A picture whose route or screen this build lacks is not taken; the run then ends with
// the list of what is missing and exits 1.
// Run: node --experimental-strip-types devops/scripts/agent-app/verify-access-map.ts --shots <dir> [--only <shot,shot>]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ACCESS_MAP_PATH, MY_ORCHESTRATOR_PATH, ORCHESTRATORS_PATH } from "../../../be/ai/shared/access-map.ts";
import { CLINIC_BOTS, CLINIC_GROUPS, CLINIC_PEOPLE, CLINIC_QUESTIONS, clinicBotsOf, type ClinicPerson } from "./testing/access-map-clinic.ts";
import { launchAccessMapFixture, seedClinic, type AccessMapFixture } from "./testing/access-map-fixture.ts";
import { mountPreview, type MountedPreview } from "./testing/preview-fixture.ts";

const at = process.argv.indexOf("--shots");
if (at === -1 || !process.argv[at + 1]) throw new Error("--shots <dir> is required");
const shots = resolve(process.argv[at + 1]!);
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt === -1 ? null : new Set((process.argv[onlyAt + 1] ?? "").split(",").filter(Boolean));
const CHROME = process.env.OMB_CDP_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const SUBJECT = /^\/api\/(?:agent-platform|orchestrators|bots)\//;

/** What the Access Map page and the User's orchestrator render, for finding and reading them. */
const UI = {
  mapEntry: '[data-sidebar-nav="access-map"]',
  map: '[data-access-map-page]:not([data-access-map-page="denied"])',
  orchestratorEntry: "[data-sidebar-orchestrator]",
  orchestrator: "[data-my-orchestrator]",
  orchestratorBot: "[data-orchestrator-bot]",
  composer: "[data-my-orchestrator] textarea",
  send: '[data-my-orchestrator] button[type="submit"]',
};
const DISMISS_OFFER = `(() => { const button = [...document.querySelectorAll('[data-notice="boat-offer"] button')].find((entry) => entry.textContent.trim() === "Not now");
  button?.click(); return Boolean(button); })()`;

class Missing extends Error {}

/** One page of a headless Chrome over the DevTools protocol. */
async function openChrome(profile: string) {
  const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--use-mock-keychain",
    `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });
  let port = "";
  for (let i = 0; i < 100 && !port; i++) {
    await delay(100);
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]!.trim(); } catch {}
  }
  if (!port) { chrome.kill(); throw new Error(`Chrome did not start from ${CHROME}; set OMB_CDP_CHROME to its binary`); }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(targets.find((target) => target.type === "page")!.webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  let next = 0;
  const waiting = new Map<number, { done: (value: any) => void; fail: (error: Error) => void }>();
  const refused: string[] = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    const response = message.method === "Network.responseReceived" ? message.params.response : null;
    if (response && response.status >= 400 && SUBJECT.test(new URL(response.url).pathname)) refused.push(`${response.status} ${new URL(response.url).pathname}`);
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    if (message.error) call.fail(new Error(message.error.message)); else call.done(message.result);
  };
  const send = (method: string, params: object = {}) => new Promise<any>((done, fail) => {
    const id = ++next;
    waiting.set(id, { done, fail });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
  const until = async (expression: string, what: string, timeoutMs = 30_000) => {
    const end = Date.now() + timeoutMs;
    while (!(await evaluate(expression).catch(() => false))) {
      if (Date.now() > end) throw new Error(`${what} never showed`);
      await delay(200);
    }
  };
  const size = (viewport: { width: number; height: number }) => send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 2, mobile: false });
  await send("Network.enable");
  return {
    evaluate, until, size,
    refusals: () => refused.splice(0),
    async open(url: string) {
      await size(DESKTOP);
      await send("Page.navigate", { url });
      await until("Boolean(document.querySelector('[data-sidebar-bot-row]'))", "the sidebar", 60_000);
    },
    /** A screen this build must have: its absence is reported as missing, not as a failure of the run's own steps. */
    async need(selector: string, what: string, timeoutMs = 20_000) {
      await until(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, what, timeoutMs)
        .catch(() => { throw new Missing(`${what} (${selector}) is not in this build of the app`); });
    },
    async click(selector: string, what: string) {
      await this.need(selector, what);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
    },
    async type(selector: string, text: string) {
      await evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); field.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(text)});
        field.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    },
    text: (selector: string) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`) as Promise<string>,
    async shoot(file: string) {
      await delay(700);
      if (await evaluate(DISMISS_OFFER)) await delay(500);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
      console.log(file);
    },
    close() { socket.close(); chrome.kill(); },
  };
}
type Page = Awaited<ReturnType<typeof openChrome>>;

type Route = "map" | "roster" | "chat";
const ROUTE_OF: Record<Route, string> = {
  map: `GET ${ACCESS_MAP_PATH}`,
  roster: `GET ${MY_ORCHESTRATOR_PATH}`,
  chat: `${ORCHESTRATORS_PATH}/<bot>/chat`,
};
type Shot = { name: string; who: ClinicPerson; query: string; needs: Route[]; act: (page: Page) => Promise<void> };

const names = (who: ClinicPerson) => clinicBotsOf(who).map((key) => CLINIC_BOTS[key].name);
const others = (who: ClinicPerson) => Object.values(CLINIC_BOTS).map(({ name }) => name).filter((name) => !names(who).includes(name));

async function openMap(page: Page) {
  await page.click(UI.mapEntry, "The Access Map's entry in the sidebar");
  await page.need(UI.map, "The Access Map page");
  const shown = await page.until(`(() => { const text = document.querySelector(${JSON.stringify(UI.map)}).innerText;
    return ${JSON.stringify([...Object.values(CLINIC_GROUPS).map(({ name }) => name), ...Object.values(CLINIC_BOTS).map(({ name }) => name)])}.every((name) => text.includes(name)); })()`,
  "every seeded group and bot on the map").then(() => true, () => false);
  if (!shown) throw new Error(`the Access Map does not show every seeded group and bot: ${(await page.text(UI.map)).slice(0, 400)}`);
}

async function openOrchestrator(page: Page, who: ClinicPerson) {
  if (await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(UI.mapEntry)}))`)) throw new Error(`${who} is offered the Access Map, which is for admins only`);
  await page.click(UI.orchestratorEntry, "The orchestrator's row in the sidebar");
  await page.need(UI.orchestrator, "The User's orchestrator screen");
  await page.until(`document.querySelectorAll(${JSON.stringify(UI.orchestratorBot)}).length === ${names(who).length}`, `${who}'s ${names(who).length} bots`);
  const shown = await page.text(UI.orchestrator);
  const absent = names(who).filter((name) => !shown.includes(name));
  const extra = others(who).filter((name) => shown.includes(name));
  if (absent.length || extra.length) throw new Error(`${who}'s orchestrator shows the wrong bots: missing ${absent.join(", ") || "none"}, extra ${extra.join(", ") || "none"}`);
}

async function askAdultDose(page: Page) {
  const { adultDose } = CLINIC_QUESTIONS;
  await page.need(UI.composer, "The orchestrator's question box");
  await page.type(UI.composer, adultDose.question);
  await page.click(UI.send, "The orchestrator's Send button");
  await page.until(`document.querySelector(${JSON.stringify(UI.orchestrator)}).innerText.includes(${JSON.stringify(adultDose.quote)})`, "the cited answer", 60_000);
}

const SHOTS: Shot[] = [
  { name: "access-map-ada", who: "ada", query: "mode=advanced", needs: ["map"], act: openMap },
  { name: "access-map-ada-dark", who: "ada", query: "mode=advanced&skin=midnight", needs: ["map"], act: openMap },
  { name: "access-map-ada-390", who: "ada", query: "mode=advanced", needs: ["map"], act: async (page) => { await openMap(page); await page.size(PHONE); } },
  { name: "orchestrator-dana", who: "dana", query: "mode=simple", needs: ["roster", "chat"], act: (page) => openOrchestrator(page, "dana") },
  { name: "orchestrator-dana-answer", who: "dana", query: "mode=simple", needs: ["roster", "chat"], act: async (page) => { await openOrchestrator(page, "dana"); await askAdultDose(page); } },
  { name: "orchestrator-dana-390", who: "dana", query: "mode=simple", needs: ["roster", "chat"], act: async (page) => {
    await openOrchestrator(page, "dana"); await page.size(PHONE); await askAdultDose(page);
  } },
  { name: "orchestrator-rami-two-groups", who: "rami", query: "mode=simple", needs: ["roster", "chat"], act: (page) => openOrchestrator(page, "rami") },
];

async function served(fixture: AccessMapFixture, orchestrator: string): Promise<Record<Route, boolean>> {
  return {
    map: typeof (await fixture.as("ada", "GET", ACCESS_MAP_PATH)).body?.revision === "string",
    roster: (await fixture.as("dana", "GET", MY_ORCHESTRATOR_PATH)).status === 200,
    chat: (await fixture.as("dana", "GET", `${ORCHESTRATORS_PATH}/${orchestrator}/chat`)).status === 200,
  };
}

const fixture = await launchAccessMapFixture();
const profile = mkdtempSync(join(tmpdir(), "omb-access-map-chrome-"));
const missing: string[] = [];
let chrome: Page | undefined;
let ui: MountedPreview | undefined;
try {
  const seeded = await seedClinic(fixture.as);
  for (const who of Object.keys(CLINIC_PEOPLE) as ClinicPerson[]) {
    const own = ((await fixture.ok(who, "GET", "/api/bots?messages=0")).bots as Array<{ id: string; defaultBot?: { person?: string } }>).find((bot) => bot.defaultBot?.person === CLINIC_PEOPLE[who].email);
    if (own) await fixture.ok(who, "PATCH", `/api/bots/${own.id}`, { welcomed: true });
  }
  const routes = await served(fixture, seeded.orchestrator);
  mkdirSync(shots, { recursive: true });
  let serving: ClinicPerson | null = null;
  for (const shot of SHOTS.filter((entry) => !only || only.has(entry.name))) {
    const absent = shot.needs.filter((route) => !routes[route]);
    if (absent.length) {
      missing.push(`${shot.name}: the server does not serve ${absent.map((route) => ROUTE_OF[route]).join(" or ")}`);
      continue;
    }
    chrome ??= await openChrome(profile);
    if (serving !== shot.who) {
      await ui?.close();
      ui = await mountPreview({ info: { url: fixture.team.base } }, { entry: "/devops/scripts/agent-app/testing/team-access-preview.tsx", route: "/__team-access.html",
        title: "Access Map", logLevel: "warn", proxyHeaders: fixture.headersFor(shot.who) });
      serving = shot.who;
      await chrome.open(ui.previewUrl);
      await chrome.evaluate("sessionStorage.clear(); localStorage.clear(); true");
      chrome.refusals();
    }
    await chrome.open(`${ui!.previewUrl}?${shot.query}`);
    try {
      await shot.act(chrome);
    } catch (error) {
      await chrome.shoot(join(shots, `${shot.name}-failed.png`));
      if (error instanceof Missing) { missing.push(`${shot.name}: ${error.message}`); continue; }
      throw new Error(`${shot.name}: ${error instanceof Error ? error.message : String(error)} (refused: ${chrome.refusals().join(", ") || "nothing"})`);
    }
    await chrome.shoot(join(shots, `${shot.name}.png`));
    const refusals = chrome.refusals();
    if (refusals.length) throw new Error(`${shot.name}: the app was refused ${refusals.join(", ")}`);
  }
} finally {
  chrome?.close();
  await ui?.close();
  await fixture.close();
  await delay(300);
  rmSync(profile, { recursive: true, force: true });
}
if (missing.length) {
  console.error(`Not taken, because this build lacks what they show (run again once the Access Map is integrated):\n  ${missing.join("\n  ")}`);
  process.exitCode = 1;
}
