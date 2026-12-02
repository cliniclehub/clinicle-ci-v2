import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readMembership } from "../lib/membership";
import { accountChange, accountInvite, accountLists, CopyLink, inviteLink, lastSeenLabel, mergePeople, PeopleTable, peopleFromSessions, PortalPeople, showsEmailWarning, type Person } from "./PeopleSection";

describe("people helpers", () => {
  it("does not warn that invites won't work before anyone is invited, since the first invite turns email sign-in on", () => {
    const empty = { admins: [], members: [] };
    const one = { admins: [], members: ["lina@example.test"] };
    expect(showsEmailWarning(false, empty, false)).toBe(false);
    expect(showsEmailWarning(false, null, false)).toBe(false);
    expect(showsEmailWarning(false, one, false)).toBe(true);
    expect(showsEmailWarning(true, one, false)).toBe(false);
    expect(showsEmailWarning(null, one, false)).toBe(false);
    expect(showsEmailWarning(false, empty, true)).toBe(true);
  });

  it("builds an invite link that opens the sign-in page with the address filled in", () => {
    expect(inviteLink("https://acme.agentada.cc/", "Bob@Acme.test")).toBe("https://acme.agentada.cc/pair?email=Bob%40Acme.test");
    expect(inviteLink("https://acme.agentada.cc", "@acme.test")).toBe("https://acme.agentada.cc/pair");
  });

  it("joins the sign-in list with devices and this month's usage, by address", () => {
    const people = mergePeople(
      { admins: ["Ada@Example.test"], members: ["bob@acme.test", "@acme.test", "ada@example.test"] },
      [
        { email: "ada@example.test", lastSeenAt: 1_000 },
        { email: "ADA@example.test", lastSeenAt: 5_000 },
        { label: "phone", lastSeenAt: 9_000 } as { email?: string; lastSeenAt: number },
      ],
      [{ key: "user:ada@example.test", turns: 12, costUsd: 3.5 }, { key: "owner", turns: 1, costUsd: 0.1 }],
    );
    expect(people).toEqual([
      { entry: "ada@example.test", role: "admin", isDomain: false, lastSeenAt: 5_000, devices: 2, turns: 12, costUsd: 3.5 },
      { entry: "bob@acme.test", role: "member", isDomain: false, lastSeenAt: null, devices: 0, turns: 0, costUsd: null },
      { entry: "@acme.test", role: "member", isDomain: true, lastSeenAt: null, devices: 0, turns: 0, costUsd: null },
    ]);
    const estimated = mergePeople({ admins: ["ada@example.test"], members: [] }, [], [{ key: "user:ada@example.test", turns: 2, costUsd: 1.5, estimatedUsd: 0.5 }]);
    expect(estimated[0]).toMatchObject({ costUsd: 1.5, estimated: true });
    expect(renderToStaticMarkup(createElement(PeopleTable, { people: estimated, busy: false, onRole() {}, onRemove() {}, onLink() {} }))).toContain("~$1.50");
    expect(lastSeenLabel(null)).toBe("Never");
    expect(lastSeenLabel(Date.now() - 60_000)).toBe("Today");
    expect(lastSeenLabel(Date.parse("2026-09-01T12:00:00Z"), Date.parse("2026-09-10T12:00:00Z"))).toBe("2026-09-01");
  });
});

describe("people on a server that keeps accounts (people.db)", () => {
  const person = (email: string, role: "owner" | "admin" | "staff", status: "active" | "disabled" = "active") =>
    ({ id: `u_${email.split("@")[0]}`, email, name: "", role, status, departments: [], heads: [], lastSignInAt: null, createdAt: 0, mustChangePassword: false });
  const accounts = [person("ada@example.test", "owner"), person("bob@acme.test", "admin"), person("cy@acme.test", "staff"), person("dee@acme.test", "staff", "disabled")];

  it("shows the active accounts as the card's two lists, the owner with the admins", () => {
    expect(accountLists(accounts)).toEqual({ admins: ["ada@example.test", "bob@acme.test"], members: ["cy@acme.test"] });
    // So the warning that invite links won't work still counts who was invited.
    expect(showsEmailWarning(false, accountLists(accounts), false)).toBe(true);
    expect(showsEmailWarning(false, accountLists([]), false)).toBe(false);
  });

  it("invites by adding an account as staff or admin, and enables again one that was removed", () => {
    expect(accountInvite(accounts, "new@acme.test", "member")).toEqual({ path: "/api/people", method: "POST", body: { email: "new@acme.test", role: "staff" } });
    expect(accountInvite(accounts, "new@acme.test", "admin")).toEqual({ path: "/api/people", method: "POST", body: { email: "new@acme.test", role: "admin" } });
    expect(accountInvite(accounts, "dee@acme.test", "member")).toEqual({ path: "/api/people/u_dee", method: "PATCH", body: { status: "active" } });
    expect(accountInvite(accounts, "dee@acme.test", "admin")).toEqual({ path: "/api/people/u_dee", method: "PATCH", body: { status: "active", role: "admin" } });
    expect(accountInvite(accounts, "ada@example.test", "member")).toEqual({ path: "/api/people/u_ada", method: "PATCH", body: { status: "active" } });
  });

  it("makes someone an admin or staff, or removes them, by changing their account", () => {
    expect(accountChange(accounts, "cy@acme.test", { role: "admin" })).toEqual({ path: "/api/people/u_cy", method: "PATCH", body: { role: "admin" } });
    expect(accountChange(accounts, "bob@acme.test", { role: "member" })).toEqual({ path: "/api/people/u_bob", method: "PATCH", body: { role: "staff" } });
    expect(accountChange(accounts, "bob@acme.test", "remove")).toEqual({ path: "/api/people/u_bob", method: "PATCH", body: { status: "disabled" } });
    expect(accountChange(accounts, "nobody@acme.test", "remove")).toBeNull();
  });

  it("shows a new account's temporary password once, next to the link", () => {
    const html = renderToStaticMarkup(createElement(CopyLink, { link: "Tmp-pass-1234", label: "people.temporaryPassword", hint: "people.temporaryPasswordHint" }));
    expect(html).toContain("Tmp-pass-1234");
    expect(html).toContain("Temporary password");
    expect(html).not.toContain("Invite link");
  });
});

describe("people table", () => {
  const people: Person[] = [
    { entry: "ada@example.test", role: "admin", isDomain: false, lastSeenAt: null, devices: 2, turns: 12, costUsd: 3.5 },
    { entry: "@acme.test", role: "member", isDomain: true, lastSeenAt: null, devices: 0, turns: 0, costUsd: null },
  ];
  const noop = () => {};

  it("shows role chips, devices, spend, and the actions that fit each row", () => {
    const html = renderToStaticMarkup(createElement(PeopleTable, { people, busy: false, onRole: noop, onRemove: noop, onLink: noop }));
    expect(html).toContain("ada@example.test");
    expect(html).toContain("Admin");
    expect(html).toContain("2 device(s)");
    expect(html).toContain("$3.50");
    expect(html).toContain("Never");
    expect(html).toContain("everyone at acme.test");
    expect(html).toContain(">Make user<");
    expect(html).toContain(">Make admin<");
    expect(html).toContain(">Remove<");
    expect(html).toContain('aria-label="Invite link"');
  });

  it("says so when nobody is on the list", () => {
    expect(renderToStaticMarkup(createElement(PeopleTable, { people: [], busy: false, onRole: noop, onRemove: noop, onLink: noop }))).toContain("Nobody yet");
  });
});

describe("people on a workspace the organisation's Admin manages", () => {
  const url = "https://admin.example.test/people?workspace=acme";

  it("reads who decides membership defensively, defaulting to this server's own list", () => {
    expect(readMembership({ membership: { authority: "portal", pairingCodes: false, peopleUrl: url } })).toEqual({ authority: "portal", pairingCodes: false, peopleUrl: url });
    expect(readMembership({})).toEqual({ authority: "local", pairingCodes: true, peopleUrl: null });
    expect(readMembership(null)).toEqual({ authority: "local", pairingCodes: true, peopleUrl: null });
    for (const peopleUrl of ["javascript:alert(1)", "http://admin.example.test/people", "not a url", 7]) {
      expect(readMembership({ membership: { authority: "portal", peopleUrl } }).peopleUrl, String(peopleUrl)).toBeNull();
    }
  });

  it("lists who signed in, by address, with role from their sessions", () => {
    const people = peopleFromSessions(
      [
        { email: "Bob@acme.test", lastSeenAt: 2_000, scopes: ["client"] },
        { email: "ada@acme.test", lastSeenAt: 1_000, scopes: ["admin", "client"] },
        { email: "bob@acme.test", lastSeenAt: 7_000, scopes: ["client"] },
        { lastSeenAt: 9_000, scopes: ["admin", "client"] },
      ],
      [{ key: "user:bob@acme.test", turns: 3, costUsd: 1.25 }],
    );
    expect(people).toEqual([
      { entry: "ada@acme.test", role: "admin", isDomain: false, lastSeenAt: 1_000, devices: 1, turns: 0, costUsd: null },
      { entry: "bob@acme.test", role: "member", isDomain: false, lastSeenAt: 7_000, devices: 2, turns: 3, costUsd: 1.25 },
    ]);
  });

  it("says where people are managed, links there safely, and offers nothing to edit", () => {
    const people: Person[] = [{ entry: "bob@acme.test", role: "member", isDomain: false, lastSeenAt: null, devices: 1, turns: 3, costUsd: 1.25 }];
    const html = renderToStaticMarkup(createElement(PortalPeople, { peopleUrl: url, people }));
    expect(html).toContain("data-people-portal");
    expect(html).toContain("People are managed in your organization&#x27;s Admin");
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Manage people in Admin");
    expect(html).toContain("bob@acme.test");
    expect(html).toContain("$1.25");
    expect(html).not.toMatch(/Make admin|Make user|>Remove<|Invite link|<input|<form|pairing code|ends their account sessions/);
    expect(renderToStaticMarkup(createElement(PortalPeople, { peopleUrl: null, people: [] }))).toContain("Nobody has signed in here yet.");
  });
});
