import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { DataRoomError } from "../data-room/errors.ts";
import type { DataRoomService } from "../data-room/service.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createDataRoomRoutes } from "./data-room.ts";
import type { RouteContext } from "./table.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin"] };
const service: RequestAuth = { kind: "loopback", scopes: [], trust: "service" };
const key = "cs_live_fixture";
const room = { id: "room1", name: "Synthetic room" };
const discovery = "/api/data-room/coneshare/rooms";
const connect = "/api/data-room/coneshare";

function setup(locked = false) {
  const rooms = vi.fn(async (_key: string) => [room]);
  const save = vi.fn(async (_key: string, _rooms: string[]) => {});
  const changed = vi.fn();
  const settings: DataRoomService = {
    configured: false, intervalMinutes: 15, sync: null, start() {},
    coneshare: { origin: "https://share.example", locked, selected: () => [], rooms, connect: save },
  };
  const routes = createDataRoomRoutes({ service: settings, changed });
  async function call(auth: RequestAuth, method: string, path: string, body: unknown) {
    const setHeader = vi.fn();
    const readBody = vi.fn(async () => body);
    const json = vi.fn();
    await routes({
      method, path, url: new URL(path, "http://localhost"), auth,
      req: {} as IncomingMessage, res: { setHeader } as unknown as ServerResponse,
      readBody: readBody as RouteContext["readBody"], json: json as RouteContext["json"],
    });
    return { response: json.mock.calls[0]?.slice(1), readBody, setHeader };
  }
  return { call, rooms, save, changed };
}

describe("Coneshare Data Room configuration", () => {
  it("requires owner or admin authority before reading credentials", async () => {
    const { call, rooms, save } = setup();
    for (const [method, path] of [["POST", discovery], ["PUT", connect]]) {
      const { response, readBody } = await call(service, method!, path!, { key, rooms: [room.id] });
      expect(response?.[0]).toBe(403);
      expect(readBody).not.toHaveBeenCalled();
    }
    expect(rooms).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("returns available rooms, saves a selected scope and never returns the key", async () => {
    const { call, rooms, save, changed } = setup();
    const listing = await call(owner, "POST", discovery, { key });
    expect(listing.response).toEqual([200, { rooms: [room] }]);
    expect(listing.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
    expect(rooms).toHaveBeenCalledWith(key);
    const connected = await call(owner, "PUT", connect, { key, rooms: [room.id] });
    expect(connected.response).toEqual([202, { started: true }]);
    expect(save).toHaveBeenCalledWith(key, [room.id]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("refuses a caller-supplied origin, empty scope and environment-managed override", async () => {
    const { call, rooms, save } = setup();
    expect((await call(owner, "POST", discovery, { key, origin: "https://elsewhere.example" })).response?.[0]).toBe(400);
    expect((await call(owner, "PUT", connect, { key, rooms: [] })).response?.[0]).toBe(400);
    expect((await setup(true).call(owner, "PUT", connect, { key, rooms: [room.id] })).response?.[0]).toBe(409);
    expect(rooms).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("reports a refused API key without showing it in the response", async () => {
    const { call, rooms } = setup();
    rooms.mockRejectedValueOnce(new DataRoomError("coneshare_key_refused"));
    const result = await call(owner, "POST", discovery, { key });
    expect(result.response).toMatchObject([422, { code: "coneshare_key_refused" }]);
    expect(JSON.stringify(result.response)).not.toContain(key);
  });
});
