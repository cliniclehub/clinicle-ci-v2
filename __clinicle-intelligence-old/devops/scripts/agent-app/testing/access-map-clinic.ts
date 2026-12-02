// A synthetic clinic for the Access Map: its people, groups, bots, Knowledge Base documents and the questions each bot
// answers, plus a stand-in model for the synthetic Claude CLI that routes and quotes from that data, so answers do not
// depend on the order a router lists bots in. No real patient, clinic or model.
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupColor } from "../../../../be/ai/shared/agent-platform.ts";

export const CLINIC_TEAM = { id: "team-clinic-1", name: "Clinicle Clinic" } as const;

export const CLINIC_PEOPLE = {
  olive: { email: "olive@clinic.test", role: "owner" },
  ada: { email: "ada@clinic.test", role: "admin" },
  dana: { email: "dana@clinic.test", role: "member" },
  rami: { email: "rami@clinic.test", role: "member" },
  lena: { email: "lena@clinic.test", role: "member" },
  omar: { email: "omar@clinic.test", role: "member" },
} as const satisfies Record<string, { email: string; role: "owner" | "admin" | "member" }>;
export type ClinicPerson = keyof typeof CLINIC_PEOPLE;
export const CLINIC_USERS = ["dana", "rami", "lena", "omar"] as const satisfies readonly ClinicPerson[];

export interface ClinicDocument {
  name: string;
  /** Paragraphs per page; a `.pdf` keeps its pages, anything else is one text file. */
  pages: string[][];
}

export interface ClinicBot {
  name: string;
  description: string;
  topic: RegExp;
  documents: ClinicDocument[];
}

export const CLINIC_BOTS = {
  dosage: {
    name: "Dosage assistant",
    description: "Adult and child medication doses, maximum daily doses and dose intervals.",
    topic: /\b(?:dose|dosed|dosage|doses|paracetamol|ibuprofen|medication|mg)\b/iu,
    documents: [{
      name: "Dosage guide.pdf",
      pages: [
        [
          "Dosage guide for common pain relief.",
          "The maximum daily dose of paracetamol for an adult is 4 grams in 24 hours.",
          "Leave at least four hours between two adult doses of paracetamol.",
        ],
        [
          "Doses for children.",
          "Children under 12 receive 15 mg of paracetamol per kilogram every 6 hours.",
          "Ibuprofen is not given to children who are dehydrated.",
        ],
      ],
    }],
  },
  hygiene: {
    name: "Infection control",
    description: "Hand hygiene, gloves and cleaning between patients.",
    topic: /\b(?:hand|hands|hygiene|glove|gloves|alcohol|rub|wash|washing|clean|cleaning)\b/iu,
    documents: [{
      name: "Hand hygiene.md",
      pages: [[
        "# Hand hygiene",
        "Clean your hands before and after every patient contact.",
        "Rub alcohol hand rub over all surfaces of both hands for 20 to 30 seconds.",
        "Wash with soap and water when hands are visibly dirty.",
        "Gloves never replace hand hygiene; clean your hands after taking gloves off.",
      ]],
    }],
  },
  appointments: {
    name: "Appointments desk",
    description: "Booking, rescheduling and cancelling appointments, and clinic opening hours.",
    topic: /\b(?:appointment|appointments|book|booking|cancel|cancelling|reschedule|rescheduling|opening|hours)\b/iu,
    documents: [{
      name: "Appointments.md",
      pages: [[
        "# Appointments",
        "The clinic is open from 8 am to 6 pm on weekdays.",
        "Patients must cancel at least 24 hours before the appointment time.",
        "A missed appointment can be rebooked once without a fee.",
      ]],
    }],
  },
  billing: {
    name: "Billing help",
    description: "Invoices, insurance claims, payment plans and refunds.",
    topic: /\b(?:bill|billing|invoice|invoices|insurance|claim|claims|payment|refund|refunds)\b/iu,
    documents: [{
      name: "Billing FAQ.md",
      pages: [[
        "# Billing questions",
        "Invoices are sent by post at the end of each month.",
        "Refunds are paid back to the original card within 10 working days.",
        "A payment plan spreads a bill over up to six monthly payments.",
      ]],
    }],
  },
} as const satisfies Record<string, ClinicBot>;
export type ClinicBotKey = keyof typeof CLINIC_BOTS;

export const CLINIC_ORCHESTRATOR = {
  name: "Clinic orchestrator",
  description: "Routes each question to the clinic bot that covers it.",
} as const;

export type ClinicGroupKey = "doctors" | "pharmacy" | "frontDesk";
export interface ClinicGroup {
  name: string;
  color: GroupColor;
  description: string;
  members: ClinicPerson[];
  bots: ClinicBotKey[];
}

/** Rami is in two groups; Omar's group has three bots; nobody has all four. */
export const CLINIC_GROUPS: Record<ClinicGroupKey, ClinicGroup> = {
  doctors: { name: "Doctors", color: "teal", description: "Physicians on the ward.", members: ["dana", "rami"], bots: ["dosage", "hygiene"] },
  pharmacy: { name: "Pharmacy", color: "purple", description: "Dispensary staff.", members: ["rami", "lena"], bots: ["dosage", "billing"] },
  frontDesk: { name: "Front desk", color: "orange", description: "Reception and bookings.", members: ["omar"], bots: ["hygiene", "appointments", "billing"] },
};

export interface ClinicQuestion {
  bot: ClinicBotKey;
  question: string;
  /** Picks this question out of a model prompt, whatever the router does to its wording. */
  ask: RegExp;
  quote: string;
  page?: number;
}

export const CLINIC_QUESTIONS = {
  adultDose: { bot: "dosage", question: "What is the maximum daily dose of paracetamol for an adult?", ask: /maximum daily dose|adult/iu,
    quote: "The maximum daily dose of paracetamol for an adult is 4 grams in 24 hours.", page: 1 },
  childDose: { bot: "dosage", question: "How is paracetamol dosed for a child under 12?", ask: /child/iu,
    quote: "Children under 12 receive 15 mg of paracetamol per kilogram every 6 hours.", page: 2 },
  handRub: { bot: "hygiene", question: "How long should hands be rubbed with alcohol hand rub?", ask: /alcohol|hand rub/iu,
    quote: "Rub alcohol hand rub over all surfaces of both hands for 20 to 30 seconds." },
  cancel: { bot: "appointments", question: "How much notice is needed to cancel an appointment?", ask: /cancel/iu,
    quote: "Patients must cancel at least 24 hours before the appointment time." },
  refund: { bot: "billing", question: "How long does a refund take?", ask: /refund/iu,
    quote: "Refunds are paid back to the original card within 10 working days." },
} as const satisfies Record<string, ClinicQuestion>;

export const OUT_OF_SCOPE_QUESTION = "What will the weather be tomorrow?";

/** The bots a person may use through the groups they are in. */
export function clinicBotsOf(person: ClinicPerson, groups: Record<string, Pick<ClinicGroup, "members" | "bots">> = CLINIC_GROUPS): ClinicBotKey[] {
  const keys = new Set(Object.values(groups).filter(({ members }) => members.includes(person)).flatMap(({ bots }) => bots));
  return (Object.keys(CLINIC_BOTS) as ClinicBotKey[]).filter((key) => keys.has(key));
}

const pdfString = (text: string) => `(${text.replace(/[\\()]/gu, (char) => `\\${char}`)})`;

function wrap(paragraph: string, width = 80): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of paragraph.split(/\s+/u)) {
    if (line && line.length + word.length + 1 > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}

/** A small valid PDF with one Helvetica text page per entry. */
export function clinicPdf(pages: readonly (readonly string[])[]): Buffer {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: string[] = [];
  for (const paragraphs of pages) {
    const lines = paragraphs.flatMap((paragraph) => [...wrap(paragraph), ""]);
    const content = `BT /F1 12 Tf 16 TL 56 780 Td ${lines.map((line) => `${pdfString(line)} Tj T*`).join(" ")} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const at = Buffer.byteLength(body);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** The body `POST /api/bots/<id>/knowledge` takes for one document, as the desktop sends it. */
export function clinicUpload(document: ClinicDocument) {
  if (!document.name.toLowerCase().endsWith(".pdf")) return { name: document.name, text: document.pages.flat().join("\n\n") };
  return {
    name: document.name, pdf: clinicPdf(document.pages).toString("base64"), pageCount: document.pages.length,
    pages: document.pages.map((paragraphs, index) => ({ page: index + 1, text: paragraphs.join("\n") })),
  };
}

type Passage = { source: number; text: string };
type Row = { question?: string; passages?: Passage[]; quote?: string | null };

function lastJson(prompt: string): unknown {
  for (const line of prompt.split("\n").reverse()) {
    if (!/^[[{]/u.test(line.trim())) continue;
    try { return JSON.parse(line); } catch {}
  }
  return null;
}

const factFor = (question = "") => Object.values(CLINIC_QUESTIONS).find(({ ask }) => ask.test(question));
const quoted = (row: Row) => {
  const fact = factFor(row.question);
  const passage = fact && row.passages?.find(({ text }) => text.includes(fact.quote));
  return fact && passage ? { source: passage.source, quote: fact.quote, text: fact.quote, match: "answer" } : null;
};
const supports = (row: Row) => Boolean(row.quote && row.passages?.some(({ text }) => text.includes(row.quote!)));

type RoutingRequest = { specialists: { number: number; name: string }[]; question: string };
const isRoutingRequest = (input: unknown): input is RoutingRequest => Boolean(input) && typeof input === "object" &&
  Array.isArray((input as RoutingRequest).specialists) && typeof (input as RoutingRequest).question === "string";

/** What the clinic's stand-in model replies to one prompt of the Knowledge Base or the router, or null for any other. */
export function clinicModelReply(prompt: string): string | null {
  const input = lastJson(prompt);
  if (isRoutingRequest(input)) {
    const { specialists, question } = input;
    const bot = Object.values(CLINIC_BOTS).find(({ topic }) => topic.test(question));
    return JSON.stringify({ specialist: specialists.find(({ name }) => name === bot?.name)?.number ?? 0 });
  }
  if (prompt.includes("Answer by selecting source quotes")) {
    if (Array.isArray(input)) return JSON.stringify({ parts: (input as Row[]).map(quoted) });
    return JSON.stringify(quoted((input ?? {}) as Row) ?? { source: 0, quote: "" });
  }
  if (prompt.includes("Independently verify proposed answers") && Array.isArray(input)) {
    return JSON.stringify({ supported: (input as Row[]).map(supports) });
  }
  if (prompt.includes('{"supportedSources"')) {
    const row = (input ?? {}) as Row;
    const fact = factFor(row.question);
    return JSON.stringify({ supportedSources: fact ? (row.passages ?? []).filter(({ text }) => text.includes(fact.quote)).map(({ source }) => source) : [] });
  }
  if (prompt.includes('"decision"')) {
    const answer = quoted((input ?? {}) as Row);
    return JSON.stringify(answer ? { evidence: answer.quote, decision: "supported" } : { evidence: "", decision: "insufficient" });
  }
  if (/\bverify\b/iu.test(prompt) && prompt.includes('{"supported":true}')) return JSON.stringify({ supported: true });
  return null;
}

/** Called first in the synthetic CLI: a one-shot prompt the clinic model knows is answered through the fake CLI's own
 * FAKE_CLAUDE_TEXT_FILE, and stdin is handed on unchanged for everything else. */
export async function installClinicModel(): Promise<void> {
  const format = process.argv[process.argv.indexOf("--output-format") + 1];
  if (!process.argv.includes("--output-format") || !["text", "json"].includes(format ?? "")) return;
  let prompt = "";
  for await (const chunk of process.stdin) prompt += String(chunk);
  const replay = new PassThrough();
  replay.end(prompt);
  Object.defineProperty(process, "stdin", { value: replay, configurable: true });
  const reply = clinicModelReply(prompt);
  if (reply === null) return;
  const dir = mkdtempSync(join(tmpdir(), "omb-clinic-model-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "reply.txt"), reply);
  delete process.env.FAKE_CLAUDE_TEXT_ROUTES;
  process.env.FAKE_CLAUDE_TEXT_FILE = join(dir, "reply.txt");
}
