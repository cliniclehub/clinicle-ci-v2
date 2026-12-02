const DEFAULT_MINUTES = 15;
/** A day: far below the 2^31 ms where Node turns a longer interval into 1 ms. */
const MAX_MINUTES = 1440;

export interface DataRoomConfig {
  keyFile?: string;
  folderId?: string;
  intervalMinutes: number;
  /** Both the key file and the folder are set. */
  configured: boolean;
}

export function readDataRoomConfig(env: NodeJS.ProcessEnv): DataRoomConfig {
  const keyFile = env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim() || undefined;
  const folderId = env.GOOGLE_DRIVE_FOLDER_ID?.trim() || undefined;
  const raw = env.DATA_ROOM_SYNC_MINUTES?.trim();
  const minutes = raw === undefined || raw === "" ? DEFAULT_MINUTES : Number(raw);
  return {
    ...(keyFile ? { keyFile } : {}),
    ...(folderId ? { folderId } : {}),
    intervalMinutes: Number.isInteger(minutes) && minutes >= 0 ? Math.min(minutes, MAX_MINUTES) : DEFAULT_MINUTES,
    configured: Boolean(keyFile && folderId),
  };
}
