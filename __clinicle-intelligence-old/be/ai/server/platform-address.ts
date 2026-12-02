// A separate address for the platform admin. With OMB_PLATFORM_PORT set, a second loopback listener takes it: platform
// admins sign in and are served only there, and no other account is. That listener answers only what the support page
// needs (anything else is 404) and takes no upgrade. Unset: one address, as before.
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";

import { platformRoute } from "./permissions/platform.ts";

/** Signed out, or before the session is read: what the sign-in page asks for. */
const OPEN = new Set(["POST /api/auth/password", "POST /api/auth/password/change", "GET /.well-known/openmausbot/environment"]);

export function createPlatformAddress(env: Record<string, string | undefined>, takenPorts: readonly number[]) {
  const set = env.OMB_PLATFORM_PORT?.trim();
  const port = set ? Number(set) : null;
  // Never fall back to one address: the setting is there to keep the two apart.
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535 || takenPorts.includes(port))) {
    throw new Error(`OMB_PLATFORM_PORT must be a port from 1 to 65535 that the server does not already use, not "${set}"`);
  }
  const sockets = new WeakSet<Socket>();
  const here = (req: IncomingMessage) => sockets.has(req.socket);
  return {
    port,
    listen(server: Server) {
      if (port === null) return;
      server.on("connection", (socket) => sockets.add(socket));
      server.listen(port, "127.0.0.1", () => console.log(`openmausbot platform address on http://127.0.0.1:${port}`));
    },
    /** May an account of this kind use the address this request came in on? */
    allows: (req: IncomingMessage, platformAccount: boolean) => port === null || here(req) === platformAccount,
    /** Does this address answer the request at all? The other one answers everything, as before. */
    serves(req: IncomingMessage, method: string, path: string) {
      if (port === null || !here(req)) return true;
      // The app's own files: the same page, which shows the support page to a platform session.
      if (method === "GET" && !path.startsWith("/api/") && !path.startsWith("/.well-known/")) return true;
      return OPEN.has(`${method} ${path}`) || platformRoute(method, path) !== null;
    },
  };
}
