// A demo workspace you can bring up at any time: `pnpm demo setup` once, then `pnpm demo start`.
//
//   pnpm demo setup        fresh data folder, the owner's account, demo people, the local AI engine
//   pnpm demo connect-sql  save the AllureClinicalDemo SQL Server connection, with the demo stopped (the password is typed by you, hidden)
//   pnpm demo start        mail sink + server + web app; seeds bots, departments, people and documents on first start,
//                          and grants the data bots the SQL connection (Live SQL queries on their approved views) once it is saved
//   pnpm demo chief claude|local  run the Chief of Staff on Claude (your sign-in) or on the local model
//   pnpm demo sync         re-apply the demo bots' instructions, approval levels and SQL grants on a running demo
//   pnpm demo reset        delete the demo data folder (asks first)
//
// Everything lives in DEMO_DATA_DIR (default ~/.clinicle-demo), never in the repo. Synthetic data only.
//
// The demo is a clinic server several people sign in to, so a local request with no session may not change it
// (be/ai/server/host/people-host.ts clinicShared): this script signs in as the demo's owner and works as that person.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { configHash } from "../../../be/ai/server/agent-platform/registry.ts";
import { SQLSERVER_CONNECTIONS_FILE, SQLSERVER_MIGRATED_SUFFIX } from "../../../be/ai/server/data/sqlserver.ts";
import { createPasswordAccounts, PASSWORD_ACCOUNTS_FILE } from "../../../be/ai/server/password-accounts.ts";
import { hashPassword } from "../../../be/ai/server/password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../../../be/ai/server/people-store.ts";
import type { DiscoveredObject, SqlMappingDefinition } from "../../../be/ai/shared/agent-platform.ts";
import type { TeamPeopleChange, TeamRolesListing } from "../../../be/ai/shared/team-roles.ts";
import { coversViews, demoBotSqlConfig, demoMappingDefinition, EVERYONE, MAPPING_SET_NAME } from "./demo-sql-grant.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DATA_DIR = resolve(process.env.DEMO_DATA_DIR ?? join(homedir(), ".clinicle-demo"));
const PORT = Number(process.env.DEMO_PORT ?? 8899);
const UI_PORT = Number(process.env.DEMO_UI_PORT ?? 5299);
const WEBHOOK_PORT = Number(process.env.DEMO_WEBHOOK_PORT ?? PORT + 1);
const SMTP_PORT = Number(process.env.DEMO_SMTP_PORT ?? 2527);
const OLLAMA = process.env.DEMO_OLLAMA_URL ?? "http://127.0.0.1:11434";
const SQL_CONNECTION = process.env.DEMO_SQL_CONNECTION ?? "allure";
const ACCOUNTS_FILE = join(DATA_DIR, "DEMO-ACCOUNTS.txt");
const INBOX_FILE = join(DATA_DIR, "demo-inbox.jsonl");
/** The latest sign-in code for each person, readable at a glance. */
const CODES_FILE = join(DATA_DIR, "SIGN-IN-CODES.txt");
const SEEDED_FILE = join(DATA_DIR, "demo-seeded.json");
const ROOM_FILE = join(DATA_DIR, "demo-room.json");
const ROOM_NAME = "Allure HQ";
const OPTIONS_FILE = join(DATA_DIR, "demo-options.json");
type DemoOptions = { chiefEngine?: "claude" | "local" };
const options = (): DemoOptions => { try { return JSON.parse(readFileSync(OPTIONS_FILE, "utf8")) as DemoOptions; } catch { return {}; } };
const API = `http://127.0.0.1:${PORT}`;

/** The clinic's owner: an account in people.db that signs in with its email and password. */
const OWNER_EMAIL = "owner@example.test";
/** The owner's username in a demo folder made before accounts were people (signin-password.json): its password is kept. */
const LEGACY_OWNER = "owner";
/** Synthetic people on example.test: they sign in with a code the local mail sink shows. */
const PERSON = {
  dana: "dana.director@example.test", // Operations director, admin
  rania: "rania.frontdesk@example.test", // Front desk manager
  omar: "omar.clinical@example.test", // Clinical lead
  lina: "lina.nurse@example.test", // Nurse
  sam: "sam.finance@example.test", // Finance officer
  yousef: "yousef.supply@example.test", // Inventory and purchasing
  maya: "maya.marketing@example.test", // Marketing, front desk team
};
const PEOPLE = { admins: [PERSON.dana], members: [PERSON.rania, PERSON.omar, PERSON.lina, PERSON.sam, PERSON.yousef, PERSON.maya] };
const DEPARTMENTS = [
  { name: "Operations", managers: [PERSON.dana], members: [], access: "chat" },
  { name: "Front Desk", managers: [PERSON.rania], members: [PERSON.maya], access: "chat" },
  { name: "Clinical", managers: [PERSON.omar], members: [PERSON.lina], access: "chat" },
  { name: "Finance", managers: [PERSON.sam], members: [], access: "chat" },
  { name: "Supply Chain", managers: [PERSON.yousef], members: [], access: "chat" },
];
const SQL_HINT = `Your data is the Allure clinics' database, the saved SQL Server connection sqlserver://${SQL_CONNECTION}. `
  + `To answer, first load only the views you need: data_load with source sqlserver://${SQL_CONNECTION} and sheet set to the view, `
  + "for example dbo.ci_appointments (a comma list loads several). Each loaded table is named after its view without the schema (dbo.ci_items loads as ci_items): "
  + "query those names with data_sql, never dbo.-prefixed ones. Then give the numbers. "
  + "Branch ids are BR-01 Riyadh, BR-02 Jeddah, BR-03 Dammam, BR-04 Khobar, BR-05 Makkah. Never ask anyone for a database password, "
  + "never invent a file path, item, id or number that is not in the loaded rows, and say which view each number came from. Always compute totals, averages and counts with data_sql over the whole table, never by hand from sample rows. "
  + "Report only rows a data_sql call returned in this turn: writing a query is not running it, so call data_sql and wait for its result before you answer.";
/** The views each data bot is granted (demo-sql-grant.ts): operational views only. Patient identities (ci_patients,
 * ci_patient_contacts, ci_clinical_notes) are never approved, and a column that names a person is dropped from every view. */
const VIEWS = {
  appointments: ["ci_appointments", "ci_doctor_slots", "ci_branches", "ci_services"],
  experience: ["ci_patient_feedback", "ci_leads", "ci_branches"],
  treatment: ["ci_treatment_plans", "ci_visits", "ci_services", "ci_branches"],
  finance: ["ci_patient_billing", "ci_sales_invoices", "ci_budgets", "ci_branches"],
  inventory: ["ci_stock_on_hand", "ci_items", "ci_purchase_orders", "ci_suppliers"],
} as const;
/** Every view the demo approves on the connection; the Clinic Analyst may load all of them. */
const SQL_VIEWS: readonly string[] = [...new Set(Object.values(VIEWS).flat())];
/** The description is the sentence the Chief router scores a person's line against (host/chief-routing.ts) and the one the
 * Chief's own prompt lists: it names the subjects in the words a question uses. The title stays the short label under the name.
 * A bot with `views` is a data bot: sync grants it Live SQL queries on exactly those views (grantSql). */
const BOTS = [
  { name: "Clinic Analyst", title: "Cross-clinic numbers from the database", description: "Cross-clinic numbers that span several areas at once: appointments, revenue, patients and branches from the whole database.", section: "Operations", approvalMode: "full", views: SQL_VIEWS,
    soul: `You are Allure's operations analyst for questions that span several areas. ${SQL_HINT} Useful views: every approved dbo.ci_ view (operational data; patient identities are not approved). Answer in a few lines; chart with data_show when asked.` },
  { name: "Clinic Policies", title: "Policies, consent and aftercare", description: "Allure's written policies and guides: booking, cancellation and no-show fees, late cancellation charges, consent forms, laser safety, aftercare instructions, hand hygiene and infection prevention, branch opening hours.", section: "Operations", approvalMode: "ask", knowledge: true,
    soul: "You answer staff questions about Allure's clinic policies, consent and aftercare from your Knowledge Base, which holds the full documents: booking and cancellation (fees for late cancellations and no-shows), laser safety and consent, aftercare, and branch hours. "
      + "Quotes from it come with the person's message, and the person sees their sources as links in this chat: answer briefly from those quotes and cite each as given. For a follow-up question, call knowledge_base (listed as agents_knowledge_base) first. "
      + "When the files do not cover something, say so. Never invent policy, and never answer a policy question from memory." },
  { name: "Research Librarian", title: "Public datasets from online libraries", description: "Public reference datasets from online open-data libraries such as Our World in Data, loaded and exported as CSV or Excel.", section: "Operations", approvalMode: "full",
    soul: "You fetch public reference data from online open-data libraries into Data with data_load, using the exact https URL you are given or one from Our World in Data (https://ourworldindata.org/grapher/<chart>.csv). Load it with data_load (source: the URL, name: a short table name such as health_spending). Its columns are Entity, Code, Year and the value as the 4th column, whose long name you never type: write #4. Latest value per country: SELECT Entity, Year, round(#4, 1) AS value FROM health_spending WHERE Entity IN ('Saudi Arabia', 'United Kingdom') QUALIFY row_number() OVER (PARTITION BY Entity ORDER BY Year DESC) = 1. Trend: SELECT Entity, Year, round(#4, 1) AS value FROM health_spending WHERE Entity IN (...) AND Year >= 2010 ORDER BY Entity, Year, then data_show it as a line chart (x Year, y value, color Entity). Use double quotes for any other identifier, never backticks. Name the source (Our World in Data) and the year. When asked to export, use data_export with format csv or xlsx." },
  { name: "Appointments Desk", title: "Bookings, no-shows, slots and channels", description: "Appointment bookings and each appointment's status, no-show and cancelled appointments as events, booking channels, doctor slots and schedules.", section: "Front Desk", approvalMode: "full", views: VIEWS.appointments,
    soul: `You run Allure's appointment desk. ${SQL_HINT} Load sheet "dbo.ci_appointments" (status, booking_channel, branch_id, service_code, appointment_start); by status: SELECT status, count(*) FROM ci_appointments GROUP BY status. For slots load dbo.ci_doctor_slots (slot_status, block_reason); for names load dbo.ci_branches and dbo.ci_services.` },
  { name: "Patient Experience", title: "Feedback, leads and campaigns", description: "Patient feedback and satisfaction scores by channel, complaints and compliments, marketing leads and campaigns.", section: "Front Desk", approvalMode: "full", views: VIEWS.experience,
    soul: `You look after patient feedback and marketing leads at Allure. ${SQL_HINT} Feedback: load sheet "dbo.ci_patient_feedback" (channel, score 1-10, feedback_type). Average score: SELECT round(avg(score), 1) FROM ci_patient_feedback. By channel: SELECT channel, round(avg(score), 1) AS avg_score, count(*) FROM ci_patient_feedback GROUP BY channel ORDER BY avg_score. Leads: dbo.ci_leads (source, campaign, lead_status, service_interest). Never list patients' names or phone numbers; give counts and scores.` },
  { name: "Treatment Coordinator", title: "Visits, treatment plans and waiting times", description: "Treatment plans and their sessions, patient visits, waiting times, active and completed plans and next due dates.", section: "Clinical", approvalMode: "full", views: VIEWS.treatment,
    soul: `You coordinate treatments at Allure. ${SQL_HINT} Plans: load sheet "dbo.ci_treatment_plans" (service_code, total_sessions, completed_sessions, plan_status, next_due_date); active ones: SELECT plan_id, service_code, completed_sessions, total_sessions, next_due_date FROM ci_treatment_plans WHERE plan_status = 'Active'. Visits: dbo.ci_visits (visit_type, visit_status, branch_id, waiting_min). Services: dbo.ci_services (service_code, service_name_en). Never quote clinical notes or patient identities; give counts, statuses and dates only from the loaded rows.` },
  { name: "Finance Analyst", title: "Billing, ZATCA invoices, VAT and budgets", description: "Billing and invoices, ZATCA e-invoicing, VAT, payments and insurance, net revenue by branch, budgets.", section: "Finance", approvalMode: "full", views: VIEWS.finance,
    soul: `You are Allure's finance analyst. ${SQL_HINT} Revenue and VAT per visit: load sheet "dbo.ci_patient_billing" (branch_id, net_amount, vat_amount, payment_method, insurance_company); by branch: SELECT branch_id, sum(net_amount) AS net_revenue, sum(vat_amount) AS vat FROM ci_patient_billing GROUP BY branch_id ORDER BY net_revenue DESC. Invoices and ZATCA: dbo.ci_sales_invoices (invoice_type, zatca_status, net_amount, vat_amount). Budgets: dbo.ci_budgets. Amounts are in SAR.` },
  { name: "Inventory Manager", title: "Stock, expiry, purchase orders and suppliers", description: "Stock on hand, items to reorder below their reorder level, expiry dates, purchase orders and suppliers.", section: "Supply Chain", approvalMode: "full", views: VIEWS.inventory,
    soul: `You manage Allure's stock and purchasing. ${SQL_HINT} Load sheet "dbo.ci_stock_on_hand, dbo.ci_items" together: stock quantity and expiry_date are in ci_stock_on_hand, item_name and reorder_level in ci_items, joined on item_code. Purchase orders: dbo.ci_purchase_orders (po_status, quantity_ordered, quantity_received); suppliers: dbo.ci_suppliers. Below reorder: SELECT i.item_name, s.quantity, i.reorder_level FROM ci_stock_on_hand s JOIN ci_items i USING (item_code) WHERE s.quantity < i.reorder_level. Expired: SELECT i.item_name, s.expiry_date FROM ci_stock_on_hand s JOIN ci_items i USING (item_code) WHERE s.expiry_date < current_date.` },
] as const;
/** Bots an earlier version of the demo made; sync removes them. */
const RETIRED = ["Triage Nurse", "Ward Scheduler"];
/** Departments an earlier version of the demo made; sync removes them once no bot is in them. */
const RETIRED_DEPARTMENTS = ["Nursing"];
const ROUTES = BOTS.map((bot) => `- ${bot.name} (${bot.section}): ${bot.description}`).join("\n");
const CHIEF_SOUL = "You are the Chief of Staff for Allure, a chain of five aesthetic clinics in Saudi Arabia, and the one person staff talk to. "
  + "You do not answer data questions yourself: for each request, pick the right specialist below and hand the work to them with "
  + "agents_coordinate_bots, telling them exactly what to find. For a request that spans areas, hand each part to its specialist, "
  + "then combine their answers into one short reply that names who answered what. Keep replies brief and in plain English.\n"
  + `Specialists:\n${ROUTES}`;

/** The server needs Node 24+ (node:sqlite): this Node if it is new enough, else one found in the usual places. */
function node24(): string {
  const major = (bin: string) => { try { return Number(/^v(\d+)/.exec(execFileSync(bin, ["--version"]).toString().trim())?.[1] ?? 0); } catch { return 0; } };
  for (const bin of [process.execPath, "/opt/homebrew/bin/node", "/usr/local/bin/node", join(homedir(), ".volta/bin/node")]) {
    if (existsSync(bin) && major(bin) >= 24) return bin;
  }
  fail(`the demo server needs Node.js 24 or later (this is ${process.version}). Install it (e.g. brew install node) and try again.`);
}

function log(line = "") { process.stdout.write(`${line}\n`); }
function fail(line: string): never { process.stderr.write(`demo: ${line}\n`); process.exit(1); }

async function ollamaModel(): Promise<string> {
  if (process.env.DEMO_MODEL) return process.env.DEMO_MODEL;
  const tags = await fetch(`${OLLAMA}/api/tags`).then((r) => r.json() as Promise<{ models?: Array<{ name: string; capabilities?: string[] }> }>).catch(() => null);
  const names = (tags?.models ?? []).map((m) => m.name).filter((name) => !/embed/i.test(name) && !/-omb-\d+k$/.test(name));
  if (!names.length) fail(`no chat model found in Ollama at ${OLLAMA}. Start Ollama and pull one, e.g.: ollama pull qwen2.5:7b-instruct`);
  return names.find((name) => name.startsWith("qwen2.5:7b-instruct")) ?? names[0]!;
}

const ROLE_OF: Record<string, string> = {
  [PERSON.dana]: "Operations director (admin)", [PERSON.rania]: "Front desk manager", [PERSON.omar]: "Clinical lead",
  [PERSON.lina]: "Nurse", [PERSON.sam]: "Finance officer", [PERSON.yousef]: "Inventory and purchasing", [PERSON.maya]: "Marketing",
};
function accountsText(password: string): string {
  const where = (email: string) => DEPARTMENTS.flatMap((d) => d.managers.includes(email) ? [`manages ${d.name}`] : d.members.includes(email) ? [`in ${d.name}`] : []).join(", ");
  return [
    "Clinicle Intelligence demo workspace: accounts (synthetic, for demos only)",
    "",
    `Web app:  http://127.0.0.1:${UI_PORT}`,
    "",
    "Owner (sign in with Password)",
    `  email:    ${OWNER_EMAIL}`,
    `  password: ${password}`,
    "",
    "People (sign in with Email: open the web app's sign-in page, type the address, Send code;",
    `the code appears in the \`pnpm demo start\` terminal and in ${CODES_FILE})`,
    ...[...PEOPLE.admins, ...PEOPLE.members].map((email) => `  ${email.padEnd(30)} ${ROLE_OF[email] ?? ""}; ${where(email)}`),
    "",
    `SQL Server: the data bots load sqlserver://${SQL_CONNECTION}, saved with pnpm demo connect-sql (demo stopped) and granted to them on start and sync`,
    "Suggested questions: devops/docs/agent-app/demo-questions.md",
    "",
  ].join("\n");
}

/**
 * The demo's owner as a clinic account. The people on the sign-in list become accounts when the server first starts
 * (people-migration.ts), but a password account whose username is not an email is not moved, and nobody is the owner
 * until one is named. So the owner's row is written here: with `hash` for a new demo, and for a demo folder made
 * before accounts were people with the password its "owner" username already had. Safe to run again.
 */
function ensureOwner(hash?: string): void {
  const people = createPeopleStore(join(DATA_DIR, PEOPLE_FILE));
  try {
    if (people.owner()) return;
    const kept = hash ?? createPasswordAccounts(join(DATA_DIR, PASSWORD_ACCOUNTS_FILE)).all().find((account) => account.username === LEGACY_OWNER)?.hash;
    if (!kept) fail(`${DATA_DIR} has no owner and no saved owner password to give one. Name one with: pnpm omb people owner ${OWNER_EMAIL} --data-dir ${DATA_DIR}`);
    const row = people.byEmail(OWNER_EMAIL);
    if (row) fail(`${OWNER_EMAIL} has an account in ${DATA_DIR} but is not its owner. Make it the owner with: pnpm omb people owner ${OWNER_EMAIL} --data-dir ${DATA_DIR}`);
    // Not `demo: true`: that marks the accounts whose passwords README.md publishes (cli-people.ts DEMO_ACCOUNTS); this one's is random.
    people.create({ email: OWNER_EMAIL, name: "Demo Owner", role: "owner", passwordHash: kept, createdBy: "demo" });
    if (!hash) log(`  owner: the demo's owner now signs in with the email ${OWNER_EMAIL} and the same password as before`);
  } finally {
    people.close();
  }
}

async function setup() {
  if (existsSync(join(DATA_DIR, "config.json"))) fail(`${DATA_DIR} already holds a demo. Use: pnpm demo start, or pnpm demo reset first.`);
  mkdirSync(join(DATA_DIR, "home"), { recursive: true, mode: 0o700 });
  chmodSync(DATA_DIR, 0o700);
  const model = await ollamaModel();
  const config = {
    instances: { ollama: { driver: "openai-compat", displayName: "Ollama", config: { url: `${OLLAMA}/v1`, catalog: "ollama", model } } },
    defaultModelSelection: { instanceId: "ollama", model },
    signIn: PEOPLE,
    // Small local models copy recalled passages from other conversations word for word; demos read better without it.
    features: { autoRecall: false, roomMemoryCapture: false },
  };
  writeFileSync(join(DATA_DIR, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const password = `Demo-${randomBytes(9).toString("base64url")}`;
  ensureOwner(await hashPassword(password));
  writeFileSync(ACCOUNTS_FILE, accountsText(password), { mode: 0o600 });

  log(`Demo workspace created in ${DATA_DIR}`);
  log(`AI engine: Ollama (${model}) at ${OLLAMA}`);
  log(`Owner sign-in: email ${OWNER_EMAIL}, password ${password}`);
  log(`(also saved, owner-only, in ${ACCOUNTS_FILE})`);
  log("");
  log("Next: pnpm demo connect-sql   (once, to add the AllureClinicalDemo database)");
  log("Then: pnpm demo start");
}

/** Whether something answers on a local port: the demo's own server or web app. */
const listening = (port: number) => new Promise<boolean>((done) => {
  const socket = connect(port, "127.0.0.1", () => { socket.destroy(); done(true); });
  socket.on("error", () => done(false));
  socket.setTimeout(1500, () => { socket.destroy(); done(false); });
});

async function connectSql() {
  if (!existsSync(join(DATA_DIR, "config.json"))) fail("run pnpm demo setup first.");
  // The connection goes into the Vault, which a running server holds: the terminal command refuses while the demo runs.
  if (await listening(PORT)) fail(`the demo is running on port ${PORT}. Stop it (Ctrl-C where it runs), then: pnpm demo connect-sql`);
  const server = process.env.DEMO_SQL_SERVER ?? "testallureclinicaldemo.database.windows.net";
  const database = process.env.DEMO_SQL_DATABASE ?? "AllureClinicalDemo";
  let user = process.env.DEMO_SQL_USER;
  if (!user) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    user = (await rl.question(`SQL login for ${database} (a read-only login meant for the app): `)).trim();
    rl.close();
  }
  if (!user) fail("no login given.");
  const run = (args: string[]) => new Promise<number>((done) => {
    const child = spawn(node24(), ["--experimental-strip-types", join(ROOT, "be/ai/server/openmausbot.ts"), "sqlserver", ...args, "--data-dir", DATA_DIR], { cwd: ROOT, stdio: "inherit" });
    child.on("exit", (code) => done(code ?? 1));
  });
  if (await run(["add", SQL_CONNECTION, "--server", server, "--database", database, "--user", user]) !== 0) process.exit(1);
  const tested = await run(["test", SQL_CONNECTION]);
  if (tested === 0) {
    log("");
    log(`Next: pnpm demo start. On start, and on every pnpm demo sync, the demo grants its data bots this connection the governed way:`);
    log(`an approved mapping set over the dbo.ci_ views they use, and Live SQL queries on sqlserver://${SQL_CONNECTION} published for each bot (Settings → Bot Builder).`);
  }
  process.exit(tested);
}

/** A local SMTP sink: accepts the server's sign-in mail and shows each code; it never sends anything anywhere. */
function startMailSink(): Promise<() => void> {
  return new Promise((ready, reject) => {
    const server = createServer((socket) => {
      let buffer = "", inData = false, to: string[] = [], body = "";
      const say = (line: string) => socket.write(`${line}\r\n`);
      say("220 localhost demo-mail-sink");
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (let i = buffer.indexOf("\r\n"); i >= 0; i = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              const code = /(\d{4}) ?(\d{4})/.exec(body.replace(/=\r?\n/g, ""));
              const entry = { at: new Date().toISOString(), to, code: code ? `${code[1]}${code[2]}` : null };
              appendFileSync(INBOX_FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
              const codes = existsSync(INBOX_FILE) ? readFileSync(INBOX_FILE, "utf8").trim().split("\n").map((line) => JSON.parse(line) as typeof entry) : [];
              const latest = new Map<string, typeof entry>();
              for (const row of codes) for (const email of row.to) latest.set(email, row);
              writeFileSync(CODES_FILE, ["Latest sign-in code for each demo person (a code works once, for 10 minutes):", "",
                ...[...latest].map(([email, row]) => `${email.padEnd(32)} ${row.code ?? "?"}   (${new Date(row.at).toLocaleTimeString()})`), ""].join("\n"), { mode: 0o600 });
              log(`\n  ✉  Sign-in code for ${to.join(", ")}: ${entry.code ?? "(see demo-inbox.jsonl)"}\n`);
              body = ""; to = [];
              say("250 OK");
            } else body += `${line.startsWith("..") ? line.slice(1) : line}\n`;
            continue;
          }
          const verb = line.slice(0, 4).toUpperCase();
          if (verb === "EHLO") socket.write("250-localhost\r\n250 8BITMIME\r\n");
          else if (verb === "RCPT") { const m = /<([^>]+)>/.exec(line); if (m) to.push(m[1]!); say("250 OK"); }
          else if (verb === "DATA") { inData = true; say("354 go ahead"); }
          else if (verb === "QUIT") { say("221 bye"); socket.end(); }
          else say("250 OK");
        }
      });
      socket.on("error", () => {});
    });
    server.once("error", reject);
    server.listen(SMTP_PORT, "127.0.0.1", () => ready(() => server.close()));
  });
}

async function waitFor(url: string, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail(`${url} did not answer within ${seconds}s`);
}

const ownerPassword = () => (existsSync(ACCOUNTS_FILE) ? /password: (\S+)/.exec(readFileSync(ACCOUNTS_FILE, "utf8"))?.[1] : undefined);

/** The owner's session for this run, signed in once with the password in DEMO-ACCOUNTS.txt and signed out at the end. */
let session: Promise<string> | null = null;
function ownerSession(): Promise<string> {
  return session ??= (async () => {
    const password = ownerPassword();
    if (!password) fail(`no owner password in ${ACCOUNTS_FILE}; run pnpm demo reset, then pnpm demo setup.`);
    const response = await fetch(`${API}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: OWNER_EMAIL, password, label: "pnpm demo" }) });
    const token = /^[^=]+=([^;]+)/.exec(response.headers.getSetCookie()[0] ?? "")?.[1];
    if (!response.ok || !token) fail(`the demo's owner (${OWNER_EMAIL}) could not sign in: ${response.status} ${(await response.text()).slice(0, 300)}`);
    return decodeURIComponent(token);
  })();
}
async function signOut(): Promise<void> {
  if (!session) return;
  const token = await session;
  session = null;
  await fetch(`${API}/api/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => {});
}

async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${await ownerSession()}`, ...init.headers } });
  const text = await response.text();
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${response.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

type BotSummary = { id: string; name: string; section?: string; defaultBot?: unknown; chiefOfStaff?: boolean };
const listBots = async () => { const listed = await api<BotSummary[] | { bots: BotSummary[] }>("/api/bots"); return Array.isArray(listed) ? listed : listed.bots; };

/** Brings the running demo to this file's people, departments, bots, Chief, documents and SQL grants. Safe to run again. */
async function reconcile() {
  await syncPeople().catch((error) => log(`  people skipped (${(error as Error).message})`));
  await allowFullAccess();
  const config = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as { defaultModelSelection: { instanceId: string; model: string } };
  let bots = await listBots();
  for (const name of RETIRED) {
    const old = bots.find((bot) => bot.name === name);
    if (old) await api(`/api/bots/${old.id}`, { method: "DELETE" }).then(() => log(`  removed the earlier demo bot ${name}`), () => {});
  }
  const sections = await api<{ sections: string[] }>("/api/sidebar-sections").then((r) => r.sections, (): string[] => []);
  for (const name of RETIRED_DEPARTMENTS) {
    if (sections.includes(name) && !bots.some((bot) => bot.section === name && !RETIRED.includes(bot.name))) {
      await api(`/api/sidebar-sections?section=${encodeURIComponent(name)}`, { method: "DELETE" }).then(() => log(`  removed the earlier demo department ${name}`), () => {});
    }
  }
  for (const bot of BOTS) {
    let id = bots.find((candidate) => candidate.name === bot.name)?.id;
    if (!id) {
      const made = await api<{ id?: string; bot?: { id: string } }>("/api/bots", { method: "POST", body: JSON.stringify({ name: bot.name, title: bot.title, description: bot.description, section: bot.section, modelSelection: config.defaultModelSelection }) });
      id = made.id ?? made.bot!.id;
    }
    // New bots take the saved "New bot" defaults for instructions and approval: set this bot's own every time.
    await api(`/api/bots/${id}`, { method: "PATCH", body: JSON.stringify({ title: bot.title, description: bot.description, section: bot.section, soul: bot.soul, approvalMode: bot.approvalMode }) });
    log(`  bot: ${bot.name} (${bot.section})`);
    if ("knowledge" in bot && bot.knowledge) await syncKnowledge(id);
  }
  bots = await listBots();
  await grantSql(bots).catch((error) => log(`  SQL grants skipped (${(error as Error).message})`));
  const chief = bots.find((bot) => bot.chiefOfStaff) ?? bots.find((bot) => bot.defaultBot);
  if (chief) {
    await api(`/api/bots/${chief.id}`, { method: "PATCH", body: JSON.stringify({ chiefOfStaff: true, managedSections: DEPARTMENTS.map((d) => d.name), acknowledgePeerScope: true, soul: CHIEF_SOUL }) })
      .then(() => log(`  Chief of Staff: ${chief.name}, routing to every department`), (error) => log(`  Chief of Staff skipped (${(error as Error).message})`));
  }
  if (chief) await applyChiefEngine(chief.id);
  if (chief && !existsSync(ROOM_FILE)) {
    const members = [chief.id, ...BOTS.map((bot) => bots.find((candidate) => candidate.name === bot.name)?.id).filter((id): id is string => Boolean(id))];
    const bulletin = `${ROOM_NAME} is where staff talk to the Chief of Staff, ${chief.name}, who answers every message here and hands each part of a request to the right specialist below; their answers come back into this room. `
      + "Specialists load the Allure clinics' database (sqlserver://" + SQL_CONNECTION + ") themselves. Keep replies short and give numbers with where they came from. "
      + `Mention a specialist with @ to ask them directly.\n${ROUTES}`;
    await api<{ group: { id: string } }>("/api/groups", { method: "POST", body: JSON.stringify({ name: ROOM_NAME, memberIds: members, setup: { bulletin, defaultResponder: { kind: "member", botId: chief.id } } }) })
      .then((made) => { writeFileSync(ROOM_FILE, `${JSON.stringify({ id: made.group.id })}\n`); log(`  group chat: ${ROOM_NAME}, led by ${chief.name}, with ${members.length - 1} specialists`); },
        (error) => log(`  group chat skipped (${(error as Error).message})`));
  }
  await syncDepartments().catch((error) => log(`  departments skipped (${(error as Error).message})`));
}

/**
 * A clinic server runs nothing above Auto unless its owner raises the limit (people-host.ts clinicApproval). The demo's
 * bots run on a local model, where only Full access answers the tool requests the engine leaves (auto-approve.ts): at
 * Auto every data load would wait on an approval card. So the demo's owner allows Full, as Settings → People → Clinic
 * rules does. Also at the start of a demo seeded before clinic rules existed, whose bots are already at Full.
 */
async function allowFullAccess() {
  if (!BOTS.some((bot) => bot.approvalMode === "full")) return;
  await api("/api/config", { method: "PUT", body: JSON.stringify({ clinic: { approvalCeiling: "full" } }) })
    .then(() => log("  clinic rules: bots may run at Full access (the demo's data bots load data without asking)"), (error) => log(`  clinic rules skipped (${(error as Error).message})`));
}

/** Every demo person has an account. The server made them from the sign-in list at its first start; one added to this
 * file since is made here, as Settings → People does (they sign in with an email code, so its temporary password is unused). */
async function syncPeople() {
  const { people } = await api<{ people: Array<{ email: string }> }>("/api/people");
  const have = new Set(people.map((person) => person.email));
  const wanted = [...PEOPLE.admins.map((email) => ({ email, role: "admin" })), ...PEOPLE.members.map((email) => ({ email, role: "staff" }))];
  for (const person of wanted.filter(({ email }) => !have.has(email))) {
    await api("/api/people", { method: "POST", body: JSON.stringify(person) })
      .then(() => log(`  account: ${person.email} (${person.role})`), (error) => log(`  account ${person.email} skipped (${(error as Error).message})`));
  }
  log(`  people: ${wanted.length} accounts, and the owner`);
}

/** Each department's people and heads as this file names them. A clinic server changes them one address at a time
 * (PATCH add and remove, routes/team-roles.ts), so only the difference from what it holds is sent. */
async function syncDepartments() {
  const { teams } = await api<TeamRolesListing>("/api/teams/people");
  for (const department of DEPARTMENTS) {
    const now = teams.find((team) => team.department === department.name) ?? { members: [], managers: [], access: undefined };
    const members = [...department.managers, ...department.members];
    const missing = (wanted: readonly string[], held: readonly string[]) => wanted.filter((email) => !held.includes(email));
    const add = { members: missing(members, now.members), managers: missing(department.managers, now.managers) };
    const remove = { members: missing(now.members, members), managers: missing(now.managers, department.managers) };
    const change: TeamPeopleChange = { add, remove };
    const path = `/api/teams/${encodeURIComponent(department.name)}/people`;
    try {
      if ([add.members, add.managers, remove.members, remove.managers].some((list) => list.length > 0)) await api(path, { method: "PATCH", body: JSON.stringify(change) });
      if (now.access !== department.access) await api(path, { method: "PUT", body: JSON.stringify({ access: department.access }) });
      log(`  department: ${department.name}, headed by ${department.managers.join(", ")}`);
    } catch (error) {
      log(`  department ${department.name} people skipped (${(error as Error).message})`);
    }
  }
}

type Connector = { id: string; slug: string; database: string; hasCredential: boolean; disabled: boolean; maxRows: number; timeoutMs: number };
type MappingSet = { id: string; connectorId: string; name: string; status: string; definition: SqlMappingDefinition };
type PlatformBot = { state: string | null; published: { version: number; configHash: string } | null };
const MIGRATED_FILE = join(DATA_DIR, `${SQLSERVER_CONNECTIONS_FILE}${SQLSERVER_MIGRATED_SUFFIX}`);

/**
 * Grants every data bot the SQL connection the way an admin does in Settings → Bot Builder (devops/docs/agent-app/sqlserver.md,
 * "Grant it to a bot"): one approved mapping set over the demo's views on the connection, then each bot's published
 * configuration with Live SQL queries on its own views, for everyone on the demo. Without it, main's agent-platform/sql-snapshot-gate.ts
 * refuses `data_load sqlserver://allure`. Safe to run again: the schema is read only when the mapping set is missing or short of a
 * view, and a bot is published again only when what is published differs from this file. The server's own API is used, never
 * agent-platform.db directly, so the audit trail and version history are the ones the Bot Builder shows.
 */
async function grantSql(bots: BotSummary[]) {
  const { connectors } = await api<{ connectors: Connector[] }>("/api/agent-platform/sql/connectors");
  const connector = connectors.find((candidate) => candidate.slug === SQL_CONNECTION);
  if (!connector) { log(`  SQL grants skipped: no connection named ${SQL_CONNECTION} yet. Stop the demo, run pnpm demo connect-sql, then pnpm demo start.`); return; }
  if (connector.disabled) { log(`  SQL grants skipped: the connection ${SQL_CONNECTION} is turned off (Settings → Databases).`); return; }
  if (!connector.hasCredential) { log(`  SQL grants skipped: the connection ${SQL_CONNECTION} has no stored password. Stop the demo and run pnpm demo connect-sql again.`); return; }

  // The schema is read live (one metadata query, never rows) only when the approved mapping set does not cover the views.
  let live = false;
  const { mappingSets } = await api<{ mappingSets: MappingSet[] }>("/api/agent-platform/sql/mapping-sets");
  let mapping = mappingSets.find((set) => set.connectorId === connector.id && set.name === MAPPING_SET_NAME);
  if (!mapping || mapping.status !== "approved" || !coversViews(mapping.definition, SQL_VIEWS)) {
    const { objects } = await api<{ objects: DiscoveredObject[] }>(`/api/agent-platform/sql/connectors/${connector.id}/discover`, { method: "POST", body: "{}" });
    live = true;
    const { definition, missing } = demoMappingDefinition(objects, SQL_VIEWS);
    if (missing.length) log(`  SQL views not in ${connector.database}, so not approved: ${missing.join(", ")}`);
    if (!definition.objects.length) { log(`  SQL grants skipped: none of the demo's views is in ${connector.database}.`); return; }
    const body = JSON.stringify({ connectorId: connector.id, name: MAPPING_SET_NAME, definition, audience: EVERYONE });
    mapping = mapping
      ? await api<MappingSet>(`/api/agent-platform/sql/mapping-sets/${mapping.id}`, { method: "PUT", body })
      : await api<MappingSet>("/api/agent-platform/sql/mapping-sets", { method: "POST", body });
    mapping = await api<MappingSet>(`/api/agent-platform/sql/mapping-sets/${mapping.id}/approve`, { method: "POST", body: JSON.stringify({ note: "Demo: operational views only, no patient identities or clinical notes." }) });
    log(`  SQL mapping set: ${MAPPING_SET_NAME}, ${definition.objects.length} views approved on sqlserver://${SQL_CONNECTION}`);
  }
  const approvedViews = new Set(mapping.definition.objects.map(({ name }) => name.toLowerCase()));

  for (const bot of BOTS) {
    if (!("views" in bot)) continue;
    const id = bots.find((candidate) => candidate.name === bot.name)?.id;
    if (!id) continue;
    const views = bot.views.filter((view) => approvedViews.has(`dbo.${view}`.toLowerCase()));
    if (!views.length) { log(`  SQL: ${bot.name} skipped, none of its views is approved`); continue; }
    const desired = demoBotSqlConfig({ connector, mappingSetId: mapping.id, views });
    const current = await api<PlatformBot>(`/api/agent-platform/bots/${id}`);
    if (current.state === "active" && current.published?.configHash === configHash(desired)) { log(`  SQL: ${bot.name} granted ${views.length} views (published v${current.published.version})`); continue; }
    const baseVersion = current.published?.version ?? null;
    await api(`/api/agent-platform/bots/${id}/draft`, { method: "PUT", body: JSON.stringify({ config: desired, note: `Demo: Live SQL queries on sqlserver://${SQL_CONNECTION}`, baseVersion }) });
    const published = await api<PlatformBot>(`/api/agent-platform/bots/${id}/publish`, { method: "POST", body: JSON.stringify({ baseVersion }) });
    log(`  SQL: ${bot.name} granted ${views.length} views (published v${published.published?.version ?? "?"})`);
  }

  // The server moved the pre-Vault connections file aside at start and renamed it .migrated; it still holds the password in
  // plain text. Once the connection works from the Vault (the schema was just read, or a test passes now), the demo removes it.
  if (existsSync(MIGRATED_FILE)) {
    if (!live) await api(`/api/agent-platform/sql/connectors/${connector.id}/test`, { method: "POST", body: "{}" });
    rmSync(MIGRATED_FILE);
    log(`  removed ${basename(MIGRATED_FILE)}: the connection works from the Vault, and that file held the old password in plain text`);
  }
}

/** The Knowledge Base holds exactly devops/demo/knowledge: missing files added, others removed. */
async function syncKnowledge(botId: string) {
  const dir = join(ROOT, "devops/demo/knowledge");
  const wanted = readdirSync(dir).filter((file) => /\.(md|txt|csv)$/.test(file));
  const view = await api<{ documents?: Array<{ id: string; name: string }> }>(`/api/bots/${botId}/knowledge`).catch(() => ({ documents: [] }));
  for (const document of view.documents ?? []) {
    if (!wanted.includes(document.name)) await api(`/api/bots/${botId}/knowledge/${document.id}`, { method: "DELETE" }).catch(() => {});
  }
  const have = new Set((view.documents ?? []).map((document) => document.name));
  for (const file of wanted) {
    if (have.has(file)) continue;
    await api(`/api/bots/${botId}/knowledge`, { method: "POST", body: JSON.stringify({ name: basename(file), text: readFileSync(join(dir, file), "utf8") }) })
      .then(() => log(`  knowledge: ${file}`), (error) => log(`  knowledge: ${file} skipped (${(error as Error).message})`));
  }
}

async function seed() {
  if (existsSync(SEEDED_FILE)) return false;
  await reconcile();
  writeFileSync(SEEDED_FILE, `${JSON.stringify({ at: new Date().toISOString() })}\n`);
  return true;
}

/** Re-applies this file's demo (people, bots, Chief, departments, documents) to a running demo. */
async function sync() {
  await api("/api/bots").catch(() => fail(`the demo is not running on ${API}; start it with: pnpm demo start`));
  await reconcile();
  await signOut();
  const password = ownerPassword();
  if (password) writeFileSync(ACCOUNTS_FILE, accountsText(password), { mode: 0o600 });
  log("Demo synced.");
}

type Instance = { instanceId?: string; id?: string; driverKind?: string; snapshot?: { state?: string }; models?: { default?: string } };
/** Puts the Chief on Claude (when chosen and signed in) or back on the local model; specialists stay local. */
async function applyChiefEngine(chiefId: string) {
  const want = options().chiefEngine ?? "local";
  const config = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as { defaultModelSelection: { instanceId: string; model: string } };
  let selection = config.defaultModelSelection;
  if (want === "claude") {
    const listed = await api<Instance[] | { instances: Instance[] }>("/api/instances").catch(() => []);
    const instances = Array.isArray(listed) ? listed : listed.instances;
    const claude = instances.find((instance) => /claude/i.test(instance.driverKind ?? "") && instance.snapshot?.state === "available");
    if (!claude) {
      log("  Chief engine: Claude is not available to the demo yet (signed out, at its usage limit, or the demo was started with its own home folder). Restart with pnpm demo start, then run pnpm demo sync.");
      return;
    }
    selection = { instanceId: claude.instanceId ?? claude.id!, model: claude.models?.default ?? "default" };
  }
  await api(`/api/bots/${chiefId}`, { method: "PATCH", body: JSON.stringify({ modelSelection: selection }) })
    .then(() => log(`  Chief engine: ${want === "claude" ? `Claude (${selection.model})` : `local (${selection.model})`}`), (error) => log(`  Chief engine skipped (${(error as Error).message})`));
}

async function chiefCommand() {
  const choice = process.argv[3];
  if (choice !== "claude" && choice !== "local") fail("usage: pnpm demo chief claude | local");
  writeFileSync(OPTIONS_FILE, `${JSON.stringify({ ...options(), chiefEngine: choice })}\n`, { mode: 0o600 });
  log(choice === "claude"
    ? "The Chief of Staff will run on Claude; the specialists stay on the local model. Claude needs your own sign-in, so the demo now starts with your home folder: restart it (Ctrl-C, then pnpm demo start). Conversations with the Chief, and specialists' answers it combines, then go to Anthropic: use synthetic data only."
    : "The Chief of Staff will run on the local model again; restart the demo or run pnpm demo sync.");
  const running = await fetch(`${API}/api/health`).then((r) => r.ok).catch(() => false);
  if (running) {
    const listed = await api<BotSummary[] | { bots: BotSummary[] }>("/api/bots");
    const chief = (Array.isArray(listed) ? listed : listed.bots).find((bot) => bot.chiefOfStaff);
    if (chief) await applyChiefEngine(chief.id);
    await signOut();
  }
}

/** The Knowledge Base's vector database. Nothing to set up: it is started here the first time (a Docker container with its
 * own storage volume) and the server creates its collections itself. */
const MILVUS_URL = process.env.DEMO_MILVUS_URL ?? "http://127.0.0.1:19530";
async function ensureMilvus(): Promise<void> {
  const answers = () => fetch(new URL("/v2/vectordb/collections/list", MILVUS_URL), { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) })
    .then((response) => response.ok).catch(() => false);
  if (await answers()) return log(`  vector database: Milvus at ${MILVUS_URL}`);
  const docker = (args: string[]) => { try { return execFileSync("docker", args, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim(); } catch { return null; } };
  const name = "clinicle-milvus";
  if (docker(["version", "--format", "{{.Server.Version}}"]) === null) return log(`  vector database: Milvus is not reachable at ${MILVUS_URL} and Docker is not running, so the Knowledge Base ranks by words only. Start Docker and run pnpm demo start again.`);
  const config = join(ROOT, "devops/deploy/milvus");
  if (docker(["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"]) === name) docker(["start", name]);
  else if (docker(["run", "-d", "--name", name, "--restart", "unless-stopped", "-p", "127.0.0.1:19530:19530", "--security-opt", "seccomp=unconfined",
    "-e", "ETCD_USE_EMBED=true", "-e", "ETCD_DATA_DIR=/var/lib/milvus/etcd", "-e", "ETCD_CONFIG_PATH=/milvus/configs/embedEtcd.yaml", "-e", "COMMON_STORAGETYPE=local",
    "-v", "clinicle-milvus-data:/var/lib/milvus", "-v", `${join(config, "embedEtcd.yaml")}:/milvus/configs/embedEtcd.yaml:ro`, "-v", `${join(config, "user.yaml")}:/milvus/configs/user.yaml:ro`,
    "milvusdb/milvus:v2.5.4", "milvus", "run", "standalone"]) === null) return log("  vector database: could not start Milvus (docker run failed); the Knowledge Base ranks by words only.");
  log("  vector database: starting Milvus (the first time pulls its image)…");
  for (let i = 0; i < 90; i++) {
    if (await answers()) return log(`  vector database: Milvus at ${MILVUS_URL}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  log("  vector database: Milvus did not answer in time; the Knowledge Base ranks by words only until it does.");
}

async function start() {
  if (!existsSync(join(DATA_DIR, "config.json"))) fail("run pnpm demo setup first.");
  if (await listening(PORT) || await listening(UI_PORT)) {
    log(`The demo is already running: http://127.0.0.1:${UI_PORT}`);
    log(`Accounts: ${ACCOUNTS_FILE}   Sign-in codes: ${CODES_FILE}`);
    log("To restart it, press Ctrl-C in the terminal where it runs, then pnpm demo start again.");
    return;
  }
  const children: ChildProcess[] = [];
  let stopMail: () => void = () => {};
  const stop = () => { for (const child of children) child.kill("SIGTERM"); stopMail(); };
  process.on("SIGINT", () => { log("\nStopping the demo…"); stop(); setTimeout(() => process.exit(0), 1500); });
  process.on("SIGTERM", () => { stop(); process.exit(0); });

  // Before the server opens people.db: a demo folder made before accounts were people gets its owner here.
  ensureOwner();
  const password = ownerPassword();
  if (password) writeFileSync(ACCOUNTS_FILE, accountsText(password), { mode: 0o600 });
  await ensureMilvus();
  stopMail = await startMailSink().catch(() => fail(`port ${SMTP_PORT} is busy (set DEMO_SMTP_PORT).`));
  const env = {
    ...process.env,
    // The demo's own home: no personal sign-ins (CLI accounts, keychains) appear on screen during a demo.
    HOME: process.env.DEMO_KEEP_HOME || options().chiefEngine === "claude" ? process.env.HOME : join(DATA_DIR, "home"),
    OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(WEBHOOK_PORT), OMB_UI_PORT: String(UI_PORT),
    OMB_DEV_TRUST_LOCAL_BROWSER: "0", OMB_MILVUS_URL: MILVUS_URL,
    OMB_SIGNIN_SMTP_URL: `smtp://localhost:${SMTP_PORT}`, OMB_SIGNIN_SMTP_FROM: "signin@example.test",
  };
  const server = spawn(node24(), ["--experimental-strip-types", join(ROOT, "be/ai/server/dev-server.ts")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const web = spawn(join(ROOT, "node_modules/.bin/vite"), ["fe/desktop"], { cwd: ROOT, env: { ...env, HOME: process.env.HOME }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(server, web);
  const serverLog = join(DATA_DIR, "demo-server.log");
  for (const [name, child] of [["server", server], ["web", web]] as const) {
    child.stdout!.on("data", (chunk) => appendFileSync(serverLog, chunk));
    child.stderr!.on("data", (chunk) => appendFileSync(serverLog, chunk));
    child.on("exit", (code) => { if (code && code !== 143) { log(`demo ${name} stopped (exit ${code}); see ${serverLog}`); stop(); process.exit(1); } });
  }
  log("Starting the demo server…");
  await waitFor(`${API}/api/health`, 240);
  await waitFor(`http://127.0.0.1:${UI_PORT}/`, 60);
  if (await seed()) log("Seeded the demo team.");
  else {
    await allowFullAccess();
    // A connection saved after the first start (connect-sql needs the demo stopped) is granted at the next start.
    await grantSql(await listBots()).catch((error) => log(`  SQL grants skipped (${(error as Error).message})`));
  }
  await signOut();
  log("");
  log(`Demo ready: http://127.0.0.1:${UI_PORT}`);
  log(`Accounts:   ${ACCOUNTS_FILE}`);
  log(`Sign-in codes for the demo people appear here and in ${CODES_FILE}. Press Ctrl-C to stop.`);
  await new Promise(() => {});
}

async function reset() {
  if (!existsSync(DATA_DIR)) { log(`nothing to remove at ${DATA_DIR}`); return; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Delete the demo data folder ${DATA_DIR}, with its accounts and saved SQL connection? Type yes: `)).trim();
  rl.close();
  if (answer !== "yes") { log("kept"); return; }
  rmSync(DATA_DIR, { recursive: true, force: true });
  log(`removed ${DATA_DIR}`);
}

const command = process.argv[2];
const commands: Record<string, () => Promise<unknown>> = { setup, start, sync, chief: chiefCommand, "connect-sql": connectSql, reset };
if (!command || !commands[command]) {
  log("usage: pnpm demo setup | connect-sql | start | sync | chief claude|local | reset   (data folder: DEMO_DATA_DIR, default ~/.clinicle-demo)");
  process.exit(command ? 2 : 0);
}
await commands[command]!();
