// A Chief of Staff whose model never calls coordinate_bots (the scripted fake engine replies in words only), with the
// harness routing the person's line to the teammate whose subject it names (host/chief-routing.ts).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../../../devops/scripts/agent-app/control-omb.ts";
import { request } from "../../../devops/scripts/agent-app/mcp-server.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

const ASSIGNED = "I have assigned the task to the right teammate.";
const ANSWERED = "Fasting is needed for a lipid panel, and you can book online up to 24 hours before.";

async function fixture(test: (f: any) => Promise<void>, chiefRouting: "off" | "local" | "always") {
  const scratch = mkdtempSync(join(tmpdir(), "chief-routing-"));
  // The Chief's own engine answers the router's one-shot classify prompt: the first listed specialist, whoever that is.
  const routes = join(scratch, "text-routes.json");
  writeFileSync(routes, JSON.stringify({ '"specialists":[{"number":1': '{"specialist":1}' }));
  // Only the fake engine's own knobs reach the server's environment; the flag is saved through the API like any setting.
  const session = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "Clive", "--section", "Leadership")).bot;
    const lab = (await cli("new-bot", "--name", "Lab results", "--section", "Clinical")).bot;
    const appointments = (await cli("new-bot", "--name", "Appointments", "--section", "Front desk")).bot;
    const dosage = (await cli("new-bot", "--name", "Dosage assistant", "--section", "Clinical")).bot;
    const billing = (await cli("new-bot", "--name", "Billing", "--section", "Finance")).bot;
    await api(`/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Clinical", "Front desk", "Finance"], acknowledgePeerScope: true }, "PATCH");
    await api(`/api/bots/${lab.id}`, { description: "Blood test results and reference ranges." }, "PATCH");
    await api(`/api/bots/${appointments.id}`, { description: "Booking, rescheduling and cancelling patient appointments." }, "PATCH");
    await api(`/api/bots/${dosage.id}`, { description: "Medication doses for adults and children." }, "PATCH");
    await api(`/api/bots/${billing.id}`, { description: "Invoices, payments, insurance claims and refunds." }, "PATCH");
    await api("/api/config", { features: { chiefRouting } }, "PATCH");
    const planPath = join(session.info.dataDir, "room-plan.json");
    const plan: Record<string, any> = {
      [chief.id]: { reply: ASSIGNED, resumeReply: ANSWERED },
      [lab.id]: { reply: "Fasting is needed for a lipid panel." },
      [appointments.id]: { reply: "Book online up to 24 hours before the visit." },
      [dosage.id]: { reply: "The maximum daily dose of ibuprofen for adults is 1200 mg without a prescription." },
      [billing.id]: { reply: "Invoices are payable within 30 days." },
    };
    writeFileSync(planPath, JSON.stringify(plan));
    const nodes = () => readHandoffs(session.info.dataDir);
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages;
    const ask = async (text: string) => {
      await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", text);
      return cli("wait", "--bot", chief.id, "--task", chief.activeTaskId, "--timeout", "40");
    };
    const botTexts = async () => (await messages(chief.activeTaskId)).filter((m: any) => m.role === "bot" && m.kind === "text").map((m: any) => m.text);
    // The "sent to" chip and the teammate's result row both point at its thread: one teammate, one id.
    const sentTo = async () => [...new Set((await messages(chief.activeTaskId)).flatMap((m: any) => m.threadRef?.botId ? [m.threadRef.botId] : []))];
    await test({ session, chief, lab, appointments, dosage, billing, nodes, messages, ask, botTexts, sentTo });
  } finally {
    await session.close();
    removeTempDir(scratch);
  }
}

it("consults both teammates whose subjects a question names, before the Chief's model turn, and the Chief answers once with their reports", () => fixture(async f => {
  expect((await f.ask("Do I need an appointment for a blood test?")).status).toBe("settled");
  const children = f.nodes().filter((node: any) => node.parentId);
  expect(children.map((node: any) => [node.botId, node.mode, node.status]).sort()).toEqual([
    [f.appointments.id, "consult", "completed"], [f.lab.id, "consult", "completed"],
  ].sort());
  expect(new Set(children.map((node: any) => node.parentId)).size).toBe(1);
  expect((await f.sentTo()).sort()).toEqual([f.appointments.id, f.lab.id].sort());
  const texts = await f.botTexts();
  expect(texts).toContain(ANSWERED);
  expect(texts).not.toContain(ASSIGNED);
}, "always"), 60_000);

it("consults three teammates at once when one line names a subject of each, with no model call", () => fixture(async f => {
  expect((await f.ask("Do I need an appointment for a blood test, and will I get an invoice for it?")).status).toBe("settled");
  const children = f.nodes().filter((node: any) => node.parentId);
  expect(children.map((node: any) => [node.botId, node.mode, node.status]).sort()).toEqual([
    [f.appointments.id, "consult", "completed"], [f.billing.id, "consult", "completed"], [f.lab.id, "consult", "completed"],
  ].sort());
  expect(new Set(children.map((node: any) => node.parentId)).size).toBe(1);
  expect((await f.sentTo()).sort()).toEqual([f.appointments.id, f.billing.id, f.lab.id].sort());
  const texts = await f.botTexts();
  expect(texts).toContain(ANSWERED);
  expect(texts).not.toContain(ASSIGNED);
}, "always"), 60_000);

it("hands each teammate only its own clause of a list, with the line's lead-in, in one call", () => fixture(async f => {
  const line = "Give me a morning briefing: appointments cancelled today, blood test results from this morning, and unpaid invoices or refunds.";
  expect((await f.ask(line)).status).toBe("settled");
  const children = f.nodes().filter((node: any) => node.parentId);
  expect(children.map((node: any) => [node.botId, node.mode, node.text]).sort()).toEqual([
    [f.appointments.id, "consult", "Give me a morning briefing: appointments cancelled today"],
    [f.billing.id, "consult", "Give me a morning briefing: unpaid invoices or refunds."],
    [f.lab.id, "consult", "Give me a morning briefing: blood test results from this morning"],
  ].sort());
  expect(new Set(children.map((node: any) => node.parentId)).size).toBe(1);
  expect((await f.sentTo()).sort()).toEqual([f.appointments.id, f.billing.id, f.lab.id].sort());
  expect(await f.botTexts()).toContain(ANSWERED);
}, "always"), 60_000);

it("asks its own engine which teammate a plain question is for, and hands it on as a consultation", () => fixture(async f => {
  expect((await f.ask("What is the maximum dose of ibuprofen for an adult?")).status).toBe("settled");
  const children = f.nodes().filter((node: any) => node.parentId);
  expect(children.map((node: any) => [node.botId, node.mode, node.text])).toEqual([[f.dosage.id, "consult", "What is the maximum dose of ibuprofen for an adult?"]]);
  expect(await f.sentTo()).toEqual([f.dosage.id]);
  expect(await f.botTexts()).toContain(ANSWERED);
}, "always"), 60_000);

it("leaves the Chief's turn alone when routing is off: the model says it assigned the work and nothing was sent", () => fixture(async f => {
  expect((await f.ask("Do I need an appointment for a blood test?")).status).toBe("settled");
  expect(f.nodes().filter((node: any) => node.parentId)).toEqual([]);
  expect(await f.sentTo()).toEqual([]);
  expect(await f.botTexts()).toContain(ASSIGNED);
}, "off"), 60_000);
