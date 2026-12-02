// @vitest-environment happy-dom
// Platform support spec, the notice for the owner and admins: shown only to an owner or admin clinic account (never staff,
// never an unknown viewer, who sends no request); Got it posts `upTo` = the newest `at` and hides the card; Open activity
// opens Settings → Data → Activity; a people frame reads the notices again; the newest one first (it sits in the main pane, so it
// stays compact), then Show all (n); Arabic.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ listeners: [] as Array<{ onFrame: (frame: { kind: string }) => void; onMissedFrames?: () => void }> }));
const store = vi.hoisted(() => ({ dispatched: [] as unknown[] }));
vi.mock("@/lib/live-events", () => ({
  listenLiveFrames: (listener: (typeof live.listeners)[number]) => {
    live.listeners.push(listener);
    return () => { live.listeners = live.listeners.filter((entry) => entry !== listener); };
  },
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ dispatch: (action: unknown) => { store.dispatched.push(action); } }) }));

const { loadLocale, setLocale } = await import("@/lib/i18n");
const { seedViewer } = await import("@/lib/viewer");
const { en } = await import("@/locales");
const ar = (await import("@/locales/ar.json")).default;
const { SupportNotices } = await import("./SupportNotices");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const notice = (id: string, at: number, action: "owner-assigned" | "password-reset", name: string) => ({
  id, at, action, actorEmail: "sara@clinicle.example", target: { id: `u_${id}`, email: `${id}@allure-clinics.example`, name }, reason: `Reason for ${id}, asked by phone`,
});
const NEWEST = 1_763_500_000_000;
let notices = [notice("sn_b", NEWEST, "password-reset", "Adam Admin"), notice("sn_a", NEWEST - 60_000, "owner-assigned", "Adam Admin")];
const calls: Array<{ path: string; method: string; body?: string }> = [];
// While `holdReads` is on, each GET waits here until the test answers it (to answer reads late or out of order).
let holdReads = false;
// What GET /api/access/me answers; null: no list, so the viewer answers from the session's role.
let accessPage: unknown = null;
const heldReads: Array<(list: unknown[]) => void> = [];

const session = (role: "owner" | "admin" | "staff") => ({
  kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
  person: { id: `u_${role}`, email: `${role}@allure-clinics.example`, name: role, role, heads: [], departments: [] },
  clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
});

let root: Root;
beforeEach(() => {
  calls.length = 0;
  store.dispatched.length = 0;
  live.listeners = [];
  notices = [notice("sn_b", NEWEST, "password-reset", "Adam Admin"), notice("sn_a", NEWEST - 60_000, "owner-assigned", "Adam Admin")];
  holdReads = false;
  heldReads.length = 0;
  accessPage = null;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    // The viewer's own read of what this account may do (lib/viewer.ts) is not a call the notices make.
    if (path !== "/api/access/me") calls.push({ path, method: init?.method ?? "GET", body: init?.body });
    const read = path === "/api/clinic/support-notices";
    const list = read && holdReads ? await new Promise<unknown[]>((resolve) => heldReads.push(resolve)) : notices;
    const body = read ? { notices: list } : path === "/api/access/me" && accessPage ? accessPage : { ok: true };
    return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => body };
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setLocale("en");
});
const render = async () => { await act(async () => { root.render(createElement(SupportNotices)); }); await act(async () => {}); };
const card = () => document.querySelector("[data-support-notices]");
const text = () => (card()?.textContent ?? "").replace(/[⁨⁩]/g, "");

it("shows an admin unticked from people.edit the notices the server still serves them, and hides them without people.view", async () => {
  const box = (action: string) => ({ area: "people", action, state: "role", effective: true, mayChange: false, sources: [{ kind: "role", roleId: "admin", name: "Admin", scope: "all" }] });
  accessPage = { boxes: [box("view"), box("create")] };
  seedViewer(session("admin") as never);
  await render();
  await act(async () => {});
  expect(card()).not.toBeNull();
  accessPage = { boxes: [box("create"), box("edit")] };
  act(() => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  seedViewer(session("admin") as never);
  await act(async () => {});
  await render();
  expect(card()).toBeNull();
  // The admin's whole list again, for the tests after this one.
  accessPage = { boxes: [box("view"), box("create"), box("edit")] };
  seedViewer(session("admin") as never);
  await act(async () => {});
});

for (const role of ["owner", "admin"] as const) {
  it(`shows an ${role} what support changed, when, by whom and why`, async () => {
    seedViewer(session(role) as never);
    await render();
    expect(card()).not.toBeNull();
    expect(text()).toContain("Clinicle support made changes");
    expect(text()).toContain("Reset Adam Admin's password");
    // The older notice is behind Show all (2) now that the card shows the newest one first.
    expect(text()).not.toContain("Made Adam Admin the owner");
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-support-more]")!.click(); });
    expect(text()).toContain("Made Adam Admin the owner");
    expect(text()).toContain("Reason for sn_b, asked by phone");
    expect(card()!.querySelector("bdi[dir=ltr]")!.textContent).toBe("sara@clinicle.example");
    expect(calls).toEqual([{ path: "/api/clinic/support-notices", method: "GET", body: undefined }]);
  });
}

it("shows staff nothing", async () => {
  seedViewer(session("staff") as never);
  await render();
  expect(card()).toBeNull();
  expect(calls).toEqual([]);
});

it("shows an unknown viewer nothing and asks nothing", async () => {
  seedViewer({ kind: "unauthenticated" } as never);
  await render();
  expect(card()).toBeNull();
  expect(calls).toEqual([]);
});

it("Got it marks everything up to the newest notice seen and hides the card", async () => {
  seedViewer(session("admin") as never);
  await render();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-support-got-it]")!.click(); });
  await act(async () => {});
  const post = calls.find((call) => call.method === "POST")!;
  expect(post.path).toBe("/api/clinic/support-notices/seen");
  expect(JSON.parse(post.body!)).toEqual({ upTo: NEWEST });
  expect(card()).toBeNull();
});

it("Open activity opens Settings on Data → Activity", async () => {
  seedViewer(session("owner") as never);
  await render();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-support-activity]")!.click(); });
  expect(store.dispatched).toEqual([{ type: "toggleAppSettings", open: true, section: "activity" }]);
});

it("reads the notices again on a people frame, so a new one shows without a reload", async () => {
  notices = [];
  seedViewer(session("owner") as never);
  await render();
  expect(card()).toBeNull();
  notices = [notice("sn_c", NEWEST, "password-reset", "Dana")];
  await act(async () => { for (const listener of live.listeners) listener.onFrame({ kind: "team.roles" }); });
  expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
  await act(async () => { for (const listener of live.listeners) listener.onFrame({ kind: "people" }); });
  await act(async () => {});
  expect(text()).toContain("Reset Dana's password");
});

it("shows the newest one, then all of them on Show all (n)", async () => {
  notices = [1, 2, 3, 4, 5].map((n) => notice(`sn_${n}`, NEWEST - n * 1000, "password-reset", `Person ${n}`));
  seedViewer(session("owner") as never);
  await render();
  // Changed on purpose from three: the card now sits at the top of the main pane and stays compact.
  expect([...document.querySelectorAll("[data-support-notice]")].map((row) => row.getAttribute("data-support-notice"))).toEqual(["sn_1"]);
  const more = document.querySelector<HTMLButtonElement>("[data-support-more]")!;
  expect(more.textContent).toBe("Show all (5)");
  await act(async () => { more.click(); });
  expect(document.querySelectorAll("[data-support-notice]")).toHaveLength(5);
  expect(document.querySelector("[data-support-more]")!.textContent).toBe("Show fewer");
});

it("renders in Arabic from the Arabic pack", async () => {
  await loadLocale("ar");
  seedViewer(session("admin") as never);
  await render();
  for (const key of ["supportNotice.title", "supportNotice.body", "supportNotice.gotIt", "supportNotice.openActivity", "supportNotice.by"] as const) {
    expect(text(), key).toContain(ar[key]);
    expect(text(), key).not.toContain(en[key]);
  }
  expect(text()).toContain(ar["supportNotice.passwordReset"].replace("{name}", "Adam Admin"));
});

const frame = async () => { await act(async () => { for (const listener of live.listeners) listener.onFrame({ kind: "people" }); }); };

it("a read still in flight when Got it is pressed does not bring the card back", async () => {
  seedViewer(session("owner") as never);
  await render();
  expect(card()).not.toBeNull();
  holdReads = true;
  await frame();
  expect(heldReads).toHaveLength(1);
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-support-got-it]")!.click(); });
  await act(async () => {});
  expect(card()).toBeNull();
  // The read sent before Got it answers late, with the notices just marked seen.
  await act(async () => { heldReads[0]!(notices); });
  await act(async () => {});
  expect(card()).toBeNull();
  // A notice newer than the one marked still shows on the next read.
  holdReads = false;
  notices = [notice("sn_new", NEWEST + 1000, "owner-assigned", "Dana"), ...notices];
  await frame();
  await act(async () => {});
  expect(text()).toContain("Made Dana the owner");
  expect(text()).not.toContain("Reset Adam Admin's password");
});

it("answers that arrive out of order keep the newer one", async () => {
  seedViewer(session("admin") as never);
  await render();
  holdReads = true;
  await frame();
  await frame();
  expect(heldReads).toHaveLength(2);
  await act(async () => { heldReads[1]!([notice("sn_newer", NEWEST + 2000, "password-reset", "Newer Person")]); });
  await act(async () => {});
  await act(async () => { heldReads[0]!([notice("sn_older", NEWEST - 5000, "password-reset", "Older Person")]); });
  await act(async () => {});
  expect(text()).toContain("Reset Newer Person's password");
  expect(text()).not.toContain("Older Person");
});
