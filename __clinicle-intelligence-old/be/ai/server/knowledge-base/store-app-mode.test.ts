// The store's "app" mode: while the Python app writes the Knowledge Base, this
// server's store reads as before but never renames, writes or deletes anything; "here" mode is the store as it was.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { KnowledgeStoreNotWriter, KnowledgeStoreUnavailable, KnowledgeStoreVersionError, createKnowledgeStore, nameKey } from "./store.ts";

let dataDir: string;
let folder: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-app-"));
  folder = join(dataDir, "knowledge-base");
});
afterEach(() => {
  chmodSync(dataDir, 0o700);
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Every entry of the folder with its bytes, mode and time: what a store that writes nothing must leave alone. */
function snapshot(): Array<[string, string, number, number]> {
  const out: Array<[string, string, number, number]> = [];
  const walk = (dir: string, prefix: string) => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) { out.push([prefix + name, "<dir>", stat.mode, 0]); walk(path, `${prefix}${name}/`); }
      else out.push([prefix + name, readFileSync(path).toString("base64"), stat.mode, stat.mtimeMs]);
    }
  };
  walk(folder, "");
  return out;
}

/** A folder with a good agent, a damaged one, a damaged one that was off, a PDF and copies set aside. */
function seed() {
  const here = createKnowledgeStore(dataDir);
  here.add("b-good", { name: "Leave policy.txt", text: "Vacation requests need five days of notice." });
  here.addPdf("b-good", { name: "Guide.pdf", bytes: Buffer.from("%PDF-1.4 guide"), passages: ["Wash hands."], pages: [1] });
  writeFileSync(join(folder, "b-torn.json"), "{ torn");
  writeFileSync(join(folder, "b-off.json"), JSON.stringify({ version: 1, off: true, documents: [{ id: "NOT-HEX", name: "x.txt", passages: ["x"] }] }));
  writeFileSync(join(folder, "b-torn.damaged-001600000000000-00000001.json"), "{ older");
  writeFileSync(join(folder, "b-new.json"), JSON.stringify({ version: 3, documents: [] }));
}

it("reads a file that does not parse as the empty Knowledge Base, switched as it says it was, that setting it aside leaves, but renames nothing and logs nothing", () => {
  seed();
  const before = snapshot();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const app = createKnowledgeStore(dataDir, { writer: "app" });
  expect(app.writer).toBe("app");
  for (const bot of ["b-torn", "b-off"]) {
    expect(app.list(bot)).toEqual([]);
    expect(app.enabled(bot)).toBe(bot === "b-torn");
    expect(app.sameName(bot, "x.txt")).toBeUndefined();
    expect(app.text(bot, "a".repeat(64))).toBeUndefined();
  }
  expect(app.damaged("b-torn")).toEqual({ copies: 1, latestAt: statSync(join(folder, "b-torn.damaged-001600000000000-00000001.json")).mtimeMs });
  expect(warn).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);

  // In "here" mode, as before, the same reads set both damaged files aside.
  const here = createKnowledgeStore(dataDir);
  expect(here.writer).toBe("here");
  expect(here.list("b-torn")).toEqual([]);
  expect(here.enabled("b-off")).toBe(false);
  expect(readFileSync(join(folder, "b-off.json"), "utf8")).toBe('{"version":1,"off":true,"documents":[]}');
  expect(here.enabled("b-off")).toBe(false);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(readdirSync(folder).filter((name) => name.startsWith("b-torn.damaged-") || name.startsWith("b-off.damaged-"))).toHaveLength(3);
});

it("reads every good file as the writer's store reads it, and refuses a newer or unreadable one alike", async () => {
  seed();
  const here = createKnowledgeStore(dataDir);
  const app = createKnowledgeStore(dataDir, { writer: "app" });
  expect(app.list("b-good")).toEqual(here.list("b-good"));
  expect(app.enabled("b-good")).toBe(true);
  const pdf = here.list("b-good")[1]!;
  expect(await app.original("b-good", pdf.id)).toEqual({ bytes: Buffer.from("%PDF-1.4 guide"), kind: "pdf" });
  expect(app.sameName("b-good", "LEAVE POLICY.TXT")).toBe(here.list("b-good")[0]!.id);
  expect(() => app.list("b-new")).toThrow(KnowledgeStoreVersionError);
  mkdirSync(join(folder, "b-folder.json"));
  expect(() => app.list("b-folder")).toThrow(KnowledgeStoreUnavailable);
  expect(app.list("b-absent")).toEqual([]);
});

it("refuses every write, before reading or touching anything", () => {
  seed();
  const before = snapshot();
  const app = createKnowledgeStore(dataDir, { writer: "app" });
  const pdf = { name: "New.pdf", bytes: Buffer.from("%PDF-1.4 new"), passages: ["New page."], pages: [1] };
  const writes: Array<[string, () => unknown]> = [
    ["add", () => app.add("b-good", { name: "New.txt", text: "Something new." })],
    ["add to a damaged file", () => app.add("b-torn", { name: "New.txt", text: "Something new." })],
    ["addPdf", () => app.addPdf("b-good", pdf)],
    ["edit", () => app.edit("b-good", app.list("b-good")[0]!.id, { name: "Renamed.txt" })],
    ["remove", () => app.remove("b-good", app.list("b-good")[0]!.id)],
    ["setEnabled", () => app.setEnabled("b-good", false)],
    ["setEnabled of a newer file", () => app.setEnabled("b-new", false)],
    ["clearDamaged", () => app.clearDamaged("b-torn")],
    ["deleteForBot", () => app.deleteForBot("b-good")],
  ];
  for (const [label, write] of writes) expect(write, label).toThrow(KnowledgeStoreNotWriter);
  expect(snapshot()).toEqual(before);
});

it("says whether a file is there and parses, never setting it aside, in either mode", () => {
  seed();
  const before = snapshot();
  for (const writer of ["app", "here"] as const) {
    const store = createKnowledgeStore(dataDir, { writer });
    expect([store.state("b-good"), store.state("b-torn"), store.state("b-off"), store.state("b-absent")]).toEqual(["ok", "damaged", "damaged", "absent"]);
    expect(() => store.state("b-new")).toThrow(KnowledgeStoreVersionError);
    expect(() => store.state("not an id")).toThrow("Invalid bot id");
  }
  expect(snapshot()).toEqual(before);
  chmodSync(join(folder, "b-good.json"), 0);
  try {
    // Unless this process may read it anyway (root, or a runner that grants every process the right to read).
    let readable = true;
    try { readFileSync(join(folder, "b-good.json")); } catch { readable = false; }
    if (!readable) expect(() => createKnowledgeStore(dataDir, { writer: "app" }).state("b-good")).toThrow(KnowledgeStoreUnavailable);
  } finally {
    chmodSync(join(folder, "b-good.json"), 0o600);
  }
});

it("answers the Python app by the bytes it read: theirs parse, do not, or the file holds others now", () => {
  seed();
  const before = snapshot();
  const app = createKnowledgeStore(dataDir, { writer: "app" });
  const digest = (bot: string) => createHash("sha256").update(readFileSync(join(folder, `${bot}.json`))).digest("hex");
  expect(app.inspect("b-good", digest("b-good"))).toEqual({ state: "ok", documents: app.list("b-good"), enabled: true });
  expect(app.inspect("b-torn", digest("b-torn"))).toEqual({ state: "damaged" });
  expect(app.inspect("b-off", digest("b-off"))).toEqual({ state: "damaged" });
  expect(app.inspect("b-torn", digest("b-good"))).toEqual({ state: "changed" });
  expect(app.inspect("b-absent", digest("b-good"))).toEqual({ state: "absent" });
  expect(() => app.inspect("b-new", digest("b-new"))).toThrow(KnowledgeStoreVersionError);
  expect(snapshot()).toEqual(before);
});

it("removes an agent's files itself in app mode only when told the app's child is gone", () => {
  seed();
  const app = createKnowledgeStore(dataDir, { writer: "app" });
  expect(() => app.deleteForBot("b-good")).toThrow(KnowledgeStoreNotWriter);
  writeFileSync(join(folder, "b-good.damaged-001600000000000-00000001.json"), "{ older");
  app.deleteForBot("b-good", { appGone: true });
  expect(readdirSync(folder).filter((name) => name.startsWith("b-good.")).sort()).toEqual([]);
  expect(readdirSync(folder).sort()).toEqual(["b-new.json", "b-off.json", "b-torn.damaged-001600000000000-00000001.json", "b-torn.json"]);
});

it("names the same names as before: NFKC, no format characters, lower case", () => {
  expect(nameKey("\uFB01le.TXT")).toBe("file.txt");
  expect(nameKey("Fi\u00ADle.txt")).toBe("file.txt");
  expect(nameKey("\u212Aelvin.csv")).toBe(nameKey("kelvin.csv"));
  expect(nameKey("\u1C89a.txt")).toBe(nameKey("\u1C8Aa.txt"));
  const here = createKnowledgeStore(dataDir);
  here.add("b-1", { name: "\uFB01le.txt", text: "One." });
  expect(here.add("b-1", { name: "FILE.txt", text: "Two." })).toBe("same-name");
});
