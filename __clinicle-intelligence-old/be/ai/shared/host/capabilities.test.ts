import { createRequire } from "node:module";
import { expect, it } from "vitest";

const { desktopCapabilities } = createRequire(import.meta.url)("./capabilities.cjs") as { desktopCapabilities(options: object): { dictation: object } };

it.each([
  ["darwin", { available: true, engine: "apple-speech", onDevice: true }],
  ["win32", { available: false, engine: "none", onDevice: false, reasonCode: "unsupported-platform" }],
  ["linux", { available: false, engine: "none", onDevice: false, reasonCode: "unsupported-platform" }],
])("offers the Mac's own recognizer only on a Mac (%s); anywhere else the server listens", (platform, dictation) => {
  expect(desktopCapabilities({ platform, env: {}, homeDir: "/home/x" }).dictation).toEqual(dictation);
});
