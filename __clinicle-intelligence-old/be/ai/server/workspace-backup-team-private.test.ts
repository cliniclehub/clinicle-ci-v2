import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { openPlatformDb } from "./agent-platform/db.ts";
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import { openRuntimeStore } from "./runtime/store.ts";
import type { Assignment } from "./runtime/types.ts";
import { perBotLocalVmTarget } from "./container-computer.ts";
import { createWorkspaceBackupSnapshot, stagedWorkspaceData, stageWorkspaceBackup } from "./workspace-backup.ts";
import { AppDocs } from "./app-docs.ts";
import { writeTurnHandoff } from "./turn-continuation.ts";
import { ensureMemoryIndex } from "./message-db-memory-index.ts";
import { omittedAsTeamPrivate, routinesWithoutTeamPrivate, stripTeamPrivate, TEAM_PRIVATE_NOTE, teamPrivateAttachments, teamPrivateThreads, withoutTeamPrivate } from "./workspace-backup-team-private.ts";

const BOB = "p_bobbobbobbobbobbobbob1";
const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
const envBefore = process.env.OMB_CLOUD_ROLE;
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  if (envBefore === undefined) delete process.env.OMB_CLOUD_ROLE; else process.env.OMB_CLOUD_ROLE = envBefore;
});
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-team-export-")); scratch.push(path); return path; };
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
const file = (path: string, text = "x") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };

const assignment = (id: string, threadId: string): Assignment => ({
  id, rootId: id, depth: 0, origin: { kind: "person", source: "chat", quote: "Ship it" }, requester: { kind: "person", threadId },
  assignee: { botId: "bot", destination: { kind: "standing_thread", threadId: `${threadId}-work` } }, mode: "work", reply: "resume", brief: "Ship it",
  status: "completed", outcome: "done", level: "ask", levelSource: "own", executions: 1, restarts: 0, createdAt: 1_000, lastActivityAt: 2_000, finishedAt: 2_000, result: "Built", rework: false, version: 1,
});

/** A Team Cloud's data folder: Bob's private chat with the bot, the bot's main chat, a room, and what each leaves behind. */
function teamData(root: string): void {
  json(join(root, "thread-starters.json"), { "bob-chat": BOB, "room-thread": BOB, "outside-thread": CLOUD_OUTSIDE_KEY });
  json(join(root, "groups.json"), [{ id: "room", threadId: "room-thread", memberIds: ["bot"], tasks: [{ threadId: "room-thread" }] }]);
  json(join(root, "bots.json"), [{ id: "bot", name: "Scout", threadId: "main", avatarUrl: "/api/attachments/avatar.png", tasks: [{ threadId: "main", title: "Scout" }, { threadId: "bob-chat", title: "Bob's" }, { threadId: "outside-thread", title: "Webhook" }] },
    { id: "bobs-own", name: "Clinicle Intelligence", threadId: "bobs-own-main", defaultBot: { person: "bob@acme.test" }, tasks: [{ threadId: "bobs-own-main", title: "Clinicle Intelligence" }, { threadId: "bobs-inbox", title: "Inbox" }] }]);
  json(join(root, "person-inbox.json"), { items: [{ text: "Bob's inbox line" }] });
  file(join(root, "workspaces", "bobs-own", "MEMORY.md"), "Bob's own bot's notes");
  json(join(root, "config.json"), { language: "en" });
  for (const name of ["bobs.png", "both.png", "unsent.png", "avatar.png"]) file(join(root, "attachments", name));
  file(join(root, "people", BOB, "uploads.json"), JSON.stringify(["unsent.png", "avatar.png"]));
  file(join(root, "workspaces", "bot", "MEMORY.md"), "team notes");
  file(join(root, "workspaces", `bot--member-${BOB}`, "MEMORY.md"), "Bob's notes");
  file(join(root, "workspaces", "bot--room-room", "MEMORY.md"), "room notes");
  file(join(root, "task-workspaces", "bot", "main", "plan.md"), "shared plan");
  file(join(root, "task-workspaces", "bot", "bob-chat", "draft.md"), "Bob's draft");
  file(join(root, "people", BOB, "about.json"), "{\"aboutMe\":\"interviewing elsewhere\"}");
  const db = new DatabaseSync(join(root, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT, PRIMARY KEY(thread_id,id)); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);"
    + " CREATE TABLE chat_followups(id TEXT PRIMARY KEY, kind TEXT, owner_id TEXT, thread_id TEXT, send_id TEXT, status TEXT, payload TEXT);"
    + " CREATE TABLE notification_log(id TEXT PRIMARY KEY, at INTEGER, kind TEXT, bot_id TEXT, bot_name TEXT, thread_id TEXT, group_id TEXT, title TEXT, body TEXT, avatar_url TEXT, for_person TEXT, read INTEGER);");
  ensureMemoryIndex(db);
  db.exec("CREATE TABLE command_receipts(kind TEXT, key TEXT, at INTEGER, result TEXT, PRIMARY KEY (kind, key))");
  db.prepare("INSERT INTO command_receipts VALUES ('memory', 'k', 1, ?)").run("Bob's receipted secret");
  for (const [bot, text] of [["bot", "team notes"], [`bot--member-${BOB}`, "Bob's noted secret"], ["bobs-own", "Bob's own noted secret"]]) {
    db.prepare("INSERT INTO memory_files(bot_id, path, text, mtime_ms, bytes) VALUES (?, 'MEMORY.md', ?, 1, 1)").run(bot!, text!);
  }
  for (const [thread, text] of [["main", "team question"], ["bob-chat", "Bob's secret"], ["bobs-inbox", "Bob's inbox secret"], ["room-thread", "room talk"], ["outside-thread", "webhook event"]]) {
    const attached = thread === "bob-chat" ? ["attachments/bobs.png", "attachments/both.png"] : thread === "main" ? ["attachments/both.png"] : [];
    db.prepare("INSERT INTO messages VALUES (?, ?, 1, 'user', 'text', ?, ?)").run(thread!, `${thread}-m1`, text!, JSON.stringify({ id: `${thread}-m1`, text, attachments: attached.map((path) => ({ path })) }));
    db.prepare("INSERT INTO thread_state VALUES (?, ?)").run(thread, `${thread}-m1`);
    db.prepare("INSERT INTO chat_followups VALUES (?, 'bot', 'bot', ?, 's', 'pending', ?)").run(`${thread}-f`, thread, JSON.stringify({ text }));
    db.prepare("INSERT INTO notification_log VALUES (?, 1, 'mention', 'bot', 'Scout', ?, NULL, ?, ?, NULL, ?, 0)").run(`${thread}-n`, thread, text, text, BOB);
  }
  db.close();
  const runtime = openRuntimeStore(join(root, "runtime.db"));
  try {
    runtime.insert(assignment("as-team", "main"), { kind: "enqueued", at: 1_000 });
    runtime.insert(assignment("as-bob", "bob-chat"), { kind: "enqueued", at: 1_000 });
  } finally { runtime.close(); }
}

const table = (path: string, sql: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };
const textOf = (path: string) => readFileSync(path, "utf8");

async function exported(root: string): Promise<{ data: string; warnings: string[] }> {
  const made = await createWorkspaceBackupSnapshot(root, { password: PASSWORD, appVersion: "test" });
  const destination = directory();
  const staged = await stageWorkspaceBackup(destination, made.path, { password: PASSWORD, currentAppVersion: "test" });
  return { data: stagedWorkspaceData(destination, staged.id).data, warnings: made.summary.warnings };
}

describe("what a Team Cloud's export leaves out (the private sentence: not the Owner, not an admin)", () => {
  it("knows the private conversations from who opened them: a member's own chats, never the team's, a room's or an outside marker's", () => {
    const root = directory();
    teamData(root);
    const files = { starters: join(root, "thread-starters.json"), groups: join(root, "groups.json"), bots: join(root, "bots.json") };
    expect(teamPrivateThreads(files, { OMB_CLOUD_ROLE: "home" })).toBeNull();
    const privacy = teamPrivateThreads(files, { OMB_CLOUD_ROLE: "team" })!;
    expect([...privacy.threads].sort()).toEqual(["bob-chat", "bobs-inbox", "bobs-own-main"]);
    expect([...privacy.bots]).toEqual(["bobs-own"]);
    expect(omittedAsTeamPrivate("workspaces/bobs-own/MEMORY.md", privacy)).toBe(true);
    expect(omittedAsTeamPrivate("person-inbox.json", privacy)).toBe(true);
    const attachments = teamPrivateAttachments(root, join(root, "messages.db"), privacy);
    expect([...attachments].sort()).toEqual(["bobs.png", "unsent.png"]);
    expect(omittedAsTeamPrivate("attachments/bobs.png", { ...privacy, attachments })).toBe(true);
    expect(omittedAsTeamPrivate("attachments/both.png", { ...privacy, attachments })).toBe(false);
    expect(omittedAsTeamPrivate(`workspaces/bot--member-${BOB}/MEMORY.md`, privacy)).toBe(true);
    expect(omittedAsTeamPrivate("workspaces/bot--room-room/MEMORY.md", privacy)).toBe(false);
    expect(omittedAsTeamPrivate("workspaces/bot/MEMORY.md", privacy)).toBe(false);
    expect(omittedAsTeamPrivate("task-workspaces/bot/bob-chat/draft.md", privacy)).toBe(true);
    expect(omittedAsTeamPrivate("task-workspaces/bot/main/plan.md", privacy)).toBe(false);
    expect(omittedAsTeamPrivate(`people/${BOB}/about.json`, privacy)).toBe(true);
    // A folder the export does not know is not shown to be the team's.
    expect(omittedAsTeamPrivate("peoplesoft/x", privacy)).toBe(true);
    expect(omittedAsTeamPrivate("workspaces/bot/people/notes.md", privacy)).toBe(false);
    for (const kept of ["events/bob-chat.ndjson", "native/bob-chat.ndjson", `memory-journal/bot--member-${BOB}.ndjson`]) expect(omittedAsTeamPrivate(kept, privacy), kept).toBe(true);
    for (const shared of ["events/main.ndjson", "native/main.ndjson", "memory-journal/bot.ndjson", "memory-journal/bot--room-room.ndjson"]) expect(omittedAsTeamPrivate(shared, privacy), shared).toBe(false);
    expect(withoutTeamPrivate([{ id: "bot", tasks: [{ threadId: "main" }, { threadId: "bob-chat" }] }, { id: "bobs-own", tasks: [] }], privacy)).toEqual([{ id: "bot", tasks: [{ threadId: "main" }] }]);
  });

  it("leaves out the routines that live in a member's private chat and every run that names one", () => {
    const privacy = { threads: new Set(["bob-chat", "bob-results", "bob-run"]), bots: new Set(["bobs-own"]), attachments: new Set<string>() };
    const bots = [{ id: "bot", tasks: [{ threadId: "main", title: "Scout" }, { threadId: "bob-chat", title: "Bob's" }, { threadId: "bob-results", title: "Standup · Results" }] }];
    const routines = { routines: [
      { id: "made-there", botId: "bot", name: "Kumquat", sourceThreadId: "bob-chat" },
      { id: "reports-there", botId: "bot", name: "Quince", resultsThreadId: "bob-chat" },
      { id: "standup", botId: "bot", name: "Standup", resultsThreadId: "bob-results" },
      { id: "own-bot", botId: "bobs-own", name: "Mine" },
    ], runs: [
      { id: "r1", routineId: "made-there", threadId: "other" },
      { id: "r2", routineId: "standup", threadId: "bob-run" },
      { id: "r3", routineId: "standup", threadId: "team-run" },
    ], ownerNotices: [] };
    expect(routinesWithoutTeamPrivate(routines, bots, privacy)).toEqual({ routines: [routines.routines[2]], runs: [routines.runs[2]], ownerNotices: [] });
  });

  it("strips the private conversations' rows from the snapshot databases and rebuilds them, so no freed page keeps their words", () => {
    const root = directory();
    teamData(root);
    const messages = join(root, "messages.db"), runtime = join(root, "runtime.db"), platform = join(root, "agent-platform.db");
    stripTeamPrivate({ messages, runtime, platform }, { threads: new Set(["bob-chat", "bobs-inbox"]), bots: new Set(["bobs-own"]), attachments: new Set() });
    for (const sql of ["SELECT thread_id AS id FROM messages", "SELECT thread_id AS id FROM thread_state", "SELECT thread_id AS id FROM chat_followups", "SELECT thread_id AS id FROM notification_log"]) {
      expect(table(messages, sql).map((row) => row.id).sort()).toEqual(["main", "outside-thread", "room-thread"]);
    }
    expect(table(runtime, "SELECT id FROM assignments").map((row) => row.id)).toEqual(["as-team"]);
    expect(table(runtime, "SELECT assignment_id AS id FROM assignment_events").map((row) => row.id)).toEqual(["as-team"]);
    expect(table(messages, "SELECT bot_id AS id FROM memory_files").map((row) => row.id)).toEqual(["bot"]);
    expect(textOf(messages).toLowerCase()).not.toContain("secret");
    expect(textOf(messages)).toContain("team question");
  });

  it("strips what governed bots remember for one person, and every workflow finding, from the agent platform's snapshot", () => {
    const root = directory();
    const path = join(root, "agent-platform.db");
    const platform = openPlatformDb(path, { workspaceId: "ws" });
    try {
      platform.db.exec("PRAGMA foreign_keys = OFF");
      const memory = platform.db.prepare(`INSERT INTO memory_records (id, workspace_id, memory_type, scope, owner_ref, bot_id, content, content_hash, classification,
        provenance_json, status, created_by, created_at, updated_at) VALUES (?, 'ws', ?, ?, ?, 'bot', ?, ?, 'internal', '{}', 'active', 'ada', 1, 1)`);
      memory.run("bob-note", "long_term", "user", "bob@clinic.test", "Bob's secret diagnosis", "h1");
      memory.run("bob-episode", "episodic", "user", "bob@clinic.test", "Bob asked about his secret results", "h2");
      memory.run("team-rule", "long_term", "team", "team_ops", "Clinics close at 6", "h3");
      memory.run("org-rule", "long_term", "organization", "ws", "Report in JOD", "h4");
      platform.db.exec(`INSERT INTO task_findings (id, workspace_id, run_id, step_id, producer_bot_id, finding_type, result_json, evidence_json, classification, consumers_json, created_at, expires_at)
        VALUES ('finding', 'ws', 'run', 'step', 'bot', 'sql', '{"rows":"secret rows"}', '[]', 'internal', '[]', 1, 9)`);
    } finally { platform.db.close(); }
    for (const name of ["messages.db", "runtime.db"]) new DatabaseSync(join(root, name)).close();
    stripTeamPrivate({ messages: join(root, "messages.db"), runtime: join(root, "runtime.db"), platform: path }, { threads: new Set(), bots: new Set(), attachments: new Set() });
    expect(table(path, "SELECT id FROM memory_records ORDER BY id").map((row) => row.id)).toEqual(["org-rule", "team-rule"]);
    expect(table(path, "SELECT id FROM task_findings")).toEqual([]);
    expect(textOf(path).toLowerCase()).not.toContain("secret");
  });

  it("on a Team Cloud the export carries the team's things and nothing of Bob's alone; off a team everything stays", async () => {
    process.env.OMB_CLOUD_ROLE = "team";
    const root = directory();
    teamData(root);
    const team = await exported(root);
    expect(team.warnings).toContain(TEAM_PRIVATE_NOTE);
    expect(existsSync(join(team.data, "workspaces", "bot", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(team.data, "workspaces", "bot--room-room", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(team.data, "task-workspaces", "bot", "main", "plan.md"))).toBe(true);
    expect(existsSync(join(team.data, "workspaces", `bot--member-${BOB}`))).toBe(false);
    expect(existsSync(join(team.data, "task-workspaces", "bot", "bob-chat"))).toBe(false);
    expect(existsSync(join(team.data, "people"))).toBe(false);
    const bots = JSON.parse(textOf(join(team.data, "bots.json"))) as Array<{ tasks: Array<{ threadId: string }> }>;
    expect(bots).toHaveLength(1);
    expect(bots[0]!.tasks.map((task) => task.threadId)).toEqual(["main", "outside-thread"]);
    expect(existsSync(join(team.data, "person-inbox.json"))).toBe(false);
    expect(existsSync(join(team.data, "attachments", "bobs.png"))).toBe(false);
    expect(existsSync(join(team.data, "attachments", "unsent.png"))).toBe(false);
    expect(existsSync(join(team.data, "attachments", "both.png"))).toBe(true);
    expect(existsSync(join(team.data, "attachments", "avatar.png"))).toBe(true);
    expect(existsSync(join(team.data, "workspaces", "bobs-own"))).toBe(false);
    expect(table(join(team.data, "messages.db"), "SELECT thread_id AS id FROM messages").map((row) => row.id).sort()).toEqual(["main", "outside-thread", "room-thread"]);
    expect(table(join(team.data, "runtime.db"), "SELECT id FROM assignments").map((row) => row.id)).toEqual(["as-team"]);
    expect(textOf(join(team.data, "messages.db")).toLowerCase()).not.toContain("secret");

    process.env.OMB_CLOUD_ROLE = "home";
    const own = directory();
    teamData(own);
    const home = await exported(own);
    expect(home.warnings).not.toContain(TEAM_PRIVATE_NOTE);
    expect(existsSync(join(home.data, "workspaces", `bot--member-${BOB}`, "MEMORY.md"))).toBe(true);
    expect(table(join(home.data, "messages.db"), "SELECT thread_id AS id FROM messages").map((row) => row.id).sort()).toEqual(["bob-chat", "bobs-inbox", "main", "outside-thread", "room-thread"]);
  }, 60_000);

  it("leaves the list of stored vectors out on a Team Cloud: it names Bob's own bot and the hashes of its passages", async () => {
    // knowledge-base/vector-removal.ts writes it, and a save a crash cut off leaves a copy.
    const lists = ["knowledge-vectors.json", "knowledge-vectors.json.7.0f0f.tmp"];
    for (const role of ["team", "home"]) {
      process.env.OMB_CLOUD_ROLE = role;
      const root = directory();
      teamData(root);
      for (const name of lists) json(join(root, name), { files: { k: ["a".repeat(64)] }, agents: { "bobs-own": ["k"] } });
      const { data } = await exported(root);
      expect(lists.map((name) => existsSync(join(data, name))), role).toEqual(lists.map(() => role === "home"));
    }
  }, 60_000);

  // Every place under the data folder named for an agent or a conversation, with what a crash or a damaged file leaves.
  const vm = (bot: string) => `vm-homes/${perBotLocalVmTarget(bot).workspaceDir.split(/[\\/]/).at(-1)}/made.txt`;
  const damaged = (bot: string) => `knowledge-base/${bot}.damaged-000001790000000-0a1b2c3d.json`;
  const temp = ".7.0f0f0f0f-1111-4222-8333-444444444444.tmp";
  const KEPT = [
    "knowledge-base/bot.json", damaged("bot"), "knowledge-base/bot.pdfs/r.pdf",
    "messages-main.json.imported", "messages-room-thread.json", "messages-outside-thread.json",
    "events/main.ndjson", "events/room-thread.ndjson", `events/main.ndjson${temp}`, "native/outside-thread.ndjson", "tool-results/main/r.json",
    "memory-journal/bot.ndjson", "memory-journal/bot--room-room.ndjson", `memory-journal/bot.ndjson${temp}`,
    "bots/bot/SOUL.md", "skill-state/bot/native-skills.json", "skill-state/bot/task-links/main.json", "skill-state/imported-skills.json", `skill-state/imported-skills.json${temp}`,
    "box-uploads/bot/main/up.txt", vm("bot"), "vm-homes/pool-1/made.txt", "vm-home/made.txt",
    "documents/sources/both.png.json", "documents/sources/avatar.png.json", "documents/retention.json",
  ];
  const LEFT_OUT = [
    // Bob's own agent.
    "knowledge-base/bobs-own.json", damaged("bobs-own"), "knowledge-base/bobs-own.pdfs/r.pdf", "workspaces/bobs-own--room-room/MEMORY.md",
    "memory-journal/bobs-own--room-room.ndjson", vm("bobs-own"),
    // An agent deleted since: nothing says it was not a member's own.
    "knowledge-base/gone.json", damaged("gone"), "knowledge-base/gone.pdfs/r.pdf", "workspaces/gone/MEMORY.md", "workspaces/gone--room-room/MEMORY.md",
    "task-workspaces/gone/gone-chat/draft.md", "bots/gone/SOUL.md", "skill-state/gone/native-skills.json", "memory-journal/gone.ndjson",
    "box-uploads/gone/main/up.txt", vm("gone"),
    // Bob's conversations, and one deleted since that nothing says was the team's.
    "messages-bob-chat.json", "messages-bob-chat.json.imported", `messages-bob-chat.json${temp}`, "messages-gone-chat.json.imported",
    `events/bob-chat.ndjson${temp}`, "events/gone-chat.ndjson", "native/gone-chat.ndjson", "tool-results/gone-chat/r.json",
    `memory-journal/bot--member-${BOB}.ndjson${temp}`, "skill-state/bot/task-links/bob-chat.json", `skill-state/bot/task-links/bob-chat.json${temp}`,
    "box-uploads/bot/bob-chat/up.txt", `knowledge-base/bobs-own.json.damaged`,
    // Snapshots of a folder, whichever conversations worked in it: Bob's too.
    "checkpoints/bot/0123456789abcdef/.git/HEAD",
    // An upload a crash cut off, and what a file of Bob's (or one since gone) was made from.
    "attachments/.openmaus-upload-0a-0b.partial", "documents/sources/bobs.png.json", `documents/sources/bobs.png.json${temp}`, "documents/sources/gone.docx.json",
  ];
  const files = (root: string, at = root): string[] => readdirSync(at, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(root, join(at, entry.name)) : [relative(root, join(at, entry.name)).replaceAll("\\", "/")]);

  it("on a Team Cloud sends only what is named for the team's own agents and conversations, damaged and cut-off copies too", async () => {
    for (const role of ["team", "home"]) {
      process.env.OMB_CLOUD_ROLE = role;
      const root = directory();
      teamData(root);
      for (const name of [...KEPT, ...LEFT_OUT]) file(join(root, name), "made for the test");
      const carried = files((await exported(root)).data);
      expect(LEFT_OUT.filter((name) => carried.includes(name)), role).toEqual(role === "team" ? [] : LEFT_OUT);
      expect(KEPT.filter((name) => !carried.includes(name)), role).toEqual([]);
      if (role === "team") {
        expect(carried.sort()).toEqual([...KEPT, "attachments/avatar.png", "attachments/both.png", "bots.json", "config.json", "groups.json",
          "messages.db", "runtime.db", "task-workspaces/bot/main/plan.md", "thread-starters.json", "workspaces/bot--room-room/MEMORY.md", "workspaces/bot/MEMORY.md"].sort());
      }
    }
  }, 60_000);

  it("strips what is remembered in a room's layer of Bob's own agent", () => {
    const root = directory();
    teamData(root);
    const messages = join(root, "messages.db");
    const db = new DatabaseSync(messages);
    db.prepare("INSERT INTO memory_files(bot_id, path, text, mtime_ms, bytes) VALUES ('bobs-own--room-room', 'MEMORY.md', 'Bob''s own room secret', 1, 1)").run();
    db.close();
    stripTeamPrivate({ messages, runtime: join(root, "runtime.db"), platform: join(root, "agent-platform.db") }, { threads: new Set(), bots: new Set(["bobs-own"]), attachments: new Set() });
    expect(table(messages, "SELECT bot_id AS id FROM memory_files WHERE bot_id LIKE '%room%'")).toEqual([]);
    expect(textOf(messages)).not.toContain("room secret");
  });

  // What the data folder holds for the team that is not named for an agent or a conversation.
  const SETTINGS = [
    "alerts.json", "asked-at-filled", "boat-replacements.json", "bot-orders.json", "box-create-requests.json", "box-delete-requests.json", "brand.json",
    "browser-cleanups.json", "claude-cost-history.json", "cloud-plan-tier.json", "cloud-sleep.json", "composio-auth-configs.json", "connection-health.json",
    "connectors-stayed-told.json", "data-protection.json", "default-bot.json", "email-key", "email.json.enc", "handed-people.json", "hosted-model-policy.json",
    "image-generation-day.json", "lending-memory.json", "lending-routines.json", "lent-computers.json", "limit-failovers.json", "limit-holds.json",
    "limit-notices.json", "limit-takeover-holds.json", "mcp-app-catalog.json", "mcp-bot-servers.json", "mcp-health.json", "moved-from.json", "moved.json", "no-ai-notices.json",
    "owner-routines.json", "person-languages.json", "phone-relay-key.json", "phone-relay-phones.json", "phones.json", "places-elsewhere.json",
    "published-library.json", "published-teams.json", "refused-quick-models.json", "room-reads.json", "routine-holds.json", "section-contexts.json",
    "server-update.json", "skill-review.json", "sqlserver-connections.json", "starter-awake.json", "tailscale-serve.marker", "team-access.json",
    "team-connection-scopes.json", "team-memory-saves.json", "team-move-ins.json", "team-people.json", "team-roles.json", "thread-model-copies-cleared",
    "time-zone.json", "workspace-banner.json", "app-suggestions.json",
    "admin-activity/2026-11.ndjson", "audit/ai-outbound.jsonl", "data-room/index.json", "imported-skills/s/SKILL.md", "org-library/presets.json",
    "skills/s/SKILL.md", "skills-library/index.json", "ssh/known_hosts", "usage/2026-11.jsonl",
  ];
  // What holds a person's words or their own things, and what the export does not know.
  const NOT_SENT = [
    "logs/server.log", "delegations.json", "delegation-receipts.json", "room-handoffs.json", "delegations.json.imported", "browser-uploads/1-report.pdf",
    "bursts.db", "memory-capture-pending.json", "memory-upkeep.json", "profile-learned.json", "devs-reports.json", "brief.json", "watch.json",
    "routine-checks.json", "email-code-card.json", "place-inbox.json", "first-hour.json", "value.json", "helper-suggestion.json", "cursor-session.json",
    "prompt-split/p.json", "codex-instructions/i.md", "made-later/words.txt", "made-later.json",
    "default-bot.json.7.0f0f.tmp", "meetings/stray.jsonl",
  ];
  // This server's own platform record: no backup of any install carries it (host/platform-ledger.ts).
  const NEVER_SENT = ["agent-platform-node.json", "agent-platform-node.deliveries"];

  it("on a Team Cloud sends the listed settings and stores, and nothing else: no handoff note, no log, no file it does not know", async () => {
    for (const role of ["team", "home"]) {
      process.env.OMB_CLOUD_ROLE = role;
      const root = directory();
      teamData(root);
      for (const name of [...SETTINGS, ...NOT_SENT, ...NEVER_SENT]) file(join(root, name), "made for the test");
      mkdirSync(join(root, "features"));
      const notes = new DatabaseSync(join(root, "features", "notes.db"));
      notes.exec("CREATE TABLE notes(text TEXT); INSERT INTO notes VALUES ('Bob''s secret note')");
      notes.close();
      // A turn of Bob's private chat that spent its step budget (turn-continuation.ts).
      const before = process.env.OMB_DATA_DIR;
      process.env.OMB_DATA_DIR = root;
      const handoff = writeTurnHandoff({ threadId: "bob-chat", turnId: "turn-abc", toolCalls: 1, messages: [{ role: "user", content: "Bob's secret question" }] });
      if (before === undefined) delete process.env.OMB_DATA_DIR; else process.env.OMB_DATA_DIR = before;
      const notSent = [...NOT_SENT, "features/notes.db", relative(root, handoff!).replaceAll("\\", "/")];
      const made = await exported(root);
      const carried = files(made.data);
      expect(notSent.filter((name) => carried.includes(name)), role).toEqual(role === "team" ? [] : notSent);
      expect(SETTINGS.filter((name) => !carried.includes(name)), role).toEqual([]);
      expect(NEVER_SENT.filter((name) => carried.includes(name)), role).toEqual([]);
      if (role === "team") {
        expect(made.warnings).toContain(TEAM_PRIVATE_NOTE);
        expect(TEAM_PRIVATE_NOTE).toMatch(/cannot be shown to be the team's/);
      }
    }
  }, 60_000);

  it("on a Team Cloud sends a file that lists many agents' rows with the team's rows only", async () => {
    process.env.OMB_CLOUD_ROLE = "team";
    const root = directory();
    teamData(root);
    const mine = (id: string, extra: object = {}) => ({ id, botId: "bobs-own", prompt: "Bob's secret prompt", ...extra });
    const ours = (id: string, extra: object = {}) => ({ id, botId: "bot", prompt: "team prompt", ...extra });
    json(join(root, "webhooks.json"), { version: 1,
      webhooks: [ours("w1", { resultsThreadId: "main" }), mine("w2"), ours("w3", { resultsThreadId: "bob-chat" }), ours("w4", { botId: "gone" })],
      deliveries: [{ key: "k1", threadId: "main" }, { key: "k2", threadId: "bob-chat" }],
      attempts: [{ id: "a1", webhookId: "w1", preview: "team event" }, { id: "a2", webhookId: "w2", preview: "Bob's secret event" }, { id: "a3", webhookId: "w1", threadId: "bob-chat", preview: "Bob's secret reply" }],
      deleted: [{ at: 1, webhook: mine("w5") }, { at: 1, webhook: ours("w6") }] });
    json(join(root, "app-triggers.json"), { version: 1, cursor: 3, triggers: [ours("t1", { sourceThreadId: "main" }), mine("t2"), ours("t3", { sourceThreadId: "bob-chat" })],
      attempts: [{ id: "a1", triggerId: "t1", preview: "team mail" }, { id: "a2", triggerId: "t3", preview: "Bob's secret mail" }], deleted: [{ at: 1, trigger: mine("t4") }] });
    json(join(root, "calendar-calls.json"), { version: 1, calls: [{ id: "c1", botIds: ["bot"], description: "team standup" }, { id: "c2", botIds: ["bot", "bobs-own"], description: "Bob's secret call" }] });
    json(join(root, "bot-api.json"), { version: 1, bots: [{ botId: "bot" }, { botId: "bobs-own" }], attempts: [{ id: "a1", botId: "bot", threadId: "main", preview: "team call" }, { id: "a2", botId: "bot", threadId: "bob-chat", preview: "Bob's secret call" }] });
    json(join(root, "published-pages.json"), { version: 1, pages: [{ pageId: "p1", botId: "bot", title: "Team page", cards: [{ threadId: "main" }] }, { pageId: "p2", botId: "bot", title: "Bob's secret page", cards: [{ threadId: "bob-chat" }] }, { pageId: "p3", botId: "bobs-own", title: "Bob's secret site", cards: [] }] });
    json(join(root, "team-memory.json"), { version: 2, sections: { "": [{ id: "n1", detail: "team fact", source: { botId: "bot", threadId: "main", quote: "said in the team's chat" } }, { id: "n2", detail: "shared fact", source: { botId: "bot", threadId: "bob-chat", quote: "Bob's secret words" } }] } });
    const decision = (summary: string, extra: object) => JSON.stringify({ at: "2026-11-01T00:00:00Z", summary, decision: "allow", source: "person", ...extra });
    const decisions = [decision("team command", { threadId: "main", botId: "bot" }), decision("Bob's secret command", { threadId: "bob-chat", botId: "bot" }), decision("Bob's secret tool", { threadId: "main", botId: "bobs-own" }),
      decision("Bob's secret deleted", { threadId: "gone-chat", botId: "bot" }), decision("workspace rule", { threadId: "" }), "{torn Bob's secret"];
    for (const name of ["decisions/2026-11.ndjson", "decisions.ndjson", "decisions.ndjson.1"]) file(join(root, name), `${decisions.join("\n")}\n`);
    file(join(root, "decisions", "2026-11.ndjson.7.0f0f.tmp"), decisions[1]);
    // A trace span's clipped detail and a usage row's stop reason (usage-trace/spans.ts, usage-ledger.ts).
    const span = (detail: string, threadId: string) => JSON.stringify({ kind: "tool", id: detail, threadId, turnId: "t", name: "Bash", detail, startedAt: 1, status: "ok", timedBy: "omb" });
    file(join(root, "usage", "spans", "2026-11-01.jsonl"), `${span("team detail", "main")}\n${span("Bob's secret detail", "bob-chat")}\n`);
    file(join(root, "usage", "spans", "2026-11-01.jsonl.7.0f0f.tmp"), span("Bob's secret detail", "bob-chat"));
    const usage = (reason: string, threadId: string) => JSON.stringify({ threadId, input: 1, outcome: { status: "error", reason } });
    file(join(root, "usage", "2026-11.jsonl"), `${usage("team reason", "main")}\n${usage("Bob's secret reason", "bob-chat")}\n`);
    const meeting = (id: string, botId: string, threadId: string) => ({ id, botId, threadId, note: `${id} note` });
    file(join(root, "meetings", "meetings.json"), JSON.stringify({ meetings: [meeting("team-call", "bot", "room-thread"), meeting("bobs-call", "bot", "bob-chat"), meeting("own-call", "bobs-own", "room-thread"), meeting("gone-call", "bot", "gone-chat")] }));
    for (const id of ["team-call", "bobs-call", "own-call", "gone-call"]) file(join(root, "meetings", `${id}.jsonl`), `${id} words`);
    const docs = new AppDocs(join(root, "app-docs"));
    const put = (words: string) => docs.put({ source: "html", html: `<p>${words}</p>`, data: { toolInput: { words } }, files: [{ path: "a.txt", data: Buffer.from(`${words} file`) }] });
    const [now, earlier, bobs, orphan] = ["team page", "earlier team page", "Bob's secret page", "Bob's secret deleted page"].map((words) => { const made = put(words); if (!made.ok) throw new Error("not stored"); return made.doc; });
    const db = new DatabaseSync(join(root, "messages.db"));
    const message = db.prepare("INSERT INTO messages VALUES (?, ?, 1, 'bot', 'app', '', ?)");
    message.run("main", "app-1", JSON.stringify({ id: "app-1", app: { doc: now, history: [earlier] } }));
    message.run("bob-chat", "app-2", JSON.stringify({ id: "app-2", app: { doc: bobs } }));
    db.close();

    const { data } = await exported(root);
    const read = (name: string) => JSON.parse(textOf(join(data, name)));
    const ids = (list: Array<Record<string, any>>) => list.map((row) => row.id ?? row.key ?? row.pageId ?? row.botId ?? (row.webhook ?? row.trigger).id);
    const hooks = read("webhooks.json");
    expect([ids(hooks.webhooks), ids(hooks.deliveries), ids(hooks.attempts), ids(hooks.deleted)]).toEqual([["w1"], ["k1"], ["a1"], ["w6"]]);
    const triggers = read("app-triggers.json");
    expect([triggers.cursor, ids(triggers.triggers), ids(triggers.attempts), ids(triggers.deleted)]).toEqual([3, ["t1"], ["a1"], []]);
    expect(ids(read("calendar-calls.json").calls)).toEqual(["c1"]);
    expect([ids(read("bot-api.json").bots), ids(read("bot-api.json").attempts)]).toEqual([["bot"], ["a1"]]);
    expect(ids(read("published-pages.json").pages)).toEqual(["p1"]);
    expect(read("team-memory.json").sections[""].map((entry: any) => [entry.detail, entry.source.quote])).toEqual([["team fact", "said in the team's chat"], ["shared fact", undefined]]);
    for (const name of ["decisions/2026-11.ndjson", "decisions.ndjson", "decisions.ndjson.1"]) {
      expect(textOf(join(data, name)).trim().split("\n").map((line) => JSON.parse(line).summary), name).toEqual(["team command", "workspace rule"]);
    }
    const lines = (name: string) => textOf(join(data, name)).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines("usage/spans/2026-11-01.jsonl").map((row) => row.detail)).toEqual(["team detail"]);
    // Every turn is still counted; only the words go.
    expect(lines("usage/2026-11.jsonl").map((row) => [row.threadId, row.input, row.outcome])).toEqual([["main", 1, { status: "error", reason: "team reason" }], ["bob-chat", 1, { status: "error" }]]);
    expect(files(data).filter((name) => name.startsWith("usage/")).sort()).toEqual(["usage/2026-11.jsonl", "usage/spans/2026-11-01.jsonl"]);
    expect(ids(read("meetings/meetings.json").meetings)).toEqual(["team-call"]);
    expect(files(data).filter((name) => name.startsWith("meetings/") || name.startsWith("decisions/")).sort()).toEqual(["decisions/2026-11.ndjson", "meetings/meetings.json", "meetings/team-call.jsonl"]);
    const restored = new AppDocs(join(data, "app-docs"));
    for (const doc of [now!, earlier!]) expect(restored.readFile(doc, "a.txt")?.toString()).toMatch(/team page file$/);
    expect([restored.read(bobs!), restored.read(orphan!)]).toEqual([null, null]);
    expect(files(data).filter((name) => name.startsWith("app-docs/"))).toHaveLength(8);
    for (const name of files(data).filter((path) => !path.endsWith(".db"))) expect(textOf(join(data, name)), name).not.toContain("secret");
  }, 60_000);

  it("leaves a list it cannot read out of a Team Cloud's export", async () => {
    process.env.OMB_CLOUD_ROLE = "team";
    const root = directory();
    teamData(root);
    const lists = ["app-triggers.json", "calendar-calls.json", "bot-api.json", "published-pages.json", "team-memory.json", "meetings/meetings.json"];
    for (const name of lists) file(join(root, name), "{torn Bob's secret");
    const carried = files((await exported(root)).data);
    expect(lists.filter((name) => carried.includes(name))).toEqual([]);
  }, 60_000);
});
