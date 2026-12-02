import { ACCESS_MAP_APPLY_PATH, ACCESS_MAP_LAYOUT_PATH, ACCESS_MAP_PATH, type AccessMapPerson, type AccessMapView } from "../../shared/access-map.ts";
import { AccessMapRefusal } from "../agent-platform/access-map.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import { PlatformError, type Principal } from "../agent-platform/principal.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface AccessMapRouteDeps {
  platform: AgentPlatform;
  principalOf(auth: RequestAuth): Principal;
  bots(): ReadonlyArray<{ id: string; name: string; description: string; hidden?: boolean; defaultBot?: unknown }>;
  people(): AccessMapPerson[];
  /** Clinicle support reads the map (decision 12) and changes nothing (SPEC-P34 P3 §3.1). */
  isPlatform?(auth: RequestAuth): boolean;
}

/** The map's own answers carry platform bot records, never sidebar bots, so the sidebar's per-viewer narrowing does not
 * apply to them. */
export const isAccessMapPath = (path: string) => path === ACCESS_MAP_PATH || path.startsWith(`${ACCESS_MAP_PATH}/`);

/** Support's map (decision 12): who may use which bot, without a bot's or team's description, the clinic's own words, as
 * routes/platform.ts leaves them out of support's roster (SPEC-P34 P3 §3.3). */
const withoutDescriptions = (view: AccessMapView): AccessMapView => ({
  ...view, bots: view.bots.map((bot) => ({ ...bot, description: "" })), teams: view.teams.map((team) => ({ ...team, description: "" })),
});

const METHODS = new Map([[ACCESS_MAP_PATH, "GET"], [ACCESS_MAP_APPLY_PATH, "POST"], [ACCESS_MAP_LAYOUT_PATH, "PUT"]]);

export function createAccessMapRoutes(deps: AccessMapRouteDeps): RouteHandler {
  const { platform } = deps;
  const map = platform.accessMap({
    bots: () => deps.bots().filter(({ hidden, defaultBot }) => !hidden && !defaultBot),
    people: deps.people,
  });

  return async ({ req, res, path, method, auth, json, readBody }) => {
    const expected = METHODS.get(path);
    if (!expected) return PASS;
    res.setHeader("Cache-Control", "private, no-store");
    const actor = deps.principalOf(auth);
    // As routes/agent-platform.ts: the live principal must be an administrator too, not only the session's scopes.
    const support = method === "GET" && deps.isPlatform?.(auth) === true;
    if (!allows(auth, "access-map.view", undefined, () => ownerOrAdmin(auth)) || (auth.kind === "session" && !actor.admin && !support)) {
      platform.audit.record({ actor, action: "api.refused", targetKind: "route", targetId: `${method} ${path}`.slice(0, 200), outcome: "denied" });
      return json(res, 403, { error: "Only an administrator can change who may use each bot." });
    }
    if (method !== expected) {
      res.setHeader("Allow", expected);
      return json(res, 405, { error: `Use ${expected} here.` });
    }
    try {
      if (method === "GET") return json(res, 200, support ? withoutDescriptions(map.view()) : map.view());
      const body: unknown = await readBody(req);
      return json(res, 200, method === "POST" ? map.apply(body, actor) : map.saveLayout(body, actor));
    } catch (error) {
      if (error instanceof AccessMapRefusal) {
        return json(res, error.status, {
          error: error.message, ...(error.index !== undefined ? { index: error.index } : {}), ...(error.view ? { view: error.view } : {}), ...(error.issues ? { issues: error.issues } : {}),
        });
      }
      if (error instanceof PlatformError) return json(res, error.status, { error: error.message, ...(error.issues ? { issues: error.issues } : {}) });
      if (error && typeof error === "object" && "status" in error && typeof error.status === "number") return json(res, error.status, { error: error instanceof Error ? error.message : "Request failed." });
      console.error(JSON.stringify({ event: "access_map_route_error", path, method, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return json(res, 500, { error: "The Access Map could not complete this request." });
    }
  };
}
