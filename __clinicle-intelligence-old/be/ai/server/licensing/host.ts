import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { PERSON_SESSION_PREFIX, type PeopleStore, type PersonRole } from "../people-store.ts";
import { provesSameOrigin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { LicenseError, MAX_LICENSE_BYTES, MAX_TRUST_BYTES, readTrust, uuid, version } from "./protocol.ts";
import { openLicensing, type Licensing } from "./store.ts";

// The clinic's owner (its super admin) and Clinicle support. Nobody else installs or reads a license.
const licenseRoles: ReadonlySet<PersonRole> = new Set(["owner", "platform"]);
const configSchema = z.strictObject({
  trustFile: z.string().refine(isAbsolute),
  expectedCustomer: uuid.optional(),
  warningDays: z.number().int().min(0).max(365).default(30),
  clockToleranceSeconds: z.number().int().min(0).max(900).default(120),
  requiredFeatures: z.array(z.literal("agent.run")).max(1).default([]),
});

function readOperatorJson(path: string, limit: number): unknown {
  if (!isAbsolute(path)) throw new Error("Licensing configuration paths must be absolute");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit || (process.platform !== "win32" && (info.mode & 0o022))) {
      throw new Error("Insecure licensing configuration file");
    }
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > limit) throw new Error("Oversized licensing configuration file");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally { closeSync(fd); }
}

/** The signed-in password account that may manage the license, by its role as it is now; null for anyone else. */
export function licensePrincipal(auth: RequestAuth, people: Pick<PeopleStore, "get">) {
  if (auth.kind !== "session" || auth.via === "ticket" || auth.session.token
    || !auth.session.userId?.startsWith(PERSON_SESSION_PREFIX)) return null;
  const id = auth.session.userId.slice(PERSON_SESSION_PREFIX.length);
  const person = people.get(id);
  return person?.status === "active" && licenseRoles.has(person.role) ? id : null;
}

const actions = new Set([
  "GET /api/licensing", "GET /api/licensing/history", "GET /api/licensing/audit",
  "POST /api/licensing/request", "POST /api/licensing/preview", "POST /api/licensing/import",
]);

type Principal = (auth: RequestAuth) => string | null;

// Requests that run a model without an agent turn. A trailing remainder matches because the handlers ignore it.
const modelRequest = /^\/api\/(?:bots\/[\w-]+\/knowledge\/ask$|live\/session$|(?:bots|groups)\/[\w-]+\/queue\/[\w-]+\/steer$|agent-platform\/(?:analytics\/ask|semantic\/(?:resolve|onboarding(?:$|\/(?:$|\/)|\/[^/]+\/(?:retry|advance))|runs\/[^/]+\/resume|clarifications\/[^/]+\/(?:answer|approve|reject|resolve-conflict)|definitions\/[^/]+\/(?:approve|reject))|sql\/snapshots\/[^/]+\/propose)(?:\/|$))/;

function createLicensingRoutes(service: Licensing | null, grant: Principal, imported: () => void): RouteHandler {
  const windows = new Map<string, { until: number; attempts: number }>();
  let uploads = 0;
  return async ({ req, res, path, method, auth, url, json, readBody }) => {
    if (method === "GET" && path === "/api/licensing/access") {
      res.setHeader("cache-control", "no-store");
      const allowed = grant(auth) !== null;
      return json(res, 200, { read: allowed, import: allowed, exportRequest: allowed, audit: allowed });
    }
    if (!actions.has(`${method} ${path}`)) return PASS;
    res.setHeader("cache-control", "no-store");
    const actor = grant(auth);
    if (!actor || (method === "POST" && auth.kind === "session" && auth.via === "cookie" && !provesSameOrigin(req))) {
      return json(res, 403, { code: "forbidden", error: "Your account does not have permission to perform this licensing action." });
    }
    if (!service) return json(res, 503, { code: "license_unavailable", error: "Licensing is unavailable. Check the server configuration." });
    try {
      if (method === "GET") {
        if (path === "/api/licensing") return json(res, 200, service.snapshot());
        const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER + 1);
        if (!Number.isInteger(before) || before < 1 || before > Number.MAX_SAFE_INTEGER + 1) {
          throw new LicenseError("cursor", "The history cursor is invalid.", 400);
        }
        const rows = path.endsWith("/history") ? service.history(before) : service.audit(before);
        return json(res, 200, { rows, next: rows.length === 50 ? rows[49].sequence ?? rows[49].id : null });
      }
      const now = performance.now();
      for (const [id, entry] of windows) if (entry.until <= now) windows.delete(id);
      const entry = windows.get(actor) ?? { until: now + 60_000, attempts: 0 };
      if (entry.attempts >= 20 || uploads >= 4) {
        res.setHeader("retry-after", String(Math.max(1, Math.ceil((entry.until - now) / 1000))));
        throw new LicenseError("rate_limit", "Too many licensing requests. Try again shortly.", 429);
      }
      entry.attempts++;
      windows.set(actor, entry);
      if (path.endsWith("/request")) {
        const request = service.activationRequest(actor);
        if (!request) throw new LicenseError("clock", "Correct the server clock before exporting an activation request.", 409);
        return json(res, 200, request);
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
        throw new LicenseError("content_type", "Send the license as JSON.", 415);
      }
      uploads++;
      try {
        let body: unknown;
        try { body = await readBody(req, MAX_LICENSE_BYTES + 128); }
        catch (error) {
          if ((error as { status?: number }).status === 413) throw new LicenseError("oversized", "The license file is too large.", 413);
          throw new LicenseError("malformed", "The license upload could not be read.", 400);
        }
        const parsed = z.strictObject({ artifact: z.string() }).safeParse(body);
        if (!parsed.success) throw new LicenseError("malformed", "Select a signed license file.", 400);
        const preview = path.endsWith("/preview");
        const license = service.activate(parsed.data.artifact, actor, preview);
        if (!preview) imported();
        return json(res, 200, { license });
      } finally { uploads--; }
    } catch (error) {
      const safe = error instanceof LicenseError ? error : new LicenseError("license_unavailable", "Licensing is temporarily unavailable.", 503);
      return json(res, safe.status, { code: safe.code, error: safe.message });
    }
  };
}

export function createLicensingHost(options: { configFile?: string; dataDir: string; appVersion: string; people: Pick<PeopleStore, "get">; changed?(): void }) {
  let cfg: z.infer<typeof configSchema> | undefined;
  let service: Licensing | null = null;
  if (options.configFile) {
    try {
      cfg = configSchema.parse(readOperatorJson(options.configFile, 64 * 1024));
      const trust = readTrust(readOperatorJson(cfg.trustFile, MAX_TRUST_BYTES));
      service = openLicensing(join(options.dataDir, "licensing", "state.db"), {
        applicationVersion: version.parse(options.appVersion), expectedCustomer: cfg.expectedCustomer,
        requiredFeatures: cfg.requiredFeatures, warningDays: cfg.warningDays,
        clockToleranceMs: cfg.clockToleranceSeconds * 1000, trust,
      });
    } catch {
      service?.close();
      service = null;
      console.error("Clinicle Intelligence licensing is unavailable. Check the operator configuration, public trust and state database.");
    }
  }
  const enforceAgentRuns = Boolean(options.configFile && (!cfg || cfg.requiredFeatures.includes("agent.run")));
  let restricted = enforceAgentRuns;
  function refresh(announce: boolean) {
    let entitled = false;
    try { entitled = service?.snapshot().entitlements.some(item => item.id === "agent.run" && item.enabled) === true; }
    catch { /* The next enforcement check also fails closed. */ }
    const next = enforceAgentRuns && !entitled;
    if (next === restricted) return;
    restricted = next;
    if (announce) {
      try { options.changed?.(); }
      catch { console.warn("Could not publish the updated licensing status."); }
    }
  }
  function requireFeature(feature: string) {
    if (!options.configFile) return;
    if (service) return service.require(feature);
    if (!cfg || cfg.requiredFeatures.includes(feature as "agent.run")) {
      throw new LicenseError("license_unavailable", "Licensing is unavailable. Check the server configuration.", 503);
    }
  }
  refresh(false);
  const monitor = service && setInterval(() => refresh(true), 60_000).unref();
  // Its own handler because it has to run before any handler that could answer these requests.
  const gate: RouteHandler = async ({ res, path, method, json }) => {
    if (method !== "POST" || !modelRequest.test(path)) return PASS;
    try { requireFeature("agent.run"); }
    catch (error) {
      const safe = error instanceof LicenseError ? error : new LicenseError("license_unavailable", "Licensing is temporarily unavailable.", 503);
      return json(res, safe.status, { code: safe.code, error: safe.message });
    }
    return PASS;
  };
  return {
    gate,
    routes: createLicensingRoutes(service, (auth) => cfg ? licensePrincipal(auth, options.people) : null,
      () => refresh(true)),
    agentRunsRestricted: () => restricted,
    require: requireFeature,
    close() {
      if (monitor) clearInterval(monitor);
      service?.close();
    },
  };
}
