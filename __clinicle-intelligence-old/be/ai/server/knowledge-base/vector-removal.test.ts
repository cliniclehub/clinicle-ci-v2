import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { HOSTED_MASKING, LOCAL_MASKING, searchablePassages } from "./answer.ts";
import { idFor } from "./embeddings.ts";
import { createVectorRemoval, fileKey } from "./vector-removal.ts";

// The preparation itself, counted.
vi.mock("./answer.ts", async (actual) => {
  const real = await actual<typeof import("./answer.ts")>();
  return { ...real, searchablePassages: vi.fn(real.searchablePassages) };
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-vector-removal-")); });
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const file = (id: string, ...passages: string[]) => ({ id: id.repeat(64), name: `${id}.txt`, passages });
const A = file("a", "Wash hands before every dressing.", "The same line in both files.");
const B = file("b", "The same line in both files.", "Change the dressing daily.");

function subject() {
  const libraries: Record<string, ReturnType<typeof file>[] | null> = { b1: [A], b2: [B] };
  const busy = new Set<string>();
  const removed: string[][] = [];
  const database = { down: false, during: () => {} };
  const removal = createVectorRemoval({
    file: join(dir, "knowledge-vectors.json"),
    files: (bot) => libraries[bot] === undefined ? [] : libraries[bot],
    busy: (bot) => busy.has(bot),
    remove: async (ids) => {
      if (database.down) throw new Error("fetch failed");
      database.during();
      removed.push([...ids].sort());
    },
  });
  removal.note("b1", [A], LOCAL_MASKING);
  removal.note("b2", [B], LOCAL_MASKING);
  return { libraries, busy, removed, database, removal };
}
const ids = (...texts: string[]) => texts.map(idFor).sort();

describe("the vectors of removed files", () => {
  it("writes down hashes only, in a file this account alone reads", async () => {
    await subject().removal.sweep();
    const written = readFileSync(join(dir, "knowledge-vectors.json"), "utf8");
    expect(written).not.toMatch(/dressing|same line/);
    expect(written).toContain(idFor("Change the dressing daily."));
    if (process.platform !== "win32") expect(statSync(join(dir, "knowledge-vectors.json")).mode & 0o777).toBe(0o600);
  });

  it("removes what only a gone file was stored under, and an edited file's old passages", async () => {
    const { libraries, removed, removal } = subject();
    await removal.sweep();
    expect(removed).toEqual([]);
    libraries.b1 = [];
    await removal.sweep();
    expect(removed).toEqual([ids("Wash hands before every dressing.")]);
    const edited = { ...B, passages: ["The same line in both files.", "Change it twice a day."] };
    libraries.b2 = [edited];
    removal.note("b2", [edited], LOCAL_MASKING);
    await removal.sweep();
    expect(removed[1]).toEqual(ids("Change the dressing daily."));
    await removal.sweep();
    expect(removed).toHaveLength(2);
  });

  it("leaves an agent whose files cannot be read, or whose vectors are being made, for later", async () => {
    const { libraries, busy, removed, removal } = subject();
    libraries.b1 = null;
    libraries.b2 = [];
    busy.add("b2");
    await removal.sweep();
    expect(removed).toEqual([]);
    busy.clear();
    await removal.sweep();
    expect(removed).toEqual([ids("Change the dressing daily.")]);
  });

  it("tries again after the database did not answer, and forgets nothing noted while it was asked", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { libraries, removed, database, removal } = subject();
    libraries.b1 = [];
    database.down = true;
    await removal.sweep();
    expect(removed).toEqual([]);
    expect(warned).toHaveBeenCalled();
    database.down = false;
    // The file comes back, and is prepared again, while the database is asked.
    database.during = () => { libraries.b1 = [A]; removal.note("b1", [A], LOCAL_MASKING); database.during = () => {}; };
    await removal.sweep();
    libraries.b1 = [];
    await removal.sweep();
    expect(removed).toEqual([ids("Wash hands before every dressing."), ids("Wash hands before every dressing.")]);
  });

  it("says once that the database does not answer, and again only after it answered in between", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { libraries, removed, database, removal } = subject();
    libraries.b1 = [];
    database.down = true;
    for (let sweeps = 0; sweeps < 3; sweeps++) await removal.sweep();
    expect(warned).toHaveBeenCalledTimes(1);
    database.down = false;
    await removal.sweep();
    expect(removed).toEqual([ids("Wash hands before every dressing.")]);
    libraries.b2 = [];
    database.down = true;
    for (let sweeps = 0; sweeps < 3; sweeps++) await removal.sweep();
    expect(warned).toHaveBeenCalledTimes(2);
  });

  it("tells one text cut into other passages apart, and removes what only the old cut was stored under", async () => {
    const cut = (...passages: string[]) => file("a", ...passages);
    expect(fileKey(cut("Wash hands.Before every", "dressing."))).not.toBe(fileKey(cut("Wash hands.", "Before everydressing.")));
    const { libraries, removed, removal } = subject();
    libraries.b1 = [cut("Wash hands.Before every", "dressing.")];
    await removal.sweep();
    libraries.b1 = [cut("Wash hands.", "Before everydressing.")];
    removed.length = 0;
    await removal.sweep();
    expect(removed).toEqual([ids("Wash hands.Before every", "dressing.")]);
  });

  it("starts a new list where the old one cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(join(dir, "knowledge-vectors.json"), "{ torn");
    const { libraries, removed, removal } = subject();
    libraries.b1 = [];
    await removal.sweep();
    expect(removed).toEqual([ids("Wash hands before every dressing.")]);
  });

  it("lists every file there is, under both maskings, so one stored before this list was kept is removed too", async () => {
    const patient = file("c", "Patient Sara Haddad was admitted with chest pain.");
    const [local, hosted] = [LOCAL_MASKING, HOSTED_MASKING].map((masking) => searchablePassages([patient], masking)[0]!.quote);
    expect(local).not.toBe(hosted);
    const libraries: Record<string, ReturnType<typeof file>[]> = { b1: [patient], b3: [] };
    const removed: string[][] = [];
    // Nothing is ever noted: no preparation, no question.
    const removal = createVectorRemoval({
      file: join(dir, "knowledge-vectors.json"), agents: () => ["b1", "b3"], files: (bot) => libraries[bot] ?? [],
      busy: () => false, remove: async (gone) => { removed.push([...gone].sort()); },
    });
    removal.noteAll();
    // Removed before any sweep ran: its passages were read as the server started.
    libraries.b1 = [];
    await removal.sweep();
    expect(removed).toEqual([ids(local!, hosted!)]);
  });

  it("keeps an edited file's unchanged passages when it sweeps before the new version is noted", async () => {
    const { libraries, removed, removal } = subject();
    await removal.sweep();
    libraries.b2 = [{ ...B, passages: ["The same line in both files.", "Change it twice a day."] }];
    libraries.b1 = [];
    await removal.sweep();
    expect(removed).toEqual([ids("Change the dressing daily.", "Wash hands before every dressing.")]);
  });

  it("keeps a passage a file added while the others were read still uses", async () => {
    const { libraries, removed, removal } = subject();
    await removal.sweep();
    libraries.b2 = [];
    const looking = removal.sweep();
    libraries.b1 = [A, file("c", "Change the dressing daily.")];
    await looking;
    await removal.sweep();
    expect(removed.flat()).not.toContain(idFor("Change the dressing daily."));
  });

  it("prepares a listed file again only for a masking it was not prepared under since the held secrets changed", async () => {
    const { removal } = subject();
    await removal.sweep();
    const prepared = vi.mocked(searchablePassages);
    prepared.mockClear();
    for (let asks = 0; asks < 3; asks++) removal.note("b1", [A], LOCAL_MASKING);
    removal.note("b2", [A], HOSTED_MASKING);
    await removal.sweep();
    expect(prepared).not.toHaveBeenCalled();
    let generation = 1;
    const off = addHeldSecretScrubber((text) => text, () => ({ generation, holds: true, forms: ["Zebra-Quartz-7781"] }));
    try {
      for (let asks = 0; asks < 3; asks++) removal.note("b1", [A], LOCAL_MASKING);
      expect(prepared, "noting returns before anything is prepared").not.toHaveBeenCalled();
      await removal.sweep();
      expect(prepared).toHaveBeenCalledTimes(1);
      generation = 2;
      removal.note("b1", [A], LOCAL_MASKING);
      await removal.sweep();
      expect(prepared).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it("reads an agent's files again only once their stamp changes", async () => {
    let stamp = "1";
    const read: string[] = [];
    let library = [A];
    const removed: string[][] = [];
    const removal = createVectorRemoval({
      file: join(dir, "knowledge-vectors.json"), agents: () => ["b1"], files: (bot) => { read.push(bot); return library; },
      stamp: () => stamp, busy: () => false, remove: async (gone) => { removed.push([...gone].sort()); },
    });
    await removal.sweep();
    await removal.sweep();
    await removal.sweep();
    expect(read).toEqual(["b1"]);
    library = [];
    stamp = "2";
    await removal.sweep();
    expect(removed).toEqual([ids(...A.passages)]);
  });

  it("writes each file's passages down once, however many agents have it", async () => {
    const removal = createVectorRemoval({
      file: join(dir, "knowledge-vectors.json"), agents: () => ["b1", "b2", "b3"], files: () => [A],
      busy: () => false, remove: async () => {},
    });
    await removal.sweep();
    const written = readFileSync(join(dir, "knowledge-vectors.json"), "utf8");
    expect(written.split(idFor(A.passages[0]!))).toHaveLength(2);
  });
});
