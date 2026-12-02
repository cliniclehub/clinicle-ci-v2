import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import {
  cleanupCompanionOriginEndpoint, connectorPorts, createCompanionOriginEndpoint, createCompanionOriginGateway, UNPROVEN_CALLER_HEADER,
} from "./companion-origin-gateway.mjs";
import { runManagedCompanionGuardian } from "./managed-companion-guardian.mjs";
import { chunked, expectOneForOne, framedRequests, HIDDEN_REQUEST, sendRaw } from "../../server/testing/framed-requests.ts";

const ports = async (answer: Promise<Set<number> | null>) => { const found = await answer; return found && [...found].sort(); };

describe("which of the connector's own connections reach the gateway", () => {
  /** One line of /proc/net/tcp as Linux writes it. */
  const line = (local: string, remote: string, inode: number) =>
    `   0: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1`;
  const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  const LOOP = "0100007F";
  const MAPPED = `0000000000000000FFFF0000${LOOP}`;
  // The gateway listens on 127.0.0.1:8812 (226C); callers dial from 40000 (9C40) upwards.
  const proc = (tcp: string[], tcp6: string[] = [], sockets: Record<string, string> = { 3: "socket:[11]", 4: "socket:[12]", 5: "/dev/null" }) => ({
    readdirSync: (path: string) => { if (path !== "/proc/77/fd") throw new Error(path); return [...Object.keys(sockets), "9"]; },
    readlinkSync: (path: string) => { const target = sockets[path.split("/").pop()!]; if (!target) throw new Error("ENOENT"); return target; },
    readFileSync: (path: string) => [HEADER, ...(path.endsWith("tcp6") ? tcp6 : tcp), ""].join("\n"),
  });

  it("reads them from /proc on Linux: only that process's sockets, only from 127.0.0.1 to the gateway", async () => {
    const fileSystem = proc([
      line(`${LOOP}:9C40`, `${LOOP}:226C`, 11), // the connector's own
      line(`${LOOP}:226C`, `${LOOP}:9C40`, 99), // the gateway's end of it
      line(`${LOOP}:9C41`, `${LOOP}:226C`, 55), // another program's
      line("0200007F:9C42", `${LOOP}:226C`, 11), // another source address
      line(`${LOOP}:9C43`, `${LOOP}:1F90`, 11), // another destination
    ], [line(`${MAPPED}:9C44`, `${MAPPED}:226C`, 12)]);
    expect(await ports(connectorPorts(77, 8812, { platform: "linux", fileSystem }))).toEqual([40000, 40004]);
  });

  it("answers nothing on Linux when the process or the tables cannot be read", async () => {
    expect(await connectorPorts(78, 8812, { platform: "linux", fileSystem: proc([]) })).toBeNull();
    const noTables = { ...proc([]), readFileSync: () => { throw new Error("ENOENT"); } };
    expect(await connectorPorts(77, 8812, { platform: "linux", fileSystem: noTables })).toBeNull();
  });

  it("asks lsof for that process alone on macOS", async () => {
    const asked: unknown[] = [];
    const run = async (file: string, args: string[]) => {
      asked.push([file, args]);
      return ["p77", "f3", "n127.0.0.1:40000->127.0.0.1:8812", "f4", "n127.0.0.2:40001->127.0.0.1:8812", "f5",
        "n127.0.0.1:8812->127.0.0.1:40002", "f6", "n[::ffff:127.0.0.1]:40003->[::ffff:127.0.0.1]:8812", "f7", "n127.0.0.1:40004->127.0.0.1:88120", ""].join("\n");
    };
    expect(await ports(connectorPorts(77, 8812, { platform: "darwin", run }))).toEqual([40000, 40003]);
    expect(asked).toEqual([["/usr/sbin/lsof", ["-nP", "-a", "-p", "77", "-iTCP:8812", "-Fn"]]]);
  });

  it("reads netstat on Windows, by process id", async () => {
    const run = async (file: string) => {
      expect(file).toMatch(/System32[\\/]netstat\.exe$/);
      return ["", "Active Connections", "", "  Proto  Local Address          Foreign Address        State           PID",
        "  TCP    127.0.0.1:40000        127.0.0.1:8812         ESTABLISHED     77",
        "  TCP    127.0.0.1:40001        127.0.0.1:8812         ESTABLISHED     770",
        "  TCP    127.0.0.1:40002        127.0.0.1:8812         ESTABLISHED     7",
        "  TCP    127.0.0.1:8812         127.0.0.1:40000        ESTABLISHED     12",
        "  TCP    127.0.0.1:40003        127.0.0.1:8812         HERGESTELLT     77", ""].join("\r\n");
    };
    expect(await ports(connectorPorts(77, 8812, { platform: "win32", run }))).toEqual([40000, 40003]);
  });

  it("answers nothing when the tool cannot run, or on a system it does not know", async () => {
    const run = async () => { throw new Error("ENOENT"); };
    expect(await connectorPorts(77, 8812, { platform: "darwin", run })).toBeNull();
    expect(await connectorPorts(77, 8812, { platform: "win32", run })).toBeNull();
    expect(await connectorPorts(77, 8812, { platform: "aix", run })).toBeNull();
  });
});

/** A stand-in connector: a real other process that sends one request through the gateway when told to. */
const CONNECTOR = `
const http = require("node:http");
process.on("message", ({ port, headers }) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/api/health", headers, agent: false }, (res) => { res.resume(); res.on("end", () => process.send("done")); });
  req.on("error", (error) => process.send(String(error)));
  req.end();
});
process.send("ready");
`;
const heard = (child: ChildProcess) => new Promise<unknown>((done) => child.once("message", done));

describe.skipIf(process.platform === "win32")("the gateway names a client address only for its own connector", () => {
  const headers = { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };

  const setUp = async (options: Partial<Parameters<typeof createCompanionOriginGateway>[0]>) => {
    const origin = createCompanionOriginEndpoint();
    const seen: IncomingHttpHeaders[] = [];
    const harness = createServer((req, res) => { seen.push(req.headers); res.end("ok"); });
    harness.on("upgrade", (req, socket) => { seen.push(req.headers); socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); });
    await new Promise<void>((done) => harness.listen(origin.socketPath, done));
    const gateway = createCompanionOriginGateway({ target: origin, originPort: 0, ...options });
    const { port } = (await gateway.start()) as AddressInfo;
    const plain = (sent: Record<string, string>) => new Promise<void>((done, fail) => {
      httpRequest({ host: "127.0.0.1", port, path: "/api/health", headers: sent, agent: false }, (res) => { res.resume(); res.on("end", done); }).on("error", fail).end();
    });
    const upgrade = (sent: Record<string, string>) => new Promise<void>((done, fail) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/ws", headers: { ...sent, connection: "Upgrade", upgrade: "websocket" } });
      req.on("upgrade", (_res, socket) => { socket.destroy(); done(); });
      req.on("error", fail);
      req.end();
    });
    const close = async () => {
      await gateway.close();
      harness.closeAllConnections();
      harness.close();
      cleanupCompanionOriginEndpoint(origin);
    };
    return { port, seen, plain, upgrade, close };
  };

  it("passes the connector's address unmarked and marks every other program's, found on this machine", async () => {
    const connector = spawn(process.execPath, ["-e", CONNECTOR], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    expect(await heard(connector)).toBe("ready");
    const { port, seen, plain, upgrade, close } = await setUp({ connectorPid: () => connector.pid });
    try {
      const answered = heard(connector);
      connector.send({ port, headers });
      expect(await answered).toBe("done");
      // this test's own process is not the connector, whatever it claims
      await plain({ ...headers, [UNPROVEN_CALLER_HEADER]: "0" });
      await upgrade(headers);
      expect(seen.map((one) => [one["x-forwarded-for"], one[UNPROVEN_CALLER_HEADER]])).toEqual([
        ["203.0.113.9", undefined], ["203.0.113.9", "1"], ["203.0.113.9", "1"],
      ]);
    } finally {
      connector.kill();
      await close();
    }
  }, 30_000);

  it("marks the caller when there is no connector or its connections cannot be listed, and never passes on a caller's own mark", async () => {
    for (const options of [{}, { connectorPid: () => 1, listPorts: async () => null }, { connectorPid: () => 1, listPorts: async () => { throw new Error("no"); } }]) {
      const { seen, plain, upgrade, close } = await setUp(options);
      try {
        await plain(headers);
        await upgrade(headers);
        // with no address to vouch for there is nothing to mark
        await plain({ [UNPROVEN_CALLER_HEADER]: "1" });
        expect(seen.map((one) => one[UNPROVEN_CALLER_HEADER])).toEqual(["1", "1", undefined]);
      } finally {
        await close();
      }
    }
  });

  it("looks the connector up once per connection, once for callers who arrive together, and not for a request that names nobody", async () => {
    let listings = 0;
    let release!: () => void;
    const first = new Promise<void>((done) => (release = done));
    const { seen, plain, close } = await setUp({ connectorPid: () => 1, listPorts: async () => { listings++; if (listings === 1) await first; return new Set<number>(); } });
    try {
      await plain({});
      expect(listings).toBe(0);
      const waiting = plain(headers);
      await expect.poll(() => listings).toBe(1);
      // these arrive while the first listing runs: it may not show their connections, so they share the next one
      const together = Array.from({ length: 5 }, () => plain(headers));
      await new Promise((done) => setTimeout(done, 100));
      expect(listings).toBe(1);
      release();
      await Promise.all([waiting, ...together]);
      expect(listings).toBe(2);
      expect(seen).toHaveLength(7);
    } finally {
      await close();
    }
  });

  it("remembers a connection it found to be the connector's, and asks again about one it did not", async () => {
    const answers: Array<(port: number) => Set<number> | null> = [() => null, () => new Set(), (port) => new Set([port])];
    let listings = 0;
    let caller = 0;
    const { port, seen, close } = await setUp({ connectorPid: () => 1, listPorts: async () => answers[listings++]!(caller) });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (let index = 0; index < 5; index++) {
        await new Promise<void>((done, fail) => {
          const req = httpRequest({ host: "127.0.0.1", port, path: "/api/health", headers, agent }, (res) => { res.resume(); res.on("end", done); });
          req.on("socket", (socket) => { if (socket.localPort) caller = socket.localPort; else socket.once("connect", () => (caller = socket.localPort!)); });
          req.on("error", fail).end();
        });
      }
      expect(seen.map((one) => one[UNPROVEN_CALLER_HEADER])).toEqual(["1", "1", undefined, undefined, undefined]);
      expect(listings).toBe(3);
    } finally {
      agent.destroy();
      await close();
    }
  });

  it("forwards a body that arrives while the caller is being looked up, and drops a caller that left", async () => {
    let release!: () => void;
    const looked = new Promise<void>((done) => (release = done));
    const origin = createCompanionOriginEndpoint();
    const bodies: string[] = [];
    let connections = 0;
    const harness = createServer((req, res) => { let body = ""; req.on("data", (chunk) => (body += chunk)); req.on("end", () => { bodies.push(body); res.end("ok"); }); });
    harness.on("connection", () => connections++);
    await new Promise<void>((done) => harness.listen(origin.socketPath, done));
    const gateway = createCompanionOriginGateway({ target: origin, originPort: 0, connectorPid: () => 1, listPorts: async () => { await looked; return null; } });
    const { port } = (await gateway.start()) as AddressInfo;
    try {
      const gone = connect(port, "127.0.0.1");
      await new Promise<void>((done) => gone.once("connect", () => gone.write("POST /api/auth/pair HTTP/1.1\r\nhost: x\r\nx-forwarded-for: 203.0.113.9\r\ncontent-length: 4\r\n\r\nlo", () => done())));
      const stayed = new Promise<number>((done, fail) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/auth/pair", method: "POST", headers, agent: false }, (res) => { res.resume(); res.on("end", () => done(res.statusCode!)); });
        req.on("error", fail);
        req.end("kept");
      });
      await new Promise((done) => setTimeout(done, 100));
      gone.destroy();
      await new Promise((done) => setTimeout(done, 100));
      release();
      expect(await stayed).toBe(200);
      // nothing was opened to the server for the caller that left
      expect([connections, bodies]).toEqual([1, ["kept"]]);
    } finally {
      await gateway.close();
      harness.closeAllConnections();
      harness.close();
      cleanupCompanionOriginEndpoint(origin);
    }
  });
});

it.skipIf(process.platform === "win32")("finds this process's own connection among its sockets on this machine", async () => {
  const server = createTcpServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const accepted = new Promise<Socket>((done) => server.once("connection", done));
  const client = connect((server.address() as AddressInfo).port, "127.0.0.1");
  const socket = await accepted;
  try {
    const found = await connectorPorts(process.pid, (server.address() as AddressInfo).port);
    expect(found && [...found]).toEqual([socket.remotePort]);
  } finally {
    client.destroy();
    socket.destroy();
    server.close();
  }
});

it.skipIf(process.platform === "win32")("the guardian's gateway vouches for the connector the guardian started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-guardian-"));
  const free = createTcpServer();
  await new Promise<void>((done) => free.listen(0, "127.0.0.1", done));
  const originPort = (free.address() as AddressInfo).port;
  await new Promise<void>((done) => free.close(() => done()));
  // A stand-in for cloudflared: it forwards one visitor's request, then waits to be stopped.
  const binary = join(dir, "cloudflared");
  writeFileSync(binary, `#!${process.execPath}
require("node:http").get({ host: "127.0.0.1", port: ${originPort}, path: "/api/health", headers: { "x-forwarded-for": "203.0.113.9" } }, (res) => res.resume());
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const origin = createCompanionOriginEndpoint();
  let arrived!: (headers: IncomingHttpHeaders) => void;
  const request = new Promise<IncomingHttpHeaders>((done) => (arrived = done));
  const harness = createServer((req, res) => { arrived(req.headers); res.end("ok"); });
  await new Promise<void>((done) => harness.listen(origin.socketPath, done));
  const owner = new PassThrough();
  const guardian = runManagedCompanionGuardian({
    cloudflaredBinary: binary, tokenFile: join(dir, "token"), target: origin, originPort, ownerInput: owner, signalSource: new EventEmitter(),
  });
  try {
    const headers = await request;
    expect([headers["x-forwarded-for"], headers[UNPROVEN_CALLER_HEADER]]).toEqual(["203.0.113.9", undefined]);
  } finally {
    owner.end();
    await guardian;
    harness.closeAllConnections();
    harness.close();
    cleanupCompanionOriginEndpoint(origin);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

describe.skipIf(process.platform === "win32")("the gateway forwards one request as exactly one request", () => {
  async function behind() {
    const target = createCompanionOriginEndpoint();
    const seen: Array<{ line: string; body: string }> = [];
    const upgrades: IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => { seen.push({ line: `${req.method} ${req.url}`, body }); res.end("ok"); });
    });
    server.on("upgrade", (req, socket) => { upgrades.push(req.headers); socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
    await new Promise<void>((resolve) => server.listen(target.socketPath, resolve));
    const gateway = createCompanionOriginGateway({ target, originPort: 0 });
    const { port } = await gateway.start() as AddressInfo;
    return {
      where: { host: "127.0.0.1", port }, seen, upgrades,
      close: async () => {
        await gateway.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        cleanupCompanionOriginEndpoint(target);
      },
    };
  }

  // Security: a request hidden in a body would reach the server without the unproven-caller mark, naming any address.
  it("keeps a body's framing, however the caller wrote it", async () => {
    const hop = await behind();
    try {
      await expectOneForOne(hop.where, hop.seen, framedRequests("/api/health"), "/api/health");
    } finally { await hop.close(); }
  });

  it("never lets the next caller's bytes into an earlier caller's request", async () => {
    const hop = await behind();
    try {
      const open = "POST /api/hidden HTTP/1.1\r\nHost: x\r\nContent-Length: 400\r\n\r\n";
      await sendRaw(hop.where, `GET /api/health HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunked(open)}`);
      const answer = await sendRaw(hop.where, `POST /api/next HTTP/1.1\r\nHost: x\r\nCookie: session=synthetic\r\nContent-Length: 300\r\nConnection: close\r\n\r\n${"v".repeat(300)}`);
      expect(answer).toMatch(/^HTTP\/1\.1 200 /);
      expect(hop.seen).toEqual([{ line: "GET /api/health", body: open }, { line: "POST /api/next", body: "v".repeat(300) }]);
    } finally { await hop.close(); }
  });

  it("promises no body with an upgrade, which forwards none", async () => {
    const hop = await behind();
    try {
      await sendRaw(hop.where, `GET /api/live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: ${HIDDEN_REQUEST.length}\r\n\r\n${HIDDEN_REQUEST}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(hop.upgrades).toHaveLength(1);
      expect(hop.upgrades[0]).not.toHaveProperty("content-length");
      expect(hop.upgrades[0]).not.toHaveProperty("transfer-encoding");
      expect(hop.seen).toEqual([]);
    } finally { await hop.close(); }
  });
});
