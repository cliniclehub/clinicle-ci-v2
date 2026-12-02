import { createHash, randomUUID } from "node:crypto";

import type { DiscoveredObject, DriftImpact, SchemaDiff, SchemaSnapshot, SnapshotSummary, SnapshotTaken } from "../../../shared/agent-platform.ts";
import { shadowed } from "../../shadow-hook.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { heldIn, showing, verbatimInJson, whenHeld } from "../grants-shadow.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { readCut } from "../../../shared/redact.ts";

interface Row { id: string; connector_id: string; fingerprint: string; objects_json: string; taken_by: string; taken_at: number }

const canonical = (objects: DiscoveredObject[]) => [...objects]
  .map((object) => ({ ...object, columns: [...object.columns].sort((a, b) => a.name.localeCompare(b.name)) }))
  .sort((a, b) => a.name.localeCompare(b.name));

type DiscoveredColumn = DiscoveredObject["columns"][number];

/** A column's declared size: a text length, or a number's precision and scale. Null where the snapshot does not say. */
const sizeOf = (column: DiscoveredColumn) => column.precision !== undefined ? `${column.precision}${column.scale !== undefined ? `,${column.scale}` : ""}`
  : column.maxLength !== undefined && column.maxLength !== null ? String(column.maxLength) : null;

/** What a column is, as one comparable string: `decimal(10,2) null`. A definition approved against one signature is stale
 * when the column's signature changes. */
export const columnSignature = (column: DiscoveredColumn) => `${column.type.toLowerCase()}${sizeOf(column) ? `(${sizeOf(column)})` : ""}${column.nullable === undefined ? "" : column.nullable ? " null" : " not null"}`;

const structureText = (objects: DiscoveredObject[]) => JSON.stringify(canonical(objects).map(({ name, type, columns }) => ({
  name: sqlObjectKey(name), type, columns: columns.map((column) => [column.name.toLowerCase(), columnSignature(column)]),
})));

const COLUMN_FIELDS = ["name", "type", "nullable", "maxLength", "precision", "scale"] as const;
/** What fingerprint reads of each object: never a description. */
const structureOf = (objects: DiscoveredObject[]) => objects.map(({ name, type, columns }) => ({
  name, type, columns: columns.map((column) => Object.fromEntries(COLUMN_FIELDS.filter((field) => column[field] !== undefined).map((field) => [field, column[field]]))),
}));

/** The port's folds: each object's key, each column's name and type lower-cased, its signature, and the text it hashes.
 * The text holds every fold as it is, so a fold is checked alone only where JSON escapes it there. */
const structureHeld = whenHeld((input) => {
  const objects = input.objects as DiscoveredObject[];
  const alone = (fold: string) => !verbatimInJson(fold) && heldIn(fold);
  return objects.some(({ name, columns }) => alone(sqlObjectKey(name)) ||
    columns.some((column) => alone(column.name.toLowerCase()) || alone(column.type.toLowerCase()) || alone(columnSignature(column)))) || heldIn(structureText(objects));
});

/** Structure only: a description edited on the server changes no fingerprint. Sizes count (V1 and the first V2 left them
 * out, so `decimal(10,2)` becoming `decimal(18,4)` went unnoticed). */
/** A snapshot's objects as they are read: a description SQL Server or the driver cut to 2,000 characters
 * (mssql-driver.ts) shows no held value's first part where it was cut (DECISIONS 108). */
function readObjects(objects: DiscoveredObject[]): DiscoveredObject[] {
  const shown = (described: { description?: string }) => readCut(described.description, 2_000);
  return objects.map((object) => {
    const columns = object.columns.map((column) => shown(column) === column.description ? column : { ...column, description: shown(column) });
    return shown(object) === object.description && columns.every((column, at) => column === object.columns[at]) ? object : { ...object, description: shown(object), columns };
  });
}

export function fingerprint(objects: DiscoveredObject[]): string {
  const hash = createHash("sha256").update(structureText(objects)).digest("hex");
  return showing() ? shadowed("grants", { kind: "fingerprint", objects: structureOf(objects) }, hash, structureHeld) : hash;
}

/** One object's own fingerprint, so a change to another view does not touch what was approved on this one. */
export const objectFingerprint = (object: DiscoveredObject) => fingerprint([object]);

export function diffSnapshots(previous: DiscoveredObject[], next: DiscoveredObject[]): SchemaDiff {
  const before = new Map(previous.map((object) => [sqlObjectKey(object.name), object]));
  const after = new Map(next.map((object) => [sqlObjectKey(object.name), object]));
  const diff: SchemaDiff = { addedObjects: [], removedObjects: [], changedColumns: [] };
  for (const [key, object] of after) if (!before.has(key)) diff.addedObjects.push(object.name);
  for (const [key, object] of before) {
    const now = after.get(key);
    if (!now) { diff.removedObjects.push(object.name); continue; }
    const oldColumns = new Map(object.columns.map((column) => [column.name.toLowerCase(), column]));
    const newColumns = new Map(now.columns.map((column) => [column.name.toLowerCase(), column]));
    for (const [name, column] of newColumns) if (!oldColumns.has(name)) diff.changedColumns.push({ object: now.name, column: column.name, change: "added" });
    for (const [name, column] of oldColumns) {
      const current = newColumns.get(name);
      if (!current) diff.changedColumns.push({ object: object.name, column: column.name, change: "removed" });
      else if (current.type !== column.type) diff.changedColumns.push({ object: object.name, column: column.name, change: "type", from: column.type, to: current.type });
      else if (column.nullable !== undefined && current.nullable !== undefined && current.nullable !== column.nullable) diff.changedColumns.push({ object: object.name, column: column.name, change: "nullability", from: String(column.nullable), to: String(current.nullable) });
      // A size the older snapshot never recorded is not a change: only two known sizes that differ are.
      else if (sizeOf(column) !== null && sizeOf(current) !== null && sizeOf(column) !== sizeOf(current)) diff.changedColumns.push({ object: object.name, column: column.name, change: "size", from: sizeOf(column)!, to: sizeOf(current)! });
    }
  }
  return diff;
}

export type Discovery = ReturnType<typeof createDiscovery>;

export function createDiscovery(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; now?: () => number;
  /** Called when a new snapshot differs from the one before it, so approved knowledge on changed columns is re-checked. */
  changed?: (connectorId: string, snapshot: SchemaSnapshot, diff: SchemaDiff, actor: Principal) => void;
}) {
  const { platform, audit, sql } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const view = (row: Row): SchemaSnapshot => ({
    id: row.id, connectorId: row.connector_id, fingerprint: row.fingerprint, objects: readObjects(JSON.parse(row.objects_json) as DiscoveredObject[]), takenBy: row.taken_by, takenAt: row.taken_at,
  });
  const latestRow = (connectorId: string) => platform.get<Row>("SELECT * FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ? ORDER BY taken_at DESC, rowid DESC LIMIT 1", ws, connectorId);

  /** Published definitions on this connection that name structure the snapshot no longer has. */
  function impact(connectorId: string, objects: DiscoveredObject[]): DriftImpact[] {
    const present = new Map(objects.map((object) => [sqlObjectKey(object.name), new Set(object.columns.map(({ name }) => name.toLowerCase()))]));
    return sql.listMappingSets().flatMap((set) => {
      const approved = sql.approvedMappingSet(set.id);
      if (!approved || approved.connectorId !== connectorId) return [];
      const missing = approved.definition.objects.flatMap((object) => {
        const columns = present.get(sqlObjectKey(object.name));
        if (!columns) return [object.name];
        return object.columns.filter(({ name }) => !columns.has(name.toLowerCase())).map(({ name }) => `${object.name}.${name}`);
      });
      return missing.length ? [{ mappingSetId: approved.id, name: approved.name, version: approved.version, missing }] : [];
    });
  }

  return {
    latest: (connectorId: string) => { const row = latestRow(connectorId); return row ? view(row) : null; },
    get(id: string): SchemaSnapshot | null {
      const row = platform.get<Row>("SELECT * FROM schema_snapshots WHERE workspace_id = ? AND id = ?", ws, id);
      return row ? view(row) : null;
    },
    list: (connectorId: string): SnapshotSummary[] => platform.all<Row>("SELECT * FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ? ORDER BY taken_at DESC LIMIT 50", ws, connectorId)
      .map((row) => ({ id: row.id, fingerprint: row.fingerprint, objectCount: (JSON.parse(row.objects_json) as unknown[]).length, takenBy: row.taken_by, takenAt: row.taken_at })),
    impact,
    /** Reads what the connection's login may see and keeps it as an immutable snapshot; the same structure twice is one snapshot. */
    async snapshot(connectorId: string, actor: Principal): Promise<SnapshotTaken> {
      if (!sql.connector(connectorId)) throw new PlatformError(404, "No such SQL connection.");
      const objects = canonical(await sql.discover(connectorId, actor));
      const print = fingerprint(objects);
      const previous = latestRow(connectorId);
      const previousObjects = previous ? JSON.parse(previous.objects_json) as DiscoveredObject[] : [];
      const diff = diffSnapshots(previousObjects, objects);
      let snapshot: SchemaSnapshot;
      if (previous && previous.fingerprint === print && previous.objects_json === JSON.stringify(objects)) {
        snapshot = view(previous);
      } else {
        const id = `snap_${randomUUID()}`;
        platform.run("INSERT INTO schema_snapshots (id, workspace_id, connector_id, fingerprint, objects_json, object_count, taken_by, taken_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          id, ws, connectorId, print, JSON.stringify(objects), objects.length, principalLabel(actor), now());
        snapshot = view(latestRow(connectorId)!);
      }
      const drift = impact(connectorId, objects);
      audit.record({ actor, action: "schema.snapshot", targetKind: "sql_connector", targetId: connectorId, outcome: "allowed", detail: {
        snapshot: snapshot.id, objects: objects.length, added: diff.addedObjects.length, removed: diff.removedObjects.length, columns: diff.changedColumns.length, affected: drift.length,
      } });
      // Unchanged means nothing differs: a snapshot taken before sizes were read has another fingerprint and no difference.
      const unchanged = Boolean(previous) && !diff.addedObjects.length && !diff.removedObjects.length && !diff.changedColumns.length;
      if (previous && !unchanged) deps.changed?.(connectorId, snapshot, diff, actor);
      return { snapshot, previous: previous ? { id: previous.id, fingerprint: previous.fingerprint } : null, unchanged, diff, impact: drift };
    },
  };
}
