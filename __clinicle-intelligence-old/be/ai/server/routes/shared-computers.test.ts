import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { homeAddresses, deviceRefusal } from "../../shared/host/device-egress.mjs";
import { configureProxyTrust, readProxySecret, resetProxyTrust } from "../proxy-secret.ts";
import { createSharedComputerRoutes } from "./shared-computers.ts";

/** What My Cloud tells a lent computer it connected from, for a link that arrived with these headers through a proxy
 * on this machine. */
async function toldItsAddress(headers: Record<string, string>): Promise<string> {
  let seenAs = "";
  const routes = createSharedComputerRoutes({
    enabled: () => true, sessionLive: () => true,
    computers: { linkable: () => ({}) }, links: { accept: (_upgrade: unknown, computer: { seenAs: string }) => void (seenAs = computer.seenAs) },
    upgrades: { route: () => {}, pending: () => ({ socket: { destroyed: false }, head: Buffer.alloc(0), release: () => {} }) },
    power: () => null,
  } as unknown as Parameters<typeof createSharedComputerRoutes>[0]);
  // SAFETY: the link route reads only these fields
  const req = { headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  const res = { detachSocket: () => {}, headersSent: false } as unknown as ServerResponse;
  await routes({ req, res, path: "/api/shared-computers/mac/link", method: "GET", auth: { kind: "session", session: { id: "s" }, scopes: ["admin"] } } as unknown as Parameters<typeof routes>[0]);
  return seenAs;
}

it("a lent computer keeps refusing its own public address behind a proxy with or without the proxy secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-seen-as-"));
  const warnings: string[] = [];
  configureProxyTrust(dir, {}, (line) => void warnings.push(line));
  try {
    const mac = "93.184.216.34";
    const signed = { "proxy-authorization": readProxySecret(dir)! };
    for (const [forwarded, expected] of [[mac, mac], [`198.51.100.1, ::ffff:${mac}`, mac], ["2606:2800:220:1::34", "2606:2800:220:1::34"]] as const) {
      for (const proof of [{}, signed]) {
        const seenAs = await toldItsAddress({ "x-forwarded-for": forwarded, ...proof });
        expect(seenAs, forwarded).toBe(expected);
        expect(deviceRefusal(443, [expected], { home: homeAddresses({}, seenAs) }), forwarded).toBe("home-network");
      }
    }
    expect(await toldItsAddress({})).toBe("127.0.0.1");
    // naming the address to the lent computer counts nothing, so it says nothing about wrong sign-ins
    expect(warnings).toEqual([]);
  } finally {
    resetProxyTrust();
    rmSync(dir, { recursive: true, force: true });
  }
});
