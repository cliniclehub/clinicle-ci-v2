import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { personKey } from "../person-key.ts";
import { createClinicConversationPeopleRoutes } from "../routes/clinic-conversation-people.ts";
import { createConversationData, type ConversationDataDeps, type LockedDataMark } from "./conversation-data.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(overrides: Partial<ConversationDataDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "omb-conversation-data-"));
  dirs.push(root);
  const rows: Array<Omit<AdminActionRow, "at">> = [];
  const calls: string[] = [];
  const state = { on: true };
  const data = createConversationData({
    on: () => state.on,
    taskWorkspacesDir: join(root, "task-workspaces"),
    workspaceDir: (botId) => join(root, "workspaces", botId),
    engine: {
      unavailable: () => null,
      conversationExists: () => false,
      deleteConversation: async (botId, threadId, options) => { calls.push(`db ${botId}/${threadId}${options?.forget ? " forget" : ""}`); return true; },
      deleteBotDatabase: async (botId) => { calls.push(`db ${botId}`); return true; },
    },
    sheets: { delete: (botId, threadId) => { calls.push(`sheet ${botId}/${threadId}`); }, for: () => { throw new Error("not in this test"); }, acquire: () => { throw new Error("not in this test"); }, release: () => {} },
    botName: (botId) => (botId === "doc" ? "Doctors bot" : undefined),
    conversationOf: (botId, threadId) => botId === "doc" && threadId.startsWith("t-"),
    shown: (_auth, threadId) => threadId === "t-ada",
    starterEmail: (threadId) => (threadId === "t-ada" ? "ada@clinic.example" : undefined),
    actorFor: () => ({ kind: "session", sessionId: "s1", label: "Ada", email: "ada@clinic.example" }),
    record: (row) => { rows.push(row); },
    downloads: join(root, "Downloads"),
    botsDir: join(root, "bots"),
    ...overrides,
  });
  return { data, rows, calls, state, root };
}

describe("a clinic server's Data, conversation by conversation", () => {
  it("E10: exports only into the conversation's own folder on a clinic server, and into Downloads, the working folder and the workspace elsewhere", () => {
    const { data, state, root } = harness();
    expect(data.exportRoots({ id: "doc", cwd: "/srv/shared" }, "t-ada")).toEqual([join(root, "task-workspaces", "doc", "t-ada")]);
    expect(data.exportRoots({ id: "doc", cwd: "/srv/shared" })).toEqual([]);
    expect(data.scope("t-ada")).toBe("t-ada");
    state.on = false;
    mkdirSync(join(root, "Downloads"));
    expect(data.exportRoots({ id: "doc", cwd: "/srv/shared" }, "t-ada")).toEqual([join(root, "Downloads"), "/srv/shared", join(root, "workspaces", "doc")]);
    expect(data.scope("t-ada")).toBeUndefined();
  });

  it("lets a request reach a conversation only when it is the bot's and the viewer reads it", () => {
    const { data } = harness();
    const auth = { kind: "loopback", scopes: [] } as never;
    expect(data.routes.conversation(auth, "doc", "t-ada")).toBe(true);
    expect(data.routes.conversation(auth, "doc", "t-bob")).toBe(false);
    expect(data.routes.conversation(auth, "other", "t-ada")).toBe(false);
    expect(data.routes.locked("doc")).toBe(false);
  });

  it("EK-C11: a bot's export writes one data.export row naming the conversation's person, never the file; nothing off a clinic server", () => {
    const { data, rows, state } = harness();
    data.exported("doc", "t-ada", { format: "xlsx", bytes: 2048, rows: 12 });
    data.exported("doc", "t-hook", { format: "csv", bytes: 10 });
    expect(rows).toEqual([
      { category: "data", action: "data.export", target: { kind: "bot", id: "doc", name: "Doctors bot" }, after: { format: "xlsx", rows: 12, bytes: 2048, threadId: "t-ada" }, actor: { kind: "session", sessionId: "", label: "ada@clinic.example", email: "ada@clinic.example" } },
      { category: "data", action: "data.export", target: { kind: "bot", id: "doc", name: "Doctors bot" }, after: { format: "csv", bytes: 10, threadId: "t-hook" }, actor: { kind: "loopback" } },
    ]);
    data.routes.audit({ kind: "loopback", scopes: [] } as never, "data.query", "doc", { tool: "run", threadId: "t-ada" });
    expect(rows.at(-1)).toMatchObject({ action: "data.query", actor: { kind: "session", sessionId: "s1" } });
    state.on = false;
    data.exported("doc", "t-ada", { format: "csv", bytes: 1 });
    expect(rows).toHaveLength(3);
  });

  it("E27: a deleted conversation takes its sheet, then its database, in every bot it had", () => {
    const { data, calls } = harness();
    data.forget(["doc", "nurse"], ["t-1", "t-2"]);
    expect(calls).toEqual(["sheet doc/t-1", "db doc/t-1 forget", "sheet doc/t-2", "db doc/t-2 forget", "sheet nurse/t-1", "db nurse/t-1 forget", "sheet nurse/t-2", "db nurse/t-2 forget"]);
  });

  it("a deleted room's Data goes from every bot that kept some, members that left included", () => {
    const { data, calls, root } = harness();
    mkdirSync(join(root, "bots", "left", "conversations", "t-room"), { recursive: true });
    mkdirSync(join(root, "bots", "other", "conversations", "t-else"), { recursive: true });
    data.forget(["doc"], ["t-room"]);
    expect(calls.sort()).toEqual(["db doc/t-room forget", "db left/t-room forget", "sheet doc/t-room", "sheet left/t-room"]);
  });
});

describe("clinic data rules for a locked bot (E§2.5, EK-C4)", () => {
  const key = (email: string) => personKey({ id: "", email });
  const EMAIL = { ada: "ada@clinic.example", dan: "dan@clinic.example", bob: "bob@clinic.example", boss: "boss@clinic.example" } as const;
  const DEPARTMENTS: Record<string, string[]> = { [EMAIL.ada]: ["Doctors"], [EMAIL.dan]: ["Doctors"], [EMAIL.bob]: ["Front Desk"], [EMAIL.boss]: [] };

  /** Bots "doc" (Doctors, restricted grant) and "chief" (no grant); tasks with sticky marks, as the store keeps them. */
  function clinic() {
    const state = { grant: true, departments: structuredClone(DEPARTMENTS) };
    const behind = new Map<string, string[] | null>([["t-ada", [key(EMAIL.ada)]], ["t-chief", [key(EMAIL.ada)]], ["t-room", null], ["t-hook", null]]);
    const tasks = new Map<string, { title: string; lockedData?: LockedDataMark[] }>([["doc/t-ada", { title: "Ada" }], ["doc/t-child", { title: "Work" }], ["chief/t-chief", { title: "Ask the doctors" }]]);
    behind.set("t-child", [key(EMAIL.ada)]);
    const built = harness({
      lock: (botId) => (botId === "doc" && state.grant ? { department: "Doctors", tiers: ["restricted"] } : null),
      peopleBehind: (threadId) => behind.get(threadId) ?? null,
      departmentsOf: (person) => Object.entries(state.departments).find(([email]) => key(email) === person)?.[1] ?? null,
      personOf: (auth) => ((auth as { kind: string }).kind === "session" ? key((auth as { session: { email: string } }).session.email) : null),
      marks: { get: (botId, threadId) => tasks.get(`${botId}/${threadId}`)?.lockedData, set: (botId, threadId, marks) => { const task = tasks.get(`${botId}/${threadId}`); if (task) task.lockedData = marks; } },
      starterEmail: (threadId) => (behind.get(threadId) ? EMAIL.ada : undefined),
    });
    return { ...built, state, behind, tasks };
  }

  it("E6, E5, E23: a Doctors member's conversation runs; a room's and a webhook's are refused as nobody's, with a data.refused row", () => {
    const { data, rows } = clinic();
    expect(data.tools.refusal("doc", "t-ada")).toBeNull();
    expect(data.tools.refusal("chief", "t-room"), "a bot with no finance or restricted data is never refused").toBeNull();
    for (const threadId of ["t-room", "t-hook"]) {
      expect(data.tools.refusal("doc", threadId)).toEqual({ code: "not_in_department", message: expect.stringContaining("stays in the Doctors department") });
    }
    expect(rows.map((row) => [row.action, row.after])).toEqual([
      ["data.refused", { reason: "no_person", department: "Doctors", threadId: "t-room" }],
      ["data.refused", { reason: "no_person", department: "Doctors", threadId: "t-hook" }],
    ]);
    expect(rows[0]!.actor).toEqual({ kind: "loopback" });
  });

  it("E22, E13: every reader of a shared conversation must be in the department, checked on each call", () => {
    const { data, behind, state, rows } = clinic();
    behind.set("t-ada", [key(EMAIL.ada), key(EMAIL.dan)]);
    expect(data.tools.refusal("doc", "t-ada")).toBeNull();
    state.departments[EMAIL.dan] = [];
    expect(data.tools.refusal("doc", "t-ada")?.code, "Dan left Doctors: Ada's own calls stop too").toBe("not_in_department");
    expect(rows.at(-1)).toMatchObject({ action: "data.refused", after: { reason: "not_in_department", department: "Doctors", threadId: "t-ada" }, actor: { email: EMAIL.ada } });
  });

  it("E7: the Data tab also needs the session's own person in the department, with no shortcut for an admin", () => {
    const { data, rows } = clinic();
    const session = (email: string) => ({ kind: "session", scopes: ["admin"], session: { id: "s", email } }) as never;
    expect(data.routes.refusal(session(EMAIL.ada), "doc", "t-ada")).toBeNull();
    expect(data.routes.refusal(session(EMAIL.boss), "doc", "t-ada")).toEqual({ bot: "Doctors bot", department: "Doctors" });
    expect(data.routes.refusal({ kind: "loopback", scopes: ["admin"] } as never, "doc", "t-ada")).toEqual({ bot: "Doctors bot", department: "Doctors" });
    expect(rows.map((row) => row.after?.reason)).toEqual(["not_in_department", "no_person"]);
    expect(data.routes.tiers("doc")).toEqual(["restricted"]);
    expect(data.routes.locked("chief")).toBe(false);
  });

  it("E6: a successful call marks the conversation for good and audits a query without SQL or values", () => {
    const { data, rows, tasks } = clinic();
    data.tools.succeeded("doc", "t-ada", { tool: "data_load", rows: 4, target: false });
    data.tools.succeeded("doc", "t-ada", { tool: "data_sql", rows: 2, target: false });
    data.tools.succeeded("doc", "t-ada", { tool: "data_describe", rows: 2, target: true });
    data.tools.succeeded("doc", "t-ada", { tool: "data_describe", target: false });
    data.tools.succeeded("chief", "t-chief", { tool: "data_sql", rows: 1, target: false });
    expect(tasks.get("doc/t-ada")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
    expect(tasks.get("chief/t-chief")!.lockedData).toBeUndefined();
    expect(rows.map((row) => [row.action, row.after])).toEqual([
      ["data.query", { tool: "data_sql", rows: 2, threadId: "t-ada", tiers: ["restricted"] }],
      ["data.query", { tool: "data_describe", rows: 2, threadId: "t-ada", tiers: ["restricted"] }],
    ]);
    expect(rows[0]!.actor).toEqual({ kind: "session", sessionId: "", label: EMAIL.ada, email: EMAIL.ada });
  });

  it("E25: a sqlserver:// copy writes data.load naming the person behind the conversation; the model hears no source list", () => {
    const { rows } = clinic();
    const withLoads = harness({ starterEmail: () => EMAIL.ada });
    const load = withLoads.data.tools.load("desk", "t-ada");
    expect(load.on).toBe(true);
    load.loaded!({ connection: "weller", view: "dbo.ci_items", tier: "general", rows: 9 });
    expect(withLoads.rows).toEqual([{ category: "data", action: "data.load", target: { kind: "bot", id: "desk" }, after: { connection: "weller", view: "dbo.ci_items", tier: "general", rows: 9, threadId: "t-ada" }, actor: { kind: "session", sessionId: "", label: EMAIL.ada, email: EMAIL.ada } }]);
    expect(withLoads.data.tools.instructions("desk")).toBe("Database connection strings are not accepted here: database data comes only as sqlserver://NAME, from a connection an admin saved and granted this bot. Exports go to this conversation's folder.");
    expect(withLoads.data.tools.instructions("desk")).not.toMatch(/clinic:/);
    withLoads.state.on = false;
    expect(withLoads.data.tools.instructions("desk")).toBe("");
    withLoads.data.tools.load("desk", "t-ada").loaded!({ connection: "weller", view: "dbo.ci_items", tier: "finance", rows: 1 });
    expect(withLoads.rows, "off a clinic server a copy is neither audited nor marked (main's behaviour)").toHaveLength(1);
    expect(rows).toEqual([]);
  });

  it("R5: the SQL Agent panel runs the rule on the person asking; an admin outside and nobody are refused and audited", () => {
    const { data, rows, state } = clinic();
    const session = (email: string, scopes = ["admin"]) => ({ kind: "session", scopes, session: { id: "s", email } }) as never;
    expect(data.personRefusal(session(EMAIL.ada, []), "doc")).toBeNull();
    expect(data.personRefusal(session(EMAIL.boss), "doc"), "no shortcut for an admin (E-D3)").toEqual({ bot: "Doctors bot", department: "Doctors" });
    expect(data.personRefusal({ kind: "loopback", scopes: ["admin"] } as never, "doc"), "nobody").toEqual({ bot: "Doctors bot", department: "Doctors" });
    expect(data.personRefusal(session(EMAIL.boss), "chief"), "a bot with no locked connector").toBeNull();
    expect(rows.map((row) => [row.action, row.after])).toEqual([
      ["data.refused", { reason: "not_in_department", department: "Doctors", surface: "panel" }],
      ["data.refused", { reason: "no_person", department: "Doctors", surface: "panel" }],
    ]);
    state.grant = false;
    expect(data.personRefusal(session(EMAIL.boss), "doc"), "the tier is read live").toBeNull();
  });

  it("R5: the platform's sql_query and data_ask are audited as queries and mark the conversation; sql_schema only marks it", () => {
    const { data, rows, tasks } = clinic();
    data.tools.succeeded("doc", "t-ada", { tool: "sql_query", target: false });
    data.tools.succeeded("doc", "t-ada", { tool: "data_ask", target: false });
    data.tools.succeeded("doc", "t-ada", { tool: "sql_schema", target: false });
    expect(tasks.get("doc/t-ada")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
    expect(rows.map((row) => [row.action, row.after])).toEqual([
      ["data.query", { tool: "sql_query", threadId: "t-ada", tiers: ["restricted"] }],
      ["data.query", { tool: "data_ask", threadId: "t-ada", tiers: ["restricted"] }],
    ]);
  });

  it("EK-C4, E4: a delegated child's mark goes up to the parent; sharing the parent outside Doctors is refused, before and after the grant is removed", async () => {
    const { data, tasks, state } = clinic();
    data.tools.succeeded("doc", "t-child", { tool: "data_sql", rows: 1, target: false });
    data.handBack({ botId: "doc", threadId: "t-child" }, { botId: "chief", threadId: "t-chief" });
    data.handBack({ botId: "doc", threadId: "t-child" }, { botId: "chief", threadId: "t-chief" });
    expect(tasks.get("chief/t-chief")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);

    const share = shareRoute(tasks, state);
    expect(await share(EMAIL.boss)).toMatchObject({ status: 409, body: { code: "data_share_department", errorKey: "serverError.data.shareOutside", errorParams: { name: "Boss", department: "Doctors", bot: "Doctors bot" } } });
    state.grant = false;
    expect(data.routes.locked("doc")).toBe(false);
    expect((await share(EMAIL.boss)).status, "the mark, not the grant, decides").toBe(409);
    expect((await share(EMAIL.dan)).status, "a Doctors colleague may read it").toBe(200);
    const plain = shareRoute(new Map([["chief/t-chief", { title: "Nothing locked" }]]), state);
    expect((await plain(EMAIL.boss)).status).toBe(200);
  });

  it("EK-C4: a call that may run marks the conversation before it starts, so a share during the call is refused", async () => {
    const { data, tasks, state } = clinic();
    expect(data.tools.refusal("doc", "t-ada")).toBeNull();
    expect(tasks.get("doc/t-ada")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
    tasks.set("chief/t-chief", { title: "Ada's", lockedData: tasks.get("doc/t-ada")!.lockedData! });
    expect((await shareRoute(tasks, state)(EMAIL.boss)).status).toBe(409);
  });

  it("EK-C4: a finance or restricted sqlserver:// copy marks its conversation itself, with the bot's department, even once the grant is gone", () => {
    const tasks = new Map<string, { title: string; lockedData?: LockedDataMark[] }>([["doc/t-1", { title: "a" }], ["desk/t-2", { title: "b" }]]);
    const { data } = harness({
      lock: () => null, section: (botId) => (botId === "doc" ? "Doctors" : "Front Desk"),
      marks: { get: (botId, threadId) => tasks.get(`${botId}/${threadId}`)?.lockedData, set: (botId, threadId, marks) => { tasks.get(`${botId}/${threadId}`)!.lockedData = marks; } },
    });
    data.tools.load("doc", "t-1").loaded!({ connection: "erp", view: "ci_gl", tier: "finance", rows: 3 });
    data.tools.load("desk", "t-2").loaded!({ connection: "erp", view: "ci_gl", tier: "general", rows: 3 });
    expect(tasks.get("doc/t-1")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
    expect(tasks.get("desk/t-2")!.lockedData, "general data leaves no mark").toBeUndefined();
  });

  it("EK-C4: a burst part's or a routine run's finance load travels with its result; the chat it lands in is not shared outside the department", async () => {
    const { data, tasks, state } = clinic();
    tasks.set("doc/t-part", { title: "part" });
    tasks.set("doc/t-run", { title: "routine run" });
    tasks.set("doc/t-burst", { title: "burst chat" });
    tasks.set("chief/t-reports", { title: "reports" });
    for (const source of ["t-part", "t-run"]) data.tools.succeeded("doc", source, { tool: "data_load", rows: 4, target: false });
    // index.ts: the burst host's carry (each part into the burst's chat) and the reports' carry (the run into its chat).
    data.handBack({ botId: "doc", threadId: "t-part" }, { botId: "doc", threadId: "t-burst" });
    data.handBack({ botId: "doc", threadId: "t-run" }, { botId: "chief", threadId: "t-reports" });
    expect(tasks.get("doc/t-burst")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
    expect((await shareRoute(tasks, state, "chief/t-reports")(EMAIL.boss)).status, "the reports chat").toBe(409);
    expect((await shareRoute(tasks, state, "doc/t-burst")(EMAIL.boss)).status, "the burst chat").toBe(409);
  });

  it("EK-C4: marks travel down and sideways too: a marked conversation's delegation, posts and self-threads (index.ts)", () => {
    const { data, tasks } = clinic();
    tasks.set("chief/t-chief", { title: "marked", lockedData: [{ department: "Doctors", botId: "doc" }] });
    tasks.set("desk/t-work", { title: "work thread" });
    // The same call index.ts makes beside outsideLineage.carry, at leaveThreadPost and when a self-thread opens.
    data.handBack({ botId: "chief", threadId: "t-chief" }, { botId: "desk", threadId: "t-work" });
    expect(tasks.get("desk/t-work")!.lockedData).toEqual([{ department: "Doctors", botId: "doc" }]);
  });

  function shareRoute(tasks: Map<string, { title: string; lockedData?: LockedDataMark[] }>, state: { departments: Record<string, string[]> }, conversation = "chief/t-chief") {
    const people = [{ email: EMAIL.ada, name: "Ada" }, { email: EMAIL.dan, name: "Dan" }, { email: EMAIL.boss, name: "Boss" }];
    const bots: Record<string, { id: string; name: string }> = { chief: { id: "chief", name: "Chief" }, doc: { id: "doc", name: "Doctors bot" } };
    const shared: string[] = [];
    const route = createClinicConversationPeopleRoutes({
      on: () => true,
      store: () => ({ bot: (id: string) => bots[id], taskByThread: (botId: string, threadId: string) => tasks.get(`${botId}/${threadId}`), patchTask: () => null }) as never,
      people: { get: () => key(EMAIL.ada), readers: () => null, sharedWith: () => [...shared], share: (_t: string, _by: string, keys: readonly string[]) => { shared.splice(0, shared.length, ...keys); return { first: true, added: [...keys], removed: [] }; } } as never,
      sees: () => true, isPlatform: () => false, clinicPeople: () => people, canSee: () => true, busy: () => false, changed: () => {}, tell: () => {}, record: () => {},
      lockedData: (botId, threadId) => tasks.get(`${botId}/${threadId}`)?.lockedData ?? [],
      departmentsOf: (email) => state.departments[email] ?? [],
    });
    return async (email: string) => {
      let answer: { status: number; body: any } = { status: 0, body: null };
      await route({
        req: {} as never, res: {} as never, url: new URL("http://x"), path: `/api/bots/${conversation.split("/")[0]}/tasks/${conversation.split("/")[1]}/people`, method: "PUT",
        auth: { kind: "session", scopes: [], session: { id: "s", email: EMAIL.ada } } as never,
        json: ((_res: unknown, status: number, body: unknown) => { answer = { status, body }; }) as never,
        readBody: (async () => ({ people: [email] })) as never,
      });
      return answer;
    };
  }
});

describe("role-scoped data stays with the people who hold it (SPEC-P34 S34-1, P4 §4 tests 35 to 39)", () => {
  const A = personKey({ id: "", email: "ana@clinic.example" });
  const B = personKey({ id: "", email: "ben@clinic.example" });
  const WORDS = "This conversation holds data that not everyone who can read it may see, so its data tools are off here. Ask in a new conversation of your own.";

  function roles() {
    const behind = new Map<string, string[] | null>([["t-ana", [A]], ["t-both", [A, B]], ["t-room", null], ["t-child", [A]], ["t-parent", [A]]]);
    const tasks = new Map<string, { title: string; roleData?: string[] }>([["doc/t-ana", { title: "Ana" }], ["doc/t-both", { title: "Shared" }], ["doc/t-child", { title: "Work" }], ["chief/t-parent", { title: "Ask" }]]);
    const built = harness({
      peopleBehind: (threadId) => behind.get(threadId) ?? null,
      starterEmail: (threadId) => (behind.get(threadId) ? "ana@clinic.example" : undefined),
      roleMarks: { get: (botId, threadId) => tasks.get(`${botId}/${threadId}`)?.roleData, set: (botId, threadId, marks) => { const task = tasks.get(`${botId}/${threadId}`); if (task) task.roleData = marks; } },
    });
    return { ...built, behind, tasks };
  }

  it("35: Ana's role data marks her conversation; once shared, Ben's data tools and Ana's own are refused, audited without names", () => {
    const { data, behind, tasks, rows } = roles();
    expect(data.tools.refusal("doc", "t-ana", A)).toBeNull();
    expect(tasks.get("doc/t-ana")!.roleData).toEqual([A]);
    expect(data.tools.refusal("doc", "t-ana")).toBeNull();
    behind.set("t-ana", [A, B]);
    expect(data.tools.refusal("doc", "t-ana"), "Ben's data_sql or data_export").toEqual({ code: "role_data_shared", message: WORDS });
    expect(data.tools.refusal("doc", "t-ana", B)).toEqual({ code: "role_data_shared", message: WORDS });
    expect(data.tools.refusal("doc", "t-ana", A), "Ana's own next turn").toEqual({ code: "role_data_shared", message: WORDS });
    expect(tasks.get("doc/t-ana")!.roleData).toEqual([A]);
    expect(rows.map((row) => [row.action, row.after])).toEqual(Array.from({ length: 3 }, () => ["data.refused", { reason: "role_data_shared", threadId: "t-ana" }]));
    expect(JSON.stringify(rows)).not.toContain(B);
  });

  it("35: the Data tab of a conversation holding role data opens only to someone whose data it holds, while only they are behind it", () => {
    const behind = new Map<string, string[]>([["t-ana", [A]], ["t-both", [A, B]]]);
    const as = (key: string) => ({ kind: "session", session: { id: key } }) as never;
    const { data: routed, rows } = harness({ peopleBehind: (threadId) => behind.get(threadId) ?? null, personOf: (auth) => (auth as { session?: { id: string } }).session?.id ?? null,
      roleMarks: { get: (_botId, threadId) => (threadId === "t-ana" ? [A] : undefined), set: () => {} } });
    expect(routed.routes.refusal(as(A), "doc", "t-ana")).toBeNull();
    expect(routed.routes.refusal(as(B), "doc", "t-ana")).toEqual({ roleData: true });
    expect(routed.routes.refusal({ kind: "loopback", scopes: ["admin"] } as never, "doc", "t-ana"), "a session with no person").toEqual({ roleData: true });
    behind.set("t-ana", [A, B]);
    expect(routed.routes.refusal(as(A), "doc", "t-ana"), "shared now").toEqual({ roleData: true });
    expect(routed.routes.refusal(as(B), "doc", "t-both"), "no mark").toBeNull();
    expect(rows.map((row) => [row.action, row.after])).toEqual(Array.from({ length: 3 }, () => ["data.refused", { reason: "role_data_shared", threadId: "t-ana" }]));
  });

  it("35: a shared conversation is refused the call that would bring role data in, and stays marked", () => {
    const { data, tasks } = roles();
    expect(data.tools.refusal("doc", "t-both")).toBeNull();
    expect(data.tools.refusal("doc", "t-both", A)?.code).toBe("role_data_shared");
    expect(tasks.get("doc/t-both")!.roleData).toEqual([A]);
    expect(data.tools.refusal("doc", "t-both")?.code).toBe("role_data_shared");
  });

  it("36: a registered API tool's call takes the role-data rule alone: it marks its asker's conversation and is refused once shared", () => {
    const { data, tasks, behind } = roles();
    expect(data.tools.roleRefusal("doc", "t-ana", A)).toBeNull();
    expect(tasks.get("doc/t-ana")!.roleData).toEqual([A]);
    behind.set("t-ana", [A, B]);
    expect(data.tools.roleRefusal("doc", "t-ana", null)).toEqual({ code: "role_data_shared", message: WORDS });
    expect(data.tools.refusal("doc", "t-ana")?.code, "and so is every data tool").toBe("role_data_shared");
    const locked = harness({ lock: () => ({ department: "Finance", tiers: ["finance"] }), peopleBehind: () => [A], departmentsOf: () => [],
      marks: { get: () => undefined, set: () => { throw new Error("a registered tool's call marks no locked data"); } } });
    expect(locked.data.tools.roleRefusal("doc", "t-ana", null), "a locked bot's department rule is the data tools'").toBeNull();
    const off = roles();
    off.state.on = false;
    expect(off.data.tools.roleRefusal("doc", "t-ana", A)).toBeNull();
    expect(off.tasks.get("doc/t-ana")!.roleData).toBeUndefined();
  });

  it("37: a conversation that belongs to nobody (a room) holding a mark is refused; one without a mark is not", () => {
    const { data } = roles();
    expect(data.tools.refusal("doc", "t-room")).toBeNull();
    expect(data.tools.refusal("doc", "t-room", A)?.code).toBe("role_data_shared");
  });

  it("38: a child that used role data hands its mark back to the parent", () => {
    const { data, tasks, behind } = roles();
    expect(data.tools.refusal("doc", "t-child", A)).toBeNull();
    data.handBack({ botId: "doc", threadId: "t-child" }, { botId: "chief", threadId: "t-parent" });
    data.handBack({ botId: "doc", threadId: "t-child" }, { botId: "chief", threadId: "t-parent" });
    expect(tasks.get("chief/t-parent")!.roleData).toEqual([A]);
    behind.set("t-parent", [A, B]);
    expect(data.tools.refusal("chief", "t-parent")?.code).toBe("role_data_shared");
  });

  it("39: day one, no call reads role data: nothing is marked and nothing refused; off a clinic server nothing is either", () => {
    const { data, tasks, rows, state } = roles();
    for (const threadId of ["t-ana", "t-both", "t-room", "t-child"]) expect(data.tools.refusal("doc", threadId)).toBeNull();
    data.handBack({ botId: "doc", threadId: "t-child" }, { botId: "chief", threadId: "t-parent" });
    expect([...tasks.values()].some((task) => "roleData" in task)).toBe(false);
    state.on = false;
    expect(data.tools.refusal("doc", "t-both", A)).toBeNull();
    expect([...tasks.values()].some((task) => "roleData" in task)).toBe(false);
    expect(rows).toEqual([]);
  });
});
