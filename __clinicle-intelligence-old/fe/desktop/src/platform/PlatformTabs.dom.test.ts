// @vitest-environment happy-dom
// SPEC-P34.md P3 §3.9 (Support's own app) and §4 test 24: PlatformHome's tabs. Overview is today's page; Bots lists the
// roster and Change engine sends the PATCH; Engines is a read-only table; People opens a person's access read-only; Traces
// shows times, tools and error classes, never a title, a detail or a reason; Updates shows the version and the button.
// It reaches only the platform routes and the few reads the spec lists. Made-up clinic data.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadLocale, setLocale } from "@/lib/i18n";
import { seedViewer } from "@/lib/viewer";
import { en } from "@/locales";
import ar from "@/locales/ar.json";
import { CATALOG, boxes } from "../components/access/test-fixtures";
import { PlatformHome } from "./PlatformHome";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const overview = {
  version: "9.9.9", startedAt: 1_700_000_000_000, shared: true, owner: null, admins: [],
  counts: { staff: 11, disabled: 2, departments: 3, bots: 17, conversations: 421 }, usage: { month: "2026-11", turns: 333 },
};
const engines = [
  { instanceId: "local", driverKind: "openai-compat", displayName: "Clinic model", state: "available", hidden: false, models: 2, modelIds: ["gemma", "qwen"] },
  { instanceId: "cloud", driverKind: "anthropic", displayName: "Cloud engine", state: "unavailable", hidden: false, models: 1, modelIds: ["sonnet"] },
];
const roster = [
  { id: "b_ward", name: "Ward helper", department: "Nursing", chief: false, personal: false, hidden: false, engine: { instanceId: "local", model: "gemma" }, busy: false, approvalMode: "ask", computer: "none", createdAt: 1 },
  { id: "b_lab", name: "Lab helper", department: "Nursing", chief: false, personal: false, hidden: false, engine: { instanceId: "local", model: "gemma", effort: "high" }, busy: false, approvalMode: "ask", computer: "none", createdAt: 3 },
  { id: "b_desk", name: "Desk helper", department: "Reception", chief: false, personal: false, hidden: false, engine: { instanceId: "local", model: "qwen" }, busy: true, approvalMode: "ask", computer: "none", createdAt: 2 },
  { id: "b_new", name: "New helper", department: "Reception", chief: false, personal: false, hidden: false, engine: { instanceId: "", model: "" }, busy: false, approvalMode: "ask", computer: "none", createdAt: 4 },
];
const people = [
  { id: "u_nurse0000000000a", name: "Nina", email: "nina@clinic.example", role: "staff", status: "active", lastSignInAt: null, departments: ["Nursing"], heads: [], clinicRoles: [{ id: "r_nurse", name: "Nurse" }] },
];
const turn = {
  kind: "turn", id: "t1", threadId: "th", botId: "b_ward", botName: "Ward helper", model: "gemma", driverKind: "openai-compat", startedAt: 1_700_000_000_000, endedAt: 1_700_000_004_000,
  timed: true, status: "error", reasonClass: "timeout", costUsd: null, tokens: { input: 1, cachedInput: 0, output: 1 }, usageStatus: "complete",
  children: [{ kind: "tool", id: "x1", name: "search_records", icon: "search", startedAt: 1_700_000_001_000, endedAt: 1_700_000_002_000, status: "error", errorClass: "rate_limited", detailChars: 40, timedBy: "omb" }, { kind: "step", id: "s1", startedAt: 1_700_000_000_500 }],
};
const root1 = { id: "r1", title: "CANARY-title", source: "person", startedAt: 1_700_000_000_000, endedAt: 1_700_000_004_000, running: false, timed: true, bots: [{ id: "b_ward", name: "Ward helper" }],
  usageStatus: "complete", durationMs: 4000, costUsd: null, tokens: 2, input: 1, cachedInput: 0, output: 1, steps: 1, tools: 1, errors: 1 };
const person = { person: { ...people[0], createdAt: 1, mustChangePassword: false }, roles: [], items: {}, boxes: boxes(), version: "1", editable: false, assignable: [] };
const status = { mode: "button", current: "9.9.9", latest: "9.9.10", available: true };
const health = {
  checkedAt: 1_700_000_100_000,
  services: [
    { id: "app", state: "working", since: 1_700_000_000_000 }, { id: "python", state: "restarting" }, { id: "milvus", state: "working", ms: 12 },
    { id: "documents", state: "down", waitedS: 4 }, { id: "sandbox", state: "off" }, { id: "speech", state: "off" }, { id: "stt", state: "down" },
    { id: "engines", state: "working", ready: 1, total: 2 }, { id: "embeddings", state: "off" },
  ],
  model: { running: 2, waiting: 0, firstWordMs: 400, failed: 3, cachePercent: 37.5 } as Record<string, number | null> | null,
  activity: { turns: 40, failed: 2, typicalMs: 3_200, slowestMs: null as number | null },
  failures: [{ type: "timeout", count: 2, latestAt: "2023-11-14T22:13:20.000Z" }],
};

const calls: Array<{ path: string; method: string; body?: string }> = [];
let root: Root;
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    calls.push({ path, method: init?.method ?? "GET", body: init?.body });
    const url = path.split("?")[0]!;
    const body: unknown = url === "/api/platform/overview" ? overview : url === "/api/platform/audit" ? { entries: [] }
      : url === "/api/platform/engines" ? { engines } : url === "/api/platform/bots" ? { roster } : url === "/api/platform/people" ? { people }
      : url === "/api/platform/bots/b_ward/model" ? { bot: { ...roster[0], engine: { instanceId: "local", model: "qwen" } } }
      : url === "/api/access/catalog" ? CATALOG : url.startsWith("/api/access/people/") ? person
      : url === "/api/usage/traces" ? { from: "a", to: "b", totals: {}, roots: [root1] } : url.startsWith("/api/usage/traces/") ? { root: root1, turns: [turn] }
      : url === "/api/updates/server" ? status : url === "/api/platform/health" ? health : {};
    return { ok: true, status: 200, json: async () => body };
  }));
  setLocale("en");
  seedViewer({ kind: "session", id: "s", label: "Chrome", scopes: ["client"], expiresAt: 1, email: "support@clinic.example", role: "platform", platform: true,
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setLocale("en");
});
const render = async () => { await act(async () => { root.render(createElement(PlatformHome)); }); await act(async () => {}); };
const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent === name)!;
const open = async (name: string) => { await act(async () => { tab(name).click(); }); await act(async () => {}); };
const panel = () => document.querySelector<HTMLElement>('[role="tabpanel"]')!;
const button = (text: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((each) => each.textContent === text)!;
const pick = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

it("24: shows the seven tabs with Overview first and selected, Health second, and loads nothing but the overview until another is opened", async () => {
  await render();
  expect([...document.querySelectorAll('[role="tab"]')].map((one) => one.textContent)).toEqual(["Overview", "Health", "Bots", "Engines", "People", "Traces", "Updates"]);
  expect(tab("Overview").getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector("[data-platform-summary]")).not.toBeNull();
  expect(calls.map((call) => call.path).sort()).toEqual(["/api/licensing/access", "/api/platform/audit", "/api/platform/overview"]);
});

it("24: Bots lists the roster, and Change engine sends the PATCH with the chosen available engine and model", async () => {
  await render();
  await open("Bots");
  expect(panel().textContent).toContain("Ward helper");
  expect(panel().textContent).toContain("Nursing");
  const row = panel().querySelector<HTMLElement>('[data-support-bot="b_ward"]')!;
  await act(async () => { button("Change engine", row).click(); });
  const engine = row.querySelector<HTMLSelectElement>("[data-support-engine]")!;
  expect([...engine.options].map((one) => one.value), "only an engine that is available").toEqual(["local"]);
  const model = row.querySelector<HTMLSelectElement>("[data-support-model]")!;
  expect([...model.options].map((one) => one.value)).toEqual(["gemma", "qwen"]);
  await pick(model, "qwen");
  await act(async () => { button("Save", row).click(); });
  await act(async () => {});
  const patch = calls.find((call) => call.method === "PATCH")!;
  expect([patch.path, JSON.parse(patch.body!)]).toEqual(["/api/platform/bots/b_ward/model", { instanceId: "local", model: "qwen" }]);
});

it("24: a bot with no engine set says Default model, as the team map does, not a lone dot", async () => {
  await render();
  await open("Bots");
  const cells = panel().querySelectorAll<HTMLElement>('[data-support-bot="b_new"] td');
  expect(cells[2]!.textContent).toBe(en["canvas.defaultModel"]);
  expect(panel().querySelector('[data-support-bot="b_ward"] td:nth-child(3)')!.textContent).toBe("local · gemma");
});

it("24: Change engine keeps the bot's effort on the same engine, and Save waits for a change", async () => {
  await render();
  await open("Bots");
  const row = panel().querySelector<HTMLElement>('[data-support-bot="b_lab"]')!;
  await act(async () => { button("Change engine", row).click(); });
  expect(button("Save", row).disabled, "nothing chosen yet").toBe(true);
  await pick(row.querySelector<HTMLSelectElement>("[data-support-model]")!, "qwen");
  expect(button("Save", row).disabled).toBe(false);
  await act(async () => { button("Save", row).click(); });
  await act(async () => {});
  const patch = calls.find((call) => call.method === "PATCH")!;
  expect([patch.path, JSON.parse(patch.body!)]).toEqual(["/api/platform/bots/b_lab/model", { instanceId: "local", model: "qwen", effort: "high" }]);
});

it("Health: names the services not answering, shows each state in words beside its mark, and reads again only on Refresh", async () => {
  const intervals = vi.spyOn(globalThis, "setInterval");
  try {
    await render();
    await open("Health");
    expect(calls.filter((call) => call.path === "/api/platform/health")).toHaveLength(1);
    const banner = panel().querySelector<HTMLElement>("[data-health-banner]")!;
    expect([banner.dataset.healthBanner, banner.getAttribute("role")]).toEqual(["down", "status"]);
    expect(banner.textContent).toContain("Not answering (2): Documents, Speech engine");
    expect(banner.textContent).toContain("Still starting (1): Python app");
    expect(banner.textContent).not.toContain(en["platform.health.allWorking"]);
    const row = (id: string) => panel().querySelector<HTMLElement>(`[data-health-service="${id}"]`)!;
    expect([...panel().querySelectorAll("[data-health-service]")].map((one) => one.querySelector("td")!.textContent)).toEqual([
      "App server", "Python app", "Knowledge search (Milvus)", "Documents", "Code sandbox", "Speech service", "Speech engine", "AI engines", "Embeddings"]);
    expect(row("python").textContent).toContain("Restarting");
    expect(row("sandbox").textContent).toContain("Not set up");
    expect(row("milvus").textContent).toContain("Answered in 12 ms");
    expect(row("documents").textContent).toContain("No reply within 4 s");
    expect(row("engines").textContent).toContain("1 of 2 ready");
    expect(row("documents").querySelector("[data-health-state] svg")).not.toBeNull();
    expect(panel().querySelector("[data-health-model]")!.textContent).toContain("0.4 s");
    expect(panel().querySelector("[data-health-model]")!.textContent).toContain("37.5%");
    expect(panel().querySelector("[data-health-activity]")!.textContent).toContain("2 (5%)");
    expect(panel().querySelector("[data-health-activity]")!.textContent).toContain("Not reported");
    expect(panel().querySelector('[data-health-failure="timeout"]')!.textContent).toContain("Timed out");
    expect(panel().textContent).toContain(en["platform.health.noText"]);
    expect(intervals, "never on a timer").not.toHaveBeenCalled();
    await act(async () => { button("Refresh", panel()).click(); });
    await act(async () => {});
    expect(calls.filter((call) => call.path === "/api/platform/health")).toHaveLength(2);
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  } finally {
    intervals.mockRestore();
  }
});

it("Health: leaves the AI model section out when no figures can be read, and says every service checked works only when none is down or starting", async () => {
  const saved = { model: health.model, services: health.services };
  Object.assign(health, { model: null, services: health.services.filter((one) => one.state === "working" || one.state === "off") });
  try {
    await render();
    await open("Health");
    expect(panel().querySelector("[data-health-model]")).toBeNull();
    expect([panel().querySelector("[data-health-server]"), panel().querySelector("[data-health-alerts]")], "no monitoring set up").toEqual([null, null]);
    const banner = panel().querySelector<HTMLElement>("[data-health-banner]")!;
    expect([banner.dataset.healthBanner, banner.querySelector("p")!.textContent]).toEqual(["working", "Every service checked is working"]);
  } finally {
    Object.assign(health, saved);
  }
});

it("Health: a service still starting is named in words with its mark, not red, and the banner never says every service works", async () => {
  const saved = health.services;
  Object.assign(health, { services: health.services.filter((one) => one.state !== "down") });
  try {
    await render();
    await open("Health");
    const banner = panel().querySelector<HTMLElement>("[data-health-banner]")!;
    expect([banner.dataset.healthBanner, banner.querySelector("p")!.textContent]).toEqual(["starting", "Still starting (1): Python app"]);
    expect(banner.className).not.toMatch(/danger/);
    expect(banner.querySelector("svg")).not.toBeNull();
  } finally {
    Object.assign(health, { services: saved });
  }
});

describe("Health with server monitoring (step 2)", () => {
  const working = health.services.map((one) => (one.state === "down" || one.state === "restarting" ? { ...one, state: "working" } : one));
  const monitored = (alerts: unknown) => ({
    services: [...working, { id: "monitoring", state: "working", ms: 5 }],
    server: { cpuPercent: 12.3, memoryPercent: null, diskPercent: 86.5, gpus: [{ loadPercent: 40, memoryPercent: 10, temperatureC: null }, { loadPercent: 97, memoryPercent: 81.5, temperatureC: 88 }] },
    alerts,
  });
  const show = async (more: object) => {
    const saved = { ...health };
    Object.assign(health, more);
    try {
      await render();
      await open("Health");
    } finally {
      for (const key of Object.keys(health)) if (!(key in saved)) delete (health as Record<string, unknown>)[key];
      Object.assign(health, saved);
    }
    return panel().querySelector<HTMLElement>("[data-health-banner]")!;
  };

  it("shows the server's figures, each GPU's, and the firing alerts in words beside their mark; the banner counts them", async () => {
    const banner = await show(monitored([{ name: "DiskFull", severity: "critical", since: 1_700_000_050_000 }, { name: "GpuHot", severity: "warning", since: 1_700_000_060_000 }]));
    expect(banner.dataset.healthBanner, "a critical alert is red").toBe("down");
    expect(banner.textContent).toContain("Alerts firing (2): Disk full, Graphics card running hot");
    expect(banner.textContent).not.toContain(en["platform.health.allWorking"]);
    expect(panel().querySelector('[data-health-service="monitoring"]')!.textContent).toContain("Server monitoring");
    const figures = panel().querySelector<HTMLElement>("[data-health-server]")!;
    expect(figures.textContent).toContain("12.3%");
    expect(figures.textContent).toContain("86.5%");
    expect(figures.textContent, "memory Prometheus does not have").toContain("Not reported");
    expect([...figures.querySelectorAll("[data-health-gpu]")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent))).toEqual([
      ["GPU 1", "40%", "10%", "Not reported"], ["GPU 2", "97%", "81.5%", "88 °C"]]);
    const disk = panel().querySelector<HTMLElement>('[data-health-alert="DiskFull"]')!;
    expect(disk.textContent).toContain("Disk full");
    expect(disk.querySelector('[data-health-severity="critical"]')!.textContent).toBe("Critical");
    expect(disk.querySelector("[data-health-severity] svg")).not.toBeNull();
    expect(panel().querySelector('[data-health-alert="GpuHot"] [data-health-severity="warning"]')!.textContent).toBe("Warning");
  });

  it("never says every service works while a warning fires or while the alerts could not be read", async () => {
    let banner = await show(monitored([{ name: "CpuHigh", severity: "warning", since: 1_700_000_050_000 }]));
    expect([banner.dataset.healthBanner, banner.querySelector("p")!.textContent]).toEqual(["warning", "Alerts firing (1): Processor busy"]);
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    banner = await show(monitored(null));
    expect([banner.dataset.healthBanner, banner.querySelector("p")!.textContent]).toEqual(["warning", "Alerts could not be read"]);
    expect(panel().querySelector("[data-health-alerts]")!.textContent).toContain("Alerts could not be read");
  });

  it("says every service works and no alert fires only when both are so", async () => {
    const banner = await show(monitored([]));
    expect([banner.dataset.healthBanner, banner.querySelector("p")!.textContent]).toEqual(["working", "Every service checked is working"]);
    expect(panel().querySelector("[data-health-alerts]")!.textContent).toContain("No alert is firing");
  });
});

it("Health in Arabic: every line from the Arabic pack, right to left", async () => {
  await loadLocale("ar");
  await render();
  await act(async () => { document.getElementById("platform-tab-health")!.click(); });
  await act(async () => {});
  expect(panel().textContent).toContain(ar["platform.health.state.down"]);
  expect(panel().textContent).toContain(ar["platform.health.service.milvus"]);
  expect(panel().textContent).not.toContain("Not answering");
  expect(panel().querySelector('[dir="ltr"]')).toBeNull();
});

it("24: Engines is a read-only table with no button", async () => {
  await render();
  await open("Engines");
  expect(panel().textContent).toContain("Clinic model");
  expect(panel().textContent).toContain("Cloud engine");
  expect(panel().querySelectorAll("button")).toHaveLength(0);
});

it("24: People lists the clinic's people, and a person opens read-only from the access routes", async () => {
  await render();
  await open("People");
  expect(panel().textContent).toContain("nina@clinic.example");
  expect(panel().textContent).toContain("Nurse");
  await act(async () => { button("View access", panel()).click(); });
  await act(async () => {});
  expect(calls.map((call) => call.path)).toEqual(expect.arrayContaining(["/api/access/catalog", "/api/access/people/u_nurse0000000000a"]));
  expect(panel().querySelector("[data-access-row]")).not.toBeNull();
  await act(async () => { panel().querySelector<HTMLButtonElement>('[data-box="bots||view"]')!.click(); });
  expect(calls.some((call) => call.method !== "GET")).toBe(false);
  // The pop-up says where the box comes from and offers nothing to change.
  expect([...document.querySelectorAll("[role=dialog] button")].map((one) => one.textContent)).toEqual([]);
});

it("24: Traces shows times, tools and error classes, and never a title, a detail or a reason", async () => {
  await render();
  await open("Traces");
  expect(panel().textContent).toContain("Ward helper");
  expect(panel().textContent).toContain(en["platform.traces.noText"]);
  expect(panel().textContent).not.toContain("CANARY");
  await act(async () => { button("Open", panel()).click(); });
  await act(async () => {});
  expect(panel().textContent).toContain("search_records");
  expect(panel().textContent).toContain("Rate limited");
  expect(panel().textContent).toContain("Timed out");
  expect(panel().textContent).not.toContain("CANARY");
  expect(calls.map((call) => call.path.split("?")[0])).toContain("/api/usage/traces/r1");
});

it("24: Updates shows the version and sends the update only when its button is pressed", async () => {
  await render();
  await open("Updates");
  expect(panel().textContent).toContain("9.9.9");
  expect(panel().textContent).toContain("Version \u20669.9.10\u2069 is available");
  expect(calls.some((call) => call.method === "POST")).toBe(false);
  await act(async () => { button("Update server", panel()).click(); });
  expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/updates/server"]);
});

it("24: every request goes to a platform route or one of the reads the spec lists", async () => {
  await render();
  for (const name of ["Health", "Bots", "Engines", "People", "Traces", "Updates"]) await open(name);
  const allowed = [/^\/api\/platform\//, /^\/api\/usage\/traces/, /^\/api\/updates\/(?:check|server)$/, /^\/api\/access\//, /^\/api\/licensing\/access$/];
  expect(calls.filter((call) => !allowed.some((pattern) => pattern.test(call.path))).map((call) => call.path)).toEqual([]);
});

it("24: renders the tabs in Arabic from the Arabic pack, right to left", async () => {
  await loadLocale("ar");
  await render();
  expect([...document.querySelectorAll('[role="tab"]')].map((one) => one.textContent)).toEqual(
    (["overview", "health", "bots", "engines", "people", "traces", "updates"] as const).map((key) => ar[`platform.tab.${key}`]));
  expect(document.querySelector('[role="tablist"]')!.className).not.toMatch(/\b(?:left|right|ml|mr|pl|pr)-/);
  expect(document.documentElement.dir).toBe("rtl");
  // Right to left, the arrow keys are mirrored: Left goes on to the next tab, Right comes back.
  const press = async (key: string) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); }); };
  await act(async () => { document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!.focus(); });
  await press("ArrowLeft");
  expect(document.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe(ar["platform.tab.health"]);
  expect(document.activeElement!.textContent).toBe(ar["platform.tab.health"]);
  await press("ArrowRight");
  expect(document.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe(ar["platform.tab.overview"]);
});

it("24: left to right, ArrowRight goes on to the next tab and ArrowLeft comes back", async () => {
  await render();
  expect(document.documentElement.dir).toBe("ltr");
  const press = async (key: string) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); }); };
  await act(async () => { tab("Overview").focus(); });
  await press("ArrowRight");
  expect(tab("Health").getAttribute("aria-selected")).toBe("true");
  await press("ArrowLeft");
  expect(tab("Overview").getAttribute("aria-selected")).toBe("true");
});

it("24: Updates in Arabic reads right to left, with only the version and the command isolated left to right", async () => {
  await loadLocale("ar");
  Object.assign(status, { mode: "command", command: "openmausbot update" });
  try {
    await render();
    await act(async () => { document.getElementById("platform-tab-updates")!.click(); });
    await act(async () => {});
    const lines = [...panel().querySelectorAll("p")].map((line) => line.textContent);
    expect(lines).toEqual(expect.arrayContaining([
      ar["platform.updates.current"].replace("{version}", "\u20669.9.9\u2069"),
      ar["platform.updates.available"].replace("{version}", "\u20669.9.10\u2069"),
      ar["sidebar.update.how"].replace("{command}", "\u2066openmausbot update\u2069"),
    ]));
    expect(panel().querySelector('[dir="ltr"]'), "no Arabic sentence is laid out left to right").toBeNull();
  } finally {
    Object.assign(status, { mode: "button", command: undefined });
  }
});
