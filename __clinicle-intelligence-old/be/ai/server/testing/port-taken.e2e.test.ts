// A suite's port is probed, never reserved, so another suite's server can take it before ours binds. A launcher must not
// take that server's answer for its own child's: it starts its server again on another port.
import { createServer, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import { launchVerificationServer } from "../../../../devops/scripts/agent-app/control-omb.ts";
import { launchCloudSendFixture } from "../../../../devops/scripts/agent-app/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./host-timeout.ts";
import { freePortBlock } from "./ports.ts";
import { launchRestartableServer } from "./restartable-server.ts";

vi.mock("./ports.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./ports.ts")>();
  return { ...real, freePortBlock: vi.fn(real.freePortBlock) };
});

const decoys: Server[] = [];
afterEach(async () => {
  vi.mocked(freePortBlock).mockReset(); // also drops picks a test queued and never used
  for (const decoy of decoys.splice(0)) {
    decoy.closeAllConnections();
    await new Promise((resolve) => decoy.close(resolve));
  }
});

/** Holds a port that was free a moment ago. `asServer` answers as another suite's server would (one bot, every change
 * accepted); otherwise it is some other program that knows none of these routes. */
async function decoy(asServer: boolean): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    const body = !asServer ? null : request.url === "/api/health" ? { app: "openmausbot", pid: process.pid }
      : request.url === "/api/bots" ? { bots: [{ id: "theirs" }] } : { ok: true };
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? { error: "not found" }));
  });
  decoys.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, asked };
}

const answering = async (url: string) => ((await (await fetch(`${url}/api/health`)).json()) as { pid?: number }).pid;

it.each([["another suite's server", true], ["another program", false]])("starts the verification server again when %s took its port", async (_who, asServer) => {
  const other = await decoy(asServer);
  vi.mocked(freePortBlock).mockResolvedValueOnce(other.port);
  const server = await launchVerificationServer();
  try {
    expect(new URL(server.info.url).port).not.toBe(String(other.port));
    expect(await answering(server.info.url)).toBe(server.info.pid);
    // Nothing was changed on the server that was only found there.
    expect(other.asked.filter((line) => !line.startsWith("GET "))).toEqual([]);
  } finally {
    await server.close();
  }
}, hostTimeout(60_000));

it("gives up after three taken ports, naming who answered", async () => {
  const other = await decoy(true);
  for (let attempt = 0; attempt < 3; attempt++) vi.mocked(freePortBlock).mockResolvedValueOnce(other.port);
  await expect(launchVerificationServer()).rejects.toThrow(`is answered by process ${process.pid}`);
  expect(vi.mocked(freePortBlock)).toHaveBeenCalledTimes(3);
}, hostTimeout(60_000));

it("starts a restartable server again when its port was taken, and keeps that port over a restart", async () => {
  const other = await decoy(true);
  vi.mocked(freePortBlock).mockResolvedValueOnce(other.port);
  const server = await launchRestartableServer();
  try {
    expect(server.port).not.toBe(other.port);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
    await server.stop();
    await server.start();
    expect(await answering(server.url)).not.toBe(process.pid);
  } finally {
    await server.close();
  }
}, hostTimeout(60_000));

it("pairs people on its own Team Cloud when another server took the team's port", async () => {
  const other = await decoy(true);
  const real = (await vi.importActual<typeof import("./ports.ts")>("./ports.ts")).freePortBlock;
  // This computer's server and My Cloud take theirs first; the third pick is the Team Cloud's.
  vi.mocked(freePortBlock).mockImplementationOnce(real).mockImplementationOnce(real).mockResolvedValueOnce(other.port);
  const fixture = await launchCloudSendFixture({ onePasswordToken: "ops_fake-port-taken", team: { id: "team-acme-port", name: "Acme", env: { OMB_BOT_BOX: "0" } } });
  try {
    const team = fixture.team!;
    expect(new URL(team.base).port).not.toBe(String(other.port));
    const ada = await team.pair({ email: "ada@acme.test", role: "owner" });
    expect(ada.status, JSON.stringify(ada.body)).toBe(200);
    expect((await team.as(ada.token!, "PUT", "/api/me", { name: "Ada" })).status).toBe(200);
  } finally {
    await fixture.close();
  }
}, hostTimeout(120_000));
