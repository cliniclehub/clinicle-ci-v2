// A clinic's people (Settings → People): GET /api/people lists them, POST adds one with a temporary password shown once,
// PATCH /api/people/:id renames, changes staff <-> admin or disables, POST /api/people/:id/password-reset gives a new
// temporary password, POST /api/people/owner hands ownership to an active admin, and POST /api/me/password changes the
// signed-in person's own password. GET /api/clinic/support-notices and POST .../seen show the owner and admins what Clinicle
// support did and let each dismiss it (admin scope: a path outside request-auth.ts CLIENT_ALLOW is the admin's). Who may do which is people-rules.ts (spec A§3.7).
// Security: all are client-scoped (request-auth.ts CLIENT_ALLOW) so a head's and a person's own session reach them; the
// checks here are the gate. Temporary passwords appear only in the answer that made them (no-store), never in a log or
// an audit row. Every write ends the sessions it must through people.onChange (person-sessions.ts), synchronously.
import { z } from "zod";

import type { DepartmentRequest } from "../../shared/access.ts";
import type { PeopleListing, WirePerson } from "../../shared/clinic.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { PeopleHost } from "../host/people-host.ts";
import { hashPassword } from "../password-hash.ts";
import type { PasswordSignIn } from "../password-signin.ts";
import { requestRow, type RequestRefusal } from "../permissions/requests.ts";
import { changeRefusal, createRefusal, refuse, resetRefusal, transferRefusal, type Actor, type Refusal } from "../people-rules.ts";
import { generateTemporaryPassword, PeopleError, TEMP_PASSWORD_TTL_MS, type PeopleStore, type Person } from "../people-store.ts";
import { allows, requestOrigin, requestSource, serializeSessionCookie, type RequestAuth } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import type { TeamRoles } from "../team-roles.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const ONE = /^\/api\/people\/(u_[\w-]{16})$/;
const RESET = /^\/api\/people\/(u_[\w-]{16})\/password-reset$/;
const BUSY_RETRY_SECONDS = 5;

const createBody = z.object({
  email: z.string().max(320),
  name: z.string().max(1_000).optional(),
  role: z.string().max(20),
  departments: z.array(z.string().max(100)).max(100).optional(),
}).strict();
const changeBody = z.object({
  name: z.string().max(1_000).optional(),
  role: z.enum(["admin", "staff"]).optional(),
  status: z.enum(["active", "disabled"]).optional(),
}).strict().refine((change) => Object.keys(change).length > 0);
const ownerBody = z.object({ personId: z.string().min(1).max(64) }).strict();
const seenBody = z.object({ upTo: z.number().int().min(0) }).strict();
const NOTICES = "/api/clinic/support-notices";
const NOTICES_MAX = 20;
const NOTICES_DAYS = 90;
const passwordBody = z.object({ currentPassword: z.string().max(4_096), newPassword: z.string().max(4_096) }).strict();

export interface PeopleRouteDeps {
  people: PeopleStore;
  roles(): Pick<TeamRoles, "get" | "set" | "departmentsOf" | "departmentsManagedBy" | "list">;
  /** Every named department there is now (the sidebar's; one only team-roles.json has counts too). */
  departments(): string[];
  host: Pick<PeopleHost, "actorFor" | "personOf" | "scopesForEmail" | "headDepartments" | "requests">;
  passwordSignIn: Pick<PasswordSignIn, "change">;
  sessions: Pick<SessionRegistry, "beginAttempt" | "issue">;
  cookieName: string;
  hash?(password: string): Promise<string>;
  now?(): number;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const target = (person: Person) => ({ kind: "person", id: person.id, name: person.email });

/** A request a head's new account could not open: nothing is made (K21). */
class RequestRefused extends Error {
  readonly refusal: RequestRefusal;
  constructor(refusal: RequestRefusal) {
    super(refusal.code);
    this.refusal = refusal;
  }
}

export function createPeopleRoutes(deps: PeopleRouteDeps): RouteHandler {
  const { people } = deps;
  const now = deps.now ?? Date.now;
  const hash = deps.hash ?? ((password: string) => hashPassword(password));
  const wire = (person: Person): WirePerson => {
    const roles = deps.roles();
    return {
      id: person.id, email: person.email, name: person.name, role: person.role as WirePerson["role"], status: person.status,
      departments: roles.departmentsOf(person.email).sort(), heads: roles.departmentsManagedBy(person.email).sort(),
      lastSignInAt: person.lastSignInAt, createdAt: person.createdAt, mustChangePassword: person.mustChangePassword,
      ...(person.demo ? { demo: true as const } : {}),
    };
  };
  const failed = (ctx: RouteContext, status: number, key: UserErrorKey, code: string, params?: Record<string, string>) =>
    ctx.json(ctx.res, status, { ...userError(key, params), code });
  const refused = (ctx: RouteContext, refusal: Refusal) => {
    const { status, ...body } = refusal;
    return ctx.json(ctx.res, status, body);
  };
  const peopleError = (ctx: RouteContext, error: unknown) => {
    if (!(error instanceof PeopleError)) throw error;
    const answers: Record<PeopleError["code"], [number, UserErrorKey]> = {
      invalid_email: [400, "serverError.email.invalid"], invalid_name: [400, "serverError.people.invalidName"],
      invalid_role: [400, "serverError.people.invalidRole"], person_exists: [409, "serverError.people.exists"],
      owner_exists: [409, "serverError.people.ownerProtected"], owner_protected: [409, "serverError.people.ownerProtected"],
      not_found: [404, "serverError.people.notFound"], people_full: [409, "serverError.people.full"],
    };
    const [status, key] = answers[error.code];
    return failed(ctx, status, key, error.code === "owner_exists" ? "owner_protected" : error.code);
  };
  const body = async (ctx: RouteContext) => {
    try { return await ctx.readBody(ctx.req, 16_000); } catch { return null; }
  };
  const temporary = async () => {
    const temporaryPassword = generateTemporaryPassword();
    const expiresAt = now() + TEMP_PASSWORD_TTL_MS;
    return { temporaryPassword, expiresAt, hash: await hash(temporaryPassword) };
  };
  const activeAdmins = () => people.list().filter((person) => person.role === "admin" && person.status === "active").length;

  return async (ctx) => {
    const { res, path, method, auth, json } = ctx;
    const one = ONE.exec(path);
    const reset = RESET.exec(path);
    const known = (path === "/api/people" && (method === "GET" || method === "POST")) || (one !== null && method === "PATCH") ||
      (method === "GET" && path === NOTICES) || (method === "POST" && path === `${NOTICES}/seen`) ||
      (method === "POST" && (reset !== null || path === "/api/people/owner" || path === "/api/me/password"));
    if (!known) return PASS;
    res.setHeader("cache-control", "no-store");
    const actor = deps.host.actorFor(auth);
    // A head to today's rules whom an edit made staff (unticked from people.create): S-11 says a refusal only the edit makes.
    const todayHeads = actor.kind === "staff" ? deps.host.headDepartments(auth) : [];
    const todayActor: Actor = todayHeads.length > 0 ? { kind: "head", id: actor.kind === "staff" ? actor.id : null, heads: todayHeads } : actor;

    if (path === "/api/me/password") return changeOwnPassword(ctx);

    // What Clinicle support did (routes/platform.ts), for the owner and admins until each dismisses it. Their own row only.
    if (path === NOTICES || path === `${NOTICES}/seen`) {
      const viewer = auth.kind === "session" ? deps.host.personOf(auth.session) : undefined;
      if (viewer && viewer.role !== "owner" && viewer.role !== "admin") return failed(ctx, 403, "serverError.people.adminOnly", "admin_only");
      if (path === NOTICES) {
        if (!viewer) return json(res, 200, { notices: [] });
        const since = Math.max(people.supportSeen(viewer.id), now() - NOTICES_DAYS * 86_400_000);
        return json(res, 200, { notices: people.supportNotices(since, NOTICES_MAX).map((one) => ({
          id: one.id, at: one.at, action: one.action, actorEmail: one.actorEmail,
          target: { id: one.targetId, email: one.targetEmail, name: one.targetName }, reason: one.reason,
        })) });
      }
      const parsed = seenBody.safeParse(await body(ctx));
      if (!parsed.success || parsed.data.upTo > now() + 60_000) return failed(ctx, 400, "serverError.people.invalidBody", "invalid_body");
      if (viewer) people.markSupportSeen(viewer.id, parsed.data.upTo);
      return json(res, 200, { ok: true });
    }

    if (path === "/api/people" && method === "GET") {
      // §B-3.7 item 2: people.view at `all` lists everyone; for the departments it covers, their people (a head's, by seed).
      const admins = actor.kind === "owner" || actor.kind === "admin" || actor.kind === "local";
      const everyone = allows(auth, "people.view", undefined, () => admins);
      const headed = everyone ? [] : deps.host.headDepartments(auth)
        .filter((department) => allows(auth, "people.view", { kind: "department", id: department }, () => actor.kind === "head"));
      if (!everyone && headed.length === 0) {
        return admins || todayActor.kind === "head" ? failed(ctx, 403, "serverError.access.denied", "permission_denied") : failed(ctx, 403, "serverError.people.adminOnly", "admin_only");
      }
      const roles = deps.roles();
      const listed = people.list().filter((person) => person.role !== "platform")
        .filter((person) => everyone || roles.departmentsOf(person.email).some((department) => headed.includes(department)));
      const you = auth.kind === "session" ? deps.host.personOf(auth.session)?.id ?? null : null;
      const answer: PeopleListing = { people: listed.map(wire), ownerId: people.owner()?.id ?? null, you };
      return json(res, 200, answer);
    }

    if (path === "/api/people") {
      const parsed = createBody.safeParse(await body(ctx));
      if (!parsed.success) return failed(ctx, 400, "serverError.people.invalidBody", "invalid_body");
      const { email, name, role, departments = [] } = parsed.data;
      const named = [...new Set(departments)];
      // A head adds people only to departments they hold people.create for (§B-3.7 item 2).
      const today = createRefusal(todayActor, role as Person["role"], named);
      if (!today && todayActor !== actor) return failed(ctx, 403, "serverError.access.denied", "permission_denied");
      const refusal = today ?? (actor.kind === "head" &&
        !allows(auth, "people.create", { kind: "person", id: email, departments: named }, () => true) ? refuse(403, "not_your_department", { department: named[0] ?? "" }) : null);
      if (refusal) return refused(ctx, refusal);
      const missing = named.find((department) => !deps.departments().includes(department)
        && !deps.roles().list().some((entry) => entry.department === department));
      if (missing !== undefined) return failed(ctx, 404, "serverError.department.notFound", "no_department");
      // An address that already signs in through the sign-in lists is that person: no account exists yet, so a head may not
      // give it one, and an admin may only if the lists make it staff; the owner may always.
      const owning = actor.kind === "owner" || actor.kind === "local" || actor.kind === "cli" || (actor.kind === "admin" && actor.ownerless);
      const listed = owning || people.byEmail(email) ? null : deps.host.scopesForEmail(email);
      if (listed) {
        if (actor.kind !== "admin") return refused(ctx, refuse(403, "admin_only"));
        if (listed.includes("admin")) return refused(ctx, refuse(403, "owner_only"));
      }
      const made = await temporary();
      const roles = deps.roles();
      const joined: string[] = [];
      // G4: a department the creator may not approve additions to gets a request; the account starts outside it.
      const waiting = named.filter((department) => !deps.host.requests.approves(auth, department));
      const opened: Array<{ request: DepartmentRequest; created: boolean }> = [];
      let person: Person;
      try {
        // The person and their departments together: a department that fails to save leaves no account behind (K21).
        person = people.transaction(() => {
          const created = people.create({
            email, ...(name !== undefined ? { name } : {}), role: role as Person["role"], passwordHash: made.hash, mustChange: true,
            tempExpiresAt: made.expiresAt, ...("id" in actor && actor.id ? { createdBy: actor.id } : {}),
          });
          for (const department of waiting) {
            const asked = deps.host.requests.open(auth, department, created.email);
            if ("refused" in asked) throw new RequestRefused(asked.refused);
            opened.push(asked);
          }
          for (const department of named) {
            if (waiting.includes(department)) continue;
            const entry = roles.get(department);
            if (entry.members.includes(created.email)) continue;
            roles.set(department, { ...entry, members: [...entry.members, created.email] });
            joined.push(department);
          }
          return created;
        });
      } catch (error) {
        for (const department of joined) {
          const entry = roles.get(department);
          try { roles.set(department, { ...entry, members: entry.members.filter((member) => member !== email.trim().toLowerCase()) }); } catch { /* logged by the caller's 500 */ }
        }
        if (error instanceof RequestRefused) return failed(ctx, error.refusal.status, error.refusal.key, error.refusal.code, error.refusal.params);
        return peopleError(ctx, error);
      }
      deps.record(auth, { category: "people", action: "account.create", target: target(person), after: { email: person.email, role: person.role,
        departments: named.filter((department) => !waiting.includes(department)) } });
      for (const { request, created } of opened) if (created) deps.record(auth, requestRow("create", request));
      return json(res, 201, { person: wire(person), temporaryPassword: made.temporaryPassword, expiresAt: made.expiresAt,
        ...(opened.length ? { requests: opened.map(({ request }) => request) } : {}) });
    }

    if (path === "/api/people/owner") {
      const parsed = ownerBody.safeParse(await body(ctx));
      if (!parsed.success) return failed(ctx, 400, "serverError.people.invalidBody", "invalid_body");
      const person = people.get(parsed.data.personId);
      if (!person) return failed(ctx, 404, "serverError.people.notFound", "not_found");
      const previous = people.owner();
      const refusal = transferRefusal(actor, person, { ownerSet: previous !== null });
      if (refusal) return refused(ctx, refusal);
      try {
        people.transferOwner(person.id);
      } catch (error) {
        if (error instanceof PeopleError) return failed(ctx, 409, "serverError.people.notAdmin", "not_admin");
        throw error;
      }
      deps.record(auth, { category: "people", action: "clinic-owner.transfer", target: target(person), before: { owner: previous?.email ?? null }, after: { owner: person.email } });
      return json(res, 200, { owner: wire(people.get(person.id)!), previous: previous ? wire(people.get(previous.id)!) : null });
    }

    const person = people.get((one ?? reset)![1]!);
    if (!person) return failed(ctx, 404, "serverError.people.notFound", "not_found");

    if (reset) {
      const refusal = resetRefusal(actor, person);
      if (refusal) return refused(ctx, refusal);
      const made = await temporary();
      people.setPassword(person.id, made.hash, { mustChange: true, tempExpiresAt: made.expiresAt });
      deps.record(auth, { category: "people", action: "account.password-reset", target: target(person) });
      return json(res, 200, { temporaryPassword: made.temporaryPassword, expiresAt: made.expiresAt });
    }

    const parsed = changeBody.safeParse(await body(ctx));
    if (!parsed.success) return failed(ctx, 400, "serverError.people.invalidBody", "invalid_body");
    const change = parsed.data;
    const refusal = changeRefusal(actor, person, change, { ownerSet: people.owner() !== null, activeAdmins: activeAdmins() });
    if (refusal) return refused(ctx, refusal);
    let updated: Person;
    try {
      updated = people.update(person.id, change);
    } catch (error) {
      return peopleError(ctx, error);
    }
    const changed = (["name", "role", "status"] as const).filter((field) => updated[field] !== person[field]);
    if (changed.length) {
      deps.record(auth, {
        category: "people", action: "account.update", target: target(updated), changed,
        before: Object.fromEntries(changed.map((field) => [field, person[field]])), after: Object.fromEntries(changed.map((field) => [field, updated[field]])),
      });
    }
    return json(res, 200, { person: wire(updated) });
  };

  async function changeOwnPassword(ctx: RouteContext) {
    const { req, res, auth, json } = ctx;
    const person = auth.kind === "session" ? deps.host.personOf(auth.session) : undefined;
    if (auth.kind !== "session" || !person || !person.hasPassword) return failed(ctx, 404, "serverError.people.noAccount", "no_account");
    const source = requestSource(req);
    // The body first: a try is held only across the check itself, so a body that never finishes holds none (DECISIONS 112).
    const sent = await body(ctx);
    const attempt = deps.sessions.beginAttempt(source);
    if (!attempt.ok) return failed(ctx, 429, "serverError.signIn.tooMany", "too_many", { seconds: String(Math.ceil(attempt.retryAfterMs / 1000)) });
    try {
      const parsed = passwordBody.safeParse(sent);
      if (!parsed.success) return failed(ctx, 400, "serverError.password.missing", "missing");
      const changed = await deps.passwordSignIn.change(person.email, parsed.data.currentPassword, parsed.data.newPassword);
      if (!changed.ok) {
        const { reason } = changed;
        if (reason === "missing") return failed(ctx, 400, "serverError.password.missing", "missing");
        if (reason === "busy") return failed(ctx, 429, "serverError.signIn.tooMany", "too_many", { seconds: String(BUSY_RETRY_SECONDS) });
        if (reason === "weak") return failed(ctx, 400, "serverError.password.weak", "password_weak");
        if (reason === "same") return failed(ctx, 400, "serverError.password.same", "password_same");
        attempt.failed(person.email);
        return failed(ctx, 401, "serverError.password.wrong", "password_wrong");
      }
      attempt.signedIn(person.email);
      // Every session made before the new password ended with it, this one too: this browser gets a new one.
      const issued = deps.sessions.issue({ label: auth.session.label, scopes: [...auth.session.scopes], ...(auth.session.userId ? { userId: auth.session.userId } : {}), ...(auth.session.email ? { email: auth.session.email } : {}) });
      const secure = requestOrigin(req)?.startsWith("https://") === true;
      res.setHeader("set-cookie", serializeSessionCookie(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
      deps.record(auth, { category: "people", action: "account.password-change", target: target(person) });
      return json(res, 200, { session: issued.session });
    } finally {
      attempt.end();
    }
  }
}
