import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";

const fileSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.string(),
  parents: z.array(z.string()),
  size: z.number().optional(),
  md5: z.string().optional(),
  link: z.string(),
  location: z.string().optional(),
  /** sha256 of the extracted passages, the key into `contents`. */
  content: z.string().optional(),
  /** For a PDF: the 1-based page of each passage of `content`. A PDF indexed before pages were kept has none and is read
   * again on the next sync. */
  pages: z.array(z.number().int().positive()).optional(),
  layoutAttempted: z.boolean().optional(),
  layoutPending: z.literal(true).optional(),
  skipped: z.enum(["unsupported-type", "no-text", "layout-unavailable", "unreadable", "too_large", "download-refused"]).optional(),
});

const stateSchema = z.object({
  version: z.literal(1),
  folderId: z.string(),
  pageToken: z.string().optional(),
  syncedAt: z.number().optional(),
  lastError: z.object({ code: z.string(), at: z.number() }).optional(),
  folders: z.array(z.string()),
  files: z.record(z.string(), fileSchema),
  /** Passages, stored once per distinct text. */
  contents: z.record(z.string(), z.array(z.string())),
});

export type DataRoomFile = z.infer<typeof fileSchema>;
export type DataRoomState = z.infer<typeof stateSchema>;

export function emptyState(folderId: string): DataRoomState {
  return { version: 1, folderId, folders: [], files: {}, contents: {} };
}

export function createDataRoomIndex(dataDir: string) {
  const dir = join(dataDir, "data-room");
  const file = join(dir, "index.json");
  return {
    /** The saved index, or null when there is none. One that cannot be read is set aside, so a full sync rebuilds it. */
    read(): DataRoomState | null {
      let body: string;
      try {
        body = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
      const parsed = stateSchema.safeParse(json);
      if (parsed.success) return parsed.data;
      renameSync(file, join(dir, `index.damaged-${Date.now()}.json`));
      console.warn("data-room: the saved index was unreadable; it was set aside and the next sync starts over");
      return null;
    },
    write(state: DataRoomState): void {
      const used = new Set(Object.values(state.files).flatMap(({ content }) => content ? [content] : []));
      for (const hash of Object.keys(state.contents)) if (!used.has(hash)) delete state.contents[hash];
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(file, JSON.stringify(state), { mode: 0o600 });
    },
  };
}

export type DataRoomIndex = ReturnType<typeof createDataRoomIndex>;
