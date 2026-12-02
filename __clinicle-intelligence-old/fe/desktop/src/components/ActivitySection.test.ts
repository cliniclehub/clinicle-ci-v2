import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { actionLabel, activityQuery, changedText, describeEntry, formatValue, whoLabel, type ActivityEntry } from "@/lib/activity";
import { setLocale } from "@/lib/i18n";
import { ActivityRow } from "./ActivitySection";

afterEach(() => setLocale("en"));

const visibility: ActivityEntry = {
  type: "admin", at: "2026-09-21T09:00:00.000Z", who: "boss@example.test", what: "visibility", action: "visibility.update",
  target: { kind: "bot", id: "b1", name: "Payroll" }, changed: ["visibility"], before: { visibility: "everyone" }, after: { visibility: { people: ["ada@example.test"] } },
};
const approval: ActivityEntry = {
  type: "approval", at: "2026-09-20T11:00:00.000Z", who: "ada@example.test", what: "user-approved", source: "user", bot: "Ops", tool: "Bash", summary: "echo hi", threadId: "t1",
};

describe("activity helpers", () => {
  it("builds the query the list and the CSV share, leaving empty filters out", () => {
    expect(activityQuery({ who: "", what: "all", from: "", to: "" })).toBe("");
    expect(activityQuery({ who: " ada ", what: "visibility", from: "2026-09-01", to: "2026-09-30" }))
      .toBe("?who=ada&what=visibility&from=2026-09-01&to=2026-09-30");
  });

  it("says what happened in the reader's words", () => {
    expect(describeEntry(visibility)).toBe("Changed who can see a bot: Payroll");
    expect(describeEntry(approval)).toBe("Approved: Bash in Ops");
    expect(describeEntry({ ...visibility, action: "future.thing", target: undefined })).toBe("future.thing");
    expect(whoLabel("Command line")).toBe("Command line");
    expect(whoLabel("")).toBe("—");
    expect(formatValue({ people: ["ada@example.test"] })).toBe('{"people":["ada@example.test"]}');
    expect(formatValue(null)).toBe("—");
  });
});

describe("activity row", () => {
  it("shows who did what and offers the changed values", () => {
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: visibility }));
    expect(html).toContain("boss@example.test");
    expect(html).toContain("Changed who can see a bot: Payroll");
    expect(html).toContain("Changed: Who can see it");
    expect(html).toContain('aria-expanded="false"');
  });

  it("shows an answered card with its summary", () => {
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: approval }));
    expect(html).toContain("Approved: Bash in Ops");
    expect(html).toContain("echo hi");
    expect(html).not.toContain("aria-expanded");
  });
});

describe("activity words", () => {
  it("names the sign-in, people, data and conversation actions, in Arabic too", () => {
    expect(actionLabel("session", "signin")).toBe("Signed in");
    expect(actionLabel("session", "signin.refused")).toBe("Sign-in refused");
    expect(actionLabel("bot", "bot.create")).toBe("Created a bot");
    expect(actionLabel("people", "account.password-reset")).toBe("Reset a password");
    expect(actionLabel("conversation", "conversation.share")).toBe("Shared a conversation");
    expect(whoLabel("Sign-in")).toBe("Sign-in");
    setLocale("ar");
    expect(actionLabel("session", "signin")).not.toBe("Signed in");
    expect(actionLabel("session", "signin")).toMatch(/[\u0600-\u06FF]/);
    expect(whoLabel("Sign-in")).toMatch(/[\u0600-\u06FF]/);
  });

  it("shows changed settings by a user-facing name, never an internal key", () => {
    expect(changedText(["visibility"])).toBe("Who can see it");
    expect(changedText(["onboarding.completedAt", "managedSections"])).toBe("Settings");
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: { ...visibility, changed: ["onboarding.completedAt"] } }));
    expect(html).not.toContain("onboarding.completedAt");
  });
});
