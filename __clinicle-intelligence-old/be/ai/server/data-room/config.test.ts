import { describe, expect, it } from "vitest";

import { readDataRoomConfig } from "./config.ts";

describe("Data Room config", () => {
  it("caps the sync interval at a day, so the timer never overflows into back-to-back runs", () => {
    expect(readDataRoomConfig({ DATA_ROOM_SYNC_MINUTES: "50000" }).intervalMinutes).toBe(1440);
    expect(readDataRoomConfig({ DATA_ROOM_SYNC_MINUTES: "0" }).intervalMinutes).toBe(0);
  });
});
