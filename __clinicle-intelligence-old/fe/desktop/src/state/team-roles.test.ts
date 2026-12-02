import { expect, it } from "vitest";
import { teamRolesWanted } from "./team-roles";

it("wants departments on a Team Cloud and on a server people sign in to in a browser, as today", () => {
  expect(teamRolesWanted({ team: { name: "Acme" } }, { desktop: true })).toBe(true);
  expect(teamRolesWanted({}, { desktop: false })).toBe(true);
  expect(teamRolesWanted({}, { desktop: true })).toBe(false);
  expect(teamRolesWanted({ cloudHome: true }, { desktop: false })).toBe(false);
  expect(teamRolesWanted({ team: { name: "Acme" } }, { desktop: false, client: true })).toBe(false);
});

it("wants them for a clinic account in any window, the desktop app's included, but never for a personal Cloud or a paired client", () => {
  expect(teamRolesWanted({}, { desktop: true, person: true })).toBe(true);
  expect(teamRolesWanted({ cloudHome: true }, { desktop: true, person: true })).toBe(false);
  expect(teamRolesWanted({}, { desktop: true, client: true, person: true })).toBe(false);
});
