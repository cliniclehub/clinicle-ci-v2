// Who each thread is for (server-private, 0600, never on the wire): decides whose session may answer its cards on a shared workspace.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";
import type { StarterStore } from "./conversation-people.ts";

const KEY = /^p_[\w-]{22}$/;
const THREAD = /^[\w-]{1,128}$/;
const MAX_ENTRIES = 50_000;

export class ThreadStarters implements StarterStore {
  private readonly starters = new Map<string, string>();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [threadId, person] of Object.entries(raw)) {
      if (THREAD.test(threadId) && typeof person === "string" && KEY.test(person)) this.starters.set(threadId, person);
    }
  }

  get(threadId: string): string | undefined {
    return this.starters.get(threadId);
  }

  threadsOf(person: string, limit: number): string[] {
    const threads: string[] = [];
    for (const [threadId, starter] of [...this.starters].reverse()) {
      if (starter !== person) continue;
      threads.push(threadId);
      if (threads.length >= limit) break;
    }
    return threads;
  }

  people(): Set<string> {
    return new Set(this.starters.values());
  }

  reassign(move: (person: string) => boolean, to: string): string[] {
    if (!KEY.test(to)) return [];
    const moved: string[] = [];
    for (const [threadId, person] of this.starters) {
      if (person === to || !move(person)) continue;
      this.starters.set(threadId, to);
      moved.push(threadId);
    }
    if (moved.length) writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
    return moved;
  }

  /** A conversation whose person left the team, handed to the one it was shared with. */
  handTo(threadId: string, person: string): void {
    if (!KEY.test(person) || !this.starters.has(threadId)) return;
    this.starters.set(threadId, person);
    writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
  }

  /** Starters recorded earlier elsewhere (this folder's self-hosted run, conversation_people): the ones this file lacks go
   * ahead of its own, as older, in one write. Past MAX_ENTRIES they are what is dropped, never a starter of its own. */
  adopt(entries: Iterable<[threadId: string, person: string]>): number {
    const taken = new Map<string, string>();
    for (const [threadId, person] of entries) {
      if (KEY.test(person) && THREAD.test(threadId) && !this.starters.has(threadId)) taken.set(threadId, person);
    }
    const room = Math.max(0, MAX_ENTRIES - this.starters.size);
    const kept = [...taken].slice(Math.max(0, taken.size - room));
    if (!kept.length) return 0;
    const own = [...this.starters];
    this.starters.clear();
    for (const [threadId, person] of [...kept, ...own]) this.starters.set(threadId, person);
    try {
      writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
    } catch (error) {
      console.warn(`thread starters: could not save ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return kept.length;
  }

  /** Record once; a thread keeps the person it was first opened for. */
  set(threadId: string, person: string | undefined): void {
    if (!person || !KEY.test(person) || !THREAD.test(threadId) || this.starters.has(threadId)) return;
    this.starters.set(threadId, person);
    while (this.starters.size > MAX_ENTRIES) this.starters.delete(this.starters.keys().next().value!);
    try {
      writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
    } catch (error) {
      console.warn(`thread starters: could not save ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
