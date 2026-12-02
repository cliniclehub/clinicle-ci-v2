// The hosted connector never reaches the LAN listener on :8810, only this guardian-owned gateway to the exact sidecar's socket.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MANAGED_COMPANION_ORIGIN_HOST = "127.0.0.1";
export const MANAGED_COMPANION_ORIGIN_PORT = 8812;
/** Set by the gateway on a request that names a client address but does not come from the connector, so the server does
 * not believe that address (be/ai/server/proxy-secret.ts). A caller's own copy is always removed. */
export const UNPROVEN_CALLER_HEADER = "x-omb-unproven-caller";

const RUNTIME_PREFIX = "omb-companion-origin-";
const SOCKET_NAME = "origin.sock";

const currentUserId = () => {
  if (process.getuid) return process.getuid();
  const uid = os.userInfo().uid;
  return Number.isSafeInteger(uid) && uid >= 0 ? uid : undefined;
};

export function validCompanionOriginTarget(target, platform = process.platform) {
  if (!Number.isSafeInteger(target?.pid) || target.pid <= 0) return false;
  if (Object.prototype.toString.call(target?.socketPath) !== "[object String]") return false;
  if (platform === "win32") {
    return /^\\\\\.\\pipe\\openmausbot-companion-origin-[1-9][0-9]*-[0-9a-f-]{36}$/i.test(
      target.socketPath,
    );
  }
  return (
    path.isAbsolute(target.socketPath) &&
    path.basename(target.socketPath) === SOCKET_NAME &&
    path.basename(path.dirname(target.socketPath)).startsWith(RUNTIME_PREFIX)
  );
}

export function createCompanionOriginEndpoint({
  platform = process.platform,
  fileSystem = fs,
  processId = process.pid,
  identifier = randomUUID,
  temporaryRoot,
  currentUid = currentUserId(),
} = {}) {
  if (platform === "win32") {
    return Object.freeze({
      pid: processId,
      socketPath: `\\\\.\\pipe\\openmausbot-companion-origin-${processId}-${identifier()}`,
      directory: null,
    });
  }

  // Darwin's sockaddr_un path is short; /tmp (realpath /private/tmp) stays below it even with a long userData.
  const root = temporaryRoot ?? fileSystem.realpathSync("/tmp");
  const directory = fileSystem.mkdtempSync(path.join(root, RUNTIME_PREFIX));
  try {
    fileSystem.chmodSync(directory, 0o700);
    const stat = fileSystem.lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (currentUid !== undefined && stat.uid !== currentUid)
    ) {
      throw new Error("The companion origin directory is unsafe");
    }
    const socketPath = path.join(directory, SOCKET_NAME);
    if (Buffer.byteLength(socketPath) > 96) {
      throw new Error("The companion origin socket path is too long");
    }
    return Object.freeze({ pid: processId, socketPath, directory });
  } catch (error) {
    try {
      fileSystem.rmdirSync(directory);
    } catch {}
    throw error;
  }
}

/** Clean only the exact socket/directory allocated above. */
export function cleanupCompanionOriginEndpoint(
  endpoint,
  { platform = process.platform, fileSystem = fs, currentUid = currentUserId() } = {},
) {
  if (platform === "win32" || !endpoint?.directory) return;
  const directory = endpoint.directory;
  if (
    path.basename(directory).startsWith(RUNTIME_PREFIX) === false ||
    path.dirname(endpoint.socketPath) !== directory ||
    path.basename(endpoint.socketPath) !== SOCKET_NAME
  ) {
    return;
  }
  try {
    const directoryStat = fileSystem.lstatSync(directory);
    if (
      !directoryStat.isDirectory() ||
      directoryStat.isSymbolicLink() ||
      (currentUid !== undefined && directoryStat.uid !== currentUid)
    ) {
      return;
    }
    try {
      const socketStat = fileSystem.lstatSync(endpoint.socketPath);
      if (
        socketStat.isSocket() &&
        !socketStat.isSymbolicLink() &&
        (currentUid === undefined || socketStat.uid === currentUid)
      ) {
        fileSystem.unlinkSync(endpoint.socketPath);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return;
    }
    fileSystem.rmdirSync(directory);
  } catch {
  }
}

// /proc/net/tcp writes an IPv4 endpoint as the kernel holds it: bytes reversed, upper-case hex.
const procEndpoint = (address, port) =>
  `${String(address).split(".").reverse().map((byte) => Number(byte).toString(16).padStart(2, "0")).join("")}:${port.toString(16).padStart(4, "0")}`.toUpperCase();

function linuxPorts(pid, gatewayPort, fileSystem) {
  const sockets = new Set();
  for (const descriptor of fileSystem.readdirSync(`/proc/${pid}/fd`)) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(fileSystem.readlinkSync(`/proc/${pid}/fd/${descriptor}`))?.[1];
      if (inode) sockets.add(inode);
    } catch {} // closed meanwhile
  }
  const gateway = procEndpoint(MANAGED_COMPANION_ORIGIN_HOST, gatewayPort);
  const loopback = gateway.slice(0, 8);
  const found = new Set();
  let tables = 0;
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let table;
    try {
      table = fileSystem.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    tables += 1;
    for (const entry of table.split("\n")) {
      const [, local, remote, , , , , , , inode] = entry.trim().split(/\s+/);
      // endsWith: an IPv6 socket writes the same eight digits after the ::ffff: prefix.
      if (sockets.has(inode) && remote?.endsWith(gateway) && local.slice(0, -5).endsWith(loopback)) found.add(parseInt(local.slice(-4), 16));
    }
  }
  return tables ? found : null;
}

const runTool = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
    // lsof exits 1 when the process holds nothing that matches.
    if (error && (error.code !== 1 || error.killed)) reject(error);
    else resolve(stdout);
  });
});

/** The ports process `pid` dialled this gateway from, on 127.0.0.1; null where that cannot be told. */
export async function connectorPorts(pid, gatewayPort, { platform = process.platform, fileSystem = fs, run = runTool } = {}) {
  try {
    if (platform === "linux") return linuxPorts(pid, gatewayPort, fileSystem);
    let output;
    let line;
    if (platform === "darwin") {
      output = await run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), `-iTCP:${gatewayPort}`, "-Fn"]);
      const loopback = "(?:127\\.0\\.0\\.1|\\[::ffff:127\\.0\\.0\\.1\\])";
      line = new RegExp(`^n${loopback}:(\\d+)->${loopback}:${gatewayPort}$`);
    } else if (platform === "win32") {
      output = await run(path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "netstat.exe"), ["-ano", "-p", "TCP"]);
      line = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:(\\d+)\\s+127\\.0\\.0\\.1:${gatewayPort}\\s.*?\\s${Number(pid)}\\s*$`);
    } else {
      return null;
    }
    return new Set(output.split(/\r?\n/).flatMap((entry) => {
      const caller = line.exec(entry)?.[1];
      return caller ? [Number(caller)] : [];
    }));
  } catch {
    return null;
  }
}

/** Every terminal request/response event settles: a pending probe would wedge the serialized start and stop. */
export function companionOriginHealth(
  target,
  { request = http.request, timeoutMs = 1_000 } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const outgoing = request(
      {
        headers: { accept: "application/json" },
        method: "GET",
        path: "/api/health",
        socketPath: target.socketPath,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > 4096) {
            finish(false);
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          if (response.statusCode !== 200) return finish(false);
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString("utf8"))?.app === "openmausbot");
          } catch {
            finish(false);
          }
        });
        response.once("aborted", () => finish(false));
        response.once("error", () => finish(false));
        response.once("close", () => finish(false));
      },
    );
    outgoing.once("timeout", () => {
      finish(false);
      outgoing.destroy();
    });
    outgoing.once("error", () => finish(false));
    outgoing.once("close", () => finish(false));
    outgoing.end();
  });
}

function unavailable(response) {
  if (response.headersSent) return response.destroy();
  const body = JSON.stringify({ error: "companion origin unavailable" });
  response.writeHead(503, {
    "cache-control": "private, no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json",
  });
  response.end(body);
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function endToEndHeaders(headers = {}) {
  const blocked = new Set(HOP_BY_HOP_HEADERS);
  const connection = Array.isArray(headers.connection)
    ? headers.connection.join(",")
    : String(headers.connection ?? "");
  for (const name of connection.split(",")) blocked.add(name.trim().toLowerCase());
  return Object.fromEntries(
    Object.entries(headers).filter(([name, value]) => value !== undefined && !blocked.has(name.toLowerCase())),
  );
}

/** Security: one request in is one request out. A forwarder frames the body it sends on as the one it read was framed:
 * the headers saying so are dropped as hop-by-hop, or named in Connection by the caller, and Node then writes a GET, HEAD,
 * DELETE or OPTIONS body bare, which the next server reads as further requests. `{}` for a request forwarded with no body. */
export function keepFraming(headers, incoming) {
  delete headers["content-length"];
  delete headers["transfer-encoding"];
  if (incoming["transfer-encoding"] !== undefined) headers["transfer-encoding"] = "chunked";
  else if (incoming["content-length"] !== undefined) headers["content-length"] = incoming["content-length"];
  return headers;
}

function upgradeHeaders(headers = {}) {
  if (String(headers.upgrade ?? "").toLowerCase() !== "websocket") return null;
  return {
    ...keepFraming(endToEndHeaders(headers), {}),
    connection: "Upgrade",
    upgrade: "websocket",
  };
}

function writeUpgrade(socket, response) {
  const lines = [];
  for (const name of [
    "upgrade",
    "connection",
    "sec-websocket-accept",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
  ]) {
    const value = response.headers[name];
    if (typeof value === "string") lines.push(`${name}: ${value}`);
  }
  socket.write(
    `HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? "Switching Protocols"}\r\n`
      + `${lines.join("\r\n")}\r\n\r\n`,
  );
}

function destroySockets(sockets) {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
}

/** The target is immutable for one guardian lifetime and checked again on every request. */
export function createCompanionOriginGateway({
  target,
  originHost = MANAGED_COMPANION_ORIGIN_HOST,
  originPort = MANAGED_COMPANION_ORIGIN_PORT,
  isTargetAlive = () => true,
  createServer = http.createServer,
  request = http.request,
  upstreamTimeoutMs = 30_000,
  connectorPid = () => undefined,
  listPorts = connectorPorts,
} = {}) {
  if (!validCompanionOriginTarget(target)) {
    throw new Error("The companion origin target is invalid");
  }
  let accepting = true;
  let listening = false;
  let transition = Promise.resolve();
  const upgradedSockets = new Set();
  // Security: the server believes the client address the connector forwards (be/ai/server/proxy-secret.ts), and any
  // program on this machine can dial this port. Only a connection the connector process itself holds goes unmarked;
  // where that cannot be told, the caller is marked.
  const connectors = new WeakSet();
  let next = null;
  let running = Promise.resolve();
  // One listing at a time. Callers waiting for the same one share it, so a flood of connections starts no flood of
  // listings, and none is answered by a listing that began before it asked.
  const ownPorts = () => {
    next ??= running.then(async () => {
      next = null;
      const pid = connectorPid();
      return pid ? listPorts(pid, server.address().port) : null;
    }).catch(() => null);
    running = next;
    return next;
  };
  // Only a yes is remembered: it holds for the connection's life, and a missed one is looked up again.
  const fromConnector = async (socket) => {
    const port = socket.remotePort;
    if (!connectors.has(socket) && socket.remoteAddress === MANAGED_COMPANION_ORIGIN_HOST && (await ownPorts())?.has(port)) connectors.add(socket);
    return connectors.has(socket);
  };
  const callerHeaders = async (incoming, headers) => {
    delete headers[UNPROVEN_CALLER_HEADER];
    if (headers["x-forwarded-for"] === undefined || await fromConnector(incoming.socket)) return headers;
    return { ...headers, [UNPROVEN_CALLER_HEADER]: "1" };
  };

  const server = createServer(async (incoming, outgoing) => {
    if (!accepting || !isTargetAlive(target)) return unavailable(outgoing);
    const headers = await callerHeaders(incoming, keepFraming(endToEndHeaders(incoming.headers), incoming.headers));
    if (incoming.aborted || outgoing.destroyed) return;
    if (!accepting || !isTargetAlive(target)) return unavailable(outgoing);
    const upstream = request(
      {
        headers,
        method: incoming.method,
        path: incoming.url,
        socketPath: target.socketPath,
        timeout: upstreamTimeoutMs,
      },
      (response) => {
        upstream.setTimeout(0);
        if (!accepting || !isTargetAlive(target)) {
          response.destroy();
          return unavailable(outgoing);
        }
        outgoing.writeHead(response.statusCode ?? 502, endToEndHeaders(response.headers));
          // `pipe` does not carry source failures: a sidecar restart mid-response must tear down the client response.
        response.once("error", () => outgoing.destroy());
        response.once("aborted", () => outgoing.destroy());
        response.once("close", () => {
          if (!response.complete) outgoing.destroy();
        });
        response.pipe(outgoing);
      },
    );
    upstream.once("timeout", () => upstream.destroy(new Error("companion origin timed out")));
    upstream.once("error", () => unavailable(outgoing));
    incoming.once("aborted", () => upstream.destroy());
    outgoing.once("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  server.on("upgrade", async (incoming, socket, head) => {
    // Node removes its own error listener from a socket it hands to `upgrade`.
    socket.on("error", () => socket.destroy());
    if (!accepting || !isTargetAlive(target)) return socket.destroy();
    const headers = upgradeHeaders(incoming.headers);
    if (!headers || incoming.method !== "GET") return socket.destroy();
    upgradedSockets.add(socket);
    let remoteSocket = null;
    const release = () => {
      upgradedSockets.delete(socket);
      if (remoteSocket) upgradedSockets.delete(remoteSocket);
    };
    socket.once("close", release);
    const forwarded = await callerHeaders(incoming, headers);
    if (socket.destroyed) return;
    if (!accepting || !isTargetAlive(target)) return socket.destroy();
    const upstream = request({
      headers: forwarded,
      method: "GET",
      path: incoming.url,
      socketPath: target.socketPath,
      timeout: upstreamTimeoutMs,
    });
    upstream.once("timeout", () => upstream.destroy(new Error("companion origin upgrade timed out")));
    upstream.once("upgrade", (response, remote, remoteHead) => {
      upstream.setTimeout(0);
      remote.setTimeout(0);
      if (!accepting || !isTargetAlive(target)) {
        remote.destroy();
        socket.destroy();
        return;
      }
      writeUpgrade(socket, response);
      remoteSocket = remote;
      upgradedSockets.add(remote);
      // `pipe` forwards no error, so a reset on one end must end the other.
      const teardown = () => {
        socket.destroy();
        remote.destroy();
      };
      socket.on("error", teardown);
      remote.on("error", teardown);
      remote.once("close", release);
      if (head.length) remote.write(head);
      if (remoteHead.length) socket.write(remoteHead);
      socket.pipe(remote).pipe(socket);
    });
    upstream.once("response", (response) => {
      response.resume();
      socket.destroy();
    });
    upstream.once("error", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.end();
  });
  server.on("clientError", (_error, socket) => socket.destroy());

  const serialize = (work) => {
    const next = transition.then(work, work);
    transition = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  return Object.freeze({
    start() {
      return serialize(async () => {
        if (listening) return server.address();
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen({ exclusive: true, host: originHost, port: originPort });
        });
        listening = true;
        return server.address();
      });
    },

    invalidate() {
      accepting = false;
      server.closeAllConnections?.();
      destroySockets(upgradedSockets);
    },

    close() {
      return serialize(async () => {
        accepting = false;
        server.closeAllConnections?.();
        destroySockets(upgradedSockets);
        if (!listening) return;
        await new Promise((resolve) => server.close(() => resolve()));
        listening = false;
      });
    },
  });
}
