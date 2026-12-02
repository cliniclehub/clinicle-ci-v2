// `openmausbot password set|list|remove` wrote signin-password.json, which a server since people.db no longer reads:
// the command now prints PASSWORDS_MOVED and exits 2 (cli.ts). runPassword stays for the file's own tests and helpers.
import { join } from "node:path";

import { defaultSetupIo } from "./cli-prompts.ts";
import { createPasswordAccounts, normalizeUsername, PASSWORD_ACCOUNTS_FILE, passwordProblem } from "./password-accounts.ts";
import { hashPassword, type PasswordHashParams } from "./password-hash.ts";
import type { Scope } from "./sessions.ts";

export const PASSWORDS_MOVED = "Passwords belong to people now: use openmausbot people add EMAIL, or openmausbot people reset-password EMAIL.";

export interface PasswordCommand {
  action: "set" | "list" | "remove";
  username?: string;
  member: boolean;
  dataDir: string;
}

export interface PasswordIo {
  log(line: string): void;
  error(line: string): void;
  /** A terminal is attached: ask, hiding the password. Otherwise the password is the first line of stdin. */
  interactive: boolean;
  ask(question: string): Promise<string>;
  secret(question: string): Promise<string>;
  piped(): Promise<string>;
}

async function firstLineOfStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.includes("\n")) break;
  }
  return text.split(/\r?\n/)[0] ?? "";
}

export function defaultPasswordIo(): PasswordIo {
  const interactive = process.stdin.isTTY === true;
  const prompts = interactive ? defaultSetupIo() : null;
  return {
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    interactive,
    ask: (question) => prompts!.ask(question),
    secret: (question) => prompts!.secret(question),
    piped: firstLineOfStdin,
  };
}

const access = (scopes: readonly Scope[]) => (scopes.includes("admin") ? "full access" : "chat and approvals");

export async function runPassword(command: PasswordCommand, io: PasswordIo = defaultPasswordIo(), hashParams: Partial<PasswordHashParams> = {}): Promise<number> {
  const accounts = createPasswordAccounts(join(command.dataDir, PASSWORD_ACCOUNTS_FILE));
  if (command.action === "list") {
    const saved = accounts.list();
    if (!saved.length) io.log("no password is saved on this server; add one with: openmausbot password set USERNAME");
    for (const account of saved) io.log(`${account.username.padEnd(40)} ${access(account.scopes)}`);
    return 0;
  }
  if (command.action === "remove") {
    const username = normalizeUsername(command.username ?? "");
    if (!username || !accounts.remove(username)) {
      io.error(`${command.username ?? ""} has no saved password`);
      return 1;
    }
    io.log(`${username} can no longer sign in with a password; its sessions end within a few seconds`);
    return 0;
  }
  let rawUsername = command.username;
  if (rawUsername === undefined) {
    if (!io.interactive) {
      io.error("name the account: openmausbot password set USERNAME (the password is read from stdin)");
      return 2;
    }
    rawUsername = await io.ask("Username: ");
  }
  const username = normalizeUsername(rawUsername);
  if (!username) {
    io.error("a username is 1-64 letters, digits, dots, dashes, underscores or @");
    return 2;
  }
  const password = io.interactive ? await io.secret(`Password for ${username}: `) : await io.piped();
  const problem = passwordProblem(password);
  if (problem) {
    io.error(`password not saved: ${problem}`);
    return 2;
  }
  if (io.interactive && (await io.secret("The same password again: ")) !== password) {
    io.error("password not saved: the two passwords differ");
    return 2;
  }
  const scopes: Scope[] = command.member ? ["client"] : ["admin", "client"];
  const replacing = accounts.find(username) !== undefined;
  try {
    accounts.set({ username, hash: await hashPassword(password, hashParams), scopes });
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  io.log(`${username} can sign in at /pair with this password (${access(scopes)})`);
  if (replacing) io.log("sessions signed in with the old password end within a few seconds");
  return 0;
}
