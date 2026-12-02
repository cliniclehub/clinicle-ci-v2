import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { documentsCapabilities } from "./documents-config.ts";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

const root = join(process.cwd(), "be", "ai", "skills");
const skills = loadBundledSkills(root);
const bodies = new Map(skills.map((skill) => [skill.manifest.id, skill.instructions]));
const IDS = ["documents", "spreadsheets", "presentations", "code-documents"];
const BOTH = ["documents", "documentsSandbox"];
const picked = (text: string, capabilities = BOTH) => selectBundledSkills(text, capabilities, skills).map((skill) => skill.manifest.id).filter((id) => IDS.includes(id));

describe("the documents skills", () => {
  it("are bundled with their capability: the sandbox only for code-documents", () => {
    for (const id of IDS) expect(skills.find((skill) => skill.manifest.id === id)?.manifest.defaultEnabled, id).toBe(true);
    expect(skills.filter((skill) => IDS.includes(skill.manifest.id)).map((skill) => [skill.manifest.id, skill.manifest.requiredCapabilities])).toEqual([
      ["code-documents", ["documentsSandbox"]], ["documents", ["documents"]], ["presentations", ["documents"]], ["spreadsheets", ["documents"]]]);
  });

  it("are each chosen by an English and an Arabic request, and not by an unrelated one", () => {
    const requests: Record<string, string[]> = {
      documents: ["Write a report on last month's visits as a PDF", "Draft a memo about the new rota", "I need a Word document for the policy", "اكتب لي تقرير الشهر في ملف وورد", "أريد خطاب رسمي للمورد", "حضّر محضر اجتماع الفريق"],
      spreadsheets: ["Make an Excel file for the budget", "build an xlsx tracker", "اعمل لي ملف اكسل للمواعيد", "أحتاج جدول بيانات للمخزون"],
      presentations: ["Make a presentation about our results", "a PowerPoint for the board", "slides for Monday's training", "اعمل عرض تقديمي عن الخطة", "أريد شرائح عن النتائج"],
      "code-documents": ["Add a pivot table to the workbook", "merge the PDFs into one file", "conditional formatting on the totals", "اعمل جدول محوري للزيارات", "أريد دمج ملفات pdf"],
    };
    for (const [id, texts] of Object.entries(requests)) for (const text of texts) expect(picked(text), text).toContain(id);
    for (const text of ["what is a pdf reader", "Excellent work, thanks", "check the memory usage", "how do I post to the API", "ما هو الطقس اليوم"]) expect(picked(text), text).toEqual([]);
  });

  it("are not chosen by a word that only contains a trigger, and still are by the trigger at either end of the text", () => {
    for (const text of ["Is this a fair representation of the data?", "no misrepresentation please", "مشيت للعيادة اليوم", "تمشيت بعد الدوام", "ركّبت ووردبريس على الموقع"]) expect(picked(text), text).toEqual([]);
    expect(picked("Presentation for the board, please")).toContain("presentations");
    expect(picked("I need the\npresentation by noon")).toContain("presentations");
    expect(picked("اعمل لي شيت للمصاريف")).toContain("spreadsheets");
    expect(picked("عدّل الشيت المرفق")).toContain("spreadsheets");
    expect(picked("حط الملاحظات في وورد")).toContain("documents");
  });

  it("stay out when documents are off, and code-documents needs the sandbox", () => {
    const text = "make a presentation and merge the pdfs, an Excel file and a Word document";
    expect(picked(text, [])).toEqual([]);
    expect(picked(text, ["documents"]).sort()).toEqual(["documents", "presentations", "spreadsheets"]);
    expect(picked(text, ["documentsSandbox"])).toEqual(["code-documents"]);
    expect(picked(text).sort()).toEqual(["code-documents", "documents", "presentations", "spreadsheets"]);
  });

  it("offer the capabilities that the host flags offer, and none when the turn mounts no agents tools", () => {
    const cfg = { documents: { socket: "/run/d.sock", sandboxSocket: "/run/s.sock" } };
    expect(documentsCapabilities(cfg, {}, { documents: true }, true)).toEqual(BOTH);
    expect(documentsCapabilities(cfg, {}, {}, true)).toEqual(BOTH);
    expect(documentsCapabilities(cfg, {}, { documents: false }, true)).toEqual([]);
    expect(documentsCapabilities({ documents: { socket: "/run/d.sock" } }, {}, undefined, true)).toEqual(["documents"]);
    expect(documentsCapabilities(cfg, { documents: { sandbox: false } }, undefined, true)).toEqual(["documents"]);
    expect(documentsCapabilities({}, {}, undefined, true)).toEqual([]);
    // An engine without the agents tools (agentsMcp false) cannot call create_file or run_python: no skill tells it to.
    expect(documentsCapabilities(cfg, {}, {}, false)).toEqual([]);
  });

  it("name no tool or file of the reference app, and each names the tools of its own work", () => {
    for (const id of IDS) expect(bodies.get(id), id).not.toMatch(/activate_skill|read_skill_file|read_file|template_file_id|file_id|reference\/|clinicle_docs/);
    expect(bodies.get("documents")).toContain("create_file");
    expect(bodies.get("spreadsheets")).toContain("create_file");
    expect(bodies.get("presentations")).toContain("plan_presentation");
    expect(bodies.get("presentations")).toContain("design_presentation");
    expect(bodies.get("code-documents")).toContain("run_python");
    for (const id of ["documents", "spreadsheets", "presentations"]) expect(bodies.get(id), id).toContain("get_file_spec");
  });

  it("tell the code where its files go and what it can import", () => {
    const code = bodies.get("code-documents") ?? "";
    expect(code).toContain("/work/out");
    expect(code).toContain("/work/tmp");
    expect(code).toContain("/work/in");
    expect(code).toContain("clinicle_app.documents");
  });

  it("leave the theme to the installation's default, and do not promise the code an installation's own themes", () => {
    for (const id of IDS) expect(bodies.get(id), id).not.toMatch(/`"?clinic"?`\s*\(default|default[:;]?\s*`clinic`|use it unless the user asks otherwise/);
    const code = bodies.get("code-documents") ?? "";
    expect(code).not.toContain("an installation may add more to `THEMES`");
    expect(code).toContain("`THEMES` holds only the built-in themes");
  });

  it("carry the example decks that plan_presentation returns, one left to right and one right to left", () => {
    for (const [file, direction] of [["example-ltr.json", "ltr"], ["example-rtl.json", "rtl"]] as const) {
      const deck = JSON.parse(readFileSync(join(root, "presentations", file), "utf8")) as { title: string; direction: string; css: string; slides: Array<{ html: string }> };
      expect(deck.direction, file).toBe(direction);
      expect(deck.css.length, file).toBeGreaterThan(0);
      expect(deck.slides.length, file).toBeGreaterThanOrEqual(4);
      expect(deck.slides.every((slide) => slide.html.includes("class='slide'")), file).toBe(true);
    }
  });
});
