import { z } from "zod";

import { coneshareIds, coneshareKey } from "../data-room/connection.ts";
import { DataRoomError } from "../data-room/errors.ts";
import type { DataRoomService } from "../data-room/service.ts";
import { allows, ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const NOT_CONFIGURED = { code: "data_room_not_configured", error: "Set up a Data Room in Knowledge settings before syncing." };
const CONESHARE_ROOMS = "/api/data-room/coneshare/rooms";
const CONESHARE_CONNECT = "/api/data-room/coneshare";
const STATUS = "/api/data-room/status";
const FILES = "/api/data-room/files";
const SYNC = "/api/data-room/sync";
const verifyInput = z.object({ key: coneshareKey }).strict();
const connectInput = verifyInput.extend({ rooms: coneshareIds });

export function createDataRoomRoutes(deps: { service: DataRoomService; changed?: () => void }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== STATUS && path !== FILES && path !== SYNC && path !== CONESHARE_ROOMS && path !== CONESHARE_CONNECT) return PASS;
    if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
    if (path === CONESHARE_ROOMS || path === CONESHARE_CONNECT) {
      const rooms = path === CONESHARE_ROOMS;
      if (!ownerOrAdmin(auth) || !allows(auth, "data-sources.edit", undefined, () => ownerOrAdmin(auth))) {
        return json(res, 403, { error: "Only an admin can connect the Data Room." });
      }
      const expected = rooms ? "POST" : "PUT";
      if (method !== expected) return json(res, 405, { error: `Use ${expected}.` });
      const setup = deps.service.coneshare;
      if (!setup || setup.locked) return json(res, 409, { error: "The server administrator manages the Coneshare connection." });

      const body = await readBody(req);
      try {
        if (rooms) {
          const input = verifyInput.safeParse(body);
          if (!input.success) return json(res, 400, { error: "Enter a valid Coneshare API key." });
          return json(res, 200, { rooms: await setup.rooms(input.data.key) });
        }
        const input = connectInput.safeParse(body);
        if (!input.success) return json(res, 400, { error: "Enter a Coneshare key and select at least one room." });
        await setup.connect(input.data.key, input.data.rooms);
        deps.changed?.();
        return json(res, 202, { started: true });
      } catch (error) {
        if (!(error instanceof DataRoomError)) return json(res, 503, { error: "The Coneshare connection could not be saved." });
        const status = error.code === "coneshare_key_refused" ? 422
          : error.code === "coneshare_rooms_changed" || error.code === "coneshare_sync_running" ? 409 : 502;
        return json(res, status, { code: error.code, error: error.message });
      }
    }

    if (!allows(auth, "data-sources.view", undefined, () => ownerOrAdmin(auth))) return json(res, 403, { error: "Only an admin can see or sync the Data Room." });
    const { sync, coneshare, provider } = deps.service;
    if (path === SYNC) {
      if (method !== "POST") return json(res, 405, { error: "Use POST." });
      const input = z.object({ full: z.boolean().optional() }).strict().safeParse(await readBody(req) ?? {});
      if (!input.success) return json(res, 400, { error: "Send {} or { full: true }." });
      if (!sync) return json(res, 503, NOT_CONFIGURED);
      void sync.run(input.data.full ? { full: true } : undefined);
      return json(res, 202, { started: true });
    }
    if (method !== "GET") return json(res, 405, { error: "Use GET." });
    if (path === STATUS) {
      const status = sync?.status() ?? { configured: false, intervalMinutes: deps.service.intervalMinutes };
      return json(res, 200, { ...status, provider, ...(coneshare ? {
        coneshare: { origin: coneshare.origin, locked: coneshare.locked, selected: coneshare.selected() },
      } : {}) });
    }
    return json(res, 200, { files: sync?.files() ?? [] });
  };
}
