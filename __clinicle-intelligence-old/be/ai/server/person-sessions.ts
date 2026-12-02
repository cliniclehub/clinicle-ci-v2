// A person's sessions end when their row says so: disabled, a password set or reset, a change of scopes, or (a platform
// admin) removed. Every session of the retired signin-password.json store ends too: people.db is where passwords live now.
import { PERSON_SESSION_PREFIX, type PeopleStore } from "./people-store.ts";
import type { SessionRegistry } from "./sessions.ts";

/** Returns how many sessions ended. */
export function endStalePersonSessions(people: Pick<PeopleStore, "list">, sessions: Pick<SessionRegistry, "revokeAccounts">): number {
  const byId = new Map(people.list().map((person) => [person.id, person]));
  return sessions.revokeAccounts((session) => {
    if (!session.userId.startsWith("password:")) return false;
    if (!session.userId.startsWith(PERSON_SESSION_PREFIX)) return true;
    const person = byId.get(session.userId.slice(PERSON_SESSION_PREFIX.length));
    return !person || person.status === "disabled" || session.createdAt < person.sessionsValidAfter;
  });
}

/** Checks now and on every change to the people (this server's writes at once, the CLI's within a poll); returns a stop
 * function. */
export function watchPersonSessions(people: Pick<PeopleStore, "list" | "onChange">, sessions: Pick<SessionRegistry, "revokeAccounts">): () => void {
  const check = () => {
    try {
      endStalePersonSessions(people, sessions);
    } catch (error) {
      console.error(`Could not end the sessions of a changed person: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  check();
  return people.onChange(check);
}
