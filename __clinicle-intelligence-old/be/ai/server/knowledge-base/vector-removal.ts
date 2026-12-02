// Takes a removed file's vectors out of the vector database. What each file's passages may be stored under (hashes only)
// is written down: every file an agent has, read as the server starts and at each sweep, under both maskings (so a
// vector stored before this list was kept is covered), and again as it is prepared or asked about once the held secrets
// change. A sweep removes what only files no longer there were stored under, whoever removed them (this server, the
// Python app, a Data Room sync), after a restart too.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

import { heldSecretsGeneration, scrubHeldSecrets } from "../../shared/redact.ts";
import { writeFileAtomic } from "../atomic.ts";
import { HOSTED_MASKING, LOCAL_MASKING, searchablePassages, type Masking } from "./answer.ts";
import { idFor } from "./embeddings.ts";

type Files = Parameters<typeof searchablePassages>[0];
/** `files`: by a file's key, the ids its passages may be stored under; `agents`: the keys of the files each agent was
 * seen to have. */
const ledger = z.object({
  files: z.record(z.string(), z.array(z.string().regex(/^[0-9a-f]{64}$/))),
  agents: z.record(z.string(), z.array(z.string())),
});
/** Each list of passages' hash, read once: no list is changed in place (a file read again comes with a new one). */
const hashes = new WeakMap<string[], string>();
function hashOf(passages: string[]): string {
  let known = hashes.get(passages);
  if (known === undefined) {
    const hash = createHash("sha256");
    for (const passage of passages) hash.update(`${passage.length}:`).update(passage);
    hashes.set(passages, known = hash.digest("hex"));
  }
  return known;
}
/** A file as it is now: its id, name and passages' text. The id alone does not say: a Data Room file read again may
 * hold other text under the same one. */
export const fileKey = ({ id, name, passages }: Files[number]) => idFor(JSON.stringify([id, name, hashOf(passages)]));
const said = (error: unknown) => (error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 200) : "unknown");
const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A file still to be prepared, under these maskings, for these agents. */
interface Job { document: Files[number]; maskings: Set<Masking>; agents: Set<string> }

export function createVectorRemoval({ file, agents, files, stamp, busy, remove }: {
  /** Where the ids are written down. */
  file: string;
  /** The agents whose files are looked at, besides those written down already. */
  agents?(): Iterable<string>;
  /** An agent's files as they are now; null (or a throw) while they cannot be read, which removes nothing of theirs. */
  files(botId: string): Files | null;
  /** Changes whenever files(botId) would answer others, and is cheaper to ask; null when it cannot say. */
  stamp?(botId: string): string | null;
  /** Whether an agent's vectors are being made now: its files are left for a later sweep. */
  busy(botId: string): boolean;
  /** Deletes these passages from the vector database. */
  remove(ids: string[]): Promise<void>;
}) {
  let read: z.infer<typeof ledger> | undefined;
  const written = () => {
    if (read) return read;
    try {
      return read = ledger.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("knowledge: the list of stored vectors could not be read; starting a new one");
      return read = { files: {}, agents: {} };
    }
  };
  let changed = false;
  const save = () => {
    if (!changed) return;
    try {
      writeFileAtomic(file, JSON.stringify(written()), { mode: 0o600 });
      changed = false;
    } catch (error) {
      console.warn("knowledge: the list of stored vectors could not be saved", said(error));
    }
  };
  /** The held secrets' generation each file was last prepared under here, by its key and masking. */
  const done = new Map<string, string>();
  const doneKey = (key: string, { hosted }: Masking) => `${key}:${hosted}`;
  const queue = new Map<string, Job>();
  /** The agent's files noted while a sweep asks the database: none of them is forgotten by it. */
  let touched: Set<string> | undefined;
  /** Each agent's list as a set, made once: every Ask looks up each of its files here. */
  const sets = new WeakMap<string[], Set<string>>();
  const under = (botId: string, key: string) => {
    const keys = (written().agents[botId] ??= []);
    let known = sets.get(keys);
    if (!known) sets.set(keys, known = new Set(keys));
    if (known.has(key)) return;
    known.add(key);
    keys.push(key);
    changed = true;
  };
  /** Prepares one file and writes down what its passages may be stored under. Never throws. */
  function list(key: string, { document, maskings, agents: of }: Job) {
    try {
      const all = written();
      const generation = heldSecretsGeneration();
      const ids = new Set(all.files[key]);
      for (const masking of maskings) {
        for (const { quote } of searchablePassages([document], masking)) ids.add(idFor(scrubHeldSecrets(quote)));
      }
      if (ids.size !== all.files[key]?.length) {
        all.files[key] = [...ids];
        changed = true;
      }
      if (generation !== null) for (const masking of maskings) done.set(doneKey(key, masking), generation);
      for (const botId of of) under(botId, key);
    } catch (error) {
      console.warn("knowledge: a file's vectors could not be written down", said(error));
    }
  }
  let working: Promise<void> | undefined;
  /** Prepares what is queued a file at a time, the server's other work between them, then saves the list. */
  function work(): void {
    working ??= (async () => {
      for (;;) {
        await yielded();
        const next = queue.entries().next().value;
        if (!next) break;
        queue.delete(next[0]);
        list(...next);
      }
      save();
    })().finally(() => {
      working = undefined;
      if (queue.size) work();
    });
  }
  /** These files are the agent's, and (`masking`) are about to be stored as it prepares them. A file not written down
   * yet is prepared under both maskings; one that is, only under `masking` once the held secrets changed. Nothing is
   * prepared before this returns. Never throws. */
  function note(botId: string, given: Files, masking?: Masking): void {
    try {
      const generation = heldSecretsGeneration();
      for (const document of given) {
        const key = fileKey(document);
        touched?.add(`${botId}\0${key}`);
        const due = masking && (generation === null || done.get(doneKey(key, masking)) !== generation);
        let job = queue.get(key);
        if (!job) {
          const maskings = written().files[key] === undefined ? [LOCAL_MASKING, HOSTED_MASKING] : due ? [masking] : [];
          if (!maskings.length) {
            under(botId, key);
            continue;
          }
          queue.set(key, job = { document, maskings: new Set(maskings), agents: new Set() });
        } else if (due) job.maskings.add(masking);
        job.agents.add(botId);
      }
      if (queue.size || changed) work();
    } catch (error) {
      console.warn("knowledge: a file's vectors could not be written down", said(error));
    }
  }
  const everyAgent = () => new Set([...agents?.() ?? [], ...Object.keys(written().agents)]);
  /** What each agent's files were when last read, while their stamp is the same. */
  const seen = new Map<string, { mark: string; keys: Set<string> }>();
  /** Reads an agent's files (unless their stamp says they are as last read), notes them and gives their keys; null
   * when they cannot be read. */
  function look(botId: string): Set<string> | null {
    try {
      const mark = stamp?.(botId) ?? null;
      const last = seen.get(botId);
      if (mark !== null && last?.mark === mark) return last.keys;
      const found = files(botId);
      if (!found) return null;
      note(botId, found);
      const keys = new Set(found.map(fileKey));
      if (mark !== null) seen.set(botId, { mark, keys });
      return keys;
    } catch {
      return null;
    }
  }
  /** An agent's keys now, each written down under it before this returns; null when its files cannot be read. */
  function current(botId: string): Set<string> | null {
    try {
      const mark = stamp?.(botId) ?? null;
      const last = seen.get(botId);
      if (mark !== null && last?.mark === mark && [...last.keys].every((key) => written().files[key])) {
        for (const key of last.keys) under(botId, key);
        return last.keys;
      }
      const found = files(botId);
      if (!found) return null;
      return new Set(found.map((document) => {
        const key = fileKey(document);
        if (written().files[key]) under(botId, key);
        else list(key, { document, maskings: new Set([LOCAL_MASKING, HOSTED_MASKING]), agents: new Set([botId]) });
        return key;
      }));
    } catch {
      return null;
    }
  }
  const drained = async () => {
    while (working) await working;
  };
  /** Whether an agent has a file written down that is not among `keys`. */
  const missing = (botId: string, keys: ReadonlySet<string>) => written().agents[botId]?.some((key) => !keys.has(key)) === true;
  /** Said once until the database answers again: the sweep retries every minute. */
  let warned = false;
  async function once(): Promise<void> {
    try {
      await drained();
      // Every file there is now is written down before any is judged gone, so an edited file's unchanged passages are
      // known to be in use.
      const looked = new Map<string, Set<string>>();
      for (const botId of everyAgent()) {
        if (busy(botId)) continue;
        const keys = look(botId);
        if (keys) looked.set(botId, keys);
        await yielded();
      }
      await drained();
      if (![...looked].some(([botId, keys]) => missing(botId, keys))) return save();
      // From here to the database nothing is awaited. Every agent is asked again, now: a file added while the others
      // were looked at is not taken for gone, nor are its passages.
      const all = written();
      const gone: Array<{ botId: string; key: string }> = [];
      for (const botId of everyAgent()) {
        const now = busy(botId) ? null : current(botId);
        if (now) for (const key of all.agents[botId] ?? []) if (!now.has(key)) gone.push({ botId, key });
      }
      if (!gone.length) return save();
      const going = new Set(gone.map(({ botId, key }) => `${botId}\0${key}`));
      const kept = new Set(Object.entries(all.agents).flatMap(([botId, keys]) =>
        keys.filter((key) => !going.has(`${botId}\0${key}`)).flatMap((key) => all.files[key] ?? [])));
      const ids = [...new Set(gone.flatMap(({ key }) => all.files[key] ?? []))].filter((id) => !kept.has(id));
      // Saved first: a database that does not answer leaves everything listed, after a restart too.
      save();
      touched = new Set();
      if (ids.length) await remove(ids);
      warned = false;
      /** By agent, the files to forget: those noted while the database was asked stay. */
      const forgotten = new Map<string, Set<string>>();
      for (const { botId, key } of gone) {
        if (touched.has(`${botId}\0${key}`)) continue;
        const keys = forgotten.get(botId);
        if (keys) keys.add(key); else forgotten.set(botId, new Set([key]));
      }
      for (const [botId, going] of forgotten) {
        const keys = (all.agents[botId] ?? []).filter((key) => !going.has(key));
        if (keys.length) all.agents[botId] = keys;
        else delete all.agents[botId];
        changed = true;
      }
      const used = new Set(Object.values(all.agents).flat());
      for (const { key } of gone) {
        if (used.has(key) || queue.has(key)) continue;
        delete all.files[key];
        for (const masking of [LOCAL_MASKING, HOSTED_MASKING]) done.delete(doneKey(key, masking));
      }
      save();
    } catch (error) {
      if (!warned) console.warn("knowledge: a removed file's vectors could not be deleted; this is tried again every sweep", said(error));
      warned = true;
    } finally {
      touched = undefined;
    }
  }
  let sweeping: Promise<void> | undefined;
  let following: Promise<void> | undefined;
  /** Removes the vectors of files no longer there, those another file is stored under too excepted. A database that
   * does not answer keeps them listed for the next sweep. One runs at a time; asked during one, another follows it.
   * Never throws. */
  function sweep(): Promise<void> {
    if (!sweeping) return sweeping = once().finally(() => { sweeping = undefined; });
    return following ??= sweeping.then(() => {
      following = undefined;
      return sweep();
    });
  }
  return {
    note,
    /** Notes every agent's files as they are now, before anything can remove one: for the server's start. */
    noteAll(): void {
      try {
        for (const botId of everyAgent()) look(botId);
      } catch (error) {
        console.warn("knowledge: a file's vectors could not be written down", said(error));
      }
    },
    sweep,
  };
}
