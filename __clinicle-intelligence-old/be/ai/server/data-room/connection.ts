import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "../browser-sites.ts";
import { keptKey } from "../key-file.ts";

export const coneshareKey = z.string().trim().min(9).max(512).regex(/^cs_live_[\w-]+$/);
export const coneshareIds = z.array(z.string().regex(/^[\w-]{1,128}$/)).min(1).max(100);
const stored = z.object({ origin: z.string(), key: coneshareKey, rooms: coneshareIds }).strict();

export function coneshareConnections(dataDir: string, origin: string) {
  const dir = join(dataDir, "providers", "coneshare");
  const file = join(dir, "coneshare-settings.enc");
  const keyFile = join(dir, "coneshare-settings-key");
  return {
    read() {
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const secret = keptKey(keyFile, false);
      if (!secret) throw new Error("Coneshare settings could not be opened");
      const connection = stored.parse(JSON.parse(decryptBrowserState(bytes, secret)));
      return connection.origin === origin ? connection : null;
    },
    write(key: string, rooms: string[]) {
      const secret = keptKey(keyFile, true);
      const data = stored.parse({ origin, key, rooms });
      writeFileAtomic(file, encryptBrowserState(JSON.stringify(data), secret), { mode: 0o600 });
    },
  };
}
