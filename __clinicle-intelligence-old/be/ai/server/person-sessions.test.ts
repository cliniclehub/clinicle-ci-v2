import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPasswordAccounts, endStalePasswordSessions, PASSWORD_ACCOUNTS_FILE, passwordUserId } from "./password-accounts.ts";
import { endStalePersonSessions, watchPersonSessions } from "./person-sessions.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore } from "./people-store.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
let clock: number;
let people: PeopleStore;
let sessions: SessionRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-person-sessions-"));
  clock = 1_000;
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock });
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock, emailScopes: () => ["client"] });
});
afterEach(async () => {
  sessions.close();
  people.close();
  await removeTempDir(dir);
});

const signIn = (id: string, scopes: Array<"admin" | "client"> = ["client"]) => sessions.issue({ label: "x", scopes, userId: `${PERSON_SESSION_PREFIX}${id}` });

describe("ending a person's sessions", () => {
  it("ends those of a disabled person, a reset password, a removed platform admin and every legacy password account", () => {
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    const bo = people.create({ email: "bo@clinic.example", role: "staff" });
    const cy = people.create({ email: "cy@clinic.example", role: "staff" });
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    clock = 2_000;
    const adas = signIn(ada.id), bos = signIn(bo.id), cys = signIn(cy.id), supports = signIn(support.id);
    const legacy = sessions.issue({ label: "old", scopes: ["admin", "client"], userId: passwordUserId("frontdesk") });
    const paired = sessions.issue({ label: "paired", scopes: ["admin", "client"] });
    const email = sessions.issue({ label: "code", scopes: ["client"], userId: "email:dee@clinic.example", email: "dee@clinic.example" });
    expect(endStalePersonSessions(people, sessions)).toBe(1);
    expect(sessions.authenticate(legacy.token)).toBeNull();

    clock = 3_000;
    people.update(ada.id, { status: "disabled" });
    people.setPassword(bo.id, "scrypt$new", { mustChange: true, tempExpiresAt: 9_000 });
    people.removePlatform(support.id);
    expect(endStalePersonSessions(people, sessions)).toBe(3);
    for (const gone of [adas, bos, supports]) expect(sessions.authenticate(gone.token)).toBeNull();
    for (const kept of [cys, paired, email]) expect(sessions.authenticate(kept.token)).not.toBeNull();
  });

  it("keeps a session issued after the bump, and ends one for a person who is not there", () => {
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    clock = 2_000;
    people.setPassword(ada.id, "scrypt$x", { mustChange: false });
    const after = signIn(ada.id);
    const nobody = signIn("u_AAAAAAAAAAAAAAAA");
    expect(endStalePersonSessions(people, sessions)).toBe(1);
    expect(sessions.authenticate(after.token)).not.toBeNull();
    expect(sessions.authenticate(nobody.token)).toBeNull();
  });

  it("checks at once, and again on every change to the people, the CLI's included", async () => {
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    const legacy = sessions.issue({ label: "old", scopes: ["client"], userId: passwordUserId("frontdesk") });
    const adas = signIn(ada.id);
    const stop = watchPersonSessions(people, sessions);
    expect(sessions.authenticate(legacy.token)).toBeNull();
    clock = 2_000;
    people.update(ada.id, { status: "disabled" });
    expect(sessions.authenticate(adas.token)).toBeNull();
    stop();
  });

  it("is signed out by an older server too, which knows no person session (rollback)", () => {
    const ada = people.create({ email: "ada@clinic.example", role: "admin" });
    const old = createPasswordAccounts(join(dir, PASSWORD_ACCOUNTS_FILE), { now: () => clock });
    old.set({ username: "frontdesk", hash: "scrypt$fd", scopes: ["admin", "client"] });
    clock = 2_000;
    const adas = signIn(ada.id, ["admin", "client"]);
    expect(endStalePasswordSessions(old, sessions)).toBe(1);
    expect(sessions.authenticate(adas.token)).toBeNull();
  });
});
