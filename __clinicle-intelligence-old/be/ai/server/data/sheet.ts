// Cards keep their SQL and chart spec, never their rows: rows live in DuckDB, so the file is small enough to send whole.
import { mkdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { DATA_LIMITS, type DataBroadcast, type DataCard, type DataError, type DataSheet, type DataSource } from "../../shared/data-surface.ts";
import { writeFileAtomic } from "../atomic.ts";
import { botFolder } from "../bot-folder.ts";
import { CONVERSATION_ID, CONVERSATIONS_DIR } from "./paths.ts";

export const SHEET_FILE = "sheet.json";

export function sheetFile(botId: string): string {
  return join(botFolder(botId), SHEET_FILE);
}

/** Card ids and result tables draw from one counter: an old id can never answer with another card. The clinic markers
 * (when this conversation first loaded clinic data, and restricted data) are internal, for the retention sweep. */
type StoredSheet = DataSheet & { seq: number; clinicLoadedAt?: string; restrictedSince?: string };

export interface SheetDeps {
  botId: string;
  /** A conversation's own sheet (clinic servers): its frames name the conversation. */
  threadId?: string;
  dir?: string;
  broadcast?: (frame: DataBroadcast) => void;
  dropResult?: (name: string) => Promise<void>;
  now?: () => Date;
  cardsMax?: number;
}

export type NewCard = Omit<DataCard, "id" | "createdAt" | "updatedAt" | "status"> & Partial<Pick<DataCard, "status">>;

export class DataSheetStore {
  readonly botId: string;
  readonly threadId: string | undefined;
  private readonly dir: string;
  private readonly deps: SheetDeps;
  private stored: StoredSheet | null = null;
  /** Deleted with its conversation or bot: a call still holding it writes and tells nothing more. */
  gone = false;
  /** Calls using it now (DataSheetRegistry.acquire): the registry never lets go of a held store. */
  holders = 0;

  constructor(deps: SheetDeps) {
    this.deps = deps;
    this.botId = deps.botId;
    this.threadId = deps.threadId;
    this.dir = deps.dir ?? botFolder(deps.botId);
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private load(): StoredSheet {
    if (this.stored) return this.stored;
    const fresh = (): StoredSheet => ({ version: 1, botId: this.botId, cards: [], sources: [], updatedAt: this.now(), seq: 0 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(this.dir, SHEET_FILE), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`data sheet for ${this.botId}: unreadable, starting empty (${String(error)})`);
      this.stored = fresh();
      return this.stored;
    }
    const sheet = parsed as Partial<StoredSheet> | null;
    if (!sheet || typeof sheet !== "object" || sheet.version !== 1 || !Array.isArray(sheet.cards) || !Array.isArray(sheet.sources)) {
      console.warn(`data sheet for ${this.botId}: unexpected shape, starting empty`);
      this.stored = fresh();
      return this.stored;
    }
    const cards = sheet.cards.filter((card): card is DataCard => !!card && typeof card === "object" && typeof card.id === "string");
    // A card still "running" was cut off by a restart: nothing will finish it.
    const now = this.now();
    for (const card of cards) {
      if (card.status === "running") {
        card.status = "failed";
        card.error = { code: "cancelled", message: "The server restarted while this ran." };
        card.updatedAt = now;
      }
    }
    const highest = cards.reduce((max, card) => Math.max(max, Number(/^c_(\d+)$/.exec(card.id)?.[1] ?? 0)), 0);
    this.stored = {
      version: 1,
      botId: this.botId,
      cards,
      sources: sheet.sources.filter((source): source is DataSource => !!source && typeof source === "object" && typeof source.name === "string"),
      updatedAt: typeof sheet.updatedAt === "string" ? sheet.updatedAt : now,
      seq: Math.max(Number.isSafeInteger(sheet.seq) ? (sheet.seq as number) : 0, highest),
      ...(typeof sheet.clinicLoadedAt === "string" ? { clinicLoadedAt: sheet.clinicLoadedAt } : {}),
      ...(typeof sheet.restrictedSince === "string" ? { restrictedSince: sheet.restrictedSince } : {}),
    };
    return this.stored;
  }

  private save(): void {
    if (this.gone) return;
    const stored = this.load();
    stored.updatedAt = this.now();
    this.persist();
    this.deps.broadcast?.({ kind: "data", botId: this.botId, ...(this.threadId === undefined ? {} : { threadId: this.threadId }), sheet: this.sheet() });
  }

  private persist(): void {
    if (this.gone) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(this.dir, SHEET_FILE), JSON.stringify(this.load(), null, 2), { mode: 0o600 });
  }

  sheet(): DataSheet {
    const { version, botId, cards, sources, updatedAt } = this.load();
    return { version, botId, ...(this.threadId === undefined ? {} : { threadId: this.threadId }), cards, sources, updatedAt };
  }

  cards(): DataCard[] {
    return this.load().cards;
  }

  card(id: string): DataCard | undefined {
    return this.load().cards.find((card) => card.id === id);
  }

  outline(): Array<{ id: string; title: string; kind: DataCard["kind"] }> {
    return this.load().cards.map(({ id, title, kind }) => ({ id, title, kind }));
  }

  nextResultName(prefix = "q"): string {
    const stored = this.load();
    stored.seq += 1;
    // data_sql can materialise a persistent table without ever saving a card.
    // Reserve its name on disk before the query can replace an older result.
    this.persist();
    return `${prefix}_${stored.seq}`;
  }

  async addCard(input: NewCard): Promise<DataCard> {
    const stored = this.load();
    stored.seq += 1;
    const now = this.now();
    const card: DataCard = { ...input, id: `c_${stored.seq}`, status: input.status ?? "running", createdAt: now, updatedAt: now };
    stored.cards.push(card);
    await this.prune();
    this.save();
    return card;
  }

  updateCard(id: string, patch: Partial<Omit<DataCard, "id" | "createdAt">>): DataCard | undefined {
    const stored = this.load();
    const index = stored.cards.findIndex((card) => card.id === id);
    if (index === -1) return undefined;
    const card: DataCard = { ...stored.cards[index]!, ...patch, id, createdAt: stored.cards[index]!.createdAt, updatedAt: this.now() };
    stored.cards[index] = card;
    this.save();
    return card;
  }

  async removeCard(id: string): Promise<boolean> {
    const stored = this.load();
    const index = stored.cards.findIndex((card) => card.id === id);
    if (index === -1) return false;
    const [card] = stored.cards.splice(index, 1);
    await this.dropResultOf(card!);
    this.save();
    return true;
  }

  recordSource(source: DataSource): void {
    const stored = this.load();
    const index = stored.sources.findIndex((entry) => entry.name === source.name);
    if (index === -1) stored.sources.push(source);
    else stored.sources[index] = source;
    this.save();
  }

  /** A `clinic:` load: the first one starts the retention clock, and the first restricted one marks it restricted. Saved
   * with the next save (the load records its source right after). */
  markClinicLoad(tier: string): void {
    const stored = this.load();
    const now = this.now();
    stored.clinicLoadedAt ??= now;
    if (tier === "restricted") stored.restrictedSince ??= now;
  }

  removeSource(name: string): void {
    const stored = this.load();
    const before = stored.sources.length;
    stored.sources = stored.sources.filter((entry) => entry.name !== name);
    if (stored.sources.length !== before) this.save();
  }

  /**
   * After the conversation's database was removed for retention: no source and no result is left, and every card says
   * so. A card's SQL and text go too (they can name what was in the data); the chat keeps what was said there.
   */
  expire(error: DataError): void {
    const stored = this.load();
    const now = this.now();
    stored.sources = [];
    delete stored.clinicLoadedAt;
    delete stored.restrictedSince;
    stored.cards = stored.cards.map((card) => {
      const { sql: _sql, text: _text, rowCount: _rows, truncated: _truncated, ...rest } = card;
      return { ...rest, result: null, status: "failed" as const, error, updatedAt: now };
    });
    this.save();
  }

  private async prune(): Promise<void> {
    const stored = this.load();
    const max = this.deps.cardsMax ?? DATA_LIMITS.sheetCardsMax;
    while (stored.cards.length > max) {
      const index = Math.max(0, stored.cards.slice(0, -1).findIndex((card) => !card.pinned));
      const [card] = stored.cards.splice(index, 1);
      await this.dropResultOf(card!);
    }
  }

  private async dropResultOf(card: DataCard): Promise<void> {
    if (this.gone || !card.result || !this.deps.dropResult) return;
    try {
      await this.deps.dropResult(card.result);
    } catch (error) {
      console.warn(`data sheet for ${this.botId}: could not drop ${card.result} (${String(error)})`);
    }
  }
}

/** Conversation sheets kept in memory at once; past it the least recently used one with nothing running is let go. */
export const CONVERSATION_SHEETS_MAX = 200;

export interface SheetRegistryDeps {
  broadcast: (frame: DataBroadcast) => void;
  /** With `threadId`, the result is in that conversation's own database (clinic servers), never the bot's. */
  dropResult: (botId: string, name: string, threadId?: string) => Promise<void>;
  dir?: (botId: string) => string;
  conversationsMax?: number;
}

/**
 * One store per bot, and on a clinic server one per conversation, for the whole server: the tools and the panel routes
 * must see the same cards. A conversation's sheet lives in conversations/<threadId> under the bot folder.
 */
export class DataSheetRegistry {
  private readonly stores = new Map<string, DataSheetStore>();
  private readonly deps: SheetRegistryDeps;
  constructor(deps: SheetRegistryDeps) { this.deps = deps; }

  private dirOf(botId: string, threadId?: string): string {
    const bot = this.deps.dir?.(botId) ?? botFolder(botId);
    if (threadId === undefined) return bot;
    if (!CONVERSATION_ID.test(threadId)) throw new Error(`Not a conversation id: "${threadId}".`);
    return join(bot, CONVERSATIONS_DIR, threadId);
  }

  for(botId: string, threadId?: string): DataSheetStore {
    const dir = this.dirOf(botId, threadId);
    const key = threadId === undefined ? botId : `${botId}/${threadId}`;
    let store = this.stores.get(key);
    if (store) {
      // Most recently used last, for the cap.
      this.stores.delete(key);
      this.stores.set(key, store);
      return store;
    }
    store = new DataSheetStore({
      botId,
      ...(threadId === undefined ? {} : { threadId }),
      dir,
      broadcast: this.deps.broadcast,
      dropResult: (name) => this.deps.dropResult(botId, name, threadId),
    });
    this.stores.set(key, store);
    if (threadId !== undefined) this.trim(store);
    return store;
  }

  /** `for`, held until `release`: a tool call or a Data-tab request that may outlive other uses of the conversation. */
  acquire(botId: string, threadId?: string): DataSheetStore {
    const store = this.for(botId, threadId);
    store.holders++;
    return store;
  }

  release(store: DataSheetStore): void {
    store.holders = Math.max(0, store.holders - 1);
  }

  /** A sheet let go is read from its file again at its next use. One held, just made, or with a card still running stays:
   * a second store for the same conversation would overwrite the first one's writes. */
  private trim(current: DataSheetStore): void {
    let over = [...this.stores.values()].filter((store) => store.threadId !== undefined).length - (this.deps.conversationsMax ?? CONVERSATION_SHEETS_MAX);
    for (const [key, store] of this.stores) {
      if (over <= 0) break;
      if (store === current || store.threadId === undefined || store.holders > 0 || store.cards().some((card) => card.status === "running")) continue;
      this.stores.delete(key);
      over--;
    }
  }

  forget(botId: string): void {
    this.stores.delete(botId);
  }

  /** Removes the bot's own sheet, or with `threadId` that conversation's (and its folder once empty). Removing the bot's
   * own also lets go of its conversations' sheets in memory; their files go with the bot (DataEngine.deleteBot). */
  delete(botId: string, threadId?: string): void {
    const dir = this.dirOf(botId, threadId);
    const gone = (key: string) => {
      const store = this.stores.get(key);
      if (store) store.gone = true;
      this.stores.delete(key);
    };
    if (threadId === undefined) {
      for (const key of this.stores.keys()) if (key === botId || key.startsWith(`${botId}/`)) gone(key);
    } else gone(`${botId}/${threadId}`);
    rmSync(join(dir, SHEET_FILE), { force: true });
    if (threadId === undefined) return;
    try { rmdirSync(dir); } catch { /* its database is still there, or the folder is gone */ }
  }
}
