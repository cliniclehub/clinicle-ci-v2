import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DAY_MS, LicenseError, PRODUCT_ID, compareVersions, verifyArtifact, type License, type readTrust } from "./protocol.ts";

interface StateRow {
  installation: string;
  customer: string | null;
  sequence: number;
  artifact: string | null;
  activated: number | null;
  high_water: number;
  requested: number | null;
  trust_revision: number;
  trust_digest: string;
  observed: string | null;
}

export type LicenseStatus = "unlicensed" | "pending_activation" | "active" | "expiring_soon" | "grace_period" |
  "expired" | "restricted" | "invalid_license" | "installation_mismatch" | "clock_anomaly" | "revoked";

export interface LicensePolicy {
  applicationVersion: string;
  expectedCustomer?: string;
  warningDays: number;
  clockToleranceMs: number;
  requiredFeatures: readonly string[];
  trust: ReturnType<typeof readTrust>;
  clock?: () => number;
}

const migrations = [`
  CREATE TABLE license_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), installation TEXT NOT NULL, customer TEXT,
    sequence INTEGER NOT NULL DEFAULT 0, artifact TEXT, activated INTEGER, high_water INTEGER NOT NULL DEFAULT 0,
    requested INTEGER, trust_revision INTEGER NOT NULL DEFAULT 0, trust_digest TEXT NOT NULL DEFAULT '', observed TEXT
  ) STRICT;
  CREATE TABLE license_history (
    sequence INTEGER PRIMARY KEY, license_id TEXT NOT NULL UNIQUE, actor TEXT NOT NULL, imported_at TEXT NOT NULL,
    valid_from TEXT NOT NULL, expires_at TEXT NOT NULL, key_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE license_audit (
    id INTEGER PRIMARY KEY, at TEXT, actor TEXT, event TEXT NOT NULL, result TEXT NOT NULL, license_id TEXT
  ) STRICT;
`];

export function openLicensing(file: string, policy: LicensePolicy) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  const close = () => db.close();
  const clock = policy.clock ?? Date.now;
  const transact = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    if (process.platform !== "win32") chmodSync(file, 0o600);
    db.exec("PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
    transact(() => {
      const { user_version: current } = db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (current > migrations.length) throw new Error("Unsupported licensing database version");
      for (let index = current; index < migrations.length; index++) {
        db.exec(migrations[index]);
        db.exec(`PRAGMA user_version = ${index + 1}`);
      }
      db.prepare("INSERT OR IGNORE INTO license_state (id, installation) VALUES (1, ?)").run(randomUUID());
    });
  } catch (error) {
    close();
    throw error;
  }

  function state(): StateRow {
    return db.prepare("SELECT * FROM license_state WHERE id = 1").get() as unknown as StateRow;
  }

  function audit(now: number | null, actor: string | null, event: string, result: string, licenseId: string | null = null) {
    db.prepare("INSERT INTO license_audit (at, actor, event, result, license_id) VALUES (?, ?, ?, ?, ?)")
      .run(now === null ? null : new Date(now).toISOString(), actor, event, result, licenseId);
  }

  function sample(row: StateRow): { now: number | null; anomaly: boolean } {
    const current = clock();
    if (!Number.isSafeInteger(current) || current < 1_577_836_800_000 || current >= 253_402_300_800_000) {
      return { now: null, anomaly: true };
    }
    if (current + policy.clockToleranceMs < row.high_water) return { now: null, anomaly: true };
    // Use the floor even within tolerance so moving the clock back cannot extend a validity window.
    const now = Math.max(current, row.high_water);
    if (now > row.high_water) db.prepare("UPDATE license_state SET high_water = ? WHERE id = 1").run(now);
    return { now, anomaly: false };
  }

  function trustCurrent(row: StateRow, now: number | null): boolean {
    const { bundle, digest } = policy.trust;
    if (bundle.revision < row.trust_revision
      || (bundle.revision === row.trust_revision && digest !== row.trust_digest)) return false;
    if (bundle.revision > row.trust_revision) {
      db.prepare("UPDATE license_state SET trust_revision = ?, trust_digest = ? WHERE id = 1").run(bundle.revision, digest);
      audit(now, null, "trust_updated", String(bundle.revision));
    }
    return true;
  }

  function bind(license: License, row: StateRow) {
    if (license.installationId !== row.installation) throw new LicenseError("installation", "This license belongs to a different installation.");
    if ((row.customer && license.customerId !== row.customer) || (policy.expectedCustomer && license.customerId !== policy.expectedCustomer)) {
      throw new LicenseError("customer", "This license belongs to a different customer.");
    }
    const { compatibility } = license;
    if ((compatibility?.min && compareVersions(policy.applicationVersion, compatibility.min) < 0)
      || (compatibility?.max && compareVersions(policy.applicationVersion, compatibility.max) > 0)) {
      throw new LicenseError("compatibility", "This license does not cover the installed application version.");
    }
  }

  function evaluate(row: StateRow, now: number | null, usableTrust: boolean) {
    let status: LicenseStatus = row.requested === null ? "unlicensed" : "pending_activation";
    let reason: string | null = null;
    let license: License | null = null;
    let graceEndsAt: string | null = null;
    let remainingDays: number | null = null;
    if (!usableTrust) {
      status = "restricted";
      reason = "trust_rollback";
    } else if (now === null) {
      status = "clock_anomaly";
      reason = "clock";
    } else if (row.artifact) {
      try {
        license = verifyArtifact(row.artifact, policy.trust);
        bind(license, row);
        const expiry = Date.parse(license.expiresAt);
        const grace = expiry + (license.graceDays ?? 0) * DAY_MS;
        if (grace > expiry && grace < 253_402_300_800_000) graceEndsAt = new Date(grace).toISOString();
        remainingDays = Math.ceil((expiry - now) / DAY_MS);
        if (license.sequence !== row.sequence) {
          status = "invalid_license";
          reason = "sequence";
        } else if (now < Date.parse(license.validFrom)) {
          status = "restricted";
          reason = "future";
        } else if (now >= grace) {
          status = "expired";
        } else if (now >= expiry) {
          status = "grace_period";
        } else {
          status = expiry - now <= policy.warningDays * DAY_MS ? "expiring_soon" : "active";
        }
      } catch (error) {
        if (!(error instanceof LicenseError)) throw error;
        reason = error.code;
        status = error.code === "installation" ? "installation_mismatch" : error.code === "revoked" ? "revoked"
          : error.code === "compatibility" ? "restricted" : "invalid_license";
      }
    }
    const accepted = status === "active" || status === "expiring_soon" || status === "grace_period";
    const entitlements = [...new Set([...policy.requiredFeatures, ...(license?.features ?? [])])].sort()
      .map(id => ({ id, enabled: accepted && license?.features.includes(id) === true }));
    return { status, reason, license, entitlements, graceEndsAt, remainingDays, installationId: row.installation, sequence: row.sequence,
      activatedAt: row.activated === null ? null : new Date(row.activated).toISOString(), productId: PRODUCT_ID };
  }

  function snapshot() {
    return transact(() => {
      const row = state();
      const { now } = sample(row);
      const info = evaluate(row, now, trustCurrent(row, now));
      const observed = [info.status, info.reason, info.license?.licenseId].join("|");
      if (observed !== row.observed) {
        db.prepare("UPDATE license_state SET observed = ? WHERE id = 1").run(observed);
        audit(now, null, "status_changed", info.reason ?? info.status, info.license?.licenseId);
      }
      return info;
    });
  }

  function activate(artifact: string, actor: string, preview: boolean) {
    const result = transact(() => {
      const row = state();
      const { now } = sample(row);
      try {
        if (!trustCurrent(row, now)) throw new LicenseError("trust_rollback", "The public trust configuration has been rolled back.", 503);
        if (now === null) throw new LicenseError("clock", "Correct the server clock before importing a license.", 409);
        const license = verifyArtifact(artifact, policy.trust);
        bind(license, row);
        if (Date.parse(license.expiresAt) <= now) throw new LicenseError("expired", "This license has already expired.");
        if (Date.parse(license.validFrom) > now || Date.parse(license.issuedAt) > now + policy.clockToleranceMs) {
          throw new LicenseError("future", "This license is not valid yet.");
        }
        if (license.sequence <= row.sequence || db.prepare("SELECT 1 FROM license_history WHERE license_id = ?").get(license.licenseId)) {
          throw new LicenseError("superseded", "This license is already installed or has been superseded.", 409);
        }
        if (!preview) {
          db.prepare("UPDATE license_state SET customer = ?, sequence = ?, artifact = ?, activated = ? WHERE id = 1")
            .run(license.customerId, license.sequence, artifact, now);
          db.prepare("INSERT INTO license_history VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(license.sequence, license.licenseId, actor, new Date(now).toISOString(), license.validFrom, license.expiresAt, license.keyId);
          audit(now, actor, "import", "accepted", license.licenseId);
        }
        return license;
      } catch (error) {
        if (!(error instanceof LicenseError)) throw error;
        audit(now, actor, preview ? "preview" : "import", error.code);
        return error;
      }
    });
    if (result instanceof LicenseError) throw result;
    return result;
  }

  function activationRequest(actor: string) {
    return transact(() => {
      const row = state();
      const { now } = sample(row);
      if (now === null) return null;
      db.prepare("UPDATE license_state SET requested = ? WHERE id = 1").run(now);
      audit(now, actor, "activation_request", "exported");
      return { schemaVersion: 1 as const, productId: PRODUCT_ID, installationId: row.installation,
        applicationVersion: policy.applicationVersion, requestedAt: new Date(now).toISOString() };
    });
  }

  return {
    close,
    snapshot,
    activate,
    activationRequest,
    history: (before: number) => db.prepare("SELECT * FROM license_history WHERE sequence < ? ORDER BY sequence DESC LIMIT 50").all(before),
    audit: (before: number) => db.prepare("SELECT * FROM license_audit WHERE id < ? ORDER BY id DESC LIMIT 50").all(before),
    require(feature: string) {
      if (!policy.requiredFeatures.includes(feature)) return;
      let permitted = false;
      try { permitted = snapshot().entitlements.some(item => item.id === feature && item.enabled); }
      catch { throw new LicenseError("license_unavailable", "Licensing state is unavailable.", 503); }
      if (!permitted) throw new LicenseError("entitlement_required", "This feature requires an active subscription and the corresponding entitlement.", 403);
    },
  };
}

export type Licensing = ReturnType<typeof openLicensing>;
