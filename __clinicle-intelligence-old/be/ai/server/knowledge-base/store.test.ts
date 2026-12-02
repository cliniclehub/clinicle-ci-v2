import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { KnowledgeStoreUnavailable, KnowledgeStoreVersionError, chunk, createKnowledgeStore, knowledgeUpload, PASSAGE_CHARS, TABLE_HEADER_MAX } from "./store.ts";

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-store-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("cuts a long paragraph only between sentences", () => {
  const sentences = Array.from({ length: 40 }, (_, index) => `Rule ${index} requires the approval of a line manager before travel.`);
  const passages = chunk("Policy.txt", sentences.join(" "));
  expect(passages.length).toBeGreaterThan(1);
  for (const passage of passages) expect(passage.length).toBeLessThanOrEqual(1100);
  expect(passages.join(" ")).toBe(sentences.join(" "));
  for (const sentence of sentences) expect(passages.some((passage) => passage.includes(sentence))).toBe(true);
});

it("falls back to words, then characters, only for text with no sentence or line breaks", () => {
  const passages = chunk("Run.txt", `${"word ".repeat(400)}${"x".repeat(2500)}`);
  for (const passage of passages) expect(passage.length).toBeLessThanOrEqual(1100);
  expect(passages.join(" ").replace(/\s+/gu, "")).toBe(`${"word".repeat(400)}${"x".repeat(2500)}`);
});

it("keeps list items on their own lines", () => {
  expect(chunk("Steps.md", "# Onboarding\n- Sign the  policy\n- Collect a badge\n\nNext paragraph.")).toEqual([
    "# Onboarding\n- Sign the policy\n- Collect a badge\n\nNext paragraph.",
  ]);
});

it("repeats the CSV header in every passage and never splits a row", () => {
  const rows = Array.from({ length: 80 }, (_, index) => `Person${index},Dept${index},${1000 + index}`);
  const passages = chunk("Staff.csv", ["name,department,extension", ...rows].join("\r\n"));
  expect(passages.length).toBeGreaterThan(1);
  for (const passage of passages) {
    expect(passage.length).toBeLessThanOrEqual(1100);
    expect(passage.split("\n")[0]).toBe("name,department,extension");
  }
  expect(passages.flatMap((passage) => passage.split("\n").slice(1))).toEqual(rows);
});

it("keeps a quoted multi-line CSV cell inside its row", () => {
  const [passage] = chunk("Notes.csv", 'id,note\n1,"first line\nsecond line"\n2,plain');
  expect(passage).toBe('id,note\n1,"first line\nsecond line"\n2,plain');
});

it("cuts a CSV whose quote never closes in time that grows with its size, not its square (BLOCKERS row 33)", () => {
  // One record from the stray quote to the end: 1 MiB used to take minutes, and half of it overflowed the stack.
  const passages = chunk("Stray.csv", `id,note\n1,"${"x,y\n".repeat(2 ** 18)}`);
  expect(passages.every((passage) => passage.startsWith("id,note\n") && passage.length <= PASSAGE_CHARS)).toBe(true);
  expect(passages.join("\n").split("x,y").length - 1).toBe(2 ** 18);
}, 15_000);

it("repeats a table header only while it can be, so the passages grow with the file and not its square (BLOCKERS row 32)", () => {
  const columns = (count: number) => Array.from({ length: count }, (_, at) => `column ${String(at).padStart(3, "0")} of the ward list`).join(",");
  const wide = columns(150);
  expect(wide.length).toBeLessThanOrEqual(TABLE_HEADER_MAX);
  const passages = chunk("Wide.csv", `${wide}\n${"1,2,3\n".repeat(400)}`);
  expect(passages.length).toBeGreaterThan(1);
  expect(passages.every((passage) => passage.startsWith(`${wide}\n`))).toBe(true);
  // A header at the limit is repeated; one character more, or one name longer than half a passage, leaves the table out.
  const header = (length: number) => `id,${"a,".repeat((length - 4) / 2)}z`.padEnd(length, "z");
  expect(chunk("Limit.csv", `${header(TABLE_HEADER_MAX)}\n1,2`)).toEqual([`${header(TABLE_HEADER_MAX)}\n1,2`]);
  expect(chunk("Over.csv", `${header(TABLE_HEADER_MAX + 1)}\n1,2`)).toEqual([]);
  expect(chunk("Name.csv", `id,${"n".repeat(PASSAGE_CHARS / 2)}\n1,2`)).toHaveLength(1);
  expect(chunk("Name.csv", `id,${"n".repeat(PASSAGE_CHARS / 2 + 1)}\n1,2`)).toEqual([]);
  // A Markdown table is left out alone: its rows are never kept without the names the masking reads them by.
  const table = `| ${"n".repeat(PASSAGE_CHARS)} | b |\n| --- | --- |\n| Layla Haddad | 483920 |`;
  expect(chunk("Notes.md", `Before the table.\n\n${table}\n\nAfter the table.`)).toEqual(["Before the table.", "After the table."]);
  // The most a header can multiply a file by: 2 MiB (the Data Room's) used to make 1.8 GB.
  const text = `${header(TABLE_HEADER_MAX)}\n${`${"r".repeat(280)}\n`.repeat(7_000)}`;
  const units = chunk("Most.csv", text).reduce((sum, passage) => sum + passage.length, 0);
  expect(units).toBeLessThan(18 * text.length);
});

it("rejects file names with control or text-direction characters", () => {
  for (const name of ["rtl\u202Etxt.md", "a\u2066b.txt", "line\nbreak.txt", "tab\tname.csv", "Pol\u200Bicy.txt", "Pol\uFEFFicy.txt"]) {
    expect(knowledgeUpload.safeParse({ name, text: "Policy." }).success, JSON.stringify(name)).toBe(false);
  }
  expect(knowledgeUpload.safeParse({ name: "سياسة الإجازات.md", text: "Policy." }).success).toBe(true);
});

it("rejects the same content under another name and a name that differs only by case", () => {
  const store = createKnowledgeStore(dataDir);
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." })).toBe("added");
  expect(store.add("bot", { name: "Copy of leave.txt", text: "Vacation needs 5 days of notice." })).toBe("same-content");
  expect(store.add("bot", { name: "LEAVE.txt", text: "Vacation needs 10 days of notice." })).toBe("same-name");
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." })).toBe("unchanged");
  expect(store.list("bot")).toHaveLength(1);
});

it("replaces a named source with a new version, keeping the name and dropping the old passages", () => {
  const store = createKnowledgeStore(dataDir);
  store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  store.add("bot", { name: "Badges.txt", text: "Badges are issued at reception." });
  const old = store.sameName("bot", "LEAVE.txt")!;
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 10 days of notice." })).toBe("same-name");
  expect(store.add("bot", { name: "Leave.txt", text: "Badges are issued at reception." }, old)).toBe("same-content");
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 10 days of notice." }, old)).toBe("added");
  expect(store.list("bot").map(({ name, passages }) => [name, passages])).toEqual([
    ["Badges.txt", ["Badges are issued at reception."]], ["Leave.txt", ["Vacation needs 10 days of notice."]],
  ]);
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 12 days of notice." }, old)).toBe("replace-missing");
});

it("treats names that differ only by invisible formatting as the same name", () => {
  const store = createKnowledgeStore(dataDir);
  expect(store.add("bot", { name: "سياسة.md", text: "Leave needs notice." })).toBe("added");
  expect(store.add("bot", { name: "سياسة\u200C.md", text: "Leave needs more notice." })).toBe("same-name");
});

it("refuses a store written by a newer app version without moving or overwriting it", () => {
  const store = createKnowledgeStore(dataDir);
  store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  const file = join(dataDir, "knowledge-base", "bot.json");
  const newer = JSON.stringify({ version: 3, documents: [], extra: true });
  writeFileSync(file, newer);
  expect(() => store.list("bot")).toThrow(KnowledgeStoreVersionError);
  expect(() => store.add("bot", { name: "Other.txt", text: "Badges at reception." })).toThrow(KnowledgeStoreVersionError);
  expect(readFileSync(file, "utf8")).toBe(newer);
  expect(readdirSync(join(dataDir, "knowledge-base"))).toEqual(["bot.json"]);
});

it("moves an unreadable store aside instead of failing every request, and deletes it with the agent", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  const dir = join(dataDir, "knowledge-base");
  writeFileSync(join(dir, "bot.json"), "{ not json");
  expect(store.list("bot")).toEqual([]);
  expect(warn).toHaveBeenCalledOnce();
  const kept = readdirSync(dir).filter((name) => name.startsWith("bot.damaged-"));
  expect(kept).toHaveLength(1);
  expect(store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." })).toBe("added");
  store.deleteForBot("bot");
  expect(readdirSync(dir)).toEqual([]);
});

it("removes the PDF originals no saved document refers to on the next save, whatever left them behind", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  const folder = join(dataDir, "knowledge-base", "bot.pdfs");
  const pdf = (text: string) => ({ name: "Gloves.pdf", bytes: new TextEncoder().encode(`%PDF-1.4 ${text}`), passages: [text], pages: [1] });
  expect(store.addPdf("bot", pdf("Gloves are changed between patients."))).toBe("added");
  const kept = readdirSync(folder);
  // Left by a process that stopped between saving a PDF and the index.
  writeFileSync(join(folder, `${"a".repeat(64)}.pdf`), "%PDF-1.4");
  expect(store.add("bot", { name: "Hours.txt", text: "Open at eight." })).toBe("added");
  expect(readdirSync(folder)).toEqual(kept);
  // An index set aside as damaged leaves its documents' originals behind.
  writeFileSync(join(dataDir, "knowledge-base", "bot.json"), "{ not json");
  expect(store.add("bot", { name: "Hours.txt", text: "Open at eight." })).toBe("added");
  expect(readdirSync(folder)).toEqual([]);
});

it("keeps at most three unreadable copies and reports them until they are deleted", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  const file = join(dataDir, "knowledge-base", "bot.json");
  expect(store.damaged("bot")).toBeNull();
  for (let round = 0; round < 5; round++) {
    store.add("bot", { name: `Leave ${round}.txt`, text: `Vacation needs ${round} days of notice.` });
    writeFileSync(file, `{ broken ${round}`);
    expect(store.list("bot")).toEqual([]);
  }
  const kept = readdirSync(join(dataDir, "knowledge-base")).filter((name) => name.startsWith("bot.damaged-"));
  expect(kept).toHaveLength(3);
  expect(kept.map((name) => readFileSync(join(dataDir, "knowledge-base", name), "utf8")).sort()).toEqual(["{ broken 2", "{ broken 3", "{ broken 4"]);
  expect(store.damaged("bot")).toMatchObject({ copies: 3 });
  expect(store.clearDamaged("bot")).toBe(3);
  expect(store.damaged("bot")).toBeNull();
});

it("keeps a switched-off Knowledge Base off when its damaged file is set aside, keeping the copy and its time (BLOCKERS row 6)", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  const dir = join(dataDir, "knowledge-base");
  const damaged = [
    // Cut off part way: the switch is written ahead of the files.
    '{"version":1,"off":true,"documents":[{"id":"aaaa","name":"Leave.txt","pass',
    // Parses, but is not a store.
    '{"version":1,"documents":[{"id":"NOT-HEX"}],"off":true}',
  ];
  for (const [at, body] of damaged.entries()) {
    const bot = `off-${at}`;
    store.add(bot, { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
    writeFileSync(join(dir, `${bot}.json`), body);
    utimesSync(join(dir, `${bot}.json`), 1_700_000_000, 1_700_000_000);
    expect(store.enabled(bot)).toBe(false);
    expect(store.list(bot)).toEqual([]);
    expect(readFileSync(join(dir, `${bot}.json`), "utf8")).toBe('{"version":1,"off":true,"documents":[]}');
    const kept = readdirSync(dir).filter((name) => name.startsWith(`${bot}.damaged-`));
    expect(kept.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual([body]);
    expect(store.damaged(bot)).toEqual({ copies: 1, latestAt: 1_700_000_000_000 });
    // An upload keeps it off.
    expect(store.add(bot, { name: "Hours.txt", text: "Open at eight." })).toBe("added");
    expect(store.enabled(bot)).toBe(false);
  }
  // A file that says nothing of the switch, or only inside its files, starts again switched on, with no file.
  for (const [at, body] of ["{ not json", '{"version":1,"documents":[{"text":"{\\"off\\":true","off":true'].entries()) {
    writeFileSync(join(dir, `on-${at}.json`), body);
    expect(store.enabled(`on-${at}`)).toBe(true);
    expect(readdirSync(dir)).not.toContain(`on-${at}.json`);
  }
});

it("removes the temp files a cut-off save left, which hold the files' text, when it starts and with the agent (BLOCKERS row 4)", () => {
  const dir = join(dataDir, "knowledge-base");
  createKnowledgeStore(dataDir).add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  const uuid = "0e6f3a52-1111-4222-8333-444455556666";
  const leave = () => {
    mkdirSync(join(dir, "bot.pdfs"), { recursive: true });
    for (const name of [`bot.json.4242.${uuid}.tmp`, `bot.damaged-001600000000000-00000001.json.4242.${uuid}.tmp`, `other.json.4242.${uuid}.tmp`, join("bot.pdfs", `${"a".repeat(64)}.pdf.4242.${uuid}.tmp`)]) writeFileSync(join(dir, name), "LEFTOVER");
  };
  const left = () => (readdirSync(dir, { recursive: true }) as string[]).filter((name) => name.endsWith(".tmp")).sort();
  leave();
  // The app writes: this server removes nothing.
  createKnowledgeStore(dataDir, { writer: "app" });
  expect(left()).toHaveLength(4);
  const store = createKnowledgeStore(dataDir);
  expect(left()).toEqual([]);
  expect(store.list("bot")).toHaveLength(1);
  leave();
  store.deleteForBot("bot");
  expect(left()).toEqual([`other.json.4242.${uuid}.tmp`]);
});

it.skipIf(process.getuid?.() === 0)("raises a typed error and leaves an unreadable store in place", () => {
  const store = createKnowledgeStore(dataDir);
  store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  const file = join(dataDir, "knowledge-base", "bot.json");
  chmodSync(file, 0o000);
  try {
    expect(() => store.list("bot")).toThrow(KnowledgeStoreUnavailable);
    expect(() => store.add("bot", { name: "Other.txt", text: "Badges at reception." })).toThrow(KnowledgeStoreUnavailable);
    expect(store.damaged("bot")).toBeNull();
  } finally {
    chmodSync(file, 0o600);
  }
  expect(store.list("bot")).toHaveLength(1);
});


it("keeps the switch through uploads and removals, and renames a file saved before texts were kept without its text", () => {
  const knowledge = createKnowledgeStore(dataDir);
  expect(knowledge.enabled("bot")).toBe(true);
  expect(knowledge.add("bot", { name: "Leave.md", text: "Leave needs 5 days of notice." })).toBe("added");
  knowledge.setEnabled("bot", false);
  expect(knowledge.add("bot", { name: "Travel.md", text: "Travel needs approval." })).toBe("added");
  const [leave, travel] = knowledge.list("bot");
  expect(knowledge.remove("bot", travel!.id)).toBe(true);
  expect(knowledge.edit("bot", leave!.id, { name: "Annual leave.md" })).toMatchObject({ result: "edited" });
  expect(knowledge.enabled("bot")).toBe(false);
  expect(createKnowledgeStore(dataDir).enabled("bot")).toBe(false);
  knowledge.setEnabled("bot", true);
  expect(JSON.parse(readFileSync(join(dataDir, "knowledge-base", "bot.json"), "utf8")).off).toBeUndefined();

  // A file from before: passages only.
  const file = join(dataDir, "knowledge-base", "old.json");
  const id = "a".repeat(64);
  writeFileSync(file, JSON.stringify({ version: 1, documents: [{ id, name: "Policy.txt", passages: ["Policy passage one."] },
    { id: "b".repeat(64), name: "Other.txt", passages: ["Other passage."] }] }));
  expect(knowledge.text("old", id)).toBeNull();
  expect(knowledge.text("old", "c".repeat(64))).toBeUndefined();
  expect(knowledge.edit("old", id, { name: "Policy.csv" })).toEqual({ result: "other-type" });
  expect(knowledge.edit("old", id, { name: "other.TXT" })).toEqual({ result: "same-name" });
  expect(knowledge.edit("old", id, { name: "Policy.txt" })).toEqual({ result: "unchanged" });
  const renamed = knowledge.edit("old", id, { name: "Policy 2026.txt" });
  expect(renamed).toMatchObject({ result: "edited" });
  expect(knowledge.list("old")[0]).toEqual({ id: (renamed as { id: string }).id, name: "Policy 2026.txt", passages: ["Policy passage one."] });
  expect(knowledge.edit("old", "c".repeat(64), { name: "Gone.txt" })).toEqual({ result: "missing" });
  // Given its whole new text, it is edited like any other file and keeps that text from now on.
  const rewritten = knowledge.edit("old", (renamed as { id: string }).id, { text: "Policy passage two." });
  expect(rewritten).toMatchObject({ result: "edited" });
  expect(knowledge.text("old", (rewritten as { id: string }).id)).toBe("Policy passage two.");
});

it("edits a file's text in place and refuses text that would duplicate another file or has nothing to search", () => {
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("bot", { name: "Leave.md", text: "Leave needs 5 days of notice." });
  knowledge.add("bot", { name: "Travel.md", text: "Travel needs approval." });
  const [leave] = knowledge.list("bot");
  expect(knowledge.edit("bot", leave!.id, { text: "Travel needs approval." })).toEqual({ result: "same-content" });
  expect(knowledge.edit("bot", leave!.id, { text: "Leave needs 5 days of notice." })).toEqual({ result: "unchanged" });
  const edited = knowledge.edit("bot", leave!.id, { text: "Leave needs 10 days of notice." });
  expect(edited).toMatchObject({ result: "edited" });
  const [first] = knowledge.list("bot");
  expect(first).toMatchObject({ id: (edited as { id: string }).id, name: "Leave.md", text: "Leave needs 10 days of notice." });
  expect(first!.passages.join(" ")).toContain("10 days");
  // The id matches what an upload of the same file would get, so choosing the folder again finds it unchanged.
  expect(knowledge.add("bot", { name: "Leave.md", text: "Leave needs 10 days of notice." })).toBe("unchanged");
});
