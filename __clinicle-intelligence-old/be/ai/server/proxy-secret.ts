/** What a proxy on this machine has to show before the client address it names is counted for the sign-in lockouts:
 * without it, any local program could write X-Forwarded-For and get a new count with every wrong try. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";

import { UNPROVEN_CALLER_HEADER } from "../shared/host/companion-origin-gateway.mjs";
import { writeFileAtomic } from "./atomic.ts";

/** Security: a proxy writes the headers it forwarded into its error logs (Caddy does when a visitor leaves mid-answer)
 * and hides only credential ones, so the secret travels in one: every proxy this repository writes sends this header. */
export const PROXY_SECRET_HEADER = "proxy-authorization";
/** For a proxy that drops Proxy-Authorization (a hop-by-hop header) and writes no request headers to its logs. */
export const PROXY_SECRET_HEADERS = [PROXY_SECRET_HEADER, "x-omb-proxy-secret"] as const;
/** Letters, digits, `-` and `_` only: the value is written into Caddy configs. One final newline is allowed: Caddy,
 * which reads the file too, drops one and fails the request on a second. */
const SECRET = /^([A-Za-z0-9_-]{32,128})(?:\r?\n)?$/;

/** In a folder of its own, so a proxy in another container can be given that folder and nothing else. */
export function proxySecretFile(dataDir: string): string {
  return join(dataDir, "proxy", "secret");
}

/** The secret in a file's `text`, or null when it does not hold one. */
export function parseProxySecret(text: string): string | null {
  return SECRET.exec(text)?.[1] ?? null;
}

export function readProxySecret(dataDir: string): string | null {
  try {
    return parseProxySecret(readFileSync(proxySecretFile(dataDir), "utf8"));
  } catch {
    return null;
  }
}

/** Reads this install's secret, making it on first use. Owner-only. A file that is there but unusable is left alone. */
function ensureProxySecret(dataDir: string): string | null {
  const file = proxySecretFile(dataDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    text = randomBytes(32).toString("base64url");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, text, { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return parseProxySecret(text);
}

// Until configureProxyTrust has run, no forwarded address is believed.
let secret: Buffer | null = null;
let trustUnsigned = false;
let socket: { path: string; tunnel: boolean } | null = null;
let log: ((line: string) => void) | null = null;
const said = new Set<string>();
let secretFile = "";
let vouched = new WeakSet<IncomingMessage>();

export function configureProxyTrust(dataDir: string, env: Record<string, string | undefined>, warn: (line: string) => void = (line) => console.warn(line)): void {
  resetProxyTrust();
  log = warn;
  secretFile = proxySecretFile(dataDir);
  trustUnsigned = env.OMB_TRUST_UNSIGNED_PROXY?.trim() === "1";
  const path = env.OMB_TUNNEL_SOCKET?.trim();
  socket = path ? { path, tunnel: env.OMB_SERVES_TUNNEL === "1" } : null;
  try {
    const value = ensureProxySecret(dataDir);
    if (value) secret = Buffer.from(value);
    else warn(`proxy: ${secretFile} does not hold a usable secret (one line of 32 to 128 letters, digits, - or _), so no proxy can prove itself. Delete the file and restart to make a new one.`);
  } catch (error) {
    warn(`proxy: could not read or create ${secretFile} (${(error as NodeJS.ErrnoException).code ?? "error"}), so no proxy can prove itself.`);
  }
}

export function resetProxyTrust(): void {
  secret = null;
  trustUnsigned = false;
  socket = null;
  log = null;
  said.clear();
  secretFile = "";
  vouched = new WeakSet();
}

function warnOnce(kind: string, line: string): void {
  if (said.has(kind)) return;
  said.add(kind);
  log?.(line);
}

/** For a request this process addressed itself: the phone relay replaces every forwarded header before it hands one on. */
export function vouchForwardedAddress(req: IncomingMessage): void {
  vouched.add(req);
}

/** Whether the forwarded address of a request from this machine (loopback, or the IPC listener) may be believed. */
export function believesForwardedAddress(req: IncomingMessage, overIpc: boolean): boolean {
  if (trustUnsigned || vouched.has(req)) return true;
  for (const header of PROXY_SECRET_HEADERS) {
    const sent = req.headers[header];
    if (!secret || typeof sent !== "string") continue;
    const given = Buffer.from(sent);
    if (given.length === secret.length && timingSafeEqual(given, secret)) return true;
  }
  if (overIpc && socket?.tunnel && req.headers[UNPROVEN_CALLER_HEADER] !== undefined) {
    warnOnce("stranger", `proxy: a request reached the tunnel's local port from a program that is not seen to be the tunnel's connector, so the client address it named was not believed. `
      + `If wrong sign-ins from your own devices are now counted together, set OMB_TRUST_UNSIGNED_PROXY=1 to believe any program on this machine. Said once per start.`);
    return false;
  }
  if (overIpc && socket && socketProvesProxy(socket)) return true;
  if (req.headers["x-forwarded-for"] !== undefined) {
    warnOnce("unsigned", `proxy: a request named a client address in X-Forwarded-For without this install's proxy secret, so sign-in tries are counted against the proxy itself. `
      + `Have your proxy send the header ${PROXY_SECRET_HEADER} with exactly the contents of ${secretFile} (on a fleet server, run \`openmausbot fleet upgrade\` again), `
      + `or set OMB_TRUST_UNSIGNED_PROXY=1 to believe any program on this machine. Said once per start.`);
  }
  return false;
}

/** The IPC listener needs no secret when reaching it already takes what reading the secret takes: a socket only its owner
 * may write to (the Docker setups). Under `serve --tunnel` the socket is in an owner-only folder, and the one other way
 * in, the gateway's loopback port, marks every caller that is not its own connector (companion-origin-gateway.mjs):
 * cloudflared cannot be made to send a header. */
function socketProvesProxy({ path, tunnel }: { path: string; tunnel: boolean }): boolean {
  if (tunnel) return true;
  try {
    return (statSync(path).mode & 0o022) === 0;
  } catch {
    return false;
  }
}
