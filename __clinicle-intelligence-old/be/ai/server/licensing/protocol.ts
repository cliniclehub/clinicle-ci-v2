import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { z } from "zod";

export const PRODUCT_ID = "clinicle-intelligence";
export const PRODUCT_NAME = "Clinicle Intelligence";
export const MAX_LICENSE_BYTES = 32 * 1024;
export const DAY_MS = 86_400_000;
export const uuid = z.uuid().regex(/^[a-f0-9-]+$/);
export const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const feature = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);
export const keyId = z.string().regex(/^[a-f0-9]{64}$/);
export const version = z.string().regex(/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:[-+][\w.+-]{1,64})?$/);
const releaseVersion = version.regex(/^\d+\.\d+\.\d+$/);
const quantity = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
// oxlint-disable-next-line no-control-regex -- Names must be safe to render as a single line.
const name = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/);
const features = z.array(feature).max(128).refine(values => new Set(values).size === values.length);
const limits = z.record(feature, quantity).refine(value => Object.keys(value).length <= 64);

export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.+-]/).slice(0, 3).map(Number);
  const right = b.split(/[.+-]/).slice(0, 3).map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export const licenseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  keyId,
  licenseId: uuid,
  productId: z.literal(PRODUCT_ID),
  customerId: uuid,
  organization: name,
  installationId: uuid,
  plan: name.optional(),
  issuedAt: timestamp,
  validFrom: timestamp,
  expiresAt: timestamp,
  sequence: quantity.min(1),
  features,
  graceDays: quantity.max(90).optional(),
  usageLimits: limits.optional(),
  maxUsers: quantity.min(1).optional(),
  deployment: z.literal("on-premises").optional(),
  compatibility: z.strictObject({ min: releaseVersion.optional(), max: releaseVersion.optional() }).optional(),
}).refine(claims => claims.validFrom < claims.expiresAt && claims.issuedAt < claims.expiresAt
  && (!claims.compatibility?.min || !claims.compatibility?.max
    || compareVersions(claims.compatibility.min, claims.compatibility.max) <= 0));

export type License = z.infer<typeof licenseSchema>;

export const activationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  productId: z.literal(PRODUCT_ID),
  installationId: uuid,
  applicationVersion: version,
  requestedAt: timestamp,
});

export const trustSchema = z.strictObject({
  schemaVersion: z.literal(1),
  productId: z.literal(PRODUCT_ID),
  revision: quantity.min(1),
  keys: z.array(z.strictObject({ keyId, spki: z.string().max(128) })).max(64),
  revokedKeys: z.array(keyId).max(512),
  revokedLicenses: z.array(uuid).max(8192),
}).refine(bundle => new Set(bundle.keys.map(key => key.keyId)).size === bundle.keys.length);

export type TrustBundle = z.infer<typeof trustSchema>;
export const MAX_TRUST_BYTES = 512 * 1024;

export class LicenseError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, sortObject(item)]));
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortObject(value));
}

export const LICENSE_PREFIX = "clinicle-license-v1";

export function signingInput(encodedPayload: string): Buffer {
  return Buffer.from(`${LICENSE_PREFIX}.${encodedPayload}`, "ascii");
}

export function fingerprint(publicKey: KeyObject): string {
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

function decodePart(value: string): Buffer {
  if (!/^[\w-]+$/.test(value)) throw new LicenseError("malformed", "The license file format is invalid.");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new LicenseError("malformed", "The file encoding is invalid.");
  return bytes;
}

export function readTrust(raw: unknown) {
  const bundle = trustSchema.parse(raw);
  const keys = new Map<string, KeyObject>();
  for (const key of bundle.keys) {
    const spki = decodePart(key.spki);
    const publicKey = createPublicKey({ format: "der", type: "spki", key: spki });
    if (publicKey.asymmetricKeyType !== "ed25519" || fingerprintsDiffer(publicKey, spki, key.keyId)) {
      throw new Error("Invalid Ed25519 trust key");
    }
    keys.set(key.keyId, publicKey);
  }
  return { bundle, keys, revokedKeys: new Set(bundle.revokedKeys), revokedLicenses: new Set(bundle.revokedLicenses),
    digest: createHash("sha256").update(canonicalJson(bundle)).digest("hex") };
}

function fingerprintsDiffer(key: KeyObject, encoded: Buffer, id: string): boolean {
  return fingerprint(key) !== id || !key.export({ type: "spki", format: "der" }).equals(encoded);
}

export function verifyArtifact(artifact: string, trust: ReturnType<typeof readTrust>): License {
  if (Buffer.byteLength(artifact) > MAX_LICENSE_BYTES) throw new LicenseError("oversized", "The license file is too large.", 413);
  const [prefix, payload, signature, extra] = artifact.split(".");
  if (prefix?.startsWith("clinicle-license-v") && prefix !== LICENSE_PREFIX) {
    throw new LicenseError("version", "This license format version is unsupported.");
  }
  if (prefix !== LICENSE_PREFIX || !payload || !signature || extra !== undefined) {
    throw new LicenseError("malformed", "Select a complete, signed Clinicle Intelligence license file.");
  }
  const bytes = decodePart(payload), signed = decodePart(signature);
  if (signed.length !== 64) throw new LicenseError("signature", "The license signature is invalid.");
  let contents: string, value: unknown;
  try {
    contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(contents);
  } catch {
    throw new LicenseError("malformed", "The license claims could not be read.");
  }
  const candidateKey = keyId.safeParse((value as { keyId?: unknown } | null)?.keyId);
  const publicKey = candidateKey.success ? trust.keys.get(candidateKey.data) : undefined;
  if (!publicKey) throw new LicenseError("untrusted_key", "The signing key is not trusted by this installation.");
  if (!verify(null, signingInput(payload), publicKey, signed)) throw new LicenseError("signature", "The license signature is invalid.");
  const header = value as { schemaVersion?: unknown; productId?: unknown };
  if (header.schemaVersion !== 1) throw new LicenseError("version", "This license format version is unsupported.");
  if (header.productId !== PRODUCT_ID) throw new LicenseError("product", "This license is for a different product.");
  const parsed = licenseSchema.safeParse(value);
  if (!parsed.success || canonicalJson(parsed.data) !== contents) throw new LicenseError("malformed", "The license claims are invalid.");
  if (trust.revokedKeys.has(parsed.data.keyId) || trust.revokedLicenses.has(parsed.data.licenseId)) {
    throw new LicenseError("revoked", "This license has been revoked.");
  }
  return parsed.data;
}
