import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { pythonAppSettings } from "../python-app/sidecar.ts";
import type { DriveClient } from "./drive.ts";
import { DataRoomError } from "./errors.ts";

export interface ConeshareRoom { id: string; name: string }
type Credential = { file: string } | { key: string };
type Command = "rooms" | "list" | "download";

export function coneshareClient(base: string, env: NodeJS.ProcessEnv) {
  const { appDir, python } = pythonAppSettings(env);
  const script = join(appDir, "src", "clinicle_app", "dataroom", "coneshare.py");

  function run(command: Command, credential: Credential, ids: string[] = [], signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const path = "file" in credential ? credential.file : "-";
      const child = execFile(python, ["-I", script, command, base, path, ...ids], {
        encoding: "buffer", maxBuffer: 51 * 1024 * 1024, timeout: 120_000, signal,
      }, (error, stdout) => {
        if (!error) return resolve(stdout);
        if (command === "download" && error.code === 4) return reject(new DataRoomError("too_large"));
        if (command === "download" && error.code === 5) return reject(new DataRoomError("coneshare_download_refused"));
        if (error.code === 3 && command !== "list") {
          return reject(new DataRoomError(command === "rooms" ? "coneshare_key_refused" : "coneshare_download_refused"));
        }
        reject(new DataRoomError("coneshare_unavailable"));
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end("key" in credential ? credential.key : undefined);
    });
  }

  return {
    async rooms(key: string): Promise<ConeshareRoom[]> {
      return JSON.parse((await run("rooms", { key })).toString("utf8"));
    },
    source(credential: Credential, rooms: string[]) {
      const drive: DriveClient = {
        listTree: async (_, signal) => JSON.parse((await run("list", credential, rooms, signal)).toString("utf8")),
        startPageToken: async () => "",
        changes: async () => { throw new DataRoomError("page_token_invalid"); },
        download: (id, signal) => run("download", credential, [id], signal),
        export: async () => { throw new DataRoomError("coneshare_download_refused"); },
      };
      return { drive, folderId: "coneshare:" + createHash("sha256").update(JSON.stringify([base, rooms])).digest("hex") };
    },
  };
}
