// scrypt password hashes for the sign-in accounts saved on this server: `scrypt$logN$r$p$salt$key`, base64url.
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

export const PASSWORD_HASH_DEFAULTS = Object.freeze({ logN: 17, r: 8, p: 1 });
const MIN_LOG_N = 14;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface PasswordHashParams {
  logN: number;
  r: number;
  p: number;
}

export interface ParsedPasswordHash extends PasswordHashParams {
  salt: Buffer;
  key: Buffer;
}

/** Null for anything but a hash this server could have written: the bounds keep one derivation near 128 MB. */
export function parsePasswordHash(stored: string): ParsedPasswordHash | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [logN, r, p] = parts.slice(1, 4).map((part) => (/^\d{1,2}$/.test(part) ? Number(part) : NaN));
  if (!(logN >= MIN_LOG_N && logN <= PASSWORD_HASH_DEFAULTS.logN)) return null;
  if (!(r >= 1 && r <= PASSWORD_HASH_DEFAULTS.r) || p !== PASSWORD_HASH_DEFAULTS.p) return null;
  if (!B64URL.test(parts[4]!) || !B64URL.test(parts[5]!)) return null;
  const salt = Buffer.from(parts[4]!, "base64url");
  const key = Buffer.from(parts[5]!, "base64url");
  if (salt.length !== SALT_BYTES || key.length !== KEY_BYTES) return null;
  return { logN, r, p, salt, key };
}

function derive(password: string, salt: Buffer, params: PasswordHashParams): Promise<Buffer> {
  const cost = 2 ** params.logN;
  const options: ScryptOptions = { N: cost, r: params.r, p: params.p, maxmem: 256 * cost * params.r * params.p };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, KEY_BYTES, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export async function hashPassword(password: string, params: Partial<PasswordHashParams> = {}): Promise<string> {
  const chosen = { ...PASSWORD_HASH_DEFAULTS, ...params };
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, chosen);
  return ["scrypt", chosen.logN, chosen.r, chosen.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export class PasswordVerifierBusy extends Error {
  readonly code = "busy";
  constructor() {
    super("Too many password checks are waiting.");
    this.name = "PasswordVerifierBusy";
  }
}

export interface PasswordVerifier {
  /** False for a wrong password or an unusable stored hash. `stored` undefined: no such account, checked at full cost
   * against the dummy hash. Rejects with PasswordVerifierBusy when too many checks already wait. */
  verify(password: string, stored: string | undefined): Promise<boolean>;
}

export function createPasswordVerifier(options: {
  dummyHash: string;
  concurrency?: number;
  maxWaiting?: number;
  onDerive?: (stored: string) => void;
  onDerived?: () => void;
}): PasswordVerifier {
  const dummy = parsePasswordHash(options.dummyHash);
  if (!dummy) throw new Error("The dummy password hash is not a usable scrypt hash.");
  const concurrency = options.concurrency ?? 2;
  const maxWaiting = options.maxWaiting ?? 32;
  let running = 0;
  const waiting: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (running < concurrency) {
      running += 1;
      return Promise.resolve();
    }
    if (waiting.length >= maxWaiting) return Promise.reject(new PasswordVerifierBusy());
    return new Promise((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };

  return {
    async verify(password, stored) {
      const parsed = stored === undefined ? null : parsePasswordHash(stored);
      const target = parsed ?? dummy;
      await acquire();
      try {
        options.onDerive?.(parsed ? stored! : options.dummyHash);
        const key = await derive(password, target.salt, target);
        options.onDerived?.();
        return parsed !== null && timingSafeEqual(key, parsed.key);
      } finally {
        release();
      }
    },
  };
}
