// The staff-list check as a route (docs/features/roles-and-access/SPEC-P34.md P5 §3.5, §3.6, S34-8): POST
// /api/people/import/dry-run reads an .xlsx sent as base64 and answers the plan, counts and problems only. It saves nothing,
// writes no admin activity and fires no live frame. POST /api/people/import, the import itself, waits for username sign-in
// (Slice 8): it answers 409 without reading the body. Both are people.create at `all` at the gate (ROUTE_ACCESS); the
// handler also needs a clinic person or the machine's owner on loopback. Off a clinic every route answers 404. Nothing here
// logs a cell, and a parser's message is dropped for its code.
import { z } from "zod";

import type { PeopleHost } from "../host/people-host.ts";
import type { PeopleStore } from "../people-store.ts";
import { ImportAliasError, ImportPlanError, planImport, type ImportWorld } from "../people-import/plan.ts";
import { IMPORT_FILE_MAX_BYTES, readStaffSheet, SheetError, type SheetErrorCode } from "../people-import/sheet.ts";
import type { RequestAuth } from "../request-auth.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const NO_PEOPLE = "Roles, permissions and department requests exist only on a clinic server whose people have accounts.";
const DRY_RUN = "/api/people/import/dry-run";
const IMPORT = "/api/people/import";
const BODY_MAX = 3_000_000;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const NAME = z.string().min(1).max(60);
const BODY = z.object({
  file: z.string().min(1),
  pilotDepartments: z.array(NAME).max(100).optional(),
  adminRoles: z.array(NAME).max(20).optional(),
  ownerRow: z.number().int().min(1).max(100_000).optional(),
}).strict();
const SHEET_ANSWERS: Record<SheetErrorCode, [number, UserErrorKey]> = {
  import_too_large: [413, "serverError.import.tooLarge"], import_unreadable: [400, "serverError.import.unreadable"],
  import_no_header: [400, "serverError.import.noHeader"], import_too_many_rows: [400, "serverError.import.tooManyRows"],
};

export interface PeopleImportRouteDeps {
  /** People are accounts here and someone signs in. */
  active(): boolean;
  people: Pick<PeopleStore, "get" | "list" | "owner" | "permissions">;
  /** The clinic's departments. */
  departments(): string[];
  host: Pick<PeopleHost, "personIdOf" | "ownerAuthority">;
}

export function createPeopleImportRoutes(deps: PeopleImportRouteDeps): RouteHandler {
  const { people, host } = deps;
  const failed = ({ json, res }: RouteContext, status: number, key: UserErrorKey, code: string, params?: Record<string, string>) =>
    json(res, status, { ...userError(key, params), code });
  /** A clinic person, or the machine's owner on loopback; Clinicle support and a service caller never check a list. */
  const mayCheck = (auth: RequestAuth) => {
    const me = host.personIdOf(auth);
    if (me) return people.get(me) !== undefined;
    return auth.kind === "loopback" && auth.trust !== "service" && host.ownerAuthority(auth);
  };
  const world = (): ImportWorld => ({
    departments: deps.departments(), roles: people.permissions.roles().map(({ id, name }) => ({ id, name })), aliases: people.permissions.aliases(),
    ownerSet: people.owner() !== null, accounts: people.list().filter(({ role }) => role !== "platform").length,
  });

  const dryRun = async (ctx: RouteContext) => {
    let tooLarge = false;
    const body = await ctx.readBody(ctx.req, BODY_MAX).catch((error: { status?: unknown }) => { tooLarge = error?.status === 413; return null; });
    if (tooLarge) return failed(ctx, 413, "serverError.import.tooLarge", "import_too_large");
    if (!mayCheck(ctx.auth)) return failed(ctx, 403, "serverError.import.forbidden", "import_forbidden");
    const request = BODY.safeParse(body);
    if (!request.success || !BASE64.test(request.data.file)) return failed(ctx, 400, "serverError.import.badRequest", "import_bad_request");
    const bytes = Buffer.from(request.data.file, "base64");
    if (bytes.length > IMPORT_FILE_MAX_BYTES) return failed(ctx, 413, "serverError.import.tooLarge", "import_too_large");
    const { pilotDepartments = [], adminRoles = [], ownerRow = null } = request.data;
    try {
      const plan = planImport(await readStaffSheet(bytes), world(), { pilotDepartments, adminRoles, ownerRow });
      return ctx.json(ctx.res, 200, { plan });
    } catch (error) {
      if (error instanceof SheetError) {
        const [status, key] = SHEET_ANSWERS[error.code];
        return failed(ctx, status, key, error.code);
      }
      if (error instanceof ImportPlanError) return failed(ctx, 400, "serverError.import.unknownDepartment", error.code, { department: error.department });
      if (error instanceof ImportAliasError) return failed(ctx, 400, "serverError.import.aliasAdminRole", error.code, { alias: error.alias });
      throw error;
    }
  };

  return async (ctx) => {
    if (ctx.method !== "POST" || (ctx.path !== DRY_RUN && ctx.path !== IMPORT)) return PASS;
    if (!deps.active()) return ctx.json(ctx.res, 404, { error: NO_PEOPLE, code: "no_people" });
    if (ctx.path === DRY_RUN) return dryRun(ctx);
    return mayCheck(ctx.auth) ? failed(ctx, 409, "serverError.import.needsUsernames", "import_needs_usernames")
      : failed(ctx, 403, "serverError.import.forbidden", "import_forbidden");
  };
}
