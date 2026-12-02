import { describe, expect, it } from "vitest";

import { createPlatformAddress } from "./platform-address.ts";

describe("the platform address setting", () => {
  it("is off when unset: every account is allowed everywhere", () => {
    const off = createPlatformAddress({}, [8799]);
    const req = { socket: {} } as never;
    expect(off.port).toBeNull();
    expect([off.allows(req, true), off.allows(req, false), off.serves(req, "GET", "/api/people")]).toEqual([true, true, true]);
  });

  it("stops the server on a value that is not a port of its own, never falling back to one address", () => {
    for (const value of ["abc", "0", "70000", "8799", "8800", "1.5"]) {
      expect(() => createPlatformAddress({ OMB_PLATFORM_PORT: value }, [8799, 8800]), value).toThrow(/OMB_PLATFORM_PORT/);
    }
  });
});
