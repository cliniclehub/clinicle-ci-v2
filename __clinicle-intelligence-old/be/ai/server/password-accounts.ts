// The usernames and passwords saved on this server (`openmausbot password`): signin-password.json in the data dir, read
// again whenever the file changes, so the CLI's edits apply to a running server.
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { SCOPES, type Scope, type SessionRegistry } from "./sessions.ts";

export const PASSWORD_ACCOUNTS_FILE = "signin-password.json";
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
const USERNAME = /^[a-z0-9._@-]{1,64}$/;

export function normalizeUsername(raw: string): string | null {
  const username = raw.trim().toLowerCase();
  return USERNAME.test(username) ? username : null;
}

/** Why a new password is refused, or null. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return `use at least ${PASSWORD_MIN_LENGTH} characters`;
  if (password.length > PASSWORD_MAX_LENGTH) return `use at most ${PASSWORD_MAX_LENGTH} characters`;
  return null;
}

export const passwordUserId = (username: string): string => `password:${username}`;

const accountSchema = z.object({
  username: z.string().regex(USERNAME),
  hash: z.string().min(1).max(512),
  scopes: z.array(z.enum(SCOPES as [Scope, ...Scope[]])).min(1),
  updatedAt: z.number().int().nonnegative(),
});
const fileSchema = z.object({ version: z.literal(1), accounts: z.array(accountSchema).max(1_000) });

export type PasswordAccount = z.infer<typeof accountSchema>;
export type PublicPasswordAccount = Omit<PasswordAccount, "hash">;

export interface PasswordAccounts {
  /** At least one account is saved. */
  enabled(): boolean;
  find(username: string): PasswordAccount | undefined;
  all(): readonly PasswordAccount[];
  list(): PublicPasswordAccount[];
  set(account: { username: string; hash: string; scopes: Scope[] }): void;
  remove(username: string): boolean;
}

type Snapshot = { key: string; accounts: readonly PasswordAccount[]; readable: boolean };

export function createPasswordAccounts(file: string, options: { now?: () => number } = {}): PasswordAccounts {
  const now = options.now ?? Date.now;
  let snapshot: Snapshot = { key: "", accounts: [], readable: true };

  const fileKey = (): string => {
    try {
      const stat = statSync(file);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
      return "absent";
    }
  };
  const read = (): Snapshot => {
    const key = fileKey();
    if (key === snapshot.key) return snapshot;
    if (key === "absent") {
      snapshot = { key, accounts: [], readable: true };
      return snapshot;
    }
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      snapshot = parsed.success
        ? { key, accounts: Object.freeze(parsed.data.accounts.map((account) => Object.freeze({ ...account }))), readable: true }
        : { key, accounts: [], readable: false };
    } catch {
      snapshot = { key, accounts: [], readable: false };
    }
    return snapshot;
  };
  const write = (accounts: readonly PasswordAccount[]) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, `${JSON.stringify({ version: 1, accounts }, null, 2)}\n`, { mode: 0o600 });
  };
  const writable = (): readonly PasswordAccount[] => {
    const current = read();
    if (!current.readable && existsSync(file)) throw new Error(`${file} could not be read; fix or remove it before changing passwords`);
    return current.accounts;
  };

  return {
    enabled: () => read().accounts.length > 0,
    find: (raw) => {
      const username = normalizeUsername(raw);
      return username ? read().accounts.find((account) => account.username === username) : undefined;
    },
    all: () => read().accounts,
    list: () => read().accounts.map(({ hash: _hash, ...rest }) => rest),
    set(input) {
      const username = normalizeUsername(input.username);
      if (!username) throw new Error("a username is 1-64 letters, digits, dots, dashes, underscores or @");
      const next: PasswordAccount = { username, hash: input.hash, scopes: [...new Set(input.scopes)], updatedAt: now() };
      const others = writable().filter((account) => account.username !== username);
      write([...others, next]);
    },
    remove(raw) {
      const username = normalizeUsername(raw);
      const current = writable();
      if (!username || !current.some((account) => account.username === username)) return false;
      write(current.filter((account) => account.username !== username));
      return true;
    },
  };
}

/** Ends each password session whose account is gone or was set again after the session began. */
export function endStalePasswordSessions(accounts: PasswordAccounts, sessions: Pick<SessionRegistry, "revokeAccounts">): number {
  const byUserId = new Map(accounts.all().map((account) => [passwordUserId(account.username), account]));
  return sessions.revokeAccounts((session) => {
    if (!session.userId.startsWith("password:")) return false;
    const account = byUserId.get(session.userId);
    return !account || session.createdAt < account.updatedAt;
  });
}

/** Rechecks the password sessions now and whenever the file changes; returns a stop function. */
export function watchPasswordSessions(accounts: PasswordAccounts, sessions: Pick<SessionRegistry, "revokeAccounts">, intervalMs = 2_000): () => void {
  let seen: readonly PasswordAccount[] | null = null;
  const check = () => {
    const current = accounts.all();
    if (current === seen) return;
    seen = current;
    try {
      endStalePasswordSessions(accounts, sessions);
    } catch (error) {
      console.error(`Could not end the sessions of a changed sign-in password: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
