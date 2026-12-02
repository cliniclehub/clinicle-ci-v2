// Once, at server start: the named addresses of config.json's sign-in lists and the email-named accounts of
// signin-password.json become people.db rows. Neither file is rewritten, so an older server still reads them. The
// environment's lists (OMB_SIGNIN_EMAILS, OMB_SIGNIN_MEMBER_EMAILS) are not imported: they are read at every start and
// apply only to addresses without a row.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { allowedScopes, parseAllowList } from "./account-signin.ts";
import { signInListsOf } from "./admin-activity.ts";
import { createPasswordAccounts, PASSWORD_ACCOUNTS_FILE } from "./password-accounts.ts";
import type { PeopleStore } from "./people-store.ts";
import { signInFromEnv } from "./sign-in-env.ts";
import { teamEmailSchema } from "./team-roles.ts";

function savedConfig(dataDir: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

const named = (entries: readonly string[]): string[] => entries.flatMap((entry) => {
  const email = teamEmailSchema.safeParse(entry);
  return email.success ? [email.data] : [];
});

/** signin-password.json is there but cannot be read as accounts (a failed read looks like no accounts to createPasswordAccounts). */
function passwordFileUnreadable(file: string, readAccounts: number): boolean {
  if (!existsSync(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; accounts?: unknown };
    return parsed.version !== 1 || !Array.isArray(parsed.accounts) || parsed.accounts.length !== readAccounts;
  } catch {
    return true;
  }
}

export function migratePeople(options: { dataDir: string; people: PeopleStore; env?: NodeJS.ProcessEnv; log?: (line: string) => void }): void {
  const { dataDir, people } = options;
  const log = options.log ?? console.log;
  if (people.meta("migrated_at") !== null) return;
  const lists = signInListsOf(savedConfig(dataDir));
  const passwordFile = join(dataDir, PASSWORD_ACCOUNTS_FILE);
  const accounts = createPasswordAccounts(passwordFile).all();
  if (passwordFileUnreadable(passwordFile, accounts.length)) {
    // Nothing is moved and the one-time marker stays unset: the lists keep deciding, and a repaired file migrates at the next start.
    log(`people: ${PASSWORD_ACCOUNTS_FILE} is not readable (broken JSON or an unexpected shape), so nothing was migrated and passwords are ignored for now; fix or restore the file and the move will run at the next start`);
    return;
  }
  const moved = { admins: 0, members: 0, passwords: 0, skipped: 0 };
  // The lists as the running server reads them: the environment's list wins where it names anyone, entries lowercased.
  const fromEnv = signInFromEnv(options.env ?? process.env);
  const effective = { admins: parseAllowList((fromEnv.admins ?? lists.admins).join(",")), members: parseAllowList((fromEnv.members ?? lists.members).join(",")) };
  const adminThroughLists = (email: string) => allowedScopes(email, effective)?.includes("admin") === true;
  const naive = new Map<string, "admin" | "staff">();
  const final = new Map<string, "admin" | "staff">();
  const settle = (email: string, from: "admin" | "staff", listed: boolean, password: boolean): "admin" | "staff" => {
    const role = listed || password || adminThroughLists(email) ? "admin" : "staff";
    naive.set(email, from); final.set(email, role);
    return role;
  };
  const passwordAdmins = new Set(accounts.filter((account) => account.scopes.includes("admin")).map((account) => account.username));
  people.transaction(() => {
    for (const email of named(lists.admins)) {
      if (people.byEmail(email)) continue;
      people.create({ email, role: settle(email, "admin", true, false), createdBy: "migration" });
      moved.admins += 1;
    }
    for (const email of named(lists.members)) {
      if (people.byEmail(email)) continue;
      people.create({ email, role: settle(email, passwordAdmins.has(email) ? "admin" : "staff", false, passwordAdmins.has(email)), createdBy: "migration" });
      moved.members += 1;
    }
    for (const account of accounts) {
      const email = teamEmailSchema.safeParse(account.username);
      if (!email.success) {
        moved.skipped += 1;
        continue;
      }
      const passwordAdmin = account.scopes.includes("admin");
      const row = people.byEmail(email.data);
      if (row) {
        people.setPassword(row.id, account.hash, { mustChange: false });
      } else {
        const role = settle(email.data, passwordAdmin ? "admin" : "staff", false, passwordAdmin);
        people.create({ email: email.data, role, passwordHash: account.hash, createdBy: "migration" });
      }
      moved.passwords += 1;
    }
    people.setMeta("migrated_at", new Date().toISOString());
    people.setMeta("migrated", JSON.stringify(moved));
  });
  const differing = [...final].filter(([email, role]) => naive.get(email) !== role).length;
  const skipped = moved.skipped > 0
    ? `; ${moved.skipped} password accounts without an email address were not moved and can no longer sign in (add them with openmausbot people add EMAIL)`
    : "";
  const kept = differing > 0 ? `; ${differing} addresses are admins through the sign-in lists although they were named as members or had no admin password` : "";
  log(`people: moved ${moved.admins} admins, ${moved.members} staff and ${moved.passwords} passwords into people.db${skipped}${kept}`);
}
