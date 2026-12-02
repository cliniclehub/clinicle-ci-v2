// Ports for suites that boot real servers: probed first, never reserved, so a launcher checks that its own server got
// the port (ownServerUp) and starts it again on another when it did not (onFreePort).
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { mcpOAuthRedirectUri } from "../mcp-oauth.ts";
import { forWorker } from "./worker-port.ts";

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/** A base of this worker where every `base + offset` is free (the harness also opens a webhook receiver one above
 * itself). A probe, not a reservation: the ports are released before they are returned. A range too narrow to share is
 * one a suite keeps to itself. */
export async function freePortBlock(offsets: number[], from = 19_600, span = 3_000): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const picked = from + Math.floor(Math.random() * span);
    const base = span < 64 ? picked : forWorker(picked);
    const checks = await Promise.all(offsets.map((offset) => isFree(base + offset)));
    if (checks.every(Boolean)) return base;
  }
  throw new Error(`no free port block for offsets ${offsets.join(",")} in ${from}..${from + span}`);
}

/** Another process answers on, or holds, the port a launcher probed for its own server. */
export class PortTakenError extends Error {}

/** A server that exited while booting: a taken port when `output` says its bind lost. */
export function bootExit(message: string, output: string): Error {
  return output.includes("EADDRINUSE") ? new PortTakenError(message) : new Error(message);
}

/** One look at a booting server: true once `child` itself answers. Another server's answer is never the child's: it
 * means that server holds the port. */
export async function ownServerUp(url: string, child: ChildProcess, signal?: AbortSignal): Promise<boolean> {
  let body: { app?: string; pid?: number } | null = null;
  try {
    const timeout = AbortSignal.timeout(1_000);
    const response = await fetch(`${url}/api/health`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    body = response.ok ? await response.json() as { app?: string; pid?: number } : null;
  } catch { /* not listening yet */ }
  if (body?.app !== "openmausbot" || body.pid === undefined) return false;
  if (body.pid !== child.pid) throw new PortTakenError(`${url} is answered by process ${body.pid}, not by the server just started (${child.pid})`);
  return true;
}

/** Boots on a port from `pick`, and again on another while that port turns out to be taken. `boot` ends the child it
 * started before it throws. */
export async function onFreePort<T>(pick: () => Promise<number>, boot: (port: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await boot(await pick());
    } catch (error) {
      if (!(error instanceof PortTakenError) || attempt === 3) throw error;
    }
  }
}

/** The lowest port the OS hands out itself: Linux's ip_local_port_range, else IANA's dynamic range (macOS, Windows). */
function ephemeralFloor(): number {
  try {
    return Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]) || 49_152;
  } catch {
    return 49_152;
  }
}

/** A pre-registered sign-in app returns to one loopback port derived from the URL (mcpOAuthRedirectUri).
 * On Linux the top of 20000-39999 is the ephemeral range, held by client connections and TIME_WAIT, so
 * a query moves the derived port below it. */
export async function withFreeSignInPort(url: string): Promise<string> {
  const floor = ephemeralFloor();
  for (let attempt = 0; attempt < 200; attempt++) {
    const candidate = new URL(url);
    candidate.searchParams.set("app", String(attempt));
    const port = Number(new URL(mcpOAuthRedirectUri(candidate.toString())).port);
    if (port < floor && await isFree(port)) return candidate.toString();
  }
  throw new Error(`no free sign-in redirect port below ${floor} for ${url}`);
}
