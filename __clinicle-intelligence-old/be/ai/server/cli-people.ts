// `openmausbot people …`, `openmausbot platform …` and `openmausbot demo seed`: a clinic's accounts from the server's own
// shell. They open <data dir>/people.db directly, with the server running or not (SQLite; a running server notices within
// two seconds), except `people add --department` and `people claim-conversations`, which change what a running server holds
// in memory (departments; who sees which conversation): they exit 2 when a server answers for this data folder (probed on
// --port, else the port saved in config.json and OMB_PORT/8799) and need the server stopped, and every change leaves a row in Settings → Activity with the actor "Command line". Temporary passwords
// are printed here once and never written anywhere in clear.
//
//   openmausbot people list
//   openmausbot people add EMAIL [--name NAME] [--admin] [--department NAME]… [--port N]
//   openmausbot people owner EMAIL [--name NAME]
//   openmausbot people reset-password EMAIL
//   openmausbot people disable EMAIL | enable EMAIL
//   openmausbot people claim-conversations EMAIL [--port N]
//   openmausbot people import FILE --dry-run …   (people-import/cli.ts: checks a staff list, read-only, prints no names)
//   openmausbot platform add EMAIL --name NAME | list | remove EMAIL | reset-password EMAIL
//     (one named account per Clinicle person; each add, remove and reset-password is written to the owner's support log)
//   openmausbot demo seed --data-dir DIR
// Each takes --data-dir DIR (else $OMB_DATA_DIR, else ~/.openmausbot).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { appendAdminAction, flushAdminActivity, type AdminActionRow } from "./admin-activity.ts";
import { writeFileAtomic } from "./atomic.ts";
import { defaultPasswordIo, type PasswordIo } from "./cli-password.ts";
import { CONVERSATION_PEOPLE_TABLES, createConversationPeople } from "./conversation-people.ts";
import { dataHome } from "./data-dir.ts";
import { passwordProblem } from "./password-accounts.ts";
import { hashPassword } from "./password-hash.ts";
import { personKey } from "./person-key.ts";
import {
  createPeopleStore, generateTemporaryPassword, PEOPLE_FILE, PeopleError, TEMP_PASSWORD_TTL_MS, type PeopleStore, type Person,
} from "./people-store.ts";
import { sectionsFileFor } from "./section-context.ts";
import { createTeamRoles } from "./team-roles.ts";

function withPeople(dataDir: string, read: (people: PeopleStore) => boolean): boolean {
  const file = join(dataDir, PEOPLE_FILE);
  if (!existsSync(file)) return false;
  const people = createPeopleStore(file);
  try { return read(people); } finally { people.close(); }
}
export const peopleMigrated = (dataDir: string) => withPeople(dataDir, (people) => people.meta("migrated_at") !== null);
export const peopleShared = (dataDir: string) => withPeople(dataDir, (people) => people.shared() || people.meta("shared_since") !== null);

/** The demo accounts README.md publishes (between its demo-accounts markers): demo data folders only. */
export const DEMO_DEPARTMENT = "Nursing";
export const DEMO_ACCOUNTS = [
  { role: "platform", label: "Platform admin", name: "Sara Support (demo)", email: "sara@clinicle.example", password: "Demo-Support-2026!" },
  { role: "owner", label: "Owner", name: "Olivia Owner (demo)", email: "owner@allure-clinics.example", password: "Demo-Owner-2026!" },
  { role: "admin", label: "Admin", name: "Adam Admin (demo)", email: "admin@allure-clinics.example", password: "Demo-Admin-2026!" },
  { role: "head", label: `Head of department (${DEMO_DEPARTMENT})`, name: "Hana Head (demo)", email: "head@allure-clinics.example", password: "Demo-Head-2026!" },
  { role: "staff", label: `Staff (${DEMO_DEPARTMENT})`, name: "Sam Staff (demo)", email: "staff@allure-clinics.example", password: "Demo-Staff-2026!" },
] as const;

const USAGE = "openmausbot people list | add EMAIL [--name NAME] [--admin] [--department NAME] [--port N] | owner EMAIL [--name NAME] | reset-password EMAIL | disable EMAIL | enable EMAIL | claim-conversations EMAIL [--port N]\n" +
  "openmausbot people import FILE --dry-run [--pilot DEPARTMENT]… [--admin-role ROLE]… [--owner-row N] [--json]\n" +
  "openmausbot platform add EMAIL --name NAME | list | remove EMAIL | reset-password EMAIL\n" +
  "openmausbot demo seed --data-dir DIR   (each takes --data-dir DIR; --port N names the server's port for the two commands that need it stopped)";

interface Command {
  group: "people" | "platform" | "demo";
  action: string;
  email?: string;
  name?: string;
  admin: boolean;
  departments: string[];
  dataDir?: string;
  port?: number;
}

function parse(argv: string[]): Command | { error: string } {
  const [group, action, ...rest] = argv;
  if (group !== "people" && group !== "platform" && group !== "demo") return { error: USAGE };
  const command: Command = { group, action: action ?? "", admin: false, departments: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const value = () => {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    try {
      if (arg === "--data-dir") command.dataDir = resolve(value());
      else if (arg === "--port") {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 1 || port > 65_535) return { error: `--port needs a port number from 1 to 65535\n${USAGE}` };
        command.port = port;
      }
      else if (arg === "--name") command.name = value();
      else if (arg === "--admin" && group === "people" && action === "add") command.admin = true;
      else if (arg === "--department" && group === "people" && action === "add") command.departments.push(value());
      else if (!arg.startsWith("--") && command.email === undefined) command.email = arg;
      else return { error: `unknown argument "${arg}"\n${USAGE}` };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const needsEmail = !(action === "list" || (group === "demo" && action === "seed"));
  const known = group === "people" ? ["list", "add", "owner", "reset-password", "disable", "enable", "claim-conversations"]
    : group === "platform" ? ["add", "list", "remove", "reset-password"] : ["seed"];
  if (!known.includes(command.action) || needsEmail !== (command.email !== undefined)) return { error: USAGE };
  return command;
}

export async function runPeopleCommand(argv: string[], io: PasswordIo = defaultPasswordIo(), options: { hash?: (password: string) => Promise<string>; running?: (dataDir: string, port: number) => Promise<boolean> } = {}): Promise<number> {
  if (argv[0] === "people" && argv[1] === "import") return (await import("./people-import/cli.ts")).runPeopleImport(argv.slice(2), io);
  const command = parse(argv);
  if ("error" in command) {
    io.error(command.error);
    return 2;
  }
  const hash = options.hash ?? ((password: string) => hashPassword(password));
  if (command.group === "demo") return runDemoSeed(command.dataDir, io, hash);
  const dataDir = command.dataDir ?? (process.env.OMB_DATA_DIR || join(dataHome(), ".openmausbot"));
  if (!existsSync(dataDir)) {
    io.error(`there is no data folder at ${dataDir}: start the server once, or name the folder with --data-dir`);
    return 1;
  }
  // A running server holds team-roles.json in memory and would overwrite it, and works out once who sees which conversation.
  if (command.group === "people" && (command.departments.length > 0 || command.action === "claim-conversations")) {
    const detect = options.running ?? (async (dir: string, number: number) => (await import("./cli.ts")).isWorkspaceRunning({ dataDir: dir, port: number } as never));
    const ports = command.port !== undefined ? [command.port] : [...new Set([savedPort(dataDir) ?? 0, Number(process.env.OMB_PORT || 8799)].filter((port) => Number.isInteger(port) && port >= 1 && port <= 65_535))];
    let running = false;
    for (const port of ports) running = running || (await detect(dataDir, port));
    if (running) {
      io.error(`a server is running on ${dataDir} and keeps departments and conversation starters in memory, so this would be lost or overwritten: stop the server first, or use Settings → People in the app${command.action === "claim-conversations" ? "" : " (add the person without --department, then give them a department there)"}`);
      return 2;
    }
  }
  const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
  const record = (row: Omit<AdminActionRow, "at" | "actor">) => appendAdminAction(dataDir, { ...row, actor: { kind: "cli" } });
  try {
    return command.group === "people"
      ? await runPeople(command, { dataDir, people, io, hash, record })
      : await runPlatform(command, { dataDir, people, io, hash, record });
  } catch (error) {
    if (!(error instanceof PeopleError)) throw error;
    io.error(error.message);
    return error.code === "invalid_email" || error.code === "invalid_name" ? 2 : 1;
  } finally {
    people.close();
    await flushAdminActivity(dataDir);
  }
}

interface Context {
  dataDir: string;
  people: PeopleStore;
  io: PasswordIo;
  hash(password: string): Promise<string>;
  record(row: Omit<AdminActionRow, "at" | "actor">): void;
}

const target = (person: Person) => ({ kind: "person", id: person.id, name: person.email });

async function temporaryPassword(context: Context) {
  const password = generateTemporaryPassword();
  return { password, hash: await context.hash(password), expiresAt: Date.now() + TEMP_PASSWORD_TTL_MS };
}

function printTemporary(io: PasswordIo, email: string, password: string): void {
  io.log(`${email} signs in at /pair with this temporary password and must choose a new one at first sign-in (it expires in 7 days): ${password}`);
}

/** The port config.json saved for the server, if any. */
function savedPort(dataDir: string): number | undefined {
  try {
    const port: unknown = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")).port;
    return typeof port === "number" ? port : undefined;
  } catch {
    return undefined;
  }
}

/** Named departments, as <data dir>/section-contexts.json keeps them. */
export function departmentsIn(dataDir: string): string[] {
  try {
    const sections: unknown = JSON.parse(readFileSync(join(dataDir, "section-contexts.json"), "utf8")).sections;
    return Array.isArray(sections) ? sections.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

async function runPeople(command: Command, context: Context): Promise<number> {
  const { people, io, record } = context;
  if (command.action === "list") {
    const clinic = people.list().filter((person) => person.role !== "platform");
    if (!clinic.length) io.log("nobody has an account yet; make the owner with: openmausbot people owner EMAIL");
    for (const person of clinic) {
      const last = person.lastSignInAt ? new Date(person.lastSignInAt).toISOString().slice(0, 16).replace("T", " ") : "never signed in";
      io.log(`${person.email.padEnd(40)} ${(person.name || "-").padEnd(24)} ${person.role.padEnd(6)} ${person.status.padEnd(9)} ${last}`);
    }
    return 0;
  }
  const email = command.email!;

  if (command.action === "add") {
    const known = departmentsIn(context.dataDir);
    const missing = command.departments.find((department) => !known.includes(department));
    if (missing !== undefined) {
      io.error(`there is no department called ${missing}; add it on the Team map first`);
      return 1;
    }
    const made = await temporaryPassword(context);
    const roles = command.departments.length ? createTeamRoles(context.dataDir) : null;
    const person = people.transaction(() => {
      const created = people.create({
        email, ...(command.name !== undefined ? { name: command.name } : {}), role: command.admin ? "admin" : "staff",
        passwordHash: made.hash, mustChange: true, tempExpiresAt: made.expiresAt, createdBy: "cli",
      });
      for (const department of command.departments) {
        const entry = roles!.get(department);
        roles!.set(department, { ...entry, members: [...entry.members, created.email] });
      }
      return created;
    });
    record({ category: "people", action: "account.create", target: target(person), after: { email: person.email, role: person.role, departments: command.departments } });
    printTemporary(io, person.email, made.password);
    return 0;
  }

  if (command.action === "owner") {
    const previous = people.owner();
    let person = people.byEmail(email);
    if (person?.role === "platform") {
      io.error(`${person.email} is a platform admin, not one of the clinic's people`);
      return 1;
    }
    if (person?.status === "disabled") {
      io.error(`${person.email} is disabled: enable them first with openmausbot people enable ${person.email}`);
      return 1;
    }
    if (person?.role === "owner") {
      io.log(`${person.email} is already the owner`);
      return 0;
    }
    let made: Awaited<ReturnType<typeof temporaryPassword>> | null = null;
    if (!person) {
      made = await temporaryPassword(context);
      const fields = { email, ...(command.name !== undefined ? { name: command.name } : {}), passwordHash: made.hash, mustChange: true, tempExpiresAt: made.expiresAt, createdBy: "cli" };
      // With an owner already set, the new person is made an admin and handed the ownership in the same transaction.
      person = people.transaction(() => {
        const created = people.create({ ...fields, role: previous ? "admin" : "owner" });
        if (previous) people.assignOwner(created.id);
        return created;
      });
      record({ category: "people", action: "account.create", target: target(person), after: { email: person.email, role: "owner", departments: [] } });
    } else {
      people.assignOwner(person.id);
    }
    record({ category: "people", action: "clinic-owner.assign", target: target(person), before: { owner: previous?.email ?? null }, after: { owner: person.email } });
    io.log(`${person.email} is the owner${previous ? `; ${previous.email} is an admin now` : ""}`);
    if (made) printTemporary(io, person.email, made.password);
    return 0;
  }

  const person = people.byEmail(email);
  if (!person || person.role === "platform") {
    io.error(person ? `${person.email} is a platform admin: use openmausbot platform` : `${email} has no account here`);
    return 1;
  }

  if (command.action === "reset-password") {
    const made = await temporaryPassword(context);
    people.setPassword(person.id, made.hash, { mustChange: true, tempExpiresAt: made.expiresAt });
    record({ category: "people", action: "account.password-reset", target: target(person) });
    printTemporary(io, person.email, made.password);
    io.log("their sessions end within a few seconds");
    return 0;
  }

  if (command.action === "disable" || command.action === "enable") {
    if (person.role === "owner") {
      io.error("the owner cannot be disabled: transfer ownership first (openmausbot people owner EMAIL)");
      return 1;
    }
    const status = command.action === "disable" ? "disabled" : "active";
    if (person.status !== status) {
      people.update(person.id, { status });
      record({ category: "people", action: "account.update", target: target(person), changed: ["status"], before: { status: person.status }, after: { status } });
    }
    io.log(status === "disabled" ? `${person.email} can no longer sign in; their sessions end within a few seconds` : `${person.email} can sign in again`);
    return 0;
  }

  // claim-conversations
  if (person.status !== "active") {
    io.error(`${person.email} is disabled: enable them first`);
    return 1;
  }
  return claimConversations(context, person);
}

/** K18: makes `person` the starter of every bot conversation (main chats included) that has none and was made before the
 * server became shared (or before now, while it is not). Never automatic, never over HTTP; a second run claims nothing.
 * The starters go into messages.db's conversation_people, after thread-starters.json's own (imported once, as the server
 * does at start), so a conversation someone else started stays theirs. */
function claimConversations(context: Context, person: Person): number {
  const { dataDir, people, io, record } = context;
  let bots: unknown;
  try {
    bots = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      io.error(`${join(dataDir, "bots.json")} could not be read; nothing was claimed`);
      return 1;
    }
    bots = [];
  }
  const since = Number(people.meta("shared_since") ?? Date.now());
  const key = personKey({ id: "", email: person.email });
  // Transcripts are private: owner-only, as message-db.ts makes the file.
  const file = join(dataDir, "messages.db");
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  const database = new DatabaseSync(file);
  let claimed = 0;
  try {
    database.exec(CONVERSATION_PEOPLE_TABLES);
    const starters = createConversationPeople({ sql: (text) => database.prepare(text) });
    const legacy = join(dataDir, "thread-starters.json");
    starters.importLegacy(legacy);
    if (!starters.imported() && existsSync(legacy)) {
      io.error(`${legacy} could not be imported, so its conversations could be claimed by mistake; nothing was claimed`);
      return 1;
    }
    for (const bot of Array.isArray(bots) ? bots : []) {
      const { id, name, threadId, createdAt, tasks } = Object(bot) as { id?: unknown; name?: unknown; threadId?: unknown; createdAt?: unknown; tasks?: unknown };
      if (typeof id !== "string") continue;
      const conversations = [{ threadId, createdAt }, ...(Array.isArray(tasks) ? tasks.map((task) => Object(task) as { threadId?: unknown; createdAt?: unknown }) : [])];
      for (const conversation of conversations) {
        if (typeof conversation.threadId !== "string" || typeof conversation.createdAt !== "number" || conversation.createdAt >= since) continue;
        if (starters.get(conversation.threadId) !== undefined) continue;
        starters.set(conversation.threadId, key);
        if (starters.get(conversation.threadId) !== key) continue;
        claimed += 1;
        record({ category: "conversation", action: "conversation.claim", target: { kind: "conversation", id: conversation.threadId, name: typeof name === "string" ? name : id } });
      }
    }
  } finally {
    database.close();
  }
  io.log(`${claimed} ${claimed === 1 ? "conversation" : "conversations"} from before accounts now belong to ${person.email}`);
  return 0;
}

async function runPlatform(command: Command, context: Context): Promise<number> {
  const { people, io, record } = context;
  if (command.action === "list") {
    const platform = people.list().filter((person) => person.role === "platform");
    if (!platform.length) io.log("no platform admin; add one with: openmausbot platform add EMAIL");
    for (const person of platform) io.log(`${person.email.padEnd(40)} ${person.name || "-"}`);
    return 0;
  }
  const email = command.email!;
  if (command.action === "add") {
    const existing = people.byEmail(email);
    if (existing) {
      io.error(`${existing.email} already has an account here; a platform admin uses an address of its own`);
      return 1;
    }
    const name = command.name?.trim() ?? "";
    if (name.length < 2 || name.length > 120 || /\p{Cc}/u.test(name)) {
      io.error("platform admin not added: give the person's name with --name (one account per Clinicle person)");
      return 2;
    }
    const password = io.interactive ? await io.secret(`Password for ${email}: `) : await io.piped();
    const problem = passwordProblem(password);
    if (problem) {
      io.error(`platform admin not added: ${problem}`);
      return 2;
    }
    if (io.interactive && (await io.secret("The same password again: ")) !== password) {
      io.error("platform admin not added: the two passwords differ");
      return 2;
    }
    const person = people.create({ email, name, role: "platform", passwordHash: await context.hash(password), createdBy: "cli" });
    record({ category: "people", action: "platform.add", target: target(person), after: { email: person.email } });
    people.supportLog.account(person, "platform.add");
    io.log(`${person.email} signs in at /pair as Clinicle support: health, counts and the activity log, never conversations, files or Knowledge Bases`);
    return 0;
  }
  const person = people.byEmail(email);
  if (person?.role !== "platform") {
    io.error(`${email} is not a platform admin here`);
    return 1;
  }
  if (command.action === "remove") {
    people.removePlatform(person.id);
    record({ category: "people", action: "platform.remove", target: target(person), before: { email: person.email } });
    people.supportLog.account(person, "platform.remove");
    io.log(`${person.email} can no longer sign in; their sessions end within a few seconds`);
    return 0;
  }
  const made = await temporaryPassword(context);
  people.setPassword(person.id, made.hash, { mustChange: true, tempExpiresAt: made.expiresAt });
  record({ category: "people", action: "account.password-reset", target: target(person) });
  people.supportLog.account(person, "platform.reset-password");
  printTemporary(io, person.email, made.password);
  return 0;
}

const REAL_FOLDER = "is a real data folder. Demo accounts go only into a new, empty folder.";

/** Never run by the server, `setup`, `serve` or any script: only into a new, empty folder named on purpose. */
async function runDemoSeed(dataDir: string | undefined, io: PasswordIo, hash: (password: string) => Promise<string>): Promise<number> {
  if (!dataDir) {
    io.error("demo seed needs --data-dir naming a new, empty folder");
    return 1;
  }
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const folder = real(dataDir);
  const realFolders = [join(dataHome(), ".openmausbot"), process.env.OMB_DATA_DIR].filter((path): path is string => Boolean(path)).map(real);
  if (realFolders.includes(folder)) {
    io.error(`refusing: ${dataDir} ${REAL_FOLDER}`);
    return 1;
  }
  if (existsSync(folder) && (!statSync(folder).isDirectory() || readdirSync(folder).length > 0)) {
    io.error(`refusing: ${dataDir} is not empty. Demo accounts go only into a new, empty folder.`);
    return 1;
  }
  const hashes = await Promise.all(DEMO_ACCOUNTS.map((account) => hash(account.password)));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  writeFileAtomic(join(folder, "section-contexts.json"), JSON.stringify(sectionsFileFor([DEMO_DEPARTMENT]), null, 2), { mode: 0o600 });
  const email = (role: string) => DEMO_ACCOUNTS.find((account) => account.role === role)!.email;
  createTeamRoles(folder).set(DEMO_DEPARTMENT, { members: [email("head"), email("staff")], managers: [email("head")], access: "chat" });
  const people = createPeopleStore(join(folder, PEOPLE_FILE));
  try {
    people.transaction(() => {
      DEMO_ACCOUNTS.forEach((account, index) => {
        people.create({ email: account.email, name: account.name, role: account.role === "head" ? "staff" : account.role, passwordHash: hashes[index]!, createdBy: "demo-seed", demo: true });
      });
      // Nothing to move in: the server's first start must not look for sign-in lists here.
      people.setMeta("migrated_at", new Date().toISOString());
    });
  } finally {
    people.close();
  }
  for (const account of DEMO_ACCOUNTS) io.log(`${account.label.padEnd(32)} ${account.email.padEnd(32)} ${account.password}`);
  io.log("DEMO ONLY: these passwords are published in README.md. Never use this folder for real staff or patients.");
  return 0;
}
