import { coneshareClient, type ConeshareRoom } from "./coneshare.ts";
import { coneshareConnections, coneshareIds } from "./connection.ts";
import { localDocumentLayout } from "./docling.ts";
import { createDriveClient, type DriveClient } from "./drive.ts";
import { readDataRoomConfig } from "./config.ts";
import { DataRoomError } from "./errors.ts";
import { extractText } from "./extract.ts";
import { createServiceAccountTokens } from "./google-auth.ts";
import { createDataRoomIndex } from "./index-store.ts";
import { createDataRoomSync, type DataRoomSync } from "./sync.ts";

const FIRST_RUN_MS = 10_000;

interface ConeshareSetup {
  origin: string;
  locked: boolean;
  selected(): readonly string[];
  rooms(key: string): Promise<ConeshareRoom[]>;
  connect(key: string, rooms: string[]): Promise<void>;
}

export interface DataRoomService {
  configured: boolean;
  intervalMinutes: number;
  provider?: "coneshare" | "drive" | undefined;
  /** Null when the Data Room is not set up. */
  sync: DataRoomSync | null;
  coneshare?: ConeshareSetup | undefined;
  /** Starts the first run (10 s from now) and the interval; neither keeps the process alive. A zero interval means manual only. */
  start(): void;
}

export function createDataRoomService(options: {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  onConeshareSynced?: () => void;
  holdKey?: (key: string) => void;
  log?: { info(message: string): void; warn(message: string): void };
}): DataRoomService {
  const { env, dataDir } = options;
  const config = readDataRoomConfig(env);
  const log = options.log ?? console;
  const base = env.CONESHARE_DATA_ROOM_URL?.trim();
  const keyFile = env.CONESHARE_DATA_ROOM_KEY_FILE?.trim();
  const roomIds = env.CONESHARE_DATA_ROOM_IDS?.split(",").map((id) => id.trim()).filter(Boolean);
  const locked = Boolean(keyFile || roomIds?.length);
  if (locked && (!base || !keyFile || !coneshareIds.safeParse(roomIds).success)) {
    throw new Error("Set the Coneshare origin, key file and room IDs together for an environment-managed connection.");
  }
  if (base && (!base.startsWith("https://") || new URL(base).origin !== base.replace(/\/$/, ""))) {
    throw new Error("Use an HTTPS origin for CONESHARE_DATA_ROOM_URL.");
  }
  const client = base ? coneshareClient(base, env) : undefined;
  const layout = base ? localDocumentLayout(env) : undefined;
  const saved = base ? coneshareConnections(dataDir, base) : undefined;
  const index = createDataRoomIndex(dataDir);
  let active: DataRoomSync | null = null;
  let provider: DataRoomService["provider"];
  let selected: string[] = [];

  function use(folderId: string, drive: DriveClient, source: NonNullable<DataRoomService["provider"]>, serviceAccount: () => string | null) {
    active = createDataRoomSync({
      config: { folderId, intervalMinutes: config.intervalMinutes, serviceAccount },
      snapshotOnly: source === "coneshare",
      ...(source === "coneshare" && options.onConeshareSynced ? { onSynced: options.onConeshareSynced } : {}),
      drive, index,
      ...(source === "coneshare" ? { useLayout: Boolean(layout), extract: (file, fetch) => extractText(file, fetch, layout ?? null) } : { extract: extractText }),
      now: Date.now, log,
    });
    provider = source;
  }

  function useConeshare(credential: { key: string } | { file: string }, ids: string[]) {
    if (!client) return;
    selected = [...new Set(ids)].sort();
    if ("key" in credential) options.holdKey?.(credential.key);
    const { drive, folderId } = client.source(credential, selected);
    use(folderId, drive, "coneshare", () => null);
  }

  if (keyFile && roomIds) {
    useConeshare({ file: keyFile }, roomIds);
  } else if (saved) {
    try {
      const existing = saved.read();
      if (existing) useConeshare({ key: existing.key }, existing.rooms);
    } catch {
      log.warn("data-room: the saved Coneshare connection could not be opened");
    }
  }

  if (!active && config.configured) {
    const tokens = createServiceAccountTokens({ keyFile: config.keyFile, fetch, now: Date.now, warn: log.warn });
    use(config.folderId!, createDriveClient({ tokens, fetch, sleep: (ms, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }) }), "drive", () => tokens.email());
  }

  const coneshare: ConeshareSetup | undefined = base && client && saved ? {
    origin: base,
    locked,
    selected: () => selected,
    rooms: (key) => client.rooms(key),
    async connect(key, rooms) {
      if (active?.status().syncing) throw new DataRoomError("coneshare_sync_running");
      const visible = new Set((await client.rooms(key)).map(({ id }) => id));
      if (rooms.some((id) => !visible.has(id))) throw new DataRoomError("coneshare_rooms_changed");
      if (active?.status().syncing) throw new DataRoomError("coneshare_sync_running");
      saved.write(key, rooms);
      useConeshare({ key }, rooms);
      syncNow();
    },
  } : undefined;

  function syncNow() {
    void active?.run();
  }

  return {
    get configured() { return active !== null; },
    get provider() { return provider; },
    get sync() { return active; },
    intervalMinutes: config.intervalMinutes,
    coneshare,
    start() {
      if (config.intervalMinutes === 0) return;
      setTimeout(syncNow, FIRST_RUN_MS).unref();
      setInterval(syncNow, config.intervalMinutes * 60_000).unref();
    },
  };
}
