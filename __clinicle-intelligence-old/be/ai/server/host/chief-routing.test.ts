import { describe, expect, it, vi } from "vitest";

import { PASSAGES_MARKER } from "../chief-router/passages.ts";
import { chiefRoutingMode, createChiefRouting, type ChiefRoutingDeps, type RoutingTurn } from "./chief-routing.ts";

const id = (n: number) => n.toString(16).padStart(64, "0");

const peers = [
  { id: "chief", name: "Clive", chiefOfStaff: true },
  { id: "dosage", name: "Dosage assistant", description: "Medication doses for adults and children." },
  { id: "appointments", name: "Appointments", description: "Booking, rescheduling and cancelling patient appointments." },
  { id: "billing", name: "Billing", description: "Invoices, payments, insurance claims and refunds." },
];
const libraries: Record<string, { id: string; name: string; passages: string[] }[]> = {
  dosage: [{ id: id(1), name: "Adult dosing.md", passages: ["The maximum daily dose of ibuprofen for adults is 1200 mg without a prescription."] }],
  appointments: [{ id: id(2), name: "Booking.md", passages: ["Patients can cancel an appointment online up to 24 hours before the visit."] }],
};

type Prompted = { specialists: { number: number; name: string }[]; question: string };
const prompted = (prompt: string) => JSON.parse(prompt.split("\n").at(-1)!) as Prompted;
const pickByName = (name: string) => (prompt: string) => {
  const { specialists } = prompted(prompt);
  return JSON.stringify({ specialist: specialists.findIndex((entry) => entry.name === name) + 1 });
};

function harness(overrides: Partial<ChiefRoutingDeps> = {}, model: (prompt: string) => string = pickByName("Dosage assistant")) {
  const coordinate = vi.fn<ChiefRoutingDeps["coordinate"]>(async () => ({ status: 200 }));
  const lines: string[] = [];
  const deps: ChiefRoutingDeps = {
    mode: () => "always",
    chief: (botId) => botId === "chief",
    peers: () => peers,
    library: (botId) => libraries[botId] ?? [],
    passages: () => ({ allowed: true, hosted: true }),
    history: () => [],
    generate: () => async (prompt) => model(prompt),
    coordinate,
    log: (line) => lines.push(line),
    ...overrides,
  };
  return { routing: createChiefRouting(deps), coordinate, lines };
}

const turn = (over: Partial<RoutingTurn> = {}): RoutingTurn => ({
  botId: "chief", threadId: "t1", generation: "g1", text: "What is the maximum dose of ibuprofen?",
  personLine: true, room: false, goalRun: false, localEngine: true, ...over,
});

describe("chiefRoutingMode", () => {
  it("reads the flag, with the environment winning", () => {
    expect(chiefRoutingMode({}, {})).toBe("local");
    expect(chiefRoutingMode({ features: { chiefRouting: "always" } }, {})).toBe("always");
    expect(chiefRoutingMode({ features: { chiefRouting: "always" } }, { OMB_CHIEF_ROUTING: "0" })).toBe("off");
    expect(chiefRoutingMode({ features: { chiefRouting: "off" } }, { OMB_CHIEF_ROUTING: "1" })).toBe("always");
    expect(chiefRoutingMode({ features: { chiefRouting: "off" } }, { OMB_CHIEF_ROUTING: "local" })).toBe("local");
    expect(chiefRoutingMode({ features: { chiefRouting: "off" } }, { OMB_CHIEF_ROUTING: "maybe" })).toBe("off");
  });
});

describe("createChiefRouting", () => {
  it("routes only a Chief's own person line at depth 0, outside rooms and goal runs, on an allowed engine", () => {
    const { routing } = harness();
    expect(routing.eligible(turn())).toBe(true);
    expect(routing.eligible(turn({ personLine: false }))).toBe(false);
    expect(routing.eligible(turn({ room: true }))).toBe(false);
    expect(routing.eligible(turn({ goalRun: true }))).toBe(false);
    expect(routing.eligible(turn({ ownFile: true })), "a file the Chief makes itself is not handed on whole").toBe(false);
    expect(routing.eligible(turn({ botId: "dosage" }))).toBe(false);
    expect(routing.eligible(turn({ text: "   " }))).toBe(false);
    expect(harness({ mode: () => "off" }).routing.eligible(turn())).toBe(false);
    expect(harness({ mode: () => "local" }).routing.eligible(turn({ localEngine: false }))).toBe(false);
    expect(harness({ mode: () => "local" }).routing.eligible(turn({ localEngine: true }))).toBe(true);
    expect(harness({ mode: () => "always" }).routing.eligible(turn({ localEngine: false }))).toBe(true);
  });

  it("gives each consulted teammate only its clause of a list, in one call, each brief with its own passages", async () => {
    const { routing, coordinate } = harness();
    const text = "Give me a briefing: appointments cancelled today, and unpaid invoices or refunds.";
    const routed = await routing.route(turn({ text }));
    expect(routed).toMatchObject({ kind: "choose", sent: 2 });
    expect(new Set(routed!.botIds)).toEqual(new Set(["appointments", "billing"]));
    expect(coordinate).toHaveBeenCalledTimes(1);
    const call = coordinate.mock.calls[0]![0];
    expect(new Set(call.botIds)).toEqual(new Set(["appointments", "billing"]));
    expect(call.message).toBe(text);
    expect(call.consult).toBe(true);
    expect(call.briefs!.appointments!.split(PASSAGES_MARKER)[0]).toBe("Give me a briefing: appointments cancelled today");
    expect(call.briefs!.billing).toBe("Give me a briefing: unpaid invoices or refunds.");
  });

  it("consults the teammate the router picks, with its matching passages, and ends the turn routed", async () => {
    const { routing, coordinate } = harness();
    await expect(routing.route(turn())).resolves.toEqual({ kind: "single", sent: 1, botIds: ["dosage"] });
    expect(coordinate).toHaveBeenCalledTimes(1);
    const call = coordinate.mock.calls[0]![0];
    expect(call).toMatchObject({ chiefId: "chief", threadId: "t1", generation: "g1", botIds: ["dosage"], consult: true });
    expect(call.message.startsWith("What is the maximum dose of ibuprofen?")).toBe(true);
    expect(call.message).toContain(PASSAGES_MARKER);
    expect(call.message).toContain("Adult dosing.md");
  });

  it("hands an instruction on as work, without passages when the engine may not read them", async () => {
    const { routing, coordinate } = harness({ passages: () => ({ allowed: false, hosted: true }) }, pickByName("Appointments"));
    await expect(routing.route(turn({ text: "Book Sara an appointment for Monday morning." }))).resolves.toMatchObject({ kind: "single", botIds: ["appointments"] });
    const call = coordinate.mock.calls[0]![0];
    expect(call.consult).toBe(false);
    expect(call.message).toBe("Book Sara an appointment for Monday morning.");
  });

  it("lets the model turn run when the router finds nobody", async () => {
    const { routing, coordinate, lines } = harness({}, () => JSON.stringify({ specialist: 0 }));
    await expect(routing.route(turn({ text: "Who won the football match last night?" }))).resolves.toBeNull();
    expect(coordinate).not.toHaveBeenCalled();
    expect(lines.at(-1)).toMatch(/^chief-router: none/u);
  });

  it("lets the model turn run when the model cannot be read, times out, or nobody can write the call", async () => {
    const unreadable = harness({}, () => "I think the dosage assistant");
    await expect(unreadable.routing.route(turn())).resolves.toBeNull();
    expect(unreadable.coordinate).not.toHaveBeenCalled();
    expect(unreadable.lines.at(-1)).toContain("InvalidKnowledgeReply");

    const slow = harness({ timeoutMs: 20, generate: () => () => new Promise(() => {}) });
    await expect(slow.routing.route(turn())).resolves.toBeNull();

    const nobody = harness({ generate: () => null });
    await expect(nobody.routing.route(turn())).resolves.toBeNull();
    expect(nobody.lines.at(-1)).toContain("no model can route");
  });

  it("falls through when the coordinator refuses every hand-off, and counts only the accepted ones", async () => {
    const refused = harness({ coordinate: vi.fn<ChiefRoutingDeps["coordinate"]>(async () => ({ status: 409, error: "busy" })) });
    await expect(refused.routing.route(turn())).resolves.toBeNull();
    expect(refused.lines.some((line) => line.includes("refused (409): busy"))).toBe(true);
  });

  it("splits a compound question across two teammates in one turn", async () => {
    const model = (prompt: string) => {
      const { specialists, question } = prompted(prompt);
      const name = /ibuprofen/iu.test(question) ? "Dosage assistant" : /cancel/iu.test(question) ? "Appointments" : "";
      return JSON.stringify({ specialist: specialists.findIndex((entry) => entry.name === name) + 1 });
    };
    const { routing, coordinate } = harness({}, model);
    const routed = await routing.route(turn({ text: "What is the maximum dose of ibuprofen and how do I cancel my appointment?" }));
    expect(routed).toEqual({ kind: "parts", sent: 2, botIds: ["dosage", "appointments"] });
    expect(coordinate.mock.calls.map(([call]) => [call.botIds, call.message.split(PASSAGES_MARKER)[0]])).toEqual([
      [["dosage"], "What is the maximum dose of ibuprofen"],
      [["appointments"], "how do I cancel my appointment?"],
    ]);
  });

  it("keeps a follow-up with the teammate this conversation asked before, without the model", async () => {
    const generate = vi.fn(async () => JSON.stringify({ specialist: 0 }));
    const { routing, coordinate } = harness({ history: () => [{ botId: "dosage", subject: "What is the adult dose of ibuprofen?" }], generate: () => generate });
    await expect(routing.route(turn({ text: "And for children?" }))).resolves.toMatchObject({ kind: "single", botIds: ["dosage"] });
    expect(generate).not.toHaveBeenCalled();
    expect(coordinate.mock.calls[0]![0].botIds).toEqual(["dosage"]);
  });

  it("consults both bots at once when the question names a subject of each", async () => {
    const generate = vi.fn(async () => JSON.stringify({ specialist: 1 }));
    const lab = { id: "lab", name: "Lab results", description: "Blood test results and reference ranges." };
    const { routing, coordinate } = harness({ peers: () => [...peers, lab], generate: () => generate });
    const routed = await routing.route(turn({ text: "Do I need an appointment for a blood test?" }));
    expect(routed).toMatchObject({ kind: "choose", sent: 2 });
    expect(generate).not.toHaveBeenCalled();
    expect(coordinate).toHaveBeenCalledTimes(1);
    expect(new Set(coordinate.mock.calls[0]![0].botIds)).toEqual(new Set(["lab", "appointments"]));
    expect(coordinate.mock.calls[0]![0].consult).toBe(true);
  });
});
