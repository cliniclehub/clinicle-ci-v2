// The run that records the Node server's semantic layer for test_semantic_replay.py: its own semantic tests and a
// seeded fuzz, with semantic_recorder.ts mocking the modules the port replaces. Not part of the project's test run.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("../../../..", import.meta.url)),
  test: {
    environment: "node",
    setupFiles: ["be/ai/server/testing/setup.ts", "be/app/tests/crosslang/semantic_recorder.ts"],
    include: [
      // Not index-sync (the vector queue is Slice 5 step i) and not the live tests (real SQL Server and Milvus).
      "be/ai/server/agent-platform/semantic/semantic.{analytics,contracts,governance,latch,onboarding,recovery}.test.ts",
      "be/app/tests/crosslang/semantic_fuzz.record.ts",
    ],
    maxWorkers: 2,
    testTimeout: 60_000,
  },
});
