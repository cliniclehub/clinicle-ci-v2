import { Children, createElement, isValidElement, type EffectCallback, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState, CloudPlanSnapshot } from "../../../../be/ai/shared/host/cloud-account.mjs";
import type { CloudOffer } from "../../../../be/ai/shared/host/cloud-home.mjs";
import { withTourFinished } from "@/lib/guided-tour";
import { setLocale } from "@/lib/i18n";
import { EMPTY_ONBOARDING, LOCAL_VIEWER, markWelcomeFinished, MET_CHIEF_HINT, type WelcomeViewer } from "@/lib/onboarding";
import { launchDialogShown, markLaunchDialog } from "@/lib/launch-dialogs";
import { registerDesktopPrefs } from "../../../../be/ai/shared/host/app-prefs.mjs";

const f = vi.hoisted(() => ({ values: [] as unknown[], index: 0, effects: [] as EffectCallback[], state: {} as any, dispatch: null as any, brand: "default",
  viewerEmail: undefined as string | null | undefined }));
vi.mock("./Layer", () => ({ Layer: ({ children }: { children: ReactNode }) => children, useIsTopLayer: () => () => true }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useId: () => "test-id",
  useState: (initial: unknown) => { const index = f.index++; if (!(index in f.values)) f.values[index] = typeof initial === "function" ? initial() : initial;
    return [f.values[index], (next: unknown) => { f.values[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(f.values[index]) : next; }]; },
  useEffect: (effect: EffectCallback) => { f.effects.push(effect); },
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: f.state, dispatch: f.dispatch }), api: vi.fn().mockResolvedValue({}),
  CLOUD_LINK_SETTINGS: { type: "toggleAppSettings", open: true, section: "cloudAccount", cloudLink: true } }));
vi.mock("@/lib/analytics", () => ({ emailGateDone: () => false, track: vi.fn() }));
vi.mock("./cloud-buy/NightCard", () => ({ NightCard: ({ children }: { children: unknown }) => children }));
vi.mock("./whats-new/TeamPicture", () => ({ TeamPicture: () => null }));
// Who MausBot belongs to: unknown (as before the session answers) unless a test says otherwise.
vi.mock("@/lib/default-bot", async original => ({ ...await original<typeof import("@/lib/default-bot")>(), useViewerEmail: () => f.viewerEmail }));
vi.mock("@/lib/brand", () => ({ brandStatus: () => ({ brand: { name: "Clinicle Intelligence" }, source: f.brand, file: "" }), productName: () => "Clinicle Intelligence" }));
vi.mock("./Avatar", async original => ({ ...await original<typeof import("./Avatar")>(), MausAvatar: () => null }));
vi.mock("./lazy-screens", async original => ({ ...await original<typeof import("./lazy-screens")>(), GrokMoveDialog: () => "THE MOVE DIALOG" }));
vi.mock("@/components/EngineLibrary", () => ({ engineReady: (instance: { snapshot: { state: string; authenticated?: boolean } }) =>
  instance.snapshot.state === "available" && instance.snapshot.authenticated !== false }));
import { AppNotices } from "./AppNotices";
import { BOAT_OFFER_NOTICE, GROK_MOVE_NOTICE, launchNotice, MODELGO_OFFER_NOTICE, PRODUCT_HUNT_NOTICE, PRODUCT_HUNT_UNTIL, STAR_NOTICE, WHATS_NEW_NOTICE } from "@/lib/notices";
import { BOAT_OFFER, boatClaimMailto } from "@/lib/boat-offer";
import { track } from "@/lib/analytics";
import { ADVANCED_MODE_KEY, setAdvancedMode } from "@/lib/interface-mode";
import { SIMPLE_MODE_PROMPT_KEY } from "@/lib/simple-mode-prompt";
import { ADVANCED_BACK_KEY } from "@/lib/new-look";
import { api } from "@/state/store";
import { forgetAnnouncementCards, seenKey } from "@/lib/announcements";

const DAY = 86_400_000, NOW = new Date(2026, 9, 9, 12).getTime();
const plans = [
  { tier: "starter", label: "Starter", amount: 1500, trialDays: 7 },
  { tier: "pro", label: "Pro", amount: 4900, trialDays: 7 },
  { tier: "max", label: "Max", amount: 9900, trialDays: 7 },
];
const TRIAL_OFFER: CloudOffer = { plans, recommended: "pro", creditUsd: 5, refundDays: 14 };
const PLAIN_OFFER: CloudOffer = { plans: plans.map(({ trialDays: _days, ...plan }) => plan), recommended: "pro", refundDays: 14 };
const STAR = "Enjoying Clinicle Intelligence?";
const signedOut: CloudAccountState = { status: "signed-out" };
const free: CloudAccountState = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } };
const paid = (extra: Partial<CloudAccountState> = {}): CloudAccountState => ({ ...free, entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: NOW + 30 * DAY, version: 2 }, ...extra });

let storage: Map<string, string>;
let account: CloudAccountState;
let snapshot: CloudPlanSnapshot | Error;
let offer: CloudOffer | null;
let viewer: WelcomeViewer | null;
let bridges: { cloud: Record<string, ReturnType<typeof vi.fn>>; plan: Record<string, ReturnType<typeof vi.fn>> };
let accountListeners: Set<(next: CloudAccountState) => void>;
let now: number;

const LOCAL_ORIGIN = "http://127.0.0.1:8799", MY_CLOUD = "https://omb-u-1.fly.dev", VPS = "https://bots.example.test";
type Page = "local" | "cloud" | "server";
type Handler = (event: { page: Page; returnValue?: unknown }, ...args: unknown[]) => unknown;
interface Desktop {
  handlers: Map<string, Handler>; listeners: Map<string, Handler>; saved: { seen?: string[] } | null; offered: boolean;
  /** This computer's own workspace config.json, as main reads it. */
  config: unknown;
}
let desk: Desktop;

// Main's own record for this one desktop, behind its real IPC.
function desktopMachine(): Desktop {
  const machine: Desktop = { handlers: new Map(), listeners: new Map(), saved: null, offered: true,
    config: { onboarding: { completedAt: "2026-09-01", version: 1, hintsSeen: [] } } };
  registerDesktopPrefs({
    ipcMain: { handle: (channel, handler) => void machine.handlers.set(channel, handler as Handler), on: (channel, listener) => void machine.listeners.set(channel, listener as Handler) },
    read: () => machine.saved, write: value => { machine.saved = JSON.parse(JSON.stringify(value)); }, page: event => (event as { page: Page }).page,
    cloudOffered: async () => machine.offered, localConfig: () => machine.config, now: () => now,
  });
  return machine;
}

// A page in a browser: no desktop bridge, only this file's fakes for the Cloud account and plan.
function windowOn(_origin: string, _options: { click?: boolean } = {}) {
  return { cloudAccount: bridges.cloud, cloudPlan: bridges.plan, openExternal: vi.fn(async () => true) };
}
const showWindow = (origin: string, options?: { click?: boolean }) => {
  vi.stubGlobal("window", { ogb: windowOn(origin, options), addEventListener: vi.fn(), removeEventListener: vi.fn() });
};

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const render = () => { f.index = 0; f.effects = []; return renderToStaticMarkup(createElement(AppNotices, { viewer, now: () => now })); };
async function settle(rounds = 4) { for (let i = 0; i < rounds; i++) { render(); f.effects.forEach(effect => effect()); await flush(); } return render(); }
const launch = () => { f.values = []; return settle(); };
/** The app opened again: a new window session, so nothing this launch showed holds the next one back. */
const relaunch = () => { session.clear(); return launch(); };
type Node = ReactElement<Record<string, any>>;
const nodes = (value: ReactNode): Node[] => {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  if (typeof node.type === "function") return nodes((node.type as (props: unknown) => ReactNode)(node.props));
  return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
};
const tree = () => { f.index = 0; f.effects = []; return nodes(AppNotices({ viewer, now: () => now })); };
const press = (label: string) => {
  const button = tree().find(node => node.type === "button" && (renderToStaticMarkup(node).includes(`>${label}<`) || node.props["aria-label"] === label));
  expect(button, label).toBeTruthy(); button!.props.onClick();
};
/** A bot has answered once, in this launch: what a new install has after its first chat. */
const FIRST_REPLY = [{ tasks: [{ threadId: "first", usage: { turns: 1 } }] }];
let session: Map<string, string>;
const returning = () => { f.state.bots = [{ tasks: [{ threadId: "t", createdAt: 1, usage: { turns: 2 } }] }]; };
const launchCardsSeen = () => { desk.saved = { seen: [WHATS_NEW_NOTICE] }; storage.set(MODELGO_OFFER_NOTICE, "1"); storage.set(GROK_MOVE_NOTICE, "1"); storage.set(PRODUCT_HUNT_NOTICE, "1"); storage.set(SIMPLE_MODE_PROMPT_KEY, "1"); storage.set(BOAT_OFFER_NOTICE, "1"); };
const hints = () => f.state.config.onboarding.hintsSeen as string[];

beforeEach(() => {
  // The page's announcement cards live beside the component for the session; no test inherits another's.
  forgetAnnouncementCards();
  vi.clearAllMocks(); vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubEnv("VITE_PROMOTIONS", "on");
  storage = new Map(); f.values = []; f.index = 0; f.effects = []; f.brand = "default"; f.dispatch = vi.fn(); now = NOW; desk = desktopMachine();
  setLocale("en"); viewer = LOCAL_VIEWER; account = signedOut; snapshot = { status: "none" }; offer = TRIAL_OFFER;
  session = new Map(); f.viewerEmail = undefined;
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value) });
  f.state = { connected: true, hydrated: true, bots: structuredClone(FIRST_REPLY), groups: [], routines: [], instances: [{ instanceId: "claude", snapshot: { state: "available", authenticated: true } }],
    config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-09-01", version: 1, hintsSeen: withTourFinished(undefined) } } };
  vi.mocked(api).mockImplementation(async (_path, init) => {
    const patch = JSON.parse(String((init as RequestInit).body));
    f.state.config.onboarding.hintsSeen = patch.onboarding.hintsSeen;
    return f.state.config;
  });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  // The popups, the Product Hunt card and Boat's offer start seen: the tests before their own are about the other cards.
  launchCardsSeen();
  accountListeners = new Set();
  bridges = {
    cloud: { state: vi.fn(async () => account), onState: vi.fn((listener: (next: CloudAccountState) => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); }),
      offer: vi.fn(async () => offer), begin: vi.fn(async () => account),
      signInAgain: vi.fn(async () => account), connectHome: vi.fn(async () => account), openDashboard: vi.fn(async () => account) },
    plan: { state: vi.fn(async () => { if (snapshot instanceof Error) throw snapshot; return snapshot; }), manage: vi.fn(async () => {}), noticeSeen: vi.fn(async () => {}) },
  };
  showWindow(LOCAL_ORIGIN);
  vi.stubGlobal("document", { activeElement: null, body: null, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); setLocale("en"); });





afterAll(() => {
  vi.unstubAllEnvs();
});

describe("the Clinicle build, with promotions off", () => {
  it("shows no sponsor, partner or upstream promotion to someone every one of them would otherwise reach", async () => {
    vi.stubEnv("VITE_PROMOTIONS", "");
    storage.delete(BOAT_OFFER_NOTICE); storage.delete(STAR_NOTICE); storage.delete(PRODUCT_HUNT_NOTICE); returning(); offer = { ...PLAIN_OFFER };
    const shown = [await launch(), await relaunch(), await settle()].join("\n");
    for (const promotion of ["$50 of Boat credit for you", "ModelGo is now in Clinicle Intelligence", "Move from Grok Bot", "live on Product Hunt", STAR]) {
      expect(shown, promotion).not.toContain(promotion.replace(/'/g, "&#x27;"));
    }
    vi.stubEnv("VITE_PROMOTIONS", "on");
    storage.delete(BOAT_OFFER_NOTICE); storage.delete(STAR_NOTICE);
    expect(await relaunch(), "the same person with promotions on").toContain("$50 of Boat credit for you");
  });
});

describe("the Product Hunt launch card", () => {
  const PH = "live on Product Hunt";
  const fresh = () => { storage.delete(PRODUCT_HUNT_NOTICE); };

  it("never on a branded build or an organization's desktop, never after the launch window, never over setup", async () => {
    fresh(); f.brand = "file";
    expect(await launch()).not.toContain(PH);
    f.brand = "default"; now = PRODUCT_HUNT_UNTIL;
    expect(await launch()).not.toContain(PH);
  });
});

describe("Boat's credit offer", () => {
  const TITLE = "$50 of Boat credit for you";
  const BODY = "Boat runs the cloud computers behind Clinicle Intelligence. Buy Boat's $100 plan or bigger, then tell Boat that Clinicle Intelligence sent you, and they'll add $50 in credits to your Boat account.";
  const YOURSELF = "You claim it yourself: it isn't automatic.";
  const CLAIM = "I bought it: claim my $50";
  const html = (text: string) => text.replace(/'/g, "&#x27;");
  // No Cloud trial to offer, as for every plan but Team: the Cloud's own card after the update steps aside.
  const fresh = () => { storage.delete(BOAT_OFFER_NOTICE); returning(); offer = { ...PLAIN_OFFER }; };
  const boatEvents = () => vi.mocked(track).mock.calls.filter(([name]) => name === "boat_offer").map(([, props]) => props);
  afterEach(() => { BOAT_OFFER.until = null; });

  it("never reaches a Team Cloud's member", async () => {
    fresh(); storage.delete(STAR_NOTICE);
    f.state.config.team = { id: "team-acme", name: "Acme" };
    viewer = { hosted: false, canSave: false };
    expect(await launch()).not.toContain(html(TITLE));
    delete f.state.config.team; viewer = LOCAL_VIEWER;
    expect(await relaunch(), "off a team as before").toContain(html(TITLE));
  });

  it("shows once to someone who used the app before this launch: what Boat gives, that they claim it themselves, Get Boat, the claim and Not now", async () => {
    fresh(); storage.delete(STAR_NOTICE);
    const shown = await launch();
    const words = [TITLE, BODY, YOURSELF, "Get Boat", CLAIM, "Not now"].map(html);
    for (const text of words) expect(shown).toContain(text);
    for (let i = 1; i < words.length; i++) expect(shown.indexOf(words[i - 1]!), words[i]).toBeLessThan(shown.indexOf(words[i]!));
    expect(shown).not.toContain(STAR); expect(shown).not.toContain('aria-modal="true"');
    expect(await settle()).toContain(html(TITLE));
    expect(boatEvents()).toEqual([{ action: "shown", place: "card" }]);
  });

  it("never on a first launch: not before the bots load, on a new install's first chat, in the launch its welcome or Clinicle Intelligence's card took", async () => {
    fresh(); storage.delete(STAR_NOTICE);
    f.state.bots = [];
    expect(await launch(), "nothing said yet").not.toContain(html(TITLE));
    f.state.bots = structuredClone(FIRST_REPLY);
    expect(await launch(), "the first reply came in this launch").not.toContain(html(TITLE));
    returning(); f.state.hydrated = false;
    expect(await launch(), "until the bots load nothing shows, not even the star after it").toBe("");
    f.state.hydrated = true; markWelcomeFinished();
    expect(await launch(), "the launch its welcome finished in").not.toContain(html(TITLE));
    session.clear(); markLaunchDialog("mausbot");
    expect(await launch(), "the launch Clinicle Intelligence's first card took").not.toContain(html(TITLE));
    session.clear();
    expect(await launch()).toContain(html(TITLE));
  });

  it("never during onboarding or the tour, nor while a bot or a room is working: it waits for an idle moment, and steps aside for a turn", async () => {
    fresh();
    const waits: Array<() => void> = [
      () => { f.state.welcomeOpen = true; }, () => { f.state.tourOpen = true; }, () => { f.state.config.onboarding.completedAt = undefined; },
      () => { f.state.bots[0].busy = true; }, () => { f.state.bots[0].tasks[0].busy = true; },
      () => { f.state.groups = [{ working: true }]; }, () => { f.state.groups = [{ busyBotId: "b" }]; },
    ];
    for (const wait of waits) {
      const saved = structuredClone(f.state); wait();
      expect(await launch(), wait.toString()).not.toContain(html(TITLE));
      f.state = saved;
    }
    expect(boatEvents()).toEqual([]);
    expect(await launch()).toContain(html(TITLE));
    f.state.bots[0].busy = true;
    expect(await settle(), "a turn starts while it is up").toBe("");
    f.state.bots[0].busy = false;
    expect(await settle(), "back once the turn ends, still not dismissed").toContain(html(TITLE));
    expect(storage.get(BOAT_OFFER_NOTICE)).toBeUndefined();
    expect(boatEvents()).toEqual([{ action: "shown", place: "card" }]);
  });






  it("shows in a plain browser too, where the claim goes to the browser's own mail app", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: { href: "https://bots.example.test/" } });
    viewer = { hosted: true, canSave: true }; fresh();
    expect(await launch()).toContain(html(TITLE));
    press(CLAIM); await flush();
    expect(window.location.href).toBe(boatClaimMailto());
    expect(storage.get(BOAT_OFFER_NOTICE)).toBe("1"); expect(render()).toBe("");
  });

  it("never on a branded build or an organization's desktop, and never from its end date on", async () => {
    fresh(); f.brand = "file";
    expect(await launch()).not.toContain(html(TITLE));
    f.brand = "default"; BOAT_OFFER.until = NOW + DAY;
    expect(await launch(), "before its end date").toContain(html(TITLE));
    now = NOW + DAY;
    expect(await launch(), "from its end date").not.toContain(html(TITLE));
    BOAT_OFFER.until = NOW - 1; now = NOW;
    expect(await launch(), "an end date already gone switches it off").not.toContain(html(TITLE));
    BOAT_OFFER.until = null;
    (window.ogb as Record<string, unknown>).organization = { state: async () => ({ status: "connected", organization: { id: "o", name: "Acme" } }), onState: () => () => {} };
    expect(await launch()).not.toContain(html(TITLE));
  });

});

describe("What's new after the update", () => {
  const ID = WHATS_NEW_NOTICE;
  let modal: boolean;
  const steps = () => vi.mocked(track).mock.calls.filter(([event]) => event === "whats_new").map(([, props]) => props as Record<string, unknown>);
  const seenOnDesktop = () => desk.saved?.seen ?? [];
  const on = (html: string) => /data-whats-new="(pro|team)"/.exec(html)?.[1] ?? null;
  const fresh = () => { desk = desktopMachine(); storage.delete(ID); f.state.config.onboarding.hintsSeen = withTourFinished(undefined); };
  const TITLE = { id: "whats-new-pro-title" }, DIALOG = { contains: (node: unknown) => node === TITLE };
  const tierPlan = (tier: string, extra: Partial<CloudAccountState> = {}) =>
    paid({ entitlement: { plan: "pro", tier, status: "active", expiresAt: NOW + 30 * DAY, version: 2 }, ...extra });
  const teamOffer: CloudOffer = { ...PLAIN_OFFER, plans: [...PLAIN_OFFER.plans, { tier: "team", label: "Team", amount: 16900, trialDays: 3 }] };

  beforeEach(() => {
    fresh(); modal = false; offer = teamOffer;
    vi.stubGlobal("document", { activeElement: TITLE, body: null, getElementById: () => null,
      querySelector: (selector: string) => selector === "[data-whats-new]" ? DIALOG : null,
      querySelectorAll: () => modal ? [{ closest: () => null, checkVisibility: () => true }] : [] });
  });





  it("nothing for anyone in a team, owner or member, nor while a payment is linked or needs attention or a checkout is open; the cards after it show", async () => {
    returning(); storage.delete(STAR_NOTICE);
    const team = { id: "t1", name: "Design Studio", role: "member" as const, machine: null };
    const cases: CloudAccountState[] = [paid({ teams: [team] }), { ...free, teams: [{ ...team, role: "owner" }] }, tierPlan("team"), tierPlan("business"),
      { ...free, purchase: { state: "confirming" as const } }, { ...free, entitlement: { plan: "pro", tier: "pro", status: "inactive", expiresAt: null, version: 3 } },
      { ...free, checkout: { plan: "pro", startedAt: NOW } }];
    for (const state of cases) {
      account = state;
      const html = await relaunch();
      expect(on(html), JSON.stringify(state)).toBeNull();
    }
    expect(steps()).toEqual([]); expect(seenOnDesktop()).toEqual([]);
  });










});



describe("the Move from Grok Bot popup", () => {
  const TITLE = "Move from Grok Bot", WHATS_NEW = "Meet the new Clinicle Intelligence Cloud", DIALOG = "THE MOVE DIALOG";
  let modal: boolean;
  const events = () => vi.mocked(track).mock.calls.filter(([name]) => name === "grok_move_popup").map(([, props]) => (props as { action: string }).action);
  const reads = () => vi.mocked(api).mock.calls.map(([path]) => path).filter(path => path === "/api/setup-import/grok");

  beforeEach(() => {
    modal = false;
    storage.delete(GROK_MOVE_NOTICE);
    vi.stubGlobal("document", { activeElement: null, body: null, documentElement: { dataset: {} }, getElementById: () => null,
      querySelector: (selector: string) => selector === "[data-grok-move-popup]" ? { querySelectorAll: () => [] } : null,
      querySelectorAll: () => modal ? [{ closest: () => null, checkVisibility: () => true }] : [] });
  });

  it("someone already here sees it at their next launch, a modal with the two marks, and it reads nothing on this computer", async () => {
    returning();
    const html = await launch();
    for (const text of [TITLE, "Bring your Bots here, with their skills, routines and memories.", "Let&#x27;s start", "Not now"]) expect(html).toContain(text);
    for (const part of ['role="dialog"', 'aria-modal="true"', "data-grok-move-popup"]) expect(html).toContain(part);
    expect(events()).toEqual(["shown"]);
    expect(launchNotice()).toBe(GROK_MOVE_NOTICE);
    expect(launchDialogShown(), "Clinicle Intelligence's card waits for a later launch").toBe("notices");
    expect(await settle()).toContain(TITLE);
    expect(events(), "shown is counted once").toHaveLength(1);
    expect(reads(), "showing it looks at neither Downloads nor the Grok Bot app").toEqual([]);
  });

  it("goes first in the queue, one a launch: What's new, then the rest, wait for later launches", async () => {
    returning(); desk.saved = null; storage.delete(SIMPLE_MODE_PROMPT_KEY); storage.delete(BOAT_OFFER_NOTICE); storage.delete(STAR_NOTICE);
    const first = await launch();
    expect(first).toContain(TITLE);
    for (const other of ["data-simple-mode-prompt", WHATS_NEW, STAR]) expect(first).not.toContain(other);
    press("Not now"); await flush();
    expect(render(), "nothing else after it in this launch").toBe("");
    expect(await launch(), "a reload is the same launch").toBe("");
    const second = await relaunch();
    expect(second).toContain("data-simple-mode-prompt"); expect(second).not.toContain(TITLE);
    expect(launchNotice()).not.toBe(GROK_MOVE_NOTICE);
  });

  it("never during onboarding; after a new install's welcome it follows the first messages, while the other cards keep to the first chat's quiet", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    storage.delete(STAR_NOTICE);
    f.state.bots = [{ tasks: [{ threadId: "first" }] }];
    f.state.config.onboarding = { ...EMPTY_ONBOARDING };
    expect(await launch(), "the welcome is due").toBe("");
    f.state.welcomeOpen = true;
    f.state.config.onboarding = { ...EMPTY_ONBOARDING, completedAt: "2026-11-01", version: 1, hintsSeen: [MET_CHIEF_HINT] };
    expect(await launch(), "the welcome is open").toBe("");
    f.state.welcomeOpen = false; markWelcomeFinished();
    expect(await settle(), "its first messages are still arriving").toBe("");
    expect(events()).toEqual([]);
    vi.advanceTimersByTime(6_000);
    const html = await settle();
    expect(html).toContain(TITLE); expect(html).not.toContain(STAR);
    press("Let&#x27;s start"); await flush();
    expect(render()).toContain(DIALOG);
    expect(events()).toEqual(["shown", "start"]);
    expect(storage.get(GROK_MOVE_NOTICE)).toBe("1");
  });



  it("never during a bot's turn, a dialog, a call or while a move is starting up; it comes when they end", async () => {
    returning();
    f.state.bots = [{ busy: true, tasks: [{ threadId: "t", createdAt: 1, usage: { turns: 2 } }] }];
    expect(await launch(), "a turn").toBe("");
    returning();
    modal = true;
    expect(await launch(), "another dialog").toBe("");
    modal = false;
    f.state.liveCall = { status: "connected" };
    expect(await launch(), "a call").toBe("");
    f.state.liveCall = null;
    expect(await launch()).toContain(TITLE);
  });


  it("a page newer than its desktop: main ignores the new id, and the workspace and this browser still end it for good", async () => {
    returning();
    desk.handlers.set("desktop-notices:seen", async () => undefined);
    desk.handlers.set("desktop-notices:state", async () => ({ seen: [WHATS_NEW_NOTICE], cloud: false }));
    expect(await launch()).toContain(TITLE);
    press("Not now"); await flush();
    expect(storage.get(GROK_MOVE_NOTICE)).toBe("1"); expect(hints()).toContain(GROK_MOVE_NOTICE);
    expect(await relaunch()).not.toContain(TITLE);
    storage.delete(GROK_MOVE_NOTICE);
    expect(await relaunch(), "in another browser, the workspace remembers").not.toContain(TITLE);
  });

  it("stays away from those who can't add a bot and from what isn't ours to promote: a member, a Team Cloud, a branded build", async () => {
    returning();
    viewer = { hosted: true, canSave: false };
    expect(await launch(), "a member").not.toContain(TITLE);
    viewer = LOCAL_VIEWER;
    f.state.config.team = { id: "t", name: "Acme" };
    expect(await relaunch(), "a Team Cloud").not.toContain(TITLE);
    delete f.state.config.team;
    f.brand = "file";
    expect(await relaunch(), "a branded build").not.toContain(TITLE);
  });
});

describe("the Simple mode popup after the update", () => {
  const TITLE = "Try the new Simple mode", ON = "You&#x27;re on Simple mode";
  let modal: boolean;
  const prompts = () => vi.mocked(track).mock.calls.filter(([event]) => event === "simple_mode_prompt").map(([, props]) => props);

  beforeEach(() => {
    modal = false;
    vi.stubGlobal("document", { activeElement: null, body: null, documentElement: { dataset: {} }, getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => modal ? [{ closest: () => null, checkVisibility: () => true }] : [] });
    setAdvancedMode(true);
    storage.delete(SIMPLE_MODE_PROMPT_KEY);
  });

  it("shows once in each browser, claims the launch, and never comes back once it is closed", async () => {
    const html = await launch();
    expect(html).toContain(TITLE);
    for (const part of ['role="dialog"', 'aria-modal="true"', 'role="switch"', 'aria-checked="false"', "Switch any time in Settings → General."]) expect(html).toContain(part);
    expect(prompts()).toEqual([{ action: "shown", mode: "advanced" }]);
    expect(launchDialogShown()).toBe("notices");
    expect(await settle(), "shown is counted once").toContain(TITLE);
    expect(prompts()).toHaveLength(1);
    press("Done"); await flush();
    expect(render(), "nothing else in this launch after it").toBe("");
    expect(storage.get(SIMPLE_MODE_PROMPT_KEY)).toBe("1");
    expect(prompts()).toEqual([{ action: "shown", mode: "advanced" }, { action: "closed", mode: "advanced" }]);
    session.clear();
    expect(await launch()).not.toContain(TITLE);
    expect(prompts()).toHaveLength(2);
  });

  it("changes the mode live from the popup, both ways, while its words stay", async () => {
    await launch();
    press("Simple mode"); await flush();
    expect(storage.get(ADVANCED_MODE_KEY)).toBe("0");
    const on = render();
    expect(on).toContain('aria-checked="true"'); expect(on).toContain(TITLE);
    press("Simple mode"); await flush();
    expect(storage.get(ADVANCED_MODE_KEY)).toBe("1");
    expect(render()).toContain('aria-checked="false"');
    expect(prompts().slice(1)).toEqual([{ action: "toggled", mode: "simple" }, { action: "toggled", mode: "advanced" }]);
    expect(storage.has(SIMPLE_MODE_PROMPT_KEY), "flipping never closes it").toBe(false);
  });

  it("tells someone already on Simple mode so, with the switch on", async () => {
    setAdvancedMode(false);
    const html = await launch();
    expect(html).toContain(ON); expect(html).toContain('aria-checked="true"');
    expect(prompts()).toEqual([{ action: "shown", mode: "simple" }]);
  });

  it("asks on the Cloud's own page and in a plain browser too, not only on this computer's", async () => {
    snapshot = { status: "none" }; viewer = { hosted: false, canSave: true, cloudHome: true }; f.state.config.cloudHome = true;
    f.state.config.onboarding.hintsSeen = [...withTourFinished(undefined), "cloud-setup-hidden"]; showWindow(MY_CLOUD);
    expect(await launch()).toContain(TITLE);
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    viewer = { hosted: true, canSave: true }; f.state.config.cloudHome = false;
    expect(await launch()).toContain(TITLE);
  });

  it("waits during the welcome, the tour, Settings, the quiet first chat, another dialog or a call, and skips the launch its welcome finished in", async () => {
    const waits: Array<() => void> = [
      () => { f.state.welcomeOpen = true; }, () => { f.state.tourOpen = true; }, () => { f.state.appSettingsOpen = true; }, () => { modal = true; },
      () => { f.state.liveCall = { status: "live" }; }, () => { f.state.config.onboarding.completedAt = undefined; },
      () => { f.state.config.onboarding.hintsSeen = [...withTourFinished(undefined), MET_CHIEF_HINT]; f.state.bots = [{ tasks: [{ threadId: "first", usage: { turns: 0 } }] }]; },
    ];
    for (const wait of waits) {
      const saved = structuredClone(f.state); wait();
      expect(await launch(), wait.toString()).not.toContain(TITLE);
      f.state = saved; modal = false;
    }
    expect(prompts()).toEqual([]);
    markWelcomeFinished();
    expect(await launch(), "the launch the welcome finished in").not.toContain(TITLE);
    session.clear();
    expect(await launch()).toContain(TITLE);
    expect(storage.has(SIMPLE_MODE_PROMPT_KEY)).toBe(false);
  });

});

describe("the word that Advanced mode is back, in the Simple mode popup's place", () => {
  const TITLE = "Advanced mode is back", BODY = "Turn it off any time in Settings → General.";
  const events = () => vi.mocked(track).mock.calls.filter(([event]) => event === "advanced_back_notice").map(([, props]) => props);

  beforeEach(() => {
    vi.stubGlobal("document", { activeElement: null, body: null, documentElement: { dataset: {} }, getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => [] });
    // main.tsx's settleInterfaceMode put this browser back on Advanced mode.
    setAdvancedMode(true);
    storage.set(ADVANCED_BACK_KEY, "due");
  });

  it("shows once, with no switch, even where the Simple mode popup was never closed, and neither comes back", async () => {
    storage.delete(SIMPLE_MODE_PROMPT_KEY);
    const html = await launch();
    expect(html).toContain(TITLE); expect(html).toContain(BODY);
    for (const gone of ['role="switch"', "data-simple-mode-prompt", "Try the new Simple mode"]) expect(html).not.toContain(gone);
    expect(events()).toEqual([{ action: "shown" }]);
    press("Done"); await flush();
    expect(render(), "nothing else in this launch after it").toBe("");
    expect(storage.get(ADVANCED_BACK_KEY)).toBe("seen");
    expect(storage.get(SIMPLE_MODE_PROMPT_KEY)).toBe("1");
    expect(events()).toEqual([{ action: "shown" }, { action: "closed" }]);
    session.clear();
    const later = await launch();
    expect(later).not.toContain(TITLE); expect(later).not.toContain("data-simple-mode-prompt");
  });

  it("never says so once the person has switched to Simple before it showed", async () => {
    storage.set(SIMPLE_MODE_PROMPT_KEY, "1");
    setAdvancedMode(false);
    expect(await launch()).not.toContain(TITLE);
    expect(events()).toEqual([]);
    expect(storage.get(ADVANCED_BACK_KEY)).toBe("due");
  });

  it("never shows where nothing was put back", async () => {
    storage.set(SIMPLE_MODE_PROMPT_KEY, "1");
    for (const back of ["seen", undefined]) {
      if (back) storage.set(ADVANCED_BACK_KEY, back); else storage.delete(ADVANCED_BACK_KEY);
      session.clear();
      expect(await launch(), String(back)).not.toContain(TITLE);
    }
    expect(events()).toEqual([]);
  });
});

describe("bots in two places", () => {
  const GARAGE = { key: "server:https://garage.example.test", name: "Garage server", kind: "server" as const };
  let suggest: { key: string; name: string; kind: "cloud" | "server" } | null;
  let accepted: string[], dismissed: string[];
  beforeEach(() => {
    suggest = GARAGE; accepted = []; dismissed = [];
    desk.handlers.set("two-places:state", async () => ({ suggest }));
    desk.handlers.set("two-places:accept", async (_event, key) => { accepted.push(String(key)); suggest = null; return { suggest }; });
    desk.handlers.set("two-places:dismiss", async (_event, key) => { dismissed.push(String(key)); suggest = null; return { suggest }; });
  });






  it("never during the welcome or the tour, on a Cloud's or a server's page, or when main suggests nothing", async () => {
    returning();
    f.state.welcomeOpen = true;
    expect(await launch()).not.toContain('data-notice="two-places"');
    f.state.welcomeOpen = false; f.state.tourOpen = true;
    expect(await launch()).not.toContain('data-notice="two-places"');
    f.state.tourOpen = false;
    for (const origin of [MY_CLOUD, VPS]) {
      showWindow(origin);
      expect(await launch(), origin).not.toContain('data-notice="two-places"');
    }
    showWindow(LOCAL_ORIGIN);
    suggest = null;
    expect(await launch()).not.toContain('data-notice="two-places"');
  });

});

describe("ModelGo's sponsor card", () => {
  const TITLE = "ModelGo is now in Clinicle Intelligence", LINE = "One API key, every model.";
  const due = () => { storage.delete(MODELGO_OFFER_NOTICE); };
  const events = () => vi.mocked(track).mock.calls.filter(([name]) => name === "modelgo_offer").map(([, props]) => props);
  beforeEach(due);

  it("is one corner card: its mark, the title, the one line, a sponsor label, one primary button, Not now and close, and no key button", async () => {
    const shown = await launch();
    for (const text of [TITLE, LINE, "Sponsor", "Get a ModelGo key", "Not now"]) expect(shown).toContain(text);
    expect(shown).toContain('data-notice="modelgo-offer"'); expect(shown).not.toContain('aria-modal="true"'); expect(shown).toContain("<svg");
    const buttons = tree().filter(node => node.type === "button");
    expect(buttons).toHaveLength(3);
    expect(render()).not.toMatch(/add my key|Settings/i);
    expect(events()).toEqual([{ action: "shown", place: "popup" }]);
    expect(await settle()).toContain(TITLE);
    expect(events()).toHaveLength(1);
  });




  it("stays until acted on: no timer ends it", async () => {
    await launch();
    now += 2 * DAY;
    expect(await settle()).toContain(TITLE);
  });

  it("goes to someone who never used a bot, once the welcome and any first chat are out of the way", async () => {
    f.state.bots = [];
    expect(await launch(), "no chat started, no welcome met: no gate on a bot having answered").toContain(TITLE);
    session.clear(); f.values = [];
    f.state.config.onboarding.hintsSeen = [...f.state.config.onboarding.hintsSeen, MET_CHIEF_HINT];
    expect(await relaunch(), "the Chief's first conversation stays quiet until its first reply").not.toContain(TITLE);
    f.state.bots = structuredClone(FIRST_REPLY);
    expect(await relaunch(), "then it comes").toContain(TITLE);
  });

  it("never in the launch the welcome took or over a live call, and waits for the bots to load", async () => {
    f.state.liveCall = { status: "active" };
    expect(await launch(), "a live call").not.toContain(TITLE);
    f.state.liveCall = undefined; f.state.hydrated = false;
    expect(await relaunch(), "until the bots load").not.toContain(TITLE);
    f.state.hydrated = true; session.clear(); markWelcomeFinished();
    expect(await launch(), "the welcome's own launch").not.toContain(TITLE);
    expect(launchNotice()).not.toBe(MODELGO_OFFER_NOTICE);
  });

  it("is on every page: the desktop, My Cloud, a Team Cloud's Member and a browser", async () => {
    expect(await launch()).toContain(TITLE);
    due(); session.clear(); viewer = { hosted: false, canSave: true, cloudHome: true }; f.state.config.cloudHome = true; snapshot = { status: "none" };
    f.state.config.onboarding.hintsSeen = [...withTourFinished(undefined), "cloud-setup-hidden"]; showWindow(MY_CLOUD);
    expect(await relaunch(), "My Cloud").toContain(TITLE);
    due(); session.clear(); viewer = { hosted: true, canSave: false }; f.state.config.cloudHome = false; showWindow(VPS);
    expect(await relaunch(), "a Member").toContain(TITLE);
    expect(render(), "no key button for anyone").not.toMatch(/add my key/i);
    due(); session.clear(); viewer = { hosted: false, canSave: true }; vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    expect(await relaunch(), "a plain browser").toContain(TITLE);
  });


  it("the only two exceptions: a white-label build, and a desktop whose organization refuses ModelGo", async () => {
    f.brand = "file";
    expect(await launch(), "white-label").not.toContain(TITLE);
    f.brand = "default";
    f.state.config.managedPolicy = { organizationName: "Acme", companyModelsOnly: false, allowedEngines: ["claudeAgent"] };
    expect(await relaunch(), "a list without ModelGo").not.toContain(TITLE);
    f.state.config.managedPolicy = { organizationName: "Acme", companyModelsOnly: true, allowedEngines: "all" };
    expect(await relaunch(), "company models only").not.toContain(TITLE);
    f.state.config.managedPolicy = { organizationName: "Acme", companyModelsOnly: false, allowedEngines: ["modelgo"] };
    expect(await relaunch(), "listed").toContain(TITLE);
    due(); session.clear();
    f.state.config.managedPolicy = { organizationName: "Acme", companyModelsOnly: false, allowedEngines: "all" };
    expect(await relaunch(), "an organization that allows everything still sees it").toContain(TITLE);
    due(); session.clear();
    f.state.config.managedPolicy = { organizationName: "Team", team: true, companyModelsOnly: false, allowedEngines: ["codex"] };
    expect(await relaunch(), "a Team Cloud's rules are no organization-managed desktop").toContain(TITLE);
  });

  it("never reaches a Team Cloud's member; its Owner and Admins, who choose its providers, still see it", async () => {
    f.state.config.team = { id: "team-acme", name: "Acme" };
    viewer = { hosted: false, canSave: false };
    expect(await launch(), "a member").not.toContain(TITLE);
    viewer = { hosted: false, canSave: true };
    expect(await relaunch(), "an admin").toContain(TITLE);
  });






});

describe("cards from the announcements file", () => {
  const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "product", label: "New", title: `Title of ${id}`, body: `Body of ${id}.`,
    primary: { label: `Open ${id}`, action: { open_url: `https://example.com/${id}` } }, ends: new Date(NOW + 30 * DAY).toISOString(), ...extra });
  let feed: unknown[];
  const events = () => vi.mocked(track).mock.calls.filter(([name]) => name === "announcement").map(([, props]) => props);
  beforeEach(() => {
    forgetAnnouncementCards(); feed = [card("phone-app")];
    const config = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => path === "/api/announcements" ? { cards: feed } : config(path, init));
  });

  it("shows no card from the upstream announcement feed in the Clinicle build, with promotions off", async () => {
    vi.stubEnv("VITE_PROMOTIONS", "");
    expect(await launch()).not.toContain("Title of phone-app");
    vi.stubEnv("VITE_PROMOTIONS", "on");
    forgetAnnouncementCards();
    expect(await relaunch(), "the same feed with promotions on").toContain("Title of phone-app");
  });

  it("shows the first card for this person as a corner card: its label, title, body and button, and Not now", async () => {
    const shown = await launch();
    for (const text of ["New", "Title of phone-app", "Body of phone-app.", "Open phone-app", "Not now"]) expect(shown).toContain(text);
    expect(shown).toContain('data-notice="announcement"'); expect(shown).not.toContain('aria-modal="true"');
    expect(events()).toEqual([{ id: "phone-app", kind: "product", action: "shown" }]);
    expect(await settle()).toContain("Title of phone-app");
    expect(events(), "one shown event, however often it draws").toHaveLength(1);
  });



  it("one card a launch: the next waits for the next launch", async () => {
    feed = [card("first-card"), card("second-card")];
    await launch(); press("Not now"); await flush();
    expect(events().at(-1)).toEqual({ id: "first-card", kind: "product", action: "close" });
    expect(await settle(), "the same page").toBe("");
    expect(await launch(), "the same launch").toBe("");
    expect(await relaunch()).toContain("Title of second-card");
  });

  it("follows the built-in sponsor card in its launch once that closes, never beside it", async () => {
    storage.delete(MODELGO_OFFER_NOTICE);
    const first = await launch();
    expect(first).toContain("ModelGo"); expect(first).not.toContain("Title of phone-app");
    press("Not now"); await flush();
    const after = await settle();
    expect(after).toContain("Title of phone-app"); expect(after).not.toContain("ModelGo");
    expect(launchNotice()).toBe(MODELGO_OFFER_NOTICE);
  });


  it("never over a notice to act on: the move popup keeps the corner, and the card follows it once closed", async () => {
    storage.delete(GROK_MOVE_NOTICE); returning();
    vi.stubGlobal("document", { activeElement: null, body: null, documentElement: { dataset: {} }, getElementById: () => null,
      querySelector: (selector: string) => selector === "[data-grok-move-popup]" ? { querySelectorAll: () => [] } : null, querySelectorAll: () => [] });
    const grok = await launch();
    expect(grok).toContain("data-grok-move-popup"); expect(grok).not.toContain("Title of phone-app");
    expect(await settle(), "it stays up alone").not.toContain("Title of phone-app");
    press("Not now"); await flush();
    expect(await settle(), "after the move's popup").toContain("Title of phone-app");
  });


  it("not after another remote card in the same launch, even with a third card due", async () => {
    feed = [card("first-card"), card("second-card"), card("third-card")];
    expect(await launch()).toContain("Title of first-card");
    expect(launchNotice()).toBe("announcement");
    press("Not now"); await flush();
    expect(await settle()).toBe("");
    expect(await launch(), "a reload").toBe("");
  });

  it("never in the launch the welcome took, nor over a live call", async () => {
    f.state.liveCall = { status: "active" };
    expect(await launch()).not.toContain("Title of phone-app");
    f.state.liveCall = undefined; session.clear(); markWelcomeFinished();
    expect(await launch()).not.toContain("Title of phone-app");
  });

  it("its words are text: markup in the file shows as written and runs nothing", async () => {
    feed = [card("markup", { body: "<img src=x onerror=alert(1)><b>bold</b>" })];
    const shown = await launch();
    expect(shown).toContain("&lt;img src=x onerror=alert(1)&gt;&lt;b&gt;bold&lt;/b&gt;");
    expect(shown).not.toContain("<b>");
  });

  it("follows the person's language, falling back to English", async () => {
    feed = [card("translated", { title: { en: "English title", de: "Deutscher Titel" } })];
    setLocale("de");
    expect(await launch()).toContain("Deutscher Titel");
  });

  it("skips a card for someone else and a card it cannot read, and shows nothing on a branded build", async () => {
    feed = [card("cloud-only", { audience: { surfaces: ["cloud"] } }), card("future-key", { audience: { country: ["de"] } }), card("broken", { primary: { label: "Go", action: { eval: "x" } } }), card("for-desktop")];
    expect(await launch()).toContain("Title of for-desktop");
    f.brand = "file"; forgetAnnouncementCards(); storage.set(seenKey("for-desktop"), "1"); feed = [card("branded")];
    expect(await relaunch()).not.toContain("Title of branded");
  });

  describe("a sponsor's card", () => {
    const sponsor = (id: string) => card(id, { kind: "sponsor", label: "Sponsor" });

    it("one a week: a second sponsor waits while a product card may show", async () => {
      feed = [sponsor("sponsor-one"), sponsor("sponsor-two"), card("product-news")];
      expect(await launch()).toContain("Title of sponsor-one");
      press("Not now"); await flush();
      expect(await relaunch()).toContain("Title of product-news");
      press("Not now"); await flush();
      expect(await relaunch()).toBe("");
      now += 7 * DAY;
      expect(await relaunch()).toContain("Title of sponsor-two");
    });

    it("never where an organization restricts providers, nor to a Team Cloud's members who are not its owner or an admin", async () => {
      feed = [sponsor("sponsor-one"), card("product-news")];
      f.state.config.managedPolicy = { organizationName: "Acme", companyModelsOnly: false, allowedEngines: ["claudeAgent"] };
      expect(await launch()).toContain("Title of product-news");
      f.state.config.managedPolicy = undefined; storage.set(seenKey("product-news"), "1");
      viewer = { hosted: true, canSave: false, cloudHome: true }; f.state.config.cloudHome = true; f.state.config.team = { id: "t", name: "Team" };
      f.state.config.onboarding.hintsSeen = [...withTourFinished(undefined), "cloud-setup-hidden"]; showWindow(VPS);
      expect(await relaunch(), "a member").toBe("");
      viewer = { hosted: true, canSave: true, cloudHome: true };
      expect(await relaunch(), "the team's owner or an admin").toContain("Title of sponsor-one");
    });
  });
});

describe("Update Clinicle Intelligence on your phone", () => {
  const TITLE = "Update Clinicle Intelligence on your phone";
  const OLD = { id: "0f8c2a41-1111-4222-8333-444455556666", name: "Ada's iPhone", createdAt: 1, lastSeenAt: 1, cloudDesktopAccess: false };
  const NEW = { id: "5b5b5b5b-1111-4222-8333-444455556666", name: "Work phone", createdAt: 1, lastSeenAt: 1, cloudDesktopAccess: false, e2eAt: 2 };
  let devices: unknown[], retired: boolean;
  let companion: ReturnType<typeof vi.fn>, linked: ReturnType<typeof vi.fn>;
  /** This computer's phone link and its account, as Settings → Phone & devices reads them through the same two bridges. */
  const bridgesOn = () => {
    companion = vi.fn(async () => ({ enabled: true, keepAwake: false, port: 1, devices, pairing: null }));
    linked = vi.fn(async () => ({ available: true, status: "ready", ...(retired ? { tunnelRetired: true } : {}) }));
    Object.assign(window.ogb as Record<string, unknown>, { companion: { state: companion }, companionAccount: { state: linked } });
  };
  beforeEach(() => { devices = [OLD, NEW]; retired = true; bridgesOn(); });





  it("never when no paired phone has an older app, nor when this computer's link was not ended", async () => {
    devices = [NEW]; bridgesOn();
    expect(await launch(), "every phone updated and paired again").not.toContain(TITLE);
    expect(linked, "the account is asked only for a phone with an older app").not.toHaveBeenCalled();
    devices = []; bridgesOn();
    expect(await relaunch(), "no phone").not.toContain(TITLE);
    devices = [OLD]; retired = false; bridgesOn();
    expect(await relaunch(), "the link was not ended").not.toContain(TITLE);
    linked.mockRejectedValue(new Error("only on the local page")); retired = true;
    expect(await relaunch(), "an account it can't read").not.toContain(TITLE);
  });

  it("only on this computer's own page of the desktop app, never on My Cloud or a server's page", async () => {
    f.state.config.onboarding.hintsSeen = [...withTourFinished(undefined), "cloud-setup-hidden"];
    viewer = { hosted: false, canSave: true, cloudHome: true }; f.state.config.cloudHome = true; showWindow(MY_CLOUD); bridgesOn();
    expect(await relaunch(), "My Cloud").not.toContain(TITLE);
    viewer = { hosted: true, canSave: true }; f.state.config.cloudHome = false; showWindow(VPS); bridgesOn();
    expect(await relaunch(), "a server's page").not.toContain(TITLE);
    expect(companion).not.toHaveBeenCalled();
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    expect(await relaunch(), "a plain browser").not.toContain(TITLE);
  });



});
