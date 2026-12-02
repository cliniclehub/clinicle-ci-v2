import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

const skills = loadBundledSkills(join(process.cwd(), "be", "ai", "skills"));
const capabilities = [...new Set(skills.flatMap((skill) => skill.manifest.requiredCapabilities))];
const ids = (text: string) => selectBundledSkills(text, capabilities, skills).map((skill) => skill.manifest.id);

describe("bundled skill triggers", () => {
  it("do not match inside a UUID or a longer word", () => {
    for (const text of [
      "Run routine 3f9cadb1-0000-4000-8000-000000000000 now",
      "we hit a roadblock", "open my phonebook", "an androidlike robot", "add a graphic", "read the flowchart",
      "the xslides variable", "a subworkbook", "build a sitemap", "the best post for xavier",
      "مشيت للعيادة اليوم", "ركّبت ووردبريس على الموقع", "هذا تقريبا صحيح", "المستحضر الطبي",
    ]) expect(ids(text), text).toEqual([]);
  });

  it("match every term of every manifest as a whole word or phrase", () => {
    for (const { manifest } of skills) {
      for (const raw of manifest.triggerTerms) {
        const term = raw.replace(/\*$/, "").trim();
        for (const text of [term, `please ${term}, thanks`, `(${term.toUpperCase()})`, `«${term}»؟`]) {
          expect(ids(text), `${manifest.id}: ${text}`).toContain(manifest.id);
        }
      }
    }
  });

  it("still match plurals, stems, and Arabic words with attached particles and endings", () => {
    const expected: Record<string, string[]> = {
      "phone-harness": ["use adb.", "my Android's screen", "test the mobile apps", "a mobile application"],
      "data-dashboards": ["two dashboards", "our KPIs", "visualizing sales", "visualisation of it", "charting revenue"],
      "code-documents": ["merge the PDFs", "watermarked pages", "ودمج ملفات pdf"],
      "social-posts": ["three tweets", "tweeting daily", "LinkedIn posting plan", "social posts"],
      "publish-to-netlify": ["a web application", "deploy my application"],
      documents: ["أرسل التقرير", "والتقارير ثم تقريرًا", "أرفق تقريري", "للخطاب", "بالوورد"],
      spreadsheets: ["بالاكسل", "في الإكسل", "عدّل الشيت", "شيتات الشهر", "اعمل شيتس", "افتح الشيتس", "الـxlsx"],
      presentations: ["الشرائح", "سلايدات", "سلايدز", "سوّي سلايدز", "بالبوربوينت", "اعملpptx"],
    };
    for (const [id, texts] of Object.entries(expected)) for (const text of texts) expect(ids(text), text).toContain(id);
  });

  it("match a trigger in a script written without spaces anywhere", () => {
    const skill = { ...skills[0]!, manifest: { ...skills[0]!.manifest, requiredCapabilities: [], triggerTerms: ["报告"] } };
    expect(selectBundledSkills("请写报告吧", [], [skill])).toEqual([skill]);
  });

  it("stay fast on long runs of marks, letters and spaces after or before a term", () => {
    const terms = skills.flatMap((skill) => skill.manifest.triggerTerms.map((term) => term.replace(/\*$/, "")));
    const runs = ["\u064b", "\u0301", "ا", "s", "و", "ال", " "].map((run) => run.repeat(20000));
    const started = performance.now();
    for (const term of terms) {
      const skill = { ...skills[0]!, manifest: { ...skills[0]!.manifest, requiredCapabilities: [], triggerTerms: [term] } };
      for (const run of runs) selectBundledSkills(`${term}${run}ب ${run}${term}ب`, [], [skill]);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  }, 60_000);

  it("never match a term with nothing left to match", () => {
    for (const term of ["*", " * "]) {
      const skill = { ...skills[0]!, manifest: { ...skills[0]!.manifest, requiredCapabilities: [], triggerTerms: [term.trim()] } };
      expect(selectBundledSkills("anything at all", [], [skill]), term).toEqual([]);
    }
  });
});
