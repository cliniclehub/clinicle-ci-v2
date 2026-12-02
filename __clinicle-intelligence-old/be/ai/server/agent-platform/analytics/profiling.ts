import type { Classification, ColumnProfile, DiscoveredObject, ProfileStrategy, SqlRowFilter } from "../../../shared/agent-platform.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import { profileWithoutValues, safeError, type SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import type { Discovery } from "./discovery.ts";

export interface ProfilePolicy {
  /** Rows read per object, at most 100,000. */
  sampleRows: number;
  /** Values kept per categorical column, at most 50. */
  topValues: number;
  timeoutMs: number;
  /** Per-column classification decided by a person; it wins over the name heuristics. */
  classifications?: Record<string, Classification>;
  /** A tenant fence to profile within, bound like a query's row filter; mapping sets on the connection add theirs. */
  rowFilter?: { column: string; source: "workspace" | "person_email" };
  /** The whole profile's time budget: value queries not started by then are skipped and said so. 120 s when absent. */
  budgetMs?: number;
  /** Value queries running at once, 1 to 4; 2 when absent. */
  concurrency?: number;
}

/** An integer column with at most this many distinct values in the sample is a code (a status, a priority): its values
 * are counted like a short text code's, so a person can be asked what each one means. */
export const CODE_CARDINALITY = 30;

export const SAMPLE_METHOD = "first rows in the server's own order (TOP n): fast and bounded, not a random sample";

const NUMERIC = new Set(["int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real", "money", "smallmoney"]);
const TEMPORAL = new Set(["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time"]);
const CHARACTER = new Set(["char", "varchar", "nchar", "nvarchar"]);
const INTEGER = new Set(["int", "bigint", "smallint", "tinyint"]);

const set = (words: string) => new Set(words.split(/\s+/u).filter(Boolean));
/** Never sampled, whatever else the name says. */
const SECRET = set("password passwd pwd token secret apikey salt otp pin");
const CONTACT = set("email mail phone mobile msisdn fax telephone tel address street postcode zip postal username login");
const PERSONAL_ID = set("ssn passport iban mrn nhs nid national card cardnumber license licence");
const BIRTH = set("birth dob birthdate birthday");
const PAY = set("salary wage wages payroll");
/** Health data: a diagnosis or a clinical note is never sampled, even as a short code. */
const CLINICAL = ["diagnos", "icd", "complaint", "symptom", "prescri", "medication", "allerg", "treatment", "clinical", "disease", "illness", "medical"];
/** Words for people: a column that is only such a word (`doctor`, `patient`) or such a word with a name holds a person's name. */
const PERSON = set(`patient doctor physician provider staff nurse employee customer client member user person recipient sender guardian consultant
  surgeon dentist therapist practitioner clinician pharmacist contact author assignee owner manager worker caregiver visitor attendee`);
const NAME = set("name fullname firstname lastname surname forename givenname familyname middlename nickname initials");
/** Organisations and things: their names are business dimensions (`ClinicName`, `insurance_provider`) and are sampled. */
const THING = set(`clinic department dept branch specialty speciality city country region area district governorate site location facility hospital
  ward unit service product company organisation organization org payer insurer insurance plan category type status file table column brand vendor
  supplier team group role program programme project course item test procedure drug room center centre practice network channel campaign source segment
  tier level class kind visit appointment invoice`);
/** Attributes of a person that are not the person (`patient_gender`, `user_role`): grouped, not named. */
const ATTRIBUTE = set("gender sex age role title count total band language type status category city country region group");
const ID = set("id key guid uuid code number no num nr ref reference identifier");
const NOT_ID = set("paid unpaid prepaid valid invalid void fluid rapid covid liquid acid avoid humid android squid solid vivid lucid hybrid pyramid orchid");
const TEXT = set("text body message note comment content description subject remark summary details narrative feedback");
const TENANT = set("tenant workspace");

/** A column name as lowercase words: `ClinicName` → clinic name, `patient_code` → patient code, `PatientMRN` → patient mrn. */
export function nameTokens(name: string): string[] {
  return name.replace(/([a-z\d])([A-Z])/gu, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2").toLowerCase()
    .split(/[^a-z0-9]+/u).filter(Boolean);
}

const singular = (word: string) => word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
const hits = (tokens: readonly string[], words: Set<string>) => tokens.some((token) => words.has(token) || words.has(singular(token)));

/** A name that looks like a tenant fence (`TenantId`, `workspace_id`): profiling must not read across it unfenced. */
export const looksLikeTenant = (name: string) => hits(nameTokens(name), TENANT);

/** How a column may be profiled: personal data, clinical details and free text never yield values; the person's classification
 * wins. `objectName` tells a bare `name` of `dbo.clinics` (an organisation) from one of `dbo.patients` (a person). */
export function strategyFor(column: DiscoveredObject["columns"][number], classification?: Classification, objectName?: string): { strategy: ProfileStrategy; reason: string } {
  const type = column.type.toLowerCase();
  if (classification === "confidential" || classification === "restricted") return { strategy: "schema_only", reason: `classified ${classification}` };
  if (!classification) {
    const tokens = nameTokens(column.name);
    const joined = tokens.join("");
    if (hits(tokens, SECRET)) return { strategy: "schema_only", reason: "the name suggests a secret" };
    if (hits(tokens, CONTACT) || joined === "email" || /^e_?mail/u.test(column.name.toLowerCase())) return { strategy: "schema_only", reason: "the name suggests a person's contact details" };
    if (hits(tokens, PERSONAL_ID)) return { strategy: "schema_only", reason: "the name suggests a personal or government identifier" };
    if (hits(tokens, BIRTH)) return { strategy: "schema_only", reason: "the name suggests a date of birth" };
    if (hits(tokens, PAY)) return { strategy: "schema_only", reason: "the name suggests a person's pay" };
    if (tokens.some((token) => CLINICAL.some((prefix) => token.startsWith(prefix)))) return { strategy: "schema_only", reason: "clinical details (health data): never sampled" };
    const person = hits(tokens, PERSON);
    const thing = hits(tokens, THING);
    const named = hits(tokens, NAME) || /^(?:full|first|last|given|family|middle|display|nick)?name$/u.test(joined);
    if (person && !thing) {
      if (hits(tokens, ID) || type === "uniqueidentifier") return { strategy: "schema_only", reason: "an identifier of a person" };
      if (named || (CHARACTER.has(type) && !hits(tokens, ATTRIBUTE))) return { strategy: "schema_only", reason: "a person's name" };
    }
    if (named && !person && !thing) {
      const organisational = objectName ? hits(nameTokens(objectName.split(".").pop() ?? ""), THING) : false;
      if (!organisational) return { strategy: "schema_only", reason: "a name that may be a person's" };
    }
  }
  if (type === "bit") return { strategy: "categorical", reason: "a yes/no flag" };
  const tokens = nameTokens(column.name);
  const last = tokens.at(-1) ?? "";
  // Only types SQL Server can count and measure: `RowVersionKey timestamp` or `DocumentRef xml` named like an identifier
  // made the whole profile fail on COUNT(DISTINCT) or LEN (V1 and the first V2 looked at the name alone).
  const countable = NUMERIC.has(type) || CHARACTER.has(type) || type === "uniqueidentifier";
  if (countable && (type === "uniqueidentifier" || ID.has(last) || (/^[a-z]+id$/iu.test(column.name) && !NOT_ID.has(column.name.toLowerCase())))) {
    return { strategy: "identifier", reason: "an identifier: format and uniqueness only" };
  }
  if (TEMPORAL.has(type)) return { strategy: "temporal", reason: "a date or time" };
  if (NUMERIC.has(type)) return { strategy: "numeric", reason: "a number" };
  if (CHARACTER.has(type)) {
    if (column.maxLength === -1 || (column.maxLength ?? 0) > 100 || hits(tokens.slice(-1), TEXT)) return { strategy: "free_text", reason: "free text: structure only" };
    return { strategy: "categorical", reason: "a short text code" };
  }
  return { strategy: "schema_only", reason: `type ${type} is not profiled` };
}

const quote = (name: string) => `[${name.replace(/\]/gu, "]]")}]`;
const objectSql = (name: string) => name.split(".").map(quote).join(".");
const asNumber = (value: unknown) => value === null || value === undefined ? null : Number(value);
const asText = (value: unknown) => value === null || value === undefined ? null : String(value);

export type Profiler = ReturnType<typeof createProfiler>;

export function createProfiler(deps: { platform: PlatformDb; audit: Audit; sql: SqlConnectors; discovery: Discovery; now?: () => number }) {
  const { platform, audit, sql, discovery } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  /** The filters every mapping set on the same connection puts on this object (latest and approved). */
  function mappedFiltersOf(connectorId: string, objectName: string): SqlRowFilter[] {
    return sql.listMappingSets().filter((set) => set.connectorId === connectorId).flatMap((set) => [set, sql.approvedMappingSet(set.id)])
      .flatMap((version) => version?.definition.objects.find((entry) => sqlObjectKey(entry.name) === sqlObjectKey(objectName))?.rowFilter ?? []);
  }
  /** Row filters on this object: the request's, and every mapping set's on the same connection (latest and approved). A
   * filter by department or clinic role is no fence here: such an object is profiled for structure only (rowsDiffer). */
  function rowFiltersOf(connectorId: string, objectName: string, requested?: ProfilePolicy["rowFilter"]) {
    const found = new Map<string, { column: string; source: "workspace" | "person_email" }>();
    for (const filter of [...(requested ? [requested] : []), ...mappedFiltersOf(connectorId, objectName)]) {
      if (filter.source === "workspace" || filter.source === "person_email") found.set(`${filter.column.toLowerCase()}|${filter.source}`, { column: filter.column, source: filter.source });
    }
    return [...found.values()];
  }
  /** S34-4: a mapping set shows this object's rows by department or clinic role, so a sample of all its rows would put other
   * departments' values into everyone's profile and value index. */
  const rowsDiffer = (connectorId: string, objectName: string) =>
    mappedFiltersOf(connectorId, objectName).some(({ source }) => source === "department" || source === "clinic_role");

  return {
    strategyFor,
    get(snapshotId: string, objectName: string): ColumnProfile[] {
      const profiles = platform.all<{ profile_json: string }>("SELECT profile_json FROM column_profiles WHERE workspace_id = ? AND snapshot_id = ? AND object_name = ? ORDER BY rowid",
        ws, snapshotId, objectName).map(({ profile_json }) => JSON.parse(profile_json) as ColumnProfile);
      // Every reader (the route, the metadata agent, the semantic layer) comes here: a restricted connection's profiles
      // answer without values, whatever was stored before it became restricted (merge E2, E-D3); so do an object's
      // profiles taken before a mapping set showed its rows by department or role (S34-4).
      const connectorId = discovery.get(snapshotId)?.connectorId;
      if (!connectorId) return profiles;
      if (sql.connector(connectorId)?.tier === "restricted") return profiles.map((profile) => profileWithoutValues(profile));
      return rowsDiffer(connectorId, objectName) ? profiles.map((profile) => profileWithoutValues(profile, "Values are not kept: rows differ by department or role.")) : profiles;
    },
    /** When this object was last profiled under the snapshot, or null: the profile's version for evidence records. */
    profiledAt(snapshotId: string, objectName: string): number | null {
      return platform.get<{ at: number | null }>("SELECT MAX(profiled_at) AS at FROM column_profiles WHERE workspace_id = ? AND snapshot_id = ? AND object_name = ?", ws, snapshotId, objectName)?.at ?? null;
    },
    /**
     * What a history of rows looks like as events, before a transition rule over it is approved: how many sampled rows
     * lack the entity, the state or the time, how many repeat exactly, and how many moments hold two different states for
     * one entity (where the order of rows decides the count). Aggregates only, inside the row filter, like a profile.
     */
    async transitionEvidence(snapshotId: string, objectName: string, rule: { entity: string; state: string; orderBy: string; tieBreakers?: string[] }, policy: Pick<ProfilePolicy, "sampleRows" | "timeoutMs" | "rowFilter">, actor: Principal) {
      const snapshot = discovery.get(snapshotId);
      const object = snapshot?.objects.find((entry) => sqlObjectKey(entry.name) === sqlObjectKey(objectName));
      if (!snapshot || !object) throw new PlatformError(404, `${objectName} is not in this snapshot.`);
      const named = (name: string) => {
        const column = object.columns.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
        if (!column) throw new PlatformError(422, `${object.name} has no column ${name}.`);
        return quote(column.name);
      };
      const fences = rowFiltersOf(snapshot.connectorId, object.name, policy.rowFilter).map((filter, index) => {
        const value = filter.source === "workspace" ? actor.workspaceId : actor.email;
        if (!value) throw new PlatformError(409, `${object.name} is filtered by the asking person's e-mail, and this request has no person e-mail.`);
        return { column: named(filter.column), parameter: `rf${index}`, value };
      });
      if (!fences.length && object.columns.some(({ name }) => looksLikeTenant(name))) {
        throw new PlatformError(409, `${object.name} has a column that looks like a tenant column and no row filter, so its rows cannot be checked without reading other tenants' rows.`);
      }
      const where = fences.length ? ` WHERE ${fences.map(({ column, parameter }) => `${column} = @${parameter}`).join(" AND ")}` : "";
      const bound = { sample: Math.min(Math.max(Math.floor(policy.sampleRows), 1), 100_000), ...Object.fromEntries(fences.map(({ parameter, value }) => [parameter, value])) };
      const ties = (rule.tieBreakers ?? []).map(named);
      const sample = `(SELECT TOP (@sample) ${named(rule.entity)} AS e, ${named(rule.state)} AS s, ${named(rule.orderBy)} AS o${ties.map((tie, index) => `, ${tie} AS t${index}`).join("")} FROM ${objectSql(object.name)}${where}) AS v`;
      const limits = { maxRows: 1, timeoutMs: Math.min(Math.max(policy.timeoutMs, 1_000), 120_000) };
      const one = async (text: string) => {
        try {
          const result = await sql.readTrusted(snapshot.connectorId, text, bound, limits);
          return (name: string) => Number(result.rows[0]?.[result.columns.indexOf(name)] ?? 0);
        } catch (error) {
          if (error instanceof PlatformError) throw error;
          throw new PlatformError(502, `Checking ${object.name} failed: ${safeError(error)}`);
        }
      };
      const totals = await one(`SELECT COUNT_BIG(*) AS total, SUM(CASE WHEN v.e IS NULL THEN 1 ELSE 0 END) AS null_entity, SUM(CASE WHEN v.s IS NULL THEN 1 ELSE 0 END) AS null_state,
        SUM(CASE WHEN v.o IS NULL THEN 1 ELSE 0 END) AS null_time, COUNT(DISTINCT v.e) AS entities FROM ${sample}`);
      const order = ["v.e", "v.o", ...ties.map((_, index) => `v.t${index}`)].join(", ");
      const tied = await one(`SELECT COUNT_BIG(*) AS tied FROM (SELECT v.e AS e FROM ${sample} GROUP BY ${order} HAVING COUNT(DISTINCT v.s) > 1) AS g`);
      const repeated = await one(`SELECT COALESCE(SUM(g.n - 1), 0) AS repeated FROM (SELECT COUNT_BIG(*) AS n FROM ${sample} GROUP BY ${order}, v.s HAVING COUNT_BIG(*) > 1) AS g`);
      const evidence = { sampled: totals("total"), entities: totals("entities"), nullEntity: totals("null_entity"), nullState: totals("null_state"), nullTime: totals("null_time"),
        tiedMoments: tied("tied"), repeatedRows: repeated("repeated") };
      audit.record({ actor, action: "schema.check_transition", targetKind: "schema_snapshot", targetId: snapshotId, outcome: "allowed", detail: { object: object.name, ...evidence } });
      return evidence;
    },
    /** Bounded statistics over the first rows of one object. Identifiers and names come from the snapshot only. */
    async profile(snapshotId: string, objectName: string, policy: ProfilePolicy, actor: Principal): Promise<ColumnProfile[]> {
      const snapshot = discovery.get(snapshotId);
      if (!snapshot) throw new PlatformError(404, "No such schema snapshot.");
      const object = snapshot.objects.find((entry) => sqlObjectKey(entry.name) === sqlObjectKey(objectName));
      if (!object) throw new PlatformError(404, `${objectName} is not in this snapshot.`);
      const sampleRows = Math.min(Math.max(Math.floor(policy.sampleRows), 1), 100_000);
      const topValues = Math.min(Math.max(Math.floor(policy.topValues), 1), 50);
      const limits = { maxRows: topValues + 1, timeoutMs: Math.min(Math.max(policy.timeoutMs, 1_000), 120_000) };
      // A tenant fence applies to profiling as it does to questions: V1 read the first rows across every tenant.
      const fences = rowFiltersOf(snapshot.connectorId, object.name, policy.rowFilter).map((filter, index) => {
        const column = object.columns.find(({ name }) => name.toLowerCase() === filter.column.toLowerCase());
        if (!column) throw new PlatformError(409, `${object.name} has no column ${filter.column}, so its row filter cannot be applied and profiling would read every tenant's rows.`);
        const value = filter.source === "workspace" ? actor.workspaceId : actor.email;
        if (!value) throw new PlatformError(409, `${object.name} is filtered by the asking person's e-mail, and this request has no person e-mail, so it cannot be profiled within one person's rows.`);
        return { column: column.name, parameter: `rf${index}`, value };
      });
      if (!fences.length) {
        const tenant = object.columns.find(({ name }) => looksLikeTenant(name) && policy.classifications?.[name] !== "internal");
        if (tenant) {
          throw new PlatformError(409, `${object.name} has a column ${tenant.name} that looks like a tenant column, and no row filter is set for it, so profiling would read other tenants' rows. Set the row filter first (profile with rowFilter, or accept a proposal with a row filter and profile again), or classify ${tenant.name} as internal if every row belongs to this workspace.`);
        }
      }
      const fenced = new Set(fences.map(({ column }) => column.toLowerCase()));
      // A restricted connection (merge E2): structure only, for every column, so no admin reads its values here (E-D3).
      const restricted = sql.connector(snapshot.connectorId)?.tier === "restricted";
      const byRows = rowsDiffer(snapshot.connectorId, object.name);
      const plans = object.columns.map((column) => ({
        column, ...(restricted ? { strategy: "schema_only" as const, reason: "a restricted connection: structure only" }
          : byRows ? { strategy: "schema_only" as const, reason: "rows differ by department or role: structure only" }
          : fenced.has(column.name.toLowerCase()) ? { strategy: "schema_only" as const, reason: "the row filter column: never sampled" }
          : strategyFor(column, policy.classifications?.[column.name], object.name)),
      }));
      const queried = plans.filter(({ strategy }) => strategy !== "schema_only");
      const where = fences.length ? ` WHERE ${fences.map(({ column, parameter }) => `${quote(column)} = @${parameter}`).join(" AND ")}` : "";
      const bound = Object.fromEntries(fences.map(({ parameter, value }) => [parameter, value]));
      const method = fences.length ? `${SAMPLE_METHOD}, within the row filter on ${fences.map(({ column }) => column).join(", ")}` : SAMPLE_METHOD;
      const sample = `(SELECT TOP (@sample) ${queried.map(({ column }) => quote(column.name)).join(", ") || "1 AS one"} FROM ${objectSql(object.name)}${where}) AS s`;
      const typeOf = (plan: (typeof plans)[number]) => plan.column.type.toLowerCase();
      const aggregates = queried.flatMap((plan, index) => {
        const { column, strategy } = plan;
        const c = `s.${quote(column.name)}`;
        const parts = [`SUM(CASE WHEN ${c} IS NULL THEN 1 ELSE 0 END) AS n${index}`];
        if (strategy === "identifier" || strategy === "categorical" || (strategy === "numeric" && INTEGER.has(typeOf(plan)))) parts.push(`COUNT(DISTINCT ${c}) AS d${index}`);
        if (strategy === "numeric") parts.push(`MIN(${c}) AS lo${index}`, `MAX(${c}) AS hi${index}`, `AVG(CAST(${c} AS FLOAT)) AS av${index}`);
        if (strategy === "temporal") parts.push(`CONVERT(nvarchar(33), MIN(${c}), 126) AS lo${index}`, `CONVERT(nvarchar(33), MAX(${c}), 126) AS hi${index}`);
        if (strategy === "free_text" || strategy === "identifier") parts.push(`AVG(CAST(LEN(${c}) AS FLOAT)) AS ln${index}`);
        if (CHARACTER.has(typeOf(plan))) parts.push(`MIN(LEN(${c})) AS sl${index}`, `MAX(LEN(${c})) AS sh${index}`);
        return parts;
      });
      const started = Date.now();
      const budgetMs = Math.min(Math.max(policy.budgetMs ?? 120_000, 5_000), 600_000);
      // A driver error (a denied SELECT, a timeout, a type SQL Server cannot aggregate) is this profile's failure, with the
      // server's own reason: V1 let it out as an unexplained HTTP 500 and kept whatever columns it had already written.
      const read = async (text: string, parameters: Record<string, string | number>, limit: { maxRows: number; timeoutMs: number }) => {
        try {
          return await sql.readTrusted(snapshot.connectorId, text, parameters, limit);
        } catch (error) {
          if (error instanceof PlatformError) throw error;
          const reason = safeError(error);
          const hint = /permission was denied|denied on (?:the )?object/iu.test(reason) ? " The connection's login may not read this view: grant it SELECT, or leave the view out."
            : /timeout|timed out|cancel/iu.test(reason) ? " The view took too long: profile fewer rows, or ask for an indexed view." : "";
          audit.record({ actor, action: "schema.profile", targetKind: "schema_snapshot", targetId: snapshotId, outcome: "error", detail: { object: object.name, error: reason } });
          throw new PlatformError(502, `Profiling ${object.name} failed: ${reason}${hint}`);
        }
      };
      const stats = await read(`SELECT COUNT_BIG(*) AS total${aggregates.length ? `, ${aggregates.join(", ")}` : ""} FROM ${sample}`, { sample: sampleRows, ...bound }, { maxRows: 1, timeoutMs: limits.timeoutMs });
      const row = stats.rows[0] ?? [];
      const at = (name: string) => row[stats.columns.indexOf(name)];
      const sampled = Number(at("total") ?? 0);
      const profiles: ColumnProfile[] = [];
      const valued: Array<{ profile: ColumnProfile; column: string }> = [];
      for (const plan of plans) {
        const index = queried.indexOf(plan);
        const base: ColumnProfile = { column: plan.column.name, type: plan.column.type, strategy: plan.strategy, reason: plan.reason, sampled: index < 0 ? 0 : sampled };
        if (index >= 0) {
          const nulls = Number(at(`n${index}`) ?? 0);
          base.nullFraction = sampled ? nulls / sampled : 0;
          const distinct = at(`d${index}`) === undefined ? null : Number(at(`d${index}`) ?? 0);
          if (plan.strategy === "identifier" || plan.strategy === "categorical") base.distinctInSample = distinct ?? 0;
          // Rows that share an identifier with another row: a key that is not one, or a view that repeats its rows.
          if (plan.strategy === "identifier" && distinct !== null) base.duplicates = Math.max(sampled - nulls - distinct, 0);
          if (plan.strategy === "numeric") Object.assign(base, { min: asNumber(at(`lo${index}`)), max: asNumber(at(`hi${index}`)), average: asNumber(at(`av${index}`)) });
          if (plan.strategy === "temporal") Object.assign(base, { min: asText(at(`lo${index}`)), max: asText(at(`hi${index}`)) });
          if (plan.strategy === "free_text" || plan.strategy === "identifier") base.averageLength = asNumber(at(`ln${index}`));
          if (at(`sl${index}`) !== undefined) Object.assign(base, { minLength: asNumber(at(`sl${index}`)), maxLength: asNumber(at(`sh${index}`)) });
          const coded = plan.strategy === "numeric" && distinct !== null && distinct > 0 && distinct <= CODE_CARDINALITY;
          if (coded) Object.assign(base, { coded: true, distinctInSample: distinct });
          if (plan.strategy === "categorical" || coded) valued.push({ profile: base, column: plan.column.name });
        }
        profiles.push(base);
      }
      // The value queries each read the sample again, so they are bounded together: a few at a time, and none started
      // after the budget (V1 ran one after another with no limit: thirty categorical columns were thirty-one scans).
      const skipped: string[] = [];
      const queue = [...valued];
      const workers = Array.from({ length: Math.min(Math.max(Math.floor(policy.concurrency ?? 2), 1), 4) }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          if (Date.now() - started > budgetMs) { skipped.push(next.column); continue; }
          const top = await read(`SELECT TOP (@top) s.${quote(next.column)} AS value, COUNT_BIG(*) AS n FROM ${sample} GROUP BY s.${quote(next.column)} ORDER BY n DESC`,
            { sample: sampleRows, top: topValues, ...bound }, limits);
          next.profile.topValues = top.rows.map(([value, count]) => ({ value: value === null ? "(null)" : String(value), count: Number(count) }));
        }
      });
      await Promise.all(workers);
      for (const { profile } of valued) if (skipped.includes(profile.column)) profile.note = "Its values were not counted: the profile's time budget ran out. Profile again with fewer rows.";
      // Written together or not at all: a profile that failed half way no longer leaves some columns new and some old.
      const at_ = now();
      platform.transaction(() => {
        for (const profile of profiles) {
          platform.run(`INSERT INTO column_profiles (snapshot_id, object_name, column_name, workspace_id, strategy, profile_json, sample_method, profiled_by, profiled_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(snapshot_id, object_name, column_name) DO UPDATE SET strategy = excluded.strategy,
            profile_json = excluded.profile_json, sample_method = excluded.sample_method, profiled_by = excluded.profiled_by, profiled_at = excluded.profiled_at
            WHERE column_profiles.workspace_id = :ws`,
          snapshotId, object.name, profile.column, ws, profile.strategy, JSON.stringify(profile), method, principalLabel(actor), at_);
        }
      });
      audit.record({ actor, action: "schema.profile", targetKind: "schema_snapshot", targetId: snapshotId, outcome: "allowed", detail: {
        object: object.name, sampled, columns: profiles.length, valuesKept: profiles.filter(({ topValues: values }) => values?.length).length,
        schemaOnly: profiles.filter(({ strategy }) => strategy === "schema_only").length, rowFilter: fences.map(({ column }) => column),
        queries: 1 + valued.length - skipped.length, skipped: skipped.length, ms: Date.now() - started,
      } });
      return profiles;
    },
  };
}
