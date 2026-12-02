import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export interface TrustEnvironment {
  uid: number | undefined;
  groups: readonly number[];
  platform: NodeJS.Platform;
}

export function serverIdentity(): TrustEnvironment {
  return { uid: process.getuid?.(), groups: process.getgroups?.() ?? [], platform: process.platform };
}

export type Untrusted = "missing" | "unsupported-platform" | "runs-as-root" | "not-absolute" | "symlink" | "writable-by-server" | "not-a-file" | "unreadable";
export type TrustedRead = { trusted: true; content: string } | { trusted: false; reason: Untrusted };

function writableBy(stat: Stats, identity: TrustEnvironment): boolean {
  return stat.uid === identity.uid || (stat.mode & 0o002) !== 0 || ((stat.mode & 0o020) !== 0 && identity.groups.includes(stat.gid));
}

function ancestorsSafe(path: string, identity: TrustEnvironment): Untrusted | null {
  for (let current = dirname(path); ; current = dirname(current)) {
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch {
      return "unreadable";
    }
    if (stat.isSymbolicLink() ? stat.uid === identity.uid : writableBy(stat, identity)) return "writable-by-server";
    if (current === dirname(current)) return null;
  }
}

/**
 * Reads a file only when the server's own OS user could not have written it: the file and every directory above it,
 * as named and as resolved, are not writable by that user, and the file itself is not a symlink. A same-user process
 * can still change the program itself; this protects the file, not the process.
 */
export function readAdministratorFile(path: string, identity: TrustEnvironment = serverIdentity()): TrustedRead {
  if (identity.platform === "win32" || identity.uid === undefined) return { trusted: false, reason: "unsupported-platform" };
  if (identity.uid === 0) return { trusted: false, reason: "runs-as-root" };
  if (!isAbsolute(path)) return { trusted: false, reason: "not-absolute" };
  let link: Stats;
  try {
    link = lstatSync(path);
  } catch (error) {
    return { trusted: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
  if (link.isSymbolicLink()) return { trusted: false, reason: "symlink" };
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    return { trusted: false, reason: "unreadable" };
  }
  for (const chain of new Set([path, real])) {
    const unsafe = ancestorsSafe(chain, identity);
    if (unsafe) return { trusted: false, reason: unsafe };
  }
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return { trusted: false, reason: "unreadable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { trusted: false, reason: "not-a-file" };
    if (writableBy(stat, identity)) return { trusted: false, reason: "writable-by-server" };
    return { trusted: true, content: readFileSync(fd, "utf8") };
  } catch {
    return { trusted: false, reason: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

export type CodeProtection = { protected: true } | { protected: false; reason: Untrusted; path: string };

/**
 * Whether the code that enforces the policy, and the runtime that executes it, are out of the server user's reach. When
 * they are not, any process of that user can change the checks themselves, so an administrator file cannot be relied on.
 */
export function enforcingCodeProtected(
  identity: TrustEnvironment = serverIdentity(),
  paths: readonly string[] = [fileURLToPath(import.meta.url), ...(process.argv[1] ? [process.argv[1]] : []), process.execPath],
): CodeProtection {
  if (identity.platform === "win32" || identity.uid === undefined) return { protected: false, reason: "unsupported-platform", path: "" };
  if (identity.uid === 0) return { protected: false, reason: "runs-as-root", path: "" };
  for (const path of paths) {
    let real: string;
    try {
      real = realpathSync.native(path);
    } catch {
      return { protected: false, reason: "unreadable", path };
    }
    for (const candidate of new Set([path, real])) {
      let stat: Stats;
      try {
        stat = lstatSync(candidate);
      } catch {
        return { protected: false, reason: "unreadable", path };
      }
      if (writableBy(stat, identity)) return { protected: false, reason: "writable-by-server", path };
      const unsafe = ancestorsSafe(candidate, identity);
      if (unsafe) return { protected: false, reason: unsafe, path };
    }
  }
  return { protected: true };
}

