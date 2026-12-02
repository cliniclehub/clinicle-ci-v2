// The child's record reaches the disk before it takes its name: node:fs is watched here (and only here), so the order of
// the calls that write it can be seen.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const watched = {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      if (String(args[0]).endsWith(".tmp")) calls.push(`open ${fd}`);
      return fd;
    },
    fsyncSync: (fd: number) => { calls.push(`fsync ${fd}`); fs.fsyncSync(fd); },
    renameSync: (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
      if (String(to).endsWith("child.json")) calls.push("rename");
      fs.renameSync(from, to);
    },
  };
  return { ...watched, default: watched };
});

const { startPythonSidecar } = await import("./sidecar.ts");

const FAKE = fileURLToPath(new URL("../testing/fake-python-app.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe.runIf(process.platform !== "win32")("the python app's record", () => {
  it("is on disk before it takes its name, so a power loss leaves no empty record", async () => {
    const dir = mkdtempSync(join("/tmp", "omb-pyr-"));
    dirs.push(dir);
    const sidecar = startPythonSidecar({
      settings: { python: process.execPath, appDir: process.cwd() }, dataDir: dir, command: { file: process.execPath, args: [FAKE, "happy"] }, log: () => {},
    });
    try {
      expect(await sidecar.whenReady(10_000)).toBe(true);
      const opened = calls.find((call) => call.startsWith("open "))!;
      const fd = opened.slice("open ".length);
      expect(calls.filter((call) => call === `fsync ${fd}` || call === "rename" || call === opened)).toEqual([opened, `fsync ${fd}`, "rename"]);
    } finally {
      await sidecar.close();
    }
  });
});
