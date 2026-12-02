// The input the model sent for a file it made with create_file or design_presentation, kept beside the file so a later
// turn can edit it exactly (get_file_spec) instead of rebuilding it from memory. It goes wherever the file goes.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";

export const sourceOf = (dataDir: string, path: string): string => join(dataDir, "documents", "sources", `${basename(path)}.json`);

export function keepSource(dataDir: string, path: string, source: Record<string, unknown>): void {
  mkdirSync(join(dataDir, "documents", "sources"), { recursive: true, mode: 0o700 });
  writeFileAtomic(sourceOf(dataDir, path), JSON.stringify(source), { mode: 0o600 });
}

/** null when none is kept or it cannot be read. */
export function readSource(dataDir: string, path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(sourceOf(dataDir, path), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function removeSource(dataDir: string, path: string): void {
  try { rmSync(sourceOf(dataDir, path), { force: true }); } catch { /* get_file_spec returns no source whose file is gone */ }
}

/** Removes every stored input whose file is no longer in the attachment store (a file deleted or cleared any way). */
export function sweepOrphanSources(dataDir: string, attachmentsDir: string): number {
  let names: string[];
  try { names = readdirSync(join(dataDir, "documents", "sources")); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".json") || existsSync(join(attachmentsDir, name.slice(0, -".json".length)))) continue;
    removeSource(dataDir, name.slice(0, -".json".length));
    removed++;
  }
  return removed;
}
