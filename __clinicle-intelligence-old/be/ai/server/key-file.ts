// A key kept in a 0600 file of its own, as 64 hex characters: the saved logins', the mailboxes' and the browser's saved
// sign-ins'. Only a missing file gets a new key: writing over one that cannot be read, or holds no key, would make
// everything sealed under the old key unreadable.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

/** A key file that is there and gives no key. It names the file, never what it holds. */
export class KeyFileError extends Error {
  readonly status = 503;
}

/** One that was read and holds no key: trying again will not help. */
export class DamagedKeyFileError extends KeyFileError {}

/** The key in `path`; null when the file is missing and none is to be made. */
export function keptKey(path: string, create: true): string;
export function keptKey(path: string, create: boolean): string | null;
export function keptKey(path: string, create: boolean): string | null {
  let held: string;
  try {
    held = readFileSync(path, "utf8").trim();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT") throw new KeyFileError(`The ${basename(path)} file could not be read (${code}), so it was left as it is. Make it readable and try again.`);
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, `${key}\n`, { mode: 0o600 });
    return key;
  }
  if (/^[0-9a-f]{64}$/u.test(held)) return held;
  throw new DamagedKeyFileError(`The ${basename(path)} file is damaged, so it was left as it is. Repair it, or delete it to start over: what was saved under the old key can then not be opened.`);
}
