// A real fake-engine server in a temporary home that can be stopped and started again on the same data and port, so a
// test can prove what survives a restart. Same environment as control-omb's launch: no user data, no developer CLIs.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { verificationServerArgs, verificationServerEnvironment } from "../../../../devops/scripts/agent-app/control-omb.ts";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { bootExit, freePortBlock, onFreePort, ownServerUp } from "./ports.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface RestartableServer {
  url: string;
  port: number;
  dataDir: string;
  logPath: string;
  /** The scripted engine's plan file (`room-plan.json`), present when launched with `scripted`. */
  planPath: string;
  /** The webhook receiver's base URL. */
  hooksUrl: string;
  stop(): Promise<void>;
  start(): Promise<void>;
  /** Stop and delete the temporary home. */
  close(): Promise<void>;
}

export async function launchRestartableServer(options: { scripted?: boolean; dataDirRoot?: string } = {}): Promise<RestartableServer> {
  let port = 0, url = "";
  // Native browser daemons use UNIX sockets, and a macOS temp home can exceed their path limit.
  const dataDir = mkdtempSync(join(options.dataDirRoot ?? tmpdir(), "omb-restartable-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const planPath = join(dataDir, "room-plan.json");
  if (options.scripted) writeFileSync(planPath, "{}");
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en", instances: { claude: {
    driver: "claudeAgent", displayName: "Verification fixture", config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") },
    ...(options.scripted ? { environment: { FAKE_CLAUDE_ROOM_PLAN: planPath } } : {}),
  } } }, null, 2));
  // Kept after close, for a failed run's evidence.
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidenceDir, { recursive: true });
  const logPath = join(evidenceDir, `restartable-${Date.now()}-${process.pid}.log`);
  let child: ChildProcess | undefined;

  const start = async () => {
    const env = verificationServerEnvironment(process.env, dataDir, port);
    const log = openSync(logPath, "a", 0o600);
    const from = fstatSync(log).size;
    child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    closeSync(log);
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw bootExit(`the server exited before it was ready; see ${logPath}`, readFileSync(logPath).subarray(from).toString("utf8"));
      if (await ownServerUp(url, child)) return;
      if (Date.now() > deadline) throw new Error(`the server did not become ready; see ${logPath}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const stop = async () => {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    child = undefined;
  };
  // The first start finds the port; a later one keeps it, since the test already holds its address.
  await onFreePort(() => freePortBlock([0, 1]), async (candidate) => {
    [port, url] = [candidate, `http://127.0.0.1:${candidate}`];
    try {
      await start();
    } catch (error) {
      await stop();
      throw error;
    }
  });
  return {
    url, port, dataDir, logPath, planPath, hooksUrl: `http://127.0.0.1:${port + 1}`,
    start, stop,
    close: async () => { await stop(); await removeTempDir(dataDir); },
  };
}
