// The people store as the rest of the server sees it: who an email is (scopesForEmail, the one membership resolver), and
// whether this is a shared clinic server (clinicShared, the one shared-mode switch). Shared from the second clinic person
// on, or from a sign-in list that lets more than one person in; once shared, `people_meta.shared_since` keeps it so, and
// people.db is not in a workspace backup, so neither a removal nor a restore turns it back. Never on a Cloud home, a
// hosted workspace or in the desktop app.
// Also who a request is: its role (roleOf), whether it acts as the owner (ownerAuthority), the actor the people rules
// weigh (actorFor), what the session answer says about it, and the platform admin's default-deny reach.
// And the hardening a shared clinic server needs: who may give a conversation more freedom (approvalCap), and which
// settings are the owner's alone (configRefusal). And the permission gate's live side (routeAccess and allows, permissions/access-host.ts).
import { readFileSync } from "node:fs";

import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import { sharedSignIn, signInListsOf, type AdminActionRow, type SignInLists } from "../admin-activity.ts";
import { approvalCeiling, approvalModeFor, approvalModeWidens, levelWithin, type ApprovalMode } from "../../shared/approval-mode.ts";
import type { ClinicPolicy, SessionClinic, SessionPerson } from "../../shared/clinic.ts";
import type { Viewer } from "../bot-visibility.ts";
import { headsBot as headsBotOf } from "../head-bots.ts";
import { personKey } from "../person-key.ts";
import { changeRefusal, refuse, type Actor, type Refusal } from "../people-rules.ts";
import { PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { createAccessHost, type AccessHost } from "../permissions/access-host.ts";
import { platformRoute } from "../permissions/platform.ts";
import { createDepartmentRequests, type DepartmentRequests } from "../permissions/requests.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { EmailScopesResolver, Scope, SessionRecord } from "../sessions.ts";
import { sectionKey } from "../store.ts";
import type { TeamRoles } from "../team-roles.ts";
import { userError } from "../user-errors.ts";

const SHARED_SINCE = "shared_since";
const MIGRATED_AT = "migrated_at";
const LIST_ROWS = "list_rows";

export type RequestRole = "local" | "service" | PersonRole;

/** The settings a config PATCH may name that configRefusal weighs; null unsets a clinic level or a thread setting. */
export interface ConfigChange {
  clinic?: { [K in keyof ClinicPolicy]?: ClinicPolicy[K] | null };
  decisions?: { retentionDays?: number };
  threads?: { maxConcurrentPerBot?: number; eventLogRetentionDays?: number | null; eventLogMaxBytes?: number | null };
  signIn?: { admins?: string[]; members?: string[] };
}

export interface ConfigNow {
  clinic?: ClinicPolicy;
  decisions?: { retentionDays?: number };
  threads?: { maxConcurrentPerBot?: number; eventLogRetentionDays?: number; eventLogMaxBytes?: number };
  signIn?: { admins?: string[]; members?: string[] };
}

/** config.json's own sign-in lists, as migration reads them (no environment lists); null when the file is missing, can't
 * be read or parsed, or is not an object, so a broken file never reads as empty lists. */
export function signInListsInFile(file: string): SignInLists | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? signInListsOf(parsed) : null;
}

/** K15: unset, a shared clinic server starts new conversations at Ask and runs nothing above Auto; a one-person server
 * stays at Full; a hosted workspace starts at Ask whatever is set. A default stored above the ceiling runs at it. */
export function clinicApproval(policy: ClinicPolicy | undefined, where: { shared: boolean; hosted: boolean }): { approvalDefault: ApprovalMode; approvalCeiling: ApprovalMode } {
  const ceiling = policy?.approvalCeiling ?? (where.shared ? "auto" : "full");
  const wanted = where.hosted ? "ask" : policy?.approvalDefault ?? (where.shared ? "ask" : "full");
  return { approvalDefault: levelWithin(wanted, ceiling) ? wanted : ceiling, approvalCeiling: ceiling };
}

/** What GET /api/auth/session adds on a clinic server (the Session contract). */
export interface SessionFields {
  role?: RequestRole;
  person?: SessionPerson;
  platform?: true;
  clinic?: SessionClinic;
  demo?: true;
}

export interface PeopleHost extends AccessHost {
  /** A person's row decides (null when disabled, or for the platform admin); an address without one, the sign-in lists. */
  scopesForEmail(email: string): Scope[] | null;
  /** The same, reading the sign-in lists once: for one recheck of every email session. */
  emailScopes(): EmailScopesResolver;
  /** Worked out at start, on a change to the people and on a config save; never per request. */
  clinicShared(): boolean;
  /** Finance mapping sets need a second approver (agent-platform/sql-connectors.ts): a shared clinic with two active owner or
   * admin rows. By app role only, so a hand-over never counts (SPEC-P6 S6-10). */
  secondApprover(): boolean;
  /** People are accounts here (migrated, and not a Cloud home, a hosted workspace or the desktop app): Settings → People
   * adds and changes people.db rows, since the sign-in lists take no one new (K13). */
  keepsAccounts(): boolean;
  /** Someone has an account where people are accounts: email sign-in is on with empty sign-in lists too. */
  hasAccounts(): boolean;
  /** Once, when this server first becomes shared; at once for a listener that registers after that, in this run. */
  onShared(listener: () => void): () => void;
  /** The people row a session speaks for: its person id, else its email. */
  personOf(session: Pick<SessionRecord, "userId" | "email">): Person | undefined;
  /** Loopback: the machine's owner (`local`) or a service; a session: its row's role, else admin or staff by its scopes. */
  roleOf(auth: RequestAuth): RequestRole;
  /** The owner, the machine's owner, or an admin while no owner is set. */
  ownerAuthority(auth: RequestAuth): boolean;
  actorFor(auth: RequestAuth): Actor;
  isPlatform(auth: RequestAuth): boolean;
  /** `key` is the person key of an active owner or admin, or of a named sign-in list admin who has no row (K27). */
  adminPerson(key: string): boolean;
  /** The account (owner, admin or staff, active or not) whose person key `key` is; none for the platform admin. */
  personOfKey(key: string): { email: string; name: string } | undefined;
  /** E-K11: the address of the active account (owner, admin or staff), or the named sign-in list address, whose person key
   * `key` is; null for a disabled account, the platform admin, or a key no one has. */
  emailOfPerson(key: string): string | null;
  /** What that account is called: its name, else its address. */
  nameOfPerson(key: string): string | undefined;
  sessionFields(auth: RequestAuth): SessionFields;
  /** request-auth's `restricted` hook: a platform admin's session reaches PLATFORM_ROUTES only, a route that elevates only
   * through the gate (permissions/access-host.ts); a person session whose row is gone (a removed platform admin, still
   * being signed out) nothing. */
  platformRefusal(session: SessionRecord, method: string, path: string): string | null;
  /** An admin may not end the owner's sessions. */
  sessionRevokeRefusal(auth: RequestAuth, target: { email?: string }): Refusal | null;
  /** A session whose person heads the bot's department (never a General bot, a Chief or a person's own bot). */
  headsBot(auth: RequestAuth, botId: string | null): boolean;
  /** The departments the session's person heads. */
  headDepartments(auth: RequestAuth): string[];
  /** The highest level this caller may give the bot or one of its conversations (K15), null when they may not widen at
   * all. On a clinic server: the owner and admins (a paired admin device too) up to the ceiling, the head of the bot's
   * department up to Auto, nobody else. Elsewhere: everyone, up to the ceiling. */
  approvalCap(auth: RequestAuth, botId: string | null): ApprovalMode | null;
  /** Moving from `from` to `to`, or adding a standing grant (no levels): null when it does not widen or is allowed. */
  approvalRefusal(auth: RequestAuth, botId: string | null, from?: ApprovalMode, to?: ApprovalMode): Refusal | null;
  /** A config PATCH: the clinic's rules, record keeping and sign-in admins are the owner's (A§3.7); once people are
   * accounts, nobody adds to a sign-in list (K13; a Cloud home, a hosted workspace and the desktop app keep their lists);
   * the default never above the ceiling (K15). */
  configRefusal(auth: RequestAuth, patch: ConfigChange, current: ConfigNow): Refusal | null;
  /** G4: heads' department additions that wait for approval. */
  requests: DepartmentRequests;
}

export function createPeopleHost(options: {
  people: PeopleStore;
  signInList: () => SignInAllowList;
  /** Read once, at the first question: a Cloud home, a hosted workspace or the desktop app. */
  excluded: () => boolean;
  /** Each config save, with config.json just before and after it (saveConfig's onConfigSaved). */
  onConfigSaved?: (listener: (before?: unknown, after?: unknown) => void) => void;
  /** The departments each address is in and heads (team-roles.json); none until the server has made them. */
  roles?: () => Pick<TeamRoles, "departmentsOf" | "departmentsManagedBy" | "isManager"> | undefined;
  /** A bot's department, and whether it is a Chief or a person's own bot (head-bots.ts headsBot). */
  bot?: (botId: string) => Parameters<typeof headsBotOf>[2];
  /** Every bot, for the permission editor's rows (routes/access.ts). */
  bots?: () => ReadonlyArray<{ id: string; name: string; section?: string }>;
  /** The agent platform's knowledge spaces, mapping sets and task tools, for the editor's rows and G6d. */
  platformItems?: () => Partial<Record<"knowledge-space" | "mapping-set" | "api-tool", ReadonlyArray<{ id: string; name: string }>>>;
  /** S34-3: a mapping set whose connection's tier is finance or restricted. */
  lockedSet?: (id: string) => boolean;
  /** The level new conversations start at and the highest one allowed: by default what approval-mode.ts runs at. */
  approval?: () => { approvalDefault: ApprovalMode; approvalCeiling: ApprovalMode };
  /** config.json's own sign-in lists, as migration read them (no environment lists): the same object until the file
   * changes. Taking an address off them disables the row migration made for it (listRows). */
  listedInConfig?: () => Readonly<Record<"admins" | "members", readonly string[]>> | null;
  /** Who is saving the config, read only inside that save's own listener (PATCH /api/config); none for any other save. */
  configActor?: () => RequestAuth | null | undefined;
  /** An activity row for a row the lists' rule disabled: by the config change's actor, else the command line; one the
   * system writes (an API tool registered on its first day, S34-2) names its actor. */
  record?: (auth: RequestAuth | null, row: Omit<AdminActionRow, "at" | "actor"> & { actor?: { kind: "system" } }) => void;
  /** clinic.access.checkNewApiTools (SPEC-P34 S34-2): true when unset. */
  checkNewApiTools?: () => boolean;
  now?: () => number;
  /** S-8: a person's request no route entry declares throws; by default in a test server (OMB_VITEST_E2E). */
  tripwire?: boolean;
  /** Whether this viewer's VisibleSet shows the bot (host/visibility-host.ts visibleTo): an item check's `visible` (S-3). */
  visible?: (viewer: Viewer, botId: string) => boolean;
  /** A routine's bot and the person key whose private chat it lives in (host/team-routines.ts home): G2's item (S-7). */
  routine?: (id: string) => { botId: string; home: string | null } | undefined;
  /** G4: the named departments now, and team-roles.json's people (permissions/requests.ts). */
  departments?: { list(): string[]; roles(): Pick<TeamRoles, "change" | "list"> };
}): PeopleHost {
  const { people, signInList } = options;
  const now = options.now ?? Date.now;
  const approval = options.approval ?? (() => ({ approvalDefault: approvalModeFor({}), approvalCeiling: approvalCeiling() }));
  let excluded: boolean | undefined;
  let shared: boolean | null = null;
  let switched = false;
  const listeners = new Set<() => void>();
  const isExcluded = () => (excluded ??= options.excluded());

  // The rows migration made from config.json's sign-in lists answer to those lists still: taking an address off them
  // (Settings, PATCH /api/config, openmausbot access remove, an edit of the file) disables its row, as it used to end
  // that person's access. `people_meta.list_rows` names those rows, written once from the rows migration made
  // (created_by 'migration') whose address the lists name; an address leaves it when it is disabled this way, so a row
  // enabled again later (Settings → People) is an ordinary account. Rows made through /api/people or the CLI never are.
  let listedSeen: object | undefined;
  // Never in the way of a sign-in: a failure leaves the rows as they are and is tried again at the next question (at
  // boot the session registry asks before index.ts has worked out `excluded`).
  /** `saver`: a config save's person and the addresses that save itself took off; every other removal (an edit of the
   * file, the command line, noticed at a later question) is the command line's. */
  type Saver = { auth: RequestAuth; removed: ReadonlySet<string> };
  const followLists = (saver?: Saver) => {
    try {
      followListsNow(saver);
    } catch (error) {
      listedSeen = undefined;
      if (!(error instanceof ReferenceError)) console.error(`people: could not follow the sign-in lists: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const namedIn = (listed: Readonly<Record<"admins" | "members", readonly string[]>>) =>
    new Set([...listed.admins, ...listed.members].filter((entry) => !entry.trim().startsWith("@")).map((entry) => entry.trim().toLowerCase()));
  const storedListRows = (): string[] | null => {
    const stored = people.meta(LIST_ROWS);
    if (stored === null) return null;
    try {
      const parsed: unknown = JSON.parse(stored);
      return Array.isArray(parsed) ? parsed.filter((email): email is string => typeof email === "string") : [];
    } catch {
      return [];
    }
  };
  /** Writes the marker once: the rows migration made whose address config.json names. An unreadable file waits. */
  const noteListRows = () => {
    if (!options.listedInConfig || people.meta(MIGRATED_AT) === null || people.meta(LIST_ROWS) !== null) return;
    const listed = options.listedInConfig();
    if (!listed) return;
    const named = namedIn(listed);
    people.setMeta(LIST_ROWS, JSON.stringify(people.list().filter((person) => person.createdBy === "migration" && named.has(person.email)).map((person) => person.email)));
  };
  const activeAdmins = () => people.list().filter((person) => person.role === "admin" && person.status === "active").length;
  const followListsNow = (saver?: Saver) => {
    if (!options.listedInConfig || isExcluded() || people.meta(MIGRATED_AT) === null) return;
    // An unreadable, unparseable or missing config.json names nobody it has taken off: nothing changes until it reads.
    const listed = options.listedInConfig();
    if (!listed || listed === listedSeen) return;
    noteListRows();
    listedSeen = listed;
    const named = namedIn(listed);
    const rows = storedListRows() ?? [];
    const gone = rows.filter((email) => !named.has(email));
    if (!gone.length) return;
    // Settings (PATCH /api/config) disables only what that person could disable in Settings → People (A§3.7: never
    // themselves, an admin only as the owner); an edit of the file or the command line, anyone. Never the last active
    // admin while no owner is set. A row left active is an ordinary account from now on.
    const disabled: Array<{ person: Person; auth: RequestAuth | null }> = [];
    people.transaction(() => {
      for (const email of gone) {
        const person = people.byEmail(email);
        if (person?.status !== "active" || (person.role !== "admin" && person.role !== "staff")) continue;
        const auth = saver?.removed.has(email) ? saver.auth : null;
        const actor: Actor = auth ? actorFor(auth) : { kind: "cli" };
        const ownerSet = people.owner() !== null;
        if (changeRefusal(actor, person, { status: "disabled" }, { ownerSet, activeAdmins: activeAdmins() })) continue;
        if (person.role === "admin" && !ownerSet && activeAdmins() <= 1) continue;
        disabled.push({ person: people.update(person.id, { status: "disabled" }), auth });
      }
      people.setMeta(LIST_ROWS, JSON.stringify(rows.filter((email) => named.has(email))));
    });
    for (const { person, auth } of disabled) {
      options.record?.(auth, {
        category: "people", action: "account.update", target: { kind: "person", id: person.id, name: person.email },
        changed: ["status"], before: { status: "active" }, after: { status: "disabled" },
      });
    }
  };

  const resolve = (email: string, list: SignInAllowList): Scope[] | null => {
    const person = people.byEmail(email);
    if (!person) return allowedScopes(email, list);
    return person.status === "disabled" || person.role === "platform" ? null : scopesOf(person.role);
  };
  const refresh = () => {
    if (shared === true) return;
    if (isExcluded()) {
      shared = false;
      return;
    }
    if (people.meta(SHARED_SINCE) !== null) {
      shared = true;
      return;
    }
    shared = people.shared() || sharedSignIn(signInList());
    if (!shared) return;
    people.setMeta(SHARED_SINCE, String(now()));
    switched = true;
    for (const listener of listeners) listener();
  };
  // Person keys of the active owner and admins, and of everyone else who has a row (whose row, not a list, decides).
  let adminKeys: Map<string, boolean> | null = null;
  let keyed: Map<string, { email: string; name: string }> | null = null;
  let activeEmails: Map<string, string | null> | null = null;
  // The key of every platform account, kept once its row is removed (SPEC-P34 P3 §3.1: no tool); the store keeps a removed
  // one's address, so a restart or an add and remove the poll never saw forgets none.
  const platformKeys = new Set<string>();
  const notePlatform = () => {
    for (const person of people.list()) if (person.role === "platform") platformKeys.add(personKey({ id: "", email: person.email }));
    for (const email of people.removedPlatforms()) platformKeys.add(personKey({ id: "", email }));
  };
  notePlatform();
  people.onChange(() => {
    adminKeys = null;
    keyed = null;
    activeEmails = null;
    notePlatform();
    refresh();
  });
  const personOfKey = (key: string) => {
    keyed ??= new Map(people.list().filter((person) => person.role !== "platform")
      .map((person) => [personKey({ id: "", email: person.email }), { email: person.email, name: person.name }]));
    return keyed.get(key);
  };
  options.onConfigSaved?.((before, after) => {
    const auth = options.configActor?.() ?? null;
    const left = after === undefined ? new Set<string>() : namedIn(signInListsOf(after));
    const removed = new Set([...(before === undefined ? [] : namedIn(signInListsOf(before)))].filter((email) => !left.has(email)));
    followLists(auth ? { auth, removed } : undefined);
    refresh();
  });

  const clinicShared = () => {
    if (shared === null) refresh();
    return shared === true;
  };
  const keepsAccounts = () => !isExcluded() && people.meta(MIGRATED_AT) !== null;
  const personOf = (session: Pick<SessionRecord, "userId" | "email">): Person | undefined => {
    if (session.userId?.startsWith(PERSON_SESSION_PREFIX)) return people.get(session.userId.slice(PERSON_SESSION_PREFIX.length));
    return session.email ? people.byEmail(session.email) : undefined;
  };
  const roleOf = (auth: RequestAuth): RequestRole => {
    if (auth.kind === "loopback") return auth.trust === "service" ? "service" : "local";
    const person = personOf(auth.session);
    if (person) return person.role === "platform" || person.status === "active" ? person.role : "staff";
    // A person session whose row is gone is being signed out: it is nobody's admin meanwhile.
    if (auth.session.userId?.startsWith(PERSON_SESSION_PREFIX)) return "staff";
    return auth.scopes.includes("admin") ? "admin" : "staff";
  };
  const ownerAuthority = (auth: RequestAuth) => {
    const role = roleOf(auth);
    return role === "owner" || role === "local" || (role === "admin" && people.owner() === null);
  };
  const departments = (email: string) => {
    const roles = options.roles?.();
    return { heads: roles?.departmentsManagedBy(email).sort() ?? [], departments: roles?.departmentsOf(email).sort() ?? [] };
  };
  const named = (entry: string) => entry.includes("@") && !entry.startsWith("@");
  const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();
  // §B-3.7 item 3: bots.edit on the bot below scope `all` (the headed scope, or the bot itself); the admin path is not this.
  const headsBot = (auth: RequestAuth, botId: string | null) => {
    const roles = options.roles?.();
    return botId !== null && access.allowsBelowAll(auth, "bots.edit", { kind: "bot", id: botId },
      () => Boolean(roles && botId && auth.kind === "session" && headsBotOf(roles, auth.session.email, options.bot?.(botId))));
  };
  // §B-3.7 item 4: the ceiling is an admin's who holds bot-tools.edit at `all`; Auto, whoever may edit the bot.
  const approvalCap = (auth: RequestAuth, botId: string | null): ApprovalMode | null => {
    const ceiling = approval().approvalCeiling;
    if (!clinicShared()) return ceiling;
    const role = roleOf(auth);
    if ((role === "owner" || role === "admin" || role === "local") && access.allows(auth, "bot-tools.edit", undefined, () => true)) return ceiling;
    if (access.allows(auth, "bots.edit", botId ? { kind: "bot", id: botId } : undefined, () => role === "staff" && headsBot(auth, botId))) {
      return levelWithin("auto", ceiling) ? "auto" : ceiling;
    }
    return null;
  };

  const actorFor = (auth: RequestAuth): Actor => {
    if (auth.kind === "loopback") return auth.trust === "service" ? { kind: "staff", id: null } : { kind: "local" };
    const role = roleOf(auth);
    const id = personOf(auth.session)?.id ?? null;
    if (role === "platform") return { kind: "platform" };
    if (role === "owner") return { kind: "owner", id: id! };
    if (role === "admin") return { kind: "admin", id, ownerless: people.owner() === null };
    const heads = auth.session.email ? departments(auth.session.email.trim().toLowerCase()).heads : [];
    // §B-3.7 item 2: a head to the people rules holds people.create for the departments they head (seed: Head).
    const head = heads.length > 0 && access.allows(auth, "people.create", { kind: "person", id: id ?? "", departments: heads }, () => true);
    return head ? { kind: "head", id, heads } : { kind: "staff", id };
  };
  const hasAccounts = () => {
    if (!keepsAccounts()) return false;
    const { owner, admin, staff } = people.counts();
    return owner + admin + staff > 0;
  };
  const access = createAccessHost({
    people, personOf, departments: (email) => departments(email.trim().toLowerCase()), tripwire: options.tripwire ?? Boolean(process.env.OMB_VITEST_E2E),
    bots: () => (options.bots?.() ?? []).map((bot) => ({ id: bot.id, name: bot.name, department: sectionKey(bot.section) })),
    // Unreadable, none is listed: a change naming one is refused (G6d), never let through.
    platformItems: () => {
      try {
        return Object.fromEntries(Object.entries(options.platformItems?.() ?? {}).map(([kind, items]) => [kind, items.map(({ id, name }) => ({ id, name, department: "" }))]));
      } catch { return {}; }
    },
    // Unreadable, a set is taken as locked: only the owner opens it to a role (S34-3).
    lockedSet: (id) => {
      try { return options.lockedSet?.(id) === true; } catch { return true; }
    },
    ...(options.onConfigSaved ? { onConfigSaved: options.onConfigSaved } : {}),
    checkNewApiTools: () => options.checkNewApiTools?.() !== false,
    record: (row) => options.record?.(null, { ...row, actor: { kind: "system" } }),
    now,
    // host/clinic-principal.ts `active`; a Team Cloud is excluded here already.
    active: () => keepsAccounts() && (hasAccounts() || clinicShared()),
    personOfKey: (key) => {
      const known = personOfKey(key);
      return known ? people.byEmail(known.email) : undefined;
    },
    platformKey: (key) => platformKeys.has(key),
    // A bot as the item checks read it, and whether the person's viewer sees it (S-3's walls); with no viewer to ask, a
    // view or use check of a bot item fails closed. Unproven work (no address) is the viewer with no person (S-5).
    items: { bot: (id, person) => {
      const bot = options.bot?.(id);
      const viewer: Viewer = person.email ? { kind: access.viewerKindOf(person.email) ?? "member", email: person.email, person: personKey({ id: "", email: person.email }) } : { kind: "member" };
      return bot ? { department: sectionKey(bot.section), chiefOrOwn: Boolean(bot.chiefOfStaff || bot.defaultBot?.person), visible: options.visible?.(viewer, id) ?? false } : undefined;
    },
    // S-7: the recorded creator, else the person whose private chat a routine made before Phase 0 lives in, else nobody.
    routine: (id) => {
      const routine = options.routine?.(id);
      if (!routine) return undefined;
      const home = routine.home === null ? undefined : personOfKey(routine.home);
      return { author: people.permissions.routineAuthor(id) ?? (home ? people.byEmail(home.email)?.id : undefined), bot: routine.botId };
    } },
  });
  const requests = createDepartmentRequests({
    people, personIdOf: access.personIdOf, allows: access.allows, delegated: access.delegatedTo,
    departments: () => options.departments?.list().filter(Boolean) ?? [],
    roles: () => options.departments!.roles(),
  });
  // At start, right after migration and before any request: the first removal after migration counts.
  try { noteListRows(); } catch { /* tried again at the first question */ }

  return {
    scopesForEmail: (email) => {
      followLists();
      return resolve(email, signInList());
    },
    emailScopes: () => {
      followLists();
      const list = signInList();
      return (email) => resolve(email, list);
    },
    clinicShared,
    secondApprover: () => clinicShared() && people.list().filter((person) => person.status === "active" && (person.role === "owner" || person.role === "admin")).length >= 2,
    keepsAccounts,
    hasAccounts,
    onShared(listener) {
      listeners.add(listener);
      if (switched) listener();
      return () => listeners.delete(listener);
    },
    personOf,
    roleOf,
    ownerAuthority,
    actorFor,
    isPlatform: (auth) => roleOf(auth) === "platform",
    adminPerson(key) {
      adminKeys ??= new Map(people.list().filter((person) => person.role !== "platform")
        .map((person) => [personKey({ id: "", email: person.email }), person.status === "active" && (person.role === "owner" || person.role === "admin")]));
      const known = adminKeys.get(key);
      if (known !== undefined) return known;
      return signInList().admins.some((entry) => named(entry) && personKey({ id: "", email: entry }) === key);
    },
    personOfKey,
    emailOfPerson(key) {
      activeEmails ??= new Map(people.list().filter((person) => person.role !== "platform")
        .map((person) => [personKey({ id: "", email: person.email }), person.status === "active" ? person.email : null]));
      const known = activeEmails.get(key);
      if (known !== undefined) return known;
      const listed = signInList();
      return [...listed.admins, ...listed.members].find((entry) => named(entry) && personKey({ id: "", email: entry }) === key)?.toLowerCase() ?? null;
    },
    nameOfPerson(key) {
      const person = personOfKey(key);
      return person ? person.name || person.email : undefined;
    },
    sessionFields(auth) {
      if (isExcluded()) return {};
      if (auth.kind === "loopback") return { role: auth.trust === "service" ? "service" : "local" };
      const role = roleOf(auth);
      const person = personOf(auth.session);
      const clinic: SessionClinic = {
        shared: clinicShared(), ...approval(),
        ...(role === "owner" || role === "admin" || role === "platform" ? { ownerSet: people.owner() !== null } : {}),
      };
      return {
        role,
        ...(role === "platform" ? { platform: true as const } : {}),
        ...(person && person.role !== "platform"
          ? { person: { id: person.id, email: person.email, name: person.name, role: person.role, ...departments(person.email) } }
          : {}),
        clinic,
        ...(person?.demo ? { demo: true as const } : {}),
      };
    },
    platformRefusal(session, method, path) {
      const person = personOf(session);
      const platform = person ? person.role === "platform" : session.userId?.startsWith(PERSON_SESSION_PREFIX) === true;
      if (!platform) return null;
      // A support account signs in with its password only: a session any other way issued for its address reaches nothing.
      const route = person && session.userId?.startsWith(PERSON_SESSION_PREFIX) ? platformRoute(method, path) : null;
      if (route && (!route.admin || access.routeAccess(session, method, path, {}).kind === "allow")) return null;
      people.supportLog.refused(session, method, path);
      return userError("serverError.platform.noContent").error;
    },
    sessionRevokeRefusal(auth, target) {
      const owner = people.owner();
      if (!owner || !target.email || target.email.trim().toLowerCase() !== owner.email) return null;
      return access.allows(auth, "owner-ownership.edit", undefined, () => ownerAuthority(auth)) ? null : refuse(403, "owner_only");
    },
    headsBot,
    headDepartments: (auth) => auth.kind === "session" && auth.session.email ? departments(auth.session.email.trim().toLowerCase()).heads : [],
    approvalCap,
    approvalRefusal(auth, botId, from, to) {
      if (from !== undefined && to !== undefined && !approvalModeWidens(from, to)) return null;
      const cap = approvalCap(auth, botId);
      if (cap === null) return refuse(403, "approval_widen");
      return to === undefined || levelWithin(to, cap) ? null : refuse(403, "approval_ceiling", { mode: cap });
    },
    routeAccess: access.routeAccess,
    allows: access.allows,
    allowsBelowAll: access.allowsBelowAll,
    viewerKind: access.viewerKind,
    viewerKindOf: access.viewerKindOf,
    wallsOf: access.wallsOf,
    toolRefusal: access.toolRefusal,
    itemRemoved: access.itemRemoved,
    itemDenied: access.itemDenied,
    turnToolScope: access.turnToolScope,
    apiToolCreated: access.apiToolCreated,
    itemGranted: access.itemGranted,
    lockedItem: access.lockedItem,
    rowScopeOf: access.rowScopeOf,
    apiToolRegistered: access.apiToolRegistered,
    active: access.active,
    personIdOf: access.personIdOf,
    recordRoutineAuthor: access.recordRoutineAuthor,
    forgetRoutineAuthor: access.forgetRoutineAuthor,
    routineAuthorKey: access.routineAuthorKey,
    held: access.held,
    check: access.check,
    itemsOf: access.itemsOf,
    delegatedTo: access.delegatedTo,
    delegatorHolds: access.delegatorHolds,
    requests,
    configRefusal(auth, patch, current) {
      const added = (next: string[] | undefined, before: string[] | undefined) =>
        (next ?? []).some((entry) => !(before ?? []).some((kept) => same(kept, entry)));
      // K13: nothing new to signIn.admins, a member moved up included; nothing new to signIn.members unless it was an
      // admin (moving an admin down lets nobody new in, and is the owner's, as any change to signIn.admins is).
      const listedBefore = [...(current.signIn?.admins ?? []), ...(current.signIn?.members ?? [])];
      if (keepsAccounts() &&
        (added(patch.signIn?.admins, current.signIn?.admins) || added(patch.signIn?.members, listedBefore))) return refuse(409, "people_store");
      const changes = <T>(next: T | undefined, before: T | undefined) => next !== undefined && (next ?? undefined) !== before;
      const ownerOnly = (patch.clinic !== undefined && Object.entries(patch.clinic).some(([key, value]) => changes(value, current.clinic?.[key as keyof ClinicPolicy]))) ||
        changes(patch.decisions?.retentionDays, current.decisions?.retentionDays) ||
        changes(patch.threads?.eventLogRetentionDays, current.threads?.eventLogRetentionDays) ||
        changes(patch.threads?.eventLogMaxBytes, current.threads?.eventLogMaxBytes) ||
        (patch.signIn?.admins !== undefined && (added(patch.signIn.admins, current.signIn?.admins) || added(current.signIn?.admins, patch.signIn.admins)));
      if (ownerOnly && !access.allows(auth, "owner-clinic-rules.edit", undefined, () => ownerAuthority(auth))) return refuse(403, "owner_only");
      if (patch.clinic) {
        const next = { ...current.clinic, ...patch.clinic };
        const ceiling = next.approvalCeiling ?? (clinicShared() ? "auto" : "full");
        if (next.approvalDefault && !levelWithin(next.approvalDefault, ceiling)) return refuse(400, "default_above_ceiling");
      }
      return null;
    },
  };
}
