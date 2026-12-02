import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ACCESS_PREFIXES, SAFETY_PREFIXES, accessKeys, reviewMarkdown, safetyCriticalKeys } from "./locale-review.mjs";

const en = JSON.parse(readFileSync(new URL("../../../fe/desktop/src/locales/en.json", import.meta.url), "utf8"));
const under = (prefixes) => Object.keys(en).filter((key) => prefixes.some((prefix) => key.startsWith(prefix)));

describe("the native-review list", () => {
  const mustReview = safetyCriticalKeys(en);
  const shouldReview = accessKeys(en);

  it("asks first for every approval, permission, policy, secret and vault string, and for refusals and data protection", () => {
    expect(under(SAFETY_PREFIXES).filter((key) => !mustReview.includes(key))).toEqual([]);
    for (const prefix of ["approval.", "approvalMode.", "computerAsk.", "permissions.", "commandAllowlist.", "policy.", "secretCard.", "vault."]) {
      expect(mustReview.some((key) => key.startsWith(prefix))).toBe(true);
    }
    expect(mustReview).toEqual(expect.arrayContaining([
      "knowledgeBase.modelBlocked",
      "serverError.dataProtection.notAllowed",
      "team.deleteDescription",
      "server.teammates.requestDenied",
    ]));
    expect(mustReview).toEqual(Object.keys(en).filter((key) => mustReview.includes(key)));
  });

  it("asks second for who may use and see what, without repeating the first list", () => {
    expect(under(["botAccess.", "departmentPeople."]).filter((key) => !mustReview.includes(key) && !shouldReview.includes(key)))
      .toEqual([]);
    expect(under(ACCESS_PREFIXES).filter((key) => !mustReview.includes(key))).toEqual(shouldReview);
    expect(shouldReview.filter((key) => mustReview.includes(key))).toEqual([]);
  });

  it("leaves out ordinary navigation", () => {
    expect(mustReview).not.toContain("sidebar.nav.teamMap");
    expect(shouldReview).not.toContain("sidebar.nav.teamMap");
  });

  it("prints both tables and the word lists, escaping table syntax and naming what is missing", () => {
    const source = {
      "approval.run": "Run a | b",
      "approval.note": "First line\nSecond line",
      "botAccess.view": "Can view",
      "sidebar.home": "Home",
    };
    const pack = { "approval.run": "تشغيل a | b", "approval.note": "السطر الأول\nالسطر الثاني" };

    const markdown = reviewMarkdown(source, pack, "ar", { finalActions: ["إرسال", "حذف نهائي"], secretFields: undefined });

    expect(markdown.match(/^\| Key \| English \| Arabic \|$/gm)).toHaveLength(2);
    expect(markdown).toContain("| approval.run | Run a \\| b | تشغيل a \\| b |");
    expect(markdown).toContain("| approval.note | First line<br>Second line | السطر الأول<br>السطر الثاني |");
    expect(markdown).toContain("| botAccess.view | Can view | (missing) |");
    expect(markdown).not.toContain("sidebar.home");
    expect(markdown.indexOf("approval.run")).toBeLessThan(markdown.indexOf("botAccess.view"));
    expect(markdown).toContain("Words that stop a saved step");
    expect(markdown).toContain("إرسال, حذف نهائي");
    expect(markdown).toMatch(/SECRET_FIELDS\.ar.*\(missing\)/);
  });
});
