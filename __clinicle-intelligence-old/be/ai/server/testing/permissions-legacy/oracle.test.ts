// T1 (SPEC §D-4): the frozen oracle equals the live code on the whole grid, at the commit it was copied from. The actors
// are checked against a real people host first, so the facts the oracle reads are today's. Later steps change the live
// code by design, so the comparison with it runs only on request (OMB_ORACLE_LIVE=1, at roles/phase0-base); every run
// checks that the copies are still the ones that comparison passed on, by their recorded hash.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { APPROVAL_MODES, type ApprovalMode } from "../../../shared/approval-mode.ts";
import { HEAD_APPROVAL_MODES as LIVE_HEAD_APPROVAL_MODES, HEAD_BOT_FIELDS as LIVE_HEAD_BOT_FIELDS } from "../../head-bots.ts";
import { createPeopleHost, type ConfigChange, type ConfigNow, type PeopleHost } from "../../host/people-host.ts";
import * as liveRules from "../../people-rules.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type PersonRole, type PersonStatus } from "../../people-store.ts";
import { PLATFORM_ROUTES as LIVE_PLATFORM_ALLOW, platformRoute } from "../../permissions/platform.ts";
import * as live from "../../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../../sessions.ts";
import { createTeamRoles } from "../../team-roles.ts";
import { removeTempDir } from "../cleanup.ts";
import { ACTORS, CONTEXTS, GRID_BOTS, type GridActor } from "./actors.ts";
import * as caps from "./caps.ts";
import { OWNER_SITES } from "./owner-sites.ts";
import * as frozenRules from "./people-rules.ts";
import { routeSamples } from "./route-samples.ts";
import * as frozen from "./scope.ts";

/** Compare with the live code: only at roles/phase0-base, where the copies were taken. */
const LIVE = process.env.OMB_ORACLE_LIVE === "1";
const liveDescribe = describe.runIf(LIVE);

/** sha256 of each frozen file, recorded when the live comparison last passed at roles/phase0-base. */
const FROZEN: Readonly<Record<string, string>> = {
  "actors.ts": "61b24c2b8d5900401ef65ef4887925e1c3dfc5dfdf0ebfce03d6d110da0b7152",
  "caps.ts": "aa9962814b6463a2230a0716e805f77bf38049c24cb6335febf4bad9b9052c78",
  "owner-sites.ts": "2f5905a01f984cae8b4f4170dc97f5384609a795b571fd583e7c6cb71369f2a6",
  "people-base.ts": "3973f45d70af0148315d49b7c013d04e8ca4ba6fa66c8ceb1c400789a861bc3b",
  "people-rules.ts": "24a7a32c3d0c67c740f19825fba5f14ad12399d153b9471a019e0af6ba3ef4b5",
  "scope.ts": "5d90e65a82fc2a026c1a838e43e25a814492a703dd23ff19326b5483af65cf70",
};

describe("the frozen copies", () => {
  it("are the ones the live comparison passed on", () => {
    const hashOf = (file: string) => createHash("sha256").update(readFileSync(new URL(file, import.meta.url), "utf8").replaceAll("\r\n", "\n")).digest("hex");
    expect(Object.fromEntries(Object.keys(FROZEN).map((file) => [file, hashOf(file)]))).toEqual(FROZEN);
  });
});

const CLI_TOKEN = "cli-owner-token-for-the-oracle-test";
interface Clinic { people: PeopleStore; shared: PeopleHost; unshared: PeopleHost; ids: Map<string, string> }

let dir: string;
let ceiling: ApprovalMode = "auto";
const clinics = new Map<boolean, Clinic>();
const samples = routeSamples();

function makeClinic(ownerSet: boolean): Clinic {
  const home = join(dir, ownerSet ? "owned" : "ownerless");
  mkdirSync(home);
  const people = createPeopleStore(join(home, PEOPLE_FILE), { now: () => 1_000 });
  const ids = new Map<string, string>();
  for (const actor of ACTORS) {
    if (!actor.person || ids.has(actor.person.email) || (actor.person.appRole === "owner" && !ownerSet)) continue;
    ids.set(actor.person.email, people.create({ email: actor.person.email, role: actor.person.appRole }).id);
  }
  const roles = createTeamRoles(home);
  roles.set("Ops", { members: ["nurse@clinic.example"], managers: ["head@clinic.example"], access: "chat" });
  roles.set("Finance", { members: ["clerk@clinic.example"], managers: [], access: "chat" });
  const host = (excluded: boolean) => createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => excluded, roles: () => roles,
    approval: () => ({ approvalDefault: "ask", approvalCeiling: ceiling }), bot: (botId) => GRID_BOTS[botId],
  });
  return { people, shared: host(false), unshared: host(true), ids };
}

const clinicOf = (actor: GridActor) => clinics.get(actor.ownerSet)!;

function sessionOf(actor: GridActor): SessionRecord {
  const id = clinicOf(actor).ids.get(actor.person?.email ?? "") ?? "u_gone000000000000";
  return {
    id: `s-${ACTORS.indexOf(actor)}`, tokenHash: "0".repeat(64), label: actor.name, scopes: [...actor.scopes], createdAt: 0, lastSeenAt: 0, expiresAt: Number.MAX_SAFE_INTEGER,
    ...(actor.credential === "person" ? { userId: `${PERSON_SESSION_PREFIX}${id}`, ...(actor.person ? { email: actor.person.email } : {}) } : {}),
    ...(actor.credential === "script" ? { token: true as const } : {}),
    ...(actor.credential === "move-in" ? { moveIn: "x0" } : {}),
  };
}

function authOf(actor: GridActor): live.RequestAuth {
  if (actor.credential === "loopback" || actor.credential === "cli") return { kind: "loopback", scopes: ["admin", "client"] };
  if (actor.credential === "service") return { kind: "loopback", scopes: ["client"], trust: "service" };
  return { kind: "session", session: sessionOf(actor), via: "bearer", scopes: actor.scopes };
}

/** The live actor with each person id written as the person's email, as the grid writes it. */
function emailIds(actor: liveRules.Actor, clinic: Clinic): liveRules.Actor {
  if (!("id" in actor) || actor.id === null) return actor;
  const email = [...clinic.ids].find(([, id]) => id === actor.id)?.[0];
  return { ...actor, id: email ?? actor.id };
}

beforeAll(() => {
  if (!LIVE) return;
  dir = mkdtempSync(join(tmpdir(), "omb-permissions-oracle-"));
  clinics.set(true, makeClinic(true));
  clinics.set(false, makeClinic(false));
});
afterAll(async () => {
  if (!LIVE) return;
  for (const clinic of clinics.values()) clinic.people.close();
  await removeTempDir(dir);
});

describe("the bot grid", () => {
  it("puts a locked bot in the locked department's actor's department, and in no other actor's", () => {
    const locked = Object.values(GRID_BOTS).filter((bot) => bot.locked).map((bot) => bot.section);
    const lockedActor = ACTORS.find((actor) => actor.name === "staff in a locked department")!;
    expect(locked).toEqual(lockedActor.person!.departments);
    for (const actor of ACTORS) if (actor !== lockedActor) expect(actor.person?.departments.filter((one) => locked.includes(one)) ?? [], actor.name).toEqual([]);
  });
});

liveDescribe("the actor grid", () => {
  it("is what a people host makes of each actor today", () => {
    for (const actor of ACTORS) {
      const clinic = clinicOf(actor);
      expect(clinic.shared.clinicShared(), actor.name).toBe(true);
      const auth = authOf(actor);
      expect([actor.name, clinic.shared.roleOf(auth), clinic.shared.ownerAuthority(auth)]).toEqual([actor.name, actor.role, actor.ownerAuthority]);
      // `openmausbot people` is the people rules' `cli`; its HTTP calls are the machine's owner.
      expect([actor.name, emailIds(clinic.shared.actorFor(auth), clinic)]).toEqual([actor.name, actor.credential === "cli" ? { kind: "local" } : actor.actor]);
      if (actor.person) {
        expect([actor.name, scopesOf(actor.person.appRole)]).toEqual([actor.name, actor.scopes]);
        expect([actor.name, clinic.shared.headDepartments(auth)]).toEqual([actor.name, actor.person.heads]);
      }
    }
  });
});

liveDescribe("the route rules", () => {
  const rows = (rules: ReadonlyArray<{ methods: readonly string[]; path: RegExp; feature?: string }>) =>
    rules.map((rule) => ({ methods: rule.methods, source: rule.path.source, flags: rule.path.flags, feature: rule.feature }));

  it("are today's allow-lists, rule for rule", () => {
    expect(rows(frozen.CLIENT_ALLOW)).toEqual(rows(live.CLIENT_ALLOW));
    expect(rows(frozen.SERVICE_ALLOW)).toEqual(rows(live.SERVICE_ALLOW));
    expect(rows(frozen.PLATFORM_ALLOW)).toEqual(rows(LIVE_PLATFORM_ALLOW));
  });

  it("answer every sample as requiredScope, serviceAllowed and platformAllowed do", () => {
    // Since SPEC-P34 P3-1 the live list is PLATFORM_ROUTES (permissions/platform.ts), which adds routes by design.
    const livePlatformAllowed = (method: string, path: string) => platformRoute(method, path) !== null;
    const differ: string[] = [];
    for (const { method, path } of samples) {
      for (const { features } of CONTEXTS) {
        if (frozen.requiredScope(method, path, features) !== live.requiredScope(method, path, features)) differ.push(`requiredScope ${method} ${path} ${JSON.stringify(features)}`);
      }
      if (frozen.serviceAllowed(method, path) !== live.serviceAllowed(method, path)) differ.push(`serviceAllowed ${method} ${path}`);
      if (frozen.platformAllowed(method, path) !== livePlatformAllowed(method, path)) differ.push(`platformAllowed ${method} ${path}`);
    }
    expect(differ).toEqual([]);
  });
});

liveDescribe("legacyGate", () => {
  const tokens = new Map(ACTORS.map((actor, index) => [`omb_sess_oracle${index}`, actor]));
  const registry = {
    authenticate: (token: string) => {
      const actor = tokens.get(token);
      return actor ? sessionOf(actor) : null;
    },
    redeemStreamTicket: () => null,
    renew: () => undefined,
    leftTeam: () => false,
  } as unknown as SessionRegistry;

  function liveGate(actor: GridActor, method: string, path: string, context: (typeof CONTEXTS)[number]): frozen.LegacyDecision {
    const token = [...tokens].find(([, one]) => one === actor)![0];
    const headers: Record<string, string> = { host: "127.0.0.1:8799" };
    if (actor.credential === "cli") headers["x-openmausbot-cli-owner"] = CLI_TOKEN;
    else if (!["loopback", "service"].includes(actor.credential)) headers.authorization = `Bearer ${token}`;
    const req = { method, url: path, headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    const host = clinicOf(actor).shared;
    const { auth, ...refusal } = live.resolveRequestAuth(req, {
      sessions: registry, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
      features: context.features, loopbackTrust: ["service", "cli"].includes(actor.credential) ? "service" : "owner", clinic: context.clinicShared,
      cliOwnerToken: CLI_TOKEN, restricted: (session, m, p) => host.platformRefusal(session, m, p),
    });
    return auth ? { allow: true, scopes: auth.scopes } : { allow: false, ...refusal } as frozen.LegacyDecision;
  }

  it("answers every sample, actor and context as resolveRequestAuth does", () => {
    const differ: string[] = [];
    for (const actor of ACTORS) {
      for (const context of CONTEXTS) {
        for (const { method, path } of samples) {
          const want = liveGate(actor, method, path, context);
          const got = frozen.legacyGate(actor, method, path, context);
          if (JSON.stringify(got) !== JSON.stringify(want)) differ.push(`${actor.name} ${method} ${path} ${JSON.stringify(context)}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
        }
      }
    }
    expect(differ.slice(0, 20)).toEqual([]);
  });
});

liveDescribe("the people rules", () => {
  const ROLES: PersonRole[] = ["platform", "owner", "admin", "staff"];
  const STATUSES: PersonStatus[] = ["active", "disabled"];
  const actors = ACTORS.map((actor) => actor.actor);
  const ids = [...new Set(ACTORS.flatMap((actor) => (actor.person ? [actor.person.email] : []))), "other@clinic.example"];
  const targets = ids.flatMap((id) => ROLES.flatMap((role) => STATUSES.map((status) => ({ id, role, status }))));
  const changes = [{}, { name: "New name" }, ...ROLES.map((role) => ({ role })), ...STATUSES.map((status) => ({ status })), { role: "staff" as const, status: "disabled" as const }];
  const contexts = [true, false].flatMap((ownerSet) => [0, 1, 2].map((activeAdmins) => ({ ownerSet, activeAdmins })));
  const departments = [[], ["Ops"], ["Finance"], ["Ops", "Finance"]];

  it("answer every actor, target, change and context as people-rules.ts does", () => {
    const differ: string[] = [];
    const same = (what: string, got: unknown, want: unknown) => {
      if (JSON.stringify(got) !== JSON.stringify(want)) differ.push(`${what}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    };
    for (const actor of actors) {
      const who = JSON.stringify(actor);
      for (const role of ROLES) for (const named of departments) same(`create ${who} ${role} ${named}`, frozenRules.createRefusal(actor, role, named), liveRules.createRefusal(actor, role, named));
      for (const target of targets) {
        const at = `${who} ${JSON.stringify(target)}`;
        for (const change of changes) for (const context of contexts) {
          same(`change ${at} ${JSON.stringify(change)} ${JSON.stringify(context)}`, frozenRules.changeRefusal(actor, target, change, context), liveRules.changeRefusal(actor, target, change, context));
        }
        same(`reset ${at}`, frozenRules.resetRefusal(actor, target), liveRules.resetRefusal(actor, target));
        for (const ownerSet of [true, false]) same(`transfer ${at} ${ownerSet}`, frozenRules.transferRefusal(actor, target, { ownerSet }), liveRules.transferRefusal(actor, target, { ownerSet }));
        same(`assign ${at}`, frozenRules.assignRefusal(actor, target), liveRules.assignRefusal(actor, target));
      }
    }
    expect(differ.slice(0, 20)).toEqual([]);
  });
});

liveDescribe("the capability checks", () => {
  const headsOf = (actor: GridActor, botId: string | null) =>
    caps.headsBot({ email: actor.person?.email, heads: actor.person?.heads ?? [] }, botId === null ? null : GRID_BOTS[botId]);

  it("headsBot: every actor and bot, as people-host answers", () => {
    const differ: string[] = [];
    for (const actor of ACTORS) {
      for (const botId of [...Object.keys(GRID_BOTS), "no-such-bot", null]) {
        const [got, want] = [headsOf(actor, botId), clinicOf(actor).shared.headsBot(authOf(actor), botId)];
        if (got !== want) differ.push(`${actor.name} ${botId}: ${got} != ${want}`);
      }
    }
    expect(differ).toEqual([]);
    expect(ACTORS.filter((actor) => headsOf(actor, "ops-bot")).map((actor) => actor.name)).toEqual(["head of Ops"]);
  });

  it("approvalCap: every actor, bot, ceiling, shared or not, as people-host answers", () => {
    const differ: string[] = [];
    for (const actor of ACTORS) {
      const auth = authOf(actor);
      for (const host of [clinicOf(actor).shared, clinicOf(actor).unshared]) {
        for (const botId of [...Object.keys(GRID_BOTS), null]) {
          for (const mode of APPROVAL_MODES) {
            ceiling = mode;
            const facts = { clinicShared: host.clinicShared(), role: host.roleOf(auth), headsBot: headsOf(actor, botId) };
            const [got, want] = [caps.approvalCap(facts, mode), host.approvalCap(auth, botId)];
            if (got !== want) differ.push(`${actor.name} ${botId} ${mode} shared=${facts.clinicShared}: ${got} != ${want}`);
          }
        }
      }
    }
    ceiling = "auto";
    expect(differ).toEqual([]);
  });

  it("configOwnerOnly: every patch is owner-only exactly when configRefusal refuses it owner_only", () => {
    const patches: ConfigChange[] = [
      {}, { clinic: {} }, { clinic: { approvalDefault: "ask" } }, { clinic: { approvalDefault: "edits" } }, { clinic: { approvalCeiling: "auto" } },
      { clinic: { approvalCeiling: "full" } }, { clinic: { approvalDefault: null } }, { decisions: { retentionDays: 30 } }, { decisions: { retentionDays: 31 } },
      { threads: { maxConcurrentPerBot: 3 } }, { threads: { eventLogRetentionDays: 7 } }, { threads: { eventLogRetentionDays: null } },
      { threads: { eventLogMaxBytes: 1_000 } }, { threads: { eventLogMaxBytes: 2_000 } }, { signIn: { admins: ["A@clinic.example"] } },
      { signIn: { admins: [] } }, { signIn: { admins: ["a@clinic.example", "b@clinic.example"] } }, { signIn: { members: ["c@clinic.example"] } },
    ];
    const currents: ConfigNow[] = [{}, {
      clinic: { approvalDefault: "ask", approvalCeiling: "auto" }, decisions: { retentionDays: 30 },
      threads: { eventLogRetentionDays: 7, eventLogMaxBytes: 1_000 }, signIn: { admins: ["a@clinic.example"], members: [] },
    }];
    const admin = ACTORS.find((actor) => actor.name === "admin")!;
    const owner = ACTORS.find((actor) => actor.name === "owner")!;
    const host = clinicOf(admin).shared;
    const differ: string[] = [];
    for (const patch of patches) for (const current of currents) {
      const ownerOnly = caps.configOwnerOnly(patch, current);
      if ((host.configRefusal(authOf(admin), patch, current)?.code === "owner_only") !== ownerOnly) differ.push(`${JSON.stringify(patch)} on ${JSON.stringify(current)}: ${ownerOnly}`);
      expect(host.configRefusal(authOf(owner), patch, current)?.code).not.toBe("owner_only");
    }
    expect(differ).toEqual([]);
  });

  it("the head's fields and levels, and the profile settings, are today's", () => {
    expect([...caps.HEAD_BOT_FIELDS].sort()).toEqual([...LIVE_HEAD_BOT_FIELDS].sort());
    expect(caps.HEAD_APPROVAL_MODES).toEqual(LIVE_HEAD_APPROVAL_MODES);
    expect([...caps.BOT_PROFILE_SETTINGS].sort()).toEqual([...live.BOT_PROFILE_SETTINGS].sort());
  });

  it("the body narrowing answers every body as request-auth.ts does", () => {
    const keys = [...new Set([
      ...caps.HEAD_BOT_FIELDS, "unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "sidebarHidden", "welcomed", "threadId", "composio",
      "connectorTools", "connectorScopes", "mcpServers", "knowledgeSources", "visibility", "bulletin", "turnTimeoutMinutes", "folder", "settings", "useDefaults", "nope",
    ])];
    const bodies: unknown[] = [null, [], "text", {}, Object.fromEntries(keys.map((key) => [key, true])), ...keys.map((key) => ({ [key]: true })),
      ...keys.map((key) => ({ settings: { [key]: true } })), { settings: "text" }, { name: "Bo", settings: { color: "red" }, useDefaults: true }];
    const differ: string[] = [];
    const same = (what: string, got: unknown, want: unknown) => {
      if (JSON.stringify(got) !== JSON.stringify(want)) differ.push(`${what}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    };
    for (const body of bodies) {
      const at = JSON.stringify(body);
      for (const own of [false, true]) for (const team of [false, true]) {
        same(`client ${at} ${own} ${team}`, caps.clientBotPatchViolation(body, own, team), live.clientBotPatchViolation(body, own, team));
        for (const level of ["view", "chat", "edit"] as const) same(`member ${level} ${at} ${own} ${team}`, caps.memberBotPatchViolation(body, level, own, team), live.memberBotPatchViolation(body, level, own, team));
      }
      same(`group ${at}`, caps.clientGroupPatchViolation(body), live.clientGroupPatchViolation(body));
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const fields = body as Record<string, unknown>;
        same(`create ${at}`, caps.memberBotCreateViolation(fields), live.memberBotCreateViolation(fields));
        same(`admin-only ${at}`, caps.adminOnlyBotSetting(fields), live.adminOnlyBotSetting(fields));
        same(`profile ${at}`, caps.botProfileSettings(fields), live.botProfileSettings(fields));
      }
    }
    expect(differ).toEqual([]);
  });
});

liveDescribe("the owner sites", () => {
  const SERVER = fileURLToPath(new URL("../../", import.meta.url));
  const NAME = /\b(?:ownerOrAdmin|ownerAuthority)\b/;

  /** Each line that asks or passes on either check: no import, comment, string, declaration or definition. */
  function grep(): string[] {
    const found: string[] = [];
    const files = (readdirSync(SERVER, { recursive: true }) as string[]).map((file) => file.split("\\").join("/"))
      .filter((file) => file.endsWith(".ts") && !file.includes(".test.") && !file.startsWith("testing/")).sort();
    for (const file of files) {
      let inImport = false;
      readFileSync(`${SERVER}${file}`, "utf8").split("\n").forEach((text, index) => {
        const code = text.replace(/"(?:\\.|[^"\\])*"/g, '""').trim();
        const importing = inImport || code.startsWith("import ");
        inImport = importing && !/\bfrom\s+""/.test(code);
        if (importing || /^(?:\/\/|\*|\/\*)/.test(code) || !NAME.test(code)) return;
        if (/^export function ownerOrAdmin\(|^const ownerAuthority = |^(?:ownerOrAdmin|ownerAuthority)\(auth: RequestAuth\): boolean;$|^ownerAuthority,$/.test(code)) return;
        found.push(`${file}:${index + 1}`);
      });
    }
    return found;
  }

  it("are every call of ownerOrAdmin and ownerAuthority in the server source", () => {
    expect(grep().sort()).toEqual(OWNER_SITES.map((site) => `${site.file}:${site.line}`).sort());
  });

  it("each names the check its line makes", () => {
    for (const site of OWNER_SITES) {
      const line = readFileSync(`${SERVER}${site.file}`, "utf8").split("\n")[site.line - 1]!;
      expect([site.file, site.line, line.includes(site.check === "ownerAuthority" ? "ownerAuthority" : "ownerOrAdmin")]).toEqual([site.file, site.line, true]);
    }
  });
});
