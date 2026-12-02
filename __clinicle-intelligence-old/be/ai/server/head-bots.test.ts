// C8: what a head of department may do to the bots of their departments (C§3.4).
import { describe, expect, it } from "vitest";

import { HEAD_APPROVAL_MODES, headBotViolation, headsBot } from "./head-bots.ts";

const roles = { isManager: (email: string, department: string) => email === "head@clinic.example" && (department === "Front Desk" || department === "Billing") };
const ctx = { headed: ["Front Desk", "Billing"], sections: ["Front Desk", "Billing", "Nursing"], ceiling: "auto" as const, creating: false };

describe("headsBot", () => {
  it("is true for a bot in a department the person heads, and false for General, a Chief, a person's own bot and another department", () => {
    expect(headsBot(roles, "head@clinic.example", { section: " Front Desk " })).toBe(true);
    expect(headsBot(roles, "head@clinic.example", { section: "" })).toBe(false);
    expect(headsBot(roles, "head@clinic.example", {})).toBe(false);
    expect(headsBot(roles, "head@clinic.example", { section: "Front Desk", chiefOfStaff: true })).toBe(false);
    expect(headsBot(roles, "head@clinic.example", { section: "Front Desk", defaultBot: { person: "ada@clinic.example" } })).toBe(false);
    expect(headsBot(roles, "head@clinic.example", { section: "Nursing" })).toBe(false);
    expect(headsBot(roles, null, { section: "Front Desk" })).toBe(false);
    expect(headsBot(roles, "head@clinic.example", undefined)).toBe(false);
  });
});

describe("headBotViolation", () => {
  it("refuses what is not a profile, a department or an approval level, and an id on create", () => {
    for (const field of ["visibility", "computer", "cwd", "browser", "mcpServers", "composio", "chiefOfStaff", "managedSections"]) {
      expect(headBotViolation({ [field]: "x" }, ctx)?.errorKey, field).toBe("serverError.head.field");
      expect(headBotViolation({ section: "Front Desk", settings: { [field]: "x" } }, { ...ctx, creating: true })?.errorKey, `settings.${field}`).toBe("serverError.head.field");
    }
    expect(headBotViolation({ section: "Front Desk", preset: "x" }, { ...ctx, creating: true })).toMatchObject({ errorKey: "serverError.head.field", errorParams: { field: "preset" } });
    expect(headBotViolation({ section: "Front Desk", threadId: "t-12345678" }, { ...ctx, creating: true })?.errorKey).toBe("serverError.head.field");
  });

  it("never lets a head move a bot holding finance or restricted data, nor give it clinic data (E19, E-K6)", () => {
    const locked = { ...ctx, locked: true, current: "Front Desk" };
    expect(headBotViolation({ section: "Billing" }, locked)).toMatchObject({ code: "head_data_move", errorKey: "serverError.head.dataMove" });
    expect(headBotViolation({ section: null }, locked)?.code).toBe("head_data_move");
    expect(headBotViolation({ section: " Front Desk ", name: "Desk" }, locked)).toBeNull();
    expect(headBotViolation({ name: "Desk" }, locked)).toBeNull();
    expect(headBotViolation({ section: "Billing" }, { ...ctx, current: "Front Desk" })).toBeNull();
    expect(headBotViolation({ dataConnections: ["weller-general"] }, ctx)).toMatchObject({ code: "head_field", errorParams: { field: "dataConnections" } });
  });

  it("keeps the bot inside the departments the head heads", () => {
    for (const section of [null, "", "  ", "Nursing", "Pharmacy", 7]) {
      expect(headBotViolation({ section }, ctx)?.errorKey, String(section)).toBe("serverError.head.moveOut");
    }
    expect(headBotViolation({ name: "Desk" }, { ...ctx, creating: true })?.errorKey, "a department is required on create").toBe("serverError.head.moveOut");
    expect(headBotViolation({ section: "Front Desk" }, { ...ctx, sections: ["Billing"] })?.errorKey, "a department that no longer exists").toBe("serverError.head.moveOut");
  });

  it("allows Ask, Auto-accept edits and Auto within the clinic's ceiling, never Full or Custom", () => {
    expect(HEAD_APPROVAL_MODES).toEqual(["ask", "edits", "auto"]);
    for (const mode of ["full", "custom", "anything"]) expect(headBotViolation({ approvalMode: mode }, ctx)?.errorKey, mode).toBe("serverError.head.approvalFull");
    expect(headBotViolation({ approvalMode: "auto" }, { ...ctx, ceiling: "ask" })).toMatchObject({ errorKey: "serverError.head.approvalPolicy", errorParams: { mode: "ask" } });
    expect(headBotViolation({ approvalMode: "auto" }, ctx)).toBeNull();
  });

  it("accepts instructions, a model, archiving, Auto-accept edits and a move between two departments headed", () => {
    expect(headBotViolation({ soul: "Be kind", modelSelection: { instanceId: "x", model: "y" }, hidden: true, approvalMode: "edits", section: "Billing" }, ctx)).toBeNull();
    expect(headBotViolation({ name: "Desk", section: "Front Desk", useDefaults: true, settings: { soul: "Hi", approvalMode: "ask" } }, { ...ctx, creating: true })).toBeNull();
    expect(headBotViolation({ color: "blue", unread: false }, ctx)).toBeNull();
  });
});
