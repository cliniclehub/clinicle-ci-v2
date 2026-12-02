// A24, A25, X9, X15: `openmausbot people`, `platform`, `demo seed` and `people claim-conversations`, run on a data folder
// directly, as on the server's own shell. Every write leaves a `cli` row in the activity log; the seed writes only into a
// new, empty folder; the README's demo table is the seed's.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushAdminActivity, readAdminActivityRange } from "./admin-activity.ts";
import { DEMO_ACCOUNTS, DEMO_DEPARTMENT, runPeopleCommand } from "./cli-people.ts";
import type { PasswordIo } from "./cli-password.ts";
import { main } from "./cli.ts";
import { createConversationPeople } from "./conversation-people.ts";
import { dataHome } from "./data-dir.ts";
import { passwordProblem } from "./password-accounts.ts";
import { hashPassword } from "./password-hash.ts";
import { createPasswordSignIn } from "./password-signin.ts";
import { personKey } from "./person-key.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { createTeamRoles } from "./team-roles.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { ThreadStarters } from "./thread-starters.ts";

const CHEAP = { logN: 14 } as const;
const hash = (password: string) => hashPassword(password, CHEAP);
let dir: string;
let savedDataDir: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-cli-people-"));
  savedDataDir = process.env.OMB_DATA_DIR;
});
afterEach(async () => {
  if (savedDataDir === undefined) delete process.env.OMB_DATA_DIR;
  else process.env.OMB_DATA_DIR = savedDataDir;
  await removeTempDir(dir);
});

function io(passwords: string[] = []) {
  const lines: string[] = [];
  const errors: string[] = [];
  const queue = [...passwords];
  const value: PasswordIo = {
    log: (line) => lines.push(line), error: (line) => errors.push(line), interactive: false,
    ask: async () => "", secret: async () => queue.shift() ?? "", piped: async () => queue.shift() ?? "",
  };
  return { value, lines, errors };
}
const run = async (argv: string[], term = io(), running = false) => ({ code: await runPeopleCommand([...argv, "--data-dir", dir], term.value, { hash, running: async () => running }), ...term });
const people = () => createPeopleStore(join(dir, PEOPLE_FILE));
const audit = async () => {
  await flushAdminActivity(dir);
  return readAdminActivityRange(dir, { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });
};
const TEMPORARY = /must choose a new one at first sign-in \(it expires in 7 days\): ([2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){3})$/m;

describe("A24: openmausbot people", () => {
  it("adds staff by default with a temporary password the person must change, an admin with --admin", async () => {
    const added = await run(["people", "add", "Nia@Clinic.example", "--name", "Nia"]);
    expect(added.code).toBe(0);
    const temporary = TEMPORARY.exec(added.lines.join("\n"))?.[1];
    expect(added.lines.join("\n")).toContain("nia@clinic.example signs in at /pair with this temporary password");
    expect(temporary).toBeTruthy();
    const store = people();
    expect(store.byEmail("nia@clinic.example")).toMatchObject({ role: "staff", name: "Nia", mustChangePassword: true, createdBy: "cli" });
    const signIn = createPasswordSignIn({ people: store, dummyHash: hash("x"), hash });
    expect(await signIn.check("nia@clinic.example", temporary!)).toEqual({ ok: false, reason: "change_required" });
    store.close();
    expect((await run(["people", "add", "adam@clinic.example", "--admin"])).code).toBe(0);
    const again = people();
    expect(again.byEmail("adam@clinic.example")!.role).toBe("admin");
    again.close();
    expect((await run(["people", "add", "nia@clinic.example"])).code).toBe(1);
  });

  it("adds the person to an existing department, and refuses one that does not exist", async () => {
    writeFileSync(join(dir, "section-contexts.json"), JSON.stringify({ version: 1, sections: ["Nursing"], contexts: {}, memoryKeys: {} }));
    expect((await run(["people", "add", "nurse@clinic.example", "--department", "Nursing"])).code).toBe(0);
    expect(createTeamRoles(dir).get("Nursing").members).toEqual(["nurse@clinic.example"]);
    const refused = await run(["people", "add", "desk@clinic.example", "--department", "Front Desk"]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join("\n")).toMatch(/Front Desk/);
    const store = people();
    expect(store.byEmail("desk@clinic.example")).toBeUndefined();
    store.close();
  });

  it("people owner: a new address becomes the owner; an existing admin takes over and the old owner becomes an admin", async () => {
    const first = await run(["people", "owner", "olivia@clinic.example", "--name", "Olivia"]);
    expect(first.code).toBe(0);
    expect(TEMPORARY.test(first.lines.join("\n"))).toBe(true);
    await run(["people", "add", "adam@clinic.example", "--admin"]);
    const second = await run(["people", "owner", "adam@clinic.example"]);
    expect(second.code).toBe(0);
    expect(TEMPORARY.test(second.lines.join("\n"))).toBe(false);
    const store = people();
    expect(store.owner()!.email).toBe("adam@clinic.example");
    expect(store.byEmail("olivia@clinic.example")!.role).toBe("admin");
    store.close();
  });

  it("refuses to disable the owner, and disables and enables anyone else", async () => {
    await run(["people", "owner", "olivia@clinic.example"]);
    await run(["people", "add", "sam@clinic.example"]);
    const refused = await run(["people", "disable", "olivia@clinic.example"]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join("\n")).toMatch(/transfer/);
    expect((await run(["people", "disable", "sam@clinic.example"])).code).toBe(0);
    let store = people();
    expect(store.byEmail("sam@clinic.example")!.status).toBe("disabled");
    store.close();
    expect((await run(["people", "enable", "sam@clinic.example"])).code).toBe(0);
    store = people();
    expect(store.byEmail("sam@clinic.example")!.status).toBe("active");
    store.close();
  });

  it("resets a password and lists people (never the platform admin)", async () => {
    await run(["people", "add", "sam@clinic.example"]);
    await run(["platform", "add", "support@clinicle.example", "--name", "Sara"], io(["a support password"]));
    const reset = await run(["people", "reset-password", "sam@clinic.example"]);
    expect(reset.code).toBe(0);
    expect(TEMPORARY.test(reset.lines.join("\n"))).toBe(true);
    expect((await run(["people", "owner", "olivia@clinic.example"])).code).toBe(0);
    expect((await run(["platform", "reset-password", "support@clinicle.example"])).code).toBe(0);
    const quiet = people();
    expect(quiet.supportNotices(0, 20)).toEqual([]);
    quiet.close();
    const listed = await run(["people", "list"]);
    expect(listed.code).toBe(0);
    expect(listed.lines.join("\n")).toContain("sam@clinic.example");
    expect(listed.lines.join("\n")).not.toContain("support@clinicle.example");
  });

  it("writes a cli row for every change, never the password", async () => {
    await run(["people", "add", "sam@clinic.example"]);
    await run(["people", "owner", "olivia@clinic.example"]);
    await run(["people", "reset-password", "sam@clinic.example"]);
    await run(["people", "disable", "sam@clinic.example"]);
    await run(["platform", "add", "support@clinicle.example", "--name", "Sara"], io(["a support password"]));
    await run(["platform", "reset-password", "support@clinicle.example"]);
    await run(["platform", "remove", "support@clinicle.example"]);
    const rows = await audit();
    expect(rows.map((row) => row.action)).toEqual([
      "account.create", "account.create", "clinic-owner.assign", "account.password-reset", "account.update", "platform.add",
      "account.password-reset", "platform.remove",
    ]);
    for (const row of rows) expect(row.actor).toEqual({ kind: "cli" });
    expect(rows.find((row) => row.action === "clinic-owner.assign")).toMatchObject({ before: { owner: null }, after: { owner: "olivia@clinic.example" } });
    expect(JSON.stringify(rows)).not.toMatch(/[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-/);
  });

  it("openmausbot password now points at people and exits 2", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await main(["password", "set", "her", "--data-dir", dir])).toBe(2);
      expect(errors.mock.calls.flat().join("\n")).toContain("Passwords belong to people now: use openmausbot people add EMAIL, or openmausbot people reset-password EMAIL.");
    } finally {
      errors.mockRestore();
    }
    expect(existsSync(join(dir, "signin-password.json"))).toBe(false);
  });
});

describe("openmausbot platform", () => {
  it("adds a platform admin with a password from stdin (no forced change), refuses a clinic person's address", async () => {
    await run(["people", "add", "sam@clinic.example"]);
    const refused = await run(["platform", "add", "sam@clinic.example"], io(["a support password"]));
    expect(refused.code).toBe(1);
    expect((await run(["platform", "add", "support@clinicle.example", "--name", "Support"], io(["short"]))).code).toBe(2);
    expect((await run(["platform", "add", "support@clinicle.example", "--name", "Support"], io(["a support password"]))).code).toBe(0);
    const store = people();
    expect(store.byEmail("support@clinicle.example")).toMatchObject({ role: "platform", name: "Support", mustChangePassword: false });
    const signIn = createPasswordSignIn({ people: store, dummyHash: hash("x"), hash });
    expect((await signIn.check("support@clinicle.example", "a support password")).ok).toBe(true);
    store.close();
    const listed = await run(["platform", "list"]);
    expect(listed.lines.join("\n")).toContain("support@clinicle.example");
    expect(listed.lines.join("\n")).not.toContain("sam@clinic.example");
  });
});

describe("openmausbot platform: named accounts in the support log (SPEC-P34 P3 §4 test 13)", () => {
  const logged = () => {
    const store = people();
    try {
      return store.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 50 }).rows.map(({ kind, action, accountEmail, accountName }) => [kind, action, accountEmail, accountName]).reverse();
    } finally {
      store.close();
    }
  };

  it("refuses an account without a person's name, and writes add, reset-password and remove", async () => {
    for (const name of [[], ["--name", " "], ["--name", "S"], ["--name", "Sa\u0007ra"], ["--name", "x".repeat(121)]]) {
      const refused = await run(["platform", "add", "support@clinicle.example", ...name], io(["a support password"]));
      expect([name, refused.code, refused.errors]).toEqual([name, 2, ["platform admin not added: give the person's name with --name (one account per Clinicle person)"]]);
    }
    const store = people();
    expect(store.byEmail("support@clinicle.example")).toBeUndefined();
    store.close();
    expect((await run(["platform", "add", "support@clinicle.example", "--name", "  Sara  "], io(["a support password"]))).code).toBe(0);
    expect((await run(["platform", "reset-password", "support@clinicle.example"])).code).toBe(0);
    expect((await run(["platform", "remove", "support@clinicle.example"])).code).toBe(0);
    expect(logged()).toEqual([
      ["account", "platform.add", "support@clinicle.example", "Sara"], ["account", "platform.reset-password", "support@clinicle.example", "Sara"],
      ["account", "platform.remove", "support@clinicle.example", "Sara"],
    ]);
  });
});

describe("X9: openmausbot people claim-conversations", () => {
  const bots = (conversations: Array<{ bot: string; threadId: string; createdAt: number; tasks?: Array<{ threadId: string; createdAt: number }> }>) =>
    writeFileSync(join(dir, "bots.json"), JSON.stringify(conversations.map(({ bot, threadId, createdAt, tasks }) => ({ id: bot, name: `Bot ${bot}`, threadId, createdAt, tasks: tasks ?? [] }))));

  const startersIn = (threadIds: string[]) => {
    const database = new DatabaseSync(join(dir, "messages.db"));
    try {
      const starters = createConversationPeople({ sql: (text) => database.prepare(text) });
      return threadIds.map((threadId) => starters.get(threadId));
    } finally {
      database.close();
    }
  };

  it("claims only starter-less conversations made before the server became shared; a second run claims none", async () => {
    await run(["people", "owner", "olivia@clinic.example"]);
    const store = people();
    store.setMeta("shared_since", "5000");
    store.close();
    const other = personKey({ id: "", email: "bo@clinic.example" });
    new ThreadStarters(join(dir, "thread-starters.json")).set("task-started", other);
    bots([
      { bot: "b1", threadId: "main-1", createdAt: 1_000, tasks: [{ threadId: "task-old", createdAt: 2_000 }, { threadId: "task-new", createdAt: 6_000 }, { threadId: "task-started", createdAt: 3_000 }] },
      { bot: "b2", threadId: "main-2", createdAt: 9_000 },
    ]);
    const claimed = await run(["people", "claim-conversations", "olivia@clinic.example"]);
    expect(claimed.code).toBe(0);
    expect(claimed.lines.join("\n")).toMatch(/\b2 conversations\b/);
    const olivia = personKey({ id: "", email: "olivia@clinic.example" });
    // B1: into messages.db's conversation_people; thread-starters.json's own starter came in first and stays theirs.
    expect(startersIn(["main-1", "task-old", "task-new", "task-started", "main-2"])).toEqual([olivia, olivia, undefined, other, undefined]);
    expect(statSync(join(dir, "messages.db")).mode & 0o777).toBe(0o600);
    const rows = (await audit()).filter((row) => row.action === "conversation.claim");
    expect(rows.map((row) => [row.category, row.target])).toEqual([
      ["conversation", { kind: "conversation", id: "main-1", name: "Bot b1" }],
      ["conversation", { kind: "conversation", id: "task-old", name: "Bot b1" }],
    ]);
    const second = await run(["people", "claim-conversations", "olivia@clinic.example"]);
    expect(second.code).toBe(0);
    expect(second.lines.join("\n")).toMatch(/\b0 conversations\b/);
    expect((await audit()).filter((row) => row.action === "conversation.claim")).toHaveLength(2);
  });

  it("before the server is shared, claims everything made before now", async () => {
    await run(["people", "owner", "olivia@clinic.example"]);
    bots([{ bot: "b1", threadId: "main-1", createdAt: 1_000 }]);
    expect((await run(["people", "claim-conversations", "olivia@clinic.example"])).lines.join("\n")).toMatch(/\b1 conversation\b/);
  });

  it("refuses, claiming nothing, while thread-starters.json is there but can't be imported", async () => {
    await run(["people", "owner", "olivia@clinic.example"]);
    bots([{ bot: "b1", threadId: "main-1", createdAt: 1_000, tasks: [{ threadId: "task-b", createdAt: 2_000 }] }]);
    writeFileSync(join(dir, "thread-starters.json"), '{"task-b": "p_');
    const refused = await run(["people", "claim-conversations", "olivia@clinic.example"]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join("\n")).toMatch(/thread-starters\.json/);
    expect(startersIn(["main-1", "task-b"])).toEqual([undefined, undefined]);
    expect((await audit()).filter((row) => row.action === "conversation.claim")).toHaveLength(0);
    // Once it is readable again, its starter comes in first and the rest is claimed.
    const bo = personKey({ id: "", email: "bo@clinic.example" });
    writeFileSync(join(dir, "thread-starters.json"), JSON.stringify({ "task-b": bo }));
    expect((await run(["people", "claim-conversations", "olivia@clinic.example"])).code).toBe(0);
    expect(startersIn(["main-1", "task-b"])).toEqual([personKey({ id: "", email: "olivia@clinic.example" }), bo]);
  });

  it("refuses an address with no account, a disabled one and a platform admin", async () => {
    expect((await run(["people", "claim-conversations", "nobody@clinic.example"])).code).toBe(1);
    await run(["platform", "add", "support@clinicle.example", "--name", "Sara"], io(["a support password"]));
    expect((await run(["people", "claim-conversations", "support@clinicle.example"])).code).toBe(1);
    await run(["people", "add", "sam@clinic.example"]);
    await run(["people", "disable", "sam@clinic.example"]);
    expect((await run(["people", "claim-conversations", "sam@clinic.example"])).code).toBe(1);
    expect(existsSync(join(dir, "thread-starters.json"))).toBe(false);
    expect(existsSync(join(dir, "messages.db"))).toBe(false);
  });
});

describe("A25, X15: openmausbot demo seed", () => {
  const seed = (argv: string[]) => {
    const term = io();
    return runPeopleCommand(argv, term.value, { hash }).then((code) => ({ code, ...term }));
  };
  const listing = (folder: string) => (existsSync(folder) ? readdirSync(folder).sort() : null);

  it("refuses without --data-dir", async () => {
    const refused = await seed(["demo", "seed"]);
    expect(refused.code).toBe(1);
    expect(refused.errors).toEqual(["demo seed needs --data-dir naming a new, empty folder"]);
  });

  it("refuses the default data folder, the folder in OMB_DATA_DIR and a symlink to either, writing nothing", async () => {
    const real = join(dataHome(), ".openmausbot");
    mkdirSync(real, { recursive: true });
    const before = listing(real);
    for (const folder of [real, join(dir, "link-to-default")]) {
      if (folder !== real) symlinkSync(real, folder, "dir");
      const refused = await seed(["demo", "seed", "--data-dir", folder]);
      expect(refused.code, folder).toBe(1);
      expect(refused.errors.join("\n")).toMatch(/is a real data folder\. Demo accounts go only into a new, empty folder\./);
      expect(listing(real)).toEqual(before);
    }
    const configured = join(dir, "configured");
    process.env.OMB_DATA_DIR = configured;
    const refused = await seed(["demo", "seed", "--data-dir", configured]);
    expect(refused.code).toBe(1);
    expect(existsSync(configured)).toBe(false);
  });

  it("refuses a folder that is not empty (one stray file), writing nothing", async () => {
    const folder = join(dir, "busy");
    mkdirSync(folder);
    writeFileSync(join(folder, "stray.txt"), "x");
    const refused = await seed(["demo", "seed", "--data-dir", folder]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join("\n")).toMatch(/is not empty\. Demo accounts go only into a new, empty folder\./);
    expect(listing(folder)).toEqual(["stray.txt"]);
  });

  it("makes five demo accounts and Nursing in a new folder, and says DEMO ONLY", async () => {
    const folder = join(dir, "clinicle-demo");
    const made = await seed(["demo", "seed", "--data-dir", folder]);
    expect(DEMO_ACCOUNTS.map((account) => account.email)).toEqual(["sara@clinicle.example", "owner@allure-clinics.example", "admin@allure-clinics.example", "head@allure-clinics.example", "staff@allure-clinics.example"]);
    expect(made.code).toBe(0);
    expect(made.lines.join("\n")).toContain("DEMO ONLY: these passwords are published in README.md. Never use this folder for real staff or patients.");
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    const store = createPeopleStore(join(folder, PEOPLE_FILE));
    const byEmail = (a: string[], b: string[]) => a[0]!.localeCompare(b[0]!);
    expect(store.list().map((person) => [person.email, person.role, String(person.demo), String(person.mustChangePassword), person.createdBy!]).sort(byEmail)).toEqual(
      DEMO_ACCOUNTS.map((account) => [account.email, account.role === "head" ? "staff" : account.role, "true", "false", "demo-seed"]).sort(byEmail),
    );
    expect(store.meta("migrated_at")).not.toBeNull();
    const signIn = createPasswordSignIn({ people: store, dummyHash: hash("x"), hash });
    for (const account of DEMO_ACCOUNTS) expect((await signIn.check(account.email, account.password)).ok, account.email).toBe(true);
    store.close();
    const head = DEMO_ACCOUNTS.find((account) => account.role === "head")!;
    const staff = DEMO_ACCOUNTS.find((account) => account.role === "staff")!;
    expect(createTeamRoles(folder).get(DEMO_DEPARTMENT)).toEqual({ members: [head.email, staff.email].sort(), managers: [head.email], access: "chat" });
    expect(JSON.parse(readFileSync(join(folder, "section-contexts.json"), "utf8")).sections).toEqual([DEMO_DEPARTMENT]);
  });
});

describe("README: the demo accounts table", () => {
  it("is DEMO_ACCOUNTS (role, name, email, password), in Nursing, and every password is a valid one", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../README.md"), "utf8");
    const section = /<!-- demo-accounts:start -->([\s\S]*?)<!-- demo-accounts:end -->/.exec(readme)?.[1];
    expect(section).toBeTruthy();
    const rows = section!.split("\n").filter((line) => /^\| [^-]/.test(line)).slice(1)
      .map((line) => line.split("|").slice(1, 5).map((cell) => cell.trim().replace(/^`|`$/g, "")));
    expect(rows).toEqual(DEMO_ACCOUNTS.map((account) => [account.label, account.name, account.email, account.password]));
    expect(DEMO_DEPARTMENT).toBe("Nursing");
    expect(section).toContain("pnpm omb demo seed --data-dir ~/clinicle-demo");
    for (const account of DEMO_ACCOUNTS) expect(passwordProblem(account.password), account.email).toBeNull();
  });
});

describe("a server running on the data folder", () => {
  it("probes --port, else the port saved in config.json and OMB_PORT/8799, and refuses an invalid --port", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 9123 }));
    writeFileSync(join(dir, "section-contexts.json"), JSON.stringify({ version: 1, sections: ["Nursing"], contexts: {}, memoryKeys: {} }));
    const probed: number[] = [];
    const term = io();
    const code = await runPeopleCommand(["people", "add", "n@clinic.example", "--department", "Nursing", "--data-dir", dir], term.value, { hash, running: async (_dir, port) => { probed.push(port); return port === 9123; } });
    expect(code).toBe(2);
    expect(probed).toContain(9123);
    probed.length = 0;
    await runPeopleCommand(["people", "claim-conversations", "x@clinic.example", "--port", "9555", "--data-dir", dir], io().value, { hash, running: async (_dir, port) => { probed.push(port); return false; } });
    expect(probed).toEqual([9555]);
    for (const bad of ["abc", "0", "70000", "1.5"]) {
      const invalid = io();
      expect(await runPeopleCommand(["people", "add", "n@clinic.example", "--department", "Nursing", "--port", bad, "--data-dir", dir], invalid.value, { hash, running: async () => false })).toBe(2);
      expect(invalid.errors.join("\n")).toMatch(/--port/);
    }
  });

  it("refuses the two commands that write files the server holds in memory, and still adds people without a department", async () => {
    writeFileSync(join(dir, "section-contexts.json"), JSON.stringify({ version: 1, sections: ["Nursing"], contexts: {}, memoryKeys: {} }));
    await run(["people", "owner", "olivia@clinic.example"]);
    const withDepartment = await run(["people", "add", "nurse@clinic.example", "--department", "Nursing"], io(), true);
    expect(withDepartment.code).toBe(2);
    expect(withDepartment.errors.join("\n")).toMatch(/stop the server first.*Settings/);
    expect(existsSync(join(dir, "team-roles.json"))).toBe(false);
    const claim = await run(["people", "claim-conversations", "olivia@clinic.example"], io(), true);
    expect(claim.code).toBe(2);
    expect(claim.errors.join("\n")).toMatch(/stop the server first/);
    expect(existsSync(join(dir, "thread-starters.json"))).toBe(false);
    expect(existsSync(join(dir, "messages.db"))).toBe(false);
    const store = people();
    expect(store.byEmail("nurse@clinic.example")).toBeUndefined();
    store.close();
    expect((await run(["people", "add", "desk@clinic.example"], io(), true)).code).toBe(0);
    expect((await run(["people", "list"], io(), true)).code).toBe(0);
  });
});
