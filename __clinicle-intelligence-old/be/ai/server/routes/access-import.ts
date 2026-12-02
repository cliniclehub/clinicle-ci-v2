// The API tools checked by role (docs/features/roles-and-access/SPEC-P34.md P4 §3.3 rows P4-2 to P4-4, F2): the list of
// registered tools (the system's own registrations of a new connection among them, S34-2) and of the configured custom MCP
// servers and task tools that could be; registering one, or renaming it, and unregistering it. A registered tool is used
// only by those who hold clinic-data.use on it (permissions/access-host.ts); an unregistered one keeps today's rules. Writes
// are an admin's (data-sources.edit at the gate, S-2) who also holds access.edit at `all`, or the machine's owner on
// loopback; each writes one admin-activity row under people (§3.4), and the people.db commit fires the `access` frame. Off a
// clinic every route answers 404.
// The role import (row P4-1, R1): a mapping file's roles and the grants its approved areas give, as a dry run, then all or
// nothing in one store batch at the version the dry run read (permissions/role-import.ts). A re-import only adds; a held
// or phi area refuses the whole file (S34-6), and so does any role the guard rails refuse as the editor (S34-3 among them).
// A version-2 file's aliases replace the saved ones in that batch (SPEC-LEFTOVERS L8).
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

import type { ApiToolRow } from "../../shared/access.ts";
import { heldAreaIds, roleMappingSchema } from "../../shared/role-mapping.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { PeopleHost } from "../host/people-host.ts";
import type { PeopleStore } from "../people-store.ts";
import { parseApiToolId, type ApiToolRef } from "../permissions/api-tools.ts";
import type { PermissionKey } from "../permissions/catalog.ts";
import { LOCAL_EDITOR } from "../permissions/guard.ts";
import { resolve } from "../permissions/resolve.ts";
import { HELD_AREAS, holdsMedicalRecords, planImport } from "../permissions/role-import.ts";
import { PermissionStoreError, type PermissionWrite } from "../permissions/store.ts";
import { createAccessViews, roleRows, type Editor } from "../permissions/views.ts";
import type { RequestAuth } from "../request-auth.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { GUARD_WORDS } from "./access.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const NO_PEOPLE = "Roles, permissions and department requests exist only on a clinic server whose people have accounts.";
const API_TOOL = /^\/api\/access\/api-tools(?:\/([^/]{5,400}))?$/;
const NAME = z.object({ name: z.string().trim().min(1).max(100) }).strict();
const IMPORT = "/api/access/roles/import";
const IMPORT_BODY_MAX = 1_000_000;
const IMPORT_BODY = z.object({ mapping: z.unknown(), version: z.string().max(20).optional(), dryRun: z.literal(true).optional() }).strict();

export interface AccessImportRouteDeps {
  /** People are accounts here and someone signs in. */
  active(): boolean;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  people: Pick<PeopleStore, "get" | "list" | "owner" | "permissions">;
  host: Pick<PeopleHost, "allows" | "ownerAuthority" | "personIdOf" | "isPlatform" | "held" | "check" | "itemsOf" | "lockedItem">;
  /** The custom MCP servers in Settings → MCP servers, by name. */
  mcpServers(): readonly string[];
  /** The agent platform's task tools. */
  taskTools(): ReadonlyArray<{ id: string; name: string }>;
  /** clinic.access.heldAreas: HELD_AREAS when unset (S34-6). */
  heldAreas?(): readonly string[] | undefined;
}

export function createAccessImportRoutes(deps: AccessImportRouteDeps): RouteHandler {
  const { people, host } = deps;
  const store = people.permissions;
  const failed = ({ json, res }: RouteContext, status: number, key: UserErrorKey, code: string, params?: Record<string, string>) =>
    json(res, status, { ...userError(key, params), code });
  const present = (ref: ApiToolRef) => (ref.kind === "task" ? deps.taskTools().some((tool) => tool.id === ref.id) : deps.mcpServers().includes(ref.server));
  const rowOf = (id: string, name: string, registered: boolean, auto = false): ApiToolRow | null => {
    const ref = parseApiToolId(id);
    return ref && { id, name, kind: ref.kind, registered, present: present(ref), ...(auto ? { auto: true as const } : {}) };
  };
  const tools = (): ApiToolRow[] => {
    const registered = store.apiTools();
    const ids = new Set(registered.map(({ id }) => id));
    return [...registered.map(({ id, name, createdBy }) => rowOf(id, name, true, createdBy === "system")),
      ...deps.mcpServers().filter((server) => !ids.has(`mcp:${server}`)).map((server) => rowOf(`mcp:${server}`, server, false)),
      ...deps.taskTools().filter((tool) => !ids.has(tool.id)).map((tool) => rowOf(tool.id, tool.name, false))].flatMap((row) => row ?? []);
  };

  const { worldOf } = createAccessViews({ people, host });
  /** A clinic person, or the machine's owner on loopback; Clinicle support never imports. */
  const editorOf = (auth: RequestAuth): Editor | null | "unavailable" => {
    if (auth.kind === "session" && host.isPlatform(auth)) return null;
    const me = host.personIdOf(auth);
    const person = me ? people.get(me) : undefined;
    if (person) {
      const { facts, resolved } = host.held(person);
      return resolved ? { resolved, facts } : "unavailable";
    }
    return auth.kind === "loopback" && auth.trust !== "service" && host.ownerAuthority(auth) ? { resolved: LOCAL_EDITOR, facts: null } : null;
  };

  const importRoles = async (ctx: RouteContext) => {
    const { auth, json, res } = ctx;
    let tooLarge = false;
    const body = await ctx.readBody(ctx.req, IMPORT_BODY_MAX).catch((error: { status?: unknown }) => { tooLarge = error?.status === 413; return null; });
    if (tooLarge) return failed(ctx, 413, "serverError.access.importTooLarge", "too_large");
    // §B-3.9: the editor as they are once the body is in.
    const editor = editorOf(auth);
    if (editor === "unavailable") return failed(ctx, 503, "serverError.access.unavailable", "access_unavailable");
    if (!editor || !resolve(editor.resolved, "access.create").allowed || !resolve(editor.resolved, "access.edit").allowed) {
      return failed(ctx, 403, "serverError.access.forbidden", "access_forbidden");
    }
    const request = IMPORT_BODY.safeParse(body);
    const parsed = request.success ? roleMappingSchema.safeParse(request.data.mapping) : null;
    if (!parsed?.success) {
      const path = parsed?.error.issues[0]?.path.join(".");
      return failed(ctx, 400, "serverError.access.badMapping", "bad_mapping", path ? { path } : undefined);
    }
    const mapping = parsed.data;
    const heldIds = deps.heldAreas?.() ?? HELD_AREAS;
    // The file's held areas go back with every answer: the app cannot read clinic.access.heldAreas (S34-6).
    const held = heldAreaIds(mapping, heldIds);
    if (holdsMedicalRecords(mapping, heldIds)) return json(res, 400, { ...userError("serverError.access.areaPhi"), code: "area_phi", held });
    const planned = () => {
      const version = store.generation();
      return { version, ...planImport(mapping, editor.resolved, { ...worldOf(editor), roles: store.roles(), aliases: store.aliases(), newId: () => `r_${randomBytes(12).toString("base64url")}` }, GUARD_WORDS) };
    };
    const now = planned();
    const answer = (status: number, current: ReturnType<typeof planned>, applied: boolean, more: object = {}) =>
      json(res, status, { ...more, plan: current.plan, version: String(current.version), applied, held });
    const words = (key: UserErrorKey, code: string, params?: Record<string, string>) => ({ ...userError(key, params), code });
    if (request.data!.dryRun) return answer(200, now, false);
    const stale = () => answer(409, planned(), false, words("serverError.access.stale", "access_stale"));
    if (request.data!.version !== undefined && request.data!.version !== String(now.version)) return stale();
    if (now.refusal) return answer(now.refusal.status, now, false, words(now.refusal.errorKey, now.refusal.code, now.refusal.errorParams));
    if (now.writes.length === 0) return answer(200, now, false);
    const by = editor.facts?.id ?? "cli";
    const before = new Map(now.changes.map(({ roleId, created }) => [roleId, created ? [] : store.grantsOf("role", roleId)]));
    try {
      store.write(now.version, { kind: "batch", writes: now.writes }, by);
    } catch (error) {
      if (!(error instanceof PermissionStoreError)) throw error;
      if (error.code === "access_stale") return stale();
      if (error.code === "limit_reached") return answer(409, now, false, words("serverError.access.limit", "limit_reached", { max: String(error.max) }));
      if (error.code === "role_name_taken") return answer(409, now, false, words("serverError.access.roleNameTaken", "role_name_taken", { name: "" }));
      return answer(400, now, false, words("serverError.access.badChange", "bad_change"));
    }
    for (const { roleId, name, created, set } of now.changes) {
      const target = { kind: "role", id: roleId, name: store.role(roleId)?.name ?? name };
      if (created) deps.record(auth, { category: "people", action: "role.create", target, after: { name: target.name } });
      if (set.length > 0) deps.record(auth, { category: "people", action: "role.update", target, changed: ["permissions"], ...roleRows(before.get(roleId)!, set) });
    }
    const totals = now.plan.totals;
    deps.record(auth, { category: "people", action: "role.import", target: { kind: "role", id: "import" },
      after: { created: totals.create, updated: totals.update, grants: totals.grants, ...(now.plan.aliases ? { aliases: now.plan.aliases.count } : {}), mapping: createHash("sha256").update(JSON.stringify(mapping)).digest("hex").slice(0, 16) } });
    return answer(200, { ...now, version: store.generation() }, true);
  };

  return async (ctx) => {
    const { res, path, method, auth, json } = ctx;
    if (path === IMPORT && method === "POST") return deps.active() ? importRoles(ctx) : json(res, 404, { error: NO_PEOPLE, code: "no_people" });
    const match = API_TOOL.exec(path);
    const raw = match?.[1];
    if (!match || (raw === undefined ? method !== "GET" : method !== "PUT" && method !== "DELETE")) return PASS;
    if (!deps.active()) return json(res, 404, { error: NO_PEOPLE, code: "no_people" });
    const body = method === "PUT" ? await ctx.readBody(ctx.req, 16_000).catch(() => null) : undefined;
    // A person session's permissions, or the machine's owner on loopback; weighed once the body is in (§B-3.9).
    const holds = (key: PermissionKey) => host.allows(auth, key, undefined, () => auth.kind === "loopback" && auth.trust !== "service" && host.ownerAuthority(auth));
    if (!(raw === undefined ? holds("access.view") : holds("data-sources.edit") && holds("access.edit"))) {
      return failed(ctx, 403, "serverError.access.forbidden", "access_forbidden");
    }
    if (raw === undefined) return json(res, 200, { tools: tools() });

    let id = "";
    try { id = decodeURIComponent(raw); } catch { /* not an id */ }
    const by = host.personIdOf(auth) ?? "cli";
    /** False when the store refused the change, which is then answered. */
    const written = (change: PermissionWrite) => {
      try {
        store.write(store.generation(), change, by);
        return true;
      } catch (error) {
        if (!(error instanceof PermissionStoreError)) throw error;
        if (error.code === "limit_reached") failed(ctx, 409, "serverError.access.limit", "limit_reached", { max: String(error.max) });
        else if (error.code === "api_tool_unknown") failed(ctx, 404, "serverError.access.apiToolUnknown", "api_tool_unknown");
        else if (error.code === "access_stale") failed(ctx, 409, "serverError.access.stale", "access_stale");
        else failed(ctx, 400, "serverError.access.badChange", "bad_change");
        return false;
      }
    };

    if (method === "DELETE") {
      const stored = store.apiTools().find((tool) => tool.id === id);
      if (!stored) return failed(ctx, 404, "serverError.access.apiToolUnknown", "api_tool_unknown");
      if (!written({ kind: "apiTool.delete", id })) return;
      deps.record(auth, { category: "people", action: "api-tool.unregister", target: { kind: "api-tool", id, name: stored.name } });
      return void res.writeHead(204).end();
    }
    const ref = parseApiToolId(id);
    if (!ref) return failed(ctx, 400, "serverError.access.apiToolInvalid", "api_tool_invalid");
    if (!present(ref)) return failed(ctx, 404, "serverError.access.apiToolUnknown", "api_tool_unknown");
    const parsed = NAME.safeParse(body);
    if (!parsed.success) return failed(ctx, 400, "serverError.access.badChange", "bad_change");
    const { name } = parsed.data;
    if (!written({ kind: "apiTool.set", id, name })) return;
    deps.record(auth, { category: "people", action: "api-tool.register", target: { kind: "api-tool", id, name } });
    return json(res, 200, rowOf(id, name, true));
  };
}
