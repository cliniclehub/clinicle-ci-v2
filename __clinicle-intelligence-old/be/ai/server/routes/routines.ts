// A person's routines: the list and its runs as their VisibleSet shows them, making, changing, running and deleting one,
// and the wake hold. Who last wrote a routine decides what its runs may use (index.ts withRoutineWriter, the Cloud home's
// and the desktop owner's phones' author records). On a clinic a person's routine is recorded as theirs when they make
// it, and forgotten when it is deleted (S-7: G2's author is the creator, never the last writer).
import { routineForViewer, routineRunVisible, routineVisible, type VisibleSet } from "../bot-visibility.ts";
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import type { Phones } from "../host/phones.ts";
import type { TeamRoutines } from "../host/team-routines.ts";
import type { MoveFreeze } from "../move-freeze.ts";
import type { AccessHost } from "../permissions/access-host.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineModelRefusal, type RoutineModelChecks } from "../routine-input.ts";
import { routineRunsFor } from "../routine-run-window.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface RoutineRouteDeps {
  /** index.ts's routines, made after the routes are listed. */
  routines(): RoutineManager | null;
  visibleFor(auth: RequestAuth): VisibleSet;
  hiddenRoutineTarget(body: unknown, visible: VisibleSet): string | null;
  teamRoutines: Pick<TeamRoutines, "bodyRefusal" | "justMe">;
  routineModelChecks: RoutineModelChecks;
  actorKey(auth: RequestAuth & { kind: "session" }): string;
  withRoutineWriter<T>(writer: string, work: () => T): T;
  cloudRoutineAuthors: ReturnType<typeof createCloudRoutineAuthors> | null;
  cloudOwnerSession(auth: RequestAuth): boolean;
  cloudOwnerPerson(person: string | undefined): boolean;
  ownerOrAdmin(auth: RequestAuth): boolean;
  phones: Pick<Phones, "routineAuthors" | "routineEdited">;
  moveFreeze: Pick<MoveFreeze, "frozen">;
  ownerStartedRoutineRuns: Set<string>;
  cloudHome: boolean;
  cloudTeam: boolean;
  cloudOwnerKey: string | null;
  routineAuthors: Pick<AccessHost, "recordRoutineAuthor" | "forgetRoutineAuthor">;
}

export function createRoutineRoutes(deps: RoutineRouteDeps): RouteHandler {
  const { hiddenRoutineTarget, teamRoutines, routineModelChecks, actorKey, withRoutineWriter, cloudRoutineAuthors, cloudOwnerSession, cloudOwnerPerson,
    ownerOrAdmin, phones, moveFreeze, ownerStartedRoutineRuns, cloudHome: CLOUD_HOME, cloudTeam: CLOUD_TEAM, cloudOwnerKey: CLOUD_OWNER_KEY,
    routineAuthors } = deps;
  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext) => {
    const routines = deps.routines(), visible = deps.visibleFor(auth);
    if (path === "/api/routines" && method === "GET") {
      return json(res, 200, {
        routines: routines!.listRoutines().filter((routine) => routineVisible(routine, visible)).map((routine) => routineForViewer(routine, visible)),
        runs: routineRunsFor((from, to) => routines!.listRuns(from, to), url.searchParams).filter((run) => routineRunVisible(run, visible)),
      });
    }
    const routineBodyRefusal = (body: unknown, existing?: Routine): { status: number; error: string } | null => {
      const hidden = hiddenRoutineTarget(body, visible), notYours = teamRoutines.bodyRefusal(auth, body);
      return hidden ? { status: 404, error: hidden } : notYours ?? routineModelRefusal(body, routineModelChecks, existing);
    };
    if (path === "/api/routines" && method === "POST") {
      const body = await readBody(req);
      const refused = routineBodyRefusal(body); if (refused) return json(res, refused.status, { error: refused.error });
      const writer = auth.kind === "session" ? actorKey(auth) : CLOUD_NOBODY_KEY;
      const routine = withRoutineWriter(writer, () => routines!.create(teamRoutines.justMe(auth, body)));
      if (cloudRoutineAuthors && cloudOwnerSession(auth)) cloudRoutineAuthors.record(routine.id, routine);
      cloudRoutineAuthors?.wrote(routine.id, writer);
      if (ownerOrAdmin(auth)) phones.routineAuthors?.record(routine.id, routine);
      routineAuthors.recordRoutineAuthor(auth, routine.id);
      return json(res, 201, { routine });
    }
    if (path === "/api/routines/wake" && method === "GET") {
      return json(res, 200, moveFreeze.frozen() ? { hold: false } : routines!.wakeHold());
    }
    let routineMatch = path.match(/^\/api\/routines\/([\w-]+)\/run$/);
    if (routineMatch && method === "POST") {
      const run = routines!.runNow(routineMatch[1]);
      if (run && (CLOUD_HOME ? cloudOwnerSession(auth) : ownerOrAdmin(auth))) ownerStartedRoutineRuns.add(run.id);
      return run ? json(res, 201, { run }) : json(res, 404, { error: "no such routine" });
    }
    routineMatch = path.match(/^\/api\/routines\/([\w-]+)$/);
    if (routineMatch && method === "PATCH") {
      const body = await readBody(req);
      const refused = routineBodyRefusal(body, routines!.listRoutines().find((candidate) => candidate.id === routineMatch![1])); if (refused) return json(res, refused.status, { error: refused.error });
      const authors = cloudRoutineAuthors ?? phones.routineAuthors;
      const before = authors ? routines!.listRoutines().find((candidate) => candidate.id === routineMatch![1]) : undefined;
      const wasOwners = Boolean(before && authors?.authored(before.id, before));
      const previous = cloudRoutineAuthors?.writer(routineMatch[1]);
      // A fingerprint that no longer matches means someone else changed what the routine runs; only the owner rewriting its instructions renews it.
      const ownerWriterOnly = CLOUD_OWNER_KEY !== null && previous === CLOUD_OWNER_KEY && !cloudRoutineAuthors?.recorded(routineMatch[1]);
      const ownerAuthors = cloudOwnerSession(auth) && (wasOwners || ownerWriterOnly ||
        (body && typeof body === "object" && "prompt" in body));
      const writer = ownerAuthors && CLOUD_OWNER_KEY ? CLOUD_OWNER_KEY
        : previous === CLOUD_OUTSIDE_KEY && !(body && typeof body === "object" && "prompt" in body) ? previous
        : auth.kind === "session" && (!cloudOwnerSession(auth) || (CLOUD_TEAM && previous === CLOUD_OUTSIDE_KEY)) ? actorKey(auth)
          : previous && !cloudOwnerPerson(previous) ? previous : CLOUD_NOBODY_KEY;
      const routine = withRoutineWriter(writer, () => routines!.update(routineMatch![1], teamRoutines.justMe(auth, body, routineMatch![1])));
      // Anyone else's edit, of any field, makes the routine no longer the owner's until the owner rewrites it; off a Cloud home the same for the desktop owner's phones.
      if (routine) phones.routineEdited(auth, routine, wasOwners || Boolean(body && typeof body === "object" && "prompt" in body));
      if (routine && cloudRoutineAuthors) {
        if (!cloudOwnerSession(auth)) cloudRoutineAuthors.forget(routine.id);
        else if (ownerAuthors) cloudRoutineAuthors.record(routine.id, routine);
        cloudRoutineAuthors.wrote(routine.id, writer);
      }
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such routine" });
    }
    if (routineMatch && method === "DELETE") {
      const removed = routines!.remove(routineMatch[1]);
      if (removed) (cloudRoutineAuthors ?? phones.routineAuthors)?.remove(routineMatch[1]);
      if (removed) routineAuthors.forgetRoutineAuthor(routineMatch[1]);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such routine" });
    }
    if (path === "/api/routine-runs/seen-all" && method === "POST") {
      return json(res, 200, { runs: routines!.markAllSeen((run) => routineVisible(run, visible)) });
    }
    const runMatch = path.match(/^\/api\/routine-runs\/([\w-]+)\/(cancel|seen)$/);
    if (runMatch && method === "POST") {
      const run = runMatch[2] === "cancel"
        ? await routines!.cancelRun(runMatch[1])
        : routines!.markSeen(runMatch[1]);
      return run ? json(res, 200, { run }) : json(res, 404, { error: "no such active run" });
    }
    return PASS;
  };
}
